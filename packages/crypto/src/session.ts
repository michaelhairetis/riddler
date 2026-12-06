/**
 * The MLS group's lifecycle: who is in it, who may change it, and how it survives a restart.
 *
 * `GroupCrypto` knows how to seal and open. It does not know when a peer should be added, who
 * is allowed to do the adding, or where the state lives between runs. That is this file, and
 * keeping it separate is what lets the crypto be tested without a filesystem or a network.
 *
 * 🔴 THE CANVAS IS THE ONLY COMMITTER. MLS allows one commit per epoch, and two members
 * committing at the same moment is the hardest problem in deploying it — the loser has to
 * detect the race and retry, and getting that wrong splits the group silently. Riddler does
 * not have the problem, because it already has an asymmetry: the canvas holds the room and
 * every satellite joined through an invite the canvas issued. So the canvas adds and removes;
 * a satellite only ever applies what it is sent. Do not "generalise" this to peer-to-peer
 * membership without reading RFC 9420 §12 first.
 *
 * The shape of a join:
 *
 *   satellite                     canvas
 *       |  (publishes a fresh key package to the directory, then connects)
 *       | ----------- transport reports a peer ------------> |
 *       |                                   fetches that key package from the directory
 *       |                                   addMember() -> commit + welcome
 *       | <------------ mls-handshake welcome -------------- |
 *       |                                                    | -- commit --> other members
 *   joinGroup()                                          applyCommit()
 *
 * 🔴 The device's MLS identity is NOT persisted, deliberately. It is needed for exactly one
 * operation — opening the welcome — and after that the group state carries the signature key
 * and private path. So each peer generates one at channel open and publishes the public half,
 * which also means a lost group state self-heals into a fresh join rather than a dead channel
 * nobody can repair.
 */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { GroupCrypto, createIdentity, publishKeyPackage, readKeyPackage, type Identity } from "./group.js";

export type HandshakeKind = "welcome" | "commit" | "rejoin-request";

export interface GroupSessionOptions {
  roomId: string;
  selfId: string;
  /** True when this peer owns the room. Only the canvas commits. */
  isCanvas: boolean;
  /** Directory holding this room's riddler state; the group file goes inside it. */
  stateDir: string;
  /** Fetches a peer's published key package from the directory server. */
  keyPackageFor(peerId: string): Promise<Uint8Array>;
  /** Publishes this device's freshly generated key package so the canvas can add it. */
  publishKeyPackage(bytes: Uint8Array): Promise<void>;
  /** Delivers a handshake. `to` null means every connected peer. */
  sendHandshake(to: string | null, kind: HandshakeKind, payload: Uint8Array, epoch: number): Promise<void>;
  onLog?(line: string): void;
}

/** `group.mls` beside the room's other state. Secret key material; written 0600. */
export function groupStatePath(stateDir: string): string {
  return join(stateDir, "group.mls");
}

export class GroupSession {
  private crypto: GroupCrypto | null = null;
  private identity: Identity | null = null;
  private ready!: () => void;
  /** Resolves the first time this peer can seal. A satellite waits on it for its welcome. */
  readonly whenReady: Promise<void> = new Promise((resolve) => {
    this.ready = resolve;
  });

  private constructor(private readonly options: GroupSessionOptions) {}

  /**
   * Restores the group from disk, or creates it when this peer is the canvas and there is
   * nothing saved.
   *
   * A satellite with nothing saved returns a session that is not yet usable: it has published
   * a key package and is waiting to be welcomed. `whenReady` is how a caller waits.
   */
  static async open(options: GroupSessionOptions): Promise<GroupSession> {
    const session = new GroupSession(options);
    const path = groupStatePath(options.stateDir);

    try {
      const saved = await readFile(path);
      session.crypto = await GroupCrypto.restore(new Uint8Array(saved), options.selfId);
      options.onLog?.(`group restored at epoch ${session.crypto.epoch}, ${session.crypto.memberCount} members`);
      session.ready();
      return session;
    } catch (error) {
      // 🔴 A missing file is the normal first run. A CORRUPT one must not be: it would be
      // silently replaced by a new group that no existing peer can talk to, and the channel
      // would look alive while nothing decrypted. Say so and start over deliberately.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        options.onLog?.(`saved group state at ${path} is unusable (${(error as Error).message}); starting a new one`);
      }
    }

    // Needed either to create the group, or to be added to it.
    session.identity = await createIdentity(options.selfId);

    if (options.isCanvas) {
      session.crypto = await GroupCrypto.createGroup(options.roomId, session.identity);
      await session.persist();
      options.onLog?.("group created");
      session.ready();
      return session;
    }

    // A satellite cannot make a group. It publishes a key the canvas can add, and waits.
    await options.publishKeyPackage(publishKeyPackage(session.identity));
    options.onLog?.("waiting to be added to the channel's group");
    return session;
  }

  /** Null until this peer is in the group. Callers must not seal before then. */
  get groupCrypto(): GroupCrypto | null {
    return this.crypto;
  }

  get epoch(): number {
    return this.crypto?.epoch ?? 0;
  }

  /**
   * A peer appeared on the transport.
   *
   * Only the canvas acts: if that peer has no leaf in the tree, it fetches their published
   * key package, commits the add, welcomes them, and tells everyone else. A satellite does
   * nothing, because a satellite that tried would be the second committer in an epoch.
   */
  async onPeerConnected(peerId: string): Promise<void> {
    if (!this.options.isCanvas || this.crypto === null) return;
    if (peerId === this.options.selfId) return;
    if (this.crypto.members().includes(peerId)) return;
    await this.admit(peerId);
  }

  /** Handles an `mls-handshake`. Returns true when it was consumed. */
  async onHandshake(from: string, kind: HandshakeKind, payload: Uint8Array): Promise<void> {
    switch (kind) {
      case "welcome": {
        if (this.crypto !== null) return; // Already in; a duplicate welcome is not an error.
        if (this.identity === null) {
          this.options.onLog?.("a welcome arrived with no local identity to open it");
          return;
        }
        this.crypto = await GroupCrypto.joinGroup(payload, this.identity);
        await this.persist();
        this.options.onLog?.(`joined the group at epoch ${this.crypto.epoch}`);
        this.ready();
        return;
      }

      case "commit": {
        if (this.crypto === null) return; // Not a member yet; the welcome carries the tree.
        try {
          await this.crypto.applyCommit(payload);
          await this.persist();
        } catch (error) {
          // 🔴 Falling behind is recoverable and must be recovered from, not logged and
          // forgotten. Everything after this point would fail to decrypt, which reads as
          // "riddler stopped working" rather than "one commit was missed".
          this.options.onLog?.(`could not apply a commit (${(error as Error).message}); asking to rejoin`);
          await this.requestRejoin();
        }
        return;
      }

      case "rejoin-request": {
        // Only the canvas can answer, and answering means re-adding them from scratch.
        if (!this.options.isCanvas || this.crypto === null) return;
        this.options.onLog?.(`${from} is out of step; adding them again`);
        const leaf = this.crypto.leafOf(from);
        if (leaf !== null) {
          const commit = await this.crypto.removeMember(leaf);
          await this.persist();
          await this.options.sendHandshake(null, "commit", commit, this.crypto.epoch);
        }
        await this.admit(from);
        return;
      }
    }
  }

  /**
   * Says "I cannot decrypt; put me back in".
   *
   * 🔴 A satellite also throws away its group state here. Keeping it would mean the next
   * welcome is ignored by `onHandshake`, which refuses to re-join a peer that already has a
   * group — and the channel would stay broken in a way that survives restarts.
   */
  async requestRejoin(): Promise<void> {
    if (this.options.isCanvas) return;
    const behind = this.epoch;
    this.crypto = null;
    this.identity ??= await createIdentity(this.options.selfId);
    await this.options.publishKeyPackage(publishKeyPackage(this.identity));
    await this.options.sendHandshake(null, "rejoin-request", new Uint8Array(0), behind);
  }

  /** Evicts a peer and rekeys, so they cannot read anything that follows. */
  async removePeer(peerId: string): Promise<void> {
    if (!this.options.isCanvas || this.crypto === null) return;
    const leaf = this.crypto.leafOf(peerId);
    if (leaf === null) return;
    const commit = await this.crypto.removeMember(leaf);
    await this.persist();
    await this.options.sendHandshake(null, "commit", commit, this.crypto.epoch);
  }

  private async admit(peerId: string): Promise<void> {
    if (this.crypto === null) return;
    let keyPackage;
    try {
      keyPackage = readKeyPackage(await this.options.keyPackageFor(peerId));
    } catch (error) {
      this.options.onLog?.(`cannot add ${peerId} to the group: ${(error as Error).message}`);
      return;
    }

    const { commit, welcome } = await this.crypto.addMember(keyPackage);
    await this.persist();

    // 🔴 The commit goes to the members who were already here, and must go BEFORE the
    // welcome. The welcome carries the new epoch's tree; a member still on the old epoch
    // that receives traffic sealed at the new one before applying the commit would treat a
    // perfectly good message as undecryptable and ask to rejoin for no reason.
    await this.options.sendHandshake(null, "commit", commit, this.crypto.epoch);
    await this.options.sendHandshake(peerId, "welcome", welcome, this.crypto.epoch);
    this.options.onLog?.(`added ${peerId} to the group, epoch ${this.crypto.epoch}`);
  }

  /**
   * Writes the group to disk.
   *
   * 🔴 Via a temp file and a rename, because this is written on every membership change and
   * on nothing else — but a truncated write would leave a file that `restore` rejects, which
   * costs the whole group. Rename is atomic on the same filesystem. 0600 because the bytes
   * include this device's signature private key.
   */
  private async persist(): Promise<void> {
    if (this.crypto === null) return;
    const path = groupStatePath(this.options.stateDir);
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, this.crypto.export(), { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  }
}

/**
 * The group lifecycle, with the handshakes routed in memory.
 *
 * These are the tests that decide whether a channel works. `group.test.ts` proves the
 * cryptography; this proves the choreography around it — who commits, what order the
 * handshakes go in, what happens to somebody who was offline, and whether any of it survives
 * a restart.
 *
 * The transport is a plain map of peer id to session, so a failure here is a bug in the
 * lifecycle rather than in a socket.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createIdentity, publishKeyPackage, type Identity } from "./group.js";
import { GroupSession, type HandshakeKind } from "./session.js";

const utf8 = new TextEncoder();
const text = (b: Uint8Array | null) => (b === null ? null : new TextDecoder().decode(b));

/** A tiny directory: peer id to the key package that peer last published. */
class Room {
  readonly published = new Map<string, Uint8Array>();
  readonly sessions = new Map<string, GroupSession>();
  readonly log: string[] = [];
  /** Peers that are "offline": handshakes addressed to them are dropped. */
  readonly offline = new Set<string>();

  async open(selfId: string, isCanvas: boolean, stateDir: string): Promise<GroupSession> {
    const session = await GroupSession.open({
      roomId: "room-1",
      selfId,
      isCanvas,
      stateDir,
      keyPackageFor: async (peerId) => {
        const bytes = this.published.get(peerId);
        if (bytes === undefined) throw new Error(`no key package for ${peerId}`);
        return bytes;
      },
      publishKeyPackage: async (bytes) => void this.published.set(selfId, bytes),
      sendHandshake: async (to, kind, payload, epoch) => {
        this.log.push(`${selfId} -> ${to ?? "all"}: ${kind}@${epoch}`);
        const targets = to === null ? [...this.sessions.keys()].filter((p) => p !== selfId) : [to];
        for (const target of targets) {
          if (this.offline.has(target)) continue;
          await this.sessions.get(target)?.onHandshake(selfId, kind, payload);
        }
      },
    });
    this.sessions.set(selfId, session);
    return session;
  }

  /** A satellite arriving: it is already registered, so the canvas notices and adds it. */
  async connect(canvas: GroupSession, peerId: string): Promise<void> {
    await canvas.onPeerConnected(peerId);
  }
}

describe("the MLS group lifecycle", () => {
  let dir: string;
  let room: Room;
  const at = (name: string) => join(dir, name);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "riddler-mls-"));
    room = new Room();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("admits a satellite, and both can then talk", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    expect(marcus.groupCrypto).toBeNull(); // nothing to decrypt with yet

    await room.connect(canvas, "marcus");

    expect(marcus.groupCrypto).not.toBeNull();
    const sealed = await canvas.groupCrypto!.seal(utf8.encode("the migration is on main"));
    expect(text(await marcus.groupCrypto!.open(sealed))).toBe("the migration is on main");
  }, 40_000);

  /**
   * 🔴 The claim the website makes, now at the crypto layer too: everyone the canvas invited
   * can talk to everyone else, and the canvas is not in the middle of it. MLS gives this for
   * free — one group key, not a pile of pairwise ones — but only if both invitees actually
   * land in the same group.
   */
  it("🔴 lets two satellites talk to EACH OTHER, not only to the canvas", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    const aisha = await room.open("aisha", false, at("aisha"));

    await room.connect(canvas, "marcus");
    await room.connect(canvas, "aisha");

    const sealed = await marcus.groupCrypto!.seal(utf8.encode("is that safe on staging?"));
    expect(text(await aisha.groupCrypto!.open(sealed))).toBe("is that safe on staging?");
  }, 40_000);

  it("🔴 keeps the first satellite readable after a second one joins", async () => {
    // The add rekeys the group. A member who did not apply that commit silently stops being
    // able to read anything, which is the most common way a working channel dies.
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    await room.connect(canvas, "marcus");

    await room.open("aisha", false, at("aisha"));
    await room.connect(canvas, "aisha");

    const sealed = await canvas.groupCrypto!.seal(utf8.encode("after aisha arrived"));
    expect(text(await marcus.groupCrypto!.open(sealed))).toBe("after aisha arrived");
  }, 40_000);

  it("🔴 a satellite that was offline for a join heals itself instead of going quiet", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    await room.connect(canvas, "marcus");

    // Marcus misses the commit that adds aisha: he is now an epoch behind and can read
    // nothing that follows. Without the rejoin path this channel is dead for him.
    room.offline.add("marcus");
    await room.open("aisha", false, at("aisha"));
    await room.connect(canvas, "aisha");
    room.offline.delete("marcus");

    const stale = await canvas.groupCrypto!.seal(utf8.encode("sent while marcus was behind"));
    await expect(marcus.groupCrypto!.open(stale)).rejects.toThrow();

    await marcus.requestRejoin();

    expect(marcus.groupCrypto).not.toBeNull();
    const fresh = await canvas.groupCrypto!.seal(utf8.encode("after marcus rejoined"));
    expect(text(await marcus.groupCrypto!.open(fresh))).toBe("after marcus rejoined");
    // And aisha, who did nothing wrong, is still in.
    const aisha = room.sessions.get("aisha")!;
    expect(text(await aisha.groupCrypto!.open(fresh))).toBe("after marcus rejoined");
  }, 60_000);

  it("🔴 survives a restart on both sides", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    await room.open("marcus", false, at("marcus"));
    await room.connect(canvas, "marcus");

    // Both processes die. Only the state directories remain.
    const room2 = new Room();
    const canvas2 = await room2.open("priya", true, at("priya"));
    const marcus2 = await room2.open("marcus", false, at("marcus"));

    expect(canvas2.groupCrypto).not.toBeNull();
    expect(marcus2.groupCrypto).not.toBeNull();
    const sealed = await canvas2.groupCrypto!.seal(utf8.encode("after both restarted"));
    expect(text(await marcus2.groupCrypto!.open(sealed))).toBe("after both restarted");
  }, 40_000);

  it("does not add the same peer twice when it reconnects", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    await room.open("marcus", false, at("marcus"));
    await room.connect(canvas, "marcus");
    const epoch = canvas.epoch;

    await room.connect(canvas, "marcus");
    await room.connect(canvas, "marcus");

    expect(canvas.epoch).toBe(epoch);
    expect(canvas.groupCrypto!.members().sort()).toEqual(["marcus", "priya"]);
  }, 40_000);

  /** 🔴 One committer. A satellite that commits is the race MLS cannot resolve. */
  it("🔴 a satellite never commits, even when a peer it does not know connects", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    await room.connect(canvas, "marcus");
    const before = marcus.epoch;

    await marcus.onPeerConnected("aisha");

    expect(marcus.epoch).toBe(before);
    expect(room.log.some((l) => l.startsWith("marcus ->"))).toBe(false);
  }, 40_000);

  it("evicts a peer and rekeys, so they cannot read what follows", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    const marcus = await room.open("marcus", false, at("marcus"));
    const aisha = await room.open("aisha", false, at("aisha"));
    await room.connect(canvas, "marcus");
    await room.connect(canvas, "aisha");

    await canvas.removePeer("marcus");

    expect(canvas.groupCrypto!.members().sort()).toEqual(["aisha", "priya"]);
    const sealed = await canvas.groupCrypto!.seal(utf8.encode("after marcus was removed"));
    expect(text(await aisha.groupCrypto!.open(sealed))).toBe("after marcus was removed");
    await expect(marcus.groupCrypto!.open(sealed)).rejects.toThrow();
  }, 60_000);

  it("publishes a key package the canvas can actually read", async () => {
    await room.open("priya", true, at("priya"));
    await room.open("marcus", false, at("marcus"));

    const published = room.published.get("marcus");
    expect(published).toBeDefined();
    // The canvas reads exactly these bytes; a JSON-stringified key package would be unusable.
    const identity: Identity = await createIdentity("probe");
    expect(published!.byteLength).toBeGreaterThan(publishKeyPackage(identity).byteLength / 2);
  }, 40_000);

  it("starts a fresh group rather than dying when saved state is corrupt", async () => {
    const canvas = await room.open("priya", true, at("priya"));
    expect(canvas.groupCrypto).not.toBeNull();

    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(at("priya"), "group.mls"), "not an mls group");

    const room2 = new Room();
    const reopened = await room2.open("priya", true, at("priya"));
    expect(reopened.groupCrypto).not.toBeNull();
  }, 40_000);
});

/** Unused import guard: `HandshakeKind` is part of the public surface these tests pin. */
const _kinds: HandshakeKind[] = ["welcome", "commit", "rejoin-request"];
void _kinds;

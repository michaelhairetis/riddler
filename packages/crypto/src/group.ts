/**
 * MLS (RFC 9420) group encryption, via ts-mls.
 *
 * RIDDLER.md §4: not a hand-rolled Double Ratchet. MLS gives n-party forward secrecy AND
 * post-compromise security with O(log n) rekeying on join/leave, and a 1:1 chat is just a
 * two-member group — so there is one code path for both, and Milestone G is a smaller step
 * than it looks.
 *
 * 🔴 The operator-blind claim lives here. The server relays ciphertext produced by `seal`
 * and has no key material with which to `open` it. Everything above this layer is plaintext
 * only on a peer's own machine.
 */

import {
  type ClientState,
  type CiphersuiteImpl,
  type KeyPackage,
  type PrivateMessage,
  type PrivateKeyPackage,
  type Welcome,
  createApplicationMessage,
  createCommit,
  createGroup,
  decodeMlsMessage,
  type MLSMessage,
  type ClientConfig,
  decodeGroupState,
  defaultCapabilities,
  defaultLifetime,
  emptyPskIndex,
  encodeGroupState,
  encodeMlsMessage,
  generateKeyPackage,
  getCiphersuiteFromName,
  getCiphersuiteImpl,
  joinGroup,
  processPrivateMessage,
} from "ts-mls";

/**
 * The suite is pinned, not negotiated.
 *
 * Suite agility across peers is a compatibility problem and a downgrade-attack surface for
 * no benefit while there is exactly one client. Change it here, deliberately, with a
 * protocol version bump.
 */
export const CIPHERSUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;

export class CryptoError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = "CryptoError";
  }
}

/** A device's long-lived MLS identity: its published key package and the private half. */
export interface Identity {
  peerId: string;
  publicPackage: KeyPackage;
  privatePackage: PrivateKeyPackage;
}

const utf8 = new TextEncoder();

async function suite(): Promise<CiphersuiteImpl> {
  return await getCiphersuiteImpl(getCiphersuiteFromName(CIPHERSUITE));
}

/**
 * Creates the key package a peer publishes to the directory so others can add it.
 *
 * The credential carries the peer id, which is what binds "this key belongs to andrew"
 * to something a human recognises (RIDDLER.md §3, identity).
 */
export async function createIdentity(peerId: string): Promise<Identity> {
  const cs = await suite();
  const { publicPackage, privatePackage } = await generateKeyPackage(
    { credentialType: "basic", identity: utf8.encode(peerId) },
    defaultCapabilities(),
    defaultLifetime,
    [],
    cs,
  );
  return { peerId, publicPackage, privatePackage };
}

/**
 * Serialises a key package for publication to the directory.
 *
 * 🔴 Must go through the MLS encoder. A KeyPackage contains Uint8Arrays and BigInts, so
 * `JSON.stringify` either throws ("Do not know how to serialize a BigInt") or silently
 * produces `{}` for the byte fields — which would publish an unusable key and fail only
 * when a peer later tried to add this device.
 */
export function publishKeyPackage(identity: Identity): Uint8Array {
  return encodeMlsMessage({
    wireformat: "mls_key_package",
    keyPackage: identity.publicPackage,
    version: "mls10",
  } as MLSMessage);
}

/** Reads back what {@link publishKeyPackage} wrote. */
export function readKeyPackage(bytes: Uint8Array): KeyPackage {
  const decoded = decodeMlsMessage(bytes, 0);
  if (decoded === undefined) throw new CryptoError("not a valid MLS message");
  const [message] = decoded;
  if (message.wireformat !== "mls_key_package") {
    throw new CryptoError(`expected a key package, got ${message.wireformat}`);
  }
  return (message as { keyPackage: KeyPackage }).keyPackage;
}

/**
 * A `ClientConfig`, borrowed from a throwaway group.
 *
 * 🔴 `decodeGroupState` round-trips everything in `GroupState` and `ClientState` is
 * `GroupState & { clientConfig }`, so restoring from disk leaves exactly one field to supply.
 * ts-mls does not export `defaultClientConfig` (it is in the .d.ts for the *type* only, and
 * is `undefined` on the runtime namespace), and reaching into `ts-mls/dist/src/...` would
 * bind us to its internal layout. Creating one scratch group and keeping its config is the
 * supported way to get the same object the library would have used.
 *
 * Costs one key generation, once per process, and only when a group is restored.
 */
let borrowedConfig: Promise<ClientConfig> | null = null;
function clientConfig(): Promise<ClientConfig> {
  borrowedConfig ??= (async () => {
    const cs = await suite();
    const identity = await createIdentity("riddler-config-probe");
    const scratch = await createGroup(
      utf8.encode("config-probe"),
      identity.publicPackage,
      identity.privatePackage,
      [],
      cs,
    );
    return scratch.clientConfig;
  })();
  return borrowedConfig;
}

export class GroupCrypto {
  private constructor(
    private state: ClientState,
    private readonly cs: CiphersuiteImpl,
    readonly selfId: string,
  ) {}

  /**
   * The group, as bytes, so it survives a restart.
   *
   * 🔴 This is secret key material — the ratchet tree, the key schedule and this device's
   * signature private key. Whatever writes it must create the file 0600. Losing it is
   * recoverable (the canvas can re-add this device, which rekeys); leaking it is not.
   */
  export(): Uint8Array {
    return encodeGroupState(this.state);
  }

  /** Rebuilds a group saved by {@link export}. */
  static async restore(bytes: Uint8Array, selfId: string): Promise<GroupCrypto> {
    const cs = await suite();
    const decoded = decodeGroupState(bytes, 0);
    if (decoded === undefined) throw new CryptoError("saved group state is corrupt");
    return new GroupCrypto({ ...decoded[0], clientConfig: await clientConfig() }, cs, selfId);
  }

  /** Starts a new group. The creator is the canvas (ARCHITECTURE-DIAGRAMS.md §2.1). */
  static async createGroup(roomId: string, identity: Identity): Promise<GroupCrypto> {
    const cs = await suite();
    const state = await createGroup(
      utf8.encode(roomId),
      identity.publicPackage,
      identity.privatePackage,
      [],
      cs,
    );
    return new GroupCrypto(state, cs, identity.peerId);
  }

  /** Joins an existing group from the Welcome produced by the adding member's commit. */
  static async joinGroup(welcomeBytes: Uint8Array, identity: Identity): Promise<GroupCrypto> {
    const cs = await suite();
    const decoded = decodeMlsMessage(welcomeBytes, 0);
    if (decoded === undefined) throw new CryptoError("welcome is not a valid MLS message");
    const [message] = decoded;
    if (message.wireformat !== "mls_welcome") {
      throw new CryptoError(`expected a welcome, got ${message.wireformat}`);
    }
    const state = await joinGroup(
      (message as { welcome: Welcome }).welcome,
      identity.publicPackage,
      identity.privatePackage,
      emptyPskIndex,
      cs,
    );
    return new GroupCrypto(state, cs, identity.peerId);
  }

  /** The current epoch. Advances on every membership change — the TreeKEM rekey. */
  get epoch(): number {
    return Number(this.state.groupContext.epoch);
  }

  get memberCount(): number {
    return this.state.ratchetTree.filter((node) => node?.nodeType === "leaf").length;
  }

  /**
   * The peer ids in the group, read from each leaf's basic credential.
   *
   * This is what lets the canvas answer "is this peer already a member?" without keeping a
   * second list beside the ratchet tree. A second list is the thing that goes stale: the
   * tree is the truth about who can decrypt, so it is the only place worth asking.
   */
  members(): string[] {
    return [...this.leaves()].map(([, peerId]) => peerId);
  }

  /**
   * The leaf index of a peer, or null. Needed to remove somebody: MLS removes by position in
   * the tree, and riddler's operator names a person.
   */
  leafOf(peerId: string): number | null {
    for (const [leafIndex, name] of this.leaves()) if (name === peerId) return leafIndex;
    return null;
  }

  /**
   * Walks the ratchet tree for occupied leaves, yielding [leafIndex, peerId].
   *
   * 🔴 The array is the full binary tree, so leaves sit at EVEN node indices and the leaf
   * index MLS wants for a removal is half the node index. Passing the node index straight
   * to `removeMember` would evict a different member, or nobody, and the mistake is only
   * visible as the wrong person losing access.
   *
   * ts-mls has a `getGroupMembers` helper but does not export it from its entry point, and
   * importing from `ts-mls/dist/src/...` would bind us to its internal layout.
   */
  private *leaves(): Generator<[number, string]> {
    for (const [nodeIndex, node] of this.state.ratchetTree.entries()) {
      if (node?.nodeType !== "leaf") continue;
      const credential = node.leaf.credential;
      if (credential.credentialType !== "basic") continue;
      yield [nodeIndex / 2, new TextDecoder().decode(credential.identity)];
    }
  }

  /**
   * Adds a member, producing the commit existing members apply and the welcome the new
   * member joins with.
   */
  async addMember(keyPackage: KeyPackage): Promise<{ commit: Uint8Array; welcome: Uint8Array }> {
    const result = await createCommit({ state: this.state, cipherSuite: this.cs }, {
      extraProposals: [{ proposalType: "add", add: { keyPackage } }],
      // Embeds the ratchet tree in the welcome's GroupInfo, making the welcome
      // self-contained. Riddler needs this: a welcome reaches an offline peer through the
      // server mailbox, where there is no side channel to carry the tree separately.
      ratchetTreeExtension: true,
    });
    if (result.welcome === undefined) throw new CryptoError("add produced no welcome");

    this.state = result.newState;
    return {
      commit: encodeMlsMessage(result.commit),
      welcome: encodeMlsMessage({ wireformat: "mls_welcome", welcome: result.welcome, version: "mls10" }),
    };
  }

  /**
   * Removes a member and rekeys.
   *
   * This is the property that matters commercially as much as cryptographically: after a
   * removal the departed member cannot read anything further, even with their old state.
   */
  async removeMember(leafIndex: number): Promise<Uint8Array> {
    const result = await createCommit(
      { state: this.state, cipherSuite: this.cs },
      { extraProposals: [{ proposalType: "remove", remove: { removed: leafIndex } }] },
    );
    this.state = result.newState;
    return encodeMlsMessage(result.commit);
  }

  /** Applies a commit produced by another member. */
  async applyCommit(commitBytes: Uint8Array): Promise<void> {
    const decoded = decodeMlsMessage(commitBytes, 0);
    if (decoded === undefined) throw new CryptoError("commit is not a valid MLS message");
    const [message] = decoded;
    if (message.wireformat !== "mls_private_message") {
      throw new CryptoError(`expected a private message, got ${message.wireformat}`);
    }
    const privateMessage = (message as { privateMessage: PrivateMessage }).privateMessage;
    const result = await processPrivateMessage(this.state, privateMessage, emptyPskIndex, this.cs);
    if (result.kind !== "newState") {
      throw new CryptoError(`commit did not advance the group: ${result.kind}`);
    }
    this.state = result.newState;
  }

  /** Encrypts for the group. The server stores and relays exactly this and nothing else. */
  async seal(plaintext: Uint8Array): Promise<Uint8Array> {
    const { newState, privateMessage } = await createApplicationMessage(this.state, plaintext, this.cs);
    this.state = newState;
    return encodeMlsMessage({ wireformat: "mls_private_message", privateMessage, version: "mls10" });
  }

  /**
   * Decrypts a group message.
   *
   * Returns null for a commit or proposal rather than throwing, so a caller can hand every
   * inbound blob here and act only on application data.
   */
  async open(ciphertext: Uint8Array): Promise<Uint8Array | null> {
    const decoded = decodeMlsMessage(ciphertext, 0);
    if (decoded === undefined) throw new CryptoError("not a valid MLS message");
    const [message] = decoded;
    if (message.wireformat !== "mls_private_message") {
      throw new CryptoError(`expected a private message, got ${message.wireformat}`);
    }

    const privateMessage = (message as { privateMessage: PrivateMessage }).privateMessage;
    let result;
    try {
      result = await processPrivateMessage(this.state, privateMessage, emptyPskIndex, this.cs);
    } catch (error) {
      // A message we have no key for is the normal case for a non-member or a stale epoch.
      throw new CryptoError("could not decrypt: not a member of this epoch", error);
    }

    if (result.kind === "applicationMessage") return result.message;
    if (result.kind === "newState") {
      this.state = result.newState;
      return null;
    }
    return null;
  }
}

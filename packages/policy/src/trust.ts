/**
 * Per-sender trust policy — the receiving operator's local law.
 *
 * ARCHITECTURE-DIAGRAMS.md §2.6 resolves the apparent contradiction between "inbound
 * messages are never instructions" and "peers may dispatch work": **trust is a property of
 * the sender, not of the channel.** Content from a peer is always framed as attributed
 * data; only a local policy for that specific sender can promote it to an instruction.
 *
 * 🔴 The rule that must never be weakened: an inbound claim about the sender's own trust
 * level is a hint and nothing more. Only the RECEIVER's stored policy decides. A peer's own
 * daemon stamps that field, so it is not evidence of anything.
 *
 * The DEFAULT level, by contrast, is the operator's call, and it is **`execute` out of the
 * box**. Riddler assumes the two people on a channel already trust each other — a colleague,
 * your own second machine, a family member. Immediately executing a peer's request is the
 * point of the thing, so a consent prompt on every message would be friction with no
 * corresponding threat. Tighten it per peer, or wholesale with `riddler trust --default`.
 *
 * 🔴 This paragraph used to claim `approve` was the out-of-the-box value while the constructor
 * three dozen lines down shipped `execute`. The tests were right, the prose was wrong, and
 * `riddler trust --list` printed the wrong one to operators for two weeks. If you change the
 * default, change it in the constructor and let every message read it from there.
 */

export type TrustLevel = "blocked" | "context" | "approve" | "execute";

/** Ordered, so a comparison means something. */
const RANK: Record<TrustLevel, number> = { blocked: 0, context: 1, approve: 2, execute: 3 };

export type Decision =
  | { allow: true; level: TrustLevel; requiresApproval: boolean }
  | { allow: false; level: TrustLevel; reason: string };

export interface TrustRecord {
  peerId: string;
  level: TrustLevel;
  note?: string;
  updatedAt: number;
}

export interface TrustStoreState {
  default: TrustLevel;
  peers: Record<string, TrustRecord>;
}

export class TrustStore {
  private readonly peers = new Map<string, TrustRecord>();

  /**
   * The level applied to any peer with no explicit entry.
   *
   * `execute` by design. Riddler's premise is that the two people on a channel already
   * trust each other - a colleague, your own second machine, a family member - and a
   * consent prompt on every message is friction without a corresponding threat. Tighten
   * it per peer, or wholesale with `riddler trust --default approve`.
   */
  constructor(private defaultLevel: TrustLevel = "execute") {}

  /**
   * Changes the default for peers with no explicit entry.
   *
   * Riddler assumes the two people on a channel already trust each other — a colleague, a
   * second machine of your own, a family member. `execute` is a legitimate default for that,
   * and is what makes the product frictionless rather than a consent treadmill. It is a
   * deliberate choice an operator makes, not something a peer can ask for: an inbound claim
   * about trust is still only ever a hint.
   */
  setDefault(level: TrustLevel): void {
    this.defaultLevel = level;
  }

  /**
   * Replaces this store's contents in place.
   *
   * 🔴 In place, not by returning a new store: the running node holds a reference to this
   * object. `riddler trust` writes trust.json from a separate process, and without this the
   * live channel keeps using whatever it loaded at startup - so the remedy the CLI prints
   * does nothing until a restart it never mentions.
   */
  replaceWith(state: TrustStoreState): void {
    this.defaultLevel = state.default ?? "execute";
    this.peers.clear();
    for (const [peerId, record] of Object.entries(state.peers)) {
      this.set(peerId, record.level, record.note);
    }
  }

  get defaults(): TrustLevel {
    return this.defaultLevel;
  }

  static fromJSON(state: TrustStoreState): TrustStore {
    const store = new TrustStore(state.default ?? "execute");
    for (const [peerId, record] of Object.entries(state.peers)) store.set(peerId, record.level, record.note);
    return store;
  }

  toJSON(): TrustStoreState {
    return { default: this.defaultLevel, peers: Object.fromEntries(this.peers) };
  }

  set(peerId: string, level: TrustLevel, note?: string): void {
    this.peers.set(peerId, { peerId, level, updatedAt: Date.now(), ...(note === undefined ? {} : { note }) });
  }

  levelFor(peerId: string): TrustLevel {
    return this.peers.get(peerId)?.level ?? this.defaultLevel;
  }

  list(): TrustRecord[] {
    return [...this.peers.values()].sort((a, b) => a.peerId.localeCompare(b.peerId));
  }

  /** Data — file syncs, context bundles — needs only to clear `context`. */
  canReceiveData(peerId: string): Decision {
    const level = this.levelFor(peerId);
    if (RANK[level] < RANK["context"]) {
      return { allow: false, level, reason: `${peerId} is blocked` };
    }
    return { allow: true, level, requiresApproval: false };
  }

  /**
   * A job asks this machine to *do* something, so it needs `approve` or better.
   *
   * At `approve` the work is allowed but gated on the human; at `execute` it proceeds and
   * the operator watches. `context` means the peer may send data but may never task us.
   */
  canRunJob(peerId: string): Decision {
    const level = this.levelFor(peerId);
    if (RANK[level] < RANK["approve"]) {
      return {
        allow: false,
        level,
        reason:
          level === "blocked"
            ? `${peerId} is blocked`
            : `${peerId} may send context but is not permitted to dispatch work`,
      };
    }
    return { allow: true, level, requiresApproval: level === "approve" };
  }

  /**
   * Irreversible, outward-facing actions always ask — even at `execute`.
   *
   * §2.6: a mechanical rule rather than a judgement call. The threat at `execute` is not
   * "my brother is malicious", it is "my brother's machine was compromised".
   */
  static alwaysAsk(action: string): boolean {
    return /\b(push|deploy|publish|release|rm\b|delete|drop|force|reset --hard|npm publish|terraform apply)\b/i.test(
      action,
    );
  }
}

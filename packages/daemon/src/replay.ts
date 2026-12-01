/**
 * Duplicate and replay protection.
 *
 * 🔴 This is not optional, and the reason is worth stating plainly: mailbox delivery is
 * at-least-once by design (a message is leased and only dropped once acknowledged, so a
 * client that crashes mid-apply gets it again rather than losing it). That trade is correct
 * — a duplicate is recoverable and a loss is not — but it only holds if the receiver
 * actually discards repeats.
 *
 * A duplicate FileSync is harmless; the shadow repo reports it up-to-date. A duplicate
 * Job is not: it would run the work twice, spend twice, and potentially double any side
 * effect the first run had. Deduplication is what makes at-least-once safe.
 *
 * It also closes a replay window: an attacker who captured a sealed envelope cannot
 * re-inject it to make a job run again.
 */

export interface ReplayGuardOptions {
  /** Envelope ids remembered per peer. Bounded so a chatty peer cannot exhaust memory. */
  perPeer?: number;
  /** How long an id is remembered, in ms. Must exceed the mailbox ack lease. */
  ttlMs?: number;
}

interface PeerState {
  /** Insertion-ordered, so the oldest id is evicted first. */
  seen: Map<string, number>;
  highestSeq: number;
}

export class ReplayGuard {
  private readonly peers = new Map<string, PeerState>();
  private readonly perPeer: number;
  private readonly ttlMs: number;

  constructor(options: ReplayGuardOptions = {}) {
    this.perPeer = options.perPeer ?? 2_048;
    // Comfortably longer than Directory.ACK_LEASE_MS (5 min), so a message redelivered
    // after a lease lapse is still recognised as one we already applied.
    this.ttlMs = options.ttlMs ?? 60 * 60 * 1000;
  }

  /**
   * Returns true if this envelope has already been handled.
   *
   * Records it as seen either way, so the first caller wins and every repeat is rejected.
   */
  isDuplicate(from: string, envelopeId: string, seq: number): boolean {
    const now = Date.now();
    let state = this.peers.get(from);
    if (state === undefined) {
      state = { seen: new Map(), highestSeq: -1 };
      this.peers.set(from, state);
    }

    const previous = state.seen.get(envelopeId);
    if (previous !== undefined && now - previous < this.ttlMs) {
      // Refresh, so a peer that keeps retrying does not eventually get through by ageing.
      state.seen.set(envelopeId, now);
      return true;
    }

    state.seen.set(envelopeId, now);
    if (seq > state.highestSeq) state.highestSeq = seq;

    if (state.seen.size > this.perPeer) {
      // Map preserves insertion order, so the first key is the oldest.
      const oldest = state.seen.keys().next();
      if (!oldest.done) state.seen.delete(oldest.value);
    }
    return false;
  }

  /**
   * How far ahead of the last seen sequence number this envelope is.
   *
   * Reported rather than enforced: a gap is normal when a peer was offline and the mailbox
   * dropped expired mail, so refusing on a gap would break exactly the recovery case the
   * mailbox exists for. Surfacing it lets an operator see that something was missed.
   */
  gapBefore(from: string, seq: number): number {
    const state = this.peers.get(from);
    if (state === undefined || state.highestSeq < 0) return 0;
    return Math.max(0, seq - state.highestSeq - 1);
  }

  forget(from: string): void {
    this.peers.delete(from);
  }

  get trackedPeers(): number {
    return this.peers.size;
  }
}

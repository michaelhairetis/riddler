/**
 * Encryption as a transport decorator.
 *
 * Wraps any `Transport` so everything above it keeps sending plain `Envelope`s while
 * everything below it carries only MLS ciphertext. The node needed no changes to gain
 * end-to-end encryption, which is the payoff for making the transport a narrow seam in
 * Milestone A rather than threading crypto through the sync logic.
 *
 * 🔴 This is where the operator-blind claim becomes true in practice rather than in a unit
 * test: the signalling server and the mailbox only ever see the `sealed` envelope.
 */

import { randomUUID } from "node:crypto";

import { PROTOCOL_VERSION, decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";
import type { EnvelopeHandler, PeerId, Transport } from "@riddler/transport";

import type { GroupCrypto } from "./group.js";
import type { HandshakeKind } from "./session.js";

export interface EncryptedTransportOptions {
  inner: Transport;
  /**
   * The group, or a getter for it.
   *
   * A function, because a satellite has no group until its welcome arrives: the transport is
   * constructed first and the group appears later. `whenReady` is what a send waits on.
   */
  crypto: GroupCrypto | (() => GroupCrypto | null);
  roomId: string;
  /** Resolves once this peer is in the group and can seal. Omitted means already in. */
  whenReady?: Promise<void>;
  /**
   * 🔴 Where an `mls-handshake` goes. It is the one envelope that is NOT sealed and must
   * never be handed to the node: it is group management, not operator content.
   */
  onHandshake?: (from: PeerId, kind: HandshakeKind, payload: Uint8Array) => Promise<void> | void;
  /** Reports a message that could not be decrypted, rather than throwing into the socket. */
  onUndecryptable?: (from: PeerId, reason: string) => void;
}

export class EncryptedTransport implements Transport {
  private seq = 0;
  private handler: EnvelopeHandler | null = null;

  constructor(private readonly options: EncryptedTransportOptions) {
    // 🔴 Return the promise; do NOT void it. The transport contract is that delivery is
    // awaited end to end, and callers rely on it — `flush()` resolving means peers have
    // applied. Dropping the promise here turns every encrypted sync into a race that
    // passes under load-free unit tests and fails intermittently in real use.
    options.inner.onEnvelope((from, envelope) => this.receive(from, envelope));
  }

  get self(): PeerId {
    return this.options.inner.self;
  }

  peers(): PeerId[] {
    return this.options.inner.peers();
  }

  onEnvelope(handler: EnvelopeHandler): void {
    this.handler = handler;
  }

  async send(to: PeerId, envelope: Envelope): Promise<void> {
    // 🔴 Group management goes out in the clear. A welcome CANNOT be sealed — it is what
    // admits a peer who by definition cannot decrypt yet — and MLS has already encrypted it
    // to that device's published key package, so the server learns nothing from it.
    if (envelope.type === "mls-handshake") return await this.options.inner.send(to, envelope);
    await this.options.inner.send(to, await this.seal(envelope));
  }

  async broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]> {
    if (envelope.type === "mls-handshake") return await this.options.inner.broadcast(envelope);
    // Sealed once for the group, not per recipient — that is the point of MLS over
    // pairwise fan-out (RIDDLER.md §5).
    return await this.options.inner.broadcast(await this.seal(envelope));
  }

  async close(): Promise<void> {
    await this.options.inner.close();
  }

  /**
   * The group, once there is one.
   *
   * 🔴 A satellite is constructed before it has been welcomed, so the first thing it tries
   * to send would otherwise throw on a null group. Waiting is correct: the welcome is
   * seconds away and the alternative is dropping the operator's first message. It waits on
   * `whenReady` rather than polling so there is no interval to tune.
   */
  private async group(): Promise<GroupCrypto> {
    const read = (): GroupCrypto | null =>
      typeof this.options.crypto === "function" ? this.options.crypto() : this.options.crypto;

    const now = read();
    if (now !== null) return now;

    await this.options.whenReady;
    const after = read();
    if (after === null) throw new Error("not a member of this channel's group yet");
    return after;
  }

  private async seal(envelope: Envelope): Promise<Envelope> {
    const crypto = await this.group();
    const ciphertext = await crypto.seal(new TextEncoder().encode(encodeEnvelope(envelope)));
    return {
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      room: this.options.roomId,
      from: this.self,
      seq: this.seq++,
      ts: new Date().toISOString(),
      type: "sealed",
      payload: Buffer.from(ciphertext).toString("base64"),
      epoch: crypto.epoch,
    };
  }

  private async receive(from: PeerId, envelope: Envelope): Promise<void> {
    // Group management. Straight to the crypto layer; the node must never see it.
    if (envelope.type === "mls-handshake") {
      await this.options.onHandshake?.(
        from,
        envelope.kind,
        new Uint8Array(Buffer.from(envelope.payload, "base64")),
      );
      return;
    }

    if (envelope.type !== "sealed") {
      // Plaintext on an encrypted channel is either a downgrade attempt or a bug, and in
      // either case must not be processed as though it were authenticated.
      this.options.onUndecryptable?.(from, `refused an unencrypted ${envelope.type} envelope`);
      return;
    }

    let plaintext: Uint8Array | null;
    try {
      const crypto = await this.group();
      plaintext = await crypto.open(new Uint8Array(Buffer.from(envelope.payload, "base64")));
    } catch (error) {
      this.options.onUndecryptable?.(from, (error as Error).message);
      return;
    }

    // A commit or proposal rather than application data — the group advanced, nothing to
    // hand upward.
    if (plaintext === null) return;

    try {
      const inner = decodeEnvelope(new TextDecoder().decode(plaintext));
      await this.handler?.(from, inner);
    } catch (error) {
      this.options.onUndecryptable?.(from, `decrypted but malformed: ${(error as Error).message}`);
    }
  }
}

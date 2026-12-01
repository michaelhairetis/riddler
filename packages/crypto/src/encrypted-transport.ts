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

export interface EncryptedTransportOptions {
  inner: Transport;
  crypto: GroupCrypto;
  roomId: string;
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
    await this.options.inner.send(to, await this.seal(envelope));
  }

  async broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]> {
    // Sealed once for the group, not per recipient — that is the point of MLS over
    // pairwise fan-out (RIDDLER.md §5).
    return await this.options.inner.broadcast(await this.seal(envelope));
  }

  async close(): Promise<void> {
    await this.options.inner.close();
  }

  private async seal(envelope: Envelope): Promise<Envelope> {
    const ciphertext = await this.options.crypto.seal(new TextEncoder().encode(encodeEnvelope(envelope)));
    return {
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      room: this.options.roomId,
      from: this.self,
      seq: this.seq++,
      ts: new Date().toISOString(),
      type: "sealed",
      payload: Buffer.from(ciphertext).toString("base64"),
      epoch: this.options.crypto.epoch,
    };
  }

  private async receive(from: PeerId, envelope: Envelope): Promise<void> {
    if (envelope.type !== "sealed") {
      // Plaintext on an encrypted channel is either a downgrade attempt or a bug, and in
      // either case must not be processed as though it were authenticated.
      this.options.onUndecryptable?.(from, `refused an unencrypted ${envelope.type} envelope`);
      return;
    }

    let plaintext: Uint8Array | null;
    try {
      plaintext = await this.options.crypto.open(new Uint8Array(Buffer.from(envelope.payload, "base64")));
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

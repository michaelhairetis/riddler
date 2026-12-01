/**
 * The transport seam.
 *
 * Deliberately narrow, because it is swapped out twice: loopback for Milestone A, then
 * node-datachannel for Milestone B (BUILD-PLAN.md). Building the node against this
 * interface first is what makes that swap a configuration change rather than a rewrite.
 *
 * Envelopes are plaintext here. Milestone C inserts MLS beneath this layer, so nothing
 * above it needs to know encryption happened.
 */

import type { Envelope } from "@riddler/protocol";

export type PeerId = string;

export type EnvelopeHandler = (from: PeerId, envelope: Envelope) => void | Promise<void>;

export interface Transport {
  /** This node's own identity on the wire. */
  readonly self: PeerId;

  /** Everyone currently reachable. */
  peers(): PeerId[];

  /** Delivers to one peer. Rejects if the peer is unknown or unreachable. */
  send(to: PeerId, envelope: Envelope): Promise<void>;

  /** Delivers to everyone except self. Individual failures are reported, not thrown. */
  broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]>;

  /** Registers the inbound handler. Replaces any previous one. */
  onEnvelope(handler: EnvelopeHandler): void;

  close(): Promise<void>;
}

export class TransportError extends Error {
  constructor(message: string, readonly peer?: PeerId) {
    super(message);
    this.name = "TransportError";
  }
}

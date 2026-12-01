/**
 * In-memory transport for Milestone A.
 *
 * Two nodes in one process, so the whole product loop can be exercised with no network,
 * no NAT and no crypto. Envelopes are serialised and re-parsed on the way through even
 * though they never leave the process — a bug that produces an unencodable envelope
 * should fail here, in a fast test, rather than at Milestone B against a real peer.
 */

import { decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";

import { TransportError, type EnvelopeHandler, type PeerId, type Transport } from "./types.js";

/** The shared switchboard. Nodes join it to become reachable by name. */
export class LoopbackHub {
  private readonly endpoints = new Map<PeerId, LoopbackTransport>();

  /** Optional per-hop delay, for tests that care about ordering under latency. */
  constructor(private readonly delayMs = 0) {}

  connect(self: PeerId): Transport {
    if (this.endpoints.has(self)) {
      throw new TransportError(`peer already connected: ${self}`, self);
    }
    const endpoint = new LoopbackTransport(self, this);
    this.endpoints.set(self, endpoint);
    return endpoint;
  }

  /** @internal */
  peerIds(except: PeerId): PeerId[] {
    return [...this.endpoints.keys()].filter((id) => id !== except);
  }

  /** @internal */
  async deliver(from: PeerId, to: PeerId, wire: string): Promise<void> {
    const endpoint = this.endpoints.get(to);
    if (endpoint === undefined) throw new TransportError(`no such peer: ${to}`, to);
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    await endpoint.receive(from, decodeEnvelope(wire));
  }

  /** @internal */
  disconnect(self: PeerId): void {
    this.endpoints.delete(self);
  }
}

class LoopbackTransport implements Transport {
  private handler: EnvelopeHandler | null = null;

  constructor(
    readonly self: PeerId,
    private readonly hub: LoopbackHub,
  ) {}

  peers(): PeerId[] {
    return this.hub.peerIds(this.self);
  }

  async send(to: PeerId, envelope: Envelope): Promise<void> {
    await this.hub.deliver(this.self, to, encodeEnvelope(envelope));
  }

  async broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]> {
    const wire = encodeEnvelope(envelope);
    const failures: { to: PeerId; error: Error }[] = [];
    for (const to of this.peers()) {
      try {
        await this.hub.deliver(this.self, to, wire);
      } catch (error) {
        failures.push({ to, error: error as Error });
      }
    }
    return failures;
  }

  onEnvelope(handler: EnvelopeHandler): void {
    this.handler = handler;
  }

  /** @internal */
  async receive(from: PeerId, envelope: Envelope): Promise<void> {
    await this.handler?.(from, envelope);
  }

  async close(): Promise<void> {
    this.hub.disconnect(this.self);
    this.handler = null;
  }
}

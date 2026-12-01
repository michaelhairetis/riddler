/**
 * Server-relayed transport — envelopes travel over one WebSocket instead of a direct
 * peer-to-peer channel.
 *
 * **Why this exists, and why it is the default.** Peer-to-peer buys a shorter path and
 * cheaper bandwidth. It costs NAT traversal: hole punching assumes the external port a STUN
 * server observed is the port a peer should aim at, which symmetric NAT and CGNAT break. A
 * relay has no such assumption — both peers dial *out* to a server that is listening, which
 * is the one thing every network permits. It works on hotel wifi, on mobile data, and behind
 * a corporate firewall.
 *
 * 🔴 It changes nothing about the security claim. MLS sits ABOVE the transport, so the
 * server relays ciphertext it has no key for, exactly as it would have relayed TURN traffic.
 * "End-to-end encrypted" is the property that matters; "peer-to-peer" was a means to it.
 *
 * It also subsumes the mailbox. A message to an absent peer is stored by the same code path
 * that relays one to a present peer, so store-and-forward stops being a separate subsystem
 * the client has to remember to drain.
 */

import { decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";
import WebSocket from "ws";

import { TransportError, type EnvelopeHandler, type PeerId, type Transport } from "./types.js";

/** SDP/ICE passing through the same socket, so a direct channel can be negotiated. */
export type SignalHandler = (from: PeerId, data: unknown) => void;

/** Told when the room's membership changes, so an upgrade can be attempted. */
export type PeersHandler = (peers: PeerId[]) => void;

export interface RelayOptions {
  self: PeerId;
  roomId: string;
  /** ws:// or wss:// — the signalling endpoint, which also carries envelopes. */
  url: string;
  token?: string;
  /** Reconnect backoff ceiling. */
  maxBackoffMs?: number;
  onLog?: (line: string) => void;
}

export class RelayTransport implements Transport {
  private ws: WebSocket | null = null;
  private handler: EnvelopeHandler | null = null;
  private signalHandler: SignalHandler | null = null;
  private peersHandler: PeersHandler | null = null;
  private undeliverableHandler: ((to: PeerId, envelope: Envelope) => void) | null = null;
  private known = new Set<PeerId>();
  private closed = false;
  private backoff = 500;
  /** Queued while the socket is down, so a brief drop does not lose a sync. */
  private readonly outbox: { to: PeerId; wire: string }[] = [];

  /**
   * Inbound envelopes that arrived before a handler was attached.
   *
   * 🔴 Keep this even though the server no longer drains a mailbox on connect. A peer that
   * is already in the room can send the instant our socket opens, which is before the
   * caller has had a chance to call `onEnvelope`; without the buffer that envelope is
   * delivered to nobody and silently lost.
   */
  private readonly inbox: { from: PeerId; envelope: Envelope }[] = [];

  private constructor(
    readonly self: PeerId,
    private readonly options: RelayOptions,
  ) {}

  static async connect(options: RelayOptions): Promise<RelayTransport> {
    const transport = new RelayTransport(options.self, options);
    await transport.open();
    return transport;
  }

  /**
   * Peers currently connected to the room.
   *
   * 🔴 Since the mailbox was removed this means exactly what it says: a peer missing here
   * is NOT reachable, and a send to them comes back `undeliverable`. It used to be a
   * latency signal rather than a delivery failure, because the server held the message.
   * Callers that want the old behaviour wrap this transport in the daemon's local outbox.
   */
  peers(): PeerId[] {
    return [...this.known];
  }

  onEnvelope(handler: EnvelopeHandler): void {
    this.handler = handler;
    // Anything that landed before now, in order.
    const pending = this.inbox.splice(0);
    void (async () => {
      for (const { from, envelope } of pending) await handler(from, envelope);
    })();
  }

  /**
   * Subscribes to SDP/ICE relayed by the server.
   *
   * The signalling socket is open anyway — a direct channel cannot be negotiated without
   * it — so carrying envelopes on it as a fallback costs nothing extra.
   */
  onSignal(handler: SignalHandler): void {
    this.signalHandler = handler;
  }

  onPeersChanged(handler: PeersHandler): void {
    this.peersHandler = handler;
  }

  /**
   * The server could not deliver because the recipient is not connected.
   *
   * Nothing was stored anywhere. The envelope is handed straight back so the caller can
   * queue it locally — see `withOutbox` in the daemon.
   */
  onUndeliverable(handler: (to: PeerId, envelope: Envelope) => void): void {
    this.undeliverableHandler = handler;
  }

  /** Sends an SDP offer/answer or ICE candidate to a peer. */
  sendSignal(to: PeerId, data: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "signal", to, data }));
    }
  }

  async send(to: PeerId, envelope: Envelope): Promise<void> {
    const wire = JSON.stringify({ type: "envelope", to, payload: encodeEnvelope(envelope) });
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(wire);
      return;
    }
    if (this.closed) throw new TransportError("transport is closed", to);
    this.outbox.push({ to, wire });
  }

  /**
   * Sends to every known peer individually.
   *
   * One MLS seal, many envelopes: the ciphertext is identical for all of them, so this is
   * still O(1) in encryption even though it is O(n) in frames.
   */
  async broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]> {
    const failures: { to: PeerId; error: Error }[] = [];
    for (const to of this.peers()) {
      try {
        await this.send(to, envelope);
      } catch (error) {
        failures.push({ to, error: error as Error });
      }
    }
    return failures;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.ws?.close();
    this.ws = null;
    this.known.clear();
  }

  /** Resolves once at least `count` peers are known, or rejects on timeout. */
  async waitForPeers(count = 1, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.known.size < count) {
      if (Date.now() > deadline) throw new TransportError("timed out waiting for peers");
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // ─── socket ────────────────────────────────────────────────────────────────

  private async open(): Promise<void> {
    const url = new URL(this.options.url);
    url.searchParams.set("peer", this.self);
    url.searchParams.set("room", this.options.roomId);
    if (this.options.token !== undefined) url.searchParams.set("token", this.options.token);

    const ws = new WebSocket(url.toString());
    this.ws = ws;

    // 🔴 Listeners are attached BEFORE awaiting open, and the order matters.
    //
    // The server sends `welcome` and then drains the mailbox the instant the socket opens.
    // Awaiting the open event first yields to the event loop, and those frames arrive
    // during that yield — with no 'message' listener attached, ws discards them. The result
    // is silent loss of exactly the held messages store-and-forward exists to deliver, plus
    // an empty peer list. Register first, await second.
    ws.on("message", (raw) => void this.onMessage(raw.toString()));
    ws.on("close", () => this.onDisconnect());
    ws.on("error", () => undefined); // surfaced via close

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (error) => reject(error));
    });

    this.backoff = 500;
    this.flushOutbox();
  }

  private flushOutbox(): void {
    while (this.outbox.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
      const next = this.outbox.shift();
      if (next !== undefined) this.ws.send(next.wire);
    }
  }

  /**
   * Reconnects with backoff.
   *
   * Anything sent while the socket was down sits in the in-memory `outbox` above and goes
   * out on reconnect. That buffer dies with the process; the durable one that survives a
   * reboot is the daemon's.
   */
  private onDisconnect(): void {
    if (this.closed) return;
    this.known.clear();
    const delay = Math.min(this.backoff, this.options.maxBackoffMs ?? 30_000);
    this.backoff = Math.min(this.backoff * 2, this.options.maxBackoffMs ?? 30_000);
    this.options.onLog?.(`disconnected; retrying in ${delay}ms`);
    setTimeout(() => {
      if (this.closed) return;
      void this.open().catch(() => this.onDisconnect());
    }, delay).unref?.();
  }

  private async onMessage(raw: string): Promise<void> {
    let message: {
      type?: string;
      self?: string;
      peers?: string[];
      peer?: string;
      from?: string;
      to?: string;
      payload?: string;
      data?: unknown;
    };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }

    switch (message.type) {
      case "welcome":
        this.known = new Set(message.peers ?? []);
        this.peersHandler?.([...this.known]);
        break;
      case "joined":
        if (message.peer !== undefined) this.known.add(message.peer);
        this.peersHandler?.([...this.known]);
        break;
      case "left":
        if (message.peer !== undefined) this.known.delete(message.peer);
        this.peersHandler?.([...this.known]);
        break;
      case "signal":
        if (message.from !== undefined) this.signalHandler?.(message.from, message.data);
        break;
      case "envelope": {
        if (message.from === undefined || message.payload === undefined) return;
        try {
          const envelope = decodeEnvelope(message.payload);
          // Route on the stamped sender rather than `known`: the frame can arrive in the
          // same tick as the `joined` that adds them.
          if (this.handler === null) {
            this.inbox.push({ from: message.from, envelope });
          } else {
            await this.handler(message.from, envelope);
          }
        } catch (error) {
          this.options.onLog?.(`dropping bad envelope from ${message.from}: ${(error as Error).message}`);
        }
        break;
      }
      case "undeliverable": {
        if (message.to === undefined || message.payload === undefined) return;
        try {
          this.undeliverableHandler?.(message.to, decodeEnvelope(message.payload));
        } catch {
          this.options.onLog?.(`dropping an undeliverable notice for ${message.to}: bad payload`);
        }
        break;
      }
      case "error":
        this.options.onLog?.("relay refused the connection");
        break;
      default:
        break;
    }
  }
}

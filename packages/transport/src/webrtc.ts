/**
 * The real data plane: WebRTC data channels via node-datachannel.
 *
 * RIDDLER.md §4 chose this over hyperswarm deliberately — a DHT would route around the
 * signalling server and dissolve the billing choke point, whereas WebRTC keeps the operator
 * in the handshake by design and brings battle-tested ICE/STUN/TURN instead of hand-written
 * hole punching.
 *
 * The server sees SDP and ICE. It never sees an envelope.
 */

import { randomUUID } from "node:crypto";

import { decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";
import { DataChannel, PeerConnection } from "node-datachannel";
import WebSocket from "ws";

import { Reassembler, chunk } from "./chunking.js";
import { TransportError, type EnvelopeHandler, type PeerId, type Transport } from "./types.js";

export interface WebRtcOptions {
  self: PeerId;
  roomId: string;
  /** e.g. ws://127.0.0.1:8020 */
  signalingUrl: string;
  token?: string;
  iceServers?: string[];
  /** How long to wait for a data channel to open before giving up on a peer. */
  connectTimeoutMs?: number;
  onLog?: (line: string) => void;
}

interface Session {
  pc: PeerConnection;
  dc: DataChannel | null;
  reassembler: Reassembler;
  open: boolean;
  /** Resolves when the channel opens; lets send() wait out a handshake in progress. */
  ready: Promise<void>;
  markReady: () => void;
  markFailed: (error: Error) => void;
}

export class WebRtcTransport implements Transport {
  private ws: WebSocket | null = null;
  private handler: EnvelopeHandler | null = null;
  private readonly sessions = new Map<PeerId, Session>();
  private closed = false;

  private constructor(
    readonly self: PeerId,
    private readonly options: WebRtcOptions,
  ) {}

  static async connect(options: WebRtcOptions): Promise<WebRtcTransport> {
    const transport = new WebRtcTransport(options.self, options);
    await transport.openSignaling();
    return transport;
  }

  peers(): PeerId[] {
    return [...this.sessions.entries()].filter(([, s]) => s.open).map(([id]) => id);
  }

  async send(to: PeerId, envelope: Envelope): Promise<void> {
    const session = this.sessions.get(to);
    if (session === undefined) throw new TransportError(`no session with ${to}`, to);
    await session.ready;
    if (session.dc === null || !session.open) throw new TransportError(`channel to ${to} is closed`, to);

    const messageId = randomUUID();
    for (const piece of chunk(messageId, encodeEnvelope(envelope))) {
      session.dc.sendMessage(piece);
    }
  }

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

  onEnvelope(handler: EnvelopeHandler): void {
    this.handler = handler;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [, session] of this.sessions) {
      try {
        session.dc?.close();
        session.pc.close();
      } catch {
        // Already torn down.
      }
    }
    this.sessions.clear();
    this.ws?.close();
    this.ws = null;
  }

  /** Waits until at least `count` peers have an open channel, or rejects on timeout. */
  async waitForPeers(count = 1, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.peers().length < count) {
      if (Date.now() > deadline) throw new TransportError("timed out waiting for peers");
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // ─── signalling ────────────────────────────────────────────────────────────

  private async openSignaling(): Promise<void> {
    const url = new URL(this.options.signalingUrl);
    url.searchParams.set("peer", this.self);
    url.searchParams.set("room", this.options.roomId);
    if (this.options.token !== undefined) url.searchParams.set("token", this.options.token);

    const ws = new WebSocket(url.toString());
    this.ws = ws;

    /**
     * 🔴 THE MESSAGE HANDLER GOES ON BEFORE THE AWAIT, AND MUST STAY THERE.
     *
     * The server sends `welcome`, which carries the entire roster, the instant it accepts the
     * socket. `await` on the open event resumes a tick later, and a frame that arrives with no
     * `message` listener is **discarded** — so attaching afterwards loses the roster whenever
     * the server is quick, which on a LAN or loopback is always.
     *
     * It hid for months because of what the loss costs, which depends entirely on how the two
     * names sort. The joiner offers only to peers it learns about, and `isInitiator` is
     * lexicographic:
     *
     *   - joiner sorts AFTER everyone present → they offer to it, triggered by `joined`, and
     *     the lost roster costs nothing. Every test did this: mike-1 then mike-2, aaa/bbb/ccc.
     *   - joiner sorts BEFORE someone present → IT was the one meant to offer, never learns
     *     the peer exists, and both ends wait for the other until the handshake times out.
     *
     * So whether two machines could talk at all depended on their peer names, with no error
     * naming the cause. Found 2026-12-06 writing the test for the full-mesh claim on the
     * website: priya/marcus/aisha happens to be descending, so nothing connected.
     */
    ws.on("message", (raw) => void this.onSignal(raw.toString()));

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (error) => reject(error));
    });
  }

  private async onSignal(raw: string): Promise<void> {
    let message: { type?: string; peers?: string[]; peer?: string; from?: string; data?: unknown; message?: string };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }

    switch (message.type) {
      case "welcome":
        // Connect to everyone already here; the initiator rule below decides who offers.
        for (const peer of message.peers ?? []) this.ensureSession(peer);
        break;
      case "joined":
        if (message.peer !== undefined) this.ensureSession(message.peer);
        break;
      case "left":
        if (message.peer !== undefined) this.dropSession(message.peer);
        break;
      case "signal":
        if (message.from !== undefined) this.onPeerSignal(message.from, message.data);
        break;
      case "error":
        this.options.onLog?.(`signalling refused: ${message.message ?? "unknown"}`);
        break;
      default:
        break;
    }
  }

  /**
   * Deterministic initiator, by lexicographic id.
   *
   * Without a fixed rule both sides offer simultaneously ("glare") and the handshake
   * deadlocks. Comparing ids needs no coordination and gives the same answer on both ends.
   */
  private isInitiator(other: PeerId): boolean {
    return this.self < other;
  }

  private ensureSession(peer: PeerId): Session {
    const existing = this.sessions.get(peer);
    if (existing !== undefined) return existing;

    const pc = new PeerConnection(`${this.self}->${peer}`, {
      iceServers: this.options.iceServers ?? ["stun:stun.l.google.com:19302"],
    });

    let markReady!: () => void;
    let markFailed!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      markFailed = reject;
    });
    // An unobserved rejection here would be an unhandled rejection; send() awaits it.
    ready.catch(() => undefined);

    const session: Session = { pc, dc: null, reassembler: new Reassembler(), open: false, ready, markReady, markFailed };
    this.sessions.set(peer, session);

    pc.onLocalDescription((sdp, type) => this.signal(peer, { sdp, type }));
    pc.onLocalCandidate((candidate, mid) => this.signal(peer, { candidate, mid }));
    pc.onDataChannel((dc) => this.attachChannel(peer, session, dc));

    if (this.isInitiator(peer)) {
      this.attachChannel(peer, session, pc.createDataChannel("riddler"));
    }

    const timeout = this.options.connectTimeoutMs ?? 20_000;
    setTimeout(() => {
      if (!session.open && !this.closed) {
        session.markFailed(new TransportError(`handshake with ${peer} timed out`, peer));
      }
    }, timeout).unref?.();

    return session;
  }

  private attachChannel(peer: PeerId, session: Session, dc: DataChannel): void {
    session.dc = dc;
    dc.onOpen(() => {
      session.open = true;
      session.markReady();
      this.options.onLog?.(`channel open with ${peer}`);
    });
    dc.onClosed(() => {
      session.open = false;
    });
    dc.onError((error) => this.options.onLog?.(`channel error with ${peer}: ${error}`));
    dc.onMessage((raw) => void this.onChannelMessage(peer, session, raw));
  }

  private async onChannelMessage(
    peer: PeerId,
    session: Session,
    raw: string | Buffer | ArrayBuffer,
  ): Promise<void> {
    try {
      // libdatachannel may hand back a binary frame even for text we sent.
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw).toString("utf8");
      const complete = session.reassembler.push(text);
      if (complete === null) return;
      const envelope = decodeEnvelope(complete);
      await this.handler?.(peer, envelope);
    } catch (error) {
      // A peer that sends garbage must not take the transport down.
      this.options.onLog?.(`dropping bad message from ${peer}: ${(error as Error).message}`);
    }
  }

  private onPeerSignal(peer: PeerId, data: unknown): void {
    const session = this.ensureSession(peer);
    const payload = data as { sdp?: string; type?: string; candidate?: string; mid?: string };
    try {
      if (typeof payload.sdp === "string" && typeof payload.type === "string") {
        session.pc.setRemoteDescription(payload.sdp, payload.type as "offer" | "answer");
      } else if (typeof payload.candidate === "string") {
        session.pc.addRemoteCandidate(payload.candidate, payload.mid ?? "0");
      }
    } catch (error) {
      this.options.onLog?.(`bad signal from ${peer}: ${(error as Error).message}`);
    }
  }

  private dropSession(peer: PeerId): void {
    const session = this.sessions.get(peer);
    if (session === undefined) return;
    try {
      session.dc?.close();
      session.pc.close();
    } catch {
      // Already gone.
    }
    this.sessions.delete(peer);
  }

  private signal(to: PeerId, data: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "signal", to, data }));
  }
}

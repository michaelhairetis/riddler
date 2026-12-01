/**
 * The transport riddler actually uses: **direct peer-to-peer first, relayed only when the
 * network refuses.**
 *
 * One WebSocket to the server carries signalling — which a direct channel cannot be
 * negotiated without — and doubles as the fallback path and the mailbox drain. On top of
 * that, a WebRTC data channel is attempted with every peer. If it opens, that peer's traffic
 * goes direct and the server sees nothing but the handshake. If it does not — symmetric NAT,
 * CGNAT, a corporate firewall — that peer's traffic rides the socket that was already open.
 *
 * Three properties this shape has that picking one or the other does not:
 *
 *   - **Per peer, not per room.** With three peers, two can be direct while the third is
 *     relayed. Nobody is downgraded because somebody else is behind a bad NAT.
 *   - **No timeout to guess.** The fallback is not "wait 15s then switch"; the socket is
 *     already there, so relayed is simply what a peer gets until its direct channel opens.
 *   - **It degrades instead of failing.** The end user never has to diagnose NAT, which they
 *     could not fix anyway.
 *
 * 🔴 Direct or relayed, MLS sits above this layer. The server never holds a key.
 */

import { randomUUID } from "node:crypto";

import { decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";
import { DataChannel, PeerConnection } from "node-datachannel";

import { Reassembler, chunk } from "./chunking.js";
import { RelayTransport } from "./relay.js";
import { TransportError, type EnvelopeHandler, type PeerId, type Transport } from "./types.js";

export type PeerMode = "direct" | "relayed" | "offline";

export interface HybridOptions {
  self: PeerId;
  roomId: string;
  /** ws:// or wss:// — signalling, relay fallback and mailbox drain, all on one socket. */
  url: string;
  token?: string;
  iceServers?: string[];
  /** Set false to skip direct attempts entirely (useful for testing the fallback). */
  tryDirect?: boolean;
  /** Told when a peer's path changes, so the operator can see what they got. */
  onModeChange?: (peer: PeerId, mode: PeerMode) => void;
  onLog?: (line: string) => void;
}

interface Direct {
  pc: PeerConnection;
  dc: DataChannel | null;
  reassembler: Reassembler;
  open: boolean;
  /** When this attempt began, so a stalled handshake can be retried rather than kept. */
  startedAt: number;
  /** When the data channel opened. Null while down — this is what `status` reports as uptime. */
  openedAt: number | null;
}

/** How long a handshake may sit unopened before it is treated as dead and retried. */
const UPGRADE_RETRY_MS = 30_000;

export class HybridTransport implements Transport {
  private readonly relay: RelayTransport;
  private readonly direct = new Map<PeerId, Direct>();
  private handler: EnvelopeHandler | null = null;

  /**
   * Envelopes that arrived before the caller attached a handler.
   *
   * 🔴 The same hazard as in RelayTransport, one layer up — and it bites every layer that
   * re-dispatches. The server drains the mailbox the moment the socket opens, the relay
   * flushes its own buffer into this class during `connect()`, and the caller only gets to
   * call `onEnvelope` once `connect()` returns. Without a buffer here too, held messages
   * are delivered to a null handler and lost, already acked by the server.
   */
  private readonly inbox: { from: PeerId; envelope: Envelope }[] = [];

  /** @internal */ closed = false;
  /** @internal */ retryTimer: NodeJS.Timeout | null = null;

  private constructor(
    readonly self: PeerId,
    private readonly options: HybridOptions,
    relay: RelayTransport,
  ) {
    this.relay = relay;
  }

  static async connect(options: HybridOptions): Promise<HybridTransport> {
    const relay = await RelayTransport.connect({
      self: options.self,
      roomId: options.roomId,
      url: options.url,
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
    });

    const transport = new HybridTransport(options.self, options, relay);

    // Envelopes arriving over the socket — either a relayed peer, or the mailbox drain.
    relay.onEnvelope((from, envelope) => transport.deliver(from, envelope));
    relay.onSignal((from, data) => transport.onSignal(from, data));
    relay.onPeersChanged((peers) => transport.onPeers(peers));

    if (options.tryDirect !== false) {
      for (const peer of relay.peers()) transport.upgrade(peer);
      // A single attempt is not enough: ICE can fail transiently, and a peer that restarts
      // may not produce an event this side can act on. Re-check periodically so a relayed
      // peer gets promoted to direct as soon as it becomes possible.
      transport.retryTimer = setInterval(() => {
        if (transport.closed) return;
        for (const peer of relay.peers()) transport.upgrade(peer);
      }, UPGRADE_RETRY_MS);
      transport.retryTimer.unref?.();
    }
    return transport;
  }

  peers(): PeerId[] {
    return this.relay.peers();
  }

  /** What path each peer is currently on. Worth showing an operator. */
  modeOf(peer: PeerId): PeerMode {
    if (this.direct.get(peer)?.open === true) return "direct";
    return this.relay.peers().includes(peer) ? "relayed" : "offline";
  }

  modes(): Record<PeerId, PeerMode> {
    const out: Record<PeerId, PeerMode> = {};
    for (const peer of this.relay.peers()) out[peer] = this.modeOf(peer);
    return out;
  }

  /**
   * Everything `riddler status` reports about one peer's connection.
   *
   * 🔴 The address is only knowable HERE. Once ICE settles, the selected candidate pair is the
   * only record of which path actually won, and it lives on the PeerConnection — the layers
   * above see an opaque `send`. An operator debugging "is this really peer-to-peer, and is it
   * the machine I think it is" has nowhere else to look.
   *
   * `address` is absent for a relayed peer by definition: there is no direct path, so the only
   * address involved is the server's, and reporting that would read like a direct connection to
   * the wrong host. `rtt` is a real round trip, which is also the honest way to tell a nearby
   * peer from one on another continent.
   */
  detail(peer: PeerId): { mode: PeerMode; since: number | null; address: string | null; rtt: number | null } {
    const channel = this.direct.get(peer);
    const mode = this.modeOf(peer);
    if (channel === undefined || !channel.open) {
      return { mode, since: null, address: null, rtt: null };
    }
    let address: string | null = null;
    let rtt: number | null = null;
    try {
      const pair = channel.pc.getSelectedCandidatePair();
      if (pair !== null) {
        // 🔴 An IPv6 address is already full of colons, so `addr:port` is unreadable and
        // genuinely ambiguous — the first real peer this reported was
        // `2600:1702:...:592c:38019`, where nothing says which colon starts the port.
        // Brackets are the standard answer (RFC 3986) and what every other tool prints.
        const host = pair.remote.address.includes(":") ? `[${pair.remote.address}]` : pair.remote.address;
        address = `${host}:${pair.remote.port}`;
      }
      const measured = channel.pc.rtt();
      // The addon reports a negative or zero rtt before the first measurement lands.
      if (typeof measured === "number" && measured > 0) rtt = measured;
    } catch {
      // A channel that closes mid-call must not take `status` down with it. Reporting an
      // incomplete line beats refusing to report at all, which is the state we are fixing.
    }
    return { mode, since: channel.openedAt ?? null, address, rtt };
  }

  details(): Record<PeerId, { mode: PeerMode; since: number | null; address: string | null; rtt: number | null }> {
    const out: Record<PeerId, ReturnType<HybridTransport["detail"]>> = {};
    for (const peer of this.relay.peers()) out[peer] = this.detail(peer);
    return out;
  }

  private peersHandler: ((peers: PeerId[]) => void) | null = null;

  onEnvelope(handler: EnvelopeHandler): void {
    this.handler = handler;
    const pending = this.inbox.splice(0);
    void (async () => {
      for (const { from, envelope } of pending) await handler(from, envelope);
    })();
  }

  /**
   * 🔴 Does NOT delegate to `relay.onPeersChanged`, which replaces its single handler.
   * Hybrid registers its own there at connect time to drive direct-channel upgrades, so
   * delegating would silently disable upgrading and leave every peer on the relay.
   */
  onPeersChanged(handler: (peers: PeerId[]) => void): void {
    this.peersHandler = handler;
  }

  /**
   * The server could not deliver: the recipient is not connected and nothing was stored.
   *
   * Forwarded straight from the relay so the daemon's local outbox can queue the envelope
   * on this machine. See `withOutbox`.
   */
  onUndeliverable(handler: (to: PeerId, envelope: Envelope) => void): void {
    this.relay.onUndeliverable(handler);
  }

  /**
   * Sends to one peer, preferring the direct channel, falling back to the relay.
   *
   * 🔴 Both paths require the recipient to be CONNECTED. The server stores nothing, so a
   * send to an absent peer comes back as `undeliverable` rather than being held. Wrap this
   * in the daemon's `withOutbox` to queue it on local disk instead.
   */
  async send(to: PeerId, envelope: Envelope): Promise<void> {
    if (this.closed) throw new TransportError("transport is closed", to);

    const channel = this.direct.get(to);
    if (channel?.open === true && channel.dc !== null) {
      const messageId = randomUUID();
      // Data channels cap a single message well below an 8 MB bundle.
      for (const piece of chunk(messageId, encodeEnvelope(envelope))) channel.dc.sendMessage(piece);
      return;
    }
    await this.relay.send(to, envelope);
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

  async close(): Promise<void> {
    this.closed = true;
    if (this.retryTimer !== null) clearInterval(this.retryTimer);
    this.retryTimer = null;
    for (const [, channel] of this.direct) {
      try {
        channel.dc?.close();
        channel.pc.close();
      } catch {
        // Already torn down.
      }
    }
    this.direct.clear();
    await this.relay.close();
  }

  async waitForPeers(count = 1, timeoutMs = 15_000): Promise<void> {
    await this.relay.waitForPeers(count, timeoutMs);
  }

  /** Waits for a peer to be reachable directly. Only useful in tests and diagnostics. */
  async waitForDirect(peer: PeerId, timeoutMs = 20_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.modeOf(peer) === "direct") return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  // ─── direct channel ────────────────────────────────────────────────────────

  private onPeers(peers: PeerId[]): void {
    this.peersHandler?.(peers);
    if (this.options.tryDirect === false || this.closed) return;
    for (const peer of peers) this.upgrade(peer);
    // Forget channels for peers who left, so a rejoin negotiates cleanly.
    for (const [peer] of this.direct) {
      if (!peers.includes(peer)) this.teardown(peer);
    }
  }

  /**
   * Attempts a direct channel. Harmless if it fails — the peer simply stays relayed.
   *
   * The initiator is decided by comparing ids. Without a fixed rule both sides offer at
   * once ("glare") and the handshake deadlocks.
   */
  private upgrade(peer: PeerId): void {
    if (peer === this.self) return;

    const existing = this.direct.get(peer);
    if (existing !== undefined) {
      // An open channel is left alone. A channel that is NOT open and has had time to
      // negotiate is dead - a peer that restarted, or a handshake that failed - and
      // keeping it would pin this peer to the relay forever.
      if (existing.open || Date.now() - existing.startedAt < UPGRADE_RETRY_MS) return;
      this.teardown(peer);
    }

    const pc = new PeerConnection(`${this.self}->${peer}`, {
      iceServers: this.options.iceServers ?? ["stun:stun.l.google.com:19302"],
    });
    const channel: Direct = { pc, dc: null, reassembler: new Reassembler(), open: false, startedAt: Date.now(), openedAt: null };
    this.direct.set(peer, channel);

    pc.onLocalDescription((sdp, type) => this.relay.sendSignal(peer, { sdp, type }));
    pc.onLocalCandidate((candidate, mid) => this.relay.sendSignal(peer, { candidate, mid }));
    pc.onDataChannel((dc) => this.attach(peer, channel, dc));

    if (this.self < peer) this.attach(peer, channel, pc.createDataChannel("riddler"));
  }

  private attach(peer: PeerId, channel: Direct, dc: DataChannel): void {
    channel.dc = dc;
    dc.onOpen(() => {
      channel.open = true;
      // When the channel actually OPENED, not when the attempt started. `startedAt` already
      // holds the latter and they can be half a minute apart across a slow ICE negotiation,
      // so reporting it as uptime would overstate a connection that is barely up.
      channel.openedAt = Date.now();
      this.options.onLog?.(`direct channel with ${peer}`);
      this.options.onModeChange?.(peer, "direct");
    });
    dc.onClosed(() => {
      channel.open = false;
      channel.openedAt = null;
      // Not a failure: traffic silently returns to the relay.
      this.options.onModeChange?.(peer, this.modeOf(peer));
    });
    dc.onError(() => undefined);
    dc.onMessage((raw) => void this.onDirectMessage(peer, channel, raw));
  }

  private async onDirectMessage(peer: PeerId, channel: Direct, raw: string | Buffer | ArrayBuffer): Promise<void> {
    try {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw).toString("utf8");
      const complete = channel.reassembler.push(text);
      if (complete === null) return;
      await this.deliver(peer, decodeEnvelope(complete));
    } catch (error) {
      this.options.onLog?.(`dropping bad direct message from ${peer}: ${(error as Error).message}`);
    }
  }

  private onSignal(peer: PeerId, data: unknown): void {
    if (this.options.tryDirect === false || this.closed) return;
    this.upgrade(peer);
    const channel = this.direct.get(peer);
    if (channel === undefined) return;

    const payload = data as { sdp?: string; type?: string; candidate?: string; mid?: string };
    try {
      if (typeof payload.sdp === "string" && typeof payload.type === "string") {
        channel.pc.setRemoteDescription(payload.sdp, payload.type as "offer" | "answer");
      } else if (typeof payload.candidate === "string") {
        channel.pc.addRemoteCandidate(payload.candidate, payload.mid ?? "0");
      }
    } catch (error) {
      // A failed negotiation leaves the peer relayed, which still works.
      this.options.onLog?.(`signal from ${peer} rejected: ${(error as Error).message}`);
    }
  }

  private teardown(peer: PeerId): void {
    const channel = this.direct.get(peer);
    if (channel === undefined) return;
    try {
      channel.dc?.close();
      channel.pc.close();
    } catch {
      // Already gone.
    }
    this.direct.delete(peer);
  }

  private async deliver(from: PeerId, envelope: Envelope): Promise<void> {
    if (this.handler === null) {
      this.inbox.push({ from, envelope });
      return;
    }
    await this.handler(from, envelope);
  }
}

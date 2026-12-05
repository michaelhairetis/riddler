/**
 * Signalling — the part of the server that cannot be designed away.
 *
 * ARCHITECTURE-DIAGRAMS.md §1.2: nothing on the internet tells peer A where peer B is, and
 * two peers behind NAT cannot call each other without a third party observing both external
 * mappings and telling them to punch simultaneously. That is this file, and it is the one
 * part of riddler that somebody has to run. It is why the public directory takes donations,
 * and why running your own is a first-class path rather than an afterthought.
 *
 * 🔴 It relays SDP and ICE. It never sees a riddler envelope, and must never be given a
 * reason to — the data plane is peer-to-peer and encrypted above this layer.
 */

import { createServer, type Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

export interface SignalMessage {
  type: "signal";
  to: string;
  from: string;
  /** Opaque SDP/ICE blob. The server does not parse it. */
  data: unknown;
}

/**
 * A riddler envelope being relayed between peers.
 *
 * 🔴 `payload` is MLS ciphertext. The server routes it by recipient and stores it when the
 * recipient is away. It has no key, so relaying changes nothing about what the operator can
 * read — the end-to-end guarantee lives above this layer, not in the network path.
 */
export interface RelayMessage {
  type: "envelope";
  to: string;
  from: string;
  payload: string;
}

type ServerMessage =
  | { type: "welcome"; self: string; peers: string[] }
  | RelayMessage
  | { type: "joined"; peer: string }
  | { type: "left"; peer: string }
  /**
   * The recipient was not connected, so nothing was delivered and nothing was kept.
   *
   * The payload is echoed back deliberately: the sender queues it in its own outbox and
   * retries when the peer reappears. Without the echo the client would have to keep its own
   * copy of every frame in flight just in case.
   */
  | { type: "undeliverable"; to: string; from: string; payload: string }
  | { type: "error"; message: string }
  | SignalMessage;

interface Member {
  peerId: string;
  socket: WebSocket;
  /** Simple token bucket, refilled lazily on use. */
  budget: number;
  refilledAt: number;
}

/** Decides whether a connection may join a room at all — the entitlement gate (§3.2). */
export type Authorizer = (params: {
  peerId: string;
  roomId: string;
  token: string | null;
}) => boolean | Promise<boolean>;

export interface SignalingOptions {
  port?: number;
  host?: string;
  /** Enables envelope relay between two live peers. Omitted means signalling only. */
  relay?: boolean;
  /**
   * Signal frames one peer may send per second before the rest are dropped.
   *
   * A handshake is a short burst of SDP and ICE — tens of frames, not thousands. Without a
   * ceiling, one peer can pin the server's CPU relaying garbage at every other member of
   * its room, which costs the operator money and degrades everyone else's rendezvous.
   */
  signalsPerSecond?: number;
  /** Default accepts everything; Milestone D replaces it with the entitlement check. */
  authorize?: Authorizer;
  onLog?: (line: string) => void;
}

export class SignalingServer {
  private readonly rooms = new Map<string, Member[]>();
  private readonly signalsPerSecond: number;
  private http: HttpServer | null = null;
  private wss: WebSocketServer | null = null;

  constructor(private readonly options: SignalingOptions = {}) {
    this.signalsPerSecond = options.signalsPerSecond ?? 50;
  }

  /** Lazy token bucket: refill by elapsed time, then spend one. */
  private withinBudget(member: Member): boolean {
    const now = Date.now();
    const refill = ((now - member.refilledAt) / 1000) * this.signalsPerSecond;
    if (refill > 0) {
      member.budget = Math.min(this.signalsPerSecond, member.budget + refill);
      member.refilledAt = now;
    }
    if (member.budget < 1) return false;
    member.budget -= 1;
    return true;
  }

  async listen(): Promise<number> {
    const http = createServer((req, res) => {
      // A liveness probe that reveals nothing about who is connected.
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, rooms: this.rooms.size }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: http });
    wss.on("connection", (socket, req) => void this.onConnection(socket, req.url ?? ""));

    this.http = http;
    this.wss = wss;

    await new Promise<void>((resolve) =>
      http.listen(this.options.port ?? 8020, this.options.host ?? "127.0.0.1", resolve),
    );
    const address = http.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  async close(): Promise<void> {
    for (const members of this.rooms.values()) {
      for (const member of members) member.socket.close();
    }
    this.rooms.clear();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (this.http === null) return resolve();
      this.http.close(() => resolve());
    });
    this.http = null;
  }

  /** Peers currently connected to a room. Membership metadata, never payload (§3.1). */
  peersIn(roomId: string): string[] {
    return (this.rooms.get(roomId) ?? []).map((m) => m.peerId);
  }

  private async onConnection(socket: WebSocket, url: string): Promise<void> {
    const params = new URLSearchParams(url.split("?")[1] ?? "");
    const peerId = params.get("peer");
    const roomId = params.get("room");
    const token = params.get("token");

    // `?peer=&room=` yields empty strings rather than null, and an empty peer id would
    // make every such connection collide under the same key.
    if (peerId === null || roomId === null || peerId.length === 0 || roomId.length === 0) {
      this.send(socket, { type: "error", message: "peer and room are required" });
      socket.close();
      return;
    }

    const authorize = this.options.authorize ?? (() => true);
    if (!(await authorize({ peerId, roomId, token }))) {
      // §3.2 gate 3. On the public directory every account is enabled, so this never
      // fires; on a directory whose operator set RIDDLER_OPEN_SIGNUP=0 it is how an
      // account nobody has granted is kept out.
      this.send(socket, { type: "error", message: "not entitled" });
      socket.close();
      return;
    }

    const members = this.rooms.get(roomId) ?? [];
    // A reconnecting peer replaces its old socket rather than appearing twice.
    const existing = members.findIndex((m) => m.peerId === peerId);
    if (existing !== -1) {
      members[existing]?.socket.close();
      members.splice(existing, 1);
      // 🔴 Announce it. The close handler below deliberately ignores a socket that is no
      // longer the registered one, so it will NOT emit `left` for this - and without that,
      // peers never learn the old session died. They keep a dead direct channel and fall
      // back to the relay permanently.
      this.broadcast(roomId, { type: "left", peer: peerId }, peerId);
    }

    const others = members.map((m) => m.peerId);
    members.push({ peerId, socket, budget: this.signalsPerSecond, refilledAt: Date.now() });
    this.rooms.set(roomId, members);
    this.options.onLog?.(`+ ${peerId} in ${roomId} (${members.length})`);

    this.send(socket, { type: "welcome", self: peerId, peers: others });
    this.broadcast(roomId, { type: "joined", peer: peerId }, peerId);

    socket.on("message", (raw) => this.onMessage(roomId, peerId, raw.toString()));
    socket.on("close", () => this.onClose(roomId, peerId, socket));
    socket.on("error", () => this.onClose(roomId, peerId, socket));
  }

  private onMessage(roomId: string, from: string, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    // A structural shape, not `Partial<SignalMessage & RelayMessage>`: intersecting the
    // two collapses `type` to "signal" & "envelope", which is uninhabitable, and TS then
    // types every property as never.
    const message = parsed as { type?: string; to?: string; data?: unknown; payload?: unknown };
    if (typeof message.to !== "string") return;
    if (message.type !== "signal" && message.type !== "envelope") return;

    const sender = (this.rooms.get(roomId) ?? []).find((m) => m.peerId === from);
    if (sender === undefined || !this.withinBudget(sender)) {
      // Dropped silently. Telling a flooder it is being throttled only helps it tune.
      return;
    }

    const target = (this.rooms.get(roomId) ?? []).find((m) => m.peerId === message.to);

    // `from` is stamped by the server, never trusted from the client — otherwise a peer
    // could impersonate another.
    if (message.type === "envelope") {
      const payload = typeof message.payload === "string" ? message.payload : "";
      if (target !== undefined) {
        this.send(target.socket, { type: "envelope", to: message.to, from, payload });
        return;
      }
      // 🔴 Offline. We hold NOTHING. The sender is told so it can queue the message in its
      // own outbox, on its own disk, and deliver when this peer reappears. Silently dropping
      // here was never an option: the sender would believe it had sent.
      if (sender !== undefined) {
        this.send(sender.socket, { type: "undeliverable", to: message.to, from, payload });
      }
      this.options.onLog?.(`⇢ ${from} → ${message.to} undeliverable (peer offline)`);
      return;
    }

    if (target === undefined) return;
    this.send(target.socket, { type: "signal", to: message.to, from, data: message.data });
  }

  /**
   * Removes a member only if the closing socket is still the live one for that peer.
   *
   * On reconnect we close the stale socket, which fires this handler *after* the new
   * socket has been registered under the same peer id. Matching on identity rather than
   * id is what stops that teardown from evicting the connection that just replaced it.
   */
  private onClose(roomId: string, peerId: string, socket: WebSocket): void {
    const members = this.rooms.get(roomId);
    if (members === undefined) return;
    const index = members.findIndex((m) => m.peerId === peerId && m.socket === socket);
    if (index === -1) return;
    members.splice(index, 1);
    if (members.length === 0) this.rooms.delete(roomId);
    else this.rooms.set(roomId, members);
    this.options.onLog?.(`- ${peerId} from ${roomId}`);
    this.broadcast(roomId, { type: "left", peer: peerId }, peerId);
  }

  private broadcast(roomId: string, message: ServerMessage, except: string): void {
    for (const member of this.rooms.get(roomId) ?? []) {
      if (member.peerId !== except) this.send(member.socket, message);
    }
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }
}

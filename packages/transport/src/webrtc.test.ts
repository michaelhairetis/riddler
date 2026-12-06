import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";

import { SignalingServer } from "../../../server/src/signaling.js";
import { CHUNK_BYTES } from "./chunking.js";
import { WebRtcTransport } from "./webrtc.js";

const servers: SignalingServer[] = [];
const transports: WebRtcTransport[] = [];

afterEach(async () => {
  await Promise.all(transports.splice(0).map((t) => t.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function signalling(authorize?: ConstructorParameters<typeof SignalingServer>[0]["authorize"]) {
  const server = new SignalingServer(authorize === undefined ? { port: 0 } : { port: 0, authorize });
  servers.push(server);
  return await server.listen();
}

async function peer(port: number, self: string, roomId = "room-1", token?: string) {
  const transport = await WebRtcTransport.connect({
    self,
    roomId,
    signalingUrl: `ws://127.0.0.1:${port}`,
    // Loopback needs no STUN; host candidates reach the other process directly.
    iceServers: [],
    connectTimeoutMs: 20_000,
    ...(token === undefined ? {} : { token }),
  });
  transports.push(transport);
  return transport;
}

function presence(from: string, seq = 0): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: "room-1",
    from,
    seq,
    ts: new Date().toISOString(),
    type: "presence",
    state: "online",
  };
}

function fileSync(from: string, bundleChars: number): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: "room-1",
    from,
    seq: 1,
    ts: new Date().toISOString(),
    type: "file-sync",
    base: null,
    head: "a".repeat(40),
    files: [{ path: "big.bin", status: "add", bytes: bundleChars, sha: "b".repeat(40) }],
    bundle: "Q".repeat(bundleChars),
  };
}

describe("a real peer-to-peer data channel", () => {
  it("connects two peers through the signalling server and carries an envelope", async () => {
    const port = await signalling();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, envelope) => void received.push(envelope));

    await a.waitForPeers(1);
    await b.waitForPeers(1);
    await a.send("mike-2", presence("mike-1"));

    await vi$waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ type: "presence", from: "mike-1" });
  }, 40_000);

  it("reports the sending peer's identity from the channel, not the payload", async () => {
    const port = await signalling();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const seen: string[] = [];
    b.onEnvelope((from) => void seen.push(from));

    await a.waitForPeers(1);
    // The envelope claims to be from someone else; the transport knows better.
    await a.send("mike-2", presence("andrew"));

    await vi$waitFor(() => seen.length === 1);
    expect(seen[0]).toBe("mike-1");
  }, 40_000);

  it("carries a payload far larger than one data-channel message", async () => {
    const port = await signalling();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, envelope) => void received.push(envelope));

    await a.waitForPeers(1);
    const size = CHUNK_BYTES * 12; // ~192 KB, well past a single message
    await a.send("mike-2", fileSync("mike-1", size));

    await vi$waitFor(() => received.length === 1, 25_000);
    const envelope = received[0];
    expect(envelope?.type).toBe("file-sync");
    if (envelope?.type !== "file-sync") throw new Error("expected a file-sync");
    expect(envelope.bundle).toHaveLength(size);
  }, 40_000);

  it("delivers to both peers on broadcast", async () => {
    const port = await signalling();
    const a = await peer(port, "aaa");
    const b = await peer(port, "bbb");
    const c = await peer(port, "ccc");

    const got: string[] = [];
    b.onEnvelope(() => void got.push("b"));
    c.onEnvelope(() => void got.push("c"));

    await a.waitForPeers(2, 25_000);
    const failures = await a.broadcast(presence("aaa"));
    expect(failures).toHaveLength(0);

    await vi$waitFor(() => got.length === 2, 20_000);
    expect(got.sort()).toEqual(["b", "c"]);
  }, 45_000);

  /**
   * 🔴 A pair must connect whichever way round their names sort.
   *
   * `isInitiator` is lexicographic, so for any pair one of the two orders makes the SECOND
   * arrival the one that has to offer. That case was broken for months: the client attached its
   * `message` listener after awaiting the socket open, so the `welcome` carrying the roster was
   * dropped, and a joiner that sorted first never learnt there was anybody to offer to. Both
   * ends then waited for the other until the handshake timed out.
   *
   * Every existing test joined in ascending order and so never touched it. This one runs the
   * descending order deliberately, which is the only thing that would have caught it.
   */
  it("🔴 connects when the SECOND peer to arrive is the one that must offer", async () => {
    const port = await signalling();
    // "zzz" is already in the room; "aaa" joins after it and sorts first, so aaa offers.
    const waiting = await peer(port, "zzz");
    const joiner = await peer(port, "aaa");

    await waiting.waitForPeers(1, 15_000);
    await joiner.waitForPeers(1, 15_000);

    const received: Envelope[] = [];
    waiting.onEnvelope((_from, envelope) => void received.push(envelope));
    await joiner.send("zzz", presence("aaa"));

    await vi$waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ from: "aaa" });
  }, 40_000);

  /**
   * 🔴 The channel is a FULL MESH, not hub and spoke, and the website says so in as many words
   * ("anyone can message anyone: the codes all came from priya, but nothing is routed through
   * her"). Nothing tested that, and the picture had it wrong for a while.
   *
   * It holds because the signalling server's `welcome` hands a joiner every peer already in the
   * room and `joined` tells the room about the arrival, so both ends call `ensureSession` and a
   * pair negotiates its own data channel. Being the canvas decides who holds the room and whose
   * workspace is authoritative. It does not decide who may talk to whom.
   */
  it("🔴 connects two invitees to EACH OTHER, not only to the peer who invited them", async () => {
    const port = await signalling();
    const priya = await peer(port, "priya");
    const marcus = await peer(port, "marcus");
    const aisha = await peer(port, "aisha");

    const atAisha: string[] = [];
    const atPriya: string[] = [];
    aisha.onEnvelope((from) => void atAisha.push(from));
    priya.onEnvelope((from) => void atPriya.push(from));

    // Each of the three sees the other two, which is the roster claim.
    await priya.waitForPeers(2, 25_000);
    await marcus.waitForPeers(2, 25_000);
    await aisha.waitForPeers(2, 25_000);

    await marcus.send("aisha", presence("marcus"));

    await vi$waitFor(() => atAisha.length === 1, 20_000);
    expect(atAisha[0]).toBe("marcus");
    // The one who handed out both invites is not in the conversation at all.
    expect(atPriya).toEqual([]);
  }, 45_000);

  it("refuses to connect without entitlement", async () => {
    const port = await signalling(({ token }) => token === "paid");
    const denied = await peer(port, "mike-1", "room-1", "expired");
    // The signalling server closed the socket, so no peer is ever reachable.
    await expect(denied.waitForPeers(1, 1_500)).rejects.toThrow(/timed out/);
  }, 20_000);
});

/** Small polling helper; vitest's waitFor is not available on this version's API surface. */
async function vi$waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

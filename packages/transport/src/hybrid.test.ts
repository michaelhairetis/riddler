import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";

import { SignalingServer } from "../../../server/src/signaling.js";
import { CHUNK_BYTES } from "./chunking.js";
import { HybridTransport } from "./hybrid.js";

const servers: SignalingServer[] = [];
const transports: HybridTransport[] = [];

afterEach(async () => {
  await Promise.all(transports.splice(0).map((t) => t.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function server(): Promise<number> {
  const s = new SignalingServer({ port: 0, relay: true });
  servers.push(s);
  return await s.listen();
}

async function peer(port: number, self: string, tryDirect = true): Promise<HybridTransport> {
  const t = await HybridTransport.connect({
    self,
    roomId: "room-1",
    url: `ws://127.0.0.1:${port}`,
    iceServers: [], // loopback needs no STUN
    tryDirect,
  });
  transports.push(t);
  return t;
}

function envelope(from: string, seq = 0): Envelope {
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

const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

describe("direct first", () => {
  it("upgrades to a direct channel and carries traffic over it", async () => {
    const port = await server();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));

    await a.waitForPeers(1);
    const upgraded = await a.waitForDirect("mike-2", 20_000);
    expect(upgraded).toBe(true);
    expect(a.modeOf("mike-2")).toBe("direct");

    await a.send("mike-2", envelope("mike-1"));
    await settle();
    expect(received).toHaveLength(1);
  }, 45_000);

  it("chunks a payload too large for one data-channel message", async () => {
    const port = await server();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await a.waitForDirect("mike-2", 20_000);

    const size = CHUNK_BYTES * 8;
    await a.send("mike-2", {
      ...envelope("mike-1", 1),
      type: "file-sync",
      base: null,
      head: "a".repeat(40),
      files: [{ path: "big.bin", status: "add", bytes: size, sha: "b".repeat(40) }],
      bundle: "Q".repeat(size),
    });

    const deadline = Date.now() + 20_000;
    while (received.length === 0 && Date.now() < deadline) await settle(50);
    const got = received[0];
    if (got?.type !== "file-sync") throw new Error("expected a file-sync");
    expect(got.bundle).toHaveLength(size);
  }, 45_000);
});

describe("🔴 relay fallback when the network refuses a direct channel", () => {
  it("still delivers, with the peer reported as relayed", async () => {
    const port = await server();
    // tryDirect:false stands in for symmetric NAT or a firewall that blocks the punch.
    const a = await peer(port, "mike-1", false);
    const b = await peer(port, "mike-2", false);

    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await a.waitForPeers(1);

    expect(a.modeOf("mike-2")).toBe("relayed");
    await a.send("mike-2", envelope("mike-1"));
    await settle();

    // The operator never has to diagnose NAT; it simply works, more slowly.
    expect(received).toHaveLength(1);
  }, 30_000);

  it("reports a mode per peer, so one bad network does not downgrade everyone", async () => {
    const port = await server();
    const a = await peer(port, "aaa");
    await peer(port, "bbb");
    await peer(port, "ccc", false);

    await a.waitForPeers(2);
    await settle(500);

    const modes = a.modes();
    // Both are reachable; the mode says which path each one took.
    expect(Object.keys(modes).sort()).toEqual(["bbb", "ccc"]);
    for (const mode of Object.values(modes)) expect(["direct", "relayed"]).toContain(mode);
  }, 45_000);
});

describe("🔴 nothing is held for an absent peer", () => {
  it("does not deliver a message sent while the laptop was closed", async () => {
    const port = await server();

    const a = await peer(port, "mike-1", false);
    await settle();
    // mike-2 is not running riddler at all.
    await a.send("mike-2", envelope("mike-1"));
    await settle();

    // Laptop reopens. The server kept nothing — queueing is the sender's job now, and it
    // happens on the sender's own disk (see the daemon's Outbox).
    const b = await peer(port, "mike-2", false);
    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await settle(400);

    expect(received).toHaveLength(0);
  }, 30_000);

  it("delivers straight through when both peers are live", async () => {
    const port = await server();

    const a = await peer(port, "mike-1", false);
    const b = await peer(port, "mike-2", false);
    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await a.waitForPeers(1);

    for (let i = 0; i < 5; i++) await a.send("mike-2", envelope("mike-1", i));
    await settle();

    expect(received).toHaveLength(5);
  }, 30_000);
});

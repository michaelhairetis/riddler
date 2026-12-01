import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";

import { SignalingServer } from "../../../server/src/signaling.js";
import { RelayTransport } from "./relay.js";

const servers: SignalingServer[] = [];
const transports: RelayTransport[] = [];

afterEach(async () => {
  await Promise.all(transports.splice(0).map((t) => t.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function relayServer(): Promise<number> {
  const onLog = (l: string) => { if (process.env["RELAY_DEBUG"] === "1") console.log("  srv:", l); };
  const server = new SignalingServer({ port: 0, relay: true, onLog });
  servers.push(server);
  return await server.listen();
}

async function peer(port: number, self: string, roomId = "room-1"): Promise<RelayTransport> {
  const transport = await RelayTransport.connect({ self, roomId, url: `ws://127.0.0.1:${port}` });
  transports.push(transport);
  return transport;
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

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe("relaying between two connected peers", () => {
  it("carries an envelope", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await a.waitForPeers(1);

    await a.send("mike-2", envelope("mike-1"));
    await settle();

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("presence");
  });

  it("stamps the sender server-side, so a peer cannot impersonate another", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const senders: string[] = [];
    b.onEnvelope((from) => void senders.push(from));
    await a.waitForPeers(1);

    // The envelope body claims someone else; the transport reports the truth.
    await a.send("mike-2", envelope("andrew"));
    await settle();
    expect(senders).toEqual(["mike-1"]);
  });

  it("reaches every peer on broadcast", async () => {
    const port = await relayServer();
    const a = await peer(port, "aaa");
    const b = await peer(port, "bbb");
    const c = await peer(port, "ccc");

    const got: string[] = [];
    b.onEnvelope(() => void got.push("b"));
    c.onEnvelope(() => void got.push("c"));
    await a.waitForPeers(2);

    expect(await a.broadcast(envelope("aaa"))).toHaveLength(0);
    await settle();
    expect(got.sort()).toEqual(["b", "c"]);
  });

  it("carries a payload far larger than a data-channel message, with no chunking", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");

    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await a.waitForPeers(1);

    // The 16 KB framing WebRTC needs is simply absent here — one of the simplifications.
    const big: Envelope = {
      ...envelope("mike-1", 1),
      type: "file-sync",
      base: null,
      head: "a".repeat(40),
      files: [{ path: "big.bin", status: "add", bytes: 400_000, sha: "b".repeat(40) }],
      bundle: "Q".repeat(400_000),
    };
    await a.send("mike-2", big);
    await settle(400);

    const envelopeReceived = received[0];
    expect(envelopeReceived?.type).toBe("file-sync");
    if (envelopeReceived?.type !== "file-sync") throw new Error("expected a file-sync");
    expect(envelopeReceived.bundle).toHaveLength(400_000);
  });
});

describe("🔴 the server stores nothing", () => {
  it("does not deliver a message sent while the recipient was away", async () => {
    const port = await relayServer();

    // mike-2 is not running riddler at all yet.
    const a = await peer(port, "mike-1");
    await settle();
    await a.send("mike-2", envelope("mike-1"));
    await settle();

    // Now mike-2 opens their laptop. Nothing was kept for them, by design: the mailbox
    // that used to hold this was the only place user content came to rest on our disk.
    const b = await peer(port, "mike-2");
    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await settle();

    expect(received).toHaveLength(0);
  });

  it("🔴 hands the envelope back to the sender instead of dropping it", async () => {
    // This is what makes a local outbox possible. A sender that is told nothing cannot
    // queue anything, and would believe it had sent.
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    const returned: { to: string; envelope: Envelope }[] = [];
    a.onUndeliverable((to, env) => void returned.push({ to, envelope: env }));
    await settle();

    const sent = envelope("mike-1", 7);
    await a.send("mike-2", sent);
    await settle();

    expect(returned).toHaveLength(1);
    expect(returned[0]?.to).toBe("mike-2");
    expect(returned[0]?.envelope.seq).toBe(7);
    expect(returned[0]?.envelope.id).toBe(sent.id);
  });

  it("delivers normally when both peers are live", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    const b = await peer(port, "mike-2");
    const received: Envelope[] = [];
    b.onEnvelope((_from, e) => void received.push(e));
    await settle();

    for (let i = 0; i < 5; i++) await a.send("mike-2", envelope("mike-1", i));
    await settle();

    expect(received.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("resilience", () => {
  it("queues a send while the socket is down rather than throwing", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");

    // Kill the server underneath it.
    await servers[0]!.close();
    await settle();

    // A brief outage must not surface as an error to the operator.
    await expect(a.send("mike-2", envelope("mike-1"))).resolves.toBeUndefined();
  });

  it("refuses to send once deliberately closed", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    await a.close();
    await expect(a.send("mike-2", envelope("mike-1"))).rejects.toThrow(/closed/);
  });

  it("reports peers as they join and leave", async () => {
    const port = await relayServer();
    const a = await peer(port, "mike-1");
    expect(a.peers()).toEqual([]);

    const b = await peer(port, "mike-2");
    await a.waitForPeers(1);
    expect(a.peers()).toEqual(["mike-2"]);

    await b.close();
    await settle();
    expect(a.peers()).toEqual([]);
  });
});

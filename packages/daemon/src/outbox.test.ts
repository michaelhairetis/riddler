/**
 * The local outbox is what the server-side mailbox was removed in favour of, so these
 * tests carry the weight the old store-and-forward suite did: a message to somebody who
 * is not there must not vanish.
 */

import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";
import { roomPaths } from "@riddler/sync";
import type { Envelope as E, PeerId, Transport } from "@riddler/transport";

import { Outbox, withOutbox } from "./outbox.js";

let state: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "riddler-outbox-"));
  env = { ...process.env, RIDDLER_STATE: state, XDG_STATE_HOME: state };
});

afterEach(() => rmSync(state, { recursive: true, force: true }));

function envelope(seq = 0): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: "room-1",
    from: "mike-1",
    seq,
    ts: new Date().toISOString(),
    type: "presence",
    state: "online",
  };
}

/** A transport whose reachable set the test controls. */
function fakeTransport(): Transport & {
  online: Set<PeerId>;
  delivered: { to: PeerId; envelope: E }[];
  fire: () => void;
  onPeersChanged: (h: (peers: PeerId[]) => void) => void;
} {
  const online = new Set<PeerId>();
  const delivered: { to: PeerId; envelope: E }[] = [];
  let peersHandler: ((peers: PeerId[]) => void) | null = null;
  return {
    online,
    delivered,
    fire: () => peersHandler?.([...online]),
    onPeersChanged: (h) => {
      peersHandler = h;
    },
    self: "mike-1",
    peers: () => [...online],
    send: async (to, envelopeIn) => {
      if (!online.has(to)) throw new Error("unreachable");
      delivered.push({ to, envelope: envelopeIn });
    },
    broadcast: async () => [],
    onEnvelope: () => undefined,
    close: async () => undefined,
  };
}

describe("the local outbox", () => {
  it("queues for a peer who is not there, and sends nothing", async () => {
    const inner = fakeTransport();
    const t = withOutbox(inner, "room-1", {}, env);

    await t.send("andrew", envelope());

    expect(inner.delivered).toHaveLength(0);
    expect(t.outbox.count()).toBe(1);
  });

  it("🔴 delivers the moment that peer appears", async () => {
    const inner = fakeTransport();
    const t = withOutbox(inner, "room-1", {}, env);

    await t.send("andrew", envelope(1));
    await t.send("andrew", envelope(2));
    expect(t.outbox.count()).toBe(2);

    inner.online.add("andrew");
    inner.fire();
    await new Promise((r) => setTimeout(r, 20));

    expect(inner.delivered.map((d) => d.envelope.seq)).toEqual([1, 2]);
    expect(t.outbox.count()).toBe(0);
  });

  it("sends straight through when the peer is already there", async () => {
    const inner = fakeTransport();
    inner.online.add("andrew");
    const t = withOutbox(inner, "room-1", {}, env);

    await t.send("andrew", envelope(9));

    expect(inner.delivered).toHaveLength(1);
    expect(t.outbox.count()).toBe(0);
  });

  it("queues rather than throwing when the peer vanishes mid-send", async () => {
    const inner = fakeTransport();
    inner.online.add("andrew");
    const t = withOutbox(inner, "room-1", {}, env);
    // Listed when we looked, gone by the time the frame left.
    inner.peers = () => ["andrew"];
    inner.send = async () => {
      throw new Error("unreachable");
    };

    await expect(t.send("andrew", envelope())).resolves.toBeUndefined();
    expect(t.outbox.count()).toBe(1);
  });

  it("🔴 survives a restart — the queue is on disk, not in memory", async () => {
    const first = withOutbox(fakeTransport(), "room-1", {}, env);
    await first.send("andrew", envelope(42));

    // A whole new process would construct a new transport and a new wrapper.
    const second = withOutbox(fakeTransport(), "room-1", {}, env);
    expect(second.outbox.count()).toBe(1);
    expect(second.outbox.pending()[0]?.envelope.seq).toBe(42);
  });

  it("preserves order", () => {
    const box = new Outbox("room-1", {}, env);
    for (let i = 0; i < 6; i++) box.enqueue("andrew", envelope(i));
    expect(box.pending().map((p) => p.envelope.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("discards a half-written file instead of wedging the queue", () => {
    const box = new Outbox("room-1", {}, env);
    box.enqueue("andrew", envelope(1));
    writeFileSync(join(roomPaths("room-1", env).outboxDir, "00000000000000-broken.json"), "{ not json", "utf8");

    expect(box.pending()).toHaveLength(1);
    // Swept, not left to fail forever.
    expect(readdirSync(roomPaths("room-1", env).outboxDir)).toHaveLength(1);
  });

  it("drops a message that has waited past its maximum age", () => {
    const box = new Outbox("room-1", { maxAgeMs: 0 }, env);
    box.enqueue("andrew", envelope());
    expect(box.pending()).toHaveLength(0);
  });

  it("keeps each peer's queue separate", () => {
    const box = new Outbox("room-1", {}, env);
    box.enqueue("andrew", envelope(1));
    box.enqueue("jenny", envelope(2));
    expect(box.pending("andrew")).toHaveLength(1);
    expect(box.pending("jenny")).toHaveLength(1);
    expect(box.count()).toBe(2);
  });
});

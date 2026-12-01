import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { SignalingServer } from "./signaling.js";

const servers: SignalingServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  sockets.splice(0).forEach((s) => s.close());
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function start(options: ConstructorParameters<typeof SignalingServer>[0] = {}) {
  const server = new SignalingServer({ ...options, port: 0 });
  servers.push(server);
  return { server, port: await server.listen() };
}

function connect(port: number, peer: string, room: string, token?: string) {
  const query = `peer=${peer}&room=${room}${token === undefined ? "" : `&token=${token}`}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?${query}`);
  sockets.push(ws);
  const messages: Record<string, unknown>[] = [];
  ws.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as Record<string, unknown>));
  const open = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { ws, messages, open };
}

const settle = () => new Promise((r) => setTimeout(r, 120));

describe("rendezvous", () => {
  it("tells a joining peer who is already there, and tells them it joined", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    await a.open;
    await settle();

    const b = connect(port, "mike-2", "room-1");
    await b.open;
    await settle();

    expect(b.messages[0]).toMatchObject({ type: "welcome", self: "mike-2", peers: ["mike-1"] });
    expect(a.messages.some((m) => m["type"] === "joined" && m["peer"] === "mike-2")).toBe(true);
  });

  it("keeps rooms isolated from each other", async () => {
    const { port, server } = await start();
    await connect(port, "mike-1", "room-1").open;
    await connect(port, "andrew", "room-2").open;
    await settle();

    expect(server.peersIn("room-1")).toEqual(["mike-1"]);
    expect(server.peersIn("room-2")).toEqual(["andrew"]);
  });

  it("announces a departure", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    await a.open;
    const b = connect(port, "mike-2", "room-1");
    await b.open;
    await settle();

    b.ws.close();
    await settle();
    expect(a.messages.some((m) => m["type"] === "left" && m["peer"] === "mike-2")).toBe(true);
  });

  it("🔴 announces 'left' when replacing a reconnecting peer", async () => {
    // Regression. The close handler deliberately ignores a socket that is no longer the
    // registered one - that is what stops a reconnect evicting itself. The side effect was
    // that a replacement emitted no `left` at all, so peers never learned the old session
    // had died: they kept a dead direct channel and fell back to the relay permanently.
    const { port } = await start();
    const watcher = connect(port, "observer", "room-1");
    await watcher.open;
    await connect(port, "mike-laptop", "room-1").open;
    await settle();
    watcher.messages.length = 0;

    // Same peer id connecting again - a restart.
    await connect(port, "mike-laptop", "room-1").open;
    await settle();

    const events = watcher.messages.filter((m) => m["peer"] === "mike-laptop").map((m) => m["type"]);
    expect(events).toContain("left");
    expect(events).toContain("joined");
    // Order matters: a peer must tear the old channel down before rebuilding.
    expect(events.indexOf("left")).toBeLessThan(events.lastIndexOf("joined"));
  });

  it("replaces a reconnecting peer rather than listing it twice", async () => {
    const { port, server } = await start();
    await connect(port, "mike-1", "room-1").open;
    await settle();
    await connect(port, "mike-1", "room-1").open;
    await settle();

    expect(server.peersIn("room-1")).toEqual(["mike-1"]);
  });
});

describe("relaying SDP and ICE", () => {
  it("forwards a signal to the named peer only", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    const b = connect(port, "mike-2", "room-1");
    const c = connect(port, "andrew", "room-1");
    await Promise.all([a.open, b.open, c.open]);
    await settle();

    a.ws.send(JSON.stringify({ type: "signal", to: "mike-2", data: { sdp: "v=0", type: "offer" } }));
    await settle();

    expect(b.messages.some((m) => m["type"] === "signal")).toBe(true);
    expect(c.messages.some((m) => m["type"] === "signal")).toBe(false);
  });

  it("stamps `from` server-side so a peer cannot impersonate another", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    const b = connect(port, "mike-2", "room-1");
    await Promise.all([a.open, b.open]);
    await settle();

    // mike-1 claims to be andrew.
    a.ws.send(JSON.stringify({ type: "signal", to: "mike-2", from: "andrew", data: {} }));
    await settle();

    const signal = b.messages.find((m) => m["type"] === "signal");
    expect(signal?.["from"]).toBe("mike-1");
  });

  it("drops a signal for an unknown peer instead of erroring", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    await a.open;
    await settle();

    a.ws.send(JSON.stringify({ type: "signal", to: "nobody", data: {} }));
    await settle();
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("ignores malformed frames without dropping the connection", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    await a.open;
    a.ws.send("not json");
    a.ws.send(JSON.stringify({ type: "nonsense" }));
    await settle();
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe("rate limiting", () => {
  it("🔴 drops a flood beyond the per-second ceiling", async () => {
    const { port } = await start({ signalsPerSecond: 5 });
    const a = connect(port, "flooder", "room-1");
    const b = connect(port, "victim", "room-1");
    await Promise.all([a.open, b.open]);
    await settle();

    for (let i = 0; i < 100; i++) {
      a.ws.send(JSON.stringify({ type: "signal", to: "victim", data: { i } }));
    }
    await settle();

    const relayed = b.messages.filter((m) => m["type"] === "signal").length;
    // The burst allowance is spent and the rest are dropped, rather than the server
    // relaying all 100 to every member of the room.
    expect(relayed).toBeGreaterThan(0);
    expect(relayed).toBeLessThanOrEqual(10);
    // The connection stays usable; throttling is not a disconnect.
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("allows an ordinary handshake burst without interference", async () => {
    const { port } = await start();
    const a = connect(port, "mike-1", "room-1");
    const b = connect(port, "mike-2", "room-1");
    await Promise.all([a.open, b.open]);
    await settle();

    // A real ICE exchange is tens of frames.
    for (let i = 0; i < 20; i++) {
      a.ws.send(JSON.stringify({ type: "signal", to: "mike-2", data: { candidate: `c${i}` } }));
    }
    await settle();
    expect(b.messages.filter((m) => m["type"] === "signal")).toHaveLength(20);
  });
});

describe("the entitlement gate", () => {
  it("refuses a connection the authorizer rejects", async () => {
    const { port } = await start({ authorize: ({ token }) => token === "paid" });
    const denied = connect(port, "mike-1", "room-1", "expired");
    await denied.open;
    await settle();

    expect(denied.messages[0]).toMatchObject({ type: "error", message: "not entitled" });
    expect(denied.ws.readyState).not.toBe(WebSocket.OPEN);
  });

  it("admits an entitled connection", async () => {
    const { port, server } = await start({ authorize: ({ token }) => token === "paid" });
    const ok = connect(port, "mike-1", "room-1", "paid");
    await ok.open;
    await settle();

    expect(ok.messages[0]).toMatchObject({ type: "welcome" });
    expect(server.peersIn("room-1")).toEqual(["mike-1"]);
  });

  it("requires both a peer and a room", async () => {
    const { port } = await start();
    const bad = connect(port, "", "");
    await bad.open;
    await settle();
    expect(bad.messages[0]).toMatchObject({ type: "error" });
  });
});

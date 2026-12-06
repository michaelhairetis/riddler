import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiServer } from "./api.js";
import { openDb, type Db } from "./db.js";
import { Directory } from "./directory.js";

let db: Db;
let dir: Directory;
let api: ApiServer;
let base: string;

beforeEach(async () => {
  db = openDb(":memory:");
  dir = new Directory(db);
  api = new ApiServer({ directory: dir, port: 0 });
  base = `http://127.0.0.1:${await api.listen()}`;
});

afterEach(async () => {
  delete process.env["RIDDLER_OPEN_SIGNUP"];
  await api.close();
  db.close();
});

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string; headers?: Record<string, string>; raw?: string } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
  if (options.token !== undefined) headers["authorization"] = `Bearer ${options.token}`;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const key = (seed: string) => Buffer.from(`key-${seed}`).toString("base64");

/** Signs up, pays, registers a device and gets a session — the whole onboarding path. */
async function onboard(email: string, peerId: string, plan: "personal" | "pro" = "pro") {
  const account = (await call("POST", "/v1/accounts", { body: { email } })).body["account"];
  dir.setEntitlement(account.id, plan, "active", Date.now() + 86_400_000);
  const device = (
    await call("POST", "/v1/devices", { body: { accountId: account.id, peerId, label: peerId, keyPackage: key(peerId) } })
  ).body["device"];
  const session = await call("POST", "/v1/sessions", { body: { deviceId: device.id } });
  return { account, device, token: session.body["token"] as string };
}

describe("onboarding over HTTP", () => {
  it("walks an operator from signup to a live room", async () => {
    const health = await call("GET", "/health");
    expect(health.body["ok"]).toBe(true);

    const mike = await onboard("mike@example.com", "mike-1");
    const me = await call("GET", "/v1/me", { token: mike.token });
    expect(me.body["entitled"]).toBe(true);

    const room = await call("POST", "/v1/rooms", { token: mike.token, body: { name: "website" } });
    expect(room.status).toBe(201);
    const roomId = room.body["room"].id;

    const view = await call("GET", `/v1/rooms/${roomId}`, { token: mike.token });
    expect(view.body["canvas"]).toBe("mike-1");
  });

  /**
   * A device publishes a fresh MLS key package every time it opens a channel, because the
   * private half is never written to disk. Without this route the key in the directory is
   * the one from `register`, whose private half died with that process, and every attempt
   * to add that peer to a group produces a welcome nobody can open.
   */
  it("republishes this device's key package, and the fingerprint moves with it", async () => {
    const mike = await onboard("mike@example.com", "mike-1");
    const before = (await call("GET", "/v1/devices/mike-1/key", { token: mike.token })).body;

    const updated = await call("PUT", "/v1/devices/me/key", {
      token: mike.token,
      body: { keyPackage: key("mike-1-second") },
    });
    expect(updated.status).toBe(200);

    const after = (await call("GET", "/v1/devices/mike-1/key", { token: mike.token })).body;
    expect(after["keyPackage"]).toBe(key("mike-1-second"));
    expect(after["keyPackage"]).not.toBe(before["keyPackage"]);
    // It is the fingerprint OF the key, so a new key is a new fingerprint.
    expect(after["fingerprint"]).not.toBe(before["fingerprint"]);
    expect(updated.body["device"].fingerprint).toBe(after["fingerprint"]);
  });

  /** 🔴 No device id in the path: one account must not be able to rotate another's key. */
  it("🔴 only ever republishes the caller's own key", async () => {
    const mike = await onboard("mike@example.com", "mike-1");
    const dana = await onboard("dana@example.com", "dana-1");
    const danaBefore = (await call("GET", "/v1/devices/dana-1/key", { token: dana.token })).body["keyPackage"];

    await call("PUT", "/v1/devices/me/key", { token: mike.token, body: { keyPackage: key("rotated") } });

    expect((await call("GET", "/v1/devices/dana-1/key", { token: dana.token })).body["keyPackage"]).toBe(danaBefore);
    expect((await call("GET", "/v1/devices/mike-1/key", { token: mike.token })).body["keyPackage"]).toBe(key("rotated"));
  });

  it("refuses a republish with no key", async () => {
    const mike = await onboard("mike@example.com", "mike-1");
    const bad = await call("PUT", "/v1/devices/me/key", { token: mike.token, body: {} });
    expect(bad.status).toBe(400);
  });

  it("🔴 answers 403, not 402, on a directory that is closed to new accounts", async () => {
    // This was Payment Required for as long as riddler was a subscription. Nothing is for
    // sale now, and a private directory refusing an account is a permission decision.
    process.env["RIDDLER_OPEN_SIGNUP"] = "0";
    const account = (await call("POST", "/v1/accounts", { body: { email: "nobody@example.com" } })).body["account"];
    const device = (
      await call("POST", "/v1/devices", {
        body: { accountId: account.id, peerId: "nobody-1", label: "laptop", keyPackage: key("b") },
      })
    ).body["device"];

    const session = await call("POST", "/v1/sessions", { body: { deviceId: device.id } });
    expect(session.status).toBe(403);
    expect(session.body["code"]).toBe("not-entitled");
  });

  it("refuses everything without a session token", async () => {
    expect((await call("GET", "/v1/me")).status).toBe(401);
    expect((await call("POST", "/v1/rooms", { body: { name: "x" } })).status).toBe(401);
    expect((await call("GET", "/v1/me", { token: "made-up" })).status).toBe(401);
  });
});

describe("the three-peer scenario, end to end", () => {
  it("invites and lists members, with nothing to approve", async () => {
    const mike1 = await onboard("mike@example.com", "mike-1");
    const mike2 = await onboard("mike2@example.com", "mike-2");
    const andrew = await onboard("andrew@example.com", "andrew");

    const roomId = (await call("POST", "/v1/rooms", { token: mike1.token, body: { name: "website" } })).body["room"].id;

    for (const peer of [mike2, andrew]) {
      const invite = await call("POST", `/v1/rooms/${roomId}/invites`, { token: mike1.token });
      expect(invite.body["code"]).toMatch(/^RDL1-/);

      const redeem = await call("POST", "/v1/invites/redeem", { token: peer.token, body: { code: invite.body["code"] } });
      expect(redeem.body["state"]).toBe("active");
    }

    // 🔴 Nobody is queued, because redeeming a live invite admits you. An empty pending list
    // is the assertion that matters: a non-empty one means somebody is sitting unannounced,
    // waiting on an operator who has no reason to be looking.
    const view = await call("GET", `/v1/rooms/${roomId}`, { token: mike1.token });
    expect(view.body["pending"]).toHaveLength(0);
    expect(view.body["members"].map((m: { peerId: string }) => m.peerId).sort()).toEqual(["andrew", "mike-1", "mike-2"]);
  });

  it("lets a satellite invite too, but not remove", async () => {
    const mike1 = await onboard("mike@example.com", "mike-1");
    const andrew = await onboard("andrew@example.com", "andrew");
    const roomId = (await call("POST", "/v1/rooms", { token: mike1.token, body: { name: "website" } })).body["room"].id;

    const invite = await call("POST", `/v1/rooms/${roomId}/invites`, { token: mike1.token });
    await call("POST", "/v1/invites/redeem", { token: andrew.token, body: { code: invite.body["code"] } });
    await call("POST", `/v1/rooms/${roomId}/members/andrew/approve`, { token: mike1.token });

    // Any member may bring someone in; only the canvas may put someone out.
    const invite2 = await call("POST", `/v1/rooms/${roomId}/invites`, { token: andrew.token });
    expect(invite2.status).toBe(201);

    const eject = await call("DELETE", `/v1/rooms/${roomId}/members/mike-1`, { token: andrew.token });
    expect(eject.status).toBe(403);
  });

  it("serves the key directory with a comparable fingerprint", async () => {
    const mike1 = await onboard("mike@example.com", "mike-1");
    await onboard("andrew@example.com", "andrew");

    const lookup = await call("GET", "/v1/devices/andrew/key", { token: mike1.token });
    expect(lookup.body["keyPackage"]).toBe(key("andrew"));
    expect(lookup.body["fingerprint"]).toMatch(/^([0-9A-F]{4}-){7}[0-9A-F]{4}$/);
  });
});

describe("🔴 mounted under a path, not its own host", () => {
  it("routes correctly when nginx leaves the prefix on", async () => {
    // proxy_pass with no URI part does not strip the prefix, so a request to
    // example.com/riddler/health arrives here still carrying /riddler.
    const mounted = new ApiServer({ directory: dir, port: 0, basePath: "/riddler" });
    const port = await mounted.listen();
    try {
      const health = await fetch(`http://127.0.0.1:${port}/riddler/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      // An API request without the prefix means the proxy is misconfigured, and must be
      // loud rather than quietly working.
      const bare = await fetch(`http://127.0.0.1:${port}/v1/config`);
      expect(bare.status).toBe(404);

      // ...but /health still answers unprefixed, because a liveness probe hits loopback
      // directly and never goes through nginx.
      const probe = await fetch(`http://127.0.0.1:${port}/health`);
      expect(probe.status).toBe(200);
    } finally {
      await mounted.close();
    }
  });

  it("serves real routes under the prefix", async () => {
    const mounted = new ApiServer({ directory: dir, port: 0, basePath: "/riddler" });
    const port = await mounted.listen();
    try {
      const created = await fetch(`http://127.0.0.1:${port}/riddler/v1/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "mounted@example.com" }),
      });
      expect(created.status).toBe(201);
    } finally {
      await mounted.close();
    }
  });

  it("is unaffected when no base path is set", async () => {
    const health = await call("GET", "/health");
    expect(health.body["ok"]).toBe(true);
  });
});

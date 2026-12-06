/**
 * The HTTP surface of the directory server (port 8021 by default).
 *
 * Plain node:http rather than a framework: the route list is short, the dependency surface of
 * a public-facing service is worth keeping small, and this is designed to sit behind a reverse
 * proxy as one more loopback-bound service.
 *
 * Authentication is a device session token (`Authorization: Bearer …`), minted by
 * `POST /v1/sessions` and re-validated on every use.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { Directory, DirectoryError, type Device } from "./directory.js";

const MAX_BODY = 16 * 1024 * 1024;

export interface ApiOptions {
  directory: Directory;
  port?: number;
  host?: string;
  /**
   * STUN/TURN endpoints handed to clients at handshake time.
   *
   * STUN alone covers most connections; the design budgets 10-20% needing TURN, far higher
   * on corporate networks. Until a TURN server exists those connections simply fail, which
   * is worth knowing rather than discovering in front of someone.
   */
  iceServers?: string[];
  /**
   * Mount point when served under a path rather than its own host.
   *
   * 🔴 `proxy_pass` with no URI part does NOT strip the prefix, so a request to
   * example.com/riddler/v1/config arrives here still carrying /riddler. The app strips its
   * own base path, which keeps redirects and cookies lining up with what the client actually
   * asked for. See docs/self-hosting.md.
   */
  basePath?: string;
  /**
   * Where clients should open the signalling socket.
   *
   * 🔴 Advertised rather than derived. A client guessing "same host, swap http for ws" lands
   * on the API port locally and gets a 401 from an endpoint that does not speak WebSocket.
   * In production this is wss://host/signal; locally it is ws://host:8020.
   */
  signalUrl?: string;
  onLog?: (line: string) => void;
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  body: Record<string, unknown>;
  raw: string;
}

const b64 = {
  decode: (s: unknown): Uint8Array => new Uint8Array(Buffer.from(String(s ?? ""), "base64")),
  encode: (b: Uint8Array): string => Buffer.from(b).toString("base64"),
};

export class ApiServer {
  private server: Server | null = null;

  constructor(private readonly options: ApiOptions) {}

  async listen(): Promise<number> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) =>
      server.listen(this.options.port ?? 8021, this.options.host ?? "127.0.0.1", resolve),
    );
    const address = server.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (this.server === null) return resolve();
      this.server.close(() => resolve());
    });
    this.server = null;
  }

  // ─── plumbing ──────────────────────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    let raw = "";
    try {
      raw = await readBody(req);
    } catch (error) {
      return this.fail(res, 413, (error as Error).message);
    }

    let body: Record<string, unknown> = {};
    if (raw.length > 0 && req.headers["content-type"]?.includes("json") === true) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return this.fail(res, 400, "body is not valid JSON");
      }
    }

    try {
      await this.route({ req, res, url, body, raw });
    } catch (error) {
      if (error instanceof DirectoryError) {
        const status =
          error.code === "not-found"
            ? 404
            : error.code === "not-entitled"
              ? // 🔴 403, not 402. This was Payment Required for as long as riddler was a
                // subscription. Nothing is for sale now, and a closed directory is a
                // permission decision by its operator, which is what 403 means.
                403
              : error.code === "not-permitted"
                ? 403
                : error.code === "conflict"
                  ? 409
                  : 400;
        return this.fail(res, status, error.message, error.code);
      }
      this.options.onLog?.(`500 ${(error as Error).message}`);
      this.fail(res, 500, "internal error");
    }
  }

  private async route(ctx: Ctx): Promise<void> {
    const { req, url } = ctx;
    // Strip the mount prefix before routing, so every route below is written against the
    // bare path whether riddler is on its own host or under /riddler.
    const base = (this.options.basePath ?? "").replace(/\/+$/, "");
    let pathname = url.pathname;
    let prefixed = false;
    if (base.length > 0 && (pathname === base || pathname.startsWith(`${base}/`))) {
      pathname = pathname.slice(base.length) || "/";
      prefixed = true;
    }
    const path = pathname.replace(/\/+$/, "") || "/";

    // 🔴 When mounted, an API request arriving WITHOUT the prefix means the proxy is
    // misconfigured. Serving it anyway would make a broken nginx config look like a working
    // one until something subtler failed. `/health` is exempt: a liveness probe hits the
    // loopback port directly, bypassing nginx, and must not be made to 404 by this.
    if (base.length > 0 && !prefixed && path !== "/health") {
      return this.fail(ctx.res, 404, `this server is mounted at ${base}`);
    }
    const method = req.method ?? "GET";
    const dir = this.options.directory;

    if (method === "GET" && path === "/health") return this.ok(ctx.res, { ok: true });

    // ── public: account creation ──
    // Open by default. `RIDDLER_OPEN_SIGNUP=0` makes a new account inert until an operator
    // enables it with `riddler-admin grant`, which is how a private directory is run.
    if (method === "POST" && path === "/v1/accounts") {
      const account = dir.createAccount(String(ctx.body["email"] ?? ""));
      return this.ok(ctx.res, { account }, 201);
    }

    // Attaching a machine to an account the directory's operator created.
    if (method === "POST" && path === "/v1/accounts/claim") {
      const account = dir.redeemClaim(String(ctx.body["code"] ?? ""));
      return this.ok(ctx.res, { account: { id: account.id, email: account.email } });
    }

    // Device registration is authenticated by account id rather than a session, because a
    // brand-new device has no session yet. The account id is the bearer here.
    if (method === "POST" && path === "/v1/devices") {
      const device = dir.registerDevice(
        String(ctx.body["accountId"] ?? ""),
        String(ctx.body["peerId"] ?? ""),
        String(ctx.body["label"] ?? "device"),
        b64.decode(ctx.body["keyPackage"]),
      );
      return this.ok(ctx.res, { device }, 201);
    }

    if (method === "POST" && path === "/v1/sessions") {
      const session = dir.issueSessionToken(String(ctx.body["deviceId"] ?? ""));
      return this.ok(ctx.res, session, 201);
    }

    // ── everything below needs a live session ──
    const me = this.authenticate(ctx);
    if (me === null) return this.fail(ctx.res, 401, "a valid session token is required");

    if (method === "GET" && path === "/v1/ice" || path === "/v1/config") {
      if (method !== "GET") return this.fail(ctx.res, 405, "GET only");
      return this.ok(ctx.res, {
        iceServers: this.options.iceServers ?? ["stun:stun.l.google.com:19302"],
        ...(this.options.signalUrl === undefined ? {} : { signalUrl: this.options.signalUrl }),
      });
    }

    if (method === "GET" && path === "/v1/me") {
      return this.ok(ctx.res, { device: me, entitled: dir.isEntitled(me.accountId), limits: dir.limits(me.accountId) });
    }

    /**
     * Republish this device's own key package.
     *
     * Only ever for `me`: there is no device id in the path, so one account cannot rotate
     * another's key and silently become the peer everybody adds.
     */
    if (method === "PUT" && path === "/v1/devices/me/key") {
      const raw = ctx.body["keyPackage"];
      if (typeof raw !== "string" || raw.length === 0) {
        return this.fail(ctx.res, 400, "keyPackage is required");
      }
      const updated = dir.updateKeyPackage(me.id, b64.decode(raw));
      return this.ok(ctx.res, { device: updated });
    }

    // The key directory. Public keys are public by design — this IS the directory.
    const keyMatch = /^\/v1\/devices\/([^/]+)\/key$/.exec(path);
    if (method === "GET" && keyMatch !== null) {
      const target = dir.deviceByPeerId(decodeURIComponent(keyMatch[1]!));
      if (target === null) return this.fail(ctx.res, 404, "no such peer");
      return this.ok(ctx.res, {
        peerId: target.peerId,
        fingerprint: target.fingerprint,
        keyPackage: b64.encode(dir.keyPackage(target.id)),
      });
    }

    if (method === "POST" && path === "/v1/rooms") {
      const room = dir.createRoom(me.id, String(ctx.body["name"] ?? "room"));
      return this.ok(ctx.res, { room }, 201);
    }

    const roomMatch = /^\/v1\/rooms\/([^/]+)(\/.*)?$/.exec(path);
    if (roomMatch !== null) {
      const roomId = decodeURIComponent(roomMatch[1]!);
      const rest = roomMatch[2] ?? "";

      if (method === "GET" && rest === "") {
        if (!dir.isMember(roomId, me.id)) return this.fail(ctx.res, 403, "not a member of this room");
        return this.ok(ctx.res, {
          roomId,
          canvas: dir.device(dir.canvasOf(roomId)).peerId,
          members: dir.members(roomId).map((m) => ({ peerId: m.peerId, fingerprint: m.fingerprint })),
          pending: dir.members(roomId, "pending").map((m) => ({ peerId: m.peerId, fingerprint: m.fingerprint })),
        });
      }

      if (method === "POST" && rest === "/invites") {
        const forAccount = ctx.body["forAccountId"];
        const invite = dir.issueInvite(me.id, roomId, forAccount === undefined ? null : String(forAccount));
        return this.ok(ctx.res, invite, 201);
      }

      const memberMatch = /^\/members\/([^/]+)(\/approve)?$/.exec(rest);
      if (memberMatch !== null) {
        const target = dir.deviceByPeerId(decodeURIComponent(memberMatch[1]!));
        if (target === null) return this.fail(ctx.res, 404, "no such peer");
        if (method === "POST" && memberMatch[2] === "/approve") {
          dir.approveMember(me.id, roomId, target.id);
          return this.ok(ctx.res, { approved: target.peerId });
        }
        if (method === "DELETE") {
          dir.removeMember(me.id, roomId, target.id);
          return this.ok(ctx.res, { removed: target.peerId });
        }
      }

      // A peer closing its own connection. Anyone may do this for themselves; only the
      // canvas may remove somebody else.
      if (method === "DELETE" && rest === "/membership") {
        dir.leaveRoom(me.id, roomId);
        return this.ok(ctx.res, { left: me.peerId });
      }

    }

    // An invite that never expires needs both a way to see it and a way to kill it.
    if (method === "GET" && path === "/v1/invites") {
      return this.ok(ctx.res, dir.listInvites(me.id));
    }

    if (method === "POST" && path === "/v1/invites/revoke") {
      dir.revokeInvite(me.id, String(ctx.body["code"] ?? ""));
      return this.ok(ctx.res, { revoked: true });
    }

    if (method === "POST" && path === "/v1/invites/redeem") {
      const result = dir.redeemInvite(String(ctx.body["code"] ?? ""), me.id);
      return this.ok(ctx.res, result, 201);
    }

    this.fail(ctx.res, 404, `no route for ${method} ${path}`);
  }

  private authenticate(ctx: Ctx): Device | null {
    const header = ctx.req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (token === null) return null;
    return this.options.directory.deviceForToken(token);
  }

  private ok(res: ServerResponse, body: unknown, status = 200): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private fail(res: ServerResponse, status: number, message: string, code?: string): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: message, ...(code === undefined ? {} : { code }) }));
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    // Refuse early rather than buffering a hostile upload to exhaustion.
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Client for the directory server, plus the on-disk config it reads and writes.
 *
 * Everything riddler stores lives outside the operator's folders
 * (`~/.local/state/riddler`), per ARCHITECTURE-DIAGRAMS.md §5.10 — so a canvas root stays
 * exactly as its owner left it.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { configFile } from "@riddler/sync";

export interface Config {
  /** Set at build/deploy time, never hardcoded in logic — the domain is undecided. */
  serverUrl: string;
  /**
   * Signalling endpoint. Separate from serverUrl because they are different ports behind
   * the same hostname, and because TLS makes it wss:// rather than a scheme swap away.
   */
  signalUrl?: string;
  accountId?: string;
  email?: string;
  deviceId?: string;
  peerId?: string;
  token?: string;
  tokenExpiresAt?: number;
  /**
   * roomId -> the canvas root, and the session that opened it.
   *
   * 🔴 A channel belongs to the Claude Code session that opened it. Without that binding a
   * peer maps to one room globally, so a second session saying "open a channel with andrew"
   * would silently join the first session's channel instead of starting its own - and the
   * operator, who never mentioned a room, would have no way to see that happened.
   */
  rooms?: Record<
    string,
    {
      root: string;
      name: string;
      sessionId?: string;
      /**
       * Where a peer's requests are delivered — the agent session's address as `ListAgents`
       * reports it.
       *
       * 🔴 PERSISTED, and that is the whole point. This was held in memory first, so
       * restarting a session silently threw it away and the next inbound request was refused
       * with "nobody is attached" on a machine that very much had somebody attached. Bound
       * once, survives restarts.
       *
       * Prefer the session NAME over the short `[ref]`: the operator assigns names and keeps
       * them stable, while a ref is minted per session and is stale the moment it restarts.
       */
      deliverTo?: string;
      /**
       * What this machine lets peers on this channel do. Absent means `messages-only`.
       *
       * 🔴 THE DEFAULT IS THE SAFE ONE AND MUST STAY THAT WAY. Someone who accepts an invite
       * has agreed to talk, not to let a stranger's text reach the agent they are working
       * in. Until 0.1.19 the opposite was true: joining made you remote-controllable
       * immediately, having never been asked, and the only way back was a command you had
       * to know existed.
       *
       * The two modes differ in WHERE A PEER'S WORDS GO, not in a policy riddler has to
       * police. That is the only distinction it can actually enforce:
       *
       *   messages-only  the body never enters the agent's context. The session is told
       *                  that a message arrived and nothing else; the text waits in the
       *                  inbox until the operator asks for it. A peer cannot ask this
       *                  machine's agent anything, because it never reads the question.
       *                  Dispatched work is refused outright.
       *
       *   allow-work     the body is delivered into the live session, and peers can hand
       *                  over work. What that work may then do is governed by the flags the
       *                  operator launched their own session with — riddler does not add a
       *                  second permission system that has to agree with Claude Code's.
       */
      mode?: ChannelMode;
    }
  >;
}

/** What peers on a channel may reach on this machine. See `rooms[].mode`. */
export type ChannelMode = "messages-only" | "allow-work";

/** Absent means messages-only: the safe reading of a config written before modes existed. */
export function channelMode(config: Config, roomId: string): ChannelMode {
  return config.rooms?.[roomId]?.mode === "allow-work" ? "allow-work" : "messages-only";
}

/** Persists a channel's mode. Returns what it became. */
export function setChannelMode(roomId: string, mode: ChannelMode, config: Config = loadConfig()): ChannelMode {
  const room = config.rooms?.[roomId];
  if (room === undefined) return channelMode(config, roomId);
  saveConfig({ ...config, rooms: { ...config.rooms, [roomId]: { ...room, mode } } });
  return mode;
}

/**
 * Where a machine with no config looks for the directory.
 *
 * 🔴 This MUST be the public deployment, not localhost. It is the only address a freshly
 * installed `npm i -g riddler-peer` knows, and nothing is listening on 127.0.0.1:8021 on a
 * machine that has never run the server. It defaulted to loopback until 2026-11-15, which was
 * invisible here (this box has a saved config that overrides it) and would have made the
 * package dead on arrival everywhere else.
 *
 * `RIDDLER_SERVER` overrides it, which is how local development points at a server on 8021.
 * The signalling URL is NOT hardcoded anywhere: `/v1/config` reports it, so moving the
 * deployment to its own domain is a server-side change, not a client release.
 */
/**
 * 🔴 `openred.space/riddler` since 2026-12-05, and riddler.sh was NOT bought.
 *
 * It was going to be riddler.sh; openred.space is used instead because it already exists, is
 * already on the same droplet, and already has a certbot certificate — so the public directory
 * costs nothing new to run, which is the whole point of a donation-funded one.
 *
 * ⚠️ `bottom1.com/riddler` answers identically and must keep answering. Both hostnames front
 * the SAME server process and the SAME database, so a 0.1.13 install that still points at
 * bottom1.com sees the same accounts, channels and invites as a fresh one pointing here.
 * Changing this string is a client release, and anybody who has not taken it is still a peer
 * you can reach — do not retire the bottom1.com locations to tidy up.
 */
export const DEFAULT_SERVER =
  process.env["RIDDLER_SERVER"] ?? "https://openred.space/riddler";

export function loadConfig(path = configFile()): Config {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Config;
  } catch {
    return { serverUrl: DEFAULT_SERVER };
  }
}

export function saveConfig(config: Config, path = configFile()): void {
  mkdirSync(dirname(path), { recursive: true });
  // Contains a session token; readable only by its owner.
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /**
   * A directory that is not open to new accounts, so the CLI can say what to do about it.
   *
   * Was `isPaymentRequired` on a 402 while riddler was a subscription. Nothing is for sale
   * now; this only fires against a private directory whose operator runs it closed.
   */
  get isClosedDirectory(): boolean {
    return this.status === 403 && this.code === "not-entitled";
  }
}

export class RiddlerClient {
  constructor(
    private readonly baseUrl: string,
    private token?: string,
  ) {}

  setToken(token: string): void {
    this.token = token;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token !== undefined) headers["authorization"] = `Bearer ${this.token}`;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new ApiError(`cannot reach the riddler server at ${this.baseUrl}`, 0);
    }

    const text = await response.text();
    const parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      throw new ApiError(
        String(parsed["error"] ?? `request failed with ${response.status}`),
        response.status,
        parsed["code"] as string | undefined,
      );
    }
    return parsed as T;
  }

  createAccount(email: string) {
    return this.request<{ account: { id: string; email: string } }>("POST", "/v1/accounts", { email });
  }

  claimAccount(code: string) {
    return this.request<{ account: { id: string; email: string } }>("POST", "/v1/accounts/claim", { code });
  }

  registerDevice(accountId: string, peerId: string, label: string, keyPackage: string) {
    return this.request<{ device: { id: string; peerId: string; fingerprint: string } }>("POST", "/v1/devices", {
      accountId,
      peerId,
      label,
      keyPackage,
    });
  }

  createSession(deviceId: string) {
    return this.request<{ token: string; expiresAt: number }>("POST", "/v1/sessions", { deviceId });
  }

  me() {
    return this.request<{
      device: { peerId: string; fingerprint: string };
      entitled: boolean;
      limits: Record<string, number>;
    }>("GET", "/v1/me");
  }

  createRoom(name: string) {
    return this.request<{ room: { id: string } }>("POST", "/v1/rooms", { name });
  }

  room(roomId: string) {
    return this.request<{
      roomId: string;
      canvas: string;
      members: { peerId: string; fingerprint: string }[];
      pending: { peerId: string; fingerprint: string }[];
    }>("GET", `/v1/rooms/${encodeURIComponent(roomId)}`);
  }

  invite(roomId: string, forAccountId?: string) {
    return this.request<{ code: string; expiresAt: number }>(
      "POST",
      `/v1/rooms/${encodeURIComponent(roomId)}/invites`,
      forAccountId === undefined ? {} : { forAccountId },
    );
  }

  listInvites() {
    return this.request<{ code: string; roomId: string; live: boolean; redeemedAt: number | null }[]>(
      "GET",
      "/v1/invites",
    );
  }

  revokeInvite(code: string) {
    return this.request<{ revoked: true }>("POST", "/v1/invites/revoke", { code });
  }

  redeem(code: string) {
    return this.request<{ roomId: string; state: string }>("POST", "/v1/invites/redeem", { code });
  }

  approve(roomId: string, peerId: string) {
    return this.request<{ approved: string }>(
      "POST",
      `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(peerId)}/approve`,
    );
  }

  /**
   * ICE servers for the handshake.
   *
   * Comes from the server rather than from client config: TURN credentials are
   * short-lived and per-session (§3.2 gate 4), so a client cannot be handed permanent ones.
   */
  iceServers() {
    return this.request<{ iceServers: string[]; signalUrl?: string }>("GET", "/v1/config");
  }

  /** A peer closing its own connection. Distinct from the canvas removing someone. */
  leave(roomId: string) {
    return this.request<{ left: string }>("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}/membership`);
  }

  /**
   * The canvas evicting somebody else. Only the canvas may do this (§5.6).
   *
   * 🔴 This is the eviction lever that makes a bearer-credential invite acceptable: redeeming
   * a live invite admits the holder outright, so the operator needs a way to put someone out
   * again. The route existed for a while with no client and no command behind it.
   */
  removeMember(roomId: string, peerId: string) {
    return this.request<{ removed: string }>(
      "DELETE",
      `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(peerId)}`,
    );
  }

  /**
   * Publishes a fresh key package for this device, so a canvas can add it to an MLS group.
   *
   * Called on every channel open. The private half never touches disk, so the published key
   * is only useful while the process that made it is alive — which is exactly when a canvas
   * would be adding it.
   */
  publishKey(keyPackage: string) {
    return this.request<{ device: { id: string; peerId: string; fingerprint: string } }>(
      "PUT",
      "/v1/devices/me/key",
      { keyPackage },
    );
  }

  keyFor(peerId: string) {
    return this.request<{ peerId: string; fingerprint: string; keyPackage: string }>(
      "GET",
      `/v1/devices/${encodeURIComponent(peerId)}/key`,
    );
  }
}

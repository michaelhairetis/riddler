#!/usr/bin/env node
/**
 * The riddler server process.
 *
 * Runs both halves of the control plane: the directory API (8021) and the signalling server
 * (8020). They share one `Directory`, which is what lets signalling check a peer's session
 * credential rather than trusting anyone who connects.
 *
 * Binds loopback and expects a reverse proxy to terminate TLS. See docs/self-hosting.md for
 * a worked nginx config and a systemd unit.
 */

import { ApiServer } from "./api.js";
import { openDb } from "./db.js";
import { Directory } from "./directory.js";
import { SignalingServer } from "./signaling.js";

function env(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value !== undefined && value.length > 0) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing required environment variable: ${name}`);
}

async function main(): Promise<void> {
  const dbPath = env("RIDDLER_DB", "/var/lib/riddler/riddler.db");
  const apiPort = Number(env("RIDDLER_API_PORT", "8021"));
  const signalPort = Number(env("RIDDLER_SIGNAL_PORT", "8020"));
  // Loopback by default. nginx terminates TLS and proxies in.
  const host = env("RIDDLER_HOST", "127.0.0.1");

  const db = openDb(dbPath);
  const directory = new Directory(db);
  const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

  // Behind nginx this is wss://<host>/signal; bare it is ws://<host>:<signalPort>.
  const signalUrl = process.env["RIDDLER_SIGNAL_URL"] ?? `ws://${host}:${signalPort}`;

  // e.g. /riddler when mounted under an existing host. Empty for a dedicated domain.
  const basePath = process.env["RIDDLER_BASE_PATH"] ?? "";

  /**
   * ICE servers handed to clients at handshake time.
   *
   * 🔴 Self-hosting is the reason this is configurable. The default is a public Google STUN
   * server, which is fine for the internet and wrong for a directory running inside a company
   * VPN: every peer would announce itself to a third party to discover an address its peers
   * could already reach directly. Set `RIDDLER_STUN_URLS=` empty to use host candidates only,
   * which is what a WireGuard deployment wants.
   */
  const stun = process.env["RIDDLER_STUN_URLS"];
  const iceServers =
    stun === undefined ? undefined : stun.split(",").map((s) => s.trim()).filter((s) => s.length > 0);

  const api = new ApiServer({
    directory,
    port: apiPort,
    host,
    signalUrl,
    ...(basePath.length > 0 ? { basePath } : {}),
    ...(iceServers === undefined ? {} : { iceServers }),
    onLog: log,
  });

  const signaling = new SignalingServer({
    port: signalPort,
    host,
    // The gate: a peer with no live session credential never reaches the data plane.
    authorize: ({ peerId, roomId, token }) => directory.authorizeSignaling(peerId, roomId, token),
    // Relay only, and only between two peers who are both connected right now. Nothing is
    // ever written to disk for an absent peer — see the note in db.ts. A message to someone
    // offline comes straight back as `undeliverable` and waits in the sender's own outbox.
    relay: true,
    onLog: log,
  });

  await api.listen();
  await signaling.listen();
  log(`api on ${host}:${apiPort}  signalling ${signalUrl}  db ${dbPath}  base "${basePath || "/"}"  store: nothing`);

  const shutdown = async (signal: string) => {
    log(`${signal} — shutting down`);
    await Promise.all([api.close(), signaling.close()]);
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  process.stderr.write(`riddler-server: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

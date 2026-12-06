/**
 * The control socket — how `riddler send` and `riddler ask` reach the session that is
 * actually holding the channel open.
 *
 * 🔴 They cannot simply open their own connection. The signalling server replaces a
 * reconnecting peer with the same id, so a second process using the same peer id would
 * evict the `riddler run` that is holding the room. Talking to the running process over a
 * local unix socket avoids that entirely, and has the better property anyway: a message
 * leaves from the session the operator is actually in.
 *
 * Unix socket, not TCP: it inherits filesystem permissions, so nothing on the network can
 * reach it even by accident.
 *
 * 🔴 WINDOWS HAS NO FILESYSTEM SOCKETS, so it gets a named pipe instead.
 *
 * Node will happily accept a `...\control.sock` path on Windows and then throw **EACCES** from
 * `listen()`. That is not a permissions problem and running as administrator does not fix it —
 * the path is simply not a bindable object on that platform. It cost a real Windows machine a
 * failed join on 2026-10-28, where the channel printed its whole setup banner and then died,
 * because the error read like the operator's fault rather than ours.
 */

import { createServer, connect, type Server, type Socket } from "node:net";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { roomPaths } from "@riddler/sync";

const WINDOWS = process.platform === "win32";

export type ControlRequest =
  | { kind: "send"; to: string; message: string; replyTo?: string | null }
  | { kind: "ask"; to: string; prompt: string; timeoutMs?: number }
  | { kind: "status" }
  /**
   * Push what is already in this folder to the peers on the channel.
   *
   * 🔴 Deliberately NOT automatic, and that is a policy decision, not an oversight: joining a
   * channel shares what you create from then on, not whatever happened to be sitting in the
   * folder. Pushing on join would ship an existing project, `preflight`'s whole subject, at
   * somebody because they accepted an invite. So it is a command, and it exists here because
   * `riddler_sync` existed for agents while an operator at a terminal had no way to do it.
   */
  | { kind: "sync" }
  /**
   * Attach a file to a message and send both to one peer, the way email does.
   *
   * 🔴 Not `sync`. The file lands in the peer's inbox, not in the shared folder, so it never
   * enters their history and never returns as a change they did not make. The two were one
   * command for a while in spirit — "put it in the folder and sync" — which put a PDF
   * somebody mailed you into your repo.
   */
  | { kind: "send-file"; to: string; path: string; note?: string; replyTo?: string | null }
  /** Tell every connected peer something. Used when membership changes. */
  | { kind: "announce"; message: string };

export type ControlResponse =
  | { ok: true; kind: "send"; id: string; status: string; detail: string }
  | { ok: true; kind: "ask"; status: string; output: string }
  /**
   * 🔴 Everything after `canvas` is OPTIONAL, and must stay optional.
   *
   * `status` probes a session that is already running. That session may be an older build —
   * ours was, the first time this was tested — and it answers with the three original fields
   * and nothing else. A required field here would turn "your channel is live but this is an
   * older build" into a parse failure reported as "channel down", which is precisely the
   * wrong answer from the command whose job is telling you whether it is up.
   *
   * `peers` is kept as the flat name→mode map it has always been, rather than widened in
   * place, for the same reason: `riddler peers` reads it and must keep working against both.
   */
  | {
      ok: true;
      kind: "status";
      peers: Record<string, string>;
      room: string;
      canvas: string;
      /** When this session started holding the channel. */
      since?: number;
      /** Where this machine's signalling WebSocket is pointed. */
      signalUrl?: string;
      /** This machine's own peer name, so the far end is identifiable in a transcript. */
      self?: string;
      detail?: Record<
        string,
        { mode: string; since: number | null; address: string | null; rtt: number | null }
      >;
      /**
       * Messages held on THIS machine for a peer who is not connected, by peer name.
       *
       * Optional like everything else after `canvas`, so an older session answering a newer
       * `status` is still parsed. Absent means "this build does not report it", which is a
       * different thing from "nothing is waiting" and is rendered as neither.
       */
      queued?: Record<string, number>;
    }
  | { ok: true; kind: "announce"; reached: number }
  /** `head` is null when there was nothing to send. */
  | { ok: true; kind: "sync"; head: string | null }
  | { ok: true; kind: "send-file"; id: string; filename: string; bytes: number }
  | { ok: false; error: string };

/**
 * `platform` is a parameter rather than a direct `process.platform` read so the Windows branch
 * is testable from Linux. It cannot be verified any other way here, and an untestable platform
 * branch is how this bug shipped in the first place.
 */
export function controlPath(roomId: string, platform: NodeJS.Platform = process.platform): string {
  // A named pipe is a kernel object, not a file: the name must NOT be joined onto a directory,
  // and there is nothing on disk to create beforehand or clean up afterwards. Room ids are
  // UUIDs, so they are already legal in a pipe name.
  if (platform === "win32") return `\\\\.\\pipe\\riddler-${roomId}`;
  return join(roomPaths(roomId).dir, "control.sock");
}

export type ControlHandler = (request: ControlRequest) => Promise<ControlResponse>;

/**
 * A unix socket path is capped at about 107 bytes by the kernel, in `sockaddr_un.sun_path`,
 * and the path is **silently truncated** rather than rejected.
 *
 * 🔴 The error you get is not about length. Two channels whose state directories differ only
 * past byte 107 truncate to the SAME name, so the second one binds over the first and reports
 * `EADDRINUSE` — a message that sends you hunting for a stale socket or a duplicate process
 * that does not exist. Hit for real while testing two peers under one deep scratchpad
 * directory, where both paths were 177 bytes and diverged at byte 106.
 *
 * The default path is about 86 bytes, so this needs an unusual `XDG_STATE_HOME` or a very
 * long home directory. Worth naming when it happens, because nothing else will suggest it.
 */
const SUN_PATH_MAX = 107;

function tooLongHint(path: string): string {
  if (Buffer.byteLength(path) <= SUN_PATH_MAX) return "";
  return (
    `  🔴 That path is ${Buffer.byteLength(path)} bytes and a unix socket allows ${SUN_PATH_MAX}.\n` +
    `     The kernel truncates it silently, so the error code is misleading. Set\n` +
    `     XDG_STATE_HOME to something shorter and riddler will put its sockets there.\n`
  );
}

/** Served by `riddler run` for as long as it holds the channel. */
export function serveControl(roomId: string, handler: ControlHandler): Server {
  const path = controlPath(roomId);
  if (!WINDOWS) {
    mkdirSync(roomPaths(roomId).dir, { recursive: true });
    // A socket left by a killed process would otherwise make listen() fail with EADDRINUSE.
    // Named pipes need no equivalent: the kernel drops the name when the owner exits.
    rmSync(path, { force: true });
  }

  const server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      // One JSON request per line.
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);

      void (async () => {
        let response: ControlResponse;
        try {
          response = await handler(JSON.parse(line) as ControlRequest);
        } catch (error) {
          response = { ok: false, error: (error as Error).message };
        }
        socket.end(`${JSON.stringify(response)}\n`);
      })();
    });
    socket.on("error", () => undefined);
  });

  /**
   * 🔴 An unhandled 'error' on a net.Server is a process-killing throw.
   *
   * That is what actually took the Windows join down: listen() failed, nothing was listening
   * for the error, and Node terminated the whole channel — after it had already printed its
   * setup banner, so it looked like a successful join that mysteriously died. The control
   * socket is how `send` and `ask` reach this session, but file sync and inbound delivery do
   * not depend on it, so a bind failure must degrade rather than kill.
   */
  server.on("error", (error) => {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    process.stderr.write(
      `riddler: could not open the local control socket (${code}) at ${path}\n` +
        tooLongHint(path) +
        `  The channel keeps running: files sync and messages still arrive.\n` +
        `  What stops working is sending FROM another terminal - 'riddler send' and\n` +
        `  'riddler ask' reach this session through that socket.\n`,
    );
  });

  server.listen(path);
  if (!WINDOWS) server.on("close", () => rmSync(path, { force: true }));
  return server;
}

export class NoSessionError extends Error {
  constructor(roomId: string) {
    super(`no 'riddler run' is holding room ${roomId} on this machine`);
    this.name = "NoSessionError";
  }
}

/** Used by `send` / `ask` / `peers` to talk to the running session. */
export async function callControl(
  roomId: string,
  request: ControlRequest,
  timeoutMs = 300_000,
): Promise<ControlResponse> {
  const path = controlPath(roomId);

  return await new Promise<ControlResponse>((resolve, reject) => {
    const socket = connect(path);
    let buffer = "";

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no reply from the running session within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => (buffer += chunk.toString()));
    socket.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.trim()) as ControlResponse);
      } catch {
        reject(new Error("the running session returned a malformed reply"));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      // ENOENT or ECONNREFUSED both mean the same thing to an operator.
      const code = (error as NodeJS.ErrnoException).code;
      reject(code === "ENOENT" || code === "ECONNREFUSED" ? new NoSessionError(roomId) : error);
    });
  });
}

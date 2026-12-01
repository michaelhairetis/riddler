/**
 * The control socket, including the branch that only matters on Windows.
 *
 * 🔴 The Windows branch is asserted from Linux on purpose. `controlPath` takes `platform` as a
 * parameter precisely so this file can reach it — the original bug shipped because the only
 * way to find it was to own a Windows machine, and a `riddler join` there printed its entire
 * setup banner and then died on EACCES, which reads like the operator's permissions problem
 * rather than ours.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { callControl, controlPath, serveControl, NoSessionError } from "./control.js";

const ROOM = "81191b72-2e94-4a19-b89b-6ec31f1f8b7d";

describe("controlPath", () => {
  it("🔴 uses a named pipe on Windows, not a filesystem path", () => {
    const path = controlPath(ROOM, "win32");

    // `\\.\pipe\...` is the only shape Node can bind on Windows.
    expect(path).toBe(`\\\\.\\pipe\\riddler-${ROOM}`);
    // The giveaway for the original bug: a path that lives under a directory, which on Windows
    // Node accepts and then rejects at listen() time with EACCES.
    expect(path).not.toContain("control.sock");
    expect(path.startsWith("\\\\.\\pipe\\")).toBe(true);
  });

  it("a pipe name carries no separators, because the namespace is flat", () => {
    // Anything after `\\.\pipe\` is one name. A nested path here would simply never bind.
    const name = controlPath(ROOM, "win32").slice("\\\\.\\pipe\\".length);
    expect(name).not.toMatch(/[\\/]/);
  });

  it("uses a filesystem socket everywhere else", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(controlPath(ROOM, platform).endsWith("control.sock")).toBe(true);
    }
  });
});

describe("serveControl", () => {
  it("answers a request from another process's point of view", async () => {
    const roomId = `11111111-1111-4111-8111-${Date.now().toString().slice(-12)}`;
    const server = serveControl(roomId, async (request) => {
      expect(request.kind).toBe("status");
      return { ok: true, kind: "status", peers: { andrew: "direct" }, room: roomId, canvas: "mike" };
    });
    await new Promise((r) => server.once("listening", r));

    const reply = await callControl(roomId, { kind: "status" });
    expect(reply).toMatchObject({ ok: true, kind: "status", canvas: "mike" });

    await new Promise((r) => server.close(r));
  });

  it("🔴 survives a socket it cannot bind instead of killing the channel", async () => {
    // A net.Server with no 'error' listener throws, and an unhandled throw here terminated the
    // whole channel — after the banner had already printed, so it looked like a join that
    // worked and then vanished. File sync and inbound delivery do not need this socket, so a
    // bind failure has to degrade, not kill.
    //
    // Reproduced with the SAME errno Windows produced — EACCES — by making the directory the
    // socket would live in unwritable. A long path is not usable for this: Node bound a
    // 227-character unix socket path here without complaint, so the old sun_path assumption
    // would have made this test a no-op that always passed.
    const base = mkdtempSync(join(tmpdir(), "riddler-control-"));
    const previous = process.env["XDG_STATE_HOME"];
    process.env["XDG_STATE_HOME"] = base;
    const roomId = "33333333-3333-4333-8333-333333333333";
    let roomDir = "";
    try {
      roomDir = dirname(controlPath(roomId));
      mkdirSync(roomDir, { recursive: true });
      chmodSync(roomDir, 0o500); // readable, executable, NOT writable

      const errors: Error[] = [];
      const collect = (e: Error): number => errors.push(e);
      process.on("uncaughtException", collect);
      const server = serveControl(roomId, async () => ({ ok: false, error: "unused" }));
      await new Promise((r) => setTimeout(r, 200));
      process.off("uncaughtException", collect);

      expect(server.listening).toBe(false); // it failed to bind...
      expect(errors).toEqual([]); // ...and took nothing down with it
      server.close();
    } finally {
      if (roomDir !== "") chmodSync(roomDir, 0o700);
      if (previous === undefined) delete process.env["XDG_STATE_HOME"];
      else process.env["XDG_STATE_HOME"] = previous;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("tells the caller plainly when nothing is holding the room", async () => {
    const roomId = "22222222-2222-4222-8222-222222222222";
    expect(existsSync(controlPath(roomId))).toBe(false);
    await expect(callControl(roomId, { kind: "status" })).rejects.toThrow(NoSessionError);
  });
});

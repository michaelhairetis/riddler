/**
 * Smoke test: the shipped binary against a real server, as an operator would run it.
 *
 * Everything else in the suite imports modules directly. This one spawns `riddler` from
 * `dist/` and talks to a live `ApiServer`, so it catches the failures that only appear once
 * the pieces are packaged — a bad `bin` path, an ESM/CJS mistake, a missing export, a
 * command that typechecks but throws on first use.
 */

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { ApiServer, Directory, openDb, type Db } from "../server/src/index.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/cli.js", import.meta.url));

let db: Db;
let dir: Directory;
let api: ApiServer;
let serverUrl: string;
const temps: string[] = [];

beforeAll(async () => {
  db = openDb(":memory:");
  dir = new Directory(db);
  api = new ApiServer({ directory: dir, port: 0 });
  serverUrl = `http://127.0.0.1:${await api.listen()}`;
});

afterAll(async () => {
  await api.close();
  db.close();
});

afterEach(() => temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * Peer ids are globally unique in the directory by design, so every test must use its own.
 * Reusing one across tests fails registration with a conflict and cascades confusingly.
 */
function workspace(): { state: string; work: string } {
  const base = mkdtempSync(join(tmpdir(), "riddler-smoke-"));
  temps.push(base);
  const work = join(base, "work");
  mkdirSync(work, { recursive: true });
  return { state: join(base, "state"), work };
}

/** Runs the CLI with an isolated state directory, so tests never touch the real one. */
async function riddler(state: string, ...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await run("node", [CLI, ...args], {
      env: { ...process.env, XDG_STATE_HOME: state, RIDDLER_SERVER: serverUrl },
      encoding: "utf8",
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code ?? 1 };
  }
}

describe("the binary runs at all", () => {
  it("prints usage", async () => {
    const { state } = workspace();
    const result = await riddler(state, "--help");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("riddler signup");
    expect(result.stdout).toContain("riddler open");
  });

  it("rejects an unknown command with a usable hint", async () => {
    const { state } = workspace();
    const result = await riddler(state, "frobnicate");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unknown command");
  });

  it("tells an unregistered machine what to do next", async () => {
    const { state, work } = workspace();
    const result = await riddler(state, "open", work, "--detach");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not registered");
    expect(result.stderr).toContain("riddler signup");
  });
});

describe("signup through to an open channel", () => {
  /**
   * 🔴 This test asserted the opposite until 2026-12-01: signing up and then being refused,
   * with "this is a billing gate — subscribe, then try again". riddler is free and open
   * source now, and the one thing that must be true of a free product is that a stranger who
   * installs it can get on the air. Nothing between `signup` and `register`.
   */
  it("🔴 signs up and is usable immediately, with nothing to pay", async () => {
    const { state } = workspace();
    await riddler(state, "signup", "stranger@example.com");

    const register = await riddler(state, "register", "stranger-laptop");
    expect(register.code).toBe(0);
    expect(register.stderr).not.toMatch(/billing|subscri|payment/i);
  });

  it("refuses on a directory whose operator runs it private, and says what to do", async () => {
    process.env["RIDDLER_OPEN_SIGNUP"] = "0";
    try {
      const { state } = workspace();
      await riddler(state, "signup", "nobody@example.com");
      const register = await riddler(state, "register", "nobody-laptop");
      expect(register.code).toBe(1);
      expect(register.stderr).toMatch(/not open to new accounts/i);
      // And it must not read as a price. The remedy is a different server, or its operator.
      expect(register.stderr).toMatch(/riddler itself is free/i);
      expect(register.stderr).toMatch(/RIDDLER_SERVER/);
    } finally {
      delete process.env["RIDDLER_OPEN_SIGNUP"];
    }
  });

  it("walks the whole path from signup to an open channel", async () => {
    const { state, work } = workspace();

    const signup = await riddler(state, "signup", "mike@example.com");
    expect(signup.stdout).toContain("Account created");
    expect(dir.accountByEmail("mike@example.com")).not.toBeNull();

    const register = await riddler(state, "register", "mike-laptop");
    expect(register.code).toBe(0);
    // A fingerprint an operator can read aloud to verify out of band.
    expect(register.stdout).toMatch(/fingerprint: ([0-9A-F]{4}-){7}[0-9A-F]{4}/);

    const status = await riddler(state, "status");
    expect(status.stdout).toContain("mike@example.com");
    expect(status.stdout).toContain("enabled   yes");

    /**
     * 🔴 Nothing may colour stdout when stdout is not a terminal.
     *
     * riddler's usual caller is a coding agent reading this output back to its operator, and
     * the test suite is the same pipe. An escape code there is not colour, it is garbage in
     * the middle of the sentence — and it would turn every assertion in this file into a
     * false failure. `--color` forces it on for a harness that does render it.
     */
    expect(status.stdout).not.toMatch(/\u001B\[/);
    expect((await riddler(state, "status", "--color")).stdout).toMatch(/\u001B\[/);

    // "unlimited" is a plan limit of Number.MAX_SAFE_INTEGER. Printing the integer told the
    // operator nothing and cost sixty characters a line.
    expect(status.stdout).toContain("unlimited");
    expect(status.stdout).not.toContain("9007199254740991");
    // With no channel yet, status must offer the two ways to get one rather than printing
    // an empty heading and leaving the operator to guess.
    expect(status.stdout).toContain("channels  (none)");
    expect(status.stdout).toContain("riddler join <code>");

    writeFileSync(join(work, "index.html"), "<h1>Site</h1>\n");
    const open = await riddler(state, "open", work, "--name", "website", "--detach");
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("About to share");
    expect(open.stdout).toContain("Channel open");
    expect(open.stdout).toMatch(/room id: [0-9a-f-]{36}/);

    /**
     * 🔴 `status` must distinguish a channel that EXISTS from one that is RUNNING.
     *
     * `--detach` is exactly that case: the room is in config and on the server, and nothing is
     * holding it open. Before 2026-11-15 status printed the room either way, so the operator
     * had no way to tell a live channel from a dead one without going to `ps` — and from the
     * far end of the channel, which is the entire point of riddler, not even that.
     *
     * The liveness answer comes from the room's control socket, which exists only while a
     * session serves it, so this also pins down that status does not invent a cached flag.
     */
    const detached = await riddler(state, "status");
    expect(detached.stdout).toContain("website");
    expect(detached.stdout).toContain("NOT ATTACHED");
    expect(detached.stdout).not.toContain("LIVE");
    // The remedy is printed with the problem, by name, not as a UUID to copy.
    expect(detached.stdout).toContain("riddler attach website");
  });
});

describe("🔴 the preflight guard", () => {
  it("refuses to open a channel that would ship credentials", async () => {
    const { state, work } = workspace();
    await riddler(state, "signup", "guard@example.com");
    const account = dir.accountByEmail("guard@example.com");
    dir.setEntitlement(account!.id, "pro", "active", Date.now() + 86_400_000);
    await riddler(state, "register", "guard-laptop");

    writeFileSync(join(work, "app.ts"), "export const x = 1;\n");
    // Not caught by the default excludes, so the review layer has to stop it.
    mkdirSync(join(work, "deploy"), { recursive: true });
    writeFileSync(join(work, "deploy", "service-account-prod.json"), "{}\n");

    const open = await riddler(state, "open", work, "--detach");
    expect(open.code).toBe(1);
    expect(open.stdout).toContain("look like credentials");
    expect(open.stderr).toContain("refusing to open");
    expect(open.stderr).toContain(".riddlerignore");
  });

  it("proceeds when the operator has reviewed and said yes", async () => {
    const { state, work } = workspace();
    await riddler(state, "signup", "yes@example.com");
    const account = dir.accountByEmail("yes@example.com");
    dir.setEntitlement(account!.id, "pro", "active", Date.now() + 86_400_000);
    await riddler(state, "register", "yes-laptop");

    mkdirSync(join(work, "deploy"), { recursive: true });
    writeFileSync(join(work, "deploy", "service-account-prod.json"), "{}\n");

    const open = await riddler(state, "open", work, "--yes", "--detach");
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("Channel open");
  });

  it("🔴 does not consume a room from the plan when the open is refused", async () => {
    const { state, work } = workspace();
    await riddler(state, "signup", "quota@example.com");
    const account = dir.accountByEmail("quota@example.com")!;
    // Personal allows exactly one room, so an orphan would be unmistakable.
    dir.setEntitlement(account.id, "personal", "active", Date.now() + 86_400_000);
    await riddler(state, "register", "quota-laptop");

    mkdirSync(join(work, "deploy"), { recursive: true });
    writeFileSync(join(work, "deploy", "service-account-prod.json"), "{}\n");

    const refused = await riddler(state, "open", work, "--detach");
    expect(refused.code).toBe(1);

    // The quota must be untouched: fix the problem, and the next open still works.
    rmSync(join(work, "deploy"), { recursive: true, force: true });
    writeFileSync(join(work, "app.ts"), "export const x = 1;\n");
    const second = await riddler(state, "open", work, "--detach");
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("Channel open");
  });

  it("flags an empty directory, which usually means the wrong folder", async () => {
    const { state, work } = workspace();
    const result = await riddler(state, "preflight", work);
    expect(result.stdout).toContain("right folder");
  });
});

describe("the three-peer flow through the CLI", () => {
  it("invites and joins, with no approval step anywhere", async () => {
    const mike = workspace();
    const andrew = workspace();

    for (const [space, email, peer] of [
      [mike, "canvas@example.com", "canvas-laptop"],
      [andrew, "andrew@example.com", "andrew-desktop"],
    ] as const) {
      await riddler(space.state, "signup", email);
      const account = dir.accountByEmail(email);
      dir.setEntitlement(account!.id, "pro", "active", Date.now() + 86_400_000);
      await riddler(space.state, "register", peer);
    }

    writeFileSync(join(mike.work, "index.html"), "<h1>Site</h1>\n");
    const open = await riddler(mike.state, "open", mike.work, "--name", "website", "--detach");
    const roomId = /room id: ([0-9a-f-]{36})/.exec(open.stdout)?.[1];
    expect(roomId).toBeDefined();

    const invite = await riddler(mike.state, "invite", roomId!);
    // Invites are permanent and reusable, so the operator is told it is rejoinable and
    // pointed at the only thing that kills it.
    expect(invite.stdout).toContain("does not");
    expect(invite.stdout).toContain("rejoin");
    expect(invite.stdout).toContain("invite revoke");
    // 🔴 The invite must NOT promise an approval step, and must name the two levers that
    // actually exist now: eviction and purging.
    expect(invite.stdout).not.toMatch(/riddler approve/);
    expect(invite.stdout).toContain("riddler remove");
    const code = /riddler join (RDL1-\S+)/.exec(invite.stdout)?.[1];
    expect(code).toBeDefined();

    // 🔴 Joining is the whole of it. One command, no room id, and nothing to wait for: this
    // is the assertion standing between riddler and the flow that stranded a real laptop
    // twice, where both sides sat waiting on an approval neither could see.
    const joined = await riddler(andrew.state, "join", code!, andrew.work, "--detach");
    expect(joined.code).toBe(0);
    expect(joined.stdout).toContain("Joined.");
    expect(joined.stdout).not.toMatch(/pending|approve|admit/i);
    // Admitted on the server by the redemption itself, with no second command run.
    expect(dir.members(roomId!).map((m) => m.peerId).sort()).toEqual(["andrew-desktop", "canvas-laptop"]);

    // Approving anyway is harmless, so an operator with an old habit is not punished for it.
    const approve = await riddler(mike.state, "approve", roomId!, "andrew-desktop");
    expect(approve.code).toBe(0);
    expect(dir.members(roomId!).map((m) => m.peerId).sort()).toEqual(["andrew-desktop", "canvas-laptop"]);

    // And the canvas can put them back out again, which is what makes auto-admit acceptable.
    const removed = await riddler(mike.state, "remove", "andrew-desktop");
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain("Removed andrew-desktop");
    // Told, unprompted, that the code they used still works. Eviction alone is not enough.
    expect(removed.stdout).toContain("invite revoke");
    expect(dir.members(roomId!).map((m) => m.peerId)).toEqual(["canvas-laptop"]);
  });

  it("lets a satellite invite as well", async () => {
    const mike = workspace();
    const andrew = workspace();
    for (const [space, email, peer] of [
      [mike, "c2@example.com", "c2-laptop"],
      [andrew, "s2@example.com", "s2-desktop"],
    ] as const) {
      await riddler(space.state, "signup", email);
      dir.setEntitlement(dir.accountByEmail(email)!.id, "pro", "active", Date.now() + 86_400_000);
      await riddler(space.state, "register", peer);
    }

    writeFileSync(join(mike.work, "a.txt"), "x\n");
    const open = await riddler(mike.state, "open", mike.work, "--detach");
    const roomId = /room id: ([0-9a-f-]{36})/.exec(open.stdout)![1]!;
    const invite = await riddler(mike.state, "invite", roomId);
    const code = /riddler join (RDL1-\S+)/.exec(invite.stdout)![1]!;
    await riddler(andrew.state, "join", code, andrew.work, "--detach");
    await riddler(mike.state, "approve", roomId, "s2-desktop");

    const attempt = await riddler(andrew.state, "invite", roomId);
    expect(attempt.code).toBe(0);
    expect(attempt.stdout).toMatch(/RDL1-/);
  });
});

describe("the safety commands", () => {
  it("sets, lists and warns about trust levels", async () => {
    const { state } = workspace();
    // 🔴 `execute`, and the test must say so. This previously asserted "default to `approve`",
    // which is the opposite of what TrustStore ships — so the suite was enforcing a false
    // statement to the operator rather than catching it. Peers are trusted by design.
    const listed = await riddler(state, "trust", "--list");
    expect(listed.stdout).toContain("default to `execute`");
    // And it must say plainly what that means, since it is the permissive end of the scale.
    expect(listed.stdout).toContain("runs without asking you");

    const set = await riddler(state, "trust", "mike-2", "execute");
    expect(set.stdout).toContain("mike-2 is now execute");
    // The operator is told what they just enabled, and what still asks.
    expect(set.stdout).toContain("irreversible actions");

    const list = await riddler(state, "trust", "--list");
    expect(list.stdout).toContain("mike-2");
    expect(list.stdout).toContain("execute");
  });

  it("rejects a trust level that is not a real level", async () => {
    const { state } = workspace();
    const result = await riddler(state, "trust", "mike-2", "superuser");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("blocked|context|approve|execute");
  });

  it("reads an empty transcript without complaining", async () => {
    const { state } = workspace();
    expect((await riddler(state, "log")).stdout).toContain("Nothing recorded yet");
  });
});

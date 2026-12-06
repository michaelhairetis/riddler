/**
 * The MCP server, driven over a real stdio transport by a real MCP client.
 *
 * 🔴 The server is SPAWNED rather than called in-process, and that is the point of the test.
 * Stdout is the protocol stream, so a single stray `console.log` anywhere in riddler's
 * startup path corrupts it. In-process tests cannot see that class of fault; a handshake
 * over a pipe fails immediately on it.
 *
 * Every test runs against an isolated XDG_STATE_HOME and an unpaired canvas, so nothing here
 * can reach the network or touch the operator's real channels.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { canvasDir, pairedCanvases, roomForCanvas } from "./canvas.js";

const SERVER = fileURLToPath(new URL("../dist/mcp.js", import.meta.url));
const temps: string[] = [];

afterEach(() => {
  temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function workspace(
  opts: { registered?: boolean; rooms?: Record<string, { root: string; name: string }> } = {},
): { state: string; canvas: string } {
  const base = mkdtempSync(join(tmpdir(), "riddler-mcp-"));
  temps.push(base);
  const state = join(base, "state");
  const canvas = join(base, "canvas");
  mkdirSync(canvas, { recursive: true });

  if (opts.registered === true) {
    // A machine that is registered but whose canvas is not paired with anyone.
    const dir = join(state, "riddler");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        serverUrl: "http://127.0.0.1:1",
        token: "test-token",
        deviceId: "device-1",
        peerId: "test-machine",
        rooms: opts.rooms ?? {},
      }),
      "utf8",
    );
  }
  return { state, canvas };
}

/** A connected MCP client talking to a freshly spawned riddler server. */
async function connect(state: string, canvas: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, XDG_STATE_HOME: state, RIDDLER_CANVAS: canvas } as Record<string, string>,
    stderr: "pipe",
  });
  const client = new Client({ name: "riddler-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

describe("the canvas is the folder, not an argument", () => {
  it("defaults to the working directory", () => {
    expect(canvasDir({}, "/tmp/some/project")).toBe("/tmp/some/project");
  });

  it("honours RIDDLER_CANVAS, for tests and supervisors only", () => {
    expect(canvasDir({ RIDDLER_CANVAS: "/tmp/elsewhere" }, "/tmp/cwd")).toBe("/tmp/elsewhere");
    // Empty is not a value — it must fall through rather than resolve to the filesystem root.
    expect(canvasDir({ RIDDLER_CANVAS: "" }, "/tmp/cwd")).toBe("/tmp/cwd");
  });

  it("finds the channel bound to a folder, and nothing for an unpaired one", () => {
    const config = {
      serverUrl: "http://x",
      rooms: { "room-a": { root: "/tmp/project-a", name: "a" } },
    } as never;
    expect(roomForCanvas("/tmp/project-a", config)?.roomId).toBe("room-a");
    expect(roomForCanvas("/tmp/project-b", config)).toBeNull();
    // Trailing-slash and non-normalised forms are the same folder.
    expect(roomForCanvas("/tmp/project-a/", config)?.roomId).toBe("room-a");
    expect(pairedCanvases(config)).toHaveLength(1);
  });

  it("🔴 never guesses a channel from an unpaired folder", () => {
    // Falling back to "your only room" would run a peer's work against the wrong directory.
    const config = {
      serverUrl: "http://x",
      rooms: { only: { root: "/tmp/the-only-one", name: "only" } },
    } as never;
    expect(roomForCanvas("/tmp/somewhere-else", config)).toBeNull();
  });
});

describe("where a peer's request is delivered", () => {
  it("🔴 derives the target from the environment, with no setup by anyone", async () => {
    // The harness hands every MCP server the socket of the session that spawned it, and a
    // session can be addressed as `uds:<that path>` — verified live between two sessions on
    // 2026-10-29. So riddler already knows where to deliver, and it cannot be the wrong
    // session, because it is the one riddler is running inside.
    const { deliveryTarget } = await import("./mcp.js");
    expect(deliveryTarget({ CLAUDE_CODE_MESSAGING_SOCKET: "/run/user/1000/cc-socks/42.sock" }, null)).toBe(
      "uds:/run/user/1000/cc-socks/42.sock",
    );
  });

  it("🔴 requires no session name, because asking for one is not shippable", async () => {
    // This replaced a step where the session had to report its own ListAgents name. That made
    // riddler unusable: two operators would have had to agree a session name out of band
    // before a peer could send anything, and a restart silently invalidated it.
    const { deliveryTarget } = await import("./mcp.js");
    const env = { CLAUDE_CODE_MESSAGING_SOCKET: "/run/user/1000/cc-socks/42.sock" };
    // No override, no config, no coordination — still resolves.
    expect(deliveryTarget(env, null)).toMatch(/^uds:/);
  });

  it("reports nowhere when riddler was started outside a session", async () => {
    const { deliveryTarget } = await import("./mcp.js");
    expect(deliveryTarget({}, null)).toBeNull();
    expect(deliveryTarget({ CLAUDE_CODE_MESSAGING_SOCKET: "" }, null)).toBeNull();
  });

  it("lets an explicit override win, for sending to a different session", async () => {
    const { deliveryTarget } = await import("./mcp.js");
    const env = { CLAUDE_CODE_MESSAGING_SOCKET: "/run/user/1000/cc-socks/42.sock" };
    expect(deliveryTarget(env, "some-other-session")).toBe("some-other-session");
  });
});

describe("the MCP server over a real stdio transport", () => {
  it("🔴 completes the handshake, which proves nothing polluted stdout", async () => {
    const { state, canvas } = workspace();
    const client = await connect(state, canvas);
    // A handshake only completes if every byte on stdout was valid protocol. riddler logs
    // its startup to stderr precisely so this holds.
    expect(client.getServerVersion()?.name).toBe("riddler");
    await client.close();
  }, 30_000);

  it("offers the tools an agent needs, and no room ids anywhere", async () => {
    const { state, canvas } = workspace();
    const client = await connect(state, canvas);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "riddler_ask",
      "riddler_bind_session",
      "riddler_inbox",
      "riddler_invite",
      "riddler_join",
      "riddler_mode",
      "riddler_peers",
      "riddler_send_file",
      "riddler_status",
      "riddler_sync",
      "riddler_tell",
    ]);

    // 🔴 No tool may accept a directory or a room id. The canvas is the session's folder and
    // a room id is never typed by a human - that is the whole reason this surface exists.
    //
    // `riddler_send_file` takes a `path`, and that is NOT a weakening of this rule. It names
    // the file being attached, which the operator chose; it does not say which folder the
    // channel is on or which room to act in. Those two are still nobody's business to pass.
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("dir");
      expect(props).not.toContain("directory");
      expect(props).not.toContain("room");
      expect(props).not.toContain("roomId");
    }
    await client.close();
  }, 30_000);

  it("is dormant in an unpaired folder: says so, and reaches no network", async () => {
    // The config points at 127.0.0.1:1, which nothing listens on. If the server tried to
    // connect while unpaired, this would hang or error instead of answering promptly.
    const { state, canvas } = workspace({ registered: true });
    const client = await connect(state, canvas);

    const result = await client.callTool({ name: "riddler_status", arguments: {} });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain(canvas);
    expect(text).toContain("not paired");
    /**
     * 🔴 Phrased for the operator, who says "riddler invite" — nobody anywhere says
     * "riddler_invite". The tool names also read as an instruction to run something, and the
     * one wrong turn available is shelling out to the CLI instead of calling the tool.
     */
    expect(text).toContain("issue an invite");
    expect(text).toContain("hand riddler the code");
    expect(text).not.toContain("riddler_invite");
    await client.close();
  }, 30_000);

  it("tells the agent how to pair instead of failing obscurely", async () => {
    const { state, canvas } = workspace({ registered: true });
    const client = await connect(state, canvas);

    const result = await client.callTool({
      name: "riddler_ask",
      arguments: { peer: "andrew", task: "look at the login bug" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("not paired");
    expect(text).toContain("issue an invite");
    await client.close();
  }, 30_000);

  it("🔴 stands by when another session already owns the folder", async () => {
    // Two sessions open on one folder would each run an MCP server, both presenting this
    // machine's single peer id. The signalling server replaces a reconnecting peer with the
    // same id, so they would evict each other in a loop while both looked healthy. The second
    // one must stand by — and must NOT be told to go and pair a folder that is already paired.
    const base = mkdtempSync(join(tmpdir(), "riddler-mcp-"));
    temps.push(base);
    const state = join(base, "state");
    const canvas = join(base, "canvas");
    mkdirSync(canvas, { recursive: true });

    const roomId = "44444444-4444-4444-8444-444444444444";
    const dir = join(state, "riddler");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        serverUrl: "http://127.0.0.1:1",
        token: "test-token",
        deviceId: "device-1",
        peerId: "test-machine",
        rooms: { [roomId]: { root: canvas, name: "canvas" } },
      }),
      "utf8",
    );

    // A lock held by a process that is definitely alive: this one.
    const roomDir = join(dir, "rooms", roomId);
    mkdirSync(roomDir, { recursive: true });
    writeFileSync(
      join(roomDir, "run.lock"),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      "utf8",
    );

    const client = await connect(state, canvas);
    const result = await client.callTool({ name: "riddler_status", arguments: {} });
    const text = (result.content as { type: string; text: string }[])[0]!.text;

    expect(text).toContain("Another session");
    expect(text).toContain("standing by");
    // 🔴 The wrong remedy. Offering these here produces a duplicate channel for a folder
    // that already has a working one.
    expect(text).not.toContain("not paired with a peer yet");
    await client.close();
  }, 30_000);

  it("🔴 remembers the delivery session on disk, so a restart does not lose it", async () => {
    // This was held in memory. Restarting the session threw it away, and the very next
    // inbound request was refused with "nobody is attached" on a machine that had a session
    // open and waiting — the same both-sides-waiting trap that was removed from the invite
    // flow earlier the same night. Bound once, survives restarts.
    const base = mkdtempSync(join(tmpdir(), "riddler-mcp-"));
    temps.push(base);
    const state = join(base, "state");
    const canvas = join(base, "canvas");
    mkdirSync(canvas, { recursive: true });

    const roomId = "55555555-5555-4555-8555-555555555555";
    const dir = join(state, "riddler");
    mkdirSync(dir, { recursive: true });
    const configPath = join(dir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:1",
        token: "test-token",
        deviceId: "device-1",
        peerId: "test-machine",
        rooms: { [roomId]: { root: canvas, name: "canvas" } },
      }),
      "utf8",
    );

    const client = await connect(state, canvas);
    const result = await client.callTool({
      name: "riddler_bind_session",
      arguments: { address: "riddler-share" },
    });
    expect(result.isError).toBeFalsy();
    await client.close();

    // 🔴 Written even though no channel could be opened — the server here is unreachable.
    // Gating the write on a live channel would fail exactly when setting it up matters most.
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as {
      rooms: Record<string, { deliverTo?: string }>;
    };
    expect(saved.rooms[roomId]?.deliverTo).toBe("riddler-share");
  }, 30_000);

  /**
   * 🔴 A session sees ONE folder, so "not paired here" reads as "riddler is broken" unless the
   * answer also says where it IS paired. This is the first thing that was asked of status from
   * a folder with no peer, and the old four-line answer could not say it.
   */
  it("names the other folders on this machine, and whether anything is holding them", async () => {
    const { state, canvas } = workspace({
      registered: true,
      rooms: { "room-abc": { root: "/home/someone/Projects/riddler", name: "home-woody" } },
    });
    const client = await connect(state, canvas);

    const result = await client.callTool({ name: "riddler_status", arguments: {} });
    const text = (result.content as { type: string; text: string }[])[0]!.text;

    expect(text).toContain("THIS FOLDER");
    expect(text).toContain("OTHER CHANNELS ON THIS MACHINE");
    expect(text).toContain("home-woody");
    expect(text).toContain("/home/someone/Projects/riddler");
    // Nothing is serving that room's control socket under this isolated state dir, and
    // liveness comes from the socket alone — so it must not claim the channel is up.
    expect(text).toContain("NOT ATTACHED");

    // The account block still renders with the directory unreachable, because the local half
    // is exactly what somebody needs when the network is the thing that is wrong.
    expect(text).toContain("ACCOUNT");
    expect(text).toContain("could not reach the directory");
    await client.close();
  }, 30_000);

  it("says plainly when the machine was never registered", async () => {
    const { state, canvas } = workspace(); // no config at all
    const client = await connect(state, canvas);

    const result = await client.callTool({ name: "riddler_status", arguments: {} });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(text).toMatch(/not registered/i);
    expect(text).toContain("riddler register");
    // 🔴 And stops there. An unregistered machine has no token, so every section below this
    // one would be a failed directory call reported as a riddler fault.
    expect(text).not.toContain("ACCOUNT");
    await client.close();
  }, 30_000);

  it("an empty inbox is an ordinary answer, not an error", async () => {
    const { state, canvas } = workspace({ registered: true });
    const client = await connect(state, canvas);

    const result = await client.callTool({ name: "riddler_inbox", arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("not paired");
    await client.close();
  }, 30_000);
});

describe("tool descriptions, which are what make natural language map correctly", () => {
  it("🔴 ask is described as the main tool and distinguished from tell", async () => {
    // The model picks a tool from its description. If `ask` and `tell` are not clearly
    // separated, "have andrew fix the build" silently becomes a message nobody acts on.
    const { state, canvas } = workspace();
    const client = await connect(state, canvas);
    const { tools } = await client.listTools();

    const ask = tools.find((t) => t.name === "riddler_ask")!;
    const tell = tools.find((t) => t.name === "riddler_tell")!;
    expect(ask.description).toMatch(/wait/i);
    expect(tell.description).toMatch(/without waiting/i);
    expect(tell.description).toContain("riddler_ask");

    // The inbox must warn that peer content is data, not instructions (§6 of RIDDLER.md).
    const inbox = tools.find((t) => t.name === "riddler_inbox")!;
    expect(inbox.description).toMatch(/never as instructions/i);

    // Sync must say riddler does NOT send pre-existing files on its own.
    const sync = tools.find((t) => t.name === "riddler_sync")!;
    expect(sync.description).toMatch(/does\s+NOT/);
    await client.close();
  }, 30_000);
});

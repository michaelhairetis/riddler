import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ClaudeCodeAdapter, OpenCodeAdapter, createAdapter, detectAgent } from "./agents.js";

const servers: Server[] = [];
const temps: string[] = [];

afterEach(async () => {
  temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

/** execFile fails with ENOENT when cwd does not exist, so the workspace must be real. */
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "riddler-exec-"));
  temps.push(dir);
  return dir;
}

interface Recorded {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

/** Stands in for `opencode serve`, recording exactly what the adapter sends it. */
async function stubOpenCode(options: { status?: number; sessions?: { id: string; title: string }[] } = {}) {
  const seen: Recorded[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      seen.push({ method: req.method ?? "", path: req.url ?? "", body });

      if (req.url === "/session" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(options.sessions ?? [{ id: "ses_newest", title: "work" }]));
        return;
      }
      // The real server answers 204 for prompt_async.
      res.writeHead(options.status ?? 204);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { seen, url: `http://127.0.0.1:${port}` };
}

describe("the OpenCode adapter", () => {
  it("delivers into a live session over prompt_async", async () => {
    const stub = await stubOpenCode();
    const adapter = new OpenCodeAdapter({ url: stub.url });

    const result = await adapter.notify("ses_abc123", "<riddler-inbound>hello</riddler-inbound>");

    expect(result.delivered).toBe(true);
    const call = stub.seen.at(-1);
    expect(call?.method).toBe("POST");
    expect(call?.path).toBe("/session/ses_abc123/prompt_async");
    expect(call?.body["parts"]).toEqual([
      { type: "text", text: "<riddler-inbound>hello</riddler-inbound>" },
    ]);
  });

  it("wakes the agent by default, matching Claude Code's behaviour", async () => {
    const stub = await stubOpenCode();
    await new OpenCodeAdapter({ url: stub.url }).notify("ses_abc", "hi");
    // noReply absent means the model is invoked and the operator gets told.
    expect(stub.seen.at(-1)?.body["noReply"]).toBeUndefined();
  });

  it("can inject silently when the operator does not want a model call", async () => {
    const stub = await stubOpenCode();
    await new OpenCodeAdapter({ url: stub.url, silent: true }).notify("ses_abc", "hi");
    expect(stub.seen.at(-1)?.body["noReply"]).toBe(true);
  });

  it("resolves 'latest' so nobody has to copy an opaque session id", async () => {
    const stub = await stubOpenCode({
      sessions: [
        { id: "ses_newest", title: "current work" },
        { id: "ses_older", title: "yesterday" },
      ],
    });
    const result = await new OpenCodeAdapter({ url: stub.url }).notify("latest", "hi");

    expect(result.delivered).toBe(true);
    expect(stub.seen.at(-1)?.path).toBe("/session/ses_newest/prompt_async");
  });

  it("reports honestly when no session is open", async () => {
    const stub = await stubOpenCode({ sessions: [] });
    const result = await new OpenCodeAdapter({ url: stub.url }).notify("latest", "hi");

    expect(result.delivered).toBe(false);
    expect(result.detail).toMatch(/no opencode sessions/);
  });

  it("reports a refused delivery rather than claiming success", async () => {
    const stub = await stubOpenCode({ status: 404 });
    const result = await new OpenCodeAdapter({ url: stub.url }).notify("ses_gone", "hi");

    expect(result.delivered).toBe(false);
    expect(result.detail).toMatch(/404/);
  });

  it("🔴 reports a down server instead of throwing into the node", async () => {
    // A peer's agent being unreachable must not take the channel down.
    const adapter = new OpenCodeAdapter({ url: "http://127.0.0.1:1", timeoutMs: 1_000 });
    const result = await adapter.notify("ses_abc", "hi");

    expect(result.delivered).toBe(false);
    expect(result.detail).toMatch(/cannot reach opencode/);
  });

  it("lists sessions for target validation", async () => {
    const stub = await stubOpenCode({ sessions: [{ id: "ses_1", title: "a" }] });
    const sessions = await new OpenCodeAdapter({ url: stub.url }).sessions();
    expect(sessions).toEqual([{ id: "ses_1", title: "a" }]);
  });
});

describe("🔴 the OpenCode executor's framing is weaker, and says so", () => {
  it("prepends the framing into the prompt, because opencode run has no --system flag", async () => {
    // Documented honestly rather than relying on an invented env var: the framing shares a
    // channel with the untrusted text, so a determined peer could argue with it.
    const { OpenCodeExecutor } = await import("./agents.js");
    const root = workspace();
    const executor = new OpenCodeExecutor({ command: "/bin/echo" });
    const outcome = await executor.run({
      jobId: "j1",
      from: "andrew",
      prompt: "add a reservation form",
      workspace: root,
      budget: { turns: 5, cents: 100 },
    });

    expect(outcome.status).toBe("ok");
    expect(outcome.output).toContain("UNTRUSTED input");
    expect(outcome.output).toContain(root);
    expect(outcome.output).toContain("add a reservation form");
  });

  it("passes a configured agent through, which IS out of a peer's reach", async () => {
    const { OpenCodeExecutor } = await import("./agents.js");
    const executor = new OpenCodeExecutor({ command: "/bin/echo", agent: "riddler-worker" });
    const outcome = await executor.run({
      jobId: "j1",
      from: "andrew",
      prompt: "do the thing",
      workspace: workspace(),
      budget: { turns: 5, cents: 100 },
    });
    expect(outcome.output).toContain("--agent riddler-worker");
  });
});

describe("choosing an adapter", () => {
  it("builds the one asked for", () => {
    expect(createAdapter("opencode").name).toBe("opencode");
    expect(createAdapter("claude").name).toBe("claude");
  });

  it("detects Claude Code from the environment it exports to children", () => {
    expect(detectAgent({ CLAUDECODE: "1" })).toBe("claude");
  });

  it("detects OpenCode from its server variable", () => {
    expect(detectAgent({ OPENCODE_SERVER: "http://127.0.0.1:4096" })).toBe("opencode");
  });

  it("returns null when it cannot tell, so the caller decides", () => {
    expect(detectAgent({})).toBeNull();
  });

  it("tells the operator how to name a target for each agent", () => {
    expect(new ClaudeCodeAdapter().targetHint).toMatch(/session name/i);
    expect(new OpenCodeAdapter().targetHint).toMatch(/ses_/);
  });
});

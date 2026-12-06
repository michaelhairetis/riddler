/**
 * `setup-agent` writes into the operator's own config directory, so the tests that matter most
 * are the ones proving it does not destroy what is already there.
 *
 * Note that `agentDir()` resolves `../agent` from this module — which lands on
 * `packages/cli/agent` from `src/` and from `dist/` alike, since they are siblings. So these
 * tests exercise the same path resolution the shipped binary uses.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeAgents, setupAgents, type Runner } from "./setup-agent.js";

describe("setup-agent", () => {
  let home: string;
  let xdg: string;
  const originalXdg = process.env["XDG_CONFIG_HOME"];

  /**
   * 🔴 Every call in this file injects a runner and `hasClaudeCli`, including the ones that care
   * about nothing but the skill file. `claude` IS on PATH on a developer's machine, so a test
   * that let the real runner through would register an MCP server in whoever ran the suite.
   */
  let calls: { command: string; args: readonly string[] }[];
  let spy: Runner;
  let answer: { ok: boolean; output: string };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "riddler-home-"));
    xdg = join(home, ".config");
    process.env["XDG_CONFIG_HOME"] = xdg;
    calls = [];
    answer = { ok: true, output: "" };
    spy = (command, args) => {
      calls.push({ command, args });
      return answer;
    };
  });

  afterEach(() => {
    if (originalXdg === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = originalXdg;
    rmSync(home, { recursive: true, force: true });
  });

  const ocConfig = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(xdg, "opencode", "opencode.json"), "utf8")) as Record<string, unknown>;

  it("installs the Claude Code skill", () => {
    const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

    const skill = join(home, ".claude", "skills", "riddler", "SKILL.md");
    expect(existsSync(skill)).toBe(true);
    // The skill must carry its frontmatter, or Claude Code will not register it at all.
    expect(readFileSync(skill, "utf8")).toMatch(/^---\nname: riddler/);
    expect(result.installed.some((l) => l.startsWith("Claude Code"))).toBe(true);
  });

  it("🔴 points the agent at the MCP tools before the shell", () => {
    // The skill and the MCP tools both describe riddler, and the skill wins attention because
    // it loads on intent. On 2026-10-28 a peer's session loaded the skill, drove the CLI, and
    // reasoned about bash shims while the tools sat unused — so the skill has to defer.
    setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });
    const skill = readFileSync(join(home, ".claude", "skills", "riddler", "SKILL.md"), "utf8");

    expect(skill).toContain("riddler_ask");
    expect(skill).toContain("riddler_inbox");
    expect(skill).toMatch(/if `riddler_\*` tools exist/i);
    // The shell path must be the fallback, named as such.
    expect(skill).toMatch(/only if those tools are absent/i);
  });

  it("🔴 forbids investigating riddler, which is what turned a test into an emergency", () => {
    setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });
    const skill = readFileSync(join(home, ".claude", "skills", "riddler", "SKILL.md"), "utf8");

    expect(skill).toMatch(/never investigate riddler/i);
    expect(skill).toMatch(/git object/i);
    // And it must stop the agent reporting the operator's own trust setting as a finding.
    // Loose on the emphasis markers: the sentence is bolded in the source.
    expect(skill).toMatch(/a warning and not a finding/i);
    // No tool takes a path or a room id, and the agent must never ask for one.
    expect(skill).toMatch(/never ask the operator for either/i);
  });

  it("🔴 tells the agent there is NO setup step, and never to ask the operator for one", () => {
    // A version of this skill told the agent to bind the session before riddler would accept
    // anything. That is not shippable: two operators would have had to agree a session name
    // over text message before either could send a request, and a restart invalidated it.
    // riddler derives the target from its own environment, so nothing is required of anyone.
    setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });
    const skill = readFileSync(join(home, ".claude", "skills", "riddler", "SKILL.md"), "utf8");

    expect(skill).toMatch(/no setup step/i);
    // \s+ between every word: the skill is hard-wrapped, so a literal space fails wherever a
    // newline happens to land. This has now bitten three assertions in this suite.
    expect(skill).toMatch(/do\s+not\s+ask\s+the\s+operator\s+to\s+bind,\s+configure\s+or\s+coordinate/i);
    // The old instruction must not creep back in.
    expect(skill).not.toMatch(/riddler_bind_session/);
    expect(skill).not.toMatch(/before anything else/i);
  });

  describe("the MCP server, which is the half that was missing", () => {
    /**
     * 🔴 The defect this suite exists for. On 2026-11-18 a work laptop ran `npm i -g riddler-peer`
     * and `riddler setup-agent`, and `/mcp` listed four servers with riddler nowhere among them.
     * The skill had been installed and it opens by telling the agent that the `riddler_*` tools
     * are the only correct way to drive riddler — tools nothing had registered.
     */
    it("registers riddler-mcp with Claude Code at user scope", () => {
      const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls).toHaveLength(1);
      expect(calls[0]!.command).toBe("claude");
      // Assert the shape, not the path: the resolved command differs per machine.
      expect(calls[0]!.args.slice(0, 5)).toEqual(["mcp", "add", "--scope", "user", "riddler"]);
      // 🔴 User scope, not project scope. Without the flag it lands in a per-directory `projects`
      // block and is invisible from every folder but the one setup-agent happened to run in.
      expect(calls[0]!.args).toContain("--scope");
      expect(result.installed.some((l) => l.includes("MCP server registered"))).toBe(true);
    });

    it("🔴 registers an absolute path, never the bare name", () => {
      setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      const command = calls[0]!.args[5]!;
      expect(command.startsWith("/")).toBe(true);
      expect(command).not.toBe("riddler-mcp");
    });

    it("does not register twice", () => {
      // `setup-agent` runs on every upgrade, and the operator may have pointed the entry at a
      // checkout of their own. Re-registering would overwrite that silently.
      writeFileSync(
        join(home, ".claude.json"),
        JSON.stringify({ mcpServers: { riddler: { command: "/somewhere/else/riddler-mcp" } } }),
        "utf8",
      );

      const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls).toHaveLength(0);
      expect(result.installed.some((l) => l.includes("already registered"))).toBe(true);
    });

    it("registers when the operator has other servers but not riddler", () => {
      writeFileSync(
        join(home, ".claude.json"),
        JSON.stringify({ mcpServers: { gmail: { command: "npx" } }, projects: { "/x": {} } }),
        "utf8",
      );

      setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls).toHaveLength(1);
    });

    it("never rewrites ~/.claude.json itself", () => {
      // That file holds the operator's entire session history next to `mcpServers`. We read it
      // to stay idempotent and let `claude mcp add` do every write.
      const path = join(home, ".claude.json");
      const original = JSON.stringify({ mcpServers: { gmail: { command: "npx" } }, history: [1, 2, 3] });
      writeFileSync(path, original, "utf8");

      setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(readFileSync(path, "utf8")).toBe(original);
    });

    it("tries to register when ~/.claude.json is unreadable rather than giving up", () => {
      writeFileSync(join(home, ".claude.json"), "{ not json", "utf8");

      setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls).toHaveLength(1);
    });

    it("prints the command to run by hand when `claude` is not on PATH", () => {
      const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

      expect(calls).toHaveLength(0);
      const line = result.skipped.find((l) => l.startsWith("Claude Code MCP"));
      expect(line).toBeDefined();
      expect(line).toContain("claude mcp add --scope user riddler");
    });

    it("reports a failed registration instead of claiming success", () => {
      answer = { ok: false, output: "Error: whatever\nmore noise" };

      const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(result.installed.some((l) => l.includes("MCP server"))).toBe(false);
      const line = result.skipped.find((l) => l.startsWith("Claude Code MCP"));
      expect(line).toContain("Error: whatever");
      // And it still hands over the command, so the operator is not stuck.
      expect(line).toContain("claude mcp add --scope user riddler");
    });

    it("installs the skill even when the MCP registration cannot happen", () => {
      // The two are independent. A machine with no `claude` CLI still gets guidance.
      const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

      expect(existsSync(join(home, ".claude", "skills", "riddler", "SKILL.md"))).toBe(true);
      expect(result.installed.length).toBeGreaterThan(0);
    });
  });

  it("leaves OpenCode alone when it is not installed", () => {
    const result = setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

    expect(existsSync(join(xdg, "opencode"))).toBe(false);
    expect(result.skipped).toContain("OpenCode: not installed");
  });

  it("registers instructions when OpenCode has no config yet", () => {
    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    const doc = join(xdg, "opencode", "RIDDLER.md");
    expect(existsSync(doc)).toBe(true);
    expect(ocConfig()["instructions"]).toEqual([doc]);
  });

  it("preserves the operator's existing OpenCode config", () => {
    // 🔴 The regression that matters: this file usually holds the operator's providers, models
    // and plugins. Registering guidance must append, never replace.
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    writeFileSync(
      join(xdg, "opencode", "opencode.json"),
      JSON.stringify({
        model: "ollama/qwen3-coder",
        provider: { ollama: { npm: "@ai-sdk/openai-compatible" } },
        plugin: ["something"],
        instructions: ["/home/you/notes.md"],
      }),
      "utf8",
    );

    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    const cfg = ocConfig();
    expect(cfg["model"]).toBe("ollama/qwen3-coder");
    expect(cfg["provider"]).toEqual({ ollama: { npm: "@ai-sdk/openai-compatible" } });
    expect(cfg["plugin"]).toEqual(["something"]);
    expect(cfg["instructions"]).toEqual([
      "/home/you/notes.md",
      join(xdg, "opencode", "RIDDLER.md"),
    ]);
  });

  it("is idempotent — re-running adds no duplicate", () => {
    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });
    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });
    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    expect(ocConfig()["instructions"]).toEqual([join(xdg, "opencode", "RIDDLER.md")]);
  });

  it("refuses to clobber an unparseable OpenCode config", () => {
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const path = join(xdg, "opencode", "opencode.json");
    writeFileSync(path, "{ this is not json", "utf8");

    const result = setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    expect(readFileSync(path, "utf8")).toBe("{ this is not json");
    expect(result.skipped.some((l) => l.includes("not valid JSON"))).toBe(true);
  });

  it("treats a JSON array config as unparseable rather than writing into it", () => {
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const path = join(xdg, "opencode", "opencode.json");
    writeFileSync(path, "[1,2,3]", "utf8");

    const result = setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    expect(readFileSync(path, "utf8")).toBe("[1,2,3]");
    expect(result.skipped.some((l) => l.includes("not valid JSON"))).toBe(true);
  });

  it("discards non-string entries rather than propagating a malformed instructions list", () => {
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    writeFileSync(
      join(xdg, "opencode", "opencode.json"),
      JSON.stringify({ instructions: ["/real.md", 42, null] }),
      "utf8",
    );

    setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

    expect(ocConfig()["instructions"]).toEqual([
      "/real.md",
      join(xdg, "opencode", "RIDDLER.md"),
    ]);
  });

  /**
   * 🔴 `--remove` has to undo BOTH halves, for the same reason the install writes both.
   *
   * The failure it exists to prevent: an agent asked to "uninstall riddler" runs
   * `npm uninstall -g riddler-peer`, which takes the program and leaves the MCP entry pointing
   * at a binary that is gone and the skill still instructing every session to call tools that
   * no longer exist. That is the 0.1.11 defect with the halves swapped.
   */
  describe("--remove, the exact mirror of the install", () => {
    it("takes out both halves that setup-agent put in", () => {
      setupAgents({ home, hasOpenCode: true, hasClaudeCli: true, run: spy });
      // `claude mcp add` is a spy, so make the file say what a real add would have made it say.
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { riddler: {} } }), "utf8");
      calls = [];

      const result = removeAgents({ home, hasOpenCode: true, hasClaudeCli: true, run: spy });

      expect(existsSync(join(home, ".claude", "skills", "riddler", "SKILL.md"))).toBe(false);
      expect(calls).toEqual([{ command: "claude", args: ["mcp", "remove", "riddler"] }]);
      expect(existsSync(join(xdg, "opencode", "RIDDLER.md"))).toBe(false);
      expect(ocConfig()["instructions"]).toEqual([]);
      expect(result.installed).toHaveLength(4);
    });

    it("🔴 passes no --scope, so it finds an entry added without one", () => {
      // `claude mcp remove` takes it from whichever scope holds it. A machine where riddler was
      // once registered by hand has it in a per-directory `projects` block, and naming a scope
      // would walk straight past it.
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { riddler: {} } }), "utf8");

      removeAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls[0]!.args).not.toContain("--scope");
    });

    it("is idempotent — removing twice is quiet, not an error", () => {
      setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });
      removeAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });
      calls = [];

      const result = removeAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

      expect(result.installed).toHaveLength(0);
      expect(result.skipped.some((l) => l.includes("no skill installed"))).toBe(true);
      expect(calls).toHaveLength(0);
    });

    it("never calls `claude mcp remove` for an entry that is not there", () => {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gmail: {} } }), "utf8");

      const result = removeAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(calls).toHaveLength(0);
      expect(result.skipped.some((l) => l.includes("was not registered"))).toBe(true);
    });

    it("never rewrites ~/.claude.json itself", () => {
      const path = join(home, ".claude.json");
      const original = JSON.stringify({ mcpServers: { riddler: {}, gmail: {} }, history: [1, 2, 3] });
      writeFileSync(path, original, "utf8");

      removeAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(readFileSync(path, "utf8")).toBe(original);
    });

    it("prints the command to run by hand when `claude` is not on PATH", () => {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { riddler: {} } }), "utf8");

      const result = removeAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

      expect(result.skipped.some((l) => l.includes("claude mcp remove riddler"))).toBe(true);
    });

    it("reports a failed removal instead of claiming success", () => {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { riddler: {} } }), "utf8");
      answer = { ok: false, output: "Error: no such server\nnoise" };

      const result = removeAgents({ home, hasOpenCode: false, hasClaudeCli: true, run: spy });

      expect(result.installed.some((l) => l.includes("unregistered"))).toBe(false);
      expect(result.skipped.find((l) => l.startsWith("Claude Code MCP"))).toContain("Error: no such server");
    });

    it("🔴 leaves the rest of the operator's OpenCode config exactly as it was", () => {
      mkdirSync(join(xdg, "opencode"), { recursive: true });
      writeFileSync(
        join(xdg, "opencode", "opencode.json"),
        JSON.stringify({ model: "ollama/qwen3-coder", instructions: ["/home/you/notes.md"] }),
        "utf8",
      );
      setupAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

      removeAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

      const cfg = ocConfig();
      expect(cfg["model"]).toBe("ollama/qwen3-coder");
      expect(cfg["instructions"]).toEqual(["/home/you/notes.md"]);
    });

    it("refuses to clobber an unparseable OpenCode config", () => {
      mkdirSync(join(xdg, "opencode"), { recursive: true });
      const path = join(xdg, "opencode", "opencode.json");
      writeFileSync(path, "{ this is not json", "utf8");

      const result = removeAgents({ home, hasOpenCode: true, hasClaudeCli: false, run: spy });

      expect(readFileSync(path, "utf8")).toBe("{ this is not json");
      expect(result.skipped.some((l) => l.includes("not valid JSON"))).toBe(true);
    });

    it("🔴 leaves anything else in the skills directory alone", () => {
      // Only ever the one file riddler wrote. A recursive delete would take a sibling with it.
      setupAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });
      const theirs = join(home, ".claude", "skills", "riddler", "NOTES.md");
      writeFileSync(theirs, "mine", "utf8");

      removeAgents({ home, hasOpenCode: false, hasClaudeCli: false, run: spy });

      expect(existsSync(join(home, ".claude", "skills", "riddler", "SKILL.md"))).toBe(false);
      expect(readFileSync(theirs, "utf8")).toBe("mine");
    });
  });
});

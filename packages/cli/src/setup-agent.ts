/**
 * `riddler setup-agent` — teaches the local coding agent to drive riddler.
 *
 * 🔴 This is the half of installation that npm cannot do, and the reason `npm i -g` alone is
 * not enough. Without it riddler is a CLI nobody knows how to invoke; the operator is back to
 * typing commands, which is the exact thing this project exists to avoid.
 *
 * It is deliberately a CLI command rather than an npm `postinstall` hook: postinstall is
 * skipped by `--ignore-scripts`, disabled outright in many corporate npm configs, and silently
 * swallowed when it fails. An explicit command can report what it did and be re-run.
 *
 * Idempotent. Safe to run on every upgrade, which is how the installer uses it.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface SetupResult {
  installed: string[];
  skipped: string[];
}

/** Injected so the tests can prove what gets run without a `claude` binary present. */
export interface Runner {
  (command: string, args: readonly string[]): { ok: boolean; output: string };
}

function realRunner(command: string, args: readonly string[]): { ok: boolean; output: string } {
  const r = spawnSync(command, [...args], { encoding: "utf8", timeout: 30_000 });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { ok: r.status === 0, output };
}

/** First match for `name` on PATH, or null. The same scan `detectOpenCode` does, generalised. */
function onPath(name: string): string | null {
  const dirs = (process.env["PATH"] ?? "").split(":").filter((d) => d.length > 0);
  for (const d of dirs) {
    const candidate = join(d, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Where the shipped guidance lives.
 *
 * Resolved from this module rather than cwd, because the operator runs `riddler setup-agent`
 * from whatever directory they happen to be in. `dist/cli.js` → `../agent/`.
 */
function agentDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "agent");
}

/** Claude Code reads skills from disk at session start; no restart hook needed beyond that. */
function installClaudeSkill(home: string, from: string, result: SetupResult): void {
  const source = join(from, "SKILL.md");
  if (!existsSync(source)) {
    result.skipped.push("Claude Code: SKILL.md missing from the package");
    return;
  }
  const target = join(home, ".claude", "skills", "riddler");
  mkdirSync(target, { recursive: true });
  copyFileSync(source, join(target, "SKILL.md"));
  result.installed.push(`Claude Code: skill at ${join(target, "SKILL.md")}`);
}

/**
 * Register `riddler-mcp` with Claude Code, at user scope.
 *
 * 🔴 This is the OTHER half npm cannot do, and leaving it out made `npm i -g` + `setup-agent`
 * a lie. The skill tells the agent that `riddler_*` tools are the only correct way to drive
 * riddler — and then nothing puts those tools in front of it, so every session fell through to
 * the shell fallback and drove a CLI the skill had just told it not to touch. Found on a work
 * laptop on 2026-11-18, where `/mcp` listed four servers and none of them was riddler: the
 * machine had been registered by hand on the dev box a month earlier and nobody noticed that
 * the hand was the install step.
 *
 * Claude Code's own CLI does the writing. `~/.claude.json` holds the operator's entire session
 * history alongside `mcpServers`, and rewriting that file ourselves to add six lines is a
 * sharp edge for no gain — but READING it is free, and it is how we stay idempotent without
 * paying for `claude mcp get`, which health-checks by spawning the server.
 */
function installClaudeMcp(home: string, result: SetupResult, run: Runner, hasClaudeCli: boolean): void {
  // Already registered? Say so and leave it alone. The operator may have pointed the entry at
  // a checkout of their own, and `setup-agent` runs on every upgrade.
  const claudeJson = join(home, ".claude.json");
  if (existsSync(claudeJson)) {
    try {
      const parsed = JSON.parse(readFileSync(claudeJson, "utf8")) as { mcpServers?: Record<string, unknown> };
      if (parsed.mcpServers?.["riddler"] !== undefined) {
        result.installed.push("Claude Code: MCP server 'riddler' already registered");
        return;
      }
    } catch {
      // Unreadable or not JSON. Fall through and let `claude mcp add` be the judge of that —
      // it owns the file, we do not.
    }
  }

  if (!hasClaudeCli) {
    result.skipped.push(
      "Claude Code MCP: `claude` is not on PATH — register it by hand: claude mcp add --scope user riddler riddler-mcp",
    );
    return;
  }

  // 🔴 Register an ABSOLUTE path, not the bare name. Claude Code spawns the server with its own
  // environment, and an npm prefix that is on the operator's interactive PATH is not always on
  // the one a GUI-launched session inherits. The bin is a shebang script, so an absolute path
  // still runs whatever `node` is current rather than freezing the one that ran setup-agent.
  const bin = onPath("riddler-mcp");
  const spawned =
    bin !== null
      ? { command: bin, args: [] as string[] }
      : // No bin on PATH at all (a prefix nobody exported). Run the module directly: the entry
        // guard in `mcp.ts` compares REAL paths, so this is the same program under another name.
        { command: process.execPath, args: [join(dirname(fileURLToPath(import.meta.url)), "mcp.js")] };

  const added = run("claude", ["mcp", "add", "--scope", "user", "riddler", spawned.command, ...spawned.args]);
  if (!added.ok) {
    result.skipped.push(
      `Claude Code MCP: \`claude mcp add\` failed — ${added.output.split("\n")[0] ?? "no output"}. ` +
        `Register it by hand: claude mcp add --scope user riddler ${spawned.command}`,
    );
    return;
  }
  result.installed.push(`Claude Code: MCP server registered — ${spawned.command}`);
}

/**
 * OpenCode has no skill concept. Its equivalent is `instructions` — ambient markdown loaded
 * into every session.
 *
 * 🔴 The config file is the operator's, and usually holds their providers, models and plugins.
 * It is read, appended to and rewritten — never replaced. A parse failure must not clobber it,
 * so an unreadable config is reported rather than overwritten.
 */
function installOpenCode(home: string, from: string, result: SetupResult): void {
  const source = join(from, "RIDDLER-OPENCODE.md");
  if (!existsSync(source)) {
    result.skipped.push("OpenCode: RIDDLER-OPENCODE.md missing from the package");
    return;
  }

  const dir = process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  const ocDir = join(dir, "opencode");
  const docPath = join(ocDir, "RIDDLER.md");
  const configPath = join(ocDir, "opencode.json");

  mkdirSync(ocDir, { recursive: true });
  copyFileSync(source, docPath);

  let config: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      config = parsed as Record<string, unknown>;
    } catch {
      result.skipped.push(
        `OpenCode: ${configPath} is not valid JSON — left untouched. Add "${docPath}" to its "instructions" array by hand.`,
      );
      return;
    }
  }

  const current = config["instructions"];
  const list = Array.isArray(current) ? current.filter((x): x is string => typeof x === "string") : [];
  if (!list.includes(docPath)) list.push(docPath);
  config["instructions"] = list;

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  result.installed.push(`OpenCode: instructions registered in ${configPath}`);
}

/**
 * Installs guidance for every agent found.
 *
 * The Claude Code skill is written unconditionally — `~/.claude` may not exist yet if riddler
 * is installed before the first session, and a skill sitting there costs nothing. OpenCode is
 * only touched when its binary is present, since writing a config for an absent tool is noise.
 */
export function setupAgents(
  opts: { home?: string; hasOpenCode?: boolean; hasClaudeCli?: boolean; run?: Runner } = {},
): SetupResult {
  const home = opts.home ?? homedir();
  const from = agentDir();
  const result: SetupResult = { installed: [], skipped: [] };

  installClaudeSkill(home, from, result);
  // 🔴 Guidance and tools are two separate installs and both are required. A session with the
  // skill but no tools reads an instruction to call tools that do not exist.
  installClaudeMcp(home, result, opts.run ?? realRunner, opts.hasClaudeCli ?? onPath("claude") !== null);

  const hasOpenCode = opts.hasOpenCode ?? detectOpenCode();
  if (hasOpenCode) installOpenCode(home, from, result);
  else result.skipped.push("OpenCode: not installed");

  return result;
}

function detectOpenCode(): boolean {
  return onPath("opencode") !== null;
}

// ─── removal ─────────────────────────────────────────────────────────────────────────────

/**
 * `riddler setup-agent --remove` — the exact mirror of the install.
 *
 * 🔴 It exists because the obvious uninstall is WRONG and leaves the machine broken. Asked to
 * "uninstall riddler" with nothing to go on, an agent reaches for `npm uninstall -g
 * riddler-peer`, which removes the program and neither of the two things `setup-agent` wrote:
 *
 *   - `~/.claude.json` keeps pointing `mcpServers.riddler` at a binary that is now gone, so
 *     every later session tries to spawn it and reports a failed MCP server.
 *   - `~/.claude/skills/riddler/SKILL.md` keeps loading, and its first instruction is that the
 *     `riddler_*` tools are the only correct way to drive riddler. Those tools no longer
 *     exist. That is the 0.1.11 bug inverted: guidance with nothing behind it.
 *
 * 🔴 ORDER MATTERS AND THE GUIDANCE SAYS SO. This runs from the installed package, so once npm
 * has removed it there is nothing left to run. `--remove` first, `npm uninstall -g` second.
 *
 * 🔴 It does NOT touch riddler's state directory. The device key, the peer names and the
 * channels live there, and an operator clearing out an MCP registration to install it again
 * has not asked to lose their identity to every peer they have. The caller prints the path.
 *
 * Idempotent, like the install: removing what is not there is a quiet skip, never an error.
 */
export function removeAgents(
  opts: { home?: string; hasOpenCode?: boolean; hasClaudeCli?: boolean; run?: Runner } = {},
): SetupResult {
  const home = opts.home ?? homedir();
  const result: SetupResult = { installed: [], skipped: [] };

  removeClaudeSkill(home, result);
  removeClaudeMcp(home, result, opts.run ?? realRunner, opts.hasClaudeCli ?? onPath("claude") !== null);

  const hasOpenCode = opts.hasOpenCode ?? detectOpenCode();
  if (hasOpenCode) removeOpenCode(home, result);
  else result.skipped.push("OpenCode: not installed");

  return result;
}

function removeClaudeSkill(home: string, result: SetupResult): void {
  const dir = join(home, ".claude", "skills", "riddler");
  if (!existsSync(dir)) {
    result.skipped.push("Claude Code: no skill installed");
    return;
  }
  // Only ever the one file we wrote, and only ever this directory. `recursive` would happily
  // take a tree somebody else put here.
  const file = join(dir, "SKILL.md");
  if (existsSync(file)) rmSync(file);
  try {
    rmdirSync(dir);
  } catch {
    // Something else of the operator's is in there. Leaving the directory is harmless — the
    // skill is gone, which is what was asked.
  }
  result.installed.push(`Claude Code: skill removed from ${dir}`);
}

/**
 * Claude Code's own CLI does the unregistering, for the same reason it does the registering:
 * `~/.claude.json` is the operator's file and holds their entire session history next to
 * `mcpServers`. We read it to know whether there is anything to do; we never write it.
 *
 * No `--scope`: `claude mcp remove` takes the entry from whichever scope holds it, and a
 * machine where it was once added without `--scope user` has it in a per-directory block.
 */
function removeClaudeMcp(home: string, result: SetupResult, run: Runner, hasClaudeCli: boolean): void {
  const claudeJson = join(home, ".claude.json");
  let registered = false;
  if (existsSync(claudeJson)) {
    try {
      const parsed = JSON.parse(readFileSync(claudeJson, "utf8")) as { mcpServers?: Record<string, unknown> };
      registered = parsed.mcpServers?.["riddler"] !== undefined;
    } catch {
      // Unreadable. Ask `claude` to remove it anyway and let it be the judge.
      registered = true;
    }
  }

  if (!registered) {
    result.skipped.push("Claude Code: MCP server 'riddler' was not registered");
    return;
  }

  if (!hasClaudeCli) {
    result.skipped.push(
      "Claude Code MCP: `claude` is not on PATH — remove it by hand: claude mcp remove riddler",
    );
    return;
  }

  const removed = run("claude", ["mcp", "remove", "riddler"]);
  if (!removed.ok) {
    result.skipped.push(
      `Claude Code MCP: \`claude mcp remove\` failed — ${removed.output.split("\n")[0] ?? "no output"}. ` +
        "Remove it by hand: claude mcp remove riddler",
    );
    return;
  }
  result.installed.push("Claude Code: MCP server 'riddler' unregistered");
}

/**
 * The config file is the operator's and usually holds their providers and models, so this
 * takes riddler's one entry out of `instructions` and rewrites the rest untouched — it never
 * deletes the file. An unreadable config is reported, not overwritten.
 */
function removeOpenCode(home: string, result: SetupResult): void {
  const dir = process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  const ocDir = join(dir, "opencode");
  const docPath = join(ocDir, "RIDDLER.md");
  const configPath = join(ocDir, "opencode.json");
  let did = false;

  if (existsSync(docPath)) {
    rmSync(docPath);
    result.installed.push(`OpenCode: guidance removed from ${docPath}`);
    did = true;
  }

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    let config: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      config = parsed as Record<string, unknown>;
    } catch {
      result.skipped.push(
        `OpenCode: ${configPath} is not valid JSON — left untouched. Take "${docPath}" out of its "instructions" array by hand.`,
      );
      return;
    }

    const current = config["instructions"];
    if (Array.isArray(current)) {
      const kept = current.filter((x) => x !== docPath);
      if (kept.length !== current.length) {
        config["instructions"] = kept;
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
        result.installed.push(`OpenCode: instructions entry removed from ${configPath}`);
        did = true;
      }
    }
  }

  if (!did) result.skipped.push("OpenCode: nothing of riddler's was installed");
}

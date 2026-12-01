#!/usr/bin/env node
/**
 * Builds the publishable riddler-peer package.
 *
 * 🔴 WHY A BUNDLE. The six @riddler/* workspace packages are internal structure, not product.
 * Publishing them separately would mean seven npm packages to version in lockstep, seven
 * publishes per bug fix, and six public API surfaces nobody should depend on. esbuild inlines
 * them into the two entry points instead, so there is ONE package and ONE version number.
 *
 * 🔴 WHY EVERY THIRD-PARTY DEPENDENCY STAYS EXTERNAL. `node-datachannel` is a compiled addon.
 * npm picks its prebuilt binary from the installing machine's platform, arch and Node ABI —
 * bundling would freeze whatever this Linux box happens to have and break every other target.
 * The rest are external for consistency and so npm can dedupe them; they are listed in the
 * package's `dependencies`, which is what npm installs alongside the bundle.
 *
 * 🔴 NO SHEBANG BANNER. cli.ts and mcp.ts already start with one. Node strips a shebang only
 * on line 1, so adding a banner produces two and the program dies with `SyntaxError: Invalid
 * or unexpected token` before a single line runs.
 *
 * 🔴 OUTPUT GOES TO bundle/, NOT dist/. `tsc --build` owns dist/ and tracks it incrementally
 * through .tsbuildinfo. Pointing esbuild at the same directory looks tidy and breaks the repo:
 * this script wipes the directory, tsc then re-emits only the files it believes changed, and
 * every other module silently stays deleted. The symptom is 14 smoke tests failing inside
 * `node:internal/modules/esm/resolve` with nothing obviously wrong in the source. Two tools,
 * two directories. `bundle/../agent` resolves the same as `dist/../agent` did, so setup-agent
 * is unaffected.
 *
 *   node packages/cli/build.mjs          # bundle into bundle/
 *   node packages/cli/build.mjs --check  # bundle, then verify the result actually starts
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const DIST = join(HERE, "bundle");
const ESBUILD = join(REPO, "node_modules", ".bin", "esbuild");

const manifest = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));

/**
 * Externals come from the manifest rather than a second hand-maintained list. A dependency
 * added to package.json but forgotten here would be silently inlined, and the failure would
 * only show up as a native module not loading on somebody else's machine.
 */
const EXTERNAL = Object.keys(manifest.dependencies ?? {});
if (EXTERNAL.length === 0) throw new Error("no dependencies in package.json — nothing to externalise");
for (const name of EXTERNAL) {
  if (name.startsWith("@riddler/")) {
    throw new Error(`${name} is a workspace package and must not be a published dependency`);
  }
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const entry of ["cli", "mcp"]) {
  execFileSync(
    ESBUILD,
    [
      join(HERE, "src", `${entry}.ts`),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      ...EXTERNAL.map((name) => `--external:${name}`),
      `--outfile=${join(DIST, `${entry}.js`)}`,
    ],
    { stdio: "inherit" },
  );
  chmodSync(join(DIST, `${entry}.js`), 0o755);
}

// The bundle resolves `agent/` as bundle/../agent, so it only works if both land in the
// package. `files` in package.json ships them; this asserts the layout the code assumes.
const agent = join(HERE, "agent");
execFileSync("test", ["-d", agent]);

if (process.argv.includes("--check")) {
  // A bundle that builds is not a bundle that runs: a missing external or a bad shebang only
  // shows up on execution. --help touches the whole command table without needing an account.
  const out = execFileSync(process.execPath, [join(DIST, "cli.js"), "--help"], { encoding: "utf8" });
  if (!out.includes("riddler")) throw new Error("cli.js ran but printed nothing recognisable");
  process.stdout.write(`\n  checked: cli.js starts and prints help\n`);
  await checkMcpThroughSymlink();
}

/**
 * 🔴 Handshakes with mcp.js THROUGH A SYMLINK, because that is how npm installs it and it is
 * the only way this failure appears.
 *
 * The entry-point guard in mcp.ts compares `process.argv[1]` against its own path. npm's bin
 * is a symlink, so argv[1] is `riddler-mcp`, not `mcp.js`. A guard that pattern-matches the
 * filename therefore never fires: `main()` is skipped, nothing is printed, and the process
 * exits 0. An agent registers the server successfully and then gets no answer to anything.
 * Running the file by its real path hides this completely, which is how it reached an install.
 */
async function checkMcpThroughSymlink() {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");

  const dir = mkdtempSync(join(tmpdir(), "riddler-mcp-check-"));
  const link = join(dir, "riddler-mcp");
  symlinkSync(join(DIST, "mcp.js"), link);

  const tools = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [link], { stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("mcp.js did not answer initialize within 15s when run through a symlink"));
    }, 15_000);
    let buffer = "";

    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (const line of buffer.split("\n")) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        }
        if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(message.result.tools.map((t) => t.name));
        }
      }
    });
    // Exiting 0 with no output IS the bug, so say so rather than hanging until the timeout.
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (buffer === "") {
        reject(new Error(`mcp.js exited (${code}) without a single byte of output when run through a symlink — the entry-point guard did not fire`));
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "build-check", version: "1" } },
      })}\n`,
    );
  });

  if (!Array.isArray(tools) || tools.length === 0) throw new Error("mcp.js answered but exposed no tools");
  process.stdout.write(`  checked: mcp.js answers through a symlink (${tools.length} tools)\n`);
}

process.stdout.write(`\n  built ${DIST}\n  external: ${EXTERNAL.join(", ")}\n`);

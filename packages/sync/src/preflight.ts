/**
 * What is about to leave this machine.
 *
 * ARCHITECTURE-DIAGRAMS.md §5.4: "mirror the whole folder" is the right instinct and a
 * dangerous default. A canvas root one directory too high shares every other client's work;
 * a stock project folder contains .env, deploy tokens and private keys.
 *
 * Decision #5 (§5.9) is that the operator sees a HIGH-LEVEL summary, not a file-by-file
 * list — so this produces counts, sizes and top directories, plus one thing it never
 * summarises away: every path that looks like a credential.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { GitContext } from "./repo.js";
import type { Excludes } from "./ignore.js";

/**
 * Paths that must be surfaced individually, never folded into a count.
 *
 * This is a *review* aid, not a blocklist — the deny-list in `defaultExcludes()` is what
 * actually keeps them out. Both exist because a project's own .gitignore is frequently
 * incomplete, and a secret excluded by neither is the failure that ends a product.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pgpass$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(credentials|secrets?)(\.|$)/i,
  /(^|\/)service-account.*\.json$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)\.ssh\//i,
  /(^|\/)\.gnupg\//i,
];

export function looksLikeSecret(path: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(path));
}

/**
 * Written into the shadow repo's info/exclude at open time.
 *
 * `.git/` is the one genuinely mandatory entry: without it riddler would sync the
 * operator's git internals, which includes their remote tokens and their entire project
 * history — every secret ever committed and later "removed" (§5.10).
 */
export function defaultExcludes(): string[] {
  return [
    "# riddler-managed. Edit .riddlerignore in the canvas root instead.",
    ".git/",
    ".riddler/",
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".netrc",
    ".npmrc",
    ".pgpass",
    ".ssh/",
    ".aws/",
    ".gnupg/",
    "node_modules/",
    ".DS_Store",
  ];
}

export interface DirectorySummary {
  /** Top-level directory name, or "." for files at the root. */
  name: string;
  files: number;
  bytes: number;
}

export interface PreflightReport {
  root: string;
  files: number;
  bytes: number;
  /** Largest top-level directories first — the high-level view decision #5 asks for. */
  directories: DirectorySummary[];
  /** Surfaced individually. Non-empty means stop and look. */
  secrets: string[];
  /** True when nothing would be shared — usually means the wrong root. */
  empty: boolean;
}

/**
 * Enumerates what the shadow repo would include, honouring .gitignore and the excludes.
 *
 * Runs after `init` but before the first commit, so the operator can still abort.
 */
export async function preflight(ctx: GitContext, excludes: Excludes): Promise<PreflightReport> {
  // Everything in the work tree that is not excluded. Walked directly rather than asked of
  // git, so the answer depends only on riddler's own rules.
  const paths = (await walkTree(ctx.workTree, "", excludes)).sort();

  const byDir = new Map<string, DirectorySummary>();
  const secrets: string[] = [];
  let bytes = 0;

  for (const path of paths) {
    if (looksLikeSecret(path)) secrets.push(path);

    let size = 0;
    try {
      size = (await stat(join(ctx.workTree, path))).size;
    } catch {
      // Raced with a delete, or a broken symlink. Count the path, not the bytes.
    }
    bytes += size;

    const slash = path.indexOf("/");
    const name = slash === -1 ? "." : path.slice(0, slash);
    const entry = byDir.get(name) ?? { name, files: 0, bytes: 0 };
    entry.files += 1;
    entry.bytes += size;
    byDir.set(name, entry);
  }

  const directories = [...byDir.values()].sort((a, b) => b.bytes - a.bytes || b.files - a.files);

  return {
    root: ctx.workTree,
    files: paths.length,
    bytes,
    directories,
    secrets: secrets.sort(),
    empty: paths.length === 0,
  };
}

/** One screen of plain text for the in-prompt confirmation (decision #6). */
export function formatPreflight(report: PreflightReport, limit = 8): string {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  const lines = [
    `About to share: ${report.root}`,
    `  ${report.files} files, ${mb(report.bytes)}`,
  ];

  for (const dir of report.directories.slice(0, limit)) {
    lines.push(`    ${dir.name.padEnd(28)} ${String(dir.files).padStart(6)} files  ${mb(dir.bytes)}`);
  }
  const rest = report.directories.length - limit;
  if (rest > 0) lines.push(`    ...and ${rest} more`);

  if (report.secrets.length > 0) {
    lines.push("", `  !! ${report.secrets.length} path(s) look like credentials:`);
    for (const path of report.secrets) lines.push(`       ${path}`);
    lines.push("     Add them to .riddlerignore before continuing.");
  }
  if (report.empty) {
    lines.push("", "  !! Nothing would be shared. Is this the right folder?");
  }
  return lines.join("\n");
}

/**
 * Every non-excluded file under `root`, as repo-relative paths.
 *
 * Pruned at the directory level: an excluded directory is never descended into, which both
 * matches gitignore semantics and avoids walking into `.git` or `node_modules`.
 */
async function walkTree(root: string, prefix: string, excludes: Excludes): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const out: string[] = [];

  let entries;
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true });
  } catch {
    return out; // unreadable directory: count nothing rather than fail the whole preflight
  }

  for (const entry of entries) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (excludes.ignores(`${rel}/`) || excludes.ignores(rel)) continue;
      out.push(...(await walkTree(root, rel, excludes)));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (excludes.ignores(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

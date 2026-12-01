/**
 * The sentence the operator actually reads.
 *
 * This is the Milestone A gate made concrete, and it is relayed into a live session at a
 * cost of one real inference per delivery (ARCHITECTURE-DIAGRAMS.md §2.5.2) — so it names
 * what changed without becoming a wall of paths.
 */

import type { FileChange } from "@riddler/protocol";

const NAMED = 3;

function pathList(files: readonly FileChange[]): string {
  const names = files.map((f) => f.path);
  if (names.length <= NAMED) return names.join(", ");
  return `${names.slice(0, NAMED).join(", ")} and ${names.length - NAMED} more`;
}

export function summariseSync(from: string, files: readonly FileChange[]): string {
  if (files.length === 0) return `${from} synced, no file changes`;

  const counts = { add: 0, modify: 0, delete: 0 };
  for (const file of files) counts[file.status] += 1;

  const parts: string[] = [];
  if (counts.add > 0) parts.push(`${counts.add} added`);
  if (counts.modify > 0) parts.push(`${counts.modify} changed`);
  if (counts.delete > 0) parts.push(`${counts.delete} deleted`);

  const noun = files.length === 1 ? "file" : "files";
  return `${from} updated ${files.length} ${noun} (${parts.join(", ")}) — ${pathList(files)} — fast-forwarded cleanly`;
}

export function summariseConflict(
  from: string,
  reason: "diverged" | "unknown-base" | "apply-failed",
  paths: readonly string[],
): string {
  switch (reason) {
    case "diverged":
      return (
        `${from} and you both changed the same ${paths.length === 1 ? "file" : "files"} — ` +
        `${pathList(paths.map((p) => ({ path: p }) as FileChange))}. ` +
        `Nothing was overwritten; your copy is untouched and needs a decision.`
      );
    case "unknown-base":
      return `${from} sent an update built on a commit this machine has never seen; asking them to resend in full.`;
    case "apply-failed":
      return `${from}'s update could not be applied locally. Your copy is untouched.`;
  }
}

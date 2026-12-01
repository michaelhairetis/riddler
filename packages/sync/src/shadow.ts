/**
 * The shadow repo — riddler's sync engine.
 *
 * A second, independent git repository whose objects live OUTSIDE the operator's folder
 * (`~/.local/state/riddler/rooms/<id>/git`) while its work-tree IS that folder. See
 * BUILD-PLAN.md §1 for why: the operator's own repo stays untouched, `git status` and
 * `git log` look exactly as before, there is nothing to clean up when leaving a room, and
 * — the property that decides it — peers receive current file state rather than every
 * secret ever committed to the project's real history.
 *
 * Operators never run git against this. Conflicts surface as typed envelopes for the
 * receiving agent to resolve, never as "go run git mergetool".
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { FileChange } from "@riddler/protocol";

import * as repo from "./repo.js";
import type { GitContext } from "./repo.js";
import { Excludes } from "./ignore.js";
import { defaultExcludes, preflight, type PreflightReport } from "./preflight.js";

const BRANCH = "main";
const IGNORE_FILE = ".riddlerignore";

/** Peer ids become ref components, so they must not contain ref metacharacters. */
function refSafe(peerId: string): string {
  const safe = peerId.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "");
  if (safe.length === 0) throw new Error(`peer id yields no usable ref name: ${peerId}`);
  return safe;
}

export interface ShadowLocation {
  /** The operator's folder — the canvas root. */
  root: string;
  /** Riddler's out-of-tree git directory for this room. */
  gitDir: string;
}

/** What a peer needs in order to catch up to us. */
export interface Changes {
  base: string | null;
  head: string;
  files: FileChange[];
  /** base64 git bundle covering base..head (or the whole history when base is null). */
  bundle: string;
}

export type ApplyResult =
  | { status: "up-to-date"; head: string }
  | { status: "fast-forwarded"; head: string; from: string | null }
  | {
      status: "conflict";
      reason: "diverged" | "unknown-base" | "apply-failed";
      ours: string;
      theirs: string;
      base: string | null;
      paths: string[];
    };

export class Shadow {
  private constructor(
    private readonly ctx: GitContext,
    readonly root: string,
    readonly roomId: string,
    private excludes: Excludes,
  ) {}

  /**
   * Opens (creating if needed) the shadow repo for a room.
   *
   * Safe to call repeatedly — `init` on an existing repo is a no-op, and the exclude file
   * is rewritten each time so edits to .riddlerignore take effect without a reset.
   */
  static async open(location: ShadowLocation, roomId: string): Promise<Shadow> {
    const ctx: GitContext = { gitDir: location.gitDir, workTree: location.root };
    await mkdir(location.gitDir, { recursive: true });
    await repo.init(ctx, BRANCH);

    /**
     * 🔴 Rebuild any history that cannot reach the shared baseline.
     *
     * A canvas paired before the baseline existed has its own unrelated root, so it can never
     * share an ancestor with a peer and every file reports as conflicted forever. Repairing it
     * in place is not possible; starting again is, because THE SHADOW REPO IS DISPOSABLE. It
     * holds riddler's own bookkeeping, not the operator's work — the canvas files on disk are
     * untouched, and the next snapshot re-records them on top of the baseline.
     *
     * This self-heals existing rooms on the next open, so nobody has to re-pair a folder to
     * escape a conflict they did not cause.
     */
    const existing = await repo.head(ctx);
    if (existing !== null && (await repo.rootOf(ctx, existing)) !== repo.BASELINE_OID) {
      await rm(location.gitDir, { recursive: true, force: true });
      await mkdir(location.gitDir, { recursive: true });
      await repo.init(ctx, BRANCH);
    }

    // The shared baseline, identical on every machine, so two canvases that have never met
    // still have a common ancestor. No-op when this canvas already sits on it.
    await repo.emptyRoot(ctx, BRANCH);
    return new Shadow(ctx, location.root, roomId, await Shadow.loadExcludes(location.root));
  }

  /** Default excludes plus whatever the operator put in .riddlerignore. */
  private static async loadExcludes(root: string): Promise<Excludes> {
    const lines = defaultExcludes();
    try {
      const custom = await readFile(join(root, IGNORE_FILE), "utf8");
      lines.push(...custom.split(/\r?\n/));
    } catch {
      // No .riddlerignore. Entirely normal — the defaults stand alone.
    }
    return new Excludes(lines);
  }

  /** Current head, or null when nothing has been committed yet. */
  async head(): Promise<string | null> {
    return await repo.head(this.ctx);
  }

  async preflight(): Promise<PreflightReport> {
    this.excludes = await Shadow.loadExcludes(this.root);
    return preflight(this.ctx, this.excludes);
  }

  /**
   * Commits the current worktree state.
   *
   * Returns null when nothing changed — the caller uses that to stay silent rather than
   * emitting an empty sync, which matters because every relayed notification costs a real
   * inference (§2.5.2).
   */
  async snapshot(message = "riddler sync"): Promise<string | null> {
    this.excludes = await Shadow.loadExcludes(this.root);
    const changed = await repo.addAll(this.ctx, (p) => this.excludes.ignores(p));
    if (!changed) return null;
    return await repo.commit(this.ctx, message);
  }

  /**
   * Everything a peer at `base` needs to reach our head.
   *
   * `base` of null produces the whole shadow history, which is what a joining peer gets.
   * Returns null when the peer is already current.
   */
  async changesSince(base: string | null): Promise<Changes | null> {
    const head = await this.head();
    if (head === null) return null;
    if (base === head) return null;

    const files = base === null ? await this.filesAt(head) : await this.filesBetween(base, head);
    const bundle = await repo.packChanges(this.ctx, base, head);
    return { base, head, files, bundle };
  }

  /**
   * Applies a peer's changes. Fast-forwards or reports a conflict — never merges silently.
   *
   * The three failure modes are distinguished because they need different handling:
   * `unknown-base` means resend from scratch, `diverged` means a human or agent decides,
   * `apply-failed` means something is wrong locally.
   */
  async applyFrom(peerId: string, changes: Changes): Promise<ApplyResult> {
    const peerRef = `refs/remotes/${refSafe(peerId)}/${BRANCH}`;

    // 🔴 Prerequisite check, before anything is written. An incremental pack only contains
    // base..head, so a peer that never had `base` would otherwise adopt a partial history and
    // believe it was current. Git bundles enforce this; a bare packfile cannot.
    if (changes.base !== null && !(await repo.hasCommit(this.ctx, changes.base))) {
      return {
        status: "conflict",
        reason: "unknown-base",
        ours: (await this.head()) ?? "",
        theirs: changes.head,
        base: changes.base,
        paths: [],
      };
    }

    const took = await repo.unpackChanges(this.ctx, peerRef, changes.head, changes.bundle);
    if (!took) {
      // The pack did not contain their head: they packed against a base we do not have.
      return {
        status: "conflict",
        reason: "unknown-base",
        ours: (await this.head()) ?? "",
        theirs: changes.head,
        base: changes.base,
        paths: [],
      };
    }

    const ours = await this.head();

    // Unborn branch: adopt the peer's history wholesale. This is the join path.
    if (ours === null) {
      await repo.adopt(this.ctx, BRANCH, changes.head);
      return { status: "fast-forwarded", head: changes.head, from: null };
    }

    if (ours === changes.head) return { status: "up-to-date", head: ours };

    // They are behind us. Nothing to apply; our next sync brings them forward.
    if (await repo.isAncestor(this.ctx, changes.head, ours)) {
      return { status: "up-to-date", head: ours };
    }

    if (await repo.isAncestor(this.ctx, ours, changes.head)) {
      if (await repo.fastForward(this.ctx, BRANCH, changes.head)) {
        return { status: "fast-forwarded", head: changes.head, from: ours };
      }
      // Clean ancestry but the checkout failed — usually a dirty worktree.
      return {
        status: "conflict",
        reason: "apply-failed",
        ours,
        theirs: changes.head,
        base: changes.base,
        paths: await this.pathsBetween(ours, changes.head),
      };
    }

    // Genuine divergence: both sides committed from a common ancestor.
    const base = await repo.mergeBase(this.ctx, ours, changes.head);
    return {
      status: "conflict",
      reason: "diverged",
      ours,
      theirs: changes.head,
      base: base ?? changes.base,
      paths: await this.pathsBetween(ours, changes.head),
    };
  }

  // ─── internals ─────────────────────────────────────────────────────────────

  private async pathsBetween(a: string, b: string): Promise<string[]> {
    return await repo.changedPaths(this.ctx, a, b);
  }

  private async filesBetween(base: string, head: string): Promise<FileChange[]> {
    const out: FileChange[] = [];
    for (const d of await repo.deltas(this.ctx, base, head)) {
      out.push({ path: d.path, status: d.kind, bytes: d.bytes, sha: d.oid });
    }
    return out;
  }

  /** Every file at a commit, presented as additions — the shape a joining peer needs. */
  private async filesAt(head: string): Promise<FileChange[]> {
    const entries = await repo.entriesAt(this.ctx, head);
    return entries.map((e) => ({ path: e.path, status: "add" as const, bytes: e.bytes, sha: e.oid }));
  }
}

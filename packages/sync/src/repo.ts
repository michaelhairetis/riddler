/**
 * The git layer, in process.
 *
 * 🔴 Riddler used to shell out to the `git` binary. That made the machine's git part of the
 * product's contract, and it bit twice: `init -b` needed git 2.28 and failed on 2.23 with
 * `unknown switch 'b'` surfacing from inside a sync, and nothing checked for git at all until
 * it was already too late. A peer should never have to install or debug anything.
 *
 * isomorphic-git is a pure-JavaScript implementation that installs as an ordinary dependency
 * and ships inside the tarball. No binary, no version matrix, no PATH.
 *
 * ## Transfer format
 *
 * isomorphic-git has no `bundle`, and riddler does not need one. A bundle is git's format for
 * talking to *another git* — but riddler controls both ends, and the envelope already states
 * `base` and `head` explicitly. So changes travel as a plain packfile plus those two fields,
 * which `packObjects` produces and `indexPack` consumes. Emulating git's bundle framing would
 * have been reimplementing a wire format for no one's benefit.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import fs from "node:fs";

import git from "isomorphic-git";

export class GitError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitContext {
  /** Where riddler's objects and refs live — never inside the operator's folder. */
  gitDir: string;
  /** The operator's working folder. Riddler reads and writes files here, nothing else. */
  workTree: string;
}

/**
 * Commits are authored as riddler, never as the operator.
 *
 * The operator may have no git identity configured at all, and in any case these commits
 * belong to riddler's shadow history — they must never be mistaken for the human's work.
 */
export const AUTHOR = { name: "riddler", email: "riddler@localhost" } as const;

/** The shape isomorphic-git wants: a split gitdir/dir pair, which is the shadow-repo trick. */
function repo(ctx: GitContext) {
  return { fs, dir: ctx.workTree, gitdir: ctx.gitDir };
}

export async function init(ctx: GitContext, branch: string): Promise<void> {
  await mkdir(ctx.gitDir, { recursive: true });
  await git.init({ ...repo(ctx), defaultBranch: branch });
}

/** Message of the shared baseline commit. Part of its identity — do not reword casually. */
export const BASELINE_MESSAGE = "riddler: channel baseline";

/**
 * The SHA every canvas's baseline must have.
 *
 * Hardcoded so a canvas can be checked against it without first building one. `repo.test.ts`
 * asserts that `emptyRoot` still produces exactly this, so changing the author, the message or
 * the timestamp fails loudly here rather than silently splitting the network into machines
 * that can no longer find a common ancestor.
 */
export const BASELINE_OID = "20a62d501c5b0d95d2ab283407c413a7beaf764c";

/** The first commit reachable from `oid`, or null if there is no history. */
export async function rootOf(ctx: GitContext, oid: string): Promise<string | null> {
  try {
    const log = await git.log({ ...repo(ctx), ref: oid });
    return log.length === 0 ? null : (log[log.length - 1]?.oid ?? null);
  } catch {
    return null;
  }
}

/**
 * The shared starting point every canvas begins from.
 *
 * 🔴 THIS COMMIT IS BYTE-IDENTICAL ON EVERY MACHINE, AND THAT IS THE ENTIRE POINT.
 *
 * Empty tree, fixed author, fixed timestamp — so both ends compute the same SHA without
 * exchanging anything, and therefore share a common ancestor from the moment they pair.
 *
 * Without it, each side's first snapshot created its OWN root commit containing whatever
 * happened to be in its folder. Two unrelated histories have no merge base, so every file in
 * the union of both trees reported as "changed on both sides" — on 2026-10-29 that produced a
 * conflict naming five files on a machine that held three, two of which existed only on the
 * far side. Nothing could be synced and nothing could be resolved, because the conflict was an
 * artefact of the histories rather than a real disagreement about any file.
 *
 * Returns the existing HEAD untouched if there is one, so this is safe to call on every open.
 */
export async function emptyRoot(ctx: GitContext, branch: string): Promise<string> {
  const existing = await head(ctx);
  if (existing !== null) return existing;

  const tree = await git.writeTree({ ...repo(ctx), tree: [] });
  // Timestamp 0, offset 0: a wall-clock time would make the SHA differ per machine and
  // reintroduce exactly the divergence this exists to prevent.
  const stamp = { ...AUTHOR, timestamp: 0, timezoneOffset: 0 };
  return await git.commit({
    ...repo(ctx),
    tree,
    parent: [],
    message: BASELINE_MESSAGE,
    author: stamp,
    committer: stamp,
    ref: `refs/heads/${branch}`,
  });
}

/** Current head, or null on an unborn branch. */
export async function head(ctx: GitContext, ref = "HEAD"): Promise<string | null> {
  try {
    return await git.resolveRef({ ...repo(ctx), ref });
  } catch {
    return null;
  }
}

export async function writeRef(ctx: GitContext, ref: string, oid: string): Promise<void> {
  await git.writeRef({ ...repo(ctx), ref, value: oid, force: true });
}

/**
 * Stages every change in the work tree, honouring the exclude file.
 *
 * `statusMatrix` is the whole picture in one pass: for each path it reports HEAD, workdir and
 * stage. Deletions have to be staged with `remove`, which is the part a naive `add` loop
 * misses and why files deleted locally would otherwise never propagate.
 */
export async function workTreeFiles(
  root: string,
  ignored: (path: string) => boolean,
  prefix = "",
): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (ignored(`${rel}/`) || ignored(rel)) continue;
      out.push(...(await workTreeFiles(root, ignored, rel)));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (ignored(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

/**
 * Stages the whole work tree and reports whether the result differs from HEAD.
 *
 * 🔴 Every file is re-added rather than consulting `statusMatrix`. That function decides what
 * changed from cached stat metadata, and misses an edit that keeps a file the same size
 * within the same second — which is not an exotic case, it is "fix a typo and sync". The
 * symptom was a snapshot that silently committed nothing, so the peer never saw the edit.
 *
 * `add` re-hashes content, so correctness no longer depends on timestamp resolution. The
 * cost is hashing the canvas on each snapshot, which is the right trade for a sync tool.
 */
export async function addAll(ctx: GitContext, ignored: (path: string) => boolean): Promise<boolean> {
  const onDisk = await workTreeFiles(ctx.workTree, ignored);
  for (const filepath of onDisk) {
    await git.add({ ...repo(ctx), filepath });
  }

  // Anything still in the index but gone from disk is a deletion.
  const present = new Set(onDisk);
  for (const filepath of await git.listFiles({ ...repo(ctx) })) {
    if (!present.has(filepath)) await git.remove({ ...repo(ctx), filepath });
  }

  // Compare the index against HEAD rather than counting operations: re-adding an unchanged
  // file is still an operation, and an empty commit must never be reported as a sync.
  const current = await head(ctx);
  if (current === null) return (await git.listFiles({ ...repo(ctx) })).length > 0;

  let differs = false;
  await git.walk({
    ...repo(ctx),
    trees: [git.STAGE(), git.TREE({ ref: current })],
    map: async (path, entries) => {
      if (differs || path === ".") return;
      const staged = entries?.[0] ?? null;
      const committed = entries?.[1] ?? null;
      if (staged === null || committed === null) {
        differs = true;
        return;
      }
      if ((await staged.oid()) !== (await committed.oid())) differs = true;
    },
  });
  return differs;
}

export async function commit(ctx: GitContext, message: string): Promise<string> {
  return await git.commit({ ...repo(ctx), message, author: { ...AUTHOR }, committer: { ...AUTHOR } });
}

/** Every tracked path at a commit. */
export async function listAt(ctx: GitContext, oid: string): Promise<string[]> {
  return await git.listFiles({ ...repo(ctx), ref: oid });
}

export async function isAncestor(ctx: GitContext, ancestor: string, descendant: string): Promise<boolean> {
  try {
    return await git.isDescendent({ ...repo(ctx), oid: descendant, ancestor, depth: -1 });
  } catch {
    return false;
  }
}

export async function mergeBase(ctx: GitContext, a: string, b: string): Promise<string | null> {
  try {
    const bases = await git.findMergeBase({ ...repo(ctx), oids: [a, b] });
    return bases[0] ?? null;
  } catch {
    return null;
  }
}

/** Fast-forward only. Returns false rather than creating a merge commit. */
export async function fastForward(ctx: GitContext, branch: string, onto: string): Promise<boolean> {
  try {
    await git.merge({
      ...repo(ctx),
      ours: branch,
      theirs: onto,
      fastForwardOnly: true,
      author: { ...AUTHOR },
      committer: { ...AUTHOR },
    });
    await git.checkout({ ...repo(ctx), ref: branch, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Points `branch` at `oid` and materialises it in the work tree. The join path. */
export async function adopt(ctx: GitContext, branch: string, oid: string): Promise<void> {
  await git.writeRef({ ...repo(ctx), ref: `refs/heads/${branch}`, value: oid, force: true });
  await git.checkout({ ...repo(ctx), ref: branch, force: true });
}

// ─── file listings ───────────────────────────────────────────────────────────

export interface Entry {
  path: string;
  oid: string;
  bytes: number;
}

/**
 * Every blob at a commit, with size.
 *
 * `walk` is the replacement for `ls-tree -r --long`. Sizes come from reading each blob, which
 * is what git does internally too; there is no cheaper way to get them from a tree entry.
 */
export async function entriesAt(ctx: GitContext, oid: string): Promise<Entry[]> {
  const out: Entry[] = [];
  await git.walk({
    ...repo(ctx),
    trees: [git.TREE({ ref: oid })],
    map: async (path, entries) => {
      const entry = entries?.[0];
      if (path === "." || entry === null || entry === undefined) return;
      if ((await entry.type()) !== "blob") return;
      const blobOid = (await entry.oid()) ?? "";
      const content = await entry.content();
      out.push({ path, oid: blobOid, bytes: content?.length ?? 0 });
    },
  });
  return out;
}

export type ChangeKind = "add" | "modify" | "delete";

export interface Delta {
  path: string;
  kind: ChangeKind;
  oid: string | null;
  bytes: number;
}

/**
 * What changed between two commits.
 *
 * Replaces `diff --name-status`. isomorphic-git exposes no diff, so this walks both trees in
 * step and compares oids — which is precisely what git's own diff does for a tree pair.
 */
export async function deltas(ctx: GitContext, base: string, headOid: string): Promise<Delta[]> {
  const out: Delta[] = [];
  await git.walk({
    ...repo(ctx),
    trees: [git.TREE({ ref: base }), git.TREE({ ref: headOid })],
    map: async (path, entries) => {
      if (path === ".") return;
      const before = entries?.[0] ?? null;
      const after = entries?.[1] ?? null;

      const beforeType = before === null ? null : await before.type();
      const afterType = after === null ? null : await after.type();
      if (beforeType === "tree" || afterType === "tree") return;
      if (beforeType !== "blob" && afterType !== "blob") return;

      const beforeOid = before === null ? null : ((await before.oid()) ?? null);
      const afterOid = after === null ? null : ((await after.oid()) ?? null);
      if (beforeOid === afterOid) return;

      if (afterOid === null) {
        out.push({ path, kind: "delete", oid: null, bytes: 0 });
        return;
      }
      const content = after === null ? null : await after.content();
      out.push({
        path,
        kind: beforeOid === null ? "add" : "modify",
        oid: afterOid,
        bytes: content?.length ?? 0,
      });
    },
  });
  return out;
}

/** Paths differing between two commits, sorted. Replaces `diff --name-only`. */
export async function changedPaths(ctx: GitContext, a: string, b: string): Promise<string[]> {
  return (await deltas(ctx, a, b)).map((d) => d.path).sort();
}

// ─── transfer ────────────────────────────────────────────────────────────────

/**
 * Every object reachable from `headOid` but not from `base`.
 *
 * This is the set a bundle would carry. Walking commits and collecting their trees and blobs
 * is explicit rather than clever, and the cost is bounded by what actually changed.
 */
async function objectsBetween(ctx: GitContext, base: string | null, headOid: string): Promise<string[]> {
  const have = new Set<string>();
  if (base !== null) {
    for (const c of await git.log({ ...repo(ctx), ref: base, depth: -1 }).catch(() => [])) {
      have.add(c.oid);
      have.add(c.commit.tree);
      for (const e of await entriesAt(ctx, c.oid).catch(() => [])) have.add(e.oid);
    }
  }

  const wanted = new Set<string>();
  const commits = await git.log({ ...repo(ctx), ref: headOid, depth: -1 });
  for (const c of commits) {
    if (have.has(c.oid)) continue;
    wanted.add(c.oid);
    wanted.add(c.commit.tree);
    for (const e of await entriesAt(ctx, c.oid)) {
      if (!have.has(e.oid)) wanted.add(e.oid);
    }
    // Trees for every directory on the way down.
    await git.walk({
      ...repo(ctx),
      trees: [git.TREE({ ref: c.oid })],
      map: async (_path, entries) => {
        const entry = entries?.[0];
        if (entry === null || entry === undefined) return;
        if ((await entry.type()) !== "tree") return;
        const oid = await entry.oid();
        if (oid !== undefined && !have.has(oid)) wanted.add(oid);
      },
    });
  }
  return [...wanted];
}

/** A packfile carrying base..head, base64 encoded for the envelope. */
export async function packChanges(ctx: GitContext, base: string | null, headOid: string): Promise<string> {
  const oids = await objectsBetween(ctx, base, headOid);
  if (oids.length === 0) throw new GitError("nothing to pack");

  const { packfile } = await git.packObjects({ ...repo(ctx), oids, write: false });
  if (packfile === undefined) throw new GitError("packObjects produced no packfile");
  return Buffer.from(packfile).toString("base64");
}

/**
 * Takes a peer's packfile into our object store and points their ref at it.
 *
 * Returns false when the pack does not contain `headOid` — the equivalent of a bundle's
 * missing-prerequisite error, which the caller reports as `unknown-base` so the peer resends
 * from scratch rather than the operator seeing a corrupt-looking failure.
 */
export async function unpackChanges(
  ctx: GitContext,
  peerRef: string,
  headOid: string,
  packBase64: string,
): Promise<boolean> {
  const dest = join(ctx.gitDir, "objects", "pack");
  await mkdir(dest, { recursive: true });
  const incoming = join(dest, `incoming-${headOid.slice(0, 12)}.pack`);

  try {
    await writeFile(incoming, Buffer.from(packBase64, "base64"));

    // 🔴 `dir` is the GIT dir here, not the work tree. indexPack resolves `filepath`
    // relative to `dir`, so pointing it at the work tree would look for the pack inside the
    // operator's folder — it would not find it, and it would litter their canvas if it did.
    const indexed = await git.indexPack({
      fs,
      dir: ctx.gitDir,
      gitdir: ctx.gitDir,
      filepath: `objects/pack/${incoming.split("/").pop()}`,
    });

    // indexPack writes the .idx beside the .pack. Both must sit in objects/pack under git's
    // own naming before the objects are reachable.
    const stem = `pack-${indexed.oids?.[0] ?? headOid}`;
    await rename(incoming, join(dest, `${stem}.pack`));
    await rename(incoming.replace(/\.pack$/, ".idx"), join(dest, `${stem}.idx`));

    // Prove the object actually arrived before advertising the ref.
    await git.readCommit({ ...repo(ctx), oid: headOid });
    await writeRef(ctx, peerRef, headOid);
    return true;
  } catch {
    await rm(incoming, { force: true }).catch(() => undefined);
    await rm(incoming.replace(/\.pack$/, ".idx"), { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Do we already have this commit?
 *
 * 🔴 This is the prerequisite check a git bundle performs for free. A bundle declares the
 * commits a receiver must already hold and refuses to apply without them; a raw packfile
 * carries no such declaration, so riddler has to make the check itself. Without it a peer
 * missing the base would adopt a partial history as though it were complete.
 */
export async function hasCommit(ctx: GitContext, oid: string): Promise<boolean> {
  try {
    await git.readCommit({ ...repo(ctx), oid });
    return true;
  } catch {
    return false;
  }
}

/** Reads a file at a commit, or null when it is absent. */
export async function readAt(ctx: GitContext, oid: string, filepath: string): Promise<Buffer | null> {
  try {
    const { blob } = await git.readBlob({ ...repo(ctx), oid, filepath });
    return Buffer.from(blob);
  } catch {
    return null;
  }
}

export { readFile as readWorkFile };

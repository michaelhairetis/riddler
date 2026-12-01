import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Shadow } from "./shadow.js";
import { formatPreflight, looksLikeSecret } from "./preflight.js";

const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A canvas root plus its out-of-tree shadow git dir, as riddler would lay them out. */
async function peer(name: string) {
  const base = await mkdtemp(join(tmpdir(), `riddler-${name}-`));
  temps.push(base);
  const root = join(base, "work");
  const gitDir = join(base, "state", "git");
  await mkdir(root, { recursive: true });
  const shadow = await Shadow.open({ root, gitDir }, "room-1");
  return { shadow, root, gitDir };
}

async function write(root: string, rel: string, body: string): Promise<void> {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body, "utf8");
}

/** Push everything A has into B, the way the daemon will. */
async function sync(from: Awaited<ReturnType<typeof peer>>, to: Awaited<ReturnType<typeof peer>>, base: string | null) {
  const changes = await from.shadow.changesSince(base);
  if (changes === null) return null;
  return to.shadow.applyFrom("mike-1", changes);
}

describe("snapshot", () => {
  it("commits the worktree and reports a head", async () => {
    const a = await peer("a");
    await write(a.root, "file.txt", "hello\n");
    const head = await a.shadow.snapshot();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(await a.shadow.head()).toBe(head);
  });

  it("returns null when nothing changed, so no empty sync is emitted", async () => {
    const a = await peer("a");
    await write(a.root, "file.txt", "hello\n");
    await a.shadow.snapshot();
    expect(await a.shadow.snapshot()).toBeNull();
  });

  it("returns null for an empty canvas root, but still sits on the baseline", async () => {
    const { BASELINE_OID } = await import("./repo.js");
    const a = await peer("a");
    // Nothing to record, so no new commit...
    expect(await a.shadow.snapshot()).toBeNull();
    // ...but history is never empty now: every canvas starts from the shared baseline, which
    // is what gives two machines that have never met a common ancestor.
    expect(await a.shadow.head()).toBe(BASELINE_OID);
  });

  it("never syncs the operator's own .git directory", async () => {
    const a = await peer("a");
    await mkdir(join(a.root, ".git"), { recursive: true });
    await write(a.root, ".git/config", "[remote]\n  url = git@github.com:mike/private.git\n");
    await write(a.root, "file.txt", "hello\n");
    await a.shadow.snapshot();

    const report = await a.shadow.preflight();
    expect(report.files).toBe(1);
    expect(report.directories.map((d) => d.name)).not.toContain(".git");
  });

  it("honours .riddlerignore", async () => {
    const a = await peer("a");
    await write(a.root, ".riddlerignore", "notes/\n*.tmp\n");
    await write(a.root, "keep.txt", "yes\n");
    await write(a.root, "scratch.tmp", "no\n");
    await mkdir(join(a.root, "notes"), { recursive: true });
    await write(a.root, "notes/private.md", "no\n");

    const report = await a.shadow.preflight();
    const paths = report.directories.map((d) => d.name);
    expect(paths).not.toContain("notes");
    expect(report.files).toBe(2); // keep.txt + .riddlerignore itself
  });
});

describe("preflight", () => {
  it("surfaces credential-shaped paths individually", async () => {
    const a = await peer("a");
    await write(a.root, "src.ts", "ok\n");
    // Defeat the default excludes to prove the *review* layer works independently.
    await write(a.root, "deploy/service-account-prod.json", "{}\n");

    const report = await a.shadow.preflight();
    expect(report.secrets).toContain("deploy/service-account-prod.json");
    expect(formatPreflight(report)).toContain("look like credentials");
  });

  it("excludes .env by default so it never reaches a peer", async () => {
    const a = await peer("a");
    await write(a.root, ".env", "SECRET=1\n");
    await write(a.root, "app.ts", "ok\n");

    const report = await a.shadow.preflight();
    expect(report.files).toBe(1);
    expect(report.secrets).toHaveLength(0);
  });

  it("flags an empty root, which usually means the wrong folder", async () => {
    const a = await peer("a");
    const report = await a.shadow.preflight();
    expect(report.empty).toBe(true);
    expect(formatPreflight(report)).toContain("right folder");
  });

  it("recognises common credential shapes", () => {
    for (const p of [".env", ".env.production", "certs/server.pem", "k/id_ed25519", ".ssh/known_hosts"]) {
      expect(looksLikeSecret(p)).toBe(true);
    }
    expect(looksLikeSecret("src/environment.ts")).toBe(false);
  });
});

describe("sync between two peers", () => {
  it("joins an empty peer by adopting the full history", async () => {
    const a = await peer("a");
    const b = await peer("b");
    await write(a.root, "file.txt", "hello\n");
    const head = await a.shadow.snapshot();

    const result = await sync(a, b, null);
    // `from` is the baseline, not null: the joining peer already shares that ancestor, which
    // is precisely why this fast-forwards instead of reporting an unrelated history.
    const { BASELINE_OID } = await import("./repo.js");
    expect(result).toMatchObject({ status: "fast-forwarded", head, from: BASELINE_OID });
    expect(await readFile(join(b.root, "file.txt"), "utf8")).toBe("hello\n");
  });

  it("fast-forwards an incremental change", async () => {
    const a = await peer("a");
    const b = await peer("b");
    await write(a.root, "file.txt", "hello\n");
    const first = await a.shadow.snapshot();
    await sync(a, b, null);

    await write(a.root, "file.txt", "hello\nworld\n");
    const second = await a.shadow.snapshot();

    const result = await sync(a, b, first);
    expect(result).toMatchObject({ status: "fast-forwarded", head: second, from: first });
    expect(await readFile(join(b.root, "file.txt"), "utf8")).toBe("hello\nworld\n");
  });

  it("propagates deletions", async () => {
    const a = await peer("a");
    const b = await peer("b");
    await write(a.root, "keep.txt", "k\n");
    await write(a.root, "gone.txt", "g\n");
    const first = await a.shadow.snapshot();
    await sync(a, b, null);

    await rm(join(a.root, "gone.txt"));
    await a.shadow.snapshot();

    const changes = await a.shadow.changesSince(first);
    expect(changes?.files).toContainEqual(
      expect.objectContaining({ path: "gone.txt", status: "delete", sha: null }),
    );
    await b.shadow.applyFrom("mike-1", changes!);
    await expect(readFile(join(b.root, "gone.txt"), "utf8")).rejects.toThrow();
  });

  it("reports up-to-date when the peer is already current", async () => {
    const a = await peer("a");
    const b = await peer("b");
    await write(a.root, "file.txt", "hello\n");
    const head = await a.shadow.snapshot();
    await sync(a, b, null);

    // Nothing new to send at all.
    expect(await a.shadow.changesSince(head)).toBeNull();
  });

  it("describes changes accurately for the operator's notification", async () => {
    const a = await peer("a");
    await write(a.root, "a.txt", "1\n");
    const first = await a.shadow.snapshot();
    await write(a.root, "a.txt", "2\n");
    await write(a.root, "b.txt", "new\n");
    await a.shadow.snapshot();

    const changes = await a.shadow.changesSince(first);
    expect(changes?.files.map((f) => `${f.status} ${f.path}`).sort()).toEqual([
      "add b.txt",
      "modify a.txt",
    ]);
  });
});

describe("the A3 gate — concurrent edits must never lose a line", () => {
  it("reports a conflict instead of silently merging or overwriting", async () => {
    const a = await peer("a");
    const b = await peer("b");

    await write(a.root, "shared.txt", "base\n");
    const common = await a.shadow.snapshot();
    await sync(a, b, null);

    // Both operators edit the same file from the same base.
    await write(a.root, "shared.txt", "base\nmike-1 was here\n");
    await a.shadow.snapshot();
    await write(b.root, "shared.txt", "base\nmike-2 was here\n");
    await b.shadow.snapshot();

    const changes = await a.shadow.changesSince(common);
    const result = await b.shadow.applyFrom("mike-1", changes!);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected a conflict");
    expect(result.reason).toBe("diverged");
    expect(result.paths).toContain("shared.txt");
    expect(result.base).toBe(common);

    // The decisive assertion: B's own work is still on disk, untouched.
    expect(await readFile(join(b.root, "shared.txt"), "utf8")).toBe("base\nmike-2 was here\n");
  });

  it("reports unknown-base when the peer never had the starting commit", async () => {
    const a = await peer("a");
    const fresh = await peer("fresh");

    await write(a.root, "file.txt", "one\n");
    const first = await a.shadow.snapshot();
    await write(a.root, "file.txt", "two\n");
    await a.shadow.snapshot();

    // An incremental bundle sent to a peer that was never synced.
    const changes = await a.shadow.changesSince(first);
    const result = await fresh.shadow.applyFrom("mike-1", changes!);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("expected a conflict");
    expect(result.reason).toBe("unknown-base");
  });

  it("treats a peer that is behind us as up-to-date rather than a conflict", async () => {
    const a = await peer("a");
    const b = await peer("b");
    await write(a.root, "file.txt", "one\n");
    const first = await a.shadow.snapshot();
    await sync(a, b, null);

    // B advances; A then replays its older state at B.
    await write(b.root, "file.txt", "one\ntwo\n");
    await b.shadow.snapshot();

    const stale = await a.shadow.changesSince(null);
    const result = await b.shadow.applyFrom("mike-1", stale!);
    expect(result.status).toBe("up-to-date");
    expect(await readFile(join(b.root, "file.txt"), "utf8")).toBe("one\ntwo\n");
    expect(first).toBeTruthy();
  });
});

/**
 * The shared baseline.
 *
 * 🔴 Two canvases that have never communicated must still share an ancestor. Without that,
 * each side's first snapshot becomes its own unrelated root, there is no merge base, and every
 * file in the union of both trees reports as "changed on both sides". On 2026-10-29 that
 * produced a conflict naming five files on a machine holding three — two of which existed only
 * on the far side — and nothing could be synced OR resolved, because the disagreement was an
 * artefact of the histories rather than about any file.
 */
describe("the shared baseline", () => {
  it("🔴 is the same commit on machines that have never met", async () => {
    const a = await peer("baseline-a");
    const b = await peer("baseline-b");
    // Different pre-existing contents on each side — the realistic case, and the one that
    // used to guarantee divergence.
    await writeFile(join(a.root, "HELLO.md"), "hi\n");
    await writeFile(join(b.root, "install-peer.sh"), "#!/bin/sh\n");

    expect(await a.shadow.head()).toBe(await b.shadow.head());
  });

  it("🔴 has the exact SHA the code hardcodes", async () => {
    // BASELINE_OID is compared against without building a repo first, so it must stay true.
    // Rewording the message or changing the author/timestamp would split the network into
    // machines that can no longer find a common ancestor — this fails loudly instead.
    const { BASELINE_OID } = await import("./repo.js");
    const a = await peer("baseline-sha");
    expect(await a.shadow.head()).toBe(BASELINE_OID);
  });

  it("🔴 rebuilds a canvas whose history predates the baseline, keeping the files", async () => {
    // Existing rooms are already divergent, so they must self-heal on the next open rather
    // than requiring the operator to re-pair a folder to escape a conflict they did not cause.
    const { BASELINE_OID } = await import("./repo.js");
    const a = await peer("baseline-heal");
    await writeFile(join(a.root, "work.txt"), "important\n");
    await a.shadow.snapshot("local work");

    // Forge the pre-baseline shape: history that does not descend from the baseline.
    const repo = await import("./repo.js");
    const ctx = { gitDir: join(dirname(a.root), "state", "git"), workTree: a.root };
    await rm(ctx.gitDir, { recursive: true, force: true });
    await repo.init(ctx, "main");
    await repo.addAll(ctx, () => false);
    const foreign = await repo.commit(ctx, "a root that is not the baseline");
    expect(foreign).not.toBe(BASELINE_OID);

    // Re-opening heals it...
    const reopened = await Shadow.open({ root: a.root, gitDir: ctx.gitDir }, "room-1");
    expect(await repo.rootOf(ctx, (await reopened.head())!)).toBe(BASELINE_OID);
    // ...and the operator's file is still on disk, which is the thing that must never be risked.
    expect(await readFile(join(a.root, "work.txt"), "utf8")).toBe("important\n");
  });
});

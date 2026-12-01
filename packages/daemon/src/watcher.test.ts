import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Watcher } from "./watcher.js";

const temps: string[] = [];
const watchers: Watcher[] = [];

afterEach(async () => {
  watchers.splice(0).forEach((w) => w.stop());
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("ignore rules", () => {
  it("skips directories that churn and would hold the debounce open forever", () => {
    for (const path of [
      ".git/index",
      "node_modules/react/index.js",
      "dist/bundle.js",
      ".riddler/state",
      "src/__pycache__/x.pyc",
      "src/.file.txt.swp",
    ]) {
      expect(Watcher.ignores(path)).toBe(true);
    }
  });

  it("does not skip real work", () => {
    for (const path of ["src/app.ts", "README.md", ".riddlerignore", "docs/git-notes.md"]) {
      expect(Watcher.ignores(path)).toBe(false);
    }
  });
});

describe("watching a canvas root", () => {
  it("fires on a new file", async () => {
    const root = await mkdtemp(join(tmpdir(), "riddler-watch-"));
    temps.push(root);

    let fired = 0;
    const watcher = new Watcher({ root, onChange: () => (fired += 1) });
    watchers.push(watcher);
    watcher.start();

    await writeFile(join(root, "new.txt"), "hello\n", "utf8");
    await new Promise((r) => setTimeout(r, 200));

    expect(fired).toBeGreaterThan(0);
  });

  it("stays quiet for churn inside an ignored directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "riddler-watch-"));
    temps.push(root);
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });

    let fired = 0;
    const watcher = new Watcher({ root, onChange: () => (fired += 1) });
    watchers.push(watcher);
    watcher.start();

    for (let i = 0; i < 5; i++) {
      await writeFile(join(root, "node_modules", "pkg", `f${i}.js`), "x\n", "utf8");
    }
    await new Promise((r) => setTimeout(r, 200));

    expect(fired).toBe(0);
  });
});

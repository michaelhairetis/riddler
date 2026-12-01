/**
 * Watches a canvas root and pokes the node when anything changes.
 *
 * Deliberately dumb: it reports "something moved", never what. The shadow repo already
 * knows how to work out what actually changed, and it honours .gitignore and
 * .riddlerignore while doing so — duplicating that logic here would mean two sets of
 * ignore rules that drift apart.
 */

import { watch, type FSWatcher } from "node:fs";

/**
 * Skipped before the node is ever notified.
 *
 * These are the directories that churn constantly — a build touching node_modules would
 * otherwise keep the debounce permanently reset, and the node would never snapshot at all.
 */
const NOISY = [".git", ".riddler", "node_modules", ".next", "dist", "build", "target", "__pycache__"];

function isNoisy(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.some((part) => NOISY.includes(part)) || parts.some((p) => p.endsWith(".swp"));
}

export interface WatchOptions {
  root: string;
  onChange: () => void;
  onError?: (error: Error) => void;
}

export class Watcher {
  private watcher: FSWatcher | null = null;

  constructor(private readonly options: WatchOptions) {}

  start(): void {
    if (this.watcher !== null) return;
    this.watcher = watch(this.options.root, { recursive: true }, (_event, filename) => {
      // A null filename means the platform could not say what moved. Assume it matters.
      if (filename !== null && isNoisy(filename.toString())) return;
      this.options.onChange();
    });
    this.watcher.on("error", (error) => this.options.onError?.(error));
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  /** Exposed so the ignore rules can be tested without touching the filesystem. */
  static ignores(path: string): boolean {
    return isNoisy(path);
  }
}

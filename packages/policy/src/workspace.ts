/**
 * Workspace scoping — a peer's reach stops at the canvas root.
 *
 * §2.6: "Jobs may only touch the room's workspace path. No ~/.ssh, no other projects, no
 * absolute paths outside the root." The protocol layer already rejects traversal inside an
 * envelope; this is the second check, on real resolved paths, for anything a job tries to
 * open locally.
 *
 * Both checks exist on purpose. The protocol check stops a malformed envelope at the wire;
 * this one stops a well-formed job whose *behaviour* wanders.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ScopeResult = { ok: true; absolute: string } | { ok: false; reason: string };

export class WorkspaceGuard {
  private readonly root: string;

  constructor(root: string) {
    this.root = WorkspaceGuard.canonical(resolve(root));
  }

  /**
   * Resolves symlinks where possible.
   *
   * Without this, a symlink inside the canvas root pointing at ~/.ssh passes a pure string
   * check: the path looks local while the bytes read are not.
   */
  private static canonical(path: string): string {
    try {
      return realpathSync(path);
    } catch {
      return path; // Does not exist yet — a creation, which the prefix check still covers.
    }
  }

  check(candidate: string): ScopeResult {
    if (candidate.includes("\0")) return { ok: false, reason: "path contains a null byte" };

    const absolute = isAbsolute(candidate) ? candidate : resolve(this.root, candidate);
    const canonical = WorkspaceGuard.canonical(absolute);

    const rel = relative(this.root, canonical);
    if (rel === "") return { ok: true, absolute: canonical };
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, reason: `path escapes the canvas root: ${candidate}` };
    }
    // Guards against a root like /tmp/a matching /tmp/ab.
    if (!canonical.startsWith(this.root + sep)) {
      return { ok: false, reason: `path escapes the canvas root: ${candidate}` };
    }
    return { ok: true, absolute: canonical };
  }

  allows(candidate: string): boolean {
    return this.check(candidate).ok;
  }

  get canvasRoot(): string {
    return this.root;
  }
}

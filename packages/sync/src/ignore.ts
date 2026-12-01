/**
 * Exclude matching, in process.
 *
 * Riddler used to write its exclude list into `.git/info/exclude` and let the git binary
 * apply it. With git gone, riddler applies its own list — which is better anyway: the rules
 * that decide what leaves an operator's machine should be riddler's, evaluated somewhere
 * readable, not delegated to a file whose semantics depend on the installed git.
 *
 * Supports the subset the exclude list actually uses: directory prefixes (`.git/`), basename
 * globs (`*.pem`, `.env.*`), and literal names (`id_rsa`). Deliberately not a full gitignore
 * implementation — negation and `**` are not used by riddler's defaults, and silently
 * half-supporting them would be worse than not offering them.
 */

/** One compiled rule. */
interface Rule {
  /** Matches a whole directory subtree, e.g. `.git/`. */
  directory: boolean;
  /** Anchored to the canvas root rather than matching at any depth. */
  anchored: boolean;
  test: RegExp;
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export class Excludes {
  private readonly rules: Rule[] = [];

  constructor(patterns: readonly string[]) {
    for (const raw of patterns) {
      const line = raw.trim();
      if (line.length === 0 || line.startsWith("#")) continue;
      // Negation is not supported; skipping is safer than pretending.
      if (line.startsWith("!")) continue;

      const directory = line.endsWith("/");
      const anchored = line.slice(0, -1).includes("/") || (!directory && line.includes("/"));
      const body = directory ? line.slice(0, -1) : line;
      this.rules.push({ directory, anchored, test: globToRegExp(body.replace(/^\//, "")) });
    }
  }

  /** True when a repo-relative path should never leave this machine. */
  ignores(path: string): boolean {
    const parts = path.split("/").filter((p) => p.length > 0);

    for (const rule of this.rules) {
      if (rule.anchored) {
        if (rule.test.test(path)) return true;
        // A directory rule covers everything beneath it.
        if (rule.directory && path.startsWith(`${rule.test.source.slice(1, -1)}/`)) return true;
        continue;
      }
      // Unanchored: any path component may match, which is how gitignore treats a bare name.
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part === undefined) continue;
        if (!rule.test.test(part)) continue;
        // A directory rule only matches a component that has children, or the leaf itself.
        if (rule.directory && i === parts.length - 1) return true;
        if (rule.directory) return true;
        if (i === parts.length - 1) return true;
      }
    }
    return false;
  }
}

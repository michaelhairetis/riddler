/**
 * Colour and column alignment for operator-facing output.
 *
 * 🔴 Colour is OFF unless stdout is a terminal, and that default is load-bearing rather than
 * politeness. riddler's usual caller is a coding agent that captures stdout through a pipe and
 * reads it back to its operator: escape codes there are not colour, they are garbage in the
 * middle of the sentence. The same pipe is what the test suite asserts on, so a colour default
 * of "always" would turn every string assertion into a false failure.
 *
 * It can be forced in both directions, because *is this a terminal* is not the same question as
 * *does this harness render colour* — some agent harnesses do. Precedence, highest first:
 *
 *   --color / --no-color   explicit, wins over everything
 *   RIDDLER_COLOR          always | never | auto
 *   NO_COLOR               set to anything non-empty → off  (https://no-color.org)
 *   FORCE_COLOR            set to anything but "0"    → on
 *   TERM=dumb              → off
 *   stdout.isTTY           the default answer
 *
 * No dependency for this. `chalk` and friends are a supply-chain surface and a install-size
 * cost for eleven escape sequences, in a package whose whole pitch is that it is auditable.
 */

let enabled = false;

/** Decide once, from argv and the environment. Call before writing any output. */
export function configureColor(argv: readonly string[] = process.argv): void {
  enabled = decide(argv);
}

function decide(argv: readonly string[]): boolean {
  if (argv.includes("--no-color") || argv.includes("--no-colour")) return false;
  if (argv.includes("--color") || argv.includes("--colour")) return true;

  const choice = process.env.RIDDLER_COLOR;
  if (choice === "always") return true;
  if (choice === "never") return false;

  // no-color.org: presence is the signal, whatever the value says.
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0") return true;
  if (process.env.TERM === "dumb") return false;

  return process.stdout.isTTY === true;
}

/** Whether colour is on. Exposed so a caller can pick a glyph set, not to re-decide. */
export function colorOn(): boolean {
  return enabled;
}

/**
 * 🔴 Painters do not nest in the obvious direction. `green(bold(a) + b)` resets after `a`, so
 * `b` loses the green. Combine with the pre-made pairs below instead of stacking calls.
 */
function paint(code: string): (s: string) => string {
  return (s: string): string => (enabled && s !== "" ? `\u001B[${code}m${s}\u001B[0m` : s);
}

export const bold = paint("1");
export const dim = paint("2");
export const red = paint("31");
export const green = paint("32");
export const yellow = paint("33");
export const cyan = paint("36");
/**
 * Riddler's own accent, matching the mark on the website.
 *
 * 256-colour rather than the 8-colour `35`, because plain magenta reads as "error" on a
 * lot of default palettes and this is brand, not alarm. Terminals without 256-colour
 * degrade to their nearest magenta, which is still the right family.
 */
export const violet = paint("38;5;141");
export const boldViolet = paint("1;38;5;141");
export const boldGreen = paint("1;32");
export const boldYellow = paint("1;33");
export const boldRed = paint("1;31");

const ANSI = /\u001B\[[0-9;]*m/g;

/** Printed width, ignoring escape sequences — what `String.length` cannot tell you. */
export function width(s: string): number {
  return s.replace(ANSI, "").length;
}

/** `padEnd` that counts printed characters, so a coloured cell still lines up. */
export function pad(s: string, n: number): string {
  const w = width(s);
  return w >= n ? s : s + " ".repeat(n - w);
}

/**
 * Column-aligns rows that may already carry colour. The last cell on each row is never padded
 * and trailing blanks are trimmed, so an empty cell holds its column without leaving whitespace
 * at the end of the line.
 */
export function columns(rows: readonly (readonly string[])[], gap = 3): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, width(cell));
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : pad(cell, widths[i] ?? 0)))
      .join(" ".repeat(gap))
      .trimEnd(),
  );
}

/** "a", "a and b", "a, b and c" — a sentence, not a join. */
export function listed(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

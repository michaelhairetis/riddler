import { describe, expect, it } from "vitest";

import { bold, columns, configureColor, green, listed, pad, width } from "./style.js";

/** Vitest captures stdout, so `isTTY` is false here — which is the default being asserted. */
describe("colour is off unless somebody can see it", () => {
  it("🔴 writes no escape codes when stdout is not a terminal", () => {
    configureColor([]);
    expect(bold("riddler")).toBe("riddler");
    expect(green("live")).toBe("live");
  });

  it("can be forced on, for a harness that does render colour", () => {
    configureColor(["--color"]);
    expect(bold("riddler")).toBe("\u001B[1mriddler\u001B[0m");
    // An empty string is left alone: wrapping nothing in escapes only breaks the padding maths.
    expect(bold("")).toBe("");
  });

  it("--no-color beats --color, so the explicit off is never overridden", () => {
    configureColor(["--color", "--no-color"]);
    expect(bold("riddler")).toBe("riddler");
  });
});

describe("alignment survives colour", () => {
  it("🔴 pads by printed width, not string length", () => {
    configureColor(["--color"]);
    const cell = green("direct");
    // 20 characters of escape sequence that occupy no columns at all.
    expect(cell.length).toBeGreaterThan(6);
    expect(width(cell)).toBe(6);
    expect(width(pad(cell, 10))).toBe(10);
  });

  it("keeps a column when a cell in the middle of it is empty", () => {
    // A relayed peer reports no address, a direct one does. Dropping the empty cell instead of
    // holding its column would shunt the uptime of one row under the address of another.
    configureColor([]);
    const [direct, relayed] = columns([
      ["woody-b", "direct", "[2600:1702::1]:51174", "up 3m 2s"],
      ["andrew-mbp", "relayed", "", "up 1h 4m"],
    ]);
    expect(direct).toBe("woody-b      direct    [2600:1702::1]:51174   up 3m 2s");
    expect(relayed).toBe("andrew-mbp   relayed                          up 1h 4m");
    // Same column for the last cell on both rows is the whole point.
    expect(direct?.indexOf("up 3m")).toBe(relayed?.indexOf("up 1h"));
  });

  it("leaves no trailing whitespace when the last cells are empty", () => {
    configureColor([]);
    expect(columns([["code", "live", ""]])).toEqual(["code   live"]);
  });
});

describe("a list reads as a sentence", () => {
  it("joins with a conjunction, not a comma", () => {
    expect(listed(["peers"])).toBe("peers");
    expect(listed(["peers", "channels"])).toBe("peers and channels");
    expect(listed(["peers", "channels", "devices"])).toBe("peers, channels and devices");
  });
});

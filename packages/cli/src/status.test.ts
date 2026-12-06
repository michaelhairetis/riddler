import { describe, expect, it } from "vitest";

import { channelLines, isNewer, updateNotice } from "./status.js";
import { configureColor } from "./style.js";

describe("knowing an update exists", () => {
  /**
   * 🔴 The whole reason this is not a string comparison. `"0.1.10" < "0.1.9"` lexically, so a
   * naive check goes quiet on exactly the release somebody needed to hear about — and it stays
   * quiet for every version after it.
   */
  it("compares version numbers numerically, not lexically", () => {
    expect(isNewer("0.1.10", "0.1.9")).toBe(true);
    expect("0.1.10" < "0.1.9").toBe(true); // the trap itself, so this test explains itself
    expect(isNewer("0.2.0", "0.1.99")).toBe(true);
    expect(isNewer("1.0.0", "0.9.9")).toBe(true);
  });

  it("is not fooled by equal or older versions", () => {
    expect(isNewer("0.1.9", "0.1.9")).toBe(false);
    expect(isNewer("0.1.8", "0.1.9")).toBe(false);
    expect(isNewer("0.0.9", "0.1.0")).toBe(false);
    // Short and long forms compare as though the missing parts were zero.
    expect(isNewer("1.0", "1.0.0")).toBe(false);
    expect(isNewer("1.0.1", "1.0")).toBe(true);
  });

  it("ignores a prerelease suffix rather than choking on it", () => {
    expect(isNewer("0.2.0-rc.1", "0.1.9")).toBe(true);
    expect(isNewer("0.0.0-stage", "0.1.9")).toBe(false);
  });

  it("says nothing at all when there is nothing to say", () => {
    configureColor([]);
    // Silence on the happy path: a reassuring "up to date" on every status call is noise on
    // the command somebody runs ten times a day.
    expect(updateNotice("0.1.9", "0.1.9")).toBeNull();
    expect(updateNotice("0.1.9", "0.1.8")).toBeNull();
    // 🔴 And when the registry could not be reached. An offline machine must cost nothing.
    expect(updateNotice("0.1.9", null)).toBeNull();
  });

  it("names the version and the command when there is", () => {
    configureColor([]);
    const notice = updateNotice("0.1.9", "0.2.0");
    expect(notice).toContain("0.2.0");
    expect(notice).toContain("riddler update");
  });
});

/**
 * The rendered channel block.
 *
 * `channelLines` is the one function both runtime entry points call, so a label that appeared
 * in the CLI and not in the MCP tool would be the same drift that made this module necessary.
 * Colour is forced off: these assert on text.
 */
describe("a channel block, as both entry points render it", () => {
  configureColor(["--no-color"]);

  const live = {
    live: true as const,
    peers: { "andrew-box": "direct", "dave-wk": "relayed" },
    detail: {
      "andrew-box": { mode: "direct", since: Date.now() - 60_000, address: "203.0.113.9:51174", rtt: null },
    },
  };

  const base = {
    name: "riddler-test",
    roomId: "11111111-2222-3333-4444-555555555555",
    root: "/home/you/work",
    probe: live,
    invites: [{ code: "RDL1-C4V32DDD", roomId: "11111111-2222-3333-4444-555555555555", live: true, redeemedAt: null }],
  };

  it("puts your own name for a peer beside its id", () => {
    const text = channelLines({ ...base, labels: { "andrew-box": "Andrew <andrew@example.com>" } }).join("\n");
    expect(text).toContain("andrew-box");
    expect(text).toContain("Andrew <andrew@example.com>");
  });

  it("prints a peer nobody has named, rather than hiding it", () => {
    // An unnamed peer is the ordinary state right after somebody joins. Dropping it from the
    // view would make the arrival invisible until the operator happened to name it.
    const text = channelLines({ ...base, labels: {} }).join("\n");
    expect(text).toContain("dave-wk");
    expect(text).toContain("relayed");
  });

  it("says who an unused invite went to, which is the fact that makes it readable", () => {
    const text = channelLines({ ...base, recipients: { "RDL1-C4V32DDD": "andrew@example.com" } }).join("\n");
    expect(text).toContain("never used");
    expect(text).toContain("to andrew@example.com");
  });

  it("holds the label column so rows still line up when only some peers are named", () => {
    // `columns` pads by printed width and must keep an empty cell's column, or the peer that
    // has no label shunts its connection mode under the named peer's label.
    const lines = channelLines({ ...base, labels: { "andrew-box": "Andrew" } });
    const rows = lines.filter((l) => l.includes("direct") || l.includes("relayed"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.indexOf("direct")).toBe(rows[1]!.indexOf("relayed"));
  });
});

/**
 * 🔴 A peer who is away, with mail held for them.
 *
 * The website says a message to a closed laptop "waits here until it is open again", and
 * until 2026-12-06 `riddler status` could not show that: it listed connected peers only, so
 * three messages queued for somebody offline appeared nowhere at all. The outbox had carried
 * a `count()` commented "for riddler status" since it was written, and nothing called it.
 *
 * "not connected" on its own reads as a dead end. "not connected, 3 messages waiting" says
 * the thing you sent is going to arrive.
 */
describe("messages held for a peer who is away", () => {
  it("🔴 gives an offline peer a row, with the count", () => {
    const lines = channelLines({
      roomId: "r1",
      name: "work",
      root: "/w",
      probe: { live: true, peers: {}, queued: { "vivian-thinkpad": 3 } },
      invites: null,
      labels: {},
    }).join("\n");

    expect(lines).toContain("vivian-thinkpad");
    expect(lines).toContain("not connected");
    expect(lines).toMatch(/3 messages waiting/);
  });

  it("says message, not messages, when there is one", () => {
    const lines = channelLines({
      roomId: "r1",
      name: "work",
      root: "/w",
      probe: { live: true, peers: {}, queued: { "vivian-thinkpad": 1 } },
      invites: null,
      labels: {},
    }).join("\n");
    expect(lines).toMatch(/1 message waiting/);
    expect(lines).not.toMatch(/1 messages/);
  });

  it("shows a count beside a CONNECTED peer too, while it is still draining", () => {
    const lines = channelLines({
      roomId: "r1",
      name: "work",
      root: "/w",
      probe: { live: true, peers: { "chris-mbp": "direct" }, queued: { "chris-mbp": 2 } },
      invites: null,
      labels: {},
    }).join("\n");
    expect(lines).toContain("chris-mbp");
    expect(lines).toMatch(/2 waiting/);
  });

  it("does not invent a row when a build reports no queue at all", () => {
    // `queued` absent means "this session is an older build", which is different from
    // "nothing is waiting" and must not be rendered as either.
    const lines = channelLines({
      roomId: "r1",
      name: "work",
      root: "/w",
      probe: { live: true, peers: {} },
      invites: null,
      labels: {},
    }).join("\n");
    expect(lines).toContain("nobody else connected yet");
    expect(lines).not.toMatch(/waiting/);
  });
});

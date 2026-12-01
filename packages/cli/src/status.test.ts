import { describe, expect, it } from "vitest";

import { isNewer, updateNotice } from "./status.js";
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

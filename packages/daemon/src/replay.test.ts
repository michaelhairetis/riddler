import { describe, expect, it } from "vitest";

import { ReplayGuard } from "./replay.js";

describe("the replay guard", () => {
  it("lets a new envelope through once and rejects it thereafter", () => {
    const guard = new ReplayGuard();
    expect(guard.isDuplicate("andrew", "env-1", 0)).toBe(false);
    expect(guard.isDuplicate("andrew", "env-1", 0)).toBe(true);
    expect(guard.isDuplicate("andrew", "env-1", 0)).toBe(true);
  });

  it("keeps peers separate, so one cannot mask another's traffic", () => {
    const guard = new ReplayGuard();
    expect(guard.isDuplicate("andrew", "env-1", 0)).toBe(false);
    expect(guard.isDuplicate("mike-2", "env-1", 0)).toBe(false);
  });

  it("bounds memory per peer rather than growing forever", () => {
    const guard = new ReplayGuard({ perPeer: 4 });
    for (let i = 0; i < 10; i++) guard.isDuplicate("flooder", `env-${i}`, i);
    // The oldest ids were evicted; the most recent are still remembered.
    expect(guard.isDuplicate("flooder", "env-9", 9)).toBe(true);
    expect(guard.isDuplicate("flooder", "env-0", 0)).toBe(false);
  });

  it("does not let a persistent retrier age its way through", () => {
    const guard = new ReplayGuard({ ttlMs: 50 });
    expect(guard.isDuplicate("attacker", "env-1", 0)).toBe(false);
    // Each repeat refreshes the record, so the TTL never lapses while it keeps trying.
    for (let i = 0; i < 5; i++) expect(guard.isDuplicate("attacker", "env-1", 0)).toBe(true);
  });

  it("reports a sequence gap without refusing, because gaps are legitimate", () => {
    const guard = new ReplayGuard();
    guard.isDuplicate("andrew", "env-1", 1);
    // A peer was offline long enough for expired mail to be swept — a real gap, and not
    // a reason to reject what did arrive.
    expect(guard.gapBefore("andrew", 5)).toBe(3);
    expect(guard.isDuplicate("andrew", "env-5", 5)).toBe(false);
  });

  it("reports no gap for the first envelope from a peer", () => {
    expect(new ReplayGuard().gapBefore("unknown", 7)).toBe(0);
  });

  it("forgets a peer on request", () => {
    const guard = new ReplayGuard();
    guard.isDuplicate("andrew", "env-1", 0);
    expect(guard.trackedPeers).toBe(1);
    guard.forget("andrew");
    expect(guard.isDuplicate("andrew", "env-1", 0)).toBe(false);
  });
});

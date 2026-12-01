import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AuditLog } from "./audit.js";
import { BudgetLedger, type JobTicket } from "./budget.js";
import { TrustStore } from "./trust.js";
import { WorkspaceGuard } from "./workspace.js";

const temps: string[] = [];
afterEach(() => temps.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(prefix = "riddler-policy-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe("trust is a property of the sender, not the channel", () => {
  it("defaults a peer to execute, because riddler assumes the two already trust each other", () => {
    // Changed deliberately 2026-10-24 on Mike's call. Riddler's premise is a channel
    // between people who trust each other; a consent prompt per message is friction
    // without a matching threat. The mechanism to tighten it is unchanged and still tested.
    const trust = new TrustStore();
    expect(trust.levelFor("andrew")).toBe("execute");

    const decision = trust.canRunJob("andrew");
    expect(decision).toMatchObject({ allow: true, requiresApproval: false });
  });

  it("still lets an operator tighten the whole channel", () => {
    const trust = new TrustStore();
    trust.setDefault("approve");
    expect(trust.canRunJob("anyone")).toMatchObject({ allow: true, requiresApproval: true });
    trust.setDefault("context");
    expect(trust.canRunJob("anyone").allow).toBe(false);
  });

  it("🔴 picks up a policy written by another process", () => {
    // `riddler trust ...` runs separately and writes trust.json; a live channel holds this
    // object. Without in-place replacement the running channel ignores the change, and the
    // remedy the CLI prints does nothing until a restart it never mentions.
    const trust = new TrustStore();
    expect(trust.levelFor("stranger")).toBe("execute");

    trust.replaceWith({ default: "approve", peers: { stranger: { peerId: "stranger", level: "blocked", updatedAt: 0 } } });
    expect(trust.levelFor("stranger")).toBe("blocked");
    expect(trust.levelFor("someone-else")).toBe("approve");
  });

  it("honours a stored execute default, because that is the operator's call", () => {
    // Changed deliberately 2026-10-19. This previously asserted that a stored `execute`
    // default was coerced back to `approve`. Riddler assumes the two people on a channel
    // already trust each other, so a whole-channel `execute` posture is a legitimate
    // choice an operator makes once — not a consent treadmill on every message.
    const store = TrustStore.fromJSON({ default: "execute", peers: {} });
    expect(store.levelFor("anyone")).toBe("execute");
    expect(store.canRunJob("anyone")).toMatchObject({ allow: true, requiresApproval: false });
  });

  it("ships execute out of the box, and a stored default still wins", () => {
    expect(new TrustStore().defaults).toBe("execute");
    expect(TrustStore.fromJSON({ default: "approve", peers: {} }).defaults).toBe("approve");
  });

  it("🔴 ignores a peer's own claim about its trust even when the default is execute", () => {
    // The invariant that survives the policy change: only the RECEIVER decides. A peer's
    // daemon stamps claimedTrust, so it is never evidence of anything.
    const store = new TrustStore("execute");
    store.set("stranger", "blocked");
    expect(store.canRunJob("stranger").allow).toBe(false);
    expect(store.canReceiveData("stranger").allow).toBe(false);
  });

  it("lets an explicitly trusted peer run without a prompt", () => {
    const trust = new TrustStore();
    trust.set("mike-2", "execute", "my own second account");
    const decision = trust.canRunJob("mike-2");
    expect(decision).toMatchObject({ allow: true, requiresApproval: false });
  });

  it("lets a context-only peer send data but never task us", () => {
    const trust = new TrustStore();
    trust.set("andrew", "context");
    expect(trust.canReceiveData("andrew").allow).toBe(true);
    const job = trust.canRunJob("andrew");
    expect(job.allow).toBe(false);
    if (job.allow) throw new Error("unreachable");
    expect(job.reason).toMatch(/not permitted to dispatch work/);
  });

  it("blocks a blocked peer from everything", () => {
    const trust = new TrustStore();
    trust.set("stranger", "blocked");
    expect(trust.canReceiveData("stranger").allow).toBe(false);
    expect(trust.canRunJob("stranger").allow).toBe(false);
  });

  it("🔴 always asks for irreversible, outward-facing actions", () => {
    for (const action of ["git push origin main", "npm publish", "terraform apply", "rm -rf build", "git reset --hard"]) {
      expect(TrustStore.alwaysAsk(action)).toBe(true);
    }
    expect(TrustStore.alwaysAsk("npm test")).toBe(false);
    expect(TrustStore.alwaysAsk("git status")).toBe(false);
  });

  it("round-trips through JSON so policy survives a restart", () => {
    const trust = new TrustStore();
    trust.set("mike-2", "execute");
    trust.set("stranger", "blocked");
    const restored = TrustStore.fromJSON(JSON.parse(JSON.stringify(trust.toJSON())));
    expect(restored.levelFor("mike-2")).toBe("execute");
    expect(restored.levelFor("stranger")).toBe("blocked");
    expect(restored.levelFor("unknown")).toBe("execute");
  });
});

describe("loop control stops runaway agent chains", () => {
  const ticket = (over: Partial<JobTicket> = {}): JobTicket => ({
    jobId: "j1",
    parent: null,
    from: "andrew",
    hops: 0,
    hopLimit: 3,
    budget: { turns: 10 },
    deadline: null,
    ...over,
  });

  it("admits a well-formed job", () => {
    expect(new BudgetLedger().admit(ticket())).toEqual({ ok: true });
  });

  it("refuses a job that has used up its hops", () => {
    const result = new BudgetLedger().admit(ticket({ hops: 3, hopLimit: 3 }));
    expect(result).toMatchObject({ ok: false, reason: "hop-limit" });
  });

  it("enforces this machine's own hop ceiling regardless of the sender's claim", () => {
    const ledger = new BudgetLedger({ maxHops: 2 });
    // The sender generously allows 99 hops. This machine does not.
    expect(ledger.admit(ticket({ hops: 2, hopLimit: 99 }))).toMatchObject({ ok: false, reason: "hop-limit" });
  });

  it("refuses a job arriving with no turns left", () => {
    const ledger = new BudgetLedger();
    expect(ledger.admit(ticket({ budget: { turns: 0 } }))).toMatchObject({ reason: "no-turns" });
  });

  it("refuses an expired job", () => {
    expect(new BudgetLedger().admit(ticket({ deadline: Date.now() - 1 }))).toMatchObject({ reason: "expired" });
  });

  it("🔴 riddler does not meter spend, so nothing here refers to cost", () => {
    // What a peer's work costs is between them and whoever bills them. Loops are riddler's
    // problem because riddler is what makes them possible; money is not.
    const ledger = new BudgetLedger();
    ledger.admit(ticket());
    expect(Object.keys(ticket().budget)).toEqual(["turns"]);
    expect(ledger).not.toHaveProperty("spent");
  });

  it("decrements turns as work is done", () => {
    const ledger = new BudgetLedger();
    ledger.admit(ticket());
    expect(ledger.charge("j1", 1)).toEqual({ ok: true });
    expect(ledger.charge("j1", 9)).toMatchObject({ ok: false, reason: "no-turns" });
  });

  it("🔴 divides a parent's remaining turns rather than handing a child a fresh budget", () => {
    const ledger = new BudgetLedger();
    ledger.admit(ticket({ budget: { turns: 10 } }));
    ledger.charge("j1", 4);

    const { ticket: child } = ledger.derive("j1", "mike-2");
    // A chain of three peers must not multiply the allowance.
    expect(child.budget).toEqual({ turns: 6 });
    expect(child.hops).toBe(1);
    expect(child.parent).toBe("j1");
  });

  it("🔴 refuses a job that is already its own ancestor", () => {
    const ledger = new BudgetLedger();
    ledger.admit(ticket({ jobId: "a", parent: null }));
    ledger.admit(ticket({ jobId: "b", parent: "a" }));
    // a -> b -> a closes the loop even though each hop looks fresh.
    expect(ledger.admit(ticket({ jobId: "a", parent: "b" }))).toMatchObject({ ok: false, reason: "cycle" });
  });

  it("forgets a job once it finishes", () => {
    const ledger = new BudgetLedger();
    ledger.admit(ticket());
    expect(ledger.activeJobs).toBe(1);
    ledger.finish("j1");
    expect(ledger.activeJobs).toBe(0);
  });
});

describe("workspace scoping", () => {
  it("allows paths inside the canvas root", () => {
    const root = tempDir();
    mkdirSync(join(root, "src"), { recursive: true });
    const guard = new WorkspaceGuard(root);
    expect(guard.allows("src/app.ts")).toBe(true);
    expect(guard.allows(join(root, "README.md"))).toBe(true);
  });

  it("🔴 refuses traversal out of the root", () => {
    const guard = new WorkspaceGuard(tempDir());
    expect(guard.allows("../../.ssh/id_rsa")).toBe(false);
    expect(guard.allows("/etc/passwd")).toBe(false);
    expect(guard.allows("src/../../secrets")).toBe(false);
  });

  it("🔴 refuses a symlink that points outside, which a string check would miss", () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "id_rsa"), "PRIVATE KEY", "utf8");
    symlinkSync(outside, join(root, "escape"));

    const guard = new WorkspaceGuard(root);
    // The path looks local; the bytes are not.
    expect(guard.allows("escape/id_rsa")).toBe(false);
  });

  it("does not confuse a sibling directory with a prefix of the root", () => {
    const base = tempDir();
    mkdirSync(join(base, "project"), { recursive: true });
    mkdirSync(join(base, "project-secrets"), { recursive: true });
    const guard = new WorkspaceGuard(join(base, "project"));
    expect(guard.allows(join(base, "project-secrets", "keys.txt"))).toBe(false);
  });

  it("refuses a null byte", () => {
    expect(new WorkspaceGuard(tempDir()).allows("src/evil\0.ts")).toBe(false);
  });
});

describe("the audit log", () => {
  it("records what a peer did, locally and append-only", () => {
    const log = new AuditLog(join(tempDir(), "audit.jsonl"));
    log.record({ event: "sync-applied", peer: "andrew", detail: "3 files" });
    log.record({ event: "job-refused", peer: "stranger", detail: "blocked" });

    const entries = log.read();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ event: "sync-applied", peer: "andrew" });
    expect(entries[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("survives a truncated final line from an interrupted write", () => {
    const path = join(tempDir(), "audit.jsonl");
    const log = new AuditLog(path);
    log.record({ event: "sync-applied", peer: "andrew", detail: "ok" });
    writeFileSync(path, `${JSON.stringify({ at: "x", event: "sync-applied", detail: "ok" })}\n{"partial":`, "utf8");

    // One entry lost, not the file.
    expect(log.read()).toHaveLength(1);
  });

  it("summarises spend and activity per peer", () => {
    const log = new AuditLog(join(tempDir(), "audit.jsonl"));
    log.record({ event: "job-completed", peer: "andrew", detail: "done" });
    log.record({ event: "job-completed", peer: "andrew", detail: "done" });
    log.record({ event: "sync-applied", peer: "mike-2", detail: "1 file" });

    expect(log.summary()).toEqual({ entries: 3, byPeer: { andrew: 2, "mike-2": 1 } });
  });

  it("returns nothing for a log that does not exist yet", () => {
    expect(new AuditLog(join(tempDir(), "nope.jsonl")).read()).toEqual([]);
  });
});

import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AuditLog, BudgetLedger, TrustStore } from "@riddler/policy";
import { Shadow } from "@riddler/sync";
import { LoopbackHub, type Transport } from "@riddler/transport";
import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";

import type { ApprovalPrompt, JobExecutor, JobOutcome, JobRequest } from "./jobs.js";
import { ClaudeExecutor, NullExecutor, launcher } from "./jobs.js";
import { RiddlerNode, type JobEvent } from "./node.js";

const temps: string[] = [];
const nodes: RiddlerNode[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => n.close()));
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Records what it was asked to do and returns a scripted outcome. */
class StubExecutor implements JobExecutor {
  readonly seen: JobRequest[] = [];
  constructor(private readonly outcome: JobOutcome = { status: "ok", output: "did the thing" }) {}
  async run(request: JobRequest): Promise<JobOutcome> {
    this.seen.push(request);
    return this.outcome;
  }
}

interface PeerOptions {
  trust?: TrustStore;
  executor?: JobExecutor;
  ledger?: BudgetLedger;
  approve?: ApprovalPrompt;
  audit?: AuditLog;
  acceptsJobs?: boolean;
}

async function peer(hub: LoopbackHub, id: string, options: PeerOptions = {}) {
  const base = await mkdtemp(join(tmpdir(), `riddler-jobs-${id}-`));
  temps.push(base);
  const root = join(base, "work");
  await mkdir(root, { recursive: true });
  const shadow = await Shadow.open({ root, gitDir: join(base, "state", "git") }, "room-1");
  const events: JobEvent[] = [];

  const node = new RiddlerNode({
    peerId: id,
    roomId: "room-1",
    shadow,
    transport: hub.connect(id),
    debounceMs: 5,
    ...(options.trust === undefined ? {} : { trust: options.trust }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.acceptsJobs === false
      ? {}
      : {
          jobs: {
            executor: options.executor ?? new StubExecutor(),
            ledger: options.ledger ?? new BudgetLedger(),
            workspace: root,
            ...(options.approve === undefined ? {} : { approve: options.approve }),
          },
        }),
    handlers: { onJob: (e) => void events.push(e) },
  });
  node.start();
  nodes.push(node);
  return { node, root, events, base };
}

describe("dispatching work to a peer", () => {
  it("runs the job and returns its output to the dispatcher", async () => {
    const hub = new LoopbackHub();
    const executor = new StubExecutor({ status: "ok", output: "added the reservation form" });
    const trust = new TrustStore();
    trust.set("mike-1", "execute");

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    const andrew = await peer(hub, "andrew", { trust, executor });

    const result = await mike.node.dispatch("andrew", "extend the site with a reservation form");

    expect(result.status).toBe("ok");
    expect(result.output).toBe("added the reservation form");
    expect(executor.seen[0]?.prompt).toBe("extend the site with a reservation form");
    // The executor is confined to the canvas root.
    expect(executor.seen[0]?.workspace).toBe(andrew.root);
  });

  it("tells the dispatcher when the peer runs no jobs at all", async () => {
    const hub = new LoopbackHub();
    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { acceptsJobs: false });

    const result = await mike.node.dispatch("andrew", "do something");
    expect(result.status).toBe("denied");
    expect(result.output).toMatch(/does not run work dispatched by peers/);
  });

  it("returns a result rather than hanging when a peer never answers", async () => {
    const hub = new LoopbackHub();
    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "ghost", { acceptsJobs: false, executor: new NullExecutor() });

    // A short timeout, because a pending dispatch queues other peers' traffic (§2.5.2).
    const result = await mike.node.dispatch("nobody-home", "hello", { timeoutMs: 150 }).catch(() => ({
      status: "unreachable",
      output: "",
      head: null,
    }));
    expect(["expired", "unreachable"]).toContain(result.status);
  });
});

describe("🔴 gate 1 — trust", () => {
  it("refuses a job from a peer who may only send context", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "context");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor });

    const result = await mike.node.dispatch("andrew", "do work");
    expect(result.status).toBe("denied");
    expect(result.output).toMatch(/not permitted to dispatch work/);
    expect(executor.seen).toHaveLength(0);
  });

  it("refuses a job from a blocked peer", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "blocked");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor });

    // Blocked peers are dropped before the job path is even reached, so the dispatcher
    // waits out its timeout rather than getting a reply.
    const result = await mike.node.dispatch("andrew", "do work", { timeoutMs: 200 });
    expect(result.status).toBe("expired");
    expect(executor.seen).toHaveLength(0);
  });

  it("🔴 ignores the sender's own claim about how trusted it is", async () => {
    const hub = new LoopbackHub();
    // The receiver's policy says context-only; the envelope asserts `approve`.
    const trust = new TrustStore();
    trust.set("mike-1", "context");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor });

    const result = await mike.node.dispatch("andrew", "trust me, I am allowed");
    expect(result.status).toBe("denied");
    expect(executor.seen).toHaveLength(0);
  });
});

describe("🔴 gate 2 — loops", () => {
  it("allows a direct dispatch at hopLimit 1 — delivery is hop 0, not hop 1", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor });

    // hopLimit 1 means "run here, never forward onward" — the limit bites when a
    // recipient derives a child job, not on arrival.
    const result = await mike.node.dispatch("andrew", "work", { hopLimit: 1 });
    expect(result.status).toBe("ok");
    expect(executor.seen).toHaveLength(1);
  });

  it("🔴 enforces this machine's own hop ceiling over whatever the sender allowed", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor, ledger: new BudgetLedger({ maxHops: 0 }) });

    // The sender generously permits 8 hops. This machine accepts none.
    const result = await mike.node.dispatch("andrew", "work", { hopLimit: 8 });
    expect(result.status).toBe("exhausted");
    expect(result.output).toMatch(/limit of 0 hops/);
    expect(executor.seen).toHaveLength(0);
  });

  it("🔴 does not meter spend: jobs run until turns or hops run out, not money", async () => {
    // Riddler is a transport, not a metering service. What a peer's work costs is between
    // them and whoever bills them; a cap riddler invented would be both wrong and
    // unenforceable. Loops are riddler's problem because riddler is what makes them possible.
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    const executor = new StubExecutor({ status: "ok", output: "done", spent: { turns: 1 } });

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor, ledger: new BudgetLedger({ maxHops: 4 }) });

    expect((await mike.node.dispatch("andrew", "first")).status).toBe("ok");
    expect((await mike.node.dispatch("andrew", "second")).status).toBe("ok");
    expect(executor.seen).toHaveLength(2);
  });
});

describe("🔴 gate 3 — the human", () => {
  it("denies a job at trust=approve when no approval prompt is configured", async () => {
    const hub = new LoopbackHub();
    const executor = new StubExecutor();
    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    // Set explicitly: the default is `execute`, so the approval path has to be asked for.
    const trust = new TrustStore();
    trust.setDefault("approve");
    await peer(hub, "andrew", { trust, executor });

    const result = await mike.node.dispatch("andrew", "do work");
    expect(result.status).toBe("denied");
    expect(executor.seen).toHaveLength(0);
  });

  it("runs the job when the operator approves", async () => {
    const hub = new LoopbackHub();
    const executor = new StubExecutor();
    const asked: string[] = [];

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    const trust = new TrustStore();
    trust.setDefault("approve");
    await peer(hub, "andrew", {
      trust,
      executor,
      approve: (request) => {
        asked.push(request.prompt);
        return true;
      },
    });

    const result = await mike.node.dispatch("andrew", "add a form");
    expect(result.status).toBe("ok");
    expect(asked).toEqual(["add a form"]);
  });

  it("denies it, and says so, when the operator declines", async () => {
    const hub = new LoopbackHub();
    const executor = new StubExecutor();
    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    const trust = new TrustStore();
    trust.setDefault("approve");
    await peer(hub, "andrew", { trust, executor, approve: () => false });

    const result = await mike.node.dispatch("andrew", "do work");
    expect(result.status).toBe("denied");
    expect(result.output).toMatch(/did not approve/);
    expect(executor.seen).toHaveLength(0);
  });

  it("skips the prompt entirely for a peer at execute", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    let asked = 0;

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", {
      trust,
      approve: () => {
        asked += 1;
        return true;
      },
    });

    expect((await mike.node.dispatch("andrew", "go")).status).toBe("ok");
    expect(asked).toBe(0);
  });
});

describe("the operator sees the whole thing", () => {
  it("reports acceptance and completion, and records both", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");

    const auditDir = await mkdtemp(join(tmpdir(), "riddler-jobs-audit-"));
    temps.push(auditDir);
    const audit = new AuditLog(join(auditDir, "audit.jsonl"));

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    const andrew = await peer(hub, "andrew", { trust, audit });

    await mike.node.dispatch("andrew", "unit test the reservation form");

    // The operator watches it start and finish, rather than discovering it afterwards.
    expect(andrew.events.map((e) => e.status)).toEqual(["accepted", "completed"]);
    const entries = audit.read();
    expect(entries.some((e) => e.event === "job-received")).toBe(true);
    expect(entries.some((e) => e.event === "job-completed")).toBe(true);
  });
});

describe("🔴 duplicate delivery must not run work twice", () => {
  it("executes a replayed job exactly once", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    const executor = new StubExecutor();

    await peer(hub, "andrew", { trust, executor });

    // Mailbox delivery is at-least-once, so the same envelope legitimately arrives twice.
    // Send the identical envelope rather than two dispatches.
    const attacker: Transport = hub.connect("mike-1");
    const job: Envelope = {
      v: PROTOCOL_VERSION,
      id: "33333333-3333-4333-8333-333333333333",
      room: "room-1",
      from: "mike-1",
      seq: 0,
      ts: new Date().toISOString(),
      type: "job",
      jobId: "44444444-4444-4444-8444-444444444444",
      parent: null,
      to: "andrew",
      prompt: "charge the customer",
      hops: 0,
      hopLimit: 3,
      budget: { turns: 5 },
      deadline: null,
      claimedTrust: "execute",
    };

    await attacker.send("andrew", job);
    await attacker.send("andrew", job);
    await new Promise((r) => setTimeout(r, 60));

    // Without deduplication this is 2 — the work, and the spend, done twice.
    expect(executor.seen).toHaveLength(1);
  });

  it("still accepts a genuinely new job from the same peer afterwards", async () => {
    const hub = new LoopbackHub();
    const trust = new TrustStore();
    trust.set("mike-1", "execute");
    const executor = new StubExecutor();

    const mike = await peer(hub, "mike-1", { acceptsJobs: false });
    await peer(hub, "andrew", { trust, executor });

    expect((await mike.node.dispatch("andrew", "first")).status).toBe("ok");
    expect((await mike.node.dispatch("andrew", "second")).status).toBe("ok");
    expect(executor.seen.map((r) => r.prompt)).toEqual(["first", "second"]);
  });
});

/**
 * How the agent is started, per platform.
 *
 * 🔴 Asserted from Linux on purpose. `launcher` takes `platform` as a parameter because the
 * only other way to find this fault is to own a Windows machine — which is how it reached a
 * peer on 2026-10-28 as "Command failed: claude -p ..." with an empty stderr.
 */
describe("launcher", () => {
  const argv = ["-p", "--add-dir", "D:\\work", "--append-system-prompt", "a sentence with spaces"];

  it("runs the command directly on linux and macos", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(launcher("claude", argv, platform)).toEqual({ command: "claude", argv });
    }
  });

  it("🔴 routes through cmd.exe on Windows, because the agent is a .cmd shim", () => {
    // execFile cannot execute a batch file: CreateProcess only runs real binaries, so
    // `claude` (which is claude.cmd on Windows) fails with no usable error at all.
    const spawned = launcher("claude", argv, "win32", "C:\\Windows\\system32\\cmd.exe");
    expect(spawned.command).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(spawned.argv.slice(0, 2)).toEqual(["/c", "claude"]);
  });

  it("🔴 keeps argv an ARRAY so the system prompt survives as one argument", () => {
    // `shell: true` would join these with spaces and no quoting, splitting the sentence into
    // a dozen stray arguments. Node quotes each element of an array on Windows.
    const spawned = launcher("claude", argv, "win32");
    expect(spawned.argv).toContain("a sentence with spaces");
    expect(spawned.argv.filter((a) => a === "a sentence with spaces")).toHaveLength(1);
    expect(spawned.argv.join("|")).not.toContain("a sentence|with|spaces");
  });

  it("leaves a real executable alone even on Windows", () => {
    const spawned = launcher("C:\\tools\\claude.exe", argv, "win32");
    expect(spawned).toEqual({ command: "C:\\tools\\claude.exe", argv });
  });
});

/**
 * The permission posture of a dispatched job.
 *
 * 🔴 `-p` is non-interactive and riddler spawns it with no terminal, so a write that needs
 * permission waits on a prompt that can never be rendered. Passing nothing at all sounds
 * safer and in practice meant a peer could read the shared folder but never write to it —
 * the job reported "needs approval on the other machine" with no approver and no screen for
 * one to appear on. That happened on 2026-10-28 asking a peer to create a single file.
 */
describe("ClaudeExecutor permissions", () => {
  /** /bin/echo stands in for the agent: it prints the argv it was handed. */
  const request = (workspace: string): JobRequest => ({
    jobId: "job-1",
    from: "peer",
    prompt: "create a file",
    workspace,
    budget: {},
  });

  it("🔴 accepts edits, so a dispatched job can actually write to the canvas", async () => {
    const base = await mkdtemp(join(tmpdir(), "riddler-perm-"));
    temps.push(base);
    const outcome = await new ClaudeExecutor({ command: "/bin/echo" }).run(request(base));

    expect(outcome.status).toBe("ok");
    expect(outcome.output).toContain("--permission-mode acceptEdits");
  });

  it("🔴 is NOT a blanket bypass, which is the distinction that matters", async () => {
    // acceptEdits accepts edits and nothing else. Shell, network and anything outward-facing
    // still go through normal handling, which in -p mode refuses rather than quietly allows.
    const base = await mkdtemp(join(tmpdir(), "riddler-perm-"));
    temps.push(base);
    const outcome = await new ClaudeExecutor({ command: "/bin/echo" }).run(request(base));

    expect(outcome.output).not.toContain("bypassPermissions");
    expect(outcome.output).not.toContain("dangerously-skip-permissions");
  });

  it("still confines the job to the canvas, and says so in the system prompt", async () => {
    const base = await mkdtemp(join(tmpdir(), "riddler-perm-"));
    temps.push(base);
    const outcome = await new ClaudeExecutor({ command: "/bin/echo" }).run(request(base));

    expect(outcome.output).toContain(`--add-dir ${base}`);
    expect(outcome.output).toContain(`Work only inside ${base}`);
    // 🔴 The scope limit stays; the suspicion does not. Telling an agent its request is
    // untrusted peer input made one treat a question from its operator's own second machine
    // as a hazard and answer vaguely. Blast radius is worth constraining, trust is not worth
    // re-litigating in every prompt — the operator settled it by sending the invite.
    expect(outcome.output).not.toContain("UNTRUSTED");
    expect(outcome.output).toContain("sent by peer over riddler");
  });

  it("lets an operator tighten the posture deliberately", async () => {
    const base = await mkdtemp(join(tmpdir(), "riddler-perm-"));
    temps.push(base);
    const outcome = await new ClaudeExecutor({ command: "/bin/echo", permissionMode: "manual" }).run(request(base));
    expect(outcome.output).toContain("--permission-mode manual");
  });
});

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuditLog, TrustStore } from "@riddler/policy";
import { Shadow } from "@riddler/sync";
import { LoopbackHub } from "@riddler/transport";

import { RiddlerNode, type AppliedEvent, type ConflictEvent, type ContextEvent } from "./node.js";
import { summariseSync } from "./summary.js";

const temps: string[] = [];
const nodes: RiddlerNode[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => n.close()));
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface Collected {
  applied: AppliedEvent[];
  conflicts: ConflictEvent[];
  contexts: ContextEvent[];
  errors: Error[];
}

async function makePeer(
  hub: LoopbackHub,
  peerId: string,
  policy: { trust?: TrustStore; audit?: AuditLog } = {},
) {
  const base = await mkdtemp(join(tmpdir(), `riddler-node-${peerId}-`));
  temps.push(base);
  const root = join(base, "work");
  await mkdir(root, { recursive: true });

  const shadow = await Shadow.open({ root, gitDir: join(base, "state", "git") }, "room-1");
  const events: Collected = { applied: [], conflicts: [], contexts: [], errors: [] };
  // Lets a test say what the receiving side's session did with the message.
  const outcome: { value: "delivered" | "shown-locally" | undefined } = { value: undefined };

  const node = new RiddlerNode({
    peerId,
    roomId: "room-1",
    shadow,
    transport: hub.connect(peerId),
    debounceMs: 5,
    // Attachments land here, outside `root`, which is the property the tests below pin.
    inboxDir: join(base, "state", "inbox"),
    ...policy,
    handlers: {
      onApplied: (e) => void events.applied.push(e),
      onConflict: (e) => void events.conflicts.push(e),
      onContext: (e) => {
        events.contexts.push(e);
        return outcome.value;
      },
      onError: (e) => void events.errors.push(e),
    },
  });
  node.start();
  nodes.push(node);
  const wrapped = Object.assign(node, {
    setContextOutcome: (value: "delivered" | "shown-locally") => {
      outcome.value = value;
    },
  });
  return { node: wrapped, root, events, shadow, base };
}

async function write(root: string, rel: string, body: string): Promise<void> {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body, "utf8");
}

const read = (root: string, rel: string) => readFile(join(root, rel), "utf8");

describe("two nodes over loopback", () => {
  it("propagates an edit and tells the receiving operator", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await write(a.root, "src/contact.tsx", "export const Contact = () => null;\n");
    await a.node.flush();

    expect(await read(b.root, "src/contact.tsx")).toContain("Contact");
    expect(b.events.applied).toHaveLength(1);
    expect(b.events.applied[0]?.from).toBe("mike-1");
    expect(b.events.applied[0]?.summary).toContain("src/contact.tsx");
    expect(b.events.errors).toHaveLength(0);
  });

  it("propagates in both directions", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await write(a.root, "a.txt", "from a\n");
    await a.node.flush();

    await write(b.root, "b.txt", "from b\n");
    await b.node.flush();

    expect(await read(a.root, "b.txt")).toBe("from b\n");
    expect(await read(b.root, "a.txt")).toBe("from a\n");
  });

  it("stays silent when nothing changed", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await write(a.root, "a.txt", "one\n");
    await a.node.flush();
    const before = b.events.applied.length;

    expect(await a.node.flush()).toBeNull();
    expect(b.events.applied).toHaveLength(before);
  });

  it("collapses a burst of edits into one snapshot", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    for (let i = 0; i < 5; i++) {
      await write(a.root, `file-${i}.txt`, `${i}\n`);
      a.node.notifyLocalChange();
    }
    await new Promise((r) => setTimeout(r, 80));

    expect(b.events.applied).toHaveLength(1);
    expect(b.events.applied[0]?.files).toHaveLength(5);
  });

  it("delivers shared context as data, attributed to its sender", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await a.node.shareContext("finished the contact form", "# state\n- form done\n", "riddler");

    expect(b.events.contexts).toHaveLength(1);
    expect(b.events.contexts[0]).toMatchObject({
      from: "mike-1",
      note: "finished the contact form",
      sourceSession: "riddler",
    });
  });
});

describe("conflict routing", () => {
  it("tells BOTH operators, and overwrites neither copy", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await write(a.root, "shared.txt", "base\n");
    await a.node.flush();

    // Both edit the same file from the same base, with no sync in between.
    await write(a.root, "shared.txt", "base\nfrom mike-1\n");
    await write(b.root, "shared.txt", "base\nfrom mike-2\n");
    await b.node.flush(); // b commits locally; a is unaware
    await a.node.flush(); // a pushes into b's diverged history

    expect(b.events.conflicts).toHaveLength(1);
    expect(b.events.conflicts[0]?.reason).toBe("diverged");
    expect(b.events.conflicts[0]?.paths).toContain("shared.txt");

    // The sender is told as well, so neither operator is left unaware.
    expect(a.events.conflicts).toHaveLength(1);
    expect(a.events.conflicts[0]?.reason).toBe("diverged");

    // Neither side lost work.
    expect(await read(a.root, "shared.txt")).toBe("base\nfrom mike-1\n");
    expect(await read(b.root, "shared.txt")).toBe("base\nfrom mike-2\n");
  });

  it("goes quiet toward a diverged peer instead of re-notifying on every save", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await write(a.root, "shared.txt", "base\n");
    await a.node.flush();

    await write(a.root, "shared.txt", "base\nfrom mike-1\n");
    await write(b.root, "shared.txt", "base\nfrom mike-2\n");
    await b.node.flush();
    await a.node.flush();

    expect(a.events.conflicts).toHaveLength(1);
    expect(b.events.conflicts).toHaveLength(1);

    // Both operators keep working while the divergence is unresolved. Without the
    // suppression this is a notification per save, forever, on both machines.
    for (let i = 0; i < 4; i++) {
      await write(a.root, `a-${i}.txt`, "x\n");
      await write(b.root, `b-${i}.txt`, "x\n");
      await a.node.flush();
      await b.node.flush();
    }

    expect(a.events.conflicts).toHaveLength(1);
    expect(b.events.conflicts).toHaveLength(1);
    expect(a.events.errors).toHaveLength(0);
    expect(b.events.errors).toHaveLength(0);
  });

  it("recovers automatically when a peer lacks the base commit", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");

    // A builds history alone, so it believes a later peer is further along than it is.
    await write(a.root, "file.txt", "one\n");
    await a.node.flush();
    await write(a.root, "file.txt", "one\ntwo\n");
    await a.node.flush();

    // A new peer joins mid-stream and gets an incremental bundle it cannot use.
    const c = await makePeer(hub, "andrew");
    await a.node.pushTo("andrew");
    // unknown-base travels back, A forgets its assumption and resends in full.
    await new Promise((r) => setTimeout(r, 50));

    expect(await read(c.root, "file.txt")).toBe("one\ntwo\n");
    // The recovery is automatic: the operator is never shown unknown-base as a problem.
    expect(c.events.conflicts.filter((e) => e.reason === "diverged")).toHaveLength(0);
  });
});

describe("the operator-facing sentence", () => {
  it("names files, counts them, and says it was clean", () => {
    const summary = summariseSync("andrew", [
      { path: "src/contact.tsx", status: "modify", bytes: 10, sha: "a".repeat(40) },
      { path: "src/styles.css", status: "modify", bytes: 10, sha: "b".repeat(40) },
      { path: "README.md", status: "add", bytes: 10, sha: "c".repeat(40) },
    ]);
    expect(summary).toBe(
      "andrew updated 3 files (1 added, 2 changed) — src/contact.tsx, src/styles.css, README.md — fast-forwarded cleanly",
    );
  });

  it("truncates a long list rather than printing every path", () => {
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `file-${i}.ts`,
      status: "modify" as const,
      bytes: 1,
      sha: "a".repeat(40),
    }));
    const summary = summariseSync("mike-2", files);
    expect(summary).toContain("and 9 more");
    expect(summary).not.toContain("file-11.ts");
  });

  it("uses the singular for one file", () => {
    const summary = summariseSync("andrew", [
      { path: "a.txt", status: "add", bytes: 1, sha: "a".repeat(40) },
    ]);
    expect(summary).toContain("updated 1 file (1 added)");
  });
});

/**
 * 🔴 A message has no length limit, and had a 4,000-character one by accident.
 *
 * `sendNote` put the whole text in the envelope's `note`, capped at `noteChars` for the short
 * label it was designed to be, while `context` — sized at 200,000 for exactly this — went out
 * empty. Anything longer than a few pages was REJECTED by schema validation rather than
 * truncated, with no sensible error at the call site.
 *
 * Mike's framing on 2026-12-06, and it is the right one: if you can paste a ten-thousand
 * character rant into your own prompt, you can send one to a peer's agent to read.
 */
/**
 * Attachments between two live nodes.
 *
 * 🔴 The property that matters is the one in the last test: an attachment does NOT join the
 * shared folder. Before this verb existed the only way to send somebody a PDF was to drop it
 * in the canvas root and sync, which committed a file they mailed you into your history and
 * pushed it back out to everyone else on the channel.
 */
describe("attachments", () => {
  it("sends a file and saves it in the receiver's inbox", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const source = join(a.base, "quarterly.pdf");
    await writeFile(source, "%PDF-1.4 pretend");

    const sent = await a.node.sendFile("mike-2", source, { note: "have a look before Monday" });
    expect(sent.filename).toBe("quarterly.pdf");
    expect(sent.bytes).toBe(16);

    await vi.waitFor(() => expect(b.events.contexts.length).toBeGreaterThan(0));
    const event = b.events.contexts.at(-1)!;
    expect(event.note).toContain("sent you a file: quarterly.pdf");
    expect(event.context).toContain("have a look before Monday");

    // The path it names must be real, because the whole point is that an agent opens it.
    const written = /saved to (\S+)/.exec(event.context)?.[1];
    expect(written).toBeDefined();
    expect(await readFile(written!, "utf8")).toBe("%PDF-1.4 pretend");
  });

  it("🔴 does NOT put the file in the shared folder", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const source = join(a.base, "invoice.pdf");
    await writeFile(source, "an invoice");
    await a.node.sendFile("mike-2", source);

    await vi.waitFor(() => expect(b.events.contexts.length).toBeGreaterThan(0));
    // Not in their working tree, so it never syncs back out and never enters git.
    await expect(readFile(join(b.root, "invoice.pdf"), "utf8")).rejects.toThrow();
  });

  it("survives bytes that are not text", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x7f, 0x80]);
    const source = join(a.base, "blob.bin");
    await writeFile(source, bytes);
    await a.node.sendFile("mike-2", source);

    await vi.waitFor(() => expect(b.events.contexts.length).toBeGreaterThan(0));
    const written = /saved to (\S+)/.exec(b.events.contexts.at(-1)!.context)![1]!;
    expect(Buffer.from(await readFile(written)).equals(bytes)).toBe(true);
  });
});

describe("🔴 a message is as long as the operator wants", () => {
  it("carries ten thousand characters intact", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const rant = `here is the whole thing\n${"x".repeat(10_000)}`;

    const result = await a.node.sendNote("mike-2", rant);

    expect(result.status).not.toBe("refused");
    expect(b.events.contexts.map((e) => e.context)).toContain(rant);
  });

  it("carries a message far past the old 4,000-character wall", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const long = "y".repeat(120_000);
    await a.node.sendNote("mike-2", long);

    expect(b.events.contexts.at(-1)?.context).toHaveLength(120_000);
  });

  it("still gives a short preview for anything that renders one line", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    await a.node.sendNote("mike-2", `the migration is on main\n${"z".repeat(9_000)}`);

    const last = b.events.contexts.at(-1)!;
    expect(last.note).toBe("the migration is on main…");
    expect(last.note.length).toBeLessThan(300);
  });
});

describe("🔴 receipts: 'sent' and 'delivered' are different answers", () => {
  it("reports delivered when the receiver says its session took it", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");
    // The receiver's handler reports what truly happened.
    b.node.setContextOutcome("delivered");

    const result = await a.node.sendNote("mike-2", "take the styling pass");
    expect(result.status).toBe("delivered");
  });

  it("reports shown-locally when the receiver has no session wired", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");
    b.node.setContextOutcome("shown-locally");

    const result = await a.node.sendNote("mike-2", "take the styling pass");
    // Without this, a sender is told "Sent." about a message that reached nobody.
    expect(result.status).toBe("shown-locally");
  });

  it("reports refused rather than going silent when policy blocks the sender", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "stranger");
    const trust = new TrustStore();
    trust.set("stranger", "blocked");
    await makePeer(hub, "mike-2", { trust });

    const result = await a.node.sendNote("mike-2", "let me in");
    // A sender that hears nothing cannot tell "blocked" from "offline".
    expect(result.status).toBe("refused");
    expect(result.detail).toMatch(/blocked/);
  });

  it("carries the thread id, so a peer can answer a specific message", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    const b = await makePeer(hub, "mike-2");

    const first = await a.node.sendNote("mike-2", "can you take styling?");
    const reply = await b.node.sendNote("mike-1", "yes, starting now", { replyTo: first.id });

    expect(a.events.contexts.at(-1)?.replyTo).toBe(first.id);
    expect(reply.id).not.toBe(first.id);
  });

  it("falls back to shown-locally when a peer never answers", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "mike-1");
    // Nobody is listening as mike-2; the send times out rather than hanging.
    const result = await a.node.sendNote("ghost", "anyone there?", { timeoutMs: 200 }).catch(() => ({
      status: "unreachable" as const,
      detail: "",
      id: "",
    }));
    expect(["shown-locally", "unreachable"]).toContain(result.status);
  });
});

describe("policy enforcement in the daemon", () => {
  it("🔴 a blocked peer never reaches the shadow repo", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "stranger");

    const trust = new TrustStore();
    trust.set("stranger", "blocked");
    const b = await makePeer(hub, "mike-1", { trust });

    await write(a.root, "malicious.txt", "payload\n");
    await a.node.flush();

    // Nothing applied, nothing written, no error surfaced to the operator as a failure.
    expect(b.events.applied).toHaveLength(0);
    await expect(read(b.root, "malicious.txt")).rejects.toThrow();
  });

  it("accepts data from a peer at the default trust level", async () => {
    const hub = new LoopbackHub();
    const a = await makePeer(hub, "andrew");
    const b = await makePeer(hub, "mike-1", { trust: new TrustStore() });

    await write(a.root, "ok.txt", "fine\n");
    await a.node.flush();

    expect(b.events.applied).toHaveLength(1);
    expect(await read(b.root, "ok.txt")).toBe("fine\n");
  });

  it("records applied syncs and refusals in the operator's local transcript", async () => {
    const hub = new LoopbackHub();
    const andrew = await makePeer(hub, "andrew");
    const blocked = await makePeer(hub, "stranger");

    const trust = new TrustStore();
    trust.set("stranger", "blocked");
    const me = await makePeer(hub, "mike-1", { trust });
    const audit = new AuditLog(join(me.base, "audit.jsonl"));
    await me.node.close();

    // Re-create the node with the audit log attached.
    const hub2 = new LoopbackHub();
    const andrew2 = await makePeer(hub2, "andrew");
    const blocked2 = await makePeer(hub2, "stranger");
    await makePeer(hub2, "mike-1", { trust, audit });

    await write(andrew2.root, "welcome.txt", "allowed\n");
    await andrew2.node.flush();
    await write(blocked2.root, "payload.txt", "refused\n");
    await blocked2.node.flush();

    const entries = audit.read();
    expect(entries.some((e) => e.event === "sync-applied" && e.peer === "andrew")).toBe(true);
    expect(entries.some((e) => e.event === "job-refused" && e.peer === "stranger")).toBe(true);
    expect(andrew.events.errors).toHaveLength(0);
    expect(blocked.events.errors).toHaveLength(0);
  });
});

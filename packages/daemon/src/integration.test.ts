/**
 * End-to-end: shadow repo → node → MLS → transport, with nothing stubbed but the network.
 *
 * These are the tests that would catch a layer being wired up wrongly, which unit tests by
 * construction cannot.
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { EncryptedTransport, GroupCrypto, createIdentity, type Identity } from "@riddler/crypto";
import type { Envelope } from "@riddler/protocol";
import { Shadow } from "@riddler/sync";
import { LoopbackHub, type Transport } from "@riddler/transport";

import { RiddlerNode, type AppliedEvent, type ConflictEvent, type ContextEvent } from "./node.js";

const temps: string[] = [];
const nodes: RiddlerNode[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => n.close()));
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function write(root: string, rel: string, body: string): Promise<void> {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body, "utf8");
}

const read = (root: string, rel: string) => readFile(join(root, rel), "utf8");

interface Peer {
  id: string;
  root: string;
  node: RiddlerNode;
  applied: AppliedEvent[];
  conflicts: ConflictEvent[];
  contexts: ContextEvent[];
  errors: string[];
}

/** A peer whose transport is wrapped in MLS, exactly as production would run it. */
async function securePeer(hub: LoopbackHub, id: string, crypto: GroupCrypto): Promise<Peer> {
  const base = await mkdtemp(join(tmpdir(), `riddler-e2e-${id}-`));
  temps.push(base);
  const root = join(base, "work");
  await mkdir(root, { recursive: true });

  const shadow = await Shadow.open({ root, gitDir: join(base, "state", "git") }, "room-1");
  const applied: AppliedEvent[] = [];
  const conflicts: ConflictEvent[] = [];
  const contexts: ContextEvent[] = [];
  const errors: string[] = [];

  const transport: Transport = new EncryptedTransport({
    inner: hub.connect(id),
    crypto,
    roomId: "room-1",
    onUndecryptable: (from, reason) => void errors.push(`${from}: ${reason}`),
  });

  const node = new RiddlerNode({
    peerId: id,
    roomId: "room-1",
    shadow,
    transport,
    debounceMs: 5,
    handlers: {
      onApplied: (e) => void applied.push(e),
      onConflict: (e) => void conflicts.push(e),
      onContext: (e) => void contexts.push(e),
      onError: (e) => void errors.push(e.message),
    },
  });
  node.start();
  nodes.push(node);
  return { id, root, node, applied, conflicts, contexts, errors };
}

/** Builds an n-member MLS group, returning one GroupCrypto per member. */
async function group(ids: string[]): Promise<{ cryptos: GroupCrypto[]; identities: Identity[] }> {
  const identities = await Promise.all(ids.map((id) => createIdentity(id)));
  const canvas = await GroupCrypto.createGroup("room-1", identities[0]!);
  const cryptos = [canvas];

  for (let i = 1; i < identities.length; i++) {
    const { commit, welcome } = await canvas.addMember(identities[i]!.publicPackage);
    // Existing members apply the commit so everyone lands on the same epoch.
    for (const existing of cryptos.slice(1)) await existing.applyCommit(commit);
    cryptos.push(await GroupCrypto.joinGroup(welcome, identities[i]!));
  }
  return { cryptos, identities };
}

describe("two peers over an encrypted channel", () => {
  it("syncs a real file end to end", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2"]);
    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);

    await write(a.root, "src/contact.tsx", "export const Contact = () => <form/>;\n");
    await a.node.flush();

    expect(await read(b.root, "src/contact.tsx")).toContain("Contact");
    expect(b.applied[0]?.summary).toContain("src/contact.tsx");
    expect([...a.errors, ...b.errors]).toEqual([]);
  }, 60_000);

  it("🔴 puts nothing but ciphertext on the wire", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2"]);

    // Tap the transport underneath the encryption, which is all a server would ever see.
    const seen: Envelope[] = [];
    const tap = hub.connect("observer");
    tap.onEnvelope((_from, envelope) => void seen.push(envelope));

    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    await securePeer(hub, "mike-2", cryptos[1]!);

    const secret = "DATABASE_URL=postgres://admin:hunter2@db/prod";
    await write(a.root, "config.ts", `export const url = "${secret}";\n`);
    await a.node.flush();

    expect(seen.length).toBeGreaterThan(0);
    for (const envelope of seen) {
      // Every observable frame is sealed, and reveals neither the payload nor the filename.
      expect(envelope.type).toBe("sealed");
      const asJson = JSON.stringify(envelope);
      expect(asJson).not.toContain(secret);
      expect(asJson).not.toContain("hunter2");
      expect(asJson).not.toContain("config.ts");
    }
  }, 60_000);

  it("refuses an unencrypted envelope rather than processing it", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2"]);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);

    // An attacker on the signalling path tries to downgrade.
    const attacker = hub.connect("mike-1");
    await attacker.send("mike-2", {
      v: 1,
      id: "11111111-1111-4111-8111-111111111111",
      room: "room-1",
      from: "mike-1",
      seq: 0,
      ts: new Date().toISOString(),
      type: "presence",
      state: "online",
    });

    expect(b.errors.some((e) => /refused an unencrypted/.test(e))).toBe(true);
  }, 60_000);

  it("still reports a conflict correctly through encryption", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2"]);
    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);

    await write(a.root, "shared.txt", "base\n");
    await a.node.flush();

    await write(a.root, "shared.txt", "base\nfrom mike-1\n");
    await write(b.root, "shared.txt", "base\nfrom mike-2\n");
    await b.node.flush();
    await a.node.flush();

    expect(b.conflicts[0]?.reason).toBe("diverged");
    expect(await read(b.root, "shared.txt")).toBe("base\nfrom mike-2\n");
  }, 60_000);
});

describe("three peers — the moat", () => {
  it("syncs work from the canvas to both satellites", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2", "andrew"]);
    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);
    const c = await securePeer(hub, "andrew", cryptos[2]!);

    await write(a.root, "index.html", "<h1>Reservations</h1>\n");
    await a.node.flush();

    expect(await read(b.root, "index.html")).toContain("Reservations");
    expect(await read(c.root, "index.html")).toContain("Reservations");
    expect([...a.errors, ...b.errors, ...c.errors]).toEqual([]);
  }, 90_000);

  it("carries a satellite's work back to the canvas and across to the other peer", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2", "andrew"]);
    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);
    const c = await securePeer(hub, "andrew", cryptos[2]!);

    await write(a.root, "index.html", "<h1>Site</h1>\n");
    await a.node.flush();

    // Andrew adds the reservation form; it must reach mike-1 and mike-2.
    await write(c.root, "reservations.tsx", "export const Reservations = () => null;\n");
    await c.node.flush();

    expect(await read(a.root, "reservations.tsx")).toContain("Reservations");
    expect(await read(b.root, "reservations.tsx")).toContain("Reservations");
    expect(a.applied.some((e) => e.from === "andrew")).toBe(true);
  }, 90_000);

  it("shares context to the whole group with a single seal", async () => {
    const hub = new LoopbackHub();
    const { cryptos } = await group(["mike-1", "mike-2", "andrew"]);
    const a = await securePeer(hub, "mike-1", cryptos[0]!);
    const b = await securePeer(hub, "mike-2", cryptos[1]!);
    const c = await securePeer(hub, "andrew", cryptos[2]!);

    await a.node.shareContext("finished the contact form", "# state\n- contact form done\n", "riddler");

    // One MLS seal reached both satellites - the reason MLS beats pairwise fan-out.
    for (const peer of [b, c]) {
      expect(peer.contexts).toHaveLength(1);
      expect(peer.contexts[0]).toMatchObject({
        from: "mike-1",
        note: "finished the contact form",
        sourceSession: "riddler",
      });
      expect(peer.contexts[0]?.context).toContain("contact form done");
    }
    expect([...a.errors, ...b.errors, ...c.errors]).toEqual([]);
  }, 90_000);
});

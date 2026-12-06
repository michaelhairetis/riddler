/**
 * What a third party sees on the wire.
 *
 * 🔴 THIS IS THE TEST FOR THE CLAIM THE WHOLE PROJECT RESTS ON. The website says the server
 * relays ciphertext it has no key for; the npm page and the README say the same. Until
 * 2026-12-06 that was false in both runtime entry points — `EncryptedTransport` existed, was
 * tested, and was wired into nothing but `riddler demo`, so a relayed message was plaintext
 * to the server that relayed it.
 *
 * Nothing in the suite caught it, because every crypto test called `seal` and `open`
 * directly and every integration test checked invites and joins. Both halves passed while
 * the product shipped unencrypted. So this file asserts the property from the outside: it
 * records every byte that crosses the transport and looks for the operator's own words in
 * it.
 *
 * If this ever fails, do not relax the assertion. It means riddler is sending plaintext.
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, type Envelope } from "@riddler/protocol";
import { LoopbackHub } from "@riddler/transport";
import type { EnvelopeHandler, PeerId, Transport } from "@riddler/transport";

import { EncryptedTransport } from "./encrypted-transport.js";
import { GroupSession, type HandshakeKind } from "./session.js";

const SECRET = "the stripe key is sk_live_do_not_log_this";

/** Wraps a transport and keeps a copy of everything that goes out. */
class Tap implements Transport {
  readonly sent: Envelope[] = [];
  constructor(private readonly inner: Transport) {}
  get self(): PeerId {
    return this.inner.self;
  }
  peers(): PeerId[] {
    return this.inner.peers();
  }
  onEnvelope(handler: EnvelopeHandler): void {
    this.inner.onEnvelope(handler);
  }
  async send(to: PeerId, envelope: Envelope): Promise<void> {
    this.sent.push(envelope);
    await this.inner.send(to, envelope);
  }
  async broadcast(envelope: Envelope): Promise<{ to: PeerId; error: Error }[]> {
    this.sent.push(envelope);
    return await this.inner.broadcast(envelope);
  }
  async close(): Promise<void> {
    await this.inner.close();
  }
}

function note(from: string, text: string): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: "room-1",
    from,
    seq: 0,
    ts: new Date().toISOString(),
    type: "context-bundle",
    note: text,
    context: text,
    sourceSession: null,
    replyTo: null,
  };
}

describe("what crosses the wire", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "riddler-wire-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function channel() {
    const hub = new LoopbackHub();
    const published = new Map<string, Uint8Array>();
    const sessions = new Map<string, GroupSession>();
    const taps = new Map<string, Tap>();
    const secured = new Map<string, EncryptedTransport>();

    for (const [peerId, isCanvas] of [
      ["priya", true],
      ["marcus", false],
    ] as const) {
      const tap = new Tap(hub.connect(peerId));
      taps.set(peerId, tap);

      const session = await GroupSession.open({
        roomId: "room-1",
        selfId: peerId,
        isCanvas,
        stateDir: join(dir, peerId),
        keyPackageFor: async (peer) => {
          const bytes = published.get(peer);
          if (bytes === undefined) throw new Error(`no key package for ${peer}`);
          return bytes;
        },
        publishKeyPackage: async (bytes) => void published.set(peerId, bytes),
        sendHandshake: async (to, kind, payload, epoch) => {
          const envelope = handshake(peerId, kind, payload, epoch);
          const transport = secured.get(peerId);
          if (transport === undefined) return;
          if (to === null) await transport.broadcast(envelope);
          else await transport.send(to, envelope).catch(() => undefined);
        },
      });
      sessions.set(peerId, session);

      secured.set(
        peerId,
        new EncryptedTransport({
          inner: tap,
          crypto: () => session.groupCrypto,
          roomId: "room-1",
          whenReady: session.whenReady,
          onHandshake: (from, kind, payload) => session.onHandshake(from, kind, payload),
        }),
      );
    }

    await sessions.get("priya")!.onPeerConnected("marcus");
    return { taps, secured };
  }

  it("🔴 never puts the operator's words on the wire", async () => {
    const { taps, secured } = await channel();

    const arrived: string[] = [];
    secured.get("marcus")!.onEnvelope((_from, envelope) => {
      if (envelope.type === "context-bundle") arrived.push(envelope.note);
    });

    await secured.get("priya")!.send("marcus", note("priya", SECRET));

    // It got there, decrypted.
    expect(arrived).toEqual([SECRET]);

    // And nothing that crossed contains it. This is the claim, asserted against bytes.
    const wire = JSON.stringify([...taps.values()].flatMap((t) => t.sent));
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain("sk_live");
    expect(wire).not.toContain("stripe");
  }, 40_000);

  it("🔴 puts no readable envelope type on the wire either", async () => {
    const { taps, secured } = await channel();
    await secured.get("priya")!.send("marcus", note("priya", SECRET));

    // Only two shapes are allowed out: sealed traffic, and the MLS handshake that cannot be
    // sealed because it is what admits a peer who cannot yet decrypt.
    for (const tap of taps.values()) {
      for (const envelope of tap.sent) {
        expect(["sealed", "mls-handshake"]).toContain(envelope.type);
      }
    }
    // And a sealed envelope leaks nothing about what it carries beyond routing.
    const sealed = [...taps.values()].flatMap((t) => t.sent).filter((e) => e.type === "sealed");
    expect(sealed.length).toBeGreaterThan(0);
    for (const envelope of sealed) {
      expect(Object.keys(envelope).sort()).toEqual(
        ["epoch", "from", "id", "payload", "room", "seq", "ts", "type", "v"].sort(),
      );
    }
  }, 40_000);

  it("🔴 the welcome on the wire is MLS-encrypted, not a plaintext group key", async () => {
    // A welcome travels unsealed by necessity. That is only acceptable because MLS has
    // already encrypted it to the joiner's published key package — if it ever carried
    // anything readable, every channel would be openable by the server.
    const { taps } = await channel();
    const welcomes = [...taps.values()]
      .flatMap((t) => t.sent)
      .filter((e) => e.type === "mls-handshake" && e.kind === "welcome");
    expect(welcomes).toHaveLength(1);

    const payload = Buffer.from((welcomes[0] as { payload: string }).payload, "base64").toString("utf8");
    expect(payload).not.toContain("room-1");
    expect(payload).not.toContain("priya");
    expect(payload).not.toContain("marcus");
  }, 40_000);

  it("refuses an unencrypted envelope arriving on an encrypted channel", async () => {
    // A downgrade attempt, or a peer on an older build. Either way it must not be processed
    // as though it had been authenticated.
    const { secured } = await channel();
    const refusals: string[] = [];
    const marcus = secured.get("marcus")!;
    const delivered: Envelope[] = [];
    marcus.onEnvelope((_f, e) => void delivered.push(e));

    const transport = new EncryptedTransport({
      inner: new Tap({
        self: "x",
        peers: () => [],
        onEnvelope: () => undefined,
        send: async () => undefined,
        broadcast: async () => [],
        close: async () => undefined,
      }),
      crypto: () => null,
      roomId: "room-1",
      whenReady: Promise.resolve(),
      onUndecryptable: (_from, reason) => void refusals.push(reason),
    });
    // Reach the private receive path the way the inner transport would.
    await (transport as unknown as { receive(f: string, e: Envelope): Promise<void> }).receive(
      "priya",
      note("priya", SECRET),
    );

    expect(refusals.some((r) => /unencrypted/.test(r))).toBe(true);
    expect(delivered).toHaveLength(0);
  }, 40_000);
});

function handshake(from: string, kind: HandshakeKind, payload: Uint8Array, epoch: number): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: randomUUID(),
    room: "room-1",
    from,
    seq: 0,
    ts: new Date().toISOString(),
    type: "mls-handshake",
    kind,
    payload: Buffer.from(payload).toString("base64"),
    epoch,
  };
}

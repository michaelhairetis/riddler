/**
 * The local outbox — what replaced the server-side mailbox.
 *
 * 🔴 The server stores NOTHING. It used to hold ciphertext for an offline peer in a
 * `mailbox` table; that was removed on 2026-11-14 because it was the only place customer
 * content ever came to rest on our disk, and it is the difference between "we cannot read
 * your work" and "we store nothing at all".
 *
 * A message to a peer who is not connected is therefore queued HERE, on the sender's own
 * machine, and delivered when that peer reappears. Same outcome for the operator; nothing
 * of theirs on our hardware.
 *
 * It is a plain directory of one JSON file per queued envelope. No index, no database, no
 * compaction. Filenames sort chronologically so ordering is the directory listing, and a
 * crash mid-write leaves a file that fails to parse and is discarded rather than a corrupt
 * queue. This also covers the ordinary case the operator notices more often than an absent
 * peer: a dropped wifi connection between two machines that are both switched on.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { roomPaths } from "@riddler/sync";
import { decodeEnvelope, encodeEnvelope, type Envelope } from "@riddler/protocol";
import type { PeerId, Transport } from "@riddler/transport";

interface Queued {
  readonly file: string;
  readonly to: PeerId;
  readonly envelope: Envelope;
  readonly queuedAt: number;
}

export interface OutboxOptions {
  /**
   * Oldest a queued message may get before it is dropped, in ms. Default 30 days.
   *
   * Not a retention policy in the compliance sense — it is the sender's own disk — but a
   * queue that never forgets eventually delivers something absurd, like a sync from six
   * months ago arriving as if it were news.
   */
  maxAgeMs?: number;
  onLog?: (line: string) => void;
}

const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Breaks ties within a millisecond.
 *
 * 🔴 Needed, not belt-and-braces: a burst of file-sync envelopes all land in the same
 * millisecond, and with only a timestamp and a uuid in the name the random uuid decided
 * the order. The queue then delivered a peer's changes shuffled. Caught by
 * "preserves order" — keep that test.
 */
let withinMs = 0;

export class Outbox {
  private readonly dir: string;
  private readonly maxAgeMs: number;

  constructor(
    roomId: string,
    private readonly options: OutboxOptions = {},
    env?: NodeJS.ProcessEnv,
  ) {
    this.dir = roomPaths(roomId, env).outboxDir;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  /** Queues an envelope for a peer who is not reachable right now. */
  enqueue(to: PeerId, envelope: Envelope): void {
    mkdirSync(this.dir, { recursive: true });
    const queuedAt = Date.now();
    // Timestamp, then an in-process counter, then a uuid: lexical sort is chronological,
    // ties inside one millisecond keep their send order, and the uuid keeps the name
    // unique across two processes writing the same room.
    withinMs = (withinMs + 1) % 1_000_000;
    const file = `${String(queuedAt).padStart(14, "0")}-${String(withinMs).padStart(6, "0")}-${randomUUID()}.json`;
    writeFileSync(
      join(this.dir, file),
      JSON.stringify({ to, queuedAt, payload: encodeEnvelope(envelope) }),
      "utf8",
    );
  }

  /** Everything still waiting, oldest first. Unreadable or expired entries are swept. */
  pending(to?: PeerId): Queued[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => n.endsWith(".json")).sort();
    } catch {
      return [];
    }

    const out: Queued[] = [];
    for (const file of names) {
      const path = join(this.dir, file);
      let parsed: { to?: string; queuedAt?: number; payload?: string };
      try {
        parsed = JSON.parse(readFileSync(path, "utf8")) as typeof parsed;
      } catch {
        // A half-written file from a crash. It was never delivered and never will be.
        rmSync(path, { force: true });
        continue;
      }
      if (parsed.to === undefined || parsed.payload === undefined) {
        rmSync(path, { force: true });
        continue;
      }
      const queuedAt = parsed.queuedAt ?? 0;
      // `maxAgeMs: 0` means "keep nothing", which the subtraction alone would not catch
      // for something queued in this same millisecond.
      if (this.maxAgeMs === 0 || Date.now() - queuedAt > this.maxAgeMs) {
        this.options.onLog?.(`outbox: discarding a message for ${parsed.to} queued too long ago`);
        rmSync(path, { force: true });
        continue;
      }
      if (to !== undefined && parsed.to !== to) continue;
      try {
        out.push({ file, to: parsed.to, envelope: decodeEnvelope(parsed.payload), queuedAt });
      } catch {
        rmSync(path, { force: true });
      }
    }
    return out;
  }

  /** How many messages are waiting, for `riddler status`. */
  count(): number {
    return this.pending().length;
  }

  /**
   * How many are waiting for each peer.
   *
   * 🔴 `count()` has carried the comment "for riddler status" since it was written and
   * nothing ever called it, so status could say a peer was offline but not that anything
   * was held for them. That is the half that matters: "not connected" reads as a dead end,
   * "not connected, 3 waiting" says the thing you sent is going to arrive.
   */
  waiting(): Record<PeerId, number> {
    const out: Record<PeerId, number> = {};
    for (const item of this.pending()) out[item.to] = (out[item.to] ?? 0) + 1;
    return out;
  }

  done(file: string): void {
    rmSync(join(this.dir, file), { force: true });
  }
}

/**
 * Wraps a transport so an undeliverable message waits on disk instead of failing.
 *
 * Deliberately a decorator rather than a change to `Node`: every `transport.send` in the
 * daemon gets the behaviour with no call site knowing about it, which is the only way this
 * stays as simple as it reads.
 */
export function withOutbox<T extends Transport>(
  inner: T,
  roomId: string,
  options: OutboxOptions = {},
  env?: NodeJS.ProcessEnv,
): T & { outbox: Outbox; flush(): Promise<number> } {
  const outbox = new Outbox(roomId, options, env);
  let flushing = false;

  async function flush(): Promise<number> {
    // One flush at a time. Two concurrent passes would both read the same file and send
    // it twice — survivable, because envelopes carry an id and the receiver de-duplicates,
    // but there is no reason to generate the duplicates.
    if (flushing) return 0;
    flushing = true;
    try {
      const reachable = new Set(inner.peers());
      let sent = 0;
      for (const item of outbox.pending()) {
        if (!reachable.has(item.to)) continue;
        try {
          await inner.send(item.to, item.envelope);
          outbox.done(item.file);
          sent += 1;
        } catch {
          // Still not reachable. Leave it queued and try again on the next peer change.
          break;
        }
      }
      if (sent > 0) options.onLog?.(`outbox: delivered ${sent} queued message(s)`);
      return sent;
    } finally {
      flushing = false;
    }
  }

  async function send(to: PeerId, envelope: Envelope): Promise<void> {
    if (!inner.peers().includes(to)) {
      outbox.enqueue(to, envelope);
      options.onLog?.(`outbox: ${to} is offline — queued locally, will send when they appear`);
      return;
    }
    try {
      await inner.send(to, envelope);
    } catch {
      // Reachable a moment ago, gone now. Queue rather than surfacing a failure the
      // operator cannot act on.
      outbox.enqueue(to, envelope);
      options.onLog?.(`outbox: ${to} went away mid-send — queued locally`);
    }
  }

  /**
   * 🔴 A Proxy, not a hand-written object literal.
   *
   * The literal version only forwarded the five `Transport` members and silently dropped
   * everything else the concrete transport offers — `HybridTransport.modes()`, which the
   * CLI prints, among them. Delegating everything and overriding one method is both
   * smaller and impossible to get out of step with the interface.
   *
   * Methods are bound to `inner` so their `this` is the real transport, not the proxy.
   */
  const wrapped = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "outbox") return outbox;
      if (prop === "flush") return flush;
      if (prop === "send") return send;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as T & { outbox: Outbox; flush(): Promise<number> };

  // Deliver whatever is waiting as soon as somebody shows up.
  const extras = inner as Transport & {
    onPeersChanged?: (h: (peers: PeerId[]) => void) => void;
    onUndeliverable?: (h: (to: PeerId, envelope: Envelope) => void) => void;
  };
  if (typeof extras.onPeersChanged === "function") {
    extras.onPeersChanged.call(inner, () => void flush());
  }
  // Closes the race the `peers()` check above cannot: the peer was listed when we looked
  // and had gone by the time the frame reached the server. The server stores nothing, so
  // without this the message would simply evaporate.
  if (typeof extras.onUndeliverable === "function") {
    extras.onUndeliverable.call(inner, (to, envelope) => {
      outbox.enqueue(to, envelope);
      options.onLog?.(`outbox: ${to} was gone on arrival — queued locally`);
    });
  }

  return wrapped;
}

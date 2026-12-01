/**
 * Message framing for data channels.
 *
 * 🔴 A riddler envelope can carry an 8 MB base64 git bundle (protocol LIMITS.bundleBytes),
 * and a WebRTC data channel will not take one. libdatachannel's practical ceiling for a
 * single message is far below that, so every envelope is split, numbered and reassembled.
 *
 * Without this, sync works perfectly in every test using the loopback transport and then
 * fails on the first real file of any size.
 */

export const CHUNK_BYTES = 16 * 1024;

export interface Chunk {
  /** Message id, so interleaved messages reassemble correctly. */
  m: string;
  /** Chunk index. */
  i: number;
  /** Total chunks in this message. */
  n: number;
  d: string;
}

export function chunk(messageId: string, payload: string, size = CHUNK_BYTES): string[] {
  const total = Math.max(1, Math.ceil(payload.length / size));
  const out: string[] = [];
  for (let i = 0; i < total; i++) {
    const piece: Chunk = {
      m: messageId,
      i,
      n: total,
      d: payload.slice(i * size, (i + 1) * size),
    };
    out.push(JSON.stringify(piece));
  }
  return out;
}

/**
 * Reassembles chunks into whole payloads.
 *
 * Bounded on purpose: a peer that sends chunk 0 of 1000 and disappears must not pin memory
 * forever, and a malicious peer must not be able to exhaust it by announcing huge messages.
 */
export class Reassembler {
  private readonly partial = new Map<string, { parts: (string | undefined)[]; got: number; bytes: number }>();

  constructor(
    // Headroom over the protocol's direct-sync limit; the cap here exists to stop a hostile
    // peer pinning memory, not to second-guess how large a legitimate sync may be.
    private readonly maxBytes = 320 * 1024 * 1024,
    private readonly maxPending = 32,
  ) {}

  /** Returns a complete payload, or null while still collecting. Throws on abuse. */
  push(raw: string): string | null {
    let piece: Chunk;
    try {
      piece = JSON.parse(raw) as Chunk;
    } catch {
      throw new Error("malformed chunk");
    }
    if (typeof piece.m !== "string" || typeof piece.d !== "string") {
      throw new Error("malformed chunk");
    }
    if (!Number.isInteger(piece.i) || !Number.isInteger(piece.n) || piece.n < 1) {
      throw new Error("malformed chunk");
    }
    if (piece.i < 0 || piece.i >= piece.n) throw new Error("chunk index out of range");
    if (piece.n * CHUNK_BYTES > this.maxBytes) throw new Error("message too large");

    if (piece.n === 1) return piece.d;

    let entry = this.partial.get(piece.m);
    if (entry === undefined) {
      if (this.partial.size >= this.maxPending) throw new Error("too many partial messages");
      entry = { parts: new Array<string | undefined>(piece.n), got: 0, bytes: 0 };
      this.partial.set(piece.m, entry);
    }
    if (entry.parts.length !== piece.n) throw new Error("inconsistent chunk count");
    if (entry.parts[piece.i] !== undefined) return null; // duplicate

    entry.parts[piece.i] = piece.d;
    entry.got += 1;
    entry.bytes += piece.d.length;
    if (entry.bytes > this.maxBytes) {
      this.partial.delete(piece.m);
      throw new Error("message too large");
    }
    if (entry.got < piece.n) return null;

    this.partial.delete(piece.m);
    return entry.parts.join("");
  }

  get pending(): number {
    return this.partial.size;
  }

  clear(): void {
    this.partial.clear();
  }
}

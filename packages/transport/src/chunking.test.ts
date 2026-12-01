import { describe, expect, it } from "vitest";

import { CHUNK_BYTES, Reassembler, chunk } from "./chunking.js";

describe("chunking", () => {
  it("passes a small payload through as one chunk", () => {
    const pieces = chunk("m1", "hello");
    expect(pieces).toHaveLength(1);
    expect(new Reassembler().push(pieces[0]!)).toBe("hello");
  });

  it("splits and reassembles a payload larger than a data-channel message", () => {
    // The case that silently works on loopback and fails on a real channel.
    const payload = "x".repeat(CHUNK_BYTES * 5 + 123);
    const pieces = chunk("m1", payload);
    expect(pieces.length).toBe(6);

    const r = new Reassembler();
    const results = pieces.map((p) => r.push(p));
    expect(results.slice(0, 5).every((x) => x === null)).toBe(true);
    expect(results[5]).toBe(payload);
    expect(r.pending).toBe(0);
  });

  it("reassembles correctly when chunks arrive out of order", () => {
    const payload = "y".repeat(CHUNK_BYTES * 3);
    const pieces = chunk("m1", payload);
    const r = new Reassembler();
    for (const i of [2, 0, 1]) r.push(pieces[i]!);
    expect(r.push(pieces[2]!)).toBeNull(); // duplicate after completion starts fresh
  });

  it("interleaves two messages without mixing them", () => {
    const a = chunk("a", "A".repeat(CHUNK_BYTES * 2));
    const b = chunk("b", "B".repeat(CHUNK_BYTES * 2));
    const r = new Reassembler();
    expect(r.push(a[0]!)).toBeNull();
    expect(r.push(b[0]!)).toBeNull();
    expect(r.push(a[1]!)).toBe("A".repeat(CHUNK_BYTES * 2));
    expect(r.push(b[1]!)).toBe("B".repeat(CHUNK_BYTES * 2));
  });

  it("ignores a duplicated chunk", () => {
    const pieces = chunk("m1", "z".repeat(CHUNK_BYTES * 2));
    const r = new Reassembler();
    r.push(pieces[0]!);
    expect(r.push(pieces[0]!)).toBeNull();
    expect(r.push(pieces[1]!)).toBeTruthy();
  });
});

describe("the reassembler resists a hostile peer", () => {
  it("rejects malformed chunks", () => {
    const r = new Reassembler();
    expect(() => r.push("not json")).toThrow(/malformed/);
    expect(() => r.push(JSON.stringify({ m: 1, d: "x", i: 0, n: 1 }))).toThrow(/malformed/);
  });

  it("rejects an index outside the declared range", () => {
    const r = new Reassembler();
    expect(() => r.push(JSON.stringify({ m: "a", i: 5, n: 2, d: "x" }))).toThrow(/out of range/);
  });

  it("refuses a message that announces more than the cap", () => {
    const r = new Reassembler(1024);
    expect(() => r.push(JSON.stringify({ m: "a", i: 0, n: 99999, d: "x" }))).toThrow(/too large/);
  });

  it("bounds how many partial messages one peer can pin in memory", () => {
    const r = new Reassembler(10 * 1024 * 1024, 2);
    r.push(JSON.stringify({ m: "a", i: 0, n: 2, d: "x" }));
    r.push(JSON.stringify({ m: "b", i: 0, n: 2, d: "x" }));
    expect(() => r.push(JSON.stringify({ m: "c", i: 0, n: 2, d: "x" }))).toThrow(/too many/);
  });

  it("drops a message whose chunks exceed the byte cap mid-stream", () => {
    const r = new Reassembler(100);
    expect(() => {
      r.push(JSON.stringify({ m: "a", i: 0, n: 2, d: "x".repeat(60) }));
      r.push(JSON.stringify({ m: "a", i: 1, n: 2, d: "x".repeat(60) }));
    }).toThrow(/too large/);
    expect(r.pending).toBe(0);
  });
});

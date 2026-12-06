import { describe, expect, it } from "vitest";

import { CryptoError, GroupCrypto, createIdentity } from "./group.js";

const utf8 = new TextEncoder();
const text = (bytes: Uint8Array | null) => (bytes === null ? null : new TextDecoder().decode(bytes));

/** The canonical two-member room: a 1:1 chat is just a group of two (RIDDLER.md §4). */
async function pair() {
  const [idA, idB] = await Promise.all([createIdentity("mike-1"), createIdentity("mike-2")]);
  const a = await GroupCrypto.createGroup("room-1", idA);
  const { welcome } = await a.addMember(idB.publicPackage);
  const b = await GroupCrypto.joinGroup(welcome, idB);
  return { a, b, idA, idB };
}

describe("a two-member group", () => {
  it("round-trips a message from the creator to the joiner", async () => {
    const { a, b } = await pair();
    const sealed = await a.seal(utf8.encode("the contact form is done"));
    expect(text(await b.open(sealed))).toBe("the contact form is done");
  }, 30_000);

  it("round-trips in the other direction too", async () => {
    const { a, b } = await pair();
    const sealed = await b.seal(utf8.encode("added a reservation form"));
    expect(text(await a.open(sealed))).toBe("the contact form is done".slice(0, 0) + "added a reservation form");
  }, 30_000);

  it("carries a payload the size of a real sync bundle", async () => {
    const { a, b } = await pair();
    const big = "Q".repeat(512 * 1024);
    const sealed = await a.seal(utf8.encode(big));
    expect(text(await b.open(sealed))).toHaveLength(big.length);
  }, 30_000);

  it("advances the epoch when a member is added", async () => {
    const idA = await createIdentity("mike-1");
    const idB = await createIdentity("mike-2");
    const a = await GroupCrypto.createGroup("room-1", idA);
    expect(a.epoch).toBe(0);

    await a.addMember(idB.publicPackage);
    expect(a.epoch).toBe(1);
  }, 30_000);
});

describe("🔴 the operator-blind claim", () => {
  it("produces ciphertext that does not contain the plaintext", async () => {
    const { a } = await pair();
    const secret = "AWS_SECRET_ACCESS_KEY=hunter2";
    const sealed = await a.seal(utf8.encode(secret));

    // What the server stores and relays. Scan it the way an operator would.
    const asText = Buffer.from(sealed).toString("utf8");
    const asLatin = Buffer.from(sealed).toString("latin1");
    expect(asText).not.toContain(secret);
    expect(asLatin).not.toContain(secret);
    expect(asText).not.toContain("hunter2");
  }, 30_000);

  it("cannot be read by a non-member holding the ciphertext", async () => {
    const { a } = await pair();
    const sealed = await a.seal(utf8.encode("private"));

    // An outsider with their own identity and a group of their own — i.e. the operator.
    const outsiderId = await createIdentity("operator");
    const outsider = await GroupCrypto.createGroup("room-1", outsiderId);

    await expect(outsider.open(sealed)).rejects.toThrow(CryptoError);
  }, 30_000);

  it("rejects tampered ciphertext rather than returning altered plaintext", async () => {
    const { a, b } = await pair();
    const sealed = await a.seal(utf8.encode("transfer $10 to andrew"));

    const tampered = Uint8Array.from(sealed);
    // Flip a bit deep inside the AEAD-protected body.
    const target = Math.floor(tampered.length * 0.7);
    tampered[target] = (tampered[target]! ^ 0xff) & 0xff;

    await expect(b.open(tampered)).rejects.toThrow();
  }, 30_000);

  it("rejects a blob that is not an MLS message at all", async () => {
    const { b } = await pair();
    await expect(b.open(utf8.encode("just some bytes"))).rejects.toThrow(CryptoError);
  }, 30_000);
});

describe("groups larger than two", () => {
  it("adds a third member who can then read group traffic", async () => {
    const { a, b } = await pair();
    const idC = await createIdentity("andrew");

    const { commit, welcome } = await a.addMember(idC.publicPackage);
    await b.applyCommit(commit);
    const c = await GroupCrypto.joinGroup(welcome, idC);

    expect(a.epoch).toBe(2);
    expect(b.epoch).toBe(2);
    expect(c.epoch).toBe(2);

    const sealed = await a.seal(utf8.encode("everyone should see this"));
    expect(text(await b.open(sealed))).toBe("everyone should see this");
    expect(text(await c.open(sealed))).toBe("everyone should see this");
  }, 45_000);

  /**
   * 🔴 Without this a channel lasts exactly as long as the process. Every restart would lose
   * the group, and re-joining needs a welcome from the canvas — so a laptop lid closing would
   * take a working channel with it and need a human to repair it.
   *
   * `decodeGroupState` carries everything but `clientConfig`, which is the one field
   * `restore` has to put back; these tests fail loudly if that stops being true.
   */
  it("🔴 survives a restart: state saved to bytes decrypts messages sealed afterwards", async () => {
    const { a, b } = await pair();

    const saved = b.export();
    expect(saved.byteLength).toBeGreaterThan(0);

    // Everything b held is gone; only the bytes remain.
    const restored = await GroupCrypto.restore(saved, "mike-2");

    const sealed = await a.seal(utf8.encode("sent while the laptop was closed"));
    expect(text(await restored.open(sealed))).toBe("sent while the laptop was closed");
  }, 30_000);

  it("🔴 a restored member can still SEND, not only receive", async () => {
    // Sealing advances the ratchet, so a state restored without its signature key or secret
    // tree would read fine and then fail on the first outbound message.
    const { a, b } = await pair();
    const restored = await GroupCrypto.restore(b.export(), "mike-2");

    const sealed = await restored.seal(utf8.encode("back after a reboot"));
    expect(text(await a.open(sealed))).toBe("back after a reboot");
  }, 30_000);

  it("keeps the epoch across a restart", async () => {
    const { a, b, idA } = await pair();
    const third = await createIdentity("mike-3");
    const { commit } = await a.addMember(third.publicPackage);
    await b.applyCommit(commit);
    expect(idA.peerId).toBe("mike-1");

    const restored = await GroupCrypto.restore(b.export(), "mike-2");
    expect(restored.epoch).toBe(b.epoch);
    expect(restored.memberCount).toBe(3);
  }, 30_000);

  it("names its members, which is how the canvas knows who still needs adding", async () => {
    const { a, b } = await pair();
    expect(a.members().sort()).toEqual(["mike-1", "mike-2"]);
    expect(b.members().sort()).toEqual(["mike-1", "mike-2"]);
  }, 30_000);

  /**
   * 🔴 Leaves live at EVEN indices of the ratchet-tree array, so the leaf index MLS wants is
   * half the node index. Handing `removeMember` the node index evicts the wrong member, or
   * nobody, and it only shows up as the wrong person losing access.
   */
  it("🔴 reports a leaf index that actually removes that member", async () => {
    const { a, b } = await pair();
    const third = await createIdentity("mike-3");
    const { commit, welcome } = await a.addMember(third.publicPackage);
    await b.applyCommit(commit);
    const c = await GroupCrypto.joinGroup(welcome, third);

    const leaf = a.leafOf("mike-3");
    expect(leaf).not.toBeNull();

    const removal = await a.removeMember(leaf!);
    await b.applyCommit(removal);

    expect(a.members().sort()).toEqual(["mike-1", "mike-2"]);
    // The one actually evicted is the one named, and the survivor still reads traffic.
    const sealed = await a.seal(utf8.encode("after mike-3 left"));
    expect(text(await b.open(sealed))).toBe("after mike-3 left");
    await expect(c.open(sealed)).rejects.toThrow(CryptoError);
  }, 30_000);

  it("returns null for a peer who is not in the group", async () => {
    const { a } = await pair();
    expect(a.leafOf("nobody")).toBeNull();
  }, 30_000);

  it("refuses corrupt saved state rather than starting a broken group", async () => {
    await expect(GroupCrypto.restore(new Uint8Array([1, 2, 3, 4]), "mike-2")).rejects.toThrow(CryptoError);
  }, 30_000);

  it("🔴 rekeys on removal so the departed member cannot read what follows", async () => {
    const { a, b } = await pair();
    const idC = await createIdentity("andrew");
    const { commit: addCommit, welcome } = await a.addMember(idC.publicPackage);
    await b.applyCommit(addCommit);
    const c = await GroupCrypto.joinGroup(welcome, idC);

    // Andrew can read at this epoch.
    const before = await a.seal(utf8.encode("still here"));
    expect(text(await c.open(before))).toBe("still here");

    // Remove andrew (leaf index 2) and rekey.
    const removeCommit = await a.removeMember(2);
    await b.applyCommit(removeCommit);

    const after = await a.seal(utf8.encode("after andrew left"));
    expect(text(await b.open(after))).toBe("after andrew left");

    // Post-compromise security: old state is not enough to follow the group forward.
    await expect(c.open(after)).rejects.toThrow();
  }, 45_000);
});

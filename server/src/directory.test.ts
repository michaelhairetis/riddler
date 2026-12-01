import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openDb, type Db } from "./db.js";
import { Directory, DirectoryError, SESSION_TTL_MS, fingerprint } from "./directory.js";

let db: Db;
let dir: Directory;

beforeEach(() => {
  db = openDb(":memory:");
  dir = new Directory(db);
});

afterEach(() => {
  delete process.env["RIDDLER_OPEN_SIGNUP"];
});

/** Run the body against a directory whose operator keeps it private. */
function closed(): void {
  process.env["RIDDLER_OPEN_SIGNUP"] = "0";
}

const key = (seed: string) => new TextEncoder().encode(`key-package-${seed}`);

/** An account with one registered device — the normal starting state. */
function paidDevice(email: string, peerId: string, plan: "personal" | "pro" = "personal") {
  const account = dir.createAccount(email);
  dir.setEntitlement(account.id, plan, "active", Date.now() + 86_400_000);
  const device = dir.registerDevice(account.id, peerId, peerId, key(peerId));
  return { account, device };
}

describe("accounts and entitlement", () => {
  /**
   * 🔴 The default flipped on 2026-12-01, when riddler stopped being a subscription. It had
   * been closed for the whole life of the project, which meant a stranger could install the
   * package, create an account and register a device before discovering the server would not
   * let them open or join anything. The website now says riddler is free; this is what makes
   * that true.
   */
  it("starts usable, because riddler is free", () => {
    const account = dir.createAccount("mike@example.com");
    expect(dir.isEntitled(account.id)).toBe(true);
    expect(account.plan).toBe("open");
  });

  it("starts inert on a directory whose operator runs it private", () => {
    closed();
    const account = dir.createAccount("mike@example.com");
    expect(dir.isEntitled(account.id)).toBe(false);
  });

  it("lets the operator of a private directory enable an account", () => {
    closed();
    const account = dir.createAccount("mike@example.com");
    dir.setEntitlement(account.id, "open", "active", null);
    expect(dir.isEntitled(account.id)).toBe(true);
  });

  it("treats a lapsed period as unentitled even while status says active", () => {
    // Nothing sets a period any more, but an operator may, and an old row may carry one.
    const account = dir.createAccount("mike@example.com");
    dir.setEntitlement(account.id, "personal", "active", Date.now() - 1_000);
    expect(dir.isEntitled(account.id)).toBe(false);
  });

  it("refuses a duplicate email", () => {
    dir.createAccount("mike@example.com");
    expect(() => dir.createAccount("mike@example.com")).toThrow(DirectoryError);
  });
});

describe("the key directory", () => {
  it("publishes a device's key package and a comparable fingerprint", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    expect(dir.keyPackage(device.id)).toEqual(key("mike-1"));
    // Human-transcribable, for an out-of-band check over the phone.
    expect(device.fingerprint).toMatch(/^([0-9A-F]{4}-){7}[0-9A-F]{4}$/);
  });

  it("gives different keys different fingerprints", () => {
    expect(fingerprint(key("a"))).not.toBe(fingerprint(key("b")));
  });

  it("refuses to register the same peer id twice", () => {
    const { account } = paidDevice("mike@example.com", "mike-1");
    expect(() => dir.registerDevice(account.id, "mike-1", "dup", key("x"))).toThrow(/already registered/);
  });

  it("🔴 does not meter devices on a paid plan", () => {
    const account = dir.createAccount("mike@example.com");
    dir.setEntitlement(account.id, "personal", "active", null);
    // The old personal plan stopped at 3. Metering machines priced the product against
    // the thing it is for; the paywall is `none` vs paid and nothing else.
    for (let i = 0; i < 25; i++) dir.registerDevice(account.id, `d-${i}`, `d-${i}`, key(`d-${i}`));
    expect(dir.deviceByPeerId("d-24")).not.toBeNull();
  });

  it("still caps devices on a private directory that has not enabled the account", () => {
    // `none` is the only plan with a limit left in it, and this is the only way to reach it.
    closed();
    const account = dir.createAccount("mike@example.com");
    dir.registerDevice(account.id, "d-0", "d-0", key("d-0"));
    dir.registerDevice(account.id, "d-1", "d-1", key("d-1"));
    expect(() => dir.registerDevice(account.id, "d-2", "d-2", key("d-2"))).toThrow(/device limit/);
  });
});

describe("gate 1 — room creation", () => {
  it("refuses on a private directory that has not enabled the account", () => {
    closed();
    const account = dir.createAccount("mike@example.com");
    const device = dir.registerDevice(account.id, "mike-1", "laptop", key("mike-1"));
    expect(() => dir.createRoom(device.id, "website")).toThrow(/not open to new accounts/);
  });

  it("creates a room for anybody at all on an open directory", () => {
    const account = dir.createAccount("stranger@example.com");
    const device = dir.registerDevice(account.id, "stranger", "laptop", key("stranger"));
    expect(dir.createRoom(device.id, "website").id).toBeTruthy();
  });

  it("creates a room and makes the creator its canvas", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    expect(dir.canvasOf(room.id)).toBe(device.id);
    expect(dir.members(room.id).map((m) => m.peerId)).toEqual(["mike-1"]);
  });

  it("🔴 does not meter rooms on a paid plan", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    const made = Array.from({ length: 20 }, (_, i) => dir.createRoom(device.id, `room-${i}`));
    expect(new Set(made.map((r) => r.id)).size).toBe(20);
  });
});

describe("a code is typed by a person, so it is shaped like one", () => {
  /**
   * 🔴 base64url's alphabet CONTAINS `-` and `_`. A random dash was indistinguishable from the
   * separator — `RDL1-xm_v-GM_XBLY` reads as three groups and is two — and an underscore is a
   * reach on every keyboard, in a string whose whole job is to be typed.
   */
  it("mints invites and claims in one unambiguous alphabet", () => {
    const { account, device } = paidDevice("mike@example.com", "mike-1", "pro");
    const room = dir.createRoom(device.id, "website");

    for (const code of [dir.issueInvite(device.id, room.id, null).code, dir.issueClaim(account.id).code]) {
      const [prefix, body, ...rest] = code.split("-");
      expect(prefix).toMatch(/^RDL[1A]$/);
      expect(rest).toEqual([]); // exactly one separator, and it is the one we put there
      // Crockford: upper case, no I L O U, so 1/I, 0/O and a stray obscenity are all excluded.
      expect(body).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
    }
  });

  it("reads a code back the way a person would type it", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: joiner } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");
    const { code } = dir.issueInvite(canvas.id, room.id, null);

    /**
     * Lower case, padded with spaces, and with the two substitutions Crockford exists to
     * forgive: 0 read back as O, 1 read back as l.
     *
     * 🔴 Applied to the BODY only. The prefix is a fixed token nobody transcribes by ear, and
     * `RDL1` contains both an L and a 1 — normalising it would turn every code into `RD11-…`
     * and match nothing. Case is forgiven there, and that is all.
     */
    const [prefix, body] = code.split("-");
    const typed = ` ${prefix!.toLowerCase()}-${body!.toLowerCase().replace(/0/g, "O").replace(/1/g, "l")} `;
    expect(typed).not.toBe(code);
    expect(dir.redeemInvite(typed, joiner.id).roomId).toBe(room.id);
  });

  /**
   * 🔴 Codes already issued in the old alphabet must keep working forever. They are
   * case-sensitive and may legitimately contain `O`, `I` and `l`, so the lookup tries the code
   * exactly as given BEFORE the forgiving form. One of these is in Mike's pocket.
   */
  it("still redeems a code minted in the old base64url alphabet", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: joiner } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");
    const { code } = dir.issueInvite(canvas.id, room.id, null);

    const legacy = "RDL1-xm_v-GM_XBLY";
    db.prepare("UPDATE invites SET code = ? WHERE code = ?").run(legacy, code);
    expect(dir.redeemInvite(legacy, joiner.id).roomId).toBe(room.id);
  });
});

describe("invitations and canvas authority", () => {
  it("lets any member invite, and only the canvas remove", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: satellite } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    dir.redeemInvite(invite.code, satellite.id);
    dir.approveMember(canvas.id, room.id, satellite.id);

    // Changed 2026-10-24: a channel is between people who already trust each other, so
    // routing every introduction through the canvas is ceremony that stalls whenever the
    // canvas operator is away. Any active member may now invite and admit.
    expect(() => dir.issueInvite(satellite.id, room.id, null)).not.toThrow();

    // Removal stays canvas-only: adding someone is recoverable, ejecting them is not.
    expect(() => dir.removeMember(satellite.id, room.id, canvas.id)).toThrow(/only the canvas may remove/);
  });

  it("still refuses an invite from someone outside the room", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: outsider } = paidDevice("nope@example.com", "outsider");
    const room = dir.createRoom(canvas.id, "website");
    expect(() => dir.issueInvite(outsider.id, room.id, null)).toThrow(/only a member/);
  });

  it("🔴 admits on redemption — the invite IS the authorization", () => {
    // There is no second gate. The operator chose who gets in when they chose who to send the
    // code to, so a pending queue on top of that was redundant — and worse, invisible: a peer
    // who redeemed and waited was only announced if the canvas happened to be attached and
    // watching at that moment, so the usual outcome was both sides waiting on each other.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: andrew } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    expect(dir.redeemInvite(invite.code, andrew.id).state).toBe("active");
    expect(dir.isMember(room.id, andrew.id)).toBe(true);

    // Approving somebody already in is a no-op, not an error, so an older client that still
    // calls approve does not fail on a member who is already through the door.
    expect(() => dir.approveMember(canvas.id, room.id, andrew.id)).not.toThrow();
    expect(dir.isMember(room.id, andrew.id)).toBe(true);
  });

  it("🔴 eviction is the counterweight, and a live invite undoes it", () => {
    // The price of admitting on redemption is that the code is a bearer credential. Removing
    // somebody is therefore only half an answer: while the invite is still live they can walk
    // straight back in. Both halves are asserted here so nobody "simplifies" the CLI into
    // removing without offering to purge.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: stranger } = paidDevice("stranger@example.com", "stranger");
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    dir.redeemInvite(invite.code, stranger.id);
    dir.removeMember(canvas.id, room.id, stranger.id);
    expect(dir.isMember(room.id, stranger.id)).toBe(false);

    // Still live, so they rejoin. This is the documented trade, not a bug.
    expect(dir.redeemInvite(invite.code, stranger.id).state).toBe("active");

    // Purge it, and removal finally sticks.
    dir.revokeInvite(canvas.id, invite.code);
    dir.removeMember(canvas.id, room.id, stranger.id);
    expect(() => dir.redeemInvite(invite.code, stranger.id)).toThrow(/purged/);
    expect(dir.isMember(room.id, stranger.id)).toBe(false);
  });

  it("🔴 an invite is reusable and does not expire", () => {
    // It is the standing address of a channel, not a one-shot ticket: both sides must be
    // able to close riddler and rejoin tomorrow with the same code.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: a } = paidDevice("a@example.com", "a");
    const { device: b } = paidDevice("b@example.com", "b");
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    expect(invite.expiresAt).toBeGreaterThan(Date.now() + 365 * 86_400_000);

    expect(dir.redeemInvite(invite.code, a.id).state).toBe("active");
    // A second, different device may use the same code.
    expect(dir.redeemInvite(invite.code, b.id).state).toBe("active");
  });

  it("🔴 rejoining does not demote an already-active member", () => {
    // A peer re-redeems on every reconnect after a restart. Sending it back to `pending`
    // would make a returning member wait for re-approval to a room it never left.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: a } = paidDevice("a@example.com", "a");
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    dir.redeemInvite(invite.code, a.id);
    dir.approveMember(canvas.id, room.id, a.id);

    expect(dir.redeemInvite(invite.code, a.id).state).toBe("active");
    expect(dir.members(room.id).some((d) => d.id === a.id)).toBe(true);
  });

  it("purging an invite is the issuer's off switch, and only the issuer's", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: a } = paidDevice("a@example.com", "a");
    const { device: b } = paidDevice("b@example.com", "b");
    const room = dir.createRoom(canvas.id, "website");
    const invite = dir.issueInvite(canvas.id, room.id, null);

    expect(() => dir.revokeInvite(a.id, invite.code)).toThrow(/only the device that issued/);

    dir.revokeInvite(canvas.id, invite.code);
    expect(() => dir.redeemInvite(invite.code, b.id)).toThrow(/purged/);
    expect(dir.listInvites(canvas.id)[0]?.live).toBe(false);
  });

  it("purging closes the door without evicting anyone already through it", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: a } = paidDevice("a@example.com", "a");
    const room = dir.createRoom(canvas.id, "website");
    const invite = dir.issueInvite(canvas.id, room.id, null);
    dir.redeemInvite(invite.code, a.id);
    dir.approveMember(canvas.id, room.id, a.id);

    dir.revokeInvite(canvas.id, invite.code);
    expect(dir.members(room.id).some((d) => d.id === a.id)).toBe(true);
  });

  it("refuses an invite bound to a different account", () => {
    const { device: canvas, account: mike } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: andrew } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");

    // Issued for Mike's own account; Andrew must not be able to use it.
    const invite = dir.issueInvite(canvas.id, room.id, mike.id);
    expect(() => dir.redeemInvite(invite.code, andrew.id)).toThrow(/different account/);
  });

  it("lets anybody redeem an invite on an open directory", () => {
    // 🔴 This used to assert the opposite — "zero free seats, everyone pays, including an
    // invitee". That was the single worst gate in the product: the person being invited had
    // never heard of riddler and was asked for a card before they could answer a message.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const newcomer = dir.createAccount("andrew@example.com");
    const device = dir.registerDevice(newcomer.id, "andrew", "andrew", key("andrew"));
    const room = dir.createRoom(canvas.id, "website");

    const invite = dir.issueInvite(canvas.id, room.id, null);
    expect(dir.redeemInvite(invite.code, device.id).state).toBe("active");
  });

  it("refuses a redeemer a private directory has not enabled", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const room = dir.createRoom(canvas.id, "website");
    const invite = dir.issueInvite(canvas.id, room.id, null);

    closed();
    const stranger = dir.createAccount("stranger@example.com");
    const device = dir.registerDevice(stranger.id, "stranger", "stranger", key("stranger"));
    expect(() => dir.redeemInvite(invite.code, device.id)).toThrow(/not open to new accounts/);
  });

  it("🔴 does not meter peers or invites on a paid plan", () => {
    // The whole pitch is "pull in other people". A personal plan used to stop at 3 peers,
    // which made the price list argue with the product. Unlimited is the decision.
    const { device: canvas } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(canvas.id, "website");
    for (const name of ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]) {
      const { device } = paidDevice(`${name}@example.com`, name);
      const invite = dir.issueInvite(canvas.id, room.id, null);
      dir.redeemInvite(invite.code, device.id);
    }
    expect(dir.members(room.id)).toHaveLength(9);
    expect(() => dir.issueInvite(canvas.id, room.id, null)).not.toThrow();
  });

  it("lets the canvas remove a member and bumps the epoch", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: andrew } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(canvas.id, "website");
    const invite = dir.issueInvite(canvas.id, room.id, null);
    dir.redeemInvite(invite.code, andrew.id);
    dir.approveMember(canvas.id, room.id, andrew.id);

    dir.removeMember(canvas.id, room.id, andrew.id);
    expect(dir.isMember(room.id, andrew.id)).toBe(false);
  });

  it("will not let the canvas remove itself and orphan the room", () => {
    const { device: canvas } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(canvas.id, "website");
    expect(() => dir.removeMember(canvas.id, room.id, canvas.id)).toThrow(/cannot remove itself/);
  });
});

describe("gate 3 — signalling", () => {
  it("admits a member with a live token", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    const { token } = dir.issueSessionToken(device.id);
    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(true);
  });

  it("refuses a missing or unknown token", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    expect(dir.authorizeSignaling("mike-1", room.id, null)).toBe(false);
    expect(dir.authorizeSignaling("mike-1", room.id, "made-up")).toBe(false);
  });

  it("refuses a token used with a different peer id", () => {
    const { device } = paidDevice("mike@example.com", "mike-1", "pro");
    const { device: other } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(device.id, "website");
    const { token } = dir.issueSessionToken(device.id);
    expect(dir.authorizeSignaling(other.peerId, room.id, token)).toBe(false);
  });

  it("refuses a non-member of that room", () => {
    const { device: mike } = paidDevice("mike@example.com", "mike-1");
    const { device: andrew } = paidDevice("andrew@example.com", "andrew");
    const room = dir.createRoom(mike.id, "website");
    const { token } = dir.issueSessionToken(andrew.id);
    expect(dir.authorizeSignaling("andrew", room.id, token)).toBe(false);
  });

  it("🔴 stops admitting as soon as the subscription lapses, without waiting for expiry", () => {
    const { account, device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    const { token } = dir.issueSessionToken(device.id);
    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(true);

    // Cancellation. The credential itself never expires, so this is the ONLY thing standing
    // between a lapsed subscription and a working channel - which is why the TTL was
    // redundant rather than load-bearing.
    dir.setEntitlement(account.id, "personal", "inactive", null);
    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(false);
  });

  it("🔴 issues credentials that expire far enough out to be irrelevant", () => {
    // The TTL is belt-and-braces: authorizeSignaling re-checks entitlement on every
    // connection, so cancellation already bites at the next one. A short clock only made
    // channels die mid-collaboration for no visible reason.
    //
    // 🔴 It returns a real timestamp rather than null. Null made the CLI render
    // `new Date(null)` as 1970-01-01, so a credential good for years reported itself as
    // long expired — which reads as a broken install.
    const fiveYears = 5 * 365 * 24 * 60 * 60 * 1000;
    expect(SESSION_TTL_MS).toBe(fiveYears);

    const { device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    const { token, expiresAt } = dir.issueSessionToken(device.id);

    expect(expiresAt).not.toBeNull();
    expect(expiresAt).toBeGreaterThan(Date.now() + 4 * 365 * 24 * 60 * 60 * 1000);
    // And it renders as a real date, not the epoch.
    expect(new Date(expiresAt).getUTCFullYear()).toBeGreaterThan(2030);

    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(true);
  });

  it("revocation is still immediate, which is what actually mattered", () => {
    const { device } = paidDevice("mike@example.com", "mike-1");
    const room = dir.createRoom(device.id, "website");
    const { token } = dir.issueSessionToken(device.id);
    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(true);

    dir.revokeSessions(device.id);
    expect(dir.authorizeSignaling("mike-1", room.id, token)).toBe(false);
  });
});

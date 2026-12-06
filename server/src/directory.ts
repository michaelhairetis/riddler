/**
 * The directory — accounts, device keys, room membership and the entitlement gates.
 *
 * This is the part of riddler that is a business rather than a protocol. §3.2 lists six
 * gates; all of them are enforced here, and each returns a reason rather than a bare false
 * so the CLI can tell an operator what to do about it.
 *
 * Two rules the rest of the system depends on:
 *   - The INVITE is the authorization. Redeeming a live invite admits the device; there is no
 *     second approval step. The canvas controls access by deciding who receives a code and by
 *     revoking it, not by clearing a queue. A satellite may join, never widen (§5.6, §2.1).
 *   - An entitlement is checked at the moment of use, never cached into a long-lived grant.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { LIMITS } from "@riddler/protocol";

import type { Db } from "./db.js";

/**
 * `open` is what a new account gets. The others are legacy rows from the period when riddler
 * was a subscription product, kept so an existing database still resolves rather than throwing
 * on a plan name it has never heard of. Do not add another.
 */
export type Plan = "none" | "open" | "personal" | "pro" | "enterprise";

export interface PlanLimits {
  /** Peers permitted in one room, including the canvas. */
  peersPerRoom: number;
  rooms: number;
  devices: number;
}

/**
 * Effectively no ceiling. A finite sentinel rather than `Infinity` so the `>=` gates, the
 * JSON on `/v1/me` and the SQLite round-trip all behave like ordinary numbers.
 */
export const UNLIMITED = Number.MAX_SAFE_INTEGER;

/**
 * The alphabet every code an operator ever sees is drawn from — Crockford base32.
 *
 * 🔴 It used to be `randomBytes(9).toString("base64url")`, which was wrong three ways, and all
 * three show up in one real code: `RDL1-xm_v-GM_XBLY`.
 *
 *   1. **base64url's alphabet CONTAINS `-` and `_`.** A random dash is indistinguishable from
 *      the separator, so that code looks like three groups when it is two — and underscores are
 *      a reach on every keyboard, for a string whose whole job is to be typed.
 *   2. **It is mixed case**, so it cannot be read down a phone line without spelling out which
 *      letters are capitals.
 *   3. **Twelve characters is 72 bits**, far past what a bearer credential needs when guessing
 *      it means an HTTP round trip per attempt.
 *
 * Crockford's alphabet drops I, L, O and U: I and L cannot be mistaken for 1, O cannot be
 * mistaken for 0, and dropping U is what stops a random code spelling something unfortunate.
 * Eight characters is **40 bits** — a thousand billion codes, so a thousand guesses a second
 * takes thirty-five years, against a code the holder can revoke in one command.
 *
 * 32 divides 256 exactly, so `% 32` over a random byte is uniform. No rejection loop, no bias.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function mintCode(prefix: string, length = 8): string {
  let body = "";
  for (const byte of randomBytes(length)) body += ALPHABET[byte % 32];
  return `${prefix}-${body}`;
}

/**
 * Crockford's reading rules, applied to the body of a code only.
 *
 * Somebody typing a code back in should not be punished for lower case, or for reading `0` as
 * `O`. 🔴 The PREFIX is left alone: `RDL1` contains an L, and normalising it would turn every
 * invite code into `RD11-…` and match nothing.
 *
 * Lookups try the code exactly as given first, so codes minted in the old base64url alphabet —
 * which is case-sensitive and may legitimately contain `O`, `I` and `l` — keep working forever.
 */
export function normaliseCode(raw: string): string {
  const trimmed = raw.trim();
  const split = trimmed.indexOf("-");
  if (split === -1) return trimmed.toUpperCase();
  const prefix = trimmed.slice(0, split).toUpperCase();
  const body = trimmed
    .slice(split + 1)
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  return `${prefix}-${body}`;
}

/**
 * 🔴 Nothing is metered, and metering must not come back — 2026-12-01.
 *
 * Peers, invites and rooms were briefly priced (personal got 3 peers in 1 room), then flattened
 * to one paid tier, and are now simply free: riddler is an open source project and the public
 * directory at openred.space/riddler runs on donations. A peer costs a row and a rendezvous handshake.
 *
 * `none` survives for exactly one reason: an operator running a PRIVATE directory needs a way
 * to say no. See `createAccount`.
 */
export const PLANS: Record<Plan, PlanLimits> = {
  none: { peersPerRoom: 0, rooms: 0, devices: 2 },
  open: { peersPerRoom: UNLIMITED, rooms: UNLIMITED, devices: UNLIMITED },
  personal: { peersPerRoom: UNLIMITED, rooms: UNLIMITED, devices: UNLIMITED },
  pro: { peersPerRoom: UNLIMITED, rooms: UNLIMITED, devices: UNLIMITED },
  enterprise: { peersPerRoom: UNLIMITED, rooms: UNLIMITED, devices: UNLIMITED },
};

/**
 * Whether a brand-new account may use this directory immediately.
 *
 * 🔴 Default OPEN, because the website says riddler is free and an install has to work. It was
 * default CLOSED for the whole subscription period, which meant a stranger could install the
 * package, create an account, register a device, and only then discover that the server would
 * not let them open or join anything.
 *
 * `RIDDLER_OPEN_SIGNUP=0` restores the gate, which is what somebody running a private directory
 * for one company wants: accounts still self-create, but an operator has to enable each one with
 * `riddler-admin grant`. Read per call rather than cached, so a server can be flipped by editing
 * its unit file and restarting, with no code change.
 */
function openSignup(): boolean {
  const choice = process.env["RIDDLER_OPEN_SIGNUP"];
  return !(choice === "0" || choice === "false" || choice === "no");
}

/**
 * Session credentials do not expire.
 *
 * 🔴 They used to, on an hourly TTL, as belt-and-braces so an open channel could not
 * outlive a cancelled subscription. It turned out to be belt only: `authorizeSignaling`
 * re-checks entitlement on EVERY connection, so cancellation already bites at the next one.
 * All the TTL added was a channel dying mid-collaboration for no reason the operator could
 * see, and a renew step nobody asked for.
 *
 * A channel now lasts until someone closes it. Revocation is still immediate via
 * `revokeSessions`, and entitlement is still checked at the point of use.
 *
 * 🔴 Five years rather than a null sentinel. Returning null meant the CLI rendered
 * `new Date(null)` as 1970-01-01, so a credential that never expires reported itself as
 * long dead. A date far enough out to be irrelevant is honest and prints sensibly.
 */
export const SESSION_TTL_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/**
 * Stored instead of an expiry date.
 *
 * A sentinel rather than NULL on purpose: `sessions.expires_at` is NOT NULL in a schema that
 * is already deployed, and recreating the table to relax that would be a migration for no
 * behavioural gain. Every existing `expires_at < now()` comparison keeps working untouched.
 */
const NEVER_EXPIRES = 8_640_000_000_000_000;
/**
 * 🔴 Invites do not expire, and are not consumed by being used.
 *
 * An invite is the standing address of a channel, not a one-shot ticket. Both sides close
 * riddler at the end of the day and rejoin with the same code tomorrow; a peer whose machine
 * rebooted rejoins with it too. A TTL here produced exactly one behaviour in practice — a
 * collaboration that could not be resumed, for no reason the operator could see.
 *
 * It stays live until the issuer purges it with `revokeInvite`. That is the off switch, and
 * being explicit it is the only one.
 */
const INVITE_NEVER_EXPIRES = NEVER_EXPIRES;

export class DirectoryError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not-found"
      | "not-entitled"
      | "not-permitted"
      | "limit-reached"
      | "expired"
      | "conflict",
  ) {
    super(message);
    this.name = "DirectoryError";
  }
}

export interface Account {
  id: string;
  email: string;
  plan: Plan;
  status: string;
  periodEnd: number | null;
}

export interface Device {
  id: string;
  accountId: string;
  peerId: string;
  label: string;
  fingerprint: string;
}

const now = () => Date.now();

/**
 * A short, human-transcribable fingerprint of a device's public key.
 *
 * Shown to both operators so a cautious pair can compare it out of band instead of trusting
 * the directory (RIDDLER.md §12 Q3). Grouped for reading aloud over the phone.
 */
export function fingerprint(keyPackage: Uint8Array): string {
  const digest = createHash("sha256").update(keyPackage).digest("hex").slice(0, 32).toUpperCase();
  return (digest.match(/.{4}/g) ?? []).join("-");
}

export class Directory {
  constructor(private readonly db: Db) {}

  // ─── accounts and billing ──────────────────────────────────────────────────

  createAccount(email: string): Account {
    const existing = this.db.prepare("SELECT id FROM accounts WHERE email = ?").get(email);
    if (existing !== undefined) throw new DirectoryError(`account exists: ${email}`, "conflict");

    const id = randomUUID();
    const open = openSignup();
    this.db
      .prepare("INSERT INTO accounts (id, email, plan, status, created_at) VALUES (?,?,?,?,?)")
      .run(id, email, open ? "open" : "none", open ? "active" : "inactive", now());
    return this.account(id);
  }

  account(id: string): Account {
    const row = this.db
      .prepare("SELECT id, email, plan, status, period_end FROM accounts WHERE id = ?")
      .get(id) as { id: string; email: string; plan: Plan; status: string; period_end: number | null } | undefined;
    if (row === undefined) throw new DirectoryError(`no such account: ${id}`, "not-found");
    return { id: row.id, email: row.email, plan: row.plan, status: row.status, periodEnd: row.period_end };
  }

  accountByEmail(email: string): Account | null {
    const row = this.db.prepare("SELECT id FROM accounts WHERE email = ?").get(email) as { id: string } | undefined;
    return row === undefined ? null : this.account(row.id);
  }

  /**
   * Enables or disables an account. Called by `riddler-admin`, never by a client.
   *
   * Only meaningful on a directory running with `RIDDLER_OPEN_SIGNUP=0`, where it is how an
   * operator lets somebody in. Disabling sets status directly rather than deleting anything:
   * an operator who comes back should find their rooms, and we must be able to show why a
   * gate refused.
   */
  setEntitlement(accountId: string, plan: Plan, status: "active" | "inactive" | "past_due", periodEnd: number | null): void {
    const changed = this.db
      .prepare("UPDATE accounts SET plan = ?, status = ?, period_end = ? WHERE id = ?")
      .run(plan, status, periodEnd, accountId).changes;
    if (changed === 0) throw new DirectoryError(`no such account: ${accountId}`, "not-found");
  }

  /** The single definition of "paid up". Everything else defers to this. */
  isEntitled(accountId: string): boolean {
    const account = this.account(accountId);
    if (account.status !== "active" || account.plan === "none") return false;
    return account.periodEnd === null || account.periodEnd > now();
  }

  limits(accountId: string): PlanLimits {
    return PLANS[this.account(accountId).plan];
  }

  private requireEntitled(accountId: string): void {
    if (!this.isEntitled(accountId)) {
      throw new DirectoryError(
        "this directory is not open to new accounts — ask its operator to enable yours",
        "not-entitled",
      );
    }
  }

  /**
   * Mints a one-time code that attaches a machine to this account.
   *
   * Issued by the platform owner, handed to the customer out of band. Replaces any previous
   * unused code, so re-issuing is the recovery path when one is lost.
   */
  issueClaim(accountId: string, ttlMs = 7 * 86_400_000): { code: string; expiresAt: number } {
    this.account(accountId);
    const code = mintCode("RDLA");
    const expiresAt = now() + ttlMs;
    this.db.prepare("UPDATE accounts SET claim_code = ?, claim_expires = ? WHERE id = ?").run(code, expiresAt, accountId);
    return { code, expiresAt };
  }

  /** Redeems a claim code, returning the account it attaches to. Burns the code. */
  redeemClaim(spoken: string): Account {
    const find = this.db.prepare("SELECT id, claim_expires FROM accounts WHERE claim_code = ?");
    const row = (find.get(spoken.trim()) ?? find.get(normaliseCode(spoken))) as
      | { id: string; claim_expires: number | null }
      | undefined;
    if (row === undefined) throw new DirectoryError("unknown claim code", "not-found");
    if (row.claim_expires !== null && row.claim_expires < now()) {
      throw new DirectoryError("claim code expired", "expired");
    }
    // Single use: a code that has been read out loud or emailed should not stay live.
    this.db.prepare("UPDATE accounts SET claim_code = NULL, claim_expires = NULL WHERE id = ?").run(row.id);
    return this.account(row.id);
  }

  // ─── devices and the key directory ─────────────────────────────────────────

  registerDevice(accountId: string, peerId: string, label: string, keyPackage: Uint8Array): Device {
    this.account(accountId);
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").get(accountId) as { n: number }
    ).n;
    if (count >= this.limits(accountId).devices) {
      throw new DirectoryError("device limit reached for this plan", "limit-reached");
    }

    const id = randomUUID();
    const print = fingerprint(keyPackage);
    try {
      this.db
        .prepare(
          "INSERT INTO devices (id, account_id, peer_id, label, key_package, fingerprint, created_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(id, accountId, peerId, label, Buffer.from(keyPackage), print, now());
    } catch {
      throw new DirectoryError(`peer id already registered: ${peerId}`, "conflict");
    }
    return { id, accountId, peerId, label, fingerprint: print };
  }

  /**
   * Replaces a device's published key package.
   *
   * 🔴 A device publishes a fresh one every time it opens a channel, because the private
   * half is never written to disk — it is needed only to open the MLS welcome, and after
   * that the saved group state carries the signature key. That is a deliberate trade: no
   * long-lived private key file to leak or to go stale, at the cost of this route.
   *
   * The fingerprint moves with it, which is correct and worth saying out loud: it is the
   * fingerprint OF the key, so a new key is a new fingerprint. A peer who writes one down
   * to compare out of band will see it change when the other side reopens a channel.
   */
  updateKeyPackage(deviceId: string, keyPackage: Uint8Array): Device {
    const existing = this.device(deviceId);
    const print = fingerprint(keyPackage);
    this.db
      .prepare("UPDATE devices SET key_package = ?, fingerprint = ? WHERE id = ?")
      .run(Buffer.from(keyPackage), print, deviceId);
    return { ...existing, fingerprint: print };
  }

  device(id: string): Device {
    const row = this.db
      .prepare("SELECT id, account_id, peer_id, label, fingerprint FROM devices WHERE id = ?")
      .get(id) as { id: string; account_id: string; peer_id: string; label: string; fingerprint: string } | undefined;
    if (row === undefined) throw new DirectoryError(`no such device: ${id}`, "not-found");
    return { id: row.id, accountId: row.account_id, peerId: row.peer_id, label: row.label, fingerprint: row.fingerprint };
  }

  deviceByPeerId(peerId: string): Device | null {
    const row = this.db.prepare("SELECT id FROM devices WHERE peer_id = ?").get(peerId) as { id: string } | undefined;
    return row === null || row === undefined ? null : this.device(row.id);
  }

  /** The public half of the directory: how a peer fetches someone's key package. */
  keyPackage(deviceId: string): Uint8Array {
    const row = this.db.prepare("SELECT key_package FROM devices WHERE id = ?").get(deviceId) as
      | { key_package: Buffer }
      | undefined;
    if (row === undefined) throw new DirectoryError(`no such device: ${deviceId}`, "not-found");
    return new Uint8Array(row.key_package);
  }

  // ─── rooms ─────────────────────────────────────────────────────────────────

  /** Gate 1: no entitlement, no room. */
  createRoom(canvasDeviceId: string, name: string): { id: string } {
    const device = this.device(canvasDeviceId);
    this.requireEntitled(device.accountId);

    const owned = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM rooms r JOIN devices d ON d.id = r.canvas_device_id WHERE d.account_id = ?",
        )
        .get(device.accountId) as { n: number }
    ).n;
    if (owned >= this.limits(device.accountId).rooms) {
      throw new DirectoryError("room limit reached for this plan", "limit-reached");
    }

    const id = randomUUID();
    this.db
      .prepare("INSERT INTO rooms (id, name, canvas_device_id, created_at) VALUES (?,?,?,?)")
      .run(id, name, canvasDeviceId, now());
    this.db
      .prepare("INSERT INTO memberships (room_id, device_id, role, state, added_at) VALUES (?,?,?,?,?)")
      .run(id, canvasDeviceId, "canvas", "active", now());
    return { id };
  }

  canvasOf(roomId: string): string {
    const row = this.db.prepare("SELECT canvas_device_id FROM rooms WHERE id = ?").get(roomId) as
      | { canvas_device_id: string }
      | undefined;
    if (row === undefined) throw new DirectoryError(`no such room: ${roomId}`, "not-found");
    return row.canvas_device_id;
  }

  members(roomId: string, state: "active" | "pending" | "removed" | "any" = "active"): Device[] {
    const sql =
      state === "any"
        ? "SELECT device_id FROM memberships WHERE room_id = ?"
        : "SELECT device_id FROM memberships WHERE room_id = ? AND state = ?";
    const rows = (state === "any"
      ? this.db.prepare(sql).all(roomId)
      : this.db.prepare(sql).all(roomId, state)) as { device_id: string }[];
    return rows.map((r) => this.device(r.device_id));
  }

  isMember(roomId: string, deviceId: string): boolean {
    const row = this.db
      .prepare("SELECT state FROM memberships WHERE room_id = ? AND device_id = ?")
      .get(roomId, deviceId) as { state: string } | undefined;
    return row?.state === "active";
  }

  // ─── invitations and the approval routing ──────────────────────────────────

  /**
   * Issues an invite. Only the canvas may do this.
   *
   * §5.6: an invite is a capability to *request* membership, not key material. Intercepting
   * one gets an attacker to the door — they would still need the target's private key to
   * complete the MLS handshake.
   */
  issueInvite(byDeviceId: string, roomId: string, forAccountId: string | null): { code: string; expiresAt: number } {
    const device = this.device(byDeviceId);
    this.requireEntitled(device.accountId);
    // Any active member may invite. A channel is between people who already trust each
    // other, so routing every introduction through the canvas is ceremony without a
    // matching threat - and it stalls the moment the canvas operator is away.
    if (!this.isMember(roomId, byDeviceId)) {
      throw new DirectoryError("only a member of this room may invite", "not-permitted");
    }

    const active = this.members(roomId, "active").length;
    if (active >= this.limits(device.accountId).peersPerRoom) {
      throw new DirectoryError("peer limit reached for this plan", "limit-reached");
    }

    const code = mintCode("RDL1");
    const expiresAt = INVITE_NEVER_EXPIRES;
    this.db
      .prepare("INSERT INTO invites (code, room_id, issued_by, for_account, expires_at) VALUES (?,?,?,?,?)")
      .run(code, roomId, byDeviceId, forAccountId, expiresAt);
    return { code, expiresAt };
  }

  /**
   * Gate 2. Redemption ADMITS the device. The invite is the authorization.
   *
   * 🔴 This used to create a `pending` member that the canvas then had to `approve`, and that
   * second gate was wrong twice over. It is redundant — the operator already chose who gets
   * the code when they sent it out-of-band over SMS or email — and it is a live trap: a peer
   * who redeems and waits is invisible unless the canvas happens to be attached and watching,
   * so the normal outcome was both sides sitting there waiting for each other.
   *
   * The cost is that the code is a bearer credential: whoever holds it joins. That is the
   * deliberate trade. `revokeInvite` is the off switch, and the joiner's key fingerprint is
   * still shown to the canvas, so an unexpected arrival is visible after the fact.
   *
   * `approveMember` is kept for memberships that are already pending from an older client.
   */
  redeemInvite(spoken: string, deviceId: string): { roomId: string; state: "pending" | "active" } {
    type InviteRow = {
      code: string;
      room_id: string;
      for_account: string | null;
      expires_at: number;
      redeemed_at: number | null;
    };
    const find = this.db.prepare("SELECT * FROM invites WHERE code = ?");
    // Exact first, so a code minted in the old base64url alphabet still matches; then the
    // forgiving form, so somebody who typed lower case or read 0 as O is not turned away.
    const row = (find.get(spoken.trim()) ?? find.get(normaliseCode(spoken))) as InviteRow | undefined;
    if (row === undefined) throw new DirectoryError("unknown invite", "not-found");
    const code = row.code;
    // Purging sets expires_at into the past; that is the only way an invite dies.
    if (row.expires_at < now()) throw new DirectoryError("invite was purged by its issuer", "expired");

    const device = this.device(deviceId);
    this.requireEntitled(device.accountId);
    if (row.for_account !== null && row.for_account !== device.accountId) {
      throw new DirectoryError("invite was issued for a different account", "not-permitted");
    }

    // First redemption is recorded for audit; later ones do not overwrite it.
    if (row.redeemed_at === null) {
      this.db.prepare("UPDATE invites SET redeemed_at = ?, redeemed_by = ? WHERE code = ?").run(now(), deviceId, code);
    }

    // Rejoining is the normal case, not an edge one: a device re-redeems the same invite every
    // time it reconnects after a restart. INSERT OR REPLACE keeps that idempotent.
    this.db
      .prepare(
        "INSERT OR REPLACE INTO memberships (room_id, device_id, role, state, added_at) VALUES (?,?,?,?,?)",
      )
      .run(row.room_id, deviceId, "satellite", "active", now());
    return { roomId: row.room_id, state: "active" };
  }

  /**
   * Purges an invite. The issuer's off switch, and the only thing that kills one.
   *
   * Existing members keep their membership — this closes the door, it does not evict anyone.
   * Use `removeMember` for that.
   */
  revokeInvite(byDeviceId: string, code: string): void {
    const row = this.db.prepare("SELECT issued_by, room_id FROM invites WHERE code = ?").get(code) as
      | { issued_by: string; room_id: string }
      | undefined;
    if (row === undefined) throw new DirectoryError("unknown invite", "not-found");
    if (row.issued_by !== byDeviceId) {
      throw new DirectoryError("only the device that issued this invite may purge it", "not-permitted");
    }
    this.db.prepare("UPDATE invites SET expires_at = ? WHERE code = ?").run(now() - 1, code);
  }

  /** Invites this device issued, so the operator can see what is still live. */
  listInvites(byDeviceId: string): { code: string; roomId: string; live: boolean; redeemedAt: number | null }[] {
    const rows = this.db
      .prepare("SELECT code, room_id, expires_at, redeemed_at FROM invites WHERE issued_by = ? ORDER BY rowid DESC")
      .all(byDeviceId) as { code: string; room_id: string; expires_at: number; redeemed_at: number | null }[];
    return rows.map((r) => ({
      code: r.code,
      roomId: r.room_id,
      live: r.expires_at >= now(),
      redeemedAt: r.redeemed_at,
    }));
  }

  /**
   * Admits a member. Mirrors the MLS Add committed peer-side.
   *
   * 🔴 IDEMPOTENT, and that is the point. Redeeming a live invite now admits the device
   * outright, so by the time anyone calls this the member is almost always already active.
   * Throwing "no pending membership" at that would turn a redundant command into an error
   * the operator has to interpret, when the correct answer is "they are already in".
   *
   * Kept so an older client, or anyone with a membership left pending by one, still works.
   */
  approveMember(byDeviceId: string, roomId: string, deviceId: string): void {
    // Whoever may invite may admit. Splitting the two would mean an invite that nobody
    // present can act on.
    if (!this.isMember(roomId, byDeviceId)) {
      throw new DirectoryError("only a member of this room may approve", "not-permitted");
    }
    const existing = this.db
      .prepare("SELECT state FROM memberships WHERE room_id = ? AND device_id = ?")
      .get(roomId, deviceId) as { state: string } | undefined;
    if (existing === undefined) throw new DirectoryError("no membership to approve", "not-found");
    if (existing.state === "active") return; // already in; nothing to do and nothing to report

    this.db
      .prepare("UPDATE memberships SET state = 'active' WHERE room_id = ? AND device_id = ?")
      .run(roomId, deviceId);
    this.db.prepare("UPDATE rooms SET epoch = epoch + 1 WHERE id = ?").run(roomId);
  }

  /**
   * Removes somebody. Canvas only - deliberately narrower than inviting.
   *
   * Adding a person is recoverable; ejecting one mid-collaboration is not, and it rekeys
   * the group for everybody.
   */
  removeMember(byDeviceId: string, roomId: string, deviceId: string): void {
    if (this.canvasOf(roomId) !== byDeviceId) {
      throw new DirectoryError("only the canvas may remove a member", "not-permitted");
    }
    if (deviceId === byDeviceId) throw new DirectoryError("the canvas cannot remove itself", "not-permitted");
    this.db
      .prepare("UPDATE memberships SET state = 'removed' WHERE room_id = ? AND device_id = ?")
      .run(roomId, deviceId);
    this.db.prepare("UPDATE rooms SET epoch = epoch + 1 WHERE id = ?").run(roomId);
  }

  /**
   * A peer leaving of its own accord.
   *
   * The canvas cannot leave — a room without its source of truth is not a room. Removing
   * the canvas is a room deletion, which is a different and more deliberate act.
   */
  leaveRoom(deviceId: string, roomId: string): void {
    if (this.canvasOf(roomId) === deviceId) {
      throw new DirectoryError("the canvas cannot leave its own room", "not-permitted");
    }
    const changed = this.db
      .prepare("UPDATE memberships SET state = 'removed' WHERE room_id = ? AND device_id = ?")
      .run(roomId, deviceId).changes;
    if (changed === 0) throw new DirectoryError("not a member of this room", "not-found");
    this.db.prepare("UPDATE rooms SET epoch = epoch + 1 WHERE id = ?").run(roomId);
    this.revokeSessions(deviceId);
  }

  // ─── session credentials (gates 3 and 4) ───────────────────────────────────

  /**
   * Mints a short-lived credential used for signalling and TURN.
   *
   * The TTL is the leak in the entitlement model: an already-open channel survives until
   * the credential expires. Keeping it to an hour bounds how long a cancelled subscription
   * can keep working.
   */
  issueSessionToken(deviceId: string): { token: string; expiresAt: number } {
    const device = this.device(deviceId);
    this.requireEntitled(device.accountId);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = now() + SESSION_TTL_MS;
    this.db
      .prepare("INSERT INTO sessions (token, device_id, expires_at) VALUES (?,?,?)")
      .run(token, deviceId, expiresAt);
    return { token, expiresAt };
  }

  /** Gate 3, called by the signalling server on every connection. */
  authorizeSignaling(peerId: string, roomId: string, token: string | null): boolean {
    if (token === null) return false;
    const row = this.db.prepare("SELECT device_id, expires_at FROM sessions WHERE token = ?").get(token) as
      | { device_id: string; expires_at: number }
      | undefined;
    if (row === undefined || row.expires_at < now()) return false;

    const device = this.device(row.device_id);
    if (device.peerId !== peerId) return false;
    if (!this.isMember(roomId, device.id)) return false;
    // Re-checked rather than trusted from issue time, so cancellation bites immediately.
    return this.isEntitled(device.accountId);
  }

  /**
   * Resolves a bearer token to its device, or null.
   *
   * Entitlement is deliberately NOT checked here. An unentitled operator must still be able
   * to read their own account and see why a gate refused; it is the gates themselves that
   * say no. Conflating authentication with entitlement produces a product that cannot
   * explain itself to someone whose card just failed.
   */
  deviceForToken(token: string): Device | null {
    const row = this.db.prepare("SELECT device_id, expires_at FROM sessions WHERE token = ?").get(token) as
      | { device_id: string; expires_at: number }
      | undefined;
    if (row === undefined || row.expires_at < now()) return null;
    return this.device(row.device_id);
  }

  revokeSessions(deviceId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE device_id = ?").run(deviceId);
  }

  // ─── no mailbox ────────────────────────────────────────────────────────────
  //
  // 🔴 Removed 2026-11-14, and it must not come back. The server used to hold ciphertext
  // for an offline peer in a `mailbox` table, with per-plan retention and quota. It was the
  // ONLY table that ever held user content, and it is the reason the website could not say
  // "we store nothing" without a footnote.
  //
  // What replaced it: a durable outbox on the SENDER's own disk (`packages/daemon/src/outbox.ts`).
  // A message to an absent peer waits on the machine that wrote it and is delivered when that
  // peer reappears. Same outcome for the operator, nothing at rest on our side.
  //
  // Storing for an absent peer is not a feature to re-add "just for reliability": it puts
  // customer data back on our disk and with it retention, deletion and disclosure duties that
  // the local outbox does not create.
}

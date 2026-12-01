/**
 * The directory server's store.
 *
 * 🔴 Read §3.1 of ARCHITECTURE-DIAGRAMS.md before adding a column. The server is allowed to
 * know accounts, devices, public keys, room membership, who is online and ciphertext sizes.
 * It must never be able to learn file contents, paths, room names chosen by a client, or
 * anything inside a mailbox blob. "We cannot read your messages" has to stay a statement
 * about the schema, not a promise about intentions.
 */

import Database from "better-sqlite3";

export type Db = Database.Database;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id                  TEXT PRIMARY KEY,
  email               TEXT NOT NULL UNIQUE,
  plan                TEXT NOT NULL DEFAULT 'none',
  status              TEXT NOT NULL DEFAULT 'inactive',
  stripe_customer_id  TEXT,
  -- Entitlement expiry. Checked on every gate; nothing renews itself.
  period_end          INTEGER,
  -- One-time code that attaches a machine to this account. Decision #7 means the platform
  -- owner creates accounts, so there must be a way to hand one to its owner that is not
  -- "type your email" - which would be account takeover by anyone who knows it.
  claim_code          TEXT UNIQUE,
  claim_expires       INTEGER,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  peer_id       TEXT NOT NULL UNIQUE,
  label         TEXT NOT NULL,
  -- The published MLS key package. Public by design: this IS the key directory.
  key_package   BLOB NOT NULL,
  fingerprint   TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_seen     INTEGER
);
CREATE INDEX IF NOT EXISTS devices_account ON devices(account_id);

CREATE TABLE IF NOT EXISTS rooms (
  id               TEXT PRIMARY KEY,
  -- Opaque to the server. Clients may send a label or a hash; we never interpret it.
  name             TEXT NOT NULL,
  canvas_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  epoch            INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,     -- canvas | satellite
  state      TEXT NOT NULL,     -- pending | active | removed
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (room_id, device_id)
);

CREATE TABLE IF NOT EXISTS invites (
  code         TEXT PRIMARY KEY,
  room_id      TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  issued_by    TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  -- The account the invite is FOR. An invite is a capability to request membership,
  -- never key material (RIDDLER.md, §5.6).
  for_account  TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at   INTEGER NOT NULL,
  redeemed_at  INTEGER,
  redeemed_by  TEXT REFERENCES devices(id)
);

-- 🔴 The mailbox is GONE, and this DROP is load-bearing — 2026-11-14.
--
-- It held ciphertext for offline peers and was the only table that ever stored user content.
-- Removing it from this schema would not remove it from a server that already ran the old
-- one, so the table is dropped explicitly on every start. A deployment that merely stopped
-- writing to it would still be holding customer data, which is precisely the claim we make
-- that we do not. Queueing now happens in the sender's own outbox, on their disk.
DROP TABLE IF EXISTS mailbox;

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_device ON sessions(device_id);
`;

/**
 * Columns added after the first release.
 *
 * `CREATE TABLE IF NOT EXISTS` skips an existing table entirely, so a database created by
 * an earlier version never gains them. Applied idempotently on every open.
 */
const MIGRATIONS: { table: string; column: string; ddl: string }[] = [
  { table: "accounts", column: "claim_code", ddl: "ALTER TABLE accounts ADD COLUMN claim_code TEXT" },
  { table: "accounts", column: "claim_expires", ddl: "ALTER TABLE accounts ADD COLUMN claim_expires INTEGER" },
];

export function openDb(path = ":memory:"): Db {
  const db = new Database(path);
  db.exec(SCHEMA);

  for (const migration of MIGRATIONS) {
    const columns = db.prepare(`PRAGMA table_info(${migration.table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === migration.column)) db.exec(migration.ddl);
  }
  return db;
}

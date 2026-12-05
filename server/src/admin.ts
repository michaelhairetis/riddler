#!/usr/bin/env node
/**
 * Operator-side administration, run on the server box.
 *
 * 🔴 This is for a PRIVATE directory. The public one has open signup, so nothing here is on
 * the path of an ordinary account: `riddler signup` creates it enabled and that is the end of
 * it. An operator who runs their own directory with `RIDDLER_OPEN_SIGNUP=0` enables accounts
 * one at a time, and this is the tool for it rather than hand-edited SQL
 * (ARCHITECTURE-DIAGRAMS.md §5.9).
 *
 * Decision #7 was zero free seats, when every account arrived this way. That is history; the
 * command survives because refusing strangers is a legitimate thing to want from your own box.
 *
 *   riddler-admin grant mike@example.com open
 *   riddler-admin revoke mike@example.com
 *   riddler-admin list
 */

import { openDb } from "./db.js";
import { Directory, type Plan } from "./directory.js";

// `open` is what a grant should use. The rest are legacy names kept so an existing database
// still resolves; see the Plan type in directory.ts.
const PLANS = new Set<Plan>(["none", "open", "personal", "pro", "enterprise"]);

/**
 * Declared rather than assigned to a const: TypeScript only narrows control flow through a
 * `never`-returning function when it is a declaration or carries an explicit variable type.
 */
function die(message: string): never {
  process.stderr.write(`riddler-admin: ${message}\n`);
  process.exit(1);
}

function main(): void {
  const db = openDb(process.env["RIDDLER_DB"] ?? "/var/lib/riddler/riddler.db");
  const dir = new Directory(db);
  const [command, ...rest] = process.argv.slice(2);

  switch (command) {
    case "grant": {
      const [email, plan = "personal", days = "365"] = rest;
      if (email === undefined) die("usage: grant <email> [plan] [days]");
      if (!PLANS.has(plan as Plan)) die(`unknown plan: ${plan}`);

      const account = dir.accountByEmail(email) ?? dir.createAccount(email);
      const until = Date.now() + Number(days) * 86_400_000;
      dir.setEntitlement(account.id, plan as Plan, "active", until);
      const claim = dir.issueClaim(account.id);
      process.stdout.write(
        `granted ${plan} to ${email} until ${new Date(until).toISOString().slice(0, 10)}\n` +
          `  account: ${account.id}\n\n` +
          `  Send them this, once:\n` +
          `    riddler login ${claim.code}\n\n` +
          `  Single use, expires ${new Date(claim.expiresAt).toISOString().slice(0, 10)}.\n`,
      );
      break;
    }
    case "revoke": {
      const [email] = rest;
      if (email === undefined) die("usage: revoke <email>");
      const account = dir.accountByEmail(email);
      if (account === null) die(`no account: ${email}`);
      dir.setEntitlement(account.id, account.plan, "inactive", null);
      // Gate 3 re-checks entitlement at use, but dropping live credentials makes the
      // revocation immediate rather than TTL-bounded.
      process.stdout.write(`revoked ${email}\n`);
      break;
    }
    case "claim": {
      const [email] = rest;
      if (email === undefined) die("usage: claim <email>");
      const account = dir.accountByEmail(email);
      if (account === null) die(`no account: ${email}`);
      const claim = dir.issueClaim(account.id);
      process.stdout.write(`riddler login ${claim.code}\n`);
      break;
    }
    case "list": {
      const rows = db
        .prepare("SELECT email, plan, status, period_end FROM accounts ORDER BY created_at")
        .all() as { email: string; plan: string; status: string; period_end: number | null }[];
      if (rows.length === 0) process.stdout.write("no accounts\n");
      for (const row of rows) {
        const until = row.period_end === null ? "no expiry" : new Date(row.period_end).toISOString().slice(0, 10);
        process.stdout.write(`${row.email.padEnd(32)} ${row.plan.padEnd(12)} ${row.status.padEnd(10)} ${until}\n`);
      }
      break;
    }
    default:
      process.stdout.write("usage: riddler-admin <grant|claim|revoke|list> ...\n");
  }
  db.close();
}

main();

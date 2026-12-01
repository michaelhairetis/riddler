/**
 * Local state paths and the trust policy, shared by every entry point.
 *
 * 🔴 Extracted so the CLI and the MCP server cannot drift. These were private to cli.ts, and
 * duplicating them into a second entry point is exactly how `riddler trust --list` ended up
 * announcing a default of `approve` while TrustStore shipped `execute` — two copies of one
 * fact, only one of them maintained. One definition, both callers.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { TrustStore } from "@riddler/policy";
import { stateRoot } from "@riddler/sync";

export const trustPath = (): string => `${stateRoot()}/trust.json`;
export const auditPath = (): string => `${stateRoot()}/audit.jsonl`;

/**
 * The stored policy, or riddler's own default when there is no file yet.
 *
 * The default is `execute`: riddler's premise is that the two people on a channel already
 * trust each other, so a peer's request runs rather than waiting for a prompt. It is never
 * hardcoded at a call site — read `store.defaults` so there is one source of truth.
 */
export function loadTrust(): TrustStore {
  try {
    return TrustStore.fromJSON(JSON.parse(readFileSync(trustPath(), "utf8")));
  } catch {
    return new TrustStore();
  }
}

export function saveTrust(store: TrustStore): void {
  mkdirSync(stateRoot(), { recursive: true });
  writeFileSync(trustPath(), `${JSON.stringify(store.toJSON(), null, 2)}\n`, "utf8");
}

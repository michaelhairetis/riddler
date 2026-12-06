/**
 * The local transcript.
 *
 * RIDDLER.md §12 Q5: "a human will want to read what their agent said to a colleague's
 * agent." Append-only, local, plaintext, and never sent anywhere — it is the operator's
 * record, not telemetry.
 *
 * Written as JSON Lines so it survives a crash mid-write: a truncated last line costs one
 * entry rather than the file.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditEntry {
  at: string;
  /** What happened, in the operator's vocabulary rather than the protocol's. */
  event:
    | "room-opened"
    | "peer-joined"
    | "peer-removed"
    | "sync-sent"
    | "sync-applied"
    | "conflict"
    | "context-shared"
    | "job-received"
    | "job-refused"
    | "job-completed"
    | "relay-delivered"
    | "relay-failed"
    | "message-read"
    | "attachment-sent"
    | "attachment-received"
    | "policy-changed";
  peer?: string;
  roomId?: string;
  detail: string;
}

export class AuditLog {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  record(entry: Omit<AuditEntry, "at">): AuditEntry {
    const full: AuditEntry = { at: new Date().toISOString(), ...entry };
    appendFileSync(this.path, `${JSON.stringify(full)}\n`, "utf8");
    return full;
  }

  /** Reads the log back, skipping any truncated final line from an interrupted write. */
  read(limit = Number.POSITIVE_INFINITY): AuditEntry[] {
    let contents: string;
    try {
      contents = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    const entries: AuditEntry[] = [];
    for (const line of contents.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        // A partial line at the tail. Expected after a crash; not an error.
      }
    }
    return entries.slice(-limit);
  }

  /** One screen for "what has this room cost me, and who did what". */
  summary(): { entries: number; byPeer: Record<string, number> } {
    const entries = this.read();
    const byPeer: Record<string, number> = {};
    for (const entry of entries) {
      if (entry.peer !== undefined) byPeer[entry.peer] = (byPeer[entry.peer] ?? 0) + 1;
    }
    return { entries: entries.length, byPeer };
  }
}

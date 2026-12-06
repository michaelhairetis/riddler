/**
 * Builds outbound envelopes with the bookkeeping every one of them needs.
 *
 * Sequence numbers are per sender and monotonic, so a receiver can spot a gap rather than
 * silently applying an out-of-order sync.
 */

import { randomUUID } from "node:crypto";

import {
  PROTOCOL_VERSION,
  type Attachment,
  type Budget,
  type Conflict,
  type ContextBundle,
  type FileSync,
  type Job,
  type JobResult,
  type Presence,
  type Receipt,
} from "@riddler/protocol";

import type { ApplyResult, Changes } from "@riddler/sync";

export class EnvelopeFactory {
  private seq = 0;

  constructor(
    private readonly room: string,
    private readonly from: string,
  ) {}

  private head() {
    return {
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      room: this.room,
      from: this.from,
      seq: this.seq++,
      ts: new Date().toISOString(),
    } as const;
  }

  fileSync(changes: Changes): FileSync {
    return { ...this.head(), type: "file-sync", ...changes };
  }

  /** Built from an apply result, so the reporter and the detector cannot drift apart. */
  conflict(result: Extract<ApplyResult, { status: "conflict" }>): Conflict {
    return {
      ...this.head(),
      type: "conflict",
      base: result.base,
      ours: result.ours,
      theirs: result.theirs,
      paths: result.paths,
      reason: result.reason,
    };
  }

  context(
    note: string,
    context: string,
    sourceSession: string | null,
    replyTo: string | null = null,
  ): ContextBundle {
    return { ...this.head(), type: "context-bundle", note, context, sourceSession, replyTo };
  }

  /** A file sent alongside a message, the way an email carries one. */
  attachment(
    file: { filename: string; mediaType: string; bytes: number; sha256: string; content: string },
    note: string,
    replyTo: string | null = null,
  ): Attachment {
    return { ...this.head(), type: "attachment", ...file, note, replyTo };
  }

  /** Tells a sender what actually became of their message. */
  receipt(ofId: string, status: Receipt["status"], detail = ""): Receipt {
    return { ...this.head(), type: "receipt", ofId, status, detail };
  }

  job(
    to: string,
    prompt: string,
    options: { parent: string | null; hops: number; hopLimit: number; budget: Budget },
  ): Job {
    return {
      ...this.head(),
      type: "job",
      jobId: randomUUID(),
      to,
      prompt,
      ...options,
      deadline: null,
      // What WE assert. The receiver's own policy is authoritative (§2.6).
      claimedTrust: "approve",
    };
  }

  jobResult(
    jobId: string,
    status: JobResult["status"],
    output: string,
    head: string | null,
    spent: Partial<Budget>,
  ): JobResult {
    return { ...this.head(), type: "job-result", jobId, status, output, head, spent };
  }

  presence(state: "online" | "offline"): Presence {
    return { ...this.head(), type: "presence", state };
  }
}

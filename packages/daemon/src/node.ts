/**
 * A riddler node — one peer's view of one room.
 *
 * Owns the shadow repo, the transport, and the decision about what the operator is told.
 * Everything above it (CLI, MCP server, relay) is a face on this object.
 */

import type { Budget, Envelope, FileChange } from "@riddler/protocol";
import type { AuditLog, BudgetLedger, TrustStore } from "@riddler/policy";
import type { Shadow } from "@riddler/sync";
import type { PeerId, Transport } from "@riddler/transport";

import { readAttachment, saveAttachment } from "./attachments.js";
import { EnvelopeFactory } from "./envelopes.js";
import type { ApprovalPrompt, JobExecutor } from "./jobs.js";
import { ReplayGuard } from "./replay.js";
import { summariseConflict, summariseSync } from "./summary.js";

export interface AppliedEvent {
  from: PeerId;
  head: string;
  files: FileChange[];
  /** The sentence relayed into the operator's live session. */
  summary: string;
}

export interface ConflictEvent {
  from: PeerId;
  reason: "diverged" | "unknown-base" | "apply-failed";
  paths: string[];
  ours: string;
  theirs: string;
  summary: string;
}

export interface JobEvent {
  jobId: string;
  from: string;
  prompt: string;
  status: "accepted" | "refused" | "completed";
  detail: string;
}

export interface ContextEvent {
  from: PeerId;
  /** This envelope's id — quote it to reply. */
  id: string;
  note: string;
  context: string;
  sourceSession: string | null;
  /** The message this answers, when it is part of a thread. */
  replyTo: string | null;
}

/**
 * What became of an inbound message.
 *
 * `shown-locally` is the honest answer when riddler received it but the operator has no
 * agent session wired — the message is on their screen, not in their agent's context.
 */
export type DeliveryStatus = "delivered" | "shown-locally" | "refused";

/** A status plus the sentence the sender should be shown instead of guessing. */
export interface DeliveryOutcome {
  status: DeliveryStatus;
  detail: string;
}

/**
 * The one-line summary that rides alongside a message body.
 *
 * Kept well under `noteChars` so it can never be the thing that fails validation — the body
 * has its own, much larger field. Cut at a line break when there is one near the start,
 * because the first line of a message is usually the summary a human would have written.
 */
/** Bytes a person can read at a glance, for a line announcing an arrival. */
function describeBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function preview(message: string): string {
  const firstLine = message.split("\n", 1)[0] ?? "";
  const head = firstLine.length > 0 && firstLine.length <= 200 ? firstLine : message.slice(0, 200);
  return head.length < message.length ? `${head.trimEnd()}…` : head;
}

export interface NodeHandlers {
  /** A peer's work landed cleanly. This is what reaches the operator. */
  onApplied?(event: AppliedEvent): void | Promise<void>;
  /** Divergence or a failed apply. Never resolved automatically. */
  onConflict?(event: ConflictEvent): void | Promise<void>;
  /**
   * Returning a status produces a receipt the sender can act on. Returning nothing is
   * treated as `shown-locally`, which is the truthful default for a handler that merely
   * printed it.
   *
   * 🔴 Return `{ status, detail }` to say WHY. `shown-locally` with no detail reads to the
   * sender as a malfunction — the message crossed the network and arrived, and the only
   * thing that did not happen is the push into a running agent, which needs an adapter for
   * that particular agent. The sender cannot know which of those two it is, and guesses
   * wrong, so the receiving side names the reason.
   */
  onContext?(
    event: ContextEvent,
  ): void | DeliveryStatus | DeliveryOutcome | Promise<void | DeliveryStatus | DeliveryOutcome>;
  /** A peer asked this machine to do work, or that work finished. */
  onJob?(event: JobEvent): void | Promise<void>;
  /** Background failures that have nowhere else to go. */
  onError?(error: Error): void;
}

export interface NodeOptions {
  peerId: PeerId;
  roomId: string;
  shadow: Shadow;
  transport: Transport;
  handlers?: NodeHandlers;
  /**
   * Per-sender policy. Omitted means "accept data from anyone in the room", which is only
   * appropriate for tests and the loopback demo — a real room always supplies one.
   */
  trust?: TrustStore;
  /** Local, append-only operator transcript (RIDDLER.md §12 Q5). */
  audit?: AuditLog;
  /**
   * Where a peer's attached files are written.
   *
   * 🔴 Never the canvas root. An attachment has not joined the shared folder, so writing it
   * there would sync it back to everybody and appear in the receiver's git history as a
   * change they never made. Omitted means this channel refuses attachments, which is the
   * right default for a node with no state directory.
   */
  inboxDir?: string;
  /**
   * Job RPC. Omitted means this machine accepts data but will not run work for a peer —
   * a reasonable posture, and the default.
   */
  jobs?: {
    executor: JobExecutor;
    ledger: BudgetLedger;
    /** Canvas root handed to the executor; work is confined to it. */
    workspace: string;
    /** Required for a peer at trust=approve. Without it, such jobs are denied. */
    approve?: ApprovalPrompt;
  };
  /**
   * How long the worktree must be quiet before a snapshot is taken.
   *
   * Debouncing is not only an efficiency measure: an agent writing a file mid-edit would
   * otherwise sync a half-written tree to every peer.
   */
  debounceMs?: number;
}

export class RiddlerNode {
  private readonly factory: EnvelopeFactory;
  private readonly handlers: NodeHandlers;
  private readonly debounceMs: number;

  /**
   * The head we believe each peer holds, used as the base for their next bundle.
   * Undefined means "never synced with this peer" and produces a full history.
   */
  private readonly peerBase = new Map<PeerId, string | null>();

  /**
   * Peers we have diverged from.
   *
   * Pushing to a diverged peer produces another conflict, and another notification, every
   * time either side saves a file. That is an agent-loop in miniature — RIDDLER.md §6 — so
   * we go quiet toward that peer until the divergence is actually resolved.
   */
  private readonly diverged = new Set<PeerId>();

  /**
   * Discards repeats. Required, not defensive: mailbox delivery is at-least-once, so a
   * duplicate is an expected event rather than an attack. See replay.ts.
   */
  private readonly replay = new ReplayGuard();

  /** Notes awaiting a receipt, keyed by envelope id. */
  private readonly receipts = new Map<
    string,
    { resolve: (value: { status: DeliveryStatus; detail: string }) => void; timer: NodeJS.Timeout }
  >();

  /** Dispatches awaiting a JobResult, keyed by job id. */
  private readonly pending = new Map<
    string,
    {
      resolve: (value: { status: string; output: string; head: string | null }) => void;
      timer: NodeJS.Timeout;
    }
  >();

  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: NodeOptions) {
    this.factory = new EnvelopeFactory(options.roomId, options.peerId);
    this.handlers = options.handlers ?? {};
    this.debounceMs = options.debounceMs ?? 400;
  }

  get peerId(): PeerId {
    return this.options.peerId;
  }

  start(): void {
    this.options.transport.onEnvelope((from, envelope) => this.receive(from, envelope));
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.flushing;
  }

  /**
   * Signals that the worktree may have changed. Safe to call on every filesystem event —
   * the debounce collapses a burst into one snapshot.
   */
  notifyLocalChange(): void {
    if (this.closed) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((e) => this.handlers.onError?.(e as Error));
    }, this.debounceMs);
  }

  /**
   * Snapshots and pushes to every peer. Returns the new head, or null if nothing changed.
   *
   * Callers can await this directly; tests do, instead of waiting on the debounce.
   */
  async flush(): Promise<string | null> {
    // Serialise: two concurrent flushes would race on `git add`.
    while (this.flushing !== null) await this.flushing;

    let resolve!: () => void;
    this.flushing = new Promise<void>((r) => (resolve = r));
    try {
      const head = await this.options.shadow.snapshot();
      // Push regardless: a commit may already exist from the inbound path, and pushTo is a
      // no-op when a peer is current.
      await this.pushToPeers();
      return head;
    } finally {
      this.flushing = null;
      resolve();
    }
  }

  /** Sends our current state to a specific peer, from whatever base we think they hold. */
  async pushTo(peer: PeerId): Promise<void> {
    if (this.diverged.has(peer)) return;
    const base = this.peerBase.get(peer) ?? null;
    const changes = await this.options.shadow.changesSince(base);
    if (changes === null) return;
    await this.options.transport.send(peer, this.factory.fileSync(changes));
    // Optimistic: corrected if they answer with unknown-base.
    this.peerBase.set(peer, changes.head);
  }

  private async pushToPeers(): Promise<void> {
    for (const peer of this.options.transport.peers()) {
      try {
        await this.pushTo(peer);
      } catch (error) {
        this.handlers.onError?.(error as Error);
      }
    }
  }

  /**
   * Sends a job to a peer and waits for its result.
   *
   * §2.5.2 measured why the default timeout is short rather than the full ten minutes:
   * while this call is outstanding, other peers' inbound messages queue behind it.
   */
  async dispatch(
    to: PeerId,
    prompt: string,
    options: { budget?: Budget; hopLimit?: number; parent?: string | null; timeoutMs?: number } = {},
  ): Promise<{ status: string; output: string; head: string | null }> {
    const envelope = this.factory.job(to, prompt, {
      parent: options.parent ?? null,
      hops: 0,
      hopLimit: options.hopLimit ?? 3,
      budget: options.budget ?? { turns: 20 },
    });

    const timeoutMs = options.timeoutMs ?? 120_000;
    const result = new Promise<{ status: string; output: string; head: string | null }>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(envelope.jobId);
        resolve({ status: "expired", output: `no reply from ${to} within ${timeoutMs}ms`, head: null });
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(envelope.jobId, { resolve, timer });
    });

    await this.options.transport.send(to, envelope);
    return await result;
  }

  /**
   * Drops a plain message into one peer's session.
   *
   * The cross-machine equivalent of Claude Code's own session-to-session messaging: from
   * the laptop, say something to the desktop and have it surface in whatever session is
   * holding that room open. Fire-and-forget — use `dispatch` when an answer is wanted.
   *
   * Carried as a context bundle rather than a job, because it is information, not a task.
   * The receiver reports it to its operator and does not act on it.
   */
  /**
   * Attaches a file to a message and sends both to one peer.
   *
   * 🔴 Not sync. The file lands in the peer's inbox, not in the shared folder, so it never
   * enters their git history and never comes back as a change they did not make. Anything
   * too big for an attachment belongs in the folder, and the error says so.
   */
  async sendFile(
    to: PeerId,
    path: string,
    options: { note?: string; replyTo?: string | null } = {},
  ): Promise<{ id: string; filename: string; bytes: number }> {
    const file = await readAttachment(path);
    const envelope = this.factory.attachment(file, options.note ?? "", options.replyTo ?? null);
    await this.options.transport.send(to, envelope);
    this.options.audit?.record({
      event: "attachment-sent",
      peer: to,
      roomId: this.options.roomId,
      detail: `${file.filename} (${file.bytes} bytes)`,
    });
    return { id: envelope.id, filename: file.filename, bytes: file.bytes };
  }

  async sendNote(
    to: PeerId,
    message: string,
    options: { replyTo?: string | null; timeoutMs?: number } = {},
  ): Promise<{ id: string; status: DeliveryStatus | "no-receipt"; detail: string }> {
    /**
     * 🔴 A message has no length limit, and used to have a 4,000-character one by accident.
     *
     * The whole text went into `note`, which is capped at `noteChars` for the short label it
     * was designed to be, while `context` — sized at 200,000 for exactly this — was left
     * empty. So a peer pasting anything longer than a few pages had their message REJECTED by
     * schema validation rather than truncated, with no sensible error. Mike's framing, and it
     * is the right one: if you can paste a ten-thousand-character rant into your own prompt,
     * you can send one to a peer's agent to read.
     *
     * The body therefore always travels in `context`, and `note` carries a preview so
     * anything that renders a one-line summary still has one.
     */
    const envelope = this.factory.context(
      preview(message),
      message,
      this.options.peerId,
      options.replyTo ?? null,
    );

    const timeoutMs = options.timeoutMs ?? 15_000;
    const receipt = new Promise<{ status: DeliveryStatus; detail: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.receipts.delete(envelope.id);
        // A peer running an older build, or one that vanished mid-send.
        resolve({ status: "shown-locally", detail: "no receipt within the timeout" });
      }, timeoutMs);
      timer.unref?.();
      this.receipts.set(envelope.id, { resolve, timer });
    });

    await this.options.transport.send(to, envelope);
    const result = await receipt;
    return { id: envelope.id, ...result };
  }

  /** Captured context travels as data, never as instructions (§5.5). */
  async shareContext(note: string, context: string, sourceSession: string | null = null): Promise<void> {
    await this.options.transport.broadcast(this.factory.context(note, context, sourceSession));
  }

  // ─── inbound ───────────────────────────────────────────────────────────────

  private async receive(from: PeerId, envelope: Envelope): Promise<void> {
    try {
      // 🔴 Policy is checked before anything is parsed further or written to disk. A
      // blocked peer must not be able to reach the shadow repo at all, and the check lives
      // here — in the daemon — rather than anywhere an agent could reason about it (§2.6).
      const trust = this.options.trust;
      if (trust !== undefined) {
        const decision = trust.canReceiveData(from);
        if (!decision.allow) {
          this.options.audit?.record({
            event: "job-refused",
            peer: from,
            roomId: this.options.roomId,
            detail: `${envelope.type} refused: ${decision.reason}`,
          });
          // Say so rather than going silent — a sender that hears nothing cannot tell
          // "blocked" from "offline".
          if (envelope.type === "context-bundle") {
            await this.options.transport
              .send(from, this.factory.receipt(envelope.id, "refused", decision.reason))
              .catch(() => undefined);
          }
          return;
        }
      }

      // Before anything acts on it. A duplicate FileSync would be harmless, but a
      // duplicate Job would run the work — and the spend — a second time.
      if (this.replay.isDuplicate(from, envelope.id, envelope.seq)) {
        this.options.audit?.record({
          event: "job-refused",
          peer: from,
          roomId: this.options.roomId,
          detail: `discarded a duplicate ${envelope.type} envelope`,
        });
        return;
      }

      switch (envelope.type) {
        case "file-sync":
          await this.onFileSync(from, envelope);
          break;
        case "conflict":
          await this.onConflictEnvelope(from, envelope);
          break;
        case "job":
          await this.onJob(from, envelope);
          break;
        case "job-result":
          this.onJobResult(envelope);
          break;
        case "context-bundle": {
          this.options.audit?.record({
            event: "context-shared",
            peer: from,
            roomId: this.options.roomId,
            detail: envelope.note.slice(0, 200),
          });
          const outcome = await this.handlers.onContext?.({
            from,
            id: envelope.id,
            note: envelope.note,
            context: envelope.context,
            sourceSession: envelope.sourceSession,
            replyTo: envelope.replyTo,
          });
          const resolved: DeliveryOutcome =
            outcome === undefined
              ? { status: "shown-locally", detail: "" }
              : typeof outcome === "string"
                ? { status: outcome, detail: "" }
                : outcome;
          await this.options.transport
            .send(from, this.factory.receipt(envelope.id, resolved.status, resolved.detail))
            .catch(() => undefined);
          break;
        }
        case "attachment": {
          await this.onAttachment(from, envelope);
          break;
        }
        case "receipt": {
          const pending = this.receipts.get(envelope.ofId);
          if (pending !== undefined) {
            this.receipts.delete(envelope.ofId);
            clearTimeout(pending.timer);
            pending.resolve({ status: envelope.status, detail: envelope.detail });
          }
          break;
        }
        default:
          // presence / job / job-result / member-change arrive in later milestones.
          break;
      }
    } catch (error) {
      this.handlers.onError?.(error as Error);
    }
  }

  /**
   * A peer attached a file.
   *
   * Saved to the room's inbox under the sender's name, then announced like any other
   * message — with the absolute path, because the point of telling an agent about a file is
   * that it can go and read it.
   *
   * 🔴 A failed hash is reported, not hidden, and the file is still kept. Telling somebody
   * "a file arrived and may be damaged, here it is" beats both silently handing over bad
   * bytes and silently discarding something they were waiting for.
   */
  private async onAttachment(
    from: PeerId,
    envelope: Extract<Envelope, { type: "attachment" }>,
  ): Promise<void> {
    const inboxDir = this.options.inboxDir;
    if (inboxDir === undefined) {
      this.handlers.onError?.(new Error(`${from} sent a file but this channel has nowhere to put it`));
      return;
    }

    let saved;
    try {
      saved = await saveAttachment(inboxDir, from, envelope);
    } catch (error) {
      this.handlers.onError?.(error as Error);
      return;
    }

    this.options.audit?.record({
      event: "attachment-received",
      peer: from,
      roomId: this.options.roomId,
      detail: `${envelope.filename} -> ${saved.path}`,
    });

    const lines = [
      `${from} sent you a file: ${envelope.filename} (${describeBytes(saved.bytes)})`,
      `saved to ${saved.path}`,
    ];
    if (!saved.intact) lines.push("⚠ the checksum did not match, so it may be incomplete");
    if (envelope.note !== "") lines.push("", envelope.note);

    const outcome = await this.handlers.onContext?.({
      from,
      id: envelope.id,
      note: lines[0]!,
      context: lines.join("\n"),
      sourceSession: null,
      replyTo: envelope.replyTo,
    });
    const resolved: DeliveryOutcome =
      outcome === undefined
        ? { status: "shown-locally", detail: "" }
        : typeof outcome === "string"
          ? { status: outcome, detail: "" }
          : outcome;
    await this.options.transport
      .send(from, this.factory.receipt(envelope.id, resolved.status, resolved.detail))
      .catch(() => undefined);
  }

  private async onFileSync(
    from: PeerId,
    envelope: Extract<Envelope, { type: "file-sync" }>,
  ): Promise<void> {
    // Commit local work FIRST.
    //
    // Without this, a fast-forward into a dirty worktree is refused by git and reported as
    // `apply-failed` — a confusing message for what is really an ordinary divergence. Worse,
    // the operator's uncommitted edits would be the thing standing in the way. Snapshotting
    // first makes the comparison honest and makes their work a commit like any other.
    await this.options.shadow.snapshot().catch((e) => this.handlers.onError?.(e as Error));

    const result = await this.options.shadow.applyFrom(from, {
      base: envelope.base,
      head: envelope.head,
      files: envelope.files,
      bundle: envelope.bundle,
    });

    if (result.status === "conflict") {
      // Always tell the sender, so both operators see the same thing.
      await this.options.transport
        .send(from, this.factory.conflict(result))
        .catch((e) => this.handlers.onError?.(e as Error));

      // `unknown-base` is a protocol retry, not an operator concern: the sender forgets
      // what it assumed and resends in full. Surfacing it would be noise about plumbing.
      if (result.reason === "unknown-base") return;

      if (result.reason === "diverged") this.diverged.add(from);

      this.options.audit?.record({
        event: "conflict",
        peer: from,
        roomId: this.options.roomId,
        detail: `${result.reason}: ${result.paths.join(", ") || "no paths"}`,
      });

      await this.handlers.onConflict?.({
        from,
        reason: result.reason,
        paths: result.paths,
        ours: result.ours,
        theirs: result.theirs,
        summary: summariseConflict(from, result.reason, result.paths),
      });
      return;
    }

    // We now hold their head, so our next push to them starts from it. A clean apply also
    // means whatever we had diverged over is behind us.
    this.peerBase.set(from, result.head);
    this.diverged.delete(from);

    if (result.status === "fast-forwarded") {
      this.options.audit?.record({
        event: "sync-applied",
        peer: from,
        roomId: this.options.roomId,
        detail: summariseSync(from, envelope.files),
      });

      await this.handlers.onApplied?.({
        from,
        head: result.head,
        files: envelope.files,
        summary: summariseSync(from, envelope.files),
      });
    }
  }

  /**
   * Handles an inbound job: trust, then budget, then the human, then run.
   *
   * Every refusal answers the sender with a JobResult rather than going silent, so a
   * dispatcher learns why instead of waiting out a timeout.
   */
  private async onJob(from: PeerId, envelope: Extract<Envelope, { type: "job" }>): Promise<void> {
    const jobs = this.options.jobs;
    const deny = async (status: "denied" | "exhausted" | "expired", detail: string) => {
      await this.options.transport
        .send(from, this.factory.jobResult(envelope.jobId, status, detail, null, {}))
        .catch((e) => this.handlers.onError?.(e as Error));
      this.options.audit?.record({ event: "job-refused", peer: from, roomId: this.options.roomId, detail });
      await this.handlers.onJob?.({ jobId: envelope.jobId, from, prompt: envelope.prompt, status: "refused", detail });
    };

    if (jobs === undefined) {
      return deny("denied", "this machine does not run work dispatched by peers");
    }

    // Gate 1 — trust. The sender's own claimedTrust is a hint; local policy decides.
    const trust = this.options.trust;
    if (trust !== undefined) {
      const decision = trust.canRunJob(from);
      if (!decision.allow) return deny("denied", decision.reason);

      // Gate 3 — the human, for a peer at `approve`.
      if (decision.requiresApproval) {
        const approved =
          jobs.approve === undefined
            ? false
            : await jobs.approve({
                jobId: envelope.jobId,
                from,
                prompt: envelope.prompt,
                workspace: jobs.workspace,
                budget: envelope.budget,
                trust: decision.level,
              });
        if (!approved) {
          return deny("denied", `the operator did not approve this job from ${from}`);
        }
      }
    }

    // Gate 2 — budget, hops, deadline and loop detection.
    const admitted = jobs.ledger.admit({
      jobId: envelope.jobId,
      parent: envelope.parent,
      from,
      hops: envelope.hops,
      hopLimit: envelope.hopLimit,
      budget: { ...envelope.budget },
      deadline: envelope.deadline === null ? null : Date.parse(envelope.deadline),
    });
    if (!admitted.ok) {
      return deny(admitted.reason === "expired" ? "expired" : "exhausted", admitted.detail);
    }

    this.options.audit?.record({
      event: "job-received",
      peer: from,
      roomId: this.options.roomId,
      detail: envelope.prompt.slice(0, 200),
    });
    await this.handlers.onJob?.({
      jobId: envelope.jobId,
      from,
      prompt: envelope.prompt,
      status: "accepted",
      detail: `running for ${from}`,
    });

    let outcome;
    try {
      outcome = await jobs.executor.run({
        jobId: envelope.jobId,
        from,
        prompt: envelope.prompt,
        workspace: jobs.workspace,
        budget: { ...envelope.budget },
      });
    } catch (error) {
      outcome = { status: "error" as const, output: (error as Error).message };
    }

    jobs.ledger.charge(envelope.jobId, outcome.spent?.turns ?? 1);
    jobs.ledger.finish(envelope.jobId);

    // Work may have changed files; push before reporting so the result and the tree agree.
    const head = await this.flush().catch(() => null);

    await this.options.transport
      .send(from, this.factory.jobResult(envelope.jobId, outcome.status, outcome.output, head, outcome.spent ?? {}))
      .catch((e) => this.handlers.onError?.(e as Error));

    this.options.audit?.record({
      event: "job-completed",
      peer: from,
      roomId: this.options.roomId,
      detail: `${outcome.status}: ${outcome.output.slice(0, 160)}`,
    });
    /**
     * 🔴 The WHOLE output, not a slice of it.
     *
     * This is the operator being told what just ran on their own machine, unasked, because
     * they let a peer dispatch work. Showing them the first 500 characters of it is the
     * wrong side of the trade: the sender gets the complete result and the owner of the
     * computer gets a fragment.
     */
    await this.handlers.onJob?.({
      jobId: envelope.jobId,
      from,
      prompt: envelope.prompt,
      status: "completed",
      detail: outcome.output,
    });
  }

  /** Resolves a dispatch that is waiting on this result. */
  private onJobResult(envelope: Extract<Envelope, { type: "job-result" }>): void {
    const pending = this.pending.get(envelope.jobId);
    if (pending === undefined) return;
    this.pending.delete(envelope.jobId);
    clearTimeout(pending.timer);
    pending.resolve({ status: envelope.status, output: envelope.output, head: envelope.head });
  }

  private async onConflictEnvelope(
    from: PeerId,
    envelope: Extract<Envelope, { type: "conflict" }>,
  ): Promise<void> {
    if (envelope.reason === "unknown-base") {
      // They lack a commit we assumed they had. Forget what we believed and resend in full.
      this.peerBase.set(from, null);
      await this.pushTo(from);
      return;
    }

    // The sender's divergence is ours too — stop pushing into it from this side as well.
    if (envelope.reason === "diverged") this.diverged.add(from);

    await this.handlers.onConflict?.({
      from,
      // Their "ours" is our "theirs". Report it from this operator's point of view.
      reason: envelope.reason,
      paths: envelope.paths,
      ours: envelope.theirs,
      theirs: envelope.ours,
      summary: summariseConflict(from, envelope.reason, envelope.paths),
    });
  }
}

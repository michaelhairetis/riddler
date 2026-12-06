/**
 * Riddler wire envelopes.
 *
 * Every message between peers is one of these. They are typed from the first commit
 * deliberately — RIDDLER.md §1: the product is a transport for agent work handoff that
 * happens to be expressible as messages, not a chat app. Retrofitting a job graph onto
 * free text later is the expensive mistake this file exists to avoid.
 *
 * This package performs no I/O and has no dependencies beyond zod.
 */

import { z } from "zod";

/** Bumped only for breaking wire changes. Receivers reject mismatches outright. */
export const PROTOCOL_VERSION = 1 as const;

/**
 * Caps enforced at the edge, before anything is queued or relayed.
 *
 * ARCHITECTURE-DIAGRAMS.md §3.3: a context snapshot is not a chat message. It can be
 * megabytes, it goes to every peer, and the mailbox holds a copy per offline recipient.
 * Uncapped, storage — not bandwidth — is what breaks the unit economics.
 */
export const LIMITS = {
  /**
   * Base64 git bundle carried inline, peer to peer.
   *
   * Generous on purpose. Nothing stores this: it goes straight down a data channel that
   * already chunks arbitrary payloads, so the only real cost is memory on two machines that
   * chose to collaborate. An earlier version applied the MAILBOX limit here too, which made
   * riddler refuse to sync an ordinary file for a server-side reason that did not apply.
   */
  bundleBytes: 256 * 1024 * 1024,
  /**
   * The same payload when the server has to hold it for an offline peer.
   *
   * This one genuinely is a storage bill - a copy per recipient, held for the plan's
   * retention window - so it stays small. A sync too big to park simply waits for the peer
   * to come online and goes direct.
   */
  mailboxBundleBytes: 8 * 1024 * 1024,
  /** Markdown context handed to a peer's agent. */
  contextChars: 200_000,
  /** Operator's free-text note attached to a broadcast. */
  noteChars: 4_000,
  /** Prompt dispatched to a peer. */
  promptChars: 100_000,
  /** Paths listed in a single FileSync summary. */
  filesPerSync: 5_000,
  /**
   * One attachment, decoded.
   *
   * Sized against what people actually attach to an email rather than against what the
   * channel could carry. Both ends hold the whole thing in memory as a base64 string and
   * again as a buffer, and a peer should not be able to make the other machine do that with
   * a gigabyte. Something larger belongs in the folder, which syncs as a packfile.
   */
  attachmentBytes: 32 * 1024 * 1024,
} as const;

// ─── primitives ──────────────────────────────────────────────────────────────

const Uuid = z.string().uuid();

/** Stable per-device identity. Bound to an MLS credential from Milestone C onward. */
const PeerId = z.string().min(1).max(128);

const RoomId = z.string().min(1).max(128);

/** Git object id in the shadow repo. Not the operator's repo — BUILD-PLAN.md §1. */
const GitRef = z.string().regex(/^[0-9a-f]{40}$/, "expected a 40-char git sha");

const Timestamp = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), "expected an ISO-8601 timestamp");

/**
 * Workspace-relative, forward-slashed, and never escaping the canvas root.
 *
 * ARCHITECTURE-DIAGRAMS.md §2.6: jobs and syncs touch the room root only. A peer must not
 * be able to name `~/.ssh` or a sibling project, so traversal is rejected here rather than
 * trusted to the filesystem layer.
 */
const WorkspacePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.startsWith("/"), "path must be relative to the canvas root")
  .refine((p) => !/(^|\/)\.\.(\/|$)/.test(p), "path must not traverse upward")
  .refine((p) => !p.includes("\\"), "path must use forward slashes")
  .refine((p) => !p.includes("\0"), "path must not contain a null byte");

/**
 * How far a peer's message is allowed to reach into this machine.
 * Default for any newly added peer is `approve` — never `execute` (§2.6).
 */
export const TrustLevel = z.enum(["context", "approve", "execute"]);
export type TrustLevel = z.infer<typeof TrustLevel>;

/**
 * Travels with a job and is decremented by the daemon, not by the agent.
 * RIDDLER.md §6 — enforced client-side, where the agent cannot argue with it.
 */
export const Budget = z.object({
  /** Remaining agent turns this job and its descendants may consume. */
  turns: z.number().int().min(0).max(10_000),
});
export type Budget = z.infer<typeof Budget>;

// ─── envelope base ───────────────────────────────────────────────────────────

const base = {
  v: z.literal(PROTOCOL_VERSION),
  id: Uuid,
  room: RoomId,
  from: PeerId,
  /** Monotonic per sender. Receivers use it to detect gaps and to de-duplicate. */
  seq: z.number().int().min(0),
  ts: Timestamp,
};

// ─── envelope variants ───────────────────────────────────────────────────────

/** One path's fate in a sync. `sha` is null for deletions. */
export const FileChange = z.object({
  path: WorkspacePath,
  status: z.enum(["add", "modify", "delete"]),
  bytes: z.number().int().min(0),
  sha: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
});
export type FileChange = z.infer<typeof FileChange>;

/**
 * Work moving between peers. The summary drives what the operator is told; the bundle is
 * what actually applies. `base` is the ref the sender believes the receiver holds — if it
 * does not, the receiver answers with a Conflict rather than guessing.
 */
export const FileSyncEnvelope = z.object({
  ...base,
  type: z.literal("file-sync"),
  /** null on the first sync into an empty shadow repo. */
  base: GitRef.nullable(),
  head: GitRef,
  files: z.array(FileChange).max(LIMITS.filesPerSync),
  /** base64 git bundle covering base..head. */
  bundle: z.string().max(LIMITS.bundleBytes),
});

/**
 * Divergence. Riddler never silently merges and never asks a human to run git — the
 * receiving agent already holds the code in context and resolves it (BUILD-PLAN.md §1).
 */
export const ConflictEnvelope = z.object({
  ...base,
  type: z.literal("conflict"),
  /** The last ref both sides agreed on. */
  base: GitRef.nullable(),
  ours: GitRef,
  theirs: GitRef,
  paths: z.array(WorkspacePath).max(LIMITS.filesPerSync),
  reason: z.enum(["diverged", "unknown-base", "apply-failed"]),
});

/**
 * Session context captured on demand. Never written to CLAUDE.md — that file is
 * instructions, loaded into every future session, and peer-authored text does not belong
 * there (ARCHITECTURE-DIAGRAMS.md §5.5). Delivered as data, tagged and attributed.
 */
export const ContextBundleEnvelope = z.object({
  ...base,
  type: z.literal("context-bundle"),
  note: z.string().max(LIMITS.noteChars),
  context: z.string().max(LIMITS.contextChars),
  /** Which of the sender's sessions produced this, for the operator's audit trail. */
  sourceSession: z.string().max(256).nullable(),
  /**
   * The envelope id this answers, if any.
   *
   * Turns one-way notes into a conversation: a peer can reply to a specific message rather
   * than shouting into the room, and both operators can follow which exchange is which.
   */
  replyTo: Uuid.nullable().default(null),
});

/**
 * A file sent the way you attach one to an email.
 *
 * 🔴 This is NOT file-sync, and conflating the two is the mistake to avoid. A sync moves the
 * channel's folder as a git packfile and both sides end up holding the same tree. An
 * attachment is a one-way copy of one file that the sender happened to have: it does not
 * join the folder, it does not version, and it cannot conflict.
 *
 * 🔴 `filename` is a BARE name and the receiver must still not trust it. It is peer-supplied
 * text that becomes a path on somebody else's disk, which is the oldest file-transfer bug
 * there is. The schema refuses separators, traversal, control characters and leading dots;
 * the receiver then takes its own basename anyway. Two layers, because one of them is a
 * regex.
 */
export const AttachmentEnvelope = z.object({
  ...base,
  type: z.literal("attachment"),
  filename: z
    .string()
    .min(1)
    .max(255)
    .refine((n) => !/[/\\]/.test(n), "a filename may not contain a path separator")
    .refine((n) => !/[\u0000-\u001f\u007f]/.test(n), "a filename may not contain control characters")
    .refine((n) => n !== "." && n !== ".." && !n.startsWith("."), "a filename may not start with a dot"),
  /** Advisory. The receiver stores the bytes either way and never executes them. */
  mediaType: z.string().max(255).default("application/octet-stream"),
  /** Decoded length, so the receiver can refuse before allocating. */
  bytes: z.number().int().min(0).max(LIMITS.attachmentBytes),
  /** sha256 of the decoded content. Proves the file arrived whole, and names it in a log. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected a 64-char sha256"),
  /** base64 of the file. 4/3 of `bytes`, plus padding. */
  content: z.string().max(Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 4),
  /** What the sender said when they attached it. The email body to its attachment. */
  note: z.string().max(LIMITS.noteChars).default(""),
  replyTo: Uuid.nullable().default(null),
});

/**
 * Confirms what actually happened to a message on the far side.
 *
 * 🔴 Exists because "sent" and "delivered" were indistinguishable. A note reaches a peer's
 * riddler, but only reaches their *agent session* if they started with a relay target —
 * and without a receipt the sender saw "Sent." either way. Reporting success for a
 * delivery that silently went nowhere is worse than reporting a failure.
 */
export const ReceiptEnvelope = z.object({
  ...base,
  type: z.literal("receipt"),
  /** The envelope being acknowledged. */
  ofId: Uuid,
  status: z.enum([
    /** Relayed into the recipient's live agent session. */
    "delivered",
    /** Received, but shown only in the recipient's terminal — no session wired. */
    "shown-locally",
    /** Refused by the recipient's trust policy. */
    "refused",
  ]),
  detail: z.string().max(LIMITS.noteChars).default(""),
});

/**
 * A unit of delegated work. `parent` makes the call graph explicit so a chain
 * (`andrew → mike-2`) is one structure rather than inferred from timing.
 */
export const JobEnvelope = z.object({
  ...base,
  type: z.literal("job"),
  jobId: Uuid,
  parent: Uuid.nullable(),
  to: PeerId,
  prompt: z.string().min(1).max(LIMITS.promptChars),
  /** Hops already taken. The daemon refuses to forward once this reaches hopLimit. */
  hops: z.number().int().min(0).max(32),
  hopLimit: z.number().int().min(1).max(32),
  budget: Budget,
  deadline: Timestamp.nullable(),
  /** Trust the SENDER asserts. A hint only — the receiver's local policy is authoritative. */
  claimedTrust: TrustLevel,
});

export const JobResultEnvelope = z.object({
  ...base,
  type: z.literal("job-result"),
  jobId: Uuid,
  status: z.enum(["ok", "error", "denied", "expired", "exhausted"]),
  output: z.string().max(LIMITS.contextChars),
  /** Shadow-repo head after the work, when the job changed files. */
  head: GitRef.nullable(),
  spent: Budget.partial(),
});

export const PresenceEnvelope = z.object({
  ...base,
  type: z.literal("presence"),
  state: z.enum(["online", "offline"]),
});

/** Membership moves; the MLS epoch it corresponds to is carried for ordering. */
export const MemberChangeEnvelope = z.object({
  ...base,
  type: z.literal("member-change"),
  action: z.enum(["add", "remove"]),
  member: PeerId,
  epoch: z.number().int().min(0),
});

/**
 * An encrypted envelope — the only shape that should ever reach the wire in production.
 *
 * 🔴 Note what the outer layer deliberately does NOT carry: no `seq`-ordered plaintext, no
 * message type, no room-relative detail. `from` and `room` remain visible because the
 * transport needs them to route, and §3.1 already admits that membership metadata is
 * observable. Everything that would reveal *what* is happening is inside `payload`.
 */
export const SealedEnvelope = z.object({
  ...base,
  type: z.literal("sealed"),
  /** base64 MLS private message. The server has no key for this. */
  payload: z.string().max(LIMITS.bundleBytes * 2),
  /** MLS epoch, so a receiver can tell "I cannot read this yet" from "this is corrupt". */
  epoch: z.number().int().min(0),
});

/**
 * MLS group management, and the one envelope that is deliberately NOT sealed.
 *
 * 🔴 It cannot be. A `welcome` is what lets a new peer into the group, so by definition they
 * cannot decrypt anything yet — sealing it would be a chicken-and-egg deadlock. It is safe in
 * the clear because MLS already encrypts a welcome to the joiner's published key package:
 * only the holder of that device's private half can open it, and the server holds no such
 * thing.
 *
 * A `commit` is an MLS private message and genuinely could ride inside a `sealed` envelope,
 * but it travels here too so that group management is one path with one set of rules rather
 * than two that can disagree about ordering.
 *
 * 🔴 `EncryptedTransport` passes this type through untouched in both directions. Nothing
 * else may use it: anything carrying operator content must be sealed, and the receiving side
 * hands these straight to the crypto layer and never to the node.
 */
export const MlsHandshakeEnvelope = z.object({
  ...base,
  type: z.literal("mls-handshake"),
  /**
   * `rejoin-request` is the self-healing path, and a channel is not reliable without it.
   *
   * A member who was offline while somebody else joined never applied that commit, so they
   * are an epoch behind and can decrypt nothing that follows. They cannot fix it themselves:
   * only the canvas can commit. So they say so, and the canvas adds them again, which rekeys
   * and issues a fresh welcome. Carries no payload.
   */
  kind: z.enum(["welcome", "commit", "rejoin-request"]),
  /** base64 MLS message: a Welcome, or a Commit as a private message. Empty for a request. */
  payload: z.string().max(LIMITS.bundleBytes),
  /** The sender's epoch, so the canvas can see how far behind somebody is. */
  epoch: z.number().int().min(0),
});

// ─── union ───────────────────────────────────────────────────────────────────

export const Envelope = z.discriminatedUnion("type", [
  FileSyncEnvelope,
  ConflictEnvelope,
  ContextBundleEnvelope,
  AttachmentEnvelope,
  JobEnvelope,
  JobResultEnvelope,
  PresenceEnvelope,
  MemberChangeEnvelope,
  ReceiptEnvelope,
  SealedEnvelope,
  MlsHandshakeEnvelope,
]);

export type Envelope = z.infer<typeof Envelope>;
export type EnvelopeType = Envelope["type"];

export type FileSync = z.infer<typeof FileSyncEnvelope>;
export type Conflict = z.infer<typeof ConflictEnvelope>;
export type ContextBundle = z.infer<typeof ContextBundleEnvelope>;
export type Job = z.infer<typeof JobEnvelope>;
export type JobResult = z.infer<typeof JobResultEnvelope>;
export type Presence = z.infer<typeof PresenceEnvelope>;
export type MemberChange = z.infer<typeof MemberChangeEnvelope>;
export type Receipt = z.infer<typeof ReceiptEnvelope>;
export type Sealed = z.infer<typeof SealedEnvelope>;
export type Attachment = z.infer<typeof AttachmentEnvelope>;
export type MlsHandshake = z.infer<typeof MlsHandshakeEnvelope>;

// ─── codec ───────────────────────────────────────────────────────────────────

export class ProtocolError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** Throws ProtocolError on anything malformed. Use at every trust boundary. */
export function parseEnvelope(input: unknown): Envelope {
  const result = Envelope.safeParse(input);
  if (!result.success) {
    throw new ProtocolError("invalid envelope", result.error.format());
  }
  return result.data;
}

export function decodeEnvelope(json: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new ProtocolError("envelope is not valid JSON", cause);
  }
  return parseEnvelope(parsed);
}

export function encodeEnvelope(envelope: Envelope): string {
  // Validate on the way out too: a bug that emits a malformed envelope should fail on the
  // machine that produced it, not on a peer's.
  return JSON.stringify(parseEnvelope(envelope));
}

export function isEnvelopeType<T extends EnvelopeType>(
  envelope: Envelope,
  type: T,
): envelope is Extract<Envelope, { type: T }> {
  return envelope.type === type;
}

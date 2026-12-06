export { RiddlerNode } from "./node.js";
export type {
  AppliedEvent,
  ConflictEvent,
  ContextEvent,
  DeliveryOutcome,
  DeliveryStatus,
  NodeHandlers,
  NodeOptions,
  JobEvent,
} from "./node.js";

export { EnvelopeFactory } from "./envelopes.js";
export { summariseSync, summariseConflict } from "./summary.js";

export { Watcher } from "./watcher.js";
export type { WatchOptions } from "./watcher.js";

export { relay, relayArgs, wrapForPeer } from "./relay.js";
export type { RelayOptions, RelayResult } from "./relay.js";

export { ClaudeExecutor, NullExecutor, launcher } from "./jobs.js";
export { CourierExecutor, courierPrompt } from "./courier.js";
export type { CourierOptions } from "./courier.js";
export type { JobExecutor, JobRequest, JobOutcome, ApprovalPrompt } from "./jobs.js";
export { readAttachment, saveAttachment, safeName, AttachmentError } from "./attachments.js";
export type { OutgoingAttachment, SavedAttachment } from "./attachments.js";

export { Outbox, withOutbox } from "./outbox.js";
export type { OutboxOptions } from "./outbox.js";

export { ReplayGuard } from "./replay.js";
export type { ReplayGuardOptions } from "./replay.js";

export { ClaudeCodeAdapter, OpenCodeAdapter, OpenCodeExecutor, createAdapter, detectAgent } from "./agents.js";
export type { AgentAdapter, AgentName, AgentSession, NotifyResult, OpenCodeOptions } from "./agents.js";

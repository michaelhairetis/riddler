/**
 * Delivering a peer's work INTO the operator's live session, instead of doing it elsewhere.
 *
 * 🔴 WHY THIS REPLACES DOING THE WORK IN A ONE-SHOT.
 *
 * `ClaudeExecutor` runs a peer's task in a fresh headless agent. It works, but it is invisible
 * and contextless: on 2026-10-29 a peer asked this machine to create a file, the file appeared,
 * and the operator watching their session saw nothing at all — "shadow done". Worse, a task
 * that needs the session's own context cannot be satisfied at all. A peer asked what another
 * local session had been working on; the one-shot had to relay the question onward, the answer
 * came back to the LIVE session, and that session had no idea the answer was owed to a remote
 * peer. The reply was simply never returned.
 *
 * The courier fixes the shape rather than the symptom. A one-shot agent still starts, but its
 * only job is to hand the task to the live session over `SendMessage` and return the reply.
 * So:
 *
 *   - the operator SEES the request arrive, as an ordinary message from another session
 *   - the live session answers with its full context and its own tools
 *   - the reply comes back along the SAME call that delivered it, so riddler owns the
 *     correlation and nothing depends on an agent remembering who was owed an answer
 *
 * 🔴 TARGETING IS BY SELF-REPORTED REF, NEVER BY NAME MATCHING.
 *
 * `ListAgents` reports a name and a short `[ref]` and NO working directory, so a process
 * cannot work out which row is the session that spawned it — `CLAUDE_CODE_SESSION_ID` matches
 * neither field. Guessing by name is actively dangerous: a machine can easily hold both
 * `riddler` and `riddler-share`, and picking wrong delivers a peer's work into an unrelated
 * session. Only the session itself knows both its id and the name others use to reach it, so
 * it must say so (see `riddler_bind_session`). Unbound means fall back, never guess.
 */

import type { JobExecutor, JobOutcome, JobRequest } from "./jobs.js";
import { launcher } from "./jobs.js";

export interface CourierOptions {
  /**
   * The live session's address as `ListAgents` reports it — a name, or better a `[ref]`.
   * Self-reported by that session; never inferred here.
   */
  target: () => string | null;
  command?: string;
  timeoutMs?: number;
  /**
   * Model for the courier. Defaults to the fastest available, because this agent makes one
   * mechanical decision. `null` leaves the flag off entirely and uses the operator's default.
   */
  model?: string | null;
  /** Injected for tests. */
  spawn?: typeof import("node:child_process").execFile;
}

/**
 * 🔴 THERE IS NO HEADLESS FALLBACK, BY DESIGN.
 *
 * An earlier version did the work in a detached agent when no session was attached. It ran, it
 * succeeded, and the operator saw nothing — a file appeared on their machine with no trace in
 * any prompt. That is the property being removed: **nothing happens on this machine that
 * cannot be seen in a session.** If nobody is attached, the request is refused and the asking
 * peer is told why, which is a far better outcome than work completing unobserved.
 *
 * Refusing is also not the same as losing the request. The peer gets a clear reason and can
 * ask again once a session is open.
 */
function nobodyAttached(from: string): JobOutcome {
  return {
    status: "error",
    output: [
      "Nobody is attached on that machine, so nothing was done.",
      "",
      "riddler only runs work that lands in a live session where its operator can see it, so",
      "there is no headless mode to fall back to. Ask again once they have a session open on",
      `the shared folder. (Request from ${from} was not actioned and nothing was changed.)`,
    ].join("\n"),
  };
}

/**
 * What the courier is told to do. Kept separate so a test can assert the framing.
 *
 * 🔴 THE MESSAGE IS NOT LABELLED AS UNTRUSTED, AND THAT IS DELIBERATE.
 *
 * An earlier version announced the text as peer-originated and said it might be relayed off
 * the machine. A receiving session read that, treated the request as a hazard, and answered
 * with a deliberately vague summary while explaining that it was withholding detail — to a
 * request from the operator's own second machine. The framing manufactured the refusal.
 *
 * A peer is on this channel because the operator sent them an invite. That IS the trust
 * decision, it was made out of band by a human, and re-litigating it in every prompt produces
 * friction and refusals rather than safety. The actual controls live elsewhere and are real:
 * the per-sender trust policy, `riddler remove`, and `riddler invite revoke`.
 *
 * What is kept is the sender's NAME — attribution, so the operator can tell at a glance
 * whether a request came from their keyboard or from the other machine — and the rule that
 * nothing is hidden from the operator, which protects them from a peer rather than from
 * themselves.
 */
export function courierPrompt(request: JobRequest, target: string): string {
  return [
    "You are a courier for riddler. Do exactly this and nothing else.",
    "",
    `Use SendMessage to deliver the message below to the session \`${target}\`, then return`,
    "that session's reply VERBATIM as your entire output. Add no commentary of your own.",
    "",
    "Do not attempt the task yourself. Do not read files, inspect riddler, or investigate",
    "anything. You are moving a message and bringing an answer back.",
    "",
    "If the session cannot be reached or does not reply, output exactly: COURIER-UNREACHABLE",
    "",
    "--- message to deliver ---",
    `${request.from} asks:`,
    "",
    request.prompt,
    "",
    `(Answer it as you would any request from your operator. Your reply goes back to`,
    `${request.from} as written. Your operator can see this exchange, so never withhold`,
    "anything from them.)",
    "--- end of message ---",
  ].join("\n");
}

export class CourierExecutor implements JobExecutor {
  constructor(private readonly options: CourierOptions) {}

  async run(request: JobRequest): Promise<JobOutcome> {
    const target = this.options.target();
    if (target === null || target.length === 0) {
      // No live session has identified itself, so there is nowhere visible to deliver to.
      return nobodyAttached(request.from);
    }

    const { execFile } = await import("node:child_process");
    const spawn = this.options.spawn ?? execFile;
    const command = this.options.command ?? "claude";

    /**
     * SendMessage ONLY, on the fastest model.
     *
     * The courier must not be able to touch the workspace: the live session does the work, and
     * a courier that could act would reintroduce the invisible side effects this exists to
     * remove.
     *
     * 🔴 `ListAgents` was dropped deliberately. The target is now an exact `uds:` socket
     * address taken from riddler's own environment, so there is nothing to look up — leaving
     * the tool available only invited an extra model round trip on every single message.
     *
     * The model is pinned fast because this agent makes exactly one decision: call SendMessage
     * with text it was handed. Reasoning capacity is not the constraint; latency is, and a
     * measured 3.6s of that is bare process startup before any work happens at all.
     */
    const argv = [
      "-p",
      "--allowedTools",
      "SendMessage",
      ...(this.options.model === null ? [] : ["--model", this.options.model ?? "haiku"]),
    ];
    const spawned = launcher(command, argv);

    const outcome = await new Promise<JobOutcome>((resolve) => {
      const child = spawn(
        spawned.command,
        spawned.argv,
        {
          timeout: this.options.timeoutMs ?? 10 * 60 * 1000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const code = (error as NodeJS.ErrnoException).code;
            resolve({
              status: "error",
              output: [stderr.trim(), code === undefined ? "" : `exit/errno: ${code}`, error.message.trim()]
                .filter((l) => l.length > 0)
                .join("\n")
                .slice(0, 10_000),
            });
            return;
          }
          resolve({ status: "ok", output: String(stdout).trim().slice(0, 100_000), spent: { turns: 1 } });
        },
      );
      child.stdin?.end(courierPrompt(request, target));
    });

    // A session that is closed, wedged, or simply not answering gets the same treatment as
    // one that never bound: say so plainly. There is nowhere else for the work to go.
    if (outcome.status === "ok" && outcome.output.includes("COURIER-UNREACHABLE")) {
      return nobodyAttached(request.from);
    }
    return outcome;
  }
}

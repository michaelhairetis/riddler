/**
 * Job RPC — "send this to Andrew, and tell me when it is done."
 *
 * ARCHITECTURE-DIAGRAMS.md §2.4: this is not messaging, it is a distributed call graph
 * with a return value. Jobs carry an id, a parent, a hop count and a budget so a chain
 * (mike-1 → andrew → mike-2) is one explicit structure rather than something inferred from
 * timing.
 *
 * 🔴 Three gates stand between an inbound job and anything running, in this order:
 *   1. Trust  — is this peer allowed to task this machine at all? (§2.6)
 *   2. Budget — hops, turns, spend, deadline, and loop detection (§6)
 *   3. Human  — at trust=approve, the operator says yes before work starts
 * All three live here, in the daemon, where an agent cannot reason its way past them.
 */

import type { Budget } from "@riddler/protocol";

export interface JobRequest {
  jobId: string;
  from: string;
  prompt: string;
  /** The canvas root. An executor must not touch anything outside it. */
  workspace: string;
  budget: Budget;
}

export interface JobOutcome {
  status: "ok" | "error" | "denied";
  output: string;
  /** What it actually cost, so the ledger reflects reality rather than the estimate. */
  spent?: Partial<Budget>;
}

/**
 * Runs a peer's prompt locally.
 *
 * Pluggable on purpose. The default spawns a headless agent; tests inject a stub; and a
 * deployment that prefers the Agent SDK or `opencode serve` (§2.5.7) swaps this one object
 * rather than touching the protocol or the gates.
 */
export interface JobExecutor {
  run(request: JobRequest): Promise<JobOutcome>;
}

/** Asks the operator. Returning false denies the job and tells the sender so. */
export type ApprovalPrompt = (request: JobRequest & { trust: string }) => boolean | Promise<boolean>;

/** Refuses everything, with an explanation. The safe default when none is configured. */
export class NullExecutor implements JobExecutor {
  async run(): Promise<JobOutcome> {
    return {
      status: "denied",
      output: "this machine has no job executor configured, so it cannot run work for a peer",
    };
  }
}

/**
 * How to actually start an agent on this platform.
 *
 * 🔴 ON WINDOWS THE AGENT IS A `.cmd` SHIM, AND `execFile` CANNOT RUN ONE.
 *
 * `claude` on Windows is `claude.cmd`, a batch file. CreateProcess only executes real
 * binaries, so `execFile("claude", ...)` fails with an empty stderr and the uninformative
 * message "Command failed: claude -p ...". A peer received exactly that on 2026-10-28 and it
 * was indistinguishable from riddler being broken.
 *
 * Routing through `cmd.exe /c` is what lets the shim resolve. The argv array is preserved
 * rather than collapsed into a string: `shell: true` would join the arguments with spaces and
 * no quoting, which splits the `--append-system-prompt` sentence into a dozen stray arguments.
 * Node quotes each element of an argv array on Windows, so this stays correct.
 *
 * The untrusted prompt never appears here — it goes on stdin (§2.5.2) — so nothing a peer
 * controls reaches a command line.
 *
 * `platform` is a parameter so the Windows branch is testable from Linux.
 */
export function launcher(
  command: string,
  argv: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string = process.env["ComSpec"] ?? "cmd.exe",
): { command: string; argv: string[] } {
  if (platform !== "win32") return { command, argv };
  // An explicit path to a real executable needs no shim.
  if (/\.(exe|com)$/i.test(command)) return { command, argv };
  return { command: comspec, argv: ["/c", command, ...argv] };
}

/**
 * Runs a peer's prompt through a headless agent in the canvas workspace.
 *
 * 🔴 Unlike the notification relay, this one genuinely acts — so the workspace is pinned
 * with `--add-dir` and the process runs with `cwd` set to the canvas root.
 *
 * The posture is `--permission-mode acceptEdits`: edits inside the canvas are accepted,
 * because that is what a shared folder is for, and everything else still goes through normal
 * permission handling. riddler does NOT pass `--dangerously-skip-permissions` or
 * `bypassPermissions`, which is the blanket bypass §2.5.6 warns must not survive contact with
 * peer-originated prompts. The narrow mode is the whole point: the previous posture passed
 * nothing at all, which sounds safer and in practice meant a dispatched job could read the
 * folder but never write to it, stalling on an approval prompt with no terminal to appear on.
 */
export class ClaudeExecutor implements JobExecutor {
  constructor(
    private readonly options: {
      command?: string;
      timeoutMs?: number;
      /** Extra argv, e.g. a narrower --allowedTools set for a given room. */
      extraArgs?: string[];
      /**
       * Permission posture for the dispatched agent. See the note on `run`.
       *
       * `bypassPermissions` is deliberately NOT the default and should not be made one: a
       * peer's prompt is untrusted input, and §2.5.6 is about exactly that blanket bypass.
       */
      permissionMode?: "acceptEdits" | "bypassPermissions" | "manual" | "plan";
    } = {},
  ) {}

  async run(request: JobRequest): Promise<JobOutcome> {
    const { execFile } = await import("node:child_process");
    const argv = [
      "-p",
      "--add-dir",
      request.workspace,
      /**
       * 🔴 WITHOUT THIS, A DISPATCHED JOB CAN READ BUT NEVER WRITE.
       *
       * `-p` is non-interactive and riddler spawns it with no terminal attached, so a file
       * write that needs permission waits on a prompt that cannot be rendered anywhere. The
       * job then reports "this needs approval on the other machine" and there is no approver
       * and no screen for one to appear on. That is a dead end, not a safety control — it
       * happened for real on 2026-10-28, asking a peer to create one file in the folder the
       * two of them had just agreed to share.
       *
       * `acceptEdits` accepts edits and nothing else. The job is already confined to the
       * canvas by `--add-dir` and `cwd`, and editing files in the shared folder is the entire
       * purpose of a shared folder. Everything riskier — shell, network, anything outward
       * facing — still goes through normal permission handling, which in `-p` mode means it
       * is refused rather than quietly allowed. That is the distinction that matters, and it
       * is why this is NOT `bypassPermissions`.
       */
      "--permission-mode",
      this.options.permissionMode ?? "acceptEdits",
      ...(this.options.extraArgs ?? []),
      "--append-system-prompt",
      /**
       * 🔴 Not labelled "untrusted", deliberately. A session that was told its request was
       * untrusted peer input treated a question from the operator's own second machine as a
       * hazard and answered with a deliberately vague summary. The framing manufactured the
       * refusal. A peer is on the channel because the operator invited them; that is the
       * trust decision, and re-litigating it in the prompt buys friction, not safety.
       *
       * The scope limits stay, because they are about blast radius rather than suspicion.
       */
      [
        `You are completing a task sent by ${request.from} over riddler.`,
        `Work only inside ${request.workspace}.`,
        "Never read or write credentials, and never perform an irreversible or",
        "outward-facing action such as a push, deploy, or delete.",
      ].join(" "),
    ];

    const command = this.options.command ?? "claude";
    const spawned = launcher(command, argv);

    return await new Promise<JobOutcome>((resolve) => {
      const child = execFile(
        spawned.command,
        spawned.argv,
        {
          cwd: request.workspace,
          timeout: this.options.timeoutMs ?? 10 * 60 * 1000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            // 🔴 Surface the CAUSE, not just the command line. `String(error)` alone produces
            // "Command failed: claude -p ..." with no reason attached, which is what a peer
            // received on 2026-10-28 — unactionable, and an invitation to go investigating.
            const code = (error as NodeJS.ErrnoException).code;
            const detail = [
              stderr.trim(),
              code === undefined ? "" : `exit/errno: ${code}`,
              error.message.trim(),
              `ran: ${spawned.command} ${spawned.argv.join(" ")}`,
              code === "ENOENT"
                ? `'${command}' was not found on PATH for this process. An agent launched by a ` +
                  `desktop app does not always inherit your shell's PATH.`
                : "",
            ]
              .filter((l) => l.length > 0)
              .join("\n");
            resolve({ status: "error", output: detail.slice(0, 10_000) });
            return;
          }
          resolve({ status: "ok", output: stdout.slice(0, 100_000), spent: { turns: 1 } });
        },
      );
      // The prompt goes on stdin, never interpolated into argv (§2.5.2).
      child.stdin?.end(request.prompt);
    });
  }
}

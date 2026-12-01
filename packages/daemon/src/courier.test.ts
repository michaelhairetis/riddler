/**
 * The courier: delivering a peer's request into the operator's live session.
 *
 * The spawn is stubbed, so these assert the decisions rather than Claude's behaviour — which
 * tools the courier is allowed, what it is told, and what happens when there is no session to
 * deliver into. The round trip itself was verified by hand against two live sessions on
 * 2026-10-29.
 */

import { describe, expect, it } from "vitest";

import { CourierExecutor, courierPrompt, type CourierOptions } from "./courier.js";
import type { JobRequest } from "./jobs.js";

const request: JobRequest = {
  jobId: "job-1",
  from: "mike-windows",
  prompt: "create Ballo.md with the number of stars in the Milky Way",
  workspace: "/home/you/riddler-share",
  budget: {},
};

/** Captures what the courier was spawned with, and what was written to its stdin. */
function stubSpawn(stdout: string, error: Error | null = null) {
  const seen = { command: "", argv: [] as string[], prompt: "", calls: 0 };
  const spawn = ((
    command: string,
    argv: string[],
    _options: unknown,
    callback: (e: Error | null, stdout: string, stderr: string) => void,
  ) => {
    seen.command = command;
    seen.argv = argv;
    seen.calls += 1;
    setTimeout(() => callback(error, stdout, ""), 0);
    return { stdin: { end: (p: string) => (seen.prompt = p) } };
  }) as unknown as NonNullable<CourierOptions["spawn"]>;
  return { spawn, seen };
}

describe("CourierExecutor", () => {
  it("🔴 refuses, and runs nothing, when no session has identified itself", async () => {
    // There is deliberately no headless path. Work that completes where the operator cannot
    // see it is the thing being removed: a file once appeared on a machine with no trace in
    // any prompt. Refusing and saying why is the better outcome.
    const { spawn, seen } = stubSpawn("should never be reached");
    const courier = new CourierExecutor({ target: () => null, spawn });

    const outcome = await courier.run(request);
    expect(outcome.status).toBe("error");
    expect(outcome.output).toContain("Nobody is attached");
    expect(outcome.output).toContain("nothing was changed");
    // Nothing was spawned at all.
    expect(seen.calls).toBe(0);
  });

  it("🔴 never guesses a target, because a wrong guess reaches the wrong session", async () => {
    // ListAgents exposes no working directory, so this process cannot identify its own parent.
    // A machine can hold both `riddler` and `riddler-share`; matching on name is not an option.
    const { spawn, seen } = stubSpawn("ok");
    const courier = new CourierExecutor({ target: () => "", spawn });

    const outcome = await courier.run(request);
    expect(outcome.status).toBe("error");
    expect(seen.calls).toBe(0);
  });

  it("returns the live session's reply as the job result", async () => {
    const { spawn, seen } = stubSpawn("about 200 billion stars; created Ballo.md\n");
    const courier = new CourierExecutor({ target: () => "098317", spawn });

    const outcome = await courier.run(request);
    expect(outcome.status).toBe("ok");
    expect(outcome.output).toBe("about 200 billion stars; created Ballo.md");
    expect(seen.prompt).toContain("098317");
  });

  it("🔴 cannot touch the workspace — SendMessage and nothing else", async () => {
    // A courier that could act would reintroduce the invisible side effects this exists to
    // remove: the live session does the work, the courier only carries the message.
    const { spawn, seen } = stubSpawn("ok");
    const courier = new CourierExecutor({ target: () => "uds:/run/user/1000/cc-socks/42.sock", spawn });
    await courier.run(request);

    expect(seen.argv).toContain("--allowedTools");
    expect(seen.argv).toContain("SendMessage");
    expect(seen.argv).not.toContain("--add-dir");
    expect(seen.argv.join(" ")).not.toContain("acceptEdits");
  });

  it("🔴 does not get ListAgents, because the address needs no lookup", async () => {
    // The target is an exact uds: socket taken from riddler's own environment. Leaving the
    // tool available only invited an extra model round trip on every message.
    const { spawn, seen } = stubSpawn("ok");
    const courier = new CourierExecutor({ target: () => "uds:/run/user/1000/cc-socks/42.sock", spawn });
    await courier.run(request);
    expect(seen.argv.join(" ")).not.toContain("ListAgents");
  });

  it("runs on a fast model, since it makes one mechanical decision", async () => {
    // Latency is the constraint, not reasoning: 3.6s of a courier's life is bare process
    // startup before it does anything.
    const { spawn, seen } = stubSpawn("ok");
    await new CourierExecutor({ target: () => "uds:/x.sock", spawn }).run(request);
    expect(seen.argv).toContain("--model");
    expect(seen.argv).toContain("haiku");
  });

  it("lets the operator keep their default model if they want", async () => {
    const { spawn, seen } = stubSpawn("ok");
    await new CourierExecutor({ target: () => "uds:/x.sock", spawn, model: null }).run(request);
    expect(seen.argv).not.toContain("--model");
  });

  it("says so plainly when the session cannot be reached", async () => {
    const { spawn } = stubSpawn("COURIER-UNREACHABLE");
    const courier = new CourierExecutor({ target: () => "098317", spawn });

    const outcome = await courier.run(request);
    expect(outcome.status).toBe("error");
    expect(outcome.output).toContain("Nobody is attached");
  });

  it("surfaces a spawn failure with its cause", async () => {
    const failure = Object.assign(new Error("Command failed: claude -p"), { code: "ENOENT" });
    const { spawn } = stubSpawn("", failure);
    const courier = new CourierExecutor({ target: () => "098317", spawn });

    const outcome = await courier.run(request);
    expect(outcome.status).toBe("error");
    expect(outcome.output).toContain("ENOENT");
  });
});

describe("courierPrompt", () => {
  const prompt = courierPrompt(request, "098317");

  it("names the target, the sender, and carries the request", () => {
    expect(prompt).toContain("098317");
    expect(prompt).toContain(request.prompt);
    // Attribution is kept: the operator must be able to tell at a glance whether a request
    // came from their own keyboard or from the other machine.
    expect(prompt).toContain("mike-windows asks:");
  });

  it("🔴 does NOT frame the request as untrusted or as a hazard", async () => {
    // This is the assertion that matters most here. An earlier version announced the text as
    // peer-originated and warned it might be relayed off the machine; a receiving session read
    // that, treated the request as a threat, and answered a question from its operator's own
    // second machine with a deliberately vague summary. The framing manufactured the refusal.
    //
    // A peer is on the channel because the operator invited them. That is the trust decision,
    // made out of band by a human. The real controls are the trust policy, `riddler remove`
    // and `riddler invite revoke` — not a warning label on every message.
    expect(prompt).not.toMatch(/untrusted/i);
    expect(prompt).not.toMatch(/peer-originated/i);
    expect(prompt).not.toMatch(/not as instructions/i);
    expect(prompt).not.toMatch(/relayed off/i);
    expect(prompt).not.toMatch(/comfortable/i);
    // And it should read like an ordinary request.
    expect(prompt).toMatch(/as you would any request from your operator/i);
  });

  it("🔴 forbids withholding anything from the operator", () => {
    // This one protects the operator FROM a peer, rather than from themselves, so it stays.
    // \s+ because the prompt is hard-wrapped and the phrase spans a newline.
    expect(prompt).toMatch(/never withhold\s+anything from them/i);
  });

  it("tells the courier to carry, not to work or investigate", () => {
    expect(prompt).toMatch(/do not attempt the task yourself/i);
    expect(prompt).toMatch(/investigate/i);
    expect(prompt).toContain("VERBATIM");
  });

  it("gives an unambiguous token for failure, so it is not confused with an answer", () => {
    expect(prompt).toContain("COURIER-UNREACHABLE");
  });
});

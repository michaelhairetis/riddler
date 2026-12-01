/**
 * Loop control.
 *
 * RIDDLER.md §6 calls this out as bigger than the transport crypto: "A replies to B, B
 * replies to A, forever." Turn budgets, hop limits and cycle detection stop that.
 *
 * 🔴 Spend is deliberately NOT tracked here. What a peer's work costs is a matter between
 * them and whoever bills them; riddler is a transport, not a metering service, and a cap it
 * invented would be both wrong and unenforceable. Loops are riddler's problem because riddler
 * is what makes them possible.
 *
 * 🔴 This lives in the daemon, deliberately — §2.6: "enforced client-side, where the agent
 * cannot talk it out of them." A limit an agent can reason about is not a limit.
 */

export interface Budget {
  /** Agent turns remaining for this job and everything it spawns. */
  turns: number;
}

export interface JobTicket {
  jobId: string;
  parent: string | null;
  from: string;
  hops: number;
  hopLimit: number;
  budget: Budget;
  deadline: number | null;
}

export type Refusal =
  | { ok: true }
  | { ok: false; reason: "hop-limit" | "no-turns" | "expired" | "cycle"; detail: string };

export interface LedgerOptions {
  maxHops?: number;
}

/**
 * Prevents runaway chains.
 *
 * The cycle check matters more than it looks: hop limits alone do not stop A→B→A→B if each
 * side issues a *fresh* job rather than forwarding, which is exactly what two cooperating
 * agents naturally do.
 */
export class BudgetLedger {
  private readonly active = new Map<string, JobTicket>();
  private readonly ancestry = new Map<string, Set<string>>();

  constructor(private readonly options: LedgerOptions = {}) {}

  /** Decides whether an inbound job may start at all. */
  admit(ticket: JobTicket): Refusal {
    const maxHops = this.options.maxHops ?? 8;
    if (ticket.hops >= ticket.hopLimit) {
      return { ok: false, reason: "hop-limit", detail: `job reached its hop limit of ${ticket.hopLimit}` };
    }
    if (ticket.hops >= maxHops) {
      return { ok: false, reason: "hop-limit", detail: `job exceeded this machine's limit of ${maxHops} hops` };
    }
    if (ticket.budget.turns <= 0) {
      return { ok: false, reason: "no-turns", detail: "job arrived with no turns left" };
    }
    if (ticket.deadline !== null && ticket.deadline < Date.now()) {
      return { ok: false, reason: "expired", detail: "job deadline has passed" };
    }

    // A job whose own id already appears in its ancestry is a loop closing.
    const line = ticket.parent === null ? new Set<string>() : new Set(this.ancestry.get(ticket.parent) ?? []);
    if (line.has(ticket.jobId)) {
      return { ok: false, reason: "cycle", detail: "job is already an ancestor of itself" };
    }
    if (ticket.parent !== null) line.add(ticket.parent);

    this.ancestry.set(ticket.jobId, line);
    this.active.set(ticket.jobId, ticket);
    return { ok: true };
  }

  /** Records consumption. Returns a refusal when the job must stop now. */
  charge(jobId: string, turns: number): Refusal {
    const ticket = this.active.get(jobId);
    if (ticket === undefined) return { ok: false, reason: "cycle", detail: `unknown job: ${jobId}` };

    ticket.budget.turns -= turns;
    if (ticket.budget.turns <= 0) return { ok: false, reason: "no-turns", detail: "job ran out of turns" };
    return { ok: true };
  }

  /**
   * Budget for a job this job dispatches onward.
   *
   * The child draws from the parent's remaining allowance rather than getting a fresh one —
   * otherwise a chain of three peers multiplies the budget instead of dividing it.
   */
  derive(parentId: string, to: string): { ticket: Omit<JobTicket, "jobId">; refusal?: Refusal } {
    const parent = this.active.get(parentId);
    if (parent === undefined) {
      return {
        ticket: { parent: parentId, from: to, hops: 0, hopLimit: 1, budget: { turns: 0 }, deadline: null },
        refusal: { ok: false, reason: "cycle", detail: `unknown parent job: ${parentId}` },
      };
    }
    return {
      ticket: {
        parent: parentId,
        from: to,
        hops: parent.hops + 1,
        hopLimit: parent.hopLimit,
        budget: { turns: parent.budget.turns },
        deadline: parent.deadline,
      },
    };
  }

  finish(jobId: string): void {
    this.active.delete(jobId);
    this.ancestry.delete(jobId);
  }

  get activeJobs(): number {
    return this.active.size;
  }
}

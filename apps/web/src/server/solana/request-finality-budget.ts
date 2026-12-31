import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A hosted web request has a hard time limit, and a request that overruns it is
 * cut off with a bare 502/504 and no result. Synchronous Netlify functions stop
 * at 60 seconds, and that limit is confirmed for this deployment. A confidential
 * payroll request can wait for finality in many places (proof setup, the transfer,
 * balance application, cleanup), and everything else it does (reads, proof
 * generation, signing, database writes) is outside the wait budget and takes
 * several seconds of its own.
 *
 * One request therefore gets one deliberately short budget for all of its finality
 * waits. Whatever is left is what the next wait may use, and when it runs out the
 * step is returned as the existing resumable "pending" state and continued from its
 * persisted signature. A short budget only costs more round trips, never a wrong
 * result, and the pages continue a pending step by themselves. The budget is
 * carried with the request (not in a module variable), so concurrent requests
 * never share or consume each other's time.
 *
 * There are two sizes, chosen by what a request does between its waits. Every
 * wait on a request reads what is left of its budget through remainingFinalityMs;
 * none keeps a clock of its own, because two independent clocks in one request
 * add up past the platform limit.
 */

/**
 * Claims, escrow funding and recovery. A step of these generates proofs, signs and
 * writes between waits, and the step after the budget is spent still has to be
 * prepared and submitted before the request can answer, so the waits end early.
 */
export const REQUEST_FINALITY_BUDGET_MS = 20_000;

/**
 * Reserve setup and funding, and the account setup of a payroll claim escrow.
 * Between waits they only read, sign and submit, so their waits may use more of
 * the 60 seconds and one request can usually finish a whole step.
 */
export const SETUP_REQUEST_FINALITY_BUDGET_MS = 35_000;

const budgets = new AsyncLocalStorage<{ deadline: number }>();

/** Runs `run` with one finality budget; a call nested in a running budget shares it. */
export function withRequestFinalityBudget<T>(
  run: () => Promise<T>,
  budgetMs: number = REQUEST_FINALITY_BUDGET_MS,
  now: () => number = Date.now
): Promise<T> {
  if (budgets.getStore()) return run();
  return budgets.run({ deadline: now() + budgetMs }, run);
}

/**
 * How long the current request may still wait for finality. Outside a budgeted
 * request there is nothing to share, so a wait gets the full budget.
 */
export function remainingFinalityMs(now: () => number = Date.now): number {
  const budget = budgets.getStore();
  return budget ? Math.max(0, budget.deadline - now()) : REQUEST_FINALITY_BUDGET_MS;
}

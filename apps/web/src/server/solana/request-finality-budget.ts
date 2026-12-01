import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Synchronous Netlify functions stop at 60 seconds. A confidential payroll request
 * can wait for finality in many places (proof setup, the transfer, balance
 * application, cleanup), and each wait used to have its own 40 second timeout, so a
 * request with several waits could run past the platform limit and be cut off with
 * its result unknown.
 *
 * One request gets one budget for all of its finality waits. Whatever is left is
 * what the next wait may use, and when it runs out the step is returned as the
 * existing resumable "pending" state and continued from its persisted signature.
 * The budget is carried with the request (not in a module variable), so
 * concurrent requests never share or consume each other's time.
 */
export const REQUEST_FINALITY_BUDGET_MS = 35_000;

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

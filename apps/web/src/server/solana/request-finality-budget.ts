import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A hosted web request has a hard time limit, and a request that overruns it is
 * cut off with a bare 502/504 and no result. Netlify documents 60 seconds for
 * synchronous functions, but sites on older plans still run at 26 seconds or less,
 * and the limit that applies to a deployment cannot be read from inside it. A
 * confidential payroll request can wait for finality in many places (proof setup,
 * the transfer, balance application, cleanup), and everything else it does (reads,
 * proof generation, signing, database writes) is outside this budget.
 *
 * One request therefore gets one deliberately short budget for all of its finality
 * waits. Whatever is left is what the next wait may use, and when it runs out the
 * step is returned as the existing resumable "pending" state and continued from its
 * persisted signature. A short budget only costs more round trips, never a wrong
 * result, and the contributor page continues a pending claim by itself. The budget
 * is carried with the request (not in a module variable), so concurrent requests
 * never share or consume each other's time.
 */
export const REQUEST_FINALITY_BUDGET_MS = 20_000;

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

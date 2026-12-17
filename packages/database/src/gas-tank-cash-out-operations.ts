import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import type { Database } from "./client";
import { gasTankCashOutOperations, gasTankProofAccounts } from "./schema";

/**
 * Durable parent record of one contributor cash-out.
 *
 * Settlement (what happened to the withdrawal) and cleanup (what happened to the temporary
 * proof accounts the Gas Tank funded) are separate state machines. A finalized withdrawal is
 * a completed cash-out even while cleanup is still pending, and a failed cleanup never makes a
 * finalized cash-out look failed or invites a second one.
 */

export const CASH_OUT_SETTLEMENT_STATES = [
  "PREPARED",
  "PROOF_CONTEXTS_CREATED",
  "WITHDRAW_SUBMITTED",
  "WITHDRAW_CONFIRMED",
  "WITHDRAW_FAILED",
  "OUTCOME_UNKNOWN",
  "RECONCILIATION_REQUIRED"
] as const;
export type CashOutSettlementState = (typeof CASH_OUT_SETTLEMENT_STATES)[number];

export const CASH_OUT_CLEANUP_STATES = [
  "NOT_REQUIRED",
  "PENDING",
  "CLEANING",
  "CLEANED",
  "RETRYABLE_ERROR",
  "MANUAL_REVIEW"
] as const;
export type CashOutCleanupState = (typeof CASH_OUT_CLEANUP_STATES)[number];

const SETTLEMENT_TRANSITIONS: Record<CashOutSettlementState, readonly CashOutSettlementState[]> = {
  PREPARED: ["PROOF_CONTEXTS_CREATED", "WITHDRAW_SUBMITTED", "WITHDRAW_FAILED"],
  PROOF_CONTEXTS_CREATED: ["WITHDRAW_SUBMITTED", "WITHDRAW_FAILED"],
  WITHDRAW_SUBMITTED: ["WITHDRAW_CONFIRMED", "WITHDRAW_FAILED", "OUTCOME_UNKNOWN"],
  OUTCOME_UNKNOWN: ["WITHDRAW_CONFIRMED", "WITHDRAW_FAILED", "RECONCILIATION_REQUIRED"],
  RECONCILIATION_REQUIRED: ["WITHDRAW_CONFIRMED", "WITHDRAW_FAILED"],
  WITHDRAW_CONFIRMED: [],
  WITHDRAW_FAILED: []
};

export function canTransitionCashOutSettlement(
  from: CashOutSettlementState,
  to: CashOutSettlementState
): boolean {
  return from === to || SETTLEMENT_TRANSITIONS[from].includes(to);
}

/** States in which the withdrawal's outcome is final, so cleanup may run without racing it. */
export function isCashOutSettlementFinal(state: CashOutSettlementState): boolean {
  return state === "WITHDRAW_CONFIRMED" || state === "WITHDRAW_FAILED";
}

/** Whether the withdrawal might still land, so retrying or closing its proof accounts would be unsafe. */
export function isCashOutOutcomePossiblyPending(state: CashOutSettlementState): boolean {
  return state === "WITHDRAW_SUBMITTED" || state === "OUTCOME_UNKNOWN" || state === "RECONCILIATION_REQUIRED";
}

/** No progress for this long means the client abandoned the plan (the transaction blockhashes have expired). */
export const CASH_OUT_ABANDONED_AFTER_MS = 15 * 60 * 1_000;
export const CASH_OUT_CLEANUP_MAX_ATTEMPTS = 8;
const CLEANUP_LEASE_MS = 5 * 60 * 1_000;

export function cashOutCleanupBackoffMs(attempts: number): number {
  return Math.min(60 * 60 * 1_000, 60_000 * 2 ** Math.max(0, Math.min(attempts, 10)));
}

export type GasTankCashOutOperation = typeof gasTankCashOutOperations.$inferSelect;

function asState<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function readCashOutSettlementState(row: { settlementState: string }): CashOutSettlementState {
  return asState(row.settlementState, CASH_OUT_SETTLEMENT_STATES, "RECONCILIATION_REQUIRED");
}

export function readCashOutCleanupState(row: { cleanupState: string }): CashOutCleanupState {
  return asState(row.cleanupState, CASH_OUT_CLEANUP_STATES, "MANUAL_REVIEW");
}

/** Creates the parent record before any sponsored proof account exists; repeating the call returns it. */
export async function beginGasTankCashOutOperation(
  db: Database,
  input: { workspaceId: string; ownerAddress: string; operationKey: string; now?: Date }
): Promise<{ operation: GasTankCashOutOperation; created: boolean }> {
  const now = input.now ?? new Date();
  const inserted = await db
    .insert(gasTankCashOutOperations)
    .values({
      workspaceId: input.workspaceId,
      ownerAddress: input.ownerAddress,
      operationKey: input.operationKey,
      createdAt: now,
      updatedAt: now
    })
    .onConflictDoNothing({
      target: [
        gasTankCashOutOperations.workspaceId,
        gasTankCashOutOperations.ownerAddress,
        gasTankCashOutOperations.operationKey
      ]
    })
    .returning();
  if (inserted[0]) return { operation: inserted[0], created: true };
  const existing = await getGasTankCashOutOperationByKey(db, input);
  if (!existing) throw new Error("Cash-out operation could not be stored.");
  return { operation: existing, created: false };
}

export async function getGasTankCashOutOperationByKey(
  db: Database,
  input: { workspaceId: string; ownerAddress: string; operationKey: string }
) {
  const rows = await db
    .select()
    .from(gasTankCashOutOperations)
    .where(and(
      eq(gasTankCashOutOperations.workspaceId, input.workspaceId),
      eq(gasTankCashOutOperations.ownerAddress, input.ownerAddress),
      eq(gasTankCashOutOperations.operationKey, input.operationKey)
    ))
    .limit(1);
  return rows[0] ?? null;
}

export async function getGasTankCashOutOperation(
  db: Database,
  workspaceId: string,
  id: string
) {
  const rows = await db
    .select()
    .from(gasTankCashOutOperations)
    .where(and(
      eq(gasTankCashOutOperations.workspaceId, workspaceId),
      eq(gasTankCashOutOperations.id, id)
    ))
    .limit(1);
  return rows[0] ?? null;
}

export type TransitionCashOutSettlementResult =
  | { status: "transitioned" | "unchanged"; operation: GasTankCashOutOperation }
  | { status: "invalid_transition"; operation: GasTankCashOutOperation }
  | { status: "not_found" };

/**
 * Moves the settlement state along its allowed edges. A final outcome also makes cleanup due:
 * cleanup becomes PENDING when proof accounts are still open and NOT_REQUIRED otherwise, and it
 * never touches an operation whose withdrawal might still land.
 */
export async function transitionGasTankCashOutSettlement(
  db: Database,
  input: {
    workspaceId: string;
    operationId: string;
    to: CashOutSettlementState;
    withdrawSignature?: string | null;
    withdrawBlockhash?: string | null;
    now?: Date;
  }
): Promise<TransitionCashOutSettlementResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(gasTankCashOutOperations)
      .where(and(
        eq(gasTankCashOutOperations.id, input.operationId),
        eq(gasTankCashOutOperations.workspaceId, input.workspaceId)
      ))
      .for("update")
      .limit(1);
    const current = rows[0];
    if (!current) return { status: "not_found" as const };
    const from = readCashOutSettlementState(current);
    if (!canTransitionCashOutSettlement(from, input.to)) {
      return { status: "invalid_transition" as const, operation: current };
    }
    if (from === input.to && !input.withdrawSignature && !input.withdrawBlockhash) {
      return { status: "unchanged" as const, operation: current };
    }
    if (
      current.withdrawSignature &&
      input.withdrawSignature &&
      current.withdrawSignature !== input.withdrawSignature
    ) {
      // One cash-out has exactly one withdrawal signature; another one is never accepted.
      return { status: "invalid_transition" as const, operation: current };
    }
    const unclosed = await tx
      .select({ id: gasTankProofAccounts.id })
      .from(gasTankProofAccounts)
      .where(and(
        eq(gasTankProofAccounts.parentOperationId, current.id),
        inArray(gasTankProofAccounts.state, ["creating", "open", "unknown"])
      ))
      .limit(1);
    const final = isCashOutSettlementFinal(input.to);
    const cleanupState = readCashOutCleanupState(current);
    let nextCleanup: CashOutCleanupState = cleanupState;
    let nextCleanupAt: Date | null = current.nextCleanupAt;
    if (final) {
      if (unclosed[0]) {
        if (cleanupState === "NOT_REQUIRED" || cleanupState === "CLEANED") {
          nextCleanup = "PENDING";
        }
        nextCleanupAt = now;
      } else if (cleanupState === "PENDING") {
        // Every proof account was already closed (for example by the withdrawal transaction itself).
        nextCleanup = "CLEANED";
        nextCleanupAt = null;
      }
    }
    const updated = await tx
      .update(gasTankCashOutOperations)
      .set({
        settlementState: input.to,
        cleanupState: nextCleanup,
        nextCleanupAt,
        ...(input.withdrawSignature ? { withdrawSignature: input.withdrawSignature } : {}),
        ...(input.withdrawBlockhash ? { withdrawBlockhash: input.withdrawBlockhash } : {}),
        ...(final ? { settledAt: current.settledAt ?? now } : {}),
        updatedAt: now
      })
      .where(eq(gasTankCashOutOperations.id, current.id))
      .returning();
    return {
      status: from === input.to ? ("unchanged" as const) : ("transitioned" as const),
      operation: updated[0] ?? current
    };
  });
}

/**
 * Flags cleanup as pending whenever a transaction that creates proof accounts is recorded, and
 * counts that as progress. Cleanup is not due before the abandonment window passes after the
 * latest step (or the outcome becomes final), so a live client is never raced. An operation a
 * worker already owns (cleaning, retrying, in manual review) is left alone.
 */
export async function markGasTankCashOutCleanupPending(
  db: Database,
  input: { workspaceId: string; operationId: string; now?: Date }
): Promise<void> {
  const now = input.now ?? new Date();
  await db
    .update(gasTankCashOutOperations)
    .set({
      cleanupState: "PENDING",
      nextCleanupAt: new Date(now.getTime() + CASH_OUT_ABANDONED_AFTER_MS),
      updatedAt: now
    })
    .where(and(
      eq(gasTankCashOutOperations.id, input.operationId),
      eq(gasTankCashOutOperations.workspaceId, input.workspaceId),
      inArray(gasTankCashOutOperations.cleanupState, ["NOT_REQUIRED", "CLEANED", "PENDING"]),
      // A final operation is already due; a new step never pushes its cleanup back.
      sql`${gasTankCashOutOperations.settlementState} not in ('WITHDRAW_CONFIRMED', 'WITHDRAW_FAILED')`
    ));
}

/**
 * Closes the cleanup record once the withdrawal is final and no proof account is left open or
 * unresolved (for example because the withdrawal transaction itself closed them). A worker that
 * owns the operation, or an operation in manual review, is never changed here.
 */
export async function completeGasTankCashOutCleanupIfResolved(
  db: Database,
  input: { workspaceId: string; operationId: string; now?: Date }
): Promise<boolean> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(gasTankCashOutOperations)
      .where(and(
        eq(gasTankCashOutOperations.id, input.operationId),
        eq(gasTankCashOutOperations.workspaceId, input.workspaceId)
      ))
      .for("update")
      .limit(1);
    const current = rows[0];
    if (!current) return false;
    if (!isCashOutSettlementFinal(readCashOutSettlementState(current))) return false;
    const cleanupState = readCashOutCleanupState(current);
    if (cleanupState !== "PENDING" && cleanupState !== "RETRYABLE_ERROR") return false;
    const unclosed = await tx
      .select({ id: gasTankProofAccounts.id })
      .from(gasTankProofAccounts)
      .where(and(
        eq(gasTankProofAccounts.parentOperationId, current.id),
        inArray(gasTankProofAccounts.state, ["creating", "open", "unknown"])
      ))
      .limit(1);
    if (unclosed[0]) return false;
    await tx
      .update(gasTankCashOutOperations)
      .set({ cleanupState: "CLEANED", nextCleanupAt: null, lastCleanupError: null, updatedAt: now })
      .where(eq(gasTankCashOutOperations.id, current.id));
    return true;
  });
}

/**
 * Leases cleanup work to one worker. `FOR UPDATE SKIP LOCKED` keeps duplicate deliveries off
 * the same operation, and an expired lease (a crashed worker) makes the work claimable again.
 */
export async function claimGasTankCashOutCleanupWork(
  db: Database,
  input: { now?: Date; limit?: number }
): Promise<GasTankCashOutOperation[]> {
  const now = input.now ?? new Date();
  const limit = Math.max(1, Math.min(input.limit ?? 10, 50));
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: gasTankCashOutOperations.id })
      .from(gasTankCashOutOperations)
      .where(and(
        inArray(gasTankCashOutOperations.cleanupState, ["PENDING", "RETRYABLE_ERROR", "CLEANING"]),
        lte(gasTankCashOutOperations.nextCleanupAt, now)
      ))
      .orderBy(asc(gasTankCashOutOperations.nextCleanupAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(gasTankCashOutOperations)
      .set({
        cleanupState: "CLEANING",
        nextCleanupAt: new Date(now.getTime() + CLEANUP_LEASE_MS),
        updatedAt: now
      })
      .where(inArray(gasTankCashOutOperations.id, due.map((row) => row.id)))
      .returning();
  });
}

/** Records the result of one cleanup attempt, with bounded backoff and a terminal manual-review state. */
export async function finishGasTankCashOutCleanup(
  db: Database,
  input: {
    workspaceId: string;
    operationId: string;
    outcome: "cleaned" | "retry" | "manual_review";
    error?: string | null;
    /** Retry sooner than the backoff, for example after a blockhash expired. */
    retryAfterMs?: number;
    /**
     * False when the attempt only waited for something outside cleanup (a withdrawal that may still
     * land), so waiting never exhausts the bounded retries. Defaults to true.
     */
    countAttempt?: boolean;
    now?: Date;
  }
): Promise<GasTankCashOutOperation | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(gasTankCashOutOperations)
      .where(and(
        eq(gasTankCashOutOperations.id, input.operationId),
        eq(gasTankCashOutOperations.workspaceId, input.workspaceId)
      ))
      .for("update")
      .limit(1);
    const current = rows[0];
    if (!current) return null;
    const attempts = current.cleanupAttempts +
      (input.outcome === "cleaned" || input.countAttempt === false ? 0 : 1);
    const exhausted = attempts >= CASH_OUT_CLEANUP_MAX_ATTEMPTS;
    const state: CashOutCleanupState =
      input.outcome === "cleaned"
        ? "CLEANED"
        : input.outcome === "manual_review" || exhausted
          ? "MANUAL_REVIEW"
          : "RETRYABLE_ERROR";
    const updated = await tx
      .update(gasTankCashOutOperations)
      .set({
        cleanupState: state,
        cleanupAttempts: attempts,
        nextCleanupAt: state === "RETRYABLE_ERROR"
          ? new Date(now.getTime() + (input.retryAfterMs ?? cashOutCleanupBackoffMs(attempts)))
          : null,
        lastCleanupError: state === "CLEANED" ? null : (input.error ?? current.lastCleanupError)?.slice(0, 200) ?? null,
        updatedAt: now
      })
      .where(eq(gasTankCashOutOperations.id, current.id))
      .returning();
    return updated[0] ?? null;
  });
}

/**
 * Operations whose outcome is not final and that have not progressed for a while. A plan that
 * never reached its withdrawal is stale after the abandonment window; a withdrawal that is
 * waiting on the chain is looked at again much sooner. The reconciler resolves each one from
 * finalized chain evidence before anything else happens to it.
 */
export async function listStaleGasTankCashOutOperations(
  db: Database,
  input: {
    now?: Date;
    staleAfterMs?: number;
    pendingWithdrawStaleAfterMs?: number;
    limit?: number;
  }
): Promise<GasTankCashOutOperation[]> {
  const now = input.now ?? new Date();
  const planCutoff = new Date(now.getTime() - (input.staleAfterMs ?? CASH_OUT_ABANDONED_AFTER_MS));
  const withdrawCutoff = new Date(
    now.getTime() - (input.pendingWithdrawStaleAfterMs ?? input.staleAfterMs ?? CASH_OUT_ABANDONED_AFTER_MS)
  );
  return db
    .select()
    .from(gasTankCashOutOperations)
    .where(or(
      and(
        inArray(gasTankCashOutOperations.settlementState, ["PREPARED", "PROOF_CONTEXTS_CREATED"]),
        lte(gasTankCashOutOperations.updatedAt, planCutoff)
      ),
      and(
        inArray(gasTankCashOutOperations.settlementState, [
          "WITHDRAW_SUBMITTED",
          "OUTCOME_UNKNOWN",
          "RECONCILIATION_REQUIRED"
        ]),
        lte(gasTankCashOutOperations.updatedAt, withdrawCutoff)
      )
    ))
    .orderBy(asc(gasTankCashOutOperations.updatedAt))
    .limit(Math.max(1, Math.min(input.limit ?? 25, 100)));
}

/** Administrator-visible unresolved operations: a record of what is pending, never any key material. */
export async function listUnresolvedGasTankCashOutOperations(
  db: Database,
  workspaceId: string
) {
  return db
    .select({
      id: gasTankCashOutOperations.id,
      settlementState: gasTankCashOutOperations.settlementState,
      cleanupState: gasTankCashOutOperations.cleanupState,
      cleanupAttempts: gasTankCashOutOperations.cleanupAttempts,
      createdAt: gasTankCashOutOperations.createdAt,
      updatedAt: gasTankCashOutOperations.updatedAt
    })
    .from(gasTankCashOutOperations)
    .where(and(
      eq(gasTankCashOutOperations.workspaceId, workspaceId),
      or(
        inArray(gasTankCashOutOperations.cleanupState, ["PENDING", "CLEANING", "RETRYABLE_ERROR", "MANUAL_REVIEW"]),
        sql`${gasTankCashOutOperations.settlementState} not in ('WITHDRAW_CONFIRMED', 'WITHDRAW_FAILED')`
      )
    ))
    .orderBy(asc(gasTankCashOutOperations.createdAt))
    .limit(50);
}

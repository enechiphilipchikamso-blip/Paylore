import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "./client";
import {
  gasTankArchiveBudgetEntries,
  gasTankArchiveBudgets,
  workspaceLedgerEntries
} from "./schema";

/**
 * Durable Archive sponsor-budget ledger.
 *
 * The cap is persisted once per (workspace, paid-through boundary) and never updated.
 * Spending is tracked only here: every sponsored Archive transaction first reserves its
 * maximum network fee plus expressly allowed rent against the remaining budget, binds the
 * reservation to its transaction signature, and is later settled with the finalized
 * actual cost or released with evidence that nothing was spent. The on-chain balance is
 * never consulted for "remaining", so inbound transfers cannot raise the budget.
 */

const LAMPORTS_PATTERN = /^(0|[1-9][0-9]*)$/;
const U64_MAX = (1n << 64n) - 1n;

export type ArchiveSponsorBudgetEntryStatus = "reserved" | "settled" | "released";

export function parseLamports(value: string): bigint {
  if (!LAMPORTS_PATTERN.test(value)) {
    throw new Error("Invalid lamport amount.");
  }
  const parsed = BigInt(value);
  if (parsed > U64_MAX) throw new Error("Invalid lamport amount.");
  return parsed;
}

export type ArchiveSponsorBudgetSummary = {
  capLamports: bigint;
  reservedLamports: bigint;
  settledLamports: bigint;
  remainingLamports: bigint;
};

/** Remaining never goes below zero; reserved and settled amounts both consume the cap. */
export function summarizeArchiveSponsorBudget(
  capLamports: bigint,
  entries: ReadonlyArray<{
    status: string;
    reservedLamports: string;
    settledLamports: string | null;
  }>
): ArchiveSponsorBudgetSummary {
  let reserved = 0n;
  let settled = 0n;
  for (const entry of entries) {
    if (entry.status === "reserved") {
      reserved += parseLamports(entry.reservedLamports);
    } else if (entry.status === "settled") {
      settled += parseLamports(entry.settledLamports ?? entry.reservedLamports);
    }
  }
  const used = reserved + settled;
  return {
    capLamports,
    reservedLamports: reserved,
    settledLamports: settled,
    remainingLamports: used >= capLamports ? 0n : capLamports - used
  };
}

export async function getArchiveSponsorBudget(
  db: Database,
  workspaceId: string,
  paidThroughBoundary: Date
) {
  const rows = await db
    .select()
    .from(gasTankArchiveBudgets)
    .where(and(
      eq(gasTankArchiveBudgets.workspaceId, workspaceId),
      eq(gasTankArchiveBudgets.paidThroughBoundary, paidThroughBoundary)
    ))
    .limit(1);
  return rows[0] ?? null;
}

/** Persists the immutable budget once; a concurrent or repeated freeze returns the existing row unchanged. */
export async function freezeArchiveSponsorBudget(
  db: Database,
  input: {
    workspaceId: string;
    paidThroughBoundary: Date;
    capLamports: bigint;
    snapshot: Record<string, unknown>;
    now?: Date;
  }
) {
  if (input.capLamports < 0n || input.capLamports > U64_MAX) {
    throw new Error("Invalid Archive sponsor budget cap.");
  }
  const inserted = await db
    .insert(gasTankArchiveBudgets)
    .values({
      workspaceId: input.workspaceId,
      paidThroughBoundary: input.paidThroughBoundary,
      archiveSponsorBudgetCapLamports: input.capLamports.toString(),
      snapshot: input.snapshot,
      frozenAt: input.now ?? new Date()
    })
    .onConflictDoNothing({
      target: [
        gasTankArchiveBudgets.workspaceId,
        gasTankArchiveBudgets.paidThroughBoundary
      ]
    })
    .returning();
  if (inserted[0]) return { budget: inserted[0], created: true as const };
  const existing = await getArchiveSponsorBudget(
    db,
    input.workspaceId,
    input.paidThroughBoundary
  );
  if (!existing) throw new Error("Archive sponsor budget could not be persisted.");
  return { budget: existing, created: false as const };
}

export async function getArchiveSponsorBudgetSummary(
  db: Database,
  budget: { id: string; archiveSponsorBudgetCapLamports: string }
): Promise<ArchiveSponsorBudgetSummary> {
  const rows = await db
    .select({
      status: gasTankArchiveBudgetEntries.status,
      reservedLamports: gasTankArchiveBudgetEntries.reservedLamports,
      settledLamports: gasTankArchiveBudgetEntries.settledLamports
    })
    .from(gasTankArchiveBudgetEntries)
    .where(and(
      eq(gasTankArchiveBudgetEntries.budgetId, budget.id),
      inArray(gasTankArchiveBudgetEntries.status, ["reserved", "settled"])
    ));
  return summarizeArchiveSponsorBudget(
    parseLamports(budget.archiveSponsorBudgetCapLamports),
    rows
  );
}

export type ArchiveSponsorReservationResult =
  | {
      status: "reserved" | "existing";
      entry: typeof gasTankArchiveBudgetEntries.$inferSelect;
      remainingLamports: bigint;
    }
  | { status: "budget_exhausted"; remainingLamports: bigint }
  | { status: "budget_missing" };

/**
 * Atomically reserves max fee + allowed rent. The budget row is locked first so two
 * concurrent requests can never both consume the same remaining lamports, and the
 * idempotency key makes a repeated request return the original reservation untouched.
 */
export async function reserveArchiveSponsorBudget(
  db: Database,
  input: {
    workspaceId: string;
    budgetId: string;
    idempotencyKey: string;
    operationType: string;
    reserveLamports: bigint;
    recentBlockhash?: string | null;
    now?: Date;
  }
): Promise<ArchiveSponsorReservationResult> {
  if (input.reserveLamports <= 0n || input.reserveLamports > U64_MAX) {
    throw new Error("Invalid Archive sponsor reservation.");
  }
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const budgets = await tx
      .select({
        id: gasTankArchiveBudgets.id,
        capLamports: gasTankArchiveBudgets.archiveSponsorBudgetCapLamports
      })
      .from(gasTankArchiveBudgets)
      .where(and(
        eq(gasTankArchiveBudgets.id, input.budgetId),
        eq(gasTankArchiveBudgets.workspaceId, input.workspaceId)
      ))
      .for("update")
      .limit(1);
    const budget = budgets[0];
    if (!budget) return { status: "budget_missing" as const };

    const rows = await tx
      .select()
      .from(gasTankArchiveBudgetEntries)
      .where(and(
        eq(gasTankArchiveBudgetEntries.budgetId, budget.id),
        inArray(gasTankArchiveBudgetEntries.status, ["reserved", "settled", "released"])
      ));
    const summary = summarizeArchiveSponsorBudget(
      parseLamports(budget.capLamports),
      rows
    );
    const existing = rows.find((row) => row.idempotencyKey === input.idempotencyKey);
    if (existing) {
      return {
        status: "existing" as const,
        entry: existing,
        remainingLamports: summary.remainingLamports
      };
    }
    if (summary.remainingLamports < input.reserveLamports) {
      return {
        status: "budget_exhausted" as const,
        remainingLamports: summary.remainingLamports
      };
    }
    const inserted = await tx
      .insert(gasTankArchiveBudgetEntries)
      .values({
        budgetId: budget.id,
        workspaceId: input.workspaceId,
        idempotencyKey: input.idempotencyKey,
        operationType: input.operationType,
        status: "reserved",
        reservedLamports: input.reserveLamports.toString(),
        recentBlockhash: input.recentBlockhash ?? null,
        createdAt: now,
        updatedAt: now
      })
      .returning();
    if (!inserted[0]) throw new Error("Archive sponsor reservation was not stored.");
    return {
      status: "reserved" as const,
      entry: inserted[0],
      remainingLamports: summary.remainingLamports - input.reserveLamports
    };
  });
}

/** Binds the Gas Tank-signed transaction signature before anything is sent; repeating the same bind is a no-op. */
export async function bindArchiveSponsorReservation(
  db: Database,
  input: {
    workspaceId: string;
    entryId: string;
    transactionSignature: string;
    recentBlockhash?: string | null;
    now?: Date;
  }
): Promise<boolean> {
  const rows = await db
    .update(gasTankArchiveBudgetEntries)
    .set({
      transactionSignature: input.transactionSignature,
      ...(input.recentBlockhash ? { recentBlockhash: input.recentBlockhash } : {}),
      updatedAt: input.now ?? new Date()
    })
    .where(and(
      eq(gasTankArchiveBudgetEntries.id, input.entryId),
      eq(gasTankArchiveBudgetEntries.workspaceId, input.workspaceId),
      eq(gasTankArchiveBudgetEntries.status, "reserved"),
      sql`(${gasTankArchiveBudgetEntries.transactionSignature} is null or ${gasTankArchiveBudgetEntries.transactionSignature} = ${input.transactionSignature})`
    ))
    .returning({ id: gasTankArchiveBudgetEntries.id });
  return rows.length === 1;
}

/**
 * Settles with the finalized actual cost. A transaction that failed on chain but paid its
 * fee still consumes budget. Settling twice is a no-op; a wrongly released reservation can
 * be corrected only when finalized evidence names the same bound signature.
 */
export async function settleArchiveSponsorReservation(
  db: Database,
  input: {
    workspaceId: string;
    entryId: string;
    actualLamports: bigint;
    transactionSignature: string;
    now?: Date;
  }
): Promise<"settled" | "already_settled" | "not_found"> {
  if (input.actualLamports < 0n || input.actualLamports > U64_MAX) {
    throw new Error("Invalid Archive sponsor settlement.");
  }
  const now = input.now ?? new Date();
  const updated = await db
    .update(gasTankArchiveBudgetEntries)
    .set({
      status: "settled",
      settledLamports: input.actualLamports.toString(),
      transactionSignature: input.transactionSignature,
      releaseReason: null,
      resolvedAt: now,
      updatedAt: now
    })
    .where(and(
      eq(gasTankArchiveBudgetEntries.id, input.entryId),
      eq(gasTankArchiveBudgetEntries.workspaceId, input.workspaceId),
      inArray(gasTankArchiveBudgetEntries.status, ["reserved", "released"]),
      sql`(${gasTankArchiveBudgetEntries.transactionSignature} is null or ${gasTankArchiveBudgetEntries.transactionSignature} = ${input.transactionSignature})`
    ))
    .returning({ id: gasTankArchiveBudgetEntries.id });
  if (updated[0]) return "settled";
  const rows = await db
    .select({ status: gasTankArchiveBudgetEntries.status })
    .from(gasTankArchiveBudgetEntries)
    .where(and(
      eq(gasTankArchiveBudgetEntries.id, input.entryId),
      eq(gasTankArchiveBudgetEntries.workspaceId, input.workspaceId)
    ))
    .limit(1);
  return rows[0]?.status === "settled" ? "already_settled" : "not_found";
}

/** Releases only with evidence that nothing was spent: an expired blockhash plus an absent transaction. */
export async function releaseArchiveSponsorReservation(
  db: Database,
  input: {
    workspaceId: string;
    entryId: string;
    reason: "blockhash_expired_transaction_absent" | "never_signed_blockhash_expired";
    now?: Date;
  }
): Promise<boolean> {
  const now = input.now ?? new Date();
  const rows = await db
    .update(gasTankArchiveBudgetEntries)
    .set({
      status: "released",
      releaseReason: input.reason,
      resolvedAt: now,
      updatedAt: now
    })
    .where(and(
      eq(gasTankArchiveBudgetEntries.id, input.entryId),
      eq(gasTankArchiveBudgetEntries.workspaceId, input.workspaceId),
      eq(gasTankArchiveBudgetEntries.status, "reserved")
    ))
    .returning({ id: gasTankArchiveBudgetEntries.id });
  return rows.length === 1;
}

export async function listUnresolvedArchiveSponsorReservations(
  db: Database,
  input: { workspaceId: string; budgetId: string; limit?: number }
) {
  return db
    .select()
    .from(gasTankArchiveBudgetEntries)
    .where(and(
      eq(gasTankArchiveBudgetEntries.budgetId, input.budgetId),
      eq(gasTankArchiveBudgetEntries.workspaceId, input.workspaceId),
      eq(gasTankArchiveBudgetEntries.status, "reserved")
    ))
    .limit(input.limit ?? 200);
}

/**
 * Finalized inbound SOL recorded for the Gas Tank at or after a boundary. The freeze subtracts
 * it so transfers that landed between the boundary and the snapshot can never enlarge the cap.
 */
export async function sumRecordedGasTankInboundLamportsSince(
  db: Database,
  workspaceId: string,
  since: Date
): Promise<bigint> {
  const rows = await db
    .select({
      amountBaseUnits: workspaceLedgerEntries.amountBaseUnits,
      createdAt: workspaceLedgerEntries.createdAt
    })
    .from(workspaceLedgerEntries)
    .where(and(
      eq(workspaceLedgerEntries.workspaceId, workspaceId),
      eq(workspaceLedgerEntries.category, "gas_operations"),
      inArray(workspaceLedgerEntries.entryType, [
        "gas_tank_funding",
        "gas_tank_unsolicited_inbound"
      ]),
      eq(workspaceLedgerEntries.status, "finalized"),
      sql`${workspaceLedgerEntries.createdAt} >= ${since}`
    ));
  let total = 0n;
  for (const row of rows) {
    if (row.amountBaseUnits && LAMPORTS_PATTERN.test(row.amountBaseUnits)) {
      total += BigInt(row.amountBaseUnits);
    }
  }
  return total;
}

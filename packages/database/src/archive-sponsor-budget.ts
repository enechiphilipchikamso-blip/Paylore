import { and, eq, gt, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "./client";
import {
  gasTankArchiveBudgetCredits,
  gasTankArchiveBudgetEntries,
  gasTankArchiveBudgets,
  gasTankProofAccounts,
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
 *
 * The cap is reconstructed as of the paid-through cutoff (never from the balance at the time of
 * the first Archive request). Temporary proof-account rent that was still locked at the cutoff is
 * part of the cap but unavailable until a verified refund credit releases it, once, and credits
 * can never lift remaining capacity above the cap.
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
  lockedRentLamports: bigint;
  creditedLamports: bigint;
  remainingLamports: bigint;
};

/**
 * remaining = cap - locked rent - reserved - settled + verified refund credits, clamped to
 * [0, cap]. Reserved and settled amounts both consume the cap; credits only give back rent
 * that was verifiably returned and can never push remaining above the immutable cap.
 */
export function summarizeArchiveSponsorBudget(
  capLamports: bigint,
  entries: ReadonlyArray<{
    status: string;
    reservedLamports: string;
    settledLamports: string | null;
  }>,
  adjustments: { lockedRentLamports?: bigint; creditedLamports?: bigint } = {}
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
  const locked = (adjustments.lockedRentLamports ?? 0n) > capLamports
    ? capLamports
    : adjustments.lockedRentLamports ?? 0n;
  const credited = adjustments.creditedLamports ?? 0n;
  const gross = capLamports - locked - (reserved + settled) + credited;
  return {
    capLamports,
    reservedLamports: reserved,
    settledLamports: settled,
    lockedRentLamports: locked,
    creditedLamports: credited,
    remainingLamports: gross <= 0n ? 0n : gross > capLamports ? capLamports : gross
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
    lockedRentAtCutoffLamports?: bigint;
    snapshot: Record<string, unknown>;
    now?: Date;
  }
) {
  const lockedRent = input.lockedRentAtCutoffLamports ?? 0n;
  if (input.capLamports < 0n || input.capLamports > U64_MAX) {
    throw new Error("Invalid Archive sponsor budget cap.");
  }
  if (lockedRent < 0n || lockedRent > input.capLamports) {
    throw new Error("Invalid Archive sponsor budget locked rent.");
  }
  const inserted = await db
    .insert(gasTankArchiveBudgets)
    .values({
      workspaceId: input.workspaceId,
      paidThroughBoundary: input.paidThroughBoundary,
      archiveSponsorBudgetCapLamports: input.capLamports.toString(),
      lockedRentAtCutoffLamports: lockedRent.toString(),
      reconstructionVersion: 2,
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
  budget: {
    id: string;
    archiveSponsorBudgetCapLamports: string;
    lockedRentAtCutoffLamports?: string;
  }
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
  const credits = await sumArchiveBudgetCredits(db, budget.id);
  return summarizeArchiveSponsorBudget(
    parseLamports(budget.archiveSponsorBudgetCapLamports),
    rows,
    {
      lockedRentLamports: parseLamports(budget.lockedRentAtCutoffLamports ?? "0"),
      creditedLamports: credits
    }
  );
}

async function sumArchiveBudgetCredits(
  db: Pick<Database, "select">,
  budgetId: string
): Promise<bigint> {
  const rows = await db
    .select({ creditLamports: gasTankArchiveBudgetCredits.creditLamports })
    .from(gasTankArchiveBudgetCredits)
    .where(eq(gasTankArchiveBudgetCredits.budgetId, budgetId));
  let total = 0n;
  for (const row of rows) total += parseLamports(row.creditLamports);
  return total;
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
        capLamports: gasTankArchiveBudgets.archiveSponsorBudgetCapLamports,
        lockedRentLamports: gasTankArchiveBudgets.lockedRentAtCutoffLamports,
        reconstructionVersion: gasTankArchiveBudgets.reconstructionVersion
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
    // A legacy budget is never spent from until it has been reconstructed as of the cutoff.
    if (budget.reconstructionVersion < 2) return { status: "budget_missing" as const };

    const rows = await tx
      .select()
      .from(gasTankArchiveBudgetEntries)
      .where(and(
        eq(gasTankArchiveBudgetEntries.budgetId, budget.id),
        inArray(gasTankArchiveBudgetEntries.status, ["reserved", "settled", "released"])
      ));
    const summary = summarizeArchiveSponsorBudget(
      parseLamports(budget.capLamports),
      rows,
      {
        lockedRentLamports: parseLamports(budget.lockedRentLamports),
        creditedLamports: await sumArchiveBudgetCredits(tx, budget.id)
      }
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
 * Finalized inbound SOL recorded in the ledger for the Gas Tank at or after a boundary. The cutoff
 * reconstruction no longer depends on it (it rebuilds the balance as of the boundary from finalized
 * history instead of subtracting later inflows from the current balance); it remains as a ledger
 * audit helper.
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
      gte(workspaceLedgerEntries.createdAt, since)
    ));
  let total = 0n;
  for (const row of rows) {
    if (row.amountBaseUnits && LAMPORTS_PATTERN.test(row.amountBaseUnits)) {
      total += BigInt(row.amountBaseUnits);
    }
  }
  return total;
}

/** Signatures already bound to this budget's reservations; the cutoff accounting must not count them twice. */
export async function listArchiveBudgetEntrySignatures(
  db: Database,
  budgetId: string
): Promise<string[]> {
  const rows = await db
    .select({ signature: gasTankArchiveBudgetEntries.transactionSignature })
    .from(gasTankArchiveBudgetEntries)
    .where(eq(gasTankArchiveBudgetEntries.budgetId, budgetId));
  return rows.flatMap((row) => (row.signature ? [row.signature] : []));
}

/**
 * One-time, reduce-only correction of a legacy budget that was frozen from the balance at the
 * time of the first Archive request. The ledger entries stay; the cap can only go down.
 */
export async function supersedeLegacyArchiveSponsorBudget(
  db: Database,
  input: {
    workspaceId: string;
    budgetId: string;
    capLamports: bigint;
    lockedRentAtCutoffLamports: bigint;
    snapshot: Record<string, unknown>;
  }
) {
  if (input.capLamports < 0n || input.capLamports > U64_MAX || input.lockedRentAtCutoffLamports < 0n) {
    throw new Error("Invalid Archive sponsor budget cap.");
  }
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(gasTankArchiveBudgets)
      .where(and(
        eq(gasTankArchiveBudgets.id, input.budgetId),
        eq(gasTankArchiveBudgets.workspaceId, input.workspaceId)
      ))
      .for("update")
      .limit(1);
    const current = rows[0];
    if (!current) return null;
    if (current.reconstructionVersion >= 2) return current;
    const previousCap = parseLamports(current.archiveSponsorBudgetCapLamports);
    const nextCap = input.capLamports < previousCap ? input.capLamports : previousCap;
    const nextLocked = input.lockedRentAtCutoffLamports < nextCap
      ? input.lockedRentAtCutoffLamports
      : nextCap;
    const updated = await tx
      .update(gasTankArchiveBudgets)
      .set({
        archiveSponsorBudgetCapLamports: nextCap.toString(),
        lockedRentAtCutoffLamports: nextLocked.toString(),
        reconstructionVersion: 2,
        snapshot: {
          ...input.snapshot,
          supersededLegacyCapLamports: previousCap.toString()
        }
      })
      .where(eq(gasTankArchiveBudgets.id, current.id))
      .returning();
    return updated[0] ?? null;
  });
}

export type ProofRentCreditResult =
  | { status: "credited"; creditLamports: bigint }
  | { status: "duplicate" }
  | { status: "not_eligible" }
  | { status: "budget_missing" };

/**
 * Block times are validator estimates, so a transaction within this margin of the paid-through
 * cutoff could sit on either side of it. Such accounts are never counted and never credited.
 */
export const PROOF_RENT_CUTOFF_MARGIN_MS = 90_000;

export type ProofRentCreditBasis = "locked_at_cutoff" | "funded_after_cutoff";

function readLockedProofAccounts(snapshot: unknown): Set<string> {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) return new Set();
  const value = (snapshot as Record<string, unknown>).lockedProofAccounts;
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

/**
 * Whether a verified refund returns capital this budget gave up, and why:
 *  - `locked_at_cutoff`: the account was created definitely before the cutoff and the cap counted
 *    it as locked rent, so the refund releases exactly that.
 *  - `funded_after_cutoff`: the account was created definitely after the cutoff by a transaction
 *    this budget paid for, so the refund gives back rent that was already spent from the budget.
 * Anything else, including accounts the cap never counted, is not a credit: it would be a top-up.
 */
export function classifyProofRentCredit(input: {
  boundary: Date;
  creationBlockTime: Date | null;
  closeBlockTime: Date | null;
  lockedAccounts: ReadonlySet<string>;
  address: string;
}): ProofRentCreditBasis | null {
  if (!input.creationBlockTime || !input.closeBlockTime) return null;
  const before = input.boundary.getTime() - PROOF_RENT_CUTOFF_MARGIN_MS;
  const after = input.boundary.getTime() + PROOF_RENT_CUTOFF_MARGIN_MS;
  // A refund that may have landed before the cutoff is already part of the balance the cap was built from.
  if (input.closeBlockTime.getTime() <= after) return null;
  if (input.creationBlockTime.getTime() < before) {
    return input.lockedAccounts.has(input.address) ? "locked_at_cutoff" : null;
  }
  if (input.creationBlockTime.getTime() > after) return "funded_after_cutoff";
  return null;
}

/**
 * Credits the verified refund of one Gas-Tank-funded temporary account to the Archive budget,
 * exactly once per (budget, account). The budget row is locked first so a concurrent
 * reservation sees a consistent remaining amount, and the credit can never exceed what the
 * account was funded with.
 */
export async function creditArchiveSponsorBudgetForProofAccount(
  db: Database,
  input: {
    workspaceId: string;
    budgetId: string;
    proofAccountId: string;
  }
): Promise<ProofRentCreditResult> {
  return db.transaction(async (tx) => {
    const budgets = await tx
      .select({
        id: gasTankArchiveBudgets.id,
        paidThroughBoundary: gasTankArchiveBudgets.paidThroughBoundary,
        snapshot: gasTankArchiveBudgets.snapshot,
        reconstructionVersion: gasTankArchiveBudgets.reconstructionVersion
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
    const accounts = await tx
      .select()
      .from(gasTankProofAccounts)
      .where(and(
        eq(gasTankProofAccounts.id, input.proofAccountId),
        eq(gasTankProofAccounts.workspaceId, input.workspaceId)
      ))
      .limit(1);
    const account = accounts[0];
    if (
      !account ||
      budget.reconstructionVersion < 2 ||
      account.state !== "closed" ||
      !account.closeSignature ||
      !account.returnedLamports
    ) {
      return { status: "not_eligible" as const };
    }
    const basis = classifyProofRentCredit({
      boundary: budget.paidThroughBoundary,
      creationBlockTime: account.creationBlockTime,
      closeBlockTime: account.closeBlockTime,
      lockedAccounts: readLockedProofAccounts(budget.snapshot),
      address: account.address
    });
    if (!basis) return { status: "not_eligible" as const };
    if (basis === "funded_after_cutoff") {
      // Only rent this budget actually paid for can come back to it.
      const paid = account.creationSignature
        ? await tx
            .select({ id: gasTankArchiveBudgetEntries.id })
            .from(gasTankArchiveBudgetEntries)
            .where(and(
              eq(gasTankArchiveBudgetEntries.budgetId, budget.id),
              eq(gasTankArchiveBudgetEntries.transactionSignature, account.creationSignature),
              eq(gasTankArchiveBudgetEntries.status, "settled")
            ))
            .limit(1)
        : [];
      if (!paid[0]) return { status: "not_eligible" as const };
    }
    const funded = parseLamports(account.fundedLamports);
    const returned = parseLamports(account.returnedLamports);
    const credit = returned < funded ? returned : funded;
    if (credit <= 0n) return { status: "not_eligible" as const };
    const inserted = await tx
      .insert(gasTankArchiveBudgetCredits)
      .values({
        budgetId: input.budgetId,
        workspaceId: input.workspaceId,
        proofAccountId: account.id,
        creditLamports: credit.toString(),
        closeSignature: account.closeSignature
      })
      .onConflictDoNothing({
        target: [
          gasTankArchiveBudgetCredits.budgetId,
          gasTankArchiveBudgetCredits.proofAccountId
        ]
      })
      .returning({ id: gasTankArchiveBudgetCredits.id });
    return inserted[0]
      ? { status: "credited" as const, creditLamports: credit }
      : { status: "duplicate" as const };
  });
}

/**
 * Verified-closed proof accounts whose refund this budget may take back and has not credited yet.
 * The same eligibility rules as the credit itself, so ineligible accounts are never listed again.
 */
export async function listProofAccountsAwaitingBudgetCredit(
  db: Database,
  input: { workspaceId: string; budgetId: string }
) {
  const budgets = await db
    .select({
      id: gasTankArchiveBudgets.id,
      paidThroughBoundary: gasTankArchiveBudgets.paidThroughBoundary,
      snapshot: gasTankArchiveBudgets.snapshot,
      reconstructionVersion: gasTankArchiveBudgets.reconstructionVersion
    })
    .from(gasTankArchiveBudgets)
    .where(and(
      eq(gasTankArchiveBudgets.id, input.budgetId),
      eq(gasTankArchiveBudgets.workspaceId, input.workspaceId)
    ))
    .limit(1);
  const budget = budgets[0];
  if (!budget || budget.reconstructionVersion < 2) return [];
  const before = new Date(budget.paidThroughBoundary.getTime() - PROOF_RENT_CUTOFF_MARGIN_MS);
  const after = new Date(budget.paidThroughBoundary.getTime() + PROOF_RENT_CUTOFF_MARGIN_MS);
  const locked = [...readLockedProofAccounts(budget.snapshot)];
  const lockedBeforeCutoff = locked.length > 0
    ? and(
        lt(gasTankProofAccounts.creationBlockTime, before),
        inArray(gasTankProofAccounts.address, locked)
      )
    : sql`false`;
  const rows = await db
    .select({ id: gasTankProofAccounts.id })
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      eq(gasTankProofAccounts.state, "closed"),
      gt(gasTankProofAccounts.closeBlockTime, after),
      isNotNull(gasTankProofAccounts.creationBlockTime),
      sql`not exists (
        select 1 from ${gasTankArchiveBudgetCredits}
        where ${gasTankArchiveBudgetCredits.budgetId} = ${input.budgetId}
          and ${gasTankArchiveBudgetCredits.proofAccountId} = ${gasTankProofAccounts.id}
      )`,
      or(
        lockedBeforeCutoff,
        and(
          gt(gasTankProofAccounts.creationBlockTime, after),
          sql`exists (
            select 1 from ${gasTankArchiveBudgetEntries}
            where ${gasTankArchiveBudgetEntries.budgetId} = ${input.budgetId}
              and ${gasTankArchiveBudgetEntries.transactionSignature} = ${gasTankProofAccounts.creationSignature}
              and ${gasTankArchiveBudgetEntries.status} = 'settled'
          )`
        )
      )
    ))
    .limit(200);
  return rows.map((row) => row.id);
}

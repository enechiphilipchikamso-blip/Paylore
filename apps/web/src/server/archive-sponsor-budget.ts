import "server-only";

import { createHash } from "node:crypto";
import { getBase58Decoder, getCompiledTransactionMessageDecoder } from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";
import {
  bindArchiveSponsorReservation,
  freezeArchiveSponsorBudget,
  getArchiveSponsorBudget,
  getArchiveSponsorBudgetSummary,
  getWorkspaceGasTank,
  listInFlightGasTankOperations,
  listUnresolvedArchiveSponsorReservations,
  releaseArchiveSponsorReservation,
  reserveArchiveSponsorBudget,
  settleArchiveSponsorReservation,
  sumRecordedGasTankInboundLamportsSince,
  updateGasTankOperationAttempt,
  type Database
} from "@paylore/database";
import { MAX_SPONSORED_FEE_LAMPORTS, SPONSORED_COST_MARGIN_LAMPORTS } from "./gas-tank-sponsorship-policy";
import { readSolanaRpc } from "./solana/rpc";
import { estimateGasTankRentExposureLamports } from "./sponsored-message-exposure";
import { readWorkspaceEntitlement } from "./workspace-entitlement";
import { PAID_ONLY_OPERATIONS, type PaidOnlyOperation, type SponsoredOperation } from "./workspace-operation-policy";

/** Operational reserve kept out of the Archive budget on top of the rent-exempt minimum. */
export const ARCHIVE_OPERATIONAL_RESERVE_LAMPORTS = SPONSORED_COST_MARGIN_LAMPORTS;

export type ArchiveSponsorBudgetErrorCode =
  | "archive_budget_unavailable"
  | "archive_budget_exhausted"
  | "archive_reservation_unavailable"
  | "archive_operation_not_sponsorable"
  | "sponsored_fee_unavailable";

export class ArchiveSponsorBudgetError extends Error {
  constructor(readonly code: ArchiveSponsorBudgetErrorCode) {
    super(code);
    this.name = "ArchiveSponsorBudgetError";
  }
}

type SignatureStatus = { confirmationStatus?: string | null; err?: unknown } | null;

async function readSignatureStatus(signature: string): Promise<SignatureStatus> {
  const statuses = await readSolanaRpc<{ value: SignatureStatus[] }>("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true }
  ]);
  return Array.isArray(statuses.value) ? statuses.value[0] ?? null : null;
}

type FinalizedTransactionCost = { found: false } | { found: true; failed: boolean; actualLamports: bigint };

/** Actual Gas Tank cost of a finalized transaction: its fee, or a larger balance decrease (fee plus rent). */
async function readFinalizedTransactionCost(
  signature: string,
  gasTankAddress: string
): Promise<FinalizedTransactionCost> {
  const transaction = await readSolanaRpc<{
    meta?: { fee?: number; err?: unknown; preBalances?: number[]; postBalances?: number[] } | null;
    transaction?: { message?: { accountKeys?: unknown[] } };
  } | null>("getTransaction", [
    signature,
    { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }
  ]);
  const meta = transaction?.meta;
  if (!transaction || !meta || !Number.isSafeInteger(meta.fee) || (meta.fee as number) < 0) {
    return { found: false };
  }
  const keys = transaction.transaction?.message?.accountKeys ?? [];
  const index = keys.findIndex((key) => key === gasTankAddress);
  const fee = BigInt(meta.fee as number);
  let delta = 0n;
  if (index >= 0 && Array.isArray(meta.preBalances) && Array.isArray(meta.postBalances)) {
    const before = meta.preBalances[index];
    const after = meta.postBalances[index];
    if (Number.isSafeInteger(before) && Number.isSafeInteger(after) && (before as number) > (after as number)) {
      delta = BigInt(before as number) - BigInt(after as number);
    }
  }
  const actual = index === 0 ? (delta > fee ? delta : fee) : delta;
  return { found: true, failed: meta.err !== null && meta.err !== undefined, actualLamports: actual };
}

async function isBlockhashExpired(blockhash: string): Promise<boolean> {
  const validity = await readSolanaRpc<{ value: boolean }>("isBlockhashValid", [
    blockhash,
    { commitment: "confirmed" }
  ]);
  return validity.value === false;
}

type ReservationResolution =
  | { kind: "settled"; actualLamports: bigint; signature: string }
  | { kind: "released"; reason: "blockhash_expired_transaction_absent" | "never_signed_blockhash_expired" }
  | { kind: "unresolved" };

/**
 * Settles with the finalized actual cost (a failed transaction that paid its fee still counts),
 * releases only when the blockhash has expired and the transaction is absent from finalized
 * history, and otherwise leaves the maximum reserved. RPC failures also leave it reserved.
 */
export async function resolveArchiveReservation(
  entry: { transactionSignature: string | null; recentBlockhash: string | null },
  gasTankAddress: string
): Promise<ReservationResolution> {
  if (entry.transactionSignature) {
    const status = await readSignatureStatus(entry.transactionSignature);
    if (status?.confirmationStatus === "finalized") {
      const cost = await readFinalizedTransactionCost(entry.transactionSignature, gasTankAddress);
      return cost.found
        ? { kind: "settled", actualLamports: cost.actualLamports, signature: entry.transactionSignature }
        : { kind: "unresolved" };
    }
    if (status !== null || !entry.recentBlockhash) return { kind: "unresolved" };
    if (!(await isBlockhashExpired(entry.recentBlockhash))) return { kind: "unresolved" };
    const lateCost = await readFinalizedTransactionCost(entry.transactionSignature, gasTankAddress);
    if (lateCost.found) {
      return { kind: "settled", actualLamports: lateCost.actualLamports, signature: entry.transactionSignature };
    }
    return { kind: "released", reason: "blockhash_expired_transaction_absent" };
  }
  if (!entry.recentBlockhash) return { kind: "unresolved" };
  return (await isBlockhashExpired(entry.recentBlockhash))
    ? { kind: "released", reason: "never_signed_blockhash_expired" }
    : { kind: "unresolved" };
}

/** Idempotently reconciles every unresolved reservation against finalized chain evidence. */
export async function reconcileArchiveSponsorBudget(
  db: Database,
  input: { workspaceId: string; budgetId: string }
): Promise<{ settled: number; released: number; unresolved: number }> {
  const totals = { settled: 0, released: 0, unresolved: 0 };
  const gasTank = await getWorkspaceGasTank(db, input.workspaceId);
  if (!gasTank) return totals;
  const entries = await listUnresolvedArchiveSponsorReservations(db, input);
  for (const entry of entries) {
    let resolution: ReservationResolution;
    try {
      resolution = await resolveArchiveReservation(entry, gasTank.address);
    } catch {
      totals.unresolved += 1;
      continue;
    }
    if (resolution.kind === "settled") {
      await settleArchiveSponsorReservation(db, {
        workspaceId: input.workspaceId,
        entryId: entry.id,
        actualLamports: resolution.actualLamports,
        transactionSignature: resolution.signature
      });
      totals.settled += 1;
    } else if (resolution.kind === "released") {
      await releaseArchiveSponsorReservation(db, {
        workspaceId: input.workspaceId,
        entryId: entry.id,
        reason: resolution.reason
      });
      totals.released += 1;
    } else {
      totals.unresolved += 1;
    }
  }
  return totals;
}

function readOperationData(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function lamportsOrZero(value: unknown): bigint {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : 0n;
}

/**
 * Reconciles Active-era sponsored operations before the freeze. Outcomes that cannot be
 * proven final stay as unresolved liabilities: their maximum fee and rent are excluded from the cap.
 */
async function reconcileInFlightOperationsForFreeze(db: Database, workspaceId: string) {
  const operations = await listInFlightGasTankOperations(db, workspaceId);
  let liabilityLamports = 0n;
  const unresolvedOperationIds: string[] = [];
  for (const operation of operations) {
    const data = readOperationData(operation.operationData);
    const recentBlockhash = typeof data.recentBlockhash === "string" ? data.recentBlockhash : null;
    const gasTank = await getWorkspaceGasTank(db, workspaceId);
    const resolution = gasTank
      ? await resolveArchiveReservation(
          { transactionSignature: operation.transactionSignature, recentBlockhash },
          gasTank.address
        )
      : ({ kind: "unresolved" } as const);
    if (resolution.kind === "settled" && operation.transactionSignature) {
      await updateGasTankOperationAttempt(db, {
        workspaceId,
        operationId: operation.id,
        status: "finalized",
        transactionSignature: operation.transactionSignature,
        feeLamports: operation.feeLamports,
        expectedUpdatedAt: operation.updatedAt
      });
      continue;
    }
    if (resolution.kind === "released") {
      await updateGasTankOperationAttempt(db, {
        workspaceId,
        operationId: operation.id,
        status: "cancelled",
        ...(operation.transactionSignature
          ? { failureCode: "recent_blockhash_expired", transactionSignature: operation.transactionSignature }
          : { failureCode: "archive_freeze_unsigned_expired" }),
        expectedUpdatedAt: operation.updatedAt
      });
      continue;
    }
    const reservedFee = lamportsOrZero(operation.feeLamports);
    liabilityLamports +=
      (reservedFee > 0n ? reservedFee : MAX_SPONSORED_FEE_LAMPORTS) +
      lamportsOrZero(data.reservedRentLamports);
    unresolvedOperationIds.push(operation.id);
  }
  return { liabilityLamports, unresolvedOperationIds };
}

async function computeArchiveBudgetSnapshot(db: Database, workspaceId: string, boundary: Date) {
  const gasTank = await getWorkspaceGasTank(db, workspaceId);
  if (!gasTank) {
    return {
      capLamports: 0n,
      snapshot: { reason: "gas_tank_not_initialized", paidThroughBoundary: boundary.toISOString() }
    };
  }
  const inFlight = await reconcileInFlightOperationsForFreeze(db, workspaceId);
  const [balance, rentExempt, inbound] = await Promise.all([
    readSolanaRpc<{ context?: { slot?: number }; value: number }>("getBalance", [
      gasTank.address,
      { commitment: "finalized" }
    ]),
    readSolanaRpc<number>("getMinimumBalanceForRentExemption", [0]),
    sumRecordedGasTankInboundLamportsSince(db, workspaceId, boundary)
  ]);
  if (!Number.isSafeInteger(balance.value) || balance.value < 0 ||
      !Number.isSafeInteger(rentExempt) || rentExempt < 0) {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  const finalized = BigInt(balance.value);
  const nonSpendable = BigInt(rentExempt) + ARCHIVE_OPERATIONAL_RESERVE_LAMPORTS;
  const deductions = nonSpendable + inbound + inFlight.liabilityLamports;
  const capLamports = finalized > deductions ? finalized - deductions : 0n;
  return {
    capLamports,
    snapshot: {
      source: "finalized_solana_rpc",
      paidThroughBoundary: boundary.toISOString(),
      finalizedBalanceLamports: finalized.toString(),
      finalizedSlot: balance.context?.slot ?? null,
      rentExemptReserveLamports: rentExempt.toString(),
      operationalReserveLamports: ARCHIVE_OPERATIONAL_RESERVE_LAMPORTS.toString(),
      postBoundaryInboundLamports: inbound.toString(),
      unresolvedLiabilityLamports: inFlight.liabilityLamports.toString(),
      unresolvedOperationIds: inFlight.unresolvedOperationIds
    }
  };
}

export type ArchiveBudgetState =
  | { status: "not_archive" }
  | { status: "no_boundary" }
  | { status: "frozen"; budget: NonNullable<Awaited<ReturnType<typeof getArchiveSponsorBudget>>> };

/**
 * Freezes the sponsor budget the first time Archive needs it. The cap is persisted once per
 * paid-through boundary; if reconciliation cannot complete, nothing is persisted and callers
 * fail closed instead of publishing an overstated budget.
 */
export async function ensureArchiveSponsorBudget(
  db: Database,
  workspaceId: string,
  now: Date = new Date()
): Promise<ArchiveBudgetState> {
  const state = await readWorkspaceEntitlement(db, workspaceId, now);
  if (state.entitlement === "active") return { status: "not_archive" };
  const boundary = state.paidThroughBoundary;
  if (!boundary) return { status: "no_boundary" };
  const existing = await getArchiveSponsorBudget(db, workspaceId, boundary);
  if (existing) return { status: "frozen", budget: existing };
  const computed = await computeArchiveBudgetSnapshot(db, workspaceId, boundary);
  const { budget } = await freezeArchiveSponsorBudget(db, {
    workspaceId,
    paidThroughBoundary: boundary,
    capLamports: computed.capLamports,
    snapshot: computed.snapshot,
    now
  });
  return { status: "frozen", budget };
}

export type ArchiveBudgetOverview =
  | { state: "not_archive" }
  | { state: "no_budget" }
  | { state: "reconciling" }
  | {
      state: "frozen";
      paidThroughBoundary: string;
      frozenAt: string;
      capLamports: string;
      reservedLamports: string;
      settledLamports: string;
      remainingLamports: string;
    };

/** Administrator-only view of the frozen budget; never raised by inbound transfers or balance refreshes. */
export async function readArchiveBudgetOverview(db: Database, workspaceId: string): Promise<ArchiveBudgetOverview> {
  let state: ArchiveBudgetState;
  try {
    state = await ensureArchiveSponsorBudget(db, workspaceId);
  } catch {
    return { state: "reconciling" };
  }
  if (state.status === "not_archive") return { state: "not_archive" };
  if (state.status === "no_boundary") return { state: "no_budget" };
  await reconcileArchiveSponsorBudget(db, { workspaceId, budgetId: state.budget.id }).catch(() => undefined);
  const summary = await getArchiveSponsorBudgetSummary(db, state.budget);
  return {
    state: "frozen",
    paidThroughBoundary: state.budget.paidThroughBoundary.toISOString(),
    frozenAt: state.budget.frozenAt.toISOString(),
    capLamports: summary.capLamports.toString(),
    reservedLamports: summary.reservedLamports.toString(),
    settledLamports: summary.settledLamports.toString(),
    remainingLamports: summary.remainingLamports.toString()
  };
}

/**
 * Remaining frozen Archive budget after reconciliation, or `null` when it cannot
 * be established. `null` means fail closed: callers refuse to sponsor.
 */
export async function readArchiveBudgetRemaining(db: Database, workspaceId: string): Promise<bigint | null> {
  try {
    const ensured = await ensureArchiveSponsorBudget(db, workspaceId);
    if (ensured.status !== "frozen") return null;
    await reconcileArchiveSponsorBudget(db, { workspaceId, budgetId: ensured.budget.id }).catch(() => undefined);
    return (await getArchiveSponsorBudgetSummary(db, ensured.budget)).remainingLamports;
  } catch {
    return null;
  }
}

export type ArchiveSponsorReservation = { entryId: string; workspaceId: string; reservedLamports: bigint };

/** Reserves max fee plus allowed rent before anything is signed. Concurrency-safe and idempotent per key. */
export async function reserveArchiveSponsorSpend(
  db: Database,
  input: {
    workspaceId: string;
    operationType: string;
    idempotencyKey: string;
    feeLamports: bigint;
    rentLamports: bigint;
    recentBlockhash?: string | null;
  }
): Promise<ArchiveSponsorReservation> {
  let state: ArchiveBudgetState;
  try {
    state = await ensureArchiveSponsorBudget(db, input.workspaceId);
  } catch {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  if (state.status !== "frozen") throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  // Settle or release earlier reservations first so finalized evidence frees budget before this request is judged.
  await reconcileArchiveSponsorBudget(db, { workspaceId: input.workspaceId, budgetId: state.budget.id })
    .catch(() => undefined);
  const reserveLamports = input.feeLamports + input.rentLamports;
  if (reserveLamports <= 0n) throw new ArchiveSponsorBudgetError("sponsored_fee_unavailable");
  const result = await reserveArchiveSponsorBudget(db, {
    workspaceId: input.workspaceId,
    budgetId: state.budget.id,
    idempotencyKey: input.idempotencyKey,
    operationType: input.operationType,
    reserveLamports,
    recentBlockhash: input.recentBlockhash ?? null
  });
  if (result.status === "budget_missing") throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  if (result.status === "budget_exhausted") throw new ArchiveSponsorBudgetError("archive_budget_exhausted");
  if (result.status === "existing" && result.entry.status !== "reserved") {
    // A settled or released reservation is never revived: the contributor must prepare a new transaction.
    throw new ArchiveSponsorBudgetError("archive_reservation_unavailable");
  }
  return {
    entryId: result.entry.id,
    workspaceId: input.workspaceId,
    reservedLamports: BigInt(result.entry.reservedLamports)
  };
}

/** Binds the Gas Tank signature before the transaction can be sent; a failed bind aborts the send. */
export async function bindArchiveSponsorSignature(
  db: Database,
  reservation: ArchiveSponsorReservation,
  signature: string
): Promise<void> {
  const bound = await bindArchiveSponsorReservation(db, {
    workspaceId: reservation.workspaceId,
    entryId: reservation.entryId,
    transactionSignature: signature
  });
  if (!bound) throw new ArchiveSponsorBudgetError("archive_reservation_unavailable");
}

export function archiveReservationKey(operationKey: string, messageBytes: ArrayLike<number>): string {
  return `${operationKey}:${createHash("sha256").update(Uint8Array.from(messageBytes)).digest("hex")}`;
}

/** Fee and rent bounds of one compiled transaction, read from the message and the network. */
export async function measureSponsoredTransaction(
  messageBytes: ArrayLike<number>,
  gasTankAddress: string
): Promise<{ feeLamports: bigint; rentLamports: bigint; recentBlockhash: string }> {
  const bytes = Uint8Array.from(messageBytes);
  const message = getCompiledTransactionMessageDecoder().decode(bytes);
  if (message.version === 1) throw new ArchiveSponsorBudgetError("archive_operation_not_sponsorable");
  const fee = await readSolanaRpc<{ value: number | null }>("getFeeForMessage", [
    Buffer.from(bytes).toString("base64"),
    { commitment: "confirmed" }
  ]);
  if (fee.value === null || !Number.isSafeInteger(fee.value) || fee.value < 0) {
    throw new ArchiveSponsorBudgetError("sponsored_fee_unavailable");
  }
  return {
    feeLamports: BigInt(fee.value),
    rentLamports: estimateGasTankRentExposureLamports(
      {
        staticAccounts: message.staticAccounts,
        instructions: message.instructions.map((instruction) => ({
          programAddressIndex: instruction.programAddressIndex,
          accountIndices: instruction.accountIndices,
          data: instruction.data
        }))
      },
      gasTankAddress
    ),
    recentBlockhash: message.lifetimeToken
  };
}

/**
 * Wraps the server-held Gas Tank signer so every transaction it signs in Archive first reserves
 * its maximum fee and allowed rent against the frozen budget and binds its signature. In Active it
 * is a pass-through. Operations outside the four sponsored families are refused in Archive.
 */
export function createBudgetedGasTankSigner<T extends KeyPairSigner>(
  base: T,
  context: {
    db: Database;
    workspaceId: string;
    operation: SponsoredOperation | PaidOnlyOperation;
    operationKey: string;
  }
): T {
  const signTransactions = (async (
    transactions: Parameters<T["signTransactions"]>[0],
    config?: Parameters<T["signTransactions"]>[1]
  ) => {
    const dictionaries = [];
    for (const transaction of transactions) {
      const state = await readWorkspaceEntitlement(context.db, context.workspaceId);
      let reservation: ArchiveSponsorReservation | null = null;
      if (state.entitlement === "archive") {
        if ((PAID_ONLY_OPERATIONS as readonly string[]).includes(context.operation)) {
          throw new ArchiveSponsorBudgetError("archive_operation_not_sponsorable");
        }
        const measured = await measureSponsoredTransaction(transaction.messageBytes, base.address);
        reservation = await reserveArchiveSponsorSpend(context.db, {
          workspaceId: context.workspaceId,
          operationType: context.operation,
          idempotencyKey: archiveReservationKey(context.operationKey, transaction.messageBytes),
          feeLamports: measured.feeLamports,
          rentLamports: measured.rentLamports,
          recentBlockhash: measured.recentBlockhash
        });
      }
      const [dictionary] = await base.signTransactions([transaction], config);
      if (reservation) {
        const signatureBytes = dictionary?.[base.address];
        if (!signatureBytes) throw new ArchiveSponsorBudgetError("archive_reservation_unavailable");
        await bindArchiveSponsorSignature(
          context.db,
          reservation,
          getBase58Decoder().decode(signatureBytes)
        );
      }
      dictionaries.push(dictionary);
    }
    return dictionaries;
  }) as T["signTransactions"];
  return { ...base, signTransactions } as T;
}

import { createHash } from "node:crypto";
import { getBase58Decoder, getCompiledTransactionMessageDecoder } from "@solana/kit";
import type { KeyPairSigner } from "@solana/kit";
import {
  bindArchiveSponsorReservation,
  creditArchiveSponsorBudgetForProofAccount,
  freezeArchiveSponsorBudget,
  getArchiveSponsorBudget,
  getArchiveSponsorBudgetSummary,
  getWorkspaceGasTank,
  listArchiveBudgetEntrySignatures,
  listGasTankBalanceCheckpointsBetween,
  listGasTankProofAccountsAwaitingVerification,
  listInFlightGasTankOperations,
  listProofAccountCandidatesLockedAtCutoff,
  listProofAccountsAwaitingBudgetCredit,
  listUnresolvedArchiveSponsorReservations,
  recordGasTankBalanceCheckpoints,
  releaseArchiveSponsorReservation,
  reserveArchiveSponsorBudget,
  settleArchiveSponsorReservation,
  supersedeLegacyArchiveSponsorBudget,
  updateGasTankOperationAttempt,
  type Database
} from "@paylore/database";
import {
  ARCHIVE_SETTLEMENT_SECONDS,
  CUTOFF_AMBIGUITY_SECONDS,
  gasTankDebit,
  parseGasTankObservation,
  reconstructGasTankSpendableAtCutoff,
  type ObservedGasTankTransaction,
  type RpcReader
} from "./archive-cutoff-balance";
import { reconcileProofAccount } from "./gas-tank-proof-rent-core";
import { MAX_SPONSORED_FEE_LAMPORTS, SPONSORED_COST_MARGIN_LAMPORTS } from "./gas-tank-sponsorship-policy";
import { readSolanaRpc } from "./solana/rpc-configured";
import { estimateGasTankRentExposureLamports } from "./sponsored-message-exposure";
import { readWorkspaceEntitlement } from "./workspace-entitlement-core";
import { PAID_ONLY_OPERATIONS, type PaidOnlyOperation, type SponsoredOperation } from "./workspace-operation-policy";

/**
 * Runtime-neutral Archive sponsor budget.
 *
 * This module holds no `server-only` marker: the Next.js adapter (`archive-sponsor-budget.ts`)
 * re-exports it, and standalone Netlify functions import it directly with their own RPC reader.
 * Database access, chain reads and the entitlement check are explicit dependencies; no secret
 * or key material is ever read here.
 */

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

/** Injected chain reader; defaults to the configured primary and secondary RPC providers. */
export type ArchiveBudgetDeps = { rpc?: RpcReader };

function rpcOf(deps?: ArchiveBudgetDeps): RpcReader {
  return deps?.rpc ?? readSolanaRpc;
}

type SignatureStatus = { confirmationStatus?: string | null; err?: unknown } | null;

async function readSignatureStatus(rpc: RpcReader, signature: string): Promise<SignatureStatus> {
  const statuses = await rpc<{ value: SignatureStatus[] }>("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true }
  ]);
  return Array.isArray(statuses.value) ? statuses.value[0] ?? null : null;
}

type FinalizedTransactionCost = { found: false } | { found: true; failed: boolean; actualLamports: bigint };

/** Actual Gas Tank cost of a finalized transaction: its fee, or a larger balance decrease (fee plus rent). */
async function readFinalizedTransactionCost(
  rpc: RpcReader,
  signature: string,
  gasTankAddress: string
): Promise<FinalizedTransactionCost> {
  const transaction = await rpc<unknown>("getTransaction", [
    signature,
    { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }
  ]);
  if (transaction === null || transaction === undefined) return { found: false };
  const observed = parseGasTankObservation(transaction, signature, gasTankAddress, { slot: 0 });
  if (observed) {
    return { found: true, failed: observed.failed, actualLamports: gasTankDebit(observed) };
  }
  // The Gas Tank is not part of the message: it paid nothing, but the transaction exists.
  const meta = (transaction as { meta?: { fee?: unknown; err?: unknown } | null }).meta;
  if (!meta || typeof meta.fee !== "number" || !Number.isSafeInteger(meta.fee) || meta.fee < 0) {
    return { found: false };
  }
  return { found: true, failed: meta.err !== null && meta.err !== undefined, actualLamports: 0n };
}

async function isBlockhashExpired(rpc: RpcReader, blockhash: string): Promise<boolean> {
  const validity = await rpc<{ value: boolean }>("isBlockhashValid", [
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
  gasTankAddress: string,
  deps?: ArchiveBudgetDeps
): Promise<ReservationResolution> {
  const rpc = rpcOf(deps);
  if (entry.transactionSignature) {
    const status = await readSignatureStatus(rpc, entry.transactionSignature);
    if (status?.confirmationStatus === "finalized") {
      const cost = await readFinalizedTransactionCost(rpc, entry.transactionSignature, gasTankAddress);
      return cost.found
        ? { kind: "settled", actualLamports: cost.actualLamports, signature: entry.transactionSignature }
        : { kind: "unresolved" };
    }
    if (status !== null || !entry.recentBlockhash) return { kind: "unresolved" };
    if (!(await isBlockhashExpired(rpc, entry.recentBlockhash))) return { kind: "unresolved" };
    const lateCost = await readFinalizedTransactionCost(rpc, entry.transactionSignature, gasTankAddress);
    if (lateCost.found) {
      return { kind: "settled", actualLamports: lateCost.actualLamports, signature: entry.transactionSignature };
    }
    return { kind: "released", reason: "blockhash_expired_transaction_absent" };
  }
  if (!entry.recentBlockhash) return { kind: "unresolved" };
  return (await isBlockhashExpired(rpc, entry.recentBlockhash))
    ? { kind: "released", reason: "never_signed_blockhash_expired" }
    : { kind: "unresolved" };
}

/** Idempotently reconciles every unresolved reservation against finalized chain evidence. */
export async function reconcileArchiveSponsorBudget(
  db: Database,
  input: { workspaceId: string; budgetId: string },
  deps?: ArchiveBudgetDeps
): Promise<{ settled: number; released: number; unresolved: number }> {
  const totals = { settled: 0, released: 0, unresolved: 0 };
  const gasTank = await getWorkspaceGasTank(db, input.workspaceId);
  if (!gasTank) return totals;
  const entries = await listUnresolvedArchiveSponsorReservations(db, input);
  for (const entry of entries) {
    let resolution: ReservationResolution;
    try {
      resolution = await resolveArchiveReservation(entry, gasTank.address, deps);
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
 * Outcomes that are proven are already part of the examined chain window, so they add nothing here.
 */
async function reconcileInFlightOperationsForFreeze(
  db: Database,
  workspaceId: string,
  deps?: ArchiveBudgetDeps
) {
  const operations = await listInFlightGasTankOperations(db, workspaceId);
  const gasTank = await getWorkspaceGasTank(db, workspaceId);
  let liabilityLamports = 0n;
  const unresolvedOperationIds: string[] = [];
  for (const operation of operations) {
    const data = readOperationData(operation.operationData);
    const recentBlockhash = typeof data.recentBlockhash === "string" ? data.recentBlockhash : null;
    let resolution: ReservationResolution = { kind: "unresolved" };
    if (gasTank) {
      try {
        resolution = await resolveArchiveReservation(
          { transactionSignature: operation.transactionSignature, recentBlockhash },
          gasTank.address,
          deps
        );
      } catch {
        resolution = { kind: "unresolved" };
      }
    }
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

function toObservation(row: {
  signature: string;
  slot: number;
  blockTime: Date | null;
  preLamports: bigint;
  postLamports: bigint;
  feePayer: boolean;
  feeLamports: bigint;
  failed: boolean;
}): ObservedGasTankTransaction {
  return {
    signature: row.signature,
    slot: row.slot,
    blockTime: row.blockTime ? Math.floor(row.blockTime.getTime() / 1000) : null,
    pre: row.preLamports,
    post: row.postLamports,
    feePayer: row.feePayer,
    fee: row.feeLamports,
    failed: row.failed
  };
}

type ProofAccountInfo = { value?: Array<{ lamports?: number; owner?: string } | null> };

/**
 * Temporary proof-account rent that was still locked at the cutoff: accounts the proof-rent
 * subledger recorded as funded by this Gas Tank, created definitely before the cutoff, and
 * either still existing on chain now (so they were never closed) or closed definitely after the
 * cutoff with a verified refund. Anything the ledger cannot prove is not counted.
 */
async function computeLockedRentAtCutoff(
  db: Database,
  workspaceId: string,
  gasTankAddress: string,
  boundary: Date,
  rpc: RpcReader
): Promise<{ lockedLamports: bigint; accounts: string[] }> {
  const candidates = await listProofAccountCandidatesLockedAtCutoff(db, {
    workspaceId,
    createdBefore: new Date(boundary.getTime() - CUTOFF_AMBIGUITY_SECONDS * 1_000),
    closedAfter: new Date(boundary.getTime() + CUTOFF_AMBIGUITY_SECONDS * 1_000)
  });
  let locked = 0n;
  const counted: string[] = [];
  const open = candidates.filter((candidate) => candidate.state === "open");
  for (const candidate of candidates) {
    if (candidate.state !== "closed") continue;
    if (candidate.payerAddress !== gasTankAddress || candidate.refundDestination !== gasTankAddress) continue;
    const returned = BigInt(candidate.returnedLamports ?? "0");
    const funded = BigInt(candidate.fundedLamports);
    const amount = returned < funded ? returned : funded;
    if (amount > 0n) {
      locked += amount;
      counted.push(candidate.address);
    }
  }
  for (let offset = 0; offset < open.length; offset += 100) {
    const batch = open.slice(offset, offset + 100);
    const infos = await rpc<ProofAccountInfo>("getMultipleAccounts", [
      batch.map((candidate) => candidate.address),
      { commitment: "finalized", encoding: "base64", dataSlice: { offset: 0, length: 0 } }
    ]);
    if (!Array.isArray(infos.value) || infos.value.length !== batch.length) {
      throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
    }
    batch.forEach((candidate, index) => {
      const info = infos.value![index];
      const funded = BigInt(candidate.fundedLamports);
      if (
        candidate.payerAddress === gasTankAddress &&
        candidate.refundDestination === gasTankAddress &&
        info &&
        info.owner === candidate.ownerProgram &&
        typeof info.lamports === "number" &&
        BigInt(info.lamports) >= funded
      ) {
        locked += funded;
        counted.push(candidate.address);
      }
    });
  }
  return { lockedLamports: locked, accounts: counted };
}

/**
 * The cap, reconstructed as of the paid-through cutoff. Nothing here reads the balance at the
 * time of the request and nothing counts SOL credited after the cutoff: the spendable amount
 * comes from finalized history around the cutoff, less the reserve and anything that is still
 * unresolved.
 */
async function computeArchiveBudgetSnapshot(
  db: Database,
  workspaceId: string,
  boundary: Date,
  existingBudgetId: string | null,
  rpc: RpcReader
) {
  const gasTank = await getWorkspaceGasTank(db, workspaceId);
  if (!gasTank) {
    return {
      capLamports: 0n,
      lockedRentLamports: 0n,
      snapshot: { reason: "gas_tank_not_initialized", paidThroughBoundary: boundary.toISOString() }
    };
  }
  const inFlight = await reconcileInFlightOperationsForFreeze(db, workspaceId, { rpc });
  const cachedRows = await listGasTankBalanceCheckpointsBetween(db, {
    workspaceId,
    gasTankAddress: gasTank.address,
    from: new Date(boundary.getTime() - 3_600_000),
    to: new Date(boundary.getTime() + 3_600_000)
  });
  const excluded = existingBudgetId
    ? new Set(await listArchiveBudgetEntrySignatures(db, existingBudgetId))
    : new Set<string>();
  let reconstruction;
  try {
    reconstruction = await reconstructGasTankSpendableAtCutoff({
      rpc,
      gasTankAddress: gasTank.address,
      cutoff: boundary,
      cached: new Map(cachedRows.map((row) => [row.signature, toObservation(row)])),
      excludeSignatures: excluded
    });
  } catch {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  if (reconstruction.status !== "complete") {
    // Not enough proof to publish a cap: refuse sponsorship until direct RPC reconciliation succeeds.
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  await recordGasTankBalanceCheckpoints(
    db,
    reconstruction.fetched.map((item) => ({
      workspaceId,
      gasTankAddress: gasTank.address,
      signature: item.signature,
      slot: item.slot,
      blockTime: item.blockTime === null ? null : new Date(item.blockTime * 1_000),
      preLamports: item.pre,
      postLamports: item.post,
      feePayer: item.feePayer,
      feeLamports: item.fee,
      failed: item.failed
    }))
  ).catch(() => undefined);

  let rentExempt: number;
  try {
    rentExempt = await rpc<number>("getMinimumBalanceForRentExemption", [0]);
  } catch {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  if (!Number.isSafeInteger(rentExempt) || rentExempt < 0) {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  let locked;
  try {
    locked = await computeLockedRentAtCutoff(db, workspaceId, gasTank.address, boundary, rpc);
  } catch {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  const nonSpendable = BigInt(rentExempt) + ARCHIVE_OPERATIONAL_RESERVE_LAMPORTS + inFlight.liabilityLamports;
  const proven = reconstruction.spendableLowerBoundLamports;
  const spendable = proven > nonSpendable ? proven - nonSpendable : 0n;
  return {
    capLamports: spendable + locked.lockedLamports,
    lockedRentLamports: locked.lockedLamports,
    snapshot: {
      source: "finalized_chain_history_as_of_cutoff",
      reconstructionVersion: 2,
      paidThroughBoundary: boundary.toISOString(),
      evidence: reconstruction.evidence,
      rentExemptReserveLamports: rentExempt.toString(),
      operationalReserveLamports: ARCHIVE_OPERATIONAL_RESERVE_LAMPORTS.toString(),
      unresolvedLiabilityLamports: inFlight.liabilityLamports.toString(),
      unresolvedOperationIds: inFlight.unresolvedOperationIds,
      lockedProofRentLamports: locked.lockedLamports.toString(),
      lockedProofAccounts: locked.accounts,
      spendableAtCutoffLamports: spendable.toString()
    }
  };
}

export type ArchiveBudgetState =
  | { status: "not_archive" }
  | { status: "no_boundary" }
  | { status: "frozen"; budget: NonNullable<Awaited<ReturnType<typeof getArchiveSponsorBudget>>> };

/**
 * Credits every verified refund of Gas-Tank-funded temporary rent that has not been credited
 * to this budget yet. Each account is credited once, only when this budget gave up that rent
 * (it was counted as locked at the cutoff, or this budget paid for the account after it), and a
 * credit can never lift remaining capacity above the immutable cap.
 */
export async function applyPendingProofRentCredits(
  db: Database,
  input: { workspaceId: string; budget: { id: string } }
): Promise<number> {
  const pending = await listProofAccountsAwaitingBudgetCredit(db, {
    workspaceId: input.workspaceId,
    budgetId: input.budget.id
  });
  let credited = 0;
  for (const proofAccountId of pending) {
    const result = await creditArchiveSponsorBudgetForProofAccount(db, {
      workspaceId: input.workspaceId,
      budgetId: input.budget.id,
      proofAccountId
    });
    if (result.status === "credited") credited += 1;
  }
  return credited;
}

/**
 * Credits pending verified proof-rent refunds for a workspace that is in Read-Only Archive with a
 * published (cutoff-reconstructed) budget. Does nothing in Active and never creates a budget.
 */
export async function creditProofRentForWorkspace(
  db: Database,
  workspaceId: string,
  now: Date = new Date()
): Promise<number> {
  const state = await readWorkspaceEntitlement(db, workspaceId, now);
  if (state.entitlement === "active" || !state.paidThroughBoundary) return 0;
  const budget = await getArchiveSponsorBudget(db, workspaceId, state.paidThroughBoundary);
  if (!budget || budget.reconstructionVersion < 2) return 0;
  return applyPendingProofRentCredits(db, { workspaceId, budget });
}

/**
 * Publishes the sponsor budget the first time Archive needs it, reconstructed as of the
 * paid-through boundary. The cap is persisted once per boundary and is immutable. Until the
 * transactions signed before the boundary have landed or expired, and whenever the cutoff
 * history cannot be proven, nothing is persisted and callers fail closed. Archive permission
 * restrictions never wait for this.
 */
export async function ensureArchiveSponsorBudget(
  db: Database,
  workspaceId: string,
  now: Date = new Date(),
  deps?: ArchiveBudgetDeps
): Promise<ArchiveBudgetState> {
  const state = await readWorkspaceEntitlement(db, workspaceId, now);
  if (state.entitlement === "active") return { status: "not_archive" };
  const boundary = state.paidThroughBoundary;
  if (!boundary) return { status: "no_boundary" };
  const existing = await getArchiveSponsorBudget(db, workspaceId, boundary);
  if (existing && existing.reconstructionVersion >= 2) {
    await applyPendingProofRentCredits(db, { workspaceId, budget: existing }).catch(() => undefined);
    return { status: "frozen", budget: existing };
  }
  if (now.getTime() < boundary.getTime() + ARCHIVE_SETTLEMENT_SECONDS * 1_000) {
    // A transaction signed just before the boundary may still land; its cost must be known first.
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  // The cap is immutable once published, so every temporary account whose creation or closure is
  // still unverified is settled from finalized evidence first. A provider failure here fails
  // closed (nothing is persisted, the next request retries) rather than freezing a cap that
  // silently leaves rent out.
  for (const account of await listGasTankProofAccountsAwaitingVerification(db, workspaceId, 100)) {
    await reconcileProofAccount(db, rpcOf(deps), account, now);
  }
  const computed = await computeArchiveBudgetSnapshot(
    db,
    workspaceId,
    boundary,
    existing?.id ?? null,
    rpcOf(deps)
  );
  let budget;
  if (existing) {
    // A budget frozen from the then-current balance by an earlier release is corrected downwards only.
    const superseded = await supersedeLegacyArchiveSponsorBudget(db, {
      workspaceId,
      budgetId: existing.id,
      capLamports: computed.capLamports,
      lockedRentAtCutoffLamports: computed.lockedRentLamports,
      snapshot: computed.snapshot
    });
    if (!superseded) throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
    budget = superseded;
  } else {
    ({ budget } = await freezeArchiveSponsorBudget(db, {
      workspaceId,
      paidThroughBoundary: boundary,
      capLamports: computed.capLamports,
      lockedRentAtCutoffLamports: computed.lockedRentLamports,
      snapshot: computed.snapshot,
      now
    }));
  }
  await applyPendingProofRentCredits(db, { workspaceId, budget }).catch(() => undefined);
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
      lockedRentLamports: string;
      creditedLamports: string;
      reservedLamports: string;
      settledLamports: string;
      remainingLamports: string;
    };

/** Administrator-only view of the frozen budget; never raised by inbound transfers or balance refreshes. */
export async function readArchiveBudgetOverview(
  db: Database,
  workspaceId: string,
  deps?: ArchiveBudgetDeps
): Promise<ArchiveBudgetOverview> {
  let state: ArchiveBudgetState;
  try {
    state = await ensureArchiveSponsorBudget(db, workspaceId, new Date(), deps);
  } catch {
    return { state: "reconciling" };
  }
  if (state.status === "not_archive") return { state: "not_archive" };
  if (state.status === "no_boundary") return { state: "no_budget" };
  await reconcileArchiveSponsorBudget(db, { workspaceId, budgetId: state.budget.id }, deps).catch(() => undefined);
  const summary = await getArchiveSponsorBudgetSummary(db, state.budget);
  return {
    state: "frozen",
    paidThroughBoundary: state.budget.paidThroughBoundary.toISOString(),
    frozenAt: state.budget.frozenAt.toISOString(),
    capLamports: summary.capLamports.toString(),
    lockedRentLamports: summary.lockedRentLamports.toString(),
    creditedLamports: summary.creditedLamports.toString(),
    reservedLamports: summary.reservedLamports.toString(),
    settledLamports: summary.settledLamports.toString(),
    remainingLamports: summary.remainingLamports.toString()
  };
}

/**
 * Remaining frozen Archive budget after reconciliation, or `null` when it cannot
 * be established. `null` means fail closed: callers refuse to sponsor.
 */
export async function readArchiveBudgetRemaining(
  db: Database,
  workspaceId: string,
  deps?: ArchiveBudgetDeps
): Promise<bigint | null> {
  try {
    const ensured = await ensureArchiveSponsorBudget(db, workspaceId, new Date(), deps);
    if (ensured.status !== "frozen") return null;
    await reconcileArchiveSponsorBudget(db, { workspaceId, budgetId: ensured.budget.id }, deps).catch(() => undefined);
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
  },
  deps?: ArchiveBudgetDeps
): Promise<ArchiveSponsorReservation> {
  let state: ArchiveBudgetState;
  try {
    state = await ensureArchiveSponsorBudget(db, input.workspaceId, new Date(), deps);
  } catch {
    throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  }
  if (state.status !== "frozen") throw new ArchiveSponsorBudgetError("archive_budget_unavailable");
  // Settle or release earlier reservations first so finalized evidence frees budget before this request is judged.
  await reconcileArchiveSponsorBudget(db, { workspaceId: input.workspaceId, budgetId: state.budget.id }, deps)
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
  gasTankAddress: string,
  deps?: ArchiveBudgetDeps
): Promise<{ feeLamports: bigint; rentLamports: bigint; recentBlockhash: string }> {
  const bytes = Uint8Array.from(messageBytes);
  const message = getCompiledTransactionMessageDecoder().decode(bytes);
  if (message.version === 1) throw new ArchiveSponsorBudgetError("archive_operation_not_sponsorable");
  const fee = await rpcOf(deps)<{ value: number | null }>("getFeeForMessage", [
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
    rpc?: RpcReader;
  }
): T {
  const deps: ArchiveBudgetDeps = { rpc: context.rpc };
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
        const measured = await measureSponsoredTransaction(transaction.messageBytes, base.address, deps);
        reservation = await reserveArchiveSponsorSpend(context.db, {
          workspaceId: context.workspaceId,
          operationType: context.operation,
          idempotencyKey: archiveReservationKey(context.operationKey, transaction.messageBytes),
          feeLamports: measured.feeLamports,
          rentLamports: measured.rentLamports,
          recentBlockhash: measured.recentBlockhash
        }, deps);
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

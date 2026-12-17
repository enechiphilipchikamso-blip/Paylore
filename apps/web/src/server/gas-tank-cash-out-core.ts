import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  pipe,
  type Instruction,
  type KeyPairSigner
} from "@solana/kit";
import { closeContextStateProof } from "@solana-program/zk-elgamal-proof";
import {
  beginGasTankCashOutOperation,
  bindGasTankProofAccountCreation,
  claimGasTankCashOutCleanupWork,
  completeGasTankCashOutCleanupIfResolved,
  finishGasTankCashOutCleanup,
  getGasTankCashOutOperation,
  getGasTankCashOutOperationByKey,
  isCashOutOutcomePossiblyPending,
  isCashOutSettlementFinal,
  listStaleGasTankCashOutOperations,
  listUnclosedGasTankProofAccounts,
  markGasTankCashOutCleanupPending,
  readCashOutSettlementState,
  recordGasTankProofAccount,
  transitionGasTankCashOutSettlement,
  CASH_OUT_ABANDONED_AFTER_MS,
  type CashOutSettlementState,
  type Database,
  type GasTankCashOutOperation
} from "@paylore/database";
import type { RpcReader } from "./archive-cutoff-balance";
import { creditProofRentForWorkspace } from "./archive-sponsor-budget-core";
import {
  RECORD_PROGRAM_ADDRESS,
  ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS,
  type ContributorProofAccountCreation
} from "./gas-tank-contributor-sponsorship-policy";
import {
  reconcileProofAccount,
  reconcileProofAccountsForOperation,
  type ProofAccountReconciliation,
  type ProofAccountRecord
} from "./gas-tank-proof-rent-core";

/**
 * Runtime-neutral lifecycle of one contributor cash-out and of the temporary proof accounts the
 * Gas Tank funded for it. It has no `server-only` marker: the contributor relay (Next.js) and the
 * scheduled reconciler (a standalone Netlify function) call the same code with their own
 * database handle, RPC reader and Gas Tank signer. No key material is ever read here.
 *
 *  - The parent operation exists before the first sponsored proof account does, and every proof
 *    account is recorded (with payer, owner program, close authority and refund destination)
 *    before the Gas Tank signs the transaction that creates it.
 *  - The withdrawal's outcome is settled only from finalized chain evidence. A second withdrawal
 *    is never admitted while the first might still land, and cleanup never runs while it might.
 *  - Cleanup is a continuation of the cash-out, not a fifth sponsored family. It closes only
 *    accounts bound to the parent operation whose owner program, close authority and refund
 *    destination match the record and the chain, with the Gas Tank as the only signer.
 */

export const CASH_OUT_OPERATION_KEY_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

/** A withdrawal that has not resolved this long after it was signed is flagged as unknown. */
export const CASH_OUT_OUTCOME_UNKNOWN_AFTER_MS = 5 * 60 * 1_000;
/** An unknown outcome that stays unresolved this long needs a person (or a recovered provider). */
export const CASH_OUT_RECONCILIATION_REQUIRED_AFTER_MS = 60 * 60 * 1_000;
/** A withdrawal that is waiting on the chain is looked at again after this long. */
export const CASH_OUT_PENDING_WITHDRAWAL_STALE_AFTER_MS = 2 * 60 * 1_000;
/** After sending a close, the next attempt waits for its blockhash to expire so nothing is sent twice. */
export const CASH_OUT_CLEANUP_RESEND_AFTER_MS = 2 * 60 * 1_000;
const CLOSES_PER_TRANSACTION = 4;
/** Bytes of the account that cover the close authority of both a context state and a record. */
const AUTHORITY_SLICE_LENGTH = 33;

export type CashOutAdmissionCode =
  | "cash_out_operation_key_required"
  | "cash_out_operation_settled"
  | "cash_out_withdraw_in_progress"
  | "cash_out_proof_account_conflict";

export class CashOutAdmissionError extends Error {
  constructor(readonly code: CashOutAdmissionCode) {
    super(code);
    this.name = "CashOutAdmissionError";
  }
}

export type CashOutTransactionFacts = {
  workspaceId: string;
  ownerAddress: string;
  /** The client's key for the whole plan. */
  operationKey: string | null;
  gasTankAddress: string;
  /** Gas-Tank-funded proof accounts this transaction creates. */
  creations: readonly ContributorProofAccountCreation[];
  /** The transaction carries the confidential withdrawal itself. */
  withdraw: boolean;
};

/** A transaction needs tracking when it funds proof accounts or moves the withdrawal. */
export function isTrackedCashOutTransaction(
  facts: Pick<CashOutTransactionFacts, "creations" | "withdraw">
): boolean {
  return facts.creations.length > 0 || facts.withdraw;
}

function admissionRefusal(
  state: CashOutSettlementState
): "cash_out_operation_settled" | "cash_out_withdraw_in_progress" | null {
  if (isCashOutSettlementFinal(state)) return "cash_out_operation_settled";
  // Anything that could still land blocks further steps: a second withdrawal would move the
  // same value twice, and new proof accounts after a withdrawal was sent would never be used.
  if (isCashOutOutcomePossiblyPending(state)) return "cash_out_withdraw_in_progress";
  return null;
}

export type CashOutAdmissionCheck =
  | { status: "untracked" }
  | { status: "admitted" }
  | { status: "refused"; code: Exclude<CashOutAdmissionCode, "cash_out_proof_account_conflict"> };

/**
 * Read-only admission check, run before the relay reserves anything. It refuses a tracked
 * transaction without a plan key, one under an operation whose outcome is final, and one that
 * would act while an earlier step's outcome is still open.
 */
export async function checkCashOutAdmission(
  db: Database,
  facts: CashOutTransactionFacts
): Promise<CashOutAdmissionCheck> {
  if (!isTrackedCashOutTransaction(facts)) return { status: "untracked" };
  if (!facts.operationKey || !CASH_OUT_OPERATION_KEY_PATTERN.test(facts.operationKey)) {
    return { status: "refused", code: "cash_out_operation_key_required" };
  }
  const existing = await getGasTankCashOutOperationByKey(db, {
    workspaceId: facts.workspaceId,
    ownerAddress: facts.ownerAddress,
    operationKey: facts.operationKey
  });
  if (!existing) return { status: "admitted" };
  const refusal = admissionRefusal(readCashOutSettlementState(existing));
  return refusal ? { status: "refused", code: refusal } : { status: "admitted" };
}

export type CashOutRegistration = {
  operationId: string;
  /** Proof accounts this transaction creates, already recorded. */
  proofAddresses: string[];
  withdraw: boolean;
};

/**
 * Persists the parent operation and every proof account the transaction will create. Runs after
 * the relay has reserved its budget and before the Gas Tank signs, so nothing the Gas Tank funds
 * can exist without a record that binds it to this operation.
 */
export async function registerCashOutTransaction(
  db: Database,
  facts: CashOutTransactionFacts & { recentBlockhash: string; now?: Date }
): Promise<CashOutRegistration | null> {
  if (!isTrackedCashOutTransaction(facts)) return null;
  if (!facts.operationKey || !CASH_OUT_OPERATION_KEY_PATTERN.test(facts.operationKey)) {
    throw new CashOutAdmissionError("cash_out_operation_key_required");
  }
  const now = facts.now ?? new Date();
  const { operation } = await beginGasTankCashOutOperation(db, {
    workspaceId: facts.workspaceId,
    ownerAddress: facts.ownerAddress,
    operationKey: facts.operationKey,
    now
  });
  // Re-checked here because the operation may have moved since the read-only check.
  const refusal = admissionRefusal(readCashOutSettlementState(operation));
  if (refusal) throw new CashOutAdmissionError(refusal);

  const proofAddresses: string[] = [];
  for (const creation of facts.creations) {
    const recorded = await recordGasTankProofAccount(db, {
      workspaceId: facts.workspaceId,
      parentOperationId: operation.id,
      address: creation.address,
      kind: creation.kind,
      payerAddress: facts.gasTankAddress,
      ownerProgram: creation.ownerProgram,
      // Every proof account the policy admits has the Gas Tank as authority and refund destination.
      closeAuthority: facts.gasTankAddress,
      refundDestination: facts.gasTankAddress,
      creationBlockhash: facts.recentBlockhash,
      fundedLamports: creation.lamports.toString(),
      now
    });
    if (recorded.status === "conflict") throw new CashOutAdmissionError("cash_out_proof_account_conflict");
    proofAddresses.push(creation.address);
  }
  if (proofAddresses.length > 0) {
    await markGasTankCashOutCleanupPending(db, {
      workspaceId: facts.workspaceId,
      operationId: operation.id,
      now
    });
  }
  return { operationId: operation.id, proofAddresses, withdraw: facts.withdraw };
}

/**
 * Binds the Gas Tank signature to what the transaction creates or moves, after signing and before
 * anything is sent: a signature that can land on chain is always already recorded. Throws when the
 * binding cannot be made, which stops the relay before it broadcasts.
 */
export async function bindCashOutTransactionSignature(
  db: Database,
  input: {
    workspaceId: string;
    registration: CashOutRegistration;
    signature: string;
    recentBlockhash: string;
    now?: Date;
  }
): Promise<void> {
  const now = input.now ?? new Date();
  const bound = await bindGasTankProofAccountCreation(db, {
    workspaceId: input.workspaceId,
    addresses: input.registration.proofAddresses,
    creationSignature: input.signature,
    creationBlockhash: input.recentBlockhash,
    now
  });
  if (!bound) throw new CashOutAdmissionError("cash_out_proof_account_conflict");
  if (!input.registration.withdraw) return;
  const moved = await transitionGasTankCashOutSettlement(db, {
    workspaceId: input.workspaceId,
    operationId: input.registration.operationId,
    to: "WITHDRAW_SUBMITTED",
    withdrawSignature: input.signature,
    withdrawBlockhash: input.recentBlockhash,
    now
  });
  if (moved.status !== "transitioned" && moved.status !== "unchanged") {
    throw new CashOutAdmissionError("cash_out_withdraw_in_progress");
  }
}

export type WithdrawOutcome = "confirmed" | "failed" | "dead" | "pending";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Where one withdrawal transaction stands, from finalized evidence only:
 *  - `confirmed` / `failed`: finalized on chain, with or without an error.
 *  - `dead`: no node has it, no finalized transaction exists, and its blockhash is expired at the
 *    finalized commitment, so it can never land. Only then may a cash-out be called failed.
 *  - `pending`: anything else. The caller waits; it never retries a withdrawal.
 */
export async function readWithdrawOutcome(
  rpc: RpcReader,
  signature: string,
  recentBlockhash: string | null
): Promise<WithdrawOutcome> {
  const statuses = await rpc<{ value?: unknown }>("getSignatureStatuses", [
    [signature],
    { searchTransactionHistory: true }
  ]);
  if (!isRecord(statuses) || !Array.isArray(statuses.value) || statuses.value.length !== 1) return "pending";
  const status = statuses.value[0];
  if (status !== null) {
    if (!isRecord(status)) return "pending";
    if (status.confirmationStatus !== "finalized") return "pending";
    return status.err === null || status.err === undefined ? "confirmed" : "failed";
  }
  const transaction = await rpc<unknown>("getTransaction", [
    signature,
    { commitment: "finalized", maxSupportedTransactionVersion: 0 }
  ]);
  if (transaction !== null) {
    if (!isRecord(transaction) || !isRecord(transaction.meta)) return "pending";
    return transaction.meta.err === null || transaction.meta.err === undefined ? "confirmed" : "failed";
  }
  if (!recentBlockhash) return "pending";
  const validity = await rpc<{ value?: unknown }>("isBlockhashValid", [
    recentBlockhash,
    { commitment: "finalized" }
  ]);
  return isRecord(validity) && validity.value === false ? "dead" : "pending";
}

export type CashOutSettlementReport = {
  operationId: string;
  settlementState: CashOutSettlementState;
  accounts: ProofAccountReconciliation[];
  creditedAccounts: number;
};

function ageMs(since: Date, now: Date): number {
  return now.getTime() - since.getTime();
}

async function applyWithdrawEvidence(
  db: Database,
  rpc: RpcReader,
  operation: GasTankCashOutOperation,
  now: Date
): Promise<GasTankCashOutOperation> {
  const state = readCashOutSettlementState(operation);
  if (isCashOutSettlementFinal(state)) return operation;

  const move = async (to: CashOutSettlementState) => {
    const result = await transitionGasTankCashOutSettlement(db, {
      workspaceId: operation.workspaceId,
      operationId: operation.id,
      to,
      now
    });
    return "operation" in result ? result.operation : operation;
  };

  if (operation.withdrawSignature) {
    const outcome = await readWithdrawOutcome(rpc, operation.withdrawSignature, operation.withdrawBlockhash);
    if (outcome === "confirmed") return move("WITHDRAW_CONFIRMED");
    if (outcome === "failed" || outcome === "dead") return move("WITHDRAW_FAILED");
    if (state === "WITHDRAW_SUBMITTED" && ageMs(operation.updatedAt, now) >= CASH_OUT_OUTCOME_UNKNOWN_AFTER_MS) {
      return move("OUTCOME_UNKNOWN");
    }
    if (
      state === "OUTCOME_UNKNOWN" &&
      ageMs(operation.updatedAt, now) >= CASH_OUT_RECONCILIATION_REQUIRED_AFTER_MS
    ) {
      return move("RECONCILIATION_REQUIRED");
    }
    return operation;
  }
  // No withdrawal was ever signed: once the plan has made no progress for the abandonment window,
  // its transactions' blockhashes are long expired and no withdrawal can follow.
  if (ageMs(operation.updatedAt, now) >= CASH_OUT_ABANDONED_AFTER_MS) return move("WITHDRAW_FAILED");
  return operation;
}

/**
 * Resolves one cash-out from finalized chain evidence: the withdrawal's outcome, then every
 * proof account's state, then the credit of verified rent refunds to the Archive budget. Safe to
 * run from any worker, any number of times. Throws when the provider cannot answer.
 */
export async function settleCashOutOperation(
  db: Database,
  rpc: RpcReader,
  input: { workspaceId: string; operationId: string; now?: Date }
): Promise<CashOutSettlementReport | null> {
  const now = input.now ?? new Date();
  const loaded = await getGasTankCashOutOperation(db, input.workspaceId, input.operationId);
  if (!loaded) return null;
  const operation = await applyWithdrawEvidence(db, rpc, loaded, now);

  const accounts = await reconcileProofAccountsForOperation(db, rpc, {
    workspaceId: input.workspaceId,
    operationId: operation.id,
    now
  });
  let settled = operation;
  if (
    readCashOutSettlementState(settled) === "PREPARED" &&
    accounts.some((account) => account.inspection.status === "open" || account.inspection.status === "closed")
  ) {
    const moved = await transitionGasTankCashOutSettlement(db, {
      workspaceId: input.workspaceId,
      operationId: operation.id,
      to: "PROOF_CONTEXTS_CREATED",
      now
    });
    if ("operation" in moved) settled = moved.operation;
  }
  await completeGasTankCashOutCleanupIfResolved(db, {
    workspaceId: input.workspaceId,
    operationId: operation.id,
    now
  });
  const creditedAccounts = await creditProofRentForWorkspace(db, input.workspaceId, now);
  return {
    operationId: operation.id,
    settlementState: readCashOutSettlementState(settled),
    accounts,
    creditedAccounts
  };
}

// --- Cleanup --------------------------------------------------------------------------------

export type CashOutCleanupContext = {
  db: Database;
  rpc: RpcReader;
  /**
   * Opens the workspace Gas Tank key for the duration of `withSigner` and hands over a signer for it.
   * In Read-Only Archive the signer reserves each transaction's maximum fee against the frozen
   * budget before signing. Resolves to `null` when no Gas Tank is available for the workspace.
   */
  withGasTankSigner: <T>(
    input: { workspaceId: string; operationKey: string },
    withSigner: (signer: KeyPairSigner) => Promise<T>
  ) => Promise<T | null>;
  /** Looks up the workspace Gas Tank address; null when there is none. */
  getGasTankAddress: (workspaceId: string) => Promise<string | null>;
  /** How long to wait for a close to finalize before leaving it to the next attempt. */
  confirmationWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

type ClosableKind = "zk_context_state" | "record";

type CleanupTargetCheck =
  | { status: "closable"; kind: ClosableKind }
  | { status: "absent" }
  | { status: "refused"; reason: string };

function expectedProgramFor(kind: string): string | null {
  if (kind === "zk_context_state") return ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS;
  if (kind === "record") return RECORD_PROGRAM_ADDRESS;
  return null;
}

/**
 * Whether this recorded account may be closed with the Gas Tank signature alone. Everything is
 * checked twice, against the record and against the chain: the parent operation, the payer, the
 * close authority and refund destination (all the Gas Tank), the owning program, and the
 * authority stored inside the account itself.
 */
export async function checkCleanupTarget(
  rpc: RpcReader,
  account: ProofAccountRecord & { parentOperationId: string | null },
  input: { operationId: string; gasTankAddress: string }
): Promise<CleanupTargetCheck> {
  if (account.parentOperationId !== input.operationId) {
    return { status: "refused", reason: "parent_operation_mismatch" };
  }
  if (
    account.payerAddress !== input.gasTankAddress ||
    account.closeAuthority !== input.gasTankAddress ||
    account.refundDestination !== input.gasTankAddress
  ) {
    return { status: "refused", reason: "not_gas_tank_controlled" };
  }
  const expectedProgram = expectedProgramFor(account.kind);
  if (!expectedProgram || account.ownerProgram !== expectedProgram) {
    return { status: "refused", reason: "owner_program_mismatch" };
  }
  const response = await rpc<{ value?: unknown }>("getAccountInfo", [
    account.address,
    {
      commitment: "finalized",
      encoding: "base64",
      dataSlice: { offset: 0, length: AUTHORITY_SLICE_LENGTH }
    }
  ]);
  if (!isRecord(response) || response.value === undefined) {
    throw new Error("Unreadable account response.");
  }
  if (response.value === null) return { status: "absent" };
  const info = response.value;
  if (!isRecord(info) || typeof info.owner !== "string") throw new Error("Unreadable account response.");
  if (info.owner !== expectedProgram) return { status: "refused", reason: "owner_program_mismatch" };
  const data = info.data;
  if (!Array.isArray(data) || typeof data[0] !== "string") throw new Error("Unreadable account response.");
  const bytes = Uint8Array.from(Buffer.from(data[0], "base64"));
  // A zk-elgamal-proof context state starts with its authority; a record starts with a version byte.
  const start = account.kind === "record" ? 1 : 0;
  if (bytes.length < start + 32) return { status: "refused", reason: "account_data_unreadable" };
  const authority = getAddressDecoder().decode(bytes.subarray(start, start + 32));
  if (authority !== input.gasTankAddress) return { status: "refused", reason: "authority_mismatch" };
  return { status: "closable", kind: account.kind as ClosableKind };
}

/** The close instruction for one verified target; the destination is always the Gas Tank. */
export function buildProofAccountCloseInstruction(
  account: { address: string; kind: ClosableKind },
  signer: KeyPairSigner
): Instruction {
  if (account.kind === "zk_context_state") {
    return closeContextStateProof({
      contextState: address(account.address),
      authority: signer,
      destination: address(signer.address)
    });
  }
  return {
    programAddress: address(RECORD_PROGRAM_ADDRESS),
    accounts: [
      { address: address(account.address), role: AccountRole.WRITABLE },
      { address: signer.address, role: AccountRole.READONLY_SIGNER, signer },
      { address: signer.address, role: AccountRole.WRITABLE }
    ],
    // Record instruction `CloseAccount`.
    data: new Uint8Array([3])
  } as Instruction;
}

async function sendCloseTransaction(
  ctx: CashOutCleanupContext,
  signer: KeyPairSigner,
  instructions: readonly Instruction[]
): Promise<{ signature: string }> {
  const latest = await ctx.rpc<{ value?: { blockhash?: unknown; lastValidBlockHeight?: unknown } }>(
    "getLatestBlockhash",
    [{ commitment: "confirmed" }]
  );
  const value = latest?.value;
  if (!value || typeof value.blockhash !== "string" || typeof value.lastValidBlockHeight !== "number") {
    throw new Error("Unreadable blockhash response.");
  }
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (current) => setTransactionMessageFeePayerSigner(signer, current),
    (current) => setTransactionMessageLifetimeUsingBlockhash({
      blockhash: blockhash(value.blockhash as string),
      lastValidBlockHeight: BigInt(value.lastValidBlockHeight as number)
    }, current),
    (current) => appendTransactionMessageInstructions(instructions, current)
  );
  // Signing is where an Archive workspace's budget reservation is made and bound.
  const signed = await signTransactionMessageWithSigners(message);
  const expected = String(getSignatureFromTransaction(signed));
  const wire = getBase64EncodedWireTransaction(signed);
  const sent = await ctx.rpc<string>("sendTransaction", [
    wire,
    { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 }
  ]);
  if (sent !== expected) throw new Error("The submitted close did not match its signature.");
  return { signature: expected };
}

async function waitForFinalized(
  ctx: CashOutCleanupContext,
  signature: string
): Promise<"finalized" | "failed" | "pending"> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = ctx.now ?? (() => new Date());
  const deadline = clock().getTime() + (ctx.confirmationWaitMs ?? 15_000);
  for (;;) {
    const statuses = await ctx.rpc<{ value?: unknown }>("getSignatureStatuses", [
      [signature],
      { searchTransactionHistory: true }
    ]);
    const status = isRecord(statuses) && Array.isArray(statuses.value) ? statuses.value[0] : null;
    if (isRecord(status)) {
      if (status.err !== null && status.err !== undefined) return "failed";
      if (status.confirmationStatus === "finalized") return "finalized";
    }
    if (clock().getTime() >= deadline) return "pending";
    await sleep(1_000);
  }
}

export type CashOutCleanupOutcome =
  | { outcome: "cleaned" }
  | { outcome: "retry"; error: string; retryAfterMs?: number; countAttempt?: boolean }
  | { outcome: "manual_review"; error: string };

/**
 * One cleanup attempt for an operation a worker has claimed. It never touches an operation whose
 * withdrawal might still land, never closes an account it cannot fully verify, never sends a
 * close for an account that is already gone, and leaves a failed close for a later, bounded retry.
 */
export async function cleanupCashOutOperation(
  ctx: CashOutCleanupContext,
  operation: GasTankCashOutOperation
): Promise<CashOutCleanupOutcome> {
  const now = (ctx.now ?? (() => new Date()))();
  const report = await settleCashOutOperation(ctx.db, ctx.rpc, {
    workspaceId: operation.workspaceId,
    operationId: operation.id,
    now
  });
  if (!report) return { outcome: "manual_review", error: "operation_missing" };
  if (!isCashOutSettlementFinal(report.settlementState)) {
    // Waiting for the withdrawal is not a cleanup failure and never uses up the retries.
    return {
      outcome: "retry",
      error: "withdrawal_outcome_pending",
      retryAfterMs: 60_000,
      countAttempt: false
    };
  }

  const unclosed = await listUnclosedGasTankProofAccounts(ctx.db, operation.workspaceId, operation.id);
  if (unclosed.length === 0) return { outcome: "cleaned" };

  // Accounts whose creation is not yet established are resolved before anything is closed.
  const inspections = new Map(report.accounts.map((item) => [item.address, item.inspection.status]));
  if (unclosed.some((account) => inspections.get(account.address) === "pending")) {
    return { outcome: "retry", error: "proof_account_creation_pending", retryAfterMs: CASH_OUT_CLEANUP_RESEND_AFTER_MS, countAttempt: false };
  }

  const gasTankAddress = await ctx.getGasTankAddress(operation.workspaceId);
  if (!gasTankAddress) return { outcome: "retry", error: "gas_tank_unavailable" };

  const closable: Array<{ address: string; kind: ClosableKind }> = [];
  let unresolved = false;
  for (const account of unclosed) {
    if (account.state !== "open") {
      // Still unverified: the reconciliation above could not establish it; try again later.
      unresolved = true;
      continue;
    }
    const check = await checkCleanupTarget(ctx.rpc, account, {
      operationId: operation.id,
      gasTankAddress
    });
    if (check.status === "refused") {
      return { outcome: "manual_review", error: check.reason };
    }
    if (check.status === "absent") {
      // Gone from the chain without recorded closure evidence yet: reconcile, do not close.
      unresolved = true;
      continue;
    }
    closable.push({ address: account.address, kind: check.kind });
  }

  let sentAny = false;
  for (let offset = 0; offset < closable.length; offset += CLOSES_PER_TRANSACTION) {
    const batch = closable.slice(offset, offset + CLOSES_PER_TRANSACTION);
    const result = await ctx.withGasTankSigner(
      { workspaceId: operation.workspaceId, operationKey: `cash-out-cleanup:${operation.id}:${operation.cleanupAttempts}:${offset}` },
      async (signer) => {
        if (signer.address !== gasTankAddress) throw new Error("The Gas Tank key does not match its address.");
        const sent = await sendCloseTransaction(
          ctx,
          signer,
          batch.map((account) => buildProofAccountCloseInstruction(account, signer))
        );
        return waitForFinalized(ctx, sent.signature);
      }
    );
    if (result === null) return { outcome: "retry", error: "gas_tank_unavailable" };
    sentAny = true;
  }

  // Whatever happened, the chain decides: closed accounts are verified, recorded and credited.
  const remaining: ProofAccountRecord[] = await listUnclosedGasTankProofAccounts(
    ctx.db,
    operation.workspaceId,
    operation.id
  );
  for (const account of remaining) {
    await reconcileProofAccount(ctx.db, ctx.rpc, account, now);
  }
  await creditProofRentForWorkspace(ctx.db, operation.workspaceId, now);
  const left = await listUnclosedGasTankProofAccounts(ctx.db, operation.workspaceId, operation.id);
  if (left.length === 0) return { outcome: "cleaned" };
  return {
    outcome: "retry",
    error: sentAny ? "proof_account_close_not_final" : unresolved ? "proof_account_unresolved" : "proof_account_still_open",
    // Let an unfinalized close's blockhash expire first, so a close is never sent twice.
    retryAfterMs: sentAny ? CASH_OUT_CLEANUP_RESEND_AFTER_MS : undefined
  };
}

export type CashOutMaintenanceSummary = {
  settled: number;
  cleaned: number;
  retried: number;
  manualReview: number;
  failures: number;
};

/** Never include provider text or addresses in a stored error: only a short fixed code. */
function errorCode(error: unknown): string {
  if (error instanceof Error && /^[a-z0-9_]{3,80}$/.test(error.message)) return error.message;
  return "cleanup_attempt_failed";
}

/**
 * The scheduled pass: settle operations whose outcome is open and has stalled, then run the
 * claimed cleanups. Each operation is isolated, so one failure never blocks the others.
 */
export async function runCashOutMaintenance(
  ctx: CashOutCleanupContext,
  options: { deadline?: number; staleLimit?: number; cleanupLimit?: number } = {}
): Promise<CashOutMaintenanceSummary> {
  const clock = ctx.now ?? (() => new Date());
  const summary: CashOutMaintenanceSummary = { settled: 0, cleaned: 0, retried: 0, manualReview: 0, failures: 0 };
  const outOfTime = () => options.deadline !== undefined && clock().getTime() >= options.deadline;

  const stale = await listStaleGasTankCashOutOperations(ctx.db, {
    now: clock(),
    staleAfterMs: CASH_OUT_ABANDONED_AFTER_MS,
    pendingWithdrawStaleAfterMs: CASH_OUT_PENDING_WITHDRAWAL_STALE_AFTER_MS,
    limit: options.staleLimit ?? 25
  });
  for (const operation of stale) {
    if (outOfTime()) break;
    try {
      await settleCashOutOperation(ctx.db, ctx.rpc, {
        workspaceId: operation.workspaceId,
        operationId: operation.id,
        now: clock()
      });
      summary.settled += 1;
    } catch {
      summary.failures += 1;
    }
  }

  const claimed = await claimGasTankCashOutCleanupWork(ctx.db, {
    now: clock(),
    limit: options.cleanupLimit ?? 5
  });
  for (const operation of claimed) {
    let result: CashOutCleanupOutcome;
    try {
      result = outOfTime()
        ? { outcome: "retry", error: "worker_out_of_time", retryAfterMs: 30_000, countAttempt: false }
        : await cleanupCashOutOperation(ctx, operation);
    } catch (error) {
      summary.failures += 1;
      result = { outcome: "retry", error: errorCode(error) };
    }
    await finishGasTankCashOutCleanup(ctx.db, {
      workspaceId: operation.workspaceId,
      operationId: operation.id,
      outcome: result.outcome,
      ...("error" in result ? { error: result.error } : {}),
      ...("retryAfterMs" in result && result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      ...("countAttempt" in result && result.countAttempt === false ? { countAttempt: false } : {}),
      now: clock()
    });
    if (result.outcome === "cleaned") summary.cleaned += 1;
    else if (result.outcome === "retry") summary.retried += 1;
    else summary.manualReview += 1;
  }
  return summary;
}

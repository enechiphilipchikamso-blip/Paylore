import "server-only";

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  beginGasTankOperationAttempt,
  findSponsoredCircleAccountCreation,
  findWorkspaceContributorByWallet,
  getContributorConfidentialAccount,
  getGasTankCashOutOperationByKey,
  getWorkspaceDeletionState,
  getWorkspaceForUser,
  getWorkspaceGasTankOperationByIdempotencyKey,
  hasOpenContributorPayrollAllocations,
  listPreparedGasTankOperationsForOwner,
  updateGasTankOperationAttempt
} from "@paylore/database";
import { address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { buildWrappedUsdcUnwrapPlan } from "../components/workspace/token-wrap-transaction";
import { DEVNET_TOKEN_WRAP_EXPECTED } from "../components/workspace/token-wrap-compatibility";
import { clearSessionCookie, getSessionState } from "./session";
import { assertSameOrigin, RequestSecurityError } from "./security";
import { getDatabase } from "./db";
import { loadPayloreConfig } from "./config";
import { getWorkspaceGasTankSnapshot, withWorkspaceGasTankKey } from "./gas-tank";
import { readSolanaRpc } from "./solana/rpc";
import { assertSponsoredCost, GasTankSponsorshipPolicyError } from "./gas-tank-sponsorship-policy";
import {
  assertAllowedContributorSponsoredMessage,
  listContributorProofAccountCreations,
  MAX_CONTRIBUTOR_SPONSORED_RENT_PER_TRANSACTION_LAMPORTS,
  MAX_SPONSORED_CASH_OUT_OPERATION_COST_LAMPORTS,
  MAX_SPONSORED_CLOSE_OPERATION_COST_LAMPORTS,
  type ContributorSponsoredAction,
  type ContributorSponsoredFamily,
  type ContributorUnwrapExpectation
} from "./gas-tank-contributor-sponsorship-policy";
import {
  inspectSponsoredConfidentialSetupTransaction,
  submitSponsoredConfidentialSetupTransaction
} from "./confidential-account-sponsorship";
import { logServerFailure } from "./server-error-log";
import { readWorkspaceEntitlement } from "./workspace-entitlement";
import {
  CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE,
  evaluateWorkspaceOperation,
  type WorkspaceEntitlement
} from "./workspace-operation-policy";
import {
  bindCashOutTransactionSignature,
  CASH_OUT_OPERATION_KEY_PATTERN,
  CashOutAdmissionError,
  checkCashOutAdmission,
  registerCashOutTransaction,
  settleCashOutOperation,
  type CashOutRegistration
} from "./gas-tank-cash-out-core";
import {
  ArchiveSponsorBudgetError,
  archiveReservationKey,
  bindArchiveSponsorSignature,
  readArchiveBudgetRemaining,
  reserveArchiveSponsorSpend,
  type ArchiveSponsorReservation
} from "./archive-sponsor-budget";

/**
 * One relay for the two contributor-owned sponsored families that run several
 * Gas-Tank-paid transactions: eligible CloseAccount and cash-out. The routes are
 * thin wrappers; every rule lives here so both families are admitted, reserved,
 * signed and reconciled the same way as confidential-account setup.
 *
 *  - The contributor must be authenticated with the wallet that owns the
 *    confidential account, and must have signed the exact message.
 *  - The one server-side policy decides whether the workspace may sponsor this
 *    family; the contributor never learns why a refusal happened.
 *  - In Read-Only Archive the fee and rent are reserved against the frozen sponsor
 *    budget before the Gas Tank signs.
 *  - Nothing here falls back to another fee payer. Cash-out's own-wallet choice is
 *    the contributor's, made in their wallet, and never reaches this relay.
 */

const requestSchema = z.object({
  transactionBase64: z.string().min(1).max(4_096),
  /**
   * One random key per cash-out plan, sent with every transaction of that plan. It binds the
   * Gas-Tank-funded proof accounts and the withdrawal to one durable parent operation, so a plan
   * that is interrupted can be settled and its temporary accounts cleaned up.
   */
  operationKey: z.string().regex(CASH_OUT_OPERATION_KEY_PATTERN).optional()
}).strict();
const MAX_REQUEST_BYTES = 5_000;
const idempotencyWindowMs = 24 * 60 * 60 * 1_000;

export type ContributorRelayParams = Promise<{ workspaceId: string }>;

const FAMILY_SETTINGS: Record<ContributorSponsoredFamily, {
  idempotencyPrefix: string;
  /** What the Gas Tank (and, in Archive, the frozen budget) must cover before the plan starts. */
  admissionCostLamports: bigint;
}> = {
  confidential_account_close: {
    idempotencyPrefix: "confidential-account-close",
    admissionCostLamports: MAX_SPONSORED_CLOSE_OPERATION_COST_LAMPORTS
  },
  contributor_cash_out: {
    idempotencyPrefix: "contributor-cash-out",
    admissionCostLamports: MAX_SPONSORED_CASH_OUT_OPERATION_COST_LAMPORTS
  }
};

type Database = ReturnType<typeof getDatabase>;

const PENDING_BODY = { error: "sponsored_relay_pending" } as const;

async function contributorContext(workspaceId: string) {
  const session = await getSessionState();
  if (session.status !== "authenticated") {
    await clearSessionCookie();
    return { response: NextResponse.json({ error: "authentication_required" }, { status: 401 }) };
  }
  if (!session.session.walletAddress) {
    return { response: NextResponse.json({ error: "contributor_wallet_required" }, { status: 403 }) };
  }
  const db = getDatabase();
  const membership = await getWorkspaceForUser(db, session.session.userId, workspaceId);
  if (!membership || membership.role !== "contributor") {
    return { response: NextResponse.json({ error: "workspace_access_denied" }, { status: 403 }) };
  }
  const contributor = await findWorkspaceContributorByWallet(
    db, workspaceId, session.session.walletAddress
  );
  if (!contributor || contributor.lifecycle === "left") {
    return { response: NextResponse.json({ error: "contributor_record_not_found" }, { status: 404 }) };
  }
  return { db, session: session.session, contributor };
}

/**
 * Contributors never learn why sponsorship is unavailable: subscription state,
 * Archive state, the paid-through date and Gas Tank balance or funding are
 * administration information. Every contributor-side refusal therefore carries the
 * same neutral code. A neutral refusal always means nothing was signed or sent.
 */
function sponsorshipUnavailable(): NextResponse {
  return NextResponse.json({ error: CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE }, { status: 409 });
}

/** The approved Token Wrap unwrap path, derived the same way the cash-out ledger verifies it. */
async function deriveUnwrapExpectation(
  config: ReturnType<typeof loadPayloreConfig>,
  ownerAddress: string
): Promise<ContributorUnwrapExpectation | undefined> {
  const circleMint = config.PAYLORE_SUBSCRIPTION_USDC_MINT;
  const wrappedMint = config.PAYLORE_WRAPPED_USDC_MINT;
  if (
    !config.TOKEN_WRAP_UNWRAP_ENABLED ||
    !circleMint ||
    !wrappedMint ||
    config.TOKEN_WRAP_PROGRAM_ID !== DEVNET_TOKEN_WRAP_EXPECTED.programAddress ||
    wrappedMint !== DEVNET_TOKEN_WRAP_EXPECTED.wrappedMintAddress ||
    circleMint !== DEVNET_TOKEN_WRAP_EXPECTED.unwrappedMintAddress
  ) {
    return undefined;
  }
  const built = await buildWrappedUsdcUnwrapPlan({
    ownerAddress,
    wrappedMintAddress: wrappedMint,
    unwrappedMintAddress: circleMint,
    tokenWrapProgramAddress: config.TOKEN_WRAP_PROGRAM_ID,
    // Only the instruction's account list is used; the amount is checked as instruction data.
    amount: 1n
  });
  if (built.plan.kind !== "sequential") return undefined;
  const instruction = built.plan.plans.find((step) =>
    step.kind === "single" && step.instruction.programAddress === config.TOKEN_WRAP_PROGRAM_ID
  );
  if (!instruction || instruction.kind !== "single") return undefined;
  return {
    tokenWrapProgramAddress: config.TOKEN_WRAP_PROGRAM_ID,
    circleMintAddress: circleMint,
    circleTokenAccountAddress: built.destinationTokenAccount,
    unwrapAccounts: (instruction.instruction.accounts ?? []).map((account) => account.address)
  };
}

async function currentPolicy(
  workspaceId: string,
  context: {
    db: Database;
    contributor: { id: string };
    session: { walletAddress: string };
  },
  family: ContributorSponsoredFamily
) {
  const [deletion, state, account] = await Promise.all([
    getWorkspaceDeletionState(context.db, workspaceId),
    readWorkspaceEntitlement(context.db, workspaceId),
    getContributorConfidentialAccount(context.db, workspaceId, context.contributor.id)
  ]);
  if (deletion?.deletionScheduledAt && !deletion.deletionCanceledAt) {
    return { response: sponsorshipUnavailable() };
  }
  // Cash-out and eligible CloseAccount protect contributor-owned balances and rent, so they
  // are sponsored in Active and in Read-Only Archive alike; Archive adds the frozen budget.
  const decision = evaluateWorkspaceOperation({
    role: "contributor",
    entitlement: state.entitlement,
    request: { kind: "sponsored", operation: family }
  });
  if (!decision.allowed || !decision.sponsorship) {
    return { response: sponsorshipUnavailable() };
  }
  const config = loadPayloreConfig();
  if (!config.PAYLORE_WRAPPED_USDC_MINT) {
    return { response: NextResponse.json({ error: "sponsored_relay_unavailable" }, { status: 503 }) };
  }
  const gasTank = await getWorkspaceGasTankSnapshot(context.db, workspaceId);
  if (!gasTank) {
    return { response: sponsorshipUnavailable() };
  }
  const [tokenAccountAddress] = await findAssociatedTokenPda({
    mint: address(config.PAYLORE_WRAPPED_USDC_MINT),
    owner: address(context.session.walletAddress),
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  return {
    config,
    gasTank,
    tokenAccountAddress,
    feePayerAddress: gasTank.address,
    accountReady: account?.status === "ready" &&
      account.ownerWalletAddress === context.session.walletAddress &&
      account.tokenAccountAddress === tokenAccountAddress,
    entitlement: state.entitlement as WorkspaceEntitlement
  };
}

function readFinalizedTransactionError(value: unknown): { found: boolean; error: unknown } {
  if (value === null || typeof value !== "object") return { found: false, error: null };
  const meta = (value as Record<string, unknown>).meta;
  if (meta === null || typeof meta !== "object" || !("err" in meta)) {
    return { found: false, error: null };
  }
  return { found: true, error: (meta as Record<string, unknown>).err };
}

/** Releases a reservation only after status history and finalized transaction lookup agree it is absent. */
async function reconcilePreparedOperations(
  db: Database,
  workspaceId: string,
  family: ContributorSponsoredFamily,
  ownerAddress: string
): Promise<void> {
  const operations = await listPreparedGasTankOperationsForOwner(db, workspaceId, family, ownerAddress);
  for (const operation of operations) {
    const signature = operation.transactionSignature;
    if (!signature) continue;

    const statuses = await readSolanaRpc<{
      value: Array<{ confirmationStatus?: string | null; err?: unknown } | null>
    }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
    const status = Array.isArray(statuses.value) ? statuses.value[0] ?? null : null;
    if (status?.confirmationStatus === "finalized" && status.err === null) {
      await updateGasTankOperationAttempt(db, {
        workspaceId,
        operationId: operation.id,
        status: "finalized",
        transactionSignature: signature,
        feeLamports: operation.feeLamports,
        expectedUpdatedAt: operation.updatedAt
      });
      continue;
    }
    if (status?.confirmationStatus === "finalized" && status.err !== null) {
      await updateGasTankOperationAttempt(db, {
        workspaceId,
        operationId: operation.id,
        status: "failed",
        transactionSignature: signature,
        feeLamports: operation.feeLamports,
        failureCode: "finalized_chain_failure",
        expectedUpdatedAt: operation.updatedAt
      });
      continue;
    }
    if (status !== null) continue;

    const transaction = await readSolanaRpc<unknown>("getTransaction", [
      signature,
      { commitment: "finalized", maxSupportedTransactionVersion: 0 }
    ]);
    const finalResult = readFinalizedTransactionError(transaction);
    if (finalResult.found) {
      await updateGasTankOperationAttempt(db, {
        workspaceId,
        operationId: operation.id,
        status: finalResult.error === null ? "finalized" : "failed",
        transactionSignature: signature,
        feeLamports: operation.feeLamports,
        ...(finalResult.error === null ? {} : { failureCode: "finalized_chain_failure" }),
        expectedUpdatedAt: operation.updatedAt
      });
      continue;
    }
    if (transaction !== null) continue;

    const operationData = operation.operationData !== null &&
      typeof operation.operationData === "object" &&
      !Array.isArray(operation.operationData)
      ? operation.operationData as Record<string, unknown>
      : {};
    const recentBlockhash = typeof operationData.recentBlockhash === "string"
      ? operationData.recentBlockhash
      : null;
    if (!recentBlockhash) continue;

    const validity = await readSolanaRpc<{ value: boolean }>("isBlockhashValid", [
      recentBlockhash,
      { commitment: "confirmed" }
    ]);
    if (validity.value !== false) continue;

    await updateGasTankOperationAttempt(db, {
      workspaceId,
      operationId: operation.id,
      status: "cancelled",
      transactionSignature: signature,
      feeLamports: operation.feeLamports,
      failureCode: "recent_blockhash_expired",
      expectedUpdatedAt: operation.updatedAt
    });
  }
}

/** Whether the frozen Archive budget can still cover `lamports` of fee and rent. Unknown means no. */
async function archiveBudgetCanCover(db: Database, workspaceId: string, lamports: bigint): Promise<boolean> {
  const remaining = await readArchiveBudgetRemaining(db, workspaceId);
  return remaining !== null && remaining >= lamports;
}

/** What the contributor is told when a cash-out step is refused before anything was signed. */
function cashOutRefusalResponse(code: CashOutAdmissionError["code"]): NextResponse {
  switch (code) {
    case "cash_out_operation_key_required":
      return NextResponse.json({ error: "invalid_sponsorship_request" }, { status: 400 });
    case "cash_out_withdraw_in_progress":
      // The earlier withdrawal may still land, so the caller waits and never starts another.
      return NextResponse.json(PENDING_BODY, { status: 409 });
    case "cash_out_operation_settled":
    case "cash_out_proof_account_conflict":
      return NextResponse.json({ error: "sponsored_relay_conflict" }, { status: 409 });
  }
}

/** Longest a settlement may delay a response; the scheduled reconciler finishes anything left. */
const PARENT_SETTLEMENT_BUDGET_MS = 6_000;

async function settleCashOutParent(
  db: Database,
  input: {
    family: ContributorSponsoredFamily;
    workspaceId: string;
    ownerAddress: string;
    operationKey: string | null;
  }
): Promise<void> {
  if (input.family !== "contributor_cash_out" || !input.operationKey) return;
  const operationKey = input.operationKey;
  const settle = async () => {
    const operation = await getGasTankCashOutOperationByKey(db, {
      workspaceId: input.workspaceId,
      ownerAddress: input.ownerAddress,
      operationKey
    });
    if (!operation) return;
    await settleCashOutOperation(db, readSolanaRpc, {
      workspaceId: input.workspaceId,
      operationId: operation.id
    });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settle(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, PARENT_SETTLEMENT_BUDGET_MS); })
    ]);
  } catch (error) {
    logServerFailure("sponsored_contributor_relay_cash_out_settlement_failed", error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Preflight: is Gas Tank sponsorship available for this contributor and family right now? Any
 * refusal is the neutral one, so the caller can offer the contributor's own wallet (cash-out)
 * or the "contact your administrator" message (CloseAccount) without learning why.
 */
export async function handleContributorRelayGet(
  params: ContributorRelayParams,
  family: ContributorSponsoredFamily
): Promise<Response> {
  const { workspaceId } = await params;
  const context = await contributorContext(workspaceId);
  if ("response" in context) return context.response!;
  try {
    await reconcilePreparedOperations(context.db, workspaceId, family, context.session.walletAddress);
    const policy = await currentPolicy(workspaceId, context, family);
    if ("response" in policy) return policy.response!;
    if (!policy.accountReady) {
      return NextResponse.json({ error: "contributor_confidential_account_not_ready" }, { status: 409 });
    }
    if (
      family === "confidential_account_close" &&
      await hasOpenContributorPayrollAllocations(context.db, workspaceId, context.contributor.id)
    ) {
      return NextResponse.json({ error: "confidential_account_close_not_eligible" }, { status: 409 });
    }
    const admissionCost = FAMILY_SETTINGS[family].admissionCostLamports;
    if (BigInt(policy.gasTank.balanceLamports) < admissionCost) {
      return sponsorshipUnavailable();
    }
    if (policy.entitlement === "archive" && !(await archiveBudgetCanCover(context.db, workspaceId, admissionCost))) {
      return sponsorshipUnavailable();
    }
    return NextResponse.json({
      feePayerAddress: policy.feePayerAddress,
      mintAddress: policy.config.PAYLORE_WRAPPED_USDC_MINT
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logServerFailure("sponsored_contributor_relay_policy_failed", error);
    return NextResponse.json({ error: "sponsored_relay_unavailable" }, { status: 503 });
  }
}

/** Admits one contributor-signed transaction, adds the Gas Tank signature and submits it. */
export async function handleContributorRelayPost(
  request: Request,
  params: ContributorRelayParams,
  family: ContributorSponsoredFamily
): Promise<Response> {
  let operation: { id: string; updatedAt: Date } | null = null;
  try {
    assertSameOrigin(request);
    const contentLength = request.headers.get("content-length");
    if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    let body: unknown;
    try { body = JSON.parse(text); } catch {
      return NextResponse.json({ error: "invalid_sponsorship_request" }, { status: 400 });
    }
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "invalid_sponsorship_request" }, { status: 400 });
    }

    const { workspaceId } = await params;
    const context = await contributorContext(workspaceId);
    if ("response" in context) return context.response!;
    const policy = await currentPolicy(workspaceId, context, family);
    if ("response" in policy) return policy.response!;
    await reconcilePreparedOperations(context.db, workspaceId, family, context.session.walletAddress);

    const ownerAddress = context.session.walletAddress;
    const mintAddress = policy.config.PAYLORE_WRAPPED_USDC_MINT!;
    const unwrap = family === "contributor_cash_out"
      ? await deriveUnwrapExpectation(policy.config, ownerAddress)
      : undefined;
    let actions: ReadonlySet<ContributorSponsoredAction> = new Set();
    let proofCreations: ReturnType<typeof listContributorProofAccountCreations> = [];
    const since = new Date(Date.now() - idempotencyWindowMs);
    const inspected = await inspectSponsoredConfidentialSetupTransaction({
      transactionBase64: parsed.data.transactionBase64,
      ownerAddress,
      mintAddress,
      tokenAccountAddress: policy.tokenAccountAddress,
      token2022ProgramAddress: TOKEN_2022_PROGRAM_ADDRESS,
      gasTankAddress: policy.gasTank.address,
      balanceLamports: policy.gasTank.balanceLamports,
      deferCostCheck: true,
      maxReservedRentLamports: MAX_CONTRIBUTOR_SPONSORED_RENT_PER_TRANSACTION_LAMPORTS,
      assertMessage: (message) => {
        const checked = assertAllowedContributorSponsoredMessage({
          family,
          message,
          feePayerAddress: policy.gasTank.address,
          ownerAddress,
          mintAddress,
          tokenAccountAddress: policy.tokenAccountAddress,
          token2022ProgramAddress: TOKEN_2022_PROGRAM_ADDRESS,
          unwrap
        });
        actions = checked.actions;
        // The temporary accounts this transaction makes the Gas Tank fund. Only cash-out keeps
        // them across transactions; the close family creates and closes its own atomically.
        proofCreations = family === "contributor_cash_out"
          ? listContributorProofAccountCreations(message, policy.gasTank.address)
          : [];
        return { reservedRentLamports: checked.reservedRentLamports };
      }
    });
    const digest = createHash("sha256")
      .update(workspaceId)
      .update("\0")
      .update(ownerAddress)
      .update("\0")
      .update(family)
      .update("\0")
      .update(inspected.messageBytes)
      .digest("hex");
    const idempotencyKey = `${FAMILY_SETTINGS[family].idempotencyPrefix}:${digest}`;
    // When the relay observes a step reach its final state, the parent cash-out is settled from
    // chain evidence too: the withdrawal's outcome, the proof accounts and any refund to credit.
    // This only speeds up what the scheduled reconciler would do; it never changes the response.
    const settleParent = () => settleCashOutParent(context.db, {
      family,
      workspaceId,
      ownerAddress,
      operationKey: parsed.data.operationKey ?? null
    });
    const existing = await getWorkspaceGasTankOperationByIdempotencyKey(
      context.db, workspaceId, idempotencyKey
    );
    if (existing?.requestDigest && existing.requestDigest !== digest) {
      return NextResponse.json({ error: "sponsored_relay_conflict" }, { status: 409 });
    }
    if (existing?.status === "cancelled" && existing.failureCode === "recent_blockhash_expired") {
      return NextResponse.json({
        error: "sponsored_relay_blockhash_expired",
        action: "prepare_fresh_transaction"
      }, { status: 409 });
    }
    if (existing?.status === "finalized" && existing.transactionSignature) {
      await settleParent();
      return NextResponse.json({ signature: existing.transactionSignature, status: "finalized" });
    }
    if (existing?.status === "failed" && existing.failureCode === "finalized_chain_failure") {
      await settleParent();
      return NextResponse.json({ error: "sponsored_relay_transaction_failed" }, { status: 409 });
    }
    if (existing?.status === "prepared" && existing.transactionSignature) {
      const statuses = await readSolanaRpc<{
        value: Array<{ confirmationStatus?: string | null; err?: unknown } | null>
      }>("getSignatureStatuses", [[existing.transactionSignature], { searchTransactionHistory: true }]);
      const status = Array.isArray(statuses.value) ? statuses.value[0] ?? null : null;
      if (status?.confirmationStatus === "finalized" && status.err === null) {
        await updateGasTankOperationAttempt(context.db, {
          workspaceId, operationId: existing.id, status: "finalized",
          transactionSignature: existing.transactionSignature,
          feeLamports: existing.feeLamports,
          expectedUpdatedAt: existing.updatedAt
        });
        await settleParent();
        return NextResponse.json({ signature: existing.transactionSignature, status: "finalized" });
      }
      if (status?.confirmationStatus === "finalized" && status.err !== null) {
        const failed = await updateGasTankOperationAttempt(context.db, {
          workspaceId, operationId: existing.id, status: "failed",
          transactionSignature: existing.transactionSignature,
          feeLamports: existing.feeLamports,
          failureCode: "finalized_chain_failure",
          expectedUpdatedAt: existing.updatedAt
        });
        await settleParent();
        return failed
          ? NextResponse.json({ error: "sponsored_relay_transaction_failed" }, { status: 409 })
          : NextResponse.json({ signature: existing.transactionSignature, status: "pending", ...PENDING_BODY }, { status: 202 });
      }
      if (status === null) {
        const transaction = await readSolanaRpc<unknown>("getTransaction", [
          existing.transactionSignature,
          { commitment: "finalized", maxSupportedTransactionVersion: 0 }
        ]);
        const finalResult = readFinalizedTransactionError(transaction);
        if (finalResult.found) {
          const updated = await updateGasTankOperationAttempt(context.db, {
            workspaceId,
            operationId: existing.id,
            status: finalResult.error === null ? "finalized" : "failed",
            transactionSignature: existing.transactionSignature,
            feeLamports: existing.feeLamports,
            ...(finalResult.error === null ? {} : { failureCode: "finalized_chain_failure" }),
            expectedUpdatedAt: existing.updatedAt
          });
          if (updated && finalResult.error === null) {
            await settleParent();
            return NextResponse.json({ signature: existing.transactionSignature, status: "finalized" });
          }
          if (updated && finalResult.error !== null) {
            await settleParent();
            return NextResponse.json({ error: "sponsored_relay_transaction_failed" }, { status: 409 });
          }
        }
        if (transaction === null) {
          const validity = await readSolanaRpc<{ value: boolean }>("isBlockhashValid", [
            inspected.recentBlockhash,
            { commitment: "confirmed" }
          ]);
          if (validity.value === false) {
            const cancelled = await updateGasTankOperationAttempt(context.db, {
              workspaceId,
              operationId: existing.id,
              status: "cancelled",
              transactionSignature: existing.transactionSignature,
              feeLamports: existing.feeLamports,
              failureCode: "recent_blockhash_expired",
              expectedUpdatedAt: existing.updatedAt
            });
            return cancelled
              ? NextResponse.json({
                  error: "sponsored_relay_blockhash_expired",
                  action: "prepare_fresh_transaction"
                }, { status: 409 })
              : NextResponse.json({ signature: existing.transactionSignature, status: "pending", ...PENDING_BODY }, { status: 202 });
          }
        }
      }
      return NextResponse.json({ signature: existing.transactionSignature, status: "pending", ...PENDING_BODY }, { status: 202 });
    }
    if (existing?.status === "preparing") {
      return NextResponse.json(PENDING_BODY, { status: 409 });
    }

    // From here on a new operation would start, so the contributor must still be eligible.
    if (!policy.accountReady) {
      return NextResponse.json({ error: "contributor_confidential_account_not_ready" }, { status: 409 });
    }
    if (
      family === "confidential_account_close" &&
      await hasOpenContributorPayrollAllocations(context.db, workspaceId, context.contributor.id)
    ) {
      return NextResponse.json({ error: "confidential_account_close_not_eligible" }, { status: 409 });
    }
    if (inspected.feeLamports === null) {
      return NextResponse.json({ error: "sponsored_fee_unavailable" }, { status: 409 });
    }
    const feeLamports = inspected.feeLamports;
    assertSponsoredCost({
      transactionBytes: inspected.transactionBytes,
      feeLamports,
      rentLamports: inspected.reservedRentLamports,
      balanceLamports: BigInt(policy.gasTank.balanceLamports)
    });
    // The Gas Tank funds a contributor's Circle-USDC account at most once: the contributor owns it
    // and can close it and keep its rent. An earlier sponsored creation that may still land means
    // wait, and one that already finalized means this creation is the contributor's own to fund.
    // Both are refused here, before anything is reserved or signed.
    if (actions.has("create_destination_account")) {
      const earlier = await findSponsoredCircleAccountCreation(context.db, workspaceId, ownerAddress);
      if (earlier === "in_flight") return NextResponse.json(PENDING_BODY, { status: 409 });
      if (earlier === "paid") return sponsorshipUnavailable();
    }
    // A cash-out step that funds proof accounts or moves the withdrawal belongs to a durable
    // parent operation. Refused here, before anything is reserved or signed.
    const cashOutFacts = {
      workspaceId,
      ownerAddress,
      operationKey: parsed.data.operationKey ?? null,
      gasTankAddress: policy.gasTank.address,
      creations: proofCreations,
      withdraw: actions.has("withdraw")
    };
    const admission = await checkCashOutAdmission(context.db, cashOutFacts);
    if (admission.status === "refused") {
      return cashOutRefusalResponse(admission.code);
    }

    const reservedRentLamports = String(inspected.reservedRentLamports);
    const operationData = {
      ownerAddress,
      mintAddress,
      tokenAccountAddress: policy.tokenAccountAddress,
      recentBlockhash: inspected.recentBlockhash,
      reservedRentLamports,
      actions: [...actions].sort()
    };
    const started = await beginGasTankOperationAttempt(context.db, {
      workspaceId,
      idempotencyKey,
      operationType: family,
      requestDigest: digest,
      reservedFeeLamports: String(feeLamports),
      availableBalanceLamports: policy.gasTank.balanceLamports,
      since,
      operationData
    });
    if (started.status !== "started" || !started.operation) {
      // A low Gas Tank is administration information, so the contributor gets the
      // same neutral answer as any other sponsorship refusal.
      return started.status === "gas_tank_insufficient_balance"
        ? sponsorshipUnavailable()
        : NextResponse.json({ error: "sponsored_relay_conflict" }, { status: 409 });
    }
    operation = { id: started.operation.id, updatedAt: started.operation.updatedAt };
    // Read-Only Archive spends only from the frozen sponsor budget. The fee and any
    // temporary account rent are reserved against it before the Gas Tank signs, and
    // the Gas Tank signature is bound to that reservation before anything is sent.
    let archiveReservation: ArchiveSponsorReservation | null = null;
    if (policy.entitlement === "archive") {
      archiveReservation = await reserveArchiveSponsorSpend(context.db, {
        workspaceId,
        operationType: family,
        idempotencyKey: archiveReservationKey(idempotencyKey, inspected.messageBytes),
        feeLamports,
        rentLamports: inspected.reservedRentLamports,
        recentBlockhash: inspected.recentBlockhash
      });
    }
    // Every proof account the Gas Tank is about to fund is recorded, with its payer, owner
    // program, close authority and refund destination, before the Gas Tank signs.
    const cashOut: CashOutRegistration | null = await registerCashOutTransaction(context.db, {
      ...cashOutFacts,
      recentBlockhash: inspected.recentBlockhash
    });
    const submitted = await withWorkspaceGasTankKey(
      context.db,
      workspaceId,
      (privateKey) => submitSponsoredConfidentialSetupTransaction({
        transaction: inspected.transaction,
        gasTankAddress: policy.gasTank.address,
        gasTankPrivateKey: privateKey,
        feeLamports,
        onSigned: async (signature) => {
          if (archiveReservation) {
            await bindArchiveSponsorSignature(context.db, archiveReservation, signature);
          }
          if (cashOut) {
            await bindCashOutTransactionSignature(context.db, {
              workspaceId,
              registration: cashOut,
              signature,
              recentBlockhash: inspected.recentBlockhash
            });
          }
        }
      })
    );
    const persisted = await updateGasTankOperationAttempt(context.db, {
      workspaceId,
      operationId: operation.id,
      status: "prepared",
      transactionSignature: submitted.signature,
      feeLamports: submitted.feeLamports,
      operationData,
      expectedUpdatedAt: operation.updatedAt
    });
    if (!persisted) {
      return NextResponse.json({ signature: submitted.signature, status: "pending", ...PENDING_BODY }, { status: 202 });
    }
    return NextResponse.json({ signature: submitted.signature, status: "submitted" });
  } catch (error) {
    if (operation) {
      await updateGasTankOperationAttempt(
        getDatabase(),
        {
          workspaceId: (await params).workspaceId,
          operationId: operation.id,
          status: "failed",
          failureCode: error instanceof GasTankSponsorshipPolicyError ||
            error instanceof ArchiveSponsorBudgetError ||
            error instanceof CashOutAdmissionError
            ? error.code
            : "sponsored_relay_failed",
          expectedUpdatedAt: operation.updatedAt
        }
      ).catch(() => undefined);
    }
    if (error instanceof RequestSecurityError) {
      return NextResponse.json({ error: "request_not_allowed" }, { status: 403 });
    }
    if (error instanceof ArchiveSponsorBudgetError) {
      // The frozen budget cannot cover this spend. The reservation happens before the
      // Gas Tank signs, so nothing was sent; the contributor gets the neutral answer.
      logServerFailure("sponsored_contributor_relay_archive_budget_refused", error);
      return sponsorshipUnavailable();
    }
    if (error instanceof CashOutAdmissionError) {
      return cashOutRefusalResponse(error.code);
    }
    if (error instanceof GasTankSponsorshipPolicyError && error.code === "gas_tank_insufficient_balance") {
      return sponsorshipUnavailable();
    }
    if (error instanceof GasTankSponsorshipPolicyError) {
      const status = error.code.includes("owner_signature") ? 403
        : error.code.includes("encoding_invalid") ? 400 : 409;
      console.error(JSON.stringify({
        event: "sponsored_contributor_relay_policy_rejected",
        family,
        code: error.code,
        ...(error.detail ? { detail: error.detail } : {})
      }));
      // Policy codes are non-sensitive identifiers; returning them lets the caller see
      // the actual reason instead of a generic failure.
      return NextResponse.json({ error: error.code }, { status });
    }
    logServerFailure("sponsored_contributor_relay_failed", error);
    return NextResponse.json({ error: "sponsored_relay_unavailable" }, { status: 503 });
  }
}

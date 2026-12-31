import "server-only";

import { createHash } from "node:crypto";
import {
  AccountRole, addSignersToTransactionMessage, address, blockhash, createKeyPairSignerFromBytes, type createSolanaRpc,
  createTransactionMessage,
  createTransactionPlanner, fetchEncodedAccount, getAddressEncoder,
  getBase64EncodedWireTransaction, getProgramDerivedAddress, isSome,
  partiallySignTransactionMessageWithSigners,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  nonDivisibleSequentialInstructionPlan, singleInstructionPlan, type Instruction, type InstructionPlan, type Signature
} from "@solana/kit";
import {
  fetchMint, fetchToken, findAssociatedTokenPda, getConfidentialDepositInstruction,
  TOKEN_2022_PROGRAM_ADDRESS
} from "@solana-program/token-2022";
import {
  deriveConfidentialKeys, fetchConfidentialTransferBalance,
  getApplyConfidentialPendingBalanceInstructionFromToken,
  getConfidentialTransferInstructionPlan, getCreateConfidentialTransferAccountInstructionPlan
} from "@solana-program/token-2022/confidential";
import { AeKey, ElGamalKeypair, ElGamalSecretKey } from "@solana/zk-sdk/bundler";
import {
  appendPayrollSettlementContextSignature, attachPayrollSettlementSignature,
  beginPayrollSettlementAttempt, clearPayrollSettlementProofContexts,
  attachPayrollClaimEscrowFundingSignature, beginPayrollClaimEscrowFunding,
  getContributorConfidentialAccount, getPayrollClaimCreationEvidence, getPayrollClaimEscrow,
  getWorkspacePayrollRun, getWorkspaceReserve, preparePayrollClaimEscrowFundingAttempt,
  recordVerifiedPayrollClaimEscrowFunding,
  recordVerifiedPayrollClaimSettlement, releaseFailedPayrollSettlementAttempt,
  releaseUnsubmittedPayrollSettlementAttempt, resetFailedPayrollClaimEscrowFunding,
  setPayrollSettlementProofContexts, updatePendingPayrollSettlementBalanceSnapshot,
  type Database
} from "@paylore/database";
import { loadPayloreConfig } from "../config";
import { withWorkspaceReserveKey } from "../reserve";
import { withWorkspaceGasTankKey } from "../gas-tank";
import { createBudgetedGasTankSigner } from "../archive-sponsor-budget";
import { logServerFailure, logServerRejection } from "../server-error-log";
import { verifyPayrollClaimTransaction } from "./payroll-program-verification";
import { PayrollClaimVerificationError } from "./payroll-claim-verification-error";
import {
  bindSettlementPendingStateToConfidentialTransfer, classifyPersistedSignature, classifyTransactionFinality,
  getProofContextAddresses, isOrphanedAttempt, latestRecordedAt, matchesConfiguredReserveState,
  matchesExactConfidentialDebit
} from "./payroll-confidential-settlement-policy";
import { closeProofContexts, proofContextsReady } from "./proof-context-accounts";
import { executeTransactionPlanSequentially } from "./sequential-plan-execution";
import { isPreflightRejection } from "../../components/workspace/transaction-plan-outcome";
import { reconcileFinalizedSettlement } from "./payroll-settlement-reconciliation";
import { derivePayrollAmountCommitmentMaterial } from "./payroll-amount-commitment";
import {
  advanceConfidentialSequence,
  assertConfidentialStepAllowed,
  createConfidentialSequenceProgress
} from "../../components/workspace/confidential-operation-sequence";
import { createServerSolanaRpc } from "./bounded-rpc";
import { configuredRpcEndpoint } from "./rpc-configured";
import { remainingFinalityMs, withRequestFinalityBudget } from "./request-finality-budget";

// Synchronous Netlify functions stop at 60 seconds. Every finality wait in a
// request draws on one shared budget (see request-finality-budget.ts), so a
// slower finality is returned as the existing resumable "pending" state and
// continued from its persisted signature instead of the platform cutting the
// response off.
const INSTRUCTIONS_SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const encoder = new TextEncoder();

type Token = Awaited<ReturnType<typeof fetchToken>>["data"];
type Mint = Awaited<ReturnType<typeof fetchMint>>["data"];
type DerivedKeys = Awaited<ReturnType<typeof deriveConfidentialKeys>>;
type Finality = "finalized" | "failed" | "pending";

export type PayrollSettlementResult = {
  status: "claimed" | "already_settled" | "pending" | "retry_ready" | "workspace_busy" | "state_conflict";
  signature?: string;
  amountBaseUnits?: string;
  proofDurationMs?: number;
  warning?: "proof_context_cleanup_pending";
  /** Why a claim that is not settled has not finished, when its escrow funding was the step that stopped. */
  stage?: PayrollClaimEscrowFundingStage;
};

/**
 * Why a funding request did not finish. Reported with every non-funded result so
 * the administrator, the page, and the server log can say what is outstanding
 * instead of a bare "pending".
 *
 * `proof_cleanup_pending` and `lock_release_pending` describe a funding whose
 * transfer is verified and recorded. The two `rollback_*` stages describe an
 * attempt that stopped before any transfer, where no funds moved; reporting those
 * as "the escrow is funded" told the administrator something false.
 */
export type PayrollClaimEscrowFundingStage =
  | "claim_settlement_in_progress"
  | "funding_in_progress"
  | "proof_setup_unconfirmed"
  | "transfer_unconfirmed"
  | "transfer_outcome_unknown"
  | "balances_unverified"
  | "proof_cleanup_pending"
  | "lock_release_pending"
  | "rollback_cleanup_pending"
  | "rollback_release_pending";

export type PayrollClaimEscrowFundingResult = {
  status: "funded" | "pending" | "retry_ready" | "workspace_busy";
  signature?: string;
  warning?: "proof_context_cleanup_pending";
  stage?: PayrollClaimEscrowFundingStage;
};

export class PayrollConfidentialSettlementError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
    this.name = "PayrollConfidentialSettlementError";
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function discriminator(value: string): Uint8Array {
  return createHash("sha256").update(value).digest().subarray(0, 8);
}
function sameBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
function decodeBase58(value: string): Uint8Array {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let decoded = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("Finalized instruction data is malformed.");
    decoded = decoded * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (decoded > 0n) { bytes.unshift(Number(decoded & 255n)); decoded >>= 8n; }
  for (const char of value) { if (char !== "1") break; bytes.unshift(0); }
  return Uint8Array.from(bytes);
}
function decodeAccountData(value: unknown): Buffer | null {
  if (!Array.isArray(value) || typeof value[0] !== "string" || value[1] !== "base64") return null;
  const bytes = Buffer.from(value[0], "base64");
  return bytes.toString("base64") === value[0] ? bytes : null;
}
function extensions(token: Token | Mint): readonly { __kind: string }[] {
  return isSome(token.extensions) ? token.extensions.value : [];
}
function confidentialExtension(token: Token): Record<string, unknown> | null {
  const item = extensions(token).find((value) => value.__kind === "ConfidentialTransferAccount");
  return item ? item as unknown as Record<string, unknown> : null;
}
function assertConfidentialAccount(token: Token, owner: string, mint: string, code: string): void {
  const extension = confidentialExtension(token);
  if (token.owner !== owner || token.mint !== mint || !extension ||
      extension.approved !== true || extension.allowConfidentialCredits !== true) {
    throw new PayrollConfidentialSettlementError(code, 409);
  }
}
function rpcEndpoint(): string {
  return configuredRpcEndpoint();
}
async function executePlan(
  rpc: ReturnType<typeof createSolanaRpc>,
  feePayer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>,
  plan: InstructionPlan,
  submitted?: (signature: string) => Promise<void>,
  additionalSigners: readonly Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>[] = []
): Promise<{ successful: boolean; pending: boolean; signatures: string[]; trackingFailed: boolean }> {
  const planner = createTransactionPlanner({
    createTransactionMessage: () =>
      setTransactionMessageFeePayerSigner(feePayer, createTransactionMessage({ version: 0 })),
    onTransactionMessageUpdated: async (message) => {
      const latest = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      return setTransactionMessageLifetimeUsingBlockhash({
        blockhash: blockhash(latest.value.blockhash),
        lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight)
      }, message);
    }
  });
  const planned = await planner(plan);
  // Steps run in plan order (create a proof account, then verify into it) and the
  // whole plan is settled to finality before this returns; see the runner.
  return executeTransactionPlanSequentially({
    rpc, plan: planned, timeoutMs: remainingFinalityMs(), onSubmitted: submitted,
    prepare: async (message) => {
      const signed = await partiallySignTransactionMessageWithSigners(
        addSignersToTransactionMessage([feePayer, ...additionalSigners], message)
      );
      return { wire: getBase64EncodedWireTransaction(signed) };
    }
  });
}
type KeySigner = Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>;

/**
 * Closes the proof contexts of one confidential transfer. The Gas Tank pays for
 * and owns those contexts, and only a context's recorded authority may close it,
 * so the authority is read from each account. The Gas Tank is always the fee
 * payer: the reserve authority holds no SOL.
 */
export async function cleanupProofContexts(
  db: Database,
  rpc: ReturnType<typeof createSolanaRpc>,
  signer: KeySigner,
  gasSigner: KeySigner,
  input: { workspaceId: string; runId: string; allocationId: string; addresses: string[] }
): Promise<boolean> {
  const resolved = await closeProofContexts({
    rpc, addresses: input.addresses, gasSigner, signer,
    close: async (instruction) => {
      const result = await executePlan(rpc, gasSigner, singleInstructionPlan(instruction), undefined, [signer]);
      return result.successful && !result.pending && !result.trackingFailed;
    },
    onLeftover: (leftover, reason) => logServerRejection("payroll_proof_context_left_on_chain", reason, 200, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, address: leftover
    })
  });
  // Durable tracking is retained unless every known context is absent, closed, or a recorded leftover.
  return resolved ? clearPayrollSettlementProofContexts(db, input) : false;
}

/**
 * Ensures the program's WorkspaceReserveState matches this reserve. The program
 * treats an identical configuration as a no-op, so an already matching state is
 * not re-sent: that transaction cost a finality wait on every request and, with
 * the proof steps, pushed funding past the platform's time limit.
 */
async function ensureReserveProgramConfigured(input: {
  rpc: ReturnType<typeof createSolanaRpc>;
  gasSigner: KeySigner;
  signer: KeySigner;
  programId: string; authority: string; workspace: string; reserveState: string;
  reserveToken: string; mint: string;
}): Promise<void> {
  try {
    const encoder32 = getAddressEncoder();
    const encoded = await fetchEncodedAccount(input.rpc, address(input.reserveState));
    if (encoded.exists && (encoded.programAddress ?? object(encoded)?.owner) === input.programId &&
        matchesConfiguredReserveState(object(encoded)?.data, {
          workspace: new Uint8Array(encoder32.encode(address(input.workspace))),
          reserveAuthority: new Uint8Array(encoder32.encode(address(input.signer.address))),
          reserveToken: new Uint8Array(encoder32.encode(address(input.reserveToken))),
          mint: new Uint8Array(encoder32.encode(address(input.mint)))
        })) return;
  } catch {
    // An unreadable state falls through to the idempotent configuration below.
  }
  const configured = await executePlan(input.rpc, input.gasSigner, singleInstructionPlan(configureReserveInstruction({
    programId: input.programId, authority: input.authority, workspace: input.workspace,
    reserveState: input.reserveState, payer: input.gasSigner.address,
    reserveAuthority: input.signer.address, reserveToken: input.reserveToken, mint: input.mint
  })), undefined, [input.signer]);
  if (!configured.successful || configured.pending || configured.trackingFailed) {
    throw new PayrollConfidentialSettlementError("reserve_program_configuration_failed", 503);
  }
}
export async function proofSetupFinality(
  rpc: ReturnType<typeof createSolanaRpc>,
  signatures: string[],
  /** When the signatures were last written, so a dropped one can be told from a slow one. */
  recordedAt?: Date | null
): Promise<Finality> {
  if (signatures.length === 0) return "pending";
  try {
    for (const value of signatures) {
      const status = (await rpc.getSignatureStatuses([value as Signature], { searchTransactionHistory: true }).send()).value[0];
      // A setup transaction the cluster never saw, long after its blockhash expired, can
      // never land: it is a failed setup, not one that is still pending.
      const persisted = classifyPersistedSignature(status, recordedAt);
      const finality: Finality = persisted === "dropped" ? "failed" : persisted;
      if (finality !== "finalized") return finality;
    }
    return "finalized";
  } catch {
    return "pending";
  }
}
async function readReserveBalance(
  rpc: ReturnType<typeof createSolanaRpc>, tokenAddress: string, secret: ElGamalSecretKey, aesKey: AeKey
) {
  const [token, confidential] = await Promise.all([
    fetchToken(rpc, address(tokenAddress)),
    fetchConfidentialTransferBalance({ token: address(tokenAddress), rpc, elgamalSecretKey: secret, aesKey })
  ]);
  return { token: token.data, confidential };
}
async function ensureReserveConfidentialAccount(input: {
  rpc: ReturnType<typeof createSolanaRpc>;
  signer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>;
  mint: string;
  mintAccount: Mint;
  tokenAddress: string;
  elgamal: ElGamalKeypair;
  aesKey: AeKey;
}): Promise<Token> {
  const encoded = await fetchEncodedAccount(input.rpc, address(input.tokenAddress));
  const existing = encoded.exists ? (await fetchToken(input.rpc, address(input.tokenAddress))).data : null;
  if (!existing || !confidentialExtension(existing)) {
    const extension = extensions(input.mintAccount).find(
      (value) => value.__kind === "ConfidentialTransferMint"
    ) as unknown as { autoApproveNewAccounts?: boolean } | undefined;
    if (!extension) throw new PayrollConfidentialSettlementError("confidential_mint_unavailable", 503);
    if (extension.autoApproveNewAccounts !== true) {
      throw new PayrollConfidentialSettlementError("reserve_account_requires_mint_authority_approval", 409);
    }
    const plan = await getCreateConfidentialTransferAccountInstructionPlan({
      payer: input.signer, owner: input.signer, mint: address(input.mint), token: address(input.tokenAddress),
      rpc: input.rpc, elgamalKeypair: input.elgamal, aesKey: input.aesKey,
      includeConfidentialTransferFeeAmount: extensions(input.mintAccount).some((value) => value.__kind === "TransferFeeConfig")
    });
    const result = await executePlan(input.rpc, input.signer, plan);
    if (!result.successful || result.pending || result.trackingFailed) {
      throw new PayrollConfidentialSettlementError("reserve_confidential_account_setup_failed", 503);
    }
  }
  const token = (await fetchToken(input.rpc, address(input.tokenAddress))).data;
  assertConfidentialAccount(token, input.signer.address, input.mint, "reserve_confidential_account_not_ready");
  return token;
}
async function deriveWorkspaceReserve(input: { authority: string; workspaceId: string; programId: string }) {
  const seed = createHash("sha256").update("paylore:workspace:v1:" + input.workspaceId).digest();
  const [workspace] = await getProgramDerivedAddress({
    programAddress: address(input.programId),
    seeds: [encoder.encode("workspace"), getAddressEncoder().encode(address(input.authority)), seed]
  });
  const [reserveState] = await getProgramDerivedAddress({
    programAddress: address(input.programId), seeds: [encoder.encode("reserve"), getAddressEncoder().encode(workspace)]
  });
  return { workspace, reserveState };
}
function configureReserveInstruction(input: {
  programId: string; authority: string; workspace: string; reserveState: string;
  payer: string; reserveAuthority: string; reserveToken: string; mint: string;
}): Instruction {
  // Matches the deployed ConfigureWorkspaceReserve account order: the Gas Tank
  // payer signs (and pays rent) before reserve_state; the reserve only co-signs.
  return {
    programAddress: address(input.programId),
    accounts: [
      { address: address(input.authority), role: AccountRole.READONLY },
      { address: address(input.workspace), role: AccountRole.READONLY },
      { address: address(input.payer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(input.reserveState), role: AccountRole.WRITABLE },
      { address: address(input.reserveAuthority), role: AccountRole.READONLY_SIGNER },
      { address: address(input.reserveToken), role: AccountRole.READONLY },
      { address: address(input.mint), role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY }
    ],
    data: discriminator("global:configure_workspace_reserve")
  };
}
function markSettlementPendingInstruction(input: {
  programId: string; contributor: string; workspace: string; reserveState: string;
  reserveAuthority: string; reserveToken: string; mint: string; claim: string; escrowTokenAccount: string;
  destination: string; amountCommitmentContext: string;
}): Instruction {
  return {
    programAddress: address(input.programId),
    accounts: [
      { address: address(input.contributor), role: AccountRole.READONLY },
      { address: address(input.workspace), role: AccountRole.READONLY },
      { address: address(input.reserveState), role: AccountRole.WRITABLE },
      { address: address(input.reserveAuthority), role: AccountRole.READONLY_SIGNER },
      { address: address(input.reserveToken), role: AccountRole.READONLY },
      { address: address(input.mint), role: AccountRole.READONLY },
      { address: address(input.claim), role: AccountRole.WRITABLE },
      { address: address(input.escrowTokenAccount), role: AccountRole.WRITABLE },
      { address: address(input.destination), role: AccountRole.WRITABLE },
      { address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY },
      { address: address(input.amountCommitmentContext), role: AccountRole.READONLY }
    ],
    data: discriminator("global:mark_settlement_pending")
  };
}
function finalizeClaimedInstruction(input: {
  programId: string; contributor: string; workspace: string; reserveState: string;
  reserveAuthority: string; claim: string;
}): Instruction {
  return {
    programAddress: address(input.programId),
    accounts: [
      { address: address(input.contributor), role: AccountRole.READONLY },
      { address: address(input.workspace), role: AccountRole.READONLY },
      { address: address(input.reserveState), role: AccountRole.READONLY },
      { address: address(input.reserveAuthority), role: AccountRole.READONLY_SIGNER },
      { address: address(input.claim), role: AccountRole.WRITABLE },
      { address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY }
    ],
    data: discriminator("global:finalize_claimed")
  };
}
function keysOf(message: Record<string, unknown>): string[] {
  const values = Array.isArray(message.accountKeys) ? message.accountKeys : [];
  return values.map((value) => {
    if (typeof value === "string") return value;
    const pubkey = object(value)?.pubkey;
    return typeof pubkey === "string" ? pubkey : "";
  });
}
/**
 * Whether `key` signed the message. The Gas Tank is the fee payer (account
 * index 0) of every transaction the server sends; the Reserve authority signs
 * as an additional signer. Checking `keys[0]` for the Reserve authority
 * therefore rejected every real funding and settlement transaction.
 */
function signedByKey(message: Record<string, unknown>, key: string): boolean {
  const required = object(message.header)?.numRequiredSignatures;
  const values = Array.isArray(message.accountKeys) ? message.accountKeys : [];
  return values.some((value, index) => {
    const row = object(value);
    const pubkey = typeof value === "string" ? value : row?.pubkey;
    const isSigner = typeof row?.signer === "boolean"
      ? row.signer
      : typeof required === "number" && index < required;
    return pubkey === key && isSigner;
  });
}
function accountsOf(instruction: Record<string, unknown>, keys: string[]): string[] {
  return (Array.isArray(instruction.accounts) ? instruction.accounts : []).map((value) =>
    typeof value === "number" ? keys[value] ?? "" : typeof value === "string" ? value : ""
  );
}
function programOf(instruction: Record<string, unknown>, keys: string[]): string {
  if (typeof instruction.programId === "string") return instruction.programId;
  return typeof instruction.programIdIndex === "number" ? keys[instruction.programIdIndex] ?? "" : "";
}
type FinalizedClaimStatus = "unclaimed" | "settlement_pending" | "claimed" | "recovered";
type FinalizedClaimState = {
  status: FinalizedClaimStatus;
  escrowTokenAccount: string;
  escrowFunded: boolean;
};

async function readFinalizedClaimState(input: {
  rpc: ReturnType<typeof createSolanaRpc>;
  programId: string;
  workspace: string;
  contributor: string;
  claim: string;
  claimId: string;
  allocationCommitment: string;
  amountCommitment: string;
  escrowTokenAccount: string;
}): Promise<FinalizedClaimState> {
  if (!/^[0-9a-f]{64}$/i.test(input.claimId) ||
      !/^[0-9a-f]{64}$/i.test(input.allocationCommitment) ||
      !/^[0-9a-f]{64}$/i.test(input.amountCommitment)) {
    throw new PayrollConfidentialSettlementError("settlement_claim_commitment_invalid", 409);
  }
  const claimId = Uint8Array.from(input.claimId.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const commitment = Uint8Array.from(input.allocationCommitment.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const amountCommitment = Uint8Array.from(input.amountCommitment.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const escrowTokenAccount = getAddressEncoder().encode(address(input.escrowTokenAccount));
  const [derivedClaim, bump] = await getProgramDerivedAddress({
    programAddress: address(input.programId),
    seeds: [encoder.encode("claim"), getAddressEncoder().encode(address(input.workspace)),
      getAddressEncoder().encode(address(input.contributor)), claimId]
  });
  const response = await input.rpc.getAccountInfo(address(input.claim), {
    commitment: "finalized", encoding: "base64"
  }).send();
  const account = object(response.value);
  const data = decodeAccountData(account?.data);
  if (derivedClaim !== input.claim || !account || account.owner !== input.programId ||
      account.executable === true || !data || data.length !== 203 ||
      !sameBytes(data.subarray(0, 8), discriminator("account:ClaimState")) ||
      !sameBytes(data.subarray(8, 40), getAddressEncoder().encode(address(input.workspace))) ||
      !sameBytes(data.subarray(40, 72), getAddressEncoder().encode(address(input.contributor))) ||
      !sameBytes(data.subarray(72, 104), claimId) ||
      !sameBytes(data.subarray(104, 136), commitment) ||
      !sameBytes(data.subarray(136, 168), amountCommitment) ||
      !sameBytes(data.subarray(168, 200), escrowTokenAccount) ||
      data[200] > 1 || data[202] !== bump || data[201] > 3) {
    throw new PayrollConfidentialSettlementError("settlement_claim_state_not_verified", 409);
  }
  return {
    status: data[201] === 0 ? "unclaimed" : data[201] === 1 ? "claimed" : data[201] === 2 ? "recovered" : "settlement_pending",
    escrowTokenAccount: input.escrowTokenAccount,
    escrowFunded: data[200] === 1
  };
}

/**
 * Reads the finalized on-chain status of one payroll Claim PDA, checking that the
 * account is the program-derived Claim PDA bound to this workspace, contributor,
 * claim id, allocation commitment, amount commitment and escrow token account.
 * The Archive qualification check relies on it: after the paid-through boundary
 * only an allocation whose authoritative Claim PDA is still UNCLAIMED can keep
 * using Gas Tank sponsorship. Throws when the account cannot be verified.
 */
export async function readPayrollAllocationClaimStatus(input: {
  workspaceId: string;
  programId: string;
  authorityAddress: string;
  contributorAddress: string;
  claimAddress: string;
  claimId: string;
  allocationCommitment: string;
  amountCommitment: string;
  escrowTokenAccount: string;
}): Promise<FinalizedClaimStatus> {
  const { workspace } = await deriveWorkspaceReserve({
    authority: input.authorityAddress, workspaceId: input.workspaceId, programId: input.programId
  });
  const state = await readFinalizedClaimState({
    rpc: createServerSolanaRpc(rpcEndpoint()),
    programId: input.programId,
    workspace,
    contributor: input.contributorAddress,
    claim: input.claimAddress,
    claimId: input.claimId,
    allocationCommitment: input.allocationCommitment,
    amountCommitment: input.amountCommitment,
    escrowTokenAccount: input.escrowTokenAccount
  });
  return state.status;
}

async function verifyFinalizedSettlement(input: {
  rpc: ReturnType<typeof createSolanaRpc>; signature: string; programId: string; workspace: string;
  reserveState: string; reserveAuthority: string; reserveToken: string; contributor: string;
  destination: string; mint: string; claim: string; escrowTokenAccount: string; claimId: string; allocationCommitment: string;
  amountCommitment: string;
}): Promise<void> {
  const txResult = await input.rpc.getTransaction(input.signature as Signature, {
    encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0
  }).send();
  const tx = object(txResult);
  const meta = object(tx?.meta);
  const body = object(tx?.transaction);
  const message = object(body?.message);
  const signatures = body?.signatures;
  const keys = message ? keysOf(message) : [];
  const instructions = message?.instructions;
  if (!tx || !meta || meta.err !== null || (typeof tx.slot !== "number" && typeof tx.slot !== "bigint") ||
      !Array.isArray(signatures) || !signatures.includes(input.signature) ||
      !signedByKey(message!, input.reserveAuthority) || !Array.isArray(instructions)) {
    throw new PayrollConfidentialSettlementError("settlement_transaction_not_finalized", 409);
  }
  let transferIndex = -1;
  let markIndex = -1;
  let transferContext = "";
  let transfers = 0;
  let marks = 0;
  for (const [index, raw] of instructions.entries()) {
    const ix = object(raw);
    if (!ix) continue;
    const programId = programOf(ix, keys);
    const accounts = accountsOf(ix, keys);
    const data = typeof ix.data === "string" ? decodeBase58(ix.data) : null;
    if (programId === TOKEN_2022_PROGRAM_ADDRESS && data && data.length >= 2 && data[0] === 27 && data[1] === 7 &&
        accounts[0] === input.escrowTokenAccount && accounts[1] === input.mint && accounts[2] === input.destination) {
      transferIndex = index;
      transferContext = accounts[4] ?? "";
      transfers++;
    }
    if (programId === input.programId && data && sameBytes(data, discriminator("global:mark_settlement_pending")) &&
        accounts.length === 11 && accounts[0] === input.contributor && accounts[1] === input.workspace &&
        accounts[2] === input.reserveState && accounts[3] === input.reserveAuthority &&
        accounts[4] === input.reserveToken && accounts[5] === input.mint && accounts[6] === input.claim &&
        accounts[7] === input.escrowTokenAccount && accounts[8] === input.destination &&
        accounts[9] === INSTRUCTIONS_SYSVAR && accounts[10] === transferContext) {
      markIndex = index; marks++;
    }
  }
  if (transfers !== 1 || marks !== 1 || markIndex !== transferIndex + 1) {
    throw new PayrollConfidentialSettlementError("settlement_transfer_binding_invalid", 409);
  }
  if (!/^[0-9a-f]{64}$/i.test(input.claimId) ||
      !/^[0-9a-f]{64}$/i.test(input.allocationCommitment) ||
      !/^[0-9a-f]{64}$/i.test(input.amountCommitment)) {
    throw new PayrollConfidentialSettlementError("settlement_claim_commitment_invalid", 409);
  }
  const claimId = Uint8Array.from(input.claimId.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const commitment = Uint8Array.from(input.allocationCommitment.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const amountCommitment = Uint8Array.from(input.amountCommitment.match(/.{2}/g)!, (hex) => Number.parseInt(hex, 16));
  const [derivedClaim, bump] = await getProgramDerivedAddress({
    programAddress: address(input.programId),
    seeds: [encoder.encode("claim"), getAddressEncoder().encode(address(input.workspace)),
      getAddressEncoder().encode(address(input.contributor)), claimId]
  });
  const response = await input.rpc.getAccountInfo(address(input.claim), { commitment: "finalized", encoding: "base64" }).send();
  const account = object(response.value);
  const data = decodeAccountData(account?.data);
  if (derivedClaim !== input.claim || !account || account.owner !== input.programId ||
      account.executable === true || !data || data.length !== 203 ||
      !sameBytes(data.subarray(0, 8), discriminator("account:ClaimState")) ||
      !sameBytes(data.subarray(8, 40), getAddressEncoder().encode(address(input.workspace))) ||
      !sameBytes(data.subarray(40, 72), getAddressEncoder().encode(address(input.contributor))) ||
      !sameBytes(data.subarray(72, 104), claimId) ||
      !sameBytes(data.subarray(104, 136), commitment) ||
      !sameBytes(data.subarray(136, 168), amountCommitment) ||
      !sameBytes(data.subarray(168, 200), getAddressEncoder().encode(address(input.escrowTokenAccount))) ||
      data[200] !== 1 || (data[201] !== 3 && data[201] !== 1) || data[202] !== bump) {
    throw new PayrollConfidentialSettlementError("settlement_claim_state_not_verified", 409);
  }
}

function markClaimEscrowFundedInstruction(input: {
  programId: string; contributor: string; workspace: string; reserveState: string;
  reserveAuthority: string; reserveToken: string; mint: string; claim: string;
  escrowTokenAccount: string; amountCommitmentContext: string;
}): Instruction {
  return {
    programAddress: address(input.programId),
    accounts: [
      { address: address(input.contributor), role: AccountRole.READONLY },
      { address: address(input.workspace), role: AccountRole.READONLY },
      { address: address(input.reserveState), role: AccountRole.READONLY },
      { address: address(input.reserveAuthority), role: AccountRole.READONLY_SIGNER },
      { address: address(input.reserveToken), role: AccountRole.READONLY },
      { address: address(input.mint), role: AccountRole.READONLY },
      { address: address(input.claim), role: AccountRole.WRITABLE },
      { address: address(input.escrowTokenAccount), role: AccountRole.WRITABLE },
      { address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY },
      { address: address(input.amountCommitmentContext), role: AccountRole.READONLY }
    ],
    data: discriminator("global:mark_claim_escrow_funded")
  };
}

function finalizedInstructions(value: unknown): {
  signature: string;
  keys: string[];
  instructions: Array<Record<string, unknown>>;
  signedBy: (key: string) => boolean;
} | null {
  const tx = object(value);
  const body = object(tx?.transaction);
  const message = object(body?.message);
  if (!tx || !Array.isArray(body?.signatures) || !message ||
      !Array.isArray(message.accountKeys) || !Array.isArray(message.instructions)) return null;
  const keys = keysOf(message);
  const instructions = message.instructions.map(object).filter(
    (item): item is Record<string, unknown> => item !== null
  );
  return {
    signature: String(body.signatures[0] ?? ""), keys, instructions,
    signedBy: (key) => signedByKey(message, key)
  };
}

function isClaimEscrowFundingTransaction(input: {
  transaction: { signature: string; keys: string[]; instructions: Array<Record<string, unknown>> };
  programId: string;
  reserveToken: string;
  escrowTokenAccount: string;
  mint: string;
  claim: string;
  amountCommitmentContext?: string;
}): boolean {
  let transferIndex = -1;
  let fundedIndex = -1;
  let transferContext = "";
  let transfers = 0;
  let funded = 0;
  input.transaction.instructions.forEach((ix, index) => {
    const programId = programOf(ix, input.transaction.keys);
    const accounts = accountsOf(ix, input.transaction.keys);
    const data = typeof ix.data === "string" ? decodeBase58(ix.data) : null;
    if (programId === TOKEN_2022_PROGRAM_ADDRESS && data && data[0] === 27 && data[1] === 7 &&
        accounts[0] === input.reserveToken && accounts[1] === input.mint &&
        accounts[2] === input.escrowTokenAccount) {
      transferIndex = index;
      transferContext = accounts[4] ?? "";
      transfers++;
    }
    if (programId === input.programId && data &&
        sameBytes(data, discriminator("global:mark_claim_escrow_funded")) &&
        accounts.length === 10 && accounts[4] === input.reserveToken &&
        accounts[5] === input.mint && accounts[6] === input.claim &&
        accounts[7] === input.escrowTokenAccount && accounts[8] === INSTRUCTIONS_SYSVAR &&
        accounts[9] === transferContext &&
        (!input.amountCommitmentContext || accounts[9] === input.amountCommitmentContext)) {
      fundedIndex = index;
      funded++;
    }
  });
  return transfers === 1 && funded === 1 && fundedIndex === transferIndex + 1;
}

async function verifyFinalizedClaimEscrowFunding(input: {
  rpc: ReturnType<typeof createSolanaRpc>;
  signature: string;
  programId: string;
  workspace: string;
  reserveState: string;
  reserveAuthority: string;
  reserveToken: string;
  escrowTokenAccount: string;
  contributor: string;
  mint: string;
  claim: string;
  claimId: string;
  allocationCommitment: string;
  amountCommitment: string;
}): Promise<void> {
  const txResult = await input.rpc.getTransaction(input.signature as Signature, {
    encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0
  }).send();
  const transaction = finalizedInstructions(txResult);
  const meta = object(object(txResult)?.meta);
  if (!transaction || !meta || meta.err !== null || (typeof object(txResult)?.slot !== "number" && typeof object(txResult)?.slot !== "bigint") ||
      transaction.signature !== input.signature ||
      !transaction.signedBy(input.reserveAuthority) ||
      !isClaimEscrowFundingTransaction({
        transaction, programId: input.programId, reserveToken: input.reserveToken,
        escrowTokenAccount: input.escrowTokenAccount, mint: input.mint, claim: input.claim
      })) {
    throw new PayrollConfidentialSettlementError("escrow_funding_transaction_not_verified", 409);
  }
  const claim = await readFinalizedClaimState({
    rpc: input.rpc, programId: input.programId, workspace: input.workspace,
    contributor: input.contributor, claim: input.claim, claimId: input.claimId,
    allocationCommitment: input.allocationCommitment, amountCommitment: input.amountCommitment,
    escrowTokenAccount: input.escrowTokenAccount
  });
  if (claim.status !== "unclaimed" || !claim.escrowFunded) {
    throw new PayrollConfidentialSettlementError("escrow_funding_claim_state_not_verified", 409);
  }
}

/** A per-allocation escrow must be funded and finalized before it can become the claim source. */
async function fundPayrollClaimEscrow(
  db: Database,
  rpc: ReturnType<typeof createSolanaRpc>,
  signer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>,
  gasSigner: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>,
  secret: ElGamalSecretKey,
  elgamal: ElGamalKeypair,
  aesKey: AeKey,
  input: {
    workspaceId: string; runId: string; allocationId: string; claimId: string; claim: string;
    contributor: string; programId: string; authority: string; workspace: string; reserveState: string;
    reserveToken: string; escrowTokenAccount: string; mint: string; amountBaseUnits: string;
    allocationCommitment: string; amountCommitment: string;
    proofContexts: string[]; contextSignatures: string[];
    /** When the allocation last recorded a signature; the signatures are never newer than this. */
    contextRecordedAt?: Date | null;
  }
): Promise<{
  status: "funded" | "pending" | "retry_ready"; signature?: string;
  warning?: "proof_context_cleanup_pending"; stage?: PayrollClaimEscrowFundingStage;
}> {
  const amount = BigInt(input.amountBaseUnits);
  // The proof contexts this attempt created are tracked here as well as in the
  // database: reconciling within the same request must close those, not the
  // (empty) list the allocation held before the attempt began.
  let contexts = input.proofContexts;
  let escrow = await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId);
  if (!escrow || escrow.payrollRunId !== input.runId || escrow.claimId !== input.claimId ||
      escrow.tokenAccountAddress !== input.escrowTokenAccount) {
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_identity_conflict", 409);
  }

  const readBalances = async () => {
    const [source, destination] = await Promise.all([
      readReserveBalance(rpc, input.reserveToken, secret, aesKey),
      readReserveBalance(rpc, input.escrowTokenAccount, secret, aesKey)
    ]);
    assertConfidentialAccount(source.token, signer.address, input.mint, "workspace_reserve_confidential_account_not_ready");
    assertConfidentialAccount(destination.token, signer.address, input.mint, "payroll_claim_escrow_account_not_ready");
    return { source, destination };
  };

  /**
   * Rolls back an attempt that stopped before any transfer was recorded: closes
   * its proof contexts (leftovers that cannot be closed are recorded, not
   * waited on), resets the escrow to ready and releases the allocation's hold.
   * Nothing moved, so the results say so.
   */
  const rollbackUnsubmittedFunding = async (): Promise<{
    status: "pending" | "retry_ready"; warning?: "proof_context_cleanup_pending";
    stage?: PayrollClaimEscrowFundingStage;
  }> => {
    const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, addresses: contexts
    });
    if (!cleaned) {
      return { status: "pending", warning: "proof_context_cleanup_pending", stage: "rollback_cleanup_pending" };
    }
    const reset = await resetFailedPayrollClaimEscrowFunding(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature: null
    });
    const released = await releaseUnsubmittedPayrollSettlementAttempt(db, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
    });
    return reset && released ? { status: "retry_ready" } : { status: "pending", stage: "rollback_release_pending" };
  };

  const attachFundingSignatureIfNeeded = async (signature: string) => {
    escrow = (await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId)) ?? escrow;
    if (escrow.fundingSignature === signature) return true;
    if (escrow.fundingSourceAvailableBefore === null || escrow.fundingDestinationAvailableBefore === null) return false;
    return attachPayrollClaimEscrowFundingSignature(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature,
      sourceAvailableBefore: escrow.fundingSourceAvailableBefore,
      destinationAvailableBefore: escrow.fundingDestinationAvailableBefore
    });
  };

  const reconcileFundingSignature = async (signature: string) => {
    if (!await attachFundingSignatureIfNeeded(signature)) {
      await appendPayrollSettlementContextSignature(db, {
        workspaceId: input.workspaceId, runId: input.runId,
        allocationId: input.allocationId, signature
      }).catch(() => false);
      return { status: "pending" as const, signature };
    }
    escrow = (await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId)) ?? escrow;
    const beforeSource = escrow.fundingSourceAvailableBefore;
    const beforeDestination = escrow.fundingDestinationAvailableBefore;
    if (beforeSource === null || beforeDestination === null) return { status: "pending" as const, signature };
    // A signature the cluster never saw, long after its blockhash expired, was
    // dropped and can never land. It follows the failed path, which only rolls
    // back when the chain state proves nothing moved.
    const persisted = classifyPersistedSignature(
      (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value[0],
      escrow.updatedAt
    );
    if (persisted === "pending") return { status: "pending" as const, signature };
    const finality: Finality = persisted === "dropped" ? "failed" : persisted;
    const balances = await readBalances();
    const sourceAfter = balances.source.confidential.availableBalance.toString();
    const destinationAfterAvailable = balances.destination.confidential.availableBalance.toString();
    const destinationPending = balances.destination.confidential.pendingBalance;

    if (finality === "failed") {
      const claim = await readFinalizedClaimState({
        rpc, programId: input.programId, workspace: input.workspace, contributor: input.contributor,
        claim: input.claim, claimId: input.claimId, allocationCommitment: input.allocationCommitment,
        amountCommitment: input.amountCommitment, escrowTokenAccount: input.escrowTokenAccount
      }).catch(() => null);
      if (sourceAfter !== beforeSource || destinationAfterAvailable !== beforeDestination ||
          destinationPending !== 0n || !claim || claim.status !== "unclaimed" || claim.escrowFunded) {
        return { status: "pending" as const, signature };
      }
      const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
        workspaceId: input.workspaceId, runId: input.runId,
        allocationId: input.allocationId, addresses: contexts
      });
      if (!cleaned) return { status: "pending" as const, signature, warning: "proof_context_cleanup_pending" as const };
      const reset = await resetFailedPayrollClaimEscrowFunding(db, {
        workspaceId: input.workspaceId, allocationId: input.allocationId, signature
      });
      const released = await releaseUnsubmittedPayrollSettlementAttempt(db, {
        workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
      });
      return reset && released ? { status: "retry_ready" as const, signature } : { status: "pending" as const, signature };
    }

    await verifyFinalizedClaimEscrowFunding({
      rpc, signature, programId: input.programId, workspace: input.workspace,
      reserveState: input.reserveState, reserveAuthority: signer.address,
      reserveToken: input.reserveToken, escrowTokenAccount: input.escrowTokenAccount,
      contributor: input.contributor, mint: input.mint, claim: input.claim, claimId: input.claimId,
      allocationCommitment: input.allocationCommitment, amountCommitment: input.amountCommitment
    });

    if (destinationPending > 0n) {
      const applied = await executePlan(rpc, gasSigner, singleInstructionPlan(
        getApplyConfidentialPendingBalanceInstructionFromToken({
          token: address(input.escrowTokenAccount), tokenAccount: balances.destination.token,
          authority: signer, elgamalSecretKey: secret, aesKey
        })
      ), undefined, [signer]);
      if (!applied.successful || applied.pending || applied.trackingFailed) {
        return { status: "pending" as const, signature };
      }
    }

    const after = await readBalances();
    const sourceAfterFinal = after.source.confidential.availableBalance.toString();
    const destinationAfterFinal = after.destination.confidential.availableBalance.toString();
    if (!matchesExactConfidentialDebit({
      amountBaseUnits: input.amountBaseUnits,
      sourceAvailableBefore: beforeSource,
      sourceAvailableAfter: sourceAfterFinal
    }) || BigInt(destinationAfterFinal) - BigInt(beforeDestination) !== amount) {
      return { status: "pending" as const, signature };
    }
    const recorded = await recordVerifiedPayrollClaimEscrowFunding(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature,
      amountBaseUnits: input.amountBaseUnits, sourceAvailableBefore: beforeSource,
      sourceAvailableAfter: sourceAfterFinal, destinationAvailableBefore: beforeDestination,
      destinationAvailableAfter: destinationAfterFinal
    });
    if (recorded.status !== "funded" && recorded.status !== "duplicate") {
      return { status: "pending" as const, signature };
    }
    const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
      workspaceId: input.workspaceId, runId: input.runId,
      allocationId: input.allocationId, addresses: contexts
    });
    // The funding itself is verified and recorded; an unfinished cleanup is a warning, not a pending funding.
    return cleaned ? { status: "funded" as const, signature }
      : {
        status: "funded" as const, signature,
        warning: "proof_context_cleanup_pending" as const, stage: "proof_cleanup_pending" as const
      };
  };

  if (escrow.status === "funded") {
    const claim = await readFinalizedClaimState({
      rpc, programId: input.programId, workspace: input.workspace, contributor: input.contributor,
      claim: input.claim, claimId: input.claimId, allocationCommitment: input.allocationCommitment,
      amountCommitment: input.amountCommitment, escrowTokenAccount: input.escrowTokenAccount
    });
    if (claim.status !== "unclaimed" || !claim.escrowFunded) {
      throw new PayrollConfidentialSettlementError("payroll_claim_escrow_funding_conflict", 409);
    }
    return { status: "funded" };
  }

  if (escrow.status === "funding") {
    if (escrow.fundingSignature) return reconcileFundingSignature(escrow.fundingSignature);
    // A persisted signature can outlive a failed database write in the submission callback.
    // Search all retained attempt signatures before deciding whether a new transfer is safe.
    const contextRecordedAt = latestRecordedAt(input.contextRecordedAt, escrow.updatedAt);
    for (const signature of input.contextSignatures) {
      const status = classifyPersistedSignature(
        (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value[0],
        contextRecordedAt
      );
      if (status === "pending") return { status: "pending", signature };
      // A transaction the cluster never saw, long after its blockhash expired, never landed, so
      // there is nothing of it to read; the balance and claim checks below decide what is next.
      if (status === "dropped") continue;
      const tx = await rpc.getTransaction(signature as Signature, {
        encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0
      }).send();
      if (!tx) return { status: "pending", signature };
      const transaction = finalizedInstructions(tx);
      if (transaction && isClaimEscrowFundingTransaction({
        transaction, programId: input.programId, reserveToken: input.reserveToken,
        escrowTokenAccount: input.escrowTokenAccount, mint: input.mint, claim: input.claim
      })) return reconcileFundingSignature(signature);
    }

    const claim = await readFinalizedClaimState({
      rpc, programId: input.programId, workspace: input.workspace, contributor: input.contributor,
      claim: input.claim, claimId: input.claimId, allocationCommitment: input.allocationCommitment,
      amountCommitment: input.amountCommitment, escrowTokenAccount: input.escrowTokenAccount
    }).catch(() => null);
    if (!claim || claim.status !== "unclaimed" || claim.escrowFunded) {
      return { status: "pending", stage: "balances_unverified" };
    }
    const balances = await readBalances();
    if (escrow.fundingSourceAvailableBefore === null && escrow.fundingDestinationAvailableBefore === null &&
        isOrphanedAttempt(escrow.updatedAt)) {
      // The balance snapshot is recorded before any proof or transfer is sent, so
      // none was sent. The request that began funding is gone: roll back its lock.
      return rollbackUnsubmittedFunding();
    }
    if (escrow.fundingSourceAvailableBefore === null || escrow.fundingDestinationAvailableBefore === null ||
        balances.source.confidential.availableBalance.toString() !== escrow.fundingSourceAvailableBefore ||
        balances.destination.confidential.availableBalance.toString() !== escrow.fundingDestinationAvailableBefore ||
        balances.destination.confidential.pendingBalance !== 0n) {
      return { status: "pending", stage: "balances_unverified" };
    }
    const finality = input.contextSignatures.length
      ? await proofSetupFinality(rpc, input.contextSignatures, contextRecordedAt) : "finalized";
    if (finality === "pending") return { status: "pending", stage: "proof_setup_unconfirmed" };
    return rollbackUnsubmittedFunding();
  }

  if (escrow.status !== "ready") {
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_not_ready", 409);
  }
  const started = await beginPayrollClaimEscrowFunding(db, {
    workspaceId: input.workspaceId, allocationId: input.allocationId
  });
  if (started.status === "funded") return { status: "funded" };
  if (started.status === "pending") {
    return { status: "pending", signature: started.signature, stage: "funding_in_progress" };
  }
  if (started.status !== "started") {
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_not_ready", 409);
  }
  escrow = (await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId)) ?? escrow;

  let before: Awaited<ReturnType<typeof readBalances>>;
  try {
    before = await readBalances();
  } catch (error) {
    await resetFailedPayrollClaimEscrowFunding(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature: null
    });
    await releaseUnsubmittedPayrollSettlementAttempt(db, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
    });
    throw error;
  }
  const sourceBefore = before.source.confidential.availableBalance.toString();
  const destinationBefore = before.destination.confidential.availableBalance.toString();
  if (BigInt(sourceBefore) < amount || BigInt(destinationBefore) !== 0n ||
      before.destination.confidential.pendingBalance !== 0n) {
    await resetFailedPayrollClaimEscrowFunding(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature: null
    });
    await releaseUnsubmittedPayrollSettlementAttempt(db, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
    });
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_balance_not_ready", 409);
  }
  const prepared = await preparePayrollClaimEscrowFundingAttempt(db, {
    workspaceId: input.workspaceId, allocationId: input.allocationId,
    sourceAvailableBefore: sourceBefore, destinationAvailableBefore: destinationBefore
  });
  if (prepared.status !== "prepared" && prepared.status !== "duplicate") {
    // Nothing was submitted, so release the locks taken above instead of stranding them.
    await resetFailedPayrollClaimEscrowFunding(db, {
      workspaceId: input.workspaceId, allocationId: input.allocationId, signature: null
    });
    await releaseUnsubmittedPayrollSettlementAttempt(db, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
    });
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_state_conflict", 409);
  }

  let stage: "proof_setup" | "transfer" = "proof_setup";
  let transferSubmitted = false;
  try {
    const mintAccount = (await fetchMint(rpc, address(input.mint))).data;
    const rawPlan = await getConfidentialTransferInstructionPlan({
      sourceToken: address(input.reserveToken), mint: address(input.mint), mintAccount,
      destinationToken: address(input.escrowTokenAccount),
      sourceTokenAccount: before.source.token, destinationTokenAccount: before.destination.token,
      authority: signer, amount, sourceElgamalKeypair: elgamal, aesKey,
      // The Gas Tank pays every network fee and the proof-context rent, and owns
      // the contexts. The reserve authority holds no SOL and only signs as owner:
      // making it the payer failed this step at preflight, before any signature
      // existed, which left the allocation "Settlement pending".
      payer: gasSigner, rpc
    });
    const transferPlan = rawPlan;
    if (transferPlan.kind !== "sequential" || transferPlan.plans.length !== 3 ||
        transferPlan.plans[1]?.kind !== "single") {
      throw new PayrollConfidentialSettlementError("confidential_transfer_plan_invalid", 503);
    }
    contexts = getProofContextAddresses(transferPlan.plans[2]!);
    const transferIx = transferPlan.plans[1].instruction;
    const amountContext = transferIx.accounts?.[4]?.address;
    const transferData = transferIx.data;
    if (contexts.length !== 3 || typeof amountContext !== "string" ||
        transferIx.programAddress !== TOKEN_2022_PROGRAM_ADDRESS ||
        !transferData || transferData[0] !== 27 || transferData[1] !== 7 ||
        transferIx.accounts?.[0]?.address !== input.reserveToken ||
        transferIx.accounts?.[1]?.address !== input.mint ||
        transferIx.accounts?.[2]?.address !== input.escrowTokenAccount ||
        !await setPayrollSettlementProofContexts(db, {
          workspaceId: input.workspaceId, runId: input.runId,
          allocationId: input.allocationId, addresses: contexts
        })) {
      throw new PayrollConfidentialSettlementError("confidential_transfer_instruction_invalid", 503);
    }

    const setup = await executePlan(rpc, gasSigner, transferPlan.plans[0]!, async (signature) => {
      if (!await appendPayrollSettlementContextSignature(db, {
        workspaceId: input.workspaceId, runId: input.runId,
        allocationId: input.allocationId, signature
      })) throw new Error("Escrow proof setup signature persistence failed.");
    }, [signer]);
    if (setup.pending) {
      return { status: "pending", signature: setup.signatures.at(-1), stage: "proof_setup_unconfirmed" };
    }
    // The transfer is sent only when every proof context really exists, is
    // initialised and is owned by the Gas Tank. Otherwise nothing has moved and
    // the attempt is rolled back now, instead of sending a transfer that cannot
    // succeed and whose failure cannot be told apart from one that landed.
    if (!setup.successful || setup.trackingFailed ||
        !await proofContextsReady(rpc, contexts, gasSigner, signer)) {
      return rollbackUnsubmittedFunding();
    }

    const atomicPlan = nonDivisibleSequentialInstructionPlan([
      transferIx,
      markClaimEscrowFundedInstruction({
        programId: input.programId, contributor: input.contributor, workspace: input.workspace,
        reserveState: input.reserveState, reserveAuthority: signer.address, reserveToken: input.reserveToken,
        mint: input.mint, claim: input.claim, escrowTokenAccount: input.escrowTokenAccount,
        amountCommitmentContext: amountContext
      })
    ]);
    // From here a transaction may reach the cluster even if its response is lost,
    // so a failure can no longer be rolled back without checking the chain.
    stage = "transfer";
    const submission = await executePlan(rpc, gasSigner, atomicPlan, async (signature) => {
      transferSubmitted = true;
      const attached = await attachPayrollClaimEscrowFundingSignature(db, {
        workspaceId: input.workspaceId, allocationId: input.allocationId, signature,
        sourceAvailableBefore: sourceBefore, destinationAvailableBefore: destinationBefore
      });
      if (!attached) {
        await appendPayrollSettlementContextSignature(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, signature
        });
        throw new Error("Escrow funding submission is awaiting durable reconciliation.");
      }
    }, [signer]);
    const signature = submission.signatures.at(-1);
    if (!signature) return rollbackUnsubmittedFunding();
    return reconcileFundingSignature(signature);
  } catch (error) {
    // Record the real cause before it is reduced to a status code: callers only
    // see `payroll_claim_escrow_funding_failed`, which does not say why.
    logServerFailure("payroll_claim_escrow_funding_attempt_failed", error, {
      workspaceId: input.workspaceId,
      allocationId: input.allocationId
    });
    const latest = await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId);
    if (latest?.fundingSignature) return reconcileFundingSignature(latest.fundingSignature);
    // Before the transfer is submitted nothing can have moved, so the attempt is
    // rolled back and its locks released. Holding them on any error after the
    // balance snapshot is what kept an allocation "Settlement pending" forever.
    // A transfer the cluster rejected in preflight never got a signature, so it
    // did not move anything either; any other transfer-stage error may have.
    const transferNeverSent = !transferSubmitted && isPreflightRejection(error);
    if (stage === "transfer" && !transferNeverSent) {
      return { status: "pending", stage: "transfer_outcome_unknown" };
    }
    const rolledBack = await rollbackUnsubmittedFunding();
    if (rolledBack.status === "pending") return rolledBack;
    if (error instanceof PayrollConfidentialSettlementError) throw error;
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_funding_failed", 503);
  }
}

/**
 * Verifies one allocation of its finalized claim-creation transaction. That
 * transaction may batch other allocations of the run, so sibling claims are
 * tolerated. A genuine mismatch is terminal (a retry cannot fix it), so it is
 * logged with its real cause and reported as `payroll_claim_creation_unverified`
 * rather than the retryable generic funding/settlement failure.
 */
async function verifyAllocationClaimCreation(
  verification: Omit<Parameters<typeof verifyPayrollClaimTransaction>[0], "allowSiblingClaims" | "claimLifecycle">,
  context: { workspaceId: string; allocationId: string }
): Promise<void> {
  try {
    // Re-verified after creation: the escrow may already be funded on-chain.
    await verifyPayrollClaimTransaction({ ...verification, allowSiblingClaims: true, claimLifecycle: "active" });
  } catch (error) {
    if (error instanceof PayrollClaimVerificationError) {
      logServerFailure("payroll_claim_creation_verification_failed", error, context);
      throw new PayrollConfidentialSettlementError("payroll_claim_creation_unverified", 409);
    }
    throw error;
  }
}

export function fundUnclaimedPayrollClaimEscrow(
  db: Database,
  input: { workspaceId: string; runId: string; allocationId: string }
): Promise<PayrollClaimEscrowFundingResult> {
  return withRequestFinalityBudget(() => fundUnclaimedPayrollClaimEscrowWithinBudget(db, input));
}

async function fundUnclaimedPayrollClaimEscrowWithinBudget(
  db: Database,
  input: { workspaceId: string; runId: string; allocationId: string }
): Promise<PayrollClaimEscrowFundingResult> {
  const payroll = await getWorkspacePayrollRun(db, input.workspaceId, input.runId);
  const allocation = payroll?.allocations.find((row) => row.id === input.allocationId);
  if (!payroll || !allocation || !allocation.claimAddress || !allocation.transactionSignature) {
    throw new PayrollConfidentialSettlementError("payroll_claim_creation_unverified", 409);
  }
  const claimAddress = allocation.claimAddress;
  const claimCreationSignature = allocation.transactionSignature;
  if (allocation.status === "claimed" || allocation.status === "recovered" || allocation.status === "cancelled") {
    throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(allocation.amountBaseUnits) || BigInt(allocation.amountBaseUnits) <= 0n ||
      !/^[0-9a-f]{64}$/i.test(allocation.claimId) ||
      !allocation.amountCommitment || !/^[0-9a-f]{64}$/i.test(allocation.amountCommitment) ||
      !payroll.run.allocationCommitment || !/^[0-9a-f]{64}$/i.test(payroll.run.allocationCommitment)) {
    throw new PayrollConfidentialSettlementError("payroll_allocation_commitment_invalid", 409);
  }
  const amountCommitment = allocation.amountCommitment;
  const escrow = await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId);
  if (!escrow || escrow.payrollRunId !== input.runId || escrow.claimId !== allocation.claimId ||
      !escrow.tokenAccountAddress) {
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_not_found", 409);
  }
  // A settlement_pending allocation is held by a lock. A recorded settlement
  // signature means a contributor claim owns it. Otherwise the lock is funding's:
  // funding that has recorded a snapshot or signature is reconciled below, and a
  // lock whose request has long since ended is an orphan that is rolled back
  // here. Only a lock that may still belong to a live request is left alone.
  const orphanedLock = allocation.status === "settlement_pending" && !allocation.settlementSignature &&
    (escrow.status === "funding"
      ? escrow.fundingSignature === null && escrow.fundingSourceAvailableBefore === null
        && isOrphanedAttempt(escrow.updatedAt)
      : isOrphanedAttempt(allocation.updatedAt));
  if (allocation.status === "settlement_pending" && !orphanedLock) {
    if (allocation.settlementSignature) {
      return {
        status: "pending", signature: allocation.settlementSignature,
        stage: "claim_settlement_in_progress"
      };
    }
    if (escrow.status !== "funding" ||
        (escrow.fundingSignature === null && escrow.fundingSourceAvailableBefore === null)) {
      return { status: "pending", stage: "funding_in_progress" };
    }
  }
  if (allocation.status !== "unclaimed" && allocation.status !== "settlement_pending") {
    throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
  }

  const config = loadPayloreConfig();
  const mint = config.PAYLORE_WRAPPED_USDC_MINT;
  const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
  const secretHex = config.PAYLORE_PAYROLL_AMOUNT_COMMITMENT_SECRET;
  if (!mint) throw new PayrollConfidentialSettlementError("confidential_mint_unavailable", 503);
  if (!programId) throw new PayrollConfidentialSettlementError("payroll_program_not_configured", 503);
  if (!secretHex) throw new PayrollConfidentialSettlementError("payroll_amount_commitment_not_configured", 503);

  const evidence = await getPayrollClaimCreationEvidence(db, {
    workspaceId: input.workspaceId, runId: input.runId,
    claimId: allocation.claimId, claimAddress: allocation.claimAddress
  });
  if (!evidence || evidence.programId !== programId ||
      evidence.allocationCommitment !== payroll.run.allocationCommitment ||
      evidence.transactionSignature !== allocation.transactionSignature) {
    throw new PayrollConfidentialSettlementError("payroll_claim_creation_unverified", 409);
  }
  const reserve = await getWorkspaceReserve(db, input.workspaceId);
  if (!reserve) throw new PayrollConfidentialSettlementError("workspace_reserve_not_initialized", 409);

  return withWorkspaceReserveKey(db, input.workspaceId, async (privateBytes) => {
    const signer = await createKeyPairSignerFromBytes(privateBytes);
    if (signer.address !== reserve.address) {
      throw new PayrollConfidentialSettlementError("workspace_reserve_key_mismatch", 503);
    }
    return withWorkspaceGasTankKey(db, input.workspaceId, async (gasTankPrivateBytes) => {
      // Escrow funding is paid-only payroll work: the guard refuses to sign it for
      // an Archive workspace, so no Gas Tank SOL is spent there.
      const gasSigner = createBudgetedGasTankSigner(
        await createKeyPairSignerFromBytes(gasTankPrivateBytes),
        {
          db,
          workspaceId: input.workspaceId,
          operation: "payroll_escrow_funding",
          operationKey: `payroll-escrow-funding:${input.allocationId}`
        }
      );
      const rpc = createServerSolanaRpc(rpcEndpoint());
      const gasBalance = await rpc.getBalance(gasSigner.address, { commitment: "confirmed" }).send();
      // @solana/kit returns lamports as a bigint; Number.isSafeInteger(bigint)
      // is always false, which previously rejected every funded Gas Tank.
      if (BigInt(gasBalance.value) <= 0n) {
        throw new PayrollConfidentialSettlementError("gas_tank_insufficient_balance", 409);
      }

      let ownsSettlementAttempt = false;
      let lockedAllocation = allocation.status === "settlement_pending";
      if (orphanedLock && escrow.status !== "funding") {
        // Funding ended without releasing its lock (the response was lost, or the
        // release failed). Close any leftover proof accounts, free the lock, and
        // continue as a fresh funding of the same allocation.
        const closed = await cleanupProofContexts(db, rpc, signer, gasSigner, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          addresses: allocation.settlementProofContextAddresses ?? []
        });
        if (!closed) {
          return { status: "pending", warning: "proof_context_cleanup_pending", stage: "rollback_cleanup_pending" };
        }
        const freed = await releaseUnsubmittedPayrollSettlementAttempt(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
        });
        if (!freed) return { status: "pending", stage: "rollback_release_pending" };
        if (escrow.status === "funded") return { status: "funded" };
        lockedAllocation = false;
      }
      if (!lockedAllocation) {
        const attempt = await beginPayrollSettlementAttempt(db, {
          workspaceId: input.workspaceId, runId: input.runId,
          allocationId: input.allocationId, claimAddress,
          claimCreationSignature, sourceAvailableBefore: "0"
        });
        if (attempt.status === "workspace_busy") return { status: "workspace_busy" };
        if (attempt.status === "pending") return { status: "pending", signature: attempt.signature ?? undefined };
        if (attempt.status === "reserve_not_found") {
          throw new PayrollConfidentialSettlementError("workspace_reserve_not_initialized", 409);
        }
        if (attempt.status !== "started") {
          throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
        }
        ownsSettlementAttempt = true;
      }

      try {
        const derived: DerivedKeys = await deriveConfidentialKeys({ signer });
        const secret = ElGamalSecretKey.fromBytes(derived.elgamalKeypair.secretKey);
        const elgamal = ElGamalKeypair.fromSecretKey(secret);
        const aesKey = AeKey.fromBytes(derived.aeKey);
        try {
        const mintAddress = address(mint);
        const mintAccount = (await fetchMint(rpc, mintAddress)).data;
        if (mintAccount.decimals !== 6 ||
            !extensions(mintAccount).some((value) => value.__kind === "ConfidentialTransferMint")) {
          throw new PayrollConfidentialSettlementError("confidential_mint_unavailable", 503);
        }
        const [reserveToken] = await findAssociatedTokenPda({
          owner: address(signer.address), mint: mintAddress, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
        });
        const { workspace, reserveState } = await deriveWorkspaceReserve({
          authority: evidence.authorityAddress, workspaceId: input.workspaceId, programId
        });
        await verifyAllocationClaimCreation({
          signature: claimCreationSignature,
          authorityAddress: evidence.authorityAddress,
          workspaceId: input.workspaceId,
          allocationCommitment: evidence.allocationCommitment,
          claims: [{
            claimId: allocation.claimId,
            claimAddress,
            contributorAddress: allocation.contributorWalletAddress,
            amountCommitment,
            amountCommitmentProof: allocation.amountCommitmentProof,
            amountCommitmentLeafIndex: allocation.amountCommitmentLeafIndex,
            escrowTokenAccount: escrow.tokenAccountAddress
          }]
        }, { workspaceId: input.workspaceId, allocationId: input.allocationId });
        await ensureReserveConfidentialAccount({
          rpc, signer, mint, mintAccount, tokenAddress: reserveToken, elgamal, aesKey
        });
        await ensureReserveProgramConfigured({
          rpc, gasSigner, signer, programId, authority: evidence.authorityAddress,
          workspace, reserveState, reserveToken, mint
        });

        let reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
        assertConfidentialAccount(reserveBalance.token, signer.address, mint, "workspace_reserve_confidential_account_not_ready");
        if (reserveBalance.confidential.pendingBalance > 0n) {
          const applied = await executePlan(rpc, gasSigner, singleInstructionPlan(
            getApplyConfidentialPendingBalanceInstructionFromToken({
              token: address(reserveToken), tokenAccount: reserveBalance.token,
              authority: signer, elgamalSecretKey: secret, aesKey
            })
          ), undefined, [signer]);
          if (!applied.successful || applied.pending || applied.trackingFailed) {
            throw new PayrollConfidentialSettlementError("reserve_pending_balance_apply_failed", 503);
          }
          reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
        }

        const amount = BigInt(allocation.amountBaseUnits);
        const amountMaterial = derivePayrollAmountCommitmentMaterial({
          amountBaseUnits: allocation.amountBaseUnits,
          claimId: allocation.claimId,
          secretHex
        });
        if (amountMaterial.amountCommitment !== amountCommitment) {
          throw new PayrollConfidentialSettlementError("payroll_amount_commitment_mismatch", 409);
        }
        // The reserve only has to cover the amount while the escrow is still to be funded.
        // Once the transfer has been sent or recorded the reserve is already debited, and
        // requiring the full amount again would block verifying the funding that took it.
        if (escrow.status === "ready" && reserveBalance.confidential.availableBalance < amount) {
          const shortfall = amount - reserveBalance.confidential.availableBalance;
          if (reserveBalance.token.amount < shortfall) {
            throw new PayrollConfidentialSettlementError("reserve_confidential_balance_insufficient", 409);
          }
          const deposit = await executePlan(rpc, gasSigner, singleInstructionPlan(getConfidentialDepositInstruction({
            token: address(reserveToken), mint: mintAddress, authority: signer,
            amount: shortfall, decimals: mintAccount.decimals
          })), undefined, [signer]);
          if (!deposit.successful || deposit.pending || deposit.trackingFailed) {
            throw new PayrollConfidentialSettlementError("reserve_confidential_deposit_failed", 503);
          }
          reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
          if (reserveBalance.confidential.pendingBalance > 0n) {
            const applied = await executePlan(rpc, gasSigner, singleInstructionPlan(
              getApplyConfidentialPendingBalanceInstructionFromToken({
                token: address(reserveToken), tokenAccount: reserveBalance.token,
                authority: signer, elgamalSecretKey: secret, aesKey
              })
            ), undefined, [signer]);
            if (!applied.successful || applied.pending || applied.trackingFailed) {
              throw new PayrollConfidentialSettlementError("reserve_pending_balance_apply_failed", 503);
            }
            reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
          }
        }
        if (escrow.status === "ready" && reserveBalance.confidential.availableBalance < amount) {
          throw new PayrollConfidentialSettlementError("reserve_confidential_balance_insufficient", 409);
        }

        const funding = await fundPayrollClaimEscrow(db, rpc, signer, gasSigner, secret, elgamal, aesKey, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          claimId: allocation.claimId, claim: claimAddress,
          contributor: allocation.contributorWalletAddress, programId,
          authority: evidence.authorityAddress, workspace, reserveState, reserveToken,
          escrowTokenAccount: escrow.tokenAccountAddress, mint,
          amountBaseUnits: allocation.amountBaseUnits,
          allocationCommitment: evidence.allocationCommitment,
          amountCommitment,
          proofContexts: allocation.settlementProofContextAddresses ?? [],
          contextSignatures: allocation.settlementContextSignatures ?? [],
          contextRecordedAt: allocation.updatedAt
        });
        // Funding holds the settlement lock for its whole attempt, whether this
        // request took it or an earlier one did (a re-check). Once the funding is
        // verified the lock must be released, or the allocation reads "Settlement
        // pending" forever. An unfinished proof cleanup keeps it, with its tracking.
        if (funding.status === "funded" && !funding.warning && (ownsSettlementAttempt || lockedAllocation)) {
          const released = await releaseUnsubmittedPayrollSettlementAttempt(db, {
            workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
          });
          if (!released) return { status: "pending", signature: funding.signature, stage: "lock_release_pending" };
        }
        return {
          status: funding.status,
          ...(funding.signature ? { signature: funding.signature } : {}),
          ...(funding.warning ? { warning: funding.warning } : {}),
          ...(funding.stage ? { stage: funding.stage } : {})
        };
        } finally {
          secret.free();
          elgamal.free();
          aesKey.free();
          derived.elgamalKeypair.secretKey.fill(0);
          derived.aeKey.fill(0);
        }
      } catch (error) {
        if (!(error instanceof PayrollConfidentialSettlementError)) {
          logServerFailure("payroll_claim_escrow_funding_unexpected_failure", error, {
            workspaceId: input.workspaceId,
            allocationId: input.allocationId
          });
        }
        if (ownsSettlementAttempt) {
          const latestEscrow = await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId);
          if (latestEscrow?.status === "ready" || latestEscrow?.status === "funded") {
            await releaseUnsubmittedPayrollSettlementAttempt(db, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
            });
          }
        }
        if (error instanceof PayrollConfidentialSettlementError) throw error;
        throw new PayrollConfidentialSettlementError("payroll_claim_escrow_funding_failed", 503);
      }
    });
  });
}

function isClaimSettlementTransaction(input: {
  transaction: { signature: string; keys: string[]; instructions: Array<Record<string, unknown>> };
  programId: string;
  reserveToken: string;
  escrowTokenAccount: string;
  destination: string;
  mint: string;
  claim: string;
  contributor: string;
  workspace: string;
  reserveState: string;
  reserveAuthority: string;
}): boolean {
  let transferIndex = -1;
  let claimIndex = -1;
  let context = "";
  let transfers = 0;
  let claims = 0;
  input.transaction.instructions.forEach((ix, index) => {
    const programId = programOf(ix, input.transaction.keys);
    const accounts = accountsOf(ix, input.transaction.keys);
    const data = typeof ix.data === "string" ? decodeBase58(ix.data) : null;
    if (programId === TOKEN_2022_PROGRAM_ADDRESS && data && data[0] === 27 && data[1] === 7 &&
        accounts[0] === input.escrowTokenAccount && accounts[1] === input.mint &&
        accounts[2] === input.destination) {
      transferIndex = index;
      context = accounts[4] ?? "";
      transfers++;
    }
    if (programId === input.programId && data &&
        sameBytes(data, discriminator("global:mark_settlement_pending")) &&
        accounts.length === 11 && accounts[0] === input.contributor &&
        accounts[1] === input.workspace && accounts[2] === input.reserveState &&
        accounts[3] === input.reserveAuthority && accounts[4] === input.reserveToken &&
        accounts[5] === input.mint && accounts[6] === input.claim &&
        accounts[7] === input.escrowTokenAccount && accounts[8] === input.destination &&
        accounts[9] === INSTRUCTIONS_SYSVAR && accounts[10] === context) {
      claimIndex = index;
      claims++;
    }
  });
  return transfers === 1 && claims === 1 && claimIndex === transferIndex + 1;
}

/** A settlement is reportable only when the escrow debit, same-transaction Claim PDA transition, and durable ledger agree. */
async function reconcileSettlement(
  db: Database,
  rpc: ReturnType<typeof createSolanaRpc>,
  signer: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>,
  gasSigner: Awaited<ReturnType<typeof createKeyPairSignerFromBytes>>,
  secret: ElGamalSecretKey,
  aesKey: AeKey,
  input: {
    workspaceId: string; runId: string; allocationId: string; contributorUserId: string;
    contributor: string; claim: string; claimId: string; creationSignature: string;
    settlementSignature: string; amount: string; mint: string; programId: string;
    authority: string; commitment: string; amountCommitment: string; escrowTokenAccount: string;
    workspace: string; reserveState: string; reserveToken: string; destination: string;
    sourceBefore: string; proofContexts: string[]; proofDurationMs?: number;
    /** When the settlement signature was recorded, so a dropped one can be told from a slow one. */
    recordedAt?: Date | null;
  }
): Promise<PayrollSettlementResult> {
  const [statusResult, balances] = await Promise.all([
    rpc.getSignatureStatuses([input.settlementSignature as Signature], { searchTransactionHistory: true }).send(),
    readReserveBalance(rpc, input.escrowTokenAccount, secret, aesKey)
  ]);
  const status = statusResult.value[0];
  const sourceAfter = balances.confidential.availableBalance.toString();
  // A dropped signature follows the failed path, which only rolls back when the
  // chain state proves nothing moved.
  const persisted = classifyPersistedSignature(status, input.recordedAt);
  if (persisted === "pending") {
    return { status: "pending", signature: input.settlementSignature, proofDurationMs: input.proofDurationMs };
  }
  const finality: Finality = persisted === "dropped" ? "failed" : persisted;
  if (finality === "failed") {
    if (sourceAfter !== input.sourceBefore || balances.confidential.pendingBalance !== 0n) {
      return { status: "pending", signature: input.settlementSignature, proofDurationMs: input.proofDurationMs };
    }
    let claimState: FinalizedClaimState;
    try {
      claimState = await readFinalizedClaimState({
        rpc, programId: input.programId, workspace: input.workspace, contributor: input.contributor,
        claim: input.claim, claimId: input.claimId, allocationCommitment: input.commitment,
        amountCommitment: input.amountCommitment, escrowTokenAccount: input.escrowTokenAccount
      });
    } catch {
      return { status: "pending", signature: input.settlementSignature };
    }
    if (claimState.status !== "unclaimed" || !claimState.escrowFunded) {
      return { status: "state_conflict", signature: input.settlementSignature };
    }
    const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
      addresses: input.proofContexts
    });
    if (!cleaned) {
      return { status: "pending", signature: input.settlementSignature, warning: "proof_context_cleanup_pending" };
    }
    const released = await releaseFailedPayrollSettlementAttempt(db, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
      settlementSignature: input.settlementSignature
    });
    return released
      ? { status: "retry_ready", signature: input.settlementSignature }
      : { status: "pending", signature: input.settlementSignature };
  }

  await verifyFinalizedSettlement({
    rpc, signature: input.settlementSignature, programId: input.programId, workspace: input.workspace,
    reserveState: input.reserveState, reserveAuthority: signer.address, reserveToken: input.reserveToken,
    contributor: input.contributor, destination: input.destination, mint: input.mint,
    claim: input.claim, escrowTokenAccount: input.escrowTokenAccount, claimId: input.claimId,
    allocationCommitment: input.commitment, amountCommitment: input.amountCommitment
  });
  if (!matchesExactConfidentialDebit({
    amountBaseUnits: input.amount,
    sourceAvailableBefore: input.sourceBefore,
    sourceAvailableAfter: sourceAfter
  })) {
    return { status: "pending", signature: input.settlementSignature, proofDurationMs: input.proofDurationMs };
  }

  const result = await reconcileFinalizedSettlement({
    signature: input.settlementSignature, amountBaseUnits: input.amount,
    sourceAvailableBefore: input.sourceBefore, proofDurationMs: input.proofDurationMs
  }, {
    getFinality: async () => finality,
    verifyFinalizedTransaction: async () => verifyFinalizedSettlement({
      rpc, signature: input.settlementSignature, programId: input.programId, workspace: input.workspace,
      reserveState: input.reserveState, reserveAuthority: signer.address, reserveToken: input.reserveToken,
      contributor: input.contributor, destination: input.destination, mint: input.mint,
      claim: input.claim, escrowTokenAccount: input.escrowTokenAccount, claimId: input.claimId,
      allocationCommitment: input.commitment, amountCommitment: input.amountCommitment
    }),
    readFinalizedSourceAvailable: async () => sourceAfter,
    readFinalizedClaimState: async () => readFinalizedClaimState({
      rpc, programId: input.programId, workspace: input.workspace, contributor: input.contributor,
      claim: input.claim, claimId: input.claimId, allocationCommitment: input.commitment,
      amountCommitment: input.amountCommitment, escrowTokenAccount: input.escrowTokenAccount
    }).then((claim) => claim.status),
    finalizeClaimed: async () => {
      const tx = await executePlan(rpc, gasSigner, singleInstructionPlan(finalizeClaimedInstruction({
        programId: input.programId, contributor: input.contributor, workspace: input.workspace,
        reserveState: input.reserveState, reserveAuthority: signer.address, claim: input.claim
      })), undefined, [signer]);
      return tx.successful && !tx.pending && !tx.trackingFailed ? "finalized" : "pending";
    },
    attachSignature: async () => {
      const tx = await attachPayrollSettlementSignature(db, {
        workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
        claimAddress: input.claim, claimCreationSignature: input.creationSignature,
        settlementSignature: input.settlementSignature, sourceAvailableBefore: input.sourceBefore
      });
      return tx.status === "attached" || tx.status === "duplicate" ? tx.status : "conflict";
    },
    recordLedger: async () => {
      const tx = await recordVerifiedPayrollClaimSettlement(db, {
        workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
        contributorUserId: input.contributorUserId, claimAddress: input.claim,
        claimCreationSignature: input.creationSignature, settlementSignature: input.settlementSignature,
        sourceTokenAccount: input.escrowTokenAccount, destinationTokenAccount: input.destination, mint: input.mint,
        programId: input.programId, authorityAddress: input.authority,
        sourceAvailableBefore: input.sourceBefore, sourceAvailableAfter: sourceAfter
      });
      return tx.status === "claimed" || tx.status === "duplicate" ? tx.status : "conflict";
    },
    cleanupProofContexts: () => cleanupProofContexts(db, rpc, signer, gasSigner, {
      workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
      addresses: input.proofContexts
    })
  });
  return {
    status: result.status, signature: result.signature, amountBaseUnits: result.amountBaseUnits,
    proofDurationMs: result.proofDurationMs,
    ...("warning" in result && result.warning ? { warning: result.warning } : {})
  };
}


type ContributorSettlementInput = {
  workspaceId: string; runId: string; allocationId: string; contributorId: string;
  contributorAddress: string; contributorUserId: string;
};

/** Settles a single committed allocation only after the finalized escrow transfer and Claim PDA agree. */
export function settleContributorPayrollAllocation(
  db: Database,
  input: ContributorSettlementInput
): Promise<PayrollSettlementResult> {
  return withRequestFinalityBudget(() => settleContributorPayrollAllocationWithinBudget(db, input));
}

async function settleContributorPayrollAllocationWithinBudget(
  db: Database,
  input: ContributorSettlementInput
): Promise<PayrollSettlementResult> {
  const payroll = await getWorkspacePayrollRun(db, input.workspaceId, input.runId);
  const allocation = payroll?.allocations.find((row) => row.id === input.allocationId);
  if (!payroll || !allocation || allocation.contributorId !== input.contributorId ||
      allocation.contributorWalletAddress !== input.contributorAddress) {
    throw new PayrollConfidentialSettlementError("payroll_allocation_not_found", 404);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(allocation.amountBaseUnits) || BigInt(allocation.amountBaseUnits) <= 0n ||
      !/^[0-9a-f]{64}$/i.test(allocation.claimId)) {
    throw new PayrollConfidentialSettlementError("payroll_allocation_amount_invalid", 409);
  }
  if (!allocation.claimAddress || !allocation.transactionSignature) {
    throw new PayrollConfidentialSettlementError("payroll_claim_creation_unverified", 409);
  }
  const claimAddress = allocation.claimAddress;
  const claimCreationSignature = allocation.transactionSignature;
  const amountCommitment = allocation.amountCommitment;
  if (!amountCommitment || !/^[0-9a-f]{64}$/i.test(amountCommitment)) {
    throw new PayrollConfidentialSettlementError("payroll_allocation_commitment_invalid", 409);
  }
  const config = loadPayloreConfig();
  const mint = config.PAYLORE_WRAPPED_USDC_MINT;
  const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
  if (!mint) throw new PayrollConfidentialSettlementError("confidential_mint_unavailable", 503);
  if (!programId) throw new PayrollConfidentialSettlementError("payroll_program_not_configured", 503);
  if (!config.PAYLORE_PAYROLL_AMOUNT_COMMITMENT_SECRET) {
    throw new PayrollConfidentialSettlementError("payroll_amount_commitment_not_configured", 503);
  }

  const contributorAccount = await getContributorConfidentialAccount(db, input.workspaceId, input.contributorId);
  if (!contributorAccount || contributorAccount.status !== "ready" ||
      contributorAccount.ownerWalletAddress !== input.contributorAddress) {
    throw new PayrollConfidentialSettlementError("contributor_confidential_account_not_ready", 409);
  }
  const [destination] = await findAssociatedTokenPda({
    owner: address(input.contributorAddress), mint: address(mint), tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  if (contributorAccount.tokenAccountAddress !== destination) {
    throw new PayrollConfidentialSettlementError("contributor_confidential_account_not_ready", 409);
  }
  const claimEscrow = await getPayrollClaimEscrow(db, input.workspaceId, input.allocationId);
  if (!claimEscrow || claimEscrow.payrollRunId !== input.runId ||
      claimEscrow.claimId !== allocation.claimId || !claimEscrow.tokenAccountAddress) {
    throw new PayrollConfidentialSettlementError("payroll_claim_escrow_not_found", 409);
  }
  const evidence = await getPayrollClaimCreationEvidence(db, {
    workspaceId: input.workspaceId, runId: input.runId, claimId: allocation.claimId, claimAddress: allocation.claimAddress
  });
  if (!evidence || evidence.transactionSignature !== allocation.transactionSignature || evidence.programId !== programId) {
    throw new PayrollConfidentialSettlementError("payroll_claim_creation_unverified", 409);
  }

  return withWorkspaceReserveKey(db, input.workspaceId, async (privateBytes) => {
    const reserve = await getWorkspaceReserve(db, input.workspaceId);
    const signer = await createKeyPairSignerFromBytes(privateBytes);
    if (!reserve || reserve.address !== signer.address) {
      throw new PayrollConfidentialSettlementError("workspace_reserve_key_mismatch", 503);
    }
    return withWorkspaceGasTankKey(db, input.workspaceId, async (gasTankPrivateBytes) => {
    // Every Gas Tank signature of a settlement (proof contexts, settlement,
    // same-claim pending apply, cleanup) is metered against the frozen Archive
    // budget when the workspace is in Archive; Active passes straight through.
    const gasSigner = createBudgetedGasTankSigner(
      await createKeyPairSignerFromBytes(gasTankPrivateBytes),
      {
        db,
        workspaceId: input.workspaceId,
        operation: "payroll_claim_settlement",
        operationKey: `payroll-claim-settlement:${input.allocationId}`
      }
    );
    const rpc = createServerSolanaRpc(rpcEndpoint());
    const gasBalance = await rpc.getBalance(gasSigner.address, { commitment: "confirmed" }).send();
    // @solana/kit returns lamports as a bigint; Number.isSafeInteger(bigint)
    // is always false, which previously rejected every funded Gas Tank.
    if (BigInt(gasBalance.value) <= 0n) {
      throw new PayrollConfidentialSettlementError("gas_tank_insufficient_balance", 409);
    }
    const derived: DerivedKeys = await deriveConfidentialKeys({ signer });
    const secret = ElGamalSecretKey.fromBytes(derived.elgamalKeypair.secretKey);
    const elgamal = ElGamalKeypair.fromSecretKey(secret);
    const aesKey = AeKey.fromBytes(derived.aeKey);
    try {
      const mintAddress = address(mint);
      const mintAccount = (await fetchMint(rpc, mintAddress)).data;
      if (mintAccount.decimals !== 6 ||
          !extensions(mintAccount).some((value) => value.__kind === "ConfidentialTransferMint")) {
        throw new PayrollConfidentialSettlementError("confidential_mint_unavailable", 503);
      }
      const [reserveToken] = await findAssociatedTokenPda({
        owner: address(signer.address), mint: mintAddress, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
      });
      const escrowTokenAccount = claimEscrow.tokenAccountAddress;
      const { workspace, reserveState } = await deriveWorkspaceReserve({
        authority: evidence.authorityAddress, workspaceId: input.workspaceId, programId
      });

      if (allocation.status === "claimed") {
        return {
          status: "already_settled",
          signature: allocation.settlementSignature ?? undefined,
          amountBaseUnits: allocation.amountBaseUnits
        };
      }
      if (allocation.status === "recovered" || allocation.status === "cancelled") {
        throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
      }
      if (allocation.status === "settlement_pending" && allocation.settlementSignature) {
        return reconcileSettlement(db, rpc, signer, gasSigner, secret, aesKey, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          contributorUserId: input.contributorUserId, contributor: input.contributorAddress,
          claim: claimAddress, claimId: allocation.claimId,
          creationSignature: claimCreationSignature, settlementSignature: allocation.settlementSignature,
          amount: allocation.amountBaseUnits, mint, programId, authority: evidence.authorityAddress,
          commitment: evidence.allocationCommitment, amountCommitment,
          escrowTokenAccount, workspace, reserveState, reserveToken, destination,
          sourceBefore: allocation.settlementSourceAvailableBefore ?? "0",
          proofContexts: allocation.settlementProofContextAddresses ?? [],
          recordedAt: allocation.updatedAt
        });
      }

      let beginNewAttempt = allocation.status === "unclaimed";
      if (allocation.status === "settlement_pending" && !allocation.settlementSignature &&
          claimEscrow.status !== "funding" &&
          ((allocation.settlementProofContextAddresses?.length ?? 0) > 0 ||
            (allocation.settlementContextSignatures?.length ?? 0) > 0)) {
        const contexts = allocation.settlementProofContextAddresses ?? [];
        const signatures = allocation.settlementContextSignatures ?? [];
        for (const signature of signatures) {
          const persisted = classifyPersistedSignature(
            (await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value[0],
            allocation.updatedAt
          );
          if (persisted === "pending") return { status: "pending", signature };
          // A setup transaction the cluster never saw, long after its blockhash expired, never
          // landed, so there is nothing of it to read; the claim state below decides what is next.
          if (persisted === "dropped") continue;
          const tx = await rpc.getTransaction(signature as Signature, {
            encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0
          }).send();
          if (!tx) return { status: "pending", signature };
          const transaction = finalizedInstructions(tx);
          if (transaction && isClaimSettlementTransaction({
            transaction, programId, reserveToken, escrowTokenAccount, destination, mint,
            claim: claimAddress, contributor: input.contributorAddress,
            workspace, reserveState, reserveAuthority: signer.address
          })) {
            const sourceBefore = allocation.settlementSourceAvailableBefore;
            if (sourceBefore === null || sourceBefore === undefined) return { status: "pending", signature };
            const attached = await attachPayrollSettlementSignature(db, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
              claimAddress, claimCreationSignature,
              settlementSignature: signature, sourceAvailableBefore: sourceBefore
            });
            if (attached.status !== "attached" && attached.status !== "duplicate") {
              return { status: "pending", signature };
            }
            return reconcileSettlement(db, rpc, signer, gasSigner, secret, aesKey, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
              contributorUserId: input.contributorUserId, contributor: input.contributorAddress,
              claim: claimAddress, claimId: allocation.claimId,
              creationSignature: claimCreationSignature, settlementSignature: signature,
              amount: allocation.amountBaseUnits, mint, programId, authority: evidence.authorityAddress,
              commitment: evidence.allocationCommitment, amountCommitment,
              escrowTokenAccount, workspace, reserveState, reserveToken, destination,
              sourceBefore, proofContexts: contexts
            });
          }
        }

        const claimState = await readFinalizedClaimState({
          rpc, programId, workspace, contributor: input.contributorAddress, claim: claimAddress,
          claimId: allocation.claimId, allocationCommitment: evidence.allocationCommitment,
          amountCommitment, escrowTokenAccount
        }).catch(() => null);
        if (!claimState || claimState.status !== "unclaimed" ||
            (claimEscrow.status === "funded" && !claimState.escrowFunded)) {
          return { status: "pending" };
        }
        const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, addresses: contexts
        });
        if (!cleaned) return { status: "pending", warning: "proof_context_cleanup_pending" };
        const released = await releaseUnsubmittedPayrollSettlementAttempt(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
        });
        if (!released) return { status: "pending" };
        beginNewAttempt = true;
      }

      if (allocation.status !== "unclaimed" && allocation.status !== "settlement_pending") {
        throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
      }
      if (beginNewAttempt) {
        const attempt = await beginPayrollSettlementAttempt(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          claimAddress, claimCreationSignature,
          sourceAvailableBefore: "0"
        });
        if (attempt.status === "workspace_busy") return { status: "workspace_busy" };
        if (attempt.status === "pending") return { status: "pending", signature: attempt.signature ?? undefined };
        if (attempt.status === "reserve_not_found") {
          throw new PayrollConfidentialSettlementError("workspace_reserve_not_initialized", 409);
        }
        if (attempt.status !== "started") {
          throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);
        }
      }

      let submittedSignature: string | undefined;
      let proofDurationMs: number | undefined;
      let proofContexts: string[] = allocation.settlementProofContextAddresses ?? [];
      let sequence = createConfidentialSequenceProgress();
      try {
        // Verified inside the try so a failure releases the settlement attempt
        // begun above instead of leaving the workspace blocked on it.
        await verifyAllocationClaimCreation({
          signature: claimCreationSignature, authorityAddress: evidence.authorityAddress,
          workspaceId: input.workspaceId, allocationCommitment: evidence.allocationCommitment,
          claims: [{
            claimId: allocation.claimId, claimAddress,
            contributorAddress: input.contributorAddress,
            amountCommitment,
            amountCommitmentProof: allocation.amountCommitmentProof,
            amountCommitmentLeafIndex: allocation.amountCommitmentLeafIndex,
            escrowTokenAccount
          }]
        }, { workspaceId: input.workspaceId, allocationId: input.allocationId });
        await ensureReserveConfidentialAccount({
          rpc, signer, mint, mintAccount, tokenAddress: reserveToken, elgamal, aesKey
        });
        const reserveTokenAccount = (await fetchToken(rpc, address(reserveToken))).data;
        assertConfidentialAccount(reserveTokenAccount, signer.address, mint, "workspace_reserve_confidential_account_not_ready");
        assertConfidentialStepAllowed(sequence, "reserve_configure");
        await ensureReserveProgramConfigured({
          rpc, gasSigner, signer, programId, authority: evidence.authorityAddress,
          workspace, reserveState, reserveToken, mint
        });
        sequence = advanceConfidentialSequence(sequence, "reserve_configure", "finalized");

        let reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
        if (reserveBalance.confidential.pendingBalance > 0n) {
          assertConfidentialStepAllowed(sequence, "pending_apply_before_deposit");
          const apply = await executePlan(rpc, gasSigner, singleInstructionPlan(
            getApplyConfidentialPendingBalanceInstructionFromToken({
              token: address(reserveToken), tokenAccount: reserveBalance.token,
              authority: signer, elgamalSecretKey: secret, aesKey
            })
          ), undefined, [signer]);
          if (!apply.successful || apply.pending || apply.trackingFailed) {
            throw new PayrollConfidentialSettlementError("reserve_pending_balance_apply_failed", 503);
          }
          sequence = advanceConfidentialSequence(sequence, "pending_apply_before_deposit", "finalized");
          reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
        }

        const amount = BigInt(allocation.amountBaseUnits);
        const amountCommitmentMaterial = derivePayrollAmountCommitmentMaterial({
          amountBaseUnits: allocation.amountBaseUnits,
          claimId: allocation.claimId,
          secretHex: config.PAYLORE_PAYROLL_AMOUNT_COMMITMENT_SECRET!
        });
        if (amountCommitment !== amountCommitmentMaterial.amountCommitment) {
          throw new PayrollConfidentialSettlementError("payroll_amount_commitment_mismatch", 409);
        }
        // The reserve only has to cover the amount while the escrow is still to be funded.
        // Once the transfer has been sent or recorded the reserve is already debited, and
        // requiring the full amount again would block verifying the funding that took it.
        if (claimEscrow.status === "ready" && reserveBalance.confidential.availableBalance < amount) {
          const shortfall = amount - reserveBalance.confidential.availableBalance;
          if (reserveBalance.token.amount < shortfall) {
            throw new PayrollConfidentialSettlementError("reserve_confidential_balance_insufficient", 409);
          }
          assertConfidentialStepAllowed(sequence, "deposit");
          const deposit = await executePlan(rpc, gasSigner, singleInstructionPlan(getConfidentialDepositInstruction({
            token: address(reserveToken), mint: mintAddress, authority: signer,
            amount: shortfall, decimals: mintAccount.decimals
          })), undefined, [signer]);
          if (!deposit.successful || deposit.pending || deposit.trackingFailed) {
            throw new PayrollConfidentialSettlementError("reserve_confidential_deposit_failed", 503);
          }
          sequence = advanceConfidentialSequence(sequence, "deposit", "finalized");
          reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
          if (reserveBalance.confidential.pendingBalance > 0n) {
            assertConfidentialStepAllowed(sequence, "pending_apply_after_deposit");
            const applied = await executePlan(rpc, gasSigner, singleInstructionPlan(
              getApplyConfidentialPendingBalanceInstructionFromToken({
                token: address(reserveToken), tokenAccount: reserveBalance.token,
                authority: signer, elgamalSecretKey: secret, aesKey
              })
            ), undefined, [signer]);
            if (!applied.successful || applied.pending || applied.trackingFailed) {
              throw new PayrollConfidentialSettlementError("reserve_pending_balance_apply_failed", 503);
            }
            sequence = advanceConfidentialSequence(sequence, "pending_apply_after_deposit", "finalized");
            reserveBalance = await readReserveBalance(rpc, reserveToken, secret, aesKey);
          }
        }
        if (claimEscrow.status === "ready" && reserveBalance.confidential.availableBalance < amount) {
          throw new PayrollConfidentialSettlementError("reserve_confidential_balance_insufficient", 409);
        }

        const funding = await fundPayrollClaimEscrow(db, rpc, signer, gasSigner, secret, elgamal, aesKey, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          claimId: allocation.claimId, claim: claimAddress, contributor: input.contributorAddress,
          programId, authority: evidence.authorityAddress, workspace, reserveState, reserveToken,
          escrowTokenAccount, mint, amountBaseUnits: allocation.amountBaseUnits,
          allocationCommitment: evidence.allocationCommitment, amountCommitment,
          proofContexts,
          contextSignatures: allocation.settlementContextSignatures ?? [],
          contextRecordedAt: allocation.updatedAt
        });
        // A funded escrow whose proof cleanup is unfinished still tracks those
        // contexts; the claim waits so that tracking is not dropped below.
        if (funding.status === "pending" || funding.warning) {
          return {
            status: "pending", signature: funding.signature,
            ...(funding.warning ? { warning: funding.warning } : {}),
            ...(funding.stage ? { stage: funding.stage } : {})
          };
        }
        if (funding.status === "retry_ready") return { status: "retry_ready", signature: funding.signature };
        proofContexts = [];

        let escrowBalance = await readReserveBalance(rpc, escrowTokenAccount, secret, aesKey);
        assertConfidentialAccount(escrowBalance.token, signer.address, mint, "payroll_claim_escrow_account_not_ready");
        if (escrowBalance.confidential.pendingBalance > 0n) {
          const applyEscrow = await executePlan(rpc, gasSigner, singleInstructionPlan(
            getApplyConfidentialPendingBalanceInstructionFromToken({
              token: address(escrowTokenAccount), tokenAccount: escrowBalance.token,
              authority: signer, elgamalSecretKey: secret, aesKey
            })
          ), undefined, [signer]);
          if (!applyEscrow.successful || applyEscrow.pending || applyEscrow.trackingFailed) {
            return { status: "pending" };
          }
          escrowBalance = await readReserveBalance(rpc, escrowTokenAccount, secret, aesKey);
        }
        if (escrowBalance.confidential.availableBalance < amount ||
            escrowBalance.confidential.pendingBalance > 0n) {
          throw new PayrollConfidentialSettlementError("payroll_claim_escrow_balance_not_ready", 409);
        }
        const sourceBefore = escrowBalance.confidential.availableBalance.toString();
        if (!await updatePendingPayrollSettlementBalanceSnapshot(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          sourceAvailableBefore: sourceBefore
        })) throw new PayrollConfidentialSettlementError("payroll_claim_state_conflict", 409);

        const [source, target] = await Promise.all([
          fetchToken(rpc, address(escrowTokenAccount)), fetchToken(rpc, address(destination))
        ]);
        const proofStarted = performance.now();
        const rawTransferPlan = await getConfidentialTransferInstructionPlan({
          sourceToken: address(escrowTokenAccount), mint: mintAddress, mintAccount,
          destinationToken: address(destination), sourceTokenAccount: source.data,
          destinationTokenAccount: target.data, authority: signer, amount,
          sourceElgamalKeypair: elgamal, aesKey, payer: gasSigner, rpc
        });
        const transferPlan = rawTransferPlan;
        proofDurationMs = Math.max(0, performance.now() - proofStarted);
        if (transferPlan.kind !== "sequential" || transferPlan.plans.length !== 3 ||
            transferPlan.plans[1]?.kind !== "single") {
          throw new PayrollConfidentialSettlementError("confidential_transfer_plan_invalid", 503);
        }
        proofContexts = getProofContextAddresses(transferPlan.plans[2]!);
        if (proofContexts.length !== 3 || !await setPayrollSettlementProofContexts(db, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, addresses: proofContexts
        })) throw new PayrollConfidentialSettlementError("confidential_proof_contexts_invalid", 503);

        const transferIx = transferPlan.plans[1].instruction;
        const accounts = transferIx.accounts ?? [];
        const transferData = transferIx.data;
        const amountCommitmentContext = accounts[4]?.address;
        if (typeof amountCommitmentContext !== "string" ||
            transferIx.programAddress !== TOKEN_2022_PROGRAM_ADDRESS || !transferData ||
            transferData[0] !== 27 || transferData[1] !== 7 || accounts[0]?.address !== escrowTokenAccount ||
            accounts[1]?.address !== mint || accounts[2]?.address !== destination) {
          throw new PayrollConfidentialSettlementError("confidential_transfer_instruction_invalid", 503);
        }

        assertConfidentialStepAllowed(sequence, "proof_setup");
        const setup = await executePlan(rpc, gasSigner, transferPlan.plans[0]!, async (signature) => {
          if (!await appendPayrollSettlementContextSignature(db, {
            workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, signature
          })) throw new Error("Claim proof setup signature persistence failed.");
        }, [signer]);
        if (setup.pending) return { status: "pending", signature: setup.signatures.at(-1) };
        // Send the transfer only when every proof context really exists, is
        // initialised and is owned by the Gas Tank; otherwise roll back now.
        if (!setup.successful || setup.trackingFailed ||
            !await proofContextsReady(rpc, proofContexts, gasSigner, signer)) {
          const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
            workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, addresses: proofContexts
          });
          if (!cleaned) return { status: "pending", warning: "proof_context_cleanup_pending" };
          await releaseUnsubmittedPayrollSettlementAttempt(db, {
            workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
          });
          throw new PayrollConfidentialSettlementError("confidential_transfer_proof_setup_failed", 503);
        }

        sequence = advanceConfidentialSequence(sequence, "proof_setup", "finalized");
        const boundPlan = bindSettlementPendingStateToConfidentialTransfer(
          transferPlan,
          markSettlementPendingInstruction({
            programId, contributor: input.contributorAddress, workspace, reserveState,
            reserveAuthority: signer.address, reserveToken, mint, claim: claimAddress,
            escrowTokenAccount, destination, amountCommitmentContext
          }),
          { source: escrowTokenAccount, mint, destination }
        );
        if (boundPlan.kind !== "sequential" || boundPlan.plans[1]?.kind !== "sequential") {
          throw new PayrollConfidentialSettlementError("confidential_transfer_plan_invalid", 503);
        }

        const atomicPlan = boundPlan.plans[1];
        let attached = false;
        assertConfidentialStepAllowed(sequence, "confidential_transfer");
        const result = await executePlan(rpc, gasSigner, atomicPlan, async (signature) => {
          submittedSignature = signature;
          try {
            const tracked = await attachPayrollSettlementSignature(db, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
              claimAddress, claimCreationSignature,
              settlementSignature: signature, sourceAvailableBefore: sourceBefore
            });
            attached = tracked.status === "attached" || tracked.status === "duplicate";
          } catch {
            attached = false;
          }
          if (!attached) {
            await appendPayrollSettlementContextSignature(db, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, signature
            }).catch(() => false);
          }
        }, [signer]);
        if (result.pending) return {
          status: "pending", signature: submittedSignature, proofDurationMs,
          warning: "proof_context_cleanup_pending"
        };
        if (!submittedSignature || !result.signatures.includes(submittedSignature)) {
          throw new PayrollConfidentialSettlementError("confidential_transfer_submission_failed", 503);
        }
        const reconciled = await reconcileSettlement(db, rpc, signer, gasSigner, secret, aesKey, {
          workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId,
          contributorUserId: input.contributorUserId, contributor: input.contributorAddress,
          claim: claimAddress, claimId: allocation.claimId, creationSignature: claimCreationSignature,
          settlementSignature: submittedSignature, amount: allocation.amountBaseUnits, mint, programId,
          authority: evidence.authorityAddress, commitment: evidence.allocationCommitment,
          amountCommitment, escrowTokenAccount,
          workspace, reserveState, reserveToken, destination, sourceBefore, proofContexts, proofDurationMs
        });
        if (reconciled.status === "claimed") {
          assertConfidentialStepAllowed(sequence, "confidential_transfer");
          sequence = advanceConfidentialSequence(sequence, "confidential_transfer", "finalized");
        }
        return reconciled;
      } catch (error) {
        if (!(error instanceof PayrollConfidentialSettlementError)) {
          // Record the real cause before it is reduced to a status code.
          logServerFailure("payroll_claim_settlement_unexpected_failure", error, {
            workspaceId: input.workspaceId,
            allocationId: input.allocationId
          });
        }
        if (!submittedSignature) {
          if (proofContexts.length > 0) {
            const cleaned = await cleanupProofContexts(db, rpc, signer, gasSigner, {
              workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId, addresses: proofContexts
            });
            if (!cleaned) return { status: "pending", warning: "proof_context_cleanup_pending" };
          }
          await releaseUnsubmittedPayrollSettlementAttempt(db, {
            workspaceId: input.workspaceId, runId: input.runId, allocationId: input.allocationId
          });
          if (error instanceof PayrollConfidentialSettlementError) throw error;
          throw new PayrollConfidentialSettlementError("confidential_settlement_failed", 503);
        }
        return {
          status: "pending", signature: submittedSignature,
          ...(proofDurationMs === undefined ? {} : { proofDurationMs }),
          warning: "proof_context_cleanup_pending"
        };
      }
    } finally {
      secret.free(); elgamal.free(); aesKey.free();
      derived.elgamalKeypair.secretKey.fill(0); derived.aeKey.fill(0);
    }
    });
  });
}

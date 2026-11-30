import { createHash } from "node:crypto";
import { z } from "zod";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const eventSchema = z.object({
  signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/),
  slot: z.number().int().nonnegative().safe().optional(),
  type: z.string().min(1).max(128).optional(),
  accountData: z.array(
    z.object({ account: z.string().regex(BASE58_ADDRESS) })
  ).max(256).optional()
});

export type NormalizedWebhookEvent = {
  provider: "helius";
  providerEventId: string;
  transactionSignature: string;
  transactionSlot: string | null;
  accountAddress: string | null;
  eventType: string | null;
  payload: {
    signature: string;
    slot: number | null;
    type: string | null;
  };
};

type TransactionBindingEnvelope = {
  slot: number;
  transaction?: {
    signatures?: unknown;
    message?: { accountKeys?: unknown; instructions?: unknown };
  };
};

export function getWebhookTransactionBindingError(input: {
  requestedSignature: string;
  expectedSlot: string | null;
  accountAddress: string | null;
  transaction: TransactionBindingEnvelope;
}): string | null {
  const chainTransaction = input.transaction.transaction;
  if (!chainTransaction || !Array.isArray(chainTransaction.signatures) ||
      !chainTransaction.signatures.includes(input.requestedSignature)) {
    return "transaction_signature_mismatch";
  }
  if (!Number.isSafeInteger(input.transaction.slot)) {
    return "transaction_slot_invalid";
  }
  if (input.expectedSlot !== null &&
      String(input.transaction.slot) !== input.expectedSlot) {
    return "transaction_slot_mismatch";
  }
  if (input.accountAddress !== null) {
    const accountKeys = chainTransaction.message?.accountKeys;
    const publicKeys = Array.isArray(accountKeys)
      ? accountKeys.flatMap((entry) => {
          if (typeof entry === "string") return [entry];
          if (entry && typeof entry === "object" &&
              "pubkey" in entry && typeof entry.pubkey === "string") {
            return [entry.pubkey];
          }
          return [];
        })
      : [];
    if (!publicKeys.includes(input.accountAddress)) {
      return "webhook_account_hint_mismatch";
    }
  }
  return null;
}

function normalizeEvents(payload: unknown): NormalizedWebhookEvent[] | null {
  const parsed = z.array(eventSchema).min(1).max(100).safeParse(payload);
  if (!parsed.success) return null;

  const uniqueEvents = new Map<string, NormalizedWebhookEvent>();
  for (const event of parsed.data) {
    const transactionSlot = event.slot === undefined ? null : String(event.slot);
    const accountAddress = [...new Set(
      (event.accountData ?? []).map((item) => item.account)
    )].sort()[0] ?? null;
    const eventType = event.type ?? null;
    const prior = uniqueEvents.get(event.signature);
    if (prior) {
      if (prior.transactionSlot !== transactionSlot ||
          prior.accountAddress !== accountAddress ||
          prior.eventType !== eventType) {
        return null;
      }
      continue;
    }
    uniqueEvents.set(event.signature, {
      provider: "helius",
      providerEventId: event.signature,
      transactionSignature: event.signature,
      transactionSlot,
      accountAddress,
      eventType,
      payload: {
        signature: event.signature,
        slot: event.slot ?? null,
        type: eventType
      }
    });
  }
  return [...uniqueEvents.values()];
}

export function normalizeHeliusWebhookPayload(
  payload: unknown
): NormalizedWebhookEvent[] | null {
  if (!Array.isArray(payload)) return null;
  return normalizeEvents(payload);
}


export type FinalizeClaimedInstructionMatch =
  | { kind: "not_found" }
  | { kind: "invalid"; errorCode: string }
  | { kind: "found"; authorityAddress: string; claimAddress: string };

const FINALIZE_CLAIMED_DISCRIMINATOR = createHash("sha256")
  .update("global:finalize_claimed")
  .digest()
  .subarray(0, 8);
const INSTRUCTIONS_SYSVAR = "Sysvar1nstructions1111111111111111111111111";

function decodeBase58Instruction(value: string): Uint8Array | null {
  if (!value) return null;
  let number = 0n;
  for (const character of value) {
    const digit = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(character);
    if (digit < 0) return null;
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) {
    bytes.unshift(Number(number & 0xffn));
    number >>= 8n;
  }
  for (const character of value) {
    if (character !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** Identifies the only valid on-chain finalization instruction shape before app-state reconciliation. */
export function findFinalizeClaimedInstruction(input: {
  transaction: TransactionBindingEnvelope;
  payrollProgramId: string;
}): FinalizeClaimedInstructionMatch {
  const message = input.transaction.transaction?.message;
  const instructions = Array.isArray(message?.instructions) ? message.instructions : [];
  const accountKeys = Array.isArray(message?.accountKeys) ? message.accountKeys : [];
  const publicKeys = accountKeys.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (entry && typeof entry === "object" &&
        "pubkey" in entry && typeof entry.pubkey === "string") return [entry.pubkey];
    return [];
  });
  const signers = accountKeys.flatMap((entry) => {
    if (entry && typeof entry === "object" &&
        "pubkey" in entry && typeof entry.pubkey === "string" &&
        "signer" in entry && entry.signer === true) return [entry.pubkey];
    return [];
  });
  let match: { authorityAddress: string; claimAddress: string } | null = null;

  for (const rawInstruction of instructions) {
    if (!rawInstruction || typeof rawInstruction !== "object") continue;
    const instruction = rawInstruction as Record<string, unknown>;
    if (instruction.programId !== input.payrollProgramId ||
        typeof instruction.data !== "string") continue;
    const data = decodeBase58Instruction(instruction.data);
    if (!data || data.length < 8 ||
        !FINALIZE_CLAIMED_DISCRIMINATOR.every((byte, index) => data[index] === byte)) continue;
    if (data.length !== 8) {
      return { kind: "invalid", errorCode: "finalize_claimed_instruction_data_invalid" };
    }
    if (match) {
      return { kind: "invalid", errorCode: "duplicate_finalize_claimed_instruction" };
    }
    const accounts = instruction.accounts;
    if (!Array.isArray(accounts) || accounts.length !== 6 ||
        accounts.some((account) => typeof account !== "string")) {
      return { kind: "invalid", errorCode: "finalize_claimed_account_shape_invalid" };
    }
    const authorityAddress = accounts[3] as string;
    const claimAddress = accounts[4] as string;
    if (accounts.some((account) => !publicKeys.includes(account as string))) {
      return { kind: "invalid", errorCode: "finalize_claimed_account_mapping_invalid" };
    }
    if (!authorityAddress || !claimAddress ||
        accounts[5] !== INSTRUCTIONS_SYSVAR ||
        !signers.includes(authorityAddress)) {
      return { kind: "invalid", errorCode: "finalize_claimed_authority_not_verified" };
    }
    match = { authorityAddress, claimAddress };
  }
  return match ? { kind: "found", ...match } : { kind: "not_found" };
}

export function getFinalizedLedgerReconciliationDisposition(
  workspaceIds: string[]
): "not_reconciled" | "reconciled" | "ambiguous_workspace" {
  const unique = new Set(workspaceIds.filter((workspaceId) => workspaceId.length > 0));
  if (unique.size === 0) return "not_reconciled";
  return unique.size === 1 ? "reconciled" : "ambiguous_workspace";
}


export type RecoverClaimInstructionMatch =
  | { kind: "not_found" }
  | { kind: "invalid"; errorCode: string }
  | {
      kind: "found";
      contributorAddress: string;
      workspaceAddress: string;
      reserveStateAddress: string;
      reserveAuthorityAddress: string;
      reserveTokenAccount: string;
      mint: string;
      claimAddress: string;
      escrowTokenAccount: string;
      amountCommitmentContext: string;
      reasonCommitment: string;
    };

const RECOVER_CLAIM_DISCRIMINATOR = createHash("sha256")
  .update("global:recover_claim")
  .digest()
  .subarray(0, 8);
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/**
 * The leading accounts of a Token-2022 confidential `Transfer` in raw instruction
 * order: source, mint, destination, then the proof accounts.
 *
 * A `jsonParsed` response reports this instruction in one of two shapes. When the
 * node's Token-2022 parser decodes it there is no `data` or `accounts`, only a
 * `parsed.info` object with named fields. When the parser does not, it is a
 * partially decoded instruction with raw base58 `data` and an `accounts` list.
 * Both are accepted. The decoded form is mapped back to raw positions the way the
 * Agave parser assigns them (the instructions sysvar first when proofs are read
 * from instruction offsets, then the equality, ciphertext-validity and range
 * proof accounts), so the binding is checked at the positions the Payroll Program
 * checks on-chain.
 */
function confidentialTransferAccounts(instruction: Record<string, unknown>): string[] | null {
  if (instruction.programId !== TOKEN_2022_PROGRAM_ID) return null;
  if (typeof instruction.data === "string") {
    const data = decodeBase58Instruction(instruction.data);
    if (!data || data.length < 2 || data[0] !== 27 || data[1] !== 7) return null;
    const accounts = instruction.accounts;
    return Array.isArray(accounts) && accounts.every((account) => typeof account === "string")
      ? accounts as string[]
      : null;
  }
  const parsed = instruction.parsed;
  if (!parsed || typeof parsed !== "object") return null;
  const { type, info } = parsed as { type?: unknown; info?: unknown };
  if (type !== "confidentialTransfer" || !info || typeof info !== "object") return null;
  const fields = info as Record<string, unknown>;
  const accounts: string[] = [];
  for (const name of ["source", "mint", "destination"]) {
    const value = fields[name];
    if (typeof value !== "string") return null;
    accounts.push(value);
  }
  for (const name of [
    "instructionsSysvar",
    "equalityProofContextStateAccount",
    "ciphertextValidityProofContextStateAccount",
    "rangeProofContextStateAccount"
  ]) {
    const value = fields[name];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    accounts.push(value);
  }
  return accounts;
}

/** Trusts recovery only when the ten-account Anchor instruction is atomically adjacent to its exact escrow-to-reserve transfer. */
export function findRecoverClaimInstruction(input: {
  transaction: TransactionBindingEnvelope;
  payrollProgramId: string;
}): RecoverClaimInstructionMatch {
  const message = input.transaction.transaction?.message;
  const instructions = Array.isArray(message?.instructions) ? message.instructions : [];
  const accountKeys = Array.isArray(message?.accountKeys) ? message.accountKeys : [];
  const publicKeys = accountKeys.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (entry && typeof entry === "object" && "pubkey" in entry && typeof entry.pubkey === "string") {
      return [entry.pubkey];
    }
    return [];
  });
  const signers = accountKeys.flatMap((entry) => {
    if (entry && typeof entry === "object" &&
        "pubkey" in entry && typeof entry.pubkey === "string" &&
        "signer" in entry && entry.signer === true) return [entry.pubkey];
    return [];
  });
  let result: Extract<RecoverClaimInstructionMatch, { kind: "found" }> | null = null;
  let matchingTransfers = 0;

  for (const [index, raw] of instructions.entries()) {
    if (!raw || typeof raw !== "object") continue;
    const instruction = raw as Record<string, unknown>;
    if (instruction.programId !== input.payrollProgramId || typeof instruction.data !== "string") continue;
    const data = decodeBase58Instruction(instruction.data);
    if (!data || data.length < 8 ||
        !RECOVER_CLAIM_DISCRIMINATOR.every((byte, offset) => data[offset] === byte)) continue;
    if (data.length !== 40) return { kind: "invalid", errorCode: "recover_claim_instruction_data_invalid" };
    if (result) return { kind: "invalid", errorCode: "duplicate_recover_claim_instruction" };

    const rawAccounts = instruction.accounts;
    if (!Array.isArray(rawAccounts) || rawAccounts.length !== 10 ||
        rawAccounts.some((account) => typeof account !== "string")) {
      return { kind: "invalid", errorCode: "recover_claim_account_shape_invalid" };
    }
    const accounts = rawAccounts as string[];
    if (accounts.some((account) => !publicKeys.includes(account))) {
      return { kind: "invalid", errorCode: "recover_claim_account_mapping_invalid" };
    }
    if (!signers.includes(accounts[3])) {
      return { kind: "invalid", errorCode: "recover_claim_reserve_authority_not_verified" };
    }
    if (accounts[8] !== INSTRUCTIONS_SYSVAR || !accounts[9]) {
      return { kind: "invalid", errorCode: "recover_claim_context_account_invalid" };
    }

    const prior = instructions[index - 1];
    if (!prior || typeof prior !== "object") {
      return { kind: "invalid", errorCode: "recover_claim_transfer_not_atomically_bound" };
    }
    const transferAccounts = confidentialTransferAccounts(prior as Record<string, unknown>);
    const transferIsBound = transferAccounts !== null &&
      transferAccounts.length >= 5 &&
      transferAccounts[0] === accounts[7] &&
      transferAccounts[1] === accounts[5] &&
      transferAccounts[2] === accounts[4] &&
      transferAccounts[4] === accounts[9];
    if (!transferIsBound) {
      return { kind: "invalid", errorCode: "recover_claim_transfer_not_atomically_bound" };
    }

    matchingTransfers++;
    result = {
      kind: "found",
      contributorAddress: accounts[0],
      workspaceAddress: accounts[1],
      reserveStateAddress: accounts[2],
      reserveAuthorityAddress: accounts[3],
      reserveTokenAccount: accounts[4],
      mint: accounts[5],
      claimAddress: accounts[6],
      escrowTokenAccount: accounts[7],
      amountCommitmentContext: accounts[9],
      reasonCommitment: Buffer.from(data.subarray(8)).toString("hex")
    };
  }
  if (result && matchingTransfers !== 1) {
    return { kind: "invalid", errorCode: "recover_claim_transfer_not_atomically_bound" };
  }
  return result ?? { kind: "not_found" };
}

/**
 * The current `create_claim` instruction layout, taken from the Payroll Program
 * source (`programs/payroll/src/lib.rs`: the `create_claim` arguments and the
 * `CreateClaim` accounts struct) and mirrored by the IDL that
 * `scripts/audit-payroll-program-idl.mjs` audits. Update all three together.
 *
 * Instruction data (Anchor, Borsh):
 *   0..8      discriminator            sha256("global:create_claim")[..8]
 *   8..40     claim_id                 [u8; 32]
 *   40..72    allocation_commitment    [u8; 32]
 *   72..104   amount_commitment        [u8; 32]
 *   104..108  amount_commitment_leaf_index  u32 little-endian
 *   108..112  amount_commitment_proof length n  u32 little-endian
 *   112..     amount_commitment_proof  n * [u8; 32]
 *   then      escrow_token_account     [u8; 32]
 *   => exactly 144 + 32 * n bytes
 *
 * Accounts, in order: authority, payer, contributor, workspace, claim, system_program.
 */
const CREATE_CLAIM_DISCRIMINATOR = createHash("sha256")
  .update("global:create_claim")
  .digest()
  .subarray(0, 8);
const CREATE_CLAIM_FIXED_DATA_LENGTH = 144;
const CREATE_CLAIM_ACCOUNT_COUNT = 6;
/** Deepest amount-commitment proof the verifier and the sponsorship route accept. */
const MAX_AMOUNT_COMMITMENT_PROOF_DEPTH = 16;

export type CreateClaimInstructionMatch = {
  claimId: string;
  allocationCommitment: string;
  authorityAddress: string;
  payerAddress: string;
  contributorAddress: string;
  workspaceAddress: string;
  claimAddress: string;
};

/**
 * Parses one program instruction as a current-layout `create_claim`. Returns
 * null for anything else, including a `create_claim` discriminator whose data
 * length, proof length or account count is not the exact current layout, so an
 * unrecognized layout is never treated as a claim. Field-level agreement with
 * the approved payroll (amount commitment, proof, escrow, PDA) is checked
 * afterwards by `verifyPayrollClaimTransaction`, not here.
 */
export function parseCreateClaimInstruction(
  instruction: Record<string, unknown>,
  payrollProgramId: string
): CreateClaimInstructionMatch | null {
  if (instruction.programId !== payrollProgramId ||
      typeof instruction.data !== "string" ||
      !Array.isArray(instruction.accounts)) return null;
  const data = decodeBase58Instruction(instruction.data);
  if (!data || data.length < CREATE_CLAIM_FIXED_DATA_LENGTH ||
      !CREATE_CLAIM_DISCRIMINATOR.every((byte, index) => data[index] === byte)) return null;
  const proofLength = new DataView(data.buffer, data.byteOffset, data.byteLength)
    .getUint32(108, true);
  if (proofLength > MAX_AMOUNT_COMMITMENT_PROOF_DEPTH ||
      data.length !== CREATE_CLAIM_FIXED_DATA_LENGTH + proofLength * 32) return null;
  const accounts = instruction.accounts;
  if (accounts.length !== CREATE_CLAIM_ACCOUNT_COUNT ||
      accounts.some((account) => typeof account !== "string")) return null;
  const [authorityAddress, payerAddress, contributorAddress, workspaceAddress, claimAddress] =
    accounts as string[];
  return {
    claimId: Buffer.from(data.subarray(8, 40)).toString("hex"),
    allocationCommitment: Buffer.from(data.subarray(40, 72)).toString("hex"),
    authorityAddress: authorityAddress!,
    payerAddress: payerAddress!,
    contributorAddress: contributorAddress!,
    workspaceAddress: workspaceAddress!,
    claimAddress: claimAddress!
  };
}

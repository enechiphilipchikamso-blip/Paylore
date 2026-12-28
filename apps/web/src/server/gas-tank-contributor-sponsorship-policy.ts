import { getAddressDecoder } from "@solana/kit";
import {
  MAX_WALLET_ADDED_INSTRUCTIONS,
  isWalletAdditionProgram,
  type WalletAddedInstruction
} from "../components/workspace/sponsored-wallet-additions";
import {
  GasTankSponsorshipPolicyError,
  assertAllowedWalletAdditions,
  compiledAccountRole,
  countOwnInstructions,
  type DecodedSetupMessage
} from "./gas-tank-sponsorship-policy";
import {
  CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO,
  CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO,
  SPL_MEMO_PROGRAM_ADDRESS
} from "./sponsored-authorization-memos";

/**
 * Allowlists for the two contributor-owned sponsored families that run several
 * Gas-Tank-paid transactions: eligible CloseAccount and cash-out (applying the pending
 * balance, the withdrawal and the optional unwrap).
 *
 * Every transaction the relay signs for the Gas Tank must satisfy all of these:
 *  - the Gas Tank is the fee payer and appears only as the funder, authority or
 *    rent destination of temporary proof and record accounts it controls, and,
 *    in a cash-out unwrap, as the one-time funder of the contributor's own
 *    Circle-USDC associated account (a permanent cost: that rent is never
 *    returned to it). It is never a token authority, owner, source or
 *    destination of any value;
 *  - the contributor's own signature is present, carried by exactly one memo;
 *  - every signer is the Gas Tank, the contributor, or an account that this same
 *    transaction creates;
 *  - no address-table lookups and no program outside the lists below, except that a
 *    wallet may add priority-fee and Lighthouse guard instructions around the plan:
 *    `reviewWalletAdditions` (components/workspace/sponsored-wallet-additions.ts) defines
 *    what is accepted, and the browser applies the same review after the wallet signs.
 */

export type ContributorSponsoredFamily = "confidential_account_close" | "contributor_cash_out";

export type ContributorSponsoredAction =
  | "apply_pending_balance"
  | "create_proof_account"
  | "verify_proof"
  | "close_proof_account"
  | "stage_proof_record"
  | "empty_account"
  | "close_account"
  | "withdraw"
  | "create_destination_account"
  | "unwrap";

export type ContributorUnwrapExpectation = {
  tokenWrapProgramAddress: string;
  circleMintAddress: string;
  /** The contributor's own classic-SPL Circle USDC associated account. */
  circleTokenAccountAddress: string;
  /** Account addresses of the SDK-built unwrap instruction, in order. */
  unwrapAccounts: readonly string[];
};

const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";
export const ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS = "ZkE1Gama1Proof11111111111111111111111111111";
export const RECORD_PROGRAM_ADDRESS = "recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5";
const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const CLASSIC_TOKEN_PROGRAM_ADDRESS = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const TOKEN_2022_CONFIDENTIAL_TRANSFER_EXTENSION = 27;
const CONFIDENTIAL_EMPTY_ACCOUNT = 4;
const CONFIDENTIAL_WITHDRAW = 6;
const CONFIDENTIAL_APPLY_PENDING_BALANCE = 8;
const TOKEN_2022_CLOSE_ACCOUNT = 9;
const TOKEN_WRAP_UNWRAP = 2;
const WRAPPED_USDC_DECIMALS = 6;

const ZK_CLOSE_CONTEXT_STATE = 0;
const ZK_VERIFY_ZERO_CIPHERTEXT = 1;
const ZK_VERIFY_CIPHERTEXT_COMMITMENT_EQUALITY = 3;
const ZK_VERIFY_BATCHED_RANGE_PROOF_U64 = 6;
/** `[discriminator, u32 record offset]`: the proof is read from a record account instead of inline. */
const ZK_RECORD_FORM_DATA_LENGTH = 5;

const RECORD_INITIALIZE = 0;
const RECORD_WRITE = 1;
const RECORD_CLOSE_ACCOUNT = 3;

/** Largest single temporary account the Gas Tank may fund: a proof context or a staged proof record. */
export const MAX_CONTRIBUTOR_PROOF_ACCOUNT_RENT_LAMPORTS = 10_000_000n;
/** Temporary rent the Gas Tank may front in one transaction. It is returned when the account is closed. */
export const MAX_CONTRIBUTOR_SPONSORED_RENT_PER_TRANSACTION_LAMPORTS = 12_000_000n;
/**
 * What the Gas Tank (and, in Archive, the frozen sponsor budget) must be able to cover before a
 * whole operation starts, so a plan is never begun that cannot finish. Close fronts one proof
 * context (about 1.8M lamports) that it returns in the same transaction. Cash-out has three
 * temporary accounts open at its peak (about 12.8M lamports for the equality context, the staged
 * range-proof record and the range context) plus the fees of its four transactions; both figures
 * keep a margin over today's rent schedule.
 */
export const MAX_SPONSORED_CLOSE_OPERATION_COST_LAMPORTS = 5_000_000n;
export const MAX_SPONSORED_CASH_OUT_OPERATION_COST_LAMPORTS = 15_000_000n;
const MAX_PROOF_CONTEXT_SPACE_BYTES = 1_024n;
const MAX_PROOF_RECORD_SPACE_BYTES = 2_048n;
const MAX_INSTRUCTIONS_PER_TRANSACTION = 12;
const TEXT = new TextEncoder();

/** Twice the rent-exempt minimum of today's schedule, so a rent change cannot strand a valid plan. */
function rentCeilingForSpace(space: bigint): bigint {
  return (space + 128n) * 6_960n * 2n;
}

/** A classic SPL Token account: the contributor's Circle-USDC associated account. */
const CLASSIC_TOKEN_ACCOUNT_SPACE_BYTES = 165n;
/**
 * The most rent the Gas Tank may front to create the contributor's Circle-USDC associated account
 * during an unwrap. Unlike proof-account rent it never comes back: the account belongs to the
 * contributor, so this is a permanent sponsored account-rent cost. It is counted in full by the
 * per-transaction cost limit, the Gas Tank balance reservation and the Archive reservation (where
 * the finalized Gas Tank debit then replaces it), and it is never entered in the proof-rent ledger.
 */
export const MAX_SPONSORED_CIRCLE_TOKEN_ACCOUNT_RENT_LAMPORTS =
  rentCeilingForSpace(CLASSIC_TOKEN_ACCOUNT_SPACE_BYTES);

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function reject(code: string, detail?: string): never {
  throw new GasTankSponsorshipPolicyError(code, detail);
}

export function assertAllowedContributorSponsoredMessage(input: {
  family: ContributorSponsoredFamily;
  message: DecodedSetupMessage;
  feePayerAddress: string;
  ownerAddress: string;
  mintAddress: string;
  tokenAccountAddress: string;
  token2022ProgramAddress: string;
  /** Only the cash-out family may unwrap, and only when the approved Token Wrap path is configured. */
  unwrap?: ContributorUnwrapExpectation;
}): { reservedRentLamports: bigint; actions: ReadonlySet<ContributorSponsoredAction> } {
  const { message, family, feePayerAddress, ownerAddress, mintAddress, tokenAccountAddress } = input;
  const closeFamily = family === "confidential_account_close";
  const memo = TEXT.encode(
    closeFamily ? CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO : CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO
  );

  if (
    message.version !== 0 ||
    message.addressTableLookups?.length ||
    message.instructions.length < 2 ||
    message.instructions.length > MAX_INSTRUCTIONS_PER_TRANSACTION + MAX_WALLET_ADDED_INSTRUCTIONS ||
    countOwnInstructions(message) > MAX_INSTRUCTIONS_PER_TRANSACTION ||
    message.staticAccounts[0] !== feePayerAddress ||
    ownerAddress === feePayerAddress
  ) {
    reject("sponsored_transaction_invalid");
  }
  const roleAt = (index: number) => compiledAccountRole(message, index);
  const addressAt = (index: number): string | undefined => message.staticAccounts[index];
  if (!roleAt(0).signer || !roleAt(0).writable) reject("sponsored_fee_payer_denied");
  if (!message.staticAccounts.some((account, index) => account === ownerAddress && roleAt(index).signer)) {
    reject("sponsored_owner_signature_required");
  }

  /** Accounts that no sponsored instruction may treat as a temporary proof or record account. */
  const reserved = new Set([ownerAddress, feePayerAddress, tokenAccountAddress, mintAddress]);
  const created = new Set<string>();
  const actions = new Set<ContributorSponsoredAction>();
  const walletAdded: WalletAddedInstruction[] = [];
  const addressDecoder = getAddressDecoder();
  let memoCount = 0;
  let rentLamports = 0n;
  let createdDestinationAccounts = 0;

  const requireSigner = (index: number, expected: string): boolean =>
    addressAt(index) === expected && roleAt(index).signer;
  const requireWritable = (index: number, expected: string): boolean =>
    addressAt(index) === expected && roleAt(index).writable;
  /** A temporary account: never the contributor, the Gas Tank, the token account or the mint. */
  const temporaryAccount = (index: number): string => {
    const account = addressAt(index);
    if (!account || reserved.has(account)) reject("sponsored_proof_account_denied");
    return account as string;
  };

  for (const instruction of message.instructions) {
    const accounts = instruction.accountIndices ?? [];
    const data = instruction.data;
    if (
      !Number.isInteger(instruction.programAddressIndex) ||
      instruction.programAddressIndex < 0 ||
      instruction.programAddressIndex >= message.staticAccounts.length ||
      !Array.isArray(accounts) ||
      accounts.some((index) => !Number.isInteger(index) || index < 0 || index >= message.staticAccounts.length) ||
      !(data instanceof Uint8Array)
    ) {
      reject("sponsored_instruction_invalid");
    }
    const program = addressAt(instruction.programAddressIndex);
    const bytes = data as Uint8Array;

    // Priority-fee and guard instructions a wallet adds around the plan. They are judged together
    // once the plan's own instructions have been checked, and never count as the plan's action.
    if (program !== undefined && isWalletAdditionProgram(program)) {
      walletAdded.push({
        programAddress: program,
        accounts: accounts.map((index) => ({
          address: addressAt(index) as string,
          signer: roleAt(index).signer
        })),
        data: bytes
      });
      continue;
    }

    if (program === SPL_MEMO_PROGRAM_ADDRESS) {
      if (accounts.length !== 1 || !requireSigner(accounts[0], ownerAddress) || !equalBytes(bytes, memo)) {
        reject("sponsored_memo_instruction_denied");
      }
      memoCount += 1;
      continue;
    }

    if (program === SYSTEM_PROGRAM_ADDRESS) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (
        bytes.length !== 52 ||
        view.getUint32(0, true) !== 0 ||
        accounts.length !== 2 ||
        !requireSigner(accounts[0], feePayerAddress) ||
        !requireWritable(accounts[0], feePayerAddress) ||
        !roleAt(accounts[1]).signer ||
        !roleAt(accounts[1]).writable
      ) {
        reject("sponsored_system_instruction_denied");
      }
      const account = temporaryAccount(accounts[1]);
      const lamports = view.getBigUint64(4, true);
      const space = view.getBigUint64(12, true);
      const owningProgram = addressDecoder.decode(bytes.subarray(20, 52));
      const isProofContext = owningProgram === ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS;
      const isProofRecord = !closeFamily && owningProgram === RECORD_PROGRAM_ADDRESS;
      if (
        (!isProofContext && !isProofRecord) ||
        created.has(account) ||
        space <= 0n ||
        space > (isProofContext ? MAX_PROOF_CONTEXT_SPACE_BYTES : MAX_PROOF_RECORD_SPACE_BYTES) ||
        lamports <= 0n ||
        lamports > MAX_CONTRIBUTOR_PROOF_ACCOUNT_RENT_LAMPORTS ||
        lamports > rentCeilingForSpace(space)
      ) {
        reject("sponsored_proof_account_denied");
      }
      created.add(account);
      rentLamports += lamports;
      if (rentLamports > MAX_CONTRIBUTOR_SPONSORED_RENT_PER_TRANSACTION_LAMPORTS) {
        reject("sponsored_rent_limit_exceeded");
      }
      actions.add("create_proof_account");
      continue;
    }

    if (program === ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS) {
      const discriminator = bytes[0];
      if (discriminator === ZK_CLOSE_CONTEXT_STATE) {
        // The rent of a context account returns to the Gas Tank that funded it, never to the contributor.
        if (
          bytes.length !== 1 ||
          accounts.length !== 3 ||
          !requireWritable(accounts[1], feePayerAddress) ||
          !requireSigner(accounts[2], feePayerAddress)
        ) {
          reject("sponsored_proof_instruction_denied");
        }
        temporaryAccount(accounts[0]);
        actions.add("close_proof_account");
        continue;
      }
      const verifiesPermittedProof = closeFamily
        ? discriminator === ZK_VERIFY_ZERO_CIPHERTEXT
        : discriminator === ZK_VERIFY_CIPHERTEXT_COMMITMENT_EQUALITY ||
          discriminator === ZK_VERIFY_BATCHED_RANGE_PROOF_U64;
      if (!verifiesPermittedProof || bytes.length < 2) reject("sponsored_proof_instruction_denied");
      const recordForm = bytes.length === ZK_RECORD_FORM_DATA_LENGTH;
      const contextIndex = recordForm ? accounts[1] : accounts[0];
      const authorityIndex = recordForm ? accounts[2] : accounts[1];
      if (
        accounts.length !== (recordForm ? 3 : 2) ||
        !requireSigner(authorityIndex, feePayerAddress)
      ) {
        reject("sponsored_proof_instruction_denied");
      }
      // A proof may only be written into a context account that this transaction created for the Gas Tank.
      const context = temporaryAccount(contextIndex);
      if (!created.has(context)) reject("sponsored_proof_instruction_denied");
      if (recordForm) {
        temporaryAccount(accounts[0]);
        if (roleAt(accounts[0]).signer) reject("sponsored_proof_instruction_denied");
      }
      actions.add("verify_proof");
      continue;
    }

    if (!closeFamily && program === RECORD_PROGRAM_ADDRESS) {
      const discriminator = bytes[0];
      if (discriminator === RECORD_INITIALIZE) {
        if (
          bytes.length !== 1 ||
          accounts.length !== 2 ||
          !requireSigner(accounts[1], feePayerAddress) ||
          !created.has(temporaryAccount(accounts[0]))
        ) {
          reject("sponsored_record_instruction_denied");
        }
      } else if (discriminator === RECORD_WRITE) {
        if (
          bytes.length < 13 ||
          bytes.length > 1_232 ||
          accounts.length !== 2 ||
          !requireSigner(accounts[1], feePayerAddress)
        ) {
          reject("sponsored_record_instruction_denied");
        }
        temporaryAccount(accounts[0]);
      } else if (discriminator === RECORD_CLOSE_ACCOUNT) {
        // The rent of a staged proof record returns to the Gas Tank that funded it.
        if (
          bytes.length !== 1 ||
          accounts.length !== 3 ||
          !requireSigner(accounts[1], feePayerAddress) ||
          !requireWritable(accounts[2], feePayerAddress)
        ) {
          reject("sponsored_record_instruction_denied");
        }
        temporaryAccount(accounts[0]);
      } else {
        reject("sponsored_record_instruction_denied");
      }
      actions.add("stage_proof_record");
      continue;
    }

    if (program === input.token2022ProgramAddress) {
      if (
        closeFamily &&
        bytes.length === 3 &&
        bytes[0] === TOKEN_2022_CONFIDENTIAL_TRANSFER_EXTENSION &&
        bytes[1] === CONFIDENTIAL_EMPTY_ACCOUNT &&
        bytes[2] === 0 &&
        accounts.length === 3 &&
        requireWritable(accounts[0], tokenAccountAddress) &&
        requireSigner(accounts[2], ownerAddress)
      ) {
        temporaryAccount(accounts[1]);
        actions.add("empty_account");
        continue;
      }
      if (
        closeFamily &&
        bytes.length === 1 &&
        bytes[0] === TOKEN_2022_CLOSE_ACCOUNT &&
        accounts.length === 3 &&
        requireWritable(accounts[0], tokenAccountAddress) &&
        // The returned rent belongs to the contributor, who is also the closing authority.
        requireWritable(accounts[1], ownerAddress) &&
        requireSigner(accounts[2], ownerAddress)
      ) {
        actions.add("close_account");
        continue;
      }
      // Applying the pending balance moves value only inside the contributor's own account, so the
      // Gas Tank pays nothing but the network fee. Only the contributor's recorded confidential
      // account may be the target, and the contributor must sign as its owner.
      if (!closeFamily && isConfidentialApplyPendingBalance(bytes) &&
          accounts.length === 2 &&
          requireWritable(accounts[0], tokenAccountAddress) &&
          requireSigner(accounts[1], ownerAddress)) {
        actions.add("apply_pending_balance");
        continue;
      }
      if (!closeFamily && isConfidentialWithdraw(bytes) &&
          accounts.length === 5 &&
          requireWritable(accounts[0], tokenAccountAddress) &&
          addressAt(accounts[1]) === mintAddress &&
          requireSigner(accounts[4], ownerAddress)) {
        const equality = temporaryAccount(accounts[2]);
        const range = temporaryAccount(accounts[3]);
        if (equality === range) reject("sponsored_token_instruction_denied");
        actions.add("withdraw");
        continue;
      }
      reject("sponsored_token_instruction_denied");
    }

    if (!closeFamily && input.unwrap && program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) {
      const unwrap = input.unwrap;
      // A sponsored cash-out pays for the whole of its own steps: when the contributor's Circle-USDC
      // account is missing the Gas Tank funds it, and the contributor is never charged part of a
      // transaction the Gas Tank is shown as sponsoring. Only one idempotent creation is allowed, and
      // only of the exact account the unwrap pays into: the contributor's own associated account for
      // the approved Circle mint under the classic token program, derived on the server and never
      // taken from the request. Any other funder, account, owner, mint or program is refused.
      if (
        createdDestinationAccounts > 0 ||
        !(bytes.length === 1 && bytes[0] === 1) ||
        accounts.length !== 6 ||
        !requireSigner(accounts[0], feePayerAddress) ||
        !requireWritable(accounts[0], feePayerAddress) ||
        !requireWritable(accounts[1], unwrap.circleTokenAccountAddress) ||
        addressAt(accounts[2]) !== ownerAddress ||
        addressAt(accounts[3]) !== unwrap.circleMintAddress ||
        addressAt(accounts[4]) !== SYSTEM_PROGRAM_ADDRESS ||
        addressAt(accounts[5]) !== CLASSIC_TOKEN_PROGRAM_ADDRESS
      ) {
        reject("sponsored_associated_account_denied");
      }
      createdDestinationAccounts += 1;
      rentLamports += MAX_SPONSORED_CIRCLE_TOKEN_ACCOUNT_RENT_LAMPORTS;
      actions.add("create_destination_account");
      continue;
    }

    if (!closeFamily && input.unwrap && program === input.unwrap.tokenWrapProgramAddress) {
      const expected = input.unwrap.unwrapAccounts;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (
        bytes.length !== 9 ||
        bytes[0] !== TOKEN_WRAP_UNWRAP ||
        view.getBigUint64(1, true) <= 0n ||
        accounts.length !== expected.length ||
        accounts.some((index, position) => addressAt(index) !== expected[position]) ||
        !requireSigner(accounts[accounts.length - 1], ownerAddress)
      ) {
        reject("sponsored_unwrap_instruction_denied");
      }
      actions.add("unwrap");
      continue;
    }

    reject("sponsored_program_denied", `program ${program}`);
  }

  // The plan's own temporary accounts sign for themselves, so a check that lists one of them
  // as a signer is not asking for a signature the request does not already need.
  assertAllowedWalletAdditions(walletAdded, new Set([feePayerAddress, ownerAddress, ...created]));
  if (memoCount !== 1) reject("sponsored_memo_instruction_denied");
  if (actions.size === 0) reject("sponsored_instruction_missing");
  // Applying the pending balance is a transaction of its own. It is never combined with proof
  // accounts, a withdrawal or an unwrap, so each of those keeps its own reviewed shape.
  if (actions.has("apply_pending_balance") && actions.size !== 1) {
    reject("sponsored_token_instruction_denied");
  }
  // The Gas Tank pays for the Circle-USDC account only as part of an actual unwrap into it, never
  // as a transaction of its own.
  if (actions.has("create_destination_account") && !actions.has("unwrap")) {
    reject("sponsored_associated_account_denied");
  }
  for (let index = 0; index < message.header.numSignerAccounts; index += 1) {
    const signer = addressAt(index);
    if (signer !== feePayerAddress && signer !== ownerAddress && !(signer && created.has(signer))) {
      reject("sponsored_signer_denied");
    }
  }
  return { reservedRentLamports: rentLamports, actions };
}

function isConfidentialApplyPendingBalance(bytes: Uint8Array): boolean {
  // [27, 8, expected pending balance credit counter u64, new decryptable available balance 36 bytes]
  return bytes.length === 46 &&
    bytes[0] === TOKEN_2022_CONFIDENTIAL_TRANSFER_EXTENSION &&
    bytes[1] === CONFIDENTIAL_APPLY_PENDING_BALANCE;
}

function isConfidentialWithdraw(bytes: Uint8Array): boolean {
  // [27, 6, amount u64, decimals u8, new decryptable balance 36 bytes, equality offset i8, range offset i8]
  if (
    bytes.length !== 49 ||
    bytes[0] !== TOKEN_2022_CONFIDENTIAL_TRANSFER_EXTENSION ||
    bytes[1] !== CONFIDENTIAL_WITHDRAW ||
    bytes[10] !== WRAPPED_USDC_DECIMALS ||
    // Both proofs must come from the context accounts, not from sibling instructions.
    bytes[47] !== 0 ||
    bytes[48] !== 0
  ) {
    return false;
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(2, true) > 0n;
}

export type ContributorProofAccountCreation = {
  address: string;
  kind: "zk_context_state" | "record";
  ownerProgram: string;
  lamports: bigint;
};

/**
 * The temporary proof and record accounts a transaction funds from the Gas Tank, in message order.
 * Only call it on a message that already passed {@link assertAllowedContributorSponsoredMessage}:
 * the allowlist is what guarantees these are the only accounts the Gas Tank can fund, that the
 * Gas Tank is their authority and that their rent returns to it.
 */
export function listContributorProofAccountCreations(
  message: DecodedSetupMessage,
  feePayerAddress: string
): ContributorProofAccountCreation[] {
  const addressDecoder = getAddressDecoder();
  const created: ContributorProofAccountCreation[] = [];
  for (const instruction of message.instructions) {
    if (message.staticAccounts[instruction.programAddressIndex] !== SYSTEM_PROGRAM_ADDRESS) continue;
    const bytes = instruction.data;
    const accounts = instruction.accountIndices ?? [];
    if (!(bytes instanceof Uint8Array) || bytes.length !== 52 || accounts.length !== 2) continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== 0) continue;
    if (message.staticAccounts[accounts[0]!] !== feePayerAddress) continue;
    const account = message.staticAccounts[accounts[1]!];
    const ownerProgram = addressDecoder.decode(bytes.subarray(20, 52));
    if (!account) continue;
    if (ownerProgram === ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS) {
      created.push({ address: account, kind: "zk_context_state", ownerProgram, lamports: view.getBigUint64(4, true) });
    } else if (ownerProgram === RECORD_PROGRAM_ADDRESS) {
      created.push({ address: account, kind: "record", ownerProgram, lamports: view.getBigUint64(4, true) });
    }
  }
  return created;
}

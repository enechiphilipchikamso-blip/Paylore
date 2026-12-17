import "server-only";

import {
  address,
  type Address
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  TOKEN_2022_PROGRAM_ADDRESS
} from "@solana-program/token-2022";
import { readSolanaRpc } from "./rpc";
import { readJsonEncodedTransaction, type JsonEncodedTransaction } from "./transaction-instructions";

// Token-2022 instruction tags: ConfidentialTransferExtension (27) wraps
// ConfigureAccount (2); CloseAccount is 9.
const CONFIDENTIAL_TRANSFER_EXTENSION = 27;
const CONFIGURE_CONFIDENTIAL_ACCOUNT = 2;
const CLOSE_ACCOUNT = 9;

export class ConfidentialAccountVerificationError extends Error {
  constructor(
    readonly code: "confidential_account_not_ready",
    message: string = code
  ) {
    super(message);
    this.name = "ConfidentialAccountVerificationError";
  }
}

function hasAccountExtension(info: Record<string, unknown>, expectedExtension: string): boolean {
  if (!Array.isArray(info.extensions)) return false;
  return info.extensions.some((value) => {
    const extension = object(value);
    const name = extension?.extension;
    return typeof name === "string" &&
      name.replace(/[^a-z]/gi, "").toLowerCase() === expectedExtension;
  });
}

function accountExtensionState(info: Record<string, unknown>, expectedExtension: string): Record<string, unknown> | null {
  if (!Array.isArray(info.extensions)) return null;
  for (const value of info.extensions) {
    const extension = object(value);
    if (!extension) continue;
    const name = extension.extension;
    if (typeof name !== "string" || name.replace(/[^a-z]/gi, "").toLowerCase() !== expectedExtension) continue;
    return object(extension.state);
  }
  return null;
}


function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : null;
}

async function getFinalizedTransaction(signature: string): Promise<JsonEncodedTransaction> {
  const transaction = await readSolanaRpc<unknown>(
    "getTransaction",
    [
      signature,
      // The raw `json` encoding, not `jsonParsed`: the decoded Token-2022 shape
      // depends on the node's parser (the configure instruction names its fields
      // `account` and `owner`) and an instruction the node cannot decode has no
      // `parsed` object at all. Raw accounts and data are the same everywhere.
      {
        encoding: "json",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0
      }
    ]
  );
  const tx = readJsonEncodedTransaction(transaction);
  if (!tx || !tx.succeeded || !tx.signatures.includes(signature)) {
    throw new Error("The submitted transaction is not finalized successfully.");
  }
  return tx;
}

async function expectedTokenAccount(
  walletAddress: string,
  mintAddress: string
): Promise<Address> {
  const [tokenAccount] = await findAssociatedTokenPda({
    owner: address(walletAddress),
    mint: address(mintAddress),
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  return tokenAccount;
}

export async function verifyConfidentialAccountSetup(
  input: {
    signature: string;
    walletAddress: string;
    mintAddress: string;
  }
): Promise<string> {
  const tokenAccount = await expectedTokenAccount(
    input.walletAddress,
    input.mintAddress
  );
  const transaction = await getFinalizedTransaction(input.signature);
  const hasSetupInstruction = transaction.instructions.some(({ programId, accounts, data }) =>
    programId === TOKEN_2022_PROGRAM_ADDRESS &&
    data[0] === CONFIDENTIAL_TRANSFER_EXTENSION &&
    data[1] === CONFIGURE_CONFIDENTIAL_ACCOUNT &&
    // [token account, mint, proof context or instructions sysvar, owner, ...]
    accounts[0] === tokenAccount &&
    accounts[1] === input.mintAddress &&
    accounts[3] === input.walletAddress &&
    transaction.signers.includes(input.walletAddress)
  );
  if (!hasSetupInstruction) {
    throw new ConfidentialAccountVerificationError(
      "confidential_account_not_ready",
      "The finalized transaction does not configure this wallet's confidential Token-2022 account."
    );
  }
  const accountInfo = await readSolanaRpc<{
    value: {
      owner?: unknown;
      data?: { parsed?: { type?: unknown; info?: Record<string, unknown> } };
    } | null;
  }>("getAccountInfo", [
    tokenAccount,
    { commitment: "finalized", encoding: "jsonParsed" }
  ]);
  const value = object(accountInfo.value);
  const data = object(value?.data);
  const parsed = object(data?.parsed);
  const info = object(parsed?.info);
  const immutableOwnerPresent = info ? hasAccountExtension(info, "immutableowner") : false;
  const confidentialState = info ? accountExtensionState(info, "confidentialtransferaccount") : null;
  const approved = confidentialState?.approved === true;
  const confidentialCreditsAllowed =
    confidentialState?.allowConfidentialCredits === true ||
    confidentialState?.allow_confidential_credits === true;
  if (
    value?.owner !== TOKEN_2022_PROGRAM_ADDRESS ||
    parsed?.type !== "account" ||
    info?.owner !== input.walletAddress ||
    info?.mint !== input.mintAddress ||
    !immutableOwnerPresent ||
    !confidentialState ||
    !approved ||
    !confidentialCreditsAllowed
  ) {
    throw new ConfidentialAccountVerificationError("confidential_account_not_ready");
  }
  return tokenAccount;
}

/** Programs and limits used when reconciling a close. */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";
/**
 * One reconciliation reads at most this much history: three pages of signatures and forty
 * transactions, fetched in small concurrent batches, within one wall-clock budget. A close that
 * is not found inside those bounds is reported as incomplete evidence, never as a completion.
 */
const CLOSE_HISTORY_PAGE_SIZE = 100;
const CLOSE_HISTORY_MAX_PAGES = 3;
const CLOSE_CANDIDATE_LIMIT = 40;
const CLOSE_CANDIDATE_BATCH_SIZE = 8;
export const CLOSE_RECONCILIATION_BUDGET_MS = 25_000;

/** A read-only Solana RPC call; the configured providers by default, a fake in tests. */
export type ConfidentialAccountChainRead = <T>(
  method: string,
  params?: readonly unknown[]
) => Promise<T>;

export type ConfidentialAccountCloseEvidence = {
  /** The finalized, successful transaction that closed the account. */
  signature: string;
  tokenAccountAddress: string;
  /**
   * Whoever paid the transaction fee. Eligible closes made today are paid by the Gas Tank, but a
   * close made earlier, or outside the application, may have been paid by the contributor's own
   * wallet. Both are valid history; neither is re-sponsored or charged retroactively.
   */
  feePayerAddress: string;
  /** Where the closed account's rent went: always the owner's wallet for a verified close. */
  rentDestinationAddress: string;
  /** The block time of the close, when the finalized transaction reports one. */
  closedAt: Date | null;
};

/** Evidence is missing or not readable yet. Retrying later can resolve it. */
export type ConfidentialAccountCloseRetryableReason =
  | "close_transaction_not_found"
  | "history_scan_incomplete"
  | "account_state_unreadable";

/** The evidence that exists contradicts the recorded account, so nothing is completed. */
export type ConfidentialAccountCloseConflictReason =
  | "stored_account_mismatch"
  | "close_authority_mismatch"
  | "close_rent_destination_mismatch"
  | "account_owned_by_unexpected_program";

export type ConfidentialAccountCloseReconciliation =
  /** The exact token account still exists, so it has to be closed (by the Gas Tank, in the app). */
  | { status: "open" }
  /** The account is gone and a finalized, owner-authorized CloseAccount explains it. */
  | { status: "closed_verified"; evidence: ConfidentialAccountCloseEvidence }
  | { status: "reconciliation_required"; reason: ConfidentialAccountCloseRetryableReason }
  | { status: "manual_review"; reason: ConfidentialAccountCloseConflictReason }
  /** A provider could not be read. Nothing is known, so nothing is recorded. */
  | { status: "unavailable" };

class ChainReadFailure extends Error {}

type TokenAccountPresence = "open" | "absent" | "unexpected_owner" | "unreadable";

async function readTokenAccountPresence(
  read: ConfidentialAccountChainRead,
  tokenAccount: string
): Promise<TokenAccountPresence> {
  const response = object(await chainRead<unknown>(read, "getAccountInfo", [
    tokenAccount,
    { commitment: "finalized", encoding: "base64", dataSlice: { offset: 0, length: 0 } }
  ]));
  if (!response || !("value" in response)) return "unreadable";
  if (response.value === null) return "absent";
  const value = object(response.value);
  if (!value || typeof value.owner !== "string") return "unreadable";
  if (value.owner === TOKEN_2022_PROGRAM_ADDRESS) return "open";
  // A closed token account's address can be funded again later. That is a plain system account,
  // not the token account, so it does not count as the account still existing.
  if (value.owner === SYSTEM_PROGRAM_ADDRESS) return "absent";
  return "unexpected_owner";
}

async function chainRead<T>(
  read: ConfidentialAccountChainRead,
  method: string,
  params: readonly unknown[]
): Promise<T> {
  try {
    return await read<T>(method, params);
  } catch {
    // Provider errors can carry endpoint details, so only the fact that the read failed travels.
    throw new ChainReadFailure();
  }
}

type CloseCandidate =
  | { kind: "valid"; evidence: ConfidentialAccountCloseEvidence }
  | { kind: "wrong_authority" | "wrong_destination" | "not_close" | "unreadable" };

async function readCloseCandidate(
  read: ConfidentialAccountChainRead,
  signature: string,
  tokenAccount: string,
  walletAddress: string
): Promise<CloseCandidate> {
  const response = await chainRead<unknown>(read, "getTransaction", [
    signature,
    // Raw `json`, never `jsonParsed`: see getFinalizedTransaction.
    { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }
  ]);
  const transaction = readJsonEncodedTransaction(response);
  // Not indexed yet, or not the transaction that was asked for: say nothing about the account.
  if (!transaction || !transaction.signatures.includes(signature)) return { kind: "unreadable" };
  // A failed transaction closed nothing.
  if (!transaction.succeeded) return { kind: "not_close" };

  let outcome: "wrong_authority" | "wrong_destination" | "not_close" = "not_close";
  for (const { programId, accounts, data } of transaction.instructions) {
    if (
      programId !== TOKEN_2022_PROGRAM_ADDRESS ||
      data.length !== 1 ||
      data[0] !== CLOSE_ACCOUNT ||
      // [token account, destination for the rent, authority]
      accounts[0] !== tokenAccount
    ) continue;
    if (accounts[2] !== walletAddress || !transaction.signers.includes(walletAddress)) {
      outcome = "wrong_authority";
    } else if (accounts[1] !== walletAddress) {
      if (outcome === "not_close") outcome = "wrong_destination";
    } else {
      const blockTime = object(response)?.blockTime;
      return {
        kind: "valid",
        evidence: {
          signature,
          tokenAccountAddress: tokenAccount,
          feePayerAddress: transaction.accountKeys[0]!,
          rentDestinationAddress: accounts[1]!,
          closedAt:
            typeof blockTime === "number" && Number.isSafeInteger(blockTime) && blockTime > 0
              ? new Date(blockTime * 1000)
              : null
        }
      };
    }
  }
  return { kind: outcome };
}

async function readSignaturePage(
  read: ConfidentialAccountChainRead,
  tokenAccount: string,
  before: string | undefined
): Promise<{ size: number; last: string | null; signatures: string[] } | null> {
  const entries = await chainRead<unknown>(read, "getSignaturesForAddress", [
    tokenAccount,
    {
      commitment: "finalized",
      limit: CLOSE_HISTORY_PAGE_SIZE,
      ...(before ? { before } : {})
    }
  ]);
  if (!Array.isArray(entries)) return null;
  const signatures: string[] = [];
  let last: string | null = null;
  for (const raw of entries) {
    const entry = object(raw);
    if (!entry || typeof entry.signature !== "string" || !("err" in entry)) return null;
    last = entry.signature;
    // Only a successful transaction can have closed the account.
    if (entry.err === null) signatures.push(entry.signature);
  }
  return { size: entries.length, last, signatures };
}

/**
 * Decides, from finalized chain data alone, whether a contributor's confidential token account
 * has been closed by its owner, so that an application state that still says `ready` can be
 * reconciled and offboarding can finish.
 *
 * Absence is never enough. A missing-account answer can come from a wrong address, provider
 * or index lag, or an account that never existed, so completion needs both halves:
 * 1. the exact token account (the owner's derived Token-2022 account, which must equal the one
 *    the application recorded) is absent at `finalized`, and
 * 2. a finalized, successful transaction contains the Token-2022 CloseAccount for that exact
 *    account, authorized by the owner's wallet, with the rent going to that wallet.
 * The fee payer is not part of the test: closes the contributor paid for with their own SOL
 * (made before eligible closes became Gas-Tank-only, or outside the app) are accepted and the
 * payer is recorded. The sponsored relay keeps any new close Gas-Tank-only.
 *
 * Evidence is found from `hintSignature` (verified like any other candidate) and otherwise from
 * the account's own finalized signature history, newest first, within fixed bounds. Whatever is
 * missing, partial or contradictory is returned as `reconciliation_required` or `manual_review`;
 * the caller records that state and does not complete anything.
 */
export async function reconcileConfidentialAccountClose(
  input: {
    walletAddress: string;
    mintAddress: string;
    /** The token account the application recorded for this contributor. */
    storedTokenAccountAddress: string;
    /** A transaction the caller believes closed the account. It is a hint, not evidence. */
    hintSignature?: string | null;
  },
  options: { read?: ConfidentialAccountChainRead; now?: () => number } = {}
): Promise<ConfidentialAccountCloseReconciliation> {
  const read = options.read ?? readSolanaRpc;
  const now = options.now ?? Date.now;
  const deadline = now() + CLOSE_RECONCILIATION_BUDGET_MS;
  const tokenAccount = await expectedTokenAccount(input.walletAddress, input.mintAddress);
  if (tokenAccount !== input.storedTokenAccountAddress) {
    return { status: "manual_review", reason: "stored_account_mismatch" };
  }

  try {
    const presence = await readTokenAccountPresence(read, tokenAccount);
    if (presence === "open") return { status: "open" };
    if (presence === "unreadable") {
      return { status: "reconciliation_required", reason: "account_state_unreadable" };
    }
    if (presence === "unexpected_owner") {
      return { status: "manual_review", reason: "account_owned_by_unexpected_program" };
    }

    const pending: string[] = [];
    const seen = new Set<string>();
    if (input.hintSignature) {
      pending.push(input.hintSignature);
      seen.add(input.hintSignature);
    }
    let before: string | undefined;
    let pagesRead = 0;
    let historyExhausted = false;
    let examined = 0;
    let sawUnreadable = false;

    for (;;) {
      if (pending.length === 0) {
        if (historyExhausted || pagesRead >= CLOSE_HISTORY_MAX_PAGES || now() >= deadline) break;
        const page = await readSignaturePage(read, tokenAccount, before);
        if (!page) {
          sawUnreadable = true;
          break;
        }
        pagesRead += 1;
        if (page.size < CLOSE_HISTORY_PAGE_SIZE) historyExhausted = true;
        if (page.last) before = page.last;
        for (const signature of page.signatures) {
          if (seen.has(signature)) continue;
          seen.add(signature);
          pending.push(signature);
        }
        continue;
      }
      if (examined >= CLOSE_CANDIDATE_LIMIT || now() >= deadline) break;
      const batch = pending.splice(0, Math.min(CLOSE_CANDIDATE_BATCH_SIZE, CLOSE_CANDIDATE_LIMIT - examined));
      examined += batch.length;
      const candidates = await Promise.all(
        batch.map((signature) => readCloseCandidate(read, signature, tokenAccount, input.walletAddress))
      );
      // Newest first: the first close that touches this account is the one that explains why it
      // is gone, so that close alone decides the outcome.
      for (const candidate of candidates) {
        if (candidate.kind === "valid") {
          return { status: "closed_verified", evidence: candidate.evidence };
        }
        if (candidate.kind === "wrong_authority") {
          return { status: "manual_review", reason: "close_authority_mismatch" };
        }
        if (candidate.kind === "wrong_destination") {
          return { status: "manual_review", reason: "close_rent_destination_mismatch" };
        }
        if (candidate.kind === "unreadable") sawUnreadable = true;
      }
    }

    return {
      status: "reconciliation_required",
      reason:
        historyExhausted && pending.length === 0 && !sawUnreadable
          ? "close_transaction_not_found"
          : "history_scan_incomplete"
    };
  } catch (error) {
    if (error instanceof ChainReadFailure) return { status: "unavailable" };
    throw error;
  }
}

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
    readonly code:
      | "confidential_account_not_ready"
      | "confidential_account_close_mismatch"
      | "confidential_account_close_not_sponsored",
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

export async function verifyConfidentialAccountClose(
  input: {
    signature: string;
    walletAddress: string;
    mintAddress: string;
    /**
     * Eligible CloseAccount is a Gas-Tank-sponsored action with no own-SOL fallback, so the
     * finalized transaction must have been paid for by the workspace Gas Tank. A close the
     * contributor paid for with their own wallet is not accepted as an offboarding close.
     */
    requiredFeePayerAddress: string;
  }
): Promise<string> {
  const tokenAccount = await expectedTokenAccount(
    input.walletAddress,
    input.mintAddress
  );
  const transaction = await getFinalizedTransaction(input.signature);
  if (transaction.accountKeys[0] !== input.requiredFeePayerAddress) {
    throw new ConfidentialAccountVerificationError("confidential_account_close_not_sponsored");
  }
  const hasCloseInstruction = transaction.instructions.some(({ programId, accounts, data }) =>
    programId === TOKEN_2022_PROGRAM_ADDRESS &&
    data[0] === CLOSE_ACCOUNT &&
    // [token account, destination for the rent, owner]
    accounts[0] === tokenAccount &&
    accounts[1] === input.walletAddress &&
    accounts[2] === input.walletAddress &&
    transaction.signers.includes(input.walletAddress)
  );
  if (!hasCloseInstruction) {
    throw new ConfidentialAccountVerificationError("confidential_account_close_mismatch");
  }
  const accountInfo = await readSolanaRpc<{
    value: unknown | null;
  }>("getAccountInfo", [
    tokenAccount,
    { commitment: "finalized", encoding: "base64" }
  ]);
  if (accountInfo.value !== null) {
    throw new Error(
      "The confidential Token-2022 account still exists after the close transaction finalized."
    );
  }
  return tokenAccount;
}

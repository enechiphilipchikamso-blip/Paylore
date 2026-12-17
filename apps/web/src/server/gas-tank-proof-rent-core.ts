import { getAddressDecoder, getBase58Encoder } from "@solana/kit";
import {
  listUnclosedGasTankProofAccounts,
  markGasTankProofAccountAbandoned,
  markGasTankProofAccountClosed,
  markGasTankProofAccountOpen,
  markGasTankProofAccountUnknown,
  type Database
} from "@paylore/database";
import type { RpcReader } from "./archive-cutoff-balance";
import {
  RECORD_PROGRAM_ADDRESS,
  ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS
} from "./gas-tank-contributor-sponsorship-policy";

/**
 * Verifies the lifecycle of the temporary proof and record accounts the Gas Tank funds, from
 * finalized chain evidence only.
 *
 * This is how rent that is locked in a temporary account is turned back into spendable Archive
 * budget: an account is credited only after its creation and its close are both proven. The
 * proof covers the transaction status, the exact close instruction (program, account, authority
 * and destination), the account being absent at finalized commitment, the lamports the account
 * actually held, and that the recorded refund destination really gained them. Nothing here
 * trusts a caller-supplied address, a webhook payload or the Gas Tank's fee payer role.
 *
 * Runtime neutral: no `server-only`, no secrets. The Next.js app and the scheduled Netlify
 * function inject their own database handle and RPC reader.
 */

const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";
const ZK_CLOSE_CONTEXT_STATE = 0;
const RECORD_CLOSE_ACCOUNT = 3;
const SYSTEM_CREATE_ACCOUNT = 0;
const SYSTEM_TRANSFER = 2;
const SIGNATURES_PER_ACCOUNT_LIMIT = 25;

/**
 * An unsigned record cannot have been sent, and a transaction whose blockhash only just expired may
 * still be finalizing. Nothing is called abandoned before this much time has passed since it was recorded.
 */
export const PROOF_ACCOUNT_CREATION_GRACE_MS = 5 * 60 * 1_000;

export type ProofAccountRecord = {
  workspaceId: string;
  address: string;
  kind: string;
  state: string;
  payerAddress: string;
  ownerProgram: string;
  closeAuthority: string;
  refundDestination: string;
  creationSignature: string | null;
  creationBlockhash: string | null;
  fundedLamports: string;
  creationBlockTime: Date | null;
  createdAt: Date;
};

export type ParsedInstruction = { program: string; accounts: string[]; data: Uint8Array };

export type ParsedFinalizedTransaction = {
  slot: number;
  blockTime: Date | null;
  failed: boolean;
  fee: bigint;
  keys: string[];
  pre: bigint[];
  post: bigint[];
  instructions: ParsedInstruction[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function lamports(value: unknown): bigint | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

/** Reads a finalized `getTransaction` result (json encoding) into addresses, balances and instructions. */
export function parseFinalizedTransaction(value: unknown): ParsedFinalizedTransaction | null {
  if (!isRecord(value) || !isRecord(value.meta) || !isRecord(value.transaction)) return null;
  const meta = value.meta;
  const message = value.transaction.message;
  if (!isRecord(message) || !Array.isArray(message.accountKeys) || !Array.isArray(message.instructions)) {
    return null;
  }
  const loaded = isRecord(meta.loadedAddresses) ? meta.loadedAddresses : {};
  const keys = [
    ...message.accountKeys.map((key) => (typeof key === "string" ? key : "")),
    ...(Array.isArray(loaded.writable) ? loaded.writable.map(String) : []),
    ...(Array.isArray(loaded.readonly) ? loaded.readonly.map(String) : [])
  ];
  if (keys.some((key) => key === "")) return null;
  if (!Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)) return null;
  const pre = meta.preBalances.map(lamports);
  const post = meta.postBalances.map(lamports);
  const fee = lamports(meta.fee);
  if (
    fee === null ||
    pre.length !== keys.length ||
    post.length !== keys.length ||
    pre.some((item) => item === null) ||
    post.some((item) => item === null)
  ) {
    return null;
  }
  const encoder = getBase58Encoder();
  const instructions: ParsedInstruction[] = [];
  for (const raw of message.instructions) {
    if (!isRecord(raw) || typeof raw.programIdIndex !== "number" || !Array.isArray(raw.accounts) || typeof raw.data !== "string") {
      return null;
    }
    const program = keys[raw.programIdIndex];
    const accounts = raw.accounts.map((index) => (typeof index === "number" ? keys[index] : undefined));
    if (!program || accounts.some((account) => account === undefined)) return null;
    let data: Uint8Array;
    try {
      data = Uint8Array.from(encoder.encode(raw.data));
    } catch {
      return null;
    }
    instructions.push({ program, accounts: accounts as string[], data });
  }
  return {
    slot: typeof value.slot === "number" ? value.slot : 0,
    blockTime: typeof value.blockTime === "number" ? new Date(value.blockTime * 1_000) : null,
    failed: meta.err !== null && meta.err !== undefined,
    fee,
    keys,
    pre: pre as bigint[],
    post: post as bigint[],
    instructions
  };
}

async function readFinalizedTransaction(
  rpc: RpcReader,
  signature: string
): Promise<ParsedFinalizedTransaction | null> {
  const result = await rpc<unknown>("getTransaction", [
    signature,
    { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }
  ]);
  if (result === null || result === undefined) return null;
  const parsed = parseFinalizedTransaction(result);
  if (!parsed) throw new Error("Unreadable finalized transaction response.");
  return parsed;
}

type AccountSnapshot = { owner: string; lamports: bigint };

/** The account as it is at finalized commitment, or null when it does not exist. */
async function readFinalizedAccount(rpc: RpcReader, address: string): Promise<AccountSnapshot | null> {
  const result = await rpc<unknown>("getAccountInfo", [
    address,
    { commitment: "finalized", encoding: "base64", dataSlice: { offset: 0, length: 0 } }
  ]);
  if (!isRecord(result) || !("value" in result)) throw new Error("Unreadable account response.");
  if (result.value === null) return null;
  const value = result.value;
  const amount = isRecord(value) ? lamports(value.lamports) : null;
  if (!isRecord(value) || typeof value.owner !== "string" || amount === null) {
    throw new Error("Unreadable account response.");
  }
  return { owner: value.owner, lamports: amount };
}

type CloseInstruction = { account: string; authority: string; destination: string };

/** Closes of temporary accounts: ZK `CloseContextState` and Record `CloseAccount`. */
function readCloseInstructions(transaction: ParsedFinalizedTransaction): CloseInstruction[] {
  const closes: CloseInstruction[] = [];
  for (const instruction of transaction.instructions) {
    if (instruction.data.length !== 1 || instruction.accounts.length !== 3) continue;
    if (
      instruction.program === ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS &&
      instruction.data[0] === ZK_CLOSE_CONTEXT_STATE
    ) {
      closes.push({
        account: instruction.accounts[0]!,
        destination: instruction.accounts[1]!,
        authority: instruction.accounts[2]!
      });
    } else if (
      instruction.program === RECORD_PROGRAM_ADDRESS &&
      instruction.data[0] === RECORD_CLOSE_ACCOUNT
    ) {
      closes.push({
        account: instruction.accounts[0]!,
        authority: instruction.accounts[1]!,
        destination: instruction.accounts[2]!
      });
    }
  }
  return closes;
}

/** Lamports a transaction moves out of `source` through System CreateAccount and Transfer. */
function systemOutflowLamports(transaction: ParsedFinalizedTransaction, source: string): bigint {
  let total = 0n;
  for (const instruction of transaction.instructions) {
    if (instruction.program !== SYSTEM_PROGRAM_ADDRESS || instruction.accounts[0] !== source) continue;
    const view = new DataView(instruction.data.buffer, instruction.data.byteOffset, instruction.data.byteLength);
    if (instruction.data.length < 12) continue;
    const kind = view.getUint32(0, true);
    if ((kind === SYSTEM_CREATE_ACCOUNT && instruction.data.length === 52) || (kind === SYSTEM_TRANSFER && instruction.data.length === 12)) {
      total += view.getBigUint64(4, true);
    }
  }
  return total;
}

export type ProofAccountUnresolvedReason =
  | "unsigned_account_exists"
  | "creation_transaction_unavailable"
  | "creation_failed_but_account_exists"
  | "creation_account_missing"
  | "creation_funding_mismatch"
  | "creation_instruction_mismatch"
  | "creation_payer_mismatch"
  | "owner_mismatch"
  | "close_not_found"
  | "close_transaction_unavailable"
  | "close_instruction_not_found"
  | "close_destination_mismatch"
  | "destination_delta_mismatch";

export type ProofAccountClosure = {
  closeSignature: string;
  closeBlockTime: Date | null;
  returnedLamports: bigint;
  creationBlockTime: Date | null;
};

export type ProofAccountInspection =
  | { status: "pending"; reason: "grace_period" | "creation_not_final" }
  | { status: "open"; creationBlockTime: Date | null }
  | { status: "abandoned"; reason: "never_signed" | "creation_transaction_failed" | "creation_transaction_absent" }
  | { status: "closed"; evidence: ProofAccountClosure }
  | { status: "unresolved"; reason: ProofAccountUnresolvedReason };

type CreationCheck =
  | { ok: true; blockTime: Date | null }
  | { ok: false; reason: ProofAccountUnresolvedReason };

/** The creating transaction must have funded exactly this account, from the recorded payer, for the recorded owner. */
function verifyCreation(transaction: ParsedFinalizedTransaction, account: ProofAccountRecord): CreationCheck {
  const index = transaction.keys.indexOf(account.address);
  if (index < 0) return { ok: false, reason: "creation_account_missing" };
  const funded = BigInt(account.fundedLamports);
  if (transaction.pre[index] !== 0n || transaction.post[index] !== funded) {
    return { ok: false, reason: "creation_funding_mismatch" };
  }
  const addressDecoder = getAddressDecoder();
  const created = transaction.instructions.some((instruction) => {
    if (
      instruction.program !== SYSTEM_PROGRAM_ADDRESS ||
      instruction.data.length !== 52 ||
      instruction.accounts.length !== 2 ||
      instruction.accounts[0] !== account.payerAddress ||
      instruction.accounts[1] !== account.address
    ) {
      return false;
    }
    const view = new DataView(instruction.data.buffer, instruction.data.byteOffset, instruction.data.byteLength);
    return (
      view.getUint32(0, true) === SYSTEM_CREATE_ACCOUNT &&
      view.getBigUint64(4, true) === funded &&
      addressDecoder.decode(instruction.data.subarray(20, 52)) === account.ownerProgram
    );
  });
  if (!created) return { ok: false, reason: "creation_instruction_mismatch" };
  const payerIndex = transaction.keys.indexOf(account.payerAddress);
  if (payerIndex < 0 || transaction.pre[payerIndex]! - transaction.post[payerIndex]! < funded) {
    return { ok: false, reason: "creation_payer_mismatch" };
  }
  return { ok: true, blockTime: transaction.blockTime };
}

/**
 * Whether the creating transaction can no longer land: its blockhash has expired, no node has even
 * seen its signature, and enough time has passed for anything accepted to have finalized.
 */
async function creationCanNoLongerLand(
  rpc: RpcReader,
  account: ProofAccountRecord,
  now: Date
): Promise<boolean> {
  if (!account.creationSignature || !account.creationBlockhash) return false;
  if (now.getTime() - account.createdAt.getTime() < PROOF_ACCOUNT_CREATION_GRACE_MS) return false;
  const statuses = await rpc<{ value?: unknown[] }>("getSignatureStatuses", [
    [account.creationSignature],
    { searchTransactionHistory: true }
  ]);
  if (!Array.isArray(statuses.value) || statuses.value.length !== 1 || statuses.value[0] !== null) return false;
  const validity = await rpc<{ value?: unknown }>("isBlockhashValid", [
    account.creationBlockhash,
    { commitment: "confirmed" }
  ]);
  return validity.value === false;
}

async function findClosure(
  rpc: RpcReader,
  account: ProofAccountRecord,
  creationBlockTime: Date | null
): Promise<ProofAccountInspection> {
  const listed = await rpc<unknown>("getSignaturesForAddress", [
    account.address,
    { limit: SIGNATURES_PER_ACCOUNT_LIMIT, commitment: "finalized" }
  ]);
  if (!Array.isArray(listed)) throw new Error("Unreadable signature list.");
  for (const item of listed) {
    if (!isRecord(item) || typeof item.signature !== "string") throw new Error("Unreadable signature list.");
    if (item.signature === account.creationSignature || (item.err !== null && item.err !== undefined)) continue;
    const transaction = await readFinalizedTransaction(rpc, item.signature);
    if (!transaction) return { status: "unresolved", reason: "close_transaction_unavailable" };
    if (transaction.failed) continue;
    const index = transaction.keys.indexOf(account.address);
    if (index < 0) continue;
    const before = transaction.pre[index]!;
    const after = transaction.post[index]!;
    // Only the transaction that emptied the account is the close.
    if (!(before > 0n && after === 0n)) continue;
    const closes = readCloseInstructions(transaction).filter((close) => close.account === account.address);
    if (closes.length !== 1) return { status: "unresolved", reason: "close_instruction_not_found" };
    const close = closes[0]!;
    if (close.authority !== account.closeAuthority || close.destination !== account.refundDestination) {
      return { status: "unresolved", reason: "close_destination_mismatch" };
    }
    // Conservation: the destination must have gained everything the closed accounts sent to it,
    // after its own fee and any rent it funded in the same transaction.
    const destinationIndex = transaction.keys.indexOf(account.refundDestination);
    if (destinationIndex < 0) return { status: "unresolved", reason: "destination_delta_mismatch" };
    let returnedToDestination = 0n;
    for (const other of readCloseInstructions(transaction)) {
      if (other.destination !== account.refundDestination) continue;
      const otherIndex = transaction.keys.indexOf(other.account);
      if (otherIndex < 0) continue;
      const drained = transaction.pre[otherIndex]! - transaction.post[otherIndex]!;
      if (transaction.post[otherIndex] === 0n && drained > 0n) returnedToDestination += drained;
    }
    const feePaid = transaction.keys[0] === account.refundDestination ? transaction.fee : 0n;
    const outflow = systemOutflowLamports(transaction, account.refundDestination);
    const gained = transaction.post[destinationIndex]! - transaction.pre[destinationIndex]!;
    if (gained + feePaid + outflow < returnedToDestination) {
      return { status: "unresolved", reason: "destination_delta_mismatch" };
    }
    return {
      status: "closed",
      evidence: {
        closeSignature: item.signature,
        closeBlockTime: transaction.blockTime,
        returnedLamports: before - after,
        creationBlockTime
      }
    };
  }
  return { status: "unresolved", reason: "close_not_found" };
}

/**
 * Establishes, from finalized evidence, where one temporary account is in its life. Throws when
 * the provider cannot answer (the caller retries); every other uncertainty is returned as
 * `pending` or `unresolved`, and an unresolved account is never credited.
 */
export async function inspectProofAccount(
  rpc: RpcReader,
  account: ProofAccountRecord,
  now: Date = new Date()
): Promise<ProofAccountInspection> {
  const onChain = await readFinalizedAccount(rpc, account.address);
  if (!account.creationSignature) {
    if (onChain) return { status: "unresolved", reason: "unsigned_account_exists" };
    return now.getTime() - account.createdAt.getTime() >= PROOF_ACCOUNT_CREATION_GRACE_MS
      ? { status: "abandoned", reason: "never_signed" }
      : { status: "pending", reason: "grace_period" };
  }
  const creation = await readFinalizedTransaction(rpc, account.creationSignature);
  if (!creation) {
    if (onChain) return { status: "unresolved", reason: "creation_transaction_unavailable" };
    return (await creationCanNoLongerLand(rpc, account, now))
      ? { status: "abandoned", reason: "creation_transaction_absent" }
      : { status: "pending", reason: "creation_not_final" };
  }
  if (creation.failed) {
    return onChain
      ? { status: "unresolved", reason: "creation_failed_but_account_exists" }
      : { status: "abandoned", reason: "creation_transaction_failed" };
  }
  const created = verifyCreation(creation, account);
  if (!created.ok) return { status: "unresolved", reason: created.reason };
  if (onChain) {
    if (onChain.owner !== account.ownerProgram) return { status: "unresolved", reason: "owner_mismatch" };
    return { status: "open", creationBlockTime: created.blockTime };
  }
  return findClosure(rpc, account, created.blockTime);
}

export type ProofAccountReconciliation = {
  address: string;
  inspection: ProofAccountInspection;
  /** A durable state change was made. */
  changed: boolean;
};

/** Inspects one account and records what the evidence proves. Idempotent; safe to run from any worker. */
export async function reconcileProofAccount(
  db: Database,
  rpc: RpcReader,
  account: ProofAccountRecord,
  now: Date = new Date()
): Promise<ProofAccountReconciliation> {
  const inspection = await inspectProofAccount(rpc, account, now);
  let changed = false;
  if (inspection.status === "open") {
    if (account.state === "creating" || account.state === "unknown") {
      changed = await markGasTankProofAccountOpen(db, {
        workspaceId: account.workspaceId,
        address: account.address,
        creationBlockTime: inspection.creationBlockTime,
        now
      });
    }
  } else if (inspection.status === "abandoned") {
    changed = await markGasTankProofAccountAbandoned(db, {
      workspaceId: account.workspaceId,
      address: account.address,
      now
    });
  } else if (inspection.status === "closed") {
    const result = await markGasTankProofAccountClosed(db, {
      workspaceId: account.workspaceId,
      address: account.address,
      closeSignature: inspection.evidence.closeSignature,
      closeBlockTime: inspection.evidence.closeBlockTime,
      returnedLamports: inspection.evidence.returnedLamports.toString(),
      creationBlockTime: inspection.evidence.creationBlockTime,
      now
    });
    changed = result.status === "closed";
  } else if (inspection.status === "unresolved") {
    if (account.state === "creating" || account.state === "open") {
      changed = await markGasTankProofAccountUnknown(db, {
        workspaceId: account.workspaceId,
        address: account.address,
        now
      });
    }
  }
  return { address: account.address, inspection, changed };
}

/** Reconciles every account of one cash-out that is not yet closed, abandoned or resolved. */
export async function reconcileProofAccountsForOperation(
  db: Database,
  rpc: RpcReader,
  input: { workspaceId: string; operationId: string; now?: Date }
): Promise<ProofAccountReconciliation[]> {
  const accounts = await listUnclosedGasTankProofAccounts(db, input.workspaceId, input.operationId);
  const results: ProofAccountReconciliation[] = [];
  for (const account of accounts) {
    results.push(await reconcileProofAccount(db, rpc, account, input.now));
  }
  return results;
}

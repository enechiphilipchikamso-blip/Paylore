import { nonDivisibleSequentialInstructionPlan, type Instruction, type InstructionPlan } from "@solana/kit";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS } from "@solana-program/zk-elgamal-proof";

export function isExpectedConfidentialTransfer(
  instruction: Instruction,
  expected: { source: string; mint: string; destination: string }
): boolean {
  const accounts = instruction.accounts ?? [];
  return instruction.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
    (instruction.data?.length ?? 0) >= 2 && instruction.data?.[0] === 27 && instruction.data?.[1] === 7 &&
    accounts.length >= 3 && accounts[0]?.address === expected.source &&
    accounts[1]?.address === expected.mint && accounts[2]?.address === expected.destination;
}

export function getProofContextAddresses(plan: InstructionPlan): string[] {
  const addresses: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return;
    const value = node as Record<string, unknown>;
    const rawInstruction = value.instruction;
    if (rawInstruction !== null && typeof rawInstruction === "object" && !Array.isArray(rawInstruction)) {
      const instruction = rawInstruction as Record<string, unknown>;
      const accounts = Array.isArray(instruction.accounts) ? instruction.accounts : [];
      const first = accounts[0];
      const firstAddress = first !== null && typeof first === "object"
        ? (first as Record<string, unknown>).address
        : undefined;
      if (instruction.programAddress === ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS && typeof firstAddress === "string") {
        addresses.push(firstAddress);
      }
    }
    if (Array.isArray(value.plans)) value.plans.forEach(visit);
  };
  visit(plan);
  return [...new Set(addresses)];
}

/** Atomically reserves the entitlement for settlement with the confidential transfer; final CLAIMED awaits server reconciliation. */
export function bindSettlementPendingStateToConfidentialTransfer(
  plan: InstructionPlan,
  markSettlementPending: Instruction,
  expected: { source: string; mint: string; destination: string }
): InstructionPlan {
  if (plan.kind !== "sequential" || plan.plans.length !== 3 ||
      plan.plans[1]?.kind !== "single" ||
      !isExpectedConfidentialTransfer(plan.plans[1].instruction, expected)) {
    throw new Error("The official Token-2022 confidential transfer plan shape has changed.");
  }
  return {
    ...plan,
    plans: [plan.plans[0]!, nonDivisibleSequentialInstructionPlan([plan.plans[1].instruction, markSettlementPending]), plan.plans[2]!]
  };
}

export type TransactionFinality = "finalized" | "failed" | "pending";

/** Only finalized outcomes are authoritative; processed failures can disappear on a fork. */
export function classifyTransactionFinality(
  status: { err?: unknown; confirmationStatus?: string | null } | null | undefined
): TransactionFinality {
  if (!status || status.confirmationStatus !== "finalized") return "pending";
  return status.err === null || status.err === undefined ? "finalized" : "failed";
}

/**
 * A transaction whose blockhash has expired can never land, and a blockhash
 * expires within about two minutes. A persisted signature the cluster still has
 * no record of this long after it was written was dropped, not slow.
 */
export const DROPPED_SIGNATURE_AFTER_MS = 3 * 60 * 1000;

export type PersistedSignatureState = TransactionFinality | "dropped";

/**
 * Classifies a signature recorded before it was confirmed. `recordedAt` is when
 * it was written; without it (or while the cluster has any record of the
 * signature, even an unfinalized one) the answer stays "pending" so a slow
 * transaction is never rolled back as dropped. A failed status lookup must be
 * reported by the caller as pending, never passed here as "no record".
 */
export function classifyPersistedSignature(
  status: { err?: unknown; confirmationStatus?: string | null } | null | undefined,
  recordedAt: Date | null | undefined,
  now: number = Date.now()
): PersistedSignatureState {
  if (status) return classifyTransactionFinality(status);
  return recordedAt instanceof Date && now - recordedAt.getTime() > DROPPED_SIGNATURE_AFTER_MS
    ? "dropped"
    : "pending";
}

/**
 * The latest of several "last written" times. A signature is recorded on one row
 * while the attempt that owns it may also have touched another, and the latest
 * write is the one that can never be older than the signature, so it is the
 * safe time to measure a dropped signature from.
 */
export function latestRecordedAt(...times: readonly (Date | null | undefined)[]): Date | null {
  let latest: Date | null = null;
  for (const time of times) {
    if (time instanceof Date && !Number.isNaN(time.getTime()) && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/** Confirms the decrypted reserve debit equals the server-approved integer USDC amount. */
export function matchesExactConfidentialDebit(input: {
  amountBaseUnits: string;
  sourceAvailableBefore: string;
  sourceAvailableAfter: string;
}): boolean {
  if (!/^[1-9][0-9]*$/.test(input.amountBaseUnits) ||
      !/^(0|[1-9][0-9]*)$/.test(input.sourceAvailableBefore) ||
      !/^(0|[1-9][0-9]*)$/.test(input.sourceAvailableAfter)) {
    return false;
  }
  const amount = BigInt(input.amountBaseUnits);
  const before = BigInt(input.sourceAvailableBefore);
  const after = BigInt(input.sourceAvailableAfter);
  return before >= after && before - after === amount;
}

/**
 * A proof-context lock older than this cannot belong to a request that is still
 * running (synchronous functions stop within a minute), so it is an orphan left
 * by a crashed or timed-out request and may be rolled back by an administrator.
 */
export const ORPHANED_ATTEMPT_AFTER_MS = 3 * 60 * 1000;

/** True only for a recorded timestamp older than the orphan threshold; a missing timestamp is never stale. */
export function isOrphanedAttempt(updatedAt: Date | null | undefined, now: number = Date.now()): boolean {
  return updatedAt instanceof Date && now - updatedAt.getTime() > ORPHANED_ATTEMPT_AFTER_MS;
}

/** The ZK ElGamal proof program stores the context-state authority in the first 32 bytes of the account. */
export function readContextStateAuthority(data: unknown): Uint8Array | null {
  if (!(data instanceof Uint8Array) || data.length < 33) return null;
  return data.subarray(0, 32);
}

function sameBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Picks the signer that is the recorded authority of a proof context. Only the
 * authority can close it, and it is whichever account paid for the proof
 * transactions (the Gas Tank), so the signer is read from the account instead of assumed.
 */
export function pickContextStateAuthority<T extends { address: string }>(
  data: unknown,
  candidates: ReadonlyArray<{ signer: T; addressBytes: Uint8Array }>
): T | null {
  const authority = readContextStateAuthority(data);
  if (!authority) return null;
  return candidates.find((candidate) => sameBytes(candidate.addressBytes, authority))?.signer ?? null;
}

/**
 * What a proof-context address holds, and so what cleanup may do about it.
 * - `absent`: nothing to close.
 * - `closable`: initialised, and one of our signers is its recorded authority.
 * - `uninitialized`: the proof program owns it but no proof was ever verified into
 *   it (all zero, 297 bytes for a range proof). Its recorded authority is the
 *   all-zero address, which no one can sign for, so it can never be closed.
 * - `foreign`: an account the proof program does not own.
 * - `unclosable`: initialised, but none of our signers is its authority.
 */
export type ProofContextAccountState<T> =
  | { kind: "absent" }
  | { kind: "closable"; authority: T }
  | { kind: "uninitialized" }
  | { kind: "foreign" }
  | { kind: "unclosable" };

/** The proof program stores the context's authority first; an all-zero authority means no proof was verified into it. */
export function classifyProofContextAccount<T extends { address: string }>(
  account: { exists: boolean; owner?: unknown; data?: unknown },
  proofProgram: string,
  candidates: ReadonlyArray<{ signer: T; addressBytes: Uint8Array }>
): ProofContextAccountState<T> {
  if (!account.exists) return { kind: "absent" };
  if (account.owner !== proofProgram) return { kind: "foreign" };
  const authority = readContextStateAuthority(account.data);
  if (!authority) return { kind: "unclosable" };
  if (authority.every((byte) => byte === 0)) return { kind: "uninitialized" };
  const signer = pickContextStateAuthority(account.data, candidates);
  return signer ? { kind: "closable", authority: signer } : { kind: "unclosable" };
}

/**
 * True only when every proof context is initialised and owned by `authority`.
 * The confidential transfer is sent only then: a transfer that references a
 * missing or uninitialised context fails, and a failure after the transfer stage
 * began cannot be told apart from a transfer that landed.
 */
export function proofContextsReadyForTransfer<T extends { address: string }>(
  states: ReadonlyArray<ProofContextAccountState<T>>,
  authority: string,
  expectedCount: number
): boolean {
  return states.length === expectedCount &&
    states.every((state) => state.kind === "closable" && state.authority.address === authority);
}

const RESERVE_STATE_DISCRIMINATOR_LENGTH = 8;
const RESERVE_STATE_ADDRESS_LENGTH = 32;

/**
 * Reads the on-chain WorkspaceReserveState (workspace, reserve authority, reserve
 * token account, mint). ConfigureWorkspaceReserve is idempotent for an identical
 * configuration, so an already matching state needs no transaction — and no wait
 * for finality — on every funding or claim request.
 */
export function matchesConfiguredReserveState(
  data: unknown,
  expected: { workspace: Uint8Array; reserveAuthority: Uint8Array; reserveToken: Uint8Array; mint: Uint8Array }
): boolean {
  if (!(data instanceof Uint8Array) ||
      data.length < RESERVE_STATE_DISCRIMINATOR_LENGTH + RESERVE_STATE_ADDRESS_LENGTH * 4 + 1) return false;
  const field = (index: number) => data.subarray(
    RESERVE_STATE_DISCRIMINATOR_LENGTH + index * RESERVE_STATE_ADDRESS_LENGTH,
    RESERVE_STATE_DISCRIMINATOR_LENGTH + (index + 1) * RESERVE_STATE_ADDRESS_LENGTH
  );
  return sameBytes(field(0), expected.workspace) &&
    sameBytes(field(1), expected.reserveAuthority) &&
    sameBytes(field(2), expected.reserveToken) &&
    sameBytes(field(3), expected.mint);
}

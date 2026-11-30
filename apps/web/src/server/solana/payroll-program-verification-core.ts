import { createHash } from "node:crypto";
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress
} from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { loadPayloreConfig } from "../config";
import { PayrollClaimVerificationError } from "./payroll-claim-verification-error";
import { readSolanaRpc } from "./rpc-configured";
import { readJsonEncodedTransaction } from "./transaction-instructions";

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const textEncoder = new TextEncoder();
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";

type ProgramInstruction = {
  programId?: unknown;
  accounts?: unknown;
  data?: unknown;
};

type ParsedTransaction = {
  slot?: unknown;
  transaction?: {
    signatures?: unknown;
    message?: {
      accountKeys?: unknown;
      instructions?: unknown;
    };
  };
  meta?: { err?: unknown } | null;
} | null;

export type ExpectedPayrollClaim = {
  claimId: string;
  claimAddress: string;
  contributorAddress: string;
  amountCommitment: string;
  amountCommitmentProof: string[];
  amountCommitmentLeafIndex: number;
  escrowTokenAccount: string;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? value as Record<string, unknown>
    : null;
}

function decodeBase58(value: string): Uint8Array {
  let number = 0n;
  for (const character of value) {
    const digit = BASE58_ALPHABET.indexOf(character);
    if (digit < 0) throw new Error("Transaction instruction data is invalid.");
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

function decodeHex32(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("The payroll run contains an invalid claim identifier.");
  }
  return Uint8Array.from(value.match(/.{2}/g)!, (byte) =>
    Number.parseInt(byte, 16)
  );
}

function sameBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function deriveWorkspaceAddress(
  authorityAddress: string,
  workspaceId: string,
  programId: string
) {
  const workspaceSeed = createHash("sha256")
    .update(`paylore:workspace:v1:${workspaceId}`)
    .digest();
  const [workspace] = await getProgramDerivedAddress({
    programAddress: address(programId),
    seeds: [
      textEncoder.encode("workspace"),
      getAddressEncoder().encode(address(authorityAddress)),
      workspaceSeed
    ]
  });
  return { workspace, workspaceSeed };
}

async function deriveClaimAddress(
  workspace: ReturnType<typeof address>,
  contributorAddress: string,
  claimId: Uint8Array,
  programId: string
) {
  const [claim, bump] = await getProgramDerivedAddress({
    programAddress: address(programId),
    seeds: [
      textEncoder.encode("claim"),
      getAddressEncoder().encode(workspace),
      getAddressEncoder().encode(address(contributorAddress)),
      claimId
    ]
  });
  return { address: claim, bump };
}

async function instructionDiscriminator(namespace: string): Promise<Uint8Array> {
  return createHash("sha256")
    .update(namespace)
    .digest()
    .subarray(0, 8);
}

function decodeBase64AccountData(value: unknown): Uint8Array | null {
  if (
    !Array.isArray(value) ||
    typeof value[0] !== "string" ||
    value[1] !== "base64"
  ) {
    return null;
  }
  const bytes = Buffer.from(value[0], "base64");
  return bytes.toString("base64") === value[0] ? bytes : null;
}

function signedBy(accountKeys: unknown, walletAddress: string): boolean {
  if (!Array.isArray(accountKeys)) return false;
  return accountKeys.some((entry) => {
    const key = object(entry);
    return key?.pubkey === walletAddress && key.signer === true;
  });
}

export async function verifyPayrollClaimTransaction(input: {
  signature: string;
  authorityAddress: string;
  /**
   * The account that paid Claim PDA rent (the workspace Gas Tank for sponsored
   * submissions). When omitted, the payer must still be a transaction signer.
   */
  payerAddress?: string;
  workspaceId: string;
  allocationCommitment: string;
  claims: ExpectedPayrollClaim[];
  /**
   * A claim-creation transaction batches several allocations (up to
   * PAYROLL_CLAIMS_PER_TRANSACTION `create_claim` instructions), and every
   * allocation in the batch records the same creation signature. Callers that
   * verify one allocation of such a batch (escrow funding, contributor
   * settlement) set this so the other allocations' `create_claim` instructions
   * are tolerated instead of rejected. A sibling instruction must still be
   * bound to this authority, workspace, allocation commitment, payer and its
   * own derived Claim PDA. Submission and sponsorship callers leave it unset
   * and must account for every `create_claim` instruction in the transaction.
   */
  allowSiblingClaims?: boolean;
  /**
   * Which Claim PDA lifecycle the account may be in when it is read.
   *
   * - `"created"` (default): the claim was just created by this transaction, so
   *   its escrow is not funded yet and it is unclaimed. Submission and
   *   sponsorship use this.
   * - `"active"`: the creation transaction is re-verified later in the claim's
   *   life (escrow funding, Check funding, contributor settlement). By then the
   *   program may already have run `mark_claim_escrow_funded` (escrow flag 1)
   *   or `mark_settlement_pending` (status 3). Requiring the creation-time state
   *   there rejected every allocation whose funding had landed on-chain, so
   *   Check funding and the contributor claim could never finish. Identity
   *   (workspace, contributor, claim id, commitments, escrow, bump) is still
   *   checked byte for byte; terminal states (claimed, recovered) are not
   *   accepted, and each caller checks the exact state its own step needs.
   */
  claimLifecycle?: "created" | "active";
}): Promise<void> {
  const config = loadPayloreConfig();
  const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
  if (!programId) {
    throw new Error("The Paylore Payroll Program is not configured.");
  }
  if (input.claims.length === 0 || input.claims.length > 4) {
    throw new Error("The submitted payroll claim batch is invalid.");
  }
  const commitment = decodeHex32(input.allocationCommitment);
  const { workspace, workspaceSeed } = await deriveWorkspaceAddress(
    input.authorityAddress,
    input.workspaceId,
    programId
  );
  const transaction = await readSolanaRpc<ParsedTransaction>(
    "getTransaction",
    [
      input.signature,
      {
        encoding: "jsonParsed",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0
      }
    ]
  );
  const tx = object(transaction);
  const meta = object(tx?.meta);
  const transactionBody = object(tx?.transaction);
  const message = object(transactionBody?.message);
  const signatures = transactionBody?.signatures;
  const accountKeys = message?.accountKeys;
  const instructions = message?.instructions;
  if (
    !tx ||
    !meta ||
    meta.err !== null ||
    typeof tx.slot !== "number" ||
    !Array.isArray(signatures) ||
    !signatures.includes(input.signature) ||
    !signedBy(accountKeys, input.authorityAddress) ||
    !Array.isArray(instructions)
  ) {
    throw new PayrollClaimVerificationError("The payroll claim transaction is not finalized successfully.");
  }

  const createClaimDiscriminator =
    await instructionDiscriminator("global:create_claim");
  const expectedClaims = new Map(
    await Promise.all(
      input.claims.map(async (claim) => {
        const claimId = decodeHex32(claim.claimId);
        const derivedClaim = await deriveClaimAddress(
          workspace,
          claim.contributorAddress,
          claimId,
          programId
        );
        if (derivedClaim.address !== claim.claimAddress) {
          throw new PayrollClaimVerificationError("The submitted Claim PDA does not match this allocation.");
        }
        return [claim.claimId, {
          ...claim,
          claimId,
          derivedClaim: derivedClaim.address,
          claimBump: derivedClaim.bump
        }] as const;
      })
    )
  );
  const matchedClaims = new Set<string>();
  for (const rawInstruction of instructions) {
    const instruction = object(rawInstruction) as ProgramInstruction | null;
    if (instruction?.programId !== programId) continue;
    if (
      typeof instruction.data !== "string" ||
      !Array.isArray(instruction.accounts) ||
      !instruction.accounts.every((account) => typeof account === "string")
    ) {
      throw new PayrollClaimVerificationError("The Payroll Program instruction is malformed.");
    }
    const data = decodeBase58(instruction.data);
    if (
      data.length >= 8 &&
      sameBytes(data.subarray(0, 8), createClaimDiscriminator)
    ) {
      // CreateClaim accounts: authority, payer (Gas Tank), contributor, workspace, claim, system program.
      if (data.length < 144 || instruction.accounts.length !== 6) {
        throw new PayrollClaimVerificationError("The Claim PDA instruction has an invalid format.");
      }
      const claimId = Buffer.from(data.subarray(8, 40)).toString("hex");
      const expected = expectedClaims.get(claimId);
      const accounts = instruction.accounts as string[];
      const payerAccepted = input.payerAddress !== undefined
        ? accounts[1] === input.payerAddress
        : signedBy(accountKeys, accounts[1]!);
      if (!expected && input.allowSiblingClaims) {
        // Another allocation batched into the same finalized transaction. It is
        // not verified field by field here (that happened when its own batch was
        // submitted), but it must provably belong to this workspace and run.
        let siblingClaimAddress: string | null = null;
        try {
          siblingClaimAddress = (await deriveClaimAddress(
            workspace,
            accounts[2]!,
            data.subarray(8, 40),
            programId
          )).address;
        } catch {
          siblingClaimAddress = null;
        }
        if (
          siblingClaimAddress === null ||
          accounts[0] !== input.authorityAddress ||
          !payerAccepted ||
          accounts[3] !== workspace ||
          accounts[4] !== siblingClaimAddress ||
          accounts[5] !== SYSTEM_PROGRAM_ADDRESS ||
          !sameBytes(data.subarray(40, 72), commitment)
        ) {
          throw new PayrollClaimVerificationError("The on-chain claim instruction does not match the approved payroll.");
        }
        continue;
      }
      if (
        !expected ||
        accounts[0] !== input.authorityAddress ||
        !payerAccepted ||
        accounts[2] !== expected.contributorAddress ||
        accounts[3] !== workspace ||
        accounts[4] !== expected.derivedClaim ||
        accounts[5] !== SYSTEM_PROGRAM_ADDRESS ||
        !sameBytes(data.subarray(40, 72), commitment) ||
        !sameBytes(data.subarray(72, 104), decodeHex32(expected.amountCommitment)) ||
        !Number.isSafeInteger(expected.amountCommitmentLeafIndex) ||
        expected.amountCommitmentLeafIndex < 0 ||
        expected.amountCommitmentProof.length > 16 ||
        new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(104, true) !== expected.amountCommitmentLeafIndex ||
        new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(108, true) !== expected.amountCommitmentProof.length ||
        data.length !== 144 + expected.amountCommitmentProof.length * 32 ||
        expected.amountCommitmentProof.some((sibling, index) =>
          !sameBytes(data.subarray(112 + index * 32, 144 + index * 32), decodeHex32(sibling))
        ) ||
        !sameBytes(
          data.subarray(112 + expected.amountCommitmentProof.length * 32, 144 + expected.amountCommitmentProof.length * 32),
          getAddressEncoder().encode(address(expected.escrowTokenAccount))
        )
      ) {
        throw new PayrollClaimVerificationError("The on-chain claim instruction does not match the approved payroll.");
      }
      matchedClaims.add(claimId);
    }
  }
  if (matchedClaims.size !== expectedClaims.size) {
    throw new PayrollClaimVerificationError("The finalized transaction does not contain every expected claim.");
  }

  const claimStateDiscriminator = await instructionDiscriminator(
    "account:ClaimState"
  );
  const workspaceBytes = Uint8Array.from(
    getAddressEncoder().encode(workspace)
  );
  const activeLifecycle = input.claimLifecycle === "active";
  // Escrow flag: 0 = not funded, 1 = funded. Status: 0 = unclaimed,
  // 1 = claimed, 2 = recovered, 3 = settlement pending.
  const lifecycleAccepted = (escrowFunded: number | undefined, status: number | undefined) =>
    activeLifecycle
      ? (escrowFunded === 0 || escrowFunded === 1) && (status === 0 || status === 3)
      : escrowFunded === 0 && status === 0;
  for (const expected of expectedClaims.values()) {
    const contributorBytes = Uint8Array.from(
      getAddressEncoder().encode(address(expected.contributorAddress))
    );
    const accountInfo = await readSolanaRpc<{
      value: {
        owner: string;
        executable: boolean;
        data: unknown;
      } | null;
    }>("getAccountInfo", [
      expected.claimAddress,
      { commitment: "finalized", encoding: "base64" }
    ]);
    const account = accountInfo.value;
    const data = decodeBase64AccountData(account?.data);
    if (
      !account ||
      account.owner !== programId ||
      account.executable ||
      !data ||
      data.length !== 203 ||
      !sameBytes(data.subarray(0, 8), claimStateDiscriminator) ||
      !sameBytes(data.subarray(8, 40), workspaceBytes) ||
      !sameBytes(data.subarray(40, 72), contributorBytes) ||
      !sameBytes(data.subarray(72, 104), expected.claimId) ||
      !sameBytes(data.subarray(104, 136), commitment) ||
      !sameBytes(data.subarray(136, 168), decodeHex32(expected.amountCommitment)) ||
      !sameBytes(data.subarray(168, 200), getAddressEncoder().encode(address(expected.escrowTokenAccount))) ||
      !lifecycleAccepted(data[200], data[201]) ||
      data[202] !== expected.claimBump
    ) {
      throw new PayrollClaimVerificationError(
        "The finalized Claim PDA account does not match the expected workspace, contributor, allocation, commitment, and claim lifecycle state."
      );
    }
  }
}

export type FinalizedPayrollClaimStatus = "unclaimed" | "claimed" | "recovered" | "settlement_pending";
export type FinalizedPayrollClaimState = {
  status: FinalizedPayrollClaimStatus;
  escrowFunded: boolean;
};

/** Reads the canonical Claim PDA at finalized commitment before any recovery affordance is offered. */
export async function getFinalizedPayrollClaimState(input: {
  authorityAddress: string;
  workspaceId: string;
  contributorAddress: string;
  claimId: string;
  claimAddress: string;
  allocationCommitment: string;
  amountCommitment: string;
  escrowTokenAccount: string;
}): Promise<FinalizedPayrollClaimState> {
  const config = loadPayloreConfig();
  const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
  if (!programId) throw new Error("The Paylore Payroll Program is not configured.");

  const claimId = decodeHex32(input.claimId);
  const allocationCommitment = decodeHex32(input.allocationCommitment);
  const amountCommitment = decodeHex32(input.amountCommitment);
  const { workspace } = await deriveWorkspaceAddress(
    input.authorityAddress, input.workspaceId, programId
  );
  const claim = await deriveClaimAddress(
    workspace, input.contributorAddress, claimId, programId
  );
  if (claim.address !== input.claimAddress) {
    throw new Error("The Claim PDA does not match this allocation.");
  }

  const response = await readSolanaRpc<{
    value: { owner: string; executable: boolean; data: unknown } | null;
  }>("getAccountInfo", [
    claim.address,
    { commitment: "finalized", encoding: "base64" }
  ]);
  const account = object(response)?.value;
  const accountRecord = object(account);
  const data = decodeBase64AccountData(accountRecord?.data);
  if (
    !accountRecord ||
    accountRecord.owner !== programId ||
    accountRecord.executable !== false ||
    !data ||
    data.length !== 203 ||
    !sameBytes(data.subarray(0, 8), await instructionDiscriminator("account:ClaimState")) ||
    !sameBytes(data.subarray(8, 40), getAddressEncoder().encode(workspace)) ||
    !sameBytes(data.subarray(40, 72), getAddressEncoder().encode(address(input.contributorAddress))) ||
    !sameBytes(data.subarray(72, 104), claimId) ||
    !sameBytes(data.subarray(104, 136), allocationCommitment) ||
    !sameBytes(data.subarray(136, 168), amountCommitment) ||
    !sameBytes(data.subarray(168, 200), getAddressEncoder().encode(address(input.escrowTokenAccount))) ||
    data[200] > 1 ||
    data[202] !== claim.bump ||
    data[201] > 3
  ) {
    throw new Error("The finalized Claim PDA does not match the expected allocation.");
  }

  const status: FinalizedPayrollClaimStatus = data[201] === 0 ? "unclaimed"
    : data[201] === 1 ? "claimed"
      : data[201] === 2 ? "recovered"
        : "settlement_pending";
  return { status, escrowFunded: data[200] === 1 };
}

/** Derives the reserve token account from the verified authority and configured mint. */
export async function derivePayrollReserveTokenAccount(
  reserveAuthorityAddress: string,
  mint: string
): Promise<string> {
  const [tokenAddress] = await findAssociatedTokenPda({
    owner: address(reserveAuthorityAddress),
    mint: address(mint),
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  return tokenAddress;
}

export async function verifyPayrollRecoveryTransaction(input: {
  signature: string;
  authorityAddress: string;
  reserveAuthorityAddress: string;
  workspaceId: string;
  contributorAddress: string;
  claimId: string;
  claimAddress: string;
  allocationCommitment: string;
  amountCommitment: string;
  escrowTokenAccount: string;
  reserveTokenAccount: string;
  mint: string;
  recoveryReasonCommitment: string;
}): Promise<void> {
  const config = loadPayloreConfig();
  const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
  if (!programId) {
    throw new Error("The Paylore Payroll Program is not configured.");
  }
  const claimId = decodeHex32(input.claimId);
  const allocationCommitment = decodeHex32(input.allocationCommitment);
  const amountCommitment = decodeHex32(input.amountCommitment);
  const reasonCommitment = decodeHex32(input.recoveryReasonCommitment);
  const workspaceResult = await deriveWorkspaceAddress(
    input.authorityAddress,
    input.workspaceId,
    programId
  );
  const workspace = workspaceResult.workspace;
  const claim = await deriveClaimAddress(
    workspace,
    input.contributorAddress,
    claimId,
    programId
  );
  if (claim.address !== input.claimAddress) {
    throw new Error("The recovery Claim PDA does not match the allocation.");
  }
  const [reserveState] = await getProgramDerivedAddress({
    programAddress: address(programId),
    seeds: [
      textEncoder.encode("reserve"),
      getAddressEncoder().encode(address(workspace))
    ]
  });

  const transaction = await readSolanaRpc<unknown>(
    "getTransaction",
    [
      input.signature,
      {
        // The raw `json` encoding is required here. With `jsonParsed` the node
        // replaces the Token-2022 confidential transfer with a decoded object
        // that carries no `data` or `accounts`, so the exact escrow-to-reserve
        // transfer could never be matched and a valid recovery was rejected.
        encoding: "json",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0
      }
    ]
  );
  const tx = readJsonEncodedTransaction(transaction);
  if (!tx) {
    // The node returned nothing usable for a signature already seen as
    // finalized (for example it has not indexed it yet). Nothing is known to
    // be wrong, so this stays a retryable error.
    throw new Error("The finalized recovery transaction could not be read from the cluster.");
  }
  if (
    !tx.succeeded ||
    !tx.signatures.includes(input.signature) ||
    !tx.signers.includes(input.reserveAuthorityAddress)
  ) {
    throw new PayrollClaimVerificationError(
      "The recovery transaction is not finalized successfully with the reserve authority signature."
    );
  }

  const recoverDiscriminator = await instructionDiscriminator("global:recover_claim");
  const instructionsSysvar = "Sysvar1nstructions1111111111111111111111111";
  let transferIndex = -1;
  let recoveryIndex = -1;
  let transferContext = "";
  let matchedTransfers = 0;
  let matchedRecoveries = 0;
  for (const instruction of tx.instructions) {
    const { index, accounts, data: instructionData } = instruction;
    if (
      instruction.programId === TOKEN_2022_PROGRAM_ADDRESS &&
      instructionData.length >= 2 &&
      instructionData[0] === 27 &&
      instructionData[1] === 7 &&
      accounts.length >= 5 &&
      accounts[0] === input.escrowTokenAccount &&
      accounts[1] === input.mint &&
      accounts[2] === input.reserveTokenAccount
    ) {
      transferIndex = index;
      transferContext = accounts[4] ?? "";
      matchedTransfers++;
    }
    if (
      instruction.programId === programId &&
      instructionData.length === 40 &&
      sameBytes(instructionData.subarray(0, 8), recoverDiscriminator) &&
      sameBytes(instructionData.subarray(8), reasonCommitment) &&
      accounts.length === 10 &&
      accounts[0] === input.contributorAddress &&
      accounts[1] === workspace &&
      accounts[2] === reserveState &&
      accounts[3] === input.reserveAuthorityAddress &&
      accounts[4] === input.reserveTokenAccount &&
      accounts[5] === input.mint &&
      accounts[6] === claim.address &&
      accounts[7] === input.escrowTokenAccount &&
      accounts[8] === instructionsSysvar &&
      accounts[9] === transferContext
    ) {
      recoveryIndex = index;
      matchedRecoveries++;
    }
  }

  if (
    matchedTransfers !== 1 ||
    matchedRecoveries !== 1 ||
    recoveryIndex !== transferIndex + 1 ||
    !transferContext
  ) {
    throw new PayrollClaimVerificationError(
      "The finalized recovery transaction does not include the exact escrow-to-reserve confidential transfer atomically bound to this Claim PDA."
    );
  }

  const claimStateDiscriminator = await instructionDiscriminator("account:ClaimState");
  const accountInfo = await readSolanaRpc<{
    value: { owner: string; executable: boolean; data: unknown } | null;
  }>("getAccountInfo", [
    claim.address,
    { commitment: "finalized", encoding: "base64" }
  ]);
  const account = object(accountInfo)?.value;
  const accountRecord = object(account);
  const data = decodeBase64AccountData(accountRecord?.data);
  if (
    !accountRecord ||
    accountRecord.owner !== programId ||
    accountRecord.executable !== false ||
    !data ||
    data.length !== 203 ||
    !sameBytes(data.subarray(0, 8), claimStateDiscriminator) ||
    !sameBytes(data.subarray(8, 40), getAddressEncoder().encode(address(workspace))) ||
    !sameBytes(data.subarray(40, 72), getAddressEncoder().encode(address(input.contributorAddress))) ||
    !sameBytes(data.subarray(72, 104), claimId) ||
    !sameBytes(data.subarray(104, 136), allocationCommitment) ||
    !sameBytes(data.subarray(136, 168), amountCommitment) ||
    !sameBytes(data.subarray(168, 200), getAddressEncoder().encode(address(input.escrowTokenAccount))) ||
    data[200] !== 1 ||
    data[201] !== 2 ||
    data[202] !== claim.bump
  ) {
    throw new Error(
      "The finalized Claim PDA is not in the expected RECOVERED state for this allocation."
    );
  }
}

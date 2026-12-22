import {
  COMPUTE_BUDGET_PROGRAM_ID,
  LIGHTHOUSE_PROGRAM_ID
} from "./gas-tank-funding-programs";

/**
 * What a wallet may add to a Gas-Tank-paid transaction after the contributor
 * authorized it. The browser's post-signature check and the relay's allowlists
 * both read this one definition, so a transaction one side accepts is never
 * refused by the other.
 *
 * A Gas-Tank-paid transaction reaches the wallet with no signature on it, because
 * the Gas Tank signs only after the relay has checked what the contributor
 * approved. Wallets treat an unsigned transaction as theirs to improve: Phantom
 * adds priority-fee (Compute Budget) instructions and Lighthouse guard
 * assertions, and Solflare adds the same guards. None of that changes what the
 * transaction does to the contributor's accounts or to the Gas Tank's funds, so
 * refusing it makes company-sponsored actions unusable in the most common
 * wallets. Accepting arbitrary changes would let a wallet, or a tampered page,
 * change what the Gas Tank pays for. This is the narrow middle:
 *
 *  - Compute Budget: one compute-unit limit and one compute-unit price, no
 *    accounts, and a priority fee the Gas Tank is willing to pay.
 *  - Lighthouse: only its read-only assertion instructions (2 to 17). Its memory
 *    instructions write an account and need a payer signature, so they are
 *    refused. An assertion cannot move funds or change any account.
 *
 * Nothing else is accepted. This module has no dependencies, like the Gas Tank
 * funding allowlist it extends.
 */

/** `SetComputeUnitLimit` and `SetComputeUnitPrice` in the Compute Budget program. */
const COMPUTE_BUDGET_SET_UNIT_LIMIT = 2;
const COMPUTE_BUDGET_SET_UNIT_PRICE = 3;
/** Lighthouse instructions 0 and 1 are `MemoryWrite` and `MemoryClose`; 2 to 17 only assert. */
const LIGHTHOUSE_FIRST_ASSERTION = 2;
const LIGHTHOUSE_LAST_ASSERTION = 17;

/** The most compute units Solana lets one transaction request. */
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
/**
 * The most priority fee a wallet may add to one sponsored transaction. It is far below
 * the per-transaction cost limit and the in-flight fee reservation of the relay, so the
 * whole fee (base plus priority) stays inside what the Gas Tank already reserves.
 */
export const MAX_WALLET_PRIORITY_FEE_LAMPORTS = 1_000_000n;
export const MAX_WALLET_LIGHTHOUSE_ASSERTIONS = 8;
/** Compute-unit limit, compute-unit price, and the guard assertions. */
export const MAX_WALLET_ADDED_INSTRUCTIONS = 2 + MAX_WALLET_LIGHTHOUSE_ASSERTIONS;

export type WalletAddedInstruction = {
  programAddress: string;
  accounts: readonly { address: string; signer: boolean }[];
  data: Uint8Array;
};

export type WalletAddition =
  | { kind: "compute_unit_limit"; units: number }
  | { kind: "compute_unit_price"; microLamportsPerUnit: bigint }
  | { kind: "lighthouse_assertion"; instruction: number };

export type WalletAdditionRefusal = {
  /** `fee` when only the priority fee is over the limit; `instruction` for everything else. */
  kind: "instruction" | "fee";
  /** What the wallet did, as a phrase that follows "the wallet": safe to show the contributor. */
  reason: string;
};

export type WalletAdditionReview =
  | { ok: true; additions: readonly WalletAddition[]; priorityFeeLamports: bigint }
  | { ok: false; refusal: WalletAdditionRefusal };

/** True for the two programs a wallet is allowed to add instructions for. */
export function isWalletAdditionProgram(programAddress: string): boolean {
  return programAddress === COMPUTE_BUDGET_PROGRAM_ID || programAddress === LIGHTHOUSE_PROGRAM_ID;
}

function refuse(kind: WalletAdditionRefusal["kind"], reason: string): { ok: false; refusal: WalletAdditionRefusal } {
  return { ok: false, refusal: { kind, reason } };
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function classify(
  instruction: WalletAddedInstruction,
  allowedSigners: ReadonlySet<string>
): { ok: true; addition: WalletAddition } | { ok: false; refusal: WalletAdditionRefusal } {
  const { data } = instruction;
  const discriminator = data[0];
  const label = discriminator === undefined ? "with no data" : String(discriminator);

  if (instruction.programAddress === COMPUTE_BUDGET_PROGRAM_ID) {
    if (instruction.accounts.length !== 0) {
      return refuse("instruction", "added a Compute Budget instruction that references accounts");
    }
    if (discriminator === COMPUTE_BUDGET_SET_UNIT_LIMIT && data.length === 5) {
      const units = view(data).getUint32(1, true);
      if (units < 1 || units > MAX_COMPUTE_UNIT_LIMIT) {
        return refuse("instruction", `set a compute-unit limit outside 1 to ${MAX_COMPUTE_UNIT_LIMIT}`);
      }
      return { ok: true, addition: { kind: "compute_unit_limit", units } };
    }
    if (discriminator === COMPUTE_BUDGET_SET_UNIT_PRICE && data.length === 9) {
      return {
        ok: true,
        addition: { kind: "compute_unit_price", microLamportsPerUnit: view(data).getBigUint64(1, true) }
      };
    }
    return refuse(
      "instruction",
      `added Compute Budget instruction ${label}, which is not a compute-unit limit or price`
    );
  }

  if (instruction.programAddress === LIGHTHOUSE_PROGRAM_ID) {
    if (
      discriminator === undefined ||
      discriminator < LIGHTHOUSE_FIRST_ASSERTION ||
      discriminator > LIGHTHOUSE_LAST_ASSERTION
    ) {
      return refuse("instruction", `added Lighthouse instruction ${label}, which is not a read-only check`);
    }
    // A compiled message records one role per account, not one per instruction, so a check on
    // the contributor's own account shows that account as a signer. Only a signer that the
    // request itself does not need is refused: it would add a signature to the transaction.
    if (instruction.accounts.some((account) => account.signer && !allowedSigners.has(account.address))) {
      return refuse(
        "instruction",
        "added a Lighthouse check that needs a signature from an account the request does not use"
      );
    }
    return { ok: true, addition: { kind: "lighthouse_assertion", instruction: discriminator } };
  }

  return refuse("instruction", `added an instruction from an unexpected program (${instruction.programAddress})`);
}

/**
 * Decides whether the instructions a wallet added are all acceptable, and what priority fee
 * they commit the Gas Tank to. `allowedSigners` are the accounts the request already needs a
 * signature from (the Gas Tank and the contributor).
 */
export function reviewWalletAdditions(
  instructions: readonly WalletAddedInstruction[],
  allowedSigners: ReadonlySet<string>
): WalletAdditionReview {
  if (instructions.length > MAX_WALLET_ADDED_INSTRUCTIONS) {
    return refuse(
      "instruction",
      `added ${instructions.length} instructions, more than the ${MAX_WALLET_ADDED_INSTRUCTIONS} a wallet may add`
    );
  }
  const additions: WalletAddition[] = [];
  for (const instruction of instructions) {
    const result = classify(instruction, allowedSigners);
    if (!result.ok) return result;
    additions.push(result.addition);
  }

  const limits = additions.filter((addition) => addition.kind === "compute_unit_limit");
  const prices = additions.filter((addition) => addition.kind === "compute_unit_price");
  const assertions = additions.filter((addition) => addition.kind === "lighthouse_assertion");
  // Solana rejects a transaction that carries two of the same Compute Budget instruction.
  if (limits.length > 1 || prices.length > 1) {
    return refuse("instruction", "added more than one compute-unit limit or price instruction");
  }
  if (assertions.length > MAX_WALLET_LIGHTHOUSE_ASSERTIONS) {
    return refuse(
      "instruction",
      `added ${assertions.length} Lighthouse checks, more than the ${MAX_WALLET_LIGHTHOUSE_ASSERTIONS} a wallet may add`
    );
  }

  const limit = limits[0];
  const price = prices[0];
  // Without its own limit the transaction is priced against the most it could request.
  const units = BigInt(limit?.kind === "compute_unit_limit" ? limit.units : MAX_COMPUTE_UNIT_LIMIT);
  const microLamports = price?.kind === "compute_unit_price" ? price.microLamportsPerUnit : 0n;
  const priorityFeeLamports = (units * microLamports + 999_999n) / 1_000_000n;
  if (priorityFeeLamports > MAX_WALLET_PRIORITY_FEE_LAMPORTS) {
    return refuse(
      "fee",
      `set a priority fee of up to ${priorityFeeLamports} lamports, above the ${MAX_WALLET_PRIORITY_FEE_LAMPORTS} lamports the Gas Tank pays`
    );
  }
  return { ok: true, additions, priorityFeeLamports };
}

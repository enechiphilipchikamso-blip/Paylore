import { getBase58Encoder } from "@solana/kit";

/**
 * Reads a `getTransaction` response requested with `encoding: "json"`.
 *
 * Verifiers must not read Token-2022 instructions from a `jsonParsed`
 * response. For programs it knows, the RPC node replaces the instruction with a
 * decoded `parsed` object and drops the raw `data` and `accounts` fields. The
 * confidential transfer that a recovery or settlement is bound to arrives that
 * way, so a verifier that looks for raw bytes never sees it and rejects a
 * transaction that is valid on-chain. Whether a node decodes an instruction, or
 * falls back to the partially decoded form, also depends on the node's parser
 * version.
 *
 * The `json` encoding is the same on every node: each top-level instruction is
 * `{ programIdIndex, accounts: number[], data: base58 }`, `accountKeys` is a
 * list of address strings, and the signers are the first
 * `header.numRequiredSignatures` static keys. A versioned (v0) transaction can
 * also reference addresses loaded from lookup tables; the RPC reports those in
 * `meta.loadedAddresses`, and they are indexed after the static keys, writable
 * first and then readonly.
 *
 * This module is pure (no configuration, no network) so the exact RPC shapes
 * can be covered by unit tests.
 */

export type ResolvedInstruction = {
  /** Position among the transaction's top-level instructions. */
  index: number;
  programId: string;
  /** The instruction's account addresses, in the order the instruction lists them. */
  accounts: string[];
  data: Uint8Array;
};

export type JsonEncodedTransaction = {
  slot: number;
  signatures: string[];
  /** Every address the transaction references: static keys, then loaded writable, then loaded readonly. */
  accountKeys: string[];
  /** The addresses that signed: the first `numRequiredSignatures` static keys. */
  signers: string[];
  /** False when the transaction was included but its execution failed. */
  succeeded: boolean;
  instructions: ResolvedInstruction[];
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value as string[]
    : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** How many writable and readonly addresses the message's lookup tables say were loaded. */
function declaredLookupAddresses(lookups: unknown): { writable: number; readonly: number } {
  const declared = { writable: 0, readonly: 0 };
  if (!Array.isArray(lookups)) return declared;
  for (const lookup of lookups) {
    const entry = record(lookup);
    if (Array.isArray(entry?.writableIndexes)) declared.writable += entry.writableIndexes.length;
    if (Array.isArray(entry?.readonlyIndexes)) declared.readonly += entry.readonlyIndexes.length;
  }
  return declared;
}

function loadedAddresses(
  meta: Record<string, unknown>,
  declared: { writable: number; readonly: number }
): string[] | null {
  const loaded = meta.loadedAddresses;
  // Nothing was loaded from lookup tables. A transaction that declares lookups
  // but reports no loaded addresses cannot be resolved safely.
  if (loaded === undefined || loaded === null) {
    return declared.writable + declared.readonly === 0 ? [] : null;
  }
  const entry = record(loaded);
  const writable = strings(entry?.writable);
  const readonly = strings(entry?.readonly);
  if (
    !writable || !readonly ||
    writable.length !== declared.writable || readonly.length !== declared.readonly
  ) return null;
  return [...writable, ...readonly];
}

/**
 * Returns the transaction in resolved form, or `null` when the response is
 * absent or is not a complete `json`-encoded transaction (for example a node
 * that has not indexed the signature yet). Callers treat `null` as "could not
 * be read", which is retryable, and a transaction that is readable but does not
 * match what they expect as a terminal mismatch.
 */
export function readJsonEncodedTransaction(response: unknown): JsonEncodedTransaction | null {
  const result = record(response);
  const meta = record(result?.meta);
  const transaction = record(result?.transaction);
  const message = record(transaction?.message);
  const header = record(message?.header);
  if (!result || !meta || !transaction || !message || !header) return null;

  const slot = typeof result.slot === "bigint" ? Number(result.slot) : result.slot;
  const signatures = strings(transaction.signatures);
  const staticKeys = strings(message.accountKeys);
  const numRequiredSignatures = nonNegativeInteger(header.numRequiredSignatures);
  const rawInstructions = message.instructions;
  if (
    nonNegativeInteger(slot) === null ||
    !signatures ||
    !staticKeys ||
    numRequiredSignatures === null ||
    numRequiredSignatures > staticKeys.length ||
    !Array.isArray(rawInstructions)
  ) {
    return null;
  }

  const loaded = loadedAddresses(meta, declaredLookupAddresses(message.addressTableLookups));
  if (!loaded) return null;
  const accountKeys = [...staticKeys, ...loaded];

  const base58 = getBase58Encoder();
  const instructions: ResolvedInstruction[] = [];
  for (const [index, rawInstruction] of rawInstructions.entries()) {
    const instruction = record(rawInstruction);
    const programIdIndex = nonNegativeInteger(instruction?.programIdIndex);
    const accountIndexes = instruction?.accounts;
    if (
      !instruction ||
      programIdIndex === null ||
      programIdIndex >= accountKeys.length ||
      typeof instruction.data !== "string" ||
      !Array.isArray(accountIndexes)
    ) {
      return null;
    }
    const accounts: string[] = [];
    for (const accountIndex of accountIndexes) {
      const position = nonNegativeInteger(accountIndex);
      if (position === null || position >= accountKeys.length) return null;
      accounts.push(accountKeys[position]!);
    }
    let data: Uint8Array;
    try {
      data = Uint8Array.from(base58.encode(instruction.data));
    } catch {
      return null;
    }
    instructions.push({ index, programId: accountKeys[programIdIndex]!, accounts, data });
  }

  return {
    slot: Number(slot),
    signatures,
    accountKeys,
    signers: staticKeys.slice(0, numRequiredSignatures),
    succeeded: meta.err === null,
    instructions
  };
}

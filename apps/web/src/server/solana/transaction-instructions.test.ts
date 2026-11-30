import { describe, expect, it } from "vitest";
import { getBase58Decoder } from "@solana/kit";
import { readJsonEncodedTransaction } from "./transaction-instructions";

const feePayer = "Config1111111111111111111111111111111111111";
const cosigner = "Stake11111111111111111111111111111111111111";
const token = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const lookedUpWritable = "SysvarC1ock11111111111111111111111111111111";
const lookedUpReadonly = "SysvarRent111111111111111111111111111111111";

function base58(bytes: number[]): string {
  return getBase58Decoder().decode(Uint8Array.from(bytes));
}

/** A `getTransaction` response requested with `encoding: "json"`. */
function response(overrides: {
  meta?: Record<string, unknown>;
  message?: Record<string, unknown>;
  slot?: unknown;
} = {}) {
  return {
    slot: overrides.slot ?? 99,
    meta: { err: null, loadedAddresses: { writable: [], readonly: [] }, ...overrides.meta },
    transaction: {
      signatures: ["sig-1", "sig-2"],
      message: {
        header: { numRequiredSignatures: 2, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [feePayer, cosigner, token],
        instructions: [
          { programIdIndex: 2, accounts: [0, 1], data: base58([27, 7, 1, 2, 3]), stackHeight: null }
        ],
        ...overrides.message
      }
    }
  };
}

describe("readJsonEncodedTransaction", () => {
  it("resolves program, accounts and raw data of each top-level instruction", () => {
    const transaction = readJsonEncodedTransaction(response());

    expect(transaction).toMatchObject({
      slot: 99,
      signatures: ["sig-1", "sig-2"],
      succeeded: true,
      signers: [feePayer, cosigner]
    });
    expect(transaction?.instructions).toEqual([
      { index: 0, programId: token, accounts: [feePayer, cosigner], data: Uint8Array.from([27, 7, 1, 2, 3]) }
    ]);
  });

  it("only treats the first numRequiredSignatures static keys as signers", () => {
    const transaction = readJsonEncodedTransaction(response({
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 }
      }
    }));

    expect(transaction?.signers).toEqual([feePayer]);
  });

  it("indexes addresses loaded from lookup tables after the static keys, writable first", () => {
    const transaction = readJsonEncodedTransaction(response({
      meta: { loadedAddresses: { writable: [lookedUpWritable], readonly: [lookedUpReadonly] } },
      message: {
        addressTableLookups: [{ accountKey: "table", writableIndexes: [0], readonlyIndexes: [0] }],
        instructions: [{ programIdIndex: 2, accounts: [3, 4, 0], data: base58([1]), stackHeight: null }]
      }
    }));

    expect(transaction?.accountKeys).toEqual([feePayer, cosigner, token, lookedUpWritable, lookedUpReadonly]);
    expect(transaction?.instructions[0]?.accounts).toEqual([lookedUpWritable, lookedUpReadonly, feePayer]);
    // Looked-up addresses can never be signers.
    expect(transaction?.signers).toEqual([feePayer, cosigner]);
  });

  it("reports an executed-but-failed transaction as not succeeded", () => {
    const transaction = readJsonEncodedTransaction(response({
      meta: { err: { InstructionError: [0, "Custom"] } }
    }));

    expect(transaction?.succeeded).toBe(false);
  });

  it("accepts a bigint slot and a response without loadedAddresses when no lookups are used", () => {
    const transaction = readJsonEncodedTransaction(response({ slot: 7n, meta: { loadedAddresses: undefined } }));

    expect(transaction?.slot).toBe(7);
  });

  it.each([
    ["no response", null],
    ["a non-object", "nope"],
    ["a response without a transaction", { slot: 1, meta: { err: null } }],
    ["a missing slot", { ...response(), slot: undefined }],
    ["a non-numeric slot", response({ slot: "42" })],
    ["jsonParsed account keys (objects, not strings)", response({
      message: { accountKeys: [{ pubkey: feePayer, signer: true }, { pubkey: cosigner, signer: true }, { pubkey: token }] }
    })],
    ["a header that requires more signers than static keys", response({
      message: { header: { numRequiredSignatures: 9, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 } }
    })],
    ["a program index outside the account list", response({
      message: { instructions: [{ programIdIndex: 9, accounts: [0], data: base58([1]) }] }
    })],
    ["an account index outside the account list", response({
      message: { instructions: [{ programIdIndex: 2, accounts: [0, 9], data: base58([1]) }] }
    })],
    ["data that is not base58", response({
      message: { instructions: [{ programIdIndex: 2, accounts: [0], data: "0OIl" }] }
    })],
    ["a parsed instruction without raw data", response({
      message: { instructions: [{ program: "spl-token-2022", programId: token, parsed: { type: "confidentialTransfer" } }] }
    })],
    ["lookups that were declared but not resolved", response({
      meta: { loadedAddresses: undefined },
      message: { addressTableLookups: [{ accountKey: "table", writableIndexes: [0], readonlyIndexes: [] }] }
    })],
    ["loaded addresses that do not match the declared lookups", response({
      meta: { loadedAddresses: { writable: [], readonly: [lookedUpReadonly] } },
      message: { addressTableLookups: [{ accountKey: "table", writableIndexes: [0], readonlyIndexes: [] }] }
    })]
  ])("returns null for %s", (_name, value) => {
    expect(readJsonEncodedTransaction(value)).toBeNull();
  });
});

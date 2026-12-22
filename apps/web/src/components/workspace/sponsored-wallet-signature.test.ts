import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransactionMessage,
  createNoopSigner,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { COMPUTE_BUDGET_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID } from "./gas-tank-funding-programs";
import { MAX_WALLET_PRIORITY_FEE_LAMPORTS } from "./sponsored-wallet-additions";
import {
  SponsoredWalletChangeError,
  assertWalletKeptSponsoredMessage
} from "./sponsored-wallet-signature";

const FEE_PAYER: Address = address("11111111111111111111111111111112");
const OWNER: Address = address("SysvarRent111111111111111111111111111111111");
const OTHER: Address = address("SysvarC1ock11111111111111111111111111111111");
const TOKEN_ACCOUNT: Address = address("SysvarS1otHashes111111111111111111111111111");
const MINT: Address = address("So11111111111111111111111111111111111111112");
const INSTRUCTIONS_SYSVAR: Address = address("Sysvar1nstructions1111111111111111111111111");
const MEMO: Address = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const TOKEN_2022: Address = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ZK_PROOF: Address = address("ZkE1Gama1Proof11111111111111111111111111111");
const COMPUTE_BUDGET: Address = address(COMPUTE_BUDGET_PROGRAM_ID);
const LIGHTHOUSE: Address = address(LIGHTHOUSE_PROGRAM_ID);
const LOOKUP_TABLE: Address = address("SysvarEpochSchedu1e111111111111111111111111");
const HASH_A: Blockhash = blockhash("EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N");
const HASH_B: Blockhash = blockhash("4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi");
const TEXT = new TextEncoder();

function littleEndian(value: bigint, bytes: number): number[] {
  return Array.from({ length: bytes }, (_, index) => Number((value >> BigInt(8 * index)) & 0xffn));
}

const memoInstruction = (text = "Paylore authorization"): Instruction => ({
  programAddress: MEMO,
  accounts: [{ address: OWNER, role: AccountRole.READONLY_SIGNER }],
  data: TEXT.encode(text)
});

/** A configure-style instruction that reads its proof from the instruction right after it. */
const configureInstruction: Instruction = {
  programAddress: TOKEN_2022,
  accounts: [
    { address: TOKEN_ACCOUNT, role: AccountRole.WRITABLE },
    { address: MINT, role: AccountRole.READONLY },
    { address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY },
    { address: OWNER, role: AccountRole.READONLY_SIGNER }
  ],
  data: Uint8Array.of(27, 2, 0, 0)
};
const proofInstruction: Instruction = { programAddress: ZK_PROOF, data: Uint8Array.of(4, 1, 2) };

/** What Paylore asks the wallet to sign. */
const PLAN: readonly Instruction[] = [memoInstruction(), configureInstruction, proofInstruction];

const computeLimit = (units: number): Instruction => ({
  programAddress: COMPUTE_BUDGET,
  data: Uint8Array.of(2, ...littleEndian(BigInt(units), 4))
});
const computePrice = (microLamportsPerUnit: bigint): Instruction => ({
  programAddress: COMPUTE_BUDGET,
  data: Uint8Array.of(3, ...littleEndian(microLamportsPerUnit, 8))
});
const guard = (
  discriminator: number,
  accounts: readonly { address: Address; role: AccountRole }[] = [
    { address: OWNER, role: AccountRole.READONLY }
  ]
): Instruction => ({
  programAddress: LIGHTHOUSE,
  accounts,
  data: Uint8Array.of(discriminator, 1, 2, 3, 4, 5, 6, 7, 8)
});

function compiled(
  instructions: readonly Instruction[],
  options: { hash?: Blockhash; feePayer?: Address } = {}
): Uint8Array {
  const message = appendTransactionMessageInstructions(
    instructions,
    setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: options.hash ?? HASH_A, lastValidBlockHeight: 100n },
      setTransactionMessageFeePayerSigner(
        createNoopSigner(options.feePayer ?? FEE_PAYER),
        createTransactionMessage({ version: 0 })
      )
    )
  );
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)));
}

function decodeV0(bytes: Uint8Array) {
  const decoded = getCompiledTransactionMessageDecoder().decode(bytes);
  if (decoded.version !== 0) throw new Error("expected a version 0 message");
  return decoded;
}

/** The same message with its read-only accounts listed in the opposite order. */
function withReversedReadonlyAccounts(bytes: Uint8Array): Uint8Array {
  const decoded = decodeV0(bytes);
  const { header, staticAccounts } = decoded;
  const start = staticAccounts.length - header.numReadonlyNonSignerAccounts;
  const remap = (index: number) => (index < start ? index : start + (staticAccounts.length - 1 - index));
  return Uint8Array.from(
    getCompiledTransactionMessageEncoder().encode({
      ...decoded,
      staticAccounts: [...staticAccounts.slice(0, start), ...staticAccounts.slice(start).reverse()],
      instructions: decoded.instructions.map((instruction) => ({
        programAddressIndex: remap(instruction.programAddressIndex),
        accountIndices: instruction.accountIndices?.map(remap),
        data: instruction.data
      }))
    })
  );
}

const REQUESTED = compiled(PLAN);

function refusal(signed: Uint8Array): SponsoredWalletChangeError {
  try {
    assertWalletKeptSponsoredMessage(REQUESTED, signed);
  } catch (error) {
    expect(error).toBeInstanceOf(SponsoredWalletChangeError);
    return error as SponsoredWalletChangeError;
  }
  throw new Error("expected the wallet's change to be refused");
}

describe("assertWalletKeptSponsoredMessage: what is accepted", () => {
  it("accepts the exact message the wallet was asked to sign", () => {
    expect(assertWalletKeptSponsoredMessage(REQUESTED, compiled(PLAN))).toEqual({
      blockhashReplaced: false,
      additions: []
    });
  });

  it("accepts a wallet that only refreshed the recent blockhash", () => {
    expect(assertWalletKeptSponsoredMessage(REQUESTED, compiled(PLAN, { hash: HASH_B }))).toEqual({
      blockhashReplaced: true,
      additions: []
    });
  });

  it("accepts the priority fee ahead of the plan and the guard checks after it that Phantom adds", () => {
    const signed = compiled(
      [
        computeLimit(200_000),
        computePrice(5_000n),
        ...PLAN,
        guard(5, [{ address: OWNER, role: AccountRole.READONLY }]),
        guard(9, [{ address: TOKEN_ACCOUNT, role: AccountRole.READONLY }])
      ],
      { hash: HASH_B }
    );
    const review = assertWalletKeptSponsoredMessage(REQUESTED, signed);
    expect(review.blockhashReplaced).toBe(true);
    expect(review.additions.map((addition) => addition.kind)).toEqual([
      "compute_unit_limit",
      "compute_unit_price",
      "lighthouse_assertion",
      "lighthouse_assertion"
    ]);
  });

  it("accepts a priority fee alone, and guard checks alone, without a new blockhash", () => {
    expect(
      assertWalletKeptSponsoredMessage(REQUESTED, compiled([computeLimit(300_000), computePrice(1_000n), ...PLAN]))
    ).toMatchObject({ blockhashReplaced: false, additions: [{ kind: "compute_unit_limit" }, { kind: "compute_unit_price" }] });
    expect(assertWalletKeptSponsoredMessage(REQUESTED, compiled([...PLAN, guard(2)]))).toMatchObject({
      blockhashReplaced: false,
      additions: [{ kind: "lighthouse_assertion", instruction: 2 }]
    });
  });

  it("accepts a guard check on an account the request does not mention, as a read-only account", () => {
    expect(
      assertWalletKeptSponsoredMessage(
        REQUESTED,
        compiled([...PLAN, guard(5, [{ address: OTHER, role: AccountRole.READONLY }])])
      ).additions
    ).toHaveLength(1);
  });

  it("accepts a guard check that reads an account the request writes", () => {
    expect(
      assertWalletKeptSponsoredMessage(
        REQUESTED,
        compiled([...PLAN, guard(9, [{ address: TOKEN_ACCOUNT, role: AccountRole.READONLY }])])
      ).additions
    ).toHaveLength(1);
  });

  it("compares what each instruction does, not where its accounts sit in the message", () => {
    const signed = compiled([computeLimit(200_000), computePrice(5_000n), ...PLAN, guard(5)], { hash: HASH_B });
    const reordered = withReversedReadonlyAccounts(signed);
    expect(Array.from(reordered)).not.toEqual(Array.from(signed));
    expect(assertWalletKeptSponsoredMessage(REQUESTED, reordered).additions).toHaveLength(3);
    // The wallet may reorder the accounts of an otherwise untouched message too.
    expect(assertWalletKeptSponsoredMessage(REQUESTED, withReversedReadonlyAccounts(REQUESTED))).toEqual({
      blockhashReplaced: false,
      additions: []
    });
  });
});

describe("assertWalletKeptSponsoredMessage: what is refused", () => {
  it("names the change in a message the contributor can read", () => {
    const error = refusal(compiled(PLAN, { feePayer: OTHER }));
    expect(error.name).toBe("SponsoredWalletChangeError");
    expect(error.reason).toBe("changed the fee payer");
    expect(error.message).toBe(
      "The wallet changed the sponsored transaction after authorization: it changed the fee payer. No transaction was submitted."
    );
  });

  it("refuses changed instruction data, even with a refreshed blockhash", () => {
    expect(
      refusal(compiled([memoInstruction("other"), configureInstruction, proofInstruction], { hash: HASH_B })).reason
    ).toContain(`added or changed an instruction for program ${MEMO}`);
  });

  it("refuses a requested instruction the wallet removed", () => {
    // Removing the proof instruction also takes the proof program out of the message.
    expect(refusal(compiled([memoInstruction(), configureInstruction])).reason).toBe(
      "removed an account the request uses"
    );
    // Removing one of two instructions that share their accounts leaves the accounts as they were.
    expect(() =>
      assertWalletKeptSponsoredMessage(
        compiled([memoInstruction("first"), memoInstruction("second")]),
        compiled([memoInstruction("first")])
      )
    ).toThrow("altered or removed an instruction Paylore requested");
  });

  it("refuses the requested instructions in another order", () => {
    expect(refusal(compiled([memoInstruction(), proofInstruction, configureInstruction])).reason).toContain(
      "added or changed an instruction for program"
    );
  });

  it("refuses an instruction from any program other than the two wallets may add for", () => {
    expect(refusal(compiled([...PLAN, memoInstruction("another memo")])).reason).toContain(
      `added or changed an instruction for program ${MEMO}`
    );
  });

  it("refuses Lighthouse's memory instructions, which write an account", () => {
    for (const discriminator of [0, 1]) {
      expect(refusal(compiled([...PLAN, guard(discriminator)])).reason).toContain(
        `Lighthouse instruction ${discriminator}, which is not a read-only check`
      );
    }
  });

  it("refuses a guard check that brings a new account with write access or a signature", () => {
    for (const role of [AccountRole.WRITABLE, AccountRole.READONLY_SIGNER, AccountRole.WRITABLE_SIGNER]) {
      expect(refusal(compiled([...PLAN, guard(5, [{ address: OTHER, role }])])).reason, String(role)).toBe(
        "added an account with signing or write access"
      );
    }
  });

  it("refuses a wallet that raises the permissions of an account the request uses", () => {
    expect(
      refusal(compiled([...PLAN, guard(5, [{ address: OWNER, role: AccountRole.WRITABLE_SIGNER }])])).reason
    ).toBe("changed the permissions of an account the request uses");
    expect(
      refusal(compiled([...PLAN, guard(5, [{ address: MINT, role: AccountRole.WRITABLE }])])).reason
    ).toBe("changed the permissions of an account the request uses");
  });

  it("refuses a Compute Budget instruction that names accounts, or is not a limit or a price", () => {
    expect(
      refusal(
        compiled([
          { ...computeLimit(200_000), accounts: [{ address: OWNER, role: AccountRole.READONLY }] },
          ...PLAN
        ])
      ).reason
    ).toContain("references accounts");
    expect(
      refusal(compiled([{ programAddress: COMPUTE_BUDGET, data: Uint8Array.of(1, 0, 0, 1, 0) }, ...PLAN])).reason
    ).toContain("not a compute-unit limit or price");
  });

  it("refuses a second limit, and a priority fee above what the Gas Tank pays", () => {
    expect(refusal(compiled([computeLimit(100_000), computeLimit(200_000), ...PLAN])).reason).toContain(
      "more than one"
    );
    expect(
      refusal(
        compiled([computeLimit(1_000_000), computePrice(MAX_WALLET_PRIORITY_FEE_LAMPORTS + 1n), ...PLAN])
      ).reason
    ).toContain("above the 1000000 lamports the Gas Tank pays");
  });

  it("refuses more added instructions than a wallet may add", () => {
    const refused = refusal(
      compiled([computeLimit(300_000), computePrice(1_000n), ...PLAN, ...Array.from({ length: 9 }, () => guard(2))])
    );
    expect(refused.reason).toContain("added 11 instructions, more than the 10 a wallet may add");
  });

  it("refuses an instruction inserted between the ones requested, which would move a proof's offset", () => {
    expect(
      refusal(compiled([memoInstruction(), configureInstruction, computeLimit(200_000), proofInstruction])).reason
    ).toBe("inserted an instruction between the ones Paylore requested");
    expect(
      refusal(compiled([memoInstruction(), guard(2), configureInstruction, proofInstruction])).reason
    ).toBe("inserted an instruction between the ones Paylore requested");
  });

  it("refuses a different transaction format and address lookup tables", () => {
    const decoded = decodeV0(compiled(PLAN));
    const legacy = Uint8Array.from(
      getCompiledTransactionMessageEncoder().encode({ ...decoded, version: "legacy" } as never)
    );
    expect(refusal(legacy).reason).toBe("changed the transaction format");
    const withLookup = Uint8Array.from(
      getCompiledTransactionMessageEncoder().encode({
        ...decoded,
        addressTableLookups: [{ lookupTableAddress: LOOKUP_TABLE, writableIndexes: [0], readonlyIndexes: [] }]
      })
    );
    expect(refusal(withLookup).reason).toBe("added address lookup tables");
  });

  it("refuses bytes that are not a transaction message", () => {
    expect(refusal(new Uint8Array([1, 2, 3])).reason).toBe("returned a transaction that could not be read");
  });

  it("does not blame the wallet when Paylore's own message cannot be read", () => {
    const attempt = () => assertWalletKeptSponsoredMessage(new Uint8Array([1, 2, 3]), compiled(PLAN));
    expect(attempt).toThrow("Paylore could not read the transaction it prepared");
    expect(attempt).not.toThrow(SponsoredWalletChangeError);
  });
});

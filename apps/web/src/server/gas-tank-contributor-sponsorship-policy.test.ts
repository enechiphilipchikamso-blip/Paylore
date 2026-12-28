import { describe, expect, it } from "vitest";
import { getAddressEncoder, address } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import {
  assertAllowedContributorSponsoredMessage,
  listContributorProofAccountCreations,
  MAX_SPONSORED_CIRCLE_TOKEN_ACCOUNT_RENT_LAMPORTS,
  type ContributorSponsoredFamily,
  type ContributorUnwrapExpectation
} from "./gas-tank-contributor-sponsorship-policy";
import {
  assertAllowedConfidentialAccountSetupMessage,
  assertSponsoredCost,
  MAX_SPONSORED_TRANSACTION_BYTES,
  type DecodedSetupMessage
} from "./gas-tank-sponsorship-policy";
import {
  CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO,
  CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO
} from "./sponsored-authorization-memos";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  buildApplyFixture,
  buildCloseFixture,
  buildSetupFixture,
  buildUnwrapFixture,
  buildWithdrawFixture,
  type FixtureTransaction,
  type SponsoredFixtureContext
} from "./__fixtures__/sponsored-plans";

const SETUP_MEMO = "Paylore confidential-account setup authorization";

function ids(context: SponsoredFixtureContext) {
  return {
    feePayerAddress: context.gasTank.address as string,
    ownerAddress: context.owner.address as string,
    mintAddress: context.mint as string,
    tokenAccountAddress: context.token as string,
    token2022ProgramAddress: TOKEN_2022_PROGRAM_ADDRESS as string
  };
}

function check(
  family: ContributorSponsoredFamily,
  context: SponsoredFixtureContext,
  transaction: FixtureTransaction,
  unwrap?: ContributorUnwrapExpectation
) {
  return assertAllowedContributorSponsoredMessage({
    family,
    message: transaction.message,
    ...ids(context),
    ...(unwrap ? { unwrap } : {})
  });
}

function mutate(
  transaction: FixtureTransaction,
  edit: (message: {
    staticAccounts: string[];
    header: DecodedSetupMessage["header"];
    instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
  }) => void
): FixtureTransaction {
  const copy = {
    staticAccounts: [...transaction.message.staticAccounts],
    header: { ...transaction.message.header },
    instructions: transaction.message.instructions.map((instruction) => ({
      programAddressIndex: instruction.programAddressIndex,
      accountIndices: instruction.accountIndices ? [...instruction.accountIndices] : undefined,
      data: instruction.data ? Uint8Array.from(instruction.data as ArrayLike<number>) : undefined
    }))
  };
  edit(copy);
  return {
    ...transaction,
    message: { ...transaction.message, ...copy }
  };
}

function indexOfInstruction(transaction: FixtureTransaction, program: string, predicate?: (data: Uint8Array) => boolean) {
  return transaction.message.instructions.findIndex((instruction) =>
    transaction.message.staticAccounts[instruction.programAddressIndex] === program &&
    (!predicate || predicate(Uint8Array.from((instruction.data ?? []) as ArrayLike<number>)))
  );
}

const ZK = "ZkE1Gama1Proof11111111111111111111111111111";
const RECORD = "recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5";
const SYSTEM = "11111111111111111111111111111111";

describe("real SDK plans through the sponsorship allowlists", () => {
  it("the Associated Token program address in the allowlists is the SDK's", async () => {
    expect(String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS)).toBe("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
    const fixture = await buildSetupFixture(SETUP_MEMO);
    const hasAssociated = fixture.transactions.some((transaction) =>
      transaction.message.instructions.some((instruction) =>
        transaction.message.staticAccounts[instruction.programAddressIndex] === String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
      )
    );
    expect(hasAssociated).toBe(true);
  });

  it("accepts the sponsored confidential-account setup the browser really produces", async () => {
    const fixture = await buildSetupFixture(SETUP_MEMO);
    expect(fixture.transactions.length).toBeGreaterThan(0);
    for (const transaction of fixture.transactions) {
      expect(transaction.wireBytes).toBeLessThanOrEqual(MAX_SPONSORED_TRANSACTION_BYTES);
      expect(() => assertAllowedConfidentialAccountSetupMessage({
        message: transaction.message,
        ...ids(fixture.context)
      })).not.toThrow();
    }
  });

  describe("CloseAccount family", () => {
    it("accepts every transaction of the sponsored empty-then-close plan and fits the size limit", async () => {
      const fixture = await buildCloseFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
      const all = [...fixture.emptyTransactions, ...fixture.closeTransactions];
      expect(fixture.emptyTransactions.length).toBeGreaterThanOrEqual(1);
      expect(fixture.closeTransactions).toHaveLength(1);
      const actions = new Set<string>();
      for (const transaction of all) {
        expect(transaction.wireBytes).toBeLessThanOrEqual(MAX_SPONSORED_TRANSACTION_BYTES);
        const verdict = check("confidential_account_close", fixture.context, transaction);
        verdict.actions.forEach((action) => actions.add(action));
      }
      expect([...actions].sort()).toEqual([
        "close_account", "close_proof_account", "create_proof_account", "empty_account", "verify_proof"
      ]);
    });

    it("only accepts a CloseAccount that returns the rent to the contributor", async () => {
      const fixture = await buildCloseFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
      const closeTransaction = fixture.closeTransactions[0]!;
      const target = indexOfInstruction(closeTransaction, TOKEN_2022_PROGRAM_ADDRESS, (data) => data[0] === 9);
      expect(target).toBeGreaterThanOrEqual(0);
      const redirected = mutate(closeTransaction, (message) => {
        // Destination becomes the Gas Tank (account index 0): the rent would flow back to the sponsor.
        message.instructions[target]!.accountIndices![1] = 0;
      });
      expect(() => check("confidential_account_close", fixture.context, redirected))
        .toThrow("sponsored_token_instruction_denied");
    });

    it("rejects a proof-context close that sends rent anywhere but the Gas Tank", async () => {
      const fixture = await buildCloseFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
      const withCleanup = fixture.emptyTransactions.find((transaction) =>
        indexOfInstruction(transaction, ZK, (data) => data[0] === 0) >= 0
      )!;
      const target = indexOfInstruction(withCleanup, ZK, (data) => data[0] === 0);
      const ownerIndex = withCleanup.message.staticAccounts.indexOf(fixture.context.owner.address);
      const siphoned = mutate(withCleanup, (message) => {
        message.instructions[target]!.accountIndices![1] = ownerIndex;
      });
      expect(() => check("confidential_account_close", fixture.context, siphoned))
        .toThrow("sponsored_proof_instruction_denied");
    });

    it("refuses cash-out instructions in a close transaction", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      for (const transaction of fixture.transactions) {
        expect(() => check("confidential_account_close", fixture.context, transaction)).toThrow();
      }
    });
  });

  describe("cash-out family", () => {
    it("accepts every transaction of the sponsored withdrawal plan and fits the size limit", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      expect(fixture.transactions.length).toBeGreaterThanOrEqual(4);
      const actions = new Set<string>();
      for (const transaction of fixture.transactions) {
        expect(transaction.wireBytes).toBeLessThanOrEqual(MAX_SPONSORED_TRANSACTION_BYTES);
        check("contributor_cash_out", fixture.context, transaction).actions.forEach((action) => actions.add(action));
      }
      expect([...actions].sort()).toEqual([
        "close_proof_account", "create_proof_account", "stage_proof_record", "verify_proof", "withdraw"
      ]);
    });

    it("accepts the sponsored unwrap that creates a missing Circle USDC account, funded by the Gas Tank", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      expect(fixture.transactions).toHaveLength(1);
      const transaction = fixture.transactions[0]!;
      expect(transaction.wireBytes).toBeLessThanOrEqual(MAX_SPONSORED_TRANSACTION_BYTES);
      const verdict = check("contributor_cash_out", fixture.context, transaction, fixture.expectation);
      expect([...verdict.actions].sort()).toEqual(["create_destination_account", "unwrap"]);
      // The account's rent is a permanent cost, reserved in full next to the network fee.
      expect(verdict.reservedRentLamports).toBe(MAX_SPONSORED_CIRCLE_TOKEN_ACCOUNT_RENT_LAMPORTS);
      // The Gas Tank is in exactly one instruction: as the funder of that account. It is in no
      // unwrap instruction, so it is never a token authority, source or destination of any value.
      const gasTankIndex = 0;
      const touching = transaction.message.instructions.filter((instruction) =>
        (instruction.accountIndices ?? []).includes(gasTankIndex)
      );
      expect(touching).toHaveLength(1);
      expect(transaction.message.staticAccounts[touching[0]!.programAddressIndex])
        .toBe(String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS));
      expect(touching[0]!.accountIndices![0]).toBe(gasTankIndex);
      // A single signature covers both roles: the Gas Tank is the fee payer and the funder.
      expect(transaction.message.header.numSignerAccounts).toBe(2);
    });

    it("accepts an unwrap into a Circle USDC account that already exists and puts no rent at stake", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO, 1_000_000n, {
        createDestinationAccount: false
      });
      const transaction = fixture.transactions[0]!;
      const verdict = check("contributor_cash_out", fixture.context, transaction, fixture.expectation);
      expect([...verdict.actions]).toEqual(["unwrap"]);
      expect(verdict.reservedRentLamports).toBe(0n);
      for (const instruction of transaction.message.instructions) {
        expect(instruction.accountIndices ?? []).not.toContain(0);
      }
      expect(indexOfInstruction(transaction, String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS))).toBe(-1);
    });

    it("never lets the contributor pay the rent of a transaction the Gas Tank is sponsoring", async () => {
      // The retired shape: the Gas Tank pays the fee while the contributor funds the account.
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO, 1_000_000n, {
        destinationAccountFunder: "owner"
      });
      expect(() => check("contributor_cash_out", fixture.context, fixture.transactions[0]!, fixture.expectation))
        .toThrow("sponsored_associated_account_denied");
    });

    it("does not enter the Circle USDC account's rent in the temporary proof-account ledger", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      expect(listContributorProofAccountCreations(transaction.message, fixture.context.gasTank.address as string))
        .toEqual([]);
    });

    it("covers the network fee and the account rent in the cost check, and refuses when only the fee is covered", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const verdict = check("contributor_cash_out", fixture.context, transaction, fixture.expectation);
      const feeLamports = 5_000n;
      const cost = (balanceLamports: bigint) => assertSponsoredCost({
        transactionBytes: transaction.wireBytes,
        feeLamports,
        rentLamports: verdict.reservedRentLamports,
        balanceLamports
      });
      // A Gas Tank that holds the fee and a margin but not the rent is refused before anything is signed.
      expect(() => cost(feeLamports + 1_000_000n)).toThrow("gas_tank_insufficient_balance");
      // One that holds both is accepted.
      expect(() => cost(feeLamports + MAX_SPONSORED_CIRCLE_TOKEN_ACCOUNT_RENT_LAMPORTS + 1_000_000n)).not.toThrow();
    });

    it.each([
      ["funded by an account other than the Gas Tank", (message: Parameters<Parameters<typeof mutate>[1]>[0], ata: number, other: number) => {
        message.instructions[ata]!.accountIndices![0] = other;
      }],
      ["of an account other than the contributor's Circle USDC account", (message: Parameters<Parameters<typeof mutate>[1]>[0], ata: number, other: number) => {
        message.instructions[ata]!.accountIndices![1] = other;
      }],
      ["for an owner other than the contributor", (message: Parameters<Parameters<typeof mutate>[1]>[0], ata: number, other: number) => {
        message.instructions[ata]!.accountIndices![2] = other;
      }],
      ["for a mint other than Circle USDC", (message: Parameters<Parameters<typeof mutate>[1]>[0], ata: number, other: number) => {
        message.instructions[ata]!.accountIndices![3] = other;
      }],
      ["under a token program other than the classic one", (message: Parameters<Parameters<typeof mutate>[1]>[0], ata: number, other: number) => {
        message.instructions[ata]!.accountIndices![5] = other;
      }]
    ])("refuses the account creation %s", async (_name, edit) => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const ata = indexOfInstruction(transaction, String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS));
      // Any other account the message already holds: the contributor's wrapped token account.
      const other = transaction.message.staticAccounts.indexOf(fixture.context.token as string);
      expect(other).toBeGreaterThan(0);
      const altered = mutate(transaction, (message) => edit(message, ata, other));
      expect(() => check("contributor_cash_out", fixture.context, altered, fixture.expectation))
        .toThrow("sponsored_associated_account_denied");
    });

    it("refuses a plain Create, which would fail on an existing account, instead of the idempotent one", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const ata = indexOfInstruction(transaction, String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS));
      const plain = mutate(transaction, (message) => {
        message.instructions[ata]!.data = Uint8Array.from([0]);
      });
      expect(() => check("contributor_cash_out", fixture.context, plain, fixture.expectation))
        .toThrow("sponsored_associated_account_denied");
    });

    it("pays for the account once per transaction: a second creation is refused", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const ata = indexOfInstruction(transaction, String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS));
      const doubled = mutate(transaction, (message) => {
        const copy = message.instructions[ata]!;
        message.instructions.splice(ata + 1, 0, {
          programAddressIndex: copy.programAddressIndex,
          accountIndices: [...copy.accountIndices!],
          data: Uint8Array.from(copy.data!)
        });
      });
      expect(() => check("contributor_cash_out", fixture.context, doubled, fixture.expectation))
        .toThrow("sponsored_associated_account_denied");
    });

    it("pays for the account only as part of an unwrap into it, never as a transaction of its own", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const unwrapIndex = indexOfInstruction(transaction, fixture.expectation.tokenWrapProgramAddress as string);
      expect(unwrapIndex).toBeGreaterThanOrEqual(0);
      const createOnly = mutate(transaction, (message) => {
        message.instructions.splice(unwrapIndex, 1);
      });
      expect(() => check("contributor_cash_out", fixture.context, createOnly, fixture.expectation))
        .toThrow("sponsored_associated_account_denied");
    });

    it("does not sponsor creating the account in the CloseAccount family", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      expect(() => check("confidential_account_close", fixture.context, fixture.transactions[0]!, fixture.expectation))
        .toThrow();
    });

    it("rejects an unwrap when the Token Wrap path is not configured", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      expect(() => check("contributor_cash_out", fixture.context, fixture.transactions[0]!))
        .toThrow("sponsored_program_denied");
    });

    it("rejects an unwrap that pays out to somebody else's account", async () => {
      const fixture = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const wrongDestination: ContributorUnwrapExpectation = {
        ...fixture.expectation,
        unwrapAccounts: fixture.expectation.unwrapAccounts.map((account, index) =>
          index === 1 ? address("11111111111111111111111111111112") : account
        )
      };
      expect(() => check("contributor_cash_out", fixture.context, fixture.transactions[0]!, wrongDestination))
        .toThrow("sponsored_unwrap_instruction_denied");
    });

    describe("applying the pending balance", () => {
      const isApply = (data: Uint8Array) => data[0] === 27 && data[1] === 8;

      it("accepts the sponsored apply the browser really produces, as a transaction of its own", async () => {
        const fixture = await buildApplyFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        expect(fixture.transactions).toHaveLength(1);
        const transaction = fixture.transactions[0]!;
        expect(transaction.wireBytes).toBeLessThanOrEqual(MAX_SPONSORED_TRANSACTION_BYTES);
        expect(indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, isApply)).toBeGreaterThanOrEqual(0);
        const verdict = check("contributor_cash_out", fixture.context, transaction);
        expect([...verdict.actions]).toEqual(["apply_pending_balance"]);
        // The Gas Tank pays only the network fee: no temporary account, no rent at stake.
        expect(verdict.reservedRentLamports).toBe(0n);
        expect(listContributorProofAccountCreations(transaction.message, fixture.context.gasTank.address)).toEqual([]);
        // The Gas Tank is in no instruction at all, so it is never an authority, source or destination.
        for (const instruction of transaction.message.instructions) {
          expect(instruction.accountIndices ?? []).not.toContain(0);
        }
      });

      it("is not part of the CloseAccount family", async () => {
        const fixture = await buildApplyFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
        expect(() => check("confidential_account_close", fixture.context, fixture.transactions[0]!))
          .toThrow("sponsored_token_instruction_denied");
      });

      it("rejects an apply aimed at another token account", async () => {
        const fixture = await buildApplyFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        expect(() => assertAllowedContributorSponsoredMessage({
          family: "contributor_cash_out",
          message: fixture.transactions[0]!.message,
          ...ids(fixture.context),
          tokenAccountAddress: "11111111111111111111111111111112"
        })).toThrow("sponsored_token_instruction_denied");
      });

      it("rejects an apply that the contributor does not sign as the account owner", async () => {
        const fixture = await buildApplyFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        const transaction = fixture.transactions[0]!;
        const target = indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, isApply);
        // The authority becomes the Gas Tank (account index 0) instead of the contributor.
        const gasTankAsAuthority = mutate(transaction, (message) => {
          message.instructions[target]!.accountIndices![1] = 0;
        });
        expect(() => check("contributor_cash_out", fixture.context, gasTankAsAuthority))
          .toThrow("sponsored_token_instruction_denied");
      });

      it("rejects an apply with extra accounts or data", async () => {
        const fixture = await buildApplyFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        const transaction = fixture.transactions[0]!;
        const target = indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, isApply);
        const extraAccount = mutate(transaction, (message) => {
          message.instructions[target]!.accountIndices!.push(0);
        });
        expect(() => check("contributor_cash_out", fixture.context, extraAccount))
          .toThrow("sponsored_token_instruction_denied");
        const longerData = mutate(transaction, (message) => {
          const data = message.instructions[target]!.data!;
          const extended = new Uint8Array(data.length + 1);
          extended.set(data);
          message.instructions[target]!.data = extended;
        });
        expect(() => check("contributor_cash_out", fixture.context, longerData))
          .toThrow("sponsored_token_instruction_denied");
      });

      it("never lets an apply share a transaction with a withdrawal, proof accounts or an unwrap", async () => {
        const apply = await buildApplyFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        const withdraw = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
        const applyTransaction = apply.transactions[0]!;
        const applyInstruction = applyTransaction.message.instructions[
          indexOfInstruction(applyTransaction, TOKEN_2022_PROGRAM_ADDRESS, isApply)
        ]!;
        const withdrawTransaction = withdraw.transactions.find((transaction) =>
          indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, (data) => data[0] === 27 && data[1] === 6) >= 0
        )!;
        // The same signing keys and token account, so only the combination is what is refused.
        expect(() => assertAllowedContributorSponsoredMessage({
          family: "contributor_cash_out",
          message: mutate(withdrawTransaction, (message) => {
            const tokenIndex = message.staticAccounts.indexOf(withdraw.context.token);
            const ownerIndex = message.staticAccounts.indexOf(withdraw.context.owner.address);
            const programIndex = message.staticAccounts.indexOf(TOKEN_2022_PROGRAM_ADDRESS);
            message.instructions.push({
              programAddressIndex: programIndex,
              accountIndices: [tokenIndex, ownerIndex],
              data: Uint8Array.from(applyInstruction.data as ArrayLike<number>)
            });
          }).message,
          ...ids(withdraw.context)
        })).toThrow("sponsored_token_instruction_denied");
      });
    });

    it("rejects a withdrawal whose instruction offsets would read a proof from a sibling instruction", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const withdrawTransaction = fixture.transactions.find((transaction) =>
        indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, (data) => data[0] === 27 && data[1] === 6) >= 0
      )!;
      const target = indexOfInstruction(withdrawTransaction, TOKEN_2022_PROGRAM_ADDRESS, (data) => data[0] === 27 && data[1] === 6);
      const altered = mutate(withdrawTransaction, (message) => {
        message.instructions[target]!.data![47] = 1;
      });
      expect(() => check("contributor_cash_out", fixture.context, altered)).toThrow("sponsored_token_instruction_denied");
    });

    it("rejects a withdrawal that targets another token account", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const withdrawTransaction = fixture.transactions.find((transaction) =>
        indexOfInstruction(transaction, TOKEN_2022_PROGRAM_ADDRESS, (data) => data[0] === 27 && data[1] === 6) >= 0
      )!;
      expect(() => assertAllowedContributorSponsoredMessage({
        family: "contributor_cash_out",
        message: withdrawTransaction.message,
        ...ids(fixture.context),
        tokenAccountAddress: "11111111111111111111111111111112"
      })).toThrow("sponsored_token_instruction_denied");
    });

    it("rejects a proof record whose rent would come back to someone other than the Gas Tank", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const closing = fixture.transactions.find((transaction) =>
        indexOfInstruction(transaction, RECORD, (data) => data[0] === 3) >= 0
      )!;
      const target = indexOfInstruction(closing, RECORD, (data) => data[0] === 3);
      const ownerIndex = closing.message.staticAccounts.indexOf(fixture.context.owner.address);
      const siphoned = mutate(closing, (message) => {
        message.instructions[target]!.accountIndices![2] = ownerIndex;
      });
      expect(() => check("contributor_cash_out", fixture.context, siphoned)).toThrow("sponsored_record_instruction_denied");
    });

    it("rejects staging a proof record controlled by a key other than the Gas Tank", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const staging = fixture.transactions.find((transaction) =>
        indexOfInstruction(transaction, RECORD, (data) => data[0] === 1) >= 0
      )!;
      const target = indexOfInstruction(staging, RECORD, (data) => data[0] === 1);
      const ownerIndex = staging.message.staticAccounts.indexOf(fixture.context.owner.address);
      const foreignAuthority = mutate(staging, (message) => {
        message.instructions[target]!.accountIndices![1] = ownerIndex;
      });
      expect(() => check("contributor_cash_out", fixture.context, foreignAuthority)).toThrow("sponsored_record_instruction_denied");
    });
  });

  describe("every sponsored transaction", () => {
    it("requires the contributor's authorization memo exactly once", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const memoIndex = indexOfInstruction(transaction, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
      const wrongText = mutate(transaction, (message) => {
        message.instructions[memoIndex]!.data = new TextEncoder().encode("Paylore something else");
      });
      expect(() => check("contributor_cash_out", fixture.context, wrongText)).toThrow("sponsored_memo_instruction_denied");
      const duplicated = mutate(transaction, (message) => {
        message.instructions.push({ ...message.instructions[memoIndex]! });
      });
      expect(() => check("contributor_cash_out", fixture.context, duplicated)).toThrow("sponsored_memo_instruction_denied");
      const closeMemoOnCashOut = await buildCloseFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
      expect(() => check(
        "contributor_cash_out", closeMemoOnCashOut.context, closeMemoOnCashOut.closeTransactions[0]!
      )).toThrow();
    });

    it("requires the Gas Tank to be the fee payer and the contributor to sign", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      expect(() => assertAllowedContributorSponsoredMessage({
        family: "contributor_cash_out",
        message: transaction.message,
        ...ids(fixture.context),
        feePayerAddress: fixture.context.owner.address
      })).toThrow();
      const ownerIsNotSigner = mutate(transaction, (message) => {
        message.header.numSignerAccounts = message.staticAccounts.indexOf(fixture.context.owner.address);
      });
      expect(() => check("contributor_cash_out", fixture.context, ownerIsNotSigner)).toThrow();
    });

    it("refuses any other signer, lookup table, program or transfer", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const transaction = fixture.transactions[0]!;
      const withLookup = {
        ...transaction,
        message: { ...transaction.message, addressTableLookups: [{}] }
      };
      expect(() => check("contributor_cash_out", fixture.context, withLookup)).toThrow("sponsored_transaction_invalid");

      const systemTransfer = mutate(transaction, (message) => {
        const index = message.instructions.findIndex((instruction) => message.staticAccounts[instruction.programAddressIndex] === SYSTEM);
        const data = new Uint8Array(12);
        new DataView(data.buffer).setUint32(0, 2, true); // SystemProgram::Transfer
        message.instructions[index]!.data = data;
      });
      expect(() => check("contributor_cash_out", fixture.context, systemTransfer)).toThrow("sponsored_system_instruction_denied");

      const unknownProgram = mutate(transaction, (message) => {
        const index = message.instructions.findIndex((instruction) => message.staticAccounts[instruction.programAddressIndex] === ZK);
        message.staticAccounts[message.instructions[index]!.programAddressIndex] = "11111111111111111111111111111113";
      });
      expect(() => check("contributor_cash_out", fixture.context, unknownProgram)).toThrow("sponsored_program_denied");
    });

    it("never lets a created account be the Gas Tank, the contributor, the token account or the mint", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const creating = fixture.transactions.find((transaction) =>
        indexOfInstruction(transaction, SYSTEM) >= 0
      )!;
      const target = indexOfInstruction(creating, SYSTEM);
      const ownerIndex = creating.message.staticAccounts.indexOf(fixture.context.owner.address);
      const overwritingOwner = mutate(creating, (message) => {
        message.instructions[target]!.accountIndices![1] = ownerIndex;
      });
      // The contributor is a read-only signer here, so the system-instruction shape check rejects it first;
      // either way the Gas Tank can never fund an account at one of these addresses.
      expect(() => check("contributor_cash_out", fixture.context, overwritingOwner))
        .toThrow(/sponsored_(system_instruction|proof_account)_denied/);
    });

    it("caps the rent the Gas Tank fronts for one temporary account", async () => {
      const fixture = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
      const creating = fixture.transactions.find((transaction) => indexOfInstruction(transaction, SYSTEM) >= 0)!;
      const target = indexOfInstruction(creating, SYSTEM);
      const generous = mutate(creating, (message) => {
        const data = message.instructions[target]!.data!;
        new DataView(data.buffer, data.byteOffset, data.byteLength).setBigUint64(4, 50_000_000n, true);
      });
      expect(() => check("contributor_cash_out", fixture.context, generous)).toThrow("sponsored_proof_account_denied");
    });

    it("ignores an address encoder round trip (guards the fixtures against silent no-ops)", () => {
      const sample = address("11111111111111111111111111111112");
      expect(getAddressEncoder().encode(sample)).toHaveLength(32);
    });
  });
});

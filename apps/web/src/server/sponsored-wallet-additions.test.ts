/**
 * What a wallet may add to an unsigned Gas-Tank-paid transaction, put to the two places that
 * judge it: the browser, after the wallet signs, and the relay, before the Gas Tank signs.
 *
 * Every case is a real plan from the SDK builders that a wallet edits the way Phantom and Solflare
 * do, and the same edited message bytes go to both sides. The browser knows what it asked for, so
 * it may refuse more than the relay; it must never accept what the relay would refuse, or a
 * contributor would approve a transaction that then cannot be sent.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  LIGHTHOUSE_PROGRAM_ID
} from "../components/workspace/gas-tank-funding-programs";
import { assertWalletKeptSponsoredMessage } from "../components/workspace/sponsored-wallet-signature";
import {
  assertAllowedContributorSponsoredMessage,
  listContributorProofAccountCreations,
  type ContributorSponsoredFamily,
  type ContributorUnwrapExpectation
} from "./gas-tank-contributor-sponsorship-policy";
import {
  GasTankSponsorshipPolicyError,
  assertAllowedConfidentialAccountSetupMessage,
  type DecodedSetupMessage
} from "./gas-tank-sponsorship-policy";
import {
  CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO,
  CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO,
  SPL_MEMO_PROGRAM_ADDRESS
} from "./sponsored-authorization-memos";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  buildCloseFixture,
  buildSetupFixture,
  buildUnwrapFixture,
  buildWithdrawFixture,
  decodeSponsoredMessage,
  walletEditedMessage,
  type FixtureTransaction,
  type SponsoredFixtureContext,
  type WalletEdit,
  type WalletInstruction
} from "./__fixtures__/sponsored-plans";

const SETUP_MEMO = "Paylore confidential-account setup authorization";
const NEW_BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const UNRELATED_ACCOUNT = "SysvarC1ock11111111111111111111111111111111";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

function littleEndian(value: bigint, bytes: number): number[] {
  return Array.from({ length: bytes }, (_, index) => Number((value >> BigInt(8 * index)) & 0xffn));
}

const limit = (units: number): WalletInstruction => ({
  program: COMPUTE_BUDGET_PROGRAM_ID,
  data: [2, ...littleEndian(BigInt(units), 4)]
});
const price = (microLamportsPerUnit: bigint): WalletInstruction => ({
  program: COMPUTE_BUDGET_PROGRAM_ID,
  data: [3, ...littleEndian(microLamportsPerUnit, 8)]
});
const guard = (discriminator: number, accounts: readonly string[]): WalletInstruction => ({
  program: LIGHTHOUSE_PROGRAM_ID,
  accounts,
  data: [discriminator, 1, 2, 3, 4, 5, 6, 7, 8]
});

type Family = {
  name: string;
  context: SponsoredFixtureContext;
  transactions: FixtureTransaction[];
  feePayer: string;
  /** The relay's allowlist for this family, run on the message the wallet returned. */
  relay: (message: DecodedSetupMessage) => unknown;
};

function ids(context: SponsoredFixtureContext) {
  return {
    feePayerAddress: context.gasTank.address as string,
    ownerAddress: context.owner.address as string,
    mintAddress: context.mint as string,
    tokenAccountAddress: context.token as string,
    token2022ProgramAddress: TOKEN_2022_PROGRAM_ADDRESS as string
  };
}

function contributorRelay(
  family: ContributorSponsoredFamily,
  context: SponsoredFixtureContext,
  unwrap?: ContributorUnwrapExpectation
) {
  return (message: DecodedSetupMessage) =>
    assertAllowedContributorSponsoredMessage({ family, message, ...ids(context), ...(unwrap ? { unwrap } : {}) });
}

let families: Family[] = [];

beforeAll(async () => {
  const setup = await buildSetupFixture(SETUP_MEMO);
  const close = await buildCloseFixture(CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO);
  const withdraw = await buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
  const unwrap = await buildUnwrapFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO);
  families = [
    {
      name: "confidential account setup",
      context: setup.context,
      transactions: setup.transactions,
      feePayer: setup.context.gasTank.address,
      relay: (message) => assertAllowedConfidentialAccountSetupMessage({ message, ...ids(setup.context) })
    },
    {
      name: "account close",
      context: close.context,
      transactions: [...close.emptyTransactions, ...close.closeTransactions],
      feePayer: close.context.gasTank.address,
      relay: contributorRelay("confidential_account_close", close.context)
    },
    {
      name: "cash-out withdrawal",
      context: withdraw.context,
      transactions: withdraw.transactions,
      feePayer: withdraw.context.gasTank.address,
      relay: contributorRelay("contributor_cash_out", withdraw.context)
    },
    {
      name: "cash-out unwrap",
      context: unwrap.context,
      transactions: unwrap.transactions,
      feePayer: unwrap.context.gasTank.address,
      relay: contributorRelay("contributor_cash_out", unwrap.context, unwrap.expectation)
    }
  ];
}, 120_000);

type Outcome = { accepted: true; result: unknown } | { accepted: false; error: unknown };

function attempt(run: () => unknown): Outcome {
  try {
    return { accepted: true, result: run() };
  } catch (error) {
    return { accepted: false, error };
  }
}

type WalletCase = {
  name: string;
  edit: (context: SponsoredFixtureContext) => WalletEdit;
  browser: "accepts" | "refuses";
  relay: "accepts" | "refuses";
  /** The relay's refusal code, where it is the same in every family. */
  relayCode?: string;
};

const WALLET_CASES: WalletCase[] = [
  {
    name: "only a new recent blockhash",
    edit: () => ({ lifetimeToken: NEW_BLOCKHASH }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "a priority fee ahead of the plan (Phantom)",
    edit: () => ({ before: [limit(300_000), price(50_000n)] }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "Lighthouse checks after the plan",
    edit: (context) => ({ after: [guard(5, [context.owner.address]), guard(9, [context.token])] }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "everything Phantom adds, with a new blockhash",
    edit: (context) => ({
      before: [limit(300_000), price(50_000n)],
      after: [guard(5, [context.owner.address]), guard(9, [context.token]), guard(7, [context.mint])],
      lifetimeToken: NEW_BLOCKHASH
    }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "a Lighthouse check on an account the plan does not use",
    edit: () => ({ after: [guard(5, [UNRELATED_ACCOUNT])] }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "a Lighthouse check on the Gas Tank's own account",
    edit: (context) => ({ after: [guard(5, [context.gasTank.address])] }),
    browser: "accepts",
    relay: "accepts"
  },
  {
    name: "a priority fee above the cap",
    edit: () => ({ before: [limit(1_400_000), price(1_000_000_000n)] }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_priority_fee_denied"
  },
  {
    name: "a second compute-unit limit",
    edit: () => ({ before: [limit(100_000), limit(200_000)] }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "a Compute Budget instruction that is not a limit or a price",
    edit: () => ({ before: [{ program: COMPUTE_BUDGET_PROGRAM_ID, data: [1, 0, 0, 1, 0] }] }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "a Compute Budget instruction that names an account",
    edit: (context) => ({
      before: [{ program: COMPUTE_BUDGET_PROGRAM_ID, accounts: [context.owner.address], data: limit(200_000).data }]
    }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "Lighthouse MemoryWrite",
    edit: (context) => ({ after: [guard(0, [context.owner.address])] }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "Lighthouse MemoryClose",
    edit: (context) => ({ after: [guard(1, [context.owner.address])] }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "more instructions than a wallet may add",
    edit: (context) => ({
      before: [limit(300_000), price(1_000n)],
      after: Array.from({ length: 9 }, () => guard(2, [context.owner.address]))
    }),
    browser: "refuses",
    relay: "refuses",
    relayCode: "sponsored_wallet_instruction_denied"
  },
  {
    name: "a second memo",
    edit: (context) => ({
      after: [
        {
          program: SPL_MEMO_PROGRAM_ADDRESS,
          accounts: [context.owner.address],
          data: new TextEncoder().encode("another memo")
        }
      ]
    }),
    browser: "refuses",
    relay: "refuses"
  },
  {
    name: "a System program instruction that moves SOL",
    edit: (context) => ({
      after: [
        {
          program: SYSTEM_PROGRAM,
          accounts: [context.owner.address, context.gasTank.address],
          data: [2, 0, 0, 0, ...littleEndian(1_000_000n, 8)]
        }
      ]
    }),
    browser: "refuses",
    relay: "refuses"
  },
  {
    // The browser knows the plan's instructions and the offsets between them, so it refuses a
    // wallet that wedges anything inside. The relay does not know the request and accepts a
    // priority-fee instruction anywhere; at worst such a plan fails its simulation.
    name: "a compute-unit limit inserted inside the plan",
    edit: () => ({ between: { position: 1, instructions: [limit(200_000)] } }),
    browser: "refuses",
    relay: "accepts"
  }
];

describe("a wallet's edits to the sponsored transactions Paylore really builds", () => {
  it("has real plans to edit in every family", () => {
    expect(families.map((family) => family.name)).toEqual([
      "confidential account setup",
      "account close",
      "cash-out withdrawal",
      "cash-out unwrap"
    ]);
    for (const family of families) {
      expect(family.transactions.length, family.name).toBeGreaterThan(0);
      for (const transaction of family.transactions) {
        expect(attempt(() => family.relay(transaction.message)).accepted, family.name).toBe(true);
      }
    }
  });

  for (const walletCase of WALLET_CASES) {
    it(`${walletCase.name}: browser ${walletCase.browser}, relay ${walletCase.relay}`, () => {
      for (const family of families) {
        family.transactions.forEach((transaction, index) => {
          const label = `${family.name} transaction ${index}`;
          const edited = walletEditedMessage(transaction.messageBytes, walletCase.edit(family.context));
          const browser = attempt(() => assertWalletKeptSponsoredMessage(transaction.messageBytes, edited));
          const relay = attempt(() => family.relay(decodeSponsoredMessage(edited)));

          expect(browser.accepted, `${label}: browser`).toBe(walletCase.browser === "accepts");
          expect(relay.accepted, `${label}: relay`).toBe(walletCase.relay === "accepts");
          // The one rule that must never break: what the browser lets the contributor approve, the relay can send.
          if (browser.accepted) expect(relay.accepted, `${label}: browser accepted, relay must too`).toBe(true);

          if (!relay.accepted && walletCase.relayCode) {
            expect(relay.error, label).toBeInstanceOf(GasTankSponsorshipPolicyError);
            expect((relay.error as GasTankSponsorshipPolicyError).code, label).toBe(walletCase.relayCode);
          }
          if (relay.accepted) {
            // Whatever the wallet added, the relay reserves the same rent and sees the same actions.
            expect(relay.result, label).toEqual(family.relay(transaction.message));
          }
        });
      }
    });
  }

  it("lets a check name an account the plan itself creates, and sees it as the browser does", () => {
    const family = families.find((candidate) => candidate.name === "cash-out withdrawal")!;
    const withProofAccounts = family.transactions.filter(
      (transaction) => listContributorProofAccountCreations(transaction.message, family.feePayer).length > 0
    );
    expect(withProofAccounts.length).toBeGreaterThan(0);
    for (const transaction of withProofAccounts) {
      const [created] = listContributorProofAccountCreations(transaction.message, family.feePayer);
      const edited = walletEditedMessage(transaction.messageBytes, { after: [guard(5, [created!.address])] });
      expect(attempt(() => assertWalletKeptSponsoredMessage(transaction.messageBytes, edited)).accepted).toBe(true);
      expect(attempt(() => family.relay(decodeSponsoredMessage(edited))).accepted).toBe(true);
    }
  });
});

describe("the relay's own instruction count with a wallet's additions", () => {
  const closeFamily = () => families.find((candidate) => candidate.name === "account close")!;
  const isClose = (message: DecodedSetupMessage, instruction: DecodedSetupMessage["instructions"][number]) =>
    message.staticAccounts[instruction.programAddressIndex] === TOKEN_2022_PROGRAM_ADDRESS &&
    instruction.data?.length === 1 &&
    instruction.data[0] === 9;

  /** The close transaction with `extraOwn` more copies of its own CloseAccount instruction. */
  function padded(extraOwn: number, wallet: WalletEdit): DecodedSetupMessage {
    const family = closeFamily();
    const closeTransaction = family.transactions.find((transaction) =>
      transaction.message.instructions.some((instruction) => isClose(transaction.message, instruction))
    )!;
    const message = decodeSponsoredMessage(walletEditedMessage(closeTransaction.messageBytes, wallet));
    const close = message.instructions.find((instruction) => isClose(message, instruction))!;
    return {
      ...message,
      instructions: [...message.instructions, ...Array.from({ length: extraOwn }, () => ({ ...close }))]
    };
  }

  const code = (message: DecodedSetupMessage) => {
    const outcome = attempt(() => closeFamily().relay(message));
    return outcome.accepted ? "accepted" : (outcome.error as GasTankSponsorshipPolicyError).code;
  };
  const owner = () => closeFamily().context.owner.address;

  it("counts only the plan's own instructions against its limit of 12", () => {
    // The close transaction carries a memo and a CloseAccount; ten more make twelve of its own.
    const wallet: WalletEdit = {
      before: [limit(300_000), price(1_000n)],
      after: [guard(5, [owner()]), guard(9, [owner()])]
    };
    expect(code(padded(10, {}))).toBe("accepted");
    expect(code(padded(10, wallet))).toBe("accepted");
    expect(code(padded(11, {}))).toBe("sponsored_transaction_invalid");
    expect(code(padded(11, wallet))).toBe("sponsored_transaction_invalid");
  });

  it("refuses more instructions in all than twelve of the plan's own and ten added", () => {
    const tenAdded: WalletEdit = {
      before: [limit(1), price(1n)],
      after: Array.from({ length: 8 }, () => guard(2, [owner()]))
    };
    expect(code(padded(10, tenAdded))).toBe("accepted");
    const elevenAdded: WalletEdit = {
      before: [limit(1), price(1n)],
      after: Array.from({ length: 9 }, () => guard(2, [owner()]))
    };
    expect(code(padded(10, elevenAdded))).toBe("sponsored_transaction_invalid");
    // With room to spare for the plan, eleven added instructions are refused as a wallet's doing.
    expect(code(padded(0, elevenAdded))).toBe("sponsored_wallet_instruction_denied");
  });

  it("does not take wallet-added instructions for the action the plan must carry", () => {
    const message = decodeSponsoredMessage(
      walletEditedMessage(closeFamily().transactions[0]!.messageBytes, {
        before: [limit(200_000), price(1_000n)],
        after: [guard(5, [owner()])]
      })
    );
    const memoAndWalletOnly: DecodedSetupMessage = {
      ...message,
      instructions: message.instructions.filter((instruction) => {
        const program = message.staticAccounts[instruction.programAddressIndex];
        return program === SPL_MEMO_PROGRAM_ADDRESS || program === COMPUTE_BUDGET_PROGRAM_ID || program === LIGHTHOUSE_PROGRAM_ID;
      })
    };
    expect(memoAndWalletOnly.instructions.length).toBeGreaterThanOrEqual(4);
    expect(code(memoAndWalletOnly)).toBe("sponsored_instruction_missing");
  });

  it("names the program in the log when it refuses one, and only in the log", () => {
    const message = decodeSponsoredMessage(
      walletEditedMessage(closeFamily().transactions[0]!.messageBytes, {
        after: [{ program: UNRELATED_ACCOUNT, data: [1] }]
      })
    );
    const outcome = attempt(() => closeFamily().relay(message));
    expect(outcome.accepted).toBe(false);
    const error = (outcome as { error: GasTankSponsorshipPolicyError }).error;
    expect(error.code).toBe("sponsored_program_denied");
    expect(error.detail).toBe(`program ${UNRELATED_ACCOUNT}`);
    expect(error.message).toBe("sponsored_program_denied");
  });
});

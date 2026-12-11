/**
 * The cash-out ledger verifier against transactions built by the real Solana SDK plan
 * builders and compiled by the same planner the browser uses. Hand-written account
 * lists only prove what their author imagined; the account order here is whatever the
 * SDK really produces, so a drift in either place fails this file.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { generateKeyPairSigner, getBase58Decoder } from "@solana/kit";

const mocks = vi.hoisted(() => ({ readSolanaRpc: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("./rpc", () => ({ readSolanaRpc: mocks.readSolanaRpc }));

import { verifyFinalizedCashOutTransaction } from "./cash-out-ledger-verification";
import {
  buildOwnWalletWithdrawFixture,
  buildWithdrawFixture,
  type FixtureTransaction
} from "../__fixtures__/sponsored-plans";
import { CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO } from "../sponsored-authorization-memos";

const SIGNATURE = "5".repeat(88);
const AMOUNT = 1_000_000n;
const base58 = getBase58Decoder();

/** The one transaction of a plan that carries the Token-2022 confidential Withdraw instruction. */
function withdrawTransaction(transactions: FixtureTransaction[]): FixtureTransaction {
  const found = transactions.filter((transaction) =>
    transaction.message.instructions.some((instruction) =>
      transaction.message.staticAccounts[instruction.programAddressIndex] === TOKEN_2022_PROGRAM_ADDRESS &&
      instruction.data?.[0] === 27 && instruction.data[1] === 6
    )
  );
  expect(found).toHaveLength(1);
  return found[0];
}

/** What `getTransaction` returns for that transaction once it has finalized. */
function finalizedRpcTransaction(
  transaction: FixtureTransaction,
  balances: { tokenAccount: string; mint: string; owner: string; before: bigint; after: bigint }
) {
  const { message } = transaction;
  const accountIndex = message.staticAccounts.indexOf(balances.tokenAccount as never);
  expect(accountIndex).toBeGreaterThanOrEqual(0);
  const row = (amount: bigint) => ({
    accountIndex,
    mint: balances.mint,
    owner: balances.owner,
    programId: TOKEN_2022_PROGRAM_ADDRESS,
    uiTokenAmount: { amount: amount.toString(), decimals: 6 }
  });
  return {
    slot: 77,
    meta: { err: null, preTokenBalances: [row(balances.before)], postTokenBalances: [row(balances.after)] },
    transaction: {
      signatures: [SIGNATURE],
      message: {
        header: { numRequiredSignatures: message.header.numSignerAccounts },
        accountKeys: [...message.staticAccounts],
        instructions: message.instructions.map((instruction) => ({
          programIdIndex: instruction.programAddressIndex,
          accounts: [...(instruction.accountIndices ?? [])],
          data: base58.decode(Uint8Array.from(instruction.data ?? []))
        }))
      }
    }
  };
}

function verification(input: {
  walletAddress: string;
  tokenAccountAddress: string;
  wrappedMint: string;
  amount?: bigint;
}) {
  return verifyFinalizedCashOutTransaction({
    kind: "confidential_withdrawal",
    signature: SIGNATURE,
    amountBaseUnits: (input.amount ?? AMOUNT).toString(),
    walletAddress: input.walletAddress,
    tokenAccountAddress: input.tokenAccountAddress,
    wrappedMint: input.wrappedMint,
    circleMint: null,
    tokenWrapProgramId: "unused-for-withdrawals"
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("cash-out ledger verification of real SDK withdrawals", () => {
  it("accepts the final transaction of a Gas-Tank-paid withdrawal and names the Gas Tank as fee payer", async () => {
    const { context, transactions } = await buildWithdrawFixture(
      CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO,
      AMOUNT
    );
    mocks.readSolanaRpc.mockResolvedValue(finalizedRpcTransaction(withdrawTransaction(transactions), {
      tokenAccount: context.token,
      mint: context.mint,
      owner: context.owner.address,
      before: 500_000n,
      after: 500_000n + AMOUNT
    }));

    await expect(verification({
      walletAddress: context.owner.address,
      tokenAccountAddress: context.token,
      wrappedMint: context.mint
    })).resolves.toEqual({
      amountBaseUnits: AMOUNT.toString(),
      mint: context.mint,
      sourceTokenAccount: context.token,
      destinationTokenAccount: context.token,
      feePayerAddress: context.gasTank.address
    });
  });

  it("accepts a contributor-paid withdrawal and names the contributor as fee payer", async () => {
    const { context, transactions } = await buildOwnWalletWithdrawFixture(AMOUNT);
    mocks.readSolanaRpc.mockResolvedValue(finalizedRpcTransaction(withdrawTransaction(transactions), {
      tokenAccount: context.token,
      mint: context.mint,
      owner: context.owner.address,
      before: 0n,
      after: AMOUNT
    }));

    await expect(verification({
      walletAddress: context.owner.address,
      tokenAccountAddress: context.token,
      wrappedMint: context.mint
    })).resolves.toMatchObject({
      amountBaseUnits: AMOUNT.toString(),
      feePayerAddress: context.owner.address
    });
  });

  it.each([
    ["Gas-Tank-paid", () => buildWithdrawFixture(CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO, AMOUNT)],
    ["contributor-paid", () => buildOwnWalletWithdrawFixture(AMOUNT)]
  ] as const)("does not accept the real %s withdrawal for a different amount or a wallet that did not sign", async (_label, build) => {
    const { context, transactions } = await build();
    mocks.readSolanaRpc.mockResolvedValue(finalizedRpcTransaction(withdrawTransaction(transactions), {
      tokenAccount: context.token,
      mint: context.mint,
      owner: context.owner.address,
      before: 0n,
      after: AMOUNT
    }));

    await expect(verification({
      walletAddress: context.owner.address,
      tokenAccountAddress: context.token,
      wrappedMint: context.mint,
      amount: AMOUNT + 1n
    })).rejects.toMatchObject({ code: "cash_out_withdraw_instruction_not_verified" });

    const stranger = await generateKeyPairSigner();
    await expect(verification({
      walletAddress: stranger.address,
      tokenAccountAddress: context.token,
      wrappedMint: context.mint
    })).rejects.toMatchObject({ code: "cash_out_wallet_signature_missing" });
  });
});

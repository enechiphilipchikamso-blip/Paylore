import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransactionMessage,
  createNoopSigner,
  createTransactionMessage,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  SPONSORED_TRANSACTION_CHANGED,
  assertWalletKeptSponsoredMessage
} from "./sponsored-wallet-signature";

const FEE_PAYER: Address = address("11111111111111111111111111111112");
const OWNER: Address = address("SysvarRent111111111111111111111111111111111");
const OTHER: Address = address("SysvarC1ock11111111111111111111111111111111");
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const HASH_A: Blockhash = blockhash("EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N");
const HASH_B: Blockhash = blockhash("4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi");

function messageBytes(options: { hash?: Blockhash; feePayer?: Address; memo?: string } = {}) {
  const message = appendTransactionMessageInstruction(
    {
      programAddress: MEMO,
      accounts: [{ address: OWNER, role: AccountRole.READONLY_SIGNER }],
      data: new TextEncoder().encode(options.memo ?? "Paylore authorization")
    },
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

describe("assertWalletKeptSponsoredMessage", () => {
  it("accepts the exact message the wallet was asked to sign", () => {
    expect(assertWalletKeptSponsoredMessage(messageBytes(), messageBytes())).toBe(false);
  });

  it("accepts a wallet that only refreshed the recent blockhash", () => {
    expect(assertWalletKeptSponsoredMessage(messageBytes(), messageBytes({ hash: HASH_B }))).toBe(true);
  });

  it("refuses a changed fee payer", () => {
    expect(() =>
      assertWalletKeptSponsoredMessage(messageBytes(), messageBytes({ feePayer: OTHER }))
    ).toThrow(SPONSORED_TRANSACTION_CHANGED);
  });

  it("refuses changed instruction data, even with a refreshed blockhash", () => {
    expect(() =>
      assertWalletKeptSponsoredMessage(messageBytes(), messageBytes({ hash: HASH_B, memo: "other" }))
    ).toThrow(SPONSORED_TRANSACTION_CHANGED);
  });

  it("refuses bytes that are not a transaction message", () => {
    expect(() =>
      assertWalletKeptSponsoredMessage(messageBytes(), new Uint8Array([1, 2, 3]))
    ).toThrow(SPONSORED_TRANSACTION_CHANGED);
  });
});

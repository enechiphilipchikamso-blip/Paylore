import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  type Address,
  type TransactionSigner
} from "@solana/kit";
import { SPL_MEMO_PROGRAM_ADDRESS } from "../../server/sponsored-authorization-memos";

/** The instruction that carries the contributor's own signature on a Gas-Tank-paid transaction. */
export function authorizationMemoInstruction(owner: Address, authorizationMemo: string) {
  return {
    programAddress: address(SPL_MEMO_PROGRAM_ADDRESS),
    accounts: [{ address: owner, role: AccountRole.READONLY_SIGNER as const }],
    data: new TextEncoder().encode(authorizationMemo)
  };
}

/**
 * The empty transaction every planned step starts from. When an authorization memo
 * is given it is already inside, so the planner budgets for its bytes and signer
 * while packing: adding it afterwards pushed the largest proof transactions of a
 * sponsored cash-out past the 1,232-byte limit.
 */
export function createSponsoredBaseMessage(
  feePayer: TransactionSigner,
  owner: Address,
  authorizationMemo: string | null
) {
  const base = setTransactionMessageFeePayerSigner(
    feePayer,
    createTransactionMessage({ version: 0 })
  );
  return authorizationMemo === null
    ? base
    : appendTransactionMessageInstruction(
        authorizationMemoInstruction(owner, authorizationMemo),
        base
      );
}

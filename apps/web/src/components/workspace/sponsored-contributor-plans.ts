/**
 * The instruction plans for the contributor actions the workspace Gas Tank pays
 * for: emptying and closing a confidential account, and a confidential
 * withdrawal. The browser executes these and the relay allowlist tests compile
 * them, so the two cannot drift apart.
 *
 * In every plan the Gas Tank is a placeholder signer: it pays the network fee and
 * any temporary proof or record rent, and the server adds its signature. The
 * contributor is the authority, and any rent a closed account returns goes to the
 * contributor.
 */
import {
  getConfidentialWithdrawWithRecordInstructionPlan,
  getEmptyConfidentialTransferAccountInstructionPlan
} from "@solana-program/token-2022/confidential";
import { getCloseAccountInstruction } from "@solana-program/token-2022";
import { createNoopSigner, type Address, type InstructionPlan } from "@solana/kit";

type EmptyInput = Parameters<typeof getEmptyConfidentialTransferAccountInstructionPlan>[0];
type WithdrawInput = Parameters<typeof getConfidentialWithdrawWithRecordInstructionPlan>[0];

/** Proves the available balance is zero so the account can be closed. */
export function buildSponsoredEmptyAccountPlan(
  input: Omit<EmptyInput, "authority" | "payer"> & { owner: Address; gasTank: Address }
): Promise<InstructionPlan> {
  const { owner, gasTank, ...rest } = input;
  return getEmptyConfidentialTransferAccountInstructionPlan({
    ...rest,
    authority: createNoopSigner(owner),
    payer: createNoopSigner(gasTank)
  });
}

/** Closes the emptied account. Its rent goes to the contributor, never to the Gas Tank. */
export function buildSponsoredCloseAccountPlan(input: {
  token: Address;
  owner: Address;
}): InstructionPlan {
  return {
    kind: "single",
    planType: "instructionPlan",
    instruction: getCloseAccountInstruction({
      account: input.token,
      destination: input.owner,
      owner: createNoopSigner(input.owner)
    })
  };
}

/**
 * Moves available confidential balance to the contributor's public token account.
 * The batched range proof is staged in a record account, which keeps every
 * transaction small enough to carry the authorization memo. The Gas Tank, not a
 * throwaway key, controls that record and gets its rent back when it closes.
 */
export function buildSponsoredWithdrawPlan(
  input: Omit<
    WithdrawInput,
    "authority" | "payer" | "recordAuthority" | "recordPayer" | "recordRentReceiver"
  > & { owner: Address; gasTank: Address }
): Promise<InstructionPlan> {
  const { owner, gasTank, ...rest } = input;
  const gasTankSigner = createNoopSigner(gasTank);
  return getConfidentialWithdrawWithRecordInstructionPlan({
    ...rest,
    authority: createNoopSigner(owner),
    payer: gasTankSigner,
    recordAuthority: gasTankSigner
  });
}

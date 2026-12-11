/**
 * Who pays the network fee for a contributor's cash-out, and how that is chosen.
 *
 * Cash-out tries the workspace Gas Tank first. Only when the Gas Tank cannot pay
 * does the contributor get an explicit choice: pay the network fee with their own
 * connected wallet, or cancel. Choosing the wallet rebuilds the operation from
 * scratch, with the contributor as fee payer, a fresh blockhash and new
 * signatures. Nothing signed for the Gas Tank is ever reused, and cancelling
 * submits nothing.
 *
 * The own-wallet choice is offered only when the server refused before signing or
 * sending anything. If a sponsored transaction may already be on the network, the
 * error is raised unchanged instead, so the same value can never move twice.
 */
import { CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE } from "./gas-tank-error-messages";
import { isSponsorshipUnavailable, requestSponsorshipPolicy } from "./sponsored-relay-client";

export type CashOutPayer =
  | { kind: "workspace_gas_tank"; feePayerAddress: string; relayUrl: string }
  | { kind: "contributor_wallet" };

export type CashOutFeePayerKind = CashOutPayer["kind"];

export const CONTRIBUTOR_WALLET_PAYER: CashOutPayer = { kind: "contributor_wallet" };

export function cashOutSponsorshipUrl(workspaceId: string): string {
  return `/api/workspaces/${workspaceId}/contributors/me/cash-out/sponsorship`;
}

export function confidentialAccountCloseSponsorshipUrl(workspaceId: string): string {
  return `/api/workspaces/${workspaceId}/contributors/me/confidential-account/close/sponsorship`;
}

/**
 * Asks the server whether the Gas Tank can pay for this cash-out. Resolves with the
 * sponsored fee payer, or `null` when sponsorship is not available (including when
 * the wallet cannot partially sign) and the contributor should be offered their own
 * wallet. Any other failure is thrown, because it is not a sponsorship question.
 */
export async function resolveSponsoredCashOutPayer(input: {
  workspaceId: string;
  mintAddress: string;
  walletCanPartiallySign: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CashOutPayer | null> {
  if (!input.walletCanPartiallySign) return null;
  const relayUrl = cashOutSponsorshipUrl(input.workspaceId);
  try {
    const policy = await requestSponsorshipPolicy(relayUrl, input.mintAddress, input.fetchImpl);
    return { kind: "workspace_gas_tank", feePayerAddress: policy.feePayerAddress, relayUrl };
  } catch (error) {
    if (isSponsorshipUnavailable(error)) return null;
    throw error;
  }
}

export type CashOutChoiceOutcome<T> =
  | { status: "completed"; payer: CashOutPayer; result: T }
  | { status: "cancelled" };

/**
 * Runs a cash-out sponsor-first. `attempt` must build, sign and submit everything
 * from scratch for the payer it is given, and resolve `null` if the contributor
 * cancels inside it.
 */
export async function runCashOutWithFeePayerChoice<T>(input: {
  resolvePayer: () => Promise<CashOutPayer | null>;
  confirmOwnWallet: (message: string) => boolean | Promise<boolean>;
  attempt: (payer: CashOutPayer) => Promise<T | null>;
}): Promise<CashOutChoiceOutcome<T>> {
  const sponsored = await input.resolvePayer();
  if (sponsored) {
    try {
      const result = await input.attempt(sponsored);
      return result === null
        ? { status: "cancelled" }
        : { status: "completed", payer: sponsored, result };
    } catch (error) {
      // Only a refusal made before anything was signed or sent may change the payer.
      if (!isSponsorshipUnavailable(error)) throw error;
    }
  }
  if (!(await input.confirmOwnWallet(CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE))) {
    return { status: "cancelled" };
  }
  const result = await input.attempt(CONTRIBUTOR_WALLET_PAYER);
  return result === null
    ? { status: "cancelled" }
    : { status: "completed", payer: CONTRIBUTOR_WALLET_PAYER, result };
}

/** How the contributor is told who paid the network fee of a finished cash-out. */
export function describeCashOutFeePayer(payer: CashOutPayer): string {
  return payer.kind === "workspace_gas_tank"
    ? "The network fee was sponsored by your workspace."
    : "The network fee was paid by your connected wallet.";
}

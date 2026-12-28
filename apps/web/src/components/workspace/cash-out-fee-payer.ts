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
 *
 * "Pays" means all of it. The payer chosen for a cash-out step pays the network fee and,
 * when the unwrap has to create the contributor's Circle-USDC token account, the one-time
 * rent for that account too. The Gas Tank is never shown as the sponsor of a transaction
 * in which the contributor is charged part of the cost, and the contributor's wallet is
 * never the one charged for the rent while the Gas Tank is said to pay.
 */
import { CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE } from "./gas-tank-error-messages";
import { isSponsorshipUnavailable, requestSponsorshipPolicy } from "./sponsored-relay-client";

export type CashOutPayer =
  | { kind: "workspace_gas_tank"; feePayerAddress: string; relayUrl: string }
  | { kind: "contributor_wallet" };

export type CashOutFeePayerKind = CashOutPayer["kind"];

export const CONTRIBUTOR_WALLET_PAYER: CashOutPayer = { kind: "contributor_wallet" };

/** What the contributor's own wallet must hold beyond the account rent to pay the network fee. */
export const OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS = 50_000n;

/**
 * Who funds the contributor's Circle-USDC token account when an unwrap has to create it. It is
 * always the payer of the network fee: the Gas Tank in a sponsored cash-out, the contributor's own
 * wallet otherwise. Never one of each, so a transaction is never shown as sponsored while the
 * contributor is charged part of it, and never the contributor's wallet for the Gas Tank's step.
 */
export function planUnwrapAccountFunding(input: {
  payer: CashOutPayer;
  ownerAddress: string;
  /** Whether the account already exists on chain. An existing account is never created or funded. */
  destinationExists: boolean;
}): {
  createDestinationAccount: boolean;
  funderAddress: string;
  rentPayer: CashOutPayer["kind"] | null;
} {
  const createDestinationAccount = !input.destinationExists;
  return {
    createDestinationAccount,
    funderAddress: input.payer.kind === "workspace_gas_tank"
      ? input.payer.feePayerAddress
      : input.ownerAddress,
    rentPayer: createDestinationAccount ? input.payer.kind : null
  };
}

/**
 * Whether the contributor's own wallet holds enough SOL for an unwrap that creates their Circle-USDC
 * account: the account's rent plus the network fee. Checked before anything is signed, so the
 * contributor is told plainly instead of seeing a generic simulation failure.
 */
export function ownWalletCanAffordAccountCreation(input: {
  walletLamports: bigint;
  accountRentLamports: bigint;
}): boolean {
  return input.walletLamports >= input.accountRentLamports + OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS;
}

/**
 * Whether the contributor's own wallet holds enough SOL for the network fee of a step it pays
 * for. Checked before anything is signed, so the contributor is told plainly instead of seeing
 * their wallet report a failed simulation for a transaction it cannot pay for.
 */
export function ownWalletCanPayNetworkFee(input: { walletLamports: bigint }): boolean {
  return input.walletLamports >= OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS;
}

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
  /**
   * What the contributor is told before their own wallet pays. Defaults to the network-fee message;
   * a step that may also create an account says so (see `UNWRAP_OWN_WALLET_FALLBACK_MESSAGE`).
   */
  ownWalletMessage?: string;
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
  if (!(await input.confirmOwnWallet(input.ownWalletMessage ?? CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE))) {
    return { status: "cancelled" };
  }
  const result = await input.attempt(CONTRIBUTOR_WALLET_PAYER);
  return result === null
    ? { status: "cancelled" }
    : { status: "completed", payer: CONTRIBUTOR_WALLET_PAYER, result };
}

/** What an unwrap charges beyond the network fee: the one-time rent of a missing Circle-USDC token account. */
export type CashOutAccountRent = {
  createsDestinationAccount: boolean;
  destinationAccountRentPayer: CashOutPayer["kind"] | null;
};

const ACCOUNT_RENT_NOTE = "the one-time rent for your Circle USDC token account";

/** How the contributor is told who paid the network fee, and any account rent, of a finished cash-out. */
export function describeCashOutFeePayer(payer: CashOutPayer, rent?: CashOutAccountRent): string {
  const withRent = rent?.createsDestinationAccount === true;
  if (payer.kind === "workspace_gas_tank") {
    return withRent
      ? `The network fee and ${ACCOUNT_RENT_NOTE} were sponsored by your workspace.`
      : "The network fee was sponsored by your workspace.";
  }
  return withRent
    ? `The network fee and ${ACCOUNT_RENT_NOTE} were paid by your connected wallet.`
    : "The network fee was paid by your connected wallet.";
}

/**
 * Said right before the contributor's wallet signs an unwrap: exactly who pays what, so the choice
 * to continue is informed. The Gas Tank is named only when it pays all of it.
 */
export function describeUnwrapPaymentBeforeSigning(
  payer: CashOutPayer,
  rent: CashOutAccountRent
): string {
  const who = payer.kind === "workspace_gas_tank" ? "Your workspace sponsors" : "Your connected wallet pays";
  return rent.createsDestinationAccount
    ? `${who} the network fee and ${ACCOUNT_RENT_NOTE} (about 0.002 SOL).`
    : `${who} the network fee.`;
}

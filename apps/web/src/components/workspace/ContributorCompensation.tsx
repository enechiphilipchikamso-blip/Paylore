"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { findAuthenticatedWallet } from "./authenticated-wallet";
import { LocalDateTime } from "./LocalDateTime";
import { ensureClaimAndCashOutAccount } from "./claim-and-cash-out-setup";
import { describeClaimRunOutcome, type ClaimAndCashOutOutcome } from "./claim-and-cash-out-outcome";
import { ClaimAndCashOutStatus } from "./claim-and-cash-out-status";
import { runClaims, type ClaimHttpResult, type ClaimProgress, type ClaimTarget } from "./claim-runner";
import { BusyActionButton } from "./BusyActionButton";
import {
  describeAccountVerificationFailure,
  describeContributorSponsoredError,
  describeOffboardingCloseFailure,
  UNWRAP_OWN_WALLET_FALLBACK_MESSAGE
} from "./gas-tank-error-messages";
import { describeClientError } from "./client-error-message";
import {
  describeCashOutFeePayer,
  describeUnwrapPaymentBeforeSigning,
  resolveSponsoredCashOutPayer,
  runCashOutWithFeePayerChoice
} from "./cash-out-fee-payer";
import { describeSponsoredFlowError } from "./sponsored-relay-client";
import { assertConfidentialWithdrawalAvailable } from "./confidential-balance-policy";
import {
  canClaimNow,
  describeAmountIssue,
  describeContributorAllocation,
  isClaimableAllocation,
  shortReference,
  summarizeContributorAllocations
} from "./contributor-allocation-view";
import {
  buildJourney,
  describeClaimButton,
  describeDeparture,
  describeNextStep,
  formatUsdc,
  parseUsdc,
  type BalanceView
} from "./contributor-compensation-view";
import { solanaExplorerAddressUrl, solanaExplorerTransactionUrl } from "./solana-network";

import {
  applyConfidentialPendingBalance,
  closeConfidentialAccount,
  getConfidentialBalances,
  setupConfidentialAccount,
  unwrapWrappedUsdcToCircleUsdc,
  verifyWrappedUsdcUnwrapCompatibility,
  withdrawConfidentialBalance
} from "./confidential-account-transaction";

type AccountState = {
  ownerWalletAddress: string;
  tokenAccountAddress: string;
  status: string;
  setupTransactionSignature: string | null;
  closeTransactionSignature: string | null;
} | null;

type BalanceState = BalanceView | null;

/** One message per section of the page, shown inside that section and nowhere else. */
type SectionMessage = ClaimAndCashOutOutcome | null;

type ContributorBusyAction =
  | "setup"
  | "claim"
  | "refresh"
  | "apply"
  | "cashout"
  | "unwrap"
  | "leave"
  | "verify_setup"
  | "ledger";

type PayrollAllocation = {
  id: string;
  runId: string;
  runCreatedAt: string;
  amountBaseUnits: string;
  status: string;
  claimAddress: string | null;
  transactionSignature: string | null;
  claimedAt: string | null;
  recoveredAt: string | null;
  settlementSignature: string | null;
};

/** Longer than any host allows one request to run, so a hung request ends instead of spinning forever. */
const CLAIM_REQUEST_TIMEOUT_MS = 90_000;

/** A shortened, copy-friendly reference that opens in the Solana Explorer; the full value stays in the title and URL. */
function ExplorerLink({ kind, value }: { kind: "tx" | "address"; value: string }) {
  return (
    <a
      className="contributor-compensation__reference"
      href={kind === "tx" ? solanaExplorerTransactionUrl(value) : solanaExplorerAddressUrl(value)}
      target="_blank"
      rel="noopener noreferrer"
      title={value}
    >
      <code>{shortReference(value)}</code>
    </a>
  );
}

export function ContributorCompensation({
  workspaceId,
  walletAddress,
  mint,
  circleMint,
  tokenWrapProgramId,
  tokenWrapUnwrapEnabled,
  account,
  allocations,
  hasOpenAllocations,
  offboardingRequested
}: {
  workspaceId: string;
  walletAddress: string;
  mint: string | null;
  circleMint: string | null;
  tokenWrapProgramId: string;
  tokenWrapUnwrapEnabled: boolean;
  account: AccountState;
  allocations: PayrollAllocation[];
  hasOpenAllocations: boolean;
  offboardingRequested: boolean;
}) {
  const router = useRouter();
  const [currentAccount, setCurrentAccount] = useState(account);
  const [balance, setBalance] = useState<BalanceState>(null);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [unwrapAmount, setUnwrapAmount] = useState("");
  const [closeSignature, setCloseSignature] = useState<string | null>(null);
  const [setupSignature, setSetupSignature] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<ContributorBusyAction | null>(null);
  const [balanceMessage, setBalanceMessage] = useState<SectionMessage>(null);
  const [claimMessage, setClaimMessage] = useState<SectionMessage>(null);
  const [applyMessage, setApplyMessage] = useState<SectionMessage>(null);
  const [withdrawMessage, setWithdrawMessage] = useState<SectionMessage>(null);
  const [unwrapMessage, setUnwrapMessage] = useState<SectionMessage>(null);
  const [departureMessage, setDepartureMessage] = useState<SectionMessage>(null);
  const [claimProgress, setClaimProgress] = useState<ClaimProgress | null>(null);
  const [claimStopping, setClaimStopping] = useState(false);
  const [cashOutLedgerRetry, setCashOutLedgerRetry] = useState<{
    kind: "confidential_withdrawal" | "circle_usdc_unwrap";
    signature: string;
    amountBaseUnits: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const stopClaimRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const accountReady = currentAccount?.status === "ready";

  // Only allocations the server can actually settle are offered to the claim. One that payroll has
  // not finished committing on Solana is explained, never attempted and never counted as claimable.
  const claimTargets: ClaimTarget[] = allocations
    .filter(canClaimNow)
    .map((allocation) => ({ id: allocation.id, runId: allocation.runId }));
  const notCommitted = allocations.filter(
    (allocation) => isClaimableAllocation(allocation.status) && !canClaimNow(allocation)
  ).length;
  const summary = summarizeContributorAllocations(
    allocations.filter((allocation) => !(isClaimableAllocation(allocation.status) && !canClaimNow(allocation)))
  );
  const claimingId = claimProgress ? claimTargets[claimProgress.allocationIndex]?.id ?? null : null;
  const journey = buildJourney({
    claimableBaseUnits: summary.claimableBaseUnits,
    claimableCount: summary.claimableCount,
    balance
  });
  const unwrapAvailable = tokenWrapUnwrapEnabled && Boolean(circleMint);
  const nextStep = describeNextStep({
    claimableCount: summary.claimableCount,
    claimableBaseUnits: summary.claimableBaseUnits,
    accountReady,
    balance,
    unwrapAvailable
  });
  const departure = describeDeparture({ hasOpenAllocations, accountReady, balance });
  const withdrawIssue = balance
    ? describeAmountIssue({
        rawAmount: withdrawAmount,
        maxBaseUnits: balance.availableBalance,
        maxLabel: `available balance (${formatUsdc(balance.availableBalance)} wrapped USDC)`
      })
    : null;
  const unwrapIssue = balance
    ? describeAmountIssue({
        rawAmount: unwrapAmount,
        maxBaseUnits: balance.publicBalance,
        maxLabel: `public wrapped-USDC balance (${formatUsdc(balance.publicBalance)} wrapped USDC)`
      })
    : null;
  const withdrawHint = !balance
    ? "Check your balances to see what you can withdraw."
    : balance.availableBalance === 0n && balance.pendingBalance > 0n
      ? "Your claimed money is still pending. Apply it in Step 2 to make it available."
      : balance.availableBalance === 0n
        ? "Nothing is available to withdraw yet."
        : `Available to withdraw: ${formatUsdc(balance.availableBalance)} wrapped USDC.`;
  const applyHint = !accountReady
    ? "Your confidential account is created when you claim for the first time."
    : !balance
      ? "Select Check balances first, so Paylore knows what is pending."
      : balance.pendingBalance === 0n
        ? "Nothing is pending right now."
        : `Pending: ${formatUsdc(balance.pendingBalance)} wrapped USDC.`;
  const idle = !busy;

  async function refreshConfidentialBalance(accountForRefresh: AccountState = currentAccount) {
    if (!mint || !accountForRefresh) {
      throw new Error("Set up a confidential account before checking its balance.");
    }
    const wallet = await findAuthenticatedWallet(walletAddress);
    const result = await getConfidentialBalances(
      wallet,
      mint,
      accountForRefresh.tokenAccountAddress
    );
    setBalance({
      availableBalance: result.availableBalance,
      pendingBalance: result.pendingBalance,
      publicBalance: result.publicBalance
    });
  }

  async function verifySetup(signature: string) {
    const response = await fetch(
      `/api/workspaces/${workspaceId}/contributors/me/confidential-account`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signature })
      }
    );
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.account) {
      throw new Error(describeAccountVerificationFailure(result?.error, response.status));
    }
    setCurrentAccount(result.account);
    setSetupSignature(null);
    return result.account as NonNullable<AccountState>;
  }

  /**
   * Creates the confidential account as the first part of a claim. It runs inside the claim, so its
   * progress and any problem are reported in the Claim section, and it asks the wallet for nothing
   * beyond the key message and the account transaction the setup itself needs.
   */
  async function setUpAccount(): Promise<boolean> {
    if (!mint) {
      setClaimMessage({
        state: "error",
        text: "Account setup is unavailable until the approved wrapped-USDC mint is configured. Nothing was submitted."
      });
      return false;
    }
    if (
      !window.confirm(
        "Your confidential account does not exist yet, so claiming starts by creating it. Your wallet signs a message that creates your confidential keys, then authorizes the account. Paylore never receives or stores those keys. The workspace Gas Tank pays for the account. Use the same wallet for every later balance action."
      )
    ) {
      setClaimMessage({
        state: "partial",
        text: "Account setup was canceled. Nothing was submitted and no payroll was claimed."
      });
      return false;
    }
    setBusyAction("setup");
    setClaimMessage({
      state: "partial",
      text: "Creating your confidential account. Approve the key message and the account transaction in your wallet."
    });
    let submittedSignature: string | null = null;
    try {
      const wallet = await findAuthenticatedWallet(walletAddress);
      setClaimMessage({
        state: "partial",
        text: "Checking that the workspace Gas Tank can pay for the setup. Your wallet stays the owner of the account."
      });
      const sponsorshipResponse = await fetch(
        `/api/workspaces/${workspaceId}/contributors/me/confidential-account/sponsorship`,
        { credentials: "same-origin", cache: "no-store" }
      );
      const sponsorshipResult = await sponsorshipResponse.json().catch(() => null);
      if (!sponsorshipResponse.ok ||
          typeof sponsorshipResult?.feePayerAddress !== "string" ||
          sponsorshipResult.mintAddress !== mint) {
        throw new Error(
          sponsorshipResponse.ok
            ? "Company-sponsored account setup returned an unexpected policy. Paylore did not fall back to charging your wallet."
            : describeContributorSponsoredError(sponsorshipResult?.error, sponsorshipResponse.status)
        );
      }
      const setup = await setupConfidentialAccount(wallet, mint, {
        feePayerAddress: sponsorshipResult.feePayerAddress,
        relayUrl: `/api/workspaces/${workspaceId}/contributors/me/confidential-account/sponsorship`
      });
      submittedSignature = setup.signature;
      setSetupSignature(setup.signature);
      setClaimMessage({
        state: "partial",
        text: "Your account transaction is final on Solana. Paylore is verifying it before it records the setup.",
        signature: setup.signature
      });
      await verifySetup(setup.signature);
      setClaimMessage({ state: "partial", text: "Your confidential account is ready. Starting the claim." });
      return true;
    } catch (error) {
      setClaimMessage(
        submittedSignature
          ? {
              state: "partial",
              text: `Your account was created on Solana, but Paylore could not verify it yet. ${describeClientError(error, "Verification", "no reason was returned.")} Nothing is lost and no payroll was claimed. Select Verify setup to try again.`,
              signature: submittedSignature
            }
          : {
              state: "error",
              text: `${describeClientError(error, "Account setup", "the wallet or the network gave no reason.")} No payroll was claimed.`
            }
      );
      return false;
    } finally {
      setBusyAction("claim");
    }
  }

  async function postClaim(target: ClaimTarget): Promise<ClaimHttpResult> {
    const response = await fetch(
      `/api/workspaces/${workspaceId}/payroll/runs/${target.runId}/allocations/${target.id}/claim`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(CLAIM_REQUEST_TIMEOUT_MS)
      }
    );
    return { httpStatus: response.status, body: await response.json().catch(() => null) };
  }

  async function runClaim() {
    if (busy) return;
    if (!mint) {
      setClaimMessage({
        state: "error",
        text: "Claiming is unavailable until the approved wrapped-USDC mint is configured. Nothing was submitted."
      });
      return;
    }
    setBusy(true);
    setBusyAction("claim");
    stopClaimRef.current = false;
    setClaimStopping(false);
    setClaimProgress(null);
    setClaimMessage({ state: "partial", text: "Preparing your claim…" });
    try {
      const setupOutcome = await ensureClaimAndCashOutAccount({
        accountReady,
        setupAccount: setUpAccount
      });
      if (setupOutcome === "account_setup_incomplete") return;
      if (setupOutcome === "account_setup_completed") {
        const accountResponse = await fetch(
          `/api/workspaces/${workspaceId}/contributors/me/confidential-account`,
          { credentials: "same-origin", cache: "no-store" }
        );
        const accountResult = await accountResponse.json().catch(() => null);
        if (!accountResponse.ok || accountResult?.account?.status !== "ready") {
          setClaimMessage({
            state: "error",
            text: "Paylore could not confirm that your confidential account is ready, so no payroll was claimed and nothing was paid. Select Claim payroll to try again."
          });
          return;
        }
        setCurrentAccount(accountResult.account as NonNullable<AccountState>);
      }
      if (claimTargets.length === 0) {
        setClaimMessage(describeClaimRunOutcome({ endings: [], stopped: false }, formatUsdc, { notCommitted }));
        return;
      }
      setClaimMessage(null);
      const result = await runClaims(claimTargets, {
        postClaim,
        sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
        now: Date.now,
        shouldStop: () => stopClaimRef.current || !mountedRef.current,
        onProgress: (progress) => {
          if (mountedRef.current) setClaimProgress(progress);
        }
      });
      if (!mountedRef.current) return;
      setClaimProgress(null);
      setClaimMessage(describeClaimRunOutcome(result, formatUsdc, { notCommitted }));
      // What was just claimed changes the balances, so the last reading no longer holds.
      if (result.endings.some((ending) => ending.kind === "settled")) setBalance(null);
      router.refresh();
    } catch (error) {
      setClaimProgress(null);
      setClaimMessage({
        state: "error",
        text: `${describeClientError(error, "Claiming payroll", "no reason was returned.")} Nothing was lost and nothing is paid twice. You can try again, and the claim continues from where it stopped.`
      });
      router.refresh();
    } finally {
      setClaimProgress(null);
      setClaimStopping(false);
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function retrySetupVerification() {
    if (busy || !setupSignature) return;
    setBusy(true);
    setBusyAction("verify_setup");
    setClaimMessage({
      state: "partial",
      text: "Verifying your account transaction…",
      signature: setupSignature
    });
    try {
      await verifySetup(setupSignature);
      setClaimMessage({
        state: "success",
        text: "Your confidential account is ready. Select Claim payroll to continue."
      });
    } catch (error) {
      setClaimMessage({
        state: "partial",
        text: `${describeClientError(
          error,
          "Verification",
          "the setup transaction is not verified yet."
        )} Nothing is lost. Keep this page and select Verify setup again in a moment.`,
        signature: setupSignature
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function checkBalances() {
    if (busy || !mint || !currentAccount) return;
    setBusy(true);
    setBusyAction("refresh");
    setBalanceMessage({
      state: "partial",
      text: "Approve the message in your wallet. It unlocks your confidential balances. No transaction is sent and no fee is charged."
    });
    try {
      await refreshConfidentialBalance();
      setBalanceMessage({ state: "success", text: "Your balances are up to date." });
    } catch (error) {
      setBalanceMessage({
        state: "error",
        text: describeClientError(
          error,
          "Checking balances",
          "the wallet or the network gave no reason. Try again."
        )
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function applyPendingBalance() {
    if (busy || !mint || !currentAccount) return;
    if (!balance || balance.pendingBalance <= 0n) {
      setApplyMessage({
        state: "partial",
        text: !balance
          ? "Select Check balances first, so Paylore knows what is pending."
          : "Nothing is pending, so there is nothing to apply."
      });
      return;
    }
    setBusy(true);
    setBusyAction("apply");
    setApplyMessage({ state: "partial", text: "Checking who can pay the network fee…" });
    try {
      const wallet = await findAuthenticatedWallet(walletAddress);
      // The Gas Tank pays first. Only if it cannot is the contributor offered their own wallet,
      // and choosing it rebuilds the transaction from scratch.
      const outcome = await runCashOutWithFeePayerChoice({
        resolvePayer: () => resolveSponsoredCashOutPayer({
          workspaceId,
          mintAddress: mint,
          walletCanPartiallySign: Boolean(wallet.signTransaction)
        }),
        confirmOwnWallet: (text) => window.confirm(text),
        attempt: (payer) => {
          setApplyMessage({
            state: "partial",
            text: payer.kind === "workspace_gas_tank"
              ? "Approve in your wallet. The workspace Gas Tank pays the network fee."
              : "Approve in your wallet. Your own wallet pays the network fee."
          });
          return applyConfidentialPendingBalance(wallet, mint, currentAccount.tokenAccountAddress, payer);
        }
      });
      if (outcome.status === "cancelled") {
        setApplyMessage({
          state: "partial",
          text: "Canceled. Nothing was changed and your wallet was not charged."
        });
        return;
      }
      const signature = outcome.result.signatures.at(-1);
      if (!signature) {
        throw new Error("The balance update did not return a transaction reference.");
      }
      if (outcome.result.balances) {
        setBalance(outcome.result.balances);
        setApplyMessage({
          state: "success",
          text: `Done. ${formatUsdc(outcome.result.balances.availableBalance)} wrapped USDC is now available to cash out. ${describeCashOutFeePayer(outcome.payer)}`,
          signature
        });
      } else {
        setBalance(null);
        setApplyMessage({
          state: "partial",
          text: `Your pending balance was applied. The new balances could not be read just now, so select Check balances to see them. ${describeCashOutFeePayer(outcome.payer)}`,
          signature
        });
      }
    } catch (error) {
      setApplyMessage({
        state: "error",
        text: describeSponsoredFlowError(
          error,
          "Applying the pending balance",
          "the wallet or the network gave no reason. Select Check balances to see whether anything changed, then try again."
        )
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function recordCashOutLedger(
    kind: "confidential_withdrawal" | "circle_usdc_unwrap",
    signature: string,
    amountBaseUnits: string
  ): Promise<boolean> {
    const setMessage = kind === "confidential_withdrawal" ? setWithdrawMessage : setUnwrapMessage;
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/ledger/cash-out`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, signature, amountBaseUnits })
      });
      const result = await response.json().catch(() => null) as {
        status?: string;
        error?: string;
      } | null;
      if (!response.ok || (result?.status !== "finalized" && result?.status !== "duplicate")) {
        throw new Error(result?.error
          ? `Cash-out ledger reconciliation was rejected (reference: ${result.error}).`
          : `Cash-out ledger reconciliation was not finalized (HTTP ${response.status}).`);
      }
      setCashOutLedgerRetry(null);
      return true;
    } catch (error) {
      setCashOutLedgerRetry({ kind, signature, amountBaseUnits });
      setMessage({
        state: "partial",
        text: `The money moved on Solana, but your workspace ledger has not recorded it yet. Do not send it again. ${describeClientError(error, "Ledger update", "the response was interrupted.")} Select Retry ledger update below. It records this transaction and sends nothing new.`,
        signature
      });
      return false;
    }
  }

  async function retryCashOutLedger() {
    if (!cashOutLedgerRetry || busy) return;
    const pending = cashOutLedgerRetry;
    const setMessage = pending.kind === "confidential_withdrawal" ? setWithdrawMessage : setUnwrapMessage;
    setBusy(true);
    setBusyAction("ledger");
    try {
      const reconciled = await recordCashOutLedger(
        pending.kind, pending.signature, pending.amountBaseUnits
      );
      if (reconciled) {
        setMessage({
          state: "success",
          text: "The earlier transaction is now recorded in your workspace ledger. No new transaction was sent.",
          signature: pending.signature
        });
      }
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function withdrawToPublic() {
    if (busy) return;
    if (cashOutLedgerRetry) {
      setWithdrawMessage({
        state: "partial",
        text: "Record the earlier cash-out in your ledger first, with Retry ledger update below. Then you can send another."
      });
      return;
    }
    if (!mint || !currentAccount) return;
    setBusy(true);
    setBusyAction("cashout");
    setWithdrawMessage({ state: "partial", text: "Preparing the withdrawal…" });
    try {
      const wallet = await findAuthenticatedWallet(walletAddress);
      const amount = parseUsdc(withdrawAmount);
      if (!balance) {
        throw new Error("Check your balances before withdrawing.");
      }
      assertConfidentialWithdrawalAvailable({
        amountBaseUnits: amount,
        availableBalance: balance.availableBalance,
        pendingBalance: balance.pendingBalance
      });
      if (
        !window.confirm(
          `Withdraw ${formatUsdc(amount)} wrapped USDC to your public wrapped-USDC token account? This does not convert it to Circle USDC. The withdrawal amount and transaction are public on Solana.`
        )
      ) {
        setWithdrawMessage({ state: "partial", text: "Withdrawal canceled. No transaction was submitted." });
        return;
      }
      // The Gas Tank pays first. Only if it cannot is the contributor offered their own
      // wallet, and choosing it rebuilds the withdrawal from scratch.
      const outcome = await runCashOutWithFeePayerChoice({
        resolvePayer: () => resolveSponsoredCashOutPayer({
          workspaceId,
          mintAddress: mint,
          walletCanPartiallySign: Boolean(wallet.signTransaction)
        }),
        confirmOwnWallet: (text) => window.confirm(text),
        attempt: (payer) => withdrawConfidentialBalance(
          wallet,
          mint,
          currentAccount.tokenAccountAddress,
          amount,
          6,
          payer
        )
      });
      if (outcome.status === "cancelled") {
        setWithdrawMessage({
          state: "partial",
          text: "Withdrawal canceled. Your balance was not changed and your wallet was not charged."
        });
        return;
      }
      const transactionSignature = outcome.result.at(-1);
      if (!transactionSignature) throw new Error("The withdrawal did not return a transaction reference.");
      const ledgerRecorded = await recordCashOutLedger(
        "confidential_withdrawal", transactionSignature, amount.toString()
      );
      try { await refreshConfidentialBalance(); } catch { /* Finalized public balances may take time to appear on the owner RPC. */ }
      if (!ledgerRecorded) return;
      setWithdrawMessage({
        state: "success",
        text: `Withdrawal finished and recorded in your workspace ledger. The money is now public wrapped USDC in your wallet's token account, not Circle USDC. ${describeCashOutFeePayer(outcome.payer)} The transaction is public on Solana.`,
        signature: transactionSignature
      });
    } catch (error) {
      setWithdrawMessage({
        state: "error",
        text: describeClientError(
          error,
          "Withdrawal",
          "the wallet or the network gave no reason. Check your balances before trying again."
        )
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function unwrapToCircleUsdc() {
    if (busy) return;
    if (cashOutLedgerRetry) {
      setUnwrapMessage({
        state: "partial",
        text: "Record the earlier cash-out in your ledger first, with Retry ledger update below. Then you can send another."
      });
      return;
    }
    if (!mint || !currentAccount) return;
    setBusy(true);
    setBusyAction("unwrap");
    setUnwrapMessage({ state: "partial", text: "Preparing the Circle USDC unwrap…" });
    try {
      const wallet = await findAuthenticatedWallet(walletAddress);
      if (!tokenWrapUnwrapEnabled) {
        throw new Error(
          "Circle USDC conversion is disabled by configuration. No unwrap transaction was submitted."
        );
      }
      if (!circleMint) {
        throw new Error(
          "Circle USDC is not configured. No unwrap transaction was submitted."
        );
      }
      const amount = parseUsdc(unwrapAmount);
      if (!balance || amount > balance.publicBalance) {
        throw new Error(
          "The requested amount is greater than the public wrapped-USDC balance."
        );
      }
      if (
        !window.confirm(
          `Unwrap ${formatUsdc(amount)} wrapped USDC into public Circle USDC in your wallet's token account? The wrapped tokens will be burned and the equivalent escrowed Circle USDC released. This operation and its amount are public on Solana.`
        )
      ) {
        setUnwrapMessage({ state: "partial", text: "Unwrap canceled. No transaction was submitted." });
        return;
      }
      // The Gas Tank pays first. Each payer gets its own compatibility simulation and a
      // freshly built transaction, so nothing signed for one is ever reused for the other.
      const outcome = await runCashOutWithFeePayerChoice({
        resolvePayer: () => resolveSponsoredCashOutPayer({
          workspaceId,
          mintAddress: mint,
          walletCanPartiallySign: Boolean(wallet.signTransaction)
        }),
        confirmOwnWallet: (text) => window.confirm(text),
        // The own wallet pays the network fee and, if it is missing, the Circle-USDC account's rent.
        ownWalletMessage: UNWRAP_OWN_WALLET_FALLBACK_MESSAGE,
        attempt: async (payer) => {
          const rent = await verifyWrappedUsdcUnwrapCompatibility(wallet, mint, circleMint, tokenWrapProgramId, amount, payer);
          // Said before anything is signed, so cancelling here submits nothing and charges nothing.
          if (!window.confirm(`Read-only compatibility checks and simulation succeeded for the exact unwrap plan. ${describeUnwrapPaymentBeforeSigning(payer, rent)} Unwrap ${formatUsdc(amount)} public wrapped USDC to Circle USDC? The amount and transaction are public on Solana.`)) {
            return null;
          }
          return unwrapWrappedUsdcToCircleUsdc(
            wallet, mint, circleMint, tokenWrapProgramId, amount, payer
          );
        }
      });
      if (outcome.status === "cancelled") {
        setUnwrapMessage({ state: "partial", text: "Unwrap canceled. No transaction was submitted." });
        return;
      }
      const result = outcome.result;
      const ledgerRecorded = await recordCashOutLedger(
        "circle_usdc_unwrap", result.signature, amount.toString()
      );
      try { await refreshConfidentialBalance(); } catch { /* Finalized public balances may take time to appear on the owner RPC. */ }
      if (!ledgerRecorded) return;
      setUnwrapMessage({
        state: "success",
        text: `Unwrap finished. Circle USDC was released to ${result.recipientTokenAccount} and recorded in your workspace ledger. ${describeCashOutFeePayer(outcome.payer, result)} The transaction is public on Solana.`,
        signature: result.signature
      });
    } catch (error) {
      setUnwrapMessage({
        state: "error",
        text: describeClientError(
          error,
          "Unwrap",
          "the wallet or the network gave no reason. Check your balances before trying again."
        )
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function leaveWorkspace() {
    if (busy) return;
    if (
      !window.confirm(
        "Leaving removes your membership in this workspace. It does not transfer ownership of your confidential account to the organization. Confirm only after reviewing any outstanding compensation or pending transaction."
      )
    ) {
      setDepartureMessage({ state: "partial", text: "Leaving was canceled. Your membership and confidential account are unchanged." });
      return;
    }
    setBusy(true);
    setBusyAction("leave");
    setDepartureMessage({
      state: "partial",
      text: accountReady
        ? "Review the account closure and approve it in your wallet. Any rent held by the account is returned to your wallet."
        : "Leaving the workspace…"
    });
    try {
      const preflightResponse = await fetch(
        `/api/workspaces/${workspaceId}/contributors/me/offboarding`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "preflight" })
        }
      );
      const preflight = await preflightResponse.json();
      if (!preflightResponse.ok) {
        throw new Error(
          preflight.error === "outstanding_compensation_obligation"
            ? "Workspace access cannot be removed while qualifying compensation obligations remain. No account-close transaction was sent."
            : describeOffboardingCloseFailure(preflight.error)
              ? `${describeOffboardingCloseFailure(preflight.error)} No account-close transaction was sent.`
              : "Paylore could not confirm that workspace departure is safe. No account-close transaction was sent."
        );
      }
      let transactionSignature = closeSignature;
      const wallet = await findAuthenticatedWallet(walletAddress);
      // The server checks the network first. An account that is already closed there (for example
      // closed from the contributor's own wallet earlier) needs no second close: leaving proceeds
      // against the verified record, and a sponsored close is only built for an account that is
      // still open.
      if (
        currentAccount?.status === "ready" &&
        !transactionSignature &&
        preflight.requiresConfidentialAccountClose !== false
      ) {
        if (!mint) throw new Error("The configured confidential mint is unavailable.");
        // The workspace Gas Tank pays for this closure or it does not happen: there is no
        // own-wallet path here. Any rent the closed account returns goes to this wallet.
        const signatures = await closeConfidentialAccount(
          wallet,
          mint,
          currentAccount.tokenAccountAddress,
          {
            ownerWalletAddress: currentAccount.ownerWalletAddress,
            accountStatus: currentAccount.status,
            hasOpenAllocations
          },
          workspaceId
        );
        transactionSignature = signatures.at(-1) ?? null;
        setCloseSignature(transactionSignature);
      }
      const response = await fetch(
        `/api/workspaces/${workspaceId}/contributors/me/offboarding`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            acknowledgement: "Acknowledge & Leave Workspace",
            closeTransactionSignature: transactionSignature
          })
        }
      );
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          result.error === "outstanding_compensation_obligation"
            ? "Workspace access cannot be removed while qualifying compensation obligations remain. Contact the workspace administrator."
            : describeOffboardingCloseFailure(result.error) ??
              "The close transaction is not yet reconciled. Keep its transaction reference and retry the leave confirmation."
        );
      }
      if (wallet.disconnect) {
        try {
          await wallet.disconnect();
        } catch {
          // The post-leave view tells the contributor how to disconnect manually.
        }
      }
      const accountClosed = result.manualAccountClose === true;
      setDepartureMessage({
        state: "success",
        text: accountClosed
          ? "You have left the workspace and closed your confidential account. Your wallet authorized the closure, and any eligible rent was returned to it."
          : "You have left the workspace. Your confidential account remains under your control and was not closed by Paylore."
      });
      router.replace(`/workspace/${workspaceId}/contributors/left`);
    } catch (error) {
      setDepartureMessage({
        state: "error",
        text: describeSponsoredFlowError(
          error,
          "Leaving the workspace",
          "no reason was returned. Nothing was changed. Try again."
        )
      });
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  return (
    <div className="contributor-compensation">
      {!mint ? (
        <p className="notice" role="status">
          Confidential account setup is unavailable because the wrapped-USDC mint is not configured. No account setup or claim transaction can be submitted.
        </p>
      ) : null}

      <section className="surface-card contributor-compensation__overview" aria-labelledby="compensation-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">Overview</p>
            <h2 id="compensation-heading">Where your money is</h2>
            <p>
              Your pay moves through four places, in this order. Amounts are in wrapped USDC,
              the token your workspace pays in. They belong to your signed-in wallet.
            </p>
          </div>
          <span className="subscription-status">
            {accountReady ? "Account ready" : "Account not set up yet"}
          </span>
        </header>

        <ol className="contributor-compensation__journey" data-testid="money-journey">
          {journey.map((step, index) => (
            <li key={step.id} data-step={step.id}>
              <span className="contributor-compensation__journey-number" aria-hidden="true">{index + 1}</span>
              <div>
                <h3>{step.title}</h3>
                <p className="contributor-compensation__journey-amount">{step.amount}</p>
                <small>{step.hint}</small>
              </div>
            </li>
          ))}
        </ol>

        {nextStep ? (
          <p className="notice" role="status" data-testid="next-step" data-step={nextStep.id}>
            {nextStep.text}
          </p>
        ) : null}

        {offboardingRequested ? (
          <p className="notice" role="status">
            Your workspace administrator asked you to review leaving this
            workspace. Resolve outstanding compensation and pending transactions
            before confirming departure.
          </p>
        ) : null}

        <dl className="billing-period contributor-compensation__metrics" data-testid="account-details">
          <div>
            <dt>Confidential account</dt>
            <dd data-testid="account-status">{accountReady ? "Ready" : "Not set up yet"}</dd>
          </div>
          <div>
            <dt>Account address</dt>
            <dd>
              {currentAccount?.tokenAccountAddress
                ? <ExplorerLink kind="address" value={currentAccount.tokenAccountAddress} />
                : "None yet"}
            </dd>
          </div>
          <div>
            <dt>Created by</dt>
            <dd>
              {currentAccount?.setupTransactionSignature
                ? <>Setup transaction <ExplorerLink kind="tx" value={currentAccount.setupTransactionSignature} /></>
                : accountReady
                  ? "Setup recorded"
                  : "Created automatically when you first claim"}
            </dd>
          </div>
        </dl>

        {accountReady ? (
          <div className="contributor-compensation__action-row">
            <BusyActionButton
              busy={busyAction === "refresh"}
              className="button button--secondary"
              disabled={busy}
              onClick={() => void checkBalances()}
              type="button"
            >
              {busyAction === "refresh" ? "Checking balances…" : "Check balances"}
            </BusyActionButton>
            <p className="contributor-compensation__hint">
              Your balances are private. Your wallet signs one message to unlock them. No transaction is sent and no fee is charged.
            </p>
          </div>
        ) : (
          <p className="notice">
            Your confidential account is created automatically the first time you claim payroll, and the workspace Gas Tank pays for it. Your wallet creates the keys locally and authorizes the account. Paylore never receives the keys and never owns the account. Recording payroll alone does not create it.
          </p>
        )}
        <ClaimAndCashOutStatus
          message={balanceMessage}
          testId="balances-status"
          onDismiss={idle ? () => setBalanceMessage(null) : undefined}
        />
      </section>

      <section className="surface-card contributor-compensation__step" aria-labelledby="claim-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">Step 1</p>
            <h2 id="claim-heading">Claim your payroll</h2>
            <p>
              Claiming moves pay that payroll recorded for you into your confidential account, where it
              waits as a pending balance. It does not send anything to your public wallet balance.
            </p>
          </div>
        </header>
        {claimTargets.length > 0 ? (
          <>
            <p className="contributor-compensation__fee-note">
              The workspace Gas Tank pays every network fee for setup and claiming. Your wallet is never charged.
              {accountReady ? "" : " The first claim also creates your confidential account."}
            </p>
            <div className="contributor-compensation__action-row">
              <BusyActionButton
                className="button"
                busy={busyAction === "claim" || busyAction === "setup"}
                disabled={busy || !mint}
                onClick={() => void runClaim()}
                type="button"
              >
                {busyAction === "setup"
                  ? "Setting up your account…"
                  : busyAction === "claim"
                    ? "Claiming payroll…"
                    : describeClaimButton(allocations)}
              </BusyActionButton>
            </div>
          </>
        ) : (
          <p className="contributor-compensation__hint" data-testid="nothing-to-claim">
            {allocations.length === 0
              ? "No payroll has been recorded for your wallet yet. When it is, it appears here and you can claim it."
              : notCommitted > 0
                ? "Nothing can be claimed right now."
                : "Nothing is waiting to be claimed."}
          </p>
        )}
        {notCommitted > 0 ? (
          <p className="notice" role="status" data-testid="not-committed-notice">
            {notCommitted} payroll allocation{notCommitted === 1 ? " cannot" : "s cannot"} be claimed yet because payroll has not finished committing {notCommitted === 1 ? "it" : "them"} on Solana. Ask a workspace administrator to finish the payroll run.
          </p>
        ) : null}
        {claimProgress ? (
          <div className="contributor-compensation__progress" role="status" aria-live="polite" data-testid="claim-progress">
            <p>
              <strong>
                Claiming payroll {claimProgress.allocationIndex + 1} of {claimProgress.allocationCount}
              </strong>
            </p>
            <p>{claimProgress.note ?? "Starting the claim."}</p>
            <p className="contributor-compensation__hint">
              Keep this page open. Several steps on Solana have to finish one after another, and Paylore continues each one
              for you. Nothing is lost and nothing is paid twice.
            </p>
            <BusyActionButton
              busy={false}
              className="button button--secondary"
              disabled={claimStopping}
              onClick={() => {
                stopClaimRef.current = true;
                setClaimStopping(true);
              }}
              type="button"
            >
              {claimStopping ? "Stopping…" : "Stop waiting"}
            </BusyActionButton>
          </div>
        ) : null}
        {setupSignature ? (
          <div className="state-callout" data-state="partial" role="status" data-testid="setup-verification-pending">
            <span className="state-callout__signal" aria-hidden="true" />
            <div className="state-callout__body">
              <p>
                Your account was created on Solana, but Paylore has not finished verifying it. Nothing is lost.
                Transaction: <ExplorerLink kind="tx" value={setupSignature} />
              </p>
              <div>
                <BusyActionButton
                  busy={busyAction === "verify_setup"}
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => void retrySetupVerification()}
                  type="button"
                >
                  {busyAction === "verify_setup" ? "Verifying setup…" : "Verify setup"}
                </BusyActionButton>
              </div>
            </div>
          </div>
        ) : null}
        <ClaimAndCashOutStatus
          message={claimMessage}
          onDismiss={idle ? () => setClaimMessage(null) : undefined}
        />
      </section>

      <section className="surface-card contributor-compensation__step" aria-labelledby="apply-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">Step 2</p>
            <h2 id="apply-heading">Make your balance available</h2>
            <p>
              A claim lands in your account as a pending balance. Applying it makes it available to
              withdraw. Nothing becomes public in this step.
            </p>
          </div>
        </header>
        <p className="contributor-compensation__fee-note">
          The workspace Gas Tank pays the network fee. If it cannot, you are asked before your own wallet is used.
        </p>
        <div className="contributor-compensation__action-row">
          <BusyActionButton
            busy={busyAction === "apply"}
            className="button"
            disabled={busy || !accountReady || !balance || balance.pendingBalance <= 0n}
            onClick={() => void applyPendingBalance()}
            type="button"
          >
            {busyAction === "apply" ? "Applying pending balance…" : "Apply pending balance"}
          </BusyActionButton>
          <p className="contributor-compensation__hint" data-testid="apply-hint">{applyHint}</p>
        </div>
        <ClaimAndCashOutStatus
          message={applyMessage}
          testId="apply-status"
          onDismiss={idle ? () => setApplyMessage(null) : undefined}
        />
      </section>

      <section className="surface-card contributor-compensation__step" aria-labelledby="cash-out-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">Step 3</p>
            <h2 id="cash-out-heading">Cash out</h2>
            <p>
              Move your available balance out of the confidential account. Both actions are public on Solana, so
              check the amount before you approve in your wallet. The workspace Gas Tank pays the network fee when it can.
            </p>
          </div>
        </header>
        {accountReady ? (
          <>
            <div className="workspace-quick-links__grid contributor-compensation__movement-grid">
              <section className="workspace-setup__content" aria-labelledby="withdraw-heading">
                <h3 id="withdraw-heading">Withdraw to public wrapped USDC</h3>
                <p>This moves the amount from your available balance to your wallet&apos;s public wrapped-USDC token account. It does not convert it to Circle USDC.</p>
                <label className="field">
                  <span>Amount to withdraw (wrapped USDC)</span>
                  <span className="contributor-compensation__amount">
                    <input
                      autoComplete="off"
                      inputMode="decimal"
                      placeholder="0.00"
                      aria-describedby="withdraw-hint"
                      aria-invalid={withdrawIssue ? true : undefined}
                      onChange={(event) => setWithdrawAmount(event.target.value)}
                      value={withdrawAmount}
                    />
                    <BusyActionButton
                      busy={false}
                      className="button button--secondary"
                      type="button"
                      disabled={busy || !balance || balance.availableBalance <= 0n}
                      onClick={() => balance && setWithdrawAmount(formatUsdc(balance.availableBalance))}
                    >
                      Max
                    </BusyActionButton>
                  </span>
                </label>
                <p
                  className="contributor-compensation__hint"
                  id="withdraw-hint"
                  data-state={withdrawIssue ? "error" : undefined}
                  role={withdrawIssue ? "alert" : undefined}
                >
                  {withdrawIssue ?? withdrawHint}
                </p>
                <BusyActionButton
                  className="button"
                  busy={busyAction === "cashout"}
                  disabled={
                    busy ||
                    cashOutLedgerRetry !== null ||
                    !balance ||
                    balance.availableBalance <= 0n ||
                    withdrawAmount.trim() === "" ||
                    withdrawIssue !== null
                  }
                  onClick={() => void withdrawToPublic()}
                  type="button"
                >
                  {busyAction === "cashout" ? "Withdrawing wrapped USDC…" : "Withdraw wrapped USDC"}
                </BusyActionButton>
                <ClaimAndCashOutStatus
                  message={withdrawMessage}
                  testId="withdraw-status"
                  onDismiss={idle ? () => setWithdrawMessage(null) : undefined}
                />
              </section>
              <section className="workspace-setup__content" aria-labelledby="unwrap-heading">
                <h3 id="unwrap-heading">Unwrap to public Circle USDC</h3>
                <p>Token Wrap burns public wrapped USDC from your wallet and releases the equivalent escrowed Circle USDC to your public USDC token account. This conversion and its amount are visible on Solana.</p>
                {!tokenWrapUnwrapEnabled ? (
                  <p role="status">
                    Circle USDC conversion is disabled by configuration. No unwrap transaction can be submitted.
                  </p>
                ) : null}
                <label className="field">
                  <span>Amount to unwrap (wrapped USDC)</span>
                  <span className="contributor-compensation__amount">
                    <input
                      autoComplete="off"
                      inputMode="decimal"
                      placeholder="0.00"
                      aria-describedby="unwrap-hint"
                      aria-invalid={unwrapIssue ? true : undefined}
                      onChange={(event) => setUnwrapAmount(event.target.value)}
                      value={unwrapAmount}
                    />
                    <BusyActionButton
                      busy={false}
                      className="button button--secondary"
                      type="button"
                      disabled={busy || !balance || balance.publicBalance <= 0n}
                      onClick={() => balance && setUnwrapAmount(formatUsdc(balance.publicBalance))}
                    >
                      Max
                    </BusyActionButton>
                  </span>
                </label>
                <p
                  className="contributor-compensation__hint"
                  id="unwrap-hint"
                  data-state={unwrapIssue ? "error" : undefined}
                  role={unwrapIssue ? "alert" : undefined}
                >
                  {unwrapIssue ?? (!balance
                    ? "Check your balances to see your public wrapped-USDC balance."
                    : balance.publicBalance > 0n
                      ? `Public wrapped USDC available to unwrap: ${formatUsdc(balance.publicBalance)}.`
                      : "You have no public wrapped USDC to unwrap yet. Withdraw from your available balance first.")}
                </p>
                <BusyActionButton
                  className="button button--secondary"
                  busy={busyAction === "unwrap"}
                  disabled={
                    busy ||
                    cashOutLedgerRetry !== null ||
                    !tokenWrapUnwrapEnabled ||
                    !balance ||
                    balance.publicBalance <= 0n ||
                    !circleMint ||
                    unwrapAmount.trim() === "" ||
                    unwrapIssue !== null
                  }
                  onClick={() => void unwrapToCircleUsdc()}
                  type="button"
                >
                  {busyAction === "unwrap"
                    ? "Unwrapping Circle USDC…"
                    : tokenWrapUnwrapEnabled
                      ? "Unwrap to Circle USDC"
                      : "Circle USDC conversion unavailable"}
                </BusyActionButton>
                <ClaimAndCashOutStatus
                  message={unwrapMessage}
                  testId="unwrap-status"
                  onDismiss={idle ? () => setUnwrapMessage(null) : undefined}
                />
              </section>
            </div>
            {cashOutLedgerRetry ? (
              <div className="state-callout" data-state="partial" role="status" data-testid="cash-out-ledger-retry">
                <span className="state-callout__signal" aria-hidden="true" />
                <div className="state-callout__body">
                  <p>
                    An earlier {cashOutLedgerRetry.kind === "confidential_withdrawal" ? "withdrawal" : "unwrap"} finished
                    on Solana but is not in your workspace ledger yet. Retrying here records it. It does not send another
                    transaction. Transaction: <ExplorerLink kind="tx" value={cashOutLedgerRetry.signature} />
                  </p>
                  <div>
                    <BusyActionButton
                      className="button button--secondary"
                      busy={busyAction === "ledger"}
                      disabled={busy}
                      onClick={() => void retryCashOutLedger()}
                      type="button"
                    >
                      {busyAction === "ledger" ? "Updating ledger…" : "Retry ledger update"}
                    </BusyActionButton>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <p className="contributor-compensation__hint">
            Cashing out opens after your confidential account exists. It is created when you claim for the first time.
          </p>
        )}
      </section>

      <section className="surface-card" aria-labelledby="payroll-allocations-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">History</p>
            <h2 id="payroll-allocations-heading">Payroll history</h2>
            <p>Every payroll allocation recorded for your wallet, and where each one stands.</p>
          </div>
        </header>
        {allocations.length > 0 ? (
          <dl className="contributor-compensation__metrics contributor-compensation__summary" data-testid="payroll-summary">
            <div>
              <dt>Ready to claim</dt>
              <dd>{formatUsdc(summary.claimableBaseUnits)} wrapped USDC<small>{summary.claimableCount} allocation(s)</small></dd>
            </div>
            <div>
              <dt>Claimed</dt>
              <dd>{formatUsdc(summary.settledBaseUnits)} wrapped USDC<small>{summary.settledCount} allocation(s)</small></dd>
            </div>
            <div>
              <dt>Recovered by your organization</dt>
              <dd>{formatUsdc(summary.recoveredBaseUnits)} wrapped USDC<small>{summary.recoveredCount} allocation(s)</small></dd>
            </div>
          </dl>
        ) : null}
        {allocations.length === 0 ? (
          <div className="workspace-empty-state">
            <h3>No payroll allocations yet</h3>
            <p>When your workspace administrator records payroll for your wallet, the allocation and its claim status will appear here.</p>
          </div>
        ) : (
          <>
            <p className="notice">
              An allocation that is not claimed yet is a promise of pay, not a payment. It is paid only when its claim is finished and confirmed on Solana.
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Payroll run</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Status</th>
                    <th scope="col">Claim account</th>
                  </tr>
                </thead>
                <tbody>
                  {allocations.map((allocation) => {
                    const state = describeContributorAllocation(allocation, {
                      claiming: claimingId === allocation.id
                    });
                    const settledAt = allocation.status === "claimed" ? allocation.claimedAt
                      : allocation.status === "recovered" ? allocation.recoveredAt : null;
                    return (
                      <tr key={allocation.id} data-testid={`payroll-allocation-${allocation.id}`}>
                        <td>
                          <LocalDateTime value={allocation.runCreatedAt} dateOnly />
                          <br />
                          <code title={allocation.runId}>{shortReference(allocation.runId)}</code>
                        </td>
                        <td>{formatUsdc(BigInt(allocation.amountBaseUnits))} wrapped USDC</td>
                        <td>
                          <span className="payroll-status" data-tone={state.tone}>{state.label}</span>
                          <br />
                          <span className="contributor-compensation__detail">
                            {state.detail}
                            {settledAt ? <>{" on "}<LocalDateTime value={settledAt} /></> : null}
                          </span>
                          {allocation.settlementSignature && (allocation.status === "claimed" || allocation.status === "settlement_pending") ? (
                            <>
                              <br />
                              <span className="contributor-compensation__detail">
                                Transaction: <ExplorerLink kind="tx" value={allocation.settlementSignature} />
                              </span>
                            </>
                          ) : null}
                        </td>
                        <td>
                          {allocation.claimAddress ? (
                            <ExplorerLink kind="address" value={allocation.claimAddress} />
                          ) : (
                            "Not recorded"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className="surface-card contributor-compensation__departure" aria-labelledby="workspace-departure-heading">
        <header className="workspace-section-heading">
          <div>
            <p className="eyebrow">Leaving</p>
            <h2 id="workspace-departure-heading">Leave this workspace</h2>
            <p>Leaving removes your membership. It does not transfer ownership of your confidential account to the organization.</p>
          </div>
        </header>
        <p
          className="notice"
          role="status"
          data-testid="departure-summary"
          data-state={departure.tone}
        >
          {departure.text}
        </p>
        <div className="contributor-compensation__action-row">
          <BusyActionButton
            className="button button--secondary"
            busy={busyAction === "leave"}
            disabled={busy || !departure.canLeave}
            onClick={() => void leaveWorkspace()}
            type="button"
          >
            {busyAction === "leave" ? "Leaving workspace…" : "Acknowledge & Leave Workspace"}
          </BusyActionButton>
        </div>
        <ClaimAndCashOutStatus
          message={departureMessage}
          testId="departure-status"
          onDismiss={idle ? () => setDepartureMessage(null) : undefined}
        />
      </section>
    </div>
  );
}

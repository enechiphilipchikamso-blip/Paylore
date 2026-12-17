"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { isWalletCancellation } from "../auth/walletErrors";
import {
  findAuthenticatedWallet,
  WALLET_RECONNECT_REQUIRED
} from "./authenticated-wallet";
import {
  describeUnresolvedCashOut,
  proofRentStillToReturn,
  type UnresolvedCashOutView
} from "./gas-tank-cash-out-cleanup-view";
import { describeGasTankError } from "./gas-tank-error-messages";
import {
  createGasTankFundingTransaction,
  gasTankFundingSignature,
  signedGasTankFunding,
  solToLamports
} from "./gas-tank-funding-transaction";
import { SOLANA_WALLET_CHAIN, solanaExplorerTransactionUrl } from "./solana-network";

type Notice = {
  state: "success" | "error" | "partial";
  text: string;
};

type PreparedFunding = {
  payer: string;
  destination: string;
  lamports: string;
  blockhash: string;
  lastValidBlockHeight: number;
};

type ReviewedFunding = PreparedFunding & {
  transaction: Uint8Array;
  expiresAt: number;
};

// A prepared blockhash stays valid for roughly 60 seconds; expire the review
// early so the wallet is never asked to sign a transaction that cannot land.
const PREPARED_FUNDING_TTL_MS = 45_000;
// Solana usually finalizes a transfer within about 15 seconds; keep checking
// briefly before handing reconciliation to "Check funding transaction".
const FUNDING_FINALITY_ATTEMPTS = 12;
const FUNDING_FINALITY_INTERVAL_MS = 3_000;

function walletErrorReason(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? ` Wallet response: ${error.message.trim()}`
    : "";
}

function formatSol(lamports: string): string {
  const amount = BigInt(lamports);
  const whole = amount / 1_000_000_000n;
  const fraction = (amount % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const GAS_TANK_OPERATION_LABELS: Record<string, string> = {
  payroll_claim_commitment: "Payroll Claim PDA creation",
  confidential_account_setup: "Contributor confidential-account setup",
  reserve_ordinary_usdc_confidential_funding: "Reserve confidential funding"
};

type SponsorshipWindow = {
  recordCount: number;
  recordLimit: number;
  limitReached: boolean;
  operationCount: number;
  feeLamports: string;
  reservedFeesLamports: string;
  nextReleaseAt: string | null;
  /** When enough records have left for new sponsored operations to resume (only set while the limit is reached). */
  resumesAt: string | null;
  clearsAt: string | null;
  generatedAt: string;
};

function formatCountdown(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
}

/**
 * Live view of the rolling 24-hour sponsorship window so administrators see
 * the limit counting down before an operation is ever rejected by it.
 */
function SponsorshipWindowNotice({ window: usage }: { window: SponsorshipWindow }) {
  const router = useRouter();
  const [now, setNow] = useState(() => Date.parse(usage.generatedAt));
  useEffect(() => {
    const timer = globalThis.setInterval(() => setNow(Date.now()), 1_000);
    return () => globalThis.clearInterval(timer);
  }, []);
  const nextRelease = usage.nextReleaseAt ? Date.parse(usage.nextReleaseAt) : null;
  const clears = usage.clearsAt ? Date.parse(usage.clearsAt) : null;
  const resumes = usage.resumesAt ? Date.parse(usage.resumesAt) : null;
  const nextReleaseDue = nextRelease !== null && nextRelease <= now;
  const resumeDue = resumes !== null && resumes <= now;
  useEffect(() => {
    // Reload the server summary once the oldest counted operation, or the record
    // that ends the limit, leaves the window.
    if (nextReleaseDue || resumeDue) router.refresh();
  }, [nextReleaseDue, resumeDue, router]);
  const remaining = Math.max(0, usage.recordLimit - usage.recordCount);
  const nearLimit = usage.limitReached || remaining <= Math.ceil(usage.recordLimit * 0.1);
  return (
    <section className="reserve-summary" aria-labelledby="gas-tank-window-heading">
      <h3 id="gas-tank-window-heading">24-hour sponsorship window</h3>
      <div
        className="state-callout"
        data-state={usage.limitReached ? "error" : nearLimit ? "partial" : "success"}
        role="status"
        aria-live="polite"
      >
        <span className="state-callout__signal" aria-hidden="true" />
        <p>
          {usage.limitReached
            ? `The 24-hour limit of ${usage.recordLimit.toLocaleString()} sponsored operation records is reached. New sponsored operations resume ${resumes !== null && !resumeDue ? `in ${formatCountdown(resumes - now)}` : "shortly"}, when enough records have left the window to bring the count back to the limit.`
            : usage.recordCount === 0
              ? `No sponsored operations are counted in the last 24 hours. Up to ${usage.recordLimit.toLocaleString()} operation records can be sponsored in any rolling 24-hour window.`
              : `${usage.recordCount.toLocaleString()} of ${usage.recordLimit.toLocaleString()} sponsored operation records are counted in the rolling 24-hour window (${remaining.toLocaleString()} remaining).`}
        </p>
      </div>
      <dl className="billing-period">
        <div>
          <dt>Transactions counted (24 h)</dt>
          <dd>{usage.operationCount.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Network fees counted (24 h)</dt>
          <dd>{formatSol(usage.feeLamports)} SOL</dd>
        </div>
        <div>
          <dt>Reserved for in-flight transactions</dt>
          <dd>{formatSol(usage.reservedFeesLamports)} SOL</dd>
        </div>
        <div>
          <dt>Oldest record leaves the window</dt>
          <dd>{nextRelease === null
            ? "Nothing counted"
            : nextReleaseDue
              ? "Now — refreshing"
              : `in ${formatCountdown(nextRelease - now)}`}</dd>
        </div>
        <div>
          <dt>Window fully clears</dt>
          <dd>{clears === null
            ? "Already clear"
            : clears <= now
              ? "Now"
              : `in ${formatCountdown(clears - now)} (${new Date(clears).toLocaleString()})`}</dd>
        </div>
      </dl>
      <p className="notice">
        The window is rolling, not a midnight reset: each operation stops counting
        24 hours after its last update. The Gas Tank balance is checked separately
        for every operation; reserved in-flight fees are released once their
        transactions finalize or expire.
      </p>
    </section>
  );
}

export type ArchiveBudgetView =
  | { state: "not_archive" | "no_budget" | "reconciling" }
  | {
      state: "frozen";
      paidThroughBoundary: string;
      frozenAt: string;
      capLamports: string;
      reservedLamports: string;
      settledLamports: string;
      remainingLamports: string;
      /** Rent the budget counted as locked in temporary proof accounts at the paid-through time. */
      lockedRentLamports?: string;
      /** Part of that rent that verified account closures have already returned to the budget. */
      creditedLamports?: string;
    };

export type UnsolicitedInboundView = {
  signature: string | null;
  lamports: string | null;
  source: string | null;
  recordedAt: string;
};

/**
 * Administrator-only view of a Read-Only Archive Gas Tank: the budget frozen at
 * the paid-through boundary, and inbound SOL that arrived afterwards. Neither
 * renews the workspace nor raises the budget.
 */
function ArchiveGasTankPanel({
  budget,
  inbound
}: {
  budget: ArchiveBudgetView | null;
  inbound: UnsolicitedInboundView[];
}) {
  return (
    <>
      <section className="reserve-summary" aria-labelledby="gas-tank-archive-heading">
        <h3 id="gas-tank-archive-heading">Read-Only Archive sponsorship budget</h3>
        <div className="state-callout" data-state="partial" role="status">
          <span className="state-callout__signal" aria-hidden="true" />
          <p>
            This workspace is a Read-Only Archive, so the Gas Tank cannot be
            funded. Only qualifying claims, confidential-account closures,
            cash-outs and recoveries can use the budget below, which was frozen
            when the paid period ended. Renew the workspace to restore Active
            status and Gas Tank funding.
          </p>
        </div>
        {budget?.state === "frozen" ? (
          <dl className="billing-period">
            <div>
              <dt>Frozen budget</dt>
              <dd>{formatSol(budget.capLamports)} SOL</dd>
            </div>
            <div>
              <dt>Remaining</dt>
              <dd>{formatSol(budget.remainingLamports)} SOL</dd>
            </div>
            <div>
              <dt>Reserved for in-flight transactions</dt>
              <dd>{formatSol(budget.reservedLamports)} SOL</dd>
            </div>
            <div>
              <dt>Spent on network fees and rent</dt>
              <dd>{formatSol(budget.settledLamports)} SOL</dd>
            </div>
            {proofRentStillToReturn(budget.lockedRentLamports, budget.creditedLamports) > 0n ? (
              <div>
                <dt>Held in temporary proof accounts</dt>
                <dd>
                  {formatSol(proofRentStillToReturn(budget.lockedRentLamports, budget.creditedLamports).toString())} SOL,
                  available again once those accounts are closed
                </dd>
              </div>
            ) : null}
            <div>
              <dt>Frozen at</dt>
              <dd>{new Date(budget.frozenAt).toLocaleString()}</dd>
            </div>
          </dl>
        ) : (
          <p>
            {budget?.state === "reconciling"
              ? "The Archive budget is being reconciled and is not shown until reconciliation completes. Qualifying sponsored operations stay paused until then."
              : "No Archive sponsorship budget has been established. Qualifying sponsored operations are unavailable; renew the workspace to restore them."}
          </p>
        )}
      </section>
      <section className="reserve-summary" aria-labelledby="gas-tank-inbound-heading">
        <h3 id="gas-tank-inbound-heading">Unsolicited inbound Gas Tank activity</h3>
        <p>
          SOL that reached the Gas Tank after the paid period ended is recorded
          here. It does not renew the workspace, restore Active status or raise
          the Archive budget.
        </p>
        {inbound.length === 0 ? (
          <p>No unsolicited inbound activity has been recorded.</p>
        ) : (
          <ul>
            {inbound.map((entry) => (
              <li key={`${entry.signature ?? "unknown"}-${entry.recordedAt}`}>
                {entry.lamports ? `${formatSol(entry.lamports)} SOL` : "Amount unavailable"}
                {" · "}
                {new Date(entry.recordedAt).toLocaleString()}
                {entry.signature ? (
                  <>
                    {" · "}
                    <a
                      href={solanaExplorerTransactionUrl(entry.signature)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View on Solana Explorer
                    </a>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * Administrator-only status of cash-outs whose temporary proof accounts are not closed yet. A
 * completed cash-out is reported as completed: pending cleanup never makes it a failure and never
 * invites a second cash-out.
 */
function CashOutCleanupPanel({ operations }: { operations: UnresolvedCashOutView[] }) {
  return (
    <section className="reserve-summary" aria-labelledby="gas-tank-cash-out-cleanup-heading">
      <h3 id="gas-tank-cash-out-cleanup-heading">Cash-outs with unfinished cleanup</h3>
      <p>
        Contributor cash-outs briefly use temporary proof accounts that the Gas Tank
        pays for. Paylore closes them automatically and the rent returns to the Gas
        Tank. A cash-out that already completed is never repeated while this runs.
      </p>
      <ul>
        {operations.map((operation) => {
          const line = describeUnresolvedCashOut(operation);
          return (
            <li key={operation.id} data-attention={line.needsAttention ? "true" : undefined}>
              <strong>Reference {line.reference}</strong>
              {" · "}
              {new Date(operation.updatedAt).toLocaleString()}
              <br />
              {line.settlement} {line.cleanup}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function GasTankActions({
  workspaceId,
  walletAddress,
  gasTank,
  canManage: canManageRole,
  archive = false,
  archiveBudget = null,
  unsolicitedInbound = [],
  unresolvedCashOuts = [],
  latestFunding,
  operations,
  sponsorshipWindow = null
}: {
  workspaceId: string;
  walletAddress: string;
  gasTank: {
    address: string;
    balanceLamports: string | null;
    lowBalance: boolean;
    balanceUnavailable: boolean;
    lastActivityAt: string | null;
    updatedAt: string;
  } | null;
  canManage: boolean;
  /** True in Read-Only Archive: no Gas Tank top-up, setup or backup action is offered. */
  archive?: boolean;
  archiveBudget?: ArchiveBudgetView | null;
  unsolicitedInbound?: UnsolicitedInboundView[];
  /** Cash-outs that are not settled or whose proof-account cleanup is unfinished (Administrator view). */
  unresolvedCashOuts?: UnresolvedCashOutView[];
  latestFunding: {
    signature: string;
    amountLamports: string | null;
    createdAt: string;
  } | null;
  operations: Array<{
    id: string;
    operationType: string;
    status: string;
    transactionSignature: string | null;
    feeLamports: string | null;
    failureCode: string | null;
    createdAt: string;
  }>;
  sponsorshipWindow?: SponsorshipWindow | null;
}) {
  const router = useRouter();
  // Setup, backup verification and funding are administration actions that are
  // unavailable in Read-Only Archive, whatever the role.
  const canManage = canManageRole && !archive;
  const [busy, setBusy] = useState(false);
  const [copyingAddress, setCopyingAddress] = useState(false);
  const [amount, setAmount] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reviewedFunding, setReviewedFunding] = useState<ReviewedFunding | null>(null);
  const [pendingFunding, setPendingFunding] = useState<{
    signature: string;
    lamports: string;
  } | null>(null);

  async function postAction(body: Record<string, string>) {
    return fetch(`/api/workspaces/${workspaceId}/gas-tank`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  /** The server's own reason for a failed request, instead of a fixed sentence that hides it. */
  async function describeFailedResponse(response: Response, fallback: string): Promise<string> {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    return body?.error
      ? describeGasTankError(body.error, response.status)
      : `${fallback} (HTTP ${response.status})`;
  }

  async function configure(action: "initialize" | "restore") {
    setBusy(true);
    setNotice(null);
    try {
      const response = await postAction({ action });
      if (!response.ok) {
        setNotice({
          state: "error",
          text: await describeFailedResponse(
            response,
            action === "initialize"
              ? "Gas Tank setup could not be completed."
              : "The Gas Tank backup could not be verified. No change has been confirmed."
          )
        });
        return;
      }
      setNotice({
        state: "success",
        text: action === "initialize"
          ? "Gas Tank ready"
          : "The encrypted Gas Tank backup was verified and restored."
      });
      router.refresh();
    } catch {
      setNotice({
        state: "error",
        text: "The Gas Tank operation could not be completed. No success has been recorded."
      });
    } finally {
      setBusy(false);
    }
  }

  async function verifyFunding(
    signature: string,
    lamports: string
  ): Promise<"pending" | "settled"> {
    const response = await postAction({
      action: "verify_funding",
      signature,
      lamports
    });
    if (response.status === 202) {
      setNotice({
        state: "partial",
        text: "The transaction was submitted, but its final status is not confirmed yet. Paylore is checking the network before you retry."
      });
      return "pending";
    }
    if (!response.ok) {
      setNotice({
        state: "error",
        text: await describeFailedResponse(
          response,
          "Paylore could not verify the funding transaction. No success has been recorded."
        )
      });
      return "settled";
    }
    setPendingFunding(null);
    setNotice({
      state: "success",
      text: "Gas Tank updated"
    });
    router.refresh();
    return "settled";
  }

  async function awaitFundingFinality(signature: string, lamports: string) {
    for (let attempt = 0; attempt < FUNDING_FINALITY_ATTEMPTS; attempt += 1) {
      if (await verifyFunding(signature, lamports) === "settled") return;
      await new Promise((resolve) =>
        window.setTimeout(resolve, FUNDING_FINALITY_INTERVAL_MS)
      );
    }
  }

  async function submitSignedFunding(
    prepared: ReviewedFunding,
    signedTransaction: Uint8Array
  ) {
    let signed: ReturnType<typeof signedGasTankFunding>;
    try {
      // Wallets may add priority-fee instructions or refresh the blockhash while
      // signing, so the signed transaction is checked for the reviewed payer,
      // Gas Tank address and amount instead of being compared byte for byte.
      signed = signedGasTankFunding(signedTransaction, {
        payer: prepared.payer,
        destination: prepared.destination,
        lamports: prepared.lamports
      });
    } catch (error) {
      setNotice({
        state: "error",
        text: error instanceof Error
          ? error.message
          : "The wallet did not sign the funding transaction. No funding was sent."
      });
      return;
    }
    // The signature is known before submission, so any later uncertainty is
    // reconciled against this exact transaction instead of a new signature.
    setPendingFunding({ signature: signed.signature, lamports: prepared.lamports });
    let response: Response;
    try {
      response = await postAction({
        action: "submit_funding",
        transactionBase64: signed.transactionBase64,
        lamports: prepared.lamports
      });
    } catch {
      setNotice({
        state: "partial",
        text: "Paylore could not confirm that the signed funding transaction reached the network. Use Check funding transaction before signing again."
      });
      return;
    }
    if (response.status === 400 || response.status === 409) {
      setPendingFunding(null);
      const result = await response.json().catch(() => null) as { error?: string } | null;
      setNotice({
        state: "error",
        text: result?.error
          ? describeGasTankError(result.error, response.status)
          : "Paylore could not accept the signed funding transaction. No funding was sent. Refresh this page and prepare the funding again."
      });
      return;
    }
    if (!response.ok && response.status !== 202) {
      setNotice({
        state: "partial",
        text: "Paylore could not confirm that the signed funding transaction reached the network. Use Check funding transaction before signing again."
      });
      return;
    }
    await awaitFundingFinality(signed.signature, prepared.lamports);
  }

  function walletAvailable(): boolean {
    try {
      findAuthenticatedWallet(walletAddress);
      return true;
    } catch (error) {
      setNotice({
        state: "error",
        text: error instanceof Error ? error.message : WALLET_RECONNECT_REQUIRED
      });
      return false;
    }
  }

  async function prepareFunding() {
    let lamports: string;
    try {
      lamports = solToLamports(amount);
    } catch (error) {
      setNotice({
        state: "error",
        text: error instanceof Error
          ? error.message
          : "Enter a valid SOL amount."
      });
      return;
    }

    setReviewedFunding(null);
    setNotice(null);
    if (!walletAvailable()) return;

    setBusy(true);
    try {
      const preparedResponse = await postAction({
        action: "prepare_funding",
        lamports
      });
      if (!preparedResponse.ok) {
        setNotice({
          state: "error",
          text: await describeFailedResponse(
            preparedResponse,
            "Gas Tank funding could not be prepared."
          )
        });
        return;
      }
      const prepared: PreparedFunding = await preparedResponse.json();
      if (
        prepared.payer !== walletAddress ||
        prepared.destination !== gasTank?.address ||
        prepared.lamports !== lamports
      ) {
        setNotice({
          state: "error",
          text: "The authenticated wallet or Gas Tank changed. Refresh this page before funding."
        });
        return;
      }
      setReviewedFunding({
        ...prepared,
        transaction: createGasTankFundingTransaction(prepared),
        expiresAt: Date.now() + PREPARED_FUNDING_TTL_MS
      });
    } catch (error) {
      setNotice({
        state: "error",
        text: error instanceof Error
          ? error.message
          : "Gas Tank funding could not be prepared."
      });
    } finally {
      setBusy(false);
    }
  }

  async function approveFunding() {
    const prepared = reviewedFunding;
    if (!prepared || busy) return;
    if (Date.now() >= prepared.expiresAt) {
      setReviewedFunding(null);
      setNotice({
        state: "partial",
        text: "The prepared funding expired. No funding was sent. Prepare it again before approving."
      });
      return;
    }

    let wallet: ReturnType<typeof findAuthenticatedWallet>;
    try {
      wallet = findAuthenticatedWallet(walletAddress);
    } catch (error) {
      setReviewedFunding(null);
      setNotice({
        state: "error",
        text: error instanceof Error ? error.message : WALLET_RECONNECT_REQUIRED
      });
      return;
    }
    if (wallet.account.address !== prepared.payer) {
      setReviewedFunding(null);
      setNotice({
        state: "error",
        text: "The authenticated wallet or Gas Tank changed. Refresh this page before funding."
      });
      return;
    }

    setBusy(true);
    setNotice(null);
    try {
      if (wallet.signTransaction) {
        // Prefer wallet signing with Paylore submission: a signing failure
        // always means nothing was broadcast, and the wallet does not need to
        // reach its own RPC before showing the approval prompt.
        let signedTransaction: Uint8Array;
        try {
          // The wallet request starts synchronously from this approval click.
          const [signed] = await wallet.signTransaction({
            account: wallet.account,
            transaction: prepared.transaction,
            chain: SOLANA_WALLET_CHAIN
          });
          if (!signed) {
            throw new Error("The wallet did not return a signed transaction.");
          }
          signedTransaction = signed.signedTransaction;
        } catch (error) {
          setNotice(isWalletCancellation(error)
            ? {
                state: "partial",
                text: "The wallet request was cancelled. No funding was sent."
              }
            : {
                state: "error",
                text: `The wallet could not sign the funding transaction. No funding was sent.${walletErrorReason(error)}`
              });
          return;
        }
        setReviewedFunding(null);
        await submitSignedFunding(prepared, signedTransaction);
        return;
      }

      let submissionStarted = false;
      try {
        submissionStarted = true;
        const submission = wallet.signAndSendTransaction({
          account: wallet.account,
          transaction: prepared.transaction,
          chain: SOLANA_WALLET_CHAIN
        });
        setReviewedFunding(null);
        const [sent] = await submission;
        if (!sent) {
          throw new Error("The wallet did not return a transaction signature.");
        }
        const signature = gasTankFundingSignature(sent.signature);
        setPendingFunding({ signature, lamports: prepared.lamports });
        submissionStarted = false;
        await awaitFundingFinality(signature, prepared.lamports);
      } catch (error) {
        if (isWalletCancellation(error)) {
          setNotice({
            state: "partial",
            text: "The wallet request was cancelled. No funding was sent."
          });
        } else if (submissionStarted) {
          setNotice({
            state: "partial",
            text: `The wallet did not confirm whether it sent the funding transaction. Check wallet activity before trying again.${walletErrorReason(error)}`
          });
        } else {
          setNotice({
            state: "error",
            text: error instanceof Error
              ? error.message
              : "Gas Tank funding could not be completed."
          });
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gas-tank-actions">
      {notice ? (
        <div
          className="state-callout"
          data-state={notice.state}
          role={notice.state === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          <span className="state-callout__signal" aria-hidden="true" />
          <p>{notice.text}</p>
        </div>
      ) : null}
      {busy ? (
        <p className="loading-indicator" role="status" aria-live="polite">
          <span className="loading-indicator__icon" aria-hidden="true" />
          {pendingFunding
            ? "Confirming funding…"
            : reviewedFunding
              ? "Waiting for wallet approval…"
              : "Preparing Gas Tank…"}
        </p>
      ) : null}
      {!gasTank ? (
        <>
        <section className="reserve-summary">
          <h3>Gas Tank setup is required</h3>
          <p>
            {archive
              ? "This workspace is a Read-Only Archive, so the Gas Tank cannot be set up. Renew the workspace to restore Active status, then set up the Gas Tank."
              : "Gas Tank setup is required before Paylore can sponsor supported operations."}
          </p>
          {canManage ? (
            <button
              className="button"
              type="button"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void configure("initialize")}
            >
              Set up Gas Tank
            </button>
          ) : null}
        </section>
        {archive ? (
          <ArchiveGasTankPanel budget={archiveBudget} inbound={unsolicitedInbound} />
        ) : null}
        </>
      ) : (
        <>
          <section className="reserve-summary">
            <h3>Gas Tank ready</h3>
            <dl className="billing-period">
              <div>
                <dt>Gas Tank address</dt>
                <dd><code>{gasTank.address}</code></dd>
              </div>
              <div>
                <dt>Available network-fee balance</dt>
                <dd>{gasTank.balanceLamports === null
                  ? "Unavailable"
                  : `${formatSol(gasTank.balanceLamports)} SOL`}</dd>
              </div>
              <div>
                <dt>Low-balance threshold</dt>
                <dd>0.05 SOL</dd>
              </div>
              <div>
                <dt>Last activity</dt>
                <dd>{gasTank.lastActivityAt
                  ? new Date(gasTank.lastActivityAt).toLocaleString()
                  : "No activity recorded"}</dd>
              </div>
            </dl>
            <div className="action-row">
              <button
                className="button button--secondary"
                type="button"
                disabled={copyingAddress}
                aria-busy={copyingAddress}
                onClick={() => {
                  setCopyingAddress(true);
                  void navigator.clipboard.writeText(gasTank.address)
                    .then(() => setNotice({ state: "success", text: "Gas Tank address copied." }))
                    .catch(() => setNotice({ state: "error", text: "Could not copy the Gas Tank address. Select and copy it manually." }))
                    .finally(() => setCopyingAddress(false));
                }}
              >
                Copy address
              </button>
              {canManage ? (
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => void configure("restore")}
                >
                  Verify encrypted backup
                </button>
              ) : null}
            </div>
            <a href="#gas-tank-operations">View operations</a>
          </section>
          {sponsorshipWindow ? (
            <SponsorshipWindowNotice window={sponsorshipWindow} />
          ) : (
            <div className="state-callout" data-state="partial" role="status">
              <span className="state-callout__signal" aria-hidden="true" />
              <p>The 24-hour sponsorship window summary is unavailable right now. Reload the page to retry.</p>
            </div>
          )}
          {gasTank.lowBalance ? (
            <div className="state-callout" data-state="partial" role="status">
              <span className="state-callout__signal" aria-hidden="true" />
              <p>
                {archive
                  ? "Gas Tank balance is low. The Gas Tank cannot be funded while the workspace is a Read-Only Archive."
                  : "Gas Tank balance is low. Fund it before the next sponsored operation."}
              </p>
            </div>
          ) : null}
          {canManage ? (
            <section className="reserve-summary" id="funding-transaction">
              <h3>Fund Gas Tank</h3>
              <p>
                Funding is manual. Paylore does not automatically refill this balance.
                Only SOL is accepted. See &ldquo;What the Gas Tank pays for&rdquo; below.
              </p>
              <label className="form-field">
                <span>Amount in SOL</span>
                <input
                  inputMode="decimal"
                  value={amount}
                  onChange={(event) => {
                    setAmount(event.target.value);
                    setReviewedFunding(null);
                  }}
                  aria-describedby="gas-tank-funding-help"
                />
              </label>
              <p className="notice" id="gas-tank-funding-help">
                The connected, authenticated workspace administrator wallet will
                sign a transfer to this Gas Tank address.
              </p>
              {reviewedFunding ? (
                <dl className="billing-period" aria-label="Review Gas Tank funding">
                  <div>
                    <dt>Amount</dt>
                    <dd>{formatSol(reviewedFunding.lamports)} SOL</dd>
                  </div>
                  <div>
                    <dt>Network</dt>
                    <dd>Solana</dd>
                  </div>
                  <div>
                    <dt>From</dt>
                    <dd><code>{reviewedFunding.payer}</code></dd>
                  </div>
                  <div>
                    <dt>Gas Tank</dt>
                    <dd><code>{reviewedFunding.destination}</code></dd>
                  </div>
                </dl>
              ) : null}
              <div className="action-row">
                {reviewedFunding ? (
                  <>
                    <button
                      className="button"
                      type="button"
                      disabled={busy}
                      aria-busy={busy}
                      onClick={() => void approveFunding()}
                    >
                      Open wallet to approve {formatSol(reviewedFunding.lamports)} SOL
                    </button>
                    <button
                      className="button button--secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => setReviewedFunding(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    className="button"
                    type="button"
                    disabled={busy || !walletAddress}
                    aria-busy={busy}
                    onClick={() => void prepareFunding()}
                  >
                    Fund Gas Tank
                  </button>
                )}
              </div>
            </section>
          ) : null}
          {archive ? (
            <ArchiveGasTankPanel budget={archiveBudget} inbound={unsolicitedInbound} />
          ) : null}
        </>
      )}
      {unresolvedCashOuts.length > 0 ? <CashOutCleanupPanel operations={unresolvedCashOuts} /> : null}
      {pendingFunding ? (
        <button
          className="button button--secondary"
          type="button"
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            setBusy(true);
            void verifyFunding(
              pendingFunding.signature,
              pendingFunding.lamports
            ).finally(() => setBusy(false));
          }}
        >
          Check funding transaction
        </button>
      ) : null}
      <section className="reserve-summary">
        <h3>Funding transaction</h3>
        {latestFunding ? (
          <dl className="billing-period">
            <div>
              <dt>Status</dt>
              <dd>Finalized</dd>
            </div>
            <div>
              <dt>Amount</dt>
              <dd>{latestFunding.amountLamports
                ? `${formatSol(latestFunding.amountLamports)} SOL`
                : "—"}</dd>
            </div>
            <div>
              <dt>Transaction</dt>
              <dd>
                <a
                  href={solanaExplorerTransactionUrl(latestFunding.signature)}
                  target="_blank"
                  rel="noreferrer"
                >
                  View on Solana Explorer
                </a>
              </dd>
            </div>
            <div>
              <dt>Recorded</dt>
              <dd>{new Date(latestFunding.createdAt).toLocaleString()}</dd>
            </div>
          </dl>
        ) : (
          <p>No finalized funding transaction has been recorded.</p>
        )}
      </section>
      <section className="reserve-summary" id="gas-tank-operations" aria-labelledby="gas-tank-operations-heading">
        <h3 id="gas-tank-operations-heading">Gas Tank operations</h3>
        {operations.length > 0 ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Operation</th>
                  <th scope="col">Status</th>
                  <th scope="col">Network fee</th>
                  <th scope="col">Transaction</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {operations.map((operation) => {
                  const statusLabel = operation.status === "finalized"
                    ? "Finalized"
                    : operation.status === "prepared"
                      ? "Prepared — awaiting wallet approval"
                      : operation.status === "preparing"
                        ? "Preparing…"
                        : operation.status === "cancelled"
                          ? "Cancelled"
                          : operation.status === "failed"
                            ? operation.failureCode === "finalized_chain_failure"
                              ? "Finalized with an on-chain failure"
                              : "Failed"
                            : operation.status;
                  return (
                    <tr key={operation.id}>
                      <td>{GAS_TANK_OPERATION_LABELS[operation.operationType] ?? "Sponsored workspace operation"}</td>
                      <td>{statusLabel}</td>
                      <td>{operation.feeLamports && /^(0|[1-9][0-9]*)$/.test(operation.feeLamports)
                        ? `${formatSol(operation.feeLamports)} SOL`
                        : "Pending"}</td>
                      <td>{operation.transactionSignature ? (
                        <a href={solanaExplorerTransactionUrl(operation.transactionSignature)} target="_blank" rel="noreferrer">
                          View transaction
                        </a>
                      ) : "Not submitted"}</td>
                      <td>{new Date(operation.createdAt).toLocaleString()}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="workspace-empty-state">
            <h4>No sponsored operations recorded yet</h4>
            <p>
              Payroll Claim PDA submissions, contributor confidential-account
              setups and Reserve confidential funding appear here with their
              status and the actual network fee once they are attempted.
            </p>
          </div>
        )}
        <p className="notice">
          This history lists operations that need a wallet approval and a
          prepared sponsorship record. Server-signed steps (Reserve and escrow
          account setup, escrow funding, settlement and recovery) are also paid
          by the Gas Tank and are reflected in its balance and the workspace ledger.
        </p>
      </section>
      <section className="reserve-summary" aria-labelledby="gas-tank-coverage-heading">
        <h3 id="gas-tank-coverage-heading">What the Gas Tank pays for</h3>
        <p>
          The Gas Tank is the workspace&apos;s fee payer. It pays network fees and
          account rent for workspace operations, whether they are started by an
          administrator or by a contributor. Wallets keep their authority: they
          still approve the actions they own, but they are not charged fees.
        </p>
        <dl className="reserve-facts">
          <div>
            <dt>Administrator operations</dt>
            <dd>
              Payroll Program workspace setup, Reserve confidential-account
              setup and confidential funding, confidential allocation accounts,
              Claim PDA creation, and recovery of unclaimed payroll.
            </dd>
          </div>
          <div>
            <dt>Contributor operations</dt>
            <dd>
              Confidential-account setup and confidential payroll settlement
              into the contributor&apos;s account.
            </dd>
          </div>
          <div className="reserve-facts__wide">
            <dt>Paid by the signing wallet instead</dt>
            <dd>
              Transfers that move a wallet&apos;s own funds: the subscription payment,
              Gas Tank funding, the ordinary-USDC wrap into the Reserve, and a
              contributor&apos;s own withdrawals or cash-out.
            </dd>
          </div>
        </dl>
        <p className="notice">
          Every sponsored transaction is checked against per-operation and
          24-hour fee limits before the Gas Tank signs. If the balance is too
          low, the operation stops with a funding message; no wallet is charged
          as a fallback.
        </p>
      </section>
    </div>
  );
}

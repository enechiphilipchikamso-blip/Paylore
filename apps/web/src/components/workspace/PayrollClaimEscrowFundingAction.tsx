"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isStillFinalizing, resumeWhileFinalizing } from "./automatic-resume";
import { describeClientError } from "./client-error-message";
import { describeGasTankError } from "./gas-tank-error-messages";
import { describeFundingPending } from "./payroll-claim-escrow-funding-messages";

type FundingStatus = "funded" | "pending" | "retry_ready" | "workspace_busy";

type FundingResult = {
  status?: FundingStatus;
  signature?: string;
  warning?: string;
  stage?: string;
  error?: string;
} | null;

/** One answer to a funding request: what the server said, or the failure to reach it. */
type FundingAnswer =
  | { response: Response; result: FundingResult; failure?: undefined }
  | { response: null; result: null; failure: unknown };

/** Fewest consecutive failures to reach the server after which re-checking stops. */
const MAX_CONSECUTIVE_NETWORK_FAILURES = 3;

/** Error codes raised after a funding transaction exists, so its result must be checked, not repeated. */
const FUNDING_OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  "escrow_funding_transaction_not_verified",
  "escrow_funding_claim_state_not_verified",
  "payroll_claim_escrow_funding_conflict"
]);

export function PayrollClaimEscrowFundingAction({
  workspaceId,
  runId,
  allocationId,
  initiallyPending = false
}: {
  workspaceId: string;
  runId: string;
  allocationId: string;
  initiallyPending?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(initiallyPending);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<{
    state: "success" | "error" | "partial";
    text: string;
  } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function requestFunding(): Promise<{ response: Response; result: FundingResult }> {
    const response = await fetch(
      `/api/workspaces/${workspaceId}/payroll/runs/${runId}/allocations/${allocationId}/fund-escrow`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}"
      }
    );
    const result = await response.json().catch(() => null) as FundingResult;
    return { response, result };
  }

  async function fundEscrow() {
    if (busy) return;
    if (!pending && !window.confirm(
      "Fund this unclaimed allocation by moving its exact amount from the workspace Confidential Payroll Reserve into its per-allocation claim escrow. Paylore does not mark the allocation claimed or recovered. Recovery remains available only while the finalized Claim PDA is unclaimed."
    )) return;

    setBusy(true);
    setMessage(null);
    setProgress("");
    try {
      // A request ends after a fixed short time and answers "pending" while the network
      // finalizes the step. Asking again resumes the same funding (it never starts a
      // second transfer), which is what "Check funding" does, so the page does it itself.
      let consecutiveNetworkFailures = 0;
      const outcome = await resumeWhileFinalizing<FundingAnswer>({
        check: async (previous) => {
          try {
            const answer = await requestFunding();
            consecutiveNetworkFailures = 0;
            return {
              again: isStillFinalizing(answer.response.status, answer.result),
              value: answer
            };
          } catch (failure) {
            consecutiveNetworkFailures += 1;
            // Only a step that was already running is worth waiting for: a first request
            // that never reached the server, or a network that stays down, is a final answer.
            return {
              again: previous !== undefined &&
                consecutiveNetworkFailures < MAX_CONSECUTIVE_NETWORK_FAILURES,
              value: { response: null, result: null, failure }
            };
          }
        },
        onWaiting: (_answer, checkNumber, maxChecks) => {
          if (!mounted.current) return;
          setPending(true);
          setProgress(
            `Funding is still finalizing on the network. Paylore checks again automatically (check ${checkNumber} of ${maxChecks - 1}); keep this page open.`
          );
        },
        isCancelled: () => !mounted.current
      });
      if (outcome.stoppedBecause === "cancelled") return;
      setProgress("");

      const answer = outcome.value;
      if (answer.response === null) {
        setPending(true);
        setMessage({
          state: "partial",
          text: describeClientError(
            answer.failure,
            "Claim escrow funding",
            "The funding response was interrupted. Check the existing operation before retrying."
          )
        });
        return;
      }
      const { response, result } = answer;
      if (response.ok && result?.status === "funded") {
        const cleanupPending = result.warning === "proof_context_cleanup_pending";
        setPending(cleanupPending);
        setMessage(cleanupPending
          ? { state: "partial", text: describeFundingPending("proof_cleanup_pending", result.signature) }
          : {
              state: "success",
              text: `The claim escrow is funded and verified. ${result.signature ? `Transaction: ${result.signature}` : ""}`.trim()
            });
        router.refresh();
        return;
      }
      if (result?.status === "pending") {
        setPending(true);
        const pendingText = describeFundingPending(result.stage, result.signature);
        setMessage({
          state: "partial",
          text: outcome.stoppedBecause === "limit"
            ? `${pendingText} Paylore checked automatically for several minutes and stopped; press Check funding to continue.`
            : pendingText
        });
        return;
      }
      if (result?.status === "retry_ready") {
        setPending(false);
        setMessage({
          state: "error",
          text: "The funding attempt did not finalize and no transfer was recorded, so no funds moved. The hold on this allocation was released; you can fund the escrow again."
        });
        router.refresh();
        return;
      }
      if (result?.status === "workspace_busy") {
        setPending(true);
        setMessage({
          state: "partial",
          text: "A claim, recovery, or reserve operation is already in progress for this workspace. Check this same operation again after it finishes."
        });
        return;
      }
      // The funding outcome is unknown only when the server gave no readable
      // reason (platform timeout, crash) or named a code that says a funding
      // transaction already exists. Any other typed rejection happened before
      // anything was submitted: show its real reason and keep the action usable.
      const outcomeUnknown = result?.error
        ? FUNDING_OUTCOME_UNKNOWN_CODES.has(result.error)
        : response.status >= 500;
      setPending(outcomeUnknown);
      setMessage({
        state: outcomeUnknown ? "partial" : "error",
        text: result?.error
          ? describeGasTankError(result.error, response.status)
          : response.status >= 500
            ? `The server's answer could not be read (HTTP ${response.status}), so the funding result is not known. Check the existing operation before starting another transfer.`
            : `Claim escrow funding could not be completed (HTTP ${response.status}).`
      });
    } finally {
      if (mounted.current) {
        setProgress("");
        setBusy(false);
      }
    }
  }

  return (
    <div className="payroll-claim-escrow-funding-action">
      <button
        className="button button--secondary"
        type="button"
        disabled={busy}
        aria-busy={busy}
        onClick={() => void fundEscrow()}
      >
        {busy ? (pending ? "Checking funding…" : "Funding claim escrow…") : pending ? "Check funding" : "Fund claim escrow"}
      </button>
      {progress ? <p role="status">{progress}</p> : null}
      {message ? (
        <div
          className="state-callout"
          data-state={message.state}
          role={message.state === "error" ? "alert" : "status"}
        >
          <span className="state-callout__signal" aria-hidden="true" />
          <p>{message.text}</p>
        </div>
      ) : null}
    </div>
  );
}

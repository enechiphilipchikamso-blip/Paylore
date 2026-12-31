"use client";

import { isStillFinalizing, resumeWhileFinalizing } from "./automatic-resume";
import { describeGasTankError } from "./gas-tank-error-messages";
import { describeClientError } from "./client-error-message";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

type RecoveryReason =
  | "incorrect_allocation"
  | "contributor_left_before_claim"
  | "payroll_correction"
  | "other";

type RecoveryPhase = "proof_setup" | "reserve_balance_apply" | "recovery";

type RecoveryResult = {
  status?: string;
  signature?: string | null;
  phase?: RecoveryPhase | null;
  error?: string;
  message?: string;
  warning?: string;
  valueTransferred?: boolean;
} | null;

/** One answer to a recovery request: what the server said, or the failure to reach it. */
type RecoveryAnswer =
  | { response: Response; result: RecoveryResult; failure?: undefined }
  | { response: null; result: null; failure: unknown };

/** Consecutive failures to reach the server after which re-checking stops. */
const MAX_CONSECUTIVE_NETWORK_FAILURES = 3;

const RECOVERY_REASON_OPTIONS: Array<{ value: RecoveryReason; label: string }> = [
  { value: "incorrect_allocation", label: "Incorrect allocation" },
  { value: "contributor_left_before_claim", label: "Contributor left before claim" },
  { value: "payroll_correction", label: "Payroll correction" },
  { value: "other", label: "Other" }
];

/** Error codes after which a recovery transfer may already exist, so the result must be checked, not retried blindly. */
const RECOVERY_OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  "payroll_recovery_submission_failed",
  "confidential_recovery_submission_failed",
  "payroll_recovery_balance_snapshot_missing",
  "payroll_recovery_reconciliation_conflict",
  "payroll_recovery_transaction_unverified"
]);

const RECOVERY_REASON_VALUES: ReadonlySet<string> = new Set(
  RECOVERY_REASON_OPTIONS.map((option) => option.value)
);

function isRecoveryReason(value: string): value is RecoveryReason {
  return RECOVERY_REASON_VALUES.has(value);
}

export function PayrollRecoveryAction({
  workspaceId,
  runId,
  allocationId,
  canRecover
}: {
  workspaceId: string;
  runId: string;
  allocationId: string;
  claimId: string;
  claimAddress: string;
  contributorAddress: string;
  walletAddress: string;
  programId: string | null;
  canRecover: boolean;
}) {
  const router = useRouter();
  const [reason, setReason] = useState<RecoveryReason | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [pendingSignature, setPendingSignature] = useState<string | null>(null);
  const [pendingPhase, setPendingPhase] = useState<RecoveryPhase | null>(null);
  const [reconciliationPending, setReconciliationPending] = useState(false);
  const [message, setMessage] = useState<{
    state: "success" | "error" | "partial";
    text: string;
  } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void fetch(
      `/api/workspaces/${workspaceId}/payroll/runs/${runId}/allocations/${allocationId}/recovery`,
      { cache: "no-store", credentials: "same-origin" }
    ).then(async (response) => {
      if (!response.ok) return null;
      return await response.json() as {
        status?: string;
        reason?: string | null;
        note?: string | null;
        recoverySignature?: string | null;
        recoveryApplySignature?: string | null;
        proofSetupSignature?: string | null;
      };
    }).then((current) => {
      if (!active || !current || current.status !== "recovery_pending") return;
      if (current.reason && isRecoveryReason(current.reason)) setReason(current.reason);
      if (current.reason === "other" && current.note) setNote(current.note);
      if (current.recoverySignature) {
        setPendingSignature(current.recoverySignature);
        setPendingPhase("recovery");
      } else if (current.recoveryApplySignature) {
        setPendingSignature(current.recoveryApplySignature);
        setPendingPhase("reserve_balance_apply");
      } else if (current.proofSetupSignature) {
        setPendingSignature(current.proofSetupSignature);
        setPendingPhase("proof_setup");
      } else {
        setPendingPhase("recovery");
      }
      setReconciliationPending(true);
      setMessage({
        state: "partial",
        text: "An earlier recovery attempt needs reconciliation. Check its status before starting another recovery."
      });
    }).catch(() => {
      // The recovery read is advisory; the server remains authoritative when an action is submitted.
    });
    return () => { active = false; };
  }, [workspaceId, runId, allocationId]);

  async function submitRecovery() {
    if (busy || !canRecover) return;
    const recoveryNote = reason === "other" ? note.trim() || null : null;
    const checking = reconciliationPending || pendingSignature !== null;

    if (!checking && (!reason || (reason === "other" && !recoveryNote))) {
      setMessage({
        state: "error",
        text: "Choose a recovery reason. Add a note when the reason is Other."
      });
      return;
    }
    if (!checking && !window.confirm(
      "Recover this unclaimed allocation by moving its confidential USDC from the claim escrow back to the workspace reserve. The Claim PDA will become RECOVERED only in the same transaction as the transfer. This action cannot be reversed."
    )) return;

    setBusy(true);
    setMessage(null);
    setProgress(checking
      ? "Checking the existing recovery attempt…"
      : "Preparing confidential reserve recovery…");

    try {
      // A request ends after a fixed short time and answers "pending" while the network
      // finalizes a step, keeping that step's signature. Sending the request again with
      // that signature continues the same recovery (it never starts a second transfer),
      // which is what "Check recovery status" does, so the page does it itself.
      let signature = pendingSignature;
      let phase = pendingPhase;
      let consecutiveNetworkFailures = 0;
      const outcome = await resumeWhileFinalizing<RecoveryAnswer>({
        check: async (previous) => {
          try {
            const response = await fetch(
              `/api/workspaces/${workspaceId}/payroll/runs/${runId}/allocations/${allocationId}/recovery`,
              {
                method: "POST",
                credentials: "same-origin",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  reason: reason || "payroll_correction",
                  note: reason === "other" ? recoveryNote : null,
                  signature,
                  phase
                })
              }
            );
            const result = await response.json().catch(() => null) as RecoveryResult;
            consecutiveNetworkFailures = 0;
            // The next request continues from the step this answer reports.
            signature = result?.signature ?? signature;
            phase = result?.phase ?? phase;
            return {
              again: isStillFinalizing(response.status, result),
              value: { response, result }
            };
          } catch (failure) {
            consecutiveNetworkFailures += 1;
            // Only a recovery that was already running is worth waiting for: a first
            // request that never reached the server, or a network that stays down, is a final answer.
            return {
              again: previous !== undefined &&
                consecutiveNetworkFailures < MAX_CONSECUTIVE_NETWORK_FAILURES,
              value: { response: null, result: null, failure }
            };
          }
        },
        onWaiting: (_answer, checkNumber, maxChecks) => {
          if (!mounted.current) return;
          setPendingSignature(signature);
          setPendingPhase(phase ?? "recovery");
          setReconciliationPending(true);
          setProgress(
            `Recovery is still finalizing on the network. Paylore checks again automatically (check ${checkNumber} of ${maxChecks - 1}); keep this page open.`
          );
        },
        isCancelled: () => !mounted.current
      });
      if (outcome.stoppedBecause === "cancelled") return;

      const answer = outcome.value;
      if (answer.response === null) {
        throw answer.failure;
      }
      const { response, result } = answer;

      if (response.status === 202 || result?.status === "pending") {
        setPendingSignature(result?.signature ?? signature);
        setPendingPhase(result?.phase ?? phase ?? "recovery");
        setReconciliationPending(true);
        setProgress("");
        const pendingText = result?.message ??
          "Recovery is still being reconciled. Do not start another recovery. Check the existing attempt again.";
        setMessage({
          state: "partial",
          text: outcome.stoppedBecause === "limit"
            ? `${pendingText} Paylore checked automatically for several minutes and stopped; press Check recovery status to continue.`
            : pendingText
        });
        return;
      }

      if (result?.status === "retry_ready") {
        setPendingSignature(null);
        setPendingPhase(null);
        setReconciliationPending(false);
        setProgress("");
        setMessage({
          state: "partial",
          text: result.message ??
            "The previous recovery transfer did not finalize. The allocation remains unclaimed; review its state before retrying."
        });
        router.refresh();
        return;
      }

      if (response.ok &&
          (result?.status === "recovered" || result?.status === "already_reconciled") &&
          result.valueTransferred !== false) {
        setPendingSignature(null);
        setPendingPhase(null);
        setReconciliationPending(false);
        setProgress("");
        setMessage({
          state: "success",
          text: result.status === "already_reconciled"
            ? "The confidential reserve restoration was already reconciled. The recovery record is up to date."
            : "Confidential USDC was restored to the workspace reserve and the recovery was recorded."
        });
        router.refresh();
        return;
      }

      if (!response.ok) {
        // A busy workspace answers 409 with `status`, not `error`.
        const code = result?.error ?? (result?.status === "workspace_busy" ? "workspace_busy" : null);
        // Only an unreadable server failure, or a code that says a transfer may
        // already exist, leaves the outcome unknown. Every other typed rejection
        // happened before anything was submitted, so show its real reason and
        // leave the form usable instead of locking it into "reconciliation".
        const outcomeUnknown = code === null
          ? response.status >= 500
          : RECOVERY_OUTCOME_UNKNOWN_CODES.has(code);
        setProgress("");
        if (outcomeUnknown) {
          setReconciliationPending(true);
          setPendingPhase("recovery");
          setMessage({
            state: "partial",
            text: code === null
              ? `Paylore could not read the server's answer (HTTP ${response.status}), so the final recovery result is not known. Check the existing recovery status before starting another recovery.`
              : describeGasTankError(code, response.status)
          });
        } else {
          setMessage({ state: "error", text: describeGasTankError(code, response.status) });
        }
        return;
      }

      setProgress("");
      setMessage({
        state: "partial",
        text: "The recovery result is not yet authoritative. Check the existing recovery status before starting another recovery."
      });
      setReconciliationPending(true);
      setPendingPhase("recovery");
    } catch (error) {
      setProgress("");
      setReconciliationPending(true);
      setPendingPhase("recovery");
      setMessage({
        state: "partial",
        text: `${describeClientError(
          error,
          "Payroll recovery",
          "The response was interrupted."
        )} The server may already have submitted the transfer; check the existing recovery status before starting another recovery.`
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (!canRecover) return null;
  const checking = reconciliationPending || pendingSignature !== null;

  return (
    <details className="payroll-recovery-action">
      <summary>Review recovery</summary>
      <p className="notice">
        Paylore restores the exact unclaimed allocation to the workspace confidential reserve.
        A recovery is complete only after the confidential transfer, finalized Claim PDA state,
        balance reconciliation, ledger entry and contributor notice agree.
      </p>
      <label>
        Recovery reason
        <select
          disabled={busy || checking}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setReason(value === "" || isRecoveryReason(value) ? value : "");
          }}
          value={reason}
        >
          <option value="">Choose a reason</option>
          {RECOVERY_REASON_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
      {reason === "other" ? (
        <label>
          Explain the reason
          <textarea
            disabled={busy || checking}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
            required
            value={note}
          />
        </label>
      ) : null}
      {pendingSignature ? (
        <p>
          Existing recovery signature: <code>{pendingSignature}</code>
        </p>
      ) : null}
      <button
        className="button button--secondary"
        disabled={busy}
        aria-busy={busy}
        onClick={() => void submitRecovery()}
        type="button"
      >
        {busy
          ? (checking ? "Checking recovery…" : "Recovering unclaimed payroll…")
          : checking
            ? "Check recovery status"
            : "Confirm confidential recovery"}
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
    </details>
  );
}

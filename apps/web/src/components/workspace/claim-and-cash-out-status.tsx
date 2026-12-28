"use client";

import type { ClaimAndCashOutOutcome } from "./claim-and-cash-out-outcome";
import { BusyActionButton } from "./BusyActionButton";
import { shortReference } from "./contributor-allocation-view";
import { solanaExplorerTransactionUrl } from "./solana-network";

export type ClaimAndCashOutStatusMessage = ClaimAndCashOutOutcome | null;

/**
 * One accessible status box. Each section of the compensation page renders its own, directly
 * under the action that produced it, so a message is never separated from its cause.
 */
export function ClaimAndCashOutStatus({
  message,
  testId = "claim-and-cash-out-outcome",
  onDismiss
}: {
  message: ClaimAndCashOutStatusMessage;
  /** Names this box for tests; every section uses a different one. */
  testId?: string;
  /** Shown as a Dismiss button when the message is finished and can be cleared. */
  onDismiss?: () => void;
}) {
  if (!message) return null;

  return (
    <div
      className="state-callout"
      data-state={message.state}
      data-testid={testId}
      role={message.state === "error" ? "alert" : "status"}
    >
      <span className="state-callout__signal" aria-hidden="true" />
      <div className="state-callout__body">
        <p>{message.text}</p>
        {message.signature ? (
          <p className="state-callout__reference">
            Transaction:{" "}
            <a
              href={solanaExplorerTransactionUrl(message.signature)}
              target="_blank"
              rel="noopener noreferrer"
              title={message.signature}
            >
              <code>{shortReference(message.signature)}</code>
            </a>
          </p>
        ) : null}
      </div>
      {onDismiss ? (
        <BusyActionButton
          busy={false}
          className="state-callout__dismiss"
          onClick={onDismiss}
          type="button"
        >
          Dismiss
        </BusyActionButton>
      ) : null}
    </div>
  );
}

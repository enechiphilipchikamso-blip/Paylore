/**
 * Administrator-facing wording for cash-outs whose temporary proof accounts are not closed yet.
 *
 * A finalized cash-out stays a completed cash-out while its cleanup is pending: the two states are
 * reported side by side and the cleanup state never turns a completed withdrawal into a failure,
 * and never suggests cashing out again. The records carry no keys, addresses or signatures.
 */
export type UnresolvedCashOutView = {
  id: string;
  settlementState: string;
  cleanupState: string;
  cleanupAttempts: number;
  createdAt: string;
  updatedAt: string;
};

export type CashOutCleanupLine = {
  /** Short reference an administrator can quote to support. */
  reference: string;
  /** What happened to the cash-out itself. */
  settlement: string;
  /** What is happening to the temporary proof accounts. */
  cleanup: string;
  needsAttention: boolean;
};

type UnresolvedCashOutRecord = Omit<UnresolvedCashOutView, "createdAt" | "updatedAt"> & {
  createdAt: Date;
  updatedAt: Date;
};

/** Maps database records to the serializable view used by the page and the API. */
export function toUnresolvedCashOutView(record: UnresolvedCashOutRecord): UnresolvedCashOutView {
  return {
    id: record.id,
    settlementState: record.settlementState,
    cleanupState: record.cleanupState,
    cleanupAttempts: record.cleanupAttempts,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

function describeSettlement(state: string): string {
  switch (state) {
    case "WITHDRAW_CONFIRMED":
      return "Cash-out completed. It will not be repeated.";
    case "WITHDRAW_FAILED":
      return "Cash-out did not complete. Nothing was withdrawn.";
    case "OUTCOME_UNKNOWN":
    case "RECONCILIATION_REQUIRED":
      return "Cash-out outcome is being confirmed on the network before anything is retried.";
    case "PREPARED":
    case "PROOF_CONTEXTS_CREATED":
    case "WITHDRAW_SUBMITTED":
      return "Cash-out in progress.";
    default:
      return "Cash-out status is being confirmed.";
  }
}

function describeCleanup(state: string, attempts: number): string {
  switch (state) {
    case "NOT_REQUIRED":
      return "No temporary proof accounts to close.";
    case "PENDING":
      return "Closing the temporary proof accounts is queued. Their rent returns to the Gas Tank.";
    case "CLEANING":
      return "Closing the temporary proof accounts now.";
    case "RETRYABLE_ERROR":
      return `Closing the temporary proof accounts will be retried automatically (attempt ${Math.max(attempts, 1)}).`;
    case "MANUAL_REVIEW":
      return "Closing the temporary proof accounts could not finish automatically and needs manual review. The cash-out itself is not affected.";
    case "CLEANED":
      return "Temporary proof accounts were closed and their rent returned to the Gas Tank.";
    default:
      return "Temporary proof-account cleanup status is being confirmed.";
  }
}

export function describeUnresolvedCashOut(view: UnresolvedCashOutView): CashOutCleanupLine {
  return {
    reference: view.id.slice(0, 8),
    settlement: describeSettlement(view.settlementState),
    cleanup: describeCleanup(view.cleanupState, view.cleanupAttempts),
    needsAttention: view.cleanupState === "MANUAL_REVIEW"
  };
}

/** Rent that the Archive budget counted as locked and that has not come back yet. */
export function proofRentStillToReturn(lockedLamports: string | undefined, creditedLamports: string | undefined): bigint {
  const pattern = /^(0|[1-9][0-9]*)$/;
  if (!lockedLamports || !pattern.test(lockedLamports)) return 0n;
  const credited = creditedLamports && pattern.test(creditedLamports) ? BigInt(creditedLamports) : 0n;
  const outstanding = BigInt(lockedLamports) - credited;
  return outstanding > 0n ? outstanding : 0n;
}

import type { ClaimEnding, ClaimRunResult, ClaimUnfinishedReason } from "./claim-runner";

/** One message about one section of the page: what happened, in plain words. */
export type ClaimAndCashOutOutcome = {
  state: "success" | "error" | "partial";
  text: string;
  /** A Solana transaction this message is about. It is shown as a link to the Explorer. */
  signature?: string;
};

const UNFINISHED_TEXT: Record<ClaimUnfinishedReason, string> = {
  time_limit: "The Solana network is taking longer than usual to finalize this claim.",
  attempt_limit: "This claim needed more steps than one session allows.",
  rolled_back_repeatedly: "The last attempts could not complete and were rolled back safely.",
  interrupted: "The connection to Paylore kept getting interrupted.",
  busy: "Another payroll operation in this workspace is still running."
};

/**
 * One stable summary of a finished claim run. It says what was paid, what is still open and what
 * to do next, and never leaves "pending" unexplained.
 *
 * `notCommitted` counts allocations that could not even be tried because payroll has not yet
 * finalized their Claim account on Solana.
 */
export function describeClaimRunOutcome(
  result: ClaimRunResult,
  formatAmount: (baseUnits: bigint) => string,
  options: { notCommitted?: number } = {}
): ClaimAndCashOutOutcome {
  const notCommitted = options.notCommitted ?? 0;
  const settled = result.endings.filter((ending): ending is Extract<ClaimEnding, { kind: "settled" }> => ending.kind === "settled");
  const failed = result.endings.filter((ending): ending is Extract<ClaimEnding, { kind: "failed" }> => ending.kind === "failed");
  const unfinished = result.endings.find((ending): ending is Extract<ClaimEnding, { kind: "unfinished" }> => ending.kind === "unfinished");
  const conflict = result.endings.some((ending) => ending.kind === "state_conflict");
  const cleanupPending = settled.some((ending) => ending.cleanupPending);
  const knownAmount = settled.reduce(
    (total, ending) => total + (ending.amountBaseUnits && /^\d+$/.test(ending.amountBaseUnits) ? BigInt(ending.amountBaseUnits) : 0n),
    0n
  );
  const paid = settled.length === 0
    ? ""
    : knownAmount > 0n
      ? `Claimed ${formatAmount(knownAmount)} wrapped USDC from ${settled.length} payroll allocation${settled.length === 1 ? "" : "s"}. It is now pending in your confidential account. `
      : `Claimed ${settled.length} payroll allocation${settled.length === 1 ? "" : "s"}. It is now pending in your confidential account. `;
  const uncommitted = notCommitted > 0
    ? ` ${notCommitted} payroll allocation${notCommitted === 1 ? " cannot" : "s cannot"} be claimed yet because payroll has not finished committing ${notCommitted === 1 ? "it" : "them"} on Solana. Ask a workspace administrator to finish the payroll run.`
    : "";
  const next = settled.length > 0
    ? "Next: check your balances, then apply the pending balance in Step 2."
    : "";

  if (conflict) {
    return {
      state: settled.length > 0 ? "partial" : "error",
      text: `${paid}One allocation is no longer claimable on Solana, so no second transfer was attempted. An administrator needs to review it.${uncommitted}`.trim()
    };
  }
  if (unfinished) {
    return {
      state: "partial",
      text: `${paid}${UNFINISHED_TEXT[unfinished.reason]} Nothing was lost and nothing is paid twice: the claim continues from where it stopped. Select Continue claim when you are ready, or come back later.${uncommitted}`.trim()
    };
  }
  if (failed.length > 0) {
    return {
      state: settled.length > 0 ? "partial" : "error",
      text: `${paid}${failed.length} allocation${failed.length === 1 ? " needs" : "s need"} attention. ${failed[0]!.message}${uncommitted}`.trim()
    };
  }
  if (result.stopped) {
    return {
      state: "partial",
      text: `${paid}You stopped waiting. The claim continues from where it stopped the next time you select Continue claim.${uncommitted}`.trim()
    };
  }
  if (result.endings.length === 0) {
    return {
      state: "partial",
      text: notCommitted > 0
        ? uncommitted.trim()
        : "There is nothing to claim for this wallet right now."
    };
  }
  return {
    state: cleanupPending || notCommitted > 0 ? "partial" : "success",
    text: `${paid}${cleanupPending ? "Paylore is still removing temporary proof accounts; that does not affect your pay. " : ""}${next}${uncommitted}`.trim()
  };
}

/**
 * Pure presentation rules for a contributor's payroll allocations, kept apart
 * from the component so the claim/cash-out surface can be tested without a DOM.
 */
export type ContributorAllocationView = {
  status: string;
  amountBaseUnits: string;
  claimAddress: string | null;
  transactionSignature: string | null;
  /** Recorded once the claim's settlement transaction was submitted. */
  settlementSignature?: string | null;
};

export type AllocationTone = "success" | "partial" | "error" | "neutral";

/** Statuses the claim route can still settle. Anything else is terminal or not payable yet. */
export function isClaimableAllocation(status: string): boolean {
  return status === "unclaimed" || status === "settlement_pending";
}

/**
 * Claimable by status and with a finalized Claim account on Solana, which is what the server needs
 * to settle it. An allocation recorded without one cannot be claimed yet, whatever its status says.
 */
export function canClaimNow(
  allocation: Pick<ContributorAllocationView, "status" | "claimAddress" | "transactionSignature">
): boolean {
  return isClaimableAllocation(allocation.status) && Boolean(allocation.claimAddress && allocation.transactionSignature);
}

/**
 * What a contributor reads for one allocation. The labels follow where the money is, not the
 * server's internal lock: "Ready to claim" (nothing paid), "Claim in progress" (a claim was
 * started and is not finished) and "Claimed" (paid into the confidential account).
 *
 * `claiming` is set while this page is itself carrying the claim, so the row says so even
 * before the server's recorded status catches up.
 */
export function describeContributorAllocation(
  allocation: ContributorAllocationView,
  options: { claiming?: boolean } = {}
): {
  label: string;
  tone: AllocationTone;
  detail: string;
} {
  const claimCreated = Boolean(allocation.claimAddress && allocation.transactionSignature);
  if (options.claiming && isClaimableAllocation(allocation.status) && claimCreated) {
    return {
      label: "Claim in progress",
      tone: "partial",
      detail: "Paylore is claiming this now. Keep this page open. Nothing is paid twice."
    };
  }
  switch (allocation.status) {
    case "draft":
      return {
        label: "Awaiting commitment",
        tone: "neutral",
        detail: "Your administrator has not finished committing this payroll run on Solana yet."
      };
    case "unclaimed":
      return claimCreated
        ? { label: "Ready to claim", tone: "partial", detail: "Not claimed yet. No money has moved." }
        : {
            label: "Awaiting commitment",
            tone: "neutral",
            detail: "No finalized Claim account is recorded yet, so this cannot be claimed."
          };
    case "settlement_pending":
      return {
        label: "Claim in progress",
        tone: "partial",
        detail: allocation.settlementSignature
          ? "A payout transaction was sent and is waiting for the Solana network to finalize it. Select Continue claim and Paylore verifies it. It is never sent twice."
          : "A claim was started but no payout has been sent, so nothing has been paid. Select Continue claim to finish it."
      };
    case "claimed":
      return { label: "Claimed", tone: "success", detail: "Paid into your confidential account" };
    case "recovery_pending":
      return {
        label: "Recovery pending",
        tone: "partial",
        detail: "Your administrator is recovering this allocation."
      };
    case "recovered":
      return { label: "Recovered", tone: "neutral", detail: "Recovered by your organization" };
    case "cancelled":
      return {
        label: "Cancelled",
        tone: "error",
        detail: "This allocation was cancelled and is not payable."
      };
    default:
      return {
        label: allocation.status.replaceAll("_", " "),
        tone: "neutral",
        detail: allocation.status.replaceAll("_", " ")
      };
  }
}

export function summarizeContributorAllocations(
  allocations: ReadonlyArray<Pick<ContributorAllocationView, "status" | "amountBaseUnits">>
): {
  claimableCount: number;
  claimableBaseUnits: bigint;
  settledCount: number;
  settledBaseUnits: bigint;
  recoveredCount: number;
  recoveredBaseUnits: bigint;
} {
  const summary = {
    claimableCount: 0,
    claimableBaseUnits: 0n,
    settledCount: 0,
    settledBaseUnits: 0n,
    recoveredCount: 0,
    recoveredBaseUnits: 0n
  };
  for (const allocation of allocations) {
    if (!/^(0|[1-9][0-9]*)$/.test(allocation.amountBaseUnits)) continue;
    const amount = BigInt(allocation.amountBaseUnits);
    if (isClaimableAllocation(allocation.status)) {
      summary.claimableCount += 1;
      summary.claimableBaseUnits += amount;
    } else if (allocation.status === "claimed") {
      summary.settledCount += 1;
      summary.settledBaseUnits += amount;
    } else if (allocation.status === "recovered") {
      summary.recoveredCount += 1;
      summary.recoveredBaseUnits += amount;
    }
  }
  return summary;
}

export function shortReference(value: string): string {
  return value.length > 20 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

/**
 * Why an amount cannot be submitted yet, or null when it can. Mirrors the
 * checks the withdrawal handler enforces so the contributor sees the reason
 * before pressing the button instead of after a wallet prompt.
 */
export function describeAmountIssue(input: {
  rawAmount: string;
  maxBaseUnits: bigint;
  maxLabel: string;
}): string | null {
  const value = input.rawAmount.trim();
  if (value === "") return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) {
    return "Enter a positive USDC amount with up to six decimal places.";
  }
  const [whole = "0", fraction = ""] = value.split(".");
  const amount = BigInt(whole) * 1_000_000n + BigInt((fraction + "000000").slice(0, 6));
  if (amount <= 0n) return "Enter an amount greater than zero.";
  if (amount > input.maxBaseUnits) return `That is more than your ${input.maxLabel}.`;
  return null;
}

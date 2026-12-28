/**
 * Plain-language presentation rules for the contributor compensation page, kept apart from the
 * component so the wording a contributor reads can be tested without a DOM.
 */
export type BalanceView = {
  availableBalance: bigint;
  pendingBalance: bigint;
  publicBalance: bigint;
};

/** Whole and fractional USDC from base units (six decimals), without trailing zeros. */
export function formatUsdc(baseUnits: bigint): string {
  const whole = baseUnits / 1_000_000n;
  const fraction = (baseUnits % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** Base units for an amount a contributor typed, or a plain explanation of what is wrong with it. */
export function parseUsdc(value: string): bigint {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) {
    throw new Error("Enter a positive USDC amount with up to six decimal places.");
  }
  const [whole = "0", fraction = ""] = value.split(".");
  const amount = BigInt(whole) * 1_000_000n + BigInt((fraction + "000000").slice(0, 6));
  if (amount <= 0n) throw new Error("Enter a positive USDC amount.");
  return amount;
}

export type JourneyStep = {
  id: "waiting" | "pending" | "available" | "public";
  title: string;
  /** The amount, or the instruction to check balances while it is not known. */
  amount: string;
  hint: string;
};

/**
 * The four places a contributor's pay can be, in the order it moves through them. Each amount that
 * needs the wallet to read it stays "Check balances" until the contributor has checked, so an
 * unknown amount is never shown as zero.
 */
export function buildJourney(input: {
  claimableBaseUnits: bigint;
  claimableCount: number;
  balance: BalanceView | null;
}): JourneyStep[] {
  const known = (value: bigint | undefined) =>
    value === undefined ? "Check balances" : `${formatUsdc(value)} wrapped USDC`;
  return [
    {
      id: "waiting",
      title: "Waiting to be claimed",
      amount: `${formatUsdc(input.claimableBaseUnits)} wrapped USDC`,
      hint: input.claimableCount > 0
        ? `${input.claimableCount} payroll allocation${input.claimableCount === 1 ? "" : "s"}. Recorded by payroll, not in your account yet.`
        : "Nothing is waiting for you right now."
    },
    {
      id: "pending",
      title: "Pending in your account",
      amount: known(input.balance?.pendingBalance),
      hint: "Claimed and inside your confidential account. Apply it to make it usable."
    },
    {
      id: "available",
      title: "Available to cash out",
      amount: known(input.balance?.availableBalance),
      hint: "Inside your confidential account and ready to withdraw."
    },
    {
      id: "public",
      title: "Public wrapped USDC",
      amount: known(input.balance?.publicBalance),
      hint: "Withdrawn to your wallet's token account. Visible on Solana. Unwrap it to get Circle USDC."
    }
  ];
}

/** "Claim payroll" to start, "Continue claim" when an earlier attempt was left unfinished. */
export function describeClaimButton(allocations: ReadonlyArray<{ status: string }>): string {
  return allocations.some((allocation) => allocation.status === "settlement_pending")
    ? "Continue claim"
    : "Claim payroll";
}

export type DepartureView = {
  canLeave: boolean;
  tone: "success" | "partial" | "neutral";
  text: string;
};

/**
 * One statement about leaving the workspace, built from everything that decides it. It replaces
 * separate notices that could disagree with each other (one saying leaving is blocked, another
 * that the account is ready to close).
 */
export function describeDeparture(input: {
  hasOpenAllocations: boolean;
  accountReady: boolean;
  balance: BalanceView | null;
}): DepartureView {
  if (input.hasOpenAllocations) {
    return {
      canLeave: false,
      tone: "partial",
      text: "You cannot leave yet. Payroll for your wallet still has an allocation that is not claimed or recovered. Claim any pay that is ready first. If nothing is left to claim, ask a workspace administrator."
    };
  }
  if (!input.accountReady) {
    return {
      canLeave: true,
      tone: "neutral",
      text: "You have no confidential account, so there is nothing to close. Leaving removes your membership."
    };
  }
  if (!input.balance) {
    return {
      canLeave: false,
      tone: "partial",
      text: "Leaving closes your confidential account, and it must be empty first. Select Check balances at the top of this page to see what it holds."
    };
  }
  const { pendingBalance, availableBalance, publicBalance } = input.balance;
  if (pendingBalance === 0n && availableBalance === 0n && publicBalance === 0n) {
    return {
      canLeave: true,
      tone: "success",
      text: "Your confidential account is empty. Leaving closes it and returns its deposit (rent) to your wallet, and removes your membership."
    };
  }
  const holds = [
    pendingBalance > 0n ? `${formatUsdc(pendingBalance)} pending` : null,
    availableBalance > 0n ? `${formatUsdc(availableBalance)} available` : null,
    publicBalance > 0n ? `${formatUsdc(publicBalance)} public` : null
  ].filter((part): part is string => part !== null);
  return {
    canLeave: false,
    tone: "partial",
    text: `You cannot leave yet. Your account still holds ${holds.join(", ")} wrapped USDC. Apply, withdraw and unwrap it all first, because an account must be empty to close.`
  };
}

export type NextStep = {
  id: "claim" | "check_balances" | "apply" | "withdraw" | "unwrap";
  text: string;
};

/**
 * The one thing to do next, in the order the steps run on the page. Null when everything is done,
 * so the page never nags a contributor who has nothing left to do.
 */
export function describeNextStep(input: {
  claimableCount: number;
  claimableBaseUnits: bigint;
  accountReady: boolean;
  balance: BalanceView | null;
  unwrapAvailable: boolean;
}): NextStep | null {
  if (input.claimableCount > 0) {
    return {
      id: "claim",
      text: `Next: claim your payroll in Step 1. ${formatUsdc(input.claimableBaseUnits)} wrapped USDC is waiting for you.`
    };
  }
  if (!input.accountReady) return null;
  if (!input.balance) {
    return { id: "check_balances", text: "Next: select Check balances to see where your money is." };
  }
  if (input.balance.pendingBalance > 0n) {
    return {
      id: "apply",
      text: `Next: ${formatUsdc(input.balance.pendingBalance)} wrapped USDC is pending in your account. Apply it in Step 2 to make it available.`
    };
  }
  if (input.balance.availableBalance > 0n) {
    return {
      id: "withdraw",
      text: `Next: ${formatUsdc(input.balance.availableBalance)} wrapped USDC is available. Withdraw it in Step 3.`
    };
  }
  if (input.balance.publicBalance > 0n && input.unwrapAvailable) {
    return {
      id: "unwrap",
      text: `You hold ${formatUsdc(input.balance.publicBalance)} public wrapped USDC. In Step 3 you can unwrap it to Circle USDC.`
    };
  }
  return null;
}

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  push: vi.fn()
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh, push: mocks.push })
}));
vi.mock("./authenticated-wallet", () => ({ findAuthenticatedWallet: vi.fn() }));
vi.mock("./claim-and-cash-out-setup", () => ({ ensureClaimAndCashOutAccount: vi.fn() }));
vi.mock("./confidential-balance-policy", () => ({
  assertConfidentialWithdrawalAvailable: vi.fn()
}));
vi.mock("./confidential-account-transaction", () => ({
  applyConfidentialPendingBalance: vi.fn(),
  closeConfidentialAccount: vi.fn(),
  getConfidentialBalances: vi.fn(),
  setupConfidentialAccount: vi.fn(),
  unwrapWrappedUsdcToCircleUsdc: vi.fn(),
  verifyWrappedUsdcUnwrapCompatibility: vi.fn(),
  withdrawConfidentialBalance: vi.fn()
}));

import { ContributorCompensation } from "./ContributorCompensation";
import type { ComponentProps } from "react";

type Props = ComponentProps<typeof ContributorCompensation>;

const baseProps: Props = {
  workspaceId: "workspace-a",
  walletAddress: "contributor-wallet-a",
  mint: "wrapped-usdc-mint",
  circleMint: "circle-usdc-mint",
  tokenWrapProgramId: "token-wrap-program",
  tokenWrapUnwrapEnabled: false,
  account: {
    ownerWalletAddress: "contributor-wallet-a",
    tokenAccountAddress: "confidential-account-a",
    status: "ready",
    setupTransactionSignature: null,
    closeTransactionSignature: null
  },
  allocations: [
    {
      id: "allocation-unclaimed",
      runId: "run-unclaimed",
      runCreatedAt: "2026-10-01T00:00:00.000Z",
      amountBaseUnits: "1250000",
      status: "unclaimed",
      claimAddress: "claim-pda-unclaimed",
      transactionSignature: "claim-creation-unclaimed",
      claimedAt: null,
      recoveredAt: null,
      settlementSignature: null
    },
    {
      id: "allocation-pending",
      runId: "run-pending",
      runCreatedAt: "2026-10-02T00:00:00.000Z",
      amountBaseUnits: "2000000",
      status: "settlement_pending",
      claimAddress: "claim-pda-pending",
      transactionSignature: "claim-creation-pending",
      claimedAt: null,
      recoveredAt: null,
      settlementSignature: "settlement-pending-signature"
    },
    {
      id: "allocation-claimed",
      runId: "run-claimed",
      runCreatedAt: "2026-10-03T00:00:00.000Z",
      amountBaseUnits: "3000000",
      status: "claimed",
      claimAddress: "claim-pda-claimed",
      transactionSignature: "claim-creation-claimed",
      claimedAt: "2026-10-03T12:00:00.000Z",
      recoveredAt: null,
      settlementSignature: "finalized-settlement-signature"
    },
    {
      id: "allocation-recovered",
      runId: "run-recovered",
      runCreatedAt: "2026-10-04T00:00:00.000Z",
      amountBaseUnits: "4000000",
      status: "recovered",
      claimAddress: "claim-pda-recovered",
      transactionSignature: "claim-creation-recovered",
      claimedAt: null,
      recoveredAt: "2026-10-04T12:00:00.000Z",
      settlementSignature: null
    }
  ],
  hasOpenAllocations: true,
  offboardingRequested: true
};

function render(props: Props = baseProps): string {
  return renderToStaticMarkup(createElement(ContributorCompensation, props));
}

/** The Apply, Claim and Leave buttons are found by their text, whatever order React writes attributes in. */
function button(html: string, label: string): { found: boolean; disabled: boolean } {
  const match = html.match(new RegExp(`<button\\b([^>]*)>\\s*${label}\\s*</button>`));
  return { found: Boolean(match), disabled: Boolean(match && /\bdisabled=""/.test(match[1]!)) };
}

function orderOf(html: string, parts: string[]): number[] {
  return parts.map((part) => html.indexOf(part));
}

describe("ContributorCompensation rendered settlement states", () => {
  it("renders entitled, in-progress, claimed, and recovered outcomes distinctly", () => {
    const html = render();

    expect(html).toContain("Ready to claim");
    expect(html).toContain("Not claimed yet. No money has moved.");
    expect(html).toContain("Claim in progress");
    expect(html).toContain("settlement-pending-signature");
    expect(html).toContain("Claimed");
    expect(html).toContain("finalized-settlement-signature");
    expect(html).toContain("Recovered");
    expect(html).toContain("is a promise of pay, not a payment.");
    expect(html).toContain("Your workspace administrator asked you to review leaving this workspace.");
  });

  it("never shows the internal lock name or tells the contributor to claim again", () => {
    const html = render();

    expect(html).not.toContain("Settlement pending");
    expect(html).not.toMatch(/claim again/i);
    expect(html).not.toContain("Claim PDA");
  });

  it("renders confidential balances as unknown until the contributor has checked them", () => {
    const html = render();

    expect(html).toContain('data-testid="money-journey"');
    for (const title of [
      "Waiting to be claimed",
      "Pending in your account",
      "Available to cash out",
      "Public wrapped USDC"
    ]) {
      expect(html).toContain(title);
    }
    expect(html).toContain("Check balances");
    expect(html).not.toContain("0 wrapped USDC");
  });

  it("lists the four places in the order money moves through them", () => {
    const [waiting, pending, available, publicBalance] = orderOf(render(), [
      "Waiting to be claimed", "Pending in your account", "Available to cash out", "Public wrapped USDC"
    ]);
    expect(waiting).toBeGreaterThan(-1);
    expect(pending).toBeGreaterThan(waiting!);
    expect(available).toBeGreaterThan(pending!);
    expect(publicBalance).toBeGreaterThan(available!);
  });

  it("separates claiming from cashing out into their own steps, in order", () => {
    const html = render();
    const positions = orderOf(html, [
      "Where your money is",
      "Claim your payroll",
      "Make your balance available",
      "Cash out",
      "Payroll history",
      "Leave this workspace"
    ]);
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    for (const step of ["Step 1", "Step 2", "Step 3"]) expect(html).toContain(step);
    // The old single button that only claimed, yet was named as if it also paid out.
    expect(html).not.toContain("Claim &amp; Cash Out");
    expect(html).not.toContain("Claim & Cash Out");
  });

  it("starts each action's message inside its own section instead of one floating box", () => {
    const html = render();

    expect(html).not.toContain("contributor-compensation__status");
    for (const testId of [
      "claim-and-cash-out-outcome",
      "balances-status",
      "apply-status",
      "withdraw-status",
      "unwrap-status",
      "departure-status"
    ]) {
      // No message exists before an action runs, so no status box is drawn anywhere.
      expect(html).not.toContain(`data-testid="${testId}"`);
    }
    expect(html).not.toContain("Dismiss");
  });

  it("offers Continue claim while an earlier attempt is unfinished, and Claim payroll otherwise", () => {
    const unfinished = render();
    expect(button(unfinished, "Continue claim")).toEqual({ found: true, disabled: false });
    expect(button(unfinished, "Claim payroll").found).toBe(false);

    const [unclaimed, , claimed] = baseProps.allocations;
    const fresh = render({ ...baseProps, allocations: [unclaimed!, claimed!] });
    expect(button(fresh, "Claim payroll")).toEqual({ found: true, disabled: false });
    expect(button(fresh, "Continue claim").found).toBe(false);
  });

  it("renders only the allocations supplied for the signed-in contributor", () => {
    const ownAllocation = baseProps.allocations[0]!;
    const html = render({ ...baseProps, allocations: [ownAllocation] });

    expect(html).toContain("run-unclaimed");
    expect(html).toContain("claim-pda-unclaimed");
    expect(html).not.toContain("run-pending");
    expect(html).not.toContain("claim-pda-pending");
    expect(html).not.toContain("finalized-settlement-signature");
  });

  it("explains when confidential account setup is blocked by missing mint configuration", () => {
    const html = render({ ...baseProps, mint: null });

    expect(html).toContain("Confidential account setup is unavailable because the wrapped-USDC mint is not configured.");
    expect(html).toContain("No account setup or claim transaction can be submitted.");
    expect(button(html, "Continue claim").disabled).toBe(true);
  });

  it("summarizes ready, claimed and recovered amounts separately", () => {
    const html = render();

    expect(html).toContain('data-testid="payroll-summary"');
    // 1.25 unclaimed + 2 in progress are still to claim; 3 claimed; 4 recovered.
    expect(html).toContain("3.25 wrapped USDC<small>2 allocation(s)</small>");
    expect(html).toContain("3 wrapped USDC<small>1 allocation(s)</small>");
    expect(html).toContain("4 wrapped USDC<small>1 allocation(s)</small>");
    expect(html).toContain("<dt>Ready to claim</dt>");
    expect(html).toContain("<dt>Claimed</dt>");
    expect(html).toContain("<dt>Recovered by your organization</dt>");
  });

  it("links references to the Solana Explorer while keeping the full value", () => {
    const html = render();

    expect(html).toContain("explorer.solana.com/tx/finalized-settlement-signature");
    expect(html).toContain("explorer.solana.com/address/claim-pda-unclaimed");
    expect(html).toContain('title="finalized-settlement-signature"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("shows how the account was set up when its setup transaction is recorded", () => {
    const html = render({
      ...baseProps,
      account: { ...baseProps.account!, setupTransactionSignature: "setup-transaction-signature" }
    });

    expect(html).toContain("explorer.solana.com/tx/setup-transaction-signature");
    expect(html).toContain("explorer.solana.com/address/confidential-account-a");
    expect(html).toContain('data-testid="account-status">Ready<');
  });

  it("offers no claim action when nothing is claimable, even if other allocations exist", () => {
    const [unclaimed] = baseProps.allocations;
    const html = render({
      ...baseProps,
      allocations: [
        { ...unclaimed!, id: "allocation-cancelled", status: "cancelled" },
        { ...unclaimed!, id: "allocation-claimed-only", status: "claimed" }
      ]
    });

    expect(html).toContain("Cancelled");
    expect(html).toContain("This allocation was cancelled and is not payable.");
    expect(html).toContain("Nothing is waiting to be claimed.");
    expect(button(html, "Claim payroll").found).toBe(false);
    expect(button(html, "Continue claim").found).toBe(false);
  });

  it("explains an allocation payroll has not committed on Solana yet, and never offers to claim it", () => {
    const [unclaimed] = baseProps.allocations;
    const html = render({
      ...baseProps,
      allocations: [{ ...unclaimed!, claimAddress: null, transactionSignature: null }]
    });

    expect(html).toContain('data-testid="not-committed-notice"');
    expect(html).toContain("1 payroll allocation cannot be claimed yet because payroll has not finished committing it on Solana.");
    expect(html).toContain("Awaiting commitment");
    expect(button(html, "Claim payroll").found).toBe(false);
    // Not counted as waiting for the contributor, so the overview never promises money that cannot be claimed.
    expect(html).toContain("Nothing is waiting for you right now.");
    expect(html).not.toContain("1.25 wrapped USDC<small>");
  });

  it("explains why withdrawal and unwrap are unavailable until balances are checked", () => {
    const html = render();

    expect(html).toContain("Check your balances to see what you can withdraw.");
    expect(html).toContain("Check your balances to see your public wrapped-USDC balance.");
  });

  it("keeps Apply off until a balance check shows something pending", () => {
    const html = render();

    expect(button(html, "Apply pending balance")).toEqual({ found: true, disabled: true });
    expect(html).toContain("Select Check balances first, so Paylore knows what is pending.");
    expect(html).toContain("The workspace Gas Tank pays the network fee. If it cannot, you are asked before your own wallet is used.");
  });

  it("does not offer a claim action when no allocation is present", () => {
    const html = render({ ...baseProps, allocations: [], hasOpenAllocations: false });

    expect(html).toContain("No payroll allocations yet");
    expect(html).toContain("When your workspace administrator records payroll for your wallet");
    expect(html).toContain("workspace-empty-state");
    expect(html).toContain("No payroll has been recorded for your wallet yet.");
    expect(button(html, "Claim payroll").found).toBe(false);
  });

  it("tells a contributor with no account that claiming creates it, and keeps cashing out closed", () => {
    const html = render({ ...baseProps, account: null });

    expect(html).toContain("Account not set up yet");
    expect(html).toContain('data-testid="account-status">Not set up yet<');
    expect(html).toContain("Created automatically when you first claim");
    expect(html).toContain("The first claim also creates your confidential account.");
    expect(html).toContain("Cashing out opens after your confidential account exists.");
    expect(button(html, "Check balances").found).toBe(false);
    expect(button(html, "Apply pending balance").disabled).toBe(true);
    expect(html).not.toContain("Withdraw wrapped USDC");
  });

  it("says what to do next, following the steps in order", () => {
    expect(render()).toContain('data-testid="next-step"');
    expect(render()).toContain("Next: claim your payroll in Step 1.");
    const [, , claimed] = baseProps.allocations;
    const done = render({ ...baseProps, allocations: [claimed!], hasOpenAllocations: false });
    expect(done).toContain("Next: select Check balances to see where your money is.");
  });
});

describe("ContributorCompensation leaving the workspace", () => {
  it("gives one statement, and blocks leaving while payroll is unresolved", () => {
    const html = render();

    expect(html.match(/data-testid="departure-summary"/g)).toHaveLength(1);
    expect(html).toContain("You cannot leave yet. Payroll for your wallet still has an allocation that is not claimed or recovered.");
    expect(button(html, "Acknowledge &amp; Leave Workspace")).toEqual({ found: true, disabled: true });
    expect(html).not.toContain("Workspace departure is unavailable while a qualifying compensation");
    expect(html).not.toContain("This account cannot be closed yet.");
  });

  it("asks for a balance check before an account can be judged empty", () => {
    const html = render({ ...baseProps, hasOpenAllocations: false });

    expect(html).toContain("Leaving closes your confidential account, and it must be empty first.");
    expect(button(html, "Acknowledge &amp; Leave Workspace").disabled).toBe(true);
  });

  it("lets a contributor with no account leave, with nothing to close", () => {
    const html = render({ ...baseProps, account: null, hasOpenAllocations: false });

    expect(html).toContain("You have no confidential account, so there is nothing to close.");
    expect(button(html, "Acknowledge &amp; Leave Workspace")).toEqual({ found: true, disabled: false });
  });
});

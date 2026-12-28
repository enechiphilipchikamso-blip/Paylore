import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { describeClaimRunOutcome } from "./claim-and-cash-out-outcome";
import { ClaimAndCashOutStatus } from "./claim-and-cash-out-status";
import type { ClaimRunResult } from "./claim-runner";

const usdc = (baseUnits: bigint) => (Number(baseUnits) / 1_000_000).toString();

function renderRun(result: ClaimRunResult, props: { testId?: string; onDismiss?: () => void } = {}): string {
  return renderToStaticMarkup(createElement(ClaimAndCashOutStatus, {
    message: describeClaimRunOutcome(result, usdc),
    ...props
  }));
}

describe("rendered claim outcome status", () => {
  it("renders a finished claim as a status, not an alert", () => {
    const markup = renderRun({
      endings: [{ kind: "settled", allocationId: "a", amountBaseUnits: "2000000", cleanupPending: false }],
      stopped: false
    });

    expect(markup).toContain('data-state="success"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('data-testid="claim-and-cash-out-outcome"');
    expect(markup).toContain("Claimed 2 wrapped USDC from 1 payroll allocation.");
  });

  it("renders an unfinished claim as partial and never as success", () => {
    const markup = renderRun({
      endings: [{ kind: "unfinished", allocationId: "a", reason: "time_limit" }],
      stopped: false
    });

    expect(markup).toContain('data-state="partial"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Nothing was lost and nothing is paid twice");
    expect(markup).not.toContain('data-state="success"');
  });

  it("renders leftover proof accounts as partial", () => {
    const markup = renderRun({
      endings: [{ kind: "settled", allocationId: "a", amountBaseUnits: "1000000", cleanupPending: true }],
      stopped: false
    });

    expect(markup).toContain('data-state="partial"');
    expect(markup).toContain("temporary proof accounts");
    expect(markup).not.toContain('data-state="success"');
  });

  it("renders a failed claim as an alert and does not overstate success", () => {
    const markup = renderRun({
      endings: [{ kind: "failed", allocationId: "a", message: "The workspace Gas Tank has no SOL." }],
      stopped: false
    });

    expect(markup).toContain('data-state="error"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("1 allocation needs attention.");
    expect(markup).not.toContain("Claimed ");
  });

  it("renders a Claim PDA conflict as an actionable alert", () => {
    const markup = renderRun({ endings: [{ kind: "state_conflict", allocationId: "a" }], stopped: false });

    expect(markup).toContain('data-state="error"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("no second transfer was attempted");
    expect(markup).toContain("An administrator needs to review it.");
  });

  it("lets each section name its own status box", () => {
    const markup = renderRun(
      { endings: [], stopped: true },
      { testId: "apply-status" }
    );
    expect(markup).toContain('data-testid="apply-status"');
    expect(markup).not.toContain('data-testid="claim-and-cash-out-outcome"');
  });

  it("offers Dismiss only when the section says it can be cleared", () => {
    const result: ClaimRunResult = { endings: [], stopped: true };
    expect(renderRun(result)).not.toContain("Dismiss");
    const markup = renderRun(result, { onDismiss: () => undefined });
    expect(markup).toContain("Dismiss");
    expect(markup).toContain('type="button"');
  });

  it("links a transaction the message is about to the Solana Explorer, keeping the full value", () => {
    const signature = "5".repeat(88);
    const markup = renderToStaticMarkup(createElement(ClaimAndCashOutStatus, {
      message: { state: "success", text: "Done.", signature }
    }));
    expect(markup).toContain(`explorer.solana.com/tx/${signature}`);
    expect(markup).toContain(`title="${signature}"`);
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain("55555555…55555555");
    expect(renderToStaticMarkup(createElement(ClaimAndCashOutStatus, {
      message: { state: "success", text: "Done." }
    }))).not.toContain("Transaction:");
  });

  it("renders no status surface before an outcome exists", () => {
    const markup = renderToStaticMarkup(createElement(ClaimAndCashOutStatus, { message: null }));
    expect(markup).toBe("");
  });
});

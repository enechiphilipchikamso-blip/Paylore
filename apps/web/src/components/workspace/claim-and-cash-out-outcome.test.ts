import { describe, expect, it } from "vitest";
import { describeClaimRunOutcome } from "./claim-and-cash-out-outcome";
import type { ClaimEnding } from "./claim-runner";

const usdc = (baseUnits: bigint) => (Number(baseUnits) / 1_000_000).toString();
const settled = (amountBaseUnits: string | null = "10000000", cleanupPending = false): ClaimEnding => ({
  kind: "settled", allocationId: "a", amountBaseUnits, cleanupPending
});

describe("describeClaimRunOutcome", () => {
  it("says what was claimed and what comes next", () => {
    const outcome = describeClaimRunOutcome({ endings: [settled()], stopped: false }, usdc);
    expect(outcome.state).toBe("success");
    expect(outcome.text).toBe(
      "Claimed 10 wrapped USDC from 1 payroll allocation. It is now pending in your confidential account. Next: check your balances, then apply the pending balance in Step 2."
    );
  });

  it("adds the amounts of every claimed allocation and pluralizes", () => {
    const outcome = describeClaimRunOutcome({
      endings: [settled("1250000"), { ...settled("2000000"), allocationId: "b" }],
      stopped: false
    }, usdc);
    expect(outcome.text).toContain("Claimed 3.25 wrapped USDC from 2 payroll allocations.");
  });

  it("still reports a claim whose amount the server did not state", () => {
    const outcome = describeClaimRunOutcome({ endings: [settled(null)], stopped: false }, usdc);
    expect(outcome.state).toBe("success");
    expect(outcome.text).toContain("Claimed 1 payroll allocation. It is now pending in your confidential account.");
  });

  it("explains an unfinished claim once, as safe and resumable", () => {
    const outcome = describeClaimRunOutcome({
      endings: [{ kind: "unfinished", allocationId: "a", reason: "time_limit" }],
      stopped: false
    }, usdc);
    expect(outcome.state).toBe("partial");
    expect(outcome.text).toContain("taking longer than usual");
    expect(outcome.text).toContain("Nothing was lost and nothing is paid twice");
    expect(outcome.text).toContain("Continue claim");
  });

  it("gives every unfinished reason its own explanation", () => {
    const texts = (["time_limit", "attempt_limit", "rolled_back_repeatedly", "interrupted", "busy"] as const).map((reason) =>
      describeClaimRunOutcome({ endings: [{ kind: "unfinished", allocationId: "a", reason }], stopped: false }, usdc).text
    );
    expect(new Set(texts).size).toBe(5);
    for (const text of texts) expect(text).not.toMatch(/select claim again|claim again/i);
  });

  it("keeps what was paid visible when a later allocation fails", () => {
    const outcome = describeClaimRunOutcome({
      endings: [settled("1000000"), { kind: "failed", allocationId: "b", message: "Reason." }],
      stopped: false
    }, usdc);
    expect(outcome.state).toBe("partial");
    expect(outcome.text).toContain("Claimed 1 wrapped USDC");
    expect(outcome.text).toContain("1 allocation needs attention. Reason.");
  });

  it("reports a failure with nothing paid as an error", () => {
    const outcome = describeClaimRunOutcome({
      endings: [{ kind: "failed", allocationId: "a", message: "The Gas Tank needs SOL." }],
      stopped: false
    }, usdc);
    expect(outcome).toEqual({ state: "error", text: "1 allocation needs attention. The Gas Tank needs SOL." });
  });

  it("reports a conflict as needing an administrator, with no second transfer", () => {
    const outcome = describeClaimRunOutcome({ endings: [{ kind: "state_conflict", allocationId: "a" }], stopped: false }, usdc);
    expect(outcome.state).toBe("error");
    expect(outcome.text).toContain("no second transfer was attempted");
  });

  it("describes a run the contributor stopped", () => {
    const outcome = describeClaimRunOutcome({ endings: [], stopped: true }, usdc);
    expect(outcome.state).toBe("partial");
    expect(outcome.text).toContain("You stopped waiting");
  });

  it("does not call a claim with leftover proof accounts a clean success", () => {
    const outcome = describeClaimRunOutcome({ endings: [settled("1000000", true)], stopped: false }, usdc);
    expect(outcome.state).toBe("partial");
    expect(outcome.text).toContain("temporary proof accounts");
  });

  it("says plainly when there was nothing to claim", () => {
    expect(describeClaimRunOutcome({ endings: [], stopped: false }, usdc)).toEqual({
      state: "partial",
      text: "There is nothing to claim for this wallet right now."
    });
  });

  it("explains allocations that payroll has not committed on Solana yet, alone or beside a claim", () => {
    const alone = describeClaimRunOutcome({ endings: [], stopped: false }, usdc, { notCommitted: 2 });
    expect(alone.state).toBe("partial");
    expect(alone.text).toContain("2 payroll allocations cannot be claimed yet");
    expect(alone.text).toContain("Ask a workspace administrator");

    const beside = describeClaimRunOutcome({ endings: [settled()], stopped: false }, usdc, { notCommitted: 1 });
    expect(beside.state).toBe("partial");
    expect(beside.text).toContain("Claimed 10 wrapped USDC");
    expect(beside.text).toContain("1 payroll allocation cannot be claimed yet because payroll has not finished committing it");
  });

  it("never tells the contributor to press a button that no longer exists", () => {
    const texts = [
      describeClaimRunOutcome({ endings: [settled()], stopped: false }, usdc).text,
      describeClaimRunOutcome({ endings: [{ kind: "unfinished", allocationId: "a", reason: "busy" }], stopped: false }, usdc).text,
      describeClaimRunOutcome({ endings: [], stopped: true }, usdc).text
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/Claim & Cash Out|Claim &amp; Cash Out/);
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  canClaimNow,
  describeAmountIssue,
  describeContributorAllocation,
  isClaimableAllocation,
  shortReference,
  summarizeContributorAllocations
} from "./contributor-allocation-view";

const created = { claimAddress: "claim-pda", transactionSignature: "creation-signature" };

describe("contributor allocation presentation", () => {
  it("treats only unclaimed and settlement-pending allocations as claimable", () => {
    expect(isClaimableAllocation("unclaimed")).toBe(true);
    expect(isClaimableAllocation("settlement_pending")).toBe(true);
    for (const status of ["claimed", "recovered", "cancelled", "draft", "recovery_pending"]) {
      expect(isClaimableAllocation(status)).toBe(false);
    }
  });

  it("can claim now only when the status allows it and a finalized Claim account is recorded", () => {
    expect(canClaimNow({ status: "unclaimed", ...created })).toBe(true);
    expect(canClaimNow({ status: "settlement_pending", ...created })).toBe(true);
    expect(canClaimNow({ status: "unclaimed", claimAddress: null, transactionSignature: null })).toBe(false);
    expect(canClaimNow({ status: "unclaimed", claimAddress: "claim-pda", transactionSignature: null })).toBe(false);
    expect(canClaimNow({ status: "claimed", ...created })).toBe(false);
  });

  it("labels every status distinctly instead of calling everything unclaimed", () => {
    const view = (status: string, extra = created) =>
      describeContributorAllocation({ status, amountBaseUnits: "1", ...extra });
    expect(view("unclaimed")).toMatchObject({
      label: "Ready to claim",
      tone: "partial",
      detail: "Not claimed yet. No money has moved."
    });
    expect(view("settlement_pending").label).toBe("Claim in progress");
    expect(view("settlement_pending").detail).toContain("no payout has been sent");
    expect(view("settlement_pending").detail).toContain("Continue claim");
    expect(describeContributorAllocation({
      status: "settlement_pending", amountBaseUnits: "1", claimAddress: "claim", transactionSignature: "tx",
      settlementSignature: "settlement-tx"
    }).detail).toContain("waiting for the Solana network to finalize");
    expect(view("claimed")).toMatchObject({ label: "Claimed", tone: "success" });
    expect(view("recovered").label).toBe("Recovered");
    expect(view("recovery_pending").label).toBe("Recovery pending");
    expect(view("cancelled")).toMatchObject({ label: "Cancelled", tone: "error" });
    expect(view("draft").label).toBe("Awaiting commitment");
    expect(view("some_new_state").label).toBe("some new state");
  });

  it("never tells a contributor to 'claim again' or shows the internal 'settlement pending' wording", () => {
    for (const status of ["unclaimed", "settlement_pending", "claimed", "recovered", "recovery_pending", "cancelled", "draft"]) {
      for (const settlementSignature of [null, "settlement-tx"]) {
        const text = JSON.stringify(describeContributorAllocation({
          status, amountBaseUnits: "1", ...created, settlementSignature
        }));
        expect(text).not.toMatch(/claim again|settlement pending|select claim\b/i);
      }
    }
  });

  it("says a claim is in progress for rows this page is claiming right now", () => {
    const claiming = (status: string) => describeContributorAllocation(
      { status, amountBaseUnits: "1", ...created },
      { claiming: true }
    );
    expect(claiming("unclaimed")).toMatchObject({ label: "Claim in progress", tone: "partial" });
    expect(claiming("settlement_pending").label).toBe("Claim in progress");
    expect(claiming("unclaimed").detail).toContain("Keep this page open");
    // Only rows that can still be claimed change; a finished row stays as the server recorded it.
    expect(claiming("claimed").label).toBe("Claimed");
    expect(describeContributorAllocation(
      { status: "unclaimed", amountBaseUnits: "1", claimAddress: null, transactionSignature: null },
      { claiming: true }
    ).label).toBe("Awaiting commitment");
  });

  it("does not call an allocation ready to claim before its Claim account is recorded", () => {
    expect(describeContributorAllocation({
      status: "unclaimed", amountBaseUnits: "1", claimAddress: null, transactionSignature: null
    })).toMatchObject({ label: "Awaiting commitment", tone: "neutral" });
  });

  it("totals claimable, settled and recovered amounts without mixing them", () => {
    expect(summarizeContributorAllocations([
      { status: "unclaimed", amountBaseUnits: "1250000" },
      { status: "settlement_pending", amountBaseUnits: "2000000" },
      { status: "claimed", amountBaseUnits: "3000000" },
      { status: "recovered", amountBaseUnits: "4000000" },
      { status: "cancelled", amountBaseUnits: "5000000" },
      { status: "unclaimed", amountBaseUnits: "not-a-number" }
    ])).toEqual({
      claimableCount: 2, claimableBaseUnits: 3_250_000n,
      settledCount: 1, settledBaseUnits: 3_000_000n,
      recoveredCount: 1, recoveredBaseUnits: 4_000_000n
    });
  });

  it("shortens long references and leaves short ones intact", () => {
    expect(shortReference("short")).toBe("short");
    expect(shortReference("A".repeat(10) + "B".repeat(30))).toBe("AAAAAAAA…BBBBBBBB");
  });

  it("explains an amount that cannot be submitted before any wallet prompt", () => {
    const base = { maxBaseUnits: 1_500_000n, maxLabel: "available balance (1.5 wrapped USDC)" };
    expect(describeAmountIssue({ ...base, rawAmount: "" })).toBeNull();
    expect(describeAmountIssue({ ...base, rawAmount: "1.5" })).toBeNull();
    expect(describeAmountIssue({ ...base, rawAmount: "0" })).toMatch(/greater than zero/);
    expect(describeAmountIssue({ ...base, rawAmount: "-1" })).toMatch(/six decimal places/);
    expect(describeAmountIssue({ ...base, rawAmount: "1.1234567" })).toMatch(/six decimal places/);
    expect(describeAmountIssue({ ...base, rawAmount: "1.500001" })).toMatch(/more than your available balance/);
  });
});

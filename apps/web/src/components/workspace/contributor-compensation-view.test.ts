import { describe, expect, it } from "vitest";
import {
  buildJourney,
  describeClaimButton,
  describeDeparture,
  describeNextStep,
  formatUsdc,
  parseUsdc,
  type BalanceView
} from "./contributor-compensation-view";

const empty: BalanceView = { pendingBalance: 0n, availableBalance: 0n, publicBalance: 0n };

describe("amounts", () => {
  it("formats base units without trailing zeros", () => {
    expect(formatUsdc(0n)).toBe("0");
    expect(formatUsdc(10_000_000n)).toBe("10");
    expect(formatUsdc(3_250_000n)).toBe("3.25");
    expect(formatUsdc(1n)).toBe("0.000001");
  });

  it("parses what a contributor types and refuses anything else", () => {
    expect(parseUsdc("10")).toBe(10_000_000n);
    expect(parseUsdc("0.5")).toBe(500_000n);
    expect(parseUsdc("1.123456")).toBe(1_123_456n);
    expect(() => parseUsdc("0")).toThrow("Enter a positive USDC amount.");
    expect(() => parseUsdc("-1")).toThrow("up to six decimal places");
    expect(() => parseUsdc("1.1234567")).toThrow("up to six decimal places");
    expect(() => parseUsdc("abc")).toThrow("up to six decimal places");
    expect(() => parseUsdc("")).toThrow("up to six decimal places");
  });
});

describe("where the money is", () => {
  it("lists the four places in the order pay moves through them", () => {
    const journey = buildJourney({ claimableBaseUnits: 10_000_000n, claimableCount: 1, balance: null });
    expect(journey.map((step) => step.id)).toEqual(["waiting", "pending", "available", "public"]);
    expect(journey.map((step) => step.title)).toEqual([
      "Waiting to be claimed",
      "Pending in your account",
      "Available to cash out",
      "Public wrapped USDC"
    ]);
  });

  it("shows what payroll recorded, and never invents a balance it has not read", () => {
    const journey = buildJourney({ claimableBaseUnits: 10_000_000n, claimableCount: 1, balance: null });
    expect(journey[0]).toMatchObject({ amount: "10 wrapped USDC" });
    expect(journey[0]!.hint).toContain("1 payroll allocation.");
    for (const step of journey.slice(1)) {
      expect(step.amount).toBe("Check balances");
      expect(step.amount).not.toContain("0 wrapped USDC");
    }
  });

  it("shows zero only once the balances were actually read", () => {
    const journey = buildJourney({ claimableBaseUnits: 0n, claimableCount: 0, balance: empty });
    expect(journey.map((step) => step.amount)).toEqual([
      "0 wrapped USDC", "0 wrapped USDC", "0 wrapped USDC", "0 wrapped USDC"
    ]);
    expect(journey[0]!.hint).toBe("Nothing is waiting for you right now.");
  });

  it("puts each read amount in its own place", () => {
    const journey = buildJourney({
      claimableBaseUnits: 0n,
      claimableCount: 0,
      balance: { pendingBalance: 10_000_000n, availableBalance: 2_500_000n, publicBalance: 1n }
    });
    expect(journey.find((step) => step.id === "pending")!.amount).toBe("10 wrapped USDC");
    expect(journey.find((step) => step.id === "available")!.amount).toBe("2.5 wrapped USDC");
    expect(journey.find((step) => step.id === "public")!.amount).toBe("0.000001 wrapped USDC");
  });

  it("pluralizes the number of allocations waiting", () => {
    const journey = buildJourney({ claimableBaseUnits: 3_250_000n, claimableCount: 2, balance: null });
    expect(journey[0]!.hint).toContain("2 payroll allocations.");
  });
});

describe("claim button", () => {
  it("starts a claim, or continues one that was left unfinished", () => {
    expect(describeClaimButton([{ status: "unclaimed" }])).toBe("Claim payroll");
    expect(describeClaimButton([{ status: "unclaimed" }, { status: "settlement_pending" }])).toBe("Continue claim");
    expect(describeClaimButton([])).toBe("Claim payroll");
  });
});

describe("leaving the workspace", () => {
  it("cannot be done while payroll still has an unresolved allocation, whatever the account holds", () => {
    for (const balance of [null, empty]) {
      for (const accountReady of [true, false]) {
        const view = describeDeparture({ hasOpenAllocations: true, accountReady, balance });
        expect(view.canLeave).toBe(false);
        expect(view.text).toContain("not claimed or recovered");
      }
    }
  });

  it("has nothing to close when no account was ever set up", () => {
    const view = describeDeparture({ hasOpenAllocations: false, accountReady: false, balance: null });
    expect(view.canLeave).toBe(true);
    expect(view.text).toContain("nothing to close");
  });

  it("asks for a balance check before an account can be judged empty", () => {
    const view = describeDeparture({ hasOpenAllocations: false, accountReady: true, balance: null });
    expect(view.canLeave).toBe(false);
    expect(view.text).toContain("Check balances");
  });

  it("allows leaving once every balance was read and is zero, and says the deposit comes back", () => {
    const view = describeDeparture({ hasOpenAllocations: false, accountReady: true, balance: empty });
    expect(view).toMatchObject({ canLeave: true, tone: "success" });
    expect(view.text).toContain("returns its deposit");
  });

  it("lists exactly what still sits in the account, and blocks leaving", () => {
    const view = describeDeparture({
      hasOpenAllocations: false,
      accountReady: true,
      balance: { pendingBalance: 10_000_000n, availableBalance: 0n, publicBalance: 2_500_000n }
    });
    expect(view.canLeave).toBe(false);
    expect(view.text).toContain("10 pending, 2.5 public wrapped USDC");
    expect(view.text).not.toContain("available");
  });

  it("blocks leaving for any single non-zero balance", () => {
    for (const balance of [
      { ...empty, pendingBalance: 1n },
      { ...empty, availableBalance: 1n },
      { ...empty, publicBalance: 1n }
    ]) {
      expect(describeDeparture({ hasOpenAllocations: false, accountReady: true, balance }).canLeave).toBe(false);
    }
  });

  it("matches the rule the Leave button always enforced", () => {
    // busy || hasOpenAllocations || (ready && (!balance || any non-zero))
    const balances: Array<BalanceView | null> = [null, empty, { ...empty, pendingBalance: 5n }];
    for (const hasOpenAllocations of [true, false]) {
      for (const accountReady of [true, false]) {
        for (const balance of balances) {
          const blockedBefore = hasOpenAllocations
            || (accountReady && (!balance || balance.pendingBalance !== 0n || balance.availableBalance !== 0n || balance.publicBalance !== 0n));
          expect(describeDeparture({ hasOpenAllocations, accountReady, balance }).canLeave).toBe(!blockedBefore);
        }
      }
    }
  });

  it("gives one statement, not several that could disagree", () => {
    const view = describeDeparture({ hasOpenAllocations: false, accountReady: true, balance: empty });
    expect(typeof view.text).toBe("string");
    expect(view.text).not.toMatch(/cannot be closed yet/);
  });
});

describe("what to do next", () => {
  const base = { claimableCount: 0, claimableBaseUnits: 0n, accountReady: true, balance: null, unwrapAvailable: true };

  it("starts with claiming whenever pay is waiting, even before the account exists", () => {
    for (const accountReady of [true, false]) {
      const step = describeNextStep({ ...base, claimableCount: 2, claimableBaseUnits: 3_250_000n, accountReady });
      expect(step?.id).toBe("claim");
      expect(step?.text).toContain("3.25 wrapped USDC is waiting for you");
    }
  });

  it("says nothing before an account exists and nothing is waiting", () => {
    expect(describeNextStep({ ...base, accountReady: false })).toBeNull();
  });

  it("asks for a balance check before anything can be judged", () => {
    expect(describeNextStep(base)?.id).toBe("check_balances");
  });

  it("follows the money: apply, then withdraw, then unwrap", () => {
    expect(describeNextStep({ ...base, balance: { pendingBalance: 5_000_000n, availableBalance: 1n, publicBalance: 1n } })?.id).toBe("apply");
    expect(describeNextStep({ ...base, balance: { pendingBalance: 0n, availableBalance: 2_000_000n, publicBalance: 1n } })?.id).toBe("withdraw");
    expect(describeNextStep({ ...base, balance: { pendingBalance: 0n, availableBalance: 0n, publicBalance: 1_500_000n } })?.id).toBe("unwrap");
  });

  it("does not suggest an unwrap that is switched off", () => {
    expect(describeNextStep({
      ...base, unwrapAvailable: false, balance: { pendingBalance: 0n, availableBalance: 0n, publicBalance: 1_500_000n }
    })).toBeNull();
  });

  it("goes quiet when nothing is left to do", () => {
    expect(describeNextStep({ ...base, balance: empty })).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import {
  describeUnresolvedCashOut,
  proofRentStillToReturn,
  toUnresolvedCashOutView,
  type UnresolvedCashOutView
} from "./gas-tank-cash-out-cleanup-view";

const base: UnresolvedCashOutView = {
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  settlementState: "WITHDRAW_CONFIRMED",
  cleanupState: "PENDING",
  cleanupAttempts: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:05:00.000Z"
};

describe("describeUnresolvedCashOut", () => {
  it("reports a finalized cash-out with pending cleanup as completed, never as failed or repeatable", () => {
    const line = describeUnresolvedCashOut(base);
    expect(line.settlement).toMatch(/^Cash-out completed/);
    expect(line.settlement).toMatch(/will not be repeated/);
    expect(line.cleanup).toMatch(/queued/);
    expect(`${line.settlement} ${line.cleanup}`).not.toMatch(/fail|try again|retry the cash-out|cash out again/i);
    expect(line.needsAttention).toBe(false);
  });

  it.each([
    ["PREPARED", /in progress/],
    ["PROOF_CONTEXTS_CREATED", /in progress/],
    ["WITHDRAW_SUBMITTED", /in progress/],
    ["OUTCOME_UNKNOWN", /being confirmed on the network before anything is retried/],
    ["RECONCILIATION_REQUIRED", /being confirmed on the network before anything is retried/],
    ["WITHDRAW_FAILED", /did not complete\. Nothing was withdrawn/],
    ["SOMETHING_NEW", /being confirmed/]
  ])("describes the settlement state %s", (settlementState, expected) => {
    expect(describeUnresolvedCashOut({ ...base, settlementState }).settlement).toMatch(expected);
  });

  it.each([
    ["CLEANING", /now/],
    ["RETRYABLE_ERROR", /retried automatically \(attempt 3\)/],
    ["CLEANED", /returned to the Gas Tank/],
    ["NOT_REQUIRED", /No temporary proof accounts/],
    ["UNKNOWN_STATE", /being confirmed/]
  ])("describes the cleanup state %s", (cleanupState, expected) => {
    expect(describeUnresolvedCashOut({ ...base, cleanupState, cleanupAttempts: 3 }).cleanup).toMatch(expected);
  });

  it("asks for attention only when cleanup needs a person, and says the cash-out is unaffected", () => {
    const line = describeUnresolvedCashOut({ ...base, cleanupState: "MANUAL_REVIEW" });
    expect(line.needsAttention).toBe(true);
    expect(line.cleanup).toMatch(/needs manual review/);
    expect(line.cleanup).toMatch(/cash-out itself is not affected/);
  });

  it("shows a short reference and nothing that identifies a wallet, key or transaction", () => {
    const line = describeUnresolvedCashOut(base);
    expect(line.reference).toBe("0f8fad5b");
    expect(Object.keys(line).sort()).toEqual(["cleanup", "needsAttention", "reference", "settlement"]);
  });
});

describe("toUnresolvedCashOutView", () => {
  it("serializes dates and drops every column that was not selected", () => {
    const view = toUnresolvedCashOutView({
      id: "id-1",
      settlementState: "WITHDRAW_CONFIRMED",
      cleanupState: "CLEANING",
      cleanupAttempts: 2,
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
      updatedAt: new Date("2026-12-01T10:01:00.000Z"),
      // Anything extra a caller might pass (a future column, key material) is never copied.
      ...({ withdrawSignature: "secret-looking", envelope: "do-not-copy" } as object)
    } as Parameters<typeof toUnresolvedCashOutView>[0]);
    expect(view).toEqual({
      id: "id-1",
      settlementState: "WITHDRAW_CONFIRMED",
      cleanupState: "CLEANING",
      cleanupAttempts: 2,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:01:00.000Z"
    });
  });
});

describe("proofRentStillToReturn", () => {
  it("is locked rent minus what has been credited back, never negative", () => {
    expect(proofRentStillToReturn("4078560", "2039280")).toBe(2_039_280n);
    expect(proofRentStillToReturn("4078560", "4078560")).toBe(0n);
    expect(proofRentStillToReturn("100", "5000")).toBe(0n);
    expect(proofRentStillToReturn("4078560", undefined)).toBe(4_078_560n);
  });

  it("ignores values that are not lamport counts", () => {
    expect(proofRentStillToReturn(undefined, "1")).toBe(0n);
    expect(proofRentStillToReturn("-5", "0")).toBe(0n);
    expect(proofRentStillToReturn("1.5", "0")).toBe(0n);
    expect(proofRentStillToReturn("100", "abc")).toBe(100n);
  });
});

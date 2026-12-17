import { describe, expect, it } from "vitest";
import {
  CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE,
  CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE,
  describeContributorSponsoredError,
  describeOffboardingCloseFailure,
  isNeutralSponsorshipCode,
  UNWRAP_OWN_WALLET_FALLBACK_MESSAGE
} from "./gas-tank-error-messages";

describe("contributor-facing claim verification errors", () => {
  it("tells a contributor an unverified Claim account needs an administrator, not a retry", () => {
    const text = describeContributorSponsoredError("payroll_claim_creation_unverified", 409);
    expect(text).toContain("could not be verified against this allocation");
    expect(text).toContain("Ask a workspace administrator to resolve this.");
  });
});

describe("contributor-facing sponsorship availability", () => {
  it("uses the exact neutral text", () => {
    expect(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE).toBe(
      "Workspace sponsorship is unavailable right now. Please contact your workspace administrator."
    );
    expect(CASH_OUT_OWN_WALLET_FALLBACK_MESSAGE).toBe(
      "Workspace sponsorship is unavailable or has insufficient SOL. You can pay the network fee with your connected wallet to continue."
    );
  });

  it("tells a contributor who may have to create their Circle USDC account that the own wallet pays the fee and that rent", () => {
    expect(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE).toBe(
      "Workspace sponsorship is unavailable or has insufficient SOL. You can pay with your connected wallet to continue: it pays the network fee and, if your Circle USDC token account does not exist yet, the one-time rent (about 0.002 SOL) to create it."
    );
  });

  it.each([
    "sponsorship_unavailable",
    "workspace_read_only",
    "gas_tank_not_initialized",
    "gas_tank_insufficient_balance",
    "gas_tank_daily_sponsorship_limit",
    "archive_allocation_not_qualifying",
    "archive_evidence_unavailable",
    "archive_budget_exhausted",
    "archive_budget_unavailable",
    "gas_tank_top_up_unavailable_in_archive"
  ])("shows %s as the single neutral message", (code) => {
    const text = describeContributorSponsoredError(code, 409);
    expect(text).toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
    expect(text).not.toMatch(/subscription|renew|archive|gas tank|balance|fund|paid-through|expired/i);
  });

  it("no longer tells a contributor to renew the workspace (the original QA message)", () => {
    const text = describeContributorSponsoredError("workspace_read_only", 409);
    expect(text).not.toContain("subscription is not active");
    expect(text).not.toContain("Renew the workspace");
  });
});

describe("contributor sponsored relay outcomes", () => {
  it.each([
    "sponsored_relay_pending",
    "sponsored_relay_conflict",
    "sponsored_relay_blockhash_expired",
    "sponsored_relay_transaction_failed",
    "sponsored_relay_unavailable",
    "invalid_sponsorship_request",
    "confidential_account_close_not_eligible"
  ])("describes %s specifically and reveals no workspace administration state", (code) => {
    const text = describeContributorSponsoredError(code, 409);
    expect(text).not.toContain("reference:");
    expect(text).not.toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
    expect(text).not.toMatch(/subscription|renew|archive|gas tank|paid-through|balance/i);
  });

  it("recognises exactly the codes that mean sponsorship is not available", () => {
    for (const code of [
      "sponsorship_unavailable",
      "workspace_read_only",
      "gas_tank_not_initialized",
      "gas_tank_insufficient_balance",
      "gas_tank_daily_sponsorship_limit",
      "archive_allocation_not_qualifying",
      "archive_evidence_unavailable",
      "archive_budget_exhausted",
      "archive_budget_unavailable",
      "archive_reservation_unavailable",
      "archive_operation_not_sponsorable",
      "gas_tank_top_up_unavailable_in_archive"
    ]) {
      expect(isNeutralSponsorshipCode(code), code).toBe(true);
    }
    for (const code of [
      "sponsored_relay_unavailable",
      "sponsored_relay_pending",
      "contributor_confidential_account_not_ready",
      "confidential_account_close_not_eligible",
      "",
      null,
      undefined
    ]) {
      expect(isNeutralSponsorshipCode(code), String(code)).toBe(false);
    }
  });
});

describe("contributor-facing offboarding close reconciliation messages", () => {
  it.each([
    "confidential_account_close_reconciliation_pending",
    "confidential_account_close_not_final",
    "confidential_account_close_manual_review",
    "confidential_account_close_mismatch"
  ])("describes %s, says nothing was changed and reveals no workspace administration state", (code) => {
    const text = describeOffboardingCloseFailure(code);
    expect(text).toBeTruthy();
    expect(text).toContain("Nothing was changed.");
    expect(text).not.toMatch(/subscription|renew|archive|gas tank|paid-through|balance|sponsor/i);
  });

  it("only speaks for the account-closure codes", () => {
    expect(describeOffboardingCloseFailure("outstanding_compensation_obligation")).toBeNull();
    expect(describeOffboardingCloseFailure("confidential_account_close_not_sponsored")).toBeNull();
    expect(describeOffboardingCloseFailure(undefined)).toBeNull();
  });
});

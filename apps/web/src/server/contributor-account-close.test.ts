import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reconcileConfidentialAccountClose: vi.fn(),
  recordContributorConfidentialAccountCloseVerified: vi.fn(),
  recordContributorConfidentialAccountCloseReconciliation: vi.fn()
}));
vi.mock("server-only", () => ({}));
vi.mock("@paylore/database", () => ({
  recordContributorConfidentialAccountCloseVerified: mocks.recordContributorConfidentialAccountCloseVerified,
  recordContributorConfidentialAccountCloseReconciliation: mocks.recordContributorConfidentialAccountCloseReconciliation
}));
vi.mock("./solana/confidential-account-verification", () => ({
  reconcileConfidentialAccountClose: mocks.reconcileConfidentialAccountClose
}));

import { resolveContributorAccountClose } from "./contributor-account-close";

const db = {} as never;
const now = new Date("2026-12-13T10:00:00.000Z");
const closedAt = new Date("2026-12-01T08:30:00.000Z");
const readyAccount = {
  ownerWalletAddress: "contributor-wallet",
  tokenAccountAddress: "token-account-a",
  status: "ready",
  closeTransactionSignature: null
};
const base = {
  workspaceId: "workspace-a",
  contributorId: "contributor-a",
  walletAddress: "contributor-wallet",
  mintAddress: "wrapped-mint",
  account: readyAccount
};
const evidence = {
  signature: "legacy-close-signature",
  tokenAccountAddress: "token-account-a",
  feePayerAddress: "contributor-wallet",
  rentDestinationAddress: "contributor-wallet",
  closedAt
};
const options = { now: () => now };

describe("resolveContributorAccountClose", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.recordContributorConfidentialAccountCloseVerified.mockResolvedValue("closed");
    mocks.recordContributorConfidentialAccountCloseReconciliation.mockResolvedValue(true);
  });

  it.each([
    ["no recorded account", null],
    ["an account that was never made ready", { ...readyAccount, status: "setup_pending" }],
    ["a closed account that has no recorded close", { ...readyAccount, status: "closed" }]
  ])("has nothing to close for %s and reads nothing", async (_label, account) => {
    await expect(resolveContributorAccountClose(db, { ...base, account }, options))
      .resolves.toEqual({ status: "not_applicable" });
    expect(mocks.reconcileConfidentialAccountClose).not.toHaveBeenCalled();
    expect(mocks.recordContributorConfidentialAccountCloseVerified).not.toHaveBeenCalled();
    expect(mocks.recordContributorConfidentialAccountCloseReconciliation).not.toHaveBeenCalled();
  });

  it("trusts a close that was already verified and recorded, without reading the chain again", async () => {
    const account = { ...readyAccount, status: "closed", closeTransactionSignature: "recorded-signature" };
    await expect(resolveContributorAccountClose(db, { ...base, account }, options)).resolves.toEqual({
      status: "closed_verified", closeTransactionSignature: "recorded-signature", alreadyRecorded: true
    });
    expect(mocks.reconcileConfidentialAccountClose).not.toHaveBeenCalled();
    expect(mocks.recordContributorConfidentialAccountCloseVerified).not.toHaveBeenCalled();
  });

  it("cannot reconcile a ready account without the configured mint", async () => {
    await expect(resolveContributorAccountClose(db, { ...base, mintAddress: null }, options))
      .resolves.toEqual({ status: "unavailable" });
    expect(mocks.reconcileConfidentialAccountClose).not.toHaveBeenCalled();
  });

  it("passes the recorded account, the authenticated wallet and the hint to the chain check", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "open" });
    await resolveContributorAccountClose(db, { ...base, hintSignature: "hint-signature" }, options);
    expect(mocks.reconcileConfidentialAccountClose).toHaveBeenCalledWith(
      {
        walletAddress: "contributor-wallet", mintAddress: "wrapped-mint",
        storedTokenAccountAddress: "token-account-a", hintSignature: "hint-signature"
      },
      { read: undefined }
    );
  });

  it("leaves an account that still exists on-chain to the sponsored close and records nothing", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "open" });
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual({ status: "open" });
    expect(mocks.recordContributorConfidentialAccountCloseVerified).not.toHaveBeenCalled();
    expect(mocks.recordContributorConfidentialAccountCloseReconciliation).not.toHaveBeenCalled();
  });

  it("records a close the contributor paid for themselves as the account's verified close, once", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "closed_verified", evidence });
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual({
      status: "closed_verified", closeTransactionSignature: "legacy-close-signature", alreadyRecorded: false
    });
    expect(mocks.recordContributorConfidentialAccountCloseVerified).toHaveBeenCalledTimes(1);
    expect(mocks.recordContributorConfidentialAccountCloseVerified).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      ownerWalletAddress: "contributor-wallet",
      tokenAccountAddress: "token-account-a",
      evidence: {
        closeTransactionSignature: "legacy-close-signature",
        // Who paid and who received the rent stay on the record, even when it was the contributor.
        closeFeePayerAddress: "contributor-wallet",
        closeRentDestinationAddress: "contributor-wallet",
        closedAt
      },
      now
    });
    expect(mocks.recordContributorConfidentialAccountCloseReconciliation).not.toHaveBeenCalled();
  });

  it("is idempotent: a request that finds the close already recorded changes nothing", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "closed_verified", evidence });
    mocks.recordContributorConfidentialAccountCloseVerified.mockResolvedValue("already_closed");
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual({
      status: "closed_verified", closeTransactionSignature: "legacy-close-signature", alreadyRecorded: true
    });
  });

  it("asks for a fresh check when the record changed while the close was being verified", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "closed_verified", evidence });
    mocks.recordContributorConfidentialAccountCloseVerified.mockResolvedValue("not_found");
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual({ status: "unavailable" });
  });

  it("scopes the write to the workspace and contributor that asked, even for a shared wallet", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "closed_verified", evidence });
    await resolveContributorAccountClose(db, { ...base, workspaceId: "workspace-b", contributorId: "contributor-b" }, options);
    expect(mocks.recordContributorConfidentialAccountCloseVerified).toHaveBeenCalledWith(db, expect.objectContaining({
      workspaceId: "workspace-b", contributorId: "contributor-b"
    }));
  });

  it.each([
    [{ status: "reconciliation_required", reason: "close_transaction_not_found" }],
    [{ status: "reconciliation_required", reason: "history_scan_incomplete" }],
    [{ status: "manual_review", reason: "close_rent_destination_mismatch" }],
    [{ status: "manual_review", reason: "stored_account_mismatch" }]
  ])("records %j and never treats it as closed", async (outcome) => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue(outcome);
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual(outcome);
    expect(mocks.recordContributorConfidentialAccountCloseReconciliation).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      tokenAccountAddress: "token-account-a",
      status: outcome.status,
      reason: outcome.reason,
      now
    });
    expect(mocks.recordContributorConfidentialAccountCloseVerified).not.toHaveBeenCalled();
  });

  it("records nothing when the chain could not be read", async () => {
    mocks.reconcileConfidentialAccountClose.mockResolvedValue({ status: "unavailable" });
    await expect(resolveContributorAccountClose(db, base, options)).resolves.toEqual({ status: "unavailable" });
    expect(mocks.recordContributorConfidentialAccountCloseVerified).not.toHaveBeenCalled();
    expect(mocks.recordContributorConfidentialAccountCloseReconciliation).not.toHaveBeenCalled();
  });
});

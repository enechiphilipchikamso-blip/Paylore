import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(), clearSessionCookie: vi.fn(), getDatabase: vi.fn(),
  getSessionState: vi.fn(), getWorkspaceForUser: vi.fn(), findWorkspaceContributorByWallet: vi.fn(),
  getContributorConfidentialAccount: vi.fn(), getCompletedContributorOffboardingByWallet: vi.fn(),
  hasOpenContributorPayrollAllocations: vi.fn(), completeContributorOffboarding: vi.fn(),
  resolveContributorAccountClose: vi.fn(), loadPayloreConfig: vi.fn()
}));
// The route no longer needs the workspace Gas Tank: a close that is already final on-chain is
// accepted whoever paid for it, so `getWorkspaceGasTank` is deliberately absent from this mock.
vi.mock("@paylore/database", () => ({
  completeContributorOffboarding: mocks.completeContributorOffboarding,
  getCompletedContributorOffboardingByWallet: mocks.getCompletedContributorOffboardingByWallet,
  findWorkspaceContributorByWallet: mocks.findWorkspaceContributorByWallet,
  getContributorConfidentialAccount: mocks.getContributorConfidentialAccount,
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  hasOpenContributorPayrollAllocations: mocks.hasOpenContributorPayrollAllocations
}));
vi.mock("../../../../../../../server/db", () => ({ getDatabase: mocks.getDatabase }));
vi.mock("../../../../../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie, getSessionState: mocks.getSessionState
}));
vi.mock("../../../../../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin, RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../../../../../server/config", () => ({ loadPayloreConfig: mocks.loadPayloreConfig }));
vi.mock("../../../../../../../server/contributor-account-close", () => ({
  resolveContributorAccountClose: mocks.resolveContributorAccountClose
}));
import { POST } from "./route";
const context = { params: Promise.resolve({ workspaceId: "workspace-a" }) };
const closeSignature = "5".repeat(88);
function request(body: unknown) {
  return new Request("https://paylore.test/api/offboarding", {
    method: "POST", headers: { origin: "https://paylore.test", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

const readyAccount = {
  status: "ready", ownerWalletAddress: "contributor-wallet", tokenAccountAddress: "token-account-a",
  closeTransactionSignature: null
};
const leave = (closeTransactionSignature: string | null = null) => request({
  acknowledgement: "Acknowledge & Leave Workspace", closeTransactionSignature
});

describe("contributor self-offboarding route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated", session: { userId: "contributor-user", walletAddress: "contributor-wallet" }
    });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.getCompletedContributorOffboardingByWallet.mockResolvedValue(null);
    mocks.findWorkspaceContributorByWallet.mockResolvedValue({ id: "contributor-a", lifecycle: "active" });
    mocks.getContributorConfidentialAccount.mockResolvedValue(null);
    mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(false);
    mocks.completeContributorOffboarding.mockResolvedValue("completed");
    mocks.resolveContributorAccountClose.mockResolvedValue({ status: "not_applicable" });
    mocks.loadPayloreConfig.mockReturnValue({ PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint" });
  });

  describe("preflight", () => {
    it("checks obligations before the chain is read or an on-chain close can occur", async () => {
      mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(true);
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "outstanding_compensation_obligation" });
      expect(mocks.resolveContributorAccountClose).not.toHaveBeenCalled();
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("asks for the sponsored close only when the account still exists on-chain", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({ status: "open" });
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "eligible_to_leave", requiresConfidentialAccountClose: true, confidentialAccountCloseVerified: false
      });
      expect(mocks.resolveContributorAccountClose).toHaveBeenCalledWith({}, {
        workspaceId: "workspace-a", contributorId: "contributor-a", walletAddress: "contributor-wallet",
        mintAddress: "wrapped-mint", account: readyAccount
      });
    });

    it("does not ask for a second close when the contributor already closed the account", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({
        status: "closed_verified", closeTransactionSignature: "legacy-close-signature", alreadyRecorded: false
      });
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "eligible_to_leave", requiresConfidentialAccountClose: false, confidentialAccountCloseVerified: true
      });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("needs no close when no confidential account was ever configured", async () => {
      const response = await POST(request({ action: "preflight" }), context);
      await expect(response.json()).resolves.toEqual({
        status: "eligible_to_leave", requiresConfidentialAccountClose: false, confidentialAccountCloseVerified: false
      });
    });

    it("rejects preflight when the confidential account belongs to another wallet", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue({ ...readyAccount, ownerWalletAddress: "another-wallet" });
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "confidential_account_owner_mismatch" });
      expect(mocks.resolveContributorAccountClose).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: "reconciliation_required", reason: "close_transaction_not_found" }, 409, "confidential_account_close_reconciliation_pending"],
      [{ status: "manual_review", reason: "close_rent_destination_mismatch" }, 409, "confidential_account_close_manual_review"],
      [{ status: "manual_review", reason: "stored_account_mismatch" }, 409, "confidential_account_close_mismatch"],
      [{ status: "unavailable" }, 503, "contributor_offboarding_failed"]
    ])("reports %j as %i %s and never lets the contributor leave", async (resolution, status, error) => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue(resolution);
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    });

    it("fails closed without exposing provider failure details", async () => {
      mocks.hasOpenContributorPayrollAllocations.mockRejectedValue(new Error("provider-private-detail"));
      const response = await POST(request({ action: "preflight" }), context);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("provider-private-detail");
    });
  });

  describe("leaving the workspace", () => {
    it("requires the exact acknowledgement", async () => {
      const response = await POST(request({ acknowledgement: "Leave", closeTransactionSignature: null }), context);
      expect(response.status).toBe(400);
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("denies administrator roles on the contributor-only endpoint", async () => {
      mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
      const response = await POST(leave(), context);
      expect(response.status).toBe(403);
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("leaves without closing an account that has not been configured", async () => {
      const response = await POST(leave(), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ status: "left_workspace", manualAccountClose: false });
      expect(mocks.completeContributorOffboarding).toHaveBeenCalledWith({}, expect.objectContaining({
        workspaceId: "workspace-a", contributorId: "contributor-a", closeTransactionSignature: null
      }));
    });

    it("still requires the sponsored close while the account is open on-chain", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({ status: "open" });
      const response = await POST(leave(), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "confidential_account_close_required" });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("retries later when the chain does not show a just-sent close as final yet", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({ status: "open" });
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: "confidential_account_close_not_final" });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("finishes offboarding against a close the contributor made on their own SOL, without any signature", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({
        status: "closed_verified", closeTransactionSignature: "legacy-close-signature", alreadyRecorded: false
      });
      const response = await POST(leave(null), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        status: "left_workspace", replayed: false, manualAccountClose: true
      });
      expect(mocks.resolveContributorAccountClose).toHaveBeenCalledWith({}, expect.objectContaining({
        hintSignature: null, mintAddress: "wrapped-mint", walletAddress: "contributor-wallet"
      }));
      expect(mocks.completeContributorOffboarding).toHaveBeenCalledTimes(1);
      expect(mocks.completeContributorOffboarding).toHaveBeenCalledWith({}, {
        workspaceId: "workspace-a", contributorId: "contributor-a", userId: "contributor-user",
        walletAddress: "contributor-wallet", closeTransactionSignature: "legacy-close-signature"
      });
    });

    it("uses the verified close as the record when the contributor supplied a different signature", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({
        status: "closed_verified", closeTransactionSignature: "verified-close-signature", alreadyRecorded: false
      });
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(200);
      expect(mocks.resolveContributorAccountClose).toHaveBeenCalledWith({}, expect.objectContaining({
        hintSignature: closeSignature
      }));
      expect(mocks.completeContributorOffboarding).toHaveBeenCalledWith({}, expect.objectContaining({
        closeTransactionSignature: "verified-close-signature"
      }));
    });

    it("completes from a close that an earlier check already verified and recorded", async () => {
      const closedAccount = { ...readyAccount, status: "closed", closeTransactionSignature: "recorded-close-signature" };
      mocks.getContributorConfidentialAccount.mockResolvedValue(closedAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue({
        status: "closed_verified", closeTransactionSignature: "recorded-close-signature", alreadyRecorded: true
      });
      const response = await POST(leave(null), context);
      expect(response.status).toBe(200);
      expect(mocks.resolveContributorAccountClose).toHaveBeenCalledWith({}, expect.objectContaining({ account: closedAccount }));
      expect(mocks.completeContributorOffboarding).toHaveBeenCalledWith({}, expect.objectContaining({
        closeTransactionSignature: "recorded-close-signature"
      }));
    });

    it.each([
      [{ status: "reconciliation_required", reason: "history_scan_incomplete" }, 409, "confidential_account_close_reconciliation_pending"],
      [{ status: "manual_review", reason: "close_authority_mismatch" }, 409, "confidential_account_close_manual_review"],
      [{ status: "manual_review", reason: "stored_account_mismatch" }, 409, "confidential_account_close_mismatch"],
      [{ status: "unavailable" }, 503, "contributor_offboarding_failed"]
    ])("keeps the contributor in place for %j", async (resolution, status, error) => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockResolvedValue(resolution);
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("does not remove membership if the chain check throws, and does not leak the failure", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.resolveContributorAccountClose.mockRejectedValue(new Error("private rpc detail"));
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("private rpc detail");
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("cannot reconcile a ready account without the configured mint", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue(readyAccount);
      mocks.loadPayloreConfig.mockReturnValue({});
      const response = await POST(leave(), context);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: "confidential_mint_unavailable" });
      expect(mocks.resolveContributorAccountClose).not.toHaveBeenCalled();
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("rejects a close signature when there is no account it could belong to", async () => {
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "confidential_account_close_mismatch" });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
    });

    it("does not complete twice: a repeat after completion replays the recorded departure", async () => {
      mocks.getContributorConfidentialAccount.mockResolvedValue({ ...readyAccount, status: "closed", closeTransactionSignature: "recorded-close-signature" });
      mocks.resolveContributorAccountClose.mockResolvedValue({
        status: "closed_verified", closeTransactionSignature: "recorded-close-signature", alreadyRecorded: true
      });
      mocks.completeContributorOffboarding.mockResolvedValue("already_completed");
      mocks.getCompletedContributorOffboardingByWallet
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ manualAccountClose: true, completedAt: new Date("2026-10-22T10:00:00.000Z") });
      const response = await POST(leave(null), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        status: "left_workspace", replayed: true, manualAccountClose: true
      });
    });

    it("refuses when compensation obligations appear while completing", async () => {
      mocks.completeContributorOffboarding.mockResolvedValue("outstanding_obligations");
      const response = await POST(leave(), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: "outstanding_compensation_obligation" });
    });

    it("replays completed departure without requiring membership again", async () => {
      mocks.getCompletedContributorOffboardingByWallet.mockResolvedValue({
        manualAccountClose: true, completedAt: new Date("2026-10-22T10:00:00.000Z")
      });
      mocks.getWorkspaceForUser.mockResolvedValue(null);
      const response = await POST(leave(closeSignature), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        status: "left_workspace", replayed: true, manualAccountClose: true
      });
      expect(mocks.completeContributorOffboarding).not.toHaveBeenCalled();
      expect(mocks.resolveContributorAccountClose).not.toHaveBeenCalled();
    });
  });

  it("rejects oversized request bodies before database access", async () => {
    const response = await POST(new Request("https://paylore.test/api/offboarding", {
      method: "POST", headers: { origin: "https://paylore.test", "content-type": "application/json" },
      body: JSON.stringify({ action: "preflight", padding: "x".repeat(4096) })
    }), context);
    expect(response.status).toBe(413);
    expect(mocks.getWorkspaceForUser).not.toHaveBeenCalled();
  });
});

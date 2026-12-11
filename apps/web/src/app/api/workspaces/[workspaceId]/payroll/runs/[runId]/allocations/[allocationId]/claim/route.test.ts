import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(), clearSessionCookie: vi.fn(), getDatabase: vi.fn(), getSessionState: vi.fn(),
  getWorkspaceForUser: vi.fn(), findWorkspaceContributorByWallet: vi.fn(), getWorkspacePayrollRun: vi.fn(),
  settleContributorPayrollAllocation: vi.fn(), recordWorkspaceNonFinancialOutcome: vi.fn(),
  authorizeSponsoredAllocationOperation: vi.fn(), readArchiveBudgetRemaining: vi.fn(),
  notifyArchiveObligationNeedsRenewal: vi.fn(),
  PayrollError: class PayrollError extends Error {
    constructor(readonly code: string, readonly statusCode: number) { super(code); }
  },
  ArchiveBudgetError: class ArchiveBudgetError extends Error {
    constructor(readonly code: string) { super(code); }
  }
}));
vi.mock("@paylore/database", () => ({
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  findWorkspaceContributorByWallet: mocks.findWorkspaceContributorByWallet,
  getWorkspacePayrollRun: mocks.getWorkspacePayrollRun,
  recordWorkspaceNonFinancialOutcome: mocks.recordWorkspaceNonFinancialOutcome
}));
vi.mock("../../../../../../../../../../server/db", () => ({ getDatabase: mocks.getDatabase }));
vi.mock("../../../../../../../../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie, getSessionState: mocks.getSessionState
}));
vi.mock("../../../../../../../../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin, RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../../../../../../../../server/solana/payroll-confidential-settlement", () => ({
  PayrollConfidentialSettlementError: mocks.PayrollError,
  settleContributorPayrollAllocation: mocks.settleContributorPayrollAllocation
}));
vi.mock("../../../../../../../../../../server/sponsored-allocation-policy", () => ({
  ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS: 20_000_000n,
  authorizeSponsoredAllocationOperation: mocks.authorizeSponsoredAllocationOperation
}));
vi.mock("../../../../../../../../../../server/archive-sponsor-budget", () => ({
  ArchiveSponsorBudgetError: mocks.ArchiveBudgetError,
  readArchiveBudgetRemaining: mocks.readArchiveBudgetRemaining
}));
vi.mock("../../../../../../../../../../server/archive-obligation-notice", () => ({
  notifyArchiveObligationNeedsRenewal: mocks.notifyArchiveObligationNeedsRenewal
}));
import { POST } from "./route";
const context = { params: Promise.resolve({ workspaceId: "workspace-a", runId: "run-a", allocationId: "allocation-a" }) };
const allocation = { id: "allocation-a", contributorId: "contributor-a", contributorWalletAddress: "contributor-wallet" };
const request = () => new Request("https://paylore.test/api/claim", { method: "POST", headers: { origin: "https://paylore.test" } });
describe("confidential payroll claim route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({ status: "authenticated", session: { userId: "user-a", walletAddress: "contributor-wallet" } });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.findWorkspaceContributorByWallet.mockResolvedValue({ id: "contributor-a", lifecycle: "active" });
    mocks.getWorkspacePayrollRun.mockResolvedValue({ allocations: [allocation] });
    mocks.settleContributorPayrollAllocation.mockResolvedValue({ status: "claimed", signature: "settlement-signature", amountBaseUnits: "1000000", proofDurationMs: 17.2 });
    mocks.recordWorkspaceNonFinancialOutcome.mockResolvedValue({ status: "recorded" });
    mocks.authorizeSponsoredAllocationOperation.mockResolvedValue({
      entitlement: "active",
      decision: { allowed: true, entitlement: "active", sponsorship: null },
      assessment: null
    });
    mocks.readArchiveBudgetRemaining.mockResolvedValue(null);
    mocks.notifyArchiveObligationNeedsRenewal.mockResolvedValue(undefined);
  });
  it("scopes by session wallet and returns non-sensitive proof timing", async () => {
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "claimed", amountBaseUnits: "1000000" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("server-timing")).toContain("confidential-proof;dur=17.20");
    expect(mocks.settleContributorPayrollAllocation).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a", runId: "run-a", allocationId: "allocation-a",
      contributorId: "contributor-a", contributorAddress: "contributor-wallet", contributorUserId: "user-a"
    });
  });
  it("rejects an allocation belonging to another wallet", async () => {
    mocks.getWorkspacePayrollRun.mockResolvedValue({ allocations: [{ ...allocation, contributorWalletAddress: "different-wallet" }] });
    const response = await POST(request(), context);
    expect(response.status).toBe(404);
    expect(mocks.settleContributorPayrollAllocation).not.toHaveBeenCalled();
  });
  it("rejects non-contributor roles", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
    const response = await POST(request(), context);
    expect(response.status).toBe(403);
    expect(mocks.settleContributorPayrollAllocation).not.toHaveBeenCalled();
  });
  it("returns a non-success Claim PDA conflict without describing payment as complete", async () => {
    mocks.settleContributorPayrollAllocation.mockResolvedValue({
      status: "state_conflict", signature: "settlement-signature"
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "state_conflict", signature: "settlement-signature"
    });
  });
  it("records pending reconciliation as a non-financial ledger outcome", async () => {
    mocks.settleContributorPayrollAllocation.mockResolvedValue({
      status: "pending", signature: "pending-settlement-signature"
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "pending", signature: "pending-settlement-signature"
    });
    expect(mocks.recordWorkspaceNonFinancialOutcome).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      category: "payroll",
      entryType: "claim_settlement_pending",
      status: "pending"
    }));
    const ledgerInput = mocks.recordWorkspaceNonFinancialOutcome.mock.calls[0]?.[1];
    expect(ledgerInput).not.toHaveProperty("amountBaseUnits");
    expect(ledgerInput.metadata).toMatchObject({ outcome: "pending" });
  });

  it("records a failed settlement precondition without a financial amount", async () => {
    mocks.settleContributorPayrollAllocation.mockRejectedValue(
      new mocks.PayrollError("reserve_confidential_balance_insufficient", 409)
    );
    const response = await POST(request(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "reserve_confidential_balance_insufficient"
    });
    expect(mocks.recordWorkspaceNonFinancialOutcome).toHaveBeenCalledWith({}, expect.objectContaining({
      category: "payroll",
      entryType: "claim_settlement_failed",
      status: "failed",
      metadata: {
        runId: "run-a",
        outcome: "failed",
        errorCode: "reserve_confidential_balance_insufficient"
      }
    }));
    expect(mocks.recordWorkspaceNonFinancialOutcome.mock.calls[0]?.[1]).not.toHaveProperty("amountBaseUnits");
  });

  it("does not return an operational outcome as if it were logged when idempotency conflicts", async () => {
    mocks.settleContributorPayrollAllocation.mockResolvedValue({
      status: "state_conflict", signature: "settlement-signature"
    });
    mocks.recordWorkspaceNonFinancialOutcome.mockResolvedValue({ status: "conflict" });
    const response = await POST(request(), context);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "payroll_settlement_outcome_ledger_conflict" });
  });

  describe("sponsorship policy (Active versus Read-Only Archive)", () => {
    const NEUTRAL = { error: "sponsorship_unavailable" };
    const archive = (allowed: boolean, code?: string) => ({
      entitlement: "archive" as const,
      decision: allowed
        ? { allowed: true as const, entitlement: "archive" as const, sponsorship: null }
        : { allowed: false as const, entitlement: "archive" as const, code },
      assessment: null
    });

    it("asks the unified policy as the contributor, for this allocation and this wallet", async () => {
      await POST(request(), context);
      expect(mocks.authorizeSponsoredAllocationOperation).toHaveBeenCalledWith({}, {
        workspaceId: "workspace-a",
        role: "contributor",
        operation: "payroll_claim_settlement",
        runId: "run-a",
        allocationId: "allocation-a",
        beneficiary: { contributorId: "contributor-a", walletAddress: "contributor-wallet" }
      });
      expect(mocks.readArchiveBudgetRemaining).not.toHaveBeenCalled();
    });

    it("settles a qualifying pre-expiry allocation in Archive while the frozen budget can cover it", async () => {
      mocks.authorizeSponsoredAllocationOperation.mockResolvedValue(archive(true));
      mocks.readArchiveBudgetRemaining.mockResolvedValue(20_000_000n);
      const response = await POST(request(), context);
      expect(response.status).toBe(200);
      expect(mocks.settleContributorPayrollAllocation).toHaveBeenCalledOnce();
    });

    it.each([["archive_allocation_not_qualifying"], ["archive_evidence_unavailable"]])(
      "answers a contributor with the neutral code and reveals no Archive detail (%s)",
      async (code) => {
        mocks.authorizeSponsoredAllocationOperation.mockResolvedValue(archive(false, code));
        const response = await POST(request(), context);
        expect(response.status).toBe(409);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual(NEUTRAL);
        expect(text).not.toMatch(/archive|subscription|renew|gas_tank|paid.?through|expir/i);
        expect(mocks.settleContributorPayrollAllocation).not.toHaveBeenCalled();
      }
    );

    it.each([[0n], [19_999_999n], [null]])(
      "fails closed with the neutral code when the frozen Archive budget cannot cover the claim (%s)",
      async (remaining) => {
        mocks.authorizeSponsoredAllocationOperation.mockResolvedValue(archive(true));
        mocks.readArchiveBudgetRemaining.mockResolvedValue(remaining);
        const response = await POST(request(), context);
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual(NEUTRAL);
        expect(mocks.settleContributorPayrollAllocation).not.toHaveBeenCalled();
        // The obligation stays unresolved and only the administrator hears that renewal is needed.
        expect(mocks.notifyArchiveObligationNeedsRenewal).toHaveBeenCalledWith({}, { workspaceId: "workspace-a" });
      }
    );

    it("reports an allocation that already settled without any sponsorship gate", async () => {
      mocks.getWorkspacePayrollRun.mockResolvedValue({ allocations: [{ ...allocation, status: "claimed" }] });
      mocks.settleContributorPayrollAllocation.mockResolvedValue({ status: "already_settled", amountBaseUnits: "1000000" });
      const response = await POST(request(), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ status: "already_settled" });
      expect(mocks.authorizeSponsoredAllocationOperation).not.toHaveBeenCalled();
    });

    it("maps an insufficient Gas Tank to the neutral code and records it neutrally for Finance", async () => {
      mocks.settleContributorPayrollAllocation.mockRejectedValue(
        new mocks.PayrollError("gas_tank_insufficient_balance", 409)
      );
      const response = await POST(request(), context);
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual(NEUTRAL);
      expect(text).not.toMatch(/gas_tank|balance/i);
      expect(mocks.recordWorkspaceNonFinancialOutcome).toHaveBeenCalledWith({}, expect.objectContaining({
        entryType: "claim_settlement_failed",
        metadata: { runId: "run-a", outcome: "failed", errorCode: "sponsorship_unavailable" }
      }));
    });

    it("stops with the neutral code and tells the administrator when the budget runs out mid-claim", async () => {
      mocks.authorizeSponsoredAllocationOperation.mockResolvedValue(archive(true));
      mocks.readArchiveBudgetRemaining.mockResolvedValue(50_000_000n);
      mocks.settleContributorPayrollAllocation.mockRejectedValue(new mocks.ArchiveBudgetError("archive_budget_exhausted"));
      const response = await POST(request(), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(NEUTRAL);
      expect(mocks.notifyArchiveObligationNeedsRenewal).toHaveBeenCalledWith({}, { workspaceId: "workspace-a" });
      expect(mocks.recordWorkspaceNonFinancialOutcome).toHaveBeenCalledWith({}, expect.objectContaining({
        metadata: expect.objectContaining({ errorCode: "sponsorship_unavailable" })
      }));
    });

    it("does not notify the administrator for a refusal that is not about the budget", async () => {
      mocks.authorizeSponsoredAllocationOperation.mockResolvedValue(archive(true));
      mocks.readArchiveBudgetRemaining.mockResolvedValue(50_000_000n);
      mocks.settleContributorPayrollAllocation.mockRejectedValue(new mocks.ArchiveBudgetError("archive_operation_not_sponsorable"));
      const response = await POST(request(), context);
      expect(response.status).toBe(409);
      expect(mocks.notifyArchiveObligationNeedsRenewal).not.toHaveBeenCalled();
    });
  });

  it("handles anonymous sessions and missing wallet identity", async () => {
    mocks.getSessionState.mockResolvedValue({ status: "anonymous" });
    expect((await POST(request(), context)).status).toBe(401);
    expect(mocks.clearSessionCookie).toHaveBeenCalledOnce();
    mocks.getSessionState.mockResolvedValue({ status: "authenticated", session: { userId: "user-a", walletAddress: null } });
    expect((await POST(request(), context)).status).toBe(403);
  });
  it("denies access when the route workspace has no matching membership", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue(null);
    const foreignContext = { params: Promise.resolve({ workspaceId: "workspace-b", runId: "run-a", allocationId: "allocation-a" }) };
    const response = await POST(request(), foreignContext);
    expect(response.status).toBe(403);
    expect(mocks.getWorkspaceForUser).toHaveBeenCalledWith({}, "user-a", "workspace-b");
    expect(mocks.getWorkspacePayrollRun).not.toHaveBeenCalled();
    expect(mocks.settleContributorPayrollAllocation).not.toHaveBeenCalled();
  });

});

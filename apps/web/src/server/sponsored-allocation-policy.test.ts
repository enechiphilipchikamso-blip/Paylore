import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readWorkspaceEntitlement: vi.fn(),
  assessAllocationQualification: vi.fn()
}));

vi.mock("./workspace-entitlement", () => ({ readWorkspaceEntitlement: mocks.readWorkspaceEntitlement }));
vi.mock("./qualifying-allocation", () => ({ assessAllocationQualification: mocks.assessAllocationQualification }));

import { authorizeSponsoredAllocationOperation } from "./sponsored-allocation-policy";

const db = {} as never;
const boundary = new Date("2026-06-01T00:00:00.000Z");
const beneficiary = { contributorId: "contributor-1", walletAddress: "wallet-1" };

function input(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "workspace-a",
    role: "contributor" as const,
    operation: "payroll_claim_settlement" as const,
    runId: "run-1",
    allocationId: "allocation-1",
    beneficiary,
    ...overrides
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "active", subscription: null, paidThroughBoundary: boundary
  });
});

describe("authorizeSponsoredAllocationOperation", () => {
  it("allows the contributor's claim while the workspace is Active, without reading the chain", async () => {
    const result = await authorizeSponsoredAllocationOperation(db, input());
    expect(result.entitlement).toBe("active");
    expect(result.decision.allowed).toBe(true);
    expect(result.assessment).toBeNull();
    expect(mocks.assessAllocationQualification).not.toHaveBeenCalled();
  });

  it("allows an administrator's recovery while Active", async () => {
    const result = await authorizeSponsoredAllocationOperation(db, input({
      role: "organization_admin", operation: "payroll_recovery", beneficiary: null
    }));
    expect(result.decision.allowed).toBe(true);
  });

  it("never lets an administrator sign a contributor's claim, in either state", async () => {
    const active = await authorizeSponsoredAllocationOperation(db, input({ role: "organization_admin" }));
    expect(active.decision).toMatchObject({ allowed: false, code: "role_not_permitted" });
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "archive", subscription: null, paidThroughBoundary: boundary
    });
    mocks.assessAllocationQualification.mockResolvedValue({ state: "qualifying", chainStatus: "unclaimed" });
    const archive = await authorizeSponsoredAllocationOperation(db, input({ role: "organization_admin" }));
    expect(archive.decision).toMatchObject({ allowed: false, code: "role_not_permitted" });
  });

  it("never lets Finance/Auditor or a contributor run recovery", async () => {
    for (const role of ["finance_auditor", "contributor"] as const) {
      const result = await authorizeSponsoredAllocationOperation(db, input({
        role, operation: "payroll_recovery", beneficiary: null
      }));
      expect(result.decision).toMatchObject({ allowed: false, code: "role_not_permitted" });
    }
  });

  describe("Read-Only Archive", () => {
    beforeEach(() => {
      mocks.readWorkspaceEntitlement.mockResolvedValue({
        entitlement: "archive", subscription: null, paidThroughBoundary: boundary
      });
    });

    it("sponsors a claim for the named beneficiary of a qualifying allocation and asks for the claim purpose", async () => {
      mocks.assessAllocationQualification.mockResolvedValue({ state: "qualifying", chainStatus: "unclaimed" });
      const result = await authorizeSponsoredAllocationOperation(db, input());
      expect(result.decision).toMatchObject({
        allowed: true,
        sponsorship: { archiveBudgetRequired: true, ownSolFallbackAllowed: false, feePayer: "gas_tank" }
      });
      expect(mocks.assessAllocationQualification).toHaveBeenCalledWith(db, {
        workspaceId: "workspace-a",
        runId: "run-1",
        allocationId: "allocation-1",
        paidThroughBoundary: boundary,
        beneficiary,
        purpose: "claim"
      });
    });

    it("asks for the recovery purpose when an administrator recovers", async () => {
      mocks.assessAllocationQualification.mockResolvedValue({ state: "qualifying", chainStatus: "unclaimed" });
      const result = await authorizeSponsoredAllocationOperation(db, input({
        role: "organization_admin", operation: "payroll_recovery", beneficiary: null
      }));
      expect(result.decision.allowed).toBe(true);
      expect(mocks.assessAllocationQualification).toHaveBeenCalledWith(db, expect.objectContaining({
        beneficiary: null, purpose: "recovery"
      }));
    });

    it.each([
      [{ state: "not_qualifying", reason: "claim_already_claimed" }, "archive_allocation_not_qualifying"],
      [{ state: "not_qualifying", reason: "run_finalized_after_boundary" }, "archive_allocation_not_qualifying"],
      [{ state: "evidence_unavailable", reason: "claim_state_unverified" }, "archive_evidence_unavailable"]
    ])("fails closed for %o", async (assessment, code) => {
      mocks.assessAllocationQualification.mockResolvedValue(assessment);
      const result = await authorizeSponsoredAllocationOperation(db, input());
      expect(result.decision).toMatchObject({ allowed: false, code });
      expect(result.assessment).toEqual(assessment);
    });

    it("fails closed without reading anything when the workspace never had a paid-through boundary", async () => {
      mocks.readWorkspaceEntitlement.mockResolvedValue({
        entitlement: "archive", subscription: null, paidThroughBoundary: null
      });
      const result = await authorizeSponsoredAllocationOperation(db, input());
      expect(result.decision).toMatchObject({ allowed: false, code: "archive_allocation_not_qualifying" });
      expect(mocks.assessAllocationQualification).not.toHaveBeenCalled();
    });
  });
});

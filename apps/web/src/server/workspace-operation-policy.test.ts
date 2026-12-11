import { describe, expect, it } from "vitest";
import {
  PAID_ONLY_OPERATIONS,
  SPONSORED_FAMILY_BY_OPERATION,
  SPONSORED_OPERATIONS,
  evaluateWorkspaceOperation,
  resolveWorkspaceEntitlement,
  type OperationRequest,
  type WorkspaceEntitlement
} from "./workspace-operation-policy";
import type { WorkspaceRole } from "./authorization-policy";

const roles: WorkspaceRole[] = ["organization_admin", "finance_auditor", "contributor"];
const entitlements: WorkspaceEntitlement[] = ["active", "archive"];
const boundary = new Date("2026-06-01T00:00:00.000Z");

describe("resolveWorkspaceEntitlement", () => {
  it("is active only before the paid-through boundary for active or cancel-scheduled subscriptions", () => {
    const before = new Date(boundary.getTime() - 1);
    for (const status of ["active", "cancel_scheduled"]) {
      expect(resolveWorkspaceEntitlement({ status, periodEnd: boundary, now: before })).toBe("active");
      expect(resolveWorkspaceEntitlement({ status, periodEnd: boundary, now: boundary })).toBe("archive");
    }
  });

  it("treats archived, inactive, missing and boundary-less subscriptions as Archive", () => {
    const before = new Date(boundary.getTime() - 1);
    expect(resolveWorkspaceEntitlement({ status: "archived", periodEnd: boundary, now: before })).toBe("archive");
    expect(resolveWorkspaceEntitlement({ status: "inactive", periodEnd: null, now: before })).toBe("archive");
    expect(resolveWorkspaceEntitlement({ status: undefined, periodEnd: undefined, now: before })).toBe("archive");
    expect(resolveWorkspaceEntitlement({ status: "active", periodEnd: null, now: before })).toBe("archive");
    expect(resolveWorkspaceEntitlement({ status: "active", periodEnd: new Date("nope"), now: before })).toBe("archive");
  });

  it("does not reduce entitlements for a scheduled cancellation before the boundary", () => {
    expect(
      resolveWorkspaceEntitlement({
        status: "cancel_scheduled",
        periodEnd: boundary,
        now: new Date(boundary.getTime() - 86_400_000)
      })
    ).toBe("active");
  });
});

describe("evaluateWorkspaceOperation", () => {
  it("allows paid-only operations for administrators in Active and blocks them in Archive", () => {
    for (const operation of PAID_ONLY_OPERATIONS) {
      const request: OperationRequest = { kind: "paid_only", operation };
      expect(
        evaluateWorkspaceOperation({ role: "organization_admin", entitlement: "active", request })
      ).toMatchObject({ allowed: true });
      expect(
        evaluateWorkspaceOperation({ role: "organization_admin", entitlement: "archive", request })
      ).toEqual({ allowed: false, entitlement: "archive", code: "workspace_read_only" });
      for (const role of ["finance_auditor", "contributor"] as const) {
        for (const entitlement of entitlements) {
          expect(evaluateWorkspaceOperation({ role, entitlement, request })).toMatchObject({
            allowed: false,
            code: "role_not_permitted"
          });
        }
      }
    }
  });

  it("denies every Gas Tank top-up in Archive, including for administrators", () => {
    const request: OperationRequest = { kind: "gas_tank_top_up" };
    expect(
      evaluateWorkspaceOperation({ role: "organization_admin", entitlement: "active", request })
    ).toMatchObject({ allowed: true });
    expect(
      evaluateWorkspaceOperation({ role: "organization_admin", entitlement: "archive", request })
    ).toEqual({
      allowed: false,
      entitlement: "archive",
      code: "gas_tank_top_up_unavailable_in_archive"
    });
    for (const role of ["finance_auditor", "contributor"] as const) {
      for (const entitlement of entitlements) {
        expect(evaluateWorkspaceOperation({ role, entitlement, request })).toMatchObject({
          allowed: false,
          code: "role_not_permitted"
        });
      }
    }
  });

  it("limits Gas Tank balance and budget visibility to administrators in both states", () => {
    for (const entitlement of entitlements) {
      expect(
        evaluateWorkspaceOperation({
          role: "organization_admin",
          entitlement,
          request: { kind: "gas_tank_view" }
        })
      ).toMatchObject({ allowed: true });
      for (const role of ["finance_auditor", "contributor"] as const) {
        expect(
          evaluateWorkspaceOperation({ role, entitlement, request: { kind: "gas_tank_view" } })
        ).toMatchObject({ allowed: false, code: "role_not_permitted" });
      }
    }
  });

  it("defines exactly four sponsored families with CloseAccount inside the lifecycle family", () => {
    expect(new Set(Object.values(SPONSORED_FAMILY_BY_OPERATION))).toEqual(
      new Set([
        "confidential_account_lifecycle",
        "payroll_claim_settlement",
        "contributor_cash_out",
        "administrator_recovery"
      ])
    );
    expect(SPONSORED_FAMILY_BY_OPERATION.confidential_account_close).toBe(
      "confidential_account_lifecycle"
    );
    expect(SPONSORED_FAMILY_BY_OPERATION.confidential_account_setup).toBe(
      "confidential_account_lifecycle"
    );
  });

  it("only lets administrators run recovery and never lets them sign contributor operations", () => {
    for (const entitlement of entitlements) {
      expect(
        evaluateWorkspaceOperation({
          role: "organization_admin",
          entitlement,
          request: {
            kind: "sponsored",
            operation: "payroll_recovery",
            qualifyingAllocation: "qualifying"
          }
        })
      ).toMatchObject({ allowed: true });
      for (const operation of SPONSORED_OPERATIONS.filter((item) => item !== "payroll_recovery")) {
        expect(
          evaluateWorkspaceOperation({
            role: "organization_admin",
            entitlement,
            request: { kind: "sponsored", operation, qualifyingAllocation: "qualifying" }
          })
        ).toMatchObject({ allowed: false, code: "role_not_permitted" });
      }
      for (const operation of SPONSORED_OPERATIONS) {
        expect(
          evaluateWorkspaceOperation({
            role: "finance_auditor",
            entitlement,
            request: { kind: "sponsored", operation, qualifyingAllocation: "qualifying" }
          })
        ).toMatchObject({ allowed: false, code: "role_not_permitted" });
      }
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement,
          request: {
            kind: "sponsored",
            operation: "payroll_recovery",
            qualifyingAllocation: "qualifying"
          }
        })
      ).toMatchObject({ allowed: false, code: "role_not_permitted" });
    }
  });

  it("sponsors all contributor families in Active without an allocation lookup", () => {
    for (const operation of [
      "confidential_account_setup",
      "confidential_account_close",
      "payroll_claim_settlement",
      "contributor_cash_out"
    ] as const) {
      const decision = evaluateWorkspaceOperation({
        role: "contributor",
        entitlement: "active",
        request: { kind: "sponsored", operation }
      });
      expect(decision).toMatchObject({
        allowed: true,
        sponsorship: {
          feePayer: "gas_tank",
          archiveBudgetRequired: false,
          requiresActorSignature: true
        }
      });
    }
  });

  it("sponsors allocation-scoped operations in Archive only for a qualifying allocation", () => {
    for (const operation of [
      "confidential_account_setup",
      "payroll_claim_settlement"
    ] as const) {
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement: "archive",
          request: { kind: "sponsored", operation, qualifyingAllocation: "qualifying" }
        })
      ).toMatchObject({ allowed: true, sponsorship: { archiveBudgetRequired: true } });
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement: "archive",
          request: { kind: "sponsored", operation, qualifyingAllocation: "not_qualifying" }
        })
      ).toEqual({ allowed: false, entitlement: "archive", code: "archive_allocation_not_qualifying" });
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement: "archive",
          request: { kind: "sponsored", operation, qualifyingAllocation: "evidence_unavailable" }
        })
      ).toEqual({ allowed: false, entitlement: "archive", code: "archive_evidence_unavailable" });
      // A missing lookup result fails closed, it is never treated as qualifying.
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement: "archive",
          request: { kind: "sponsored", operation }
        })
      ).toMatchObject({ allowed: false });
    }
    expect(
      evaluateWorkspaceOperation({
        role: "organization_admin",
        entitlement: "archive",
        request: {
          kind: "sponsored",
          operation: "payroll_recovery",
          qualifyingAllocation: "not_qualifying"
        }
      })
    ).toMatchObject({ allowed: false, code: "archive_allocation_not_qualifying" });
  });

  it("keeps cash-out and CloseAccount available in Archive under the frozen budget", () => {
    for (const operation of ["contributor_cash_out", "confidential_account_close"] as const) {
      expect(
        evaluateWorkspaceOperation({
          role: "contributor",
          entitlement: "archive",
          request: { kind: "sponsored", operation }
        })
      ).toMatchObject({ allowed: true, sponsorship: { archiveBudgetRequired: true } });
    }
  });

  it("offers the own-SOL fallback to cash-out only", () => {
    for (const operation of SPONSORED_OPERATIONS) {
      const decision = evaluateWorkspaceOperation({
        role: operation === "payroll_recovery" ? "organization_admin" : "contributor",
        entitlement: "active",
        request: { kind: "sponsored", operation, qualifyingAllocation: "qualifying" }
      });
      expect(decision.allowed).toBe(true);
      if (decision.allowed) {
        expect(decision.sponsorship?.ownSolFallbackAllowed).toBe(operation === "contributor_cash_out");
      }
    }
  });

  it("is a total function of role, entitlement and request", () => {
    for (const role of roles) {
      for (const entitlement of entitlements) {
        const decision = evaluateWorkspaceOperation({
          role,
          entitlement,
          request: { kind: "gas_tank_top_up" }
        });
        expect(decision.entitlement).toBe(entitlement);
      }
    }
  });
});

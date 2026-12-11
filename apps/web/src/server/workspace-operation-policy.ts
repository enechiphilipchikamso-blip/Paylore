import type { WorkspaceRole } from "./authorization-policy";

/**
 * Single server-authoritative decision for every subscription-sensitive operation.
 *
 * Active:  the workspace has a verified, reconciled subscription and server time is
 *          before the paid-through boundary (a scheduled cancellation changes nothing
 *          before that boundary).
 * Archive: the boundary has passed without a verified renewal, or the workspace never
 *          activated. Archive keeps history and the narrowly defined qualifying
 *          obligations available, blocks new paid-only work and every Gas Tank top-up.
 *
 * The decision is pure so routes, services and tests all share one definition. It never
 * reads the clock, the database or the chain; callers pass facts in.
 */
export type WorkspaceEntitlement = "active" | "archive";

export function resolveWorkspaceEntitlement(input: {
  status: string | null | undefined;
  periodEnd: Date | null | undefined;
  now: Date;
}): WorkspaceEntitlement {
  if (input.status !== "active" && input.status !== "cancel_scheduled") {
    return "archive";
  }
  if (!input.periodEnd || Number.isNaN(input.periodEnd.getTime())) {
    return "archive";
  }
  return input.now.getTime() < input.periodEnd.getTime() ? "active" : "archive";
}

/** Operations that create new paid-only state and are blocked in Read-Only Archive. */
export const PAID_ONLY_OPERATIONS = [
  "payroll_create",
  "payroll_import",
  "payroll_finalize",
  "payroll_escrow_funding",
  "contributor_invite",
  "contributor_import",
  "contributor_manage",
  "role_change",
  "settings_edit",
  "reserve_funding",
  "gas_tank_initialize",
  "retention_manage"
] as const;
export type PaidOnlyOperation = (typeof PAID_ONLY_OPERATIONS)[number];

/** The four sponsored families. CloseAccount belongs to the account lifecycle family. */
export const SPONSORED_OPERATIONS = [
  "confidential_account_setup",
  "confidential_account_close",
  "payroll_claim_settlement",
  "contributor_cash_out",
  "payroll_recovery"
] as const;
export type SponsoredOperation = (typeof SPONSORED_OPERATIONS)[number];

export type SponsoredFamily =
  | "confidential_account_lifecycle"
  | "payroll_claim_settlement"
  | "contributor_cash_out"
  | "administrator_recovery";

export const SPONSORED_FAMILY_BY_OPERATION: Record<
  SponsoredOperation,
  SponsoredFamily
> = {
  confidential_account_setup: "confidential_account_lifecycle",
  confidential_account_close: "confidential_account_lifecycle",
  payroll_claim_settlement: "payroll_claim_settlement",
  contributor_cash_out: "contributor_cash_out",
  payroll_recovery: "administrator_recovery"
};

/** Roles that may initiate and sign each sponsored operation. Admins never sign a contributor's claim. */
const SPONSORED_OPERATION_ROLE: Record<SponsoredOperation, WorkspaceRole> = {
  confidential_account_setup: "contributor",
  confidential_account_close: "contributor",
  payroll_claim_settlement: "contributor",
  contributor_cash_out: "contributor",
  payroll_recovery: "organization_admin"
};

/** Allocation-scoped operations are the only ones Archive may sponsor for a qualifying allocation. */
const ALLOCATION_SCOPED: ReadonlySet<SponsoredOperation> = new Set([
  "confidential_account_setup",
  "payroll_claim_settlement",
  "payroll_recovery"
]);

export type QualifyingAllocationState =
  | "qualifying"
  | "not_qualifying"
  | "evidence_unavailable";

export type OperationRequest =
  | { kind: "paid_only"; operation: PaidOnlyOperation }
  | { kind: "gas_tank_top_up" }
  | { kind: "gas_tank_view" }
  | {
      kind: "sponsored";
      operation: SponsoredOperation;
      /** Required for allocation-scoped operations; ignored for cash-out and CloseAccount. */
      qualifyingAllocation?: QualifyingAllocationState;
    };

export type OperationDenialCode =
  | "role_not_permitted"
  | "workspace_read_only"
  | "gas_tank_top_up_unavailable_in_archive"
  | "archive_allocation_not_qualifying"
  | "archive_evidence_unavailable";

export type SponsorshipPlan = {
  family: SponsoredFamily;
  feePayer: "gas_tank";
  /** Archive spending must be reserved against the frozen sponsor budget before signing. */
  archiveBudgetRequired: boolean;
  /** Only cash-out may fall back to the contributor's own SOL, and only after an explicit choice. */
  ownSolFallbackAllowed: boolean;
  /** Every sponsored transaction still needs the acting person's own signature. */
  requiresActorSignature: true;
};

export type OperationDecision =
  | { allowed: true; entitlement: WorkspaceEntitlement; sponsorship: SponsorshipPlan | null }
  | { allowed: false; entitlement: WorkspaceEntitlement; code: OperationDenialCode };

export function evaluateWorkspaceOperation(input: {
  role: WorkspaceRole;
  entitlement: WorkspaceEntitlement;
  request: OperationRequest;
}): OperationDecision {
  const { role, entitlement, request } = input;
  const deny = (code: OperationDenialCode): OperationDecision => ({
    allowed: false,
    entitlement,
    code
  });

  switch (request.kind) {
    case "gas_tank_view":
      return role === "organization_admin"
        ? { allowed: true, entitlement, sponsorship: null }
        : deny("role_not_permitted");

    case "gas_tank_top_up":
      if (role !== "organization_admin") return deny("role_not_permitted");
      // No Paylore-controlled process may fund the Gas Tank in Archive, for any reason.
      return entitlement === "active"
        ? { allowed: true, entitlement, sponsorship: null }
        : deny("gas_tank_top_up_unavailable_in_archive");

    case "paid_only":
      if (role !== "organization_admin") return deny("role_not_permitted");
      return entitlement === "active"
        ? { allowed: true, entitlement, sponsorship: null }
        : deny("workspace_read_only");

    case "sponsored": {
      if (role !== SPONSORED_OPERATION_ROLE[request.operation]) {
        return deny("role_not_permitted");
      }
      const plan: SponsorshipPlan = {
        family: SPONSORED_FAMILY_BY_OPERATION[request.operation],
        feePayer: "gas_tank",
        archiveBudgetRequired: entitlement === "archive",
        ownSolFallbackAllowed: request.operation === "contributor_cash_out",
        requiresActorSignature: true
      };
      if (entitlement === "active") {
        return { allowed: true, entitlement, sponsorship: plan };
      }
      if (!ALLOCATION_SCOPED.has(request.operation)) {
        // Cash-out and eligible CloseAccount protect contributor-owned balances and rent.
        return { allowed: true, entitlement, sponsorship: plan };
      }
      if (request.qualifyingAllocation === "qualifying") {
        return { allowed: true, entitlement, sponsorship: plan };
      }
      return deny(
        request.qualifyingAllocation === "evidence_unavailable"
          ? "archive_evidence_unavailable"
          : "archive_allocation_not_qualifying"
      );
    }
  }
}

/** Operations whose denial text must never reveal subscription state to a contributor. */
export const CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE =
  "sponsorship_unavailable" as const;

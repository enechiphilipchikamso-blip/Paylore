import "server-only";

import type { Database } from "@paylore/database";
import type { WorkspaceRole } from "./authorization-policy";
import { assessAllocationQualification, type QualifyingAllocationAssessment } from "./qualifying-allocation";
import { readWorkspaceEntitlement } from "./workspace-entitlement";
import {
  evaluateWorkspaceOperation,
  type OperationDecision,
  type QualifyingAllocationState,
  type WorkspaceEntitlement
} from "./workspace-operation-policy";

export type SponsoredAllocationOperation = "payroll_claim_settlement" | "payroll_recovery";

export type SponsoredAllocationAuthorization = {
  entitlement: WorkspaceEntitlement;
  decision: OperationDecision;
  /** Present only in Read-Only Archive, where the allocation has to qualify. */
  assessment: QualifyingAllocationAssessment | null;
};

/**
 * One server-authoritative decision for the two allocation-scoped sponsored
 * families: a contributor's claim settlement and an administrator's recovery.
 *
 * While Active the workspace's role rules decide. In Read-Only Archive the
 * allocation must be a qualifying pre-expiry allocation (finalized before the
 * boundary, durably linked to its named beneficiary, Claim PDA verified
 * UNCLAIMED). A claim may resume its own in-flight settlement and a recovery its
 * own in-flight recovery, but a claim whose settlement is in flight is never
 * recovered and a recovered claim is never claimed. Missing or unreconciled
 * evidence fails closed.
 */
export async function authorizeSponsoredAllocationOperation(
  db: Database,
  input: {
    workspaceId: string;
    role: WorkspaceRole;
    operation: SponsoredAllocationOperation;
    runId: string;
    allocationId: string;
    /** `null` for administrator recovery: the allocation's recorded beneficiary is used. */
    beneficiary: { contributorId: string; walletAddress: string | null } | null;
    now?: Date;
  }
): Promise<SponsoredAllocationAuthorization> {
  const state = await readWorkspaceEntitlement(db, input.workspaceId, input.now);
  let assessment: QualifyingAllocationAssessment | null = null;
  let qualifying: QualifyingAllocationState | undefined;
  if (state.entitlement === "archive") {
    if (!state.paidThroughBoundary) {
      qualifying = "not_qualifying";
    } else {
      assessment = await assessAllocationQualification(db, {
        workspaceId: input.workspaceId,
        runId: input.runId,
        allocationId: input.allocationId,
        paidThroughBoundary: state.paidThroughBoundary,
        beneficiary: input.beneficiary,
        purpose: input.operation === "payroll_recovery" ? "recovery" : "claim"
      });
      qualifying = assessment.state;
    }
  }
  return {
    entitlement: state.entitlement,
    assessment,
    decision: evaluateWorkspaceOperation({
      role: input.role,
      entitlement: state.entitlement,
      request: { kind: "sponsored", operation: input.operation, qualifyingAllocation: qualifying }
    })
  };
}

/**
 * The preflight every Archive-sponsored allocation operation needs: the frozen
 * budget must be able to cover at least one maximum-cost sponsored transaction,
 * so a claim or recovery is not started that the budget cannot finish.
 */
export const ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS = 20_000_000n;

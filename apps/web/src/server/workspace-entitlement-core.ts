import { getWorkspaceSubscription, type Database } from "@paylore/database";
import type { WorkspaceRole } from "./authorization-policy";
import {
  evaluateWorkspaceOperation,
  resolveWorkspaceEntitlement,
  type OperationDecision,
  type OperationRequest,
  type PaidOnlyOperation,
  type WorkspaceEntitlement
} from "./workspace-operation-policy";

/**
 * Runtime-neutral entitlement reads and service-level guards.
 *
 * This module holds no secret, no browser global and no `server-only` marker, so the Next.js
 * adapter (`workspace-entitlement.ts`) and standalone Netlify functions call exactly the same
 * code. It only needs a database handle: the paid-through boundary is read from the verified
 * subscription and compared with a trusted `now`, so a stale stored status, an unvisited
 * workspace or a job that has not run cannot keep a workspace Active past its boundary.
 */

export type WorkspaceEntitlementState = {
  entitlement: WorkspaceEntitlement;
  subscription: Awaited<ReturnType<typeof getWorkspaceSubscription>>;
  /** The paid-through boundary of the last verified paid period; null if the workspace never activated. */
  paidThroughBoundary: Date | null;
};

/** Reads server time and the stored subscription once and resolves Active or Read-Only Archive. */
export async function readWorkspaceEntitlement(
  db: Database,
  workspaceId: string,
  now: Date = new Date()
): Promise<WorkspaceEntitlementState> {
  const subscription = await getWorkspaceSubscription(db, workspaceId, now);
  return {
    entitlement: resolveWorkspaceEntitlement({
      status: subscription?.status,
      periodEnd: subscription?.periodEnd,
      now
    }),
    subscription,
    paidThroughBoundary: subscription?.periodEnd ?? null
  };
}

export async function authorizeWorkspaceOperation(
  db: Database,
  input: {
    workspaceId: string;
    role: WorkspaceRole;
    request: OperationRequest;
    now?: Date;
  }
): Promise<WorkspaceEntitlementState & { decision: OperationDecision }> {
  const state = await readWorkspaceEntitlement(db, input.workspaceId, input.now);
  return {
    ...state,
    decision: evaluateWorkspaceOperation({
      role: input.role,
      entitlement: state.entitlement,
      request: input.request
    })
  };
}

/** Thrown by service code that must never run while the workspace is a Read-Only Archive. */
export class WorkspaceArchiveOperationDeniedError extends Error {
  constructor(readonly code: "gas_tank_top_up_unavailable_in_archive" | "workspace_read_only") {
    super(code);
    this.name = "WorkspaceArchiveOperationDeniedError";
  }
}

/**
 * Service-level top-up denial. Archive blocks EVERY Paylore-controlled Gas Tank
 * top-up: the administrator routes, funding transaction construction and
 * submission, and any job, worker or handler that would fund the Gas Tank. Routes
 * check first for a clean response, but the services check again so that no
 * caller can reach a funding path without passing the policy.
 */
export async function assertGasTankTopUpAllowed(
  db: Database,
  workspaceId: string,
  now?: Date
): Promise<void> {
  const { decision } = await authorizeWorkspaceOperation(db, {
    workspaceId,
    role: "organization_admin",
    request: { kind: "gas_tank_top_up" },
    now
  });
  if (!decision.allowed) {
    throw new WorkspaceArchiveOperationDeniedError("gas_tank_top_up_unavailable_in_archive");
  }
}

/** Service-level guard for paid-only Gas Tank maintenance (initialize, restore). */
export async function assertWorkspaceActiveForPaidOperation(
  db: Database,
  workspaceId: string,
  operation: PaidOnlyOperation,
  now?: Date
): Promise<void> {
  const { decision } = await authorizeWorkspaceOperation(db, {
    workspaceId,
    role: "organization_admin",
    request: { kind: "paid_only", operation },
    now
  });
  if (!decision.allowed) throw new WorkspaceArchiveOperationDeniedError("workspace_read_only");
}

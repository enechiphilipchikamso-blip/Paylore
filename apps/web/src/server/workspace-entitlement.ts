import "server-only";

import { NextResponse } from "next/server";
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

/** HTTP mapping for administrator-facing denials. Contributor routes map to neutral codes themselves. */
export function operationDenialResponse(
  decision: Extract<OperationDecision, { allowed: false }>
): NextResponse {
  switch (decision.code) {
    case "role_not_permitted":
      return NextResponse.json({ error: "workspace_access_denied" }, { status: 403 });
    case "workspace_read_only":
      return NextResponse.json({ error: "workspace_read_only" }, { status: 409 });
    case "gas_tank_top_up_unavailable_in_archive":
      return NextResponse.json(
        { error: "gas_tank_top_up_unavailable_in_archive" },
        { status: 409 }
      );
    case "archive_allocation_not_qualifying":
    case "archive_evidence_unavailable":
      return NextResponse.json({ error: decision.code }, { status: 409 });
  }
}

/**
 * Shared guard for every paid-only route. Returns a response to send when the workspace is in
 * Read-Only Archive (or the caller's role may not run the operation), otherwise null.
 */
export async function denyPaidOnlyOperation(
  db: Database,
  workspaceId: string,
  operation: PaidOnlyOperation,
  role: WorkspaceRole = "organization_admin"
): Promise<NextResponse | null> {
  const { decision } = await authorizeWorkspaceOperation(db, {
    workspaceId,
    role,
    request: { kind: "paid_only", operation }
  });
  return decision.allowed ? null : operationDenialResponse(decision);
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

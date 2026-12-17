import "server-only";

import { NextResponse } from "next/server";
import type { Database } from "@paylore/database";
import type { WorkspaceRole } from "./authorization-policy";
import {
  authorizeWorkspaceOperation
} from "./workspace-entitlement-core";
import type { OperationDecision, PaidOnlyOperation } from "./workspace-operation-policy";

// The evaluation, the service-level guards and their error type live in the runtime-neutral
// core so standalone Netlify functions run the identical code. This Next.js entry point adds
// only the HTTP mapping, which needs `next/server`.
export {
  assertGasTankTopUpAllowed,
  assertWorkspaceActiveForPaidOperation,
  authorizeWorkspaceOperation,
  readWorkspaceEntitlement,
  WorkspaceArchiveOperationDeniedError,
  type WorkspaceEntitlementState
} from "./workspace-entitlement-core";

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

import { NextResponse } from "next/server";
import { z } from "zod";
import { getPayrollClaimEscrow, getWorkspaceForUser, getWorkspacePayrollRun } from "@paylore/database";
import { clearSessionCookie, getSessionState } from "../../../../../../../../../../server/session";
import { getDatabase } from "../../../../../../../../../../server/db";
import { assertSameOrigin, RequestSecurityError } from "../../../../../../../../../../server/security";
import { logServerFailure, logServerRejection } from "../../../../../../../../../../server/server-error-log";
import {
  PayrollConfidentialRecoveryError,
  recoverPayrollAllocation
} from "../../../../../../../../../../server/solana/payroll-confidential-recovery";
import { ArchiveSponsorBudgetError, readArchiveBudgetRemaining } from "../../../../../../../../../../server/archive-sponsor-budget";
import { notifyArchiveObligationNeedsRenewal } from "../../../../../../../../../../server/archive-obligation-notice";
import {
  ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS,
  authorizeSponsoredAllocationOperation
} from "../../../../../../../../../../server/sponsored-allocation-policy";
import { operationDenialResponse } from "../../../../../../../../../../server/workspace-entitlement";

type RouteContext = {
  params: Promise<{ workspaceId: string; runId: string; allocationId: string }>;
};

const recoverySchema = z.object({
  signature: z.string().min(32).max(128).nullable().optional(),
  phase: z.enum(["proof_setup", "reserve_balance_apply", "recovery"]).nullable().optional(),
  reason: z.enum([
    "incorrect_allocation",
    "contributor_left_before_claim",
    "payroll_correction",
    "other"
  ]),
  note: z.string().trim().max(500).nullable().optional()
}).strict();

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authorize(workspaceId: string) {
  const session = await getSessionState();
  if (session.status !== "authenticated") {
    await clearSessionCookie();
    return {
      response: NextResponse.json({ error: "authentication_required" }, { status: 401 })
    } as const;
  }
  const db = getDatabase();
  const membership = await getWorkspaceForUser(db, session.session.userId, workspaceId);
  if (!membership || membership.role !== "organization_admin") {
    return {
      response: NextResponse.json({ error: "workspace_access_denied" }, { status: 403 })
    } as const;
  }
  return { db, session: session.session } as const;
}

export async function GET(_request: Request, { params }: RouteContext): Promise<Response> {
  try {
    const { workspaceId, runId, allocationId } = await params;
    const access = await authorize(workspaceId);
    if ("response" in access) return access.response!;

    const escrow = await getPayrollClaimEscrow(access.db, workspaceId, allocationId);
    if (!escrow || escrow.workspaceId !== workspaceId || escrow.payrollRunId !== runId) {
      return NextResponse.json({ status: "not_available" }, {
        headers: { "Cache-Control": "no-store" }
      });
    }
    const status = escrow.status;
    return NextResponse.json({
      status,
      reason: status === "recovery_pending" ? escrow.recoveryReason : null,
      note: status === "recovery_pending" ? escrow.recoveryReasonNote : null,
      recoverySignature: status === "recovery_pending" ? escrow.recoverySignature : null,
      recoveryApplySignature: status === "recovery_pending" ? escrow.recoveryApplySignature : null,
      proofSetupSignature: status === "recovery_pending"
        ? escrow.recoveryContextSignatures.at(-1) ?? null
        : null
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "payroll_recovery_status_unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" }
    });
  }
}

export async function POST(request: Request, { params }: RouteContext): Promise<Response> {
  try {
    assertSameOrigin(request);
    const { workspaceId, runId, allocationId } = await params;
    const access = await authorize(workspaceId);
    if ("response" in access) return access.response!;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "invalid_recovery_request" }, { status: 400 });
    }
    const parsed = recoverySchema.safeParse(body);
    if (!parsed.success || (parsed.data.reason === "other" && !parsed.data.note?.trim())) {
      return NextResponse.json({ error: "invalid_recovery_request" }, { status: 400 });
    }

    // Recovery is one of the four sponsored families. While Active the role
    // rules decide. In Read-Only Archive only a qualifying pre-expiry UNCLAIMED
    // allocation (or the remaining steps of a recovery already in flight) may be
    // recovered, and only from the frozen Archive budget: Paylore never tops the
    // Gas Tank up. An allocation that is already recovered is only reported back.
    const payroll = await getWorkspacePayrollRun(access.db, workspaceId, runId);
    const current = payroll?.allocations.find((row) => row.id === allocationId);
    if (current?.status !== "recovered") {
      const authorization = await authorizeSponsoredAllocationOperation(access.db, {
        workspaceId,
        role: "organization_admin",
        operation: "payroll_recovery",
        runId,
        allocationId,
        beneficiary: null
      });
      if (!authorization.decision.allowed) return operationDenialResponse(authorization.decision);
      if (authorization.entitlement === "archive") {
        const remaining = await readArchiveBudgetRemaining(access.db, workspaceId);
        if (remaining === null || remaining < ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS) {
          // The obligation stays unresolved: no top-up and no other fee payer.
          await notifyArchiveObligationNeedsRenewal(access.db, { workspaceId });
          return NextResponse.json({ error: "archive_budget_exhausted", retryable: false }, {
            status: 409, headers: { "Cache-Control": "no-store" }
          });
        }
      }
    }

    const result = await recoverPayrollAllocation(access.db, {
      workspaceId,
      runId,
      allocationId,
      actorUserId: access.session.userId,
      reason: parsed.data.reason,
      note: parsed.data.reason === "other" ? parsed.data.note!.trim() : null,
      signature: parsed.data.signature ?? null,
      phase: parsed.data.phase ?? null
    });
    const valueTransferred = result.status === "recovered" || result.status === "already_reconciled";
    const responseBody = {
      status: result.status,
      signature: result.signature ?? null,
      phase: result.phase ?? null,
      valueTransferred,
      ...(result.status === "pending"
        ? { message: "Recovery is being reconciled. Do not submit a second recovery." }
        : {}),
      ...(result.status === "retry_ready"
        ? { message: "No recovery transfer was finalized. Review the status before retrying." }
        : {}),
      ...(result.warning ? { warning: result.warning } : {})
    };
    return NextResponse.json(responseBody, {
      status: result.status === "pending" ? 202 : result.status === "workspace_busy" ? 409 : 200,
      headers: { "Cache-Control": "no-store" }
    });
  } catch (error) {
    if (error instanceof RequestSecurityError) {
      return NextResponse.json({ error: "request_not_allowed" }, { status: 403 });
    }
    if (error instanceof ArchiveSponsorBudgetError) {
      // The frozen Archive budget ran out part-way. Nothing else pays; the
      // administrator is told that renewal restores Active status and funding.
      if (error.code === "archive_budget_exhausted" || error.code === "archive_budget_unavailable") {
        const { workspaceId } = await params;
        await notifyArchiveObligationNeedsRenewal(getDatabase(), { workspaceId });
      }
      logServerRejection("payroll_recovery_archive_budget_refused", error.code, 409);
      return NextResponse.json({ error: error.code, retryable: false }, {
        status: 409, headers: { "Cache-Control": "no-store" }
      });
    }
    if (error instanceof PayrollConfidentialRecoveryError) {
      logServerRejection("payroll_recovery_rejected", error.code, error.statusCode);
      return NextResponse.json({
        error: error.code,
        retryable: error.statusCode === 503
      }, {
        status: error.statusCode,
        headers: { "Cache-Control": "no-store" }
      });
    }
    logServerFailure("payroll_recovery_submission_failed", error);
    return NextResponse.json(
      { error: "payroll_recovery_submission_failed" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}

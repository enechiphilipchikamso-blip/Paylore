import { NextResponse } from "next/server";
import { findWorkspaceContributorByWallet, getWorkspaceForUser, getWorkspacePayrollRun, recordWorkspaceNonFinancialOutcome } from "@paylore/database";
import { getDatabase } from "../../../../../../../../../../server/db";
import { clearSessionCookie, getSessionState } from "../../../../../../../../../../server/session";
import { assertSameOrigin, RequestSecurityError } from "../../../../../../../../../../server/security";
import { logServerFailure, logServerProgress, logServerRejection } from "../../../../../../../../../../server/server-error-log";
import { PayrollConfidentialSettlementError, settleContributorPayrollAllocation } from "../../../../../../../../../../server/solana/payroll-confidential-settlement";
import { ArchiveSponsorBudgetError, readArchiveBudgetRemaining } from "../../../../../../../../../../server/archive-sponsor-budget";
import { notifyArchiveObligationNeedsRenewal } from "../../../../../../../../../../server/archive-obligation-notice";
import {
  ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS,
  authorizeSponsoredAllocationOperation
} from "../../../../../../../../../../server/sponsored-allocation-policy";
import { CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE } from "../../../../../../../../../../server/workspace-operation-policy";

type RouteContext = { params: Promise<{ workspaceId: string; runId: string; allocationId: string }> };
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Settlement codes that only say the company cannot sponsor the claim right now:
 * Gas Tank state, subscription state and the Archive budget are administration
 * information, so a contributor gets the one neutral answer for all of them.
 */
const NEUTRAL_SETTLEMENT_CODES = new Set([
  "gas_tank_insufficient_balance",
  "gas_tank_not_initialized",
  "gas_tank_daily_sponsorship_limit"
]);

function sponsorshipUnavailable(): NextResponse {
  return NextResponse.json(
    { error: CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE },
    { status: 409, headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: Request, { params }: RouteContext) {
  let workspaceIdForNotice: string | null = null;
  try {
    assertSameOrigin(request);
    const { workspaceId, runId, allocationId } = await params;
    workspaceIdForNotice = workspaceId;
    const session = await getSessionState();
    if (session.status !== "authenticated") {
      await clearSessionCookie();
      return NextResponse.json({ error: "authentication_required" }, { status: 401 });
    }
    const wallet = session.session.walletAddress;
    if (!wallet) return NextResponse.json({ error: "authenticated_wallet_required" }, { status: 403 });
    const db = getDatabase();
    const workspace = await getWorkspaceForUser(db, session.session.userId, workspaceId);
    if (!workspace || workspace.role !== "contributor") return NextResponse.json({ error: "workspace_access_denied" }, { status: 403 });
    const contributor = await findWorkspaceContributorByWallet(db, workspaceId, wallet);
    if (!contributor || contributor.lifecycle === "left") return NextResponse.json({ error: "contributor_record_not_found" }, { status: 404 });
    const payroll = await getWorkspacePayrollRun(db, workspaceId, runId);
    const allocation = payroll?.allocations.find((item) => item.id === allocationId);
    if (!allocation || allocation.contributorId !== contributor.id || allocation.contributorWalletAddress !== wallet) {
      return NextResponse.json({ error: "payroll_allocation_not_found" }, { status: 404 });
    }
    // Claim settlement is one of the four sponsored families. Active workspaces
    // sponsor it; a Read-Only Archive sponsors it only for the named beneficiary
    // of a qualifying pre-expiry allocation, from the frozen Archive budget. A
    // claim that already settled is only reported back: nothing is sponsored.
    if (allocation.status !== "claimed") {
      const authorization = await authorizeSponsoredAllocationOperation(db, {
        workspaceId,
        role: "contributor",
        operation: "payroll_claim_settlement",
        runId,
        allocationId,
        beneficiary: { contributorId: contributor.id, walletAddress: wallet }
      });
      if (!authorization.decision.allowed) {
        // Missing or unreconciled evidence fails closed too; the obligation stays
        // unresolved and the contributor only learns that sponsorship is unavailable.
        logServerRejection("payroll_claim_sponsorship_refused", authorization.decision.code, 409, {
          workspaceId, runId, allocationId
        });
        return sponsorshipUnavailable();
      }
      if (authorization.entitlement === "archive") {
        const remaining = await readArchiveBudgetRemaining(db, workspaceId);
        if (remaining === null || remaining < ARCHIVE_ALLOCATION_PREFLIGHT_LAMPORTS) {
          await notifyArchiveObligationNeedsRenewal(db, { workspaceId });
          return sponsorshipUnavailable();
        }
      }
    }
    let result: Awaited<ReturnType<typeof settleContributorPayrollAllocation>>;
    // A request the host cuts off at its time limit leaves no result and no error. The
    // started line without a matching finished line is what identifies that case.
    const attemptStartedAt = Date.now();
    logServerProgress("payroll_claim_attempt_started", {
      workspaceId, runId, allocationId, allocationStatus: allocation.status
    });
    try {
      result = await settleContributorPayrollAllocation(db, {
        workspaceId, runId, allocationId, contributorId: contributor.id,
        contributorAddress: wallet, contributorUserId: session.session.userId
      });
    } catch (error) {
      // Gas Tank and Archive-budget refusals are recorded under the one neutral
      // code: this ledger entry is read by Finance and Auditor members, who must
      // not learn Gas Tank balance, funding or Archive state from it.
      const errorCode = error instanceof ArchiveSponsorBudgetError ||
        (error instanceof PayrollConfidentialSettlementError && NEUTRAL_SETTLEMENT_CODES.has(error.code))
        ? CONTRIBUTOR_NEUTRAL_SPONSORSHIP_UNAVAILABLE
        : error instanceof PayrollConfidentialSettlementError ? error.code : "settlement_unavailable";
      const outcome = await recordWorkspaceNonFinancialOutcome(db, {
        workspaceId,
        idempotencyKey: `payroll-settlement-failure:${allocationId}:${errorCode}`,
        category: "payroll",
        entryType: "claim_settlement_failed",
        status: "failed",
        referenceType: "payroll_allocation",
        referenceId: allocationId,
        metadata: { runId, outcome: "failed", errorCode },
      }).catch(() => ({ status: "conflict" as const }));
      if (outcome.status === "conflict") {
        return NextResponse.json({ error: "payroll_settlement_failure_ledger_conflict" }, {
          status: 503, headers: { "Cache-Control": "no-store" }
        });
      }
      throw error;
    }
    logServerProgress("payroll_claim_attempt_finished", {
      workspaceId, runId, allocationId,
      status: result.status,
      stage: result.stage ?? null,
      elapsedMs: Date.now() - attemptStartedAt
    });
    if (result.status !== "claimed" && result.status !== "already_settled") {
      // A claim that ends without settling is logged with its result so a stuck claim can be traced.
      logServerRejection("payroll_claim_settlement_not_settled", result.status, 200, {
        workspaceId, runId, allocationId,
        warning: result.warning ?? null,
        stage: result.stage ?? null,
        signature: result.signature ?? null
      });
      const ledgerStatus = result.status === "pending" || result.status === "workspace_busy"
        ? "pending" as const : "failed" as const;
      const outcome = await recordWorkspaceNonFinancialOutcome(db, {
        workspaceId,
        idempotencyKey: `payroll-settlement-outcome:${allocationId}:${result.status}:${result.signature ?? "unsubmitted"}`,
        category: "payroll",
        entryType: `claim_settlement_${result.status}`,
        status: ledgerStatus,
        referenceType: "payroll_allocation",
        referenceId: allocationId,
        transactionSignature: result.signature ?? null,
        metadata: {
          runId,
          outcome: result.status,
          ...(result.warning ? { warning: result.warning } : {})
        }
      }).catch(() => ({ status: "conflict" as const }));
      if (outcome.status === "conflict") {
        return NextResponse.json({ error: "payroll_settlement_outcome_ledger_conflict" }, {
          status: 503, headers: { "Cache-Control": "no-store" }
        });
      }
    }
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (result.proofDurationMs !== undefined) headers["Server-Timing"] = "confidential-proof;dur=" + result.proofDurationMs.toFixed(2);
    return NextResponse.json({
      status: result.status,
      ...(result.signature ? { signature: result.signature } : {}),
      ...(result.amountBaseUnits ? { amountBaseUnits: result.amountBaseUnits } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
      ...(result.stage ? { stage: result.stage } : {})
    }, { headers });
  } catch (error) {
    if (error instanceof RequestSecurityError) return NextResponse.json({ error: "request_not_allowed" }, { status: 403 });
    if (error instanceof ArchiveSponsorBudgetError) {
      // The frozen Archive budget cannot sponsor this qualifying claim. It stays
      // unresolved and nothing else pays: the administrator is told that renewal
      // is needed, and the contributor only learns that sponsorship is unavailable.
      if (workspaceIdForNotice &&
          (error.code === "archive_budget_exhausted" || error.code === "archive_budget_unavailable")) {
        await notifyArchiveObligationNeedsRenewal(getDatabase(), { workspaceId: workspaceIdForNotice });
      }
      logServerRejection("payroll_claim_archive_budget_refused", error.code, 409);
      return sponsorshipUnavailable();
    }
    if (error instanceof PayrollConfidentialSettlementError && NEUTRAL_SETTLEMENT_CODES.has(error.code)) {
      logServerRejection("payroll_confidential_settlement_rejected", error.code, error.statusCode);
      return sponsorshipUnavailable();
    }
    if (error instanceof PayrollConfidentialSettlementError) {
      logServerRejection("payroll_confidential_settlement_rejected", error.code, error.statusCode);
      return NextResponse.json({ error: error.code }, { status: error.statusCode, headers: { "Cache-Control": "no-store" } });
    }
    logServerFailure("payroll_confidential_settlement_failed", error);
    return NextResponse.json({ error: "payroll_confidential_settlement_failed" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

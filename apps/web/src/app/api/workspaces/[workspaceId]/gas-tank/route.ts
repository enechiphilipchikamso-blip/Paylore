import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getWorkspaceDeletionState,
  getWorkspaceForUser,
  listGasTankUnsolicitedInbound,
  listUnresolvedGasTankCashOutOperations
} from "@paylore/database";
import { clearSessionCookie, getSessionState } from "../../../../../server/session";
import { assertSameOrigin, RequestSecurityError } from "../../../../../server/security";
import { getDatabase } from "../../../../../server/db";
import {
  GasTankFundingSubmissionError,
  getWorkspaceGasTankSnapshot,
  initializeWorkspaceGasTank,
  submitWorkspaceGasTankFunding,
  verifyAndRestoreWorkspaceGasTank,
  verifyWorkspaceGasTankFunding
} from "../../../../../server/gas-tank";
import { readSolanaRpc } from "../../../../../server/solana/rpc";
import { logServerFailure } from "../../../../../server/server-error-log";
import {
  authorizeWorkspaceOperation,
  operationDenialResponse,
  readWorkspaceEntitlement,
  WorkspaceArchiveOperationDeniedError
} from "../../../../../server/workspace-entitlement";
import { readArchiveBudgetOverview } from "../../../../../server/archive-sponsor-budget";
import { toUnresolvedCashOutView } from "../../../../../components/workspace/gas-tank-cash-out-cleanup-view";

const fundingLamports = z
  .string()
  .regex(/^[1-9]\d{0,19}$/)
  .refine((value) => BigInt(value) < (1n << 64n));
const signatureSchema = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("initialize") }),
  z.object({ action: z.literal("restore") }),
  z.object({
    action: z.literal("prepare_funding"),
    lamports: fundingLamports
  }),
  z.object({
    action: z.literal("submit_funding"),
    transactionBase64: z
      .string()
      .min(1)
      .max(1_024)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    lamports: fundingLamports
  }),
  z.object({
    action: z.literal("verify_funding"),
    signature: signatureSchema,
    lamports: fundingLamports
  })
]);

const LOW_BALANCE_LAMPORTS = 50_000_000n;
const MAX_REQUEST_BYTES = 2_048;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authorize(workspaceId: string) {
  const session = await getSessionState();
  if (session.status !== "authenticated") {
    await clearSessionCookie();
    return {
      response: NextResponse.json(
        { error: "authentication_required" },
        { status: 401 }
      )
    };
  }
  const db = getDatabase();
  const membership = await getWorkspaceForUser(
    db,
    session.session.userId,
    workspaceId
  );
  // Gas Tank balance, funding, low-balance state, the frozen Archive budget and
  // unsolicited inbound activity are administration information. Finance/Auditor
  // and Contributor members never receive them, from this API or any other.
  if (!membership || membership.role !== "organization_admin") {
    return {
      response: NextResponse.json(
        { error: "workspace_access_denied" },
        { status: 403 }
      )
    };
  }
  return { db, membership, session: session.session };
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  const { workspaceId } = await params;
  const access = await authorize(workspaceId);
  if ("response" in access) return access.response!;
  try {
    // Viewing balance, history and the Archive budget is allowed in both states.
    const view = await authorizeWorkspaceOperation(access.db, {
      workspaceId,
      role: "organization_admin",
      request: { kind: "gas_tank_view" }
    });
    if (!view.decision.allowed) return operationDenialResponse(view.decision);
    const gasTank = await getWorkspaceGasTankSnapshot(
      access.db,
      workspaceId
    );
    const archive = view.entitlement === "archive";
    const [archiveBudget, unsolicitedInbound, unresolvedCashOuts] = await Promise.all([
      archive ? readArchiveBudgetOverview(access.db, workspaceId) : Promise.resolve({ state: "not_archive" as const }),
      listGasTankUnsolicitedInbound(access.db, workspaceId),
      // Status only: a completed cash-out with unfinished cleanup is reported as such, no keys or signatures.
      listUnresolvedGasTankCashOutOperations(access.db, workspaceId)
    ]);
    return NextResponse.json({
      gasTank: gasTank
        ? {
            address: gasTank.address,
            balanceLamports: gasTank.balanceLamports,
            lowBalance:
              BigInt(gasTank.balanceLamports) < LOW_BALANCE_LAMPORTS,
            lastActivityAt: gasTank.lastActivityAt,
            updatedAt: gasTank.updatedAt
          }
        : null,
      entitlement: view.entitlement,
      archiveBudget,
      unsolicitedInbound: unsolicitedInbound.map((entry) => ({
        signature: entry.signature,
        lamports: entry.lamports,
        source: entry.source,
        recordedAt: entry.recordedAt
      })),
      unresolvedCashOuts: unresolvedCashOuts.map(toUnresolvedCashOutView)
    });
  } catch (error) {
    logServerFailure("gas_tank_snapshot_failed", error);
    return NextResponse.json(
      { error: "gas_tank_unavailable" },
      { status: 503 }
    );
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  try {
    assertSameOrigin(request);
    if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    const text = await request.text();
    if (text.length > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "invalid_gas_tank_action" }, { status: 400 });
    }
    const parsed = actionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "invalid_gas_tank_action" }, { status: 400 });
    }

    const { workspaceId } = await params;
    const access = await authorize(workspaceId);
    if ("response" in access) return access.response!;
    if (access.membership.role !== "organization_admin") {
      return NextResponse.json({ error: "workspace_access_denied" }, { status: 403 });
    }
    if (
      parsed.data.action === "initialize" ||
      parsed.data.action === "prepare_funding" ||
      parsed.data.action === "submit_funding"
    ) {
      const deletionState = await getWorkspaceDeletionState(
        access.db,
        workspaceId
      );
      if (
        deletionState?.deletionScheduledAt &&
        !deletionState.deletionCanceledAt
      ) {
        return NextResponse.json(
          { error: "workspace_deletion_pending" },
          { status: 409 }
        );
      }
    }
    // One server-authoritative policy decision per action. Funding the Gas Tank
    // (preparing, submitting or verifying a top-up) is refused in Read-Only
    // Archive for every reason; initialization and backup restore are paid-only.
    const { decision } = await authorizeWorkspaceOperation(access.db, {
      workspaceId,
      role: "organization_admin",
      request: parsed.data.action === "initialize" || parsed.data.action === "restore"
        ? { kind: "paid_only", operation: "gas_tank_initialize" }
        : { kind: "gas_tank_top_up" }
    });
    if (!decision.allowed) return operationDenialResponse(decision);

    if (parsed.data.action === "initialize") {
      const result = await initializeWorkspaceGasTank(access.db, workspaceId);
      return NextResponse.json({
        status: "ready",
        address: result.address,
        created: result.created
      });
    }
    if (parsed.data.action === "restore") {
      const result = await verifyAndRestoreWorkspaceGasTank(
        access.db,
        workspaceId
      );
      return NextResponse.json({
        status: "ready",
        address: result.address,
        restoredAt: result.restoredAt
      });
    }
    if (parsed.data.action === "prepare_funding") {
      const gasTank = await getWorkspaceGasTankSnapshot(
        access.db,
        workspaceId
      );
      if (!gasTank) {
        return NextResponse.json({ error: "gas_tank_not_initialized" }, { status: 409 });
      }
      const blockhash = await readSolanaRpc<{
        value: { blockhash: string; lastValidBlockHeight: number };
      }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
      return NextResponse.json({
        payer: access.session.walletAddress,
        destination: gasTank.address,
        lamports: parsed.data.lamports,
        blockhash: blockhash.value.blockhash,
        lastValidBlockHeight: blockhash.value.lastValidBlockHeight
      });
    }
    if (parsed.data.action === "submit_funding") {
      try {
        const submission = await submitWorkspaceGasTankFunding(access.db, {
          workspaceId,
          payer: access.session.walletAddress,
          transactionBase64: parsed.data.transactionBase64,
          expectedLamports: parsed.data.lamports
        });
        return NextResponse.json(submission, {
          status: submission.status === "submitted" ? 200 : 202
        });
      } catch (error) {
        if (error instanceof GasTankFundingSubmissionError) {
          return NextResponse.json(
            { error: error.code },
            { status: error.code === "funding_transaction_invalid" ? 400 : 409 }
          );
        }
        throw error;
      }
    }

    const verification = await verifyWorkspaceGasTankFunding(access.db, {
      workspaceId,
      payer: access.session.walletAddress,
      signature: parsed.data.signature,
      expectedLamports: parsed.data.lamports
    });
    if (verification.status === "pending") {
      return NextResponse.json(
        { status: "pending", signature: parsed.data.signature },
        { status: 202 }
      );
    }
    if (verification.status === "invalid") {
      return NextResponse.json(
        { error: "funding_transaction_not_eligible" },
        { status: 409 }
      );
    }
    return NextResponse.json({
      status: "finalized",
      duplicate: verification.duplicate,
      signature: parsed.data.signature
    });
  } catch (error) {
    if (error instanceof RequestSecurityError) {
      return NextResponse.json({ error: "request_not_allowed" }, { status: 403 });
    }
    if (error instanceof WorkspaceArchiveOperationDeniedError) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    if (
      error instanceof Error &&
      error.message === "WORKSPACE_DELETION_PENDING"
    ) {
      return NextResponse.json(
        { error: "workspace_deletion_pending" },
        { status: 409 }
      );
    }
    logServerFailure("gas_tank_action_failed", error);
    return NextResponse.json(
      { error: "gas_tank_operation_failed" },
      { status: 503 }
    );
  }
}

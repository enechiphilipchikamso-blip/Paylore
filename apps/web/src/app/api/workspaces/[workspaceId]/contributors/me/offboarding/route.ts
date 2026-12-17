import { NextResponse } from "next/server";
import { z } from "zod";
import {
  completeContributorOffboarding,
  getCompletedContributorOffboardingByWallet,
  findWorkspaceContributorByWallet,
  getContributorConfidentialAccount,
  getWorkspaceForUser,
  hasOpenContributorPayrollAllocations
} from "@paylore/database";
import { getDatabase } from "../../../../../../../server/db";
import { clearSessionCookie, getSessionState } from "../../../../../../../server/session";
import { assertSameOrigin, RequestSecurityError } from "../../../../../../../server/security";
import { loadPayloreConfig } from "../../../../../../../server/config";
import {
  resolveContributorAccountClose,
  type ContributorAccountCloseResolution
} from "../../../../../../../server/contributor-account-close";
import { logServerFailure } from "../../../../../../../server/server-error-log";

const preflightSchema = z.object({ action: z.literal("preflight") }).strict();
const leaveSchema = z.object({
  acknowledgement: z.literal("Acknowledge & Leave Workspace"),
  closeTransactionSignature: z.string().min(80).max(90).nullable()
}).strict();

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The response for an account whose close could not be settled. `null` means the close is
 * settled (or not needed) and the request may go on. A close that cannot be verified yet, or whose
 * evidence conflicts with the record, never completes offboarding.
 */
function unsettledCloseResponse(resolution: ContributorAccountCloseResolution): NextResponse | null {
  if (resolution.status === "reconciliation_required") {
    return NextResponse.json(
      { error: "confidential_account_close_reconciliation_pending" },
      { status: 409 }
    );
  }
  if (resolution.status === "manual_review") {
    return NextResponse.json(
      {
        error: resolution.reason === "stored_account_mismatch"
          ? "confidential_account_close_mismatch"
          : "confidential_account_close_manual_review"
      },
      { status: 409 }
    );
  }
  if (resolution.status === "unavailable") {
    // Nothing was learned about the account, so nothing is recorded and the request can be retried.
    return NextResponse.json({ error: "contributor_offboarding_failed" }, { status: 503 });
  }
  return null;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
) {
  try {
    assertSameOrigin(request);
    if (Number(request.headers.get("content-length") ?? 0) > 2048) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    const rawBody = await request.text();
    if (rawBody.length > 2048) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "offboarding_confirmation_required" }, { status: 400 });
    }
    const preflight = preflightSchema.safeParse(raw);
    const parsed = leaveSchema.safeParse(raw);
    if (!preflight.success && !parsed.success) {
      return NextResponse.json({ error: "offboarding_confirmation_required" }, { status: 400 });
    }
    const { workspaceId } = await params;
    const session = await getSessionState();
    if (session.status !== "authenticated") {
      await clearSessionCookie();
      return NextResponse.json(
        { error: "authentication_required" },
        { status: 401 }
      );
    }

    const db = getDatabase();
    if (parsed.success) {
      const completed = await getCompletedContributorOffboardingByWallet(db, {
        workspaceId,
        userId: session.session.userId,
        walletAddress: session.session.walletAddress
      });
      if (completed) {
        return NextResponse.json({
          status: "left_workspace",
          replayed: true,
          manualAccountClose: completed.manualAccountClose === true
        }, { headers: { "Cache-Control": "no-store" } });
      }
    }
    const membership = await getWorkspaceForUser(
      db,
      session.session.userId,
      workspaceId
    );
    if (!membership || membership.role !== "contributor") {
      return NextResponse.json(
        { error: "workspace_access_denied" },
        { status: 403 }
      );
    }
    const contributor = await findWorkspaceContributorByWallet(
      db,
      workspaceId,
      session.session.walletAddress
    );
    if (!contributor || contributor.lifecycle === "left") {
      return NextResponse.json(
        { error: "contributor_record_not_found" },
        { status: 404 }
      );
    }
    if (preflight.success) {
      const hasOpenAllocations = await hasOpenContributorPayrollAllocations(db, workspaceId, contributor.id);
      if (hasOpenAllocations) {
        return NextResponse.json({ error: "outstanding_compensation_obligation" }, { status: 409 });
      }
      const account = await getContributorConfidentialAccount(db, workspaceId, contributor.id);
      if (account?.status === "ready" && account.ownerWalletAddress !== session.session.walletAddress) {
        return NextResponse.json({ error: "confidential_account_owner_mismatch" }, { status: 409 });
      }
      // The recorded state can be stale: the account may already have been closed on-chain (for
      // example by the contributor's own wallet). Ask the chain before demanding a sponsored close.
      const resolution = await resolveContributorAccountClose(db, {
        workspaceId,
        contributorId: contributor.id,
        walletAddress: session.session.walletAddress,
        mintAddress: loadPayloreConfig().PAYLORE_WRAPPED_USDC_MINT ?? null,
        account
      });
      const unsettled = unsettledCloseResponse(resolution);
      if (unsettled) return unsettled;
      return NextResponse.json({
        status: "eligible_to_leave",
        requiresConfidentialAccountClose: resolution.status === "open",
        confidentialAccountCloseVerified: resolution.status === "closed_verified"
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (!parsed.success) {
      return NextResponse.json({ error: "offboarding_confirmation_required" }, { status: 400 });
    }
    if (
      await hasOpenContributorPayrollAllocations(
        db,
        workspaceId,
        contributor.id
      )
    ) {
      return NextResponse.json(
        { error: "outstanding_compensation_obligation" },
        { status: 409 }
      );
    }

    const account = await getContributorConfidentialAccount(
      db,
      workspaceId,
      contributor.id
    );
    let closeTransactionSignature: string | null = null;
    const mint = loadPayloreConfig().PAYLORE_WRAPPED_USDC_MINT ?? null;
    if (account?.status === "ready" && !mint) {
      return NextResponse.json(
        { error: "confidential_mint_unavailable" },
        { status: 503 }
      );
    }
    if (account?.status === "ready" || account?.status === "closed") {
      // Eligible CloseAccount is paid for by the workspace Gas Tank and never by the contributor's
      // own SOL, but a close that is already final on-chain is history whoever paid for it. The
      // chain decides: an open account needs the sponsored close, a verified close is accepted
      // and recorded, and anything unverified or contradictory leaves the contributor in place.
      const resolution = await resolveContributorAccountClose(db, {
        workspaceId,
        contributorId: contributor.id,
        walletAddress: session.session.walletAddress,
        mintAddress: mint,
        account,
        hintSignature: parsed.data.closeTransactionSignature
      });
      const unsettled = unsettledCloseResponse(resolution);
      if (unsettled) return unsettled;
      if (resolution.status === "open") {
        return NextResponse.json(
          {
            // Without a signature the close has not been done. With one, the chain does not show
            // it as final yet, so the same leave confirmation can be retried.
            error: parsed.data.closeTransactionSignature
              ? "confidential_account_close_not_final"
              : "confidential_account_close_required"
          },
          { status: 409 }
        );
      }
      if (resolution.status === "closed_verified") {
        closeTransactionSignature = resolution.closeTransactionSignature;
      }
    } else if (parsed.data.closeTransactionSignature) {
      return NextResponse.json(
        { error: "confidential_account_close_mismatch" },
        { status: 409 }
      );
    }

    const outcome = await completeContributorOffboarding(db, {
      workspaceId,
      contributorId: contributor.id,
      userId: session.session.userId,
      walletAddress: session.session.walletAddress,
      closeTransactionSignature
    });
    if (outcome === "outstanding_obligations") {
      return NextResponse.json(
        { error: "outstanding_compensation_obligation" },
        { status: 409 }
      );
    }
    if (outcome === "already_completed") {
      const completed = await getCompletedContributorOffboardingByWallet(db, {
        workspaceId,
        userId: session.session.userId,
        walletAddress: session.session.walletAddress
      });
      return NextResponse.json({
        status: "left_workspace",
        replayed: true,
        manualAccountClose: completed?.manualAccountClose === true
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (outcome !== "completed") {
      return NextResponse.json(
        { error: "contributor_offboarding_unavailable" },
        { status: 409 }
      );
    }
    return NextResponse.json(
      {
        status: "left_workspace",
        replayed: false,
        manualAccountClose: Boolean(closeTransactionSignature)
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof RequestSecurityError) {
      return NextResponse.json({ error: "request_not_allowed" }, { status: 403 });
    }
    logServerFailure("contributor_offboarding_failed", error);
    return NextResponse.json(
      { error: "contributor_offboarding_failed" },
      { status: 503 }
    );
  }
}

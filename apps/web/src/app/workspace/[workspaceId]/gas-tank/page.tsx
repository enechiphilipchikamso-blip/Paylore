import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  getWorkspaceGasTank,
  getWorkspaceGasTankSponsorshipWindow,
  listGasTankUnsolicitedInbound,
  listUnresolvedGasTankCashOutOperations,
  listWorkspaceGasTankOperations,
  listWorkspaceLedgerEntries
} from "@paylore/database";
import {
  WorkspaceLegalFooter,
  WorkspaceNavigation
} from "../../../../components/workspace/WorkspaceNavigation";
import { GasTankActions } from "../../../../components/workspace/GasTankActions";
import {
  toUnresolvedCashOutView,
  type UnresolvedCashOutView
} from "../../../../components/workspace/gas-tank-cash-out-cleanup-view";
import { getWorkspacePageContext } from "../../../../server/workspace-page-context";
import { getWorkspaceGasTankSnapshot } from "../../../../server/gas-tank";
import { logServerFailure } from "../../../../server/server-error-log";
import { readWorkspaceEntitlement } from "../../../../server/workspace-entitlement";
import { readArchiveBudgetOverview } from "../../../../server/archive-sponsor-budget";

export const metadata: Metadata = {
  title: "Gas Tank",
  robots: { index: false, follow: false }
};

export const dynamic = "force-dynamic";

export default async function WorkspaceGasTankPage({
  params
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const context = await getWorkspacePageContext(
    workspaceId,
    `/workspace/${workspaceId}/gas-tank`
  );
  // Gas Tank balance, funding, the frozen Archive budget and unsolicited inbound
  // activity are administration information: only Organization Administrators
  // see this page. Finance/Auditor and Contributor members get the same
  // not-found response as for any page that does not exist for them.
  if (context.workspace.role !== "organization_admin") notFound();

  const { entitlement } = await readWorkspaceEntitlement(context.db, workspaceId);
  const archive = entitlement === "archive";

  let gasTank: {
    address: string;
    balanceLamports: string | null;
    lowBalance: boolean;
    balanceUnavailable: boolean;
    lastActivityAt: string | null;
    updatedAt: string;
  } | null = null;
  try {
    const snapshot = await getWorkspaceGasTankSnapshot(
      context.db,
      workspaceId
    );
    gasTank = snapshot
      ? {
          address: snapshot.address,
          balanceLamports: snapshot.balanceLamports,
          lowBalance: snapshot.lowBalance,
          balanceUnavailable: false,
          lastActivityAt: snapshot.lastActivityAt?.toISOString() ?? null,
          updatedAt: snapshot.updatedAt.toISOString()
        }
      : null;
  } catch (error) {
    logServerFailure("gas_tank_page_balance_unavailable", error);
    const stored = await getWorkspaceGasTank(context.db, workspaceId);
    if (stored) {
      gasTank = {
        address: stored.address,
        balanceLamports: null,
        lowBalance: false,
        balanceUnavailable: true,
        lastActivityAt: stored.lastActivityAt?.toISOString() ?? null,
        updatedAt: stored.updatedAt.toISOString()
      };
    }
  }

  const operations = await listWorkspaceGasTankOperations(context.db, workspaceId, 20);
  const operationsForDisplay = operations.map((operation) => ({
    id: operation.id,
    operationType: operation.operationType,
    status: operation.status,
    transactionSignature: operation.transactionSignature,
    feeLamports: operation.feeLamports,
    failureCode: operation.failureCode,
    createdAt: operation.createdAt.toISOString()
  }));

  let sponsorshipWindow: {
    recordCount: number;
    recordLimit: number;
    limitReached: boolean;
    operationCount: number;
    feeLamports: string;
    reservedFeesLamports: string;
    nextReleaseAt: string | null;
    resumesAt: string | null;
    clearsAt: string | null;
    generatedAt: string;
  } | null = null;
  if (gasTank) {
    try {
      const window = await getWorkspaceGasTankSponsorshipWindow(context.db, workspaceId);
      sponsorshipWindow = {
        recordCount: window.recordCount,
        recordLimit: window.recordLimit,
        limitReached: window.limitReached,
        operationCount: window.operationCount,
        feeLamports: window.feeLamports.toString(),
        reservedFeesLamports: window.reservedFeesLamports.toString(),
        nextReleaseAt: window.nextReleaseAt?.toISOString() ?? null,
        resumesAt: window.resumesAt?.toISOString() ?? null,
        clearsAt: window.clearsAt?.toISOString() ?? null,
        generatedAt: new Date().toISOString()
      };
    } catch (error) {
      logServerFailure("gas_tank_page_sponsorship_window_unavailable", error);
    }
  }

  const entries = await listWorkspaceLedgerEntries(context.db, {
    workspaceId,
    category: "gas_operations",
    limit: 20
  });
  const latestFunding = entries.find(
    (entry) => entry.entryType === "gas_tank_funding" &&
      entry.status === "finalized" &&
      entry.transactionSignature
  );

  // The Archive budget is frozen at the paid-through boundary and enforced by
  // the server's sponsor policy; later inbound SOL never raises it.
  const archiveBudget = archive
    ? await readArchiveBudgetOverview(context.db, workspaceId)
    : null;
  const unsolicitedInbound = (await listGasTankUnsolicitedInbound(context.db, workspaceId))
    .map((entry) => ({
      signature: entry.signature,
      lamports: entry.lamports,
      source: entry.source,
      recordedAt: entry.recordedAt instanceof Date
        ? entry.recordedAt.toISOString()
        : String(entry.recordedAt)
    }));

  // Cash-outs whose temporary proof accounts are not closed yet. A completed cash-out stays
  // completed while its cleanup is pending; this is a status record only.
  let unresolvedCashOuts: UnresolvedCashOutView[] = [];
  try {
    unresolvedCashOuts = (
      await listUnresolvedGasTankCashOutOperations(context.db, workspaceId)
    ).map(toUnresolvedCashOutView);
  } catch (error) {
    logServerFailure("gas_tank_page_cash_out_cleanup_unavailable", error);
  }

  return (
    <div className="protected-wrap workspace-page">
      <WorkspaceNavigation
        workspaceId={workspaceId}
        workspaceName={context.workspace.workspaceName}
        role={context.workspace.role}
      />
      <header className="protected-header">
        <p className="eyebrow">Gas Tank</p>
        <h2>Gas Tank</h2>
        <p>
          The Gas Tank is this workspace&apos;s fee payer. It pays the network
          fees and account rent for workspace operations started by
          administrators and contributors, within per-operation and 24-hour
          limits. Funding is manual. Paylore does not automatically refill
          this balance.
        </p>
      </header>
      {gasTank?.balanceUnavailable ? (
        <div className="state-callout" data-state="partial" role="status">
          <span className="state-callout__signal" aria-hidden="true" />
          <p>The live network-fee balance is unavailable. The stored balance is not being shown as current.</p>
        </div>
      ) : null}
      <section className="surface-card">
        <GasTankActions
          workspaceId={workspaceId}
          walletAddress={context.session.walletAddress}
          gasTank={gasTank}
          canManage
          archive={archive}
          archiveBudget={archiveBudget}
          unsolicitedInbound={unsolicitedInbound}
          unresolvedCashOuts={unresolvedCashOuts}
          latestFunding={latestFunding
            ? {
                signature: latestFunding.transactionSignature!,
                amountLamports: latestFunding.amountBaseUnits,
                createdAt: latestFunding.createdAt.toISOString()
              }
            : null}
          operations={operationsForDisplay}
          sponsorshipWindow={sponsorshipWindow}
        />
      </section>
      <WorkspaceLegalFooter />
    </div>
  );
}

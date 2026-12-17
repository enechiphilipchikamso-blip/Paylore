import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() })
}));

import { GasTankActions } from "./GasTankActions";
import type { UnresolvedCashOutView } from "./gas-tank-cash-out-cleanup-view";

const gasTank = {
  address: "GasTankAddress11111111111111111111111111111",
  balanceLamports: "5000000",
  lowBalance: false,
  balanceUnavailable: false,
  lastActivityAt: null,
  updatedAt: "2026-12-01T00:00:00.000Z"
};

function render(props: {
  unresolvedCashOuts?: UnresolvedCashOutView[];
  archive?: boolean;
  archiveBudget?: Parameters<typeof GasTankActions>[0]["archiveBudget"];
}) {
  return renderToStaticMarkup(
    <GasTankActions
      workspaceId="workspace-a"
      walletAddress="AdminWallet1111111111111111111111111111111111"
      gasTank={gasTank}
      canManage
      latestFunding={null}
      operations={[]}
      {...props}
    />
  );
}

const completedWithPendingCleanup: UnresolvedCashOutView = {
  id: "aaaaaaaa-1111-2222-3333-444444444444",
  settlementState: "WITHDRAW_CONFIRMED",
  cleanupState: "RETRYABLE_ERROR",
  cleanupAttempts: 2,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:05:00.000Z"
};

describe("Gas Tank cash-out cleanup status", () => {
  it("shows nothing when no cash-out has unfinished cleanup", () => {
    expect(render({})).not.toContain("Cash-outs with unfinished cleanup");
    expect(render({ unresolvedCashOuts: [] })).not.toContain("Cash-outs with unfinished cleanup");
  });

  it("reports a completed cash-out with pending cleanup as completed, never as failed or repeatable", () => {
    const html = render({ unresolvedCashOuts: [completedWithPendingCleanup] });
    expect(html).toContain("Cash-outs with unfinished cleanup");
    expect(html).toContain("Reference aaaaaaaa");
    expect(html).toContain("Cash-out completed. It will not be repeated.");
    expect(html).not.toMatch(/data-attention="true"/);
    const panel = html.slice(html.indexOf("Cash-outs with unfinished cleanup"));
    expect(panel).not.toMatch(/failed|try again|retry the cash-out/i);
  });

  it("marks only the operations that need an Administrator's attention", () => {
    const html = render({
      unresolvedCashOuts: [
        completedWithPendingCleanup,
        { ...completedWithPendingCleanup, id: "bbbbbbbb-1111-2222-3333-444444444444", cleanupState: "MANUAL_REVIEW" }
      ]
    });
    expect(html.match(/data-attention="true"/g)).toHaveLength(1);
    expect(html).toContain("Reference bbbbbbbb");
  });

  it("exposes nothing beyond a short reference, the state labels and the update time", () => {
    const html = render({
      unresolvedCashOuts: [
        {
          ...completedWithPendingCleanup,
          // Extra fields must never reach the markup, whatever a caller passes.
          withdrawSignature: "SECRET-SIGNATURE",
          proofAccountAddresses: ["SECRET-ADDRESS"]
        } as UnresolvedCashOutView
      ]
    });
    expect(html).not.toContain("SECRET-SIGNATURE");
    expect(html).not.toContain("SECRET-ADDRESS");
    expect(html).not.toContain(completedWithPendingCleanup.id);
  });
});

describe("Read-Only Archive budget shows rent still held in temporary proof accounts", () => {
  const frozen = {
    state: "frozen" as const,
    paidThroughBoundary: "2026-11-30T09:15:30.250Z",
    capLamports: "10000000",
    remainingLamports: "6000000",
    reservedLamports: "0",
    settledLamports: "2000000",
    frozenAt: "2026-11-30T09:15:30.250Z"
  };

  it("shows the held rent while accounts are still open, available again once closed", () => {
    const html = render({
      archive: true,
      archiveBudget: { ...frozen, lockedRentLamports: "2000000", creditedLamports: "500000" }
    });
    expect(html).toContain("Held in temporary proof accounts");
    expect(html).toContain("0.0015 SOL");
    expect(html).toContain("available again once those accounts are closed");
  });

  it("hides the row once every proof account has been closed and credited", () => {
    const html = render({
      archive: true,
      archiveBudget: { ...frozen, lockedRentLamports: "2000000", creditedLamports: "2000000" }
    });
    expect(html).not.toContain("Held in temporary proof accounts");
  });

  it("never offers a funding action in Read-Only Archive", () => {
    const html = render({
      archive: true,
      archiveBudget: { ...frozen, lockedRentLamports: "2000000", creditedLamports: "0" }
    });
    expect(html).not.toMatch(/Fund Gas Tank|Review funding|Add SOL/i);
  });
});

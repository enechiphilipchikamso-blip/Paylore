import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  clearSessionCookie: vi.fn(),
  getDatabase: vi.fn(),
  getSessionState: vi.fn(),
  getWorkspaceDeletionState: vi.fn(),
  getWorkspaceForUser: vi.fn(),
  getWorkspaceSubscription: vi.fn(),
  listGasTankUnsolicitedInbound: vi.fn(),
  listUnresolvedGasTankCashOutOperations: vi.fn(),
  readArchiveBudgetOverview: vi.fn(),
  getWorkspaceGasTankSnapshot: vi.fn(),
  initializeWorkspaceGasTank: vi.fn(),
  verifyAndRestoreWorkspaceGasTank: vi.fn(),
  verifyWorkspaceGasTankFunding: vi.fn(),
  submitWorkspaceGasTankFunding: vi.fn(),
  readSolanaRpc: vi.fn()
}));

vi.mock("@paylore/database", () => ({
  getWorkspaceDeletionState: mocks.getWorkspaceDeletionState,
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  getWorkspaceSubscription: mocks.getWorkspaceSubscription,
  listGasTankUnsolicitedInbound: mocks.listGasTankUnsolicitedInbound,
  listUnresolvedGasTankCashOutOperations: mocks.listUnresolvedGasTankCashOutOperations
}));
vi.mock("../../../../../server/archive-sponsor-budget", () => ({
  readArchiveBudgetOverview: mocks.readArchiveBudgetOverview
}));
vi.mock("../../../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie,
  getSessionState: mocks.getSessionState
}));
vi.mock("../../../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin,
  RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../../../server/db", () => ({ getDatabase: mocks.getDatabase }));
vi.mock("../../../../../server/gas-tank", () => ({
  GasTankFundingSubmissionError: class GasTankFundingSubmissionError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  submitWorkspaceGasTankFunding: mocks.submitWorkspaceGasTankFunding,
  getWorkspaceGasTankSnapshot: mocks.getWorkspaceGasTankSnapshot,
  initializeWorkspaceGasTank: mocks.initializeWorkspaceGasTank,
  verifyAndRestoreWorkspaceGasTank: mocks.verifyAndRestoreWorkspaceGasTank,
  verifyWorkspaceGasTankFunding: mocks.verifyWorkspaceGasTankFunding
}));
vi.mock("../../../../../server/solana/rpc", () => ({ readSolanaRpc: mocks.readSolanaRpc }));

import { GET, POST } from "./route";

const context = { params: Promise.resolve({ workspaceId: "workspace-a" }) };
const future = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
const past = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
function expireWorkspace() {
  mocks.getWorkspaceSubscription.mockResolvedValue({ status: "archived", periodEnd: past });
}
const getRequest = () => new Request("https://paylore.test/api/workspaces/workspace-a/gas-tank");

function request(body: unknown) {
  return new Request("https://paylore.test/api/workspaces/workspace-a/gas-tank", {
    method: "POST",
    headers: { origin: "https://paylore.test", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("workspace Gas Tank API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated",
      session: { userId: "manager-user", walletAddress: "manager-wallet" }
    });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
    mocks.getWorkspaceDeletionState.mockResolvedValue(null);
    mocks.getWorkspaceSubscription.mockResolvedValue({ status: "active", periodEnd: future });
    mocks.listGasTankUnsolicitedInbound.mockResolvedValue([]);
    mocks.listUnresolvedGasTankCashOutOperations.mockResolvedValue([]);
    mocks.readArchiveBudgetOverview.mockResolvedValue({ state: "not_archive" });
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: "gas-tank-address",
      balanceLamports: "50000000",
      lowBalance: false,
      lastActivityAt: "2026-10-20T00:00:00.000Z",
      updatedAt: "2026-10-20T00:00:00.000Z",
      encryptedPrivateKey: "do-not-return",
      envelopeKey: "do-not-return",
      operationData: { transactionBase64: "do-not-return" }
    });
    mocks.initializeWorkspaceGasTank.mockResolvedValue({
      address: "gas-tank-address",
      created: true,
      encryptedPrivateKey: "do-not-return",
      privateKey: "do-not-return"
    });
    mocks.verifyAndRestoreWorkspaceGasTank.mockResolvedValue({
      address: "gas-tank-address",
      restoredAt: new Date("2026-10-20T00:00:00.000Z"),
      encryptedPrivateKey: "do-not-return"
    });
    mocks.readSolanaRpc.mockResolvedValue({
      value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 123 }
    });
  });

  it("returns only the public status projection, never key or operation payloads", async () => {
    const response = await GET(new Request("https://paylore.test/api/workspaces/workspace-a/gas-tank"), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.gasTank).toMatchObject({
      address: "gas-tank-address",
      balanceLamports: "50000000",
      lowBalance: false
    });
    expect(JSON.stringify(body)).not.toContain("do-not-return");
    expect(Object.keys(body.gasTank).sort()).toEqual([
      "address", "balanceLamports", "lastActivityAt", "lowBalance", "updatedAt"
    ]);
  });

  it("keeps initialization and backup responses on a public-only DTO", async () => {
    const initialize = await POST(request({ action: "initialize" }), context);
    expect(initialize.status).toBe(200);
    const initializeBody = await initialize.json();
    expect(initializeBody).toEqual({ status: "ready", address: "gas-tank-address", created: true });
    expect(JSON.stringify(initializeBody)).not.toContain("do-not-return");

    const restore = await POST(request({ action: "restore" }), context);
    expect(restore.status).toBe(200);
    const restoreBody = await restore.json();
    expect(restoreBody).toMatchObject({ status: "ready", address: "gas-tank-address" });
    expect(JSON.stringify(restoreBody)).not.toContain("do-not-return");
  });

  it("denies mutation from finance members and contributors", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "finance_auditor" });
    const finance = await POST(request({ action: "initialize" }), context);
    expect(finance.status).toBe(403);
    expect(mocks.initializeWorkspaceGasTank).not.toHaveBeenCalled();

    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    const contributor = await GET(new Request("https://paylore.test/api/workspaces/workspace-a/gas-tank"), context);
    expect(contributor.status).toBe(403);
  });

  it("rejects an unauthenticated reader without exposing state", async () => {
    mocks.getSessionState.mockResolvedValue({ status: "anonymous" });
    const response = await GET(new Request("https://paylore.test/api/workspaces/workspace-a/gas-tank"), context);
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain("gas-tank-address");
    expect(text).not.toContain("privateKey");
  });

  it("returns only transaction preparation details needed by the manager wallet", async () => {
    const response = await POST(request({ action: "prepare_funding", lamports: "50000000" }), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      payer: "manager-wallet",
      destination: "gas-tank-address",
      lamports: "50000000",
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 123
    });
    expect(JSON.stringify(body)).not.toContain("do-not-return");
  });

  it("submits a wallet-signed funding transfer for the session wallet", async () => {
    mocks.submitWorkspaceGasTankFunding.mockResolvedValue({
      status: "submitted",
      signature: "signature-a"
    });
    const response = await POST(request({
      action: "submit_funding",
      transactionBase64: "AQID",
      lamports: "50000000"
    }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "submitted", signature: "signature-a" });
    expect(mocks.submitWorkspaceGasTankFunding).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      payer: "manager-wallet",
      transactionBase64: "AQID",
      expectedLamports: "50000000"
    });
  });

  it("reports a funding transfer the network refused without claiming it was sent", async () => {
    const { GasTankFundingSubmissionError } = await import("../../../../../server/gas-tank");
    mocks.submitWorkspaceGasTankFunding.mockRejectedValue(
      new GasTankFundingSubmissionError("funding_transaction_rejected")
    );
    const response = await POST(request({
      action: "submit_funding",
      transactionBase64: "AQID",
      lamports: "50000000"
    }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "funding_transaction_rejected" });
  });

  it("denies Gas Tank reads to finance members and contributors", async () => {
    for (const role of ["finance_auditor", "contributor"]) {
      mocks.getWorkspaceForUser.mockResolvedValue({ role });
      const response = await GET(getRequest(), context);
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(text).not.toContain("gas-tank-address");
      expect(text).not.toContain("balanceLamports");
    }
    expect(mocks.getWorkspaceGasTankSnapshot).not.toHaveBeenCalled();
  });

  describe("in Read-Only Archive", () => {
    beforeEach(() => expireWorkspace());

    it.each(["prepare_funding", "submit_funding", "verify_funding"] as const)(
      "refuses %s for every reason, before touching the network or the funding service",
      async (action) => {
        const body = action === "prepare_funding"
          ? { action, lamports: "50000000" }
          : action === "submit_funding"
            ? { action, transactionBase64: "AQID", lamports: "50000000" }
            : { action, signature: "1".repeat(64), lamports: "50000000" };
        const response = await POST(request(body), context);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "gas_tank_top_up_unavailable_in_archive" });
        expect(mocks.readSolanaRpc).not.toHaveBeenCalled();
        expect(mocks.submitWorkspaceGasTankFunding).not.toHaveBeenCalled();
        expect(mocks.verifyWorkspaceGasTankFunding).not.toHaveBeenCalled();
      }
    );

    it("refuses initialization and backup restore as paid-only operations", async () => {
      for (const action of ["initialize", "restore"]) {
        const response = await POST(request({ action }), context);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "workspace_read_only" });
      }
      expect(mocks.initializeWorkspaceGasTank).not.toHaveBeenCalled();
      expect(mocks.verifyAndRestoreWorkspaceGasTank).not.toHaveBeenCalled();
    });

    it("still lets the administrator view balance, the frozen budget and unsolicited inbound SOL", async () => {
      mocks.readArchiveBudgetOverview.mockResolvedValue({
        state: "frozen",
        paidThroughBoundary: "2026-06-01T00:00:00.000Z",
        frozenAt: "2026-06-01T00:05:00.000Z",
        capLamports: "30000000",
        reservedLamports: "0",
        settledLamports: "5000",
        remainingLamports: "29995000"
      });
      mocks.listGasTankUnsolicitedInbound.mockResolvedValue([
        { signature: "sig-inbound", lamports: "900000000", source: "stranger", recordedAt: new Date("2026-07-01T00:00:00.000Z") }
      ]);
      const response = await GET(getRequest(), context);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.entitlement).toBe("archive");
      expect(body.gasTank.balanceLamports).toBe("50000000");
      expect(body.archiveBudget).toMatchObject({ state: "frozen", capLamports: "30000000", remainingLamports: "29995000" });
      expect(body.unsolicitedInbound).toEqual([
        { signature: "sig-inbound", lamports: "900000000", source: "stranger", recordedAt: "2026-07-01T00:00:00.000Z" }
      ]);
      // Inbound SOL is shown but never changes the frozen cap or Active status.
      expect(body.archiveBudget.capLamports).toBe("30000000");
    });

    it("reports a service-level top-up refusal as the same 409", async () => {
      const { WorkspaceArchiveOperationDeniedError } = await import("../../../../../server/workspace-entitlement");
      mocks.getWorkspaceSubscription.mockResolvedValue({ status: "active", periodEnd: future });
      mocks.submitWorkspaceGasTankFunding.mockRejectedValue(
        new WorkspaceArchiveOperationDeniedError("gas_tank_top_up_unavailable_in_archive")
      );
      const response = await POST(request({
        action: "submit_funding", transactionBase64: "AQID", lamports: "50000000"
      }), context);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "gas_tank_top_up_unavailable_in_archive" });
    });
  });

  it("reports a completed cash-out with unfinished cleanup as status only, for administrators", async () => {
    mocks.listUnresolvedGasTankCashOutOperations.mockResolvedValue([
      {
        id: "operation-1",
        settlementState: "WITHDRAW_CONFIRMED",
        cleanupState: "RETRYABLE_ERROR",
        cleanupAttempts: 2,
        createdAt: new Date("2026-10-20T10:00:00.000Z"),
        updatedAt: new Date("2026-10-20T10:05:00.000Z"),
        withdrawSignature: "do-not-return",
        envelope: "do-not-return"
      }
    ]);
    const response = await GET(getRequest(), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(mocks.listUnresolvedGasTankCashOutOperations).toHaveBeenCalledWith({}, "workspace-a");
    expect(body.unresolvedCashOuts).toEqual([
      {
        id: "operation-1",
        settlementState: "WITHDRAW_CONFIRMED",
        cleanupState: "RETRYABLE_ERROR",
        cleanupAttempts: 2,
        createdAt: "2026-10-20T10:00:00.000Z",
        updatedAt: "2026-10-20T10:05:00.000Z"
      }
    ]);
    expect(JSON.stringify(body)).not.toContain("do-not-return");
  });

  it("never lists cash-out cleanup for a member who is not an administrator", async () => {
    for (const role of ["finance_auditor", "contributor"]) {
      mocks.getWorkspaceForUser.mockResolvedValue({ role });
      const response = await GET(getRequest(), context);
      expect(response.status).toBeGreaterThanOrEqual(403);
    }
    expect(mocks.listUnresolvedGasTankCashOutOperations).not.toHaveBeenCalled();
  });

  it("does not report an archive budget while the workspace is Active, and funding still works", async () => {
    const response = await GET(getRequest(), context);
    const body = await response.json();
    expect(body.entitlement).toBe("active");
    expect(body.archiveBudget).toEqual({ state: "not_archive" });
    expect(mocks.readArchiveBudgetOverview).not.toHaveBeenCalled();
    const prepare = await POST(request({ action: "prepare_funding", lamports: "50000000" }), context);
    expect(prepare.status).toBe(200);
  });

  it("keeps a scheduled cancellation Active (manual top-ups allowed) until the boundary", async () => {
    mocks.getWorkspaceSubscription.mockResolvedValue({ status: "cancel_scheduled", periodEnd: future });
    const response = await POST(request({ action: "prepare_funding", lamports: "50000000" }), context);
    expect(response.status).toBe(200);
  });
});

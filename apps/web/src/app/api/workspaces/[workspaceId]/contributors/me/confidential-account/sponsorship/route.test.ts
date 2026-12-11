import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  clearSessionCookie: vi.fn(),
  getDatabase: vi.fn(),
  getSessionState: vi.fn(),
  getWorkspaceForUser: vi.fn(),
  findWorkspaceContributorByWallet: vi.fn(),
  getContributorConfidentialAccount: vi.fn(),
  getWorkspaceDeletionState: vi.fn(),
  readWorkspaceEntitlement: vi.fn(),
  assessContributorQualifyingAllocations: vi.fn(),
  readArchiveBudgetRemaining: vi.fn(),
  reserveArchiveSponsorSpend: vi.fn(),
  bindArchiveSponsorSignature: vi.fn(),
  notifyArchiveObligationNeedsRenewal: vi.fn(),
  getWorkspaceGasTankSnapshot: vi.fn(),
  getWorkspaceGasTankOperationByIdempotencyKey: vi.fn(),
  getWorkspaceGasTankSponsorshipUsage: vi.fn(),
  listPreparedGasTankConfidentialSetupOperations: vi.fn(),
  beginGasTankOperationAttempt: vi.fn(),
  updateGasTankOperationAttempt: vi.fn(),
  withWorkspaceGasTankKey: vi.fn(),
  loadPayloreConfig: vi.fn(),
  inspectSponsoredConfidentialSetupTransaction: vi.fn(),
  submitSponsoredConfidentialSetupTransaction: vi.fn(),
  findAssociatedTokenPda: vi.fn(),
  readSolanaRpc: vi.fn(),
  assertSponsoredCost: vi.fn()
}));
vi.mock("@paylore/database", () => ({
  beginGasTankOperationAttempt: mocks.beginGasTankOperationAttempt,
  findWorkspaceContributorByWallet: mocks.findWorkspaceContributorByWallet,
  getContributorConfidentialAccount: mocks.getContributorConfidentialAccount,
  getWorkspaceDeletionState: mocks.getWorkspaceDeletionState,
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  getWorkspaceGasTankOperationByIdempotencyKey: mocks.getWorkspaceGasTankOperationByIdempotencyKey,
  getWorkspaceGasTankSponsorshipUsage: mocks.getWorkspaceGasTankSponsorshipUsage,
  listPreparedGasTankConfidentialSetupOperations: mocks.listPreparedGasTankConfidentialSetupOperations,
  updateGasTankOperationAttempt: mocks.updateGasTankOperationAttempt
}));
vi.mock("@solana/kit", () => ({ address: (value: string) => value }));
vi.mock("@solana-program/token-2022", () => ({
  TOKEN_2022_PROGRAM_ADDRESS: "token-2022",
  findAssociatedTokenPda: mocks.findAssociatedTokenPda
}));
vi.mock("../../../../../../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie,
  getSessionState: mocks.getSessionState
}));
vi.mock("../../../../../../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin,
  RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../../../../../../server/db", () => ({ getDatabase: mocks.getDatabase }));
vi.mock("../../../../../../../../server/config", () => ({ loadPayloreConfig: mocks.loadPayloreConfig }));
vi.mock("../../../../../../../../server/gas-tank", () => ({
  getWorkspaceGasTankSnapshot: mocks.getWorkspaceGasTankSnapshot,
  withWorkspaceGasTankKey: mocks.withWorkspaceGasTankKey
}));
vi.mock("../../../../../../../../server/solana/rpc", () => ({ readSolanaRpc: mocks.readSolanaRpc }));
vi.mock("../../../../../../../../server/gas-tank-sponsorship-policy", () => ({
  GasTankSponsorshipPolicyError: class GasTankSponsorshipPolicyError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  MAX_CONFIDENTIAL_ACCOUNT_SETUP_RENT_LAMPORTS: 10_000_000n,
  MAX_DAILY_SPONSORED_FEE_LAMPORTS: 5_000_000n,
  MAX_DAILY_SPONSORED_OPERATIONS: 100,
  assertSponsoredCost: mocks.assertSponsoredCost
}));
vi.mock("../../../../../../../../server/confidential-account-sponsorship", () => ({
  inspectSponsoredConfidentialSetupTransaction: mocks.inspectSponsoredConfidentialSetupTransaction,
  submitSponsoredConfidentialSetupTransaction: mocks.submitSponsoredConfidentialSetupTransaction
}));
vi.mock("../../../../../../../../server/workspace-entitlement", () => ({
  readWorkspaceEntitlement: mocks.readWorkspaceEntitlement
}));
vi.mock("../../../../../../../../server/qualifying-allocation", () => ({
  assessContributorQualifyingAllocations: mocks.assessContributorQualifyingAllocations
}));
vi.mock("../../../../../../../../server/archive-sponsor-budget", () => ({
  ArchiveSponsorBudgetError: class ArchiveSponsorBudgetError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  archiveReservationKey: (key: string) => `archive:${key}`,
  bindArchiveSponsorSignature: mocks.bindArchiveSponsorSignature,
  readArchiveBudgetRemaining: mocks.readArchiveBudgetRemaining,
  reserveArchiveSponsorSpend: mocks.reserveArchiveSponsorSpend
}));
vi.mock("../../../../../../../../server/archive-obligation-notice", () => ({
  notifyArchiveObligationNeedsRenewal: mocks.notifyArchiveObligationNeedsRenewal
}));

import { GasTankSponsorshipPolicyError } from "../../../../../../../../server/gas-tank-sponsorship-policy";
import { ArchiveSponsorBudgetError } from "../../../../../../../../server/archive-sponsor-budget";
import { GET, POST } from "./route";
const context = { params: Promise.resolve({ workspaceId: "workspace-a" }) };
const boundary = new Date("2026-06-01T00:00:00.000Z");
function expireWorkspace() {
  mocks.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "archive", subscription: { status: "expired" }, paidThroughBoundary: boundary
  });
}
function request(body?: unknown) {
  return new Request("https://paylore.test/api/confidential-account/sponsorship", {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: "https://paylore.test", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

describe("contributor confidential-account sponsorship relay", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated",
      session: { userId: "contributor-user", walletAddress: "contributor-wallet" }
    });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.findWorkspaceContributorByWallet.mockResolvedValue({ id: "contributor-a", lifecycle: "active" });
    mocks.getContributorConfidentialAccount.mockResolvedValue(null);
    mocks.getWorkspaceDeletionState.mockResolvedValue(null);
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "active", subscription: { status: "active" }, paidThroughBoundary: boundary
    });
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "not_qualifying" });
    mocks.readArchiveBudgetRemaining.mockResolvedValue(50_000_000n);
    mocks.reserveArchiveSponsorSpend.mockResolvedValue({
      entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 10_005_000n
    });
    mocks.bindArchiveSponsorSignature.mockResolvedValue(undefined);
    mocks.notifyArchiveObligationNeedsRenewal.mockResolvedValue(undefined);
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: "gas-tank", balanceLamports: "50000000", lowBalance: false
    });
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(null);
    mocks.getWorkspaceGasTankSponsorshipUsage.mockResolvedValue({
      feeLamports: 0n, operationCount: 0, reservedFeesLamports: 0n
    });
    mocks.listPreparedGasTankConfidentialSetupOperations.mockResolvedValue([]);
    mocks.findAssociatedTokenPda.mockResolvedValue(["token-account"]);
    mocks.loadPayloreConfig.mockReturnValue({ PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint" });
    mocks.inspectSponsoredConfidentialSetupTransaction.mockResolvedValue({
      transaction: { messageBytes: Uint8Array.of(1), signatures: {} },
      messageBytes: Uint8Array.of(1),
      recentBlockhash: "recent-blockhash",
      feeLamports: 5_000n,
      reservedRentLamports: 10_000_000n,
      transactionBytes: 100
    });
    mocks.beginGasTankOperationAttempt.mockResolvedValue({
      status: "started",
      operation: { id: "operation-a", updatedAt: new Date("2026-10-22T00:00:00.000Z") }
    });
    mocks.withWorkspaceGasTankKey.mockImplementation(async (_db, _workspace, callback) =>
      callback(new Uint8Array(64))
    );
    mocks.submitSponsoredConfidentialSetupTransaction.mockResolvedValue({
      signature: "5".repeat(88), feeLamports: "5000"
    });
    mocks.updateGasTankOperationAttempt.mockResolvedValue(true);
    mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "finalized", err: null }] });
  });

  it("returns only the Gas Tank payer address for an eligible contributor", async () => {
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      feePayerAddress: "gas-tank",
      mintAddress: "wrapped-mint"
    });
  });

  it("denies non-contributor roles before reading the Gas Tank", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
    const response = await GET(request(), context);
    expect(response.status).toBe(403);
    expect(mocks.getWorkspaceGasTankSnapshot).not.toHaveBeenCalled();
  });

  it("reserves fees and account rent before signing or broadcasting", async () => {
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(200);
    expect(mocks.beginGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      operationType: "confidential_account_setup",
      reservedFeeLamports: "5000",
      availableBalanceLamports: "50000000",
      operationData: expect.objectContaining({
        ownerAddress: "contributor-wallet",
        tokenAccountAddress: "token-account",
        reservedRentLamports: "10000000"
      })
    }));
    expect(mocks.submitSponsoredConfidentialSetupTransaction).toHaveBeenCalled();
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      status: "prepared",
      transactionSignature: "5".repeat(88),
      feeLamports: "5000"
    }));
  });

  it("does not submit if the policy engine reports insufficient balance", async () => {
    mocks.inspectSponsoredConfidentialSetupTransaction.mockRejectedValue(
      new GasTankSponsorshipPolicyError("gas_tank_insufficient_balance")
    );
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(409);
    // A low Gas Tank is administration information: contributors get the neutral answer.
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("releases an expired prepared reservation and requires a fresh blockhash", async () => {
    const operation = {
      id: "operation-expired",
      status: "prepared",
      transactionSignature: "5".repeat(88),
      feeLamports: "5000",
      failureCode: null,
      updatedAt: new Date("2026-10-22T00:00:00.000Z"),
      operationData: {
        ownerAddress: "contributor-wallet",
        mintAddress: "wrapped-mint",
        tokenAccountAddress: "token-account",
        recentBlockhash: "recent-blockhash",
        reservedRentLamports: "10000000"
      }
    };
    mocks.listPreparedGasTankConfidentialSetupOperations.mockResolvedValue([operation]);
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
      ...operation,
      status: "cancelled",
      failureCode: "recent_blockhash_expired"
    });
    mocks.readSolanaRpc.mockImplementation(async (method: string) =>
      method === "getSignatureStatuses"
        ? { value: [null] }
        : method === "isBlockhashValid"
          ? { value: false }
          : method === "getTransaction"
            ? null
            : { value: [] }
    );
    mocks.updateGasTankOperationAttempt.mockResolvedValueOnce(true);

    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "confidential_setup_blockhash_expired",
      action: "prepare_fresh_transaction"
    });
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      operationId: "operation-expired",
      status: "cancelled",
      failureCode: "recent_blockhash_expired",
      transactionSignature: "5".repeat(88)
    }));
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("does not release or resubmit a stale reservation when another request wins the expiry compare-and-swap", async () => {
    const operation = {
      id: "operation-stale",
      status: "prepared",
      transactionSignature: "5".repeat(88),
      feeLamports: "5000",
      failureCode: null,
      updatedAt: new Date("2026-10-22T00:00:00.000Z"),
      operationData: {
        ownerAddress: "contributor-wallet",
        mintAddress: "wrapped-mint",
        tokenAccountAddress: "token-account",
        recentBlockhash: "recent-blockhash",
        reservedRentLamports: "10000000"
      }
    };
    mocks.listPreparedGasTankConfidentialSetupOperations.mockResolvedValue([operation]);
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(operation);
    mocks.readSolanaRpc.mockImplementation(async (method: string) =>
      method === "getSignatureStatuses"
        ? { value: [null] }
        : method === "getTransaction"
          ? null
          : method === "isBlockhashValid"
            ? { value: false }
            : { value: [] }
    );
    mocks.updateGasTankOperationAttempt.mockResolvedValue(false);

    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      signature: "5".repeat(88),
      status: "pending",
      error: "confidential_setup_sponsorship_pending"
    });
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      operationId: "operation-stale",
      status: "cancelled",
      expectedUpdatedAt: operation.updatedAt
    }));
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("does not allow an already-ready account to create a new sponsored setup", async () => {
    mocks.getContributorConfidentialAccount.mockResolvedValue({ status: "ready" });
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "confidential_account_already_ready"
    });
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });
});

describe("contributor confidential-account sponsorship in an expired workspace", () => {
  const baseMocks = () => {
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated",
      session: { userId: "contributor-user", walletAddress: "contributor-wallet" }
    });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.findWorkspaceContributorByWallet.mockResolvedValue({ id: "contributor-a", lifecycle: "active" });
    mocks.getContributorConfidentialAccount.mockResolvedValue(null);
    mocks.getWorkspaceDeletionState.mockResolvedValue(null);
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: "gas-tank", balanceLamports: "50000000", lowBalance: false
    });
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(null);
    mocks.listPreparedGasTankConfidentialSetupOperations.mockResolvedValue([]);
    mocks.findAssociatedTokenPda.mockResolvedValue(["token-account"]);
    mocks.loadPayloreConfig.mockReturnValue({ PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint" });
    mocks.inspectSponsoredConfidentialSetupTransaction.mockResolvedValue({
      transaction: { messageBytes: Uint8Array.of(1), signatures: {} },
      messageBytes: Uint8Array.of(1),
      recentBlockhash: "recent-blockhash",
      feeLamports: 5_000n,
      reservedRentLamports: 10_000_000n,
      transactionBytes: 100
    });
    mocks.beginGasTankOperationAttempt.mockResolvedValue({
      status: "started",
      operation: { id: "operation-a", updatedAt: new Date("2026-10-22T00:00:00.000Z") }
    });
    mocks.withWorkspaceGasTankKey.mockImplementation(async (_db, _workspace, callback) =>
      callback(new Uint8Array(64))
    );
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      await input.onSigned?.("5".repeat(88));
      return { signature: "5".repeat(88), feeLamports: "5000" };
    });
    mocks.updateGasTankOperationAttempt.mockResolvedValue(true);
    mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "finalized", err: null }] });
    mocks.readArchiveBudgetRemaining.mockResolvedValue(50_000_000n);
    mocks.reserveArchiveSponsorSpend.mockResolvedValue({
      entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 10_005_000n
    });
    mocks.bindArchiveSponsorSignature.mockResolvedValue(undefined);
    mocks.notifyArchiveObligationNeedsRenewal.mockResolvedValue(undefined);
  };

  beforeEach(() => {
    vi.resetAllMocks();
    baseMocks();
    expireWorkspace();
  });

  it("regression: sponsors setup for the named beneficiary of a qualifying allocation instead of refusing with workspace_read_only", async () => {
    // QA finding: an expired workspace answered every contributor setup request with
    // 409 workspace_read_only, which the app showed as an administrator renewal message.
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({
      state: "qualifying", allocationId: "allocation-a", runId: "run-a"
    });
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ feePayerAddress: "gas-tank", mintAddress: "wrapped-mint" });
    expect(JSON.stringify(body)).not.toContain("workspace_read_only");
    expect(mocks.assessContributorQualifyingAllocations).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      contributorWalletAddress: "contributor-wallet",
      paidThroughBoundary: boundary
    }));
  });

  it("reserves the frozen Archive budget before the Gas Tank signs and binds the signature before broadcast", async () => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "qualifying" });
    const order: string[] = [];
    mocks.reserveArchiveSponsorSpend.mockImplementation(async () => {
      order.push("reserve");
      return { entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 10_005_000n };
    });
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      order.push("sign");
      await input.onSigned("5".repeat(88));
      order.push("send");
      return { signature: "5".repeat(88), feeLamports: "5000" };
    });
    mocks.bindArchiveSponsorSignature.mockImplementation(async () => { order.push("bind"); });

    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(200);
    expect(order).toEqual(["reserve", "sign", "bind", "send"]);
    expect(mocks.reserveArchiveSponsorSpend).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      operationType: "confidential_account_setup",
      feeLamports: 5_000n,
      rentLamports: 10_000_000n,
      recentBlockhash: "recent-blockhash"
    }));
    expect(mocks.bindArchiveSponsorSignature).toHaveBeenCalledWith(
      {}, expect.objectContaining({ entryId: "reservation-a" }), "5".repeat(88)
    );
  });

  it("never signs when the frozen budget cannot cover the setup and tells only the administrator", async () => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "qualifying" });
    mocks.reserveArchiveSponsorSpend.mockRejectedValue(new ArchiveSponsorBudgetError("archive_budget_exhausted"));
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    expect(mocks.notifyArchiveObligationNeedsRenewal).toHaveBeenCalledWith({}, { workspaceId: "workspace-a" });
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      status: "failed", failureCode: "archive_budget_exhausted"
    }));
  });

  it("fails closed and neutral when the frozen budget cannot be established", async () => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "qualifying" });
    mocks.reserveArchiveSponsorSpend.mockRejectedValue(new ArchiveSponsorBudgetError("archive_budget_unavailable"));
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("does not mention the budget in the contributor response when remaining budget is too small", async () => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "qualifying" });
    mocks.readArchiveBudgetRemaining.mockResolvedValue(1_000n);
    const response = await GET(request(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
    expect(mocks.notifyArchiveObligationNeedsRenewal).toHaveBeenCalledWith({}, { workspaceId: "workspace-a" });
  });

  it("fails closed when the frozen budget is unknown", async () => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue({ state: "qualifying" });
    mocks.readArchiveBudgetRemaining.mockResolvedValue(null);
    const response = await GET(request(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
  });

  it.each([
    ["has no qualifying allocation", { state: "not_qualifying" }],
    ["has unverifiable allocation evidence", { state: "evidence_unavailable" }]
  ] as const)("refuses neutrally when the contributor %s", async (_name, assessment) => {
    mocks.assessContributorQualifyingAllocations.mockResolvedValue(assessment);
    for (const response of [
      await GET(request(), context),
      await POST(request({ transactionBase64: "AQ==" }), context)
    ]) {
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: "sponsorship_unavailable" });
      // Nothing about subscription, Archive, paid-through dates or the Gas Tank is exposed.
      expect(text).not.toMatch(/read_only|archive|subscription|renew|gas_tank|balance/i);
    }
    expect(mocks.getWorkspaceGasTankSnapshot).not.toHaveBeenCalled();
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    // A non-qualifying request is not an unresolved obligation, so no renewal notice is raised.
    expect(mocks.notifyArchiveObligationNeedsRenewal).not.toHaveBeenCalled();
  });

  it("treats a workspace that never activated as having no qualifying allocation", async () => {
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "archive", subscription: null, paidThroughBoundary: null
    });
    const response = await GET(request(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
    expect(mocks.assessContributorQualifyingAllocations).not.toHaveBeenCalled();
  });

  it("does not use the Archive budget while the workspace is Active", async () => {
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "active", subscription: { status: "active" }, paidThroughBoundary: boundary
    });
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(200);
    expect(mocks.assessContributorQualifyingAllocations).not.toHaveBeenCalled();
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
    expect(mocks.bindArchiveSponsorSignature).not.toHaveBeenCalled();
  });

  it("keeps a scheduled cancellation Active before the paid-through boundary", async () => {
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "active", subscription: { status: "cancel_scheduled" }, paidThroughBoundary: boundary
    });
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(mocks.readArchiveBudgetRemaining).not.toHaveBeenCalled();
  });

  it("answers neutrally instead of naming the Gas Tank when it is uninitialized or low", async () => {
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "active", subscription: { status: "active" }, paidThroughBoundary: boundary
    });
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValueOnce(null);
    const missing = await GET(request(), context);
    expect(missing.status).toBe(409);
    await expect(missing.json()).resolves.toEqual({ error: "sponsorship_unavailable" });

    mocks.getWorkspaceGasTankSnapshot.mockResolvedValueOnce({
      address: "gas-tank", balanceLamports: "1000", lowBalance: true
    });
    const low = await GET(request(), context);
    expect(low.status).toBe(409);
    await expect(low.json()).resolves.toEqual({ error: "sponsorship_unavailable" });
  });

  it("still denies a non-contributor role before reading any workspace state", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "finance_auditor" });
    const response = await POST(request({ transactionBase64: "AQ==" }), context);
    expect(response.status).toBe(403);
    expect(mocks.readWorkspaceEntitlement).not.toHaveBeenCalled();
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  clearSessionCookie: vi.fn(),
  getDatabase: vi.fn(),
  getSessionState: vi.fn(),
  getWorkspaceForUser: vi.fn(),
  findWorkspaceContributorByWallet: vi.fn(),
  findSponsoredCircleAccountCreation: vi.fn(),
  getContributorConfidentialAccount: vi.fn(),
  getWorkspaceDeletionState: vi.fn(),
  hasOpenContributorPayrollAllocations: vi.fn(),
  readWorkspaceEntitlement: vi.fn(),
  readArchiveBudgetRemaining: vi.fn(),
  reserveArchiveSponsorSpend: vi.fn(),
  bindArchiveSponsorSignature: vi.fn(),
  getWorkspaceGasTankSnapshot: vi.fn(),
  getWorkspaceGasTankOperationByIdempotencyKey: vi.fn(),
  listPreparedGasTankOperationsForOwner: vi.fn(),
  beginGasTankOperationAttempt: vi.fn(),
  updateGasTankOperationAttempt: vi.fn(),
  withWorkspaceGasTankKey: vi.fn(),
  loadPayloreConfig: vi.fn(),
  inspectSponsoredConfidentialSetupTransaction: vi.fn(),
  submitSponsoredConfidentialSetupTransaction: vi.fn(),
  assertAllowedContributorSponsoredMessage: vi.fn(),
  listContributorProofAccountCreations: vi.fn(),
  checkCashOutAdmission: vi.fn(),
  registerCashOutTransaction: vi.fn(),
  bindCashOutTransactionSignature: vi.fn(),
  settleCashOutOperation: vi.fn(),
  getGasTankCashOutOperationByKey: vi.fn(),
  buildWrappedUsdcUnwrapPlan: vi.fn(),
  findAssociatedTokenPda: vi.fn(),
  readSolanaRpc: vi.fn(),
  assertSponsoredCost: vi.fn(),
  logServerFailure: vi.fn()
}));
vi.mock("server-only", () => ({}));
vi.mock("@paylore/database", () => ({
  beginGasTankOperationAttempt: mocks.beginGasTankOperationAttempt,
  findSponsoredCircleAccountCreation: mocks.findSponsoredCircleAccountCreation,
  findWorkspaceContributorByWallet: mocks.findWorkspaceContributorByWallet,
  getContributorConfidentialAccount: mocks.getContributorConfidentialAccount,
  getWorkspaceDeletionState: mocks.getWorkspaceDeletionState,
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  getGasTankCashOutOperationByKey: mocks.getGasTankCashOutOperationByKey,
  getWorkspaceGasTankOperationByIdempotencyKey: mocks.getWorkspaceGasTankOperationByIdempotencyKey,
  hasOpenContributorPayrollAllocations: mocks.hasOpenContributorPayrollAllocations,
  listPreparedGasTankOperationsForOwner: mocks.listPreparedGasTankOperationsForOwner,
  updateGasTankOperationAttempt: mocks.updateGasTankOperationAttempt
}));
vi.mock("@solana/kit", () => ({ address: (value: string) => value }));
vi.mock("@solana-program/token-2022", () => ({
  TOKEN_2022_PROGRAM_ADDRESS: "token-2022",
  findAssociatedTokenPda: mocks.findAssociatedTokenPda
}));
vi.mock("../components/workspace/token-wrap-transaction", () => ({
  buildWrappedUsdcUnwrapPlan: mocks.buildWrappedUsdcUnwrapPlan
}));
vi.mock("../components/workspace/token-wrap-compatibility", () => ({
  DEVNET_TOKEN_WRAP_EXPECTED: {
    programAddress: "wrap-program",
    wrappedMintAddress: "wrapped-mint",
    unwrappedMintAddress: "circle-mint"
  }
}));
vi.mock("./session", () => ({
  clearSessionCookie: mocks.clearSessionCookie,
  getSessionState: mocks.getSessionState
}));
vi.mock("./security", () => ({
  assertSameOrigin: mocks.assertSameOrigin,
  RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("./db", () => ({ getDatabase: mocks.getDatabase }));
vi.mock("./config", () => ({ loadPayloreConfig: mocks.loadPayloreConfig }));
vi.mock("./gas-tank", () => ({
  getWorkspaceGasTankSnapshot: mocks.getWorkspaceGasTankSnapshot,
  withWorkspaceGasTankKey: mocks.withWorkspaceGasTankKey
}));
vi.mock("./solana/rpc", () => ({ readSolanaRpc: mocks.readSolanaRpc }));
vi.mock("./gas-tank-sponsorship-policy", () => ({
  GasTankSponsorshipPolicyError: class GasTankSponsorshipPolicyError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  assertSponsoredCost: mocks.assertSponsoredCost
}));
vi.mock("./gas-tank-contributor-sponsorship-policy", () => ({
  MAX_CONTRIBUTOR_SPONSORED_RENT_PER_TRANSACTION_LAMPORTS: 12_000_000n,
  MAX_SPONSORED_CLOSE_OPERATION_COST_LAMPORTS: 5_000_000n,
  MAX_SPONSORED_CASH_OUT_OPERATION_COST_LAMPORTS: 15_000_000n,
  assertAllowedContributorSponsoredMessage: mocks.assertAllowedContributorSponsoredMessage,
  listContributorProofAccountCreations: mocks.listContributorProofAccountCreations
}));
vi.mock("./gas-tank-cash-out-core", () => ({
  CASH_OUT_OPERATION_KEY_PATTERN: /^[A-Za-z0-9_-]{16,80}$/,
  CashOutAdmissionError: class CashOutAdmissionError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  checkCashOutAdmission: mocks.checkCashOutAdmission,
  registerCashOutTransaction: mocks.registerCashOutTransaction,
  bindCashOutTransactionSignature: mocks.bindCashOutTransactionSignature,
  settleCashOutOperation: mocks.settleCashOutOperation
}));
vi.mock("./confidential-account-sponsorship", () => ({
  inspectSponsoredConfidentialSetupTransaction: mocks.inspectSponsoredConfidentialSetupTransaction,
  submitSponsoredConfidentialSetupTransaction: mocks.submitSponsoredConfidentialSetupTransaction
}));
vi.mock("./workspace-entitlement", () => ({ readWorkspaceEntitlement: mocks.readWorkspaceEntitlement }));
vi.mock("./server-error-log", () => ({ logServerFailure: mocks.logServerFailure }));
vi.mock("./archive-sponsor-budget", () => ({
  ArchiveSponsorBudgetError: class ArchiveSponsorBudgetError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  archiveReservationKey: (key: string) => `archive:${key}`,
  bindArchiveSponsorSignature: mocks.bindArchiveSponsorSignature,
  readArchiveBudgetRemaining: mocks.readArchiveBudgetRemaining,
  reserveArchiveSponsorSpend: mocks.reserveArchiveSponsorSpend
}));

import { GasTankSponsorshipPolicyError } from "./gas-tank-sponsorship-policy";
import { ArchiveSponsorBudgetError } from "./archive-sponsor-budget";
import { CashOutAdmissionError, type CashOutAdmissionCode } from "./gas-tank-cash-out-core";
import { RequestSecurityError } from "./security";
import {
  handleContributorRelayGet,
  handleContributorRelayPost
} from "./sponsored-contributor-relay";
import type { ContributorSponsoredFamily } from "./gas-tank-contributor-sponsorship-policy";

const params = Promise.resolve({ workspaceId: "workspace-a" });
const boundary = new Date("2026-06-01T00:00:00.000Z");
const SIGNATURE = "5".repeat(88);
const FAMILIES: ContributorSponsoredFamily[] = ["confidential_account_close", "contributor_cash_out"];
const NEUTRAL = { error: "sponsorship_unavailable" };

function post(body?: unknown, raw?: string): Request {
  return new Request("https://paylore.test/api/sponsorship", {
    method: "POST",
    headers: { origin: "https://paylore.test", "content-type": "application/json" },
    body: raw ?? JSON.stringify(body)
  });
}
const tx = { transactionBase64: "AQ==" };

function expireWorkspace() {
  mocks.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "archive", subscription: { status: "expired" }, paidThroughBoundary: boundary
  });
}
const GAS_TANK_PREFIX = "gas-tank";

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
  mocks.getContributorConfidentialAccount.mockResolvedValue({
    status: "ready", ownerWalletAddress: "contributor-wallet", tokenAccountAddress: "token-account"
  });
  mocks.getWorkspaceDeletionState.mockResolvedValue(null);
  mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(false);
  mocks.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "active", subscription: { status: "active" }, paidThroughBoundary: boundary
  });
  mocks.readArchiveBudgetRemaining.mockResolvedValue(50_000_000n);
  mocks.reserveArchiveSponsorSpend.mockResolvedValue({
    entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 10_005_000n
  });
  mocks.bindArchiveSponsorSignature.mockResolvedValue(undefined);
  mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
    address: GAS_TANK_PREFIX, balanceLamports: "50000000", lowBalance: false
  });
  mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(null);
  mocks.listPreparedGasTankOperationsForOwner.mockResolvedValue([]);
  mocks.findSponsoredCircleAccountCreation.mockResolvedValue("none");
  mocks.findAssociatedTokenPda.mockResolvedValue(["token-account"]);
  mocks.loadPayloreConfig.mockReturnValue({
    PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint",
    PAYLORE_SUBSCRIPTION_USDC_MINT: "circle-mint",
    TOKEN_WRAP_PROGRAM_ID: "wrap-program",
    TOKEN_WRAP_UNWRAP_ENABLED: false
  });
  mocks.assertAllowedContributorSponsoredMessage.mockReturnValue({
    reservedRentLamports: 2_000_000n, actions: new Set(["create_proof_account", "verify_proof"])
  });
  mocks.inspectSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
    input.assertMessage?.({ version: 0, staticAccounts: [], header: {}, instructions: [] });
    return {
      transaction: { messageBytes: Uint8Array.of(1), signatures: {} },
      messageBytes: Uint8Array.of(1),
      recentBlockhash: "recent-blockhash",
      feeLamports: 5_000n,
      reservedRentLamports: 2_000_000n,
      transactionBytes: 400
    };
  });
  mocks.beginGasTankOperationAttempt.mockResolvedValue({
    status: "started",
    operation: { id: "operation-a", updatedAt: new Date("2026-10-22T00:00:00.000Z") }
  });
  mocks.withWorkspaceGasTankKey.mockImplementation(async (_db, _workspace, callback) =>
    callback(new Uint8Array(64))
  );
  mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
    await input.onSigned?.(SIGNATURE);
    return { signature: SIGNATURE, feeLamports: "5000" };
  });
  mocks.updateGasTankOperationAttempt.mockResolvedValue(true);
  mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "finalized", err: null }] });
  mocks.listContributorProofAccountCreations.mockReturnValue([]);
  mocks.checkCashOutAdmission.mockResolvedValue({ status: "untracked" });
  mocks.registerCashOutTransaction.mockResolvedValue(null);
  mocks.bindCashOutTransactionSignature.mockResolvedValue(undefined);
  mocks.settleCashOutOperation.mockResolvedValue(null);
  mocks.getGasTankCashOutOperationByKey.mockResolvedValue({ id: "parent-op" });
});

describe.each(FAMILIES)("sponsored contributor relay preflight (%s)", (family) => {
  it("returns only the Gas Tank payer address and mint to an eligible contributor", async () => {
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      feePayerAddress: GAS_TANK_PREFIX, mintAddress: "wrapped-mint"
    });
  });

  it("regression: an expired workspace still sponsors the contributor from the frozen budget instead of refusing with the administrator renewal text", async () => {
    expireWorkspace();
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toMatch(/workspace_read_only|renew|subscription|archive|not active/i);
    expect(mocks.readArchiveBudgetRemaining).toHaveBeenCalledWith({}, "workspace-a");
  });

  it("does not touch the Archive budget while the workspace is Active, even with a scheduled cancellation", async () => {
    mocks.readWorkspaceEntitlement.mockResolvedValue({
      entitlement: "active", subscription: { status: "cancel_scheduled" }, paidThroughBoundary: boundary
    });
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(200);
    expect(mocks.readArchiveBudgetRemaining).not.toHaveBeenCalled();
  });

  it.each([
    ["the frozen Archive budget is too small", () => mocks.readArchiveBudgetRemaining.mockResolvedValue(1_000n)],
    ["the frozen Archive budget is unknown", () => mocks.readArchiveBudgetRemaining.mockResolvedValue(null)]
  ])("answers neutrally when %s", async (_name, arrange) => {
    expireWorkspace();
    arrange();
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual(NEUTRAL);
    expect(text).not.toMatch(/read_only|archive|subscription|renew|balance|budget/i);
  });

  it.each([
    ["the Gas Tank is uninitialized", () => mocks.getWorkspaceGasTankSnapshot.mockResolvedValue(null)],
    ["the Gas Tank balance is too low", () => mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: GAS_TANK_PREFIX, balanceLamports: "1000", lowBalance: true
    })],
    ["the workspace is pending deletion", () => mocks.getWorkspaceDeletionState.mockResolvedValue({
      deletionScheduledAt: new Date(), deletionCanceledAt: null
    })]
  ])("answers neutrally when %s", async (_name, arrange) => {
    arrange();
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(NEUTRAL);
  });

  it("requires admission cover for the whole operation, not just one transaction", async () => {
    const admission = family === "contributor_cash_out" ? 15_000_000n : 5_000_000n;
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: GAS_TANK_PREFIX, balanceLamports: String(admission - 1n), lowBalance: true
    });
    expect((await handleContributorRelayGet(params, family)).status).toBe(409);
    mocks.getWorkspaceGasTankSnapshot.mockResolvedValue({
      address: GAS_TANK_PREFIX, balanceLamports: String(admission), lowBalance: false
    });
    expect((await handleContributorRelayGet(params, family)).status).toBe(200);
  });

  it.each([
    ["an organization admin", "organization_admin"],
    ["a finance auditor", "finance_auditor"]
  ])("denies %s before reading any workspace state", async (_name, role) => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role });
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(403);
    expect(mocks.readWorkspaceEntitlement).not.toHaveBeenCalled();
    expect(mocks.getWorkspaceGasTankSnapshot).not.toHaveBeenCalled();
  });

  it("requires a ready account owned by the authenticated wallet", async () => {
    for (const account of [
      null,
      { status: "pending", ownerWalletAddress: "contributor-wallet", tokenAccountAddress: "token-account" },
      { status: "ready", ownerWalletAddress: "someone-else", tokenAccountAddress: "token-account" },
      { status: "ready", ownerWalletAddress: "contributor-wallet", tokenAccountAddress: "other-token-account" }
    ]) {
      mocks.getContributorConfidentialAccount.mockResolvedValue(account);
      const response = await handleContributorRelayGet(params, family);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: "contributor_confidential_account_not_ready" });
    }
  });

  it("reports an unauthenticated caller without reading the workspace", async () => {
    mocks.getSessionState.mockResolvedValue({ status: "anonymous" });
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(401);
    expect(mocks.clearSessionCookie).toHaveBeenCalled();
    expect(mocks.readWorkspaceEntitlement).not.toHaveBeenCalled();
  });

  it("answers 503 without detail when a dependency fails", async () => {
    mocks.readWorkspaceEntitlement.mockRejectedValue(new Error("database password=hunter2"));
    const response = await handleContributorRelayGet(params, family);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "sponsored_relay_unavailable" });
    expect(text).not.toContain("hunter2");
  });
});

describe("close eligibility", () => {
  it("refuses a sponsored close while payroll allocations are open, but still lets cash-out proceed", async () => {
    mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(true);
    const close = await handleContributorRelayGet(params, "confidential_account_close");
    expect(close.status).toBe(409);
    await expect(close.json()).resolves.toEqual({ error: "confidential_account_close_not_eligible" });
    const cashOut = await handleContributorRelayGet(params, "contributor_cash_out");
    expect(cashOut.status).toBe(200);
    expect(mocks.hasOpenContributorPayrollAllocations).toHaveBeenCalledTimes(1);
  });

  it("does not sponsor a new close transaction while allocations are open", async () => {
    mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(true);
    const response = await handleContributorRelayPost(post(tx), params, "confidential_account_close");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "confidential_account_close_not_eligible" });
    expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("still confirms an already finalized close transaction after eligibility changed", async () => {
    mocks.hasOpenContributorPayrollAllocations.mockResolvedValue(true);
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
      id: "operation-done", status: "finalized", transactionSignature: SIGNATURE, feeLamports: "5000",
      requestDigest: null, failureCode: null, updatedAt: new Date()
    });
    const response = await handleContributorRelayPost(post(tx), params, "confidential_account_close");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "finalized" });
  });
});

describe.each(FAMILIES)("sponsored contributor relay submission (%s)", (family) => {
  it("checks the family allowlist, reserves fee and rent, then signs and submits", async () => {
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "submitted" });

    expect(mocks.assertAllowedContributorSponsoredMessage).toHaveBeenCalledWith(expect.objectContaining({
      family,
      feePayerAddress: GAS_TANK_PREFIX,
      ownerAddress: "contributor-wallet",
      mintAddress: "wrapped-mint",
      tokenAccountAddress: "token-account"
    }));
    expect(mocks.inspectSponsoredConfidentialSetupTransaction).toHaveBeenCalledWith(expect.objectContaining({
      ownerAddress: "contributor-wallet",
      gasTankAddress: GAS_TANK_PREFIX,
      maxReservedRentLamports: 12_000_000n,
      deferCostCheck: true
    }));
    // Unlike setup, the temporary rent is part of the cost admission check.
    expect(mocks.assertSponsoredCost).toHaveBeenCalledWith(expect.objectContaining({
      feeLamports: 5_000n, rentLamports: 2_000_000n, transactionBytes: 400
    }));
    expect(mocks.beginGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      operationType: family,
      reservedFeeLamports: "5000",
      availableBalanceLamports: "50000000",
      operationData: expect.objectContaining({
        ownerAddress: "contributor-wallet",
        tokenAccountAddress: "token-account",
        recentBlockhash: "recent-blockhash",
        reservedRentLamports: "2000000",
        actions: ["create_proof_account", "verify_proof"]
      })
    }));
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      status: "prepared", transactionSignature: SIGNATURE, feeLamports: "5000"
    }));
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
  });

  it("keys idempotency per family so one signed message cannot be replayed into the other", async () => {
    const keys: string[] = [];
    mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockImplementation(async (_db, _workspace, key) => {
      keys.push(key);
      return null;
    });
    for (const each of FAMILIES) await handleContributorRelayPost(post(tx), params, each);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^confidential-account-close:[0-9a-f]{64}$/);
    expect(keys[1]).toMatch(/^contributor-cash-out:[0-9a-f]{64}$/);
    expect(keys[0]!.split(":")[1]).not.toBe(keys[1]!.split(":")[1]);
  });

  it("reserves the frozen Archive budget before the Gas Tank signs and binds the signature before broadcast", async () => {
    expireWorkspace();
    const order: string[] = [];
    mocks.reserveArchiveSponsorSpend.mockImplementation(async () => {
      order.push("reserve");
      return { entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 2_005_000n };
    });
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      order.push("sign");
      await input.onSigned(SIGNATURE);
      order.push("send");
      return { signature: SIGNATURE, feeLamports: "5000" };
    });
    mocks.bindArchiveSponsorSignature.mockImplementation(async () => { order.push("bind"); });

    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(200);
    expect(order).toEqual(["reserve", "sign", "bind", "send"]);
    expect(mocks.reserveArchiveSponsorSpend).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      operationType: family,
      feeLamports: 5_000n,
      rentLamports: 2_000_000n,
      recentBlockhash: "recent-blockhash"
    }));
    expect(mocks.bindArchiveSponsorSignature).toHaveBeenCalledWith(
      {}, expect.objectContaining({ entryId: "reservation-a" }), SIGNATURE
    );
  });

  it.each(["archive_budget_exhausted", "archive_budget_unavailable"] as const)(
    "never signs when the frozen budget refuses (%s) and answers neutrally",
    async (code) => {
      expireWorkspace();
      mocks.reserveArchiveSponsorSpend.mockRejectedValue(new ArchiveSponsorBudgetError(code));
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(NEUTRAL);
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
      expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
        status: "failed", failureCode: code
      }));
    }
  );

  it.each([
    ["the cost admission check", () => mocks.assertSponsoredCost.mockImplementation(() => {
      throw new GasTankSponsorshipPolicyError("gas_tank_insufficient_balance");
    })],
    ["the reservation", () => mocks.beginGasTankOperationAttempt.mockResolvedValue({
      status: "gas_tank_insufficient_balance", operation: null
    })]
  ])("answers neutrally and signs nothing when %s finds the Gas Tank short", async (_name, arrange) => {
    arrange();
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(NEUTRAL);
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("answers a competing reservation with a conflict instead of signing twice", async () => {
    mocks.beginGasTankOperationAttempt.mockResolvedValue({ status: "conflict", operation: null });
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsored_relay_conflict" });
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("refuses non-contributor roles and a missing contributor before any policy work", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
    expect((await handleContributorRelayPost(post(tx), params, family)).status).toBe(403);
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.findWorkspaceContributorByWallet.mockResolvedValue(null);
    expect((await handleContributorRelayPost(post(tx), params, family)).status).toBe(404);
    expect(mocks.inspectSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("rejects oversized, malformed and unknown-field requests", async () => {
    expect((await handleContributorRelayPost(post(undefined, "x".repeat(6_000)), params, family)).status).toBe(413);
    expect((await handleContributorRelayPost(post(undefined, "{not json"), params, family)).status).toBe(400);
    expect((await handleContributorRelayPost(post({ transactionBase64: "AQ==", extra: 1 }), params, family)).status).toBe(400);
    expect(mocks.inspectSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("maps a cross-site request to 403", async () => {
    mocks.assertSameOrigin.mockImplementation(() => { throw new RequestSecurityError("cross-site"); });
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(403);
    expect(mocks.inspectSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["sponsored_transaction_invalid", 409],
    ["confidential_setup_owner_signature_invalid", 403],
    ["sponsored_transaction_encoding_invalid", 400]
  ])("returns the policy code %s with status %i and signs nothing", async (code, status) => {
    mocks.inspectSponsoredConfidentialSetupTransaction.mockRejectedValue(new GasTankSponsorshipPolicyError(code));
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: code });
    expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("marks the operation failed and hides internals when signing or sending throws", async () => {
    mocks.submitSponsoredConfidentialSetupTransaction.mockRejectedValue(new Error("rpc key=sk-live-123"));
    const response = await handleContributorRelayPost(post(tx), params, family);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "sponsored_relay_unavailable" });
    expect(text).not.toContain("sk-live-123");
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      operationId: "operation-a", status: "failed", failureCode: "sponsored_relay_failed"
    }));
    // Details go only to the redacting server logger, never into the response.
    expect(mocks.logServerFailure).toHaveBeenCalledWith("sponsored_contributor_relay_failed", expect.any(Error));
  });

  describe("replay, retry and reconciliation", () => {
    const prepared = {
      id: "operation-prepared",
      status: "prepared",
      transactionSignature: SIGNATURE,
      feeLamports: "5000",
      failureCode: null,
      requestDigest: null,
      updatedAt: new Date("2026-10-22T00:00:00.000Z"),
      operationData: {
        ownerAddress: "contributor-wallet", recentBlockhash: "recent-blockhash", reservedRentLamports: "2000000"
      }
    };

    it("returns an already finalized operation without signing again", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({ ...prepared, status: "finalized" });
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "finalized" });
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
      expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
    });

    it("promotes a prepared operation to finalized once the chain agrees", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "finalized" });
      expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
        operationId: "operation-prepared", status: "finalized"
      }));
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("reports a transaction that finalized with an error, never as a success", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] });
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: "sponsored_relay_transaction_failed" });
      expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
        status: "failed", failureCode: "finalized_chain_failure"
      }));
    });

    it("keeps an unfinalized transaction pending and never submits it again", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "confirmed", err: null }] });
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({
        signature: SIGNATURE, status: "pending", error: "sponsored_relay_pending"
      });
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("releases an expired prepared reservation and asks for a fresh transaction", async () => {
      mocks.listPreparedGasTankOperationsForOwner.mockResolvedValue([prepared]);
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
        ...prepared, status: "cancelled", failureCode: "recent_blockhash_expired"
      });
      mocks.readSolanaRpc.mockImplementation(async (method: string) =>
        method === "getSignatureStatuses" ? { value: [null] }
          : method === "isBlockhashValid" ? { value: false }
          : method === "getTransaction" ? null : { value: [] }
      );
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: "sponsored_relay_blockhash_expired", action: "prepare_fresh_transaction"
      });
      expect(mocks.listPreparedGasTankOperationsForOwner).toHaveBeenCalledWith(
        {}, "workspace-a", family, "contributor-wallet"
      );
      expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
        operationId: "operation-prepared", status: "cancelled", failureCode: "recent_blockhash_expired"
      }));
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("does not release a reservation whose signature may still land when the chain cannot prove otherwise", async () => {
      mocks.listPreparedGasTankOperationsForOwner.mockResolvedValue([prepared]);
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      mocks.readSolanaRpc.mockImplementation(async (method: string) =>
        method === "getSignatureStatuses" ? { value: [null] }
          : method === "isBlockhashValid" ? { value: true }
          : method === "getTransaction" ? null : { value: [] }
      );
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(202);
      expect(mocks.updateGasTankOperationAttempt).not.toHaveBeenCalledWith({}, expect.objectContaining({
        status: "cancelled"
      }));
    });

    it("answers a lost expiry race with pending, never with a second submission", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      mocks.readSolanaRpc.mockImplementation(async (method: string) =>
        method === "getSignatureStatuses" ? { value: [null] }
          : method === "isBlockhashValid" ? { value: false }
          : method === "getTransaction" ? null : { value: [] }
      );
      mocks.updateGasTankOperationAttempt.mockResolvedValue(false);
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(202);
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("reports a previously failed on-chain attempt without resubmitting it", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
        ...prepared, status: "failed", failureCode: "finalized_chain_failure"
      });
      const response = await handleContributorRelayPost(post(tx), params, family);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: "sponsored_relay_transaction_failed" });
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("answers an in-flight reservation with pending and a mismatched digest with a conflict", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({ ...prepared, status: "preparing", transactionSignature: null });
      const pending = await handleContributorRelayPost(post(tx), params, family);
      expect(pending.status).toBe(409);
      await expect(pending.json()).resolves.toEqual({ error: "sponsored_relay_pending" });

      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({ ...prepared, requestDigest: "different" });
      const conflict = await handleContributorRelayPost(post(tx), params, family);
      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toEqual({ error: "sponsored_relay_conflict" });
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });
  });
});

describe("cash-out unwrap expectation", () => {
  const unwrapConfig = {
    PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint",
    PAYLORE_SUBSCRIPTION_USDC_MINT: "circle-mint",
    TOKEN_WRAP_PROGRAM_ID: "wrap-program",
    TOKEN_WRAP_UNWRAP_ENABLED: true
  };
  beforeEach(() => {
    mocks.buildWrappedUsdcUnwrapPlan.mockResolvedValue({
      plan: {
        kind: "sequential",
        plans: [
          { kind: "single", instruction: { programAddress: "ata-program", accounts: [] } },
          {
            kind: "single",
            instruction: {
              programAddress: "wrap-program",
              accounts: [{ address: "unwrap-a" }, { address: "unwrap-b" }]
            }
          }
        ]
      },
      destinationTokenAccount: "circle-ata",
      sourceTokenAccount: "wrapped-ata"
    });
  });

  it("derives the approved unwrap path from configuration for cash-out only", async () => {
    mocks.loadPayloreConfig.mockReturnValue(unwrapConfig);
    await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(mocks.buildWrappedUsdcUnwrapPlan).toHaveBeenCalledWith(expect.objectContaining({
      ownerAddress: "contributor-wallet",
      wrappedMintAddress: "wrapped-mint",
      unwrappedMintAddress: "circle-mint",
      tokenWrapProgramAddress: "wrap-program"
    }));
    expect(mocks.assertAllowedContributorSponsoredMessage).toHaveBeenCalledWith(expect.objectContaining({
      unwrap: {
        tokenWrapProgramAddress: "wrap-program",
        circleMintAddress: "circle-mint",
        circleTokenAccountAddress: "circle-ata",
        unwrapAccounts: ["unwrap-a", "unwrap-b"]
      }
    }));
  });

  it("never allows unwrap for CloseAccount", async () => {
    mocks.loadPayloreConfig.mockReturnValue(unwrapConfig);
    await handleContributorRelayPost(post(tx), params, "confidential_account_close");
    expect(mocks.buildWrappedUsdcUnwrapPlan).not.toHaveBeenCalled();
    expect(mocks.assertAllowedContributorSponsoredMessage).toHaveBeenCalledWith(expect.objectContaining({
      unwrap: undefined
    }));
  });

  it.each([
    ["unwrap is disabled", { ...unwrapConfig, TOKEN_WRAP_UNWRAP_ENABLED: false }],
    ["the Circle mint is missing", { ...unwrapConfig, PAYLORE_SUBSCRIPTION_USDC_MINT: undefined }],
    ["the Circle mint is not the approved one", { ...unwrapConfig, PAYLORE_SUBSCRIPTION_USDC_MINT: "other-mint" }],
    ["the Token Wrap program is not the approved one", { ...unwrapConfig, TOKEN_WRAP_PROGRAM_ID: "other-program" }]
  ])("offers no unwrap path when %s", async (_name, config) => {
    mocks.loadPayloreConfig.mockReturnValue(config);
    await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(mocks.assertAllowedContributorSponsoredMessage).toHaveBeenCalledWith(expect.objectContaining({
      unwrap: undefined
    }));
  });
});

describe("sponsoring the contributor's Circle-USDC account during an unwrap", () => {
  const ACCOUNT_RENT = 4_078_560n;
  const unwrapConfig = {
    PAYLORE_WRAPPED_USDC_MINT: "wrapped-mint",
    PAYLORE_SUBSCRIPTION_USDC_MINT: "circle-mint",
    TOKEN_WRAP_PROGRAM_ID: "wrap-program",
    TOKEN_WRAP_UNWRAP_ENABLED: true
  };
  /** The unwrap that creates the missing account, and the one into an account that already exists. */
  const creating = {
    reservedRentLamports: ACCOUNT_RENT, actions: new Set(["create_destination_account", "unwrap"])
  };
  const existing = { reservedRentLamports: 0n, actions: new Set(["unwrap"]) };

  function arrange(verdict: { reservedRentLamports: bigint; actions: Set<string> }) {
    mocks.assertAllowedContributorSponsoredMessage.mockReturnValue(verdict);
    // Like the real inspection, report the rent the allowlist reserved for the message.
    mocks.inspectSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      const checked = input.assertMessage?.({ version: 0, staticAccounts: [], header: {}, instructions: [] });
      return {
        transaction: { messageBytes: Uint8Array.of(1), signatures: {} },
        messageBytes: Uint8Array.of(1),
        recentBlockhash: "recent-blockhash",
        feeLamports: 5_000n,
        reservedRentLamports: checked?.reservedRentLamports ?? 0n,
        transactionBytes: 400
      };
    });
  }

  beforeEach(() => {
    mocks.loadPayloreConfig.mockReturnValue(unwrapConfig);
    mocks.buildWrappedUsdcUnwrapPlan.mockResolvedValue({
      plan: {
        kind: "sequential",
        plans: [{
          kind: "single",
          instruction: { programAddress: "wrap-program", accounts: [{ address: "unwrap-a" }] }
        }]
      },
      destinationTokenAccount: "circle-ata",
      sourceTokenAccount: "wrapped-ata"
    });
  });

  it("reserves the account's rent next to the fee: in the cost check and the Gas Tank balance reservation", async () => {
    arrange(creating);
    const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(mocks.assertSponsoredCost).toHaveBeenCalledWith(expect.objectContaining({
      feeLamports: 5_000n, rentLamports: ACCOUNT_RENT, balanceLamports: 50_000_000n
    }));
    expect(mocks.beginGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      operationType: "contributor_cash_out",
      reservedFeeLamports: "5000",
      operationData: expect.objectContaining({
        reservedRentLamports: String(ACCOUNT_RENT),
        actions: ["create_destination_account", "unwrap"]
      })
    }));
    expect(mocks.findSponsoredCircleAccountCreation).toHaveBeenCalledWith({}, "workspace-a", "contributor-wallet");
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
  });

  it("never records the account's rent as temporary proof-account rent that comes back to the Gas Tank", async () => {
    arrange(creating);
    const response = await handleContributorRelayPost(
      post({ transactionBase64: "AQ==", operationKey: "plan-key-0123456789abcdef" }),
      params,
      "contributor_cash_out"
    );
    expect(response.status).toBe(200);
    // Neither the admission check nor the registration is handed the account as a proof account to
    // track: only proof and record accounts the Gas Tank gets back are tracked, and this one is the
    // contributor's own.
    expect(mocks.checkCashOutAdmission).toHaveBeenCalledWith({}, expect.objectContaining({
      creations: [], withdraw: false
    }));
    expect(mocks.registerCashOutTransaction).toHaveBeenCalledWith({}, expect.objectContaining({
      creations: [], withdraw: false
    }));
  });

  it("reserves the account's rent from the frozen Archive budget before the Gas Tank signs", async () => {
    expireWorkspace();
    arrange(creating);
    const order: string[] = [];
    mocks.reserveArchiveSponsorSpend.mockImplementation(async () => {
      order.push("reserve");
      return { entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: ACCOUNT_RENT + 5_000n };
    });
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      order.push("sign");
      await input.onSigned(SIGNATURE);
      return { signature: SIGNATURE, feeLamports: "5000" };
    });
    const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(order).toEqual(["reserve", "sign"]);
    expect(mocks.reserveArchiveSponsorSpend).toHaveBeenCalledWith({}, expect.objectContaining({
      operationType: "contributor_cash_out", feeLamports: 5_000n, rentLamports: ACCOUNT_RENT
    }));
  });

  it("answers neutrally and signs nothing when the frozen Archive budget cannot cover the fee and the rent", async () => {
    expireWorkspace();
    arrange(creating);
    mocks.reserveArchiveSponsorSpend.mockRejectedValue(new ArchiveSponsorBudgetError("archive_budget_exhausted"));
    const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(NEUTRAL);
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("answers neutrally and signs nothing when the Gas Tank holds the fee but not the rent", async () => {
    arrange(creating);
    mocks.assertSponsoredCost.mockImplementation((cost: { rentLamports: bigint }) => {
      if (cost.rentLamports > 0n) throw new GasTankSponsorshipPolicyError("gas_tank_insufficient_balance");
    });
    const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(NEUTRAL);
    expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("sponsors an unwrap into an existing account with no rent at stake, and never consults the earlier-creation check", async () => {
    arrange(existing);
    const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(mocks.assertSponsoredCost).toHaveBeenCalledWith(expect.objectContaining({ rentLamports: 0n }));
    expect(mocks.beginGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      operationData: expect.objectContaining({ reservedRentLamports: "0", actions: ["unwrap"] })
    }));
    expect(mocks.findSponsoredCircleAccountCreation).not.toHaveBeenCalled();
  });

  describe("the Gas Tank pays for a contributor's Circle-USDC account at most once", () => {
    it("answers neutrally, before reserving or signing anything, when it already paid for this wallet's account", async () => {
      arrange(creating);
      mocks.findSponsoredCircleAccountCreation.mockResolvedValue("paid");
      const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(NEUTRAL);
      expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
      expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("answers neutrally in Archive too, and reserves nothing from the frozen budget", async () => {
      expireWorkspace();
      arrange(creating);
      mocks.findSponsoredCircleAccountCreation.mockResolvedValue("paid");
      const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(NEUTRAL);
      expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("answers pending, not unavailable, while an earlier sponsored creation may still land, so no other payer is offered", async () => {
      arrange(creating);
      mocks.findSponsoredCircleAccountCreation.mockResolvedValue("in_flight");
      const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
      expect(response.status).toBe(409);
      const body = await response.json() as { error: string };
      expect(body.error).toBe("sponsored_relay_pending");
      expect(body).not.toEqual(NEUTRAL);
      expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
      expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    });

    it("still replays the answer for the very transaction that created the account", async () => {
      arrange(creating);
      mocks.findSponsoredCircleAccountCreation.mockResolvedValue("paid");
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
        id: "operation-done", status: "finalized", transactionSignature: SIGNATURE, feeLamports: "5000",
        requestDigest: null, failureCode: null, updatedAt: new Date()
      });
      const response = await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "finalized" });
      expect(mocks.findSponsoredCircleAccountCreation).not.toHaveBeenCalled();
    });

    it("never consults the check for the CloseAccount family", async () => {
      mocks.assertAllowedContributorSponsoredMessage.mockReturnValue({
        reservedRentLamports: 0n, actions: new Set(["close_account"])
      });
      const response = await handleContributorRelayPost(post(tx), params, "confidential_account_close");
      expect(response.status).toBe(200);
      expect(mocks.findSponsoredCircleAccountCreation).not.toHaveBeenCalled();
    });
  });
});

describe("contributor cash-out parent operation", () => {
  const KEY = "plan-key-0123456789abcdef";
  const keyed = { transactionBase64: "AQ==", operationKey: KEY };
  const creations = [
    { address: "context-1", kind: "zk_context_state", ownerProgram: "zk-program", lamports: 2_000_000n }
  ];
  const registration = { operationId: "parent-op", proofAddresses: ["context-1"], withdraw: false };
  const finalizedReplay = {
    id: "operation-done", status: "finalized", transactionSignature: SIGNATURE, feeLamports: "5000",
    requestDigest: null, failureCode: null, updatedAt: new Date()
  };

  it("hands the plan key, the proof accounts and the withdrawal flag to the admission check before anything is reserved", async () => {
    mocks.listContributorProofAccountCreations.mockReturnValue(creations);
    mocks.assertAllowedContributorSponsoredMessage.mockReturnValue({
      reservedRentLamports: 2_000_000n, actions: new Set(["withdraw"])
    });
    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(mocks.checkCashOutAdmission).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      ownerAddress: "contributor-wallet",
      operationKey: KEY,
      gasTankAddress: GAS_TANK_PREFIX,
      creations,
      withdraw: true
    });
    expect(mocks.listContributorProofAccountCreations).toHaveBeenCalledWith(expect.anything(), GAS_TANK_PREFIX);
    expect(mocks.checkCashOutAdmission.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.beginGasTankOperationAttempt.mock.invocationCallOrder[0]!
    );
  });

  it("never looks for Gas-Tank-funded proof accounts in the close family", async () => {
    const response = await handleContributorRelayPost(post(keyed), params, "confidential_account_close");
    expect(response.status).toBe(200);
    expect(mocks.listContributorProofAccountCreations).not.toHaveBeenCalled();
    expect(mocks.checkCashOutAdmission).toHaveBeenCalledWith({}, expect.objectContaining({ creations: [], withdraw: false }));
  });

  it("sends the key as null when the client did not provide one", async () => {
    await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
    expect(mocks.checkCashOutAdmission).toHaveBeenCalledWith({}, expect.objectContaining({ operationKey: null }));
  });

  it.each([
    ["cash_out_operation_key_required", 400, { error: "invalid_sponsorship_request" }],
    ["cash_out_operation_settled", 409, { error: "sponsored_relay_conflict" }],
    ["cash_out_withdraw_in_progress", 409, { error: "sponsored_relay_pending" }]
  ])("refuses a step when admission says %s, before reserving or signing anything", async (code, status, body) => {
    mocks.checkCashOutAdmission.mockResolvedValue({ status: "refused", code });
    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(body);
    expect(mocks.beginGasTankOperationAttempt).not.toHaveBeenCalled();
    expect(mocks.reserveArchiveSponsorSpend).not.toHaveBeenCalled();
    expect(mocks.registerCashOutTransaction).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  it("records the parent and its proof accounts after reserving and before the Gas Tank signs, and binds the signature before broadcast", async () => {
    expireWorkspace();
    mocks.listContributorProofAccountCreations.mockReturnValue(creations);
    const order: string[] = [];
    mocks.reserveArchiveSponsorSpend.mockImplementation(async () => {
      order.push("reserve");
      return { entryId: "reservation-a", workspaceId: "workspace-a", reservedLamports: 2_005_000n };
    });
    mocks.registerCashOutTransaction.mockImplementation(async () => {
      order.push("register");
      return registration;
    });
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      order.push("sign");
      await input.onSigned(SIGNATURE);
      order.push("send");
      return { signature: SIGNATURE, feeLamports: "5000" };
    });
    mocks.bindArchiveSponsorSignature.mockImplementation(async () => { order.push("bind-archive"); });
    mocks.bindCashOutTransactionSignature.mockImplementation(async () => { order.push("bind-cash-out"); });

    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(order).toEqual(["reserve", "register", "sign", "bind-archive", "bind-cash-out", "send"]);
    expect(mocks.registerCashOutTransaction).toHaveBeenCalledWith({}, expect.objectContaining({
      workspaceId: "workspace-a",
      ownerAddress: "contributor-wallet",
      operationKey: KEY,
      gasTankAddress: GAS_TANK_PREFIX,
      creations,
      recentBlockhash: "recent-blockhash"
    }));
    expect(mocks.bindCashOutTransactionSignature).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      registration,
      signature: SIGNATURE,
      recentBlockhash: "recent-blockhash"
    });
  });

  it("binds nothing and registers nothing for a step the cash-out does not track", async () => {
    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(200);
    expect(mocks.bindCashOutTransactionSignature).not.toHaveBeenCalled();
  });

  it.each<[CashOutAdmissionCode, number, { error: string }]>([
    ["cash_out_operation_settled", 409, { error: "sponsored_relay_conflict" }],
    ["cash_out_withdraw_in_progress", 409, { error: "sponsored_relay_pending" }],
    ["cash_out_proof_account_conflict", 409, { error: "sponsored_relay_conflict" }]
  ])("never signs when the parent cannot be registered (%s)", async (code, status, body) => {
    mocks.listContributorProofAccountCreations.mockReturnValue(creations);
    mocks.registerCashOutTransaction.mockRejectedValue(new CashOutAdmissionError(code));
    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(body);
    expect(mocks.withWorkspaceGasTankKey).not.toHaveBeenCalled();
    expect(mocks.submitSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      status: "failed", failureCode: code
    }));
  });

  it("stops before anything is broadcast when the signature cannot be bound to the proof accounts", async () => {
    mocks.listContributorProofAccountCreations.mockReturnValue(creations);
    mocks.registerCashOutTransaction.mockResolvedValue(registration);
    const broadcast = vi.fn();
    mocks.submitSponsoredConfidentialSetupTransaction.mockImplementation(async (input) => {
      await input.onSigned(SIGNATURE);
      broadcast();
      return { signature: SIGNATURE, feeLamports: "5000" };
    });
    mocks.bindCashOutTransactionSignature.mockRejectedValue(new CashOutAdmissionError("cash_out_proof_account_conflict"));
    const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "sponsored_relay_conflict" });
    expect(broadcast).not.toHaveBeenCalled();
    expect(mocks.updateGasTankOperationAttempt).toHaveBeenCalledWith({}, expect.objectContaining({
      status: "failed", failureCode: "cash_out_proof_account_conflict"
    }));
  });

  it("accepts only a well-formed plan key", async () => {
    for (const operationKey of ["short", "has spaces in it 0123456789", "x".repeat(81), 42]) {
      const response = await handleContributorRelayPost(
        post({ transactionBase64: "AQ==", operationKey }), params, "contributor_cash_out"
      );
      expect(response.status).toBe(400);
    }
    expect(mocks.inspectSponsoredConfidentialSetupTransaction).not.toHaveBeenCalled();
  });

  describe("settlement when a step is confirmed", () => {
    it("settles the parent from chain evidence when a finalized step is replayed", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(finalizedReplay);
      const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
      expect(response.status).toBe(200);
      expect(mocks.getGasTankCashOutOperationByKey).toHaveBeenCalledWith({}, {
        workspaceId: "workspace-a", ownerAddress: "contributor-wallet", operationKey: KEY
      });
      expect(mocks.settleCashOutOperation).toHaveBeenCalledWith({}, mocks.readSolanaRpc, {
        workspaceId: "workspace-a", operationId: "parent-op"
      });
    });

    it("settles the parent when a prepared step turns out finalized or failed on chain", async () => {
      const prepared = {
        ...finalizedReplay, id: "operation-prepared", status: "prepared", updatedAt: new Date("2026-10-22T00:00:00.000Z"),
        operationData: { ownerAddress: "contributor-wallet", recentBlockhash: "recent-blockhash", reservedRentLamports: "2000000" }
      };
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(prepared);
      expect((await handleContributorRelayPost(post(keyed), params, "contributor_cash_out")).status).toBe(200);
      expect(mocks.settleCashOutOperation).toHaveBeenCalledTimes(1);

      mocks.settleCashOutOperation.mockClear();
      mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] });
      expect((await handleContributorRelayPost(post(keyed), params, "contributor_cash_out")).status).toBe(409);
      expect(mocks.settleCashOutOperation).toHaveBeenCalledTimes(1);
    });

    it("settles the parent when a finalized failure is replayed", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
        ...finalizedReplay, status: "failed", failureCode: "finalized_chain_failure"
      });
      const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
      expect(response.status).toBe(409);
      expect(mocks.settleCashOutOperation).toHaveBeenCalledTimes(1);
    });

    it("does not settle without a plan key or for the close family", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(finalizedReplay);
      await handleContributorRelayPost(post(tx), params, "contributor_cash_out");
      await handleContributorRelayPost(post(keyed), params, "confidential_account_close");
      expect(mocks.settleCashOutOperation).not.toHaveBeenCalled();
    });

    it("does not settle a step that is still pending", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue({
        ...finalizedReplay, status: "prepared", operationData: {
          ownerAddress: "contributor-wallet", recentBlockhash: "recent-blockhash", reservedRentLamports: "2000000"
        }
      });
      mocks.readSolanaRpc.mockResolvedValue({ value: [{ confirmationStatus: "confirmed", err: null }] });
      const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
      expect(response.status).toBe(202);
      expect(mocks.settleCashOutOperation).not.toHaveBeenCalled();
    });

    it("never lets a settlement failure change the confirmed answer, and logs it without detail in the response", async () => {
      mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(finalizedReplay);
      mocks.settleCashOutOperation.mockRejectedValue(new Error("provider password=hunter2"));
      const response = await handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ signature: SIGNATURE, status: "finalized" });
      expect(text).not.toContain("hunter2");
      expect(mocks.logServerFailure).toHaveBeenCalledWith(
        "sponsored_contributor_relay_cash_out_settlement_failed", expect.any(Error)
      );
    });

    it("answers without waiting for a slow settlement", async () => {
      vi.useFakeTimers();
      try {
        mocks.getWorkspaceGasTankOperationByIdempotencyKey.mockResolvedValue(finalizedReplay);
        mocks.settleCashOutOperation.mockImplementation(() => new Promise(() => undefined));
        const pending = handleContributorRelayPost(post(keyed), params, "contributor_cash_out");
        await vi.advanceTimersByTimeAsync(6_001);
        const response = await pending;
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ signature: SIGNATURE, status: "finalized" });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

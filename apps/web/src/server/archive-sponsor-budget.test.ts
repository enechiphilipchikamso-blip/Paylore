import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  bindArchiveSponsorReservation: vi.fn(),
  freezeArchiveSponsorBudget: vi.fn(),
  getArchiveSponsorBudget: vi.fn(),
  getArchiveSponsorBudgetSummary: vi.fn(),
  getWorkspaceGasTank: vi.fn(),
  listInFlightGasTankOperations: vi.fn(),
  listUnresolvedArchiveSponsorReservations: vi.fn(),
  releaseArchiveSponsorReservation: vi.fn(),
  reserveArchiveSponsorBudget: vi.fn(),
  settleArchiveSponsorReservation: vi.fn(),
  sumRecordedGasTankInboundLamportsSince: vi.fn(),
  updateGasTankOperationAttempt: vi.fn()
}));
const rpc = vi.hoisted(() => ({ readSolanaRpc: vi.fn() }));
const entitlement = vi.hoisted(() => ({ readWorkspaceEntitlement: vi.fn() }));

vi.mock("@paylore/database", () => database);
vi.mock("./solana/rpc", () => rpc);
vi.mock("./workspace-entitlement", () => entitlement);

import {
  address,
  compileTransaction,
  createTransactionMessage,
  getBase58Decoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type KeyPairSigner
} from "@solana/kit";
import {
  ArchiveSponsorBudgetError,
  createBudgetedGasTankSigner,
  ensureArchiveSponsorBudget,
  reserveArchiveSponsorSpend,
  resolveArchiveReservation
} from "./archive-sponsor-budget";

const db = {} as never;
const boundary = new Date("2026-06-01T00:00:00.000Z");
const gasTank = { address: "GasTank1111111111111111111111111111111111111" };

beforeEach(() => {
  vi.resetAllMocks();
  database.getWorkspaceGasTank.mockResolvedValue(gasTank);
  database.listInFlightGasTankOperations.mockResolvedValue([]);
  database.sumRecordedGasTankInboundLamportsSince.mockResolvedValue(0n);
  database.freezeArchiveSponsorBudget.mockImplementation(async (_db, input) => ({
    budget: { id: "budget-1", archiveSponsorBudgetCapLamports: input.capLamports.toString() },
    created: true
  }));
  entitlement.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "archive",
    paidThroughBoundary: boundary,
    subscription: { status: "archived", periodEnd: boundary }
  });
});

function chain(handlers: Record<string, (params: unknown[]) => unknown>) {
  rpc.readSolanaRpc.mockImplementation(async (method: string, params: unknown[]) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected rpc ${method}`);
    return handler(params);
  });
}

describe("resolveArchiveReservation", () => {
  const signature = "sig-1";

  it("settles a finalized transaction with the larger of fee and Gas Tank balance decrease", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
      getTransaction: () => ({
        meta: { fee: 5_000, err: null, preBalances: [10_000_000, 1], postBalances: [7_995_000, 1] },
        transaction: { message: { accountKeys: [gasTank.address, "owner"] } }
      })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "settled", actualLamports: 2_005_000n, signature });
  });

  it("still consumes budget for a finalized failed transaction that paid its fee", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } }] }),
      getTransaction: () => ({
        meta: { fee: 5_000, err: { InstructionError: [0, "Custom"] }, preBalances: [100_000, 1], postBalances: [95_000, 1] },
        transaction: { message: { accountKeys: [gasTank.address, "owner"] } }
      })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toMatchObject({ kind: "settled", actualLamports: 5_000n });
  });

  it("does not count a rent refund as extra budget", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
      getTransaction: () => ({
        meta: { fee: 5_000, err: null, preBalances: [100_000, 1], postBalances: [2_000_000, 1] },
        transaction: { message: { accountKeys: [gasTank.address, "owner"] } }
      })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toMatchObject({ kind: "settled", actualLamports: 5_000n });
  });

  it("keeps an unconfirmed transaction reserved until finality or blockhash expiry", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "confirmed", err: null }] })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "unresolved" });
  });

  it("keeps an absent transaction reserved while its blockhash is still valid", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [null] }),
      isBlockhashValid: () => ({ value: true })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "unresolved" });
  });

  it("releases only after the blockhash expired and finalized history has no such transaction", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [null] }),
      isBlockhashValid: () => ({ value: false }),
      getTransaction: () => null
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "released", reason: "blockhash_expired_transaction_absent" });
  });

  it("settles instead of releasing when a late lookup finds the transaction finalized", async () => {
    chain({
      getSignatureStatuses: () => ({ value: [null] }),
      isBlockhashValid: () => ({ value: false }),
      getTransaction: () => ({
        meta: { fee: 5_000, err: null, preBalances: [10_000, 1], postBalances: [5_000, 1] },
        transaction: { message: { accountKeys: [gasTank.address, "owner"] } }
      })
    });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toMatchObject({ kind: "settled", actualLamports: 5_000n });
  });

  it("never releases an entry whose blockhash is unknown", async () => {
    chain({ getSignatureStatuses: () => ({ value: [null] }) });
    await expect(
      resolveArchiveReservation({ transactionSignature: signature, recentBlockhash: null }, gasTank.address)
    ).resolves.toEqual({ kind: "unresolved" });
    await expect(
      resolveArchiveReservation({ transactionSignature: null, recentBlockhash: null }, gasTank.address)
    ).resolves.toEqual({ kind: "unresolved" });
  });

  it("releases an unsigned reservation only after its blockhash expires", async () => {
    chain({ isBlockhashValid: () => ({ value: true }) });
    await expect(
      resolveArchiveReservation({ transactionSignature: null, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "unresolved" });
    chain({ isBlockhashValid: () => ({ value: false }) });
    await expect(
      resolveArchiveReservation({ transactionSignature: null, recentBlockhash: "hash" }, gasTank.address)
    ).resolves.toEqual({ kind: "released", reason: "never_signed_blockhash_expired" });
  });
});

describe("ensureArchiveSponsorBudget", () => {
  it("does nothing while the workspace is Active", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "active", paidThroughBoundary: boundary });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a")).resolves.toEqual({ status: "not_archive" });
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("cannot freeze a budget for a workspace that never had a paid period", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "archive", paidThroughBoundary: null });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a")).resolves.toEqual({ status: "no_boundary" });
  });

  it("returns an already frozen budget without reading the chain again", async () => {
    const existing = { id: "budget-1", archiveSponsorBudgetCapLamports: "500" };
    database.getArchiveSponsorBudget.mockResolvedValue(existing);
    await expect(ensureArchiveSponsorBudget(db, "workspace-a")).resolves.toEqual({ status: "frozen", budget: existing });
    expect(rpc.readSolanaRpc).not.toHaveBeenCalled();
  });

  it("freezes finalized spendable SOL excluding rent, reserve, post-boundary inbound and unresolved liabilities", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.sumRecordedGasTankInboundLamportsSince.mockResolvedValue(1_000_000n);
    database.listInFlightGasTankOperations.mockResolvedValue([
      {
        id: "op-unknown",
        operationType: "confidential_account_setup",
        status: "prepared",
        transactionSignature: "sig-unknown",
        feeLamports: "20000",
        operationData: { reservedRentLamports: "300000", recentBlockhash: "hash" },
        updatedAt: new Date()
      }
    ]);
    chain({
      getSignatureStatuses: () => ({ value: [null] }),
      isBlockhashValid: () => ({ value: true }),
      getBalance: (params) => {
        expect(params[1]).toEqual({ commitment: "finalized" });
        return { context: { slot: 99 }, value: 20_000_000 };
      },
      getMinimumBalanceForRentExemption: () => 890_880
    });
    const result = await ensureArchiveSponsorBudget(db, "workspace-a");
    expect(result.status).toBe("frozen");
    const call = database.freezeArchiveSponsorBudget.mock.calls[0]![1];
    // 20,000,000 - 890,880 - 10,000 - 1,000,000 - (20,000 + 300,000)
    expect(call.capLamports).toBe(17_779_120n);
    expect(call.paidThroughBoundary).toBe(boundary);
    expect(call.snapshot).toMatchObject({
      finalizedBalanceLamports: "20000000",
      postBoundaryInboundLamports: "1000000",
      unresolvedLiabilityLamports: "320000",
      unresolvedOperationIds: ["op-unknown"]
    });
  });

  it("resolves in-flight operations with finalized evidence instead of treating them as liabilities", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listInFlightGasTankOperations.mockResolvedValue([
      {
        id: "op-finalized",
        operationType: "confidential_account_setup",
        status: "prepared",
        transactionSignature: "sig-final",
        feeLamports: "20000",
        operationData: {},
        updatedAt: new Date("2026-05-31T00:00:00Z")
      }
    ]);
    chain({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] }),
      getTransaction: () => ({
        meta: { fee: 5_000, err: null, preBalances: [9_000_000, 1], postBalances: [8_995_000, 1] },
        transaction: { message: { accountKeys: [gasTank.address, "owner"] } }
      }),
      getBalance: () => ({ value: 8_995_000 }),
      getMinimumBalanceForRentExemption: () => 890_880
    });
    await ensureArchiveSponsorBudget(db, "workspace-a");
    expect(database.updateGasTankOperationAttempt).toHaveBeenCalledWith(db, expect.objectContaining({
      operationId: "op-finalized",
      status: "finalized"
    }));
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(8_094_120n);
  });

  it("never publishes a budget when the chain cannot be read", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    chain({
      getBalance: () => {
        throw new Error("provider down");
      },
      getMinimumBalanceForRentExemption: () => 890_880
    });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a")).rejects.toThrow("provider down");
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("freezes a zero budget when the Gas Tank balance cannot cover the reserves", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    chain({
      getBalance: () => ({ value: 100 }),
      getMinimumBalanceForRentExemption: () => 890_880
    });
    await ensureArchiveSponsorBudget(db, "workspace-a");
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(0n);
  });
});

describe("reserveArchiveSponsorSpend", () => {
  const input = {
    workspaceId: "workspace-a",
    operationType: "confidential_account_setup",
    idempotencyKey: "key",
    feeLamports: 5_000n,
    rentLamports: 0n
  };

  beforeEach(() => {
    database.getArchiveSponsorBudget.mockResolvedValue({ id: "budget-1", archiveSponsorBudgetCapLamports: "100000" });
    database.listUnresolvedArchiveSponsorReservations.mockResolvedValue([]);
  });

  it("fails closed with a neutral code when the budget is exhausted", async () => {
    database.reserveArchiveSponsorBudget.mockResolvedValue({ status: "budget_exhausted", remainingLamports: 10n });
    await expect(reserveArchiveSponsorSpend(db, input)).rejects.toMatchObject({ code: "archive_budget_exhausted" });
  });

  it("fails closed when no budget can be frozen", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "archive", paidThroughBoundary: null });
    await expect(reserveArchiveSponsorSpend(db, input)).rejects.toMatchObject({ code: "archive_budget_unavailable" });
  });

  it("fails closed when the budget freeze throws", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    chain({
      getBalance: () => {
        throw new Error("down");
      },
      getMinimumBalanceForRentExemption: () => 890_880
    });
    await expect(reserveArchiveSponsorSpend(db, input)).rejects.toMatchObject({ code: "archive_budget_unavailable" });
  });

  it("reuses an existing reserved entry for the same idempotency key", async () => {
    database.reserveArchiveSponsorBudget.mockResolvedValue({
      status: "existing",
      entry: { id: "entry-1", status: "reserved", reservedLamports: "5000" },
      remainingLamports: 1n
    });
    await expect(reserveArchiveSponsorSpend(db, input)).resolves.toEqual({
      entryId: "entry-1",
      workspaceId: "workspace-a",
      reservedLamports: 5_000n
    });
  });

  it("never revives a released or settled reservation", async () => {
    for (const status of ["released", "settled"]) {
      database.reserveArchiveSponsorBudget.mockResolvedValue({
        status: "existing",
        entry: { id: "entry-1", status, reservedLamports: "5000" },
        remainingLamports: 1n
      });
      await expect(reserveArchiveSponsorSpend(db, input)).rejects.toMatchObject({
        code: "archive_reservation_unavailable"
      });
    }
  });

  it("reserves fee plus rent in one amount", async () => {
    database.reserveArchiveSponsorBudget.mockResolvedValue({
      status: "reserved",
      entry: { id: "entry-2", status: "reserved", reservedLamports: "2505000" },
      remainingLamports: 1n
    });
    await reserveArchiveSponsorSpend(db, { ...input, rentLamports: 2_500_000n, recentBlockhash: "hash" });
    expect(database.reserveArchiveSponsorBudget).toHaveBeenCalledWith(db, expect.objectContaining({
      reserveLamports: 2_505_000n,
      recentBlockhash: "hash",
      idempotencyKey: "key"
    }));
  });

  it("rejects a zero-cost reservation instead of sponsoring for free", async () => {
    await expect(
      reserveArchiveSponsorSpend(db, { ...input, feeLamports: 0n })
    ).rejects.toMatchObject({ code: "sponsored_fee_unavailable" });
  });
});

describe("createBudgetedGasTankSigner", () => {
  const sponsor = "ComputeBudget111111111111111111111111111111";
  const signature = new Uint8Array(64).fill(7);

  function baseSigner() {
    return {
      address: sponsor,
      keyPair: {} as CryptoKeyPair,
      signMessages: vi.fn(),
      signTransactions: vi.fn(async () => [{ [sponsor]: signature }])
    };
  }

  function compiled() {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (value) => setTransactionMessageFeePayer(address(sponsor), value),
      (value) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 10n },
          value
        )
    );
    return compileTransaction(message);
  }

  it("passes through untouched while the workspace is Active", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "active", paidThroughBoundary: boundary });
    const base = baseSigner();
    const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
      db, workspaceId: "workspace-a", operation: "payroll_claim_settlement", operationKey: "settle:1"
    });
    await signer.signTransactions([compiled()]);
    expect(base.signTransactions).toHaveBeenCalledTimes(1);
    expect(database.reserveArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(signer.address).toBe(sponsor);
  });

  it("refuses paid-only operations in Archive before signing", async () => {
    const base = baseSigner();
    const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
      db, workspaceId: "workspace-a", operation: "payroll_escrow_funding", operationKey: "escrow:1"
    });
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({
      code: "archive_operation_not_sponsorable"
    });
    expect(base.signTransactions).not.toHaveBeenCalled();
  });

  it("never signs when the Archive budget is exhausted", async () => {
    const base = baseSigner();
    const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
      db, workspaceId: "workspace-a", operation: "payroll_recovery", operationKey: "recovery:1"
    });
    database.getArchiveSponsorBudget.mockResolvedValue({ id: "budget-1", archiveSponsorBudgetCapLamports: "1" });
    database.listUnresolvedArchiveSponsorReservations.mockResolvedValue([]);
    database.reserveArchiveSponsorBudget.mockResolvedValue({ status: "budget_exhausted", remainingLamports: 0n });
    chain({ getFeeForMessage: () => ({ value: 5_000 }) });
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({
      code: "archive_budget_exhausted"
    });
    expect(base.signTransactions).not.toHaveBeenCalled();
    expect(database.bindArchiveSponsorReservation).not.toHaveBeenCalled();
  });

  it("reserves max fee before signing and binds the base58 signature before returning it", async () => {
    const base = baseSigner();
    const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
      db, workspaceId: "workspace-a", operation: "payroll_claim_settlement", operationKey: "settle:1"
    });
    database.getArchiveSponsorBudget.mockResolvedValue({ id: "budget-1", archiveSponsorBudgetCapLamports: "100000" });
    database.listUnresolvedArchiveSponsorReservations.mockResolvedValue([]);
    database.reserveArchiveSponsorBudget.mockResolvedValue({
      status: "reserved",
      entry: { id: "entry-1", status: "reserved", reservedLamports: "5000" },
      remainingLamports: 95_000n
    });
    database.bindArchiveSponsorReservation.mockResolvedValue(true);
    chain({ getFeeForMessage: () => ({ value: 5_000 }) });
    const result = await signer.signTransactions([compiled()]);
    expect(result).toHaveLength(1);
    const order = [
      database.reserveArchiveSponsorBudget.mock.invocationCallOrder[0]!,
      base.signTransactions.mock.invocationCallOrder[0]!,
      database.bindArchiveSponsorReservation.mock.invocationCallOrder[0]!
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(database.reserveArchiveSponsorBudget).toHaveBeenCalledWith(db, expect.objectContaining({
      reserveLamports: 5_000n,
      operationType: "payroll_claim_settlement",
      recentBlockhash: "11111111111111111111111111111111"
    }));
    expect(database.bindArchiveSponsorReservation).toHaveBeenCalledWith(db, expect.objectContaining({
      entryId: "entry-1",
      transactionSignature: getBase58Decoder().decode(signature)
    }));
  });

  it("does not return a signature when binding it fails", async () => {
    const base = baseSigner();
    const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
      db, workspaceId: "workspace-a", operation: "payroll_claim_settlement", operationKey: "settle:1"
    });
    database.getArchiveSponsorBudget.mockResolvedValue({ id: "budget-1", archiveSponsorBudgetCapLamports: "100000" });
    database.listUnresolvedArchiveSponsorReservations.mockResolvedValue([]);
    database.reserveArchiveSponsorBudget.mockResolvedValue({
      status: "reserved",
      entry: { id: "entry-1", status: "reserved", reservedLamports: "5000" },
      remainingLamports: 95_000n
    });
    database.bindArchiveSponsorReservation.mockResolvedValue(false);
    chain({ getFeeForMessage: () => ({ value: 5_000 }) });
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({
      code: "archive_reservation_unavailable"
    });
  });
});

describe("ArchiveSponsorBudgetError", () => {
  it("carries a stable code", () => {
    expect(new ArchiveSponsorBudgetError("archive_budget_exhausted").code).toBe("archive_budget_exhausted");
  });
});

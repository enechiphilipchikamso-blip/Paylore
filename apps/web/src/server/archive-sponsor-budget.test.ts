import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  bindArchiveSponsorReservation: vi.fn(),
  creditArchiveSponsorBudgetForProofAccount: vi.fn(),
  freezeArchiveSponsorBudget: vi.fn(),
  getArchiveSponsorBudget: vi.fn(),
  getArchiveSponsorBudgetSummary: vi.fn(),
  getWorkspaceGasTank: vi.fn(),
  listArchiveBudgetEntrySignatures: vi.fn(),
  listGasTankBalanceCheckpointsBetween: vi.fn(),
  listGasTankProofAccountsAwaitingVerification: vi.fn(),
  listInFlightGasTankOperations: vi.fn(),
  listProofAccountCandidatesLockedAtCutoff: vi.fn(),
  listProofAccountsAwaitingBudgetCredit: vi.fn(),
  listUnresolvedArchiveSponsorReservations: vi.fn(),
  recordGasTankBalanceCheckpoints: vi.fn(),
  releaseArchiveSponsorReservation: vi.fn(),
  reserveArchiveSponsorBudget: vi.fn(),
  settleArchiveSponsorReservation: vi.fn(),
  supersedeLegacyArchiveSponsorBudget: vi.fn(),
  updateGasTankOperationAttempt: vi.fn()
}));
const rpc = vi.hoisted(() => ({ readSolanaRpc: vi.fn() }));
const entitlement = vi.hoisted(() => ({ readWorkspaceEntitlement: vi.fn() }));
const proofRent = vi.hoisted(() => ({ reconcileProofAccount: vi.fn() }));

vi.mock("@paylore/database", () => database);
vi.mock("./solana/rpc-configured", () => rpc);
vi.mock("./workspace-entitlement-core", () => entitlement);
vi.mock("./gas-tank-proof-rent-core", () => proofRent);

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
  applyPendingProofRentCredits,
  ArchiveSponsorBudgetError,
  createBudgetedGasTankSigner,
  creditProofRentForWorkspace,
  ensureArchiveSponsorBudget,
  reserveArchiveSponsorSpend,
  resolveArchiveReservation
} from "./archive-sponsor-budget-core";

const db = {} as never;
const boundary = new Date("2026-06-01T00:00:00.000Z");
const gasTank = { address: "GasTank1111111111111111111111111111111111111" };

const frozenBudget = {
  id: "budget-1",
  archiveSponsorBudgetCapLamports: "100000",
  reconstructionVersion: 2,
  paidThroughBoundary: boundary
};
const settled = new Date(boundary.getTime() + 301_000);
const boundarySeconds = Math.floor(boundary.getTime() / 1000);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(boundary.getTime() + 9 * 86_400_000));
  database.getWorkspaceGasTank.mockResolvedValue(gasTank);
  database.listInFlightGasTankOperations.mockResolvedValue([]);
  database.listArchiveBudgetEntrySignatures.mockResolvedValue([]);
  database.listGasTankBalanceCheckpointsBetween.mockResolvedValue([]);
  database.listProofAccountCandidatesLockedAtCutoff.mockResolvedValue([]);
  database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue([]);
  database.listGasTankProofAccountsAwaitingVerification.mockResolvedValue([]);
  proofRent.reconcileProofAccount.mockResolvedValue({ address: "unused", inspection: { status: "open" }, changed: false });
  database.recordGasTankBalanceCheckpoints.mockResolvedValue(undefined);
  database.freezeArchiveSponsorBudget.mockImplementation(async (_db, input) => ({
    budget: {
      id: "budget-1",
      archiveSponsorBudgetCapLamports: input.capLamports.toString(),
      paidThroughBoundary: input.paidThroughBoundary,
      reconstructionVersion: 2
    },
    created: true
  }));
  entitlement.readWorkspaceEntitlement.mockResolvedValue({
    entitlement: "archive",
    paidThroughBoundary: boundary,
    subscription: { status: "archived", periodEnd: boundary }
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function chain(handlers: Record<string, (params: unknown[]) => unknown>) {
  rpc.readSolanaRpc.mockImplementation(async (method: string, params: unknown[]) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected rpc ${method}`);
    return handler(params);
  });
}

type LedgerTransaction = {
  signature: string;
  slot: number;
  blockTime: number;
  pre: number;
  post: number;
  fee?: number;
  /** The Gas Tank signed and paid (default). False: somebody else paid, e.g. an inbound transfer. */
  payer?: boolean;
  err?: unknown;
};

/** A finalized history of the Gas Tank, served through the same RPC methods the real reader uses. */
function ledger(
  transactions: LedgerTransaction[],
  extra: Record<string, (params: unknown[]) => unknown> = {}
) {
  const newestFirst = [...transactions].sort((a, b) => b.slot - a.slot);
  chain({
    getSignaturesForAddress: (params) => {
      const options = params[1] as { before?: string; limit: number };
      const start = options.before
        ? newestFirst.findIndex((item) => item.signature === options.before) + 1
        : 0;
      return newestFirst.slice(start, start + options.limit).map((item) => ({
        signature: item.signature,
        slot: item.slot,
        blockTime: item.blockTime,
        err: item.err ?? null
      }));
    },
    getTransaction: (params) => {
      const item = transactions.find((candidate) => candidate.signature === params[0]);
      if (!item) return null;
      const payer = item.payer !== false;
      return {
        slot: item.slot,
        blockTime: item.blockTime,
        meta: {
          fee: item.fee ?? 5_000,
          err: item.err ?? null,
          preBalances: payer ? [item.pre, 1_000_000] : [10_000_000, item.pre],
          postBalances: payer ? [item.post, 1_000_000] : [10_000_000, item.post]
        },
        transaction: { message: { accountKeys: payer ? [gasTank.address, "other"] : ["other", gasTank.address] } }
      };
    },
    getMinimumBalanceForRentExemption: () => 890_880,
    ...extra
  });
}

/** The Gas Tank was funded with 20,000,000 lamports a day before the paid period ended. */
const funded: LedgerTransaction = {
  signature: "sig-funding",
  slot: 100,
  blockTime: boundarySeconds - 86_400,
  pre: 0,
  post: 20_000_000,
  payer: false
};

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

  it("returns an already published budget without reading the chain again", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).resolves.toEqual({
      status: "frozen",
      budget: frozenBudget
    });
    expect(rpc.readSolanaRpc).not.toHaveBeenCalled();
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.listGasTankProofAccountsAwaitingVerification).not.toHaveBeenCalled();
    expect(proofRent.reconcileProofAccount).not.toHaveBeenCalled();
  });

  it("applies verified proof-rent refunds to an existing budget at the boundary margin", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["proof-1", "proof-2"]);
    database.creditArchiveSponsorBudgetForProofAccount
      .mockResolvedValueOnce({ status: "credited", creditLamports: 2_000_000n })
      .mockResolvedValueOnce({ status: "duplicate" });
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.listProofAccountsAwaitingBudgetCredit).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      budgetId: "budget-1"
    });
    expect(database.creditArchiveSponsorBudgetForProofAccount).toHaveBeenCalledTimes(2);
    expect(database.creditArchiveSponsorBudgetForProofAccount).toHaveBeenCalledWith(db, expect.objectContaining({
      budgetId: "budget-1",
      proofAccountId: "proof-1"
    }));
  });

  it("waits until transactions signed before the boundary have landed, without reading the chain", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    for (const offset of [0, 1, 299_999]) {
      await expect(
        ensureArchiveSponsorBudget(db, "workspace-a", new Date(boundary.getTime() + offset))
      ).rejects.toMatchObject({ code: "archive_budget_unavailable" });
    }
    expect(rpc.readSolanaRpc).not.toHaveBeenCalled();
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("freezes the balance as of the cutoff minus the rent-exempt minimum and the operational reserve", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([funded], {
      getBalance: () => {
        throw new Error("the current balance must never decide the cap");
      }
    });
    const result = await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(result.status).toBe("frozen");
    const call = database.freezeArchiveSponsorBudget.mock.calls[0]![1];
    expect(call.capLamports).toBe(20_000_000n - 890_880n - 10_000n);
    expect(call.paidThroughBoundary).toBe(boundary);
    expect(call.lockedRentAtCutoffLamports).toBe(0n);
    expect(call.snapshot).toMatchObject({
      source: "finalized_chain_history_as_of_cutoff",
      reconstructionVersion: 2,
      unresolvedLiabilityLamports: "0",
      spendableAtCutoffLamports: "19099120"
    });
  });

  it("excludes SOL credited to the public Gas Tank address after the cutoff, however late the first use is", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    const muchLater = new Date(boundary.getTime() + 40 * 86_400_000);
    ledger(
      [
        funded,
        // Unrelated SOL sent days after the paid period ended, and again just before first use.
        { signature: "sig-donation-1", slot: 900, blockTime: boundarySeconds + 10 * 86_400, pre: 20_000_000, post: 5_020_000_000, payer: false },
        { signature: "sig-donation-2", slot: 1_000, blockTime: boundarySeconds + 39 * 86_400, pre: 5_020_000_000, post: 9_020_000_000, payer: false }
      ],
      {
        getBalance: () => {
          throw new Error("the current balance must never decide the cap");
        }
      }
    );
    await ensureArchiveSponsorBudget(db, "workspace-a", muchLater);
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(19_099_120n);
  });

  it("does not count dust or an inbound transfer that lands inside the cutoff window", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([
      funded,
      { signature: "sig-dust", slot: 200, blockTime: boundarySeconds + 10, pre: 20_000_000, post: 20_000_001, payer: false },
      { signature: "sig-gift", slot: 201, blockTime: boundarySeconds + 20, pre: 20_000_001, post: 120_000_001, payer: false }
    ]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(19_099_120n);
  });

  it("subtracts a Gas Tank spend that may have landed after the cutoff and counts a failed transaction's fee", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([
      funded,
      { signature: "sig-spend", slot: 200, blockTime: boundarySeconds + 100, pre: 20_000_000, post: 19_000_000, fee: 5_000 },
      { signature: "sig-failed", slot: 201, blockTime: boundarySeconds + 150, pre: 19_000_000, post: 18_995_000, fee: 5_000, err: { InstructionError: [0, "Custom"] } }
    ]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    // The proven balance is the lowest value any placement of the cutoff could have left behind.
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(18_995_000n - 890_880n - 10_000n);
  });

  it("freezes zero when the proven balance cannot cover the reserves", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([{ ...funded, post: 100 }]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(0n);
  });

  it("subtracts the maximum cost of Active-era operations that are still unresolved", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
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
    ledger([funded], {
      getSignatureStatuses: () => ({ value: [null] }),
      isBlockhashValid: () => ({ value: true })
    });
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    const call = database.freezeArchiveSponsorBudget.mock.calls[0]![1];
    expect(call.capLamports).toBe(20_000_000n - 890_880n - 10_000n - 320_000n);
    expect(call.snapshot).toMatchObject({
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
    ledger(
      [
        funded,
        { signature: "sig-final", slot: 150, blockTime: boundarySeconds - 3_600, pre: 20_000_000, post: 19_995_000 }
      ],
      { getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] }) }
    );
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.updateGasTankOperationAttempt).toHaveBeenCalledWith(db, expect.objectContaining({
      operationId: "op-finalized",
      status: "finalized"
    }));
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(19_995_000n - 890_880n - 10_000n);
  });

  it("never publishes a budget when the history cannot be proven", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    // A transaction between the anchor and the window is missing from the listing: the chain does not link up.
    ledger([
      funded,
      { signature: "sig-gap", slot: 200, blockTime: boundarySeconds + 5, pre: 19_000_000, post: 18_000_000 }
    ]);
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.supersedeLegacyArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("never publishes a budget when a provider is down or history has been pruned", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    chain({
      getSignaturesForAddress: () => {
        throw new Error("provider down");
      }
    });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    ledger([funded], { getTransaction: () => null });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("never overestimates when the Gas Tank has no listed history but still holds SOL", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([], { getBalance: () => ({ value: 5_000_000 }) });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("freezes zero for a Gas Tank that is provably empty", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    ledger([], { getBalance: () => ({ value: 0 }) });
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.freezeArchiveSponsorBudget.mock.calls[0]![1].capLamports).toBe(0n);
  });

  it("corrects a budget frozen from the then-current balance by an earlier release, downwards only", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue({
      id: "budget-legacy",
      archiveSponsorBudgetCapLamports: "50000000",
      reconstructionVersion: 1,
      paidThroughBoundary: boundary
    });
    database.supersedeLegacyArchiveSponsorBudget.mockResolvedValue({
      id: "budget-legacy",
      archiveSponsorBudgetCapLamports: "19099120",
      reconstructionVersion: 2,
      paidThroughBoundary: boundary
    });
    ledger([funded]);
    const result = await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(result.status).toBe("frozen");
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.supersedeLegacyArchiveSponsorBudget).toHaveBeenCalledWith(db, expect.objectContaining({
      workspaceId: "workspace-a",
      budgetId: "budget-legacy",
      capLamports: 19_099_120n
    }));
  });

  it("counts temporary proof rent as recoverable capital only while the account still holds it on chain", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    const proof = (address: string, overrides: Record<string, unknown> = {}) => ({
      address,
      state: "open",
      payerAddress: gasTank.address,
      refundDestination: gasTank.address,
      ownerProgram: "ZkE1Gama1Proof11111111111111111111111111111",
      fundedLamports: "2000000",
      returnedLamports: null,
      ...overrides
    });
    database.listProofAccountCandidatesLockedAtCutoff.mockResolvedValue([
      proof("proof-open"),
      proof("proof-gone"),
      proof("proof-foreign-payer", { payerAddress: "Someone1111111111111111111111111111111111111" }),
      proof("proof-wrong-destination", { refundDestination: "Someone1111111111111111111111111111111111111" }),
      proof("proof-wrong-owner"),
      proof("proof-closed-after-cutoff", { state: "closed", returnedLamports: "1990000" })
    ]);
    ledger([funded], {
      getMultipleAccounts: (params) => {
        expect(params[1]).toMatchObject({ commitment: "finalized" });
        const addresses = params[0] as string[];
        return {
          value: addresses.map((accountAddress) => {
            if (accountAddress === "proof-gone") return null;
            if (accountAddress === "proof-wrong-owner") {
              return { lamports: 2_000_000, owner: "Another11111111111111111111111111111111111111" };
            }
            return { lamports: 2_000_000, owner: "ZkE1Gama1Proof11111111111111111111111111111" };
          })
        };
      }
    });
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    const call = database.freezeArchiveSponsorBudget.mock.calls[0]![1];
    // open (2,000,000) + closed after the cutoff with the verified refund (1,990,000); nothing else.
    expect(call.lockedRentAtCutoffLamports).toBe(3_990_000n);
    expect(call.capLamports).toBe(19_099_120n + 3_990_000n);
    expect(call.snapshot).toMatchObject({
      lockedProofRentLamports: "3990000",
      lockedProofAccounts: ["proof-closed-after-cutoff", "proof-open"]
    });
  });

  it("does not publish a budget when the locked-rent accounts cannot be read", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listProofAccountCandidatesLockedAtCutoff.mockResolvedValue([
      {
        address: "proof-open",
        state: "open",
        payerAddress: gasTank.address,
        refundDestination: gasTank.address,
        ownerProgram: "ZkE1Gama1Proof11111111111111111111111111111",
        fundedLamports: "2000000",
        returnedLamports: null
      }
    ]);
    ledger([funded], {
      getMultipleAccounts: () => {
        throw new Error("provider down");
      }
    });
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("applies verified proof-rent refunds right after the first freeze", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["proof-1"]);
    database.creditArchiveSponsorBudgetForProofAccount.mockResolvedValue({ status: "credited", creditLamports: 1n });
    ledger([funded]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.creditArchiveSponsorBudgetForProofAccount).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      budgetId: "budget-1",
      proofAccountId: "proof-1"
    });
  });

  it("settles every unverified temporary proof account from finalized evidence before it freezes the cap", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    const accounts = [
      { address: "proof-a", workspaceId: "workspace-a", state: "creating" },
      { address: "proof-b", workspaceId: "workspace-a", state: "open" }
    ];
    database.listGasTankProofAccountsAwaitingVerification.mockResolvedValue(accounts);
    ledger([funded]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(database.listGasTankProofAccountsAwaitingVerification).toHaveBeenCalledWith(db, "workspace-a", 100);
    expect(proofRent.reconcileProofAccount.mock.calls.map((call) => call[2])).toEqual(accounts);
    for (const call of proofRent.reconcileProofAccount.mock.calls) {
      expect(call[0]).toBe(db);
      expect(call[1]).toBe(rpc.readSolanaRpc);
      // The same trusted reading of the clock that decided the boundary is used for the evidence.
      expect(call[3]).toBe(settled);
    }
    // Reconciliation is finished before the locked-rent candidates are read and before anything is frozen.
    const lastReconcile = Math.max(...proofRent.reconcileProofAccount.mock.invocationCallOrder);
    expect(database.listProofAccountCandidatesLockedAtCutoff.mock.invocationCallOrder[0]).toBeGreaterThan(
      lastReconcile
    );
    expect(database.freezeArchiveSponsorBudget.mock.invocationCallOrder[0]).toBeGreaterThan(lastReconcile);
  });

  it("does not freeze a cap while a temporary proof account cannot be reconciled", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listGasTankProofAccountsAwaitingVerification.mockResolvedValue([
      { address: "proof-a", workspaceId: "workspace-a", state: "creating" }
    ]);
    proofRent.reconcileProofAccount.mockRejectedValue(new Error("provider down"));
    ledger([funded]);
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).rejects.toThrow("provider down");
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.supersedeLegacyArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("reports the same failure to sponsor callers as a neutral, retryable unavailability", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listGasTankProofAccountsAwaitingVerification.mockResolvedValue([
      { address: "proof-a", workspaceId: "workspace-a", state: "creating" }
    ]);
    proofRent.reconcileProofAccount.mockRejectedValue(new Error("provider down"));
    ledger([funded]);
    vi.setSystemTime(settled);
    await expect(
      reserveArchiveSponsorSpend(db, {
        workspaceId: "workspace-a",
        operationType: "confidential_account_setup",
        idempotencyKey: "key",
        feeLamports: 5_000n,
        rentLamports: 0n
      })
    ).rejects.toMatchObject({ code: "archive_budget_unavailable" });
    expect(database.reserveArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("settles proof accounts before correcting a legacy budget downwards", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue({ ...frozenBudget, reconstructionVersion: 1 });
    database.listGasTankProofAccountsAwaitingVerification.mockResolvedValue([
      { address: "proof-a", workspaceId: "workspace-a", state: "unknown" }
    ]);
    database.supersedeLegacyArchiveSponsorBudget.mockResolvedValue({ ...frozenBudget, frozenAt: new Date() });
    ledger([funded]);
    await ensureArchiveSponsorBudget(db, "workspace-a", settled);
    expect(proofRent.reconcileProofAccount).toHaveBeenCalledTimes(1);
    expect(database.supersedeLegacyArchiveSponsorBudget.mock.invocationCallOrder[0]).toBeGreaterThan(
      proofRent.reconcileProofAccount.mock.invocationCallOrder[0]!
    );
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("never lets a failing credit step block the budget", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listProofAccountsAwaitingBudgetCredit.mockRejectedValue(new Error("db busy"));
    ledger([funded]);
    await expect(ensureArchiveSponsorBudget(db, "workspace-a", settled)).resolves.toMatchObject({ status: "frozen" });
  });
});

describe("applyPendingProofRentCredits", () => {
  it("credits each awaiting proof account once and counts only new credits", async () => {
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["a", "b", "c"]);
    database.creditArchiveSponsorBudgetForProofAccount
      .mockResolvedValueOnce({ status: "credited", creditLamports: 5n })
      .mockResolvedValueOnce({ status: "duplicate" })
      .mockResolvedValueOnce({ status: "not_eligible" });
    await expect(
      applyPendingProofRentCredits(db, { workspaceId: "workspace-a", budget: frozenBudget })
    ).resolves.toBe(1);
  });
});

describe("creditProofRentForWorkspace", () => {
  it("does nothing while the workspace is Active, without reading any budget", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "active", paidThroughBoundary: boundary });
    await expect(creditProofRentForWorkspace(db, "workspace-a")).resolves.toBe(0);
    expect(database.getArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.creditArchiveSponsorBudgetForProofAccount).not.toHaveBeenCalled();
  });

  it("does nothing for a workspace that never had a paid period", async () => {
    entitlement.readWorkspaceEntitlement.mockResolvedValue({ entitlement: "archive", paidThroughBoundary: null });
    await expect(creditProofRentForWorkspace(db, "workspace-a")).resolves.toBe(0);
    expect(database.getArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("never creates a budget for a workspace that has none yet", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(null);
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["proof-1"]);
    await expect(creditProofRentForWorkspace(db, "workspace-a")).resolves.toBe(0);
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.creditArchiveSponsorBudgetForProofAccount).not.toHaveBeenCalled();
    expect(rpc.readSolanaRpc).not.toHaveBeenCalled();
  });

  it("never credits a legacy budget that is still waiting to be corrected downwards", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue({ ...frozenBudget, reconstructionVersion: 1 });
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["proof-1"]);
    await expect(creditProofRentForWorkspace(db, "workspace-a")).resolves.toBe(0);
    expect(database.listProofAccountsAwaitingBudgetCredit).not.toHaveBeenCalled();
    expect(database.creditArchiveSponsorBudgetForProofAccount).not.toHaveBeenCalled();
  });

  it("credits a published cutoff budget and counts only the refunds that were new", async () => {
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
    database.listProofAccountsAwaitingBudgetCredit.mockResolvedValue(["proof-1", "proof-2"]);
    database.creditArchiveSponsorBudgetForProofAccount
      .mockResolvedValueOnce({ status: "credited", creditLamports: 2_000_000n })
      .mockResolvedValueOnce({ status: "duplicate" });
    await expect(creditProofRentForWorkspace(db, "workspace-a")).resolves.toBe(1);
    expect(database.getArchiveSponsorBudget).toHaveBeenCalledWith(db, "workspace-a", boundary);
    // A credit only releases rent the cap gave up: it neither re-freezes the cap nor reads the chain.
    expect(database.freezeArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.supersedeLegacyArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(rpc.readSolanaRpc).not.toHaveBeenCalled();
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
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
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
      getSignaturesForAddress: () => {
        throw new Error("down");
      }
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
    database.getArchiveSponsorBudget.mockResolvedValue({ ...frozenBudget, archiveSponsorBudgetCapLamports: "1" });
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
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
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
    database.getArchiveSponsorBudget.mockResolvedValue(frozenBudget);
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

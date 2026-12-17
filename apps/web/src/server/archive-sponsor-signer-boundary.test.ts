import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Gas Tank signer decides Active or Read-Only Archive per transaction, from the verified
 * paid-through time and a server clock, using the real entitlement policy (nothing about the
 * entitlement is mocked here). The stored subscription row is deliberately left `active` at every
 * instant: no scheduled job and no visit ever materialized the expiry.
 */
const database = vi.hoisted(() => ({
  bindArchiveSponsorReservation: vi.fn(),
  getArchiveSponsorBudget: vi.fn(),
  getWorkspaceSubscription: vi.fn(),
  listUnresolvedArchiveSponsorReservations: vi.fn(),
  reserveArchiveSponsorBudget: vi.fn()
}));
const rpc = vi.hoisted(() => ({ readSolanaRpc: vi.fn() }));

vi.mock("@paylore/database", () => database);
vi.mock("./solana/rpc-configured", () => rpc);

import {
  address,
  compileTransaction,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type KeyPairSigner
} from "@solana/kit";
import { createBudgetedGasTankSigner } from "./archive-sponsor-budget-core";
import { ARCHIVE_SETTLEMENT_SECONDS } from "./archive-cutoff-balance";
import { PAID_ONLY_OPERATIONS } from "./workspace-operation-policy";

const db = {} as never;
const paidThrough = new Date("2026-11-30T09:15:30.250Z");
const sponsor = "ComputeBudget111111111111111111111111111111";
const signature = new Uint8Array(64).fill(9);

const publishedBudget = {
  id: "budget-1",
  archiveSponsorBudgetCapLamports: "100000",
  reconstructionVersion: 2,
  paidThroughBoundary: paidThrough
};

function baseSigner() {
  return {
    address: sponsor,
    keyPair: {} as CryptoKeyPair,
    signMessages: vi.fn(),
    signTransactions: vi.fn(async () => [{ [sponsor]: signature }])
  };
}

function compiled() {
  return compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (value) => setTransactionMessageFeePayer(address(sponsor), value),
      (value) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 10n },
          value
        )
    )
  );
}

function signerFor(operation: Parameters<typeof createBudgetedGasTankSigner>[1]["operation"]) {
  const base = baseSigner();
  const signer = createBudgetedGasTankSigner(base as unknown as KeyPairSigner, {
    db,
    workspaceId: "workspace-a",
    operation,
    operationKey: `${operation}:1`
  });
  return { base, signer };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  // The persisted status is never updated: it says `active` at every instant of every test.
  database.getWorkspaceSubscription.mockResolvedValue({
    workspaceId: "workspace-a",
    status: "active",
    periodEnd: paidThrough
  });
  database.getArchiveSponsorBudget.mockResolvedValue(null);
  database.listUnresolvedArchiveSponsorReservations.mockResolvedValue([]);
  rpc.readSolanaRpc.mockImplementation(async (method: string) => {
    if (method === "getFeeForMessage") return { value: 5_000 };
    throw new Error(`unexpected rpc ${method}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Gas Tank signer at the paid-through time", () => {
  it("signs a sponsored transaction untouched until the last millisecond of the paid period", async () => {
    vi.setSystemTime(new Date(paidThrough.getTime() - 1));
    const { base, signer } = signerFor("payroll_claim_settlement");
    await signer.signTransactions([compiled()]);
    expect(base.signTransactions).toHaveBeenCalledTimes(1);
    expect(database.getArchiveSponsorBudget).not.toHaveBeenCalled();
    expect(database.reserveArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it.each([
    { label: "exactly at", offset: 0 },
    { label: "1 ms after", offset: 1 }
  ])("does not sign for Archive $label the paid-through time before the Archive budget can exist", async ({ offset }) => {
    vi.setSystemTime(new Date(paidThrough.getTime() + offset));
    const { base, signer } = signerFor("payroll_claim_settlement");
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({
      code: "archive_budget_unavailable"
    });
    expect(base.signTransactions).not.toHaveBeenCalled();
    expect(database.reserveArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("flips between two transactions of one signer without being recreated", async () => {
    // One signer, built while Active, signs a second transaction after the instant has passed.
    vi.setSystemTime(new Date(paidThrough.getTime() - 1));
    const { base, signer } = signerFor("payroll_claim_settlement");
    await signer.signTransactions([compiled()]);
    expect(base.signTransactions).toHaveBeenCalledTimes(1);
    vi.setSystemTime(paidThrough);
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({ code: "archive_budget_unavailable" });
    expect(base.signTransactions).toHaveBeenCalledTimes(1);
  });

  it.each(PAID_ONLY_OPERATIONS)("refuses the paid-only operation %s from the boundary on, and allows it before", async (operation) => {
    vi.setSystemTime(new Date(paidThrough.getTime() - 1));
    const active = signerFor(operation);
    await active.signer.signTransactions([compiled()]);
    expect(active.base.signTransactions).toHaveBeenCalledTimes(1);

    vi.setSystemTime(paidThrough);
    const archive = signerFor(operation);
    await expect(archive.signer.signTransactions([compiled()])).rejects.toMatchObject({
      code: "archive_operation_not_sponsorable"
    });
    expect(archive.base.signTransactions).not.toHaveBeenCalled();
    expect(database.reserveArchiveSponsorBudget).not.toHaveBeenCalled();
  });

  it("reserves the maximum cost against the frozen budget before it signs once the budget is published", async () => {
    const settled = new Date(paidThrough.getTime() + (ARCHIVE_SETTLEMENT_SECONDS + 1) * 1_000);
    vi.setSystemTime(settled);
    database.getArchiveSponsorBudget.mockResolvedValue(publishedBudget);
    database.reserveArchiveSponsorBudget.mockResolvedValue({
      status: "reserved",
      entry: { id: "entry-1", status: "reserved", reservedLamports: "5000" },
      remainingLamports: 95_000n
    });
    database.bindArchiveSponsorReservation.mockResolvedValue(true);
    const { base, signer } = signerFor("payroll_claim_settlement");
    await signer.signTransactions([compiled()]);
    expect(database.reserveArchiveSponsorBudget).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ budgetId: "budget-1", reserveLamports: 5_000n })
    );
    expect(database.reserveArchiveSponsorBudget.mock.invocationCallOrder[0]).toBeLessThan(
      base.signTransactions.mock.invocationCallOrder[0]!
    );
  });

  it("never lets the balance after the paid period raise what the signer may spend", async () => {
    // Nothing in the signer path reads the live Gas Tank balance: only the published, frozen cap.
    const settled = new Date(paidThrough.getTime() + (ARCHIVE_SETTLEMENT_SECONDS + 1) * 1_000);
    vi.setSystemTime(settled);
    database.getArchiveSponsorBudget.mockResolvedValue(publishedBudget);
    database.reserveArchiveSponsorBudget.mockResolvedValue({ status: "budget_exhausted", remainingLamports: 0n });
    const { base, signer } = signerFor("payroll_recovery");
    await expect(signer.signTransactions([compiled()])).rejects.toMatchObject({ code: "archive_budget_exhausted" });
    expect(base.signTransactions).not.toHaveBeenCalled();
    const methods = rpc.readSolanaRpc.mock.calls.map((call) => call[0]);
    expect(methods).not.toContain("getBalance");
  });
});

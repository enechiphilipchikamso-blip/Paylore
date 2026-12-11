import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  bindArchiveSponsorReservation,
  freezeArchiveSponsorBudget,
  parseLamports,
  releaseArchiveSponsorReservation,
  reserveArchiveSponsorBudget,
  settleArchiveSponsorReservation,
  sumRecordedGasTankInboundLamportsSince,
  summarizeArchiveSponsorBudget
} from "./archive-sponsor-budget";
import { gasTankArchiveBudgetEntries, gasTankArchiveBudgets } from "./schema";

function thenable(result: unknown, record?: (call: string, arg?: unknown) => void) {
  const builder: Record<string, any> = {};
  for (const name of ["from", "where", "limit", "for", "orderBy"]) {
    builder[name] = vi.fn((arg?: unknown) => {
      record?.(name, arg);
      return builder;
    });
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function mutation(result: unknown[], sets: unknown[], table: unknown, tables: unknown[]) {
  tables.push(table);
  const builder: Record<string, any> = {};
  builder.values = vi.fn((value: unknown) => {
    sets.push(value);
    return builder;
  });
  builder.set = vi.fn((value: unknown) => {
    sets.push(value);
    return builder;
  });
  builder.where = vi.fn(() => builder);
  builder.onConflictDoNothing = vi.fn(() => builder);
  builder.returning = vi.fn(async () => result);
  return builder;
}

function fakeDb(input: { selects?: unknown[][]; mutations?: unknown[][] }) {
  const selects = [...(input.selects ?? [])];
  const mutations = [...(input.mutations ?? [])];
  const values: unknown[] = [];
  const tables: unknown[] = [];
  const selectLocks: string[] = [];
  const tx = {
    select: vi.fn(() =>
      thenable(selects.shift() ?? [], (call, arg) => {
        if (call === "for") selectLocks.push(String(arg));
      })
    ),
    insert: vi.fn((table: unknown) => mutation(mutations.shift() ?? [], values, table, tables)),
    update: vi.fn((table: unknown) => mutation(mutations.shift() ?? [], values, table, tables))
  };
  const db = {
    ...tx,
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
  };
  return { db: db as unknown as Database, tx, values, tables, selectLocks };
}

const entry = (overrides: Record<string, unknown> = {}) => ({
  id: "entry-1",
  budgetId: "budget-1",
  workspaceId: "workspace-a",
  idempotencyKey: "key-1",
  operationType: "confidential_account_setup",
  status: "reserved",
  reservedLamports: "100",
  settledLamports: null,
  recentBlockhash: null,
  transactionSignature: null,
  releaseReason: null,
  ...overrides
});

describe("archive sponsor budget arithmetic", () => {
  it("counts reserved and settled amounts against the immutable cap and ignores released ones", () => {
    const summary = summarizeArchiveSponsorBudget(1_000n, [
      { status: "reserved", reservedLamports: "200", settledLamports: null },
      { status: "settled", reservedLamports: "300", settledLamports: "250" },
      { status: "released", reservedLamports: "400", settledLamports: null }
    ]);
    expect(summary).toEqual({
      capLamports: 1_000n,
      reservedLamports: 200n,
      settledLamports: 250n,
      remainingLamports: 550n
    });
  });

  it("never reports negative remaining budget when settlement exceeds the reservation", () => {
    expect(
      summarizeArchiveSponsorBudget(100n, [
        { status: "settled", reservedLamports: "50", settledLamports: "400" }
      ]).remainingLamports
    ).toBe(0n);
  });

  it("rejects malformed lamport strings", () => {
    expect(() => parseLamports("-1")).toThrow();
    expect(() => parseLamports("01")).toThrow();
    expect(() => parseLamports("18446744073709551616")).toThrow();
    expect(parseLamports("0")).toBe(0n);
  });
});

describe("freezeArchiveSponsorBudget", () => {
  const boundary = new Date("2026-06-01T00:00:00.000Z");

  it("persists the cap once and reports creation", async () => {
    const fake = fakeDb({ mutations: [[{ id: "budget-1", archiveSponsorBudgetCapLamports: "5000" }]] });
    const result = await freezeArchiveSponsorBudget(fake.db, {
      workspaceId: "workspace-a",
      paidThroughBoundary: boundary,
      capLamports: 5_000n,
      snapshot: { finalizedBalanceLamports: "6000" }
    });
    expect(result.created).toBe(true);
    expect(fake.tables[0]).toBe(gasTankArchiveBudgets);
    expect(fake.values[0]).toMatchObject({
      archiveSponsorBudgetCapLamports: "5000",
      paidThroughBoundary: boundary
    });
  });

  it("returns the existing immutable row without rewriting it when a freeze repeats or races", async () => {
    const existing = { id: "budget-1", archiveSponsorBudgetCapLamports: "5000" };
    const fake = fakeDb({ mutations: [[]], selects: [[existing]] });
    const result = await freezeArchiveSponsorBudget(fake.db, {
      workspaceId: "workspace-a",
      paidThroughBoundary: boundary,
      capLamports: 9_999_999n,
      snapshot: {}
    });
    expect(result).toEqual({ budget: existing, created: false });
    expect(fake.tx.update).not.toHaveBeenCalled();
  });

  it("rejects negative caps", async () => {
    await expect(
      freezeArchiveSponsorBudget(fakeDb({}).db, {
        workspaceId: "workspace-a",
        paidThroughBoundary: boundary,
        capLamports: -1n,
        snapshot: {}
      })
    ).rejects.toThrow("Invalid Archive sponsor budget cap.");
  });
});

describe("reserveArchiveSponsorBudget", () => {
  const base = {
    workspaceId: "workspace-a",
    budgetId: "budget-1",
    idempotencyKey: "key-1",
    operationType: "confidential_account_setup",
    reserveLamports: 100n
  };

  it("locks the budget row before reading entries and inserts a bounded reservation", async () => {
    const fake = fakeDb({
      selects: [[{ id: "budget-1", capLamports: "1000" }], [entry({ idempotencyKey: "other", reservedLamports: "300" })]],
      mutations: [[entry()]]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "reserved", remainingLamports: 600n });
    expect(fake.selectLocks).toEqual(["update"]);
    expect(fake.tables[0]).toBe(gasTankArchiveBudgetEntries);
  });

  it("fails closed when the remaining budget cannot cover the reservation", async () => {
    const fake = fakeDb({
      selects: [[{ id: "budget-1", capLamports: "150" }], [entry({ idempotencyKey: "other", reservedLamports: "100" })]]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toEqual({ status: "budget_exhausted", remainingLamports: 50n });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("returns the original reservation for a repeated idempotency key without consuming more budget", async () => {
    const original = entry();
    const fake = fakeDb({
      selects: [[{ id: "budget-1", capLamports: "1000" }], [original]]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "existing", entry: original, remainingLamports: 900n });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("reports a released reservation as existing so the caller cannot send it again", async () => {
    const released = entry({ status: "released" });
    const fake = fakeDb({
      selects: [[{ id: "budget-1", capLamports: "1000" }], [released]]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "existing" });
    expect((result as { entry: { status: string } }).entry.status).toBe("released");
  });

  it("reports a missing budget instead of reserving", async () => {
    const result = await reserveArchiveSponsorBudget(fakeDb({ selects: [[]] }).db, base);
    expect(result).toEqual({ status: "budget_missing" });
  });

  it("rejects non-positive reservations", async () => {
    await expect(
      reserveArchiveSponsorBudget(fakeDb({}).db, { ...base, reserveLamports: 0n })
    ).rejects.toThrow("Invalid Archive sponsor reservation.");
  });
});

describe("reservation lifecycle", () => {
  it("binds a signature and treats a repeated bind as the same state", async () => {
    const fake = fakeDb({ mutations: [[{ id: "entry-1" }], [{ id: "entry-1" }]] });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        bindArchiveSponsorReservation(fake.db, {
          workspaceId: "workspace-a",
          entryId: "entry-1",
          transactionSignature: "signature-1"
        })
      ).resolves.toBe(true);
    }
  });

  it("refuses to rebind a different signature", async () => {
    const fake = fakeDb({ mutations: [[]] });
    await expect(
      bindArchiveSponsorReservation(fake.db, {
        workspaceId: "workspace-a",
        entryId: "entry-1",
        transactionSignature: "signature-2"
      })
    ).resolves.toBe(false);
  });

  it("settles once and reports duplicates as already settled", async () => {
    const first = fakeDb({ mutations: [[{ id: "entry-1" }]] });
    await expect(
      settleArchiveSponsorReservation(first.db, {
        workspaceId: "workspace-a",
        entryId: "entry-1",
        actualLamports: 5_000n,
        transactionSignature: "signature-1"
      })
    ).resolves.toBe("settled");
    expect(first.values[0]).toMatchObject({ status: "settled", settledLamports: "5000" });

    const duplicate = fakeDb({ mutations: [[]], selects: [[{ status: "settled" }]] });
    await expect(
      settleArchiveSponsorReservation(duplicate.db, {
        workspaceId: "workspace-a",
        entryId: "entry-1",
        actualLamports: 5_000n,
        transactionSignature: "signature-1"
      })
    ).resolves.toBe("already_settled");
  });

  it("reports an unknown entry instead of inventing a settlement", async () => {
    const fake = fakeDb({ mutations: [[]], selects: [[]] });
    await expect(
      settleArchiveSponsorReservation(fake.db, {
        workspaceId: "workspace-a",
        entryId: "missing",
        actualLamports: 1n,
        transactionSignature: "signature-1"
      })
    ).resolves.toBe("not_found");
  });

  it("releases only reserved entries and records the evidence", async () => {
    const fake = fakeDb({ mutations: [[{ id: "entry-1" }], []] });
    await expect(
      releaseArchiveSponsorReservation(fake.db, {
        workspaceId: "workspace-a",
        entryId: "entry-1",
        reason: "blockhash_expired_transaction_absent"
      })
    ).resolves.toBe(true);
    expect(fake.values[0]).toMatchObject({
      status: "released",
      releaseReason: "blockhash_expired_transaction_absent"
    });
    await expect(
      releaseArchiveSponsorReservation(fake.db, {
        workspaceId: "workspace-a",
        entryId: "entry-1",
        reason: "blockhash_expired_transaction_absent"
      })
    ).resolves.toBe(false);
  });
});

describe("sumRecordedGasTankInboundLamportsSince", () => {
  it("adds only well-formed finalized lamport amounts", async () => {
    const fake = fakeDb({
      selects: [[
        { amountBaseUnits: "1000", createdAt: new Date() },
        { amountBaseUnits: "250", createdAt: new Date() },
        { amountBaseUnits: "not-a-number", createdAt: new Date() },
        { amountBaseUnits: null, createdAt: new Date() }
      ]]
    });
    await expect(
      sumRecordedGasTankInboundLamportsSince(fake.db, "workspace-a", new Date())
    ).resolves.toBe(1_250n);
  });
});

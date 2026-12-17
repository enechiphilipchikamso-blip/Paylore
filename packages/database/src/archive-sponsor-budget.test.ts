import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  bindArchiveSponsorReservation,
  classifyProofRentCredit,
  creditArchiveSponsorBudgetForProofAccount,
  freezeArchiveSponsorBudget,
  getArchiveSponsorBudgetSummary,
  listProofAccountsAwaitingBudgetCredit,
  parseLamports,
  releaseArchiveSponsorReservation,
  reserveArchiveSponsorBudget,
  settleArchiveSponsorReservation,
  sumRecordedGasTankInboundLamportsSince,
  summarizeArchiveSponsorBudget,
  supersedeLegacyArchiveSponsorBudget
} from "./archive-sponsor-budget";
import {
  gasTankArchiveBudgetCredits,
  gasTankArchiveBudgetEntries,
  gasTankArchiveBudgets
} from "./schema";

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
      lockedRentLamports: 0n,
      creditedLamports: 0n,
      remainingLamports: 550n
    });
  });

  it("keeps rent that is still locked in temporary accounts out of the spendable remainder", () => {
    const summary = summarizeArchiveSponsorBudget(
      1_000n,
      [{ status: "settled", reservedLamports: "100", settledLamports: "100" }],
      { lockedRentLamports: 300n }
    );
    expect(summary).toMatchObject({ lockedRentLamports: 300n, remainingLamports: 600n });
  });

  it("releases locked rent only through verified credits and never above the immutable cap", () => {
    const entries = [{ status: "settled", reservedLamports: "100", settledLamports: "100" }];
    expect(
      summarizeArchiveSponsorBudget(1_000n, entries, { lockedRentLamports: 300n, creditedLamports: 300n }).remainingLamports
    ).toBe(900n);
    // A credit larger than anything that was ever locked still cannot lift remaining above the cap.
    expect(
      summarizeArchiveSponsorBudget(1_000n, [], { lockedRentLamports: 0n, creditedLamports: 5_000n }).remainingLamports
    ).toBe(1_000n);
  });

  it("never lets locked rent exceed the cap", () => {
    expect(
      summarizeArchiveSponsorBudget(100n, [], { lockedRentLamports: 500n })
    ).toMatchObject({ lockedRentLamports: 100n, remainingLamports: 0n });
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

  it("stores the locked rent at the cutoff and marks the budget as reconstructed as of the cutoff", async () => {
    const fake = fakeDb({ mutations: [[{ id: "budget-1", archiveSponsorBudgetCapLamports: "5000" }]] });
    await freezeArchiveSponsorBudget(fake.db, {
      workspaceId: "workspace-a",
      paidThroughBoundary: boundary,
      capLamports: 5_000n,
      lockedRentAtCutoffLamports: 2_000n,
      snapshot: {}
    });
    expect(fake.values[0]).toMatchObject({
      lockedRentAtCutoffLamports: "2000",
      reconstructionVersion: 2
    });
  });

  it("rejects locked rent that exceeds the cap", async () => {
    await expect(
      freezeArchiveSponsorBudget(fakeDb({}).db, {
        workspaceId: "workspace-a",
        paidThroughBoundary: boundary,
        capLamports: 1_000n,
        lockedRentAtCutoffLamports: 1_001n,
        snapshot: {}
      })
    ).rejects.toThrow("Invalid Archive sponsor budget locked rent.");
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
  const budgetRow = (overrides: Record<string, unknown> = {}) => ({
    id: "budget-1",
    capLamports: "1000",
    lockedRentLamports: "0",
    reconstructionVersion: 2,
    ...overrides
  });

  it("locks the budget row before reading entries and inserts a bounded reservation", async () => {
    const fake = fakeDb({
      selects: [[budgetRow()], [entry({ idempotencyKey: "other", reservedLamports: "300" })], []],
      mutations: [[entry()]]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "reserved", remainingLamports: 600n });
    expect(fake.selectLocks).toEqual(["update"]);
    expect(fake.tables[0]).toBe(gasTankArchiveBudgetEntries);
  });

  it("fails closed when the remaining budget cannot cover the reservation", async () => {
    const fake = fakeDb({
      selects: [[budgetRow({ capLamports: "150" })], [entry({ idempotencyKey: "other", reservedLamports: "100" })], []]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toEqual({ status: "budget_exhausted", remainingLamports: 50n });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("returns the original reservation for a repeated idempotency key without consuming more budget", async () => {
    const original = entry();
    const fake = fakeDb({
      selects: [[budgetRow()], [original], []]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "existing", entry: original, remainingLamports: 900n });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("reports a released reservation as existing so the caller cannot send it again", async () => {
    const released = entry({ status: "released" });
    const fake = fakeDb({
      selects: [[budgetRow()], [released], []]
    });
    const result = await reserveArchiveSponsorBudget(fake.db, base);
    expect(result).toMatchObject({ status: "existing" });
    expect((result as { entry: { status: string } }).entry.status).toBe("released");
  });

  it("reports a missing budget instead of reserving", async () => {
    const result = await reserveArchiveSponsorBudget(fakeDb({ selects: [[]] }).db, base);
    expect(result).toEqual({ status: "budget_missing" });
  });

  it("never spends from a budget that was frozen from the then-current balance", async () => {
    const fake = fakeDb({ selects: [[budgetRow({ reconstructionVersion: 1 })]] });
    await expect(reserveArchiveSponsorBudget(fake.db, base)).resolves.toEqual({ status: "budget_missing" });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("does not spend rent that is still locked in temporary proof accounts", async () => {
    const fake = fakeDb({
      selects: [[budgetRow({ capLamports: "1000", lockedRentLamports: "950" })], [], []]
    });
    await expect(reserveArchiveSponsorBudget(fake.db, base)).resolves.toEqual({
      status: "budget_exhausted",
      remainingLamports: 50n
    });
  });

  it("spends a verified refund of locked rent exactly up to what was credited", async () => {
    const fake = fakeDb({
      selects: [
        [budgetRow({ capLamports: "1000", lockedRentLamports: "950" })],
        [],
        [{ creditLamports: "900" }]
      ],
      mutations: [[entry()]]
    });
    await expect(reserveArchiveSponsorBudget(fake.db, base)).resolves.toMatchObject({
      status: "reserved",
      remainingLamports: 850n
    });
  });

  it("rejects non-positive reservations", async () => {
    await expect(
      reserveArchiveSponsorBudget(fakeDb({}).db, { ...base, reserveLamports: 0n })
    ).rejects.toThrow("Invalid Archive sponsor reservation.");
  });
});

describe("getArchiveSponsorBudgetSummary", () => {
  it("combines entries, locked rent and credits", async () => {
    const fake = fakeDb({
      selects: [
        [{ status: "reserved", reservedLamports: "100", settledLamports: null }],
        [{ creditLamports: "40" }, { creditLamports: "10" }]
      ]
    });
    await expect(
      getArchiveSponsorBudgetSummary(fake.db, {
        id: "budget-1",
        archiveSponsorBudgetCapLamports: "1000",
        lockedRentAtCutoffLamports: "200"
      })
    ).resolves.toEqual({
      capLamports: 1_000n,
      reservedLamports: 100n,
      settledLamports: 0n,
      lockedRentLamports: 200n,
      creditedLamports: 50n,
      remainingLamports: 750n
    });
  });
});

describe("supersedeLegacyArchiveSponsorBudget", () => {
  const legacy = {
    id: "budget-1",
    workspaceId: "workspace-a",
    archiveSponsorBudgetCapLamports: "5000",
    lockedRentAtCutoffLamports: "0",
    reconstructionVersion: 1
  };

  it("lowers the cap to the reconstructed value and marks the budget reconstructed", async () => {
    const fake = fakeDb({ selects: [[legacy]], mutations: [[{ ...legacy, reconstructionVersion: 2 }]] });
    await supersedeLegacyArchiveSponsorBudget(fake.db, {
      workspaceId: "workspace-a",
      budgetId: "budget-1",
      capLamports: 3_000n,
      lockedRentAtCutoffLamports: 500n,
      snapshot: { source: "x" }
    });
    expect(fake.selectLocks).toEqual(["update"]);
    expect(fake.values[0]).toMatchObject({
      archiveSponsorBudgetCapLamports: "3000",
      lockedRentAtCutoffLamports: "500",
      reconstructionVersion: 2,
      snapshot: { source: "x", supersededLegacyCapLamports: "5000" }
    });
  });

  it("never raises a legacy cap", async () => {
    const fake = fakeDb({ selects: [[legacy]], mutations: [[{ ...legacy, reconstructionVersion: 2 }]] });
    await supersedeLegacyArchiveSponsorBudget(fake.db, {
      workspaceId: "workspace-a",
      budgetId: "budget-1",
      capLamports: 9_000n,
      lockedRentAtCutoffLamports: 8_000n,
      snapshot: {}
    });
    expect(fake.values[0]).toMatchObject({
      archiveSponsorBudgetCapLamports: "5000",
      lockedRentAtCutoffLamports: "5000"
    });
  });

  it("leaves an already reconstructed budget untouched", async () => {
    const current = { ...legacy, reconstructionVersion: 2 };
    const fake = fakeDb({ selects: [[current]] });
    await expect(
      supersedeLegacyArchiveSponsorBudget(fake.db, {
        workspaceId: "workspace-a",
        budgetId: "budget-1",
        capLamports: 1n,
        lockedRentAtCutoffLamports: 0n,
        snapshot: {}
      })
    ).resolves.toBe(current);
    expect(fake.tx.update).not.toHaveBeenCalled();
  });
});

describe("classifyProofRentCredit", () => {
  const boundary = new Date("2026-06-01T00:00:00.000Z");
  const at = (offsetMs: number) => new Date(boundary.getTime() + offsetMs);
  const base = { boundary, address: "acct", lockedAccounts: new Set(["acct"]) };

  it("releases rent the cap counted as locked when the refund landed after the cutoff", () => {
    expect(
      classifyProofRentCredit({ ...base, creationBlockTime: at(-3_600_000), closeBlockTime: at(3_600_000) })
    ).toBe("locked_at_cutoff");
  });

  it("never credits an account that the cap did not count as locked", () => {
    expect(
      classifyProofRentCredit({
        ...base,
        lockedAccounts: new Set(),
        creationBlockTime: at(-3_600_000),
        closeBlockTime: at(3_600_000)
      })
    ).toBeNull();
  });

  it("gives back rent the budget paid for when the account was created after the cutoff", () => {
    expect(
      classifyProofRentCredit({ ...base, lockedAccounts: new Set(), creationBlockTime: at(3_600_000), closeBlockTime: at(7_200_000) })
    ).toBe("funded_after_cutoff");
  });

  it("is not a credit when either side of the lifecycle is within the cutoff margin or unknown", () => {
    expect(classifyProofRentCredit({ ...base, creationBlockTime: at(-30_000), closeBlockTime: at(3_600_000) })).toBeNull();
    expect(classifyProofRentCredit({ ...base, creationBlockTime: at(30_000), closeBlockTime: at(3_600_000) })).toBeNull();
    expect(classifyProofRentCredit({ ...base, creationBlockTime: at(-3_600_000), closeBlockTime: at(90_000) })).toBeNull();
    expect(classifyProofRentCredit({ ...base, creationBlockTime: at(-3_600_000), closeBlockTime: at(-10_000) })).toBeNull();
    expect(classifyProofRentCredit({ ...base, creationBlockTime: null, closeBlockTime: at(3_600_000) })).toBeNull();
    expect(classifyProofRentCredit({ ...base, creationBlockTime: at(-3_600_000), closeBlockTime: null })).toBeNull();
  });
});

describe("creditArchiveSponsorBudgetForProofAccount", () => {
  const boundary = new Date("2026-06-01T00:00:00.000Z");
  const input = { workspaceId: "workspace-a", budgetId: "budget-1", proofAccountId: "proof-1" };
  const budgetRow = (overrides: Record<string, unknown> = {}) => ({
    id: "budget-1",
    paidThroughBoundary: boundary,
    snapshot: { lockedProofAccounts: ["proof-address"] },
    reconstructionVersion: 2,
    ...overrides
  });
  const closedAccount = (overrides: Record<string, unknown> = {}) => ({
    id: "proof-1",
    workspaceId: "workspace-a",
    address: "proof-address",
    state: "closed",
    closeSignature: "close-sig",
    closeBlockTime: new Date("2026-06-02T00:00:00.000Z"),
    creationBlockTime: new Date("2026-05-31T00:00:00.000Z"),
    creationSignature: "create-sig",
    fundedLamports: "2000",
    returnedLamports: "1900",
    ...overrides
  });

  it("releases locked rent with the verified returned lamports, once", async () => {
    const fake = fakeDb({
      selects: [[budgetRow()], [closedAccount()]],
      mutations: [[{ id: "credit-1" }]]
    });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "credited",
      creditLamports: 1_900n
    });
    expect(fake.selectLocks).toEqual(["update"]);
    expect(fake.tables[0]).toBe(gasTankArchiveBudgetCredits);
    expect(fake.values[0]).toMatchObject({
      budgetId: "budget-1",
      proofAccountId: "proof-1",
      creditLamports: "1900",
      closeSignature: "close-sig"
    });
  });

  it("never credits more than the account was funded with", async () => {
    const fake = fakeDb({
      selects: [[budgetRow()], [closedAccount({ returnedLamports: "9999999" })]],
      mutations: [[{ id: "credit-1" }]]
    });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "credited",
      creditLamports: 2_000n
    });
  });

  it("gives back rent a settled reservation of this budget paid for after the cutoff", async () => {
    const fake = fakeDb({
      selects: [
        [budgetRow({ snapshot: {} })],
        [closedAccount({ creationBlockTime: new Date("2026-06-01T02:00:00.000Z") })],
        [{ id: "entry-1" }]
      ],
      mutations: [[{ id: "credit-1" }]]
    });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toMatchObject({
      status: "credited"
    });
  });

  it("is not a credit for rent this budget never paid for", async () => {
    const fake = fakeDb({
      selects: [
        [budgetRow({ snapshot: {} })],
        [closedAccount({ creationBlockTime: new Date("2026-06-01T02:00:00.000Z") })],
        []
      ]
    });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "not_eligible"
    });
    expect(fake.tx.insert).not.toHaveBeenCalled();
  });

  it("is not a credit for an account the cap did not count as locked", async () => {
    const fake = fakeDb({ selects: [[budgetRow({ snapshot: { lockedProofAccounts: [] } })], [closedAccount()]] });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "not_eligible"
    });
  });

  it("reports a repeated credit as a duplicate without adding capacity", async () => {
    const fake = fakeDb({ selects: [[budgetRow()], [closedAccount()]], mutations: [[]] });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({ status: "duplicate" });
  });

  it("credits nothing for an account that is not verified closed with a refund", async () => {
    for (const account of [
      closedAccount({ state: "open" }),
      closedAccount({ state: "unknown" }),
      closedAccount({ state: "abandoned" }),
      closedAccount({ closeSignature: null }),
      closedAccount({ returnedLamports: null }),
      closedAccount({ returnedLamports: "0" }),
      closedAccount({ closeBlockTime: null }),
      closedAccount({ creationBlockTime: null }),
      // Refunded before the cutoff window ended: it is already part of the balance the cap was built from.
      closedAccount({ closeBlockTime: new Date("2026-05-31T23:59:00.000Z") }),
      closedAccount({ closeBlockTime: new Date("2026-06-01T00:01:30.000Z") })
    ]) {
      const fake = fakeDb({ selects: [[budgetRow()], [account]] });
      await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
        status: "not_eligible"
      });
      expect(fake.tx.insert).not.toHaveBeenCalled();
    }
  });

  it("never credits a budget that was not reconstructed as of the cutoff", async () => {
    const fake = fakeDb({ selects: [[budgetRow({ reconstructionVersion: 1 })], [closedAccount()]] });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "not_eligible"
    });
  });

  it("credits nothing for an unknown account or one of another workspace", async () => {
    const fake = fakeDb({ selects: [[budgetRow()], []] });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "not_eligible"
    });
  });

  it("reports a missing budget", async () => {
    const fake = fakeDb({ selects: [[]] });
    await expect(creditArchiveSponsorBudgetForProofAccount(fake.db, input)).resolves.toEqual({
      status: "budget_missing"
    });
  });
});

describe("listProofAccountsAwaitingBudgetCredit", () => {
  const input = { workspaceId: "workspace-a", budgetId: "budget-1" };

  it("returns the ids of eligible accounts", async () => {
    const fake = fakeDb({
      selects: [
        [{ id: "budget-1", paidThroughBoundary: new Date("2026-06-01T00:00:00.000Z"), snapshot: { lockedProofAccounts: ["a"] }, reconstructionVersion: 2 }],
        [{ id: "proof-1" }, { id: "proof-2" }]
      ]
    });
    await expect(listProofAccountsAwaitingBudgetCredit(fake.db, input)).resolves.toEqual(["proof-1", "proof-2"]);
  });

  it("lists nothing for a missing or legacy budget", async () => {
    await expect(listProofAccountsAwaitingBudgetCredit(fakeDb({ selects: [[]] }).db, input)).resolves.toEqual([]);
    await expect(
      listProofAccountsAwaitingBudgetCredit(
        fakeDb({
          selects: [[{ id: "budget-1", paidThroughBoundary: new Date(), snapshot: {}, reconstructionVersion: 1 }]]
        }).db,
        input
      )
    ).resolves.toEqual([]);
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

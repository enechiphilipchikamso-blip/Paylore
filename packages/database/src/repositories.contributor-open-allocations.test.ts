import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  cleanupEligibleContributorAssociations,
  completeContributorOffboarding,
  hasOpenContributorPayrollAllocations
} from "./repositories";

type Builder = Record<string, ReturnType<typeof vi.fn>> & { then?: unknown };

function query(result: unknown): Builder {
  const builder = {} as Builder;
  for (const method of ["from", "innerJoin", "leftJoin", "where", "orderBy", "limit", "for"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function mutation() {
  const builder: Record<string, unknown> = {};
  builder.values = vi.fn(() => builder);
  builder.set = vi.fn(() => builder);
  builder.where = vi.fn(() => Promise.resolve([]));
  builder.onConflictDoNothing = vi.fn(() => Promise.resolve([]));
  builder.onConflictDoUpdate = vi.fn(() => Promise.resolve([]));
  return builder;
}

/** A transaction that remembers every select it ran, so a test can read the SQL it built. */
function recordingDatabase(selectResults: unknown[][], candidates: unknown[] = []) {
  const selects: Builder[] = [];
  const tx = {
    select: vi.fn(() => {
      const builder = query(selectResults.shift() ?? []);
      selects.push(builder);
      return builder;
    }),
    insert: vi.fn(() => mutation()),
    update: vi.fn(() => mutation()),
    delete: vi.fn(() => mutation())
  };
  const db = {
    select: vi.fn(() => query(candidates)),
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
  };
  return { db: db as unknown as Database, selects };
}

function conditionOf(builder: Builder) {
  return new PgDialect().sqlToQuery(builder.where.mock.calls[0]![0] as never);
}

/** Statuses of an allocation that can still owe a contributor something. */
const STILL_OPEN = ["draft", "unclaimed", "settlement_pending", "recovery_pending"];

function expectOnlyFinishedStatusesAreIgnored(condition: { sql: string; params: unknown[] }) {
  expect(condition.sql).toMatch(/not in/i);
  expect(condition.params).toEqual(expect.arrayContaining(["claimed", "recovered", "cancelled"]));
  for (const open of STILL_OPEN) expect(condition.params).not.toContain(open);
}

describe("what counts as an open payroll allocation for a contributor", () => {
  it("does not count claimed, recovered or cancelled allocations, and counts every other status", async () => {
    const none = query([]);
    const dbWithoutOpen = { select: vi.fn(() => none) } as unknown as Database;
    await expect(
      hasOpenContributorPayrollAllocations(dbWithoutOpen, "workspace-a", "contributor-a")
    ).resolves.toBe(false);
    expectOnlyFinishedStatusesAreIgnored(conditionOf(none));
    expect(conditionOf(none).params).toEqual(
      expect.arrayContaining(["workspace-a", "contributor-a"])
    );

    const one = query([{ id: "allocation-a" }]);
    const dbWithOpen = { select: vi.fn(() => one) } as unknown as Database;
    await expect(
      hasOpenContributorPayrollAllocations(dbWithOpen, "workspace-a", "contributor-a")
    ).resolves.toBe(true);
  });

  it("applies the same rule when the departure itself is completed", async () => {
    // The leave step re-asks the question inside its transaction, so a cancelled allocation
    // must not stop it either (the page and the final step have to agree).
    const database = recordingDatabase([
      [{ id: "contributor-a", displayName: "Ada", lifecycle: "active", linkedUserId: "user-a" }],
      [{ id: "allocation-open" }]
    ]);

    await expect(
      completeContributorOffboarding(database.db, {
        workspaceId: "workspace-a",
        contributorId: "contributor-a",
        userId: "user-a",
        walletAddress: "wallet-a",
        closeTransactionSignature: null,
        now: new Date("2026-12-29T10:00:00.000Z")
      })
    ).resolves.toBe("outstanding_obligations");

    expectOnlyFinishedStatusesAreIgnored(conditionOf(database.selects[1]!));
  });

  it("defers closed-workspace cleanup only for allocations that can still owe money", async () => {
    const now = new Date("2026-10-22T12:00:00.000Z");
    const database = recordingDatabase(
      [
        [{ id: "contributor-a", displayName: "Ada", lifecycle: "active" }],
        [{ closedAt: new Date(now.getTime() - 366 * 24 * 60 * 60 * 1000) }],
        [{ id: "allocation-open" }],
        [],
        []
      ],
      [{ contributorId: "contributor-a", workspaceId: "workspace-a" }]
    );

    await expect(cleanupEligibleContributorAssociations(database.db, now)).resolves.toEqual({
      removed: 0,
      deferred: 1
    });

    expectOnlyFinishedStatusesAreIgnored(conditionOf(database.selects[2]!));
  });
});

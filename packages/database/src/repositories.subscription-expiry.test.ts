import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Database } from "./client";
import { archiveExpiredWorkspaceSubscriptions, getWorkspaceSubscription } from "./repositories";
import { workspaceNotifications, workspaceRetention } from "./schema";

type Insert = { table: unknown; values: Array<Record<string, unknown>> };
type Conflict = { table: unknown; config: { set?: Record<string, unknown> } };
type Update = { set: Record<string, unknown>; where: SQL | null };

/** A fake database that records every statement the expiry code issues. */
function fakeDatabase(options: { selects: unknown[][]; updates?: unknown[][] }) {
  const queue = [...options.selects];
  const updateResults = [...(options.updates ?? [])];
  const inserts: Insert[] = [];
  const conflicts: Conflict[] = [];
  const updates: Update[] = [];
  const chain = (result: () => unknown, onWhere?: (condition: SQL) => void) => {
    const builder: Record<string, any> = {};
    for (const method of ["from", "innerJoin", "orderBy", "limit", "for", "onConflictDoNothing", "returning"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.where = vi.fn((condition: SQL) => {
      onWhere?.(condition);
      return builder;
    });
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  const executor = {
    select: vi.fn(() => chain(() => queue.shift() ?? [])),
    update: vi.fn(() => {
      const record: Update = { set: {}, where: null };
      updates.push(record);
      const builder = chain(() => updateResults.shift() ?? [], (condition) => {
        record.where = condition;
      });
      builder.set = vi.fn((values: Record<string, unknown>) => {
        record.set = values;
        return builder;
      });
      return builder;
    }),
    insert: vi.fn((table: unknown) => {
      let inserted: Array<Record<string, unknown>> = [];
      const builder = chain(() => inserted.map(() => ({ id: "inserted" })));
      builder.values = vi.fn((values: Record<string, unknown> | Array<Record<string, unknown>>) => {
        inserted = Array.isArray(values) ? values : [values];
        inserts.push({ table, values: inserted });
        return builder;
      });
      builder.onConflictDoUpdate = vi.fn((config: Conflict["config"]) => {
        conflicts.push({ table, config });
        return builder;
      });
      return builder;
    })
  };
  const db = {
    ...executor,
    transaction: vi.fn(async (callback: (tx: typeof executor) => unknown) => callback(executor))
  } as unknown as Database;
  return {
    db,
    updates,
    conflicts,
    retentionInserts: () => inserts.filter((insert) => insert.table === workspaceRetention).flatMap((i) => i.values),
    notices: () => inserts.filter((insert) => insert.table === workspaceNotifications).flatMap((i) => i.values),
    retentionConflicts: () => conflicts.filter((conflict) => conflict.table === workspaceRetention)
  };
}

const dialect = new PgDialect();
const render = (condition: SQL) => dialect.sqlToQuery(condition);

const workspaceId = "11111111-1111-4111-8111-111111111111";
const paidThrough = new Date("2026-11-30T09:15:30.250Z");

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId,
    status: "active",
    periodEnd: paidThrough,
    cancelAtPeriodEnd: false,
    ...overrides
  };
}

describe("getWorkspaceSubscription: first read after the paid period ended", () => {
  it("leaves an active subscription alone up to the last millisecond", async () => {
    const fake = fakeDatabase({ selects: [[subscription()]] });
    const row = await getWorkspaceSubscription(fake.db, workspaceId, new Date(paidThrough.getTime() - 1));
    expect(row).toMatchObject({ status: "active" });
    expect(fake.updates).toHaveLength(0);
    expect(fake.retentionInserts()).toHaveLength(0);
    expect(fake.notices()).toHaveLength(0);
  });

  it.each([
    { label: "exactly at", now: paidThrough },
    { label: "1 ms after", now: new Date(paidThrough.getTime() + 1) }
  ])("materializes Archive $label the paid-through time, once, for exactly the elapsed period", async ({ now }) => {
    const fake = fakeDatabase({
      selects: [[subscription()], [{ userId: "admin-1" }]],
      updates: [[subscription({ status: "archived" })]]
    });
    const row = await getWorkspaceSubscription(fake.db, workspaceId, now);
    expect(row).toMatchObject({ status: "archived" });
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.set).toMatchObject({ status: "archived", cancelAtPeriodEnd: false, updatedAt: now });
    const where = render(fake.updates[0]!.where!);
    // The write is conditional on the boundary and on a still-paid status, so a concurrent
    // renewal that moved the boundary forward is never archived by a stale reader.
    expect(where.sql).toMatch(/"period_end" <= \$/);
    expect(where.params).toEqual(expect.arrayContaining([workspaceId, now.toISOString(), "active", "cancel_scheduled"]));
  });

  it("closes the workspace at the paid-through time, not when somebody first visited it", async () => {
    const firstVisit = new Date(paidThrough.getTime() + 41 * 86_400_000);
    const fake = fakeDatabase({
      selects: [[subscription()], [{ userId: "admin-1" }]],
      updates: [[subscription({ status: "archived" })]]
    });
    await getWorkspaceSubscription(fake.db, workspaceId, firstVisit);
    expect(fake.retentionInserts()).toEqual([{ workspaceId, closedAt: paidThrough, updatedAt: firstVisit }]);
    expect(fake.retentionConflicts()[0]!.config.set).toEqual({ closedAt: paidThrough, updatedAt: firstVisit });
  });

  it("closes the workspace at the boundary when it is read at the boundary itself", async () => {
    const fake = fakeDatabase({
      selects: [[subscription()], [{ userId: "admin-1" }]],
      updates: [[subscription({ status: "archived" })]]
    });
    await getWorkspaceSubscription(fake.db, workspaceId, paidThrough);
    expect(fake.retentionInserts()[0]).toMatchObject({ closedAt: paidThrough });
  });

  it("also archives a subscription that was scheduled to cancel at the end of the period", async () => {
    const fake = fakeDatabase({
      selects: [[subscription({ status: "cancel_scheduled", cancelAtPeriodEnd: true })], [{ userId: "admin-1" }]],
      updates: [[subscription({ status: "archived" })]]
    });
    await getWorkspaceSubscription(fake.db, workspaceId, paidThrough);
    expect(fake.updates).toHaveLength(1);
    expect(fake.updates[0]!.set).toMatchObject({ cancelAtPeriodEnd: false });
  });

  it("does not move the closure time when a concurrent reader already materialized the expiry", async () => {
    const fake = fakeDatabase({
      selects: [[subscription()], [{ userId: "admin-1" }]],
      updates: [[]]
    });
    const row = await getWorkspaceSubscription(fake.db, workspaceId, new Date(paidThrough.getTime() + 5_000));
    expect(row).toMatchObject({ status: "archived", cancelAtPeriodEnd: false });
    expect(fake.retentionInserts()).toHaveLength(0);
  });

  it("tells administrators only, once per paid period", async () => {
    const now = new Date(paidThrough.getTime() + 60_000);
    const fake = fakeDatabase({
      selects: [[subscription()], [{ userId: "admin-1" }, { userId: "admin-2" }]],
      updates: [[subscription({ status: "archived" })]]
    });
    await getWorkspaceSubscription(fake.db, workspaceId, now);
    expect(fake.notices()).toHaveLength(2);
    for (const notice of fake.notices()) {
      expect(notice).toMatchObject({
        workspaceId,
        audience: "organization_admin",
        eventKey: `workspace-archived:${workspaceId}:${paidThrough.getTime()}`,
        destination: `/workspace/${workspaceId}/billing`
      });
    }
    expect(fake.notices().map((notice) => notice.recipientKey)).toEqual(["admin-1", "admin-2"]);
  });

  it("only re-sends the Archive notice, never rewrites the status, for an already archived subscription", async () => {
    const fake = fakeDatabase({
      selects: [[subscription({ status: "archived" })], [{ userId: "admin-1" }]]
    });
    const row = await getWorkspaceSubscription(fake.db, workspaceId, new Date(paidThrough.getTime() + 1_000));
    expect(row).toMatchObject({ status: "archived" });
    expect(fake.updates).toHaveLength(0);
    expect(fake.retentionInserts()).toHaveLength(0);
    expect(fake.notices()).toHaveLength(1);
  });

  it("never archives a subscription that was never paid", async () => {
    for (const row of [subscription({ status: "pending" }), subscription({ periodEnd: null }), null]) {
      const fake = fakeDatabase({ selects: [row ? [row] : []] });
      await expect(getWorkspaceSubscription(fake.db, workspaceId, new Date(paidThrough.getTime() + 1))).resolves.toEqual(
        row
      );
      expect(fake.updates).toHaveLength(0);
      expect(fake.retentionInserts()).toHaveLength(0);
    }
  });
});

describe("archiveExpiredWorkspaceSubscriptions: the scheduled run only records the transition", () => {
  it("selects only subscriptions whose paid period has ended and records closure at their boundary", async () => {
    const lateRun = new Date(paidThrough.getTime() + 6 * 86_400_000);
    const otherBoundary = new Date(paidThrough.getTime() + 86_400_000);
    const fake = fakeDatabase({
      selects: [[{ userId: "admin-1" }], [{ userId: "admin-2" }]],
      updates: [[
        { workspaceId, periodEnd: paidThrough },
        { workspaceId: "22222222-2222-4222-8222-222222222222", periodEnd: otherBoundary }
      ]]
    });
    await expect(archiveExpiredWorkspaceSubscriptions(fake.db, lateRun)).resolves.toBe(2);

    const where = render(fake.updates[0]!.where!);
    expect(where.sql).toMatch(/"period_end" <= \$/);
    expect(where.params).toEqual(expect.arrayContaining([lateRun.toISOString(), "active", "cancel_scheduled"]));
    expect(fake.updates[0]!.set).toMatchObject({ status: "archived", cancelAtPeriodEnd: false });

    expect(fake.retentionInserts()).toEqual([
      { workspaceId, closedAt: paidThrough, updatedAt: lateRun },
      { workspaceId: "22222222-2222-4222-8222-222222222222", closedAt: otherBoundary, updatedAt: lateRun }
    ]);
  });

  it("records the run time as the closure only when the boundary is the run time itself", async () => {
    const fake = fakeDatabase({
      selects: [[{ userId: "admin-1" }]],
      updates: [[{ workspaceId, periodEnd: paidThrough }]]
    });
    await archiveExpiredWorkspaceSubscriptions(fake.db, paidThrough);
    expect(fake.retentionInserts()).toEqual([{ workspaceId, closedAt: paidThrough, updatedAt: paidThrough }]);
  });

  it("returns zero and writes nothing when everything was already materialized by a visit", async () => {
    const fake = fakeDatabase({ selects: [], updates: [[]] });
    await expect(archiveExpiredWorkspaceSubscriptions(fake.db, new Date(paidThrough.getTime() + 1))).resolves.toBe(0);
    expect(fake.retentionInserts()).toHaveLength(0);
    expect(fake.notices()).toHaveLength(0);
  });

  it("notifies administrators only, with the same event key a visit would have used", async () => {
    const fake = fakeDatabase({
      selects: [[{ userId: "admin-1" }]],
      updates: [[{ workspaceId, periodEnd: paidThrough }]]
    });
    await archiveExpiredWorkspaceSubscriptions(fake.db, new Date(paidThrough.getTime() + 1_000));
    expect(fake.notices()).toHaveLength(1);
    expect(fake.notices()[0]).toMatchObject({
      audience: "organization_admin",
      eventKey: `workspace-archived:${workspaceId}:${paidThrough.getTime()}`,
      recipientKey: "admin-1"
    });
  });
});

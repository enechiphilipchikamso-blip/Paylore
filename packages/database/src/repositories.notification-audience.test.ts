import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Database } from "./client";
import {
  archiveExpiredWorkspaceSubscriptions,
  createWorkspaceNotificationForAdministrators,
  createWorkspaceNotificationForFinanceMembers,
  createWorkspaceRetentionNotice,
  listUserNotifications,
  listWorkspaceNotifications,
  markAllUserNotificationsRead,
  markAllWorkspaceNotificationsRead,
  markUserNotificationRead,
  markWorkspaceNotificationRead,
  notifySubscriptionPaymentFailure
} from "./repositories";
import { workspaceNotifications } from "./schema";

type Insert = { table: unknown; values: Array<Record<string, unknown>> };

/** A fake database whose statements record their predicates and inserted rows. */
function fakeDatabase(selectResults: unknown[][], updateResults: unknown[][] = []) {
  const wheres: SQL[] = [];
  const inserts: Insert[] = [];
  const queue = [...selectResults];
  const updates = [...updateResults];
  const chain = (result: () => unknown) => {
    const builder: Record<string, any> = {};
    for (const method of ["from", "innerJoin", "orderBy", "limit", "for", "set", "onConflictDoNothing", "onConflictDoUpdate", "returning"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.where = vi.fn((condition: SQL) => {
      wheres.push(condition);
      return builder;
    });
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject);
    return builder;
  };
  const executor = {
    select: vi.fn(() => chain(() => queue.shift() ?? [])),
    update: vi.fn(() => chain(() => updates.shift() ?? [])),
    insert: vi.fn((table: unknown) => {
      let inserted: Array<Record<string, unknown>> = [];
      const builder = chain(() => inserted.map(() => ({ id: "inserted" })));
      builder.values = vi.fn((values: Record<string, unknown> | Array<Record<string, unknown>>) => {
        inserted = Array.isArray(values) ? values : [values];
        inserts.push({ table, values: inserted });
        return builder;
      });
      return builder;
    })
  };
  const db = {
    ...executor,
    transaction: vi.fn(async (callback: (tx: typeof executor) => unknown) => callback(executor))
  } as unknown as Database;
  const notificationRows = () => inserts
    .filter((insert) => insert.table === workspaceNotifications)
    .flatMap((insert) => insert.values);
  return { db, wheres, inserts, notificationRows };
}

const dialect = new PgDialect();
const render = (condition: SQL) => dialect.sqlToQuery(condition);
const now = new Date("2026-12-01T00:00:00.000Z");

describe("who each notice is delivered to, and for which audience", () => {
  it("delivers administration notices to Organization Administrators only", async () => {
    const { db, wheres, notificationRows } = fakeDatabase([[{ userId: "admin-1" }, { userId: "admin-2" }]]);
    const created = await createWorkspaceNotificationForAdministrators(db, {
      workspaceId: "workspace-a",
      eventKey: "gas-tank-low",
      category: "Gas Tank & Network Operations",
      title: "Gas Tank is low",
      body: "Fund the Gas Tank.",
      now
    });
    expect(created).toBe(2);
    expect(render(wheres[0]!).params).toEqual(["workspace-a", "organization_admin"]);
    expect(notificationRows().map((row) => [row.recipientKey, row.audience])).toEqual([
      ["admin-1", "organization_admin"],
      ["admin-2", "organization_admin"]
    ]);
  });

  it("delivers finance-visible notices to administrators and Finance/Auditor members and marks them finance_visible", async () => {
    const { db, wheres, notificationRows } = fakeDatabase([[{ userId: "admin-1" }, { userId: "finance-1" }]]);
    await createWorkspaceNotificationForFinanceMembers(db, {
      workspaceId: "workspace-a",
      eventKey: "payroll-recovery:allocation-1",
      category: "Recovery & Offboarding",
      title: "Payroll allocation recovered",
      body: "Reconciled.",
      now
    });
    expect(render(wheres[0]!).params).toEqual(["workspace-a", "organization_admin", "finance_auditor"]);
    expect(notificationRows().every((row) => row.audience === "finance_visible")).toBe(true);
  });

  it("tells only administrators that a subscription payment failed, even if the submitter is no longer one", async () => {
    const { db, wheres, notificationRows } = fakeDatabase([[{ userId: "admin-1" }]]);
    await notifySubscriptionPaymentFailure(db, {
      workspaceId: "workspace-a",
      userId: "former-admin-now-contributor",
      signature: "sig",
      reason: "transaction_failed",
      now
    });
    expect(render(wheres[0]!).params).toEqual(["workspace-a", "organization_admin"]);
    expect(notificationRows()).toEqual([expect.objectContaining({
      recipientKey: "admin-1",
      category: "Workspace & Billing",
      audience: "organization_admin"
    })]);
  });

  it("sends retention notices to administrators only", async () => {
    const lastActivityAt = new Date("2026-01-01T00:00:00.000Z");
    const { db, wheres, notificationRows } = fakeDatabase([
      [{ lastActivityAt, lastNoticeDay: 0 }],
      [{ userId: "admin-1" }]
    ]);
    const result = await createWorkspaceRetentionNotice(db, {
      workspaceId: "workspace-a",
      lastActivityAt,
      day: 30,
      title: "Workspace inactivity notice",
      body: "Inactive for 30 days.",
      destination: "/workspace/workspace-a/settings/deletion",
      now
    });
    expect(result).toEqual({ created: 1, advanced: true });
    expect(render(wheres[1]!).params).toEqual(["workspace-a", "organization_admin"]);
    expect(notificationRows()).toEqual([expect.objectContaining({ recipientKey: "admin-1", audience: "organization_admin" })]);
  });

  it("announces Read-Only Archive entry to administrators only", async () => {
    const periodEnd = new Date("2026-11-30T00:00:00.000Z");
    const { db, wheres, notificationRows } = fakeDatabase(
      [[{ userId: "admin-1" }]],
      [[{ workspaceId: "workspace-a", periodEnd }]]
    );
    await expect(archiveExpiredWorkspaceSubscriptions(db, now)).resolves.toBe(1);
    expect(render(wheres.at(-1)!).params).toEqual(["workspace-a", "organization_admin"]);
    const notices = notificationRows();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      recipientKey: "admin-1",
      title: "Workspace is now in Read-Only Archive",
      audience: "organization_admin"
    });
  });
});

describe("read-time role filter on every notification read path", () => {
  const audienceParams = ["contributor_self", "organization_admin", "finance_visible"];

  function expectRoleFilter(condition: SQL) {
    const { sql, params } = render(condition);
    expect(sql).toContain('exists (');
    expect(sql).toContain('"workspace_memberships"."user_id"::text = "workspace_notifications"."recipient_key"');
    expect(sql).toContain('"workspace_memberships"."workspace_id" = "workspace_notifications"."workspace_id"');
    for (const audience of audienceParams) expect(params).toContain(audience);
    expect(params).toContain("finance_auditor");
  }

  it("filters the account-wide list by the recipient's current role", async () => {
    const { db, wheres } = fakeDatabase([[], []]);
    await listUserNotifications(db, "user-1");
    expectRoleFilter(wheres[0]!);
  });

  it("filters the workspace list, the unread list and category reads", async () => {
    const { db, wheres } = fakeDatabase([[], []]);
    await listWorkspaceNotifications(db, { workspaceId: "workspace-a", recipientKey: "user-1" });
    await listWorkspaceNotifications(db, { workspaceId: "workspace-a", recipientKey: "user-1", unreadOnly: true, category: "Workspace & Billing" });
    expect(wheres).toHaveLength(2);
    wheres.forEach(expectRoleFilter);
  });

  it("only marks readable notices read, one at a time or all at once", async () => {
    const { db, wheres } = fakeDatabase([], [[], [], [], [], []]);
    await markWorkspaceNotificationRead(db, { workspaceId: "workspace-a", notificationId: "n1", recipientKey: "user-1" });
    await markAllWorkspaceNotificationsRead(db, { workspaceId: "workspace-a", recipientKey: "user-1" });
    await markUserNotificationRead(db, { recipientKey: "user-1", notificationId: "n1" });
    await markAllUserNotificationsRead(db, { recipientKey: "user-1" });
    const workspaceWrites = wheres.filter((condition) => render(condition).sql.includes('"workspace_notifications"'));
    expect(workspaceWrites.length).toBeGreaterThanOrEqual(4);
    workspaceWrites.forEach(expectRoleFilter);
  });
});

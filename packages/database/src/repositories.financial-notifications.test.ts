import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  createWorkspaceNotificationForFinanceMembers,
  notifySubscriptionPaymentFailure,
  recordVerifiedGasTankFundingEvent
} from "./repositories";
import {
  workspaceGasTanks,
  workspaceLedgerEntries,
  workspaceMemberships,
  workspaceNotifications,
  workspaceSubscriptions
} from "./schema";

function query(result: unknown) {
  const builder: Record<string, any> = {};
  builder.from = vi.fn(() => builder);
  builder.where = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function fakeDatabase(members: Array<{ userId: string }>) {
  const notifications: Array<Record<string, unknown>> = [];
  const keys = new Set<string>();
  const insertCalls: Array<{ table: unknown; values: unknown }> = [];
  const tx = {
    select: vi.fn(() => query(members)),
    insert: vi.fn((table: unknown) => {
      let values: unknown;
      const builder: Record<string, any> = {};
      builder.values = vi.fn((next: unknown) => {
        values = next;
        insertCalls.push({ table, values: next });
        return builder;
      });
      builder.onConflictDoNothing = vi.fn(() => builder);
      builder.returning = vi.fn(async () => {
        if (table !== workspaceNotifications) return [];
        const rows = Array.isArray(values)
          ? values as Array<Record<string, unknown>>
          : [values as Record<string, unknown>];
        const inserted: Array<{ id: string }> = [];
        for (const row of rows) {
          const key = `${row.workspaceId}:${row.eventKey}:${row.recipientKey}`;
          if (keys.has(key)) continue;
          keys.add(key);
          notifications.push(row);
          inserted.push({ id: `notification-${notifications.length}` });
        }
        return inserted;
      });
      return builder;
    })
  };
  const db = {
    select: tx.select,
    insert: tx.insert,
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
  };
  return { db: db as unknown as Database, tx, notifications, insertCalls };
}

describe("idempotent financial and recovery notifications", () => {
  it("notifies the payer and finance members once for failed transactions and intent mismatches", async () => {
    const fake = fakeDatabase([{ userId: "payer-user" }, { userId: "finance-user" }]);
    const now = new Date("2026-10-25T12:00:00.000Z");
    const failureInput = {
      workspaceId: "workspace-a",
      userId: "payer-user",
      signature: "failed-payment-signature",
      reason: "transaction_failed" as const,
      now
    };
    await expect(notifySubscriptionPaymentFailure(fake.db, failureInput)).resolves.toBe(2);
    await expect(notifySubscriptionPaymentFailure(fake.db, failureInput)).resolves.toBe(0);

    await expect(notifySubscriptionPaymentFailure(fake.db, {
      ...failureInput,
      signature: "mismatched-payment-signature",
      reason: "intent_mismatch"
    })).resolves.toBe(2);

    expect(fake.notifications).toHaveLength(4);
    expect(fake.notifications).toContainEqual(expect.objectContaining({
      workspaceId: "workspace-a",
      recipientKey: "payer-user",
      eventKey: "subscription-payment-failure:failed-payment-signature",
      title: "Subscription payment failed",
      destination: "/workspace/workspace-a/billing"
    }));
    expect(fake.notifications).toContainEqual(expect.objectContaining({
      recipientKey: "finance-user",
      eventKey: "subscription-payment-failure:failed-payment-signature",
      title: "Subscription payment failed"
    }));
    expect(fake.notifications).toContainEqual(expect.objectContaining({
      recipientKey: "payer-user",
      eventKey: "subscription-payment-failure:mismatched-payment-signature",
      title: "Subscription payment was not accepted",
      body: expect.stringContaining("did not match")
    }));
    expect(fake.notifications).toContainEqual(expect.objectContaining({
      recipientKey: "finance-user",
      eventKey: "subscription-payment-failure:mismatched-payment-signature",
      title: "Subscription payment was not accepted"
    }));
  });

  it("backfills missing finance notices on a replay while preserving one row per event and recipient", async () => {
    const fake = fakeDatabase([{ userId: "admin-a" }, { userId: "finance-a" }]);
    const notice = {
      workspaceId: "workspace-a",
      eventKey: "payroll-recovery:allocation-a",
      category: "Recovery & Offboarding",
      title: "Payroll allocation recovered",
      body: "A finalized recovery transaction was reconciled with the allocation's on-chain state.",
      destination: "/workspace/workspace-a/payroll/run-a",
      now: new Date("2026-10-25T12:00:00.000Z")
    };
    await expect(createWorkspaceNotificationForFinanceMembers(fake.db, notice)).resolves.toBe(2);
    await expect(createWorkspaceNotificationForFinanceMembers(fake.db, notice)).resolves.toBe(0);

    expect(fake.notifications).toHaveLength(2);
    expect(fake.notifications.map((row) => row.recipientKey)).toEqual(["admin-a", "finance-a"]);
    expect(fake.notifications.every((row) =>
      row.eventKey === notice.eventKey &&
      row.destination === notice.destination
    )).toBe(true);
  });
});


/** Collects the bound parameter values of a Drizzle condition so a fake can honour simple filters. */
function conditionParams(condition: unknown, out: unknown[] = []): unknown[] {
  if (!condition || typeof condition !== "object") return out;
  const node = condition as { queryChunks?: unknown[]; value?: unknown; constructor?: { name?: string } };
  if (node.constructor?.name === "Param") out.push(node.value);
  for (const chunk of node.queryChunks ?? []) conditionParams(chunk, out);
  return out;
}

function fundingFake(options: {
  subscription: { status: string; periodEnd: Date | null } | null;
}) {
  const notifications: Array<Record<string, unknown>> = [];
  const ledgerKeys = new Set<string>();
  const notificationKeys = new Set<string>();
  const ledgerRows: Array<Record<string, unknown>> = [];
  const members = [
    { userId: "admin-a", role: "organization_admin" },
    { userId: "finance-a", role: "finance_auditor" },
    { userId: "contributor-a", role: "contributor" }
  ];
  const tx = {
    select: vi.fn(() => {
      let table: unknown;
      let condition: unknown;
      const builder: Record<string, any> = {};
      builder.from = vi.fn((value: unknown) => { table = value; return builder; });
      builder.where = vi.fn((value: unknown) => { condition = value; return builder; });
      for (const method of ["for", "limit"]) builder[method] = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
        let rows: unknown[] = [];
        if (table === workspaceGasTanks) rows = [{ workspaceId: "workspace-a", address: "gas-tank-a" }];
        else if (table === workspaceSubscriptions) rows = options.subscription ? [options.subscription] : [];
        else if (table === workspaceMemberships) {
          const params = conditionParams(condition);
          rows = members
            .filter((member) => !params.includes("organization_admin") || member.role === "organization_admin")
            .filter((member) => !params.includes("finance_auditor") || member.role === "finance_auditor")
            .map((member) => ({ userId: member.userId }));
        } else if (table === workspaceLedgerEntries) rows = ledgerRows;
        return Promise.resolve(rows).then(resolve, reject);
      };
      return builder;
    }),
    insert: vi.fn((table: unknown) => {
      let values: unknown;
      const builder: Record<string, any> = {};
      builder.values = vi.fn((next: unknown) => { values = next; return builder; });
      builder.onConflictDoNothing = vi.fn(() => builder);
      builder.returning = vi.fn(async () => {
        if (table !== workspaceLedgerEntries) return [];
        const rows = Array.isArray(values)
          ? values as Array<Record<string, unknown>>
          : [values as Record<string, unknown>];
        const inserted: Array<{ id: string }> = [];
        for (const row of rows) {
          const key = String(row.workspaceId) + ":" + String(row.idempotencyKey);
          if (ledgerKeys.has(key)) continue;
          ledgerKeys.add(key);
          ledgerRows.push(row);
          inserted.push({ id: "ledger-" + ledgerRows.length });
        }
        return inserted;
      });
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
        if (table === workspaceNotifications) {
          const rows = Array.isArray(values)
            ? values as Array<Record<string, unknown>>
            : [values as Record<string, unknown>];
          for (const row of rows) {
            const key = String(row.workspaceId) + ":" + String(row.eventKey) + ":" + String(row.recipientKey);
            if (notificationKeys.has(key)) continue;
            notificationKeys.add(key);
            notifications.push(row);
          }
        }
        return Promise.resolve(undefined).then(resolve, reject);
      };
      return builder;
    }),
    update: vi.fn(() => {
      const builder: Record<string, any> = {};
      builder.set = vi.fn(() => builder);
      builder.where = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(undefined).then(resolve, reject);
      return builder;
    })
  };
  const db = {
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
  } as unknown as Database;
  return { db, tx, notifications, ledgerRows };
}

const boundary = new Date("2026-10-01T00:00:00.000Z");
const fundingInput = {
  workspaceId: "workspace-a",
  destination: "gas-tank-a",
  source: "contributor-wallet",
  signature: "funding-signature",
  amountLamports: "1000000",
  confirmedBalanceLamports: "9000000"
};

describe("Gas Tank funding notifications", () => {
  it("records an Active top-up once, notifies Organization Administrators only, and reuses it on replay", async () => {
    const fake = fundingFake({ subscription: { status: "active", periodEnd: new Date("2026-12-01T00:00:00.000Z") } });
    const input = { ...fundingInput, now: new Date("2026-10-25T12:00:00.000Z") };

    await expect(recordVerifiedGasTankFundingEvent(fake.db, input)).resolves.toEqual({
      status: "recorded", classification: "funding"
    });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, input)).resolves.toEqual({
      status: "duplicate", classification: "funding"
    });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, {
      ...input,
      amountLamports: "1000001",
      confirmedBalanceLamports: "9000001"
    })).resolves.toEqual({ status: "conflict" });

    expect(fake.ledgerRows).toHaveLength(1);
    expect(fake.ledgerRows[0]).toMatchObject({
      entryType: "gas_tank_funding",
      idempotencyKey: "gas-tank-funding:funding-signature"
    });
    expect(fake.notifications).toHaveLength(1);
    // Gas Tank funding outcomes are administration information: no Finance/Auditor or Contributor copy.
    expect(fake.notifications.map((notice) => notice.recipientKey)).toEqual(["admin-a"]);
    expect(fake.notifications[0]).toMatchObject({
      eventKey: "gas-tank-funding:funding-signature",
      title: "Gas Tank funded",
      destination: "/workspace/workspace-a/gas-tank",
      audience: "organization_admin"
    });
  });

  it("records SOL that finalized after the boundary as unsolicited inbound, never as a top-up", async () => {
    const fake = fundingFake({ subscription: { status: "archived", periodEnd: boundary } });
    const input = {
      ...fundingInput,
      blockTime: new Date("2026-10-05T00:00:00.000Z"),
      now: new Date("2026-10-05T00:01:00.000Z")
    };

    await expect(recordVerifiedGasTankFundingEvent(fake.db, input)).resolves.toEqual({
      status: "recorded", classification: "unsolicited_inbound"
    });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, input)).resolves.toEqual({
      status: "duplicate", classification: "unsolicited_inbound"
    });
    expect(fake.ledgerRows).toHaveLength(1);
    expect(fake.ledgerRows[0]).toMatchObject({
      entryType: "gas_tank_unsolicited_inbound",
      idempotencyKey: "gas-tank-unsolicited-inbound:funding-signature",
      metadata: expect.objectContaining({ classification: "unsolicited_inbound" })
    });
    expect(fake.notifications.map((notice) => notice.recipientKey)).toEqual(["admin-a"]);
    expect(fake.notifications[0]).toMatchObject({
      title: "Unsolicited inbound Gas Tank activity",
      audience: "organization_admin"
    });
    // The administrator is told it does not renew or fund the sponsor budget.
    expect(String(fake.notifications[0].body)).toMatch(/does not raise the frozen sponsor budget/);
    expect(String(fake.notifications[0].body)).toMatch(/does not renew/);
  });

  it("treats Archive inbound without a block time as unsolicited (fails closed)", async () => {
    const fake = fundingFake({ subscription: { status: "expired", periodEnd: boundary } });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, {
      ...fundingInput, now: new Date("2026-10-05T00:01:00.000Z")
    })).resolves.toEqual({ status: "recorded", classification: "unsolicited_inbound" });
  });

  it("treats a workspace that never activated as having no top-ups", async () => {
    const fake = fundingFake({ subscription: null });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, {
      ...fundingInput, now: new Date("2026-10-05T00:01:00.000Z")
    })).resolves.toEqual({ status: "recorded", classification: "unsolicited_inbound" });
  });

  it("still records a top-up that finalized before the boundary but was reconciled after it", async () => {
    const fake = fundingFake({ subscription: { status: "archived", periodEnd: boundary } });
    await expect(recordVerifiedGasTankFundingEvent(fake.db, {
      ...fundingInput,
      blockTime: new Date("2026-09-30T23:59:00.000Z"),
      now: new Date("2026-10-05T00:01:00.000Z")
    })).resolves.toEqual({ status: "recorded", classification: "funding" });
    expect(fake.ledgerRows[0]).toMatchObject({ entryType: "gas_tank_funding" });
  });

  it("keeps the first classification so a retry after expiry cannot count one transfer twice", async () => {
    const fake = fundingFake({ subscription: { status: "active", periodEnd: new Date("2026-12-01T00:00:00.000Z") } });
    await recordVerifiedGasTankFundingEvent(fake.db, { ...fundingInput, now: new Date("2026-10-25T12:00:00.000Z") });
    const archived = fundingFake({ subscription: { status: "archived", periodEnd: boundary } });
    // Same ledger state, workspace now archived: the retry reuses the funding record.
    archived.ledgerRows.push(...fake.ledgerRows);
    await expect(recordVerifiedGasTankFundingEvent(archived.db, {
      ...fundingInput, now: new Date("2026-12-05T00:00:00.000Z")
    })).resolves.toMatchObject({ classification: "funding" });
    expect(archived.ledgerRows.filter((row) => row.entryType === "gas_tank_unsolicited_inbound")).toHaveLength(0);
  });
});

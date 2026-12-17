import { readFileSync } from "node:fs";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  listUserNotifications,
  listWorkspaceNotifications,
  markAllUserNotificationsRead,
  markAllWorkspaceNotificationsRead,
  markUserNotificationRead,
  markWorkspaceNotificationRead,
  recordVerifiedPublicCashOutLedger,
  requestContributorOffboarding,
  resolveContributorNoticeRecipient
} from "./repositories";
import {
  contributorOffboarding,
  contributors,
  walletIdentities,
  workspaceLedgerEntries,
  workspaceMemberships,
  workspaceNotifications
} from "./schema";

/**
 * Payroll, claim, cash-out, recovery, departure and association-cleanup notices are routed by
 * workspace + the exact contributor association (+ allocation), never by wallet address. These
 * tests pin the shape of the SQL that does the routing and the read-time re-authorization, and
 * the producers that use them.
 */

const dialect = new PgDialect();
const render = (condition: unknown) => dialect.sqlToQuery(condition as never);

type RecordedSelect = {
  from?: unknown;
  joins: { table: unknown; on: unknown }[];
  where?: unknown;
};

function recordingSelect(rows: unknown[], recorded: RecordedSelect[]) {
  const query: RecordedSelect = { joins: [] };
  recorded.push(query);
  const builder: Record<string, any> = {};
  builder.from = vi.fn((table: unknown) => {
    query.from = table;
    return builder;
  });
  builder.innerJoin = vi.fn((table: unknown, on: unknown) => {
    query.joins.push({ table, on });
    return builder;
  });
  builder.where = vi.fn((condition: unknown) => {
    query.where = condition;
    return builder;
  });
  for (const method of ["orderBy", "limit", "for"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return builder;
}

type RecordedInsert = { table: unknown; value: unknown; conflict: unknown };

function recordingInsert(
  table: unknown,
  inserts: RecordedInsert[],
  returning: (table: unknown) => unknown[]
) {
  const record: RecordedInsert = { table, value: undefined, conflict: undefined };
  inserts.push(record);
  const builder: Record<string, any> = {};
  builder.values = vi.fn((value: unknown) => {
    record.value = value;
    return builder;
  });
  builder.onConflictDoNothing = vi.fn((config: unknown) => {
    record.conflict = config ?? true;
    return builder;
  });
  builder.returning = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(returning(table)).then(resolve, reject);
  return builder;
}

describe("contributor notice recipient resolution", () => {
  async function resolve(
    rows: unknown[],
    input: { workspaceId: string; contributorId: string; allocationId?: string | null }
  ) {
    const queries: RecordedSelect[] = [];
    const db = { select: vi.fn(() => recordingSelect(rows, queries)) } as unknown as Database;
    const recipient = await resolveContributorNoticeRecipient(db, input);
    expect(queries).toHaveLength(1);
    return { recipient, query: queries[0]! };
  }

  it("reads the exact association and its Contributor membership in that same workspace", async () => {
    const { recipient, query } = await resolve([{ userId: "user-a" }], {
      workspaceId: "workspace-a",
      contributorId: "contributor-a"
    });

    expect(recipient).toEqual({ userId: "user-a", contributorId: "contributor-a", allocationId: null });
    expect(query.from).toBe(contributors);
    expect(query.joins).toHaveLength(1);
    expect(query.joins[0]!.table).toBe(workspaceMemberships);

    const join = render(query.joins[0]!.on);
    expect(join.sql).toContain('"workspace_memberships"."workspace_id" = "contributors"."workspace_id"');
    expect(join.sql).toContain('"workspace_memberships"."user_id" = "contributors"."user_id"');
    expect(join.sql).toContain('"workspace_memberships"."role" = $1');
    expect(join.params).toEqual(["contributor"]);

    const where = render(query.where);
    expect(where.sql).toContain('"contributors"."id" = $1');
    expect(where.sql).toContain('"contributors"."workspace_id" = $2');
    expect(where.sql).toContain('"contributors"."role" = $3');
    expect(where.sql).toContain('"contributors"."lifecycle" <> $4');
    expect(where.params).toEqual(["contributor-a", "workspace-a", "contributor", "left"]);
    expect(where.sql).not.toContain("payroll_allocations");
  });

  it("binds a payroll notice to the allocation's own association in that workspace", async () => {
    const { recipient, query } = await resolve([{ userId: "user-a" }], {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      allocationId: "allocation-a"
    });

    expect(recipient).toEqual({
      userId: "user-a",
      contributorId: "contributor-a",
      allocationId: "allocation-a"
    });
    const where = render(query.where);
    expect(where.sql).toContain("exists (");
    expect(where.sql).toContain('"payroll_allocations"."id" = $5');
    expect(where.sql).toContain('"payroll_allocations"."workspace_id" = "contributors"."workspace_id"');
    expect(where.sql).toContain('"payroll_allocations"."contributor_id" = "contributors"."id"');
    expect(where.params).toEqual(["contributor-a", "workspace-a", "contributor", "left", "allocation-a"]);
  });

  it("returns nobody when no user currently holds the association", async () => {
    const { recipient } = await resolve([], {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      allocationId: "allocation-a"
    });
    expect(recipient).toBeNull();
  });

  it("never looks a recipient up by wallet address", async () => {
    const { query } = await resolve([], {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      allocationId: "allocation-a"
    });

    expect(query.from).not.toBe(walletIdentities);
    expect(query.joins.map((join) => join.table)).not.toContain(walletIdentities);
    for (const rendered of [render(query.joins[0]!.on), render(query.where)]) {
      expect(rendered.sql).not.toContain("wallet_identities");
      expect(rendered.sql).not.toContain("wallet_address");
    }
  });
});

describe("notification read paths re-authorize against the addressed association", () => {
  function guardedDatabase(conditions: unknown[]) {
    const select = () => {
      const builder: Record<string, any> = {};
      for (const method of ["from", "innerJoin", "orderBy", "limit", "for"]) {
        builder[method] = vi.fn(() => builder);
      }
      builder.where = vi.fn((condition: unknown) => {
        conditions.push(condition);
        return builder;
      });
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject);
      return builder;
    };
    const update = () => {
      const builder: Record<string, any> = {};
      builder.set = vi.fn(() => builder);
      builder.where = vi.fn((condition: unknown) => {
        conditions.push(condition);
        return builder;
      });
      builder.returning = vi.fn(() => builder);
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject);
      return builder;
    };
    const tx = { select: vi.fn(select), update: vi.fn(update) };
    return {
      ...tx,
      transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as unknown as Database;
  }

  const readPaths: [string, (db: Database) => Promise<unknown>][] = [
    ["listUserNotifications", (db) => listUserNotifications(db, "user-a")],
    [
      "markUserNotificationRead",
      (db) => markUserNotificationRead(db, { recipientKey: "user-a", notificationId: "notification-a" })
    ],
    ["markAllUserNotificationsRead", (db) => markAllUserNotificationsRead(db, { recipientKey: "user-a" })],
    [
      "listWorkspaceNotifications",
      (db) => listWorkspaceNotifications(db, { workspaceId: "workspace-a", recipientKey: "user-a" })
    ],
    [
      "markWorkspaceNotificationRead",
      (db) => markWorkspaceNotificationRead(db, {
        workspaceId: "workspace-a",
        recipientKey: "user-a",
        notificationId: "notification-a"
      })
    ],
    [
      "markAllWorkspaceNotificationsRead",
      (db) => markAllWorkspaceNotificationsRead(db, { workspaceId: "workspace-a", recipientKey: "user-a" })
    ]
  ];

  it.each(readPaths)(
    "%s reads a contributor notice only for the exact association it is addressed to",
    async (_name, run) => {
      const conditions: unknown[] = [];
      await run(guardedDatabase(conditions));
      const guarded = conditions
        .map(render)
        .filter((query) => query.sql.includes('"workspace_notifications"'));
      expect(guarded).toHaveLength(1);

      const { sql, params } = guarded[0]!;
      // The reader is the user the notice's association is linked to...
      expect(sql).toContain('"contributors"."user_id"::text = "workspace_notifications"."recipient_key"');
      // ...in the notice's own workspace...
      expect(sql).toContain('"contributors"."workspace_id" = "workspace_notifications"."workspace_id"');
      // ...and it is that exact association, not merely another one that user holds.
      expect(sql).toContain('"workspace_notifications"."contributor_id" is null');
      expect(sql).toContain('"contributors"."id" = "workspace_notifications"."contributor_id"');
      // A payroll notice stays readable only while its allocation still belongs to that association.
      expect(sql).toContain('"payroll_allocations"."id" = "workspace_notifications"."allocation_id"');
      expect(sql).toContain('"payroll_allocations"."workspace_id" = "workspace_notifications"."workspace_id"');
      expect(sql).toContain('"payroll_allocations"."contributor_id" = "contributors"."id"');
      // Administration audiences keep their role-bearing membership rules.
      expect(sql).toContain('"workspace_memberships"."user_id"::text = "workspace_notifications"."recipient_key"');
      expect(params).toEqual(expect.arrayContaining([
        "contributor_self",
        "organization_admin",
        "finance_visible",
        "finance_auditor"
      ]));
      expect(sql).not.toContain("wallet_identities");
    }
  );

  it("scopes the workspace feed to the requested workspace and the signed-in recipient", async () => {
    const conditions: unknown[] = [];
    await listWorkspaceNotifications(guardedDatabase(conditions), {
      workspaceId: "workspace-a",
      recipientKey: "user-a",
      unreadOnly: true
    });
    const query = render(conditions[0]);
    expect(query.sql).toContain('"workspace_notifications"."workspace_id" = $1');
    expect(query.sql).toContain('"workspace_notifications"."recipient_key" = $2');
    expect(query.sql).toContain('"workspace_notifications"."read_at" is null');
    expect(query.params.slice(0, 2)).toEqual(["workspace-a", "user-a"]);
  });
});

describe("contributor offboarding request notice routing", () => {
  const request = {
    workspaceId: "workspace-a",
    contributorId: "contributor-a",
    now: new Date("2026-10-26T12:00:00.000Z")
  };

  function harness(input: {
    contributor: Record<string, unknown> | null;
    offboardingInserted: boolean;
    holder: { userId: string } | null;
  }) {
    const selects: RecordedSelect[] = [];
    const inserts: RecordedInsert[] = [];
    const rows: unknown[][] = [
      input.contributor ? [input.contributor] : [],
      input.holder ? [input.holder] : []
    ];
    const tx = {
      select: vi.fn(() => recordingSelect(rows.shift() ?? [], selects)),
      insert: vi.fn((table: unknown) => recordingInsert(table, inserts, (target) => {
        if (target === contributorOffboarding) {
          return input.offboardingInserted ? [{ contributorId: request.contributorId }] : [];
        }
        return [{ id: "notification-a" }];
      }))
    };
    const db = {
      transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as unknown as Database;
    return { db, selects, inserts };
  }

  it("addresses the notice to the user the exact association is linked to, scoped to it", async () => {
    const fake = harness({
      contributor: { id: "contributor-a", lifecycle: "active" },
      offboardingInserted: true,
      holder: { userId: "contributor-user" }
    });

    await expect(requestContributorOffboarding(fake.db, request)).resolves.toEqual({
      status: "requested",
      notificationCreated: true
    });

    const notice = fake.inserts.find((insert) => insert.table === workspaceNotifications)!;
    expect(notice.value).toMatchObject({
      workspaceId: "workspace-a",
      recipientKey: "contributor-user",
      contributorId: "contributor-a",
      eventKey: "contributor-offboarding-request:contributor-a",
      audience: "contributor_self",
      destination: "/workspace/workspace-a/compensation"
    });
    expect(notice.conflict).toEqual({
      target: [
        workspaceNotifications.workspaceId,
        workspaceNotifications.eventKey,
        workspaceNotifications.recipientKey
      ]
    });

    // The recipient was resolved from this workspace's association, not from a wallet address.
    const recipientQuery = fake.selects[1]!;
    expect(recipientQuery.from).toBe(contributors);
    expect(recipientQuery.joins.map((join) => join.table)).toEqual([workspaceMemberships]);
    expect(render(recipientQuery.where).params).toEqual([
      "contributor-a",
      "workspace-a",
      "contributor",
      "left"
    ]);
    expect(fake.selects.map((query) => query.from)).not.toContain(walletIdentities);
  });

  it("requests the departure without a contributor notice when nobody holds the association", async () => {
    const fake = harness({
      contributor: { id: "contributor-a", lifecycle: "active" },
      offboardingInserted: true,
      holder: null
    });

    await expect(requestContributorOffboarding(fake.db, request)).resolves.toEqual({
      status: "requested",
      notificationCreated: false
    });
    expect(fake.inserts.map((insert) => insert.table)).toEqual([contributorOffboarding]);
  });

  it("does not notify again when the departure was already requested", async () => {
    const fake = harness({
      contributor: { id: "contributor-a", lifecycle: "active" },
      offboardingInserted: false,
      holder: { userId: "contributor-user" }
    });

    await expect(requestContributorOffboarding(fake.db, request)).resolves.toEqual({
      status: "already_requested",
      notificationCreated: false
    });
    expect(fake.selects).toHaveLength(1);
    expect(fake.inserts.map((insert) => insert.table)).toEqual([contributorOffboarding]);
  });

  it("does nothing for an association of another workspace or one that has already left", async () => {
    const missing = harness({ contributor: null, offboardingInserted: true, holder: null });
    await expect(requestContributorOffboarding(missing.db, request)).resolves.toEqual({
      status: "not_found",
      notificationCreated: false
    });
    expect(missing.inserts).toEqual([]);

    const left = harness({
      contributor: { id: "contributor-a", lifecycle: "left" },
      offboardingInserted: true,
      holder: { userId: "contributor-user" }
    });
    await expect(requestContributorOffboarding(left.db, request)).resolves.toEqual({
      status: "already_left",
      notificationCreated: false
    });
    expect(left.inserts).toEqual([]);
  });
});

describe("verified cash-out notice routing", () => {
  const cashOut = {
    workspaceId: "workspace-a",
    contributorId: "contributor-a",
    contributorWalletAddress: "Wallet1111111111111111111111111111111111",
    kind: "confidential_withdrawal" as const,
    signature: "5".repeat(88),
    amountBaseUnits: "1250000",
    mint: "wrapped-usdc-mint",
    sourceTokenAccount: "contributor-confidential-account",
    destinationTokenAccount: "contributor-confidential-account",
    feePayerAddress: "WorkspaceGasTank1111111111111111111111111111",
    feePayerKind: "workspace_gas_tank" as const,
    now: new Date("2026-10-25T16:00:00.000Z")
  };
  const eventKey = `public-cash-out:confidential_withdrawal:${cashOut.signature}`;

  function harness(holder: { userId: string } | null) {
    const selects: RecordedSelect[] = [];
    const inserts: RecordedInsert[] = [];
    const rows: unknown[][] = [
      [{
        id: "contributor-a",
        identityWalletAddress: cashOut.contributorWalletAddress,
        lifecycle: "active"
      }],
      holder ? [holder] : [],
      [{ userId: "finance-user" }]
    ];
    const tx = {
      select: vi.fn(() => recordingSelect(rows.shift() ?? [], selects)),
      insert: vi.fn((table: unknown) => recordingInsert(table, inserts, () => [{ id: "entry-1" }]))
    };
    const db = {
      transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as unknown as Database;
    return { db, selects, inserts };
  }

  function notices(inserts: RecordedInsert[]) {
    return inserts
      .filter((insert) => insert.table === workspaceNotifications)
      .flatMap((insert) => Array.isArray(insert.value) ? insert.value : [insert.value]) as
      Record<string, unknown>[];
  }

  it("notifies the user the contributor association is linked to and scopes the notice to it", async () => {
    const fake = harness({ userId: "contributor-user" });
    await expect(recordVerifiedPublicCashOutLedger(fake.db, cashOut)).resolves.toEqual({ status: "finalized" });

    expect(notices(fake.inserts)).toContainEqual(expect.objectContaining({
      workspaceId: "workspace-a",
      recipientKey: "contributor-user",
      contributorId: "contributor-a",
      eventKey,
      audience: "contributor_self"
    }));
    // The contributor's notice is never scoped to a payroll allocation: a cash-out is not one.
    const contributorNotice = notices(fake.inserts).find((notice) => notice.audience === "contributor_self")!;
    expect(contributorNotice.allocationId).toBeUndefined();
    expect(notices(fake.inserts)).toContainEqual(expect.objectContaining({
      recipientKey: "finance-user",
      audience: "finance_visible"
    }));
  });

  it("finds that recipient through the association, never through a wallet identity", async () => {
    const fake = harness({ userId: "contributor-user" });
    await recordVerifiedPublicCashOutLedger(fake.db, cashOut);

    // contributor, recipient, finance members - the wallet is only compared with the contributor row.
    expect(fake.selects.map((query) => query.from)).toEqual([
      contributors,
      contributors,
      workspaceMemberships
    ]);
    expect(fake.selects.map((query) => query.from)).not.toContain(walletIdentities);
    expect(render(fake.selects[1]!.where).params).toEqual([
      "contributor-a",
      "workspace-a",
      "contributor",
      "left"
    ]);
  });

  it("records the cash-out and notifies finance, but not a stranger, when nobody holds the association", async () => {
    const fake = harness(null);
    await expect(recordVerifiedPublicCashOutLedger(fake.db, cashOut)).resolves.toEqual({ status: "finalized" });

    expect(fake.inserts.some((insert) => insert.table === workspaceLedgerEntries)).toBe(true);
    expect(notices(fake.inserts).map((notice) => notice.audience)).toEqual(["finance_visible"]);
  });

  it("keeps the notice idempotent so a replayed verification never creates a second row", async () => {
    const fake = harness({ userId: "contributor-user" });
    await recordVerifiedPublicCashOutLedger(fake.db, cashOut);

    const noticeInserts = fake.inserts.filter((insert) => insert.table === workspaceNotifications);
    expect(noticeInserts).toHaveLength(2);
    for (const insert of noticeInserts) {
      expect(insert.conflict).toEqual({
        target: [
          workspaceNotifications.workspaceId,
          workspaceNotifications.eventKey,
          workspaceNotifications.recipientKey
        ]
      });
    }
  });
});

describe("every contributor-addressed notice producer", () => {
  const source = readFileSync(new URL("./repositories.ts", import.meta.url), "utf8");
  // Top-level function declarations only: nested helpers are indented.
  const producers = source
    .split(/\n(?=(?:export )?(?:async )?function )/)
    .filter((chunk) => chunk.includes('audience: "contributor_self"'))
    .map((chunk) => ({
      name: /^(?:export )?(?:async )?function (\w+)/.exec(chunk)?.[1] ?? "(unknown)",
      body: chunk
    }));

  it("is the complete, known set", () => {
    expect(producers.map((producer) => producer.name).sort()).toEqual([
      "cleanupEligibleContributorAssociations",
      "completeContributorOffboarding",
      "recordPayrollRecovery",
      "recordVerifiedPayrollClaimFinalizationEvent",
      "recordVerifiedPayrollClaimSettlement",
      "recordVerifiedPublicCashOutLedger",
      "requestContributorOffboarding"
    ]);
  });

  it.each(producers.map((producer) => [producer.name, producer.body] as const))(
    "%s never reads a wallet identity to find its recipient",
    (_name, body) => {
      expect(body).not.toContain("walletIdentities");
      expect(body).not.toContain("identityWalletAddress: walletIdentities");
    }
  );

  it.each(
    producers
      .filter((producer) => producer.name !== "completeContributorOffboarding")
      .map((producer) => [producer.name, producer.body] as const)
  )("%s resolves its recipient from the exact association", (_name, body) => {
    expect(body).toContain("resolveContributorNoticeRecipient(");
    // The row stores the association it was addressed to, so the read guard can match it.
    expect(body).toMatch(/contributorId:\s*(?:\w+Recipient|recipient|noticeRecipient|affectedRecipient)\.contributorId/);
  });

  it("addresses a departure notice only to the authenticated user the association is linked to", () => {
    const departure = producers.find((producer) => producer.name === "completeContributorOffboarding")!;
    expect(departure.body).toContain("linkedUserId");
    expect(departure.body).toContain("recipientKey: input.userId");
    expect(departure.body).toContain("contributorId: input.contributorId");
  });
});

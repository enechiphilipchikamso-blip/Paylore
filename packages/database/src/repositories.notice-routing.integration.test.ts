/**
 * Opt-in integration test: the notice-routing repositories against a real Postgres.
 *
 * The fake-builder tests next to this file pin the shape of the SQL; this one runs it, so the
 * semantics (joins, `exists` guards, partial unique index, ON CONFLICT idempotency, cascades,
 * row locks) are proven rather than assumed.
 *
 * It is skipped unless PAYLORE_TEST_DATABASE_URL is set. The database must be disposable (its
 * name has to contain "test", "scratch" or "integration") and already migrated:
 *
 *   createdb paylore_integration_test
 *   DATABASE_URL=postgres://.../paylore_integration_test pnpm db:migrate
 *   PAYLORE_TEST_DATABASE_URL=postgres://.../paylore_integration_test \
 *     pnpm --filter @paylore/web exec vitest run ../../packages/database/src/repositories.notice-routing.integration.test.ts
 *
 * Every row it writes uses fresh identifiers, so it can run repeatedly against the same database.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "./client";
import {
  acceptContributorInvitation,
  completeContributorOffboarding,
  listUserNotifications,
  listWorkspaceNotifications,
  markAllUserNotificationsRead,
  markUserNotificationRead,
  markWorkspaceNotificationRead,
  recordPayrollRecovery,
  recordVerifiedPayrollClaimFinalizationEvent,
  recordVerifiedPayrollClaimSettlement,
  recordVerifiedPublicCashOutLedger,
  requestContributorOffboarding,
  resolveContributorNoticeRecipient
} from "./repositories";
import {
  contributorInvitations,
  contributors,
  payrollAllocations,
  payrollClaimEscrows,
  payrollRuns,
  users,
  walletIdentities,
  workspaceMemberships,
  workspaceNotifications,
  workspaces
} from "./schema";

const url = process.env.PAYLORE_TEST_DATABASE_URL;
if (url) {
  const databaseName = new URL(url).pathname.replace(/^\//, "");
  if (!/(^|[_-])(test|scratch|integration)([_-]|$)/i.test(databaseName)) {
    throw new Error(
      "PAYLORE_TEST_DATABASE_URL must point at a disposable database whose name contains test, scratch or integration."
    );
  }
}

const tag = randomBytes(4).toString("hex");
const base58 = (bytes: number) => randomBytes(bytes).toString("hex").replace(/0/g, "A");
const newSignature = () => base58(44);

type TestUser = { id: string; wallet: string };
type TestAllocation = {
  id: string;
  runId: string;
  workspaceId: string;
  claimAddress: string;
  creationSignature: string;
  settlementSignature: string;
};

describe.skipIf(!url)("contributor notice routing on a real Postgres", () => {
  let db: Database;
  let closeClient: () => Promise<void>;
  let secondDb: Database;
  let closeSecondClient: () => Promise<void>;
  const workspaceIds: string[] = [];

  beforeAll(() => {
    const first = createDatabase(url!);
    db = first.db;
    closeClient = () => first.client.end({ timeout: 5 });
    const second = createDatabase(url!);
    secondDb = second.db;
    closeSecondClient = () => second.client.end({ timeout: 5 });
  });

  afterAll(async () => {
    await closeClient();
    await closeSecondClient();
  });

  async function newUser(label: string): Promise<TestUser> {
    const [row] = await db.insert(users).values({}).returning({ id: users.id });
    const wallet = `wallet-${label}-${tag}-${randomUUID().slice(0, 8)}`;
    await db.insert(walletIdentities).values({ userId: row!.id, address: wallet });
    return { id: row!.id, wallet };
  }

  async function newWorkspace(label: string) {
    const admin = await newUser(`${label}-admin`);
    const finance = await newUser(`${label}-finance`);
    const [row] = await db
      .insert(workspaces)
      .values({ name: `${label} ${tag}`, createdByUserId: admin.id })
      .returning({ id: workspaces.id });
    await db.insert(workspaceMemberships).values([
      { workspaceId: row!.id, userId: admin.id, role: "organization_admin" },
      { workspaceId: row!.id, userId: finance.id, role: "finance_auditor" }
    ]);
    workspaceIds.push(row!.id);
    return { id: row!.id, admin, finance };
  }

  async function newContributor(
    workspaceId: string,
    label: string,
    options: { user?: TestUser; linked?: boolean; membership?: boolean; lifecycle?: "invited" | "active" | "left" } = {}
  ) {
    const user = options.user ?? (await newUser(label));
    const [row] = await db
      .insert(contributors)
      .values({
        workspaceId,
        displayName: label,
        identityWalletAddress: user.wallet,
        effectivePayoutAddress: user.wallet,
        role: "contributor",
        lifecycle: options.lifecycle ?? "active",
        onboardingStatus: options.lifecycle === "invited" ? "pending" : "complete",
        userId: options.linked === false ? null : user.id
      })
      .returning({ id: contributors.id });
    if (options.membership !== false) {
      await db.insert(workspaceMemberships).values({ workspaceId, userId: user.id, role: "contributor" });
    }
    return { id: row!.id, user };
  }

  async function newAllocation(input: {
    workspaceId: string;
    createdByUserId: string;
    contributorId: string;
    status?: "settlement_pending" | "recovery_pending";
  }): Promise<TestAllocation> {
    const [run] = await db
      .insert(payrollRuns)
      .values({
        workspaceId: input.workspaceId,
        createdByUserId: input.createdByUserId,
        idempotencyKey: randomUUID(),
        importDigest: randomUUID(),
        totalAmountBaseUnits: "50"
      })
      .returning({ id: payrollRuns.id });
    const claimAddress = `claim-${randomUUID()}`;
    const creationSignature = newSignature();
    const settlementSignature = newSignature();
    const [row] = await db
      .insert(payrollAllocations)
      .values({
        workspaceId: input.workspaceId,
        payrollRunId: run!.id,
        contributorId: input.contributorId,
        amountBaseUnits: "50",
        claimId: randomUUID(),
        claimAddress,
        status: input.status ?? "settlement_pending",
        transactionSignature: creationSignature,
        settlementSignature
      })
      .returning({ id: payrollAllocations.id });
    return {
      id: row!.id,
      runId: run!.id,
      workspaceId: input.workspaceId,
      claimAddress,
      creationSignature,
      settlementSignature
    };
  }

  const settlementInput = (allocation: TestAllocation, contributorUserId: string) => ({
    workspaceId: allocation.workspaceId,
    runId: allocation.runId,
    allocationId: allocation.id,
    contributorUserId,
    claimAddress: allocation.claimAddress,
    claimCreationSignature: allocation.creationSignature,
    settlementSignature: allocation.settlementSignature,
    sourceTokenAccount: "source-token-account",
    destinationTokenAccount: "destination-token-account",
    mint: "mint",
    programId: "program",
    authorityAddress: "authority",
    sourceAvailableBefore: "100",
    sourceAvailableAfter: "50"
  });
  const settle = (allocation: TestAllocation, contributorUserId: string, client: Database = db) =>
    recordVerifiedPayrollClaimSettlement(client, settlementInput(allocation, contributorUserId));
  const finalize = (allocation: TestAllocation) =>
    recordVerifiedPayrollClaimFinalizationEvent(db, {
      workspaceId: allocation.workspaceId,
      runId: allocation.runId,
      allocationId: allocation.id,
      claimAddress: allocation.claimAddress,
      claimCreationSignature: allocation.creationSignature,
      settlementSignature: allocation.settlementSignature,
      authorityAddress: "authority",
      signature: newSignature()
    });

  const noticesFor = (eventKey: string) =>
    db.select().from(workspaceNotifications).where(eq(workspaceNotifications.eventKey, eventKey));
  const contributorRows = <Row extends { audience: string }>(rows: Row[]) =>
    rows.filter((row) => row.audience === "contributor_self");
  const financeRows = <Row extends { audience: string }>(rows: Row[]) =>
    rows.filter((row) => row.audience === "finance_visible");

  async function expectConstraintViolation(promise: Promise<unknown>, constraint: string) {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught as { cause?: { code?: string; constraint_name?: string } }
    );
    expect(error?.cause?.code).toBe("23505");
    expect(error?.cause?.constraint_name).toBe(constraint);
  }

  it("routes a payroll notice by workspace and association when one wallet belongs to two workspaces", async () => {
    const a = await newWorkspace("shared-a");
    const b = await newWorkspace("shared-b");
    const shared = await newUser("shared");
    const inA = await newContributor(a.id, "shared in A", { user: shared });
    const inB = await newContributor(b.id, "shared in B", { user: shared });
    const allocationA = await newAllocation({ workspaceId: a.id, createdByUserId: a.admin.id, contributorId: inA.id });
    const allocationB = await newAllocation({ workspaceId: b.id, createdByUserId: b.admin.id, contributorId: inB.id });

    await expect(settle(allocationA, shared.id)).resolves.toMatchObject({ status: "claimed" });

    const settledA = await noticesFor(`payroll-settlement:${allocationA.id}`);
    expect(contributorRows(settledA)).toEqual([
      expect.objectContaining({
        workspaceId: a.id,
        recipientKey: shared.id,
        contributorId: inA.id,
        allocationId: allocationA.id,
        destination: `/workspace/${a.id}/compensation`
      })
    ]);
    expect(financeRows(settledA).map((row) => row.recipientKey).sort()).toEqual([a.admin.id, a.finance.id].sort());
    expect(financeRows(settledA).every((row) => row.contributorId === null && row.allocationId === allocationA.id))
      .toBe(true);

    // Workspace B has nothing about workspace A's allocation, for the shared wallet's user or anyone.
    expect(await listWorkspaceNotifications(db, { workspaceId: b.id, recipientKey: shared.id })).toEqual([]);
    expect((await listWorkspaceNotifications(db, { workspaceId: a.id, recipientKey: shared.id })).map((row) => row.id))
      .toEqual(contributorRows(settledA).map((row) => row.id));

    await expect(settle(allocationB, shared.id)).resolves.toMatchObject({ status: "claimed" });
    const settledB = await noticesFor(`payroll-settlement:${allocationB.id}`);
    expect(contributorRows(settledB)).toEqual([
      expect.objectContaining({ workspaceId: b.id, recipientKey: shared.id, contributorId: inB.id, allocationId: allocationB.id })
    ]);
    expect((await listUserNotifications(db, shared.id)).map((row) => row.workspaceId).sort()).toEqual([a.id, b.id].sort());
  });

  it("notifies only the allocation's own contributor, and hides a notice that reached anyone else", async () => {
    const workspace = await newWorkspace("beneficiary");
    const beneficiary = await newContributor(workspace.id, "named beneficiary");
    const colleague = await newContributor(workspace.id, "colleague");
    const allocation = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: beneficiary.id
    });

    await expect(settle(allocation, beneficiary.user.id)).resolves.toMatchObject({ status: "claimed" });
    const [notice] = contributorRows(await noticesFor(`payroll-settlement:${allocation.id}`));
    expect(notice).toMatchObject({ recipientKey: beneficiary.user.id, contributorId: beneficiary.id });
    expect(await listUserNotifications(db, colleague.user.id)).toEqual([]);

    // The colleague cannot read, mark or count the beneficiary's notice even by its id.
    expect(await markUserNotificationRead(db, { recipientKey: colleague.user.id, notificationId: notice!.id })).toBeNull();
    expect(await markWorkspaceNotificationRead(db, {
      workspaceId: workspace.id,
      recipientKey: colleague.user.id,
      notificationId: notice!.id
    })).toBeNull();

    // Older code addressed this notice to the colleague (the wrong association). It is stored, but invisible.
    const [misAddressed] = await db
      .insert(workspaceNotifications)
      .values({
        workspaceId: workspace.id,
        recipientKey: colleague.user.id,
        contributorId: beneficiary.id,
        allocationId: allocation.id,
        eventKey: `legacy-mis-addressed:${allocation.id}`,
        category: "Payroll & Claims",
        title: "Mis-addressed",
        body: "b",
        audience: "contributor_self"
      })
      .returning({ id: workspaceNotifications.id });
    expect(await listUserNotifications(db, colleague.user.id)).toEqual([]);
    expect(await listWorkspaceNotifications(db, { workspaceId: workspace.id, recipientKey: colleague.user.id })).toEqual([]);
    expect(await markUserNotificationRead(db, { recipientKey: colleague.user.id, notificationId: misAddressed!.id })).toBeNull();
    expect(await markAllUserNotificationsRead(db, { recipientKey: colleague.user.id })).toBe(0);
    const [stillUnread] = await db
      .select({ readAt: workspaceNotifications.readAt })
      .from(workspaceNotifications)
      .where(eq(workspaceNotifications.id, misAddressed!.id));
    expect(stillUnread!.readAt).toBeNull();
  });

  it("follows the allocation when it is transferred before the notice, and hides the old notice afterwards", async () => {
    const workspace = await newWorkspace("transfer");
    const original = await newContributor(workspace.id, "original holder");
    const successor = await newContributor(workspace.id, "successor");

    // Transferred before settlement: the notice goes to whoever holds the allocation now.
    const transferred = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: original.id
    });
    await db.update(payrollAllocations).set({ contributorId: successor.id }).where(eq(payrollAllocations.id, transferred.id));
    await expect(settle(transferred, successor.user.id)).resolves.toMatchObject({ status: "claimed" });
    expect(contributorRows(await noticesFor(`payroll-settlement:${transferred.id}`)).map((row) => row.recipientKey))
      .toEqual([successor.user.id]);
    expect(await listUserNotifications(db, original.user.id)).toEqual([]);
    // The old holder is not told even if the signed-in user named in the request is the old holder.
    const second = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: successor.id
    });
    await expect(settle(second, original.user.id)).resolves.toMatchObject({ status: "claimed" });
    expect(contributorRows(await noticesFor(`payroll-settlement:${second.id}`))).toEqual([]);

    // Transferred after the notice: the original holder's notice stops being readable by them.
    const late = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: original.id
    });
    await expect(settle(late, original.user.id)).resolves.toMatchObject({ status: "claimed" });
    const [lateNotice] = await listUserNotifications(db, original.user.id);
    expect(lateNotice).toBeDefined();
    await db.update(payrollAllocations).set({ contributorId: successor.id }).where(eq(payrollAllocations.id, late.id));
    expect(await listUserNotifications(db, original.user.id)).toEqual([]);
    expect(await markUserNotificationRead(db, { recipientKey: original.user.id, notificationId: lateNotice!.id })).toBeNull();
  });

  it("removes an allocation's notices with the allocation", async () => {
    const workspace = await newWorkspace("void");
    const holder = await newContributor(workspace.id, "holder");
    const allocation = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: holder.id
    });
    await settle(allocation, holder.user.id);
    expect(await noticesFor(`payroll-settlement:${allocation.id}`)).not.toHaveLength(0);
    await db.delete(payrollAllocations).where(eq(payrollAllocations.id, allocation.id));
    expect(await noticesFor(`payroll-settlement:${allocation.id}`)).toEqual([]);
  });

  it("applies a role change and a removed membership at once, in both directions", async () => {
    const workspace = await newWorkspace("roles");
    const person = await newContributor(workspace.id, "promoted");
    const settleNew = async () => {
      const allocation = await newAllocation({
        workspaceId: workspace.id,
        createdByUserId: workspace.admin.id,
        contributorId: person.id
      });
      await settle(allocation, person.user.id);
      return noticesFor(`payroll-settlement:${allocation.id}`);
    };

    const before = await settleNew();
    expect(contributorRows(before).map((row) => row.recipientKey)).toEqual([person.user.id]);

    // Promoted to finance auditor: no longer a Contributor member, so no contributor notice. They now
    // receive the finance notice like any finance auditor, and keep reading their own earlier notice.
    await db.update(workspaceMemberships).set({ role: "finance_auditor" })
      .where(and(eq(workspaceMemberships.workspaceId, workspace.id), eq(workspaceMemberships.userId, person.user.id)));
    const promoted = await settleNew();
    expect(contributorRows(promoted)).toEqual([]);
    expect(financeRows(promoted).map((row) => row.recipientKey)).toContain(person.user.id);
    const visibleWhilePromoted = (await listWorkspaceNotifications(db, { workspaceId: workspace.id, recipientKey: person.user.id }))
      .map((row) => row.eventKey);
    expect(visibleWhilePromoted).toEqual(expect.arrayContaining([
      contributorRows(before)[0]!.eventKey,
      financeRows(promoted)[0]!.eventKey
    ]));

    // Back to Contributor: contributor notices resume, and the finance notice stops being readable.
    await db.update(workspaceMemberships).set({ role: "contributor" })
      .where(and(eq(workspaceMemberships.workspaceId, workspace.id), eq(workspaceMemberships.userId, person.user.id)));
    const demoted = await settleNew();
    expect(contributorRows(demoted).map((row) => row.recipientKey)).toEqual([person.user.id]);
    expect((await listWorkspaceNotifications(db, { workspaceId: workspace.id, recipientKey: person.user.id }))
      .map((row) => row.eventKey)).not.toContain(financeRows(promoted)[0]!.eventKey);

    // Membership removed (association not left): nothing new, earlier own notices stay readable.
    await db.delete(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspace.id), eq(workspaceMemberships.userId, person.user.id)));
    const removed = await settleNew();
    expect(contributorRows(removed)).toEqual([]);
    expect(await resolveContributorNoticeRecipient(db, { workspaceId: workspace.id, contributorId: person.id })).toBeNull();
    expect((await listUserNotifications(db, person.user.id)).map((row) => row.workspaceId)).toEqual(
      expect.arrayContaining([workspace.id])
    );
  });

  it("creates no second row for a replayed, duplicated, reordered or racing webhook", async () => {
    const workspace = await newWorkspace("webhooks");
    const holder = await newContributor(workspace.id, "holder");
    const allocation = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: holder.id
    });
    const finalizationKey = `payroll-claim-finalization:${allocation.id}`;

    // Reordered: finalization arrives before the settlement it depends on.
    await expect(finalize(allocation)).resolves.toEqual({ status: "not_reconciled" });
    expect(await noticesFor(finalizationKey)).toEqual([]);

    // Racing: two workers verify the same settlement at the same time from separate connections.
    const results = await Promise.all([
      settle(allocation, holder.user.id, db),
      settle(allocation, holder.user.id, secondDb)
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["claimed", "duplicate"]);
    const settlementKey = `payroll-settlement:${allocation.id}`;
    expect(contributorRows(await noticesFor(settlementKey))).toHaveLength(1);
    expect(financeRows(await noticesFor(settlementKey))).toHaveLength(2);

    // Duplicated and replayed finalization.
    await expect(finalize(allocation)).resolves.toMatchObject({ status: "finalized" });
    const afterFirst = await noticesFor(finalizationKey);
    expect(contributorRows(afterFirst)).toHaveLength(1);
    expect(financeRows(afterFirst)).toHaveLength(2);
    // The replay carries a different transaction signature than the recorded one: a conflict, not a second row.
    await expect(finalize(allocation)).resolves.toMatchObject({ status: "conflict" });
    expect(await noticesFor(finalizationKey)).toHaveLength(afterFirst.length);
    await expect(settle(allocation, holder.user.id)).resolves.toMatchObject({ status: "duplicate" });
    expect(await noticesFor(settlementKey)).toHaveLength(3);
  });

  it("keeps unread counts and mark-all to what the reader may read", async () => {
    const workspace = await newWorkspace("unread");
    const reader = await newContributor(workspace.id, "reader");
    const other = await newContributor(workspace.id, "other");
    for (const contributor of [reader, other]) {
      const allocation = await newAllocation({
        workspaceId: workspace.id,
        createdByUserId: workspace.admin.id,
        contributorId: contributor.id
      });
      await settle(allocation, contributor.user.id);
    }
    await db.insert(workspaceNotifications).values({
      workspaceId: workspace.id,
      recipientKey: reader.user.id,
      contributorId: other.id,
      eventKey: `legacy-mis-addressed:${randomUUID()}`,
      category: "Payroll & Claims",
      title: "Mis-addressed",
      body: "b",
      audience: "contributor_self"
    });

    const unread = (await listUserNotifications(db, reader.user.id)).filter((row) => row.readAt === null);
    expect(unread).toHaveLength(1);
    expect(await markAllUserNotificationsRead(db, { recipientKey: reader.user.id })).toBe(1);
    expect((await listUserNotifications(db, reader.user.id)).filter((row) => row.readAt === null)).toEqual([]);
    // The hidden row was neither read nor counted.
    const [hidden] = await db.select({ readAt: workspaceNotifications.readAt }).from(workspaceNotifications)
      .where(and(eq(workspaceNotifications.recipientKey, reader.user.id), eq(workspaceNotifications.title, "Mis-addressed")));
    expect(hidden!.readAt).toBeNull();
  });

  it("restores unclaimed payroll and tells only the allocation's own association", async () => {
    const workspace = await newWorkspace("recovery");
    const holder = await newContributor(workspace.id, "holder");
    const bystander = await newContributor(workspace.id, "bystander");
    const allocation = await newAllocation({
      workspaceId: workspace.id,
      createdByUserId: workspace.admin.id,
      contributorId: holder.id,
      status: "recovery_pending"
    });
    const recoverySignature = newSignature();
    await db.insert(payrollClaimEscrows).values({
      allocationId: allocation.id,
      workspaceId: workspace.id,
      payrollRunId: allocation.runId,
      claimId: randomUUID(),
      tokenAccountAddress: `escrow-${randomUUID()}`,
      status: "recovery_pending",
      recoverySignature
    });

    const recover = () => recordPayrollRecovery(db, {
      workspaceId: workspace.id,
      runId: allocation.runId,
      allocationId: allocation.id,
      actorUserId: workspace.admin.id,
      reason: "unclaimed",
      reasonNote: null,
      signature: recoverySignature,
      claimAddress: allocation.claimAddress,
      sourceAvailableBefore: "100",
      sourceAvailableAfter: "50",
      reserveAvailableBefore: "0",
      reserveAvailableAfter: "50"
    });
    await expect(recover()).resolves.toMatchObject({ status: "recovered" });
    const rows = await noticesFor(`payroll-recovery:${allocation.id}`);
    expect(contributorRows(rows)).toEqual([
      expect.objectContaining({ recipientKey: holder.user.id, contributorId: holder.id, allocationId: allocation.id })
    ]);
    expect(await listUserNotifications(db, bystander.user.id)).toEqual([]);
    await expect(recover()).resolves.toMatchObject({ status: "duplicate" });
    expect(await noticesFor(`payroll-recovery:${allocation.id}`)).toHaveLength(rows.length);
  });

  it("scopes a cash-out notice to the workspace's own association for a wallet shared across workspaces", async () => {
    const a = await newWorkspace("cash-a");
    const b = await newWorkspace("cash-b");
    const shared = await newUser("cash-shared");
    const inA = await newContributor(a.id, "cash in A", { user: shared });
    const inB = await newContributor(b.id, "cash in B", { user: shared });
    const signature = newSignature();
    const cashOut = (workspaceId: string, contributorId: string) => recordVerifiedPublicCashOutLedger(db, {
      workspaceId,
      contributorId,
      contributorWalletAddress: shared.wallet,
      kind: "confidential_withdrawal",
      signature,
      amountBaseUnits: "1250000",
      mint: "mint",
      sourceTokenAccount: "source",
      destinationTokenAccount: "destination",
      feePayerAddress: "gas-tank",
      feePayerKind: "workspace_gas_tank"
    });

    await expect(cashOut(a.id, inA.id)).resolves.toEqual({ status: "finalized" });
    await expect(cashOut(a.id, inA.id)).resolves.toEqual({ status: "duplicate" });
    // A contributor id from another workspace never matches, so nothing is written for it.
    await expect(cashOut(b.id, inA.id)).resolves.toEqual({ status: "not_found" });
    const key = `public-cash-out:confidential_withdrawal:${signature}`;
    const rows = await noticesFor(key);
    expect(contributorRows(rows)).toEqual([
      expect.objectContaining({ workspaceId: a.id, recipientKey: shared.id, contributorId: inA.id, allocationId: null })
    ]);
    expect(await listWorkspaceNotifications(db, { workspaceId: b.id, recipientKey: shared.id })).toEqual([]);
    await expect(cashOut(b.id, inB.id)).resolves.toEqual({ status: "finalized" });
    expect(contributorRows(await noticesFor(key)).map((row) => row.workspaceId).sort()).toEqual([a.id, b.id].sort());
  });

  it("routes offboarding notices through the linked association, and keeps the departure notice readable", async () => {
    const workspace = await newWorkspace("offboarding");
    const leaving = await newContributor(workspace.id, "leaving");
    const staying = await newContributor(workspace.id, "staying");

    await expect(requestContributorOffboarding(db, { workspaceId: workspace.id, contributorId: leaving.id }))
      .resolves.toEqual({ status: "requested", notificationCreated: true });
    await expect(requestContributorOffboarding(db, { workspaceId: workspace.id, contributorId: leaving.id }))
      .resolves.toEqual({ status: "already_requested", notificationCreated: false });
    const requestRows = await noticesFor(`contributor-offboarding-request:${leaving.id}`);
    expect(requestRows).toEqual([
      expect.objectContaining({ recipientKey: leaving.user.id, contributorId: leaving.id, audience: "contributor_self" })
    ]);
    expect(await listUserNotifications(db, staying.user.id)).toEqual([]);

    await expect(completeContributorOffboarding(db, {
      workspaceId: workspace.id,
      contributorId: leaving.id,
      userId: staying.user.id,
      walletAddress: leaving.user.wallet,
      closeTransactionSignature: null
    })).resolves.toBe("not_found");
    await expect(completeContributorOffboarding(db, {
      workspaceId: workspace.id,
      contributorId: leaving.id,
      userId: leaving.user.id,
      walletAddress: leaving.user.wallet,
      closeTransactionSignature: null
    })).resolves.toBe("completed");

    // Their membership is gone, yet they still read their own two notices and nothing administrative.
    const own = await listUserNotifications(db, leaving.user.id);
    expect(own.map((row) => row.title).sort()).toEqual(
      expect.arrayContaining(["You have left the workspace"])
    );
    expect(own.every((row) => row.workspaceId === workspace.id)).toBe(true);
    expect(own.some((row) => row.title === "Contributor departure completed")).toBe(false);
    expect((await listUserNotifications(db, workspace.admin.id)).map((row) => row.title))
      .toContain("Contributor departure completed");
  });

  it("links an invited association to the authenticated user once, then routes notices to it", async () => {
    const workspace = await newWorkspace("invitation");
    const invitee = await newUser("invitee");
    const invited = await newContributor(workspace.id, "invited", {
      user: invitee,
      linked: false,
      membership: false,
      lifecycle: "invited"
    });
    expect(await resolveContributorNoticeRecipient(db, { workspaceId: workspace.id, contributorId: invited.id })).toBeNull();

    const tokenHash = `token-${randomUUID()}`;
    const now = new Date();
    await db.insert(contributorInvitations).values({
      tokenHash,
      workspaceId: workspace.id,
      contributorId: invited.id,
      createdByUserId: workspace.admin.id,
      expiresAt: new Date(now.getTime() + 3_600_000)
    });
    const stranger = await newUser("stranger");
    await expect(acceptContributorInvitation(db, { tokenHash, userId: stranger.id, walletAddress: stranger.wallet, now }))
      .rejects.toThrow("The authenticated wallet does not match this invitation.");
    expect(await acceptContributorInvitation(db, { tokenHash, userId: invitee.id, walletAddress: invitee.wallet, now }))
      .not.toBeNull();

    const [linked] = await db.select({ userId: contributors.userId, lifecycle: contributors.lifecycle })
      .from(contributors).where(eq(contributors.id, invited.id));
    expect(linked).toEqual({ userId: invitee.id, lifecycle: "active" });
    expect(await resolveContributorNoticeRecipient(db, { workspaceId: workspace.id, contributorId: invited.id }))
      .toEqual({ userId: invitee.id, contributorId: invited.id, allocationId: null });
  });

  it("lets a user hold at most one association per workspace", async () => {
    const workspace = await newWorkspace("one-association");
    const first = await newContributor(workspace.id, "first");
    const other = await newUser("other-wallet");
    const second = await newContributor(workspace.id, "second", { user: other, linked: false });
    await expectConstraintViolation(
      db.update(contributors).set({ userId: first.user.id }).where(eq(contributors.id, second.id)),
      "contributors_workspace_user_uq"
    );
  });

  it("only ever addresses a contributor notice to the user its association is linked to, in its own workspace", async () => {
    expect(workspaceIds.length).toBeGreaterThan(0);
    const rows = await db
      .select({
        id: workspaceNotifications.id,
        workspaceId: workspaceNotifications.workspaceId,
        eventKey: workspaceNotifications.eventKey,
        destination: workspaceNotifications.destination,
        recipientKey: workspaceNotifications.recipientKey,
        contributorId: workspaceNotifications.contributorId,
        linkedUserId: contributors.userId,
        associationWorkspaceId: contributors.workspaceId
      })
      .from(workspaceNotifications)
      .leftJoin(contributors, eq(contributors.id, workspaceNotifications.contributorId))
      .where(and(
        inArray(workspaceNotifications.workspaceId, workspaceIds),
        eq(workspaceNotifications.audience, "contributor_self")
      ));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows.filter((candidate) => !candidate.eventKey.startsWith("legacy-mis-addressed:"))) {
      expect(row.contributorId, row.eventKey).not.toBeNull();
      expect(row.linkedUserId, row.eventKey).toBe(row.recipientKey);
      expect(row.associationWorkspaceId, row.eventKey).toBe(row.workspaceId);
      if (row.destination?.startsWith("/workspace/")) {
        expect(row.destination, row.eventKey).toContain(`/workspace/${row.workspaceId}/`);
      }
    }
    // No contributor notice in this run is addressed by wallet: the recipient is always a linked user id.
    const wallets = await db.select({ count: sql<number>`count(*)::int` }).from(workspaceNotifications)
      .innerJoin(walletIdentities, eq(walletIdentities.address, workspaceNotifications.recipientKey))
      .where(inArray(workspaceNotifications.workspaceId, workspaceIds));
    expect(wallets[0]!.count).toBe(0);
  });
});

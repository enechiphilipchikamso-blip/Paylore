/**
 * Opt-in integration test: the Archive-expiry, Archive-budget, proof-account, cash-out cleanup,
 * verified-close and Circle-USDC-account repositories against a real Postgres.
 *
 * The fake-builder tests next to the modules pin the shape of the SQL; this file runs it, so row
 * locks, `FOR UPDATE SKIP LOCKED`, ON CONFLICT idempotency, jsonb containment, CHECK constraints
 * and cascades are proven rather than assumed.
 *
 * It is skipped unless PAYLORE_TEST_DATABASE_URL is set. The database must be disposable (its
 * name has to contain "test", "scratch" or "integration") and already migrated:
 *
 *   createdb paylore_integration_test
 *   DATABASE_URL=postgres://.../paylore_integration_test pnpm db:migrate
 *   PAYLORE_TEST_DATABASE_URL=postgres://.../paylore_integration_test \
 *     pnpm --filter @paylore/web exec vitest run ../../packages/database/src/repositories.sponsored-lifecycle.integration.test.ts
 *
 * Every workspace it creates is deleted again (everything below cascades from it), and every
 * time it uses is a fixed instant in the past, so it can run repeatedly against the same database.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bindArchiveSponsorReservation,
  creditArchiveSponsorBudgetForProofAccount,
  freezeArchiveSponsorBudget,
  getArchiveSponsorBudgetSummary,
  listProofAccountsAwaitingBudgetCredit,
  releaseArchiveSponsorReservation,
  reserveArchiveSponsorBudget,
  settleArchiveSponsorReservation,
  sumRecordedGasTankInboundLamportsSince,
  supersedeLegacyArchiveSponsorBudget
} from "./archive-sponsor-budget";
import { createDatabase, type Database } from "./client";
import {
  listGasTankBalanceCheckpoints,
  listGasTankBalanceCheckpointsBetween,
  recordGasTankBalanceCheckpoints
} from "./gas-tank-balance-checkpoints";
import {
  beginGasTankCashOutOperation,
  CASH_OUT_CLEANUP_MAX_ATTEMPTS,
  claimGasTankCashOutCleanupWork,
  completeGasTankCashOutCleanupIfResolved,
  finishGasTankCashOutCleanup,
  getGasTankCashOutOperation,
  listStaleGasTankCashOutOperations,
  listUnresolvedGasTankCashOutOperations,
  markGasTankCashOutCleanupPending,
  transitionGasTankCashOutSettlement
} from "./gas-tank-cash-out-operations";
import {
  bindGasTankProofAccountCreation,
  getGasTankProofAccount,
  listGasTankProofAccountsAwaitingVerification,
  listProofAccountCandidatesLockedAtCutoff,
  listUnclosedGasTankProofAccounts,
  markGasTankProofAccountAbandoned,
  markGasTankProofAccountClosed,
  markGasTankProofAccountOpen,
  markGasTankProofAccountUnknown,
  recordGasTankProofAccount
} from "./gas-tank-proof-accounts";
import {
  archiveExpiredWorkspaceSubscriptions,
  completeContributorOffboarding,
  findSponsoredCircleAccountCreation,
  getWorkspaceSubscription,
  recordContributorConfidentialAccountCloseReconciliation,
  recordContributorConfidentialAccountCloseVerified,
  recordContributorConfidentialAccountSetup
} from "./repositories";
import {
  contributorConfidentialAccounts,
  contributorOffboarding,
  contributors,
  gasTankArchiveBudgetEntries,
  gasTankArchiveBudgets,
  gasTankCashOutOperations,
  gasTankOperations,
  users,
  walletIdentities,
  workspaceLedgerEntries,
  workspaceMemberships,
  workspaceNotifications,
  workspaceRetention,
  workspaceSubscriptions,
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
const unique = (label: string) => `${label}-${tag}-${randomUUID().slice(0, 8)}`;
const DAY = 86_400_000;
const GAS_TANK = "GasTank1111111111111111111111111111111111111";
const ZK_PROGRAM = "ZkE1Gama1Proof11111111111111111111111111111";
const RENT = 2_039_280n;

describe.skipIf(!url)("sponsored lifecycle on a real Postgres", () => {
  let db: Database;
  let secondDb: Database;
  let closeClient: () => Promise<void>;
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
    if (workspaceIds.length > 0) {
      // Budgets, entries, credits, proof accounts, cash-out operations, subscriptions, retention,
      // notices, ledger entries and contributors all cascade from their workspace.
      await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await closeClient();
    await closeSecondClient();
  });

  async function newUser(label: string) {
    const [row] = await db.insert(users).values({}).returning({ id: users.id });
    const wallet = unique(`wallet-${label}`);
    await db.insert(walletIdentities).values({ userId: row!.id, address: wallet });
    return { id: row!.id, wallet };
  }

  async function newWorkspace(label: string) {
    const admin = await newUser(`${label}-admin`);
    const [row] = await db
      .insert(workspaces)
      .values({ name: `${label} ${tag}`, createdByUserId: admin.id })
      .returning({ id: workspaces.id });
    await db.insert(workspaceMemberships).values({
      workspaceId: row!.id,
      userId: admin.id,
      role: "organization_admin"
    });
    workspaceIds.push(row!.id);
    return { id: row!.id, admin };
  }

  async function newContributor(workspaceId: string, label: string) {
    const user = await newUser(label);
    const [row] = await db
      .insert(contributors)
      .values({
        workspaceId,
        displayName: label,
        identityWalletAddress: user.wallet,
        effectivePayoutAddress: user.wallet,
        role: "contributor",
        lifecycle: "active",
        onboardingStatus: "complete",
        userId: user.id
      })
      .returning({ id: contributors.id });
    await db.insert(workspaceMemberships).values({ workspaceId, userId: user.id, role: "contributor" });
    return { id: row!.id, user };
  }

  async function newSubscription(
    workspaceId: string,
    periodEnd: Date,
    status: "active" | "cancel_scheduled" | "archived" = "active"
  ) {
    await db.insert(workspaceSubscriptions).values({
      workspaceId,
      status,
      periodStart: new Date(periodEnd.getTime() - 30 * DAY),
      periodEnd,
      cancelAtPeriodEnd: status === "cancel_scheduled"
    });
  }

  const subscriptionRow = async (workspaceId: string) =>
    (await db.select().from(workspaceSubscriptions).where(eq(workspaceSubscriptions.workspaceId, workspaceId)))[0]!;
  const retentionRow = async (workspaceId: string) =>
    (await db.select().from(workspaceRetention).where(eq(workspaceRetention.workspaceId, workspaceId)))[0];
  const archiveNotices = (workspaceId: string) =>
    db
      .select()
      .from(workspaceNotifications)
      .where(and(
        eq(workspaceNotifications.workspaceId, workspaceId),
        like(workspaceNotifications.eventKey, "workspace-archived:%")
      ));

  // ---------------------------------------------------------------------------------------------
  describe("Archive expiry is decided by the paid-through time, not by a visit or a job", () => {
    it("stays Active to the last millisecond and is Archive from the boundary on", async () => {
      const paidThrough = new Date("2020-06-01T09:15:30.250Z");
      const ws = await newWorkspace("expiry-boundary");
      await newSubscription(ws.id, paidThrough);

      const before = await getWorkspaceSubscription(db, ws.id, new Date(paidThrough.getTime() - 1));
      expect(before?.status).toBe("active");
      expect((await subscriptionRow(ws.id)).status).toBe("active");
      expect(await retentionRow(ws.id)).toBeUndefined();
      expect(await archiveNotices(ws.id)).toHaveLength(0);

      const at = await getWorkspaceSubscription(db, ws.id, paidThrough);
      expect(at?.status).toBe("archived");
      expect((await subscriptionRow(ws.id)).status).toBe("archived");
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());
    });

    it("closes the workspace at the paid-through time even when the first visit is weeks later", async () => {
      const paidThrough = new Date("2020-06-02T09:15:30.250Z");
      const ws = await newWorkspace("expiry-late-visit");
      await newSubscription(ws.id, paidThrough);

      const firstVisit = new Date(paidThrough.getTime() + 41 * DAY);
      await getWorkspaceSubscription(db, ws.id, firstVisit);
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());

      // Later reads never move the closure time and never send the notice twice.
      await getWorkspaceSubscription(db, ws.id, new Date(paidThrough.getTime() + 50 * DAY));
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());
      const notices = await archiveNotices(ws.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        recipientKey: ws.admin.id,
        audience: "organization_admin",
        eventKey: `workspace-archived:${ws.id}:${paidThrough.getTime()}`
      });
    });

    it("lets the scheduled run record the same closure for a workspace nobody visited", async () => {
      const paidThrough = new Date("2020-06-03T00:00:00.000Z");
      const ws = await newWorkspace("expiry-scheduled");
      await newSubscription(ws.id, paidThrough, "cancel_scheduled");

      const archived = await archiveExpiredWorkspaceSubscriptions(db, new Date(paidThrough.getTime() + 6 * DAY));
      expect(archived).toBeGreaterThanOrEqual(1);
      const row = await subscriptionRow(ws.id);
      expect(row).toMatchObject({ status: "archived", cancelAtPeriodEnd: false });
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());

      // Nothing is left for a second run, and a later visit finds nothing to change.
      await expect(archiveExpiredWorkspaceSubscriptions(db, new Date(paidThrough.getTime() + 7 * DAY))).resolves.toBe(0);
      const visited = await getWorkspaceSubscription(db, ws.id, new Date(paidThrough.getTime() + 8 * DAY));
      expect(visited?.status).toBe("archived");
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());
      expect(await archiveNotices(ws.id)).toHaveLength(1);
    });

    it("produces one closure and one notice when two readers race for the same expiry", async () => {
      const paidThrough = new Date("2020-06-04T12:00:00.000Z");
      const ws = await newWorkspace("expiry-race");
      await newSubscription(ws.id, paidThrough);
      const now = new Date(paidThrough.getTime() + 1_000);
      const results = await Promise.all([
        getWorkspaceSubscription(db, ws.id, now),
        getWorkspaceSubscription(secondDb, ws.id, now)
      ]);
      expect(results.map((row) => row?.status)).toEqual(["archived", "archived"]);
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(paidThrough.toISOString());
      expect(await archiveNotices(ws.id)).toHaveLength(1);
    });

    it("keeps a verified renewal Active until exactly the new boundary", async () => {
      const oldEnd = new Date("2020-06-05T00:00:00.000Z");
      const newEnd = new Date(oldEnd.getTime() + 30 * DAY);
      const ws = await newWorkspace("expiry-renewal");
      await newSubscription(ws.id, oldEnd);
      // The renewal was verified before anything archived the old period.
      await db.update(workspaceSubscriptions).set({ periodEnd: newEnd }).where(eq(workspaceSubscriptions.workspaceId, ws.id));

      const afterOldEnd = new Date(oldEnd.getTime() + DAY);
      expect((await getWorkspaceSubscription(db, ws.id, afterOldEnd))?.status).toBe("active");
      await archiveExpiredWorkspaceSubscriptions(db, afterOldEnd);
      expect((await subscriptionRow(ws.id)).status).toBe("active");
      expect((await getWorkspaceSubscription(db, ws.id, new Date(newEnd.getTime() - 1)))?.status).toBe("active");
      expect((await getWorkspaceSubscription(db, ws.id, newEnd))?.status).toBe("archived");
      expect((await retentionRow(ws.id))?.closedAt?.toISOString()).toBe(newEnd.toISOString());
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("Archive sponsor budget", () => {
    const boundary = new Date("2020-07-01T00:00:00.000Z");

    async function freeze(
      workspaceId: string,
      input: { cap: bigint; locked?: bigint; snapshot?: Record<string, unknown>; boundary?: Date }
    ) {
      const result = await freezeArchiveSponsorBudget(db, {
        workspaceId,
        paidThroughBoundary: input.boundary ?? boundary,
        capLamports: input.cap,
        lockedRentAtCutoffLamports: input.locked ?? 0n,
        snapshot: input.snapshot ?? {},
        now: new Date(boundary.getTime() + 301_000)
      });
      return result.budget;
    }

    const reserve = (
      database: Database,
      workspaceId: string,
      budgetId: string,
      key: string,
      lamports: bigint
    ) =>
      reserveArchiveSponsorBudget(database, {
        workspaceId,
        budgetId,
        idempotencyKey: key,
        operationType: "payroll_claim_settlement",
        reserveLamports: lamports
      });

    it("publishes one immutable cap per boundary, even when two requests race", async () => {
      const ws = await newWorkspace("budget-freeze");
      const results = await Promise.all([
        freezeArchiveSponsorBudget(db, {
          workspaceId: ws.id, paidThroughBoundary: boundary, capLamports: 100_000n, snapshot: { writer: "a" }
        }),
        freezeArchiveSponsorBudget(secondDb, {
          workspaceId: ws.id, paidThroughBoundary: boundary, capLamports: 900_000n, snapshot: { writer: "b" }
        })
      ]);
      expect(results[0].budget.id).toBe(results[1].budget.id);
      expect(results[0].budget.archiveSponsorBudgetCapLamports).toBe(results[1].budget.archiveSponsorBudgetCapLamports);
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(results[0].budget.reconstructionVersion).toBe(2);
      // A later request, even with a larger balance behind it, only ever reads the published cap.
      const again = await freezeArchiveSponsorBudget(db, {
        workspaceId: ws.id, paidThroughBoundary: boundary, capLamports: 50_000_000n, snapshot: {}
      });
      expect(again.created).toBe(false);
      expect(again.budget.archiveSponsorBudgetCapLamports).toBe(results[0].budget.archiveSponsorBudgetCapLamports);
    });

    it("rejects a locked-rent amount above the cap before anything is written", async () => {
      const ws = await newWorkspace("budget-invalid");
      await expect(
        freezeArchiveSponsorBudget(db, {
          workspaceId: ws.id, paidThroughBoundary: boundary, capLamports: 10n, lockedRentAtCutoffLamports: 11n, snapshot: {}
        })
      ).rejects.toThrow("Invalid Archive sponsor budget locked rent.");
    });

    it("never spends beyond the cap when requests race, and a repeated key spends nothing twice", async () => {
      const ws = await newWorkspace("budget-race");
      const budget = await freeze(ws.id, { cap: 100_000n });
      const requests = Array.from({ length: 12 }, (_, index) =>
        reserve(index % 2 === 0 ? db : secondDb, ws.id, budget.id, `key-${index}`, 30_000n)
      );
      const results = await Promise.all(requests);
      const reserved = results.filter((result) => result.status === "reserved");
      expect(reserved).toHaveLength(3);
      expect(results.filter((result) => result.status === "budget_exhausted")).toHaveLength(9);

      const summary = await getArchiveSponsorBudgetSummary(db, budget);
      expect(summary).toMatchObject({ reservedLamports: 90_000n, settledLamports: 0n, remainingLamports: 10_000n });

      const reservedKey = results.findIndex((result) => result.status === "reserved");
      const repeated = await reserve(db, ws.id, budget.id, `key-${reservedKey}`, 30_000n);
      expect(repeated.status).toBe("existing");
      expect((await getArchiveSponsorBudgetSummary(db, budget)).remainingLamports).toBe(10_000n);
    });

    it("never lets a reservation spend the rent that was locked at the cutoff", async () => {
      const ws = await newWorkspace("budget-locked");
      const budget = await freeze(ws.id, { cap: 100_000n, locked: 60_000n });
      expect((await reserve(db, ws.id, budget.id, "too-much", 50_000n)).status).toBe("budget_exhausted");
      expect((await reserve(db, ws.id, budget.id, "fits", 40_000n)).status).toBe("reserved");
      expect((await getArchiveSponsorBudgetSummary(db, budget)).remainingLamports).toBe(0n);
    });

    it("settles at the finalized cost once, and releases only what is still reserved", async () => {
      const ws = await newWorkspace("budget-settle");
      const budget = await freeze(ws.id, { cap: 100_000n });
      const a = await reserve(db, ws.id, budget.id, "a", 30_000n);
      const b = await reserve(db, ws.id, budget.id, "b", 20_000n);
      if (a.status !== "reserved" || b.status !== "reserved") throw new Error("setup");
      const sigA = unique("sig-a");
      const sigB = unique("sig-b");

      await expect(
        bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, transactionSignature: sigA })
      ).resolves.toBe(true);
      // A reservation is bound to exactly one signature.
      await expect(
        bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, transactionSignature: unique("other") })
      ).resolves.toBe(false);
      await expect(
        bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, transactionSignature: sigA })
      ).resolves.toBe(true);

      await expect(
        settleArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, actualLamports: 5_000n, transactionSignature: sigA })
      ).resolves.toBe("settled");
      await expect(
        settleArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, actualLamports: 5_000n, transactionSignature: sigA })
      ).resolves.toBe("already_settled");
      // The unused part of the reservation is free again; the finalized cost is not.
      expect(await getArchiveSponsorBudgetSummary(db, budget)).toMatchObject({
        reservedLamports: 20_000n,
        settledLamports: 5_000n,
        remainingLamports: 75_000n
      });

      await bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, transactionSignature: sigB });
      await expect(
        releaseArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, reason: "blockhash_expired_transaction_absent" })
      ).resolves.toBe(true);
      await expect(
        releaseArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, reason: "blockhash_expired_transaction_absent" })
      ).resolves.toBe(false);
      expect((await getArchiveSponsorBudgetSummary(db, budget)).remainingLamports).toBe(95_000n);

      // Finalized evidence can correct a wrong release, but only for the bound signature.
      await expect(
        settleArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, actualLamports: 5_000n, transactionSignature: unique("wrong") })
      ).resolves.toBe("not_found");
      await expect(
        settleArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, actualLamports: 5_000n, transactionSignature: sigB })
      ).resolves.toBe("settled");
      expect((await getArchiveSponsorBudgetSummary(db, budget)).remainingLamports).toBe(90_000n);
    });

    it("never spends from a legacy budget, and corrects it downwards only", async () => {
      const ws = await newWorkspace("budget-legacy");
      const [legacy] = await db
        .insert(gasTankArchiveBudgets)
        .values({
          workspaceId: ws.id,
          paidThroughBoundary: boundary,
          archiveSponsorBudgetCapLamports: "1000000",
          reconstructionVersion: 1,
          snapshot: { source: "then-current balance" }
        })
        .returning();
      expect((await reserve(db, ws.id, legacy!.id, "x", 1_000n)).status).toBe("budget_missing");

      const corrected = await supersedeLegacyArchiveSponsorBudget(db, {
        workspaceId: ws.id,
        budgetId: legacy!.id,
        capLamports: 400_000n,
        lockedRentAtCutoffLamports: 50_000n,
        snapshot: { source: "cutoff" }
      });
      expect(corrected).toMatchObject({
        archiveSponsorBudgetCapLamports: "400000",
        lockedRentAtCutoffLamports: "50000",
        reconstructionVersion: 2
      });
      expect(corrected?.snapshot).toMatchObject({ source: "cutoff", supersededLegacyCapLamports: "1000000" });
      // Already reconstructed: a second correction changes nothing.
      const again = await supersedeLegacyArchiveSponsorBudget(db, {
        workspaceId: ws.id, budgetId: legacy!.id, capLamports: 1n, lockedRentAtCutoffLamports: 0n, snapshot: {}
      });
      expect(again?.archiveSponsorBudgetCapLamports).toBe("400000");
      expect((await reserve(db, ws.id, legacy!.id, "y", 1_000n)).status).toBe("reserved");

      // A reconstruction that would be larger than the legacy cap is never allowed to raise it.
      const other = await newWorkspace("budget-legacy-larger");
      const [larger] = await db
        .insert(gasTankArchiveBudgets)
        .values({
          workspaceId: other.id,
          paidThroughBoundary: boundary,
          archiveSponsorBudgetCapLamports: "300000",
          reconstructionVersion: 1
        })
        .returning();
      const kept = await supersedeLegacyArchiveSponsorBudget(db, {
        workspaceId: other.id,
        budgetId: larger!.id,
        capLamports: 2_000_000n,
        lockedRentAtCutoffLamports: 900_000n,
        snapshot: {}
      });
      expect(kept).toMatchObject({ archiveSponsorBudgetCapLamports: "300000", lockedRentAtCutoffLamports: "300000" });
    });

    it("refuses a budget row that breaks the lamport check constraints", async () => {
      const ws = await newWorkspace("budget-check");
      await expect(
        db.insert(gasTankArchiveBudgets).values({
          workspaceId: ws.id,
          paidThroughBoundary: boundary,
          archiveSponsorBudgetCapLamports: "-5"
        })
      ).rejects.toMatchObject({ cause: { code: "23514" } });
    });

    it("sums only finalized, ledger-recorded Gas Tank inflows from the boundary on", async () => {
      const ws = await newWorkspace("budget-inflows");
      const at = (seconds: number) => new Date(boundary.getTime() + seconds * 1_000);
      const entry = (
        label: string,
        seconds: number,
        amount: string,
        overrides: Partial<typeof workspaceLedgerEntries.$inferInsert> = {}
      ): typeof workspaceLedgerEntries.$inferInsert => ({
        workspaceId: ws.id,
        idempotencyKey: unique(label),
        category: "gas_operations",
        entryType: "gas_tank_funding",
        status: "finalized",
        amountBaseUnits: amount,
        createdAt: at(seconds),
        ...overrides
      });
      await db.insert(workspaceLedgerEntries).values([
        entry("before", -1, "1000"),
        entry("at", 0, "2000"),
        entry("unsolicited", 60, "4000", { entryType: "gas_tank_unsolicited_inbound" }),
        entry("pending", 60, "8000", { status: "pending" }),
        entry("other-type", 60, "16000", { entryType: "gas_tank_withdrawal" }),
        entry("other-category", 60, "32000", { category: "payroll" }),
        entry("malformed", 60, "not-a-number")
      ]);
      await expect(sumRecordedGasTankInboundLamportsSince(db, ws.id, boundary)).resolves.toBe(6_000n);
      await expect(sumRecordedGasTankInboundLamportsSince(db, ws.id, at(1))).resolves.toBe(4_000n);
      const other = await newWorkspace("budget-inflows-other");
      await expect(sumRecordedGasTankInboundLamportsSince(db, other.id, boundary)).resolves.toBe(0n);
    });

    describe("credits for verified refunds of temporary proof accounts", () => {
      type Spec = {
        label: string;
        created: Date | null;
        closed?: { at: Date; returned: bigint } | null;
        funded?: bigint;
        creationSignature?: string;
      };

      async function proofAccount(workspaceId: string, spec: Spec) {
        const address = unique(`proof-${spec.label}`);
        const recorded = await recordGasTankProofAccount(db, {
          workspaceId,
          parentOperationId: null,
          address,
          kind: "zk_context_state",
          payerAddress: GAS_TANK,
          ownerProgram: ZK_PROGRAM,
          closeAuthority: GAS_TANK,
          refundDestination: GAS_TANK,
          creationSignature: spec.creationSignature ?? unique("creation"),
          fundedLamports: (spec.funded ?? RENT).toString()
        });
        if (recorded.status === "conflict") throw new Error("setup");
        if (spec.created) {
          await markGasTankProofAccountOpen(db, { workspaceId, address, creationBlockTime: spec.created });
        }
        if (spec.closed) {
          const closed = await markGasTankProofAccountClosed(db, {
            workspaceId,
            address,
            closeSignature: unique("close"),
            closeBlockTime: spec.closed.at,
            returnedLamports: spec.closed.returned.toString()
          });
          if (closed.status !== "closed") throw new Error("setup");
        }
        return { id: recorded.account.id, address, creationSignature: recorded.account.creationSignature! };
      }

      it("credits each eligible refund exactly once, never above what was funded, never above the cap", async () => {
        const ws = await newWorkspace("credit");
        const other = await newWorkspace("credit-other");
        const minutes = (value: number) => new Date(boundary.getTime() + value * 60_000);

        const lockedAccount = await proofAccount(ws.id, {
          label: "locked", created: minutes(-10), closed: { at: minutes(10), returned: RENT }
        });
        const overReturned = await proofAccount(ws.id, {
          label: "over", created: minutes(-20), funded: 1_000_000n, closed: { at: minutes(12), returned: 3_000_000n }
        });
        // Rent the cap counted as locked but that has not come back: stays locked.
        const stillOpen = await proofAccount(ws.id, { label: "open", created: minutes(-30) });
        // Never counted by the cap (its address is not in the snapshot): a refund is not a credit.
        const uncounted = await proofAccount(ws.id, {
          label: "uncounted", created: minutes(-40), closed: { at: minutes(15), returned: RENT }
        });
        // Created inside the ambiguity window around the cutoff: could be on either side of it.
        const ambiguous = await proofAccount(ws.id, {
          label: "ambiguous", created: new Date(boundary.getTime() - 30_000), closed: { at: minutes(20), returned: RENT }
        });
        // Refunded within the window around the cutoff: may already be part of the balance behind the cap.
        const earlyClose = await proofAccount(ws.id, {
          label: "early", created: minutes(-50), closed: { at: new Date(boundary.getTime() + 30_000), returned: RENT }
        });
        // Funded after the cutoff by a reservation that was only reserved, never settled.
        const unpaid = await proofAccount(ws.id, {
          label: "unpaid", created: minutes(30), closed: { at: minutes(40), returned: RENT }
        });
        // Funded after the cutoff by a settled reservation of this budget.
        const paidSignature = unique("paid-creation");
        const paid = await proofAccount(ws.id, {
          label: "paid", created: minutes(31), closed: { at: minutes(41), returned: RENT }, creationSignature: paidSignature
        });
        // Another workspace's account never credits this budget.
        const foreign = await proofAccount(other.id, {
          label: "foreign", created: minutes(-10), closed: { at: minutes(10), returned: RENT }
        });

        // The cap counted these as locked rent at the cutoff; `uncounted` was never part of it.
        const snapshotLocked = [lockedAccount, overReturned, stillOpen, ambiguous, earlyClose].map((item) => item.address);
        const lockedRent = RENT + 1_000_000n + RENT + RENT + RENT;
        const budget = await freeze(ws.id, {
          cap: 50_000_000n,
          locked: lockedRent,
          snapshot: { lockedProofAccounts: snapshotLocked }
        });

        // A settled reservation of this budget paid for `paid`'s creation; another is still only reserved.
        const paidReservation = await reserve(db, ws.id, budget.id, "paid-creation", RENT + 5_000n);
        const unpaidReservation = await reserve(db, ws.id, budget.id, "unpaid-creation", RENT + 5_000n);
        if (paidReservation.status !== "reserved" || unpaidReservation.status !== "reserved") throw new Error("setup");
        await bindArchiveSponsorReservation(db, {
          workspaceId: ws.id, entryId: paidReservation.entry.id, transactionSignature: paidSignature
        });
        await bindArchiveSponsorReservation(db, {
          workspaceId: ws.id, entryId: unpaidReservation.entry.id, transactionSignature: unpaid.creationSignature
        });
        await settleArchiveSponsorReservation(db, {
          workspaceId: ws.id, entryId: paidReservation.entry.id, actualLamports: RENT + 5_000n, transactionSignature: paidSignature
        });

        const before = await getArchiveSponsorBudgetSummary(db, budget);
        expect(before.remainingLamports).toBe(50_000_000n - lockedRent - 2n * (RENT + 5_000n));

        const awaiting = await listProofAccountsAwaitingBudgetCredit(db, { workspaceId: ws.id, budgetId: budget.id });
        expect(new Set(awaiting)).toEqual(new Set([lockedAccount.id, overReturned.id, paid.id]));

        const credit = (database: Database, proofAccountId: string) =>
          creditArchiveSponsorBudgetForProofAccount(database, { workspaceId: ws.id, budgetId: budget.id, proofAccountId });

        await expect(credit(db, lockedAccount.id)).resolves.toEqual({ status: "credited", creditLamports: RENT });
        await expect(credit(db, lockedAccount.id)).resolves.toEqual({ status: "duplicate" });
        // The refund contained more than the account was funded with: only the funded rent is credited.
        const raced = await Promise.all([credit(db, overReturned.id), credit(secondDb, overReturned.id)]);
        expect(raced.map((result) => result.status).sort()).toEqual(["credited", "duplicate"]);
        expect(raced.find((result) => result.status === "credited")).toEqual({ status: "credited", creditLamports: 1_000_000n });
        await expect(credit(db, paid.id)).resolves.toEqual({ status: "credited", creditLamports: RENT });

        for (const ineligible of [stillOpen, uncounted, ambiguous, earlyClose, unpaid, foreign]) {
          await expect(credit(db, ineligible.id)).resolves.toEqual({ status: "not_eligible" });
        }

        const after = await getArchiveSponsorBudgetSummary(db, budget);
        expect(after.creditedLamports).toBe(RENT + 1_000_000n + RENT);
        expect(after.remainingLamports).toBe(before.remainingLamports + RENT + 1_000_000n + RENT);
        expect(after.remainingLamports).toBeLessThanOrEqual(after.capLamports);
        // Nothing is left to credit, and the cap itself is untouched.
        await expect(
          listProofAccountsAwaitingBudgetCredit(db, { workspaceId: ws.id, budgetId: budget.id })
        ).resolves.toEqual([]);
        const [row] = await db.select().from(gasTankArchiveBudgets).where(eq(gasTankArchiveBudgets.id, budget.id));
        expect(row?.archiveSponsorBudgetCapLamports).toBe("50000000");
      });

      it("never credits a legacy budget, and lists nothing for it", async () => {
        const ws = await newWorkspace("credit-legacy");
        const account = await proofAccount(ws.id, {
          label: "legacy",
          created: new Date(boundary.getTime() - 600_000),
          closed: { at: new Date(boundary.getTime() + 600_000), returned: RENT }
        });
        const [legacy] = await db
          .insert(gasTankArchiveBudgets)
          .values({
            workspaceId: ws.id,
            paidThroughBoundary: boundary,
            archiveSponsorBudgetCapLamports: "9000000",
            reconstructionVersion: 1,
            snapshot: { lockedProofAccounts: [account.address] }
          })
          .returning();
        await expect(
          creditArchiveSponsorBudgetForProofAccount(db, { workspaceId: ws.id, budgetId: legacy!.id, proofAccountId: account.id })
        ).resolves.toEqual({ status: "not_eligible" });
        await expect(
          listProofAccountsAwaitingBudgetCredit(db, { workspaceId: ws.id, budgetId: legacy!.id })
        ).resolves.toEqual([]);
        await expect(
          creditArchiveSponsorBudgetForProofAccount(db, { workspaceId: ws.id, budgetId: randomUUID(), proofAccountId: account.id })
        ).resolves.toEqual({ status: "budget_missing" });
      });

      it("keeps the entry rows consistent: one entry per key, one entry per bound signature", async () => {
        const ws = await newWorkspace("budget-entries");
        const budget = await freeze(ws.id, { cap: 1_000_000n });
        const a = await reserve(db, ws.id, budget.id, "one", 1_000n);
        const b = await reserve(db, ws.id, budget.id, "two", 1_000n);
        if (a.status !== "reserved" || b.status !== "reserved") throw new Error("setup");
        const signature = unique("shared-signature");
        await expect(
          bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: a.entry.id, transactionSignature: signature })
        ).resolves.toBe(true);
        // Two reservations can never claim the same transaction.
        await expect(
          bindArchiveSponsorReservation(db, { workspaceId: ws.id, entryId: b.entry.id, transactionSignature: signature })
        ).rejects.toMatchObject({ cause: { code: "23505" } });
        const rows = await db
          .select()
          .from(gasTankArchiveBudgetEntries)
          .where(eq(gasTankArchiveBudgetEntries.budgetId, budget.id));
        expect(rows).toHaveLength(2);
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("Gas Tank proof-account ledger", () => {
    async function record(workspaceId: string, address: string, overrides: Record<string, unknown> = {}) {
      return recordGasTankProofAccount(db, {
        workspaceId,
        parentOperationId: null,
        address,
        kind: "zk_context_state",
        payerAddress: GAS_TANK,
        ownerProgram: ZK_PROGRAM,
        closeAuthority: GAS_TANK,
        refundDestination: GAS_TANK,
        fundedLamports: RENT.toString(),
        ...overrides
      });
    }

    it("records an account once and never overwrites different facts", async () => {
      const ws = await newWorkspace("proof-record");
      const address = unique("proof");
      expect((await record(ws.id, address)).status).toBe("recorded");
      expect((await record(ws.id, address)).status).toBe("existing");
      expect((await record(ws.id, address, { refundDestination: "SomeoneElse1111111111111111111111111111111" })).status).toBe("conflict");
      expect((await record(ws.id, address, { fundedLamports: "1" })).status).toBe("conflict");
      expect((await getGasTankProofAccount(db, ws.id, address))?.refundDestination).toBe(GAS_TANK);
      // The same address in another workspace is another account.
      const other = await newWorkspace("proof-record-other");
      expect((await record(other.id, address)).status).toBe("recorded");
      await expect(record(ws.id, unique("bad"), { fundedLamports: "-1" })).rejects.toThrow("Invalid lamport amount.");
    });

    it("binds the creating signature to every account of the transaction, or to none", async () => {
      const ws = await newWorkspace("proof-bind");
      const a = unique("proof-a");
      const b = unique("proof-b");
      await record(ws.id, a);
      await record(ws.id, b);
      const signature = unique("creation");
      await expect(
        bindGasTankProofAccountCreation(db, { workspaceId: ws.id, addresses: [a, b], creationSignature: signature, creationBlockhash: "hash" })
      ).resolves.toBe(true);
      await expect(
        bindGasTankProofAccountCreation(db, { workspaceId: ws.id, addresses: [a, b], creationSignature: signature, creationBlockhash: "hash" })
      ).resolves.toBe(true);
      await expect(
        bindGasTankProofAccountCreation(db, { workspaceId: ws.id, addresses: [a], creationSignature: unique("other"), creationBlockhash: null })
      ).resolves.toBe(false);
      await expect(
        bindGasTankProofAccountCreation(db, { workspaceId: ws.id, addresses: [a, unique("unknown")], creationSignature: signature, creationBlockhash: null })
      ).resolves.toBe(false);
      expect((await getGasTankProofAccount(db, ws.id, a))?.creationSignature).toBe(signature);
    });

    it("moves along creating, open, closed only on evidence, and a close is final", async () => {
      const ws = await newWorkspace("proof-states");
      const address = unique("proof");
      await record(ws.id, address);
      const created = new Date("2020-08-01T00:00:00.000Z");
      await expect(markGasTankProofAccountOpen(db, { workspaceId: ws.id, address, creationBlockTime: created })).resolves.toBe(true);
      await expect(markGasTankProofAccountUnknown(db, { workspaceId: ws.id, address })).resolves.toBe(true);
      await expect(markGasTankProofAccountOpen(db, { workspaceId: ws.id, address, creationBlockTime: created })).resolves.toBe(true);

      const closeSignature = unique("close");
      const closeInput = {
        workspaceId: ws.id,
        address,
        closeSignature,
        closeBlockTime: new Date(created.getTime() + 60_000),
        returnedLamports: RENT.toString()
      };
      const closed = await markGasTankProofAccountClosed(db, closeInput);
      expect(closed.status).toBe("closed");
      expect((await markGasTankProofAccountClosed(db, closeInput)).status).toBe("already_closed");
      expect((await markGasTankProofAccountClosed(db, { ...closeInput, closeSignature: unique("another") })).status).toBe("conflict");
      expect((await markGasTankProofAccountClosed(db, { ...closeInput, address: unique("nope") })).status).toBe("not_found");
      // A closed account never reopens, never becomes unknown and is never abandoned.
      await expect(markGasTankProofAccountOpen(db, { workspaceId: ws.id, address, creationBlockTime: created })).resolves.toBe(false);
      await expect(markGasTankProofAccountUnknown(db, { workspaceId: ws.id, address })).resolves.toBe(false);
      await expect(markGasTankProofAccountAbandoned(db, { workspaceId: ws.id, address })).resolves.toBe(false);
      expect(await getGasTankProofAccount(db, ws.id, address)).toMatchObject({
        state: "closed",
        closeSignature,
        returnedLamports: RENT.toString()
      });

      // An account proven never to have existed cannot have been closed.
      const ghost = unique("ghost");
      await record(ws.id, ghost);
      await expect(markGasTankProofAccountAbandoned(db, { workspaceId: ws.id, address: ghost })).resolves.toBe(true);
      expect((await markGasTankProofAccountClosed(db, { ...closeInput, address: ghost })).status).toBe("conflict");
    });

    it("lists what still needs verification and what could have been locked at the cutoff", async () => {
      const ws = await newWorkspace("proof-lists");
      const cutoff = new Date("2020-09-01T00:00:00.000Z");
      const at = (seconds: number) => new Date(cutoff.getTime() + seconds * 1_000);
      const make = async (
        label: string,
        steps: { created?: Date | null; closed?: Date | null; abandoned?: boolean; unknown?: boolean }
      ) => {
        const address = unique(label);
        await record(ws.id, address);
        if (steps.abandoned) await markGasTankProofAccountAbandoned(db, { workspaceId: ws.id, address });
        if (steps.created) await markGasTankProofAccountOpen(db, { workspaceId: ws.id, address, creationBlockTime: steps.created });
        if (steps.unknown) await markGasTankProofAccountUnknown(db, { workspaceId: ws.id, address });
        if (steps.closed) {
          await markGasTankProofAccountClosed(db, {
            workspaceId: ws.id, address, closeSignature: unique("close"), closeBlockTime: steps.closed, returnedLamports: "1"
          });
        }
        return address;
      };
      const creating = await make("creating", {});
      const unknown = await make("unknown", { created: at(-1_000), unknown: true });
      const openBefore = await make("open-before", { created: at(-1_000) });
      const closedAfter = await make("closed-after", { created: at(-2_000), closed: at(1_000) });
      await make("closed-before", { created: at(-2_000), closed: at(-1_000) });
      await make("created-after", { created: at(500) });
      await make("abandoned", { abandoned: true });

      const awaiting = await listGasTankProofAccountsAwaitingVerification(db, ws.id);
      expect(awaiting.map((account) => account.address).sort()).toEqual([creating, unknown].sort());

      const candidates = await listProofAccountCandidatesLockedAtCutoff(db, {
        workspaceId: ws.id,
        createdBefore: at(-90),
        closedAfter: at(90)
      });
      expect(candidates.map((account) => account.address).sort()).toEqual([openBefore, closedAfter].sort());
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("cash-out operations and proof-account cleanup", () => {
    async function openProofAccount(workspaceId: string, operationId: string, now: Date) {
      const address = unique("proof");
      await recordGasTankProofAccount(db, {
        workspaceId,
        parentOperationId: operationId,
        address,
        kind: "zk_context_state",
        payerAddress: GAS_TANK,
        ownerProgram: ZK_PROGRAM,
        closeAuthority: GAS_TANK,
        refundDestination: GAS_TANK,
        fundedLamports: RENT.toString(),
        now
      });
      await markGasTankProofAccountOpen(db, { workspaceId, address, creationBlockTime: now, now });
      return address;
    }

    const closeProofAccount = (workspaceId: string, address: string, now: Date) =>
      markGasTankProofAccountClosed(db, {
        workspaceId,
        address,
        closeSignature: unique("close"),
        closeBlockTime: now,
        returnedLamports: RENT.toString(),
        now
      });

    it("keeps a finalized cash-out completed while cleanup is pending, and never accepts a second withdrawal", async () => {
      const ws = await newWorkspace("cashout-flow");
      const owner = unique("owner");
      const t0 = new Date("2020-10-01T00:00:00.000Z");
      const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

      const begun = await beginGasTankCashOutOperation(db, { workspaceId: ws.id, ownerAddress: owner, operationKey: "op-1", now: t0 });
      expect(begun.created).toBe(true);
      const repeated = await beginGasTankCashOutOperation(db, { workspaceId: ws.id, ownerAddress: owner, operationKey: "op-1", now: at(1) });
      expect(repeated).toMatchObject({ created: false, operation: { id: begun.operation.id } });
      expect(begun.operation).toMatchObject({ settlementState: "PREPARED", cleanupState: "NOT_REQUIRED" });

      const operationId = begun.operation.id;
      const a = await openProofAccount(ws.id, operationId, t0);
      const b = await openProofAccount(ws.id, operationId, t0);
      await markGasTankCashOutCleanupPending(db, { workspaceId: ws.id, operationId, now: t0 });
      let current = (await getGasTankCashOutOperation(db, ws.id, operationId))!;
      // A live client is never raced: cleanup is not due before the abandonment window passes.
      expect(current.cleanupState).toBe("PENDING");
      expect(current.nextCleanupAt?.toISOString()).toBe(at(15).toISOString());

      const step = (to: Parameters<typeof transitionGasTankCashOutSettlement>[1]["to"], minutes: number, extra = {}) =>
        transitionGasTankCashOutSettlement(db, { workspaceId: ws.id, operationId, to, now: at(minutes), ...extra });
      expect((await step("PROOF_CONTEXTS_CREATED", 2)).status).toBe("transitioned");
      const signature = unique("withdraw");
      expect((await step("WITHDRAW_SUBMITTED", 3, { withdrawSignature: signature, withdrawBlockhash: "bh" })).status).toBe("transitioned");
      // Cleanup never runs while the withdrawal might still land.
      current = (await getGasTankCashOutOperation(db, ws.id, operationId))!;
      expect(current.nextCleanupAt?.toISOString()).toBe(at(15).toISOString());
      expect((await step("PROOF_CONTEXTS_CREATED", 4)).status).toBe("invalid_transition");
      expect((await step("WITHDRAW_SUBMITTED", 4, { withdrawSignature: unique("second") })).status).toBe("invalid_transition");

      const confirmed = await step("WITHDRAW_CONFIRMED", 5);
      expect(confirmed.status).toBe("transitioned");
      current = (await getGasTankCashOutOperation(db, ws.id, operationId))!;
      expect(current).toMatchObject({ settlementState: "WITHDRAW_CONFIRMED", cleanupState: "PENDING", withdrawSignature: signature });
      expect(current.nextCleanupAt?.toISOString()).toBe(at(5).toISOString());
      expect(current.settledAt?.toISOString()).toBe(at(5).toISOString());
      // The outcome is final: it can neither fail afterwards nor be confirmed again with a new signature.
      expect((await step("WITHDRAW_FAILED", 6)).status).toBe("invalid_transition");
      expect((await step("WITHDRAW_CONFIRMED", 6, { withdrawSignature: unique("third") })).status).toBe("invalid_transition");
      expect((await step("WITHDRAW_CONFIRMED", 6)).status).toBe("unchanged");

      // Cleanup is unfinished while any account is open, finished once all are closed.
      await expect(completeGasTankCashOutCleanupIfResolved(db, { workspaceId: ws.id, operationId, now: at(7) })).resolves.toBe(false);
      await closeProofAccount(ws.id, a, at(7));
      await expect(completeGasTankCashOutCleanupIfResolved(db, { workspaceId: ws.id, operationId, now: at(7) })).resolves.toBe(false);
      await closeProofAccount(ws.id, b, at(7));
      await expect(listUnclosedGasTankProofAccounts(db, ws.id, operationId)).resolves.toEqual([]);
      await expect(completeGasTankCashOutCleanupIfResolved(db, { workspaceId: ws.id, operationId, now: at(8) })).resolves.toBe(true);
      current = (await getGasTankCashOutOperation(db, ws.id, operationId))!;
      expect(current).toMatchObject({ cleanupState: "CLEANED", nextCleanupAt: null, settlementState: "WITHDRAW_CONFIRMED" });
      await expect(completeGasTankCashOutCleanupIfResolved(db, { workspaceId: ws.id, operationId, now: at(9) })).resolves.toBe(false);
    });

    it("needs no cleanup when the withdrawal transaction already closed every proof account", async () => {
      const ws = await newWorkspace("cashout-closed-by-withdraw");
      const t0 = new Date("2020-10-02T00:00:00.000Z");
      const { operation } = await beginGasTankCashOutOperation(db, {
        workspaceId: ws.id, ownerAddress: unique("owner"), operationKey: "op", now: t0
      });
      const address = await openProofAccount(ws.id, operation.id, t0);
      await markGasTankCashOutCleanupPending(db, { workspaceId: ws.id, operationId: operation.id, now: t0 });
      await closeProofAccount(ws.id, address, t0);
      await transitionGasTankCashOutSettlement(db, { workspaceId: ws.id, operationId: operation.id, to: "WITHDRAW_SUBMITTED", withdrawSignature: unique("w"), now: t0 });
      await transitionGasTankCashOutSettlement(db, { workspaceId: ws.id, operationId: operation.id, to: "WITHDRAW_CONFIRMED", now: new Date(t0.getTime() + 60_000) });
      expect(await getGasTankCashOutOperation(db, ws.id, operation.id)).toMatchObject({
        settlementState: "WITHDRAW_CONFIRMED",
        cleanupState: "CLEANED",
        nextCleanupAt: null
      });
    });

    it("makes cleanup due immediately for a withdrawal that failed with proof accounts still open", async () => {
      const ws = await newWorkspace("cashout-failed");
      const t0 = new Date("2020-10-03T00:00:00.000Z");
      const { operation } = await beginGasTankCashOutOperation(db, {
        workspaceId: ws.id, ownerAddress: unique("owner"), operationKey: "op", now: t0
      });
      await openProofAccount(ws.id, operation.id, t0);
      const failedAt = new Date(t0.getTime() + 60_000);
      await transitionGasTankCashOutSettlement(db, { workspaceId: ws.id, operationId: operation.id, to: "WITHDRAW_FAILED", now: failedAt });
      const current = (await getGasTankCashOutOperation(db, ws.id, operation.id))!;
      expect(current).toMatchObject({ settlementState: "WITHDRAW_FAILED", cleanupState: "PENDING" });
      expect(current.nextCleanupAt?.toISOString()).toBe(failedAt.toISOString());
      // A new step on a final operation never pushes its cleanup back.
      await markGasTankCashOutCleanupPending(db, { workspaceId: ws.id, operationId: operation.id, now: new Date(failedAt.getTime() + DAY) });
      expect((await getGasTankCashOutOperation(db, ws.id, operation.id))?.nextCleanupAt?.toISOString()).toBe(failedAt.toISOString());
    });

    it("leases cleanup work to one worker at a time and reclaims it only after the lease expires", async () => {
      const ws = await newWorkspace("cashout-claim");
      // A year no other scenario uses, so only this scenario's operations are due at this clock.
      const t0 = new Date("2001-01-01T00:00:00.000Z");
      const operations: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        const { operation } = await beginGasTankCashOutOperation(db, {
          workspaceId: ws.id, ownerAddress: unique("owner"), operationKey: `op-${index}`, now: t0
        });
        await openProofAccount(ws.id, operation.id, t0);
        await transitionGasTankCashOutSettlement(db, { workspaceId: ws.id, operationId: operation.id, to: "WITHDRAW_FAILED", now: t0 });
        operations.push(operation.id);
      }
      const mine = new Set(operations);

      const claims = await Promise.all([
        claimGasTankCashOutCleanupWork(db, { now: t0, limit: 4 }),
        claimGasTankCashOutCleanupWork(secondDb, { now: t0, limit: 4 })
      ]);
      const ids = claims.map((claim) => claim.filter((row) => mine.has(row.id)).map((row) => row.id));
      // `FOR UPDATE SKIP LOCKED`: no operation is ever leased to both workers.
      expect(ids[0]!.filter((id) => ids[1]!.includes(id))).toEqual([]);
      expect(ids[0]!.length + ids[1]!.length).toBeGreaterThanOrEqual(4);
      for (const claim of claims) {
        for (const row of claim) expect(row.cleanupState).toBe("CLEANING");
      }

      // Whatever is left can still be claimed once, and then nothing is due until a lease expires.
      const rest = await claimGasTankCashOutCleanupWork(db, { now: t0, limit: 10 });
      const claimedTwice = [...ids[0]!, ...ids[1]!, ...rest.filter((row) => mine.has(row.id)).map((row) => row.id)];
      expect(new Set(claimedTwice).size).toBe(6);
      expect(claimedTwice).toHaveLength(6);
      const none = await claimGasTankCashOutCleanupWork(db, { now: new Date(t0.getTime() + 60_000), limit: 50 });
      expect(none.filter((row) => mine.has(row.id))).toEqual([]);

      // A crashed worker: the lease runs out and the work is claimable again.
      const later = await claimGasTankCashOutCleanupWork(db, { now: new Date(t0.getTime() + 6 * 60_000), limit: 50 });
      expect(new Set(later.filter((row) => mine.has(row.id)).map((row) => row.id))).toEqual(mine);
    });

    it("retries with bounded backoff, ends in manual review, and never re-counts a wait", async () => {
      const ws = await newWorkspace("cashout-retry");
      const t0 = new Date("2020-10-04T00:00:00.000Z");
      const { operation } = await beginGasTankCashOutOperation(db, {
        workspaceId: ws.id, ownerAddress: unique("owner"), operationKey: "op", now: t0
      });
      const retry = (extra: Record<string, unknown> = {}) =>
        finishGasTankCashOutCleanup(db, { workspaceId: ws.id, operationId: operation.id, outcome: "retry", error: "provider down", now: t0, ...extra });

      const first = await retry();
      expect(first).toMatchObject({ cleanupState: "RETRYABLE_ERROR", cleanupAttempts: 1, lastCleanupError: "provider down" });
      expect(first?.nextCleanupAt?.getTime()).toBe(t0.getTime() + 120_000);
      // Waiting for a withdrawal that may still land is not an attempt.
      expect((await retry({ countAttempt: false }))?.cleanupAttempts).toBe(1);
      expect((await retry({ retryAfterMs: 1_000 }))?.nextCleanupAt?.getTime()).toBe(t0.getTime() + 1_000);

      let last = null;
      for (let attempt = 3; attempt <= CASH_OUT_CLEANUP_MAX_ATTEMPTS; attempt += 1) last = await retry();
      expect(last).toMatchObject({ cleanupState: "MANUAL_REVIEW", cleanupAttempts: CASH_OUT_CLEANUP_MAX_ATTEMPTS, nextCleanupAt: null });

      const cleaned = await finishGasTankCashOutCleanup(db, {
        workspaceId: ws.id, operationId: operation.id, outcome: "cleaned", now: t0
      });
      expect(cleaned).toMatchObject({ cleanupState: "CLEANED", lastCleanupError: null, nextCleanupAt: null });
      await expect(
        finishGasTankCashOutCleanup(db, { workspaceId: ws.id, operationId: randomUUID(), outcome: "cleaned", now: t0 })
      ).resolves.toBeNull();
    });

    it("lists the operations that stalled, at the right age, and the unresolved ones for administrators", async () => {
      const ws = await newWorkspace("cashout-stale");
      // A year no other scenario uses.
      const t0 = new Date("1999-01-01T00:00:00.000Z");
      const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
      const make = async (label: string, minutesAgo: number, state: Parameters<typeof transitionGasTankCashOutSettlement>[1]["to"] | null) => {
        const { operation } = await beginGasTankCashOutOperation(db, {
          workspaceId: ws.id, ownerAddress: unique("owner"), operationKey: label, now: at(0)
        });
        if (state) {
          if (state !== "WITHDRAW_FAILED" && state !== "WITHDRAW_SUBMITTED") {
            throw new Error("unsupported test state");
          }
          await transitionGasTankCashOutSettlement(db, {
            workspaceId: ws.id, operationId: operation.id, to: state, now: at(0),
            ...(state === "WITHDRAW_SUBMITTED" ? { withdrawSignature: unique("w") } : {})
          });
        }
        await db.update(gasTankCashOutOperations).set({ updatedAt: at(-minutesAgo) }).where(eq(gasTankCashOutOperations.id, operation.id));
        return operation.id;
      };
      const stalePlan = await make("stale-plan", 20, null);
      await make("fresh-plan", 5, null);
      const staleWithdraw = await make("stale-withdraw", 20, "WITHDRAW_SUBMITTED");
      const freshWithdraw = await make("fresh-withdraw", 2, "WITHDRAW_SUBMITTED");
      await make("failed", 60, "WITHDRAW_FAILED");

      const stale = await listStaleGasTankCashOutOperations(db, {
        now: at(0), staleAfterMs: 15 * 60_000, pendingWithdrawStaleAfterMs: 5 * 60_000, limit: 100
      });
      const staleIds = stale.map((row) => row.id);
      expect(staleIds).toContain(stalePlan);
      expect(staleIds).toContain(staleWithdraw);
      expect(staleIds).not.toContain(freshWithdraw);
      expect(stale.filter((row) => row.workspaceId === ws.id)).toHaveLength(2);

      const unresolved = await listUnresolvedGasTankCashOutOperations(db, ws.id);
      // Everything not final, and nothing else; no key material or addresses in the record.
      expect(unresolved).toHaveLength(4);
      for (const row of unresolved) {
        expect(Object.keys(row).sort()).toEqual(
          ["cleanupAttempts", "cleanupState", "createdAt", "id", "settlementState", "updatedAt"]
        );
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("verified close of a contributor confidential account", () => {
    async function readyAccount(label: string) {
      const ws = await newWorkspace(label);
      const contributor = await newContributor(ws.id, `${label}-contributor`);
      const tokenAccountAddress = unique("ata");
      await recordContributorConfidentialAccountSetup(db, {
        workspaceId: ws.id,
        contributorId: contributor.id,
        ownerWalletAddress: contributor.user.wallet,
        tokenAccountAddress,
        transactionSignature: unique("setup")
      });
      return { ws, contributor, tokenAccountAddress };
    }

    const accountRow = async (contributorId: string) =>
      (await db.select().from(contributorConfidentialAccounts).where(eq(contributorConfidentialAccounts.contributorId, contributorId)))[0]!;

    it("records who paid and who received the rent once, and never rewrites it", async () => {
      const { ws, contributor, tokenAccountAddress } = await readyAccount("close-verified");
      const owner = contributor.user.wallet;
      const evidence = {
        closeTransactionSignature: unique("close"),
        // A legacy close the contributor paid for with their own SOL.
        closeFeePayerAddress: owner,
        closeRentDestinationAddress: owner,
        closedAt: new Date("2020-11-01T10:00:00.000Z")
      };
      const input = { workspaceId: ws.id, contributorId: contributor.id, ownerWalletAddress: owner, tokenAccountAddress, evidence };

      await expect(
        recordContributorConfidentialAccountCloseVerified(db, { ...input, tokenAccountAddress: unique("wrong-ata") })
      ).resolves.toBe("not_found");
      await expect(
        recordContributorConfidentialAccountCloseVerified(db, { ...input, ownerWalletAddress: unique("wrong-owner") })
      ).resolves.toBe("not_found");
      expect((await accountRow(contributor.id)).status).toBe("ready");

      await expect(recordContributorConfidentialAccountCloseVerified(db, input)).resolves.toBe("closed");
      expect(await accountRow(contributor.id)).toMatchObject({
        status: "closed",
        closeTransactionSignature: evidence.closeTransactionSignature,
        closeFeePayerAddress: owner,
        closeRentDestinationAddress: owner,
        closeReconciliationStatus: null
      });
      expect((await accountRow(contributor.id)).closedAt?.toISOString()).toBe(evidence.closedAt.toISOString());

      await expect(
        recordContributorConfidentialAccountCloseVerified(db, {
          ...input,
          evidence: { ...evidence, closeTransactionSignature: unique("later"), closeFeePayerAddress: GAS_TANK }
        })
      ).resolves.toBe("already_closed");
      expect(await accountRow(contributor.id)).toMatchObject({
        closeTransactionSignature: evidence.closeTransactionSignature,
        closeFeePayerAddress: owner
      });
    });

    it("keeps an unverified account pending, with a fixed reason code, and never touches a verified close", async () => {
      const { ws, contributor, tokenAccountAddress } = await readyAccount("close-pending");
      const pending = (reason: string, status: "reconciliation_required" | "manual_review" = "reconciliation_required") =>
        recordContributorConfidentialAccountCloseReconciliation(db, {
          workspaceId: ws.id, contributorId: contributor.id, tokenAccountAddress, status, reason
        });
      await expect(pending("close_history_incomplete")).resolves.toBe(true);
      expect(await accountRow(contributor.id)).toMatchObject({
        status: "ready",
        closeReconciliationStatus: "reconciliation_required",
        closeReconciliationReason: "close_history_incomplete"
      });
      await expect(pending("Free text with provider detail!")).rejects.toThrow(
        "CONFIDENTIAL_ACCOUNT_CLOSE_RECONCILIATION_REASON_INVALID"
      );
      await expect(pending("conflicting_close_evidence", "manual_review")).resolves.toBe(true);

      // Only the two documented states are storable.
      await expect(
        db.update(contributorConfidentialAccounts)
          .set({ closeReconciliationStatus: "verified" })
          .where(eq(contributorConfidentialAccounts.contributorId, contributor.id))
      ).rejects.toMatchObject({ cause: { code: "23514" } });

      // Pending accounts never complete offboarding.
      await expect(
        completeContributorOffboarding(db, {
          workspaceId: ws.id,
          contributorId: contributor.id,
          userId: contributor.user.id,
          walletAddress: contributor.user.wallet,
          closeTransactionSignature: null
        })
      ).resolves.toBe("not_found");
      const [contributorRow] = await db.select().from(contributors).where(eq(contributors.id, contributor.id));
      expect(contributorRow?.lifecycle).toBe("active");

      await recordContributorConfidentialAccountCloseVerified(db, {
        workspaceId: ws.id,
        contributorId: contributor.id,
        ownerWalletAddress: contributor.user.wallet,
        tokenAccountAddress,
        evidence: {
          closeTransactionSignature: unique("close"),
          closeFeePayerAddress: contributor.user.wallet,
          closeRentDestinationAddress: contributor.user.wallet,
          closedAt: null
        }
      });
      expect(await accountRow(contributor.id)).toMatchObject({
        status: "closed",
        closeReconciliationStatus: null,
        closeReconciliationReason: null,
        closeReconciliationCheckedAt: null
      });
      await expect(pending("close_history_incomplete")).resolves.toBe(false);
    });

    it("finishes offboarding against a close the contributor paid for, exactly once", async () => {
      const { ws, contributor, tokenAccountAddress } = await readyAccount("close-offboard");
      const owner = contributor.user.wallet;
      const closeSignature = unique("legacy-close");
      await recordContributorConfidentialAccountCloseVerified(db, {
        workspaceId: ws.id,
        contributorId: contributor.id,
        ownerWalletAddress: owner,
        tokenAccountAddress,
        evidence: {
          closeTransactionSignature: closeSignature,
          closeFeePayerAddress: owner,
          closeRentDestinationAddress: owner,
          closedAt: new Date("2020-11-02T00:00:00.000Z")
        }
      });
      const complete = () =>
        completeContributorOffboarding(db, {
          workspaceId: ws.id,
          contributorId: contributor.id,
          userId: contributor.user.id,
          walletAddress: owner,
          // A repeat request carries no signature: the verified close is the close of record.
          closeTransactionSignature: null
        });

      await expect(complete()).resolves.toBe("completed");
      const [left] = await db.select().from(contributors).where(eq(contributors.id, contributor.id));
      expect(left?.lifecycle).toBe("left");
      const [offboarding] = await db.select().from(contributorOffboarding).where(eq(contributorOffboarding.contributorId, contributor.id));
      expect(offboarding).toMatchObject({ status: "completed", closeTransactionSignature: closeSignature, manualAccountClose: true });
      const memberships = await db
        .select()
        .from(workspaceMemberships)
        .where(and(eq(workspaceMemberships.workspaceId, ws.id), eq(workspaceMemberships.userId, contributor.user.id)));
      expect(memberships).toEqual([]);

      const ledger = await db
        .select()
        .from(workspaceLedgerEntries)
        .where(and(
          eq(workspaceLedgerEntries.workspaceId, ws.id),
          eq(workspaceLedgerEntries.idempotencyKey, `contributor-offboarding:${contributor.id}`)
        ));
      expect(ledger).toHaveLength(1);
      expect(ledger[0]?.metadata).toMatchObject({ closeFeePayerAddress: owner, closeRentDestinationAddress: owner });
      expect(ledger[0]?.transactionSignature).toBe(closeSignature);

      await expect(complete()).resolves.toBe("already_completed");
      const notices = await db
        .select()
        .from(workspaceNotifications)
        .where(and(
          eq(workspaceNotifications.workspaceId, ws.id),
          eq(workspaceNotifications.eventKey, `contributor-offboarding-completed:${contributor.id}`)
        ));
      // One notice for the departing contributor and one per administrator, each exactly once.
      const own = notices.filter((notice) => notice.audience === "contributor_self");
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ recipientKey: contributor.user.id, contributorId: contributor.id });
      const administrators = notices.filter((notice) => notice.audience === "organization_admin");
      expect(administrators.map((notice) => notice.recipientKey)).toEqual([ws.admin.id]);
      expect(notices).toHaveLength(2);
      // The historical evidence was not rewritten by the repeat.
      expect(await accountRow(contributor.id)).toMatchObject({
        closeTransactionSignature: closeSignature,
        closeFeePayerAddress: owner
      });
    });

    it("clears every trace of an old close when the same contributor sets the account up again", async () => {
      const { ws, contributor, tokenAccountAddress } = await readyAccount("close-resetup");
      const owner = contributor.user.wallet;
      await recordContributorConfidentialAccountCloseVerified(db, {
        workspaceId: ws.id,
        contributorId: contributor.id,
        ownerWalletAddress: owner,
        tokenAccountAddress,
        evidence: {
          closeTransactionSignature: unique("close"),
          closeFeePayerAddress: GAS_TANK,
          closeRentDestinationAddress: owner,
          closedAt: null
        }
      });
      const freshAddress = unique("ata-new");
      await recordContributorConfidentialAccountSetup(db, {
        workspaceId: ws.id,
        contributorId: contributor.id,
        ownerWalletAddress: owner,
        tokenAccountAddress: freshAddress,
        transactionSignature: unique("setup-again")
      });
      expect(await accountRow(contributor.id)).toMatchObject({
        status: "ready",
        tokenAccountAddress: freshAddress,
        closeTransactionSignature: null,
        closedAt: null,
        closeFeePayerAddress: null,
        closeRentDestinationAddress: null,
        closeReconciliationStatus: null
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("sponsored Circle-USDC account creation lookup", () => {
    async function operation(
      workspaceId: string,
      input: { owner: string; status: string; actions?: string[]; type?: string }
    ) {
      await db.insert(gasTankOperations).values({
        workspaceId,
        idempotencyKey: randomUUID(),
        operationType: input.type ?? "contributor_cash_out",
        requestDigest: randomUUID(),
        status: input.status,
        operationData: { ownerAddress: input.owner, ...(input.actions ? { actions: input.actions } : {}) }
      });
    }

    it("counts only a cash-out of this workspace and wallet that creates the account, and ranks in-flight first", async () => {
      const ws = await newWorkspace("circle-ata");
      const other = await newWorkspace("circle-ata-other");
      const owner = unique("owner");
      const create = ["unwrap", "create_destination_account"];
      await expect(findSponsoredCircleAccountCreation(db, ws.id, owner)).resolves.toBe("none");

      // None of these spent anything on this wallet's account in this workspace.
      await operation(ws.id, { owner, status: "failed", actions: create });
      await operation(ws.id, { owner, status: "preparing", actions: create });
      await operation(ws.id, { owner, status: "prepared", actions: ["unwrap"] });
      await operation(ws.id, { owner, status: "prepared" });
      await operation(ws.id, { owner: unique("someone-else"), status: "prepared", actions: create });
      await operation(ws.id, { owner, status: "prepared", actions: create, type: "confidential_account_setup" });
      await operation(other.id, { owner, status: "finalized", actions: create });
      await expect(findSponsoredCircleAccountCreation(db, ws.id, owner)).resolves.toBe("none");

      await operation(ws.id, { owner, status: "finalized", actions: create });
      await expect(findSponsoredCircleAccountCreation(db, ws.id, owner)).resolves.toBe("paid");
      await operation(ws.id, { owner, status: "prepared", actions: create });
      await expect(findSponsoredCircleAccountCreation(db, ws.id, owner)).resolves.toBe("in_flight");
      // The same wallet is judged per workspace.
      await expect(findSponsoredCircleAccountCreation(db, other.id, owner)).resolves.toBe("paid");
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe("finalized Gas Tank balance checkpoints", () => {
    it("stores each observation once and serves it back by signature and by time", async () => {
      const ws = await newWorkspace("checkpoints");
      const base = new Date("2020-12-01T00:00:00.000Z");
      const entry = (offsetSeconds: number, post: bigint, extra: Record<string, unknown> = {}) => ({
        workspaceId: ws.id,
        gasTankAddress: GAS_TANK,
        signature: unique("sig"),
        slot: 1_000 + offsetSeconds,
        blockTime: new Date(base.getTime() + offsetSeconds * 1_000),
        preLamports: 0n,
        postLamports: post,
        feePayer: false,
        feeLamports: 0n,
        failed: false,
        ...extra
      });
      const first = entry(10, 20_000_000n);
      const second = entry(500, 19_995_000n, { feePayer: true, feeLamports: 5_000n, failed: true });
      await recordGasTankBalanceCheckpoints(db, [first, second]);
      // Recording again, even with a different value, never rewrites a finalized observation.
      await recordGasTankBalanceCheckpoints(db, [{ ...first, postLamports: 1n }]);

      const bySignature = await listGasTankBalanceCheckpoints(db, {
        workspaceId: ws.id, gasTankAddress: GAS_TANK, signatures: [first.signature, second.signature, unique("missing")]
      });
      expect(bySignature).toHaveLength(2);
      expect(bySignature.find((row) => row.signature === first.signature)).toMatchObject({
        postLamports: 20_000_000n, slot: first.slot, feePayer: false, failed: false
      });
      expect(bySignature.find((row) => row.signature === second.signature)).toMatchObject({
        feePayer: true, feeLamports: 5_000n, failed: true
      });

      const window = await listGasTankBalanceCheckpointsBetween(db, {
        workspaceId: ws.id,
        gasTankAddress: GAS_TANK,
        from: new Date(base.getTime()),
        to: new Date(base.getTime() + 100_000)
      });
      expect(window.map((row) => row.signature)).toEqual([first.signature]);
      await expect(listGasTankBalanceCheckpoints(db, { workspaceId: ws.id, gasTankAddress: GAS_TANK, signatures: [] })).resolves.toEqual([]);
      // Another workspace never sees them.
      const other = await newWorkspace("checkpoints-other");
      await expect(
        listGasTankBalanceCheckpoints(db, { workspaceId: other.id, gasTankAddress: GAS_TANK, signatures: [first.signature] })
      ).resolves.toEqual([]);
    });
  });
});

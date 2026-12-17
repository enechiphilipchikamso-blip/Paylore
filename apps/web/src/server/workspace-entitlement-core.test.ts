import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@paylore/database";

const getWorkspaceSubscription = vi.hoisted(() => vi.fn());
vi.mock("@paylore/database", () => ({ getWorkspaceSubscription }));

import {
  assertGasTankTopUpAllowed,
  assertWorkspaceActiveForPaidOperation,
  authorizeWorkspaceOperation,
  readWorkspaceEntitlement,
  WorkspaceArchiveOperationDeniedError
} from "./workspace-entitlement-core";
import { PAID_ONLY_OPERATIONS } from "./workspace-operation-policy";

const db = {} as Database;
const paidThrough = new Date("2026-11-30T09:15:30.250Z");
const before = new Date(paidThrough.getTime() - 1);
const after = new Date(paidThrough.getTime() + 1);

function subscription(overrides: Record<string, unknown> = {}) {
  return { workspaceId: "workspace-a", status: "active", periodEnd: paidThrough, ...overrides };
}

describe("exact paid-through boundary", () => {
  beforeEach(() => getWorkspaceSubscription.mockReset());
  afterEach(() => vi.useRealTimers());

  it.each([
    { label: "1 ms before", now: before, expected: "active" },
    { label: "exactly at", now: paidThrough, expected: "archive" },
    { label: "1 ms after", now: after, expected: "archive" }
  ] as const)("resolves $label the paid-through time as $expected", async ({ now, expected }) => {
    getWorkspaceSubscription.mockResolvedValue(subscription());
    const state = await readWorkspaceEntitlement(db, "workspace-a", now);
    expect(state.entitlement).toBe(expected);
    expect(state.paidThroughBoundary).toEqual(paidThrough);
  });

  it("reads the stored subscription and the boundary against one trusted clock reading", async () => {
    getWorkspaceSubscription.mockResolvedValue(subscription());
    await readWorkspaceEntitlement(db, "workspace-a", paidThrough);
    expect(getWorkspaceSubscription).toHaveBeenCalledWith(db, "workspace-a", paidThrough);
  });

  it("uses server time when no clock is passed, so a caller cannot choose the instant", async () => {
    getWorkspaceSubscription.mockResolvedValue(subscription());
    vi.useFakeTimers();
    vi.setSystemTime(before);
    expect((await readWorkspaceEntitlement(db, "workspace-a")).entitlement).toBe("active");
    vi.setSystemTime(paidThrough);
    expect((await readWorkspaceEntitlement(db, "workspace-a")).entitlement).toBe("archive");
  });

  it("is Archive from the boundary even when the stored status is still active and nothing has run since", async () => {
    // No scheduled job, no visit: the row still says active, ninety days late.
    getWorkspaceSubscription.mockResolvedValue(subscription());
    const late = new Date(paidThrough.getTime() + 90 * 24 * 60 * 60 * 1000);
    expect((await readWorkspaceEntitlement(db, "workspace-a", late)).entitlement).toBe("archive");

    getWorkspaceSubscription.mockResolvedValue(subscription({ status: "cancel_scheduled" }));
    expect((await readWorkspaceEntitlement(db, "workspace-a", paidThrough)).entitlement).toBe("archive");
    expect((await readWorkspaceEntitlement(db, "workspace-a", before)).entitlement).toBe("active");
  });

  it.each([
    ["no subscription at all", null],
    ["a subscription that never activated", subscription({ status: "pending", periodEnd: null })],
    ["an archived row", subscription({ status: "archived", periodEnd: new Date(paidThrough.getTime() + 86_400_000) })],
    ["an expired status inside the old period", subscription({ status: "expired" })]
  ])("is never Active for %s", async (_label, row) => {
    getWorkspaceSubscription.mockResolvedValue(row);
    const state = await readWorkspaceEntitlement(db, "workspace-a", before);
    expect(state.entitlement).toBe("archive");
  });

  it("does not restore Active for a renewal that is only pending, but does for a verified one", async () => {
    // A pending or failed renewal never touches the subscription row, so the row is the same.
    getWorkspaceSubscription.mockResolvedValue(subscription());
    const hourLater = new Date(paidThrough.getTime() + 3_600_000);
    expect((await readWorkspaceEntitlement(db, "workspace-a", hourLater)).entitlement).toBe("archive");

    // A verified payment moves the boundary; Active holds until exactly the new boundary.
    const renewedThrough = new Date("2026-12-30T09:15:30.250Z");
    getWorkspaceSubscription.mockResolvedValue(subscription({ periodEnd: renewedThrough }));
    expect((await readWorkspaceEntitlement(db, "workspace-a", hourLater)).entitlement).toBe("active");
    expect((await readWorkspaceEntitlement(db, "workspace-a", new Date(renewedThrough.getTime() - 1))).entitlement)
      .toBe("active");
    expect((await readWorkspaceEntitlement(db, "workspace-a", renewedThrough)).entitlement).toBe("archive");
  });

  it("evaluates only the requested workspace's own subscription", async () => {
    getWorkspaceSubscription.mockImplementation(async (_db: unknown, workspaceId: string) =>
      workspaceId === "workspace-b"
        ? subscription({ workspaceId, periodEnd: new Date(paidThrough.getTime() + 86_400_000) })
        : subscription({ workspaceId })
    );
    expect((await readWorkspaceEntitlement(db, "workspace-b", after)).entitlement).toBe("active");
    expect((await readWorkspaceEntitlement(db, "workspace-a", after)).entitlement).toBe("archive");
  });
});

describe("every request kind follows the same boundary", () => {
  beforeEach(() => {
    getWorkspaceSubscription.mockReset();
    getWorkspaceSubscription.mockResolvedValue(subscription());
  });

  it.each(PAID_ONLY_OPERATIONS)("allows %s until the boundary and denies it from the boundary", async (operation) => {
    const allowed = await authorizeWorkspaceOperation(db, {
      workspaceId: "workspace-a",
      role: "organization_admin",
      request: { kind: "paid_only", operation },
      now: before
    });
    expect(allowed.decision).toMatchObject({ allowed: true, entitlement: "active" });

    for (const now of [paidThrough, after]) {
      const denied = await authorizeWorkspaceOperation(db, {
        workspaceId: "workspace-a",
        role: "organization_admin",
        request: { kind: "paid_only", operation },
        now
      });
      expect(denied.decision).toEqual({ allowed: false, entitlement: "archive", code: "workspace_read_only" });
    }
  });

  it("applies the same clock to the service-level guards", async () => {
    await expect(assertWorkspaceActiveForPaidOperation(db, "workspace-a", "gas_tank_initialize", before)).resolves.toBeUndefined();
    await expect(assertWorkspaceActiveForPaidOperation(db, "workspace-a", "gas_tank_initialize", paidThrough))
      .rejects.toMatchObject({ code: "workspace_read_only" });
    await expect(assertGasTankTopUpAllowed(db, "workspace-a", before)).resolves.toBeUndefined();
    await expect(assertGasTankTopUpAllowed(db, "workspace-a", paidThrough)).rejects.toBeInstanceOf(
      WorkspaceArchiveOperationDeniedError
    );
    await expect(assertGasTankTopUpAllowed(db, "workspace-a", after)).rejects.toMatchObject({
      code: "gas_tank_top_up_unavailable_in_archive"
    });
  });

  it("switches sponsored cash-out and CloseAccount from direct sponsorship to the frozen budget exactly at the boundary", async () => {
    for (const operation of ["contributor_cash_out", "confidential_account_close"] as const) {
      const active = await authorizeWorkspaceOperation(db, {
        workspaceId: "workspace-a",
        role: "contributor",
        request: { kind: "sponsored", operation },
        now: before
      });
      expect(active.decision).toMatchObject({
        allowed: true,
        entitlement: "active",
        sponsorship: { feePayer: "gas_tank", archiveBudgetRequired: false }
      });
      const archive = await authorizeWorkspaceOperation(db, {
        workspaceId: "workspace-a",
        role: "contributor",
        request: { kind: "sponsored", operation },
        now: paidThrough
      });
      expect(archive.decision).toMatchObject({
        allowed: true,
        entitlement: "archive",
        sponsorship: { feePayer: "gas_tank", archiveBudgetRequired: true }
      });
    }
  });

  it("keeps Gas Tank viewing available in both states and top-up available only before the boundary", async () => {
    for (const now of [before, paidThrough, after]) {
      const view = await authorizeWorkspaceOperation(db, {
        workspaceId: "workspace-a",
        role: "organization_admin",
        request: { kind: "gas_tank_view" },
        now
      });
      expect(view.decision.allowed).toBe(true);
    }
    const topUp = (now: Date) => authorizeWorkspaceOperation(db, {
      workspaceId: "workspace-a",
      role: "organization_admin",
      request: { kind: "gas_tank_top_up" },
      now
    });
    expect((await topUp(before)).decision.allowed).toBe(true);
    expect((await topUp(paidThrough)).decision).toMatchObject({
      allowed: false,
      code: "gas_tank_top_up_unavailable_in_archive"
    });
  });

  it("does not let a non-administrator past a paid-only operation in either state", async () => {
    for (const role of ["finance_auditor", "contributor"] as const) {
      for (const now of [before, after]) {
        const result = await authorizeWorkspaceOperation(db, {
          workspaceId: "workspace-a",
          role,
          request: { kind: "paid_only", operation: "payroll_create" },
          now
        });
        expect(result.decision.allowed).toBe(false);
      }
    }
  });
});

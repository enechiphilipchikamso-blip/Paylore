import { describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import {
  completeContributorOffboarding,
  recordContributorConfidentialAccountCloseReconciliation,
  recordContributorConfidentialAccountCloseVerified,
  type ContributorConfidentialAccountCloseEvidence
} from "./repositories";
import {
  contributorConfidentialAccounts,
  contributorOffboarding,
  contributors,
  payrollAllocations,
  workspaceLedgerEntries,
  workspaceMemberships,
  workspaceNotifications
} from "./schema";

type Row = Record<string, unknown>;
type Write = { table: unknown; method: string; value?: unknown };

function selectBuilder(rowsByTable: Map<unknown, unknown[]>, locks: string[]) {
  let source: unknown;
  const builder: Record<string, any> = {};
  builder.from = vi.fn((table: unknown) => {
    source = table;
    return builder;
  });
  for (const method of ["innerJoin", "where", "orderBy", "limit"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.for = vi.fn((strength: string) => {
    locks.push(strength);
    return builder;
  });
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(rowsByTable.get(source) ?? []).then(resolve, reject);
  return builder;
}

function updateBuilder(table: unknown, result: unknown[], writes: Write[]) {
  const builder: Record<string, any> = {};
  builder.set = vi.fn((value: unknown) => {
    writes.push({ table, method: "set", value });
    return builder;
  });
  builder.where = vi.fn(() => builder);
  builder.returning = vi.fn(() => builder);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function fakeDatabase(
  rowsByTable: Map<unknown, unknown[]>,
  options: { updateResult?: unknown[] } = {}
) {
  const writes: Write[] = [];
  const locks: string[] = [];
  const tx = {
    select: vi.fn(() => selectBuilder(rowsByTable, locks)),
    update: vi.fn((table: unknown) => updateBuilder(table, options.updateResult ?? [], writes)),
    delete: vi.fn((table: unknown) => updateBuilder(table, [], writes)),
    insert: vi.fn((table: unknown) => {
      const builder: Record<string, any> = {};
      builder.values = vi.fn((next: unknown) => {
        writes.push({ table, method: "values", value: next });
        return builder;
      });
      builder.onConflictDoNothing = vi.fn(() => builder);
      builder.onConflictDoUpdate = vi.fn((config: unknown) => {
        writes.push({ table, method: "onConflictDoUpdate", value: config });
        return builder;
      });
      builder.returning = vi.fn(() => builder);
      builder.then = (resolve: (result: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject);
      return builder;
    })
  };
  const db = {
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
    update: vi.fn((table: unknown) => updateBuilder(table, options.updateResult ?? [], writes))
  } as unknown as Database;
  return { db, tx, writes, locks };
}

const now = new Date("2026-12-13T10:00:00.000Z");
const closedAt = new Date("2026-12-01T08:30:00.000Z");
const evidence: ContributorConfidentialAccountCloseEvidence = {
  closeTransactionSignature: "legacy-close-signature",
  closeFeePayerAddress: "contributor-wallet",
  closeRentDestinationAddress: "contributor-wallet",
  closedAt
};
const verifyInput = {
  workspaceId: "workspace-a",
  contributorId: "contributor-a",
  ownerWalletAddress: "contributor-wallet",
  tokenAccountAddress: "token-account-a",
  evidence,
  now
};

describe("recordContributorConfidentialAccountCloseVerified", () => {
  it("moves a ready account to closed and keeps who paid and who received the rent", async () => {
    const { db, writes, locks } = fakeDatabase(new Map([
      [contributorConfidentialAccounts, [{ status: "ready", closeTransactionSignature: null }]]
    ]));
    await expect(recordContributorConfidentialAccountCloseVerified(db, verifyInput)).resolves.toBe("closed");
    // The row is locked, so two requests verifying the same close cannot both write it.
    expect(locks).toEqual(["update"]);
    expect(writes).toEqual([{
      table: contributorConfidentialAccounts,
      method: "set",
      value: {
        status: "closed",
        closeTransactionSignature: "legacy-close-signature",
        closedAt,
        closeFeePayerAddress: "contributor-wallet",
        closeRentDestinationAddress: "contributor-wallet",
        closeReconciliationStatus: null,
        closeReconciliationReason: null,
        closeReconciliationCheckedAt: null,
        updatedAt: now
      }
    }]);
  });

  it("uses the time of verification when the chain reports no block time", async () => {
    const { db, writes } = fakeDatabase(new Map([
      [contributorConfidentialAccounts, [{ status: "ready", closeTransactionSignature: null }]]
    ]));
    await recordContributorConfidentialAccountCloseVerified(db, {
      ...verifyInput, evidence: { ...evidence, closedAt: null }
    });
    expect(writes[0]?.value).toMatchObject({ closedAt: now });
  });

  it("never rewrites a close that is already recorded", async () => {
    const { db, writes } = fakeDatabase(new Map([
      [contributorConfidentialAccounts, [{ status: "closed", closeTransactionSignature: "first-close-signature" }]]
    ]));
    await expect(recordContributorConfidentialAccountCloseVerified(db, {
      ...verifyInput, evidence: { ...evidence, closeTransactionSignature: "second-signature" }
    })).resolves.toBe("already_closed");
    expect(writes).toEqual([]);
  });

  it("repairs a closed account that has no recorded close", async () => {
    const { db, writes } = fakeDatabase(new Map([
      [contributorConfidentialAccounts, [{ status: "closed", closeTransactionSignature: null }]]
    ]));
    await expect(recordContributorConfidentialAccountCloseVerified(db, verifyInput)).resolves.toBe("closed");
    expect(writes).toHaveLength(1);
  });

  it.each([
    ["no matching account for this workspace, contributor, wallet and token account", []],
    ["an account that was never made ready", [{ status: "setup_pending", closeTransactionSignature: null }]]
  ])("changes nothing for %s", async (_label, rows) => {
    const { db, writes } = fakeDatabase(new Map([[contributorConfidentialAccounts, rows]]));
    await expect(recordContributorConfidentialAccountCloseVerified(db, verifyInput)).resolves.toBe("not_found");
    expect(writes).toEqual([]);
  });
});

describe("recordContributorConfidentialAccountCloseReconciliation", () => {
  it("records a retryable or manual-review state with a fixed reason and the check time", async () => {
    const { db, writes } = fakeDatabase(new Map(), { updateResult: [{ contributorId: "contributor-a" }] });
    await expect(recordContributorConfidentialAccountCloseReconciliation(db, {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      tokenAccountAddress: "token-account-a",
      status: "reconciliation_required",
      reason: "close_transaction_not_found",
      now
    })).resolves.toBe(true);
    expect(writes).toEqual([{
      table: contributorConfidentialAccounts,
      method: "set",
      value: {
        closeReconciliationStatus: "reconciliation_required",
        closeReconciliationReason: "close_transaction_not_found",
        closeReconciliationCheckedAt: now,
        updatedAt: now
      }
    }]);
  });

  it("reports false when no ready account matched, so a verified close is never touched", async () => {
    const { db } = fakeDatabase(new Map(), { updateResult: [] });
    await expect(recordContributorConfidentialAccountCloseReconciliation(db, {
      workspaceId: "workspace-a",
      contributorId: "contributor-a",
      tokenAccountAddress: "token-account-a",
      status: "manual_review",
      reason: "stored_account_mismatch",
      now
    })).resolves.toBe(false);
  });

  it.each(["", "Close Failed: https://rpc.example/?key=SECRET", "UPPER", "has space", "x".repeat(65)])(
    "refuses to persist anything but a fixed reason code (%j)",
    async (reason) => {
      const { db, writes } = fakeDatabase(new Map());
      await expect(recordContributorConfidentialAccountCloseReconciliation(db, {
        workspaceId: "workspace-a",
        contributorId: "contributor-a",
        tokenAccountAddress: "token-account-a",
        status: "manual_review",
        reason
      })).rejects.toThrow("CONFIDENTIAL_ACCOUNT_CLOSE_RECONCILIATION_REASON_INVALID");
      expect(writes).toEqual([]);
    }
  );
});

describe("completeContributorOffboarding against a verified prior close", () => {
  const input = {
    workspaceId: "workspace-a",
    contributorId: "contributor-a",
    userId: "contributor-user",
    walletAddress: "contributor-wallet",
    now
  };
  function rows(account: Row | null) {
    return new Map<unknown, unknown[]>([
      [contributors, [{ id: "contributor-a", displayName: "Ada Example", lifecycle: "active", linkedUserId: "contributor-user" }]],
      [payrollAllocations, []],
      [contributorConfidentialAccounts, account ? [account] : []],
      [workspaceMemberships, [{ userId: "admin-a", role: "organization_admin" }]]
    ]);
  }
  const verifiedClose = {
    status: "closed",
    closeTransactionSignature: "recorded-close-signature",
    closeFeePayerAddress: "contributor-wallet",
    closeRentDestinationAddress: "contributor-wallet"
  };
  const valuesOf = (writes: Write[], table: unknown) =>
    writes.filter((write) => write.table === table && write.method === "values")
      .flatMap((write) => Array.isArray(write.value) ? write.value : [write.value]) as Row[];

  it("completes against the recorded close without any signature and never rewrites its evidence", async () => {
    const { db, writes } = fakeDatabase(rows(verifiedClose));
    await expect(completeContributorOffboarding(db, { ...input, closeTransactionSignature: null }))
      .resolves.toBe("completed");

    // The departure is a manual close even though this call carried no signature.
    const [offboarding] = valuesOf(writes, contributorOffboarding);
    expect(offboarding).toMatchObject({
      manualAccountClose: true, closeTransactionSignature: "recorded-close-signature", status: "completed"
    });
    // The account row already holds the close of record, so it is left exactly as it was.
    expect(writes.some((write) => write.table === contributorConfidentialAccounts)).toBe(false);
    // Who paid and who received the rent stay on the departure's ledger entry.
    const [ledger] = valuesOf(writes, workspaceLedgerEntries);
    expect(ledger).toMatchObject({
      transactionSignature: "recorded-close-signature",
      metadata: {
        manualAccountClose: true,
        closeFeePayerAddress: "contributor-wallet",
        closeRentDestinationAddress: "contributor-wallet"
      }
    });
    expect(valuesOf(writes, workspaceNotifications)).toContainEqual(expect.objectContaining({
      recipientKey: "contributor-user",
      eventKey: "contributor-offboarding-completed:contributor-a",
      body: expect.stringContaining("Your wallet closed the confidential account")
    }));
  });

  it("prefers the recorded close over a different signature supplied with the request", async () => {
    const { db, writes } = fakeDatabase(rows(verifiedClose));
    await completeContributorOffboarding(db, { ...input, closeTransactionSignature: "other-signature" });
    expect(valuesOf(writes, contributorOffboarding)[0]).toMatchObject({
      closeTransactionSignature: "recorded-close-signature"
    });
    expect(writes.some((write) => write.table === contributorConfidentialAccounts)).toBe(false);
  });

  it("still closes the account record when a verified signature accompanies a ready account", async () => {
    const { db, writes } = fakeDatabase(rows({
      status: "ready", closeTransactionSignature: null, closeFeePayerAddress: null, closeRentDestinationAddress: null
    }));
    await expect(completeContributorOffboarding(db, { ...input, closeTransactionSignature: "fresh-close-signature" }))
      .resolves.toBe("completed");
    const accountWrite = writes.find((write) => write.table === contributorConfidentialAccounts);
    expect(accountWrite?.value).toMatchObject({
      status: "closed",
      closeTransactionSignature: "fresh-close-signature",
      closedAt: now,
      closeReconciliationStatus: null,
      closeReconciliationReason: null,
      closeReconciliationCheckedAt: null
    });
    // No fee payer or rent destination was verified on this path, so none is invented.
    const [ledger] = valuesOf(writes, workspaceLedgerEntries);
    expect(ledger?.metadata).toEqual({ manualAccountClose: true, departureMode: "manual_close_and_leave" });
  });

  it("does not let a ready account leave without a close", async () => {
    const { db, writes } = fakeDatabase(rows({
      status: "ready", closeTransactionSignature: null, closeFeePayerAddress: null, closeRentDestinationAddress: null
    }));
    await expect(completeContributorOffboarding(db, { ...input, closeTransactionSignature: null }))
      .resolves.toBe("not_found");
    expect(writes).toEqual([]);
  });

  it("leaves without a close when the account was never configured", async () => {
    const { db, writes } = fakeDatabase(rows(null));
    await expect(completeContributorOffboarding(db, { ...input, closeTransactionSignature: null }))
      .resolves.toBe("completed");
    expect(valuesOf(writes, contributorOffboarding)[0]).toMatchObject({ manualAccountClose: false });
  });
});

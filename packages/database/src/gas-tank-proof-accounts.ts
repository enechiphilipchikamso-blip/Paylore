import { and, asc, eq, gt, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "./client";
import { gasTankProofAccounts } from "./schema";

/**
 * Subledger of the temporary proof-context and proof-record accounts that the Gas Tank funded.
 *
 * Every row binds one account to the operation that created it, the payer, the owning
 * program, the close authority and the exact refund destination. Locked-rent accounting and
 * the credit back to the Archive budget read only this ledger, never a balance or an address
 * a caller supplied.
 */

const LAMPORTS_PATTERN = /^(0|[1-9][0-9]*)$/;
const U64_MAX = (1n << 64n) - 1n;

export type GasTankProofAccountKind = "zk_context_state" | "record";
export type GasTankProofAccountState = "creating" | "open" | "closed" | "abandoned" | "unknown";

function assertLamports(value: string): void {
  if (!LAMPORTS_PATTERN.test(value) || BigInt(value) > U64_MAX) {
    throw new Error("Invalid lamport amount.");
  }
}

export type GasTankProofAccountInput = {
  workspaceId: string;
  parentOperationId: string | null;
  address: string;
  kind: GasTankProofAccountKind;
  payerAddress: string;
  ownerProgram: string;
  closeAuthority: string;
  refundDestination: string;
  /** Known only once the Gas Tank has signed; the account is recorded before that. */
  creationSignature?: string | null;
  creationBlockhash?: string | null;
  fundedLamports: string;
  now?: Date;
};

/**
 * Records an account the Gas Tank is about to fund, before it signs anything. Idempotent per
 * (workspace, address): a repeat with the same facts returns the existing row, and a repeat with
 * different facts (another payer, authority, destination, owner program, parent operation,
 * signature or amount) is a conflict that is never overwritten.
 */
export async function recordGasTankProofAccount(
  db: Database,
  input: GasTankProofAccountInput
): Promise<
  | { status: "recorded" | "existing"; account: typeof gasTankProofAccounts.$inferSelect }
  | { status: "conflict" }
> {
  assertLamports(input.fundedLamports);
  const now = input.now ?? new Date();
  const inserted = await db
    .insert(gasTankProofAccounts)
    .values({
      workspaceId: input.workspaceId,
      parentOperationId: input.parentOperationId,
      address: input.address,
      kind: input.kind,
      payerAddress: input.payerAddress,
      ownerProgram: input.ownerProgram,
      closeAuthority: input.closeAuthority,
      refundDestination: input.refundDestination,
      creationSignature: input.creationSignature ?? null,
      creationBlockhash: input.creationBlockhash ?? null,
      fundedLamports: input.fundedLamports,
      state: "creating",
      createdAt: now,
      updatedAt: now
    })
    .onConflictDoNothing({
      target: [gasTankProofAccounts.workspaceId, gasTankProofAccounts.address]
    })
    .returning();
  if (inserted[0]) return { status: "recorded", account: inserted[0] };
  const existing = await getGasTankProofAccount(db, input.workspaceId, input.address);
  if (
    existing &&
    existing.payerAddress === input.payerAddress &&
    existing.ownerProgram === input.ownerProgram &&
    existing.closeAuthority === input.closeAuthority &&
    existing.refundDestination === input.refundDestination &&
    existing.fundedLamports === input.fundedLamports &&
    existing.parentOperationId === input.parentOperationId &&
    (!input.creationSignature || !existing.creationSignature || existing.creationSignature === input.creationSignature)
  ) {
    return { status: "existing", account: existing };
  }
  return { status: "conflict" };
}

/**
 * Binds the Gas Tank signature (the transaction signature) and blockhash of the creating
 * transaction to every account that transaction creates. Runs after signing and before sending,
 * so a signature that can land on chain is always already recorded. A different signature for an
 * account that already has one is refused.
 */
export async function bindGasTankProofAccountCreation(
  db: Database,
  input: {
    workspaceId: string;
    addresses: readonly string[];
    creationSignature: string;
    creationBlockhash: string | null;
    now?: Date;
  }
): Promise<boolean> {
  if (input.addresses.length === 0) return true;
  const now = input.now ?? new Date();
  const rows = await db
    .update(gasTankProofAccounts)
    .set({
      creationSignature: input.creationSignature,
      ...(input.creationBlockhash ? { creationBlockhash: input.creationBlockhash } : {}),
      updatedAt: now
    })
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      inArray(gasTankProofAccounts.address, [...input.addresses]),
      inArray(gasTankProofAccounts.state, ["creating"]),
      sql`(${gasTankProofAccounts.creationSignature} is null or ${gasTankProofAccounts.creationSignature} = ${input.creationSignature})`
    ))
    .returning({ id: gasTankProofAccounts.id });
  return rows.length === input.addresses.length;
}

export async function getGasTankProofAccount(
  db: Database,
  workspaceId: string,
  address: string
) {
  const rows = await db
    .select()
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, workspaceId),
      eq(gasTankProofAccounts.address, address)
    ))
    .limit(1);
  return rows[0] ?? null;
}

export async function listGasTankProofAccountsForOperation(
  db: Database,
  workspaceId: string,
  parentOperationId: string
) {
  return db
    .select()
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, workspaceId),
      eq(gasTankProofAccounts.parentOperationId, parentOperationId)
    ))
    .orderBy(asc(gasTankProofAccounts.createdAt))
    .limit(50);
}

/**
 * Marks the account open after finalized chain evidence shows it exists with the recorded
 * funding. Only `creating` or `unknown` rows move; a closed row never reopens.
 */
export async function markGasTankProofAccountOpen(
  db: Database,
  input: {
    workspaceId: string;
    address: string;
    creationBlockTime: Date | null;
    now?: Date;
  }
): Promise<boolean> {
  const now = input.now ?? new Date();
  const rows = await db
    .update(gasTankProofAccounts)
    .set({
      state: "open",
      creationBlockTime: input.creationBlockTime,
      verifiedAt: now,
      updatedAt: now
    })
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      eq(gasTankProofAccounts.address, input.address),
      inArray(gasTankProofAccounts.state, ["creating", "unknown"])
    ))
    .returning({ id: gasTankProofAccounts.id });
  return rows.length === 1;
}

/** Evidence is incomplete or conflicting: nothing is credited until a later check resolves it. */
export async function markGasTankProofAccountUnknown(
  db: Database,
  input: { workspaceId: string; address: string; now?: Date }
): Promise<boolean> {
  const rows = await db
    .update(gasTankProofAccounts)
    .set({ state: "unknown", updatedAt: input.now ?? new Date() })
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      eq(gasTankProofAccounts.address, input.address),
      inArray(gasTankProofAccounts.state, ["creating", "open"])
    ))
    .returning({ id: gasTankProofAccounts.id });
  return rows.length === 1;
}

/** The creating transaction is proven never to have landed, so the account never existed. */
export async function markGasTankProofAccountAbandoned(
  db: Database,
  input: { workspaceId: string; address: string; now?: Date }
): Promise<boolean> {
  const now = input.now ?? new Date();
  const rows = await db
    .update(gasTankProofAccounts)
    .set({ state: "abandoned", verifiedAt: now, updatedAt: now })
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      eq(gasTankProofAccounts.address, input.address),
      inArray(gasTankProofAccounts.state, ["creating", "unknown"])
    ))
    .returning({ id: gasTankProofAccounts.id });
  return rows.length === 1;
}

export type MarkProofAccountClosedResult =
  | { status: "closed"; account: typeof gasTankProofAccounts.$inferSelect }
  | { status: "already_closed"; account: typeof gasTankProofAccounts.$inferSelect }
  | { status: "conflict" }
  | { status: "not_found" };

/**
 * Records the verified close of an account: its close signature, the finalized block time and
 * the lamports that actually reached the refund destination. A second close with the same
 * signature is a no-op; a different signature never overwrites the first.
 */
export async function markGasTankProofAccountClosed(
  db: Database,
  input: {
    workspaceId: string;
    address: string;
    closeSignature: string;
    closeBlockTime: Date | null;
    returnedLamports: string;
    /** The verified creation time, for an account whose creation was only proven together with its close. */
    creationBlockTime?: Date | null;
    now?: Date;
  }
): Promise<MarkProofAccountClosedResult> {
  assertLamports(input.returnedLamports);
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(gasTankProofAccounts)
      .where(and(
        eq(gasTankProofAccounts.workspaceId, input.workspaceId),
        eq(gasTankProofAccounts.address, input.address)
      ))
      .for("update")
      .limit(1);
    const account = rows[0];
    if (!account) return { status: "not_found" as const };
    if (account.state === "closed") {
      return account.closeSignature === input.closeSignature
        ? { status: "already_closed" as const, account }
        : { status: "conflict" as const };
    }
    // An account proven never to have existed cannot have been closed.
    if (account.state === "abandoned") return { status: "conflict" as const };
    const updated = await tx
      .update(gasTankProofAccounts)
      .set({
        state: "closed",
        closeSignature: input.closeSignature,
        closeBlockTime: input.closeBlockTime,
        returnedLamports: input.returnedLamports,
        ...(!account.creationBlockTime && input.creationBlockTime
          ? { creationBlockTime: input.creationBlockTime }
          : {}),
        verifiedAt: now,
        updatedAt: now
      })
      .where(eq(gasTankProofAccounts.id, account.id))
      .returning();
    return { status: "closed" as const, account: updated[0] ?? account };
  });
}

/**
 * Accounts that might have been locked at the cutoff: created definitely before it and either
 * still recorded open (the caller re-verifies they still exist on chain) or closed
 * definitely after it with a verified refund.
 */
export async function listProofAccountCandidatesLockedAtCutoff(
  db: Database,
  input: { workspaceId: string; createdBefore: Date; closedAfter: Date }
) {
  return db
    .select()
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, input.workspaceId),
      isNotNull(gasTankProofAccounts.creationBlockTime),
      lt(gasTankProofAccounts.creationBlockTime, input.createdBefore),
      or(
        eq(gasTankProofAccounts.state, "open"),
        and(
          eq(gasTankProofAccounts.state, "closed"),
          gt(gasTankProofAccounts.closeBlockTime, input.closedAfter)
        )
      )
    ))
    .limit(500);
}

/**
 * Accounts of a workspace whose creation or closure has not been established from finalized
 * evidence yet. The Archive budget verifies these before it counts locked rent.
 */
export async function listGasTankProofAccountsAwaitingVerification(
  db: Database,
  workspaceId: string,
  limit = 100
) {
  return db
    .select()
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, workspaceId),
      inArray(gasTankProofAccounts.state, ["creating", "unknown"])
    ))
    .orderBy(asc(gasTankProofAccounts.createdAt))
    .limit(Math.max(1, Math.min(limit, 200)));
}

/** Open or unresolved accounts of an operation, the ones a cleanup may still have to close. */
export async function listUnclosedGasTankProofAccounts(
  db: Database,
  workspaceId: string,
  parentOperationId: string
) {
  return db
    .select()
    .from(gasTankProofAccounts)
    .where(and(
      eq(gasTankProofAccounts.workspaceId, workspaceId),
      eq(gasTankProofAccounts.parentOperationId, parentOperationId),
      inArray(gasTankProofAccounts.state, ["creating", "open", "unknown"])
    ))
    .orderBy(asc(gasTankProofAccounts.createdAt))
    .limit(50);
}

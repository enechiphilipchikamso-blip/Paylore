import "server-only";

import {
  recordContributorConfidentialAccountCloseReconciliation,
  recordContributorConfidentialAccountCloseVerified,
  type Database
} from "@paylore/database";
import {
  reconcileConfidentialAccountClose,
  type ConfidentialAccountChainRead,
  type ConfidentialAccountCloseConflictReason,
  type ConfidentialAccountCloseRetryableReason
} from "./solana/confidential-account-verification";

export type ContributorAccountCloseResolution =
  /** There is no confidential account that has to be closed before leaving. */
  | { status: "not_applicable" }
  /** The exact token account still exists on-chain, so the Gas-Tank-sponsored close is still required. */
  | { status: "open" }
  /**
   * The account is closed and the close is verified and recorded (`closed`). Offboarding may
   * advance. `alreadyRecorded` is true when an earlier request had verified it first.
   */
  | { status: "closed_verified"; closeTransactionSignature: string; alreadyRecorded: boolean }
  | { status: "reconciliation_required"; reason: ConfidentialAccountCloseRetryableReason }
  | { status: "manual_review"; reason: ConfidentialAccountCloseConflictReason }
  /** The chain could not be read (or the record changed underneath the check). Nothing was recorded. */
  | { status: "unavailable" };

/**
 * Reconciles a contributor's recorded confidential account with the chain before offboarding.
 *
 * An application state of `ready` can be stale: the contributor may already have closed the
 * account, with their own SOL before eligible closes became Gas-Tank-only or outside the app.
 * Closing it again is impossible and demanding a sponsored close would leave them unable to
 * leave. So the chain is asked first. The close is accepted only with finalized evidence for the
 * exact account (see `reconcileConfidentialAccountClose`); a verified close is recorded once and
 * kept as history, and anything incomplete or contradictory is recorded as a reconciliation
 * state and never completes offboarding.
 *
 * Every write is scoped to this workspace and contributor, so a wallet that belongs to several
 * workspaces cannot have one workspace's record settled by another's.
 */
export async function resolveContributorAccountClose(
  db: Database,
  input: {
    workspaceId: string;
    contributorId: string;
    /** The authenticated wallet of the contributor leaving. */
    walletAddress: string;
    mintAddress: string | null;
    account: {
      ownerWalletAddress: string;
      tokenAccountAddress: string;
      status: string;
      closeTransactionSignature: string | null;
    } | null;
    /** A transaction the caller believes closed the account. It is only ever a hint. */
    hintSignature?: string | null;
  },
  options: { read?: ConfidentialAccountChainRead; now?: () => Date } = {}
): Promise<ContributorAccountCloseResolution> {
  const { account } = input;
  if (!account) return { status: "not_applicable" };
  if (account.status === "closed" && account.closeTransactionSignature) {
    // Verified and recorded earlier (for example by the check that ran before this request).
    return {
      status: "closed_verified",
      closeTransactionSignature: account.closeTransactionSignature,
      alreadyRecorded: true
    };
  }
  if (account.status !== "ready") return { status: "not_applicable" };
  if (!input.mintAddress) return { status: "unavailable" };

  const now = options.now ?? (() => new Date());
  const outcome = await reconcileConfidentialAccountClose(
    {
      walletAddress: input.walletAddress,
      mintAddress: input.mintAddress,
      storedTokenAccountAddress: account.tokenAccountAddress,
      hintSignature: input.hintSignature ?? null
    },
    { read: options.read }
  );

  if (outcome.status === "open") return { status: "open" };
  if (outcome.status === "unavailable") return { status: "unavailable" };

  if (outcome.status === "closed_verified") {
    const recorded = await recordContributorConfidentialAccountCloseVerified(db, {
      workspaceId: input.workspaceId,
      contributorId: input.contributorId,
      ownerWalletAddress: input.walletAddress,
      tokenAccountAddress: account.tokenAccountAddress,
      evidence: {
        closeTransactionSignature: outcome.evidence.signature,
        closeFeePayerAddress: outcome.evidence.feePayerAddress,
        closeRentDestinationAddress: outcome.evidence.rentDestinationAddress,
        closedAt: outcome.evidence.closedAt
      },
      now: now()
    });
    // The record changed between reading it and writing the verified close (for example the
    // account was configured again), so this answer no longer describes it. Check again.
    if (recorded === "not_found") return { status: "unavailable" };
    return {
      status: "closed_verified",
      closeTransactionSignature: outcome.evidence.signature,
      alreadyRecorded: recorded === "already_closed"
    };
  }

  await recordContributorConfidentialAccountCloseReconciliation(db, {
    workspaceId: input.workspaceId,
    contributorId: input.contributorId,
    tokenAccountAddress: account.tokenAccountAddress,
    status: outcome.status,
    reason: outcome.reason,
    now: now()
  });
  return outcome.status === "reconciliation_required"
    ? { status: "reconciliation_required", reason: outcome.reason }
    : { status: "manual_review", reason: outcome.reason };
}

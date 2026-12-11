import "server-only";

import {
  getPayrollClaimCreationEvidence,
  getPayrollClaimEscrow,
  getWorkspacePayrollRun,
  listContributorPayrollAllocations,
  type Database
} from "@paylore/database";
import { loadPayloreConfig } from "./config";
import { readPayrollAllocationClaimStatus } from "./solana/payroll-confidential-settlement";
import type { QualifyingAllocationState } from "./workspace-operation-policy";

/**
 * Qualifying pre-expiry allocation (Archive policy).
 *
 * After the paid-through boundary a workspace is a Read-Only Archive. It may
 * still honour an obligation that existed before expiry, and only that one. An
 * allocation qualifies when every item below is proven:
 *   - the payroll run reached `committed` and was finalized before the boundary;
 *   - the allocation's Claim PDA commitment was finalized before the boundary;
 *   - run, allocation, claim commitment, amount and named beneficiary are durably
 *     linked to each other and to this workspace;
 *   - the beneficiary wallet matches the allocation's named beneficiary;
 *   - the authoritative on-chain Claim PDA is verified UNCLAIMED.
 * Drafts, imports, previews, unconfirmed runs and anything finalized after the
 * boundary never qualify. Missing, conflicting or unreconciled evidence fails
 * closed, and the obligation stays visible to the administrator as unresolved.
 */

export type ClaimChainStatus = "unclaimed" | "settlement_pending" | "claimed" | "recovered";

export type NotQualifyingReason =
  | "run_not_found"
  | "run_not_finalized"
  | "run_finalized_after_boundary"
  | "allocation_not_found"
  | "allocation_not_open"
  | "beneficiary_mismatch"
  | "beneficiary_wallet_mismatch"
  | "allocation_amount_invalid"
  | "claim_commitment_after_boundary"
  | "claim_already_claimed"
  | "claim_already_recovered"
  | "claim_settlement_in_progress";

/**
 * What the Archive is being asked to do with the allocation. A contributor's claim
 * may resume its own in-flight settlement; an administrator's recovery may finish
 * its own in-flight recovery. Neither may follow the other: a claim is never
 * recovered once CLAIMED, and never claimed once RECOVERED.
 */
export type AllocationPurpose = "claim" | "recovery";

export type EvidenceUnavailableReason =
  | "claim_not_created"
  | "claim_commitment_unverified"
  | "claim_escrow_missing"
  | "claim_state_unverified"
  | "evidence_lookup_failed";

export type QualifyingAllocationAssessment =
  | { state: "qualifying"; chainStatus: ClaimChainStatus }
  | { state: "not_qualifying"; reason: NotQualifyingReason }
  | { state: "evidence_unavailable"; reason: EvidenceUnavailableReason };

export type QualifyingAllocationEvidence = {
  /** The paid-through boundary the workspace's entitlement expired at. */
  paidThroughBoundary: Date;
  run: { id: string; workspaceId: string; status: string; finalizedAt: Date | null } | null;
  allocation: {
    id: string;
    workspaceId: string;
    payrollRunId: string;
    contributorId: string;
    contributorWalletAddress: string | null;
    amountBaseUnits: string;
    amountCommitment: string | null;
    claimId: string;
    claimAddress: string | null;
    transactionSignature: string | null;
    status: string;
  } | null;
  claimCreation: {
    transactionSignature: string;
    allocationCommitment: string;
    finalizedAt: Date;
  } | null;
  escrow: { payrollRunId: string; claimId: string; tokenAccountAddress: string | null } | null;
  /** The contributor the request is made for, and the wallet that authenticated. */
  beneficiary: { contributorId: string; walletAddress: string | null };
  /**
   * `null` when the chain was not read (the cheaper checks already decided);
   * `"unavailable"` when it was read and could not be verified.
   */
  chainStatus: ClaimChainStatus | "unavailable" | null;
};

const HEX_64 = /^[0-9a-f]{64}$/i;
const BASE_UNITS = /^(0|[1-9][0-9]*)$/;

/** Everything except the chain read, so callers can skip RPC when already decided. */
export function assessQualifyingAllocationRecords(
  evidence: Omit<QualifyingAllocationEvidence, "chainStatus">,
  purpose: AllocationPurpose = "claim"
): QualifyingAllocationAssessment | { state: "needs_chain_status" } {
  const boundary = evidence.paidThroughBoundary.getTime();
  const { run, allocation, claimCreation, escrow, beneficiary } = evidence;

  if (!run) return { state: "not_qualifying", reason: "run_not_found" };
  if (run.status !== "committed" && run.status !== "complete") {
    return { state: "not_qualifying", reason: "run_not_finalized" };
  }
  if (!run.finalizedAt) return { state: "not_qualifying", reason: "run_not_finalized" };
  if (run.finalizedAt.getTime() >= boundary) {
    return { state: "not_qualifying", reason: "run_finalized_after_boundary" };
  }

  if (!allocation || allocation.payrollRunId !== run.id || allocation.workspaceId !== run.workspaceId) {
    return { state: "not_qualifying", reason: "allocation_not_found" };
  }
  if (allocation.contributorId !== beneficiary.contributorId) {
    return { state: "not_qualifying", reason: "beneficiary_mismatch" };
  }
  if (!allocation.contributorWalletAddress || !beneficiary.walletAddress ||
      allocation.contributorWalletAddress !== beneficiary.walletAddress) {
    return { state: "not_qualifying", reason: "beneficiary_wallet_mismatch" };
  }
  if (allocation.status === "claimed") return { state: "not_qualifying", reason: "claim_already_claimed" };
  if (allocation.status === "recovered") return { state: "not_qualifying", reason: "claim_already_recovered" };
  const open = purpose === "recovery"
    ? allocation.status === "unclaimed" || allocation.status === "recovery_pending"
    : allocation.status === "unclaimed" || allocation.status === "settlement_pending";
  if (!open) return { state: "not_qualifying", reason: "allocation_not_open" };
  if (!BASE_UNITS.test(allocation.amountBaseUnits) || BigInt(allocation.amountBaseUnits) <= 0n ||
      !HEX_64.test(allocation.claimId)) {
    return { state: "not_qualifying", reason: "allocation_amount_invalid" };
  }

  if (!allocation.claimAddress || !allocation.transactionSignature) {
    return { state: "evidence_unavailable", reason: "claim_not_created" };
  }
  if (!allocation.amountCommitment || !HEX_64.test(allocation.amountCommitment) ||
      !claimCreation || claimCreation.transactionSignature !== allocation.transactionSignature ||
      !HEX_64.test(claimCreation.allocationCommitment)) {
    return { state: "evidence_unavailable", reason: "claim_commitment_unverified" };
  }
  if (claimCreation.finalizedAt.getTime() >= boundary) {
    return { state: "not_qualifying", reason: "claim_commitment_after_boundary" };
  }
  if (!escrow || escrow.payrollRunId !== run.id || escrow.claimId !== allocation.claimId ||
      !escrow.tokenAccountAddress) {
    return { state: "evidence_unavailable", reason: "claim_escrow_missing" };
  }
  return { state: "needs_chain_status" };
}

export function assessQualifyingAllocation(
  evidence: QualifyingAllocationEvidence,
  purpose: AllocationPurpose = "claim"
): QualifyingAllocationAssessment {
  const { chainStatus, ...records } = evidence;
  const decided = assessQualifyingAllocationRecords(records, purpose);
  if (decided.state !== "needs_chain_status") return decided;
  if (chainStatus === null || chainStatus === "unavailable") {
    return { state: "evidence_unavailable", reason: "claim_state_unverified" };
  }
  if (chainStatus === "claimed") return { state: "not_qualifying", reason: "claim_already_claimed" };
  if (chainStatus === "recovered") {
    // Only a recovery this workspace already started may still be finished; the
    // follow-up steps of that same recovery are the same qualifying obligation.
    return purpose === "recovery" && records.allocation?.status === "recovery_pending"
      ? { state: "qualifying", chainStatus }
      : { state: "not_qualifying", reason: "claim_already_recovered" };
  }
  if (chainStatus === "settlement_pending" && purpose === "recovery") {
    return { state: "not_qualifying", reason: "claim_settlement_in_progress" };
  }
  return { state: "qualifying", chainStatus };
}

/** Collapses an assessment to the three states the operation policy understands. */
export function qualifyingStateOf(assessment: QualifyingAllocationAssessment): QualifyingAllocationState {
  return assessment.state;
}

export type AllocationQualificationRequest = {
  workspaceId: string;
  runId: string;
  allocationId: string;
  paidThroughBoundary: Date;
  /**
   * The authenticated beneficiary the request acts for (contributor claim, setup).
   * Administrator recovery acts on the allocation's own recorded beneficiary, so it
   * passes `null`: the contributor and wallet recorded on the allocation are used.
   */
  beneficiary: { contributorId: string; walletAddress: string | null } | null;
  /** Defaults to `claim`. Administrator recovery passes `recovery`. */
  purpose?: AllocationPurpose;
};

/**
 * Assesses one allocation from durable records plus the finalized Claim PDA.
 * Any lookup failure is `evidence_unavailable`, never a silent pass.
 */
export async function assessAllocationQualification(
  db: Database,
  request: AllocationQualificationRequest
): Promise<QualifyingAllocationAssessment> {
  try {
    const payroll = await getWorkspacePayrollRun(db, request.workspaceId, request.runId);
    const allocation = payroll?.allocations.find((row) => row.id === request.allocationId) ?? null;
    const claimCreation = allocation?.claimAddress
      ? await getPayrollClaimCreationEvidence(db, {
          workspaceId: request.workspaceId,
          runId: request.runId,
          claimId: allocation.claimId,
          claimAddress: allocation.claimAddress
        })
      : null;
    const escrow = allocation ? await getPayrollClaimEscrow(db, request.workspaceId, allocation.id) : null;
    const records: Omit<QualifyingAllocationEvidence, "chainStatus"> = {
      paidThroughBoundary: request.paidThroughBoundary,
      run: payroll
        ? {
            id: payroll.run.id,
            workspaceId: payroll.run.workspaceId,
            status: payroll.run.status,
            finalizedAt: payroll.run.finalizedAt ?? null
          }
        : null,
      allocation: allocation
        ? {
            id: allocation.id,
            workspaceId: allocation.workspaceId,
            payrollRunId: allocation.payrollRunId,
            contributorId: allocation.contributorId,
            contributorWalletAddress: allocation.contributorWalletAddress ?? null,
            amountBaseUnits: allocation.amountBaseUnits,
            amountCommitment: allocation.amountCommitment ?? null,
            claimId: allocation.claimId,
            claimAddress: allocation.claimAddress ?? null,
            transactionSignature: allocation.transactionSignature ?? null,
            status: allocation.status
          }
        : null,
      claimCreation: claimCreation
        ? {
            transactionSignature: claimCreation.transactionSignature,
            allocationCommitment: claimCreation.allocationCommitment,
            finalizedAt: claimCreation.finalizedAt
          }
        : null,
      escrow: escrow
        ? {
            payrollRunId: escrow.payrollRunId,
            claimId: escrow.claimId,
            tokenAccountAddress: escrow.tokenAccountAddress ?? null
          }
        : null,
      beneficiary: request.beneficiary ?? {
        contributorId: allocation?.contributorId ?? "",
        walletAddress: allocation?.contributorWalletAddress ?? null
      }
    };
    const purpose = request.purpose ?? "claim";
    const decided = assessQualifyingAllocationRecords(records, purpose);
    if (decided.state !== "needs_chain_status") return decided;

    let chainStatus: ClaimChainStatus | "unavailable" = "unavailable";
    const config = loadPayloreConfig();
    const programId = config.PAYLORE_PAYROLL_PROGRAM_ID;
    if (programId && claimCreation && allocation?.claimAddress && allocation.amountCommitment &&
        escrow?.tokenAccountAddress && allocation.contributorWalletAddress &&
        claimCreation.programId === programId) {
      try {
        chainStatus = await readPayrollAllocationClaimStatus({
          workspaceId: request.workspaceId,
          programId,
          authorityAddress: claimCreation.authorityAddress,
          contributorAddress: allocation.contributorWalletAddress,
          claimAddress: allocation.claimAddress,
          claimId: allocation.claimId,
          allocationCommitment: claimCreation.allocationCommitment,
          amountCommitment: allocation.amountCommitment,
          escrowTokenAccount: escrow.tokenAccountAddress
        });
      } catch {
        chainStatus = "unavailable";
      }
    }
    return assessQualifyingAllocation({ ...records, chainStatus }, purpose);
  } catch {
    return { state: "evidence_unavailable", reason: "evidence_lookup_failed" };
  }
}

/** Open allocations are checked newest first, capped so one request cannot fan out. */
const MAX_ALLOCATIONS_ASSESSED = 12;

/**
 * Whether the contributor is the named beneficiary of any qualifying allocation.
 * Archive sponsorship of confidential-account setup depends on this: setup may
 * only be sponsored for a beneficiary who still has a qualifying obligation to
 * claim. Returns `qualifying` as soon as one allocation qualifies.
 */
export async function assessContributorQualifyingAllocations(
  db: Database,
  input: {
    workspaceId: string;
    contributorId: string;
    contributorWalletAddress: string | null;
    paidThroughBoundary: Date;
  }
): Promise<{ state: QualifyingAllocationState; allocationId?: string; runId?: string }> {
  let allocations: Awaited<ReturnType<typeof listContributorPayrollAllocations>>;
  try {
    allocations = await listContributorPayrollAllocations(db, input.workspaceId, input.contributorId);
  } catch {
    return { state: "evidence_unavailable" };
  }
  const open = allocations
    .filter((row) => row.status === "unclaimed" || row.status === "settlement_pending")
    .slice(0, MAX_ALLOCATIONS_ASSESSED);
  let unavailable = false;
  for (const row of open) {
    const assessment = await assessAllocationQualification(db, {
      workspaceId: input.workspaceId,
      runId: row.runId,
      allocationId: row.id,
      paidThroughBoundary: input.paidThroughBoundary,
      beneficiary: { contributorId: input.contributorId, walletAddress: input.contributorWalletAddress }
    });
    if (assessment.state === "qualifying") {
      return { state: "qualifying", allocationId: row.id, runId: row.runId };
    }
    if (assessment.state === "evidence_unavailable") unavailable = true;
  }
  return { state: unavailable ? "evidence_unavailable" : "not_qualifying" };
}

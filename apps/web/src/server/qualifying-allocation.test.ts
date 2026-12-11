import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  getPayrollClaimCreationEvidence: vi.fn(),
  getPayrollClaimEscrow: vi.fn(),
  getWorkspacePayrollRun: vi.fn(),
  listContributorPayrollAllocations: vi.fn()
}));
const chain = vi.hoisted(() => ({ readPayrollAllocationClaimStatus: vi.fn() }));
const config = vi.hoisted(() => ({ loadPayloreConfig: vi.fn() }));

vi.mock("@paylore/database", () => database);
vi.mock("./solana/payroll-confidential-settlement", () => chain);
vi.mock("./config", () => config);

import {
  assessAllocationQualification,
  assessContributorQualifyingAllocations,
  assessQualifyingAllocation,
  assessQualifyingAllocationRecords,
  type QualifyingAllocationEvidence
} from "./qualifying-allocation";

const boundary = new Date("2026-06-01T00:00:00.000Z");
const before = new Date("2026-05-20T00:00:00.000Z");
const after = new Date("2026-06-02T00:00:00.000Z");
const hex = "a".repeat(64);
const wallet = "Wallet1111111111111111111111111111111111111";

function evidence(overrides: Partial<QualifyingAllocationEvidence> = {}): QualifyingAllocationEvidence {
  return {
    paidThroughBoundary: boundary,
    run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: before },
    allocation: {
      id: "allocation-1",
      workspaceId: "workspace-a",
      payrollRunId: "run-1",
      contributorId: "contributor-1",
      contributorWalletAddress: wallet,
      amountBaseUnits: "1000000",
      amountCommitment: hex,
      claimId: hex,
      claimAddress: "Claim1111111111111111111111111111111111111",
      transactionSignature: "creation-signature",
      status: "unclaimed"
    },
    claimCreation: { transactionSignature: "creation-signature", allocationCommitment: hex, finalizedAt: before },
    escrow: { payrollRunId: "run-1", claimId: hex, tokenAccountAddress: "Escrow11111111111111111111111111111111111" },
    beneficiary: { contributorId: "contributor-1", walletAddress: wallet },
    chainStatus: "unclaimed",
    ...overrides
  };
}

describe("assessQualifyingAllocation", () => {
  it("qualifies a finalized, linked, UNCLAIMED allocation for its named beneficiary", () => {
    expect(assessQualifyingAllocation(evidence())).toEqual({ state: "qualifying", chainStatus: "unclaimed" });
  });

  it("lets a claim settlement that began before expiry be resumed", () => {
    expect(assessQualifyingAllocation(evidence({ chainStatus: "settlement_pending" }))).toEqual({
      state: "qualifying",
      chainStatus: "settlement_pending"
    });
  });

  it.each([
    ["a draft or unconfirmed run", { run: { id: "run-1", workspaceId: "workspace-a", status: "awaiting_confirmation", finalizedAt: null } }, "run_not_finalized"],
    ["a run that is still submitting", { run: { id: "run-1", workspaceId: "workspace-a", status: "submitting", finalizedAt: null } }, "run_not_finalized"],
    ["a committed run without a finalization time", { run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: null } }, "run_not_finalized"],
    ["a run finalized after the boundary", { run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: after } }, "run_finalized_after_boundary"],
    ["a run finalized exactly at the boundary", { run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: boundary } }, "run_finalized_after_boundary"],
    ["a missing run", { run: null }, "run_not_found"]
  ] as const)("does not qualify %s", (_name, override, reason) => {
    expect(assessQualifyingAllocation(evidence(override as Partial<QualifyingAllocationEvidence>))).toEqual({
      state: "not_qualifying",
      reason
    });
  });

  describe("administrator recovery", () => {
    const withStatus = (status: string, chainStatus: QualifyingAllocationEvidence["chainStatus"]) => {
      const base = evidence({ chainStatus });
      return { ...base, allocation: { ...base.allocation!, status } };
    };

    it("qualifies an UNCLAIMED allocation for recovery", () => {
      expect(assessQualifyingAllocation(withStatus("unclaimed", "unclaimed"), "recovery"))
        .toEqual({ state: "qualifying", chainStatus: "unclaimed" });
    });

    it("never recovers a claim whose settlement is in flight, even though it could still be resumed as a claim", () => {
      expect(assessQualifyingAllocation(withStatus("unclaimed", "settlement_pending"), "recovery"))
        .toEqual({ state: "not_qualifying", reason: "claim_settlement_in_progress" });
      expect(assessQualifyingAllocation(withStatus("settlement_pending", "settlement_pending"), "recovery"))
        .toEqual({ state: "not_qualifying", reason: "allocation_not_open" });
      expect(assessQualifyingAllocation(withStatus("settlement_pending", "settlement_pending"), "claim"))
        .toEqual({ state: "qualifying", chainStatus: "settlement_pending" });
    });

    it("never recovers after CLAIMED", () => {
      expect(assessQualifyingAllocation(withStatus("unclaimed", "claimed"), "recovery"))
        .toEqual({ state: "not_qualifying", reason: "claim_already_claimed" });
      expect(assessQualifyingAllocation(withStatus("claimed", "claimed"), "recovery"))
        .toEqual({ state: "not_qualifying", reason: "claim_already_claimed" });
    });

    it("lets a recovery that already started be finished after the recovery transaction landed", () => {
      expect(assessQualifyingAllocation(withStatus("recovery_pending", "unclaimed"), "recovery"))
        .toEqual({ state: "qualifying", chainStatus: "unclaimed" });
      expect(assessQualifyingAllocation(withStatus("recovery_pending", "recovered"), "recovery"))
        .toEqual({ state: "qualifying", chainStatus: "recovered" });
    });

    it("does not let a recovery that was never started pass as one, and never lets a claim follow a recovery", () => {
      expect(assessQualifyingAllocation(withStatus("unclaimed", "recovered"), "recovery"))
        .toEqual({ state: "not_qualifying", reason: "claim_already_recovered" });
      expect(assessQualifyingAllocation(withStatus("recovery_pending", "recovered"), "claim"))
        .toEqual({ state: "not_qualifying", reason: "allocation_not_open" });
      expect(assessQualifyingAllocation(withStatus("unclaimed", "recovered"), "claim"))
        .toEqual({ state: "not_qualifying", reason: "claim_already_recovered" });
    });

    it("fails closed on unverified chain state for recovery too", () => {
      expect(assessQualifyingAllocation(withStatus("unclaimed", "unavailable"), "recovery"))
        .toEqual({ state: "evidence_unavailable", reason: "claim_state_unverified" });
    });
  });

  it("does not qualify an allocation that belongs to another contributor", () => {
    expect(assessQualifyingAllocation(evidence({
      beneficiary: { contributorId: "contributor-2", walletAddress: wallet }
    }))).toEqual({ state: "not_qualifying", reason: "beneficiary_mismatch" });
  });

  it("does not qualify when the authenticated wallet is not the named beneficiary wallet", () => {
    expect(assessQualifyingAllocation(evidence({
      beneficiary: { contributorId: "contributor-1", walletAddress: "OtherWallet111111111111111111111111111111" }
    }))).toEqual({ state: "not_qualifying", reason: "beneficiary_wallet_mismatch" });
    expect(assessQualifyingAllocation(evidence({
      beneficiary: { contributorId: "contributor-1", walletAddress: null }
    }))).toEqual({ state: "not_qualifying", reason: "beneficiary_wallet_mismatch" });
  });

  it("does not qualify an allocation from a different run or workspace", () => {
    const base = evidence();
    expect(assessQualifyingAllocation({
      ...base, allocation: { ...base.allocation!, payrollRunId: "run-2" }
    })).toEqual({ state: "not_qualifying", reason: "allocation_not_found" });
    expect(assessQualifyingAllocation({
      ...base, allocation: { ...base.allocation!, workspaceId: "workspace-b" }
    })).toEqual({ state: "not_qualifying", reason: "allocation_not_found" });
  });

  it.each([
    ["claimed in the database", "claimed", "unclaimed", "claim_already_claimed"],
    ["recovered in the database", "recovered", "unclaimed", "claim_already_recovered"],
    ["still a draft allocation", "draft", "unclaimed", "allocation_not_open"],
    ["CLAIMED on chain although the database lags", "unclaimed", "claimed", "claim_already_claimed"],
    ["RECOVERED on chain although the database lags", "unclaimed", "recovered", "claim_already_recovered"]
  ] as const)("does not qualify an allocation that is %s", (_name, status, chainStatus, reason) => {
    const base = evidence({ chainStatus });
    expect(assessQualifyingAllocation({
      ...base, allocation: { ...base.allocation!, status }
    })).toEqual({ state: "not_qualifying", reason });
  });

  it("does not qualify a zero or malformed amount", () => {
    const base = evidence();
    for (const amountBaseUnits of ["0", "-1", "1.5", "", "01"]) {
      expect(assessQualifyingAllocation({
        ...base, allocation: { ...base.allocation!, amountBaseUnits }
      })).toEqual({ state: "not_qualifying", reason: "allocation_amount_invalid" });
    }
  });

  it("does not qualify an allocation whose claim commitment was finalized after the boundary", () => {
    const base = evidence();
    expect(assessQualifyingAllocation({
      ...base, claimCreation: { ...base.claimCreation!, finalizedAt: after }
    })).toEqual({ state: "not_qualifying", reason: "claim_commitment_after_boundary" });
  });

  it.each([
    ["no Claim PDA was recorded", (base: QualifyingAllocationEvidence) => ({
      allocation: { ...base.allocation!, claimAddress: null }
    }), "claim_not_created"],
    ["no creation signature was recorded", (base: QualifyingAllocationEvidence) => ({
      allocation: { ...base.allocation!, transactionSignature: null }
    }), "claim_not_created"],
    ["the claim commitment evidence is missing", () => ({ claimCreation: null }), "claim_commitment_unverified"],
    ["the claim commitment evidence names another transaction", (base: QualifyingAllocationEvidence) => ({
      claimCreation: { ...base.claimCreation!, transactionSignature: "another" }
    }), "claim_commitment_unverified"],
    ["the amount commitment is missing", (base: QualifyingAllocationEvidence) => ({
      allocation: { ...base.allocation!, amountCommitment: null }
    }), "claim_commitment_unverified"],
    ["the escrow record is missing", () => ({ escrow: null }), "claim_escrow_missing"],
    ["the escrow belongs to another claim", (base: QualifyingAllocationEvidence) => ({
      escrow: { ...base.escrow!, claimId: "b".repeat(64) }
    }), "claim_escrow_missing"],
    ["the escrow has no token account", (base: QualifyingAllocationEvidence) => ({
      escrow: { ...base.escrow!, tokenAccountAddress: null }
    }), "claim_escrow_missing"]
  ] as const)("fails closed as unavailable when %s", (_name, mutate, reason) => {
    const base = evidence();
    expect(assessQualifyingAllocation({ ...base, ...mutate(base) })).toEqual({
      state: "evidence_unavailable",
      reason
    });
  });

  it("fails closed when the Claim PDA could not be verified", () => {
    for (const chainStatus of ["unavailable", null] as const) {
      expect(assessQualifyingAllocation(evidence({ chainStatus }))).toEqual({
        state: "evidence_unavailable",
        reason: "claim_state_unverified"
      });
    }
  });

  it("decides from records alone when the cheaper checks already fail", () => {
    const { chainStatus: _chain, ...records } = evidence({
      run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: after }
    });
    expect(assessQualifyingAllocationRecords(records)).toEqual({
      state: "not_qualifying",
      reason: "run_finalized_after_boundary"
    });
    const { chainStatus: _other, ...complete } = evidence();
    expect(assessQualifyingAllocationRecords(complete)).toEqual({ state: "needs_chain_status" });
  });
});

describe("assessAllocationQualification", () => {
  const programId = "Program1111111111111111111111111111111111";

  function payroll(overrides: Record<string, unknown> = {}) {
    return {
      run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: before },
      allocations: [{
        id: "allocation-1",
        workspaceId: "workspace-a",
        payrollRunId: "run-1",
        contributorId: "contributor-1",
        contributorWalletAddress: wallet,
        amountBaseUnits: "1000000",
        amountCommitment: hex,
        claimId: hex,
        claimAddress: "Claim1111111111111111111111111111111111111",
        transactionSignature: "creation-signature",
        status: "unclaimed",
        ...overrides
      }]
    };
  }

  const request = {
    workspaceId: "workspace-a",
    runId: "run-1",
    allocationId: "allocation-1",
    paidThroughBoundary: boundary,
    beneficiary: { contributorId: "contributor-1", walletAddress: wallet }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    config.loadPayloreConfig.mockReturnValue({ PAYLORE_PAYROLL_PROGRAM_ID: programId });
    database.getWorkspacePayrollRun.mockResolvedValue(payroll());
    database.getPayrollClaimCreationEvidence.mockResolvedValue({
      transactionSignature: "creation-signature",
      programId,
      authorityAddress: "Authority111111111111111111111111111111111",
      allocationCommitment: hex,
      finalizedAt: before
    });
    database.getPayrollClaimEscrow.mockResolvedValue({
      payrollRunId: "run-1", claimId: hex, tokenAccountAddress: "Escrow11111111111111111111111111111111111"
    });
    chain.readPayrollAllocationClaimStatus.mockResolvedValue("unclaimed");
  });

  it("qualifies after reading the authoritative Claim PDA", async () => {
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "qualifying",
      chainStatus: "unclaimed"
    });
    expect(chain.readPayrollAllocationClaimStatus).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: "workspace-a",
      programId,
      contributorAddress: wallet,
      claimId: hex,
      allocationCommitment: hex,
      amountCommitment: hex
    }));
  });

  it("does not read the chain when the records already disqualify the allocation", async () => {
    database.getWorkspacePayrollRun.mockResolvedValue({
      ...payroll(), run: { id: "run-1", workspaceId: "workspace-a", status: "committed", finalizedAt: after }
    });
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "not_qualifying",
      reason: "run_finalized_after_boundary"
    });
    expect(chain.readPayrollAllocationClaimStatus).not.toHaveBeenCalled();
  });

  it("does not qualify an allocation the chain reports as CLAIMED", async () => {
    chain.readPayrollAllocationClaimStatus.mockResolvedValue("claimed");
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "not_qualifying",
      reason: "claim_already_claimed"
    });
  });

  it("fails closed when the chain cannot be read", async () => {
    chain.readPayrollAllocationClaimStatus.mockRejectedValue(new Error("rpc unavailable"));
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "evidence_unavailable",
      reason: "claim_state_unverified"
    });
  });

  it("fails closed when the commitment was made for a different program", async () => {
    database.getPayrollClaimCreationEvidence.mockResolvedValue({
      transactionSignature: "creation-signature",
      programId: "OtherProgram1111111111111111111111111111111",
      authorityAddress: "Authority111111111111111111111111111111111",
      allocationCommitment: hex,
      finalizedAt: before
    });
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "evidence_unavailable",
      reason: "claim_state_unverified"
    });
    expect(chain.readPayrollAllocationClaimStatus).not.toHaveBeenCalled();
  });

  it("fails closed when a durable record lookup throws", async () => {
    database.getWorkspacePayrollRun.mockRejectedValue(new Error("database unavailable"));
    await expect(assessAllocationQualification({} as never, request)).resolves.toEqual({
      state: "evidence_unavailable",
      reason: "evidence_lookup_failed"
    });
  });

  it("never qualifies another contributor's allocation", async () => {
    await expect(assessAllocationQualification({} as never, {
      ...request, beneficiary: { contributorId: "contributor-2", walletAddress: wallet }
    })).resolves.toEqual({ state: "not_qualifying", reason: "beneficiary_mismatch" });
    expect(chain.readPayrollAllocationClaimStatus).not.toHaveBeenCalled();
  });
});

describe("assessContributorQualifyingAllocations", () => {
  const programId = "Program1111111111111111111111111111111111";
  const input = {
    workspaceId: "workspace-a",
    contributorId: "contributor-1",
    contributorWalletAddress: wallet,
    paidThroughBoundary: boundary
  };

  function payrollFor(runId: string, finalizedAt: Date) {
    return {
      run: { id: runId, workspaceId: "workspace-a", status: "committed", finalizedAt },
      allocations: [{
        id: `allocation-${runId}`,
        workspaceId: "workspace-a",
        payrollRunId: runId,
        contributorId: "contributor-1",
        contributorWalletAddress: wallet,
        amountBaseUnits: "5",
        amountCommitment: hex,
        claimId: hex,
        claimAddress: "Claim1111111111111111111111111111111111111",
        transactionSignature: "creation-signature",
        status: "unclaimed"
      }]
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    config.loadPayloreConfig.mockReturnValue({ PAYLORE_PAYROLL_PROGRAM_ID: programId });
    database.getPayrollClaimCreationEvidence.mockResolvedValue({
      transactionSignature: "creation-signature",
      programId,
      authorityAddress: "Authority111111111111111111111111111111111",
      allocationCommitment: hex,
      finalizedAt: before
    });
    database.getPayrollClaimEscrow.mockResolvedValue({
      payrollRunId: "run-new", claimId: hex, tokenAccountAddress: "Escrow11111111111111111111111111111111111"
    });
    chain.readPayrollAllocationClaimStatus.mockResolvedValue("unclaimed");
  });

  it("is not qualifying when the contributor has no open allocation", async () => {
    database.listContributorPayrollAllocations.mockResolvedValue([
      { id: "allocation-old", runId: "run-old", status: "claimed" }
    ]);
    await expect(assessContributorQualifyingAllocations({} as never, input)).resolves.toEqual({
      state: "not_qualifying"
    });
    expect(database.getWorkspacePayrollRun).not.toHaveBeenCalled();
  });

  it("qualifies on the first qualifying allocation and skips the rest", async () => {
    database.listContributorPayrollAllocations.mockResolvedValue([
      { id: "allocation-run-new", runId: "run-new", status: "unclaimed" },
      { id: "allocation-run-older", runId: "run-older", status: "unclaimed" }
    ]);
    database.getWorkspacePayrollRun.mockResolvedValueOnce(payrollFor("run-new", before));
    database.getPayrollClaimEscrow.mockResolvedValue({
      payrollRunId: "run-new", claimId: hex, tokenAccountAddress: "Escrow11111111111111111111111111111111111"
    });
    await expect(assessContributorQualifyingAllocations({} as never, input)).resolves.toEqual({
      state: "qualifying",
      allocationId: "allocation-run-new",
      runId: "run-new"
    });
    expect(database.getWorkspacePayrollRun).toHaveBeenCalledTimes(1);
  });

  it("does not qualify a contributor whose only open allocations were finalized after expiry", async () => {
    database.listContributorPayrollAllocations.mockResolvedValue([
      { id: "allocation-run-late", runId: "run-late", status: "unclaimed" }
    ]);
    database.getWorkspacePayrollRun.mockResolvedValue(payrollFor("run-late", after));
    await expect(assessContributorQualifyingAllocations({} as never, input)).resolves.toEqual({
      state: "not_qualifying"
    });
  });

  it("reports unavailable evidence rather than not-qualifying when verification failed", async () => {
    database.listContributorPayrollAllocations.mockResolvedValue([
      { id: "allocation-run-new", runId: "run-new", status: "unclaimed" }
    ]);
    database.getWorkspacePayrollRun.mockResolvedValue(payrollFor("run-new", before));
    chain.readPayrollAllocationClaimStatus.mockRejectedValue(new Error("rpc down"));
    await expect(assessContributorQualifyingAllocations({} as never, input)).resolves.toEqual({
      state: "evidence_unavailable"
    });
  });

  it("fails closed when the allocation list itself cannot be read", async () => {
    database.listContributorPayrollAllocations.mockRejectedValue(new Error("database unavailable"));
    await expect(assessContributorQualifyingAllocations({} as never, input)).resolves.toEqual({
      state: "evidence_unavailable"
    });
  });
});

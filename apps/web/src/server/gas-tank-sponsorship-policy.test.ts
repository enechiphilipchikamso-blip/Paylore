import { describe, expect, it } from "vitest";
import { AccountRole, address, getAddressEncoder } from "@solana/kit";
import { COMPUTE_BUDGET_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID } from "../components/workspace/gas-tank-funding-programs";
import {
  assertAllowedPayrollInstructionSet,
  classifyPreparedSponsorshipState,
  assertSimulationSucceeded,
  assertSponsoredClaimIntent,
  assertSponsoredCost,
  GasTankSponsorshipPolicyError,
  MAX_SPONSORED_TRANSACTION_COST_LAMPORTS,
  MAX_CONFIDENTIAL_ACCOUNT_SETUP_RENT_LAMPORTS,
  assertAllowedConfidentialAccountSetupMessage
} from "./gas-tank-sponsorship-policy";

const programId = "payroll-program";
const authority = "manager-wallet";
const payer = "gas-tank-wallet";
const workspaceId = "workspace-a";
const workspace = "workspace-pda";
const system = "11111111111111111111111111111111";
const commitment = "ab".repeat(32);
const claim = {
  claimId: "01".repeat(32),
  contributorAddress: "contributor-wallet",
  amountCommitment: "ab".repeat(32),
  amountCommitmentProof: ["cd".repeat(32)],
  amountCommitmentLeafIndex: 0,
  claimAddress: "claim-pda",
  escrowTokenAccount: "So11111111111111111111111111111111111111112"
};
const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]) {
  const output = new Uint8Array(parts.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function encodeString(value: string) {
  const bytes = encoder.encode(value);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length, true);
  return concat(length, bytes);
}

function decodedHex(value: string) {
  return Uint8Array.from(value.match(/.{2}/g)!, (byte) => parseInt(byte, 16));
}

function instructions() {
  const initDiscriminator = new Uint8Array(8).fill(5);
  const createDiscriminator = new Uint8Array(8).fill(7);
  const workspaceSeed = new Uint8Array(32).fill(9);
  const accounts = (address: string, role: AccountRole) => ({ address, role });
  return {
    initDiscriminator,
    createDiscriminator,
    workspaceSeed,
    values: [
      {
        programAddress: programId,
        accounts: [
          accounts(authority, AccountRole.WRITABLE_SIGNER),
          accounts(payer, AccountRole.WRITABLE_SIGNER),
          accounts(workspace, AccountRole.WRITABLE),
          accounts(system, AccountRole.READONLY)
        ],
        data: concat(initDiscriminator, encodeString(workspaceId), workspaceSeed)
      },
      {
        programAddress: programId,
        accounts: [
          accounts(authority, AccountRole.WRITABLE_SIGNER),
          accounts(payer, AccountRole.WRITABLE_SIGNER),
          accounts(claim.contributorAddress, AccountRole.READONLY),
          accounts(workspace, AccountRole.READONLY),
          accounts(claim.claimAddress, AccountRole.WRITABLE),
          accounts(system, AccountRole.READONLY)
        ],
        data: concat(
          createDiscriminator,
          decodedHex(claim.claimId),
          decodedHex(commitment),
          decodedHex(claim.amountCommitment),
          new Uint8Array([0, 0, 0, 0]),
          new Uint8Array([1, 0, 0, 0]),
          decodedHex(claim.amountCommitmentProof[0]!),
          Uint8Array.from(getAddressEncoder().encode(address(claim.escrowTokenAccount)))
        )
      }
    ]
  };
}

describe("Gas Tank sponsorship policy", () => {
  it("allows only a manager-authorized confirmed payroll claim intent", () => {
    expect(() => assertSponsoredClaimIntent({
      operation: "payroll_claim_commitment",
      workspaceId,
      requestedWorkspaceId: workspaceId,
      sessionWallet: authority,
      authorityAddress: authority,
      managerConfirmed: true,
      runCommitment: commitment,
      claims: [claim]
    })).not.toThrow();
  });

  it.each([
    { operation: "arbitrary_transaction" },
    { requestedWorkspaceId: "another-workspace" },
    { sessionWallet: "different-wallet" },
    { managerConfirmed: false },
    { runCommitment: null },
    { claims: [] },
    { claims: [claim, claim, claim, claim, claim] },
    { claims: [claim, { ...claim, claimId: claim.claimId.toUpperCase() }] }
  ])("rejects invalid sponsor intent: %o", (partial) => {
    expect(() => assertSponsoredClaimIntent({
      operation: "payroll_claim_commitment",
      workspaceId,
      requestedWorkspaceId: workspaceId,
      sessionWallet: authority,
      authorityAddress: authority,
      managerConfirmed: true,
      runCommitment: commitment,
      claims: [claim],
      ...partial
    })).toThrow(GasTankSponsorshipPolicyError);
  });

  it("allows only the exact server-built initialize and create-claim instructions", () => {
    const built = instructions();
    expect(() => assertAllowedPayrollInstructionSet({
      instructions: built.values,
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      systemProgramAddress: system
    })).not.toThrow();

    expect(() => assertAllowedPayrollInstructionSet({
      instructions: built.values.map((instruction, index) => index === 1
        ? { ...instruction, programAddress: "attacker-program" }
        : instruction),
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      systemProgramAddress: system
    })).toThrow("sponsored_claim_instruction_denied");

    expect(() => assertAllowedPayrollInstructionSet({
      instructions: built.values.map((instruction, index) => index === 1
        ? { ...instruction, accounts: [{ address: "attacker", role: AccountRole.WRITABLE_SIGNER }, ...instruction.accounts.slice(1)] }
        : instruction),
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      systemProgramAddress: system
    })).toThrow("sponsored_claim_instruction_denied");
  });

  it("rejects an authority account whose signer role was downgraded", () => {
    const built = instructions();
    const altered = built.values.map((instruction, index) => index === 1
      ? {
          ...instruction,
          accounts: [
            { address: authority, role: AccountRole.READONLY },
            ...instruction.accounts.slice(1)
          ]
        }
      : instruction);
    expect(() => assertAllowedPayrollInstructionSet({
      instructions: altered,
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      systemProgramAddress: system
    })).toThrow("sponsored_claim_instruction_denied");
  });

  it("rejects a payroll instruction that substitutes another signer address", () => {
    const built = instructions();
    const altered = built.values.map((instruction, index) => index === 1
      ? {
          ...instruction,
          accounts: [
            { address: "attacker-wallet", role: AccountRole.WRITABLE_SIGNER },
            ...instruction.accounts.slice(1)
          ]
        }
      : instruction);
    expect(() => assertAllowedPayrollInstructionSet({
      instructions: altered,
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      systemProgramAddress: system
    })).toThrow("sponsored_claim_instruction_denied");
  });

  it("validates claim-only sponsored batches when the workspace PDA already exists", () => {
    const built = instructions();
    const claimOnly = built.values.slice(1);
    expect(() => assertAllowedPayrollInstructionSet({
      instructions: claimOnly,
      programId,
      authorityAddress: authority,
      payerAddress: payer,
      workspaceId,
      workspaceAddress: workspace,
      allocationCommitment: commitment,
      workspaceSeed: built.workspaceSeed,
      claims: [claim],
      initializeDiscriminator: built.initDiscriminator,
      createClaimDiscriminator: built.createDiscriminator,
      includeWorkspaceInitialization: false,
      systemProgramAddress: system
    })).not.toThrow();
  });

  it("denies excessive size, fees and insufficient balance", () => {
    expect(() => assertSponsoredCost({
      transactionBytes: 1233, feeLamports: 10_000n, balanceLamports: 1_000_000n
    })).toThrow("sponsored_transaction_size_exceeded");
    expect(() => assertSponsoredCost({
      transactionBytes: 500, feeLamports: MAX_SPONSORED_TRANSACTION_COST_LAMPORTS,
      balanceLamports: MAX_SPONSORED_TRANSACTION_COST_LAMPORTS + 1_000_000n
    })).toThrow("sponsored_fee_limit_exceeded");
    expect(() => assertSponsoredCost({
      transactionBytes: 500, feeLamports: 20_000n, balanceLamports: 10_000n
    })).toThrow("gas_tank_insufficient_balance");
  });

  it("does not apply a time-window quota to a funded Gas Tank", () => {
    expect(() => assertSponsoredCost({
      transactionBytes: 500, feeLamports: 20_000n, rentLamports: 4_000_000n,
      balanceLamports: 5_000_000n
    })).not.toThrow();
  });

  it("rejects invalid sponsorship budget evidence", () => {
    expect(() => assertSponsoredCost({
      transactionBytes: 500,
      feeLamports: 5_000n,
      balanceLamports: -1n
    })).toThrow("sponsored_budget_evidence_invalid");
  });

  it("releases sponsorship only when signature history is absent beyond blockhash expiry", () => {
    const base = { lastValidBlockHeight: 120 };
    expect(classifyPreparedSponsorshipState({ ...base, currentBlockHeight: 120, signatureStatus: null })).toBe("live");
    expect(classifyPreparedSponsorshipState({ ...base, currentBlockHeight: 121, signatureStatus: null })).toBe("expired");
    expect(classifyPreparedSponsorshipState({ ...base, currentBlockHeight: 121, signatureStatus: { confirmationStatus: "confirmed", err: null } })).toBe("submitted_pending");
    expect(classifyPreparedSponsorshipState({ ...base, currentBlockHeight: 121, signatureStatus: { confirmationStatus: "finalized", err: null } })).toBe("finalized_success");
    expect(classifyPreparedSponsorshipState({ ...base, currentBlockHeight: 121, signatureStatus: { confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } } })).toBe("finalized_failure");
  });

  it.each([
    { currentBlockHeight: -1, lastValidBlockHeight: 10 },
    { currentBlockHeight: 10.5, lastValidBlockHeight: 10 },
    { currentBlockHeight: 10, lastValidBlockHeight: -1 }
  ])("rejects invalid block-height evidence: %o", (heights) => {
    expect(() => classifyPreparedSponsorshipState({ ...heights, signatureStatus: null })).toThrow("sponsorship_block_height_invalid");
  });

  it("fails closed on unavailable or failed simulation", () => {
    expect(() => assertSimulationSucceeded(null)).toThrow("sponsored_simulation_unavailable");
    expect(() => assertSimulationSucceeded({ value: { err: { InstructionError: [0, "Custom"] } } }))
      .toThrow("sponsored_simulation_failed");
    expect(() => assertSimulationSucceeded({ value: { err: null, unitsConsumed: 1_500_000 } }))
      .toThrow("sponsored_compute_limit_exceeded");
    expect(() => assertSimulationSucceeded({ value: { err: null, unitsConsumed: 80_000 } })).not.toThrow();
  });

  describe("what a failed simulation leaves for the operator's log", () => {
    function failure(value: unknown): GasTankSponsorshipPolicyError {
      try {
        assertSimulationSucceeded({ value });
      } catch (error) {
        return error as GasTankSponsorshipPolicyError;
      }
      throw new Error("the simulation should have been refused");
    }

    it("keeps the code as the message and adds the network's error and the log's last lines as detail", () => {
      const error = failure({
        err: { InstructionError: [3, "Custom"] },
        logs: [
          "Program ComputeBudget111111111111111111111111111111 invoke [1]",
          ...Array.from({ length: 8 }, (_, index) => `Program log: step ${index}`),
          "Program ZkE1Gama1Proof11111111111111111111111111111 failed: invalid instruction data"
        ]
      });
      expect(error.code).toBe("sponsored_simulation_failed");
      expect(error.message).toBe("sponsored_simulation_failed");
      expect(error.detail).toContain('err={"InstructionError":[3,"Custom"]}');
      expect(error.detail).toContain("failed: invalid instruction data");
      // Only the last six lines, so the first ones are gone.
      expect(error.detail).not.toContain("ComputeBudget111");
      expect(error.detail).not.toContain("step 0");
      expect(error.detail).toContain("step 7");
    });

    it("stays small and survives errors that cannot be serialized", () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(failure({ err: circular, logs: null }).detail).toBe("err=unserializable error");

      const long = failure({ err: "x".repeat(5_000), logs: ["y".repeat(5_000), 7, null] }).detail ?? "";
      expect(long.length).toBeLessThan(500);
    });

    it("carries no detail for a refusal that is not about the network's answer", () => {
      expect(() => assertSimulationSucceeded(null)).toThrow(
        expect.objectContaining({ code: "sponsored_simulation_unavailable", detail: undefined })
      );
    });
  });
});


describe("company-sponsored confidential-account setup instruction policy", () => {
  const gasTank = "gas-tank";
  const owner = "contributor";
  const token = "derived-associated-token";
  const mint = "wrapped-usdc-mint";
  const system = "11111111111111111111111111111111";
  const token2022 = "token-2022";
  const associated = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
  const instructionsSysvar = "Sysvar1nstructions1111111111111111111111111";
  const proof = "ZkE1Gama1Proof11111111111111111111111111111";
  const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  const message = (instructions: Array<{programAddressIndex:number;accountIndices:number[];data:Uint8Array}>) => ({
    version: 0,
    staticAccounts: [
      gasTank, owner, token, mint, system, token2022, associated, instructionsSysvar, proof, memo,
      COMPUTE_BUDGET_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID
    ],
    header: { numSignerAccounts: 2, numReadonlySignerAccounts: 1, numReadonlyNonSignerAccounts: 9 },
    instructions,
    addressTableLookups: []
  });
  const setupInput = (instructions: Array<{programAddressIndex:number;accountIndices:number[];data:Uint8Array}>) => ({
    message: message(instructions),
    feePayerAddress: gasTank,
    ownerAddress: owner,
    mintAddress: mint,
    tokenAccountAddress: token,
    token2022ProgramAddress: token2022
  });

  it("permits the contributor-owned associated account and confidential configuration", () => {
    expect(assertAllowedConfidentialAccountSetupMessage(setupInput([
      { programAddressIndex: 6, accountIndices: [0, 2, 1, 3, 4, 5], data: Uint8Array.of(1) },
      { programAddressIndex: 5, accountIndices: [2, 0, 4, 1], data: Uint8Array.of(29, 5, 0) },
      { programAddressIndex: 5, accountIndices: [2, 3, 7, 1], data: Uint8Array.of(27, 2, 0, 0) },
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(4, 1, 2) },
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(1, 1, 2) }
    ])).reservedRentLamports).toBe(MAX_CONFIDENTIAL_ACCOUNT_SETUP_RENT_LAMPORTS);
  });

  it("requires the exact contributor-authorization memo when a setup transaction includes it", () => {
    const valid = setupInput([
      { programAddressIndex: 5, accountIndices: [2, 3, 7, 1], data: Uint8Array.of(27, 2, 0, 0) },
      { programAddressIndex: 9, accountIndices: [1], data: new TextEncoder().encode("Paylore confidential-account setup authorization") }
    ]);
    expect(() => assertAllowedConfidentialAccountSetupMessage(valid)).not.toThrow();
    const altered = setupInput([
      { programAddressIndex: 5, accountIndices: [2, 3, 7, 1], data: Uint8Array.of(27, 2, 0, 0) },
      { programAddressIndex: 9, accountIndices: [1], data: new TextEncoder().encode("arbitrary memo") }
    ]);
    expect(() => assertAllowedConfidentialAccountSetupMessage(altered))
      .toThrow("confidential_setup_memo_instruction_denied");
  });

  it("rejects Token-2022 transfer instructions and unknown programs", () => {
    expect(() => assertAllowedConfidentialAccountSetupMessage(setupInput([
      { programAddressIndex: 5, accountIndices: [2, 1], data: Uint8Array.of(3, 1, 0) }
    ]))).toThrow("confidential_setup_token_instruction_denied");
    expect(() => assertAllowedConfidentialAccountSetupMessage(setupInput([
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(0) }
    ]))).toThrow("confidential_setup_proof_instruction_denied");
  });

  it("rejects a transaction without contributor signer authorization or with a different fee payer", () => {
    const noOwnerSigner = setupInput([
      { programAddressIndex: 6, accountIndices: [0, 2, 1, 3, 4, 5], data: Uint8Array.of(1) }
    ]);
    noOwnerSigner.message.header.numSignerAccounts = 1;
    noOwnerSigner.message.header.numReadonlySignerAccounts = 0;
    expect(() => assertAllowedConfidentialAccountSetupMessage(noOwnerSigner))
      .toThrow("confidential_setup_owner_signature_required");
    expect(() => assertAllowedConfidentialAccountSetupMessage({
      ...setupInput([
        { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(4, 1) }
      ]),
      feePayerAddress: "attacker"
    })).toThrow("confidential_setup_transaction_invalid");
  });

  it("rejects excessive proof-account rent and address-table transactions", () => {
    const systemCreate = new Uint8Array(52);
    new DataView(systemCreate.buffer).setUint32(0, 0, true);
    new DataView(systemCreate.buffer).setBigUint64(4, MAX_CONFIDENTIAL_ACCOUNT_SETUP_RENT_LAMPORTS + 1n, true);
    new DataView(systemCreate.buffer).setBigUint64(12, 128n, true);
    systemCreate.set(getAddressEncoder().encode(address(proof)), 20);
    const excessiveRent = setupInput([
      { programAddressIndex: 4, accountIndices: [0, 1], data: systemCreate }
    ]);
    excessiveRent.message.header.numReadonlySignerAccounts = 0;
    expect(() => assertAllowedConfidentialAccountSetupMessage(excessiveRent))
      .toThrow("confidential_setup_proof_account_denied");
    const withLookup = setupInput([
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(4, 1) }
    ]);
    withLookup.message.addressTableLookups = [{}] as never;
    expect(() => assertAllowedConfidentialAccountSetupMessage(withLookup))
      .toThrow("confidential_setup_transaction_invalid");
  });

  describe("priority-fee and guard instructions a wallet adds to the unsigned transaction", () => {
    const COMPUTE_BUDGET = 10;
    const LIGHTHOUSE = 11;
    type Instruction = { programAddressIndex: number; accountIndices: number[]; data: Uint8Array };

    const plan = (): Instruction[] => [
      { programAddressIndex: 6, accountIndices: [0, 2, 1, 3, 4, 5], data: Uint8Array.of(1) },
      { programAddressIndex: 5, accountIndices: [2, 0, 4, 1], data: Uint8Array.of(29, 5, 0) },
      { programAddressIndex: 5, accountIndices: [2, 3, 7, 1], data: Uint8Array.of(27, 2, 0, 0) },
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(4, 1, 2) },
      { programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(1, 1, 2) }
    ];
    const proofOnly = (): Instruction => ({ programAddressIndex: 8, accountIndices: [], data: Uint8Array.of(4, 1, 2) });
    const limit = (units: number): Instruction => ({
      programAddressIndex: COMPUTE_BUDGET,
      accountIndices: [],
      data: Uint8Array.of(2, units & 0xff, (units >> 8) & 0xff, (units >> 16) & 0xff, (units >>> 24) & 0xff)
    });
    const price = (microLamports: bigint): Instruction => {
      const data = new Uint8Array(9);
      data[0] = 3;
      new DataView(data.buffer).setBigUint64(1, microLamports, true);
      return { programAddressIndex: COMPUTE_BUDGET, accountIndices: [], data };
    };
    const guard = (discriminator: number, accountIndices = [1, 2]): Instruction => ({
      programAddressIndex: LIGHTHOUSE,
      accountIndices,
      data: Uint8Array.of(discriminator, 0, 0, 0, 0, 0, 0, 0, 0)
    });
    /** The plan's own, harmless instruction, repeated; the policy has no limit on repeats. */
    const immutableOwner = (): Instruction => ({ programAddressIndex: 5, accountIndices: [2], data: Uint8Array.of(22) });
    const ownInstructions = (count: number): Instruction[] => [
      ...Array.from({ length: count - 1 }, immutableOwner),
      proofOnly()
    ];

    function failureOf(input: ReturnType<typeof setupInput>): GasTankSponsorshipPolicyError {
      try {
        assertAllowedConfidentialAccountSetupMessage(input);
      } catch (error) {
        expect(error).toBeInstanceOf(GasTankSponsorshipPolicyError);
        return error as GasTankSponsorshipPolicyError;
      }
      throw new Error("expected the setup message to be refused");
    }

    it("accepts Phantom's priority fee ahead of the plan and Lighthouse's checks after it", () => {
      const plain = assertAllowedConfidentialAccountSetupMessage(setupInput(plan()));
      const withWallet = assertAllowedConfidentialAccountSetupMessage(
        setupInput([limit(250_000), price(10_000n), ...plan(), guard(5), guard(9)])
      );
      expect(withWallet).toEqual(plain);
    });

    it("counts only the plan's own instructions against its limit of 12", () => {
      expect(() => assertAllowedConfidentialAccountSetupMessage(setupInput(ownInstructions(12)))).not.toThrow();
      const tenAdded = [limit(1), price(1n), ...Array.from({ length: 8 }, () => guard(2))];
      expect(() =>
        assertAllowedConfidentialAccountSetupMessage(setupInput([...tenAdded, ...ownInstructions(12)]))
      ).not.toThrow();
      // A thirteenth instruction of the plan's own is refused as before, whatever else is there.
      expect(failureOf(setupInput(ownInstructions(13))).code).toBe("confidential_setup_transaction_invalid");
      expect(failureOf(setupInput([limit(1), ...ownInstructions(13)])).code).toBe(
        "confidential_setup_transaction_invalid"
      );
      // Twelve of the plan's own and more than a wallet can add are too many in all.
      expect(
        failureOf(setupInput([...tenAdded, guard(2), ...ownInstructions(12)])).code
      ).toBe("confidential_setup_transaction_invalid");
    });

    it("refuses additions beyond what the browser accepts, with a code and a log detail for each", () => {
      const refused: Array<[string, Instruction[], string, string]> = [
        ["accounts on a Compute Budget instruction", [{ ...limit(200_000), accountIndices: [1] }, ...plan()],
          "sponsored_wallet_instruction_denied", "references accounts"],
        ["a Compute Budget instruction that is not a limit or price",
          [{ programAddressIndex: COMPUTE_BUDGET, accountIndices: [], data: Uint8Array.of(1, 0, 0, 1, 0) }, ...plan()],
          "sponsored_wallet_instruction_denied", "not a compute-unit limit or price"],
        ["a second compute-unit limit", [limit(100_000), limit(200_000), ...plan()],
          "sponsored_wallet_instruction_denied", "more than one"],
        ["Lighthouse MemoryWrite", [...plan(), guard(0)],
          "sponsored_wallet_instruction_denied", "Lighthouse instruction 0"],
        ["Lighthouse MemoryClose", [...plan(), guard(1)],
          "sponsored_wallet_instruction_denied", "Lighthouse instruction 1"],
        ["a priority fee above the cap", [limit(1_400_000), price(1_000_000_000n), ...plan()],
          "sponsored_wallet_priority_fee_denied", "priority fee"],
        ["eleven added instructions", [limit(1), price(1n), ...Array.from({ length: 9 }, () => guard(2)), ...plan()],
          "sponsored_wallet_instruction_denied", "added 11 instructions"]
      ];
      for (const [name, instructions, code, detail] of refused) {
        const error = failureOf(setupInput(instructions));
        expect(error.code, name).toBe(code);
        expect(error.detail, name).toMatch(/^the wallet /);
        expect(error.detail, name).toContain(detail);
      }
    });

    it("lets a check name only a signer that the plan itself needs", () => {
      // Make the token account (index 2) a signer of the message, as a proof account the plan creates is.
      const asSigner = (instructions: Instruction[]) => {
        const input = setupInput(instructions);
        input.message.header.numSignerAccounts = 3;
        return input;
      };
      const planUsingIt: Instruction = { ...proofOnly(), accountIndices: [2] };
      expect(() => assertAllowedConfidentialAccountSetupMessage(asSigner([planUsingIt, guard(5, [1, 2])]))).not.toThrow();
      const error = failureOf(asSigner([proofOnly(), guard(5, [1, 2])]));
      expect(error.code).toBe("sponsored_wallet_instruction_denied");
      expect(error.detail).toContain("needs a signature from an account the request does not use");
    });

    it("does not take wallet-added instructions for the setup itself", () => {
      expect(failureOf(setupInput([limit(200_000), price(1_000n)])).code).toBe(
        "confidential_setup_instruction_missing"
      );
      expect(failureOf(setupInput([guard(5)])).code).toBe("confidential_setup_instruction_missing");
    });

    it("still refuses an unknown program next to wallet additions, and names it in the log", () => {
      const error = failureOf(
        setupInput([limit(200_000), { programAddressIndex: 3, accountIndices: [], data: Uint8Array.of(1) }, ...plan()])
      );
      expect(error.code).toBe("confidential_setup_program_denied");
      expect(error.detail).toBe(`program ${mint}`);
    });
  });
});

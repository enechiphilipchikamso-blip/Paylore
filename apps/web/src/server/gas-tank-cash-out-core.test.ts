import {
  generateKeyPairSigner,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type KeyPairSigner
} from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  beginGasTankCashOutOperation: vi.fn(),
  bindGasTankProofAccountCreation: vi.fn(),
  claimGasTankCashOutCleanupWork: vi.fn(),
  completeGasTankCashOutCleanupIfResolved: vi.fn(),
  finishGasTankCashOutCleanup: vi.fn(),
  getGasTankCashOutOperation: vi.fn(),
  getGasTankCashOutOperationByKey: vi.fn(),
  listStaleGasTankCashOutOperations: vi.fn(),
  listUnclosedGasTankProofAccounts: vi.fn(),
  markGasTankCashOutCleanupPending: vi.fn(),
  recordGasTankProofAccount: vi.fn(),
  transitionGasTankCashOutSettlement: vi.fn()
}));
const proofRent = vi.hoisted(() => ({
  reconcileProofAccount: vi.fn(),
  reconcileProofAccountsForOperation: vi.fn()
}));
const budget = vi.hoisted(() => ({ creditProofRentForWorkspace: vi.fn() }));

vi.mock("@paylore/database", async () => ({
  ...(await vi.importActual<typeof import("@paylore/database")>("@paylore/database")),
  ...database
}));
vi.mock("./gas-tank-proof-rent-core", () => proofRent);
vi.mock("./archive-sponsor-budget-core", () => budget);

import type { RpcReader } from "./archive-cutoff-balance";
import {
  CASH_OUT_CLEANUP_RESEND_AFTER_MS,
  CASH_OUT_OUTCOME_UNKNOWN_AFTER_MS,
  CASH_OUT_RECONCILIATION_REQUIRED_AFTER_MS,
  CashOutAdmissionError,
  bindCashOutTransactionSignature,
  buildProofAccountCloseInstruction,
  checkCashOutAdmission,
  checkCleanupTarget,
  cleanupCashOutOperation,
  readWithdrawOutcome,
  registerCashOutTransaction,
  runCashOutMaintenance,
  settleCashOutOperation,
  type CashOutCleanupContext
} from "./gas-tank-cash-out-core";
import {
  RECORD_PROGRAM_ADDRESS,
  ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS
} from "./gas-tank-contributor-sponsorship-policy";

const db = {} as never;
const KEY = "plan-key-0123456789abcdef";
const workspaceId = "00000000-0000-4000-8000-000000000001";
const ownerAddress = "owner-wallet";
const t0 = new Date("2026-12-12T10:00:00.000Z");
const minutes = (count: number) => count * 60 * 1_000;

let gasTank: KeyPairSigner;
let contextAddress: string;
let recordAddress: string;
let blockhashText: string;

type Row = {
  id: string;
  workspaceId: string;
  ownerAddress: string;
  operationKey: string;
  settlementState: string;
  cleanupState: string;
  withdrawSignature: string | null;
  withdrawBlockhash: string | null;
  cleanupAttempts: number;
  nextCleanupAt: Date | null;
  lastCleanupError: string | null;
  settledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function operation(overrides: Partial<Row> = {}): Row {
  return {
    id: "op-1",
    workspaceId,
    ownerAddress,
    operationKey: KEY,
    settlementState: "PREPARED",
    cleanupState: "NOT_REQUIRED",
    withdrawSignature: null,
    withdrawBlockhash: null,
    cleanupAttempts: 0,
    nextCleanupAt: null,
    lastCleanupError: null,
    settledAt: null,
    createdAt: t0,
    updatedAt: t0,
    ...overrides
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  gasTank = await generateKeyPairSigner();
  contextAddress = (await generateKeyPairSigner()).address;
  recordAddress = (await generateKeyPairSigner()).address;
  blockhashText = (await generateKeyPairSigner()).address;
  budget.creditProofRentForWorkspace.mockResolvedValue(0);
  database.completeGasTankCashOutCleanupIfResolved.mockResolvedValue(false);
  database.markGasTankCashOutCleanupPending.mockResolvedValue(undefined);
  proofRent.reconcileProofAccountsForOperation.mockResolvedValue([]);
});

/** Decodes a base64 wire transaction into its compiled (legacy or v0) message. */
function compileWire(wire: string) {
  const decoded = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(wire, "base64")));
  const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  if (compiled.version === 1) throw new Error("A version 1 message was not expected.");
  return compiled;
}

function rpcFrom(handlers: Record<string, (params: readonly unknown[]) => unknown>) {
  const calls: Array<{ method: string; params: readonly unknown[] }> = [];
  const rpc = (async (method: string, params: readonly unknown[] = []) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected rpc ${method}`);
    return handler(params);
  }) as RpcReader;
  return { rpc, calls };
}

describe("readWithdrawOutcome", () => {
  it("is confirmed only when a finalized status carries no error", async () => {
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] })
    });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("confirmed");
  });

  it("is failed when the finalized status carries an error", async () => {
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: { InstructionError: [0, "x"] } }] })
    });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("failed");
  });

  it("waits while the status is only confirmed", async () => {
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "confirmed", err: null }] })
    });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("pending");
  });

  it("uses a finalized transaction lookup when the status history is empty", async () => {
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => ({ meta: { err: null } })
    });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("confirmed");
  });

  it("is dead only when nothing finalized exists and the blockhash is expired at finalized commitment", async () => {
    const { rpc, calls } = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null,
      isBlockhashValid: () => ({ value: false })
    });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("dead");
    expect(calls.find((call) => call.method === "isBlockhashValid")?.params).toEqual([
      "bh",
      { commitment: "finalized" }
    ]);
  });

  it("keeps waiting while the blockhash is still valid or unknown", async () => {
    const valid = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null,
      isBlockhashValid: () => ({ value: true })
    });
    await expect(readWithdrawOutcome(valid.rpc, "sig", "bh")).resolves.toBe("pending");
    const unknown = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null
    });
    await expect(readWithdrawOutcome(unknown.rpc, "sig", null)).resolves.toBe("pending");
    expect(unknown.calls.some((call) => call.method === "isBlockhashValid")).toBe(false);
  });

  it("treats an unreadable answer as pending, never as dead", async () => {
    const { rpc } = rpcFrom({ getSignatureStatuses: () => ({ value: "bad" }) });
    await expect(readWithdrawOutcome(rpc, "sig", "bh")).resolves.toBe("pending");
  });
});

describe("checkCashOutAdmission", () => {
  const facts = (overrides: Record<string, unknown> = {}) => ({
    workspaceId,
    ownerAddress,
    operationKey: KEY as string | null,
    gasTankAddress: "gas-tank",
    creations: [{ address: "ctx", kind: "zk_context_state" as const, ownerProgram: "p", lamports: 1n }],
    withdraw: false,
    ...overrides
  });

  it("does not track a transaction that creates no proof account and carries no withdrawal", async () => {
    await expect(checkCashOutAdmission(db, facts({ creations: [] }))).resolves.toEqual({ status: "untracked" });
    expect(database.getGasTankCashOutOperationByKey).not.toHaveBeenCalled();
  });

  it("requires a well-formed plan key for a tracked transaction", async () => {
    await expect(checkCashOutAdmission(db, facts({ operationKey: null }))).resolves.toEqual({
      status: "refused", code: "cash_out_operation_key_required"
    });
    await expect(checkCashOutAdmission(db, facts({ operationKey: "short" }))).resolves.toEqual({
      status: "refused", code: "cash_out_operation_key_required"
    });
    await expect(checkCashOutAdmission(db, facts({ operationKey: "bad key with spaces!!" }))).resolves.toEqual({
      status: "refused", code: "cash_out_operation_key_required"
    });
  });

  it("admits the first step of a new plan", async () => {
    database.getGasTankCashOutOperationByKey.mockResolvedValue(null);
    await expect(checkCashOutAdmission(db, facts())).resolves.toEqual({ status: "admitted" });
  });

  it("admits further steps while the plan is still being prepared", async () => {
    database.getGasTankCashOutOperationByKey.mockResolvedValue(operation({ settlementState: "PROOF_CONTEXTS_CREATED" }));
    await expect(checkCashOutAdmission(db, facts({ withdraw: true }))).resolves.toEqual({ status: "admitted" });
  });

  it.each(["WITHDRAW_CONFIRMED", "WITHDRAW_FAILED"])("refuses a new step once the outcome is final (%s)", async (state) => {
    database.getGasTankCashOutOperationByKey.mockResolvedValue(operation({ settlementState: state }));
    await expect(checkCashOutAdmission(db, facts({ withdraw: true }))).resolves.toEqual({
      status: "refused", code: "cash_out_operation_settled"
    });
  });

  it.each(["WITHDRAW_SUBMITTED", "OUTCOME_UNKNOWN", "RECONCILIATION_REQUIRED"])(
    "never admits a second withdrawal or another proof account while the first may still land (%s)",
    async (state) => {
      database.getGasTankCashOutOperationByKey.mockResolvedValue(operation({ settlementState: state }));
      await expect(checkCashOutAdmission(db, facts({ withdraw: true }))).resolves.toEqual({
        status: "refused", code: "cash_out_withdraw_in_progress"
      });
      await expect(checkCashOutAdmission(db, facts())).resolves.toEqual({
        status: "refused", code: "cash_out_withdraw_in_progress"
      });
    }
  );
});

describe("registerCashOutTransaction", () => {
  const creations = () => [
    { address: contextAddress, kind: "zk_context_state" as const, ownerProgram: ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS, lamports: 2_000_000n },
    { address: recordAddress, kind: "record" as const, ownerProgram: RECORD_PROGRAM_ADDRESS, lamports: 3_000_000n }
  ];
  const input = (overrides: Record<string, unknown> = {}) => ({
    workspaceId,
    ownerAddress,
    operationKey: KEY,
    gasTankAddress: gasTank.address,
    creations: creations(),
    withdraw: false,
    recentBlockhash: "bh-1",
    now: t0,
    ...overrides
  });

  it("creates the parent first and records every account bound to it, with the Gas Tank as authority and destination", async () => {
    const order: string[] = [];
    database.beginGasTankCashOutOperation.mockImplementation(async () => {
      order.push("parent");
      return { operation: operation(), created: true };
    });
    database.recordGasTankProofAccount.mockImplementation(async (_db: unknown, value: { address: string }) => {
      order.push(`account:${value.address}`);
      return { status: "recorded", account: {} };
    });
    const registration = await registerCashOutTransaction(db, input());
    expect(order).toEqual(["parent", `account:${contextAddress}`, `account:${recordAddress}`]);
    expect(registration).toEqual({
      operationId: "op-1",
      proofAddresses: [contextAddress, recordAddress],
      withdraw: false
    });
    expect(database.recordGasTankProofAccount).toHaveBeenCalledWith(db, expect.objectContaining({
      workspaceId,
      parentOperationId: "op-1",
      address: contextAddress,
      kind: "zk_context_state",
      payerAddress: gasTank.address,
      ownerProgram: ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS,
      closeAuthority: gasTank.address,
      refundDestination: gasTank.address,
      creationBlockhash: "bh-1",
      fundedLamports: "2000000"
    }));
    expect(database.recordGasTankProofAccount).toHaveBeenCalledWith(db, expect.objectContaining({
      address: recordAddress,
      kind: "record",
      ownerProgram: RECORD_PROGRAM_ADDRESS,
      fundedLamports: "3000000"
    }));
    expect(database.markGasTankCashOutCleanupPending).toHaveBeenCalledWith(db, {
      workspaceId, operationId: "op-1", now: t0
    });
  });

  it("does not schedule cleanup for the withdrawal step, which creates nothing", async () => {
    database.beginGasTankCashOutOperation.mockResolvedValue({ operation: operation(), created: false });
    const registration = await registerCashOutTransaction(db, input({ creations: [], withdraw: true }));
    expect(registration).toEqual({ operationId: "op-1", proofAddresses: [], withdraw: true });
    expect(database.recordGasTankProofAccount).not.toHaveBeenCalled();
    expect(database.markGasTankCashOutCleanupPending).not.toHaveBeenCalled();
  });

  it("returns null for an untracked transaction", async () => {
    await expect(registerCashOutTransaction(db, input({ creations: [] }))).resolves.toBeNull();
    expect(database.beginGasTankCashOutOperation).not.toHaveBeenCalled();
  });

  it("refuses a missing key before creating anything", async () => {
    await expect(registerCashOutTransaction(db, input({ operationKey: null }))).rejects.toMatchObject({
      code: "cash_out_operation_key_required"
    });
    expect(database.beginGasTankCashOutOperation).not.toHaveBeenCalled();
  });

  it("refuses a final operation and one whose withdrawal may still land, before any account is recorded", async () => {
    database.beginGasTankCashOutOperation.mockResolvedValue({ operation: operation({ settlementState: "WITHDRAW_CONFIRMED" }), created: false });
    await expect(registerCashOutTransaction(db, input())).rejects.toMatchObject({ code: "cash_out_operation_settled" });
    database.beginGasTankCashOutOperation.mockResolvedValue({ operation: operation({ settlementState: "WITHDRAW_SUBMITTED" }), created: false });
    await expect(registerCashOutTransaction(db, input())).rejects.toMatchObject({ code: "cash_out_withdraw_in_progress" });
    expect(database.recordGasTankProofAccount).not.toHaveBeenCalled();
  });

  it("refuses an account whose recorded facts conflict", async () => {
    database.beginGasTankCashOutOperation.mockResolvedValue({ operation: operation(), created: true });
    database.recordGasTankProofAccount.mockResolvedValue({ status: "conflict" });
    await expect(registerCashOutTransaction(db, input())).rejects.toBeInstanceOf(CashOutAdmissionError);
  });
});

describe("bindCashOutTransactionSignature", () => {
  const registration = (withdraw: boolean, proofAddresses: string[] = ["a", "b"]) => ({
    operationId: "op-1", proofAddresses, withdraw
  });

  it("binds the signature and blockhash to the accounts the transaction creates", async () => {
    database.bindGasTankProofAccountCreation.mockResolvedValue(true);
    await bindCashOutTransactionSignature(db, {
      workspaceId, registration: registration(false), signature: "sig-1", recentBlockhash: "bh-1", now: t0
    });
    expect(database.bindGasTankProofAccountCreation).toHaveBeenCalledWith(db, {
      workspaceId, addresses: ["a", "b"], creationSignature: "sig-1", creationBlockhash: "bh-1", now: t0
    });
    expect(database.transitionGasTankCashOutSettlement).not.toHaveBeenCalled();
  });

  it("stops the relay before it broadcasts when the signature cannot be bound", async () => {
    database.bindGasTankProofAccountCreation.mockResolvedValue(false);
    await expect(bindCashOutTransactionSignature(db, {
      workspaceId, registration: registration(false), signature: "sig-1", recentBlockhash: "bh-1"
    })).rejects.toMatchObject({ code: "cash_out_proof_account_conflict" });
  });

  it("records the withdrawal signature and blockhash before the withdrawal is sent", async () => {
    database.bindGasTankProofAccountCreation.mockResolvedValue(true);
    database.transitionGasTankCashOutSettlement.mockResolvedValue({ status: "transitioned", operation: operation() });
    await bindCashOutTransactionSignature(db, {
      workspaceId, registration: registration(true, []), signature: "sig-w", recentBlockhash: "bh-w", now: t0
    });
    expect(database.transitionGasTankCashOutSettlement).toHaveBeenCalledWith(db, {
      workspaceId,
      operationId: "op-1",
      to: "WITHDRAW_SUBMITTED",
      withdrawSignature: "sig-w",
      withdrawBlockhash: "bh-w",
      now: t0
    });
  });

  it("refuses a second, different withdrawal signature for the same cash-out", async () => {
    database.bindGasTankProofAccountCreation.mockResolvedValue(true);
    database.transitionGasTankCashOutSettlement.mockResolvedValue({ status: "invalid_transition", operation: operation() });
    await expect(bindCashOutTransactionSignature(db, {
      workspaceId, registration: registration(true, []), signature: "sig-2", recentBlockhash: "bh-2"
    })).rejects.toMatchObject({ code: "cash_out_withdraw_in_progress" });
  });
});

describe("settleCashOutOperation", () => {
  const withdrawing = (overrides: Partial<Row> = {}) => operation({
    settlementState: "WITHDRAW_SUBMITTED",
    withdrawSignature: "sig-w",
    withdrawBlockhash: "bh-w",
    updatedAt: t0,
    ...overrides
  });

  function transitions(opRow: Row) {
    database.getGasTankCashOutOperation.mockResolvedValue(opRow);
    database.transitionGasTankCashOutSettlement.mockImplementation(async (_db: unknown, value: { to: string }) => ({
      status: "transitioned",
      operation: { ...opRow, settlementState: value.to }
    }));
  }

  it("returns null for an unknown operation", async () => {
    database.getGasTankCashOutOperation.mockResolvedValue(null);
    const { rpc } = rpcFrom({});
    await expect(settleCashOutOperation(db, rpc, { workspaceId, operationId: "missing" })).resolves.toBeNull();
  });

  it("completes the cash-out when the withdrawal finalized, and credits verified refunds", async () => {
    transitions(withdrawing());
    budget.creditProofRentForWorkspace.mockResolvedValue(2);
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [{ confirmationStatus: "finalized", err: null }] })
    });
    const report = await settleCashOutOperation(db, rpc, { workspaceId, operationId: "op-1", now: t0 });
    expect(report?.settlementState).toBe("WITHDRAW_CONFIRMED");
    expect(report?.creditedAccounts).toBe(2);
    expect(proofRent.reconcileProofAccountsForOperation).toHaveBeenCalled();
    expect(database.completeGasTankCashOutCleanupIfResolved).toHaveBeenCalled();
  });

  it("marks the withdrawal failed only when it is proven dead", async () => {
    transitions(withdrawing());
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null,
      isBlockhashValid: () => ({ value: false })
    });
    const report = await settleCashOutOperation(db, rpc, { workspaceId, operationId: "op-1", now: t0 });
    expect(report?.settlementState).toBe("WITHDRAW_FAILED");
  });

  it("leaves a withdrawal alone while it may still land", async () => {
    transitions(withdrawing());
    const { rpc } = rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null,
      isBlockhashValid: () => ({ value: true })
    });
    const report = await settleCashOutOperation(db, rpc, {
      workspaceId, operationId: "op-1", now: new Date(t0.getTime() + minutes(1))
    });
    expect(report?.settlementState).toBe("WITHDRAW_SUBMITTED");
    expect(database.transitionGasTankCashOutSettlement).not.toHaveBeenCalled();
  });

  it("flags an unresolved withdrawal as unknown, then as needing reconciliation", async () => {
    const pendingRpc = () => rpcFrom({
      getSignatureStatuses: () => ({ value: [null] }),
      getTransaction: () => null,
      isBlockhashValid: () => ({ value: true })
    }).rpc;
    transitions(withdrawing());
    const unknown = await settleCashOutOperation(db, pendingRpc(), {
      workspaceId, operationId: "op-1", now: new Date(t0.getTime() + CASH_OUT_OUTCOME_UNKNOWN_AFTER_MS)
    });
    expect(unknown?.settlementState).toBe("OUTCOME_UNKNOWN");

    transitions(withdrawing({ settlementState: "OUTCOME_UNKNOWN" }));
    const required = await settleCashOutOperation(db, pendingRpc(), {
      workspaceId, operationId: "op-1", now: new Date(t0.getTime() + CASH_OUT_RECONCILIATION_REQUIRED_AFTER_MS)
    });
    expect(required?.settlementState).toBe("RECONCILIATION_REQUIRED");
  });

  it("calls a plan that never reached its withdrawal failed only after the abandonment window", async () => {
    transitions(operation({ settlementState: "PROOF_CONTEXTS_CREATED" }));
    const { rpc } = rpcFrom({});
    const young = await settleCashOutOperation(db, rpc, {
      workspaceId, operationId: "op-1", now: new Date(t0.getTime() + minutes(14))
    });
    expect(young?.settlementState).toBe("PROOF_CONTEXTS_CREATED");
    const old = await settleCashOutOperation(db, rpc, {
      workspaceId, operationId: "op-1", now: new Date(t0.getTime() + minutes(15))
    });
    expect(old?.settlementState).toBe("WITHDRAW_FAILED");
  });

  it("advances a prepared plan once a proof account is verified on chain", async () => {
    transitions(operation());
    proofRent.reconcileProofAccountsForOperation.mockResolvedValue([
      { address: contextAddress, inspection: { status: "open" }, changed: true }
    ]);
    const { rpc } = rpcFrom({});
    const report = await settleCashOutOperation(db, rpc, { workspaceId, operationId: "op-1", now: t0 });
    expect(report?.settlementState).toBe("PROOF_CONTEXTS_CREATED");
  });

  it("never reopens a final operation", async () => {
    database.getGasTankCashOutOperation.mockResolvedValue(withdrawing({ settlementState: "WITHDRAW_CONFIRMED" }));
    const { rpc, calls } = rpcFrom({});
    const report = await settleCashOutOperation(db, rpc, { workspaceId, operationId: "op-1", now: t0 });
    expect(report?.settlementState).toBe("WITHDRAW_CONFIRMED");
    expect(calls).toEqual([]);
    expect(database.transitionGasTankCashOutSettlement).not.toHaveBeenCalled();
  });
});

describe("checkCleanupTarget", () => {
  const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const addressBytes = (text: string) => Uint8Array.from(getAddressEncoder().encode(text as never));

  const account = (overrides: Record<string, unknown> = {}) => ({
    workspaceId,
    address: contextAddress,
    kind: "zk_context_state",
    state: "open",
    payerAddress: gasTank.address,
    ownerProgram: ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS,
    closeAuthority: gasTank.address,
    refundDestination: gasTank.address,
    creationSignature: "sig",
    creationBlockhash: "bh",
    fundedLamports: "2000000",
    creationBlockTime: null,
    createdAt: t0,
    parentOperationId: "op-1",
    ...overrides
  });
  const target = (kind: "zk" | "record", authority: string, owner = kind === "zk" ? ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS : RECORD_PROGRAM_ADDRESS) => {
    const authorityBytes = addressBytes(authority);
    const data = kind === "zk"
      ? Uint8Array.from([...authorityBytes, 1])
      : Uint8Array.from([1, ...authorityBytes]);
    return rpcFrom({
      getAccountInfo: () => ({ value: { owner, lamports: 2_000_000, data: [encode(data), "base64"] } })
    });
  };
  const input = () => ({ operationId: "op-1", gasTankAddress: gasTank.address });

  it("accepts an open context state whose authority is the Gas Tank", async () => {
    const { rpc, calls } = target("zk", gasTank.address);
    await expect(checkCleanupTarget(rpc, account() as never, input())).resolves.toEqual({
      status: "closable", kind: "zk_context_state"
    });
    expect(calls[0]!.params[1]).toMatchObject({ commitment: "finalized", dataSlice: { offset: 0, length: 33 } });
  });

  it("reads a record's authority after its version byte", async () => {
    const { rpc } = target("record", gasTank.address);
    await expect(checkCleanupTarget(rpc, account({
      address: recordAddress, kind: "record", ownerProgram: RECORD_PROGRAM_ADDRESS
    }) as never, input())).resolves.toEqual({ status: "closable", kind: "record" });
  });

  it("refuses an account bound to another operation", async () => {
    const { rpc, calls } = target("zk", gasTank.address);
    await expect(checkCleanupTarget(rpc, account({ parentOperationId: "op-2" }) as never, input())).resolves.toEqual({
      status: "refused", reason: "parent_operation_mismatch"
    });
    expect(calls).toEqual([]);
  });

  it.each([
    ["payerAddress"],
    ["closeAuthority"],
    ["refundDestination"]
  ])("refuses an account whose %s is not the Gas Tank", async (field) => {
    const { rpc, calls } = target("zk", gasTank.address);
    await expect(checkCleanupTarget(rpc, account({ [field]: "someone-else" }) as never, input())).resolves.toEqual({
      status: "refused", reason: "not_gas_tank_controlled"
    });
    expect(calls).toEqual([]);
  });

  it("refuses an unknown kind or an owner program that does not match its kind", async () => {
    const { rpc } = target("zk", gasTank.address);
    await expect(checkCleanupTarget(rpc, account({ kind: "token_account" }) as never, input())).resolves.toEqual({
      status: "refused", reason: "owner_program_mismatch"
    });
    await expect(checkCleanupTarget(rpc, account({ ownerProgram: RECORD_PROGRAM_ADDRESS }) as never, input())).resolves.toEqual({
      status: "refused", reason: "owner_program_mismatch"
    });
  });

  it("refuses when the chain says another program owns it", async () => {
    const { rpc } = target("zk", gasTank.address, "SomeOtherProgram1111111111111111111111111111");
    await expect(checkCleanupTarget(rpc, account() as never, input())).resolves.toEqual({
      status: "refused", reason: "owner_program_mismatch"
    });
  });

  it("refuses when the authority stored in the account is not the Gas Tank", async () => {
    const stranger = (await generateKeyPairSigner()).address;
    const { rpc } = target("zk", stranger);
    await expect(checkCleanupTarget(rpc, account() as never, input())).resolves.toEqual({
      status: "refused", reason: "authority_mismatch"
    });
  });

  it("reports an absent account so closure is reconciled instead of closed again", async () => {
    const { rpc } = rpcFrom({ getAccountInfo: () => ({ value: null }) });
    await expect(checkCleanupTarget(rpc, account() as never, input())).resolves.toEqual({ status: "absent" });
  });

  it("throws on an unreadable answer so the attempt is retried", async () => {
    const { rpc } = rpcFrom({ getAccountInfo: () => ({}) });
    await expect(checkCleanupTarget(rpc, account() as never, input())).rejects.toThrow();
  });
});

describe("buildProofAccountCloseInstruction", () => {
  it("closes a context state to the Gas Tank with the Gas Tank as authority", () => {
    const instruction = buildProofAccountCloseInstruction({ address: contextAddress, kind: "zk_context_state" }, gasTank);
    expect(instruction.programAddress).toBe(ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS);
    expect(Array.from(instruction.data ?? [])).toEqual([0]);
    expect(instruction.accounts?.map((meta) => meta.address)).toEqual([contextAddress, gasTank.address, gasTank.address]);
  });

  it("closes a record to the Gas Tank with the Gas Tank as authority", () => {
    const instruction = buildProofAccountCloseInstruction({ address: recordAddress, kind: "record" }, gasTank);
    expect(instruction.programAddress).toBe(RECORD_PROGRAM_ADDRESS);
    expect(Array.from(instruction.data ?? [])).toEqual([3]);
    expect(instruction.accounts?.map((meta) => meta.address)).toEqual([recordAddress, gasTank.address, gasTank.address]);
  });
});

describe("cleanupCashOutOperation", () => {
  type Stored = { address: string; kind: string; state: string; ownerProgram: string; parentOperationId: string };
  let stored: Stored[];
  let closedOnChain: Set<string>;
  let sent: string[];
  let finalized: boolean;

  function proofAccount(address: string, kind: "zk_context_state" | "record", state = "open") {
    return {
      workspaceId,
      address,
      kind,
      state,
      payerAddress: gasTank.address,
      ownerProgram: kind === "record" ? RECORD_PROGRAM_ADDRESS : ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS,
      closeAuthority: gasTank.address,
      refundDestination: gasTank.address,
      creationSignature: "sig",
      creationBlockhash: "bh",
      fundedLamports: "2000000",
      creationBlockTime: null,
      createdAt: t0,
      parentOperationId: "op-1"
    };
  }

  function context(extra: Partial<CashOutCleanupContext> & { authority?: string; rpcOverrides?: Record<string, (params: readonly unknown[]) => unknown> } = {}) {
    const authority = extra.authority ?? gasTank.address;
    const { rpc, calls } = rpcFrom({
      getAccountInfo: (params) => {
        const target = params[0] as string;
        if (closedOnChain.has(target)) return { value: null };
        const isRecord = target === recordAddress;
        const bytes = Uint8Array.from(getAddressEncoder().encode(authority as never));
        const data = isRecord ? Uint8Array.from([1, ...bytes]) : Uint8Array.from([...bytes, 1]);
        return {
          value: {
            owner: isRecord ? RECORD_PROGRAM_ADDRESS : ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS,
            lamports: 2_000_000,
            data: [Buffer.from(data).toString("base64"), "base64"]
          }
        };
      },
      getLatestBlockhash: () => ({ value: { blockhash: blockhashText, lastValidBlockHeight: 1_000 } }),
      sendTransaction: (params) => {
        const wire = params[0] as string;
        const decoded = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(wire, "base64")));
        sent.push(wire);
        const signature = getSignatureFromTransaction(decoded);
        // The close lands when it finalizes: the accounts it names are gone from now on.
        if (finalized) {
          const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
          for (const key of compiled.staticAccounts) {
            if (key === contextAddress || key === recordAddress) closedOnChain.add(key);
          }
        }
        return String(signature);
      },
      getSignatureStatuses: () => ({
        value: [finalized ? { confirmationStatus: "finalized", err: null } : { confirmationStatus: "processed", err: null }]
      }),
      ...(extra.rpcOverrides ?? {})
    });
    const signerUses: string[] = [];
    const cleanupContext: CashOutCleanupContext = {
      db,
      rpc,
      withGasTankSigner: async ({ operationKey }, withSigner) => {
        signerUses.push(operationKey);
        return withSigner(gasTank);
      },
      getGasTankAddress: async () => gasTank.address,
      confirmationWaitMs: 0,
      sleep: async () => undefined,
      now: () => t0,
      ...extra
    };
    return { cleanupContext, calls, signerUses };
  }

  beforeEach(() => {
    stored = [];
    closedOnChain = new Set();
    sent = [];
    finalized = true;
    database.getGasTankCashOutOperation.mockResolvedValue(operation({ settlementState: "WITHDRAW_CONFIRMED" }));
    database.listUnclosedGasTankProofAccounts.mockImplementation(async () => stored
      .filter((row) => ["creating", "open", "unknown"].includes(row.state))
      .map((row) => proofAccount(row.address, row.kind as "zk_context_state" | "record", row.state)));
    proofRent.reconcileProofAccountsForOperation.mockImplementation(async () =>
      stored.map((row) => ({ address: row.address, inspection: { status: row.state === "open" ? "open" : "closed" }, changed: false })));
    proofRent.reconcileProofAccount.mockImplementation(async (_db: unknown, _rpc: unknown, account: { address: string }) => {
      const row = stored.find((item) => item.address === account.address);
      if (row && closedOnChain.has(account.address)) row.state = "closed";
      return { address: account.address, inspection: { status: row?.state === "closed" ? "closed" : "open" }, changed: true };
    });
  });

  const seed = (...rows: Array<[string, "zk_context_state" | "record"]>) => {
    stored = rows.map(([address, kind]) => ({
      address, kind, state: "open", parentOperationId: "op-1",
      ownerProgram: kind === "record" ? RECORD_PROGRAM_ADDRESS : ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS
    }));
  };

  it("waits, without using up a retry, while the withdrawal may still land and sends nothing", async () => {
    database.getGasTankCashOutOperation.mockResolvedValue(operation({
      settlementState: "WITHDRAW_SUBMITTED", withdrawSignature: "sig-w", withdrawBlockhash: "bh-w", updatedAt: t0
    }));
    seed([contextAddress, "zk_context_state"]);
    const { cleanupContext, calls } = context({
      rpcOverrides: {
        getSignatureStatuses: () => ({ value: [null] }),
        getTransaction: () => null,
        isBlockhashValid: () => ({ value: true })
      }
    });
    const result = await cleanupCashOutOperation(cleanupContext, operation({ settlementState: "WITHDRAW_SUBMITTED" }) as never);
    expect(result).toMatchObject({ outcome: "retry", error: "withdrawal_outcome_pending", countAttempt: false });
    expect(calls.some((call) => call.method === "sendTransaction")).toBe(false);
  });

  it("is done when nothing is left open", async () => {
    stored = [];
    const { cleanupContext } = context();
    await expect(cleanupCashOutOperation(cleanupContext, operation() as never)).resolves.toEqual({ outcome: "cleaned" });
  });

  it("closes every open proof account with the Gas Tank as the only signer and credits the refund", async () => {
    seed([contextAddress, "zk_context_state"], [recordAddress, "record"]);
    const { cleanupContext, signerUses } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation({ cleanupAttempts: 2 }) as never);
    expect(result).toEqual({ outcome: "cleaned" });
    expect(sent).toHaveLength(1);
    expect(signerUses).toEqual(["cash-out-cleanup:op-1:2:0"]);

    const compiled = compileWire(sent[0]!);
    // One signature only: the Gas Tank pays and authorizes. No contributor signature is needed or used.
    expect(compiled.header.numSignerAccounts).toBe(1);
    expect(compiled.staticAccounts[0]).toBe(gasTank.address);
    const programs = compiled.instructions.map((instruction) => compiled.staticAccounts[instruction.programAddressIndex]);
    expect(programs.sort()).toEqual([RECORD_PROGRAM_ADDRESS, ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS].sort());
    expect(budget.creditProofRentForWorkspace).toHaveBeenCalledWith(db, workspaceId, t0);
  });

  it("moves no value other than the temporary rent: only close instructions are ever sent", async () => {
    seed([contextAddress, "zk_context_state"], [recordAddress, "record"]);
    const { cleanupContext } = context();
    await cleanupCashOutOperation(cleanupContext, operation() as never);
    const compiled = compileWire(sent[0]!);
    for (const instruction of compiled.instructions) {
      const program = compiled.staticAccounts[instruction.programAddressIndex];
      expect([ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS, RECORD_PROGRAM_ADDRESS]).toContain(program);
      expect([0, 3]).toContain(Array.from(instruction.data ?? [])[0]);
    }
  });

  it("does not send a close for an account the withdrawal transaction already closed", async () => {
    seed([contextAddress, "zk_context_state"], [recordAddress, "record"]);
    closedOnChain.add(contextAddress);
    closedOnChain.add(recordAddress);
    const { cleanupContext } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toEqual({ outcome: "cleaned" });
    expect(sent).toEqual([]);
  });

  it("never closes an account whose authority is not the Gas Tank and sends it to manual review", async () => {
    seed([contextAddress, "zk_context_state"]);
    const stranger = (await generateKeyPairSigner()).address;
    const { cleanupContext } = context({ authority: stranger });
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toEqual({ outcome: "manual_review", error: "authority_mismatch" });
    expect(sent).toEqual([]);
  });

  it("never closes an account bound to another operation", async () => {
    stored = [{ address: contextAddress, kind: "zk_context_state", state: "open", parentOperationId: "op-9", ownerProgram: ZK_ELGAMAL_PROOF_PROGRAM_ADDRESS }];
    database.listUnclosedGasTankProofAccounts.mockImplementation(async () => [
      { ...proofAccount(contextAddress, "zk_context_state"), parentOperationId: "op-9" }
    ]);
    const { cleanupContext } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toEqual({ outcome: "manual_review", error: "parent_operation_mismatch" });
    expect(sent).toEqual([]);
  });

  it("leaves a close that has not finalized for a later attempt, after its blockhash can expire", async () => {
    finalized = false;
    seed([contextAddress, "zk_context_state"]);
    const { cleanupContext } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toEqual({
      outcome: "retry", error: "proof_account_close_not_final", retryAfterMs: CASH_OUT_CLEANUP_RESEND_AFTER_MS
    });
    expect(sent).toHaveLength(1);
  });

  it("retries later when the Gas Tank is unavailable and sends nothing", async () => {
    seed([contextAddress, "zk_context_state"]);
    const { cleanupContext } = context({ withGasTankSigner: async () => null });
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toEqual({ outcome: "retry", error: "gas_tank_unavailable" });
    expect(sent).toEqual([]);
  });

  it("retries when the workspace has no Gas Tank address", async () => {
    seed([contextAddress, "zk_context_state"]);
    const { cleanupContext } = context({ getGasTankAddress: async () => null });
    await expect(cleanupCashOutOperation(cleanupContext, operation() as never)).resolves.toEqual({
      outcome: "retry", error: "gas_tank_unavailable"
    });
  });

  it("waits for an account whose creation is not yet established instead of closing around it", async () => {
    seed([contextAddress, "zk_context_state"]);
    stored[0]!.state = "creating";
    proofRent.reconcileProofAccountsForOperation.mockResolvedValue([
      { address: contextAddress, inspection: { status: "pending", reason: "creation_not_final" }, changed: false }
    ]);
    const { cleanupContext } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(result).toMatchObject({ outcome: "retry", error: "proof_account_creation_pending", countAttempt: false });
    expect(sent).toEqual([]);
  });

  it("splits closes into bounded transactions", async () => {
    const extra = await Promise.all([1, 2, 3, 4, 5].map(async () => (await generateKeyPairSigner()).address));
    seed(...extra.map((address) => [address, "zk_context_state"] as [string, "zk_context_state"]));
    const { cleanupContext, signerUses } = context();
    const result = await cleanupCashOutOperation(cleanupContext, operation() as never);
    expect(sent).toHaveLength(2);
    expect(signerUses).toEqual(["cash-out-cleanup:op-1:0:0", "cash-out-cleanup:op-1:0:4"]);
    // The fake chain only recognizes the two fixed accounts as closed, so the rest is retried.
    expect(result.outcome).toBe("retry");
  });
});

describe("runCashOutMaintenance", () => {
  const ctx = (): CashOutCleanupContext => ({
    db,
    rpc: (async () => { throw new Error("unexpected rpc"); }) as RpcReader,
    withGasTankSigner: async () => null,
    getGasTankAddress: async () => null,
    now: () => t0
  });

  it("settles stalled operations and records each cleanup outcome, isolating failures", async () => {
    database.listStaleGasTankCashOutOperations.mockResolvedValue([
      operation({ id: "stale-1" }),
      operation({ id: "stale-2" })
    ]);
    database.getGasTankCashOutOperation.mockImplementation(async (_db: unknown, _ws: string, id: string) => {
      if (id === "stale-1") throw new Error("provider down");
      return null;
    });
    database.claimGasTankCashOutCleanupWork.mockResolvedValue([
      operation({ id: "clean-1", settlementState: "WITHDRAW_CONFIRMED", cleanupState: "CLEANING" }),
      operation({ id: "clean-2", settlementState: "WITHDRAW_CONFIRMED", cleanupState: "CLEANING" })
    ]);
    // First: nothing open, so cleaned. Second: lookup throws, so a retry is recorded.
    database.getGasTankCashOutOperation.mockImplementation(async (_db: unknown, _ws: string, id: string) => {
      if (id === "stale-1" || id === "clean-2") throw new Error("provider down");
      if (id === "clean-1") return operation({ id: "clean-1", settlementState: "WITHDRAW_CONFIRMED" });
      return null;
    });
    database.listUnclosedGasTankProofAccounts.mockResolvedValue([]);
    database.finishGasTankCashOutCleanup.mockResolvedValue(null);

    const summary = await runCashOutMaintenance(ctx(), {});
    expect(summary).toMatchObject({ settled: 1, cleaned: 1, retried: 1, failures: 2 });
    expect(database.finishGasTankCashOutCleanup).toHaveBeenCalledWith(db, expect.objectContaining({
      operationId: "clean-1", outcome: "cleaned"
    }));
    expect(database.finishGasTankCashOutCleanup).toHaveBeenCalledWith(db, expect.objectContaining({
      operationId: "clean-2", outcome: "retry", error: "cleanup_attempt_failed"
    }));
  });

  it("stops starting new work once the deadline has passed and defers claimed cleanups without counting an attempt", async () => {
    database.listStaleGasTankCashOutOperations.mockResolvedValue([operation({ id: "stale-1" })]);
    database.claimGasTankCashOutCleanupWork.mockResolvedValue([operation({ id: "clean-1", cleanupState: "CLEANING" })]);
    database.finishGasTankCashOutCleanup.mockResolvedValue(null);
    const summary = await runCashOutMaintenance(ctx(), { deadline: t0.getTime() });
    expect(summary.settled).toBe(0);
    expect(database.getGasTankCashOutOperation).not.toHaveBeenCalled();
    expect(database.finishGasTankCashOutCleanup).toHaveBeenCalledWith(db, expect.objectContaining({
      outcome: "retry", error: "worker_out_of_time", countAttempt: false
    }));
  });

  it("passes a waiting cleanup through without using up its retries", async () => {
    database.listStaleGasTankCashOutOperations.mockResolvedValue([]);
    database.claimGasTankCashOutCleanupWork.mockResolvedValue([
      operation({ id: "clean-1", settlementState: "WITHDRAW_SUBMITTED", withdrawSignature: "sig-w", withdrawBlockhash: "bh", cleanupState: "CLEANING" })
    ]);
    database.getGasTankCashOutOperation.mockResolvedValue(
      operation({ id: "clean-1", settlementState: "WITHDRAW_SUBMITTED", withdrawSignature: "sig-w", withdrawBlockhash: "bh" })
    );
    database.finishGasTankCashOutCleanup.mockResolvedValue(null);
    const waiting = ctx();
    waiting.rpc = (async (method: string) => {
      if (method === "getSignatureStatuses") return { value: [null] };
      if (method === "getTransaction") return null;
      if (method === "isBlockhashValid") return { value: true };
      throw new Error(`unexpected ${method}`);
    }) as RpcReader;
    await runCashOutMaintenance(waiting, {});
    expect(database.finishGasTankCashOutCleanup).toHaveBeenCalledWith(db, expect.objectContaining({
      outcome: "retry", error: "withdrawal_outcome_pending", countAttempt: false, retryAfterMs: 60_000
    }));
  });
});

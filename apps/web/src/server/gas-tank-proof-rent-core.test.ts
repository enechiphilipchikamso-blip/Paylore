import { address, getAddressEncoder, getBase58Decoder } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  listUnclosedGasTankProofAccounts: vi.fn(),
  markGasTankProofAccountAbandoned: vi.fn(),
  markGasTankProofAccountClosed: vi.fn(),
  markGasTankProofAccountOpen: vi.fn(),
  markGasTankProofAccountUnknown: vi.fn()
}));

vi.mock("@paylore/database", () => database);

import type { RpcReader } from "./archive-cutoff-balance";
import {
  PROOF_ACCOUNT_CREATION_GRACE_MS,
  inspectProofAccount,
  parseFinalizedTransaction,
  reconcileProofAccount,
  reconcileProofAccountsForOperation,
  type ProofAccountRecord
} from "./gas-tank-proof-rent-core";

const db = {} as never;
const SYSTEM = "11111111111111111111111111111111";
const ZK = "ZkE1Gama1Proof11111111111111111111111111111";
const RECORD = "recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5";
const gasTank = "GasTank1111111111111111111111111111111111111";
const stranger = "Stranger11111111111111111111111111111111111";
const context = "Context1111111111111111111111111111111111111";
const record = "Record11111111111111111111111111111111111111";
const FUNDED = 2_000_000;
const created = new Date("2026-06-10T00:00:00.000Z");
const later = new Date(created.getTime() + 60 * 60 * 1_000);

type Instruction = { program: string; accounts: string[]; data: Uint8Array };

function createAccountData(lamports: number, owner: string): Uint8Array {
  const data = new Uint8Array(52);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0, true);
  view.setBigUint64(4, BigInt(lamports), true);
  view.setBigUint64(12, 100n, true);
  data.set(getAddressEncoder().encode(address(owner)), 20);
  return data;
}

function transferData(lamports: number): Uint8Array {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, BigInt(lamports), true);
  return data;
}

function transaction(input: {
  slot?: number;
  blockTime?: number | null;
  err?: unknown;
  fee?: number;
  keys: string[];
  pre: number[];
  post: number[];
  instructions: Instruction[];
}) {
  const decoder = getBase58Decoder();
  const keys = [...input.keys];
  const index = (key: string) => {
    let found = keys.indexOf(key);
    if (found < 0) {
      keys.push(key);
      found = keys.length - 1;
    }
    return found;
  };
  const instructions = input.instructions.map((instruction) => ({
    programIdIndex: index(instruction.program),
    accounts: instruction.accounts.map(index),
    data: decoder.decode(instruction.data)
  }));
  return {
    slot: input.slot ?? 1,
    blockTime: input.blockTime === undefined ? Math.floor(created.getTime() / 1000) : input.blockTime,
    meta: {
      err: input.err ?? null,
      fee: input.fee ?? 5_000,
      preBalances: keys.map((_, position) => input.pre[position] ?? 1),
      postBalances: keys.map((_, position) => input.post[position] ?? 1)
    },
    transaction: { message: { accountKeys: keys, instructions } }
  };
}

const creationTransaction = (overrides: Record<string, unknown> = {}) =>
  transaction({
    keys: [gasTank, context],
    pre: [10_000_000, 0],
    post: [10_000_000 - FUNDED - 5_000, FUNDED],
    instructions: [{ program: SYSTEM, accounts: [gasTank, context], data: createAccountData(FUNDED, ZK) }],
    ...overrides
  });

const closeTransaction = (overrides: Record<string, unknown> = {}) =>
  transaction({
    slot: 9,
    blockTime: Math.floor(later.getTime() / 1000),
    keys: [gasTank, context],
    pre: [5_000_000, FUNDED],
    post: [5_000_000 + FUNDED - 5_000, 0],
    instructions: [{ program: ZK, accounts: [context, gasTank, gasTank], data: Uint8Array.of(0) }],
    ...overrides
  });

function account(overrides: Partial<ProofAccountRecord> = {}): ProofAccountRecord {
  return {
    workspaceId: "workspace-a",
    address: context,
    kind: "zk_context_state",
    state: "creating",
    payerAddress: gasTank,
    ownerProgram: ZK,
    closeAuthority: gasTank,
    refundDestination: gasTank,
    creationSignature: "create-sig",
    creationBlockhash: "blockhash-1",
    fundedLamports: String(FUNDED),
    creationBlockTime: null,
    createdAt: created,
    ...overrides
  };
}

type ChainFixture = {
  onChain?: { owner: string; lamports: number } | null;
  transactions?: Record<string, unknown>;
  signatures?: Array<{ signature: string; err?: unknown }>;
  statusFound?: boolean;
  blockhashValid?: boolean;
};

function chain(fixture: ChainFixture): RpcReader {
  return async <T>(method: string, params: readonly unknown[] = []) => {
    if (method === "getAccountInfo") {
      return { value: fixture.onChain ?? null } as T;
    }
    if (method === "getTransaction") return (fixture.transactions?.[params[0] as string] ?? null) as T;
    if (method === "getSignaturesForAddress") {
      return (fixture.signatures ?? []).map((item) => ({ err: null, ...item })) as T;
    }
    if (method === "getSignatureStatuses") {
      return { value: [fixture.statusFound ? { confirmationStatus: "confirmed", err: null } : null] } as T;
    }
    if (method === "isBlockhashValid") return { value: fixture.blockhashValid ?? true } as T;
    throw new Error(`unexpected rpc ${method}`);
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("parseFinalizedTransaction", () => {
  it("reads addresses, balances and instructions", () => {
    const parsed = parseFinalizedTransaction(closeTransaction());
    expect(parsed).toMatchObject({
      failed: false,
      fee: 5_000n,
      keys: [gasTank, context, ZK],
      pre: [5_000_000n, BigInt(FUNDED), 1n],
      post: [5_000_000n + BigInt(FUNDED) - 5_000n, 0n, 1n]
    });
    expect(parsed?.instructions[0]).toMatchObject({ program: ZK, accounts: [context, gasTank, gasTank] });
    expect(Array.from(parsed!.instructions[0]!.data)).toEqual([0]);
  });

  it("includes lookup-table addresses and flags a failed transaction", () => {
    const base = closeTransaction({ err: { InstructionError: [0, "Custom"] } }) as Record<string, any>;
    base.meta.loadedAddresses = { writable: ["Loaded11111111111111111111111111111111111111"], readonly: [] };
    base.meta.preBalances.push(7);
    base.meta.postBalances.push(7);
    const parsed = parseFinalizedTransaction(base);
    expect(parsed?.failed).toBe(true);
    expect(parsed?.keys.at(-1)).toBe("Loaded11111111111111111111111111111111111111");
  });

  it("rejects anything that does not fully describe the transaction", () => {
    expect(parseFinalizedTransaction(null)).toBeNull();
    expect(parseFinalizedTransaction({ meta: null })).toBeNull();
    const broken = closeTransaction() as Record<string, any>;
    broken.meta.preBalances = [1];
    expect(parseFinalizedTransaction(broken)).toBeNull();
    const badData = closeTransaction() as Record<string, any>;
    badData.transaction.message.instructions[0].data = "0OIl";
    expect(parseFinalizedTransaction(badData)).toBeNull();
  });
});

describe("inspectProofAccount: creation", () => {
  it("is open when the creating transaction funded the account and it still exists", async () => {
    const rpc = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: { "create-sig": creationTransaction() }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "open",
      creationBlockTime: created
    });
  });

  it("does not trust an account owned by another program", async () => {
    const rpc = chain({
      onChain: { owner: SYSTEM, lamports: FUNDED },
      transactions: { "create-sig": creationTransaction() }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "owner_mismatch"
    });
  });

  it("does not credit an account that was funded with a different amount", async () => {
    const rpc = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: { "create-sig": creationTransaction({ post: [7_000_000, FUNDED + 1] }) }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_funding_mismatch"
    });
  });

  it("does not trust a creation that did not come from the recorded payer and owner", async () => {
    const otherOwner = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: {
        "create-sig": creationTransaction({
          instructions: [{ program: SYSTEM, accounts: [gasTank, context], data: createAccountData(FUNDED, RECORD) }]
        })
      }
    });
    await expect(inspectProofAccount(otherOwner, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_instruction_mismatch"
    });
    const otherPayer = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: {
        "create-sig": creationTransaction({
          keys: [stranger, context, gasTank],
          pre: [10_000_000, 0, 10_000_000],
          post: [7_000_000, FUNDED, 10_000_000],
          instructions: [{ program: SYSTEM, accounts: [stranger, context], data: createAccountData(FUNDED, ZK) }]
        })
      }
    });
    await expect(inspectProofAccount(otherPayer, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_instruction_mismatch"
    });
  });

  it("requires the payer's balance to have fallen by at least the funded rent", async () => {
    const rpc = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: { "create-sig": creationTransaction({ post: [10_000_000, FUNDED] }) }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_payer_mismatch"
    });
  });
});

describe("inspectProofAccount: closure", () => {
  it("proves a close from the instruction, the authority, the destination and the lamports returned", async () => {
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction(), "close-sig": closeTransaction() },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "closed",
      evidence: {
        closeSignature: "close-sig",
        closeBlockTime: later,
        returnedLamports: BigInt(FUNDED),
        creationBlockTime: created
      }
    });
  });

  it("proves the close of a staged record, whose authority and destination sit in the other order", async () => {
    const recordClose = transaction({
      slot: 9,
      blockTime: Math.floor(later.getTime() / 1000),
      keys: [gasTank, record],
      pre: [5_000_000, 2_600_000],
      post: [5_000_000 + 2_600_000 - 5_000, 0],
      instructions: [{ program: RECORD, accounts: [record, gasTank, gasTank], data: Uint8Array.of(3) }]
    });
    const recordCreate = transaction({
      keys: [gasTank, record],
      pre: [10_000_000, 0],
      post: [10_000_000 - 2_600_000 - 5_000, 2_600_000],
      instructions: [{ program: SYSTEM, accounts: [gasTank, record], data: createAccountData(2_600_000, RECORD) }]
    });
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": recordCreate, "close-sig": recordClose },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    const result = await inspectProofAccount(
      rpc,
      account({ address: record, kind: "record", ownerProgram: RECORD, fundedLamports: "2600000" }),
      later
    );
    expect(result).toMatchObject({ status: "closed", evidence: { returnedLamports: 2_600_000n } });
  });

  it("proves several accounts closed by one transaction separately", async () => {
    const other = "Context2222222222222222222222222222222222222";
    const closeBoth = transaction({
      slot: 9,
      blockTime: Math.floor(later.getTime() / 1000),
      keys: [gasTank, context, other],
      pre: [5_000_000, FUNDED, 1_800_000],
      post: [5_000_000 + FUNDED + 1_800_000 - 5_000, 0, 0],
      instructions: [
        { program: ZK, accounts: [context, gasTank, gasTank], data: Uint8Array.of(0) },
        { program: ZK, accounts: [other, gasTank, gasTank], data: Uint8Array.of(0) }
      ]
    });
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction(), "close-sig": closeBoth },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toMatchObject({
      status: "closed",
      evidence: { returnedLamports: BigInt(FUNDED) }
    });
  });

  it("accepts a destination that also paid the fee or funded new rent in the same transaction", async () => {
    const newRent = "NewRent11111111111111111111111111111111111111";
    const closeAndFund = transaction({
      slot: 9,
      blockTime: Math.floor(later.getTime() / 1000),
      keys: [gasTank, context, newRent],
      pre: [5_000_000, FUNDED, 0],
      // Refund of 2,000,000, minus the 5,000 fee, minus 1,000,000 of rent funded for another account.
      post: [5_000_000 + FUNDED - 5_000 - 1_000_000, 0, 1_000_000],
      instructions: [
        { program: ZK, accounts: [context, gasTank, gasTank], data: Uint8Array.of(0) },
        { program: SYSTEM, accounts: [gasTank, newRent], data: createAccountData(1_000_000, ZK) }
      ]
    });
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction(), "close-sig": closeAndFund },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toMatchObject({
      status: "closed"
    });
  });

  it("does not credit a close whose rent went to another destination", async () => {
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "close-sig": closeTransaction({
          keys: [gasTank, context, stranger],
          pre: [5_000_000, FUNDED, 0],
          post: [4_995_000, 0, FUNDED],
          instructions: [{ program: ZK, accounts: [context, stranger, gasTank], data: Uint8Array.of(0) }]
        })
      },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "close_destination_mismatch"
    });
  });

  it("does not credit a close made under another authority", async () => {
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "close-sig": closeTransaction({
          keys: [gasTank, context, stranger],
          pre: [5_000_000, FUNDED, 1],
          post: [5_000_000 + FUNDED - 5_000, 0, 1],
          instructions: [{ program: ZK, accounts: [context, gasTank, stranger], data: Uint8Array.of(0) }]
        })
      },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "close_destination_mismatch"
    });
  });

  it("does not credit an account that was drained by something other than a close instruction", async () => {
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "close-sig": closeTransaction({
          instructions: [{ program: SYSTEM, accounts: [context, gasTank], data: transferData(FUNDED) }]
        })
      },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "close_instruction_not_found"
    });
  });

  it("does not credit when the destination did not actually gain the returned lamports", async () => {
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "close-sig": closeTransaction({ post: [5_000_000 - 5_000, 0] })
      },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "destination_delta_mismatch"
    });
  });

  it("ignores failed transactions and never finds a close that did not happen", async () => {
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "failed-close": closeTransaction({ err: { InstructionError: [0, "Custom"] } })
      },
      signatures: [{ signature: "failed-close", err: { InstructionError: [0, "Custom"] } }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "close_not_found"
    });
  });

  it("leaves an absent account unresolved when its history cannot be read", async () => {
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction() },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    await expect(inspectProofAccount(rpc, account({ state: "open" }), later)).resolves.toEqual({
      status: "unresolved",
      reason: "close_transaction_unavailable"
    });
  });
});

describe("inspectProofAccount: an account that may never have been created", () => {
  const justAfterGrace = new Date(created.getTime() + PROOF_ACCOUNT_CREATION_GRACE_MS + 1_000);

  it("is pending while the creating transaction could still land", async () => {
    const rpc = chain({ onChain: null, blockhashValid: true });
    await expect(inspectProofAccount(rpc, account(), justAfterGrace)).resolves.toEqual({
      status: "pending",
      reason: "creation_not_final"
    });
  });

  it("is pending until the grace period has passed even if the blockhash expired", async () => {
    const rpc = chain({ onChain: null, blockhashValid: false });
    await expect(inspectProofAccount(rpc, account(), new Date(created.getTime() + 60_000))).resolves.toEqual({
      status: "pending",
      reason: "creation_not_final"
    });
  });

  it("is pending while any node has seen the signature", async () => {
    const rpc = chain({ onChain: null, blockhashValid: false, statusFound: true });
    await expect(inspectProofAccount(rpc, account(), justAfterGrace)).resolves.toEqual({
      status: "pending",
      reason: "creation_not_final"
    });
  });

  it("is abandoned once the transaction can provably no longer land", async () => {
    const rpc = chain({ onChain: null, blockhashValid: false });
    await expect(inspectProofAccount(rpc, account(), justAfterGrace)).resolves.toEqual({
      status: "abandoned",
      reason: "creation_transaction_absent"
    });
  });

  it("is abandoned when the creating transaction failed and the account does not exist", async () => {
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction({ err: { InstructionError: [0, "Custom"] } }) }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "abandoned",
      reason: "creation_transaction_failed"
    });
  });

  it("is unresolved when a failed creation is nevertheless on chain", async () => {
    const rpc = chain({
      onChain: { owner: ZK, lamports: FUNDED },
      transactions: { "create-sig": creationTransaction({ err: { InstructionError: [0, "Custom"] } }) }
    });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_failed_but_account_exists"
    });
  });

  it("is unresolved when the account exists but its creating transaction cannot be found", async () => {
    const rpc = chain({ onChain: { owner: ZK, lamports: FUNDED } });
    await expect(inspectProofAccount(rpc, account(), later)).resolves.toEqual({
      status: "unresolved",
      reason: "creation_transaction_unavailable"
    });
  });

  it("treats a record that was never signed as pending, then abandoned", async () => {
    const rpc = chain({ onChain: null });
    const unsigned = account({ creationSignature: null, creationBlockhash: null });
    await expect(inspectProofAccount(rpc, unsigned, new Date(created.getTime() + 1_000))).resolves.toEqual({
      status: "pending",
      reason: "grace_period"
    });
    await expect(inspectProofAccount(rpc, unsigned, justAfterGrace)).resolves.toEqual({
      status: "abandoned",
      reason: "never_signed"
    });
  });

  it("flags an unsigned record whose account exists", async () => {
    const rpc = chain({ onChain: { owner: ZK, lamports: FUNDED } });
    await expect(
      inspectProofAccount(rpc, account({ creationSignature: null, creationBlockhash: null }), later)
    ).resolves.toEqual({ status: "unresolved", reason: "unsigned_account_exists" });
  });

  it("propagates a provider failure instead of deciding anything", async () => {
    const rpc: RpcReader = async () => {
      throw new Error("provider down");
    };
    await expect(inspectProofAccount(rpc, account(), later)).rejects.toThrow("provider down");
  });
});

describe("reconcileProofAccount", () => {
  const verifiedClose = () =>
    chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction(), "close-sig": closeTransaction() },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });

  it("opens a created account", async () => {
    database.markGasTankProofAccountOpen.mockResolvedValue(true);
    const rpc = chain({ onChain: { owner: ZK, lamports: FUNDED }, transactions: { "create-sig": creationTransaction() } });
    const result = await reconcileProofAccount(db, rpc, account(), later);
    expect(result).toMatchObject({ changed: true, inspection: { status: "open" } });
    expect(database.markGasTankProofAccountOpen).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      address: context,
      creationBlockTime: created,
      now: later
    });
  });

  it("does not reopen an account that is already open", async () => {
    const rpc = chain({ onChain: { owner: ZK, lamports: FUNDED }, transactions: { "create-sig": creationTransaction() } });
    await expect(reconcileProofAccount(db, rpc, account({ state: "open" }), later)).resolves.toMatchObject({
      changed: false
    });
    expect(database.markGasTankProofAccountOpen).not.toHaveBeenCalled();
  });

  it("records a verified close with the returned lamports and the creation time", async () => {
    database.markGasTankProofAccountClosed.mockResolvedValue({ status: "closed" });
    const result = await reconcileProofAccount(db, verifiedClose(), account({ state: "open" }), later);
    expect(result.changed).toBe(true);
    expect(database.markGasTankProofAccountClosed).toHaveBeenCalledWith(db, {
      workspaceId: "workspace-a",
      address: context,
      closeSignature: "close-sig",
      closeBlockTime: later,
      returnedLamports: String(FUNDED),
      creationBlockTime: created,
      now: later
    });
  });

  it("reports an already-recorded close as unchanged so a retry never double counts", async () => {
    database.markGasTankProofAccountClosed.mockResolvedValue({ status: "already_closed" });
    const result = await reconcileProofAccount(db, verifiedClose(), account({ state: "open" }), later);
    expect(result.changed).toBe(false);
  });

  it("marks an account whose creation provably never happened as abandoned", async () => {
    database.markGasTankProofAccountAbandoned.mockResolvedValue(true);
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction({ err: { InstructionError: [0, "Custom"] } }) }
    });
    const result = await reconcileProofAccount(db, rpc, account(), later);
    expect(result).toMatchObject({ changed: true, inspection: { status: "abandoned" } });
  });

  it("records conflicting evidence as unknown, never as closed", async () => {
    database.markGasTankProofAccountUnknown.mockResolvedValue(true);
    const rpc = chain({
      onChain: null,
      transactions: {
        "create-sig": creationTransaction(),
        "close-sig": closeTransaction({
          keys: [gasTank, context, stranger],
          pre: [5_000_000, FUNDED, 0],
          post: [4_995_000, 0, FUNDED],
          instructions: [{ program: ZK, accounts: [context, stranger, gasTank], data: Uint8Array.of(0) }]
        })
      },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    const result = await reconcileProofAccount(db, rpc, account({ state: "open" }), later);
    expect(result).toMatchObject({ changed: true, inspection: { status: "unresolved" } });
    expect(database.markGasTankProofAccountClosed).not.toHaveBeenCalled();
  });

  it("changes nothing while the evidence is still pending", async () => {
    const rpc = chain({ onChain: null, blockhashValid: true });
    const result = await reconcileProofAccount(db, rpc, account(), new Date(created.getTime() + 30_000));
    expect(result).toMatchObject({ changed: false, inspection: { status: "pending" } });
    for (const mark of Object.values(database)) expect(mark).not.toHaveBeenCalled();
  });
});

describe("reconcileProofAccountsForOperation", () => {
  it("reconciles every unclosed account of the operation", async () => {
    database.listUnclosedGasTankProofAccounts.mockResolvedValue([
      account({ state: "open" }),
      account({ address: record, kind: "record", ownerProgram: RECORD, creationSignature: "record-sig" })
    ]);
    database.markGasTankProofAccountClosed.mockResolvedValue({ status: "closed" });
    const rpc = chain({
      onChain: null,
      transactions: { "create-sig": creationTransaction(), "close-sig": closeTransaction() },
      signatures: [{ signature: "close-sig" }, { signature: "create-sig" }]
    });
    const results = await reconcileProofAccountsForOperation(db, rpc, {
      workspaceId: "workspace-a",
      operationId: "operation-1",
      now: later
    });
    expect(database.listUnclosedGasTankProofAccounts).toHaveBeenCalledWith(db, "workspace-a", "operation-1");
    expect(results).toHaveLength(2);
    expect(results[0]!.inspection.status).toBe("closed");
  });
});

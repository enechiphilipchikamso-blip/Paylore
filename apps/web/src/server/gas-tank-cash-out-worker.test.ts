import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The scheduled reconciler signs cleanup closes with the workspace Gas Tank key. The key is opened
 * only for the length of one callback and zeroed afterwards, it is never opened without the
 * envelope key or a stored Gas Tank, and it must belong to the stored Gas Tank address.
 */
const database = vi.hoisted(() => ({ getWorkspaceGasTank: vi.fn() }));
const crypto = vi.hoisted(() => ({ openGasTankKey: vi.fn() }));
const kit = vi.hoisted(() => ({ createKeyPairSignerFromBytes: vi.fn() }));
const budget = vi.hoisted(() => ({ createBudgetedGasTankSigner: vi.fn() }));

vi.mock("@paylore/database", () => database);
vi.mock("./reserve-crypto-policy", () => crypto);
vi.mock("@solana/kit", () => kit);
vi.mock("./archive-sponsor-budget-core", () => budget);

import { createCashOutCleanupContext } from "./gas-tank-cash-out-worker";

const db = { marker: "db" } as never;
const rpc = { marker: "rpc" } as never;
const gasTank = { address: "GasTankAddress11111111111111111111111111111", encryptedDataKey: "sealed" };
const baseSigner = { address: gasTank.address };
const budgetedSigner = { address: gasTank.address, budgeted: true };

function newContext(overrides: { envelopeKey?: string | undefined } = {}) {
  return createCashOutCleanupContext({
    db,
    rpc,
    envelopeKey: "envelopeKey" in overrides ? overrides.envelopeKey : "envelope-key",
    confirmationWaitMs: 1234,
    now: () => new Date("2026-12-01T00:00:00.000Z")
  });
}

describe("createCashOutCleanupContext", () => {
  let privateKey: Buffer;

  beforeEach(() => {
    vi.resetAllMocks();
    privateKey = Buffer.alloc(64, 7);
    database.getWorkspaceGasTank.mockResolvedValue(gasTank);
    crypto.openGasTankKey.mockReturnValue(privateKey);
    kit.createKeyPairSignerFromBytes.mockResolvedValue(baseSigner);
    budget.createBudgetedGasTankSigner.mockReturnValue(budgetedSigner);
  });

  it("passes the database, RPC reader, wait and clock through", () => {
    const context = newContext();
    expect(context.db).toBe(db);
    expect(context.rpc).toBe(rpc);
    expect(context.confirmationWaitMs).toBe(1234);
    expect(context.now?.().toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reads the Gas Tank address for a workspace, or null when it has none", async () => {
    const context = newContext();
    await expect(context.getGasTankAddress("workspace-1")).resolves.toBe(gasTank.address);
    expect(database.getWorkspaceGasTank).toHaveBeenCalledWith(db, "workspace-1");

    database.getWorkspaceGasTank.mockResolvedValue(null);
    await expect(context.getGasTankAddress("workspace-2")).resolves.toBeNull();
  });

  it("opens no key and never calls back when the envelope key is missing", async () => {
    const callback = vi.fn();
    const result = await newContext({ envelopeKey: undefined }).withGasTankSigner(
      { workspaceId: "workspace-1", operationKey: "operation-1" },
      callback
    );
    expect(result).toBeNull();
    expect(callback).not.toHaveBeenCalled();
    expect(database.getWorkspaceGasTank).not.toHaveBeenCalled();
    expect(crypto.openGasTankKey).not.toHaveBeenCalled();
  });

  it("opens no key and never calls back when the workspace has no Gas Tank", async () => {
    database.getWorkspaceGasTank.mockResolvedValue(null);
    const callback = vi.fn();
    const result = await newContext().withGasTankSigner(
      { workspaceId: "workspace-1", operationKey: "operation-1" },
      callback
    );
    expect(result).toBeNull();
    expect(callback).not.toHaveBeenCalled();
    expect(crypto.openGasTankKey).not.toHaveBeenCalled();
  });

  it("hands over a signer budgeted as the cash-out that created the proof accounts, then zeroes the key", async () => {
    let keyDuringCallback: number[] | undefined;
    const result = await newContext().withGasTankSigner(
      { workspaceId: "workspace-1", operationKey: "operation-1" },
      async (signer) => {
        keyDuringCallback = [...privateKey];
        expect(signer).toBe(budgetedSigner);
        return "closed";
      }
    );

    expect(result).toBe("closed");
    // The key was still intact while the callback ran and is wiped afterwards.
    expect(keyDuringCallback?.every((byte) => byte === 7)).toBe(true);
    expect([...privateKey].every((byte) => byte === 0)).toBe(true);

    expect(crypto.openGasTankKey).toHaveBeenCalledWith("workspace-1", gasTank, "envelope-key");
    expect(budget.createBudgetedGasTankSigner).toHaveBeenCalledTimes(1);
    expect(budget.createBudgetedGasTankSigner).toHaveBeenCalledWith(baseSigner, {
      db,
      workspaceId: "workspace-1",
      // Cleanup is a continuation of the cash-out, never a fifth sponsored family.
      operation: "contributor_cash_out",
      operationKey: "operation-1",
      rpc
    });
  });

  it("builds the signer from a copy so zeroing the opened key cannot change it mid-use", async () => {
    await newContext().withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-1" }, async () => 1);
    const bytes = kit.createKeyPairSignerFromBytes.mock.calls[0]?.[0] as Uint8Array;
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).not.toBe(privateKey);
    expect(bytes.length).toBe(64);
  });

  it("zeroes the key and passes the error on when the callback fails", async () => {
    await expect(
      newContext().withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-1" }, async () => {
        throw new Error("close_failed");
      })
    ).rejects.toThrow("close_failed");
    expect([...privateKey].every((byte) => byte === 0)).toBe(true);
  });

  it("refuses a key that does not belong to the stored Gas Tank address and zeroes it", async () => {
    kit.createKeyPairSignerFromBytes.mockResolvedValue({ address: "SomeOtherAddress1111111111111111111111111111" });
    const callback = vi.fn();
    await expect(
      newContext().withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-1" }, callback)
    ).rejects.toThrow("gas_tank_key_identity_mismatch");
    expect(callback).not.toHaveBeenCalled();
    expect(budget.createBudgetedGasTankSigner).not.toHaveBeenCalled();
    expect([...privateKey].every((byte) => byte === 0)).toBe(true);
  });

  it("zeroes the key when the stored key cannot be turned into a signer", async () => {
    kit.createKeyPairSignerFromBytes.mockRejectedValue(new Error("bad key bytes"));
    await expect(
      newContext().withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-1" }, async () => 1)
    ).rejects.toThrow("bad key bytes");
    expect([...privateKey].every((byte) => byte === 0)).toBe(true);
  });

  it("opens the key once per call so each close gets a fresh, separately budgeted signer", async () => {
    const context = newContext();
    await context.withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-1" }, async () => 1);
    privateKey = Buffer.alloc(64, 9);
    crypto.openGasTankKey.mockReturnValue(privateKey);
    await context.withGasTankSigner({ workspaceId: "workspace-1", operationKey: "operation-2" }, async () => 2);
    expect(crypto.openGasTankKey).toHaveBeenCalledTimes(2);
    expect(budget.createBudgetedGasTankSigner.mock.calls.map((call) => call[1].operationKey)).toEqual([
      "operation-1",
      "operation-2"
    ]);
  });
});

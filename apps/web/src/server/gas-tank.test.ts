import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createWorkspaceLedgerEntry: vi.fn(),
  createWorkspaceNotificationForAdministrators: vi.fn(),
  getWorkspaceSubscription: vi.fn(),
  getWorkspaceGasTank: vi.fn(),
  updateWorkspaceGasTankBalance: vi.fn(),
  readSolanaRpc: vi.fn()
}));

vi.mock("@paylore/database", () => mocks);
vi.mock("./config", () => ({
  loadPayloreConfig: () => ({})
}));
vi.mock("./solana/rpc", () => ({
  readSolanaRpc: mocks.readSolanaRpc
}));
vi.mock("server-only", () => ({}));

import {
  initializeWorkspaceGasTank,
  submitWorkspaceGasTankFunding,
  verifyAndRestoreWorkspaceGasTank,
  verifyWorkspaceGasTankFunding
} from "./gas-tank";
import { WorkspaceArchiveOperationDeniedError } from "./workspace-entitlement";

const gasTank = {
  address: "gas-tank-address",
  balanceLamports: "50",
  lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z")
};

function fundingTransaction() {
  return {
    meta: { err: null },
    transaction: {
      message: {
        accountKeys: [{ pubkey: "payer-address", signer: true }],
        instructions: [{
          program: "system",
          parsed: {
            type: "transfer",
            info: {
              source: "payer-address",
              destination: gasTank.address,
              lamports: "100"
            }
          }
        }]
      }
    }
  };
}

describe("Gas Tank funding balance reconciliation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getWorkspaceSubscription.mockResolvedValue({
      status: "active",
      periodEnd: new Date("2999-01-01T00:00:00.000Z")
    });
    mocks.getWorkspaceGasTank.mockResolvedValue(gasTank);
    mocks.createWorkspaceLedgerEntry.mockResolvedValue({
      entry: {},
      created: true
    });
    mocks.createWorkspaceNotificationForAdministrators.mockResolvedValue(
      undefined
    );
    mocks.updateWorkspaceGasTankBalance.mockImplementation(
      async (_db, _workspaceId, balanceLamports) => ({
        ...gasTank,
        balanceLamports
      })
    );
    mocks.readSolanaRpc.mockImplementation(async (method: string) => {
      if (method === "getTransaction") return fundingTransaction();
      if (method === "getSignatureStatuses") {
        return {
          value: [{ confirmationStatus: "finalized", err: null }]
        };
      }
      if (method === "getBalance") return { value: 150 };
      throw new Error(`Unexpected RPC method: ${method}`);
    });
  });

  it("persists the live post-funding balance rather than the stale pre-funding snapshot", async () => {
    const result = await verifyWorkspaceGasTankFunding({} as never, {
      workspaceId: "workspace-1",
      payer: "payer-address",
      signature: "5".repeat(64),
      expectedLamports: "100"
    });

    expect(result).toEqual({
      status: "finalized",
      duplicate: false,
      balanceLamports: "150"
    });
    expect(mocks.updateWorkspaceGasTankBalance).toHaveBeenCalledWith(
      {},
      "workspace-1",
      "150"
    );
  });
});

describe("Gas Tank services in Read-Only Archive", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getWorkspaceGasTank.mockResolvedValue(gasTank);
    mocks.getWorkspaceSubscription.mockResolvedValue({
      status: "archived",
      periodEnd: new Date("2026-01-01T00:00:00.000Z")
    });
  });

  it("refuses to verify a manual top-up and never reads the chain or records funding", async () => {
    await expect(verifyWorkspaceGasTankFunding({} as never, {
      workspaceId: "workspace-1",
      payer: "payer-address",
      signature: "5".repeat(64),
      expectedLamports: "100"
    })).rejects.toMatchObject({ code: "gas_tank_top_up_unavailable_in_archive" });
    expect(mocks.readSolanaRpc).not.toHaveBeenCalled();
    expect(mocks.createWorkspaceLedgerEntry).not.toHaveBeenCalled();
    expect(mocks.updateWorkspaceGasTankBalance).not.toHaveBeenCalled();
    expect(mocks.createWorkspaceNotificationForAdministrators).not.toHaveBeenCalled();
  });

  it("refuses to submit a funding transaction before decoding or broadcasting it", async () => {
    await expect(submitWorkspaceGasTankFunding({} as never, {
      workspaceId: "workspace-1",
      payer: "payer-address",
      transactionBase64: "AQID",
      expectedLamports: "100"
    })).rejects.toBeInstanceOf(WorkspaceArchiveOperationDeniedError);
    expect(mocks.getWorkspaceGasTank).not.toHaveBeenCalled();
  });

  it("refuses Gas Tank initialization and backup restore as paid-only operations", async () => {
    await expect(initializeWorkspaceGasTank({} as never, "workspace-1"))
      .rejects.toMatchObject({ code: "workspace_read_only" });
    await expect(verifyAndRestoreWorkspaceGasTank({} as never, "workspace-1"))
      .rejects.toMatchObject({ code: "workspace_read_only" });
    expect(mocks.getWorkspaceGasTank).not.toHaveBeenCalled();
  });

  it("refuses when the workspace never activated", async () => {
    mocks.getWorkspaceSubscription.mockResolvedValue(null);
    await expect(submitWorkspaceGasTankFunding({} as never, {
      workspaceId: "workspace-1", payer: "p", transactionBase64: "AQID", expectedLamports: "100"
    })).rejects.toMatchObject({ code: "gas_tank_top_up_unavailable_in_archive" });
  });

  it("refuses at exactly the paid-through boundary", async () => {
    const now = new Date("2026-06-01T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      mocks.getWorkspaceSubscription.mockResolvedValue({ status: "active", periodEnd: now });
      await expect(submitWorkspaceGasTankFunding({} as never, {
        workspaceId: "workspace-1", payer: "p", transactionBase64: "AQID", expectedLamports: "100"
      })).rejects.toMatchObject({ code: "gas_tank_top_up_unavailable_in_archive" });
    } finally {
      vi.useRealTimers();
    }
  });
});

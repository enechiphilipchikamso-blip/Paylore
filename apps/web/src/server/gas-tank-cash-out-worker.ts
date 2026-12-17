import { createKeyPairSignerFromBytes } from "@solana/kit";
import { getWorkspaceGasTank, type Database } from "@paylore/database";
import type { RpcReader } from "./archive-cutoff-balance";
import { createBudgetedGasTankSigner } from "./archive-sponsor-budget-core";
import type { CashOutCleanupContext } from "./gas-tank-cash-out-core";
import { openGasTankKey } from "./reserve-crypto-policy";

/**
 * Binds the cash-out cleanup to this runtime's database, RPC reader and Gas Tank key custody.
 * Runtime-neutral on purpose (no `server-only` marker): the scheduled Netlify reconciler imports
 * it directly. The sealed Gas Tank key is opened only for the length of one close and zeroed
 * afterwards, and in Read-Only Archive the signer reserves each close's maximum fee against the
 * frozen sponsor budget before it signs.
 */
export function createCashOutCleanupContext(input: {
  db: Database;
  rpc: RpcReader;
  /** The Gas Tank envelope key; without it nothing can be signed and cleanup waits. */
  envelopeKey: string | undefined;
  confirmationWaitMs?: number;
  now?: () => Date;
}): CashOutCleanupContext {
  const { db, rpc, envelopeKey } = input;
  return {
    db,
    rpc,
    confirmationWaitMs: input.confirmationWaitMs,
    now: input.now,
    getGasTankAddress: async (workspaceId) => (await getWorkspaceGasTank(db, workspaceId))?.address ?? null,
    withGasTankSigner: async ({ workspaceId, operationKey }, withSigner) => {
      if (!envelopeKey) return null;
      const gasTank = await getWorkspaceGasTank(db, workspaceId);
      if (!gasTank) return null;
      const privateKey = openGasTankKey(workspaceId, gasTank, envelopeKey);
      try {
        const base = await createKeyPairSignerFromBytes(new Uint8Array(privateKey));
        if (base.address !== gasTank.address) throw new Error("gas_tank_key_identity_mismatch");
        const signer = createBudgetedGasTankSigner(base, {
          db,
          workspaceId,
          // Cleanup is a continuation of the cash-out that created the proof accounts, so it is
          // budgeted and policed as that one sponsored family, never as another.
          operation: "contributor_cash_out",
          operationKey,
          rpc
        });
        return await withSigner(signer);
      } finally {
        privateKey.fill(0);
      }
    }
  };
}

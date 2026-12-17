import { createDatabase } from "../../packages/database/src/index";
import { parseConfig, parsePayloreConfig } from "../../apps/web/src/server/config";
import { readSolanaRpcWithProviders } from "../../apps/web/src/server/solana/rpc-core";
import { runCashOutMaintenance } from "../../apps/web/src/server/gas-tank-cash-out-core";
import { createCashOutCleanupContext } from "../../apps/web/src/server/gas-tank-cash-out-worker";

/**
 * Settles contributor cash-outs whose outcome is still open and closes the temporary proof
 * accounts a Gas-Tank-paid cash-out left behind. Scheduled functions have a short budget, so the
 * pass stops starting work well before it, and every step is idempotent and resumable.
 */
export const config = {
  schedule: "* * * * *"
};

const WORK_BUDGET_MS = 20_000;

function configuredRpc() {
  const config = parsePayloreConfig(process.env);
  const providers = [{
    name: config.PAYLORE_RPC_PRIMARY_PROVIDER,
    url: config.PAYLORE_RPC_PRIMARY_URL,
    apiKey: config.PAYLORE_RPC_PRIMARY_API_KEY
  }];
  if (config.PAYLORE_RPC_SECONDARY_URL && config.PAYLORE_RPC_SECONDARY_PROVIDER) {
    providers.push({
      name: config.PAYLORE_RPC_SECONDARY_PROVIDER,
      url: config.PAYLORE_RPC_SECONDARY_URL,
      apiKey: config.PAYLORE_RPC_SECONDARY_API_KEY
    });
  }
  return { providers, envelopeKey: config.PAYLORE_GAS_TANK_ENVELOPE_KEY };
}

export default async function reconcileSponsoredOperations() {
  const appConfig = parseConfig(process.env);
  const { providers, envelopeKey } = configuredRpc();
  const { db, client } = createDatabase(appConfig.DATABASE_URL);
  const startedAt = Date.now();
  try {
    const summary = await runCashOutMaintenance(
      createCashOutCleanupContext({
        db,
        rpc: (method, params) => readSolanaRpcWithProviders(method, params ?? [], providers),
        envelopeKey
      }),
      { deadline: startedAt + WORK_BUDGET_MS }
    );
    console.log(JSON.stringify({ event: "sponsored_operations_reconciled", ...summary }));
  } finally {
    await client.end({ timeout: 5 });
  }
}

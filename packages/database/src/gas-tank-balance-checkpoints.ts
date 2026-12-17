import { and, eq, gte, inArray, lte } from "drizzle-orm";
import type { Database } from "./client";
import { gasTankBalanceCheckpoints } from "./schema";

/**
 * Durable cache of finalized Gas Tank balance observations.
 *
 * A finalized transaction is immutable, so the balance it left behind is evidence that stays
 * valid forever. The cutoff reconstruction reuses these rows instead of asking an RPC provider
 * again, and an auditor can see which finalized observation every Archive cap rests on.
 */

const LAMPORTS_PATTERN = /^(0|[1-9][0-9]*)$/;

export type GasTankBalanceCheckpointInput = {
  workspaceId: string;
  gasTankAddress: string;
  signature: string;
  slot: number;
  blockTime: Date | null;
  preLamports: bigint;
  postLamports: bigint;
  feePayer: boolean;
  feeLamports: bigint;
  failed: boolean;
};

export type GasTankBalanceCheckpoint = {
  signature: string;
  slot: number;
  blockTime: Date | null;
  preLamports: bigint;
  postLamports: bigint;
  feePayer: boolean;
  feeLamports: bigint;
  failed: boolean;
};

/** Stores observations idempotently; an existing observation of the same signature is never rewritten. */
export async function recordGasTankBalanceCheckpoints(
  db: Database,
  inputs: readonly GasTankBalanceCheckpointInput[]
): Promise<void> {
  if (inputs.length === 0) return;
  await db
    .insert(gasTankBalanceCheckpoints)
    .values(inputs.map((input) => {
      if (input.preLamports < 0n || input.postLamports < 0n || input.feeLamports < 0n) {
        throw new Error("Invalid Gas Tank balance checkpoint.");
      }
      return {
        workspaceId: input.workspaceId,
        gasTankAddress: input.gasTankAddress,
        signature: input.signature,
        slot: String(input.slot),
        blockTime: input.blockTime,
        preLamports: input.preLamports.toString(),
        postLamports: input.postLamports.toString(),
        feePayer: input.feePayer,
        feeLamports: input.feeLamports.toString(),
        failed: input.failed
      };
    }))
    .onConflictDoNothing({
      target: [
        gasTankBalanceCheckpoints.workspaceId,
        gasTankBalanceCheckpoints.gasTankAddress,
        gasTankBalanceCheckpoints.signature
      ]
    });
}

export async function listGasTankBalanceCheckpoints(
  db: Database,
  input: { workspaceId: string; gasTankAddress: string; signatures: readonly string[] }
): Promise<GasTankBalanceCheckpoint[]> {
  if (input.signatures.length === 0) return [];
  const rows = await db
    .select()
    .from(gasTankBalanceCheckpoints)
    .where(and(
      eq(gasTankBalanceCheckpoints.workspaceId, input.workspaceId),
      eq(gasTankBalanceCheckpoints.gasTankAddress, input.gasTankAddress),
      inArray(gasTankBalanceCheckpoints.signature, [...input.signatures])
    ));
  return rows.flatMap((row) => {
    if (
      !LAMPORTS_PATTERN.test(row.preLamports) ||
      !LAMPORTS_PATTERN.test(row.postLamports) ||
      !LAMPORTS_PATTERN.test(row.feeLamports)
    ) {
      return [];
    }
    return [{
      signature: row.signature,
      slot: Number(row.slot),
      blockTime: row.blockTime,
      preLamports: BigInt(row.preLamports),
      postLamports: BigInt(row.postLamports),
      feePayer: row.feePayer,
      feeLamports: BigInt(row.feeLamports),
      failed: row.failed
    }];
  });
}

/** Finalized observations whose block time falls inside [from, to]; used to avoid re-reading the same history. */
export async function listGasTankBalanceCheckpointsBetween(
  db: Database,
  input: { workspaceId: string; gasTankAddress: string; from: Date; to: Date }
): Promise<GasTankBalanceCheckpoint[]> {
  const rows = await db
    .select()
    .from(gasTankBalanceCheckpoints)
    .where(and(
      eq(gasTankBalanceCheckpoints.workspaceId, input.workspaceId),
      eq(gasTankBalanceCheckpoints.gasTankAddress, input.gasTankAddress),
      gte(gasTankBalanceCheckpoints.blockTime, input.from),
      lte(gasTankBalanceCheckpoints.blockTime, input.to)
    ))
    .limit(500);
  return rows.flatMap((row) => {
    if (
      !LAMPORTS_PATTERN.test(row.preLamports) ||
      !LAMPORTS_PATTERN.test(row.postLamports) ||
      !LAMPORTS_PATTERN.test(row.feeLamports)
    ) {
      return [];
    }
    return [{
      signature: row.signature,
      slot: Number(row.slot),
      blockTime: row.blockTime,
      preLamports: BigInt(row.preLamports),
      postLamports: BigInt(row.postLamports),
      feePayer: row.feePayer,
      feeLamports: BigInt(row.feeLamports),
      failed: row.failed
    }];
  });
}

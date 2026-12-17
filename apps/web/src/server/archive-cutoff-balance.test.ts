import { PROOF_RENT_CUTOFF_MARGIN_MS } from "@paylore/database";
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_SETTLEMENT_SECONDS,
  CUTOFF_AMBIGUITY_SECONDS,
  MAX_SIGNATURE_PAGES,
  SIGNATURE_PAGE_LIMIT,
  classifyBlockTime,
  gasTankDebit,
  parseGasTankObservation,
  reconstructGasTankSpendableAtCutoff,
  type ObservedGasTankTransaction,
  type RpcReader
} from "./archive-cutoff-balance";

const gasTank = "GasTank1111111111111111111111111111111111111";
const cutoff = new Date("2026-06-01T00:00:00.000Z");
const cutoffSeconds = Math.floor(cutoff.getTime() / 1000);

type Entry = {
  signature: string;
  slot: number;
  blockTime: number | null;
  pre: number;
  post: number;
  fee?: number;
  payer?: boolean;
  err?: unknown;
};

function transactionResult(entry: Entry) {
  const payer = entry.payer !== false;
  return {
    slot: entry.slot,
    blockTime: entry.blockTime,
    meta: {
      fee: entry.fee ?? 5_000,
      err: entry.err ?? null,
      preBalances: payer ? [entry.pre, 7] : [9, entry.pre],
      postBalances: payer ? [entry.post, 7] : [9, entry.post]
    },
    transaction: { message: { accountKeys: payer ? [gasTank, "other"] : ["other", gasTank] } }
  };
}

function history(entries: Entry[], balance = 0) {
  const newestFirst = [...entries].sort((a, b) => b.slot - a.slot);
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const rpc: RpcReader = async <T>(method: string, params: readonly unknown[] = []) => {
    calls.push({ method, params: [...params] });
    if (method === "getSignaturesForAddress") {
      const options = params[1] as { before?: string; limit: number };
      const start = options.before
        ? newestFirst.findIndex((entry) => entry.signature === options.before) + 1
        : 0;
      return newestFirst.slice(start, start + options.limit).map((entry) => ({
        signature: entry.signature,
        slot: entry.slot,
        blockTime: entry.blockTime,
        err: entry.err ?? null
      })) as T;
    }
    if (method === "getTransaction") {
      const entry = entries.find((candidate) => candidate.signature === params[0]);
      return (entry ? transactionResult(entry) : null) as T;
    }
    if (method === "getBalance") return { value: balance } as T;
    throw new Error(`unexpected rpc ${method}`);
  };
  return { rpc, calls };
}

const funding: Entry = {
  signature: "funding",
  slot: 10,
  blockTime: cutoffSeconds - 86_400,
  pre: 0,
  post: 10_000_000,
  payer: false
};

describe("classifyBlockTime", () => {
  it("separates definitely-before, ambiguous and beyond-settlement transactions", () => {
    expect(classifyBlockTime(cutoffSeconds - CUTOFF_AMBIGUITY_SECONDS - 1, cutoffSeconds)).toBe("before");
    expect(classifyBlockTime(cutoffSeconds - CUTOFF_AMBIGUITY_SECONDS, cutoffSeconds)).toBe("window");
    expect(classifyBlockTime(cutoffSeconds, cutoffSeconds)).toBe("window");
    expect(
      classifyBlockTime(cutoffSeconds + ARCHIVE_SETTLEMENT_SECONDS + CUTOFF_AMBIGUITY_SECONDS, cutoffSeconds)
    ).toBe("window");
    expect(
      classifyBlockTime(cutoffSeconds + ARCHIVE_SETTLEMENT_SECONDS + CUTOFF_AMBIGUITY_SECONDS + 1, cutoffSeconds)
    ).toBe("after_range");
  });

  it("treats an unknown block time as ambiguous, never as safe", () => {
    expect(classifyBlockTime(null, cutoffSeconds)).toBe("window");
  });
});

describe("parseGasTankObservation", () => {
  it("reads the Gas Tank balance effect, fee payer role and failure", () => {
    const parsed = parseGasTankObservation(
      transactionResult({ signature: "s", slot: 5, blockTime: 123, pre: 1_000, post: 400, fee: 100, err: { x: 1 } }),
      "s",
      gasTank
    );
    expect(parsed).toEqual({
      signature: "s",
      slot: 5,
      blockTime: 123,
      pre: 1_000n,
      post: 400n,
      feePayer: true,
      fee: 100n,
      failed: true
    });
  });

  it("recognizes an inbound transfer where the Gas Tank did not pay", () => {
    const parsed = parseGasTankObservation(
      transactionResult({ signature: "s", slot: 5, blockTime: 123, pre: 0, post: 500, payer: false }),
      "s",
      gasTank
    );
    expect(parsed).toMatchObject({ feePayer: false, pre: 0n, post: 500n, failed: false });
  });

  it("finds the Gas Tank among loaded lookup-table addresses", () => {
    const parsed = parseGasTankObservation(
      {
        slot: 9,
        blockTime: 5,
        meta: {
          fee: 5_000,
          err: null,
          preBalances: [100, 200, 300],
          postBalances: [100, 200, 450],
          loadedAddresses: { writable: [gasTank], readonly: [] }
        },
        transaction: { message: { accountKeys: ["payer", "program"] } }
      },
      "s",
      gasTank
    );
    expect(parsed).toMatchObject({ pre: 300n, post: 450n, feePayer: false });
  });

  it("returns null when the result does not prove the Gas Tank's balance effect", () => {
    expect(parseGasTankObservation(null, "s", gasTank)).toBeNull();
    expect(parseGasTankObservation({ slot: 1, meta: null }, "s", gasTank)).toBeNull();
    expect(
      parseGasTankObservation(
        { slot: 1, meta: { fee: 1, preBalances: [1], postBalances: [1] }, transaction: { message: { accountKeys: ["x"] } } },
        "s",
        gasTank
      )
    ).toBeNull();
    expect(
      parseGasTankObservation(
        {
          slot: 1,
          meta: { fee: 1, preBalances: [1.5], postBalances: [1] },
          transaction: { message: { accountKeys: [gasTank] } }
        },
        "s",
        gasTank
      )
    ).toBeNull();
  });

  it("uses the fallback slot and block time when the result omits them", () => {
    const result = transactionResult({ signature: "s", slot: 5, blockTime: 123, pre: 10, post: 5 }) as Record<string, unknown>;
    delete result.slot;
    delete result.blockTime;
    expect(parseGasTankObservation(result, "s", gasTank, { slot: 77, blockTime: 88 })).toMatchObject({
      slot: 77,
      blockTime: 88
    });
    expect(parseGasTankObservation(result, "s", gasTank)).toBeNull();
  });
});

describe("gasTankDebit", () => {
  const base: ObservedGasTankTransaction = {
    signature: "s",
    slot: 1,
    blockTime: 1,
    pre: 1_000_000n,
    post: 1_000_000n,
    feePayer: true,
    fee: 5_000n,
    failed: false
  };

  it("is the fee when nothing else left the account", () => {
    expect(gasTankDebit({ ...base, post: 995_000n })).toBe(5_000n);
  });

  it("is the full decrease when rent was funded as well", () => {
    expect(gasTankDebit({ ...base, post: 0n })).toBe(1_000_000n);
  });

  it("never counts a refund as a negative cost", () => {
    expect(gasTankDebit({ ...base, post: 3_000_000n })).toBe(5_000n);
  });

  it("is zero for a transaction somebody else paid for that only credited the account", () => {
    expect(gasTankDebit({ ...base, feePayer: false, post: 2_000_000n })).toBe(0n);
  });
});

describe("reconstructGasTankSpendableAtCutoff", () => {
  it("is the anchor balance when nothing happened near the cutoff", async () => {
    const { rpc } = history([funding]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 10_000_000n });
    if (result.status === "complete") {
      expect(result.evidence.anchor).toMatchObject({ kind: "transaction", signature: "funding" });
      expect(result.evidence.windowTransactionCount).toBe(0);
    }
  });

  it("never reads transactions that landed beyond the settlement range", async () => {
    const { rpc, calls } = history([
      funding,
      { signature: "late-gift", slot: 500, blockTime: cutoffSeconds + 30 * 86_400, pre: 10_000_000, post: 99_000_000, payer: false }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 10_000_000n });
    const fetched = calls.filter((call) => call.method === "getTransaction").map((call) => call.params[0]);
    expect(fetched).toEqual(["funding"]);
    expect(calls.some((call) => call.method === "getBalance")).toBe(false);
  });

  it("ignores inbound credits inside the window and keeps the lowest consistent balance", async () => {
    const { rpc } = history([
      funding,
      { signature: "dust", slot: 20, blockTime: cutoffSeconds + 5, pre: 10_000_000, post: 10_000_001, payer: false },
      { signature: "gift", slot: 21, blockTime: cutoffSeconds + 9, pre: 10_000_001, post: 60_000_001, payer: false }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 10_000_000n });
  });

  it("subtracts a Gas Tank spend that may have landed after the cutoff", async () => {
    const { rpc } = history([
      funding,
      { signature: "spend", slot: 20, blockTime: cutoffSeconds + 40, pre: 10_000_000, post: 9_000_000 }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 9_000_000n });
  });

  it("uses the balance left by a spend that could have landed before the cutoff when it is lower", async () => {
    const { rpc } = history([
      funding,
      { signature: "spend", slot: 20, blockTime: cutoffSeconds - 30, pre: 10_000_000, post: 7_000_000 },
      { signature: "refill", slot: 21, blockTime: cutoffSeconds + 30, pre: 7_000_000, post: 17_000_000, payer: false }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    // Either side of the cutoff, the Gas Tank held at least 7,000,000 before the refill.
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 7_000_000n });
  });

  it("charges the fee of a failed transaction", async () => {
    const { rpc } = history([
      funding,
      { signature: "failed", slot: 20, blockTime: cutoffSeconds + 10, pre: 10_000_000, post: 9_995_000, err: { InstructionError: [0, "Custom"] } }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 9_995_000n });
  });

  it("does not subtract a debit that an existing budget reservation already accounts for", async () => {
    const { rpc } = history([
      funding,
      { signature: "reserved", slot: 20, blockTime: cutoffSeconds + 40, pre: 10_000_000, post: 9_000_000 }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({
      rpc,
      gasTankAddress: gasTank,
      cutoff,
      excludeSignatures: new Set(["reserved"])
    });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 9_000_000n });
  });

  it("reuses cached observations instead of asking the provider again", async () => {
    const { rpc, calls } = history([funding]);
    const cached = new Map<string, ObservedGasTankTransaction>([
      [
        "funding",
        { signature: "funding", slot: 10, blockTime: cutoffSeconds - 86_400, pre: 0n, post: 10_000_000n, feePayer: false, fee: 5_000n, failed: false }
      ]
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff, cached });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 10_000_000n });
    expect(calls.some((call) => call.method === "getTransaction")).toBe(false);
    if (result.status === "complete") expect(result.fetched).toEqual([]);
  });

  it("returns what it fetched so the caller can persist checkpoints", async () => {
    const { rpc } = history([funding]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result.status === "complete" && result.fetched.map((item) => item.signature)).toEqual(["funding"]);
  });

  it("walks several signature pages to reach the anchor", async () => {
    const filler: Entry[] = Array.from({ length: SIGNATURE_PAGE_LIMIT + 400 }, (_, index) => ({
      signature: `late-${index}`,
      slot: 1_000 + index,
      blockTime: cutoffSeconds + 30 * 86_400,
      pre: 10_000_000,
      post: 10_000_000,
      payer: false
    }));
    const { rpc, calls } = history([funding, ...filler]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 10_000_000n });
    expect(calls.filter((call) => call.method === "getSignaturesForAddress")).toHaveLength(2);
  });

  it("is incomplete when the anchor cannot be reached within the page limit", async () => {
    let pages = 0;
    const rpc: RpcReader = async <T>() => {
      pages += 1;
      return Array.from({ length: SIGNATURE_PAGE_LIMIT }, (_, index) => ({
        signature: `sig-${pages}-${index}`,
        slot: 1_000_000 - pages * SIGNATURE_PAGE_LIMIT - index,
        blockTime: cutoffSeconds + 30 * 86_400,
        err: null
      })) as T;
    };
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toEqual({ status: "incomplete", reason: "too_many_signatures" });
    expect(pages).toBe(MAX_SIGNATURE_PAGES);
  });

  it("is incomplete when too many transactions sit around the cutoff", async () => {
    const entries: Entry[] = [funding];
    let balance = 10_000_000;
    for (let index = 0; index < 3; index += 1) {
      entries.push({ signature: `w${index}`, slot: 20 + index, blockTime: cutoffSeconds + index, pre: balance, post: balance - 5_000 });
      balance -= 5_000;
    }
    const { rpc } = history(entries);
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff, maxWindowTransactions: 2 })
    ).resolves.toEqual({ status: "incomplete", reason: "too_many_transactions_near_cutoff" });
  });

  it("is incomplete when the balance chain has a gap", async () => {
    const { rpc } = history([
      funding,
      { signature: "gap", slot: 20, blockTime: cutoffSeconds + 5, pre: 9_000_000, post: 8_000_000 }
    ]);
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toEqual({ status: "incomplete", reason: "balance_chain_discontinuity" });
  });

  it("is incomplete when a transaction in range cannot be fetched", async () => {
    const entries: Entry[] = [
      funding,
      { signature: "pruned", slot: 20, blockTime: cutoffSeconds + 5, pre: 10_000_000, post: 9_000_000 }
    ];
    const base = history(entries);
    const rpc: RpcReader = async <T>(method: string, params: readonly unknown[] = []) => {
      if (method === "getTransaction" && params[0] === "pruned") return null as T;
      return base.rpc<T>(method, params);
    };
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toEqual({ status: "incomplete", reason: "transaction_unavailable" });
  });

  it("is incomplete when the provider returns something that is not a signature list", async () => {
    const rpc: RpcReader = async <T>() => ({ nope: true }) as T;
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toEqual({ status: "incomplete", reason: "invalid_rpc_response" });
  });

  it("proves an account that never held SOL only with a zero balance", async () => {
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc: history([], 0).rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toMatchObject({ status: "complete", spendableLowerBoundLamports: 0n });
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc: history([], 1).rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toEqual({ status: "incomplete", reason: "history_unavailable" });
  });

  it("accepts a history that starts inside the window only when it begins from an empty account", async () => {
    const first: Entry = { signature: "first", slot: 20, blockTime: cutoffSeconds + 5, pre: 0, post: 4_000_000, payer: false };
    await expect(
      reconstructGasTankSpendableAtCutoff({ rpc: history([first]).rpc, gasTankAddress: gasTank, cutoff })
    ).resolves.toMatchObject({ status: "complete", spendableLowerBoundLamports: 0n });
    await expect(
      reconstructGasTankSpendableAtCutoff({
        rpc: history([{ ...first, pre: 1_000 }]).rpc,
        gasTankAddress: gasTank,
        cutoff
      })
    ).resolves.toEqual({ status: "incomplete", reason: "history_unavailable" });
  });

  it("treats a transaction with an unknown block time as possibly on either side of the cutoff", async () => {
    const { rpc } = history([
      funding,
      { signature: "unknown-time", slot: 20, blockTime: null, pre: 10_000_000, post: 8_000_000 }
    ]);
    const result = await reconstructGasTankSpendableAtCutoff({ rpc, gasTankAddress: gasTank, cutoff });
    expect(result).toMatchObject({ status: "complete", spendableLowerBoundLamports: 8_000_000n });
  });
});

describe("cutoff margins", () => {
  it("uses the same ambiguity margin for the cap and for the proof-rent credit gate", () => {
    // The cap counts accounts created before `boundary - margin` as locked; the credit step only
    // releases accounts it classified with the same margin. A drift would make one side count rent
    // the other side never releases (or releases without having locked it).
    expect(PROOF_RENT_CUTOFF_MARGIN_MS).toBe(CUTOFF_AMBIGUITY_SECONDS * 1_000);
  });

  it("waits longer to settle than the ambiguity window it classifies", () => {
    expect(ARCHIVE_SETTLEMENT_SECONDS).toBeGreaterThan(CUTOFF_AMBIGUITY_SECONDS);
  });
});

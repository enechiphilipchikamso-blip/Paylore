/**
 * Reconstructs what the Gas Tank could still spend as of the paid-through cutoff, from
 * finalized chain history only.
 *
 * The Archive sponsor budget must reflect the Gas Tank when the paid period ended, never the
 * balance on whatever day somebody first needed Archive sponsorship. Every figure here is a
 * proven lower bound: when history is missing, inconsistent or too large to examine, the result
 * is `incomplete` and the caller refuses to publish a budget instead of guessing.
 *
 * Why the proof is sound:
 *  - Only transactions the Gas Tank signed can lower its balance, so anything else that lands
 *    near the cutoff (a donation, dust, a refund) can only raise it and is never counted.
 *  - Block times are estimates, so transactions within an ambiguity margin of the cutoff are
 *    handled as "could be on either side": the lowest balance any of them could have left
 *    behind is used, and every debit that might have landed after the cutoff is subtracted.
 *  - Consecutive transactions must chain exactly (pre-balance of the newer equals the
 *    post-balance of the older); a missing transaction breaks the chain and the result is
 *    incomplete.
 *
 * The module has no database, secret or `server-only` dependency: it is shared by the Next.js
 * server and by standalone Netlify functions, which inject their own RPC reader.
 */

export type RpcReader = <T>(method: string, params?: readonly unknown[]) => Promise<T>;

/** Block times are validator-vote estimates; anything within this many seconds of the cutoff is ambiguous. */
export const CUTOFF_AMBIGUITY_SECONDS = 90;
/**
 * A transaction signed before the cutoff can land no later than this after it (a blockhash is
 * valid for roughly 90 seconds; the rest is finality and indexing lag). Materialization waits
 * for it, and the examined window extends over it so late landings are counted.
 */
export const ARCHIVE_SETTLEMENT_SECONDS = 300;
export const SIGNATURE_PAGE_LIMIT = 1_000;
export const MAX_SIGNATURE_PAGES = 30;
export const DEFAULT_MAX_WINDOW_TRANSACTIONS = 120;
const FETCH_CONCURRENCY = 8;

export type SignatureInfo = {
  signature: string;
  slot: number;
  blockTime: number | null;
  err?: unknown;
};

/** What a finalized transaction did to one account's balance. */
export type ObservedGasTankTransaction = {
  signature: string;
  slot: number;
  blockTime: number | null;
  pre: bigint;
  post: bigint;
  feePayer: boolean;
  fee: bigint;
  failed: boolean;
};

export type CutoffIncompleteReason =
  | "history_unavailable"
  | "too_many_signatures"
  | "too_many_transactions_near_cutoff"
  | "transaction_unavailable"
  | "balance_chain_discontinuity"
  | "invalid_rpc_response";

export type CutoffEvidence = {
  method: "finalized_chain_history_v2";
  cutoffSeconds: number;
  ambiguitySeconds: number;
  settlementSeconds: number;
  anchor:
    | { kind: "transaction"; signature: string; slot: number; blockTime: number | null; postLamports: string }
    | { kind: "empty_history" };
  windowTransactionCount: number;
  windowSignatures: string[];
  lowerBoundLamports: string;
  postCutoffDebitUpperBoundLamports: string;
};

export type CutoffReconstruction =
  | {
      status: "complete";
      /** Lamports the Gas Tank held at the cutoff, minus every own debit that may have landed after it; never negative. */
      spendableLowerBoundLamports: bigint;
      evidence: CutoffEvidence;
      /** Transactions read from the chain (not the cache); the caller may persist them as checkpoints. */
      fetched: ObservedGasTankTransaction[];
    }
  | { status: "incomplete"; reason: CutoffIncompleteReason };

export type TimeClass = "before" | "window" | "after_range";

export function classifyBlockTime(
  blockTime: number | null,
  cutoffSeconds: number,
  ambiguitySeconds = CUTOFF_AMBIGUITY_SECONDS,
  settlementSeconds = ARCHIVE_SETTLEMENT_SECONDS
): TimeClass {
  if (blockTime === null) return "window";
  if (blockTime < cutoffSeconds - ambiguitySeconds) return "before";
  if (blockTime > cutoffSeconds + settlementSeconds + ambiguitySeconds) return "after_range";
  return "window";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeLamports(value: unknown): bigint | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

/**
 * Reads one account's balance effect out of a `getTransaction` result (json encoding). Returns
 * null when the result does not prove it: no metadata, or the account is not in the message.
 */
export function parseGasTankObservation(
  result: unknown,
  signature: string,
  gasTankAddress: string,
  fallback?: { slot?: number; blockTime?: number | null }
): ObservedGasTankTransaction | null {
  if (!isRecord(result) || !isRecord(result.meta)) return null;
  const meta = result.meta;
  const transaction = isRecord(result.transaction) ? result.transaction : null;
  const message = transaction && isRecord(transaction.message) ? transaction.message : null;
  const staticKeys = message && Array.isArray(message.accountKeys)
    ? message.accountKeys.map((key) => (typeof key === "string" ? key : isRecord(key) && typeof key.pubkey === "string" ? key.pubkey : ""))
    : [];
  const loaded = isRecord(meta.loadedAddresses) ? meta.loadedAddresses : {};
  const keys = [
    ...staticKeys,
    ...(Array.isArray(loaded.writable) ? loaded.writable.map(String) : []),
    ...(Array.isArray(loaded.readonly) ? loaded.readonly.map(String) : [])
  ];
  const index = keys.indexOf(gasTankAddress);
  if (index < 0 || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)) return null;
  const pre = safeLamports(meta.preBalances[index]);
  const post = safeLamports(meta.postBalances[index]);
  const fee = safeLamports(meta.fee);
  if (pre === null || post === null || fee === null) return null;
  const slot = typeof result.slot === "number" ? result.slot : fallback?.slot;
  if (typeof slot !== "number" || !Number.isSafeInteger(slot)) return null;
  const blockTime = typeof result.blockTime === "number"
    ? result.blockTime
    : fallback?.blockTime ?? null;
  return {
    signature,
    slot,
    blockTime,
    pre,
    post,
    feePayer: index === 0,
    fee,
    failed: meta.err !== null && meta.err !== undefined
  };
}

/** What the Gas Tank paid in one transaction: its fee, or a larger net decrease (fee plus rent it funded). */
export function gasTankDebit(transaction: ObservedGasTankTransaction): bigint {
  const fee = transaction.feePayer ? transaction.fee : 0n;
  const decrease = transaction.pre > transaction.post ? transaction.pre - transaction.post : 0n;
  return decrease > fee ? decrease : fee;
}

type WalkResult =
  | {
      ok: true;
      /** Signatures newest to oldest that may sit on either side of the cutoff. */
      window: SignatureInfo[];
      anchor: SignatureInfo | null;
      /** History is fully listed and no transaction predates the window. */
      exhausted: boolean;
      oldest: SignatureInfo | null;
    }
  | { ok: false; reason: CutoffIncompleteReason };

function readSignatureInfos(value: unknown): SignatureInfo[] | null {
  if (!Array.isArray(value)) return null;
  const infos: SignatureInfo[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.signature !== "string" || typeof item.slot !== "number") return null;
    infos.push({
      signature: item.signature,
      slot: item.slot,
      blockTime: typeof item.blockTime === "number" ? item.blockTime : null,
      err: item.err
    });
  }
  return infos;
}

async function walkHistory(
  rpc: RpcReader,
  gasTankAddress: string,
  cutoffSeconds: number
): Promise<WalkResult> {
  const window: SignatureInfo[] = [];
  let anchor: SignatureInfo | null = null;
  let oldest: SignatureInfo | null = null;
  let before: string | undefined;
  for (let page = 0; page < MAX_SIGNATURE_PAGES; page += 1) {
    const raw = await rpc<unknown>("getSignaturesForAddress", [
      gasTankAddress,
      { limit: SIGNATURE_PAGE_LIMIT, commitment: "finalized", ...(before ? { before } : {}) }
    ]);
    const infos = readSignatureInfos(raw);
    if (!infos) return { ok: false, reason: "invalid_rpc_response" };
    for (const info of infos) {
      oldest = info;
      const timeClass = classifyBlockTime(info.blockTime, cutoffSeconds);
      if (timeClass === "before") {
        anchor = info;
        break;
      }
      if (timeClass === "window") window.push(info);
    }
    if (anchor) return { ok: true, window, anchor, exhausted: false, oldest };
    if (infos.length < SIGNATURE_PAGE_LIMIT) return { ok: true, window, anchor: null, exhausted: true, oldest };
    before = infos[infos.length - 1]!.signature;
  }
  return { ok: false, reason: "too_many_signatures" };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const current = next;
      next += 1;
      results[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function reconstructGasTankSpendableAtCutoff(input: {
  rpc: RpcReader;
  gasTankAddress: string;
  cutoff: Date;
  /** Earlier finalized observations, keyed by signature; reused instead of asking the provider again. */
  cached?: ReadonlyMap<string, ObservedGasTankTransaction>;
  /** Signatures whose cost is already accounted for elsewhere (existing budget reservations). */
  excludeSignatures?: ReadonlySet<string>;
  maxWindowTransactions?: number;
}): Promise<CutoffReconstruction> {
  const cutoffSeconds = Math.floor(input.cutoff.getTime() / 1000);
  const maxWindow = input.maxWindowTransactions ?? DEFAULT_MAX_WINDOW_TRANSACTIONS;
  const walk = await walkHistory(input.rpc, input.gasTankAddress, cutoffSeconds);
  if (!walk.ok) return { status: "incomplete", reason: walk.reason };
  if (walk.window.length > maxWindow) {
    return { status: "incomplete", reason: "too_many_transactions_near_cutoff" };
  }

  // Never published without proof of where the history starts: an unlisted older transaction
  // could sit on either side of the cutoff.
  if (!walk.anchor && walk.exhausted && walk.oldest === null) {
    const balance = await input.rpc<{ value?: unknown }>("getBalance", [
      input.gasTankAddress,
      { commitment: "finalized" }
    ]);
    if (!isRecord(balance) || balance.value !== 0) {
      return { status: "incomplete", reason: "history_unavailable" };
    }
    return {
      status: "complete",
      spendableLowerBoundLamports: 0n,
      fetched: [],
      evidence: {
        method: "finalized_chain_history_v2",
        cutoffSeconds,
        ambiguitySeconds: CUTOFF_AMBIGUITY_SECONDS,
        settlementSeconds: ARCHIVE_SETTLEMENT_SECONDS,
        anchor: { kind: "empty_history" },
        windowTransactionCount: 0,
        windowSignatures: [],
        lowerBoundLamports: "0",
        postCutoffDebitUpperBoundLamports: "0"
      }
    };
  }

  const toFetch: SignatureInfo[] = [...walk.window].reverse(); // oldest first
  if (walk.anchor) toFetch.unshift(walk.anchor);
  const fetched: ObservedGasTankTransaction[] = [];
  const observed = await mapWithConcurrency(toFetch, FETCH_CONCURRENCY, async (info) => {
    const cachedHit = input.cached?.get(info.signature);
    if (cachedHit) return cachedHit;
    const result = await input.rpc<unknown>("getTransaction", [
      info.signature,
      { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }
    ]);
    const parsed = parseGasTankObservation(result, info.signature, input.gasTankAddress, {
      slot: info.slot,
      blockTime: info.blockTime
    });
    if (parsed) fetched.push(parsed);
    return parsed;
  });
  if (observed.some((item) => item === null)) {
    return { status: "incomplete", reason: "transaction_unavailable" };
  }
  const sequence = observed as ObservedGasTankTransaction[]; // anchor (if any) then window, older first

  // The history before the first examined transaction: the anchor itself, or an account that
  // was empty until its first transaction (proof that nothing older exists).
  const anchorObservation = walk.anchor ? sequence[0]! : null;
  const windowObservations = walk.anchor ? sequence.slice(1) : sequence;
  if (!anchorObservation) {
    const first = windowObservations[0];
    if (!first || first.pre !== 0n) return { status: "incomplete", reason: "history_unavailable" };
    if (walk.oldest && first.signature !== walk.oldest.signature) {
      // Only the oldest listed transaction can be the account's first one.
      return { status: "incomplete", reason: "history_unavailable" };
    }
  }

  const ordered: Array<{ post: bigint; debit: bigint; pre: bigint | null }> = [
    anchorObservation
      ? { post: anchorObservation.post, debit: 0n, pre: null }
      : { post: 0n, debit: 0n, pre: null }
  ];
  let previousPost = ordered[0]!.post;
  for (const item of windowObservations) {
    if (item.pre !== previousPost) {
      return { status: "incomplete", reason: "balance_chain_discontinuity" };
    }
    ordered.push({
      pre: item.pre,
      post: item.post,
      debit: input.excludeSignatures?.has(item.signature) ? 0n : gasTankDebit(item)
    });
    previousPost = item.post;
  }

  // candidate(k) = balance left by the k-th examined transaction minus every own debit after it.
  // The true cutoff state is one of them, so the minimum can only understate it.
  let suffix = 0n;
  let minimum: bigint | null = null;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const candidate = ordered[index]!.post - suffix;
    if (minimum === null || candidate < minimum) minimum = candidate;
    suffix += ordered[index]!.debit;
  }
  const lowerBound = minimum !== null && minimum > 0n ? minimum : 0n;
  const totalDebits = ordered.reduce((sum, item) => sum + item.debit, 0n);
  return {
    status: "complete",
    spendableLowerBoundLamports: lowerBound,
    fetched,
    evidence: {
      method: "finalized_chain_history_v2",
      cutoffSeconds,
      ambiguitySeconds: CUTOFF_AMBIGUITY_SECONDS,
      settlementSeconds: ARCHIVE_SETTLEMENT_SECONDS,
      anchor: anchorObservation
        ? {
            kind: "transaction",
            signature: anchorObservation.signature,
            slot: anchorObservation.slot,
            blockTime: anchorObservation.blockTime,
            postLamports: anchorObservation.post.toString()
          }
        : { kind: "empty_history" },
      windowTransactionCount: windowObservations.length,
      windowSignatures: windowObservations.slice(0, 50).map((item) => item.signature),
      lowerBoundLamports: lowerBound.toString(),
      postCutoffDebitUpperBoundLamports: totalDebits.toString()
    }
  };
}

import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLAIM_RUNNER_LIMITS,
  describeClaimProgress,
  runClaims,
  type ClaimHttpResult,
  type ClaimProgress,
  type ClaimTarget
} from "./claim-runner";

const TARGET_A: ClaimTarget = { id: "allocation-a", runId: "run-a" };
const TARGET_B: ClaimTarget = { id: "allocation-b", runId: "run-b" };

const ok = (body: Record<string, unknown>): ClaimHttpResult => ({ httpStatus: 200, body });
const claimed = (amountBaseUnits = "10000000"): ClaimHttpResult => ok({ status: "claimed", amountBaseUnits });
const pending = (stage = "transfer_unconfirmed"): ClaimHttpResult => ok({ status: "pending", stage });
const cutOff = (httpStatus = 504): ClaimHttpResult => ({ httpStatus, body: null });

/** Plays the given answers in order; an Error entry stands for a request the browser could not send. */
function harness(answers: Array<ClaimHttpResult | Error>, options: { stopAfterRequests?: number } = {}) {
  let clock = 1_000_000;
  const requests: ClaimTarget[] = [];
  const pauses: number[] = [];
  const progress: ClaimProgress[] = [];
  const ports = {
    postClaim: async (target: ClaimTarget): Promise<ClaimHttpResult> => {
      requests.push(target);
      const answer = answers.shift();
      if (!answer) throw new Error("the test ran out of answers");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    sleep: async (ms: number) => { pauses.push(ms); clock += ms; },
    now: () => clock,
    shouldStop: () => options.stopAfterRequests !== undefined && requests.length >= options.stopAfterRequests,
    onProgress: (update: ClaimProgress) => { progress.push(update); }
  };
  return { ports, requests, pauses, progress, advance: (ms: number) => { clock += ms; } };
}

describe("runClaims", () => {
  it("returns as soon as the server says the claim is settled", async () => {
    const run = harness([claimed()]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result).toEqual({
      endings: [{ kind: "settled", allocationId: "allocation-a", amountBaseUnits: "10000000", cleanupPending: false }],
      stopped: false
    });
    expect(run.requests).toHaveLength(1);
    expect(run.pauses).toEqual([]);
  });

  it("keeps going on its own through every pending answer until the claim settles", async () => {
    const run = harness([pending("proof_setup_unconfirmed"), pending("transfer_unconfirmed"), pending("lock_release_pending"), claimed()]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings.map((ending) => ending.kind)).toEqual(["settled"]);
    expect(run.requests).toHaveLength(4);
    // A pause between requests, never a tight loop.
    expect(run.pauses).toHaveLength(3);
    expect(run.pauses.every((ms) => ms >= 2_000)).toBe(true);
    // The contributor is shown one steady counter and a plain note about what is being waited for.
    expect(run.progress.filter((update) => update.phase === "requesting").map((update) => update.round)).toEqual([1, 2, 3, 4]);
    expect(run.progress.find((update) => update.phase === "waiting")!.note).toBe(
      "Waiting for the Solana network to confirm the transfer proofs. Nothing has been transferred yet."
    );
  });

  it("treats a request the host cut off (502/504 with no body) as a reason to continue, not to fail", async () => {
    const run = harness([cutOff(504), cutOff(502), pending(), claimed()]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled" });
    expect(run.requests).toHaveLength(4);
  });

  it("treats a browser that could not reach the server the same way", async () => {
    const run = harness([new TypeError("network"), claimed()]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled" });
  });

  it("stops after too many unanswered requests in a row, and resets the count after a real answer", async () => {
    const limit = DEFAULT_CLAIM_RUNNER_LIMITS.maxConsecutiveInterruptions;
    const stuck = harness(Array.from({ length: limit }, () => cutOff(504)));
    await expect(runClaims([TARGET_A], stuck.ports)).resolves.toEqual({
      endings: [{ kind: "unfinished", allocationId: "allocation-a", reason: "interrupted" }],
      stopped: false
    });
    expect(stuck.requests).toHaveLength(limit);

    const recovering = harness([
      ...Array.from({ length: limit - 1 }, () => cutOff(504)),
      pending(),
      ...Array.from({ length: limit - 1 }, () => cutOff(504)),
      claimed()
    ]);
    const result = await runClaims([TARGET_A], recovering.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled" });
  });

  it("starts again after a rollback, but gives up when the same rollback keeps repeating", async () => {
    const rolledBackOnce = harness([ok({ status: "retry_ready" }), claimed()]);
    const result = await runClaims([TARGET_A], rolledBackOnce.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled" });

    const repeating = harness(Array.from({ length: DEFAULT_CLAIM_RUNNER_LIMITS.maxConsecutiveRollbacks }, () => ok({ status: "retry_ready" })));
    await expect(runClaims([TARGET_A], repeating.ports)).resolves.toEqual({
      endings: [{ kind: "unfinished", allocationId: "allocation-a", reason: "rolled_back_repeatedly" }],
      stopped: false
    });
  });

  it("waits longer for a busy workspace and reports it as busy when it never frees up", async () => {
    const run = harness(Array.from({ length: 200 }, () => ok({ status: "workspace_busy" })));
    const result = await runClaims([TARGET_A], run.ports, { ...DEFAULT_CLAIM_RUNNER_LIMITS, maxRoundsPerAllocation: 500 });
    expect(result.endings).toEqual([{ kind: "unfinished", allocationId: "allocation-a", reason: "busy" }]);
    expect(run.pauses.every((ms) => ms >= 5_000)).toBe(true);
  });

  it("stops at the time limit for one allocation with a reason the contributor can act on", async () => {
    const run = harness(Array.from({ length: 200 }, () => pending()));
    const result = await runClaims([TARGET_A], run.ports, {
      ...DEFAULT_CLAIM_RUNNER_LIMITS,
      maxMsPerAllocation: 30_000,
      maxRoundsPerAllocation: 500
    });
    expect(result.endings).toEqual([{ kind: "unfinished", allocationId: "allocation-a", reason: "time_limit" }]);
  });

  it("stops at the attempt limit", async () => {
    const run = harness(Array.from({ length: 50 }, () => pending()));
    const result = await runClaims([TARGET_A], run.ports, {
      ...DEFAULT_CLAIM_RUNNER_LIMITS,
      maxMsPerAllocation: 10 * 60_000,
      maxRoundsPerAllocation: 3
    });
    expect(result.endings).toEqual([{ kind: "unfinished", allocationId: "allocation-a", reason: "attempt_limit" }]);
    expect(run.requests).toHaveLength(3);
  });

  it("does not start the next allocation after an unfinished or conflicting one", async () => {
    const unfinished = harness(Array.from({ length: 3 }, () => ok({ status: "retry_ready" })));
    const first = await runClaims([TARGET_A, TARGET_B], unfinished.ports);
    expect(first.endings).toHaveLength(1);
    expect(unfinished.requests.every((request) => request.id === "allocation-a")).toBe(true);

    const conflict = harness([ok({ status: "state_conflict" })]);
    const second = await runClaims([TARGET_A, TARGET_B], conflict.ports);
    expect(second.endings).toEqual([{ kind: "state_conflict", allocationId: "allocation-a" }]);
    expect(conflict.requests).toHaveLength(1);
  });

  it("reports a refused claim in plain words and still claims the next allocation", async () => {
    const run = harness([
      { httpStatus: 409, body: { error: "sponsorship_unavailable" } },
      claimed("2000000")
    ]);
    const result = await runClaims([TARGET_A, TARGET_B], run.ports);
    expect(result.endings).toHaveLength(2);
    expect(result.endings[0]).toMatchObject({ kind: "failed", allocationId: "allocation-a" });
    expect((result.endings[0] as { message: string }).message).not.toMatch(/sponsorship_unavailable/);
    expect(result.endings[1]).toMatchObject({ kind: "settled", allocationId: "allocation-b" });
  });

  it("continues on the escrow-setup code that the server documents as retryable", async () => {
    const run = harness([{ httpStatus: 409, body: { error: "payroll_claim_escrow_setup_pending" } }, claimed()]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled" });
  });

  it("does not guess when the server answers with something unrecognized", async () => {
    const run = harness([ok({ status: "something_new" })]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings[0]).toMatchObject({ kind: "failed" });
    expect((result.endings[0] as { message: string }).message).toContain("something_new");
    expect(run.requests).toHaveLength(1);
  });

  it("stops without another request once the page asks it to", async () => {
    const run = harness([pending(), pending(), claimed()], { stopAfterRequests: 2 });
    const result = await runClaims([TARGET_A], run.ports);
    expect(result).toEqual({ endings: [], stopped: true });
    expect(run.requests).toHaveLength(2);
  });

  it("claims several allocations one after another", async () => {
    const run = harness([claimed("1000000"), pending(), claimed("2000000")]);
    const result = await runClaims([TARGET_A, TARGET_B], run.ports);
    expect(result.endings.map((ending) => ending.kind)).toEqual(["settled", "settled"]);
    expect(run.requests.map((request) => request.id)).toEqual(["allocation-a", "allocation-b", "allocation-b"]);
    expect(run.progress.find((update) => update.allocationIndex === 1)).toMatchObject({ allocationCount: 2 });
  });

  it("remembers a settled claim whose temporary proof accounts are still being removed", async () => {
    const run = harness([ok({ status: "claimed", amountBaseUnits: "10000000", warning: "proof_context_cleanup_pending" })]);
    const result = await runClaims([TARGET_A], run.ports);
    expect(result.endings[0]).toMatchObject({ kind: "settled", cleanupPending: true });
  });
});

describe("describeClaimProgress", () => {
  it("never tells the contributor to press the button again, because the page continues by itself", () => {
    for (const [status, stage] of [
      ["pending", "proof_setup_unconfirmed"],
      ["pending", "transfer_unconfirmed"],
      ["pending", "transfer_outcome_unknown"],
      ["pending", "balances_unverified"],
      ["pending", "proof_cleanup_pending"],
      ["pending", "lock_release_pending"],
      ["pending", "rollback_cleanup_pending"],
      ["pending", "rollback_release_pending"],
      ["pending", "claim_settlement_in_progress"],
      ["pending", "funding_in_progress"],
      ["pending", "an_unlisted_stage"],
      ["retry_ready", undefined],
      ["workspace_busy", undefined]
    ] as const) {
      const text = describeClaimProgress(status, stage);
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/select claim|claim again/i);
    }
    expect(describeClaimProgress(null, undefined)).toBeNull();
  });
});

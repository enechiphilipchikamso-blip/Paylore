/**
 * Carries a contributor's claim to its end from the browser.
 *
 * A confidential claim is several dependent Solana transactions, and each one has to
 * be confirmed and finalized before the next can start. The server does that work in
 * short, resumable requests: when a request runs out of time it records exactly where
 * it stopped and answers `pending`, and the next request continues from there. A
 * request that the host cut off answers with a bare 502/504 and no body, and the next
 * request continues from the recorded state in the same way.
 *
 * Asking the contributor to press the button again after every one of those answers is
 * what made a healthy claim look broken. This runner makes the next request itself,
 * with a pause, until the claim settles or there is something only the contributor or
 * an administrator can act on. Every request is safe to repeat: the server never sends
 * a second transfer for an allocation that already has one.
 *
 * Nothing here touches the page or the network directly; both are passed in.
 */
import { describeContributorSponsoredError, GAS_TANK_RETRYABLE_PENDING_CODES } from "./gas-tank-error-messages";

export type ClaimTarget = { id: string; runId: string };

/** What one claim request returned. A browser that could not reach the server rejects instead. */
export type ClaimHttpResult = { httpStatus: number; body: unknown };

export type ClaimProgress = {
  /** 0-based position of the allocation being claimed. */
  allocationIndex: number;
  allocationCount: number;
  /** 1-based number of the request for this allocation. */
  round: number;
  phase: "requesting" | "waiting";
  /** What the server last said, in the present tense. Null until it has said anything. */
  note: string | null;
};

export type ClaimUnfinishedReason =
  | "time_limit"
  | "attempt_limit"
  | "rolled_back_repeatedly"
  | "interrupted"
  | "busy";

export type ClaimEnding =
  | { kind: "settled"; allocationId: string; amountBaseUnits: string | null; cleanupPending: boolean }
  | { kind: "unfinished"; allocationId: string; reason: ClaimUnfinishedReason }
  | { kind: "state_conflict"; allocationId: string }
  | { kind: "failed"; allocationId: string; message: string };

export type ClaimRunResult = {
  endings: ClaimEnding[];
  /** The contributor left the page or pressed Stop before every allocation had an ending. */
  stopped: boolean;
};

export type ClaimRunnerPorts = {
  /** One claim request for one allocation. */
  postClaim: (target: ClaimTarget) => Promise<ClaimHttpResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** True once the page was left or the contributor pressed Stop. */
  shouldStop: () => boolean;
  onProgress?: (progress: ClaimProgress) => void;
};

export type ClaimRunnerLimits = {
  /** How long one allocation may keep being continued before the contributor is asked to continue. */
  maxMsPerAllocation: number;
  maxRoundsPerAllocation: number;
  /** Requests in a row that got no answer at all (network error, 502, 504). */
  maxConsecutiveInterruptions: number;
  /** Times in a row the server rolled the attempt back and offered a fresh start. */
  maxConsecutiveRollbacks: number;
};

export const DEFAULT_CLAIM_RUNNER_LIMITS: ClaimRunnerLimits = {
  maxMsPerAllocation: 8 * 60_000,
  maxRoundsPerAllocation: 40,
  maxConsecutiveInterruptions: 5,
  maxConsecutiveRollbacks: 3
};

const SHORT_PAUSE_MS = 2_500;
const BUSY_PAUSE_MS = 6_000;
const INTERRUPTED_PAUSE_MS = 5_000;

/** Gateway answers that say the host gave up on the request, not that the server refused it. */
function isHostCutOff(httpStatus: number): boolean {
  return httpStatus === 502 || httpStatus === 503 || httpStatus === 504;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The server's own error code, when it sent one. */
function readErrorCode(body: unknown): string | null {
  const record = readRecord(body);
  return record && typeof record.error === "string" ? record.error : null;
}

/** What the contributor sees while the claim keeps going. Every text says nothing is lost or paid twice. */
export function describeClaimProgress(status: string | null, stage: unknown): string | null {
  if (status === null) return null;
  if (status === "retry_ready") {
    return "The last attempt did not finish and was rolled back, so nothing was paid. Paylore is starting it again.";
  }
  if (status === "workspace_busy") {
    return "Another payroll operation in this workspace is running. Waiting for it to finish.";
  }
  switch (stage) {
    case "rollback_cleanup_pending":
    case "rollback_release_pending":
      return "Paylore is cleaning up an unfinished attempt. Nothing was transferred.";
    case "proof_setup_unconfirmed":
      return "Waiting for the Solana network to confirm the transfer proofs. Nothing has been transferred yet.";
    case "transfer_unconfirmed":
    case "transfer_outcome_unknown":
    case "balances_unverified":
      return "Waiting for the Solana network to finalize the transfer.";
    case "proof_cleanup_pending":
    case "lock_release_pending":
      return "Your pay has been transferred. Paylore is finishing the cleanup.";
    case "claim_settlement_in_progress":
    case "funding_in_progress":
      return "Another request for this payroll is still running. Waiting for it.";
    default:
      return "Waiting for the Solana network.";
  }
}

function pauseFor(status: string | null, stage: unknown): number {
  if (status === "workspace_busy") return BUSY_PAUSE_MS;
  if (stage === "claim_settlement_in_progress" || stage === "funding_in_progress") return BUSY_PAUSE_MS;
  return SHORT_PAUSE_MS;
}

async function runOne(
  target: ClaimTarget,
  allocationIndex: number,
  allocationCount: number,
  ports: ClaimRunnerPorts,
  limits: ClaimRunnerLimits
): Promise<ClaimEnding | "stopped"> {
  const startedAt = ports.now();
  let round = 0;
  let interruptions = 0;
  let rollbacks = 0;
  let note: string | null = null;
  let lastWasBusy = false;
  for (;;) {
    if (ports.shouldStop()) return "stopped";
    if (round >= limits.maxRoundsPerAllocation) {
      return { kind: "unfinished", allocationId: target.id, reason: "attempt_limit" };
    }
    if (ports.now() - startedAt > limits.maxMsPerAllocation) {
      return { kind: "unfinished", allocationId: target.id, reason: lastWasBusy ? "busy" : "time_limit" };
    }
    round += 1;
    ports.onProgress?.({ allocationIndex, allocationCount, round, phase: "requesting", note });

    let result: ClaimHttpResult;
    try {
      result = await ports.postClaim(target);
    } catch {
      // The browser could not reach the server. The claim may still be running there.
      interruptions += 1;
      if (interruptions >= limits.maxConsecutiveInterruptions) {
        return { kind: "unfinished", allocationId: target.id, reason: "interrupted" };
      }
      note = "The connection to Paylore was interrupted. Reconnecting.";
      ports.onProgress?.({ allocationIndex, allocationCount, round, phase: "waiting", note });
      await ports.sleep(INTERRUPTED_PAUSE_MS);
      continue;
    }

    const body = readRecord(result.body);
    const code = readErrorCode(result.body);
    const httpOk = result.httpStatus >= 200 && result.httpStatus < 300;

    if (!httpOk) {
      if (code !== null && GAS_TANK_RETRYABLE_PENDING_CODES.has(code)) {
        interruptions = 0;
        note = describeClaimProgress("pending", null);
        ports.onProgress?.({ allocationIndex, allocationCount, round, phase: "waiting", note });
        await ports.sleep(SHORT_PAUSE_MS);
        continue;
      }
      if (code === null && isHostCutOff(result.httpStatus)) {
        // The host stopped the request before it answered. What it finished is recorded.
        interruptions += 1;
        if (interruptions >= limits.maxConsecutiveInterruptions) {
          return { kind: "unfinished", allocationId: target.id, reason: "interrupted" };
        }
        note = "The server needed longer than the host allows for one request. Paylore is continuing from where it stopped.";
        ports.onProgress?.({ allocationIndex, allocationCount, round, phase: "waiting", note });
        await ports.sleep(INTERRUPTED_PAUSE_MS);
        continue;
      }
      return {
        kind: "failed",
        allocationId: target.id,
        message: describeContributorSponsoredError(code, result.httpStatus)
      };
    }

    interruptions = 0;
    const status = typeof body?.status === "string" ? body.status : null;
    const stage = body?.stage;
    lastWasBusy = status === "workspace_busy";

    if (status === "claimed" || status === "already_settled") {
      return {
        kind: "settled",
        allocationId: target.id,
        amountBaseUnits: typeof body?.amountBaseUnits === "string" ? body.amountBaseUnits : null,
        cleanupPending: body?.warning === "proof_context_cleanup_pending"
      };
    }
    if (status === "state_conflict") {
      return { kind: "state_conflict", allocationId: target.id };
    }
    if (status === "pending" || status === "workspace_busy" || status === "retry_ready") {
      if (status === "retry_ready") {
        rollbacks += 1;
        if (rollbacks >= limits.maxConsecutiveRollbacks) {
          return { kind: "unfinished", allocationId: target.id, reason: "rolled_back_repeatedly" };
        }
      } else {
        rollbacks = 0;
      }
      note = describeClaimProgress(status, stage);
      ports.onProgress?.({ allocationIndex, allocationCount, round, phase: "waiting", note });
      await ports.sleep(pauseFor(status, stage));
      continue;
    }
    return {
      kind: "failed",
      allocationId: target.id,
      message: `Paylore returned an answer this page does not recognize${status ? ` (${status})` : ""}. Nothing was changed by this page. Reload to see the recorded state before trying again.`
    };
  }
}

/**
 * Claims each allocation in turn. A failure of one allocation does not stop the next
 * one; anything that leaves a claim unfinished or in conflict stops the run, because
 * the next allocation would meet the same condition.
 */
export async function runClaims(
  targets: readonly ClaimTarget[],
  ports: ClaimRunnerPorts,
  limits: ClaimRunnerLimits = DEFAULT_CLAIM_RUNNER_LIMITS
): Promise<ClaimRunResult> {
  const endings: ClaimEnding[] = [];
  for (const [index, target] of targets.entries()) {
    const ending = await runOne(target, index, targets.length, ports, limits);
    if (ending === "stopped") return { endings, stopped: true };
    endings.push(ending);
    if (ending.kind === "unfinished" || ending.kind === "state_conflict") {
      return { endings, stopped: false };
    }
  }
  return { endings, stopped: false };
}

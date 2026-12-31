/**
 * A server request for a confidential step ends after a short, fixed time (see
 * request-finality-budget): when the network has not finalized the step by then, the
 * server answers "pending" and keeps the step's signature, and asking again continues
 * the same step. These helpers let a page do that asking itself, so an administrator
 * is not left pressing "Check ..." until the network catches up.
 *
 * Asking again is exactly what the page's own "Check ..." button does: the server
 * resumes the stored step and never starts a second one, so repeating the request is
 * safe. Only an answer that means "still finalizing" is repeated; every final answer,
 * success or refusal, stops the loop and is handled by the page as before.
 */

/** How long to wait between two checks, in milliseconds. */
export const AUTOMATIC_RESUME_DELAY_MS = 4_000;
/** The most requests one click may make, the first one included. */
export const AUTOMATIC_RESUME_MAX_CHECKS = 20;
/** The longest one click keeps checking before the page hands control back to the button. */
export const AUTOMATIC_RESUME_MAX_DURATION_MS = 5 * 60_000;

/**
 * Whether a server answer means the step is still finalizing and the same request
 * should be sent again: the explicit pending answer, a bare 202, or a platform
 * time-out (502/503/504) that carried no readable answer. A step that the server
 * stopped on its own, such as a busy workspace or a typed refusal, is a final answer.
 */
export function isStillFinalizing(httpStatus: number, body: { status?: string } | null): boolean {
  if (httpStatus === 202 || body?.status === "pending") return true;
  return body === null && (httpStatus === 502 || httpStatus === 503 || httpStatus === 504);
}

export type ResumeCheck<T> = {
  /** True when the step is still finalizing and the same request should be sent again. */
  again: boolean;
  /** Everything the page needs from this answer, including what a later check must send. */
  value: T;
};

export type ResumeResult<T> = {
  /** The last answer. When `stoppedBecause` is not "answered" it is still a "still finalizing" answer. */
  value: T;
  stoppedBecause: "answered" | "limit" | "cancelled";
  /** How many requests were made. */
  checks: number;
};

export type ResumeOptions<T> = {
  /**
   * Sends one request. `previous` is the answer to the request before it (absent for
   * the first), so a check can continue from what the server reported, such as the
   * signature of the step it is waiting for. It must report a failure to reach the
   * server as an answer (usually `again: true`), not throw: a throw ends the loop.
   */
  check: (previous: T | undefined, checkNumber: number) => Promise<ResumeCheck<T>>;
  /** Runs before each wait, so the page can say that it is still working. */
  onWaiting?: (previous: T, checkNumber: number, maxChecks: number) => void;
  /** True once nobody needs the answer any more, such as when the page was left. */
  isCancelled?: () => boolean;
  delayMs?: number;
  maxChecks?: number;
  maxDurationMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Sends the request, then sends it again while its answer says the step is still finalizing. */
export async function resumeWhileFinalizing<T>(options: ResumeOptions<T>): Promise<ResumeResult<T>> {
  const delayMs = options.delayMs ?? AUTOMATIC_RESUME_DELAY_MS;
  const maxChecks = options.maxChecks ?? AUTOMATIC_RESUME_MAX_CHECKS;
  const maxDurationMs = options.maxDurationMs ?? AUTOMATIC_RESUME_MAX_DURATION_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();

  let previous: T | undefined;
  for (let checks = 1; ; checks += 1) {
    const answer = await options.check(previous, checks);
    if (!answer.again) return { value: answer.value, stoppedBecause: "answered", checks };
    if (options.isCancelled?.()) return { value: answer.value, stoppedBecause: "cancelled", checks };
    if (checks >= maxChecks || now() - startedAt + delayMs > maxDurationMs) {
      return { value: answer.value, stoppedBecause: "limit", checks };
    }
    options.onWaiting?.(answer.value, checks, maxChecks);
    await sleep(delayMs);
    if (options.isCancelled?.()) return { value: answer.value, stoppedBecause: "cancelled", checks };
    previous = answer.value;
  }
}

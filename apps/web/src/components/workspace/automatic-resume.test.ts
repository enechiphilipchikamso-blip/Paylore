import { describe, expect, it, vi } from "vitest";
import {
  AUTOMATIC_RESUME_DELAY_MS,
  AUTOMATIC_RESUME_MAX_CHECKS,
  AUTOMATIC_RESUME_MAX_DURATION_MS,
  isStillFinalizing,
  resumeWhileFinalizing
} from "./automatic-resume";

describe("isStillFinalizing", () => {
  it.each([
    { httpStatus: 202, body: null, expected: true },
    { httpStatus: 202, body: { status: "retry_ready" }, expected: true },
    { httpStatus: 200, body: { status: "pending" }, expected: true },
    { httpStatus: 502, body: null, expected: true },
    { httpStatus: 503, body: null, expected: true },
    { httpStatus: 504, body: null, expected: true }
  ])("repeats the request for $httpStatus with $body", ({ httpStatus, body, expected }) => {
    expect(isStillFinalizing(httpStatus, body)).toBe(expected);
  });

  it.each([
    { httpStatus: 200, body: { status: "funded" } },
    { httpStatus: 200, body: { status: "recovered" } },
    { httpStatus: 200, body: { status: "retry_ready" } },
    // The workspace is busy with someone else's operation: a final answer, not progress.
    { httpStatus: 409, body: { status: "workspace_busy" } },
    // A typed refusal arrived, so the platform did not cut the request off.
    { httpStatus: 502, body: { status: "error" } },
    { httpStatus: 409, body: {} },
    // An unreadable server error says nothing about whether it will finish; the page asks the person.
    { httpStatus: 500, body: null },
    { httpStatus: 401, body: null },
    { httpStatus: 200, body: null }
  ])("treats $httpStatus with $body as a final answer", ({ httpStatus, body }) => {
    expect(isStillFinalizing(httpStatus, body)).toBe(false);
  });
});

describe("resumeWhileFinalizing", () => {
  it("makes one request and no wait when the first answer is final", async () => {
    const sleep = vi.fn(async () => undefined);
    const check = vi.fn(async () => ({ again: false, value: "done" }));

    const result = await resumeWhileFinalizing({ check, sleep });

    expect(result).toEqual({ value: "done", stoppedBecause: "answered", checks: 1 });
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(undefined, 1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("asks again after each still-finalizing answer, handing over what the last one reported", async () => {
    const sleep = vi.fn(async () => undefined);
    const waiting: Array<[string, number, number]> = [];
    const answers = [
      { again: true, value: "signature-1" },
      { again: true, value: "signature-2" },
      { again: false, value: "verified" }
    ];
    const received: Array<[string | undefined, number]> = [];
    const check = vi.fn(async (previous: string | undefined, checkNumber: number) => {
      received.push([previous, checkNumber]);
      return answers[checkNumber - 1]!;
    });

    const result = await resumeWhileFinalizing({
      check,
      sleep,
      onWaiting: (value, checkNumber, maxChecks) => waiting.push([value, checkNumber, maxChecks])
    });

    expect(result).toEqual({ value: "verified", stoppedBecause: "answered", checks: 3 });
    expect(received).toEqual([[undefined, 1], ["signature-1", 2], ["signature-2", 3]]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, AUTOMATIC_RESUME_DELAY_MS);
    expect(waiting).toEqual([
      ["signature-1", 1, AUTOMATIC_RESUME_MAX_CHECKS],
      ["signature-2", 2, AUTOMATIC_RESUME_MAX_CHECKS]
    ]);
  });

  it("gives control back after the most checks and returns the last still-finalizing answer", async () => {
    const sleep = vi.fn(async () => undefined);
    const check = vi.fn(async (_previous: number | undefined, checkNumber: number) => ({
      again: true, value: checkNumber
    }));

    const result = await resumeWhileFinalizing({ check, sleep, maxChecks: 4 });

    expect(result).toEqual({ value: 4, stoppedBecause: "limit", checks: 4 });
    expect(check).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("gives control back once another wait would pass the longest duration", async () => {
    let clock = 1_000_000;
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    const check = vi.fn(async () => ({ again: true, value: "pending" }));

    const result = await resumeWhileFinalizing({
      check,
      sleep,
      now: () => clock,
      delayMs: 4_000,
      maxDurationMs: 10_000
    });

    // Checks at 0 s and 4 s still leave room for the next wait; at 8 s the next one would end at 12 s.
    expect(result).toEqual({ value: "pending", stoppedBecause: "limit", checks: 3 });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("stops without waiting when the page was left after an answer", async () => {
    const sleep = vi.fn(async () => undefined);
    const check = vi.fn(async () => ({ again: true, value: "pending" }));

    const result = await resumeWhileFinalizing({ check, sleep, isCancelled: () => true });

    expect(result).toEqual({ value: "pending", stoppedBecause: "cancelled", checks: 1 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops without another request when the page was left during a wait", async () => {
    let left = false;
    const sleep = vi.fn(async () => { left = true; });
    const check = vi.fn(async () => ({ again: true, value: "pending" }));

    const result = await resumeWhileFinalizing({ check, sleep, isCancelled: () => left });

    expect(result).toEqual({ value: "pending", stoppedBecause: "cancelled", checks: 1 });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not hide a failure the check throws", async () => {
    const check = vi.fn(async () => { throw new Error("boom"); });

    await expect(resumeWhileFinalizing({ check, sleep: async () => undefined })).rejects.toThrow("boom");
  });

  it("keeps the defaults inside what a person can reasonably wait for", () => {
    expect(AUTOMATIC_RESUME_DELAY_MS).toBeGreaterThanOrEqual(2_000);
    expect(AUTOMATIC_RESUME_MAX_CHECKS * AUTOMATIC_RESUME_DELAY_MS).toBeLessThanOrEqual(
      AUTOMATIC_RESUME_MAX_DURATION_MS
    );
  });
});

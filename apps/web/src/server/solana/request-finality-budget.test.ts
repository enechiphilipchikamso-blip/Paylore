import { describe, expect, it } from "vitest";
import {
  REQUEST_FINALITY_BUDGET_MS,
  remainingFinalityMs,
  withRequestFinalityBudget
} from "./request-finality-budget";

describe("request finality budget", () => {
  it("gives a wait outside any request the full budget", () => {
    expect(remainingFinalityMs()).toBe(REQUEST_FINALITY_BUDGET_MS);
  });

  it("shares one budget across every wait in a request", async () => {
    let clock = 1_000;
    const now = () => clock;
    await withRequestFinalityBudget(async () => {
      expect(remainingFinalityMs(now)).toBe(35_000);
      clock += 20_000;
      await Promise.resolve();
      expect(remainingFinalityMs(now)).toBe(15_000);
      clock += 20_000;
      expect(remainingFinalityMs(now)).toBe(0);
    }, 35_000, now);
  });

  it("lets a nested call share the outer budget instead of starting a new one", async () => {
    let clock = 0;
    const now = () => clock;
    await withRequestFinalityBudget(async () => {
      clock += 30_000;
      await withRequestFinalityBudget(async () => {
        expect(remainingFinalityMs(now)).toBe(5_000);
      }, 35_000, now);
    }, 35_000, now);
  });

  it("keeps concurrent requests independent", async () => {
    let clock = 0;
    const now = () => clock;
    const seen: number[] = [];
    await Promise.all([
      withRequestFinalityBudget(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(remainingFinalityMs(now));
      }, 10_000, now),
      withRequestFinalityBudget(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        seen.push(remainingFinalityMs(now));
      }, 20_000, now)
    ]);
    expect(seen.sort((a, b) => a - b)).toEqual([10_000, 20_000]);
  });

  it("returns the budget to the full value once the request has finished", async () => {
    await withRequestFinalityBudget(async () => undefined, 1_000, () => 0);
    expect(remainingFinalityMs()).toBe(REQUEST_FINALITY_BUDGET_MS);
  });
});

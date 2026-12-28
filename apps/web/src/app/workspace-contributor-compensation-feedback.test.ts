import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

async function pageSource(): Promise<string> {
  return readFile(
    new URL("../components/workspace/ContributorCompensation.tsx", import.meta.url),
    "utf8"
  );
}

/** The text of one handler, from its declaration to the next one, so a rule can be asserted per action. */
function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, `${start} must exist`).toBeGreaterThan(-1);
  expect(to, `${end} must follow ${start}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe("contributor compensation action feedback", () => {
  it("routes asynchronous contributor operations through the shared busy button", async () => {
    const source = await pageSource();

    expect(source).toContain('import { BusyActionButton } from "./BusyActionButton"');
    expect(source).not.toMatch(/<button\b/);

    for (const action of [
      "setup",
      "claim",
      "refresh",
      "apply",
      "cashout",
      "unwrap",
      "leave",
      "verify_setup",
      "ledger"
    ]) {
      expect(source).toContain(`busyAction === "${action}"`);
    }
  });

  it("preserves explicit success, partial, and error outcomes for contributor actions", async () => {
    const source = await pageSource();

    expect(source).toContain("Setting up your account…");
    expect(source).toContain("Claiming payroll…");
    expect(source).toContain('state: "success"');
    expect(source).toContain('state: "partial"');
    expect(source).toContain('state: "error"');
    expect(source).toContain("Do not send it again");
  });

  it("gives every section its own status box instead of one shared floating message", async () => {
    const source = await pageSource();

    // One status per section, each named so a message is always next to the action that caused it.
    expect(source).toContain("message={claimMessage}");
    for (const [message, testId] of [
      ["balanceMessage", "balances-status"],
      ["applyMessage", "apply-status"],
      ["withdrawMessage", "withdraw-status"],
      ["unwrapMessage", "unwrap-status"],
      ["departureMessage", "departure-status"]
    ] as const) {
      expect(source).toContain(`message={${message}}`);
      expect(source).toContain(`testId="${testId}"`);
    }
    // The shared state that used to feed one pinned box is gone.
    expect(source).not.toContain("const [message, setMessage]");
    expect(source).not.toContain("<ClaimAndCashOutStatus message={message} />");
    expect(source).not.toContain("contributor-compensation__status");
    // The only `setMessage` left is a local pick between the withdraw box and the unwrap box.
    expect(
      source.match(/const setMessage = (?:pending\.)?kind === "confidential_withdrawal" \? setWithdrawMessage : setUnwrapMessage;/g)
    ).toHaveLength(2);
    expect(source.match(/const setMessage =/g)).toHaveLength(2);
  });

  it("keeps claiming apart from every wallet balance read and every cash-out step", async () => {
    const source = await pageSource();
    const claim = between(source, "async function runClaim()", "async function retrySetupVerification()");

    // A claim only claims: no balance read (an extra wallet signature prompt), no apply, withdraw or unwrap.
    for (const forbidden of [
      "refreshConfidentialBalance",
      "getConfidentialBalances",
      "applyConfidentialPendingBalance",
      "withdrawConfidentialBalance",
      "unwrapWrappedUsdcToCircleUsdc"
    ]) {
      expect(claim).not.toContain(forbidden);
    }
    // The claim is carried to the end by the tested runner, and stops when the page goes away.
    expect(claim).toContain("runClaims(claimTargets");
    expect(claim).toContain("shouldStop: () => stopClaimRef.current || !mountedRef.current");
    expect(claim).toContain("router.refresh()");
    // The first claim creates the account inside the claim, never a second click or a separate prompt.
    expect(claim).toContain("ensureClaimAndCashOutAccount");
  });

  it("never claims an allocation the server cannot settle", async () => {
    const source = await pageSource();

    expect(source).toContain(".filter(canClaimNow)");
    expect(source).toContain("isClaimableAllocation(allocation.status) && !canClaimNow(allocation)");
  });

  it("pays the Apply step from the Gas Tank first and refuses to apply when nothing is pending", async () => {
    const source = await pageSource();
    const apply = between(source, "async function applyPendingBalance()", "async function recordCashOutLedger(");

    expect(apply).toContain("runCashOutWithFeePayerChoice");
    expect(apply).toContain("resolveSponsoredCashOutPayer");
    expect(apply).toContain("applyConfidentialPendingBalance(wallet, mint, currentAccount.tokenAccountAddress, payer)");
    expect(apply).toContain("balance.pendingBalance <= 0n");
    // Choosing the contributor's own wallet is always a confirmation, never silent.
    expect(apply).toContain("window.confirm(text)");
  });

  it("keeps withdrawing and unwrapping Gas-Tank-first as they were", async () => {
    const source = await pageSource();
    const withdraw = between(source, "async function withdrawToPublic()", "async function unwrapToCircleUsdc()");
    const unwrap = between(source, "async function unwrapToCircleUsdc()", "async function leaveWorkspace()");

    for (const handler of [withdraw, unwrap]) {
      expect(handler).toContain("runCashOutWithFeePayerChoice");
      expect(handler).toContain("resolveSponsoredCashOutPayer");
    }
    expect(withdraw).toContain("withdrawConfidentialBalance(");
    expect(unwrap).toContain("unwrapWrappedUsdcToCircleUsdc(");
  });
});

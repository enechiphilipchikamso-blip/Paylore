import { createTransactionPlanExecutor, singleTransactionPlan } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE } from "./gas-tank-error-messages";
import {
  describeSponsoredFlowError,
  isSponsorshipUnavailable,
  newSponsoredOperationKey,
  requestSponsorshipPolicy,
  SponsoredRelayError,
  submitSponsoredTransaction
} from "./sponsored-relay-client";

const MINT = "wrapped-usdc-mint";
const URL = "/api/workspaces/workspace-a/contributors/me/cash-out/sponsorship";
const SIGNATURE = "sponsored-signature";

const NEUTRAL_CODES = [
  "sponsorship_unavailable",
  "workspace_read_only",
  "gas_tank_not_initialized",
  "gas_tank_insufficient_balance",
  "gas_tank_daily_sponsorship_limit",
  "archive_allocation_not_qualifying",
  "archive_evidence_unavailable",
  "archive_budget_exhausted",
  "archive_budget_unavailable",
  "archive_reservation_unavailable",
  "archive_operation_not_sponsorable",
  "gas_tank_top_up_unavailable_in_archive"
] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** A fetch that answers each call with the next queued response or failure. */
function fetchSequence(...answers: Array<Response | Error>) {
  const queue = [...answers];
  return vi.fn(async (..._args: Parameters<typeof fetch>) => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  });
}

async function rejection(promise: Promise<unknown>): Promise<SponsoredRelayError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SponsoredRelayError);
    return error as SponsoredRelayError;
  }
  throw new Error("expected the promise to reject");
}

describe("requestSponsorshipPolicy", () => {
  it("returns the Gas Tank as fee payer for the expected mint", async () => {
    const fetchImpl = fetchSequence(json(200, { feePayerAddress: "gas-tank", mintAddress: MINT }));
    await expect(requestSponsorshipPolicy(URL, MINT, fetchImpl)).resolves.toEqual({
      feePayerAddress: "gas-tank",
      mintAddress: MINT
    });
    expect(fetchImpl).toHaveBeenCalledWith(URL, { credentials: "same-origin", cache: "no-store" });
  });

  it.each(NEUTRAL_CODES)("reads %s as the exact neutral refusal", async (code) => {
    const error = await rejection(
      requestSponsorshipPolicy(URL, MINT, fetchSequence(json(409, { error: code })))
    );
    expect(error.kind).toBe("unavailable");
    expect(error.message).toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
    expect(error.httpStatus).toBe(409);
    expect(isSponsorshipUnavailable(error)).toBe(true);
  });

  it.each([
    ["a relay outage", json(503, { error: "sponsored_relay_unavailable" })],
    ["an unexpected server error", json(500, {})],
    ["a gateway error with no JSON", new Response("bad gateway", { status: 502 })]
  ])("treats %s during the readiness check as unavailable, since nothing was signed", async (_name, answer) => {
    const error = await rejection(requestSponsorshipPolicy(URL, MINT, fetchSequence(answer)));
    expect(error.kind).toBe("unavailable");
    expect(error.message).toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
  });

  it.each([
    "contributor_confidential_account_not_ready",
    "confidential_account_close_not_eligible"
  ])("keeps %s as its own not-eligible answer", async (code) => {
    const error = await rejection(
      requestSponsorshipPolicy(URL, MINT, fetchSequence(json(409, { error: code })))
    );
    expect(error.kind).toBe("not_eligible");
    expect(error.code).toBe(code);
    expect(error.message).not.toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
    expect(isSponsorshipUnavailable(error)).toBe(false);
  });

  it.each([
    [401, "authentication_required", "Your Paylore session has ended. Sign in again, then retry."],
    [404, "contributor_record_not_found", "No active contributor record was found for this wallet in this workspace."]
  ])("does not mistake HTTP %s (%s) for missing sponsorship", async (status, code, message) => {
    const error = await rejection(
      requestSponsorshipPolicy(URL, MINT, fetchSequence(json(status, { error: code })))
    );
    expect(error.kind).toBe("rejected");
    expect(error.message).toBe(message);
    expect(isSponsorshipUnavailable(error)).toBe(false);
  });

  it.each([
    ["another mint", { feePayerAddress: "gas-tank", mintAddress: "some-other-mint" }],
    ["no fee payer", { mintAddress: MINT }],
    ["a malformed fee payer", { feePayerAddress: 7, mintAddress: MINT }]
  ])("does not trust an answer with %s", async (_name, body) => {
    const error = await rejection(requestSponsorshipPolicy(URL, MINT, fetchSequence(json(200, body))));
    expect(error.kind).toBe("unavailable");
  });

  it("reports a network failure as unknown and keeps its cause", async () => {
    const cause = new TypeError("Failed to fetch");
    const error = await rejection(requestSponsorshipPolicy(URL, MINT, fetchSequence(cause)));
    expect(error.kind).toBe("unknown");
    expect(error.cause).toBe(cause);
    expect(isSponsorshipUnavailable(error)).toBe(false);
  });

  it("never lets the neutral message say why sponsorship is unavailable", async () => {
    const error = await rejection(
      requestSponsorshipPolicy(URL, MINT, fetchSequence(json(409, { error: "archive_budget_exhausted" })))
    );
    expect(error.message).not.toMatch(/subscription|renew|archive|gas tank|balance|fund|paid-through|expired|budget/i);
  });
});

describe("submitSponsoredTransaction", () => {
  const relayUrl = `${URL}`;

  function submit(
    fetchImpl: ReturnType<typeof fetchSequence>,
    waitForFinality = vi.fn(async (_signature: string): Promise<void> => undefined)
  ) {
    return {
      waitForFinality,
      result: submitSponsoredTransaction({
        relayUrl,
        transactionBase64: "AAAA",
        waitForFinality,
        fetchImpl
      })
    };
  }

  it("sends the transaction, waits for finality, then confirms the finalized state", async () => {
    const order: string[] = [];
    const fetchImpl = fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      json(200, { signature: SIGNATURE, status: "finalized" })
    );
    const calls = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (...args) => {
      order.push("post");
      return calls(...args);
    });
    const waitForFinality = vi.fn(async (signature: string) => {
      order.push(`finality:${signature}`);
    });

    await expect(submit(fetchImpl, waitForFinality).result).resolves.toBe(SIGNATURE);

    expect(order).toEqual(["post", `finality:${SIGNATURE}`, "post"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const call of fetchImpl.mock.calls) {
      expect(call[0]).toBe(relayUrl);
      expect(call[1]).toEqual({
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transactionBase64: "AAAA" })
      });
    }
  });

  it("sends the cash-out plan key with every request of the plan, and only when there is one", async () => {
    const withKey = fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      json(200, { signature: SIGNATURE, status: "finalized" })
    );
    await submitSponsoredTransaction({
      relayUrl,
      transactionBase64: "AAAA",
      operationKey: "plan-key-0123456789abcdef",
      waitForFinality: vi.fn(async () => undefined),
      fetchImpl: withKey
    });
    expect(withKey).toHaveBeenCalledTimes(2);
    for (const call of withKey.mock.calls) {
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
        transactionBase64: "AAAA",
        operationKey: "plan-key-0123456789abcdef"
      });
    }
  });

  it("accepts a replay that the relay first answers as still pending", async () => {
    const fetchImpl = fetchSequence(
      json(202, { signature: SIGNATURE, status: "pending", error: "sponsored_relay_pending" }),
      json(200, { signature: SIGNATURE, status: "finalized" })
    );
    const { result, waitForFinality } = submit(fetchImpl);
    await expect(result).resolves.toBe(SIGNATURE);
    expect(waitForFinality).toHaveBeenCalledWith(SIGNATURE);
  });

  it.each(NEUTRAL_CODES)("reads a first-send refusal of %s as unavailable and waits for nothing", async (code) => {
    const fetchImpl = fetchSequence(json(409, { error: code }));
    const { result, waitForFinality } = submit(fetchImpl);
    const error = await rejection(result);
    expect(error.kind).toBe("unavailable");
    expect(error.message).toBe(CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE);
    expect(waitForFinality).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(NEUTRAL_CODES)(
    "never reports a refusal of %s after the relay accepted the transaction as unavailable",
    async (code) => {
      const fetchImpl = fetchSequence(
        json(200, { signature: SIGNATURE, status: "submitted" }),
        json(409, { error: code })
      );
      const error = await rejection(submit(fetchImpl).result);
      expect(error.kind).toBe("unknown");
      expect(isSponsorshipUnavailable(error)).toBe(false);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(/was sent/);
    }
  );

  it.each([
    ["another request is already in progress", json(409, { error: "sponsored_relay_conflict" })],
    ["the relay is still preparing it", json(409, { error: "sponsored_relay_pending" })],
    ["the relay answered 202 with no signature", json(202, { error: "sponsored_relay_pending" })]
  ])("reports pending when %s", async (_name, answer) => {
    const error = await rejection(submit(fetchSequence(answer)).result);
    expect(error.kind).toBe("pending");
    expect(isSponsorshipUnavailable(error)).toBe(false);
  });

  it("reports pending when the confirmation is not final yet", async () => {
    const fetchImpl = fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      json(202, { signature: SIGNATURE, status: "pending", error: "sponsored_relay_pending" })
    );
    const error = await rejection(submit(fetchImpl).result);
    expect(error.kind).toBe("pending");
    expect(error.code).toBe("sponsored_relay_pending");
  });

  it("never treats a merely submitted answer as success", async () => {
    const fetchImpl = fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      json(200, { signature: SIGNATURE, status: "submitted" })
    );
    const error = await rejection(submit(fetchImpl).result);
    expect(error.kind).toBe("unknown");
  });

  it.each([
    "sponsored_relay_blockhash_expired",
    "sponsored_relay_transaction_failed"
  ])("reports %s as failed, whichever request it answers", async (code) => {
    const first = await rejection(submit(fetchSequence(json(409, { error: code }))).result);
    expect(first.kind).toBe("failed");
    const second = await rejection(submit(fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      json(409, { error: code })
    )).result);
    expect(second.kind).toBe("failed");
    expect(second.code).toBe(code);
  });

  it.each([
    ["the relay could not confirm", json(503, { error: "sponsored_relay_unavailable" })],
    ["the answer cannot be read", json(500, {})],
    ["a gateway answers without JSON", new Response("bad gateway", { status: 502 })]
  ])("reports unknown when %s, because the transaction may have been sent", async (_name, answer) => {
    const error = await rejection(submit(fetchSequence(answer)).result);
    expect(error.kind).toBe("unknown");
    expect(isSponsorshipUnavailable(error)).toBe(false);
  });

  it("reports unknown when the network fails before or after the relay accepted it", async () => {
    const lost = new TypeError("Failed to fetch");
    const beforeAcceptance = await rejection(submit(fetchSequence(lost)).result);
    expect(beforeAcceptance.kind).toBe("unknown");
    expect(beforeAcceptance.cause).toBe(lost);

    const afterAcceptance = await rejection(submit(fetchSequence(
      json(200, { signature: SIGNATURE, status: "submitted" }),
      lost
    )).result);
    expect(afterAcceptance.kind).toBe("unknown");
    expect(afterAcceptance.cause).toBe(lost);
  });

  it.each([
    ["confidential_account_close_not_eligible", "not_eligible"],
    ["request_not_allowed", "rejected"],
    ["invalid_sponsorship_request", "rejected"],
    ["sponsored_simulation_failed", "rejected"]
  ])("keeps %s as %s", async (code, kind) => {
    const error = await rejection(submit(fetchSequence(json(409, { error: code }))).result);
    expect(error.kind).toBe(kind);
    expect(error.code).toBe(code);
  });

  it("lets a finality failure through unchanged without asking the relay again", async () => {
    const failure = new Error("Transaction was not finalized in time.");
    const fetchImpl = fetchSequence(json(200, { signature: SIGNATURE, status: "submitted" }));
    const waitForFinality = vi.fn(async (_signature: string): Promise<void> => { throw failure; });
    await expect(submit(fetchImpl, waitForFinality).result).rejects.toBe(failure);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("newSponsoredOperationKey", () => {
  it("is 48 hex characters from the secure random source, and different every time", () => {
    const keys = new Set<string>();
    for (let index = 0; index < 50; index += 1) {
      const key = newSponsoredOperationKey();
      expect(key).toMatch(/^[0-9a-f]{48}$/);
      keys.add(key);
    }
    expect(keys.size).toBe(50);
  });

  it("fits the relay's accepted key format", () => {
    expect(newSponsoredOperationKey()).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
  });

  it("asks the injected source for 24 random bytes", () => {
    const getRandomValues = vi.fn(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).fill(0xab);
      return array;
    });
    expect(newSponsoredOperationKey({ getRandomValues } as Pick<Crypto, "getRandomValues">)).toBe("ab".repeat(24));
    expect(getRandomValues).toHaveBeenCalledTimes(1);
  });
});

describe("describeSponsoredFlowError", () => {
  it("shows the exact neutral sentence, with no prefix, whenever sponsorship was unavailable", () => {
    const error = new SponsoredRelayError("unavailable", "ignored", "archive_budget_exhausted", 409);
    expect(describeSponsoredFlowError(error, "Closing your account", "unknown")).toBe(
      "Workspace sponsorship is unavailable right now. Please contact your workspace administrator."
    );
  });

  it("describes every other failure under its operation", () => {
    const pending = new SponsoredRelayError("pending", "Still awaiting finality.", "sponsored_relay_pending", 202);
    expect(describeSponsoredFlowError(pending, "Cash-out", "fallback")).toBe("Cash-out failed: Still awaiting finality.");
    expect(describeSponsoredFlowError(new Error("Wallet closed"), "Cash-out", "fallback")).toBe(
      "Cash-out failed: Wallet closed"
    );
    expect(describeSponsoredFlowError(undefined, "Cash-out", "fallback")).toBe("Cash-out failed: fallback");
  });
});

describe("a relay refusal that passes through a transaction plan executor", () => {
  /** Kit's executor never rethrows a step's error: it throws a generic wrapper around it. */
  async function throughExecutor(refusal: SponsoredRelayError) {
    const executor = createTransactionPlanExecutor({
      executeTransactionMessage: async () => { throw refusal; }
    });
    return executor(singleTransactionPlan({} as never)).catch((error: unknown) => error);
  }

  it("is still recognised as the neutral sponsorship refusal", async () => {
    const wrapped = await throughExecutor(
      new SponsoredRelayError("unavailable", "ignored", "gas_tank_insufficient_balance", 409)
    );
    expect(wrapped).not.toBeInstanceOf(SponsoredRelayError);
    expect(isSponsorshipUnavailable(wrapped)).toBe(true);
    expect(describeSponsoredFlowError(wrapped, "Confidential account setup", "unknown")).toBe(
      CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE
    );
  });

  it("is never mistaken for one when the transaction may already be on the network", async () => {
    const wrapped = await throughExecutor(
      new SponsoredRelayError("unknown", "The sponsored transaction could not be reconciled.", null, 503)
    );
    expect(isSponsorshipUnavailable(wrapped)).toBe(false);
    expect(describeSponsoredFlowError(wrapped, "Cash-out", "unknown")).toBe(
      "Cash-out failed: The sponsored transaction could not be reconciled."
    );
  });
});

describe("isSponsorshipUnavailable", () => {
  it("is true only for a pre-send neutral refusal", () => {
    expect(isSponsorshipUnavailable(new SponsoredRelayError("unavailable", "x"))).toBe(true);
    for (const kind of ["not_eligible", "pending", "unknown", "failed", "rejected"] as const) {
      expect(isSponsorshipUnavailable(new SponsoredRelayError(kind, "x"))).toBe(false);
    }
    expect(isSponsorshipUnavailable(new Error("x"))).toBe(false);
    expect(isSponsorshipUnavailable(null)).toBe(false);
  });
});

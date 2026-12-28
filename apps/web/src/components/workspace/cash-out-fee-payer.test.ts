import { describe, expect, it, vi } from "vitest";
import {
  CONTRIBUTOR_WALLET_PAYER,
  cashOutSponsorshipUrl,
  confidentialAccountCloseSponsorshipUrl,
  describeCashOutFeePayer,
  describeUnwrapPaymentBeforeSigning,
  OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS,
  ownWalletCanAffordAccountCreation,
  ownWalletCanPayNetworkFee,
  planUnwrapAccountFunding,
  resolveSponsoredCashOutPayer,
  runCashOutWithFeePayerChoice,
  type CashOutAccountRent,
  type CashOutPayer
} from "./cash-out-fee-payer";
import { UNWRAP_OWN_WALLET_FALLBACK_MESSAGE } from "./gas-tank-error-messages";
import { SponsoredRelayError } from "./sponsored-relay-client";

const OWN_WALLET_PROMPT =
  "Workspace sponsorship is unavailable or has insufficient SOL. You can pay the network fee with your connected wallet to continue.";

const SPONSORED: CashOutPayer = {
  kind: "workspace_gas_tank",
  feePayerAddress: "gas-tank",
  relayUrl: "/api/workspaces/workspace-a/contributors/me/cash-out/sponsorship"
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function preflight(answer: Response | Error) {
  return vi.fn(async (..._args: Parameters<typeof fetch>) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

describe("sponsorship URLs", () => {
  it("point at the contributor's own cash-out and close relays", () => {
    expect(cashOutSponsorshipUrl("workspace-a")).toBe(
      "/api/workspaces/workspace-a/contributors/me/cash-out/sponsorship"
    );
    expect(confidentialAccountCloseSponsorshipUrl("workspace-a")).toBe(
      "/api/workspaces/workspace-a/contributors/me/confidential-account/close/sponsorship"
    );
  });
});

describe("resolveSponsoredCashOutPayer", () => {
  it("returns the workspace Gas Tank when the server says it can pay", async () => {
    const fetchImpl = preflight(json(200, { feePayerAddress: "gas-tank", mintAddress: "wrapped-mint" }));
    await expect(resolveSponsoredCashOutPayer({
      workspaceId: "workspace-a",
      mintAddress: "wrapped-mint",
      walletCanPartiallySign: true,
      fetchImpl
    })).resolves.toEqual(SPONSORED);
    expect(fetchImpl.mock.calls[0]![0]).toBe(cashOutSponsorshipUrl("workspace-a"));
  });

  it.each([
    "sponsorship_unavailable",
    "gas_tank_insufficient_balance",
    "workspace_read_only",
    "archive_budget_exhausted"
  ])("returns null so the own-wallet choice can be offered when the server answers %s", async (code) => {
    await expect(resolveSponsoredCashOutPayer({
      workspaceId: "workspace-a",
      mintAddress: "wrapped-mint",
      walletCanPartiallySign: true,
      fetchImpl: preflight(json(409, { error: code }))
    })).resolves.toBeNull();
  });

  it("returns null when the readiness check itself fails, since nothing was signed", async () => {
    await expect(resolveSponsoredCashOutPayer({
      workspaceId: "workspace-a",
      mintAddress: "wrapped-mint",
      walletCanPartiallySign: true,
      fetchImpl: preflight(json(503, { error: "sponsored_relay_unavailable" }))
    })).resolves.toBeNull();
  });

  it("does not ask the server when the wallet cannot partially sign", async () => {
    const fetchImpl = preflight(json(200, { feePayerAddress: "gas-tank", mintAddress: "wrapped-mint" }));
    await expect(resolveSponsoredCashOutPayer({
      workspaceId: "workspace-a",
      mintAddress: "wrapped-mint",
      walletCanPartiallySign: false,
      fetchImpl
    })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["a contributor account that is not ready", json(409, { error: "contributor_confidential_account_not_ready" })],
    ["a signed-out contributor", json(401, { error: "authentication_required" })],
    ["an unreachable server", new TypeError("Failed to fetch")]
  ])("raises %s instead of treating it as a sponsorship question", async (_name, answer) => {
    await expect(resolveSponsoredCashOutPayer({
      workspaceId: "workspace-a",
      mintAddress: "wrapped-mint",
      walletCanPartiallySign: true,
      fetchImpl: preflight(answer)
    })).rejects.toBeInstanceOf(SponsoredRelayError);
  });
});

describe("runCashOutWithFeePayerChoice", () => {
  it("uses the Gas Tank first and never asks the contributor anything when it works", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (_payer: CashOutPayer) => "tx-signature");
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet,
      attempt
    })).resolves.toEqual({ status: "completed", payer: SPONSORED, result: "tx-signature" });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(SPONSORED);
    expect(confirmOwnWallet).not.toHaveBeenCalled();
  });

  it("offers the contributor's own wallet, with the exact prompt, when the Gas Tank cannot pay", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (_payer: CashOutPayer) => "own-signature");
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet,
      attempt
    })).resolves.toEqual({
      status: "completed",
      payer: CONTRIBUTOR_WALLET_PAYER,
      result: "own-signature"
    });
    expect(confirmOwnWallet).toHaveBeenCalledTimes(1);
    expect(confirmOwnWallet).toHaveBeenCalledWith(OWN_WALLET_PROMPT);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(CONTRIBUTOR_WALLET_PAYER);
  });

  it("says, for an unwrap, that the own wallet pays the network fee and the missing account's rent", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (_payer: CashOutPayer) => "own-signature");
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet,
      attempt,
      ownWalletMessage: UNWRAP_OWN_WALLET_FALLBACK_MESSAGE
    })).resolves.toMatchObject({ status: "completed", payer: CONTRIBUTOR_WALLET_PAYER });
    expect(confirmOwnWallet).toHaveBeenCalledWith(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE);
    expect(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE).toMatch(/network fee/);
    expect(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE).toMatch(/rent/);
    expect(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE).toMatch(/Circle USDC token account/);
    // Not a reason, only the choice: nothing about the workspace's balance or plan.
    expect(UNWRAP_OWN_WALLET_FALLBACK_MESSAGE).not.toMatch(/archive|subscription|renew|expired/i);
  });

  it("submits nothing, and builds nothing, when the contributor declines the unwrap's own-wallet choice", async () => {
    const attempt = vi.fn(async (_payer: CashOutPayer) => "never");
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: () => false,
      attempt,
      ownWalletMessage: UNWRAP_OWN_WALLET_FALLBACK_MESSAGE
    })).resolves.toEqual({ status: "cancelled" });
    expect(attempt).not.toHaveBeenCalled();
  });

  it("submits nothing when the contributor cancels the own-wallet choice", async () => {
    const attempt = vi.fn(async (_payer: CashOutPayer) => "never");
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: () => false,
      attempt
    })).resolves.toEqual({ status: "cancelled" });
    expect(attempt).not.toHaveBeenCalled();
  });

  it("waits for an asynchronous choice", async () => {
    const attempt = vi.fn(async (_payer: CashOutPayer) => 1);
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: async () => true,
      attempt
    })).resolves.toMatchObject({ status: "completed", payer: CONTRIBUTOR_WALLET_PAYER });
  });

  it("rebuilds from scratch for the own wallet after a refusal in the middle of a sponsored cash-out", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (payer: CashOutPayer) => {
      if (payer.kind === "workspace_gas_tank") {
        throw new SponsoredRelayError("unavailable", "neutral", "archive_budget_exhausted", 409);
      }
      return "own-signature";
    });
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet,
      attempt
    })).resolves.toEqual({
      status: "completed",
      payer: CONTRIBUTOR_WALLET_PAYER,
      result: "own-signature"
    });
    expect(attempt.mock.calls.map(([payer]) => payer.kind)).toEqual([
      "workspace_gas_tank",
      "contributor_wallet"
    ]);
    expect(confirmOwnWallet).toHaveBeenCalledWith(OWN_WALLET_PROMPT);
  });

  it("cancels, without a second attempt, when a mid-flow refusal is declined", async () => {
    const attempt = vi.fn(async (_payer: CashOutPayer): Promise<string> => {
      throw new SponsoredRelayError("unavailable", "neutral", "gas_tank_insufficient_balance", 409);
    });
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet: () => false,
      attempt
    })).resolves.toEqual({ status: "cancelled" });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pending", new SponsoredRelayError("pending", "still pending", "sponsored_relay_pending", 202)],
    ["unknown", new SponsoredRelayError("unknown", "may have been sent", null, 503)],
    ["failed", new SponsoredRelayError("failed", "failed on-chain", "sponsored_relay_transaction_failed", 409)],
    ["rejected", new SponsoredRelayError("rejected", "rejected", "request_not_allowed", 403)],
    ["a wallet error", new Error("User rejected the request.")]
  ])("never offers another payer after a %s outcome, because value may already have moved", async (_name, error) => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (_payer: CashOutPayer): Promise<string> => { throw error; });
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet,
      attempt
    })).rejects.toBe(error);
    expect(confirmOwnWallet).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("treats a contributor cancelling inside the sponsored attempt as a cancellation, not a fallback", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet,
      attempt: async () => null
    })).resolves.toEqual({ status: "cancelled" });
    expect(confirmOwnWallet).not.toHaveBeenCalled();
  });

  it("treats a contributor cancelling inside the own-wallet attempt as a cancellation", async () => {
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: () => true,
      attempt: async () => null
    })).resolves.toEqual({ status: "cancelled" });
  });

  it("lets an own-wallet failure surface instead of looping", async () => {
    const failure = new Error("Insufficient SOL for the network fee.");
    const confirmOwnWallet = vi.fn(() => true);
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet,
      attempt: async () => { throw failure; }
    })).rejects.toBe(failure);
    expect(confirmOwnWallet).toHaveBeenCalledTimes(1);
  });

  it("raises a failed readiness check instead of guessing a payer", async () => {
    const failure = new SponsoredRelayError("rejected", "Sign in again", "authentication_required", 401);
    const attempt = vi.fn();
    await expect(runCashOutWithFeePayerChoice({
      resolvePayer: async () => { throw failure; },
      confirmOwnWallet: () => true,
      attempt
    })).rejects.toBe(failure);
    expect(attempt).not.toHaveBeenCalled();
  });
});

describe("describeCashOutFeePayer", () => {
  it("never labels a contributor-paid fee as sponsored", () => {
    expect(describeCashOutFeePayer(SPONSORED)).toBe("The network fee was sponsored by your workspace.");
    expect(describeCashOutFeePayer(CONTRIBUTOR_WALLET_PAYER)).toBe(
      "The network fee was paid by your connected wallet."
    );
    expect(describeCashOutFeePayer(CONTRIBUTOR_WALLET_PAYER)).not.toMatch(/sponsor/i);
  });

  const created = (payer: CashOutPayer["kind"]): CashOutAccountRent => ({
    createsDestinationAccount: true,
    destinationAccountRentPayer: payer
  });
  const existing: CashOutAccountRent = { createsDestinationAccount: false, destinationAccountRentPayer: null };

  it("names the account rent only when the transaction created the account", () => {
    expect(describeCashOutFeePayer(SPONSORED, existing)).toBe("The network fee was sponsored by your workspace.");
    expect(describeCashOutFeePayer(CONTRIBUTOR_WALLET_PAYER, existing)).toBe(
      "The network fee was paid by your connected wallet."
    );
  });

  it("says the workspace sponsored the account's rent only when the workspace paid for it", () => {
    expect(describeCashOutFeePayer(SPONSORED, created("workspace_gas_tank"))).toBe(
      "The network fee and the one-time rent for your Circle USDC token account were sponsored by your workspace."
    );
  });

  it("never labels the rent a contributor paid as sponsored", () => {
    const text = describeCashOutFeePayer(CONTRIBUTOR_WALLET_PAYER, created("contributor_wallet"));
    expect(text).toBe(
      "The network fee and the one-time rent for your Circle USDC token account were paid by your connected wallet."
    );
    expect(text).not.toMatch(/sponsor|workspace/i);
  });
});

describe("describeUnwrapPaymentBeforeSigning", () => {
  it("states exactly who pays the fee and, if the account is created, its rent, before the wallet signs", () => {
    expect(describeUnwrapPaymentBeforeSigning(SPONSORED, {
      createsDestinationAccount: false, destinationAccountRentPayer: null
    })).toBe("Your workspace sponsors the network fee.");
    expect(describeUnwrapPaymentBeforeSigning(SPONSORED, {
      createsDestinationAccount: true, destinationAccountRentPayer: "workspace_gas_tank"
    })).toBe(
      "Your workspace sponsors the network fee and the one-time rent for your Circle USDC token account (about 0.002 SOL)."
    );
    expect(describeUnwrapPaymentBeforeSigning(CONTRIBUTOR_WALLET_PAYER, {
      createsDestinationAccount: false, destinationAccountRentPayer: null
    })).toBe("Your connected wallet pays the network fee.");
    expect(describeUnwrapPaymentBeforeSigning(CONTRIBUTOR_WALLET_PAYER, {
      createsDestinationAccount: true, destinationAccountRentPayer: "contributor_wallet"
    })).toBe(
      "Your connected wallet pays the network fee and the one-time rent for your Circle USDC token account (about 0.002 SOL)."
    );
  });

  it("never says the workspace sponsors something the contributor's wallet pays", () => {
    const own = describeUnwrapPaymentBeforeSigning(CONTRIBUTOR_WALLET_PAYER, {
      createsDestinationAccount: true, destinationAccountRentPayer: "contributor_wallet"
    });
    expect(own).not.toMatch(/sponsor|workspace/i);
  });
});

describe("planUnwrapAccountFunding", () => {
  const OWNER = "contributor-wallet";

  it("has the Gas Tank, which also pays the fee, fund a missing account in a sponsored cash-out", () => {
    expect(planUnwrapAccountFunding({ payer: SPONSORED, ownerAddress: OWNER, destinationExists: false })).toEqual({
      createDestinationAccount: true,
      funderAddress: "gas-tank",
      rentPayer: "workspace_gas_tank"
    });
  });

  it("has the contributor's own wallet, which also pays the fee, fund it after the contributor chose that", () => {
    expect(planUnwrapAccountFunding({
      payer: CONTRIBUTOR_WALLET_PAYER, ownerAddress: OWNER, destinationExists: false
    })).toEqual({
      createDestinationAccount: true,
      funderAddress: OWNER,
      rentPayer: "contributor_wallet"
    });
  });

  it.each([SPONSORED, CONTRIBUTOR_WALLET_PAYER])(
    "creates nothing and charges nobody rent when the account already exists (%j)",
    (payer) => {
      const plan = planUnwrapAccountFunding({ payer, ownerAddress: OWNER, destinationExists: true });
      expect(plan.createDestinationAccount).toBe(false);
      expect(plan.rentPayer).toBeNull();
    }
  );

  it("never splits the cost: whoever funds the account is the payer of the whole transaction", () => {
    for (const payer of [SPONSORED, CONTRIBUTOR_WALLET_PAYER]) {
      const plan = planUnwrapAccountFunding({ payer, ownerAddress: OWNER, destinationExists: false });
      expect(plan.funderAddress).toBe(payer.kind === "workspace_gas_tank" ? payer.feePayerAddress : OWNER);
      expect(plan.rentPayer).toBe(payer.kind);
    }
  });
});

describe("ownWalletCanAffordAccountCreation", () => {
  const RENT = 2_039_280n;

  it("needs the account's rent plus the network fee", () => {
    expect(ownWalletCanAffordAccountCreation({
      walletLamports: RENT + OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS, accountRentLamports: RENT
    })).toBe(true);
    expect(ownWalletCanAffordAccountCreation({
      walletLamports: RENT + OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS - 1n, accountRentLamports: RENT
    })).toBe(false);
  });

  it("refuses a wallet that holds the fee but not the rent", () => {
    expect(ownWalletCanAffordAccountCreation({ walletLamports: 100_000n, accountRentLamports: RENT })).toBe(false);
    expect(ownWalletCanAffordAccountCreation({ walletLamports: 0n, accountRentLamports: RENT })).toBe(false);
  });
});

describe("ownWalletCanPayNetworkFee", () => {
  it("needs enough SOL for the network fee before the contributor's wallet is asked to sign", () => {
    expect(ownWalletCanPayNetworkFee({ walletLamports: OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS })).toBe(true);
    expect(ownWalletCanPayNetworkFee({ walletLamports: OWN_WALLET_UNWRAP_FEE_BUFFER_LAMPORTS - 1n })).toBe(false);
    // A contributor who has only ever been sponsored may hold no SOL at all.
    expect(ownWalletCanPayNetworkFee({ walletLamports: 0n })).toBe(false);
  });
});

describe("applying the pending balance follows the same payer rule as the rest of cash-out", () => {
  it("tries the Gas Tank first and does not ask for the own wallet when sponsorship works", async () => {
    const confirmOwnWallet = vi.fn(() => true);
    const attempt = vi.fn(async (payer: CashOutPayer) => ({ payer: payer.kind }));
    const outcome = await runCashOutWithFeePayerChoice({
      resolvePayer: async () => SPONSORED,
      confirmOwnWallet,
      attempt
    });
    expect(outcome).toEqual({ status: "completed", payer: SPONSORED, result: { payer: "workspace_gas_tank" } });
    expect(confirmOwnWallet).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("offers the contributor's wallet only when there is no sponsorship, and submits nothing if they decline", async () => {
    const attempt = vi.fn(async () => "signed");
    const declined = await runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: () => false,
      attempt
    });
    expect(declined).toEqual({ status: "cancelled" });
    expect(attempt).not.toHaveBeenCalled();
    const accepted = await runCashOutWithFeePayerChoice({
      resolvePayer: async () => null,
      confirmOwnWallet: () => true,
      attempt
    });
    expect(accepted).toEqual({ status: "completed", payer: CONTRIBUTOR_WALLET_PAYER, result: "signed" });
  });
});

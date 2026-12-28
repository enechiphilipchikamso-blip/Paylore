import { expect, test, type Browser, type Page } from "@playwright/test";

const outcomeUrl = process.env.PAYLORE_E2E_CLAIM_OUTCOME_URL;
const walletAState = process.env.PAYLORE_E2E_CLAIM_STORAGE_STATE;
const walletAAllocation = process.env.PAYLORE_E2E_CLAIM_ALLOCATION_ID;
const walletBState = process.env.PAYLORE_E2E_CLAIM_OTHER_WALLET_STORAGE_STATE;
const walletBAllocation = process.env.PAYLORE_E2E_CLAIM_OTHER_ALLOCATION_ID;
const matrixConfigured = Boolean(outcomeUrl && walletAState && walletAAllocation);
const isolationConfigured = Boolean(
  outcomeUrl && walletAState && walletAAllocation && walletBState && walletBAllocation
);
const claimPath = /\/api\/workspaces\/[^/]+\/payroll\/runs\/[^/]+\/allocations\/([^/]+)\/claim$/;

type MockResponse = { body: Record<string, unknown> | null; httpStatus?: number };

type MockOutcome = {
  name: string;
  state: "success" | "partial" | "error";
  /** Answered in order. The last one repeats, so a claim that never finishes still has an answer. */
  responses: MockResponse[];
  text: RegExp;
  /** The claim keeps going on its own after a "not yet" answer, so the same allocation is asked again. */
  requests: number;
};

const claimed = { status: "claimed", signature: "test-settlement-signature", amountBaseUnits: "1000000" };

// "Not yet" answers (pending, retry-ready, busy, a cut-off request) are not endings: the page carries
// the claim on by itself, pausing a few seconds between tries, until it finishes or truly cannot.
const outcomes: MockOutcome[] = [
  {
    name: "finalized claim",
    state: "success",
    responses: [{ body: claimed }],
    text: /Claimed 1 wrapped USDC from 1 payroll allocation\. It is now pending in your confidential account\./,
    requests: 1
  },
  {
    name: "idempotent already-settled claim",
    state: "success",
    responses: [{ body: { ...claimed, status: "already_settled" } }],
    text: /Claimed 1 wrapped USDC from 1 payroll allocation/,
    requests: 1
  },
  {
    name: "pending finality, then finished on its own",
    state: "success",
    responses: [{ body: { status: "pending", signature: "test-settlement-signature" } }, { body: claimed }],
    text: /Claimed 1 wrapped USDC/,
    requests: 2
  },
  {
    name: "retry-ready, then finished on its own",
    state: "success",
    responses: [{ body: { status: "retry_ready", signature: "test-settlement-signature" } }, { body: claimed }],
    text: /Claimed 1 wrapped USDC/,
    requests: 2
  },
  {
    name: "workspace busy, then finished on its own",
    state: "success",
    responses: [{ body: { status: "workspace_busy" } }, { body: claimed }],
    text: /Claimed 1 wrapped USDC/,
    requests: 2
  },
  {
    name: "request cut off by the host (bare 504), then finished on its own",
    state: "success",
    responses: [{ body: null, httpStatus: 504 }, { body: claimed }],
    text: /Claimed 1 wrapped USDC/,
    requests: 2
  },
  {
    name: "transfer reconciled but proof cleanup pending",
    state: "partial",
    responses: [{ body: { status: "claimed", warning: "proof_context_cleanup_pending" } }],
    text: /temporary proof accounts/,
    requests: 1
  },
  {
    name: "server failure",
    state: "error",
    responses: [{ httpStatus: 503, body: { error: "confidential_settlement_failed" } }],
    text: /1 allocation needs attention\./,
    requests: 1
  },
  {
    name: "Claim PDA state conflict",
    state: "error",
    responses: [{ body: { status: "state_conflict", signature: "test-settlement-signature" } }],
    text: /no second transfer was attempted/,
    requests: 1
  }
];

/** The button's name: it starts a claim, or continues one that an earlier attempt left unfinished. */
const claimButtonName = /^(Claim payroll|Continue claim)$/;

async function openReadyContributorPage(
  browser: Browser,
  storageState: string,
  ownAllocationId: string,
  otherAllocationId?: string
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ storageState, serviceWorkers: "block" });
  const page = await context.newPage();
  await page.goto(outcomeUrl!);
  await expect(page.getByRole("heading", { name: "Your compensation" })).toBeVisible();
  const accountStatus = await page.getByTestId("account-status").textContent();
  if (accountStatus?.trim() !== "Ready") {
    await context.close();
    test.skip(
      true,
      "Use an authenticated contributor with a verified confidential account; this spec never signs account setup or payroll transactions."
    );
  }
  await expect(page.getByTestId(`payroll-allocation-${ownAllocationId}`)).toBeVisible();
  if (otherAllocationId) {
    await expect(page.getByTestId(`payroll-allocation-${otherAllocationId}`)).toHaveCount(0);
  }
  return { page, close: () => context.close() };
}

async function mockClaimEndpoint(page: Page, responses: MockResponse[]): Promise<string[]> {
  const requestedAllocationIds: string[] = [];
  let answered = 0;
  await page.route(claimPath, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const allocationId = new URL(route.request().url()).pathname.match(claimPath)?.[1];
    if (allocationId) requestedAllocationIds.push(allocationId);
    const response = responses[Math.min(answered, responses.length - 1)]!;
    answered += 1;
    await route.fulfill({
      status: response.httpStatus ?? 200,
      contentType: "application/json",
      body: response.body === null ? "" : JSON.stringify(response.body)
    });
  });
  return requestedAllocationIds;
}

test.describe("rendered claim outcomes", () => {
  test("renders each success, partial, retry, error and conflict result from its API outcome", async ({ browser }) => {
    test.skip(
      !matrixConfigured,
      "Configure PAYLORE_E2E_CLAIM_OUTCOME_URL, PAYLORE_E2E_CLAIM_STORAGE_STATE and PAYLORE_E2E_CLAIM_ALLOCATION_ID for a safe authenticated fixture."
    );
    // Several cases wait a few seconds between automatic retries, as the page does for a real claim.
    test.setTimeout(300_000);
    for (const outcome of outcomes) {
      const fixture = await openReadyContributorPage(browser, walletAState!, walletAAllocation!);
      try {
        const requested = await mockClaimEndpoint(fixture.page, outcome.responses);
        await fixture.page.getByRole("button", { name: claimButtonName }).click();
        // The status box sits inside the Claim section, not in a box that floats over the page.
        const callout = fixture.page
          .locator('section[aria-labelledby="claim-heading"]')
          .getByTestId("claim-and-cash-out-outcome");
        await expect(callout, outcome.name).toHaveAttribute("data-state", outcome.state, { timeout: 60_000 });
        await expect(callout, outcome.name).toContainText(outcome.text);
        await expect(callout, outcome.name).toHaveAttribute("role", outcome.state === "error" ? "alert" : "status");
        await expect(callout, outcome.name).not.toHaveCSS("position", "sticky");
        expect(requested, outcome.name).toEqual(Array(outcome.requests).fill(walletAAllocation));
      } finally {
        await fixture.close();
      }
    }
  });

  test("isolates allocation rows and outcome state between two contributor wallets", async ({ browser }) => {
    test.skip(
      !isolationConfigured,
      "Also configure PAYLORE_E2E_CLAIM_OTHER_WALLET_STORAGE_STATE and PAYLORE_E2E_CLAIM_OTHER_ALLOCATION_ID for a second contributor in the same workspace."
    );
    const first = await openReadyContributorPage(
      browser, walletAState!, walletAAllocation!, walletBAllocation!
    );
    try {
      const firstRequests = await mockClaimEndpoint(first.page, [{
        body: { status: "state_conflict", signature: "wallet-a-test-signature" }
      }]);
      await first.page.getByRole("button", { name: claimButtonName }).click();
      await expect(first.page.getByTestId("claim-and-cash-out-outcome"))
        .toContainText("no second transfer was attempted");
      expect(firstRequests).toEqual([walletAAllocation]);
    } finally {
      await first.close();
    }

    const second = await openReadyContributorPage(
      browser, walletBState!, walletBAllocation!, walletAAllocation!
    );
    try {
      const secondRequests = await mockClaimEndpoint(second.page, [{
        body: { status: "claimed", signature: "wallet-b-test-signature", amountBaseUnits: "1000000" }
      }]);
      await expect(second.page.getByTestId("claim-and-cash-out-outcome")).toHaveCount(0);
      await second.page.getByRole("button", { name: claimButtonName }).click();
      const outcome = second.page.getByTestId("claim-and-cash-out-outcome");
      await expect(outcome).toHaveAttribute("data-state", "success");
      await expect(outcome).not.toContainText("no second transfer was attempted");
      expect(secondRequests).toEqual([walletBAllocation]);
    } finally {
      await second.close();
    }
  });

  test("keeps claiming, applying, cashing out and leaving in their own sections", async ({ browser }) => {
    test.skip(
      !matrixConfigured,
      "Configure PAYLORE_E2E_CLAIM_OUTCOME_URL, PAYLORE_E2E_CLAIM_STORAGE_STATE and PAYLORE_E2E_CLAIM_ALLOCATION_ID for a safe authenticated fixture."
    );
    const fixture = await openReadyContributorPage(browser, walletAState!, walletAAllocation!);
    try {
      const { page } = fixture;
      for (const heading of [
        "Where your money is",
        "Claim your payroll",
        "Make your balance available",
        "Cash out",
        "Payroll history",
        "Leave this workspace"
      ]) {
        await expect(page.getByRole("heading", { name: heading })).toBeVisible();
      }
      // Claiming is its own action: nothing on the page is a combined "claim and cash out" button.
      await expect(page.getByRole("button", { name: /Claim (&|and) Cash Out/i })).toHaveCount(0);
      await expect(page.locator(".contributor-compensation__status")).toHaveCount(0);
      // Apply stays off until a balance check shows something pending.
      await expect(page.getByRole("button", { name: "Apply pending balance" })).toBeDisabled();
    } finally {
      await fixture.close();
    }
  });
});

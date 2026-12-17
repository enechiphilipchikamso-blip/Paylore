import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PAID_ONLY_OPERATIONS } from "./workspace-operation-policy";

/**
 * Archive is enforced at every request, not by a job. This keeps that true as routes are added:
 * every mutating route either runs the shared entitlement/sponsorship policy or is listed here
 * with the reason it must stay available in Read-Only Archive.
 */

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = resolve(here, "..");
const apiRoot = join(sourceRoot, "app", "api");

function listRoutes(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...listRoutes(path));
    else if (entry === "route.ts") found.push(path);
  }
  return found;
}

function listSources(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...listSources(path));
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry)) found.push(path);
  }
  return found;
}

const MUTATING = /export\s+(?:async\s+function|const)\s+(?:POST|PUT|PATCH|DELETE)\b/;
// The shared policy: the entitlement adapter, the sponsored relay, the sponsorship services and
// the Archive budget guard all read the exact-time entitlement before anything is signed.
const GUARD_MODULES = [
  "workspace-entitlement",
  "sponsored-contributor-relay",
  "gas-tank-sponsorship",
  "confidential-account-sponsorship",
  "sponsored-allocation-policy",
  "archive-sponsor-budget"
];

const key = (file: string) => relative(apiRoot, file);
const mutatingRoutes = listRoutes(apiRoot).filter((file) => MUTATING.test(readFileSync(file, "utf8"))).sort();
const guarded = (file: string) => {
  const source = readFileSync(file, "utf8");
  return GUARD_MODULES.some((module) => new RegExp(`from\\s+["'][^"']*/server/${module}["']`).test(source));
};

/** Routes that stay available in Read-Only Archive, and why. */
const AVAILABLE_IN_ARCHIVE: Record<string, string> = {
  "auth/challenge/route.ts": "Sign-in happens before any workspace is resolved.",
  "auth/logout/route.ts": "Sign-out.",
  "auth/verify/route.ts": "Sign-in happens before any workspace is resolved.",
  "invitations/[token]/accept/route.ts": "Accepts an invitation that was issued while the workspace was Active.",
  "notifications/route.ts": "Marks the signed-in user's own notices read.",
  "solana/rpc/route.ts":
    "Relays what the user's own wallet signed. A Gas Tank co-signature is only ever issued by the policy-checked sponsor routes.",
  "webhooks/helius/route.ts": "Provider webhook intake; verified chain evidence is recorded in every state.",
  "workspaces/[workspaceId]/billing/attempt/route.ts": "Renewal has to work from Archive.",
  "workspaces/[workspaceId]/billing/prepare/route.ts": "Renewal has to work from Archive.",
  "workspaces/[workspaceId]/billing/route.ts": "Renewal has to work from Archive.",
  "workspaces/[workspaceId]/contributors/[contributorId]/offboarding/route.ts":
    "Exit flow: requesting a contributor's departure reduces obligations.",
  "workspaces/[workspaceId]/contributors/me/confidential-account/route.ts":
    "Records a setup that the sponsored relay already authorized under the operation policy.",
  "workspaces/[workspaceId]/contributors/me/offboarding/route.ts": "Exit flow.",
  "workspaces/[workspaceId]/ledger/cash-out/route.ts":
    "Records a finalized cash-out, which Archive keeps available under the frozen sponsor budget.",
  "workspaces/[workspaceId]/notifications/route.ts": "Marks the signed-in user's own notices read.",
  "workspaces/[workspaceId]/payroll/runs/[runId]/commit/route.ts":
    "Records verified, finalized claim creation that the guarded sponsor route authorized.",
  "workspaces/[workspaceId]/payroll/runs/[runId]/route.ts": "Cancelling a draft only reduces obligations.",
  "workspaces/[workspaceId]/retention/route.ts": "Data deletion and retention rights stay available.",
  "workspaces/[workspaceId]/webhook-events/route.ts": "Retries recording of verified chain evidence.",
  "workspaces/route.ts": "Creating a workspace happens before it has a subscription."
};

describe("Archive route guards", () => {
  it("finds the mutating routes", () => {
    expect(mutatingRoutes.length).toBeGreaterThan(25);
  });

  it("leaves no mutating route that neither runs the shared policy nor is explicitly allowed in Archive", () => {
    const unclassified = mutatingRoutes
      .filter((file) => !guarded(file) && !(key(file) in AVAILABLE_IN_ARCHIVE))
      .map(key);
    expect(unclassified).toEqual([]);
  });

  it("keeps the allow-list honest: listed routes exist, mutate, and do not already run the policy", () => {
    const routes = new Map(mutatingRoutes.map((file) => [key(file), file]));
    const stale = Object.keys(AVAILABLE_IN_ARCHIVE).filter((route) => {
      const file = routes.get(route);
      return !file || guarded(file);
    });
    expect(stale).toEqual([]);
  });

  it("runs the policy in every route that creates, funds, invites or manages", () => {
    const mustRunPolicy = [
      "workspaces/[workspaceId]/payroll/runs/route.ts",
      "workspaces/[workspaceId]/payroll/runs/[runId]/sponsor/route.ts",
      "workspaces/[workspaceId]/payroll/runs/[runId]/allocations/[allocationId]/fund-escrow/route.ts",
      "workspaces/[workspaceId]/contributors/route.ts",
      "workspaces/[workspaceId]/contributors/[contributorId]/route.ts",
      "workspaces/[workspaceId]/contributors/import/route.ts",
      "workspaces/[workspaceId]/contributors/invitations/route.ts",
      "workspaces/[workspaceId]/settings/reserve/route.ts",
      "workspaces/[workspaceId]/settings/reserve/funding/route.ts",
      "workspaces/[workspaceId]/gas-tank/route.ts"
    ];
    const routes = new Map(mutatingRoutes.map((file) => [key(file), file]));
    expect(mustRunPolicy.filter((route) => !routes.has(route) || !guarded(routes.get(route)!))).toEqual([]);
  });

  it("calls the shared policy for every sponsored family", () => {
    const sponsored = [
      "workspaces/[workspaceId]/contributors/me/confidential-account/sponsorship/route.ts",
      "workspaces/[workspaceId]/contributors/me/confidential-account/close/sponsorship/route.ts",
      "workspaces/[workspaceId]/contributors/me/cash-out/sponsorship/route.ts",
      "workspaces/[workspaceId]/payroll/runs/[runId]/allocations/[allocationId]/claim/route.ts",
      "workspaces/[workspaceId]/payroll/runs/[runId]/allocations/[allocationId]/recovery/route.ts"
    ];
    const routes = new Map(mutatingRoutes.map((file) => [key(file), file]));
    expect(sponsored.filter((route) => !routes.has(route) || !guarded(routes.get(route)!))).toEqual([]);
  });
});

describe("paid-only operations", () => {
  const sources = listSources(sourceRoot).map((file) => ({ file, text: readFileSync(file, "utf8") }));
  const guardSites = (operation: string) =>
    sources.filter(({ file, text }) =>
      !file.endsWith("workspace-operation-policy.ts") &&
      new RegExp(`["']${operation}["']`).test(text) &&
      /denyPaidOnlyOperation|assertWorkspaceActiveForPaidOperation|authorizeWorkspaceOperation|evaluateWorkspaceOperation|createBudgetedGasTankSigner|paid_only/.test(text)
    ).map(({ file }) => relative(sourceRoot, file));

  // Operations that a route or service enforces today. A guard must never silently disappear.
  const ENFORCED = [
    "payroll_create",
    "payroll_finalize",
    "payroll_escrow_funding",
    "contributor_invite",
    "contributor_import",
    "contributor_manage",
    "settings_edit",
    "reserve_funding",
    "gas_tank_initialize"
  ] as const;

  it.each(ENFORCED)("%s is enforced by at least one route or service", (operation) => {
    expect(PAID_ONLY_OPERATIONS).toContain(operation);
    expect(guardSites(operation).length).toBeGreaterThan(0);
  });

  it("enforces escrow and reserve funding below the route as well, so no caller can skip the policy", () => {
    expect(guardSites("payroll_escrow_funding")).toEqual(expect.arrayContaining([
      join("server", "solana", "payroll-claim-escrow.ts")
    ]));
    expect(guardSites("reserve_funding")).toEqual(expect.arrayContaining([
      join("server", "solana", "workspace-reserve.ts")
    ]));
    expect(guardSites("gas_tank_initialize")).toEqual(expect.arrayContaining([join("server", "gas-tank.ts")]));
  });
});

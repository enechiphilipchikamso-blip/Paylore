import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_CATEGORIES,
  presentNotificationsForRoles,
  resolveNotificationDestination,
  roleMayOpenWorkspacePath
} from "./notification-policy";
import type { WorkspaceRole } from "./authorization-policy";

const W = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const resolve = (destination: string | null, role: WorkspaceRole | null, workspaceId: string | null = W) =>
  resolveNotificationDestination({ destination, workspaceId, role });

describe("notification destination resolution", () => {
  it("keeps the category list stable", () => {
    expect(NOTIFICATION_CATEGORIES).toContain("Workspace & Billing");
    expect(NOTIFICATION_CATEGORIES).toContain("Gas Tank & Network Operations");
  });

  it("gives Organization Administrators every page of their own workspace", () => {
    for (const path of ["billing", "gas-tank", "settings/deletion", "settings/reserve", "contributors/invitations", "recovery", "payroll/run-1"]) {
      expect(resolve(`/workspace/${W}/${path}`, "organization_admin")).toBe(`/workspace/${W}/${path}`);
    }
  });

  it("never hands a Contributor billing, Gas Tank, settings, ledger or other administration pages", () => {
    for (const path of ["billing", "gas-tank", "settings", "settings/deletion", "ledger", "payroll", "payroll/run-1", "contributors", "recovery"]) {
      expect(resolve(`/workspace/${W}/${path}`, "contributor")).toBeNull();
    }
  });

  it("lets a Contributor open only their own compensation, notifications and workspace home", () => {
    expect(resolve(`/workspace/${W}/compensation`, "contributor")).toBe(`/workspace/${W}/compensation`);
    expect(resolve(`/workspace/${W}/compensation/anything`, "contributor")).toBe(`/workspace/${W}/compensation/anything`);
    expect(resolve(`/workspace/${W}/notifications`, "contributor")).toBe(`/workspace/${W}/notifications`);
    expect(resolve(`/workspace/${W}`, "contributor")).toBe(`/workspace/${W}`);
  });

  it("gives Finance/Auditor read-only financial pages but not the Gas Tank, billing administration or retention pages", () => {
    for (const path of ["payroll", "payroll/run-1", "ledger", "billing", "contributors"]) {
      expect(resolve(`/workspace/${W}/${path}`, "finance_auditor")).toBe(`/workspace/${W}/${path}`);
    }
    for (const path of ["gas-tank", "settings/deletion", "settings/reserve", "contributors/invitations", "recovery"]) {
      expect(resolve(`/workspace/${W}/${path}`, "finance_auditor")).toBeNull();
    }
  });

  it("uses the current role, so a demoted administrator loses the link immediately", () => {
    expect(resolve(`/workspace/${W}/billing`, "organization_admin")).not.toBeNull();
    expect(resolve(`/workspace/${W}/billing`, "contributor")).toBeNull();
  });

  it("never resolves a link into another workspace or without a membership", () => {
    expect(resolve(`/workspace/${OTHER}/compensation`, "organization_admin")).toBeNull();
    expect(resolve(`/workspace/${W}/compensation`, null)).toBeNull();
    expect(resolve(`/workspace/${W}/compensation`, "contributor", null)).toBeNull();
  });

  it("keeps only the harmless account-level pages outside a workspace", () => {
    for (const path of ["/", "/app", "/notifications"]) expect(resolve(path, null, null)).toBe(path);
    expect(resolve("/auth", "organization_admin")).toBeNull();
    expect(resolve("/api/workspaces", "organization_admin")).toBeNull();
  });

  it("rejects absolute, protocol-relative, backslash, traversal and encoded-slash destinations", () => {
    for (const destination of [
      "https://evil.example/workspace/" + W,
      "//evil.example",
      `/\\evil.example`,
      `/workspace/${W}/../${OTHER}/billing`,
      `/workspace/${W}/%2e%2e/${OTHER}/compensation`,
      `/workspace/${W}/compensation%2f..%2fbilling`,
      `/workspace/${W}/compensation\n`,
      "javascript:alert(1)",
      ""
    ]) {
      expect(resolve(destination, "organization_admin")).toBeNull();
    }
    expect(resolve(null, "organization_admin")).toBeNull();
  });

  it("matches a trailing slash and keeps the query string and hash of an allowed link", () => {
    expect(resolve(`/workspace/${W}/compensation/?tab=cash-out#top`, "contributor")).toBe(`/workspace/${W}/compensation?tab=cash-out#top`);
  });

  it("answers the same question as the navigation each role sees", () => {
    expect(roleMayOpenWorkspacePath("contributor", W, `/workspace/${W}/compensation`)).toBe(true);
    expect(roleMayOpenWorkspacePath("contributor", W, `/workspace/${W}/gas-tank`)).toBe(false);
    expect(roleMayOpenWorkspacePath("finance_auditor", W, `/workspace/${W}/gas-tank`)).toBe(false);
  });

  it("resolves a cross-workspace list per notification using that workspace's role", () => {
    const roles = new Map<string, WorkspaceRole>([[W, "contributor"], [OTHER, "organization_admin"]]);
    const result = presentNotificationsForRoles([
      { id: "a", workspaceId: W, destination: `/workspace/${W}/billing` },
      { id: "b", workspaceId: OTHER, destination: `/workspace/${OTHER}/billing` },
      { id: "c", workspaceId: "gone", destination: "/notifications" },
      { id: "d", workspaceId: "gone", destination: "/workspace/gone/compensation" },
      { id: "e", workspaceId: null, destination: "/" }
    ], roles);
    expect(result.map((item) => [item.id, item.destination])).toEqual([
      ["a", null],
      ["b", `/workspace/${OTHER}/billing`],
      ["c", "/notifications"],
      ["d", null],
      ["e", "/"]
    ]);
  });
});

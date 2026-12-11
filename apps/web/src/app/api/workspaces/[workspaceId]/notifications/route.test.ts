import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  clearSessionCookie: vi.fn(),
  getDatabase: vi.fn(),
  getSessionState: vi.fn(),
  getWorkspaceForUser: vi.fn(),
  listWorkspaceNotifications: vi.fn(),
  markAllWorkspaceNotificationsRead: vi.fn(),
  markWorkspaceNotificationRead: vi.fn()
}));

vi.mock("@paylore/database", () => ({
  getWorkspaceForUser: mocks.getWorkspaceForUser,
  listWorkspaceNotifications: mocks.listWorkspaceNotifications,
  markAllWorkspaceNotificationsRead: mocks.markAllWorkspaceNotificationsRead,
  markWorkspaceNotificationRead: mocks.markWorkspaceNotificationRead
}));
vi.mock("../../../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie,
  getSessionState: mocks.getSessionState
}));
vi.mock("../../../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin,
  RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../../../server/db", () => ({ getDatabase: mocks.getDatabase }));

import { GET, POST } from "./route";

const context = { params: Promise.resolve({ workspaceId: "workspace-a" }) };
const noticeId = "7a1f5a62-5f5f-4d5c-9d3a-3b5b6f6a2c11";

function notice(destination: string | null, overrides: Record<string, unknown> = {}) {
  return {
    id: noticeId,
    workspaceId: "workspace-a",
    recipientKey: "reader",
    eventKey: "event-1",
    category: "Workspace & Billing",
    title: "Title",
    body: "Body",
    destination,
    audience: "organization_admin",
    readAt: null,
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    ...overrides
  };
}

const getRequest = (query = "") =>
  new Request(`https://paylore.test/api/workspaces/workspace-a/notifications${query}`);
const postRequest = (body: unknown) =>
  new Request("https://paylore.test/api/workspaces/workspace-a/notifications", {
    method: "POST",
    headers: { origin: "https://paylore.test", "content-type": "application/json" },
    body: JSON.stringify(body)
  });

describe("workspace notifications API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated",
      session: { userId: "reader", walletAddress: "reader-wallet" }
    });
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "organization_admin" });
    mocks.listWorkspaceNotifications.mockResolvedValue([]);
  });

  it("requires a session and workspace membership", async () => {
    mocks.getSessionState.mockResolvedValueOnce({ status: "unauthenticated" });
    expect((await GET(getRequest(), context)).status).toBe(401);
    mocks.getWorkspaceForUser.mockResolvedValueOnce(null);
    expect((await GET(getRequest(), context)).status).toBe(403);
    expect(mocks.listWorkspaceNotifications).not.toHaveBeenCalled();
  });

  it("reads only the caller's own notices, scoped to the workspace", async () => {
    await GET(getRequest("?unreadOnly=true&category=Workspace%20%26%20Billing"), context);
    expect(mocks.listWorkspaceNotifications).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      recipientKey: "reader",
      category: "Workspace & Billing",
      unreadOnly: true,
      limit: 100
    });
  });

  it("returns every action link to an Organization Administrator", async () => {
    mocks.listWorkspaceNotifications.mockResolvedValue([
      notice("/workspace/workspace-a/billing"),
      notice("/workspace/workspace-a/gas-tank", { id: "b" })
    ]);
    const body = await (await GET(getRequest(), context)).json();
    expect(body.notifications.map((item: any) => item.destination)).toEqual([
      "/workspace/workspace-a/billing",
      "/workspace/workspace-a/gas-tank"
    ]);
  });

  it("never returns billing, Gas Tank, retention or other workspaces' links to a Contributor", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.listWorkspaceNotifications.mockResolvedValue([
      notice("/workspace/workspace-a/billing", { audience: "contributor_self", id: "1" }),
      notice("/workspace/workspace-a/gas-tank", { audience: "contributor_self", id: "2" }),
      notice("/workspace/workspace-a/settings/deletion", { audience: "contributor_self", id: "3" }),
      notice("/workspace/workspace-b/compensation", { audience: "contributor_self", id: "4" }),
      notice("https://evil.example/workspace/workspace-a/compensation", { audience: "contributor_self", id: "5" }),
      notice("/workspace/workspace-a/compensation", { audience: "contributor_self", id: "6" })
    ]);
    const body = await (await GET(getRequest(), context)).json();
    expect(body.notifications.map((item: any) => [item.id, item.destination])).toEqual([
      ["1", null], ["2", null], ["3", null], ["4", null], ["5", null],
      ["6", "/workspace/workspace-a/compensation"]
    ]);
    expect(JSON.stringify(body)).not.toMatch(/billing|gas-tank|settings|evil\.example|workspace-b/);
  });

  it("gives Finance/Auditor financial links but not the Gas Tank or retention administration", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "finance_auditor" });
    mocks.listWorkspaceNotifications.mockResolvedValue([
      notice("/workspace/workspace-a/ledger", { audience: "finance_visible", id: "1" }),
      notice("/workspace/workspace-a/gas-tank", { audience: "finance_visible", id: "2" }),
      notice("/workspace/workspace-a/settings/deletion", { audience: "finance_visible", id: "3" })
    ]);
    const body = await (await GET(getRequest(), context)).json();
    expect(body.notifications.map((item: any) => [item.id, item.destination])).toEqual([
      ["1", "/workspace/workspace-a/ledger"],
      ["2", null],
      ["3", null]
    ]);
  });

  it("marks only the caller's own notice read, scoped to the workspace", async () => {
    mocks.markWorkspaceNotificationRead.mockResolvedValue({ id: noticeId });
    const response = await POST(postRequest({ action: "mark_read", notificationId: noticeId }), context);
    expect(response.status).toBe(200);
    expect(mocks.markWorkspaceNotificationRead).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      notificationId: noticeId,
      recipientKey: "reader"
    });
  });

  it("answers a notice the reader's role cannot read exactly like a missing notice", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue({ role: "contributor" });
    mocks.markWorkspaceNotificationRead.mockResolvedValue(null);
    const response = await POST(postRequest({ action: "mark_read", notificationId: noticeId }), context);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "notification_not_found_or_already_read" });
  });

  it("marks all readable notices read for the caller only", async () => {
    mocks.markAllWorkspaceNotificationsRead.mockResolvedValue(2);
    const response = await POST(postRequest({ action: "mark_all_read" }), context);
    expect(await response.json()).toEqual({ status: "read", updated: 2 });
    expect(mocks.markAllWorkspaceNotificationsRead).toHaveBeenCalledWith({}, {
      workspaceId: "workspace-a",
      recipientKey: "reader"
    });
  });

  it("refuses a caller who is not a member of the workspace", async () => {
    mocks.getWorkspaceForUser.mockResolvedValue(null);
    const response = await POST(postRequest({ action: "mark_all_read" }), context);
    expect(response.status).toBe(403);
    expect(mocks.markAllWorkspaceNotificationsRead).not.toHaveBeenCalled();
  });
});

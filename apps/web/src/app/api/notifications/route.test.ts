import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
  clearSessionCookie: vi.fn(),
  getDatabase: vi.fn(),
  getSessionState: vi.fn(),
  listUserNotifications: vi.fn(),
  listWorkspaceMemberships: vi.fn(),
  markAllUserNotificationsRead: vi.fn(),
  markUserNotificationRead: vi.fn()
}));

vi.mock("@paylore/database", () => ({
  listUserNotifications: mocks.listUserNotifications,
  listWorkspaceMemberships: mocks.listWorkspaceMemberships,
  markAllUserNotificationsRead: mocks.markAllUserNotificationsRead,
  markUserNotificationRead: mocks.markUserNotificationRead
}));
vi.mock("../../../server/session", () => ({
  clearSessionCookie: mocks.clearSessionCookie,
  getSessionState: mocks.getSessionState
}));
vi.mock("../../../server/security", () => ({
  assertSameOrigin: mocks.assertSameOrigin,
  RequestSecurityError: class RequestSecurityError extends Error {}
}));
vi.mock("../../../server/db", () => ({ getDatabase: mocks.getDatabase }));

import { GET, POST } from "./route";

const noticeId = "7a1f5a62-5f5f-4d5c-9d3a-3b5b6f6a2c11";
const row = (id: string, workspaceId: string | null, destination: string | null) => ({
  id,
  workspaceId,
  workspaceName: "Workspace",
  category: "Workspace & Billing",
  title: "Title",
  body: "Body",
  destination,
  readAt: null,
  createdAt: new Date("2026-12-01T00:00:00.000Z")
});

describe("account notifications API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertSameOrigin.mockImplementation(() => undefined);
    mocks.getDatabase.mockReturnValue({});
    mocks.getSessionState.mockResolvedValue({
      status: "authenticated",
      session: { userId: "reader", walletAddress: "reader-wallet" }
    });
    mocks.listUserNotifications.mockResolvedValue([]);
    mocks.listWorkspaceMemberships.mockResolvedValue([]);
  });

  it("requires a session", async () => {
    mocks.getSessionState.mockResolvedValueOnce({ status: "unauthenticated" });
    expect((await GET()).status).toBe(401);
    expect(mocks.listUserNotifications).not.toHaveBeenCalled();
  });

  it("resolves each link for the reader's current role in that notice's own workspace", async () => {
    mocks.listWorkspaceMemberships.mockResolvedValue([
      { workspaceId: "workspace-a", workspaceName: "A", role: "contributor", createdAt: new Date() },
      { workspaceId: "workspace-b", workspaceName: "B", role: "organization_admin", createdAt: new Date() }
    ]);
    mocks.listUserNotifications.mockResolvedValue([
      row("1", "workspace-a", "/workspace/workspace-a/billing"),
      row("2", "workspace-a", "/workspace/workspace-a/compensation"),
      row("3", "workspace-b", "/workspace/workspace-b/gas-tank"),
      row("4", "workspace-b", "/workspace/workspace-a/billing")
    ]);
    const body = await (await GET()).json();
    expect(body.notifications.map((item: any) => [item.id, item.destination])).toEqual([
      ["1", null],
      ["2", "/workspace/workspace-a/compensation"],
      ["3", "/workspace/workspace-b/gas-tank"],
      ["4", null]
    ]);
  });

  it("keeps a former member's own notice but gives them no workspace link", async () => {
    mocks.listUserNotifications.mockResolvedValue([
      row("1", "workspace-gone", "/workspace/workspace-gone/compensation"),
      row("2", "workspace-gone", "/notifications"),
      row("3", null, "/")
    ]);
    const body = await (await GET()).json();
    expect(body.notifications.map((item: any) => [item.id, item.destination])).toEqual([
      ["1", null],
      ["2", "/notifications"],
      ["3", "/"]
    ]);
  });

  it("marks only the caller's own notices read", async () => {
    mocks.markUserNotificationRead.mockResolvedValue({ id: noticeId });
    const response = await POST(new Request("https://paylore.test/api/notifications", {
      method: "POST",
      headers: { origin: "https://paylore.test", "content-type": "application/json" },
      body: JSON.stringify({ action: "mark_read", notificationId: noticeId })
    }));
    expect(response.status).toBe(200);
    expect(mocks.markUserNotificationRead).toHaveBeenCalledWith({}, {
      recipientKey: "reader",
      notificationId: noticeId
    });
  });

  it("treats a notice the reader's role cannot read as not found", async () => {
    mocks.markUserNotificationRead.mockResolvedValue(null);
    const response = await POST(new Request("https://paylore.test/api/notifications", {
      method: "POST",
      headers: { origin: "https://paylore.test", "content-type": "application/json" },
      body: JSON.stringify({ action: "mark_read", notificationId: noticeId })
    }));
    expect(response.status).toBe(404);
  });
});

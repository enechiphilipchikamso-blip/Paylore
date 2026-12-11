import type { WorkspaceRole } from "./authorization-policy";
import {
  getWorkspaceNavigationGroups,
  isWorkspaceNavigationItemActive
} from "../components/workspace/workspace-navigation-policy";

export const NOTIFICATION_CATEGORIES = [
  "Workspace & Billing",
  "Payroll & Claims",
  "Recovery & Offboarding",
  "Gas Tank & Network Operations",
  "Security & Account",
  "Data Retention & Deletion",
  "System & Reliability"
] as const;

/** Account-level pages a notice may point to. They reveal nothing about any workspace. */
const APP_LEVEL_DESTINATIONS = new Set(["/", "/app", "/notifications"]);

const RESOLUTION_ORIGIN = "https://paylore.invalid";

/** A same-origin relative path, or null for anything else (absolute URLs, `//host`, backslashes, encoded slashes, control characters). */
function parseInternalPath(destination: string): URL | null {
  if (destination.length === 0 || destination.length > 512) return null;
  if (!destination.startsWith("/") || destination.startsWith("//")) return null;
  if (destination.includes("\\") || /[\u0000-\u001f\u007f]/.test(destination)) return null;
  let url: URL;
  try {
    url = new URL(destination, RESOLUTION_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== RESOLUTION_ORIGIN) return null;
  if (/%2f|%5c/i.test(url.pathname)) return null;
  return url;
}

/**
 * Whether a role may open a path inside a workspace. Administrators may open
 * every workspace page; Finance/Auditor and Contributor members only the pages
 * in their own navigation (and what is nested under them), so a stored link to
 * billing, the Gas Tank, Archive or retention administration is never handed to
 * them. The pages enforce the same rules again when the link is followed.
 */
export function roleMayOpenWorkspacePath(
  role: WorkspaceRole,
  workspaceId: string,
  pathname: string
): boolean {
  if (role === "organization_admin") return true;
  return getWorkspaceNavigationGroups(workspaceId, role)
    .flatMap((group) => group.items)
    .some((item) => isWorkspaceNavigationItemActive(pathname, item.href, workspaceId));
}

/**
 * Resolves a stored notification destination for one reader. Returns the link
 * only when it points to the notification's own workspace and the reader's
 * CURRENT role may open it, or to a harmless account-level page; otherwise null
 * so the notice is shown without an action link.
 */
export function resolveNotificationDestination(input: {
  destination: string | null | undefined;
  workspaceId: string | null | undefined;
  role: WorkspaceRole | null | undefined;
}): string | null {
  if (!input.destination) return null;
  const url = parseInternalPath(input.destination);
  if (!url) return null;
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

  if (APP_LEVEL_DESTINATIONS.has(pathname)) return `${pathname}${url.search}${url.hash}`;

  if (!input.workspaceId || !input.role) return null;
  const base = `/workspace/${input.workspaceId}`;
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  if (!roleMayOpenWorkspacePath(input.role, input.workspaceId, pathname)) return null;
  return `${pathname}${url.search}${url.hash}`;
}

/** Returns the notification with its destination resolved for the reader's current role. */
export function presentNotificationForRole<
  T extends { workspaceId: string | null; destination: string | null }
>(notification: T, role: WorkspaceRole | null | undefined): T {
  return {
    ...notification,
    destination: resolveNotificationDestination({
      destination: notification.destination,
      workspaceId: notification.workspaceId,
      role
    })
  };
}

/** Same as above for a list that spans workspaces; roles are looked up per workspace. */
export function presentNotificationsForRoles<
  T extends { workspaceId: string | null; destination: string | null }
>(
  notifications: readonly T[],
  rolesByWorkspaceId: ReadonlyMap<string, WorkspaceRole>
): T[] {
  return notifications.map((notification) =>
    presentNotificationForRole(
      notification,
      notification.workspaceId ? rolesByWorkspaceId.get(notification.workspaceId) : null
    )
  );
}

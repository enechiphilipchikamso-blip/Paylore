import "server-only";

import { createWorkspaceNotificationForAdministrators, type Database } from "@paylore/database";
import { logServerFailure } from "./server-error-log";

/**
 * Tells Organization Administrators that a qualifying pre-expiry obligation
 * could not be sponsored from the frozen Archive Gas Tank budget, so renewal is
 * needed. The notice is administrator-only: contributors never learn about
 * subscription state, and Finance/Auditor members have no administration role.
 * One notice per workspace per day keeps repeated retries from flooding the
 * Notification Center. Best effort: a failure here must not change the outcome
 * of the sponsored request, which already failed closed.
 */
export async function notifyArchiveObligationNeedsRenewal(
  db: Database,
  input: { workspaceId: string; now?: Date }
): Promise<void> {
  const now = input.now ?? new Date();
  const day = now.toISOString().slice(0, 10);
  try {
    await createWorkspaceNotificationForAdministrators(db, {
      workspaceId: input.workspaceId,
      eventKey: `archive-obligation-blocked:${input.workspaceId}:${day}`,
      category: "Gas Tank & Network Operations",
      title: "A qualifying claim cannot be sponsored: renewal needed",
      body: "This workspace is in Read-Only Archive and its frozen Gas Tank budget cannot cover a qualifying pre-expiry claim. The obligation stays unresolved. Renew the workspace to restore Active status and Gas Tank funding; Paylore does not top up the Gas Tank in Archive.",
      destination: `/workspace/${input.workspaceId}/billing`,
      now
    });
  } catch (error) {
    logServerFailure("archive_obligation_notice_failed", error);
  }
}

import {
  handleContributorRelayGet,
  handleContributorRelayPost
} from "../../../../../../../../../server/sponsored-contributor-relay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Preflight for Gas-Tank-paid CloseAccount. Closing never falls back to the contributor's own SOL. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  return handleContributorRelayGet(params, "confidential_account_close");
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  return handleContributorRelayPost(request, params, "confidential_account_close");
}

import {
  handleContributorRelayGet,
  handleContributorRelayPost
} from "../../../../../../../../server/sponsored-contributor-relay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Preflight for sponsor-first cash-out. A refusal lets the contributor choose to pay the fee with their own wallet. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  return handleContributorRelayGet(params, "contributor_cash_out");
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
): Promise<Response> {
  return handleContributorRelayPost(request, params, "contributor_cash_out");
}

/**
 * Browser side of the Gas Tank relays that pay network fees for a contributor's
 * own signed transactions: confidential-account setup and closure, and cash-out.
 *
 * Every failure is classified, because what the caller may do next depends on it:
 *
 *  - `unavailable`: the server refused before signing or sending anything.
 *    Sponsorship is not available, for any reason, and the reason is not revealed.
 *    Cash-out may then offer the contributor's own wallet as an explicit choice.
 *  - `pending` / `unknown`: a sponsored transaction may be on the network. Nothing
 *    may be retried with a different fee payer, or the same value could move twice.
 *  - `failed`: the sponsored transaction expired or failed on-chain; its fee was
 *    the Gas Tank's and nothing moved.
 *  - `not_eligible` / `rejected`: a specific refusal that has its own message.
 */
import {
  CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE,
  describeContributorSponsoredError,
  describeGasTankError,
  isNeutralSponsorshipCode
} from "./gas-tank-error-messages";
import { describeClientError } from "./client-error-message";
import { unwrapPlanFailure } from "./transaction-plan-outcome";

export type SponsoredRelayFailure =
  | "unavailable"
  | "not_eligible"
  | "pending"
  | "unknown"
  | "failed"
  | "rejected";

export class SponsoredRelayError extends Error {
  readonly kind: SponsoredRelayFailure;
  readonly code: string | null;
  readonly httpStatus: number | null;

  constructor(
    kind: SponsoredRelayFailure,
    message: string,
    code: string | null = null,
    httpStatus: number | null = null,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SponsoredRelayError";
    this.kind = kind;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type SponsorshipPolicy = {
  feePayerAddress: string;
  mintAddress: string;
};

type RelayBody = {
  error?: unknown;
  signature?: unknown;
  status?: unknown;
  feePayerAddress?: unknown;
  mintAddress?: unknown;
};

const NOT_ELIGIBLE_CODES = new Set([
  "confidential_account_close_not_eligible",
  "contributor_confidential_account_not_ready"
]);

const PENDING_CODES = new Set([
  "sponsored_relay_pending",
  "sponsored_relay_conflict",
  "confidential_setup_sponsorship_pending",
  "confidential_setup_sponsorship_conflict"
]);

const FAILED_CODES = new Set([
  "sponsored_relay_blockhash_expired",
  "sponsored_relay_transaction_failed",
  "confidential_setup_blockhash_expired",
  "confidential_setup_transaction_failed"
]);

/** The relay could not tell the caller whether anything was sent. */
const OUTCOME_UNKNOWN_CODES = new Set([
  "sponsored_relay_unavailable",
  "confidential_setup_sponsorship_unavailable"
]);

function readCode(body: RelayBody | null): string | null {
  return typeof body?.error === "string" ? body.error : null;
}

function unavailable(code: string | null, httpStatus: number | null): SponsoredRelayError {
  return new SponsoredRelayError(
    "unavailable",
    CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE,
    code,
    httpStatus
  );
}

/** A refusal to the readiness check, which runs before anything is signed. */
function classifyPreflightRefusal(code: string | null, httpStatus: number): SponsoredRelayError {
  if (isNeutralSponsorshipCode(code)) return unavailable(code, httpStatus);
  if (code && NOT_ELIGIBLE_CODES.has(code)) {
    return new SponsoredRelayError(
      "not_eligible",
      describeContributorSponsoredError(code, httpStatus),
      code,
      httpStatus
    );
  }
  // The check itself failed. Nothing was signed, so sponsorship is simply not available.
  if (httpStatus >= 500 || (code !== null && OUTCOME_UNKNOWN_CODES.has(code))) {
    return unavailable(code, httpStatus);
  }
  return new SponsoredRelayError(
    "rejected",
    describeContributorSponsoredError(code, httpStatus),
    code,
    httpStatus
  );
}

/** A refusal to a submitted transaction: it may or may not have reached the network. */
function classifySubmissionFailure(
  body: RelayBody | null,
  httpStatus: number
): SponsoredRelayError {
  const code = readCode(body);
  if (isNeutralSponsorshipCode(code)) return unavailable(code, httpStatus);
  if (httpStatus === 202 || (code !== null && PENDING_CODES.has(code))) {
    return new SponsoredRelayError(
      "pending",
      describeContributorSponsoredError(code ?? "sponsored_relay_pending", httpStatus),
      code ?? "sponsored_relay_pending",
      httpStatus
    );
  }
  if (code !== null && FAILED_CODES.has(code)) {
    return new SponsoredRelayError(
      "failed",
      describeContributorSponsoredError(code, httpStatus),
      code,
      httpStatus
    );
  }
  if (code !== null && NOT_ELIGIBLE_CODES.has(code)) {
    return new SponsoredRelayError(
      "not_eligible",
      describeContributorSponsoredError(code, httpStatus),
      code,
      httpStatus
    );
  }
  if (code === null || httpStatus >= 500 || OUTCOME_UNKNOWN_CODES.has(code)) {
    return new SponsoredRelayError(
      "unknown",
      code === null
        ? "The sponsored transaction could not be reconciled. Refresh and check its status before trying again."
        : describeContributorSponsoredError(code, httpStatus),
      code,
      httpStatus
    );
  }
  return new SponsoredRelayError(
    "rejected",
    describeContributorSponsoredError(code, httpStatus),
    code,
    httpStatus
  );
}

/**
 * Asks the server whether the workspace Gas Tank can pay for this contributor
 * action. Resolves with the fee payer to build the transaction around, and
 * otherwise throws a {@link SponsoredRelayError}.
 */
export async function requestSponsorshipPolicy(
  url: string,
  expectedMintAddress: string,
  fetchImpl: typeof fetch = fetch
): Promise<SponsorshipPolicy> {
  let response: Response;
  try {
    response = await fetchImpl(url, { credentials: "same-origin", cache: "no-store" });
  } catch (cause) {
    throw new SponsoredRelayError("unknown", describeGasTankError(undefined), null, null, { cause });
  }
  const body = await response.json().catch(() => null) as RelayBody | null;
  if (!response.ok) throw classifyPreflightRefusal(readCode(body), response.status);
  if (typeof body?.feePayerAddress !== "string" || body.mintAddress !== expectedMintAddress) {
    // An answer that does not describe this mint is not a usable policy.
    throw unavailable(null, response.status);
  }
  return { feePayerAddress: body.feePayerAddress, mintAddress: body.mintAddress };
}

/**
 * Sends one partially signed transaction to the relay, waits until the network
 * finalizes it, then asks the relay to confirm that final state. Resolves with
 * the finalized signature only when the relay reports `finalized`.
 */
export async function submitSponsoredTransaction(input: {
  relayUrl: string;
  transactionBase64: string;
  /**
   * One random key per cash-out plan, sent with every transaction of that plan so the server can
   * tie the temporary proof accounts and the withdrawal to one durable operation.
   */
  operationKey?: string;
  waitForFinality: (signature: string) => Promise<void>;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const send = async () => {
    let response: Response;
    try {
      response = await (input.fetchImpl ?? fetch)(input.relayUrl, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          input.operationKey
            ? { transactionBase64: input.transactionBase64, operationKey: input.operationKey }
            : { transactionBase64: input.transactionBase64 }
        )
      });
    } catch (cause) {
      throw new SponsoredRelayError(
        "unknown",
        "Paylore could not be reached after the sponsored transaction was sent. Refresh and check its status before trying again.",
        null,
        null,
        { cause }
      );
    }
    const body = await response.json().catch(() => null) as RelayBody | null;
    return { response, body };
  };

  let { response, body } = await send();
  let accepted = false;
  if ((response.ok || response.status === 202) && typeof body?.signature === "string") {
    accepted = true;
    await input.waitForFinality(body.signature);
    ({ response, body } = await send());
  }
  if (response.ok && typeof body?.signature === "string" && body.status === "finalized") {
    return body.signature;
  }
  const failure = classifySubmissionFailure(body, response.status);
  // Once the relay has accepted the transaction it may be on the network, so a later
  // refusal cannot mean "nothing was sent" and must never let another payer be offered.
  if (accepted && failure.kind === "unavailable") {
    throw new SponsoredRelayError(
      "unknown",
      "The sponsored transaction was sent, but Paylore could not confirm it right now. Refresh and check its status before trying again.",
      failure.code,
      failure.httpStatus
    );
  }
  throw failure;
}

/** A fresh random key for one cash-out plan: 48 hex characters from the platform's secure random source. */
export function newSponsoredOperationKey(random: Pick<Crypto, "getRandomValues"> = globalThis.crypto): string {
  const bytes = new Uint8Array(24);
  random.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The message for a failed sponsored action. A contributor who cannot be
 * sponsored always reads the same sentence, exactly, because the reason is
 * workspace administration information.
 */
export function describeSponsoredFlowError(
  thrown: unknown,
  operation: string,
  fallback: string
): string {
  // A plan executor hands back its own wrapper, which is never a SponsoredRelayError.
  const error = unwrapPlanFailure(thrown);
  if (error instanceof SponsoredRelayError && error.kind === "unavailable") {
    return CONTRIBUTOR_SPONSORSHIP_UNAVAILABLE_MESSAGE;
  }
  return describeClientError(error, operation, fallback);
}

/** True when the server refused before signing or sending anything for lack of sponsorship. */
export function isSponsorshipUnavailable(thrown: unknown): boolean {
  const error = unwrapPlanFailure(thrown);
  return error instanceof SponsoredRelayError && error.kind === "unavailable";
}

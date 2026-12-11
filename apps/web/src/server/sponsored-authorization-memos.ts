/**
 * The memo that carries the contributor's own authorization on a Gas-Tank-paid
 * transaction. The browser adds it and the relay allowlist requires exactly one,
 * so both import the text from here. It names the family and holds no amount,
 * address or secret.
 */
export const SPL_MEMO_PROGRAM_ADDRESS = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

export const CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO =
  "Paylore confidential-account closure authorization";

export const CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO =
  "Paylore confidential cash-out authorization";

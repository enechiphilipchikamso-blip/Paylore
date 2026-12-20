import {
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder
} from "@solana/kit";

export const SPONSORED_TRANSACTION_CHANGED =
  "The wallet changed the sponsored transaction after authorization. No transaction was submitted.";

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * Checks what the wallet signed against what Paylore asked it to sign.
 *
 * A Gas-Tank-paid transaction reaches the wallet with no signature on it, because the
 * Gas Tank signs only after the relay has checked it. Wallets such as Solflare treat
 * an unsigned transaction as theirs to refresh and replace its recent blockhash when
 * their own RPC node does not know it. That changes nothing the transaction does,
 * and the contributor's signature covers the new blockhash, which the relay verifies
 * before the Gas Tank signs. Any other change (fee payer, accounts, instructions,
 * version) is refused.
 *
 * Returns true when the wallet only replaced the blockhash.
 */
export function assertWalletKeptSponsoredMessage(
  requestedMessageBytes: Uint8Array,
  signedMessageBytes: Uint8Array
): boolean {
  if (sameBytes(requestedMessageBytes, signedMessageBytes)) return false;
  let requested;
  let signed;
  try {
    const decoder = getCompiledTransactionMessageDecoder();
    requested = decoder.decode(requestedMessageBytes);
    signed = decoder.decode(signedMessageBytes);
  } catch {
    throw new Error(SPONSORED_TRANSACTION_CHANGED);
  }
  const signedWithRequestedLifetime = Uint8Array.from(
    getCompiledTransactionMessageEncoder().encode({
      ...signed,
      lifetimeToken: requested.lifetimeToken
    })
  );
  if (!sameBytes(signedWithRequestedLifetime, requestedMessageBytes)) {
    throw new Error(SPONSORED_TRANSACTION_CHANGED);
  }
  return true;
}

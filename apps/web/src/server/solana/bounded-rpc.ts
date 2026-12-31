import "server-only";

import { createSolanaRpc } from "@solana/kit";

/**
 * The longest the server waits for one Solana RPC call, the same limit
 * `readSolanaRpc` puts on its provider calls.
 *
 * A request that talks to Solana runs on a function with a hard 60 second limit, and
 * its waits are bounded by a deadline (`request-finality-budget.ts`). A deadline is
 * only read between calls, so one call that never answers would hold the request past
 * it until the platform killed the request: no typed answer, no `finally` cleanup, and
 * a signature that was never recorded. A call that is abandoned after this long throws
 * instead. Every wait loop already treats a thrown poll as "ask again", and a send that
 * fails after the signature is known is reconciled by that signature, so the request
 * gets back to its own deadline and answers on its own terms.
 */
export const SERVER_RPC_CALL_TIMEOUT_MS = 10_000;

type SendOptions = { abortSignal?: AbortSignal };

function boundedSignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

/** A pending request whose `send` gives up after `timeoutMs`; everything else passes through. */
function boundPendingRequest<T extends object>(request: T, timeoutMs: number): T {
  return new Proxy(request, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (property !== "send" || typeof value !== "function") return value;
      return (options?: SendOptions) => value.call(target, {
        ...options,
        // The caller's own signal still cancels the call; the limit only adds to it.
        abortSignal: boundedSignal(options?.abortSignal, timeoutMs)
      });
    }
  });
}

/**
 * Gives every request made through a kit RPC client a time limit. Each call is a
 * `rpc.method(...)` that returns a pending request with a `send({ abortSignal })`, and
 * that is all this relies on. Passing the result to kit helpers (`fetchEncodedAccount`,
 * instruction planners, plan executors) works as before: they send through it.
 */
export function withRpcCallTimeout<T extends object>(
  rpc: T,
  timeoutMs: number = SERVER_RPC_CALL_TIMEOUT_MS
): T {
  return new Proxy(rpc, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof property === "symbol" || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const pending: unknown = value.apply(target, args);
        return pending !== null && typeof pending === "object"
          ? boundPendingRequest(pending, timeoutMs)
          : pending;
      };
    }
  });
}

/** The RPC client every server flow uses: kit's client with a time limit on each call. */
export function createServerSolanaRpc(url: string): ReturnType<typeof createSolanaRpc> {
  return withRpcCallTimeout(createSolanaRpc(url));
}

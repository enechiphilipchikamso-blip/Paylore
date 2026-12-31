import { describe, expect, it, vi } from "vitest";

const kit = vi.hoisted(() => ({ createSolanaRpc: vi.fn() }));
vi.mock("@solana/kit", () => kit);

import {
  createServerSolanaRpc,
  SERVER_RPC_CALL_TIMEOUT_MS,
  withRpcCallTimeout
} from "./bounded-rpc";

type SendOptions = { abortSignal?: AbortSignal } | undefined;

/** A client shaped like kit's: `rpc.method(...args)` returns `{ send(options) }`. */
function fakeRpc(send: (method: string, args: unknown[], options: SendOptions) => Promise<unknown>) {
  type Pending = { send: (options?: SendOptions) => Promise<unknown>; reactiveStore: () => string };
  return new Proxy({} as Record<string, (...args: unknown[]) => Pending>, {
    get: (_target, property) => {
      if (typeof property === "symbol" || property === "then") return undefined;
      return (...args: unknown[]) => ({
        send: (options?: SendOptions) => send(property, args, options),
        reactiveStore: () => "store"
      });
    }
  });
}

/** Never answers; only a signal can end it. */
function hangsUntilAborted(options: SendOptions): Promise<never> {
  return new Promise((_resolve, reject) => {
    options?.abortSignal?.addEventListener("abort", () => reject(options.abortSignal!.reason), { once: true });
  });
}

describe("server RPC call limit", () => {
  it("is ten seconds, the limit readSolanaRpc already puts on provider calls", () => {
    expect(SERVER_RPC_CALL_TIMEOUT_MS).toBe(10_000);
  });

  it("abandons a call that never answers, so the caller can get back to its own deadline", async () => {
    const rpc = withRpcCallTimeout(fakeRpc((_method, _args, options) => hangsUntilAborted(options)), 30);
    const startedAt = Date.now();
    await expect(rpc.getSignatureStatuses(["sig"]).send()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("returns the answer of a call that finishes in time, with the same method and arguments", async () => {
    const seen: Array<[string, unknown[]]> = [];
    const rpc = withRpcCallTimeout(fakeRpc(async (method, args) => {
      seen.push([method, args]);
      return { value: [{ confirmationStatus: "finalized" }] };
    }), 5_000);

    await expect(rpc.getSignatureStatuses(["sig"], { searchTransactionHistory: true }).send())
      .resolves.toEqual({ value: [{ confirmationStatus: "finalized" }] });
    expect(seen).toEqual([["getSignatureStatuses", [["sig"], { searchTransactionHistory: true }]]]);
  });

  it("keeps the caller's own cancellation: an abort from the caller still ends the call at once", async () => {
    const rpc = withRpcCallTimeout(fakeRpc((_method, _args, options) => hangsUntilAborted(options)), 60_000);
    const caller = new AbortController();
    const call = rpc.getAccountInfo("addr").send({ abortSignal: caller.signal });
    caller.abort(new Error("caller gave up"));
    await expect(call).rejects.toThrow("caller gave up");
  });

  it("passes the other send options through unchanged", async () => {
    let received: SendOptions & { extra?: string };
    const rpc = withRpcCallTimeout(fakeRpc(async (_method, _args, options) => {
      received = options as SendOptions & { extra?: string };
      return "ok";
    }), 5_000);
    await rpc.getSlot().send({ extra: "kept" } as never);
    expect(received!.extra).toBe("kept");
    expect(received!.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("leaves everything else on a pending request, and the client itself, as it was", async () => {
    const rpc = withRpcCallTimeout(fakeRpc(async () => "ok"), 5_000);
    expect(rpc.getSlot().reactiveStore()).toBe("store");
    // Awaiting a client must not treat it as a promise.
    await expect(Promise.resolve(rpc)).resolves.toBe(rpc);
  });

  it("createServerSolanaRpc bounds a client built by kit's createSolanaRpc for the given url", async () => {
    kit.createSolanaRpc.mockReturnValueOnce(fakeRpc(async () => "slot"));
    const rpc = createServerSolanaRpc("https://rpc.example.test");
    expect(kit.createSolanaRpc).toHaveBeenCalledWith("https://rpc.example.test");

    const options: SendOptions[] = [];
    kit.createSolanaRpc.mockReturnValueOnce(fakeRpc(async (_method, _args, sendOptions) => {
      options.push(sendOptions);
      return "slot";
    }));
    await createServerSolanaRpc("https://rpc.example.test").getSlot().send();
    expect(options[0]?.abortSignal).toBeInstanceOf(AbortSignal);
    await expect(rpc.getSlot().send()).resolves.toBe("slot");
  });
});

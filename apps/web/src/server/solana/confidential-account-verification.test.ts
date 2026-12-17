import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findAssociatedTokenPda,
  TOKEN_2022_PROGRAM_ADDRESS
} from "@solana-program/token-2022";
import { address, getBase58Decoder } from "@solana/kit";
import { readSolanaRpc } from "./rpc";
import {
  CLOSE_RECONCILIATION_BUDGET_MS,
  ConfidentialAccountVerificationError,
  reconcileConfidentialAccountClose,
  verifyConfidentialAccountSetup,
  type ConfidentialAccountChainRead
} from "./confidential-account-verification";

vi.mock("./rpc", () => ({
  readSolanaRpc: vi.fn()
}));
vi.mock("server-only", () => ({}));

const walletAddress = address("11111111111111111111111111111111");
const mintAddress = address("Vote111111111111111111111111111111111111111");
const gasTankAddress = "Config1111111111111111111111111111111111111";
const proofContextAddress = "SysvarC1ock11111111111111111111111111111111";
const signature = "5".repeat(64);

async function expectedAccount() {
  const [tokenAccount] = await findAssociatedTokenPda({
    owner: walletAddress,
    mint: mintAddress,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  return tokenAccount;
}

type RawInstruction = { accounts: string[]; data: number[] };

/** ConfigureAccount: [token account, mint, proof context, owner]. */
function configureInstruction(
  tokenAccount: string,
  options: { mint?: string; owner?: string } = {}
): RawInstruction {
  return {
    accounts: [tokenAccount, options.mint ?? mintAddress, proofContextAddress, options.owner ?? walletAddress],
    // ConfidentialTransferExtension (27), ConfigureAccount (2), then the decryptable
    // zero balance (36 bytes), the pending credit counter (8) and the proof offset (1).
    data: [27, 2, ...new Array<number>(45).fill(0)]
  };
}

/** CloseAccount: [token account, destination, owner]. */
function closeInstruction(
  tokenAccount: string,
  destination: string = walletAddress,
  authority: string = walletAddress
): RawInstruction {
  return { accounts: [tokenAccount, destination, authority], data: [9] };
}

/**
 * A `getTransaction` response requested with `encoding: "json"`: account keys are
 * strings, instructions reference them by index and carry base58 `data`, and the
 * signers are the first `numRequiredSignatures` keys.
 */
function finalizedTransaction(
  instruction: RawInstruction,
  options: {
    walletSigns?: boolean;
    err?: unknown;
    feePayer?: string;
    signature?: string;
    blockTime?: number | null;
  } = {}
) {
  const keys = [...new Set<string>([
    ...(options.feePayer ? [options.feePayer] : options.walletSigns === false ? [gasTankAddress] : []),
    walletAddress,
    ...instruction.accounts,
    TOKEN_2022_PROGRAM_ADDRESS
  ])];
  const index = (key: string) => keys.indexOf(key);
  return {
    slot: 42,
    blockTime: options.blockTime === undefined ? 1_760_000_000 : options.blockTime,
    meta: { err: options.err ?? null, loadedAddresses: { writable: [], readonly: [] } },
    transaction: {
      signatures: [options.signature ?? signature],
      message: {
        header: {
          // A separate fee payer and the wallet both sign; otherwise one signer.
          numRequiredSignatures: options.feePayer ? 2 : 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 1
        },
        accountKeys: keys,
        instructions: [{
          programIdIndex: index(TOKEN_2022_PROGRAM_ADDRESS),
          accounts: instruction.accounts.map(index),
          data: getBase58Decoder().decode(Uint8Array.from(instruction.data)),
          stackHeight: null
        }]
      }
    }
  };
}

const readyAccount = (info: Record<string, unknown>) => ({
  value: { owner: TOKEN_2022_PROGRAM_ADDRESS, data: { program: "spl-token-2022", parsed: { type: "account", info } } }
});
const readyInfo = {
  owner: walletAddress,
  mint: mintAddress,
  extensions: [
    { extension: "immutableOwner" },
    { extension: "confidentialTransferAccount", state: { approved: true, allowConfidentialCredits: true } }
  ]
};

afterEach(() => {
  vi.resetAllMocks();
});

describe("confidential account transaction verification", () => {
  it("accepts finalized setup only for the owner's derived Token-2022 account", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(finalizedTransaction(configureInstruction(tokenAccount)))
      .mockResolvedValueOnce(readyAccount(readyInfo));

    await expect(verifyConfidentialAccountSetup({
      signature,
      walletAddress,
      mintAddress
    })).resolves.toBe(tokenAccount);
    // The verifier must read raw accounts and data. A jsonParsed response names the
    // configure instruction's fields `account` and `owner`, depends on the node's
    // parser version, and has no `parsed` object when the node cannot decode it.
    expect(vi.mocked(readSolanaRpc).mock.calls[0]).toEqual([
      "getTransaction",
      [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }]
    ]);
  });

  it("rejects missing or failed finalized transaction evidence", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc).mockResolvedValue(null);
    await expect(verifyConfidentialAccountSetup({
      signature,
      walletAddress,
      mintAddress
    })).rejects.toThrow("not finalized successfully");

    vi.mocked(readSolanaRpc).mockResolvedValue(
      finalizedTransaction(configureInstruction(tokenAccount), { err: { InstructionError: [0, "Custom"] } })
    );
    await expect(verifyConfidentialAccountSetup({
      signature,
      walletAddress,
      mintAddress
    })).rejects.toThrow("not finalized successfully");

    vi.mocked(readSolanaRpc).mockResolvedValue(
      finalizedTransaction(configureInstruction(walletAddress))
    );
    await expect(verifyConfidentialAccountSetup({
      signature,
      walletAddress,
      mintAddress
    })).rejects.toThrow("does not configure");
  });

  it.each([
    { label: "another mint", options: { mint: walletAddress } },
    { label: "another owner", options: { owner: mintAddress } },
    { label: "an owner that did not sign", options: {}, transaction: { walletSigns: false } }
  ])("rejects a setup instruction for $label", async ({ options, transaction }) => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc).mockResolvedValue(
      finalizedTransaction(configureInstruction(tokenAccount, options), transaction)
    );
    await expect(verifyConfidentialAccountSetup({ signature, walletAddress, mintAddress }))
      .rejects.toMatchObject({ code: "confidential_account_not_ready" });
  });

  it.each([
    { label: "another owner", info: { ...readyInfo, owner: mintAddress } },
    { label: "another mint", info: { ...readyInfo, mint: walletAddress } },
    { label: "missing confidential extension", info: { ...readyInfo, extensions: [{ extension: "immutableOwner" }] } },
    { label: "missing immutable owner extension", info: { ...readyInfo, extensions: [readyInfo.extensions[1]] } },
    { label: "unapproved extension", info: { ...readyInfo, extensions: [readyInfo.extensions[0], { extension: "confidentialTransferAccount", state: { approved: false, allowConfidentialCredits: true } }] } },
    { label: "disabled confidential credits", info: { ...readyInfo, extensions: [readyInfo.extensions[0], { extension: "confidentialTransferAccount", state: { approved: true, allowConfidentialCredits: false } }] } }
  ])("rejects a finalized account that is not ready: $label", async ({ info }) => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(finalizedTransaction(configureInstruction(tokenAccount)))
      .mockResolvedValueOnce(readyAccount(info));
    await expect(verifyConfidentialAccountSetup({ signature, walletAddress, mintAddress }))
      .rejects.toMatchObject({ code: "confidential_account_not_ready" });
  });

  it("rejects setup when the derived Token-2022 account is absent", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(finalizedTransaction(configureInstruction(tokenAccount)))
      .mockResolvedValueOnce({ value: null });

    await expect(verifyConfidentialAccountSetup({
      signature,
      walletAddress,
      mintAddress
    })).rejects.toMatchObject({ code: "confidential_account_not_ready" });
  });

  it("raises a typed error callers can map to a rejection", () => {
    expect(new ConfidentialAccountVerificationError("confidential_account_not_ready").code)
      .toBe("confidential_account_not_ready");
  });
});

type HistoryEntry = { signature: string; err?: unknown };

/** A signature that is unique per index, for tests that need several distinct transactions. */
function signatureOf(index: number): string {
  return String(index).padStart(64, "1");
}

const historyEntry = ({ signature: entrySignature, err }: HistoryEntry) => ({
  signature: entrySignature,
  slot: 40,
  err: err ?? null,
  memo: null,
  blockTime: 1_760_000_000,
  confirmationStatus: "finalized"
});

/**
 * A fake finalized chain: the token account's state, its signature history (pages, newest first)
 * and the transactions by signature. A signature with no transaction reads as `null`, which is
 * what a node that has not indexed it yet returns.
 */
function fakeChain(options: {
  account?: unknown;
  pages?: HistoryEntry[][];
  transactions?: Record<string, unknown>;
  failMethod?: string;
}) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const read = (async (method: string, params: readonly unknown[] = []) => {
    calls.push({ method, params: [...params] });
    if (options.failMethod === method) {
      throw new Error("provider-private-detail https://rpc.example/?api-key=SECRET");
    }
    if (method === "getAccountInfo") return "account" in options ? options.account : { value: null };
    if (method === "getSignaturesForAddress") {
      const pages = options.pages ?? [[]];
      const { before } = params[1] as { before?: string };
      if (!before) return (pages[0] ?? []).map(historyEntry);
      const index = pages.findIndex((page) => page.at(-1)?.signature === before);
      return ((index >= 0 ? pages[index + 1] : undefined) ?? []).map(historyEntry);
    }
    if (method === "getTransaction") return options.transactions?.[params[0] as string] ?? null;
    throw new Error(`unexpected RPC method ${method}`);
  }) as ConfidentialAccountChainRead;
  return { read, calls };
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const absentAccount = { context: { slot: 100 }, value: null };
const openAccount = { context: { slot: 100 }, value: { owner: TOKEN_2022_PROGRAM_ADDRESS, lamports: 2_039_280, data: ["", "base64"] } };

describe("confidential account close reconciliation", () => {
  async function input(overrides: { stored?: string; hintSignature?: string | null } = {}) {
    const tokenAccount = await expectedAccount();
    return {
      tokenAccount,
      request: {
        walletAddress,
        mintAddress,
        storedTokenAccountAddress: overrides.stored ?? tokenAccount,
        hintSignature: overrides.hintSignature ?? null
      }
    };
  }

  it("verifies a close the contributor paid for with their own SOL and records who paid", async () => {
    const { tokenAccount, request } = await input();
    const closeSignature = signatureOf(7);
    const { read, calls } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: closeSignature }, { signature: signatureOf(3) }]],
      transactions: {
        // Fee payer and owner are the same wallet: a legacy close on the contributor's own SOL.
        [closeSignature]: finalizedTransaction(closeInstruction(tokenAccount), { signature: closeSignature })
      }
    });

    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "closed_verified",
      evidence: {
        signature: closeSignature,
        tokenAccountAddress: tokenAccount,
        feePayerAddress: walletAddress,
        rentDestinationAddress: walletAddress,
        closedAt: new Date(1_760_000_000 * 1000)
      }
    });
    // Evidence is read at finalized commitment, from the raw `json` encoding, never `jsonParsed`.
    expect(calls[0]).toEqual({
      method: "getAccountInfo",
      params: [tokenAccount, { commitment: "finalized", encoding: "base64", dataSlice: { offset: 0, length: 0 } }]
    });
    expect(calls[1]).toEqual({
      method: "getSignaturesForAddress",
      params: [tokenAccount, { commitment: "finalized", limit: 100 }]
    });
    expect(calls[2]).toEqual({
      method: "getTransaction",
      params: [closeSignature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }]
    });
  });

  it("also verifies a Gas-Tank-sponsored close and records the Gas Tank as the payer", async () => {
    const { tokenAccount, request } = await input();
    const closeSignature = signatureOf(9);
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: closeSignature }]],
      transactions: {
        [closeSignature]: finalizedTransaction(closeInstruction(tokenAccount), {
          feePayer: gasTankAddress, signature: closeSignature
        })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toMatchObject({
      status: "closed_verified",
      evidence: { signature: closeSignature, feePayerAddress: gasTankAddress, rentDestinationAddress: walletAddress }
    });
  });

  it("verifies a supplied signature without scanning the account history", async () => {
    const { tokenAccount, request } = await input({ hintSignature: signatureOf(5) });
    const { read, calls } = fakeChain({
      account: absentAccount,
      transactions: {
        [signatureOf(5)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(5) })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toMatchObject({
      status: "closed_verified", evidence: { signature: signatureOf(5) }
    });
    expect(calls.map((call) => call.method)).toEqual(["getAccountInfo", "getTransaction"]);
  });

  it("ignores a supplied signature that is not the close and finds the real one in the history", async () => {
    const { tokenAccount, request } = await input({ hintSignature: signatureOf(5) });
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(8) }, { signature: signatureOf(5) }]],
      transactions: {
        // The hint closes some other account; the history holds the real close.
        [signatureOf(5)]: finalizedTransaction(closeInstruction(mintAddress), { signature: signatureOf(5) }),
        [signatureOf(8)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(8) })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toMatchObject({
      status: "closed_verified", evidence: { signature: signatureOf(8) }
    });
  });

  it("reports an account that still exists as open without reading any history", async () => {
    const { request } = await input({ hintSignature: signatureOf(5) });
    const { read, calls } = fakeChain({ account: openAccount });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({ status: "open" });
    expect(calls.map((call) => call.method)).toEqual(["getAccountInfo"]);
  });

  it("does not treat a missing account alone as a verified close", async () => {
    const { request } = await input();
    const { read } = fakeChain({ account: absentAccount, pages: [[]] });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "reconciliation_required", reason: "close_transaction_not_found"
    });
  });

  it("treats a re-funded system account at the address as the token account being gone", async () => {
    const { tokenAccount, request } = await input();
    const closeSignature = signatureOf(2);
    const { read } = fakeChain({
      account: { value: { owner: SYSTEM_PROGRAM, lamports: 890_880, data: ["", "base64"] } },
      pages: [[{ signature: signatureOf(4) }, { signature: closeSignature }]],
      transactions: {
        [signatureOf(4)]: finalizedTransaction(
          { accounts: [walletAddress, tokenAccount], data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] },
          { signature: signatureOf(4) }
        ),
        [closeSignature]: finalizedTransaction(closeInstruction(tokenAccount), { signature: closeSignature })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toMatchObject({
      status: "closed_verified", evidence: { signature: closeSignature }
    });
  });

  it("holds an account owned by an unexpected program for manual review", async () => {
    const { request } = await input();
    const { read } = fakeChain({ account: { value: { owner: mintAddress, lamports: 1 } } });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "manual_review", reason: "account_owned_by_unexpected_program"
    });
  });

  it("treats an unreadable account response as retryable, not as closed", async () => {
    const { request } = await input();
    for (const account of [{ context: { slot: 1 } }, { value: "nope" }, { value: { lamports: 1 } }, null]) {
      const { read } = fakeChain({ account });
      await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
        status: "reconciliation_required", reason: "account_state_unreadable"
      });
    }
  });

  it("refuses to look for evidence when the recorded account is not the owner's derived account", async () => {
    const { request } = await input({ stored: mintAddress });
    const { read, calls } = fakeChain({ account: absentAccount });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "manual_review", reason: "stored_account_mismatch"
    });
    expect(calls).toHaveLength(0);
  });

  it("does not accept a close of another account", async () => {
    const { request } = await input();
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(6) }]],
      transactions: {
        [signatureOf(6)]: finalizedTransaction(closeInstruction(mintAddress), { signature: signatureOf(6) })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "reconciliation_required", reason: "close_transaction_not_found"
    });
  });

  it("holds a close signed by someone other than the owner's wallet for manual review", async () => {
    const { tokenAccount, request } = await input();
    for (const [label, instruction, options] of [
      ["another authority", closeInstruction(tokenAccount, walletAddress, mintAddress), {}],
      ["the wallet did not sign", closeInstruction(tokenAccount), { walletSigns: false }]
    ] as const) {
      const { read } = fakeChain({
        account: absentAccount,
        pages: [[{ signature: signatureOf(6) }]],
        transactions: { [signatureOf(6)]: finalizedTransaction(instruction, { signature: signatureOf(6), ...options }) }
      });
      await expect(reconcileConfidentialAccountClose(request, { read }), label).resolves.toEqual({
        status: "manual_review", reason: "close_authority_mismatch"
      });
    }
  });

  it("holds a close whose rent went somewhere other than the owner's wallet for manual review", async () => {
    const { tokenAccount, request } = await input();
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(6) }]],
      transactions: {
        [signatureOf(6)]: finalizedTransaction(closeInstruction(tokenAccount, mintAddress), { signature: signatureOf(6) })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "manual_review", reason: "close_rent_destination_mismatch"
    });
  });

  it("lets the newest close of the account decide, not an older valid one", async () => {
    const { tokenAccount, request } = await input();
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(9) }, { signature: signatureOf(2) }]],
      transactions: {
        [signatureOf(9)]: finalizedTransaction(closeInstruction(tokenAccount, mintAddress), { signature: signatureOf(9) }),
        [signatureOf(2)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(2) })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "manual_review", reason: "close_rent_destination_mismatch"
    });
  });

  it("never counts a failed close as evidence", async () => {
    const { tokenAccount, request } = await input();
    const failedInHistory = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(6), err: { InstructionError: [0, "Custom"] } }]],
      transactions: { [signatureOf(6)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(6) }) }
    });
    await expect(reconcileConfidentialAccountClose(request, { read: failedInHistory.read })).resolves.toEqual({
      status: "reconciliation_required", reason: "close_transaction_not_found"
    });
    // Not even fetched: the history already says it failed.
    expect(failedInHistory.calls.some((call) => call.method === "getTransaction")).toBe(false);

    const failedTransaction = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(6) }]],
      transactions: {
        [signatureOf(6)]: finalizedTransaction(closeInstruction(tokenAccount), {
          signature: signatureOf(6), err: { InstructionError: [0, "Custom"] }
        })
      }
    });
    await expect(reconcileConfidentialAccountClose(request, { read: failedTransaction.read })).resolves.toEqual({
      status: "reconciliation_required", reason: "close_transaction_not_found"
    });
  });

  it("treats a transaction the node has not indexed yet as incomplete evidence (provider lag)", async () => {
    const { request } = await input();
    const { read } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(6) }]],
      transactions: {}
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "reconciliation_required", reason: "history_scan_incomplete"
    });
  });

  it("treats a malformed history page as incomplete evidence", async () => {
    const { request } = await input();
    for (const entry of [{ signature: 5 }, { signature: "x" }, "nope"] as unknown[]) {
      const read = (async (method: string) =>
        method === "getAccountInfo" ? absentAccount : [entry]) as ConfidentialAccountChainRead;
      await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
        status: "reconciliation_required", reason: "history_scan_incomplete"
      });
    }
  });

  it("walks past unrelated transactions and pages to find the close", async () => {
    const { tokenAccount, request } = await input();
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ signature: signatureOf(1000 + index) }));
    const closeSignature = signatureOf(2000);
    const transactions: Record<string, unknown> = {
      [closeSignature]: finalizedTransaction(closeInstruction(tokenAccount), { signature: closeSignature })
    };
    for (const entry of firstPage.slice(0, 20)) {
      transactions[entry.signature] = finalizedTransaction(
        { accounts: [walletAddress, tokenAccount], data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] },
        { signature: entry.signature }
      );
    }
    const { read } = fakeChain({
      account: absentAccount,
      // The close is the 21st usable candidate, inside the bounded scan.
      pages: [[...firstPage.slice(0, 20), { signature: closeSignature }, ...firstPage.slice(21)]],
      transactions
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toMatchObject({
      status: "closed_verified", evidence: { signature: closeSignature }
    });
  });

  it("reports incomplete evidence when the close is not found within the bounded scan", async () => {
    const { tokenAccount, request } = await input();
    const page = (offset: number) => Array.from({ length: 100 }, (_, index) => ({ signature: signatureOf(offset + index) }));
    const transactions: Record<string, unknown> = {};
    for (const entry of [...page(1), ...page(1001), ...page(2001)]) {
      transactions[entry.signature] = finalizedTransaction(
        { accounts: [walletAddress, tokenAccount], data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] },
        { signature: entry.signature }
      );
    }
    const { read, calls } = fakeChain({
      account: absentAccount, pages: [page(1), page(1001), page(2001)], transactions
    });
    await expect(reconcileConfidentialAccountClose(request, { read })).resolves.toEqual({
      status: "reconciliation_required", reason: "history_scan_incomplete"
    });
    // Bounded: forty transactions at most, however much history there is.
    expect(calls.filter((call) => call.method === "getTransaction")).toHaveLength(40);
  });

  it("stops scanning once the wall-clock budget is spent", async () => {
    const { tokenAccount, request } = await input();
    let clock = 0;
    const now = () => clock;
    const { read, calls } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(1) }]],
      transactions: {
        [signatureOf(1)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(1) })
      }
    });
    const slowRead = (async (method: string, params?: readonly unknown[]) => {
      if (method === "getAccountInfo") clock += CLOSE_RECONCILIATION_BUDGET_MS + 1;
      return read(method, params);
    }) as ConfidentialAccountChainRead;
    await expect(reconcileConfidentialAccountClose(request, { read: slowRead, now })).resolves.toEqual({
      status: "reconciliation_required", reason: "history_scan_incomplete"
    });
    expect(calls.map((call) => call.method)).toEqual(["getAccountInfo"]);
  });

  it("reads each candidate once even when the hint also appears in the history", async () => {
    const { tokenAccount, request } = await input({ hintSignature: signatureOf(5) });
    const { read, calls } = fakeChain({
      account: absentAccount,
      pages: [[{ signature: signatureOf(5) }]],
      transactions: {
        [signatureOf(5)]: finalizedTransaction(closeInstruction(mintAddress), { signature: signatureOf(5) })
      }
    });
    await reconcileConfidentialAccountClose(request, { read });
    expect(calls.filter((call) => call.method === "getTransaction")).toHaveLength(1);
    void tokenAccount;
  });

  it.each(["getAccountInfo", "getSignaturesForAddress", "getTransaction"])(
    "reports an unreadable provider (%s) as unavailable without leaking its error",
    async (failMethod) => {
      const { tokenAccount, request } = await input();
      const { read } = fakeChain({
        account: absentAccount,
        pages: [[{ signature: signatureOf(6) }]],
        transactions: { [signatureOf(6)]: finalizedTransaction(closeInstruction(tokenAccount), { signature: signatureOf(6) }) },
        failMethod
      });
      const outcome = await reconcileConfidentialAccountClose(request, { read });
      expect(outcome).toEqual({ status: "unavailable" });
      expect(JSON.stringify(outcome)).not.toContain("SECRET");
    }
  );
});


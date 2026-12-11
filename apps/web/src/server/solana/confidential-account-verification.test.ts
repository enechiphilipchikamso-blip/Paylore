import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findAssociatedTokenPda,
  TOKEN_2022_PROGRAM_ADDRESS
} from "@solana-program/token-2022";
import { address, getBase58Decoder } from "@solana/kit";
import { readSolanaRpc } from "./rpc";
import {
  ConfidentialAccountVerificationError,
  verifyConfidentialAccountClose,
  verifyConfidentialAccountSetup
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
function closeInstruction(tokenAccount: string, destination: string = walletAddress): RawInstruction {
  return { accounts: [tokenAccount, destination, walletAddress], data: [9] };
}

/**
 * A `getTransaction` response requested with `encoding: "json"`: account keys are
 * strings, instructions reference them by index and carry base58 `data`, and the
 * signers are the first `numRequiredSignatures` keys.
 */
function finalizedTransaction(
  instruction: RawInstruction,
  options: { walletSigns?: boolean; err?: unknown; feePayer?: string } = {}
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
    meta: { err: options.err ?? null, loadedAddresses: { writable: [], readonly: [] } },
    transaction: {
      signatures: [signature],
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

  it("rejects a close transaction without finalized success evidence", async () => {
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(null);
    await expect(verifyConfidentialAccountClose({
      signature,
      walletAddress,
      mintAddress,
      requiredFeePayerAddress: gasTankAddress
    })).rejects.toThrow("not finalized successfully");
  });

  it("accepts an account close only when rent returns to its owner", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(finalizedTransaction(closeInstruction(tokenAccount), { feePayer: gasTankAddress }))
      .mockResolvedValueOnce({ value: null });
    await expect(verifyConfidentialAccountClose({
      signature,
      walletAddress,
      mintAddress,
      requiredFeePayerAddress: gasTankAddress
    })).resolves.toBe(tokenAccount);

    vi.mocked(readSolanaRpc).mockResolvedValue(
      finalizedTransaction(closeInstruction(tokenAccount, mintAddress), { feePayer: gasTankAddress })
    );
    await expect(verifyConfidentialAccountClose({
      signature,
      walletAddress,
      mintAddress,
      requiredFeePayerAddress: gasTankAddress
    })).rejects.toMatchObject({ code: "confidential_account_close_mismatch" });
  });

  it("rejects a close that targets another owner's derived token account", async () => {
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(
      finalizedTransaction(closeInstruction(mintAddress), { feePayer: gasTankAddress })
    );
    await expect(verifyConfidentialAccountClose({
      signature, walletAddress, mintAddress, requiredFeePayerAddress: gasTankAddress
    })).rejects.toMatchObject({ code: "confidential_account_close_mismatch" });
  });

  it("rejects close confirmation if the token account still exists on-chain", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(finalizedTransaction(closeInstruction(tokenAccount), { feePayer: gasTankAddress }))
      .mockResolvedValueOnce({
        value: { owner: TOKEN_2022_PROGRAM_ADDRESS }
      });

    await expect(verifyConfidentialAccountClose({
      signature,
      walletAddress,
      mintAddress,
      requiredFeePayerAddress: gasTankAddress
    })).rejects.toThrow("still exists");
  });

  it("does not accept a close the contributor paid for with their own wallet", async () => {
    // CloseAccount is Gas-Tank-only: the same instruction with the wallet as fee payer is refused
    // before the account is even looked up, so no own-SOL close can complete offboarding.
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(finalizedTransaction(closeInstruction(tokenAccount)));
    await expect(verifyConfidentialAccountClose({
      signature, walletAddress, mintAddress, requiredFeePayerAddress: gasTankAddress
    })).rejects.toMatchObject({ code: "confidential_account_close_not_sponsored" });
    expect(readSolanaRpc).toHaveBeenCalledTimes(1);
  });

  it("does not accept a close paid for by an address other than this workspace's Gas Tank", async () => {
    const tokenAccount = await expectedAccount();
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(
      finalizedTransaction(closeInstruction(tokenAccount), { feePayer: proofContextAddress })
    );
    await expect(verifyConfidentialAccountClose({
      signature, walletAddress, mintAddress, requiredFeePayerAddress: gasTankAddress
    })).rejects.toMatchObject({ code: "confidential_account_close_not_sponsored" });
  });

  it("raises a typed error callers can map to a rejection", () => {
    expect(new ConfidentialAccountVerificationError("confidential_account_not_ready").code)
      .toBe("confidential_account_not_ready");
  });
});

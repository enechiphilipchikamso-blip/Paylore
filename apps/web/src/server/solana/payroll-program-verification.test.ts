import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { readSolanaRpc } from "./rpc-configured";
import { PayrollClaimVerificationError } from "./payroll-claim-verification-error";
import {
  derivePayrollReserveTokenAccount,
  getFinalizedPayrollClaimState,
  verifyPayrollClaimTransaction,
  verifyPayrollRecoveryTransaction
} from "./payroll-program-verification";
import { parseCreateClaimInstruction } from "./webhook-policy";

vi.mock("./rpc-configured", () => ({
  readSolanaRpc: vi.fn()
}));
vi.mock("../config", () => ({
  loadPayloreConfig: () => ({
    PAYLORE_PAYROLL_PROGRAM_ID:
      "4zYM9ZjwbAz9jxQ2C69Z83n1s4wceCPk7VzDLKoUnT93"
  })
}));
vi.mock("server-only", () => ({}));

const programId = address("4zYM9ZjwbAz9jxQ2C69Z83n1s4wceCPk7VzDLKoUnT93");
const authorityAddress = "Vote111111111111111111111111111111111111111";
const contributorAddress = "11111111111111111111111111111111";
const workspaceId = "5f7bbaf7-21ab-4e62-95be-84f5d6bf6bb3";
const claimId = "01".repeat(32);
const commitment = "ab".repeat(32);
const amountCommitment = "ef".repeat(32);
const escrowTokenAccount = "So11111111111111111111111111111111111111112";
const reserveTokenAccount = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const reserveAuthorityAddress = "Stake11111111111111111111111111111111111111";
const gasTankAddress = "Config1111111111111111111111111111111111111";
const mintAddress = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const amountCommitmentContext = "SysvarC1ock11111111111111111111111111111111";
const amountCommitmentProof = ["cd".repeat(32)];
const amountCommitmentLeafIndex = 0;
const recoveryReasonCommitment = "cd".repeat(32);
const transactionSignature = "5".repeat(64);
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    const digit = Number(value % 58n);
    encoded = alphabet[digit] + encoded;
    value /= 58n;
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes += 1;
  return "1".repeat(zeroes) + encoded;
}

async function claimInstruction() {
  const workspaceSeed = createHash("sha256")
    .update(`paylore:workspace:v1:${workspaceId}`)
    .digest();
  const [workspace] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [
      new TextEncoder().encode("workspace"),
      getAddressEncoder().encode(address(authorityAddress)),
      workspaceSeed
    ]
  });
  const [claim, claimBump] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [
      new TextEncoder().encode("claim"),
      getAddressEncoder().encode(workspace),
      getAddressEncoder().encode(address(contributorAddress)),
      Buffer.from(claimId, "hex")
    ]
  });
  const discriminator = createHash("sha256")
    .update("global:create_claim")
    .digest()
    .subarray(0, 8);
  const data = Buffer.concat([
    discriminator,
    Buffer.from(claimId, "hex"),
    Buffer.from(commitment, "hex"),
    Buffer.from(amountCommitment, "hex"),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from(amountCommitmentProof[0]!, "hex"),
    Buffer.from(getAddressEncoder().encode(address(escrowTokenAccount)))
  ]);
  return {
    programId,
    accounts: [
      authorityAddress,
      gasTankAddress,
      contributorAddress,
      workspace,
      claim,
      "11111111111111111111111111111111"
    ],
    data: encodeBase58(data),
    claimAddress: claim,
    claimBump,
    workspaceAddress: workspace
  };
}

function claimStateAccount(
  instruction: Awaited<ReturnType<typeof claimInstruction>>,
  options: {
    status?: number;
    owner?: string;
    allocationCommitment?: string;
    amountCommitment?: string;
    escrowFunded?: boolean;
  } = {}
) {
  const discriminator = createHash("sha256")
    .update("account:ClaimState")
    .digest()
    .subarray(0, 8);
  const accountData = Buffer.concat([
    discriminator,
    Buffer.from(getAddressEncoder().encode(address(instruction.workspaceAddress))),
    Buffer.from(getAddressEncoder().encode(address(contributorAddress))),
    Buffer.from(claimId, "hex"),
    Buffer.from(options.allocationCommitment ?? commitment, "hex"),
    Buffer.from(options.amountCommitment ?? amountCommitment, "hex"),
    Buffer.from(getAddressEncoder().encode(address(escrowTokenAccount))),
    Buffer.from([options.escrowFunded === false ? 0 : 1, options.status ?? 0, instruction.claimBump])
  ]);
  return {
    value: {
      owner: options.owner ?? programId,
      executable: false,
      data: [accountData.toString("base64"), "base64"]
    }
  };
}

const token2022ProgramId = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const instructionsSysvar = "Sysvar1nstructions1111111111111111111111111";
const equalityProofContext = "SysvarRent111111111111111111111111111111111";
const rangeProofContext = "SysvarS1otHashes111111111111111111111111111";

type FixtureInstruction = { programId: string; accounts: string[]; data: Uint8Array };

/**
 * A `getTransaction` response requested with `encoding: "json"`, which is what a
 * Solana RPC node returns for the recovery transaction: account keys are plain
 * strings, instructions reference them by index and carry base58 `data`, the
 * signers are the first `numRequiredSignatures` static keys, and addresses taken
 * from lookup tables are listed in `meta.loadedAddresses` after the static keys.
 */
function jsonEncodedTransaction(input: {
  instructions: FixtureInstruction[];
  signers: number;
  err?: unknown;
  loadedWritable?: string[];
  loadedReadonly?: string[];
}) {
  const loadedWritable = input.loadedWritable ?? [];
  const loadedReadonly = input.loadedReadonly ?? [];
  const loaded = new Set([...loadedWritable, ...loadedReadonly]);
  const used = new Set<string>();
  for (const instruction of input.instructions) {
    used.add(instruction.programId);
    instruction.accounts.forEach((account) => used.add(account));
  }
  // The fee payer (Gas Tank) and the reserve authority sign, in that order, ahead of every other static key.
  const staticKeys = [
    gasTankAddress,
    reserveAuthorityAddress,
    ...[...used].filter((key) =>
      key !== gasTankAddress && key !== reserveAuthorityAddress && !loaded.has(key))
  ];
  const keys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
  const position = (key: string) => {
    const index = keys.indexOf(key);
    if (index < 0) throw new Error(`Fixture key is missing: ${key}`);
    return index;
  };
  return {
    slot: 42,
    blockTime: 1_764_000_000,
    version: 0,
    meta: {
      err: input.err ?? null,
      fee: 5000,
      loadedAddresses: { writable: loadedWritable, readonly: loadedReadonly },
      innerInstructions: [],
      logMessages: []
    },
    transaction: {
      signatures: [transactionSignature],
      message: {
        header: {
          numRequiredSignatures: input.signers,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 3
        },
        accountKeys: staticKeys,
        recentBlockhash: "11111111111111111111111111111111",
        instructions: input.instructions.map((instruction) => ({
          programIdIndex: position(instruction.programId),
          accounts: instruction.accounts.map(position),
          data: encodeBase58(instruction.data),
          stackHeight: null
        })),
        addressTableLookups: loaded.size > 0
          ? [{
            accountKey: "AddressLookupTab1e1111111111111111111111111",
            writableIndexes: loadedWritable.map((_, index) => index),
            readonlyIndexes: loadedReadonly.map((_, index) => index)
          }]
          : []
      }
    }
  };
}

type RecoveryFixtureOptions = {
  reasonCommitment?: string;
  transferSource?: string;
  transferDestination?: string;
  transferContext?: string;
  recoveryContext?: string;
  layout?: "transfer-then-recovery" | "gap" | "recovery-then-transfer";
  signers?: number;
  err?: unknown;
  lookupTables?: boolean;
};

/**
 * The escrow-to-reserve Token-2022 confidential transfer followed immediately by
 * `recover_claim`, exactly as the Payroll Program requires. The transfer's raw
 * accounts are [source, mint, destination, equality context, ciphertext-validity
 * context, range context, owner]; the recovery binds the ciphertext-validity
 * context.
 */
async function recoveryTransaction(options: RecoveryFixtureOptions = {}) {
  const claim = await claimInstruction();
  const [reserveState] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [new TextEncoder().encode("reserve"), getAddressEncoder().encode(address(claim.workspaceAddress))]
  });
  const discriminator = createHash("sha256")
    .update("global:recover_claim")
    .digest()
    .subarray(0, 8);
  const transfer: FixtureInstruction = {
    programId: token2022ProgramId,
    accounts: [
      options.transferSource ?? escrowTokenAccount,
      mintAddress,
      options.transferDestination ?? reserveTokenAccount,
      equalityProofContext,
      options.transferContext ?? amountCommitmentContext,
      rangeProofContext,
      reserveAuthorityAddress
    ],
    // ConfidentialTransferExtension (27), Transfer (7), then the new decryptable
    // balance and the three proof instruction offsets.
    data: Uint8Array.from([27, 7, ...new Uint8Array(36).fill(9), 0, 0, 0])
  };
  const recovery: FixtureInstruction = {
    programId,
    accounts: [
      contributorAddress,
      claim.workspaceAddress,
      reserveState,
      reserveAuthorityAddress,
      reserveTokenAccount,
      mintAddress,
      claim.claimAddress,
      escrowTokenAccount,
      instructionsSysvar,
      options.recoveryContext ?? amountCommitmentContext
    ],
    data: Uint8Array.from(Buffer.concat([
      discriminator,
      Buffer.from(options.reasonCommitment ?? recoveryReasonCommitment, "hex")
    ]))
  };
  const memo: FixtureInstruction = {
    programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    accounts: [],
    data: Uint8Array.from([1])
  };
  const layout = options.layout ?? "transfer-then-recovery";
  const instructions = layout === "gap"
    ? [transfer, memo, recovery]
    : layout === "recovery-then-transfer" ? [recovery, transfer] : [transfer, recovery];
  return {
    claim,
    response: jsonEncodedTransaction({
      instructions,
      signers: options.signers ?? 2,
      err: options.err,
      ...(options.lookupTables
        ? {
          loadedWritable: [claim.claimAddress],
          loadedReadonly: [equalityProofContext, amountCommitmentContext, rangeProofContext]
        }
        : {})
    })
  };
}

async function recoveryInput(
  overrides: Partial<Parameters<typeof verifyPayrollRecoveryTransaction>[0]> = {}
) {
  const claim = await claimInstruction();
  return {
    signature: transactionSignature,
    authorityAddress,
    workspaceId,
    contributorAddress,
    claimId,
    claimAddress: claim.claimAddress,
    allocationCommitment: commitment,
    amountCommitment,
    escrowTokenAccount,
    reserveTokenAccount,
    mint: mintAddress,
    reserveAuthorityAddress,
    recoveryReasonCommitment,
    ...overrides
  };
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("payroll program transaction verification", () => {
  it("accepts only finalized Claim PDA instructions for the expected allocation", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: [
              { pubkey: authorityAddress, signer: true },
              { pubkey: gasTankAddress, signer: true }
            ],
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(claimStateAccount(instruction, { escrowFunded: false }));

    await expect(
      verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        payerAddress: gasTankAddress,
        workspaceId,
        allocationCommitment: commitment,
        claims: [{
          claimId,
          claimAddress: instruction.claimAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
            escrowTokenAccount
        }]
      })
    ).resolves.toBeUndefined();
  });

  async function verifyWithInstruction(
    instruction: Awaited<ReturnType<typeof claimInstruction>>,
    options: { payerAddress?: string; signers?: string[] } = {}
  ) {
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: (options.signers ?? [authorityAddress, gasTankAddress])
              .map((pubkey) => ({ pubkey, signer: true })),
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(claimStateAccount(instruction, { escrowFunded: false }));
    return verifyPayrollClaimTransaction({
      signature: transactionSignature,
      authorityAddress,
      ...(options.payerAddress ? { payerAddress: options.payerAddress } : {}),
      workspaceId,
      allocationCommitment: commitment,
      claims: [{
        claimId,
        claimAddress: instruction.claimAddress,
        contributorAddress,
        amountCommitment,
        amountCommitmentProof,
        amountCommitmentLeafIndex,
        escrowTokenAccount
      }]
    });
  }

  it("accepts a Gas Tank-sponsored claim without an explicit payer when the payer signed", async () => {
    await expect(verifyWithInstruction(await claimInstruction())).resolves.toBeUndefined();
  });

  it("rejects a Claim PDA whose rent payer is not the expected workspace Gas Tank", async () => {
    await expect(
      verifyWithInstruction(await claimInstruction(), { payerAddress: reserveAuthorityAddress })
    ).rejects.toThrow("does not match the approved payroll");
  });

  it("rejects a Claim PDA whose rent payer did not sign the transaction", async () => {
    await expect(
      verifyWithInstruction(await claimInstruction(), { signers: [authorityAddress] })
    ).rejects.toThrow("does not match the approved payroll");
  });

  it("rejects the pre-sponsorship five-account create_claim layout", async () => {
    const instruction = await claimInstruction();
    await expect(
      verifyWithInstruction({
        ...instruction,
        accounts: instruction.accounts.filter((_, index) => index !== 1)
      }, { payerAddress: gasTankAddress })
    ).rejects.toThrow("invalid format");
  });

  it("builds the same current-layout instruction that the webhook claim parser recognizes", async () => {
    const instruction = await claimInstruction();
    expect(parseCreateClaimInstruction(instruction, programId)).toEqual({
      claimId,
      allocationCommitment: commitment,
      authorityAddress,
      payerAddress: gasTankAddress,
      contributorAddress,
      workspaceAddress: instruction.workspaceAddress,
      claimAddress: instruction.claimAddress
    });
  });

  describe("claim-creation transactions that batch several allocations", () => {
    const siblingContributorAddress = "SysvarRent111111111111111111111111111111111";
    const siblingClaimId = "02".repeat(32);

    async function siblingClaimInstruction(options: {
      authority?: string;
      commitmentHex?: string;
      claimAddress?: string;
    } = {}) {
      const primary = await claimInstruction();
      const [siblingClaim] = await getProgramDerivedAddress({
        programAddress: programId,
        seeds: [
          new TextEncoder().encode("claim"),
          getAddressEncoder().encode(address(primary.workspaceAddress)),
          getAddressEncoder().encode(address(siblingContributorAddress)),
          Buffer.from(siblingClaimId, "hex")
        ]
      });
      const discriminator = createHash("sha256")
        .update("global:create_claim")
        .digest()
        .subarray(0, 8);
      const data = Buffer.concat([
        discriminator,
        Buffer.from(siblingClaimId, "hex"),
        Buffer.from(options.commitmentHex ?? commitment, "hex"),
        Buffer.from("aa".repeat(32), "hex"),
        Buffer.from([1, 0, 0, 0]),
        Buffer.from([1, 0, 0, 0]),
        Buffer.from(amountCommitmentProof[0]!, "hex"),
        Buffer.from(getAddressEncoder().encode(address(reserveTokenAccount)))
      ]);
      return {
        programId,
        accounts: [
          options.authority ?? authorityAddress,
          gasTankAddress,
          siblingContributorAddress,
          primary.workspaceAddress,
          options.claimAddress ?? siblingClaim,
          "11111111111111111111111111111111"
        ],
        data: encodeBase58(data)
      };
    }

    async function verifyBatch(
      instructions: Array<Awaited<ReturnType<typeof claimInstruction>> | Awaited<ReturnType<typeof siblingClaimInstruction>>>,
      options: { allowSiblingClaims?: boolean } = {}
    ) {
      const primary = await claimInstruction();
      vi.mocked(readSolanaRpc)
        .mockResolvedValueOnce({
          slot: 42,
          transaction: {
            signatures: [transactionSignature],
            message: {
              accountKeys: [
                { pubkey: authorityAddress, signer: true },
                { pubkey: gasTankAddress, signer: true }
              ],
              instructions
            }
          },
          meta: { err: null }
        })
        .mockResolvedValueOnce(claimStateAccount(primary, { escrowFunded: false }));
      return verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        workspaceId,
        allocationCommitment: commitment,
        ...(options.allowSiblingClaims ? { allowSiblingClaims: true } : {}),
        claims: [{
          claimId,
          claimAddress: primary.claimAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
          escrowTokenAccount
        }]
      });
    }

    it("rejects a batched transaction by default so submission paths account for every claim", async () => {
      await expect(
        verifyBatch([await claimInstruction(), await siblingClaimInstruction()])
      ).rejects.toThrow("does not match the approved payroll");
    });

    it("verifies one allocation of a batched transaction when sibling claims are allowed", async () => {
      await expect(
        verifyBatch(
          [await claimInstruction(), await siblingClaimInstruction()],
          { allowSiblingClaims: true }
        )
      ).resolves.toBeUndefined();
      await expect(
        verifyBatch(
          [await siblingClaimInstruction(), await claimInstruction()],
          { allowSiblingClaims: true }
        )
      ).resolves.toBeUndefined();
    });

    it("still requires the expected claim to be present in the transaction", async () => {
      await expect(
        verifyBatch([await siblingClaimInstruction()], { allowSiblingClaims: true })
      ).rejects.toThrow("does not contain every expected claim");
    });

    it("rejects a sibling claim bound to a different allocation commitment", async () => {
      await expect(
        verifyBatch(
          [await claimInstruction(), await siblingClaimInstruction({ commitmentHex: "cd".repeat(32) })],
          { allowSiblingClaims: true }
        )
      ).rejects.toThrow("does not match the approved payroll");
    });

    it("rejects a sibling claim created by a different authority", async () => {
      await expect(
        verifyBatch(
          [await claimInstruction(), await siblingClaimInstruction({ authority: reserveAuthorityAddress })],
          { allowSiblingClaims: true }
        )
      ).rejects.toThrow("does not match the approved payroll");
    });

    it("rejects a sibling claim whose Claim PDA does not derive from its contributor and identifier", async () => {
      await expect(
        verifyBatch(
          [await claimInstruction(), await siblingClaimInstruction({ claimAddress: reserveAuthorityAddress })],
          { allowSiblingClaims: true }
        )
      ).rejects.toThrow("does not match the approved payroll");
    });
  });

  it("rejects a Claim PDA whose on-chain state is not unclaimed", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: [
              { pubkey: authorityAddress, signer: true },
              { pubkey: gasTankAddress, signer: true }
            ],
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(claimStateAccount(instruction, { status: 1 }));

    await expect(
      verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        workspaceId,
        allocationCommitment: commitment,
        claims: [{
          claimId,
          claimAddress: instruction.claimAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
        escrowTokenAccount
        }]
      })
    ).rejects.toThrow("does not match the expected workspace");
  });

  it("rejects a claim transaction whose Merkle sibling differs from the approved proof", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: [
              { pubkey: authorityAddress, signer: true },
              { pubkey: gasTankAddress, signer: true }
            ],
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(claimStateAccount(instruction));
    await expect(verifyPayrollClaimTransaction({
      signature: transactionSignature,
      authorityAddress,
      workspaceId,
      allocationCommitment: commitment,
      claims: [{
        claimId,
        claimAddress: instruction.claimAddress,
        contributorAddress,
        amountCommitment,
        amountCommitmentProof: ["ff".repeat(32)],
        amountCommitmentLeafIndex,
        escrowTokenAccount
      }]
    })).rejects.toThrow("does not match the approved payroll");
  });

  it("rejects a Claim PDA whose amount commitment differs from the allocation", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: [
              { pubkey: authorityAddress, signer: true },
              { pubkey: gasTankAddress, signer: true }
            ],
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(claimStateAccount(instruction, {
        amountCommitment: "cd".repeat(32)
      }));
    await expect(verifyPayrollClaimTransaction({
      signature: transactionSignature,
      authorityAddress,
      workspaceId,
      allocationCommitment: commitment,
      claims: [{
        claimId,
        claimAddress: instruction.claimAddress,
        contributorAddress,
        amountCommitment,
        amountCommitmentProof,
        amountCommitmentLeafIndex,
      escrowTokenAccount
      }]
    })).rejects.toThrow("does not match the expected workspace");
  });

  it("rejects a Claim PDA whose account data has a different allocation commitment", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce({
        slot: 42,
        transaction: {
          signatures: [transactionSignature],
          message: {
            accountKeys: [
              { pubkey: authorityAddress, signer: true },
              { pubkey: gasTankAddress, signer: true }
            ],
            instructions: [instruction]
          }
        },
        meta: { err: null }
      })
      .mockResolvedValueOnce(
        claimStateAccount(instruction, {
          allocationCommitment: "cd".repeat(32)
        })
      );

    await expect(
      verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        workspaceId,
        allocationCommitment: commitment,
        claims: [{
          claimId,
          claimAddress: instruction.claimAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
        escrowTokenAccount
        }]
      })
    ).rejects.toThrow("does not match the expected workspace");
  });

  it("rejects a transaction without the authorized signer", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc).mockResolvedValue({
      slot: 42,
      transaction: {
        signatures: [transactionSignature],
        message: {
          accountKeys: [{ pubkey: contributorAddress, signer: true }],
          instructions: [instruction]
        }
      },
      meta: { err: null }
    });

    await expect(
      verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        workspaceId,
        allocationCommitment: commitment,
        claims: [{
          claimId,
          claimAddress: instruction.claimAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
        escrowTokenAccount
        }]
      })
    ).rejects.toThrow("not finalized successfully");
  });

  it("rejects a Claim PDA address that does not derive from its allocation", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc).mockResolvedValue({
      slot: 42,
      transaction: {
        signatures: [transactionSignature],
        message: {
          accountKeys: [
            { pubkey: authorityAddress, signer: true }
          ],
          instructions: [instruction]
        }
      },
      meta: { err: null }
    });

    await expect(
      verifyPayrollClaimTransaction({
        signature: transactionSignature,
        authorityAddress,
        workspaceId,
        allocationCommitment: commitment,
        claims: [{
          claimId,
          claimAddress: authorityAddress,
          contributorAddress,
          amountCommitment,
          amountCommitmentProof,
          amountCommitmentLeafIndex,
        escrowTokenAccount
        }]
      })
    ).rejects.toThrow("does not match this allocation");
  });

  it("accepts the recovery transaction as the RPC returns it with encoding json", async () => {
    const { claim, response } = await recoveryTransaction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(claimStateAccount(claim, { status: 2 }));

    await expect(verifyPayrollRecoveryTransaction(await recoveryInput())).resolves.toBeUndefined();
    // The verifier must request the raw encoding: with jsonParsed a node returns the
    // Token-2022 confidential transfer as a decoded object without data or accounts.
    expect(vi.mocked(readSolanaRpc).mock.calls[0]).toEqual([
      "getTransaction",
      [transactionSignature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }]
    ]);
  });

  it("resolves accounts that a versioned transaction loads from address lookup tables", async () => {
    const { claim, response } = await recoveryTransaction({ lookupTables: true });
    expect(response.meta.loadedAddresses.writable).toEqual([claim.claimAddress]);
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(claimStateAccount(claim, { status: 2 }));

    await expect(verifyPayrollRecoveryTransaction(await recoveryInput())).resolves.toBeUndefined();
  });

  it("rejects a recovery transaction until the finalized Claim PDA is RECOVERED", async () => {
    const { claim, response } = await recoveryTransaction();
    vi.mocked(readSolanaRpc)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(claimStateAccount(claim, { status: 0 }));

    await expect(verifyPayrollRecoveryTransaction(await recoveryInput()))
      .rejects.toThrow("not in the expected RECOVERED state");
  });

  it("treats a response it cannot read as retryable, not as a mismatch", async () => {
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(null);
    const unreadable = verifyPayrollRecoveryTransaction(await recoveryInput());
    await expect(unreadable).rejects.toThrow("could not be read from the cluster");
    await expect(unreadable).rejects.not.toBeInstanceOf(PayrollClaimVerificationError);
  });

  it("does not accept the jsonParsed shape, where the confidential transfer has no raw accounts", async () => {
    vi.mocked(readSolanaRpc).mockResolvedValueOnce({
      slot: 42,
      meta: { err: null },
      transaction: {
        signatures: [transactionSignature],
        message: {
          accountKeys: [
            { pubkey: gasTankAddress, signer: true, writable: true, source: "transaction" },
            { pubkey: reserveAuthorityAddress, signer: true, writable: false, source: "transaction" }
          ],
          instructions: [{
            program: "spl-token-2022",
            programId: token2022ProgramId,
            parsed: {
              type: "confidentialTransfer",
              info: {
                source: escrowTokenAccount,
                mint: mintAddress,
                destination: reserveTokenAccount,
                equalityProofContextStateAccount: equalityProofContext,
                ciphertextValidityProofContextStateAccount: amountCommitmentContext,
                rangeProofContextStateAccount: rangeProofContext,
                owner: reserveAuthorityAddress
              }
            },
            stackHeight: null
          }]
        }
      }
    });

    await expect(verifyPayrollRecoveryTransaction(await recoveryInput()))
      .rejects.toThrow("could not be read from the cluster");
  });

  it.each([
    [0, "unclaimed"],
    [1, "claimed"],
    [2, "recovered"],
    [3, "settlement_pending"]
  ] as const)("reads finalized Claim PDA state %s as %s", async (status, expected) => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(
      claimStateAccount(instruction, { status })
    );

    await expect(getFinalizedPayrollClaimState({
      authorityAddress,
      workspaceId,
      contributorAddress,
      claimId,
      claimAddress: instruction.claimAddress,
      allocationCommitment: commitment,
      amountCommitment,
      escrowTokenAccount
    })).resolves.toEqual({ status: expected, escrowFunded: true });
    expect(readSolanaRpc).toHaveBeenCalledWith("getAccountInfo", [
      instruction.claimAddress,
      { commitment: "finalized", encoding: "base64" }
    ]);
  });

  it("accepts a finalized unclaimed Claim PDA whose escrow funding flag is unset", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(
      claimStateAccount(instruction, { status: 0, escrowFunded: false })
    );

    await expect(getFinalizedPayrollClaimState({
      authorityAddress,
      workspaceId,
      contributorAddress,
      claimId,
      claimAddress: instruction.claimAddress,
      allocationCommitment: commitment,
      amountCommitment,
      escrowTokenAccount
    })).resolves.toEqual({ status: "unclaimed", escrowFunded: false });
  });

  it("does not treat malformed or differently committed finalized Claim PDA data as eligible", async () => {
    const instruction = await claimInstruction();
    vi.mocked(readSolanaRpc).mockResolvedValueOnce(
      claimStateAccount(instruction, { status: 0, amountCommitment: "ff".repeat(32) })
    );

    await expect(getFinalizedPayrollClaimState({
      authorityAddress,
      workspaceId,
      contributorAddress,
      claimId,
      claimAddress: instruction.claimAddress,
      allocationCommitment: commitment,
      amountCommitment,
      escrowTokenAccount
    })).rejects.toThrow("The finalized Claim PDA does not match the expected allocation.");
  });

  describe("recovery transactions that do not match the allocation", () => {
    async function rejectsAsMismatch(
      options: RecoveryFixtureOptions,
      message: string,
      overrides: Partial<Parameters<typeof verifyPayrollRecoveryTransaction>[0]> = {}
    ) {
      const { claim, response } = await recoveryTransaction(options);
      // A rejected transaction never reaches the Claim PDA read, so drop that queued answer.
      vi.mocked(readSolanaRpc).mockReset();
      vi.mocked(readSolanaRpc)
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce(claimStateAccount(claim, { status: 2 }));
      const verification = verifyPayrollRecoveryTransaction(await recoveryInput(overrides));
      await expect(verification).rejects.toThrow(message);
      // A readable transaction that does not match is final: callers must not retry it.
      await expect(verification).rejects.toBeInstanceOf(PayrollClaimVerificationError);
    }
    const noExactTransfer = "does not include the exact escrow-to-reserve confidential transfer";

    it("rejects a different committed reason", async () => {
      await rejectsAsMismatch({}, noExactTransfer, { recoveryReasonCommitment: "ef".repeat(32) });
    });

    it("rejects a transfer that is not the instruction immediately before recover_claim", async () => {
      await rejectsAsMismatch({ layout: "gap" }, noExactTransfer);
      await rejectsAsMismatch({ layout: "recovery-then-transfer" }, noExactTransfer);
    });

    it("rejects a transfer into a different destination", async () => {
      await rejectsAsMismatch({ transferDestination: gasTankAddress }, noExactTransfer);
    });

    it("rejects a transfer out of a different escrow account", async () => {
      await rejectsAsMismatch({ transferSource: gasTankAddress }, noExactTransfer);
    });

    it("rejects a recovery bound to a different proof context than the transfer", async () => {
      await rejectsAsMismatch({ recoveryContext: rangeProofContext }, noExactTransfer);
    });

    it("rejects a transaction the reserve authority did not sign", async () => {
      await rejectsAsMismatch({ signers: 1 }, "with the reserve authority signature");
    });

    it("rejects a transaction that failed on-chain", async () => {
      await rejectsAsMismatch(
        { err: { InstructionError: [1, { Custom: 6007 }] } },
        "not finalized successfully"
      );
    });
  });
});

describe("canonical recovery account derivation", () => {
  it("derives the workspace reserve Token-2022 account from the signer and configured mint", async () => {
    const account = await derivePayrollReserveTokenAccount(reserveAuthorityAddress, mintAddress);
    expect(typeof account).toBe("string");
    expect(account.length).toBeGreaterThanOrEqual(32);
  });
});

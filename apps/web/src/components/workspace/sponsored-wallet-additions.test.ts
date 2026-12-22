import { address, getAddressEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { COMPUTE_BUDGET_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID } from "./gas-tank-funding-programs";
import {
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_WALLET_ADDED_INSTRUCTIONS,
  MAX_WALLET_LIGHTHOUSE_ASSERTIONS,
  MAX_WALLET_PRIORITY_FEE_LAMPORTS,
  isWalletAdditionProgram,
  reviewWalletAdditions,
  type WalletAddedInstruction
} from "./sponsored-wallet-additions";

const OWNER = "SysvarRent111111111111111111111111111111111";
const OTHER = "SysvarC1ock11111111111111111111111111111111";
const ALLOWED_SIGNERS: ReadonlySet<string> = new Set([OWNER]);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/** Lighthouse v1: a different, older program that Paylore does not accept. */
const LIGHTHOUSE_V1_PROGRAM = "L1TEVtgA75k273wWz1s6XMmDhQY5i3MwcvKb4VbZzfK";
/** The id this repository held for Lighthouse before it was corrected; one wrong tail, never real. */
const MISTYPED_LIGHTHOUSE_PROGRAM = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3Ugs";

function littleEndian(value: bigint, bytes: number): number[] {
  return Array.from({ length: bytes }, (_, index) => Number((value >> BigInt(8 * index)) & 0xffn));
}

function computeLimit(units: number): WalletAddedInstruction {
  return {
    programAddress: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    data: Uint8Array.of(2, ...littleEndian(BigInt(units), 4))
  };
}

function computePrice(microLamportsPerUnit: bigint): WalletAddedInstruction {
  return {
    programAddress: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    data: Uint8Array.of(3, ...littleEndian(microLamportsPerUnit, 8))
  };
}

function lighthouse(
  discriminator: number,
  accounts: WalletAddedInstruction["accounts"] = [{ address: OWNER, signer: true }]
): WalletAddedInstruction {
  return {
    programAddress: LIGHTHOUSE_PROGRAM_ID,
    accounts,
    data: Uint8Array.of(discriminator, 1, 2, 3, 4, 5, 6, 7, 8)
  };
}

function refusalOf(
  instructions: readonly WalletAddedInstruction[],
  signers: ReadonlySet<string> = ALLOWED_SIGNERS
) {
  const review = reviewWalletAdditions(instructions, signers);
  if (review.ok) throw new Error("expected the wallet's additions to be refused");
  return review.refusal;
}

describe("the programs a wallet may add instructions for", () => {
  it("is Lighthouse v2 at its real program id, 32 bytes long", () => {
    // An earlier copy of this id ended `Ugs` instead of `S95`. Both are valid base58 addresses, so
    // nothing but this pin notices when the id stops being Lighthouse's.
    expect(LIGHTHOUSE_PROGRAM_ID).toBe("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
    expect(getAddressEncoder().encode(address(LIGHTHOUSE_PROGRAM_ID))).toHaveLength(32);
  });

  it("is the Compute Budget program at its real program id", () => {
    expect(COMPUTE_BUDGET_PROGRAM_ID).toBe("ComputeBudget111111111111111111111111111111");
  });

  it("recognizes Compute Budget and Lighthouse v2 and nothing else", () => {
    expect(isWalletAdditionProgram(COMPUTE_BUDGET_PROGRAM_ID)).toBe(true);
    expect(isWalletAdditionProgram(LIGHTHOUSE_PROGRAM_ID)).toBe(true);
    for (const other of [
      SYSTEM_PROGRAM,
      TOKEN_2022_PROGRAM,
      MEMO_PROGRAM,
      LIGHTHOUSE_V1_PROGRAM,
      MISTYPED_LIGHTHOUSE_PROGRAM
    ]) {
      expect(isWalletAdditionProgram(other), other).toBe(false);
    }
  });
});

describe("reviewWalletAdditions: what is accepted", () => {
  it("accepts a wallet that added nothing", () => {
    expect(reviewWalletAdditions([], ALLOWED_SIGNERS)).toEqual({
      ok: true,
      additions: [],
      priorityFeeLamports: 0n
    });
  });

  it("accepts the priority fee and guard checks Phantom adds, and prices the fee", () => {
    const review = reviewWalletAdditions(
      [computeLimit(200_000), computePrice(5_000n), lighthouse(5), lighthouse(9)],
      ALLOWED_SIGNERS
    );
    expect(review).toMatchObject({ ok: true, priorityFeeLamports: 1_000n });
    expect(review.ok && review.additions.map((addition) => addition.kind)).toEqual([
      "compute_unit_limit",
      "compute_unit_price",
      "lighthouse_assertion",
      "lighthouse_assertion"
    ]);
  });

  it("prices a unit price that has no limit of its own against the largest limit", () => {
    expect(reviewWalletAdditions([computePrice(1n)], ALLOWED_SIGNERS)).toMatchObject({
      ok: true,
      priorityFeeLamports: 2n
    });
  });

  it("rounds the priority fee up to a whole lamport", () => {
    expect(reviewWalletAdditions([computeLimit(1), computePrice(1n)], ALLOWED_SIGNERS)).toMatchObject({
      ok: true,
      priorityFeeLamports: 1n
    });
  });

  it("accepts every Lighthouse assertion instruction, 2 to 17", () => {
    for (let discriminator = 2; discriminator <= 17; discriminator += 1) {
      expect(reviewWalletAdditions([lighthouse(discriminator)], ALLOWED_SIGNERS).ok, String(discriminator)).toBe(true);
    }
  });

  it("accepts a check that lists an account of the request as a signer, and any account as read-only", () => {
    expect(
      reviewWalletAdditions(
        [lighthouse(5, [{ address: OWNER, signer: true }, { address: OTHER, signer: false }])],
        ALLOWED_SIGNERS
      ).ok
    ).toBe(true);
  });

  it("accepts the largest compute-unit limit and a priority fee exactly at the cap", () => {
    expect(
      reviewWalletAdditions([computeLimit(MAX_COMPUTE_UNIT_LIMIT), computePrice(1n)], ALLOWED_SIGNERS).ok
    ).toBe(true);
    expect(
      reviewWalletAdditions(
        [computeLimit(1_000_000), computePrice(MAX_WALLET_PRIORITY_FEE_LAMPORTS)],
        ALLOWED_SIGNERS
      )
    ).toMatchObject({ ok: true, priorityFeeLamports: MAX_WALLET_PRIORITY_FEE_LAMPORTS });
  });

  it("accepts as many instructions as a wallet may add", () => {
    const full = [
      computeLimit(300_000),
      computePrice(1_000n),
      ...Array.from({ length: MAX_WALLET_LIGHTHOUSE_ASSERTIONS }, () => lighthouse(2))
    ];
    expect(full).toHaveLength(MAX_WALLET_ADDED_INSTRUCTIONS);
    expect(reviewWalletAdditions(full, ALLOWED_SIGNERS).ok).toBe(true);
  });
});

describe("reviewWalletAdditions: what is refused", () => {
  it("refuses a priority fee one lamport above the cap, as a fee refusal", () => {
    expect(
      refusalOf([computeLimit(1_000_000), computePrice(MAX_WALLET_PRIORITY_FEE_LAMPORTS + 1n)])
    ).toEqual({
      kind: "fee",
      reason: expect.stringContaining("set a priority fee of up to 1000001 lamports")
    });
  });

  it("prices a missing limit as the largest one, so a high price alone is refused", () => {
    expect(refusalOf([computePrice(1_000_000n)]).kind).toBe("fee");
  });

  it("refuses a Compute Budget instruction that names accounts", () => {
    expect(
      refusalOf([{ ...computeLimit(200_000), accounts: [{ address: OWNER, signer: true }] }]).reason
    ).toContain("references accounts");
  });

  it("refuses every Compute Budget instruction except the limit and the price", () => {
    for (const discriminator of [0, 1, 4, 5, 255]) {
      const refusal = refusalOf([
        { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: Uint8Array.of(discriminator, 0, 0, 0, 0) }
      ]);
      expect(refusal.reason, String(discriminator)).toContain("not a compute-unit limit or price");
    }
  });

  it("refuses a limit or price of the wrong length", () => {
    expect(
      refusalOf([{ programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: Uint8Array.of(2, 1, 0, 0) }]).kind
    ).toBe("instruction");
    expect(
      refusalOf([{ programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0) }]).kind
    ).toBe("instruction");
  });

  it("refuses a compute-unit limit outside 1 to 1,400,000", () => {
    expect(refusalOf([computeLimit(0)]).reason).toContain("outside 1 to 1400000");
    expect(refusalOf([computeLimit(MAX_COMPUTE_UNIT_LIMIT + 1)]).reason).toContain("outside 1 to 1400000");
  });

  it("refuses a second limit or a second price, which Solana itself would refuse", () => {
    expect(refusalOf([computeLimit(100_000), computeLimit(200_000)]).reason).toContain("more than one");
    expect(refusalOf([computePrice(1n), computePrice(2n)]).reason).toContain("more than one");
  });

  it("refuses Lighthouse's memory instructions and anything past its last assertion", () => {
    for (const discriminator of [0, 1, 18, 255]) {
      expect(refusalOf([lighthouse(discriminator)]).reason, String(discriminator)).toContain(
        `Lighthouse instruction ${discriminator}, which is not a read-only check`
      );
    }
    expect(
      refusalOf([{ programAddress: LIGHTHOUSE_PROGRAM_ID, accounts: [], data: new Uint8Array() }]).reason
    ).toContain("with no data");
  });

  it("refuses a Lighthouse check that needs a signature from an account the request does not use", () => {
    expect(
      refusalOf([lighthouse(5, [{ address: OTHER, signer: true }])]).reason
    ).toContain("needs a signature from an account the request does not use");
  });

  it("refuses an instruction from any other program, including an older or mistyped Lighthouse", () => {
    for (const programAddress of [
      SYSTEM_PROGRAM,
      TOKEN_2022_PROGRAM,
      MEMO_PROGRAM,
      LIGHTHOUSE_V1_PROGRAM,
      MISTYPED_LIGHTHOUSE_PROGRAM
    ]) {
      const refusal = refusalOf([{ programAddress, accounts: [], data: Uint8Array.of(2, 0, 0, 0, 0) }]);
      expect(refusal.reason, programAddress).toContain(`unexpected program (${programAddress})`);
    }
  });

  it("refuses more than the allowed number of guard checks, and of instructions in all", () => {
    expect(
      refusalOf(Array.from({ length: MAX_WALLET_LIGHTHOUSE_ASSERTIONS + 1 }, () => lighthouse(2))).reason
    ).toContain(`more than the ${MAX_WALLET_LIGHTHOUSE_ASSERTIONS} a wallet may add`);
    expect(
      refusalOf([
        computeLimit(300_000),
        computePrice(1_000n),
        ...Array.from({ length: MAX_WALLET_LIGHTHOUSE_ASSERTIONS + 1 }, () => lighthouse(2))
      ]).reason
    ).toContain(`more than the ${MAX_WALLET_ADDED_INSTRUCTIONS} a wallet may add`);
  });

  it("words every refusal as what the wallet did, so it reads after 'the wallet'", () => {
    const refusals = [
      refusalOf([computeLimit(0)]),
      refusalOf([computePrice(1_000_000n)]),
      refusalOf([lighthouse(0)]),
      refusalOf([{ programAddress: SYSTEM_PROGRAM, accounts: [], data: Uint8Array.of(2) }])
    ];
    for (const refusal of refusals) expect(refusal.reason).toMatch(/^(added|set) /);
  });
});

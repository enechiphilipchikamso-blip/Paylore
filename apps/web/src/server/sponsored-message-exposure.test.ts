import { describe, expect, it } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS_BASE58,
  ATA_CREATE_RENT_RESERVE_LAMPORTS,
  REALLOCATE_RENT_RESERVE_LAMPORTS,
  SYSTEM_PROGRAM_ADDRESS_BASE58,
  TOKEN_2022_PROGRAM_ADDRESS_BASE58,
  estimateGasTankRentExposureLamports
} from "./sponsored-message-exposure";

const gasTank = "GasTank1111111111111111111111111111111111111";
const owner = "Owner11111111111111111111111111111111111111";
const other = "Other11111111111111111111111111111111111111";

function u64(value: bigint): number[] {
  const bytes: number[] = [];
  for (let index = 0; index < 8; index += 1) bytes.push(Number((value >> BigInt(8 * index)) & 0xffn));
  return bytes;
}

describe("estimateGasTankRentExposureLamports", () => {
  const accounts = [gasTank, owner, other, SYSTEM_PROGRAM_ADDRESS_BASE58, ASSOCIATED_TOKEN_PROGRAM_ADDRESS_BASE58, TOKEN_2022_PROGRAM_ADDRESS_BASE58];

  it("counts System createAccount and transfer lamports funded by the Gas Tank", () => {
    const exposure = estimateGasTankRentExposureLamports(
      {
        staticAccounts: accounts,
        instructions: [
          { programAddressIndex: 3, accountIndices: [0, 2], data: Uint8Array.from([0, 0, 0, 0, ...u64(1_500_000n), ...u64(10n)]) },
          { programAddressIndex: 3, accountIndices: [0, 2], data: Uint8Array.from([2, 0, 0, 0, ...u64(250n)]) }
        ]
      },
      gasTank
    );
    expect(exposure).toBe(1_500_250n);
  });

  it("ignores System instructions funded by another account", () => {
    expect(
      estimateGasTankRentExposureLamports(
        {
          staticAccounts: accounts,
          instructions: [
            { programAddressIndex: 3, accountIndices: [1, 2], data: Uint8Array.from([0, 0, 0, 0, ...u64(9_000_000n), ...u64(0n)]) }
          ]
        },
        gasTank
      )
    ).toBe(0n);
  });

  it("reserves rent for associated token account creation and Token-2022 reallocation funded by the Gas Tank", () => {
    expect(
      estimateGasTankRentExposureLamports(
        {
          staticAccounts: accounts,
          instructions: [
            { programAddressIndex: 4, accountIndices: [0, 2, 1], data: Uint8Array.from([1]) },
            { programAddressIndex: 5, accountIndices: [2, 0, 1], data: Uint8Array.from([29, 0, 0]) }
          ]
        },
        gasTank
      )
    ).toBe(ATA_CREATE_RENT_RESERVE_LAMPORTS + REALLOCATE_RENT_RESERVE_LAMPORTS);
  });

  it("charges nothing for fee-only transactions", () => {
    expect(
      estimateGasTankRentExposureLamports(
        {
          staticAccounts: accounts,
          instructions: [{ programAddressIndex: 5, accountIndices: [2, 1], data: Uint8Array.from([27, 6]) }]
        },
        gasTank
      )
    ).toBe(0n);
  });
});

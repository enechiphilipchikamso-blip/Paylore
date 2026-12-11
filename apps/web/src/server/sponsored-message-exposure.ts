/**
 * Conservative upper bound of the SOL a compiled message can move out of the Gas Tank
 * besides the network fee. It never inspects the chain: it reads only System, Associated
 * Token and Token-2022 instructions whose funding account is the Gas Tank. The value is used
 * to reserve Archive sponsor budget before signing; the finalized actual cost replaces it.
 */

export const SYSTEM_PROGRAM_ADDRESS_BASE58 = "11111111111111111111111111111111";
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS_BASE58 =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const TOKEN_2022_PROGRAM_ADDRESS_BASE58 =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** Rent reserve for an associated token account created with the Gas Tank as funder. */
export const ATA_CREATE_RENT_RESERVE_LAMPORTS = 2_500_000n;
/** Rent reserve for a Token-2022 Reallocate (extension growth) funded by the Gas Tank. */
export const REALLOCATE_RENT_RESERVE_LAMPORTS = 2_500_000n;

const TOKEN_2022_REALLOCATE_INSTRUCTION = 29;

export type ExposureMessage = {
  staticAccounts: readonly string[];
  instructions: ReadonlyArray<{
    programAddressIndex: number;
    accountIndices?: readonly number[];
    data?: ArrayLike<number>;
  }>;
};

function readU64LittleEndian(data: ArrayLike<number>, offset: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[offset + index] ?? 0);
  }
  return value;
}

export function estimateGasTankRentExposureLamports(
  message: ExposureMessage,
  gasTankAddress: string
): bigint {
  let exposure = 0n;
  for (const instruction of message.instructions) {
    const program = message.staticAccounts[instruction.programAddressIndex];
    const accounts = (instruction.accountIndices ?? []).map(
      (index) => message.staticAccounts[index]
    );
    const data: ArrayLike<number> = instruction.data ?? [];

    if (program === SYSTEM_PROGRAM_ADDRESS_BASE58 && data.length >= 4) {
      const kind = data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! << 24);
      // 0 = CreateAccount (funder, new), 2 = Transfer (from, to). Both move lamports from account 0.
      if ((kind === 0 || kind === 2) && accounts[0] === gasTankAddress && data.length >= 12) {
        exposure += readU64LittleEndian(data, 4);
      }
    } else if (program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS_BASE58) {
      if (accounts[0] === gasTankAddress) exposure += ATA_CREATE_RENT_RESERVE_LAMPORTS;
    } else if (program === TOKEN_2022_PROGRAM_ADDRESS_BASE58) {
      if (data[0] === TOKEN_2022_REALLOCATE_INSTRUCTION && accounts[1] === gasTankAddress) {
        exposure += REALLOCATE_RENT_RESERVE_LAMPORTS;
      }
    }
  }
  return exposure;
}

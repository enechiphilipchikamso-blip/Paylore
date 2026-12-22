import { getCompiledTransactionMessageDecoder } from "@solana/kit";
import {
  isWalletAdditionProgram,
  reviewWalletAdditions,
  type WalletAddedInstruction,
  type WalletAddition
} from "./sponsored-wallet-additions";

/** The wallet signed something other than what Paylore asked it to; `reason` says what. */
export class SponsoredWalletChangeError extends Error {
  constructor(readonly reason: string) {
    super(
      `The wallet changed the sponsored transaction after authorization: it ${reason}. No transaction was submitted.`
    );
    this.name = "SponsoredWalletChangeError";
  }
}

export type WalletMessageReview = {
  /** The wallet replaced the recent blockhash, which its signature now covers. */
  blockhashReplaced: boolean;
  /** Instructions the wallet added around the request, all of them within what the relay accepts. */
  additions: readonly WalletAddition[];
};

type Role = { signer: boolean; writable: boolean };

type ResolvedMessage = {
  feePayer: string;
  roles: ReadonlyMap<string, Role>;
  instructions: readonly { programAddress: string; accounts: readonly string[]; data: Uint8Array }[];
  lifetimeToken: string;
};

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function sameInstruction(
  left: ResolvedMessage["instructions"][number],
  right: ResolvedMessage["instructions"][number]
): boolean {
  return (
    left.programAddress === right.programAddress &&
    left.accounts.length === right.accounts.length &&
    left.accounts.every((account, index) => account === right.accounts[index]) &&
    sameBytes(left.data, right.data)
  );
}

/**
 * Reads a compiled message as addresses, roles and instructions instead of as bytes. A wallet
 * that adds an instruction can also recompile the message with its accounts in another order,
 * so what must stay the same is what each instruction does, not where its accounts sit.
 */
function resolve(bytes: Uint8Array): ResolvedMessage {
  const unreadable = () => new SponsoredWalletChangeError("returned a transaction that could not be read");
  let decoded: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
  try {
    decoded = getCompiledTransactionMessageDecoder().decode(bytes);
  } catch {
    throw unreadable();
  }
  if (decoded.version !== 0) throw new SponsoredWalletChangeError("changed the transaction format");
  if (decoded.addressTableLookups?.length) {
    throw new SponsoredWalletChangeError("added address lookup tables");
  }
  const { header, staticAccounts } = decoded;
  const roles = new Map<string, Role>();
  staticAccounts.forEach((account, index) => {
    const signer = index < header.numSignerAccounts;
    const writable = signer
      ? index < header.numSignerAccounts - header.numReadonlySignerAccounts
      : index < staticAccounts.length - header.numReadonlyNonSignerAccounts;
    roles.set(account, { signer, writable });
  });
  if (roles.size !== staticAccounts.length || staticAccounts.length === 0) throw unreadable();
  const instructions = decoded.instructions.map((instruction) => {
    const programAddress = staticAccounts[instruction.programAddressIndex];
    const accounts = (instruction.accountIndices ?? []).map((index) => staticAccounts[index]);
    if (programAddress === undefined || accounts.some((account) => account === undefined)) throw unreadable();
    return {
      programAddress,
      accounts: accounts as string[],
      data: Uint8Array.from(instruction.data ?? [])
    };
  });
  return {
    feePayer: staticAccounts[0] as string,
    roles,
    instructions,
    lifetimeToken: decoded.lifetimeToken
  };
}

/**
 * Checks what the wallet signed against what Paylore asked it to sign.
 *
 * A Gas-Tank-paid transaction reaches the wallet with no signature on it, because the Gas Tank
 * signs only after the relay has checked it. Wallets treat an unsigned transaction as theirs to
 * improve: they replace a recent blockhash their own node does not know, Phantom adds
 * priority-fee (Compute Budget) instructions, and Phantom and Solflare add Lighthouse guard
 * assertions. None of that changes what the transaction does, and the contributor's signature
 * covers it, so the relay checks the same additions before the Gas Tank signs.
 *
 * The signed message is accepted when every instruction Paylore requested is still there, in
 * order, with the same program, accounts and data, the accounts keep their permissions, and
 * everything else is a blockhash refresh or an instruction that
 * {@link reviewWalletAdditions} accepts, placed before or after the request and never inside
 * it (proof instructions are addressed by their offset from the instruction that uses them).
 * Anything else throws a {@link SponsoredWalletChangeError} that says what changed.
 */
export function assertWalletKeptSponsoredMessage(
  requestedMessageBytes: Uint8Array,
  signedMessageBytes: Uint8Array
): WalletMessageReview {
  if (sameBytes(requestedMessageBytes, signedMessageBytes)) {
    return { blockhashReplaced: false, additions: [] };
  }
  let requested: ResolvedMessage;
  try {
    requested = resolve(requestedMessageBytes);
  } catch {
    throw new Error("Paylore could not read the transaction it prepared. No transaction was submitted.");
  }
  const signed = resolve(signedMessageBytes);

  if (signed.feePayer !== requested.feePayer) {
    throw new SponsoredWalletChangeError("changed the fee payer");
  }
  for (const [account, role] of requested.roles) {
    const after = signed.roles.get(account);
    if (!after) throw new SponsoredWalletChangeError("removed an account the request uses");
    if (after.signer !== role.signer || after.writable !== role.writable) {
      throw new SponsoredWalletChangeError("changed the permissions of an account the request uses");
    }
  }
  for (const [account, role] of signed.roles) {
    if (!requested.roles.has(account) && (role.signer || role.writable)) {
      throw new SponsoredWalletChangeError("added an account with signing or write access");
    }
  }

  let matched = 0;
  const added: WalletAddedInstruction[] = [];
  for (const instruction of signed.instructions) {
    const expected = requested.instructions[matched];
    if (expected && sameInstruction(expected, instruction)) {
      matched += 1;
      continue;
    }
    if (!isWalletAdditionProgram(instruction.programAddress)) {
      throw new SponsoredWalletChangeError(
        `added or changed an instruction for program ${instruction.programAddress}`
      );
    }
    if (matched > 0 && matched < requested.instructions.length) {
      throw new SponsoredWalletChangeError("inserted an instruction between the ones Paylore requested");
    }
    added.push({
      programAddress: instruction.programAddress,
      accounts: instruction.accounts.map((address) => ({
        address,
        signer: signed.roles.get(address)?.signer === true
      })),
      data: instruction.data
    });
  }
  if (matched !== requested.instructions.length) {
    throw new SponsoredWalletChangeError("altered or removed an instruction Paylore requested");
  }

  const requestedSigners = new Set(
    [...requested.roles].filter(([, role]) => role.signer).map(([account]) => account)
  );
  const review = reviewWalletAdditions(added, requestedSigners);
  if (!review.ok) throw new SponsoredWalletChangeError(review.refusal.reason);
  return {
    blockhashReplaced: signed.lifetimeToken !== requested.lifetimeToken,
    additions: review.additions
  };
}

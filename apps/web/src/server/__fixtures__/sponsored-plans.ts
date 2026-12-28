/**
 * Real transactions for the sponsored-relay allowlist tests.
 *
 * Hand-built messages only prove that an allowlist accepts what its author imagined.
 * These fixtures run the actual Solana SDK plan builders and the same planner the
 * browser uses, sign with the same wallet-less signers, and decode the result exactly
 * as the relay does, so a regression in either side shows up as a failing test.
 */
import {
  address,
  blockhash,
  createNoopSigner,
  createTransactionPlanner,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  partiallySignTransactionMessageWithSigners,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  AccountRole,
  type Address,
  type InstructionPlan,
  type KeyPairSigner
} from "@solana/kit";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda
} from "@solana-program/token-2022";
import {
  getConfidentialWithdrawInstructionPlan,
  getCreateConfidentialTransferAccountInstructionPlan
} from "@solana-program/token-2022/confidential";
import { AeKey, ElGamalKeypair } from "@solana/zk-sdk/bundler";
import {
  buildApplyPendingBalancePlan,
  buildSponsoredCloseAccountPlan,
  buildSponsoredEmptyAccountPlan,
  buildSponsoredWithdrawPlan
} from "../../components/workspace/sponsored-contributor-plans";
import { createSponsoredBaseMessage } from "../../components/workspace/sponsored-transaction-planner";
import { buildWrappedUsdcUnwrapPlan } from "../../components/workspace/token-wrap-transaction";
import { DEVNET_TOKEN_WRAP_EXPECTED } from "../../components/workspace/token-wrap-compatibility";
import type { DecodedSetupMessage } from "../gas-tank-sponsorship-policy";
import type { ContributorUnwrapExpectation } from "../gas-tank-contributor-sponsorship-policy";
import { SPL_MEMO_PROGRAM_ADDRESS } from "../sponsored-authorization-memos";

export type FixtureTransaction = {
  /** Wire size of the transaction as the browser would hand it to the relay. */
  wireBytes: number;
  /** The compiled message bytes the wallet is asked to sign and the owner's signature covers. */
  messageBytes: Uint8Array;
  message: DecodedSetupMessage;
};

export type SponsoredFixtureContext = {
  owner: KeyPairSigner;
  gasTank: KeyPairSigner;
  mint: Address;
  token: Address;
};

const FIXED_BLOCKHASH = blockhash("4NxzWnYtv2fyVUhmzB1P1x4DcYbmz3BpZ4t9aQYoM4Vi");
/** Pretend rent schedule: the plan builders only need a plausible minimum for each account size. */
const rentRpc = {
  getMinimumBalanceForRentExemption: (space: bigint) => ({
    send: async () => (space + 128n) * 6_960n
  })
};

export async function createFixtureContext(): Promise<SponsoredFixtureContext> {
  const owner = await generateKeyPairSigner();
  const gasTank = await generateKeyPairSigner();
  const mint = address(DEVNET_TOKEN_WRAP_EXPECTED.wrappedMintAddress);
  const [token] = await findAssociatedTokenPda({
    mint,
    owner: owner.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  return { owner, gasTank, mint, token };
}

type PlannedNode = { kind: string; message?: unknown; plans?: PlannedNode[] };

function flattenPlanned(node: PlannedNode, out: unknown[] = []): unknown[] {
  if (node.kind === "single") out.push(node.message);
  else for (const child of node.plans ?? []) flattenPlanned(child, out);
  return out;
}

/** Plans, signs and decodes `plan` the way the browser's sponsored executor does. */
export async function compileSponsoredPlan(input: {
  plan: InstructionPlan;
  context: SponsoredFixtureContext;
  /** Memo placed in every planned transaction up front (close and cash-out). */
  baseMemo: string | null;
  /** Memo appended afterwards, only when the owner does not already sign (setup). */
  memoWhenOwnerDoesNotSign?: string;
  /** Who pays the fee: the Gas Tank unless the contributor pays for their own transaction. */
  feePayerAddress?: Address;
}): Promise<FixtureTransaction[]> {
  const { context } = input;
  const planner = createTransactionPlanner({
    createTransactionMessage: () =>
      createSponsoredBaseMessage(
        createNoopSigner(input.feePayerAddress ?? context.gasTank.address),
        context.owner.address,
        input.baseMemo
      ),
    onTransactionMessageUpdated: async (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: FIXED_BLOCKHASH, lastValidBlockHeight: 1n },
        message
      )
  });
  const transactionPlan = await planner(input.plan);
  const messages = flattenPlanned(transactionPlan as unknown as PlannedNode);
  const compiled: FixtureTransaction[] = [];
  for (const planned of messages) {
    let message = planned as Parameters<typeof partiallySignTransactionMessageWithSigners>[0];
    if (input.memoWhenOwnerDoesNotSign !== undefined) {
      const ownerSigns = (message.instructions as readonly { accounts?: readonly { address: string; role: number }[] }[])
        .some((instruction) => instruction.accounts?.some((account) =>
          account.address === context.owner.address &&
          (account.role === AccountRole.READONLY_SIGNER || account.role === AccountRole.WRITABLE_SIGNER)
        ));
      if (!ownerSigns) {
        message = appendTransactionMessageInstruction({
          programAddress: address(SPL_MEMO_PROGRAM_ADDRESS),
          accounts: [{ address: context.owner.address, role: AccountRole.READONLY_SIGNER }],
          data: new TextEncoder().encode(input.memoWhenOwnerDoesNotSign)
        }, message as never) as typeof message;
      }
    }
    const partiallySigned = await partiallySignTransactionMessageWithSigners(message);
    const wire = Buffer.from(getBase64EncodedWireTransaction(partiallySigned), "base64");
    const decoded = getTransactionDecoder().decode(wire);
    compiled.push({
      wireBytes: wire.length,
      messageBytes: Uint8Array.from(decoded.messageBytes),
      message: decodeSponsoredMessage(Uint8Array.from(decoded.messageBytes))
    });
  }
  return compiled;
}

/** A compiled message exactly as the relay hands it to the allowlists. */
export function decodeSponsoredMessage(messageBytes: Uint8Array): DecodedSetupMessage {
  const body = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (body.version !== 0) throw new Error("sponsored fixtures compile version 0 messages only");
  return {
    version: body.version,
    staticAccounts: body.staticAccounts,
    header: body.header,
    instructions: body.instructions.map((instruction) => ({
      programAddressIndex: instruction.programAddressIndex,
      accountIndices: instruction.accountIndices,
      data: instruction.data
    })),
    addressTableLookups: []
  };
}

export type WalletInstruction = {
  program: string;
  /**
   * Account addresses, in order. One the message lacks is added as a read-only non-signer, which
   * is how Lighthouse's checks and the Compute Budget program reach a transaction.
   */
  accounts?: readonly string[];
  data: ArrayLike<number>;
};

export type WalletEdit = {
  /** Instructions a wallet puts ahead of the plan, as Phantom does with a priority fee. */
  before?: readonly WalletInstruction[];
  /** Instructions a wallet puts after the plan, as Phantom and Solflare do with guard assertions. */
  after?: readonly WalletInstruction[];
  /** Instructions put inside the plan, ahead of the plan's own instruction at `position`. No wallet does this. */
  between?: { position: number; instructions: readonly WalletInstruction[] };
  /** A different recent blockhash, as a wallet that does not know the original one writes. */
  lifetimeToken?: string;
};

/**
 * The message bytes a wallet hands back after it edits an unsigned transaction. The plan's own
 * instructions and accounts are untouched, so the same bytes can be put to the browser's check
 * and to the relay's allowlist.
 */
export function walletEditedMessage(messageBytes: Uint8Array, edit: WalletEdit): Uint8Array {
  const original = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (original.version !== 0) throw new Error("sponsored fixtures compile version 0 messages only");
  const staticAccounts: Address[] = [...original.staticAccounts];
  const header = { ...original.header };
  const indexOf = (account: string): number => {
    let index = staticAccounts.indexOf(account as Address);
    if (index === -1) {
      staticAccounts.push(account as Address);
      header.numReadonlyNonSignerAccounts += 1;
      index = staticAccounts.length - 1;
    }
    return index;
  };
  const compile = (instruction: WalletInstruction) => ({
    programAddressIndex: indexOf(instruction.program),
    accountIndices: (instruction.accounts ?? []).map(indexOf),
    data: Uint8Array.from(instruction.data)
  });
  const before = (edit.before ?? []).map(compile);
  const after = (edit.after ?? []).map(compile);
  const inside = (edit.between?.instructions ?? []).map(compile);
  const position = edit.between?.position ?? 0;
  return Uint8Array.from(
    getCompiledTransactionMessageEncoder().encode({
      ...original,
      header,
      staticAccounts,
      lifetimeToken: (edit.lifetimeToken ?? original.lifetimeToken) as typeof original.lifetimeToken,
      instructions: [
        ...before,
        ...original.instructions.slice(0, position),
        ...inside,
        ...original.instructions.slice(position),
        ...after
      ]
    })
  );
}

function confidentialTokenAccountData(input: {
  elgamal: ElGamalKeypair;
  ae: AeKey;
  availableBalance: bigint;
}) {
  return {
    extensions: {
      __option: "Some",
      value: [{
        __kind: "ConfidentialTransferAccount",
        approved: true,
        elgamalPubkey: input.elgamal.pubkey().toBytes(),
        pendingBalanceLow: new Uint8Array(64),
        pendingBalanceHigh: new Uint8Array(64),
        availableBalance: input.elgamal.pubkey().encryptU64(input.availableBalance).toBytes(),
        decryptableAvailableBalance: input.ae.encrypt(input.availableBalance).toBytes(),
        allowConfidentialCredits: true,
        allowNonConfidentialCredits: true,
        pendingBalanceCreditCounter: 0n,
        maximumPendingBalanceCreditCounter: 65_536n,
        expectedPendingBalanceCreditCounter: 0n,
        actualPendingBalanceCreditCounter: 0n
      }]
    }
  };
}

/** The sponsored confidential-account setup exactly as `setupConfidentialAccount` builds it. */
export async function buildSetupFixture(setupMemo: string) {
  const context = await createFixtureContext();
  const elgamal = new ElGamalKeypair();
  const ae = new AeKey();
  const plan = await getCreateConfidentialTransferAccountInstructionPlan({
    payer: createNoopSigner(context.gasTank.address),
    owner: createNoopSigner(context.owner.address),
    mint: context.mint,
    token: context.token,
    rpc: rentRpc,
    elgamalKeypair: elgamal,
    aesKey: ae,
    includeConfidentialTransferFeeAmount: false
  } as never);
  return {
    context,
    transactions: await compileSponsoredPlan({
      plan, context, baseMemo: null, memoWhenOwnerDoesNotSign: setupMemo
    })
  };
}

/** Sponsored close exactly as `closeConfidentialAccount` builds it: empty the account, then close it. */
export async function buildCloseFixture(closeMemo: string) {
  const context = await createFixtureContext();
  const elgamal = new ElGamalKeypair();
  const ae = new AeKey();
  const emptyPlan = await buildSponsoredEmptyAccountPlan({
    token: context.token,
    tokenAccount: confidentialTokenAccountData({ elgamal, ae, availableBalance: 0n }),
    elgamalKeypair: elgamal,
    rpc: rentRpc,
    owner: context.owner.address,
    gasTank: context.gasTank.address
  } as never);
  const closePlan = buildSponsoredCloseAccountPlan({
    token: context.token,
    owner: context.owner.address
  });
  return {
    context,
    emptyTransactions: await compileSponsoredPlan({ plan: emptyPlan, context, baseMemo: closeMemo }),
    closeTransactions: await compileSponsoredPlan({ plan: closePlan, context, baseMemo: closeMemo })
  };
}

/**
 * Applying the pending balance exactly as `applyConfidentialPendingBalance` builds it when the
 * Gas Tank pays: one instruction behind the cash-out memo.
 */
export async function buildApplyFixture(cashOutMemo: string) {
  const context = await createFixtureContext();
  const elgamal = new ElGamalKeypair();
  const ae = new AeKey();
  const plan = buildApplyPendingBalancePlan({
    token: context.token,
    tokenAccount: confidentialTokenAccountData({ elgamal, ae, availableBalance: 5_000_000n }),
    elgamalSecretKey: elgamal.secret(),
    aesKey: ae,
    owner: context.owner.address
  } as never);
  return {
    context,
    transactions: await compileSponsoredPlan({ plan, context, baseMemo: cashOutMemo })
  };
}

/** Sponsored confidential withdrawal exactly as `withdrawConfidentialBalance` builds it. */
export async function buildWithdrawFixture(cashOutMemo: string, amount = 1_000_000n) {
  const context = await createFixtureContext();
  const elgamal = new ElGamalKeypair();
  const ae = new AeKey();
  const plan = await buildSponsoredWithdrawPlan({
    token: context.token,
    mint: context.mint,
    tokenAccount: confidentialTokenAccountData({ elgamal, ae, availableBalance: 5_000_000n }),
    amount,
    decimals: 6,
    elgamalKeypair: elgamal,
    aesKey: ae,
    rpc: rentRpc,
    owner: context.owner.address,
    gasTank: context.gasTank.address
  } as never);
  return {
    context,
    transactions: await compileSponsoredPlan({ plan, context, baseMemo: cashOutMemo })
  };
}

/**
 * The contributor-paid withdrawal exactly as `withdrawConfidentialBalance` builds it when
 * the contributor pays their own fee: the original inline range proof plan, no memo.
 */
export async function buildOwnWalletWithdrawFixture(amount = 1_000_000n) {
  const context = await createFixtureContext();
  const elgamal = new ElGamalKeypair();
  const ae = new AeKey();
  const plan = await getConfidentialWithdrawInstructionPlan({
    token: context.token,
    mint: context.mint,
    tokenAccount: confidentialTokenAccountData({ elgamal, ae, availableBalance: 5_000_000n }),
    authority: createNoopSigner(context.owner.address),
    amount,
    decimals: 6,
    elgamalKeypair: elgamal,
    aesKey: ae,
    payer: createNoopSigner(context.owner.address),
    rpc: rentRpc
  } as never);
  return {
    context,
    transactions: await compileSponsoredPlan({
      plan,
      context,
      baseMemo: null,
      feePayerAddress: context.owner.address
    })
  };
}

/**
 * Sponsored Circle USDC unwrap exactly as `unwrapWrappedUsdcToCircleUsdc` builds it: the Gas Tank
 * funds a missing Circle-USDC account (`createDestinationAccount`, the default) or the plan is the
 * unwrap alone because the account exists. `destinationAccountFunder: "owner"` builds the retired
 * shape in which the contributor paid the rent of a Gas-Tank-sponsored transaction.
 */
export async function buildUnwrapFixture(
  cashOutMemo: string,
  amount = 1_000_000n,
  options: {
    createDestinationAccount?: boolean;
    destinationAccountFunder?: "gas_tank" | "owner";
  } = {}
) {
  const context = await createFixtureContext();
  const built = await buildWrappedUsdcUnwrapPlan({
    ownerAddress: context.owner.address,
    wrappedMintAddress: DEVNET_TOKEN_WRAP_EXPECTED.wrappedMintAddress,
    unwrappedMintAddress: DEVNET_TOKEN_WRAP_EXPECTED.unwrappedMintAddress,
    tokenWrapProgramAddress: DEVNET_TOKEN_WRAP_EXPECTED.programAddress,
    amount,
    createDestinationAccount: options.createDestinationAccount ?? true,
    destinationAccountFunderAddress: options.destinationAccountFunder === "owner"
      ? context.owner.address
      : context.gasTank.address
  });
  const template = await buildWrappedUsdcUnwrapPlan({
    ownerAddress: context.owner.address,
    wrappedMintAddress: DEVNET_TOKEN_WRAP_EXPECTED.wrappedMintAddress,
    unwrappedMintAddress: DEVNET_TOKEN_WRAP_EXPECTED.unwrappedMintAddress,
    tokenWrapProgramAddress: DEVNET_TOKEN_WRAP_EXPECTED.programAddress,
    amount: 1n
  });
  const unwrapInstruction = (template.plan as { plans: { kind: string; instruction: { programAddress: string; accounts?: readonly { address: string }[] } }[] })
    .plans.find((step) => step.kind === "single" && step.instruction.programAddress === DEVNET_TOKEN_WRAP_EXPECTED.programAddress)!
    .instruction;
  const expectation: ContributorUnwrapExpectation = {
    tokenWrapProgramAddress: DEVNET_TOKEN_WRAP_EXPECTED.programAddress,
    circleMintAddress: DEVNET_TOKEN_WRAP_EXPECTED.unwrappedMintAddress,
    circleTokenAccountAddress: built.destinationTokenAccount,
    unwrapAccounts: (unwrapInstruction.accounts ?? []).map((account) => account.address)
  };
  return {
    context,
    expectation,
    transactions: await compileSponsoredPlan({ plan: built.plan, context, baseMemo: cashOutMemo })
  };
}

export { TOKEN_2022_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS };

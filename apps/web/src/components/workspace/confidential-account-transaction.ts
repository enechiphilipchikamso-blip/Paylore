"use client";

import {
  CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO,
  CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO
} from "../../server/sponsored-authorization-memos";
import {
  confidentialAccountCloseSponsorshipUrl,
  ownWalletCanAffordAccountCreation,
  ownWalletCanPayNetworkFee,
  planUnwrapAccountFunding,
  type CashOutPayer
} from "./cash-out-fee-payer";
import { OWN_WALLET_NO_SOL_FOR_FEE_MESSAGE } from "./gas-tank-error-messages";
import { createSponsoredBaseMessage } from "./sponsored-transaction-planner";
import {
  buildApplyPendingBalancePlan,
  buildSponsoredCloseAccountPlan,
  buildSponsoredEmptyAccountPlan,
  buildSponsoredWithdrawPlan
} from "./sponsored-contributor-plans";
import {
  newSponsoredOperationKey,
  requestSponsorshipPolicy,
  submitSponsoredTransaction
} from "./sponsored-relay-client";
import {
  getCreateConfidentialTransferAccountInstructionPlan,
  fetchConfidentialTransferBalance,
  getConfidentialWithdrawInstructionPlan
} from "@solana-program/token-2022/confidential";
import { getConfidentialAccountClosureBlocker } from "./confidential-account-closure-policy";
import {
  assertConfidentialAccountAutoApproval,
  assertExactConfidentialWithdrawal
} from "./confidential-operation-sequence";
import { buildWrappedUsdcUnwrapPlan, buildWrappedUsdcWrapPlan } from "./token-wrap-transaction";
import {
  assertDevnetTokenWrapIdentity,
  assertDevnetTokenWrapProgramAccount,
  assertExactFinalizedUnwrapBalances,
  assertExpectedAssociatedTokenAccount
} from "./token-wrap-compatibility";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  fetchMint,
  fetchToken,
  findAssociatedTokenPda
} from "@solana-program/token-2022";
import {
  AeKey,
  ElGamalKeypair,
  ElGamalSecretKey
} from "@solana/zk-sdk/bundler";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  createNoopSigner,
  createSolanaRpc,
  getTransactionDecoder,
  createTransactionMessage,
  createTransactionPlanExecutor,
  createTransactionPlanner,
  fetchEncodedAccount,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  isSome,
  partiallySignTransactionMessageWithSigners,
  signature,
  signatureBytes,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Signature,
  type InstructionPlan
} from "@solana/kit";
import type { findAuthenticatedWallet } from "./authenticated-wallet";
import { SOLANA_WALLET_CHAIN, browserSolanaRpcUrl } from "./solana-network";
import { unwrapPlanFailure } from "./transaction-plan-outcome";
import { assertWalletKeptSponsoredMessage } from "./sponsored-wallet-signature";

type Wallet = Awaited<ReturnType<typeof findAuthenticatedWallet>>;
const FINALITY_TIMEOUT_MS = 120_000;
const MEMO_PROGRAM_ADDRESS = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const SETUP_AUTHORIZATION_MEMO = new TextEncoder().encode(
  "Paylore confidential-account setup authorization"
);

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

async function deriveWalletKeys(wallet: Wallet) {
  const signMessage = wallet.signMessage;
  if (!signMessage) {
    throw new Error(
      "This wallet cannot securely derive the confidential account keys required for this operation."
    );
  }
  const owner = address(wallet.account.address);
  const signer = {
    address: owner,
    signMessages: async (messages: readonly { content: Uint8Array }[]) => {
      const outputs = await signMessage(
        ...messages.map((message) => ({
          account: wallet.account,
          message: message.content
        }))
      );
      return outputs.map((output) => {
        const matchingMessage = messages.find((message) =>
          sameBytes(message.content, output.signedMessage)
        );
        if (
          !matchingMessage ||
          (output.signatureType !== undefined &&
            output.signatureType !== "ed25519") ||
          output.signature.length !== 64
        ) {
          throw new Error(
            "The wallet did not return an exact Ed25519 confidential-key derivation signature."
          );
        }
        return { [owner]: signatureBytes(output.signature) };
      });
    }
  };
  return { owner, keys: await import("@solana-program/token-2022/confidential").then(
    ({ deriveConfidentialKeys }) => deriveConfidentialKeys({ signer })
  ) };
}

type SponsorshipOptions = {
  feePayerAddress: string;
  relayUrl: string;
  /**
   * Memo carrying the contributor's own signature on a Gas-Tank-paid transaction.
   * Close and cash-out put it in every planned transaction from the start, so the
   * planner budgets its bytes while packing. Setup leaves this unset and appends
   * its own memo only to the transactions in which the contributor signs nothing.
   */
  authorizationMemo?: string;
  /**
   * Cash-out only: one key for every transaction of this plan. The server binds the proof
   * accounts the Gas Tank funds, and the withdrawal, to the operation this key names.
   */
  operationKey?: string;
};

/** The relay options for a cash-out paid by the Gas Tank; nothing for the contributor's own wallet. */
function cashOutSponsorship(payer: CashOutPayer): SponsorshipOptions | undefined {
  return payer.kind === "workspace_gas_tank"
    ? {
        feePayerAddress: payer.feePayerAddress,
        relayUrl: payer.relayUrl,
        authorizationMemo: CONTRIBUTOR_CASH_OUT_AUTHORIZATION_MEMO,
        operationKey: newSponsoredOperationKey()
      }
    : undefined;
}

async function executePlan(
  wallet: Wallet,
  plan: InstructionPlan,
  sponsorship?: SponsorshipOptions,
  simulation?: { only: boolean }
): Promise<string[]> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  const feePayer = createNoopSigner(
    sponsorship ? address(sponsorship.feePayerAddress) : owner
  );
  const planner = createTransactionPlanner({
    createTransactionMessage: () =>
      sponsorship?.authorizationMemo !== undefined
        ? createSponsoredBaseMessage(feePayer, owner, sponsorship.authorizationMemo)
        : setTransactionMessageFeePayerSigner(
            feePayer,
            createTransactionMessage({ version: 0 })
          ),
    onTransactionMessageUpdated: async (message) => {
      const latest = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      return setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(latest.value.blockhash),
          lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight)
        },
        message
      );
    }
  });
  const transactionPlan = await planner(plan);
  const signatures: string[] = [];
  // Steps run in plan order, one wallet prompt at a time. The concurrent executor
  // started "verify proof" before "create proof account" had landed, so the wallet
  // was asked to sign transactions that could not succeed.
  const executor = createTransactionPlanExecutor({
    executeTransactionMessage: async (_context, message) => {
      const contributorAlreadySigns = message.instructions.some((instruction) =>
        instruction.accounts?.some((account) =>
          account.address === owner &&
          (account.role === AccountRole.READONLY_SIGNER ||
            account.role === AccountRole.WRITABLE_SIGNER)
        )
      );
      const authorizedMessage = sponsorship &&
        sponsorship.authorizationMemo === undefined &&
        !contributorAlreadySigns
        ? appendTransactionMessageInstruction({
            programAddress: address(MEMO_PROGRAM_ADDRESS),
            accounts: [{ address: owner, role: AccountRole.READONLY_SIGNER }],
            data: SETUP_AUTHORIZATION_MEMO
          }, message)
        : message;
      // The planner stamps every step with a blockhash before the first one runs, so
      // later steps reached the wallet with an aged one, and a just-confirmed
      // blockhash can be unknown to the wallet's own RPC node. Solflare then reports
      // a devnet transaction as "for mainnet" or replaces the blockhash itself. Each
      // step therefore gets a finalized blockhash, known to every node, right before
      // the wallet sees it.
      const latest = await rpc.getLatestBlockhash({ commitment: "finalized" }).send();
      const currentMessage = setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(latest.value.blockhash),
          lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight)
        },
        authorizedMessage
      );
      const partiallySigned =
        await partiallySignTransactionMessageWithSigners(currentMessage);
      const encoded = getBase64EncodedWireTransaction(partiallySigned);
      const transaction = Uint8Array.from(atob(encoded), (character) =>
        character.charCodeAt(0)
      );
      if (simulation) {
        const result = await rpc.simulateTransaction(encoded, {
          encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true
        }).send();
        if (result.value.err !== null) throw new Error("The configured Token Wrap program failed read-only simulation. No transaction was submitted.");
        if (simulation.only) return { signature: signature("1".repeat(64)) };
      }
      if (sponsorship) {
        if (!wallet.signTransaction) {
          throw new Error(
            "This wallet cannot partially authorize company-sponsored transactions. No sponsored transaction was sent."
          );
        }
        const [signed] = await wallet.signTransaction({
          account: wallet.account,
          chain: SOLANA_WALLET_CHAIN,
          transaction
        });
        const originalDecoded = getTransactionDecoder().decode(transaction);
        const signedDecoded = getTransactionDecoder().decode(signed.signedTransaction);
        // A refreshed blockhash and the priority-fee and guard instructions wallets add
        // are accepted; any other change throws here, naming what changed.
        assertWalletKeptSponsoredMessage(
          Uint8Array.from(originalDecoded.messageBytes),
          Uint8Array.from(signedDecoded.messageBytes)
        );
        if (!signedDecoded.signatures[owner] ||
            signedDecoded.signatures[owner]!.every((byte) => byte === 0)) {
          throw new Error(
            "The wallet did not authorize the sponsored transaction. No transaction was submitted."
          );
        }
        const transactionBase64 = btoa(
          Array.from(signed.signedTransaction, (byte) =>
            String.fromCharCode(byte)
          ).join("")
        );
        // The relay sends it, this waits for the network to finalize it, and the relay
        // then confirms that final state. Only a confirmed `finalized` counts as done.
        const finalizedSignature = await submitSponsoredTransaction({
          relayUrl: sponsorship.relayUrl,
          transactionBase64,
          ...(sponsorship.operationKey ? { operationKey: sponsorship.operationKey } : {}),
          waitForFinality: (encoded) => waitForFinality(rpc, signature(encoded))
        });
        signatures.push(finalizedSignature);
        return { signature: signature(finalizedSignature) };
      }
      const [result] = await wallet.signAndSendTransaction({
        account: wallet.account,
        chain: SOLANA_WALLET_CHAIN,
        transaction
      });
      const encodedSignature = getBase58Decoder().decode(result.signature);
      const transactionSignature = signature(encodedSignature);
      signatures.push(encodedSignature);
      // The next step needs this one confirmed, not finalized: waiting for
      // finality between dependent steps doubled the time of every cash-out.
      await waitForConfirmation(rpc, transactionSignature);
      return { signature: transactionSignature };
    }
  });
  try {
    await executor(transactionPlan);
  } catch (error) {
    // The executor wraps whatever a step threw in a generic "failed to execute the
    // plan" error. Callers (and the contributor) need the step's own error.
    throw unwrapPlanFailure(error);
  }
  // Everything is final before the operation is reported as done.
  await Promise.all(signatures.map((encoded) => waitForFinality(rpc, signature(encoded))));
  return signatures;
}

async function waitForConfirmation(
  rpc: ReturnType<typeof createSolanaRpc>,
  transactionSignature: Signature
): Promise<void> {
  const deadline = Date.now() + FINALITY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await rpc
      .getSignatureStatuses([transactionSignature], { searchTransactionHistory: true })
      .send();
    const status = result.value[0];
    if (status?.err) {
      throw new Error("The confidential-account transaction failed on Solana.");
    }
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => window.setTimeout(resolve, 500));
  }
  throw new Error(
    `The transaction was submitted but has not confirmed: ${transactionSignature}`
  );
}

async function waitForFinality(
  rpc: ReturnType<typeof createSolanaRpc>,
  transactionSignature: Signature
): Promise<void> {
  const deadline = Date.now() + FINALITY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await rpc
      .getSignatureStatuses([transactionSignature], { searchTransactionHistory: true })
      .send();
    const status = result.value[0];
    if (status?.err) {
      throw new Error("The confidential-account transaction failed on Solana.");
    }
    if (status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => window.setTimeout(resolve, 1_000));
  }
  throw new Error(
    `The transaction was submitted but has not finalized: ${transactionSignature}`
  );
}

function requireConfidentialMintExtensions(
  extensions: readonly { __kind: string }[]
): boolean {
  if (!extensions.some((extension) => extension.__kind === "ConfidentialTransferMint")) {
    throw new Error(
      "The configured wrapped-USDC mint is not initialized with Token-2022 confidential transfers."
    );
  }
  return extensions.some((extension) => extension.__kind === "TransferFeeConfig");
}

export async function setupConfidentialAccount(
  wallet: Wallet,
  mintAddress: string,
  sponsorship: { feePayerAddress: string; relayUrl: string }
): Promise<{ tokenAccountAddress: string; signature: string }> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const mint = address(mintAddress);
  const mintAccount = await fetchMint(rpc, mint);
  const mintExtensions = isSome(mintAccount.data.extensions)
    ? mintAccount.data.extensions.value
    : [];
  requireConfidentialMintExtensions(mintExtensions);
  const confidentialTransferMint = mintExtensions.find(
    (extension) => extension.__kind === "ConfidentialTransferMint"
  ) as { autoApproveNewAccounts?: boolean } | undefined;
  assertConfidentialAccountAutoApproval({
    confidentialTransferExtensionPresent: confidentialTransferMint !== undefined,
    autoApproveNewAccounts: confidentialTransferMint?.autoApproveNewAccounts === true
  });
  const includeConfidentialTransferFeeAmount = mintExtensions.some(
    (extension) => extension.__kind === "TransferFeeConfig"
  );
  const { owner, keys } = await deriveWalletKeys(wallet);
  const secretKey = ElGamalSecretKey.fromBytes(keys.elgamalKeypair.secretKey);
  const elgamalKeypair = ElGamalKeypair.fromSecretKey(secretKey);
  const aeKey = AeKey.fromBytes(keys.aeKey);
  try {
    const [tokenAccount] = await findAssociatedTokenPda({
      mint,
      owner,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
    });
    const plan = await getCreateConfidentialTransferAccountInstructionPlan({
      payer: createNoopSigner(address(sponsorship.feePayerAddress)),
      owner: createNoopSigner(owner),
      mint,
      token: tokenAccount,
      rpc,
      elgamalKeypair,
      aesKey: aeKey,
      includeConfidentialTransferFeeAmount
    });
    const signatures = await executePlan(wallet, plan, sponsorship);
    const signature = signatures.at(-1);
    if (!signature) {
      throw new Error("Company-sponsored setup did not produce a transaction signature.");
    }
    return { tokenAccountAddress: tokenAccount, signature };
  } finally {
    secretKey.free();
    elgamalKeypair.free();
    aeKey.free();
    keys.elgamalKeypair.secretKey.fill(0);
    keys.aeKey.fill(0);
  }
}

export async function getConfidentialBalances(
  wallet: Wallet,
  mintAddress: string,
  tokenAccountAddress: string
) {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const { keys } = await deriveWalletKeys(wallet);
  const secretKey = ElGamalSecretKey.fromBytes(keys.elgamalKeypair.secretKey);
  const elgamalKeypair = ElGamalKeypair.fromSecretKey(secretKey);
  const aeKey = AeKey.fromBytes(keys.aeKey);
  try {
    const mint = address(mintAddress);
    const mintAccount = await fetchMint(rpc, mint);
    requireConfidentialMintExtensions(
      isSome(mintAccount.data.extensions)
        ? mintAccount.data.extensions.value
        : []
    );
    const tokenAccount = address(tokenAccountAddress);
    const { data } = await fetchToken(rpc, tokenAccount);
    return {
      ...await fetchConfidentialTransferBalance({
        token: tokenAccount,
        rpc,
        elgamalSecretKey: secretKey,
        aesKey: aeKey
      }),
      publicBalance: data.amount
    };
  } finally {
    secretKey.free();
    elgamalKeypair.free();
    aeKey.free();
    keys.elgamalKeypair.secretKey.fill(0);
    keys.aeKey.fill(0);
  }
}

/**
 * Closes the contributor's confidential account. The workspace Gas Tank pays the
 * network fee and the temporary proof rent, and the contributor authorizes every
 * transaction with their own signature. There is deliberately no path that charges
 * the contributor's wallet: if sponsorship is not available this throws a
 * {@link SponsoredRelayError} whose message is the single neutral sentence, and
 * nothing is signed or sent. Any rent the closed account returns goes to the
 * contributor.
 */
export async function closeConfidentialAccount(
  wallet: Wallet,
  mintAddress: string,
  tokenAccountAddress: string,
  eligibility: { ownerWalletAddress: string; accountStatus: string; hasOpenAllocations: boolean },
  workspaceId: string
): Promise<string[]> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  const mint = address(mintAddress);
  const token = address(tokenAccountAddress);
  const [expectedToken] = await findAssociatedTokenPda({
    mint,
    owner,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  if (expectedToken !== token) {
    throw new Error("The confidential account does not belong to this wallet.");
  }

  // Ask for sponsorship before the wallet is asked for anything: without it the
  // account cannot be closed, so there is nothing to prompt for.
  const relayUrl = confidentialAccountCloseSponsorshipUrl(workspaceId);
  const policy = await requestSponsorshipPolicy(relayUrl, mintAddress);
  const sponsorship: SponsorshipOptions = {
    feePayerAddress: policy.feePayerAddress,
    relayUrl,
    authorizationMemo: CONFIDENTIAL_ACCOUNT_CLOSE_AUTHORIZATION_MEMO
  };

  const { keys } = await deriveWalletKeys(wallet);
  const secretKey = ElGamalSecretKey.fromBytes(keys.elgamalKeypair.secretKey);
  const elgamalKeypair = ElGamalKeypair.fromSecretKey(secretKey);
  const aeKey = AeKey.fromBytes(keys.aeKey);
  try {
    const tokenAccount = await fetchToken(rpc, token);
    const balance = await fetchConfidentialTransferBalance({
      token,
      rpc,
      elgamalSecretKey: secretKey,
      aesKey: aeKey
    });
    const blocker = getConfidentialAccountClosureBlocker({
      connectedWalletAddress: owner,
      ownerWalletAddress: eligibility.ownerWalletAddress,
      accountStatus: eligibility.accountStatus,
      hasOpenAllocations: eligibility.hasOpenAllocations,
      publicBalance: tokenAccount.data.amount,
      pendingBalance: balance.pendingBalance,
      availableBalance: balance.availableBalance
    });
    if (blocker) {
      const messages: Record<typeof blocker, string> = {
        confidential_account_owner_mismatch: "The connected wallet does not own this confidential account.",
        confidential_account_not_ready: "This confidential account is not verified as ready to close.",
        outstanding_compensation_obligation: "This account cannot be closed while qualifying compensation obligations remain.",
        confidential_balance_unavailable: "The account balances could not be verified. Refresh the balance and try again.",
        confidential_account_balance_not_zero: "This account cannot be closed yet. Resolve all public, pending and available balances before trying again."
      };
      throw new Error(messages[blocker]);
    }

    const emptyPlan = await buildSponsoredEmptyAccountPlan({
      token,
      tokenAccount: tokenAccount.data,
      elgamalKeypair,
      rpc,
      owner,
      gasTank: address(policy.feePayerAddress)
    });
    const emptySignatures = await executePlan(wallet, emptyPlan, sponsorship);
    return [
      ...emptySignatures,
      ...(await executePlan(wallet, buildSponsoredCloseAccountPlan({ token, owner }), sponsorship))
    ];
  } finally {
    secretKey.free();
    elgamalKeypair.free();
    aeKey.free();
    keys.elgamalKeypair.secretKey.fill(0);
    keys.aeKey.fill(0);
  }
}

/**
 * Moves the pending confidential balance into the available balance, which a withdrawal needs.
 * Like every other cash-out step, the workspace Gas Tank pays the network fee first; only when it
 * cannot does the contributor choose to pay with their own wallet (see `runCashOutWithFeePayerChoice`).
 * The balances are read again with the same derived keys, so the caller does not need a second
 * key-derivation signature in the wallet just to show the result.
 */
export async function applyConfidentialPendingBalance(
  wallet: Wallet,
  mintAddress: string,
  tokenAccountAddress: string,
  payer: CashOutPayer
): Promise<{
  signatures: string[];
  balances: { availableBalance: bigint; pendingBalance: bigint; publicBalance: bigint } | null;
}> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  const token = address(tokenAccountAddress);
  if (payer.kind === "contributor_wallet") {
    const walletBalance = await rpc.getBalance(owner, { commitment: "confirmed" }).send();
    if (!ownWalletCanPayNetworkFee({ walletLamports: walletBalance.value })) {
      throw new Error(OWN_WALLET_NO_SOL_FOR_FEE_MESSAGE);
    }
  }
  const { keys } = await deriveWalletKeys(wallet);
  const secretKey = ElGamalSecretKey.fromBytes(keys.elgamalKeypair.secretKey);
  const elgamalKeypair = ElGamalKeypair.fromSecretKey(secretKey);
  const aeKey = AeKey.fromBytes(keys.aeKey);
  try {
    const { data: tokenAccount } = await fetchToken(rpc, token);
    const before = await fetchConfidentialTransferBalance({
      token, rpc, elgamalSecretKey: secretKey, aesKey: aeKey
    });
    if (before.pendingBalance === 0n) {
      throw new Error("There is no pending balance to apply. No transaction was submitted.");
    }
    const plan = buildApplyPendingBalancePlan({
      token,
      tokenAccount,
      owner,
      elgamalSecretKey: secretKey,
      aesKey: aeKey
    });
    const signatures = await executePlan(wallet, plan, cashOutSponsorship(payer));
    try {
      const { data: after } = await fetchToken(rpc, token);
      const balances = await fetchConfidentialTransferBalance({
        token, rpc, elgamalSecretKey: secretKey, aesKey: aeKey
      });
      return {
        signatures,
        balances: {
          availableBalance: balances.availableBalance,
          pendingBalance: balances.pendingBalance,
          publicBalance: after.amount
        }
      };
    } catch {
      // The apply is final; only the confirmation read failed. The caller offers a balance check.
      return { signatures, balances: null };
    }
  } finally {
    secretKey.free();
    elgamalKeypair.free();
    aeKey.free();
    keys.elgamalKeypair.secretKey.fill(0);
    keys.aeKey.fill(0);
  }
}

/**
 * Withdraws available confidential balance to the contributor's public token
 * account. The plan is built from scratch for the given payer: with the Gas Tank
 * it is the sponsored record-staged plan relayed for the Gas Tank's signature, and
 * with the contributor's wallet it is the contributor-paid plan the wallet signs
 * and sends itself. Nothing signed for one payer is ever reused for the other.
 */
export async function withdrawConfidentialBalance(
  wallet: Wallet,
  mintAddress: string,
  tokenAccountAddress: string,
  amountBaseUnits: bigint,
  decimals: number,
  payer: CashOutPayer
): Promise<string[]> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  const token = address(tokenAccountAddress);
  const mint = address(mintAddress);
  const { keys } = await deriveWalletKeys(wallet);
  const secretKey = ElGamalSecretKey.fromBytes(keys.elgamalKeypair.secretKey);
  const elgamalKeypair = ElGamalKeypair.fromSecretKey(secretKey);
  const aeKey = AeKey.fromBytes(keys.aeKey);
  try {
    if (amountBaseUnits <= 0n) {
      throw new Error("Enter a positive amount to withdraw.");
    }
    const { data: tokenAccount } = await fetchToken(rpc, token);
    const confidentialBefore = await fetchConfidentialTransferBalance({
      token, rpc, elgamalSecretKey: secretKey, aesKey: aeKey
    });
    if (confidentialBefore.availableBalance < amountBaseUnits) {
      throw new Error("The available confidential balance is lower than the requested withdrawal. Apply pending funds first if needed.");
    }
    const publicBefore = await readFinalizedTokenAccountBalance(rpc, token);
    const plan = payer.kind === "workspace_gas_tank"
      ? await buildSponsoredWithdrawPlan({
          token,
          mint,
          tokenAccount,
          amount: amountBaseUnits,
          decimals,
          elgamalKeypair,
          aesKey: aeKey,
          rpc,
          owner,
          gasTank: address(payer.feePayerAddress)
        })
      : await getConfidentialWithdrawInstructionPlan({
          token,
          mint,
          tokenAccount,
          authority: createNoopSigner(owner),
          amount: amountBaseUnits,
          decimals,
          elgamalKeypair,
          aesKey: aeKey,
          payer: createNoopSigner(owner),
          rpc
        });
    const signatures = await executePlan(wallet, plan, cashOutSponsorship(payer));
    const transactionSignature = signatures.at(-1);
    if (!transactionSignature) {
      throw new Error("The confidential withdrawal did not return a transaction signature.");
    }
    try {
      const confidentialAfter = await fetchConfidentialTransferBalance({
        token, rpc, elgamalSecretKey: secretKey, aesKey: aeKey
      });
      const publicAfter = await readFinalizedTokenAccountBalance(rpc, token);
      assertExactConfidentialWithdrawal({
        amountBaseUnits,
        availableBefore: confidentialBefore.availableBalance,
        availableAfter: confidentialAfter.availableBalance,
        publicBefore,
        publicAfter,
        transactionSignature
      });
    } catch (error) {
      throw new Error(
        `The withdrawal transaction finalized, but the exact confidential debit and public-token credit could not be reconciled. Do not submit a duplicate withdrawal. Transaction: ${transactionSignature}`,
        { cause: error }
      );
    }
    return signatures;
  } finally {
    secretKey.free();
    elgamalKeypair.free();
    aeKey.free();
    keys.elgamalKeypair.secretKey.fill(0);
    keys.aeKey.fill(0);
  }
}

async function readFinalizedTokenAccountBalance(
  rpc: ReturnType<typeof createSolanaRpc>,
  tokenAccountAddress: string
): Promise<bigint> {
  const result = await rpc
    .getTokenAccountBalance(address(tokenAccountAddress), { commitment: "finalized" })
    .send();
  if (!/^\d+$/.test(result.value.amount)) {
    throw new Error("The finalized token-account balance response was invalid.");
  }
  return BigInt(result.value.amount);
}

/** A classic SPL Token account, which is what the contributor's Circle-USDC token account is. */
const CLASSIC_TOKEN_ACCOUNT_SPACE_BYTES = 165n;
/** Who pays the one-time rent for creating the Circle-USDC token account, when it has to be created. */
export type UnwrapAccountRentPayer = CashOutPayer["kind"];

/** What a checked unwrap plan will charge for the contributor's Circle-USDC token account. */
export type UnwrapAccountRentSummary = Pick<
  WrappedUsdcUnwrapPreflight,
  "createsDestinationAccount" | "destinationAccountRentPayer"
>;

export type WrappedUsdcUnwrapPreflight = {
  plan: InstructionPlan;
  sourceTokenAccount: string;
  destinationTokenAccount: string;
  unwrappedEscrow: string;
  sourceBalanceBefore: bigint;
  destinationBalanceBefore: bigint;
  /** `true` when the Circle-USDC token account does not exist yet and this plan creates it. */
  createsDestinationAccount: boolean;
  /** Who funds that creation (the same payer as the network fee), or `null` when none is created. */
  destinationAccountRentPayer: UnwrapAccountRentPayer | null;
};


type ReserveWrapPreflightP4b = {
  sourceTokenAccount: string;
  destinationTokenAccount: string;
  expectedWrappedMintAddress: string;
};

async function verifyWrappedUsdcWrapPlanP4b(
  wallet: Wallet,
  input: {
    walletAddress: string;
    reserveAddress: string;
    reserveTokenAccountAddress: string;
    wrappedMintAddress: string;
    unwrappedMintAddress: string;
    tokenWrapProgramAddress: string;
    amountBaseUnits: bigint;
  }
): Promise<ReserveWrapPreflightP4b> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  if (owner !== input.walletAddress) {
    throw new Error("The connected wallet changed after the funding check. No transaction was submitted.");
  }
  const tokenWrapProgram = address(input.tokenWrapProgramAddress);
  const wrappedMint = address(input.wrappedMintAddress);
  const unwrappedMint = address(input.unwrappedMintAddress);
  const programAccount = await fetchEncodedAccount(rpc, tokenWrapProgram);
  assertDevnetTokenWrapProgramAccount({
    programAddress: input.tokenWrapProgramAddress,
    ownerProgramAddress: programAccount.exists ? programAccount.programAddress : "",
    executable: programAccount.exists && programAccount.executable === true
  });
  const [wrappedMintAccount, unwrappedMintAccount] = await Promise.all([
    fetchEncodedAccount(rpc, wrappedMint),
    fetchEncodedAccount(rpc, unwrappedMint)
  ]);
  if (!wrappedMintAccount.exists || wrappedMintAccount.programAddress !== TOKEN_2022_PROGRAM_ADDRESS) {
    throw new Error("The configured wrapped-USDC mint is missing or is not owned by Token-2022. No transaction was submitted.");
  }
  if (!unwrappedMintAccount.exists || unwrappedMintAccount.programAddress !== TOKEN_PROGRAM_ADDRESS) {
    throw new Error("Circle USDC is missing or is not owned by the classic SPL Token program. No transaction was submitted.");
  }
  const built = await buildWrappedUsdcWrapPlan({
    ownerAddress: input.walletAddress,
    reserveAddress: input.reserveAddress,
    reserveTokenAccountAddress: input.reserveTokenAccountAddress,
    wrappedMintAddress: input.wrappedMintAddress,
    unwrappedMintAddress: input.unwrappedMintAddress,
    tokenWrapProgramAddress: input.tokenWrapProgramAddress,
    amount: input.amountBaseUnits
  });
  const [wrappedMintData, unwrappedMintData] = await Promise.all([
    fetchMint(rpc, wrappedMint),
    fetchMint(rpc, unwrappedMint)
  ]);
  assertDevnetTokenWrapIdentity({
    programAddress: input.tokenWrapProgramAddress,
    wrappedMintAddress: input.wrappedMintAddress,
    unwrappedMintAddress: input.unwrappedMintAddress,
    wrappedMintProgramAddress: wrappedMintAccount.programAddress,
    unwrappedMintProgramAddress: unwrappedMintAccount.programAddress,
    derivedWrappedMintAddress: built.expectedWrappedMintAddress,
    wrappedMintDecimals: wrappedMintData.data.decimals,
    unwrappedMintDecimals: unwrappedMintData.data.decimals
  });
  requireConfidentialMintExtensions(
    isSome(wrappedMintData.data.extensions) ? wrappedMintData.data.extensions.value : []
  );
  const [sourceAccount, destinationAccount] = await Promise.all([
    fetchEncodedAccount(rpc, address(built.sourceTokenAccount)),
    fetchEncodedAccount(rpc, address(built.destinationTokenAccount))
  ]);
  if (!sourceAccount.exists || sourceAccount.programAddress !== TOKEN_PROGRAM_ADDRESS) {
    throw new Error("Your wallet's ordinary Circle USDC token account is missing. No transaction was submitted.");
  }
  if (!destinationAccount.exists || destinationAccount.programAddress !== TOKEN_2022_PROGRAM_ADDRESS) {
    throw new Error("The Reserve's wrapped-USDC Token-2022 account is missing. No transaction was submitted.");
  }
  const [sourceToken, destinationToken] = await Promise.all([
    fetchToken(rpc, address(built.sourceTokenAccount)),
    fetchToken(rpc, address(built.destinationTokenAccount))
  ]);
  if (sourceToken.data.owner !== owner || sourceToken.data.mint !== input.unwrappedMintAddress) {
    throw new Error("Your source token account is not owned by the connected wallet and Circle USDC mint. No transaction was submitted.");
  }
  if (sourceToken.data.amount < input.amountBaseUnits) {
    throw new Error("Your wallet does not have enough ordinary Circle USDC for this amount. No transaction was submitted.");
  }
  if (destinationToken.data.owner !== input.reserveAddress || destinationToken.data.mint !== input.wrappedMintAddress) {
    throw new Error("The Reserve destination account owner or mint changed. No transaction was submitted.");
  }
  return {
    sourceTokenAccount: built.sourceTokenAccount,
    destinationTokenAccount: built.destinationTokenAccount,
    expectedWrappedMintAddress: built.expectedWrappedMintAddress
  };
}

export async function wrapOrdinaryUsdcIntoReserve(
  wallet: Wallet,
  input: {
    walletAddress: string;
    reserveAddress: string;
    reserveTokenAccountAddress: string;
    wrappedMintAddress: string;
    unwrappedMintAddress: string;
    tokenWrapProgramAddress: string;
    amountBaseUnits: bigint;
  }
): Promise<{ signature: string; sourceTokenAccount: string; destinationTokenAccount: string }> {
  const preflight = await verifyWrappedUsdcWrapPlanP4b(wallet, input);
  const built = await buildWrappedUsdcWrapPlan({
    ownerAddress: input.walletAddress,
    reserveAddress: input.reserveAddress,
    reserveTokenAccountAddress: input.reserveTokenAccountAddress,
    wrappedMintAddress: input.wrappedMintAddress,
    unwrappedMintAddress: input.unwrappedMintAddress,
    tokenWrapProgramAddress: input.tokenWrapProgramAddress,
    amount: input.amountBaseUnits
  });
  if (built.sourceTokenAccount !== preflight.sourceTokenAccount ||
      built.destinationTokenAccount !== preflight.destinationTokenAccount ||
      built.expectedWrappedMintAddress !== preflight.expectedWrappedMintAddress) {
    throw new Error("The verified Reserve wrap plan changed before wallet approval. No transaction was submitted.");
  }
  const signatures = await executePlan(wallet, built.plan);
  const transactionSignature = signatures.at(-1);
  if (!transactionSignature) throw new Error("The wallet did not return a Reserve wrap transaction signature.");
  return {
    signature: transactionSignature,
    sourceTokenAccount: built.sourceTokenAccount,
    destinationTokenAccount: built.destinationTokenAccount
  };
}

export async function verifyWrappedUsdcUnwrapCompatibility(
  wallet: Wallet,
  wrappedMintAddress: string,
  unwrappedMintAddress: string,
  tokenWrapProgramAddress: string,
  amountBaseUnits: bigint,
  payer: CashOutPayer
): Promise<UnwrapAccountRentSummary> {
  const preflight = await verifyWrappedUsdcUnwrapPlan(
    wallet,
    wrappedMintAddress,
    unwrappedMintAddress,
    tokenWrapProgramAddress,
    amountBaseUnits,
    payer
  );
  return {
    createsDestinationAccount: preflight.createsDestinationAccount,
    destinationAccountRentPayer: preflight.destinationAccountRentPayer
  };
}

async function verifyWrappedUsdcUnwrapPlan(
  wallet: Wallet,
  wrappedMintAddress: string,
  unwrappedMintAddress: string,
  tokenWrapProgramAddress: string,
  amountBaseUnits: bigint,
  payer: CashOutPayer
): Promise<WrappedUsdcUnwrapPreflight> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const owner = address(wallet.account.address);
  const programAddress = address(tokenWrapProgramAddress);
  const wrappedMint = address(wrappedMintAddress);
  const unwrappedMint = address(unwrappedMintAddress);

  const program = await fetchEncodedAccount(rpc, programAddress);
  assertDevnetTokenWrapProgramAccount({
    programAddress: tokenWrapProgramAddress,
    ownerProgramAddress: program.exists ? program.programAddress : "",
    executable: program.exists && program.executable === true
  });

  const wrappedMintAccount = await fetchEncodedAccount(rpc, wrappedMint);
  const unwrappedMintAccount = await fetchEncodedAccount(rpc, unwrappedMint);
  if (
    !wrappedMintAccount.exists ||
    wrappedMintAccount.programAddress !== TOKEN_2022_PROGRAM_ADDRESS
  ) {
    throw new Error(
      "The approved wrapped-USDC mint is missing or is not owned by Token-2022. No transaction was submitted."
    );
  }
  if (
    !unwrappedMintAccount.exists ||
    unwrappedMintAccount.programAddress !== TOKEN_PROGRAM_ADDRESS
  ) {
    throw new Error(
      "Circle USDC is missing or is not owned by the classic SPL Token program. No transaction was submitted."
    );
  }

  // Whether the contributor's Circle-USDC token account exists decides the shape of the plan, so
  // it is read first. A missing account is created by the same payer as the network fee: the Gas
  // Tank in a sponsored cash-out, the contributor's own wallet otherwise. Never one of each.
  const [expectedDestinationTokenAccount] = await findAssociatedTokenPda({
    owner,
    mint: unwrappedMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS
  });
  const destinationInfo = await fetchEncodedAccount(rpc, expectedDestinationTokenAccount);
  const funding = planUnwrapAccountFunding({
    payer,
    ownerAddress: owner,
    destinationExists: destinationInfo.exists
  });
  const createsDestinationAccount = funding.createDestinationAccount;
  const built = await buildWrappedUsdcUnwrapPlan({
    ownerAddress: owner,
    wrappedMintAddress,
    unwrappedMintAddress,
    tokenWrapProgramAddress,
    amount: amountBaseUnits,
    createDestinationAccount: createsDestinationAccount,
    destinationAccountFunderAddress: funding.funderAddress
  });
  const [wrappedSupply, unwrappedSupply] = await Promise.all([
    rpc.getTokenSupply(wrappedMint, { commitment: "finalized" }).send(),
    rpc.getTokenSupply(unwrappedMint, { commitment: "finalized" }).send()
  ]);
  const wrappedMintData = await fetchMint(rpc, wrappedMint);
  assertDevnetTokenWrapIdentity({
    programAddress: tokenWrapProgramAddress,
    wrappedMintAddress,
    unwrappedMintAddress,
    wrappedMintProgramAddress: wrappedMintAccount.programAddress,
    unwrappedMintProgramAddress: unwrappedMintAccount.programAddress,
    derivedWrappedMintAddress: built.expectedWrappedMintAddress,
    wrappedMintDecimals: wrappedSupply.value.decimals,
    unwrappedMintDecimals: unwrappedSupply.value.decimals
  });
  requireConfidentialMintExtensions(
    isSome(wrappedMintData.data.extensions)
      ? wrappedMintData.data.extensions.value
      : []
  );

  const [expectedSourceTokenAccount] = await findAssociatedTokenPda({
    owner,
    mint: wrappedMint,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  if (built.sourceTokenAccount !== expectedSourceTokenAccount) {
    throw new Error(
      "The wrapped-USDC source is not the connected wallet's deterministic Token-2022 account. No transaction was submitted."
    );
  }
  assertExpectedAssociatedTokenAccount({
    tokenAccountAddress: built.destinationTokenAccount,
    expectedTokenAccountAddress: expectedDestinationTokenAccount,
    tokenAccountProgramAddress: TOKEN_PROGRAM_ADDRESS,
    expectedTokenProgramAddress: TOKEN_PROGRAM_ADDRESS,
    tokenAccountOwnerAddress: owner,
    expectedOwnerAddress: owner,
    tokenAccountMintAddress: unwrappedMint,
    expectedMintAddress: unwrappedMint
  });

  const sourceAccountInfo = await fetchEncodedAccount(
    rpc,
    address(built.sourceTokenAccount)
  );
  if (
    !sourceAccountInfo.exists ||
    sourceAccountInfo.programAddress !== TOKEN_2022_PROGRAM_ADDRESS
  ) {
    throw new Error(
      "The public wrapped-USDC source account is missing or uses the wrong token program. No transaction was submitted."
    );
  }
  const source = (await fetchToken(rpc, address(built.sourceTokenAccount))).data;
  if (source.owner !== owner || source.mint !== wrappedMint) {
    throw new Error(
      "The public wrapped-USDC source account does not belong to this wallet and mint. No transaction was submitted."
    );
  }
  const sourceBalanceBefore = await readFinalizedTokenAccountBalance(
    rpc,
    built.sourceTokenAccount
  );
  if (sourceBalanceBefore < amountBaseUnits) {
    throw new Error(
      "The finalized public wrapped-USDC balance is lower than the requested unwrap amount. No transaction was submitted."
    );
  }

  const escrowInfo = await fetchEncodedAccount(
    rpc,
    address(built.unwrappedEscrow)
  );
  if (!escrowInfo.exists || escrowInfo.programAddress !== TOKEN_PROGRAM_ADDRESS) {
    throw new Error(
      "The Token Wrap escrow account is missing or uses the wrong token program. No transaction was submitted."
    );
  }
  const escrow = (await fetchToken(rpc, address(built.unwrappedEscrow))).data;
  if (
    escrow.owner !== address(built.wrappedMintAuthority) ||
    escrow.mint !== unwrappedMint
  ) {
    throw new Error(
      "The Token Wrap escrow does not match the wrapped-mint authority and Circle USDC mint. No transaction was submitted."
    );
  }
  const escrowBalance = await readFinalizedTokenAccountBalance(
    rpc,
    built.unwrappedEscrow
  );
  if (escrowBalance < amountBaseUnits) {
    throw new Error(
      "The Token Wrap escrow cannot cover the requested Circle-USDC release. No transaction was submitted."
    );
  }

  let destinationBalanceBefore = 0n;
  if (destinationInfo.exists) {
    if (destinationInfo.programAddress !== TOKEN_PROGRAM_ADDRESS) {
      throw new Error(
        "The existing Circle-USDC destination is not owned by the classic SPL Token program. No transaction was submitted."
      );
    }
    const destination = (await fetchToken(
      rpc,
      address(built.destinationTokenAccount)
    )).data;
    assertExpectedAssociatedTokenAccount({
      tokenAccountAddress: built.destinationTokenAccount,
      expectedTokenAccountAddress: expectedDestinationTokenAccount,
      tokenAccountProgramAddress: destinationInfo.programAddress,
      expectedTokenProgramAddress: TOKEN_PROGRAM_ADDRESS,
      tokenAccountOwnerAddress: destination.owner,
      expectedOwnerAddress: owner,
      tokenAccountMintAddress: destination.mint,
      expectedMintAddress: unwrappedMint
    });
    destinationBalanceBefore = await readFinalizedTokenAccountBalance(
      rpc,
      built.destinationTokenAccount
    );
  }

  // Paying with the contributor's own wallet means it pays the one-time rent as well as the fee.
  // Say so plainly when it cannot, instead of letting the simulation fail with a generic message.
  if (payer.kind === "contributor_wallet" && createsDestinationAccount) {
    const [walletBalance, accountRent] = await Promise.all([
      rpc.getBalance(owner, { commitment: "confirmed" }).send(),
      rpc.getMinimumBalanceForRentExemption(CLASSIC_TOKEN_ACCOUNT_SPACE_BYTES).send()
    ]);
    if (!ownWalletCanAffordAccountCreation({
      walletLamports: walletBalance.value,
      accountRentLamports: accountRent
    })) {
      throw new Error(
        "Your connected wallet does not have enough SOL to pay the network fee and the one-time rent for your Circle USDC token account. No transaction was submitted."
      );
    }
  }

  // A successful simulation of this exact SDK-generated plan is the on-chain ABI gate for the deployed fork.
  // It runs with the fee payer the real transaction will have: a contributor who is sponsored
  // may hold no SOL at all, and a simulation that charged their wallet would fail for them.
  await executePlan(wallet, built.plan, cashOutSponsorship(payer), { only: true });
  return {
    plan: built.plan,
    sourceTokenAccount: built.sourceTokenAccount,
    destinationTokenAccount: built.destinationTokenAccount,
    unwrappedEscrow: built.unwrappedEscrow,
    sourceBalanceBefore,
    destinationBalanceBefore,
    createsDestinationAccount,
    destinationAccountRentPayer: funding.rentPayer
  };
}

export async function unwrapWrappedUsdcToCircleUsdc(
  wallet: Wallet,
  wrappedMintAddress: string,
  unwrappedMintAddress: string,
  tokenWrapProgramAddress: string,
  amountBaseUnits: bigint,
  payer: CashOutPayer
): Promise<{
  signature: string;
  recipientTokenAccount: string;
} & UnwrapAccountRentSummary> {
  const rpc = createSolanaRpc(browserSolanaRpcUrl());
  const preflight = await verifyWrappedUsdcUnwrapPlan(
    wallet,
    wrappedMintAddress,
    unwrappedMintAddress,
    tokenWrapProgramAddress,
    amountBaseUnits,
    payer
  );

  const signatures = await executePlan(
    wallet,
    preflight.plan,
    cashOutSponsorship(payer),
    { only: false }
  );
  const transactionSignature = signatures.at(-1);
  if (!transactionSignature) {
    throw new Error("The Token Wrap transaction did not return a signature.");
  }

  try {
    const sourceInfo = await fetchEncodedAccount(
      rpc,
      address(preflight.sourceTokenAccount)
    );
    const destinationInfo = await fetchEncodedAccount(
      rpc,
      address(preflight.destinationTokenAccount)
    );
    if (
      !sourceInfo.exists ||
      sourceInfo.programAddress !== TOKEN_2022_PROGRAM_ADDRESS ||
      !destinationInfo.exists ||
      destinationInfo.programAddress !== TOKEN_PROGRAM_ADDRESS
    ) {
      throw new Error("A finalized token account is missing or owned by the wrong token program.");
    }

    const [sourceAfter, destinationAfter] = await Promise.all([
      fetchToken(rpc, address(preflight.sourceTokenAccount)),
      fetchToken(rpc, address(preflight.destinationTokenAccount))
    ]);
    assertExpectedAssociatedTokenAccount({
      tokenAccountAddress: preflight.destinationTokenAccount,
      expectedTokenAccountAddress: preflight.destinationTokenAccount,
      tokenAccountProgramAddress: destinationInfo.programAddress,
      expectedTokenProgramAddress: TOKEN_PROGRAM_ADDRESS,
      tokenAccountOwnerAddress: destinationAfter.data.owner,
      expectedOwnerAddress: address(wallet.account.address),
      tokenAccountMintAddress: destinationAfter.data.mint,
      expectedMintAddress: address(unwrappedMintAddress)
    });
    if (
      sourceAfter.data.owner !== address(wallet.account.address) ||
      sourceAfter.data.mint !== address(wrappedMintAddress)
    ) {
      throw new Error("The finalized wrapped-USDC source identity changed.");
    }

    const [sourceBalanceAfter, destinationBalanceAfter] = await Promise.all([
      readFinalizedTokenAccountBalance(rpc, preflight.sourceTokenAccount),
      readFinalizedTokenAccountBalance(rpc, preflight.destinationTokenAccount)
    ]);
    assertExactFinalizedUnwrapBalances({
      amountBaseUnits,
      sourceBalanceBefore: preflight.sourceBalanceBefore,
      sourceBalanceAfter,
      destinationBalanceBefore: preflight.destinationBalanceBefore,
      destinationBalanceAfter,
      transactionSignature
    });
  } catch (error) {
    throw new Error(
      `The Token Wrap transaction finalized, but its exact wrapped-token debit and Circle-USDC credit could not be reconciled. Do not submit a duplicate unwrap. Transaction: ${transactionSignature}`,
      { cause: error }
    );
  }

  return {
    signature: transactionSignature,
    recipientTokenAccount: preflight.destinationTokenAccount,
    createsDestinationAccount: preflight.createsDestinationAccount,
    destinationAccountRentPayer: preflight.destinationAccountRentPayer
  };
}

import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS
} from "@solana-program/token-2022";
import {
  findWrappedMintAuthorityPda,
  findWrappedMintPda,
  getUnwrapInstruction,
  getWrapInstruction
} from "@solana-program/token-wrap";
import {
  address,
  createNoopSigner,
  nonDivisibleSequentialInstructionPlan,
  type InstructionPlan
} from "@solana/kit";

const U64_MAX = (1n << 64n) - 1n;


export async function buildWrappedUsdcWrapPlan(input: {
  ownerAddress: string;
  reserveAddress: string;
  reserveTokenAccountAddress: string;
  wrappedMintAddress: string;
  unwrappedMintAddress: string;
  tokenWrapProgramAddress: string;
  amount: bigint;
}): Promise<{
  plan: InstructionPlan;
  sourceTokenAccount: string;
  destinationTokenAccount: string;
  wrappedMintAuthority: string;
  unwrappedEscrow: string;
  expectedWrappedMintAddress: string;
}> {
  if (input.amount <= 0n || input.amount > U64_MAX) {
    throw new Error("The wrap amount must be a positive u64 value.");
  }

  const owner = address(input.ownerAddress);
  const reserve = address(input.reserveAddress);
  const wrappedMint = address(input.wrappedMintAddress);
  const unwrappedMint = address(input.unwrappedMintAddress);
  const tokenWrapProgram = address(input.tokenWrapProgramAddress);
  const [expectedWrappedMint] = await findWrappedMintPda(
    {
      unwrappedMint,
      wrappedTokenProgram: TOKEN_2022_PROGRAM_ADDRESS
    },
    { programAddress: tokenWrapProgram }
  );
  if (expectedWrappedMint !== wrappedMint) {
    throw new Error(
      "The configured wrapped-USDC mint does not derive from the configured Circle USDC mint and Token Wrap program."
    );
  }

  const [expectedDestinationTokenAccount] = await findAssociatedTokenPda({
    owner: reserve,
    mint: wrappedMint,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  const destinationTokenAccount = address(input.reserveTokenAccountAddress);
  if (destinationTokenAccount !== expectedDestinationTokenAccount) {
    throw new Error(
      "The Reserve destination is not its deterministic wrapped-USDC Token-2022 account. No transaction was submitted."
    );
  }

  const [wrappedMintAuthority] = await findWrappedMintAuthorityPda(
    { wrappedMint },
    { programAddress: tokenWrapProgram }
  );
  const [sourceTokenAccount] = await findAssociatedTokenPda({
    owner,
    mint: unwrappedMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS
  });
  const [unwrappedEscrow] = await findAssociatedTokenPda({
    owner: wrappedMintAuthority,
    mint: unwrappedMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS
  });

  const payer = createNoopSigner(owner);
  const createEscrowAccount =
    await getCreateAssociatedTokenIdempotentInstructionAsync({
      payer,
      ata: unwrappedEscrow,
      owner: wrappedMintAuthority,
      mint: unwrappedMint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    });
  const wrap = getWrapInstruction(
    {
      recipientWrappedTokenAccount: destinationTokenAccount,
      wrappedMint,
      wrappedMintAuthority,
      unwrappedTokenProgram: TOKEN_PROGRAM_ADDRESS,
      wrappedTokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
      unwrappedTokenAccount: sourceTokenAccount,
      unwrappedMint,
      unwrappedEscrow,
      transferAuthority: payer,
      amount: input.amount
    },
    { programAddress: tokenWrapProgram }
  );

  const requiredAccounts = [
    destinationTokenAccount,
    wrappedMint,
    wrappedMintAuthority,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_2022_PROGRAM_ADDRESS,
    sourceTokenAccount,
    unwrappedMint,
    unwrappedEscrow,
    owner
  ];
  const emittedAccounts = new Set(
    (wrap.accounts ?? []).map((account) => account.address)
  );
  if (
    wrap.programAddress !== tokenWrapProgram ||
    wrap.data.byteLength === 0 ||
    requiredAccounts.some((requiredAccount) => !emittedAccounts.has(requiredAccount))
  ) {
    throw new Error(
      "The generated Token Wrap wrap instruction does not match the expected SDK ABI. No transaction was submitted."
    );
  }

  return {
    plan: nonDivisibleSequentialInstructionPlan([createEscrowAccount, wrap]),
    sourceTokenAccount,
    destinationTokenAccount,
    wrappedMintAuthority,
    unwrappedEscrow,
    expectedWrappedMintAddress: expectedWrappedMint
  };
}

export async function buildWrappedUsdcUnwrapPlan(input: {
  ownerAddress: string;
  wrappedMintAddress: string;
  unwrappedMintAddress: string;
  tokenWrapProgramAddress: string;
  amount: bigint;
  /**
   * Who pays the rent if the owner's Circle-USDC associated account has to be created: the owner
   * (the default) or, for a Gas-Tank-sponsored cash-out, the Gas Tank that is also the fee payer.
   * The creation is idempotent, so a funder is never charged for an account that already exists.
   */
  destinationAccountFunderAddress?: string;
  /**
   * Whether the plan creates that account. Pass `false` once the account is known to exist, so the
   * plan is the unwrap alone and no rent is at stake. Defaults to `true`.
   */
  createDestinationAccount?: boolean;
}): Promise<{
  plan: InstructionPlan;
  sourceTokenAccount: string;
  destinationTokenAccount: string;
  wrappedMintAuthority: string;
  unwrappedEscrow: string;
  expectedWrappedMintAddress: string;
  /** The address that pays the destination account's rent, or `null` when the plan never creates it. */
  destinationAccountFunderAddress: string | null;
}> {
  if (input.amount <= 0n || input.amount > U64_MAX) {
    throw new Error("The unwrap amount must be a positive u64 value.");
  }

  const owner = address(input.ownerAddress);
  const wrappedMint = address(input.wrappedMintAddress);
  const unwrappedMint = address(input.unwrappedMintAddress);
  const tokenWrapProgram = address(input.tokenWrapProgramAddress);
  const [expectedWrappedMint] = await findWrappedMintPda(
    {
      unwrappedMint,
      wrappedTokenProgram: TOKEN_2022_PROGRAM_ADDRESS
    },
    { programAddress: tokenWrapProgram }
  );
  if (expectedWrappedMint !== wrappedMint) {
    throw new Error(
      "The configured wrapped-USDC mint does not derive from the configured Circle USDC mint and Token Wrap program."
    );
  }

  const [wrappedMintAuthority] = await findWrappedMintAuthorityPda(
    { wrappedMint },
    { programAddress: tokenWrapProgram }
  );
  const [sourceTokenAccount] = await findAssociatedTokenPda({
    owner,
    mint: wrappedMint,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS
  });
  const [destinationTokenAccount] = await findAssociatedTokenPda({
    owner,
    mint: unwrappedMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS
  });
  const [unwrappedEscrow] = await findAssociatedTokenPda({
    owner: wrappedMintAuthority,
    mint: unwrappedMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS
  });

  const payer = createNoopSigner(owner);
  const createsDestinationAccount = input.createDestinationAccount !== false;
  const destinationFunder = createsDestinationAccount
    ? address(input.destinationAccountFunderAddress ?? input.ownerAddress)
    : null;
  const createDestinationAccount = destinationFunder
    ? await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: createNoopSigner(destinationFunder),
        ata: destinationTokenAccount,
        owner,
        mint: unwrappedMint,
        tokenProgram: TOKEN_PROGRAM_ADDRESS
      })
    : null;
  const unwrap = getUnwrapInstruction(
    {
      unwrappedEscrow,
      recipientUnwrappedToken: destinationTokenAccount,
      wrappedMintAuthority,
      unwrappedMint,
      wrappedTokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
      unwrappedTokenProgram: TOKEN_PROGRAM_ADDRESS,
      wrappedTokenAccount: sourceTokenAccount,
      wrappedMint,
      transferAuthority: payer,
      amount: input.amount
    },
    { programAddress: tokenWrapProgram }
  );

  // The fork is allowed only when the maintained SDK emits the complete expected unwrap account set.
  const requiredAccounts = [
    unwrappedEscrow,
    destinationTokenAccount,
    wrappedMintAuthority,
    unwrappedMint,
    TOKEN_2022_PROGRAM_ADDRESS,
    TOKEN_PROGRAM_ADDRESS,
    sourceTokenAccount,
    wrappedMint,
    owner
  ];
  const emittedAccounts = new Set(
    (unwrap.accounts ?? []).map((account) => account.address)
  );
  if (
    unwrap.programAddress !== tokenWrapProgram ||
    unwrap.data.byteLength === 0 ||
    requiredAccounts.some((requiredAccount) => !emittedAccounts.has(requiredAccount))
  ) {
    throw new Error(
      "The generated Token Wrap unwrap instruction does not match the expected SDK ABI. No transaction was submitted."
    );
  }

  return {
    // Always a sequential plan, so the Token Wrap instruction is found the same way whether or not
    // the account has to be created first.
    plan: nonDivisibleSequentialInstructionPlan(
      createDestinationAccount ? [createDestinationAccount, unwrap] : [unwrap]
    ),
    sourceTokenAccount,
    destinationTokenAccount,
    wrappedMintAuthority,
    unwrappedEscrow,
    expectedWrappedMintAddress: expectedWrappedMint,
    destinationAccountFunderAddress: destinationFunder
  };
}

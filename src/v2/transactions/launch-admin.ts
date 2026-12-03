// Launch-market creation, graduation, LP-fee and admin builders for
// risepro-program #43 (launch markets on any listed collateral). Account
// orders follow the program's #43 devnet IDL and the backend builders
// validated on devnet. Each returns { ix, pdas }; `graduate` and
// `claim_lp_fees` carry 31+ accounts and go out as v0 transactions with an
// address lookup table, under a raised compute limit (`GRADUATE_CU_LIMIT`,
// `CLAIM_LP_FEES_CU_LIMIT`).
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT,
} from "@solana/spl-token";
import BN from "bn.js";
import { DISC, LAUNCH_TIER } from "../constants";
import {
  vaultPda, collateralVaultPda, creatorClaimPda, teamVaultPda, marketPda,
  collateralConfigPda, configPda, feeConfigPda, mintTokenPda,
} from "../pda";
import {
  launchPoolAccounts, raydiumIds, MPL_TOKEN_METADATA_PROGRAM_ID, MEMO_PROGRAM_ID,
} from "../raydium";
import { RW, RO, eventCpi, ixOf, u64le } from "./core";

/** Measured in LiteSVM: graduate ≈365k CU, claim_lp_fees ≈310k CU. */
export const GRADUATE_CU_LIMIT = 500_000;
export const CLAIM_LP_FEES_CU_LIMIT = 400_000;

type Amount = BN | number | string | bigint;

const borshStr = (s: string) => {
  const bytes = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
/** The optional trailing Raydium `support_mint` account (see raydiumSupportMintPda). */
const supportMintRemaining = (supportMint: PublicKey | null | undefined) => (supportMint ? [RO(supportMint)] : []);

/**
 * `set_collateral_launch_params` (admin): the raise `R` (raw collateral) of
 * launch tiers 1 ("25k") and 2 ("69k") on a listed non-wSOL collateral; 0 =
 * tier not offered, otherwise within `LAUNCH_MIN_RAISE_RAW..=LAUNCH_MAX_RAISE_RAW`.
 * wSOL is refused (LaunchParamsNotForWsol, 7022): its tiers are constants.
 * `supportMint` (`raydiumSupportMintPda(mintMain)`) is needed when enabling a
 * tier on a Token-2022 collateral CP-Swap only pools through its whitelist;
 * turning the tiers off needs none.
 */
export function buildSetCollateralLaunchParams(
  admin: PublicKey,
  mintMain: PublicKey,
  raise25kRaw: Amount,
  raise69kRaw: Amount,
  supportMint: PublicKey | null = null,
) {
  const config = configPda();
  const collateralConfig = collateralConfigPda(mintMain);
  const ix = ixOf(
    [
      RO(admin, true),
      RO(config),
      RO(mintMain),
      RW(collateralConfig),
      ...eventCpi(),
      ...supportMintRemaining(supportMint),
    ],
    Buffer.concat([DISC.set_collateral_launch_params, u64le(raise25kRaw), u64le(raise69kRaw)]),
  );
  return { ix, pdas: { config: config.toBase58(), collateralConfig: collateralConfig.toBase58() } };
}

export interface LaunchMetadata {
  name: string;
  symbol: string;
  uri: string;
}

/**
 * `init_launch_market`: a launch market on `mintMain` (any listed collateral;
 * wSOL by default) at `graduationTier` (`LAUNCH_TIER`). wSOL offers tiers 0 / 1
 * / 2; any other collateral offers the tiers its CollateralConfig sets a raise
 * for (tier 0 there is LaunchTierUnavailable, 7019). `vanitySeed` picks the
 * market token mint (`mintTokenPda`). `supportMint` as for
 * `buildSetCollateralLaunchParams`.
 */
export function buildInitLaunchMarket(
  creator: PublicKey,
  vanitySeed: Amount,
  metadata: LaunchMetadata,
  feeConfigVersion: number,
  graduationTier: number = LAUNCH_TIER.SOL_85,
  mintMain: PublicKey = NATIVE_MINT,
  tokenProgramMain: PublicKey = TOKEN_PROGRAM_ID,
  supportMint: PublicKey | null = null,
) {
  const mintToken = mintTokenPda(vanitySeed.toString());
  const market = marketPda(mintToken);
  const vault = vaultPda(market);
  const creatorClaim = creatorClaimPda(market);
  const inventory = collateralVaultPda(market);
  // `graduation_tier` is a trailing u8 the program reads as 0 when absent:
  // tier 0 on wSOL sends no byte, every other case sends it.
  const sendTier = graduationTier !== LAUNCH_TIER.SOL_85 || !mintMain.equals(NATIVE_MINT);
  const ix = ixOf(
    [
      RW(creator, true),
      RO(configPda()),
      RO(feeConfigPda(feeConfigVersion)),
      RO(collateralConfigPda(mintMain)),
      RO(mintMain),
      RW(mintToken),
      RW(market),
      RW(vault),
      RW(creatorClaim),
      RW(inventory),
      RO(tokenProgramMain),
      RO(TOKEN_2022_PROGRAM_ID),
      RO(SystemProgram.programId),
      ...eventCpi(),
      ...supportMintRemaining(supportMint),
    ],
    Buffer.concat([
      DISC.init_launch_market,
      u64le(vanitySeed),
      borshStr(metadata.name),
      borshStr(metadata.symbol),
      borshStr(metadata.uri),
      ...(sendTier ? [Buffer.from([graduationTier])] : []),
    ]),
  );
  return {
    ix,
    pdas: {
      mintToken: mintToken.toBase58(),
      market: market.toBase58(),
      vault: vault.toBase58(),
      creatorClaim: creatorClaim.toBase58(),
      inventory: inventory.toBase58(),
    },
  };
}

/**
 * `graduate` (graduation crank only; NotCrank, 7015, otherwise): once the sale
 * cap is filled (phase 1), the vault and the inventory go into a Raydium CPMM
 * pool whose LP is locked behind the fee NFT. `spl_token_program` (LP mint,
 * fee NFT) follows the market token's program; `supportMint` is forwarded to
 * CP-Swap for a whitelisted Token-2022 collateral.
 */
export function buildGraduate(
  crank: PublicKey,
  market: PublicKey,
  mintToken: PublicKey,
  mintMain: PublicKey = NATIVE_MINT,
  tokenProgramMain: PublicKey = TOKEN_PROGRAM_ID,
  supportMint: PublicKey | null = null,
) {
  const ids = raydiumIds();
  const p = launchPoolAccounts(market, mintToken, mintMain, tokenProgramMain, ids);
  const ix = ixOf(
    [
      RW(crank, true),
      RW(market),
      RW(vaultPda(market)),
      RW(collateralVaultPda(market)),
      RO(mintToken),
      RO(mintMain),
      RW(p.poolAuthority),
      RW(p.pool),
      RW(p.feeNftMint),
      // raydium
      RO(p.ammConfig),
      RO(p.cpmmAuthority),
      RW(p.lpMint),
      RW(p.creatorLpToken),
      RW(p.token0Vault),
      RW(p.token1Vault),
      RW(ids.createPoolFeeReceiver),
      RW(p.observationState),
      RO(ids.cpmmProgram),
      // lock
      RO(p.lockAuthority),
      RW(p.feeNftAccount),
      RW(p.lockedLiquidity),
      RW(p.lockedLpVault),
      RW(p.metadataAccount),
      RO(MPL_TOKEN_METADATA_PROGRAM_ID),
      RO(ids.lockProgram),
      RO(tokenProgramMain), // token_program_main: the collateral's
      RO(TOKEN_2022_PROGRAM_ID), // token_program: the market token's
      RO(TOKEN_PROGRAM_ID), // spl_token_program: LP mint / fee NFT
      RO(ASSOCIATED_TOKEN_PROGRAM_ID),
      RO(SystemProgram.programId),
      RO(SYSVAR_RENT_PUBKEY),
      ...supportMintRemaining(supportMint),
    ],
    Buffer.from(DISC.graduate),
  );
  return {
    ix,
    pdas: {
      pool: p.pool.toBase58(),
      lpMint: p.lpMint.toBase58(),
      feeNftMint: p.feeNftMint.toBase58(),
      lockedLiquidity: p.lockedLiquidity.toBase58(),
      cashVault: p.cashVault.toBase58(),
      tokenVault: p.tokenVault.toBase58(),
      poolAuthority: p.poolAuthority.toBase58(),
    },
  };
}

/**
 * `claim_lp_fees` (graduation crank only, the same key as `graduate`;
 * NotCrank, 7015, otherwise): the pool's creator fee and the locked LP's
 * fees, in the collateral, split between the team vault and the creator
 * claim. Takes `spl_token_program` after `token_program` since #43.
 */
export function buildClaimLpFees(
  payer: PublicKey,
  market: PublicKey,
  mintToken: PublicKey,
  mintMain: PublicKey = NATIVE_MINT,
  tokenProgramMain: PublicKey = TOKEN_PROGRAM_ID,
) {
  const ids = raydiumIds();
  const p = launchPoolAccounts(market, mintToken, mintMain, tokenProgramMain, ids);
  const ix = ixOf(
    [
      RW(payer, true),
      RO(market),
      RO(p.poolAuthority),
      RO(mintToken),
      RO(mintMain),
      RW(p.pool),
      // raydium
      RO(ids.cpmmProgram),
      RO(p.cpmmAuthority),
      RO(p.ammConfig),
      RO(p.creatorFeeShare),
      RW(p.lpMint),
      RW(p.token0Vault),
      RW(p.token1Vault),
      RW(p.observationState),
      RO(MEMO_PROGRAM_ID),
      // lock
      RO(p.lockAuthority),
      RW(p.feeNftAccount),
      RW(p.lockedLiquidity),
      RW(p.lockedLpVault),
      RO(ids.lockProgram),
      RW(p.cashLanding),
      RW(p.tokenLanding),
      RW(teamVaultPda(mintMain)),
      RW(creatorClaimPda(market)),
      RO(tokenProgramMain), // token_program_main
      RO(TOKEN_2022_PROGRAM_ID), // token_program
      RO(TOKEN_PROGRAM_ID), // spl_token_program
      RO(ASSOCIATED_TOKEN_PROGRAM_ID),
      RO(SystemProgram.programId),
      ...eventCpi(),
    ],
    Buffer.from(DISC.claim_lp_fees),
  );
  return {
    ix,
    pdas: {
      pool: p.pool.toBase58(),
      cashLanding: p.cashLanding.toBase58(),
      tokenLanding: p.tokenLanding.toBase58(),
      cashVault: p.cashVault.toBase58(),
      tokenVault: p.tokenVault.toBase58(),
    },
  };
}

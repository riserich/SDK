// Raydium CP-Swap (CPMM) and its liquidity-locking program, as the Rise Pro
// launch markets use them: program ids (mainnet or devnet, picked from the Rise
// Pro program id in use) and the PDAs `graduate` / `claim_lp_fees` pass.
// Mirrors risepro-program constants.rs and the backend's raydium.ts.
import { PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DEFAULT_V2_PROGRAM_ID, v2ProgramId } from "./constants";
import { launchPoolPda, poolAuthorityPda, launchNftPda } from "./pda";

export const MPL_TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export interface RaydiumIds {
  cpmmProgram: PublicKey;
  lockProgram: PublicKey;
  /** wSOL account receiving CP-Swap's pool-creation fee. */
  createPoolFeeReceiver: PublicKey;
  /** AmmConfig index the program graduates into (constants.rs). */
  ammConfigIndex: number;
}

const MAINNET: RaydiumIds = {
  cpmmProgram: new PublicKey("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"),
  lockProgram: new PublicKey("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE"),
  createPoolFeeReceiver: new PublicKey("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8"),
  ammConfigIndex: 8,
};
const DEVNET: RaydiumIds = {
  cpmmProgram: new PublicKey("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"),
  lockProgram: new PublicKey("DRay25Usp3YJAi7beckgpGUC7mGJ2cR1AVPxhYfwVCUX"),
  createPoolFeeReceiver: new PublicKey("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy"),
  ammConfigIndex: 7,
};

/** Raydium ids for a Rise Pro program: mainnet ones for the mainnet program
 *  (`DEFAULT_V2_PROGRAM_ID`), devnet ones for any other. */
export const raydiumIds = (pid: PublicKey = v2ProgramId()): RaydiumIds =>
  pid.equals(DEFAULT_V2_PROGRAM_ID) ? MAINNET : DEVNET;

const seed = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];

export const raydiumAmmConfigPda = (ids: RaydiumIds = raydiumIds()) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(ids.ammConfigIndex);
  return pda([seed("amm_config"), b], ids.cpmmProgram);
};
/** Owner of every pool vault and LP mint authority. */
export const raydiumAuthorityPda = (ids: RaydiumIds = raydiumIds()) =>
  pda([seed("vault_and_lp_mint_auth_seed")], ids.cpmmProgram);
export const raydiumLpMintPda = (pool: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("pool_lp_mint"), pool.toBuffer()], ids.cpmmProgram);
export const raydiumVaultPda = (pool: PublicKey, mint: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("pool_vault"), pool.toBuffer(), mint.toBuffer()], ids.cpmmProgram);
export const raydiumObservationPda = (pool: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("observation"), pool.toBuffer()], ids.cpmmProgram);
export const raydiumCreatorFeeSharePda = (creator: PublicKey, ammConfig: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("creator_fee_share"), creator.toBuffer(), ammConfig.toBuffer()], ids.cpmmProgram);
/** Raydium's per-mint whitelist (`SupportMintAssociated`) at
 *  ["support_mint", mint] under CP-Swap: lets it pool a Token-2022 mint whose
 *  extensions it does not support as is (e.g. tokenized stocks). A launch
 *  collateral that needs it passes it as the optional trailing account of
 *  `set_collateral_launch_params`, `init_launch_market` and `graduate`. */
export const raydiumSupportMintPda = (mint: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("support_mint"), mint.toBuffer()], ids.cpmmProgram);
export const lockAuthorityPda = (ids: RaydiumIds = raydiumIds()) =>
  pda([seed("lock_cp_authority_seed")], ids.lockProgram);
export const lockedLiquidityPda = (feeNftMint: PublicKey, ids: RaydiumIds = raydiumIds()) =>
  pda([seed("locked_liquidity"), feeNftMint.toBuffer()], ids.lockProgram);
export const metadataPda = (mint: PublicKey) =>
  pda([seed("metadata"), MPL_TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], MPL_TOKEN_METADATA_PROGRAM_ID);

/** CP-Swap orders a pair by raw key bytes: token_0 < token_1. */
export function orderMints(mintToken: PublicKey, mintMain: PublicKey = NATIVE_MINT) {
  const tokenIsZero = Buffer.compare(mintToken.toBuffer(), mintMain.toBuffer()) < 0;
  return tokenIsZero
    ? { token0: mintToken, token1: mintMain, tokenIsZero }
    : { token0: mintMain, token1: mintToken, tokenIsZero };
}

const splAta = (owner: PublicKey, mint: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);

/** Every Raydium-side account of a launch market's pool. The pool is the Rise
 *  PDA ["launch_pool", market]; the rest derives from it, the two mints and
 *  the pool authority ["pool_auth", market]. */
export function launchPoolAccounts(
  market: PublicKey,
  mintToken: PublicKey,
  mintMain: PublicKey = NATIVE_MINT,
  tokenProgramMain: PublicKey = TOKEN_PROGRAM_ID,
  ids: RaydiumIds = raydiumIds(),
) {
  const pool = launchPoolPda(market);
  const poolAuthority = poolAuthorityPda(market);
  const feeNftMint = launchNftPda(market);
  const { token0, token1, tokenIsZero } = orderMints(mintToken, mintMain);
  const ammConfig = raydiumAmmConfigPda(ids);
  const lpMint = raydiumLpMintPda(pool, ids);
  const lockAuthority = lockAuthorityPda(ids);
  const token0Vault = raydiumVaultPda(pool, token0, ids);
  const token1Vault = raydiumVaultPda(pool, token1, ids);
  return {
    pool,
    poolAuthority,
    feeNftMint,
    token0,
    token1,
    tokenIsZero,
    ammConfig,
    cpmmAuthority: raydiumAuthorityPda(ids),
    lpMint,
    creatorLpToken: splAta(poolAuthority, lpMint),
    token0Vault,
    token1Vault,
    /** The collateral side of the pool. */
    cashVault: tokenIsZero ? token1Vault : token0Vault,
    tokenVault: tokenIsZero ? token0Vault : token1Vault,
    observationState: raydiumObservationPda(pool, ids),
    lockAuthority,
    feeNftAccount: splAta(poolAuthority, feeNftMint),
    lockedLiquidity: lockedLiquidityPda(feeNftMint, ids),
    lockedLpVault: splAta(lockAuthority, lpMint),
    metadataAccount: metadataPda(feeNftMint),
    creatorFeeShare: raydiumCreatorFeeSharePda(poolAuthority, ammConfig, ids),
    /** Where the pool's fees land before the split (collateral / token side). */
    cashLanding: getAssociatedTokenAddressSync(mintMain, poolAuthority, true, tokenProgramMain),
    tokenLanding: getAssociatedTokenAddressSync(mintToken, poolAuthority, true, TOKEN_2022_PROGRAM_ID),
  };
}

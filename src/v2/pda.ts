// Rise Pro (v2) PDAs. Every helper takes an optional program id override.
import { PublicKey } from "@solana/web3.js";
import { v2ProgramId } from "./constants";

const seed = (s: string) => Buffer.from(s);

export const marketPda = (mintToken: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("market"), mintToken.toBuffer()], pid)[0];
export const vaultPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("vault"), market.toBuffer()], pid)[0];
export const collateralVaultPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("collateral_vault"), market.toBuffer()], pid)[0];
export const creatorClaimPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("creator_claim"), market.toBuffer()], pid)[0];
export const positionPda = (market: PublicKey, owner: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("position"), market.toBuffer(), owner.toBuffer()], pid)[0];
export const reflectionVaultPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("reflection_vault"), market.toBuffer()], pid)[0];
export const teamVaultPda = (mintMain: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("team_vault"), mintMain.toBuffer()], pid)[0];
/** Per-collateral config (decimals, min trade, launch tiers). */
export const collateralConfigPda = (mintMain: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("collateral"), mintMain.toBuffer()], pid)[0];
/** Raydium CPMM pool of a graduated launch market. */
export const launchPoolPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("launch_pool"), market.toBuffer()], pid)[0];
/** Authority of a launch market's pool (["pool_auth", market]). */
export const poolAuthorityPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("pool_auth"), market.toBuffer()], pid)[0];
/** Fee NFT mint of a graduated launch market's locked LP (["launch_nft", market]). */
export const launchNftPda = (market: PublicKey, pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("launch_nft"), market.toBuffer()], pid)[0];
/** Global config (["config"]). */
export const configPda = (pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("config")], pid)[0];
/** Fee schedule of one version (["fee_config", version u32 LE]). */
export const feeConfigPda = (version: number, pid: PublicKey = v2ProgramId()) => {
  const v = Buffer.alloc(4);
  v.writeUInt32LE(version >>> 0);
  return PublicKey.findProgramAddressSync([seed("fee_config"), v], pid)[0];
};
/** Market token mint of a vanity seed (["mint", seed u64 LE]). */
export const mintTokenPda = (vanitySeed: bigint | number | string, pid: PublicKey = v2ProgramId()) => {
  const v = Buffer.alloc(8);
  v.writeBigUInt64LE(BigInt(vanitySeed));
  return PublicKey.findProgramAddressSync([seed("mint"), v], pid)[0];
};
export const eventAuthorityPda = (pid: PublicKey = v2ProgramId()) =>
  PublicKey.findProgramAddressSync([seed("__event_authority")], pid)[0];

export const PDA_V2 = {
  market: marketPda,
  vault: vaultPda,
  collateralVault: collateralVaultPda,
  creatorClaim: creatorClaimPda,
  position: positionPda,
  reflectionVault: reflectionVaultPda,
  teamVault: teamVaultPda,
  collateralConfig: collateralConfigPda,
  launchPool: launchPoolPda,
  poolAuthority: poolAuthorityPda,
  launchNft: launchNftPda,
  config: configPda,
  feeConfig: feeConfigPda,
  mintToken: mintTokenPda,
  eventAuthority: eventAuthorityPda,
};

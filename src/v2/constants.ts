// Rise Pro (v2) — program id and instruction discriminators.
// The program id defaults to mainnet; pass `programId` or call setV2ProgramId for devnet.
import { PublicKey } from "@solana/web3.js";

export const DEFAULT_V2_PROGRAM_ID = new PublicKey(
  "RiseP9yY3UnMxd1df7mgGJiR39frg9QGsr1ro3zxrDq", // mainnet
);
export const DEVNET_V2_PROGRAM_ID = new PublicKey(
  "9nJ9wghEHY8bnsJQYrqV77uC9y4ccFHcCT1XyJxAkBVR",
);

let programId = DEFAULT_V2_PROGRAM_ID;
/** Override the Rise Pro program id (e.g. at mainnet launch). */
export function setV2ProgramId(pk: PublicKey): void { programId = pk; }
export function v2ProgramId(): PublicKey { return programId; }

export const V2_COMPUTE_UNIT_LIMIT = 600_000;
export const V2_COMPUTE_UNIT_PRICE = 50_000; // micro-lamports

// sha256("global:<name>")[..8] — copied from the backend's verified table.
export const DISC = {
  buy: Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]),
  sell: Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]),
  deposit: Buffer.from([242, 35, 198, 137, 82, 225, 242, 182]),
  borrow: Buffer.from([228, 253, 131, 202, 207, 116, 89, 18]),
  repay: Buffer.from([234, 103, 67, 82, 208, 234, 219, 166]),
  withdraw: Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]),
  leverage_buy: Buffer.from([113, 153, 55, 91, 207, 24, 175, 171]),
  leverage_sell: Buffer.from([158, 249, 120, 75, 3, 70, 48, 108]),
  claim_creator_fees: Buffer.from([0, 23, 125, 234, 156, 118, 134, 89]),
  launch_buy: Buffer.from([207, 238, 3, 20, 23, 255, 115, 170]),
  launch_sell: Buffer.from([72, 99, 58, 220, 83, 244, 8, 82]),
  // Launch creation / crank / admin — checked against the risepro-program #43
  // devnet IDL.
  init_launch_market: Buffer.from([60, 8, 52, 165, 149, 222, 130, 152]),
  graduate: Buffer.from([45, 235, 225, 181, 17, 218, 64, 130]),
  claim_lp_fees: Buffer.from([72, 86, 212, 142, 60, 38, 74, 75]),
  set_collateral_launch_params: Buffer.from([21, 213, 82, 107, 76, 136, 241, 25]),
};

// Launch mode — fixed-supply markets sold on an exponential curve up to
// `sale_cap`, then migrated to a Raydium CPMM pool. Since risepro-program #43 a
// launch market runs on any listed collateral (wSOL, USDC, ...).
/** `Market.market_kind`: 0 = classic curve market, 1 = launch market. */
export const MARKET_KIND_CURVE = 0;
export const MARKET_KIND_LAUNCH = 1;
/** `Market.curve_kind` of launch markets (P0·e^{k·x}). */
export const CURVE_KIND_LAUNCH_EXP = 3;
/** `Market.launch_phase`. Only BONDING trades on the program; GRADUATING waits
 *  for the migration crank; GRADUATED trades on the Raydium pool. */
export const LAUNCH_PHASE = { BONDING: 0, GRADUATING: 1, GRADUATED: 2 } as const;
/** Launch tokens always have 9 decimals, whatever the collateral. */
export const LAUNCH_DECIMALS = 9;
/** Tokens sold on the curve before graduation (raw units). */
export const LAUNCH_SALE_CAP = 719_000_000n * 1_000_000_000n;
/** `k = ln 10 / LAUNCH_SALE_CAP` per raw token, Q64.96: every launch curve
 *  ends at 10x its start price. */
export const LAUNCH_CURVE_K_Q96 = 253_726_823_297n;
/** `Market.graduation_tier` / `init_launch_market`'s tier byte. Tier 0 is the
 *  wSOL 85 SOL curve; other collaterals offer tiers 1 and 2 when their
 *  CollateralConfig sets a raise for them. */
export const LAUNCH_TIER = { SOL_85: 0, T25K: 1, T69K: 2 } as const;
/** Raise (lamports) of the wSOL tiers 0 / 1 / 2 (fixed constants on-chain). */
export const LAUNCH_SOL_RAISE_LAMPORTS = [85_000_000_000n, 100_000_000_000n, 277_000_000_000n] as const;
/** Bounds of `set_collateral_launch_params` (raw collateral); 0 = tier off. */
export const LAUNCH_MIN_RAISE_RAW = 1_000_000n;
export const LAUNCH_MAX_RAISE_RAW = 10_000_000_000_000n;

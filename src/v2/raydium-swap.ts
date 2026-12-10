// Raydium CP-Swap quotes and swaps for graduated launch markets — exact mirror
// of `swap_base_input` (curve/calculator.rs) as the Rise backend runs it
// (src/services/raydium-swap.ts, src/utils/raydium.ts). Reserves are the vault
// balances minus the fee buckets Raydium keeps inside the vaults
// (`vault_amount_without_fee`).
//
// A Token-2022 collateral's transfer fee is applied as CP-Swap does: on a buy
// (collateral in) the curve runs on `amountIn - fee(amountIn)`; on a sell
// (collateral out) the trader receives `out - fee(out)` and the slippage
// minimum (`minimum_amount_out`) applies to that. The launch token has no
// transfer fee.
import { AccountInfo, Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import { RaydiumIds, raydiumIds, raydiumAuthorityPda } from "./raydium";
import { CollateralTransferFee, NO_TRANSFER_FEE, TransferFeeConfig, parseTransferFeeConfig } from "./transfer-fee";
import { RO, RW, cashAta, tokenAta, u64le, wrapNativeIxs, unwrapNativeIxs } from "./transactions/core";

export const RAYDIUM_FEE_RATE_DENOMINATOR = 1_000_000n;
export const RAYDIUM_SWAP_BASE_INPUT_DISC = Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]);
export const RAYDIUM_CREATOR_FEE_BOTH = 0;
export const RAYDIUM_CREATOR_FEE_ONLY_TOKEN_0 = 1;
export const RAYDIUM_CREATOR_FEE_ONLY_TOKEN_1 = 2;

export interface RaydiumAmmConfig {
  index: number;
  disableCreatePool: boolean;
  /** Rates in 1e-6 units. */
  tradeFeeRate: bigint;
  protocolFeeRate: bigint;
  fundFeeRate: bigint;
  createPoolFee: bigint;
  creatorFeeRate: bigint;
  creatorFeeShareRate: bigint;
}

export const RAYDIUM_AMM_CONFIG_LEN = 236;

/** `AmmConfig` (states/config.rs). */
export function decodeRaydiumAmmConfig(data: Buffer): RaydiumAmmConfig {
  if (data.length < RAYDIUM_AMM_CONFIG_LEN) throw new Error(`AmmConfig too short: ${data.length}`);
  return {
    index: data.readUInt16LE(10),
    disableCreatePool: data[9] !== 0,
    tradeFeeRate: data.readBigUInt64LE(12),
    protocolFeeRate: data.readBigUInt64LE(20),
    fundFeeRate: data.readBigUInt64LE(28),
    createPoolFee: data.readBigUInt64LE(36),
    creatorFeeRate: data.readBigUInt64LE(108),
    creatorFeeShareRate: data.readBigUInt64LE(116),
  };
}

export interface RaydiumPoolState {
  ammConfig: PublicKey;
  poolCreator: PublicKey;
  token0Vault: PublicKey;
  token1Vault: PublicKey;
  lpMint: PublicKey;
  token0Mint: PublicKey;
  token1Mint: PublicKey;
  token0Program: PublicKey;
  token1Program: PublicKey;
  observationKey: PublicKey;
  status: number;
  lpSupply: bigint;
  protocolFeesToken0: bigint;
  protocolFeesToken1: bigint;
  fundFeesToken0: bigint;
  fundFeesToken1: bigint;
  openTime: bigint;
  creatorFeeOn: number;
  enableCreatorFee: boolean;
  creatorFeesToken0: bigint;
  creatorFeesToken1: bigint;
}

export const RAYDIUM_POOL_STATE_LEN = 637;

const pkAt = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32));

/** Which side of a pool is the launch token: `mintToken` when given; without
 *  it the non-wSOL side, which needs one side to be wSOL. */
function tokenSide(state: RaydiumPoolState, address: PublicKey, mintToken?: PublicKey): boolean {
  if (mintToken) {
    const zero = state.token0Mint.equals(mintToken);
    if (!zero && !state.token1Mint.equals(mintToken)) {
      throw new Error(`Raydium pool ${address.toBase58()} does not trade ${mintToken.toBase58()}`);
    }
    return zero;
  }
  if (state.token0Mint.equals(NATIVE_MINT)) return false;
  if (state.token1Mint.equals(NATIVE_MINT)) return true;
  throw new Error(`Raydium pool ${address.toBase58()}: neither side is wSOL, pass the launch token mint`);
}

/** `PoolState` (states/pool.rs), offsets include the 8-byte discriminator. */
export function decodeRaydiumPoolState(data: Buffer): RaydiumPoolState {
  if (data.length < RAYDIUM_POOL_STATE_LEN) throw new Error(`PoolState too short: ${data.length}`);
  return {
    ammConfig: pkAt(data, 8),
    poolCreator: pkAt(data, 40),
    token0Vault: pkAt(data, 72),
    token1Vault: pkAt(data, 104),
    lpMint: pkAt(data, 136),
    token0Mint: pkAt(data, 168),
    token1Mint: pkAt(data, 200),
    token0Program: pkAt(data, 232),
    token1Program: pkAt(data, 264),
    observationKey: pkAt(data, 296),
    status: data[329],
    lpSupply: data.readBigUInt64LE(333),
    protocolFeesToken0: data.readBigUInt64LE(341),
    protocolFeesToken1: data.readBigUInt64LE(349),
    fundFeesToken0: data.readBigUInt64LE(357),
    fundFeesToken1: data.readBigUInt64LE(365),
    openTime: data.readBigUInt64LE(373),
    creatorFeeOn: data[389],
    enableCreatorFee: data[390] !== 0,
    creatorFeesToken0: data.readBigUInt64LE(397),
    creatorFeesToken1: data.readBigUInt64LE(405),
  };
}

export interface RaydiumPool extends RaydiumPoolState {
  address: PublicKey;
  config: RaydiumAmmConfig;
  /** Vault balances minus Raydium's protocol / fund / creator fee buckets. */
  reserve0: bigint;
  reserve1: bigint;
  /** Which side is the launch token. */
  tokenIsZero: boolean;
  /** The collateral side (wSOL or the launch market's other mint) and its
   *  token program, from the pool state. */
  mintMain: PublicKey;
  mainProgram: PublicKey;
  /** The collateral's TransferFeeConfig (null without one). The fee at the
   *  current epoch is `RiseProSDK.getRaydiumPool`'s `mainTransferFee`. */
  mainTransferFeeConfig: TransferFeeConfig | null;
}

export type RaydiumDirection = "buy" | "sell";

/** A RaydiumPool from its accounts as read (pool, AmmConfig, both vaults and,
 *  for the transfer fee, the collateral mint). `mintToken` picks the launch
 *  token side; without it the non-wSOL side is taken as the token (required
 *  when neither side is wSOL). Pure. */
export function raydiumPoolFromAccounts(
  address: PublicKey,
  poolData: Buffer,
  configData: Buffer,
  vault0Data: Buffer,
  vault1Data: Buffer,
  mainMintInfo: AccountInfo<Buffer> | null = null,
  mintToken?: PublicKey,
): RaydiumPool {
  const state = decodeRaydiumPoolState(poolData);
  const config = decodeRaydiumAmmConfig(configData);
  const amount = (d: Buffer) => {
    if (d.length < 72) throw new Error(`token account too short: ${d.length}`);
    return d.readBigUInt64LE(64);
  };
  const reserve0 = amount(vault0Data) - state.protocolFeesToken0 - state.fundFeesToken0 - state.creatorFeesToken0;
  const reserve1 = amount(vault1Data) - state.protocolFeesToken1 - state.fundFeesToken1 - state.creatorFeesToken1;
  const tokenIsZero = tokenSide(state, address, mintToken);
  const mintMain = tokenIsZero ? state.token1Mint : state.token0Mint;
  return {
    ...state,
    address,
    config,
    reserve0,
    reserve1,
    tokenIsZero,
    mintMain,
    mainProgram: tokenIsZero ? state.token1Program : state.token0Program,
    mainTransferFeeConfig: parseTransferFeeConfig(mintMain, mainMintInfo),
  };
}

/** Load a pool, its AmmConfig, both vaults and the collateral mint: two
 *  round trips (the pool names the rest). */
export async function fetchRaydiumPool(
  connection: Connection,
  address: PublicKey,
  mintToken?: PublicKey,
  ids: RaydiumIds = raydiumIds(),
): Promise<RaydiumPool> {
  const info = await connection.getAccountInfo(address, "confirmed");
  if (!info) throw new Error(`Raydium pool ${address.toBase58()} not found`);
  if (!info.owner.equals(ids.cpmmProgram)) {
    throw new Error(`account ${address.toBase58()} is not a Raydium CPMM pool`);
  }
  const state = decodeRaydiumPoolState(info.data);
  const tokenIsZero = tokenSide(state, address, mintToken);
  const mintMain = tokenIsZero ? state.token1Mint : state.token0Mint;
  const [cfg, v0, v1, mint] = await connection.getMultipleAccountsInfo(
    [state.ammConfig, state.token0Vault, state.token1Vault, mintMain],
    "confirmed",
  );
  if (!cfg || !v0 || !v1) throw new Error(`Raydium pool ${address.toBase58()}: config or vault missing`);
  return raydiumPoolFromAccounts(address, info.data, cfg.data, v0.data, v1.data, mint, mintToken);
}

/** Collateral and token reserves (`sol` is the collateral side, whatever it is). */
export function raydiumReserves(pool: RaydiumPool): { sol: bigint; token: bigint } {
  return pool.tokenIsZero
    ? { sol: pool.reserve1, token: pool.reserve0 }
    : { sol: pool.reserve0, token: pool.reserve1 };
}

/** Effective creator fee rate of a pool (0 when created with it off). */
export function raydiumCreatorFeeRate(pool: RaydiumPool): bigint {
  return pool.enableCreatorFee ? pool.config.creatorFeeRate : 0n;
}

/** Trade fee + creator fee the pool charges, in bps, for display. */
export function raydiumTotalFeeBps(pool: RaydiumPool): number {
  return Number(((pool.config.tradeFeeRate + raydiumCreatorFeeRate(pool)) * 10_000n) / RAYDIUM_FEE_RATE_DENOMINATOR);
}

const ceilRate = (amount: bigint, rate: bigint): bigint =>
  (amount * rate + RAYDIUM_FEE_RATE_DENOMINATOR - 1n) / RAYDIUM_FEE_RATE_DENOMINATOR;

/** `PoolState::is_creator_fee_on_input`. */
export function raydiumCreatorFeeOnInput(pool: RaydiumPool, inputIsToken0: boolean): boolean {
  switch (pool.creatorFeeOn) {
    case RAYDIUM_CREATOR_FEE_BOTH:
      return true;
    case RAYDIUM_CREATOR_FEE_ONLY_TOKEN_0:
      return inputIsToken0;
    case RAYDIUM_CREATOR_FEE_ONLY_TOKEN_1:
      return !inputIsToken0;
    default:
      return false;
  }
}

export interface RaydiumSwapQuote {
  amountIn: bigint;
  /** What the trader receives (after the collateral's transfer fee on a
   *  sell): pass `minOutWithSlippage(amountOut, bps)` as `minimumAmountOut`. */
  amountOut: bigint;
  /** Collateral transfer fee of the swap: on the input transfer (buy) or the
   *  output transfer (sell); 0 without a fee mint. */
  transferFee: bigint;
  tradeFee: bigint;
  creatorFee: bigint;
  feeBps: number;
  /** Raw collateral per raw token, before / after. */
  priceBefore: number;
  priceAfter: number;
}

/**
 * Exact mirror of `swap_base_input`: fees ceil'd in 1e-6 units; when the
 * creator fee sits on the input it is carved out of one combined fee,
 * otherwise taken off the output. `buy` = collateral in, launch token out;
 * `sell` = the reverse. `mainTransferFee` is the collateral's fee at the
 * current epoch (omitted = none).
 */
export function quoteRaydiumSwap(
  pool: RaydiumPool,
  direction: RaydiumDirection,
  amountIn: bigint,
  mainTransferFee: CollateralTransferFee = NO_TRANSFER_FEE,
): RaydiumSwapQuote {
  if (amountIn <= 0n) throw new Error("amountIn must be positive");
  const { sol, token } = raydiumReserves(pool);
  if (sol <= 0n || token <= 0n) throw new Error("pool has no reserves");
  const inputIsToken0 = direction === "buy" ? !pool.tokenIsZero : pool.tokenIsZero;
  const [reserveIn, reserveOut] = direction === "buy" ? [sol, token] : [token, sol];
  const tradeRate = pool.config.tradeFeeRate;
  const creatorRate = raydiumCreatorFeeRate(pool);
  const onInput = raydiumCreatorFeeOnInput(pool, inputIsToken0);
  const inputTransferFee = direction === "buy" ? mainTransferFee.fee(amountIn) : 0n;
  const actualIn = amountIn - inputTransferFee;
  if (actualIn <= 0n) throw new Error("DustTrade");

  let tradeFee: bigint;
  let creatorFee: bigint;
  let netIn: bigint;
  if (onInput) {
    const total = ceilRate(actualIn, tradeRate + creatorRate);
    creatorFee = tradeRate + creatorRate === 0n ? 0n : (total * creatorRate) / (tradeRate + creatorRate);
    tradeFee = total - creatorFee;
    netIn = actualIn - total;
  } else {
    tradeFee = ceilRate(actualIn, tradeRate);
    creatorFee = 0n;
    netIn = actualIn - tradeFee;
  }
  let amountOut = (reserveOut * netIn) / (reserveIn + netIn);
  if (!onInput) {
    creatorFee = ceilRate(amountOut, creatorRate);
    amountOut -= creatorFee;
  }
  const outputTransferFee = direction === "sell" ? mainTransferFee.fee(amountOut) : 0n;
  const received = amountOut - outputTransferFee;
  if (received <= 0n) throw new Error("DustOutput");

  const priceBefore = Number(sol) / Number(token);
  const priceAfter =
    direction === "buy"
      ? Number(sol + netIn) / Number(token - amountOut - (onInput ? 0n : creatorFee))
      : Number(sol - amountOut - (onInput ? 0n : creatorFee)) / Number(token + netIn);
  return {
    amountIn,
    amountOut: received,
    transferFee: inputTransferFee + outputTransferFee,
    tradeFee,
    creatorFee,
    feeBps: raydiumTotalFeeBps(pool),
    priceBefore,
    priceAfter,
  };
}

/**
 * Hand-rolled `swap_base_input` (instructions/swap_base_input.rs account
 * order). wSOL is wrapped before / unwrapped after; any other collateral is
 * used from its ATA. `minimumAmountOut` is checked by CP-Swap on what the
 * trader receives (after a transfer fee): use `RaydiumSwapQuote.amountOut`.
 */
export function buildRaydiumSwapIxs(args: {
  user: PublicKey;
  pool: RaydiumPool;
  mintToken: PublicKey;
  direction: RaydiumDirection;
  amountIn: bigint;
  minimumAmountOut: bigint;
  ids?: RaydiumIds;
}): { ix: TransactionInstruction; ixs: TransactionInstruction[] } {
  const { user, pool, mintToken, direction, amountIn, minimumAmountOut } = args;
  const ids = args.ids ?? raydiumIds();
  const tokenMint = pool.tokenIsZero ? pool.token0Mint : pool.token1Mint;
  if (!tokenMint.equals(mintToken)) throw new Error("pool does not trade this mint");
  const solVault = pool.tokenIsZero ? pool.token1Vault : pool.token0Vault;
  const tokenVault = pool.tokenIsZero ? pool.token0Vault : pool.token1Vault;
  const { mintMain, mainProgram } = pool;
  const userCash = cashAta(mintMain, user, mainProgram);
  const userToken = tokenAta(mintToken, user);
  const buy = direction === "buy";

  const ix = new TransactionInstruction({
    programId: ids.cpmmProgram,
    keys: [
      RO(user, true),
      RO(raydiumAuthorityPda(ids)),
      RO(pool.ammConfig),
      RW(pool.address),
      RW(buy ? userCash : userToken),
      RW(buy ? userToken : userCash),
      RW(buy ? solVault : tokenVault),
      RW(buy ? tokenVault : solVault),
      RO(buy ? mainProgram : TOKEN_2022_PROGRAM_ID),
      RO(buy ? TOKEN_2022_PROGRAM_ID : mainProgram),
      RO(buy ? mintMain : mintToken),
      RO(buy ? mintToken : mintMain),
      RW(pool.observationKey),
    ],
    data: Buffer.concat([RAYDIUM_SWAP_BASE_INPUT_DISC, u64le(amountIn), u64le(minimumAmountOut)]),
  });
  const outputAtaIx = createAssociatedTokenAccountIdempotentInstruction(
    user,
    buy ? userToken : userCash,
    user,
    buy ? mintToken : mintMain,
    buy ? TOKEN_2022_PROGRAM_ID : mainProgram,
  );
  const ixs = buy
    ? [...wrapNativeIxs(user, mintMain, amountIn.toString(), mainProgram), outputAtaIx, ix, ...unwrapNativeIxs(user, mintMain, mainProgram)]
    : [outputAtaIx, ix, ...unwrapNativeIxs(user, mintMain, mainProgram)];
  return { ix, ixs };
}

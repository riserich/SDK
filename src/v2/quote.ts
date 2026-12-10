// Market-level quoting: bridges a decoded Market account into the bit-exact
// curve mirror. Fee parameters are read straight off the account — one fetch
// is all a quote ever needs.
import {
  V2CurveState,
  CURVE_KIND_LINEAR,
  SELF_HEALING_FLAG,
  quoteBuy as quoteBuyState,
  quoteSell as quoteSellState,
  spotPriceQ64,
  BuyQuote,
  SellQuote,
  SellLedgers,
  CurveMathError,
} from "./math";
import { RiseProMarketAccount } from "./deserialize";
import {
  isLaunchMarket,
  launchSpotPrice,
  quoteLaunchBuy,
  quoteLaunchSell,
  LaunchBuyQuote,
  LaunchSellQuote,
} from "./launch";
import { CollateralTransferFee, NO_TRANSFER_FEE } from "./transfer-fee";

/** A market plus what the account alone does not carry: for launch markets,
 *  the SPL balance of the vault (launch markets back the floor with
 *  `vault.amount`, not `floor_reserve`); the collateral mint's decimals;
 *  whether a Token-2022 collateral is paused; and its transfer fee.
 *  `RiseProSDK.getMarket` fills all four. */
export type QuotableMarket = RiseProMarketAccount & {
  vaultBalance?: bigint;
  /** Decimals of `mintMain`. Classic markets equal `tokenDecimals`; launch
   *  tokens always have 9 decimals, whatever the collateral (USDC: 6). */
  collateralDecimals?: number;
  /** The collateral is a Token-2022 mint whose Pausable extension is paused:
   *  every transfer reverts, so quotes throw `CollateralPaused`. */
  collateralPaused?: boolean;
  /** The collateral's Token-2022 transfer fee at the current epoch
   *  (`transferFeeQuoter`). Omitted = none (wSOL, SPL Token, Token-2022
   *  without the extension). Only launch markets can have one. */
  transferFee?: CollateralTransferFee;
};

/** A market-level sell quote: `payout` leaves the vault, `received` reaches
 *  the seller (after the collateral's transfer fee, launch markets only; equal
 *  to `payout` otherwise). Slippage (`min_cash_out`) is checked on `received`. */
export type MarketSellQuote = SellQuote & {
  transferFee: bigint;
  received: bigint;
};

const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Decimals of the market's collateral: `m.collateralDecimals` when known.
 *  Otherwise classic markets use `tokenDecimals` (v2 enforces the equality)
 *  and wSOL launch markets 9; a launch market on another collateral throws
 *  rather than guess (its token has 9 decimals, USDC has 6). */
export function collateralDecimalsOf(m: QuotableMarket): number {
  if (m.collateralDecimals !== undefined) return m.collateralDecimals;
  if (!isLaunchMarket(m)) return m.tokenDecimals;
  if (m.mintMain === WSOL_MINT) return 9;
  throw new Error("launch market on a non-wSOL collateral: pass `collateralDecimals` (use RiseProSDK.getMarket)");
}

function assertNotPaused(m: QuotableMarket): void {
  if (m.collateralPaused) throw new CurveMathError("CollateralPaused");
}

function launchVault(m: QuotableMarket): bigint {
  if (m.vaultBalance === undefined) {
    throw new Error("launch market quote needs `vaultBalance` (use RiseProSDK.getMarket)");
  }
  return m.vaultBalance;
}

/** Decoded Market account → the curve state the mirror evaluates. */
export function curveStateFromMarket(m: RiseProMarketAccount): V2CurveState {
  return {
    curveKind: m.curveKind,
    charParams: m.charParams,
    floor: m.floorPrice,
    rampStartX: m.rampStartX,
    rampScalar: m.rampScalar,
    x2: m.x2Cached,
    mX1: m.mX1Cached,
    tokenSupply: m.tokenSupply,
    hingeX: m.curveKind === CURVE_KIND_LINEAR ? m.hingeX : m.hingeX,
    yShift: m.yShift,
    selfHealing: (m.flags & SELF_HEALING_FLAG) !== 0,
  };
}

/** Spot price in Q64.64 (collateral-raw per token-raw). */
export function spotPrice(m: RiseProMarketAccount): bigint {
  if (isLaunchMarket(m)) return launchSpotPrice(m);
  return spotPriceQ64(curveStateFromMarket(m));
}

/** Spot price as a float in whole collateral units per whole token (e.g. USDC
 *  per token). The Q64.64 spot is raw collateral per raw token, so it is
 *  scaled by 10^(tokenDecimals − collateralDecimals): a launch token (9
 *  decimals) on USDC (6) is worth 1000x the raw ratio. `collateralDecimals`
 *  defaults to `collateralDecimalsOf(m)`. */
export function spotPriceNumber(m: QuotableMarket, collateralDecimals: number = collateralDecimalsOf(m)): number {
  return (Number(spotPrice(m)) / 2 ** 64) * 10 ** (m.tokenDecimals - collateralDecimals);
}

/** Quote an exact-cash-in buy. `cashIn` in raw collateral units. Launch
 *  markets return a LaunchBuyQuote (`cashUsed` / `capHit` for the partial fill
 *  at the sale cap) and throw `LawOneViolated` on a buy the program would
 *  revert. */
export function quoteBuy(m: QuotableMarket, cashIn: bigint): BuyQuote | LaunchBuyQuote {
  assertNotPaused(m);
  if (isLaunchMarket(m)) return quoteLaunchBuy(m, cashIn, launchVault(m), m.transferFee ?? NO_TRANSFER_FEE);
  return quoteBuyState(
    curveStateFromMarket(m),
    cashIn,
    BigInt(m.buyFeeMbps),
    BigInt(m.feesCreator),
    BigInt(m.feesTeam),
    BigInt(m.reflectionBps),
    { floorReserve: m.floorReserve, totalDebt: m.totalDebt, debtFromPrice: m.debtFromPrice },
  );
}

/** Quote an exact-token-in sell. The Law-1 exit clamp is applied using the
 *  market's own ledgers, exactly like sell.rs. `received` is what the seller
 *  gets (after a launch collateral's transfer fee): compute `minCashOut` on it. */
export function quoteSell(m: QuotableMarket, tokenIn: bigint): MarketSellQuote {
  assertNotPaused(m);
  if (isLaunchMarket(m)) return quoteLaunchSell(m, tokenIn, launchVault(m), m.transferFee ?? NO_TRANSFER_FEE);
  const ledgers: SellLedgers = {
    floorReserve: m.floorReserve,
    priceReserve: m.priceReserve,
    totalDebt: m.totalDebt,
  };
  const q = quoteSellState(
    curveStateFromMarket(m),
    tokenIn,
    BigInt(m.sellFeeMbps),
    BigInt(m.feesCreator),
    BigInt(m.feesTeam),
    ledgers,
    BigInt(m.reflectionBps),
  );
  // Classic curve markets cannot use a fee collateral (the program refuses it).
  return { ...q, transferFee: 0n, received: q.payout };
}

/** `amount` less `slippageBps` (floored): the minimum out to pass a builder.
 *  Apply it to `BuyQuote.tokenOut` or to `MarketSellQuote.received` /
 *  `RaydiumSwapQuote.amountOut` (what the trader receives, after any transfer
 *  fee), never to a sell's `payout`. */
export function minOutWithSlippage(amount: bigint, slippageBps: bigint | number): bigint {
  const bps = BigInt(slippageBps);
  if (bps < 0n || bps > 10_000n) throw new Error("slippageBps must be within [0, 10000]");
  return (amount * (10_000n - bps)) / 10_000n;
}

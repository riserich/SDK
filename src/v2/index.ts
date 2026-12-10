// Rise Pro (v2) SDK — anchor-free: hand-assembled instructions mirroring the
// Rise backend's production builders (account orders proven by devnet
// simulation), plus a bit-exact off-chain quote oracle.
import {
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  TransactionInstruction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  DEFAULT_V2_PROGRAM_ID,
  DEVNET_V2_PROGRAM_ID,
  setV2ProgramId,
  v2ProgramId,
  V2_COMPUTE_UNIT_LIMIT,
  V2_COMPUTE_UNIT_PRICE,
  LAUNCH_PHASE,
} from "./constants";
import { marketPda, positionPda, vaultPda, launchPoolPda, collateralConfigPda, PDA_V2 } from "./pda";
import {
  decodeRiseProMarket,
  decodeRiseProPosition,
  decodeRiseProCollateralConfig,
  RiseProMarketAccount,
  RiseProPositionAccount,
  RiseProCollateralConfigAccount,
} from "./deserialize";
import { quoteBuy, quoteSell, spotPrice, spotPriceNumber } from "./quote";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { isLaunchMarket } from "./launch";
import {
  CollateralTransferFee,
  NO_TRANSFER_FEE,
  TransferFeeConfig,
  parseTransferFeeConfig,
  transferFeeNeedsEpoch,
  transferFeeQuoter,
} from "./transfer-fee";
import {
  RaydiumPool,
  RaydiumDirection,
  fetchRaydiumPool,
  quoteRaydiumSwap,
  buildRaydiumSwapIxs,
} from "./raydium-swap";
import {
  buildBuy,
  buildSell,
  buildDeposit,
  buildWithdraw,
  buildBorrow,
  buildRepay,
  buildLeverageBuy,
  buildLeverageSell,
  buildClaimCreatorFees,
  buildLaunchBuy,
  buildLaunchSell,
} from "./transactions/builders";

export * from "./constants";
export * from "./pda";
export * from "./deserialize";
export * from "./math";
export * from "./launch";
export * from "./raydium";
export * from "./raydium-swap";
export * from "./transfer-fee";
export {
  QuotableMarket,
  MarketSellQuote,
  minOutWithSlippage,
  collateralDecimalsOf,
  curveStateFromMarket,
  spotPrice,
  spotPriceNumber,
  quoteBuy as quoteBuyMarket,
  quoteSell as quoteSellMarket,
} from "./quote";
export * from "./transactions";

export interface RiseProSDKConfig {
  connection?: Connection;
  rpcUrl?: string;
  programId?: PublicKey;
  computeUnitLimit?: number;
  computeUnitPrice?: number;
}

export interface MarketV2 extends RiseProMarketAccount {
  /** The market PDA address. */
  address: PublicKey;
  /** `mintToken` / `mintMain` as PublicKeys (the decoder stores base58 strings). */
  mintTokenPk: PublicKey;
  mintMainPk: PublicKey;
  /** Token program owning `mintMain` (SPL Token or Token-2022), read from the market account. */
  tokenProgramMainPk: PublicKey;
  /** Launch markets only: SPL balance of the market vault (raw lamports),
   *  needed by launch quotes. Undefined on classic curve markets. */
  vaultBalance?: bigint;
  /** Decimals of the collateral (`mintMain`). Equal to `tokenDecimals` on
   *  classic markets; launch tokens always have 9 decimals, so a USDC launch
   *  market has 6 here and 9 in `tokenDecimals`. */
  collateralDecimals: number;
  /** The collateral is a Token-2022 mint whose Pausable extension is paused
   *  (e.g. a tokenized stock during a corporate action): every transfer
   *  reverts, so quotes throw `CollateralPaused`. Always false on SPL Token. */
  collateralPaused: boolean;
  /** The collateral's Token-2022 TransferFeeConfig, or null (wSOL, SPL Token,
   *  no extension). Only launch markets can be on a fee collateral. */
  transferFeeConfig: TransferFeeConfig | null;
  /** That fee at the current epoch, used by `quoteBuy` / `quoteSell`
   *  (`NO_TRANSFER_FEE` without one). A fee the issuer schedules for a later
   *  epoch is picked up by the next `getMarket` once it is in force. */
  transferFee: CollateralTransferFee;
  version: 2;
}

/** A Raydium CP-Swap pool plus its collateral's transfer fee at the current
 *  epoch, as `RiseProSDK.getRaydiumPool` returns it. */
export interface RaydiumPoolV2 extends RaydiumPool {
  mainTransferFee: CollateralTransferFee;
  /** The launch token of the pool. */
  mintToken: PublicKey;
}

/** A collateral's CollateralConfig plus the launch tiers it offers. */
export interface CollateralConfigV2 extends RiseProCollateralConfigAccount {
  address: PublicKey;
  /** Launch tiers (`LAUNCH_TIER`) a launch market can be created on with this
   *  collateral: those whose raise is set (`launchRaiseRaw[tier - 1] > 0`).
   *  Empty on wSOL, whose tiers 0 / 1 / 2 are program constants. */
  launchTiers: number[];
}

/** Token-2022 `ExtensionType::Pausable`. */
const EXT_PAUSABLE = 26;

/** True when `data` is a Token-2022 mint whose Pausable extension reads
 *  paused (account type byte 165 = Mint, TLV entries from 166). Any other
 *  account, or a mint without the extension, reads as not paused. */
export function mintPaused(data: Buffer): boolean {
  if (data.length <= 166 || data[165] !== 1) return false;
  let o = 166;
  while (o + 4 <= data.length) {
    const ty = data.readUInt16LE(o);
    const len = data.readUInt16LE(o + 2);
    const v = o + 4;
    if (ty === 0 || v + len > data.length) return false;
    if (ty === EXT_PAUSABLE) return len >= 33 && data[v + 32] !== 0;
    o = v + len;
  }
  return false;
}

type Amount = bigint | number | string;
const toBig = (v: Amount): bigint => BigInt(typeof v === "number" ? Math.trunc(v) : v.toString());

export class RiseProSDK {
  readonly connection: Connection;
  private readonly cuLimit: number;
  private readonly cuPrice: number;
  /** Current epoch cache (60 s), read only while a collateral's newer
   *  transfer fee is not yet in force. */
  private epochHit: { at: number; epoch: bigint } | null = null;
  /** Highest epoch seen (epochs only go up). */
  private epochFloor = 0n;

  constructor(cfg: RiseProSDKConfig = {}) {
    if (cfg.connection) this.connection = cfg.connection;
    else if (cfg.rpcUrl) this.connection = new Connection(cfg.rpcUrl, "confirmed");
    else throw new Error("RiseProSDK: connection or rpcUrl required");
    if (cfg.programId) setV2ProgramId(cfg.programId);
    this.cuLimit = cfg.computeUnitLimit ?? V2_COMPUTE_UNIT_LIMIT;
    this.cuPrice = cfg.computeUnitPrice ?? V2_COMPUTE_UNIT_PRICE;
  }

  /** Resolve + decode a market from its mint OR its market address.
   *  One getAccountInfo when given the market address; two when given a mint
   *  that is not a market (PDA derivation is free). Launch markets and
   *  Token-2022 collaterals add one getMultipleAccountsInfo (collateral mint,
   *  plus the vault on a launch market). A Token-2022 collateral with a
   *  transfer fee scheduled for a later epoch adds one getEpochInfo (cached
   *  60 s); none once the newer fee is in force. */
  async getMarket(mintOrMarket: PublicKey): Promise<MarketV2> {
    // Try as market address first.
    let address = mintOrMarket;
    let info = await this.connection.getAccountInfo(address);
    let decoded = info ? decodeRiseProMarket(info.data) : null;
    if (!decoded) {
      // Treat input as the token mint: market is a pure derivation.
      address = marketPda(mintOrMarket);
      info = await this.connection.getAccountInfo(address);
      decoded = info ? decodeRiseProMarket(info.data) : null;
    }
    if (!decoded) throw new Error(`RiseProSDK: no v2 market found for ${mintOrMarket.toBase58()}`);
    // Launch markets back the floor with the vault's SPL balance; the
    // collateral mint gives its decimals (a launch token has 9 whatever the
    // collateral) and, on Token-2022, the Pausable state. Both in one extra
    // read; a classic SPL Token market needs neither (decimals are equal, no
    // pause). The vault is closed at graduation, so a missing vault reads as 0.
    const launch = isLaunchMarket(decoded);
    const mintMainPk = new PublicKey(decoded.mintMain);
    const tokenProgramMainPk = new PublicKey(decoded.tokenProgramMain);
    const is2022 = tokenProgramMainPk.equals(TOKEN_2022_PROGRAM_ID);
    let vaultBalance: bigint | undefined;
    let collateralDecimals = decoded.tokenDecimals;
    let collateralPaused = false;
    let transferFeeConfig: TransferFeeConfig | null = null;
    if (launch || is2022) {
      const keys = launch ? [mintMainPk, vaultPda(address)] : [mintMainPk];
      const [mint, vault] = await this.connection.getMultipleAccountsInfo(keys);
      if (!mint) throw new Error(`RiseProSDK: collateral mint ${decoded.mintMain} not found`);
      collateralDecimals = mint.data[44];
      collateralPaused = is2022 && mintPaused(mint.data);
      if (is2022) transferFeeConfig = parseTransferFeeConfig(mintMainPk, mint);
      if (launch) vaultBalance = vault ? vault.data.readBigUInt64LE(64) : 0n;
    }
    const transferFee = await this.transferFeeAt(transferFeeConfig);
    return {
      ...decoded,
      address,
      mintTokenPk: new PublicKey(decoded.mintToken),
      mintMainPk,
      tokenProgramMainPk,
      vaultBalance,
      collateralDecimals,
      collateralPaused,
      transferFeeConfig,
      transferFee,
      version: 2,
    };
  }

  /** The cluster's current epoch, cached 60 s. */
  async currentEpoch(): Promise<bigint> {
    if (this.epochHit && Date.now() - this.epochHit.at < 60_000) return this.epochHit.epoch;
    const info = await this.connection.getEpochInfo("confirmed");
    this.epochHit = { at: Date.now(), epoch: BigInt(info.epoch) };
    if (this.epochHit.epoch > this.epochFloor) this.epochFloor = this.epochHit.epoch;
    return this.epochHit.epoch;
  }

  /** A TransferFeeConfig frozen at the epoch a transfer made now lands in.
   *  No RPC call when the older and newer fees are equal or the newer one is
   *  known to be in force (it then stays in force); otherwise the current
   *  epoch (cached 60 s). NO_TRANSFER_FEE for null. */
  async transferFeeAt(cfg: TransferFeeConfig | null): Promise<CollateralTransferFee> {
    if (!cfg) return NO_TRANSFER_FEE;
    if (!transferFeeNeedsEpoch(cfg, this.epochFloor)) {
      const n = cfg.newerTransferFee.epoch;
      return transferFeeQuoter(cfg, this.epochFloor > n ? this.epochFloor : n);
    }
    return transferFeeQuoter(cfg, await this.currentEpoch());
  }

  /** The Raydium CP-Swap pool of a graduated launch market (given the market,
   *  or the pool address and optionally its launch token), with its
   *  collateral's transfer fee. Two round trips (+ getEpochInfo while a
   *  scheduled fee is not yet in force). */
  async getRaydiumPool(marketOrPool: MarketV2 | PublicKey, mintToken?: PublicKey): Promise<RaydiumPoolV2> {
    const isMarket = !(marketOrPool instanceof PublicKey);
    const address = isMarket ? launchPoolPda((marketOrPool as MarketV2).address) : (marketOrPool as PublicKey);
    const token = isMarket ? (marketOrPool as MarketV2).mintTokenPk : mintToken;
    const pool = await fetchRaydiumPool(this.connection, address, token);
    const mainTransferFee = await this.transferFeeAt(pool.mainTransferFeeConfig);
    return { ...pool, mainTransferFee, mintToken: pool.tokenIsZero ? pool.token0Mint : pool.token1Mint };
  }

  /** Quote a `swap_base_input` on a graduated launch market's pool: `buy` =
   *  collateral in, `sell` = launch token in. `amountOut` is what the trader
   *  receives (after the collateral's transfer fee). */
  quoteRaydiumSwap(pool: RaydiumPoolV2, direction: RaydiumDirection, amountIn: Amount) {
    return quoteRaydiumSwap(pool, direction, toBig(amountIn), pool.mainTransferFee);
  }

  /** The CollateralConfig of a collateral mint (decimals, min trade, launch
   *  raises), or null when the mint is not listed. */
  async getCollateralConfig(mintMain: PublicKey): Promise<CollateralConfigV2 | null> {
    const address = collateralConfigPda(mintMain);
    const info = await this.connection.getAccountInfo(address);
    const decoded = info ? decodeRiseProCollateralConfig(info.data) : null;
    if (!decoded) return null;
    const launchTiers = decoded.launchRaiseRaw.flatMap((r, i) => (r > 0n ? [i + 1] : []));
    return { ...decoded, address, launchTiers };
  }

  /** Lending/leverage position; zeros when the account does not exist. */
  async getPosition(
    market: PublicKey,
    owner: PublicKey,
  ): Promise<RiseProPositionAccount> {
    const info = await this.connection.getAccountInfo(positionPda(market, owner));
    const decoded = info ? decodeRiseProPosition(info.data) : null;
    return (
      decoded ?? { bump: 0, market, owner, collateral: 0n, debt: 0n }
    );
  }

  quoteBuy(market: MarketV2, cashIn: Amount) {
    return quoteBuy(market, toBig(cashIn));
  }
  quoteSell(market: MarketV2, tokenIn: Amount) {
    return quoteSell(market, toBig(tokenIn));
  }
  spotPrice(market: MarketV2): bigint {
    return spotPrice(market);
  }
  /** Spot price as a float, whole collateral units per whole token (e.g. USDC
   *  per token on a USDC launch market). */
  spotPriceNumber(market: MarketV2): number {
    return spotPriceNumber(market, market.collateralDecimals);
  }

  private async compile(
    payer: PublicKey,
    ixs: TransactionInstruction[],
  ): Promise<VersionedTransaction> {
    const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: this.cuLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.cuPrice }),
        ...ixs,
      ],
    }).compileToV0Message();
    return new VersionedTransaction(msg);
  }

  /** Launch markets trade on the program only while bonding (phase 0). */
  private assertLaunchTradable(market: MarketV2): void {
    if (market.launchPhase === LAUNCH_PHASE.GRADUATING) {
      throw new Error("RiseProSDK: launch market sale cap filled, graduation to Raydium pending — trading paused");
    }
    if (market.launchPhase === LAUNCH_PHASE.GRADUATED) {
      throw new Error(
        `RiseProSDK: launch market graduated — trade on its Raydium CPMM pool ${launchPoolPda(market.address).toBase58()}`,
      );
    }
  }

  /** Deposit / borrow / leverage do not exist on launch markets (the program
   *  rejects them with NotForLaunchMarket, 7012). Creator fees are claimed as usual. */
  private assertNotLaunch(market: MarketV2, what: string): void {
    if (isLaunchMarket(market)) throw new Error(`RiseProSDK: ${what} is not available on launch markets`);
  }

  /** `minTokenOut`: e.g. `minOutWithSlippage(quote.tokenOut, bps)`. */
  async buildBuyTransaction(
    market: MarketV2,
    wallet: PublicKey,
    cashIn: Amount,
    minTokenOut: Amount = 0n,
  ): Promise<VersionedTransaction> {
    if (isLaunchMarket(market)) {
      this.assertLaunchTradable(market);
      const { ixs } = buildLaunchBuy(
        wallet, market.address, market.mintTokenPk,
        toBig(cashIn).toString(), toBig(minTokenOut).toString(),
        market.mintMainPk, market.tokenProgramMainPk,
      );
      return this.compile(wallet, ixs);
    }
    const { ixs } = buildBuy(
      wallet, market.address, market.mintTokenPk, market.mintMainPk,
      toBig(cashIn).toString(), toBig(minTokenOut).toString(), market.tokenProgramMainPk,
    );
    return this.compile(wallet, ixs);
  }

  /** `minCashOut` is checked on what the seller receives, after a launch
   *  collateral's transfer fee: pass `minOutWithSlippage(quote.received, bps)`,
   *  not a value derived from `quote.payout`. */
  async buildSellTransaction(
    market: MarketV2,
    wallet: PublicKey,
    tokenIn: Amount,
    minCashOut: Amount = 0n,
  ): Promise<VersionedTransaction> {
    if (isLaunchMarket(market)) {
      this.assertLaunchTradable(market);
      const { ixs } = buildLaunchSell(
        wallet, market.address, market.mintTokenPk,
        toBig(tokenIn).toString(), toBig(minCashOut).toString(),
        market.mintMainPk, market.tokenProgramMainPk,
      );
      return this.compile(wallet, ixs);
    }
    const { ixs } = buildSell(
      wallet, market.address, market.mintTokenPk, market.mintMainPk,
      toBig(tokenIn).toString(), toBig(minCashOut).toString(), market.tokenProgramMainPk,
    );
    return this.compile(wallet, ixs);
  }

  /** A Raydium CP-Swap `swap_base_input` on a graduated launch market's pool.
   *  `minimumAmountOut` is checked on what the trader receives: pass
   *  `minOutWithSlippage(quote.amountOut, bps)`. */
  async buildRaydiumSwapTransaction(
    pool: RaydiumPoolV2,
    wallet: PublicKey,
    direction: RaydiumDirection,
    amountIn: Amount,
    minimumAmountOut: Amount = 0n,
  ): Promise<VersionedTransaction> {
    const { ixs } = buildRaydiumSwapIxs({
      user: wallet,
      pool,
      mintToken: pool.mintToken,
      direction,
      amountIn: toBig(amountIn),
      minimumAmountOut: toBig(minimumAmountOut),
    });
    return this.compile(wallet, ixs);
  }

  async buildDepositTransaction(
    market: MarketV2,
    wallet: PublicKey,
    amount: Amount,
  ): Promise<VersionedTransaction> {
    this.assertNotLaunch(market, "deposit");
    const { ix } = buildDeposit(wallet, market.address, market.mintTokenPk, toBig(amount).toString());
    return this.compile(wallet, [ix]);
  }

  async buildWithdrawTransaction(
    market: MarketV2,
    wallet: PublicKey,
    amount: Amount,
  ): Promise<VersionedTransaction> {
    const { ix } = buildWithdraw(wallet, market.address, market.mintTokenPk, toBig(amount).toString());
    return this.compile(wallet, [ix]);
  }

  async buildBorrowTransaction(
    market: MarketV2,
    wallet: PublicKey,
    amount: Amount,
  ): Promise<VersionedTransaction> {
    this.assertNotLaunch(market, "borrow");
    const { ixs } = buildBorrow(wallet, market.address, market.mintMainPk, toBig(amount).toString(), market.tokenProgramMainPk);
    return this.compile(wallet, ixs);
  }

  async buildRepayTransaction(
    market: MarketV2,
    wallet: PublicKey,
    amount: Amount,
  ): Promise<VersionedTransaction> {
    const { ixs } = buildRepay(wallet, market.address, market.mintMainPk, toBig(amount).toString(), market.tokenProgramMainPk);
    return this.compile(wallet, ixs);
  }

  async buildLeverageBuyTransaction(
    market: MarketV2,
    wallet: PublicKey,
    cashIn: Amount,
    borrowAmount: Amount,
    minTokenOut: Amount = 0n,
  ): Promise<VersionedTransaction> {
    this.assertNotLaunch(market, "leverage buy");
    const { ixs } = buildLeverageBuy(
      wallet, market.address, market.mintTokenPk, market.mintMainPk,
      toBig(cashIn).toString(), toBig(borrowAmount).toString(), toBig(minTokenOut).toString(),
      market.tokenProgramMainPk,
    );
    return this.compile(wallet, ixs);
  }

  async buildLeverageSellTransaction(
    market: MarketV2,
    wallet: PublicKey,
    collateralIn: Amount,
    decreaseDebtBy: Amount,
    minCashOut: Amount = 0n,
  ): Promise<VersionedTransaction> {
    this.assertNotLaunch(market, "leverage sell");
    const { ixs } = buildLeverageSell(
      wallet, market.address, market.mintTokenPk, market.mintMainPk,
      toBig(collateralIn).toString(), toBig(decreaseDebtBy).toString(), toBig(minCashOut).toString(),
      market.tokenProgramMainPk,
    );
    return this.compile(wallet, ixs);
  }

  async buildClaimCreatorFeesTransaction(
    market: MarketV2,
    creator: PublicKey,
  ): Promise<VersionedTransaction> {
    const { ixs } = buildClaimCreatorFees(creator, market.address, market.mintMainPk, market.tokenProgramMainPk);
    return this.compile(creator, ixs);
  }
}

export { DEFAULT_V2_PROGRAM_ID, DEVNET_V2_PROGRAM_ID, v2ProgramId, setV2ProgramId, PDA_V2 };

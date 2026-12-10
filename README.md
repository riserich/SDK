# Rise SDK

TypeScript SDK for [Rise Protocol](https://rise.rich) — quote, buy, and sell tokens on Solana bonding curves.

Rise runs two on-chain programs, and this SDK covers both:

| | Program | Client |
|---|---|---|
| **v1** — Rise (Mayflower) | `RiseZSHaLdj7pfn1tisUoSdG2i3QcVz9sQKuaRG9rar` | `RiseSDK` |
| **v2** — Rise Pro | `RiseP9yY3UnMxd1df7mgGJiR39frg9QGsr1ro3zxrDq` | `RiseProSDK` |
| either | — | `Rise` (facade, detects the version for you) |

## Install

```bash
npm install @riserich/sdk
```

## Quick Start — the `Rise` facade (recommended)

`Rise` works with any Rise token: it detects whether a market is v1 or v2 and calls the right client.

```typescript
import { Rise } from "@riserich/sdk";
import { PublicKey } from "@solana/web3.js";

const rise = new Rise({ rpcUrl: "https://api.mainnet-beta.solana.com" });
const mint = new PublicKey("TokenMint...rise");
const wallet = new PublicKey("YourWallet...");

// Detects the version (one extra RPC call) and returns the market; `market.version` is 1 or 2.
const market = await rise.getMarket(mint);

// Unsigned VersionedTransactions, for either version.
const buyTx = await rise.buildBuyTransaction({ wallet, market: mint, cashIn: 10_000_000n, minTokenOut: 0n });
const sellTx = await rise.buildSellTransaction({ wallet, market: mint, tokenIn: 1_000_000n, minCashOut: 0n });

// v2: let the facade compute the minimum from a fresh quote (1%), on what the
// wallet receives (after a collateral transfer fee, if any).
const safeSellTx = await rise.buildSellTransaction({ wallet, market: mint, tokenIn: 1_000_000n, slippageBps: 100 });
```

Quotes use the version-specific clients, available on the facade as `rise.v1` and `rise.v2`:

```typescript
if (market.version === 2) {
  const q = rise.v2.quoteBuy(market, 10_000_000n);
} else {
  const q = await rise.v1.quote(market, 1_000_000_000, "buy");
}
```

### Already know the version? Skip the detection

Detection costs one extra RPC call per facade call. If you know the version:

- pass `version: 1 | 2` to the facade methods (`getMarket(mint, 2)`, `buildBuyTransaction({ ..., version: 2 })`), or
- use the client directly — `RiseSDK` for v1, `RiseProSDK` for v2 — and reuse the market you fetched once: quotes then need no RPC at all, and building a transaction only fetches a blockhash.

---

## v2 — `RiseProSDK`

```typescript
import { RiseProSDK } from "@riserich/sdk";

const sdk = new RiseProSDK({ rpcUrl: "https://api.mainnet-beta.solana.com" });

// Accepts the token mint or the market address.
const market = await sdk.getMarket(new PublicKey("TokenMint...rise"));
console.log("spot:", sdk.spotPriceNumber(market)); // whole collateral units per whole token (e.g. USDC per token)
```

### Quote (no RPC call)

All v2 amounts are **raw `bigint`** (smallest units). A classic v2 token has the **same decimals as its collateral** (USDC 6, SOL 9, …). A launch token always has **9 decimals**, whatever its collateral, so on a USDC launch market cash amounts have 6 decimals and token amounts 9. `getMarket` reads the collateral's decimals into `market.collateralDecimals`, and `spotPriceNumber` scales by it.

Collaterals can be SPL Token or Token-2022 mints (e.g. tokenized stocks). `getMarket` reads the collateral's token program from the market account (`market.tokenProgramMainPk`) and every builder uses it, so nothing changes on the caller's side.

```typescript
const buy = sdk.quoteBuy(market, 10_000_000n);   // 10 USDC in
buy.tokenOut;    // tokens received
buy.fee.total;   // trading fee (plus buy.reflection when the token has a reflection tax)
buy.spotAfter;   // spot after the trade, Q64.64

const sell = sdk.quoteSell(market, 1_000_000n);  // 1 token in
sell.received;       // collateral the wallet receives: after fees and, on a launch market, the collateral's transfer fee
sell.payout;         // collateral leaving the vault after fees (= received unless the collateral has a transfer fee)
sell.bookShortfall;  // > 0 when the exit is capped by the market's reserves (already deducted from payout)
```

Quotes are bit-exact with the program: the realized result equals the quote when the market has not moved in between.

### Buy / sell

```typescript
import { v2 } from "@riserich/sdk";
const slippageBps = 100; // 1%
const buyTx = await sdk.buildBuyTransaction(market, wallet, 10_000_000n, v2.minOutWithSlippage(buy.tokenOut, slippageBps));
// The program checks min_cash_out on what the seller receives: use `received`, not `payout`.
const sellTx = await sdk.buildSellTransaction(market, wallet, 1_000_000n, v2.minOutWithSlippage(sell.received, slippageBps));
// sign and send with your wallet adapter
```

SOL markets are handled automatically (wrap on buy, unwrap on sell).

### Launch markets

Launch markets (`market.marketKind === 1`) are fixed-supply tokens (9 decimals) on any listed collateral: wSOL, USDC, or another mint the protocol lists. They sell on an exponential curve up to `market.saleCap`, then graduate to a Raydium CPMM pool paired with that collateral. The same calls work on them: `quoteBuy`, `quoteSell`, `spotPrice`, `buildBuyTransaction` and `buildSellTransaction` switch to the `launch_buy` / `launch_sell` instructions on their own, with the market's collateral and its token program. A wSOL buy is wrapped and unwrapped. On any other collateral the cash comes from the wallet's associated token account and nothing is wrapped.

`getMarket` makes one extra read on launch markets, in a single call: the vault balance (`market.vaultBalance`) and the collateral mint (`market.collateralDecimals`, and `market.collateralPaused` for a Token-2022 collateral). Quotes still need no RPC call.

Each launch market records the tier it was created on and the raise its curve was built for:

| Field | |
|---|---|
| `graduationTier` | `v2.LAUNCH_TIER`: `0` = the 85 SOL curve (wSOL only), `1` = "25k", `2` = "69k" |
| `launchRaiseRaw` | the raise `R` in raw collateral: what buyers pay in total, net of fees, to reach the sale cap. `0` on markets created before it was recorded |

`v2.launchRaise(market)` returns `launchRaiseRaw`, or the curve's price for the whole sale when it is not recorded. On a non-wSOL collateral the tiers and their raises come from the collateral's config: `sdk.getCollateralConfig(mint)` returns `launchRaiseRaw` and `launchTiers`, the tiers a launch market can be created on. The curve starts at `v2.launchP0FromRaise(R)` and ends 10x higher at the sale cap.

A launch buy must leave the market's vault backing the floor (`vault ≥ floor × supply`). The program reverts a buy that would not. `quoteBuy` throws `CurveMathError("LawOneViolated")` for such a buy instead of returning a quote. Quotes throw `CollateralPaused` while a Token-2022 collateral is paused, because every transfer of that mint fails.

Since 0.7.0, launch quotes run on the market's own current curve (floor band, ramp, then the launch curve, refitted on-chain after a sell lands in the floor band), and the builders create the receiving token account first, as the program no longer does.

```typescript
const buy = sdk.quoteBuy(market, 2_000_000_000n); // 2 SOL in (or 2,000 USDC on a USDC market: 6 decimals)
if ("capHit" in buy && buy.capHit) {
  // This buy fills the last tokens of the sale: only buy.cashUsed is spent,
  // the rest of the cash stays in the wallet.
}
```

Trading on the program depends on `market.launchPhase`:

| `launchPhase` | | Buy / sell |
|---|---|---|
| `0` bonding | the curve is selling | yes |
| `1` graduating | the sale cap is filled and the migration is pending | the builders throw |
| `2` graduated | the token trades on its Raydium pool, at `v2.launchPoolPda(market.address)` | the builders throw with the pool address; use `getRaydiumPool` / `quoteRaydiumSwap` / `buildRaydiumSwapTransaction` |

#### Collateral with a transfer fee (Token-2022)

A launch market may use a Token-2022 collateral with the TransferFee extension (classic curve markets cannot: the program refuses such a mint). Token-2022 withholds the fee at the destination of each transfer, so the SDK quotes exactly what the program does:

- **Buy**: the vault leg (`cashUsed` less the creator and team legs) arrives less its fee. The curve is quoted on `net = cashIn − fees − transferFee(vault leg)`, and `buy.transferFee` is that fee. A buy that fills the sale cap grosses the cap's cost up through the inverse fee: `buy.cashUsed` is the smallest cash whose net covers it, as the program computes it. The floor check (`LawOneViolated`) uses what the vault actually receives.
- **Sell**: `sell.payout` leaves the vault and `sell.received = payout − transferFee(payout)` reaches the wallet. The program checks `minCashOut` against `received`.
- **Raydium, after graduation**: on a buy the pool runs on `amountIn − transferFee(amountIn)`; on a sell the wallet receives `out − transferFee(out)`. `quote.amountOut` is what the wallet receives in both directions, and CP-Swap checks `minimumAmountOut` against it.

`getMarket` reads the fee from the collateral mint it already fetches (`market.transferFeeConfig`, and `market.transferFee`, the fee for the current epoch). The current epoch is read (one `getEpochInfo`, cached 60 s) only while the mint has a newer fee scheduled for a later epoch. Without a fee extension on the mint, `transferFee` is `v2.NO_TRANSFER_FEE`; with an extension set to 0 bps it is a real quoter that always charges 0. Either way every quote is the same as before; use `v2.chargesTransferFee(market.transferFee)` to test whether a fee applies, not an identity check against `NO_TRANSFER_FEE`. When you build markets yourself, pass `transferFee: v2.transferFeeQuoter(config, epoch)` with them. The fee maths is also exported as plain functions: `v2.parseTransferFeeConfig`, `v2.transferFeeAt`, `v2.inverseTransferFeeAt` and `v2.epochTransferFee`.

```typescript
const pool = await sdk.getRaydiumPool(market);          // graduated launch market (or a pool address)
const q = sdk.quoteRaydiumSwap(pool, "sell", 1_000_000_000n);
q.amountOut;    // collateral the wallet receives, after the pool fees and the transfer fee
q.transferFee;  // fee on the input (buy) or the output (sell); 0 without one
const tx = await sdk.buildRaydiumSwapTransaction(pool, wallet, "sell", 1_000_000_000n, v2.minOutWithSlippage(q.amountOut, 100));
```

The fee for an epoch is the mint's newer fee once that epoch is reached, else the older one, and equals `min(ceil(amount × bps / 10000), maximumFee)`. The fee collected stays withheld in the receiving accounts. Only the mint's withdraw authority can collect it, not Rise.

Deposit, borrow and leverage don't exist on launch markets, so those builders throw. Creators claim their fees with `buildClaimCreatorFeesTransaction`, as on any market.

The low-level builders for launch creation, graduation and admin are exported under `v2` too. Each returns the instruction; you sign and send it.

| Builder | Instruction | Who signs |
|---|---|---|
| `buildInitLaunchMarket` | `init_launch_market`, on any listed collateral and tier | the creator |
| `buildGraduate` | `graduate`, into the Raydium pool | the protocol's graduation crank only |
| `buildClaimLpFees` | `claim_lp_fees`, from the graduated pool's fees | the protocol's graduation crank only |
| `buildSetCollateralLaunchParams` | `set_collateral_launch_params`, the raises of tiers 1 and 2 on a collateral | the protocol admin |

`graduate` and `claim_lp_fees` carry 31 accounts. Send them as v0 transactions with an address lookup table, with a raised compute limit (`GRADUATE_CU_LIMIT`, `CLAIM_LP_FEES_CU_LIMIT`). A Token-2022 collateral that Raydium CP-Swap only pools through its whitelist also needs `v2.raydiumSupportMintPda(mint)` as the last argument of `buildSetCollateralLaunchParams`, `buildInitLaunchMarket` and `buildGraduate`. The Raydium program ids follow the Rise Pro program id in use: mainnet ids for the mainnet program, devnet ids otherwise.

### Lending, leverage and creator fees

Every builder returns an unsigned `VersionedTransaction`.

```typescript
// Position of a wallet on a market (zeros when none).
const pos = await sdk.getPosition(market.address, wallet); // { collateral, debt }

// Lending: deposit tokens as collateral, borrow collateral currency against them.
await sdk.buildDepositTransaction(market, wallet, tokens);
await sdk.buildBorrowTransaction(market, wallet, amount);
await sdk.buildRepayTransaction(market, wallet, amount);
await sdk.buildWithdrawTransaction(market, wallet, tokens);

// Leverage: buy with your cash + borrowed cash in one transaction (tokens stay as collateral) …
await sdk.buildLeverageBuyTransaction(market, wallet, cashIn, borrowAmount, minTokenOut);
// … and unwind: sell collateral, repay debt, receive the rest.
await sdk.buildLeverageSellTransaction(market, wallet, collateralIn, decreaseDebtBy, minCashOut);

// Creator: claim the accumulated creator fees.
await sdk.buildClaimCreatorFeesTransaction(market, creatorWallet);
```

### Options, program id and devnet

| Option | Default | |
|---|---|---|
| `rpcUrl` / `connection` | — | RPC endpoint (one is required) |
| `programId` | mainnet `RiseP9yY…` | the Rise Pro program |
| `computeUnitLimit` | `600000` | compute budget per transaction |
| `computeUnitPrice` | `50000` | priority fee, micro-lamports per CU |

For **devnet**, pass the devnet program id:

```typescript
import { RiseProSDK, Rise, v2 } from "@riserich/sdk";

const sdk = new RiseProSDK({ rpcUrl: DEVNET_RPC, programId: v2.DEVNET_V2_PROGRAM_ID });
const rise = new Rise({ rpcUrl: DEVNET_RPC, v2ProgramId: v2.DEVNET_V2_PROGRAM_ID });
```

---

## v1 — `RiseSDK`

```typescript
import { RiseSDK } from "@riserich/sdk";

const rise = new RiseSDK({ rpcUrl: "https://api.mainnet-beta.solana.com" });

// Get market data
const market = await rise.getMarket("2QhguqVE2DsqD9XBsKK9ZZpEAWyGwv4LRfPSymnG5UuM");

console.log(`Price: ${market.price}`);
console.log(`Floor: ${market.floorPrice}`);
console.log(`Supply: ${market.supplyHuman}`);
console.log(`Buy fee: ${market.buyFee * 100}%`);
```

### Quote

```typescript
// Buy quote: how many tokens for 1 SOL?
const buyQuote = await rise.quote(market, 1_000_000_000, "buy"); // 1 SOL in lamports
console.log(`Tokens out: ${buyQuote.amountOutHuman}`);
console.log(`Price impact: ${(buyQuote.priceImpact * 100).toFixed(2)}%`);
console.log(`Fee: ${buyQuote.feeHuman}`);

// Sell quote: how much SOL for 1000 tokens?
const sellQuote = await rise.quote(market, 1000_000_000_000, "sell"); // 1000 tokens (9 decimals)
console.log(`Cash out: ${sellQuote.amountOutHuman}`);

// Quote with fresh on-chain data (pass address instead of cached market)
const freshQuote = await rise.quote("2QhguqVE...", 1_000_000_000, "buy");
```

### Build Transactions

```typescript
const wallet = "YourWalletAddress...";

// Build buy transaction (returns unsigned VersionedTransaction)
const buyTx = await rise.buildBuyTransaction(
  market,           // or market address string
  wallet,
  1_000_000_000,    // cashIn: 1 SOL in lamports
  0,                // minTokenOut: set to 0 for no slippage protection
);

// Build sell transaction
const sellTx = await rise.buildSellTransaction(
  market,
  wallet,
  1000_000_000_000, // tokenIn: 1000 tokens (9 decimals)
  0,                // minCashOut
);

// Sign and send with your wallet adapter
const signature = await wallet.signAndSendTransaction(buyTx);
```

### API

#### `new RiseSDK(opts)`

| Option | Type | Description |
|--------|------|-------------|
| `rpcUrl` | `string` | Solana RPC endpoint URL |
| `connection` | `Connection` | Existing `@solana/web3.js` Connection |

#### `rise.getMarket(address)`

Fetches market data from on-chain (2 RPC calls). Returns `MarketData` with all fields from Rise Market, MarketMeta, and MarketLinear accounts.

#### `rise.quote(marketOrAddress, amount, direction)`

Calculates trade outcome. Pass `MarketData` for no RPC calls, or pass address string for fresh data.

| Param | Type | Description |
|-------|------|-------------|
| `marketOrAddress` | `MarketData \| string` | Cached market data or address |
| `amount` | `number \| bigint` | Amount in RAW (lamports / smallest unit) |
| `direction` | `"buy" \| "sell"` | Trade direction |

#### `rise.buildBuyTransaction(marketOrAddress, wallet, cashIn, minTokenOut)`

Builds an unsigned `VersionedTransaction` for buying tokens. Handles WSOL wrapping automatically.

#### `rise.buildSellTransaction(marketOrAddress, wallet, tokenIn, minCashOut)`

Builds an unsigned `VersionedTransaction` for selling tokens. Handles WSOL unwrapping automatically.

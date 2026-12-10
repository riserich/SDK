// Generates tests/fixtures/transfer-fee-vectors.json from the Rise backend's
// transfer-fee mirror (verified on devnet to the raw unit): src/utils/
// transfer-fee.ts, src/utils/launch-curve.ts (quoteLaunchBuy / quoteLaunchSell
// with a transfer fee) and src/services/raydium-swap.ts (quoteRaydiumSwap).
// tests/launch-transfer-fee.js then checks the SDK against these vectors
// offline. Regenerate (needs a rise-backend checkout with its node_modules):
//
//   npm run build
//   cd <rise-backend> && SDK_DIR=<this repo> npx tsx <this repo>/tests/gen-transfer-fee-vectors.mts
//
// The backend's launch quotes take a ramp + curve instead of a market account;
// each vector carries both forms (the SDK side is built in the test from the
// USDC devnet fixture with the overridden fields listed in `market`).
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";
import type { TransferFeeConfig } from "@solana/spl-token";

const SDK_DIR = process.env.SDK_DIR;
if (!SDK_DIR) throw new Error("SDK_DIR=<rise-sdk checkout> required");
const BACKEND = process.cwd();
const req = createRequire(path.join(SDK_DIR, "package.json"));
const { v2 } = req(path.join(SDK_DIR, "dist/index.js"));

const tf = await import(path.join(BACKEND, "src/utils/transfer-fee.ts"));
const lc = await import(path.join(BACKEND, "src/utils/launch-curve.ts"));
const rs = await import(path.join(BACKEND, "src/services/raydium-swap.ts"));
const rd = await import(path.join(BACKEND, "src/utils/raydium.ts"));

const s = (v: unknown): unknown =>
  typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(s) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, s(x)])) : v;

const cfg = (older: [bigint, bigint, number], newer: [bigint, bigint, number]): TransferFeeConfig => ({
  transferFeeConfigAuthority: PublicKey.default,
  withdrawWithheldAuthority: PublicKey.default,
  withheldAmount: 0n,
  olderTransferFee: { epoch: older[0], maximumFee: older[1], transferFeeBasisPoints: older[2] },
  newerTransferFee: { epoch: newer[0], maximumFee: newer[1], transferFeeBasisPoints: newer[2] },
});
const U64_MAX = (1n << 64n) - 1n;
const CONFIGS: Record<string, TransferFeeConfig> = {
  bps100: cfg([0n, U64_MAX, 100], [0n, U64_MAX, 100]),
  bps2000: cfg([0n, U64_MAX, 2000], [0n, U64_MAX, 2000]),
  bps9500: cfg([0n, U64_MAX, 9500], [0n, U64_MAX, 9500]),
  bps10000: cfg([0n, 1_000n, 10000], [0n, 1_000n, 10000]),
  maxCap: cfg([0n, 50_000n, 100], [0n, 50_000n, 100]),
  zero: cfg([0n, U64_MAX, 0], [0n, U64_MAX, 0]),
  // 0.25% (max 1 token) until epoch 1300, then 1% (max 0.005 token).
  scheduled: cfg([0n, 1_000_000n, 25], [1300n, 5_000n, 100]),
};
const toJsonCfg = (c: TransferFeeConfig) => ({
  older: [c.olderTransferFee.epoch, c.olderTransferFee.maximumFee, c.olderTransferFee.transferFeeBasisPoints],
  newer: [c.newerTransferFee.epoch, c.newerTransferFee.maximumFee, c.newerTransferFee.transferFeeBasisPoints],
});

// --- fee / inverse ------------------------------------------------------------
const AMOUNTS = [0n, 1n, 99n, 100n, 101n, 9_999n, 10_000n, 10_001n, 1_000_000n, 4_999_999n, 5_000_000n,
  123_456_789n, 300_000_005n, 10n ** 15n, U64_MAX / 10_001n];
const fees: unknown[] = [];
for (const [name, c] of Object.entries(CONFIGS)) {
  for (const epoch of name === "scheduled" ? [1299n, 1300n, 1301n] : [1230n]) {
    for (const a of AMOUNTS) {
      const pre = tf.preFeeAmount(c.newerTransferFee.epoch <= epoch ? c.newerTransferFee : c.olderTransferFee, a);
      fees.push({ cfg: name, epoch, amount: a, fee: tf.transferFeeAt(c, epoch, a), inverse: tf.inverseTransferFeeAt(c, epoch, a), pre });
    }
  }
}

// --- launch quotes: a fresh tier-1 market on the fee collateral (R = 300) -----
const fx = JSON.parse(readFileSync(path.join(SDK_DIR, "tests/fixtures/devnet-launch-markets.json"), "utf8"));
const base = v2.decodeRiseProMarket(Buffer.from(fx.usdc.market, "base64"));
const R = 300_000_000n;
const p0 = v2.launchP0FromRaise(R);
const k = v2.LAUNCH_CURVE_K_Q96;
const cap = base.saleCap as bigint;
const ramp = { x1: 0n, x2: 0n, mX1: p0, s: lc.LAUNCH_RAMP_SCALAR, curve: new lc.LaunchExpCharacteristic(p0, 0n, p0, k, 0n) };
const ceilMulQ64 = (p: bigint, u: bigint) => (p * u + (1n << 64n) - 1n) >> 64n;
const launch: unknown[] = [];
const states = [0n, (cap * 30n) / 100n, (cap * 99n) / 100n, cap - 1_000_000_000n];
for (const [name, c] of Object.entries(CONFIGS)) {
  if (name === "bps10000") continue; // nothing reaches the vault: DustTrade both sides
  for (const epoch of name === "scheduled" ? [1299n, 1300n] : [1230n]) {
    const q = tf.transferFeeQuoter(c, epoch);
    for (const sold of states) {
      // Vault as a real market holds it: the curve's area to `sold`, which covers the floor.
      const vault = sold === 0n ? 0n : v2.ceilQ64(v2.LaunchCurve.of({ ...base, charParams: [p0, 0n, p0, k], hingeX: 0n }).c.area(sold));
      for (const cashIn of [10_000n, 1_000_000n, 25_000_000n, 2n * R, 100n * R]) {
        const market = { charParams: [p0, 0n, p0, k], floorPrice: p0, mX1Cached: p0, tokenSupply: sold, launchRaiseRaw: R };
        let backend: unknown;
        try {
          const b = lc.quoteLaunchBuy({ ramp, sold, floorQ64: p0, vaultBalance: vault, cashIn,
            buyFeeMbps: BigInt(base.buyFeeMbps), feesTeamBps: BigInt(base.feesTeam), feesCreatorBps: BigInt(base.feesCreator),
            saleCap: cap, transferFee: q });
          // The backend quote has no Law-1 check: record whether the program would accept it.
          const toVault = b.cashUsed - b.feeCreator - b.feeTeam - b.transferFee;
          const law1 = vault + toVault >= ceilMulQ64(p0, b.soldAfter);
          backend = { tokenOut: b.tokenOut, cashUsed: b.cashUsed, fee: b.fee, net: b.net, capHit: b.capHit, transferFee: b.transferFee, law1 };
        } catch (e) {
          backend = { error: (e as Error).message };
        }
        launch.push({ kind: "buy", cfg: name, epoch, market, vault, cashIn, backend });
      }
      if (sold > 0n) {
        for (const pct of [1n, 25n, 100n]) {
          const tokenIn = (sold * pct) / 100n;
          const market = { charParams: [p0, 0n, p0, k], floorPrice: p0, mX1Cached: p0, tokenSupply: sold, launchRaiseRaw: R };
          let backend: unknown;
          try {
            const b = lc.quoteLaunchSell({ ramp, saleCap: cap, sold, floorQ64: p0, vaultBalance: vault, tokenIn,
              sellFeeMbps: BigInt(base.sellFeeMbps), feesTeamBps: BigInt(base.feesTeam), feesCreatorBps: BigInt(base.feesCreator),
              withRefit: false, transferFee: q });
            backend = { gross: b.gross, fee: b.fee, payout: b.payout, transferFee: b.transferFee, received: b.received };
          } catch (e) {
            backend = { error: (e as Error).message };
          }
          launch.push({ kind: "sell", cfg: name, epoch, market, vault, tokenIn, backend });
        }
      }
    }
  }
}

// --- Raydium: the graduated pool on the devnet fee collateral -----------------
const pf = JSON.parse(readFileSync(path.join(SDK_DIR, "tests/fixtures/devnet-fee-pool.json"), "utf8"));
const st = rd.decodePoolState(Buffer.from(pf.poolData, "base64"));
const config = rd.decodeAmmConfig(Buffer.from(pf.config, "base64"));
const reserve0 = rd.tokenAccountAmount(Buffer.from(pf.vault0, "base64")) - st.protocolFeesToken0 - st.fundFeesToken0 - st.creatorFeesToken0;
const reserve1 = rd.tokenAccountAmount(Buffer.from(pf.vault1, "base64")) - st.protocolFeesToken1 - st.fundFeesToken1 - st.creatorFeesToken1;
const mintMain = new PublicKey(pf.mint.address);
const tokenIsZero = !st.token0Mint.equals(mintMain);
const pool = { ...st, address: new PublicKey(pf.pool), config, reserve0, reserve1, tokenIsZero,
  mintMain, mainProgram: tokenIsZero ? st.token1Program : st.token0Program };
const { getTransferFeeConfig, unpackMint, TOKEN_2022_PROGRAM_ID } = await import("@solana/spl-token");
const mintCfg = getTransferFeeConfig(unpackMint(mintMain, { data: Buffer.from(pf.mint.data, "base64"), owner: TOKEN_2022_PROGRAM_ID, lamports: 0, executable: false }, TOKEN_2022_PROGRAM_ID));
const raydium: unknown[] = [];
for (const withFee of [true, false]) {
  const q = withFee ? tf.transferFeeQuoter(mintCfg, BigInt(pf.epoch)) : tf.NO_TRANSFER_FEE;
  for (const direction of ["buy", "sell"] as const) {
    const amounts = direction === "buy" ? [1n, 100n, 1_000_000n, 5_000_000n, 250_000_000n] : [1_000_000n, 10n ** 12n, 10n ** 15n, 10n ** 17n];
    for (const amountIn of amounts) {
      let backend: unknown;
      try {
        const r = rs.quoteRaydiumSwap(pool, direction, amountIn, q);
        backend = { amountOut: r.amountOut, transferFee: r.transferFee, tradeFee: r.tradeFee, creatorFee: r.creatorFee, feeBps: r.feeBps };
      } catch (e) {
        backend = { error: (e as Error).message };
      }
      raydium.push({ withFee, direction, amountIn, backend });
    }
  }
}

const out = {
  generatedFrom: "rise-backend src/utils/transfer-fee.ts, src/utils/launch-curve.ts, src/services/raydium-swap.ts",
  configs: Object.fromEntries(Object.entries(CONFIGS).map(([n, c]) => [n, toJsonCfg(c)])),
  raise: R,
  fees,
  launch,
  raydium: { epoch: pf.epoch, cases: raydium },
};
writeFileSync(path.join(SDK_DIR, "tests/fixtures/transfer-fee-vectors.json"), JSON.stringify(s(out), null, 1) + "\n");
console.log(`fees ${fees.length}, launch ${launch.length}, raydium ${raydium.length}`);

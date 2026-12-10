// Token-2022 transfer-fee collateral on launch markets, offline: the fee /
// inverse mirror (spl-token-2022 calculate_fee / calculate_inverse_fee), epoch
// selection, launch buy / sell quotes on a fee collateral (capped fill included)
// and the post-graduation Raydium CP-Swap quote, all checked against vectors
// produced by the Rise backend's verified mirror (tests/fixtures/
// transfer-fee-vectors.json, regenerate with tests/gen-transfer-fee-vectors.mts)
// plus hand-derived values. The Raydium pool is a devnet snapshot of the
// graduated market on the fee collateral (tests/fixtures/devnet-fee-pool.json).
//
//   npm run build && node tests/launch-transfer-fee.js
const { readFileSync } = require('fs');
const path = require('path');
const { PublicKey, Keypair } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const { v2 } = require('../dist/index.js');

v2.setV2ProgramId(v2.DEVNET_V2_PROGRAM_ID);
const fixture = (f) => JSON.parse(readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const vec = fixture('transfer-fee-vectors.json');
const markets = fixture('devnet-launch-markets.json');
const poolFx = fixture('devnet-fee-pool.json');

let ok = 0;
let bad = 0;
const groups = {};
const check = (group, name, got, want) => {
  groups[group] = groups[group] || { ok: 0, bad: 0 };
  if (String(got) === String(want)) { ok++; groups[group].ok++; return; }
  bad++; groups[group].bad++;
  if (bad <= 15) console.log(`FAIL [${group}] ${name}\n  got  ${got}\n  want ${want}`);
};
const errOf = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

const cfgOf = (j) => ({
  transferFeeConfigAuthority: PublicKey.default,
  withdrawWithheldAuthority: PublicKey.default,
  withheldAmount: 0n,
  olderTransferFee: { epoch: BigInt(j.older[0]), maximumFee: BigInt(j.older[1]), transferFeeBasisPoints: Number(j.older[2]) },
  newerTransferFee: { epoch: BigInt(j.newer[0]), maximumFee: BigInt(j.newer[1]), transferFeeBasisPoints: Number(j.newer[2]) },
});
const CFG = Object.fromEntries(Object.entries(vec.configs).map(([n, j]) => [n, cfgOf(j)]));

// --- fee / inverse: hand-derived ---------------------------------------------
{
  const c = cfgOf({ older: [0, 1_000_000, 25], newer: [10, 5_000, 50] });
  check('fee', 'older fee before the newer epoch', v2.transferFeeAt(c, 9n, 1_000_000n), 2_500n);
  check('fee', 'newer fee from its epoch', v2.transferFeeAt(c, 10n, 1_000_000n), 5_000n);
  check('fee', 'maximum fee caps', v2.transferFeeAt(c, 11n, 10_000_000n), 5_000n);
  check('fee', 'rounds up', v2.transferFeeAt(c, 9n, 1n), 1n);
  check('fee', 'zero amount', v2.transferFeeAt(c, 9n, 0n), 0n);
  check('fee', 'no config', v2.transferFeeAt(null, 9n, 1_000_000n), 0n);
  check('fee', '0 bps', v2.transferFeeAt(CFG.zero, 1n, 10n ** 12n), 0n);
  check('fee', '1%: 300_000_005 -> 3_000_001 (graduation leg, devnet e2e)', v2.transferFeeAt(CFG.bps100, 1n, 300_000_005n), 3_000_001n);
  check('fee', 'epochTransferFee picks newer at its epoch', v2.epochTransferFee(c, 10n).transferFeeBasisPoints, 50);
  // inverse: the fee to add so that `received` arrives, i.e. fee(pre) with pre - fee(pre) = received.
  for (const [name, cfg] of Object.entries(CFG)) {
    for (const r of [1n, 99n, 10_000n, 123_456_789n]) {
      const inv = v2.inverseTransferFeeAt(cfg, 2000n, r);
      const pre = r + inv;
      const net = pre - v2.transferFeeAt(cfg, 2000n, pre);
      check('fee', `inverse ${name} ${r}: pre - fee(pre) = received`, net, r);
    }
  }
  check('fee', 'preFeeAmount 1%: 99 -> 100', v2.preFeeAmount(CFG.bps100.newerTransferFee, 99n), 100n);
  check('fee', 'preFeeAmount 100%: received + max', v2.preFeeAmount(CFG.bps10000.newerTransferFee, 7n), 1_007n);
  check('fee', 'preFeeAmount capped: received + max', v2.preFeeAmount(CFG.maxCap.newerTransferFee, 10n ** 12n), 10n ** 12n + 50_000n);
  check('fee', 'NO_TRANSFER_FEE', `${v2.NO_TRANSFER_FEE.fee(10n ** 9n)} ${v2.NO_TRANSFER_FEE.inverse(10n ** 9n)}`, '0 0');
  const q = v2.transferFeeQuoter(CFG.scheduled, 1299n);
  check('fee', 'quoter frozen at its epoch', `${q.fee(10n ** 6n)} ${q.active.transferFeeBasisPoints} ${q.epoch}`, '2500 25 1299');
  check('fee', 'quoter null cfg = NO_TRANSFER_FEE', v2.transferFeeQuoter(null, 1n), v2.NO_TRANSFER_FEE);
  check('fee', 'chargesTransferFee', `${v2.chargesTransferFee(q)} ${v2.chargesTransferFee(v2.NO_TRANSFER_FEE)} ${v2.chargesTransferFee(v2.transferFeeQuoter(CFG.zero, 1n))}`, 'true false false');
  check('fee', 'needs epoch while the newer fee is pending', v2.transferFeeNeedsEpoch(CFG.scheduled, 1230n), true);
  check('fee', 'no epoch once the newer fee is known in force', v2.transferFeeNeedsEpoch(CFG.scheduled, 1300n), false);
  check('fee', 'no epoch when older = newer', v2.transferFeeNeedsEpoch(cfgOf({ older: [0, 5, 100], newer: [9999, 5, 100] }), 0n), false);
}

// --- fee / inverse: backend vectors -------------------------------------------
for (const f of vec.fees) {
  const c = CFG[f.cfg];
  const e = BigInt(f.epoch);
  const a = BigInt(f.amount);
  const id = `${f.cfg}@${f.epoch} ${f.amount}`;
  check('fee vectors', `fee ${id}`, v2.transferFeeAt(c, e, a), f.fee);
  check('fee vectors', `inverse ${id}`, v2.inverseTransferFeeAt(c, e, a), f.inverse);
  check('fee vectors', `pre ${id}`, v2.preFeeAmount(v2.epochTransferFee(c, e), a), f.pre);
}

// --- parse the devnet fee collateral -------------------------------------------
const mintPk = new PublicKey(poolFx.mint.address);
const mintInfo = { data: Buffer.from(poolFx.mint.data, 'base64'), owner: new PublicKey(poolFx.mint.owner), lamports: 0, executable: false };
const mintCfg = v2.parseTransferFeeConfig(mintPk, mintInfo);
check('parse', 'devnet fee collateral: 100 bps', mintCfg && mintCfg.newerTransferFee.transferFeeBasisPoints, 100);
check('parse', 'SPL Token owner -> null', v2.parseTransferFeeConfig(mintPk, { ...mintInfo, owner: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }), null);
check('parse', 'missing account -> null', v2.parseTransferFeeConfig(mintPk, null), null);
check('parse', 'not paused', v2.mintPaused(mintInfo.data), false);

// --- launch quotes: backend vectors ------------------------------------------
const base = v2.decodeRiseProMarket(Buffer.from(markets.usdc.market, 'base64'));
const marketOf = (c) => ({
  ...base,
  charParams: c.market.charParams.map(BigInt),
  floorPrice: BigInt(c.market.floorPrice),
  mX1Cached: BigInt(c.market.mX1Cached),
  tokenSupply: BigInt(c.market.tokenSupply),
  launchRaiseRaw: BigInt(c.market.launchRaiseRaw),
  rampStartX: 0n, x2Cached: 0n, hingeX: 0n, yShift: 0n,
  vaultBalance: BigInt(c.vault),
  collateralDecimals: 6,
  transferFee: v2.transferFeeQuoter(CFG[c.cfg], BigInt(c.epoch)),
});
const capped = {};
for (const c of vec.launch) {
  const m = marketOf(c);
  const id = `${c.kind} ${c.cfg}@${c.epoch} sold ${c.market.tokenSupply} ${c.kind === 'buy' ? 'cash ' + c.cashIn : 'tokens ' + c.tokenIn}`;
  const b = c.backend;
  if (c.kind === 'buy') {
    let q;
    const err = errOf(() => { q = v2.quoteBuyMarket(m, BigInt(c.cashIn)); });
    if (b.error) { check('launch buy', `${id} refused`, err, b.error); continue; }
    if (!b.law1) { check('launch buy', `${id} Law 1`, err, 'LawOneViolated'); continue; }
    if (err) { check('launch buy', id, err, 'quote'); continue; }
    check('launch buy', id, `${q.tokenOut} ${q.cashUsed} ${q.fee.total} ${q.net} ${q.capHit} ${q.transferFee}`,
      `${b.tokenOut} ${b.cashUsed} ${b.fee} ${b.net} ${b.capHit} ${b.transferFee}`);
    if (q.capHit) {
      capped[c.cfg] = (capped[c.cfg] || 0) + 1;
      // The capped fill's cash covers the cap's cost after fees and the transfer fee.
      check('launch buy', `${id} capped net covers the cost`, q.net >= q.spent && q.cashUsed <= BigInt(c.cashIn), true);
    }
  } else {
    let q;
    const err = errOf(() => { q = v2.quoteSellMarket(m, BigInt(c.tokenIn)); });
    if (b.error) { check('launch sell', `${id} refused`, err, b.error); continue; }
    if (BigInt(b.gross) < m.minTradeAmount) { check('launch sell', `${id} below minimum`, err, 'TradeBelowMinimum'); continue; }
    if (err) { check('launch sell', id, err, 'quote'); continue; }
    check('launch sell', id, `${q.gross} ${q.fee.total} ${q.payout} ${q.transferFee} ${q.received}`,
      `${b.gross} ${b.fee} ${b.payout} ${b.transferFee} ${b.received}`);
    check('launch sell', `${id} received = payout - fee(payout)`, q.received, q.payout - m.transferFee.fee(q.payout));
  }
}
for (const name of ['bps100', 'bps2000', 'bps9500', 'maxCap']) {
  check('launch buy', `capped fills exercised at ${name}`, (capped[name] || 0) > 0, true);
}

// --- launch quotes: invariants -------------------------------------------------
{
  const c = vec.launch.find((x) => x.kind === 'buy' && x.cfg === 'zero');
  const m0 = marketOf(c);
  const { transferFee: _, ...noFee } = m0;
  const a = v2.quoteBuyMarket(m0, 1_000_000n);
  const n = v2.quoteBuyMarket(noFee, 1_000_000n);
  check('invariants', '0 bps = no fee (buy)', `${a.tokenOut} ${a.net} ${a.transferFee}`, `${n.tokenOut} ${n.net} 0`);
  // Without a fee the quote is unchanged from the pre-fee SDK: net = cashIn - fee legs.
  check('invariants', 'no fee: net = cashIn - legs', n.net, 1_000_000n - n.fee.total);
  const fee1 = { ...m0, transferFee: v2.transferFeeQuoter(CFG.bps100, 1n) };
  const f = v2.quoteBuyMarket(fee1, 1_000_000n);
  const vaultLeg = 1_000_000n - f.fee.creator - f.fee.team;
  check('invariants', '1%: net = cashIn - legs - fee(vault leg)', f.net, 1_000_000n - f.fee.total - v2.transferFeeAt(CFG.bps100, 1n, vaultLeg));
  check('invariants', '1%: fewer tokens than without the fee', f.tokenOut < n.tokenOut, true);
  // Law 1 is checked on what the vault receives: find a vault where only the fee breaks it.
  const sold = BigInt(c.market.tokenSupply) || 1n;
  const need = (m0.floorPrice * (sold + f.tokenOut) + (1n << 64n) - 1n) >> 64n;
  const exact = need - (vaultLeg - f.transferFee);
  check('invariants', 'Law 1 holds with the vault leg after its fee', errOf(() => v2.quoteBuyMarket({ ...fee1, tokenSupply: sold, vaultBalance: exact }, 1_000_000n)), null);
  const short = v2.quoteBuyMarket({ ...fee1, tokenSupply: sold, vaultBalance: exact }, 1_000_000n);
  if (short.tokenOut === f.tokenOut) {
    check('invariants', 'Law 1 fails one unit short (the fee counts)', errOf(() => v2.quoteBuyMarket({ ...fee1, tokenSupply: sold, vaultBalance: exact - 1n }, 1_000_000n)), 'LawOneViolated');
  }
  // 100% fee: nothing reaches the vault.
  check('invariants', '100% fee buy = DustTrade', errOf(() => v2.quoteBuyMarket({ ...m0, transferFee: v2.transferFeeQuoter(cfgOf({ older: [0, '18446744073709551615', 10000], newer: [0, '18446744073709551615', 10000] }), 1n) }, 1_000_000n)), 'DustTrade');
  // Classic markets: received = payout.
  const classic = v2.quoteSellMarket({ ...m0, marketKind: 0, curveKind: 0, charParams: [m0.floorPrice, 0n, 0n, 0n], floorReserve: 10n ** 12n, priceReserve: 10n ** 12n, totalDebt: 0n, tokenSupply: 10n ** 15n }, 10n ** 12n);
  check('invariants', 'classic sell: received = payout, no transfer fee', `${classic.received === classic.payout} ${classic.transferFee}`, 'true 0');
}

// --- slippage helper ---------------------------------------------------------
check('slippage', '1% of 1_000_000', v2.minOutWithSlippage(1_000_000n, 100), 990_000n);
check('slippage', 'floors', v2.minOutWithSlippage(999n, 100n), 989n);
check('slippage', 'rejects > 100%', errOf(() => v2.minOutWithSlippage(1n, 10_001)), 'slippageBps must be within [0, 10000]');

// --- Raydium: the graduated pool on the fee collateral -------------------------
const b64 = (s) => Buffer.from(s, 'base64');
const poolState = v2.decodeRaydiumPoolState(b64(poolFx.poolData));
const launchMint = poolState.token0Mint.equals(mintPk) ? poolState.token1Mint : poolState.token0Mint;
const poolArgs = [new PublicKey(poolFx.pool), b64(poolFx.poolData), b64(poolFx.config), b64(poolFx.vault0), b64(poolFx.vault1), mintInfo];
const pool = v2.raydiumPoolFromAccounts(...poolArgs, launchMint);
check('raydium', 'no wSOL side: the launch token is required',
  errOf(() => v2.raydiumPoolFromAccounts(...poolArgs)), `Raydium pool ${poolFx.pool}: neither side is wSOL, pass the launch token mint`);
check('raydium', 'pool collateral side = the fee mint', pool.mintMain.toBase58(), mintPk.toBase58());
check('raydium', 'pool collateral program = Token-2022', pool.mainProgram.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58());
check('raydium', 'pool reads the mint fee config', pool.mainTransferFeeConfig.newerTransferFee.transferFeeBasisPoints, 100);
const poolFee = v2.transferFeeQuoter(pool.mainTransferFeeConfig, BigInt(vec.raydium.epoch));
for (const c of vec.raydium.cases) {
  const id = `${c.direction} ${c.amountIn} ${c.withFee ? 'fee' : 'no fee'}`;
  let q;
  const err = errOf(() => { q = v2.quoteRaydiumSwap(pool, c.direction, BigInt(c.amountIn), c.withFee ? poolFee : undefined); });
  if (c.backend.error) { check('raydium', `${id} refused`, err, c.backend.error); continue; }
  if (err) { check('raydium', id, err, 'quote'); continue; }
  const b = c.backend;
  check('raydium', id, `${q.amountOut} ${q.transferFee} ${q.tradeFee} ${q.creatorFee} ${q.feeBps}`, `${b.amountOut} ${b.transferFee} ${b.tradeFee} ${b.creatorFee} ${b.feeBps}`);
}
{
  // Buy: the fee comes off the input; sell: off the output.
  const nf = v2.quoteRaydiumSwap(pool, 'buy', 999_999n);
  const wf = v2.quoteRaydiumSwap(pool, 'buy', 1_010_101n, poolFee); // fee(1_010_101) = 10_102 -> 999_999 in
  check('raydium', 'buy: the curve runs on amountIn - fee(amountIn)', `${wf.amountOut} ${wf.transferFee}`, `${nf.amountOut} 10102`);
  const sNo = v2.quoteRaydiumSwap(pool, 'sell', 10n ** 15n);
  const sF = v2.quoteRaydiumSwap(pool, 'sell', 10n ** 15n, poolFee);
  check('raydium', 'sell: received = out - fee(out)', sF.amountOut, sNo.amountOut - poolFee.fee(sNo.amountOut));
}

// --- Raydium swap builder ------------------------------------------------------
{
  const user = Keypair.generate().publicKey;
  const mintToken = pool.tokenIsZero ? pool.token0Mint : pool.token1Mint;
  const ids = v2.raydiumIds(v2.DEVNET_V2_PROGRAM_ID);
  const { ix, ixs } = v2.buildRaydiumSwapIxs({ user, pool, mintToken, direction: 'sell', amountIn: 5n, minimumAmountOut: 7n, ids });
  const userCash = getAssociatedTokenAddressSync(pool.mintMain, user, true, TOKEN_2022_PROGRAM_ID);
  const userToken = getAssociatedTokenAddressSync(mintToken, user, true, TOKEN_2022_PROGRAM_ID);
  const cashVault = pool.tokenIsZero ? pool.token1Vault : pool.token0Vault;
  const tokenVault = pool.tokenIsZero ? pool.token0Vault : pool.token1Vault;
  check('builder', 'program', ix.programId.toBase58(), ids.cpmmProgram.toBase58());
  check('builder', 'sell accounts', ix.keys.map((k) => k.pubkey.toBase58()).join(','), [
    user, v2.raydiumAuthorityPda(ids), pool.ammConfig, pool.address, userToken, userCash, tokenVault, cashVault,
    TOKEN_2022_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, mintToken, pool.mintMain, pool.observationKey,
  ].map((k) => k.toBase58()).join(','));
  check('builder', 'data = disc | amountIn | minOut', ix.data.toString('hex'), Buffer.concat([v2.RAYDIUM_SWAP_BASE_INPUT_DISC, Buffer.from('0500000000000000', 'hex'), Buffer.from('0700000000000000', 'hex')]).toString('hex'));
  check('builder', 'non-wSOL sell: output ATA + swap only', ixs.length, 2);
  const buy = v2.buildRaydiumSwapIxs({ user, pool, mintToken, direction: 'buy', amountIn: 5n, minimumAmountOut: 7n, ids });
  check('builder', 'non-wSOL buy: no wrap', buy.ixs.length, 2);
  check('builder', 'buy input = user collateral ATA', buy.ix.keys[4].pubkey.toBase58(), userCash.toBase58());
  check('builder', 'wSOL default not assumed', pool.mintMain.equals(NATIVE_MINT), false);
}

for (const [g, c] of Object.entries(groups)) console.log(`${g.padEnd(12)} ${c.ok} pass, ${c.bad} fail`);
console.log(`launch transfer fee: ${ok} pass, ${bad} fail`);
process.exit(bad ? 1 : 0);

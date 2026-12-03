// Launch markets on any listed collateral (risepro-program #43), offline:
// decoders, the raise / P0 relation, Law 1 on buys, the sale-cap edge, prices in
// collateral units, paused Token-2022 collateral and the builders' accounts.
// Uses a snapshot of two devnet launch markets (tests/fixtures/
// devnet-launch-markets.json): the USDC one (3yNmf…, tier 1, R = 6851 USDC) and
// the wSOL one whose vault cannot back its floor (7M1aS…).
//
//   npm run build && node tests/launch-any-collateral.js
const { readFileSync } = require('fs');
const path = require('path');
const { PublicKey, Keypair, SystemProgram } = require('@solana/web3.js');
const { NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const { v2 } = require('../dist/index.js');

v2.setV2ProgramId(v2.DEVNET_V2_PROGRAM_ID);
const fx = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'devnet-launch-markets.json'), 'utf8'));
const USDC_DEV = new PublicKey('Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr');

let ok = 0;
let bad = 0;
const check = (name, got, want) => {
  if (String(got) === String(want)) { ok++; return; }
  bad++;
  console.log(`FAIL ${name}\n  got  ${got}\n  want ${want}`);
};
const throws = (name, fn, msg) => {
  try { fn(); } catch (e) { check(name, e.message, msg); return; }
  check(name, 'no throw', msg);
};
const load = (tag) => {
  const f = fx[tag];
  const m = v2.decodeRiseProMarket(Buffer.from(f.market, 'base64'));
  return { ...m, address: new PublicKey(f.address), vaultBalance: BigInt(f.vaultBalance), collateralDecimals: f.collateralDecimals };
};
const usdc = load('usdc');
const sol = load('sol');

// --- decoders ---------------------------------------------------------------
check('usdc market kind / phase', `${usdc.marketKind} ${usdc.launchPhase}`, '1 0');
check('usdc graduationTier', usdc.graduationTier, v2.LAUNCH_TIER.T25K);
check('usdc launchRaiseRaw', usdc.launchRaiseRaw, 6_851_000_000n);
check('usdc mintMain', usdc.mintMain, USDC_DEV.toBase58());
check('usdc token decimals', usdc.tokenDecimals, v2.LAUNCH_DECIMALS);
check('wSOL market predates the fields', `${sol.graduationTier} ${sol.launchRaiseRaw}`, '0 0');
const cc = v2.decodeRiseProCollateralConfig(Buffer.from(fx.usdc.collateralConfig, 'base64'));
check('CollateralConfig', `${cc.mintMain} ${cc.decimals} ${cc.minTradeAmount}`, `${USDC_DEV.toBase58()} 6 10000`);
check('CollateralConfig tier 1 raise = market raise', cc.launchRaiseRaw[0], usdc.launchRaiseRaw);
check('CollateralConfig rejects a Market', v2.decodeRiseProCollateralConfig(Buffer.from(fx.usdc.market, 'base64')), null);
check('Market decoder rejects a CollateralConfig', v2.decodeRiseProMarket(Buffer.from(fx.usdc.collateralConfig, 'base64')), null);
check('collateralConfigPda', v2.collateralConfigPda(USDC_DEV).toBase58(),
  PublicKey.findProgramAddressSync([Buffer.from('collateral'), USDC_DEV.toBuffer()], v2.DEVNET_V2_PROGRAM_ID)[0].toBase58());

// --- curve from the raise ----------------------------------------------------
const p0 = v2.launchP0FromRaise(usdc.launchRaiseRaw);
check('live USDC market stores the pure form of p0_from_raise(R)', String(usdc.charParams), String(v2.launchPureParams(p0)));
check('launchRaise = recorded raise', v2.launchRaise(usdc), 6_851_000_000n);
const curve = v2.LaunchCurve.of(usdc);
const raised = v2.ceilQ64(curve.c.area(usdc.saleCap));
check('pure curve raises R to the cap, within R/1e9', raised <= 6_851_000_000n && raised >= 6_851_000_000n - 6n, true);
check('launchRaise falls back to the curve area', v2.launchRaise({ ...usdc, launchRaiseRaw: 0n }), raised);
check('launchRaise on a classic market', v2.launchRaise({ ...usdc, marketKind: 0 }), null);

// --- prices in collateral units -----------------------------------------------
const spotQ64 = v2.spotPrice(usdc);
check('spotPriceNumber: USDC per whole token (x1000 the raw ratio)',
  v2.spotPriceNumber(usdc).toPrecision(12), ((Number(spotQ64) / 2 ** 64) * 1000).toPrecision(12));
check('spotPriceNumber explicit decimals', v2.spotPriceNumber(usdc, 6), v2.spotPriceNumber(usdc));
const { collateralDecimals: _, ...usdcNoDec } = usdc;
throws('spotPriceNumber refuses to guess a non-wSOL launch collateral', () => v2.spotPriceNumber(usdcNoDec),
  'launch market on a non-wSOL collateral: pass `collateralDecimals` (use RiseProSDK.getMarket)');
check('wSOL launch market defaults to 9', v2.collateralDecimalsOf({ ...sol, collateralDecimals: undefined }), 9);
check('classic market defaults to tokenDecimals', v2.collateralDecimalsOf({ ...usdcNoDec, marketKind: 0, tokenDecimals: 6 }), 6);

// --- launch buy on USDC: a quote, Law 1, the sale cap --------------------------
const q = v2.quoteBuyMarket(usdc, 1_000_000n); // 1 USDC
check('1 USDC buy fills tokens, no cap', q.tokenOut > 0n && !q.capHit && q.cashUsed === 1_000_000n, true);
// The vault after the buy must cover ceil(F · supply_after): find the boundary.
const ceilMulQ64 = (p, u) => (p * u + (1n << 64n) - 1n) >> 64n;
const toVault = q.cashUsed - q.fee.creator - q.fee.team;
const need = ceilMulQ64(usdc.floorPrice, usdc.tokenSupply + q.tokenOut);
check('fixture vault backs the 1 USDC buy', usdc.vaultBalance + toVault >= need, true);
const edge = need - toVault;
check('Law 1 holds at the exact boundary', v2.quoteLaunchBuy(usdc, 1_000_000n, edge).tokenOut, q.tokenOut);
throws('Law 1: one raw unit short is refused', () => v2.quoteLaunchBuy(usdc, 1_000_000n, edge - 1n), 'LawOneViolated');
throws('wSOL market with an unbacked vault: buy refused', () => v2.quoteBuyMarket(sol, 100_000_000n), 'LawOneViolated');
throws('launch quote needs the vault balance', () => v2.quoteBuyMarket({ ...usdc, vaultBalance: undefined }, 1_000_000n),
  'launch market quote needs `vaultBalance` (use RiseProSDK.getMarket)');
// Sale cap: a buy far above the rest of the sale fills exactly the cap and
// takes only the grossed-up cost.
const big = v2.quoteBuyMarket(usdc, 1_000_000_000_000n);
check('cap buy: capHit, fills the remaining cap', `${big.capHit} ${big.tokenOut}`, `true ${usdc.saleCap - usdc.tokenSupply}`);
check('cap buy: cashUsed below cashIn, net covers the cost', big.cashUsed < 1_000_000_000_000n && big.net >= big.spent, true);
check('cap buy: rest of the sale costs about R minus what was sold',
  big.spent <= raised - (curve.c.area(usdc.tokenSupply) >> 64n) + 1n && big.spent >= raised - ((curve.c.area(usdc.tokenSupply) + (1n << 64n) - 1n) >> 64n) - 1n, true);
throws('cap filled: refused', () => v2.quoteBuyMarket({ ...usdc, tokenSupply: usdc.saleCap }, 1_000_000n), 'LaunchCapReached');
throws('below the collateral minimum', () => v2.quoteBuyMarket(usdc, 9_999n), 'TradeBelowMinimum');
// Sell back what the 1 USDC buy got, on the state after it.
const after = { ...usdc, tokenSupply: usdc.tokenSupply + q.tokenOut, vaultBalance: usdc.vaultBalance + toVault };
const s = v2.quoteSellMarket(after, q.tokenOut);
check('sell back: payout below the buy (two fees)', s.payout > 0n && s.payout < 1_000_000n, true);

// --- paused Token-2022 collateral ---------------------------------------------
throws('paused collateral: buy refused', () => v2.quoteBuyMarket({ ...usdc, collateralPaused: true }, 1_000_000n), 'CollateralPaused');
throws('paused collateral: sell refused', () => v2.quoteSellMarket({ ...after, collateralPaused: true }, q.tokenOut), 'CollateralPaused');
const mint2022 = (ext) => {
  const b = Buffer.alloc(166 + ext.length);
  b[165] = 1; // AccountType::Mint
  ext.copy(b, 166);
  return b;
};
const tlv = (ty, val) => { const h = Buffer.alloc(4); h.writeUInt16LE(ty); h.writeUInt16LE(val.length, 2); return Buffer.concat([h, val]); };
const pausable = (on) => tlv(26, Buffer.concat([Buffer.alloc(32, 7), Buffer.from([on ? 1 : 0])]));
check('mintPaused: Pausable on', v2.mintPaused(mint2022(Buffer.concat([tlv(1, Buffer.alloc(8)), pausable(true)]))), true);
check('mintPaused: Pausable off', v2.mintPaused(mint2022(pausable(false))), false);
check('mintPaused: no extension', v2.mintPaused(mint2022(tlv(1, Buffer.alloc(8)))), false);
check('mintPaused: SPL mint', v2.mintPaused(Buffer.alloc(82)), false);

// --- builders -----------------------------------------------------------------
const user = Keypair.generate().publicKey;
const mintToken = new PublicKey(usdc.mintToken);
const keys = (ix) => ix.keys.map((k) => k.pubkey.toBase58());
const ata = (mint, prog) => getAssociatedTokenAddressSync(mint, user, true, prog).toBase58();
{
  const b = v2.buildLaunchBuy(user, usdc.address, mintToken, 1_000_000n, 1n, USDC_DEV, TOKEN_PROGRAM_ID);
  const k = keys(b.ix);
  check('launch_buy USDC: 16 accounts', k.length, 16);
  check('launch_buy USDC: team vault of USDC', k[5], v2.teamVaultPda(USDC_DEV).toBase58());
  check('launch_buy USDC: mint_main', k[6], USDC_DEV.toBase58());
  check('launch_buy USDC: buyer cash ATA', k[8], ata(USDC_DEV, TOKEN_PROGRAM_ID));
  check('launch_buy USDC: token_program_main', k[10], TOKEN_PROGRAM_ID.toBase58());
  check('launch_buy USDC: no wrap, no unwrap (ATA, ATA, buy)', b.ixs.length, 3);
  check('launch_buy USDC: no SOL transfer', b.ixs.some((i) => i.programId.equals(SystemProgram.programId)), false);
  const b22 = v2.buildLaunchBuy(user, usdc.address, mintToken, 1n, 1n, USDC_DEV, TOKEN_2022_PROGRAM_ID);
  check('launch_buy Token-2022 collateral: cash ATA under Token-2022', keys(b22.ix)[8], ata(USDC_DEV, TOKEN_2022_PROGRAM_ID));
  check('launch_buy Token-2022 collateral: token_program_main', keys(b22.ix)[10], TOKEN_2022_PROGRAM_ID.toBase58());
  const w = v2.buildLaunchBuy(user, sol.address, new PublicKey(sol.mintToken), 1_000_000n, 1n);
  check('launch_buy default stays wSOL', keys(w.ix)[6], NATIVE_MINT.toBase58());
  check('launch_buy wSOL: ATA, wrap x3, buy, unwrap', w.ixs.length, 6);
  const sl = v2.buildLaunchSell(user, usdc.address, mintToken, 5n, 1n, USDC_DEV, TOKEN_PROGRAM_ID);
  check('launch_sell USDC: seller cash ATA', keys(sl.ix)[8], ata(USDC_DEV, TOKEN_PROGRAM_ID));
  check('launch_sell USDC: create cash ATA, sell', sl.ixs.length, 2);
  check('launch_sell data: k_hint None', sl.ix.data.length, 8 + 8 + 8 + 1);
}
{
  const admin = Keypair.generate().publicKey;
  const b = v2.buildSetCollateralLaunchParams(admin, USDC_DEV, 7_025_800_000n, 0n);
  check('set_collateral_launch_params: 6 accounts', b.ix.keys.length, 6);
  check('set_collateral_launch_params: collateral_config writable', `${keys(b.ix)[3]} ${b.ix.keys[3].isWritable}`, `${v2.collateralConfigPda(USDC_DEV).toBase58()} true`);
  check('set_collateral_launch_params: data', b.ix.data.toString('hex'),
    Buffer.concat([v2.DISC.set_collateral_launch_params, Buffer.from('4033c5a201000000', 'hex') /* 7_025_800_000 LE */, Buffer.alloc(8)]).toString('hex'));
  const sm = v2.raydiumSupportMintPda(USDC_DEV);
  check('support_mint under devnet CP-Swap', sm.toBase58(),
    PublicKey.findProgramAddressSync([Buffer.from('support_mint'), USDC_DEV.toBuffer()], new PublicKey('DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb'))[0].toBase58());
  check('set_collateral_launch_params: support_mint trails', keys(v2.buildSetCollateralLaunchParams(admin, USDC_DEV, 1n, 0n, sm).ix)[6], sm.toBase58());

  const init = v2.buildInitLaunchMarket(user, 42n, { name: 'A', symbol: 'B', uri: 'u' }, 1, v2.LAUNCH_TIER.T25K, USDC_DEV, TOKEN_PROGRAM_ID);
  check('init_launch_market: 15 accounts', init.ix.keys.length, 15);
  check('init_launch_market: collateral config + mint', `${keys(init.ix)[3]} ${keys(init.ix)[4]}`, `${v2.collateralConfigPda(USDC_DEV).toBase58()} ${USDC_DEV.toBase58()}`);
  check('init_launch_market: market of the vanity mint', init.pdas.market, v2.marketPda(v2.mintTokenPda(42n)).toBase58());
  check('init_launch_market: tier byte sent on USDC', init.ix.data[init.ix.data.length - 1], 1);
  const initSol = v2.buildInitLaunchMarket(user, 42n, { name: 'A', symbol: 'B', uri: 'u' }, 1);
  check('init_launch_market: wSOL tier 0 sends no byte', initSol.ix.data.length, init.ix.data.length - 1);
  check('init_launch_market: support_mint trails', v2.buildInitLaunchMarket(user, 42n, { name: 'A', symbol: 'B', uri: 'u' }, 1, 1, USDC_DEV, TOKEN_PROGRAM_ID, sm).ix.keys.length, 16);

  const g = v2.buildGraduate(user, usdc.address, mintToken, USDC_DEV, TOKEN_PROGRAM_ID);
  check('graduate: 31 accounts', g.ix.keys.length, 31);
  check('graduate: token programs (main, token, spl)', keys(g.ix).slice(25, 28).join(' '),
    [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID].map(String).join(' '));
  check('graduate: support_mint trails', keys(v2.buildGraduate(user, usdc.address, mintToken, USDC_DEV, TOKEN_PROGRAM_ID, sm).ix)[31], sm.toBase58());
  const c = v2.buildClaimLpFees(user, usdc.address, mintToken, USDC_DEV, TOKEN_PROGRAM_ID);
  check('claim_lp_fees: 31 accounts', c.ix.keys.length, 31);
  check('claim_lp_fees: team vault of the collateral', keys(c.ix)[22], v2.teamVaultPda(USDC_DEV).toBase58());
  check('claim_lp_fees: spl_token_program after token_program', keys(c.ix).slice(24, 27).join(' '),
    [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID].map(String).join(' '));
  check('claim_lp_fees: cash landing under the collateral program', c.pdas.cashLanding,
    getAssociatedTokenAddressSync(USDC_DEV, v2.poolAuthorityPda(usdc.address), true, TOKEN_PROGRAM_ID).toBase58());
}

console.log(`launch any collateral: ${ok} pass, ${bad} fail`);
process.exit(bad === 0 ? 0 : 1);

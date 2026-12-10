// Devnet parity on a Token-2022 collateral with a transfer fee (1%): SENDS
// transactions (devnet only). Creates a fresh tier-1 launch market on the fee
// collateral (or reuses MARKET), then two small buys and one sell through the
// SDK builders, each with the exact quote as its slippage minimum, and compares
// the quote to the realized deltas to the raw unit: tokens received, cash
// spent (cashUsed), vault credit (vault leg less its transfer fee), seller's
// cash (received = payout - fee) and vault debit (payout plus the creator and
// team legs, which also leave the vault). Slippage one unit
// above the quote must revert (simulated). Then the graduated market's Raydium
// pool: one small buy swap sent, and a sell swap simulated, against the SDK's
// Raydium quote (transfer fee on the input / the output). Never fills the cap.
//
//   npm run build
//   ENV_FILE=<backend .env with INDEXER_RPC_URL and TEST_WALLET_KEYPAIR> \
//     VANITY_SEED=<seed whose mint ends in "rise"> node tests/devnet-transfer-fee.js
//   (or MARKET=<existing bonding launch market on the fee collateral>)
//
// Values read from ENV_FILE are kept in-process and never printed. RPC= and
// KEYPAIR_JSON= may be given directly instead.
const { readFileSync } = require('fs');
const { Connection, Keypair, PublicKey, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const { RiseProSDK, v2 } = require('../dist/index.js');

const FEE_MINT = new PublicKey(process.env.FEE_MINT || '48poprmpQj7ncUrdmFKWuHbXNLFQTePCh2eJR3PJUsoH');
const GRADUATED = new PublicKey(process.env.GRADUATED_MARKET || 'EDjcQR3u7HzfcipH9vBaGcS2b6WfXdn1JdyCZD9QiyFh');

function loadEnv() {
  const out = { RPC: process.env.RPC, KEY: process.env.KEYPAIR_JSON };
  if (process.env.ENV_FILE) {
    for (const line of readFileSync(process.env.ENV_FILE, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (m[1] === 'INDEXER_RPC_URL' && !out.RPC) out.RPC = v;
      if (m[1] === 'TEST_WALLET_KEYPAIR' && !out.KEY) out.KEY = v;
    }
  }
  if (!out.RPC || !out.KEY) throw new Error('RPC / keypair missing (ENV_FILE, or RPC + KEYPAIR_JSON)');
  return out;
}

let ok = 0;
let bad = 0;
const check = (name, got, want) => {
  const pass = String(got) === String(want);
  pass ? ok++ : bad++;
  console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}: ${got}${pass ? '' : ` (want ${want})`}`);
};

async function main() {
  const env = loadEnv();
  const connection = new Connection(env.RPC, 'confirmed');
  const sdk = new RiseProSDK({ connection, programId: v2.DEVNET_V2_PROGRAM_ID });
  const trader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(env.KEY)));
  const sigs = [];
  const genesis = await connection.getGenesisHash();
  if (genesis !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') throw new Error('not devnet: refusing to send');

  const send = async (tx, label) => {
    tx.sign([trader]);
    const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    const bh = await connection.getLatestBlockhash('confirmed');
    const r = await connection.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    if (r.value.err) throw new Error(`${label} failed: ${JSON.stringify(r.value.err)} ${sig}`);
    sigs.push([label, sig]);
    console.log(`  sent ${label}: ${sig}`);
    return sig;
  };
  const simErr = async (tx) => {
    const s = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    if (!s.value.err) return null;
    const line = (s.value.logs || []).find((l) => /Error Code|exceeds desired slippage|custom program error/.test(l));
    return line || JSON.stringify(s.value.err);
  };
  const bal = async (ata) => {
    const i = await connection.getAccountInfo(ata, 'confirmed');
    return i ? i.data.readBigUInt64LE(64) : 0n;
  };
  const compile = async (ixs) => {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    return new VersionedTransaction(new TransactionMessage({ payerKey: trader.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  };

  // --- the market ------------------------------------------------------------
  let marketPk;
  if (process.env.MARKET) {
    marketPk = new PublicKey(process.env.MARKET);
  } else {
    const seed = process.env.VANITY_SEED;
    if (!seed) throw new Error('VANITY_SEED (or MARKET) required');
    const cfgInfo = await connection.getAccountInfo(v2.configPda());
    const feeVer = cfgInfo.data.readUInt32LE(8 + 1 + 32 + 32 + 32);
    const { ix, pdas } = v2.buildInitLaunchMarket(
      trader.publicKey, seed, { name: 'SDK Fee Parity', symbol: 'SDKFEE', uri: 'https://example.invalid/sdkfee.json' },
      feeVer, v2.LAUNCH_TIER.T25K, FEE_MINT, TOKEN_2022_PROGRAM_ID, null,
    );
    console.log(`init_launch_market tier 1 on ${FEE_MINT.toBase58()} -> market ${pdas.market}, mint ${pdas.mintToken}`);
    await send(await compile([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ix]), 'init_launch_market');
    marketPk = new PublicKey(pdas.market);
  }

  let m = await sdk.getMarket(marketPk);
  console.log(`\nmarket ${marketPk.toBase58()}: kind ${m.marketKind}, phase ${m.launchPhase}, tier ${m.graduationTier}, raise ${m.launchRaiseRaw}, sold ${m.tokenSupply}`);
  check('collateral is the fee mint', m.mintMain, FEE_MINT.toBase58());
  check('transfer fee read by getMarket (bps)', m.transferFee.active && m.transferFee.active.transferFeeBasisPoints, 100);
  if (m.launchPhase !== v2.LAUNCH_PHASE.BONDING) throw new Error('market not bonding');

  const cashAta = getAssociatedTokenAddressSync(FEE_MINT, trader.publicKey, true, TOKEN_2022_PROGRAM_ID);
  const tokenAta = getAssociatedTokenAddressSync(m.mintTokenPk, trader.publicKey, true, TOKEN_2022_PROGRAM_ID);
  const vault = v2.vaultPda(marketPk);
  const held = await bal(cashAta);
  console.log(`trader holds ${held} raw of the fee collateral`);
  const buys = [1_000_000n, 2_500_000n].filter((x) => x * 2n <= held);
  if (buys.length < 2) throw new Error('trader holds too little fee collateral for the buys');

  // --- buys ------------------------------------------------------------------
  for (const cash of buys) {
    m = await sdk.getMarket(marketPk);
    const q = sdk.quoteBuy(m, cash);
    console.log(`\nbuy ${cash}: quote tokenOut ${q.tokenOut}, cashUsed ${q.cashUsed}, net ${q.net}, transferFee ${q.transferFee}, capHit ${q.capHit}`);
    if (q.capHit) throw new Error('would fill the cap: refusing');
    const tight = await sdk.buildBuyTransaction(m, trader.publicKey, cash, q.tokenOut + 1n);
    const e = await simErr(tight);
    check('minTokenOut = quote + 1 reverts', !!e && /Slippage|0x1771|6001|slippage/i.test(e) ? 'reverts (slippage)' : e, 'reverts (slippage)');
    const [c0, t0, v0] = await Promise.all([bal(cashAta), bal(tokenAta), bal(vault)]);
    await send(await sdk.buildBuyTransaction(m, trader.publicKey, cash, q.tokenOut), `launch_buy ${cash}`);
    const [c1, t1, v1] = await Promise.all([bal(cashAta), bal(tokenAta), bal(vault)]);
    check('tokens received = quote.tokenOut', t1 - t0, q.tokenOut);
    check('cash spent = quote.cashUsed', c0 - c1, q.cashUsed);
    check('vault credit = vault leg - transferFee', v1 - v0, q.cashUsed - q.fee.creator - q.fee.team - q.transferFee);
  }

  // --- sell ------------------------------------------------------------------
  m = await sdk.getMarket(marketPk);
  const tokens = await bal(tokenAta);
  const tin = tokens / 2n;
  const s = sdk.quoteSell(m, tin);
  console.log(`\nsell ${tin}: quote gross ${s.gross}, payout ${s.payout}, creator+team ${s.fee.creator + s.fee.team}, transferFee ${s.transferFee}, received ${s.received}`);
  const tight = await sdk.buildSellTransaction(m, trader.publicKey, tin, s.received + 1n);
  const e = await simErr(tight);
  check('minCashOut = received + 1 reverts', !!e && /Slippage|0x1771|6001|slippage/i.test(e) ? 'reverts (slippage)' : e, 'reverts (slippage)');
  {
    const [c0, t0, v0] = await Promise.all([bal(cashAta), bal(tokenAta), bal(vault)]);
    await send(await sdk.buildSellTransaction(m, trader.publicKey, tin, s.received), `launch_sell ${tin}`);
    const [c1, t1, v1] = await Promise.all([bal(cashAta), bal(tokenAta), bal(vault)]);
    check('tokens sold', t0 - t1, tin);
    check('cash received = quote.received', c1 - c0, s.received);
    check('vault debit = payout + creator + team legs', v0 - v1, s.payout + s.fee.creator + s.fee.team);
  }

  // --- Raydium pool of the graduated market ---------------------------------
  const g = await sdk.getMarket(GRADUATED);
  const pool = await sdk.getRaydiumPool(g);
  console.log(`\nRaydium pool ${pool.address.toBase58()} (market ${GRADUATED.toBase58().slice(0, 6)}…, phase ${g.launchPhase}): reserves cash ${v2.raydiumReserves(pool).sol}, token ${v2.raydiumReserves(pool).token}`);
  check('pool transfer fee (bps)', pool.mainTransferFee.active && pool.mainTransferFee.active.transferFeeBasisPoints, 100);
  const pTokenAta = getAssociatedTokenAddressSync(pool.mintToken, trader.publicKey, true, TOKEN_2022_PROGRAM_ID);
  {
    const amountIn = 1_000_000n;
    const q = sdk.quoteRaydiumSwap(pool, 'buy', amountIn);
    console.log(`swap buy ${amountIn}: quote amountOut ${q.amountOut}, transferFee ${q.transferFee}`);
    const e1 = await simErr(await sdk.buildRaydiumSwapTransaction(pool, trader.publicKey, 'buy', amountIn, q.amountOut + 1n));
    check('swap buy minOut = quote + 1 reverts', e1 ? 'reverts' : 'lands', 'reverts');
    const [c0, t0] = await Promise.all([bal(cashAta), bal(pTokenAta)]);
    await send(await sdk.buildRaydiumSwapTransaction(pool, trader.publicKey, 'buy', amountIn, q.amountOut), `raydium swap buy ${amountIn}`);
    const [c1, t1] = await Promise.all([bal(cashAta), bal(pTokenAta)]);
    check('swap buy: tokens received = quote.amountOut', t1 - t0, q.amountOut);
    check('swap buy: cash spent = amountIn', c0 - c1, amountIn);
  }
  {
    const pool2 = await sdk.getRaydiumPool(g);
    const held2 = await bal(pTokenAta);
    const tokensIn = held2 / 2n;
    const q = sdk.quoteRaydiumSwap(pool2, 'sell', tokensIn);
    console.log(`swap sell ${tokensIn} (simulated): quote amountOut ${q.amountOut}, transferFee ${q.transferFee}`);
    const tx = await sdk.buildRaydiumSwapTransaction(pool2, trader.publicKey, 'sell', tokensIn, q.amountOut);
    const sim = await connection.simulateTransaction(tx, {
      sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [cashAta.toBase58()] },
    });
    const c0 = await bal(cashAta);
    const after = sim.value.accounts && sim.value.accounts[0] ? Buffer.from(sim.value.accounts[0].data[0], 'base64').readBigUInt64LE(64) : null;
    check('swap sell (sim) lands with minOut = quote.amountOut', sim.value.err ? JSON.stringify(sim.value.err) : 'lands', 'lands');
    check('swap sell (sim): cash received = quote.amountOut (after the fee)', after === null ? 'n/a' : after - c0, q.amountOut);
    const e2 = await simErr(await sdk.buildRaydiumSwapTransaction(pool2, trader.publicKey, 'sell', tokensIn, q.amountOut + 1n));
    check('swap sell minOut = quote + 1 reverts', e2 ? 'reverts' : 'lands', 'reverts');
  }

  console.log(`\nmarket ${marketPk.toBase58()}`);
  for (const [l, sg] of sigs) console.log(`  ${l}: ${sg}`);
  console.log(`RESULT: ${ok} pass, ${bad} fail`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  // Never echo the RPC URL (it carries an API key).
  let msg = String(e && e.message);
  try { const { RPC } = loadEnv(); if (RPC) msg = msg.split(RPC).join('<rpc>'); } catch {}
  console.error(msg.replace(/https?:\/\/\S+/g, '<url>'));
  process.exit(1);
});

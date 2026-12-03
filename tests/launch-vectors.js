// Launch-curve parity against the program's mirror vectors (risepro-program
// instructions/launch/mod.rs: `launch_curve_vectors_for_the_backend_mirror`,
// the wSOL tiers, and `launch_curve_vectors_for_the_pure_form`, the USDC
// curves of program #43). Regenerate at the program commit the SDK targets:
//
//   cargo test -p rise --lib launch_curve_vectors -- --nocapture --test-threads=1 2>/dev/null \
//     | grep -oE '(^| )VEC[A-Z0-9]* [A-Z0-9]+ .*' | sed 's/^ //' > tests/fixtures/launch-vectors.txt
//   npm run build && node tests/launch-vectors.js [vectors.txt]
//
// Each tag (VEC = 85 SOL, VEC25K, VEC69K, VECUSDC25K, VECUSDC69K) opens with
// its PARAMS. Checks the SDK's launch maths bit for bit: the pristine curve
// (PRICE, TFC, CFT), the effective curve at raised states (OVL, OPRICE, OFILL,
// OSELL) and fills on refitted curves (RPRICE, RTFC, curves taken from the
// REFIT lines). The refit solver itself (RPROB / REXP / RAMP) is not part of
// the SDK and is skipped. Then `p0_from_raise` against mod.rs's asserts.
const { readFileSync } = require('fs');
const path = require('path');
const { v2 } = require('../dist/index.js');

const file = process.argv[2] || path.join(__dirname, 'fixtures', 'launch-vectors.txt');
const SALE_CAP = 719_000_000_000_000_000n;
const RAMP_SCALAR = 2n << 64n;

let params;
let pristine;
const pristineByTag = new Map();
const refitted = new Map();
const counts = {};
let ok = 0;
let bad = 0;
let skipped = 0;
const check = (kind, line, got, want) => {
  counts[kind] = counts[kind] || { ok: 0, bad: 0 };
  if (String(got) === String(want)) { ok++; counts[kind].ok++; return; }
  bad++; counts[kind].bad++;
  if (bad <= 10) console.log(`MISMATCH ${line}\n  sdk ${got}`);
};
const rampAt = (f, x1) => {
  if (tag !== 'VEC') throw new Error(`overlay vectors expected on VEC only, got ${tag}`);
  const ch = pristine.c;
  const d = v2.deriveX2(ch, f, x1, RAMP_SCALAR);
  const x2 = d > x1 ? d : 0n;
  const mX1 = ch.price(x1);
  return { o: new v2.Overlay(ch, f, x1, RAMP_SCALAR, x2, mX1), x2, mX1, top: x2 > x1 ? x2 : x1 };
};

let tag;
for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
  const [t, kind, ...a] = line.trim().split(' ');
  if (kind !== 'PARAMS') {
    if (!pristineByTag.has(t)) throw new Error(`${t} line before its PARAMS: ${line}`);
    tag = t;
    pristine = pristineByTag.get(t);
  } else {
    tag = t;
  }
  const n = a.map((v) => (/^-?[0-9]+$/.test(v) ? BigInt(v) : 0n));
  switch (kind) {
    case 'PARAMS':
      params = n;
      pristine = new v2.LaunchCurve(params, SALE_CAP, 0n);
      pristineByTag.set(tag, pristine);
      check(kind, line, pristine.c.isPristine(), true);
      // The pure form (m = 0) is what non-wSOL launch markets store.
      if (params[1] === 0n) check(kind, line, String(v2.launchPureParams(params[0], params[3])), String(params));
      break;
    case 'RAISED': check(kind, line, v2.ceilQ64(pristine.c.area(SALE_CAP)), a[0]); break;
    case 'LOG2': check(kind, line, v2.log2Q64(n[0]), a[1]); break;
    case 'PRICE': {
      // The pure-form vectors also print the area.
      const got = a.length > 2 ? `${pristine.price(n[0])} ${pristine.c.area(n[0])}` : pristine.price(n[0]);
      check(kind, line, got, a.length > 2 ? `${a[1]} ${a[2]}` : a[1]);
      break;
    }
    case 'CFT': check(kind, line, (pristine.c.area(n[0]) - pristine.c.area(n[0] - n[1])) >> 64n, a[2]); break;
    case 'TFC': { const f = pristine.tokensForCash(n[0], n[1]); check(kind, line, `${f.t} ${f.cost}`, `${a[2]} ${a[3]}`); break; }
    case 'OVL': { const r = rampAt(n[0], n[1]); check(kind, line, `${r.x2} ${r.mX1}`, `${a[2]} ${a[3]}`); break; }
    case 'OPRICE': { const { o } = rampAt(n[0], n[1]); check(kind, line, `${o.effPrice(n[2])} ${o.effArea(n[2])}`, `${a[3]} ${a[4]}`); break; }
    case 'OFILL': {
      const r = rampAt(n[0], n[1]);
      const f = v2.launchFillOn(r.o, pristine, r.top, n[2], n[3]);
      check(kind, line, `${f.t} ${f.cost}`, `${a[4]} ${a[5]}`);
      break;
    }
    case 'OSELL': check(kind, line, rampAt(n[0], n[1]).o.cashForTokens(n[2], n[3]), a[4]); break;
    case 'REFIT': refitted.set(`${a[0]} ${a[1]}`, new v2.LaunchCurve(n.slice(3, 7), SALE_CAP, n[1])); skipped++; break;
    case 'RPRICE': { const c = refitted.get(`${a[0]} ${a[1]}`).c; check(kind, line, `${c.price(n[2])} ${c.area(n[2])}`, `${a[3]} ${a[4]}`); break; }
    case 'RTFC': { const f = refitted.get(`${a[0]} ${a[1]}`).tokensForCash(n[2], n[3]); check(kind, line, `${f.t} ${f.cost}`, `${a[4]} ${a[5]}`); break; }
    default: skipped++;
  }
}
// p0_from_raise: mod.rs `p0_from_raise_matches_the_constants_and_the_usdc_values`.
for (const [r, want] of [
  [85_000_000_000n, 557_934_140_482n],
  [100_000_000_000n, 656_393_106_449n],
  [277_000_000_000n, 1_818_208_904_866n],
  [7_025_800_000n, 46_116_866_872n],
  [19_392_000_000n, 127_287_751_202n],
]) check('P0RAISE', `p0_from_raise(${r}) = ${want}`, v2.launchP0FromRaise(r), want);
{
  let threw = false;
  try { v2.launchP0FromRaise(0n); } catch (e) { threw = e instanceof v2.CurveMathError; }
  check('P0RAISE', 'p0_from_raise(0) throws', threw, true);
}
// The published wSOL constants sit 1-2 ulps above the formula.
for (const [r, c] of [[85_000_000_000n, 557_934_140_483n], [100_000_000_000n, 656_393_106_450n], [277_000_000_000n, 1_818_208_904_868n]]) {
  const d = c - v2.launchP0FromRaise(r);
  check('P0RAISE', `p0_from_raise(${r}) within 2 ulps under ${c}`, d >= 1n && d <= 2n, true);
}
// The USDC tiers: P0 from R equals the vectors' PARAMS, and the curve raises R.
for (const [t, r] of [['VECUSDC25K', 7_025_800_000n], ['VECUSDC69K', 19_392_000_000n]]) {
  const c = pristineByTag.get(t);
  if (!c) { check('P0RAISE', `${t} present`, false, true); continue; }
  check('P0RAISE', `${t} P0 = p0_from_raise(${r})`, c.p0, v2.launchP0FromRaise(r));
}

for (const [k, v] of Object.entries(counts)) console.log(`${k.padEnd(7)} ${v.ok} match, ${v.bad} mismatch`);
console.log(`launch vectors: ${ok} match, ${bad} mismatch, ${skipped} skipped (refit solver)`);
process.exit(bad === 0 && ok > 0 ? 0 : 1);

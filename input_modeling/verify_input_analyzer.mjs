#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════════════
   Verification for input_analyzer.html. NOT shipped with the widget.

     node input_modeling/verify_input_analyzer.mjs

   The script slices the block between the IA-CORE sentinels out of
   input_analyzer.html and runs it in a Node vm context, so the code under
   test is byte-for-byte the code the page ships. There is no second copy
   of the numerics to drift out of sync.

   Reference values are exact identities wherever one exists -- Gamma(1/2)
   = sqrt(pi), P(1,x) = 1 - e^-x, I_x(2,3) = 11/16 at x = 1/2, psi(1) =
   -Euler's gamma -- rather than digits copied from a table, so a reader
   can check the check. Where a published constant is used instead, the
   source is named on the line.
   ══════════════════════════════════════════════════════════════════════ */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
/* The core loader and the slow Monte Carlo loops live in the jobs module,
   which also runs them on worker threads; see its header. */
import { HTML, loadCore, makePool } from './verify_input_analyzer_jobs.mjs';
/* Sections 19 onward, for the two dependence tabs, live in their own module,
   which also runs on its own. */
import { runDependence, runTimeOrder, runExports, runNorta } from './verify_input_analyzer_dependence.mjs';

/* ── Tiny test harness ─────────────────────────────────────────────── */
let pass = 0, fail = 0, group = '';
const failures = [];
const C = process.stdout.isTTY
  ? { g: s => `\x1b[32m${s}\x1b[0m`, r: s => `\x1b[31m${s}\x1b[0m`,
      d: s => `\x1b[2m${s}\x1b[0m`, b: s => `\x1b[1m${s}\x1b[0m` }
  : { g: s => s, r: s => s, d: s => s, b: s => s };

/* Runs an exported script in a scratch directory; null when the language
   is not installed. */
function runScript(cmd, args, code, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-range-'));
  const file = path.join(dir, 'script.' + ext);
  fs.writeFileSync(file, code);
  const r = spawnSync(cmd, [...args, file], { encoding: 'utf8', cwd: dir, timeout: 300000 });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.error && r.error.code === 'ENOENT') return null;
  return { out: (r.stdout || '') + (r.stderr || ''), status: r.status };
}
function section(name) { group = name; console.log('\n' + C.b(name)); }
function ok(cond, label, detail) {
  if (cond) { pass++; console.log('  ' + C.g('PASS') + '  ' + label); }
  else {
    fail++; failures.push(group + ' :: ' + label);
    console.log('  ' + C.r('FAIL') + '  ' + label + (detail ? '\n        ' + C.d(detail) : ''));
  }
}
/* Relative closeness, falling back to absolute near zero. */
function close(got, want, tol, label) {
  const scale = Math.max(1e-300, Math.abs(want));
  const err = Math.abs(got - want) / (Math.abs(want) < 1e-8 ? 1 : scale);
  ok(err <= tol, `${label}  (err ${err.toExponential(2)} <= ${tol.toExponential(1)})`,
     `got  ${got}\n        want ${want}`);
  return err;
}

/* ── Constants used as references ──────────────────────────────────── */
const SQRT_PI = Math.sqrt(Math.PI);
const EULER   = 0.5772156649015328606;   /* Euler-Mascheroni, A&S 6.1.3 */

const { IA, lines } = loadCore();
console.log(C.b('Input Analyzer — numerics verification'));
console.log(C.d(`core block: ${lines} lines, sliced from ${path.relative(process.cwd(), HTML)}`));

/* ── The slow sections, started now ───────────────────────────────────
   Sections 15c, 15f, 15g, and 16 spend nearly all of the run in Monte Carlo
   loops whose replications are independent, and so the loops are handed
   to worker threads here, at the start, and each section waits for its own
   results when it reaches them. The jobs use the same seeds as a serial
   loop and their counts are summed before any check, and so the output is
   the same either way. Jobs are queued in the order the sections need
   them, so that the main thread can work through the sections in between
   (15d to 15f do a minute of their own work) while the workers carry on
   with the long calibrations of 15g and 16. */
const pool = makePool();
console.log(C.d(pool.size
  ? `slow sections on ${pool.size} worker threads (IA_SERIAL=1 runs them on this thread; IA_WORKERS sets the count)`
  : 'slow sections on this thread'));
const CALIB_R = Number(process.env.IA_CALIB_REPS || 200);
const CALIB_B = Number(process.env.IA_CALIB_B || 300);
const BOOT_FAMILIES = [['pearson6', [3, 6, 4]], ['expo', [2.0]], ['gamma', [2.5, 1.2]], ['weibull', [3.0, 1.6]],
                       ['loglogistic', [3.0, 2.0]], ['pearson5', [3.0, 6.0]]];
const BOOT_ORDER = ['expo', 'gamma', 'weibull', 'loglogistic', 'pearson5', 'pearson6'];
function chunks(R, size) {
  const out = [];
  for (let a = 0; a < R; a += size) out.push([a, Math.min(R, a + size)]);
  return out;
}
function sumCounts(rs) {
  const acc = {};
  for (const r of rs) for (const k in r) acc[k] = (acc[k] || 0) + r[k];
  return acc;
}
const pending = {};
pending.shiftRoundTrip = pool.run('shiftRoundTrip', {});
pending.holdHeld = pool.run('holdControl', { fixed: [2.5, 1.4] });
pending.holdFree = pool.run('holdControl', { fixed: null });
pending.mirrorBootM = pool.run('mirrorBoot', { mirrored: true });
pending.mirrorBootS = pool.run('mirrorBoot', { mirrored: false });
pending.mirrorRank = pool.run('mirrorRank', {});
pending.genRefit = Promise.all(IA.GEN_KEYS.map(key => pool.run('genRefit', { key, N: 20000 })));
pending.mirror = Promise.all(IA.CONTINUOUS_KEYS.map(key => pool.run('mirrorKey', { key })));
pending.chiDf = Promise.all(chunks(1200, 150).map(([from, to]) =>
  pool.run('chiDf', { from, to, n: 200, K: 8 }))).then(sumCounts);
pending.chiShift = Promise.all(chunks(2000, 250).map(([from, to]) =>
  pool.run('chiShift', { from, to, n: 100, K: 8 }))).then(sumCounts);
pending.chiBoot = Promise.all(chunks(250, 20).map(([from, to]) =>
  pool.run('chiBoot', { from, to, n: 150, K: 8, B: 300 }))).then(sumCounts);
pending.boot = {};
for (const [key, truth] of BOOT_FAMILIES)
  pending.boot[key] = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
    pool.run('bootCalib', { key, truth, n: 60, B: CALIB_B, from, to }))).then(sumCounts);
pending.roundGrid = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('roundCalib', { n: 100, B: CALIB_B, from, to, grid: true }))).then(sumCounts);
pending.roundLogn = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('roundCalib', { n: 100, B: CALIB_B, from, to, grid: true, key: 'lognormal', truth: [1.015, 0.5] })))
  .then(sumCounts);
pending.roundFull = Promise.all(chunks(40, 20).map(([from, to]) =>
  pool.run('roundCalib', { n: 100, B: CALIB_B, from, to, grid: false }))).then(sumCounts);
pending.roundRecGamma = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('roundCalib', { n: 100, B: CALIB_B, from, to, grid: true, truth: [2, 1.18], rec: true }))).then(sumCounts);
pending.roundRecLogn = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('roundCalib', { n: 100, B: CALIB_B, from, to, grid: true, key: 'lognormal', truth: [1.015, 0.5], rec: true })))
  .then(sumCounts);
pending.truncRec = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('truncCalib', { n: 100, B: CALIB_B, from, to, truth: [0.5, 1.5], h: 0.5 }))).then(sumCounts);
pending.cutNormal =Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('cutCalib', { n: 100, B: CALIB_B, from, to, key: 'normal', truth: [1, 2], g: 0, useShift: false })))
  .then(sumCounts);
pending.cutGamma = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('cutCalib', { n: 100, B: CALIB_B, from, to, key: 'gamma', truth: [2, 1.5], g: -1, useShift: true })))
  .then(sumCounts);
pending.cutZero = Promise.all(chunks(CALIB_R, 20).map(([from, to]) =>
  pool.run('cutCalib', { n: 200, B: CALIB_B, from, to, key: 'gamma', truth: [2, 3], g: -2, useShift: true,
                         step: 0.1 }))).then(sumCounts);
pool.start();

/* ══════════════════════════════════════════════════════════════════════
   1. LOG GAMMA
   ══════════════════════════════════════════════════════════════════════ */
section('1. logGamma — against exact identities');
{
  /* Gamma(n) = (n-1)! */
  let f = 1;
  for (let n = 1; n <= 12; n++) {
    if (n > 1) f *= (n - 1);
    if (n === 1 || n === 2 || n === 6 || n === 11 || n === 12)
      close(IA.logGamma(n), Math.log(f), 1e-14, `logGamma(${n}) = log(${n - 1}!)`);
  }
  /* Gamma(n + 1/2) = (2n)! / (4^n n!) * sqrt(pi) */
  const fact = k => { let p = 1; for (let i = 2; i <= k; i++) p *= i; return p; };
  for (const n of [0, 1, 2, 5, 8]) {
    const want = Math.log(fact(2 * n) / (Math.pow(4, n) * fact(n)) * SQRT_PI);
    close(IA.logGamma(n + 0.5), want, 1e-14, `logGamma(${n + 0.5}) = log((2n)!/(4^n n!) sqrt(pi))`);
  }
  /* Reflection: Gamma(z) Gamma(1-z) = pi / sin(pi z) */
  for (const z of [0.1, 0.3, 0.45, -0.5, -1.5, -2.25]) {
    const lhs = IA.logGamma(z) + IA.logGamma(1 - z);
    const rhs = Math.log(Math.abs(Math.PI / Math.sin(Math.PI * z)));
    close(lhs, rhs, 1e-13, `reflection at z = ${z}`);
  }
  /* Legendre duplication: Gamma(z) Gamma(z+1/2) = 2^(1-2z) sqrt(pi) Gamma(2z) */
  for (const z of [0.7, 1.3, 4.2, 17.5]) {
    const lhs = IA.logGamma(z) + IA.logGamma(z + 0.5);
    const rhs = (1 - 2 * z) * Math.LN2 + Math.log(SQRT_PI) + IA.logGamma(2 * z);
    close(lhs, rhs, 1e-13, `duplication at z = ${z}`);
  }
  /* One published digit string, as an independent cross-check:
     Gamma(1.5) = 0.8862269254527580  (A&S table 6.1, and = sqrt(pi)/2) */
  close(Math.exp(IA.logGamma(1.5)), 0.8862269254527580, 1e-14, 'Gamma(1.5) vs published digits');
}

/* ══════════════════════════════════════════════════════════════════════
   2. INCOMPLETE GAMMA
   ══════════════════════════════════════════════════════════════════════ */
section('2. gammaP / gammaQ — against exact identities');
{
  /* P(1, x) = 1 - e^-x */
  for (const x of [0.01, 0.5, 1, 3, 12, 40]) {
    close(IA.gammaP(1, x), 1 - Math.exp(-x), 1e-14, `P(1, ${x}) = 1 - e^-x`);
  }
  /* P(n, x) = 1 - e^-x sum_{k<n} x^k/k!   for integer n */
  for (const [n, x] of [[2, 1], [3, 0.5], [5, 7], [10, 4], [10, 25]]) {
    let s = 0, term = 1;
    for (let k = 0; k < n; k++) { if (k) term *= x / k; s += term; }
    close(IA.gammaP(n, x), 1 - Math.exp(-x) * s, 1e-12, `P(${n}, ${x}) = Poisson tail identity`);
  }
  /* P(1/2, x) = erf(sqrt(x)) — checked through the page's own erf, which
     is defined the other way round, so this is a consistency loop. */
  for (const x of [0.25, 2, 9]) {
    close(IA.gammaP(0.5, x), IA.erf(Math.sqrt(x)), 1e-15, `P(1/2, ${x}) = erf(sqrt(x))`);
  }
  /* P + Q = 1 across both branches of the algorithm (x < a+1 and x >= a+1) */
  for (const [a, x] of [[0.3, 0.05], [0.3, 5], [7, 3], [7, 8], [120, 100], [120, 160]]) {
    close(IA.gammaP(a, x) + IA.gammaQ(a, x), 1, 1e-14, `P + Q = 1 at a=${a}, x=${x}`);
  }
  /* Chi-square percentage points, Abramowitz & Stegun table 26.8:
     the 0.95 point of chi-square with df degrees of freedom. The
     chi-square CDF is P(df/2, x/2). */
  const CHI95 = { 1: 3.841459, 2: 5.991465, 5: 11.070498, 10: 18.307038, 30: 43.772972 };
  for (const df of Object.keys(CHI95)) {
    close(IA.gammaP(df / 2, CHI95[df] / 2), 0.95, 2e-7,
      `chi-square(${df}) CDF at the published 95% point`);
  }
  /* Far tail, where the continued fraction has to carry it alone */
  ok(IA.gammaQ(2, 60) > 0 && IA.gammaQ(2, 60) < 1e-24,
     'Q(2, 60) is a tiny positive number, not an underflow to zero',
     'got ' + IA.gammaQ(2, 60));
  close(IA.gammaQ(2, 60), 61 * Math.exp(-60), 1e-12, 'Q(2, 60) = 61 e^-60');
}

/* ══════════════════════════════════════════════════════════════════════
   3. INCOMPLETE BETA
   ══════════════════════════════════════════════════════════════════════ */
section('3. betaInc — against exact identities');
{
  for (const x of [0.05, 0.4, 0.93]) {
    close(IA.betaInc(1, 1, x), x, 1e-14, `I_${x}(1,1) = x`);
    close(IA.betaInc(1, 3, x), 1 - Math.pow(1 - x, 3), 1e-13, `I_${x}(1,3) = 1-(1-x)^3`);
    close(IA.betaInc(4, 1, x), Math.pow(x, 4), 1e-13, `I_${x}(4,1) = x^4`);
  }
  /* Symmetry I_x(a,b) = 1 - I_{1-x}(b,a) */
  for (const [a, b, x] of [[0.5, 2.5, 0.3], [7, 3, 0.62], [40, 55, 0.5]]) {
    close(IA.betaInc(a, b, x), 1 - IA.betaInc(b, a, 1 - x), 1e-13,
      `symmetry at a=${a}, b=${b}, x=${x}`);
  }
  /* Integer a,b: I_x(a,b) = sum_{j=a}^{a+b-1} C(a+b-1,j) x^j (1-x)^(n-j).
     At a=2, b=3, x=1/2 this is 11/16 exactly. */
  close(IA.betaInc(2, 3, 0.5), 11 / 16, 1e-14, 'I_0.5(2,3) = 11/16 exactly');
  const binom = (n, k) => { let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r; };
  for (const [a, b, x] of [[3, 5, 0.25], [6, 2, 0.8]]) {
    const n = a + b - 1;
    let s = 0;
    for (let j = a; j <= n; j++) s += binom(n, j) * Math.pow(x, j) * Math.pow(1 - x, n - j);
    close(IA.betaInc(a, b, x), s, 1e-12, `I_${x}(${a},${b}) = binomial tail`);
  }
  /* Student t: the two-sided 95% point for 10 df is 2.228139 (published,
     A&S table 26.10). P(|T| > t) = I_{df/(df+t^2)}(df/2, 1/2). */
  close(IA.betaInc(5, 0.5, 10 / (10 + 2.228139 ** 2)), 0.05, 5e-7,
    't(10) two-sided tail at the published 97.5% point');
}

/* ══════════════════════════════════════════════════════════════════════
   4. NORMAL CDF AND ITS INVERSE
   ══════════════════════════════════════════════════════════════════════ */
section('4. normCdf / normInv');
{
  close(IA.normCdf(0), 0.5, 1e-15, 'Phi(0) = 1/2');
  /* Published digits: Phi(1) and Phi(-3), A&S table 26.1 */
  close(IA.normCdf(1), 0.8413447460685429, 1e-14, 'Phi(1) vs published digits');
  close(IA.normCdf(-3), 0.001349898031630095, 1e-12, 'Phi(-3) vs published digits');
  close(IA.normCdf(-1) + IA.normCdf(1), 1, 1e-15, 'symmetry Phi(-z) + Phi(z) = 1');
  /* Deep tail must not flush to zero */
  ok(IA.normCdf(-8) > 0 && IA.normCdf(-8) < 1e-14, 'Phi(-8) stays positive',
     'got ' + IA.normCdf(-8));
  close(IA.normCdf(-8), 6.220960574271782e-16, 1e-9, 'Phi(-8) vs published value');
  /* The 97.5% point, the number every statistics course memorizes */
  close(IA.normInv(0.975), 1.959963984540054, 1e-12, 'z_{0.975} = 1.959963984540054');
  close(IA.normInv(0.95), 1.6448536269514722, 1e-12, 'z_{0.95} = 1.6448536269514722');
  /* Round trip across the whole usable range, including both Acklam tails */
  let worst = 0;
  for (const p of [1e-12, 1e-8, 1e-4, 0.02, 0.02425, 0.1, 0.5, 0.9, 0.97575, 0.9999, 1 - 1e-9]) {
    const e = Math.abs(IA.normCdf(IA.normInv(p)) - p) / p;
    if (e > worst) worst = e;
  }
  ok(worst < 1e-12, `normInv round trip: worst relative error ${worst.toExponential(2)} < 1e-12`);
}

/* ══════════════════════════════════════════════════════════════════════
   5. DIGAMMA AND TRIGAMMA
   ══════════════════════════════════════════════════════════════════════ */
section('5. digamma / trigamma');
{
  close(IA.digamma(1), -EULER, 1e-14, 'psi(1) = -gamma');
  close(IA.digamma(0.5), -EULER - 2 * Math.LN2, 1e-14, 'psi(1/2) = -gamma - 2 ln 2');
  /* psi(n) = -gamma + sum_{k=1}^{n-1} 1/k */
  for (const n of [2, 5, 9]) {
    let s = 0; for (let k = 1; k < n; k++) s += 1 / k;
    close(IA.digamma(n), -EULER + s, 1e-14, `psi(${n}) = -gamma + H_${n - 1}`);
  }
  /* Recurrence psi(x+1) = psi(x) + 1/x, away from the switchover point */
  for (const x of [0.7, 3.3, 5.9, 6.1, 20]) {
    close(IA.digamma(x + 1) - IA.digamma(x), 1 / x, 1e-12, `psi recurrence at x = ${x}`);
  }
  close(IA.trigamma(1), Math.PI ** 2 / 6, 1e-12, "psi'(1) = pi^2/6");
  close(IA.trigamma(0.5), Math.PI ** 2 / 2, 1e-12, "psi'(1/2) = pi^2/2");
  for (const x of [0.9, 4.5, 6.2, 15]) {
    close(IA.trigamma(x) - IA.trigamma(x + 1), 1 / (x * x), 1e-11,
      `psi' recurrence at x = ${x}`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   6. PSEUDORANDOM NUMBER GENERATOR
   ══════════════════════════════════════════════════════════════════════ */
section('6. MRG32k3a');
{
  const u = IA.MRG32k3a(12345);
  const N = 500000;
  let mean = 0, m2 = 0, lo = 1, hi = 0;
  const bins = new Array(20).fill(0);
  for (let i = 0; i < N; i++) {
    const v = u();
    mean += v; m2 += v * v;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    bins[Math.min(19, Math.floor(v * 20))]++;
  }
  mean /= N;
  const varr = m2 / N - mean * mean;
  ok(lo > 0 && hi < 1, 'output stays strictly inside (0,1)', `min ${lo}, max ${hi}`);
  /* SE of the mean is sqrt(1/12/N) = 4.08e-4; 4 SE is a fair band. */
  ok(Math.abs(mean - 0.5) < 4 * Math.sqrt(1 / 12 / N),
     `mean ${mean.toFixed(6)} within 4 SE of 1/2`);
  close(varr, 1 / 12, 5e-3, 'variance ~ 1/12');
  /* Chi-square uniformity over 20 equal bins, 19 df: reject above 43.82 */
  let chi = 0;
  for (const b of bins) chi += (b - N / 20) ** 2 / (N / 20);
  ok(chi < 43.82, `equal-bin chi-square ${chi.toFixed(2)} < 43.82 (19 df, 0.1% level)`);

  /* Reproducibility and stream separation */
  const a1 = IA.MRG32k3a(777), a2 = IA.MRG32k3a(777);
  let same = true;
  for (let i = 0; i < 2000; i++) if (a1() !== a2()) same = false;
  ok(same, 'the same seed reproduces the same stream exactly');

  const b1 = IA.MRG32k3a(777), b2 = IA.MRG32k3a(778);
  let diff = 0;
  for (let i = 0; i < 2000; i++) if (b1() !== b2()) diff++;
  ok(diff === 2000, 'adjacent seeds give completely different streams',
     `${2000 - diff} of 2000 draws coincided`);

  /* Seed 0 must not be an absorbing state */
  const z = IA.MRG32k3a(0);
  let allSame = true;
  const z0 = z();
  for (let i = 0; i < 100; i++) if (z() !== z0) allSame = false;
  ok(!allSame, 'seed 0 produces a live stream, not a constant');

  /* Normals through the inverse CDF */
  const un = IA.MRG32k3a(99);
  let nm = 0, n2 = 0;
  const M = 400000;
  for (let i = 0; i < M; i++) { const g = un.normal(); nm += g; n2 += g * g; }
  nm /= M;
  ok(Math.abs(nm) < 4 / Math.sqrt(M), `normal mean ${nm.toFixed(5)} within 4 SE of 0`);
  close(n2 / M - nm * nm, 1, 1e-2, 'normal variance ~ 1');
}

/* ══════════════════════════════════════════════════════════════════════
   7. PARSER
   ══════════════════════════════════════════════════════════════════════ */
section('7. parseTable / columnValues');
{
  const vals = t => {
    const p = IA.parseTable(t);
    return { p, v: IA.columnValues(p.cols[0]).values };
  };
  let r = vals('1\n2\n3\n');
  ok(r.v.join(',') === '1,2,3', 'bare column of numbers');

  r = vals('Wait\n1.5\n2.5\n\n3.5\n');
  ok(r.p.header === true && r.v.join(',') === '1.5,2.5,3.5',
     'header row skipped and blank lines dropped', JSON.stringify(r.v));

  r = vals('1,\n2,\n3,\n');
  ok(r.v.join(',') === '1,2,3', 'trailing commas tolerated', JSON.stringify(r.v));

  let p = IA.parseTable('id,wait,served\n1,4.2,yes\n2,5.1,no\n3,,yes\n');
  ok(p.names.join('|') === 'id|wait|served', 'column names read from the header',
     p.names.join('|'));
  ok(IA.columnValues(p.cols[1]).values.join(',') === '4.2,5.1',
     'a chosen column is extracted, empty cell dropped');
  ok(IA.columnValues(p.cols[2]).values.length === 0 &&
     IA.columnValues(p.cols[2]).skipped === 3, 'a text column yields nothing and reports 3 skips');

  p = IA.parseTable('a;b\n1;2\n3;4\n');
  ok(p.delim === ';' && p.cols.length === 2, 'semicolon delimiter detected', String(p.delim));
  p = IA.parseTable('a\tb\n1\t2\n3\t4\n');
  ok(p.delim === '\t' && p.cols.length === 2, 'tab delimiter detected', JSON.stringify(p.delim));
  /* A column that runs longer than those before it pastes with leading
     tabs on its extra rows; they are empty cells, not padding. */
  p = IA.parseTable('a\tb\tc\n1\t2\t3\n4\t5\t6\n7\t8\t9\n\t\t10\n\t\t11\n');
  ok(p.cols.length === 3 && IA.columnValues(p.cols[0]).values.length === 3 &&
     IA.columnValues(p.cols[2]).values.join(',') === '3,6,9,10,11',
     'leading empty tab cells keep a longer column\'s values in that column',
     p.cols.map(c => IA.columnValues(c).values.join(' ')).join(' | '));
  p = IA.parseTable('1 2\n3 4\n5 6\n');
  ok(p.delim === null && p.cols.length === 2, 'whitespace-separated columns',
     String(p.delim) + ' / ' + p.cols.length);
  p = IA.parseTable('05:12.3\n06:01.7\n07:15.0\n');
  ok(!p.header && p.cols[0].length === 3, 'an MM:SS.s first row is data, not a header',
     String(p.header) + ' / ' + p.cols[0].length);
  p = IA.parseTable('75:12\n80:01\n');
  ok(!p.header && p.cols[0].length === 2, 'an MM:SS first row past 23 minutes is data, not a header',
     String(p.header) + ' / ' + p.cols[0].length);
  {
    const d = IA.columnDurations(['05:12.3', '0:04.5'], 'ms');
    ok(d.clock && Math.abs(d.values[0] - (5 + 12.3 / 60)) < 1e-12 && Math.abs(d.values[1] - 4.5 / 60) < 1e-12,
       'MM:SS.s durations keep the fraction of a second', JSON.stringify(d.values));
    const e = IA.columnTimes(['05:12.3', '06:01.7'], 'hm');
    const f = IA.columnTimes(['05:12.3', '06:01.7'], 'ms');
    ok(!e.parsed && f.elapsed && Math.abs(f.values[1] - (6 + 1.7 / 60)) < 1e-12,
       'MM:SS.s is no time of day, and reads as time elapsed', JSON.stringify([e.parsed, f.values]));
  }

  r = vals('4.2\nNA\n5.1\nn/a\n6.0\n');
  ok(r.v.join(',') === '4.2,5.1,6', 'NA and n/a are skipped, not read as zero', JSON.stringify(r.v));
  r = vals('"1.5"\n"2.5"\n');
  ok(r.v.join(',') === '1.5,2.5', 'quoted numbers unquoted');
  r = vals('1e3\n-2.5\n+4\n');
  ok(r.v.join(',') === '1000,-2.5,4', 'scientific, signed, and plus-prefixed numbers');
  ok(IA.parseTable('').cols.length === 0, 'empty input yields no columns');

  /* ── Files that defeated the old delimiter rule ────────────────── */
  {
    /* A preamble of notes above a real table. Every one of those lines
       lacks a comma, and under the old rule each voted against the comma
       being the delimiter until the table lost. */
    const junk = 'asdf\n'.repeat(7) +
      '\ngroup_lower,group_upper,bins_pooled,observed\n' +
      '-0.5,1.5,1,17\n1.5,3.5,1,79\n3.5,5.5,1,63\n5.5,7.5,1,33\n7.5,11.5,2,8\n';
    const pj = IA.parseTable(junk);
    ok(pj.delim === ',' && pj.cols.length === 4,
       `7 lines of preamble: delimiter ${JSON.stringify(pj.delim)}, ${pj.cols.length} columns`);
    ok(pj.header === true && pj.names[0] === 'group_lower',
       'and the real header is found, not the preamble', pj.names.join('|'));
    ok(pj.dropped === 7, `with all 7 preamble lines dropped (got ${pj.dropped})`);
    ok(IA.columnValues(pj.cols[3]).values.join(',') === '17,79,63,33,8',
       'and the data reads correctly');
    /* The preamble filter has to run BEFORE the modal column count, or the
       preamble outvotes the table and the file is read as one column. */
    const many = 'a note about the study\n'.repeat(30) + 'a,b\n1,2\n3,4\n5,6\n7,8\n';
    const pm = IA.parseTable(many);
    ok(pm.cols.length === 2 && pm.names.join(',') === 'a,b',
       `30 preamble lines against 5 data rows still yields ${pm.cols.length} columns`);

    /* Ragged rows, which is what a spreadsheet emits when trailing cells
       are empty. Under the old rule enough of them also sank the file. */
    const ragged = '-0.5,1.5,1,17\n1.5,3.5,1,79\n3.5,5.5,1,63\n5.5,7.5,1,33\n7.5,11.5,2,8\n' +
      '2,\n3,\n2,3,4,5\n2,3,4,\n3,3,3\n2,2,\n1,2\n3,3,4,3,\n';
    const pr = IA.parseTable(ragged);
    ok(pr.delim === ',' && pr.cols.length >= 4,
       `ragged rows: delimiter ${JSON.stringify(pr.delim)}, ${pr.cols.length} columns`);
    ok(pr.ragged > 0, `and the raggedness is reported (${pr.ragged} lines)`);
    ok(IA.columnValues(pr.cols[0]).values.length === 13,
       'with every row contributing its first cell');

    /* "#" is a comment by convention, and by this page's own CSV output. */
    const hashed = '# Input Analyzer\n# observations: 120\n# seed: 42\n\nvalue\n4.2\n6.7\n2.1\n';
    const ph = IA.parseTable(hashed);
    ok(ph.dropped === 3 && ph.names[0] === 'value',
       `comment lines dropped (${ph.dropped}), header found`);
    ok(IA.columnValues(ph.cols[0]).values.join(',') === '4.2,6.7,2.1', 'and the data survives');

    /* A file where every row ends in a separator is not one column wider. */
    const trail = 'a,b,\n1,2,\n3,4,\n5,6,\n';
    const pt = IA.parseTable(trail);
    ok(pt.cols.length === 2, `a uniform trailing separator does not add a column (${pt.cols.length})`);

    /* The cases the old rule got right must still work. */
    ok(IA.parseTable('1,\n2,\n3,\n').cols.length === 1,
       'a one-column file of trailing commas is still one column');
    ok(IA.parseTable('1 2\n3 4\n5 6\n').cols.length === 2, 'whitespace columns still work');
    ok(IA.parseTable('4.2\n6.7\n2.1\n').cols.length === 1, 'a plain column still works');
  }

  /* CSV comments go out as lines, not as a row whose first cell starts
     with a hash, and unquoted, so that R and Python still see the hash.
     A spreadsheet would split the line at a comma, and so commas become
     semicolons. */
  {
    const csv = IA.toCsv([['# a comment, with a comma in it'], ['a', 'b'], [1, 2]]);
    const lines = csv.split('\n');
    ok(lines[0] === '# a comment; with a comma in it',
       'a comment row is emitted unquoted, with its commas as semicolons', JSON.stringify(lines[0]));
    ok(lines[1] === 'a,b' && lines[2] === '1,2', 'and ordinary rows are unaffected');
    ok(IA.toCsv([['#hash', 'second cell']]).split('\n')[0] === '#hash,second cell',
       'a multi-cell row starting with a hash is still a row');
  }

  /* A single line of space-separated values, which is what a student who
     pasted a row instead of a column produces. */
  p = IA.parseTable('3.1 4.1 5.9 2.6');
  ok(p.cols.length === 4, 'one row of four values reads as four columns', String(p.cols.length));
}

/* ══════════════════════════════════════════════════════════════════════
   8. SUMMARY STATISTICS
   ══════════════════════════════════════════════════════════════════════ */
section('8. summarize');
{
  const s = IA.summarize([2, 4, 4, 4, 5, 5, 7, 9]);
  close(s.mean, 5, 1e-15, 'mean of the textbook eight-point sample');
  close(s.sd, Math.sqrt(32 / 7), 1e-14, 'sample standard deviation uses n-1');
  close(s.med, 4.5, 1e-15, 'median of an even-length sample');
  ok(s.min === 2 && s.max === 9, 'min and max');
  ok(s.nUnique === 5, 'distinct-value count', String(s.nUnique));
  ok(IA.summarize([1, 2, 3]).allInt === true && IA.summarize([1, 2.5]).allInt === false,
     'whole-number detection');
  close(IA.summarize([1, 2, 3, 4, 5]).skew, 0, 1e-14, 'symmetric sample has zero skewness');
}

/* ══════════════════════════════════════════════════════════════════════
   9. THE EXPONENTIAL AND ITS LOCATION SHIFT, IN DETAIL
   ══════════════════════════════════════════════════════════════════════
   Each distribution is sampled at a known parameter value with a fixed
   seed, refitted, and the estimate is required to land within a few
   standard errors of the truth. The tolerance is stated as a multiple of
   the asymptotic standard error, not as a bare number, so the test says
   something about the estimator rather than about one lucky sample. */
section('9. The exponential and its location shift, in detail');
{
  const N = 200000;

  /* Exponential: beta-hat = x-bar, SE = beta / sqrt(n) */
  {
    const u = IA.MRG32k3a(20260818), beta = 5.25, x = [];
    for (let i = 0; i < N; i++) x.push(IA.DISTS.expo.sample(u, [beta]));
    const f = IA.fitDist(IA.DISTS.expo, x, false);
    const se = beta / Math.sqrt(N);
    ok(f.ok && Math.abs(f.p[0] - beta) < 4 * se,
      `exponential beta: fitted ${f.p[0].toFixed(5)} vs true ${beta} (4 SE = ${(4 * se).toFixed(5)})`);
    /* The closed form really is the sample mean */
    const xbar = x.reduce((a, b) => a + b, 0) / N;
    close(f.p[0], xbar, 1e-14, 'exponential MLE equals the sample mean exactly');
    /* And the reported log-likelihood matches a direct evaluation */
    close(f.ll, IA.DISTS.expo.loglik(x, f.p), 1e-14, 'reported log-likelihood is reproducible');
    /* AIC / BIC bookkeeping */
    const ic = IA.infoCriteria(f.ll, f.k, N);
    close(ic.aic, 2 * 1 - 2 * f.ll, 1e-14, 'AIC = 2k - 2 logL');
    close(ic.bic, Math.log(N) - 2 * f.ll, 1e-14, 'BIC = k ln n - 2 logL');
  }

  /* Shifted exponential: gamma + Expo(beta). The MLE of the threshold is
     the sample minimum, whose bias is beta/n -- so the recovery test on
     gamma is a bias test, and it must land within a few beta/n of truth. */
  {
    const u = IA.MRG32k3a(4242), gam = 2.75, beta = 1.4, x = [];
    for (let i = 0; i < N; i++) x.push(gam + IA.DISTS.expo.sample(u, [beta]));
    const f = IA.fitDist(IA.DISTS.expo, x, true);
    const bias = beta / N;
    ok(f.ok, 'shifted exponential fit succeeded');
    /* gamma-hat = x_(1), and x_(1) - gamma is Exponential(beta/n), so the
       gap is beta/n on average and exceeds 10 beta/n with probability e^-10. */
    ok(f.shift >= gam && f.shift - gam < 12 * bias,
      `shifted exponential gamma: fitted ${f.shift.toFixed(8)} vs true ${gam} ` +
      `(gap ${(f.shift - gam).toExponential(2)}, expected ~${bias.toExponential(2)})`);
    ok(f.atBound === true && f.degenerate === false,
      'the shifted exponential is flagged as a boundary estimate, not a degenerate one');
    ok(Math.abs(f.p[0] - beta) < 4 * beta / Math.sqrt(N) + bias,
      `shifted exponential beta: fitted ${f.p[0].toFixed(5)} vs true ${beta}`);
    ok(f.k === 2, 'the shift is counted as an estimated parameter');
    /* The shifted fit must never score worse than the unshifted one on the
       same data: adding a parameter cannot lower the maximized likelihood. */
    const f0 = IA.fitDist(IA.DISTS.expo, x, false);
    ok(f.ll >= f0.ll - 1e-9,
      `shifted log-likelihood ${f.ll.toFixed(3)} >= unshifted ${f0.ll.toFixed(3)}`);
  }

  /* On data that genuinely has no shift, the profile search must not run
     away: gamma should come back near zero and the two fits should score
     almost the same. */
  {
    const u = IA.MRG32k3a(31337), beta = 3, x = [];
    for (let i = 0; i < 20000; i++) x.push(IA.DISTS.expo.sample(u, [beta]));
    const f1 = IA.fitDist(IA.DISTS.expo, x, true);
    const f0 = IA.fitDist(IA.DISTS.expo, x, false);
    ok(Math.abs(f1.shift) < 0.01,
      `unshifted data: fitted gamma ${f1.shift.toExponential(2)} stays near zero`);
    /* The shifted family contains the unshifted one here, so the extra
       parameter cannot LOWER the maximized likelihood -- and on data with
       no real shift it should not raise it by much either. */
    ok(f1.ll - f0.ll > -1e-6 && f1.ll - f0.ll < 5,
      `unshifted data: the extra parameter buys almost nothing (delta logL = ${(f1.ll - f0.ll).toFixed(3)})`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   10. EXPONENTIAL QUANTILE / CDF, TO THE LAST DIGIT
   ══════════════════════════════════════════════════════════════════════ */
section('10. exponential cdf and quantile, to the last digit');
{
  const d = IA.DISTS.expo, p = [2.5];
  for (const q of [1e-6, 0.01, 0.25, 0.5, 0.9, 0.999, 1 - 1e-9]) {
    close(d.cdf(d.quantile(q, p), p), q, 1e-11, `expo: F(F^-1(${q})) = ${q}`);
  }
  /* pdf integrates to the cdf (midpoint rule, fine grid) */
  let acc = 0;
  const h = 1e-3;
  for (let t = h / 2; t < 12; t += h) acc += d.pdf(t, p) * h;
  close(acc, d.cdf(12, p), 1e-6, 'expo: numerical integral of the pdf matches the cdf');
  /* Plotting positions */
  const pp = IA.plottingPositions(4);
  ok(pp.join(',') === '0.125,0.375,0.625,0.875', 'plotting positions are (i-0.5)/n', pp.join(','));
}

/* ══════════════════════════════════════════════════════════════════════
   11. MLE RECOVERY FOR EVERY SUPPORTED DISTRIBUTION
   ══════════════════════════════════════════════════════════════════════
   Each distribution is sampled at known parameter values with a fixed
   seed, refitted, and every estimate is required to land within a stated
   tolerance. Where an asymptotic standard error is easy to state the
   tolerance is a multiple of it; otherwise it is a relative tolerance
   chosen to be comfortably tighter than the estimator's own spread at
   this n, so a real regression shows up rather than being absorbed.
   ══════════════════════════════════════════════════════════════════════ */
section('11. MLE recovery, every distribution');
{
  const N = 30000;
  /* [key, true parameters, per-parameter relative tolerance, seed] */
  const CASES = [
    ['gamma',           [2.60, 1.55],        [0.06, 0.06],       101],
    ['weibull',         [4.20, 1.80],        [0.04, 0.05],       102],
    ['lognormal',       [1.15, 0.62],        [0.03, 0.04],       103],
    ['loglogistic',     [3.20, 4.50],        [0.03, 0.02],       114],
    ['pert',            [2.00, 5.00, 12.0],  [0.03, 0.02, 0.02], 121],
    ['pearson5',        [3.40, 7.80],        [0.04, 0.05],       115],
    ['normal',          [12.5, 3.10],        [0.02, 0.03],       104],
    ['uniform',         [2.00, 9.00],        [0.01, 0.01],       105],
    ['triangular',      [1.00, 6.00, 10.0],  [0.10, 0.06, 0.05], 106],
    ['poisson',         [4.30],              [0.03],             107],
    ['geometric',       [0.28],              [0.03],             108],
    ['negBinomial',     [2.5, 0.4],          [0.06, 0.03],       118],
    /* The binomial's n is estimated too, and it is the poorly determined
       parameter of the two even at this size. */
    ['binomial',        [20, 0.3],           [0.08, 0.08],       119],
    ['discreteUniform', [3, 11],             [0.001, 0.001],     109],
    /* The Johnson members are fitted on request only, by a profile search
       over location and scale with the shapes closed form; both come
       back from a large sample within a few percent on every parameter. */
    ['johnsonSU',       [-1.0, 2.0, 1.5, 0.9], [0.08, 0.04, 0.04, 0.05], 116],
    ['johnsonSB',       [1.0, 1.5, 0.0, 10.0], [0.06, 0.04, 0.02, 0.02], 117]
  ];
  for (const [key, truth, tol, seed] of CASES) {
    const d = IA.DISTS[key];
    const u = IA.MRG32k3a(seed);
    const x = [];
    for (let i = 0; i < N; i++) x.push(d.sample(u, truth));
    const f = IA.fitDist(d, x, false, false);
    if (!f.ok) { ok(false, `${key}: fit succeeded`, f.msg); continue; }
    let good = true;
    const parts = [];
    for (let j = 0; j < truth.length; j++) {
      /* A true value of zero (S_B's lower end) is judged against the
         distribution's own scale, the next parameter, rather than itself. */
      const scale = Math.abs(truth[j]) > 1e-9 ? Math.abs(truth[j]) : Math.abs(truth[j + 1]);
      const err = Math.abs(f.p[j] - truth[j]) / scale;
      parts.push(`${d.params[j].sym}=${f.p[j].toPrecision(5)} (true ${truth[j]}, err ${(100*err).toFixed(2)}%)`);
      if (!(err <= tol[j])) good = false;
    }
    ok(good, `${key}: ${parts.join(', ')}`);
  }

  /* Erlang: the shape is constrained to a whole number, so the test is
     that it recovers the RIGHT whole number, not a nearby real one. */
  {
    const u = IA.MRG32k3a(110), truth = [4, 1.7], x = [];
    for (let i = 0; i < N; i++) x.push(IA.DISTS.erlang.sample(u, truth));
    const f = IA.fitDist(IA.DISTS.erlang, x, false, false);
    ok(f.ok && f.p[0] === 4, `erlang: recovered the integer shape k = ${f.ok ? f.p[0] : '?'} (true 4)`);
    ok(f.ok && Math.abs(f.p[1] - 1.7) / 1.7 < 0.04,
       `erlang: scale ${f.ok ? f.p[1].toPrecision(5) : '?'} (true 1.7)`);
    ok(Number.isInteger(f.p[0]), 'erlang: the fitted shape really is a whole number');
  }

  /* Beta. Its interval is READ OFF the data rather than estimated, and
     that convention -- not the solver -- is what limits how well the true
     shapes come back: for shapes above 1 the density vanishes at the ends,
     so no finite sample reaches them, the fitted interval is narrower than
     the true one, and the shapes absorb the difference. The page says so
     in as many words. So the solver is checked against the equations it
     is supposed to solve, and the recovery is checked only loosely. */
  {
    const u = IA.MRG32k3a(111), truth = [2.2, 5.4, 0, 1], x = [];
    for (let i = 0; i < N; i++) x.push(IA.DISTS.beta.sample(u, truth));
    const f = IA.fitDist(IA.DISTS.beta, x, false, false);
    ok(f.ok, 'beta: fit succeeded');
    const [a, b, L, U] = f.p;
    /* The two likelihood equations, at the fitted values, on the page's
       own rescaling:  psi(a) - psi(a+b) = mean(ln y). */
    let ml = 0, m1 = 0;
    for (const v of x) { const y = (v - L) / (U - L); ml += Math.log(y); m1 += Math.log(1 - y); }
    ml /= x.length; m1 /= x.length;
    close(IA.digamma(a) - IA.digamma(a + b), ml, 1e-9, 'beta: first likelihood equation is solved');
    close(IA.digamma(b) - IA.digamma(a + b), m1, 1e-9, 'beta: second likelihood equation is solved');
    ok(L < Math.min.apply(null, x) && U > Math.max.apply(null, x),
       'beta: the fitted interval strictly contains the sampled data');
    ok(Math.abs(a - 2.2) / 2.2 < 0.2 && Math.abs(b - 5.4) / 5.4 < 0.25,
       `beta: shapes ${a.toPrecision(4)}, ${b.toPrecision(4)} are in the right neighbourhood of ` +
       `2.2, 5.4 (the data-range convention biases them; see the note the page shows)`);
    /* And the fit must actually describe the data, which is the claim that
       matters even when the shapes are displaced. */
    const xs = x.slice().sort((p2, q) => p2 - q);
    const D = IA.ksStat(xs, IA.fitCdf(f), IA.fitAtom(f)).D;
    ok(D < 0.02, `beta: the fitted curve tracks the data, D = ${D.toFixed(5)}`);
  }

  /* Log-logistic: the two score equations, in b = alpha and
     c = alpha ln(beta) on z = ln x, are zero at the fit:
       Sum (1 - 2 s(u)) = 0   and   n/alpha + Sum (1 - 2 s(u)) z = 0,
     with u = alpha (z - ln beta) and s the logistic function. */
  {
    const u = IA.MRG32k3a(116), x = [];
    for (let i = 0; i < 5000; i++) x.push(IA.DISTS.loglogistic.sample(u, [2.4, 1.7]));
    const f = IA.fitDist(IA.DISTS.loglogistic, x, false, false);
    const [al, be] = f.p;
    let s1 = 0, s2 = 0;
    for (const v of x) {
      const z = Math.log(v), uu = al * (z - Math.log(be)), g = 1 - 2 / (1 + Math.exp(-uu));
      s1 += g; s2 += g * z;
    }
    ok(Math.abs(s1) < 1e-7 * x.length, `log-logistic: first score equation is solved (${s1.toExponential(2)})`);
    ok(Math.abs(x.length / al + s2) < 1e-7 * x.length,
       `log-logistic: second score equation is solved (${(x.length / al + s2).toExponential(2)})`);
  }

  /* Pearson type V: its fit is the gamma fit to the reciprocals, and the
     two log-likelihoods differ by exactly the Jacobian -2 Sum ln x. */
  {
    const u = IA.MRG32k3a(117), x = [];
    for (let i = 0; i < 5000; i++) x.push(IA.DISTS.pearson5.sample(u, [2.7, 5.5]));
    const f = IA.fitDist(IA.DISTS.pearson5, x, false, false);
    const g = IA.fitDist(IA.DISTS.gamma, x.map(v => 1 / v), false, false);
    close(f.p[0], g.p[0], 1e-14, 'Pearson V: the shape is the gamma shape of 1/x');
    close(f.p[1], 1 / g.p[1], 1e-14, 'Pearson V: the scale is 1 over the gamma scale of 1/x');
    const jac = x.reduce((a, v) => a - 2 * Math.log(v), 0);
    close(f.ll, g.ll + jac, 1e-11, 'Pearson V: log-likelihood = gamma log-likelihood of 1/x + Jacobian');
  }

  /* Pearson type VI. Its three parameters are weakly identified (the
     shapes and the scale trade off), and so recovery is checked loosely and
     the solver against its own optimality conditions: at the fit the two
     beta likelihood equations hold for t = x/(x + beta), and the profile's
     slope in ln(beta) is zero. */
  {
    const u = IA.MRG32k3a(118), truth = [3, 5, 4], x = [];
    for (let i = 0; i < N; i++) x.push(IA.DISTS.pearson6.sample(u, truth));
    const f = IA.fitDist(IA.DISTS.pearson6, x, false, false);
    ok(f.ok && !f.edge, 'Pearson VI: fit succeeded, away from either limit');
    const [a1, a2, be] = f.p;
    let ml = 0, m1 = 0, mt = 0;
    for (const v of x) { const t = v / (v + be); ml += Math.log(t); m1 += Math.log(1 - t); mt += t; }
    ml /= x.length; m1 /= x.length; mt /= x.length;
    close(IA.digamma(a1) - IA.digamma(a1 + a2), ml, 1e-9, 'Pearson VI: first beta likelihood equation is solved');
    close(IA.digamma(a2) - IA.digamma(a1 + a2), m1, 1e-9, 'Pearson VI: second beta likelihood equation is solved');
    ok(Math.abs((a1 + a2) * mt - a1) < 1e-8 * a1,
       `Pearson VI: the profile slope in ln(beta) is zero (${((a1 + a2) * mt - a1).toExponential(2)})`);
    ok([0, 1, 2].every(j => Math.abs(f.p[j] - truth[j]) / truth[j] < 0.15),
       `Pearson VI: ${f.p.map(v => v.toPrecision(4)).join(', ')} within 15% of 3, 5, 4`);
    /* Mean and median of the fitted model against the sample's. */
    const xs = x.slice().sort((p2, q) => p2 - q);
    const D = IA.ksStat(xs, IA.fitCdf(f), IA.fitAtom(f)).D;
    ok(D < 0.01, `Pearson VI: the fitted curve tracks the data, D = ${D.toFixed(5)}`);
  }

  /* The gamma is a limit of the Pearson VI, and so on gamma data the
     Pearson VI can do no worse than the gamma, to within the gap left by
     stopping short of the limit; and the shift is refused, because the
     Pearson VI takes none. */
  {
    const u = IA.MRG32k3a(119), x = [];
    for (let i = 0; i < 3000; i++) x.push(IA.DISTS.gamma.sample(u, [2.5, 1.4]));
    const f6 = IA.fitDist(IA.DISTS.pearson6, x, false, false);
    const fg = IA.fitDist(IA.DISTS.gamma, x, false, false);
    ok(f6.ll > fg.ll - 0.05, `Pearson VI on gamma data: ll ${f6.ll.toFixed(3)} vs the gamma's ${fg.ll.toFixed(3)}` +
       (f6.edge ? ` (stopped at the ${f6.edge} limit)` : ''));
    const fs = IA.fitDist(IA.DISTS.pearson6, x, true, false);
    ok(fs.ok && fs.shift === 0 && fs.k === 3, 'Pearson VI: the shift box leaves it unshifted with k = 3');
    /* Driven hard toward the gamma limit, the edge flag is raised. */
    const u2 = IA.MRG32k3a(120), y = [];
    for (let i = 0; i < 40000; i++) y.push(IA.DISTS.gamma.sample(u2, [2.5, 1.4]));
    const fe = IA.fitDist(IA.DISTS.pearson6, y, false, false);
    ok(fe.ok, `Pearson VI on 40,000 gamma values: ${fe.edge ? 'flags the ' + fe.edge + ' limit' : 'interior fit, alpha2 = ' + fe.p[1].toPrecision(4)}`);
  }

  /* The triangular endpoints must sit strictly outside the data, or the
     extreme observations get zero density and the likelihood collapses. */
  {
    const u = IA.MRG32k3a(112), x = [];
    for (let i = 0; i < 4000; i++) x.push(IA.DISTS.triangular.sample(u, [2, 3, 9]));
    const f = IA.fitDist(IA.DISTS.triangular, x, false, false);
    const lo = Math.min.apply(null, x), hi = Math.max.apply(null, x);
    ok(f.ok && f.p[0] < lo && f.p[2] > hi,
       'triangular: fitted endpoints lie strictly outside the observed range');
    ok(f.ok && Number.isFinite(f.ll), 'triangular: the log-likelihood is finite');
  }

  /* Every candidate must produce a finite log-likelihood on data it
     accepted, and its own fit must beat a perturbed one -- a cheap but
     surprisingly effective check that a fit really is a maximum. */
  {
    const u = IA.MRG32k3a(113), x = [];
    for (let i = 0; i < 2000; i++) x.push(IA.DISTS.gamma.sample(u, [2, 2]));
    for (const key of IA.CONTINUOUS_KEYS) {
      const d = IA.DISTS[key];
      const f = IA.fitDist(d, x, false, false);
      if (!f.ok) { ok(false, `${key}: fits the gamma sample`, f.msg); continue; }
      if (d.noCriteria) { ok(Number.isFinite(f.ll), `${key}: finite log-likelihood`); continue; }
      let beaten = false;
      /* Only the parameters the fit actually maximized over: the beta's
         interval is read off the data, so moving it is not a competing
         maximum-likelihood claim. */
      const nML = d.mlCount === undefined ? f.p.length : d.mlCount;
      for (let j = 0; j < nML; j++) {
        for (const bump of [0.97, 1.03]) {
          const q = f.p.slice();
          if (!Number.isFinite(q[j])) continue;
          q[j] = q[j] * bump;
          if (d.loglik(x, q) > f.ll + 1e-6) beaten = true;
        }
      }
      ok(!beaten, `${key}: no 3% nudge of any fitted parameter beats the reported fit`);
    }
  }
}

/* ══════════════════════════════════════════════════════════════════════
   12. CDF / QUANTILE / PDF CONSISTENCY, EVERY DISTRIBUTION
   ══════════════════════════════════════════════════════════════════════ */
section('12. cdf / quantile / pdf consistency, every distribution');
{
  const PS = {
    expo: [3.2], gamma: [2.4, 1.3], erlang: [3, 1.1], weibull: [4.0, 1.7],
    lognormal: [0.8, 0.55], normal: [10, 2.5], uniform: [1, 7],
    loglogistic: [3.5, 4], pearson5: [3, 8], pearson6: [3, 5, 4],
    triangular: [1, 4, 9], pert: [1, 4, 9], beta: [2.0, 3.5, 0.5, 6.5],
    poisson: [4.2], geometric: [0.3], discreteUniform: [2, 9],
    negBinomial: [2.5, 0.3], binomial: [15, 0.35]
  };
  for (const key of Object.keys(PS)) {
    const d = IA.DISTS[key], p = PS[key];
    let worst = 0, worstU = null;
    for (const q of [1e-5, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.99999]) {
      const x = d.quantile(q, p);
      if (d.kind === 'discrete') {
        /* For a step CDF the inverse must satisfy F(x) >= q > F(x-1). */
        const okStep = d.cdf(x, p) >= q - 1e-12 && (x <= d.lo(p) || d.cdf(x - 1, p) < q + 1e-12);
        if (!okStep) { worst = 1; worstU = q; }
      } else {
        const e = Math.abs(d.cdf(x, p) - q) / q;
        if (e > worst) { worst = e; worstU = q; }
      }
    }
    ok(worst < (d.kind === 'discrete' ? 0.5 : 1e-8),
       `${key}: F(F^-1(u)) = u across the range (worst ${worst.toExponential(2)} at u = ${worstU})`);

    /* The pdf must integrate to the cdf. For a discrete distribution the
       pmf must instead SUM to it. */
    if (d.kind === 'discrete') {
      let acc = 0;
      const top = Math.ceil(d.quantile(0.999999, p));
      for (let kk = Math.max(0, Math.floor(d.lo(p))); kk <= top; kk++) acc += d.pdf(kk, p);
      close(acc, d.cdf(top, p), 1e-10, `${key}: the pmf sums to the cdf`);
    } else {
      const a = d.quantile(1e-6, p), b = d.quantile(0.999, p);
      const M = 20000, h = (b - a) / M;
      let acc = 0;
      for (let m = 0; m < M; m++) acc += d.pdf(a + (m + 0.5) * h, p) * h;
      close(acc, d.cdf(b, p) - d.cdf(a, p), 2e-4, `${key}: the pdf integrates to the cdf`);
    }
    /* The cdf must be monotone. */
    let mono = true, prev = -1;
    for (let t = 0; t <= 60; t++) {
      const x = d.quantile(t / 60.5 + 1e-6, p), F = d.cdf(x, p);
      if (F < prev - 1e-12) mono = false;
      prev = F;
    }
    ok(mono, `${key}: the cdf is monotone`);
  }
  const pp = IA.plottingPositions(4);
  ok(pp.join(',') === '0.125,0.375,0.625,0.875', 'plotting positions are (i-0.5)/n', pp.join(','));
}

/* ══════════════════════════════════════════════════════════════════════
   13. SAMPLERS AGREE WITH THEIR OWN DISTRIBUTIONS
   ══════════════════════════════════════════════════════════════════════
   A sampler that quietly disagrees with its own cdf would corrupt every
   bootstrap p-value on the page while leaving the fits looking correct,
   so each one is checked against its cdf by a Kolmogorov-Smirnov test
   with the parameters FIXED -- where the textbook critical value is the
   right one to use, because nothing was estimated.
   ══════════════════════════════════════════════════════════════════════ */
section('13. samplers match their own cdf');
{
  const PS = {
    expo: [2.5], gamma: [3.1, 0.8], erlang: [4, 1.2], weibull: [2.2, 1.6],
    lognormal: [0.4, 0.7], normal: [5, 1.5], uniform: [2, 6],
    loglogistic: [2.2, 3], pearson5: [2.5, 4], pearson6: [2, 6, 3],
    triangular: [0, 3, 8], pert: [0, 3, 8], beta: [1.7, 2.9, 1, 5],
    poisson: [3.7], geometric: [0.22], discreteUniform: [1, 6],
    negBinomial: [0.8, 0.15], binomial: [9, 0.6]
  };
  const M = 20000;
  for (const key of Object.keys(PS)) {
    const d = IA.DISTS[key], p = PS[key];
    const u = IA.MRG32k3a(500 + key.length * 7);
    const y = [];
    for (let i = 0; i < M; i++) y.push(d.sample(u, p));
    y.sort((a, b) => a - b);
    const fixed = { dist: d, p: p, shift: 0, k: d.np };
    const D = IA.ksStat(y, IA.fitCdf(fixed), IA.fitAtom(fixed)).D;
    /* Parameters were NOT estimated here, so the published asymptotic
       critical value genuinely applies. 1.63/sqrt(n) is the 1% point. */
    const crit = 1.63 / Math.sqrt(M);
    ok(D < crit, `${key}: D = ${D.toFixed(5)} < ${crit.toFixed(5)} (1% point, parameters fixed)`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   14. BINS, CHI-SQUARE, AND SQUARE ERROR
   ══════════════════════════════════════════════════════════════════════ */
section('14. binning and the chi-square test');
{
  const u = IA.MRG32k3a(700), x = [];
  for (let i = 0; i < 3000; i++) x.push(IA.DISTS.gamma.sample(u, [2.5, 1.4]));
  const f = IA.fitDist(IA.DISTS.gamma, x, false, false);
  for (const k of [5, 10, 25]) {
    const b = IA.makeBins(x, k);
    const tot = b.counts.reduce((a, c) => a + c, 0);
    ok(tot === x.length, `bins(${k}): every observation lands in exactly one bin`);
    const pr = IA.binProbabilities(f, b.edges);
    close(pr.reduce((a, c) => a + c, 0), 1, 1e-9,
      `bins(${k}): the bin probabilities sum to 1 (the tails are closed)`);
    const chi = IA.chiSquareGOF(x, f, b);
    /* Degrees of freedom follow the pooled GROUPS, not the displayed bins. */
    ok(chi.df === chi.nGroups - 1 - f.k, `bins(${k}): df = groups - 1 - parameters`);
    ok(chi.p > 0.001, `bins(${k}): a correct gamma fit is not rejected (p = ${chi.p.toFixed(4)})`);
    /* The floor is the whole point of pooling, so it is asserted. */
    const low = chi.groups.filter(g => g.exp < chi.minExpected).length;
    ok(low === 0, `bins(${k}): every one of the ${chi.nGroups} pooled groups expects at least ` +
       `${chi.minExpected} (${chi.pooled} bins merged away)`);
    /* Pooling must not lose or invent observations. */
    ok(chi.groups.reduce((a, g) => a + g.obs, 0) === x.length,
       `bins(${k}): pooling conserves the observed counts`);
    close(chi.groups.reduce((a, g) => a + g.exp, 0), x.length, 1e-9,
       `bins(${k}): pooling conserves the expected counts`);
    /* Groups must be contiguous and cover every bin exactly once. */
    let covered = true, next = 0;
    for (const g of chi.groups) { if (g.from !== next) covered = false; next = g.to + 1; }
    ok(covered && next === b.k, `bins(${k}): the groups tile the bins with no gap or overlap`);
  }

  /* A bin count far beyond what the data can support must still produce a
     valid test rather than a shower of empty cells. */
  {
    const b = IA.makeBins(x, 40);
    const chi = IA.chiSquareGOF(x, f, b);
    ok(chi.groups.every(g => g.exp >= chi.minExpected),
       `40 bins pool down to ${chi.nGroups} groups, all at or above ${chi.minExpected}`);
    ok(chi.nGroups < 40, 'and that really is fewer groups than bins');
  }
  /* A sample too small for any valid grouping must say so rather than
     report a p-value nobody should use. */
  {
    const tiny = x.slice(0, 12);
    const ft = IA.fitDist(IA.DISTS.gamma, tiny, false, false);
    const chi = IA.chiSquareGOF(tiny, ft, IA.makeBins(tiny, 10));
    ok(chi.nGroups <= 3, `n = 12 pools all the way down to ${chi.nGroups} groups`);
    ok(chi.df < 1 || chi.groups.every(g => g.exp >= chi.minExpected),
       'and either reports too few degrees of freedom or meets the floor');
  }
  /* poolBins on hand-checkable input. */
  {
    const counts = [1, 1, 20, 1, 1], probs = [0.02, 0.02, 0.9, 0.03, 0.03], n = 100;
    const g = IA.poolBins(counts, probs, n, 5);
    ok(g.length === 2, `hand case: five bins pool into ${g.length} groups`, JSON.stringify(g));
    ok(g[0].from === 0 && g[0].to === 2 && g[0].obs === 22, 'first group is bins 0-2');
    close(g[0].exp, 94, 1e-12, 'first group expects 94');
    ok(g[1].from === 3 && g[1].to === 4 && g[1].obs === 2, 'second group is bins 3-4');
    close(g[1].exp, 6, 1e-12, 'second group expects 6');
  }
  {
    /* A trailing group left short must be merged backwards, not left alone. */
    const g = IA.poolBins([10, 10, 1], [0.5, 0.48, 0.02], 100, 5);
    ok(g.length === 2 && g[1].to === 2 && g[1].obs === 11,
       'a short tail group is merged into its neighbor', JSON.stringify(g));
    ok(g.every(q => q.exp >= 5), 'and every surviving group clears the floor');
  }

  /* Integer data must get bins on the half-integers, so no count sits on
     an edge -- the bug that made a perfect Poisson fit fail chi-square. */
  const ui = IA.MRG32k3a(701), xi = [];
  for (let i = 0; i < 4000; i++) xi.push(IA.DISTS.poisson.sample(ui, [3.6]));
  const bi = IA.makeBins(xi, 10);
  ok(bi.integer === true, 'count data are detected and binned on the half-integers');
  let onEdge = false;
  for (const e of bi.edges) if (Number.isInteger(e)) onEdge = true;
  ok(!onEdge, 'no bin edge falls on a whole number');
  const fi = IA.fitDist(IA.DISTS.poisson, xi, false, false);
  const chii = IA.chiSquareGOF(xi, fi, bi);
  ok(chii.p > 0.01, `a correct Poisson fit is not rejected (p = ${chii.p.toFixed(4)})`);
  ok(chii.groups.every(g => g.exp >= chii.minExpected),
     'the pooled groups clear the expected-count floor on count data too');
  close(IA.binProbabilities(fi, bi.edges).reduce((a, c) => a + c, 0), 1, 1e-9,
    'discrete bin probabilities sum to 1');

  /* The point the UI makes in words, asserted here in code: square error
     is a function of the binning, and the log-likelihood is not. */
  const sq = [], lls = [];
  for (const k of [6, 11, 19, 31]) {
    sq.push(IA.squareError(x, f, IA.makeBins(x, k)));
    lls.push(f.ll);
  }
  ok(new Set(sq.map(v => v.toPrecision(6))).size === sq.length,
     'square error changes with every bin count: ' + sq.map(v => v.toExponential(2)).join(', '));
  ok(new Set(lls).size === 1, 'the log-likelihood does not depend on the binning');

  /* Under a discrete fit, one bin per outcome. Whole numbers get a unit
     bin for every integer from the smallest to the largest, empty ones
     included, and the slider's count is ignored. */
  const pv = IA.makeBins(xi, 4, true);
  ok(pv.perValue && pv.integer && pv.width === 1 && pv.k === Math.max(...xi) - Math.min(...xi) + 1,
     'whole numbers get one unit bin per integer from the minimum to the maximum', `k = ${pv.k}`);
  ok(pv.values.every((v, i) => v === Math.min(...xi) + i) && pv.counts.reduce((a, c) => a + c, 0) === xi.length,
     'each bin names its integer and every observation is counted once');
  ok(pv.counts.every((c, i) => c === xi.filter(v => v === pv.values[i]).length),
     'each integer bin counts exactly the observations equal to it');
  const chipv = IA.chiSquareGOF(xi, fi, pv);
  ok(chipv.p > 0.01 && chipv.groups.every(g => g.exp >= chipv.minExpected),
     `a correct Poisson fit is not rejected on one bin per value (p = ${chipv.p.toFixed(4)})`);
  /* Values that are not whole numbers: one bin per distinct value, its
     edges halfway to the neighbors. */
  const xs = [3.14, 2, 3.14, 2, 2, 6.75, 2, 3.14, 6.75];
  const ps = IA.makeBins(xs, 10, true);
  ok(ps.perValue && !ps.integer && ps.k === 3 && JSON.stringify(ps.values) === '[2,3.14,6.75]',
     'other values get one bin per distinct value', JSON.stringify(ps.values));
  ok(JSON.stringify(ps.counts) === '[4,3,2]', 'and each counts its own value', JSON.stringify(ps.counts));
  ok(ps.edges.length === 4 && ps.edges.every((e, i) => i === 0 || e > ps.edges[i - 1]) &&
     ps.values.every((v, i) => ps.edges[i] < v && v < ps.edges[i + 1]),
     'each value sits strictly inside its own bin', JSON.stringify(ps.edges));
  const fe = IA.fitDist(IA.DISTS.discreteEmpirical, xs, false, false);
  const pe = IA.binProbabilities(fe, ps.edges);
  ok(pe.every((q, i) => Math.abs(q - ps.counts[i] / xs.length) < 1e-12),
     'the empirical (discrete) puts exactly the observed share in each bin', JSON.stringify(pe));
  /* Too many outcomes for a readable bar each, and the ordinary binning
     takes over. */
  const many = Array.from({ length: 400 }, (_, i) => i * 1.5);
  ok(!IA.makeBins(many, 12, true).perValue, 'past 150 distinct values the ordinary bins return');
  const wide = Array.from({ length: 400 }, (_, i) => i);
  const wb = IA.makeBins(wide, 12, true);
  ok(!wb.perValue && wb.integer && wb.k <= 150, 'a wide run of whole numbers is grouped into at most 150 bins', `k = ${wb.k}`);
  ok(!IA.makeBins(xi, 10).perValue && IA.makeBins(xi, 10).k <= 10, 'without the flag, the slider count still sets the bins');
}

/* ══════════════════════════════════════════════════════════════════════
   15. KOLMOGOROV-SMIRNOV AND ANDERSON-DARLING
   ══════════════════════════════════════════════════════════════════════ */
section('15. K-S and A-D statistics');
{
  /* Against a uniform on [0,1] with the sample {0.1, ..., 0.9}: the
     empirical function steps to i/9 at x = i/10, and F(i/10) = i/10, so
     the gap above the step is i/9 - i/10 = i/90, largest at i = 9, and
     the gap below it is i/10 - (i-1)/9 = (10-i)/90, largest at i = 1.
     Both come to 9/90 = 0.1. */
  const x9 = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  const unif = { dist: IA.DISTS.uniform, p: [0, 1], shift: 0, k: 2 };
  const D9 = IA.ksStat(x9, IA.fitCdf(unif), IA.fitAtom(unif)).D;
  close(D9, 0.1, 1e-12, 'D for a hand-worked nine-point sample');

  /* A perfectly regular sample at the (i-0.5)/n points minimizes D at
     1/(2n), which is a second value that can be checked without a table. */
  const n = 50, xr = [];
  for (let i = 0; i < n; i++) xr.push((i + 0.5) / n);
  close(IA.ksStat(xr, IA.fitCdf(unif), IA.fitAtom(unif)).D, 1 / (2 * n), 1e-12,
    'D is 1/(2n) for a perfectly regular sample');
  /* And A-squared is at its floor there too; the published minimum for
     the (i-0.5)/n configuration follows from the definition. */
  let sA = 0;
  for (let i = 0; i < n; i++)
    sA += (2 * (i + 1) - 1) * (Math.log(xr[i]) + Math.log(1 - xr[n - 1 - i]));
  close(IA.adStat(xr, IA.fitCdf(unif)), -n - sA / n, 1e-12, 'A-squared matches its own definition');

  /* Ties must not inflate D. Rounding a sample changes D a little, but
     an implementation that walked tied values one at a time would inflate
     it by roughly the weight of the largest tied run. */
  const u = IA.MRG32k3a(800), raw = [];
  for (let i = 0; i < 2000; i++) raw.push(IA.DISTS.expo.sample(u, [1]));
  const rounded = raw.map(v => Math.round(v * 10) / 10).sort((a, b) => a - b);
  const ef = { dist: IA.DISTS.expo, p: [1], shift: 0, k: 1 };
  const Dr = IA.ksStat(rounded, IA.fitCdf(ef), IA.fitAtom(ef)).D;
  const su = IA.summarize(rounded);
  ok(Dr < 0.06, `rounded data (${su.nUnique} distinct of ${su.n}): D = ${Dr.toFixed(5)} stays small`);

  /* For a discrete fit the comparison just below an atom must use the cdf
     just below it. Without that correction D is roughly the largest
     single-point probability -- about 0.2 for this Poisson -- whatever
     the fit is doing. */
  const up = IA.MRG32k3a(801), xp = [];
  for (let i = 0; i < 3000; i++) xp.push(IA.DISTS.poisson.sample(up, [3.4]));
  xp.sort((a, b) => a - b);
  const pf = { dist: IA.DISTS.poisson, p: [3.4], shift: 0, k: 1 };
  const Dp = IA.ksStat(xp, IA.fitCdf(pf), IA.fitAtom(pf)).D;
  const Dnaive = IA.ksStat(xp, IA.fitCdf(pf), null).D;
  ok(Dp < 0.03, `Poisson, atom-aware: D = ${Dp.toFixed(5)}`);
  ok(Dnaive > 0.15,
     `and the naive version really would have reported D = ${Dnaive.toFixed(5)} on the same perfect fit`);
}

/* ══════════════════════════════════════════════════════════════════════
   15b. THE CLASSICAL P-VALUES, FOR A FULLY SPECIFIED NULL
   ══════════════════════════════════════════════════════════════════════
   These are the p-values the page prints in its "from the table" column.
   Two things have to be true of them: they must reproduce the published
   tables they stand in for, and -- the point the page makes in words --
   they must be correctly calibrated when nothing was estimated and
   badly calibrated when something was.
   ══════════════════════════════════════════════════════════════════════ */
/* The empirical (discrete) matches its own sample's steps exactly, and
   the rounding left in the summed shares is no gap at all. */
section('15a. K-S D of a model that matches the steps');
{
  const xs = [3.14, 2, 3.14, 2, 2, 2, 2, 3.14, 6.75, 6.75, 2, 2, 2, 3.14, 3.14, 3.14, 3.14, 6.75, 6.75,
              3.14, 3.14, 2, 2, 2, 2, 2, 2, 3.14, 6.75].sort((a, b) => a - b);
  const fe = IA.fitDist(IA.DISTS.discreteEmpirical, xs, false, false);
  const ks = IA.ksStat(xs, IA.fitCdf(fe), IA.fitAtom(fe));
  ok(ks.D === 0, 'D is exactly 0 for the empirical (discrete) against its own data', `D = ${ks.D}`);
}

section('15b. classical K-S and A-D p-values');
{
  /* Feeding the published 5% critical value back in must return 0.05. */
  for (const n of [10, 30, 60, 200, 1000]) {
    close(IA.ksPvalueClassical(IA.ksTableCritical(n), n), 0.05, 2e-3,
      `K-S: the published 5% critical value at n = ${n} returns p = 0.05`);
  }
  /* And the A-D percentage points of D'Agostino & Stephens (1986) Table 4.2. */
  for (const alpha of Object.keys(IA.AD_TABLE)) {
    const z = IA.AD_TABLE[alpha];
    close(IA.adPvalueClassical(z, 1000), Number(alpha), 3e-2,
      `A-D: the published ${alpha} point A^2 = ${z} returns p = ${alpha}`);
  }
  /* Monotone and bounded. */
  let mono = true, prev = 2;
  for (let d = 0.01; d < 0.9; d += 0.01) {
    const q = IA.ksPvalueClassical(d, 100);
    if (q > prev + 1e-12 || q < 0 || q > 1) mono = false;
    prev = q;
  }
  ok(mono, 'K-S p-value decreases monotonically in D and stays inside [0,1]');
  mono = true; prev = 2;
  for (let z = 0.1; z < 12; z += 0.1) {
    const q = IA.adPvalueClassical(z, 100);
    if (q > prev + 1e-9 || q < 0 || q > 1) mono = false;
    prev = q;
  }
  ok(mono, 'A-D p-value decreases monotonically in A^2 and stays inside [0,1]');

  /* Calibration, which is what the page's explanation actually claims.
     With the parameters FIXED in advance, both p-values must be uniform,
     so each should fall below 0.05 about 5% of the time. */
  {
    const R = 3000, n = 40, truth = [2.4, 1.3];
    const fixed = { dist: IA.DISTS.gamma, p: truth, shift: 0, k: 2 };
    const F = IA.fitCdf(fixed), atom = IA.fitAtom(fixed);
    let rejD = 0, rejA = 0;
    for (let rep = 0; rep < R; rep++) {
      const u = IA.MRG32k3a(310000 + rep);
      const x = [];
      for (let i = 0; i < n; i++) x.push(IA.DISTS.gamma.sample(u, truth));
      x.sort((a, b) => a - b);
      if (IA.ksPvalueClassical(IA.ksStat(x, F, atom).D, n) < 0.05) rejD++;
      if (IA.adPvalueClassical(IA.adStat(x, F), n) < 0.05) rejA++;
    }
    const se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se;
    ok(Math.abs(rejD / R - 0.05) < band,
      `K-S table p-value, parameters FIXED: rejects ${(100 * rejD / R).toFixed(2)}% (nominal 5%, +/-${(100 * band).toFixed(2)}%)`);
    ok(Math.abs(rejA / R - 0.05) < band,
      `A-D table p-value, parameters FIXED: rejects ${(100 * rejA / R).toFixed(2)}% (nominal 5%, +/-${(100 * band).toFixed(2)}%)`);
  }

  /* Now the same measurement with the parameters ESTIMATED from each
     sample, which is what the page's readers will actually be doing.
     The claim is that the table p-value is then far too LARGE -- the test
     is too permissive, not too strict. This is the assertion the whole
     "why your textbook table does not apply" note rests on, so it is
     stated as a bound in the direction the note claims. */
  {
    const R = 1500, n = 40;
    let rejD = 0, rejA = 0, used = 0;
    for (let rep = 0; rep < R; rep++) {
      const u = IA.MRG32k3a(320000 + rep);
      const x = [];
      for (let i = 0; i < n; i++) x.push(IA.DISTS.gamma.sample(u, [2.4, 1.3]));
      x.sort((a, b) => a - b);
      const f = IA.fitDist(IA.DISTS.gamma, x, false, false);
      if (!f.ok) continue;
      used++;
      const F2 = IA.fitCdf(f);
      if (IA.ksPvalueClassical(IA.ksStat(x, F2, IA.fitAtom(f)).D, n) < 0.05) rejD++;
      if (IA.adPvalueClassical(IA.adStat(x, F2), n) < 0.05) rejA++;
    }
    const rD = rejD / used, rA = rejA / used;
    ok(rD < 0.01,
      `K-S table p-value, parameters ESTIMATED: rejects only ${(100 * rD).toFixed(2)}% where 5% is nominal ` +
      `-- too permissive, exactly as the page says`);
    ok(rA < 0.02,
      `A-D table p-value, parameters ESTIMATED: rejects only ${(100 * rA).toFixed(2)}% where 5% is nominal`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   15c. THE DATA GENERATOR
   ══════════════════════════════════════════════════════════════════════ */
section('15c. generating data from typed parameters');
{
  /* Every offered distribution must generate, and the fit must find its
     way back to the parameters that produced the sample. */
  const N = 20000, gen = await pending.genRefit;
  for (let gi = 0; gi < IA.GEN_KEYS.length; gi++) {
    const key = IA.GEN_KEYS[gi], g = gen[gi];
    if (!g.genOk) { ok(false, `${key}: generates`, g.msg); continue; }
    if (!g.fitOk) { ok(false, `${key}: the generated sample refits`, g.msg); continue; }
    /* Endpoint parameters of the beta are not estimated, so only the
       parameters the fit owns are compared (the job does the comparing). */
    const worst = g.worst;
    /* The beta gets a wider band, and the reason is the convention rather
       than the solver: its interval is read off the data range, which for
       shapes above 1 is narrower than the true support, and the shapes
       absorb the difference. Section 11 checks the solver itself against
       the likelihood equations it is supposed to satisfy; what matters
       here is that the fitted curve still describes the sample. */
    const tol = key === 'beta' ? 0.25 : 0.12;
    ok(worst < tol, `${key}: generate then refit recovers the parameters (worst ${(100 * worst).toFixed(2)}%, band ${(100 * tol).toFixed(0)}%)`);
    if (key === 'beta')
      ok(g.D < 0.02, `beta: and the fitted curve still tracks the sample, D = ${g.D.toFixed(5)}`);
  }

  /* The shift must survive the round trip too. */
  {
    /* A Weibull(3, 1.6) shifted by 2.5, 40,000 draws, refitted with the
       shift on (job shiftRoundTrip). */
    const f = await pending.shiftRoundTrip;
    ok(f.ok && Math.abs(f.shift - 2.5) < 0.05,
      `shifted generation: gamma-hat = ${f.ok ? f.shift.toFixed(4) : '?'} against a true 2.5`);
    ok(f.ok && Math.abs(f.shape - 1.6) / 1.6 < 0.08,
      `shifted generation: shape ${f.ok ? f.shape.toFixed(4) : '?'} against a true 1.6`);
  }

  /* Reproducibility from the seed, which is what the seed box promises. */
  {
    const a = IA.generateSample('gamma', [2, 1.5], 0, 500, 99, 2);
    const b = IA.generateSample('gamma', [2, 1.5], 0, 500, 99, 2);
    const c = IA.generateSample('gamma', [2, 1.5], 0, 500, 100, 2);
    ok(a.values.join(',') === b.values.join(','), 'the same seed generates the same sample');
    ok(a.values.join(',') !== c.values.join(','), 'a different seed generates a different sample');
  }

  /* Rounding must actually round, and must create the ties the page warns
     about. */
  {
    const full = IA.generateSample('gamma', [2, 1.5], 0, 2000, 9, null);
    const one = IA.generateSample('gamma', [2, 1.5], 0, 2000, 9, 1);
    const uf = IA.summarize(full.values).nUnique, uo = IA.summarize(one.values).nUnique;
    ok(uf === 2000, `full precision leaves ${uf} distinct values in 2000`);
    ok(uo < 200, `rounding to one decimal leaves only ${uo} distinct values`);
    ok(one.values.every(v => Math.abs(v * 10 - Math.round(v * 10)) < 1e-9),
      'every rounded value really has one decimal place');
  }

  /* Validation must catch what the fits cannot survive. */
  const bad = [
    ['uniform', [10, 2], 'b must be greater than a'],
    ['triangular', [5, 1, 10], 'm must be greater than a'],
    ['erlang', [2.5, 1], 'k must be a whole number'],
    ['geometric', [1.4], 'p must be at most 1'],
    ['gamma', [-1, 2], 'a negative shape is refused'],
    ['normal', [0, 0], 'a zero standard deviation is refused'],
    ['poisson', [1e7], 'a Poisson mean beyond the accurate range is refused'],
    ['negBinomial', [0, 0.5], 'a negative binomial r of zero is refused'],
    ['binomial', [7.5, 0.3], 'a binomial n must be a whole number'],
    ['binomial', [10, 1.2], 'a binomial p must be at most 1']
  ];
  for (const [key, p, why] of bad) {
    ok(IA.validateGenParams(key, p) !== null, `rejected: ${why}`, 'validator returned null');
  }
  ok(IA.validateGenParams('gamma', [2, 1.5]) === null, 'and sensible parameters are accepted');
  ok(!IA.generateSample('gamma', [2, 1.5], 0, 1, 5, null).ok, 'a sample size of 1 is refused');

  /* Every generatable distribution has a spec entry, and vice versa. */
  ok(IA.GEN_KEYS.every(k => IA.GEN_SPEC[k] && IA.DISTS[k]),
     'every generatable key has both a spec and a distribution');
  ok(Object.keys(IA.GEN_SPEC).length === IA.GEN_KEYS.length,
     'the spec table and the offered list agree');
  for (const k of IA.GEN_KEYS) {
    ok(IA.GEN_SPEC[k].length === IA.DISTS[k].params.length,
       `${k}: the generator asks for exactly the parameters the fit reports`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   15d. THE JOHNSON SYSTEM
   ══════════════════════════════════════════════════════════════════════
   Generate-only by design: it exists so that a reader can make data that
   no fitting candidate can match exactly. What has to be true is that it
   generates correctly, that its closed forms agree with each other, and
   that it stays off the fitting menu.
   ══════════════════════════════════════════════════════════════════════ */
section('15d. Johnson S_B and S_U');
{
  for (const key of ['johnsonSB', 'johnsonSU']) {
    const d = IA.DISTS[key], p = IA.GEN_SPEC[key].map(q => q.def);
    ok(d.optIn === true, `${key}: is marked opt-in (fitted only on request)`);
    ok(!IA.CONTINUOUS_KEYS.includes(key) && !IA.DISCRETE_KEYS.includes(key),
       `${key}: is NOT on the default fitting menu`);
    ok(IA.JOHNSON_KEYS.includes(key) && IA.GEN_KEYS.includes(key),
       `${key}: IS on the opt-in list and on the generator menu`);
    ok(d.fit([1, 1, 1]).ok === false, `${key}: fit refuses a constant sample, with a reason`);
    ok(!d.orderStat, `${key}: every parameter is a regular one (both ends are estimated, not read off the range)`);

    /* Closed forms must agree with each other. */
    let worst = 0;
    for (const u of [1e-5, 0.01, 0.25, 0.5, 0.75, 0.99, 0.99999]) {
      worst = Math.max(worst, Math.abs(d.cdf(d.quantile(u, p), p) - u) / u);
    }
    ok(worst < 1e-10, `${key}: F(F^-1(u)) = u (worst ${worst.toExponential(2)})`);
    /* And the pdf must integrate to the cdf. */
    const lo = d.quantile(1e-5, p), hi = d.quantile(0.99999, p);
    const M = 40000, h = (hi - lo) / M;
    let acc = 0;
    for (let m = 0; m < M; m++) acc += d.pdf(lo + (m + 0.5) * h, p) * h;
    close(acc, d.cdf(hi, p) - d.cdf(lo, p), 5e-4, `${key}: the pdf integrates to the cdf`);

    /* The sampler must match its own cdf. Parameters are fixed, so the
       published critical value applies. */
    const u01 = IA.MRG32k3a(6100 + key.length);
    const y = [];
    for (let i = 0; i < 20000; i++) y.push(d.sample(u01, p));
    y.sort((a, b) => a - b);
    const fixed = { dist: d, p, shift: 0, k: 4 };
    const D = IA.ksStat(y, IA.fitCdf(fixed), IA.fitAtom(fixed)).D;
    ok(D < 1.63 / Math.sqrt(20000), `${key}: sampler matches its cdf, D = ${D.toFixed(5)}`);
  }
  /* S_B is bounded by construction; S_U is not, and a large sample from
     it must actually stray below zero at the shipped defaults -- that is
     the property the page tells the reader to expect. */
  {
    const p = IA.GEN_SPEC.johnsonSB.map(q => q.def);
    const g = IA.generateSample('johnsonSB', p, 0, 50000, 11, null);
    const s2 = IA.summarize(g.values);
    ok(s2.min > p[2] && s2.max < p[2] + p[3],
       `S_B stays strictly inside (${p[2]}, ${p[2] + p[3]}): [${s2.min.toFixed(4)}, ${s2.max.toFixed(4)}]`);
  }
  {
    const p = IA.GEN_SPEC.johnsonSU.map(q => q.def);
    const g = IA.generateSample('johnsonSU', p, 0, 50000, 12, null);
    const neg = g.values.filter(v => v < 0).length;
    ok(neg > 0 && neg < 200,
       `S_U at the shipped defaults produces ${neg} negative values in 50,000 — rare, but real`);
    const f = IA.fitDist(IA.DISTS.gamma, g.values, false, false);
    ok(f.ok === false, 'and a gamma consequently refuses the raw sample');
    const fs = IA.fitDist(IA.DISTS.gamma, g.values, true, false);
    ok(fs.ok === true, 'while the same gamma fits once the location shift is on');
  }
  /* The limits. On normal data both members run toward the normal and
     say so; on lognormal data toward the lognormal. The log-likelihood
     of each limiting fit must sit within a few units of the limit's own. */
  {
    const draw = (key, p, n, seed) => { const u = IA.MRG32k3a(seed), x = []; for (let i = 0; i < n; i++) x.push(IA.DISTS[key].sample(u, p)); return x; };
    const xn = draw('normal', [12.5, 3.1], 4000, 6201), xl = draw('lognormal', [1.15, 0.62], 4000, 6202);
    const lln = IA.fitDist(IA.DISTS.normal, xn, false, false).ll, lll = IA.fitDist(IA.DISTS.lognormal, xl, false, false).ll;
    /* The page annotates such a row either way: the fit reports the limit it
       ran toward, or, where the search stalled short of it on the flat
       ridge, the row note's likelihood-ratio comparison (two degrees of
       freedom, 5.99) says the limit's own row fits about as well. */
    const noted = (f, ref, name) => f.edge === name || 2 * (f.ll - ref) < 5.991;
    const how = (f, ref, name) => f.edge ? 'reports its ' + f.edge + ' limit'
      : 'the row note says the ' + name + ' fits about as well (twice the gap is ' + (2 * (f.ll - ref)).toFixed(2) + ')';
    for (const key of ['johnsonSB', 'johnsonSU']) {
      const fn = IA.fitDist(IA.DISTS[key], xn, false, false), fl = IA.fitDist(IA.DISTS[key], xl, false, false);
      ok(fn.ok && Math.abs(fn.ll - lln) < 3, `${key} on normal data: log-likelihood ${fn.ll.toFixed(2)} within 3 of the normal's ${lln.toFixed(2)}`);
      ok(fn.ok && noted(fn, lln, 'normal'), `${key} on normal data: ${how(fn, lln, 'normal')}`);
      ok(fl.ok && Math.abs(fl.ll - lll) < 3, `${key} on lognormal data: log-likelihood ${fl.ll.toFixed(2)} within 3 of the lognormal's ${lll.toFixed(2)}`);
      ok(fl.ok && noted(fl, lll, 'lognormal'), `${key} on lognormal data: ${how(fl, lll, 'lognormal')}`);
    }
    /* The bootstrap refits start from the parent fit and must agree with
       the full search to well within sampling noise. */
    const xs = draw('johnsonSU', [-1, 2, 1.5, 0.9], 400, 6203);
    const full = IA.fitDist(IA.DISTS.johnsonSU, xs, false, false);
    const F = IA.fitCdf(full), sorted = xs.slice().sort((a, b) => a - b);
    const oD = IA.ksStat(sorted, F, IA.fitAtom(full)).D, oA = IA.adStat(sorted, F);
    const run = IA.bootstrapRun(full, 400, 100, 6204, false, oD, oA); run.step(100);
    const res = run.result();
    ok(res.used >= 95, `johnsonSU: the bootstrap refits ${res.used} of 100 resamples from the parent fit's parameters`);
    ok(res.pD > 0.05 && res.pA > 0.05, `johnsonSU: the bootstrap does not reject its own sample (p_D = ${res.pD.toFixed(3)}, p_A = ${res.pA.toFixed(3)})`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   15e. HOLDING PARAMETERS
   ══════════════════════════════════════════════════════════════════════
   Holding every parameter is the control condition for everything the
   page claims about estimated parameters: with nothing estimated, the
   published table is the correct reference, and the bootstrap must agree
   with it. That is asserted here rather than asserted in prose.
   ══════════════════════════════════════════════════════════════════════ */
section('15e. holding parameters fixed');
{
  const truth = [2.5, 1.4], n = 250;
  const u = IA.MRG32k3a(31);
  const x = [];
  for (let i = 0; i < n; i++) x.push(IA.DISTS.gamma.sample(u, truth));
  x.sort((a, b) => a - b);
  const G = IA.DISTS.gamma;

  /* k must fall by one for each parameter held. */
  const cases = [[null, 2], [[2.5, null], 1], [[null, 1.4], 1], [[2.5, 1.4], 0]];
  for (const [fixed, wantK] of cases) {
    const f = IA.fitDist(G, x, false, false, fixed);
    ok(f.ok && f.k === wantK,
      `holds ${JSON.stringify(fixed)}: k = ${f.ok ? f.k : '?'} (expected ${wantK})`);
    if (fixed) {
      for (let j = 0; j < fixed.length; j++) {
        if (fixed[j] === null) continue;
        close(f.p[j], fixed[j], 1e-12, `  and parameter ${j} really is held at ${fixed[j]}`);
      }
    }
  }
  /* A held value must not be silently improved on. */
  {
    const f = IA.fitDist(G, x, false, false, [1.0, null]);
    ok(f.ok && f.p[0] === 1.0, 'a deliberately wrong held shape stays wrong');
    const free = IA.fitDist(G, x, false, false, null);
    ok(f.ll < free.ll, 'and it scores worse than the unconstrained fit, as it must');
  }
  /* Partially held fits must still be maxima over the free parameters. */
  {
    const f = IA.fitDist(G, x, false, false, [2.5, null]);
    let beaten = false;
    for (const bump of [0.97, 1.03]) {
      if (G.loglik(x, [2.5, f.p[1] * bump]) > f.ll + 1e-7) beaten = true;
    }
    ok(!beaten, 'with the shape held, the free scale is still at its maximum');
  }

  /* THE CONTROL CONDITION. With everything held, the bootstrap null and
     the classical null are the same distribution, so the two p-values
     must agree -- and with nothing held they must not. */
  {
    /* Each case fits this sample under its holds and runs a 3,000-resample
       bootstrap (job holdControl). */
    const held = await pending.holdHeld;
    ok(Math.abs(held.tab - held.boot) < 0.03,
      `all held: table p = ${held.tab.toFixed(4)} and bootstrap p = ${held.boot.toFixed(4)} agree`);
    ok(Math.abs(held.critT - held.critB) / held.critT < 0.06,
      `all held: table critical value ${held.critT.toFixed(4)} and bootstrap ${held.critB.toFixed(4)} agree`);
    const free = await pending.holdFree;
    ok(free.critB < held.critB * 0.85,
      `and with nothing held the bootstrap critical value drops to ${free.critB.toFixed(4)}, ` +
      `well below the ${held.critB.toFixed(4)} that applies when nothing was estimated`);
  }

  /* A held location shift costs no parameter and is honored exactly. */
  {
    const us = IA.MRG32k3a(88), xs = [];
    for (let i = 0; i < 400; i++) xs.push(2.0 + IA.DISTS.expo.sample(us, [1.5]));
    xs.sort((a, b) => a - b);
    const est = IA.fitDist(IA.DISTS.expo, xs, true, false, null, null);
    const heldS = IA.fitDist(IA.DISTS.expo, xs, true, false, null, 2.0);
    ok(est.ok && est.k === 2, `shift estimated: k = ${est.ok ? est.k : '?'} (expected 2)`);
    ok(heldS.ok && heldS.shift === 2.0 && heldS.k === 1,
      `shift held at 2.0: shift = ${heldS.ok ? heldS.shift : '?'}, k = ${heldS.ok ? heldS.k : '?'} (expected 1)`);
    close(heldS.p[0], IA.summarize(xs).mean - 2.0, 1e-9,
      'and the remaining mean is the sample mean of the shifted data');
    /* An impossible held shift must be refused, not silently absorbed. */
    const bad = IA.fitDist(IA.DISTS.expo, xs, true, false, null, 99);
    ok(!bad.ok, 'a shift above the data is refused');
  }
}

/* ══════════════════════════════════════════════════════════════════════
   15f. THE MIRROR IMAGE, c - X
   ══════════════════════════════════════════════════════════════════════
   A mirrored fit is the shifted fit run on -x, read back with c = -gamma.
   A flip has a Jacobian of 1, and both K-S and A-D are unchanged when the
   data and the model are flipped together, and so every number the page
   reports for a mirrored fit must equal the shifted fit's on -x. */
section('15f. the mirror image, c - X');
{
  const u = IA.MRG32k3a(1501), truth = [3, 1.5], c0 = 20, x = [];
  for (let i = 0; i < 8000; i++) x.push(c0 - IA.DISTS.gamma.sample(u, truth));
  const neg = x.map(v => -v);
  const xs = x.slice().sort((a, b) => a - b), ns = neg.slice().sort((a, b) => a - b);

  const fg = IA.fitDist(IA.DISTS.gamma, x, false, false, null, null, true);
  ok(fg.ok && fg.reflect === true, 'gamma: the mirrored fit succeeds and is marked mirrored');
  ok(Math.abs(fg.shift - c0) / c0 < 0.005 && Math.abs(fg.p[0] - 3) / 3 < 0.06 && Math.abs(fg.p[1] - 1.5) / 1.5 < 0.06,
     `gamma: recovers c = ${fg.shift.toPrecision(5)} (true 20), shape ${fg.p[0].toPrecision(4)} (3), ` +
     `scale ${fg.p[1].toPrecision(4)} (1.5)`);
  ok(fg.k === 3, 'gamma: c counts as a third parameter');

  const mir = await pending.mirror;
  for (let mi = 0; mi < IA.CONTINUOUS_KEYS.length; mi++) {
    const key = IA.CONTINUOUS_KEYS[mi], m = mir[mi];
    if (!m.shiftable) {
      ok(m.unchanged, `${key}: does not start at zero, and so the mirror image leaves its fit unchanged`);
      continue;
    }
    close(m.llM, m.llS, 1e-12, `${key}: mirrored log-likelihood equals the shifted fit's on -x`);
    close(m.Dm, m.Ds, 1e-9, `${key}: K-S D is the same either way`);
    close(m.Am, m.As, 1e-7, `${key}: A-D is the same either way`);
  }

  /* The mirrored model's own functions agree with one another. */
  const F = IA.fitCdf(fg), Q = IA.fitQuantile(fg), f = IA.fitPdf(fg);
  let worst = 0;
  for (const q of [1e-4, 0.01, 0.3, 0.5, 0.9, 0.999]) worst = Math.max(worst, Math.abs(F(Q(q)) - q) / Math.min(q, 1 - q));
  ok(worst < 1e-8, `mirrored gamma: F(Q(u)) = u (worst ${worst.toExponential(2)})`);
  {
    const a = Q(0.001), b = Q(0.999), M = 20000, h = (b - a) / M;
    let acc = 0;
    for (let m = 0; m < M; m++) acc += f(a + (m + 0.5) * h) * h;
    close(acc, F(b) - F(a), 2e-4, 'mirrored gamma: the pdf integrates to the cdf');
  }
  ok(IA.fitLo(fg) === -Infinity && F(fg.shift) === 1, 'mirrored gamma: no left end, and all the mass lies below c');
  {
    const s2 = IA.fitSampler(fg, IA.MRG32k3a(1502)), y = [];
    for (let i = 0; i < 20000; i++) y.push(s2());
    y.sort((a, b) => a - b);
    const D = IA.ksStat(y, F, IA.fitAtom(fg)).D;
    ok(D < 1.63 / Math.sqrt(y.length), `mirrored gamma: the sampler matches its own cdf, D = ${D.toFixed(5)}`);
  }

  /* Holding c. */
  const fh = IA.fitDist(IA.DISTS.gamma, x, false, false, null, 20.5, true);
  ok(fh.ok && fh.shift === 20.5 && fh.shiftHeld && fh.k === 2, 'held c: used as given, and costs no parameter');
  const fb = IA.fitDist(IA.DISTS.gamma, x, false, false, null, Math.max(...x) - 1, true);
  ok(!fb.ok && /largest observation/.test(fb.msg), 'held c below the largest observation is refused with a reason');

  /* rankAll passes the flag through, and on mirrored data the mirrored
     gamma beats every unmirrored candidate. */
  /* The first 2,000 of these values, ranked with the mirror image on (job
     mirrorRank). */
  const best = await pending.mirrorRank;
  ok(best === 'gamma' || best === 'erlang', `rankAll with the mirror image: best by AIC is ${best}`);

  /* Exports and scripts. */
  const ex = IA.expressions(fg);
  ok(['arena', 'simio', 'anylogic', 'r', 'matlab'].every(t => ex[t].startsWith(IA.num(fg.shift) + ' - (')),
     'every tool but Python writes the mirror as c - (expression)');
  ok(ex.python.endsWith('.rvs(size=n)') && ex.python.startsWith(IA.num(fg.shift) + ' - '),
     'Python subtracts n draws from c');
  const sc = IA.reproScripts(fg, x.slice(0, 100), 1, 50);
  ok(sc.r.startsWith('# This page fitted the mirror image') && sc.matlab.startsWith('% This page fitted the mirror image'),
     'the R and MATLAB scripts say first that they refit y = c - x');
  ok(sc.python.includes('K = len(D_ARGS)       # loc is pinned at 0 on y = c - x, but c was estimated'),
     'the Python script counts the estimated c in its AIC');

  /* The bootstrap refits mirrored. A mirrored resample is exactly the
     negative of the shifted fit's resample on -x (the same uniforms, with
     c = -gamma), and K-S and A-D are unchanged by the flip, and so the two
     bootstraps must return identical p-values, not merely similar ones. */
  {
    /* 60 values of 20 minus a Weibull(3, 1.6): the mirrored fit's
       bootstrap and the shifted fit's on their negatives, 200 resamples
       each with the same seed (job mirrorBoot). */
    const rm = await pending.mirrorBootM, rs = await pending.mirrorBootS;
    close(rm.pD, rs.pD, 1e-12, `mirrored Weibull: bootstrap K-S p = ${rm.pD.toFixed(4)}, identical to the shifted fit's on -x`);
    close(rm.pA, rs.pA, 1e-12, `mirrored Weibull: bootstrap A-D p = ${rm.pA.toFixed(4)}, identical to the shifted fit's on -x`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   15g. THE CHI-SQUARE DEGREES OF FREEDOM
   ══════════════════════════════════════════════════════════════════════
   The page counts only REGULAR parameters against the chi-square degrees
   of freedom, on the grounds that an extreme order statistic converges
   too fast to absorb any. That is a claim about the size of the test, so
   it is measured: under a true null, a correctly specified df gives a
   p-value that rejects about 5% of the time. Both conventions are run,
   and the numbers are printed either way.
   ══════════════════════════════════════════════════════════════════════ */
section('15g. chi-square degrees of freedom');
{
  /* Order-statistic parameters are identified, and only those. */
  ok(IA.DISTS.uniform.orderStat.join(',') === '0,1', 'uniform: both endpoints are order statistics');
  ok(IA.DISTS.beta.orderStat.join(',') === '2,3', 'beta: L and U are order statistics');
  ok(IA.DISTS.gamma.orderStat === undefined, 'gamma: no order-statistic parameters');
  ok(IA.DISTS.triangular.orderStat === undefined,
     'triangular: its endpoints are found by search, not read off the data, so they are regular');

  const u0 = IA.MRG32k3a(4), x0 = [];
  for (let i = 0; i < 400; i++) x0.push(IA.DISTS.gamma.sample(u0, [2.5, 1.4]));
  const b0 = IA.makeBins(x0, 10);
  {
    const f = IA.fitDist(IA.DISTS.uniform, x0, false, false);
    const c = IA.chiSquareGOF(x0, f, b0);
    ok(f.k === 2 && c.kChi === 0,
      `uniform: k = ${f.k} for AIC and BIC, but kChi = ${c.kChi} for the chi-square df`);
  }
  {
    const f = IA.fitDist(IA.DISTS.beta, x0, false, false);
    const c = IA.chiSquareGOF(x0, f, b0);
    ok(f.k === 4 && c.kChi === 2, `beta: k = ${f.k}, kChi = ${c.kChi}`);
  }
  {
    const f = IA.fitDist(IA.DISTS.expo, x0, true, false);
    const c = IA.chiSquareGOF(x0, f, b0);
    ok(f.atBound === true, 'shifted exponential: the shift is at the boundary');
    ok(f.k === 2 && c.kChi === 1,
      `shifted exponential: k = ${f.k} but kChi = ${c.kChi}, since the shift is an order statistic`);
  }
  {
    const f = IA.fitDist(IA.DISTS.gamma, x0, false, false, [2.5, null]);
    const c = IA.chiSquareGOF(x0, f, b0);
    ok(c.kChi === 1, `a held parameter is not estimated, so kChi drops to ${c.kChi}`);
  }
  {
    const xs = x0.map(v => v + 5);
    const f = IA.fitDist(IA.DISTS.gamma, xs, true, false);
    const c = IA.chiSquareGOF(xs, f, IA.makeBins(xs, 10));
    ok(!f.atBound && f.k === 3 && c.kChi === 2,
      `shifted gamma: the shift lands inside the range, k = ${f.k}, and kChi = ${c.kChi} leaves it out`);
  }

  /* An estimated shift, inside the range or not, is left out of the df.
     Correct shifted gammas, n = 100 in 8 bins (job chiShift); subtracting
     the shift is measured beside it. */
  {
    const { rejPage, rejSub, used } = await pending.chiShift;
    const rP = rejPage / used, rS = rejSub / used, se = Math.sqrt(0.05 * 0.95 / used);
    ok(Math.abs(rP - 0.05) < 4 * se + 0.01,
      `shifted gamma: the table chi-square rejects ${(100 * rP).toFixed(1)}% of correct fits (nominal 5%, ${used} reps)`);
    ok(rS > rP + 0.03,
      `and subtracting the shift as well would reject ${(100 * rS).toFixed(1)}%`);
  }

  /* The measurement. Uniform data, uniform fit: the endpoints are order
     statistics, so the page's convention subtracts nothing and the naive
     one subtracts two. */
  {
    /* 1200 replications of n = 200 in 8 bins, each statistic also set
       against the naive df that subtracts all of k (job chiDf). */
    const { rejPage, rejNaive, used } = await pending.chiDf;
    const rP = rejPage / used, rN = rejNaive / used;
    const se = Math.sqrt(0.05 * 0.95 / used);
    console.log(C.d(`  uniform fit, ${used} replications: this page's df rejects ` +
      `${(100 * rP).toFixed(2)}%, subtracting all of k rejects ${(100 * rN).toFixed(2)}%, nominal 5%`));
    ok(Math.abs(rP - 0.05) < 4 * se + 0.01,
      `order-statistic df is calibrated: rejects ${(100 * rP).toFixed(2)}% (nominal 5%)`);
    ok(rN > rP,
      `and subtracting the endpoints too rejects more often (${(100 * rN).toFixed(2)}%), as the ` +
      `super-efficiency argument predicts`);
  }

  /* And the bootstrap chi-square must be calibrated whatever the df
     convention, because it uses none. */
  {
    /* 250 replications of n = 150 in 8 bins, 300 resamples each (job
       chiBoot). */
    const { rej, used } = await pending.chiBoot;
    const rate = rej / used, se = Math.sqrt(0.05 * 0.95 / used);
    ok(Math.abs(rate - 0.05) < 4 * se + 0.015,
      `bootstrap chi-square rejects ${(100 * rate).toFixed(1)}% of the time (nominal 5%, ${used} reps)`);
  }
}

section('15h. the negative binomial and the binomial');
{
  const NB = IA.DISTS.negBinomial, BN = IA.DISTS.binomial;
  /* The injury counts of a textbook exercise: 100 months, mean 1.2,
     variance 1.78. R's MASS::fitdistr gives size 2.457647 and a
     log-likelihood of -149.0134 (SciPy agrees). */
  const tab = [[0, 38], [1, 30], [2, 15], [3, 13], [4, 1], [5, 1], [6, 2]];
  const x = [];
  for (const [v, c] of tab) for (let i = 0; i < c; i++) x.push(v);
  const f = IA.fitDist(NB, x, false, false);
  close(f.p[0], 2.457647, 2e-6, 'negative binomial r against R\'s fitdistr');
  close(f.p[1], 2.457647 / (2.457647 + 1.2), 2e-6, 'and p = r/(r + mean)');
  close(f.ll, -149.0134, 1e-6, 'and the log-likelihood');
  ok(!f.edge, 'overdispersed counts give an interior fit, not the Poisson limit');
  const bins = IA.makeBins(x, null, true), c = IA.chiSquareGOF(x, f, bins);
  ok(c.kChi === 2 && c.df === c.nGroups - 3, `both negative binomial parameters are regular: df = ${c.df}`);

  /* r held at 1 is the geometric, to the last digit. */
  const f1 = IA.fitDist(NB, x, false, false, [1, null]), fg = IA.fitDist(IA.DISTS.geometric, x, false, false);
  close(f1.p[1], fg.p[0], 1e-14, 'r held at 1: p is the geometric\'s');
  close(f1.ll, fg.ll, 1e-9, 'r held at 1: the log-likelihood is the geometric\'s');
  ok(f1.k === 1, 'r held at 1: one parameter estimated');
  /* p held: the root in r is where the profile peaks. */
  const fp = IA.fitDist(NB, x, false, false, [null, 0.7]);
  const llAt = r => NB.loglik(x, [r, 0.7]);
  ok(fp.ok && llAt(fp.p[0]) >= llAt(fp.p[0] * 1.001) && llAt(fp.p[0]) >= llAt(fp.p[0] / 1.001),
     `p held at 0.7: r = ${fp.ok ? fp.p[0].toFixed(5) : '?'} maximizes the likelihood`);

  /* Poisson counts have variance equal to the mean, and so both families
     run to their Poisson limit and say so, with the Poisson's likelihood. */
  const up = IA.MRG32k3a(1801), xp = [];
  for (let i = 0; i < 3000; i++) xp.push(IA.DISTS.poisson.sample(up, [4]));
  const v = IA.summarize(xp), fpo = IA.fitDist(IA.DISTS.poisson, xp, false, false);
  const fnb = IA.fitDist(NB, xp, false, false), fbn = IA.fitDist(BN, xp, false, false);
  const overdispersed = v.sd * v.sd * (xp.length - 1) / xp.length > v.mean;
  ok(fbn.edge === 'poisson' || !overdispersed,
     `binomial on Poisson counts: ${fbn.edge === 'poisson' ? 'reported at its Poisson limit' : 'n = ' + fbn.p[0]}`);
  ok(fnb.edge === 'poisson' || overdispersed,
     `negative binomial on Poisson counts: ${fnb.edge === 'poisson' ? 'reported at its Poisson limit' : 'r = ' + fnb.p[0]}`);
  for (const [name, g] of [['negative binomial', fnb], ['binomial', fbn]]) {
    if (g.edge) ok(Math.abs(g.ll - fpo.ll) < 0.01,
      `${name} at its Poisson limit: log-likelihood within 0.01 of the Poisson's (gap ${(g.ll - fpo.ll).toExponential(2)})`);
  }

  /* Binomial counts: the binomial finds the brute-force peak of its
     profile over n, and the negative binomial goes to its Poisson limit. */
  for (const [seed, truth, size] of [[1802, [12, 0.3], 400], [1803, [40, 0.8], 300], [1804, [6, 0.55], 150]]) {
    const ub = IA.MRG32k3a(seed), xb = [];
    for (let i = 0; i < size; i++) xb.push(BN.sample(ub, truth));
    const fb = IA.fitDist(BN, xb, false, false), mx = Math.max(...xb), m = xb.reduce((a, b) => a + b) / xb.length;
    let best = -Infinity, nBest = null;
    for (let n = mx; n <= mx + 3000; n++) { const l = BN.loglik(xb, [n, m / n]); if (l > best) { best = l; nBest = n; } }
    ok(fb.ok && (fb.edge ? nBest > mx + 2000 : fb.p[0] === nBest),
       `binomial(${truth}) sample of ${size}: n = ${fb.ok ? (fb.edge ? 'its Poisson limit' : fb.p[0]) : '?'}, brute force ${nBest}`);
    if (fb.ok && !fb.edge) {
      const cb = IA.chiSquareGOF(xb, fb, IA.makeBins(xb, null, true));
      ok(cb.kChi === (fb.p[0] === mx ? 1 : 2),
         `  n ${fb.p[0] === mx ? 'on the largest count is an order statistic' : 'inside the range is regular'}: kChi = ${cb.kChi}`);
    }
  }
  {
    const ub = IA.MRG32k3a(1805), xb = [];
    for (let i = 0; i < 1000; i++) xb.push(BN.sample(ub, [10, 0.4]));
    const g = IA.fitDist(NB, xb, false, false);
    ok(g.edge === 'poisson', 'negative binomial on binomial counts: reported at its Poisson limit');
    /* n held: p is the mean over n, one parameter is estimated, and a
       value below the largest count is refused with a reason. */
    const m = xb.reduce((a, b) => a + b) / xb.length, mx = Math.max(...xb);
    const h = IA.fitDist(BN, xb, false, false, [10, null]);
    close(h.p[1], m / 10, 1e-15, 'binomial with n held at 10: p is the mean over 10');
    ok(h.k === 1 && IA.chiSquareGOF(xb, h, IA.makeBins(xb, null, true)).kChi === 1, 'and one parameter is estimated');
    const bad = IA.fitDist(BN, xb, false, false, [mx - 1, null]);
    ok(!bad.ok && /largest count/.test(bad.msg), 'n held below the largest count is refused, naming the reason', bad.msg);
    const bad2 = IA.fitDist(BN, xb, false, false, [10.5, null]);
    ok(!bad2.ok, 'n held at a number that is not whole is refused');
    /* p held: the peak over whole n, against brute force. */
    const hp = IA.fitDist(BN, xb, false, false, [null, 0.4]);
    let best = -Infinity, nBest = null;
    for (let n = mx; n <= mx + 500; n++) { const l = BN.loglik(xb, [n, 0.4]); if (l > best) { best = l; nBest = n; } }
    ok(hp.ok && hp.p[0] === nBest, `binomial with p held at 0.4: n = ${hp.ok ? hp.p[0] : '?'}, brute force ${nBest}`);
  }

  /* Arena has neither family, and so both export as a DISC table whose
     cumulative probabilities rise to exactly 1 over consecutive values,
     written in plain decimal because Arena does not read 4e-7. */
  {
    const e = IA.expressions({ dist: NB, p: [2.457647, 0.671920], shift: 0 });
    ok(e.anylogic === 'negativeBinomial(0.67192, 2.45765)',
       'negative binomial: AnyLogic takes the success probability first, and a fractional r', e.anylogic);
    /* Simio's number of successes is whole: a fractional r becomes a table,
       value then cumulative probability, the same pairs as Arena's reversed;
       a whole r keeps the native call. */
    const pairsA = e.arena.replace(/^DISC\(|\)$/g, '').split(',');
    const pairsS = e.simio.replace(/^Random\.Discrete\(|\)$/g, '').split(', ');
    ok(e.simio.startsWith('Random.Discrete(') && pairsS.length === pairsA.length &&
       pairsS.every((t, i) => t === pairsA[i % 2 === 0 ? i + 1 : i - 1]),
       'negative binomial with a fractional r: Simio gets the Arena table with each pair reversed');
    const whole = IA.expressions({ dist: NB, p: [3, 0.4], shift: 0 });
    ok(whole.simio === 'Random.NegativeBinomial(0.4, 3)', 'and with a whole r, its own NegativeBinomial', whole.simio);
    const wide = IA.expressions({ dist: NB, p: [25, 0.5], shift: 0 });
    ok(!/e-/.test(wide.arena) && !/ /.test(wide.arena),
       'a DISC table is written without spaces or e-notation', wide.arena.slice(0, 60));
    /* Arena ran a 1274-character DISC and refused a 3603-character one, and
       so a longer table is cut at a coarser tail, and the note says how much
       was folded onto each end; past one in a thousand there is no line. */
    const long = IA.expressions({ dist: NB, p: [0.4, 0.05], shift: 0 });
    ok(long.arena.length <= IA.ARENA_DISC_MAX && /approximation/.test(long.notes.arena) &&
       /probability above it, 0\.00098, falls on its last value/.test(long.notes.arena),
       `a widely spread negative binomial gets a table cut to ${long.arena.length} characters, called an approximation`,
       long.notes.arena);
    ok(long.simio.length > long.arena.length && /ten million/.test(long.notes.simio),
       '  while Simio, with no known limit, keeps the table to one in ten million');
    const huge = IA.expressions({ dist: NB, p: [2, 0.002], shift: 0 });
    ok(huge.arena === null && /longer than Arena is known to accept/.test(huge.notes.arena),
       'a negative binomial too spread out for any table gets no Arena line, and a note saying why', huge.notes.arena);
  }
  for (const [key, p] of [['negBinomial', [2.457647, 0.671920]], ['binomial', [12, 0.3]]]) {
    const e = IA.expressions({ dist: IA.DISTS[key], p, shift: 0 });
    const nums = e.arena.replace(/^DISC\(|\)$/g, '').split(',').map(Number);
    const cum = nums.filter((_, i) => i % 2 === 0), val = nums.filter((_, i) => i % 2 === 1);
    ok(e.arena.startsWith('DISC(') && cum[cum.length - 1] === 1 &&
       cum.every((q, i) => i === 0 || q >= cum[i - 1]) && val.every((q, i) => i === 0 || q === val[i - 1] + 1),
       `${key}: Arena's DISC table rises to 1 over consecutive values ${val[0]} to ${val[val.length - 1]}`);
    if (key === 'binomial')
      ok(e.simio.includes('(' + IA.num(p[1]) + ', ') && e.anylogic.includes('(' + IA.num(p[1]) + ', '),
         `${key}: Simio and AnyLogic take the success probability first`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16. THE BOOTSTRAP REJECTS AT THE NOMINAL RATE UNDER A TRUE NULL
   ══════════════════════════════════════════════════════════════════════
   The claim the page makes is that the bootstrap p-value is calibrated
   where the borrowed table is not. That is checked here by simulation:
   draw a fresh sample from a known distribution, fit it, run the
   bootstrap, and record whether the p-value falls below 0.05. Under a
   true null that should happen about 5% of the time.

   With R replications the standard error of the measured rate is
   sqrt(.05 x .95 / R), so the test is stated as a confidence band around
   0.05 rather than as a fixed threshold. The same loop also measures
   what the TEXTBOOK critical value would have rejected, which is the
   number the page's explanation is really about.
   ══════════════════════════════════════════════════════════════════════ */
section('16. bootstrap calibration under a true null');
{
  const R = CALIB_R, B = CALIB_B;
  const n = 60;
  const se = Math.sqrt(0.05 * 0.95 / R);
  console.log(C.d(`  ${R} replications x ${B} resamples, n = ${n} (set IA_CALIB_REPS / IA_CALIB_B to change)`));

  for (const key of BOOT_ORDER) {
    /* Each replication draws a fresh sample, fits it, and runs the
       bootstrap on the fit (job bootCalib). */
    const { rejD, rejA, rejTable, used } = await pending.boot[key];
    const rD = rejD / used, rA = rejA / used, rT = rejTable / used;
    /* Four standard errors, plus a small allowance for the discreteness
       of a p-value built from B resamples. */
    const band = 4 * se + 0.01;
    ok(Math.abs(rD - 0.05) < band,
       `${key}: bootstrap K-S rejects ${(100 * rD).toFixed(1)}% of the time (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
    ok(Math.abs(rA - 0.05) < band,
       `${key}: bootstrap A-D rejects ${(100 * rA).toFixed(1)}% of the time (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
    /* This one is not a pass/fail claim about the code; it is the
       measurement the page's explanation rests on, printed so the claim
       can be checked rather than believed. */
    console.log(C.d(`        the textbook K-S table would have rejected ${(100 * rT).toFixed(1)}% ` +
      `-- it is meant to reject 5%, and it under-rejects because the parameters were estimated`));
  }

  /* And the p-values must be reproducible from the seed, which is the
     promise the seed field on the page makes. */
  {
    const u = IA.MRG32k3a(4242), x = [];
    for (let i = 0; i < 80; i++) x.push(IA.DISTS.gamma.sample(u, [2, 1]));
    x.sort((a, b) => a - b);
    const f = IA.fitDist(IA.DISTS.gamma, x, false, false);
    const F = IA.fitCdf(f);
    const oD = IA.ksStat(x, F, IA.fitAtom(f)).D, oA = IA.adStat(x, F);
    const go = s2 => { const r = IA.bootstrapRun(f, 80, 200, s2, false, oD, oA); r.step(200); return r.result(); };
    const a = go(777), b = go(777), c = go(778);
    ok(a.pD === b.pD && a.pA === b.pA && a.critD === b.critD,
       'the same seed reproduces the same bootstrap p-values exactly');
    ok(a.pD !== c.pD || a.critD !== c.critD, 'a different seed gives a different bootstrap');
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16b. DATA RECORDED TO A STEP

   Measurements recorded to a fixed step are tied, and ties push K-S and
   A-D up. A bootstrap drawn at full precision has no ties, so it rejects
   a correct model; rounding each resample to the data's own step puts it
   right. The step itself is read off the data, and that reading must not
   invent a coarse grid for a few irregular outcomes.
   ══════════════════════════════════════════════════════════════════════ */
section('16b. data recorded to a step');
{
  const grid = v => IA.recordingGrid(v.slice().sort((a, b) => a - b));
  const same = (g, h, off) => g && g.h === h && g.off === off;
  ok(same(grid([5, 6, 6, 7, 9, 12, 5]), 1, 0), 'whole numbers sit on a step of 1');
  ok(same(grid([1.2, 3.4, 1.3, 2.0]), 0.1, 0), 'values to one decimal place sit on a step of 0.1');
  ok(same(grid([10.3 - 5.1, 7.7 - 2.6, 3.3]), 0.1, 0),
     'a difference of tenths, 5.200000000000001 in floating point, still reads as tenths');
  ok(same(grid([1, 6, 11, 16, 21, 26, 31, 41, 6]), 5, 1), 'values 5 apart, starting at 1, sit on a step of 5 from 1');
  ok(same(grid([1, 6, 11, 21, 6]), 1, 0), 'but four such values are too few to tell a step of 5 from a coincidence');
  ok(same(grid([1.2, 3.4]), 0.1, 0), 'two values get their decimal step, not a step of their own difference');
  ok(same(grid([2, 3.14, 6.75, 2, 3.14]), 0.01, 0),
     'three irregular outcomes get their decimal step, 0.01, not the 0.19 they share by coincidence');
  ok(grid([Math.PI, Math.E, 1.4142135623]) === null, 'full-precision values sit on no step');
  ok(grid([1 / 60, 2 / 60, 5 / 60]) === null, 'seconds written as minutes sit on no decimal step');
  ok(grid([4, 4, 4]) === null, 'a single repeated value has no spacing to read');
  const g = grid([1.2, 3.4]);
  ok([0.04999, 0.05, 1.3333, -0.06].map(v => IA.snapToGrid(v, g)).join(',') === '0,0.1,1.3,-0.1',
     'rounding to a step of 0.1 lands on exact tenths');
  const g5 = grid([1, 6, 11, 16, 21, 26, 31, 36]);
  ok([3.4, 3.6, -1.2].map(v => IA.snapToGrid(v, g5)).join(',') === '1,6,1',
     'rounding to a step of 5 from 1 lands on 1, 6, 11, ...');

  /* A discrete fit's resamples are already on its outcomes, and so a grid
     handed to its bootstrap is ignored. */
  {
    const u = IA.MRG32k3a(5150), x = [];
    for (let i = 0; i < 80; i++) x.push(IA.DISTS.poisson.sample(u, [3]));
    x.sort((a, b) => a - b);
    const f = IA.fitDist(IA.DISTS.poisson, x, false, false), F = IA.fitCdf(f);
    const run = IA.bootstrapRun(f, 80, 50, 9, false, IA.ksStat(x, F, IA.fitAtom(f)).D, IA.adStat(x, F),
                                null, NaN, 0, null, false, false, IA.recordingGrid(x));
    run.step(50);
    ok(run.result().grid === null, 'a discrete fit\'s bootstrap does not round its resamples');
  }

  /* The measurement: 5 + gamma(2, 2) recorded to whole numbers, fitted
     with the shift (jobs roundCalib). */
  {
    const R = CALIB_R, se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se + 0.01;
    const { rejD, rejA, used } = await pending.roundGrid;
    const rD = rejD / used, rA = rejA / used;
    ok(Math.abs(rD - 0.05) < band,
       `whole-number data, resamples rounded: K-S rejects ${(100 * rD).toFixed(1)}% (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
    ok(Math.abs(rA - 0.05) < band,
       `whole-number data, resamples rounded: A-D rejects ${(100 * rA).toFixed(1)}% (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
    const full = await pending.roundFull;
    const fD = full.rejD / full.used, fA = full.rejA / full.used;
    ok(fD > 0.5 && fA > 0.5,
       `and drawn at full precision instead, they reject ${(100 * fD).toFixed(0)}% (K-S) and ` +
       `${(100 * fA).toFixed(0)}% (A-D) of correct fits, which is the failure the rounding fixes`);
  }

  /* A coarser case: 5 + lognormal(1.015, 0.5) to whole numbers, a step of
     about 0.6 of the SD. Half its shifted fits are degenerate, from the tie
     block at the minimum, and with the fallback shift 0.001 of the range
     below that block the rounded bootstrap rejected about 52% of these
     correct fits; half a step below it, it rejects near 5%. */
  {
    const R = CALIB_R, se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se + 0.01;
    const { rejD, rejA, used, degenerate } = await pending.roundLogn;
    const rD = rejD / used, rA = rejA / used;
    ok(degenerate > used / 4, `coarse lognormal: ${degenerate} of ${used} fits are degenerate, as intended for this check`);
    ok(Math.abs(rD - 0.05) < band && Math.abs(rA - 0.05) < band,
       `coarse lognormal, degenerate fits half a step below the minimum: K-S rejects ${(100 * rD).toFixed(1)}%, ` +
       `A-D ${(100 * rA).toFixed(1)}% (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
  }

  /* The exported snippets round their resamples the same way, only for a
     continuous fit to data on a step. */
  {
    const u = IA.MRG32k3a(5151), xi = [], xf = [];
    for (let i = 0; i < 120; i++) { const v = 5 + IA.DISTS.gamma.sample(u, [2, 2]); xi.push(Math.round(v)); xf.push(v); }
    const si = IA.reproScripts(IA.fitDist(IA.DISTS.gamma, xi, false, false), xi, 1, 199);
    ok(si.r.includes('rec <- function(v) round(v)') && si.r.includes('y <- rec(rgamma('),
       'R rounds each resample to the whole numbers the data are recorded to', si.r);
    ok(si.matlab.includes('rec = @(v) round(v);') && si.matlab.includes('y = rec(random(pd'),
       'MATLAB rounds each resample the same way', si.matlab);
    ok(si.python.includes('rec = lambda v: np.round(v)') && si.python.includes('y = rec(stats.gamma.rvs('),
       'Python rounds each resample the same way', si.python);
    ok(si.r.includes('usable resamples') && si.python.includes('usable resamples'),
       'and each counts the resamples it could refit');
    const sf = IA.reproScripts(IA.fitDist(IA.DISTS.gamma, xf, false, false), xf, 1, 199);
    ok(!/rec[(<= ]/.test(sf.r + sf.matlab + sf.python), 'full-precision data get no rounding');
    const xp = xi.map(v => v - 5);
    const sp = IA.reproScripts(IA.fitDist(IA.DISTS.poisson, xp, false, false), xp, 1, 199);
    ok(!/rec[(<= ]/.test(sp.r + sp.matlab + sp.python), 'a discrete fit gets no rounding');
    const xt = xi.map(v => v / 10);
    const st = IA.reproScripts(IA.fitDist(IA.DISTS.gamma, xt, false, false), xt, 1, 199);
    ok(st.python.includes('rec = lambda v: np.round(v / 0.1) * 0.1'), 'a step of 0.1 is written out', st.python);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16c. KEEPING A MODEL AT OR ABOVE ZERO, AND COUNTS WITH A FIXED START

   floor0 holds a shift at 0 or above when no value is negative; a shift
   that converges onto the minimum is reported as the minimum itself; and
   a start s fits a count family to x - s and adds s back in every export,
   and an estimated start is searched for, counted, and searched again in
   every bootstrap resample.
   ══════════════════════════════════════════════════════════════════════ */
section('16c. the floor at zero, the exact minimum, and counts from a start');
{
  const LN = IA.DISTS.lognormal, GA = IA.DISTS.gamma, EX = IA.DISTS.expo, PO = IA.DISTS.poisson;
  const u = IA.MRG32k3a(16300);
  const floor = { floor0: true };

  /* A lognormal whose free shift lands below zero. */
  const lx = Array.from({ length: 200 }, () => Math.max(0.01, -1 + LN.sample(u, [1, 0.4])));
  const lf = IA.fitDist(LN, lx, true, false), lk = IA.fitDist(LN, lx, true, false, null, null, false, floor);
  ok(lf.shift < 0, `free, the lognormal's shift goes below zero (${lf.shift.toFixed(3)})`);
  ok(lk.shift === 0 && lk.floorBound && lk.k === 2,
     `kept at or above zero, it stops at 0 and is not counted (shift ${lk.shift}, k = ${lk.k})`);
  close(lk.ll, IA.fitDist(LN, lx, false, false).ll, 1e-9, 'and that fit is the unshifted lognormal\'s');
  ok(IA.fitCdf(lf)(0) > 0 && IA.fitCdf(lk)(0) === 0, 'the free fit puts probability below zero and the kept one none');

  /* A shift that is already above zero is untouched by the floor. */
  const gx = Array.from({ length: 200 }, () => 3 + GA.sample(u, [2, 1]));
  const gf = IA.fitDist(GA, gx, true, false), gk = IA.fitDist(GA, gx, true, false, null, null, false, floor);
  ok(gf.shift === gk.shift && !gk.floorBound, `a gamma shift of ${gf.shift.toFixed(3)} is the same either way`);

  /* Kept at or above zero with a 0 in the data, the shift has no room. */
  const zx = gx.map(v => v - 3); zx[0] = 0;
  const zk = IA.fitDist(EX, zx, true, false, null, null, false, floor);
  ok(zk.ok && zk.shift === 0 && zk.floorBound, 'with a 0 among the values, the exponential is fitted unshifted');

  /* A shifted exponential's shift is the sample minimum exactly. */
  const ex = Array.from({ length: 200 }, () => 2 + EX.sample(u, [3]));
  const ef = IA.fitDist(EX, ex, true, false);
  ok(ef.atBound && ef.shift === Math.min(...ex), `the exponential's shift is exactly the minimum, ${IA.num(ef.shift)}`);

  /* The floor is carried into the bootstrap's refits. */
  {
    const s = lx.slice().sort((a, b) => a - b), F = IA.fitCdf(lk);
    const run = IA.bootstrapRun(lk, s.length, 60, 7, true, IA.ksStat(s, F, IA.fitAtom(lk)).D, IA.adStat(s, F));
    run.step(60);
    ok(run.result().used === 60, 'the bootstrap refits under the floor without losing a resample');
  }

  /* Counts that start at 1: batch sizes 1 + Poisson(2.5). */
  const bx = Array.from({ length: 400 }, () => 1 + PO.sample(u, [2.5]));
  const bf = IA.fitDist(PO, bx, false, false, null, null, false, { start: 1 });
  const mean = bx.reduce((a, b) => a + b, 0) / bx.length;
  close(bf.p[0], mean - 1, 1e-12, 'counted from 1, the Poisson mean is the mean of x - 1');
  ok(bf.shift === 1 && bf.start === 1 && bf.k === 1, 'its start is 1 and is not counted as a parameter');
  ok(bf.ll > IA.fitDist(PO, bx, false, false).ll, 'and it fits these batch sizes better than a count from 0');
  ok(IA.fitCdf(bf)(0.5) === 0 && IA.fitAtom(bf)(1) > 0, 'the model puts nothing at 0 and something at 1');
  const bad = IA.fitDist(PO, [0, 1, 2, 3], false, false, null, null, false, { start: 1 });
  ok(!bad.ok && /1 or more/.test(bad.msg), 'a 0 in the data is refused with a reason');
  const ce = IA.fitDist(IA.DISTS.discreteUniform, bx, false, false, null, null, false, { start: 1 });
  ok(ce.ok && !ce.start, 'the discrete uniform takes its own ends and ignores the option');
  const e1 = IA.expressions(bf);
  ok(e1.arena === '1 + POIS(' + IA.num(bf.p[0]) + ')' && e1.r.startsWith('1 + rpois(') &&
     e1.python === 'stats.poisson(mu=' + IA.num(bf.p[0]) + ', loc=1)', 'every export adds the 1', JSON.stringify(e1));
  const g1 = IA.expressions(IA.fitDist(IA.DISTS.geometric, bx, false, false, null, null, false, { start: 1 }));
  ok(/^geometric\([^)]*\)$/.test(g1.anylogic) && /^stats\.geom\(p=[^,]*\)$/.test(g1.python) && g1.arena.startsWith('1 + AINT('),
     'a geometric counted from 1 is the trials count AnyLogic and SciPy draw directly', JSON.stringify(g1));
  const sc = IA.reproScripts(bf, bx, 1, 99);
  ok(sc.r.includes('x <- x - 1') && sc.matlab.includes('x = x - 1;') && sc.python.includes('x = x - 1') &&
     !sc.r.includes('location shift'), 'the snippets refit x - 1 and carry no shift note');
  {
    let rej = 0;
    for (let rep = 0; rep < 100; rep++) {
      const ur = IA.MRG32k3a(16400 + rep);
      const y = Array.from({ length: 150 }, () => 1 + PO.sample(ur, [2.5])).sort((a, b) => a - b);
      const fy = IA.fitDist(PO, y, false, false, null, null, false, { start: 1 }), Fy = IA.fitCdf(fy);
      const run = IA.bootstrapRun(fy, 150, 199, 16500 + rep, false, IA.ksStat(y, Fy, IA.fitAtom(fy)).D, IA.adStat(y, Fy));
      run.step(199);
      if (run.result().pD < 0.05) rej++;
    }
    ok(rej <= 12, `a correct count from 1 is rejected by its bootstrap ${rej} times in 100 (nominal 5)`);
  }

  /* Any whole-number start: team bookings of 4 + geometric(0.378). */
  const GE = IA.DISTS.geometric, NB = IA.DISTS.negBinomial, BI = IA.DISTS.binomial;
  const tx = Array.from({ length: 400 }, () => 4 + GE.sample(u, [0.378]));
  const tf = IA.fitDist(GE, tx, false, false, null, null, false, { start: 4 });
  const tmean = tx.reduce((a, b) => a + b, 0) / tx.length;
  close(tf.p[0], 1 / (1 + tmean - 4), 1e-12, 'counted from 4, the geometric p is 1 / (1 + mean of x - 4)');
  ok(tf.shift === 4 && tf.start === 4 && tf.k === 1, 'its start is 4 and is not counted as a parameter');
  close(IA.fitMean(tf), tmean, 1e-9, 'and the model mean is the data mean');
  ok(IA.fitCdf(tf)(3.5) === 0 && IA.fitAtom(tf)(4) > 0 && IA.fitAtom(tf)(3) === 0,
     'the model puts nothing below 4 and something at 4');
  ok(IA.fitQuantile(tf)(0.01) === 4, 'its quantiles are the recorded values, starting at 4');
  const t3 = IA.fitDist(GE, [3, 4, 5, 6], false, false, null, null, false, { start: 4 });
  ok(!t3.ok && /at 4 needs every value to be 4 or more/.test(t3.msg), 'a 3 in the data is refused with a reason', t3.msg);
  const t0 = IA.fitDist(PO, bx, false, false, null, null, false, { start: 0 }), tp = IA.fitDist(PO, bx, false, false);
  ok(t0.ok && !t0.start && !t0.shift && t0.ll === tp.ll, 'a start of 0 is the plain fit');
  const th = IA.fitDist(PO, bx, false, false, null, null, false, { start: 1.5 });
  ok(th.ok && !th.start && th.ll === tp.ll, 'a start that is not a whole number is ignored');
  const pe = 1 - tf.p[0];
  const et = IA.expressions(tf);
  ok(et.arena === '4 + AINT( LN(UNIF(0,1)) / LN(' + IA.num(pe) + ') )' &&
     et.simio === '4 + Random.Geometric(' + IA.num(tf.p[0]) + ')' &&
     et.anylogic === '3 + geometric(' + IA.num(tf.p[0]) + ')' &&
     et.r === '4 + rgeom(n, prob = ' + IA.num(tf.p[0]) + ')' &&
     et.matlab === '4 + geornd(' + IA.num(tf.p[0]) + ', n, 1)' &&
     et.python === 'stats.geom(p=' + IA.num(tf.p[0]) + ', loc=3)',
     'every tool adds 4, and AnyLogic and SciPy, which count trials from 1, add 3', JSON.stringify(et));
  ok(/starts at 4, and so 4 is added/.test(et.notes.arena) && /3 is added to start the count at 4/.test(et.notes.anylogic),
     'and each note says so');
  const tpo = IA.fitDist(PO, tx, false, false, null, null, false, { start: 4 });
  const tnb = IA.fitDist(NB, tx, false, false, null, null, false, { start: 4 });
  /* Team sizes of 4 + binomial(6, 0.5), and so they end at 10. */
  const bnx = Array.from({ length: 400 }, () => 4 + BI.sample(u, [6, 0.5]));
  const tbi = IA.fitDist(BI, bnx, false, false, null, null, false, { start: 4 });
  ok(tpo.ok && tnb.ok && tbi.ok && tpo.start === 4 && tnb.start === 4 && tbi.start === 4 &&
     IA.fitCdf(tpo)(3.5) === 0 && IA.fitCdf(tnb)(3.5) === 0 && IA.fitCdf(tbi)(3.5) === 0 &&
     IA.fitAtom(tbi)(4 + tbi.p[0]) > 0 && IA.fitAtom(tbi)(5 + tbi.p[0]) === 0,
     'the Poisson, negative binomial, and binomial all start at 4, and the binomial ends at 4 + n');
  const ep = IA.expressions(tpo), en = IA.expressions(tnb), eb = IA.expressions(tbi);
  ok(ep.python === 'stats.poisson(mu=' + IA.num(tpo.p[0]) + ', loc=4)' && en.python.endsWith(', loc=4)') &&
     eb.python.endsWith(', loc=4)') && ep.arena === '4 + POIS(' + IA.num(tpo.p[0]) + ')' &&
     en.anylogic.startsWith('4 + negativeBinomial(') && eb.anylogic.startsWith('4 + binomial('),
     'their lines add 4 too', JSON.stringify([ep.python, en.python, eb.python, en.anylogic, eb.anylogic]));
  /* The lines draw what the model says: 200000 draws in R and Python. */
  for (const [what, f] of [['geometric', tf], ['negative binomial', tnb]]) {
    const ex = IA.expressions(f), A = IA.fitAtom(f), ks = [4, 5, 6, 7];
    for (const [lang, cmd, args, ext, code] of [
      ['R', 'Rscript', ['--vanilla'], 'R', 'set.seed(1); n <- 200000\nx <- ' + ex.r + '\ncat(min(x), ' + ks.map(k => 'mean(x == ' + k + ')').join(', ') + ')\n'],
      ['Python', 'python3', ['-I'], 'py', 'import numpy as np\nfrom scipy import stats\nnp.random.seed(1); n = 200000\nx = ' + ex.python +
        '.rvs(size=n)\nprint(np.min(x), ' + ks.map(k => 'np.mean(x == ' + k + ')').join(', ') + ')\n']]) {
      const res = runScript(cmd, args, code, ext);
      if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
      const v = res.out.trim().split(/\s+/).map(Number);
      const err = v.length === 5 ? Math.max(...ks.map((k, i) => Math.abs(v[i + 1] - A(k)) / Math.sqrt(A(k) * (1 - A(k)) / 200000))) : NaN;
      ok(res.status === 0 && v[0] === 4 && err < 4.5,
         `${lang}'s line for the ${what} from 4: smallest draw ${v[0]}, P(4..7) within ${err.toFixed(2)} standard errors`,
         res.out.slice(-300));
    }
  }
  /* The snippets refit x - 4 and draw their figures on the recorded values. */
  /* 200 values, few enough for the snippets to write them inline. */
  for (const [what, f, d] of [['geometric', tf, tx], ['Poisson', tpo, tx], ['binomial', tbi, bnx]]) {
    const sx = d.slice(0, 200), sc = IA.reproScripts(f, sx, 1, 99);
    ok(sc.r.includes('x <- x - 4') && sc.r.includes('x <- x + 4') && /\(k - 4, /.test(sc.r) &&
       sc.python.includes('x = x - 4') && sc.python.includes('x = x + 4') && sc.python.includes('f.pmf(kk - 4)') &&
       sc.matlab.includes('x = x - 4;') && !sc.r.includes('location shift'),
       `the ${what} snippets refit x - 4 and plot the recorded values`);
    if (what === 'Poisson')
      ok(sc.matlab.includes('x = x + 4;') && sc.matlab.includes('pdf(pd, kk - 4)'), 'and so does the Poisson MATLAB snippet');
    for (const [lang, cmd, args, ext, code] of [
      ['R', 'Rscript', ['--vanilla'], 'R', 'pdf(NULL)\n' + sc.r + '\ncat("\\nMINX", min(x), "\\n")\n'],
      ['Python', 'python3', ['-I'], 'py', 'import matplotlib\nmatplotlib.use("Agg")\n' + sc.python.replace('plt.show()', '') +
        '\nprint("MINX", x.min())\n']]) {
      const res = runScript(cmd, args, code, ext);
      if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
      const m = /MINX\s+([\d.]+)/.exec(res.out);
      ok(res.status === 0 && m && Number(m[1]) === Math.min(...sx),
         `${lang}'s ${what} snippet runs and ends on the recorded values (smallest ${m ? m[1] : '?'})`,
         res.out.slice(-400));
    }
  }
  {
    let rej = 0;
    for (let rep = 0; rep < 60; rep++) {
      const ur = IA.MRG32k3a(16600 + rep);
      const y = Array.from({ length: 150 }, () => 4 + GE.sample(ur, [0.378])).sort((a, b) => a - b);
      const fy = IA.fitDist(GE, y, false, false, null, null, false, { start: 4 }), Fy = IA.fitCdf(fy);
      const run = IA.bootstrapRun(fy, 150, 199, 16700 + rep, false, IA.ksStat(y, Fy, IA.fitAtom(fy)).D, IA.adStat(y, Fy));
      run.step(199);
      if (run.result().pD < 0.05) rej++;
    }
    ok(rej <= 8, `a correct geometric from 4 is rejected by its bootstrap ${rej} times in 60 (nominal 3)`);
  }

  /* An estimated start: the whole number from the smallest value down to 0
     whose fit is best, counted in k, and searched again in every resample. */
  const est = { startEst: true };
  const brute = (dist, x) => {   /* every start from 0 to the minimum, no early stop */
    let best = null;
    for (let s = 0; s <= Math.min(...x); s++) {
      const f = s ? IA.fitDist(dist, x, false, false, null, null, false, { start: s }) : IA.fitDist(dist, x, false, false);
      if (f.ok && (!best || f.ll > best.ll)) best = f;
    }
    return best;
  };
  const ge = IA.fitDist(GE, tx, false, false, null, null, false, est);
  ok(ge.ok && ge.startEst && ge.start === Math.min(...tx) && ge.k === 2 && ge.ll === tf.ll,
     `estimated, the geometric's start is the smallest value, ${ge.start}, and it counts in k (${ge.k})`);
  let lowx = null, lowf = null;
  for (let t = 0; t < 200 && !lowf; t++) {
    const uu = IA.MRG32k3a(900 + t), y = Array.from({ length: 15 }, () => 4 + PO.sample(uu, [6]));
    const f = IA.fitDist(PO, y, false, false, null, null, false, est);
    if (f.ok && f.start < Math.min(...y) - 1) { lowx = y; lowf = f; }
  }
  const bb = lowx && brute(PO, lowx);
  ok(lowf && bb && lowf.start === bb.start && Math.abs(lowf.ll - bb.ll) < 1e-9 && lowf.k === 2,
     `a Poisson's estimated start can sit below the smallest value (${lowf && lowf.start} against ${lowx && Math.min(...lowx)}), ` +
     'and it is the best of every start from 0 up');
  for (const [what, dist, x] of [['negative binomial', NB, tx], ['binomial', BI, bnx], ['Poisson', PO, tx]]) {
    const f = IA.fitDist(dist, x, false, false, null, null, false, est), b = brute(dist, x);
    ok(f.ok && f.start === b.start && Math.abs(f.ll - b.ll) < 1e-9 && f.k === b.k + 1,
       `the ${what}'s search finds the best start (${f.start}) and counts it`);
  }
  const z0 = IA.fitDist(PO, bx.map(v => v - 1), false, false, null, null, false, est);
  ok(z0.ok && z0.startEst && z0.start === 0 && z0.k === 2 && z0.ll === IA.fitDist(PO, bx.map(v => v - 1), false, false).ll,
     'with a 0 among the values, the estimated start is 0, and it still counts');
  const du = IA.fitDist(IA.DISTS.discreteUniform, tx, false, false, null, null, false, est);
  ok(du.ok && !du.startEst && du.k === 2, 'the discrete uniform takes its own ends and ignores the option');
  ok(IA.expressions(ge).arena === et.arena, 'an estimated start writes the same tool lines as a typed one');
  {
    let rej = 0;
    for (let rep = 0; rep < 100; rep++) {
      const ur = IA.MRG32k3a(17000 + rep);
      const y = Array.from({ length: 15 }, () => 4 + PO.sample(ur, [6])).sort((a, b) => a - b);
      const fy = IA.fitDist(PO, y, false, false, null, null, false, est), Fy = IA.fitCdf(fy);
      const run = IA.bootstrapRun(fy, 15, 199, 18000 + rep, false, IA.ksStat(y, Fy, IA.fitAtom(fy)).D, IA.adStat(y, Fy));
      run.step(199);
      if (run.result().pD < 0.05) rej++;
    }
    ok(rej <= 10, `a correct Poisson from 4 with its start estimated (n = 15, mean 6) is rejected by its bootstrap ` +
       `${rej} times in 100 (nominal 5; taking the smallest value as the start gave about 10)`);
  }
  /* The snippets repeat the search, print the start beside the page's, and
     count it in K; R and Python run here, and MATLAB with IA_MATLAB=1. */
  for (const [what, dist, x] of [['geometric', GE, tx.slice(0, 200)], ['Poisson', PO, lowx], ['binomial', BI, bnx.slice(0, 200)]]) {
    const f = IA.fitDist(dist, x, false, false, null, null, false, est), sc = IA.reproScripts(f, x, 1, 99);
    const aic = (2 * f.k - 2 * f.ll).toFixed(4);
    ok(['r', 'matlab', 'python'].every(l => sc[l].includes('start_of(')) && sc.python.includes('K = ' + f.k),
       `the ${what} snippets carry the start search`);
    const runs = [['R', 'Rscript', ['--vanilla'], 'R', 'pdf(NULL)\n' + sc.r],
                  ['Python', 'python3', ['-I'], 'py', 'import matplotlib\nmatplotlib.use("Agg")\n' + sc.python.replace('plt.show()', '')]];
    for (const [lang, cmd, args, ext, code] of runs) {
      const res = runScript(cmd, args, code, ext);
      if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
      const m = /start = (\d+)\s+\(this page: (\d+)\)/.exec(res.out), a = /AIC = ([\d.]+)/.exec(res.out);
      ok(res.status === 0 && m && m[1] === m[2] && Number(m[1]) === f.start && a && Number(a[1]).toFixed(2) === Number(aic).toFixed(2),
         `${lang}'s ${what} snippet finds the page's start (${m ? m[1] : '?'}) and its AIC (${a ? a[1] : '?'} against ${aic})`,
         res.out.slice(-400));
    }
    if (!process.env.IA_MATLAB) { console.log('  (skipped: MATLAB; set IA_MATLAB=1 to run it)'); continue; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-start-'));
    fs.writeFileSync(path.join(dir, 'start_check.m'), sc.matlab);
    const r = spawnSync('matlab', ['-batch', `set(0, 'DefaultFigureVisible', 'off'); cd('${dir}'); start_check`],
                        { encoding: 'utf8', timeout: 600000 });
    fs.rmSync(dir, { recursive: true, force: true });
    const out = (r.stdout || '') + (r.stderr || '');
    const m = /start = (\d+)\s+\(this page: (\d+)\)/.exec(out), a = /AIC = ([\d.]+)/.exec(out);
    ok(r.status === 0 && m && Number(m[1]) === f.start && a && Number(a[1]).toFixed(2) === Number(aic).toFixed(2),
       `MATLAB's ${what} snippet finds the page's start (${m ? m[1] : '?'}) and its AIC (${a ? a[1] : '?'} against ${aic})`,
       out.slice(-400));
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16d. FITTING TO RECORDED RANGES

   Values on a step that is coarse against their spread are fitted to the
   ranges they stand for (core section 7b). The step triggers it only at
   INTERVAL_STEP_SD of the SD or more, and so data written to two decimals
   are fitted exactly as before. The checks: the ranges and their shared
   ends, the likelihood the search maximizes, how each kind of rounding
   moves the fit, the mirror image and the holds, the rescored bins, the
   R and Python scripts against the page, and the bootstrap's calibration.
   ══════════════════════════════════════════════════════════════════════ */
section('16d. fitting to recorded ranges');
{
  const u = IA.MRG32k3a(16400), raw = [];
  for (let i = 0; i < 150; i++) raw.push(5 + IA.DISTS.gamma.sample(u, [2, 2]));
  const x = raw.map(Math.round), s = IA.summarize(x);
  const rec = IA.recordingRec(s, 'nearest');
  ok(rec && rec.h === 1 && rec.kind === 'nearest' && rec.stepSd > 0.3,
     `whole seconds with an SD near 2.8 sit on a step of 1, ${rec && rec.stepSd.toFixed(2)} of the SD`);
  ok(IA.recordingRec(s, 'sideways').kind === 'nearest' && IA.recordingRec(s, 'down').kind === 'down',
     'the kind of rounding passes through, and an unknown one reads as nearest');
  const x2 = raw.map(v => Math.round(v * 100) / 100);
  ok(IA.recordingRec(IA.summarize(x2), 'nearest') === null,
     `values to two decimals (step ${(0.01 / IA.summarize(x2).sd).toFixed(4)} of the SD) are below the cutoff of ${IA.INTERVAL_STEP_SD} and get no ranges`);
  const fl = IA.flipRec(IA.recordingRec(s, 'down'));
  ok(fl.kind === 'up' && IA.flipRec(fl).kind === 'down' && IA.flipRec(rec).kind === 'nearest',
     'a mirror image turns rounded down into rounded up and back, and leaves nearest alone');

  const gk = k => ({ h: 1, off: 0, dp: 0, kind: k });
  ok([5.3, 5.7, -5.3].map(v => IA.snapToGrid(v, gk('nearest'))).join(',') === '5,6,-5' &&
     [5.3, 5.7, -5.3].map(v => IA.snapToGrid(v, gk('down'))).join(',') === '5,5,-6' &&
     [5.3, 5.7, -5.3].map(v => IA.snapToGrid(v, gk('up'))).join(',') === '6,6,-5',
     'a resample is rounded to the nearest step, down, or up, as the data were');

  const C = IA.recCells(x, rec), distinct = new Set(x).size;
  ok(C.c.length === distinct && C.c.reduce((a, b) => a + b, 0) === x.length,
     `${distinct} distinct values, their counts summing to ${x.length}`);
  const u0 = [...new Set(x)].sort((a, b) => a - b), gaps = u0.filter((v, i) => i && v - u0[i - 1] > 1).length;
  ok(C.edges.length === distinct + 1 + gaps && C.top === s.min + 0.5,
     `neighboring whole numbers share an end: ${C.edges.length} ends for ${distinct} ranges with ${gaps} gaps between them`);
  const fe = IA.fitDist(IA.DISTS.gamma, x, true, false, null, null, false, { floor0: true });
  const Fe = IA.fitCdf(fe);
  let naive = 0;
  for (const v of new Set(x)) naive += x.filter(t => t === v).length * Math.log(Fe(v + 0.5) - Fe(v - 0.5));
  ok(Math.abs(IA.cellLogLik(fe.dist, fe.p, fe.shift, C) - naive) < 1e-9,
     'the grouped log-likelihood is the sum over values of count times log probability of the range');

  /* Every continuous family: a finite fit that scores at least as well as
     the exact fit's parameters do on the same ranges, never degenerate. */
  const keys = IA.CONTINUOUS_KEYS.filter(k => k !== 'empirical').concat(IA.JOHNSON_KEYS);
  const bad = [];
  for (const k of keys) {
    const d = IA.DISTS[k];
    const fr = IA.fitDist(d, x, true, false, null, null, false, { floor0: true, rec });
    const fx = IA.fitDist(d, x, true, false, null, null, false, { floor0: true });
    if (!fr.ok || !Number.isFinite(fr.ll) || fr.degenerate || fr.atBound || !fr.rec) { bad.push(k + ' (no fit)'); continue; }
    const atExact = fx.ok ? IA.cellLogLik(d, fx.p, fx.shift, IA.recCells(x, rec)) : -Infinity;
    if (!(fr.ll >= atExact - 1e-6)) bad.push(k + ' ' + fr.ll.toFixed(3) + ' < ' + atExact.toFixed(3));
  }
  ok(bad.length === 0, `all ${keys.length} continuous families fit the ranges, each at least as well as the exact fit's parameters do`, bad.join('; '));
  const fg = IA.fitDist(IA.DISTS.gamma, x, true, false, null, null, false, { floor0: true, rec });
  ok(fg.k === 3 && fg.shift < s.min + 0.5 && fg.shift > s.min - 2,
     `the gamma's shift, ${fg.shift.toFixed(3)}, lies below the top of the smallest value's range, and k counts it`);
  const fd = IA.fitDist(IA.DISTS.gamma, x, true, false, null, null, false, { floor0: true, rec: IA.recordingRec(s, 'down') });
  ok(Math.abs(fd.shift - fg.shift - 0.5) < 1e-4 && Math.abs(fd.p[0] - fg.p[0]) < 1e-4 * fg.p[0] &&
     Math.abs(fd.ll - fg.ll) < 1e-6,
     'rounded down moves every range up half a step, and so the fit moves with it and scores the same');
  const neg = x.map(v => 30 - v);
  const fm = IA.fitDist(IA.DISTS.gamma, neg, true, false, null, null, true, { rec: IA.recordingRec(IA.summarize(neg), 'down') });
  const fu = IA.fitDist(IA.DISTS.gamma, x, true, false, null, null, false, { rec: IA.recordingRec(s, 'up') });
  ok(fm.reflect && Math.abs((30 - fm.shift) - fu.shift) < 1e-4 && Math.abs(fm.ll - fu.ll) < 1e-6,
     'the mirror image of 30 - x rounded down is the fit of x rounded up');
  const fh = IA.fitDist(IA.DISTS.gamma, x, true, false, [2, null], null, false, { floor0: true, rec });
  const fsh = IA.fitDist(IA.DISTS.gamma, x, true, false, null, 4.5, false, { rec });
  ok(fh.p[0] === 2 && fh.k === 2 && fsh.shift === 4.5 && fsh.shiftHeld && fsh.k === 2,
     'a held shape and a held shift stay where they were put and are not counted');
  const fer = IA.fitDist(IA.DISTS.erlang, x, true, false, null, null, false, { floor0: true, rec });
  ok(Number.isInteger(fer.p[0]) && fer.k === 3, `the Erlang keeps a whole number of stages (${fer.p[0]})`);
  const near0 = x.map(v => v - 5);
  const f0 = IA.fitDist(IA.DISTS.lognormal, near0, true, false, null, null, false, { floor0: true, rec: IA.recordingRec(IA.summarize(near0), 'nearest') });
  ok(f0.ok && f0.shift >= 0,
     `kept at or above zero, a lognormal on recorded values from 0 fits, starting at ${f0.ok ? f0.shift.toFixed(3) : f0.msg}`);
  const fl0 = IA.fitDist(IA.DISTS.lognormal, near0, false, false, null, null, false, { rec: IA.recordingRec(IA.summarize(near0), 'nearest') });
  ok(fl0.ok && fl0.shift === 0, 'and so does one with no shift, which the exact fit refuses for a value of 0');

  /* Data below the cutoff are ranked exactly as before. */
  const bins = IA.makeBins(x2, 10);
  const plain = IA.rankAll(x2, IA.CONTINUOUS_KEYS, true, bins, null, null, false, { floor0: true });
  const viaRec = IA.rankAll(x2, IA.CONTINUOUS_KEYS, true, bins, null, null, false,
                            { floor0: true, rec: IA.recordingRec(IA.summarize(x2), 'nearest') });
  ok(plain.every((r, i) => r.ok === viaRec[i].ok && (!r.ok || r.aic === viaRec[i].aic)),
     'values to two decimals rank exactly as they did before ranges existed');

  /* New bins rescore the square error without refitting. */
  const rows = IA.rankAll(x, IA.CONTINUOUS_KEYS, true, IA.makeBins(x, 8), null, null, false, { floor0: true, rec });
  const b12 = IA.makeBins(x, 12);
  const fresh = IA.rankAll(x, IA.CONTINUOUS_KEYS, true, b12, null, null, false, { floor0: true, rec });
  IA.rescoreBins(rows, x, b12);
  ok(rows.every((r, i) => !r.ok || Math.abs(r.sqe - fresh[i].sqe) < 1e-12),
     'rescoring the rows for new bins gives the square errors a full refit gives');

  /* The scripts refit the same likelihood from the page's estimates and
     print each number beside the page's. */
  const sc = IA.reproScripts(fg, x, 7, 20);
  ok(sc.r.includes('interval-censored') && sc.python.includes('interval-censored') && sc.matlab.includes('interval-censored'),
     'a range fit exports scripts that fit the ranges, in all three languages');
  ok(sc.r.includes('round(v)') && sc.python.includes('np.round(v)') && sc.matlab.includes('round(v)'),
     'and each rounds its resamples to the nearest step');
  const sd = IA.reproScripts(fd, x, 7, 20);
  ok(sd.r.includes('floor(v)') && sd.python.includes('np.floor(v)') && sd.matlab.includes('floor(v)'),
     'rounded down, they round their resamples down');
  const runs = [['gamma', fg, x], ['triangular', IA.fitDist(IA.DISTS.triangular, x, true, false, null, null, false, { rec }), x],
                ['mirrored gamma', fm, neg]];
  for (const [what, f, data] of runs) {
    const sp = IA.reproScripts(f, data, 7, 20);
    for (const [lang, cmd, args, ext, code] of [['R', 'Rscript', ['--vanilla'], 'R', sp.r], ['Python', 'python3', ['-I'], 'py', sp.python]]) {
      const res = runScript(cmd, args, code, ext);
      if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
      const agree = (res.out.match(/\bagrees\b/g) || []).length, differ = (res.out.match(/\bDIFFERS\b/g) || []).length;
      ok(res.status === 0 && differ === 0 && agree >= 6,
         `${lang} script for a ${what} fitted to ranges: ${agree} values agree with the page, ${differ} differ`,
         res.out.slice(-600));
    }
  }

  /* The measurement: correct shifted fits to whole-number data whose step
     is about 0.6 of the SD, fitted to ranges, bootstrapped with resamples
     rounded and fitted the same way (jobs roundCalib with rec). */
  {
    const R = CALIB_R, se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se + 0.01;
    for (const [what, key] of [['gamma', 'roundRecGamma'], ['lognormal', 'roundRecLogn']]) {
      const { rejD, rejA, used } = await pending[key];
      const rD = rejD / used, rA = rejA / used;
      ok(Math.abs(rD - 0.05) < band && Math.abs(rA - 0.05) < band,
         `coarse ${what} (step 0.6 of the SD) fitted to ranges: K-S rejects ${(100 * rD).toFixed(1)}%, ` +
         `A-D ${(100 * rA).toFixed(1)}% (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
    }
  }

  /* Truncated recordings: the digits past the step dropped, which moves
     every value toward 0, and so a recorded v stands for [v, v + h] above 0,
     [v - h, v] below it, and [-h, h] at 0. */
  {
    const tr = { h: 0.5, off: 0, dp: 1, kind: 'trunc' };
    ok(['-1', '0', '1'].map(v => IA.recSpan(tr, Number(v)).join('..')).join(' ') === '-1.5..-1 -0.5..0.5 1..1.5',
       'truncated, a recorded -1 stands for [-1.5, -1], a 0 for [-0.5, 0.5], and a 1 for [1, 1.5]');
    ok([5.3, 5.7, -5.3, -0.4, 0.4].map(v => IA.snapToGrid(v, gk('trunc'))).join(',') === '5,5,-5,0,0',
       'a resample is truncated toward 0');
    ok(IA.flipRec(IA.recordingRec(s, 'trunc')).kind === 'trunc', 'a mirror image leaves truncation alone');
    ok(IA.recordingRec(s, 'trunc').kind === 'trunc' && IA.recordingRec(IA.summarize(x.map(v => v + 0.5)), 'trunc').kind === 'nearest' &&
       !IA.zeroOnGrid(IA.recordingGrid(x.map(v => v + 0.5).sort((a, b) => a - b))),
       'truncation needs 0 on the grid: values on 5.5, 6.5, ... cannot have been truncated, and read as nearest');
    /* Above 0, truncation is rounding down. */
    const ftr = IA.fitDist(IA.DISTS.gamma, x, true, false, null, null, false, { floor0: true, rec: IA.recordingRec(s, 'trunc') });
    ok(Math.abs(ftr.ll - fd.ll) < 1e-6 && Math.abs(ftr.shift - fd.shift) < 1e-4,
       'on values all above 0, a truncated fit is the rounded-down fit');
    /* A normal with values on both sides of 0. */
    const errs = { trunc: [0, 0], down: [0, 0] }, R0 = 20;
    let atZero = true, gofOk = true, last = null;
    for (let rep = 0; rep < R0; rep++) {
      const ut = IA.MRG32k3a(16450 + rep), xt = [];
      for (let i = 0; i < 300; i++) xt.push(Math.trunc(IA.DISTS.normal.sample(ut, [0.8, 1.5])) || 0);
      const st = IA.summarize(xt);
      for (const kind of ['trunc', 'down']) {
        const f = IA.fitDist(IA.DISTS.normal, xt, false, false, null, null, false, { rec: IA.recordingRec(st, kind) });
        errs[kind][0] += (f.p[0] - 0.8) / R0; errs[kind][1] += (f.p[1] - 1.5) / R0;
        if (kind === 'trunc') last = [f, xt];
      }
      /* The 0 range is two steps wide in the likelihood. */
      const f = last[0], C = IA.recCells(xt, f.rec), j = C.c.findIndex((c, i) => C.edges[C.lo[i]] === -1);
      if (!(j >= 0 && C.edges[C.hi[j]] === 1)) atZero = false;
      /* The step CDF and its atoms agree on every grid point. */
      const G = IA.gofCdf(f), A = IA.fitAtom(f), B0 = IA.cdfBelow(f);
      for (const v of [-2, -1, 0, 1, 2]) {
        if (Math.abs(G(v) - G(v - 1) - A(v)) > 1e-12 || Math.abs(B0(v) - G(v - 1)) > 1e-12) gofOk = false;
      }
    }
    ok(atZero, 'a recorded 0 is fitted to the range [-1, 1], two steps wide');
    ok(gofOk, 'the recorded-value CDF, its atoms, and the bins\' CDF agree on both sides of 0');
    ok(Math.abs(errs.trunc[0]) < 0.06 && Math.abs(errs.trunc[1]) < 0.06 && errs.down[0] > 0.2,
       `a normal(0.8, 1.5) truncated to whole numbers (300 values, ${R0} samples): fitted as truncated, mean errors ` +
       `${errs.trunc[0].toFixed(3)} and ${errs.trunc[1].toFixed(3)}; fitted as rounded down, the mean is off by ${errs.down[0].toFixed(3)}`);
    const [ft, xt] = last;
    const neg = xt.map(v => -v || 0);
    const fneg = IA.fitDist(IA.DISTS.normal, neg, false, false, null, null, false, { rec: IA.recordingRec(IA.summarize(neg), 'trunc') });
    ok(Math.abs(fneg.p[0] + ft.p[0]) < 1e-4 && Math.abs(fneg.p[1] - ft.p[1]) < 1e-4 && Math.abs(fneg.ll - ft.ll) < 1e-6,
       'truncation is symmetric about 0: the fit to -x is the fit to x reflected');

    /* The scripts truncate their resamples and agree with the page. */
    const ug = IA.MRG32k3a(16470), xg = [];
    for (let i = 0; i < 200; i++) xg.push(Math.trunc(IA.DISTS.gamma.sample(ug, [2, 1.2]) * 2) / 2);
    const recg = IA.recordingRec(IA.summarize(xg), 'trunc');
    const fgz = IA.fitDist(IA.DISTS.gamma, xg, true, false, null, null, false, { floor0: true, rec: recg });
    ok(fgz.ok && !IA.isCut(fgz) && fgz.shift === 0,
       `kept at or above zero, a gamma on truncated values with ${xg.filter(v => v === 0).length} zeros is held at 0, not truncated`);
    const st0 = IA.reproScripts(ft, xt, 7, 20);
    ok(st0.r.includes('trunc(v)') && st0.python.includes('np.trunc(v)') && st0.matlab.includes('fix(v)'),
       'truncated, the scripts truncate their resamples');
    /* Past 250 values a script reads the page's CSV rather than embedding
       the data, and so the run uses the first 200. */
    const xt2 = xt.slice(0, 200);
    const ft2 = IA.fitDist(IA.DISTS.normal, xt2, false, false, null, null, false,
                           { rec: IA.recordingRec(IA.summarize(xt2), 'trunc') });
    const truncRuns = [['normal on both sides of 0', ft2, xt2], ['gamma held at 0', fgz, xg],
                       ['normal truncated below zero', IA.fitDist(IA.DISTS.normal, xg, false, false, null, null, false,
                                                                 { floor0: true, cut0: true, rec: recg }), xg]];
    for (const [what, f, data] of truncRuns) {
      const sp = IA.reproScripts(f, data, 7, 20);
      for (const [lang, cmd, args, ext, code] of [['R', 'Rscript', ['--vanilla'], 'R', sp.r], ['Python', 'python3', ['-I'], 'py', sp.python]]) {
        const res = runScript(cmd, args, code, ext);
        if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
        const agree = (res.out.match(/\bagrees\b/g) || []).length, differ = (res.out.match(/\bDIFFERS\b/g) || []).length;
        ok(res.status === 0 && differ === 0 && agree >= 4,
           `${lang} script for a ${what}, fitted to truncated recordings: ${agree} values agree with the page, ${differ} differ`,
           res.out.slice(-600));
      }
    }

    const R = CALIB_R, se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se + 0.01;
    const { rejD, rejA, used } = await pending.truncRec;
    ok(Math.abs(rejD / used - 0.05) < band && Math.abs(rejA / used - 0.05) < band,
       `normal(0.5, 1.5) truncated to 0.5 (n = 100), fitted to its ranges: K-S rejects ${(100 * rejD / used).toFixed(1)}%, ` +
       `A-D ${(100 * rejA / used).toFixed(1)}% (nominal 5%, band +/-${(100 * band).toFixed(1)}%)`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16e. MODELS CUT OFF AT ZERO

   With cut0, a candidate may start (or reach) below 0 and has the part
   below 0 removed (core section 7c). With floor0 alone, a family with its
   own minimum holds it at or above 0, and a family that then cannot
   produce an exact 0 in the data is cut instead. The checks: the cut CDF,
   density, quantile, sampler, and mean against each other and against
   closed forms; that cutting never loses to the uncut fit; the limits on
   the share cut; the minimum hold and its count; ranges, the mirror image,
   and the options carried into the bootstrap; and the bootstrap's
   calibration.
   ══════════════════════════════════════════════════════════════════════ */
section('16e. models cut off at zero');
{
  const D = IA.DISTS, cutOpts = { floor0: true, cut0: true }, floor = { floor0: true };
  const u = IA.MRG32k3a(16600);
  const draw = (key, p, g, n) => {
    const x = [];
    while (x.length < n) { const v = g + D[key].sample(u, p); if (v >= 0) x.push(v); }
    return x;
  };

  /* The truncated normal against its closed forms. */
  {
    const f = { dist: D.normal, p: [-2, 2], shift: 0, cut: 0, cutMass: D.normal.cdf(0, [-2, 2]) };
    const a = 1, phi = Math.exp(-0.5) / Math.sqrt(2 * Math.PI), keep = 1 - f.cutMass;
    close(IA.fitMean(f), -2 + 2 * phi / keep, 1e-6, 'a normal(-2, 2) cut at 0 has the mean mu + sigma phi(a)/(1 - Phi(a))');
    close(IA.fitCdf(f)(1), (D.normal.cdf(1, [-2, 2]) - f.cutMass) / keep, 1e-12, 'its CDF is (F(v) - F(0)) / (1 - F(0))');
    close(IA.fitPdf(f)(1), D.normal.pdf(1, [-2, 2]) / keep, 1e-12, 'its density is f(v) / (1 - F(0))');
    ok(IA.fitCdf(f)(0) === 0 && IA.fitCdf(f)(-1) === 0 && IA.fitPdf(f)(-1) === 0 && IA.fitLo(f) === 0,
       'it puts nothing at or below 0 and starts at 0');
    void a;
  }

  /* Every cuttable family: fitted to a cut gamma's draws, each cut fit's
     CDF, quantile, and density agree, and its sampler matches its CDF. */
  const gx = draw('gamma', [1.5, 2], -1.5, 200);
  const tol = { cutLimitSeen: 0 };
  for (const key of IA.CUT_KEYS) {
    const d = D[key], shifty = d.shiftable;
    const held = IA.fitDist(d, gx, shifty, false, null, null, false, floor);
    const f = IA.fitDist(d, gx, shifty, false, null, null, false, cutOpts);
    if (!f.ok) { ok(false, `${key}: the cut fit fails (${f.msg})`); continue; }
    ok(!held.ok || f.ll >= held.ll - 1e-7, `${key}: the cut fit is never worse than the held one ` +
       `(${f.ll.toFixed(3)} against ${held.ok ? held.ll.toFixed(3) : 'no fit'})`);
    if (!IA.isCut(f)) continue;
    const cap = IA.CUT_DEEP.indexOf(key) >= 0 ? 0.999 : 0.5;
    ok(f.cutMass > 0 && f.cutMass <= cap + 1e-9, `${key}: it cuts ${(100 * f.cutMass).toFixed(1)}%, within the limit of ${100 * cap}%`);
    if (f.cutLimit) tol.cutLimitSeen++;
    const F = IA.fitCdf(f), Q = IA.fitQuantile(f), pdf = IA.fitPdf(f);
    let worst = 0;
    for (const q of [0.01, 0.2, 0.5, 0.8, 0.99]) worst = Math.max(worst, Math.abs(F(Q(q)) - q));
    const v = Q(0.5), hgt = 1e-5 * (Q(0.9) - Q(0.1));
    const slope = (F(v + hgt) - F(v - hgt)) / (2 * hgt);
    ok(worst < 1e-8 && Math.abs(slope / pdf(v) - 1) < 1e-4 && F(0) === 0,
       `${key}: F(Q(u)) = u to ${worst.toExponential(1)}, the density is the CDF's slope, and F(0) = 0`);
    const us = IA.MRG32k3a(16700), s = IA.fitSampler(f, us), y = [];
    for (let i = 0; i < 2000; i++) y.push(s());
    y.sort((a, b) => a - b);
    const ks = IA.ksStat(y, F, () => 0).D;
    ok(y[0] >= 0 && ks < 1.63 / Math.sqrt(2000), `${key}: 2000 draws are all at or above 0 and match the CDF (D = ${ks.toFixed(4)})`);
    ok(f.k === (d.shiftable ? d.np + 1 : d.np), `${key}: k counts the parameters and any shift, not the bound (k = ${f.k})`);
  }
  ok(tol.cutLimitSeen >= 1, `some of these fits stop at their limit (${tol.cutLimitSeen})`);

  /* The normal recovers a truncated normal peaking below 0, and a half-normal. */
  {
    const tx = draw('normal', [-2, 2], 0, 4000);
    const f = IA.fitDist(D.normal, tx, false, false, null, null, false, cutOpts);
    ok(Math.abs(f.p[0] + 2) < 0.6 && Math.abs(f.p[1] - 2) < 0.3 && !f.cutLimit,
       `a normal(-2, 2) cut at 0 is recovered from 4000 draws: mu ${f.p[0].toFixed(2)}, sigma ${f.p[1].toFixed(2)}`);
    const hx = draw('normal', [0, 2], 0, 4000);
    const h = IA.fitDist(D.normal, hx, false, false, null, null, false, cutOpts);
    ok(Math.abs(h.cutMass - 0.5) < 0.05, `a half-normal is a normal cut through its middle (cut ${(100 * h.cutMass).toFixed(1)}%)`);
  }

  /* A model with nothing below 0 is its own cut version. */
  {
    const px = draw('gamma', [3, 1], 4, 200);
    const a = IA.fitDist(D.gamma, px, true, false, null, null, false, floor);
    const b = IA.fitDist(D.gamma, px, true, false, null, null, false, cutOpts);
    ok(!IA.isCut(b) && b.shift === a.shift && b.ll === a.ll, 'a gamma starting near 4 is fitted the same with or without the cut');
    const nx = draw('normal', [50, 5], 0, 200);
    const c = IA.fitDist(D.normal, nx, false, false, null, null, false, cutOpts);
    ok(c.cutMass < 1e-12 || !IA.isCut(c), 'and so is a normal with its mean ten SDs above 0');
  }

  /* Negative values switch both options off. */
  {
    const nx = gx.map(v => v - 1);
    const f = IA.fitDist(D.normal, nx, false, false, null, null, false, cutOpts);
    ok(f.ok && !IA.isCut(f) && !f.opts.cut0 && !f.opts.floor0, 'with a negative value, nothing is cut or held, and the bootstrap is told so');
  }

  /* The minimum hold in the default mode. */
  {
    const tx = gx.map(v => v + 0.05);
    for (const key of ['triangular', 'pert', 'beta', 'johnsonSB']) {
      const d = D[key], j = d.minParam;
      const free = IA.fitDist(d, tx, false, false), f = IA.fitDist(d, tx, false, false, null, null, false, floor);
      if (!(free.p[j] < 0)) { ok(f.p[j] === free.p[j], `${key}: a minimum already at or above 0 is untouched`); continue; }
      ok(f.ok && f.p[j] === 0 && f.floorParam === j && f.k === free.k - 1 && IA.regularCount(f) === IA.regularCount(free) - (d.orderStat && d.orderStat.indexOf(j) >= 0 ? 0 : 1),
         `${key}: a minimum of ${free.p[j].toFixed(3)} is held at 0 and counted nowhere (k ${free.k} to ${f.k})`);
      ok(IA.fitCdf(f)(0) === 0, `${key}: and nothing lies below 0`);
    }
  }

  /* An exact 0 in the default mode: the families that cannot produce it are cut. */
  {
    const zx = gx.map(v => v + 0.3); zx[0] = 0;
    for (const key of ['gamma', 'weibull', 'lognormal', 'triangular', 'beta']) {
      const d = D[key], f = IA.fitDist(d, zx, true, false, null, null, false, floor);
      ok(f.ok && f.cutForZero && IA.isCut(f) && IA.fitCdf(f)(0) === 0 && f.opts.cut0,
         `${key}: with a value of exactly 0, it is cut off at zero (cut ${f.ok ? (100 * f.cutMass).toFixed(1) : '-'}%) and its bootstrap cuts too`);
    }
    const e = IA.fitDist(D.expo, zx, true, false, null, null, false, floor);
    ok(e.ok && !e.cutForZero && e.shift === 0, 'the exponential produces a 0 itself and is not cut');
    const g0 = IA.fitDist(D.gamma, zx, false, false, null, null, false, floor);
    ok(!g0.ok, 'with the shift off, a gamma is left to fail, as it starts at 0 by request');
  }

  /* Recorded ranges and the mirror image. */
  {
    const rx = gx.map(v => Math.round(v)), rec = IA.recordingRec(IA.summarize(rx), 'nearest');
    const f = IA.fitDist(D.normal, rx, false, false, null, null, false, { floor0: true, cut0: true, rec });
    ok(f.ok && f.rec && IA.isCut(f) && IA.fitCdf(f)(0) === 0,
       `a cut normal fits whole-number values to their ranges (cut ${f.ok ? (100 * f.cutMass).toFixed(1) : '-'}%)`);
    const lx = draw('gamma', [3, 1.5], 0, 200).map(v => Math.max(0, 12 - v)).filter(v => v >= 0);
    const m = IA.fitDist(D.gamma, lx, true, false, null, null, true, cutOpts);
    const Fm = IA.fitCdf(m);
    ok(m.ok && m.reflect && IA.isCut(m) && Fm(0) === 0 && Fm(m.shift) === 1 && IA.fitQuantile(m)(0.001) >= 0,
       `a mirrored gamma, which always reaches below 0, is cut there (cut ${m.ok ? (100 * m.cutMass).toFixed(2) : '-'}%)`);
  }

  /* The exports. Arena, Simio, and AnyLogic draw the Weibull and the
     log-logistic exactly from one uniform; AnyLogic's line is JavaScript as
     written once uniform is defined, and so it is run here. Every other
     family's line in those tools is the uncut model with a note on drawing
     again. R, MATLAB, and Python draw every family exactly. */
  {
    const wb = draw('weibull', [3, 1.4], -1.5, 200), lf = draw('gamma', [3, 1.5], 0, 200).map(v => Math.max(0.001, 12 - v));
    const exactCases = [['Weibull', IA.fitDist(D.weibull, wb, true, false, null, null, false, cutOpts)],
                        ['log-logistic', IA.fitDist(D.loglogistic, wb, true, false, null, null, false, cutOpts)],
                        ['mirrored Weibull', IA.fitDist(D.weibull, lf, true, false, null, null, true, cutOpts)],
                        ['mirrored log-logistic', IA.fitDist(D.loglogistic, lf, true, false, null, null, true, cutOpts)]];
    for (const [what, f] of exactCases) {
      if (!IA.isCut(f)) { ok(false, `${what}: expected a cut fit for the export check`); continue; }
      const ex = IA.expressions(f), F = IA.fitCdf(f), ur = IA.MRG32k3a(16800);
      const fn = new Function('uniform', 'return ' + ex.anylogic), y = [];
      for (let i = 0; i < 40000; i++) y.push(fn(() => ur()));
      y.sort((a, b) => a - b);
      const ks = IA.ksStat(y, F, () => 0).D;
      ok(ex.exact.arena && ex.exact.simio && ex.exact.anylogic && y[0] >= 0 && ks < 1.63 / Math.sqrt(40000) &&
         /UNIF\(0, 1\)/.test(ex.arena) && (ex.arena.match(/UNIF/g) || []).length === 1,
         `${what} cut at 0: one exact expression with one uniform in each tool; AnyLogic's 40000 draws match the cut CDF (D = ${ks.toFixed(4)})`);
    }
    const nf = IA.fitDist(D.normal, wb, false, false, null, null, false, cutOpts), ne = IA.expressions(nf);
    ok(!ne.exact.arena && ne.arena === IA.expressions(Object.assign({}, nf, { cut: null })).arena &&
       /Decide module/.test(ne.notes.arena) && /draw again/.test(ne.notes.simio) && /while \(v < 0\)/.test(ne.notes.anylogic),
       'a cut normal\'s Arena, Simio, and AnyLogic lines are the uncut model, each with a note on drawing again');
    ok(/runif\(n\)/.test(ne.r) && /qnorm/.test(ne.r) && /norminv/.test(ne.matlab) && /stats\.norm\.ppf/.test(ne.python) &&
       ne.exact.r && ne.exact.matlab && ne.exact.python,
       'and its R, MATLAB, and Python lines invert the cut model');
    ok(IA.nortaQuantile(nf, 'arena', 'Z', 'U').expr === null &&
       /inverse of the normal CDF/.test(IA.nortaQuantile(nf, 'arena', 'Z', 'U').why) &&
       IA.nortaQuantile(exactCases[0][1], 'arena', 'Z', 'U').expr !== null,
       'NORTA gives a cut Weibull an Arena block and refuses a cut normal one, for want of the normal quantile');
    for (const [what, f] of [['normal', nf], ['mirrored Weibull', exactCases[2][1]]]) {
      const ex = IA.expressions(f), Q = IA.fitQuantile(f), qs = [0.05, 0.25, 0.5, 0.75, 0.95];
      const want = qs.map(q => Q(q)), spread = want[3] - want[1];
      for (const [lang, cmd, args, ext, code] of [
        ['R', 'Rscript', ['--vanilla'], 'R', 'set.seed(1); n <- 200000\nx <- ' + ex.r + '\ncat(min(x), quantile(x, c(' + qs.join(',') + '), names = FALSE))\n'],
        ['Python', 'python3', ['-I'], 'py', 'import numpy as np\nfrom scipy import stats\nnp.random.seed(1); n = 200000\nx = ' + ex.python +
          '\nprint(np.min(x), *np.quantile(x, [' + qs.join(',') + ']))\n']]) {
        const res = runScript(cmd, args, code, ext);
        if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
        const v = res.out.trim().split(/\s+/).map(Number);
        const err = v.length === 6 ? Math.max(...want.map((w, i) => Math.abs(v[i + 1] - w))) / spread : NaN;
        ok(res.status === 0 && v[0] >= 0 && err < 0.02,
           `${lang}'s line for the cut ${what}: 200000 draws, none below 0, quantiles within ${(100 * err).toFixed(2)}% of the spread`,
           res.out.slice(-300));
      }
    }
    /* The scripts maximize the cut likelihood from the page's estimates. */
    const zx = gx.map(v => v + 0.3); zx[0] = 0;
    const rx = gx.map(v => Math.round(v)), rrec = IA.recordingRec(IA.summarize(rx), 'nearest');
    const scriptCases = [['cut normal', nf, wb], ['cut mirrored Weibull', exactCases[2][1], lf],
                         ['cut normal fitted to ranges', IA.fitDist(D.normal, rx, false, false, null, null, false, { ...cutOpts, rec: rrec }), rx],
                         ['gamma cut for an exact 0', IA.fitDist(D.gamma, zx, true, false, null, null, false, floor), zx]];
    for (const [what, f, data] of scriptCases) {
      if (!IA.isCut(f)) { ok(false, `${what}: expected a cut fit for the script check`); continue; }
      const sp = IA.reproScripts(f, data, 7, 20);
      ok(sp.r.includes('truncated below zero') && sp.python.includes('truncated below zero') && sp.matlab.includes('truncated below zero'),
         `${what}: the scripts in all three languages say the model is truncated below zero`);
      for (const [lang, cmd, args, ext, code] of [['R', 'Rscript', ['--vanilla'], 'R', sp.r], ['Python', 'python3', ['-I'], 'py', sp.python]]) {
        const res = runScript(cmd, args, code, ext);
        if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
        const agree = (res.out.match(/\bagrees\b/g) || []).length, differ = (res.out.match(/\bDIFFERS\b/g) || []).length;
        ok(res.status === 0 && differ === 0 && agree >= 4,
           `${lang} script for the ${what}: ${agree} values agree with the page, ${differ} differ`, res.out.slice(-600));
      }
    }
  }

  /* A start that runs off stops JOHNSON_EDGE ranges below the data: a
     log-logistic on values from a normal(1, 1.2) truncated below zero ran
     to a start of -66488 without the wall, and its export lines drifted. */
  {
    const uw = IA.MRG32k3a(16905), tn = [];
    while (tn.length < 150) { const v = 1 + 1.2 * D.normal.sample(uw, [0, 1]); if (v >= 0.005) tn.push(Number(v.toFixed(2))); }
    const st = IA.summarize(tn), wall = st.min - 20 * (st.max - st.min);
    const fl = IA.fitDist(D.loglogistic, tn, true, false, null, null, false, cutOpts);
    const fn = new Function('uniform', 'return ' + IA.expressions(fl).anylogic), ur = IA.MRG32k3a(16920), y = [];
    for (let i = 0; i < 40000; i++) y.push(fn(() => ur()));
    y.sort((a, b) => a - b);
    const ks = IA.ksStat(y, IA.fitCdf(fl), () => 0).D;
    ok(fl.ok && IA.isCut(fl) && fl.startLimit && fl.shift >= wall && fl.shift < wall + 0.01 * (st.min - wall) + 1e-9 &&
       ks < 1.63 / Math.sqrt(y.length),
       `a log-logistic whose start runs off stops at ${fl.ok ? fl.shift.toFixed(2) : '-'}, 20 ranges below the data, ` +
       `flagged, and its AnyLogic line still draws the model (D = ${ks.toFixed(4)})`);
    const sp = IA.reproScripts(fl, tn, 7, 20);
    for (const [lang, cmd, args, ext, code] of [['R', 'Rscript', ['--vanilla'], 'R', sp.r], ['Python', 'python3', ['-I'], 'py', sp.python]]) {
      const res = runScript(cmd, args, code, ext);
      if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
      const differ = (res.out.match(/\bDIFFERS\b/g) || []).length, agree = (res.out.match(/\bagrees\b/g) || []).length;
      ok(res.status === 0 && differ === 0 && agree >= 3,
         `${lang} script for that log-logistic, held to the same wall: ${agree} values agree with the page, ${differ} differ`,
         res.out.slice(-600));
    }
  }

  /* The bootstrap's calibration under a true null (jobs cutCalib). */
  {
    const R = CALIB_R, se = Math.sqrt(0.05 * 0.95 / R), band = 4 * se + 0.01;
    for (const [what, key] of [['normal(1, 2) cut at 0', 'cutNormal'], ['gamma(2, 1.5) from -1, cut at 0', 'cutGamma'],
                               ['gamma(2, 3) from -2, cut at 0, recorded to 0.1 (n = 200), in the default mode', 'cutZero']]) {
      const { rejD, rejA, used, cut } = await pending[key];
      const rD = rejD / used, rA = rejA / used;
      ok(Math.abs(rD - 0.05) < band && Math.abs(rA - 0.05) < band,
         `${what}: K-S rejects ${(100 * rD).toFixed(1)}%, A-D ${(100 * rA).toFixed(1)}% ` +
         `(nominal 5%, band +/-${(100 * band).toFixed(1)}%; ${cut} of ${used} fits cut${key === 'cutZero' ? ' for an exact 0' : ''})`);
    }
  }
}

/* ══════════════════════════════════════════════════════════════════════
   16f. EXACT ZEROS SET ASIDE

   The page fits the values above 0 and writes a lump at 0, with
   probability n0/n, into every tool's line (withZeroLump). The checks: the
   lines' form in each tool, and draws from the AnyLogic line (as
   JavaScript) and the R and Python lines, whose share of zeros and whose
   values above 0 must match the lump and the model. Also the truncated
   beta's lower end, which on exact zeros has to stay clear of 0.
   ══════════════════════════════════════════════════════════════════════ */
section('16f. exact zeros set aside');
{
  const D = IA.DISTS, u = IA.MRG32k3a(16900), above = [];
  for (let i = 0; i < 150; i++) above.push(Number((D.gamma.sample(u, [2, 1.5]) + 0.01).toFixed(2)));
  const n0 = 20, n = above.length + n0, p0 = n0 / n;
  const withZeros = Array(n0).fill(0).concat(above);

  /* A block of exact zeros, every family truncated below zero for them: the
     beta's lower end stays a thousandth of the range below 0, and its lines
     are written in plain decimals. */
  const fb = IA.fitDist(D.beta, withZeros, false, false, null, null, false, { floor0: true });
  const range = Math.max(...withZeros);
  ok(fb.ok && Number.isFinite(fb.ll) && fb.p[2] <= -1e-3 * range + 1e-12 && !/\de[-+]?\d/.test(IA.expressions(fb).arena),
     `on a block of zeros, the truncated beta's lower end, ${fb.ok ? fb.p[2].toExponential(3) : '-'}, stays clear of 0, ` +
     'and its Arena line has no e-notation');

  const fg = IA.fitDist(D.gamma, above, true, false, null, null, false, { floor0: true });
  const ex = IA.withZeroLump(IA.expressions(fg), n0, n), P = IA.num(p0, 10);
  ok(ex.arena === '(UNIF(0, 1) >= ' + P + ') * (' + IA.expressions(fg).arena + ')' &&
     /^Math\.If\(Random\.Uniform\(0, 1\) < /.test(ex.simio) && /^\(uniform\(0, 1\) < .* \? 0\.0 : /.test(ex.anylogic) &&
     /^ifelse\(runif\(n\) < /.test(ex.r) && /^\(rand\(n, 1\) >= .*\) \.\* \(/.test(ex.matlab) &&
     /^np\.where\(np\.random\.rand\(n\) < .*\.rvs\(size=n\)\)$/.test(ex.python),
     'each tool\'s line draws 0 with probability n0/n and the model otherwise; SciPy\'s frozen model is drawn with rvs');
  ok(['arena', 'simio', 'anylogic', 'r', 'matlab', 'python'].every(t => ex.notes[t].startsWith('With probability ' + P)),
     'and each note says so first');

  /* The AnyLogic line of an exact truncated Weibull, run as JavaScript, on
     values from a normal(1, 1.2) truncated below zero. */
  const uw = IA.MRG32k3a(16905), tn = [];
  while (tn.length < 150) { const v = 1 + 1.2 * D.normal.sample(uw, [0, 1]); if (v >= 0.005) tn.push(Number(v.toFixed(2))); }
  const fw = IA.fitDist(D.weibull, tn, true, false, null, null, false, { floor0: true, cut0: true });
  const exw = IA.withZeroLump(IA.expressions(fw), n0, n), ur = IA.MRG32k3a(16910);
  const fn = new Function('uniform', 'return ' + exw.anylogic), draws = [];
  for (let i = 0; i < 40000; i++) draws.push(fn(() => ur()));
  const zeros = draws.filter(v => v === 0).length, rest = draws.filter(v => v !== 0).sort((a, b) => a - b);
  const zse = Math.sqrt(p0 * (1 - p0) / draws.length), ksw = IA.ksStat(rest, IA.fitCdf(fw), () => 0).D;
  ok(IA.isCut(fw) && Math.abs(zeros / draws.length - p0) < 4 * zse && ksw < 1.63 / Math.sqrt(rest.length),
     `AnyLogic's line for a truncated Weibull with a lump: ${(100 * zeros / draws.length).toFixed(2)}% zeros ` +
     `(lump ${(100 * p0).toFixed(2)}%), and the rest match the model (D = ${ksw.toFixed(4)})`);

  /* The R and Python lines, 200000 draws each. */
  const Q = IA.fitQuantile(fg), qs = [0.05, 0.25, 0.5, 0.75, 0.95];
  const want = qs.map(q => Q(q)), spread = want[3] - want[1];
  for (const [lang, cmd, args, ext, code] of [
    ['R', 'Rscript', ['--vanilla'], 'R', 'set.seed(1); n <- 200000\nx <- ' + ex.r +
      '\ny <- x[x != 0]\ncat(mean(x == 0), quantile(y, c(' + qs.join(',') + '), names = FALSE))\n'],
    ['Python', 'python3', ['-I'], 'py', 'import numpy as np\nfrom scipy import stats\nnp.random.seed(1); n = 200000\nx = ' + ex.python +
      '\ny = x[x != 0]\nprint(np.mean(x == 0), *np.quantile(y, [' + qs.join(',') + ']))\n']]) {
    const res = runScript(cmd, args, code, ext);
    if (!res) { console.log(`  (skipped: ${lang} is not installed)`); continue; }
    const v = res.out.trim().split(/\s+/).map(Number);
    const err = v.length === 6 ? Math.max(...want.map((w, i) => Math.abs(v[i + 1] - w))) / spread : NaN;
    ok(res.status === 0 && Math.abs(v[0] - p0) < 4 * Math.sqrt(p0 * (1 - p0) / 200000) && err < 0.02,
       `${lang}'s line for a gamma with a lump: ${(100 * v[0]).toFixed(2)}% zeros (lump ${(100 * p0).toFixed(2)}%), ` +
       `the rest within ${(100 * err).toFixed(2)}% of the spread of the model's quantiles`, res.out.slice(-300));
  }
}

/* ══════════════════════════════════════════════════════════════════════
   17. ARRIVAL PROCESSES
   ══════════════════════════════════════════════════════════════════════ */
section('17. arrival-process analysis');
{
  const gaps = IA.interarrivals([5, 1, 9, 3]);
  ok(gaps.sorted.join(',') === '1,3,5,9', 'timestamps are sorted before differencing');
  ok(gaps.gaps.join(',') === '2,2,4', 'gaps are the differences of the sorted times');

  /* A homogeneous Poisson process must not be flagged as nonstationary
     more than about 5% of the time. */
  let flagged = 0, R = 200;
  for (let rep = 0; rep < R; rep++) {
    const u = IA.MRG32k3a(60000 + rep);
    let t = 0; const times = [];
    while (true) { t += -4 * Math.log(u()); if (t >= 480) break; times.push(t); }
    const prof = IA.rateProfile(times, 48, 0, 480);
    const st = IA.stationarityTest(prof);
    if (st && st.ok && st.p < 0.05) flagged++;
  }
  const rate = flagged / R;
  ok(Math.abs(rate - 0.05) < 4 * Math.sqrt(0.05 * 0.95 / R) + 0.01,
     `a constant-rate process is flagged ${(100 * rate).toFixed(1)}% of the time (nominal 5%)`);

  /* And a rate that genuinely changes must be caught almost every time. */
  let caught = 0;
  for (let rep = 0; rep < 60; rep++) {
    const u = IA.MRG32k3a(61000 + rep);
    let t = 0; const times = [];
    const lamMax = 0.8, lam = s2 => 0.1 + 0.7 * Math.exp(-Math.pow((s2 - 240) / 50, 2));
    while (true) { t += -Math.log(u()) / lamMax; if (t >= 480) break; if (u() < lam(t) / lamMax) times.push(t); }
    const st = IA.stationarityTest(IA.rateProfile(times, 48, 0, 480));
    if (st && st.ok && st.p < 0.05) caught++;
  }
  ok(caught >= 57, `a peaked rate is detected in ${caught} of 60 runs`);

  /* Rate arithmetic. */
  const prof = IA.rateProfile([0.5, 1.5, 2.5, 12, 13], 10, 0, 20);
  ok(prof.k === 2, 'two intervals of width 10 span [0, 20]');
  ok(prof.rows[0].n === 3 && prof.rows[1].n === 2, 'arrivals fall in the right intervals');
  close(prof.rows[0].rate, 0.3, 1e-12, 'rate = count / width');
  close(prof.rows[0].se, Math.sqrt(3) / 10, 1e-12, 'standard error = sqrt(count) / width');

  /* ── The two routes to a constant rate ─────────────────────────── */
  {
    /* chi-square quantiles, against the published table, since both exact
       intervals are built on them. */
    const CHI = [[1, 0.95, 3.841459], [10, 0.95, 18.307038], [10, 0.025, 3.246973],
                 [30, 0.975, 46.979242], [100, 0.05, 77.929465]];
    for (const [df, pr, want] of CHI) {
      close(IA.chiSqQuantile(pr, df), want, 2e-6,
        `chi-square quantile at ${pr} on ${df} df matches the published table`);
    }

    const g = IA.generateArrivals('homog', [0.25], 4000, 4242);
    const r = IA.rateMLE(g.times);
    /* The gap route must BE the exponential MLE, not merely agree with it. */
    const gaps = IA.interarrivals(g.times).gaps;
    const ef = IA.fitDist(IA.DISTS.expo, gaps, false, false);
    close(r.lamGap, 1 / ef.p[0], 1e-13,
      'the gap-route rate is exactly 1 / (the exponential MLE fitted to the gaps)');
    close(r.meanGap, ef.p[0], 1e-13, 'and the mean gap is exactly that fitted mean');
    /* The count route is the pooled Poisson MLE: total count over total
       width, where the window read off the data opens at the first arrival
       and so holds the m = n - 1 arrivals after it. */
    close(r.lamCount, r.m / r.T, 1e-15, 'the count-route rate is (n - 1) / T');
    /* Pooling the section-3 block estimates must give the same thing. */
    {
      const prof = IA.rateProfile(g.times, 200, g.times[0], g.times[g.times.length - 1]);
      let tot = 0, wid = 0;
      for (const row of prof.rows) { tot += row.n; wid += row.width; }
      close(tot / wid, r.lamCount, 1e-12,
        'and pooling the per-block Poisson estimates gives that same number');
    }
    /* Counting the same arrivals, the two routes give the same rate. */
    close(r.lamGap, r.lamCount, 1e-13, 'the gap and count routes give the same rate');
    /* A window read off the data leaves its opening arrival out of the
       counts, and one known to open earlier counts every arrival. */
    {
      const own = IA.rateProfile([0, 1, 2, 2, 5], 5, 0, 5);
      ok(own.rows[0].n === 4 && own.n === 4,
        'the arrival that opens the window is not counted in it (one of several tied there)');
      const known = IA.rateProfile([1, 2, 2, 5], 5, 0, 5);
      ok(known.rows[0].n === 4 && known.n === 4, 'a window opening before the first arrival counts all of them');
    }
    /* Both must bracket the truth. */
    ok(r.loGap < 0.25 && r.hiGap > 0.25, `gap interval [${r.loGap.toFixed(5)}, ${r.hiGap.toFixed(5)}] covers the true 0.25`);
    ok(r.loCount < 0.25 && r.hiCount > 0.25, `count interval [${r.loCount.toFixed(5)}, ${r.hiCount.toFixed(5)}] covers the true 0.25`);

    /* Coverage, which is the claim an interval actually makes. */
    let covered = 0, R = 600;
    for (let rep = 0; rep < R; rep++) {
      const gg = IA.generateArrivals('homog', [0.3], 300, 740000 + rep);
      if (!gg.ok) continue;
      const rr = IA.rateMLE(gg.times);
      if (rr.loGap <= 0.3 && rr.hiGap >= 0.3) covered++;
    }
    const cov = covered / R;
    ok(Math.abs(cov - 0.95) < 4 * Math.sqrt(0.95 * 0.05 / R) + 0.01,
      `the exact gap interval covers the true rate ${(100 * cov).toFixed(1)}% of the time (nominal 95%)`);
  }

  /* ── The arrival-process generator ─────────────────────────────── */
  for (const key of IA.ARRIVAL_KEYS) {
    const spec = IA.ARRIVAL_PROCESSES[key], p = spec.params.map(q => q.def), T = 480;
    const g = IA.generateArrivals(key, p, T, 20260819);
    ok(g.ok, `${key}: generates`, g.ok ? '' : g.msg);
    if (!g.ok) continue;
    /* Thinning must produce about the number of arrivals the rate function
       integrates to. The integral is done by fine quadrature, which is an
       independent calculation from the generator's own. */
    const lam = spec.rate(p, T);
    let expected = 0;
    const M = 40000;
    for (let i = 0; i < M; i++) expected += lam((i + 0.5) * T / M) * (T / M);
    const se = Math.sqrt(expected);
    ok(Math.abs(g.times.length - expected) < 4 * se,
      `${key}: ${g.times.length} arrivals against an expected ${expected.toFixed(1)} (4 SE = ${(4 * se).toFixed(1)})`);
    /* Times must lie inside the window and come out sorted. */
    let ordered = true;
    for (let i = 1; i < g.times.length; i++) if (g.times[i] < g.times[i - 1]) ordered = false;
    ok(ordered, `${key}: the times come out in order`);
    ok(g.times[0] >= 0 && g.times[g.times.length - 1] < T, `${key}: every time lies inside [0, ${T})`);
    /* And the local rate must track lambda(t): counts in the first and last
       thirds should be in the ratio the rate function says. */
    const third = T / 3;
    let n1 = 0, n3 = 0;
    for (const t of g.times) { if (t < third) n1++; else if (t >= 2 * third) n3++; }
    let e1 = 0, e3 = 0;
    for (let i = 0; i < M; i++) {
      const t = (i + 0.5) * T / M;
      if (t < third) e1 += lam(t) * (T / M);
      else if (t >= 2 * third) e3 += lam(t) * (T / M);
    }
    ok(Math.abs(n1 - e1) < 4 * Math.sqrt(e1) + 2 && Math.abs(n3 - e3) < 4 * Math.sqrt(e3) + 2,
      `${key}: local counts follow lambda(t) (first third ${n1} vs ${e1.toFixed(1)}, ` +
      `last third ${n3} vs ${e3.toFixed(1)})`);
  }
  /* Reproducibility, and that the parameters actually matter. */
  {
    const a = IA.generateArrivals('peak', [0.1, 0.6, 210, 45], 480, 5);
    const b = IA.generateArrivals('peak', [0.1, 0.6, 210, 45], 480, 5);
    const c = IA.generateArrivals('peak', [0.1, 0.6, 210, 45], 480, 6);
    ok(a.times.join(',') === b.times.join(','), 'the same seed generates the same arrivals');
    ok(a.times.join(',') !== c.times.join(','), 'a different seed generates different arrivals');
    const flat = IA.generateArrivals('peak', [0.25, 0, 210, 45], 480, 5);
    const st = IA.stationarityTest(IA.rateProfile(flat.times, 48, 0, 480));
    ok(st.ok && st.p > 0.01, `a peak of height zero is indistinguishable from constant (p = ${st.p.toFixed(3)})`);
  }
  /* The generated homogeneous process must not be flagged more often than
     the test's own size allows, and the peaked one must be caught. */
  {
    let flagged = 0, caught = 0, R = 200;
    for (let rep = 0; rep < R; rep++) {
      const h = IA.generateArrivals('homog', [0.25], 480, 720000 + rep);
      const sh = IA.stationarityTest(IA.rateProfile(h.times, 48, 0, 480));
      if (sh && sh.ok && sh.p < 0.05) flagged++;
    }
    for (let rep = 0; rep < 60; rep++) {
      const k = IA.generateArrivals('peak', [0.1, 0.6, 210, 45], 480, 730000 + rep);
      const sk = IA.stationarityTest(IA.rateProfile(k.times, 48, 0, 480));
      if (sk && sk.ok && sk.p < 0.05) caught++;
    }
    const rate = flagged / R;
    ok(Math.abs(rate - 0.05) < 4 * Math.sqrt(0.05 * 0.95 / R) + 0.01,
      `generated constant-rate processes are flagged ${(100 * rate).toFixed(1)}% of the time (nominal 5%)`);
    ok(caught >= 54, `and the generated peak is caught in ${caught} of 60 runs`);
  }
  /* Validation. */
  ok(IA.validateArrivalParams('homog', [-1], 480) !== null, 'a negative rate is refused');
  ok(IA.validateArrivalParams('homog', [0.25], 0) !== null, 'a zero-length window is refused');
  ok(IA.validateArrivalParams('homog', [0.25], 480) === null, 'and sensible settings are accepted');
  ok(!IA.generateArrivals('homog', [1e-9], 480, 1).ok, 'a rate too low to produce arrivals is reported');

  /* ── The sanity flags on pasted timestamps ─────────────────────── */
  {
    const asc = IA.interarrivals([1, 4, 9, 13]);
    ok(asc.wasAscending === true && asc.negatives === 0 && asc.ties === 0,
       'clean timestamps raise no flags');
    const jumbled = IA.interarrivals([5, 1, 9, 3]);
    ok(jumbled.wasAscending === false, 'out-of-order input is flagged (it is usually a column of gaps)');
    ok(jumbled.sorted.join(',') === '1,3,5,9', 'and it is still sorted and analyzed');
    const neg = IA.interarrivals([-10, -4, 0, 6]);
    ok(neg.negatives === 2, 'negative times are counted');
    ok(neg.gaps.join(',') === '6,4,6', 'and are NOT skipped: the gaps are unaffected by the origin');
    /* Translation invariance is the reason negatives are kept rather than
       dropped, so it is asserted rather than assumed. */
    const shifted = IA.interarrivals([-10, -4, 0, 6].map(v => v + 1000));
    ok(shifted.gaps.join(',') === neg.gaps.join(','),
       'moving the time origin changes nothing about the gaps');
    const p1 = IA.rateProfile([-10, -4, 0, 6], 8, -10, 6);
    const p2 = IA.rateProfile([990, 996, 1000, 1006], 8, 990, 1006);
    ok(p1.rows.map(r => r.n).join(',') === p2.rows.map(r => r.n).join(','),
       'and nothing about the rate profile either');
    const tied = IA.interarrivals([1, 2, 2, 3, 5, 5, 5]);
    ok(tied.ties === 3, `simultaneous arrivals are counted (${tied.ties} of them)`);
  }

  /* ── Durations written as clock time (tab 1) ───────────────────── */
  {
    /* Two parts carry the same arithmetic under either convention; what
       differs is the unit the answer is in. Three parts genuinely differ. */
    close(IA.toClockDuration('2:45', 'ms'), 2.75, 1e-12, 'MM:SS 2:45 = 2.75 minutes');
    close(IA.toClockDuration('2:45', 'hm'), 2.75, 1e-12, 'HH:MM 2:45 = 2.75 hours');
    close(IA.toClockDuration('1:30:00', 'ms'), 90, 1e-12, 'MM:SS convention: 1:30:00 = 90 minutes');
    close(IA.toClockDuration('1:30:00', 'hm'), 1.5, 1e-12, 'HH:MM convention: 1:30:00 = 1.5 hours');
    close(IA.toClockDuration('1:30:00', 'ms') / IA.toClockDuration('1:30:00', 'hm'), 60, 1e-12,
      'and the two differ by exactly the factor 60');
    close(IA.toClockDuration('0:45.5', 'ms'), 45.5 / 60, 1e-12, 'a fractional second is allowed');
    close(IA.toClockDuration('90:00', 'ms'), 90, 1e-12, 'a value past 59 minutes is allowed');
    ok(Number.isNaN(IA.toClockDuration('4.2', 'ms')), 'a plain number is not a clock duration');
    ok(Number.isNaN(IA.toClockDuration('2:75', 'ms')), 'an impossible second is rejected');
    ok(Number.isNaN(IA.toClockDuration('', 'ms')), 'an empty cell is not a duration');
    /* A column converts only when every cell is clock-shaped, or one
       series would silently mix minutes with bare numbers. */
    const all = IA.columnDurations(['2:45', '0:30', '1:15'], 'ms');
    ok(all.clock === true && all.unit === 'minutes' &&
       all.values.join(',') === '2.75,0.5,1.25', 'an all-clock column converts');
    const mixed = IA.columnDurations(['2:45', '4.2'], 'ms');
    ok(mixed.clock === false && mixed.values.join(',') === '4.2',
       'a column mixing clock and plain values stays numeric');
    const plain = IA.columnDurations(['1.5', '2.5'], 'ms');
    ok(plain.clock === false && plain.values.join(',') === '1.5,2.5',
       'a plain numeric column is untouched');
    ok(IA.columnDurations(['2:45', '0:30'], 'hm').unit === 'hours',
       'and the reported unit follows the convention');
  }

  /* Clock times. */
  close(IA.toClockMinutes('08:05'), 485, 1e-12, 'clock time 08:05');
  close(IA.toClockMinutes('08:05:30'), 485.5, 1e-12, 'clock time 08:05:30');
  close(IA.toClockMinutes('1:15 pm'), 795, 1e-12, 'clock time 1:15 pm');
  close(IA.toClockMinutes('12:30 am'), 30, 1e-12, 'clock time 12:30 am');
  ok(Number.isNaN(IA.toClockMinutes('4.5')), 'a bare number is not a clock time');
  ok(Number.isNaN(IA.toClockMinutes('08:75')), 'an impossible minute is rejected');
  const ct = IA.columnTimes(['08:00', '08:30', '09:15']);
  ok(ct.clock === true && ct.values.join(',') === '480,510,555', 'a column of clock times converts');
  const cn = IA.columnTimes(['1.5', '08:30']);
  ok(cn.clock === false, 'a column mixing numbers and clock times is read as numbers');
  /* And a column of clock times must not lose its first entry to the
     header test. */
  const ptc = IA.parseTable('08:00:10\n08:00:21\n08:04:44\n');
  ok(ptc.header === false && IA.columnTimes(ptc.cols[0]).values.length === 3,
     'a bare column of clock times keeps all three rows');
}

/* ══════════════════════════════════════════════════════════════════════
   17b. COUNTS RECORDED PER INTERVAL

   A tally sheet gives counts, not times. Each count is Poisson with the
   overall rate times its own width under a constant rate; intervals merge
   into wider ones and never split; a break when nobody counted is no part
   of the window. Times and gaps go through rateProfile and
   stationarityTest exactly as before.
   ══════════════════════════════════════════════════════════════════════ */
section('17b. counts per interval');
{
  /* Reading the two forms. */
  const a = IA.countIntervals([3, 5, 2, 4, 6, 1], 15, 480);
  ok(a.ok && a.rows.length === 6 && a.rows[0].from === 480 && a.rows[5].to === 570 && a.rows[2].n === 2,
     'one column of counts and a width lay the intervals end to end from the start');
  ok(IA.countIntervals([1, 2], 10).rows[0].from === 0, 'without a start, the first interval starts at 0');
  ok(!IA.countIntervals([1, 2.5], 10).ok && !IA.countIntervals([1, -1], 10).ok && !IA.countIntervals([1, 2], 0).ok,
     'a count that is not a whole number 0 or above, or a missing width, is refused');
  const b = IA.countIntervalsFromColumns([540, 480, 510, 780], [600, 510, 540, 840], [9, 4, 6, 7]);
  ok(b.ok && b.rows.map(r => r.from).join(',') === '480,510,540,780', 'start, end, and count columns are put in time order');
  ok(!IA.countIntervalsFromColumns([0, 10], [12, 20], [1, 2]).ok, 'overlapping intervals are refused');
  ok(!IA.countIntervalsFromColumns([0, 10], [10, NaN], [1, 2]).ok, 'a row missing its end is refused rather than skipped');
  ok(!IA.countIntervalsFromColumns([10], [10], [1]).ok, 'an interval that ends where it starts is refused');

  /* As recorded, merged, partial, and breaks. */
  const pa = IA.countProfile(a.rows, 0);
  ok(pa.k === 6 && pa.width === 15 && pa.rows.every(r => r.full && !r.partial) && pa.n === 21 && pa.counted === 90,
     'as recorded, each count is a row of its own, all full at the common width');
  close(pa.overall, 21 / 90, 1e-12, 'the overall rate is the total count over the time counted');
  const p30 = IA.countProfile(a.rows, 30);
  ok(p30.merged && p30.k === 3 && p30.rows.map(r => r.n).join(',') === '8,6,7', 'merged to 30, adjacent counts add');
  close(p30.rows[0].rate, 8 / 30, 1e-12, 'a merged row\'s rate is its count over its width');
  const p45 = IA.countProfile(a.rows, 45);
  ok(p45.k === 2 && p45.rows.every(r => r.full), 'merged to 45, three counts to a row');
  const p60 = IA.countProfile(a.rows, 60);
  ok(p60.k === 2 && p60.rows[1].partial && p60.rows[1].width === 30 && !p60.rows[0].partial,
     'merged to 60, the last row covers only 30 of its 60 and is partial');
  const fin = IA.countProfile(a.rows, 10), cut = IA.countProfile(a.rows, 20);
  ok(!fin.ok && fin.msg === 'finer' && !cut.ok && cut.msg === 'straddle' && cut.interval.from === 495,
     'a width finer than recorded, or one that would cut an interval in two, is refused');
  const pb = IA.countProfile(b.rows, 0);
  ok(pb.breaks.length === 1 && pb.breaks[0][0] === 600 && pb.breaks[0][1] === 780 && pb.counted === 180 && !pb.width,
     'a stretch between intervals is a break, left out of the time counted');
  ok(pb.rows.every(r => !r.full), 'intervals of differing widths are not comparable counts as recorded');
  const pb60 = IA.countProfile(b.rows, 60);
  ok(pb60.ok && pb60.k === 3 && pb60.rows[0].n === 10 && pb60.rows[2].partial === false && pb60.rows[2].from === 780,
     'merged to 60, the break leaves no row, and each row keeps its own counted time');

  /* The dispersion test: with equal widths it is stationarityTest exactly. */
  {
    const u = IA.MRG32k3a(77000);
    const times = []; let t = 0;
    while ((t += -2 * Math.log(u())) < 300) times.push(t);
    const rp = IA.rateProfile(times, 30, 0, 300), st = IA.stationarityTest(rp);
    const ct = IA.countDispersionTest(IA.countProfile(IA.countIntervals(rp.rows.map(r => r.n), 30, 0).rows, 0));
    close(ct.X2, st.X2, 1e-12, 'with equal widths, the width-weighted X2 is the equal-width one');
    close(ct.p, st.p, 1e-12, 'and so is its p-value');
  }
  ok(!IA.countDispersionTest(IA.countProfile(IA.countIntervals([3, 4], 10).rows, 0)).ok, 'fewer than three intervals are not tested');

  /* Calibration with unequal widths and a break: a constant rate is flagged
     about 5% of the time, and ignoring the widths would flag it far more. */
  {
    const widths = [30, 30, 60, 60, 60, 60, 60, 30, 30, 60], starts = [], R = 600;
    let st0 = 480;
    for (let j = 0; j < widths.length; j++) { if (j === 5) st0 += 60; starts.push(st0); st0 += widths[j]; }
    let flagged = 0, naive = 0, covered = 0;
    const lam = 0.3, PO = IA.DISTS.poisson;
    for (let rep = 0; rep < R; rep++) {
      const u = IA.MRG32k3a(78000 + rep);
      const n = widths.map(w => PO.sample(u, [lam * w]));
      const iv = IA.countIntervalsFromColumns(starts, starts.map((s0, j) => s0 + widths[j]), n);
      const prof = IA.countProfile(iv.rows, 0), st = IA.countDispersionTest(prof);
      if (st.ok && st.p < 0.05) flagged++;
      /* The same counts treated as though every interval were one width. */
      const nb = n.reduce((x, y) => x + y, 0) / n.length;
      const X2 = n.reduce((x, c) => x + (c - nb) * (c - nb) / nb, 0);
      if (IA.gammaQ((n.length - 1) / 2, X2 / 2) < 0.05) naive++;
      const m = IA.countRateMLE(prof);
      if (m.lo <= lam && lam <= m.hi) covered++;
    }
    ok(Math.abs(flagged / R - 0.05) < 4 * Math.sqrt(0.05 * 0.95 / R) + 0.01,
       `a constant rate over unequal widths and a break is flagged ${(100 * flagged / R).toFixed(1)}% of the time (nominal 5%)`);
    ok(naive / R > 0.2, `ignoring the widths flags the same counts ${(100 * naive / R).toFixed(1)}% of the time`);
    ok(covered / R >= 0.94, `the Garwood interval on N/T covers the true rate in ${(100 * covered / R).toFixed(1)}% of runs (nominal 95%, at least)`);
  }
  /* And a peaked rate, counted in 15-minute tallies, is caught. */
  {
    let caught = 0;
    const PO = IA.DISTS.poisson, lamt = m => 0.2 + 0.8 * Math.exp(-Math.pow((m - 120) / 30, 2));
    for (let rep = 0; rep < 60; rep++) {
      const u = IA.MRG32k3a(79000 + rep);
      const n = [];
      for (let j = 0; j < 16; j++) { let mu = 0; for (let q = 0; q < 150; q++) mu += lamt(15 * j + (q + 0.5) * 0.1) * 0.1; n.push(PO.sample(u, [mu])); }
      const st = IA.countDispersionTest(IA.countProfile(IA.countIntervals(n, 15, 0).rows, 0));
      if (st.ok && st.p < 0.05) caught++;
    }
    ok(caught >= 57, `a peaked rate counted in tallies is detected in ${caught} of 60 runs`);
  }
  /* Counts tallied from arrival times give the rows rateProfile gives on
     a window known to open at the first interval's start. */
  {
    const u = IA.MRG32k3a(80000), times = [];
    let t = 0;
    while ((t += -Math.log(u()) / 0.4) < 240) times.push(t);
    const rp = IA.rateProfile(times, 20, 0, 240);
    const cp = IA.countProfile(IA.countIntervals(rp.rows.map(r => r.n), 20, 0).rows, 0);
    ok(cp.rows.every((r, j) => r.n === rp.rows[j].n && Math.abs(r.rate - rp.rows[j].rate) < 1e-12 &&
                                Math.abs(r.se - rp.rows[j].se) < 1e-12),
       'counts tallied from arrival times reproduce rateProfile\'s rates and standard errors');
    const mle = IA.countRateMLE(cp);
    close(mle.lam, rp.overall, 1e-12, 'and N/T is rateProfile\'s overall rate');
  }
}

/* ══════════════════════════════════════════════════════════════════════
   18. EXPORT EXPRESSIONS
   ══════════════════════════════════════════════════════════════════════
   These cannot be checked against the tools themselves, so what is
   checked is that every candidate produces every line, that the numbers
   inside them are the fitted ones, and that the conversions the page
   claims to perform -- rate versus mean, log-scale versus data-scale --
   really are performed.
   ══════════════════════════════════════════════════════════════════════ */
section('18. export expressions');
{
  const u = IA.MRG32k3a(900), x = [];
  for (let i = 0; i < 500; i++) x.push(IA.DISTS.gamma.sample(u, [2, 1.5]));
  const xi = [];
  const ui = IA.MRG32k3a(901);
  for (let i = 0; i < 500; i++) xi.push(IA.DISTS.poisson.sample(ui, [3.3]));

  for (const key of IA.CONTINUOUS_KEYS.concat(IA.DISCRETE_KEYS, IA.JOHNSON_KEYS)) {
    const d = IA.DISTS[key];
    const data = d.kind === 'discrete' ? xi : x;
    const f = IA.fitDist(d, data, false, false);
    if (!f.ok) { ok(false, `${key}: fits`, f.msg); continue; }
    const e = IA.expressions(f);
    const missing = ['arena', 'simio', 'anylogic', 'r', 'matlab', 'python'].filter(t => !e[t]);
    ok(missing.length === 0, `${key}: all six tools get an expression`,
       'missing: ' + missing.join(', '));
    const s2 = IA.reproScripts(f, data, 20260818, 2000);
    ok(!!(s2.r && s2.matlab && s2.python), `${key}: all three refit scripts are produced`);
  }

  /* The refit snippets carry model selection and the page's two figures,
     and what they emit has to be RUNNABLE: no scipy .fit on a discrete
     family (it does not exist), no fitdist on a family MATLAB cannot fit,
     and MATLAB's inline data must wrap with ... continuations, because a
     bare newline inside [ ] starts a new matrix row. All of these were
     confirmed against live R 4.6, MATLAB R2026a, and SciPy 1.17. */
  {
    const f = IA.fitDist(IA.DISTS.gamma, x, false, false);
    const s = IA.reproScripts(f, x.slice(0, 200), 20260819, 2000);
    ok(s.r.includes('AIC(f)') && s.matlab.includes('AIC') && s.python.includes('AIC'),
       'full snippets print AIC in all three languages');
    ok(s.r.includes('hist(x') && s.matlab.includes('histogram(x') && s.python.includes('plt.subplots'),
       'full snippets redraw the histogram figure');
    ok(s.r.includes('ecdf(x)') && s.matlab.includes('ecdf(x)') && s.python.includes('where="post"'),
       'full snippets redraw the CDF figure');
    ok(s.matlab.includes(' ...\n'), 'MATLAB inline data wraps with ... continuations',
       s.matlab.slice(0, 160));
    ok(s.r.includes('suppressWarnings(MASS::fitdistr'),
       "R's fit_one suppresses the optimizer's probing warnings");

    const fp = IA.fitDist(IA.DISTS.poisson, xi, false, false);
    const sp = IA.reproScripts(fp, xi, 20260819, 2000);
    ok(!sp.python.includes('.fit('), "discrete Python snippet avoids scipy's nonexistent .fit");
    ok(sp.python.includes('stats.poisson(v.mean())'), 'the Poisson MLE is closed form in Python');
    ok(sp.python.includes('atom-aware') && sp.r.includes('atom-aware'),
       'discrete snippets explain why their D exceeds the atom-aware D');

    const fg = IA.fitDist(IA.DISTS.geometric, xi, false, false);
    const sg = IA.reproScripts(fg, xi, 20260819, 2000);
    ok(sg.python.includes('loc=-1'), "the geometric Python refit shifts scipy's geom to start at 0");

    const fu = IA.fitDist(IA.DISTS.uniform, x, false, false);
    const su = IA.reproScripts(fu, x, 20260819, 2000);
    ok(su.matlab.includes("makedist('Uniform'") && !su.matlab.includes("fitdist(x(:)"),
       'the MATLAB uniform snippet uses makedist, not the unfittable fitdist');

    const ft = IA.fitDist(IA.DISTS.triangular, x, false, false);
    const st = IA.reproScripts(ft, x, 20260819, 2000);
    ok(st.matlab.includes("makedist('Triangular'"), 'the MATLAB triangular snippet uses makedist');
    ok(st.r.includes('library(triangle)'), 'the R triangular snippet attaches the triangle package');

    const fb = IA.fitDist(IA.DISTS.beta, x, false, false);
    const sb = IA.reproScripts(fb, x, 20260819, 2000);
    ok(sb.matlab.includes("fitdist((x(:) - L) / (U - L), 'Beta')"),
       'the MATLAB beta snippet rescales into [0,1] first');

    /* Data-source provenance rides above the data literal in every
       language, and only when a source is known. */
    const src = 'built-in sample "Clinic interarrivals"';
    const s5 = IA.reproScripts(f, x.slice(0, 100), 20260819, 2000, src);
    ok(s5.r.includes('# data source: ' + src) && s5.python.includes('# data source: ' + src) &&
       s5.matlab.includes('% data source: ' + src),
       'a known data source is stated in all three refit scripts');
    ok(!s.r.includes('data source:') && !s.matlab.includes('data source:'),
       'no data-source line is invented when the source is unknown');

    /* R's ks.test warns on tied continuous data, and the snippet explains
       the warning -- but only when the data actually contain ties. */
    const xt = x.slice(0, 150).map(v => Math.round(v * 100) / 100);
    const ftie = IA.fitDist(IA.DISTS.gamma, xt, false, false);
    const stie = IA.reproScripts(ftie, xt, 20260819, 2000);
    ok(new Set(xt).size < xt.length, 'the rounded test sample really has ties');
    ok(stie.r.includes('warn that ties should not be present'),
       'tied continuous data gets the ks.test ties annotation in R');
    ok(!s.r.includes('warn that ties'),
       'untied data gets no ties annotation');
  }

  /* AnyLogic takes the RATE where Arena takes the mean; the page says so,
     and the expression has to actually do it. */
  {
    const f = IA.fitDist(IA.DISTS.expo, x, false, false);
    const e = IA.expressions(f);
    const mean = f.p[0];
    ok(e.arena.includes(IA.num(mean)), `Arena carries the mean ${IA.num(mean)}`, e.arena);
    ok(e.anylogic.includes(IA.num(1 / mean)), `AnyLogic carries the rate ${IA.num(1 / mean)}`, e.anylogic);
    ok(e.r.includes('rate = ' + IA.num(1 / mean)), 'R names the rate explicitly', e.r);
    ok(e.python.includes('scale=' + IA.num(mean)), "scipy's scale is the mean", e.python);
  }
  /* Arena's LOGN takes the mean and sd of X, not of ln X. */
  {
    const f = IA.fitDist(IA.DISTS.lognormal, x, false, false);
    const [mu, sg] = f.p;
    const mX = Math.exp(mu + sg * sg / 2), sX = mX * Math.sqrt(Math.expm1(sg * sg));
    const e = IA.expressions(f);
    ok(e.arena.includes(IA.num(mX)) && e.arena.includes(IA.num(sX)),
       `Arena's LOGN is given the data-scale mean ${IA.num(mX)} and sd ${IA.num(sX)}`, e.arena);
    ok(e.r.includes('meanlog = ' + IA.num(mu)), 'R is given the log-scale mu', e.r);
    ok(e.python.includes('scale=' + IA.num(Math.exp(mu))), "scipy's scale is exp(mu)", e.python);
    ok(!e.arena.includes('meanlog'), 'and Arena is not handed a log-scale parameter');
  }
  /* Arena writes the Weibull scale first, R the shape first. */
  {
    const f = IA.fitDist(IA.DISTS.weibull, x, false, false);
    const [scale, shape] = f.p;
    const e = IA.expressions(f);
    ok(e.arena === `WEIB(${IA.num(scale)}, ${IA.num(shape)})`, 'Arena: WEIB(scale, shape)', e.arena);
    ok(e.matlab.startsWith(`wblrnd(${IA.num(scale)}, ${IA.num(shape)}`), 'MATLAB: wblrnd(scale, shape)', e.matlab);
    ok(e.r.includes(`shape = ${IA.num(shape)}`) && e.r.includes(`scale = ${IA.num(scale)}`),
       'R names both, so the order cannot bite', e.r);
  }
  /* A shift becomes an added constant in Arena. */
  {
    const shifted = x.map(v => v + 3);
    const f = IA.fitDist(IA.DISTS.expo, shifted, true, false);
    const e = IA.expressions(f);
    ok(e.arena.startsWith(IA.num(f.shift) + ' + EXPO('), 'Arena writes the shift as an added constant', e.arena);
    ok(e.python.includes('loc=' + IA.num(f.shift)), "scipy takes it as loc", e.python);
  }
  /* scipy's geometric starts at 1, so it needs loc=-1 to match this page. */
  {
    const f = IA.fitDist(IA.DISTS.geometric, xi, false, false);
    const e = IA.expressions(f);
    ok(e.python.includes('loc=-1'), "scipy's geom is shifted to start at 0", e.python);
    ok(e.arena.includes('AINT'), 'Arena gets an inverse-transform expression', e.arena);
  }
  /* A discrete uniform in Arena needs the upper end raised by one. */
  {
    const f = IA.fitDist(IA.DISTS.discreteUniform, xi, false, false);
    const e = IA.expressions(f);
    ok(e.arena.includes(IA.num(f.p[1] + 1)), 'Arena UNIF upper end is one above the largest value', e.arena);
    ok(e.python.includes(`stats.randint(${IA.num(f.p[0])}, ${IA.num(f.p[1] + 1)})`),
       "scipy's randint excludes its upper end", e.python);
    ok(/^Random\.Discrete\(\d/.test(e.simio) && !e.simio.includes('DiscreteUniform'),
       'Simio, which has no discrete uniform, gets its own discrete distribution', e.simio);
  }
  /* Simio's empirical distributions take each pair as (value, cumulative
     probability), the reverse of Arena's CONT and DISC, and so the first
     argument is the smallest value and the last is a cumulative 1. */
  {
    const xs = [1.2, 2.5, 2.5, 3.1, 4.8, 5.0, 6.7];
    const fc = IA.fitDist(IA.DISTS.empirical, xs, false, false), ec = IA.expressions(fc, xs);
    ok(ec.simio.startsWith('Random.Continuous(1.2, 0, ') && ec.simio.endsWith('6.7, 1)'),
       'Simio Random.Continuous takes value, then cumulative probability', ec.simio);
    ok(ec.arena.startsWith('CONT(0, 1.2, '), 'Arena CONT takes cumulative probability, then value', ec.arena);
    const fd = IA.fitDist(IA.DISTS.discreteEmpirical, [1, 2, 2, 3, 3, 3, 5], false, false), ed = IA.expressions(fd);
    ok(ed.simio.startsWith('Random.Discrete(1, ') && ed.simio.endsWith('5, 1)'),
       'Simio Random.Discrete takes value, then cumulative probability', ed.simio);
    ok(ed.arena.startsWith('DISC(0.14286,1,'), 'Arena DISC takes cumulative probability, then value', ed.arena);
    /* Past the longest DISC Arena is known to run, the empirical pmf gets
       no Arena line, and a note giving the number of distinct values. */
    const many = [];
    for (let v = 0; v < 150; v++) many.push(v, v);
    const em = IA.expressions(IA.fitDist(IA.DISTS.discreteEmpirical, many, false, false));
    ok(em.arena === null && /150 distinct values/.test(em.notes.arena) && em.simio.startsWith('Random.Discrete('),
       'an empirical pmf of 150 values gets no Arena line and a note, and the other tools still get the table',
       em.notes.arena);
    const el = IA.expressions({ dist: IA.DISTS.lognormal, p: [0.5, 0.6], shift: 0 });
    ok(el.simio.startsWith('Random.Lognormal('), "Simio's lognormal is written Random.Lognormal, as Simio's examples write it", el.simio);
    const sll = IA.expressions({ dist: IA.DISTS.loglogistic, p: [3, 4], shift: 0 }).simio;
    const sp6 = IA.expressions({ dist: IA.DISTS.pearson6, p: [3, 5, 4], shift: 0 }).simio;
    const ep = IA.expressions({ dist: IA.DISTS.pert, p: [0, 3, 10], shift: 0 });
    ok(ep.simio === 'Random.Pert(0, 3, 10)', 'Simio has the PERT by name: minimum, most likely, maximum', ep.simio);
    ok(ep.anylogic === 'beta(2.2, 3.8, 0, 10)' && ep.arena === '0 + 10 * BETA(2.2, 3.8)',
       'elsewhere the PERT is the beta with shapes 1 + 4(m - a)/(b - a) and 1 + 4(b - m)/(b - a)', ep.anylogic + ' | ' + ep.arena);
    ok(sll === 'Random.LogLogistic(3, 4)' && sp6 === 'Random.PearsonVI(3, 5, 4)',
       'Simio uses its native log-logistic (shape, scale) and Pearson VI (shapes, scale)', sll + ' | ' + sp6);
    /* Simio's Random.Erlang(Mean, K) takes the mean of the whole, K times
       the mean of each exponential phase. */
    const ee = IA.expressions({ dist: IA.DISTS.erlang, p: [3, 1.5], shift: 0 });
    ok(ee.simio === 'Random.Erlang(4.5, 3)', 'Simio Random.Erlang takes the mean of the whole, then k', ee.simio);
    /* Arena's GAMM, ERLA, and small-shape BETA leave out the bottom of their
       distributions, and so the Pearson lines build each gamma from an exact
       Erlang (-LN of a product of uniforms) plus BETA(f, 1 - f) * EXPO(1)
       for the fraction f of the shape, falling back to GAMM past 20. */
    const g35 = IA.arenaGamma(3.5), g3 = IA.arenaGamma(3), g04 = IA.arenaGamma(0.4), g25 = IA.arenaGamma(25.2);
    ok(g35.expr === '-LN(UNIF(0,1)*UNIF(0,1)*UNIF(0,1)) + BETA(0.5, 0.5) * EXPO(1)',
       'Arena gamma, shape 3.5: an exact Erlang of 3 plus a beta-times-exponential for the half', g35.expr);
    ok(g3.expr === '-LN(UNIF(0,1)*UNIF(0,1)*UNIF(0,1))', 'Arena gamma, shape 3: the exact Erlang alone', g3.expr);
    ok(g04.fracOnly && g04.expr === 'BETA(0.4, 0.6) * EXPO(1)', 'Arena gamma, shape 0.4: the fraction alone, flagged', g04.expr);
    ok(g25.gamm && g25.expr === 'GAMM(1, 25.2)', 'Arena gamma, shape past 20: falls back to GAMM', g25.expr);
    const e5 = IA.expressions({ dist: IA.DISTS.pearson5, p: [3, 8], shift: 0 });
    const e6 = IA.expressions({ dist: IA.DISTS.pearson6, p: [3, 5, 4], shift: 0 });
    /* AnyLogic, as runs there showed: weibull(scale, shape), lognormal(mu,
       sigma, shift), and geometric counting trials from 1; the empirical
       lines are custom distributions built in place. */
    const aw = IA.expressions({ dist: IA.DISTS.weibull, p: [4, 1.8], shift: 0 }).anylogic;
    ok(aw === 'weibull(4, 1.8)', 'AnyLogic weibull takes the scale first', aw);
    const aln = IA.expressions({ dist: IA.DISTS.lognormal, p: [1, 0.3], shift: 0 }).anylogic;
    ok(aln === 'lognormal(1, 0.3, 0)', 'AnyLogic lognormal takes mu, sigma, and a shift', aln);
    const ag = IA.expressions({ dist: IA.DISTS.geometric, p: [0.3], shift: 0 }).anylogic;
    ok(ag === 'geometric(0.3) - 1', 'AnyLogic geometric counts trials, and so 1 is subtracted', ag);
    {
      const xs = [1.2, 2.5, 2.5, 3.1, 4.8, 5.0, 6.7];
      const ac = IA.expressions(IA.fitDist(IA.DISTS.empirical, xs, false, false), xs).anylogic;
      const nums = s3 => s3.split(',').map(Number);
      const m3 = ac.match(/^new CustomDistributionContinuous\(new double\[\]\{([^}]*)\}, new double\[\]\{([^}]*)\}, new double\[\]\{([^}]*)\}, getDefaultRandomGenerator\(\)\)\.get\(\)$/);
      ok(!!m3, 'AnyLogic continuous empirical is a CustomDistributionContinuous of ranges', ac);
      if (m3) {
        const [st, en, wt] = [nums(m3[1]), nums(m3[2]), nums(m3[3])];
        ok(st.every((v, i) => en[i] > v) && st.slice(1).every((v, i) => v === en[i]),
           'its ranges have positive width and run end to end', ac);
        close(wt.reduce((u2, v) => u2 + v, 0), 1, 1e-3, 'its range probabilities sum to 1');
      }
      const ad = IA.expressions(IA.fitDist(IA.DISTS.discreteEmpirical, [1, 2, 2, 3, 3, 3, 5], false, false)).anylogic;
      ok(ad.startsWith('((Number) new CustomDistributionDiscrete(new double[]{1, 2, 3, 5}, '),
         'AnyLogic discrete empirical is a CustomDistributionDiscrete over the values', ad);
    }
    ok(!/GAMM|ERLA/.test(e5.arena) && !/GAMM|ERLA/.test(e6.arena),
       'the Arena Pearson V and VI lines do not divide by GAMM or ERLA', e5.arena + ' | ' + e6.arena);
    /* The construction's arithmetic, evaluated with exact samplers: the
       line's mean must match the model's. */
    {
      const ux = IA.MRG32k3a(4401), D2 = IA.DISTS;
      const env = { UNIF: (lo, hi) => lo + (hi - lo) * ux(), LN: Math.log, EXPO: m => -m * Math.log(ux()),
                    BETA: (aa, bb) => D2.beta.sample(ux, [aa, bb, 0, 1]), GAMM: (sc, sh) => D2.gamma.sample(ux, [sh, sc]) };
      for (const [key, p, want] of [['pearson5', [3.3, 10], 10 / 2.3], ['pearson6', [2.3, 4.3, 4], 4 * 2.3 / 3.3]]) {
        const ex = IA.expressions({ dist: D2[key], p, shift: 0 }).arena;
        const draw = new Function('UNIF', 'LN', 'EXPO', 'BETA', 'GAMM', 'return () => ' + ex)(env.UNIF, env.LN, env.EXPO, env.BETA, env.GAMM);
        let s2 = 0; const M = 200000;
        for (let i = 0; i < M; i++) s2 += draw();
        close(s2 / M, want, 0.01, `${key} Arena line, evaluated with exact samplers, averages ${(s2 / M).toFixed(4)} (model ${want.toFixed(4)})`);
      }
    }
  }
  /* CSV round trip. */
  {
    const csv = IA.toCsv([['a', 'b,c', 'd"e'], [1, 2, 3]]);
    ok(csv === 'a,"b,c","d""e"\n1,2,3\n', 'CSV quoting', JSON.stringify(csv));
  }
}

runDependence(IA, { section, ok, close });
runTimeOrder(IA, { section, ok, close });
runExports(IA, { section, ok, close });
runNorta(IA, { section, ok, close });

/* ══════════════════════════════════════════════════════════════════════
   Summary
   ══════════════════════════════════════════════════════════════════════ */
console.log('\n' + C.b('─'.repeat(60)));
console.log(C.b(`${pass} passed, ${fail} failed`));
pool.close();
if (fail) {
  console.log(C.r('\nFailures:'));
  for (const f of failures) console.log('  - ' + f);
}
process.exit(fail ? 1 : 0);

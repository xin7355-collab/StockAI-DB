#!/usr/bin/env node
/**
 * 📏 落點區間覆蓋率 —— 「八成會落在哪」樣本外實際裝進去幾成?(V83.1.2,個股機率卡那把尺的依據)
 *
 *   逐年往前(⛔ 不偷看):第 Y 年的分位數只用「結果那一天在 Y 年以前」的資料算(尾盤買、抱 h 天收盤),
 *   再數第 Y 年的訊號實際落在裡面的比例。三種做法比:
 *     cell = 機率表的 72 格(EXP-20261227-01:整體 79% 過,但很會跳的只裝到 67% → ⛔ 不能給單一股票看)
 *     A    = 依 20 日平均振幅分 5 檔(AMP_CUTS)(EXP-20261227-02 選中:牛皮 81 / 中等 80 / 很會跳 79)
 *     B    = 報酬 ÷(振幅 × √天數)標準化(過關但三組差較大)
 *   `_RANGE_TABLE` = A 用全部資料算的那一張(`scripts/embed_range_table.mjs` 嵌進 index.html)。
 *
 * 跑法:DATA_DIR=<d16> node --max-old-space-size=8192 scripts/prob_cover_probe.mjs [out.json]   # 02:三種做法比(約 4 分)
 *       DATA_DIR=<d16> MODE=01 node --max-old-space-size=8192 scripts/prob_cover_probe.mjs      # 01:72 格 vs 不分格 + 波動分組揭露
 *       node scripts/prob_cover_probe.mjs --selftest
 */
import fs from 'fs';
import path from 'path';
import { HORIZONS, N_CELLS, featuresAt, outcomeAt, qtl, mktRegimeMap, AMP_CUTS, amp20, ampBin } from './lib_prob.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const OUT = process.argv.find(a => a.endsWith('.json')) || null;
const MIN_TRAIN = +(process.env.MIN_N || 200);          // 跟 App 一樣:一格不到 200 筆不給
const FIRST_TEST = +(process.env.FIRST_TEST || 2014);   // 前面至少 3 年當練習
const SELFTEST = process.argv.includes('--selftest');

const LO = -60, HI = 200, STEP = 0.02, NB = Math.round((HI - LO) / STEP);
const QS = [0.10, 0.25, 0.50, 0.75, 0.90];
export const binOf = x => Math.max(0, Math.min(NB - 1, Math.floor((x - LO) / STEP)));
/** 直方圖分位數(跟 lib_prob.qtl 同一個定義:第 round((n−1)·p) 個) */
export function histQ(h, off, n, p) {
    const r = Math.round((n - 1) * p);
    let c = 0;
    for (let b = 0; b < NB; b++) { c += h[off + b]; if (c > r) return LO + (b + 0.5) * STEP; }
    return HI;
}
const pin = (y, q, p) => (y >= q ? p * (y - q) : (1 - p) * (q - y));

/** series = () => 產生器,每次吐一檔 R=[{d,o,h,l,c,v}];MKT = Map(日期 → 0/1) */
export function walkForward(series, MKT, { firstTest = FIRST_TEST, minTrain = MIN_TRAIN, horizons = HORIZONS, ampCuts = null } = {}) {
    const H = horizons.length, K = N_CELLS * H;
    const years = new Map();   // 結果年 → { h: Int32Array(K*NB), base: Int32Array(H*NB), n: Int32Array(K), bn: Int32Array(H) }
    const slot = y => {
        let s = years.get(y);
        if (!s) { s = { h: new Int32Array(K * NB), base: new Int32Array(H * NB), n: new Int32Array(K), bn: new Int32Array(H) }; years.set(y, s); }
        return s;
    };
    const each = cb => {
        for (const R of series()) {
            for (let i = 250; i < R.length - 1; i++) {
                const mk = MKT.get(R[i].d); if (mk == null) continue;
                const f = featuresAt(R, i, mk); if (!f) continue;
                for (let hi = 0; hi < H; hi++) {
                    const o = outcomeAt(R, i, horizons[hi]); if (!o) continue;
                    cb(R, i, f.cell, hi, o.ret);
                }
            }
        }
    };
    // ① 依「結果那一天」的年份累積直方圖
    each((R, i, cell, hi, ret) => {
        const s = slot(+R[i + horizons[hi]].d.slice(0, 4)), k = cell * H + hi, b = binOf(ret);
        s.h[k * NB + b]++; s.n[k]++; s.base[hi * NB + b]++; s.bn[hi]++;
    });
    // ② 每一個測試年的分位數 = 結果年 < Y 的全部
    const ys = [...years.keys()].sort((a, b) => a - b);
    const cum = { h: new Int32Array(K * NB), base: new Int32Array(H * NB), n: new Int32Array(K), bn: new Int32Array(H) };
    const Q = new Map(), lastY = ys[ys.length - 1];
    for (let Y = ys[0]; Y <= lastY; Y++) {
        if (Y >= firstTest) {
            const cellQ = new Array(K).fill(null), baseQ = new Array(H).fill(null);
            for (let k = 0; k < K; k++) if (cum.n[k] >= minTrain) cellQ[k] = QS.map(p => histQ(cum.h, k * NB, cum.n[k], p));
            for (let hi = 0; hi < H; hi++) if (cum.bn[hi] >= minTrain) baseQ[hi] = QS.map(p => histQ(cum.base, hi * NB, cum.bn[hi], p));
            Q.set(Y, { cellQ, baseQ });
        }
        const s = years.get(Y);
        if (s) {
            for (let x = 0; x < s.h.length; x++) cum.h[x] += s.h[x];
            for (let x = 0; x < s.base.length; x++) cum.base[x] += s.base[x];
            for (let x = 0; x < K; x++) cum.n[x] += s.n[x];
            for (let x = 0; x < H; x++) cum.bn[x] += s.bn[x];
        }
    }
    years.clear();
    // ③ 再掃一次:數第 Y 年的訊號落在哪
    const mkAcc = () => ({ n: 0, in80: 0, in50: 0, lo: 0, hi: 0, w: 0, pl: 0 });
    const R1 = {};   // `${hi}|${Y}` → { cell, base, thin }
    const G = {};    // `${hi}|${波動組}` → 分 72 格的那一套,依這檔當下有多會跳分三組(揭露用)
    const bump = (a, q, ret) => {
        a.n++;
        if (ret >= q[0] && ret <= q[4]) a.in80++;
        if (ret >= q[1] && ret <= q[3]) a.in50++;
        if (ret < q[0]) a.lo++;
        if (ret > q[4]) a.hi++;
        a.w += q[4] - q[0];
        for (let j = 0; j < QS.length; j++) a.pl += pin(ret, q[j], QS[j]);
    };
    each((R, i, cell, hi, ret) => {
        const Y = +R[i].d.slice(0, 4), q = Q.get(Y); if (!q) return;
        const key = `${hi}|${Y}`;
        let r = R1[key]; if (!r) r = R1[key] = { cell: mkAcc(), base: mkAcc(), thin: 0 };
        const cq = q.cellQ[cell * H + hi], bq = q.baseQ[hi];
        if (!cq || !bq) { r.thin++; return; }
        bump(r.cell, cq, ret); bump(r.base, bq, ret);
        if (ampCuts) { const a = amp20(R, i), g = a < ampCuts[0] ? 0 : (a < ampCuts[1] ? 1 : 2); const k = `${hi}|${g}`; bump(G[k] || (G[k] = mkAcc()), cq, ret); }
    });
    const pct = (a, b) => (b ? +(a / b * 100).toFixed(2) : null);
    const fold = a => ({ n: a.n, cov80: pct(a.in80, a.n), cov50: pct(a.in50, a.n), below: pct(a.lo, a.n), above: pct(a.hi, a.n), width: a.n ? +(a.w / a.n).toFixed(2) : null, pinball: a.n ? +(a.pl / a.n / QS.length).toFixed(4) : null });
    const out = horizons.map((h, hi) => {
        const tot = { cell: mkAcc(), base: mkAcc(), thin: 0 };
        const byYear = [];
        for (const Y of [...Q.keys()]) {
            const r = R1[`${hi}|${Y}`]; if (!r) continue;
            for (const z of ['cell', 'base']) for (const f of Object.keys(tot[z])) tot[z][f] += r[z][f];
            tot.thin += r.thin;
            byYear.push({ y: Y, cell: fold(r.cell), base: fold(r.base), thin: r.thin });
        }
        const byAmp = ampCuts ? [0, 1, 2].map(g => (G[`${hi}|${g}`] ? fold(G[`${hi}|${g}`]) : null)) : null;
        return { h, cell: fold(tot.cell), base: fold(tot.base), thin: tot.thin, byYear, byAmp };
    });
    out.Q = Q;   // 自我驗證用:第 Y 年用的分位數
    return out;
}

// ═══ 📏 EXP-20261227-02:照個股自己的波動做區間 ═══
export function methodsFor(horizons) {
    const H = horizons.length;
    return [
        { name: 'cell', keys: N_CELLS * H, key: (c, a, hi) => c * H + hi, val: r => r, inv: q => q, lo: -60, step: 0.02, nb: 13000 },
        { name: 'A', keys: 5 * H, key: (c, a, hi) => ampBin(a) * H + hi, val: r => r, inv: q => q, lo: -60, step: 0.02, nb: 13000 },
        { name: 'B', keys: H, key: (c, a, hi) => hi, val: (r, a, h) => r / (a * Math.sqrt(h)), inv: (q, a, h) => q * a * Math.sqrt(h), lo: -12, step: 0.002, nb: 21000 },
    ];
}
export function walkScaled(series, MKT, { firstTest = FIRST_TEST, minTrain = MIN_TRAIN, horizons = HORIZONS, tercCuts = [1.81, 2.92] } = {}) {
    const H = horizons.length, M = methodsFor(horizons);
    const years = new Map();
    const slot = y => { let s = years.get(y); if (!s) { s = M.map(m => ({ h: new Int32Array(m.keys * m.nb), n: new Int32Array(m.keys) })); years.set(y, s); } return s; };
    const each = cb => {
        for (const R of series()) {
            for (let i = 250; i < R.length - 1; i++) {
                const mk = MKT.get(R[i].d); if (mk == null) continue;
                const f = featuresAt(R, i, mk); if (!f) continue;
                const a = amp20(R, i); if (!(a > 0.05)) continue;   // 20 天完全沒動 → 沒有「波動」可以照
                for (let hi = 0; hi < H; hi++) { const o = outcomeAt(R, i, horizons[hi]); if (!o) continue; cb(R, i, f.cell, a, hi, o.ret); }
            }
        }
    };
    each((R, i, cell, a, hi, ret) => {
        const s = slot(+R[i + horizons[hi]].d.slice(0, 4));
        M.forEach((m, j) => { const k = m.key(cell, a, hi), v = m.val(ret, a, horizons[hi]); const b = Math.max(0, Math.min(m.nb - 1, Math.floor((v - m.lo) / m.step))); s[j].h[k * m.nb + b]++; s[j].n[k]++; });
    });
    const hq = (h, off, n, p, m) => { const r = Math.round((n - 1) * p); let c = 0; for (let b = 0; b < m.nb; b++) { c += h[off + b]; if (c > r) return m.lo + (b + 0.5) * m.step; } return m.lo + m.nb * m.step; };
    const cum = M.map(m => ({ h: new Int32Array(m.keys * m.nb), n: new Int32Array(m.keys) }));
    const quantNow = () => M.map((m, j) => Array.from({ length: m.keys }, (_, k) => (cum[j].n[k] >= minTrain ? QS.map(p => hq(cum[j].h, k * m.nb, cum[j].n[k], p, m)) : null)));
    const Q = new Map(), ys = [...years.keys()].sort((x, y) => x - y);
    for (let Y = ys[0]; Y <= ys[ys.length - 1]; Y++) {
        if (Y >= firstTest) Q.set(Y, quantNow());
        const s = years.get(Y);
        if (s) s.forEach((z, j) => { for (let x = 0; x < z.h.length; x++) cum[j].h[x] += z.h[x]; for (let x = 0; x < z.n.length; x++) cum[j].n[x] += z.n[x]; });
    }
    const all = quantNow();   // 用到今天為止全部資料的分位數(App 要嵌的那一張)
    years.clear();
    const mkAcc = () => ({ n: 0, in80: 0, in50: 0, lo: 0, hi: 0, w: 0, pl: 0 });
    const R1 = new Map();
    const bump = (key, q, ret) => {
        let z = R1.get(key); if (!z) { z = mkAcc(); R1.set(key, z); }
        z.n++; if (ret >= q[0] && ret <= q[4]) z.in80++; if (ret >= q[1] && ret <= q[3]) z.in50++; if (ret < q[0]) z.lo++; if (ret > q[4]) z.hi++;
        z.w += q[4] - q[0]; for (let j = 0; j < QS.length; j++) z.pl += pin(ret, q[j], QS[j]);
    };
    each((R, i, cell, a, hi, ret) => {
        const Y = +R[i].d.slice(0, 4), q = Q.get(Y); if (!q) return;
        const g = a < tercCuts[0] ? 0 : (a < tercCuts[1] ? 1 : 2), h = horizons[hi];
        const rng = M.map((m, j) => { const z = q[j][m.key(cell, a, hi)]; return z ? z.map(x => m.inv(x, a, h)) : null; });
        if (rng.some(x => !x)) return;   // 三種做法比同一批
        M.forEach((m, j) => { bump(`${j}|${hi}|all`, rng[j], ret); bump(`${j}|${hi}|g${g}`, rng[j], ret); bump(`${j}|${hi}|y${Y}`, rng[j], ret); });
    });
    const fold = a => (a ? { n: a.n, cov80: +(a.in80 / a.n * 100).toFixed(2), cov50: +(a.in50 / a.n * 100).toFixed(2), below: +(a.lo / a.n * 100).toFixed(2), above: +(a.hi / a.n * 100).toFixed(2), width: +(a.w / a.n).toFixed(2), pinball: +(a.pl / a.n / QS.length).toFixed(4) } : null);
    const res = M.map((m, j) => ({
        name: m.name,
        hz: horizons.map((h, hi) => ({ h, all: fold(R1.get(`${j}|${hi}|all`)), byAmp: [0, 1, 2].map(g => fold(R1.get(`${j}|${hi}|g${g}`))),
            byYear: [...Q.keys()].map(y => { const f = fold(R1.get(`${j}|${hi}|y${y}`)); return f ? { y, ...f } : null; }).filter(Boolean) })),
    }));
    res.all = all; res.Q = Q;
    return res;
}

// ═══ 🧪 自我驗證 ═══
if (SELFTEST) {
    let bad = 0;
    const ok = (n, c, x = '') => { if (!c) bad++; console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  → ' + JSON.stringify(x)}`); };
    let seed = 7;
    const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
    // ① 直方圖分位數 ≈ 排序後的分位數
    {
        const a = Array.from({ length: 5000 }, () => gauss() * 8);
        const h = new Int32Array(NB); for (const x of a) h[binOf(x)]++;
        const diff = QS.map(p => Math.abs(histQ(h, 0, a.length, p) - qtl(a, p)));
        ok('① 直方圖分位數跟排序版差 < 0.021', diff.every(d => d < 0.021), diff);
    }
    // 合成市場:2011~2020,每年 250 天;volScale(y) 控制那一年的波動
    const days = [];
    for (let y = 2011; y <= 2020; y++) for (let k = 0; k < 250; k++) days.push(`${y}-${String(1 + Math.floor(k / 21)).padStart(2, '0')}-${String(1 + (k % 21)).padStart(2, '0')}`);
    const mkStock = volScale => {
        let p = 100;
        return days.map(d => {
            const s = 0.02 * volScale(+d.slice(0, 4));
            const c = p * Math.exp(gauss() * s - s * s / 2);
            const r = { d, o: p, h: Math.max(p, c) * (1 + rnd() * s / 2), l: Math.min(p, c) * (1 - rnd() * s / 2), c, v: 1000 };
            p = c; return r;
        });
    };
    const MKT = new Map(days.map(d => [d, 0]));
    const run = vs => { seed = 7; const S = Array.from({ length: 60 }, () => mkStock(vs)); return walkForward(function* () { yield* S; }, MKT, { firstTest: 2014, horizons: [5] }); };
    const calmAll = run(() => 1), calm = calmAll[0];
    ok('② 穩定市場:八成區間實際裝到 77~83%', calm.cell.cov80 >= 77 && calm.cell.cov80 <= 83, calm.cell);
    ok('②b 一半區間實際裝到 47~53%', calm.cell.cov50 >= 47 && calm.cell.cov50 <= 53, calm.cell);
    const shockAll = run(y => (y === 2020 ? 2.5 : 1)), shock = shockAll[0];
    const y20 = shock.byYear.find(r => r.y === 2020), y19 = shock.byYear.find(r => r.y === 2019);
    ok('③ ⭐ 波動突然變大那一年要抓得出來(八成區間裝不到 65%)', y20 && y20.cell.cov80 < 65, y20 && y20.cell);
    ok('③b 前一年照樣約八成', y19 && y19.cell.cov80 >= 76 && y19.cell.cov80 <= 84, y19 && y19.cell);
    // ④ 不偷看:2020 年才變大的波動,⛔ 不可改到 2020 年用的分位數(跟穩定市場逐格比)
    ok('④ ⭐ 2020 年用的分位數跟「2020 年沒變大」的版本一模一樣(只用以前的資料)', JSON.stringify(shockAll.Q.get(2020)) === JSON.stringify(calmAll.Q.get(2020)) && !!calmAll.Q.get(2020));
    ok('④b 對照:2021 年如果有就會不一樣(證明上一條比得出差別)', JSON.stringify(calmAll.Q.get(2020)) !== JSON.stringify(calmAll.Q.get(2019)), '');
    // ⑤ 照波動做:同一批股票裡混「牛皮(振幅 0.5 倍)」跟「很會跳(3 倍)」→ 不分波動會一邊太寬一邊太窄,A / B 各自要拉回八成
    {
        seed = 11; const S = Array.from({ length: 60 }, (_, k) => mkStock(() => (k % 2 ? 2.5 : 0.6)));
        const r = walkScaled(function* () { yield* S; }, MKT, { firstTest: 2014, horizons: [5], tercCuts: [1.5, 3] });
        const g = name => r.find(x => x.name === name).hz[0].byAmp.map(z => z && z.cov80);
        ok('⑤ 不分波動(72 格)→ 很會跳那組裝不到八成(這條才證明它抓得到問題)', g('cell')[2] != null && g('cell')[2] < 70, g('cell'));
        ok('⑤b A(分檔)→ 兩組都拉回 74~86%', [0, 2].every(i => g('A')[i] == null || (g('A')[i] >= 74 && g('A')[i] <= 86)), g('A'));
        ok('⑤c B(標準化)→ 兩組都拉回 74~86%', [0, 2].every(i => g('B')[i] == null || (g('B')[i] >= 74 && g('B')[i] <= 86)), g('B'));
    }
    console.log(bad ? `\n❌ COVER_SELFTEST_FAIL ${bad} 條` : '\n✅ COVER_SELFTEST_PASS');
    process.exit(bad ? 1 : 0);
}

// ═══ 真資料 ═══
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname && process.env.MODE !== '01') {
    const MKT = mktRegimeMap(JSON.parse(fs.readFileSync(path.join(DATA, '^TWII.json'), 'utf8')));
    const files = fs.readdirSync(DATA).filter(x => /^\d{4}\.json$/.test(x)).sort();
    function* series() {
        for (const f of files) {
            let d; try { d = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { continue; }
            if (!Array.isArray(d) || d.length < 300) continue;
            const R = d.map(r => ({ d: String(r.date).replace(/\//g, '-').slice(0, 10), o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +(r.volume || 0) }));
            if (!R.every(r => r.c > 0 && r.o > 0 && r.h > 0 && r.l > 0)) continue;
            let cliff = false;
            for (let q = 1; q < R.length; q++) { const rr = R[q].c / R[q - 1].c; if (rr > 1.4 || rr < 0.6) { cliff = true; break; } }
            if (cliff) continue;
            yield R;
        }
    }
    const t0 = Date.now();
    const res = walkScaled(series, MKT);
    console.log(`📏 照波動做區間(逐年往前)· ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    for (const m of res) {
        console.log(`\n=== ${m.name === 'cell' ? '原本 72 格' : m.name === 'A' ? 'A 依振幅分 5 檔' : 'B 除以(振幅×√天數)'} ===`);
        for (const z of m.hz) {
            const a = z.all;
            console.log(`抱 ${z.h} 天 · 整體 八成 ${a.cov80}% · 一半 ${a.cov50}% · 跌破 ${a.below}% 超過 ${a.above}% · 寬 ${a.width} · pinball ${a.pinball} ｜ 牛皮 ${z.byAmp[0].cov80} 中等 ${z.byAmp[1].cov80} 很會跳 ${z.byAmp[2].cov80}(跌破 ${z.byAmp[2].below})`);
            console.log('   年 ' + z.byYear.map(x => `${x.y}:${x.cov80}(↓${x.below})`).join(' '));
        }
    }
    const iA = 1, iB = 2, hz = HORIZONS;
    console.log('\n📦 嵌入用(全部資料)A:' + JSON.stringify(hz.map((h, hi) => [0, 1, 2, 3, 4].map(b => res.all[iA][b * hz.length + hi].map(x => +x.toFixed(2))))));
    console.log('📦 嵌入用(全部資料)B:' + JSON.stringify(hz.map((h, hi) => res.all[iB][hi].map(x => +x.toFixed(3)))));
    if (OUT) fs.writeFileSync(OUT, JSON.stringify({ built: new Date().toISOString().slice(0, 10), res, allA: res.all[iA], allB: res.all[iB], ampCuts: AMP_CUTS, hz }, null, 1));
} else if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
    const MKT = mktRegimeMap(JSON.parse(fs.readFileSync(path.join(DATA, '^TWII.json'), 'utf8')));
    const files = fs.readdirSync(DATA).filter(x => /^\d{4}\.json$/.test(x)).sort();
    let nSym = 0, nCliff = 0;
    function* series() {
        for (const f of files) {
            let d; try { d = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { continue; }
            if (!Array.isArray(d) || d.length < 300) continue;
            const R = d.map(r => ({ d: String(r.date).replace(/\//g, '-').slice(0, 10), o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +(r.volume || 0) }));
            if (!R.every(r => r.c > 0 && r.o > 0 && r.h > 0 && r.l > 0)) continue;
            let cliff = false;
            for (let q = 1; q < R.length; q++) { const rr = R[q].c / R[q - 1].c; if (rr > 1.4 || rr < 0.6) { cliff = true; break; } }
            if (cliff) { nCliff++; continue; }
            nSym++;
            yield R;
        }
    }
    const t0 = Date.now();
    // 波動分組的切點:全部樣本 20 日振幅的三分位(只用來分組揭露,⛔ 不影響分位數)
    const amps = [];
    { let k = 0; for (const R of series()) for (let i = 250; i < R.length - 1; i += 7) { amps.push(amp20(R, i)); k++; } nSym = 0; nCliff = 0; }
    amps.sort((a, b) => a - b);
    const ampCuts = [amps[Math.floor(amps.length / 3)], amps[Math.floor(amps.length * 2 / 3)]];
    console.log(`🎢 波動三分位切點(20 日平均振幅):${ampCuts.map(x => x.toFixed(2) + '%').join(' / ')}`);
    const res = walkForward(series, MKT, { ampCuts });
    console.log(`📏 落點區間覆蓋率(逐年往前)· ${nSym / 2 | 0} 檔(斷崖剔除 ${nCliff / 2 | 0})· ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    for (const r of res) {
        const c = r.cell, b = r.base;
        console.log(`\n抱 ${r.h} 天 · n=${c.n.toLocaleString()}(樣本不足略過 ${r.thin.toLocaleString()})`);
        console.log(`  分 72 格:八成裝到 ${c.cov80}% · 一半裝到 ${c.cov50}% · 跌破下緣 ${c.below}% · 超過上緣 ${c.above}% · 平均寬 ${c.width}% · pinball ${c.pinball}`);
        console.log(`  不分格  :八成裝到 ${b.cov80}% · 一半裝到 ${b.cov50}% · 跌破下緣 ${b.below}% · 超過上緣 ${b.above}% · 平均寬 ${b.width}% · pinball ${b.pinball}`);
        console.log('  年 ' + r.byYear.map(x => `${x.y}:${x.cell.cov80}(↓${x.cell.below})`).join(' '));
        if (r.byAmp) console.log('  波動組 ' + ['牛皮股', '中等', '很會跳'].map((n, g) => r.byAmp[g] ? `${n}:八成裝到 ${r.byAmp[g].cov80}%(跌破 ${r.byAmp[g].below}% 超過 ${r.byAmp[g].above}% 寬 ${r.byAmp[g].width}%)` : `${n}:—`).join(' ・ '));
    }
    if (OUT) { fs.writeFileSync(OUT, JSON.stringify({ built: new Date().toISOString().slice(0, 10), syms: nSym / 2 | 0, res }, null, 1)); console.log(`\n💾 ${OUT}`); }
}

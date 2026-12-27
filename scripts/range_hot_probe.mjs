#!/usr/bin/env node
/**
 * 📏 App 的「大概會落在哪」尺,對高位階 + 高波動(🧬)的股票是不是偏樂觀?(EXP-20261228-01,描述用,⛔ 不改 App)
 *
 *   尺 = index.html 現行 `_RANGE_TABLE`(照最近 20 天每天高低差分 5 檔的分位數)
 *   🧬 = 一年收盤位階 ≥ 75 且 20 日均振幅 ≥ 3.2%(門檻讀 index.html `_EDGE_RULES.gene`)
 *   量 = 訊號日收盤起算 20 個交易日後的收盤,落在八成(P10~P90)裡 / 跌破 P10 / 超過 P90
 *   ⚠️ 尺是拿含這些年份的資料建的(樣本內)→ 只能用來證明「偏低」,不能用來證明「準」
 * 跑法:DATA_DIR=<d16> node scripts/range_hot_probe.mjs [out.json] ・ --selftest
 */
import fs from 'fs';
import path from 'path';
import { amp20, ampBin, LIMIT_UP } from './lib_prob.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const H = 20, WIN = ['2026-08-14', '2026-11-25'];
const nd = s => String(s || '').slice(0, 10).replace(/\//g, '-');

const mk = () => ({ n: 0, in: 0, lo: 0, hi: 0 });
const add = (a, ret, q) => { a.n++; if (ret < q[0]) a.lo++; else if (ret > q[4]) a.hi++; else a.in++; };
export const pct = a => (a && a.n ? { n: a.n, cov80: +(a.in / a.n * 100).toFixed(1), below: +(a.lo / a.n * 100).toFixed(1), above: +(a.hi / a.n * 100).toFixed(1) } : null);

/** 一檔的所有可用日 → cb(日期, 是不是 🧬, 20 天報酬 %, 分位數)*/
export function eachDay(rows, T, gene, cb) {
    const k = T.hz.indexOf(H), c = rows.map(r => r.c);
    // 斷崖(分割 / 減資 / 資料錯)所在的位置:窗口裡有就丟
    const cliff = c.map((v, i) => i > 0 && (v / c[i - 1] > 1.4 || v / c[i - 1] < 0.6));
    for (let i = 59; i + H < rows.length; i++) {
        if (c[i] >= c[i - 1] * LIMIT_UP) continue;                        // 訊號日鎖漲停:尾盤買不到
        let bad = false; for (let q = i - 19; q <= i + H; q++) if (cliff[q]) { bad = true; break; }
        if (bad) continue;
        const a = amp20(rows, i); if (!(a > 0.05)) continue;
        let lo = c[i], hi = c[i]; for (let q = Math.max(0, i - 251); q < i; q++) { if (c[q] < lo) lo = c[q]; if (c[q] > hi) hi = c[q]; }
        const pos = hi > lo ? (c[i] - lo) / (hi - lo) * 100 : null;
        const band = T.q[k][ampBin(a, T.cuts)];
        if (!band) continue;
        cb(rows[i].d, pos != null && pos >= gene.pos && a >= gene.amp, (c[i + H] / c[i] - 1) * 100, band);
    }
}

export function run(series, T, gene) {
    const Y = {}, W = { all: mk(), gene: mk() }, TOT = { all: mk(), gene: mk() };
    for (const rows of series) eachDay(rows, T, gene, (d, g, ret, q) => {
        const y = d.slice(0, 4), r = Y[y] || (Y[y] = { all: mk(), gene: mk() });
        const inWin = d >= WIN[0] && d <= WIN[1];
        for (const z of g ? ['all', 'gene'] : ['all']) { add(r[z], ret, q); add(TOT[z], ret, q); if (inWin) add(W[z], ret, q); }
    });
    const fold = o => ({ all: pct(o.all), gene: pct(o.gene) });
    return { total: fold(TOT), window: fold(W), byYear: Object.fromEntries(Object.keys(Y).sort().map(y => [y, fold(Y[y])])) };
}

function loadApp() {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const rl = html.split('\n').find(l => l.trim().startsWith('_RANGE_TABLE:'));
    const g = html.match(/gene:\s*\{\s*pos:\s*([\d.]+),\s*amp:\s*([\d.]+)/);
    if (!rl || !g) throw new Error('讀不到 index.html 的 _RANGE_TABLE 或 _EDGE_RULES.gene');
    return { T: JSON.parse(rl.trim().replace(/^_RANGE_TABLE:\s*/, '').replace(/,$/, '')), gene: { pos: +g[1], amp: +g[2] } };
}

if (process.argv.includes('--selftest')) {
    let bad = 0;
    const ok = (n, c, x = '') => { if (!c) bad++; console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  → ' + JSON.stringify(x)}`); };
    const day = i => new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const mkRows = (n, f, amp) => Array.from({ length: n }, (_, i) => { const c = f(i); return { d: day(i), c, h: c * (1 + amp / 200), l: c * (1 - amp / 200) }; });
    const T = { hz: [20], cuts: [1.4, 2.0, 2.8, 4.0], q: [Array.from({ length: 5 }, () => [-50, -10, 0, 10, 50])] };
    const gene = { pos: 75, amp: 3.2 };
    const up = run([mkRows(120, i => 100 * 1.002 ** i, 5)], T, gene);        // 一路小漲、振幅 5% → 每一天都是 🧬
    ok('① 一路創高 + 振幅 5% → 全部算 🧬', up.total.gene && up.total.gene.n === up.total.all.n && up.total.all.n > 0, up.total);
    const down = run([mkRows(120, i => 100 * 0.998 ** i, 5)], T, gene);       // 一路小跌 → 位階 0 → 沒有 🧬
    ok('② 一路破底 → 沒有一天是 🧬', down.total.gene === null && down.total.all.n > 0, down.total);
    const calm = run([mkRows(120, i => 100 * 1.002 ** i, 1)], T, gene);       // 振幅 1% → 不是 🧬
    ok('③ 振幅 1% → 不是 🧬', calm.total.gene === null, calm.total);
    ok('④ 尺很寬 → 八成欄 100%', up.total.all.cov80 === 100, up.total.all);
    const narrow = run([mkRows(120, i => 100 * 1.002 ** i, 5)], { ...T, q: [Array.from({ length: 5 }, () => [-1, 0, 0, 0, 1])] }, gene);
    ok('⑤ 決定性對照:尺很窄 → 全部超過上緣、八成 0%', narrow.total.all.above === 100 && narrow.total.all.cov80 === 0, narrow.total.all);
    const lim = []; eachDay(mkRows(100, i => (i === 70 ? 110 : i < 70 ? 100 : 110), 5), T, gene, d => lim.push(d));
    ok('⑥ 訊號日鎖漲停(那天 +10%)不算', !lim.includes(day(70)) && lim.includes(day(69)), lim.length);
    const cl = []; eachDay(mkRows(120, i => (i < 90 ? 100 : 40), 5), T, gene, d => cl.push(d));
    ok('⑦ 窗口裡有斷崖(一天 −60%)整段不算', !cl.includes(day(75)) && !cl.includes(day(95)) && cl.includes(day(60)), [cl.length, cl[0], cl[cl.length - 1]]);
    const real = loadApp();
    ok('⑧ 讀得到 App 的尺與 🧬 門檻', real.T.q.length >= 5 && real.gene.pos === 75 && real.gene.amp === 3.2, real.gene);
    console.log(bad ? `\n❌ RANGE_HOT_SELFTEST_FAIL ${bad}` : '\n✅ RANGE_HOT_SELFTEST_PASS');
    process.exit(bad ? 1 : 0);
}

const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const { T, gene } = loadApp();
const series = [];
for (const f of fs.readdirSync(DATA)) {
    if (!/^[1-9]\d{3}\.json$/.test(f)) continue;
    let raw; try { raw = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch (_) { continue; }
    const rows = (Array.isArray(raw) ? raw : raw.data || []).map(r => ({ d: nd(r.date), c: +r.close, h: +r.high, l: +r.low })).filter(r => r.c > 0 && r.h > 0 && r.l > 0);
    if (rows.length > 80) series.push(rows);
}
const res = { syms: series.length, gene, win: WIN, ...run(series, T, gene) };
console.log(JSON.stringify(res, null, 1));
if (process.argv[2] && !process.argv[2].startsWith('--')) fs.writeFileSync(process.argv[2], JSON.stringify(res));

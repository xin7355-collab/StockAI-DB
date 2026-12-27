#!/usr/bin/env node
/**
 * 🤖 Kronos 預測在台股有沒有用 —— 考卷 = App 每天實際推薦過的名單(data/pick_history.json)
 *
 *   進場:名單那天收盤後才看得到 → 隔一個交易日收盤買(每一筆都同一種買法,才能公平比)
 *   出場:App 預設 lib_exitsim chand2(停損 5%、最多 20 天);扣 0.44% 成本 + 0.2% 滑價
 *   ⛔ 看時間不看結果:只收「名單日 + 21 根」已經走完的日子(不管有沒有提早出場)
 *   ① 濾網:只買 Kronos 20 天中位數 > 0 的 vs 被擋掉的;安慰劑 = 每天隨機擋掉一樣多(2,000 次)
 *   ② 子集:隔天收盤真的 ≥ 觸發價(App 真正的買法)
 *   ③ 方向命中 vs 基準(一律猜漲 / 一律猜跌)、每天的排名相關(IC)
 *   ④ 區間:Kronos 八成 vs App 那把尺(`_RANGE_TABLE`)—— 覆蓋率、寬度、pinball
 * 跑法:node scripts/kronos_eval.mjs <forecast1.json> [...] [--data data] [--out out.json]
 *       node scripts/kronos_eval.mjs --selftest
 */
import fs from 'fs';
import path from 'path';
import { simExits } from './lib_exitsim.mjs';
import { rangeQ } from './lib_prob.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const COST = 0.44, SLIP = 0.2, H = 20, DRAWS = 2000;
const nd = s => String(s || '').slice(0, 10).replace(/\//g, '-');
const mean = a => (a.length ? a.reduce((x, v) => x + v, 0) / a.length : null);
const r2 = v => (v == null ? null : +v.toFixed(2));

/** 除權息還原(整條):比值 = 含息報酬 */
export function adjustAll(rows, events) {
    const out = rows.map(r => ({ ...r }));
    for (const ev of events || []) {
        const d = nd(ev[0]), pre = ev[3], ref = ev[4];
        if (!(pre > 0 && ref > 0 && ref / pre > 0.3 && ref / pre <= 1)) continue;
        const f = ref / pre;
        for (const r of out) { if (r.d >= d) break; r.o *= f; r.h *= f; r.l *= f; r.c *= f; }
    }
    return out;
}

/** 每一筆名單 → { s, d, day, net, trig, fc, ret20, lo/hi } */
export function buildTrades(picks, fcMap, kOf, rangeT) {
    const out = [], skip = { nofc: 0, nodata: 0, young: 0 };
    for (const p of picks) {
        const R = kOf(p.s); if (!R) { skip.nodata++; continue; }
        const i = R.idx.get(p.d); if (i == null) { skip.nodata++; continue; }
        if (i + 1 + H > R.rows.length - 1) { skip.young++; continue; }   // 時間還沒走完
        const fc = fcMap.get(`${p.s}|${p.d}`); if (!fc) { skip.nofc++; continue; }
        const e = i + 1;
        const x = simExits(R.rows, e, { rules: ['chand2'], maxD: H, holdStop: 5, stopFill: 'close' });
        if (!x || !x.chand2) { skip.nodata++; continue; }
        const ret20 = (R.rows[i + H].c / R.rows[i].c - 1) * 100;
        const rq = rangeT ? rangeQ(rangeT, R.rows.slice(0, i + 1), H) : null;
        out.push({ s: p.s, d: p.d, net: x.chand2.ret - COST - SLIP, trig: p.trig > 0 && R.raw[e] >= p.trig,
            med: fc.q[H][2], p10: fc.q[H][0], p90: fc.q[H][4], ret20, a10: rq ? rq[0] : null, a90: rq ? rq[4] : null });
    }
    return { trades: out, skip };
}

let _seed = 12345;
const rnd = () => { _seed = (_seed * 48271) % 2147483647; return _seed / 2147483647; };

/** ① 濾網 + 安慰劑(每天隨機擋掉一樣多) */
export function filterTest(T) {
    const kept = T.filter(t => t.med > 0), drop = T.filter(t => !(t.med > 0));
    const byDay = new Map(); for (const t of T) { if (!byDay.has(t.d)) byDay.set(t.d, []); byDay.get(t.d).push(t); }
    const real = mean(kept.map(t => t.net));
    let ge = 0; const sim = [];
    for (let k = 0; k < DRAWS; k++) {
        let s = 0, n = 0;
        for (const a of byDay.values()) {
            const nk = a.filter(t => t.med > 0).length; if (!nk) continue;
            const idx = a.map((_, i) => i);
            for (let i = 0; i < nk; i++) { const j = i + Math.floor(rnd() * (idx.length - i)); [idx[i], idx[j]] = [idx[j], idx[i]]; s += a[idx[i]].net; n++; }
        }
        const m = n ? s / n : null; sim.push(m); if (m != null && real != null && m >= real) ge++;
    }
    const diffs = [...byDay.values()].map(a => { const k = a.filter(t => t.med > 0), d = a.filter(t => !(t.med > 0)); return k.length && d.length ? mean(k.map(t => t.net)) - mean(d.map(t => t.net)) : null; }).filter(v => v != null);
    const boot = [];
    for (let k = 0; k < DRAWS && diffs.length; k++) { let s = 0; for (let i = 0; i < diffs.length; i++) s += diffs[Math.floor(rnd() * diffs.length)]; boot.push(s / diffs.length); }
    boot.sort((a, b) => a - b);
    return { n: T.length, nKept: kept.length, nDrop: drop.length, all: r2(mean(T.map(t => t.net))), kept: r2(real), drop: r2(mean(drop.map(t => t.net))),
        shamPct: real == null ? null : +((ge / DRAWS) * 100).toFixed(1), shamMean: r2(mean(sim.filter(v => v != null))),
        dayDiff: r2(mean(diffs)), dayDiffCI: boot.length ? [r2(boot[Math.floor(boot.length * 0.025)]), r2(boot[Math.floor(boot.length * 0.975)])] : null, days: diffs.length };
}

const rank = a => { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = new Array(a.length); for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; } return r; };
const corr = (a, b) => { const ma = mean(a), mb = mean(b); let s = 0, va = 0, vb = 0; for (let i = 0; i < a.length; i++) { s += (a[i] - ma) * (b[i] - mb); va += (a[i] - ma) ** 2; vb += (b[i] - mb) ** 2; } return va > 0 && vb > 0 ? s / Math.sqrt(va * vb) : null; };

/** ③ 方向 + IC、④ 區間 */
export function directionTest(T) {
    const hit = T.filter(t => (t.med > 0) === (t.ret20 > 0)).length, up = T.filter(t => t.ret20 > 0).length;
    const byDay = new Map(); for (const t of T) { if (!byDay.has(t.d)) byDay.set(t.d, []); byDay.get(t.d).push(t); }
    const ics = [...byDay.values()].filter(a => a.length >= 5).map(a => corr(rank(a.map(t => t.med)), rank(a.map(t => t.ret20)))).filter(v => v != null);
    const m = mean(ics), sd = ics.length > 1 ? Math.sqrt(mean(ics.map(v => (v - m) ** 2)) * ics.length / (ics.length - 1)) : null;
    return { n: T.length, hit: r2(hit / T.length * 100), alwaysUp: r2(up / T.length * 100), alwaysDown: r2(100 - up / T.length * 100), predUp: r2(T.filter(t => t.med > 0).length / T.length * 100),
        ic: m == null ? null : +m.toFixed(3), icT: sd ? +(m / (sd / Math.sqrt(ics.length))).toFixed(2) : null, icDays: ics.length };
}
const pin = (y, q, p) => (y >= q ? p * (y - q) : (1 - p) * (q - y));
export function rangeTest(T) {
    const A = T.filter(t => t.a10 != null);
    const f = (lo, hi) => ({ cov80: r2(A.filter(t => t.ret20 >= t[lo] && t.ret20 <= t[hi]).length / A.length * 100), below: r2(A.filter(t => t.ret20 < t[lo]).length / A.length * 100),
        width: r2(mean(A.map(t => t[hi] - t[lo]))), pinball: +(mean(A.map(t => (pin(t.ret20, t[lo], 0.1) + pin(t.ret20, t[hi], 0.9)) / 2))).toFixed(3) });
    return A.length ? { n: A.length, kronos: f('p10', 'p90'), app: f('a10', 'a90') } : null;
}

// ═══ 自我驗證 ═══
if (process.argv.includes('--selftest')) {
    let bad = 0;
    const ok = (n, c, x = '') => { if (!c) bad++; console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  → ' + JSON.stringify(x)}`); };
    const days = Array.from({ length: 200 }, (_, i) => new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10));
    const K = new Map();
    for (let s = 0; s < 40; s++) {
        let c = 100;
        const rows = days.map(d => { const prev = c; c *= 1 + (rnd() - 0.5) * 0.04; return { d, o: prev, h: Math.max(prev, c) * 1.01, l: Math.min(prev, c) * 0.99, c }; });
        K.set(String(1000 + s), { rows, raw: rows.map(r => r.c), idx: new Map(rows.map((r, i) => [r.d, i])) });
    }
    const picks = []; for (let i = 30; i < 150; i += 3) for (let s = 0; s < 40; s += 2) picks.push({ s: String(1000 + s), d: days[i], trig: 1 });
    const kOf = s => K.get(s);
    const fwd = (s, d) => { const R = K.get(s); const i = R.idx.get(d); return (R.rows[i + 20].c / R.rows[i].c - 1) * 100; };
    const mk = f => new Map(picks.map(p => { const m = f(p); return [`${p.s}|${p.d}`, { q: { 20: [m - 10, m - 5, m, m + 5, m + 10] } }]; }));
    const run = f => buildTrades(picks, mk(f), kOf, null).trades;
    const rndT = run(() => rnd() - 0.5), ora = run(p => fwd(p.s, p.d));
    const a = filterTest(rndT), b = filterTest(ora);
    ok('① 亂猜的預測:濾網沒有優勢(留下 vs 擋掉差 < 1%,安慰劑百分位不極端)', Math.abs(a.kept - a.drop) < 1 && a.shamPct > 2 && a.shamPct < 98, a);
    ok('② ⭐ 偷看版(拿真的 20 天報酬當預測):留下的要好很多、贏過全部安慰劑', b.kept - b.drop > 3 && b.shamPct === 0, b);
    ok('②b 偷看版方向命中 100%、IC = 1', directionTest(ora).hit === 100 && directionTest(ora).ic > 0.99, directionTest(ora));
    const noFull = buildTrades([{ s: '1000', d: days[190], trig: 1 }], mk(() => 1), kOf, null);
    ok('③ ⛔ 時間沒走完的那天不收(看時間不看結果)', noFull.trades.length === 0 && noFull.skip.young === 1, noFull);
    const adj = adjustAll([{ d: '2026-01-01', o: 100, h: 100, l: 100, c: 100 }, { d: '2026-01-02', o: 95, h: 95, l: 95, c: 95 }], [['2026-01-02', 5, '息', 100, 95]]);
    ok('④ 除息日的跌不算虧(還原後兩天同價)', Math.abs(adj[0].c - adj[1].c) < 1e-9, adj.map(r => r.c));
    const rt = rangeTest([{ ret20: 0, p10: -1, p90: 1, a10: 5, a90: 6 }]);
    ok('⑤ 區間覆蓋:裝得到算 100、裝不到算 0', rt.kronos.cov80 === 100 && rt.app.cov80 === 0 && rt.app.below === 100, rt);
    console.log(bad ? `\n❌ KRONOS_EVAL_SELFTEST_FAIL ${bad}` : '\n✅ KRONOS_EVAL_SELFTEST_PASS');
    process.exit(bad ? 1 : 0);
}

// ═══ 真資料 ═══
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
const DATA = opt('--data') || path.join(ROOT, 'data'), OUT = opt('--out');
const fcMap = new Map(); let meta = null;
for (const f of args) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); meta = meta || j.meta; for (const r of j.res) fcMap.set(`${r.s}|${r.d}`, r); }
const PH = JSON.parse(fs.readFileSync(path.join(DATA, 'pick_history.json'), 'utf8'));
const seen = new Set(), picks = [];
for (const day of PH.days) for (const p of day.pb || []) {
    if (p.bear || seen.has(`${p.s}|${day.d}`)) continue;
    seen.add(`${p.s}|${day.d}`); picks.push({ s: String(p.s), d: day.d, trig: +p.trig || 0 });
}
const DIV = JSON.parse(fs.readFileSync(path.join(DATA, 'dividends_hist.json'), 'utf8')).d || {};
const cache = new Map();
const kOf = s => {
    if (!cache.has(s)) {
        let v = null;
        try {
            const raw = JSON.parse(fs.readFileSync(path.join(DATA, `${s}.json`), 'utf8')).map(r => ({ d: nd(r.date), o: +r.open, h: +r.high, l: +r.low, c: +r.close }))
                .filter(r => r.o > 0 && r.h > 0 && r.l > 0 && r.c > 0);
            const rows = adjustAll(raw, (DIV[s] || {}).h);
            v = { rows, raw: raw.map(r => r.c), idx: new Map(rows.map((r, i) => [r.d, i])) };
        } catch (_) {}
        cache.set(s, v);
    }
    return cache.get(s);
};
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const rl = html.split('\n').find(l => l.trim().startsWith('_RANGE_TABLE:'));
const rangeT = rl ? JSON.parse(rl.trim().replace(/^_RANGE_TABLE:\s*/, '').replace(/,$/, '')) : null;
const { trades, skip } = buildTrades(picks, fcMap, kOf, rangeT);
const trig = trades.filter(t => t.trig);
const res = { weights: meta && meta.weights, samples: meta && meta.samples, picks: picks.length, skip, days: new Set(trades.map(t => t.d)).size,
    span: trades.length ? [trades.reduce((a, t) => (t.d < a ? t.d : a), '9'), trades.reduce((a, t) => (t.d > a ? t.d : a), '')] : null,
    filter: filterTest(trades), filterTrig: trig.length >= 20 ? filterTest(trig) : { n: trig.length, note: '太少' },
    direction: directionTest(trades), range: rangeTest(trades) };
console.log(JSON.stringify(res, null, 1));
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ built: new Date().toISOString().slice(0, 10), ...res }, null, 1));

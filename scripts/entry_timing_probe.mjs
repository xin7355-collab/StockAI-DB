#!/usr/bin/env node
/**
 * ⏱️ 起跑點運氣 + 分批進場(EXP-20261202-02;使用者 12/02「一開始投入 100 萬然後遇到大跌,績效會不會不像你說的那麼好」)
 *
 *   讀 👑 16 年逐日淨值(leader_probe EQ_DIR,17 個起跑日)+ 0050 含息,把每一條路徑的每一個交易日都當一次「你開始的那天」:
 *     一次放:   L = E(t+H) / E(t)
 *     分 N 份: D = (1/N) Σk [P(t+21k) / P(t)] · [E(t+H) / E(t+21k)]   (還沒放的錢停 0050 含息 P,每 21 個交易日放一份)
 *   H = 250 / 750 / 1250(1 / 3 / 5 年),17 條合併算分位;另算「H 天內帳上最低剩多少」「起跑後最長連續幾天低於本金」。
 *
 *   判定(事先登記,只看 3 年 H=750;N = 3 / 6 / 12 四條全過才在 App 加一句,取最小的 N):
 *     ① p5(D) − p5(L) ≥ +0.10   ② p50(L) − p50(D) ≤ 0.05
 *     ③ 前半(起跑 < 2019-01-01)與後半 p5 改善都 > 0   ④ 拿掉兩段最壞起跑(2018-06-12~2020-03-19、2021-07-02~2022-10-25)後 p5 改善仍 > 0
 *   ⛔ 只描述歷史、⛔ 預測;⛔ 動 auto_trade(分批 = 使用者自己每月調帳戶總資金)。
 *
 *   用法:LEAD_EQ=<EQ_DIR(現行,含跌 20% 收一半)> [LEAD_EQ_REF=<EQ_DIR(全攻,只描述)>] DATA_DIR=<含 _bench0050.json / _div0050.json>
 *         node scripts/entry_timing_probe.mjs out.json   ・   node scripts/entry_timing_probe.mjs --selftest
 *   注入(selftest 必紅):ET_INJECT=peek(結算用到 H 天之後的淨值)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { quantile, readLead, read50 } from './health_base.mjs';

export const HS = [250, 750, 1250];
export const NS = [1, 3, 6, 12];               // 1 = 一次放(決定性對照)
export const STEP = 21;
export const LV = [1, 5, 10, 25, 50, 75, 90];
export const SPLIT = '2019-01-01';
export const BAD = [['2018-06-12', '2020-03-19'], ['2021-07-02', '2022-10-25']];
export const GATE = { H: 750, p5: 0.10, med: 0.05 };
const INJ = process.env.ET_INJECT || '';
const r4 = x => (x == null || !Number.isFinite(x)) ? null : Math.round(x * 1e4) / 1e4;

/** 0050 含息對齊到一條路徑的日期:那天沒有 → 用之前最近一天(⛔ 用之後的);路徑第一天之前完全沒有 0050 → throw */
export function align(pd, b50) {
    const P = new Float64Array(pd.length);
    let k = -1;
    for (let i = 0; i < pd.length; i++) {
        while (k + 1 < b50.d.length && b50.d[k + 1] <= pd[i]) k++;
        if (k < 0) throw new Error(`0050 在 ${pd[i]} 之前沒有資料`);
        P[i] = b50.v[k];
    }
    return P;
}

/** 一條路徑、起跑 i、放 H 天、分 N 份 → 結算時每 1 元變多少;超出資料 → null */
export function outcome(E, P, i, H, N, step = STEP) {
    const j = i + H + (INJ === 'peek' ? 5 : 0);
    if (j >= E.length) return null;
    if (N === 1) return E[j] / E[i];
    let s = 0;
    for (let k = 0; k < N; k++) { const a = i + step * k; if (a > j) return null; s += (P[a] / P[i]) * (E[j] / E[a]); }
    return s / N;
}

/** 起跑 i 之後 H 天內帳上最低剩多少(每 1 元;分 N 份 = 已放的照 👑、還沒放的照 0050) */
export function lowest(E, P, i, H, N, step = STEP) {
    const j = i + H; if (j >= E.length) return null;
    let mn = 1;
    for (let m = i; m <= j; m++) {
        let v = 0;
        for (let k = 0; k < N; k++) { const a = i + step * k; v += a <= m ? (P[a] / P[i]) * (E[m] / E[a]) : P[m] / P[i]; }
        v /= N; if (v < mn) mn = v;
    }
    return mn;
}

/** 一次放:起跑後最長連續幾個交易日低於本金(資料結束還沒回來 → 算到資料最後一天,標 open) */
export function underwater(E, i) {
    let best = 0, cur = 0, open = false;
    for (let m = i + 1; m < E.length; m++) { if (E[m] < E[i]) { cur++; if (cur > best) best = cur; } else cur = 0; }
    if (cur > 0 && cur === best) open = true;
    return { days: best, open };
}

/** paths = [{d, E, P}];filt(日期) → 要不要算這個起跑日 */
export function dist(paths, H, N, filt = null, withLow = false) {
    const xs = [], lows = []; let worst = null, nBelow = 0;
    for (let pi = 0; pi < paths.length; pi++) {
        const { d, E, P } = paths[pi];
        for (let i = 0; i + H < E.length; i++) {
            if (filt && !filt(d[i])) continue;
            const o = outcome(E, P, i, H, N); if (o == null) continue;
            xs.push(o); if (o < 1) nBelow++;
            if (!worst || o < worst.v) worst = { v: o, d: d[i], path: pi };
            if (withLow) lows.push(lowest(E, P, i, H, N));
        }
    }
    xs.sort((a, b) => a - b); lows.sort((a, b) => a - b);
    const q = {}; for (const p of LV) q[p] = r4(quantile(xs, p));
    const ql = {}; if (withLow) for (const p of LV) ql[p] = r4(quantile(lows, p));
    return { n: xs.length, q, below: xs.length ? r4(nBelow / xs.length) : null, worst: worst && { v: r4(worst.v), d: worst.d, path: worst.path }, ...(withLow ? { low: ql } : {}) };
}

const inBad = d => BAD.some(([a, b]) => d >= a && d <= b);
/** 判定:base = 一次放,cand = 分 N 份;各段 = {all, h1, h2, nobad} 的 dist */
export function judge(L, D) {
    const imp = x => (D[x].q[5] ?? NaN) - (L[x].q[5] ?? NaN);
    const c1 = imp('all') >= GATE.p5 - 1e-9;
    const cost = (L.all.q[50] ?? NaN) - (D.all.q[50] ?? NaN);
    const c2 = cost <= GATE.med + 1e-9;
    const c3 = imp('h1') > 0 && imp('h2') > 0;
    const c4 = imp('nobad') > 0;
    return { p5imp: r4(imp('all')), medCost: r4(cost), p5h1: r4(imp('h1')), p5h2: r4(imp('h2')), p5nobad: r4(imp('nobad')), c: [c1, c2, c3, c4], pass: c1 && c2 && c3 && c4 };
}

export function study(paths, { withLow = true } = {}) {
    const res = {};
    const F = { all: null, h1: d => d < SPLIT, h2: d => d >= SPLIT, nobad: d => !inBad(d) };
    for (const H of HS) {
        res[H] = {};
        for (const N of NS) {
            res[H][N] = {};
            for (const [k, f] of Object.entries(F)) {
                if (H !== GATE.H && k !== 'all') continue;
                res[H][N][k] = dist(paths, H, N, f, withLow && k === 'all');
            }
        }
    }
    const gate = {}; let pick = null;
    for (const N of NS.filter(n => n > 1)) { gate[N] = judge(res[GATE.H][1], res[GATE.H][N]); if (gate[N].pass && pick == null) pick = N; }
    return { res, gate, pick };
}

function loadPaths(dir, b50) {
    return readLead(dir).map(p => ({ d: p.d, E: Float64Array.from(p.v), P: align(p.d, b50) }));
}

async function main() {
    const out = process.argv[2], LE = process.env.LEAD_EQ, RE = process.env.LEAD_EQ_REF, DATA = process.env.DATA_DIR;
    if (!out || !LE || !DATA) { console.error('用法:LEAD_EQ=<EQ_DIR> [LEAD_EQ_REF=<EQ_DIR>] DATA_DIR=<d16> node scripts/entry_timing_probe.mjs out.json'); process.exit(2); }
    const leads = readLead(LE);
    if (leads.length < 17) { console.error(`🚨 ${LE} 只有 ${leads.length} 條淨值(要 17 條)→ 拒跑`); process.exit(1); }
    const from = leads.map(p => p.d[0]).sort()[0], to = leads.map(p => p.d.at(-1)).sort().at(-1);
    if (to > '2026-11-06') { console.error(`🚨 淨值到 ${to},超過封存日 2026-11-06 → 拒跑`); process.exit(1); }
    const b50 = read50(DATA, '2000-01-01', to);
    const paths = loadPaths(LE, b50);
    const t0 = Date.now();
    const S = study(paths);
    const e50 = { d: b50.d, E: Float64Array.from(b50.v), P: Float64Array.from(b50.v) };
    const e50s = {}; for (const H of HS) e50s[H] = dist([{ ...e50, d: e50.d.slice(), E: e50.E.filter((_, i) => e50.d[i] >= from), P: e50.P.filter((_, i) => e50.d[i] >= from) }].map(x => ({ ...x, d: x.d.filter(d => d >= from) })), H, 1, null, true);
    let ref = null;
    if (RE) { const rp = loadPaths(RE, b50); if (rp.length >= 17) ref = study(rp, { withLow: true }); }
    const uw = []; for (const p of paths) for (let i = 0; i < p.E.length; i += 5) uw.push(underwater(p.E, i).days);
    uw.sort((a, b) => a - b);
    const res = {
        asof: new Date().toISOString().slice(0, 10), x: 'EXP-20261202-02', from, to, paths: paths.length,
        rule: { HS, NS, STEP, GATE, SPLIT, BAD, park: '0050 含息' },
        lead: S, ref, e0050: e50s,
        uw: { q: Object.fromEntries([50, 75, 90, 95, 99].map(p => [p, quantile(uw, p)])), max: uw.at(-1), share250: r4(uw.filter(x => x > 250).length / uw.length), share500: r4(uw.filter(x => x > 500).length / uw.length) },
    };
    fs.writeFileSync(out, JSON.stringify(res, null, 1));
    const wan = x => x == null ? '—' : `${Math.round(x * 100)} 萬`;
    console.log(`📂 👑 ${paths.length} 條 ${from}~${to}・0050 含息 ${b50.d.length} 天・算 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    for (const H of HS) {
        console.log(`\n⏱️ ${H / 250} 年後(100 萬起跑)   最倒楣1% / 5% / 10% / 25% / 中位 / 75% ・低於 100 萬 ・最倒楣那天`);
        for (const N of NS) { const r = S.res[H][N].all; console.log(`  ${N === 1 ? '一次放 ' : `分 ${N} 個月`.padEnd(5)} ${LV.slice(0, 6).map(p => wan(r.q[p])).join(' / ')} ・${(r.below * 100).toFixed(0)}% ・${r.worst.d} ${wan(r.worst.v)}${r.low ? ` ・${H / 250} 年內帳上最低 中位 ${wan(r.low[50])}・最倒楣 5% ${wan(r.low[5])}` : ''}`); }
        const e = e50s[H]; console.log(`  0050 一次放 ${LV.slice(0, 6).map(p => wan(e.q[p])).join(' / ')} ・${(e.below * 100).toFixed(0)}%`);
        if (ref) { const r = ref.res[H][1].all; console.log(`  (全攻・不收一半)一次放 ${LV.slice(0, 6).map(p => wan(r.q[p])).join(' / ')} ・${(r.below * 100).toFixed(0)}%`); }
    }
    console.log(`\n🌊 一次放:起跑後最長連續低於本金 中位 ${res.uw.q[50]} 天・90% ${res.uw.q[90]} 天・最長 ${res.uw.max} 天;超過 1 年 ${(res.uw.share250 * 100).toFixed(0)}%・超過 2 年 ${(res.uw.share500 * 100).toFixed(0)}%`);
    console.log(`\n🧪 判定(3 年;① p5 多 ≥ 0.10 ② 中位少 ≤ 0.05 ③ 前後半 p5 都改善 ④ 拿掉兩段最壞起跑仍改善)`);
    for (const [N, g] of Object.entries(S.gate)) console.log(`  分 ${N} 個月:p5 ${g.p5imp >= 0 ? '+' : ''}${g.p5imp}・中位少 ${g.medCost}・前半 ${g.p5h1}・後半 ${g.p5h2}・拿掉最壞 ${g.p5nobad} → ${g.c.map(c => c ? '✅' : '⛔').join('')} ${g.pass ? '過' : '沒過'}`);
    console.log(S.pick ? `\n✅ 取分 ${S.pick} 個月` : '\n⛔ 沒有一個 N 四條全過 → 只描述、⛔ 動 App');
}

// ───────── selftest ─────────
function selftest() {
    let ok = 0, bad = 0;
    const T = (c, m) => { if (c) ok++; else { bad++; console.log('❌', m); } };
    const days = n => { const d = []; let t = Date.UTC(2011, 0, 3); while (d.length < n) { const x = new Date(t); if (x.getUTCDay() % 6) d.push(x.toISOString().slice(0, 10)); t += 864e5; } return d; };
    const n = 1600, d = days(n);
    const flat = new Float64Array(n).fill(1);
    // ① N=1 == 一次放(決定性對照)
    const up = Float64Array.from({ length: n }, (_, i) => Math.pow(1.0005, i));
    T(Math.abs(outcome(up, flat, 10, 750, 1) - up[760] / up[10]) < 1e-12, '① N=1 要等於 E(t+H)/E(t)');
    // ② 一路漲、0050 不動 → 一次放比分批好
    T(outcome(up, flat, 0, 750, 1) > outcome(up, flat, 0, 750, 6), '② 一路漲 → 一次放比較好');
    // ③ 一開始就腰斬、之後回到起點 → 分批比較好
    const crash = Float64Array.from({ length: n }, (_, i) => i <= 42 ? 1 - 0.5 * i / 42 : Math.min(1, 0.5 + 0.5 * (i - 42) / 400));
    T(outcome(crash, flat, 0, 750, 6) > outcome(crash, flat, 0, 750, 1) + 0.2, '③ 一開始腰斬 → 分 6 個月明顯比較好');
    T(Math.abs(lowest(crash, flat, 0, 750, 1) - 0.5) < 1e-9 && lowest(crash, flat, 0, 750, 6) > 0.5, '③ 一次放帳上最低剩一半;分批最低比較高');
    // ④ 前視:結算日之後才暴漲,結果⛔ 包含它
    const jump = Float64Array.from({ length: n }, (_, i) => i > 760 ? 3 : 1);
    T(outcome(jump, flat, 10, 750, 1) === 1, '④ 結算日(第 760 根)之後的暴漲⛔ 算進來(ET_INJECT=peek 必紅)');
    // ⑤ 0050 對齊只用之前的值
    const b = { d: [d[0], d[5], d[9]], v: [1, 2, 3] };
    const P = align(d.slice(0, 12), b);
    T(P[4] === 1 && P[5] === 2 && P[8] === 2 && P[11] === 3, '⑤ 0050 那天沒有 → 用之前最近一天(⛔ 之後的)');
    let thr = false; try { align(['2010-12-31'], b); } catch (_) { thr = true; } T(thr, '⑤ 路徑第一天之前沒有 0050 → throw');
    // ⑥ 判定的邊界
    const mk = (p5, p50) => ({ q: { 5: p5, 50: p50 } });
    const L = { all: mk(0.7, 1.5), h1: mk(0.7, 1.4), h2: mk(0.7, 1.6), nobad: mk(0.8, 1.5) };
    const ok1 = judge(L, { all: mk(0.8, 1.45), h1: mk(0.75, 1), h2: mk(0.71, 1), nobad: mk(0.81, 1) });
    T(ok1.pass === true, '⑥ p5 多 0.10(邊界)・中位少 0.05(邊界)・兩段 / 拿掉最壞都改善 → 過');
    T(judge(L, { all: mk(0.8, 1.44), h1: mk(0.75, 1), h2: mk(0.71, 1), nobad: mk(0.81, 1) }).pass === false, '⑥ 中位少 0.06 → 不過');
    T(judge(L, { all: mk(0.79, 1.5), h1: mk(0.75, 1), h2: mk(0.71, 1), nobad: mk(0.81, 1) }).pass === false, '⑥ p5 只多 0.09 → 不過');
    T(judge(L, { all: mk(0.85, 1.5), h1: mk(0.75, 1), h2: mk(0.69, 1), nobad: mk(0.81, 1) }).pass === false, '⑥ 後半 p5 變差 → 不過');
    T(judge(L, { all: mk(0.85, 1.5), h1: mk(0.75, 1), h2: mk(0.71, 1), nobad: mk(0.8, 1) }).pass === false, '⑥ 拿掉最壞起跑後沒改善 → 不過');
    // ⑦ dist / 篩選 / 最倒楣那天 / 低於本金
    const paths = [{ d, E: crash, P: flat }, { d, E: up, P: flat }];
    const all = dist(paths, 750, 1), h1 = dist(paths, 750, 1, x => x < '2012-01-01');
    T(all.n === 2 * (n - 750) && h1.n < all.n && h1.n > 0, '⑦ 篩選起跑日要真的少算');
    T(all.worst.d === d[0] && all.worst.path === 0, '⑦ 最倒楣那天 = 腰斬那條的第一天');
    const y1 = dist(paths, 250, 1);
    T(y1.below > 0 && y1.below < 1 && all.below === 0, `⑦ 1 年後低於 100 萬的比例在 0~1 之間(${y1.below});3 年後兩條都回到本金以上 → 0`);
    // ⑧ 低於本金最長連續天數
    const uw = underwater(crash, 0);
    T(uw.days >= 400 && uw.days < 460, `⑧ 腰斬那條起跑後連續 ${uw.days} 天低於本金`);
    T(underwater(up, 0).days === 0, '⑧ 一路漲 → 0 天');
    // ⑨ study 會挑最小的 N
    const st = study(paths, { withLow: false });
    T(Object.keys(st.gate).join(',') === '3,6,12' && (st.pick === null || [3, 6, 12].includes(st.pick)), '⑨ 判定只看 3 / 6 / 12');
    console.log(`selftest:${ok} 過 / ${bad} 失敗`);
    return bad ? 1 : 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) { if (process.argv.includes('--selftest')) process.exit(selftest()); else main().catch(e => { console.error('❌', e); process.exit(1); }); }

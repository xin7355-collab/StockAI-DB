#!/usr/bin/env node
// 📊 dtr_extreme_probe.mjs —— 全市場當沖占比到極端之後,加權接下來 20 天會不會不一樣(「App 加上人性」第 7 期第 ⑧ 題,EXP-20261222-01)
//
// 為什麼要測:人性頁有一條「當沖成交金額占比(上市)」標成「貪(短線進出多)」,⛔ 從來沒回測過「到極端之後大盤會怎樣」。
//   V82.6.4 起 hist_daily.py 每晚往前補證交所 TWTB4U 當日沖銷交易統計;12/21 補到 2020-09 以前 → 照寫死的設計跑。
// 資料:origin/data 的 dtr_hist.json × 加權(lib_crash.loadIndex:idx_long + idx_long_early + ^TWII)
// 占比 = (當沖買進金額占比 + 賣出金額占比) / 2 —— 跟 mood_build.mjs 的 dtAmt 同一個算式(人性頁同一份)。
// 只用 2020-12-24 ~ 2026-11-06 那段(寫死;2020-12-24 = 2022-01-03 往前 250 個加權交易日)。
// 時間點(⛔ 前視):當沖統計收盤後才公布 → t 那天的占比,最早下一個交易日 r 才用得到;一律從 r 收盤起算(同 yen_surge_probe)。
// 極端:每天只跟自己之前最少 250、最多 750 個交易日比(⛔ 含當天;⛔ 整段百分位 —— 2014 年初不到 1%、2022 約 46% = 制度斷點)。
// 對手:同一段期間、同一個波動五分位(r 之前 20 天實現波動、只用之前的日子分組)、同一種事件沒有觸發的日子,照事件分布加權。
//
// 跑法:IDX_LONG IDX_EARLY TWII_NOW DTR_HIST [BENCH0050 DIV0050] node scripts/dtr_extreme_probe.mjs [out.json]
//       node scripts/dtr_extreme_probe.mjs --selftest
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadIndex, mean, r2, rng } from './lib_crash.mjs';
import { volBuckets, topYear } from './yen_surge_probe.mjs';
import { trSeries } from './lib_totalreturn.mjs';

// ⭐ 事先登記的判定(EXP-20261222-01 寫死;⛔ 跑完再改)
export const RULE = { from: '2020-12-24', evFrom: '2022-01-03', seal: '2026-11-06', oos: '2026-11-07', minWin: 250, maxWin: 750, dedup: 20, h: 20,
    minN: 20, effect: 1.0, effectNoTop: 0.5, p: 0.025, sims: 300, split: '2024-06-01' };
// dir:−1 = 預期之後比較差(高 = 貪)、+1 = 預期之後比較好(低)
export const JUDGED = [{ id: 'H', side: 'hi', q: 0.95, avg: 1, dir: -1, zh: '當沖占比比近 1~3 年 95% 的日子高(H 高)' },
                       { id: 'L', side: 'lo', q: 0.95, avg: 1, dir: 1, zh: '當沖占比比近 1~3 年 95% 的日子低(L 低)' }];
export const DESC = [{ id: 'H90', side: 'hi', q: 0.90, avg: 1, dir: -1, zh: '高到第 90 百分位' },
                     { id: 'L10', side: 'lo', q: 0.90, avg: 1, dir: 1, zh: '低到第 10 百分位' },
                     { id: 'H20a', side: 'hi', q: 0.95, avg: 20, dir: -1, zh: '近 20 天平均高到第 95 百分位' },
                     { id: 'L20a', side: 'lo', q: 0.95, avg: 20, dir: 1, zh: '近 20 天平均低到第 5 百分位' }];

const D10 = s => String(s || '').replace(/\//g, '-').slice(0, 10);
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const r3 = x => x == null || !isFinite(x) ? null : +x.toFixed(3);

/** 一列 [成交股數占比, 買進金額占比, 賣出金額占比, …] → 買進 / 賣出金額占比平均(= mood_build dtAmt);缺一個 = null */
export const dtAmt = r => Array.isArray(r) && r[1] != null && r[2] != null && Number.isFinite(+r[1]) && Number.isFinite(+r[2]) ? (+r[1] + +r[2]) / 2 : null;

/** dtr_hist.json → { d: [...], v: [...] }(由舊到新、只留算得出來的日子) */
export function loadDtr(j, from = '0000', to = '9999') {
    const D = j && j.d && typeof j.d === 'object' ? j.d : null;
    if (!D) throw new Error('dtr_hist.json 沒有 d');
    const d = [], v = [];
    for (const k of Object.keys(D).filter(k => k >= from && k <= to).sort()) { const x = dtAmt(D[k]); if (x != null) { d.push(k); v.push(x); } }
    return { d, v };
}

/** 近 n 天平均(前 n−1 天 = null) */
export function avgN(v, n) {
    if (n <= 1) return v.slice();
    const out = new Array(v.length).fill(null); let s = 0;
    for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; }
    return out;
}

/** 極端日(T 的索引):每天只跟之前最少 minWin、最多 maxWin 個值比(⛔ 含當天);hi = 比 ≥q 的日子高、lo = 比 ≥q 的日子低 */
export function extremes(T, side, q, R = RULE) {
    const out = [];
    for (let k = 0; k < T.v.length; k++) {
        const x = T.v[k]; if (x == null || T.d[k] < R.evFrom) continue;
        const w = []; for (let j = k - 1; j >= 0 && w.length < R.maxWin; j--) if (T.v[j] != null) w.push(T.v[j]);
        if (w.length < R.minWin) continue;
        let c = 0; for (const y of w) if (side === 'hi' ? y < x : y > x) c++;
        if (c / w.length >= q) out.push(k);
    }
    return out;
}

/** 台股日:r = 第一個 > t 的交易日(看得到的那天)、b0 = t 那天(t 不是交易日 = −1) */
export function toR(Sd, t) {
    let lo = 0, hi = Sd.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (Sd[m] > t) hi = m; else lo = m + 1; }
    return { r: lo < Sd.length ? lo : -1, b0: lo >= 1 && Sd[lo - 1] === t ? lo - 1 : -1 };
}

/** 事件 → { raw: Set(所有觸發的 r), evs: [{r, b0, t, x}](同一種 dedup 個交易日內只算第一次) } */
export function events(S, T, side, q, R = RULE) {
    const raw = new Set(), evs = []; let last = -1e9;
    for (const k of extremes(T, side, q, R)) {
        const { r, b0 } = toR(S.d, T.d[k]); if (r < 0) continue;
        raw.add(r);
        if (r - last < R.dedup) continue;
        evs.push({ r, b0, t: T.d[k], x: T.v[k] }); last = r;
    }
    return { raw, evs };
}

/** 從 i 收盤起算的結果:h 天報酬(%)/ h 天內曾經跌 dd% 以上(100 / 0) */
export const fRet = h => (c, i) => (i >= 0 && i + h < c.length && c[i] > 0 && c[i + h] > 0 ? (c[i + h] / c[i] - 1) * 100 : null);
export const fHit = (h, dd) => (c, i) => {
    if (i < 0 || i + h >= c.length || !(c[i] > 0)) return null;
    let mn = Infinity; for (let k = i + 1; k <= i + h; k++) { if (!(c[k] > 0)) return null; mn = Math.min(mn, c[k]); }
    return mn <= c[i] * (1 - dd / 100) ? 100 : 0;
};

/** 事件 vs 同一段期間、同一個波動五分位、同一種事件沒有觸發的日子(照事件分布加權);o.c = 換一條價格(0050 含息) */
export function deltaF(S, B, E, f, o = {}) {
    const c = o.c || S.c, from = o.from || '0000', to = o.to || '9999', skipY = o.skipY || null;
    const base = [0, 1, 2, 3, 4].map(() => ({ n: 0, s: 0 }));
    for (let i = 0; i < c.length; i++) {
        if (B[i] == null || E.raw.has(i) || S.d[i] < from || S.d[i] >= to) continue;
        const x = f(c, i); if (x == null) continue;
        base[B[i]].n++; base[B[i]].s += x;
    }
    const rows = [];
    for (const e of E.evs) {
        const dd = S.d[e.r];
        if (dd == null || dd < from || dd >= to || (skipY && dd.slice(0, 4) === skipY)) continue;
        const b = B[e.r], x = f(c, e.r);
        if (b == null || x == null || !base[b].n) continue;
        rows.push({ x, base: base[b].s / base[b].n });
    }
    if (!rows.length) return { n: 0, delta: null };
    const ev = mean(rows.map(z => z.x)), bl = mean(rows.map(z => z.base));
    return { n: rows.length, ev: r2(ev), base: r2(bl), delta: r2(ev - bl), med: r2(median(rows.map(z => z.x))) };
}

/** 安慰劑的平移:事件(與觸發日)整串在「這段期間」的交易日上循環平移(保留群聚)→ sims 組
 *  ⛔ 在整條加權(2000 起)上平移 —— 平移到期間外的事件會被對手那段的起訖濾掉,等於安慰劑偷偷變少(selftest ⑧) */
export function shiftPlan(S, E, o = {}, R = RULE) {
    const sims = o.sims ?? R.sims, rnd = rng(o.seed ?? 7), from = o.from || R.evFrom;
    const i0 = S.d.findIndex(d => d >= from); if (i0 < 0) return [];
    const L = S.c.length - i0; if (L < 60) return [];
    const out = [];
    for (let s = 0; s < sims; s++) {
        const off = 20 + Math.floor(rnd() * (L - 40)), sh = r => i0 + ((r - i0 + off) % L);
        out.push({ raw: new Set([...E.raw].filter(r => r >= i0).map(sh)), evs: E.evs.filter(e => e.r >= i0).map(e => ({ r: sh(e.r) })).sort((a, b) => a.r - b.r) });
    }
    return out;
}

/** 安慰劑:每一組平移重算差;回單尾 p(預期方向上至少一樣極端的比例) */
export function placeboF(S, B, E, f, obs, dir, o = {}, R = RULE) {
    let ge = 0, n = 0;
    for (const E2 of shiftPlan(S, E, o, R)) {
        const d = deltaF(S, B, E2, f, o).delta; if (d == null) continue;
        n++; if (dir < 0 ? d <= obs : d >= obs) ge++;
    }
    return n ? (ge + 1) / (n + 1) : null;
}

/** ⭐ 事先登記的判定(五條全過才算有用):(0) 次數 ≥ 20 (1) 差 ≥ 1.0(方向上)(2) 兩段同方向 (3) 安慰劑單尾 p < 0.025 (4) 拿掉事件最多那一年仍同方向且 |差| ≥ 0.5 */
export function judge(S, B, E, dir, o = {}, R = RULE) {
    const f = fRet(R.h), base = { from: R.evFrom, ...o };
    const all = deltaF(S, B, E, f, base), a = deltaF(S, B, E, f, { ...base, to: R.split }), b = deltaF(S, B, E, f, { ...base, from: R.split });
    const ty = topYear(S, E.evs.filter(e => S.d[e.r] >= base.from && f(S.c, e.r) != null)), noTop = deltaF(S, B, E, f, { ...base, skipY: ty });
    const p = all.delta == null ? null : placeboF(S, B, E, f, all.delta, dir, base, R);
    const sg = x => x != null && (dir < 0 ? x < 0 : x > 0);
    const pass = [all.n >= R.minN, all.delta != null && (dir < 0 ? all.delta <= -R.effect : all.delta >= R.effect), sg(a.delta) && sg(b.delta),
                  p != null && p < R.p, sg(noTop.delta) && Math.abs(noTop.delta) >= R.effectNoTop];
    return { all, a, b, topYear: ty, noTop, p: r3(p), pass, ok: pass.every(Boolean) };
}

/** 只描述:事件那天(t)加權漲跌 vs 這段期間全部日子 */
export function gapStats(S, evs, from) {
    const g = evs.filter(e => e.b0 > 0).map(e => (S.c[e.b0] / S.c[e.b0 - 1] - 1) * 100);
    const all = []; for (let i = 1; i < S.c.length; i++) if (S.d[i] >= from) all.push((S.c[i] / S.c[i - 1] - 1) * 100);
    return { n: g.length, mean: r2(mean(g)), big: r2(g.filter(x => Math.abs(x) >= 2).length / (g.length || 1) * 100), allMean: r2(mean(all)), allBig: r2(all.filter(x => Math.abs(x) >= 2).length / (all.length || 1) * 100) };
}

export const truncate = (S, last) => { let n = 0; while (n < S.d.length && S.d[n] <= last) n++; return { d: S.d.slice(0, n), c: S.c.slice(0, n) }; };
const segT = (T, from, to) => { const d = [], v = []; T.d.forEach((x, i) => { if (x >= from && x <= to) { d.push(x); v.push(T.v[i]); } }); return { d, v }; };
const withAvg = (T, n) => (n > 1 ? { d: T.d, v: avgN(T.v, n) } : T);

/** 主程式:Sfull = 加權(全部)、Tfull = 當沖占比(全部)、c50 = 0050 含息(日期 → 指數;可省) */
export function run(Sfull, Tfull, c50map = null, log = console.log, R = RULE) {
    const S = truncate(Sfull, R.seal), T = segT(Tfull, R.from, R.seal), B = volBuckets(S.c);
    const c50 = c50map ? S.d.map(d => c50map.get(d) ?? null) : null, base = { from: R.evFrom };
    const out = { exp: 'EXP-20261222-01', rule: R, idx: [S.d[0], S.d.at(-1)], dtr: { from: T.d[0], to: T.d.at(-1), n: T.d.length }, judged: {}, desc: {}, oos: {} };
    log(`📊 當沖占比到極端 → 加權 ${R.h} 天:占比 ${T.d[0]} ~ ${T.d.at(-1)}(${T.d.length} 天)・事件從 ${R.evFrom} 起・加權截在 ${R.seal}(封存)`);
    log(`主判:r(t 的下一個交易日)收盤之後 ${R.h} 天報酬,事件 vs 同一段期間同一波動五分位的非事件日`);
    for (const [grp, list] of [['judged', JUDGED], ['desc', DESC]]) {
        for (const J of list) {
            const E = events(S, withAvg(T, J.avg), J.side, J.q, R);
            const row = { zh: J.zh, raw: E.raw.size, n: E.evs.length, last: E.evs.slice(-5).map(e => e.t) };
            if (grp === 'judged') {
                Object.assign(row, judge(S, B, E, J.dir, {}, R), { h5: deltaF(S, B, E, fRet(5), base), h60: deltaF(S, B, E, fRet(60), base),
                    hit: deltaF(S, B, E, fHit(20, 5), base), b50: c50 ? deltaF(S, B, E, fRet(R.h), { ...base, c: c50 }) : null, gap: gapStats(S, E.evs, R.evFrom) });
            } else row.all = deltaF(S, B, E, fRet(R.h), base);
            out[grp][J.id] = row;
            const A = row.all;
            log(`\n${grp === 'judged' ? '⭐' : '・'} ${J.zh}:觸發 ${row.raw} 天 → ${R.dedup} 天內只算一次 ${row.n} 次`);
            log(`  ${R.h} 天報酬:事件 ${A.ev}%(中位數 ${A.med}%)vs 同波動組平常 ${A.base}% → 差 ${A.delta} 個百分點(n=${A.n})`);
            if (grp === 'judged') {
                log(`  兩段:~${R.split} ${row.a.delta}(n=${row.a.n})/ ${R.split}~ ${row.b.delta}(n=${row.b.n})・拿掉 ${row.topYear} 年 ${row.noTop.delta}・安慰劑 p ${row.p}`);
                log(`  判定 (0) 次數 (1) 差 (2) 兩段 (3) 安慰劑 (4) 去最多那年:${row.pass.map(x => (x ? '✅' : '⛔')).join(' ')} → ${row.ok ? '✅ 有用' : '⛔ 沒有用(或說不準)'}`);
                log(`  只描述:5 天差 ${row.h5.delta}・60 天差 ${row.h60.delta}・20 天內跌 ≥5% ${row.hit.ev}% vs ${row.hit.base}%(差 ${row.hit.delta})・0050 含息 20 天差 ${row.b50 ? row.b50.delta : '—'}`);
                log(`  事件那天加權:平均 ${row.gap.mean}%・漲跌 ≥2% ${row.gap.big}%(這段全部日子 ${row.gap.allMean}% / ${row.gap.allBig}%)`);
            }
            if (row.last.length) log(`  最近 5 次:${row.last.join('、')}`);
        }
    }
    // 封存日之後(只描述):整段資料跑一次,只留決定日在封存日之後的
    const Tf = segT(Tfull, R.from, '9999');
    for (const J of JUDGED) {
        const E = events(Sfull, Tf, J.side, J.q, R), evs = E.evs.filter(e => Sfull.d[e.r] >= R.oos);
        out.oos[J.id] = evs.map(e => ({ t: e.t, r: Sfull.d[e.r], ret20: r2(fRet(R.h)(Sfull.c, e.r)), ret5: r2(fRet(5)(Sfull.c, e.r)) }));
        log(`\n🔒 ${R.oos} 之後(只描述)${J.id}:${evs.length} 次 ${out.oos[J.id].map(x => `${x.t}→20 天 ${x.ret20 ?? '還沒滿'}%`).join('、')}`);
    }
    const ok = JUDGED.filter(J => out.judged[J.id].ok).map(J => J.id);
    out.verdict = ok.length ? `✅ ${ok.join(' / ')} 有用` : '⛔ 兩個都沒過';
    log('\n' + '═'.repeat(80) + `\n${out.verdict}`);
    return out;
}

// ═══════════ 自我測試 ═══════════
function selftest() {
    let bad = 0; const ok = (n, c, x = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + x}`); if (!c) bad++; };
    const days = []; for (let t = Date.UTC(2016, 0, 4); days.length < 2000; t += 864e5) { const w = new Date(t).getUTCDay(); if (w && w < 6) days.push(new Date(t).toISOString().slice(0, 10)); }
    const RT = { ...RULE, from: days[300], evFrom: days[560], seal: days[1900], oos: days[1901], split: days[1230], sims: 150 };
    // 合成:占比 40 ± 雜訊,隨機一天跳高 / 跳低(各約 40 天一次);加權日報酬 ±1%;plant = 高那幾天的下一個交易日之後連跌 10 天
    const mk = (plant, seed = 3) => {
        const Rn = rng(seed), Rs = rng(41), v = [], c = [100], hiAt = new Set();
        for (let i = 0; i < days.length; i++) {
            const u = Rs(); let x = 40 + (Rn() - 0.5) * 2;
            if (i > 300 && u < 1 / 40) { x += 6; hiAt.add(i); } else if (i > 300 && u < 2 / 40) x -= 6;
            v.push(x);
        }
        let left = 0;
        for (let i = 1; i < days.length; i++) {
            let ret = (Rn() - 0.5) * 0.02;
            if (plant && left > 0 && left <= 10) ret -= 0.004;
            if (left > 0) left--;
            if (hiAt.has(i - 1)) left = 11;           // t = i−1 → r = i;r 收盤之後(i+1 起)連跌 10 天(⛔ 碰 r 當天)
            c.push(c[i - 1] * (1 + ret));
        }
        return { S: { d: days, c }, T: { d: days, v } };
    };
    const P = mk(true), Z = mk(false), quiet = () => {};
    const oP = run(P.S, P.T, null, quiet, RT), oZ = run(Z.S, Z.T, null, quiet, RT);
    ok('① 埋了「高之後連跌」→ H 五條都過', oP.judged.H.ok, JSON.stringify({ d: oP.judged.H.all.delta, n: oP.judged.H.all.n, p: oP.judged.H.p, pass: oP.judged.H.pass }));
    ok('① 決定性對照:同一份占比沒埋 → H ⛔、差接近 0', !oZ.judged.H.ok && Math.abs(oZ.judged.H.all.delta) < 1.0, JSON.stringify({ d: oZ.judged.H.all.delta, p: oZ.judged.H.p }));
    ok('① 沒埋的 L 也 ⛔(⛔ 空過:事件夠多)', !oZ.judged.L.ok && oZ.judged.L.all.n >= 20 && oZ.judged.H.all.n >= 20, JSON.stringify({ nH: oZ.judged.H.all.n, nL: oZ.judged.L.all.n }));
    // ② 百分位 ⛔ 含當天、窗口最少 250 最多 750
    const RW = { ...RULE, evFrom: '0000' }, dd = n => days.slice(0, n);
    const v2 = Array.from({ length: 250 }, (_, i) => i + 1); v2.push(238.5);
    ok('② 前 250 天 1~250、今天 238.5 → 比 238 天高 = 95.2% → H(含今天就變 94.8% → 不亮)', extremes({ d: dd(251), v: v2 }, 'hi', 0.95, RW).includes(250));
    ok('② 只有 249 天可以比 → ⛔ 算', !extremes({ d: dd(250), v: v2.slice(1) }, 'hi', 0.95, RW).includes(249));
    const v3 = [...Array(250).fill(1000), ...Array.from({ length: 750 }, (_, i) => i + 1), 745.5];
    ok('② 窗口最多 750 天:更早那 250 天的 1000 ⛔ 算進來(算進來就只有 74.5%)', extremes({ d: dd(1001), v: v3 }, 'hi', 0.95, RW).includes(1000));
    const v4 = Array.from({ length: 251 }, (_, i) => 300 - i);
    ok('② 低:一路往下 → 最後一天比 100% 的日子低 → L、⛔ H', extremes({ d: dd(251), v: v4 }, 'lo', 0.95, RW).includes(250) && !extremes({ d: dd(251), v: v4 }, 'hi', 0.95, RW).includes(250));
    // ③ r = 下一個交易日
    const a = toR(['2024-08-01', '2024-08-02', '2024-08-05'], '2024-08-02'), b = toR(['2024-08-01', '2024-08-02', '2024-08-05'], '2024-08-03');
    ok('③ 週五的占比 → 週一才用(r = 下一個交易日、b0 = 那天);不是交易日 → b0 = −1', a.r === 2 && a.b0 === 1 && b.r === 2 && b.b0 === -1, JSON.stringify([a, b]));
    // ④ 去重:每天都是極端(一路往上)→ 20 天一次
    const up = { d: days.slice(0, 900), v: Array.from({ length: 900 }, (_, i) => i) }, Su = { d: days.slice(0, 900), c: Array(900).fill(100) };
    const Eu = events(Su, up, 'hi', 0.95, RW);
    ok('④ 每天都是極端 → 同一種 20 個交易日內只算一次', Eu.evs.length === Math.ceil((900 - 250 - 1) / 20) && Eu.evs.every((e, i) => i === 0 || e.r - Eu.evs[i - 1].r >= 20) && Eu.raw.size === 649, `${Eu.evs.length} raw ${Eu.raw.size}`);
    // ⑤ 封存:封存日之後的占比與加權整段改掉 → 樣本內一個位元都不變
    const P5 = { S: { d: P.S.d, c: P.S.c.map((x, i) => (days[i] > RT.seal ? x * 1.7 : x)) }, T: { d: P.T.d, v: P.T.v.map((x, i) => (days[i] > RT.seal ? x + 9 : x)) } };
    const o5 = run(P5.S, P5.T, null, quiet, RT);
    ok('⑤ 封存日之後的資料整段改掉 → 判定一個位元都不變', JSON.stringify(o5.judged) === JSON.stringify(oP.judged));
    ok('⑤ 封存日之後另外記(只描述)', Array.isArray(oP.oos.H) && oP.oos.H.every(x => x.r >= RT.oos));
    // ⑥ 只是「本來就在跌、本來就顛」:事件只出在高波動又下跌的那幾段、之後沒有更差 → 跟全部日子比很差,跟同一波動組比 ≈ 0
    const R6 = rng(9), c6 = [100];
    for (let i = 1; i < days.length; i++) { const hv = Math.floor(i / 200) % 2 === 1; c6.push(c6[i - 1] * (1 + (R6() - 0.5) * (hv ? 0.06 : 0.01) + (hv ? -0.003 : 0.002))); }
    const S6 = { d: days, c: c6 }, B6 = volBuckets(c6);
    const ev6 = []; for (let i = 600; i < 1800; i += 23) if (Math.floor(i / 200) % 2 === 1 && B6[i] === 4) ev6.push({ r: i });
    const E6 = { raw: new Set(ev6.map(e => e.r)), evs: ev6 };
    const f20 = fRet(20), allM = mean(Array.from({ length: 1200 }, (_, k) => f20(c6, 600 + k)).filter(x => x != null)), d6 = deltaF(S6, B6, E6, f20, { from: days[600] });
    ok('⑥ 只是本來就在跌又顛:跟全部日子比差很多,跟同一波動組比小很多', d6.ev - allM <= -3 && Math.abs(d6.delta) < Math.abs(d6.ev - allM) / 3, JSON.stringify({ vsAll: r2(d6.ev - allM), vsBucket: d6.delta, n: d6.n }));
    // ⑦ 前視注入:用「之後 20 天報酬」定事件 → 一定量到大差(證明報酬窗口真的在 r 之後;事件若前視就會被看見)
    const BZ = volBuckets(Z.S.c), ev7 = []; for (let i = 600; i < 1850; i++) { const x = f20(Z.S.c, i); if (x != null && x < -3 && (!ev7.length || i - ev7.at(-1).r >= 20)) ev7.push({ r: i }); }
    const d7 = deltaF(Z.S, BZ, { raw: new Set(ev7.map(e => e.r)), evs: ev7 }, f20, { from: days[600] });
    ok('⑦ 偷看之後報酬的事件 → 差一定很大(< −3)', d7.delta < -3, d7.delta);
    // ⑧ 安慰劑只在這段期間裡平移
    const i0 = days.indexOf(RT.evFrom), Sx = { d: days, c: Z.S.c }, Ex = events(Sx, Z.T, 'hi', 0.95, RT);
    const plan = shiftPlan(Sx, Ex, { from: RT.evFrom, sims: 20 }, RT), nIn = Ex.evs.filter(e => e.r >= i0).length;
    ok('⑧ 安慰劑平移後的事件一個不少、都還在這段期間裡(⛔ 跑到期間外被濾掉)', plan.length === 20 && nIn >= 20 && plan.every(E2 => E2.evs.length === nIn && E2.evs.every(e => e.r >= i0 && e.r < days.length)),
        `${plan.length} 組・期間內 ${nIn} 次・最小 ${Math.min(...plan.flatMap(E2 => E2.evs.map(e => e.r)))} vs ${i0}`);
    // ⑨ dtAmt / loadDtr
    ok('⑨ 占比 = 買進 / 賣出金額占比平均(mood_build dtAmt);缺一個 → null', dtAmt([17, 30, 32]) === 31 && dtAmt([17, null, 32]) === null && dtAmt(null) === null);
    const L9 = loadDtr({ d: { '2021-01-05': [1, 2, 4], '2021-01-04': [1, 1, 3], '2021-01-06': [1, null, 3], '2020-12-31': [1, 9, 9] } }, '2021-01-01');
    ok('⑨ loadDtr 由舊到新、只留算得出來的、照起訖', JSON.stringify(L9) === JSON.stringify({ d: ['2021-01-04', '2021-01-05'], v: [2, 3] }), JSON.stringify(L9));
    let threw = false; try { loadDtr({}); } catch (_) { threw = true; }
    ok('⑨ 沒有 d → 丟例外(⛔ 當成沒事件)', threw);
    ok('⑨ 近 20 天平均:前 19 天 null', JSON.stringify(avgN([1, 2, 3, 4], 2)) === JSON.stringify([null, 1.5, 2.5, 3.5]));
    console.log(bad ? `\n❌ ${bad} 條沒過` : '\n✅ DTR_EXTREME_SELFTEST_PASS');
    return bad ? 1 : 0;
}

const IS_MAIN = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN) {
    if (process.argv.includes('--selftest')) process.exit(selftest());
    const S = loadIndex(process.env);
    if (!process.env.DTR_HIST) throw new Error('DTR_HIST 沒給');
    const T = loadDtr(JSON.parse(fs.readFileSync(process.env.DTR_HIST, 'utf8')));
    let c50 = null;
    if (process.env.BENCH0050) {
        const b = JSON.parse(fs.readFileSync(process.env.BENCH0050, 'utf8')), rows = Array.isArray(b) ? b : (b.data || []);
        const bars = rows.map(r => ({ d: D10(r.date), c: +r.close })).filter(x => x.c > 0).sort((x, y) => (x.d < y.d ? -1 : 1));
        const dv = process.env.DIV0050 ? ((JSON.parse(fs.readFileSync(process.env.DIV0050, 'utf8')).d || {})['0050'] || {}).h || [] : [];
        const tr = trSeries(bars, dv); c50 = new Map(tr.d.map((d, i) => [d, tr.v[i]]));
    }
    const out = run(S, T, c50);
    const f = process.argv.slice(2).find(a => a.endsWith('.json'));
    if (f) { fs.writeFileSync(f, JSON.stringify(out, null, 1)); console.log(`💾 ${f}`); }
}

#!/usr/bin/env node
/**
 * 📊 量價口訣「價先行量後行」探針 —— V83.0.8(實驗登錄 EXP-20261219-01;使用者 12/19 傳 IG 短影音的四句量價口訣)
 *
 * 四句:量價同步・量價背離・量先行價後行・價先行量後行 —— 前三句以前就測過(App `_SIGNAL_EDGE` 16 年表、48 指標掃描、
 *   `obv_probe`),最後一句只測過前半「無量創高」→ 這支補後半:「創高那天沒放量,之後量有沒有跟上」差多少。
 *
 * 事件(價先):第 t 天收盤 ≥ 前 20 根(不含 t)最高收盤,而且第 t 天量 < 前 20 根(不含 t)平均量 × k
 *   (同 App `_detectVolPriceDiverge`「無量創高」的寫法;App 用 0.9,這裡主格 1.0、高原 0.8~1.2)
 * 分組(基準量 = 事件那天前 20 根平均量,之後固定不動):
 *   C  量後行 = 第 t+1 ~ t+W 天裡第一個「量 ≥ 基準量 × m 而且收盤 ≥ 第 t 天收盤」的那天 j → 第 j+1 天開盤買
 *   U  沒補量 = W 天內都沒有那種日子 → 第 t+W+1 天開盤買(U0 量都沒來 / U1 量來了但收盤跌回事件價以下)
 * 口徑(本站一律):決定那天收盤之後才知道 → 隔天開盤買、抱 H 天收盤賣、含息(_div16);開在漲停附近 = 買不到(lib_limit);
 *   事件前 20 根到出場日碰到價格斷崖(lib_cliff)不算;對照 = 同一天(決定那天)全部股票同樣買法的平均;
 *   同一檔同一格 10 個交易日內只算第一次(去重看事件流本身,跟要不要報那一段無關)。
 * 🔒 樣本內 = 決定日 2011-01-03 起,事件日與出場日都 ≤ 2026-11-06(資料先截在封存日);2026-11-07 之後只描述。
 * 判定三個說法(條件寫死在實驗登錄,這裡只照做):
 *   說法一「量後行 = 可以買」:C 六關 + 高原 45 格 C 全部 > 0;兩者都過才跑安慰劑(PLACEBO=1:同一檔換到前後 40~120 個交易日)
 *   說法二「有補量比沒補量好」:C − U > 0、Welch p ≤ 0.05 + 高原 45 格 C − U 全部 > 0
 *   說法三「沒補量 = 假突破」:U 取負號過六關 + 高原 45 格 U 全部 < 0
 *
 * 用法:DATA_DIR=<d16> DIV=<d16>/_div16.json node --max-old-space-size=6000 scripts/volfollow_probe.mjs [out.json]
 *       (PLACEBO=1 另跑安慰劑;依登記只有說法一六關與高原都過才跑)
 *       node scripts/volfollow_probe.mjs --selftest
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { baseAdd, increments, gates, negate, fmtG, pTwo, COST } from './lib_evgate.mjs';
import { limitOf } from './lib_limit.mjs';
import { cliffPrefix, cliffIn } from './lib_cliff.mjs';
import { trSeries } from './lib_totalreturn.mjs';

export const HOLDS = [10, 20], HI = 0, DEDUP = 10, LB = 20, MIN_ROWS = 260;
export const MAIN = { k: 1.0, m: 1.5, W: 3 };
export const KS = [0.8, 0.9, 1.0, 1.1, 1.2], MS = [1.3, 1.5, 2.0], WS = [2, 3, 5];
export const CELLS = KS.flatMap(k => MS.flatMap(m => WS.map(W => ({ k, m, W }))));
export const FROM = '2011-01-03', SEAL_LAST = '2026-11-06', OOS_FROM = '2026-11-07';
export const PLC = { lo: 40, hi: 120, gap: 10, reps: 200, tries: 50 };
const isMainCell = x => x.k === MAIN.k && x.m === MAIN.m && x.W === MAIN.W;
const D = s => String(s || '').slice(0, 10).replace(/\//g, '-');
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
const varS = a => { if (a.length < 2) return NaN; const m = mean(a); return a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1); };
const median = a => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

/** rows(+ 這一檔的股利紀錄)→ 陣列;收盤 ≤ 0 的列丟掉(停牌佔位)。前 20 根(⛔ 含今天)的平均量 / 最高收盤 / 量 = 0 的根數先算好 */
export function prep(rows, divs) {
    const R = rows.filter(r => +r.close > 0);
    const n = R.length, o = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n), dt = new Array(n);
    for (let i = 0; i < n; i++) { const r = R[i]; o[i] = +r.open || 0; c[i] = +r.close; v[i] = Math.max(0, +r.volume || 0); dt[i] = D(r.date); }
    const tr = Float64Array.from(trSeries(Array.from(dt, (d, i) => ({ d, c: c[i] })), divs || []).v);
    const pre = cliffPrefix(c, o);
    const avgV = new Float64Array(n), hi20 = new Float64Array(n), z20 = new Int32Array(n);
    let sV = 0, sZ = 0;
    for (let i = 0; i < n; i++) {
        if (i >= LB) {                                   // 這時 sV / sZ = 第 i−20 ~ i−1 根(⛔ 含第 i 根)
            avgV[i] = sV / LB; z20[i] = sZ;
            let h = -Infinity; for (let q = i - LB; q < i; q++) if (c[q] > h) h = c[q];
            hi20[i] = h;
        }
        sV += v[i]; sZ += v[i] > 0 ? 0 : 1;
        if (i >= LB) { sV -= v[i - LB]; sZ -= v[i - LB] > 0 ? 0 : 1; }
    }
    return { n, o, c, v, dt, tr, pre, avgV, hi20, z20 };
}

/** 第 t 天是不是「價先」事件(格 k):收盤 ≥ 前 20 根最高收盤、量 < 前 20 根平均量 × k;前 20 根與當天都要有量。⛔ 只用 ≤ t */
export const isEvent = (S, t, k) => t >= LB && S.v[t] > 0 && S.z20[t] === 0 && S.avgV[t] > 0 && S.c[t] >= S.hi20[t] && S.v[t] < k * S.avgV[t];

/** 事件 t → {g: 'C' | 'U0' | 'U1', d: 決定那天};窗口還不完整(t + W ≥ n)回 null。⛔ 只用 ≤ 決定那天的資料 */
export function classify(S, t, m, W, n) {
    if (t + W >= n) return null;
    const base = S.avgV[t];
    let volCame = false;
    for (let j = t + 1; j <= t + W; j++) {
        if (S.v[j] >= m * base) { if (S.c[j] >= S.c[t]) return { g: 'C', d: j }; volCame = true; }
    }
    return { g: volCame ? 'U1' : 'U0', d: t + W };
}

/** 決定那天 d → 每個天期的報酬 %(第 d+1 天開盤買、第 d+H 天收盤賣、含息);a = 斷崖從第幾根之後開始查。
 *  回 {r:[…]}(null = 資料到底 / NaN = 斷崖)或 {why:'end'|'bad'|'lock'} */
export function outcome(S, d, a, n) {
    const e = d + 1;
    if (e >= n) return { why: 'end' };
    if (!(S.o[e] > 0) || !(S.c[d] > 0)) return { why: 'bad' };
    if (S.o[e] >= S.c[d] * (1 + limitOf(S.dt[e]) - 0.005)) return { why: 'lock' };
    return {
        r: HOLDS.map(H => {
            const x = d + H;
            if (x >= n) return null;
            if (cliffIn(S.pre, a, x)) return NaN;
            return ((S.tr[x] / S.tr[e]) * (S.c[e] / S.o[e]) - 1) * 100;   // 買在除息那天開盤 = 已經除息,那天的股利⛔ 算
        }),
    };
}

export function newAcc(cells) {
    const ev = () => ({ d: [], r: HOLDS.map(() => []) });
    return {
        base: HOLDS.map(() => new Map()), dPool: new Map(), dStr: [], nSym: 0,
        cells: cells.map(x => ({ ...x, ev: { C: ev(), U0: ev(), U1: ev() }, cnt: { ev: 0, C: 0, U0: 0, U1: 0 }, skip: { lock: 0, bad: 0, end: 0, cliff: 0 } })),
        plc: null,
    };
}
const dIdx = (acc, d) => { let x = acc.dPool.get(d); if (x === undefined) { x = acc.dStr.length; acc.dStr.push(d); acc.dPool.set(d, x); } return x; };

/** 一檔 → 對照與每一格的事件加進 acc;n = 只用到第 n 根之前(封存截斷);dayOK = 決定那天要不要報。
 *  回主格「算進去的事件」[{t, d, g, ok}](安慰劑要用) */
export function scanStock(S, n, acc, opt = {}) {
    const dayOK = opt.dayOK || (d => d >= FROM), cls = opt.classify || classify;
    for (let i = LB; i < n - 1; i++) {                     // ① 對照:同一天全部股票、同一個買賣點
        if (!dayOK(S.dt[i])) continue;
        const O = outcome(S, i, i, n);
        if (!O.r) continue;
        O.r.forEach((r, h) => { if (r != null && Number.isFinite(r)) baseAdd(acc.base[h], S.dt[i], r); });
    }
    let mainEv = null;
    for (const cell of acc.cells) {                         // ② 每一格的事件
        const track = isMainCell(cell) ? (mainEv = []) : null;
        let last = -1e9;
        for (let t = LB; t < n; t++) {
            if (!isEvent(S, t, cell.k) || t - last < DEDUP) continue;
            const K = cls(S, t, cell.m, cell.W, n);
            if (!K) continue;
            last = t;                                        // 去重看事件流本身(⛔ 看要不要報)
            if (!dayOK(S.dt[K.d])) { if (track) track.push({ t, d: K.d, g: K.g, ok: false }); continue; }
            cell.cnt.ev++; cell.cnt[K.g]++;
            const O = outcome(S, K.d, t - LB, n);
            if (!O.r) { cell.skip[O.why]++; if (track) track.push({ t, d: K.d, g: K.g, ok: false }); continue; }
            if (Number.isNaN(O.r[HI])) cell.skip.cliff++;
            const E = cell.ev[K.g], x = dIdx(acc, S.dt[K.d]);
            E.d.push(x); O.r.forEach((r, h) => E.r[h].push(r == null ? NaN : r));
            if (track) track.push({ t, d: K.d, g: K.g, ok: Number.isFinite(O.r[HI]), r: O.r[HI] });
        }
    }
    return mainEv || [];
}

/** 安慰劑(說法一):主格每一筆 C 換到同一檔前後 40~120 個交易日(換到的那天**之前** 10 天內自己有事件就重抽,最多 50 次)→ reps 組。
 *  🚨 登記時寫「前後 10 天」—— selftest ⑫ 抓到「之後 10 天內有事件就重抽」= 只留下之後沒再創高的日子 = 偷看結果
 *     (替身被壓到 −1.46、實際 +0.49,沒效果也會「過」)→ 跑真資料之前改成只看之前(同 block_trade_probe)。
 *  ⭐ 比較用「同一組事件」:某一組裡抽不到替身的那幾筆,實際那邊也拿掉 —— 事件很多的強勢股比較常抽不到替身,
 *     ⛔ 直接拿全部 C 跟抽得到的替身比(那會變成「強勢股 vs 弱勢股」) */
export function placeboStock(S, n, mainEv, acc, rng, opt = {}) {
    const reps = opt.reps || PLC.reps, dayOK = opt.dayOK || (d => d >= FROM), H = HOLDS[HI];
    if (!acc.plc) acc.plc = { ev: { d: [], r: [] }, rep: Array.from({ length: reps }, () => ({ id: [], d: [], r: [] })) };
    const cov = new Uint8Array(n);
    for (const e of mainEv) for (let q = Math.max(0, e.t); q <= Math.min(n - 1, e.d); q++) cov[q] = 1;
    const cp = new Int32Array(n + 1); for (let q = 0; q < n; q++) cp[q + 1] = cp[q] + cov[q];
    const covIn = (a, b) => { a = Math.max(0, a); b = Math.min(n - 1, b); return b >= a && cp[b + 1] - cp[a] > 0; };
    for (const e of mainEv) {
        if (e.g !== 'C' || !e.ok) continue;
        const id = acc.plc.ev.d.length;
        acc.plc.ev.d.push(dIdx(acc, S.dt[e.d])); acc.plc.ev.r.push(e.r);
        for (let k = 0; k < reps; k++) {
            for (let tr = 0; tr < PLC.tries; tr++) {
                const off = PLC.lo + Math.floor(rng() * (PLC.hi - PLC.lo + 1)), d2 = e.d + (rng() < 0.5 ? -off : off);
                if (d2 < LB + MAIN.W || d2 + H >= n || !dayOK(S.dt[d2]) || covIn(d2 - PLC.gap, d2)) continue;   // ⛔ 看 d2 之後(會偷看結果)
                const O = outcome(S, d2, d2 - LB - MAIN.W, n);
                if (!O.r || !Number.isFinite(O.r[HI])) continue;
                const P = acc.plc.rep[k]; P.id.push(id); P.d.push(dIdx(acc, S.dt[d2])); P.r.push(O.r[HI]);
                break;
            }
        }
    }
}

export const rngFor = seed => { let a = (seed >>> 0) || 1; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

/** 一份股票清單(可以是 generator,一檔一檔讀 → ⛔ 整包載入記憶體)→ 樣本內 acc + 封存後 acc */
export function runAll(items, opt = {}) {
    const accIn = newAcc(opt.cells || CELLS), accOos = newAcc([MAIN]);
    for (const it of items) {
        if (!it || !Array.isArray(it.rows) || it.rows.length < MIN_ROWS) continue;
        const S = prep(it.rows, it.divs);
        let nIn = 0; while (nIn < S.n && S.dt[nIn] <= SEAL_LAST) nIn++;   // 🔒 樣本內只看到封存日
        const ev = scanStock(S, nIn, accIn, { dayOK: d => d >= FROM, classify: opt.classify });
        if (opt.placebo) placeboStock(S, nIn, ev, accIn, rngFor(+String(it.sym).replace(/\D/g, '') || 7), { reps: opt.reps });
        scanStock(S, S.n, accOos, { dayOK: d => d >= OOS_FROM, classify: opt.classify });
        accIn.nSym++; accOos.nSym++;
    }
    return { accIn, accOos };
}

/** 一格的某幾組 → [{d, r}](給 lib_evgate.increments) */
export function evList(acc, cell, groups, h) {
    const out = [];
    for (const g of groups) { const E = cell.ev[g]; for (let j = 0; j < E.d.length; j++) { const r = E.r[h][j]; if (Number.isFinite(r)) out.push({ d: acc.dStr[E.d[j]], r }); } }
    return out;
}

/** 兩組各自「每天平均」的序列 → 平均相減 + Welch(常態近似) */
export function diffTest(a, b) {
    const ma = mean(a.dm), mb = mean(b.dm), se = Math.sqrt(varS(a.dm) / a.dm.length + varS(b.dm) / b.dm.length);
    const diff = ma - mb, z = se > 0 ? diff / se : 0;
    return { diff, z, p: Number.isFinite(z) ? pTwo(z) : 1 };
}
function splitDiff(a, b, keyOf) {
    const m = new Map();
    const add = (inc, s) => inc.days.forEach((d, i) => { const k = keyOf(d); const o = m.get(k) || { a: [], b: [] }; o[s].push(inc.dm[i]); m.set(k, o); });
    add(a, 'a'); add(b, 'b');
    return [...m.entries()].sort().map(([k, o]) => ({ k, nA: o.a.length, nB: o.b.length, diff: mean(o.a) - mean(o.b) }));
}

/** acc → 每一格的數字 + 主格細節 + 三個說法的判定(條件照實驗登錄) */
export function evaluate(acc) {
    const B = acc.base;
    const cells = acc.cells.map(cell => {
        const incC = increments(evList(acc, cell, ['C'], HI), B[HI]), incU = increments(evList(acc, cell, ['U0', 'U1'], HI), B[HI]);
        const gC = gates(incC), gU = gates(incU), t = diffTest(incC, incU);
        return { cell, incC, incU, gC, gU, gUa: gates(negate(incU)), diff: t.diff, p: t.p };
    });
    const M = cells.find(x => isMainCell(x.cell)) || cells[0];
    const plateau = {
        n: cells.length, cPos: cells.filter(x => x.gC.d > 0).length, diffPos: cells.filter(x => x.diff > 0).length, uNeg: cells.filter(x => x.gU.d < 0).length,
        cMin: Math.min(...cells.map(x => x.gC.d)), cMax: Math.max(...cells.map(x => x.gC.d)),
        diffMin: Math.min(...cells.map(x => x.diff)), diffMax: Math.max(...cells.map(x => x.diff)),
        uMin: Math.min(...cells.map(x => x.gU.d)), uMax: Math.max(...cells.map(x => x.gU.d)),
    };
    const all = cells.length;
    const claim1Pre = M.gC.nPass === 6 && plateau.cPos === all;
    const claim2 = M.diff > 0 && M.p <= 0.05 && plateau.diffPos === all;
    const claim3 = M.gUa.nPass === 6 && plateau.uNeg === all;
    let plc = null;
    if (acc.plc) {                                          // 每一組:替身 vs 同一批實際事件(抽不到替身的那幾筆兩邊都不算)
        const E = acc.plc.ev, nEv = E.d.length, per = [];
        for (const P of acc.plc.rep) {
            if (!P.id.length) continue;
            const a = mean(increments(P.id.map(id => ({ d: acc.dStr[E.d[id]], r: E.r[id] })), B[HI]).dm);
            const b = mean(increments(Array.from(P.r, (r, j) => ({ d: acc.dStr[P.d[j]], r })), B[HI]).dm);
            if (Number.isFinite(a) && Number.isFinite(b)) per.push({ a, b, cov: P.id.length / nEv });
        }
        plc = { reps: per.length, actual: mean(per.map(x => x.a)), placebo: mean(per.map(x => x.b)), cover: mean(per.map(x => x.cov)),
                p: (1 + per.filter(x => x.b >= x.a).length) / (per.length + 1) };
    }
    const claim1 = claim1Pre && !!plc && plc.p <= 0.05;
    // 只描述:U0 / U1、20 天、每筆中位數、拿掉最好 1%
    const cell = M.cell;
    const g = (groups, h) => gates(increments(evList(acc, cell, groups, h), B[h]));
    const per = (inc) => { const s = Float64Array.from(inc.all).sort(); const cut = s.slice(0, Math.max(0, s.length - Math.ceil(s.length * 0.01))); return { mean: mean(inc.all), median: median(inc.all), drop1: mean(Array.from(cut)) }; };
    const desc = {
        U0: g(['U0'], HI), U1: g(['U1'], HI), C20: g(['C'], 1), U20: g(['U0', 'U1'], 1),
        perC: per(M.incC), perU: per(M.incU),
        halves: splitDiff(M.incC, M.incU, d => d < (([...M.incC.days, ...M.incU.days].sort())[Math.floor((M.incC.days.length + M.incU.days.length) / 2)] || '') ? '前半' : '後半'),
        years: splitDiff(M.incC, M.incU, d => d.slice(0, 4)),
    };
    return { cells, M, plateau, claims: { claim1Pre, claim1, claim2, claim3 }, plc, desc };
}

function* readDir(dir, divs) {
    const files = fs.readdirSync(dir).filter(f => /^[1-9]\d{3}\.json$/.test(f)).sort();
    for (const f of files) {
        let rows; try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); rows = Array.isArray(j) ? j : (j.data || []); } catch { continue; }
        const sym = f.slice(0, 4);
        yield { sym, rows, divs: ((divs.d || divs)[sym] || {}).h || [] };
    }
}

const s2 = x => (Number.isFinite(x) ? (x >= 0 ? '+' : '') + x.toFixed(2) : '—');

/** 結果檔:只寫摘要數字。⛔ 每一格的逐筆事件 —— 第一版高原那段用 `...x.cell` 展開,把每格的 ev 陣列全寫進去(16 年 272 MB;selftest ⑭) */
const slimG = g => ({ d: g.d, n: g.n, nDays: g.nDays, p: g.p, H: g.H, YR: g.YR, dropBest: g.dropBest, nPass: g.nPass, pass: g.pass });
export function outJson(R, O, accIn, accOos, meta = {}) {
    const M = R.M, c = M.cell, D = R.desc;
    return {
        meta: { exp: 'EXP-20261219-01', dir: meta.dir, syms: accIn.nSym, from: meta.from, to: meta.to, seal: SEAL_LAST, main: MAIN, holds: HOLDS, dedup: DEDUP, cost: COST, secs: meta.secs },
        main: { cnt: c.cnt, skip: c.skip, C: slimG(M.gC), U: slimG(M.gU), Uavoid: slimG(M.gUa), U0: slimG(D.U0), U1: slimG(D.U1), diff: M.diff, p: M.p, halves: D.halves, years: D.years, perC: D.perC, perU: D.perU, C20: slimG(D.C20), U20: slimG(D.U20) },
        plateau: { ...R.plateau, cells: R.cells.map(x => ({ k: x.cell.k, m: x.cell.m, W: x.cell.W, nC: x.incC.n, nU: x.incU.n, dC: x.gC.d, passC: x.gC.nPass, dU: x.gU.d, diff: x.diff, p: x.p })) },
        oos: { from: OOS_FROM, ev: accOos.cells[0].cnt.ev, C: slimG(O.gC), U: slimG(O.gU) },
        placebo: R.plc, claims: R.claims,
    };
}

function main() {
    const DIR = process.env.DATA_DIR || 'data', DIVF = process.env.DIV || path.join(DIR, '_div16.json');
    const divs = fs.existsSync(DIVF) ? JSON.parse(fs.readFileSync(DIVF, 'utf8')) : {};
    const t0 = Date.now(), placebo = process.env.PLACEBO === '1';
    const { accIn, accOos } = runAll(readDir(DIR, divs), { placebo });
    if (accIn.nSym < 300) { console.log(`❌ ${DIR} 只有 ${accIn.nSym} 檔(<300)→ 母體不夠,停`); process.exit(1); }
    const R = evaluate(accIn), M = R.M, c = M.cell;
    const days = [...accIn.base[HI].keys()].sort();
    console.log(`📦 ${accIn.nSym} 檔 ・決定日 ${days[0]} ~ ${days.at(-1)}(🔒 事件日與出場日都 ≤ ${SEAL_LAST})・隔天開盤買・含息・對照 = 同一天全部股票`);
    console.log(`\n🧭 主格 k=${c.k} m=${c.m} W=${c.W}:事件 ${c.cnt.ev.toLocaleString()} 次 → C 量後行 ${c.cnt.C.toLocaleString()}(${(c.cnt.C / c.cnt.ev * 100).toFixed(1)}%)・U0 量都沒來 ${c.cnt.U0.toLocaleString()}・U1 量來了但跌回 ${c.cnt.U1.toLocaleString()}`);
    console.log(`   不算:買不到(開在漲停)${c.skip.lock}・資料到底 ${c.skip.end}・開盤缺值 ${c.skip.bad}・窗口有斷崖 ${c.skip.cliff}`);
    console.log(`\n📈 抱 ${HOLDS[HI]} 天(增量 = 比同一天全部股票多賺幾 %)`);
    console.log('  ' + fmtG('C 量後行(說法一)', M.gC));
    console.log('  ' + fmtG('U 沒補量', M.gU) + `  → 當避雷(說法三)${M.gUa.nPass}/6`);
    console.log('  ' + fmtG('  U0 量都沒來', R.desc.U0));
    console.log('  ' + fmtG('  U1 量來了但跌回', R.desc.U1));
    console.log(`  C − U(說法二)= ${s2(M.diff)}pp ・p=${M.p.toFixed(3)} ・前後半 ${R.desc.halves.map(x => x.k + ' ' + s2(x.diff)).join(' / ')}`);
    console.log(`     逐年 C − U:${R.desc.years.map(x => x.k.slice(2) + ':' + s2(x.diff)).join(' ')}`);
    console.log(`  每筆:C 平均 ${s2(R.desc.perC.mean)} / 中位數 ${s2(R.desc.perC.median)} / 拿掉最好 1% ${s2(R.desc.perC.drop1)};U 平均 ${s2(R.desc.perU.mean)} / 中位數 ${s2(R.desc.perU.median)} / 拿掉最好 1% ${s2(R.desc.perU.drop1)}`);
    console.log(`  抱 20 天(只描述):C ${s2(R.desc.C20.d)}pp(n=${R.desc.C20.n})・U ${s2(R.desc.U20.d)}pp(n=${R.desc.U20.n})`);
    const P = R.plateau;
    console.log(`\n⛰️ 高原 ${P.n} 格(k ${KS.join('/')} × m ${MS.join('/')} × W ${WS.join('/')}):C > 0 有 ${P.cPos} 格(${s2(P.cMin)} ~ ${s2(P.cMax)})・C − U > 0 有 ${P.diffPos} 格(${s2(P.diffMin)} ~ ${s2(P.diffMax)})・U < 0 有 ${P.uNeg} 格(${s2(P.uMin)} ~ ${s2(P.uMax)})`);
    for (const x of R.cells) console.log(`   k${x.cell.k} m${x.cell.m} W${x.cell.W}`.padEnd(18) + `C ${s2(x.gC.d).padStart(6)}(n=${x.incC.n}, ${x.gC.nPass}/6)  U ${s2(x.gU.d).padStart(6)}(n=${x.incU.n})  C−U ${s2(x.diff).padStart(6)} p=${x.p.toFixed(3)}`);
    // 封存後(只描述)
    const O = evaluate(accOos).M;
    console.log(`\n🔒 ${OOS_FROM} 之後(只描述,${accOos.cells[0].cnt.ev} 次事件):C ${s2(O.gC.d)}pp(n=${O.incC.n})・U ${s2(O.gU.d)}pp(n=${O.incU.n})`);
    const C1 = R.claims;
    console.log('\n' + '═'.repeat(90));
    console.log(`說法一「量後行 = 可以買」:六關 ${M.gC.nPass}/6・高原 ${P.cPos}/${P.n} → ${C1.claim1Pre ? (R.plc ? `安慰劑 ${R.plc.reps} 組:實際 ${s2(R.plc.actual)} vs 替身 ${s2(R.plc.placebo)}(抽得到替身 ${(R.plc.cover * 100).toFixed(0)}%)p=${R.plc.p.toFixed(3)} → ${C1.claim1 ? '✅' : '⛔'}` : '⏳ 要跑安慰劑(PLACEBO=1)') : '⛔ 沒過(依登記不跑安慰劑)'}`);
    console.log(`說法二「有補量比沒補量好」:C − U ${s2(M.diff)}pp・p=${M.p.toFixed(3)}・高原 ${P.diffPos}/${P.n} → ${C1.claim2 ? '✅' : '⛔'}`);
    console.log(`說法三「沒補量 = 假突破」:取負號六關 ${M.gUa.nPass}/6・高原 U<0 ${P.uNeg}/${P.n} → ${C1.claim3 ? '✅' : '⛔'}`);
    console.log(`成本 ${COST}% ・${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
    const f = process.argv.slice(2).find(a => a.endsWith('.json'));
    if (f) {
        fs.writeFileSync(f, JSON.stringify(outJson(R, O, accIn, accOos, { dir: DIR, from: days[0], to: days.at(-1), secs: Math.round((Date.now() - t0) / 1000) }), null, 1));
        console.log(`💾 ${f}`);
    }
}

// ═══════════ 自我測試 ═══════════
function selftest() {
    let bad = 0;
    const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + e}`); if (!c) bad++; };
    const days = (from, N) => { const a = [], d = new Date(from + 'T00:00:00Z'); while (a.length < N) { if (d.getUTCDay() % 6) a.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); } return a; };
    const DAYS = days('2012-01-02', 900);
    const row = (date, o, c, v) => ({ date, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: v });
    // 合成母體:隨機漫步 + 偶爾爆量;inject = C 決定那天之後 10 根每根多漲多少;drift = 這一檔每天固定多漲(安慰劑用:「這檔本來就強」)
    const mkU = (nSym, seed, inject = 0, driftOf = () => 0, D0 = DAYS) => {
        const rnd = rngFor(seed);
        return Array.from({ length: nSym }, (_, s) => {
            const rows = [], c = [], v = [], extra = new Float64Array(D0.length + 20), drift = driftOf(s);
            let p = 50;
            for (let i = 0; i < D0.length; i++) {
                const op = p * (1 + (rnd() - 0.5) * 0.01);
                p = op * (1 + (rnd() - 0.5) * 0.04 + drift + extra[i]);
                const vol = Math.round((1000 + rnd() * 1000) * (rnd() < 0.12 ? 2.5 : 1));
                rows.push(row(D0[i], op, p, vol)); c.push(p); v.push(vol);
                if (inject && i > LB + 1) {                     // 今天 i 是不是某個事件 t 的「第一個補量且守住」那天(⛔ 用到明天)
                    for (let t = Math.max(LB, i - MAIN.W); t < i; t++) {
                        let s = 0, h = -Infinity, z = 0; for (let q = t - LB; q < t; q++) { s += v[q]; if (c[q] > h) h = c[q]; if (!(v[q] > 0)) z++; }
                        const avg = s / LB;
                        if (!(z === 0 && v[t] > 0 && c[t] >= h && v[t] < MAIN.k * avg)) continue;
                        let first = -1; for (let j = t + 1; j <= i; j++) if (v[j] >= MAIN.m * avg && c[j] >= c[t]) { first = j; break; }
                        if (first === i) { for (let q = i + 1; q <= i + 10; q++) extra[q] = Math.max(extra[q], inject); break; }
                    }
                }
            }
            return { sym: String(1000 + s), rows, divs: [] };
        });
    };
    const one = cells => ({ cells });
    // ① 純隨機 → C 增量接近 0、⛔ 六關全過;C − U 接近 0
    const R0 = evaluate(runAll(mkU(150, 11), one([MAIN])).accIn);
    ok('① 純隨機 → C 增量接近 0、⛔ 六關全過', Math.abs(R0.M.gC.d) < 0.6 && R0.M.gC.nPass < 6, `${R0.M.gC.d.toFixed(2)} ${R0.M.gC.nPass}/6 n=${R0.M.incC.n}`);
    ok('① 純隨機 → C − U 接近 0', Math.abs(R0.M.diff) < 0.8, `${R0.M.diff.toFixed(2)} p=${R0.M.p.toFixed(3)}`);
    ok('① 事件夠多(⛔ 空過)', R0.M.incC.n > 300 && R0.M.incU.n > 300, `C ${R0.M.incC.n} U ${R0.M.incU.n}`);
    // ② 注入:C 決定那天之後 10 根每根多漲 0.4% → 量得到,而且 C − U 也量得到
    const R1 = evaluate(runAll(mkU(150, 11, 0.004), one([MAIN])).accIn);
    ok('② 注入「量後行之後多漲」→ C 增量明顯 > 0、p < 0.01', R1.M.gC.d > 1.5 && R1.M.gC.p < 0.01, `${R1.M.gC.d.toFixed(2)} p=${R1.M.gC.p}`);
    ok('② 注入 → C − U 明顯 > 0、p < 0.01', R1.M.diff > 1.5 && R1.M.p < 0.01, `${R1.M.diff.toFixed(2)} p=${R1.M.p}`);
    // ③ 前視注入:分組偷看「決定那天之後」的收盤 → 一定量到大正數(證明報酬窗口真的在決定那天之後;分組若前視就會紅)
    const peek = (S, t, m, W, n) => (t + W + 3 >= n ? null : { g: S.c[t + W + 3] > S.c[t + W + 1] * 1.02 ? 'C' : 'U0', d: t + W });
    const R3 = evaluate(runAll(mkU(150, 11), { cells: [MAIN], classify: peek }).accIn);
    ok('③ 偷看決定那天之後收盤的分組 → 量到大正數(前視一定會被看見)', R3.M.gC.d > 1.0 && R3.M.diff > 1.5, `${R3.M.gC.d.toFixed(2)} ${R3.M.diff.toFixed(2)}`);
    // ④ 正式的分組 ⛔ 前視:窗口(W=3)之後才來的補量不算;第一個補量日就決定(⛔ 等更好的)
    const flat = (n, c = 10, v = 1000) => Array.from({ length: n }, () => [c, c, v]);
    const mkS = spec => prep(spec.map(([o, c, v], i) => row(DAYS[i], o, c, v)), []);
    const sp = flat(40); sp[25] = [10, 10.5, 900];                  // t=25:創高、量 900 < 1000
    const sA = sp.map(x => [...x]); sA[29] = [10.5, 10.6, 3000];    // 補量在 t+4 → W=3 看不到
    const SA = mkS(sA), KA = classify(SA, 25, 1.5, 3, SA.n);
    ok('④ 補量在第 t+4 天(W=3 之外)→ U0、決定那天 = t+3', isEvent(SA, 25, 1.0) && KA.g === 'U0' && KA.d === 28, JSON.stringify(KA));
    const sB = sp.map(x => [...x]); sB[27] = [10.5, 10.5, 1600]; sB[28] = [10.5, 11, 5000];
    const KB = classify(mkS(sB), 25, 1.5, 3, 40);
    ok('④ 第 t+2 天就補量且守住 → C、決定那天 = t+2(⛔ 等 t+3 更大的量)', KB.g === 'C' && KB.d === 27, JSON.stringify(KB));
    const sC = sp.map(x => [...x]); sC[26] = [10.5, 10.2, 5000];
    const KC = classify(mkS(sC), 25, 1.5, 3, 40);
    ok('④ 量來了但收盤跌回事件價以下 → U1', KC.g === 'U1' && KC.d === 28, JSON.stringify(KC));
    // ⑤ 前 20 根 ⛔ 含今天:平均量與最高收盤都只看第 t−20 ~ t−1
    const s5 = flat(30); s5[25] = [10, 10.5, 79.5 * 12.5];          // 前 20 根量 1000 → 0.8 × 1000 = 800;今天 993.75 不到 → 用 k=0.8 判
    const S5 = mkS(s5.map((x, i) => i === 25 ? [10, 10.5, 799] : x));
    ok('⑤ 今天量 799 < 前 20 根平均 1000 × 0.8 → 事件(含今天的平均是 989 × 0.8 = 791 → 不會亮)', isEvent(S5, 25, 0.8));
    const s5b = flat(30); s5b[5] = [10, 10.6, 1000]; s5b[25] = [10, 10.5, 900];   // 第 t−20 根收 10.6 > 今天 10.5
    ok('⑤ 第 t−20 根收盤比今天高 → ⛔ 創 20 日新高(窗口剛好 20 根)', !isEvent(mkS(s5b), 25, 1.0));
    const s5c = flat(30); s5c[4] = [10, 10.6, 1000]; s5c[25] = [10, 10.5, 900];   // 第 t−21 根 → 窗口外
    ok('⑤ 第 t−21 根比較高(窗口外)→ 算創新高', isEvent(mkS(s5c), 25, 1.0));
    const s5d = flat(30); s5d[10] = [10, 10, 0]; s5d[25] = [10, 10.5, 900];
    ok('⑤ 前 20 根有一根量 = 0(停牌佔位)→ ⛔ 算事件', !isEvent(mkS(s5d), 25, 1.0));
    // ⑥ 去重:每天都是事件(價一路創高、量一路縮)→ 10 天一筆
    const up = Array.from({ length: 300 }, (_, i) => [10 + i * 0.01, 10 + i * 0.01 + 0.005, Math.round(100000 * Math.pow(0.995, i))]);
    const A6 = runAll([{ sym: '9001', rows: up.map(([o, c, v], i) => row(DAYS[i], o, c, v)), divs: [] }], one([MAIN])).accIn;
    const n6 = A6.cells[0].cnt.ev, ex6 = Math.ceil((300 - LB - MAIN.W) / DEDUP);
    ok('⑥ 每天都是事件 → 同一檔 10 天只算一次(≈ n/10)', Math.abs(n6 - ex6) <= 2, `${n6} vs ${ex6}`);
    // ⑦ 買不到:決定那天隔天開在漲停 → 不算、記在買不到
    const s7 = sB.map(x => [...x]); s7[28] = [11.6, 11.6, 5000];      // C 決定 = 27(收 10.5)→ 28 開 11.6 ≥ 10.5 × 1.095
    const A7 = runAll([{ sym: '9002', rows: s7.concat(flat(260)).map(([o, c, v], i) => row(DAYS[i], o, c, v)), divs: [] }], one([MAIN])).accIn;
    ok('⑦ 隔天開在漲停附近 → 算「買不到」、⛔ 進 C', A7.cells[0].skip.lock === 1 && A7.cells[0].ev.C.d.length === 0, JSON.stringify(A7.cells[0].skip));
    // ⑧ 含息:買進之後除息 → 報酬含股利(≈ 0,不是 −5%);買進那天之前除息 → ⛔ 算
    const s8 = flat(60, 100); for (let i = 33; i < 60; i++) s8[i] = [95, 95, 1000];
    const S8 = prep(s8.map(([o, c, v], i) => row(DAYS[i], o, c, v)), [[DAYS[33], 5, '息', 100, 95]]);
    const r8a = outcome(S8, 30, 30, S8.n).r[HI], r8b = outcome(S8, 33, 33, S8.n).r[HI];
    ok('⑧ 第 31 天買、第 33 天除息 5 元 → 含息報酬 ≈ 0(⛔ −5%)', Math.abs(r8a) < 0.01, r8a);
    ok('⑧ 除息之後才買 → 報酬 0(⛔ 把那次股利算進來)', Math.abs(r8b) < 0.01, r8b);
    // ⑨ 封存:2026-11-06 之後的資料 ⛔ 影響樣本內
    const DZ = days('2025-06-02', 400);
    const U9a = mkU(60, 23, 0, () => 0, DZ), U9b = mkU(60, 23, 0, () => 0, DZ).map(u => ({ ...u, rows: u.rows.map(r => (r.date > SEAL_LAST ? { ...r, open: r.open * 1.5, close: r.close * 1.5, high: r.high * 1.5, low: r.low * 1.5, volume: r.volume * 3 } : r)) }));
    const E9a = evaluate(runAll(U9a, one([MAIN])).accIn), E9b = evaluate(runAll(U9b, one([MAIN])).accIn);
    ok('⑨ 封存日之後的價格整段改掉 → 樣本內 C / U 一個位元都不變', E9a.M.gC.d === E9b.M.gC.d && E9a.M.gU.d === E9b.M.gU.d && E9a.M.incC.n > 0, `${E9a.M.gC.d} vs ${E9b.M.gC.d}`);
    const O9 = runAll(U9a, one([MAIN])).accOos;
    ok('⑨ 封存日之後另外記(只描述)', O9.cells[0].cnt.ev > 0 && [...O9.base[HI].keys()].every(d => d >= OOS_FROM), O9.cells[0].cnt.ev);
    // ⑩ 斷崖:出場前有一根 ×2 → 那一筆不算
    const s10 = sB.map(x => [...x]).concat(flat(260)); for (let i = 31; i < s10.length; i++) s10[i] = [s10[i][0] * 2, s10[i][1] * 2, 6000];   // 跳完量放大到 6000 → 後面不會再有事件(只留 t=25 那一筆)
    const A10 = runAll([{ sym: '9003', rows: s10.map(([o, c, v], i) => row(DAYS[i], o, c, v)), divs: [] }], one([MAIN])).accIn;
    ok('⑩ 窗口裡有價格斷崖 → 那一筆不算(記在斷崖)', A10.cells[0].cnt.C === 1 && A10.cells[0].skip.cliff === 1 && evList(A10, A10.cells[0], ['C'], HI).length === 0, JSON.stringify(A10.cells[0].cnt) + JSON.stringify(A10.cells[0].skip));
    // ⑪ prep 的滑動平均 = 逐根重算
    const S11 = prep(mkU(1, 5)[0].rows, []);
    let worst = 0; for (let t = LB; t < S11.n; t++) { let s = 0; for (let q = t - LB; q < t; q++) s += S11.v[q]; worst = Math.max(worst, Math.abs(s / LB - S11.avgV[t])); }
    ok('⑪ 前 20 根平均量(滑動)跟逐根重算一樣', worst < 1e-6, worst);
    // ⑫ 安慰劑分得出「這檔本來就強」跟「量後行之後才強」
    const strong = s => (s % 2 ? 0.003 : 0);
    const P0 = evaluate(runAll(mkU(120, 31, 0, strong), { cells: [MAIN], placebo: true, reps: 60 }).accIn);
    ok('⑫ 一半股票本來就強(每天 +0.3%)→ C 看起來 > 0,但安慰劑 p > 0.05', P0.M.gC.d > 0.3 && P0.plc && P0.plc.p > 0.05, `${P0.M.gC.d.toFixed(2)} ${JSON.stringify(P0.plc)}`);
    const P1 = evaluate(runAll(mkU(120, 31, 0.004, strong), { cells: [MAIN], placebo: true, reps: 60 }).accIn);
    ok('⑫ 再注入「量後行之後多漲」→ 安慰劑 p ≤ 0.05', P1.plc && P1.plc.p <= 0.05, `${P1.M.gC.d.toFixed(2)} ${JSON.stringify(P1.plc)}`);
    // ⑫b 決定性:替身那天「之後」10 天內有事件 → 照樣可以抽;「之前」10 天內有事件 → 重抽
    const S12 = prep(flat(400).map(([o, c, v], i) => row(DAYS[i], o, c, v)), []);
    const acc12 = newAcc([MAIN]), ev12 = [{ t: 100, d: 102, g: 'C', ok: true, r: 1 }, { t: 200, d: 202, g: 'U0', ok: true, r: 0 }];
    placeboStock(S12, S12.n, ev12, acc12, rngFor(3), { reps: 400 });
    const got = acc12.plc.rep.flatMap(P => P.d.map(x => DAYS.indexOf(acc12.dStr[x])));
    ok('⑫b 替身只避開「之前」10 天內有事件的日子(之後有事件照樣可以抽 → ⛔ 偷看結果)', got.some(x => x >= 190 && x < 200) && !got.some(x => x > 202 && x <= 212) && !got.some(x => x >= 100 && x <= 112), `之後有事件 ${got.filter(x => x >= 190 && x < 200).length} 次・之前有事件 ${got.filter(x => (x > 202 && x <= 212) || (x >= 100 && x <= 112)).length} 次`);
    // ⑭ 結果檔只寫摘要(⛔ 每一格的逐筆事件;第一版 16 年寫出 272 MB)
    const A14 = runAll(mkU(150, 11), one(CELLS.slice(0, 3)));
    const J14 = outJson(evaluate(A14.accIn), evaluate(A14.accOos).M, A14.accIn, A14.accOos);
    const s14 = JSON.stringify(J14);
    ok('⑭ 結果檔每一格只有 10 個數字欄(⛔ 逐筆事件)、整份 < 50 KB', J14.plateau.cells.length === 3 && J14.plateau.cells.every(x => !('ev' in x) && Object.keys(x).length === 10) && s14.length < 50000, `${s14.length} bytes`);
    // ⑬ 高原 45 格、主格寫死
    ok('⑬ 高原 45 格、主格 k1.0 m1.5 W3 在裡面', CELLS.length === 45 && CELLS.filter(isMainCell).length === 1);
    console.log(bad ? `\n❌ ${bad} 條失敗` : '\n✅ SELFTEST_PASS');
    process.exit(bad ? 1 : 0);
}

// ⛔ 被 import 的時候不跑
const IS_MAIN = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN && process.argv.includes('--selftest')) selftest(); else if (IS_MAIN) main();

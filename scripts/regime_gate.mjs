#!/usr/bin/env node
/**
 * 🧭 V82.8.2 「照情境自動切換」三題的過關判定(EXP-20261206-01 題 A / -02 題 B / -03 題 C)
 *
 * 📌 條件在跑之前寫死(research/experiments.ndjson 那三筆的 crit;⛔ 跑完之後不改):
 *   尺:B0(現行 🅿️)兩段 100 萬變多少的中位要在看板 ±5% 內,對不上 → 全部不判
 *   G1 兩段 中途最多賠:17 條中位 ≤ 25%、最差一條 ≤ 30%
 *   G2 兩段 獲利中位 ≥ B0 的 7 成
 *   G3 2004~2010:100 萬變多少的中位 ≥ B0 同段的 7 成,而且中途最多賠的中位不比 B0 深
 *   A2 另加 G4:三段 100 萬變多少的中位都 ≥ A1
 *   題 B:W1 兩段單筆勝率中位 ≥ 60% ・W2 疊上空頭換現金過 G1 G2 ・W3(W1 W2 過才跑)G3 ・W4 相鄰那一種兩段勝率也 ≥ 55%
 *   題 C:C1 疊在 A1 上過 G1 G2 ・C2 比 A1 回跌淺 ≥ 3 個百分點(兩段)或賺更多(兩段)・C3 贏安慰劑 ・C4 2004~2010 同向 ・C5 16 年獨立段數 ≥ 5
 *
 * 用法:
 *   node scripts/regime_gate.mjs stats <eq 資料夾> <DATA_DIR> <out.json> --win long|ai|d04 [--to YYYY-MM-DD] [--pool]
 *       eq 資料夾 = portfolio_backtest 的 EQUITY_OUT eq_{W}.json + SUMMARY_OUT sum_{W}.json(17 條);--pool = 安慰劑(幾種平移混在一起,不檢查條數)
 *   node scripts/regime_gate.mjs judge <stats 資料夾> <out.json>     檔名 <組>__<段>.json(組:B0 A1 A2 H5 H5_A1 … HOTa HOTa_plc …;段:long ai d04)
 *   node scripts/regime_gate.mjs pool <out.json> <part.json …>       安慰劑每種平移各一個 job 跑(一個 job 跑 6 種 ≈ 6 小時 > job 上限 355 分)→ 把每份的 17 條接起來重算
 *   node scripts/regime_gate.mjs --selftest
 */
import fs from 'fs';
import path from 'path';
import { pathStats, bench0050 } from './gene_board.mjs';
import { loadPx } from './lib_totalreturn.mjs';

export const GATE = Object.freeze({ baseTol: 0.05, mddMed: 25, mddWorst: 30, profit: 0.70, d04Fin: 0.70, win: 60, winNb: 55, cPP: 3, cEp: 5, paths: 17, step: 3 });
export const BOARD = Object.freeze({ long: 15030717, ai: 6383657 });
export const WIN = Object.freeze({ long: { from: '2011-01-03', to: '2026-09-24' }, ai: { from: '2022-09-16', to: '2026-09-24' }, d04: { idx0: 240, to: '2010-12-31' } });
export const B_SETS = ['H5', 'H8', 'H10', 'T8', 'T12'], B_NB = { H5: ['H8'], H8: ['H5', 'H10'], H10: ['H8'], T8: ['T12'], T12: ['T8'] };
export const C_SETS = ['HOTa', 'HOTb', 'HOTc', 'RNGa', 'RNGb', 'RNGc'];
const median = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const r2 = v => Math.round(v * 100) / 100, wan = v => (v / 1e4).toFixed(0);

/** 一組 17 條 → 摘要(fin 中位 / 最差、mdd 中位 / 最差一條、勝率中位、贏 0050 幾條) */
export function summ(paths) {
    return { n: paths.length, fin: Math.round(median(paths.map(p => p.fin))), finW: Math.round(Math.min(...paths.map(p => p.fin))),
        mdd: r2(median(paths.map(p => p.mdd))), mddW: r2(Math.min(...paths.map(p => p.mdd))),
        win: paths.some(p => p.win != null) ? r2(median(paths.map(p => p.win).filter(x => x != null))) : null,
        per: paths.some(p => p.per != null) ? r2(median(paths.map(p => p.per).filter(x => x != null))) : null,
        trades: paths.some(p => p.tn != null) ? Math.round(median(paths.map(p => p.tn).filter(x => x != null))) : null,
        beat: paths.filter(p => p.fin > p.b50fin).length, b50: Math.round(median(paths.map(p => p.b50fin))) };
}
/** 安慰劑分開跑的那幾份(每份 = 一種平移的 17 條)→ 接起來重算一次摘要(= 同一個資料夾 stats --pool 的結果)
 *  ⛔ 不同段 / 不同起點 / 不同截止日混在一起;⛔ 條數不是 17 的倍數 */
export function poolStats(parts) {
    if (!parts || !parts.length) throw new Error('沒有東西可以合');
    const p0 = parts[0];
    for (const p of parts) if (p.win !== p0.win || p.from !== p0.from || p.to !== p0.to) throw new Error(`段不一樣:${p.win} ${p.from}~${p.to} vs ${p0.win} ${p0.from}~${p0.to}`);
    const paths = parts.flatMap(p => p.paths || []);
    if (!paths.length || paths.length % GATE.paths) throw new Error(`安慰劑條數 ${paths.length} 不是 ${GATE.paths} 的倍數`);
    return { win: p0.win, to: p0.to, from: p0.from, sum: summ(paths), paths };
}
const statLine = (win, name, S) => `[${win}] ${name}:100 萬 → ${wan(S.fin)} 萬(最差 ${wan(S.finW)})・中途最多賠 ${S.mdd}%(最差一條 ${S.mddW}%)${S.win != null ? `・單筆勝率 ${S.win}%・每筆 ${S.per}%・${S.trades} 筆` : ''}・贏 0050 ${S.beat}/${S.n}・0050 含息 ${wan(S.b50)} 萬`;
const g1 = s => !!s && Math.abs(s.mdd) <= GATE.mddMed && Math.abs(s.mddW) <= GATE.mddWorst;
const g2 = (s, b) => !!s && !!b && (s.fin - 1e6) >= (b.fin - 1e6) * GATE.profit;
const g3 = (s, b) => !!s && !!b && s.fin >= b.fin * GATE.d04Fin && Math.abs(s.mdd) <= Math.abs(b.mdd);
const fmt = s => s ? `${wan(s.fin)} 萬・回跌 ${s.mdd}%(最差 ${s.mddW}%)${s.win != null ? `・勝率 ${s.win}%` : ''}` : '沒跑';

/** S = { 組: { long, ai, d04 } }(summ 的結果;沒跑的段 = 沒有那個鍵);ep = { hot: 段數, rng: 段數 } */
export function judge(S, ep = {}) {
    const out = { gate: GATE, board: BOARD, ruler: null, A: {}, B: {}, C: {}, pick: null }, B0 = S.B0 || {};
    // ⓪ 尺
    const rl = {};
    for (const w of ['long', 'ai']) rl[w] = B0[w] ? { fin: B0[w].fin, board: BOARD[w], off: r2((B0[w].fin / BOARD[w] - 1) * 100), ok: Math.abs(B0[w].fin / BOARD[w] - 1) <= GATE.baseTol } : { ok: false, miss: 1 };
    out.ruler = { ...rl, ok: rl.long.ok && rl.ai.ok };
    if (!out.ruler.ok) { out.stop = '基準跟看板對不上(或沒跑)→ 不往下判'; return out; }
    const two = (k, f) => ['long', 'ai'].every(w => f((S[k] || {})[w], B0[w], w));
    const why = (k, lab) => ['long', 'ai'].map(w => `${w === 'long' ? '16 年' : '近 4 年'} ${fmt((S[k] || {})[w])}`).join(' / ');
    const setGate = k => {
        const has = ['long', 'ai'].every(w => (S[k] || {})[w]);
        const o = { run: has, G1: has ? two(k, s => g1(s)) : null, G2: has ? two(k, (s, b) => g2(s, b)) : null, G3: (S[k] || {}).d04 && B0.d04 ? g3(S[k].d04, B0.d04) : null, txt: why(k) };
        if (has) o.ratio = Object.fromEntries(['long', 'ai'].map(w => [w, r2((S[k][w].fin - 1e6) / (B0[w].fin - 1e6) * 100)]));
        return o;
    };
    // 題 A
    for (const k of ['A1', 'A2']) {
        const o = setGate(k);
        if (k === 'A2') o.G4 = o.run && ['long', 'ai', 'd04'].every(w => (S.A2 || {})[w] && (S.A1 || {})[w]) ? ['long', 'ai', 'd04'].every(w => S.A2[w].fin >= S.A1[w].fin) : null;
        o.pass = o.G1 === true && o.G2 === true && o.G3 === true && (k === 'A1' || o.G4 === true);
        o.pending = o.run && o.G1 && o.G2 && (o.G3 === null || (k === 'A2' && o.G4 === null));
        out.A[k] = o;
    }
    // 題 B
    const winOk = (k, th) => ['long', 'ai'].every(w => (S[k] || {})[w] && S[k][w].win != null && S[k][w].win >= th);
    for (const k of B_SETS) {
        const has = ['long', 'ai'].every(w => (S[k] || {})[w]), g = setGate(k + '_A1');
        const o = { run: has, W1: has ? winOk(k, GATE.win) : null, W2: g.run ? (g.G1 && g.G2) : null, W3: g.G3, W4: has ? B_NB[k].every(n => winOk(n, GATE.winNb)) : null,
            win: has ? { long: S[k].long.win, ai: S[k].ai.win } : null, alone: why(k), withA1: g.txt, ratio: g.ratio || null, G1: g.G1, G2: g.G2 };
        o.pass = o.W1 === true && o.W2 === true && o.W3 === true && o.W4 === true;
        out.B[k] = o;
    }
    // 題 C
    const A1 = S.A1 || {};
    for (const k of C_SETS) {
        const g = setGate(k), kind = k.startsWith('HOT') ? 'hot' : 'rng';
        const o = { run: g.run, C1: g.run ? (g.G1 && g.G2) : null, G1: g.G1, G2: g.G2, G3: g.G3, txt: g.txt, ratio: g.ratio || null, ep: ep[kind] ?? null };
        if (g.run && A1.long && A1.ai) {
            const mddBetter = ['long', 'ai'].every(w => Math.abs(S[k][w].mdd) <= Math.abs(A1[w].mdd) - GATE.cPP);
            const finBetter = ['long', 'ai'].every(w => S[k][w].fin > A1[w].fin);
            o.metric = mddBetter ? 'mdd' : finBetter ? 'fin' : null; o.C2 = !!o.metric;
            const P = S[k + '_plc'] || {};
            if (o.metric && P.long && P.ai) o.C3 = ['long', 'ai'].every(w => o.metric === 'mdd' ? Math.abs(S[k][w].mdd) < Math.abs(P[w].mdd) : S[k][w].fin > P[w].fin); else o.C3 = null;
            if (o.metric && S[k].d04 && A1.d04) o.C4 = o.metric === 'mdd' ? Math.abs(S[k].d04.mdd) < Math.abs(A1.d04.mdd) : S[k].d04.fin > A1.d04.fin; else o.C4 = null;
        } else { o.C2 = null; o.C3 = null; o.C4 = null; }
        o.C5 = o.ep == null ? null : o.ep >= GATE.cEp;
        o.pass = o.C1 === true && o.C2 === true && o.C3 === true && o.C4 === true && o.C5 === true;
        o.thin = o.C5 === false;
        out.C[k] = o;
    }
    // 紙上帳用哪一套(寫在跑之前:A1 過 → A1;A2 也過 → 含撿便宜;A1 沒過但 A1 + 某一種 C 全過且過 G3 → 那一套,多種取 16 年回跌最淺)
    if (out.A.A1.pass) out.pick = { set: out.A.A2.pass ? 'A2' : 'A1' };
    else {
        const c = C_SETS.filter(k => out.C[k].pass && out.C[k].G3 === true).sort((a, b) => Math.abs(S[a].long.mdd) - Math.abs(S[b].long.mdd));
        out.pick = c.length ? { set: c[0], rescue: 1 } : null;
    }
    return out;
}

function selftest() {
    let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? '  ✅ ' : '  ❌ ') + m); c ? ok++ : bad++; };
    const s = (fin, mdd, mddW, win = 32) => ({ n: 17, fin, finW: fin * 0.8, mdd, mddW, win, beat: 9, b50: 1e7 });
    const B0 = { long: s(15030717, -35.9, -41), ai: s(6383657, -27, -33), d04: s(2.0e6, -45, -50) };
    const base = extra => ({ B0, ...extra });
    // ① 尺:差 5.0% 內過、5.1% 不過
    t(judge(base({})).ruler.ok && !judge({ B0: { ...B0, long: s(15030717 * 1.051, -35, -40) } }).ruler.ok, '① 基準跟看板差 5% 內才往下判(5.1% → 停)');
    t(judge({ B0: { long: B0.long } }).stop && !judge({ B0: { long: B0.long } }).ruler.ok, '①b 少一段也停');
    // ② G1 壓線:中位 25.00 過、25.01 不過;最差 30.01 不過
    const pf = w => 1e6 + (B0[w].fin - 1e6) * 0.75;
    const A = (m1, w1) => judge(base({ A1: { long: s(pf('long'), m1, w1), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) } })).A.A1;
    t(A(-25, -30).G1 === true && A(-25.01, -29).G1 === false && A(-24, -30.01).G1 === false, '② G1:中位 25.00% / 最差 30.00% 剛好過,多 0.01 就不過');
    // ③ G2 壓線:獲利剛好 7 成過、少 1 元不過
    const A7 = d => judge(base({ A1: { long: s(1e6 + Math.round((B0.long.fin - 1e6) * 0.7) + d, -20, -25), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) } })).A.A1;
    t(A7(1).G2 === true && A7(-2).G2 === false, '③ G2:獲利(不是終值)≥ 基準的 7 成');
    t(A7(1).ratio.long >= 70 && A7(1).ratio.long < 70.01, `③b 比例是用「賺多少」算的(${A7(1).ratio.long}%)`);
    // ④ G3:d04 終值 7 成 + 回跌不比基準深;沒跑 d04 → 不算過(pending)
    const A4 = d04 => judge(base({ A1: { long: s(pf('long'), -20, -25), ai: s(pf('ai'), -20, -25), ...(d04 ? { d04 } : {}) } })).A.A1;
    t(A4(s(1.4e6, -45, -50)).pass && !A4(s(1.39e6, -40, -45)).pass && !A4(s(1.6e6, -45.1, -50)).pass, '④ G3:2004~2010 終值 ≥ 基準 7 成 且 回跌不比基準深');
    t(A4(null).pass === false && A4(null).pending === true && A4(null).G3 === null, '④b 2004~2010 還沒跑 → 不算過、標待跑(⛔ 不是沒過)');
    // ⑤ A2 的 G4:三段都 ≥ A1
    const a1 = { long: s(pf('long'), -20, -25), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) };
    const J5 = a2 => judge(base({ A1: a1, A2: a2 }));
    t(J5({ long: s(pf('long') + 1, -20, -25), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) }).A.A2.pass && J5({ long: s(pf('long') + 1, -20, -25), ai: s(pf('ai') - 1, -20, -25), d04: s(1.5e6, -40, -45) }).A.A2.G4 === false, '⑤ A2 要三段都不輸 A1 才加');
    t(J5({ long: s(pf('long') + 1, -20, -25), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) }).pick.set === 'A2' && judge(base({ A1: a1 })).pick.set === 'A1', '⑤b 紙上帳用哪一套:A2 也過 → A2,否則 A1');
    // ⑥ 題 B:W1 60.0 過 / 59.9 不過;W4 相鄰 55
    const hb = (w5, w8, w10) => { const m = (w) => ({ long: s(pf('long'), -30, -35, w), ai: s(pf('ai'), -25, -30, w) }), g = { long: s(pf('long'), -20, -25, 60), ai: s(pf('ai'), -20, -25, 60), d04: s(1.5e6, -40, -45) };
        return judge(base({ A1: a1, H5: m(w5), H8: m(w8), H10: m(w10), H5_A1: g, H8_A1: g, H10_A1: g })).B; };
    t(hb(60, 55, 40).H5.pass && !hb(59.9, 55, 40).H5.pass, '⑥ W1:兩段單筆勝率中位 ≥ 60.0%');
    t(hb(60, 54.9, 40).H5.W4 === false && hb(61, 62, 54).H8.W4 === false && hb(61, 62, 55).H8.W4 === true, '⑥b W4:相鄰那一種(H8 有兩個鄰居)兩段也要 ≥ 55%,否則當孤峰');
    // ⑦ 題 C:回跌淺 3 個百分點 + 贏安慰劑 + d04 同向 + 段數
    const cset = (m, plc, d04m, ep) => judge(base({ A1: a1, RNGb: { long: s(pf('long'), m, -25), ai: s(pf('ai'), m, -25), d04: s(1.5e6, d04m, -45) }, RNGb_plc: { long: s(pf('long'), plc, -25), ai: s(pf('ai'), plc, -25) } }), { rng: ep, hot: 4 }).C.RNGb;
    t(cset(-17, -19, -39, 29).pass && cset(-17.01, -19, -39, 29).C2 === false, '⑦ C2:兩段回跌都比 A1 淺 ≥ 3 個百分點(少 0.01 不算)');
    t(cset(-17, -16.5, -39, 29).C3 === false && cset(-17, -19, -40.5, 29).C4 === false && cset(-17, -19, -39, 4).C5 === false, '⑦b C3 輸安慰劑 / C4 2004~2010 反向 / C5 段數 < 5 → 各自擋下');
    t(cset(-17, -19, -39, 4).thin === true && cset(-17, -19, -39, 4).pass === false, '⑦c 段數不夠 = 樣本不足(就算其他都過也不採用)');
    // ⑧ 例外:A1 沒過但 A1 + C 全過且過 G3 → 紙上帳用那一套
    const a1bad = { long: s(pf('long'), -26, -29), ai: s(pf('ai'), -20, -25), d04: s(1.5e6, -40, -45) };
    const J8 = judge(base({ A1: a1bad, RNGb: { long: s(pf('long'), -22, -25), ai: s(pf('ai'), -16, -25), d04: s(1.5e6, -39, -45) }, RNGb_plc: { long: s(pf('long'), -25.5, -25), ai: s(pf('ai'), -19, -25) } }), { rng: 29 });
    t(!J8.A.A1.pass && J8.C.RNGb.pass && J8.pick && J8.pick.set === 'RNGb' && J8.pick.rescue === 1, '⑧ A1 自己沒過、疊上某一種才過 → 紙上帳用那一套(標 rescue)');
    t(judge(base({ A1: a1bad })).pick === null, '⑧b 都沒過 → 不做紙上帳');
    // ⑨ 安慰劑分 6 個 job 跑再合:接起來 == 全部放一起算(= stats --pool);段不一樣 / 條數不對 → 擋
    const fake = (j, n = 17) => Array.from({ length: n }, (_, i) => ({ from: `2011-01-${String(3 + i).padStart(2, '0')}`, fin: 1e6 * (2 + j + i / 10), mdd: -(20 + j + i / 7), b50fin: 1.1e7, win: 30 + j, per: 1 + j / 10, tn: 900 + i }));
    const part = (j, o = {}) => ({ win: 'long', from: '2011-01-03', to: '2026-09-24', paths: fake(j), ...o });
    const P6 = poolStats([1, 2, 3, 4, 5, 6].map(j => part(j))), all = [1, 2, 3, 4, 5, 6].flatMap(j => fake(j));
    t(P6.paths.length === 102 && JSON.stringify(P6.sum) === JSON.stringify(summ(all)) && JSON.stringify(poolStats([6, 5, 4, 3, 2, 1].map(j => part(j))).sum) === JSON.stringify(P6.sum),
        '⑨ 6 份平移接起來 == 102 條一起算(順序不影響)');
    const thr = f => { try { f(); return false; } catch (_) { return true; } };
    t(thr(() => poolStats([part(1), part(2, { win: 'ai' })])) && thr(() => poolStats([part(1), part(2, { from: '2011-01-06' })])) && thr(() => poolStats([part(1), { ...part(2), paths: fake(2, 16) }])) && thr(() => poolStats([])),
        '⑨b 段 / 起點不一樣、少一條、什麼都沒有 → 擋下(⛔ 安靜地少算)');
    console.log(`\n${bad ? '❌' : '✅'} regime_gate selftest ${ok}/${ok + bad}`);
    return bad ? 1 : 0;
}

function cmdStats(a) {
    const [dir, DATA, out] = a, arg = k => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : null; };
    const win = arg('--win'), pool = a.includes('--pool'), W = WIN[win];
    if (!dir || !DATA || !out || !W) { console.error('用法:regime_gate.mjs stats <eq 資料夾> <DATA_DIR> <out.json> --win long|ai|d04 [--to YYYY-MM-DD] [--pool]'); process.exit(1); }
    const TO = arg('--to') || W.to, tw = loadPx(DATA, '^TWII'); if (!tw) { console.error('🚨 ' + DATA + ' 沒有 ^TWII.json'); process.exit(1); }
    const cal = tw.map(x => x.d), tr = bench0050(DATA, null, cal);
    const s0 = W.from ? cal.findIndex(d => d >= W.from) : W.idx0, want = Array.from({ length: GATE.paths }, (_, k) => cal[s0 + GATE.step * k]);
    const files = fs.readdirSync(dir).filter(f => /^eq_.*\.json$/.test(f)).sort(), wantSet = new Set(want);
    const paths = files.map(f => {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), p = pathStats(j.rows, cal, tr, TO);
        const sf = path.join(dir, f.replace(/^eq_/, 'sum_'));
        if (fs.existsSync(sf)) { const u = JSON.parse(fs.readFileSync(sf, 'utf8')); p.win = u.win; p.per = u.per; p.tn = u.n; p.x = { bear: u.bearMode || null, dg: u.daygate || null, dip: u.dip || null, hr: u.halfRel || null, skipped: u.skipped }; }
        return { f, ...p };
    }).filter(p => wantSet.has(p.from));   // 同一個資料夾裡有兩段(16 年 + 近 4 年)的起點 → 只拿這一段的
    if (!pool) {
        if (paths.length !== GATE.paths) { console.error(`🚨 ${dir} 應有 ${GATE.paths} 條,實際 ${paths.length}`); process.exit(1); }
        const got = paths.map(p => p.from).sort();
        if (JSON.stringify(got) !== JSON.stringify(want)) { console.error(`🚨 起點對不上:${got.slice(0, 3).join(',')}… vs ${want.slice(0, 3).join(',')}…`); process.exit(1); }
    } else if (!paths.length || paths.length % GATE.paths) { console.error(`🚨 安慰劑條數 ${paths.length} 不是 ${GATE.paths} 的倍數`); process.exit(1); }
    const S = summ(paths);
    fs.writeFileSync(out, JSON.stringify({ win, to: TO, from: want[0], sum: S, paths }));
    console.log(statLine(win, path.basename(out), S));
}

function cmdPool(a) {
    const [out, ...ins] = a;
    if (!out || !ins.length) { console.error('用法:regime_gate.mjs pool <out.json> <part.json …>'); process.exit(1); }
    let P;
    try { P = poolStats(ins.slice().sort().map(f => JSON.parse(fs.readFileSync(f, 'utf8')))); } catch (e) { console.error('🚨 ' + e.message); process.exit(1); }
    fs.writeFileSync(out, JSON.stringify(P));
    console.log(statLine(P.win, `${path.basename(out)}(${ins.length} 份合起來)`, P.sum));
}

function cmdJudge(a) {
    const [dir, out] = a; if (!dir || !out) { console.error('用法:regime_gate.mjs judge <stats 資料夾> <out.json>'); process.exit(1); }
    const S = {};
    for (const f of fs.readdirSync(dir)) { const m = /^(.+)__(long|ai|d04)\.json$/.exec(f); if (!m) continue; (S[m[1]] ||= {})[m[2]] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).sum; }
    let ep = {}; const rd = path.join(dir, 'regime_days.json');
    if (fs.existsSync(rd)) { const j = JSON.parse(fs.readFileSync(rd, 'utf8')); const cnt = k => (j.kinds[k].list || []).filter(e => e.from <= WIN.long.to && e.to >= WIN.long.from).length; ep = { hot: cnt('hot'), rng: cnt('rng') }; }
    const J = judge(S, ep); J.sets = S; J.ep = ep;
    // 🔁 決定性對照:「空頭日期檔 + 賣成現金」(A1x,平移 0)要跟 A1(BEAR_MODE=cash BEAR_LAG=1)每一條都一樣 —— 一樣才代表安慰劑(A1_plc)的做法沒走樣
    for (const w of ['long', 'ai', 'd04']) {
        const fa = path.join(dir, `A1__${w}.json`), fx = path.join(dir, `A1x__${w}.json`);
        if (!fs.existsSync(fa) || !fs.existsSync(fx)) continue;
        const pa = JSON.parse(fs.readFileSync(fa, 'utf8')).paths, px = JSON.parse(fs.readFileSync(fx, 'utf8')).paths;
        const bad = pa.filter(p => { const q = px.find(z => z.from === p.from); return !q || Math.abs(q.fin - p.fin) > 1; }).length;
        (J.same ||= {})[w] = bad === 0;
        console.log(bad ? `🚨 [${w}] 空頭日期檔版跟 A1 有 ${bad} 條不一樣 → 安慰劑那一欄不能用` : `🔁 [${w}] 空頭日期檔版 == A1(17 條逐元相同)`);
    }
    fs.writeFileSync(out, JSON.stringify(J, null, 1));
    const mk = v => v === true ? '✅' : v === false ? '⛔' : '⏳';
    console.log(`⓪ 尺:16 年 ${J.ruler.long.miss ? '沒跑' : `${wan(J.ruler.long.fin)} 萬 vs 看板 ${wan(BOARD.long)} 萬(${J.ruler.long.off}%)`}・近 4 年 ${J.ruler.ai.miss ? '沒跑' : `${wan(J.ruler.ai.fin)} 萬 vs ${wan(BOARD.ai)} 萬(${J.ruler.ai.off}%)`} → ${J.ruler.ok ? '✅ 對得上' : '⛔ 對不上'}`);
    if (J.stop) { console.log('🛑 ' + J.stop); return; }
    console.log(`   B0 現行 🅿️:${['long', 'ai', 'd04'].map(w => `${w} ${fmt(S.B0[w])}`).join(' / ')}`);
    for (const k of ['A1', 'A2']) { const o = J.A[k]; console.log(`題 A ${k}:${o.run ? `G1 ${mk(o.G1)} G2 ${mk(o.G2)}(獲利剩 ${o.ratio.long}% / ${o.ratio.ai}%)G3 ${mk(o.G3)}${k === 'A2' ? ` G4 ${mk(o.G4)}` : ''} → ${o.pass ? '✅ 過' : o.pending ? '⏳ 等 2004~2010' : '⛔ 沒過'}・${o.txt}${S[k].d04 ? ` / 2004~2010 ${fmt(S[k].d04)}` : ''}` : '沒跑'}`); }
    for (const k of B_SETS) { const o = J.B[k]; console.log(`題 B ${k}:${o.run ? `W1 ${mk(o.W1)}(勝率 ${o.win.long}% / ${o.win.ai}%)W2 ${mk(o.W2)} W3 ${mk(o.W3)} W4 ${mk(o.W4)} → ${o.pass ? '✅ 過' : '⛔ 沒過'}・單獨 ${o.alone}・疊空頭換現金 ${o.withA1}` : '沒跑'}`); }
    for (const k of C_SETS) { const o = J.C[k]; console.log(`題 C ${k}:${o.run ? `C1 ${mk(o.C1)} C2 ${mk(o.C2)}${o.metric ? `(${o.metric === 'mdd' ? '回跌' : '獲利'})` : ''} C3 ${mk(o.C3)} C4 ${mk(o.C4)} C5 ${mk(o.C5)}(${o.ep} 段)→ ${o.pass ? '✅ 過' : o.thin ? '⛔ 樣本不足' : '⛔ 沒過'}・${o.txt}` : '沒跑'}`); }
    console.log(`📒 紙上帳:${J.pick ? `用 ${J.pick.set}${J.pick.rescue ? '(A1 自己沒過,疊上這一種才過)' : ''}` : '不做(沒有一套過關)'}`);
}

const _isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (_isMain) {
    const [cmd, ...rest] = process.argv.slice(2);
    if (cmd === '--selftest') process.exit(selftest());
    else if (cmd === 'stats') cmdStats(rest);
    else if (cmd === 'judge') cmdJudge(rest);
    else if (cmd === 'pool') cmdPool(rest);
    else { console.error('用法:regime_gate.mjs stats … | judge … | pool … | --selftest'); process.exit(1); }
}

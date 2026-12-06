#!/usr/bin/env node
/**
 * 🌡️ V82.8.2 大盤情境的日期檔(EXP-20261206-03 題 C;給 portfolio_backtest.mjs 的 DAYGATE 用)
 *
 * 情境(加權,一律用「前一個交易日收盤」判今天 —— 今天的買賣照昨天收盤的狀態,⛔ 用當天):
 *   bear 空頭 = 收盤 < 60 日線 且 20 日線 < 60 日線(同 portfolio_backtest notBear60 / leader_probe loadCtx / App 空頭守門)
 *   hot  過熱 = 收盤 > 240 日均線 × (1 + HOT%)                       HOT 預設 20
 *   rng  盤整 = 收盤在 240 日均線 ±RNG% 內(含)且那天不是空頭(空頭優先) RNG 預設 5
 *   240 日線不足的日子不算過熱 / 盤整。門檻是使用者定的(⛔ 調);要看門檻左右只能另外登記。
 *
 * 用法:node scripts/regime_days.mjs <DATA_DIR> <OUT 資料夾>     → hot.json / rng.json / bear.json(日期陣列)+ regime_days.json(摘要)
 *       node scripts/regime_days.mjs --selftest
 * 匯出:regimeOf(closes) → [{bear, hot, rng}](當天收盤的狀態)・lagDays(dates, flags) → 用前一天狀態標今天・episodes(dates, set, gap)
 */
import fs from 'fs';
import path from 'path';

export const RULE = Object.freeze({ hot: 20, rng: 5, ma: 240, gap: 20 });
const sma = (c, i, n) => { if (i < n - 1) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += c[k]; return s / n; };

/** 每一天「收盤當下」的狀態(⛔ 還沒往後挪一天) */
export function regimeOf(c, R = RULE) {
    return c.map((x, i) => {
        const m20 = sma(c, i, 20), m60 = sma(c, i, 60), mL = sma(c, i, R.ma);
        const bear = m60 != null && x < m60 && m20 < m60;
        const hot = mL != null && x > mL * (1 + R.hot / 100);
        const rng = mL != null && !bear && Math.abs(x / mL - 1) <= R.rng / 100;
        return { bear, hot, rng, bias: mL != null ? (x / mL - 1) * 100 : null };
    });
}
/** 今天的情境 = 前一個交易日收盤的狀態 → 回 {bear:[日期], hot:[…], rng:[…]} */
export function lagDays(dates, st) {
    const o = { bear: [], hot: [], rng: [] };
    for (let i = 1; i < dates.length; i++) for (const k of ['bear', 'hot', 'rng']) if (st[i - 1][k]) o[k].push(dates[i]);
    return o;
}
/** 獨立段數:中間隔 ≥ gap 個交易日沒有這個情境才算新的一段。回 [{from, to, n}] */
export function episodes(dates, list, gap = RULE.gap) {
    const idx = new Map(dates.map((d, i) => [d, i])), ks = list.map(d => idx.get(d)).filter(k => k != null).sort((a, b) => a - b);
    const out = [];
    for (const k of ks) { const L = out[out.length - 1]; if (L && k - L.b < gap + 1) { L.b = k; L.n++; } else out.push({ a: k, b: k, n: 1 }); }
    return out.map(e => ({ from: dates[e.a], to: dates[e.b], n: e.n }));
}

function selftest() {
    let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? '  ✅ ' : '  ❌ ') + m); c ? ok++ : bad++; };
    const N = 700, dates = Array.from({ length: N }, (_, i) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10));
    // 平盤 300 天 → 一路漲到 +40%(過熱)→ 急跌到 −30%(空頭)→ 平盤
    const c = []; for (let i = 0; i < N; i++) c.push(i < 300 ? 100 : i < 400 ? 100 + (i - 300) * 0.5 : i < 460 ? 150 - (i - 400) * 1.2 : 78);
    const st = regimeOf(c), L = lagDays(dates, st);
    t(st[250].rng && !st[250].hot && !st[250].bear, '① 平盤:年線 ±5% 內 = 盤整,不是過熱也不是空頭');
    t(st[399].hot && !st[399].rng, `② 漲到年線以上 20% = 過熱(乖離 ${st[399].bias.toFixed(1)}%)`);
    t(st[455].bear && !st[455].rng, '③ 急跌:收盤 < 季線且月線 < 季線 = 空頭(空頭那天不算盤整)');
    t(st[100].bias === null && !st[100].hot && !st[100].rng, '④ 年線還不夠 240 天 → 不算過熱 / 盤整');
    t(L.hot.includes(dates[400]) && !L.hot.includes(dates[399 - (st[398].hot ? 400 : 0)]) || L.hot[0] > dates[300], '⑤ 用前一天的狀態標今天(第一個過熱日的隔天才開始算)');
    const k0 = st.findIndex(x => x.hot);
    t(L.hot[0] === dates[k0 + 1], `⑤b 第一個「今天照過熱做」的日子 = 第一次收盤過熱的隔天(${L.hot[0]})`);
    // 空頭優先:硬造一天同時在年線 ±5% 又是空頭
    const c2 = c.slice(); const st2 = regimeOf(c2); const both = st2.filter(x => x.bear && x.rng).length;
    t(both === 0, '⑥ 沒有任何一天同時是空頭又是盤整(空頭優先)');
    const ep = episodes(dates, [dates[10], dates[11], dates[12], dates[40], dates[41], dates[100]], 20);
    t(ep.length === 3 && ep[0].n === 3 && ep[1].from === dates[40], `⑦ 獨立段數:隔 ≥ 20 個交易日才算新的一段(${ep.length} 段)`);
    const ep2 = episodes(dates, [dates[10], dates[30]], 20);
    t(ep2.length === 1, '⑦b 中間只隔 19 天 → 同一段');
    console.log(`\n${bad ? '❌' : '✅'} regime_days selftest ${ok}/${ok + bad}`);
    return bad ? 1 : 0;
}

const _isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (_isMain) {
    if (process.argv.includes('--selftest')) process.exit(selftest());
    const [DATA, OUT] = process.argv.slice(2);
    if (!DATA || !OUT) { console.error('用法:node scripts/regime_days.mjs <DATA_DIR> <OUT 資料夾>'); process.exit(1); }
    const tw = JSON.parse(fs.readFileSync(path.join(DATA, '^TWII.json'), 'utf8')).map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close })).filter(r => r.d && r.c > 0);
    if (tw.length < 500) { console.error(`🚨 加權只有 ${tw.length} 天`); process.exit(1); }
    const dates = tw.map(r => r.d), st = regimeOf(tw.map(r => r.c)), L = lagDays(dates, st);
    fs.mkdirSync(OUT, { recursive: true });
    const sum = { rule: RULE, from: dates[0], to: dates.at(-1), days: dates.length, kinds: {} };
    for (const k of ['hot', 'rng', 'bear']) {
        fs.writeFileSync(path.join(OUT, `${k}.json`), JSON.stringify(L[k]));
        const ep = episodes(dates, L[k]);
        sum.kinds[k] = { days: L[k].length, pct: +(L[k].length / dates.length * 100).toFixed(1), episodes: ep.length, list: ep };
        console.log(`${k === 'hot' ? '🌡️ 過熱' : k === 'rng' ? '➖ 盤整' : '🐻 空頭'}:${L[k].length} 天(${sum.kinds[k].pct}%)・${ep.length} 段` + (ep.length ? `・最長 ${Math.max(...ep.map(e => e.n))} 天・${ep[0].from} ~ ${ep.at(-1).to}` : ''));
    }
    if (!L.hot.length && !L.rng.length) { console.error('🚨 一天過熱 / 盤整都沒有'); process.exit(1); }
    fs.writeFileSync(path.join(OUT, 'regime_days.json'), JSON.stringify(sum));
}

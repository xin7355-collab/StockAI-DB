#!/usr/bin/env node
/**
 * 😱 V75.2.3 VIX 的唯一真相來源 `app._vixState()`
 *
 * 🚨 為什麼有這支(資料體檢 E 類抓到的):**兩份採礦產物都有 VIX** ——
 *    `macro_risk.json`(每 4 小時那輪)與 `macro_cache.json`(daily_miner 那輪)。
 *    實測同一天 **16.41 vs 16.31**(更早一次 15.99 vs 15.72)。
 *    ⛔ 不是誰算錯,是**抓的時間不同**(VIX 是美股盤中即時報價)——
 *    但畫面上同時出現兩個「VIX」就是打架(使用者講最多次的那句)。
 * 🚨 更糟的是 `_calcRiskScore` 吃的是**舊的那份** →
 *    **顯示的 VIX 跟風險指數算進去的 VIX 不是同一個數字**。
 *
 * ⛔ 釘死的五件事:
 *   ① 優先序:`macro_risk` 優先 → `macro_cache` 備援(V58.7 定的,理由是 macro_cache 曾停更)
 *   ② 兩份都沒有 → 回 null,⛔ 不可 throw、⛔ 不可亂編一個數字
 *   ③ ⛔ 全 App 不可再直接讀 `m.vix.close`(那就是第二份真相)
 *   ④ **顯示與計分同一個數字** —— 風險指數也要走這支
 *   ⑤ 要帶得出 `src`,呼叫端需要時說得出來源(⛔ 呼叫端不准自己再挑一次)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
let fails = 0;
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : `  ${String(e).slice(0, 240)}`}`); if (!c) fails++; };

// ── 靜態:⛔ 不可再有第二處直接讀原始欄位 ──
{
    const bad = [];
    SRC.split('\n').forEach((ln, i) => {
        const t = ln.trim();
        if (t.startsWith('//') || t.startsWith('*')) return;
        // 允許的只有 `_vixState` 自己那一份
        if (/\b\w*\.vix\s*(&&\s*\w+\.vix)?\.close\b|\bvix\?\.close\b/.test(ln) && !/_vixState/.test(ln)
            && !/const b = N\(m\.vix && m\.vix\.close\)/.test(ln)) bad.push(`L${i + 1}: ${t.slice(0, 110)}`);
    });
    ok('③ ⛔ 全 App 不可再直接讀 macro_cache 的 `vix.close`(一律走 `_vixState()`)',
       bad.length === 0, bad.join('\n   '));
    ok('🚧 空過守門:`_vixState` 真的有被接上(⛔ 否則上面那條可能只是掃不到)',
       (SRC.match(/_vixState\(\)/g) || []).length >= 4,
       `${(SRC.match(/_vixState\(\)/g) || []).length} 處`);
    ok('④ ⭐ 風險指數也要走同一支(⛔ 顯示與計分不可用不同數字)',
       /const vix = this\._vixState\(\)\.val;/.test(SRC), '');
}

// ── 動態 ──
const browser = await chromium.launch({
    executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
    args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.addInitScript(() => {
    const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : (() => inst) });
    Object.defineProperty(window, 'echarts', {
        value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : () => inst) }),
        writable: true, configurable: true,
    });
});
await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForFunction(() => typeof app !== 'undefined' && !!app._vixState, null, { timeout: 25000 });

const R = await page.evaluate(() => {
    const realMR = app._macroRiskCache, realMS = app._marketSnapshot, realUM = app.usMacroCache;
    const o = {};
    const CACHE = { vix: { date: '2026-09-09', close: 16.31, chg_pct: 3.75 } };
    // ① 兩份都有 → 要拿 macro_risk 那份
    app._macroRiskCache = { vix: 16.41, vix_chg_pct: 4.39, vix_date: '2026-09-09' };
    app._marketSnapshot = CACHE;
    o.both = app._vixState();
    o.bothRisk = app._calcRiskScore();
    // ② 只有 macro_cache → 退回它
    app._macroRiskCache = {};
    o.onlyCache = app._vixState();
    // ③ 兩份都沒有 → null,⛔ 不可 throw
    app._macroRiskCache = {}; app._marketSnapshot = {}; app.usMacroCache = {};
    try { o.none = app._vixState(); } catch (e) { o.none = 'THROW:' + e.message; }
    try { o.noneRisk = app._calcRiskScore(); } catch (e) { o.noneRisk = 'THROW:' + e.message; }
    // ④ macro_risk 的值是 NaN/字串 → 也要退回備援(⛔ 不可把 NaN 當有值)
    app._macroRiskCache = { vix: 'x' }; app._marketSnapshot = CACHE;
    o.badPrimary = app._vixState();
    app._macroRiskCache = realMR; app._marketSnapshot = realMS; app.usMacroCache = realUM;
    return o;
});
await browser.close();

ok('① ⭐ 兩份都有 → 取 macro_risk(比較新的那份)',
   R.both.val === 16.41 && R.both.src === 'macro_risk', JSON.stringify(R.both));
ok('⑤ ⭐ 要帶得出 chg / date / src', R.both.chg === 4.39 && R.both.date === '2026-09-09', JSON.stringify(R.both));
ok('① ⭐ 只有 macro_cache → 退回備援(⛔ 不可整個變空)',
   R.onlyCache.val === 16.31 && R.onlyCache.src === 'macro_cache', JSON.stringify(R.onlyCache));
ok('② ⛔ 兩份都沒有 → 回 null,不可 throw、不可亂編',
   typeof R.none === 'object' && R.none.val === null && R.none.src === null, JSON.stringify(R.none));
ok('② ⛔ 風險指數在沒有 VIX 時也不可 throw',
   typeof R.noneRisk !== 'string', String(R.noneRisk).slice(0, 80));
ok('① ⭐ 主來源是 NaN/字串 → 要退回備援(⛔ 不可把 NaN 當有值)',
   R.badPrimary.val === 16.31 && R.badPrimary.src === 'macro_cache', JSON.stringify(R.badPrimary));
ok('④ ⭐ 風險指數吃得到那個值(⛔ 不是永遠 null)',
   R.bothRisk !== null && R.bothRisk !== undefined, String(R.bothRisk));


// ══ 🌍 V75.2.4 通用入口 `_macroPick` —— 風險指數的四個因子曾經**永遠是 null** ══
//   🚨 `_calcRiskScore` 從頭到尾只讀 macro_cache,而 `es_fut` / `nq_fut` / `gold` / `usdjpy`
//      這四個 key 在 macro_cache 裡**根本不存在** → 那幾個因子永遠不計分,
//      而註解卻寫著「美股方向期貨夜盤優先」(V32.7)—— 那條優先**從來沒有生效過**。
{
    const b2 = await chromium.launch({
        executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
        args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
    });
    const p2 = await b2.newPage();
    await p2.addInitScript(() => {
        const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : (() => inst) });
        Object.defineProperty(window, 'echarts', {
            value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : () => inst) }),
            writable: true, configurable: true,
        });
    });
    await p2.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p2.waitForFunction(() => typeof app !== 'undefined' && !!app._macroPick, null, { timeout: 25000 });
    const M = await p2.evaluate(() => {
        const rMR = app._macroRiskCache, rMS = app._marketSnapshot, rUM = app.usMacroCache;
        const o = {};
        // 只有 macro_risk 有的那幾個(扁平形狀)
        app._macroRiskCache = { gold_chg_pct: 1.56, es_fut: 7658.25, es_fut_chg_pct: null,
                                nq_fut: 29514, nq_fut_chg_pct: 0.8, sp500: 7652.61, sp500_chg_pct: -0.27 };
        // 只有 macro_cache 有的那個(巢狀形狀)
        app._marketSnapshot = { ukoil: { close: 100.71, chg_pct: 2.85, date: '2026-09-09' },
                                sp500: { close: 7652.71, chg_pct: -9.99, date: '2026-09-09' } };
        o.gold = app._macroChg('gold');
        o.nq = app._macroChg('nq_fut');
        o.oil = app._macroChg('ukoil');
        o.sp500 = app._macroChg('sp500');          // 兩邊都有 → 要拿 macro_risk 那個
        o.usdjpy = app._macroChg('usdjpy');        // 兩邊都沒有 → null
        o.esChg = app._macroChg('es_fut');         // 有值但 chg 刻意是 null
        o.esPick = app._macroPick('es_fut');
        app._macroRiskCache = rMR; app._marketSnapshot = rMS; app.usMacroCache = rUM;
        return o;
    });
    await b2.close();
    ok('⑥ 🚨 只有 macro_risk 有的因子(黃金)要讀得到 —— ⛔ 它以前永遠是 null', M.gold === 1.56, M.gold);
    ok('⑥ 🚨 那斯達克期同理(⛔ 以前永遠不計分)', M.nq === 0.8, M.nq);
    ok('⑥ ⭐ 只有 macro_cache 有的(油價)要走備援', M.oil === 2.85, M.oil);
    ok('⑥ ⭐ 兩邊都有 → 取 macro_risk(⛔ 不可拿到舊的 −9.99)', M.sp500 === -0.27, M.sp500);
    ok('⑥ ⛔ 兩份都沒有的(usdjpy)回 null —— 誠實,⛔ 不可去別處硬湊', M.usdjpy === null, M.usdjpy);
    ok('⑥ ⭐ 有價位但漲跌%刻意留空(期貨)→ val 有值、chg 是 null(⛔ 不可拿 0 充數)',
       M.esPick.val === 7658.25 && M.esChg === null, JSON.stringify(M.esPick));
    // 靜態:風險指數的那幾行不可再直接讀 m.xxx
    const _rs = SRC.slice(SRC.indexOf('_calcRiskScore() {'), SRC.indexOf('_calcRiskScore() {') + 4200);
    ok('⑥ ⛔ 風險指數不可再直接讀 `m.xxx?.chg_pct`(一律 `_macroChg`)',
       !/m\.(es_fut|nq_fut|gold|usdjpy|dxy|sox|tsm|ukoil|sp500)\?\.chg_pct/.test(_rs),
       (_rs.match(/m\.\w+\?\.chg_pct/g) || []).join(' '));
}


// ══ 🌙 V75.2.5 美股期貨夜盤那條顯示 —— 它一直是「🌙 夜盤 --」══
//   🚨 讀的是 `m.es_fut?.chg_pct`(macro_cache),而那份檔**根本沒有 es_fut/nq_fut**
//      → 從上線到現在一直空著,零錯誤訊息(資料體檢新的 D3 類掃出來的)。
//   ⚠️ 而且期貨是「**有價無方向**」(V72.0.5:拿不到上一個結算基準時刻意不給漲跌%)
//      → ⛔ 這種時候不可只顯一個「--」,要把**價位**顯出來並說清楚為什麼沒有 %。
{
    const b3 = await chromium.launch({
        executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
        args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
    });
    const p3 = await b3.newPage();
    await p3.addInitScript(() => {
        const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : (() => inst) });
        Object.defineProperty(window, 'echarts', {
            value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : () => inst) }),
            writable: true, configurable: true,
        });
    });
    await p3.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p3.waitForFunction(() => typeof app !== 'undefined' && !!app._renderUsFutNight, null, { timeout: 25000 });
    const F = await p3.evaluate(() => {
        const rMR = app._macroRiskCache, rMS = app._marketSnapshot;
        let el = document.getElementById('usFutNight');
        if (!el) { el = document.createElement('div'); el.id = 'usFutNight'; document.body.appendChild(el); }
        const run = (mr, ms) => { app._macroRiskCache = mr; app._marketSnapshot = ms; app._renderUsFutNight(); return el.innerText.replace(/\s+/g, ' '); };
        const o = {};
        o.pct  = run({ es_fut: 7658.25, es_fut_chg_pct: -0.8, nq_fut: 29514, nq_fut_chg_pct: -1.2 }, {});
        o.noPct = run({ es_fut: 7658.25, es_fut_chg_pct: null, nq_fut: 29514, nq_fut_chg_pct: null }, {});
        o.none = run({}, {});
        app._macroRiskCache = rMR; app._marketSnapshot = rMS;
        return o;
    });
    await b3.close();
    ok('⑦ 🚨 有漲跌% → 要顯出來(⛔ 以前永遠是「夜盤 --」)',
       /-0\.80%/.test(F.pct) && /-1\.20%/.test(F.pct), F.pct);
    ok('⑦ ⭐ 有價位但沒有漲跌%(期貨有價無方向)→ 要顯**價位**並說原因,⛔ 不可只給「--」',
       /7,658/.test(F.noPct) && /無漲跌基準/.test(F.noPct), F.noPct);
    ok('⑦ ⛔ 真的什麼都沒有 → 才顯「--」(⛔ 不可亂編一個數字)',
       /夜盤 --/.test(F.none) && !/無漲跌基準/.test(F.none), F.none);
}


// ══ 🕐 V82.4.2 美股還沒收盤時抓的(`intraday`)⛔ 當收盤 ══
//   🚨 2026-11-16 每日採礦機排程晚了快 7 小時(台北 02:42 才跑、美股還在交易)→ macro_cache 寫進美東 13:28 的盤中價、
//      日期 11/16,美股那一排照樣當收盤顯示(標普 −1.81%,收盤其實 −1.92%;台積電 ADR −5.70% vs −6.34%)。
//   ⭐ `_macroPick`:同一格一份盤中、另一份同一天(或更新)的收盤 → 用收盤(val / chg 一起換);只剩盤中那份 → 帶 `intraday` 出去
//   ⭐ 美股那一排:有收盤就顯示收盤;沒有 → 照顯示、旁邊寫「盤中」(⛔ 讓盤中價看起來像收盤)
{
    const b4 = await chromium.launch({
        executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
        args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
    });
    const p4 = await b4.newPage();
    await p4.addInitScript(() => {
        const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : (() => inst) });
        Object.defineProperty(window, 'echarts', {
            value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : () => inst) }),
            writable: true, configurable: true,
        });
    });
    await p4.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p4.waitForFunction(() => typeof app !== 'undefined' && !!app._macroPick && !!app._renderUSBar, null, { timeout: 25000 });
    const P = await p4.evaluate(() => {
        const rMR = app._macroRiskCache, rMS = app._marketSnapshot, rUM = app.usMacroCache;
        const o = {};
        const pick = (mr, ms, k) => { app._macroRiskCache = mr; app._marketSnapshot = ms; return app._macroPick(k); };
        const CLOSE = { sp500: 7416.59, sp500_chg_pct: -1.92, sp500_date: '2026-11-16' };
        const MID = { sp500: { date: '2026-11-16', close: 7424.72, prev: 7561.58, chg_pct: -1.81, intraday: '13:28' } };
        o.a = pick(CLOSE, MID, 'sp500');                                                                  // macro_cache 盤中、macro_risk 收盤 → 收盤
        o.b = pick({ ...CLOSE, sp500_chg_pct: -1.81, sp500: 7424.72, sp500_intraday: '13:28' },
                   { sp500: { date: '2026-11-16', close: 7416.59, chg_pct: -1.92 } }, 'sp500');           // 反過來 → 換成 macro_cache 的收盤
        o.c = pick({ ...CLOSE, sp500_intraday: '13:28' }, { sp500: { date: '2026-11-13', close: 7561.58, chg_pct: -0.41 } }, 'sp500');   // 收盤那份比較舊 → ⛔ 換
        o.d = pick({}, { nvda: { date: '2026-11-16', close: 155.63, chg_pct: -4.43, intraday: '13:26' } }, 'nvda');   // 只有盤中那份
        o.e = pick(CLOSE, { sp500: { date: '2026-11-16', close: 7416.59, chg_pct: -1.92 } }, 'sp500');   // 都沒標 → 照舊(⛔ 多出 intraday)
        // 美股那一排(實跑 _renderUSBar;元素沒有就補)
        for (const id of ['usBar_spx', 'usBar_spx_chg', 'usBar_nvda', 'usBar_nvda_chg', 'usBar_spx_chg_main', 'usBar_nvda_chg_main']) {
            if (!document.getElementById(id)) { const el = document.createElement('div'); el.id = id; document.body.appendChild(el); }
        }
        app._updateWarRoom = () => {}; app.renderMarketBriefing = async () => {};
        app._macroRiskCache = CLOSE;
        app._renderUSBar({ ...MID, nvda: { date: '2026-11-16', close: 155.63, prev: 162.84, chg_pct: -4.43, intraday: '13:26' } });
        const t = id => (document.getElementById(id) || {}).textContent || '';
        o.bar = { spx: t('usBar_spx'), spxChg: t('usBar_spx_chg'), spxMain: t('usBar_spx_chg_main'), nvdaChg: t('usBar_nvda_chg'), nvdaMain: t('usBar_nvda_chg_main'),
                  nvdaTag: !!document.querySelector('#usBar_nvda_chg [data-intraday="nvda"]'), spxTag: !!document.querySelector('#usBar_spx_chg [data-intraday]') };
        app._macroRiskCache = {};
        app._renderUSBar({ sp500: { date: '2026-11-16', close: 7416.59, prev: 7561.58, chg_pct: -1.92 } });
        o.bar0 = { spxChg: t('usBar_spx_chg'), tag: !!document.querySelector('#usBar_spx_chg [data-intraday]') };
        // 標記內容怪(⛔ 原樣進 innerHTML / title)→ 只留 HH:MM
        app._renderUSBar({ sp500: { date: '2026-11-16', close: 7424.72, chg_pct: -1.81, intraday: '"><img src=x onerror=alert(1)>13:05' } });
        const tg = document.querySelector('#usBar_spx_chg [data-intraday]');
        o.bad = { title: tg ? tg.getAttribute('title') : null, img: !!document.querySelector('#usBar_spx_chg img'), at: app._intraAt('x'), none: app._intraAt('') };
        app._macroRiskCache = rMR; app._marketSnapshot = rMS; app.usMacroCache = rUM;
        return o;
    });
    // 🕐 V82.4.3 第二條寫美股那一排的路:refreshUSMarketBar(App 自己即時抓,經公開代理)
    //   🚨 Playwright 載入線上那份實測:代理一失敗整排被寫成 --(_renderUSBar 剛畫好的收盤與「盤中」不到 1 秒就洗掉);
    //      抓得到時,美股盤中抓到的值又照樣顯示得像收盤。
    const Q = await p4.evaluate(async () => {
        const o = {};
        const at = (nowIso, tradeIso) => app._usCashIntradayAt(Date.parse(tradeIso || nowIso), Date.parse(nowIso));
        o.t = {
            mid: at('2026-11-17T15:00:00Z'),                                  // 美東 10:00(冬令)
            grace: at('2026-11-17T21:15:00Z', '2026-11-17T21:00:00Z'),       // 16:15、最後成交 16:00 → 緩衝內
            after: at('2026-11-17T21:20:00Z', '2026-11-17T21:00:00Z'),       // 16:20 起 ⛔
            pre: at('2026-11-17T14:00:00Z'),                                  // 09:00 還沒開
            open: at('2026-11-17T14:30:00Z'),                                 // 09:30 起算
            stale: at('2026-11-17T15:00:00Z', '2026-11-16T20:59:00Z'),       // 最後成交是昨天的 = 昨天收盤
            sat: at('2026-11-21T16:00:00Z'),                                  // 週六
            dst: at('2026-07-15T13:45:00Z'),                                  // 夏令 09:45
            dstPre: at('2026-07-15T13:15:00Z'),                               // 夏令 09:15(同一天、開盤前 = 盤前那筆)
            night: at('2026-12-16T06:35:00Z', '2026-12-16T06:30:00Z'),       // 🇺🇸 V83.0.7 美東 01:35、最後成交 01:30 = 夜盤那筆
            nightPrev: at('2026-12-16T06:35:00Z', '2026-12-15T21:00:00Z'),   // 同一個時間、最後成交是 12/15 收盤 → 收盤
            none: app._usCashIntradayAt(null, Date.parse('2026-11-17T15:00:00Z')),
        };
        // 不認得 hourCycle 的引擎(退回 12 小時制)→ 晚上 9:30 ⛔ 讀成 '09:30';下午 2 點要讀成 14:00
        const RealDTF = Intl.DateTimeFormat;
        Intl.DateTimeFormat = function (loc, opt) { const x = { ...(opt || {}) }; delete x.hourCycle; x.hour12 = true; return new RealDTF(loc, x); };
        try {
            o.t12 = { eve: at('2026-11-18T02:30:00Z', '2026-11-17T21:00:00Z'), aft: at('2026-11-17T19:00:00Z'),
                      fmt: new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.parse('2026-11-18T02:30:00Z'))).some(p => p.type === 'dayPeriod') };
        } finally { Intl.DateTimeFormat = RealDTF; }
        for (const id of ['spx', 'ukoil', 'vix']) for (const suf of ['', '_chg', '_main', '_chg_main']) {
            const eid = `usBar_${id}${suf}`;
            if (!document.getElementById(eid)) { const el = document.createElement('div'); el.id = eid; document.body.appendChild(el); }
        }
        app._updateWarRoom = () => {}; app._checkMarketAlerts = () => {}; app._renderUsFutNight = () => {}; app.renderMarketBriefing = async () => {};
        const t = id => (document.getElementById(id) || {}).textContent || '';
        const tagOf = sel => { const e = document.querySelector(sel); return e ? { key: e.getAttribute('data-intraday'), title: e.getAttribute('title') } : null; };
        const NULLS = { spx: null, ndx: null, vix: null, tsm: null, dji: null, sox: null, nvda: null, aapl: null, msft: null,
                        us02y: null, ukoil: null, dxy: null, gold: null, usdjpy: null, esf: null, nqf: null, fetchedAt: 1 };
        const realFetch = app.fetchMassiveUSMarket, realAt = app._usCashIntradayAt;
        // ① 採礦檔那份(11/16 收盤)先畫好 → 即時那條全部沒抓到
        app._macroRiskCache = {};
        for (const id of ['usBar_ukoil', 'usBar_ukoil_chg']) document.getElementById(id).textContent = '';
        app._renderUSBar({ sp500: { date: '2026-11-16', close: 7416.59, prev: 7561.58, chg_pct: -1.92 } });
        app.fetchMassiveUSMarket = async () => ({ ...NULLS });
        await app.refreshUSMarketBar();
        o.fail = { spx: t('usBar_spx'), spxChg: t('usBar_spx_chg'), ukoil: t('usBar_ukoil'), snap: app._marketSnapshot && app._marketSnapshot.sp500 };
        // ② 即時那條在美東 10:00 抓到(盤中)
        const NOW = Date.parse('2026-11-17T15:00:00Z');
        app._usCashIntradayAt = (tm, now) => realAt.call(app, tm, now ?? NOW);
        app.fetchMassiveUSMarket = async () => ({ ...NULLS,
            spx: { price: 7450.4, changePercent: 0.45, time: NOW - 60e3 },
            ukoil: { price: 91.2, changePercent: -0.5, time: NOW - 60e3 },
            vix: { price: 21.5, changePercent: -6.2, time: NOW - 60e3 } });
        await app.refreshUSMarketBar();
        o.live = { spx: t('usBar_spx'), spxChg: t('usBar_spx_chg'), spxMain: t('usBar_spx_chg_main'), spxTag: tagOf('#usBar_spx_chg [data-intraday]'),
                   ukoilChg: t('usBar_ukoil_chg'), ukoilTag: !!document.querySelector('#usBar_ukoil_chg [data-intraday]'),
                   vixTag: tagOf('#usBar_vix_chg [data-intraday]'), snap: app._marketSnapshot.sp500, snapOil: app._marketSnapshot.ukoil };
        // ③ 美東 16:30(收盤後)抓到、最後成交 16:00
        const AFT = Date.parse('2026-11-17T21:30:00Z');
        app._usCashIntradayAt = (tm, now) => realAt.call(app, tm, now ?? AFT);
        app.fetchMassiveUSMarket = async () => ({ ...NULLS, spx: { price: 7460.1, changePercent: 0.59, time: Date.parse('2026-11-17T21:00:00Z') } });
        await app.refreshUSMarketBar();
        o.after = { spxChg: t('usBar_spx_chg'), spxMain: t('usBar_spx_chg_main'), tag: !!document.querySelector('#usBar_spx_chg [data-intraday]'), snap: app._marketSnapshot.sp500 };
        app._usCashIntradayAt = realAt; app.fetchMassiveUSMarket = realFetch;
        // ④ VIX 那格(_renderUSBar 走 _vixState):macro_risk 的 VIX 是盤中抓的 → 也要標
        app._macroRiskCache = { vix: 22.4, vix_chg_pct: 3.1, vix_date: '2026-11-17', vix_intraday: '10:05' };
        app._renderUSBar({});
        o.vix = { chg: t('usBar_vix_chg'), tag: tagOf('#usBar_vix_chg [data-intraday]') };
        app._macroRiskCache = { vix: 22.91, vix_chg_pct: 15.76, vix_date: '2026-11-16' };
        app._renderUSBar({});
        o.vix0 = { chg: t('usBar_vix_chg'), tag: tagOf('#usBar_vix_chg [data-intraday]') };
        return o;
    });
    await b4.close();
    ok('⑧ 🕐 macro_cache 是盤中、macro_risk 是同一天收盤 → 拿收盤(−1.92%)、intraday 空', P.a.src === 'macro_risk' && P.a.chg === -1.92 && !P.a.intraday, JSON.stringify(P.a));
    ok('⑧b ⭐ 反過來:macro_risk 是盤中、macro_cache 是同一天收盤 → 換成收盤那份(val / chg 一起換)',
       P.b.src === 'macro_cache' && P.b.val === 7416.59 && P.b.chg === -1.92 && !P.b.intraday, JSON.stringify(P.b));
    ok('⑧c 收盤那份比較舊(11/13)→ ⛔ 換,照用盤中那份、帶 intraday 出去', P.c.src === 'macro_risk' && P.c.intraday === '13:28', JSON.stringify(P.c));
    ok('⑧d 只剩盤中那份 → 照給、帶 intraday', P.d.val === 155.63 && P.d.intraday === '13:26', JSON.stringify(P.d));
    ok('⑧e 都沒標 → 照舊(intraday 空)', P.e.src === 'macro_risk' && P.e.chg === -1.92 && !P.e.intraday, JSON.stringify(P.e));
    ok('⑧f 美股那一排:標普有同一天收盤 → 顯示收盤 −1.92%、⛔ 標盤中;NVDA 只有盤中那份 → −4.43% 旁邊寫「盤中」',
       /7,416\.59/.test(P.bar.spx) && P.bar.spxChg === '-1.92%' && P.bar.spxMain === '-1.92%' && !P.bar.spxTag
       && P.bar.nvdaTag && /^-4\.43%・盤中$/.test(P.bar.nvdaChg) && P.bar.nvdaMain === '-4.43%・盤中', JSON.stringify(P.bar));
    ok('⑧g 決定性對照:沒標的收盤 → 照舊、⛔ 盤中字樣', P.bar0.spxChg === '-1.92%' && !P.bar0.tag, JSON.stringify(P.bar0));
    ok('⑧h 標記內容怪 → 只留美東 HH:MM(⛔ 原樣塞進畫面);認不出時間 → 「—」、沒標 → null',
       P.bad.title === '美東 13:05 抓的盤中價,美股還沒收盤 —— 不是收盤價' && !P.bad.img && P.bad.at === '—' && P.bad.none === null, JSON.stringify(P.bad));
    const TITLE = at => `美東 ${at} 抓的盤中價,美股還沒收盤 —— 不是收盤價`;
    ok('⑨ 🕐 即時那條「還不是收盤」(同採礦端):美東 10:00 是、16:15 緩衝內是、16:20 起不是、09:30 起算、最後成交是昨天的不是、週六不是、夏令 09:45 是、沒時間不是',
       Q.t.mid === '10:00' && Q.t.grace === '16:15' && Q.t.after === null && Q.t.open === '09:30'
       && Q.t.stale === null && Q.t.sat === null && Q.t.dst === '09:45' && Q.t.none === null, JSON.stringify(Q.t));
    ok('⑨h 🇺🇸 V83.0.7 美股 23 小時交易:同一天開盤前那筆(09:00 / 夏令 09:15)、夜盤那筆(美東 01:30)→ 都「還不是收盤」;決定性對照:同一個時間、最後成交是前一天收盤 → 收盤',
       Q.t.pre === '09:00' && Q.t.dstPre === '09:15' && Q.t.night === '01:35' && Q.t.nightPrev === null, JSON.stringify(Q.t));
    ok('⑨g 不認得 hourCycle 的引擎(退回 12 小時制):美東晚上 9:30 ⛔ 當成盤中(⛔ 讀成 09:30)、下午 2 點讀成 14:00',
       Q.t12.fmt === true && Q.t12.eve === null && Q.t12.aft === '14:00', JSON.stringify(Q.t12));
    ok('⑨b ⭐ 即時那條沒抓到(代理被擋)→ ⛔ 洗掉採礦檔那份:標普照舊 7,416.59 / −1.92%、備援那份還在;本來就空的格子才寫 --',
       /7,416\.59/.test(Q.fail.spx) && Q.fail.spxChg === '-1.92%' && Q.fail.ukoil === '--'
       && !!Q.fail.snap && Q.fail.snap.close === 7416.59 && Q.fail.snap.date === '2026-11-16', JSON.stringify(Q.fail));
    ok('⑨c ⭐ 即時那條在美股盤中抓到 → 寫「盤中」(美東 10:00)、全球頁那格也寫、VIX 也標;備援那份帶 intraday',
       Q.live.spx === '7450' && Q.live.spxChg === '+0.45%・盤中' && Q.live.spxMain === '+0.45%・盤中'
       && !!Q.live.spxTag && Q.live.spxTag.key === 'sp500' && Q.live.spxTag.title === TITLE('10:00')
       && !!Q.live.vixTag && Q.live.vixTag.key === 'vix' && !!Q.live.snap && Q.live.snap.intraday === '10:00', JSON.stringify(Q.live));
    ok('⑨d 油價幾乎 24 小時在交易 → ⛔ 標盤中(備援那份也不帶)',
       Q.live.ukoilChg === '-0.50%' && !Q.live.ukoilTag && !!Q.live.snapOil && !('intraday' in Q.live.snapOil), JSON.stringify({ c: Q.live.ukoilChg, s: Q.live.snapOil }));
    ok('⑨e 決定性對照:收盤後(美東 16:30)抓到的 → ⛔ 標盤中', Q.after.spxChg === '+0.59%' && Q.after.spxMain === '+0.59%' && !Q.after.tag
       && !!Q.after.snap && !Q.after.snap.intraday, JSON.stringify(Q.after));
    ok('⑨f VIX 那格:macro_risk 的 VIX 是盤中抓的 → 也標(V82.4.2 漏了這格);收盤的 → ⛔ 標',
       Q.vix.chg === '+3.10%・盤中' && !!Q.vix.tag && Q.vix.tag.title === TITLE('10:05') && Q.vix0.chg === '+15.76%' && !Q.vix0.tag, JSON.stringify([Q.vix, Q.vix0]));
}

// ══ 🇺🇸 V83.0.7 App 自己抓美股那條:前一個收盤從日 K 找(⛔ range=2d 的 chartPreviousClose = 前前一天)══
//   數字是 2026-12-18 macro_probe yahoo_chart 那一輪的真實回應(台積電 ADR,美東 12/17 15:10):
//   日 K 12/14 323.20、12/15 317.41、12/16 333.40、12/17 355.855;range=2d 的 chartPreviousClose = 317.41(= 前前一天)
{
    const b5 = await chromium.launch({
        executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
        args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
    });
    const p5 = await b5.newPage();
    await p5.addInitScript(() => {
        const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : (() => inst) });
        Object.defineProperty(window, 'echarts', {
            value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : () => inst) }),
            writable: true, configurable: true,
        });
    });
    await p5.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p5.waitForFunction(() => typeof app !== 'undefined' && !!app._usPrevCloseFromBars && !!app.fetchMassiveUSMarket, null, { timeout: 25000 });
    const R = await p5.evaluate(async () => {
        const o = {};
        const T = (d, hm) => Date.parse(`${d}T${hm}:00-05:00`) / 1000;   // 美東冬令
        const tsmRes = (closes, rmt) => ({ meta: { gmtoffset: -18000, regularMarketPrice: 355.855, regularMarketTime: rmt, chartPreviousClose: 324.26 },
            timestamp: ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'].map(d => T(d, '09:30')), indicators: { quote: [{ close: closes }] } });
        o.prev = app._usPrevCloseFromBars(tsmRes([323.2, 317.41, 333.4, 355.855], T('2026-12-17', '15:10')));
        o.nanTail = app._usPrevCloseFromBars(tsmRes([323.2, 317.41, 333.4, null], T('2026-12-17', '16:00')));
        o.nanPrev = app._usPrevCloseFromBars(tsmRes([323.2, 317.41, NaN, 355.855], T('2026-12-17', '15:10')));
        o.after = app._usPrevCloseFromBars(tsmRes([323.2, 317.41, 333.4, 355.855], T('2026-12-17', '16:00')));
        o.noTime = app._usPrevCloseFromBars({ meta: { gmtoffset: -18000 }, timestamp: [1], indicators: { quote: [{ close: [1] }] } });
        // 整條跑一次:fetch 換成假的(看問了哪個 range、回同一份真實形狀)
        const asked = [], realFetch = window.fetch;
        window.fetch = async (u) => {
            const url = decodeURIComponent(decodeURIComponent(String(u))); asked.push(url);   // 代理那層又包了一次
            const sym = (url.match(/chart\/([^?]+)\?/) || [])[1] || '';
            const body = sym === 'TSM' ? { chart: { result: [tsmRes([323.2, 317.41, 333.4, 355.855], T('2026-12-17', '15:10'))] } }
                : sym === 'ES=F' ? { chart: { result: [{ meta: { regularMarketPrice: 6900, chartPreviousClose: 6850, regularMarketTime: T('2026-12-17', '15:10') }, timestamp: [], indicators: { quote: [{ close: [] }] } }] } }
                : { chart: { result: [{ meta: { regularMarketPrice: 100, chartPreviousClose: 50, regularMarketTime: T('2026-12-17', '15:10'), gmtoffset: -18000 }, timestamp: [], indicators: { quote: [{ close: [] }] } }] } };
            return { ok: true, json: async () => body };
        };
        try { o.r = await app.fetchMassiveUSMarket(); } finally { window.fetch = realFetch; }
        o.rangeTsm = asked.filter(u => /chart\/TSM\?/.test(u)).map(u => (u.match(/range=(\w+)/) || [])[1]);
        o.rangeEs = asked.filter(u => /chart\/ES=F\?/.test(u)).map(u => (u.match(/range=(\w+)/) || [])[1]);
        o.any2d = asked.some(u => /range=2d/.test(u));
        o.word = [app._usPhaseWord('10:00'), app._usPhaseWord('16:15'), app._usPhaseWord('22:30'), app._usPhaseWord('09:00'), app._usPhaseWord('—'), app._usPhaseWord(null)];
        const tagN = document.createElement('div'); tagN.innerHTML = app._intraTag('tsm', '22:30');
        const tagD = document.createElement('div'); tagD.innerHTML = app._intraTag('tsm', '10:00');
        // 🇺🇸 V83.0.7 美股週末(用美東時間判;冬令 −05:00、夏令 −04:00)
        const W = iso => app._usWeekendNow(Date.parse(iso));
        o.wk = { fri1559: W('2026-12-18T15:59:00-05:00'), fri1600: W('2026-12-18T16:00:00-05:00'), sat: W('2026-12-19T12:00:00-05:00'),
                 sunNight: W('2026-12-20T21:30:00-05:00'), mon0929: W('2026-12-21T09:29:00-05:00'), mon0930: W('2026-12-21T09:30:00-05:00'),
                 tpeSat0100: W('2026-12-18T12:00:00-05:00'), summerMon: W('2026-07-13T09:00:00-04:00') };
        o.tagN = { txt: tagN.textContent, title: tagN.firstChild.getAttribute('title') };
        o.tagD = { txt: tagD.textContent, title: tagD.firstChild.getAttribute('title') };
        return o;
    });
    await b5.close();
    ok('⑩ 前一個收盤 = 最後成交那天(12/17)之前最後一根有效收盤 = 12/16 的 333.40(⛔ chartPreviousClose 324.26 / 317.41)', R.prev === 333.4, JSON.stringify(R));
    ok('⑩b 最後一根是空的(美東晚上那幾小時)→ 照樣找得到前一個收盤;前一根是 NaN → 跳過、再往前找', R.nanTail === 333.4 && R.nanPrev === 317.41, JSON.stringify([R.nanTail, R.nanPrev]));
    ok('⑩c 收盤後(16:00)同一個答案;沒有成交時間 → null(⛔ 亂猜)', R.after === 333.4 && R.noTime === null, JSON.stringify([R.after, R.noTime]));
    const tsm = R.r && R.r.tsm;
    ok('⑩d ⭐ 整條跑一次:台積電 ADR 漲跌 = 355.855 ÷ 333.40 = +6.74%(以前 range=2d 那樣算 = +12.11%)',
       tsm && Math.abs(tsm.changePercent - (355.855 / 333.4 - 1) * 100) < 1e-9 && Math.abs(tsm.changePercent - 6.735) < 0.01 && tsm.prevClose === 333.4, JSON.stringify(tsm));
    ok('⑩e 美股現貨問 range=5d、期貨照 range=1d(chartPreviousClose 就是前一個收盤)、⛔ 再出現 range=2d',
       R.rangeTsm.length && R.rangeTsm.every(x => x === '5d') && R.rangeEs.length && R.rangeEs.every(x => x === '1d') && !R.any2d, JSON.stringify([R.rangeTsm, R.rangeEs, R.any2d]));
    ok('⑩f 期貨那格照 chartPreviousClose 算(6900 ÷ 6850 = +0.73%)', R.r && R.r.esf && Math.abs(R.r.esf.changePercent - (6900 / 6850 - 1) * 100) < 1e-9, JSON.stringify(R.r && R.r.esf));
    ok('⑩g 美股現貨日 K 是空的 → ⛔ 退回 chartPreviousClose 硬算(那是 5 天前)→ 不給漲跌', R.r && R.r.spx && R.r.spx.changePercent === null && R.r.spx.price === 100, JSON.stringify(R.r && R.r.spx));
    ok('⑩h 小字:09:30~16:20 寫盤中、夜盤 / 盤前寫夜盤、認不出時間照舊寫盤中', JSON.stringify(R.word) === JSON.stringify(['盤中', '盤中', '夜盤', '夜盤', '盤中', '盤中']), JSON.stringify(R.word));
    const wk = R.wk || {};
    ok('⑩j 美股週末(美東):週五 15:59 還沒、16:00 起是;週六是;週日晚上(夜盤在跑)照樣是;週一 09:29 是、09:30 起不是',
       !wk.fri1559.closed && wk.fri1600.closed && wk.sat.closed && wk.sunNight.closed && wk.mon0929.closed && !wk.mon0930.closed, JSON.stringify(wk));
    ok('⑩k 正規盤開盤的台北時間:冬天 22:30、夏天 21:30(⛔ 寫死 21:30)', wk.fri1600.openTpe === '22:30' && wk.summerMon.closed && wk.summerMon.openTpe === '21:30', JSON.stringify([wk.fri1600, wk.summerMon]));
    ok('⑩l 決定性對照:台北週六凌晨 1 點 = 美東週五中午、美股還在交易 → ⛔ 算週末(舊規則用手機時間會算)', !wk.tpeSat0100.closed, JSON.stringify(wk.tpeSat0100));
    ok('⑩m 盤前卡那句寫正規盤幾點開、白天的美股夜盤不看;🌙 小標改「美股週末」(⛔「美股休市」:週一白天有夜盤)',
       SRC.includes('正規盤週一台灣晚上 ${_usWk.openTpe} 才開,白天的美股夜盤成交很少、這裡不看') && SRC.includes('>🌙美股週末</span>') && !SRC.includes('>🌙美股休市</span>')
       && !SRC.includes('今天美股台灣晚間才開'));
    ok('⑩i 夜盤那種的小標寫「・夜盤」、提示寫「夜盤 / 盤前成交價」;盤中那種一個字沒變',
       R.tagN.txt === '・夜盤' && /夜盤 \/ 盤前成交價/.test(R.tagN.title) && R.tagD.txt === '・盤中' && R.tagD.title === '美東 10:00 抓的盤中價,美股還沒收盤 —— 不是收盤價', JSON.stringify([R.tagN, R.tagD]));
}

console.log(fails ? `❌ ${fails} 條失敗` : '✅ VIXSRC_PASS(全部通過)');
process.exit(fails ? 1 : 0);

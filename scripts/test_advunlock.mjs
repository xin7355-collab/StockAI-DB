#!/usr/bin/env node
/**
 * 🔓📰 V78.4.2 散戶 App「進階功能」統一收納 + 觸發式專欄 守門
 *   使用者:「我要新增到散戶 app,在設定裡跟按 5 下一樣設定開啟;爾後這種有價值的統一都放那裡,
 *            放進去也要排序或設計好,不要盲目一直新增功能」
 *   ① 沒解鎖:`_deckShow().col` 一定 false、設定沒有 🔓 進階功能區、一般勾選清單也⛔ 不出現 unlock 項、決策台那一區是空的
 *   ② 解鎖後:🔓 進階功能區出現,順序 == `_DECK_SECTIONS` 登記表順序(⛔ 不照新增時間);一般勾選清單仍⛔ 不出現
 *   ③ 觸發判斷(`_colTrigEval` 直接餵合成資料,每一條都有「成立 / 不成立」決定性對照):
 *      鎖漲停(庫存 / 自選分開)・ETF 不判 K 線・K 線日期追不上大盤 ⛔ 不判・帳面 +20%・除息 7 天內・
 *      大盤剛轉空頭(長期空頭⛔ 不算剛轉)・結算日・休市前最後一個交易日・休市後第一天・週末⛔ 不判日子
 *   ④ 分組排序:庫存 > 自選 > 大盤 > 日子;同一篇只列一次
 *   ⑤ 畫面⛔ 研究字樣(跟 test_retail_clean 同一份清單)、今天沒碰到整區不畫
 *   ⑥ 每個條件 id 在 `_colTrigEval` 裡都有判斷(⛔ 登記了卻沒人判 = 永遠不會跳)
 *   ⑧ V78.4.3 個股總覽那一格:同一個開關、正在看的那檔用「🔎 這一檔」、大盤/日子收摺疊、切股不殘留、決策台行為不變
 * 注入(逐一確認會紅):INJECT=nounlock / stale / noetf / noview / ovnogate
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { badOf } from './lib_retailbad.mjs';
import { H2_IN, H2_OUT } from './mops_size_probe.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIG = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
let SRC = ORIG;
const INJ = process.env.INJECT || '';
if (INJ === 'nounlock') SRC = SRC.replace('(c.unlock && !unl)', '(false)');
if (INJ === 'stale') SRC = SRC.replace('iso(b[b.length - 1].date) < lastD) continue;', 'false) continue;');
if (INJ === 'noetf') SRC = SRC.replace('if (etf || !Array.isArray(b)', 'if (!Array.isArray(b)');
if (INJ === 'noview') SRC = SRC.replace('view: new Set([sym]), ', '');
if (INJ === 'ovnogate') SRC = SRC.replace("if (!sym || !on() || (this._isIndexSym", "if (!sym || (this._isIndexSym").replace("if (String(this.currentSymbolId) !== sym || !on()) return", "if (String(this.currentSymbolId) !== sym) return").replace("const xh = S.cross ? this._crossHtml(", "const xh = true ? this._crossHtml(").replace("(S.col ? this._deckColHtml(G, { fold: F, attr: 'data-ovcol'", "(true ? this._deckColHtml(G, { fold: F, attr: 'data-ovcol'");   // ⚠️ 開關分三道(進門 / 回來 / 每一塊),全拿掉才算沒守門   // ⚠️ 兩道都要拿掉(只拿一道,另一道會救活)
if (INJ && SRC === ORIG) { console.log('❌ 注入沒有注進去'); process.exit(1); }
const TMP = path.join(ROOT, '.test_advunlock.html');
fs.writeFileSync(TMP, SRC);
const fails = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 300)}`); if (!c) fails.push(n); };

let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
const _exec = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(_exec) ? { executablePath: _exec } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
const errs = [];
const open = async (unlock) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    page.on('pageerror', e => errs.push(e.message));
    await page.addInitScript(u => { try { const s = JSON.parse(localStorage.getItem('proTerminalSettings') || '{}'); s.stratUnlock = u; s.strategy = 'gene'; localStorage.setItem('proTerminalSettings', JSON.stringify(s)); } catch (_) {} }, unlock);
    await page.goto('file://' + TMP, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof app !== 'undefined' && typeof app._colTrigEval === 'function', null, { timeout: 60000 });
    return page;
};
const ui = page => page.evaluate(async () => {
    app._renderStratBox(); app._renderDeckShowList();
    const sb = document.getElementById('stratBox'), dl = document.getElementById('deckShowList');
    // 決策台那一區:直接用合成的「碰到」去畫,看沒解鎖時會不會被藏
    app._colTrigCache = { at: Date.now(), groups: app._colTrigGroups([{ id: 'settle', why: '今天是台指期結算日', sym: null }]) };
    await app._renderDeckCol();
    return {
        col: app._deckShow().col,
        adv: !!(sb && sb.querySelector('[data-advbox]')),
        advKeys: sb ? [...sb.querySelectorAll('[data-advk]')].map(e => e.dataset.advk) : [],
        regKeys: app._DECK_SECTIONS.filter(c => c.unlock && (!c.st || c.st === app._strat())).map(c => c.k),   // 📚 V79.2.6 綁策略的那項只在選那套時列
        listUnlock: dl ? [...dl.querySelectorAll('[data-deckshowk]')].map(e => e.dataset.deckshowk).filter(k => (app._DECK_SECTIONS.find(c => c.k === k) || {}).unlock) : ['no-list'],
        deckCol: (document.getElementById('deckCol') || {}).innerHTML || '',
    };
});

// ① 沒解鎖
{
    const p = await open(false);
    const r = await ui(p);
    ok('① 沒解鎖:進階功能全部關、設定看不到 🔓 區、決策台那一區是空的', r.col === false && !r.adv && !r.listUnlock.length && r.deckCol === '', JSON.stringify(r).slice(0, 300));
    // ⑧a 沒解鎖:個股總覽那一格也一定是空的(⛔ 合成一個一定會碰到的狀況也不可以出現)
    const ov = await p.evaluate(async () => {
        app._colTrigCache = { at: Date.now(), hits: [], groups: app._colTrigGroups([{ id: 'settle', why: 'x', sym: null }]), ctx: { tw: [], div: null } };
        app.currentSymbolId = '2454'; app.rawDailyData = [];
        await app._renderOvCol('2454');
        const b = document.getElementById('ovColBox'); return [b.innerHTML, b.classList.contains('hidden')];
    });
    ok('⑧a 沒解鎖:個股總覽「這一檔的專欄」是空的', ov[0] === '' && ov[1] === true, JSON.stringify(ov).slice(0, 200));
    await p.close();
}
// ② 解鎖
const page = await open(true);
{
    const r = await ui(page);
    ok('② 解鎖後:🔓 進階功能區出現、順序 == 登記表、一般勾選清單⛔ 不出現', r.col === true && r.adv && JSON.stringify(r.advKeys) === JSON.stringify(r.regKeys) && !r.listUnlock.length, JSON.stringify(r).slice(0, 300));
    ok('②b 解鎖後決策台那一區有畫出來(合成一個結算日)', /data-deckcol="1"/.test(r.deckCol) && /data-colhit="calendar-filter"/.test(r.deckCol), r.deckCol.slice(0, 200));
}
// ⑧ 個股總覽那一格(V78.4.3,使用者:「個股總覽把今天碰到的專欄也加進來,一樣要有設定才看的到」)
{
    const O = await page.evaluate(async () => {
        const iso = d => d.toISOString().slice(0, 10);
        const mkK = (n, endIso, f) => { const out = []; const e = new Date(endIso + 'T00:00:00Z'); let d = new Date(e); d.setUTCDate(d.getUTCDate() - n * 2); let c = 100; while (out.length < n) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w === 0 || w === 6) continue; out.push({ date: iso(d), open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 }); } out[out.length - 1].date = endIso; if (f) f(out); return out; };
        const lock = k => { const n = k.length, p = k[n - 2].close; Object.assign(k[n - 1], { open: p, close: +(p * 1.1).toFixed(2), high: +(p * 1.1).toFixed(2), low: p }); };
        const tw = mkK(120, '2026-10-16'), kLock = mkK(80, '2026-10-16', lock), kFlat = mkK(80, '2026-10-16');
        const box = document.getElementById('ovColBox');
        const settleG = app._colTrigGroups([{ id: 'settle', why: '今天是台指期結算日', sym: null }]);
        const setCache = () => { app._colTrigCache = { at: Date.now(), hits: [], groups: settleG, ctx: { tw, div: null } }; };
        const inv0 = app._getInventory;
        const o = {};
        // 正在看、沒在庫存、鎖漲停 → lu_fav 那篇,scope 🔎 這一檔;大盤/日子收進摺疊
        setCache(); app._getInventory = () => []; app.currentSymbolId = '2454'; app.rawDailyData = kLock;
        await app._renderOvCol('2454');
        o.view = { html: box.innerHTML, hidden: box.classList.contains('hidden') };
        // 同一檔放進庫存 → lu_held 那篇
        setCache(); app._getInventory = () => [{ symbol: '2454', shares: 1, cost: 0 }];
        await app._renderOvCol('2454');
        o.held = box.innerHTML;
        // 沒鎖漲停、也沒有大盤/日子 → 整格藏起來
        app._colTrigCache = { at: Date.now(), hits: [], groups: [], ctx: { tw, div: null } }; app._getInventory = () => []; app.rawDailyData = kFlat;
        await app._renderOvCol('2454');
        o.none = [box.innerHTML, box.classList.contains('hidden')];
        // 設定裡把 col 關掉 → 空
        setCache(); app.rawDailyData = kLock; app.settings.deckShow = Object.assign({}, app.settings.deckShow || {}, { col: false, cross: false });   // 🔀 V81.0.0 交叉提醒也畫在這一格 → 兩個都關才空
        await app._renderOvCol('2454');
        o.off = [box.innerHTML, box.classList.contains('hidden')];
        app.settings.deckShow.col = true; app.settings.deckShow.cross = true;
        // 等資料時切到別檔 → ⛔ 不可把上一檔的寫上去
        box.innerHTML = ''; setCache();
        const pr = app._renderOvCol('2454'); app.currentSymbolId = '9999'; await pr;
        o.switched = box.innerHTML;
        app.currentSymbolId = '2454';
        // 決策台(不傳 view)行為不變:同一份 K 線放在「自選」仍是 lu_fav、scope = fav
        o.deck = app._colTrigEval({ tw, today: { tdy: '2026-10-19', wk: 1, weekday: true }, held: new Map(), bars: new Map([['2454', kLock]]), fav: ['2454'], div: null, events: [], floor: null }).map(h => h.id + ':' + h.sc);
        app._getInventory = inv0;
        return o;
    });
    ok('⑧b 解鎖 + 正在看的那檔鎖漲停 → 「🔎 這一檔」+ lu-nextday 那篇', /data-ovcol=/.test(O.view.html) && /data-colhit="lu-nextday"[^>]*data-colsc="view"/.test(O.view.html) && /這一檔/.test(O.view.html) && !O.view.hidden, O.view.html.slice(0, 300));
    ok('⑧c 大盤 / 日子收進摺疊(⛔ 不佔第一眼)', /data-colfold="1"/.test(O.view.html) && /calendar-filter/.test(O.view.html.split('data-colfold')[1] || ''), O.view.html.slice(-300));
    ok('⑧d 同一檔在庫存 → limitup-hold(👜 你的庫存)', /data-colhit="limitup-hold"[^>]*data-colsc="held"/.test(O.held) && !/lu-nextday/.test(O.held), O.held.slice(0, 300));
    ok('⑧e 什麼都沒碰到 → 整格藏起來', O.none[0] === '' && O.none[1] === true, JSON.stringify(O.none).slice(0, 200));
    ok('⑧f 設定裡把專欄(與交叉提醒)關掉 → 總覽那格也空', O.off[0] === '' && O.off[1] === true, JSON.stringify(O.off).slice(0, 200));
    ok('⑧g 等資料時切到別檔 → ⛔ 不寫上一檔的', O.switched === '', O.switched.slice(0, 200));
    ok('⑧h 決策台(不傳 view)行為不變:自選鎖漲停仍是 lu_fav / fav', JSON.stringify(O.deck) === JSON.stringify(['lu_fav:fav']), JSON.stringify(O.deck));
}
// ③ 觸發判斷
const T = await page.evaluate(() => {
    const iso = d => d.toISOString().slice(0, 10);
    const mkK = (n, endIso, f) => { const out = []; const e = new Date(endIso + 'T00:00:00Z'); let d = new Date(e); d.setUTCDate(d.getUTCDate() - n * 2); let c = 100; while (out.length < n) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w === 0 || w === 6) continue; out.push({ date: iso(d), open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 }); } out[out.length - 1].date = endIso; if (f) f(out); return out; };
    const lock = k => { const n = k.length, p = k[n - 2].close; Object.assign(k[n - 1], { open: p, close: +(p * 1.1).toFixed(2), high: +(p * 1.1).toFixed(2), low: p }); };
    const tw = mkK(120, '2026-10-16');
    const today = { tdy: '2026-10-19', wk: 1, weekday: true };   // 一般週一(⛔ 不是結算日 / 不是營收日)
    const run = (o) => app._colTrigEval(Object.assign({ tw, today, held: new Map(), bars: new Map(), fav: [], div: null, events: [], floor: null }, o));
    const ids = h => h.map(x => x.id + (x.sym ? ':' + x.sym : '')).sort();
    const R = {};
    const kLock = mkK(80, '2026-10-16', lock), kFlat = mkK(80, '2026-10-16'), kOld = mkK(80, '2026-10-09', lock);
    R.luHeld = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kLock]]) }));
    R.luHeldNo = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) }));
    R.luFav = ids(run({ bars: new Map([['2454', kLock]]), fav: ['2454'] }));
    // 🟥🔓 V79.2.2 盤中碰到漲停、收盤沒鎖 → lu_touch(收盤後才判;盤中 ⛔ 不判)
    const touch = k => { const n = k.length, p = k[n - 2].close; Object.assign(k[n - 1], { open: p, high: app._floorTick(p * 1.1), close: +(p * 1.07).toFixed(2), low: p }); };
    const kTouch = mkK(80, '2026-10-16', touch), mo = app.isMarketOpen;
    app.isMarketOpen = () => false;
    R.luTouch = ids(run({ bars: new Map([['2454', kTouch]]), fav: ['2454'] }));
    R.luTouchLock = ids(run({ bars: new Map([['2454', kLock]]), fav: ['2454'] }));
    R.luTouchHeld = ids(run({ held: new Map([['2454', { cost: 0 }]]), bars: new Map([['2454', kTouch]]) }));
    R.luTouchHeldSc = run({ held: new Map([['2454', { cost: 0 }]]), bars: new Map([['2454', kTouch]]) }).filter(x => x.id === 'lu_touch').map(x => x.sc).join(',');
    app.isMarketOpen = () => true;
    R.luTouchLive = ids(run({ bars: new Map([['2454', kTouch]]), fav: ['2454'] }));
    // 📅 V79.2.3 收盤後今天那根日 K 還沒採礦 → 用富果報價補(_colTodayBar)
    {
        const ac = app._afterCloseNow, gt = app.getTodayStr, fc = app._fugleCache;
        const base = mkK(40, '2026-10-16'), q = { price: 349, open: 321, high: 350.5, low: 320, volume: 161420, date: '2026/10/19' };
        app.getTodayStr = () => '2026/10/19';
        const tb = (open, after, qq, rows) => { app.isMarketOpen = () => open; app._afterCloseNow = () => after; app._fugleCache = qq ? { '1303': { data: qq, ts: 0 } } : {}; const r = app._colTodayBar('1303', rows || base); return r.length - (rows || base).length + ':' + (r[r.length - 1].high); };
        R.tbOk = tb(false, true, q);
        R.tbOpen = tb(true, true, q);
        R.tbPre = tb(false, false, q);
        R.tbYday = tb(false, true, Object.assign({}, q, { date: '2026/10/16' }));
        R.tbVol0 = tb(false, true, Object.assign({}, q, { volume: 0 }));
        R.tbHas = tb(false, true, q, base.concat([{ date: '2026-10-19', open: 1, high: 1, low: 1, close: 1, volume: 1 }]));
        R.tbNoQ = tb(false, true, null);
        app._afterCloseNow = ac; app.getTodayStr = gt; app._fugleCache = fc;
    }
    app.isMarketOpen = mo;
    R.etf = ids(run({ held: new Map([['0050', { cost: 0 }]]), bars: new Map([['0050', kLock]]) }));
    R.stale = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kOld]]) }));
    R.gain = ids(run({ held: new Map([['2330', { cost: 80 }]]), bars: new Map([['2330', kFlat]]) }));
    R.gainNo = ids(run({ held: new Map([['2330', { cost: 90 }]]), bars: new Map([['2330', kFlat]]) }));
    // 💭 V82.5.3 手上的收盤鎖跌停 → ld_held(收盤 = 最低、跌 10%);沒鎖 / 自選鎖跌停 → 沒有
    const lockDn = k => { const n = k.length, p = k[n - 2].close; Object.assign(k[n - 1], { open: p, high: p, close: +(p * 0.9).toFixed(2), low: +(p * 0.9).toFixed(2) }); };
    const kLd = mkK(80, '2026-10-16', lockDn);
    R.ldHeld = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kLd]]) }));
    R.ldHeldNo = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) }));
    R.ldFav = ids(run({ bars: new Map([['2454', kLd]]), fav: ['2454'] }));
    // 💭 V82.5.3 你點的心情 → feel_xxx(只有 ctx.feel 有給才有;「不知道」沒有專欄)
    R.feel = ['fear', 'fomo', 'back', 'lock', 'avg', 'idk'].map(f => ids(run({ feel: f })).filter(x => x.startsWith('feel_')));
    R.feelNo = ids(run({})).filter(x => x.startsWith('feel_'));
    R.div = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]), div: { d: { 2330: { up: [['2026-10-23', 1]] } } } }));
    R.divNo = ids(run({ held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]), div: { d: { 2330: { up: [['2026-11-03', 1]] } } } }));
    // 📞 V79.8.3 cc_soon:接下來 5 個交易日內有法說會(走 _findEarningsEvent,延期照新日期)—— 一覽表 / 今天都從 ctx 來(⛔ 讀全域 / 真的時鐘),行事曆清空(⛔ 被真資料救活)
    { const ccS = app._confcallCache, mr = app._macroRiskCache, ue = app._upcomingMacroEvents, tdu = app._tradingDaysUntil;
      app._macroRiskCache = { upcoming_macro_events: [] }; app._upcomingMacroEvents = [];
      const H = { held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) };
      R.cc = ids(run({ ...H, cc: { upcoming: [{ s: '2330', d: '2026-10-22', t: '14:00' }], recent: [] } }));
      R.ccFar = ids(run({ ...H, cc: { upcoming: [{ s: '2330', d: '2026-11-20' }], recent: [] } }));
      R.ccOther = ids(run({ ...H, cc: { upcoming: [{ s: '2317', d: '2026-10-22' }], recent: [] } }));
      R.ccMv = run({ ...H, cc: { upcoming: [{ s: '2330', d: '2026-10-14', mv: '2026-10-23', mvc: 1 }], recent: [] } }).filter(h => h.id === 'cc_soon').map(h => h.why);
      R.ccFav = run({ bars: new Map([['2454', kFlat]]), fav: ['2454'], cc: { upcoming: [{ s: '2454', d: '2026-10-22' }], recent: [] } }).filter(h => h.id === 'cc_soon').map(h => h.sc);
      // 決定性對照:ctx 沒給 cc → 不判(⛔ 讀全域那份 —— 把全域那份塞一筆 2330 三天後也不可以亮)
      app._confcallCache = { upcoming: [{ s: '2330', d: '2026-10-22' }], recent: [] }; R.ccNoCtx = ids(run(H));
      // 「今天」從 ctx 來:同一份清單、今天改成 10/12 → 10/22 是 8 個交易日後 → 不亮
      R.ccToday = ids(run({ ...H, today: { tdy: '2026-10-12', wk: 1, weekday: true }, cc: { upcoming: [{ s: '2330', d: '2026-10-22' }], recent: [] } }));
      app._confcallCache = ccS; app._macroRiskCache = mr; app._upcomingMacroEvents = ue; app._tradingDaysUntil = tdu; }
    // 📢 V82.2.9 mops_avoid:庫存 / 正在看的這一檔,最近 5 個交易日公告「減資彌補虧損 / 庫藏股買完」(類別是採礦端算好的)
    { const H = { held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) };
      const isoD = r => String(r.date).replace(/\//g, '-').slice(0, 10), d5 = isoD(tw[tw.length - 5]), d6 = isoD(tw[tw.length - 6]);   // 邊界:第 5 個交易日算、第 6 個不算
      const M = rows => ({ cols: ['s', 'n', 'd', 't', 'sub', 'mk', 'cat'], avoid: { cap_red_loss: '減資彌補虧損', buyback_end: '庫藏股買完 / 期滿 / 註銷' }, rows });
      R.mops = ids(run({ ...H, mops: M([['2330', '台積電', d5, '15:00:00', '公告本公司董事會決議減資彌補虧損', 'sii', 'cap_red_loss']]) }));
      R.mopsWhy = run({ ...H, mops: M([['2330', '台積電', d5, '15:00:00', '公告本公司董事會決議減資彌補虧損', 'sii', 'cap_red_loss']]) }).filter(h => h.id === 'mops_avoid').map(h => h.why); R.mopsD5 = app._dW(d5);
      R.mopsOld = ids(run({ ...H, mops: M([['2330', '台積電', d6, '15:00:00', '公告本公司董事會決議減資彌補虧損', 'sii', 'cap_red_loss']]) }));
      R.mopsOther = ids(run({ ...H, mops: M([['2330', '台積電', d5, '15:00:00', '公告本公司董事會通過合併財務報告', 'sii', 'finrep']]) }));
      R.mopsFav = ids(run({ bars: new Map([['2454', kFlat]]), fav: ['2454'], mops: M([['2454', '聯發科', d5, '15:00:00', '公告庫藏股買回期滿', 'sii', 'buyback_end']]) }));
      R.mopsNoCtx = ids(run(H));
      R.mopsEtf = ids(run({ held: new Map([['0050', { cost: 0 }]]), bars: new Map([['0050', kFlat]]), mops: M([['0050', '元大台灣50', d5, '15:00:00', '公告減資彌補虧損', 'sii', 'cap_red_loss']]) })); }
    // 🏛️ V82.7.7 mops_big:庫存 / 正在看的這一檔,最近 5 個交易日公告「訂單」或公司自己的「現金增資 / 私募」(大小類是採礦端算好的 kind)
    { const H = { held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) };
      const isoD = r => String(r.date).replace(/\//g, '-').slice(0, 10), d5 = isoD(tw[tw.length - 5]), d6 = isoD(tw[tw.length - 6]);
      const M = rows => ({ cols: ['s', 'n', 'd', 't', 'sub', 'mk', 'cat', 'kind'], avoid: {}, rows });
      const one = (d, sub, kind, s = '2330') => M([[s, '台積電', d, '15:00:00', sub, 'sii', 'other', kind]]);
      R.bigOrd = ids(run({ ...H, mops: one(d5, '公告本公司取得美國客戶設備訂單', '訂單') }));
      R.bigOrdWhy = run({ ...H, mops: one(d5, '公告本公司取得美國客戶設備訂單', '訂單') }).filter(h => h.id === 'mops_big').map(h => h.why); R.bigD5 = app._dW(d5);
      R.bigCash = ids(run({ ...H, mops: one(d5, '公告本公司董事會決議辦理現金增資發行新股', '增資') }));
      R.bigPriv = ids(run({ ...H, mops: one(d5, '公告本公司董事會決議辦理私募普通股', '增資') }));
      R.bigOld = ids(run({ ...H, mops: one(d6, '公告本公司取得美國客戶設備訂單', '訂單') }));
      R.bigDiv = ids(run({ ...H, mops: one(d5, '公告本公司盈餘轉增資發行新股', '增資') }));
      R.bigSub = ids(run({ ...H, mops: one(d5, '代子公司公告董事會決議辦理現金增資', '增資') }));
      R.bigInv = ids(run({ ...H, mops: one(d5, '公告本公司擬參與元隆電子股份有限公司私募普通股事宜', '增資') }));
      R.bigOther = ids(run({ ...H, mops: one(d5, '公告本公司取得機器設備', '取得') }));
      R.bigFav = ids(run({ bars: new Map([['2454', kFlat]]), fav: ['2454'], mops: one(d5, '公告本公司取得訂單', '訂單', '2454') }));
      R.bigNoCtx = ids(run(H));
      R.bigEtf = ids(run({ held: new Map([['0050', { cost: 0 }]]), bars: new Map([['0050', kFlat]]), mops: one(d5, '公告取得訂單', '訂單', '0050') }));
      R.h2In = app._MOPS_H2_IN.source; R.h2Out = app._MOPS_H2_OUT.source; }
    // 📉 V82.3.1 rev_decline:庫存 / 正在看的這一檔,月營收「近 3 個月比去年同期少、而且比上個月算的那段更差」(fund_yoy_gm 的 mrh 16 個月)
    { const H = { held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) };
      const mk16 = (end, tail) => { const out = []; let [y, m] = end.split('-').map(Number); const n = 12 + tail.length; for (let k = n - 1; k >= 0; k--) { let mm = m - k, yy = y; while (mm < 1) { mm += 12; yy--; } out.push([`${yy}-${String(mm).padStart(2, '0')}`, k < tail.length ? tail[tail.length - 1 - k] : 100]); } return out; };
      const dn = mk16('2026-09', [95, 90, 85, 80]), upx = mk16('2026-09', [105, 110, 115, 120]);   // 今天 10/19 → 該有 9 月
      R.revDec = ids(run({ ...H, fy: { 2330: { mrh: dn } } }));
      R.revDecWhy = run({ ...H, fy: { 2330: { mrh: dn } } }).filter(h => h.id === 'rev_decline').map(h => h.why);
      R.revDecUp = ids(run({ ...H, fy: { 2330: { mrh: upx } } }));
      R.revDecOld = ids(run({ ...H, fy: { 2330: { mrh: mk16('2026-08', [95, 90, 85, 80]) } } }));   // 最新只到 8 月(過期)→ ⛔ 判
      R.revDecShort = ids(run({ ...H, fy: { 2330: { mrh: dn.slice(-12) } } }));                     // 只有 12 個月 → 算不出來
      R.revDecFav = ids(run({ bars: new Map([['2454', kFlat]]), fav: ['2454'], fy: { 2454: { mrh: dn } } }));
      R.revDecNoCtx = ids(run(H));
      R.revDecEtf = ids(run({ held: new Map([['0050', { cost: 0 }]]), bars: new Map([['0050', kFlat]]), fy: { '0050': { mrh: dn } } })); }
    // 🧾 V82.3.2 insider_sell:庫存 / 正在看的這一檔,最近 5 個交易日董監 / 大股東申報「在市場上賣」(類別是採礦端算好的)
    { const H = { held: new Map([['2330', { cost: 0 }]]), bars: new Map([['2330', kFlat]]) };
      const isoD = r => String(r.date).replace(/\//g, '-').slice(0, 10), d5 = isoD(tw[tw.length - 5]), d6 = isoD(tw[tw.length - 6]);
      const I = rows => ({ cols: ['s', 'n', 'd', 'role', 'rc', 'method', 'mc', 'sh', 'chg', 'mk'], rows });
      const row = (s, d, role, rc, method, mc) => [s, 'x', d, role, rc, method, mc, 1621000, '', 'sii'];
      R.ins = ids(run({ ...H, ins: I([row('2330', d5, '董事本人', 'dir', '一般交易(每日得轉讓股數限制)', 'mkt')]) }));
      R.insWhy = run({ ...H, ins: I([row('2330', d5, '董事本人', 'dir', '一般交易(每日得轉讓股數限制)', 'mkt')]) }).filter(h => h.id === 'insider_sell').map(h => h.why); R.insD5 = app._dW(d5);
      R.insBig = ids(run({ ...H, ins: I([row('2330', d5, '大股東本人', 'big', '鉅額逐筆交易', 'mkt')]) }));
      R.insOld = ids(run({ ...H, ins: I([row('2330', d6, '董事本人', 'dir', '一般交易(每日得轉讓股數限制)', 'mkt')]) }));
      R.insMgr = ids(run({ ...H, ins: I([row('2330', d5, '經理人本人', 'mgr', '一般交易(每日得轉讓股數限制)', 'mkt')]) }));
      R.insGift = ids(run({ ...H, ins: I([row('2330', d5, '大股東本人', 'big', '信託', 'gift')]) }));
      R.insFav = ids(run({ bars: new Map([['2454', kFlat]]), fav: ['2454'], ins: I([row('2454', d5, '董事本人', 'dir', '一般交易(每日得轉讓股數限制)', 'mkt')]) }));
      R.insNoCtx = ids(run(H));
      R.insEtf = ids(run({ held: new Map([['0050', { cost: 0 }]]), bars: new Map([['0050', kFlat]]), ins: I([row('0050', d5, '董事本人', 'dir', '一般交易(每日得轉讓股數限制)', 'mkt')]) })); }
    // 大盤:先漲後急跌 → 剛轉空頭;一路跌 → 早就是空頭(⛔ 不算剛轉)
    const up = mkK(120, '2026-10-16'); up.forEach((r, i) => { const c = i < 110 ? 100 + i : 210 - (i - 109) * 12; Object.assign(r, { open: c, high: c, low: c, close: c }); });
    const dn = mkK(120, '2026-10-16'); dn.forEach((r, i) => { const c = 300 - i; Object.assign(r, { open: c, high: c, low: c, close: c }); });
    R.bearFlip = ids(run({ tw: up }));
    R.bearLong = ids(run({ tw: dn }));
    R.settle = ids(run({ today: { tdy: '2026-10-21', wk: 3, weekday: true } }));
    R.settleNo = ids(run({ today: { tdy: '2026-10-14', wk: 3, weekday: true } }));
    const ev = [{ date: '2026-10-23', event: '🏮 測試假日 (台股休市,連假前後流動性低)' }];
    R.pre = ids(run({ today: { tdy: '2026-10-22', wk: 4, weekday: true }, events: ev }));
    R.preNo = ids(run({ today: { tdy: '2026-10-20', wk: 2, weekday: true }, events: ev }));
    R.weekend = ids(run({ today: { tdy: '2026-10-21', wk: 6, weekday: false } }));
    // 🌅 V79.3.1 盤前分數 ≤20 → premkt_low;21 分 / 沒算過 / 週末 → 沒有
    R.pm = ids(run({ premkt: { sPct: 0 } }));
    R.pmNo = ids(run({ premkt: { sPct: 21 } }));
    R.pmNull = ids(run({ premkt: null }));
    R.pmWk = ids(run({ premkt: { sPct: 5 }, today: { tdy: '2026-10-24', wk: 6, weekday: false } }));
    // 📉 V79.3.2 加權最新收盤跌 ≥3% → idx_drop3;跌 2% → 沒有
    { const mk = r => { const t = mkK(120, '2026-10-16'); const n = t.length; Object.assign(t[n - 1], { close: +(t[n - 2].close * (1 + r)).toFixed(2) }); return t; };
      R.d3 = ids(run({ tw: mk(-0.035) })); R.d3No = ids(run({ tw: mk(-0.02) }));
      // 🔀 V81.0.0 跌 2~3% → idx_drop2(3% 以上只算 idx_drop3)・星期五跌 ≥2% → fri_drop(10/16 是星期五;10/15 星期四 → 沒有)・漲 ≥2% → idx_up2
      const mk2 = (r, end) => { const t = mkK(120, end); const n = t.length; Object.assign(t[n - 1], { close: +(t[n - 2].close * (1 + r)).toFixed(2) }); return t; };
      R.d2 = ids(run({ tw: mk2(-0.025, '2026-10-15') })); R.d2No = ids(run({ tw: mk2(-0.015, '2026-10-15') }));
      R.fri = ids(run({ tw: mk2(-0.025, '2026-10-16') })); R.friNo = ids(run({ tw: mk2(-0.025, '2026-10-15') }));
      R.up2 = ids(run({ tw: mk2(0.025, '2026-10-15') })); R.up2No = ids(run({ tw: mk2(0.015, '2026-10-15') })); }
    // 🛑 V79.3.6 外資台指期「急遽加空」(_fiFutState danger)→ fifut_cut;「空單近期最重」(warn)/ 沒資料 → 沒有
    R.ff = ids(run({ fifut: { level: 'danger', chg5: -10481, net: -93675 } }));
    R.ffNo = ids(run({ fifut: { level: 'warn', chg5: -2000, net: -93675 } }));
    R.ffNull = ids(run({ fifut: null }));
    // 🏧 V80.2.1 外資提款機:現貨賣超 / 台幣一天貶超過 _FI_OUT → fi_out;沒超過 / 資料比大盤最新收盤舊 / null(⛔ 當 0)→ 沒有
    { const FO = app._FI_OUT || {}, s0 = +FO.spot, t0 = +FO.twd;
      R.foOk = Number.isFinite(s0) && s0 < 0 && Number.isFinite(t0) && t0 > 0;
      R.fo = ids(run({ fiout: { spot: s0 - 100, spotD: '20261016', twd: 0, twdD: '2026-10-16' } }));
      R.foT = ids(run({ fiout: { spot: s0 + 400, spotD: '20261016', twd: t0 + 0.3, twdD: '2026-10-16' } }));
      R.foNo = ids(run({ fiout: { spot: s0 + 100, spotD: '20261016', twd: t0 - 0.1, twdD: '2026-10-16' } }));
      R.foOld = ids(run({ fiout: { spot: s0 - 100, spotD: '20261015', twd: t0 + 0.3, twdD: '2026-10-15' } }));
      R.foNull = ids(run({ fiout: { spot: null, spotD: '20261016', twd: null, twdD: '2026-10-16' } }));
      R.foNone = ids(run({ fiout: null }));
      const h = run({ fiout: { spot: s0 - 100, spotD: '20261016', twd: t0 + 0.3, twdD: '2026-10-16' } }).find(x => x.id === 'fi_out');
      R.foWhy = h ? h.why : ''; }
    // ₿ V82.6.7 比特幣一天漲跌 ≥ _BTC_BIG(5%,跟全球大玩家卡同一個值)→ btc_big;4.9% / 資料比大盤最新收盤舊 / null(⛔ 當 0)/ 沒資料 → 沒有
    { const BB = +app._BTC_BIG;
      R.btOk = BB === 5;
      R.bt = ids(run({ btc: { c: -(BB + 0.6), d: '2026-10-17' } })); R.btUp = ids(run({ btc: { c: BB, d: '2026-10-16' } }));
      R.btNo = ids(run({ btc: { c: -(BB - 0.1), d: '2026-10-17' } })); R.btOld = ids(run({ btc: { c: -9, d: '2026-10-15' } }));
      R.btNull = ids(run({ btc: { c: null, d: '2026-10-17' } })); R.btStr = ids(run({ btc: { c: '', d: '2026-10-17' } })); R.btNone = ids(run({ btc: null }));
      const h = run({ btc: { c: -(BB + 0.6), d: '2026-10-17' } }).find(x => x.id === 'btc_big');
      R.btWhy = h ? h.why : ''; }
    // 🏛️ 2026-11-25 美國聯邦公報最近 2 天(台北日期)刊登了關稅公告 → tariff_new;3 天前 / 今天以後(日期打錯)/ 壞日期 / 沒資料 → 沒有
    { const td = { tdy: '2026-11-25', wk: 3, weekday: true };
      const it = (d, extra = {}) => ({ id: 'x' + d, date: d, kind: '定案', tw: false, ...extra });
      R.tf = ids(run({ today: td, tariff: { items: [it('2026-11-24', { tw: true }), it('2026-11-23')] } }));
      R.tf2 = ids(run({ today: td, tariff: { items: [it('2026-11-23')] } }));
      R.tfOld = ids(run({ today: td, tariff: { items: [it('2026-11-22')] } }));
      R.tfFut = ids(run({ today: td, tariff: { items: [it('2026-11-30')] } }));
      R.tfBad = ids(run({ today: td, tariff: { items: [it('x'), { date: null }] } }));
      R.tfNone = ids(run({ today: td, tariff: null }));
      const h = run({ today: td, tariff: { items: [it('2026-11-24', { tw: true }), it('2026-11-23')] } }).find(x => x.id === 'tariff_new');
      R.tfWhy = h ? h.why : ''; }
    // 📰 V79.3.3 再接 6 篇專欄
    { const H = new Map([['2330', { cost: 0 }]]);
      const drop = mkK(80, '2026-10-16', k => { k[k.length - 1].close = 95; });
      const hi = mkK(80, '2026-10-16', k => { k[k.length - 1].close = 105; });
      R.ma5 = ids(run({ held: H, bars: new Map([['2330', drop]]) })); R.ma5No = ids(run({ held: H, bars: new Map([['2330', kFlat]]) })); R.ma5Fav = ids(run({ bars: new Map([['2454', drop]]), fav: ['2454'] }));
      R.nh = ids(run({ held: H, bars: new Map([['2330', hi]]) })); R.nhNo = ids(run({ held: H, bars: new Map([['2330', kFlat]]) }));
      const fi = m => mkK(80, '2026-10-16', k => { const n = k.length; k.forEach(r => r.foreign_net = -1); for (let j = n - 1 - m; j <= n - 2; j++) k[j].foreign_net = 1000; k[n - 1].foreign_net = 0; });
      R.fi = ids(run({ bars: new Map([['2454', fi(5)]]), fav: ['2454'] })); R.fiNo = ids(run({ bars: new Map([['2454', fi(4)]]), fav: ['2454'] }));
      // 🏦 V79.3.7 外資突然一大筆:過去 200 天在 −500~+500 晃,最後一根(已公布的)買 big → big 很大才算;⛔ 門檻不含當天;過去 < 120 個值不判
      const fb = (big, n = 220) => mkK(n, '2026-10-16', k => { k.forEach((r, i) => r.foreign_net = ((i * 37) % 1001) - 500); k[k.length - 2].foreign_net = big; k[k.length - 1].foreign_net = 0; });
      R.fb = ids(run({ bars: new Map([['2454', fb(50000)]]), fav: ['2454'] })); R.fbNo = ids(run({ bars: new Map([['2454', fb(450)]]), fav: ['2454'] }));
      R.fbShort = ids(run({ bars: new Map([['2454', fb(50000, 100)]]), fav: ['2454'] }));
      const sh = last => mkK(150, '2026-10-16', k => { k.forEach(r => { r.margin_balance = 1000; r.short_balance = 10; }); k[k.length - 1].short_balance = last; });
      R.sh = ids(run({ bars: new Map([['2454', sh(50)]]), fav: ['2454'] })); R.shNo = ids(run({ bars: new Map([['2454', sh(10)]]), fav: ['2454'] }));
      // 🎭 V79.6.3 散戶在接、法人在賣:融資 10 天增 gm、三大法人每天賣 fs 股(量 1000)→ 佔量 fs/10;⛔ 最後一根三大法人都 0 = 沒公布,從前一根算
      const rc = (gm, fs, lastZero = true) => mkK(80, '2026-10-16', k => { const n = k.length, e = lastZero ? n - 2 : n - 1;
        k.forEach((r, i) => { r.margin_balance = i <= e - 10 ? 1000 : Math.round(1000 * (1 + gm * (i - (e - 10)) / 10)); r.foreign_net = -fs; r.trust_net = 0; r.dealer_net = 0; });
        if (lastZero) { k[n - 1].foreign_net = 0; k[n - 1].margin_balance = k[n - 2].margin_balance; } });
      R.rc = ids(run({ bars: new Map([['2454', rc(0.12, 40)]]), fav: ['2454'] }));
      R.rcNoM = ids(run({ bars: new Map([['2454', rc(0.05, 40)]]), fav: ['2454'] }));
      R.rcNoI = ids(run({ bars: new Map([['2454', rc(0.12, 20)]]), fav: ['2454'] }));
      // 🐛 V79.6.4 巡邏:盤中補上的那一根「根本沒有」法人欄位(undefined,⛔ 是 0)→ 照樣從前一根算(舊版整條判斷跳過)
      const delInst = (k, keys) => { const r = k[k.length - 1]; keys.forEach(x => { delete r[x]; }); return k; };
      R.rcMiss = ids(run({ bars: new Map([['2454', delInst(rc(0.12, 40), ['foreign_net', 'trust_net', 'dealer_net'])]]), fav: ['2454'] }));
      R.fiMiss = ids(run({ bars: new Map([['2454', delInst(fi(5), ['foreign_net'])]]), fav: ['2454'] }));
      R.fiMissNo = ids(run({ bars: new Map([['2454', delInst(fi(4), ['foreign_net'])]]), fav: ['2454'] }));
      // 💥 V79.6.3 融資斷頭:融資在 100 元附近一路增(成本 ≈ 100 → 追繳線 78),最後 6 天跌到 70、融資 5 天減 13% → margin_call;只跌到 85(還沒破線)→ 沒有
      const mc = lastPx => mkK(80, '2026-10-16', k => { const n = k.length, px = [95, 90, 85, 80, 75, lastPx];
        k.forEach((r, i) => { r.margin_balance = 1000 + Math.min(i, n - 6) * 10; });
        [1700, 1650, 1600, 1550, 1500].forEach((m, j) => { k[n - 5 + j].margin_balance = m; });
        for (let j = 0; j < 6; j++) { const c = j === 5 ? lastPx : px[j], r = k[n - 6 + j]; Object.assign(r, { open: c, high: c * 1.01, low: c * 0.99, close: c }); } });
      R.mc = ids(run({ bars: new Map([['2454', mc(70)]]), fav: ['2454'] }));
      R.mcNo = ids(run({ bars: new Map([['2454', mc(85)]]), fav: ['2454'] }));
      // 📐 V79.8.9 常見的追高買點(量化實驗室 ⛔ 比亂買還差):最後一根跳空 3.5% 收紅 → qlab_trap;同一份改跳空 2.5% → 沒有(門檻 3%)
      const qg = g => mkK(150, '2026-10-16', k => { const r = k[k.length - 1], p = k[k.length - 2].close, op = +(p * (1 + g)).toFixed(2), c = +(op * 1.01).toFixed(2); Object.assign(r, { open: op, high: c, low: op, close: c }); });
      R.ql = ids(run({ bars: new Map([['2454', qg(0.035)]]), fav: ['2454'] })); R.qlNo = ids(run({ bars: new Map([['2454', qg(0.025)]]), fav: ['2454'] }));
      R.mcState = (() => { const st = app._marginCallState(mc(70), '2454'); return st ? `${st.level}:${Math.round(st.callLine)}:${Math.round(st.mgChg)}` : 'null'; })();
      const rb = mkK(80, '2026-10-16', k => { k[k.length - 1].close = 103; });
      R.rb = ids(run({ bars: new Map([['3008', rb]]), sold: new Map([['3008', { date: '2026-10-14', px: 101 }]]) }));
      R.rbNo = ids(run({ bars: new Map([['3008', rb]]), sold: new Map([['3008', { date: '2026-10-14', px: 105 }]]) }));
      R.rbOld = ids(run({ bars: new Map([['3008', rb]]), sold: new Map([['3008', { date: '2026-08-01', px: 101 }]]) }));
      R.rbOnly = ids(run({ bars: new Map([['3008', kLock]]), sold: new Map([['3008', { date: '2026-10-14', px: 200 }]]) }));
      const bu = mkK(120, '2026-10-16'); bu.forEach((r, i) => { const c = i < 110 ? 300 - i : 191 + (i - 109) * 4; Object.assign(r, { open: c, high: c, low: c, close: c }); });
      R.bull = ids(run({ tw: bu })); R.bullNo = ids(run({ tw: dn })); }
    const cv = app._calDayVol; app._calDayVol = () => ({ gap: 5, date: '2026-10-19' }); R.post = ids(run({})); app._calDayVol = () => ({ gap: 3, date: '2026-10-19' }); R.postNo = ids(run({})); app._calDayVol = cv;
    // ④ 分組排序
    const G = app._colTrigGroups([{ id: 'settle', why: 'x' }, { id: 'bear_on', why: 'y' }, { id: 'lu_fav', why: 'z', sym: '2454', sc: 'fav' }, { id: 'lu_held', why: 'w', sym: '2330', sc: 'held' }, { id: 'ld_redk', why: 'a', sym: '2330', sc: 'held' }]);
    R.order = G.map(g => g.sc);
    R.dupe = G.filter(g => g.col.k === 'ldred-port').length;      // 🕯️ V82.4.1:跌停後收紅那一篇換成 ldred-port(同時掛 ld_redk + bear_on 兩個條件,仍只列一次)
    // ⑤ 每一個條件都碰到一次 → 每一篇有觸發的專欄都畫出來,整份過研究字樣檢查
    const GA = app._colTrigGroups(app._COL_TRIG_IDS.map(x => ({ id: x.id, why: '測試', sym: x.sc === 'held' || x.sc === 'fav' ? '2330' : null, sc: x.sc })));
    R.allN = GA.length; R.colN = ((app._COL_TRIG || {}).cols || []).filter(c => !c.lead).length;
    const box = document.createElement('div'); box.innerHTML = app._deckColHtml(GA); box.querySelectorAll('details').forEach(d => d.open = true); document.body.appendChild(box);
    R.html = box.innerText; box.remove();
    R.empty = app._deckColHtml([]);
    // ⑥ 每個登記的條件都有判斷
    const src = String(app._colTrigEval);
    R.unhandled = app._COL_TRIG_IDS.map(x => x.id).filter(id => !src.includes(`'${id}'`));
    return R;
});
const has = (a, x) => a.some(v => v === x || v.startsWith(x + ':'));
ok('③a 庫存鎖漲停 → lu_held;沒鎖 → 沒有', has(T.luHeld, 'lu_held') && !has(T.luHeldNo, 'lu_held'), JSON.stringify([T.luHeld, T.luHeldNo]));
ok('③b 自選鎖漲停 → lu_fav(⛔ 不是 lu_held)', has(T.luFav, 'lu_fav') && !has(T.luFav, 'lu_held'), JSON.stringify(T.luFav));
ok('③b2 盤中碰漲停收盤沒鎖 → lu_touch(自選 + V79.2.3 庫存也判、scope=held);收盤鎖住 / 盤中 → 沒有', has(T.luTouch, 'lu_touch') && !has(T.luTouchLock, 'lu_touch') && has(T.luTouchHeld, 'lu_touch') && T.luTouchHeldSc === 'held' && !has(T.luTouchLive, 'lu_touch'), JSON.stringify([T.luTouch, T.luTouchLock, T.luTouchHeld, T.luTouchHeldSc, T.luTouchLive]));
ok('③b3 V79.2.3 收盤後用富果報價補今天那根(high 讀報價);盤中 / 盤前 / 報價是昨天 / 沒量 / 已經有今天 / 沒報價 → 不補', T.tbOk === '1:350.5' && [T.tbOpen, T.tbPre, T.tbYday, T.tbVol0, T.tbHas, T.tbNoQ].every(x => /^0:/.test(x)), JSON.stringify([T.tbOk, T.tbOpen, T.tbPre, T.tbYday, T.tbVol0, T.tbHas, T.tbNoQ]));
ok('③c ETF ⛔ 不判 K 線型態', !has(T.etf, 'lu_held'), JSON.stringify(T.etf));
ok('③d K 線日期追不上大盤 ⛔ 不判(舊資料不冒充今天)', !has(T.stale, 'lu_held'), JSON.stringify(T.stale));
ok('③e 帳面 +25% → gain20;+11% → 沒有', has(T.gain, 'gain20') && !has(T.gainNo, 'gain20'), JSON.stringify([T.gain, T.gainNo]));
ok('③e2 💭 手上的收盤鎖跌停 → ld_held;沒鎖 / 自選鎖跌停 → 沒有', has(T.ldHeld, 'ld_held') && !has(T.ldHeldNo, 'ld_held') && !has(T.ldFav, 'ld_held'), JSON.stringify([T.ldHeld, T.ldHeldNo, T.ldFav]));
ok('③e3 💭 你點的心情 → feel_xxx(只有點了才有;「不知道」沒有)', JSON.stringify(T.feel) === JSON.stringify([['feel_fear'], ['feel_fomo'], ['feel_back'], ['feel_lock'], ['feel_avg'], []]) && !T.feelNo.length, JSON.stringify([T.feel, T.feelNo]));
ok('③f 除息 4 天後 → exdiv;15 天後 → 沒有', has(T.div, 'exdiv') && !has(T.divNo, 'exdiv'), JSON.stringify([T.div, T.divNo]));
ok('③f2 📞 法說會 3 個交易日後 → cc_soon;一個月後 / 別檔的 → 沒有;延期的照新日期(寫「延期後」);自選的也提醒(scope fav);ctx 沒給一覽表 → 不判(⛔ 讀全域);「今天」照 ctx',
    has(T.cc, 'cc_soon') && !has(T.ccFar, 'cc_soon') && !has(T.ccOther, 'cc_soon') && T.ccMv.length === 1 && /延期/.test(T.ccMv[0]) && JSON.stringify(T.ccFav) === '["fav"]' && !has(T.ccNoCtx, 'cc_soon') && !has(T.ccToday, 'cc_soon'),
    JSON.stringify([T.cc, T.ccFar, T.ccOther, T.ccMv, T.ccFav, T.ccNoCtx, T.ccToday]));
ok('③f3 📢 mops_avoid:庫存最近 5 個交易日公告減資彌補虧損 → 亮(寫日期 + 主旨 + 類別);第 6 個交易日以前 / 別的類別 / 只在自選 / ctx 沒給 / ETF → 不亮',
    has(T.mops, 'mops_avoid') && /減資彌補虧損/.test(String(T.mopsWhy[0] || '')) && String(T.mopsWhy[0] || '').includes(T.mopsD5) && !has(T.mopsOld, 'mops_avoid') && !has(T.mopsOther, 'mops_avoid')
    && !has(T.mopsFav, 'mops_avoid') && !has(T.mopsNoCtx, 'mops_avoid') && !has(T.mopsEtf, 'mops_avoid'),
    JSON.stringify([T.mops, T.mopsWhy, T.mopsOld, T.mopsOther, T.mopsFav, T.mopsNoCtx, T.mopsEtf]));
ok('③f3b 🏛️ mops_big:庫存最近 5 個交易日公告訂單 / 現金增資 / 私募 → 亮(寫日期 + 主旨);第 6 個交易日以前 / 盈餘轉增資 / 代子公司 / 投資別家的私募 / 別的類別 / 只在自選 / ctx 沒給 / ETF → 不亮',
    has(T.bigOrd, 'mops_big') && has(T.bigCash, 'mops_big') && has(T.bigPriv, 'mops_big') && String(T.bigOrdWhy[0] || '').includes(T.bigD5) && /設備訂單/.test(String(T.bigOrdWhy[0] || ''))
    && !has(T.bigOld, 'mops_big') && !has(T.bigDiv, 'mops_big') && !has(T.bigSub, 'mops_big') && !has(T.bigInv, 'mops_big') && !has(T.bigOther, 'mops_big')
    && !has(T.bigFav, 'mops_big') && !has(T.bigNoCtx, 'mops_big') && !has(T.bigEtf, 'mops_big'),
    JSON.stringify([T.bigOrd, T.bigOrdWhy, T.bigCash, T.bigPriv, T.bigOld, T.bigDiv, T.bigSub, T.bigInv, T.bigOther, T.bigFav, T.bigNoCtx, T.bigEtf]));
ok('③f3c 🏛️ mops_big 的「公司自己的現金增資」跟回測 mops_size_probe 的 H2_IN / H2_OUT 同一組字(EXP-20261128-02 就是這樣挑的;⛔ 只改一邊)',
    T.h2In === H2_IN.source && T.h2Out === H2_OUT.source, JSON.stringify([T.h2In, T.h2Out]));
ok('③f4 📉 rev_decline:庫存月營收近 3 個月比去年同期少而且越來越少 → 亮(寫月份 + 近 3 個月年增);營收在成長 / 資料過期 / 只有 12 個月 / 只在自選 / ctx 沒給 / ETF → 不亮',
    has(T.revDec, 'rev_decline') && /9 月營收:近 3 個月比去年同期 -15\.0%/.test(String(T.revDecWhy[0] || '')) && !has(T.revDecUp, 'rev_decline') && !has(T.revDecOld, 'rev_decline')
    && !has(T.revDecShort, 'rev_decline') && !has(T.revDecFav, 'rev_decline') && !has(T.revDecNoCtx, 'rev_decline') && !has(T.revDecEtf, 'rev_decline'),
    JSON.stringify([T.revDec, T.revDecWhy, T.revDecUp, T.revDecOld, T.revDecShort, T.revDecFav, T.revDecNoCtx, T.revDecEtf]));
ok('③f5 🧾 insider_sell:庫存最近 5 個交易日董事 / 大股東申報在市場上賣 → 亮(寫日期 + 身分 + 方式 + 預定張數);第 6 個交易日以前 / 經理人 / 信託 / 只在自選 / ctx 沒給 / ETF → 不亮',
    has(T.ins, 'insider_sell') && has(T.insBig, 'insider_sell') && String(T.insWhy[0] || '').includes(T.insD5) && /董事本人申報在市場上賣[^]*1,621 張/.test(String(T.insWhy[0] || ''))
    && !has(T.insOld, 'insider_sell') && !has(T.insMgr, 'insider_sell') && !has(T.insGift, 'insider_sell') && !has(T.insFav, 'insider_sell') && !has(T.insNoCtx, 'insider_sell') && !has(T.insEtf, 'insider_sell'),
    JSON.stringify([T.ins, T.insWhy, T.insBig, T.insOld, T.insMgr, T.insGift, T.insFav, T.insNoCtx, T.insEtf]));
ok('③g 大盤剛轉空頭 → bear_on;一直是空頭 → 沒有', has(T.bearFlip, 'bear_on') && !has(T.bearLong, 'bear_on'), JSON.stringify([T.bearFlip, T.bearLong]));
ok('③h 第三個星期三 → settle;第二個 → 沒有', has(T.settle, 'settle') && !has(T.settleNo, 'settle'), JSON.stringify([T.settle, T.settleNo]));
ok('③i 休市前最後一個交易日 → holiday_pre;前兩天 → 沒有', has(T.pre, 'holiday_pre') && !has(T.preNo, 'holiday_pre'), JSON.stringify([T.pre, T.preNo]));
ok('③j 休市 5 天後第一天 → holiday_post;一般週末後 → 沒有', has(T.post, 'holiday_post') && !has(T.postNo, 'holiday_post'), JSON.stringify([T.post, T.postNo]));
ok('③l 盤前分數 ≤20 → premkt_low;21 分 / 沒算過 / 週末 → 沒有', has(T.pm, 'premkt_low') && !has(T.pmNo, 'premkt_low') && !has(T.pmNull, 'premkt_low') && !has(T.pmWk, 'premkt_low'), JSON.stringify([T.pm, T.pmNo, T.pmNull, T.pmWk]));
ok('③m 加權最新收盤跌 3.5% → idx_drop3;跌 2% → 沒有', has(T.d3, 'idx_drop3') && !has(T.d3No, 'idx_drop3'), JSON.stringify([T.d3, T.d3No]));
ok('③m2 🔀 跌 2.5% → idx_drop2(⛔ idx_drop3);跌 1.5% → 沒有;跌 3.5% → 只有 idx_drop3', has(T.d2, 'idx_drop2') && !has(T.d2, 'idx_drop3') && !has(T.d2No, 'idx_drop2') && !has(T.d3, 'idx_drop2'), JSON.stringify([T.d2, T.d2No]));
ok('③m3 🗓️ 星期五跌 2.5% → fri_drop;同一份放在星期四 → 沒有', has(T.fri, 'fri_drop') && !has(T.friNo, 'fri_drop'), JSON.stringify([T.fri, T.friNo]));
ok('③m4 🔀 漲 2.5% → idx_up2;漲 1.5% → 沒有', has(T.up2, 'idx_up2') && !has(T.up2No, 'idx_up2'), JSON.stringify([T.up2, T.up2No]));
ok('③m2 外資台指期急遽加空 → fifut_cut;空單近期最重 / 沒資料 → 沒有', has(T.ff, 'fifut_cut') && !has(T.ffNo, 'fifut_cut') && !has(T.ffNull, 'fifut_cut'), JSON.stringify([T.ff, T.ffNo, T.ffNull]));
ok('③m3 🏧 外資現貨賣超超過門檻 / 台幣貶超過門檻 → fi_out;沒超過 / 資料舊 / null / 沒資料 → 沒有', T.foOk && has(T.fo, 'fi_out') && has(T.foT, 'fi_out') && !has(T.foNo, 'fi_out') && !has(T.foOld, 'fi_out') && !has(T.foNull, 'fi_out') && !has(T.foNone, 'fi_out'),
    JSON.stringify([T.foOk, T.fo, T.foT, T.foNo, T.foOld, T.foNull, T.foNone]));
ok('③m4 🏧 fi_out 那一行寫實際數字 + 日期(兩個都超過就兩個都寫)', /10\/16\(五\) 外資現貨賣超 [\d,]+ 億、台幣一天貶 [\d.]+%/.test(T.foWhy || ''), T.foWhy);
ok('③m5 ₿ 比特幣一天跌 5.6% / 漲 5%(邊界)→ btc_big;跌 4.9% / 比大盤最新收盤舊 / null / 空字串(⛔ 當 0)/ 沒資料 → 沒有;門檻 = _BTC_BIG 5',
   T.btOk && has(T.bt, 'btc_big') && has(T.btUp, 'btc_big') && ![T.btNo, T.btOld, T.btNull, T.btStr, T.btNone].some(x => has(x, 'btc_big')),
   JSON.stringify([T.btOk, T.bt, T.btUp, T.btNo, T.btOld, T.btNull, T.btStr, T.btNone]));
ok('③m7 🏛️ 聯邦公報最近 2 天(11/24、11/23)刊登關稅公告 → tariff_new;3 天前(11/22)/ 日期在今天之後 / 壞日期 / 沒資料 → 沒有',
   has(T.tf, 'tariff_new') && has(T.tf2, 'tariff_new') && ![T.tfOld, T.tfFut, T.tfBad, T.tfNone].some(x => has(x, 'tariff_new')),
   JSON.stringify([T.tf, T.tf2, T.tfOld, T.tfFut, T.tfBad, T.tfNone]));
ok('③m8 🏛️ tariff_new 那一行寫日期 + 種類 + 點名台灣 + 共幾則(⛔ 方向 / 買賣字)', /11\/24\(二\) 美國聯邦公報刊登關稅公告\(定案・點名台灣,共 2 則\)/.test(T.tfWhy || '') && !/利多|利空|小心|風險|跌|漲|買|賣/.test(T.tfWhy || ''), T.tfWhy);
ok('③m6 ₿ btc_big 那一行寫日期 + 漲 / 跌 + 幾 %(⛔「利多 / 小心」)', /10\/17\(六\) 比特幣一天跌 5\.6%/.test(T.btWhy || '') && !/利多|小心|風險/.test(T.btWhy || ''), T.btWhy);
ok('③n 手上的跌破 5 日線 → ma5_break;沒跌破 / 自選 → 沒有', has(T.ma5, 'ma5_break') && !has(T.ma5No, 'ma5_break') && !has(T.ma5Fav, 'ma5_break'), JSON.stringify([T.ma5, T.ma5No, T.ma5Fav]));
ok('③o 手上的收盤創 60 日新高 → nh60_held;平盤 → 沒有', has(T.nh, 'nh60_held') && !has(T.nhNo, 'nh60_held'), JSON.stringify([T.nh, T.nhNo]));
ok('③p 外資連買 5 天(最後一根 0 = 沒公布,從前一根算)→ fi_streak5;4 天 → 沒有', has(T.fi, 'fi_streak5') && !has(T.fiNo, 'fi_streak5'), JSON.stringify([T.fi, T.fiNo]));
ok('③p2 外資單日買超 ≥ 自己過去 250 天第 99 百分位(最後一根 0 = 沒公布,看前一根)→ fi_burst;只是平常大小 / 過去不到 120 天 → 沒有', has(T.fb, 'fi_burst') && !has(T.fbNo, 'fi_burst') && !has(T.fbShort, 'fi_burst'), JSON.stringify([T.fb, T.fbNo, T.fbShort]));
ok('③q 券資比衝到自己歷史最高 10% → short_hi;一樣 → 沒有', has(T.sh, 'short_hi') && !has(T.shNo, 'short_hi'), JSON.stringify([T.sh, T.shNo]));
ok('③q2 🎭 融資 10 天增 12% + 三大法人 10 天賣超 4% 佔量(最後一根沒公布 → 從前一根算)→ retail_catch;融資只增 5% / 法人只賣 2% → 沒有', has(T.rc, 'retail_catch') && !has(T.rcNoM, 'retail_catch') && !has(T.rcNoI, 'retail_catch'), JSON.stringify([T.rc, T.rcNoM, T.rcNoI]));
ok('③q4 🐛 最後一根沒有法人欄位(盤中補上的那根)→ 從前一根算:retail_catch / fi_streak5 照樣成立;外資只連買 4 天 → 沒有(決定性對照)',
   has(T.rcMiss, 'retail_catch') && has(T.fiMiss, 'fi_streak5') && !has(T.fiMissNo, 'fi_streak5'), JSON.stringify([T.rcMiss, T.fiMiss, T.fiMissNo]));
ok('③q5 📐 跳空 3.5% 收紅(量化實驗室比亂買還差的常見買點)→ qlab_trap;同一份改跳空 2.5% → 沒有', has(T.ql, 'qlab_trap') && !has(T.qlNo, 'qlab_trap'), JSON.stringify([T.ql, T.qlNo]));
ok('③q3 💥 收盤跌破推估追繳線 + 融資 5 天減 13% → margin_call(追繳線讀 _marginCallState);跌到 85 還沒破線 → 沒有', has(T.mc, 'margin_call') && !has(T.mcNo, 'margin_call') && /^broken:/.test(T.mcState), JSON.stringify([T.mc, T.mcNo, T.mcState]));
ok('③r 賣掉 2 天後收盤站回賣價 → rebuy;沒站回 / 賣掉太久 → 沒有;只賣掉的那檔⛔ 判別的條件', has(T.rb, 'rebuy') && !has(T.rbNo, 'rebuy') && !has(T.rbOld, 'rebuy') && !T.rbOnly.length, JSON.stringify([T.rb, T.rbNo, T.rbOld, T.rbOnly]));
ok('③s 大盤剛脫離空頭 → bull_on;一路跌 → 沒有', has(T.bull, 'bull_on') && !has(T.bullNo, 'bull_on'), JSON.stringify([T.bull, T.bullNo]));
ok('③k 週末⛔ 不判日子類', !has(T.weekend, 'settle'), JSON.stringify(T.weekend));
ok('④ 排序:庫存 > 自選 > 大盤 > 日子;同一篇只列一次', JSON.stringify([...T.order].sort((a, b) => ['held', 'fav', 'mkt', 'date'].indexOf(a) - ['held', 'fav', 'mkt', 'date'].indexOf(b))) === JSON.stringify(T.order) && T.order[0] === 'held' && T.order.at(-1) === 'date' && T.dupe === 1, JSON.stringify([T.order, T.dupe]));
const txt = T.html;
ok('⑤ 每一篇有觸發的專欄都畫得出來,整份⛔ 研究字樣;今天沒碰到整區不畫', T.allN === T.colN && T.colN > 0 && !txt.split('\n').some(l => badOf(l).length) && T.empty === '', `${T.allN}/${T.colN} ` + txt.split('\n').filter(l => badOf(l).length).slice(0, 2).join(' / '));
ok('⑥ 每個登記的條件都有判斷', !T.unhandled.length, T.unhandled.join(','));
ok('⑦ 無 pageerror', !errs.length, errs.join(' | '));
await browser.close();
try { fs.unlinkSync(TMP); } catch (_) {}
console.log(fails.length ? `\n❌ ${fails.length} 條失敗` : '\n✅ 全部通過');
process.exit(fails.length ? 1 : 0);

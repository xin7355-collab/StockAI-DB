#!/usr/bin/env node
/**
 * 🔧 V82.8.0 決策台顯示開關(使用者 12/03「選擇高檔飆股策略沒有看到推薦股票」;陷阱 #70)
 *   以前 toggleDeckShow 存整張 `_deckShow()` 的結果 —— 那張會把「別的策略才有 / 還沒解鎖」的區塊算成關,一起存進去。
 *  ① 👑 時動任何一格(賣出)→ 換回 🅿️ → 🔥 今天可以買的 / 🅿️ 0050 / 📉 大跌撿便宜 照預設開(舊程式存成關)
 *  ② 🅿️ 時動 → 換到 👑 → 👑 那張表照預設開
 *  ③ 決定性對照:🅿️ 時自己把「今天可以買的」關掉 → 換 👑 再換回 → 還是關(你自己的選擇要留)
 *  ④ 一次性修復(deckShowFix7880):被存壞的設定 → 只刪「有 st / unlock 的區塊」存的 false + books / ddhalf;
 *     一般區塊照舊、true 照舊、旗標寫上;已經有旗標的人一格都不動
 *  ⑤ 真的畫出來:固定名單 → 「今天可以買的」那一塊看得到、列 2 檔
 *  注入:INJECT=oldsave(換回存整張 _deckShow())→ ①②⑤ 必紅;INJECT=nofix(拿掉修復)→ ④ 必紅
 */
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const ORIG = SRC, INJ = process.env.INJECT || '';
const NEW_SAVE = `        const prev = this.settings && this.settings.deckShow;
        const raw = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? { ...prev } : {};
        raw[k] = !!on;
        this.settings.deckShow = raw;`;
if (INJ === 'oldsave') SRC = SRC.replace(NEW_SAVE, `        const cur = this._deckShow(); cur[k] = !!on;
        this.settings.deckShow = cur;`);
if (INJ === 'nofix') SRC = SRC.replace('if (!saved.deckShowFix7880) {', 'if (false) {');
if (INJ && SRC === ORIG) { console.log('❌ 注入沒有注進去'); process.exit(1); }
const TMP = path.join(ROOT, `_t_deckshow_${process.pid}.html`);
fs.writeFileSync(TMP, SRC);

const FAIL = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 300)}`); if (!c) FAIL.push(n); };
const exe = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
const benign = t => /Failed to load|net::ERR_|CORS|Cross origin|vibrate|chromestatus|Access to fetch|echarts is not defined|Tailwind/i.test(t);
const open = async (seed) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
    if (seed) await ctx.addInitScript(s => { if (!sessionStorage.getItem('_seeded')) { localStorage.setItem('proTerminalSettings', s); sessionStorage.setItem('_seeded', '1'); } }, seed);
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => { const t = (e && e.message) || String(e); if (!benign(t)) errs.push(t); });
    await page.goto('file://' + TMP, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof app !== 'undefined' && typeof app.toggleDeckShow === 'function' && typeof app.renderDeck === 'function', null, { timeout: 60000 });
    return { ctx, page, errs };
};
// 欄位形狀照真實 `playbook_edge.json`(同 test_deck BASE)
const BASE = { s: '0000', c: 100, v: 3000, d: '2026-12-02', k: '💪 發動棒破昨高', w: 61.1, po: 4.8,
               exp: 11.5, lb: 5.4, n: 18, trig: 105, loose: 0, rank: 92, vol: 103, hq: 1, bear: 0, up: 3.1, stop: 95 };
try {
    // ═══ ①②③⑤ ═══
    const A1 = await open(null);
    const R = await A1.page.evaluate(async (mk) => {
        const A = app, o = {};
        A.saveSettings = () => {}; A.showToast = () => {}; A.vibrate = () => {};
        const realRender = A.renderDeck.bind(A);
        A.renderDeck = async () => {};
        o.defaults = JSON.stringify(A.settings);
        // ① 👑 時動「賣出」→ 換回 🅿️
        delete A.settings.deckShow; A.settings.stratUnlock = true; A.settings.strategy = 'leadpark';
        o.pbOnLead = A._deckShow().pb;
        A.toggleDeckShow('sell', true);
        o.saved1 = JSON.stringify(A.settings.deckShow);
        A.setStrategy('park');
        const s1 = A._deckShow(); o.r1 = { pb: s1.pb, park: s1.park, dip: s1.dip, sell: s1.sell };
        // ② 🅿️ 時動 → 換到 👑
        delete A.settings.deckShow;
        A.toggleDeckShow('mood', false);
        A.setStrategy('leadpark');
        o.leader2 = A._deckShow().leader; o.mood2 = A._deckShow().mood;
        // ③ 🅿️ 時自己關「今天可以買的」→ 換 👑 → 換回
        delete A.settings.deckShow; A.setStrategy('park');
        A.toggleDeckShow('pb', false);
        A.setStrategy('leadpark'); A.setStrategy('park');
        o.pb3 = A._deckShow().pb;
        // ⑤ 真的畫出來:照 ① 的順序走一次,再用固定名單畫
        delete A.settings.deckShow; A.setStrategy('leadpark'); A.toggleDeckShow('sell', true); A.setStrategy('park');
        A.renderDeck = realRender;
        const P = (s, x) => Object.assign({ ...mk }, { s }, x || {});
        A.inventory = []; A.favGroups = {};
        A._pbEdge = { data_date: '2026-12-02', picks: [P('2466', { lb: 9 }), P('8291', { lb: 8 }), P('6609', { lb: 7 }), P('2000', { bear: 1, lb: 99 })] };
        A._invExitAt = 0; A._invExitFlags = null; A._invExitSkip = null; A._invExitN = 0; A._deckBusy = false;
        await A.renderDeck();
        try { A._deckShowApply(); } catch (_) {}
        const pbEl = document.querySelector('#deckBuy [data-deckpb]');
        o.pbVisible = !!pbEl && pbEl.style.display !== 'none';
        const buyEl = document.getElementById('deckBuy');
        o.buyN = buyEl ? buyEl.querySelectorAll('[data-deckbuyrow]').length - buyEl.querySelectorAll('[data-decknear] [data-deckbuyrow]').length : -1;
        o.hiddenLine = ((document.querySelector('#deckHead [data-deckhidden]') || {}).innerText || '');
        return o;
    }, BASE);
    ok('① 👑 時動任何一格 → 只存那一格(⛔ 把別的策略的區塊一起存成關)', R.saved1 === '{"sell":true}', R.saved1);
    ok('① 換回 🅿️ → 🔥 今天可以買的 / 🅿️ 0050 / 📉 大跌撿便宜 照預設開', R.r1.pb === true && R.r1.park === true && R.r1.dip === true && R.r1.sell === true, JSON.stringify(R.r1));
    ok('① 前提:選 👑 時「今天可以買的」本來就不畫', R.pbOnLead === false, R.pbOnLead);
    ok('② 🅿️ 時動 → 換到 👑 → 👑 那張表照預設開;你動的那格照你的', R.leader2 === true && R.mood2 === false, `${R.leader2} / ${R.mood2}`);
    ok('③ 決定性對照:你自己關掉「今天可以買的」→ 換策略再換回還是關', R.pb3 === false, R.pb3);
    ok('⑤ 真的畫出來:「今天可以買的」那一塊看得到、列 2 檔', R.pbVisible && R.buyN === 2, `visible ${R.pbVisible} / ${R.buyN} 檔 / ${R.hiddenLine}`);
    ok('⑤ 頂端⛔ 出現「已收起」今天可以買的', !/今天可以買的/.test(R.hiddenLine), R.hiddenLine);
    ok('①~⑤ 無 pageerror', !A1.errs.length, A1.errs.join(' | '));
    await A1.ctx.close();

    // ═══ ④ 一次性修復 ═══
    const base = JSON.parse(R.defaults);
    const polluted = { risk: true, leader: true, sell: false, dip: false, ddhalf: true, books: false, pro: false, mood: true, cross: true, col: true, week: true, perf: true, pb: false, fit: false, park: false };
    const seedBad = { ...base, strategy: 'leadpark', stratUnlock: true, deckShow: { ...polluted } }; delete seedBad.deckShowFix7880;
    const A2 = await open(JSON.stringify(seedBad));
    const F = await A2.page.evaluate(() => {
        const A = app; A.saveSettings = () => {}; A.renderDeck = async () => {};
        const ds = A.settings.deckShow || {};
        const secs = A._DECK_SECTIONS.map(c => ({ k: c.k, st: !!(c.st || c.unlock) }));
        const before = JSON.stringify(ds);
        A.setStrategy('park');
        const sh = A._deckShow();
        return { ds: before, flag: A.settings.deckShowFix7880, secs, sh: { pb: sh.pb, park: sh.park, dip: sh.dip, sell: sh.sell }, ls: (() => { try { return JSON.parse(localStorage.getItem('proTerminalSettings')).deckShowFix7880; } catch (_) { return null; } })() };
    });
    const D = JSON.parse(F.ds);
    const gated = F.secs.filter(c => c.st).map(c => c.k);
    ok('④ 修復:有 st / unlock 的區塊存的 false 刪掉(回預設)', ['pb', 'fit', 'park', 'dip'].every(k => !(k in D)) && gated.every(k => D[k] !== false), F.ds);
    ok('④ 修復:books / ddhalf 不該存的拿掉', !('books' in D) && !('ddhalf' in D), F.ds);
    ok('④ 一般區塊照你存的(賣出 false 留著)、true 照舊', D.sell === false && D.mood === true && D.leader === true, F.ds);
    ok('④ 旗標寫上(記憶體 + localStorage)', F.flag === 1 && F.ls === 1, `${F.flag} / ${F.ls}`);
    ok('④ 修完換回 🅿️ → 今天可以買的 / 0050 / 大跌撿便宜 都開、賣出照你的關', F.sh.pb === true && F.sh.park === true && F.sh.dip === true && F.sh.sell === false, JSON.stringify(F.sh));
    ok('④ 無 pageerror', !A2.errs.length, A2.errs.join(' | '));
    await A2.ctx.close();
    // 已經有旗標 → 一格都不動(決定性對照)
    const seedDone = { ...base, strategy: 'park', deckShow: { ...polluted }, deckShowFix7880: 1 };
    const A3 = await open(JSON.stringify(seedDone));
    const G = await A3.page.evaluate(() => JSON.stringify(app.settings.deckShow || {}));
    ok('④ 決定性對照:已經修過(有旗標)→ 你存的一格都不動', JSON.parse(G).pb === false && JSON.parse(G).park === false, G);
    await A3.ctx.close();
} finally {
    await browser.close();
    try { fs.unlinkSync(TMP); } catch (_) {}
}
console.log(FAIL.length ? `\n❌ ${FAIL.length} 條失敗` : '\n✅ test_deckshow 全過');
process.exit(FAIL.length ? 1 : 0);

#!/usr/bin/env node
/**
 * 💹 V82.8.1 庫存現價(使用者 12/04 09:31 截圖「最近怎麼不太跳動現價」;陷阱 #71)
 *   畫面現價全是 12/03 收盤、今天漲跌算錯(中信金 −11.17%、GIS-KY −14.01%,一天根本跌不了那麼多)。四個真因:
 *   ① 08:02 寫的全市場快照(內容 = 12/03 收盤 + 12/03 的漲跌)只看日期就被當成今天的
 *   ② 富果 / 備用報價⛔ 看日期,而且排在快照前面(快照只有兩個都失敗才用)
 *   ③ 報價商的昨收存進手機沒標日期 → 隔天、隔週還拿來當今天的昨收
 *   ④ 15 秒快照輪詢只重畫、⛔ 寫進庫存
 *
 *  ① 08:02 寫的快照 → ⛔ 當今天;現價 = 12/03 收盤、今天漲跌 0;手機裡存的舊現價(好幾天前盤中那筆)換成最新收盤
 *  ② 09:30 快照 → 現價 71.1・今天 −0.97%(參考價 71.8,對到跳動單位);0050 參考價 99.20;⛔ 打備用報價
 *  ③ 手機裡存的舊昨收 83.5(沒日期 / 舊日期)→ 不用,⛔ 出現 −14%;日期是今天的照用(決定性對照)
 *  ④ 富果報價日期是昨天 → 不用;是今天 → 蓋過快照
 *  ⑤ 快照沒有那一檔才打備用報價(只打那一檔),而且日期要是今天;今天稍早拿到的價⛔ 被昨天的報價蓋掉
 *  ⑥ 15 秒快照輪詢:新快照 → 庫存現價跟著換(⛔ 打任何報價 API);比較新的富果價⛔ 被舊快照蓋掉
 *  ⑦ 來源那一行:還沒開盤 / 快照幾點 / 富果即時 / 週末休市 / 放假日(快照內容是上一個交易日)/ 盤中抓不到
 *  ⑧ 讀快照檔:`dd` 讀進來;放假日那份 → 不新鮮,說明寫「內容是 12/03(四) 的」
 *  ⑨ 參考價對到跳動單位(個股 / ETF 各一套)
 *  注入:INJECT=oldfresh(拿掉 09:00 那條)→ ① 紅;INJECT=oldref(昨收不看日期)→ ③ 紅;
 *        INJECT=oldorder(換回舊的抓價順序 + 舊的輪詢)→ ②⑥ 紅
 */
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const ORIG = SRC, INJ = process.env.INJECT || '';
// 舊版(V82.8.0)的抓價順序,一字不改 —— INJECT=oldorder 用
const OLD_REFRESH = `    async refreshInventoryPrices() {
        await Promise.all((this.inventory || []).map(async (item) => {
            try {
                if (!this._invKlineCache[item.symbol]) {
                    const data = await this.fetchHistoricalData(item.symbol, false, { quiet: true });
                    if (data && data.length > 0 && !(Number(item.currentPrice) > 0)) item.currentPrice = data[data.length - 1].close;
                    if (Array.isArray(data) && data.length >= 25) {
                        this._invKlineCache[item.symbol] = data.slice(-30);
                    }
                }
                const lq = this._liveQuote(item.symbol);
                if (lq && Number(lq.p) > 0 && !(Number(item.currentPrice) > 0)) item.currentPrice = lq.p;
                const fugle = await this.fetchFugleData(item.symbol, 15000);
                if (fugle && Number(fugle.price) > 0) {
                    item.currentPrice = fugle.price;
                    if (Number(fugle.prevClose) > 0) item.prevCloseLive = fugle.prevClose;
                } else {
                    const yq = await this._fetchYahooQuote(item.symbol).catch(() => null);
                    if (yq && Number(yq.price) > 0) {
                        item.currentPrice = yq.price;
                        if (Number(yq.prevClose) > 0) item.prevCloseLive = yq.prevClose;
                    } else if (lq && Number(lq.p) > 0) {
                        item.currentPrice = lq.p;
                    }
                }
            } catch (e) { console.warn(\`[refreshInv] \${item.symbol}\`, e?.message); }
        }));
        if (!this._updateInvCells()) this.renderInventory();
    },
`;
if (INJ === 'oldfresh') SRC = SRC.replace(/\n[ \t]*if \(at\.min < 9 \* 60\) return false;[^\n]*/, '');
if (INJ === 'oldref') SRC = SRC.replace('if (Number(item.prevCloseLive) > 0 && item.prevCloseD === _today) {', 'if (Number(item.prevCloseLive) > 0) {');
if (INJ === 'oldorder') {
    const a = SRC.indexOf('    async refreshInventoryPrices() {'), b = SRC.indexOf('\n    },\n', a) + '\n    },\n'.length;
    const pollNew = "else if (tab === 'inv') this._invSnapTick();";
    if (a < 0 || b <= a || !SRC.includes(pollNew)) { console.log('❌ 注入找不到要換的地方'); process.exit(1); }
    SRC = SRC.slice(0, a) + OLD_REFRESH + SRC.slice(b);
    SRC = SRC.replace(pollNew, "else if (tab === 'inv') this.renderInventory();");
}
if (INJ && SRC === ORIG) { console.log('❌ 注入沒有注進去'); process.exit(1); }
const TMP = path.join(ROOT, `_t_invprice_${process.pid}.html`);
fs.writeFileSync(TMP, SRC);

const FAIL = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 400)}`); if (!c) FAIL.push(n); };
const exe = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
const benign = t => /Failed to load|net::ERR_|CORS|Cross origin|vibrate|chromestatus|Access to fetch|echarts is not defined|Tailwind|Request scheme 'file'/i.test(t);
const T = iso => new Date(iso);

// ── 固定測資(形狀照真實 live_quotes.json;數字照使用者 12/04 那張截圖與同一分鐘的快照)──
// K 線:30 個平日,最後兩根 12/02、12/03
const days = (() => { const out = []; const d = new Date(Date.UTC(2026, 11, 3)); while (out.length < 30) { const w = d.getUTCDay(); if (w && w < 6) out.unshift(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() - 1); } return out; })();
const KL = (c1202, c1203) => days.map((date, i) => { const c = i === 29 ? c1203 : i === 28 ? c1202 : +(c1202 * (1 + ((i % 5) - 2) / 200)).toFixed(2); return { date, open: c, high: c, low: c, close: c, volume: 1000 }; });
const KLINES = { '6456': KL(73.0, 71.8), '2891': KL(64.0, 65.2), '0050': KL(97.3, 99.2), '1802': KL(68.0, 68.7) };
// 手機裡存著的庫存(使用者那支手機的樣子:現價 / 昨收都是舊的,昨收沒有日期)
const INV = () => [
    { symbol: '6456', shares: 1, cost: 80, currentPrice: 71.8, prevCloseLive: 83.5 },
    { symbol: '2891', shares: 2, cost: 60, currentPrice: 63.9, prevCloseLive: 73.4 },   // 現價 63.9 = 好幾天前盤中那一筆
    { symbol: '0050', shares: 1, cost: 90, currentPrice: 99.2, prevCloseLive: 94.1 },
    { symbol: '1802', shares: 1, cost: 60, currentPrice: 68.7 },
];
const Y_OLD = { '6456': { price: 71.8, prevClose: 73.0, date: '2026/12/03' }, '2891': { price: 65.2, prevClose: 64.0, date: '2026/12/03' },
                '0050': { price: 99.2, prevClose: 97.3, date: '2026/12/03' }, '1802': { price: 68.7, prevClose: 68.0, date: '2026/12/03' } };
const SNAP_0802 = { updated: '2026-12-04T08:02:11.123456+08:00', ts: '12/04 08:02', idx: {},
                    data: { '6456': { p: 71.8, c: -1.64 }, '2891': { p: 65.2, c: 1.88 }, '0050': { p: 99.2, c: 1.95 }, '1802': { p: 68.7, c: 1.03 } } };
const SNAP_0930 = { updated: '2026-12-04T09:30:12.5+08:00', ts: '12/04 09:30', dd: '2026-12-04', idx: {},
                    data: { '6456': { p: 71.1, c: -0.97 }, '2891': { p: 64.5, c: -1.07 }, '0050': { p: 99.25, c: 0.05 }, '1802': { p: 68.8, c: 0.14 } } };
const SNAP_0935 = { updated: '2026-12-04T09:35:10+08:00', ts: '12/04 09:35', dd: '2026-12-04', idx: {},
                    data: { '6456': { p: 71.3, c: -0.70 }, '2891': { p: 64.4, c: -1.23 }, '0050': { p: 99.3, c: 0.10 }, '1802': { p: 68.9, c: 0.29 } } };
const SNAP_HOL = { updated: '2026-12-04T10:00:05+08:00', ts: '12/04 10:00', dd: '2026-12-03', idx: {}, data: SNAP_0802.data };

try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 900 }, timezoneId: 'Asia/Taipei' });
    // 快照檔一律從這裡給(⛔ 讀到本機那份真的 live_quotes.json —— 內容每天在變)
    await ctx.addInitScript(() => {
        try { localStorage.clear(); } catch (_) {}
        const of = window.fetch.bind(window);
        window.fetch = async (u, o) => {
            const s = String((u && u.url) || u);
            if (/live_quotes\.json/.test(s)) {
                if (!window.__LQ) return new Response('nf', { status: 404 });
                return new Response(JSON.stringify(window.__LQ), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return of(u, o);
        };
    });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => { const t = (e && e.message) || String(e); if (!benign(t)) errs.push(t); });
    await page.route('**/*', r => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
    await page.clock.setFixedTime(T('2026-12-04T08:05:00+08:00'));
    await page.goto('file://' + TMP, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof app !== 'undefined' && typeof app.refreshInventoryPrices === 'function' && typeof app._invRowMetrics === 'function' && typeof app.renderInventory === 'function', null, { timeout: 90000 });
    await page.addStyleTag({ content: '.hidden{display:none}' });
    await page.waitForTimeout(500);

    await page.evaluate(([KLINES]) => {
        const A = app;
        try { A._stopLiveQuotePoll(); } catch (_) {}
        try { A._stopInvPricePoll(); } catch (_) {}
        A.saveSettings = () => {}; A.showToast = () => {}; A.vibrate = () => {};
        A._startInvWsStream = () => {}; A._syncInvWsStream = () => {};
        window.__calls = { fugle: 0, yahoo: 0, hist: 0 };
        window.__FUG = {}; window.__YAH = {}; window.__KEYS = [];
        A.fetchFugleData = async (sym) => { window.__calls.fugle++; return window.__FUG[sym] || null; };
        A._fetchYahooQuote = async (sym) => { window.__calls.yahoo++; return window.__YAH[sym] || null; };
        A.fetchHistoricalData = async (sym) => { window.__calls.hist++; return KLINES[sym] ? KLINES[sym].map(b => ({ ...b })) : null; };
        A._getFugleKeys = () => window.__KEYS;
        A._invKlineCache = {};
        // 一次讀出:每一檔的現價 / 今天漲跌 / 昨收 / 來源 + 畫面上那一格 + 來源那一行
        window.__read = () => {
            const by = {};
            for (const it of A.inventory) {
                const m = A._invRowMetrics(it);
                const g = id => { const el = document.getElementById(id); return el ? el.textContent.trim() : null; };
                by[it.symbol] = { p: m.price, pct: +m.todayChgPct.toFixed(2), prev: +(+m.prevClose).toFixed(2), src: it.priceSrc || '', d: it.priceD || '',
                                  domP: g(`invc_price_${it.symbol}`), domPct: g(`invc_tpct_${it.symbol}`) };
            }
            const el = document.getElementById('invPriceSrc');
            return { by, fresh: A._liveFresh(), dd: A._liveDD || null, src: A._invSrcText(), dom: el ? el.textContent : null,
                     domShown: !!el && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none',
                     note: (A._liveStaleNote() || '').replace(/<[^>]+>/g, ''), calls: { ...window.__calls } };
        };
        window.__run = async (lq, yah, fug) => {
            window.__calls = { fugle: 0, yahoo: 0, hist: 0 };
            if (yah) window.__YAH = yah;
            if (fug) window.__FUG = fug;
            if (lq !== undefined) { window.__LQ = lq; await A._loadLiveQuotes(); }
            await A.refreshInventoryPrices();
            return window.__read();
        };
    }, [KLINES]);

    // ═══ ① 08:05:08:02 寫的快照(昨天收盤 + 昨天的漲跌、沒有 dd)═══
    await page.evaluate(([inv]) => { app.inventory = inv; app.renderInventory(); }, [INV()]);
    let R = await page.evaluate(([lq, y]) => window.__run(lq, y, {}), [SNAP_0802, Y_OLD]);
    const all0 = Object.values(R.by).every(x => x.pct === 0);
    ok('① 08:02 寫的快照 ⛔ 當成今天的(_liveFresh = false)', R.fresh === false, JSON.stringify({ fresh: R.fresh, dd: R.dd }));
    ok('① 現價 = 12/03 收盤、今天漲跌全部 0(⛔ 0050 +1.95% 那種昨天的漲跌、⛔ −14% 那種舊昨收)', all0 && R.by['6456'].p === 71.8 && R.by['0050'].p === 99.2, JSON.stringify(R.by));
    ok('① 手機裡存的舊現價(好幾天前盤中 63.9)→ 換成最新一天的收盤 65.2', R.by['2891'].p === 65.2 && R.by['2891'].src === 'close' && R.by['2891'].d === '2026-12-03', JSON.stringify(R.by['2891']));
    ok('① 畫面那一格也是 0.00%', R.by['6456'].domPct === '0.00%' && R.by['2891'].domP === '65.20', JSON.stringify(R.by['6456']) + JSON.stringify(R.by['2891']));
    ok('① 說明寫「開盤前抓的、不是今天的」', /開盤前/.test(R.note) && /不是今天/.test(R.note), R.note);
    ok('⑦a 來源那一行:🌅 還沒開盤 → 現價是 12/03(四) 收盤,而且看得到', /🌅 還沒開盤/.test(R.src) && /12\/03\(四\) 收盤/.test(R.src) && R.dom === R.src && R.domShown, `${R.src} / dom=${R.dom} / shown=${R.domShown}`);
    ok('⑧a 舊檔沒有 dd → _liveDD = null', R.dd === null, R.dd);

    // ═══ ② 09:31:09:30 的快照(dd = 今天);備用報價還是給昨天的(轉址代理的舊快取)═══
    await page.clock.setFixedTime(T('2026-12-04T09:31:00+08:00'));
    R = await page.evaluate(([lq]) => window.__run(lq), [SNAP_0930]);
    const s6 = R.by['6456'], s50 = R.by['0050'], s28 = R.by['2891'];
    ok('② 09:30 快照是今天的(dd 也讀進來)', R.fresh === true && R.dd === '2026-12-04', JSON.stringify({ fresh: R.fresh, dd: R.dd }));
    ok('② GIS-KY 現價 71.1・今天 −0.97%・參考價 71.8(⛔ −14.01%)', s6.p === 71.1 && s6.pct === -0.97 && s6.prev === 71.8 && s6.src === 'snap', JSON.stringify(s6));
    ok('② 0050 參考價 99.20(ETF 50 元以上跳 0.05)・今天 +0.05%', s50.prev === 99.2 && s50.pct === 0.05 && s50.p === 99.25, JSON.stringify(s50));
    ok('② 中信金 64.5・今天 −1.07%(⛔ −11.17%)', s28.p === 64.5 && s28.pct === -1.07, JSON.stringify(s28));
    ok('② 畫面那一格 71.10 / -0.97%', s6.domP === '71.10' && s6.domPct === '-0.97%', JSON.stringify(s6));
    ok('⑤a 有今天的快照 → ⛔ 打備用報價(以前每一輪每一檔都打)', R.calls.yahoo === 0, JSON.stringify(R.calls));
    ok('⑦b 來源那一行:⏱️ 現價是 09:30 的全市場快照 + 沒金鑰 → 告訴你去哪裡填', /⏱️ 現價是 09:30 的全市場快照/.test(R.src) && /富果金鑰/.test(R.src) && R.dom === R.src, R.src);

    // ═══ ③ 手機裡存的舊昨收 ═══
    const M = await page.evaluate(() => {
        const kl = app._invKlineCache['6456'];
        const one = (x) => app._invRowMetrics({ symbol: '6456', shares: 1, cost: 80, currentPrice: 71.8, ...x }).todayChgPct;
        return { kl: !!kl, noDate: +one({ prevCloseLive: 83.5 }).toFixed(2), oldDate: +one({ prevCloseLive: 83.5, prevCloseD: '2026-11-27' }).toFixed(2),
                 today: +one({ prevCloseLive: 72.0, prevCloseD: '2026-12-04' }).toFixed(2) };
    });
    ok('③ 沒日期的舊昨收 83.5 → 不用(K 線 12/03 收盤 71.8 → 0%,⛔ −14.01%)', M.kl && M.noDate === 0, JSON.stringify(M));
    ok('③ 舊日期(11/27)的昨收也不用', M.oldDate === 0, JSON.stringify(M));
    ok('③ 決定性對照:日期是今天的參考價照用(72.0 → −0.28%)', M.today === -0.28, JSON.stringify(M));

    // ═══ ④ 富果:日期是昨天 → 不用;是今天 → 蓋過快照 ═══
    await page.clock.setFixedTime(T('2026-12-04T09:31:30+08:00'));
    R = await page.evaluate(() => {
        window.__KEYS = ['k1'];
        return window.__run(undefined, null, { '6456': { price: 71.8, prevClose: 73.0, date: '2026/12/03' }, '2891': { price: 64.6, prevClose: 65.2, date: '2026/12/04' } });
    });
    ok('④ 富果報價日期是 12/03 → 不用(現價留在快照 71.1)', R.by['6456'].p === 71.1 && R.by['6456'].src === 'snap', JSON.stringify(R.by['6456']));
    ok('④ 富果報價日期是今天 → 蓋過快照(64.6・今天 −0.92%)', R.by['2891'].p === 64.6 && R.by['2891'].src === 'fugle' && R.by['2891'].pct === -0.92, JSON.stringify(R.by['2891']));

    // ═══ ⑤ 快照裡沒有那一檔才打備用報價(只打那一檔),而且日期要是今天 ═══
    await page.clock.setFixedTime(T('2026-12-04T09:32:00+08:00'));
    const noTb = JSON.parse(JSON.stringify(SNAP_0930)); delete noTb.data['1802'];
    R = await page.evaluate(([lq]) => { window.__KEYS = []; return window.__run(lq, null, {}); }, [noTb]);
    ok('⑤b 快照沒有台玻 → 只打台玻那一檔', R.calls.yahoo === 1, JSON.stringify(R.calls));
    ok('⑤b 備用報價是昨天的 → 不用;今天稍早拿到的 68.8 照留(⛔ 被昨天的 68.7 蓋掉)', R.by['1802'].p === 68.8 && R.by['1802'].d === '2026-12-04', JSON.stringify(R.by['1802']));
    R = await page.evaluate(() => window.__run(undefined, { '1802': { price: 68.9, prevClose: 68.7, date: '2026/12/04' } }, {}));
    ok('⑤c 備用報價日期是今天 → 用(68.9・今天 +0.29%)', R.by['1802'].p === 68.9 && R.by['1802'].src === 'yahoo' && R.by['1802'].pct === 0.29, JSON.stringify(R.by['1802']));

    // ═══ ⑥ 15 秒快照輪詢 ═══
    await page.clock.setFixedTime(T('2026-12-04T09:36:00+08:00'));
    await page.evaluate(() => window.__run(undefined, null, { '2891': { price: 64.7, prevClose: 65.2, date: '2026/12/04' } }));   // 中信金 09:36 富果(比 09:35 的快照新)
    R = await page.evaluate(async ([lq]) => {
        window.__LQ = lq;
        const realSI = window.setInterval; let cb = null;
        window.setInterval = (f) => { cb = f; return 0; };
        try { app._startLiveQuotePoll(); } finally { window.setInterval = realSI; }
        const ns = app.navStack.slice(); app.navStack.push('inv');
        window.__calls = { fugle: 0, yahoo: 0, hist: 0 };
        try { await cb(); } finally { app.navStack = ns; }
        return { ...window.__read(), hasCb: !!cb };
    }, [SNAP_0935]);
    ok('⑥ 新快照 → 庫存現價跟著換(GIS-KY 71.3・今天 −0.70%)', R.hasCb && R.by['6456'].p === 71.3 && R.by['6456'].pct === -0.70 && R.by['6456'].domP === '71.30', JSON.stringify(R.by['6456']));
    ok('⑥ 0050 / 台玻也換(99.3 / 68.9)', R.by['0050'].p === 99.3 && R.by['1802'].p === 68.9, JSON.stringify([R.by['0050'], R.by['1802']]));
    ok('⑥ ⛔ 打任何報價 API(富果 / 備用 / K 線都 0 次)', R.calls.fugle === 0 && R.calls.yahoo === 0 && R.calls.hist === 0, JSON.stringify(R.calls));
    ok('⑥ 比較新的富果價(09:36 中信金 64.7)⛔ 被 09:35 的快照蓋掉', R.by['2891'].p === 64.7 && R.by['2891'].src === 'fugle', JSON.stringify(R.by['2891']));

    // ═══ ⑦ 來源那一行其他幾種 ═══
    const F = await page.evaluate(() => {
        const keep = app.inventory.map(it => ({ ...it }));
        app.inventory.forEach(it => { it.priceSrc = 'fugle'; it.priceD = '2026-12-04'; it.priceTs = Date.now(); });
        const t = app._invSrcText();
        app.inventory = keep;
        return t;
    });
    ok('⑦c 全部是今天的富果價(盤中)→ ⚡ 現價跟著富果盤中即時跳動', /⚡ 現價跟著富果盤中即時跳動/.test(F), F);
    // 週末:週六 10:00,快照是 12/04 的、富果是 12/04 的 → 今天休市、現價 = 12/04(五)收盤、今天漲跌 0
    await page.clock.setFixedTime(T('2026-12-05T10:00:00+08:00'));
    R = await page.evaluate(() => window.__run(undefined, null, { '6456': { price: 71.4, prevClose: 71.8, date: '2026/12/04' }, '2891': { price: 64.9, prevClose: 65.2, date: '2026/12/04' },
                                                                 '0050': { price: 99.4, prevClose: 99.2, date: '2026/12/04' }, '1802': { price: 69.0, prevClose: 68.7, date: '2026/12/04' } }));
    ok('⑦d 週六:📅 今天休市 → 現價是 12/04(五) 收盤', /📅 今天休市/.test(R.src) && /12\/04\(五\) 收盤/.test(R.src), R.src);
    ok('⑦d 週六:現價 = 週五收盤、今天漲跌 0', R.fresh === false && R.by['6456'].p === 71.4 && Object.values(R.by).every(x => x.pct === 0), JSON.stringify(R.by));
    // 放假日:12/04 10:01、快照 10:00 寫的但內容是 12/03(dd)→ 不新鮮、今天休市
    await page.clock.setFixedTime(T('2026-12-04T10:01:00+08:00'));
    await page.evaluate(([inv]) => { app.inventory = inv; app.renderInventory(); }, [INV()]);
    R = await page.evaluate(([lq, y]) => window.__run(lq, y, {}), [SNAP_HOL, Y_OLD]);
    ok('⑧b 放假日:快照 10:00 寫的、內容是 12/03 → ⛔ 當成今天的', R.fresh === false && R.dd === '2026-12-03', JSON.stringify({ fresh: R.fresh, dd: R.dd }));
    ok('⑧b 說明寫「內容是 12/03(四) 的」', /內容是 12\/03\(四\) 的/.test(R.note), R.note);
    ok('⑦e 放假日:📅 今天休市 → 現價是 12/03(四) 收盤、今天漲跌 0', /📅 今天休市/.test(R.src) && /12\/03\(四\) 收盤/.test(R.src) && Object.values(R.by).every(x => x.pct === 0), `${R.src} ${JSON.stringify(R.by)}`);
    // 盤中、一個今天的報價都拿不到
    await page.evaluate(([inv]) => { app.inventory = inv; app._liveQuotes = {}; app._liveUpdated = null; app._liveDD = null; app.renderInventory(); }, [INV()]);
    R = await page.evaluate(([y]) => window.__run(undefined, y, {}), [Y_OLD]);
    ok('⑦f 盤中抓不到今天的價 → ⏳ 先顯示 12/03(四) 收盤,會自動再試(⛔ 寫「還沒開盤」)', /⏳ 還沒拿到今天的價/.test(R.src) && /12\/03\(四\) 收盤/.test(R.src) && !/還沒開盤/.test(R.src), R.src);

    // ═══ ⑨ 參考價對到跳動單位 ═══
    const K = await page.evaluate(() => [app._refTick('0050', 99.2004), app._refTick('00878', 21.6789), app._refTick('2330', 1452.4), app._refTick('6456', 71.7964), app._refTick('5483', 154.489), app._refTick('2891', 0)]);
    ok('⑨ 參考價對到跳動單位(0050 99.2・00878 21.68・2330 1450・6456 71.8・5483 154.5・0 → null)', JSON.stringify(K) === JSON.stringify([99.2, 21.68, 1450, 71.8, 154.5, null]), JSON.stringify(K));

    ok('全程無 pageerror', !errs.length, errs.join(' | '));
    await ctx.close();
} finally {
    await browser.close();
    try { fs.unlinkSync(TMP); } catch (_) {}
}
console.log(FAIL.length ? `\n❌ ${FAIL.length} 條失敗` : '\n✅ test_invprice 全過');
process.exit(FAIL.length ? 1 : 0);

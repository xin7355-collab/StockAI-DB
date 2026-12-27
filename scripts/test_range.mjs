#!/usr/bin/env node
/**
 * 📏 V83.1.2 落點區間(個股機率卡頂端那把尺)守門
 *   ① `_RANGE_TABLE` 形狀:方法 A、切點 = lib_prob.AMP_CUTS、分位數由小到大、越會跳的檔區間越寬
 *   ② ⭐ App 的 `_rangeQ` 是 lib_prob.rangeQ 的抄本 → 逐項比對(五種波動 × 各天期、兩種欄名、資料不足 / 壞掉回 null)
 *   ③ 畫面價位 = 收盤 × (1 + 分位數);金額 = `_netPL(收盤, 最差一成價, 股數)`;有庫存用實際股數
 *   ④ 5~6 碼(沒檢查過的範圍)不顯示區間;⑤ 同一張卡⛔ 不再出現另一個「一半落在」;⑥ 分頁切得動
 * 注入:INJECT=p25(最差一成拿錯欄)/ noshares(不看庫存)/ cell(列裡用 72 格分位數)/ etf(拿掉 4 碼守門)/ badge(價位尺掛回徽章)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { rangeQ, amp20, AMP_CUTS } from './lib_prob.mjs';
import { badOf } from './lib_retailbad.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIG = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
let SRC = ORIG;
const INJ = process.env.INJECT || '';
const swap = (a, b) => { SRC = SRC.replace(a, b); };
if (INJ === 'p25') swap('const p10 = px(q[0]), p25 = px(q[1])', 'const p10 = px(q[1]), p25 = px(q[1])');
if (INJ === 'noshares') swap("const mine = this._myShares(sym), sh = mine || 1000;", 'const mine = null, sh = 1000;');
if (INJ === 'cell') swap('八成落在 <b class="text-gray-200">${sgn(rq[0])}% ~ ${sgn(rq[4])}%</b>', '八成落在 <b class="text-gray-200">${sgn(r[4])}% ~ ${sgn(r[6])}%</b>');
if (INJ === 'etf') { swap("if (!(pC > 0) || !/^\\d{4}$/.test(String(sym || ''))) return '';", "if (!(pC > 0)) return '';"); swap("const four = /^\\d{4}$/.test(String(sym || ''));", 'const four = true;'); }
if (INJ === 'badge') swap("kind: 'pos', noFill: true, noBadge: true,", "kind: 'pos', noFill: true,");
if (INJ && SRC === ORIG) { console.log('❌ 注入沒有注進去'); process.exit(1); }

const fails = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  → ' + JSON.stringify(e).slice(0, 300)}`); if (!c) fails.push(n); };

let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
const exe = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
const errs = [];
page.on('pageerror', e => errs.push(e.message));
await page.addInitScript(() => {
    const noop = () => inst;
    const inst = new Proxy({}, { get: (_t, k) => (k === 'getWidth' || k === 'getHeight') ? (() => 300) : noop });
    Object.defineProperty(window, 'echarts', { value: new Proxy({}, { get: (_t, k) => k === 'init' ? (() => inst) : (k === 'graphic' ? {} : noop) }), writable: true, configurable: true });
});
await page.route('**/*', r => (r.request().url().startsWith('file://') ? r.continue() : r.abort()));
const TMP = path.join(ROOT, '.test_range.html');
fs.writeFileSync(TMP, SRC);
try {
    await page.goto('file://' + TMP, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof app !== 'undefined' && typeof app._rangeQ === 'function' && app._RANGE_TABLE && app._PROB_TABLE, null, { timeout: 60000 });

    // ① 表的形狀
    const T = await page.evaluate(() => app._RANGE_TABLE);
    ok('① 方法 A、切點 = lib_prob.AMP_CUTS', T.method === 'A' && JSON.stringify(T.cuts) === JSON.stringify(AMP_CUTS), [T.method, T.cuts]);
    ok('①b 天期 1/3/5/10/20、每個天期 5 檔、每檔 5 個分位數', JSON.stringify(T.hz) === '[1,3,5,10,20]' && T.q.length === 5 && T.q.every(h => h.length === 5 && h.every(z => z.length === 5)), [T.hz, T.q.length]);
    ok('①c 分位數由小到大', T.q.every(h => h.every(z => z.every((v, i) => i === 0 || v >= z[i - 1]))), T.q[4]);
    ok('①d ⭐ 越會跳的那一檔,八成區間越寬(每個天期)', T.q.every(h => h.every((z, i) => i === 0 || (z[4] - z[0]) > (h[i - 1][4] - h[i - 1][0]))), T.q[4]);

    // 合成 K 線:振幅固定 amp(%)
    const mk = (amp, n = 40, p0 = 100) => Array.from({ length: n }, (_, i) => { const c = p0 * (1 + 0.001 * i); return { date: new Date(Date.UTC(2026, 9, 1) + i * 86400000).toISOString().slice(0, 10), open: c, high: c * (1 + amp / 200), low: c * (1 - amp / 200), close: c, volume: 1000 }; });
    const AMPS = [0.8, 1.7, 2.4, 3.5, 6.0];
    const toHLC = R => R.map(r => ({ h: r.high, l: r.low, c: r.close }));
    const app2 = await page.evaluate(({ rows }) => rows.map(R => [1, 3, 5, 10, 20].map(h => app._rangeQ(R, h))), { rows: AMPS.map(a => mk(a)) });
    const lib2 = AMPS.map(a => [1, 3, 5, 10, 20].map(h => rangeQ(T, toHLC(mk(a)), h)));
    ok('② ⭐ App `_rangeQ` 跟 lib_prob.rangeQ 逐項一致(5 種波動 × 5 天期)', JSON.stringify(app2) === JSON.stringify(lib2) && app2.every(x => x.every(Boolean)), [app2[0][4], lib2[0][4]]);
    ok('②b 🚧 五種波動真的落在五個不同的檔(⛔ 否則上一條沒有鑑別力)', new Set(lib2.map(x => JSON.stringify(x[4]))).size === 5, lib2.map(x => x[4]));
    const edge = await page.evaluate(({ R }) => [
        app._rangeQ(R.slice(-19), 20),                                             // 不到 20 根
        app._rangeQ(R.map((r, i) => (i === R.length - 3 ? { ...r, low: 0 } : r)), 20), // 中間有一根壞的
        app._rangeQ(R.map(r => ({ h: r.high, l: r.low, c: r.close })), 20),          // 欄名 h/l/c
    ].map(x => x && x.length), { R: mk(2.4) });
    ok('②c 資料不足 / 有壞掉的 K → null;欄名 h/l/c 也讀得到', edge[0] == null && edge[1] == null && edge[2] === 5, edge);

    // ③ 畫面
    const R = await page.evaluate(({ rows }) => {
        const twii = Array.from({ length: 300 }, (_, i) => ({ date: '2026-01-01', close: 100 + i * 0.5 }));
        app._twiiKlineCache = { rows: twii, at: Date.now() };
        // 機率表要 250 根以上:前面補一段同樣振幅的走勢
        const data = rows;
        const text = h => { const d = document.createElement('div'); d.innerHTML = h; return d; };
        const view = sym => text(app._probBox(sym, { mode: 'full', data }));
        app.inventory = [];
        const a = view('2330');
        app.inventory = [{ symbol: '2330', shares: 2000 }];
        const b = view('2330');
        app.inventory = [];
        const c = view('00878');
        const last = data[data.length - 1], pC = last.close;
        const q = h => app._rangeQ(data, h);
        const fP = v => app._rpFmt(v, v < 100 ? 2 : 1);
        const exp = [1, 5, 20].map(h => { const z = q(h), p10 = pC * (1 + z[0] / 100), p90 = pC * (1 + z[4] / 100); return { h, band: `${fP(p10)} ~ ${fP(p90)}`, p10: fP(p10), loss1: Math.abs(app._netPL(pC, p10, 1000)), loss2: Math.abs(app._netPL(pC, p10, 2000)) }; });
        const sg = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
        const expRow = [1, 3, 5, 10, 20].map(h => { const z = q(h); return `八成落在 ${sg(z[0])}% ~ ${sg(z[4])}%`; });
        const grab = d => ({
            has: !!d.querySelector('[data-probrange]'),
            amp: (d.querySelector('[data-ramp]') || {}).textContent || '',
            badge: !!d.querySelector('[data-gauge="range"] [data-badge], [data-gauge="range"] .text-sky-300'),
            band: [1, 5, 20].map(h => (d.querySelector(`[data-rband="${h}"]`) || {}).textContent),
            loss: [1, 5, 20].map(h => (d.querySelector(`[data-rloss="${h}"]`) || {}).textContent || ''),
            rows: [1, 3, 5, 10, 20].map(h => (d.querySelector(`[data-r80="${h}"]`) || {}).textContent || ''),
            all: d.textContent,
            gaugeText: [...d.querySelectorAll('[data-gauge="range"]')].map(x => x.textContent.replace(/\s+/g, ' ')).join(' | '),
        });
        // ⑥ 分頁:掛到畫面上按一下
        const host = document.createElement('div'); document.body.appendChild(host); host.innerHTML = a.innerHTML;
        const vis = () => [...host.querySelectorAll('[data-rh]')].map(x => `${x.dataset.rh}:${x.style.display === 'none' ? 0 : 1}`).join(',');
        const before = vis(); const btn = host.querySelector('[data-rtab="1"]'); btn && btn.click(); const after = vis();
        const ticks = [...host.querySelectorAll('[data-rh="20"] [data-tick]')].map(x => x.textContent.replace(/\s+/g, ''));
        host.remove(); app._probRangeH = null;
        return { a: grab(a), b: grab(b), c: grab(c), exp, expRow, before, after, ticks };
    }, { rows: mk(2.4, 400) });
    ok('③ 卡上有區間尺', R.a.has, R.a.all.slice(0, 200));
    ok('③b ⭐ 明天 / 5 天 / 20 天的價位 = 收盤 ×(1 + 分位數)', R.exp.every((e, i) => R.a.band[i] === e.band), [R.a.band, R.exp.map(e => e.band)]);
    ok('③c ⭐ 最差一成那一句:沒庫存用「一張」,金額 = _netPL(收盤, 最差一成價, 1000)', R.exp.every((e, i) => R.a.loss[i].includes('一張') && R.a.loss[i].includes(e.loss1.toLocaleString('en-US')) && R.a.loss[i].includes(e.p10)), [R.a.loss, R.exp.map(e => e.loss1)]);
    ok('③d ⭐ 有庫存用實際股數(2 張)', R.exp.every((e, i) => R.b.loss[i].includes('你這 2 張') && R.b.loss[i].includes(e.loss2.toLocaleString('en-US'))), [R.b.loss, R.exp.map(e => e.loss2)]);
    ok('③e 五個天期那幾列印的「八成落在」= 同一組分位數', R.expRow.every((t, i) => R.a.rows[i].replace(/\s+/g, ' ') === t), [R.a.rows, R.expRow]);
    ok('③f 尺上標的是最差一成 / 最好一成', R.ticks.length === 2 && /最差一成/.test(R.ticks[0]) && /最好一成/.test(R.ticks[1]), R.ticks);
    const ampWant = amp20(toHLC(mk(2.4, 400)), 399).toFixed(1);
    ok('③g 寫出用哪一個波動算(= lib_prob.amp20)', R.a.amp.includes(`平均 ${ampWant}%`), [R.a.amp, ampWant]);
    ok('③h 價位尺⛔ 不掛「強 / 中 / 弱」徽章', !R.a.badge && !/(^|\s)[強中弱](\s|$)/.test(R.a.gaugeText), R.a.gaugeText);
    ok('④ 5 碼 ETF(沒檢查過)⛔ 不給區間', !R.c.has && R.c.rows.every(x => !x) && !/八成落在 [+−]/.test(R.c.all), R.c.rows);
    ok('④b 但卡片其他部分照常(漲 / 平 / 跌還在)', /贏大盤/.test(R.c.all), R.c.all.slice(0, 120));
    ok('⑤ ⛔ 同一張卡不再有另一個「一半落在」(只有尺上那段藍色)', !/一半落在/.test(R.a.all) && /藍色那段是一半/.test(R.a.all), '');
    ok('⑥ 按「明天」→ 只顯示明天那一段', /1:0.*20:1/.test(R.before) && R.after === '1:1,5:0,20:0', [R.before, R.after]);
    ok('⑦ ⛔ 研究字樣', badOf(R.a.all).length === 0, badOf(R.a.all));
    ok('⑧ 無 pageerror', errs.length === 0, errs.slice(0, 2));
} finally {
    await browser.close();
    try { fs.unlinkSync(TMP); } catch (_) {}
}
console.log(fails.length ? `\n❌ TEST_RANGE_FAIL ${fails.length} 條` : '\n✅ TEST_RANGE_PASS');
process.exit(fails.length ? 1 : 0);

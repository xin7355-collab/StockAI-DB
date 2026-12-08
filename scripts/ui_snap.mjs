#!/usr/bin/env node
/**
 * 🎨 離線截圖 + 量測(2026-12-08 外觀翻新用;巡邏 / 截圖工具,exit 0,⛔ 進四驗證)
 *
 * 為什麼要有它:沙箱連不到 cdn.tailwindcss.com / cdn.jsdelivr.net / github.io(proxy 403)
 *   → 直接開 index.html 是「沒有 Tailwind 的畫面」= 假的(ui.md 陷阱 #40);lib_rwdshim 只補版面幾何、⛔ 補顏色。
 * 做法(⛔ 改 index.html / pro.html 一個字):
 *   ① Tailwind:tools/ui 的 tailwindcss@3.4.19 掃 index.html 原始碼編出 CSS(預設主題 = Play CDN 沒設定時那一套);
 *      攔截 cdn.tailwindcss.com → 回一段 JS,DOMContentLoaded 時把 CSS 加到 <head> 最後(= CDN 實際插入的位置,
 *      跟 test_contrast 同一個假設:同特異度時 Tailwind 會贏前面的 <style>)。動態拼出來的顏色 class 用 safelist 補。
 *   ② ECharts 5.5.0:攔 jsDelivr → 回 tools/ui/node_modules 那份(同版本)。③ SortableJS:回空替身(截圖用不到拖拉)。
 *   ④ 其他外部網址一律擋掉(⛔ 等逾時)。⑤ data/ 用本機的(先 `bash scripts/fetch_testdata.sh`)。
 * 量測(每頁):文字對比 < 4.5:1(大字 < 3:1)的元素、看得見的可點元素 < 44×44、畫面內「點不準」(= test_tap44:中心 ±21px 點不到自己)、字 < 10px、
 *   橫向溢出(scrollTo(80,0) 後 scrollX > 2;⛔ 用 scrollWidth —— ui.md)。
 *
 * 用法:
 *   npm ci --prefix tools/ui                       # 第一次(依賴不在 → exit 1 並印這行)
 *   node scripts/ui_snap.mjs --out .ui-audit/shots/before [--pages app,pro] [--land] [--dpr 2] [--scroll 2]
 *        [--src index.html] [--pro-src pro.html] [--only desk,inv,…]
 * 產出:<out>/<頁>.png(--scroll N:多截 N 張往下捲的)、<out>/metrics.json、終端機摘要。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d; };
const has = k => process.argv.includes(k);
const OUT = path.resolve(ROOT, arg('--out', '.ui-audit/shots/now'));
const PAGES = String(arg('--pages', 'app,pro')).split(',');
const ONLY = arg('--only') ? new Set(String(arg('--only')).split(',')) : null;
const DPR = +arg('--dpr', 1) || 1;
const SCROLL = Math.max(0, Math.min(5, +arg('--scroll', 0) || 0));
const SRC = path.resolve(ROOT, arg('--src', 'index.html'));
const PRO_SRC = path.resolve(ROOT, arg('--pro-src', 'pro.html'));
const LAND = has('--land');

const req = createRequire(path.join(ROOT, 'tools/ui/package.json'));
let tailwindcss, postcss, ECHARTS;
try {
    tailwindcss = req('tailwindcss'); postcss = req('postcss');
    ECHARTS = fs.readFileSync(req.resolve('echarts/dist/echarts.min.js'), 'utf8');
} catch (e) {
    console.error('🚨 tools/ui 的依賴不在 → 先跑:npm ci --prefix tools/ui\n   (' + String(e.message).split('\n')[0] + ')');
    process.exit(1);
}
if (!fs.existsSync(path.join(ROOT, 'data', '2330.json'))) {
    console.error('🚨 沒有 data/2330.json → 先跑:bash scripts/fetch_testdata.sh');
    process.exit(1);
}

// ── ① Tailwind:掃原始碼編 CSS(結果照原始碼雜湊快取在系統暫存資料夾)
const COLORS = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
async function twCss(html) {
    const key = crypto.createHash('sha1').update(html).digest('hex').slice(0, 16);
    const cache = path.join(os.tmpdir(), `ui_snap_tw_${key}.css`);
    if (fs.existsSync(cache)) return fs.readFileSync(cache, 'utf8');
    const cfg = {
        content: [{ raw: html, extension: 'html' }],
        // 程式裡用字串拼出來的顏色 class(`text-${c}-400`)掃不到 → 用 safelist 補(Play CDN 是看 DOM 現場編,所以它有)
        safelist: [{ pattern: new RegExp(`^(text|bg|border)-(${COLORS})-(50|100|200|300|400|500|600|700|800|900|950)$`) }],
    };
    const r = await postcss([tailwindcss(cfg)]).process('@tailwind base;@tailwind components;@tailwind utilities;', { from: undefined });
    fs.writeFileSync(cache, r.css);
    return r.css;
}
const twInject = css => `(function(){var c=${JSON.stringify(css)};function a(){if(document.getElementById('__tw_offline'))return;var s=document.createElement('style');s.id='__tw_offline';s.textContent=c;document.head.appendChild(s);}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',a);else a();})();`;
const SORTABLE_STUB = 'window.Sortable={create:function(){return{destroy:function(){},option:function(){}}}};';

// ── 量測(在頁面裡跑)
const PROBE = () => {
    const rgba = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[,\s/]+/).filter(Boolean).map(parseFloat); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
    const lum = c => { const v = c.slice(0, 3).map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const over = (top, bot) => { const a = top[3]; return [0, 1, 2].map(i => top[i] * a + bot[i] * (1 - a)).concat(1); };
    const vis = el => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return false; } return true; };
    const opac = el => { let o = 1; for (let e = el; e && e !== document.documentElement; e = e.parentElement) o *= +getComputedStyle(e).opacity; return o; };
    const bgOf = el => { const stack = []; for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; } } let b = [255, 255, 255, 1]; for (let i = stack.length - 1; i >= 0; i--) b = over(stack[i], b); return b; };
    const desc = el => (el.id ? '#' + el.id : el.tagName.toLowerCase()) + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '');
    const out = { text: 0, low: [], small: 0, taps: 0, tiny: [], hit: 0, miss: [], coarse: matchMedia('(pointer: coarse)').matches };
    const seen = new Set();
    for (const el of document.querySelectorAll('body *')) {
        if (!el.childNodes.length) continue;
        const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
        if (!own || !vis(el)) continue;
        const s = getComputedStyle(el), fs = parseFloat(s.fontSize), fw = +s.fontWeight || 400;
        out.text++;
        if (fs < 10) out.small++;
        if (opac(el) < 0.75) continue;                                   // 停用 / 淡化中的(WCAG 不要求)
        const fg = rgba(s.color); if (!fg) continue;
        const bg = bgOf(el), r = ratio(over(fg, bg), bg);
        const big = fs >= 24 || (fs >= 18.66 && fw >= 700), need = big ? 3 : 4.5;
        if (r < need) { const k = desc(el) + '|' + own.slice(0, 12); if (!seen.has(k)) { seen.add(k); out.low.push({ el: desc(el), r: +r.toFixed(2), need, px: +fs.toFixed(1), t: own.slice(0, 24) }); } }
    }
    const CLICK = 'button,a[href],input:not([type=hidden]),select,textarea,[onclick],[role=button],.cursor-pointer,summary';
    for (const el of document.querySelectorAll(CLICK)) {
        if (!vis(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > innerHeight * 4) continue;               // 只看畫面附近(長頁面不全量)
        out.taps++;
        if (r.width < 44 || r.height < 44) out.tiny.push({ el: desc(el), w: Math.round(r.width), h: Math.round(r.height), t: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 16) });
        // 點擊範圍(= test_tap44 的定義):中心往上下左右各 21px 點下去都點到它自己(看不見的外擴 ::after 也算)—— 只量整顆在畫面裡的
        if (r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth) {
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            const pts = [[cx - 21, cy], [cx + 21, cy], [cx, cy - 21], [cx, cy + 21]].filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
            out.hit++;
            if (!pts.every(([x, y]) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); })) out.miss.push({ el: desc(el), w: Math.round(r.width), h: Math.round(r.height), t: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 16) });
        }
    }
    window.scrollTo(80, 0); out.scrollX = window.scrollX; window.scrollTo(0, 0);
    out.low.sort((a, b) => a.r - b.r); out.low = out.low.slice(0, 40); out.lowN = seen.size;
    out.tinyN = out.tiny.length; out.tiny = out.tiny.slice(0, 40); out.missN = out.miss.length; out.miss = out.miss.slice(0, 40);
    return out;
};

let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
const exe = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
fs.mkdirSync(OUT, { recursive: true });
const metrics = { at: new Date().toISOString(), dpr: DPR, pages: {} };

async function newCtx(w, h, css) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: DPR, hasTouch: true, isMobile: w < 600 });
    await ctx.route('**/*', route => {
        const u = route.request().url();
        if (u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
        if (/cdn\.tailwindcss\.com/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: css ? twInject(css) : '' });
        if (/echarts@5\.5\.0\/dist\/echarts(\.min)?\.js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: ECHARTS });
        if (/sortablejs/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SORTABLE_STUB });
        return route.abort();
    });
    return ctx;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function shoot(page, name, scrollSel) {
    if (ONLY && !ONLY.has(name)) return;
    const f = path.join(OUT, name.replace(/[^\w.-]+/g, '_') + '.png');
    await page.screenshot({ path: f });
    for (let k = 1; k <= SCROLL; k++) {
        await page.evaluate(([sel, k]) => { const e = sel && document.querySelector(sel); const y = k * innerHeight * 0.9; if (e && e.scrollHeight > e.clientHeight) e.scrollTop = y; else window.scrollTo(0, y); }, [scrollSel, k]);
        await sleep(250);
        await page.screenshot({ path: f.replace(/\.png$/, `_${k}.png`) });
    }
    await page.evaluate(sel => { const e = sel && document.querySelector(sel); if (e) e.scrollTop = 0; window.scrollTo(0, 0); }, scrollSel);
    metrics.pages[name] = await page.evaluate(PROBE);
}

// ── 散戶 App
async function runApp(w, h, tag) {
    const html = fs.readFileSync(SRC, 'utf8'), css = await twCss(html);
    // 測試慣例:複製到 repo 根目錄(同源才讀得到 data/;/.test_*.html 在 .gitignore)
    const tmp = path.join(ROOT, `.test_uisnap_${process.pid}.html`); fs.writeFileSync(tmp, html);
    const ctx = await newCtx(w, h, css), page = await ctx.newPage();
    const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 140)));
    try {
        await page.goto(pathToFileURL(tmp).href, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof app !== 'undefined' && typeof app.switchAppTab === 'function', null, { timeout: 30000 });
        await sleep(3500);
        const tw = await page.evaluate(() => !!document.getElementById('__tw_offline') && getComputedStyle(document.body).backgroundColor);
        if (!tw) console.log('🚧 Tailwind 沒有注入成功 → 這一輪的顏色不可信');
        for (const t of ['desk', 'inv', 'fav', 'radar', 'hunt']) { await page.evaluate(t => { try { app.switchAppTab(t); } catch (_) {} }, t); await sleep(1800); await shoot(page, `${tag}app_${t}`, '#appMainArea'); }
        await page.evaluate(() => { try { app.switchAppTab('market'); } catch (_) {} }); await sleep(1500);
        for (const s of ['idx', 'tw', 'rot', 'global']) { await page.evaluate(s => { try { app.switchMarketSubTab(s); } catch (_) {} }, s); await sleep(1800); await shoot(page, `${tag}app_market_${s}`, '#appMainArea'); }
        await page.evaluate(async () => { app.switchAppTab('diag'); await app.analyze('2330'); }); await sleep(5000);
        for (const s of ['strategy', 'report', 'live', 'daytrade', 'chart', 'chip', 'corp']) { await page.evaluate(s => { app.switchAppTab('diag'); try { app.switchSubTab(s); } catch (_) {} }, s); await sleep(1800); await shoot(page, `${tag}app_stock_${s}`, '#appMainArea'); }
        await page.evaluate(() => { try { app.switchAppTab('desk'); app.openSettings(); } catch (_) {} }); await sleep(1500);
        await shoot(page, `${tag}app_settings`, '#settingsModal .modal-content');
        metrics.pages[`${tag}app_pageerror`] = errs.slice(0, 5);
    } finally { await ctx.close(); fs.rmSync(tmp, { force: true }); }
}
// ── 產業作戰室(沒有 Tailwind;ECharts 照樣攔)
async function runPro(w, h, tag) {
    const tmp = path.join(ROOT, `.test_uisnap_pro_${process.pid}.html`); fs.copyFileSync(PRO_SRC, tmp);
    const ctx = await newCtx(w, h, null), page = await ctx.newPage();
    const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 140)));
    try {
        await page.goto(pathToFileURL(tmp).href, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof PRO !== 'undefined' && typeof PRO.switchTab === 'function', null, { timeout: 30000 });
        await sleep(3000);
        for (const t of ['home', 'rot', 'mind', 'conf', 'fish', 'pick', 'audit', 'lab', 'col']) { await page.evaluate(t => { try { PRO.navGo ? PRO.navGo(t) : PRO.switchTab(t); } catch (_) { try { PRO.switchTab(t); } catch (__) {} } }, t); await sleep(2500); await shoot(page, `${tag}pro_${t}`, null); }
        metrics.pages[`${tag}pro_pageerror`] = errs.slice(0, 5);
    } finally { await ctx.close(); fs.rmSync(tmp, { force: true }); }
}

try {
    if (PAGES.includes('app')) await runApp(390, 844, '');
    if (PAGES.includes('pro')) await runPro(390, 844, '');
    if (LAND) { if (PAGES.includes('app')) await runApp(844, 390, 'land_'); if (PAGES.includes('pro')) await runPro(844, 390, 'land_'); }
} finally { await browser.close(); }

fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 1));
let lowT = 0, tinyT = 0, smallT = 0, missT = 0, ovf = [];
for (const [k, m] of Object.entries(metrics.pages)) {
    if (!m || Array.isArray(m)) continue;
    lowT += m.lowN; tinyT += m.tinyN; smallT += m.small; missT += m.missN; if (m.scrollX > 2) ovf.push(k);
    console.log(`${k.padEnd(26)} 字 ${String(m.text).padStart(4)}・對比不夠 ${String(m.lowN).padStart(3)}・< 10px ${String(m.small).padStart(3)}・可點 ${String(m.taps).padStart(3)}(< 44px ${m.tinyN}・畫面內點不準 ${m.missN}/${m.hit})${m.scrollX > 2 ? '・⚠️ 橫向溢出' : ''}`);
}
const pe = Object.entries(metrics.pages).filter(([k, v]) => Array.isArray(v) && v.length);
console.log(`\n合計:對比不夠 ${lowT}・< 10px ${smallT}・可點 < 44px ${tinyT}・畫面內點不準 ${missT}・橫向溢出 ${ovf.length ? ovf.join(' ') : '0'}${pe.length ? `・pageerror ${pe.map(([k, v]) => k + ':' + v.length).join(' ')}` : ''}`);
console.log(`📁 ${path.relative(ROOT, OUT)}/(截圖 + metrics.json)`);

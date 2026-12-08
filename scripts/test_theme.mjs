#!/usr/bin/env node
/**
 * 🎨 V83.0.0 外觀翻新(兩頁同一版)的代幣(THEME v1)—— 散戶 App(index.html)與產業作戰室(pro.html)同一套
 *   使用者 2026-12-08:兩頁都改・外觀翻新(顏色 / 字級 / 間距 / 觸控 / 對比,卡片位置與功能不動)・深色券商風再精緻
 *
 * 釘住:
 *   ① 兩頁的 THEME v1 區塊一字不差(⛔ 改一邊忘一邊 —— 從 App 點「產」進作戰室像換了一個 App,就是以前兩套色的樣子)
 *   ② 代幣本身:五階文字在底 / 卡 / 浮起三層上都 ≥ 4.5:1;漲紅 / 跌綠 / 盤勢金當文字也 ≥ 4.5:1;漲跌兩色分得開
 *   ③ 規則面:⛔ 外載字型(@import / fonts.googleapis);翻新那兩段 ⛔ 漸層;作戰室 --up 只定義一次(在代幣裡)、--bg2 有定義
 *   ④ 真的生效(不靠 Tailwind —— 對應寫在 App 自己的 <style>,沙箱也量得到):
 *      App:底色 = --ink、bg-[#161b22] → --slate、text-gray-400 → --t3、底部分頁選中 = 盤勢金、鍵盤 Tab 有焦點框、
 *           庫存標題列不再一個字一行(nowrap + wrap)
 *      作戰室:--dim / --dim2 解析成 --t4 / --t5、選中的分頁 = 盤勢金、背景光暈拿掉
 *   ⑤ 作戰室淡字對比:--dim2 在 --bg 上 ≥ 4.5:1(以前 2.5:1 —— 那就是量到 1,208 處字太淡的原因)
 * INJECT=1:三種壞寫法各自要紅(拿掉卡片底的對應 / 只改作戰室一個代幣 / 作戰室淡字改回舊值)
 * 跑法:node scripts/test_theme.mjs ・INJECT=1 node scripts/test_theme.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IDX0 = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const PRO0 = fs.readFileSync(path.join(ROOT, 'pro.html'), 'utf8');
const M0 = '/* ===== 🎨 THEME v1', M1 = '/* ===== /THEME v1 ===== */';

const INJ = {
    nomap: ['index', ':root .bg-\\[\\#161b22\\] { background-color: var(--slate); }', ''],
    drift: ['pro', '--t4: #8c99aa;', '--t4: #8c99ab;'],
    dimback: ['pro', '--dim:var(--t4); --dim2:var(--t5);', '--dim:var(--t4); --dim2:#495669;'],
};

const hex = h => { h = h.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
const lum = c => { const v = c.map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const rgb = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); return m ? m[1].split(/[,\s/]+/).filter(Boolean).slice(0, 3).map(Number) : null; };

async function run(IDX, PRO) {
    const fails = [];
    const ok = (n, c, e = '') => { if (!process.env.QUIET) console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 300)}`); if (!c) fails.push(n); };
    const blk = t => { const a = t.indexOf(M0), b = t.indexOf(M1); return a >= 0 && b > a ? t.slice(a, b + M1.length) : null; };
    const bi = blk(IDX), bp = blk(PRO);
    ok('① 兩頁的 THEME v1 區塊都在、而且一字不差', !!bi && !!bp && bi === bp, !bi || !bp ? '缺區塊' : '兩邊不一樣');
    const tok = {}; for (const m of String(bi || '').matchAll(/--([a-z0-9]+):\s*(#[0-9a-f]{6})/gi)) tok[m[1]] = hex(m[2]);
    const need = ['ink', 'slate', 'slate2', 'rule', 'hair', 't1', 't2', 't3', 't4', 't5', 'up', 'down', 'gold', 'focus'];
    ok('② 代幣齊全(底 / 卡 / 浮起 / 框 / 分隔 / 五階文字 / 漲 / 跌 / 金 / 焦點)', need.every(k => tok[k]), need.filter(k => !tok[k]).join(','));
    if (need.every(k => tok[k])) {
        const bad = [];
        for (const t of ['t1', 't2', 't3', 't4', 't5', 'up', 'down', 'gold']) for (const b of ['ink', 'slate', 'slate2']) { const r = ratio(tok[t], tok[b]); if (r < 4.5) bad.push(`${t}/${b} ${r.toFixed(2)}`); }
        ok('② 五階文字與漲 / 跌 / 金在底、卡、浮起三層上都 ≥ 4.5:1', !bad.length, bad.join(' ・'));
        const order = ['t1', 't2', 't3', 't4', 't5'].map(k => lum(tok[k]));
        ok('② 文字五階由亮到暗(深淺順序跟以前 100/200 > 300 > 400 > 500 > 600 一樣)', order.every((x, i) => !i || x < order[i - 1]), order.map(x => x.toFixed(3)).join(' > '));
        ok('② 漲紅、跌綠分得開(色相差 > 90°)', (() => { const h = c => { const [r, g, b] = c.map(x => x / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; if (!d) return 0; let x = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return (x * 60 + 360) % 360; }; const dh = Math.abs(h(tok.up) - h(tok.down)); return Math.min(dh, 360 - dh) > 90; })());
    }
    ok('③ ⛔ 外載字型(兩頁都沒有 @import url / fonts.googleapis)', !/@import\s+url|fonts\.googleapis/i.test(IDX + PRO));
    const segI = (IDX.match(/═══ 🎨 V83\.0\.0[\s\S]*?═══ \/V83\.0\.0 ═══/) || [''])[0], segP = (PRO.match(/═══ 🎨 V83\.0\.0[\s\S]*?═══ \/V83\.0\.0 ═══/) || [''])[0];
    ok('③ 翻新那兩段都在、⛔ 漸層', !!segI && !!segP && !/gradient\(/.test(segI + segP), !segI || !segP ? '缺翻新段' : '有漸層');
    const upDefs = (PRO.match(/--up:\s*[^;]+;/g) || []).length;
    ok('③ 作戰室 --up 只定義一次(在代幣裡)、--bg2 有定義', upDefs === 1 && /--bg2:\s*var\(--slate2\)/.test(PRO), `--up ${upDefs} 次`);

    let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
    const exe = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
    const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
    const tmpI = path.join(ROOT, `.test_theme_${process.pid}.html`), tmpP = path.join(ROOT, `.test_theme_pro_${process.pid}.html`);
    fs.writeFileSync(tmpI, IDX); fs.writeFileSync(tmpP, PRO);
    try {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        await ctx.route('**/*', r => { const u = r.request().url(); return u.startsWith('file:') || u.startsWith('data:') ? r.continue() : r.abort(); });
        const page = await ctx.newPage();
        await page.goto(pathToFileURL(tmpI).href, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof app !== 'undefined' && typeof app.switchAppTab === 'function', null, { timeout: 30000 });
        await page.waitForTimeout(1500);
        const A = await page.evaluate(() => {
            const cs = (sel, p) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[p] : null; };
            const mk = cls => { const e = document.createElement('div'); e.className = cls; e.textContent = 'x'; document.body.appendChild(e); const s = getComputedStyle(e); const o = { bg: s.backgroundColor, c: s.color }; e.remove(); return o; };
            const r = getComputedStyle(document.documentElement);
            return { ink: r.getPropertyValue('--ink').trim(), body: getComputedStyle(document.body).backgroundColor, card: mk('bg-[#161b22]').bg, g400: mk('text-gray-400').c, g600: mk('text-gray-600').c,
                     nav: (() => { const b = document.getElementById('navBtnDesk'); b.classList.add('active'); return getComputedStyle(b).color; })(),
                     invH2: cs('#tabContentInv h2.cursor-pointer', 'whiteSpace') + '|' + cs('#tabContentInv h2.cursor-pointer', 'flexWrap'),
                     aria: [...document.querySelectorAll('button.hdr-tap[aria-label]')].length };
        });
        await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
        const F = await page.evaluate(() => { const e = document.activeElement; if (!e || e === document.body) return null; const s = getComputedStyle(e); return { st: s.outlineStyle, w: s.outlineWidth, c: s.outlineColor, tag: e.tagName }; });
        ok('④ App 底色 = --ink(#0b1118)', A.ink === '#0b1118' && String(rgb(A.body)) === '11,17,24', JSON.stringify(A));
        ok('④ App 卡片底 bg-[#161b22] → --slate、text-gray-400 → --t3、text-gray-600 → --t5', String(rgb(A.card)) === '18,26,36' && String(rgb(A.g400)) === '159,173,190' && String(rgb(A.g600)) === '133,146,163', JSON.stringify(A));
        ok('④ App 底部分頁選中 = 盤勢金(以前藍色)', String(rgb(A.nav)) === '242,181,68', A.nav);
        ok('④ App 鍵盤 Tab 有焦點框(2px、--focus 藍)', !!F && F.st === 'solid' && F.w === '2px' && String(rgb(F.c)) === '108,182,255', JSON.stringify(F));
        ok('④ App 庫存標題列 nowrap + wrap(以前 390px 一個字一行);頂端 5 顆圖示按鈕有 aria-label', A.invH2 === 'nowrap|wrap' && A.aria >= 5, A.invH2 + ' aria=' + A.aria);
        const pg = await ctx.newPage();
        await pg.goto(pathToFileURL(tmpP).href, { waitUntil: 'domcontentloaded' });
        await pg.waitForFunction(() => typeof PRO !== 'undefined' && typeof PRO.switchTab === 'function', null, { timeout: 30000 });
        await pg.waitForTimeout(1200);
        const P = await pg.evaluate(() => {
            const r = getComputedStyle(document.documentElement), v = k => r.getPropertyValue(k).trim();
            const probe = (prop, val) => { const e = document.createElement('span'); e.style[prop] = val; document.body.appendChild(e); const o = getComputedStyle(e)[prop]; e.remove(); return o; };
            const on = document.querySelector('.tab-btn.on');
            return { dim: probe('color', 'var(--dim)'), dim2: probe('color', 'var(--dim2)'), bg: probe('color', 'var(--bg)'), bg2: probe('color', 'var(--bg2)'),
                     on: on ? getComputedStyle(on).color : null, glow: getComputedStyle(document.body, '::before').display, up: v('--up') };
        });
        ok('④ 作戰室 --dim / --dim2 解析成 --t4 / --t5、--bg = --ink、--bg2 有值', String(rgb(P.dim)) === '140,153,170' && String(rgb(P.dim2)) === '133,146,163' && String(rgb(P.bg)) === '11,17,24' && !!rgb(P.bg2), JSON.stringify(P));
        ok('④ 作戰室選中的分頁 = 盤勢金、背景光暈拿掉、--up = 代幣那個', !!P.on && String(rgb(P.on)) === '242,181,68' && P.glow === 'none' && P.up === '#ff5a5f', JSON.stringify(P));
        const r5 = rgb(P.dim2) && rgb(P.bg) ? ratio(rgb(P.dim2), rgb(P.bg)) : 0;
        ok('⑤ 作戰室最淡的字(--dim2)在底色上 ≥ 4.5:1(以前約 2.5:1)', r5 >= 4.5, r5.toFixed(2));
        await ctx.close();
    } finally { await browser.close(); fs.rmSync(tmpI, { force: true }); fs.rmSync(tmpP, { force: true }); }
    return fails;
}

if (process.env.INJECT) {
    let bad = 0;
    for (const [k, [f, a, b]] of Object.entries(INJ)) {
        const src = f === 'index' ? IDX0 : PRO0;
        if (!src.includes(a)) { console.log(`❌ 注入 ${k}:找不到要改的那一行(測試過期了)`); bad++; continue; }
        process.env.QUIET = '1';
        const fl = await run(f === 'index' ? IDX0.replace(a, b) : IDX0, f === 'pro' ? PRO0.replace(a, b) : PRO0);
        console.log(`${fl.length ? '✅' : '❌'} 注入 ${k} → ${fl.length ? '紅:' + fl.join(' / ').slice(0, 150) : '⛔ 全綠(沒被抓到)'}`);
        if (!fl.length) bad++;
    }
    console.log(bad ? `\n❌ ${bad} 種注入沒被抓到` : `\n✅ ${Object.keys(INJ).length} 種注入全部叫得出來`);
    process.exit(bad ? 1 : 0);
}
const f = await run(IDX0, PRO0);
console.log(f.length ? `\n❌ ${f.length} 條失敗:${f.join(' / ')}` : '\n✅ THEME_PASS(全部通過)');
process.exit(f.length ? 1 : 0);

#!/usr/bin/env node
/**
 * 📱 V83.1.0 手機操作與版面守門(使用者「檢查整份 App 有沒有操作及介面問題」找到的三類)
 *   ① 觸控裝置上兩頁每一個輸入框 / 下拉 / 多行框字級 ≥ 16px(iOS 小於 16px 一聚焦就整頁放大),而且⛔ 比滑鼠版小
 *   ② 大盤盤前體檢(台指期夜盤四種狀態 + 長備註)medium / xl:卡片格線裡沒有東西超出去、主畫面⛔ 可左右滑
 *   ③ 開盤分數拆解:長備註會換行,名稱欄⛔ 被擠成 0、備註⛔ 超出那一列
 *   ④ 報告頁籌碼表:長標題 + 長數值在 xl 也⛔ 超出那一列
 *   合成情境(夜盤狀態、長字串)自己造;版面用 lib_rwdshim(沙箱沒有 Tailwind)。
 *   注入(逐一確認會紅):INJECT=noinput(拿掉 16px 那段)/ nonote(拿掉夜盤說明換行)/ nobreak(拆解備註改回不換行)/ nochip(籌碼標題改回不縮)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { rwdShim } from './lib_rwdshim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INJ = process.env.INJECT || '';
if (!fs.existsSync(path.join(ROOT, 'data', '2330.json'))) { console.log('❌ 沒有 data/2330.json → 先跑 bash scripts/fetch_testdata.sh(⛔ 不跑假測試)'); process.exit(1); }

const CUT = {
    noinput: ['@media (pointer: coarse) {\n        input:not(#_)', '@media (pointer: nonexistent) {\n        input:not(#_)'],
    nonote: ['#marketBriefing .mb-note { display: block; white-space: normal; }', '#marketBriefing .mb-note-off { display: block; white-space: normal; }'],
    nobreak: ['style="overflow-wrap:anywhere" data-ppfnote="1"', 'style="white-space:nowrap" data-ppfnote="1"'],
    nochip: ['<span class="text-[10px] text-gray-400 min-w-0">${title}</span>', '<span class="text-[10px] text-gray-400 flex-shrink-0">${title}</span>'],
};
const temps = [];
function htmlFor(name) {
    let s = fs.readFileSync(path.join(ROOT, name), 'utf8');
    if (INJ && CUT[INJ] && name === 'index.html') {
        const [a, b] = CUT[INJ];
        if (!s.includes(a)) { console.error(`❌ 注入點找不到:${INJ}`); process.exit(1); }
        s = s.replace(a, b);
        const p = path.join(ROOT, `.test_mobileux_${process.pid}_${name}`); fs.writeFileSync(p, s); temps.push(p);   // 要在 repo 根目錄才讀得到 data/
        return p;
    }
    if (INJ === 'noinput' && name === 'pro.html') {
        const q = '@media (pointer: coarse) {\n  input:not(#_)';
        if (!s.includes(q)) { console.error('❌ pro 注入點找不到'); process.exit(1); }
        s = s.replace(q, '@media (pointer: nonexistent) {\n  input:not(#_)');
        const p = path.join(ROOT, `.test_mobileux_${process.pid}_${name}`); fs.writeFileSync(p, s); temps.push(p);
        return p;
    }
    return path.join(ROOT, name);
}
if (INJ) console.log(`🧪 INJECT=${INJ}`);

let fails = 0;
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 600)}`); if (!c) fails++; };
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1194/chrome-linux/chrome', args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });

async function open(name, touch) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...(touch ? { isMobile: true, hasTouch: true } : {}) });
    const page = await ctx.newPage();
    await page.route('**/*', r => (r.request().url().startsWith('file://') ? r.continue() : r.abort()));
    await page.goto(pathToFileURL(htmlFor(name)).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(n => (n === 'index.html' ? typeof app !== 'undefined' && !!app.analyze : typeof PRO !== 'undefined' && !!PRO.switchTab), name, { timeout: 60000 });
    // 沙箱沒有 Tailwind:欄位會用到的具名字級照真的值補上(⛔ 不補 → text-base 的欄位量成 13px = 假紅燈)
    if (name === 'index.html') await page.addStyleTag({ content: '.text-base{font-size:1rem}.text-lg{font-size:1.125rem}.text-xl{font-size:1.25rem}.text-2xl{font-size:1.5rem}' });
    await page.waitForTimeout(1500);
    return { ctx, page };
}
const sizes = page => page.evaluate(() => [...document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=hidden]),select,textarea')]
    .map((e, i) => ({ k: e.id || `${e.tagName}#${i}`, fs: parseFloat(getComputedStyle(e).fontSize) })));

try {
    // ═══ ① 輸入框字級 ═══
    for (const name of ['index.html', 'pro.html']) {
        const fine = await open(name, false), touch = await open(name, true);
        ok(`① ${name} 觸控模式有生效(空過守門)`, await touch.page.evaluate(() => matchMedia('(pointer: coarse)').matches));
        for (const font of ['medium', 'xl']) {
            for (const p of [fine.page, touch.page]) await p.evaluate(f => document.documentElement.setAttribute('data-font', f), font);
            const A = await sizes(fine.page), B = await sizes(touch.page);
            const small = B.filter(x => !(x.fs >= 16));
            const shrunk = B.filter(x => { const y = A.find(z => z.k === x.k); return y && x.fs < y.fs - 0.01; });
            ok(`① ${name} ${font}:觸控下 ${B.length} 個欄位全部 ≥ 16px`, B.length >= (name === 'index.html' ? 20 : 8) && !small.length, `${B.length} 個,太小:${JSON.stringify(small.slice(0, 8))}`);
            ok(`① ${name} ${font}:⛔ 比滑鼠版小(本來就大的照舊)`, !shrunk.length, JSON.stringify(shrunk.slice(0, 6)));
        }
        await fine.ctx.close(); await touch.ctx.close();
    }

    // ═══ ②③④ 版面(shim)═══
    const { page } = await open('index.html', true);
    const bad = await page.evaluate(rwdShim);
    ok('② 版面 shim 有生效(空過守門)', !bad || (Array.isArray(bad) ? !bad.length : true), JSON.stringify(bad));
    await page.evaluate(async () => { app.switchAppTab('diag'); await app.analyze('2330'); });
    await page.waitForTimeout(3000);
    await page.evaluate(() => { app.switchAppTab('market'); app.switchMarketSubTab('tw'); });
    await page.waitForTimeout(1500);
    const TX = { night: { price: 39764, chg: -0.32, sess: 'night', date: '2026-12-22', time: '23:00' }, live: { price: 39764, chg: -0.32, sess: 'live' },
        day: { price: 39764, chg: -0.32, sess: 'day', date: '2026-12-21' }, na: { price: 39764, chg: -0.32 } };
    for (const font of ['medium', 'xl']) {
        for (const [k, tx] of Object.entries(TX)) {
            const r = await page.evaluate(async ({ font, tx }) => {
                document.documentElement.setAttribute('data-font', font);
                app._macroRiskCache = { ...(app._macroRiskCache || {}), fi_total_net: 1, taifex_tx_now: tx };
                await app.renderMarketBriefing();
                await new Promise(r => setTimeout(r, 500));
                document.querySelectorAll('#tabContentMarket details').forEach(d => d.open = true);
                await new Promise(r => setTimeout(r, 200));
                const over = [];
                for (const g of document.querySelectorAll('#marketBriefing .grid')) {
                    const gr = g.getBoundingClientRect(); if (!gr.width) continue;
                    for (const el of g.querySelectorAll('*')) {
                        const b = el.getBoundingClientRect();
                        if (b.width && b.right > gr.right + 2 && ![...el.children].some(c => c.getBoundingClientRect().right > gr.right + 2) && (el.innerText || '').trim())
                            over.push(`+${Math.round(b.right - gr.right)} ${el.innerText.replace(/\s+/g, ' ').slice(0, 30)}`);
                    }
                }
                const m = document.getElementById('appMainArea');
                const note = document.querySelector('#marketBriefing [data-txsess]');
                return { over: over.slice(0, 4), side: m.scrollWidth - m.clientWidth, sess: note && note.dataset.txsess, cells: document.querySelectorAll('#marketBriefing .grid > div').length };
            }, { font, tx });
            ok(`② ${font}・夜盤 ${k}:格線裡沒有超出、主畫面不能左右滑`, r.cells >= 10 && r.sess === k && !r.over.length && r.side <= 2, JSON.stringify(r));
        }
    }
    // ③ 開盤分數拆解:灌一句很長的備註
    for (const font of ['medium', 'xl']) {
        const r = await page.evaluate(font => {
            document.documentElement.setAttribute('data-font', font);
            document.querySelectorAll('#tabContentMarket details').forEach(d => d.open = true);
            const notes = [...document.querySelectorAll('#marketBriefing [data-ppfnote]')];
            notes.forEach(n => { n.textContent = '+0.47%・美股盤中(美東 15:35),還不是收盤 ・不計分・再加一段很長很長的說明看會不會擠爆版面'; });
            const rows = notes.map(n => n.closest('[data-ppf]')).filter(Boolean);
            const bad = rows.map(row => { const rr = row.getBoundingClientRect(), nm = row.children[0].getBoundingClientRect(), note = row.children[1].getBoundingClientRect(), pts = row.children[2].getBoundingClientRect();
                return { nm: Math.round(nm.width), over: Math.round(Math.max(note.right, pts.right) - rr.right) }; }).filter(x => x.nm < 60 || x.over > 2);
            return { n: rows.length, bad: bad.slice(0, 3) };
        }, font);
        ok(`③ ${font}:拆解表長備註換行,名稱欄 ≥ 60px、整列不超出`, r.n >= 3 && !r.bad.length, JSON.stringify(r));
    }
    // ④ 報告頁籌碼表:長標題 + 長數值
    await page.evaluate(() => { app.switchAppTab('diag'); app.switchSubTab('report'); });
    await page.waitForFunction(() => document.querySelector('[data-chiprow]'), null, { timeout: 20000 });
    for (const font of ['medium', 'xl']) {
        const r = await page.evaluate(font => {
            document.documentElement.setAttribute('data-font', font);
            document.querySelectorAll('#subContentReport details').forEach(d => d.open = true);
            const row = [...document.querySelectorAll('[data-chiprow="tdcc"]')].find(e => e.getClientRects().length) || [...document.querySelectorAll('[data-chiprow]')].find(e => e.getClientRects().length);
            if (!row) return { none: true };
            const [title, val] = row.firstElementChild.children;
            title.textContent = '🧾 集保 千張大戶 / 散戶(<10張)集保週 12/18(五) ⚠️';
            val.innerHTML = '84.08% <span style="white-space:nowrap">(-0.07%)</span> / 6.42% <span style="white-space:nowrap">(+0.04%)</span>';
            const rr = row.getBoundingClientRect();
            return { row: row.dataset.chiprow, over: Math.round(Math.max(val.getBoundingClientRect().right, ...[...val.children].map(c => c.getBoundingClientRect().right)) - rr.right), w: Math.round(rr.width) };
        }, font);
        ok(`④ ${font}:籌碼表長標題時數值不超出那一列`, !r.none && r.w > 200 && r.over <= 2, JSON.stringify(r));
    }
} finally {
    await browser.close();
    for (const p of temps) fs.rmSync(p, { force: true });
}
console.log(fails ? `\n❌ ${fails} 條沒過` : '\n✅ MOBILE_UX_PASS');
process.exit(fails ? 1 : 0);

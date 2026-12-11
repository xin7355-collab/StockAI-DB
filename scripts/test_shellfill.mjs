#!/usr/bin/env node
/**
 * 📱 V83.0.5 散戶 App「下面沒有鋪到底」—— 使用者:「散戶 App 很多頁下面都沒有到滿版,產業作戰室比較正常」。
 *
 * 真因:外框(body)鎖成 JS 量到的視窗高(`--real-vh`),底部分頁列 `fixed` 貼「系統回報」的視窗底;
 *   iOS 主畫面模式回報的高度會比實際畫面短(home bar / 收鍵盤後 / 兩指放大彈回後)→ 下面那截空著。
 *   作戰室是整頁自己往下長(⛔ 不靠量),所以沒事。
 * 修法(只在「主畫面模式 + 寬 < 1024」):外框至少整頁高 `max(100vh, 量到的)`;底部分頁列 `absolute` 貼外框底。
 * 🚨 V83.0.6 外框 ⛔ position:fixed —— 12/11 實機截圖(螢幕 874・系統回報 812)812~874 點一點都沒畫出來:
 *   iPhone 主畫面模式 fixed 的東西只畫到 812,一般排版畫得到最底(作戰室 12/10 截圖同一段有字)。Chromium 重現不了 → ① 只能釘原始碼。
 *   → 外框 `position: relative` + `transform: translateZ(0)`(跳出視窗改以外框為準)+ 整頁捲動鎖(外框比系統視窗高,程式捲動會把整頁推上去)。
 *
 * ⭐ 沙箱沒有 iPhone → 這支用「把量到的高度改短 / 改長」模擬系統回報錯,釘的是**用意**:
 *   ① 原始碼:兩條 CSS 在 1023 範圍裡、含 max(100vh;彈回字串保留 viewport-fit=cover;收鍵盤重量;兩處底邊走 _shellBottom
 *   ② 一般模式(不是主畫面):外框底 = 底部列底 = 視窗底(舊行為不變)
 *   ③ 主畫面模式 + 量到的短 10%:外框 / 主內容 / 底部列都到視窗底;⭐ 對照組:一般模式同一個短值外框就是短的(證明測得出差別)
 *   ④ 主畫面模式 + 外框比系統視窗高 34px(= 系統視窗短一截、螢幕其實比較高):底部列跟著外框走,⛔ 跟視窗走
 *   ⑤ 個股頁(底部列藏起來)+ 短:主內容到視窗底
 *   ⑥ 桌機 1280:主畫面 class 也⛔ 套(分頁列仍是頂端靜態那條、外框不變 fixed)
 *   ⑦ 安全網:外框比整個螢幕還高 → 加 shell-legacy、分頁列退回 fixed
 *   ⑧ 庫存清單在 ④ 的情況下:清單底剛好在底部列上緣 − 12(⛔ 壓到分頁列、⛔ 下面空一截)
 *   ⑨ 兩指放大彈回:暫時的 viewport 字串保留 cover、0.5 秒後換回原字串並重量一次
 *   ⑩ 畫面尺寸讀數:每個數字都有、說明框有「📐 畫面尺寸」
 *   ⑪ ④ 的情況下叫 scrollIntoView:整頁拉回 0、頂端列在 0;輸入框有焦點時⛔ 拉(讓 iOS 把輸入框捲到鍵盤上面)、失焦後才拉
 *   ⑫ 跳出視窗(說明框 / 設定)跟著外框到底(主畫面模式外框比視窗高 34 → 跳出視窗也到 878;一般模式 = 視窗底)
 * 注入(INJECT=):novh / navfixed / noscope / nocover / invinner / fixedbody / notransform / nolock —— 每一種都要紅。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { rwdShim } from './lib_rwdshim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIG = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
let SRC = ORIG;
const INJ = process.env.INJECT || '';
const inj = (a, b) => { if (!SRC.includes(a)) { console.log('❌ 注入錨點不見了:' + a.slice(0, 90)); process.exit(1); } SRC = SRC.split(a).join(b); };
const SHELL_H = 'height: max(100vh, calc(var(--real-vh, 1vh) * 100));';
const SNAP_TMP = "'width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0, user-scalable=no'";
if (INJ === 'novh') inj(SHELL_H, 'height: calc(var(--real-vh, 1vh) * 100);');
if (INJ === 'navfixed') { inj('html.ios-standalone:not(.shell-legacy) .nav-fixed { position: absolute; }', 'html.ios-standalone:not(.shell-legacy) .nav-fixed { position: fixed; }'); inj('html:not(.shell-legacy) .nav-fixed { position: absolute; }', 'html:not(.shell-legacy) .nav-fixed { position: fixed; }'); }
if (INJ === 'noscope') inj('@media (max-width: 1023px) {\n            html.ios-standalone:not(.shell-legacy) body {', '@media all {\n            html.ios-standalone:not(.shell-legacy) body {');
if (INJ === 'nocover') inj(SNAP_TMP, "'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no'");
if (INJ === 'invinner') inj('const avail = Math.max(180, Math.round(this._shellBottom() - top - 12));', 'const avail = Math.max(180, Math.round(window.innerHeight - top - 12));');
if (INJ === 'fixedbody') inj('position: relative; transform: translateZ(0);\n                ' + SHELL_H, 'position: fixed; top: 0; left: 0; right: 0;\n                ' + SHELL_H);
if (INJ === 'notransform') inj('position: relative; transform: translateZ(0);\n                ' + SHELL_H, 'position: relative;\n                ' + SHELL_H);
if (INJ === 'nolock') inj("window.addEventListener('scroll', () => this._rootLock(), { passive: true });", "/* 注入:沒有整頁捲動鎖 */");
if (INJ && SRC === ORIG) { console.log('❌ 注入沒有注進去'); process.exit(1); }

const fails = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 400)}`); if (!c) fails.push(n); };

// ── ① 原始碼 ───────────────────────────────────────────────────────────
{
    const a = SRC.indexOf('📱 V83.0.5 使用者:「散戶 App 很多頁下面沒有到滿版');
    const css = a > 0 ? SRC.slice(a, a + 2600) : '';
    ok('① 主畫面模式外框那段 CSS 在', css.length > 0);
    const m1 = css.match(/@media \(max-width: 1023px\) \{\s*html\.ios-standalone:not\(\.shell-legacy\) body \{([^}]*)\}\s*html\.ios-standalone:not\(\.shell-legacy\) \.nav-fixed \{([^}]*)\}/);
    ok('① iOS 那條:在 max-width:1023px 裡、外框 max(100vh, 量到的) + 一般排版(relative + transform)、分頁列 absolute',
        !!m1 && /max\(100vh, calc\(var\(--real-vh/.test(m1[1]) && /position: relative; transform: translateZ\(0\);/.test(m1[1]) && /position: absolute/.test(m1[2]), m1 ? m1[0].slice(0, 300) : '(沒找到)');
    const m2 = css.match(/@media \(max-width: 1023px\) and \(display-mode: standalone\) \{\s*html:not\(\.shell-legacy\) body \{([^}]*)\}\s*html:not\(\.shell-legacy\) \.nav-fixed \{([^}]*)\}/);
    ok('① display-mode 那條:同一組規則', !!m2 && /max\(100vh, calc\(var\(--real-vh/.test(m2[1]) && /position: relative; transform: translateZ\(0\);/.test(m2[1]) && /position: absolute/.test(m2[2]), m2 ? m2[0].slice(0, 300) : '(沒找到)');
    // 🚨 V83.0.6 12/11 實機:fixed 外框在 iPhone 上只畫到系統回報的高度(812)→ Chromium 量不出來,只能釘原始碼
    ok('① 主畫面模式外框 ⛔ position:fixed(iPhone 只畫到系統回報的高度,下面那截空著)', !!m1 && !!m2 && !/position:\s*fixed/.test(m1[1]) && !/position:\s*fixed/.test(m2[1]), (m1 ? m1[1] : '') + ' | ' + (m2 ? m2[1] : ''));
    ok('① 有整頁捲動鎖(打字時不拉)', /this\._rootLock = \(\) => \{ try \{ if \(_typing\(\)\) return;/.test(SRC) && /window\.addEventListener\('scroll', \(\) => this\._rootLock\(\)/.test(SRC));
    const snap = SRC.slice(SRC.indexOf('// === 兩指放大後自動彈回原比例'), SRC.indexOf('// === 兩指放大後自動彈回原比例') + 1800);
    const tmpSet = (snap.match(/viewportMeta\.setAttribute\('content', ('[^']*')\);/) || [])[1] || '';
    ok('① 兩指放大彈回:暫時那串保留 viewport-fit=cover', /viewport-fit=cover/.test(tmpSet), tmpSet);
    ok('① 兩指放大彈回:換回之後再量一次(app._vhResync)', /setAttribute\('content', originalContent\);\s*try \{ app\._vhResync\?\.\(\); \}/.test(snap));
    ok('① 收鍵盤(focusout)重量一次', /addEventListener\('focusout'[^\n]*setRealVhSoon\(\)/.test(SRC));
    const inv = SRC.slice(SRC.indexOf('    _invFitHeight() {'), SRC.indexOf('    _invFitHeight() {') + 900);
    ok('① 庫存清單底邊走 _shellBottom(⛔ 自己讀 innerHeight)', /this\._shellBottom\(\)/.test(inv) && !/window\.innerHeight/.test(inv.replace(/\/\/[^\n]*/g, '')), inv.slice(0, 200));
    const fav = SRC.slice(SRC.indexOf('    _favVisibleSyms(list, container) {'), SRC.indexOf('    _favVisibleSyms(list, container) {') + 300);
    ok('① 自選可見列底邊走 _shellBottom', /const H = this\._shellBottom\(\)/.test(fav), fav.slice(0, 200));
}

const TMP = path.join(ROOT, `.test_shellfill_${process.pid}.html`);
fs.writeFileSync(TMP, SRC);
let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
const _exec = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(_exec) ? { executablePath: _exec } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
const errs = [];
const open = async (w, h) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: w < 600 });
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(String(e.message || e).slice(0, 160)));
    await page.goto('file://' + TMP, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof app !== 'undefined' && typeof app.switchAppTab === 'function' && typeof app._shellBottom === 'function', null, { timeout: 60000 });
    await page.waitForTimeout(3000);                                  // 讓 init 的 setRealVhSoon(120/400/900ms)先跑完,⛔ 蓋掉下面設的值
    // 🧩 沒有這一行,body 的 flex-col 不生效 → 主內容不會撐到外框底(沙箱沒有 Tailwind;⛔ 共用那一份)
    const bad = await page.evaluate(rwdShim);
    ok(`🧩 ${w}×${h} 版面 shim 全部生效`, !bad.length, bad.join('・'));
    await page.evaluate(() => {
        window.__G = () => {
            const b = document.body.getBoundingClientRect(), nv = document.querySelector('.nav-fixed'), n = nv.getBoundingClientRect(), m = document.getElementById('appMainArea').getBoundingClientRect();
            return { ih: innerHeight, body: Math.round(b.bottom), nav: Math.round(n.bottom), navTop: Math.round(n.top), navH: Math.round(n.height),
                     navPos: getComputedStyle(nv).position, main: Math.round(m.bottom), bodyPos: getComputedStyle(document.body).position,
                     legacy: document.documentElement.classList.contains('shell-legacy') };
        };
        // 螢幕長寬(iOS 轉橫不對調 → 照直的回報:短邊 / 長邊)
        window.__screen = (w, h) => { const s = Math.min(w, h), l = Math.max(w, h); Object.defineProperty(screen, 'width', { get: () => s, configurable: true }); Object.defineProperty(screen, 'height', { get: () => l, configurable: true }); };
        window.__set = ({ sa, f, tall, diag }) => {
            const r = document.documentElement, H = innerHeight;
            r.classList.toggle('ios-standalone', !!sa);
            r.classList.remove('shell-legacy');
            r.style.setProperty('--real-vh', `${(tall ? H + tall : H * (f || 1)) * 0.01}px`);
            document.body.classList.toggle('diag-fullscreen', !!diag);
            window.__screen(innerWidth, H + (tall || 0));
        };
    });
    return { ctx, page };
};
const G = async (page, st) => { await page.evaluate(s => window.__set(s), st); await page.waitForTimeout(120); return page.evaluate(() => window.__G()); };
const near = (a, b, d = 1) => Math.abs(a - b) <= d;

for (const [w, h] of [[390, 844], [844, 390]]) {
    const { ctx, page } = await open(w, h);
    const tag = `${w}×${h}`;
    await page.evaluate(() => { try { app.switchAppTab('desk'); } catch (_) {} }); await page.waitForTimeout(600);
    // ② 一般模式
    let g = await G(page, { sa: false });
    ok(`② ${tag} 一般模式:外框底 = 底部列底 = 視窗底(舊行為不變)`, g.body === g.ih && g.nav === g.ih && g.navPos === 'fixed', JSON.stringify(g));
    // ③ 主畫面 + 短 10%(+ 對照組)
    const ctl = await G(page, { sa: false, f: 0.9 });
    ok(`③ ${tag} 對照組:一般模式量到的短 10% → 外框真的短(⛔ 這條沒有鑑別力就不算數)`, ctl.body < ctl.ih - 20, JSON.stringify(ctl));
    g = await G(page, { sa: true, f: 0.9 });
    ok(`③ ${tag} 主畫面模式量到的短 10%:外框 / 主內容 / 底部列都到視窗底`, g.body === g.ih && g.main === g.ih && g.nav === g.ih && g.bodyPos === 'relative' && g.navPos === 'absolute', JSON.stringify(g));
    // ④ 主畫面 + 外框比系統視窗高 34px(螢幕其實比較高)
    g = await G(page, { sa: true, tall: 34 });
    ok(`④ ${tag} 外框比系統視窗高 34px:底部列跟著外框走(⛔ 跟視窗走)`, g.body === g.ih + 34 && g.nav === g.body && g.main === g.body, JSON.stringify(g));
    await page.evaluate(() => app._shellSelfCheck());
    g = await page.evaluate(() => window.__G());
    ok(`④ ${tag} 螢幕本來就這麼高 → 安全網⛔ 退回舊做法`, !g.legacy && g.navPos === 'absolute', JSON.stringify(g));
    // ⑪ 程式捲到某張卡:整頁⛔ 被推上去
    const sc = await page.evaluate(async () => {
        const main = document.getElementById('appMainArea');
        const kids = [...main.querySelectorAll('div')].filter(e => e.offsetParent !== null && e.getBoundingClientRect().height > 0);
        const last = kids[kids.length - 1];
        if (!last) return null;
        last.scrollIntoView({ block: 'end' });
        await new Promise(r => setTimeout(r, 250));
        const hdr = document.querySelector('.header-fixed').getBoundingClientRect().top;
        const out = { root: document.scrollingElement.scrollTop, hdr: Math.round(hdr) };
        document.scrollingElement.scrollTop = 0; main.scrollTop = 0;
        return out;
    });
    ok(`⑪ ${tag} 外框比視窗高時 scrollIntoView:整頁拉回 0、頂端列在 0`, !!sc && sc.root === 0 && sc.hdr === 0, JSON.stringify(sc));
    // ⑪b 決定性對照:輸入框有焦點(鍵盤開著)→ ⛔ 拉回(讓 iOS 把輸入框捲到鍵盤上面);失焦之後才拉回
    const ty = await page.evaluate(async () => {
        const se = document.scrollingElement, inp = document.createElement('input');
        inp.style.cssText = 'position:absolute;left:0;top:0;width:10px;height:10px;opacity:0'; document.getElementById('appMainArea').appendChild(inp);
        inp.focus(); se.scrollTop = 20; await new Promise(r => setTimeout(r, 200));
        const typing = se.scrollTop;
        inp.blur(); await new Promise(r => setTimeout(r, 1100));      // 失焦會觸發重量(120/400/900ms)→ 等它們跑完,⛔ 蓋到下面 ⑫ 的模擬
        const after = se.scrollTop; inp.remove(); se.scrollTop = 0;
        return { typing, after };
    });
    ok(`⑪b ${tag} 打字時整頁捲動⛔ 被拉回、失焦後拉回 0`, ty.typing > 0 && ty.after === 0, JSON.stringify(ty));
    // ⑫ 跳出視窗跟著外框到底(transform 讓 fixed 改以外框為準;⛔ 停在系統回報的視窗底)
    const ov = await page.evaluate(async () => {
        window.__set({ sa: true, tall: 34 }); await new Promise(r => setTimeout(r, 120));
        app._helpBox('測試\n跳出視窗到底');
        await new Promise(r => setTimeout(r, 150));
        const hm = document.getElementById('richHelpModal'), sh = hm.firstElementChild;
        // 🧩 沙箱沒有 Tailwind 的 fixed / inset-0 / items-end(rwdShim 只補版面幾何)→ 先確認說明框真的掛著這幾個 class,再補同樣的樣式來量
        const cls = hm.className; if (!/\bfixed\b/.test(cls) || !/\binset-0\b/.test(cls) || !/\bitems-end\b/.test(cls)) return { err: 'class 變了:' + cls };
        hm.style.position = 'fixed'; hm.style.inset = '0'; hm.style.alignItems = innerWidth >= 640 ? 'center' : 'flex-end';
        const help = Math.round(hm.getBoundingClientRect().bottom), sheet = Math.round(sh.getBoundingClientRect().bottom);
        hm.classList.add('hidden');
        const sm = document.getElementById('settingsModal'); sm.classList.remove('hidden'); sm.style.display = 'flex';
        await new Promise(r => setTimeout(r, 100));
        const set = Math.round(sm.getBoundingClientRect().bottom); sm.classList.add('hidden'); sm.style.display = 'none';
        return { help, sheet, set, body: Math.round(document.body.getBoundingClientRect().bottom), ih: innerHeight };
    });
    ok(`⑫ ${tag} 外框比視窗高 34:說明框(底片)與設定的跳出視窗都到外框底(⛔ 停在視窗底)`, !ov.err && ov.help === ov.body && (w >= 640 || ov.sheet === ov.body) && ov.set === ov.body && ov.body === ov.ih + 34, JSON.stringify(ov));   // 橫的(≥640)說明框是置中卡片,⛔ 是底片
    {
        const ovN = await page.evaluate(async () => {
            const r = document.documentElement; r.classList.remove('ios-standalone'); r.style.setProperty('--real-vh', `${innerHeight * 0.01}px`);
            app._helpBox('測試\n一般模式'); await new Promise(r => setTimeout(r, 150));
            const hm = document.getElementById('richHelpModal'); hm.style.position = 'fixed'; hm.style.inset = '0';   // 同上:補 Tailwind 的 fixed inset-0
            const b = Math.round(hm.getBoundingClientRect().bottom); hm.classList.add('hidden');
            return { help: b, ih: innerHeight, pos: getComputedStyle(document.body).position };
        });
        ok(`⑫ ${tag} 一般模式:說明框到視窗底、外框⛔ 被改(舊行為不變)`, ovN.help === ovN.ih && ovN.pos === 'static', JSON.stringify(ovN));
    }
    // ⑤ 個股頁(底部列藏起來)+ 短
    g = await G(page, { sa: true, f: 0.9, diag: true });
    ok(`⑤ ${tag} 個股頁主畫面模式量到的短:主內容到視窗底`, g.main === g.ih && g.body === g.ih, JSON.stringify(g));
    await page.evaluate(() => document.body.classList.remove('diag-fullscreen'));
    if (w === 390) {
        // ⑧ 庫存清單:剛好停在底部列上緣 − 12
        const inv = await page.evaluate(async () => {
            window.__set({ sa: true, tall: 34 });
            try { app.switchAppTab('inv'); } catch (_) {}
            await new Promise(r => setTimeout(r, 900));
            window.__set({ sa: true, tall: 34 });                        // 切頁可能重設 → 再設一次
            await new Promise(r => setTimeout(r, 150));
            const s = document.getElementById('invScroller');
            if (!s || s.offsetParent === null) return null;
            app._invFitHeight();
            const top = s.getBoundingClientRect().top, mh = parseFloat(s.style.maxHeight) || 0;
            return { top: Math.round(top), mh, bottom: Math.round(top + mh), navTop: Math.round(document.querySelector('.nav-fixed').getBoundingClientRect().top) };
        });
        ok('⑧ 庫存清單量得到(⛔ 量不到就不算數)', !!inv && inv.mh > 0, JSON.stringify(inv));
        if (inv) ok('⑧ 庫存清單底 = 底部列上緣 − 12(⛔ 壓到分頁列 ⛔ 下面空一截)', inv.mh <= 180 || near(inv.bottom, inv.navTop - 12, 1), JSON.stringify(inv));
        await page.evaluate(() => { try { app.switchAppTab('desk'); } catch (_) {} }); await page.waitForTimeout(500);
        // ⑦ 安全網:外框比整個螢幕還高
        g = await G(page, { sa: true, tall: 34 });
        await page.evaluate(() => { window.__screen(innerWidth, innerHeight); app._shellSelfCheck(); });
        await page.waitForTimeout(100);
        g = await page.evaluate(() => window.__G());
        ok('⑦ 外框比整個螢幕還高 → 加 shell-legacy、底部列退回 fixed 貼視窗底', g.legacy && g.navPos === 'fixed' && g.nav === g.ih, JSON.stringify(g));
        await page.evaluate(() => document.documentElement.classList.remove('shell-legacy'));
        // ⑨ 兩指放大彈回
        const sn = await page.evaluate(async () => {
            const meta = document.querySelector('meta[name="viewport"]'), orig = meta.getAttribute('content');
            Object.defineProperty(window.visualViewport, 'scale', { get: () => 1.5, configurable: true });
            let n = 0; const keep = app._vhResync; app._vhResync = () => { n++; };
            const ev = new Event('touchend'); Object.defineProperty(ev, 'touches', { value: [] }); document.dispatchEvent(ev);
            const during = meta.getAttribute('content');
            await new Promise(r => setTimeout(r, 650));
            const after = meta.getAttribute('content');
            app._vhResync = keep; delete window.visualViewport.scale;
            return { orig, during, after, n };
        });
        ok('⑨ 兩指放大彈回:暫時那串有 viewport-fit=cover(而且真的鎖成 1 倍)', /viewport-fit=cover/.test(sn.during) && /maximum-scale=1\.0/.test(sn.during), JSON.stringify(sn));
        ok('⑨ 0.5 秒後換回原字串、再量一次', sn.after === sn.orig && sn.n >= 1, JSON.stringify(sn));
        // ⑩ 畫面尺寸讀數
        const dg = await page.evaluate(() => {
            window.__set({ sa: true });
            const d = app._screenDiag();
            let txt = ''; const keep = app._helpBox; app._helpBox = t => { txt = String(t); };
            try { app._showEnvInfo(); } finally { app._helpBox = keep; }
            return { d, txt };
        });
        const keys = ['sw', 'sh', 'iw', 'ih', 'vv', 'ch', 'lvh', 'st', 'sb', 'shell', 'nav', 'fx'];
        ok('⑩ _screenDiag 每個數字都有(含跳出視窗到哪、外框排版)', keys.every(k => Number.isFinite(dg.d[k])) && dg.d.mode === 'standalone' && dg.d.lvh === dg.d.ih && dg.d.shell === dg.d.ih && dg.d.fx === dg.d.shell && dg.d.pos === 'relative', JSON.stringify(dg.d));
        ok('⑩ 說明框最後有「📐 畫面尺寸」與螢幕長寬', dg.txt.includes('📐 畫面尺寸') && dg.txt.includes(`螢幕 ${dg.d.sw}×${dg.d.sh}`) && dg.txt.includes(`App 外框到 ${dg.d.shell}`) && dg.txt.includes(`跳出視窗到 ${dg.d.fx}`) && dg.txt.includes('一般排版'), dg.txt.slice(-300));
    }
    await ctx.close();
}

// ⑥ 桌機:主畫面 class ⛔ 套
{
    const { ctx, page } = await open(1280, 800);
    let g = await G(page, { sa: true });
    ok('⑥ 桌機 1280 + 主畫面 class:分頁列仍是頂端靜態那條、外框⛔ 變 fixed', g.navPos === 'static' && g.bodyPos !== 'fixed' && g.navTop < 200, JSON.stringify(g));
    g = await G(page, { sa: true, f: 0.9 });
    ok('⑥ 桌機量到的短:外框照舊跟著量到的走(規則沒漏到桌機)', g.body < g.ih - 20, JSON.stringify(g));
    await ctx.close();
}

await browser.close();
fs.rmSync(TMP, { force: true });
ok('沒有 pageerror', errs.length === 0, errs.slice(0, 3).join(' | '));
if (fails.length) { console.log(`❌ SHELLFILL_FAIL(${fails.length})${INJ ? ' 〔注入 ' + INJ + '〕' : ''}`); process.exit(1); }
console.log('✅ SHELLFILL_PASS');

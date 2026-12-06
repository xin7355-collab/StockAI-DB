#!/usr/bin/env node
/**
 * 🧭 V82.8.3 情境切換（觀察中）「有事才驗」的靜默檢查 —— 每兩週由排程叫一次(使用者 12/06 規格:有事才驗、通知只寫在產業作戰室)
 *   這一列 = EXP-20261206-04 的候選:前一天空頭 → 不買、0050 換現金;前一天盤整(年線 ±5% 內、不是空頭)→ 不買新股、0050 照停
 *   讀真的 data/(先 `bash scripts/fetch_testdata.sh`)→ 無頭打開 pro.html → `PRO._raceLoad(起算日)` + `PRO._regimeObsInfo()`
 *   (= 作戰室 📒 成績單 / `_regimeObsEnsure` 同兩支,⛔ 另算一份)→ 印一行 `REGOBS|{json}` + 白話摘要(🧭 / 🅿️ / 📏 0050 三列從起算日到現在)+ `VERDICT:`
 *     NO_EVENT = --since 之後沒有新事件 → 排程那一輪什麼都不做、不回報
 *     EVENT    = 有新事件(切換滿 5 個交易日 / 失靈退場)→ 在 docs/DECISIONS.md 那一節記一行(事件、三列的錢、失靈與否);要改規則先問使用者
 *     WAIT     = 起算日還沒到 / 還沒有第一天
 *     ERR      = 算不出來(exit 1)
 *   ⛔ 進四驗證(讀真資料、結果每天不一樣);⛔ 寫任何檔、⛔ 發任何通知
 * 用法:node scripts/regime_obs_check.mjs [--since YYYY-MM-DD](預設 = 今天往前 15 天;事件日期 > since 才算新的)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const die = m => { console.error('🚨 ' + m); console.log('VERDICT: ERR'); process.exit(1); };

/** 純函式:觀察那條帳的結果 → 判定(selftest 與主程式共用) */
function verdictOf(O, since) {
    if (!O) return 'ERR';
    if (O.err) return 'ERR';
    if (O.wait) return 'WAIT';
    return (O.events || []).some(e => String(e.d) > since) ? 'EVENT' : 'NO_EVENT';
}
if (process.argv.includes('--selftest')) {
    let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? '  ✅ ' : '  ❌ ') + m); c ? ok++ : bad++; };
    const ev = d => ({ days: 30, events: [{ d, t: '轉成空頭滿 5 天' }] });
    t(verdictOf(null, '2027-01-01') === 'ERR' && verdictOf({ err: 'x' }, '2027-01-01') === 'ERR', '① 沒結果 / 算不出來 → ERR');
    t(verdictOf({ wait: true, events: [] }, '2027-01-01') === 'WAIT', '② 起算日還沒到 → WAIT');
    t(verdictOf(ev('2027-01-02'), '2027-01-01') === 'EVENT' && verdictOf(ev('2027-01-01'), '2027-01-01') === 'NO_EVENT' && verdictOf(ev('2026-12-20'), '2027-01-01') === 'NO_EVENT',
        '③ 只有 since 之後(不含當天)的事件算新的 → EVENT;之前的 → NO_EVENT(上一輪報過了)');
    t(verdictOf({ days: 30, events: [] }, '2027-01-01') === 'NO_EVENT', '④ 沒有事件 → NO_EVENT');
    console.log(`\n${bad ? '❌' : '✅'} regime_obs_check selftest ${ok}/${ok + bad}`);
    process.exit(bad ? 1 : 0);
}
const since = arg('--since') || new Date(Date.now() - 15 * 864e5).toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) die('--since 要寫成 YYYY-MM-DD');
if (!fs.existsSync(path.join(ROOT, 'data', 'pick_history.json'))) die('沒有 data/pick_history.json → 先 bash scripts/fetch_testdata.sh');

let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
const exe = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
let O = null;
try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(ROOT, 'pro.html')).href);
    await page.waitForFunction(() => typeof PRO !== 'undefined' && !!PRO._raceLoad && !!PRO._regimeObsInfo && !!PRO._REGIME_OBS, null, { timeout: 30000 });
    O = await page.evaluate(async S => {
        if (S) PRO._REGIME_OBS = { ...PRO._REGIME_OBS, start: S };   // 只給試跑用(REGOBS_START=YYYY-MM-DD 看事件那條路走不走得通);⛔ 排程不設
        const RO = PRO._REGIME_OBS;
        const R = await PRO._raceLoad(RO.start);   // 起算日 = 觀察起算日 → 失靈規則照算(= _regimeObsEnsure 那條路)
        const o = PRO._regimeObsInfo(R);
        if (!o) return null;
        const C = o.check;
        const row = k => { const x = R && R.rows ? R.rows.find(r => r.k === k) : null;
            return x ? { k, name: x.name, v: x.v ?? null, dd: x.dd ?? null, err: x.err || null, buy: x.buy ?? null, hold: x.hold ?? null, bearDays: x.bearDays ?? null, rngDays: x.rngDays ?? null, fbDays: x.fbDays ?? null } : null; };
        return { start: o.start, set: RO.set || null, last: o.last || null, days: o.days, months: o.months ?? null, cur: o.cur, nSw: o.nSw ?? 0, ready: !!o.ready, fb: o.fb,
            v: o.v ?? null, dd: o.dd ?? null, err: o.err || (R && R.err) || null, wait: !!o.wait, events: o.events || [], sw: (o.sw || []).map(x => ({ from: x.from, to: x.to, k: x.k, n: x.n, ok: x.ok, open: x.open })),
            check: C ? { lim: C.lim, flag: C.flag, left: C.left, blocks: (C.blocks || []).map(b => ({ to: b.to, r: b.r, below: b.below })) } : null,
            rows: ['reg', 'park', '0050'].map(row).filter(Boolean),
            hasBase: !!(PRO._HEALTH_BASE && PRO._HEALTH_BASE.s && PRO._HEALTH_BASE.s.reg) };
    }, /^\d{4}-\d{2}-\d{2}$/.test(process.env.REGOBS_START || '') ? process.env.REGOBS_START : null);
    if (process.env.REGOBS_START) console.log(`⚠️ 試跑:起算日改成 ${process.env.REGOBS_START}(⛔ 排程不設這個)`);
} catch (e) { await browser.close(); die('打不開 / 算不出來:' + String(e).slice(0, 200)); }
await browser.close();

const V = verdictOf(O, since);
console.log('REGOBS|' + JSON.stringify(O));
const md = d => String(d || '').slice(5).replace('-', '/'), pct = x => (x * 100).toFixed(1) + '%';
const won = v => { const x = Math.round(v - 1e6); return `${Math.round(v).toLocaleString()} 元(${x >= 0 ? '+' : ''}${x.toLocaleString()} 元、${x >= 0 ? '+' : ''}${(x / 1e4).toFixed(1)}%)`; };
if (O && !O.wait && !O.err) {
    console.log(`🧭 情境切換（觀察中）:${O.start} 起第 ${O.days} 個交易日(到 ${O.last})・滿 ${O.months} 個月・切換 ${O.nSw} 次・現在 ${O.fb ? '🛟 已退到保守檔' : O.cur === 'bear' ? '🐻 空頭(不買、錢放現金)' : O.cur === 'rng' ? '〰️ 盤整(不買新股、0050 照停)' : '照 🅿️ 做'}`
        + `${O.ready ? '・✅ 觀察條件已滿(6 個月 + 1 次切換)' : ''}`);
    for (const r of O.rows || []) console.log(`   ${r.name}:${r.err ? '⚠️ ' + r.err : r.v != null ? `100 萬 → ${won(r.v)}・中途最多賠 ${r.dd != null ? r.dd.toFixed(1) + '%' : '—'}` : '—'}`
        + `${r.k === 'reg' && !r.err ? `・空頭 ${r.bearDays ?? 0} 天・盤整 ${r.rngDays ?? 0} 天${r.fbDays ? `・退場 ${r.fbDays} 天` : ''}` : ''}`);
    console.log(`   失靈檢查:${!O.hasBase ? '⏳ 門檻還沒嵌(_HEALTH_BASE.s.reg)' : !O.check ? '⏳ 還不到第一格' : `每 21 天一格、門檻 ${pct(O.check.lim)}、已判 ${O.check.blocks.length} 格(低於門檻 ${O.check.blocks.filter(b => b.below).length} 格)、下一格還有 ${O.check.left} 天${O.check.flag ? `・🚨 ${O.check.flag} 觸發` : ''}`}`);
    for (const e of O.events) console.log(`   ${String(e.d) > since ? '🆕' : '  '} ${md(e.d)} ${e.t}`);
} else if (O && O.wait) console.log(`🧭 情境切換（觀察中）:⏳ ${O.start} 收盤之後才有第一天`);
else console.log(`🧭 情境切換（觀察中）:⚠️ ${O ? O.err : '沒有結果'}`);
console.log(`VERDICT: ${V}(${since} 之後${V === 'EVENT' ? '有新事件 → 重驗' : V === 'NO_EVENT' ? '沒有新事件 → 不用做什麼' : ''})`);
process.exit(V === 'ERR' ? 1 : 0);

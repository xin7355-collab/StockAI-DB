#!/usr/bin/env node
// 🧭 V82.8.2 產業作戰室 📒「100 萬同一天起跑」多一列「🧭 情境切換（觀察中）」—— EXP-20261206-01 題 A 過關那一套的紙上帳
//   使用者 12/06 的 16 題規格:先研究 + 網站紙上帳觀察(⛔ App 選項、⛔ 自動下單、⛔ Telegram);觀察 ≥ 6 個月而且碰過 ≥ 1 次切換才決定下一步;
//   失靈 → 自動退到保守檔(全部 0050 不動)、換回來要使用者點頭;有事才驗(切換滿 5 天 / 失靈)。
//
// ⛔ 釘住(INJECT=1 注入三種壞寫法,每一種都要叫得出來):
//   ⓐ `_bearMap()` == `_leadBearAt()` 每一天(同一條空頭定義,⛔ 第二份)
//   ⓑ 決定性對照:reg 永遠不是空頭、沒有退場 → 跟 🅿️ 那一列逐日一模一樣(o.reg 只加不改)
//   ⓒ 空頭看「前一個交易日收盤」:第一個空頭收盤日 X 當天照常停 0050、X 的下一天收盤才全換現金(那天還跟著 0050 動)、再下一天起淨值不動
//   ⓓ 空頭那幾天名單上到觸發價也不買;空頭結束那天收盤照常停回 0050
//   ⓔ 失靈退場:退場那天收盤手上的股票全賣、全部停 0050;之後空頭也照抱 0050(淨值跟著 0050 動)、⛔ 再買;使用者點頭的 resume 之後恢復
//   ⓕ 觀察進度 `_regimeObsInfo`:新情境滿 5 個交易日才算一次切換、沒滿的不算;滿 6 個月 + 1 次切換才 ready;事件 = 切換滿 5 天那天 + 失靈
//   ⓖ 整條串起來(`_raceLoad` + `_healthCheck('reg')`):連 2 格 21 天報酬低於歷史 2.5% → regObs.fb = 第 2 格最後一天、那一列隔天起全部 0050
//   ⓗ 畫面:六列裡有 🧭、觀察進度那一塊、🏠 今天一行;⛔ 🔴🟢、390px 不橫捲、無 pageerror
//   ⓘ 範圍:散戶 App(index.html)/ auto_trade.py / Telegram(alert_system.py)⛔ 出現這一套;常數 exit 固定 atr2、6 個月、1 次、5 天、resume 預設空
// 跑法:node scripts/test_regimeobs.mjs ・INJECT=1 node scripts/test_regimeobs.mjs(注入必紅)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'pro.html'), 'utf8');

const INJ = {
  sameday: ["const bearT = !!(reg && dPrev && reg.bear(dPrev))", "const bearT = !!(reg && dPrev && reg.bear(d))"],
  nosell: ["if (psh > 0 && p > 0) { cash += psh * p * (1 - h); psh = 0; }", "if (false) { cash += psh * p * (1 - h); psh = 0; }"],
  nofb: ["fbT = !!(reg && reg.fbOn && reg.fbOn(d));", "fbT = false;"],
};

async function run(html) {
  const fails = [];
  const ok = (n, c, e = '') => { if (!process.env.QUIET) console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 320)}`); if (!c) fails.push(n); };
  // ⓘ 範圍(只看原始碼)
  const IDX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), AT = fs.readFileSync(path.join(ROOT, 'auto_trade.py'), 'utf8');
  const AS = fs.existsSync(path.join(ROOT, 'alert_system.py')) ? fs.readFileSync(path.join(ROOT, 'alert_system.py'), 'utf8') : '';
  ok('ⓘ 散戶 App / 自動下單 / Telegram ⛔ 出現這一套(只在產業作戰室觀察)', !/_REGIME_OBS|情境切換（觀察中）/.test(IDX + AT + AS));
  const RO = (html.match(/_REGIME_OBS: (\{[^\n]*\}),\n/) || [])[1];
  let ro = null; try { ro = Function('return ' + RO)(); } catch (_) {}
  ok('ⓘ2 常數:出場固定 atr2、觀察 6 個月、至少 1 次切換、切換要滿 5 天、resume 預設空(要使用者點頭才寫)',
     !!ro && ro.exit === 'atr2' && ro.minMonths === 6 && ro.minSwitch === 1 && ro.swDays === 5 && Array.isArray(ro.resume) && ro.resume.length === 0 && /^\d{4}-\d{2}-\d{2}$/.test(ro.start), RO);

  let chromium; try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); } catch (_) { ({ chromium } = await import('playwright')); }
  const exe = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
  const browser = await chromium.launch({ ...(fs.existsSync(exe) ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'] });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'regobs-')), 'pro.html');
  fs.writeFileSync(tmp, html);
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 200)));
  await page.goto(pathToFileURL(tmp).href);
  await page.waitForFunction(() => typeof PRO !== 'undefined' && !!PRO._raceHot && !!PRO._bearMap, null, { timeout: 30000 });

  const R = await page.evaluate(() => {
    const out = {};
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-01-05', '2026-12-31');
    // 加權:先漲 120 天 → 急跌 40 天(變成空頭)→ 再漲回來(空頭結束)
    const tw = CAL.map((d, i) => i < 120 ? 20000 + 10 * i : i < 160 ? 21190 - 100 * (i - 119) : 17190 + 60 * (i - 159));
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, tw[i]])), days: CAL.slice() }; PRO._bearMapC = null;
    const bm = PRO._bearMap();
    // ⓐ 跟 _leadBearAt 每一天一樣
    let diff = 0, nb = 0; for (const d of CAL) { const a = PRO._leadBearAt(d), b = bm.has(d) ? bm.get(d) : null; if (a !== b) diff++; if (b) nb++; }
    out.a = { diff, nb };
    const bear = CAL.filter(d => bm.get(d)), X = bear[0], iX = CAL.indexOf(X), Y = CAL[CAL.indexOf(bear[bear.length - 1]) + 1];   // X = 第一個空頭收盤日、Y = 空頭後第一個不是空頭的收盤日
    out.X = X; out.Y = Y; out.nBear = bear.length;
    const days = CAL.filter(d => d >= CAL[iX - 5]);
    const b50 = CAL.map((d, i) => ({ d, c: 100 + i * 0.1 }));              // 0050 每天都漲 → 有沒有停 0050 一看就知道
    const kl = (px) => CAL.map(d => { const c = px[d] ?? 50; return { date: d.replace(/-/g, '/'), open: c, high: c + 0.5, low: c - 0.5, close: c, volume: 1000 }; });
    const base = { days, K: { A: kl({}), B: kl({}) }, b50, div: null, rule: 'atr2', park: true };
    // ⓑ reg 永遠不是空頭、沒有退場 == 🅿️(同一份名單:X 之後第 3 天 A 到觸發價)
    const dA = CAL[iX + 3], lists = new Map([[CAL[iX + 2], [{ s: 'A', trig: 49 }]]]);
    base.K.A = kl({ [dA]: 50 });
    const P = PRO._raceHot({ ...base, lists }), G0 = PRO._raceHot({ ...base, lists, reg: { bear: () => false } });
    out.b = { same: JSON.stringify(P.eq) === JSON.stringify(G0.eq) && P.cnt.buy === G0.cnt.buy, buyP: P.cnt.buy };
    // ⓒ ⓓ 真的空頭
    const reg = { bear: d => !!bm.get(d) };
    const G = PRO._raceHot({ ...base, lists, reg });
    const v = d => G.eq.find(q => q.d === d).v, vP = d => P.eq.find(q => q.d === d).v;
    out.c = { vXm1: v(CAL[iX - 1]), vX: v(X), vX1: v(CAL[iX + 1]), vX2: v(CAL[iX + 2]), vX3: v(CAL[iX + 3]), pX: vP(X), pX1: vP(CAL[iX + 1]) };
    out.d = { buy: G.cnt.buy, bear: G.cnt.bear, bearDays: G.cnt.bearDays, vYm1: v(CAL[CAL.indexOf(Y) - 1]), vY: v(Y), vY1: v(CAL[CAL.indexOf(Y) + 1]), vY2: v(CAL[CAL.indexOf(Y) + 2]), h2: PRO._RACE_PCOST / 100 };
    // ⓔ 失靈退場:Y 之後第 3 天名單 B 到觸發價買進 → 第 10 天收盤失靈(F)→ 第 11 天收盤全賣、全部 0050;resume 在第 30 天
    const iY = CAL.indexOf(Y), dB = CAL[iY + 3], F = CAL[iY + 10];
    { const px = {}; for (let k = 3; k <= 25; k++) px[CAL[iY + k]] = 60; base.K.B = kl(px); }
    const lists2 = new Map([[CAL[iY + 2], [{ s: 'B', trig: 59 }]], [CAL[iY + 20], [{ s: 'A', trig: 1 }]]]);
    base.K.A = kl({ [CAL[iY + 21]]: 50 });
    const days2 = CAL.filter(d => d >= CAL[iX - 5]);
    const E = PRO._raceHot({ ...base, days: days2, lists: lists2, reg: { ...reg, fbOn: d => PRO._regFbOn(d, F) } });
    const E0 = PRO._raceHot({ ...base, days: days2, lists: lists2, reg });
    const ve = d => E.eq.find(q => q.d === d).v;
    out.e = { fbSell: E.cnt.fbSell, fbDays: E.cnt.fbDays, buyAfter: E.trades.filter(t => t.d > F).length, buyAfter0: E0.trades.filter(t => t.d > F).length,
              mv: ve(CAL[iY + 13]) > ve(CAL[iY + 12]), live: E.live.length, psh: E.psh > 0, cash: E.cash };
    const keepR = PRO._REGIME_OBS.resume; PRO._REGIME_OBS.resume = [CAL[iY + 20]];
    out.e2 = { before: PRO._regFbOn(CAL[iY + 19], F), at: PRO._regFbOn(CAL[iY + 20], F), after: PRO._regFbOn(CAL[iY + 25], F), pre: PRO._regFbOn(F, F) };
    const Er = PRO._raceHot({ ...base, days: days2, lists: lists2, reg: { ...reg, fbOn: d => PRO._regFbOn(d, F) } });
    out.e2.buyResume = Er.trades.filter(t => t.d > CAL[iY + 20]).length;
    PRO._REGIME_OBS.resume = keepR;
    return out;
  });
  ok('ⓐ `_bearMap()` == `_leadBearAt()` 每一天都一樣(合成走勢裡真的有空頭日)', R.a.diff === 0 && R.a.nb >= 10, JSON.stringify(R.a));
  ok('ⓑ ⭐ 決定性對照:reg 永遠不是空頭 → 跟 🅿️ 那一列逐日一模一樣(而且真的有買)', R.b.same && R.b.buyP === 1, JSON.stringify(R.b));
  ok('ⓒ ⭐ 空頭看「前一天收盤」:X 當天照常跟著 0050 動、X+1 收盤才換現金(那天還跟著 0050 動)、X+2 起淨值不動',
     R.c.vX > R.c.vXm1 && R.c.vX1 > R.c.vX && Math.abs(R.c.vX2 - R.c.vX1) < 1e-6 && Math.abs(R.c.vX3 - R.c.vX2) < 1e-6 && Math.abs(R.c.vX - R.c.pX) < 1e-6, JSON.stringify(R.c));
  ok('ⓓ 空頭那幾天到觸發價也不買(A 沒買、名單有記到);空頭結束那天收盤照常停回 0050(之後又跟著 0050 漲)',
     R.d.buy === 0 && R.d.bear >= 1 && R.d.bearDays >= 10 && Math.abs(R.d.vY - R.d.vYm1) < 1e-6 && Math.abs(R.d.vY1 / R.d.vY - (1 - R.d.h2 / 2) ** 2) < 1e-9 && R.d.vY2 > R.d.vY1, JSON.stringify(R.d));
  ok('ⓔ 失靈退場:退場那天收盤手上的 1 檔賣掉、全部停 0050(之後跟著 0050 漲)、退場後 ⛔ 再買(沒退場那版會買)',
     R.e.fbSell === 1 && R.e.fbDays > 20 && R.e.buyAfter === 0 && R.e.buyAfter0 >= 1 && R.e.mv && R.e.live === 0 && R.e.psh && R.e.cash < 1, JSON.stringify(R.e));
  ok('ⓔ2 換回來:只有使用者寫進 resume 的那天起才恢復(那天之前照退場、之後照常買)', R.e2.pre === false && R.e2.before === true && R.e2.at === false && R.e2.after === false && R.e2.buyResume >= 1, JSON.stringify(R.e2));

  // ⓕ 觀察進度(純函式)
  const F2 = await page.evaluate(() => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-11-02', '2027-07-30');
    // 前一天收盤:一開始空頭 → 照常 3 天(沒滿 5 天,不算)→ 空頭 → 照常 30 天(算 1 次)→ 結尾
    const lab = CAL.map((d, i) => i < 40 ? 1 : i < 43 ? 0 : i < 60 ? 1 : 0);
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, 100])), days: CAL.slice() };
    PRO._bearMapC = { T: PRO._twii, m: new Map(CAL.map((d, i) => [d, !!lab[i]])) };
    const keep = PRO._REGIME_OBS; PRO._REGIME_OBS = { ...keep, start: CAL[1], resume: [] };
    const eq = CAL.slice(1).map(d => ({ d, v: 1e6 }));
    const mk = n => PRO._regimeObsInfo({ S: CAL[1], days: n, last: CAL[n], rows: [{ k: 'reg', eq: eq.slice(0, n), v: 1e6 }], regObs: { fb: null, check: null } });
    const o1 = mk(70), o2 = mk(CAL.length - 1);
    const o3 = PRO._regimeObsInfo({ S: CAL[1], days: 120, last: CAL[120], rows: [{ k: 'reg', eq: eq.slice(0, 120), v: 1e6 }], regObs: { fb: CAL[100], check: null } });
    PRO._REGIME_OBS = keep; PRO._bearMapC = null;
    return { o1: { nSw: o1.nSw, sw: o1.sw.map(x => [x.k, x.n, x.ok]), ev: o1.events.map(e => e.d), ready: o1.ready, months: o1.months, cur: o1.cur },
             o2: { nSw: o2.nSw, ready: o2.ready, months: o2.months }, o3: { ev: o3.events.map(e => [e.d, e.t]), fb: o3.fb }, sw5: CAL[61 + 4], last: CAL[CAL.length - 1] };
  });
  ok('ⓕ 新情境滿 5 個交易日才算一次切換(3 天那段不算、空頭 17 天那段算、之後照常那段算);事件日 = 第 5 天',
     F2.o1.nSw === 2 && F2.o1.sw.some(x => x[0] === 'bull' && x[1] === 3 && !x[2]) && F2.o1.ev.includes(F2.sw5) && F2.o1.cur === 'bull', JSON.stringify(F2.o1));
  ok('ⓕ2 ready = 滿 6 個月而且換過 ≥ 1 次(2 個多月 → 還沒;8 個月 → 到了)', F2.o1.ready === false && F2.o1.months < 6 && F2.o2.ready === true && F2.o2.months >= 6, JSON.stringify([F2.o1, F2.o2]));
  ok('ⓕ3 失靈也是事件(該重驗了)', F2.o3.fb && F2.o3.ev.some(e => /失靈/.test(e[1])), JSON.stringify(F2.o3));

  // ⓖ 整條串起來:_raceLoad(起算日 = 觀察起算日)+ 失靈規則
  const G = await page.evaluate(async () => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-06-01', '2027-03-31');
    const S = '2026-12-07', iS = CAL.indexOf(S);
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, 20000 + i * 5])), days: CAL.slice() }; PRO._bearMapC = null;   // 一路漲 = 沒有空頭
    // 0050:起算日後先漲 → 跌兩個月(兩格 21 天都很差)→ 再漲
    const p50 = CAL.map((d, i) => { const k = i - iS; return k < 10 ? 100 + i * 0.01 : k < 52 ? 100 + iS * 0.01 + 0.1 - (k - 9) * 0.6 : 100 + iS * 0.01 + 0.1 - 42 * 0.6 + (k - 51) * 0.3; });
    const K50 = CAL.map((d, i) => ({ date: d.replace(/-/g, '/'), open: p50[i], high: p50[i], low: p50[i], close: p50[i], volume: 1 }));
    PRO.fetchJson = async (u) => { if (/pick_history/.test(u)) return { days: [] }; if (/dividends_hist/.test(u)) return { d: {} }; if (/0050/.test(u)) return K50; return []; };
    PRO._poliDiv = null; PRO._rlK = {};
    const H = PRO._HEALTH_BASE, keepH = JSON.stringify(H);
    // 合成的歷史:21 天報酬的 2.5% = −5%(⛔ 真的門檻要等回測)
    PRO._HEALTH_BASE = { ...H, s: { ...H.s, reg: { q: { 21: H.lv.map((p, j) => -0.05 + j * 0.01) } } } };
    const keep = PRO._REGIME_OBS; PRO._REGIME_OBS = { ...keep, start: S, resume: [] };
    PRO._regObs = null; PRO._regObsSig = null; PRO._regObsP = null;
    const r = await PRO._raceLoad(S);
    const reg = r.rows.find(x => x.k === 'reg'), park = r.rows.find(x => x.k === 'park');
    const C = r.regObs && r.regObs.check;
    const out = { fb: r.regObs && r.regObs.fb, blocks: C ? C.blocks.map(b => [b.to, +(b.r * 100).toFixed(2), b.below]) : null, fbDays: reg.fbDays, regV: reg.v, parkV: park.v, rows: r.rows.map(x => x.k) };
    // 沒有歷史門檻 → 不判(⛔ 硬判)
    PRO._HEALTH_BASE = { ...H, s: { ...H.s } }; delete PRO._HEALTH_BASE.s.reg;
    const r2 = await PRO._raceLoad(S); out.noBase = r2.regObs && r2.regObs.fb;
    PRO._HEALTH_BASE = JSON.parse(keepH); PRO._REGIME_OBS = keep;
    return out;
  });
  ok('ⓖ 整條串起來:連 2 格 21 天報酬低於歷史 2.5% → regObs.fb = 第 2 格最後一天;那一列之後全部 0050(沒有空頭 → 其他天跟 🅿️ 一樣)',
     !!G.fb && G.blocks && G.blocks.filter(b => b[2]).length >= 2 && G.blocks.findIndex(b => b[2]) >= 0 && G.fb === G.blocks[G.blocks.findIndex((b, i) => b[2] && i > 0 && G.blocks[i - 1][2])][0] && G.fbDays > 0, JSON.stringify(G));
  ok('ⓖ2 歷史門檻還沒產生 → ⛔ 判失靈(fb = null)', G.noBase == null, JSON.stringify(G.noBase));

  // ⓗ 畫面
  const U = await page.evaluate(async () => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-06-01', '2027-01-29');
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, i < 150 ? 20000 + i * 5 : 20750 - (i - 149) * 40])), days: CAL.slice() }; PRO._bearMapC = null;
    const K50 = CAL.map((d, i) => ({ date: d.replace(/-/g, '/'), open: 100 + i * 0.05, high: 101, low: 99, close: 100 + i * 0.05, volume: 1 }));
    PRO.fetchJson = async (u) => { if (/pick_history/.test(u)) return { days: [] }; if (/dividends_hist/.test(u)) return { d: {} }; if (/0050/.test(u)) return K50; return []; };
    PRO._poliDiv = null; PRO._rlK = {};
    const keep = PRO._REGIME_OBS; PRO._REGIME_OBS = { ...keep, start: '2026-12-07', resume: [] };
    localStorage.setItem('proRecoStart', '2026-12-07');
    PRO._regObs = null; PRO._regObsSig = null; PRO._raceSig = null; PRO._race = null;
    try { PRO.switchTab('fish'); } catch (_) {}
    PRO._recoLedgerRender();
    for (let i = 0; i < 160 && !document.querySelector('[data-regobs="ok"]'); i++) await new Promise(q => setTimeout(q, 100));
    const race = document.getElementById('recoRace');
    const out = { rows: race ? [...race.querySelectorAll('[data-racerow]')].map(e => e.dataset.racerow) : [], obs: !!document.querySelector('[data-regobs="ok"]'),
      rg: race ? (race.innerText.match(/.{0,40}[🔴🟢].{0,40}/u) || [''])[0] : '',
      txt: race ? race.innerText : '', prog: (document.querySelector('[data-regobs-progress]') || {}).innerText || '' };
    window.scrollTo(80, 0); out.sx = window.scrollX; window.scrollTo(0, 0);
    const box = document.createElement('div'); box.id = 'homeRace'; document.body.appendChild(box);
    await PRO._homeRace(); out.home = (document.querySelector('[data-home-regobs]') || {}).innerText || ''; box.remove();
    localStorage.removeItem('proRecoStart'); PRO._REGIME_OBS = keep;
    return out;
  });
  ok('ⓗ 畫面:六列裡有 🧭(緊接 🅿️)、觀察進度那一塊(第幾天 / 幾個月 / 換過幾次 / 失靈檢查)', U.rows.join() === 'park,reg,hot,0050' || U.rows.join() === 'park,reg,hot,lead,leadcash,0050' ? U.obs && /觀察進度/.test(U.prog) && /換過/.test(U.prog) && /失靈檢查/.test(U.txt) : false, JSON.stringify({ ...U, txt: U.txt.slice(0, 200) }));
  ok('ⓗ2 ⛔ 🔴🟢、390px 不橫捲、🏠 今天有一行', !/[🔴🟢]/u.test(U.txt) && U.sx <= 2 && /情境切換（觀察中）/.test(U.home), JSON.stringify({ sx: U.sx, home: U.home, rg: U.rg }));
  ok('ⓩ 無 pageerror', errs.length === 0, errs.join(' | '));
  await browser.close();
  return fails;
}

if (process.env.INJECT) {
  let bad = 0;
  for (const [k, [a, b]] of Object.entries(INJ)) {
    if (!SRC.includes(a)) { console.log(`❌ 注入 ${k}:找不到要改的那一行(測試過期了):${a.slice(0, 80)}`); bad++; continue; }
    process.env.QUIET = '1';
    const f = await run(SRC.replace(a, b));
    console.log(`${f.length ? '✅' : '❌'} 注入 ${k} → ${f.length ? '紅:' + f.join(' / ').slice(0, 160) : '⛔ 全綠(這個注入沒被抓到)'}`);
    if (!f.length) bad++;
  }
  console.log(bad ? `\n❌ ${bad} 種注入沒被抓到` : `\n✅ ${Object.keys(INJ).length} 種注入全部叫得出來`);
  process.exit(bad ? 1 : 0);
}
const f = await run(SRC);
console.log(f.length ? `\n❌ ${f.length} 條失敗:${f.join(' / ')}` : '\n✅ REGIMEOBS_PASS(全部通過)');
process.exit(f.length ? 1 : 0);

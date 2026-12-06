#!/usr/bin/env node
// 🧭 V82.8.3 產業作戰室 📒「100 萬同一天起跑」多一列「🧭 情境切換（觀察中）」—— EXP-20261206-04 的候選(A1 空頭換現金 + RNG-b 盤整不買)的紙上帳
//   (V82.8.2 先寫好、照「題 A 沒過就不上」拿掉;12/06 事後補驗 EXP-04 三項都過 → 使用者核准放上作戰室觀察)
//   使用者 12/06 的 16 題規格:先研究 + 網站紙上帳觀察(⛔ App 選項、⛔ 自動下單、⛔ Telegram);觀察 ≥ 6 個月而且碰過 ≥ 1 次切換才決定下一步;
//   失靈 → 自動退到保守檔(全部 0050 不動)、換回來要使用者點頭;有事才驗(切換滿 5 天 / 失靈)。
//
// ⛔ 釘住(INJECT=1 注入十種壞寫法,每一種都要叫得出來):
//   ⓐ `_bearMap()` == `_leadBearAt()` 每一天(同一條空頭定義,⛔ 第二份)
//   ⓐ2 ⭐ 真資料:`_bearMap()` / `_rngMap()` == 回測用的 scripts/regime_days.mjs `regimeOf()` 每一天(都讀 data/^TWII.json;盤整 = 年線 ±5% 內含、空頭優先)
//   ⓑ 決定性對照:reg 永遠不是空頭、沒有退場 → 跟 🅿️ 那一列逐日一模一樣(o.reg 只加不改)
//   ⓒ 空頭看「前一個交易日收盤」:第一個空頭收盤日 X 當天照常停 0050、X 的下一天收盤才全換現金(那天還跟著 0050 動)、再下一天起淨值不動
//   ⓒ2 ⭐ 第一天(起算日)看起算日前一個交易日(reg.d0,= 回測 BEAR_LAG=1 用整段日曆的 i−1):前一天空頭 → 第一天就放現金(⛔ 先停 0050 隔天再賣);⓪ 整條 _raceLoad 有把 d0 傳進去(ⓖ3)
//   ⓓ 空頭那幾天名單上到觸發價也不買;空頭結束那天收盤照常停回 0050
//   ⓓ2 〰️ 盤整(前一天收盤在年線 ±5% 內、不是空頭):到觸發價也不買、0050 照停(淨值跟著 0050 動);盤整最後一天的名單隔天也不買、盤整結束隔天照常買(決定性對照:不理盤整那版三檔都買)
//   ⓔ 失靈退場:退場那天收盤手上的股票全賣、全部停 0050;之後空頭也照抱 0050(淨值跟著 0050 動)、⛔ 再買;使用者點頭的 resume 之後恢復
//   ⓕ 觀察進度 `_regimeObsInfo`:新情境滿 5 個交易日才算一次切換、沒滿的不算;滿 6 個月 + 1 次切換才 ready;事件 = 切換滿 5 天那天 + 失靈
//   ⓕ6 算不出來(讀不到加權 / 0050)→ 寫「⚠️ 算不出來」、⛔ 寫成「⏳ 還沒到起算日」(以前 wait 排在 err 前面)
//   ⓕ4 三種情境(🐻 空頭 / 〰️ 盤整 / 照常):空頭 → 盤整也算一次切換;事件字樣「轉成盤整滿 5 天」;現在是盤整時畫面與 🏠 那一行寫盤整
//   ⓖ 整條串起來(`_raceLoad` + `_healthCheck('reg')`):連 2 格 21 天報酬低於歷史 2.5% → regObs.fb = 第 2 格最後一天、那一列隔天起全部 0050
//   ⓗ 畫面:六列裡有 🧭、觀察進度那一塊、🏠 今天一行;⛔ 🔴🟢、390px 不橫捲、無 pageerror
//   ⓘ 範圍:散戶 App(index.html)/ auto_trade.py / Telegram(alert_system.py)⛔ 出現這一套;常數 exit 固定 atr2、6 個月、1 次、5 天、resume 預設空
//   ⓘ2 常數:起算日 2026-12-07、set A1+RNG-b、年線 240 日、±5%(= 回測 regime_days.mjs RULE;換了就不是回測那一套)
// 跑法:node scripts/test_regimeobs.mjs ・INJECT=1 node scripts/test_regimeobs.mjs(注入必紅)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'pro.html'), 'utf8');

const INJ = {
  sameday: ["const bearT = !!(reg && dR && reg.bear(dR))", "const bearT = !!(reg && dR && reg.bear(d))"],
  nosell: ["if (psh > 0 && p > 0) { cash += psh * p * (1 - h); psh = 0; }", "if (false) { cash += psh * p * (1 - h); psh = 0; }"],
  nofb: ["fbT = !!(reg && reg.fbOn && reg.fbOn(d));", "fbT = false;"],
  rngsameday: ["const rngT = !!(reg && reg.rng && dR && !bearT && reg.rng(dR));", "const rngT = !!(reg && reg.rng && dR && !bearT && reg.rng(d));"],
  rngsell: ["} else if (bearT) {   // 🧭 空頭", "} else if (bearT || rngT) {   // 🧭 空頭"],
  norng: ["const rngT = !!(reg && reg.rng && dR && !bearT && reg.rng(dR));", "const rngT = false;"],
  nod0: ["const dR = i ? dPrev : (reg && reg.d0) || null;", "const dR = dPrev;"],
  waitfirst: ["out.wait = !R || (!R.err && !R.days); return out; }", "out.wait = !R || !R.days; return out; }"],
  nod0load: ["const reg0 = { bear: d => !!bm.get(d), rng: d => !!rm.get(d), d0 }", "const reg0 = { bear: d => !!bm.get(d), rng: d => !!rm.get(d) }"],
  rngbear: ["m.set(d, !bm.get(d) && Math.abs(c[n] / mL - 1) <= B / 100);", "m.set(d, Math.abs(c[n] / mL - 1) <= B / 100);"],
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
  const RD = await import(pathToFileURL(path.join(ROOT, 'scripts', 'regime_days.mjs')).href);
  ok('ⓘ3 常數:起算日 2026-12-07、set A1+RNG-b、盤整 = 年線 240 日 ±5%(跟回測 regime_days.mjs RULE 同一組)',
     !!ro && ro.start === '2026-12-07' && ro.set === 'A1+RNG-b' && ro.rngMa === RD.RULE.ma && ro.rngBand === RD.RULE.rng && RD.RULE.ma === 240 && RD.RULE.rng === 5, JSON.stringify({ ro, rule: RD.RULE }));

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
    // ⓒ2 起算日 = X 的下一天(前一天 X 收盤空頭):給 d0 → 第一天就放現金;不給 d0(舊寫法)→ 第一天先停 0050
    { const days0 = CAL.filter(d => d >= CAL[iX + 1]), cap = PRO._CAP_RULE.cap;
      const H1 = PRO._raceHot({ ...base, days: days0, lists: new Map(), reg: { ...reg, d0: X } }), H0 = PRO._raceHot({ ...base, days: days0, lists: new Map(), reg });
      out.c2 = { v0: H1.eq[0].v, v1: H1.eq[1].v, v5: H1.eq[5].v, bd: H1.cnt.bearDays, n: days0.length, nBear: CAL.filter(d => d >= X && bm.get(d)).length, w0: H0.eq[0].v, cap }; }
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
  ok('ⓒ2 ⭐ 第一天看起算日前一個交易日(reg.d0):前一天空頭 → 第一天起 100 萬原封不動放現金(⛔ 先停 0050 隔天再賣);不給 d0 的舊寫法第一天會停 0050(決定性對照)',
     R.c2.v0 === R.c2.cap && R.c2.v1 === R.c2.cap && R.c2.v5 === R.c2.cap && R.c2.bd >= 6 && R.c2.w0 < R.c2.cap, JSON.stringify(R.c2));
  ok('ⓓ 空頭那幾天到觸發價也不買(A 沒買、名單有記到);空頭結束那天收盤照常停回 0050(之後又跟著 0050 漲)',
     R.d.buy === 0 && R.d.bear >= 1 && R.d.bearDays >= 10 && Math.abs(R.d.vY - R.d.vYm1) < 1e-6 && Math.abs(R.d.vY1 / R.d.vY - (1 - R.d.h2 / 2) ** 2) < 1e-9 && R.d.vY2 > R.d.vY1, JSON.stringify(R.d));
  ok('ⓔ 失靈退場:退場那天收盤手上的 1 檔賣掉、全部停 0050(之後跟著 0050 漲)、退場後 ⛔ 再買(沒退場那版會買)',
     R.e.fbSell === 1 && R.e.fbDays > 20 && R.e.buyAfter === 0 && R.e.buyAfter0 >= 1 && R.e.mv && R.e.live === 0 && R.e.psh && R.e.cash < 1, JSON.stringify(R.e));
  ok('ⓔ2 換回來:只有使用者寫進 resume 的那天起才恢復(那天之前照退場、之後照常買)', R.e2.pre === false && R.e2.before === true && R.e2.at === false && R.e2.after === false && R.e2.buyResume >= 1, JSON.stringify(R.e2));

  // ⓐ2 ⭐ 真資料:作戰室的空頭 / 盤整日子 == 回測(scripts/regime_days.mjs regimeOf)的日子,每一天都一樣(⛔ 兩份定義各寫各的)
  {
    const TWF = path.join(ROOT, 'data', '^TWII.json');
    if (!fs.existsSync(TWF)) ok('ⓐ2 真資料:_bearMap / _rngMap == regime_days.mjs regimeOf 每一天', false, '沒有 data/^TWII.json(先 bash scripts/fetch_testdata.sh)—— ⛔ 不跑假測試');
    else {
      const rows = JSON.parse(fs.readFileSync(TWF, 'utf8'));
      const RD = await import(pathToFileURL(path.join(ROOT, 'scripts', 'regime_days.mjs')).href);
      const tw = rows.map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close })).filter(r => r.d && r.c > 0);
      const st = RD.regimeOf(tw.map(r => r.c));
      const B = await page.evaluate(async (rows) => {
        const keepF = PRO.fetchJson, keepT = PRO._twii;
        PRO.fetchJson = async () => rows; PRO._twii = undefined; PRO._bearMapC = null; PRO._rngMapC = null;
        await PRO._twiiLoad();
        const bm = PRO._bearMap(), rm = PRO._rngMap(), T = PRO._twii;
        const out = T ? T.days.map(d => [d, !!bm.get(d), !!rm.get(d)]) : null;
        PRO.fetchJson = keepF; PRO._twii = keepT; PRO._bearMapC = null; PRO._rngMapC = null;
        return out;
      }, rows);
      let dB = 0, dR = 0, nB = 0, nR = 0, nBoth = 0, near = 0; const ex = [];
      const same = !!B && B.length === tw.length;
      if (same) for (let i = 0; i < tw.length; i++) {
        const [d, b, r] = B[i];
        if (d !== tw[i].d) { dB++; continue; }
        if (b !== st[i].bear) { dB++; if (ex.length < 3) ex.push(['bear', d, b, st[i].bear]); }
        if (r !== st[i].rng) { dR++; if (ex.length < 3) ex.push(['rng', d, r, st[i].rng]); }
        if (st[i].bear) nB++; if (st[i].rng) nR++;
        if (st[i].bear && st[i].bias != null && Math.abs(st[i].bias) <= 5) nBoth++;   // 空頭而且在年線 ±5% 內 = 「空頭優先」那條有被考到
        if (st[i].bias != null && Math.abs(Math.abs(st[i].bias) - 5) < 0.25) near++;     // 邊界附近的日子(±4.75~5.25%)
      }
      ok('ⓐ2 ⭐ 真資料:_bearMap / _rngMap == regime_days.mjs regimeOf 每一天(空頭、盤整、邊界附近、空頭優先那幾天都有考到)',
         same && dB === 0 && dR === 0 && nB >= 50 && nR >= 50 && nBoth >= 5 && near >= 5,
         JSON.stringify({ n: tw.length, got: B && B.length, dB, dR, nB, nR, nBoth, near, ex }));
    }
  }
  // ⓓ2 〰️ 盤整:前一天收盤在年線 ±5% 內(不是空頭)→ 到觸發價也不買、0050 照停;盤整結束隔天照常買
  const D2 = await page.evaluate(() => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2025-01-06', '2026-12-31');
    // 加權:平盤 300 天(年線滿 240 天後 = 盤整)→ 每天漲 0.4%(漲離年線 5% 以上 = 盤整結束;一路漲 = 沒有空頭)
    const tw = CAL.map((d, i) => i < 300 ? 20000 : 20000 * (1 + 0.004 * (i - 299)));
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, tw[i]])), days: CAL.slice() }; PRO._bearMapC = null; PRO._rngMapC = null;
    const bm = PRO._bearMap(), rm = PRO._rngMap();
    const rngD = CAL.filter(d => rm.get(d)), RL = rngD[rngD.length - 1], iL = CAL.indexOf(RL), Z = CAL[iL + 1];   // RL = 最後一個盤整收盤日、Z = 盤整結束那天
    const out = { n: rngD.length, first: rngD[0], RL, Z, Z1: CAL[iL + 2], anyBear: CAL.some(d => bm.get(d)) };
    const b50 = CAL.map((d, i) => ({ d, c: 100 + i * 0.1 }));                // 0050 每天都漲 → 有沒有停 0050 一看就知道
    const kl = (px) => CAL.map(d => { const c = px[d] ?? 50; return { date: d.replace(/-/g, '/'), open: c, high: c + 0.5, low: c - 0.5, close: c, volume: 1000 }; });
    const days = CAL.filter(d => d >= CAL[iL - 20]);
    // C:盤整中的名單(隔天到觸發價)・A:盤整最後一天的名單(隔天 = Z 到觸發價)・B:Z 那天的名單(隔天到觸發價)
    const lists = new Map([[CAL[iL - 10], [{ s: 'C', trig: 49 }]], [RL, [{ s: 'A', trig: 49 }]], [Z, [{ s: 'B', trig: 59 }]]]);
    const K = { C: kl({ [CAL[iL - 9]]: 50 }), A: kl({ [Z]: 50 }), B: kl({ [CAL[iL + 2]]: 60 }) };
    const base = { days, lists, K, b50, div: null, rule: 'atr2', park: true };
    const reg = { bear: d => !!bm.get(d), rng: d => !!rm.get(d) };
    const G = PRO._raceHot({ ...base, reg }), G0 = PRO._raceHot({ ...base, reg: { bear: reg.bear } });
    const v = d => G.eq.find(q => q.d === d).v;
    const r = []; for (let k = iL - 18; k <= iL + 1; k++) r.push(v(CAL[k]) / b50[k].c);   // 盤整那幾天:淨值 ÷ 0050 收盤 一模一樣 = 全部停在 0050
    out.flat = Math.max(...r) - Math.min(...r) < 1e-9 * r[0]; out.up = v(CAL[iL]) > v(CAL[iL - 18]);
    out.buy = G.cnt.buy; out.syms = G.trades.map(t => t.sym + '@' + t.d); out.rng = G.cnt.rng; out.rngDays = G.cnt.rngDays; out.bear = G.cnt.bear;
    out.buy0 = G0.cnt.buy; out.syms0 = G0.trades.map(t => t.sym);
    PRO._bearMapC = null; PRO._rngMapC = null;
    return out;
  });
  ok('ⓓ2 ⭐ 盤整那幾天到觸發價也不買、0050 照停(淨值跟著 0050 漲);盤整最後一天的名單隔天也不買;盤整結束隔天照常買(不理盤整那版三檔都買)',
     D2.n >= 30 && !D2.anyBear && D2.flat && D2.up && D2.buy === 1 && D2.syms[0] === 'B@' + D2.Z1 && D2.rng === 2 && D2.rngDays >= 20 && D2.bear === 0
     && D2.buy0 === 3 && D2.syms0.join() === 'C,A,B', JSON.stringify(D2));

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

  // ⓕ4 三種情境:空頭 → 盤整也算一次切換;事件字樣;現在盤整時畫面 / 🏠 那一行寫盤整
  const F4 = await page.evaluate(() => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-11-02', '2027-07-30');
    // 前一天收盤:空頭 10 天 → 盤整 20 天(算)→ 照常 3 天(沒滿 5 天,不算)→ 盤整 27 天(算)→ 照常(算)
    const lab = CAL.map((d, i) => i < 10 ? 'bear' : i < 30 ? 'rng' : i < 33 ? 'bull' : i < 60 ? 'rng' : 'bull');
    PRO._twii = { m: new Map(CAL.map(d => [d, 100])), days: CAL.slice() };
    PRO._bearMapC = { T: PRO._twii, m: new Map(CAL.map((d, i) => [d, lab[i] === 'bear'])) };
    const keep = PRO._REGIME_OBS; PRO._REGIME_OBS = { ...keep, start: CAL[1], resume: [] };
    PRO._rngMapC = { T: PRO._twii, key: PRO._REGIME_OBS.rngMa + '|' + PRO._REGIME_OBS.rngBand, m: new Map(CAL.map((d, i) => [d, lab[i] === 'rng'])) };
    const eq = CAL.slice(1).map(d => ({ d, v: 1e6 }));
    const mk = n => PRO._regimeObsInfo({ S: CAL[1], days: n, last: CAL[n], rows: [{ k: 'reg', eq: eq.slice(0, n), v: 1e6 }], regObs: { fb: null, check: null } });
    const o = mk(80), o2 = mk(45);
    const h = PRO._regimeObsHtml(o), h2 = PRO._regimeObsHtml(o2), l2 = PRO._regimeObsLine(o2);
    PRO._REGIME_OBS = keep; PRO._bearMapC = null; PRO._rngMapC = null;
    return { sw: o.sw.map(x => [x.k, x.n, x.ok]), nSw: o.nSw, ev: o.events.map(e => [e.d, e.t]), cur: o.cur, cur2: o2.cur,
             e1: CAL[1 + 10 + 4], e2: CAL[1 + 33 + 4], e3: CAL[1 + 60 + 4], h, h2, l2 };
  });
  ok('ⓕ4 三種情境:空頭 → 盤整算一次切換(滿 5 天)、照常 3 天不算;事件「轉成盤整滿 5 天」/「回到照常買滿 5 天」落在第 5 天',
     JSON.stringify(F4.sw) === JSON.stringify([['rng', 20, true], ['bull', 3, false], ['rng', 27, true], ['bull', 20, true]]) && F4.nSw === 3
     && F4.ev.some(e => e[0] === F4.e1 && /轉成盤整滿 5 天/.test(e[1])) && F4.ev.some(e => e[0] === F4.e2 && /轉成盤整滿 5 天/.test(e[1])) && F4.ev.some(e => e[0] === F4.e3 && /回到照常買滿 5 天/.test(e[1])),
     JSON.stringify({ sw: F4.sw, nSw: F4.nSw, ev: F4.ev, e: [F4.e1, F4.e2, F4.e3] }));
  ok('ⓕ5 現在是盤整 → 觀察那一塊寫「〰️ 大盤盤整…不買新的…0050」、情境列表有「〰️ 盤整」、🏠 那一行寫盤整;照常時寫「照 🅿️ 做」;⛔ 🔴🟢',
     F4.cur2 === 'rng' && /〰️ 大盤盤整\(在年線上下 5% 內\):不買新的股票、沒用到的錢照停 0050/.test(F4.h2) && /〰️ 盤整 \d+ 天/.test(F4.h2) && /〰️ 盤整:不買新的、0050 照停/.test(F4.l2)
     && F4.cur === 'bull' && /照 🅿️ 做/.test(F4.h) && !/[🔴🟢]/u.test(F4.h + F4.h2 + F4.l2), JSON.stringify({ cur: F4.cur, cur2: F4.cur2, l2: F4.l2, h2: F4.h2.replace(/<[^>]+>/g, '').slice(0, 300) }));

  // ⓕ6 算不出來 ≠ 還沒到起算日
  const F6 = await page.evaluate(() => { const o = PRO._regimeObsInfo({ S: '2026-12-07', days: 0, last: null, rows: [], err: '讀不到加權指數(交易日曆要靠它)' }), o2 = PRO._regimeObsInfo({ S: '2026-12-07', days: 0, last: null, rows: [], err: null });
    const t = x => PRO._regimeObsHtml(x).replace(/<[^>]+>/g, ''); return { wait: o.wait, err: o.err, h: t(o), wait2: o2.wait, h2: t(o2), line: PRO._regimeObsLine(o) }; });
  ok('ⓕ6 算不出來(讀不到加權)→ 寫「⚠️ 算不出來」、⛔ 寫成「⏳ 還沒到起算日」;真的還沒到 → ⏳;🏠 那一行兩種都不寫',
     !F6.wait && /算不出來/.test(F6.h) && !/收盤開始記/.test(F6.h) && F6.wait2 && /收盤開始記/.test(F6.h2) && F6.line === '', JSON.stringify(F6));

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
  // ⓖ3 整條 _raceLoad:起算日前一個交易日是空頭 → 🧭 那一列第一天就是現金(= d0 有傳進 _raceHot);🅿️ 照常停 0050;觀察那一塊的「現在」= 空頭
  const G3 = await page.evaluate(async () => {
    const wk = (a, b) => { const r = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w && w < 6) r.push(d.toISOString().slice(0, 10)); } return r; };
    const CAL = wk('2026-06-01', '2027-02-26'), S = '2026-12-07';
    PRO._twii = { m: new Map(CAL.map((d, i) => [d, i < 110 ? 20000 + 10 * i : 21090 - 100 * (i - 109)])), days: CAL.slice() }; PRO._bearMapC = null; PRO._rngMapC = null;   // 11/02 起一路跌 = 起算日前一天已經是空頭
    const K50 = CAL.map((d, i) => ({ date: d.replace(/-/g, '/'), open: 100 + i * 0.05, high: 100 + i * 0.05, low: 100 + i * 0.05, close: 100 + i * 0.05, volume: 1 }));
    PRO.fetchJson = async (u) => { if (/pick_history/.test(u)) return { days: [] }; if (/dividends_hist/.test(u)) return { d: {} }; if (/0050/.test(u)) return K50; return []; };
    PRO._poliDiv = null; PRO._rlK = {};
    const keep = PRO._REGIME_OBS; PRO._REGIME_OBS = { ...keep, start: S, resume: [] };
    PRO._regObs = null; PRO._regObsSig = null; PRO._regObsP = null;
    const r = await PRO._raceLoad(S), O = PRO._regimeObsInfo(r);
    const reg = r.rows.find(x => x.k === 'reg'), park = r.rows.find(x => x.k === 'park'), pd = CAL[CAL.indexOf(S) - 1];
    const out = { pdBear: !!PRO._bearMap().get(pd), r0: reg.eq[0] && reg.eq[0].v, r1: reg.eq[1] && reg.eq[1].v, p0: park.eq[0] && park.eq[0].v, bd: reg.bearDays, n: r.days, cur: O.cur, cap: PRO._CAP_RULE.cap };
    PRO._REGIME_OBS = keep; PRO._bearMapC = null; PRO._rngMapC = null;
    return out;
  });
  ok('ⓖ3 ⭐ 整條 _raceLoad:起算日前一天空頭 → 🧭 第一天就是現金(100 萬原封不動)、每一天都算空頭;🅿️ 照常停 0050;觀察那一塊「現在」= 空頭',
     G3.pdBear && G3.r0 === G3.cap && G3.r1 === G3.cap && G3.bd === G3.n && G3.p0 < G3.cap && G3.cur === 'bear', JSON.stringify(G3));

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

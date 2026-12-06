#!/usr/bin/env node
/**
 * 💼 「每天挑 3 檔、照 App 的打法進出」組合回測 —— vs 同期 0050 買進持有
 *
 * 使用者的問題:「如果有一筆錢,每天推薦我 3 隻個股,依照你給的打法及離場,
 *                每個月勝率多少?獲利幾%?跟同時段的 0050 比呢?」
 *
 * ⛔⛔ 最關鍵的方法論陷阱:**前視偏誤(look-ahead bias)**
 *    `_SIGNAL_EDGE` / `_patternFitBacktest` 的成績是用**全期間**算出來的。
 *    如果拿「哪個型態期望值高」去選股,等於**用未來的資訊決定今天買什麼** ——
 *    那種回測一定漂亮,而且一定假。
 *    ⭐ 這裡改成 **walk-forward**:第 T 天選股時,只准用「**出場日 < T**」的
 *      已完成交易來算型態成績。暖身期(前 WARMUP 天)只累積、不下單。
 *
 * ⛔ 其他必須遵守的(CLAUDE.md 鐵則):
 *   ・打法與出場**直接呼叫 App 自己的** `_playbookPatternDefs()`,⛔ 不複製一份判定邏輯
 *   ・**扣交易成本**(來回 0.44%:買賣手續費 0.1425%×2×折數 + 賣出證交稅 0.3%)
 *   ・對照組 = **同期 0050 買進持有**(⛔ 不是跟 0 比)
 *   ・倖存者偏誤:`data/` 只有還在市場的股票 → 結果**偏樂觀**,報告要寫明
 *   ・分層抽樣:⛔ 不可用 `files.sort().slice(0,N)`(台股代號帶產業意義,
 *     那等於只測傳產金融 —— V72.1.7 踩過)
 *
 * 跑法:node scripts/portfolio_backtest.mjs [檔數] [每天幾檔]
 *       node scripts/portfolio_backtest.mjs 600 3
 */
// ⚙️ V77.3.5 playwright 來源:本機開發是絕對路徑、CI(weekly_backtest.yml)是 node_modules —— 同 playbook_scan.mjs 的做法
let chromium;
try { ({ chromium } = await import('/opt/node22/lib/node_modules/playwright/index.mjs')); }
catch (_) { ({ chromium } = await import('playwright')); }
import { DEADLINES } from './lib_fundamentals.mjs';
import { turnCuts, turnBucket } from './lib_turnover.mjs';
import { finSeries, finOnAt } from './lib_finaccel.mjs';
import { valuePrep, valueSeries, valueOnAt, KINDS as VAL_KINDS, CYC_IND } from './lib_value.mjs';
import { accrualSeries, accrualMonthCut, accrualHiAt } from './lib_accrual.mjs';
import { trSeries, scaleFor, loadPx, nhiRate } from './lib_totalreturn.mjs';
import { cliffPrefix, cliffIn } from './lib_cliff.mjs';
import { lbOf } from './lib_lb.mjs';
import { HOT_RULES, HOT_DEFAULT } from './lib_hotrule.mjs';
import { upLimitClose, lockedBar } from './lib_limit.mjs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 📂 V74.4.8:深歷史(klines_deep 合併後,2021 起)放在 repo 外 → 用 DATA_DIR 指過去,⛔ 不動 repo 的 data/
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const MAX_SYMS = +(process.argv[2] || 600);
const PICKS_PER_DAY = +(process.argv[3] || 3);
// 🧭 V77.4.9 做成可調(預設 240 不變):**起點穩健性檢定** —— 把回測起點往後挪幾週重跑,看排名穩不穩。
//   ⭐ 為什麼需要:資金有限時「哪一天剛好有錢買哪一檔」是路徑相依的,同一套出場挪一週起點,
//     總獲利可以差上百萬(V77.4.9 實測 don20 從 +585 → +428 萬)。⛔ 只比一條路徑就換預設 = 拿運氣當證據。
//   ⚠️ 只影響模擬階段(交易快取照樣重用,⛔ 不進 CACHE_KEY)。
const WARMUP = Math.max(60, +(process.env.WARMUP || 240) || 240);   // 暖身:前 N 個交易日只累積成績、不下單
// 🔁 V79.4.7 WARMUPS=a,b,…:載入一次、連跑好幾個起點(每個起點的成績 / 逐日淨值 / 成交跟單獨跑**逐位相同**,test_pbgate 釘住)
//   ⭐ 為什麼:全市場一條約 1.8 分,其中 1.6 分在讀快取 / 股利 / 每檔狀態表,模擬本身約 12 秒 → 17 個起點一次跑快約 6 倍
//   輸出檔名要有 {W}(SUMMARY_OUT / EQUITY_OUT / TAKEN_OUT 換成各自的起點);⛔ 有跨起點累積狀態、還沒驗過逐位相同的開關一律擋下
const WARMUPS = (process.env.WARMUPS || '').trim();
if (WARMUPS && !/^\d+(,\d+)*$/.test(WARMUPS)) { console.error(`🚨 WARMUPS=${WARMUPS} 不認得(要用逗號隔開的整數)`); process.exit(1); }
//   YEARRUNS=2011:0,2011:5,…:同理,一次跑好幾個「逐年模式」(YEAR:YEAR_OFFSET),檔名用 {Y} / {O};⛔ 跟 WARMUPS / YEAR 不可同時設
const YEARRUNS = (process.env.YEARRUNS || '').trim();
if (YEARRUNS && !/^\d{4}:\d+(,\d{4}:\d+)*$/.test(YEARRUNS)) { console.error(`🚨 YEARRUNS=${YEARRUNS} 不認得(要 2024:0,2024:5 這種)`); process.exit(1); }
if (YEARRUNS && (WARMUPS || (process.env.YEAR || '').trim())) { console.error('🚨 YEARRUNS 不可跟 WARMUPS / YEAR 同時設'); process.exit(1); }
const MULTI = !!WARMUPS || !!YEARRUNS;
const RUN_LIST = WARMUPS ? WARMUPS.split(',').map(x => ({ w: Math.max(60, +x || 0) }))
    : YEARRUNS ? YEARRUNS.split(',').map(x => { const [y, o] = x.split(':'); return { y, o: +o }; })
    : [{ w: WARMUP }];
if (MULTI) {
    const _bad = ['YEAR', 'VOLCAP', 'EQGATE', 'ACCR', 'ROTATE', 'EXIT_SCHED', 'USSIG', 'LUDEFER', 'CAL', 'ADD', 'HALFSIG', 'SCALE', 'POOL', 'RKSHAM', 'VAL', 'FIN', 'TURN', 'EMERGING', 'BEAR_EXIT', 'FORCE_EXIT'].filter(k => (process.env[k] || '').trim() && process.env[k] !== 'off');
    if ((process.env.SIZING || 'equal') !== 'equal') _bad.push('SIZING');
    if (_bad.length) { console.error(`🚨 ${WARMUPS ? 'WARMUPS' : 'YEARRUNS'} 還沒驗過跟 ${_bad.join(' / ')} 一起用會不會逐位相同 → 先一次一次單獨跑`); process.exit(1); }
    const _ph = WARMUPS ? ['{W}'] : ['{Y}', '{O}'];
    for (const k of ['SUMMARY_OUT', 'EQUITY_OUT', 'TAKEN_OUT']) if (process.env[k] && !_ph.every(h => process.env[k].includes(h))) { console.error(`🚨 ${WARMUPS ? 'WARMUPS' : 'YEARRUNS'} 時 ${k} 檔名要有 ${_ph.join(' 和 ')}(每一次各寫一份)`); process.exit(1); }
}
// 🚨 V2 改法(600 檔首跑抓到的真問題):第一版用「**全市場**型態平均期望值」排序,
//   結果 576 筆裡有 **479 筆全押同一招**(站上長黑K壓力,每趟只有 +0.30%)——
//   因為同一個型態當天可能 50 檔觸發,而它們的分數**完全一樣**,等於在亂挑。
//   ⭐ 使用者要的是「**每個個股都有最好的打法**」= App 的「打法適配儀」(每檔自己的歷史),
//     ⛔ 不是全市場平均。→ 成績改成 **per-stock × per-pattern**。
const MIN_N = +(process.env.MIN_N || (process.env.GATE === 'lb' ? HOT_RULES[HOT_DEFAULT].minN : 4));   // **這一檔**在**這個型態**打過幾次才准用(GATE=lb 預設讀 lib_hotrule = playbook_scan)
const MIN_MKT_N = (process.env.MIN_MKT_N ?? '') === '' ? 20 : +process.env.MIN_MKT_N;   // 全市場該型態的最低樣本(第二層門檻)
//   🪞 V79.4.9 `MIN_MKT_N=0` = App 對齊(playbook_scan / 決策台沒有這一關);⛔ 不進 CACHE_KEY;不設 = 20,一個字都不變
if (!(Number.isInteger(MIN_MKT_N) && MIN_MKT_N >= 0)) { console.error(`🚨 MIN_MKT_N=${process.env.MIN_MKT_N} 要 ≥ 0 的整數`); process.exit(1); }
// 🟥 V79.4.9 NOLOCK=1:訊號那天**收盤停在漲停價**的候選不買(尾盤 / 收盤競價掛漲停價多半排不到;lib_limit upLimitClose,2015-06 前 ±7%)
//   ⛔ 不進 CACHE_KEY(只多一道候選濾網);不設時一個字都不變
const NOLOCK = process.env.NOLOCK === '1';
// ⏱️ V79.4.9 EOD_DUMP=<檔>:每天「尾盤掃描」的候選(今天觸發 ∧ 過門檻 ∧ 其他濾網,照排序)寫一行 {d, c:[[sym, 招, 排序值, n]]}
//   + EOD_DUMP_SYMS=<json>(陣列,或 {"YYYY-MM":[代號]}):那幾檔當天**所有過門檻的招**也寫進 q(不管今天有沒有觸發)
//   → 給 eod_partial_probe(13:20 判 vs 收盤判)與 test_eod_scan(重播比對)用;⛔ 不進 CACHE_KEY;不設時一個字都不變
const EOD_DUMP = (process.env.EOD_DUMP || '').trim(), EOD_DUMP_SYMS = (process.env.EOD_DUMP_SYMS || '').trim();
// 🎯 V79.4.7 GATE=lb = **App 的 🔥 選股規則**(playbook_scan.mjs;以前這支引擎一直用舊規則 = 陷阱 #37):
//   門檻:這檔這招 n ≥ MIN_N 且 排序值 v = 平均 − LB_Z × 標準差 ÷ √n 扣來回成本後 > 0;候選照 v 排
//   一檔最多 LB_TOP 招:只有這檔 v 排前 LB_TOP 的招觸發才算候選
//   🔁 V79.4.9 預設值 = lib_hotrule.mjs 的 HOT_DEFAULT(照平均:LB_Z 0・每一招都算 LB_TOP 99・MIN_N 8);
//     V72.9.2 ~ V79.4.8 的舊排法 = LB_Z=1.28 LB_TOP=2(保守下界・一檔前 2 招)—— 實測連「同一批候選隨機排」都輸,使用者 10/21 選換
//   ⭐ 決定性對照:GATE=lb LB_Z=0 MIN_N=4 LB_TOP=99 == 不設(test_pbgate 釘住);公式 = lib_lb.mjs(跟 App 跨檔比對)
//   ⛔ 不進 CACHE_KEY(只改候選的門檻與排序,不改進出場)
// 🔁 V79.4.9 GATE=lb 的預設值改讀 lib_hotrule.mjs(= App 現行:照平均排 z 0・每一招都算 99);舊排法 = LB_Z=1.28 LB_TOP=2
const LB_Z = process.env.GATE === 'lb' ? +(process.env.LB_Z ?? HOT_RULES[HOT_DEFAULT].z) : 0;
const LB_TOP = process.env.GATE === 'lb' ? +(process.env.LB_TOP || HOT_RULES[HOT_DEFAULT].top) : 0;
if (process.env.GATE === 'lb' && (!(LB_Z >= 0) || !Number.isFinite(LB_Z) || !(LB_TOP >= 1) || !Number.isInteger(LB_TOP))) { console.error(`🚨 GATE=lb 參數不認得(LB_Z=${process.env.LB_Z} 要 ≥ 0 的數字、LB_TOP=${process.env.LB_TOP} 要 ≥ 1 的整數)`); process.exit(1); }
// 🧾 V79.4.7 LISTK=K:照 App「前一天晚上排好的名單」買 —— 名單只留前 K 檔,今天**名單上那一招**觸發才買
//   🚨 為什麼:App(決策台「今天可以買的」/ auto_trade.py)是前一晚先排好前 2 名、隔天觸發才買;
//     這支引擎預設是「今天所有觸發的裡面挑最好的」→ 永遠有東西可買 = 比實際樂觀(差多少就是這個開關要量的)
//   名單 = playbook_scan 的做法:每檔過門檻的招照下界取前 LB_TOP 招 → 拿掉「昨天已經觸發」的(App 放進「今天已觸發,明天買太晚」)
//     → 一檔只留最好那一招(App 去重)→ 🧬 用**昨天收盤**的位階 / 波動判(App 半夜採礦時算的)→ 照下界排、取前 K 檔
//   ⚠️ 量不到的一件事:App 還會拿掉「明天漲 6% 內都觸發不了」的招(要逐日跑偵測器才知道)→ 這裡那幾招會佔名額 = **偏保守**;
//     引擎預設(不設 LISTK)= 那些全拿掉還外加「事後挑會觸發的」= **偏樂觀** → App 的真實成績夾在兩者中間
//   LIST_FIRED=0 / LIST_BEST=0 / LIST_SELF=0 = 拿掉上面三件(決定性對照:三個都拿掉 + LISTK 很大 == 不設,test_pbgate ⓚ)
//   ⛔ 不進 CACHE_KEY;不設時一個字都不變
const LISTK = +(process.env.LISTK || 0);
const LIST_FIRED = process.env.LIST_FIRED !== '0', LIST_BEST = process.env.LIST_BEST !== '0', LIST_SELF = process.env.LIST_SELF !== '0';
if (process.env.LISTK != null && process.env.LISTK !== '' && !(Number.isInteger(LISTK) && LISTK >= 1)) { console.error(`🚨 LISTK=${process.env.LISTK} 不認得(要 ≥ 1 的整數 = 名單留前幾檔)`); process.exit(1); }
if (LISTK && process.env.GATE !== 'lb') { console.error('🚨 LISTK 要配 GATE=lb(名單就是 App 的 playbook_scan 規則)'); process.exit(1); }
if (LISTK) {
    // 🧪 V79.8.2 以前寫 SIGF / IND_CYC —— **這兩個環境變數根本不存在**(實際是 SIGX、FILTER=indlo|indhi),守門從來沒擋過
    //   名單層要用的濾網一律走 listOk()(INDRS / CCWIN):被擋的⛔ 佔名額,下一檔遞補
    const _lkBad = ['EXIT_SCHED', 'USSIG', 'POOL', 'RKSHAM', 'VAL', 'FIN', 'TURN', 'EMERGING', 'ACCR', 'SIGX'].filter(k => (process.env[k] || '').trim());
    if ((process.env.FILTER || '').split('+').some(f => /^ind/.test(f))) _lkBad.push('FILTER=ind*');
    if (_lkBad.length) { console.error(`🚨 LISTK 還沒驗過跟 ${_lkBad.join(' / ')} 一起用(名單沒有套那些濾網 → 會佔名額)→ 先單獨跑,或改寫成名單層的 listOk`); process.exit(1); }
    if (!['self', 'rand', 'mean', 'shrink'].includes(process.env.RANKBY || 'self')) { console.error(`🚨 LISTK 只支援 RANKBY=self|rand|mean|shrink(實得 ${process.env.RANKBY})`); process.exit(1); }
}
// 🧬 V82.2.8 SIZE=big|small|rand(EXP-20261113-02 股性分流;名單層,被擋的⛔ 佔名額、下一檔遞補):
//   名單那一晚(前一個交易日)通過 🧬 的候選,照「到那一晚為止前 60 個交易日平均每日成交金額(收盤 × 成交量)」
//   用當晚候選自己的中位數切兩半(等於中位數的歸大的一半);rand = 安慰劑:同一池用固定種子(代號 + 日期雜湊)留一半。
//   沒有 60 日成交金額的 → 兩半都不收(⛔ 當成通過)。⛔ 用整段期間的分位數 / 今天的市值。
//   只支援名單模式:候選層(restOk)沒有套 → 不設 LISTK 時這個開關沒有作用,乾脆擋下(⛔ 標著有分流、其實沒分)
const SIZE = (process.env.SIZE || '').trim();
if (SIZE && !['big', 'small', 'rand'].includes(SIZE)) { console.error(`🚨 SIZE=${SIZE} 不認得(big|small|rand)`); process.exit(1); }
if (SIZE && !LISTK) { console.error('🚨 SIZE 只支援名單模式(LISTK)—— 交易快取那一步 ⛔ 設 SIZE'); process.exit(1); }
// 🎯 V79.4.8 重現 App 名單那道「明天漲 6% 內觸發不了就不列」(playbook_scan trigOf;引擎自己算不出來,要逐晚跑偵測器)
//   LIST_DUMP=<檔>:每晚排好的候選(昨天沒觸發・🧬・每檔前 LB_TOP 招,照下界排)前 LIST_DUMP_N 筆寫成一行 → 給 scripts/list_trig.mjs 判
//   LIST_TRIG=<檔>:list_trig.mjs 的產物 → 名單只留「明天漲 6% 內會觸發」的招(t=1 有觸發價 / t=2 不靠價位;LIST_LOOSE=0 只留 t=1 = auto_trade.py 的買法)
//     ⚠️ 名單排到產物沒判過的那一筆 → 當成不能觸發(偏保守),而且記下有幾晚「可能不準」(summary.listk.inexact)
//   ⛔ 都不進 CACHE_KEY;不設時一個字都不變
const LIST_DUMP = (process.env.LIST_DUMP || '').trim(), LIST_DUMP_N = +(process.env.LIST_DUMP_N || 60);
const LIST_TRIG = (process.env.LIST_TRIG || '').trim(), LIST_LOOSE = process.env.LIST_LOOSE !== '0';
// 🧪 V79.8.2「混著用」組合回測的三個開關(候選 / 名單層;⛔ 不進 CACHE_KEY 的兩個 = 不改交易本身;不設時一個字都不變)
//   INDRS=top|bot|shamtop  🏭 只買強勢產業:名單那一晚(前一個交易日)官方產業「近 INDRS_L 日漲跌中位數」排名
//                          top = 只留前 INDRS_N 名的產業 ・bot = 拿掉後 INDRS_N 名 ・shamtop = 安慰劑(每天隨機 N 個產業,同樣個數)
//                          ⛔ 對不到產業的(ETF / 已下市 / 興櫃)一律放行(只擋對得到的;已下市的沒有產業 → 擋掉會變成倖存者偏誤)
//   CCWIN=<{代號:[法說會日期]}> 📞 法說會前 CCWIN_PRE 天到後 CCWIN_POST 天(交易日)先不買;CCWIN_SHIFT=k = 安慰劑(日期全部平移 k 個交易日)
//                          ⛔ 法說會清單只從 2021-07 起 → 窗口早於清單起點 exit 1
//   PSRC=ext:<{代號:{訊號日:[排序分,成交額]}}> 📈 候選換成外部清單(signal_backtest CAND_OUT 整理出來的「符合進場」):
//                          訊號日收盤後才知道 → **隔天收盤買**(交易的 inD = 隔天;停損 = min(隔天最低, 進場 × 0.95))、出場照 EXIT / MAXD
//                          一定配 GATE=ext(⛔ 不看這檔這招的歷史成績 —— App 的 📈 也不看)、照排序分 → 成交額排
const INDRS = process.env.INDRS || '', INDRS_N = +(process.env.INDRS_N || 5), INDRS_L = +(process.env.INDRS_L || 20), INDRS_MIN = +(process.env.INDRS_MIN || 5);
if (INDRS && !['top', 'bot', 'shamtop'].includes(INDRS)) { console.error(`🚨 INDRS=${INDRS} 不認得(top|bot|shamtop)`); process.exit(1); }
if (INDRS && !(Number.isInteger(INDRS_N) && INDRS_N >= 1 && Number.isInteger(INDRS_L) && INDRS_L >= 5)) { console.error(`🚨 INDRS_N=${INDRS_N} / INDRS_L=${INDRS_L} 不認得`); process.exit(1); }
const CCWIN = process.env.CCWIN || '', CCWIN_PRE = +(process.env.CCWIN_PRE ?? 2), CCWIN_POST = +(process.env.CCWIN_POST ?? 1), CCWIN_SHIFT = +(process.env.CCWIN_SHIFT || 0);
if (CCWIN && !(Number.isInteger(CCWIN_PRE) && CCWIN_PRE >= 0 && Number.isInteger(CCWIN_POST) && CCWIN_POST >= 0 && Number.isInteger(CCWIN_SHIFT))) { console.error('🚨 CCWIN_PRE / CCWIN_POST / CCWIN_SHIFT 要是整數'); process.exit(1); }
const PSRC = process.env.PSRC || '';
if (PSRC && !/^ext:.+/.test(PSRC)) { console.error(`🚨 PSRC=${PSRC} 不認得(ext:<檔案>)`); process.exit(1); }
if (PSRC && process.env.GATE !== 'ext') { console.error('🚨 PSRC=ext 要配 GATE=ext(外部清單沒有「這檔這招」的歷史成績)'); process.exit(1); }
if (process.env.GATE === 'ext' && !PSRC) { console.error('🚨 GATE=ext 要配 PSRC=ext:<檔案>'); process.exit(1); }
if (PSRC && (process.env.ENTRY || 'close') !== 'close') { console.error('🚨 PSRC=ext 的進場已經是「訊號隔天收盤」→ ENTRY 不可另外設'); process.exit(1); }
if (PSRC && ((process.env.RANKBY || 'self') !== 'self' || (process.env.EOD_DUMP || '').trim())) { console.error('🚨 PSRC=ext 照外部排序分排 → ⛔ 跟 RANKBY / EOD_DUMP 一起用(那兩個讀這檔這招的歷史成績,外部清單沒有)'); process.exit(1); }
if ((LIST_DUMP || LIST_TRIG) && !LISTK) { console.error('🚨 LIST_DUMP / LIST_TRIG 要配 LISTK(名單才有意思)'); process.exit(1); }
if (LIST_DUMP && (WARMUPS || YEARRUNS)) { console.error('🚨 LIST_DUMP 一次只跑一個起點(名單跟起點無關,跑 WARMUP=最早那個就涵蓋全部)'); process.exit(1); }
if (LIST_DUMP && (process.env.RANKBY || 'self') !== 'self') { console.error('🚨 LIST_DUMP 只支援 RANKBY=self(App 照下界排)'); process.exit(1); }
if (LIST_DUMP && !(Number.isInteger(LIST_DUMP_N) && LIST_DUMP_N >= 1)) { console.error(`🚨 LIST_DUMP_N=${process.env.LIST_DUMP_N} 要 ≥ 1 的整數`); process.exit(1); }
if (LIST_DUMP) fs.writeFileSync(LIST_DUMP, '');   // 每一次重寫(⛔ 接在舊的後面 = 同一晚兩份)
if (EOD_DUMP && process.env.GATE !== 'lb') { console.error('🚨 EOD_DUMP 要配 GATE=lb(尾盤候選就是 App 的選股規則)'); process.exit(1); }
if (EOD_DUMP && LISTK) { console.error('🚨 EOD_DUMP 是「不限名單」的尾盤掃描 → 不可跟 LISTK 一起用'); process.exit(1); }
if (EOD_DUMP && (WARMUPS || YEARRUNS)) { console.error('🚨 EOD_DUMP 一次只跑一個起點'); process.exit(1); }
if (EOD_DUMP_SYMS && !EOD_DUMP) { console.error('🚨 EOD_DUMP_SYMS 要配 EOD_DUMP'); process.exit(1); }
let EOD_SYMS = null;   // null = 不寫 q;Set = 每天同一批;Map(月 → Set)= 每月一批(kbar5_deep 的母體每月換)
if (EOD_DUMP_SYMS) {
    let _j; try { _j = JSON.parse(fs.readFileSync(EOD_DUMP_SYMS, 'utf8')); } catch (e) { console.error(`🚨 EOD_DUMP_SYMS=${EOD_DUMP_SYMS} 讀不到:${e.message}`); process.exit(1); }
    EOD_SYMS = Array.isArray(_j) ? new Set(_j.map(String)) : new Map(Object.entries(_j).map(([m, a]) => [m, new Set((a || []).map(String))]));
    if (!(Array.isArray(_j) ? EOD_SYMS.size : EOD_SYMS.size)) { console.error('🚨 EOD_DUMP_SYMS 是空的'); process.exit(1); }
}
if (EOD_DUMP) fs.writeFileSync(EOD_DUMP, '');   // 每一次重寫
let TRIGM = null;
if (LIST_TRIG) {
    if (!fs.existsSync(LIST_TRIG)) { console.error(`🚨 LIST_TRIG=${LIST_TRIG} 讀不到`); process.exit(1); }
    TRIGM = new Map();
    // ⚠️ z = 那一晚自己就已經觸發(App 放「今天已觸發,明天買太晚」不列)→ 當成不列(引擎的 LIST_FIRED 只看得到交易快取裡的觸發,看不到持有中又觸發的)
    for (const ln of fs.readFileSync(LIST_TRIG, 'utf8').split('\n')) { if (!ln.trim()) continue; const o = JSON.parse(ln); TRIGM.set(`${o.n}|${o.s}|${o.k}`, o.z === 1 ? 0 : o.t); }
    if (!TRIGM.size) { console.error(`🚨 LIST_TRIG=${LIST_TRIG} 是空的`); process.exit(1); }
    console.log(`🎯 名單只留「明天漲 6% 內會觸發」的招(list_trig 判過 ${TRIGM.size.toLocaleString()} 筆${LIST_LOOSE ? '' : ';⛔ 不靠價位的那種也不留 = 自動下單的買法'})`);
}
// 🧱 V79.4.7 CLIFF=N:候選交易「進場前 N 根到出場那根」之間碰到價格斷崖(lib_cliff:相鄰兩根 ×1.5 / ×0.67)→ 整筆剔除
//   🚨 為什麼:全市場第一條 5314(2025-03)/ 6949(2026-08)都是 1 拆 20 沒還原 → 回測當成 −92%,一筆賠 13.8 萬(資料問題,不是真的賠)
//   ⛔ 只剔窗口、不整檔剔除(同 lib_cliff 的原則);剔掉的交易也⛔ 不進每檔成績;不進 CACHE_KEY;不設時一個字都不變
const _clRaw = (process.env.CLIFF ?? '').trim();
if (_clRaw && !/^\d+$/.test(_clRaw)) { console.error(`🚨 CLIFF=${_clRaw} 不認得(要 ≥ 0 的整數 = 進場前多看幾根)`); process.exit(1); }
const CLIFF = _clRaw === '' ? -1 : +_clRaw;
// 🪟 V79.4.6 STATS_WIN=<交易日> / STATS_FROM=<YYYY-MM-DD>:每檔打法成績(stat)與全市場型態成績(mkt)只算
//   「進場日在最近 N 個交易日內」/「這一天以後進場」的交易。
//   ⭐ 為什麼:App 的 K 線最多 1,200 根(miner.py 匯出 `LIMIT 1200`)→ playbook_scan 只看得到最近 ≤1,200 根算每檔成績;
//     這支引擎以前從資料第一天一路累加 → d16(2010 起)到 2022 年已經吃了 12 年歷史 →
//     近 4 年 🔥 同 17 個起點:只有 2021-10 起資料時 +413 萬、d16 +159 萬(2022-06 起兩份價格逐筆相同)。
//   → 要對齊 App 一律設 STATS_WIN=1200。⛔ 不進 CACHE_KEY(只影響模擬階段)、不設時一個字都不變。
const _swRaw = (process.env.STATS_WIN || '').trim();
if (_swRaw && !/^\d+$/.test(_swRaw)) { console.error(`🚨 STATS_WIN=${_swRaw} 不認得(要正整數,單位 = 交易日)`); process.exit(1); }
const STATS_WIN = _swRaw ? +_swRaw : 0;
const STATS_FROM = (process.env.STATS_FROM || '').trim();
if (STATS_FROM && !/^\d{4}-\d{2}-\d{2}$/.test(STATS_FROM)) { console.error(`🚨 STATS_FROM=${STATS_FROM} 不認得(要 YYYY-MM-DD)`); process.exit(1); }
const ENTRY = process.env.ENTRY || 'close';   // close | nextopen | nextclose | nextopen_lim | prevclose_lim(見 page.evaluate 內註解)
// 🧪 V72.9.7 濾網實驗(使用者問「有沒有更好的策略提高勝率」)
//   ⛔ 籌碼濾網做不了 —— 實測 foreign_net 每檔只有中位 28 天有值、trust_net 203/291 檔完全沒有、
//      分點只有 3 天,而回測窗口是 486 天 → 加下去等於做一個無法驗證的東西。
//   ⭐ 下面這三個資料完全足夠(全部來自 K 線 / 加權指數,486 天都在):
//      regime = 大盤(^TWII)收在月線之上才進場
//      liq    = 訊號日成交值 >= LIQ 億(避開流動性差的)
//      conf   = 同一天同一檔至少 CONF 招同時觸發
//   ⚠️ 每一個都可能讓總獲利**下降**(濾掉的可能正是賺最多的)—— 這就是要實測的原因。
// 📅 V73.2.0 行事曆濾網實驗(使用者問「禮拜五容易跌 / 法說會 / 月份 / 結算見轉折」)
//   ⛔ 法說會**沒有資料源**(FinMind 沒有法說會行事曆,MOPS 也沒有結構化免費 API)
//      → 只能用「財報公布截止日」當**近似**,而且必須標明那不是法說會。
//   ⚠️ 月份效應在 13 個月的窗口裡**每個月只有 1 個樣本** —— 驗不了,別假裝驗得了。
//   下面全部是純日期運算,零採礦:
//     nofri/nomon/...  = 那一天不進場(dow 1=一 … 5=五)
//     noset  = 台指期結算日(每月第三個星期三,遇假日順延)不進場
//     nosetw = 結算日那一週都不進場
//     onlyset= **只**在結算日進場(反向檢定 —— 若「結算見轉折」成立,這組應該特別好)
//     norev  = 每月 1~10 日(月營收公布期)不進場
//     nofin  = 財報公布截止日前後 3 個交易日不進場(3/31・5/15・8/14・11/14)
//     nohol  = 長假(休市 >= 4 天)前最後一個交易日不進場
const CAL = (process.env.CAL || '').split('+').filter(Boolean);
// 🔄 V77.3.3 週轉率濾網(使用者:「回測哪個策略結合週轉率勝率提高」)—— 疊在**候選階段**,⛔ 不進 CACHE_KEY(同 FILTER)
//   TURN = lo | mid | hi | sham:5 日週轉率(5 日成交股數 ÷ 集保總股數,同 screener_miner 的 turn5)
//     門檻 = **當天橫斷面** P33 / P66(⛔ 不寫死 %:週轉率隨行情整體起伏,寫死會變成「只在熱絡日進場」)
//     sham = 固定種子隨機三分之一(**安慰劑**:增量必須 ≈0,否則流程本身有 bug,先停)
//   ⚠️ 集保總股數是**快照常數**(增減資的股票歷史週轉率會偏);沒有 `t` 的檔一律**剔除並計數**(⛔ 不可當成通過)
const TURN = process.env.TURN || '';
if (TURN && !['lo', 'mid', 'hi', 'sham'].includes(TURN)) { console.error(`🚨 TURN=${TURN} 不認得(lo|mid|hi|sham)`); process.exit(1); }
// 📦 V77.4.2 營收 YoY 加速濾網(accel_probe 七個 flag 裡唯一六關全過 + 贏 sham 的)—— 同 TURN:疊在**候選階段**,⛔ 不進 CACHE_KEY
//   FIN = acc | gm | eps | sham:公式一律 lib_finaccel(⛔ 這裡不寫第二份);可用日 = 法定截止日(保守,零前視)
//     sham = 固定種子隨機,**通過率跟 FIN=acc 在同一批候選上一樣**(⛔ 不寫死三分之一 —— 安慰劑要同檔數才有意義)
//   ⚠️ 那一天還沒有任何一季可用的檔一律**剔除並計數**(⛔ 不可當成通過);資料 = fin_deep 分支(FIN_DEEP=)
const FIN = process.env.FIN || '';
if (FIN && !['acc', 'gm', 'eps', 'sham'].includes(FIN)) { console.error(`🚨 FIN=${FIN} 不認得(acc|gm|eps|sham)`); process.exit(1); }
const FIN_DEEP = process.env.FIN_DEEP || path.join(ROOT, 'fin_deep', 'fin_deep.json');
// 💎 V77.4.4 價值 × 成長 × 週期濾網(value_probe 的三個模組)—— 同 FIN:疊在**候選階段**,⛔ 不進 CACHE_KEY;⛔ 不擴充 FIN=(sham 的對齊目標不同)
//   VAL = asset|asset2|asset3|earn|earn2|earn4|earnLo|cycle|cycleY|trap|ab|ac|bc|multi | sham:<kind>:公式一律 lib_value(⛔ 這裡不寫第二份)
//     sham **必須帶 kind**,通過率對齊那個 kind 在同一批候選上的實測(⛔ 不寫死);訊號日收盤走既有 selfFeat
//   ⚠️ 還沒有任何一季可用 / 缺欄位 → null → **剔除並計數**(⛔ 不可當成通過);cycle/ac/bc/multi 候選不在循環產業 → 剔除並計數
const VAL = process.env.VAL || '';
const VAL_KIND = VAL.startsWith('sham:') ? VAL.slice(5) : VAL;
if (VAL && !VAL_KINDS.includes(VAL_KIND)) { console.error(`🚨 VAL=${VAL} 不認得(${VAL_KINDS.join('|')}|sham:<kind>)`); process.exit(1); }
const AUX_DIR = process.env.AUX_DIR || DATA;
// 💵 V79.0.7 盈餘品質避雷 ACCR = hi | sham(accrual_probe:應計最高 40% 抱 60 天 −0.70pp、六關全過)—— 疊在**候選階段**,⛔ 不進 CACHE_KEY
//   hi  :進場那個月,應計比率 ≥ 當月全市場(不含金融 17)第 60 百分位 → 剔除(公式一律 lib_accrual,⛔ 這裡不寫第二份)
//   sham:在「有應計資料」的候選裡隨機剔除**同比例**(通過率實測對齊 hi;⛔ 沒有 sham 就分不出「少挑一點」的效果,V77.3.3)
//   ⭐ 這是**避雷**濾網 → 不知道(金融股 / 季數不夠 / 那個月樣本不足)= **保留並計數**(跟 FIN/VAL 的「剔除」刻意相反)
const ACCR = process.env.ACCR || '';
if (ACCR && !['hi', 'sham'].includes(ACCR)) { console.error(`🚨 ACCR=${ACCR} 不認得(hi|sham)`); process.exit(1); }
// 💾 掃描結果快取:同一組 ENTRY/EXIT/STOP/MAXD/GAPCAP 的交易完全一樣 →
//    存起來重用,後面每試一個行事曆假設就從 3 分鐘變成 3 秒。
//    ⛔ 參數不同一定要重掃(檔案內有 meta,對不上會拒絕載入)。
const TRADES_CACHE = process.env.TRADES_CACHE || '';
// 🗃️ V79.4.7 TRADES_CACHE=*.ndjson:一行一筆(第一行 = 表頭 {key[, shard, syms, allSyms]})——
//   🔥 改跑全市場(陷阱 #55)後 16 年的交易約 730MB,超過 node 單一字串上限 512MB → .json 的 readFileSync('utf8') / JSON.stringify 會直接炸;
//   .json 舊格式照舊(不設時一個字都不變)。
// 🧩 SHARD=k/K:只掃 syms 裡 `i % K === k` 那幾檔、寫一份分片快取就結束(⛔ 不跑模擬);K 份到齊用 scripts/merge_trades_cache.mjs 合併,
//   合併後跟單一建逐筆相同(test_tradecache 決定性對照)。⛔ 分片那份不可直接拿來跑。⛔ SHARD 不進 CACHE_KEY。
const TC_ND = TRADES_CACHE.endsWith('.ndjson');
const SHARD = (process.env.SHARD || '').trim();
let SHARD_K = 0, SHARD_N = 0;
if (SHARD) {
    const m = SHARD.match(/^(\d+)\/(\d+)$/);
    if (!m || +m[2] < 2 || +m[1] >= +m[2]) { console.error(`🚨 SHARD=${SHARD} 不認得(要 k/K,0 ≤ k < K、K ≥ 2)`); process.exit(1); }
    if (!TC_ND) { console.error('🚨 SHARD 一定要配 TRADES_CACHE=*.ndjson(分片快取要合併,⛔ 沒有快取等於白掃)'); process.exit(1); }
    SHARD_K = +m[1]; SHARD_N = +m[2];
}
function readNdCache(f) {
    const buf = fs.readFileSync(f); let a = 0, head = null; const trades = [];
    while (a < buf.length) {
        let b = buf.indexOf(10, a); if (b < 0) b = buf.length;
        if (b > a) { const o = JSON.parse(buf.toString('utf8', a, b)); if (head === null) head = o; else trades.push(o); }
        a = b + 1;
    }
    return { ...(head || {}), trades };
}
function writeNdCache(f, head, trades) {
    const tmp = f + '.tmp', fd = fs.openSync(tmp, 'w'); let chunk = JSON.stringify(head) + '\n';
    for (const t of trades) { chunk += JSON.stringify(t) + '\n'; if (chunk.length > 1 << 20) { fs.writeSync(fd, chunk); chunk = ''; } }
    if (chunk) fs.writeSync(fd, chunk);
    fs.closeSync(fd); fs.renameSync(tmp, f);
}
// ⏳ V75.1.1 GRACE=N —— 「進場後前 N 個交易日不執行移動/趨勢類出場」的**通用**寬限期。
//   ⭐ 為什麼要有這支:V74.4.8 第一批實跑時,唐奇安寫錯的變體 `don10w`(進場後前 10 天
//     只看停損)是**全表第一 +708 萬**,比正確版的 don10 還多 81 萬。程式碼註解當時就寫下
//     真正的問題:「要分得出贏的是**唐奇安**還是**別太早砍**」——這支就是為了回答那一句。
//   ⛔ 三條不可改掉的設計:
//     ① 🛑 **停損不受寬限期影響**(`c <= stop` 每一天都跑)→ ⭐ 單筆最大虧損完全不變。
//     ② ⏳ 最長持有 `MAXD` 的強制出場也不受影響(⛔ 不可讓部位無限期抱下去)。
//     ③ 🎯 停利類(tp/rr/half)與時間停損 tmD **不 gate** ——
//        對停利加寬限期只是「延後獲利」,那不是這次要測的設計。
//   🚨 `GRACE` **必須進 `CACHE_KEY`** —— 漏了的話 GRACE=0 的掃描快取會被 GRACE=10 靜默重用,
//      跑出「加了寬限期完全沒差」的假結論,而且**零錯誤訊息**。
const GRACE = Math.max(0, +(process.env.GRACE || 0) || 0);
// ⚖️ V73.2.2 部位縮放實驗 —— ⭐ 這才是上面 53 種濾網真正指向的方向:
//   實測發現「差的環境」每趟**還是正的**(貼著波段高 +0.86%)→ 砍掉它就是砍獲利,
//   所以該調的是**押多少**不是**做不做**。
//   dd60 = 大盤回檔越深押越大 ・flr = 地板股太少(市場太平靜)就減碼 ・both = 兩者相乘
//   ⚠️ 這些桶是從**同一份資料**看出來的 → 有 in-sample 之嫌,
//      唯一的防線是「前後半段一致」(已檢定)+ 機制講得通,⛔ 不可當成保證。
const SCALE = process.env.SCALE || '';
// 🧬 V73.2.3 **個股自身狀態**濾網(使用者:「每隻股票都有他的特性,要用個股的資料檢測」)
//   ⚠️ 先前 53 種測的全是**大盤**狀態,個股自身狀態從沒當過濾網。
//   探針(26 萬筆)顯示全市場層級差異比大盤狀態大:
//     位階高檔 +0.24% vs 低檔 −0.43% ・高波動 +0.31% vs 低波動 −0.40% ・爆量 −0.01% vs 量縮 −0.37%
//   ⛔ 但同一支探針也證明「每檔股票**各有**偏好」不成立(四種狀態延續性全部 ≈ 0)
//      → 所以只能當**全市場通用**的濾網,⛔ 不可做成「這檔喜歡爆量」那種個股標籤。
const SELF = (process.env.SELF || '').split('+').filter(Boolean);
// ⚡ featOf 用:年線乖離 / 20・60 日線只有 SELF 的 nobias* / ma20・ma60・ma2060 用得到(⚠️ 要在掃描之前定義 —— ALLFIRE 建快取時就會呼叫 featOf)
const NEED_B240 = SELF.some(c => c.startsWith('nobias')), NEED_MA = SELF.some(c => c === 'ma20' || c === 'ma60' || c === 'ma2060');
// 🪞 V79.4.9 nobear 只存一個 0/1(⛔ 不存 ma20 / ma60 兩個浮點數 —— 全市場 16 年多出約 1GB,近 4 年那條 4.8GB 就爆了)
const NEED_NB = SELF.includes('nobear');
// 🔬 V73.2.5 偵測器訊號濾網(對照表由 sig_x_playbook_probe.mjs 的 SIGX_OUT 產生)
//   plus  = 只做「命中至少 1 個加分訊號」的
//   minus = 排除「命中任何扣分訊號」的
//   ⚠️ 加分/扣分名單是從**同一份資料**選出來的 → 有 in-sample 之嫌,
//      唯一防線是「前後半段同向」(探針已檢定)+ 這裡再看**賺到的錢**。
const SIGX = (process.env.SIGX || '').split('+').filter(Boolean);
const SIGMAP = process.env.SIGMAP || '';
// 🇺🇸 V77.7.7 美股訊號濾網(對照表由 us_tw_lead_probe.mjs 的 EMIT_USSIG 產生)
//   USSIG=<kind>        = 只做「那天美股訊號分數 ≥ USSIG_MIN」的候選(鍵 "sym|date";"*|date" 萬用鍵給加權/板塊層級)
//   USSIG=sham:<kind>   = 安慰劑:跟美股無關、同通過率(照 FIN=sham 的做法)
//   ⛔ 不進 CACHE_KEY(它是候選層濾網,不改交易本身);缺鍵 = 那天沒有美股資料 → 剔除並計數(⛔ 不放行)
const USSIG = process.env.USSIG || '';
const USSIG_MAP = process.env.USSIG_MAP || '';
const USSIG_MIN_ENV = process.env.USSIG_MIN;
// 📈 V77.7.7 EQUITY_OUT:逐日**市值**淨值曲線(cash + 停泊 + 持倉市價),給 core_sat_probe 用;不設時一字不變
const EQUITY_OUT = process.env.EQUITY_OUT || '';
// ⚠️ 門檻做成可調 —— 防過度配適的關鍵檢定:如果只有某個數字才有效,那就是配適出來的
const RANK_MIN = +(process.env.RANK_MIN || 80);
const VOLAT_MIN = +(process.env.VOLAT_MIN || 60);
// 🧪 V80.1.7 低波動門檻(SELF 含 lovolat 時才用;不設 = 35,一個字都不變)—— next-gene-lowvol 要看門檻左右挪(高原)
const VOLAT_MAX = +(process.env.VOLAT_MAX || 35);
// 🧪 V80.1.7 ALLFIRE 快取「建的時候」用的位階 / 波動門檻(不設 = 跟 RANK_MIN / VOLAT_MIN 一樣,一個字都不變)
//   快取只留「訊號日 位階 ≥ AF_RANK 且 波動 ≥ AF_VOL」那幾天多出來的觸發 → 模擬時門檻**更嚴**(RANK_MIN ≥ AF_RANK、VOLAT_MIN ≥ AF_VOL)
//   用的是同一份快取的子集合 → 可以重用(⛔ 不用為了「創一年新高 = 位階 100」再花一小時重建)
//   ⛔ 模擬門檻比快取鬆 → 快取裡根本沒有那些天 → exit 1(⛔ 不可安靜地少算)
const AF_RANK = +(process.env.AF_RANK || RANK_MIN);
const AF_VOL = +(process.env.AF_VOL || VOLAT_MIN);
// 🧪 V80.1.7 AF_VOLMAX:ALLFIRE 快取多出來的觸發**只留**「波動 < AF_VOLMAX」那幾天(給 SELF 含 lovolat 用:next-gene-lowvol 照 App 買法)
//   不設 = 不限(Infinity),快取 key 一個字都不變;設了才進 key。⛔ 配 hivolat(快取少了高波動那幾天)→ exit 1
const AF_VOLMAX = process.env.AF_VOLMAX ? +process.env.AF_VOLMAX : Infinity;
const FILTER = (process.env.FILTER || '').split('+').filter(Boolean);
const LIQ = +(process.env.LIQ || 1);       // 億元
const CONF = +(process.env.CONF || 2);     // 共振:同一天同一檔至少幾招同時觸發
// 🚪 V72.9.8 出場方式實驗 —— ⭐ 進場濾網六種全部實測沒用之後,剩下的槓桿就是**出場**。
//   勝率只有 33%、全靠少數大賺 → 「跌破 5MA 就出」很可能把贏家太早洗掉。
//   ma5(現行) | ma10 | ma20 | trailN(最高點回落 N%) | 純看停損+天數
//   ⚠️ 出場一改,**排序用的 per-stock 成績也跟著改**(同一批交易算出來的)→ 是一整套的替換,前後可比。
// 🚨🚨 V77.4.9 **別名 + 空過守門**(實跑抓到的方法學 bug):
//   App 的設定 key 是 `don`(`_exitRuleKey`),而這支的解析是 `/^don(\d+)w?$/` → **裸字 `EXIT=don` 從來沒被認得**,
//   整支靜默退回「只有停損 + 抱滿 MAXD 天」(= V75.1.1 的「不執行出場」那條路徑),而 log 還照印「出場=don/20日」。
//   受害的是 V76.0.5 ADD / V77.3.3 TURN / V77.4.2 FIN / V77.4.4 VAL 那幾輪的「現行配置」基準
//   (以及 weekly_backtest.yml 的 `EXIT: don`);V75.0.9 的 +585 萬是正確的 `don20` run,不受影響。
//   ⛔ 認不得的 EXIT 一律 exit 1 —— 「參數打錯」跟「刻意不執行出場」⛔ 不可長得一樣。
const _EXIT_ALIAS = { don: 'don20', atr: 'chand2', atr2: 'chand2', trail: 'trail8' };
const EXIT_RAW = process.env.EXIT || 'ma5';
const EXIT = _EXIT_ALIAS[EXIT_RAW] || EXIT_RAW;
const _EXIT_OK = /^(?:ma\d+(?:be\d+)?(?:tp\d+)?(?:rr\d+(?:\.\d+)?)?(?:half\d+)?|trail\d+|chand\d+(?:\.\d+)?(?:_p\d+)?(?:pre\d+(?:\.\d+)?)?(?:be\d+)?(?:tp\d+)?(?:half\d+)?|chandd\d+(?:\.\d+)?|atrt\d+(?:\.\d+)?|don\d+w?|plow|sar|x5_20|none|(?:ma\d+|trail\d+|none)?tm\d+_\d+)$/;
if (!_EXIT_OK.test(EXIT)) { console.error(`🚨 EXIT=${EXIT_RAW} 不認得(別名 ${Object.keys(_EXIT_ALIAS).join('|')};合法樣式 ma5 / ma5tp10 / trail8 / chand2 / chand2be5half5 / chand2tp8 / don20 / don10w / plow / sar / x5_20 / none / ma5tm5_0)`); process.exit(1); }
if (EXIT !== EXIT_RAW) console.log(`🔁 EXIT=${EXIT_RAW} → 正規化成 ${EXIT}(App 的設定 key 對應回測的規則名)`);
const MAXD = +(process.env.MAXD || 20);    // 最長持有幾個交易日
// 🔁 V74.6.3「錯殺」的正解:出場之後條件恢復就買回(⛔ 不是「大跌時不出場」——那 12 種已實測全部沒用)
//   REENTRY = 出場後幾個交易日內,只要**收盤重新站回 5 日線**就買回(0 = 關掉,維持現行)
//   RE_MAX  = 同一個原始訊號最多買回幾次(⛔ 沒有上限的話會在均線上下打乒乓,每趟都付 0.44%)
//   ⚠️ 買回的那一筆是**獨立的一趟**,portfolio 層會照樣扣一次來回成本 → 成本代價自動被算進去。
const REENTRY = +(process.env.REENTRY || 0);
// 🔥 V79.4.8 ALLFIRE=1:每一天觸發都算一個候選(⛔ 原本是「一筆出場後才找下一次觸發」—— 持有期間又觸發的那幾天不見了,
//   名單上會真的觸發的招有一半在快取裡找不到;App 每天尾盤是看「今天有沒有觸發」)
//   ⭐ 每檔每招的成績照舊只算「一筆接一筆」那幾筆(seq=1 = App `_patternFitBacktest` 的算法);其他那幾筆只當候選
//   ⛔ 進 CACHE_KEY(交易清單不一樣);不設時一個字都不變;⛔ 不可跟 REENTRY 一起用(買回是另一種「再進場」)
const ALLFIRE = process.env.ALLFIRE === '1';
if (ALLFIRE && REENTRY > 0) { console.error('🚨 ALLFIRE 不可跟 REENTRY 一起用'); process.exit(1); }
//   ⚠️ 全市場 16 年「每天觸發都留」約 3 倍筆數(記憶體裝不下)→ 多出來的那幾筆(seq=0)只留「訊號日是 🧬」的(候選本來就要過 🧬)
//      → 只能配 SELF 含 high + hivolat;門檻(RANK_MIN / VOLAT_MIN)進 CACHE_KEY(換門檻要重建)
if (ALLFIRE && !SELF.includes('high')) { console.error('🚨 ALLFIRE 要配 SELF 含 high(多出來的觸發只留位階高的那幾天)'); process.exit(1); }
// 🧪 V80.1.7 只看位階、不看波動(next-gene-lowvol 的「全部高位階」):快取要有全部波動那幾天(AF_VOL = 0、不設 AF_VOLMAX)
if (ALLFIRE && !SELF.includes('hivolat') && !SELF.includes('lovolat') && !(AF_VOL <= 0 && !Number.isFinite(AF_VOLMAX))) { console.error(`🚨 ALLFIRE + 只看位階:快取只留 波動 ≥${AF_VOL}・< ${AF_VOLMAX} 那幾天 → 要 AF_VOL=0、不設 AF_VOLMAX`); process.exit(1); }
// 🧪 V80.1.7 lovolat:快取要有低波動那幾天(AF_VOL = 0)、而且模擬的低波動門檻不可比快取寬(VOLAT_MAX ≤ AF_VOLMAX);hivolat 配 AF_VOLMAX = 快取少了高波動那幾天
if (ALLFIRE && SELF.includes('lovolat') && !(AF_VOL <= 0 && VOLAT_MAX <= AF_VOLMAX)) { console.error(`🚨 ALLFIRE + lovolat:快取只留 波動 ≥${AF_VOL}・< ${AF_VOLMAX} 那幾天 → 要 AF_VOL=0 而且 VOLAT_MAX(${VOLAT_MAX})≤ AF_VOLMAX`); process.exit(1); }
if (ALLFIRE && SELF.includes('hivolat') && Number.isFinite(AF_VOLMAX)) { console.error(`🚨 ALLFIRE + hivolat ⛔ 配 AF_VOLMAX(快取少了波動 ≥${AF_VOLMAX} 那幾天)`); process.exit(1); }
if (ALLFIRE && (RANK_MIN < AF_RANK || VOLAT_MIN < AF_VOL)) { console.error(`🚨 ALLFIRE 快取只留 位階 ≥${AF_RANK}・波動 ≥${AF_VOL} 那幾天 → 模擬門檻(${RANK_MIN} / ${VOLAT_MIN})只能更嚴、⛔ 不可更鬆`); process.exit(1); }
// 🎯 V74.9.3 增量檢定(穩定度探針說「哪一招」不會延續 → 那排序到底有沒有在做事?)
//   RANKBY = self(預設,這檔自己在這招的期望值)| rand(候選裡**隨機**排序,固定種子)| mkt(全市場該型態平均 = V1 舊法)
//   GATE   = pat(預設:這檔在**這招**扣成本後為正)| stock(這檔在**任何一招**扣成本後為正 → 不看是哪一招)
const RANKBY = process.env.RANKBY || 'self';
if (!['self', 'rand', 'mkt', 'mom10', 'mean', 'amt', 'vol', 'pos', 'shrink'].includes(RANKBY)) { console.error(`🚨 RANKBY=${RANKBY} 不認得(self|rand|mkt|mom10|mean|amt|vol|pos|shrink)`); process.exit(1); }
//   RANKBY=shrink   = 📏 V80.1.3 小樣本收縮(19 個專案評估 2-1,ZhuLinsen 的想法):排序分 = (這檔這招的總和 + K × 同一招全市場平均) ÷ (n + K)
//                     全市場平均 = 引擎的 mkt(只算訊號日以前已出場的,⛔ 前視);那一招全市場還沒有成績 → 退回這檔自己的平均
//                     ⛔ 只換排序、⛔ 不換門檻(誰進得了名單照舊)→ SHRINK_K=0 == RANKBY=mean(決定性對照)
const SHRINK_K = +(process.env.SHRINK_K ?? 8);
if (RANKBY === 'shrink' && !(SHRINK_K >= 0 && Number.isFinite(SHRINK_K))) { console.error(`🚨 SHRINK_K=${process.env.SHRINK_K} 要 ≥ 0 的數字`); process.exit(1); }
//   RANKBY=amt / vol / pos = 🎯 V79.4.7 照訊號日成交額 / 近 20 日波動 / 一年位階排(⛔ 只用 ≤ 訊號日;拿來比「照每檔歷史成績排」到底有沒有比隨便挑好)
//   RANKBY=mean     = 🎯 V79.4.7 照這檔這招的**平均**排(GATE=lb 時:門檻照 App、排序換回舊的平均 → 拿來分開「門檻」跟「排序」各自的貢獻;GATE=pat 時跟 self 一樣)
// 🚀👑 V78.0.7 從 👑 領頭羊借來試 🧬 的兩件事(候選層,⛔ 不進 CACHE_KEY、不設時逐位相同):
//   RANKBY=mom10    = 候選照「訊號日收盤 vs 10 個交易日前收盤」漲幅排(⛔ 只用 ≤ 訊號日)
//   POOL=N          = 訊號日「近 20 日平均成交金額」全市場(⛔ 不含 0 開頭的 ETF)排名前 N 才可進場
//   POOL=sham:N     = 安慰劑:跟成交額無關、通過率對齊 POOL=N 在「🧬 通過的候選」上的實測(固定種子)
const POOL = process.env.POOL || '';
//   RKSHAM=R       = 位階門檻的安慰劑:照 RANK_MIN 篩完之後,再**隨機**丟掉「位階 < R」那一段佔的比例(⛔ 跟位階無關、固定種子)
//                    → 拿來跟 RANK_MIN=R 比:同樣少挑那麼多檔,贏的是「位階高」還是「少挑一點」
const RKSHAM = +(process.env.RKSHAM || 0);
const POOL_N = +(POOL.replace(/^sham:/, '') || 0);
if (POOL && !(POOL_N > 0)) { console.error(`🚨 POOL=${POOL} 不認得(N|sham:N)`); process.exit(1); }
const GATE = process.env.GATE || 'pat';
if (!['pat', 'stock', 'lb', 'ext'].includes(GATE)) { console.error(`🚨 GATE=${GATE} 不認得(pat|stock|lb|ext)`); process.exit(1); }
// 🎲 V79.4.7 RANKSEED:隨機排序換種子(一個種子只是一次抽籤,⛔ 不可拿一次的結果下結論)
const _SEED0 = +(process.env.RANKSEED || 20260907); let _seed = _SEED0; const _rnd = () => (_seed = (_seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const RE_MAX = +(process.env.RE_MAX || 1);
// 🛑 V72.9.9 停損距離實驗 —— ⭐ 這是整套裡**最沒根據**的一個參數:
//   現行 `min(訊號日最低, 進場×0.95)` 的 −5% 是當初拍腦袋定的,從來沒驗過。
//   lo5(現行) | pct3 | pct8 | pct10 | atr2(2倍ATR) | lo(只用訊號日最低,不設 % 底)
const STOP = process.env.STOP || 'lo5';
// 💰 V73.0.1 部位大小 —— ⚠️⚠️ 這是一個**真正的對接落差**,不是新實驗:
//   前面所有回測都用 **等權**(每筆固定 LOT 元),但 App 的 `_lotsForRisk` 用的是
//   **風險法**(單筆最多虧帳戶 RISK_PCT%,再套單檔上限 25% 帳戶)→ 每筆金額會浮動。
//   ⛔ 也就是說:「買 N 張」這個 App 直接叫使用者照做的數字,**從來沒被回測過**。
//   equal(等權,= 前面所有結果) | risk(風險法,= App 實際給的建議)
const SIZING = process.env.SIZING || 'equal';
// 📐 V77.5.9 ATR 反比部位(ATR 逐字稿「波動大就少買」+ V74.3.8 自己留下的待辦「出場放寬要同步縮小每筆金額」)
//   volpar = LOT × clamp(參考 ATR% ÷ 這檔 ATR%, VP_LO, VP_HI)
//            參考 ATR% = **今天以前**最近 VP_REF 筆通過篩選的候選 ATR% 的中位數(⛔ 不含今天、零前視)
//            ⛔ 不用「今天候選的中位數」—— 一天常常只有 1~2 檔候選,中位數就是它自己 → 倍數恆為 1 = 沒有作用
//   volsham = 安慰劑:倍數從**同一個歷史倍數分布**隨機抽(⛔ 跟這檔的 ATR 無關)→ 分開「部位有變化」本身的效果
//   ⚠️ 跟 V73.0.1 的風險法(risk)不同:**平均投入金額維持在 LOT 附近**,只是高 ATR 少買、低 ATR 多買
const VP_LO = +(process.env.VP_LO || 0.67), VP_HI = +(process.env.VP_HI || 1.5), VP_REF = +(process.env.VP_REF || 500);
if (!['equal', 'risk', 'volpar', 'volsham'].includes(SIZING)) { console.error(`🚨 SIZING=${SIZING} 不認得(equal|risk|volpar|volsham)`); process.exit(1); }
// 🛑 V77.5.9 停損的**成交價**(ATR 逐字稿檢視時照出來的:全站同一條停損有三種執行方式,從來沒量過差多少)
//   close = 收盤跌破停損價 → 用**收盤價**賣(= auto_trade.py 實際做法:現價 <= 停損就用現價賣)⭐ V77.6.0 起預設
//   touch = 盤中最低碰到停損價就賣,成交 min(開盤, 停損價)(= App「📋 複製智慧單」的觸價停損單)
//   stop  = 收盤跌破停損價 → 用**停損價**算賣出價(= V77.5.9 以前所有回測;⚠️ 收盤已經在停損下面了,這個價其實賣不到)
//           ⛔ 只留給「重現舊數字」用 —— 49 個月唐奇安 526 萬(舊)vs 107 萬(收盤)就是這個差
//   ⚠️ CACHE_KEY 仍以「!== 'stop'」判斷要不要帶 STOPFILL → 新預設 close 一定進 key,舊的停損價快取⛔ 不會被誤用
const STOPFILL = process.env.STOPFILL || 'close';
if (!['stop', 'close', 'touch'].includes(STOPFILL)) { console.error(`🚨 STOPFILL=${STOPFILL} 不認得(stop|close|touch)`); process.exit(1); }
// 🐻 V77.6.8 「空頭時手上的也先賣掉?」—— 本站以前**沒測過**(FILTER=bear60 只擋新買、PARK 只動閒錢,沒有任何程式會因 regime 轉空而賣掉持倉)
//   BEAR_EXIT=strict → 大盤嚴格空頭(收 < 60 日線 且 20 日線 < 60 日線,**同 `notBear60` 那一條**)的每一天,持倉一律用**收盤價**賣掉
//   BEAR_EXIT=ma60   → 寬版:只要收盤 < 60 日線就賣(當門檻高原檢定)
// 🚨 V77.6.8 FORCE_EXIT=<json 路徑>:`{sym:[事件日,…]}`(如「進處置公告日」)→ 持倉在事件日**之後第一個交易日開盤**賣掉
//   (公告是收盤後才知道的 → 賣得到的第一個價是隔天開盤;⛔ 用公告日收盤是前視,`gap_probe` 記過那一次)
//   ⛔ 兩個都**必須進 CACHE_KEY**(同 GRACE 的教訓:漏了會把不帶強制出場的舊快取靜默重用,跑出「完全沒差」的假結論)
//   ⛔ 沒設就一個字都不變(CACHE_KEY 字串跟舊版一模一樣,既有快取照樣重用)
const BEAR_EXIT = (process.env.BEAR_EXIT || '').trim();
// 🟥 V78.1.4 LUDEFER=1:「抱滿 MAXD 天」那天剛好收盤鎖漲停 → 延到隔天開盤賣
//   (鎖漲停定義照 dt_daily_probe.lockUp:收盤 ≥ 昨收 × 1.09 且收在最高;只動時間到期那一條,停損 / 出場線不受影響)
const LUDEFER = process.env.LUDEFER === '1';
// ✂️ V78.4.9 HALFSIG:持有中出現「賣出彈窗那種訊號」→ 當天收盤先賣一半,剩下照原本出場規則(使用者:「回測先出一半有沒有用」)
//   gate  = 跟 App 開 App 掃描同一條路:_KBAR_DET_LIST + _tagPush + _alertWorthIt(看空/警示且過入場券)→ = 連續技第 1 擊
//   ovh20 = 只看「急漲過熱(連漲 ≥3 天累積 ≥20%)」(使用者截圖那一則)
//   sham:P = 安慰劑:每個持有日用 hash(代號,日期) < P 隨機先賣一半(P 對齊 gate 的觸發率)
//   ⛔ 進 CACHE_KEY;不設時一個字都不變。⚠️ 股利(DIV_TRADES)仍按整筆算 → 先賣一半那組略被高估(對它有利,不會冤枉它)
const HALFSIG = process.env.HALFSIG || '';
if (HALFSIG && !/^(gate|ovh20|sham:0?\.\d+)$/.test(HALFSIG)) { console.error(`🚨 HALFSIG=${HALFSIG} 不認得(gate / ovh20 / sham:0.05)`); process.exit(1); }
// 💵 V82.8.2 HALFREL=1:先賣一半(half{P} / HALFSIG)的那一半,錢在**賣的那天**回到帳上(以前等整筆出場才回來 = 對先賣一半那組偏保守)
//   交易多兩欄 hd(先賣那天)/ hr(那一半賺幾 %);整筆的 ret 不變(兩半平均)→ 選股門檻的歷史成績不受影響;總損益跟不設時一樣,只差錢回來的時間。
//   ⛔ 進 CACHE_KEY(交易多欄位);不設時一個字都不變。還沒驗過跟 ROTATE / PANIC_SELL 一起用 → 擋下。
const HALFREL = process.env.HALFREL === '1';
if (HALFREL && ((process.env.ROTATE || '').trim() || (process.env.PANIC_SELL || '').trim())) { console.error('🚨 HALFREL 還沒驗過跟 ROTATE / PANIC_SELL 一起用'); process.exit(1); }
if (BEAR_EXIT && !['strict', 'ma60', 'strictlose'].includes(BEAR_EXIT)) { console.error(`🚨 BEAR_EXIT=${BEAR_EXIT} 不認得(strict|ma60|strictlose)`); process.exit(1); }
// 🐻 V77.7.4 strictlose = 同 strict 的空頭日,但**只賣帳面虧損的**(收盤 < 進場價),賺錢的照原規則抱(外部建議「空頭只保留浮盈股票」)
const FORCE_EXIT = (process.env.FORCE_EXIT || '').trim();
let FORCE_MAP = null, FORCE_HASH = '';
if (FORCE_EXIT) {
    let raw;
    try { raw = fs.readFileSync(FORCE_EXIT, 'utf8'); } catch (e) { console.error(`🚨 FORCE_EXIT=${FORCE_EXIT} 讀不到(${e.message})`); process.exit(1); }
    let j; try { j = JSON.parse(raw); } catch (_) { console.error(`🚨 FORCE_EXIT 不是合法 JSON`); process.exit(1); }
    const m = (j && j.d && typeof j.d === 'object') ? j.d : j;
    FORCE_MAP = {};
    for (const [k, v] of Object.entries(m || {})) {
        const ds = (Array.isArray(v) ? v : []).map(x => String(x).replace(/\//g, '-').slice(0, 10)).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x));
        if (ds.length) FORCE_MAP[String(k)] = ds;
    }
    if (!Object.keys(FORCE_MAP).length) { console.error('🚨 FORCE_EXIT 裡一筆事件都沒有(格式 {sym:[YYYY-MM-DD,…]})'); process.exit(1); }
    FORCE_HASH = createHash('md5').update(raw).digest('hex').slice(0, 12);
    console.log(`🚨 強制出場 FORCE_EXIT:${Object.keys(FORCE_MAP).length} 檔 ・${Object.values(FORCE_MAP).reduce((a, x) => a + x.length, 0)} 個事件日(事件日之後第一個交易日**開盤**賣)`);
}
const RISK_PCT = +(process.env.RISK_PCT || 1);
const POS_CAP_PCT = +(process.env.POS_CAP_PCT || 25);   // 單檔上限:帳戶的幾 %(跟 App 一致)
const GAPCAP = +(process.env.GAPCAP || 1);
// 📈 V74.6.1 **加碼**(使用者問「每個個股的進場、加碼、退場都有做了嗎」)——
//   現況:`_ovDecide` 的 'add' 只在**沒有庫存**時才判得出來 → 有部位的人永遠不會被告知「可以加碼」,
//   而且「加碼」這件事**從來沒有被回測過**。⛔ 不可憑空發明一條加碼規則 → 先測。
//   ADD=off  現況(同一檔不重複開倉)
//   ADD=pyr  金字塔加碼:同一檔已持有,新訊號的進場價 **高於**既有那筆 ×(1+ADD_UP%) 才准加
//   ADD=any  同一檔已持有就可以再加(⛔ 不看價格 —— 當對照組用,證明「往上加」有沒有比較好)
//   ⚠️ 加碼那筆一樣吃資金、一樣受 `cash < amt` 擋 → **會排擠其他訊號**,那正是要量的取捨。
const ADD = process.env.ADD || 'off';
const ADD_UP = +(process.env.ADD_UP || 3);    // pyr:要比原本那筆高幾 % 才算「往上加」
const ADD_MAX = +(process.env.ADD_MAX || 2);  // 同一檔最多幾筆(含第一筆)   // nextopen_lim:跳空開高超過幾 % 就不追
const COST0 = 0.44;          // 來回交易成本 %(手續費 0.1425%×2 + 證交稅 0.3%,未打折)
// 💸 V77.7.4 成本壓力測試:COST_X=1.5 / 2 → 策略這一邊的成本乘倍數(⛔ 對照組 0050 那條仍用 COST0,只壓策略)
const COST_X = +(process.env.COST_X || 1);
if (!(COST_X >= 1 && COST_X <= 5)) { console.error(`🚨 COST_X=${process.env.COST_X} 不合理(1~5)`); process.exit(1); }
const COST = COST0 * COST_X;
// 🔁 V77.7.4 換股 ROTATE:錢不夠買今天的新候選時,先賣掉手上「最弱」的一檔(收盤賣、同一個收盤買)
//   weak = 帳面報酬最低的那檔(不管賺賠)・lose = 只賣帳面虧損中最差的(都在賺就不換)
//   sham = 隨機挑一檔賣(⛔ 跟強弱無關 —— 增量一律跟它比,V77.3.3 方法學)・shamlose = 在「帳面虧損」的那幾檔裡隨機挑(lose 的安慰劑)
//   ROT_MIN = 持有滿幾個交易日才准被換掉(預設 5,避免剛買就換)
//   ⛔ 不進 CACHE_KEY(只動資金層);不設時一個字都不變。
const ROTATE = (process.env.ROTATE || '').trim();
if (ROTATE && !['weak', 'lose', 'sham', 'shamlose'].includes(ROTATE)) { console.error(`🚨 ROTATE=${ROTATE} 不認得(weak|lose|sham|shamlose)`); process.exit(1); }
const ROT_MIN = +(process.env.ROT_MIN || 5);
// 🧱 V79.0.4 成交量參與率上限 VOLCAP(StockSharp 回測模擬器的做法:一筆不可吃掉當根太多量)
//   VOLCAP=P → 這一筆投入金額 ⛔ 不可超過訊號日成交金額的 P%(訊號日尾盤成交 → 分母用訊號日整天的成交額,已經是寬鬆的那一邊)
//   VOLCAP_MODE=cut(預設,減量到上限;減完不到 LOT 一成就跳過)| skip(超過就整筆不買,換下一個候選)
//   ⛔ 不進 CACHE_KEY(只動資金層);不設時一個字都不變;設了卻 0 筆被限 → 印出來(⛔ 不是「沒差別」)。
const VOLCAP = +(process.env.VOLCAP || 0);
const VOLCAP_MODE = process.env.VOLCAP_MODE || 'cut';
if (!['cut', 'skip'].includes(VOLCAP_MODE)) { console.error(`🚨 VOLCAP_MODE=${VOLCAP_MODE} 不認得(cut|skip)`); process.exit(1); }
let vcHit = 0, vcCut = 0, vcSkip = 0;
// 🛡️ V79.0.4 帳戶淨值閘門 EQGATE(StockSharp 的 Risk Manager:帳戶虧到某個程度就暫停)—— 只擋「開新倉」,手上的照原規則出場
//   EQGATE=ma:N   → 「不設閘門那一套」的市值淨值,昨天收盤 < 自己 N 日均線 → 今天不開新倉
//   EQGATE=dd:X   → 昨天收盤從歷史最高回撤 ≥ X% → 今天不開新倉
//   EQGATE=shift:<ma:N|dd:X>:K → 安慰劑:同一份暫停日的排列整段平移 K 天(暫停天數、連續長度一模一樣,只是跟淨值無關)
//   EQGATE_SRC = 同一組設定、⛔ 不設閘門跑出來的 EQUITY_OUT(用「理論淨值」判,不然一暫停淨值就凍住、永遠開不回來)
//   ⛔ 只用昨天以前的值(零前視);⛔ 不進 CACHE_KEY;src 讀不到 / 暫停 0 天 → exit 1。
const EQGATE = (process.env.EQGATE || '').trim();
let EQ_BLOCK = null, eqBlk = 0;
if (EQGATE) {
    const m = /^(?:shift:)?(ma|dd):(\d+(?:\.\d+)?)(?::(-?\d+))?$/.exec(EQGATE);
    if (!m || (EQGATE.startsWith('shift:') && m[3] == null)) { console.error(`🚨 EQGATE=${EQGATE} 不認得(ma:N | dd:X | shift:ma:N:K | shift:dd:X:K)`); process.exit(1); }
    let src; try { src = JSON.parse(fs.readFileSync(process.env.EQGATE_SRC || '', 'utf8')); } catch (e) { console.error(`🚨 EQGATE 需要 EQGATE_SRC(不設閘門那一次的 EQUITY_OUT):${e.message}`); process.exit(1); }
    const rows = (src.rows || []).filter(r => r && r.d);
    if (rows.length < 100) { console.error(`🚨 EQGATE_SRC 只有 ${rows.length} 天`); process.exit(1); }
    const v = rows.map(r => (r.cash || 0) + (r.park || 0) + (r.mv || 0));
    const blk = rows.map((_, k) => {
        if (k < 1) return false;
        const y = v[k - 1];
        if (m[1] === 'ma') { const N = +m[2]; if (k < N) return false; let s = 0; for (let j = k - N; j < k; j++) s += v[j]; return y < s / N; }
        let pk = 0; for (let j = 0; j < k; j++) pk = Math.max(pk, v[j]); return y < pk * (1 - +m[2] / 100);
    });
    const K = m[3] != null ? +m[3] : 0, L = blk.length;
    EQ_BLOCK = new Set(rows.filter((_, k) => blk[(((k - K) % L) + L) % L]).map(r => r.d));
    if (!EQ_BLOCK.size) { console.error(`🚨 EQGATE=${EQGATE} 一天都沒暫停 → 沒生效(⛔ 不是「沒差別」)`); process.exit(1); }
    console.log(`🛡️ 淨值閘門 ${EQGATE}:${EQ_BLOCK.size}/${L} 天暫停開新倉(${(EQ_BLOCK.size / L * 100).toFixed(1)}%)`);
}
// 🚦 V80.1.1 DAYGATE=<日期檔>:那幾天「⛔ 不開新倉」(反攻雷達 / 任何「大盤這天先不買」的研究用)
//   ⭐ 跟 EQGATE 不一樣:被擋的那天**只是不買** —— 名單照排、手上的照出場、🅿️ 收盤照把閒錢停 0050(App 就是這樣做的)
//   檔案 = JSON 陣列 ['YYYY-MM-DD', …] 或 { block: [...] }(被擋的日子)
//   DAYGATE_SHIFT=K → 安慰劑:同一份擋法在交易日上整段平移 K 天(循環;擋幾天、連續多長一模一樣,只是跟原本的訊號無關)
//   ⛔ 不進 CACHE_KEY(只影響挑選,不影響交易清單);窗口內一天都沒擋 → exit 1;不設時一個字都不變
const DAYGATE = (process.env.DAYGATE || '').trim();
const DAYGATE_SHIFT = (process.env.DAYGATE_SHIFT || '').trim();
let DG_RAW = null, DG_BLOCK = null, dgBlk = 0, dgCand = 0;
if (DAYGATE_SHIFT && !DAYGATE) { console.error('🚨 DAYGATE_SHIFT 要跟 DAYGATE 一起設'); process.exit(1); }
if (DAYGATE_SHIFT && !/^-?\d+$/.test(DAYGATE_SHIFT)) { console.error(`🚨 DAYGATE_SHIFT=${DAYGATE_SHIFT} 要是整數`); process.exit(1); }
if (DAYGATE) {
    let j; try { j = JSON.parse(fs.readFileSync(DAYGATE, 'utf8')); } catch (e) { console.error(`🚨 DAYGATE 讀不到:${e.message}`); process.exit(1); }
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.block) ? j.block : null);
    if (!arr) { console.error('🚨 DAYGATE 檔案要是日期陣列或 { block: [...] }'); process.exit(1); }
    const bad = arr.filter(x => !/^\d{4}-\d{2}-\d{2}$/.test(String(x)));
    if (bad.length) { console.error(`🚨 DAYGATE 有 ${bad.length} 個日期格式不對(要 YYYY-MM-DD),例如 ${bad.slice(0, 3).join(', ')}`); process.exit(1); }
    DG_RAW = new Set(arr.map(String));
}
// 🌡️ V82.8.2 DAYGATE_MODE(EXP-20261206-03 題 C:過熱 / 盤整那幾天怎麼做;不設 = block = 原本的「不開新倉」,一個字都不變)
//   half     = 那幾天照買,但每筆金額 ÷ 2
//   parkhalf = half + 那幾天收盤把閒錢調成「一半停 0050、一半現金」(差不到閒錢 1% 不動;離開那幾天照常全部停回去;要 PARK=idle)
//   cash     = 不開新倉 + 那幾天收盤把停在 0050 的錢全部賣掉放現金(= BEAR_MODE=cash 的動作,只是日子由檔案給 → 配 DAYGATE_SHIFT 就是「空頭日期平移」的安慰劑;
//              決定性對照:檔案 = regime_days 的 bear.json 時跟 BEAR_MODE=cash BEAR_LAG=1 逐日相同,test_regimesw 釘住;要 PARK=idle)
//   ⛔ 不進 CACHE_KEY(只動資金層);DAYGATE_SHIFT 的安慰劑照樣適用
const DAYGATE_MODE = (process.env.DAYGATE_MODE || 'block').trim();
if (!['block', 'half', 'parkhalf', 'cash'].includes(DAYGATE_MODE)) { console.error(`🚨 DAYGATE_MODE=${DAYGATE_MODE} 不認得(block | half | parkhalf | cash)`); process.exit(1); }
if ((DAYGATE_MODE === 'parkhalf' || DAYGATE_MODE === 'cash') && (process.env.PARK || '').trim() !== 'idle') { console.error(`🚨 DAYGATE_MODE=${DAYGATE_MODE} 要配 PARK=idle(它在講「停在 0050 的錢」)`); process.exit(1); }
if (DAYGATE_MODE !== 'block' && !DAYGATE) { console.error('🚨 DAYGATE_MODE 要跟 DAYGATE 一起設'); process.exit(1); }
let dgHalf = 0, dgReb = 0;
// 📉 V82.8.2 DIP=<檔>:大跌撿便宜資金袋(EXP-20261206-01 題 A 的 A2;檔案由 scripts/regime_dip.mjs 產生 = dip_pick.mjs 同一套規則的歷史批次)
//   檔案 { w: 每批佔總市值幾成, maxB: 同時最多幾批, cost: 來回成本 %, batches: [{ t 觸發日, b 買進日(開盤買), s 賣出日(收盤賣), bear: 觸發日收盤是不是空頭, nb / N: 買得到幾檔 / 幾檔,
//          m: [[日期, 那天收盤的價值 ÷ 開盤投入的錢(含息、沒扣成本)], …] }] }
//   每一批 = 買進日前一天收盤的總市值(現金 + 0050 + 持股市價 + 撿便宜袋)× w ×(nb ÷ N);錢先用現金、不夠賣 0050(當天開盤價;沒有開盤價用前一天收盤)、再不夠就有多少買多少;
//   同時最多 maxB 批(只算真的有買、而且賣出日在這次觸發日之後的批);有設 BEAR_MODE 時 bear:1 的批不買(空頭優先 = App 開空頭守門時的做法);已經買的抱到賣出日。
//   逐日淨值多一欄 dip(gene_board 會加進市值);⛔ 不進 CACHE_KEY(只動資金層);不設時一個字都不變。還沒驗過跟逐年模式 / ROTATE / PANIC_SELL 一起用 → 擋下。
const DIP = (process.env.DIP || '').trim();
let DIP_CFG = null, DIP_BY_B = null;
if (DIP) {
    let j; try { j = JSON.parse(fs.readFileSync(DIP, 'utf8')); } catch (e) { console.error(`🚨 DIP 讀不到:${e.message}`); process.exit(1); }
    if (!j || !Array.isArray(j.batches) || !j.batches.length) { console.error('🚨 DIP 檔案沒有 batches'); process.exit(1); }
    if ((process.env.YEAR || '').trim() || YEARRUNS || (process.env.ROTATE || '').trim() || (process.env.PANIC_SELL || '').trim()) { console.error('🚨 DIP 還沒驗過跟 YEAR / YEARRUNS / ROTATE / PANIC_SELL 一起用'); process.exit(1); }
    // ⛔ 那幾個開關會在一天的中間 continue → 昨天收盤的總市值(每一批的大小)就不會更新
    if ((process.env.EQGATE || '').trim() || (process.env.CAL || '').trim() || /regime|bear60|otc/.test(process.env.FILTER || '')) { console.error('🚨 DIP 不跟 EQGATE / CAL / FILTER=regime|bear60|otc* 一起用(空頭請用 BEAR_MODE)'); process.exit(1); }
    DIP_CFG = { w: +(j.w ?? 0.1), maxB: +(j.maxB ?? 3), cost: +(j.cost ?? COST0_DIP()) };
    if (!(DIP_CFG.w > 0 && DIP_CFG.w <= 1) || !(DIP_CFG.maxB >= 1) || !(DIP_CFG.cost >= 0)) { console.error('🚨 DIP 的 w / maxB / cost 不合理'); process.exit(1); }
    DIP_BY_B = new Map();
    for (const b of j.batches) {
        if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.b)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.s)) || !Array.isArray(b.m) || (!b.m.length && +b.nb > 0)) { console.error(`🚨 DIP 有一批格式不對(t=${b && b.t})`); process.exit(1); }   // 一檔都買不到(nb = 0)的批沒有逐日價值 = 合法,照「買不到」算
        if (DIP_BY_B.has(b.b)) { console.error(`🚨 DIP 同一個買進日有兩批(${b.b})`); process.exit(1); }
        DIP_BY_B.set(b.b, { t: String(b.t), b: String(b.b), s: String(b.s), bear: b.bear ? 1 : 0, f: (+b.nb || 0) / (+b.N || 10), m: new Map(b.m.map(([d, v]) => [String(d), +v])) });
    }
    console.log(`📉 DIP ${path.basename(DIP)}:${DIP_BY_B.size} 批(每批 ${(DIP_CFG.w * 100).toFixed(0)}% 總市值・同時最多 ${DIP_CFG.maxB} 批・來回成本 ${DIP_CFG.cost}%)`);
}
function COST0_DIP() { return 0.44; }
// 😱 V82.5.5 PANIC_SELL=<門檻 %,負數,例 -3>:加權收盤比前一天跌到門檻(含)那天 → **下一個交易日開盤**把手上的個股全部賣掉,
//   之後照名單規則再買(名單上又出現就照買;🅿️ 收盤閒錢照停 0050)—— 回答「大跌隔天嚇到全賣」比照出場規則走差多少(EXP-20261119-02)。
//   ⭐ 那天開盤一價到底鎖跌停(lib_limit lockedBar)/ 停牌 → 賣不掉,隔天開盤再試(⛔ 假設一定賣得掉 —— 大跌隔天正是最多股票鎖跌停的時候)。
//   賣價 = 開盤價;股利照「賣的那天(含)以前除息」入帳(配股照倍數)。PANIC_SHIFT=K → 安慰劑:同一份賣的日子循環平移 K 個交易日。
//   ⛔ 不進 CACHE_KEY(只動資金層、不改每筆交易的進出場);⛔ 改 t.ret(選股門檻的歷史成績);不設時一個字都不變(交易物件也不多欄位)。
const PANIC_SELL = (process.env.PANIC_SELL || '').trim();
const PANIC_SHIFT = (process.env.PANIC_SHIFT || '').trim();
let PANIC_DAYS = null, pnDays = 0, pnN = 0, pnLock = 0, pnStuck = 0, pnU = 0;
if (PANIC_SELL && !/^-\d+(\.\d+)?$/.test(PANIC_SELL)) { console.error(`🚨 PANIC_SELL=${PANIC_SELL} 要是負數(跌幾 %,例 -3)`); process.exit(1); }
if (PANIC_SHIFT && !PANIC_SELL) { console.error('🚨 PANIC_SHIFT 要跟 PANIC_SELL 一起設'); process.exit(1); }
if (PANIC_SHIFT && !/^-?\d+$/.test(PANIC_SHIFT)) { console.error(`🚨 PANIC_SHIFT=${PANIC_SHIFT} 要是整數`); process.exit(1); }
// 🐻 V80.1.1 BEAR_MODE:大盤嚴格空頭那幾天怎麼做(空頭 = 引擎同一條 notBear60,跟 FILTER=bear60 / App 空頭守門同一個定義)
//   skip = 不開新倉(⭐ 跟 FILTER=bear60 的差別:手上的照出場、🅿️ 收盤照停 0050;FILTER=bear60 整天 continue,錢卡在現金)
//   cash = 不開新倉,而且停在 0050 的錢那天收盤全部賣掉放現金;不是空頭那天收盤照常停回 0050(要 PARK=idle)
//   half = 照買,但每筆金額減半
//   ⛔ 不跟 FILTER=bear60 一起設;⛔ 不進 CACHE_KEY;不設時一個字都不變
const BEAR_MODE = (process.env.BEAR_MODE || '').trim();
if (BEAR_MODE && !['skip', 'cash', 'half'].includes(BEAR_MODE)) { console.error(`🚨 BEAR_MODE=${BEAR_MODE} 不認得(skip | cash | half)`); process.exit(1); }
// 🐻 V80.1.4 BEAR_LAG=1:用「前一天收盤」的空頭狀態(= App 實際的時間點:決策台 / 自動下單看的是前一晚算好的大盤狀態,
//   收盤前那一刻還不知道今天收盤會不會變成空頭)。不設 = 當天收盤(舊行為,一個字都不變)。⛔ 不進 CACHE_KEY;只能配 BEAR_MODE。
const BEAR_LAG = +(process.env.BEAR_LAG || 0);
if (![0, 1].includes(BEAR_LAG)) { console.error(`🚨 BEAR_LAG=${process.env.BEAR_LAG} 只能是 0 或 1`); process.exit(1); }
if (BEAR_LAG && !BEAR_MODE) { console.error('🚨 BEAR_LAG 要配 BEAR_MODE(它只改空頭那天是哪一天)'); process.exit(1); }
let bmDays = 0, bmCand = 0, bmHalf = 0, bmSell = 0;
const LOT = +(process.env.LOT || 100000);        // 每筆投入(等權)
const CAPITAL = +(process.env.CAPITAL || 1000000); // 💰 你手上的總本金 —— 錢用完就買不了(這才貼近現實)

// ── 分層抽樣:每個代號開頭各取,⛔ 不可只取前 N(那等於只測傳產金融)──────
const files = fs.readdirSync(DATA)
    .filter(f => /^\d{4}\.json$/.test(f)).map(f => f.slice(0, 4)).sort();
const byHead = {};
for (const s of files) (byHead[s[0]] ||= []).push(s);
const syms = [];
{
    const heads = Object.keys(byHead).sort();
    let i = 0;
    while (syms.length < Math.min(MAX_SYMS, files.length)) {
        let added = false;
        for (const h of heads) {
            if (byHead[h][i]) { syms.push(byHead[h][i]); added = true; }
            if (syms.length >= MAX_SYMS) break;
        }
        if (!added) break;
        i++;
    }
}
const cover = {};
for (const s of syms) cover[s[0]] = (cover[s[0]] || 0) + 1;
console.log(`💼 組合回測 ・${syms.length} 檔(分層抽樣,代號開頭分布 ${JSON.stringify(cover)})`);
if (GATE === 'lb') console.log(`🎯 GATE=lb(= App 🔥 選股規則):這檔這招 n ≥ ${MIN_N} 且 平均 − ${LB_Z}×標準差/√n 扣成本後 > 0 ・照下界排 ・一檔最多 ${LB_TOP} 招`);
if (RANKBY !== 'self' || (GATE !== 'pat' && GATE !== 'lb')) console.log(`🎯 增量檢定:RANKBY=${RANKBY} ・GATE=${GATE}(⛔ 不是正式配置)`);
console.log(`   每天最多挑 ${PICKS_PER_DAY} 檔 ・本金 ${CAPITAL.toLocaleString()} 元 ・每筆 ${LOT.toLocaleString()} 元 ・暖身 ${WARMUP} 日 ・成本 ${COST}%/趟 ・部位=${SIZING}${SIZING === 'risk' ? `(虧${RISK_PCT}%/單檔上限${POS_CAP_PCT}%)` : ''} ・停損=${STOP} ・出場=${EXIT}/${MAXD}日${REENTRY > 0 ? ` ・買回=${REENTRY}日內站回5MA(最多${RE_MAX}次)` : ''} ・進場=${ENTRY}${FILTER.length ? ` ・濾網=${FILTER.join('+')}` : ''}${ENTRY === 'nextopen_lim' ? `(跳空>${GAPCAP}% 不追)` : ''}${TURN ? ` ・週轉率=${TURN}` : ''}${FIN ? ` ・營收加速=${FIN}` : ''}${VAL ? ` ・價值=${VAL}` : ''}\n`);

// ── ② 時間軸:用加權指數的交易日 ────────────────────────────────────────
const twii = JSON.parse(fs.readFileSync(path.join(DATA, '^TWII.json'), 'utf8'))
    .map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close }))
    .filter(r => r.d && r.c > 0);
// 🏛️ 大盤月線(20MA):第 i 天只用 0..i 的資料 → ⛔ 零前視偏誤
const twiiMa20 = twii.map((_, i) => i < 19 ? null
    : twii.slice(i - 19, i + 1).reduce((s2, r) => s2 + r.c, 0) / 20);
const regimeOk = i => twiiMa20[i] != null && twii[i].c > twiiMa20[i];
// 🐻 V74.4.7 嚴格空頭守門(FILTER=bear60):只有「收 < 60 日線 且 20 日線 < 60 日線」才停做。
//   ⭐ 動機:月線版 regime 在含 2022 跌勢的窗口實測**兩頭輸**(少賺 68 萬、回撤還更糟)——
//   因為「跌破月線」大多是**多頭回檔**,而那正是這套打法最賺的時刻(V73.2.2)。
//   嚴格空頭(三態拆解:空頭段每趟淨 −0.29% vs 多頭/盤整 +0.98%)才是真的沒優勢的環境。
const twiiMa60 = twii.map((_, i) => i < 59 ? null
    : twii.slice(i - 59, i + 1).reduce((s2, r) => s2 + r.c, 0) / 60);
const notBear60 = i => !(twiiMa60[i] != null && twii[i].c < twiiMa60[i] && twiiMa20[i] < twiiMa60[i]);
// 🐻 V77.6.8 空頭清倉要賣的那幾天(⛔ 直接用上面那條 `notBear60`,不另寫第二份定義)
const BEAR_DAYS = !BEAR_EXIT ? null : new Set(twii.map((r, i) => (BEAR_EXIT !== 'ma60' ? !notBear60(i) : (twiiMa60[i] != null && r.c < twiiMa60[i])) ? r.d : null).filter(Boolean));
if (BEAR_EXIT) {
    console.log(`🐻 空頭清倉 BEAR_EXIT=${BEAR_EXIT}:全窗口 ${BEAR_DAYS.size} 個交易日是「要賣掉手上全部」的日子(${(BEAR_DAYS.size / twii.length * 100).toFixed(1)}%)`);
    if (!BEAR_DAYS.size) { console.error('❌ BEAR_EXIT 設了但窗口內一天都不是空頭 → 這個變體沒有生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
// 💾 掃描結果快取(只跟這幾個參數有關;行事曆濾網完全不影響掃描結果)
// ⚠️ STOPFILL 只在非預設時才進 key —— 預設值的 key 字串跟舊版一模一樣(既有快取照樣重用)
const _ckStopFill = STOPFILL !== 'stop' ? { STOPFILL } : {};
// 🐻🚨 V77.6.8 兩個強制出場一定進 key(沒設就是空物件 → key 字串跟舊版一模一樣)
const _ckForce = { ...(BEAR_EXIT ? { BEAR_EXIT } : {}), ...(FORCE_EXIT ? { FORCE_EXIT: FORCE_HASH } : {}), ...(LUDEFER ? { LUDEFER: 1 } : {}), ...(HALFSIG ? { HALFSIG } : {}), ...(HALFREL ? { HALFREL: 1 } : {}) };
// 🔥 ALLFIRE 的交易清單不一樣(多出來的只留 🧬 那幾天 → 門檻也要進)⛔ 寫成一個變數,CACHE_KEY 那一行不可有巢狀大括號(十幾支測試用 [^}]* 抽它)
const _ckAllFire = ALLFIRE ? { ALLFIRE: 1, AF_RANK, AF_VOL } : {};
const _ckAfMax = (ALLFIRE && Number.isFinite(AF_VOLMAX)) ? { AF_VOLMAX } : {};   // 🧪 V80.1.7 不設 = 空物件 → key 字串跟舊版一樣
// 📈 V79.8.2 PSRC=ext:候選清單換了 → 交易整份不一樣 → 進 key(內容雜湊,⛔ 只放檔名;同樣寫成一個變數)
const _ckPsrc = PSRC ? { PSRC: (() => { const b = fs.readFileSync(PSRC.slice(4)); let h = 2166136261; for (let k = 0; k < b.length; k++) { h ^= b[k]; h = Math.imul(h, 16777619) >>> 0; } return `${b.length}:${h}`; })() } : {};
const CACHE_KEY = JSON.stringify({ n: syms.length, ENTRY, EXIT, MAXD, STOP, GAPCAP, REENTRY, RE_MAX, GRACE, ..._ckStopFill, ..._ckForce, ..._ckAllFire, ..._ckAfMax, ..._ckPsrc });
const PSRC_MAP = PSRC ? JSON.parse(fs.readFileSync(PSRC.slice(4), 'utf8')) : null;
if (PSRC) {
    const n = Object.values(PSRC_MAP).reduce((a2, o) => a2 + Object.keys(o).length, 0);
    if (!n) { console.error(`🚨 PSRC=${PSRC} 一筆都沒有 → ⛔ 不跑(那會變成「整段都沒買」看起來像一個很保守的結果)`); process.exit(1); }
    console.log(`📈 PSRC=ext:外部候選 ${Object.keys(PSRC_MAP).length.toLocaleString()} 檔 ・${n.toLocaleString()} 個訊號日(隔天收盤買)`);
}
const allTrades = [];        // {sym, key, inD, outD, ret, amt, entry, stop}
let graceBlocked = 0, hsDaysAll = 0, hsHitsAll = 0, afDrop = 0, preHitAll = 0;   // ⏳ 有幾個(交易·日)真的被寬限期擋下過(空過守門用)・✂️ HALFSIG:算過幾個持有日、幾天亮・🔥 afDrop:ALLFIRE 多出來但訊號日不是 🧬 → 不留的筆數
let cacheHit = false;
// 🔄 V77.7.6 EXIT_SCHED=<json {日期:「出場:最長天數」}> + SCHED_CACHES=「出場:天數=快取路徑,…」
//   使用者:「情勢改變時自動改成其它策略」→ 先回測「照排程換出場規則」會不會比固定用一套好。
//   規則:**進場那天**排程指定哪一套,這一筆就用那一套的交易(出場日/報酬)—— 持有中⛔ 不中途換。
//   每一套各自累積「這檔這招過去有沒有賺」(stat 鍵加上規則前綴),⛔ 不混用。
//   ⛔ 不進 CACHE_KEY;不設時一個字都不變;排程裡出現沒給快取的規則 → exit 1。
const EXIT_SCHED = process.env.EXIT_SCHED || '';
let schedDays = null, schedRules = null;
if (EXIT_SCHED) {
    const sched = JSON.parse(fs.readFileSync(EXIT_SCHED, 'utf8'));
    schedDays = Object.keys(sched).sort(); schedRules = schedDays.map(k => sched[k]);
    const caches = new Map((process.env.SCHED_CACHES || '').split(',').filter(Boolean).map(s => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; }));
    for (const r of new Set(schedRules)) {
        if (!caches.has(r)) { console.error(`❌ EXIT_SCHED 用到規則 ${r} 但 SCHED_CACHES 沒給它的交易快取`); process.exit(1); }
    }
    for (const [r, path] of caches) {
        const [ex, md] = r.split(':');
        const want = JSON.stringify({ n: syms.length, ENTRY, EXIT: _EXIT_ALIAS[ex] || ex, MAXD: +md, STOP, GAPCAP, REENTRY, RE_MAX, GRACE, ..._ckStopFill, ..._ckForce });
        const j = JSON.parse(fs.readFileSync(path, 'utf8'));
        if (j.key !== want) { console.error(`❌ ${r} 的快取參數對不上(⛔ 拿別組參數的交易來套等於結論全錯)\n   要:${want}\n   是:${j.key}`); process.exit(1); }
        let k = 0; for (const t of j.trades) { t._r = r; allTrades.push(t); k++; }
        console.log(`🔄 EXIT_SCHED 載入 ${r}:${k.toLocaleString()} 筆`);
    }
    if (GATE === 'stock') { console.error('❌ EXIT_SCHED 還不支援 GATE=stock'); process.exit(1); }
    if (GATE === 'lb') { console.error('❌ EXIT_SCHED 還不支援 GATE=lb'); process.exit(1); }
    cacheHit = true;
    const cnt = {}; for (const r of schedRules) cnt[r] = (cnt[r] || 0) + 1;
    console.log(`🔄 排程 ${schedDays.length} 段(${schedDays[0]} ~ ${schedDays[schedDays.length - 1]}):` + Object.entries(cnt).map(([r, n]) => `${r} ${n} 段`).join(' ・'));
}
const schedRuleOf = d => { if (!schedDays) return ''; let lo = 0, hi = schedDays.length - 1, a = 0; while (lo <= hi) { const m = (lo + hi) >> 1; if (schedDays[m] <= d) { a = m; lo = m + 1; } else hi = m - 1; } return schedRules[a]; };
if (!EXIT_SCHED && TRADES_CACHE && fs.existsSync(TRADES_CACHE)) {
    try {
        const j = TC_ND ? readNdCache(TRADES_CACHE) : JSON.parse(fs.readFileSync(TRADES_CACHE, 'utf8'));
        if (j.shard) {   // 🧩 分片快取:同一片 + 同參數 → 已經建好、直接結束;⛔ 不可拿來跑模擬
            if (SHARD && j.shard === SHARD && j.key === CACHE_KEY) { console.log(`🧩 分片 ${SHARD} 已經建好(${j.trades.length} 筆)→ 跳過`); process.exit(0); }
            console.error(`🚨 ${TRADES_CACHE} 是分片快取(${j.shard})→ 先用 scripts/merge_trades_cache.mjs 把 ${String(j.shard).split('/')[1]} 片合起來再跑`); process.exit(1);
        }
        if (SHARD) { console.error(`🚨 SHARD=${SHARD} 但 ${TRADES_CACHE} 已經是完整快取 → ⛔ 不覆蓋`); process.exit(1); }
        // ⛔ 參數對不上一定要重掃 —— 拿別組參數的交易來套等於結論全錯
        if (j.key === CACHE_KEY && Array.isArray(j.trades) && j.trades.length) {
            // ⛔ 不可用 push(...arr) —— 20 幾萬筆會直接爆呼叫堆疊,
            //    而且會被下面的 try/catch 吞成「讀不起來」然後默默重掃(白等 3 分鐘)
            for (const t of j.trades) allTrades.push(t);
            cacheHit = true;
            console.log(`💾 載入交易快取:${allTrades.length} 筆(參數相符,跳過掃描)`);
        } else {
            console.log('⚠️ 交易快取參數不符 → 重新掃描');
        }
    } catch (e) { console.log(`⚠️ 交易快取讀不起來(${e.message})→ 重新掃描`); }
}
if (!cacheHit) {
const _exec = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const browser = await chromium.launch({
    ...(fs.existsSync(_exec) ? { executablePath: _exec } : {}),   // CI 沒這支 → 用 playwright 自帶的(陷阱 #40:本機測得過不算數)
    args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
});
const page = await browser.newPage();
await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => typeof app !== 'undefined' && !!app._playbookPatternDefs, null, { timeout: 25000 });

// ── ① 掃全部候選:每檔每天觸發哪些型態 + 照 App 規則模擬出場 ──────────────
//    ⭐ 出場規則直接抄 App `_patternFitBacktest` 的 `bt()`:
//       停損 = min(訊號日最低, 進場×0.95) ・停利 = 跌破 5MA ・最長 20 日
const t0 = Date.now();
let done = 0;
const SCAN_SYMS = SHARD ? syms.filter((_, i) => i % SHARD_N === SHARD_K) : syms;   // 🧩 分片只掃自己那一份
for (const sym of SCAN_SYMS) {
    let rows;
    try {
        rows = JSON.parse(fs.readFileSync(path.join(DATA, `${sym}.json`), 'utf8'));
    } catch (_) { continue; }
    if (!Array.isArray(rows) || rows.length < 120) continue;
    // 🚨 V77.6.8 這一檔的強制賣出日 = 每個事件日**之後第一個交易日**(用這檔自己的 K 線找,⛔ 不用大盤日曆 —— 個股可能停牌)
    let fsell = null;
    if (FORCE_MAP && FORCE_MAP[sym]) {
        const ds = rows.map(r => String(r.date || '').replace(/\//g, '-').slice(0, 10));
        const set = new Set();
        for (const e of FORCE_MAP[sym]) { const k = ds.findIndex(d => d > e); if (k >= 0) set.add(ds[k]); }
        fsell = [...set];
    }
    const tr = await page.evaluate(a => {
        const data = a.rows.map(r => ({
            date: String(r.date || '').replace(/\//g, '-').slice(0, 10),
            open: +r.open, high: +r.high, low: +r.low, close: +r.close, volume: +r.volume || 0,
        })).filter(r => r.close > 0);
        if (data.length < 120) return [];
        const last = data.length - 1;
        const C = i => data[i].close, L = i => data[i].low, O = i => data[i].open;
        // 📐 V77.5.9 訊號日的 ATR14 ÷ 收盤(%)—— volpar 用;只到訊號日為止(尾盤進場時那根已收完,零前視)
        const _apAt = i => { if (i < 1) return null; let tr = 0, k = 0;
            for (let q = Math.max(1, i - 13); q <= i; q++) { const h = data[q].high, l = data[q].low, pc = C(q - 1); tr += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); k++; }
            return k && C(i) > 0 ? tr / k / C(i) * 100 : null; };
        let P;
        // 📈 V79.8.2 PSRC=ext:第 i 根(進場日)= 外部清單上「第 i−1 根是訊號日」(⛔ 一定從 `a` 拿 —— 這段跑在瀏覽器裡)
        if (a.psrc) { const E = a.ext || {}; P = Object.keys(E).length ? [{ key: '📈 符合進場', test: i => i >= 1 && !!E[data[i - 1].date] }] : []; }
        else { try { P = app._playbookPatternDefs(data); } catch (_) { return []; } }
        const out = [];
        // ⏳ V75.1.1 寬限期:⛔ 一定要從 `a` 拿(這段跑在**瀏覽器**裡,讀不到 Node 端的 GRACE)
        const GR = Math.max(0, +(a.grace || 0) || 0);
        let gBlocked = 0, preHit = 0;   // 📉 preHit:chand2pre 的「單日大跌」真的出場了幾次(空過守門用)
        // 🐻🚨 V77.6.8 強制出場日(⛔ 一定要從 `a` 拿 —— 這段跑在瀏覽器裡)
        const BD = a.bearDays ? new Set(a.bearDays) : null, FS = a.forceSell ? new Set(a.forceSell) : null;
        // ✂️ HALFSIG(⛔ 一定從 `a` 拿):每一天算一次、同一檔所有交易共用(memo)
        const HS = a.halfSig || '', _hsM = new Map();
        let hsDays = 0, hsHits = 0;
        const hsAt = j => {
            if (_hsM.has(j)) return _hsM.get(j);
            let v = false;
            if (HS.startsWith('sham:')) {
                const key = a.sym + '|' + data[j].date; let h = 2166136261;
                for (let q = 0; q < key.length; q++) { h ^= key.charCodeAt(q); h = Math.imul(h, 16777619) >>> 0; }
                v = (h % 1000000) / 1000000 < +HS.slice(5);
            } else {
                const sl = data.slice(Math.max(0, j - 129), j + 1);
                let push = [];
                for (const [d, re] of app._KBAR_DET_LIST) {
                    const b = push.length;
                    try { app._tagPush(push, d, sl); } catch (_) {}
                    if (re) push = push.slice(0, b).concat(push.slice(b).filter(s => re.test(s.title)));
                }
                v = push.some(s => (s.tone === 'bear' || s.tone === 'warn') &&
                    (HS === 'ovh20' ? /急漲過熱/.test(s.title) : !!(app._alertWorthIt(s._d, s.title, s.tone) || {}).ok));
            }
            _hsM.set(j, v); hsDays++; if (v) hsHits++;
            return v;
        };
        for (const p of P) {
            let i = 45;
            // 🔁 買回:出場後 N 天內收盤站回 5 日線 → 把那一天當成「訊號又成立」丟進同一條路徑
            //   ⭐ 這樣做的好處是**完全重用底下的進場價/停損/出場模擬**,⛔ 不另寫一份(同名不同義的溫床)
            let forceEntry = -1, reLeft = 0, seqNext = 0;   // seqNext:ALLFIRE 時「一筆接一筆」的下一筆最早從哪一天開始找
            const ma5At = j => (j >= 4 ? (C(j) + C(j - 1) + C(j - 2) + C(j - 3) + C(j - 4)) / 5 : null);
            while (i < last) {
                let fired = false;
                try { fired = p.test(i); } catch (_) {}
                if (i === forceEntry) fired = true;      // ← 買回那一天
                if (fired) {
                    // 🚪 進場點(ENTRY 決定,⛔ 預設 close 維持既有結果不變)
                    //   close    = 訊號當天收盤買(回測慣例,但**現實中你收盤前不知道訊號會成立**)
                    //   nextopen = 隔天開盤買(⭐ 這才是「每晚推薦 → 隔天買」真正會發生的事)
                    //   nextclose= 隔天收盤買(等一天看穩再買)
                    //   nextopen_lim = 隔天開盤買,**但跳空開高超過 GAPCAP% 就不追**(限價單)
                    const eIdx = a.entry === 'close' ? i : i + 1;
                    if (eIdx > last) { i++; continue; }
                    //   prevclose_lim = 🆕 V74.4.5 使用者提的:**開盤前就掛「訊號日收盤價」的限價買單,
                    //     沒成交就算了**。⛔ 這跟 nextopen(隔天開盤買)是**完全不同的東西** ——
                    //     它只有在隔天「跌回昨收」時才會成交 = 只買回檔,不追高。
                    //     成交規則(保守、貼近真實):開盤就低於掛價 → 成交在**開盤價**(更便宜);
                    //     否則盤中最低有觸及掛價 → 成交在**掛價**;都沒有 → 這筆放棄(回 -1)。
                    let entry = a.entry === 'nextopen' ? (O(eIdx) > 0 ? O(eIdx) : C(eIdx))
                              : a.entry === 'nextclose' ? C(eIdx)
                              : a.entry === 'nextopen_lim' ? (O(eIdx) > 0 ? O(eIdx) : C(eIdx))
                              : a.entry === 'prevclose_lim'
                                  ? (O(eIdx) > 0 && O(eIdx) <= C(i) ? O(eIdx)
                                     : (L(eIdx) > 0 && L(eIdx) <= C(i) ? C(i) : -1))
                              : C(i);
                    // ⛔ 跳空開太高就整筆放棄(= 現實中掛限價單沒成交),⛔ 不可改成「用限價成交」
                    //   那等於假設你買到一個當天沒出現的價格
                    if (a.entry === 'nextopen_lim' && entry > C(i) * (1 + a.gapCap / 100)) { i++; continue; }
                    if (entry > 0) {
                        // ⚠️ 停損基準跟著進場點走 —— ⛔ 不可沿用「訊號當天低點」配「隔天開盤價」
                        //   (跳空開高時那個停損會變成 -10% 以上,等於偷偷放寬風險)
                        // 🛑 停損:⛔ 一律「進場價」為基準(⛔ 不可用訊號日的低點配隔天的進場價)
                        let stop;
                        if (a.stop === 'lo') stop = L(eIdx);
                        else if (/^pct(\d+)$/.test(a.stop)) stop = entry * (1 - +RegExp.$1 / 100);
                        else if (a.stop === 'atr2') {
                            // ATR(14):真實波幅均值 × 2(⚠️ 只用 eIdx 之前的資料,零前視)
                            let tr = 0, k = 0;
                            for (let q = Math.max(1, eIdx - 13); q <= eIdx; q++) {
                                const h = data[q].high, l = data[q].low, pc = C(q - 1);
                                tr += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); k++;
                            }
                            const atr = k ? tr / k : 0;
                            stop = atr > 0 ? entry - 2 * atr : entry * 0.95;
                        } else stop = Math.min(L(eIdx), entry * 0.95);   // lo5 = 現行
                        if (!(stop > 0) || stop >= entry) stop = entry * 0.95;   // 守門:算壞就退回現行
                        let exitP = C(last), exitIdx = last;
                        const endJ = Math.min(last, eIdx + a.maxD);
                        // 🚪 V74.4.8:出場規則可以**疊加**在 maN 上(ma5be5 / ma5tp15 / ma5rr2 / ma5half10)
                        //   → 底層均線改用前綴解析,⛔ 不再只認 'ma5'/'ma10'/'ma20' 三個字串
                        const maN = /^ma(\d+)/.test(a.exit) ? +RegExp.$1 : 0;
                        const trailPct = /^trail(\d+)$/.test(a.exit) ? +RegExp.$1 : 0;
                        // 🕯️ V74.3.7 Chandelier 出場(twstock-research 的做法):進場後最高收盤 − K×ATR(14)。
                        //   跟 trailN 同族但用「該股自己的波動」當回落幅度,⛔ 不是固定 %。K 用 3(它的預設)。
                        //   ATR 只用進場日之前的資料算一次(零前視;動態逐日更新 ATR 的版本另測)。
                        // 🎯 V82.8.2 吊燈後面可以接 be{P} / tp{P} / half{P}(EXP-20261206-02 題 B:`chand2be5half5` / `chand2tp8`)—— 先把那段尾巴拿掉再判吊燈本身;沒有尾巴 = 原字串,一個字都不變
                        const exB = /^chand\d/.test(a.exit) ? a.exit.replace(/(?:be\d+)?(?:tp\d+)?(?:half\d+)?$/, '') : a.exit;
                        const chandK = /^chand(\d+(?:\.\d+)?)(?:_p\d+)?(?:pre\d+(?:\.\d+)?)?$/.test(exB) ? +RegExp.$1 : 0;   // 允許小數(chand1.5 / chand2.5 做敏感度網格)
                        // 📉 V80.1.3 `chand2pre1.5` = 吊燈之外再加「今天收盤比昨天收盤跌超過 K × ATR21(算到昨天)就收盤賣」
                        //   (19 個專案評估 2-2,abu PreAtrNStop 的想法;⛔ 不設 pre 時一個字都不變;ATR 只用到昨天 = ⛔ 前視)
                        const preK = chandK > 0 && /pre(\d+(?:\.\d+)?)$/.test(exB) ? +RegExp.$1 : 0;
                        let chandATR = 0;
                        // 📐 V77.5.9 `chand2_p10` = ATR 期數改 10(預設 14,舊輸出不變)
                        const chandP = /_p(\d+)(?:pre|$)/.test(exB) && chandK > 0 ? +RegExp.$1 : 14;
                        if (chandK > 0) {
                            let tr = 0, k = 0;
                            for (let q = Math.max(1, eIdx - (chandP - 1)); q <= eIdx; q++) {
                                const h = data[q].high, l = data[q].low, pc = C(q - 1);
                                tr += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); k++;
                            }
                            chandATR = k ? tr / k : 0;
                        }
                        // ⏱️ V74.2.9 時間停損:進場後 D 天內漲不到 P% 就先出場。
                        //   ⭐ 它針對的是**資金效率**(勝率只有 33%,錯的時候越早離開越好),
                        //   ⛔ 不是方向判斷 —— 所以它跟 ma/trail **疊加**而不是取代。
                        const tm = /^(ma\d+|trail\d+|none)?tm(\d+)_(\d+)$/.exec(a.exit);
                        const tmD = tm ? +tm[2] : 0, tmP = tm ? +tm[3] : 0;
                        const tmBase = tm && tm[1] && tm[1] !== 'none' ? tm[1] : '';
                        const maN2 = tmBase.startsWith('ma') ? +tmBase.slice(2) : maN;
                        const trailPct2 = /^trail(\d+)$/.test(tmBase) ? +RegExp.$1 : trailPct;
                        // ═══ 🚪 V74.4.8 「外面大戶/華爾街在用的出場」全部做成可疊加的規則 ═══
                        //   be{P}   保本停損:漲過 +P% 之後,停損上移到進場價(Van Tharp / 多數 CTA 的標配)
                        //   tp{P}   固定停利:漲到 +P% 就走(散戶最愛,⛔ 但會把贏家砍掉 —— 要實測)
                        //   rr{K}   風報比停利:漲到「K 倍初始風險」就走(Tharp 的 R-multiple)
                        //   half{P} 分批:漲到 +P% 先出一半,剩下照底層規則走(機構常用的 scale-out)
                        //   don{N}  唐奇安/海龜出場:收盤跌破前 N 日最低(Dennis 海龜系統 1 用 10 日)
                        //   plow    跌破昨日最低就走(最激進的 1 根 K 移動停損)
                        //   sar     拋物線 SAR(Wilder;af 0.02 步進、上限 0.2)
                        //   x5_20   5 日線下穿 20 日線才走(比 ma5 慢很多的死亡交叉)
                        //   chandd{K} 動態 Chandelier:ATR 逐日更新(原 chandK 只在進場日算一次)
                        //   atrt{K} ATR 移動停損:停損 = max(舊停損, 收盤 − K×ATR),只升不降
                        //   ⛔ 全部只用「當天為止」的資料(零前視);⛔ 不改 stop 的初始算法
                        const beP = /be(\d+)/.test(a.exit) ? +RegExp.$1 : 0;
                        const tpP = /tp(\d+)/.test(a.exit) ? +RegExp.$1 : 0;
                        const rrK = /rr(\d+(?:\.\d+)?)/.test(a.exit) ? +RegExp.$1 : 0;
                        const halfP = /half(\d+)/.test(a.exit) ? +RegExp.$1 : 0;
                        // 🐢 don{N} = 標準唐奇安(前 N 日最低,**含進場前的 K 棒**,進場隔天就開始看)
                        //    don{N}w = 第一版誤寫的變體:進場後**前 N 天只看停損**、之後才看前 N 日低。
                        //    ⚠️ 兩個都留,因為第一批實跑 don10w 是全表第一 —— 要分得出贏的是
                        //      「唐奇安」還是「別太早砍」(⛔ 不可靜默改掉讓人以為是同一個東西)。
                        const donN = /^don(\d+)w?$/.test(a.exit) ? +RegExp.$1 : 0;
                        const donWait = /^don\d+w$/.test(a.exit);
                        const plow = a.exit === 'plow', sar = a.exit === 'sar', x520 = a.exit === 'x5_20';
                        const chanddK = /^chandd(\d+(?:\.\d+)?)$/.test(a.exit) ? +RegExp.$1 : 0;
                        const atrtK = /^atrt(\d+(?:\.\d+)?)$/.test(a.exit) ? +RegExp.$1 : 0;
                        const stop0 = stop;                       // 初始風險(rr 用)
                        const atrAt = (j, n = 14) => {            // ATR(n) 到第 j 天為止(預設 14)
                            let tr = 0, k = 0;
                            for (let q = Math.max(1, j - n + 1); q <= j; q++) {
                                const h = data[q].high, l = data[q].low, pc = C(q - 1);
                                tr += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); k++;
                            }
                            return k ? tr / k : 0;
                        };
                        // SAR 初始:從進場日的最低起算,EP = 進場日最高
                        let sarV = data[eIdx].low, sarEP = data[eIdx].high, sarAF = 0.02;
                        let halfDone = 0, halfRet = 0, halfIdx = -1, dynStop = stop;
                        let peak = entry, tmHit = 0, sx = 0, sw = 0, fx = 0, ld = 0;   // fx:1 = 空頭清倉 ・2 = 事件強制(處置等)
                        // ⏳ 寬限期閘門:`gx(cond)` = 「這個移動/趨勢類出場成立了嗎」
                        //   🚧 空過守門的關鍵:⛔ 不可只數「有幾天在寬限期內」(那只要 GRACE>0 幾乎必然 >0,
                        //      等於沒驗到)—— 要數「**真的有一個出場訊號被擋下來**」才算。
                        //      V74.3.5 踩過:寫錯的變體輸出跟基準一字不差,看起來只是「沒差別」。
                        let graced = false;
                        const gx = (cond) => { if (!cond) return false; if (graced) { gBlocked++; return false; } return true; };
                        for (let j = eIdx + 1; j <= endJ; j++) {
                            const c = C(j);
                            if (c > peak) peak = c;
                            // ⏳ 寬限期內:移動/趨勢類出場整批跳過(🛑 停損與 ⏳ MAXD 仍照跑)
                            graced = GR > 0 && (j - eIdx) < GR;
                            // 🛡️ 保本:漲過 +beP% 之後,停損上移到進場價(只升不降)
                            if (beP > 0 && peak >= entry * (1 + beP / 100) && stop < entry) stop = entry;
                            // 📐 ATR 移動停損(只升不降)
                            if (atrtK > 0) { const s2 = c - atrtK * atrAt(j); if (s2 > dynStop) dynStop = s2; if (gx(c <= dynStop)) { exitP = c; exitIdx = j; break; } }
                            // 🛑 停損成交價三種口徑(V77.5.9;預設 stop = 舊版)
                            if (a.stopFill === 'touch' ? (L(j) > 0 && L(j) <= stop) : c <= stop) {
                                exitP = a.stopFill === 'close' ? c
                                      : a.stopFill === 'touch' ? Math.min(O(j) > 0 ? O(j) : stop, stop)
                                      : stop;
                                exitIdx = j; sx = 1; sw = c > stop ? 1 : 0; break;
                            }
                            // 🐻 V77.6.8 空頭清倉:今天是空頭日 → 收盤價賣(⛔ 不受寬限期影響;停損先到就算停損,同一天同一個價)
                            if (BD && BD.has(data[j].date) && (a.bearMode !== 'strictlose' || c < entry)) { exitP = c; exitIdx = j; fx = 1; break; }
                            // 🚨 V77.6.8 事件強制出場:今天是事件日之後第一個交易日 → **開盤價**賣(公告收盤後才知道)
                            if (FS && FS.has(data[j].date)) { exitP = O(j) > 0 ? O(j) : c; exitIdx = j; fx = 2; break; }
                            // 🎯 固定停利 / 風報比停利:達標就走(⚠️ 用收盤價,不假設剛好碰到目標價)
                            if (tpP > 0 && c >= entry * (1 + tpP / 100)) { exitP = c; exitIdx = j; break; }
                            if (rrK > 0 && c >= entry + rrK * (entry - stop0)) { exitP = c; exitIdx = j; break; }
                            // ✂️ 分批:先出一半,剩下照底層規則走
                            if (halfP > 0 && !halfDone && c >= entry * (1 + halfP / 100)) { halfDone = 1; halfRet = (c - entry) / entry * 100; halfIdx = j; }
                            if (HS && !halfDone && hsAt(j)) { halfDone = 1; halfRet = (c - entry) / entry * 100; halfIdx = j; }
                            // 🐢 唐奇安:收盤跌破前 N 日最低(⛔ 不含今天)
                            if (donN > 0 && (!donWait || j - donN >= eIdx)) {
                                // 🐛 V77.4.9 `j − donN` 可能 < 0(don55 在歷史前段)→ 以前直接 `data[-3].low` 崩掉;
                                //   ⛔ 只測過 don10/don20 所以沒踩到。從 0 起算(=「能看到的全部前 N 日」)
                                let lo = Infinity; for (let q = Math.max(0, j - donN); q < j; q++) lo = Math.min(lo, data[q].low);
                                if (gx(c < lo)) { exitP = c; exitIdx = j; break; }
                            }
                            if (gx(plow && c < data[j - 1].low)) { exitP = c; exitIdx = j; break; }
                            // 🪂 拋物線 SAR(做多):先算今天的 SAR,再比
                            if (sar) {
                                sarV = sarV + sarAF * (sarEP - sarV);
                                sarV = Math.min(sarV, data[j - 1].low, j - 2 >= eIdx ? data[j - 2].low : data[j - 1].low);
                                if (data[j].high > sarEP) { sarEP = data[j].high; sarAF = Math.min(0.2, sarAF + 0.02); }
                                // ⚠️ SAR 的狀態照樣逐日推進(⛔ 不可連狀態一起凍結 —— 那會讓寬限期結束時
                                //    SAR 停在一個遠低於現價的舊值,等於又多送一段沒人要的寬限)
                                if (gx(c < sarV)) { exitP = c; exitIdx = j; break; }
                            }
                            if (x520 && j >= 19) {
                                let s5 = 0, s20 = 0; for (let q = 0; q < 20; q++) { s20 += C(j - q); if (q < 5) s5 += C(j - q); }
                                if (gx(s5 / 5 < s20 / 20)) { exitP = c; exitIdx = j; break; }
                            }
                            if (chanddK > 0) { const at = atrAt(j); if (gx(at > 0 && c <= peak - chanddK * at)) { exitP = c; exitIdx = j; break; } }
                            // ⏱️ 到了第 tmD 天,若最高點還沒漲過 tmP% → 認賠時間成本先出
                            // 🚨 這裡必須是 `<=` 不是 `<`:`peak` 從 `entry` 起算,
                            //    所以 tmP=0(「完全沒漲就出」)用 `<` 會變成 `entry < entry` = 永遠 false
                            //    → 那個變體**一次都不會觸發**,而輸出跟基準一字不差、看起來只是「沒差別」。
                            //    ⛔ 實測踩過:ma5tm5_0 跑出來跟 ma5/20 每一位數都相同。
                            if (tmD > 0 && j - eIdx >= tmD && peak <= entry * (1 + tmP / 100)) {
                                exitP = c; exitIdx = j; tmHit = 1; break;
                            }
                            if (maN2 > 0 && j >= maN2 - 1) {
                                let s2 = 0; for (let q = 0; q < maN2; q++) s2 += C(j - q);
                                if (gx(c < s2 / maN2)) { exitP = c; exitIdx = j; break; }
                            }
                            if (gx(trailPct2 > 0 && c <= peak * (1 - trailPct2 / 100))) { exitP = c; exitIdx = j; break; }
                            if (gx(chandK > 0 && chandATR > 0 && c <= peak - chandK * chandATR)) { exitP = c; exitIdx = j; break; }
                            if (preK > 0) { const a21 = atrAt(j - 1, 21); if (gx(a21 > 0 && C(j - 1) - c > preK * a21)) { exitP = c; exitIdx = j; preHit++; break; } }
                            // 🚪 移動停利:從進場後的最高收盤回落 N% 就走(讓贏家跑,輸家照樣被 stop 砍)
                            if (j === endJ) {
                                // 🟥 LUDEFER:時間到期那天收盤鎖漲停 → 隔天開盤賣(⛔ 資料最後一天 / 不是因為 MAXD 到期的 endJ 不延)
                                if (a.luDefer && endJ === eIdx + a.maxD && j < last && c >= C(j - 1) * 1.09 && c >= data[j].high - 1e-9) {
                                    exitIdx = j + 1; exitP = O(j + 1) > 0 ? O(j + 1) : C(j + 1); ld = 1;
                                } else { exitP = c; exitIdx = j; }
                            }
                        }
                        // ⚠️ inD 一律記「**訊號日**」—— 選股是那天晚上做的決定,
                        //   實際成交日在 eIdx。⛔ 若記成 eIdx,walk-forward 的時間軸會偏一天。
                        // ✂️ 分批出場:一半在 +halfP% 那天出、一半照底層規則出 → 報酬取平均
                        //    ⚠️ 資金釋放仍以最後出場日計(保守:分批那半的錢其實早一點回來)
                        const retRest = (exitP - entry) / entry * 100;
                        const retAll = halfDone ? 0.5 * halfRet + 0.5 * retRest : retRest;
                        out.push({ key: p.key, inD: data[i].date, outD: data[exitIdx].date,
                                   // 成交值(億):`volume` 是股 → ×收盤÷1e8
                                   amt: data[i].volume * data[i].close / 1e8,
                                   entry, stop: stop0,   // 💰 風險法算張數要用(⛔ 別在外面重算,基準會不一致)
                                   ret: retAll, tm: tmHit, hf: halfDone, re: (i === forceEntry ? 1 : 0),
                                   sx, sw, sg: sx ? (stop - exitP) / entry * 100 : 0, ap: _apAt(i), fx, ...(ld ? { ld } : {}),
                                   ...(a.halfRel && halfDone && halfIdx < exitIdx ? { hd: data[halfIdx].date, hr: halfRet } : {}),
                                   ...(a.psrc ? { xs: ((a.ext || {})[data[i - 1].date] || [0, 0])[0], xa: ((a.ext || {})[data[i - 1].date] || [0, 0])[1] } : {}) });
                        // 🔁 排下一次買回:原始訊號才重置次數,買回那一筆繼續用剩下的額度
                        if (a.allFire) { out[out.length - 1].seq = i >= seqNext ? 1 : 0; if (i >= seqNext) seqNext = exitIdx + 1; i++; continue; }
                        if (i !== forceEntry) reLeft = a.reMax;
                        forceEntry = -1;
                        if (a.reentry > 0 && reLeft > 0) {
                            const lim = Math.min(last - 1, exitIdx + a.reentry);
                            for (let k = exitIdx + 1; k <= lim; k++) {
                                const m = ma5At(k);
                                if (m != null && C(k) > m) { forceEntry = k; reLeft--; break; }
                            }
                        }
                        i = exitIdx + 1; continue;
                    }
                }
                i++;
            }
        }
        // ⏳ 把「被寬限期擋下幾次」帶回 Node 端 —— ⛔ 陣列的自訂屬性會被結構化複製丟掉,
        //    所以塞成一筆特殊列,外面收完立刻濾掉(⛔ 不可讓它混進交易清單)
        if (GR > 0) out.push({ __g: gBlocked });
        if (preHit) out.push({ __pre: preHit });
        if (HS) out.push({ __hs: [hsDays, hsHits] });
        return out;
    }, { rows, entry: ENTRY, gapCap: GAPCAP, exit: EXIT, maxD: MAXD, stop: STOP, reentry: REENTRY, reMax: RE_MAX, grace: GRACE, stopFill: STOPFILL, luDefer: LUDEFER,
         bearDays: BEAR_DAYS ? [...BEAR_DAYS] : null, bearMode: BEAR_EXIT, forceSell: fsell, halfSig: HALFSIG, sym, ...(ALLFIRE ? { allFire: 1 } : {}), ...(HALFREL ? { halfRel: 1 } : {}),
         ...(PSRC ? { psrc: 1, ext: PSRC_MAP[sym] || null } : {}) });
    // 🔥 ALLFIRE:多出來的(seq=0)只留訊號日是 🧬 的(同 selfOk 的 high + hivolat;featOf 同一份)
    const _af = ALLFIRE ? featOf(rows) : null;
    for (const t of tr) {
        if (t.__g != null) { graceBlocked += t.__g; continue; } if (t.__hs) { hsDaysAll += t.__hs[0]; hsHitsAll += t.__hs[1]; continue; }
        if (t.__pre != null) { preHitAll += t.__pre; continue; }
        if (_af && t.seq === 0) { const f = _af.get(t.inD); if (!(f && f.rank >= AF_RANK && f.vol >= AF_VOL && f.vol < AF_VOLMAX)) { afDrop++; continue; } }
        allTrades.push({ ...t, sym });
    }
    if (++done % 50 === 0) {
        const el = (Date.now() - t0) / 1000;
        process.stdout.write(`\r   掃描 ${done}/${syms.length} ・${allTrades.length} 筆交易 ・${el.toFixed(0)}s`);
    }
}
console.log(`\r   ✅ 掃描完成:${done} 檔 ・${allTrades.length} 筆候選交易 ・${((Date.now() - t0) / 1000).toFixed(0)}s      \n`);
if (ALLFIRE) console.log(`🔥 ALLFIRE:一筆接一筆 ${allTrades.filter(t => t.seq === 1).length.toLocaleString()} 筆 + 持有中又觸發(訊號日 🧬)${allTrades.filter(t => t.seq === 0).length.toLocaleString()} 筆;不是 🧬 的 ${afDrop.toLocaleString()} 筆沒留`);
await browser.close();
    // 🚧 空過守門:設了 GRACE 卻一筆都沒擋到 → 那個變體沒有生效,⛔ 不可讓它看起來只是「沒差別」
    if (GRACE > 0) {
        console.log(`⏳ 寬限期 GRACE=${GRACE}:真的擋下 ${graceBlocked.toLocaleString()} 次移動/趨勢類出場訊號`);
        if (!graceBlocked) { console.error('❌ GRACE > 0 卻一次都沒擋到出場訊號 → 這個變體沒有生效(⛔ 不是「沒差別」)'); process.exit(1); }
    }
    // 📉 空過守門:設了 chand…pre 卻一次都沒因為單日大跌出場 → 變體沒生效
    if (/pre\d/.test(EXIT)) {
        console.log(`📉 ${EXIT}:因為「單日跌超過 K × ATR21」收盤賣掉 ${preHitAll.toLocaleString()} 筆(其他照吊燈 / 硬停損 / 抱滿)`);
        if (!preHitAll) { console.error('❌ EXIT 有 pre 卻一次都沒觸發 → 這個變體沒有生效'); process.exit(1); }
    }
    // ✂️ 空過守門:設了 HALFSIG 卻一天都沒亮 → 變體沒生效(⛔ 不是「沒差別」)
    if (HALFSIG) {
        console.log(`✂️ HALFSIG=${HALFSIG}:算了 ${hsDaysAll.toLocaleString()} 個持有日、亮 ${hsHitsAll.toLocaleString()} 天(${hsDaysAll ? (hsHitsAll / hsDaysAll * 100).toFixed(2) : 0}%)・先賣一半 ${allTrades.filter(t => t.hf).length.toLocaleString()} / ${allTrades.length.toLocaleString()} 筆`);
        if (!hsHitsAll) { console.error('❌ HALFSIG 一天都沒亮 → 這個變體沒有生效'); process.exit(1); }
    }
    if (SHARD) {   // 🧩 分片:寫完這一份就結束(⛔ 不跑模擬 —— 只有一部分股票,跑出來的成績沒有意義)
        writeNdCache(TRADES_CACHE, { key: CACHE_KEY, shard: SHARD, syms: SCAN_SYMS, allSyms: syms }, allTrades);
        console.log(`🧩 分片 ${SHARD} 已快取:${TRADES_CACHE}(${SCAN_SYMS.length} 檔 ・${allTrades.length} 筆)→ 到齊後跑 scripts/merge_trades_cache.mjs`);
        process.exit(0);
    }
    if (TRADES_CACHE) {
        if (TC_ND) writeNdCache(TRADES_CACHE, { key: CACHE_KEY }, allTrades);
        else fs.writeFileSync(TRADES_CACHE, JSON.stringify({ key: CACHE_KEY, trades: allTrades }));
        console.log(`💾 交易已快取:${TRADES_CACHE}`);
    }
}


if (!allTrades.length) { console.log('❌ 一筆交易都沒有 → 回測無效'); process.exit(1); }
// 🧱 CLIFF:碰到斷崖的候選整筆拿掉(在算股利、建 byIn/byOut 之前 → 下游全部看不到它,也⛔ 不進每檔成績)
const cliffSeen = { dropped: 0, syms: new Set(), unk: 0 };
if (CLIFF >= 0) {
    const idxOf = new Map();   // sym -> { at: Map(date -> 根), pre }
    const symsT = new Set(allTrades.map(t => t.sym));
    for (const sym of symsT) {
        let rows; try { rows = JSON.parse(fs.readFileSync(path.join(DATA, `${sym}.json`), 'utf8')); } catch (_) { continue; }
        const R = rows.map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close, o: +r.open })).filter(r => r.d);
        idxOf.set(sym, { at: new Map(R.map((r, k) => [r.d, k])), pre: cliffPrefix(R.map(r => r.c), R.map(r => r.o)) });
    }
    let w = 0;
    for (const t of allTrades) {
        const X = idxOf.get(t.sym), a = X && X.at.get(String(t.inD).replace(/\//g, '-')), b = X && X.at.get(String(t.outD).replace(/\//g, '-'));
        if (a == null || b == null) { cliffSeen.unk++; allTrades[w++] = t; continue; }   // 對不到日期 → 判斷不了,照留(⛔ 不可當成碰到)
        if (cliffIn(X.pre, a - CLIFF, b)) { cliffSeen.dropped++; cliffSeen.syms.add(t.sym); continue; }
        allTrades[w++] = t;
    }
    allTrades.length = w;
    console.log(`🧱 CLIFF=${CLIFF}:進場前 ${CLIFF} 根到出場碰到價格斷崖的候選剔除 ${cliffSeen.dropped.toLocaleString()} 筆(${cliffSeen.syms.size} 檔)・對不到日期照留 ${cliffSeen.unk} 筆`);
    if (!allTrades.length) { console.log('❌ CLIFF 剔完一筆交易都沒有 → 回測無效'); process.exit(1); }
}
// 💰 V77.7.0 DIV_TRADES=<dividends_hist.json>:持有期間碰到除息/除權 → 股利**入帳**(使用者問「除權息有沒有漏」)
//   🚨 為什麼:以前每一筆交易都是**價格報酬**(除息那天的跳空算成賠錢、股利沒收到),
//      而對照組 0050 用的是**含息**(DIV=)→「這套 vs 0050 含息」一直是拿價格報酬比含息報酬 = 對策略不公平。
//   規則:除息日 d 落在 (訊號日, 出場日] 才算(訊號日尾盤買進 → 除息前一天收盤有持股;出場日當天賣也照領)。
//     '息'/'除' → 現金股利 × 尺標(scaleFor 對 K 線那天的收盤,⛔ 對不上就排除);
//     '權'(配股,本站 _backadjust_splits 只還原整數倍分割 → 配股的除權跳空還在)→ 股數 × (除權前 ÷ 除權參考價)。
//   ⛔ 不進 CACHE_KEY(只改報酬,不改進出場);不設時一個字都不變。
const DIV_TRADES = process.env.DIV_TRADES || '';
const NHI = process.env.NHI !== '0';        // 🏥 V77.7.1 預設扣二代健保(DIV_TRADES 與 0050 含息基準都扣);NHI=0 關掉
if (DIV_TRADES) {
    const raw = JSON.parse(fs.readFileSync(DIV_TRADES, 'utf8')); const DV = raw.d || raw;
    const pxCache = new Map();
    const pxOf = sym => { if (!pxCache.has(sym)) { const b = loadPx(DATA, sym); pxCache.set(sym, b ? new Map(b.map(x => [x.d, x.c])) : null); } return pxCache.get(sym); };
    let nHit = 0, nCash = 0, nStock = 0, nBad = 0, addSum = 0, nNhi = 0, nhiAmt = 0;
    for (const t of allTrades) {
        const ev = (DV[t.sym] || {}).h || [];
        if (!ev.length || !(t.entry > 0)) continue;
        const a = String(t.inD).replace(/\//g, '-'), b = String(t.outD).replace(/\//g, '-');
        let F = 1, cash = 0, hit = false;
        for (const [dt, amt, typ, before, after] of ev) {
            const D = String(dt).slice(0, 10);
            if (!(D > a && D <= b)) continue;
            if (typ === '權') {
                if (before > 0 && after > 0 && before / after > 1.001 && before / after < 1.6) { F *= before / after; nStock++; hit = true; (t._dvF ||= []).push([D, before / after]); }   // 😱 PANIC_SELL 提早賣掉時算到賣的那天
                continue;
            }
            if (!(amt > 0)) continue;
            const c = pxOf(t.sym)?.get(D);
            const { k } = scaleFor(before, c);
            if (k === null) { nBad++; continue; }
            let per = amt * k * F;
            // 🏥 二代健保:照「這一筆實際領到幾元」判門檻(每筆 LOT 元 ÷ 進場價 = 股數);NHI=0 可關掉
            if (NHI) { const r = nhiRate(D, per * (LOT / t.entry)); if (r) { nNhi++; nhiAmt += per * (LOT / t.entry) * r; per *= 1 - r; } }
            cash += per; nCash++; hit = true; (t._dvEv ||= []).push([D, per]);   // 🔁 ROTATE 提早賣掉時只算賣出前的股利
        }
        if (!hit) continue;
        // ⛔ 只記在 t.dv、⛔ 不改 t.ret —— t.ret 會被「這檔過去有沒有賺」那道選股門檻拿去用,
        //    而 App 真的選股(playbook_edge)是**不含息**的;改 t.ret 會讓回測挑到跟 App 不一樣的股票
        //    (第一版就是這樣:選股整個洗牌,17 條中位反而從 409 → 378 萬 = 量到的是洗牌不是股利)。
        const r0 = t.ret;
        t.dv = ((1 + r0 / 100) * F + cash / t.entry - 1) * 100 - r0;
        nHit++; addSum += t.dv;
    }
    console.log(`💰 DIV_TRADES:${nHit.toLocaleString()} / ${allTrades.length.toLocaleString()} 筆交易持有期間碰到除權息`
        + `(現金 ${nCash} 次、配股 ${nStock} 次、尺標對不上排除 ${nBad} 次),平均每筆多 ${nHit ? (addSum / nHit).toFixed(2) : 0}%`
        + (NHI ? ` ・🏥 二代健保被扣 ${nNhi} 次(候選交易合計 ${Math.round(nhiAmt).toLocaleString()} 元)` : ' ・🏥 NHI=0:沒扣二代健保'));
    if (!nHit) { console.error('🚨 DIV_TRADES 設了卻一筆都沒碰到 → 檔案格式或日期對不上(⛔ 不是「沒差別」)'); process.exit(1); }
}
// 🟥 V78.1.4 空過守門:LUDEFER 設了卻一筆都沒延 = 沒生效
if (LUDEFER) {
    const k = allTrades.filter(t => t.ld).length;
    console.log(`🟥 LUDEFER:候選裡有 ${k} 筆「抱滿 ${MAXD} 天那天收盤鎖漲停 → 延到隔天開盤賣」(${(k / allTrades.length * 100).toFixed(2)}%)`);
    if (!k) { console.error('❌ LUDEFER 設了卻一筆都沒延 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
// 🐻🚨 V77.6.8 空過守門:設了強制出場卻一筆都沒被強制賣掉 = 變體沒生效(⛔ 不是「沒差別」)
if (BEAR_EXIT) {
    const k = allTrades.filter(t => t.fx === 1).length;
    console.log(`🐻 空頭清倉 BEAR_EXIT=${BEAR_EXIT}:候選裡有 ${k} 筆被空頭日強制賣掉(${(k / allTrades.length * 100).toFixed(1)}%)`);
    if (!k) { console.error('❌ BEAR_EXIT 設了卻一筆都沒被強制賣掉 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (FORCE_EXIT) {
    const k = allTrades.filter(t => t.fx === 2).length;
    console.log(`🚨 事件強制出場 FORCE_EXIT:候選裡有 ${k} 筆被事件日強制賣掉(${(k / allTrades.length * 100).toFixed(1)}%)`);
    if (!k) { console.error('❌ FORCE_EXIT 設了卻一筆都沒被強制賣掉 → 事件日跟候選交易沒有重疊(⛔ 不是「沒差別」)'); process.exit(1); }
}
// 🚧 空過守門:開了買回卻一筆都沒買回 = 這個變體根本沒生效,⛔ 不可把它的結果讀成「沒差別」
if (REENTRY > 0) {
    const reN = allTrades.filter(t => t.re).length;
    console.log(`🔁 買回模式(${REENTRY} 日內站回 5MA,最多 ${RE_MAX} 次):候選裡有 ${reN} 筆是買回的`
        + (reN === 0 ? '  🚨 0 筆 = 沒生效,⛔ 別當成「沒差別」' : ` = ${(reN / allTrades.length * 100).toFixed(1)}%`));
}

// ── ② 時間軸:用加權指數的交易日 —— 🐻 V77.6.8 這一塊搬到掃描之前了(BEAR_EXIT 要在掃描時就知道哪幾天是空頭),見 `BEAR_DAYS`

// 🔀 V75.0.8 「多頭做打法、空頭停泊」切換策略(使用者:「多頭做高位階高波動、空頭就做 0050」)
//   `PARK=0050` → 嚴格空頭那幾天**不開新倉**,而且把閒置現金放進 0050(逐日 mark-to-market);
//   `PARK=cash` → 只是不開新倉、錢放現金(= FILTER=bear60 的對照臂)。
//   ⛔ 預設關閉,關閉時所有行為與輸出**逐位元組不變**(改完已比對過 md5)。
//   ⚠️ 已知不對稱:既有部位是**以成本計**(保守、不逐日 mark),而停泊那筆是 mark-to-market
//      → 回撤數字在兩臂之間**不是完全可比**,只有「賺多少」是可比的。這條要跟結論一起講。
const PARK = (process.env.PARK || '').trim();
// 🅿️ V77.6.5 `PARK=idle` → **閒置現金一直停在 0050**,要買股票時才賣掉需要的那一部分(核心 + 衛星的動態版)。
//   跟 `PARK=0050`(只有空頭那幾天停)不同:這裡每天收盤把沒用到的錢買 0050,開新倉時先用現金、不夠再賣 0050。
//   ⛔ 預設關閉;成本照 PARK_COST(來回)一邊一半;停泊的損益另外記在 summary 的 `park`(⛔ `cum` 仍只算打法本身)。
const PARK_COST = +(process.env.PARK_COST || 0.27);   // ETF 來回:手續費 0.1425%×6折×2 + 證交稅 0.1%
if (BEAR_MODE && FILTER.includes('bear60')) { console.error('🚨 BEAR_MODE 不跟 FILTER=bear60 一起設(兩個都在講空頭那天怎麼做)→ 先設 FILTER='); process.exit(1); }
if (BEAR_MODE === 'cash' && PARK !== 'idle') { console.error('🚨 BEAR_MODE=cash 要配 PARK=idle(它在講「停在 0050 的錢」)'); process.exit(1); }
let parkOf = null;   // ⚠️ 真正的初始化在 `days` 之後(它要用 days 對齊)
let parkOpenOf = null;   // 📉 DIP 用:0050 開盤價(只有設 DIP 時才讀)
// 🏪 V74.6.3 **櫃買指數**環境(FILTER=otcflat / otcbull)—— 使用者:「加上其它指數當變因」
//   ⭐ 動機(regime_multi_probe 實測):加權是**市值加權**(台積電主導),而這套打法做的是
//   **中小型股**(位階高+波動高)→ 用加權判斷「有沒有行情」是看錯指數。
//   實測 45 萬筆候選交易分格:加權三態最大差只有 0.19pp,**櫃買**差 0.42pp;
//   而「櫃買盤整」那一格 −0.59%(全部 −0.25%)且**五年逐年全負 + 前後半同向** ——
//   ⛔ 那是唯一通過關卡的格子,而且是**負的** → 這是避雷用的,不是選股用的。
//   ⚠️ 櫃買資料只到 2026-07-17 → 之後的日子一律**放行**(⛔ 不可當成「盤整」擋掉)。
let otcReg = null;
try {
    const _op = process.env.TWOII || '/tmp/twoii.json';
    if (fs.existsSync(_op)) {
        const _o = JSON.parse(fs.readFileSync(_op, 'utf-8'))
            .map(r => ({ d: String(r.date).replace(/\//g, '-').slice(0, 10), c: +r.close }))
            .filter(x => x.c > 0);
        otcReg = new Map();
        for (let i = 59; i < _o.length; i++) {
            let a = 0, b = 0;
            for (let k = i - 19; k <= i; k++) a += _o[k].c;
            for (let k = i - 59; k <= i; k++) b += _o[k].c;
            const m20 = a / 20, m60 = b / 60;
            otcReg.set(_o[i].d, _o[i].c > m60 && m20 > m60 ? 'bull' : _o[i].c < m60 && m20 < m60 ? 'bear' : 'flat');
        }
    }
} catch (_) { otcReg = null; }
if (FILTER.some(f => f.startsWith('otc')) && !otcReg) {
    console.error('🚨 FILTER 要用櫃買環境,但讀不到櫃買指數檔 → ⛔ 不靜默放行,直接停');
    process.exit(1);
}
// 🔄 V74.6.9 **產業週期位置**濾網(FILTER=indlo / indhi)—— 使用者:「景氣循環股不能用全年回測」
//   週期位置 = 產業等權指數 ÷ 全市場等權指數 的近 252 日位階(⭐ 定義與檔案由
//   `scripts/cyclical_probe.mjs --EMIT` 產生 —— ⛔ 不在這裡再寫一份,兩份實作遲早只改到一邊)。
//   實測(cyclical_probe):🧬 疊在「產業位階 <50」+2.15pp 六關全過;疊在「≥50」只有 +0.35 且不穩健。
//   ⚠️ 產業只有**上市**有分類(industry_map)→ 上櫃股一律**放行**(⛔ 缺資料不可當條件不成立)。
//   ⚠️ 產業指數要 252 天暖身 → 早期日子也放行。
let indCyc = null, indOfMap = null;
try {
    const _ip = process.env.INDCYCLE || '/tmp/indcycle.json';
    if (fs.existsSync(_ip)) {
        const _j = JSON.parse(fs.readFileSync(_ip, 'utf-8'));
        if (_j && _j.pos) indCyc = _j.pos;
    }
    const _mp = path.join(DATA, 'industry_map.json');
    if (fs.existsSync(_mp)) indOfMap = JSON.parse(fs.readFileSync(_mp, 'utf-8'));
} catch (_) { indCyc = null; }
if (FILTER.some(f => f.startsWith('ind')) && (!indCyc || !indOfMap)) {
    console.error('🚨 FILTER 要用產業週期,但讀不到 indcycle.json 或 industry_map.json → ⛔ 不靜默放行,直接停');
    console.error('   先跑:EMIT=/tmp/indcycle.json node scripts/cyclical_probe.mjs');
    process.exit(1);
}
const indCycOk = (sym, d) => {
    if (!indCyc || !indOfMap) return true;
    const g = indOfMap[String(sym)]; if (!g) return true;          // 上櫃/沒分類 → 放行
    const p = indCyc[`${g}|${d}`]; if (p == null) return true;      // 暖身期 → 放行
    if (FILTER.includes('indlo') && !(p < 50)) return false;
    if (FILTER.includes('indhi') && !(p >= 50)) return false;
    return true;
};
const days = twii.map(r => r.d);
if (DG_RAW) {
    const K = +(DAYGATE_SHIFT || 0), L = days.length;
    const hit = days.map(d => DG_RAW.has(d));
    DG_BLOCK = new Set(days.filter((_, k) => hit[(((k - K) % L) + L) % L]));
    const _out = [...DG_RAW].filter(d => d < days[0] || d > days[L - 1]).length;
    console.log(`🚦 DAYGATE ${path.basename(DAYGATE)}${K ? `(平移 ${K} 個交易日)` : ''}:${DG_BLOCK.size}/${L} 個交易日不開新倉(${(DG_BLOCK.size / L * 100).toFixed(1)}%)` + (_out ? `・檔案裡 ${_out} 天在資料範圍外` : ''));
    if (!DG_BLOCK.size) { console.error(`🚨 DAYGATE 在資料範圍內一天都沒擋 → 沒生效(⛔ 不是「沒差別」)`); process.exit(1); }
}
// 😱 PANIC_SELL:第 k 天開盤賣 = 第 k−1 天收盤比第 k−2 天跌到門檻(含);平移 K = 整份往後挪 K 個交易日(循環)
/** 😱 一筆部位今天開盤賣不賣得掉、賣多少(純函式;test_panicsell 直接抽出來跑)。
 *  b = 那天的 {o, h, l, pc};沒有那根 / 開盤價不是正數 → stuck(停牌);一價到底鎖跌停 → lock;其他 → r = 開盤賣的價格報酬 %、
 *  dv = 賣的那天(含)以前除息的現金股利 + 配股倍數換成的 %(跟 DIV_TRADES 的 t.dv 同一條公式) */
function panicFill(x, b, d) {
    if (!b || !(b.o > 0)) return { why: 'stuck' };
    if (lockedBar(d, b.pc, b.o, b.h, b.l) === -1) return { why: 'lock' };
    const r = (b.o / x.entry - 1) * 100;
    const cd = (x._dvEv || []).filter(([D]) => D <= d).reduce((a, [, per]) => a + per, 0);
    const F = (x._dvF || []).filter(([D]) => D <= d).reduce((a, [, f]) => a * f, 1);
    return { r, dv: ((1 + r / 100) * F + cd / x.entry - 1) * 100 - r };
}
const _ohc = new Map();   // 😱 代號 → Map(日期 → {o, h, l, pc 前一根收盤})(只有 PANIC_SELL 會讀)
const ohlcAt = (sym, d) => {
    if (!_ohc.has(sym)) {
        let m = null;
        try {
            const rows = JSON.parse(fs.readFileSync(path.join(DATA, `${sym}.json`), 'utf8'));
            if (Array.isArray(rows)) {
                m = new Map(); let pc = null;
                const B = rows.map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), o: +r.open, h: +r.high, l: +r.low, c: +r.close })).filter(r => r.d).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
                for (const r of B) { m.set(r.d, { o: r.o, h: r.h, l: r.l, pc }); if (r.c > 0) pc = r.c; }
            }
        } catch (_) {}
        _ohc.set(sym, m);
    }
    const m = _ohc.get(sym); return m ? (m.get(d) || null) : null;
};
if (PANIC_SELL) {
    const th = +PANIC_SELL, K = +(PANIC_SHIFT || 0), L = days.length;
    const hit = days.map((_, k) => k >= 2 && twii[k - 2].c > 0 && (twii[k - 1].c / twii[k - 2].c - 1) * 100 <= th);
    PANIC_DAYS = new Set(days.filter((_, k) => hit[(((k - K) % L) + L) % L]));
    console.log(`😱 PANIC_SELL ${th}%${K ? `(平移 ${K} 個交易日)` : ''}:整段 ${PANIC_DAYS.size}/${L} 個交易日開盤把手上個股全部賣掉`);
    if (!PANIC_DAYS.size) { console.error('🚨 PANIC_SELL 整段一天都沒有 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
// 📚 V77.6.3 對照組 / 停泊用的 0050 可以另外指定(長歷史:k66 那段沒有 ETF,真的 0050 2010 起放在另一個檔)。
//   ⛔ 不動「股票池」裡的 0050.json —— 那會改變 0050 當候選股的交易,交易快取就不能重用。沒設就跟以前一樣。
const BENCH0050 = process.env.BENCH0050 || path.join(DATA, '0050.json');
// 📅 V77.6.1 逐年模式(使用者:「每年 1 月重新放 100 萬,2026、2025、2024…各別列出,包含空頭」)
//   YEAR=2024 → 只有**買進日**落在那一年(從第 YEAR_OFFSET 個交易日起)的才開倉;現金 = CAPITAL 從那一天起算;
//   跨年的部位照原規則出場、損益算回**買進那一年**(⛔ 不在 12/31 強迫賣 —— 那不是策略會做的事)。
//   每檔門檻 / 🧬 照舊 walk-forward(那一年之前的歷史全部拿來累積成績)→ ⛔ 不用手算 WARMUP。
//   ⚠️ YEAR / YEAR_OFFSET ⛔ 不進 CACHE_KEY(只影響模擬階段,交易快取照樣重用)。
//   ⛔ 沒設 YEAR 時一個字都不變(`YR_FROM = WARMUP`)。
const YEAR = String(process.env.YEAR || '');
const YEAR_OFFSET = Math.max(0, +(process.env.YEAR_OFFSET || 0) || 0);
let YR_FROM = WARMUP, YR_TO = days.length - 1;
const _yrRange = (Y, OFF) => {   // 逐年模式的區間(單次跑與 YEARRUNS 共用,⛔ 不各寫一份)
    if (!/^\d{4}$/.test(Y)) { console.error(`🚨 YEAR=${Y} 不認得(要四位數年份)`); process.exit(1); }
    const _y0 = days.findIndex(d => d.startsWith(Y));
    if (_y0 < 0) { console.error(`🚨 YEAR=${Y}:指數日期軸裡沒有這一年(${days[0]} ~ ${days[days.length - 1]})`); process.exit(1); }
    let _y1 = _y0; while (_y1 + 1 < days.length && days[_y1 + 1].startsWith(Y)) _y1++;
    const from = _y0 + OFF, to = _y1;
    if (from > to) { console.error(`🚨 YEAR_OFFSET=${OFF} 超過 ${Y} 年的交易日數`); process.exit(1); }
    if (from < 60) { console.error(`🚨 ${Y} 年太早:指數日期軸只有 ${from} 天歷史(< 60),每檔門檻沒辦法累積`); process.exit(1); }
    console.log(`📅 逐年模式:${Y} 年 ・${days[from]} ~ ${days[to]} 之間買進 ・本金 ${CAPITAL.toLocaleString()} 元從 ${days[from]} 起算`);
    return { from, to };
};
if (YEAR) ({ from: YR_FROM, to: YR_TO } = _yrRange(YEAR, YEAR_OFFSET));
if (PARK === '0050' || PARK === 'idle') {
    const _raw = JSON.parse(fs.readFileSync(BENCH0050, 'utf8'))
        .map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close })).filter(r => r.c > 0);
    const _m = new Map(_raw.map(r => [r.d, r.c]));
    const _arr = new Array(days.length).fill(null);
    let _last = null;
    for (let k = 0; k < days.length; k++) { const v = _m.get(days[k]); if (v > 0) _last = v; _arr[k] = _last; }
    const _cov = _arr.filter(v => v > 0).length;
    if (_cov < days.length * 0.5) {   // 🚧 空過守門:讀不到 0050 就直接停,⛔ 不可靜默把停泊變成放現金
        console.error(`🚨 PARK=0050 但只讀到 ${_cov}/${days.length} 天的 0050 收盤 → ⛔ 不靜默放行`); process.exit(1);
    }
    parkOf = k => _arr[k];
    if (DIP) {   // 📉 DIP 開盤買的那一刻要賣 0050 → 用 0050 當天的開盤價(檔案沒有開盤價那天回 null → 呼叫端退回前一天收盤)
        const _om = new Map(JSON.parse(fs.readFileSync(BENCH0050, 'utf8')).map(r => [String(r.date || '').replace(/\//g, '-').slice(0, 10), +r.open]));
        parkOpenOf = k => { const v = _om.get(days[k]); return v > 0 ? v : null; };
    }
}
// ── 📅 行事曆特徵(純日期運算,零採礦;⛔ 全部只用「當天以前就知道的事」→ 無前視偏誤)
const dow = d => new Date(d + 'T00:00:00Z').getUTCDay();          // 0=日 1=一 … 5=五
const ym = d => d.slice(0, 7);
// 台指期結算日 = 每月第三個星期三;遇休市則順延到下一個交易日
//   ⚠️ 用「實際有開盤的日子」推,⛔ 不可用日曆硬算(會落在休市日上)
const setDay = new Map();      // 'YYYY-MM' → 結算日(交易日)
{
    const byM = {};
    for (const d of days) (byM[ym(d)] ||= []).push(d);
    for (const m of Object.keys(byM)) {
        const third = `${m}-${String(15 + ((3 - new Date(m + '-01T00:00:00Z').getUTCDay() + 7) % 7)).padStart(2, '0')}`;
        // 第三個星期三的日曆日期 → 取「>= 它」的第一個交易日
        const hit = byM[m].find(d => d >= third);
        if (hit) setDay.set(m, hit);
    }
}
const isSet = d => setDay.get(ym(d)) === d;
const setWeekSet = new Set();  // 結算日所在那一週的所有交易日
for (const [m, sd] of setDay) {
    const i = days.indexOf(sd);
    for (let k = -4; k <= 4; k++) {
        const d2 = days[i + k];
        if (!d2) continue;
        // 同一個 ISO 週:用「距離結算日 <= 4 天且星期幾單調」太脆弱 → 直接比日曆週
        const w = x => { const t = new Date(x + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };
        if (w(d2) === w(sd)) setWeekSet.add(d2);
    }
}
// 長假前最後一個交易日(下一個交易日隔了 >= 4 個日曆天)
const preHol = new Set();
for (let i = 0; i < days.length - 1; i++) {
    const gap = (new Date(days[i + 1]) - new Date(days[i])) / 86400000;
    if (gap >= 4) preHol.add(days[i]);
}
// 財報公布截止日前後 3 個交易日(⚠️ 這**不是法說會** —— 法說會沒有免費結構化資料源)
const finNear = new Set();
{
    const dl = DEADLINES;      // ⭐ V74.9.3 共用 lib_fundamentals
    const yrs = [...new Set(days.map(d => d.slice(0, 4)))];
    for (const y of yrs) for (const t of dl) {
        const target = y + t;
        let i = days.findIndex(d => d >= target);
        if (i < 0) continue;
        for (let k = -3; k <= 3; k++) if (days[i + k]) finNear.add(days[i + k]);
    }
}
// ── 📊 市場狀態事件(V73.2.1)——「特別的日子」之外,「特別的盤」才是重點
//    ⛔ 一律用 **i-1(昨天)** 的資料判斷:尾盤 13:00~13:28 掃描時,
//       今天的漲跌家數/地板股家數還沒結算 → 用今天的等於前視偏誤。
const bh = (() => {
    try {
        const j = JSON.parse(fs.readFileSync(path.join(DATA, 'breadth.json'), 'utf8'));
        const m = new Map();
        for (const r of (j.history || [])) m.set(String(r.d || '').replace(/\//g, '-').slice(0, 10), r);
        return m;
    } catch (_) { return new Map(); }
})();
// 大盤 20 日波動率(年化 %)與它在近 250 日的位階
const twiiVol = twii.map((_, i) => {
    if (i < 20) return null;
    let s2 = 0;
    for (let k = i - 19; k <= i; k++) { const r = (twii[k].c - twii[k - 1].c) / twii[k - 1].c; s2 += r * r; }
    return Math.sqrt(s2 / 20) * Math.sqrt(252) * 100;
});
const volPct = i => {                     // 波動率位階(只看 i 之前,⛔ 無前視)
    if (twiiVol[i] == null) return null;
    const w = twiiVol.slice(Math.max(0, i - 249), i + 1).filter(x => x != null);
    if (w.length < 60) return null;
    return w.filter(x => x <= twiiVol[i]).length / w.length * 100;
};
const dd60 = i => {                        // 大盤距近 60 日高點回檔 %
    if (i < 60) return null;
    let hi = 0; for (let k = i - 59; k <= i; k++) hi = Math.max(hi, twii[k].c);
    return (hi - twii[i].c) / hi * 100;
};
const prevRet = i => i < 1 ? null : (twii[i - 1].c - twii[i - 2]?.c) / (twii[i - 2]?.c || 1) * 100;
const yBr = i => i < 1 ? null : bh.get(days[i - 1]) || null;   // 昨天的市場廣度
// 月底/季底最後 N 個交易日
const isMonthEnd = (i, n) => { const m = ym(days[i]); let c = 0; for (let k = i + 1; k < days.length && ym(days[k]) === m; k++) c++; return c < n; };
const isQEnd = (i, n) => ['03', '06', '09', '12'].includes(days[i].slice(5, 7)) && isMonthEnd(i, n);
// 長假後第一個交易日
const postHol = new Set();
for (let i = 1; i < days.length; i++)
    if ((new Date(days[i]) - new Date(days[i - 1])) / 86400000 >= 4) postHol.add(days[i]);

// 🚦 這一天准不准進場(⛔ 只影響「要不要開新倉」,不影響既有部位的出場)
const calOk = (d, i) => {
    for (const c of CAL) {
        if (c === 'nomon' && dow(d) === 1) return false;
        if (c === 'notue' && dow(d) === 2) return false;
        if (c === 'nowed' && dow(d) === 3) return false;
        if (c === 'nothu' && dow(d) === 4) return false;
        if (c === 'nofri' && dow(d) === 5) return false;
        if (c === 'noset' && isSet(d)) return false;
        if (c === 'nosetw' && setWeekSet.has(d)) return false;
        if (c === 'onlyset' && !isSet(d)) return false;
        if (c === 'norev' && +d.slice(8, 10) <= 10) return false;
        if (c === 'nofin' && finNear.has(d)) return false;
        if (c === 'nohol' && preHol.has(d)) return false;
        // 📅 交易層級探針發現「月內位置」是唯一單調的一組(中旬最好、下旬最差)
        if (c === 'nolate' && +d.slice(8, 10) >= 21) return false;      // 下旬不進場
        if (c === 'onlymid') { const n2 = +d.slice(8, 10); if (n2 < 11 || n2 > 20) return false; }
        // ── 📊 市場狀態事件(全部用昨天的資料判斷)
        if (c === 'posthol' && postHol.has(d)) return false;          // 長假後第一天不做
        if (c === 'onlyposthol' && !postHol.has(d)) return false;
        if (c === 'nomend' && isMonthEnd(i, 3)) return false;         // 月底最後 3 日不做
        if (c === 'noqend' && isQEnd(i, 5)) return false;             // 季底最後 5 日不做
        if (c === 'nodrop') { const r = prevRet(i); if (r != null && r < -1.5) return false; }
        if (c === 'onlydrop') { const r = prevRet(i); if (!(r != null && r < -1.5)) return false; }
        if (c === 'nohivol') { const v = volPct(i - 1); if (v != null && v >= 80) return false; }
        if (c === 'onlyhivol') { const v = volPct(i - 1); if (!(v != null && v >= 80)) return false; }
        if (c === 'nochase') { const x = dd60(i - 1); if (x != null && x < 1) return false; }   // 大盤貼著波段高 = 追高
        if (c === 'flr300') { const b2 = yBr(i); if (!(b2 && (b2.flr || 0) >= 300)) return false; }  // 地板股家數(V72.4.9 實測有邊際)
        if (c === 'noweak') { const b2 = yBr(i); if (b2 && b2.total > 0 && (b2.up || 0) / b2.total < 0.3) return false; }
        if (c === 'onlyweak') { const b2 = yBr(i); if (!(b2 && b2.total > 0 && (b2.up || 0) / b2.total < 0.3)) return false; }
        if (c === 'nolag') { const b2 = yBr(i); if (b2 && b2.idx != null && b2.med != null && (b2.idx - b2.med) > 0.5) return false; }
    }
    return true;
};

const dIdx = new Map(days.map((d, i) => [d, i]));
// 🪟 STATS_WIN 用:日期 → 大盤日曆上「≥ 該日」的第一天(進場日本來都在日曆上;不在的照 outIdx 的做法往後找)
const calIdx = d => { const k = dIdx.get(d); if (k !== undefined) return k; let lo = 0, hi = days.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (days[m] < d) lo = m + 1; else hi = m; } return lo; };
// 🐛 V77.7.2 出場日不在大盤日曆上 → 以前 `dIdx.get()` 回 undefined,部位**從權益曲線直接消失**(錢沒回來、live 也少一筆)。
//   最常見:個股比大盤多一根(實測 dd2:349 檔最後一根 09/25、^TWII 停在 09/24)→ 最後 40 天進場的部位全部蒸發
//   → 最大回撤被灌成 −55%、錢被鎖住少開倉。⭐ 改成「大盤日曆上 ≥ 出場日的第一天」,超過最後一天就算最後一天。
const _lastDay = days[days.length - 1];
let _outFix = 0;
const outIdx = x => {
    if (x._oi !== undefined) return x._oi;
    let k = dIdx.get(x.outD);
    if (k === undefined) {
        _outFix++;
        if (!(x.outD <= _lastDay)) k = days.length - 1;
        else { let lo = 0, hi = days.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (days[m] < x.outD) lo = m + 1; else hi = m; } k = lo; }
    }
    return (x._oi = k);
};

// 🏭📞 V79.8.2 名單層 / 候選層的兩個濾網(INDRS / CCWIN)—— listOk(代號, 進場日索引);被擋的⛔ 佔名額
let indOf = null, indTopAt = null, indBotAt = null, ccBlk = null, listBlk = 0;
if (INDRS) {
    const _mp = path.join(DATA, 'industry_map.json');
    indOf = fs.existsSync(_mp) ? JSON.parse(fs.readFileSync(_mp, 'utf8')) : null;
    if (!indOf || !Object.keys(indOf).length) { console.error(`🚨 INDRS 要 ${_mp}(官方產業對照)→ ⛔ 不跑`); process.exit(1); }
    const per = new Map();   // 日索引 → Map(產業 → 成員近 L 日漲跌[])
    let _nMap = 0;
    for (const sym of syms) {
        const g = indOf[sym]; if (!g) continue;
        let rows; try { rows = JSON.parse(fs.readFileSync(path.join(DATA, `${sym}.json`), 'utf8')); } catch (_) { continue; }
        _nMap++;
        const dd = (Array.isArray(rows) ? rows : []).map(r => [String(r.date || '').replace(/\//g, '-').slice(0, 10), +r.close]).filter(r => r[0] && r[1] > 0);
        for (let k = INDRS_L; k < dd.length; k++) {
            const di = dIdx.get(dd[k][0]); if (di === undefined) continue;
            const r = dd[k][1] / dd[k - INDRS_L][1] - 1;
            if (!Number.isFinite(r) || Math.abs(r) > 3) continue;   // 斷崖 / 髒資料(±300%)不收
            let m = per.get(di); if (!m) per.set(di, (m = new Map()));
            let a2 = m.get(g); if (!a2) m.set(g, (a2 = [])); a2.push(r);
        }
    }
    indTopAt = new Map(); indBotAt = new Map();
    const _med = a2 => { const s2 = Float64Array.from(a2).sort(); const h = s2.length >> 1; return s2.length % 2 ? s2[h] : (s2[h - 1] + s2[h]) / 2; };
    for (const [di, m] of per) {
        const arr = [...m].filter(([, a2]) => a2.length >= INDRS_MIN).map(([g, a2]) => [g, _med(a2)]).sort((x, y) => (y[1] - x[1]) || (x[0] < y[0] ? -1 : 1));
        if (arr.length < INDRS_N * 2) continue;   // 那天湊不到兩倍 N 個產業 → 不判(放行)
        let top;
        if (INDRS === 'shamtop') {   // 安慰劑:同樣 N 個產業、用日期雜湊抽(固定,跟漲跌無關)
            const key = days[di]; let h = 2166136261; for (let q = 0; q < key.length; q++) { h ^= key.charCodeAt(q); h = Math.imul(h, 16777619) >>> 0; }
            const idx = arr.map((_, q) => q);
            for (let q = idx.length - 1; q > 0; q--) { h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0; const j = h % (q + 1); [idx[q], idx[j]] = [idx[j], idx[q]]; }
            top = new Set(idx.slice(0, INDRS_N).map(q => arr[q][0]));
        } else top = new Set(arr.slice(0, INDRS_N).map(x => x[0]));
        indTopAt.set(di, top); indBotAt.set(di, new Set(arr.slice(-INDRS_N).map(x => x[0])));
    }
    console.log(`🏭 INDRS=${INDRS}:官方產業(${_nMap.toLocaleString()} 檔對得到)近 ${INDRS_L} 日漲跌中位數排名 ・${indTopAt.size.toLocaleString()} 天排得出來(每個產業 ≥${INDRS_MIN} 檔)・${INDRS === 'bot' ? '拿掉後' : INDRS === 'top' ? '只留前' : '安慰劑:隨機'} ${INDRS_N} 名;對不到產業的放行`);
    if (!indTopAt.size) { console.error('🚨 INDRS:一天都排不出來 → ⛔ 不跑(會變成「沒有濾網」卻標著有)'); process.exit(1); }
}
if (CCWIN) {
    const J = JSON.parse(fs.readFileSync(CCWIN, 'utf8'));
    const all = Object.values(J).flat().filter(Boolean).map(x => String(x).slice(0, 10)).sort();
    if (!all.length) { console.error(`🚨 CCWIN=${CCWIN} 一筆法說會都沒有 → ⛔ 不跑`); process.exit(1); }
    // 最早的起點:WARMUPS 取最小的那個;YEARRUNS 取最早那一年的 1/1;單一起點 = WARMUP(⛔ WARMUPS 時再把預設 WARMUP 混進來 = 永遠是 240)
    const _ws = RUN_LIST.filter(r => r.w != null).map(r => r.w);
    const _d0 = _ws.length ? days[Math.min(..._ws)] : `${Math.min(...RUN_LIST.map(r => +r.y))}-01-01`;
    if (_d0 && _d0 < all[0]) { console.error(`🚨 CCWIN:回測從 ${_d0} 開始,但法說會清單 ${all[0]} 才有 → 前面那段等於沒有濾網(⛔ 混在一起看)→ 只跑清單涵蓋的窗口`); process.exit(1); }
    ccBlk = new Map(); let _nb = 0;
    for (const [sym, ds] of Object.entries(J)) {
        const set = new Set();
        for (const d0 of ds || []) {
            let c = calIdx(String(d0).slice(0, 10)); if (c >= days.length) continue;
            c += CCWIN_SHIFT;
            for (let k = c - CCWIN_PRE; k <= c + CCWIN_POST; k++) if (k >= 0 && k < days.length) set.add(k);
        }
        if (set.size) { ccBlk.set(String(sym), set); _nb += set.size; }
    }
    console.log(`📞 CCWIN:${ccBlk.size.toLocaleString()} 檔、${all.length.toLocaleString()} 場法說會(${all[0]} ~ ${all[all.length - 1]})→ 前 ${CCWIN_PRE} 天到後 ${CCWIN_POST} 天先不買${CCWIN_SHIFT ? `(⚠️ 安慰劑:日期全部平移 ${CCWIN_SHIFT} 個交易日)` : ''} ・擋掉 ${_nb.toLocaleString()} 個「股·日」`);
}
const LISTOK_ON = !!(INDRS || CCWIN);
const listOk = (sym, i) => {
    if (INDRS) {
        const g = indOf[sym];
        if (g) {   // 名單那一晚 = 前一個交易日的排名(⛔ 用到今天收盤 —— 尾盤買的時候今天還沒收)
            const top = indTopAt.get(i - 1);
            if (top) { if (INDRS === 'bot') { if (indBotAt.get(i - 1).has(g)) return false; } else if (!top.has(g)) return false; }
        }
    }
    if (CCWIN) { const b = ccBlk.get(String(sym)); if (b && b.has(i)) return false; }
    return true;
};

// 🧬 一檔的個股自身狀態(日期 → {rank, vol, …});⛔ 只用該日以前的資料。selfFeat 與 ALLFIRE 建快取時的 🧬 篩選共用這一份(⛔ 不各算一份)
function featOf(rows) {
    const dd = rows.map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close, v: +r.volume || 0 }))
                   .filter(r => r.d && r.c > 0);
    const m = new Map();
    // ⚡ V79.4.7 位階改用「計數樹」(Fenwick):視窗裡 ≤ 今天收盤的根數是同一個整數 → 逐位相同;
    //   ⛔ 舊寫法每天往回數 250 根,全市場 16 年 = 25 億次比較(一次回測 200 秒,佔八成)
    const _u = Float64Array.from(new Set(dd.map(r => r.c))).sort(), _U = _u.length;
    const _ix = dd.map(r => { let lo = 0, hi = _U - 1; while (lo < hi) { const md = (lo + hi) >> 1; if (_u[md] < r.c) lo = md + 1; else hi = md; } return lo; });
    const _bit = new Int32Array(_U + 1);
    const _add = (q, v) => { for (q++; q <= _U; q += q & -q) _bit[q] += v; };
    const _cnt = q => { let t = 0; for (q++; q > 0; q -= q & -q) t += _bit[q]; return t; };
    for (let k = 0; k < Math.min(60, dd.length); k++) _add(_ix[k], 1);   // 第 60 根的視窗 = 第 0..60 根
    for (let i = 60; i < dd.length; i++) {
        _add(_ix[i], 1); if (i - 250 >= 0) _add(_ix[i - 250], -1);        // 樹裡剛好是第 max(0, i−249)..i 根
        const _rk = _cnt(_ix[i]), _lo = Math.max(0, i - 249);
        const rank = _rk / (i - _lo + 1) * 100;
        let av = 0, cn = 0; for (let k = Math.max(0, i - 19); k <= i; k++) { av += dd[k].v; cn++; }
        let s3 = 0; for (let k = i - 19; k <= i; k++) s3 += Math.pow((dd[k].c - dd[k - 1].c) / dd[k - 1].c, 2);
        // 📐 乖離年線(240MA)—— V72.x 實測:向上穿越 200% 後 60 日邊際 −6.24%(中期壓力)
        //   ⚠️ 它跟「高位階」高度重疊 → 正好用來檢查「追高」策略的盲點
        //   ⚡ V79.4.7 年線乖離 / 20・60 日線只有 SELF 的 nobias* / ma20・ma60・ma2060 用得到 → 沒用到就不算(⛔ 改成滾動加總 —— 浮點加總順序一變就不是逐位相同)
        let b240 = null;
        if (NEED_B240 && i >= 239) { let sm = 0; for (let k = i - 239; k <= i; k++) sm += dd[k].c; b240 = (dd[i].c / (sm / 240) - 1) * 100; }
        let ma20 = null, ma60 = null;
        if (NEED_MA) { let s20 = 0; for (let k = i - 19; k <= i; k++) s20 += dd[k].c; ma20 = s20 / 20; }
        if (NEED_MA && i >= 59) { let s60 = 0; for (let k = i - 59; k <= i; k++) s60 += dd[k].c; ma60 = s60 / 60; }
        let v5 = 0; for (let k = Math.max(0, i - 4); k <= i; k++) v5 += dd[k].v;   // 🔄 5 日成交股數(TURN 用)
        const m10 = (i >= 10 && dd[i - 10].c > 0) ? (dd[i].c / dd[i - 10].c - 1) * 100 : null;   // 🚀 RANKBY=mom10(⛔ 只用 ≤ i)
        const _o = { ma20, ma60, c: dd[i].c, rank, volr: (cn && av) ? dd[i].v / (av / cn) : null, vol: Math.sqrt(s3 / 20) * Math.sqrt(252) * 100, b240, v5, m10 };
        if (NOLOCK) _o.pc = dd[i - 1].c;   // 🟥 前一天收盤(NOLOCK 判「收盤停在漲停價」用;⛔ 沒開就不多存)
        if (SIZE) { let s60 = 0; for (let k = i - 59; k <= i; k++) s60 += dd[k].c * dd[k].v; _o.a60 = s60 / 60; }   // 🧬 V82.2.8 SIZE:前 60 根(含當天)平均成交金額
        if (NEED_NB) {   // 🪞 收盤同時跌破 20 與 60 日線 = 1(同 playbook_scan selfBear;i ≥ 60 → 兩條線都算得出來)
            let a20 = 0, a60 = 0; for (let k = i - 19; k <= i; k++) a20 += dd[k].c; for (let k = i - 59; k <= i; k++) a60 += dd[k].c;
            _o.nb = (dd[i].c < a20 / 20 && dd[i].c < a60 / 60) ? 1 : 0;
        }
        m.set(dd[i].d, _o);
    }
    return m;
}
// 🧬 個股自身狀態表(⛔ 只用該日以前的資料 → 無前視偏誤)
const selfFeat = new Map();
if (SELF.length || TURN || VAL || SIZE || RANKBY === 'mom10' || RANKBY === 'vol' || RANKBY === 'pos') {
    for (const sym of syms) {
        let rows;
        try { rows = JSON.parse(fs.readFileSync(path.join(DATA, `${sym}.json`), 'utf8')); } catch (_) { continue; }
        selfFeat.set(sym, featOf(rows));
    }
    console.log(`🧬 個股自身狀態表:${selfFeat.size} 檔`);
}
const selfOk = t => {
    if (!SELF.length) return true;
    const f = selfFeat.get(t.sym)?.get(t.inD);
    if (!f) return false;                       // ⛔ 算不出來就不做(⛔ 不可當成通過)
    for (const c of SELF) {
        if (c === 'high' && !(f.rank >= RANK_MIN)) return false;
        if (c === 'low' && !(f.rank < 40)) return false;
        if (c === 'hivolat' && !(f.vol >= VOLAT_MIN)) return false;
        if (c === 'lovolat' && !(f.vol < VOLAT_MAX)) return false;
        if (c === 'volup' && !(f.volr != null && f.volr >= 2)) return false;
        if (c === 'novolshrink' && !(f.volr != null && f.volr >= 1)) return false;
        // 📐 乖離年線太大就不做(⛔ 這是**排除**條件,測的是它會不會保護到「追高」策略)
        // 📉 個股自己的趨勢守門(⛔ 先前測的「大盤月線」少賺,個股層級沒測過 → 這次測)
        if (c === 'ma20' && !(f.ma20 != null && f.c > f.ma20)) return false;
        if (c === 'ma60' && !(f.ma60 != null && f.c > f.ma60)) return false;
        if (c === 'ma2060' && !(f.ma20 != null && f.c > f.ma20 && f.ma60 != null && f.c > f.ma60)) return false;
        // 🪞 V79.4.9 nobear = App「這一檔不是空頭」(playbook_scan selfBear / 決策台 `_deckBuyOf` / auto_trade):收盤同時跌破 20 與 60 日線才擋
        //   ⚠️ 跟 ma2060(兩條都要站上)不同:這裡只擋「兩條都破」的
        if (c === 'nobear' && f.nb === 1) return false;
        if (c === 'nobias200' && (f.b240 != null && f.b240 > 200)) return false;
        if (c === 'nobias150' && (f.b240 != null && f.b240 > 150)) return false;
        if (c === 'nobias100' && (f.b240 != null && f.b240 > 100)) return false;
    }
    return true;
};

// 🟥 NOLOCK:訊號那天收盤停在漲停價 → 收盤競價多半買不到(⛔ 算不出前收 = 不擋,selfOk 本來就會先擋掉算不出狀態的)
const nolockOk = t => { const f = selfFeat.get(t.sym)?.get(t.inD); return !(f && f.pc > 0 && upLimitClose(t.inD, f.c, f.pc)); };
if (NOLOCK && !SELF.length) { console.error('🚨 NOLOCK 要配 SELF(要用個股狀態表的前收)'); process.exit(1); }

// 🔄 週轉率:每檔每日 turn5 + 每日橫斷面三分位切點(只用當天以前的資料 → 零前視:turn5 用的是含當天的 5 日量,而候選是當天收盤後才決定)
const turnOf = new Map();      // `${sym}|${d}` -> turn5(%)
const turnCutByDay = new Map(); // d -> [P33, P66]
let turnNoT = 0;
if (TURN) {
    let td = {};
    try { td = JSON.parse(fs.readFileSync(path.join(DATA, 'tdcc_holders.json'), 'utf8')); } catch (_) { console.error('🚨 TURN 要用集保總股數,但讀不到 tdcc_holders.json → ⛔ 不靜默放行,直接停'); process.exit(1); }
    const byDay = new Map();
    for (const sym of syms) {
        const tot = +((td[sym] || {}).t || 0);
        if (!(tot > 0)) { turnNoT++; continue; }
        const m = selfFeat.get(sym); if (!m) continue;
        for (const [d, f] of m) { const v = f.v5 / tot * 100; turnOf.set(`${sym}|${d}`, v); let a = byDay.get(d); if (!a) byDay.set(d, a = []); a.push(v); }
    }
    for (const [d, a] of byDay) turnCutByDay.set(d, turnCuts(a));
    const sample = [...turnCutByDay.values()].filter(Boolean);
    console.log(`🔄 週轉率濾網 TURN=${TURN}:${syms.length - turnNoT} 檔有集保總股數(缺 ${turnNoT} 檔剔除)・${turnCutByDay.size} 個交易日 ・切點中位 P33 ${sample.length ? (sample.map(c => c[0]).sort((x, y) => x - y)[sample.length >> 1]).toFixed(2) : '—'}% / P66 ${sample.length ? (sample.map(c => c[1]).sort((x, y) => x - y)[sample.length >> 1]).toFixed(2) : '—'}%`);
    if (turnOf.size < 1000) { console.error('🚨 週轉率算得出來的(股,日)不到 1,000 → 資料不對,停'); process.exit(1); }
}
const _shamHash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
// 📦 FIN 濾網:每檔季序列一次算好;sham 的通過率 = FIN=acc 在全部候選交易上的實測通過率(第一次呼叫時量,固定種子)
const finSer = new Map(); let finNoData = 0, finFrac = null;
if (FIN) {
    let FD = null;
    try { FD = JSON.parse(fs.readFileSync(FIN_DEEP, 'utf8')); } catch (_) { console.error(`🚨 FIN 要用 fin_deep.json,但讀不到 ${FIN_DEEP} → ⛔ 不靜默放行,直接停(先 git show origin/fin_deep:fin_deep/fin_deep.json > …)`); process.exit(1); }
    for (const sym of syms) { const ser = finSeries(FD, sym); if (ser && ser.some(q => q.ok)) finSer.set(sym, ser); else finNoData++; }
    console.log(`📦 營收加速濾網 FIN=${FIN}:${finSer.size} 檔有 fin_deep 季序列(缺 ${finNoData} 檔剔除)・fin_deep ${FD.q[0]} ~ ${FD.q[FD.q.length - 1]}`);
    if (finSer.size < 100) { console.error('🚨 有季序列的檔不到 100 → 資料不對,停'); process.exit(1); }
}
const finOk = t => {
    if (!FIN) return true;
    const v = finOnAt(finSer.get(t.sym), t.inD, FIN === 'gm' || FIN === 'eps' ? FIN : '');
    if (v == null) return false;                          // 那天還沒有可用的季報 → 剔除(⛔ 不可當成通過)
    if (FIN === 'sham') {
        if (finFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { const w = finOnAt(finSer.get(x.sym), x.inD, ''); if (w == null) continue; n++; if (w) on++; } finFrac = n ? on / n : 0; console.log(`🎲 FIN=sham 通過率對齊 FIN=acc:${(finFrac * 100).toFixed(1)}%(${on}/${n} 筆候選)`); }
        return (_shamHash(`${t.sym}|${t.inD}|fin`) % 10000) < finFrac * 10000;   // 安慰劑:跟財報無關、同通過率
    }
    return v === true;
};
// 💎 VAL 濾網:每檔季序列一次算好(lib_value);PB 用訊號日收盤(selfFeat 的 c)
const valSer = new Map(); const valInd = new Map(); let valNoData = 0, valNotCyc = 0, valFrac = null;
const VAL_CYC = /^(cycle|cycleY|ac|bc|multi)$/.test(VAL_KIND);
if (VAL) {
    let FD = null;
    try { FD = JSON.parse(fs.readFileSync(FIN_DEEP, 'utf8')); } catch (_) { console.error(`🚨 VAL 要用 fin_deep.json,但讀不到 ${FIN_DEEP} → ⛔ 不靜默放行,直接停`); process.exit(1); }
    const P = valuePrep(FD);
    for (const sym of syms) { const ser = valueSeries(FD, sym, P); if (ser && ser.length) valSer.set(sym, ser); }
    try { const m = JSON.parse(fs.readFileSync(path.join(AUX_DIR, 'industry_map.json'), 'utf8')); for (const [k, v] of Object.entries(m)) valInd.set(k, String(v)); }
    catch (_) { if (VAL_CYC) { console.error(`🚨 VAL=${VAL} 要用 industry_map.json 判循環產業,但讀不到(AUX_DIR=${AUX_DIR})→ 停`); process.exit(1); } }
    console.log(`💎 價值濾網 VAL=${VAL}:${valSer.size} 檔有季序列(缺 ${syms.length - valSer.size} 檔剔除)${VAL_CYC ? ` ・循環產業 ${syms.filter(s2 => CYC_IND.includes(valInd.get(s2))).length} 檔` : ''}・fin_deep ${FD.q[0]} ~ ${FD.q[FD.q.length - 1]}`);
    if (valSer.size < 100) { console.error('🚨 有季序列的檔不到 100 → 資料不對,停'); process.exit(1); }
}
const valRaw = (sym, d) => {
    if (VAL_CYC && !CYC_IND.includes(valInd.get(sym))) return 'notcyc';
    const f = selfFeat.get(sym)?.get(d);
    return valueOnAt(valSer.get(sym), d, VAL_KIND, { close: f ? f.c : null });
};
const valOk = t => {
    if (!VAL) return true;
    const v = valRaw(t.sym, t.inD);
    if (v === 'notcyc') { valNotCyc++; return false; }
    if (v == null) { valNoData++; return false; }              // 不知道 → 剔除(⛔ 不可當成通過)
    if (VAL.startsWith('sham:')) {
        if (valFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { const w = valRaw(x.sym, x.inD); if (w == null || w === 'notcyc') continue; n++; if (w) on++; } valFrac = n ? on / n : 0; console.log(`🎲 VAL=sham 通過率對齊 VAL=${VAL_KIND}:${(valFrac * 100).toFixed(2)}%(${on}/${n} 筆候選)`); }
        return (_shamHash(`${t.sym}|${t.inD}|val`) % 10000) < valFrac * 10000;   // 安慰劑:跟財報無關、同通過率
    }
    return v === true;
};
// 💵 ACCR 濾網(lib_accrual):每檔季序列一次算好;月門檻排除金融股
const accSer = new Map(); let accCut = null, accFrac = null; const accSeen = { unk: new Set(), cut: new Set(), all: new Set() };
if (ACCR) {
    let FD = null;
    try { FD = JSON.parse(fs.readFileSync(FIN_DEEP, 'utf8')); } catch (_) { console.error(`🚨 ACCR 要用 fin_deep.json,但讀不到 ${FIN_DEEP} → ⛔ 不靜默放行,直接停`); process.exit(1); }
    let IND = null;
    try { IND = JSON.parse(fs.readFileSync(path.join(AUX_DIR, 'industry_map.json'), 'utf8')); } catch (_) { console.error(`🚨 ACCR 要 industry_map.json 排除金融股(門檻會被銀行拉歪),讀不到(AUX_DIR=${AUX_DIR})→ 停`); process.exit(1); }
    const P = valuePrep(FD);
    for (const sym of syms) { if (String(IND[sym] || '') === '17') continue; const a = accrualSeries(FD, sym, P); if (a.length) accSer.set(sym, a); }
    accCut = accrualMonthCut(accSer, 0.6, 100);
    console.log(`💵 盈餘品質避雷 ACCR=${ACCR}:${accSer.size} 檔有應計序列(金融與缺資料的一律保留)・fin_deep ${FD.q[0]} ~ ${FD.q[FD.q.length - 1]}`);
    if (accSer.size < 100) { console.error('🚨 有應計序列的檔不到 100 → 資料不對,停'); process.exit(1); }
}
const accrOk = t => {
    if (!ACCR) return true;
    const key = `${t.sym}|${t.inD}`; accSeen.all.add(key);
    const hi = accrualHiAt(accSer, accCut, t.sym, t.inD);
    if (hi == null) { accSeen.unk.add(key); return true; }                 // 不知道 → 保留(避雷型)
    if (ACCR === 'sham') {
        if (accFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { const w = accrualHiAt(accSer, accCut, x.sym, x.inD); if (w == null) continue; n++; if (w) on++; } accFrac = n ? on / n : 0; console.log(`🎲 ACCR=sham 剔除率對齊 ACCR=hi:${(accFrac * 100).toFixed(1)}%(${on}/${n} 筆有資料的候選)`); }
        const drop = (_shamHash(`${t.sym}|${t.inD}|acc`) % 10000) < accFrac * 10000;
        if (drop) accSeen.cut.add(key);
        return !drop;
    }
    if (hi) accSeen.cut.add(key);
    return !hi;
};
// 🏷️ V77.7.1 EMERGING=exclude|sham:興櫃股(沒有漲跌幅限制、流動性差、實際常常買不到)要不要排除
//   🚨 為什麼:修資料前的 4 年回測每條路徑約 61 筆興櫃交易、賺約 81 萬 → 要知道那一塊是不是撐起成績的關鍵。
//   sham = 隨機丟掉**同比例**的候選(⛔ 沒有 sham 的話,「少挑一點」本身就會改變結果,V77.3.3 的教訓)。
//   市場別讀 AUX_DIR/stock_names.json 第三欄(emerging / twse / tpex);讀不到 → 停(⛔ 不可靜默當成沒排除)。
const EMERGING = process.env.EMERGING || '';
const emSet = new Set();
let emFrac = 0;
if (EMERGING) {
    if (!['exclude', 'sham'].includes(EMERGING)) { console.error(`🚨 EMERGING 只認 exclude|sham(收到 ${EMERGING})`); process.exit(1); }
    try {
        const nm = JSON.parse(fs.readFileSync(path.join(AUX_DIR, 'stock_names.json'), 'utf8'));
        for (const [k, v] of Object.entries(nm.names || nm)) if (Array.isArray(v) && v[2] === 'emerging') emSet.add(k);
    } catch (e) { console.error(`🚨 EMERGING 要 stock_names.json 的市場別,讀不到(AUX_DIR=${AUX_DIR})→ 停`); process.exit(1); }
    if (!emSet.size) { console.error('🚨 stock_names.json 裡一檔興櫃都沒有 → 市場別欄位可能不存在,停'); process.exit(1); }
    emFrac = allTrades.filter(t => emSet.has(t.sym)).length / allTrades.length;
    console.log(`🏷️ EMERGING=${EMERGING}:興櫃 ${emSet.size} 檔 ・候選交易裡佔 ${(emFrac * 100).toFixed(1)}%`);
}
const emOk = t => !EMERGING ? true
    : EMERGING === 'exclude' ? !emSet.has(t.sym)
    : (_shamHash(`${t.sym}|${t.inD}|em`) % 10000) >= emFrac * 10000;   // 安慰劑:跟市場別無關、同比例
// 👑 POOL:全市場每天「近 20 日平均成交金額」的第 N 名門檻(⛔ 含當天:決策在收盤之後;⛔ 不含 0 開頭 ETF)
const poolAmt = new Map();      // `${sym}|${d}` -> amt20
const poolThr = new Map();      // d -> 第 N 名的 amt20
let poolFrac = null;
if (POOL) {
    const byDay = new Map(); let nSym = 0;
    for (const f of fs.readdirSync(DATA)) {
        const mm = /^([1-9]\d{3})\.json$/.exec(f); if (!mm) continue;
        let rows; try { rows = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch (_) { continue; }
        const dd = rows.map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), a: (+r.close || 0) * (+r.volume || 0) })).filter(r => r.d);
        let sum = 0; nSym++;
        for (let i = 0; i < dd.length; i++) {
            sum += dd[i].a; if (i >= 20) sum -= dd[i - 20].a;
            if (i < 19) continue;
            const v = sum / 20; poolAmt.set(`${mm[1]}|${dd[i].d}`, v);
            let arr = byDay.get(dd[i].d); if (!arr) byDay.set(dd[i].d, arr = []); arr.push(v);
        }
    }
    for (const [d, arr] of byDay) { if (arr.length < POOL_N) continue; arr.sort((x, y) => y - x); poolThr.set(d, arr[POOL_N - 1]); }
    console.log(`👑 POOL=${POOL}:全市場 ${nSym} 檔(不含 ETF)・${poolThr.size} 個交易日有第 ${POOL_N} 名門檻`);
    if (poolThr.size < 200) { console.error('🚨 算得出門檻的交易日不到 200 → 資料不對,停'); process.exit(1); }
}
let rkFrac = null;
const rkShamOk = t => {
    if (!RKSHAM) return true;
    if (rkFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { if (!selfOk(x)) continue; const f = selfFeat.get(x.sym)?.get(x.inD); if (!f) continue; n++; if (f.rank >= RKSHAM) on++; } rkFrac = n ? on / n : 0; console.log(`🎲 RKSHAM=${RKSHAM}:🧬 候選裡位階 ≥ ${RKSHAM} 的佔 ${(rkFrac * 100).toFixed(1)}%(${on}/${n})→ 隨機留同樣比例`); }
    return (_shamHash(`${t.sym}|${t.inD}|rk`) % 10000) < rkFrac * 10000;   // 安慰劑:跟位階無關、同通過率
};
const poolRaw = t => { const thr = poolThr.get(t.inD), v = poolAmt.get(`${t.sym}|${t.inD}`); return (thr == null || v == null) ? null : v >= thr; };
const poolOk = t => {
    if (!POOL) return true;
    if (POOL.startsWith('sham:')) {
        if (poolFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { if (!selfOk(x)) continue; const w = poolRaw(x); if (w == null) continue; n++; if (w) on++; } poolFrac = n ? on / n : 0; console.log(`🎲 POOL=sham 通過率對齊 POOL=${POOL_N}(🧬 通過的候選):${(poolFrac * 100).toFixed(1)}%(${on}/${n} 筆)`); }
        return (_shamHash(`${t.sym}|${t.inD}|pool`) % 10000) < poolFrac * 10000;   // 安慰劑:跟成交額無關、同通過率
    }
    return poolRaw(t) === true;                            // 沒有門檻 / 沒有成交額 → 剔除(⛔ 不可當成通過)
};
const turnOk = t => {
    if (!TURN) return true;
    const v = turnOf.get(`${t.sym}|${t.inD}`);
    if (v == null) return false;                          // 沒有集保總股數 → 剔除(⛔ 不可當成通過)
    if (TURN === 'sham') return _shamHash(`${t.sym}|${t.inD}|turn`) % 3 === 0;   // 安慰劑:跟週轉率無關的三分之一
    return turnBucket(v, turnCutByDay.get(t.inD)) === TURN;
};

// 🔬 訊號對照表
let sigNames = [], sigOf = new Map(), plusIdx = new Set(), minusIdx = new Set();
if (SIGX.length && SIGMAP && fs.existsSync(SIGMAP)) {
    const sj = JSON.parse(fs.readFileSync(SIGMAP, 'utf8'));
    sigNames = sj.names || [];
    for (const [k, v] of Object.entries(sj.map || {})) sigOf.set(k, v);
    // ⭐ 名單寫死在這裡(⛔ 不自動從資料重挑,否則就是徹底的 in-sample)
    const PLUS = ['正乖離過大', '負乖離過大', 'W底(雙重底)', '換手量(洗籌續攻)', '多頭但追高',
                  '疑似竭盡缺口(高檔)', 'ABC下降切線突破', '實體長黑棒(最強空壓)',
                  '站上長黑K高點', '連漲過熱停利', '極端超跌・沒量', '站上長黑K平均成本'];
    const MINUS = ['威科夫·出貨段', '群星晨星', '群星夜星', '晨星轉折+爆量', '群星晨星+爆量'];
    sigNames.forEach((n, i) => {
        if (PLUS.some(p => n.includes(p))) plusIdx.add(i);
        if (MINUS.some(p => n.includes(p))) minusIdx.add(i);
    });
    console.log(`🔬 訊號對照表:${sigNames.length} 個訊號 ・加分 ${plusIdx.size} / 扣分 ${minusIdx.size} ・${sigOf.size.toLocaleString()} 個(股,日)`);
    // 🚧 空過守門:名單一個都沒對到 = 訊號改名 → ⛔ 不可讓它靜默變成「不過濾」
    if (!plusIdx.size || !minusIdx.size) { console.log('❌ 加分或扣分名單一個都沒對到 → 中止'); process.exit(1); }
}
const sigOk = t => {
    if (!SIGX.length) return true;
    const v = sigOf.get(`${t.sym}|${t.inD}`) || [];
    if (SIGX.includes('plus') && !v.some(i => plusIdx.has(i))) return false;
    if (SIGX.includes('minus') && v.some(i => minusIdx.has(i))) return false;
    return true;
};

// 🇺🇸 美股訊號對照表(V77.7.7)
let usMap = new Map(), usMin = 0, usNoData = 0, usFrac = null, usKind = '';
if (USSIG) {
    usKind = USSIG.replace(/^sham:/, '');
    let uj = null;
    try { uj = JSON.parse(fs.readFileSync(USSIG_MAP, 'utf8')); } catch (_) { console.error(`🚨 USSIG=${USSIG} 要用對照表,但讀不到 USSIG_MAP=${USSIG_MAP} → ⛔ 不靜默放行,直接停`); process.exit(1); }
    for (const [k, v] of Object.entries(uj.map || {})) usMap.set(k, +v);
    usMin = USSIG_MIN_ENV != null && USSIG_MIN_ENV !== '' ? +USSIG_MIN_ENV : +(uj.min ?? 1);
    if (uj.kind && uj.kind !== usKind) console.log(`⚠️ USSIG=${usKind} 但對照表自稱 kind=${uj.kind}(照樣用,請確認沒拿錯檔)`);
    if (usMap.size < 100) { console.error(`🚨 USSIG 對照表只有 ${usMap.size} 鍵(<100)→ 資料不對,停`); process.exit(1); }
    console.log(`🇺🇸 美股訊號濾網 USSIG=${USSIG}:${usMap.size.toLocaleString()} 鍵 ・門檻 ≥${usMin}`);
}
const usScoreOf = t => { const v = usMap.get(`${t.sym}|${t.inD}`); return v != null ? v : usMap.get(`*|${t.inD}`); };
const usOk = t => {
    if (!USSIG) return true;
    const v = usScoreOf(t);
    if (v == null) { usNoData++; return false; }                 // 那天沒有美股資料(美股假日/窗口前)→ 剔除(⛔ 不可當成通過)
    if (USSIG.startsWith('sham:')) {
        if (usFrac == null) { let on = 0, n = 0; for (const arr of byIn.values()) for (const x of arr) { const w = usScoreOf(x); if (w == null) continue; n++; if (w >= usMin) on++; } usFrac = n ? on / n : 0; console.log(`🎲 USSIG=sham 通過率對齊 USSIG=${usKind}:${(usFrac * 100).toFixed(1)}%(${on}/${n} 筆候選)`); }
        return (_shamHash(`${t.sym}|${t.inD}|us`) % 10000) < usFrac * 10000;   // 安慰劑:跟美股無關、同通過率
    }
    return v >= usMin;
};

// ── ③ Walk-forward 模擬 ────────────────────────────────────────────────
//    第 T 天選股時,型態成績只用「**出場日 < T**」的已完成交易 ⇒ 零前視偏誤。
const byIn = new Map();      // 進場日 → 候選交易
for (const t of allTrades) { if (dIdx.has(t.inD)) (byIn.get(t.inD) || byIn.set(t.inD, []).get(t.inD)).push(t); }
// 🔄 EXIT_SCHED:每一套規則各自一份「進場日 → 候選」(byIn 仍收全部,給 finFrac/valFrac 那類全體統計用)
const byInR = new Map();
if (EXIT_SCHED) for (const t of allTrades) { if (!dIdx.has(t.inD)) continue; let m = byInR.get(t._r); if (!m) byInR.set(t._r, m = new Map()); (m.get(t.inD) || m.set(t.inD, []).get(t.inD)).push(t); }
const _rk = t => t._r ? t._r + '#' : '';   // 不設 EXIT_SCHED 時是空字串 → stat 鍵跟舊版一模一樣
// 📏 RANKBY=shrink 的排序分(stat 鍵 → 同一招的 mkt 鍵:'r#sym|key' → 'r#key')
const _shrOf = (s, m) => (s.sum + SHRINK_K * (m && m.n ? m.sum / m.n : s.sum / s.n)) / (s.n + SHRINK_K);
const byOut = new Map();     // 出場日 → 已完成交易(用來累積成績)
for (const t of allTrades) { if (ALLFIRE && t.seq === 0) continue; if (dIdx.has(t.outD)) (byOut.get(t.outD) || byOut.set(t.outD, []).get(t.outD)).push(t); }   // 🔥 ALLFIRE:成績只算一筆接一筆那幾筆(= App)

// 🔁 V79.4.7 WARMUPS:以下整段每個起點跑一次(⛔ byIn / byOut 上面那幾行只讀、不用重建);單一起點時只跑一次、一個字都不變
const _EQ0 = EQUITY_OUT, _SO0 = process.env.SUMMARY_OUT || '', _TO0 = process.env.TAKEN_OUT || '', _YEAR0 = YEAR, _YOFF0 = YEAR_OFFSET, _WU0 = WARMUP;
const lkCache = new Map();   // ⚡ 名單快取(日索引 → 這一晚的名單),跨起點共用
for (const _R of RUN_LIST) {
const WARMUP = _R.w != null ? _R.w : _WU0;
const YEAR = _R.y != null ? _R.y : _YEAR0, YEAR_OFFSET = _R.y != null ? _R.o : _YOFF0;
if (MULTI) {
    _seed = _SEED0;
    if (_R.y != null) { console.log(`\n🔁 YEARRUNS:${YEAR} 年 +${YEAR_OFFSET}`); ({ from: YR_FROM, to: YR_TO } = _yrRange(YEAR, YEAR_OFFSET)); }
    else { YR_FROM = WARMUP; YR_TO = days.length - 1; console.log(`\n🔁 WARMUPS:起點 ${WARMUP}(${days[WARMUP] || '?'})`); }
}
const _nm = f => !MULTI ? f : f.replace('{W}', WARMUP).replace('{Y}', YEAR).replace('{O}', YEAR_OFFSET);
const EQUITY_OUT = _nm(_EQ0), SUMMARY_OUT = _nm(_SO0), TAKEN_OUT = _nm(_TO0);
const stat = {};             // 「sym|key」→ {n, sum, sq}(⭐ 每檔自己的打法成績;sq = 平方和,GATE=lb 算標準差用)
const symKeys = new Map();   // 🎯 GATE=lb:sym -> 這檔出現過的 stat 鍵(⛔ 不掃整個 stat —— 全市場 5 萬多個鍵)
const lkTop = new Map(), lkDirty = new Set();   // 🧾 LISTK:每檔過門檻的前 LB_TOP 招(只在成績有變的那幾檔重算)
const lkStat = { days: 0, slots: 0, hit: 0, hitDays: 0, unk: 0, inexact: 0, blk: 0 }, szStat = { nights: 0, pool: 0, kept: 0, blk: 0, na: 0 }; listBlk = 0; dgBlk = 0; dgCand = 0; bmDays = 0; bmCand = 0; bmHalf = 0; bmSell = 0; pnDays = 0; pnN = 0; pnLock = 0; pnStuck = 0; pnU = 0;   // 🧾 名單幾格、名單上當天觸發幾檔、有觸發的天數(unk / inexact = LIST_TRIG 沒判過的筆數 / 可能不準的晚數)
const mkt = {};              // key → {n, sum}(全市場該型態,當第二層門檻)
// 📏 RANKBY=shrink / mean 的名單排序分(stat / mkt 是每個起點各一份 → 定義在迴圈裡)
const _shrK = k => { const p = k.indexOf('|'), h = k.indexOf('#'); return _shrOf(stat[k], mkt[(h >= 0 && h < p ? k.slice(0, h + 1) : '') + k.slice(p + 1)]); };
const _lkV = (k, v) => RANKBY === 'mean' ? stat[k].sum / stat[k].n : RANKBY === 'shrink' ? _shrK(k) : v;   // LISTK 名單的排序分
const swBkt = [];            // 🪟 STATS_WIN:進場日索引 → [stat 鍵, mkt 鍵, ret, …](掉出視窗時照這份扣回去)
let swPtr = 0, swOut = 0;    // 🪟 下一個要檢查的進場日索引 / 已經扣回幾筆
if (STATS_WIN || STATS_FROM) console.log(`🪟 每檔打法成績只算${STATS_WIN ? `進場日在最近 ${STATS_WIN} 個交易日內` : ''}${STATS_WIN && STATS_FROM ? '、而且' : ''}${STATS_FROM ? ` ${STATS_FROM} 以後進場` : ''}的交易`);
else if (days.length > 1200) console.log(`⚠️ 每檔打法成績會用到最多 ${days.length} 個交易日的歷史(App 的 K 線最多 1,200 根)→ 要對齊 App 請設 STATS_WIN=1200`);
const taken = [];            // 實際成交的交易
const openCnt = [];          // 每天同時持有幾筆
let live = [];               // 目前持有
let addCnt = 0;              // 📈 加碼成交筆數(⛔ 一定要報 —— 0 筆代表這個變體根本沒生效)
let skipped = 0;             // 💰 因為錢不夠而錯過的次數(⛔ 一定要報 —— 不然等於假設無限資金)
let rotN = 0;                // 🔁 ROTATE 換掉幾筆
const _pxc = new Map();
const pxAt = (sym, d) => { if (!_pxc.has(sym)) { const b = loadPx(DATA, sym); _pxc.set(sym, b ? new Map(b.map(x => [x.d, x.c])) : null); } const m = _pxc.get(sym); return m ? (m.get(String(d).replace(/\//g, '-')) || 0) : 0; };
let cash = CAPITAL;          // 現金
let parkSh = 0, parkBasis = 0, parkPnL = 0, parkBuy = 0, parkSell = 0, parkDays = 0, parkShort = 0;   // 🔀 停泊部位(parkShort = 現金 + 0050 湊不到一筆、⛔ 賣的次數)
const parkLog = [];   // 🔀 每一段停泊 {in,out,basis,pnl} —— ⛔ 一定要留,否則停泊那條腿做不了穩健性檢定
let parkInD = null;
let hrN = 0;   // 💵 HALFREL:先賣那一半提早回來幾筆
// 📉 DIP 這個起點的狀態:手上的批、昨天收盤的總市值、統計
let dipOpen = [], dipEqPrev = CAPITAL; const dipSt = { seen: 0, bought: 0, skipBear: 0, skipFull: 0, noMoney: 0, pnl: 0, sold50: 0 }; dgHalf = 0; dgReb = 0;
const dipVal = d => { let v = 0; for (const o of dipOpen) { const r = o.B.m.get(d); if (r > 0) o.last = r; v += o.amt * (1 - DIP_CFG.cost / 200) * (o.last || 1); } return v; };
// 📉 DIP:① 今天是某一批的買進日 → 開盤買(錢 = 昨天收盤總市值 × w × 買得到的比例;先用現金、不夠賣 0050 的開盤價)② 今天是賣出日 → 收盤賣,錢回來
const dipDay = (i, d) => {
    const B = DIP_BY_B.get(d);
    if (B && dipEqPrev != null) {
        dipSt.seen++;
        const busy = dipOpen.filter(o => o.B.s > B.t).length;
        if (BEAR_MODE && B.bear) dipSt.skipBear++;
        else if (busy >= DIP_CFG.maxB) dipSt.skipFull++;
        else if (!(B.f > 0)) dipSt.noMoney++;
        else {
            let want = dipEqPrev * DIP_CFG.w * B.f;
            if (cash < want && parkSh > 0 && parkOf) {
                const po = (parkOpenOf && parkOpenOf(i)) || parkOf(i - 1) || parkOf(i);
                if (po > 0) {
                    const pps = po * (1 - PARK_COST / 200), sh = Math.min(parkSh, (want - cash) / pps), pro = sh * pps, bp = parkBasis * sh / parkSh;
                    parkPnL += pro - bp; parkBasis -= bp; parkSh -= sh; cash += pro; parkSell++; dipSt.sold50++;
                    if (parkSh < 1e-9) { parkSh = 0; parkBasis = 0; }
                }
            }
            const amt = Math.min(want, cash);
            if (amt > 1) { cash -= amt; dipOpen.push({ B, amt, last: 1 }); dipSt.bought++; } else dipSt.noMoney++;
        }
    }
    const due = dipOpen.filter(o => o.B.s <= d);
    if (due.length) {
        for (const o of due) { const r = o.B.m.get(d) || o.B.m.get(o.B.s) || o.last || 1; const pro = o.amt * (1 - DIP_CFG.cost / 200) * r * (1 - DIP_CFG.cost / 200); cash += pro; dipSt.pnl += pro - o.amt; }
        dipOpen = dipOpen.filter(o => o.B.s > d);
    }
};
// 💵 HALFREL:先賣的那一半今天收盤賣掉 → 錢回來(剩下那一半繼續抱)
const hrDay = i => {
    for (const x of live) {
        if (x._hi != null && !x._hp && x._hi <= i && outIdx(x) > i) {
            const a0 = x._amt || LOT, h = a0 / 2;
            cash += h + h * (x.hr - COST) / 100; realized += h * (x.hr - COST) / 100;
            x._hp = 1; x._amt0 = a0; x._amt = h; hrN++;
        }
    }
};
let realized = 0;            // 已實現損益
// 📐 V77.5.9 volpar:之前幾天候選的 ATR%(參考中位數)+ 已算過的倍數(volsham 從這裡抽)
const vpHist = [], vpK = []; let vpN = 0, vpSum = 0;
const equity = [];           // 逐日權益(算最大回撤)
// 📈 EQUITY_OUT 逐日市值淨值(⛔ 跟上面的 equity 分開:那條刻意用成本計、只在交易點跳動,mdd 沿用它 → 不設時一字不變)
//   每一天(含被 regime/bear60/otc/CAL 擋掉不開新倉的日子)都要推一筆 —— 缺天的曲線做不了 Core/Satellite 再平衡
const eqRows = [];
const _lastPx = new Map();
const pushEq = (i, d) => {
    if (!EQUITY_OUT) return;
    let mv = 0, cost = 0;
    for (const x of live) {
        const a0 = x._amt || LOT; cost += a0;
        let px = pxAt(x.sym, d);
        if (px > 0) _lastPx.set(x.sym, px); else px = _lastPx.get(x.sym) || 0;   // 那天沒價(停牌)→ 沿用最近一次;第一天就沒有 → 用成本
        mv += px > 0 && x.entry > 0 ? a0 * px / x.entry : a0;
    }
    const park = (PARK && parkOf) ? parkSh * (parkOf(i) || 0) : 0;
    eqRows.push({ d, cash: Math.round(cash), park: Math.round(park), mv: Math.round(mv), cost: Math.round(cost), n: live.length, ...(DIP_CFG ? { dip: Math.round(dipVal(d)) } : {}) });
};
// 📉 DIP 用:今天收盤的總市值(現金 + 0050 + 持股市價 + 撿便宜袋)—— 明天開盤那一批照這個數的 w 成買
const _dipPx = new Map();
const dipEquity = (i, d) => {
    let mv = 0;
    for (const x of live) { const a0 = x._amt || LOT; let px = pxAt(x.sym, d); if (px > 0) _dipPx.set(x.sym, px); else px = _dipPx.get(x.sym) || 0; mv += px > 0 && x.entry > 0 ? a0 * px / x.entry : a0; }
    return cash + ((PARK && parkOf) ? parkSh * (parkOf(i) || 0) : 0) + mv + dipVal(d);
};
for (let i = 0; i < days.length; i++) {
    const d = days[i];
    // 😱 PANIC_SELL:今天開盤賣掉(大跌隔天把手上全部標成要賣;那天鎖跌停 / 停牌的留到明天開盤再試)
    if (PANIC_DAYS) {
        if (PANIC_DAYS.has(d) && live.length) { pnDays++; for (const x of live) x._pp = 1; }
        const _sold = new Set();
        for (const x of live) {
            if (!x._pp) continue;
            const f = panicFill(x, ohlcAt(x.sym, d), d);
            if (f.why === 'stuck') { pnStuck++; continue; }
            if (f.why === 'lock') { pnLock++; continue; }
            const { r, dv } = f, a0 = x._amt || LOT;
            cash += a0 + a0 * (r + dv - COST) / 100; realized += a0 * (r - COST) / 100;
            x._pan = { ret: r, dv, d, u: (r + dv) - (x.ret + (x.dv || 0)) };   // ⛔ 不改 x.ret(選股門檻的歷史成績)
            pnN++; pnU += x._pan.u; _sold.add(x);
        }
        if (_sold.size) live = live.filter(x => !_sold.has(x));
    }
    if (DIP_CFG && i >= YR_FROM) dipDay(i, d);   // 📉 撿便宜:開盤買 / 收盤賣(函式在上面,⛔ 展開在這裡)
    if (HALFREL) hrDay(i);                         // 💵 先賣的那一半今天收盤錢回來
    // 今天到期的先出場 → 錢回來
    for (const x of live.filter(x => outIdx(x) <= i)) {
        if (HALFREL && x._hp) {   // 💵 剩下那一半:整筆 ret = 兩半平均 → 這一半 = 2 × ret − hr;股利照整筆(合計跟不設 HALFREL 一樣,只差前一半提早回來)
            const a1 = x._amt0, h = a1 / 2, rr = 2 * x.ret - x.hr;
            cash += h + (h * (rr - COST) + a1 * (x.dv || 0)) / 100; realized += h * (rr - COST) / 100;
            x._amt = a1; x._hp = 0;
            continue;
        }
        // 💰 用**這一筆自己的投入金額**還原(等權時 _amt 就等於 LOT,結果與舊版完全相同)
        const a0 = x._amt || LOT;
        cash += a0 + a0 * (x.ret + (x.dv || 0) - COST) / 100;
        realized += a0 * (x.ret - COST) / 100;
    }
    live = live.filter(x => outIdx(x) > i);
    // (a) 先把「今天之前已出場」的交易計入成績(⛔ 今天出場的還不能用 —— 那是今天才知道的)
    if (i > 0) for (const t of (byOut.get(days[i - 1]) || [])) {
        if (STATS_FROM && !(t.inD >= STATS_FROM)) continue;              // 🪟 這一天以前進場的不算
        const swI = STATS_WIN ? calIdx(t.inD) : -1;
        if (STATS_WIN && swI < i - STATS_WIN) continue;                   // 🪟 進場日已經掉出視窗
        const kS = `${_rk(t)}${t.sym}|${t.key}`, kM = _rk(t) + t.key;
        const s = (stat[kS] ||= { n: 0, sum: 0, sq: 0 });
        s.n++; s.sum += t.ret; s.sq += t.ret * t.ret;
        if (LB_TOP && s.n === 1) (symKeys.get(t.sym) || symKeys.set(t.sym, new Set()).get(t.sym)).add(kS);   // 🎯 GATE=lb:這檔有哪些招(一檔前 LB_TOP 招用)
        if (LISTK) lkDirty.add(t.sym);
        const m = (mkt[kM] ||= { n: 0, sum: 0 });
        m.n++; m.sum += t.ret;
        if (STATS_WIN) (swBkt[swI] ||= []).push(kS, kM, t.ret);
    }
    // 🪟 STATS_WIN:進場日掉出「最近 N 個交易日」的交易,從成績裡扣回去(n 歸零時 sum 直接設 0,⛔ 不留浮點殘差)
    if (STATS_WIN) for (; swPtr < i - STATS_WIN; swPtr++) {
        const b = swBkt[swPtr]; if (!b) continue;
        for (let q = 0; q < b.length; q += 3) {
            const s = stat[b[q]], m = mkt[b[q + 1]];
            s.n--; s.sum = s.n ? s.sum - b[q + 2] : 0;
            s.sq = s.n ? s.sq - b[q + 2] * b[q + 2] : 0;
            if (LISTK) lkDirty.add(b[q].slice(0, b[q].indexOf('|')));
            m.n--; m.sum = m.n ? m.sum - b[q + 2] : 0;
        }
        swOut += b.length / 3; swBkt[swPtr] = null;
    }
    if (i < YR_FROM) continue;
    // 📅 逐年模式:過了那一年就不再開新倉,只讓手上的部位照規則出場;全部出清就結束
    // 🧯 V81.0.0 逐年模式 + 停 0050:那一年最後一天收盤就把 0050 結清(⛔ 以前留到整份資料最後一天才結 → 那一年的停泊損益把之後幾年 0050 的漲跌都算進去;
    //   年底之後淨值也少算 0050 那一塊 → 中途最多賠錯成 −58~−88%)。沒停 0050 / 不是逐年模式一個字都不變
    if (YEAR && i > YR_TO && PARK && parkOf && parkSh > 0) {
        const _v = parkSh * (parkOf(YR_TO) || 0) * (1 - PARK_COST / 200);
        parkPnL += _v - parkBasis; parkLog.push({ in: parkInD, out: days[YR_TO], basis: parkBasis, pnl: _v - parkBasis }); cash += _v; parkSh = 0; parkBasis = 0; parkSell++;
    }
    if (YEAR && i > YR_TO) { if (!live.length) break; openCnt.push(live.length); equity.push(cash + live.reduce((a2, x) => a2 + (x._amt || LOT), 0)); pushEq(i, d); continue; }
    // (b) 今天觸發的候選,依「當下已知的期望值」排序
    //   ⭐ 兩層門檻(缺一不可):
    //     ① **這一檔**在**這個型態**上,到昨天為止扣成本後仍是賺的(= App 說「這檔適合這招」)
    //     ② 全市場該型態樣本夠(⛔ 擋掉「這檔剛好打中 4 次」的假強)
    //   排序用**這檔自己**的期望值 —— 這才是「每個個股最好的打法」。
    // 🏛️ 大盤環境濾網:大盤自己都在月線之下就整天不進場(⛔ 個股再強也不做)
    if (FILTER.includes('regime') && !regimeOk(i)) { pushEq(i, d); continue; }
    if (FILTER.includes('bear60') && !notBear60(i)) { pushEq(i, d); continue; }
    // 🔀 停泊策略(PARK):空頭日把閒置現金放進 0050、轉非空頭就全部賣掉
    if (PARK && PARK !== 'idle') {
        const _bear = !notBear60(i);
        const _px = parkOf ? parkOf(i) : null;
        if (parkOf && _px > 0) {
            if (_bear && cash > 0) { if (!parkSh) parkInD = days[i]; parkBasis += cash; parkSh += cash * (1 - PARK_COST / 200) / _px; parkBuy++; cash = 0; }
            else if (!_bear && parkSh > 0) { const _v = parkSh * _px * (1 - PARK_COST / 200); parkPnL += _v - parkBasis; parkLog.push({ in: parkInD, out: days[i], basis: parkBasis, pnl: _v - parkBasis }); cash += _v; parkSh = 0; parkBasis = 0; parkSell++; }
        }
        if (_bear) {
            parkDays++;
            openCnt.push(live.length);
            equity.push(cash + parkSh * (_px || 0) + live.reduce((a2, x) => a2 + (x._amt || LOT), 0));
            pushEq(i, d);
            continue;   // ⛔ 空頭日不開新倉(這就是「切換」本身)
        }
    }
    // 🏪 otcflat = 櫃買盤整那天不進場(避雷)・otcbull = 只在櫃買多頭進場
    //   ⚠️ 沒有櫃買資料的日子(2026-07-17 之後)一律放行 —— ⛔ 缺資料不可當成條件成立
    if (otcReg) {
        const _r = otcReg.get(days[i]);
        if (_r) {
            if (FILTER.includes('otcflat') && _r === 'flat') { pushEq(i, d); continue; }
            if (FILTER.includes('otcbull') && _r !== 'bull') { pushEq(i, d); continue; }
        }
    }
    // 📅 行事曆濾網:這一天不准開新倉(既有部位照原規則出場,⛔ 不受影響)
    // 🧯 V81.0.0 擋掉不開新倉的日子,淨值也要算停在 0050 那一塊(同 L2118;沒停 0050 時 + 0 = 一個字都不變)
    if (EQ_BLOCK && EQ_BLOCK.has(d)) { eqBlk++; openCnt.push(live.length); equity.push(cash + (PARK && parkOf ? parkSh * (parkOf(i) || 0) : 0) + live.reduce((a2, x) => a2 + (x._amt || LOT), 0)); pushEq(i, d); continue; }
    if (CAL.length && !calOk(d, i)) { openCnt.push(live.length); equity.push(cash + (PARK && parkOf ? parkSh * (parkOf(i) || 0) : 0) + live.reduce((a2, x) => a2 + (x._amt || LOT), 0)); pushEq(i, d); continue; }
    const todays = (EXIT_SCHED ? (byInR.get(schedRuleOf(d)) || new Map()).get(d) : byIn.get(d)) || [];
    // 🤝 同一檔今天有幾招同時觸發(共振)
    const hitCnt = {};
    for (const t of todays) hitCnt[t.sym] = (hitCnt[t.sym] || 0) + 1;
    // GATE=stock:這檔到昨天為止「任何一招」的成績(⛔ 不看今天觸發的是哪一招)
    const stockBest = GATE === 'stock' ? (sym => { let b = null; for (const k in stat) { if (k.startsWith(sym + '|')) { const s2 = stat[k]; if (s2.n >= MIN_N) { const v = s2.sum / s2.n; if (b === null || v > b.v) b = { n: s2.n, v }; } } } return b; }) : null;
    // 其餘濾網(兩種門檻共用同一份,⛔ 不各寫一份;評估順序跟以前一樣 → 不設 GATE=lb 時逐位相同)
    const restOk = x => (MIN_MKT_N === 0 || (x.m && x.m.n >= MIN_MKT_N))
                  && (!FILTER.includes('liq') || (x.t.amt || 0) >= LIQ)
                  && (!FILTER.includes('conf') || (hitCnt[x.t.sym] || 0) >= CONF)
                  && indCycOk(x.t.sym, d)
                  && selfOk(x.t) && sigOk(x.t) && turnOk(x.t) && finOk(x.t) && valOk(x.t) && accrOk(x.t) && emOk(x.t) && usOk(x.t) && poolOk(x.t) && rkShamOk(x.t)
                  && (!NOLOCK || nolockOk(x.t))
                  && (!LISTOK_ON || listOk(x.t.sym, i) || (listBlk++, false));
    // 🎯 GATE=lb:這檔「過門檻的招」照下界排前 LB_TOP 名(一天一檔算一次;同分照鍵名排 → 固定)
    const lbTop = GATE === 'lb' ? new Map() : null;
    const topOk = (sym, kS) => {
        let S = lbTop.get(sym);
        if (!S) {
            const arr = [];
            for (const k of (symKeys.get(sym) || [])) { const s2 = stat[k]; if (s2.n >= MIN_N) { const v = lbOf(s2.n, s2.sum, s2.sq, LB_Z); if (v - COST > 0) arr.push([k, v]); } }
            arr.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            lbTop.set(sym, S = new Set(arr.slice(0, LB_TOP).map(x => x[0])));
        }
        return S.has(kS);
    };
    // 🧾 LISTK:昨天晚上排好的名單(前 K 檔)→ 今天只有名單上那一招觸發才算候選
    let lkRank = null;
    // ⚡ V79.4.8 名單跟起點無關(成績 / 🧬 / 昨天觸發 / LIST_TRIG 都一樣)→ WARMUPS 一次跑多個起點時,同一天的名單算一次就重複用
    //   ⛔ RANKBY=rand 不重複用(亂數順序跟著路徑走);沒算過的那天照常算(lkDirty 沒清掉 → lkTop 一定是新的)
    const _lkC = (LISTK && MULTI && RANKBY !== 'rand') ? lkCache.get(i) : null;
    if (_lkC) { lkRank = _lkC.rank; lkStat.days++; lkStat.slots += _lkC.slots; lkStat.unk += _lkC.unk; lkStat.blk += _lkC.blk || 0; if (_lkC.inexact) lkStat.inexact++; }
    else if (LISTK) {
        const _unk0 = lkStat.unk, _inx0 = lkStat.inexact, _blk0 = lkStat.blk;
        for (const sym of lkDirty) {
            const arr = [];
            for (const k of (symKeys.get(sym) || [])) { const s2 = stat[k]; if (s2.n >= MIN_N) { const v = lbOf(s2.n, s2.sum, s2.sq, LB_Z); const m2 = mkt[k.slice(k.indexOf('|') + 1)]; if (v - COST > 0 && (MIN_MKT_N === 0 || (m2 && m2.n >= MIN_MKT_N))) arr.push([k, v]); } }
            arr.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            if (arr.length) lkTop.set(sym, arr.slice(0, LB_TOP)); else lkTop.delete(sym);
        }
        lkDirty.clear();
        const prevD = i > 0 ? days[i - 1] : null;
        const fired = new Set();
        if (LIST_FIRED && prevD) for (const t of (byIn.get(prevD) || [])) fired.add(`${_rk(t)}${t.sym}|${t.key}`);
        const ent = [], dumpEnt = (LIST_DUMP && prevD) ? [] : null;
        // 🧬 V82.2.8 SIZE:這一晚的候選池 = lkTop 裡通過 🧬 的(跟下面迴圈同一個判斷),照 60 日平均成交金額用當晚中位數切
        let sizeIn = null;
        if (SIZE) {
            sizeIn = new Set();
            if (prevD) {
                const pool = [];
                for (const sym of lkTop.keys()) {
                    if (LIST_SELF && !selfOk({ sym, inD: prevD })) continue;
                    const a = selfFeat.get(sym)?.get(prevD)?.a60;
                    if (a == null || !Number.isFinite(a)) { szStat.na++; continue; }
                    pool.push([sym, a]);
                }
                if (pool.length) {
                    const v = pool.map(x => x[1]).sort((x, y) => x - y), h = v.length >> 1, med = v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
                    for (const [sym, a] of pool) if (SIZE === 'big' ? a >= med : SIZE === 'small' ? a < med : (_shamHash(`${sym}|${prevD}|size`) % 2) === 0) sizeIn.add(sym);
                }
                szStat.nights++; szStat.pool += pool.length; szStat.kept += sizeIn.size;
            }
        }
        let umax = -Infinity;   // 🎯 LIST_TRIG:list_trig 沒判過的那幾筆裡排序值最高的(比名單最後一名高 = 這一晚可能不準)
        for (const [sym, arr] of lkTop) {
            if (LIST_SELF && !(prevD && selfOk({ sym, inD: prevD }))) continue;
            if (sizeIn && !sizeIn.has(sym)) { szStat.blk++; continue; }   // 🧬 V82.2.8 不在這一半 → ⛔ 佔名額,下一檔遞補
            if (LISTOK_ON && !listOk(sym, i)) { lkStat.blk++; continue; }   // 🏭📞 V79.8.2 被擋的⛔ 佔名額,下一檔遞補
            let rem = LIST_FIRED ? arr.filter(([k]) => !fired.has(k)) : arr;
            if (dumpEnt) for (const [k, v] of rem) dumpEnt.push([k, v, sym]);
            if (TRIGM) rem = rem.filter(([k, v]) => {
                const t = TRIGM.get(`${prevD}|${k}`);
                if (t === undefined) { lkStat.unk++; const rv = _lkV(k, v); if (rv > umax) umax = rv; return false; }
                return t === 1 || (t === 2 && LIST_LOOSE);
            });
            if (LIST_BEST) rem = rem.slice(0, 1);
            for (const [k, v] of rem) ent.push([k, _lkV(k, v), sym]);
        }
        if (dumpEnt) {
            dumpEnt.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            fs.appendFileSync(LIST_DUMP, JSON.stringify({ d, n: prevD, e: dumpEnt.slice(0, LIST_DUMP_N).map(([k, v, sym]) => [sym, k.slice(k.indexOf('|') + 1), +v.toFixed(6)]) }) + '\n');
        }
        if (RANKBY === 'rand') { ent.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); for (let k = ent.length - 1; k > 0; k--) { const j = Math.floor(_rnd() * (k + 1)); [ent[k], ent[j]] = [ent[j], ent[k]]; } }
        else ent.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        lkRank = new Map(); const _syms = new Set();
        let _lastV = Infinity;
        for (const [k, v, sym] of ent) { if (!_syms.has(sym)) { if (_syms.size >= LISTK) break; _syms.add(sym); } lkRank.set(k, lkRank.size); _lastV = v; }
        if (TRIGM && umax > -Infinity && (_syms.size < LISTK || umax > _lastV)) lkStat.inexact++;
        lkStat.days++; lkStat.slots += _syms.size;
        if (MULTI && RANKBY !== 'rand') lkCache.set(i, { rank: lkRank, slots: _syms.size, unk: lkStat.unk - _unk0, inexact: lkStat.inexact > _inx0, blk: lkStat.blk - _blk0 });
    }
    const cand = GATE === 'ext'
        // 📈 V79.8.2 外部清單:⛔ 不看歷史成績(App 的 📈 也不看)→ 照排序分(訊號的 xr)→ 成交額 → 代號
        ? todays.map(t => ({ t, s: null, m: null })).filter(x => restOk({ ...x, m: { n: Infinity } }))
            .sort((a, b) => ((b.t.xs || 0) - (a.t.xs || 0)) || ((b.t.xa || 0) - (a.t.xa || 0)) || (a.t.sym < b.t.sym ? -1 : a.t.sym > b.t.sym ? 1 : 0))
        : GATE === 'lb'
        ? todays
            .map(t => { const kS = `${_rk(t)}${t.sym}|${t.key}`, s = stat[kS]; return { t, s, kS, v: s ? lbOf(s.n, s.sum, s.sq, LB_Z) : NaN, m: mkt[_rk(t) + t.key] }; })
            .filter(x => x.s && x.s.n >= MIN_N && x.v - COST > 0 && restOk(x) && topOk(x.t.sym, x.kS) && (!lkRank || lkRank.has(x.kS)))
            .sort(lkRank ? ((a, b) => lkRank.get(a.kS) - lkRank.get(b.kS)) : ((a, b) => b.v - a.v))
        : todays
        .map(t => ({ t, s: (GATE === 'stock' ? (b => b ? { n: b.n, sum: b.v * b.n } : null)(stockBest(t.sym)) : stat[`${_rk(t)}${t.sym}|${t.key}`]), m: mkt[_rk(t) + t.key] }))
        .filter(x => x.s && x.s.n >= MIN_N && (x.s.sum / x.s.n) - COST > 0 && restOk(x))
        .sort((a, b) => (b.s.sum / b.s.n) - (a.s.sum / a.s.n));
    if (lkRank) { const _h = new Set(cand.map(x => x.t.sym)).size; lkStat.hit += _h; if (_h) lkStat.hitDays++; }
    else if (RANKBY === 'rand') { for (let k = cand.length - 1; k > 0; k--) { const j = Math.floor(_rnd() * (k + 1)); [cand[k], cand[j]] = [cand[j], cand[k]]; } }
    else if (RANKBY === 'mkt') cand.sort((a, b) => (b.m.sum / b.m.n) - (a.m.sum / a.m.n));
    else if (RANKBY === 'mean') cand.sort((a, b) => (b.s.sum / b.s.n) - (a.s.sum / a.s.n));
    else if (RANKBY === 'shrink') cand.sort((a, b) => _shrOf(b.s, b.m) - _shrOf(a.s, a.m));
    else if (RANKBY === 'amt') cand.sort((a, b) => (+b.t.amt || 0) - (+a.t.amt || 0));
    else if (RANKBY === 'vol' || RANKBY === 'pos') { const _k = RANKBY === 'vol' ? 'vol' : 'rank', _f = x => { const f = selfFeat.get(x.t.sym)?.get(x.t.inD); return f && f[_k] != null ? f[_k] : -Infinity; }; cand.sort((a, b) => _f(b) - _f(a)); }
    else if (RANKBY === 'mom10') { const _m = x => { const f = selfFeat.get(x.t.sym)?.get(x.t.inD); return f && f.m10 != null ? f.m10 : -Infinity; }; cand.sort((a, b) => _m(b) - _m(a)); }
    // ⏱️ EOD_DUMP:今天的尾盤候選(已照排序)+ 指定那幾檔今天所有過門檻的招(⛔ 不管有沒有觸發)
    if (EOD_DUMP) {
        const row = { d, c: cand.map(x => [x.t.sym, x.t.key, +(+(x.v ?? (x.s.sum / x.s.n))).toFixed(4), x.s.n]) };
        const _set = EOD_SYMS ? (EOD_SYMS instanceof Set ? EOD_SYMS : EOD_SYMS.get(d.slice(0, 7))) : null;
        if (_set) {
            const q = [];
            for (const sym of _set) for (const k of (symKeys.get(sym) || [])) {
                const s2 = stat[k]; if (!(s2 && s2.n >= MIN_N)) continue;
                const v = lbOf(s2.n, s2.sum, s2.sq, LB_Z);
                if (v - COST > 0) q.push([sym, k.slice(k.indexOf('|') + 1), +v.toFixed(4), s2.n]);
            }
            row.q = q;
        }
        fs.appendFileSync(EOD_DUMP, JSON.stringify(row) + '\n');
    }
    // 🚦 DAYGATE:這天不開新倉 —— 名單照排(上面已算)、手上的照出場、🅿️ 收盤照停 0050(⛔ 不 continue,停車那段要跑到)
    //   🌡️ V82.8.2 DAYGATE_MODE=half / parkhalf 那幾天照買(金額在買進迴圈裡減半);block / cash 才清空候選(test_daygate ⓑs2 釘這一行:只清候選、⛔ continue)
    const dgToday = !!(DG_BLOCK && DG_BLOCK.has(d)); if (dgToday) { dgBlk++; if (cand.length) dgCand += new Set(cand.map(x => x.t.sym)).size; if (DAYGATE_MODE === 'block' || DAYGATE_MODE === 'cash') cand.length = 0; }
    // 🐻 BEAR_MODE:空頭那天(skip / cash)同樣只是不買
    const bearToday = BEAR_MODE ? (BEAR_LAG ? (i > 0 && !notBear60(i - 1)) : !notBear60(i)) : false;
    if (bearToday) { bmDays++; if (BEAR_MODE !== 'half') { if (cand.length) bmCand += new Set(cand.map(x => x.t.sym)).size; cand.length = 0; } }
    const seen = new Set(live.map(x => x.sym));
    let picked = 0;
    // 📐 參考 ATR% = 今天以前最近 VP_REF 筆候選的中位數(⛔ 今天的候選在迴圈後才放進去)
    let vpRef = null;
    if ((SIZING === 'volpar' || SIZING === 'volsham') && vpHist.length >= 50) {
        const sv = vpHist.slice(-VP_REF).sort((a, b) => a - b); vpRef = sv[sv.length >> 1];
    }
    for (const { t } of cand) {
        if (picked >= PICKS_PER_DAY) break;
        // 📈 加碼:ADD=off 時維持原本「同一檔不重複開倉」
        if (seen.has(t.sym)) {
            if (ADD === 'off') continue;
            const mine = live.filter(x => x.sym === t.sym);
            if (mine.length >= ADD_MAX) continue;
            if (mine.some(x => x._d === d)) continue;          // ⛔ 同一天不重複加(那是共振不是加碼)
            if (ADD === 'pyr') {
                // 金字塔:只往上加 —— 新訊號的進場價要高過**既有最高那筆**的成本 ×(1+ADD_UP%)
                const hi = Math.max(...mine.map(x => +x.entry || 0));
                if (!(hi > 0) || !(+t.entry > hi * (1 + ADD_UP / 100))) continue;
            }
            addCnt++;
        }
        // 💰 這一筆要投入多少?
        //   equal = 固定 LOT(前面所有結果都是這個)
        //   risk  = **App 實際給使用者的算法**:單筆最多虧帳戶 RISK_PCT%,
        //           張數 = 風險金額 ÷(每股風險 × 1000),再套單檔上限 POS_CAP_PCT% 帳戶
        //   ⛔ 這裡一定要用交易自己的 entry/stop,別在外面重算(基準會不一致)
        let amt = LOT;
        if (SCALE) {
            let k = 1;
            const x = dd60(i - 1), b3 = yBr(i);
            if (SCALE === 'dd60' || SCALE === 'both') {
                if (x != null) k *= x > 5 ? 1.5 : x < 1 ? 0.7 : 1;
            }
            if (SCALE === 'flr' || SCALE === 'both') {
                if (b3) k *= (b3.flr || 0) < 50 ? 0.5 : 1;
            }
            amt = Math.round(LOT * k);
        }
        if (BEAR_MODE === 'half' && bearToday) { amt = Math.round(amt / 2); bmHalf++; }
        if (dgToday && (DAYGATE_MODE === 'half' || DAYGATE_MODE === 'parkhalf')) { amt = Math.round(amt / 2); dgHalf++; }
        if (SIZING === 'risk') {
            const per = (+t.entry || 0) - (+t.stop || 0);
            if (!(per > 0) || !(+t.entry > 0)) { continue; }
            let lots = Math.floor((CAPITAL * RISK_PCT / 100) / (per * 1000));
            lots = Math.min(lots, Math.floor(CAPITAL * POS_CAP_PCT / 100 / (t.entry * 1000)));
            if (lots <= 0) { continue; }          // 停損太寬 → App 也會顯「算出來 0 張」
            amt = lots * 1000 * t.entry;
        }
        if (SIZING === 'volpar' || SIZING === 'volsham') {
            if (t.ap == null) { console.error('🚨 SIZING=volpar 需要交易的 ATR%(ap)—— 舊的 TRADES_CACHE 沒有這欄,拿掉快取重跑'); process.exit(1); }
            let k = 1;
            if (vpRef != null && t.ap > 0) {
                k = Math.max(VP_LO, Math.min(VP_HI, vpRef / t.ap));
                vpK.push(k);
                if (SIZING === 'volsham') k = vpK[Math.floor(_rnd() * vpK.length)];   // ⛔ 跟這檔的 ATR 無關
            }
            amt = Math.round(LOT * k);
        }
        if (VOLCAP > 0) {
            const lim = (+t.amt || 0) * 1e8 * VOLCAP / 100;
            if (amt > lim) {
                vcHit++;
                if (VOLCAP_MODE === 'skip' || lim < LOT * 0.1) { vcSkip++; continue; }
                amt = Math.floor(lim); vcCut++;
            }
        }
        // 🅿️ PARK=idle:現金不夠就先賣掉需要的那部分 0050(⛔ 不賣超過需要的)
        //   🧯 V80.2.2:現金 + 0050 加起來還湊不到這一筆 → ⛔ 賣(以前照賣 → 買不了 → 收盤又停回 0050 → 每天來回 PARK_COST,
        //      賠到剩不到一筆的路徑一路磨到 0;LAB method park-churn)。ROTATE 照舊先賣(後面還會再賣最弱那檔湊)
        if (PARK === 'idle' && cash < amt && parkSh > 0 && parkOf && parkOf(i) > 0) {
            const _pps = parkOf(i) * (1 - PARK_COST / 200), _need = amt - cash;
            if (ROTATE || parkSh * _pps >= _need - 1e-6) {
                const _sh = Math.min(parkSh, _need / _pps), _pro = _sh * _pps, _bp = parkBasis * _sh / parkSh;
                parkPnL += _pro - _bp; parkBasis -= _bp; parkSh -= _sh; cash += _pro; parkSell++;
                if (parkSh < 1e-9) { parkSh = 0; parkBasis = 0; }
            } else parkShort++;
        }
        // ⛔ 錢不夠就買不了 —— 這條一定要有,不然等於假設無限資金(那個報酬率是假的)
        // 🔁 ROTATE:錢不夠 → 賣掉手上最弱的一檔(今天收盤)再買
        if (ROTATE && cash < amt) {
            const el = live.filter(x => x._i != null && i - x._i >= ROT_MIN && outIdx(x) > i && pxAt(x.sym, d) > 0);
            let vic = null;
            if (el.length) {
                const u = x => pxAt(x.sym, d) / x.entry - 1;
                if (ROTATE === 'sham') vic = el[Math.floor(_rnd() * el.length)];
                else if (ROTATE === 'shamlose') { const ls = el.filter(x => u(x) < 0); vic = ls.length ? ls[Math.floor(_rnd() * ls.length)] : null; }
                else { vic = el.reduce((a, b) => (u(b) < u(a) ? b : a)); if (ROTATE === 'lose' && !(u(vic) < 0)) vic = null; }
            }
            if (vic) {
                const r = (pxAt(vic.sym, d) / vic.entry - 1) * 100;
                const dvr = (vic._dvEv || []).filter(([D]) => D <= d).reduce((a, [, per]) => a + per, 0) / vic.entry * 100;
                const a0 = vic._amt || LOT;
                cash += a0 + a0 * (r + dvr - COST) / 100; realized += a0 * (r - COST) / 100;
                vic._rot = { ret: r, dv: dvr, d, u: r - vic.ret };   // ⛔ 不改 vic.ret(那是選股門檻的歷史成績,改了會汙染 stat)
                live = live.filter(x => x !== vic); seen.delete(vic.sym); rotN++;
            }
        }
        if (cash < (PARK === 'idle' ? amt - 1e-6 : amt)) { skipped++; continue; }   // ⛔ 沒開 idle 時一個字都不變
        seen.add(t.sym); cash -= amt;
        t._amt = amt;
        t._d = d; t._i = i;   // 📤 TAKEN_OUT 用:記下實際成交那天(⛔ 事後才標環境會對不上)
        if (HALFREL) { t._hp = 0; t._hi = t.hd ? calIdx(t.hd) : null; }   // 💵 先賣那一半哪一天回來(每個起點重設)
        if (PANIC_DAYS) { t._pp = 0; t._pan = null; }   // 😱 上一個起點留下來的標記清掉(⛔ 不設時交易物件一個欄位都不多)
        taken.push(t); live.push(t); picked++;
        if (SIZING === 'volpar' || SIZING === 'volsham') { vpN++; vpSum += amt; }
    }
    for (const { t } of cand) if (t.ap > 0) vpHist.push(t.ap);
    // 🐻 BEAR_MODE=cash:空頭那天收盤把停在 0050 的錢全部賣掉放現金(⛔ 不停回去);不是空頭照常停
    if (BEAR_MODE === 'cash' && bearToday && parkSh > 0 && parkOf && parkOf(i) > 0) {
        const _v = parkSh * parkOf(i) * (1 - PARK_COST / 200);
        parkPnL += _v - parkBasis; parkLog.push({ in: parkInD, out: days[i], basis: parkBasis, pnl: _v - parkBasis }); cash += _v; parkSh = 0; parkBasis = 0; parkSell++; bmSell++;
    }
    // 🅿️ PARK=idle:收盤把今天沒用到的現金買 0050
    if (dgToday && DAYGATE_MODE === 'cash') {
        // 🌡️ 那幾天收盤:停在 0050 的錢全部賣掉放現金(跟 BEAR_MODE=cash 同一個動作,⛔ 停回去)
        if (parkSh > 0 && parkOf && parkOf(i) > 0) {
            const _v = parkSh * parkOf(i) * (1 - PARK_COST / 200);
            parkPnL += _v - parkBasis; parkLog.push({ in: parkInD, out: days[i], basis: parkBasis, pnl: _v - parkBasis }); cash += _v; parkSh = 0; parkBasis = 0; parkSell++; dgReb++;
        }
    } else
    if (dgToday && DAYGATE_MODE === 'parkhalf' && PARK === 'idle' && parkOf && parkOf(i) > 0 && !(BEAR_MODE === 'cash' && bearToday)) {
        // 🌡️ 那幾天收盤:閒錢調成一半 0050、一半現金(差不到閒錢 1% 不動,⛔ 每天為了零頭來回)
        const _px = parkOf(i), _pv = parkSh * _px, _tot = cash + _pv, _tg = _tot / 2;
        if (_tot > 1 && Math.abs(_pv - _tg) > _tot * 0.01) {
            if (_pv > _tg) {
                const _sh = (_pv - _tg) / _px, _pro = _sh * _px * (1 - PARK_COST / 200), _bp = parkBasis * _sh / parkSh;
                parkPnL += _pro - _bp; parkBasis -= _bp; parkSh -= _sh; cash += _pro; parkSell++;
            } else {
                const _b = Math.min(cash, _tg - _pv);
                if (!parkSh) parkInD = days[i];
                parkSh += _b * (1 - PARK_COST / 200) / _px; parkBasis += _b; cash -= _b; parkBuy++;
            }
            dgReb++;
        }
    } else
    if (PARK === 'idle' && parkOf && parkOf(i) > 0 && cash > 1 && !(BEAR_MODE === 'cash' && bearToday)) {
        if (!parkSh) parkInD = days[i];
        parkSh += cash * (1 - PARK_COST / 200) / parkOf(i); parkBasis += cash; cash = 0; parkBuy++;
    }
    openCnt.push(live.length);
    if (DIP_CFG) dipEqPrev = dipEquity(i, d);   // 📉 明天開盤那一批照今天收盤的總市值買(⛔ 寫在 pushEq 後面 —— test_equity_out ⓑs2 釘主迴圈最後一行是 pushEq)
    equity.push(cash + (PARK && parkOf ? parkSh * (parkOf(i) || 0) : 0) + live.reduce((a, x) => a + (x._amt || LOT), 0) + (DIP_CFG ? dipVal(d) : 0));   // 持倉以成本計(保守,不逐日 mark-to-market)
    pushEq(i, d);
}
if (DIP_CFG && dipOpen.length) {   // 📉 資料最後一天還沒到賣出日的批:照最後一天的價值結清(同停泊 0050 的做法)
    for (const o of dipOpen) { const pro = o.amt * (1 - DIP_CFG.cost / 200) * (o.last || 1) * (1 - DIP_CFG.cost / 200); cash += pro; dipSt.pnl += pro - o.amt; }
    dipOpen = [];
}
if (EQUITY_OUT) {
    fs.writeFileSync(EQUITY_OUT, JSON.stringify({ capital: CAPITAL, lot: LOT, warmup: WARMUP, from: days[YR_FROM], to: days[days.length - 1], rows: eqRows }));
    console.log(`📈 逐日市值淨值 ${eqRows.length} 天 → ${EQUITY_OUT}`);
}

// 🔀 收尾:窗口結束時還在停泊的,用最後一天收盤結清(⛔ 不可讓它憑空消失)
if (PARK && parkOf && parkSh > 0) {
    const _v = parkSh * (parkOf(days.length - 1) || 0) * (1 - PARK_COST / 200);
    parkPnL += _v - parkBasis; parkLog.push({ in: parkInD, out: days[days.length - 1], basis: parkBasis, pnl: _v - parkBasis }); cash += _v; parkSh = 0; parkBasis = 0; parkSell++;
}

if (!taken.length && YEAR && SUMMARY_OUT) {
    // 📅 逐年模式:那一年一筆都沒做 = 一個誠實的結果(⛔ 不可當成錯誤、⛔ 不可靜默消失)
    fs.writeFileSync(SUMMARY_OUT, JSON.stringify({ year: YEAR, offset: YEAR_OFFSET, from: days[YR_FROM], to: days[YR_TO], n: 0, pnl: 0, ret: 0, skipped, note: '這一年一筆都沒進場' }));
    console.log(`📅 ${YEAR} 年一筆都沒進場 → 已寫出 n=0`); if (MULTI) continue; process.exit(0);
}
// 🅿️ V80.2.2 閒錢停 0050 那一行(一筆都沒進場時也要印 —— 「錢永遠湊不到一筆」正是這種情況,test_parkchurn ⓐ 讀它)
const _idleLine = () => `   停泊進出      買 ${parkBuy} 次 / 賣 ${parkSell} 次(來回成本 ${PARK_COST}% 已扣)・湊不到一筆沒賣 ${parkShort} 次`;
if (!taken.length) { if (PARK === 'idle') console.log(_idleLine()); console.log('❌ 暖身後一筆都沒進場(門檻太嚴或樣本太小)'); process.exit(1); }
if (SIZING === 'volpar' || SIZING === 'volsham') {
    const _avg = vpN ? vpSum / vpN : 0;
    console.log(`📐 部位=${SIZING}(倍數 ${VP_LO}~${VP_HI}・參考=前 ${VP_REF} 筆候選 ATR% 中位):平均每筆 ${Math.round(_avg).toLocaleString()} 元(LOT ${LOT.toLocaleString()})・算出倍數 ${vpK.length} 次`);
    if (!vpK.length) { console.error('❌ volpar 一次倍數都沒算到 → 這個變體沒有生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (process.env.STOPDIAG) {
    const _s = taken.filter(t => t.sx);
    const _sg = _s.length ? _s.reduce((a, t) => a + (t.sg || 0), 0) / _s.length : 0;
    const _big = _s.filter(t => (t.sg || 0) >= 2).length;
    console.log(`🛑 停損成交=${STOPFILL}:停損出場 ${_s.length}/${taken.length} 筆(${(_s.length / taken.length * 100).toFixed(1)}%)・比停損價多賠平均 ${_sg.toFixed(2)}%(佔進場價)・多賠 ≥2% 的 ${_big} 筆` + (STOPFILL === 'touch' ? ` ・盤中碰到但收盤站回 ${_s.filter(t => t.sw).length} 筆` : ''));
}

// 📤 把實際成交的交易(含當天市場環境)倒出來 —— 用來算「哪一種盤這套打法比較行」
//    ⛔ 這是**事實統計**不是預測;要當成訊號用之前一定要過穩健性檢定。
if (VOLCAP > 0) console.log(`🧱 成交量上限 VOLCAP=${VOLCAP}%(${VOLCAP_MODE}):超過的候選 ${vcHit} 次 ・減量 ${vcCut} ・跳過 ${vcSkip}` + (vcHit === 0 ? '  ⚠️ 0 次 = 這個上限在這組設定下碰不到' : ''));
if (EQ_BLOCK) console.log(`🛡️ 淨值閘門 ${EQGATE}:實際擋掉 ${eqBlk} 個交易日的新倉`);
if (DG_BLOCK && DAYGATE_MODE === 'block') console.log(`🚦 DAYGATE:窗口內 ${dgBlk} 個交易日不開新倉,那幾天名單上有觸發的 ${dgCand} 檔次沒買`);
if (DG_BLOCK && DAYGATE_MODE !== 'block') {
    console.log(`🌡️ DAYGATE_MODE=${DAYGATE_MODE}:窗口內 ${dgBlk} 個交易日` + (DAYGATE_MODE === 'cash' ? `・沒買的觸發 ${dgCand} 檔次・0050 賣成現金 ${dgReb} 次` : `・減半買了 ${dgHalf} 筆`) + (DAYGATE_MODE === 'parkhalf' ? `・0050 調成一半 ${dgReb} 次` : ''));
    if (!dgBlk) { console.error('🚨 DAYGATE_MODE 設了但窗口內一天都沒碰到 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (HALFREL) console.log(`💵 HALFREL:先賣的那一半提早回來 ${hrN} 筆(實際成交 ${taken.length} 筆裡有先賣一半的 ${taken.filter(t => t.hd).length} 筆)`);
if (DIP_CFG) {
    console.log(`📉 DIP:窗口內碰到 ${dipSt.seen} 批・買了 ${dipSt.bought}・空頭不買 ${dipSt.skipBear}・已滿 ${DIP_CFG.maxB} 批不買 ${dipSt.skipFull}・沒錢 / 買不到 ${dipSt.noMoney}・為了買賣 0050 ${dipSt.sold50} 次・損益 ${Math.round(dipSt.pnl).toLocaleString()} 元`);
    if (!dipSt.seen) { console.error('🚨 DIP 設了但窗口內一批都沒碰到 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (BEAR_MODE) {
    console.log(`🐻 BEAR_MODE=${BEAR_MODE}:窗口內空頭 ${bmDays} 天` + (BEAR_MODE === 'half' ? `・減半買了 ${bmHalf} 筆` : `・沒買的觸發 ${bmCand} 檔次`) + (BEAR_MODE === 'cash' ? `・0050 賣成現金 ${bmSell} 次` : ''));
    if (!bmDays) { console.error('🚨 BEAR_MODE 設了但窗口內一天都不是空頭 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (ADD !== 'off') console.log(`📈 加碼模式 ${ADD}(往上 ${ADD_UP}% ・同檔上限 ${ADD_MAX} 筆):實際加碼 ${addCnt} 筆` + (addCnt === 0 ? '  🚨 0 筆 = 這個變體根本沒生效,⛔ 別把它的結果當成「沒差別」' : ''));
if (TAKEN_OUT) {
    const rows = taken.map(t => {
        const i = t._i, d = t._d, b2 = yBr(i);
        return {
            d, sym: t.sym, key: t.key, ret: t.ret,
            outD: t.outD, fx: t.fx || 0, dv: t.dv || 0, ...(t._r ? { r: t._r } : {}), ...(t._pan ? { pan: { d: t._pan.d, ret: +t._pan.ret.toFixed(4), dv: +t._pan.dv.toFixed(4) } } : {}), ...((DG_BLOCK && DAYGATE_MODE !== 'block') || DIP_CFG || HALFREL ? { amt: t._amt, ...(t.hd ? { hd: t.hd } : {}) } : {}),   // 🪜 V77.7.4 每筆機會成本 / 賣掉後錯失(trade_alpha_probe)要用・🌡️ V82.8.2 新開關有設才多 amt / hd 兩欄(test_regimesw 驗金額減半 / 先賣一半那天)
            dow: new Date(d + 'T00:00:00Z').getUTCDay(),
            dom: +d.slice(8, 10),
            set: isSet(d) ? 1 : 0,
            vol: volPct(i - 1),                 // 大盤波動率位階
            dd60: dd60(i - 1),                  // 大盤距 60 日高回檔 %
            pret: prevRet(i),                   // 昨天大盤漲跌 %
            up: b2 && b2.total ? (b2.up || 0) / b2.total * 100 : null,   // 昨天上漲家數佔比
            flr: b2 ? (b2.flr || 0) : null,     // 昨天地板股家數
            lag: b2 && b2.idx != null && b2.med != null ? b2.idx - b2.med : null,
        };
    });
    fs.writeFileSync(TAKEN_OUT, JSON.stringify(rows));
    console.log(`📤 已輸出實際成交交易 ${rows.length} 筆 → ${TAKEN_OUT}`);
}

// ── ④ 結果:整體 / 每月 / vs 0050 ────────────────────────────────────────
const net = t => (t._pan ? t._pan.ret + t._pan.dv : t._rot ? t._rot.ret + t._rot.dv : t.ret + (t.dv || 0)) - COST;   // 😱 PANIC_SELL 賣掉的那筆用開盤賣價   // 🔁 ROTATE 換掉的那筆用實際賣出價        // 扣成本後的單趟報酬 %(💰 DIV_TRADES 的股利只在這裡入帳)
// 🐛 V77.5.9:以前寫死 LOT —— SIZING=risk / SCALE 時每筆金額會浮動,累積損益卻照 LOT 算(= 那兩種變體的總獲利是錯的)。
//   等權時 _amt 就是 LOT → 預設輸出一個字都不變。
const money = t => (t._amt || LOT) * net(t) / 100;
const totalPnL = taken.reduce((a, t) => a + money(t), 0);
const wins = taken.filter(t => net(t) > 0);
const avgOpen = openCnt.reduce((a, b) => a + b, 0) / openCnt.length;
const maxOpen = Math.max(...openCnt);
const capital = CAPITAL;
// 📉 最大回撤:權益曲線從高點掉下來最多幾 %(使用者最該知道「中途會不會嚇到砍在最低點」)
let peak = -Infinity, mdd = 0;
for (const e of equity) { if (e > peak) peak = e; mdd = Math.min(mdd, (e - peak) / peak * 100); }

// 🚨 V73.2.9 比較基準 bug:`from` 原本寫死 days[WARMUP],但 WARMUP 是從**指數**第 0 天算的。
//   指數補深到 5 年(1,213 筆)之後,days[240] 落在 2022-08 —— 而個股資料 2023-06 才開始
//   → 拿「5 年的大盤漲幅」去比「3 年的策略」,而且 0050 那時還沒資料 → 對照組直接消失
//     (實測輸出「0050 買進持有 (無資料)」「加權指數 +199.29%」)。
//   ⭐ 正解:對照組期間必須跟**實際交易期間**對齊 → 用第一筆成交日。
//   ⛔ 沒有對照組的報酬率沒有意義(本專案鐵則),所以這條不可省。
const _tk = taken.map(t => t._d || t.inD).filter(Boolean).sort();
const from = _tk[0] || days[WARMUP], to = days[days.length - 1];
const i0 = dIdx.get(from), i1 = days.length - 1;
// 0050 買進持有(同一段期間)
const f50 = JSON.parse(fs.readFileSync(BENCH0050, 'utf8'))
    .map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close })).filter(r => r.c > 0);
const px50 = d => { let hit = null; for (const r of f50) { if (r.d <= d) hit = r.c; else break; } return hit; };
const b50 = px50(from), e50 = px50(to);
const ret50 = (b50 && e50) ? (e50 - b50) / b50 * 100 - COST0 : null;
const twiiRet = (twii[i1].c - twii[i0].c) / twii[i0].c * 100;
// 💰 V77.6.6 整段 0050 含息(重用 trSeries,⛔ 不寫第二份;沒給 DIV 就不給)—— 逐年表「一個帳戶一路滾」那一欄的對照
const ret50tr = (() => {
    try {
        if (!process.env.DIV) return null;
        const raw = JSON.parse(fs.readFileSync(process.env.DIV, 'utf8')); const DV = raw.d || raw;
        const S = trSeries(f50.filter(r => r.d <= to), (DV['0050'] || {}).h || [], { capital: CAPITAL, nhi: NHI });
        const at = d => { let v = null; for (let k = 0; k < S.d.length; k++) { if (S.d[k] <= d) v = S.v[k]; else break; } return v; };
        const v0 = at(from), v1 = at(to);
        return v0 && v1 ? (v1 - v0) / v0 * 100 - COST0 : null;
    } catch (_) { return null; }
})();

// 每月
const byMon = {};
for (const t of taken) {
    const m = t.outD.slice(0, 7);
    (byMon[m] ||= { n: 0, w: 0, pnl: 0 });
    byMon[m].n++; if (net(t) > 0) byMon[m].w++; byMon[m].pnl += money(t);
}
const mons = Object.keys(byMon).sort();
const monWin = mons.filter(m => byMon[m].pnl > 0).length;

const nf = n => Math.round(n).toLocaleString('en-US');
const pct = v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
console.log('═'.repeat(74));
console.log(`📅 期間:${from} ~ ${to}(${days.length - WARMUP} 個交易日 ・${mons.length} 個月)`);
const yrs = (days.length - WARMUP) / 244;
// 🐛 V77.5.9:資金使用率以前一律用 LOT 乘 → risk / volpar 會印出 205% 這種不可能的數字;改用實際每筆平均投入(等權時 = LOT,輸出不變)
const avgAmt = taken.reduce((a, t) => a + (t._amt || LOT), 0) / taken.length;
console.log(`💰 本金 ${nf(CAPITAL)} 元 ・每筆 ${nf(LOT)} 元 ・同時最多持有 ${maxOpen} 筆(平均 ${avgOpen.toFixed(1)} 筆 → 資金使用率 ${(avgOpen * avgAmt / CAPITAL * 100).toFixed(0)}%)`);
if (skipped) console.log(`⚠️ 有 ${skipped} 次訊號因為**錢已經用完**而錯過(本金再多一點結果會不同)`);
console.log('═'.repeat(74));
if (PANIC_DAYS) {
    console.log(`😱 PANIC_SELL ${PANIC_SELL}%:窗口內 ${pnDays} 天開盤要賣・賣掉 ${pnN} 筆・鎖跌停延後 ${pnLock} 次・停牌延後 ${pnStuck} 次・賣掉那幾筆「開盤賣 − 照規則賣」平均 ${pnN ? (pnU / pnN >= 0 ? '+' : '') + (pnU / pnN).toFixed(2) + '%' : '—'}`);
    if (!pnN) { console.error('❌ PANIC_SELL 設了卻一筆都沒賣 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (ROTATE) {
    const R = taken.filter(t => t._rot);
    const du = R.length ? R.reduce((a, t) => a + t._rot.u, 0) / R.length : 0;
    console.log(`🔁 換股 ROTATE=${ROTATE}(持有 ≥${ROT_MIN} 日才可換):換掉 ${rotN} 筆 ・被換掉那幾筆「提早賣 − 原本照規則賣」平均 ${du >= 0 ? '+' : ''}${du.toFixed(2)}%`);
    if (!rotN) { console.error('❌ ROTATE 設了卻一筆都沒換 → 沒生效(⛔ 不是「沒差別」)'); process.exit(1); }
}
if (COST_X !== 1) console.log(`💸 成本壓力 COST_X=${COST_X}:策略每趟成本 ${COST.toFixed(2)}%(0050 對照仍 ${COST0}%)`);
console.log(`\n📊 整體(扣掉來回成本 ${COST}%)`);
console.log(`   成交筆數      ${taken.length} 筆`);
console.log(`   勝率          ${(wins.length / taken.length * 100).toFixed(1)}%`);
console.log(`   每趟平均      ${pct(taken.reduce((a, t) => a + net(t), 0) / taken.length)}`);
console.log(`   累積損益      ${totalPnL >= 0 ? '+' : '−'}${nf(Math.abs(totalPnL))} 元`);
console.log(`   對本金報酬    ${pct(totalPnL / capital * 100)}  ${yrs >= 0.5 ? `(年化約 ${pct((Math.pow(1 + totalPnL / capital, 1 / yrs) - 1) * 100)})` : ''}`);
if (_outFix) console.log(`   🗓️ 出場日不在大盤日曆上 ${_outFix} 筆 → 已挪到下一個大盤交易日(V77.7.2 以前這些部位會從權益曲線消失)`);
console.log(`   📉 最大回撤    ${mdd.toFixed(2)}%  ← 中途最難熬的時候(⚠️ 這是會不會半路砍在最低點的關鍵)`);
if (ACCR) {
    console.log(`   💵 盈餘品質避雷 ACCR=${ACCR}:看過 ${accSeen.all.size.toLocaleString()} 筆候選 ・剔除 ${accSeen.cut.size.toLocaleString()} 筆 ・不知道(保留)${accSeen.unk.size.toLocaleString()} 筆`);
    if (!accSeen.cut.size) { console.error('🚨 ACCR 一筆都沒剔除 → 濾網沒作用(空過),停'); process.exit(1); }
}
if (VAL) console.log(`   💎 價值濾網 VAL=${VAL}:候選裡「不知道」(那天還沒有可用財報 / 缺欄位)剔除 ${valNoData.toLocaleString()} 筆${VAL_CYC ? ` ・非循環產業剔除 ${valNotCyc.toLocaleString()} 筆` : ''}(⛔ 不當成通過)`);
if (PARK === 'idle') {
    // 🅿️ V80.2.2 閒錢停 0050 自己一段(以前套用下面「空頭停泊」那段 → idle 每次都印「一天都沒有進入空頭」,而 idle 根本不看空頭)
    console.log(`\n🅿️ 閒錢停 0050 PARK=idle(收盤把沒用到的現金停 0050,要買時只賣需要的那部分)`);
    console.log(_idleLine());
    console.log(`   停泊損益      ${parkPnL >= 0 ? '+' : '−'}${nf(Math.abs(parkPnL))} 元(另外記 ・⛔ 沒有混進上面的打法損益)`);
    if (!parkBuy) console.log('   🚨 一次都沒有真的停泊進去 —— 請先查判斷式');
} else if (PARK) {
    // 🚧 空過守門:設了 PARK 卻**一天都沒有進入空頭** → 輸出會跟基準一字不差,看起來像「沒差別」
    console.log(`\n🔀 停泊策略 PARK=${PARK}(空頭日不開新倉)`);
    console.log(`   空頭天數      ${parkDays} 天 / ${days.length - WARMUP} 個交易日(${(parkDays / Math.max(1, days.length - WARMUP) * 100).toFixed(1)}%)`);
    if (!parkDays) console.log('   🚨 一天都沒有進入空頭 —— 這個變體沒有生效,⛔ 別把結果讀成「切換沒用」');
    if (PARK === '0050') {
        console.log(`   停泊進出      買 ${parkBuy} 次 / 賣 ${parkSell} 次(來回成本 ${PARK_COST}% 已扣)`);
        console.log(`   停泊損益      ${parkPnL >= 0 ? '+' : '−'}${nf(Math.abs(parkPnL))} 元`);
        console.log(`   🧮 打法 ${totalPnL >= 0 ? '+' : '−'}${nf(Math.abs(totalPnL))} + 停泊 ${parkPnL >= 0 ? '+' : '−'}${nf(Math.abs(parkPnL))} = **合計 ${(totalPnL + parkPnL) >= 0 ? '+' : '−'}${nf(Math.abs(totalPnL + parkPnL))} 元**`);
        if (!parkBuy) console.log('   🚨 一次都沒有真的停泊進去 —— 請先查判斷式');
        if (process.env.PARK_LOG === '1') {
            console.log('   📋 每一段停泊(進場日 → 出場日 ・投入 ・損益):');
            for (const g of parkLog) console.log(`      ${g.in} → ${g.out}  ${nf(g.basis)}  ${g.pnl >= 0 ? '+' : '−'}${nf(Math.abs(g.pnl))}`);
        }
    }
    console.log(`   ⚠️ 回撤在兩臂之間**不完全可比**:既有部位以成本計、停泊那筆是逐日 mark-to-market。`);
}
// 🚧 空過守門:設了濾網/出場變體,卻**一次都沒有真的觸發** → 輸出會跟基準一字不差,
//    而那看起來只是「這個變體沒差別」。⛔ 實測踩過(ma5tm5_0 用 `<` 永遠 false)。
{
    if (/half\d+/.test(process.env.EXIT || '')) {
        const hn = taken.filter(t => t.hf).length;
        console.log(hn ? `   ✂️ 分批(先出一半)觸發  ${hn} 筆(佔 ${(hn / taken.length * 100).toFixed(0)}%)`
                       : `   🚨 分批一次都沒觸發 —— 這個變體沒有生效,請先查判斷式`);
    }
    const tmM = /tm(\d+)_(\d+)/.exec(process.env.EXIT || '');
    if (tmM) {
        const tmN = taken.filter(t => t.tm).length;
        console.log(tmN
            ? `   ⏱️ 時間停損出場  ${tmN} 筆(佔 ${(tmN / taken.length * 100).toFixed(0)}%)`
            : `   🚨 時間停損一次都沒觸發 —— 這**不是「沒差別」,是這個變體沒有生效**,請先查判斷式`);
    }
}
console.log(`\n🆚 同期對照`);
console.log(`   0050 買進持有  ${ret50 == null ? '(無資料)' : pct(ret50)}`);
console.log(`   加權指數      ${pct(twiiRet)}`);
if (ret50 != null) {
    const diff = totalPnL / capital * 100 - ret50;
    console.log(`   ⭐ 這套 vs 0050:${diff >= 0 ? '贏' : '輸'} ${Math.abs(diff).toFixed(2)}pp`);
}
console.log(`\n📆 每月(共 ${mons.length} 個月,賺錢的月份 ${monWin}/${mons.length} = ${(monWin / mons.length * 100).toFixed(0)}%)`);
console.log('   月份      筆數   勝率    損益(元)');
for (const m of mons) {
    const b = byMon[m];
    console.log(`   ${m}   ${String(b.n).padStart(4)}  ${(b.w / b.n * 100).toFixed(0).padStart(4)}%  ${(b.pnl >= 0 ? '+' : '−') + nf(Math.abs(b.pnl))}`);
}
console.log(`\n🧩 實際用到的打法(⭐ 選股用「**這一檔自己**在這個型態的歷史成績」,不是全市場平均)`);
const useCnt = {};
for (const t of taken) (useCnt[t.key] ||= { n: 0, w: 0, sum: 0 }), useCnt[t.key].n++, useCnt[t.key].sum += net(t), (net(t) > 0 && useCnt[t.key].w++);
for (const [k, v] of Object.entries(useCnt).sort((a, b) => b[1].n - a[1].n)) {
    console.log(`   ${k.padEnd(16)} ${String(v.n).padStart(4)} 筆 ・勝率 ${(v.w / v.n * 100).toFixed(0)}% ・每趟 ${pct(v.sum / v.n)}`);
}
// 📤 V77.3.5 機器可讀的成績單(給 weekly_backtest.yml → build_backtest_edge.mjs 用)—— ⛔ 數字跟上面印的是同一份,不另算
// 📅 V77.6.1 逐年模式的成績單(白話欄位 —— 使用者要的「100 萬放一年,賺賠多少、每筆平均多少、同年 0050」)
//   ⭐ 對照組的期間 = **那一年**(前一個交易日收盤 → 那一年最後一個交易日收盤),⛔ 不是第一筆成交日 ——
//     使用者比的是「同一年放 0050 會怎樣」,一年一年要能直接對齊。
function _yearSummary() {
    const b = YR_FROM - 1, e = YR_TO;
    const px = (arr, d) => { let hit = null; for (const r of arr) { if (r.d <= d) hit = r.c; else break; } return hit; };
    const r50 = (() => { const p0 = px(f50, days[b]), p1 = px(f50, days[e]); return p0 && p1 ? (p1 - p0) / p0 * 100 - COST0 : null; })();
    let r50tr = null;
    try {
        if (process.env.DIV) {
            const raw = JSON.parse(fs.readFileSync(process.env.DIV, 'utf8')); const DV = raw.d || raw;
            const bars = f50.filter(r => r.d <= days[e]);
            const S = trSeries(bars, (DV['0050'] || {}).h || [], { capital: CAPITAL, nhi: NHI });
            const at = d => { let v = null; for (let k = 0; k < S.d.length; k++) { if (S.d[k] <= d) v = S.v[k]; else break; } return v; };
            const v0 = at(days[b]), v1 = at(days[e]);
            if (v0 && v1) r50tr = (v1 - v0) / v0 * 100 - COST0;
        }
    } catch (_) { r50tr = null; }
    const tw = (twii[e].c - twii[b].c) / twii[b].c * 100;
    const ms = taken.map(money);
    const lastOut = taken.map(t => t.outD).sort().pop();
    return {
        year: YEAR, offset: YEAR_OFFSET, yFrom: days[YR_FROM], yTo: days[YR_TO], lastOut,
        pnl: Math.round(totalPnL), end: Math.round(CAPITAL + totalPnL),
        perAmt: Math.round(totalPnL / taken.length),
        worst: Math.round(Math.min(...ms)), best: Math.round(Math.max(...ms)),
        y0050: r50 == null ? null : +r50.toFixed(2), y0050tr: r50tr == null ? null : +r50tr.toFixed(2), ytwii: +tw.toFixed(2),
        crossYear: taken.filter(t => t.outD > days[YR_TO]).length,
    };
}
if (SUMMARY_OUT) {
    const byYear = {};
    for (const m of mons) { const y = m.slice(0, 4); byYear[y] = Math.round((byYear[y] || 0) + byMon[m].pnl); }
    const summary = {
        // 🔁 V79.4.5 cfg 補記 rankMin / volatMin / stopFill / maxd / warmup / div(只多欄位,結果逐位相同)——
        //   每週回測(build_backtest_edge.mjs)靠這幾欄判斷「換設定了沒」:換了那一次重新起算守門基準(⛔ 不拿舊設定的筆數比)
        cfg: { syms: syms.length, picks: PICKS_PER_DAY, lot: LOT, capital: CAPITAL, exit: EXIT, stop: STOP, entry: ENTRY, self: SELF.join('+'), filter: FILTER.join('+'), turn: TURN || '', fin: FIN || '', bearExit: BEAR_EXIT || '', forceExit: FORCE_EXIT ? FORCE_HASH : '', ...(POOL ? { pool: POOL } : {}), ...(RKSHAM ? { rksham: RKSHAM } : {}), ...(RANKBY !== 'self' ? { rankby: RANKBY } : {}), ...(RANKBY === 'shrink' ? { shrinkK: SHRINK_K } : {}), ...(STATS_WIN ? { statsWin: STATS_WIN } : {}), ...(STATS_FROM ? { statsFrom: STATS_FROM } : {}), ...(GATE === 'lb' ? { gate: 'lb', minN: MIN_N, lbZ: LB_Z, lbTop: LB_TOP } : {}), ...(CLIFF >= 0 ? { cliff: CLIFF } : {}), ...(LISTK ? { listK: LISTK, listFired: LIST_FIRED, listBest: LIST_BEST, listSelf: LIST_SELF } : {}), ...(TRIGM ? { listTrig: path.basename(LIST_TRIG), listLoose: LIST_LOOSE ? 1 : 0 } : {}), ...(ALLFIRE ? { allFire: 1 } : {}), ...(PARK ? { park: PARK } : {}), ...(NOLOCK ? { nolock: 1 } : {}), ...(MIN_MKT_N !== 20 ? { minMktN: MIN_MKT_N } : {}),
             ...(INDRS ? { indrs: INDRS, indrsN: INDRS_N, indrsL: INDRS_L } : {}), ...(CCWIN ? { ccwin: path.basename(CCWIN), ccPre: CCWIN_PRE, ccPost: CCWIN_POST, ccShift: CCWIN_SHIFT } : {}),
             ...(PSRC ? { psrc: path.basename(PSRC.slice(4)), gate: 'ext' } : {}), ...(SIZE ? { size: SIZE } : {}),
               rankMin: RANK_MIN, volatMin: VOLAT_MIN, stopFill: STOPFILL, maxd: MAXD, warmup: WARMUP, div: DIV_TRADES ? (NHI ? 'nhi' : 'gross') : '' },
        from, to, months: mons.length, n: taken.length, win: +(wins.length / taken.length * 100).toFixed(1),
        per: +(taken.reduce((a, t) => a + net(t), 0) / taken.length).toFixed(2), cum: Math.round(totalPnL), ret: +(totalPnL / capital * 100).toFixed(2),
        dd: +mdd.toFixed(2), skipped, twii: +twiiRet.toFixed(2), etf0050: ret50 == null ? null : +ret50.toFixed(2), etf0050tr: ret50tr == null ? null : +ret50tr.toFixed(2), byYear,
    };
    if (ACCR) summary.accr = { mode: ACCR, seen: accSeen.all.size, cut: accSeen.cut.size, unknown: accSeen.unk.size };   // 💵 V79.0.7
    if (PARK) summary.park = Math.round(parkPnL);   // 🅿️ 停泊 0050 的損益(⛔ 不混進 cum)
    if (STATS_WIN || STATS_FROM) summary.stats = { win: STATS_WIN || null, from: STATS_FROM || null, dropped: swOut };   // 🪟 V79.4.6 每檔成績回看視窗(dropped = 掉出視窗被扣回的筆數)
    if (CLIFF >= 0) summary.cliff = { back: CLIFF, dropped: cliffSeen.dropped, syms: cliffSeen.syms.size, unk: cliffSeen.unk };   // 🧱 V79.4.7
    // 🧾 V79.4.7 名單幾格 / 幾格當天觸發 / 有觸發的天數(🏭📞 V79.8.2 blk = 名單上被 INDRS / CCWIN 擋掉、由下一檔遞補的次數)
    if (LISTK) summary.listk = { k: LISTK, days: lkStat.days, slots: lkStat.slots, hit: lkStat.hit, hitDays: lkStat.hitDays, ...(TRIGM ? { trig: 1, loose: LIST_LOOSE ? 1 : 0, unk: lkStat.unk, inexact: lkStat.inexact } : {}), ...(LISTOK_ON ? { blk: lkStat.blk || 0 } : {}), ...(SIZE ? { size: { ...szStat } } : {}) };
    if (LISTOK_ON && !LISTK) summary.listBlk = listBlk;   // 🏭📞 V79.8.2 沒有名單時:當天候選被擋掉幾次
    if (VOLCAP > 0) summary.volcap = { pct: VOLCAP, mode: VOLCAP_MODE, hit: vcHit, cut: vcCut, skip: vcSkip };
    if (EQ_BLOCK) summary.eqgate = { rule: EQGATE, days: EQ_BLOCK.size, blocked: eqBlk };
    if (DG_BLOCK) summary.daygate = { file: path.basename(DAYGATE), shift: +(DAYGATE_SHIFT || 0), days: DG_BLOCK.size, blocked: dgBlk, cand: dgCand, ...(DAYGATE_MODE !== 'block' ? { mode: DAYGATE_MODE, half: dgHalf, reb: dgReb } : {}) };
    if (HALFREL) summary.halfRel = { early: hrN, half: taken.filter(t => t.hd).length };
    if (DIP_CFG) summary.dip = { file: path.basename(DIP), ...dipSt, pnl: Math.round(dipSt.pnl) };
    if (BEAR_MODE) summary.bearMode = { mode: BEAR_MODE, days: bmDays, cand: bmCand, half: bmHalf, sell: bmSell, ...(BEAR_LAG ? { lag: 1 } : {}) };
    if (ROTATE) summary.rot = { mode: ROTATE, n: rotN, minHold: ROT_MIN };
    if (PANIC_DAYS) summary.panic = { th: +PANIC_SELL, shift: +(PANIC_SHIFT || 0), days: pnDays, n: pnN, lock: pnLock, stuck: pnStuck, u: pnN ? +(pnU / pnN).toFixed(3) : null };   // 😱 V82.5.5
    if (COST_X !== 1) summary.costX = COST_X;
    if (EXIT_SCHED) { const c = {}; for (const t of taken) c[t._r] = (c[t._r] || 0) + 1; summary.sched = { file: EXIT_SCHED.split('/').pop(), taken: c }; }   // 🔄 實際成交各用了哪一套
    if (USSIG) summary.ussig = { kind: USSIG, min: usMin, noData: usNoData, keys: usMap.size };   // 🇺🇸 V77.7.7 缺美股資料而被剔除的候選數(⛔ 一定要報)
    if (LUDEFER) summary.luDefer = taken.filter(t => t.ld).length;   // 🟥 實際成交裡被延的筆數
    if (BEAR_EXIT || FORCE_EXIT) summary.forced = { bear: taken.filter(t => t.fx === 1).length, event: taken.filter(t => t.fx === 2).length };   // 🐻🚨 V77.6.8 實際成交裡被強制賣掉幾筆
    if (YEAR) Object.assign(summary, _yearSummary());
    fs.writeFileSync(SUMMARY_OUT, JSON.stringify(summary));
    console.log(`📤 成績單 JSON → ${SUMMARY_OUT}`);
}
console.log('\n' + '═'.repeat(74));
console.log('⚠️ 這份回測誠實揭露的限制(⛔ 別把數字當保證):');
console.log(`   ① **倖存者偏誤**:data/ 只有「現在還在市場」的股票 → 結果偏樂觀`);
console.log(`   ② 用收盤價成交,沒有滑價;實際掛單不一定買得到那個價`);
console.log(`   ③ 回測窗口只有這段期間,而這段是什麼行情會決定結果(加權 ${pct(twiiRet)})`);
console.log(`   ④ 每天最多 ${PICKS_PER_DAY} 檔、同一檔不重複開倉、錢用完就跳過(錯過 ${skipped} 次)`);
if (LISTK) console.log(`   🧾 照前一晚名單買(前 ${LISTK} 檔):${lkStat.days} 天 ・名單平均 ${(lkStat.slots / Math.max(1, lkStat.days)).toFixed(2)} 檔 ・名單上當天觸發 ${lkStat.hit} 次 ・有觸發的天數 ${lkStat.hitDays}(${(lkStat.hitDays / Math.max(1, lkStat.days) * 100).toFixed(1)}%)${TRIGM ? ` ・🎯 只留明天會觸發的(沒判過 ${lkStat.unk} 筆 ・可能不準 ${lkStat.inexact} 晚)` : ''}`);
if (SIZE) console.log(`   🧬 SIZE=${SIZE}(60 日平均成交金額、當晚候選中位數切兩半):${szStat.nights} 晚 ・候選池平均 ${(szStat.pool / Math.max(1, szStat.nights)).toFixed(1)} 檔 ・這一半平均 ${(szStat.kept / Math.max(1, szStat.nights)).toFixed(1)} 檔(${(szStat.kept / Math.max(1, szStat.pool) * 100).toFixed(1)}%)・名單上被擋 ${szStat.blk} 次 ・沒有 60 日成交金額 ${szStat.na} 次`);
console.log(`   ⑤ 選股用 walk-forward(只用當下已知的成績)→ **沒有**前視偏誤,但也因此比「事後最佳化」難看`);
console.log('═'.repeat(74));
}   // 🔁 WARMUPS 迴圈結束

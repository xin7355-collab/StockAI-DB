#!/usr/bin/env node
/**
 * 🧭 V82.8.2 情境切換三題(EXP-20261206-01 / -02 / -03)用到的回測引擎新開關 —— 守門
 *
 * 釘住:
 *   ⓢ 靜態:CACHE_KEY ⛔ 帶 DAYGATE_MODE / DIP(只動資金層);HALFREL 只在設了才進 key;_EXIT_OK 收 chand2be5half5 / chand2tp8;
 *          吊燈先拿掉 be / tp / half 尾巴再判;DIP 有「一批都沒碰到 → exit 1」與「不相容的開關 → exit 1」
 *   ⓐ 決定性對照:吊燈後面接到不了的停利 / 保本 / 先賣一半(chand2tp999、chand2be999half999)== chand2(交易清單 + 成績逐位相同)
 *      → 證明加了尾巴之後吊燈本身照樣認得(⛔ 認不得的話會安靜地變成「只有停損 + 抱滿 20 天」,V77.4.9 踩過同一種)
 *   ⓑ 決定性對照:DAYGATE_MODE=cash + 「前一天是空頭」的日期檔(regime_days.mjs 產的)== BEAR_MODE=cash BEAR_LAG=1(成績 + 逐日淨值逐位相同)
 *      → 題 A 的安慰劑(同一份空頭日期整段平移)跟真的那一組是同一個做法
 *   ⓒ DAYGATE_MODE=half:那幾天買的每一筆都是一半金額、其他天整筆;跟不設的成績不同
 *   ⓓ DAYGATE_MODE=parkhalf:那幾天收盤 0050 ≈ 現金(差 ≤ 閒錢 1.5%)、其他天收盤現金 ≈ 0
 *   ⓔ HALFREL:錢多到不會買不起時,有沒有 HALFREL 成交筆數 / 總損益 / 最後現金一樣,只有中間某幾天現金比較多(先賣那一半提早回來)
 *   ⓕ DIP:一批的大小 = 前一天收盤總市值 × w × 買得到的比例、買進那天的價值、賣出那天錢回來、損益照公式;
 *          有設 BEAR_MODE 時空頭那批不買;同時最多 maxB 批;窗口內一批都沒碰到 → exit 1
 *   ⓖ 不認得 / 沒配好的組合 → exit 1(DAYGATE_MODE=bogus・沒配 DAYGATE・parkhalf / cash 沒配 PARK=idle・DIP 配 FILTER=bear60)
 *   ⓗ scripts/regime_wf.sh 的 rg_board 在 GitHub 的 bash(-e -o pipefail)下照樣跑完(log 沒有 🐻 那幾種行 ⛔ 一聲不響地結束);
 *      引擎失敗要有 ::error::;注入舊的那一行(12/06 第一輪)要真的倒
 * ⚠️ 真跑引擎(repo `data/` 前 12 檔;先 `bash scripts/fetch_testdata.sh`),快取 5 份平行建,約 3~5 分鐘。
 * 注入(逐一確認會紅):吊燈 exB 那行改回直接判 a.exit → ⓐ 紅;cash 模式收盤不賣 0050 → ⓑ 紅;half 那行拿掉 → ⓒ 紅;
 *   parkhalf 調整拿掉 → ⓓ 紅;HALFREL 剩下那一半用整筆 ret → ⓔ 紅;DIP 用今天的總市值 → ⓕ 紅
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { regimeOf, lagDays } from './regime_days.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = process.env.PB_FILE || path.join(ROOT, 'scripts', 'portfolio_backtest.mjs');
const RAW = fs.readFileSync(FILE, 'utf8');
const CODE = RAW.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
const fails = [];
const ok = (n, c, e = '') => { console.log(`${c ? '✅' : '❌'} ${n}${c ? '' : '  ' + String(e).slice(0, 300)}`); if (!c) fails.push(n); };

// ── ⓢ 靜態 ──
const ck = (CODE.match(/const CACHE_KEY = JSON\.stringify\(\{[^}]*\}\)/) || [''])[0];
ok('ⓢ1 CACHE_KEY ⛔ 帶 DAYGATE_MODE / DIP(只動資金層)', ck && !/DAYGATE|DIP/.test(ck), ck);
ok('ⓢ2 HALFREL 只在設了才進 key(放在 _ckForce 裡)', /const _ckForce = \{[^\n]*\.\.\.\(HALFREL \? \{ HALFREL: 1 \} : \{\}\) \};/.test(CODE) && /\.\.\._ckForce/.test(ck));
const reOK = (() => { const m = /const _EXIT_OK = (\/.*\/);/.exec(CODE); try { return m ? eval(m[1]) : null; } catch (_) { return null; } })();
ok('ⓢ3 _EXIT_OK 收 chand2be5half5 / chand2be10half10 / chand2tp8 / chand2tp12,⛔ 收 chand2tpX / chand2halfbe5', !!reOK && ['chand2be5half5', 'chand2be10half10', 'chand2tp8', 'chand2tp12', 'chand2', 'chand2.5', 'chand2pre1.5'].every(x => reOK.test(x)) && !['chand2tpX', 'chand2halfbe5', 'chand2half5be5'].some(x => reOK.test(x)));
ok('ⓢ4 吊燈先拿掉 be / tp / half 尾巴再判(chandK / preK / chandP 都讀 exB)', /const exB = \/\^chand\\d\/\.test\(a\.exit\) \? a\.exit\.replace\(/.test(CODE) && /\.test\(exB\) \? \+RegExp\.\$1 : 0;\s*\n/.test(CODE) && !/chand\(\\d\+\(\?:\\\.\\d\+\)\?\)\(\?:_p\\d\+\)\?\(\?:pre\\d\+\(\?:\\\.\\d\+\)\?\)\?\$\/\.test\(a\.exit\)/.test(CODE));
ok('ⓢ5 DIP 守門:一批都沒碰到 → exit 1、跟 EQGATE / CAL / FILTER=bear60 → exit 1', /DIP 設了但窗口內一批都沒碰到[^\n]*process\.exit\(1\)/.test(RAW) && /DIP 不跟 EQGATE \/ CAL \/ FILTER=regime\|bear60\|otc\* 一起用[^\n]*process\.exit\(1\)/.test(RAW));

// ── 執行期 ──
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const NS = process.env.RG_NSYM || '12';
if (!fs.existsSync(path.join(DATA, '^TWII.json')) || !fs.existsSync(path.join(DATA, '0050.json'))) { console.log(`❌ ${DATA} 沒有 ^TWII.json / 0050.json → 執行期沒驗到(先 bash scripts/fetch_testdata.sh)`); fails.push('no-data'); }
else {
    const twR = JSON.parse(fs.readFileSync(path.join(DATA, '^TWII.json'), 'utf8')).map(r => ({ d: String(r.date || '').replace(/\//g, '-').slice(0, 10), c: +r.close })).filter(r => r.d && r.c > 0);
    const tw = twR.map(r => r.d), WU = 240, win = tw.slice(WU);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pbrg-'));
    const P = f => path.join(tmp, f), rd = f => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } }, rj = f => { try { return JSON.parse(rd(f)); } catch (_) { return null; } };
    const W = (nm, o) => { fs.writeFileSync(P(nm), JSON.stringify(o)); return P(nm); };
    const base = { ...process.env, DATA_DIR: DATA, LOT: '150000', SELF: 'high+hivolat', RANK_MIN: '75', VOLAT_MIN: '60', EXIT: 'chand2', MAXD: '20', FILTER: '', STOPFILL: 'close', WARMUP: String(WU) };
    for (const k of ['DAYGATE', 'DAYGATE_SHIFT', 'DAYGATE_MODE', 'DIP', 'HALFREL', 'BEAR_MODE', 'BEAR_LAG', 'VOLCAP', 'EQGATE', 'EQGATE_SRC', 'ROTATE', 'COST_X', 'PARK', 'DIV', 'DIV_TRADES', 'EQUITY_OUT', 'TAKEN_OUT', 'SUMMARY_OUT', 'WARMUPS', 'YEARRUNS', 'LISTK', 'ALLFIRE', 'CAPITAL', 'GATE', 'NOLOCK', 'LIST_TRIG', 'BENCH0050', 'PANIC_SELL', 'HALFSIG']) delete base[k];
    const run = (tag, extra) => {
        const r = spawnSync(process.execPath, ['--max-old-space-size=3000', FILE, NS, '2'], { env: { ...base, ...extra, SUMMARY_OUT: P(`s_${tag}.json`) }, encoding: 'utf8', timeout: 420000, maxBuffer: 64 << 20 });
        return { r, s: rj(P(`s_${tag}.json`)), out: (r.stdout || '') + (r.stderr || '') };
    };
    const runAsync = (tag, extra) => new Promise(res => {
        const ch = spawn(process.execPath, ['--max-old-space-size=3000', FILE, NS, '2'], { env: { ...base, ...extra, SUMMARY_OUT: P(`s_${tag}.json`) } });
        let out = ''; ch.stdout.on('data', b => { out += b; }); ch.stderr.on('data', b => { out += b; });
        ch.on('close', code => res({ r: { status: code }, s: rj(P(`s_${tag}.json`)), out }));
    });
    // 五份快取平行建(各自的 EXIT / HALFREL;建完順便跑一次單一起點)
    const caches = {
        c2: { EXIT: 'chand2' }, tp: { EXIT: 'chand2tp999' }, bh: { EXIT: 'chand2be999half999' },
        h5: { EXIT: 'chand2be5half5', CAPITAL: '1000000000' }, h5r: { EXIT: 'chand2be5half5', HALFREL: '1', CAPITAL: '1000000000' },
    };
    const built = {};
    await Promise.all(Object.entries(caches).map(async ([k, e]) => {
        built[k] = await runAsync(`build_${k}`, { ...e, TRADES_CACHE: P(`c_${k}.json`), EQUITY_OUT: P(`eq_${k}.json`), TAKEN_OUT: P(`tk_${k}.json`) });
    }));
    const B = built.c2;
    ok('🚧 基準跑得起來', B.r.status === 0 && B.s && B.s.n > 5, `status=${B.r.status} ${B.out.slice(-300)}`);

    // ⓐ 到不了的尾巴 == chand2
    const tr = k => (rj(P(`c_${k}.json`)) || {}).trades || null;
    const T2 = tr('c2'), Ttp = tr('tp'), Tbh = tr('bh');
    const strip = a => a && JSON.stringify(a.map(t => ({ ...t, hf: 0 })));
    ok('ⓐ chand2tp999 == chand2(交易清單逐筆相同、成績相同)', built.tp.r.status === 0 && T2 && Ttp && T2.length > 50 && JSON.stringify(Ttp) === JSON.stringify(T2) && built.tp.s.cum === B.s.cum,
        `status=${built.tp.r.status} n=${Ttp && Ttp.length} vs ${T2 && T2.length} cum ${built.tp.s && built.tp.s.cum} vs ${B.s && B.s.cum} ${built.tp.out.slice(-200)}`);
    ok('ⓐ2 chand2be999half999 == chand2(保本 / 先賣一半到不了 → 跟沒有一樣)', built.bh.r.status === 0 && Tbh && strip(Tbh) === strip(T2) && built.bh.s.cum === B.s.cum,
        `status=${built.bh.r.status} n=${Tbh && Tbh.length} cum ${built.bh.s && built.bh.s.cum} vs ${B.s && B.s.cum} ${built.bh.out.slice(-200)}`);
    const T5 = tr('h5');
    ok('ⓐ3 chand2be5half5 真的有先賣一半(hf)、跟 chand2 不同', built.h5.r.status === 0 && T5 && T5.some(t => t.hf === 1) && JSON.stringify(T5) !== JSON.stringify(T2), `status=${built.h5.r.status} ${built.h5.out.slice(-200)}`);

    // ⓑ cash 模式 + 前一天空頭日期檔 == BEAR_MODE=cash BEAR_LAG=1
    const L = lagDays(tw, regimeOf(twR.map(r => r.c)));
    const fBear = W('bear.json', L.bear), bearWin = L.bear.filter(d => d >= win[0]).length;
    ok('ⓑ0 窗口裡真的有空頭日(⛔ 0 天的話下面那條沒鑑別力)', bearWin > 5, `${bearWin} 天`);
    const RC = { TRADES_CACHE: P('c_c2.json'), PARK: 'idle' };
    const A1 = run('a1', { ...RC, BEAR_MODE: 'cash', BEAR_LAG: '1', EQUITY_OUT: P('eq_a1.json') });
    const A1x = run('a1x', { ...RC, DAYGATE: fBear, DAYGATE_MODE: 'cash', EQUITY_OUT: P('eq_a1x.json') });
    const P0 = run('p0', { ...RC, EQUITY_OUT: P('eq_p0.json') });
    const eqRows = f => (rj(f) || {}).rows || [];
    const ea1 = eqRows(P('eq_a1.json')), ea1x = eqRows(P('eq_a1x.json'));
    ok('ⓑ DAYGATE_MODE=cash + 空頭日期檔 == BEAR_MODE=cash BEAR_LAG=1(成績 + 逐日淨值逐位相同)',
        A1.r.status === 0 && A1x.r.status === 0 && A1.s && A1x.s && A1.s.cum === A1x.s.cum && A1.s.n === A1x.s.n && A1.s.park === A1x.s.park && ea1.length > 100 && JSON.stringify(ea1) === JSON.stringify(ea1x),
        `${A1.r.status}/${A1x.r.status} cum ${A1.s && A1.s.cum} vs ${A1x.s && A1x.s.cum} park ${A1.s && A1.s.park} vs ${A1x.s && A1x.s.park} ${A1x.out.slice(-200)}`);
    ok('ⓑ2 而且真的跟不換現金不一樣(空頭那幾天 0050 換成現金)', P0.s && A1.s && (P0.s.park !== A1.s.park || P0.s.cum !== A1.s.cum) && A1x.s.daygate && A1x.s.daygate.reb > 0, JSON.stringify(A1x.s && A1x.s.daygate));
    const bearSet = new Set(L.bear), cashOnBear = ea1x.filter(r => bearSet.has(r.d)), parkOnBear = cashOnBear.filter(r => r.park > 0).length;
    ok('ⓑ3 空頭那幾天收盤 0050 是 0(全部放現金)', cashOnBear.length > 5 && parkOnBear === 0, `空頭日 ${cashOnBear.length} 天、還有 0050 的 ${parkOnBear} 天`);

    // ⓒ half
    const gdays = win.filter((_, k) => k % 3 === 0), fG = W('g3.json', gdays), gSet = new Set(gdays);
    const H = run('half', { ...RC, DAYGATE: fG, DAYGATE_MODE: 'half', TAKEN_OUT: P('tk_half.json') });
    const tk = rj(P('tk_half.json')) || [];
    const onG = tk.filter(t => gSet.has(t.d)), offG = tk.filter(t => !gSet.has(t.d));
    ok('ⓒ half:那幾天買的每一筆都是一半(75,000)、其他天整筆(150,000)',
        H.r.status === 0 && onG.length > 0 && offG.length > 0 && onG.every(t => t.amt === 75000) && offG.every(t => t.amt === 150000),
        `${H.r.status} 那幾天 ${onG.length} 筆(${[...new Set(onG.map(t => t.amt))].join(',')})・其他 ${offG.length} 筆(${[...new Set(offG.map(t => t.amt))].join(',')}) ${H.out.slice(-200)}`);
    ok('ⓒ2 half 的成績跟不設不同、summary 記到減半筆數', H.s && P0.s && H.s.cum !== P0.s.cum && H.s.daygate && H.s.daygate.mode === 'half' && H.s.daygate.half === onG.length, JSON.stringify(H.s && H.s.daygate));

    // ⓓ parkhalf
    const PH = run('ph', { ...RC, DAYGATE: fG, DAYGATE_MODE: 'parkhalf', EQUITY_OUT: P('eq_ph.json') });
    // ⚠️ 測試資料的 0050 比加權晚開始 → 0050 還沒有價的那幾天本來就停不了(現金 100 萬)→ 從第一次停 0050 那天起才算
    const eph = eqRows(P('eq_ph.json')), p1 = (eph.find(r => r.park > 0) || {}).d || '9999', inW = eph.filter(r => r.d >= win[0] && r.d >= p1);
    const gBad = inW.filter(r => gSet.has(r.d) && Math.abs(r.park - r.cash) > 0.015 * (r.park + r.cash) + 2);
    const oBad = inW.filter(r => !gSet.has(r.d) && r.cash > 2);
    ok('ⓓ parkhalf:那幾天收盤 0050 ≈ 現金(差 ≤ 閒錢 1.5%)', PH.r.status === 0 && inW.length > 100 && inW.filter(r => gSet.has(r.d)).length > 30 && gBad.length === 0, `${PH.r.status} 不合的 ${gBad.length} 天,例 ${JSON.stringify(gBad[0] || {})} ${PH.out.slice(-200)}`);
    ok('ⓓ2 其他天收盤現金 ≈ 0(照常全部停 0050)', oBad.length === 0, `現金留著的 ${oBad.length} 天,例 ${JSON.stringify(oBad[0] || {})}`);

    // ⓔ HALFREL(錢很多 = 不會因為買不起而挑到不同的股票)
    const h0 = built.h5, h1 = built.h5r, e0 = eqRows(P('eq_h5.json')), e1 = eqRows(P('eq_h5r.json'));
    const early = e0.filter((r, k) => e1[k] && e1[k].d === r.d && e1[k].cash > r.cash + 1000).length;
    ok('ⓔ HALFREL:成交筆數 / 總損益一樣(只差錢回來的時間)', h0.r.status === 0 && h1.r.status === 0 && h0.s && h1.s && h0.s.n === h1.s.n && Math.abs(h0.s.cum - h1.s.cum) <= 1, `n ${h0.s && h0.s.n} vs ${h1.s && h1.s.n} cum ${h0.s && h0.s.cum} vs ${h1.s && h1.s.cum} ${h1.out.slice(-200)}`);
    ok('ⓔ2 最後現金一樣、中間有幾天現金比較多(先賣那一半提早回來)', e0.length > 100 && e1.length === e0.length && Math.abs(e0.at(-1).cash - e1.at(-1).cash) <= 2 && early > 0 && h1.s.halfRel && h1.s.halfRel.early > 0,
        `最後現金 ${e0.at(-1) && e0.at(-1).cash} vs ${e1.at(-1) && e1.at(-1).cash}・多的天數 ${early}・${JSON.stringify(h1.s && h1.s.halfRel)}`);

    // ⓕ DIP(合成的批次檔)
    const k0 = WU + 30, mkB = (a, len, bear, nb, step) => ({ t: tw[a], b: tw[a + 1], s: tw[a + len], bear, N: 10, nb, m: tw.slice(a + 1, a + len + 1).map((d, j) => [d, +(1 + step * (j + 1)).toFixed(5)]) });
    const dipF = W('dip.json', { w: 0.1, maxB: 2, cost: 0.44, batches: [mkB(k0, 20, 0, 10, 0.004), mkB(k0 + 5, 20, 1, 5, -0.002), mkB(k0 + 8, 20, 0, 10, 0.001), mkB(k0 + 60, 20, 0, 10, 0.003)] });
    const D1 = run('dip', { ...RC, DIP: dipF, EQUITY_OUT: P('eq_dip.json') });
    const ed = eqRows(P('eq_dip.json')), at = d => ed.find(r => r.d === d), tot = r => r.cash + r.park + r.mv + (r.dip || 0);
    const b1 = mkB(k0, 20, 0, 10, 0.004), rPrev = at(tw[k0]), rB = at(b1.b);
    const amt1 = rPrev ? tot(rPrev) * 0.1 * 1 : NaN, want1 = amt1 * (1 - 0.0022) * b1.m[0][1];
    ok('ⓕ 一批的大小 = 前一天收盤總市值 × 1 成 × 買得到的比例;買進那天的價值照公式', D1.r.status === 0 && rB && Math.abs(rB.dip - want1) <= 4, `${D1.r.status} dip ${rB && rB.dip} vs ${Math.round(want1)} ${D1.out.slice(-300)}`);
    const sd = D1.s && D1.s.dip;
    ok('ⓕ2 同時最多 2 批:第三批(前兩批都還沒賣)不買;四批碰到 4', !!sd && sd.seen === 4 && sd.skipFull === 1 && sd.bought === 3, JSON.stringify(sd));
    const exp = [b1, mkB(k0 + 5, 20, 1, 5, -0.002), mkB(k0 + 60, 20, 0, 10, 0.003)].reduce((a, b) => {
        const prev = at(tw[tw.indexOf(b.t)]); const amt = tot(prev) * 0.1 * (b.nb / 10);
        return a + amt * ((1 - 0.0022) * (1 - 0.0022) * b.m.at(-1)[1] - 1);
    }, 0);
    ok('ⓕ3 損益 = Σ 投入 ×((1 − 0.22%)² × 賣出那天的比值 − 1)', !!sd && Math.abs(sd.pnl - exp) <= 10, `${sd && sd.pnl} vs ${Math.round(exp)}`);
    const rS = at(b1.s), rS1 = at(tw[tw.indexOf(b1.s) + 1]);
    ok('ⓕ4 賣出那天收盤之後那一批不在袋子裡(錢回來)', !!rS && !!rS1 && rS1.dip < rS.dip, `${rS && rS.dip} → ${rS1 && rS1.dip}`);
    const D2 = run('dipb', { ...RC, DIP: dipF, BEAR_MODE: 'cash', BEAR_LAG: '1' });
    ok('ⓕ5 有設 BEAR_MODE 時觸發日是空頭的那批不買', D2.r.status === 0 && D2.s && D2.s.dip && D2.s.dip.skipBear === 1, JSON.stringify(D2.s && D2.s.dip));
    const dipW = W('dipw.json', { w: 0.1, maxB: 3, cost: 0.44, batches: [mkB(10, 20, 0, 10, 0.004)] });
    const D3 = run('dipw', { ...RC, DIP: dipW });
    ok('ⓕ6 窗口內一批都沒碰到(只有暖身期那一批)→ exit 1', D3.r.status === 1 && /一批都沒碰到/.test(D3.out), `${D3.r.status} ${D3.out.slice(-160)}`);

    // ⓖ 組合守門
    const bad = [['bogus', { ...RC, DAYGATE: fG, DAYGATE_MODE: 'bogus' }, /不認得/], ['nodg', { ...RC, DAYGATE_MODE: 'half' }, /要跟 DAYGATE 一起設/],
                 ['nopark', { TRADES_CACHE: P('c_c2.json'), DAYGATE: fG, DAYGATE_MODE: 'parkhalf' }, /要配 PARK=idle/], ['dipf', { ...RC, DIP: dipF, FILTER: 'bear60' }, /DIP 不跟/]];
    for (const [tag, e, re] of bad) { const x = run('bad_' + tag, e); ok(`ⓖ ${tag} → exit 1`, x.r.status === 1 && re.test(x.out), `${x.r.status} ${x.out.slice(-160)}`); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}
// ── ⓗ scripts/regime_wf.sh 在 GitHub 的 bash 設定(-e -o pipefail)下照樣跑得完 ——
//   12/06 第一輪:B0 的 log 沒有 🐻 / 🚦 那幾種行 → `grep | tail` 回 1 → 2004~2010 那個 job 一聲不響地整個結束
//   (本機試跑沒開 -e 所以沒踩到)。這裡用假的 node(不真跑引擎)直接走 rg_board,並把舊的那一行注入回去確認會倒。
{
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rgsh-')), bin = path.join(tmp2, 'bin');
    fs.mkdirSync(bin); fs.mkdirSync(path.join(tmp2, 'log'));
    const fake = (code, line) => fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho "fake engine"\n${line ? `echo "${line}"\n` : ''}exit ${code}\n`, { mode: 0o755 });
    const sh = (src, grp) => spawnSync('bash', ['-eo', 'pipefail', '-c', `export PATH="${bin}:$PATH"; source "${src}"; T="${tmp2}"; NSYM=1; rg_board ${grp} "1,2"; echo REACHED`], { cwd: ROOT, encoding: 'utf8' });
    const SH = path.join(ROOT, 'scripts', 'regime_wf.sh'), cur = fs.readFileSync(SH, 'utf8');
    fake(0, ''); const r1 = sh(SH, 'B0');
    fake(0, '🐻 BEAR_MODE=cash:窗口內空頭 9 天'); const r2 = sh(SH, 'A1');
    fake(1, ''); const r3 = sh(SH, 'B0');
    const old = cur.replace(/\{ (grep -aE [^\n]*?) \|\| true; \} \| tail -4/, '$1 | tail -4'), SHo = path.join(tmp2, 'old.sh');
    fs.writeFileSync(SHo, old); fake(0, ''); const r4 = sh(SHo, 'B0');
    const o = r => `${r.status} ${String(r.stdout).slice(-160)} ${String(r.stderr).slice(-160)}`;
    ok('ⓗ B0(log 沒有 🐻 / 🚦 那幾種行)在 bash -e -o pipefail 下照樣跑完', r1.status === 0 && /REACHED/.test(r1.stdout), o(r1));
    ok('ⓗ2 有那幾種行就印出來', r2.status === 0 && /🐻 BEAR_MODE=cash/.test(r2.stdout) && /REACHED/.test(r2.stdout), o(r2));
    ok('ⓗ3 引擎失敗 → ::error:: + 非 0(⛔ 安靜地過)', r3.status !== 0 && /::error::B0 失敗/.test(r3.stdout) && !/REACHED/.test(r3.stdout), o(r3));
    ok('ⓗ4 注入 12/06 那一版(拿掉 || true)→ 真的一聲不響地倒(這條有鑑別力)', old !== cur && r4.status !== 0 && !/REACHED/.test(r4.stdout) && !/::error::/.test(r4.stdout), o(r4));
    try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch (_) {}
}

// ── ⓘ stage=hb:artifact 本機抓不到(Azure blob 被擋)→ 失靈門檻在 CI 算好、壓成一行印進 log;judge 那步 hb 時不跑
{
    const WF = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'regime_wf.yml'), 'utf8');
    const hbJob = (WF.match(/\n  hb:\n[\s\S]*?(?=\n  judge:)/) || [''])[0];
    ok('ⓘ hb job:只在 stage=hb、拿 cache_run 那次的淨值、--add reg + --replace park、印 HB_REG| / HB_PARK|',
       /if: \$\{\{ inputs\.stage == 'hb' \}\}/.test(hbJob) && /run-id: \$\{\{ inputs\.cache_run \}\}/.test(hbJob)
       && /health_base\.mjs --add reg '🧭 情境切換（觀察中）'/.test(hbJob) && /health_base\.mjs --replace park/.test(hbJob)
       && /'HB_REG\|'/.test(hbJob) && /'HB_PARK\|'/.test(hbJob) && /options: \[[^\]]*\bhb\b[^\]]*\]/.test(WF), hbJob.slice(0, 200));
    ok('ⓘ2 judge 在 stage=hb 時不跑(⛔ 抓不到這一輪的 rg-stats-* 而整輪變紅)', /judge:[\s\S]{0,120}if: \$\{\{ always\(\) && inputs\.stage != 'hb' \}\}/.test(WF), '');
    // ⓘ3 有填 cache_run → judge 先接那一輪的 rg-stats-*,再接這一輪的(順序反了 = 舊的蓋掉新的)
    const jg = (WF.match(/\n  judge:\n[\s\S]*$/) || [''])[0];
    const iOld = jg.indexOf('run-id: ${{ inputs.cache_run }}'), iNew = jg.indexOf('⬇️ 這一輪的統計');
    ok('ⓘ3 judge:有 cache_run 先接那一輪的統計、再用這一輪的蓋過去', iOld > 0 && iNew > iOld && /if: \$\{\{ inputs\.cache_run != '' \}\}/.test(jg), `${iOld} ${iNew}`);
    // ⓘ4 cache_run2(再早一輪)最先接 → 三輪可以一起判;stage=judge = 只重判(什麼回測都不跑:build / exit / d04 / ctrl / hb 都不認得 judge)
    const iOld2 = jg.indexOf('run-id: ${{ inputs.cache_run2 }}');
    const runsOn = k => (WF.match(new RegExp(`\\n  ${k}:\\n[\\s\\S]*?\\n    if: ([^\\n]*)`)) || [])[1] || '';
    ok('ⓘ4 judge 依序接 cache_run2 → cache_run → 這一輪;stage=judge 只跑 judge',
       iOld2 > 0 && iOld2 < iOld && /if: \$\{\{ inputs\.cache_run2 != '' \}\}/.test(jg) && /options: \[[^\]]*\bjudge\b[^\]]*\]/.test(WF)
       && ['build', 'exit', 'd04', 'ctrl', 'hb'].every(k => runsOn(k) && !/judge/.test(runsOn(k)) && !/always\(\)/.test(runsOn(k))), `${iOld2} ${iOld} ${['build', 'exit', 'd04', 'ctrl', 'hb'].map(runsOn).join(' | ')}`);
}

// ── ⓙ stage=plc:一種平移一個 job(PLC1~PLC6,一套約 10 分 → 約 15 分跑完、一種壞掉不拖垮其他幾種),judge 先合(剛好 6 份才合)再判;
//   2004~2010 同一次跑 B0,A1,A2,<placebo> → 題 C 五關一次判完
{
    const WF = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'regime_wf.yml'), 'utf8');
    const board = (WF.match(/\n  board:\n[\s\S]*?(?=\n  # ── 題 B)/) || [''])[0], d04 = (WF.match(/\n  d04:\n[\s\S]*?(?=\n  # ── 對照)/) || [''])[0];
    const jg = (WF.match(/\n  judge:\n[\s\S]*$/) || [''])[0];
    const plcCase = (board.match(/PLC\[1-6\]\)[\s\S]*?;;/) || [''])[0];
    ok('ⓙ plc = PLC1~PLC6 六個 job、PLC 那一段 ⛔ 迴圈跑 6 種;base 照登記有 A1P(A1 的安慰劑,只描述)',
       /'\["PLC1","PLC2","PLC3","PLC4","PLC5","PLC6"\]'/.test(board) && !!plcCase && !/for j in/.test(plcCase) && /'\["A","A2","A1P","HOT","RNG"\]'/.test(board), board.slice(0, 160));
    ok('ⓙ2 PLC<j> 只跑第 j 種平移、統計檔名加 .s<j>(⛔ 6 個 job 互蓋)、不認得的群 → 紅',
       /PLC\[1-6\]\)[\s\S]*?j=\$\{G#PLC\}[\s\S]*?DAYGATE_SHIFT="\$\(rg_shift "\$j"\)"[\s\S]*?mv "\$T\/out\/\$\{s\}_plc__\$w\.json" "\$T\/out\/\$\{s\}_plc__\$w\.s\$j\.json"/.test(board) && /\*\) rg_fail "不認得的群/.test(board), '');
    ok('ⓙ3 plc 也跑 2004~2010:B0,A1,A2,<placebo>(C4 要跟 A1 同一次判)',
       /if: \$\{\{ inputs\.stage == 'all' \|\| inputs\.stage == 'd04' \|\| inputs\.stage == 'plc' \}\}/.test(d04) && /SETS: \$\{\{ inputs\.stage == 'plc' && format\('B0,A1,A2,\{0\}', inputs\.placebo\) \|\| inputs\.d04_sets \}\}/.test(d04), d04.slice(0, 160));
    // ⓙ4 judge 那段合併真的跑一次(bash -e -o pipefail,真的 regime_gate pool):6 份 → 合成 102 條;5 份 → 警告、不合;沒有 → 什麼都不做
    const loop = (jg.match(/\n( *)for f in \/tmp\/all\/\*_plc__\*\.s1\.json; do\n[\s\S]*?\n\1done\n/) || [''])[0];
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'rgplc-'));
    const fakeP = j => ({ win: 'long', from: '2011-01-03', to: '2026-09-24', sum: {}, paths: Array.from({ length: 17 }, (_, i) => ({ from: `p${i}`, fin: 1e6 * (2 + j + i / 10), mdd: -(20 + j), b50fin: 1.1e7 })) });
    const runLoop = (dir) => spawnSync('bash', ['-eo', 'pipefail', '-c', loop.replace(/\/tmp\/all/g, dir) + '\necho LOOP_OK'], { cwd: ROOT, encoding: 'utf8' });
    const d6 = path.join(tmp3, 'six'), d5 = path.join(tmp3, 'five'), d0 = path.join(tmp3, 'none');
    for (const d of [d6, d5, d0]) fs.mkdirSync(d);
    for (const j of [1, 2, 3, 4, 5, 6]) fs.writeFileSync(path.join(d6, `RNGb_plc__long.s${j}.json`), JSON.stringify(fakeP(j)));
    for (const j of [1, 2, 3, 4, 5]) fs.writeFileSync(path.join(d5, `RNGb_plc__long.s${j}.json`), JSON.stringify(fakeP(j)));
    const r6 = runLoop(d6), r5 = runLoop(d5), r0 = runLoop(d0);
    const p6 = fs.existsSync(path.join(d6, 'RNGb_plc__long.json')) ? JSON.parse(fs.readFileSync(path.join(d6, 'RNGb_plc__long.json'), 'utf8')) : null;
    const o3 = r => `${r.status} ${String(r.stdout).slice(-200)} ${String(r.stderr).slice(-200)}`;
    ok('ⓙ4 judge 那段:6 份 → 合成 RNGb_plc__long.json(102 條,judge 讀得到的檔名)', !!loop && r6.status === 0 && /LOOP_OK/.test(r6.stdout) && p6 && p6.paths.length === 102 && p6.sum.n === 102, o3(r6));
    ok('ⓙ5 少一份(5 種平移)→ ::warning:: 不合、整步照常(C3 ⏳,⛔ 安靜地少算)',
       r5.status === 0 && /::warning::RNGb_plc__long 只有 5 種平移/.test(r5.stdout) && !fs.existsSync(path.join(d5, 'RNGb_plc__long.json')), o3(r5));
    ok('ⓙ6 沒有安慰劑檔(base / exit / d04 那幾輪)→ 什麼都不做、不倒', r0.status === 0 && /LOOP_OK/.test(r0.stdout) && fs.readdirSync(d0).length === 0, o3(r0));
    try { fs.rmSync(tmp3, { recursive: true, force: true }); } catch (_) {}
}

console.log();
console.log(fails.length ? `❌ ${fails.length} 條失敗:${fails.join(' / ')}` : '✅ REGIME_PASS(全部通過)');
process.exit(fails.length ? 1 : 0);

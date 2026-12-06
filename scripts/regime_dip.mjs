#!/usr/bin/env node
/**
 * 📉 V82.8.2 大跌撿便宜的歷史批次檔(EXP-20261206-01 題 A 的 A2;給 portfolio_backtest.mjs 的 DIP= 用)
 *
 * 規則 = scripts/dip_pick.mjs 的 RULE(⛔ 這裡不另寫一份、⛔ 調):加權收盤對收盤跌 ≥ X% → 熱門股(近 20 日平均成交金額前 U)當天跌最多 N 檔
 *   → 下一個交易日開盤買(開盤 ≥ 昨收 ×(1 + 漲停 − 0.3%)買不到、不遞補)→ 觸發後第 H 個交易日收盤賣。名單 = dipleader_probe lists().RSlo(dip_pick 同一支)。
 * 這支只多做一件事:把每一批「每天收盤值多少」算出來(買得到的那幾檔等金額,含除權息還原、⛔ 扣成本 —— 成本由引擎扣),引擎才畫得出逐日市值。
 *   ・持有期間碰到價格斷崖(還原不了的分割 / 資料洞)的那一檔 → 當成沒買(同 dipleader retOf 回 null 的那幾檔,錢留著);有幾檔記在 cut
 *   ・中途停牌沒有價 → 沿用最近一次收盤
 *   ・資料最後一天還沒到賣出日的批:s = 推估不到 → 寫 9999-12-31(引擎在最後一天照市值結清)
 *
 * 用法:DATA_DIR=<d16|d04> DIV=<…/_div16.json> [END=YYYY-MM-DD] node --max-old-space-size=6000 scripts/regime_dip.mjs out.json
 *       node scripts/regime_dip.mjs --selftest
 */
import fs from 'fs';
import path from 'path';
import { RULE } from './dip_pick.mjs';

const limitOf = d => d < '2015-06-01' ? 0.07 : 0.10;
const r5 = x => Math.round(x * 1e5) / 1e5;

/** 一批的逐日價值。list = [S](dipleader lists().RSlo);i = 觸發日索引。回 {nb, cut, lock, m:[[日期, 比值]]} */
export function batchSeries(ctx, list, i, H = RULE.H) {
    const cal = ctx.cal, n = cal.length, a = i + 1, e = Math.min(n - 1, i + H);
    if (a >= n) return { nb: 0, cut: 0, lock: 0, m: [] };
    const held = []; let lock = 0, cut = 0;
    for (const S of list) {
        const o = S.O[a];
        if (!(o > 0) || !(S.C[i] > 0)) { cut++; continue; }
        if (o * S.F[a] >= S.C[i] * (1 + limitOf(cal[a]) - 0.003)) { lock++; continue; }
        if (S.jump && S.jump[e] > i) { cut++; continue; }                 // 持有期間有價格斷崖 → 當成沒買
        held.push(S);
    }
    const m = [];
    if (held.length) {
        const f = held.map(() => 1), last = held.map(S => 1);
        for (let k = a; k <= e; k++) {
            let s = 0;
            held.forEach((S, q) => {
                if (k > a) f[q] *= S.F[k] > 0 ? S.F[k] : 1;
                if (S.C[k] > 0) last[q] = S.C[k] * f[q] / S.O[a];
                s += last[q];
            });
            m.push([cal[k], r5(s / held.length)]);
        }
    }
    return { nb: held.length, cut, lock, m };
}

export async function build(DATA, DIV, opt = {}) {
    const { loadCtx } = await import('./leader_probe.mjs');
    const { idxRet, dropEvents, lists } = await import('./dipleader_probe.mjs');
    const { loadPx } = await import('./lib_totalreturn.mjs');
    const ctx = loadCtx(DATA, DIV), cal = ctx.cal, n = cal.length;
    const tm = new Map(loadPx(DATA, '^TWII').map(x => [x.d, x.c])), twc = cal.map(d => tm.get(d));
    const D = dropEvents(idxRet(twc), RULE.X), cache = new Map(), batches = [];
    for (const i of [...D.set].sort((x, y) => x - y)) {
        if (i < 1 || i + 1 >= n) continue;
        const L = lists(ctx, i, cache).RSlo || [];
        const r = batchSeries(ctx, L, i, RULE.H);
        batches.push({ t: cal[i], b: cal[i + 1], s: i + RULE.H < n ? cal[i + RULE.H] : '9999-12-31', bear: ctx.bear[i] ? 1 : 0, N: RULE.N, nb: r.nb, lock: r.lock, cut: r.cut, m: r.m });
    }
    return { rule: { ...RULE }, w: RULE.W, maxB: RULE.maxB, cost: 0.44, from: cal[0], to: cal[n - 1], stocks: ctx.stocks.length, batches };
}

function selftest() {
    let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? '  ✅ ' : '  ❌ ') + m); c ? ok++ : bad++; };
    const n = 80, cal = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10));
    const mk = (o, c, F, jump) => ({ O: Float64Array.from(o), C: Float64Array.from(c), F: Float64Array.from(F || Array(n).fill(1)), jump: jump || new Int32Array(n).fill(-1) });
    const flat = v => Array(n).fill(v);
    // A:開盤 10 買、之後每天收盤 +1%;B:開盤接近漲停(買不到);C:第 15 天除息(因子 1.05)收盤不變
    const cA = flat(10).map((v, k) => k <= 10 ? 10 : 10 * Math.pow(1.01, k - 10)), A = mk(flat(10), cA);
    const oB = flat(10); oB[11] = 10.98; const B = mk(oB, flat(10));
    const fC = Array(n).fill(1); fC[15] = 1.05; const C = mk(flat(20), flat(20), fC);
    const r = batchSeries({ cal }, [A, B, C], 10, 40);
    t(r.nb === 2 && r.lock === 1, `① 開盤 ≥ 昨收 ×(1 + 漲停 − 0.3%)買不到、不遞補(買到 ${r.nb}、買不到 ${r.lock})`);
    t(r.m[0][0] === cal[11] && r.m.length === 40 && r.m.at(-1)[0] === cal[50], '② 序列從買進日(觸發隔天)到觸發後第 40 個交易日');
    const a11 = cA[11] / 10, want0 = (a11 + 1) / 2;
    t(Math.abs(r.m[0][1] - r5(want0)) < 1e-9, `③ 買進日那天 = 兩檔(收盤 ÷ 開盤)的平均(${r.m[0][1]})`);
    const k15 = r.m.find(x => x[0] === cal[15])[1], k14 = r.m.find(x => x[0] === cal[14])[1];
    t(k15 > k14 + 0.02, '④ 除息那天把還原因子算進去(價格沒動、價值多 5% 的一半)');
    // 斷崖:D 在持有期間有 jump → 當成沒買
    const jD = new Int32Array(n).fill(-1); for (let k = 30; k < n; k++) jD[k] = 30; const Dd = mk(flat(10), flat(10), null, jD);
    const r2 = batchSeries({ cal }, [A, Dd], 10, 40);
    t(r2.nb === 1 && r2.cut === 1, '⑤ 持有期間有價格斷崖的那一檔當成沒買(錢留著)');
    // 停牌:E 第 20~25 天沒有價 → 沿用
    const cE = flat(10); for (let k = 20; k <= 25; k++) cE[k] = 0; cE[19] = 12; const E = mk(flat(10), cE);
    const r3 = batchSeries({ cal }, [E], 10, 40);
    t(r3.m.find(x => x[0] === cal[22])[1] === 1.2, '⑥ 中途停牌沿用最近一次收盤');
    // 資料尾巴:觸發在倒數第 5 天 → 序列只到最後一天
    const r4 = batchSeries({ cal }, [A], n - 5, 40);
    t(r4.m.length === 4 && r4.m.at(-1)[0] === cal[n - 1], '⑦ 還沒到賣出日就沒資料 → 序列到最後一天為止');
    console.log(`\n${bad ? '❌' : '✅'} regime_dip selftest ${ok}/${ok + bad}`);
    return bad ? 1 : 0;
}

const _isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (_isMain) {
    if (process.argv.includes('--selftest')) process.exit(selftest());
    const out = process.argv[2], DATA = process.env.DATA_DIR, DIV = process.env.DIV;
    if (!out || !DATA) { console.error('用法:DATA_DIR=… DIV=… node scripts/regime_dip.mjs out.json'); process.exit(1); }
    const j = await build(DATA, DIV);
    if (j.stocks < 500 || !j.batches.length) { console.error(`🚨 資料不夠(${j.stocks} 檔、${j.batches.length} 批)`); process.exit(1); }
    fs.writeFileSync(out, JSON.stringify(j));
    const B = j.batches, got = B.filter(b => b.nb > 0);
    console.log(`📉 ${j.from} ~ ${j.to}・${j.stocks} 檔:${B.length} 批(買得到的 ${got.length}・觸發日是空頭 ${B.filter(b => b.bear).length}・買不到 ${B.reduce((a, b) => a + b.lock, 0)} 檔次・斷崖 / 沒價 ${B.reduce((a, b) => a + b.cut, 0)} 檔次)→ ${out}`);
    const done = got.filter(b => b.s !== '9999-12-31' && b.m.length);
    if (done.length) { const rs = done.map(b => b.m.at(-1)[1] - 1); console.log(`   抱滿的 ${done.length} 批平均 ${(rs.reduce((a, b) => a + b, 0) / rs.length * 100).toFixed(2)}%(沒扣成本)・正的 ${rs.filter(x => x > 0).length} 批`); }
}

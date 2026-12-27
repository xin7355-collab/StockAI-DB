/**
 * 📊 條件式機率引擎 —— 分桶與三分類的**唯一一份定義**(V77.4.6)
 *
 * 使用者:「我目前有那麼多種回測,我想你用機率計算每個個股他的預判上漲、平盤、下跌機率,
 *          機率我還是想要,幫我做」。
 *
 * ⭐⭐ 它是**歷史頻率查表**,⛔ **不是預測模型**:
 *   「歷史上處在同一個狀態的股·日,後來 N 天漲/平/跌各佔幾 %」——
 *   ⛔ 沒有權重、沒有分數、沒有模型(陷阱 #38:顯示給使用者的統計量⛔ 不可被沒驗證過的權重調整過)。
 *
 * ⛔ 六條不可改掉的設計:
 *   ① **平盤 = 扣掉來回成本還是等於沒賺沒賠**(使用者選的口徑):|毛報酬| ≤ 0.44%。
 *      → 「漲」的意思是「**扣完成本真的有賺**」,⛔ 不是「收紅」。
 *   ② **零前視**:進場 = **訊號日尾盤**(收盤前最後那一盤,V72.9.0 鐵則:全站回測唯一的有效進場點);
 *      「創新高」的基準區間⛔ **不含今天**(陷阱 #43)。
 *      ⚠️ 位階 / 振幅 / 大盤 regime **含今天是對的** —— 那是「位置」不是「突破」。
 *      🚨 **V77.4.8 口徑更正**:舊版是「t+1 開盤買 → t+1+h 收盤賣」= **跨 h+1 天**,
 *         所以「1 日」其實是「明開買、後收賣」,⛔ **答不出使用者問的「明天是紅K還是黑K」**。
 *         現在統一成**今收買 → h 天後收盤賣** → `h=1` 就是「明天」,而且跟
 *         `playbook_edge` / `auto_trade.py` / `portfolio_backtest` / `breakout_exit_probe` **同一把尺**。
 *         ⚠️ 尾盤買的既有近似:實際下單是 13:25 左右,跟 13:30 的收盤價有幾分鐘落差(全站共通)。
 *   ③ **一定要有全市場基準率**:實測 20 日「漲 43.5 / 平 5.2 / 跌 51.3」——
 *      隨便買一檔台股扣完成本,**跌本來就比漲多**。⛔ 沒有基準率,44% 會被讀成「這檔很差」。
 *   ④ **樣本不足要說「樣本不足」**,⛔ 不補值、⛔ 不外插、⛔ 不跟隔壁格借。
 *   ⑤ **鎖漲停那天買不到** → 剔除(同本 repo 其他探針)。
 *   ⑥ **分桶公式改了,整張表就要重跑** —— 它跟程式碼綁(同 `_SIGNAL_EDGE`)。
 */

export const FLAT_BAND = 0.44;                 // ① 平盤帶(= 來回成本)
export const HORIZONS = [1, 3, 5, 10, 20];     // 今天尾盤買,抱幾個交易日(1 = 明天收盤)
export const LIMIT_UP = 1.095;                 // ⑤ 鎖漲停判準(收盤 ≥ 昨收 ×1.095)

// ── 桶的定義(⛔ 改任何一個門檻都要重跑) ──
export const POS_CUTS  = [25, 50, 75];         // 一年位階(含今天,那是「位置」)
export const VOL_CUTS  = [33, 67];             // 20 日振幅在自己近一年的位階
export const POS_NAME  = ['谷底 (0~25%)', '偏低 (25~50%)', '偏高 (50~75%)', '高檔 (75~100%)'];
export const VOL_NAME  = ['溫吞', '普通', '很會跳'];
export const NH_NAME   = ['沒有創新高', '創 20~60 日新高', '創 120 日以上新高'];
export const MKT_NAME  = ['大盤在年線之上', '大盤在年線之下'];
export const LABELS    = ['漲', '平', '跌'];

/** 桶 id:pos(4) × vol(3) × nh(3) × mkt(2) = 72 格 */
export const N_CELLS = 4 * 3 * 3 * 2;
export const cellId = (pos, vol, nh, mkt) => ((pos * 3 + vol) * 3 + nh) * 2 + mkt;
export const cellParts = id => ({ mkt: id % 2, nh: (id / 2 | 0) % 3, vol: (id / 6 | 0) % 3, pos: (id / 18 | 0) % 4 });
export const cellName = id => {
    const p = cellParts(id);
    return `${POS_NAME[p.pos]} ・ ${VOL_NAME[p.vol]} ・ ${NH_NAME[p.nh]} ・ ${MKT_NAME[p.mkt]}`;
};

const bucket = (v, cuts) => { let b = 0; for (const c of cuts) if (v >= c) b++; return b; };

/**
 * 算出第 i 根 K 的特徵(⛔ 只吃到 i 為止的資料)。
 * @param {Array} R   [{o,h,l,c,v}]
 * @param {number} i
 * @param {number} mkt 0 = 大盤在年線之上 / 1 = 之下(呼叫端算好傳進來)
 * @returns {{pos,vol,nh,mkt,cell,posPct,volPct,nhN}|null}
 */
export function featuresAt(R, i, mkt) {
    if (!R || i < 250) return null;
    const c = R[i].c; if (!(c > 0)) return null;
    // ② 位階:一年高低(含今天 —— 那是「位置」不是「突破」)
    let hi = -Infinity, lo = Infinity;
    for (let q = i - 249; q <= i; q++) { if (R[q].h > hi) hi = R[q].h; if (R[q].l < lo) lo = R[q].l; }
    if (!(hi > lo)) return null;
    const posPct = (c - lo) / (hi - lo) * 100;
    // 20 日振幅 → 它在近一年(每 1 根一個樣本)裡的百分位
    const amp = j => { let s = 0, m = 0; for (let q = j - 19; q <= j; q++) { const cc = R[q].c; if (cc > 0) { s += (R[q].h - R[q].l) / cc; m++; } } return m ? s / m * 100 : null; };
    const a0 = amp(i); if (a0 == null) return null;
    //   ⚠️ 起點要 `max(19, …)` —— 振幅本身要往回看 20 根,i=250 時 i−249=1 會讀到負索引
    //      (⛔ 這個在 300 根的合成測資上測不出來,是實跑全市場當場炸掉才發現的)
    let below = 0, tot = 0;
    for (let q = Math.max(19, i - 249); q <= i; q++) { const a = amp(q); if (a == null) continue; tot++; if (a <= a0) below++; }
    if (tot < 100) return null;
    const volPct = below / tot * 100;
    // ② 創新高:基準區間⛔ 不含今天(陷阱 #43)
    let nh = 0, nhN = 0;
    for (const N of [120, 60, 20]) {
        let mx = -Infinity; for (let q = i - N; q < i; q++) if (R[q].h > mx) mx = R[q].h;
        if (isFinite(mx) && c > mx) { nhN = N; break; }
    }
    if (nhN >= 120) nh = 2; else if (nhN >= 20) nh = 1;
    const pos = bucket(posPct, POS_CUTS), vol = bucket(volPct, VOL_CUTS);
    return { pos, vol, nh, mkt, cell: cellId(pos, vol, nh, mkt), posPct, volPct, nhN };
}

/** ① 三分類:0=漲 1=平 2=跌(毛報酬,平盤帶 = 來回成本) */
export const labelOf = ret => (ret > FLAT_BAND ? 0 : (ret < -FLAT_BAND ? 2 : 1));

/**
 * ② 進場 = **訊號日收盤**(尾盤買);出場 = h 天後的收盤。回 null = 這一根不能用(鎖漲停 / 資料不夠)。
 *    ⭐ `h = 1` 就是「**明天收盤**」—— 使用者問的「下一個交易日漲跌」。
 *    ⛔ 舊版是 `R[i+1].o → R[i+1+h].c`(跨 h+1 天),已於 V77.4.8 統一,見檔頭 ②。
 * @returns {{ret,mae,mfe}|null}
 */
export function outcomeAt(R, i, h) {
    const n = R.length;
    if (i + h >= n) return null;
    // ⑤ 訊號當天鎖漲停 → **尾盤根本買不到那個價**(掛不到單)→ 剔除
    if (i > 0 && R[i - 1].c > 0 && R[i].c >= R[i - 1].c * LIMIT_UP) return null;
    const e = R[i].c; if (!(e > 0)) return null;
    const x = R[i + h].c; if (!(x > 0)) return null;
    // ⚠️ MAE/MFE 從**買進之後那一根**算起(買在今收,今天剩下的盤中高低跟你無關)
    let mn = Infinity, mx = -Infinity;
    for (let q = i + 1; q <= i + h; q++) { if (R[q].l < mn) mn = R[q].l; if (R[q].h > mx) mx = R[q].h; }
    return { ret: (x - e) / e * 100, mae: (mn - e) / e * 100, mfe: (mx - e) / e * 100 };
}

// ── 一格 → 表裡那一列(V78.1.1 從 prob_probe.mjs 搬進來:prob_factor_probe 也要產同一個 schema,⛔ 不可複製第二份) ──
//   T = { lab:[漲,平,跌], ret:[], mae:[], mfe:[], ex:[] }
//   回 [n, 漲%, 平%, 跌%, P25, 中位, P75, 平均, 獲利因子, MAE中位, MFE中位, 贏大盤%, 超額平均]
export const med = a => { if (!a.length) return 0; const b = Float64Array.from(a).sort(); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
export const qtl = (a, p) => { if (!a.length) return 0; const b = Float64Array.from(a).sort(); return b[Math.min(b.length - 1, Math.max(0, Math.round((b.length - 1) * p)))]; };
export const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
export const pctOf = T => { const s = T.lab[0] + T.lab[1] + T.lab[2]; return s ? T.lab.map(x => +(x / s * 100).toFixed(1)) : [0, 0, 0]; };
export const pfOf = a => { let up = 0, dn = 0; for (const x of a) { if (x > 0) up += x; else dn -= x; } return dn > 0 ? +(up / dn).toFixed(2) : (up > 0 ? 99 : 0); };
export const rowOf = T => {
    const n = T.ret.length;
    if (!n) return null;
    const p = pctOf(T);
    const ex = T.ex;
    return [n, p[0], p[1], p[2],
        +qtl(T.ret, 0.25).toFixed(2), +med(T.ret).toFixed(2), +qtl(T.ret, 0.75).toFixed(2),
        +mean(T.ret).toFixed(2), pfOf(T.ret), +med(T.mae).toFixed(2), +med(T.mfe).toFixed(2),
        // 🆚 ⭐ 這兩欄是「這一格到底有沒有比大盤強」—— ⛔ 少了它,空頭裡的跌深反彈會被讀成選股很強
        ex.length ? +(ex.filter(x => x > 0).length / ex.length * 100).toFixed(1) : null,
        ex.length ? +mean(ex).toFixed(2) : null];
};

// ═══ 📏 V83.1.2 落點區間:照這一檔自己的波動(EXP-20261227-02 方法 A;`scripts/prob_cover_probe.mjs`)═══
//   ⛔ 不用上面那 72 格:那一版整體八成裝到 79%,但很會跳的股票只裝到 67%、牛皮股 90%(EXP-20261227-01)。
export const AMP_CUTS = [1.4, 2.0, 2.8, 4.0];   // 20 日平均振幅(%)分 5 檔 —— 事先登記寫死,⛔ 不看結果調
/** 20 日平均振幅(%)—— 跟 featuresAt 裡的 amp 同一個定義(絕對值,⛔ 不是跟自己比的百分位) */
export const amp20 = (R, i) => { let s = 0; for (let q = i - 19; q <= i; q++) s += (R[q].h - R[q].l) / R[q].c; return s / 20 * 100; };
export const ampBin = (a, cuts = AMP_CUTS) => cuts.reduce((n, c) => n + (a >= c ? 1 : 0), 0);
/** T = App 的 `_RANGE_TABLE`;回抱 h 天的 [P10, P25, P50, P75, P90](%)或 null。App 的 `_rangeQ` 是它的抄本(test_range 逐項比對) */
export function rangeQ(T, R, h) {
    const i = R.length - 1;
    if (!T || i < 19) return null;
    for (let q = i - 19; q <= i; q++) if (!(R[q].h > 0 && R[q].l > 0 && R[q].c > 0)) return null;
    const a = amp20(R, i), k = T.hz.indexOf(h);
    if (!(a > 0.05) || k < 0) return null;
    return T.q[k][ampBin(a, T.cuts)] || null;
}

/** 大盤 regime:加權收盤 < 自己的 200 日均線 = 1(跟 prob_probe 裡那段同一個算法) */
export function mktRegimeMap(rows) {
    const cs = rows.map(r => +r.close), M = new Map();
    for (let i = 200; i < rows.length; i++) {
        let s = 0; for (let q = i - 199; q <= i; q++) s += cs[q];
        M.set(String(rows[i].date).replace(/\//g, '-').slice(0, 10), cs[i] < s / 200 ? 1 : 0);
    }
    return M;
}

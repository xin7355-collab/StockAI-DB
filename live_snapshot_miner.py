#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
全市場即時快照採礦(永豐 Shioaji)→ data/live_quotes.json
─────────────────────────────────────────────────────────────
用途:一次抓「全上市櫃股票 + 台指期(大台TXF/小台MXF)」的即時價/漲跌%/量,
     一個 JSON 供前端:
       ① 🎯 當沖作戰室「全市場當沖強勢榜」(漲幅+量排序,全市場掃)
       ② 💼 庫存 / ⭐ 自選 清單「現價即時基準」(一次讀全市場,免每檔打 Fugle 撞 429)
       ③ 🌙 大盤風向「即時台指期報價」

需 GitHub Secrets(絕不硬編):
  SHIOAJI_API_KEY / SHIOAJI_SECRET_KEY(只做行情不下單 → 免憑證 CA.pfx)

輸出 data/live_quotes.json:
  {
    "updated": ISO時間,
    "ts": "07/13 10:32",
    "idx": { "txf": {"p":23150,"c":0.85,"v":12345}, "mxf": {...},
             "twii": {"p":40388.1,"c":1.73}, "twoii": {...} },   # 📈 V82.0.9 現貨加權 / 櫃買(盤前模式沒有)
    "data": { "2330": {"p":1085.0,"c":1.2,"v":18342}, ... },  # p=價 c=漲跌% v=量
    "dd": "2026-12-04"   # 📅 V82.8.1 資料是哪一天的(每檔最後成交日期最多的那天;算不出來就沒有這欄)
  }

⚠️ 本檔在無網路/無憑證 sandbox 無法實測;請在 GitHub Actions(有 Secrets)Run 看 log 驗證。
"""
import os
import sys
import json
from datetime import datetime, timezone, timedelta

TW = timezone(timedelta(hours=8))
MIN_STOCKS = 300   # 抓到 < 300 檔 = 登入/行情異常 → 不覆寫、不部署(自我修復,保留舊檔)

# 🌅 V73.7.7 盤前模式(台北 08:30~09:00)——台指期 08:45 就開盤,現貨要 09:00。
#   🚨 為什麼要另外開一個模式、而且寫到**不同的檔**:
#      盤前現貨還沒開 → `data` 幾乎抓不到有效價 → 會撞上 MIN_STOCKS 守門 → 整份不產出,
#      連台指期那格也一起沒了(使用者要的正是那 15 分鐘)。
#   ⛔ **絕對不可以為了盤前而放寬 MIN_STOCKS** —— 那個守門是盤中快照的自我保護
#      (抓太少就保留舊檔),放寬會讓「登入異常」的垃圾覆蓋掉好資料,而盤中快照是當沖頁的命脈。
#   ⭐ 正解:盤前**只抓期貨、只寫 live_index.json**,`live_quotes.json` 一個位元組都不碰。
PRE_START_MIN = 8 * 60 + 30
PRE_END_MIN = 9 * 60


def _is_premarket(now=None):
    """台北平日 08:30~09:00 = 期貨已開、現貨未開。
    ⚠️ 排程延遲到 09:00 之後才跑 → 自動走一般模式(那時現貨已開,全市場掃是對的)。"""
    n = now or datetime.now(TW)
    if n.weekday() >= 5:
        return False
    return PRE_START_MIN <= (n.hour * 60 + n.minute) < PRE_END_MIN


def _too_early(now=None):
    """台北平日 08:30 以前 = 現貨與期貨日盤都還沒開 → 快照抓到的全是**昨天的值**。
    🚨 V82.8.1 Cloudflare Worker 台北 08:00 就叫醒這支(workflow 首輪無條件跑一次)→ 以前照樣寫 live_quotes.json:
       內容是昨天收盤 + 昨天的漲跌,時間戳卻是今天 08:02 → App 把昨天收盤當成今天的現價、整個早上不動
       (使用者 12/04「最近怎麼不太跳動現價」)。⛔ 這段時間一個檔都不寫;週末手動測試照常跑。"""
    n = now or datetime.now(TW)
    if n.weekday() >= 5:
        return False
    return (n.hour * 60 + n.minute) < PRE_START_MIN


def _now_str():
    return datetime.now(TW).strftime('%m/%d %H:%M')


def _ts_day(st):
    """Shioaji 快照的 `ts` → 'YYYY-MM-DD'(拿不到回 None)。
    `ts` = 台北牆上時間當成 UTC 的奈秒(stock_futures_night.json 的 `st` 實測:夜盤 05:00 收盤 → 04:59:57、
    日盤 13:45 收 → 13:44:20)。台北 08:00 以後不管當 UTC 或 +8 解讀都是同一天 → 只取日期。"""
    try:
        v = float(st)
        if not (v > 0):
            return None
        return datetime.fromtimestamp(v / 1e9, tz=timezone.utc).strftime('%Y-%m-%d')
    except Exception:
        return None


def _data_day(days, now=None):
    """每檔最後成交的日期 → 這份快照的「資料是哪一天的」(`dd`;出現最多的那天,同票取晚的)。
    🚨 V82.8.1 寫入時間是今天、內容是上一個交易日(12/04 08:02 那份 / 放假日 / 週末手動跑)→ App 看 `dd` 擋掉。
    ⛔ 離今天超過 10 天或在明天以後的日期不算(單位萬一變了,寧可不寫 dd —— App 只會退回看寫入時間,⛔ 不會把好的擋掉)。"""
    n = (now or datetime.now(TW)).date()
    lo, hi = n - timedelta(days=10), n + timedelta(days=1)
    cnt = {}
    for d in days:
        try:
            x = datetime.strptime(str(d), '%Y-%m-%d').date()
        except Exception:
            continue
        if lo <= x <= hi:
            cnt[str(d)] = cnt.get(str(d), 0) + 1
    if not cnt:
        return None
    return max(cnt.items(), key=lambda kv: (kv[1], kv[0]))[0]


def _snap_num(snap, *names):
    """從 snapshot 取第一個非 None 的欄位(不同版本欄名略有差異時容錯)。"""
    for n in names:
        v = getattr(snap, n, None)
        if v is not None:
            return v
    return None


def _near_month(cat):
    """一個期貨類別(如 TXF)取近月(交割日最近且未過期)合約。"""
    today = datetime.now(TW).strftime('%Y/%m/%d')
    best = None
    for c in cat:
        dd = str(getattr(c, 'delivery_date', '') or '')
        if not dd or dd < today:   # 🐛 空交割日的占位/連續合約也要跳過(否則 '' < 任何日期 → 被誤選成近月)
            continue
        if best is None or dd < str(getattr(best, 'delivery_date', '') or '9999'):
            best = c
    return best


def _fetch_index_futures(api):
    """台指期(大台 TXF / 小台 MXF)近月快照。⭐ 盤前與盤中**共用這一份**,⛔ 別複製第二份。"""
    idx = {}
    for tag, sym in (('txf', 'TXF'), ('mxf', 'MXF')):
        try:
            cat = getattr(api.Contracts.Futures, sym, None)
            if cat is None:
                continue
            c = _near_month(cat)
            if c is None:
                continue
            snap = api.snapshots([c])[0]
            cl = _snap_num(snap, 'close')
            cr = _snap_num(snap, 'change_rate')
            tv = _snap_num(snap, 'total_volume', 'volume') or 0
            if cl is not None and float(cl) > 0:
                idx[tag] = {
                    'p': round(float(cl), 2),
                    'c': round(float(cr), 2) if cr is not None else None,
                    'v': int(tv or 0),
                }
        except Exception as e:
            print(f'⚠️ 台指期 {sym} 抓取失敗:{e}')
    return idx


# 📈 V82.0.9 現貨指數(加權 / 櫃買)也放進同一份快照 —— 2026-11-09 09:45 使用者截圖:App 拿上週五的加權漲跌 −4.51%
#   配今天的個股中位數 +2.15%,講成「今天指數被權值股拖累」,實際 0050 / 台指期都漲約 5%(正好相反)。
#   放進快照之後,「大盤 vs 中位數個股」兩個數字出自同一個時間點,而且⛔ 不用每個人自己的富果金鑰。
#   合約依序試:1.5 版代碼 '001' / '101' → 1.7 版 'IX0001' / 'IX0043' → 屬性 TSE001 / OTC101(⛔ 猜不到就不寫)。
#   ⛔ 任何錯只印原因、回空的 —— 不可擋掉股票快照,也⛔ 不算進 MIN_STOCKS。盤前模式⛔ 呼叫(現貨還沒開,會是昨天的值)。
_SPOT_INDEX = (('twii', 'TSE', ('001', 'IX0001'), 'TSE001'), ('twoii', 'OTC', ('101', 'IX0043'), 'OTC101'))


def _index_contract(api, exch, codes, attr):
    """找現貨指數合約(Shioaji 1.5 / 1.7 代碼不同);找不到回 None。"""
    try:
        grp = getattr(api.Contracts.Indexs, exch, None)
    except Exception:
        grp = None
    if grp is None:
        return None
    for code in codes:
        try:
            c = grp[code]
            if c is not None:
                return c
        except Exception:
            pass
    try:
        return getattr(grp, attr, None)
    except Exception:
        return None


def _fetch_spot_index(api):
    """加權 / 櫃買現貨指數快照 → {'twii': {'p':.., 'c':..}, 'twoii': {...}}(抓不到的那個就不寫)。"""
    out, pairs = {}, []
    for tag, exch, codes, attr in _SPOT_INDEX:
        c = _index_contract(api, exch, codes, attr)
        if c is None:
            print(f'⚠️ 找不到 {tag} 指數合約({exch} {"/".join(codes)} / {attr})→ 這一拍不寫 {tag}')
            continue
        pairs.append((tag, c))
    if not pairs:
        return out
    try:
        snaps = api.snapshots([c for _, c in pairs])
    except Exception as e:
        print(f'⚠️ 現貨指數 snapshot 失敗:{type(e).__name__}: {str(e)[:120]}')
        return out
    for (tag, _c), snap in zip(pairs, snaps or []):
        try:
            cl = _snap_num(snap, 'close')
            cr = _snap_num(snap, 'change_rate')
            if cl is None or float(cl) <= 0 or cr is None:
                continue
            out[tag] = {'p': round(float(cl), 2), 'c': round(float(cr), 2)}
        except Exception as e:
            print(f'⚠️ {tag} 指數快照解析失敗:{e}')
    return out



def _usage_line(api, tag=''):
    """📶 2026-10-20 診斷:Shioaji 每天有流量上限,10/19、10/20 兩天 12:50 起快照都回 0 檔、台指期 list index out of range
    (登入正常)→ 懷疑是當天流量用完。把用量印出來,下一次就看得出是不是這個原因(⛔ 不改任何判斷)。"""
    try:
        u = api.usage()
        used, lim = getattr(u, 'bytes', None), getattr(u, 'limit_bytes', None)
        rem = getattr(u, 'remaining_bytes', None)
        mb = lambda x: f'{x / 1e6:,.1f} MB' if isinstance(x, (int, float)) else '?'
        print(f'📶 Shioaji 今日流量{tag}:已用 {mb(used)} / 上限 {mb(lim)} ・剩 {mb(rem)}', flush=True)
    except Exception as e:
        print(f'📶 Shioaji 流量查不到{tag}({type(e).__name__}: {str(e)[:80]})', flush=True)


def main():
    if _too_early():
        print(f'⏰ 台北 {_now_str()}:08:30 以前現貨與期貨日盤都還沒開,抓到的會是昨天的值 → 這一輪不產出任何檔(等 08:45 的迴圈)')
        return
    key = os.environ.get('SHIOAJI_API_KEY', '').strip()
    sec = os.environ.get('SHIOAJI_SECRET_KEY', '').strip()
    if not key or not sec:
        print('❌ 缺 SHIOAJI_API_KEY / SHIOAJI_SECRET_KEY(請設 GitHub Secrets)')
        sys.exit(1)

    import shioaji as sj
    api = sj.Shioaji()
    try:
        api.login(api_key=key, secret_key=sec, fetch_contract=True)
        print('✅ Shioaji 登入成功,抓合約中…')
    except Exception as e:
        print(f'❌ Shioaji 登入失敗:{e}')
        sys.exit(1)
    _usage_line(api)

    # ── 🌅 盤前模式:只抓期貨,⛔ 完全不碰 live_quotes.json ──
    if _is_premarket():
        print('🌅 盤前模式(台北 08:30~09:00):台指期已開盤、現貨還沒 → 只抓期貨')
        idx = _fetch_index_futures(api)
        try:
            api.logout()
        except Exception:
            pass
        # 空過守門:期貨也沒抓到 → 不產出(⛔ 不寫空檔覆蓋掉前一輪)
        if not idx or not any((v or {}).get('p') for v in idx.values()):
            print('❌ 盤前沒抓到有效台指期報價 → 不產出 JSON')
            sys.exit(1)
        payload = {
            'updated': datetime.now(TW).isoformat(),
            'ts': _now_str(),
            'premarket': True,
            'idx': idx,
        }
        with open('live_index.json', 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, separators=(',', ':'))
        print(f'✅ 盤前台指期快照完成:{ {k: v.get("p") for k, v in idx.items()} } → live_index.json')
        return

    # ── 1) 全上市櫃股票合約 ──
    stock_contracts = []
    seen = set()
    try:
        for exch in api.Contracts.Stocks:          # TSE(上市)/ OTC(上櫃)/ OES(興櫃)
            for c in exch:
                code = getattr(c, 'code', None) or ''
                # 🚫 興櫃(OES)排除:無漲跌幅限制,單日可 ±30%↑ 汙染當沖強勢榜,且流動性差不好當沖
                exch_v = getattr(getattr(c, 'exchange', None), 'value', None) or str(getattr(c, 'exchange', ''))
                if 'OES' in str(exch_v).upper():
                    continue
                # ⚠️ 台股權證/ETN 也是 6 碼「純數字」→ 舊版全掃進來(~3 萬檔,爆檔+汙染強勢榜)。
                #    只留:① 一般個股 = 4 碼純數字(1101~9958)② ETF/槓桿反向 = 00 開頭(0050/00878/00632R)
                is_stock = code.isdigit() and len(code) == 4
                is_etf = code.startswith('00') and 4 <= len(code) <= 6
                if (is_stock or is_etf) and code not in seen:
                    seen.add(code)
                    stock_contracts.append((code, c))
    except Exception as e:
        print(f'⚠️ 建股票合約清單出錯:{e}')
    print(f'📋 股票/ETF 合約 {len(stock_contracts)} 檔(已濾除權證/ETN),批次抓快照中…')

    data = {}
    days = []          # 📅 V82.8.1 每檔最後成交的日期 → `dd`
    B = 400
    for i in range(0, len(stock_contracts), B):
        batch = stock_contracts[i:i + B]
        try:
            snaps = api.snapshots([c for _, c in batch])
        except Exception as e:
            print(f'⚠️ 股票 snapshot batch {i} 失敗:{e}')
            continue
        for (code, _c), snap in zip(batch, snaps):
            try:
                cl = _snap_num(snap, 'close')
                cr = _snap_num(snap, 'change_rate')
                tv = _snap_num(snap, 'total_volume', 'volume') or 0
                if cl is None or float(cl) <= 0:
                    continue          # 未成交(停牌/無量)→ 略過,不塞 0 汙染前端
                rec = {'p': round(float(cl), 2), 'v': int(tv or 0)}
                # 🟥 V78.6.7 開盤價(漲停隔天開低提醒要算「今天開在哪」;昨收 = p/(1+c/100))
                op = _snap_num(snap, 'open')
                if op is not None:
                    try:
                        if float(op) > 0:
                            rec['o'] = round(float(op), 2)
                    except Exception:
                        pass
                if cr is not None:
                    rec['c'] = round(float(cr), 2)
                # 🆕 量比(volume_ratio):今日量 vs 均量,>1.5=爆量 → 當沖雷達「有量的強勢股」用
                vr = _snap_num(snap, 'volume_ratio')
                if vr is not None:
                    try: rec['vr'] = round(float(vr), 2)
                    except Exception: pass
                # 🆕 當日振幅%(高-低)/昨收 → 有肉可當沖;昨收 = 今收/(1+漲跌%/100)
                hi = _snap_num(snap, 'high'); lo = _snap_num(snap, 'low')
                if hi is not None and lo is not None and cr is not None:
                    try:
                        pc = float(cl) / (1 + float(cr) / 100.0)
                        if pc > 0:
                            rec['amp'] = round((float(hi) - float(lo)) / pc * 100, 1)
                    except Exception: pass
                data[str(code)] = rec
                days.append(_ts_day(_snap_num(snap, 'ts')))
            except Exception:
                continue
    print(f'✅ 股票快照 {len(data)} 檔')
    dd = _data_day(days)
    _today = datetime.now(TW).strftime('%Y-%m-%d')
    print(f'📅 資料日期 dd={dd}({sum(1 for d in days if d == dd)}/{len(days)} 檔的最後成交在這天)'
          + ('' if dd in (None, _today) else f' ⚠️ 不是今天 {_today}(休市或還沒開盤)→ App 會用收盤價、⛔ 當成今天的現價'))
    if not data:
        _usage_line(api, '(快照 0 檔時)')

    # ── 2) 台指期(大台 TXF / 小台 MXF)近月 ──
    idx = _fetch_index_futures(api)
    print(f'✅ 台指期 idx:{list(idx.keys())}')
    # ── 3) 📈 V82.0.9 現貨指數(加權 / 櫃買)── ⛔ 失敗不影響上面任何東西
    try:
        spot = _fetch_spot_index(api)
        idx.update(spot)
        print(f'✅ 現貨指數:{ {k: v for k, v in spot.items()} or "沒抓到(前端改用富果 / 日線)"}')
    except Exception as e:
        print(f'⚠️ 現貨指數整段失敗:{type(e).__name__}: {str(e)[:120]}')

    try:
        api.logout()
    except Exception:
        pass

    # ── 自我修復:抓太少不覆寫(保留舊檔,下次再補)──
    if len(data) < MIN_STOCKS:
        print(f'❌ 只抓到 {len(data)} 檔(< {MIN_STOCKS})→ 判定行情異常,不產出 JSON(保留舊快照)')
        sys.exit(1)

    payload = {
        'updated': datetime.now(TW).isoformat(),
        'ts': _now_str(),
        'idx': idx,
        'data': data,
    }
    if dd:
        payload['dd'] = dd   # 📅 V82.8.1 資料是哪一天的(App `_liveFresh` 要它等於今天)
    with open('live_quotes.json', 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False, separators=(',', ':'))
    print(f'✅ 全市場即時快照完成:{len(data)} 檔股票 + 台指期 {len(idx)} → live_quotes.json')


def _selftest():
    ok = bad = 0

    def T(c, m):
        nonlocal ok, bad
        if c:
            ok += 1
        else:
            bad += 1
            print('❌', m)
    thu = lambda hh, mm: datetime(2026, 12, 3, hh, mm, tzinfo=TW)    # 2026-12-03 星期四
    sat = lambda hh, mm: datetime(2026, 12, 5, hh, mm, tzinfo=TW)    # 2026-12-05 星期六
    T(thu(8, 2).weekday() == 3 and sat(8, 2).weekday() == 5, '前提:12/03 星期四、12/05 星期六')
    T(_too_early(thu(8, 2)) and not _is_premarket(thu(8, 2)), '08:02(Worker 叫醒那一輪)= 太早 → 不寫任何檔')
    T(_too_early(thu(8, 29)), '08:29 還是太早')
    T(not _too_early(thu(8, 30)) and _is_premarket(thu(8, 30)), '08:30 = 盤前模式(只抓期貨、只寫 live_index.json)')
    T(_is_premarket(thu(8, 59)) and not _too_early(thu(8, 59)), '08:59 還是盤前')
    T(not _too_early(thu(9, 0)) and not _is_premarket(thu(9, 0)), '09:00 = 一般模式(全市場快照)')
    T(not _too_early(thu(15, 0)) and not _is_premarket(thu(15, 0)), '15:00 盤後手動測試照常跑')
    T(not _too_early(sat(8, 2)) and not _is_premarket(sat(8, 2)), '週末手動測試照常跑(⛔ 擋)')
    # 📅 dd:資料是哪一天的(ts 照 stock_futures_night.json 實測的形狀:台北牆上時間當 UTC 的奈秒)
    T(_ts_day(1796360397030000000) == '2026-12-04', 'ts 1796360397030000000(夜盤 04:59:57)→ 2026-12-04')
    T(_ts_day(1796305460629000000) == '2026-12-03', 'ts 1796305460629000000(日盤 13:44:20)→ 2026-12-03')
    T(_ts_day(None) is None and _ts_day(0) is None and _ts_day('x') is None, 'ts 拿不到 → None(⛔ 猜)')
    fri = datetime(2026, 12, 4, 10, 0, tzinfo=TW)
    T(_data_day(['2026-12-04'] * 5 + ['2026-12-03'] * 2, fri) == '2026-12-04', '多數是今天 → dd = 今天')
    T(_data_day(['2026-12-03'] * 7, fri) == '2026-12-03', '08:02 那份(全是昨天收盤)→ dd = 昨天 → App 擋掉')
    T(_data_day(['2026-12-03', '2026-12-04'], fri) == '2026-12-04', '同票取晚的(⛔ 把好的擋掉)')
    T(_data_day([_ts_day(1796305460), None, None], fri) is None, '單位變了(秒不是奈秒 → 1970 年)→ 不寫 dd(⛔ 擋掉好的)')
    T(_data_day([], fri) is None and _data_day(['2026-12-06'] * 3, fri) is None, '沒有 / 明天以後 → 不寫 dd')
    print(f'selftest:{ok} 過 / {bad} 失敗')
    return 1 if bad else 0


if __name__ == '__main__':
    if '--selftest' in sys.argv:
        sys.exit(_selftest())
    main()

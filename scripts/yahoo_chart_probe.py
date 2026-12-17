#!/usr/bin/env python3
"""🔎 2026-12-18 Yahoo chart API 的「前一個收盤」到底是哪一天(只讀、只印 log;沙箱連不到 Yahoo → 在 macro_probe.yml 跑)。

為什麼:App 自己抓美股的 `fetchMassiveUSMarket`(index.html)用 `interval=1d&range=2d`,
  漲跌% = (regularMarketPrice − chartPreviousClose) ÷ chartPreviousClose。
  chartPreviousClose 如果是「圖的第一根之前那一根」,range=2d 就是前前一天 → 畫面上是「兩天」的漲跌。
  同一份檔另外兩支(台股報價 / 台股指數)用 range=1d,沒有這個疑問。
  另外順便看:美股 23 小時交易(2026-12-06 起)之後,美東 20:00~24:00 那幾小時 Yahoo 的最後一根是不是 NaN / 換日。

印什麼:^GSPC / TSM / NVDA 各自 range=1d / 2d / 5d 的 meta(regularMarketPrice、regularMarketTime、chartPreviousClose、
  previousClose、currentTradingPeriod)+ 最後幾根日 K,再判「chartPreviousClose 對到哪一天 = 前幾個交易日」。
⛔ 不寫任何檔、⛔ 不用金鑰。
跑法:python3 scripts/yahoo_chart_probe.py [--selftest]
"""
import json
import sys
from datetime import datetime, timedelta, timezone

SYMS = ['^GSPC', 'TSM', 'NVDA']
RANGES = ['1d', '2d', '5d']
URL = 'https://query1.finance.yahoo.com/v8/finance/chart/{sym}?interval=1d&range={rng}'


def _get(url):
    """curl_cffi(yfinance 本來就裝的)冒充瀏覽器 → (json 或 None, 狀態字)。"""
    try:
        from curl_cffi import requests as cr
        r = cr.get(url, impersonate='chrome', timeout=20)
        if r.status_code != 200:
            return None, f'HTTP {r.status_code}'
        return r.json(), 'ok'
    except Exception as e:   # ⛔ 讓整支當掉:每一格各自印原因
        return None, f'{type(e).__name__}: {str(e)[:80]}'


def bars_of(j):
    """chart JSON → (meta, [(美東日期, 收盤 或 None)])。純函式。"""
    res = (((j or {}).get('chart') or {}).get('result') or [None])[0] or {}
    meta = res.get('meta') or {}
    off = meta.get('gmtoffset') or 0
    ts = res.get('timestamp') or []
    q = (((res.get('indicators') or {}).get('quote') or [{}])[0] or {}).get('close') or []
    out = []
    for i, t in enumerate(ts):
        d = datetime.fromtimestamp(t + off, tz=timezone.utc).strftime('%Y-%m-%d')
        c = q[i] if i < len(q) else None
        out.append((d, c if isinstance(c, (int, float)) else None))
    return meta, out


def et_of(epoch, off):
    """epoch 秒 + 交易所時差(秒)→ 'YYYY-MM-DD HH:MM'。"""
    if not epoch:
        return '—'
    return datetime.fromtimestamp(epoch + (off or 0), tz=timezone.utc).strftime('%Y-%m-%d %H:%M')


def which_back(cpc, valid, last_date):
    """chartPreviousClose 對到哪一根:回 (日期, 第幾個交易日前) 或 (None, None)。純函式。
    valid = 由舊到新的 (日期, 收盤);last_date = regularMarketTime 那天(美東)。前 1 個交易日 = 正確的前一個收盤。"""
    if cpc is None:
        return None, None
    before = [x for x in valid if x[0] < last_date]
    for k, (d, c) in enumerate(reversed(before), 1):
        if c and abs(c - cpc) / c < 1e-4:
            return d, k
    return None, None


def selftest():
    n = 0

    def ok(name, cond, got=None):
        nonlocal n
        n += 1
        print(f"{'✅' if cond else '❌'} {name}" + ('' if cond else f' → {got}'))
        if not cond:
            sys.exit(1)
    base = int(datetime(2026, 12, 14, 14, 30, tzinfo=timezone.utc).timestamp())
    j = {'chart': {'result': [{'meta': {'gmtoffset': -18000, 'regularMarketPrice': 103.0, 'chartPreviousClose': 100.0},
                               'timestamp': [base, base + 86400, base + 2 * 86400],
                               'indicators': {'quote': [{'close': [100.0, 101.0, None]}]}}]}}
    meta, bars = bars_of(j)
    ok('① 日期換成美東、NaN 那根留著是 None', bars == [('2026-12-14', 100.0), ('2026-12-15', 101.0), ('2026-12-16', None)], bars)
    valid = [b for b in bars if b[1] is not None]
    ok('② 前一個收盤對到 12/15 → 前 1 個交易日', which_back(101.0, valid, '2026-12-16') == ('2026-12-15', 1))
    ok('③ chartPreviousClose 是 12/14 → 前 2 個交易日(= 兩天的漲跌)', which_back(100.0, valid, '2026-12-16') == ('2026-12-14', 2))
    ok('④ 對不到 → (None, None)', which_back(55.0, valid, '2026-12-16') == (None, None))
    print(f'🧪 selftest {n} 條全過')


def main():
    now = datetime.now(timezone.utc)
    print(f"🕐 現在 UTC {now:%Y-%m-%d %H:%M}・台北 {(now + timedelta(hours=8)):%m/%d %H:%M}")
    for sym in SYMS:
        print(f"\n━━ {sym} ━━")
        ref = None
        got = {}
        for rng in RANGES:
            j, st = _get(URL.format(sym=sym.replace('^', '%5E'), rng=rng))
            if j is None:
                print(f"  range={rng}: ⛔ {st}")
                continue
            meta, bars = bars_of(j)
            got[rng] = (meta, bars)
            off = meta.get('gmtoffset')
            ctp = meta.get('currentTradingPeriod') or {}
            per = ' ・'.join(f"{k} {et_of((ctp.get(k) or {}).get('start'), off)[11:]}~{et_of((ctp.get(k) or {}).get('end'), off)[11:]}"
                             for k in ('pre', 'regular', 'post') if ctp.get(k))
            print(f"  range={rng}: 價 {meta.get('regularMarketPrice')}・成交時間(美東){et_of(meta.get('regularMarketTime'), off)}"
                  f"・chartPreviousClose {meta.get('chartPreviousClose')}・previousClose {meta.get('previousClose')}"
                  f"・prepost資料 {meta.get('hasPrePostMarketData')}")
            print(f"     今天的時段(美東):{per or '—'}")
            print(f"     日 K(美東日期, 收盤):{bars[-4:]}")
        if '5d' in got:
            meta5, bars5 = got['5d']
            valid = [b for b in bars5 if b[1] is not None]
            last_date = et_of(meta5.get('regularMarketTime'), meta5.get('gmtoffset'))[:10]
            ref = [x for x in valid if x[0] < last_date]
            ref = ref[-1] if ref else None
            print(f"  ⭐ 正確的前一個收盤(regularMarketTime 那天之前最後一根有效收盤):{ref}")
            nan_tail = bool(bars5) and bars5[-1][1] is None
            print(f"  🔎 最後一根是 NaN:{'是' if nan_tail else '否'}")
            for rng in RANGES:
                if rng not in got:
                    continue
                m = got[rng][0]
                d, k = which_back(m.get('chartPreviousClose'), valid, last_date)
                px, cpc = m.get('regularMarketPrice'), m.get('chartPreviousClose')
                app_pct = (px - cpc) / cpc * 100 if (px and cpc) else None
                ok_pct = (px - ref[1]) / ref[1] * 100 if (px and ref and ref[1]) else None
                line = f"  📐 range={rng}:chartPreviousClose 對到 {d or '對不到'}" + (f"(前 {k} 個交易日)" if k else '')
                if app_pct is not None:
                    line += f"・App 會算 {app_pct:+.2f}%"
                if ok_pct is not None:
                    line += f" vs 正確 {ok_pct:+.2f}%"
                print(line)
    print('\n✅ 探針跑完(只讀、只印)')


if __name__ == '__main__':
    if '--selftest' in sys.argv:
        selftest()
    else:
        main()

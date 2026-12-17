#!/usr/bin/env python3
"""🇺🇸 2026-12-18 美東 20:00~24:00「Yahoo 回前一天 / 最後一根 NaN」的兩條路(美股 23 小時交易那次一起查到的)

為什麼(GitHub Actions 真 log):
  - 每日採礦 12/16 台北 11:49 那輪 macro_cache 的台積電 / 日月光 / 聯電 / 輝達 / 蘋果 / 微軟整排 `nan`,13:21 照樣部署
    → json.dump 預設寫字面 NaN → 手機 JSON.parse 整份失敗(美股那一排、加權歷史讀不到)。
  - 板塊對標 12/10 台北 09:55 那輪輝達 / 台積電 ADR 用 12/08 那根(方向翻掉),12/16 兩輪用 12/14;
    而且「全部失敗用上一份」讀的是 macro_cache.json(裡面根本沒有 sector_etfs)→ 從來沒作用過。
  11 月(夜盤還沒開)同一個時段就出現過 → 是 Yahoo 的老毛病,總經那份早有「日期不可倒退」,這兩條沒有。

⛔ 釘住(網路全換假的):
  Ⓐ miner.fetch_us_macro_cache
    ① 最後一根 NaN → 用前一根有效收盤(日期、收盤、漲跌都是那一根的)
    ② 檔案 ⛔ 字面 NaN / Infinity(嚴格解析讀得了);別的格子出現 NaN 也掃成 null
    ③ 本機上一份同一格比較新 → 保留上一份、error 寫「來源回舊資料(…),已保留 … 的值」
    ④ 決定性對照:上一份比較舊 → 照新的
  Ⓑ macro_miner.fetch_sector_etfs(prev, ref_date)
    ⑤ 美國掛牌的成分日期比美股指數那天舊 → 這一輪不算、權重重分配、err 寫原因
    ⑥ 整組都舊 → 用上一份(呼叫端傳的 macro_risk 那份)+ stale + 原因
    ⑦ 韓股(.KS)⛔ 比(交易日不同)
    ⑧ 決定性對照:同一批資料、基準日 = 成分那天 → 照算;沒有基準日 → 跟以前一樣
INJECT=1:拿掉有效列 / 拿掉不倒退 / 拿掉 NaN 防線 / 拿掉板塊守門 / 上一份改回舊讀法 / 韓股也比 → 每一種都要紅
"""
import io
import json
import math
import os
import sys
import tempfile
import types
from contextlib import redirect_stdout
from datetime import date as _date, datetime as _dt, timezone as _tz
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault('SKIP_GLOBAL', '1')
SRC = (ROOT / 'macro_miner.py').read_text(encoding='utf-8')
MSRC = (ROOT / 'miner.py').read_text(encoding='utf-8')
NAN = float('nan')


def load(src, path, name):
    mod = types.ModuleType(name)
    mod.__file__ = str(path)
    exec(compile(src, str(path), 'exec'), mod.__dict__)
    return mod


def _restore(saved):
    for k, v in saved.items():
        if v is None:
            sys.modules.pop(k, None)
        else:
            sys.modules[k] = v


class _TS:
    def __init__(self, d):
        self._d = d

    def date(self):
        return self._d


class _Row(dict):
    def __init__(self, d, c):
        super().__init__(Close=c)
        self.name = _TS(d)


class _Hist:
    def __init__(self, rows):
        self.iloc, self.empty = rows, not rows

    def __len__(self):
        return len(self.iloc)


def _strict(text):
    """跟手機 JSON.parse 一樣嚴格:NaN / Infinity → 例外。"""
    def bad(c):
        raise ValueError(f'字面 {c}')
    return json.loads(text, parse_constant=bad)


def miner_run(msrc, prev=None, us02y_nan=False):
    """跑一次 miner.fetch_us_macro_cache:Cboe 全部 403 → yfinance 備援;yfinance 每個代號回 12/14 100、12/15 101、12/16 NaN。"""
    yf = types.ModuleType('yfinance')
    yf.Ticker = lambda t: types.SimpleNamespace(history=lambda **kw: _Hist(
        [_Row(_date(2026, 12, 14), 100.0), _Row(_date(2026, 12, 15), 101.0), _Row(_date(2026, 12, 16), NAN)]))
    lq = types.SimpleNamespace(
        cboe_quotes=lambda gate, tickers: ({}, {tk: 'Cboe 斷路中:HTTP 403' for tk in tickers}),
        us_cash_intraday=lambda d, now=None: '', make_gate=lambda: None, CBOE_STOPPED_MARK='其他的已到')
    saved = {k: sys.modules.get(k) for k in ('yfinance', 'lib_quotes')}
    sys.modules['yfinance'], sys.modules['lib_quotes'] = yf, lq
    cwd, tmp = os.getcwd(), tempfile.mkdtemp(prefix='usstale-')
    try:
        MI = load(msrc, ROOT / 'miner.py', 'miner_usstale')
        MI.call_with_timeout = lambda fn, sec, default: fn()
        MI._us02y_official = ((lambda result, gate: result.__setitem__('us02y', {'date': '2026-12-15', 'close': NAN}))
                              if us02y_nan else (lambda result, gate: None))
        MI._index_long_official = lambda key, result, gate, _get=None: None
        if prev is not None:
            Path(tmp, 'macro_cache.json').write_text(json.dumps(prev), encoding='utf-8')
        os.chdir(tmp)
        with redirect_stdout(io.StringIO()):
            MI.fetch_us_macro_cache(_gate=object(), _get=lambda *a, **k: None, _qgate=object(),
                                    _now=_dt(2026, 12, 16, 4, 0, tzinfo=_tz.utc))
        return Path(tmp, 'macro_cache.json').read_text(encoding='utf-8'), MI
    finally:
        os.chdir(cwd)
        _restore(saved)


def sector_run(src, dates, ref, prev=None):
    """跑一次 macro_miner.fetch_sector_etfs:每個代號回 (100, 1.0),資料日 = dates.get(代號, '2026-12-15')。"""
    saved = {k: sys.modules.get(k) for k in ('yfinance',)}
    sys.modules['yfinance'] = types.ModuleType('yfinance')
    try:
        M = load(src, ROOT / 'macro_miner.py', 'macro_usstale')
        chg = {'SOXX': 2.0, 'TSM': -3.0}

        def fake(tk, nm):
            M._YF_LAST_DATE[tk] = dates.get(tk, '2026-12-15')
            return 100.0, chg.get(tk, 1.0), None
        M._fetch_cboe_close = fake
        M._fetch_yf_close = fake
        with redirect_stdout(io.StringIO()):
            return M.fetch_sector_etfs(prev, ref) if (prev is not None or ref is not None) else M.fetch_sector_etfs()
    finally:
        _restore(saved)


def run(src, msrc, quiet=False):
    fails = []

    def ok(name, cond, extra=''):
        if not quiet:
            print(f"{'✅' if cond else '❌'} {name}" + (f'  → {extra}' if not cond else ''))
        if not cond:
            fails.append(name)

    # ── Ⓐ miner.fetch_us_macro_cache
    txt, MI = miner_run(msrc)
    try:
        mc = _strict(txt)
        strict_ok = True
    except ValueError as e:
        mc, strict_ok = json.loads(txt), False
    sp = mc.get('sp500') or {}
    ok('① 最後一根 NaN → 用前一根有效收盤(12/15 101、前一天 100、+1%)',
       sp.get('date') == '2026-12-15' and sp.get('close') == 101.0 and sp.get('prev') == 100.0 and sp.get('chg_pct') == 1.0, sp)
    ok('① 台積電 / 輝達(那天整排 nan 的那幾格)也是', all((mc.get(k) or {}).get('date') == '2026-12-15' for k in ('tsm', 'nvda', 'aapl', 'msft')),
       {k: mc.get(k) for k in ('tsm', 'nvda')})
    ok('② 檔案 ⛔ 字面 NaN(嚴格解析讀得了)', strict_ok and 'NaN' not in txt, txt[:160])
    txt2, _ = miner_run(msrc, us02y_nan=True)
    try:
        mc2 = _strict(txt2)
        ok('② 別的格子出現 NaN(美債那格)→ 掃成 null、整份照樣讀得了', (mc2.get('us02y') or {}).get('close', 'x') is None, mc2.get('us02y'))
    except ValueError as e:
        ok('② 別的格子出現 NaN(美債那格)→ 掃成 null、整份照樣讀得了', False, str(e))
    ok('② _json_safe 往 dict / list 裡面走', MI._json_safe({'a': [1.0, NAN, {'b': float('inf')}], 'c': 'x'}) == {'a': [1.0, None, {'b': None}], 'c': 'x'})
    newer = {'sp500': {'date': '2026-12-16', 'close': 7000.0, 'prev': 6900.0, 'chg_pct': 1.45, 'intraday': '23:44'}}
    txt3, _ = miner_run(msrc, prev=newer)
    mc3 = _strict(txt3)
    ok('③ 上一份同一格比較新(12/16)→ 保留上一份那格(連盤中標記一起)',
       mc3.get('sp500') == newer['sp500'], mc3.get('sp500'))
    ok('③ error 寫「來源回舊資料(2026-12-15),已保留 2026-12-16 的值」(data_audit 認得「已保留」)',
       '來源回舊資料(2026-12-15),已保留 2026-12-16 的值' in str(mc3.get('sp500_error')), mc3.get('sp500_error'))
    older = {'sp500': {'date': '2026-12-12', 'close': 6000.0, 'prev': 5900.0, 'chg_pct': 1.69}}
    mc4 = _strict(miner_run(msrc, prev=older)[0])
    ok('④ 決定性對照:上一份比較舊(12/12)→ 照新的(12/15)、⛔ 寫「已保留」',
       (mc4.get('sp500') or {}).get('date') == '2026-12-15' and '已保留' not in str(mc4.get('sp500_error')), (mc4.get('sp500'), mc4.get('sp500_error')))
    bad_old = {'sp500': {'date': '2026-12-16', 'close': None, 'prev': None, 'chg_pct': None}}
    mc5 = _strict(miner_run(msrc, prev=bad_old)[0])
    ok('④b 上一份比較新但是空的(null)→ ⛔ 保留空的,照新的', (mc5.get('sp500') or {}).get('close') == 101.0, mc5.get('sp500'))

    # ── Ⓑ macro_miner.fetch_sector_etfs
    stale_tsm = {'TSM': '2026-12-14'}
    s1 = sector_run(src, stale_tsm, '2026-12-15')
    w = s1.get('wafer') or {}
    tsm_c = next((c for c in w.get('components', []) if c['ticker'] == 'TSM'), {})
    ok('⑤ 台積電 ADR 日期(12/14)比美股指數那天(12/15)舊 → 這一輪不算、err 寫原因',
       tsm_c.get('ok') is False and '來源回舊資料(2026-12-14)' in str(tsm_c.get('err')) and tsm_c.get('chg') is None, tsm_c)
    ok('⑤ 晶圓那組只剩 SOXX → 加權 = SOXX 自己的 +2%(權重重分配)、標 partial', w.get('chg_pct') == 2.0 and w.get('partial') is True, (w.get('chg_pct'), w.get('partial')))
    ok('⑤ 每個成分多記 date', all('date' in c for c in w.get('components', [])), w.get('components'))
    prev = {'server': {'etf': 'SMH', 'name': '美半導體', 'desc': 'x', 'price': 414.88, 'chg_pct': -2.85, 'components': []}}
    s2 = sector_run(src, {'SMH': '2026-12-14', 'NVDA': '2026-12-14', 'SMCI': '2026-12-14'}, '2026-12-15', prev=prev)
    sv = s2.get('server') or {}
    ok('⑥ 整組都比指數舊 → 用上一份(呼叫端傳的那份)+ stale + 原因寫「來源回舊資料」',
       sv.get('price') == 414.88 and sv.get('chg_pct') == -2.85 and sv.get('stale') is True and '來源回舊資料' in str(sv.get('last_error')), sv)
    s3 = sector_run(src, {'005930.KS': '2026-12-12', '000660.KS': '2026-12-12'}, '2026-12-15')
    dr = s3.get('dram') or {}
    ok('⑦ 韓股(.KS)日期比較早 ⛔ 比(交易日跟美國不同)→ 照算',
       all(c.get('ok') for c in dr.get('components', [])) and not dr.get('partial'), dr.get('components'))
    s4 = sector_run(src, stale_tsm, '2026-12-14')
    ok('⑧ 決定性對照:同一批資料、基準日 = 12/14 → 台積電照算', all(c.get('ok') for c in (s4.get('wafer') or {}).get('components', [])),
       (s4.get('wafer') or {}).get('components'))
    s5 = sector_run(src, stale_tsm, None)
    ok('⑧ 沒有基準日(呼叫端沒給)→ 跟以前一樣照算', all(c.get('ok') for c in (s5.get('wafer') or {}).get('components', [])))
    ok('⑧ 呼叫處有傳上一份 + 美股指數那天(⛔ 又變回不帶參數)',
       "fetch_sector_etfs((_prev_json or {}).get('sector_etfs')," in src and "out.get('sp500_date') or out.get('nasdaq_date'))" in src)
    return fails


if os.environ.get('INJECT'):
    INJ = {
        'nodropna': ('msrc', 'rows = _yf_valid_rows(hist)', 'rows = [hist.iloc[i] for i in range(len(hist))]'),
        'nokeep': ('msrc', 'old = _keep_old(key, new_date)', 'old = None'),
        'nosafe': ('msrc', 'json.dump(_json_safe(result), f, ensure_ascii=False, allow_nan=False)', 'json.dump(result, f, ensure_ascii=False)'),
        'nosector': ('src', 'if ok and _us and ref and d and d < ref:', 'if False:'),
        'oldprev': ('src', 'prev_cache = prev if isinstance(prev, dict) else {}', 'prev_cache = {}'),
        'ksguard': ('src', 'if ok and _us and ref and d and d < ref:', 'if ok and ref and d and d < ref:'),
    }
    bad = 0
    for k, (which, a, b) in INJ.items():
        base = {'src': SRC, 'msrc': MSRC}
        if a not in base[which]:
            print(f'❌ 注入 {k}:找不到要改的那一行(測試過期了)')
            bad += 1
            continue
        base[which] = base[which].replace(a, b, 1)
        f = run(base['src'], base['msrc'], quiet=True)
        print(f"{'✅' if f else '❌'} 注入 {k} → {'紅:' + ' / '.join(f)[:150] if f else '⛔ 全綠(這個注入沒被抓到)'}")
        bad += 0 if f else 1
    print(f'\n❌ {bad} 種注入沒被抓到' if bad else f'\n✅ {len(INJ)} 種注入全部叫得出來')
    sys.exit(1 if bad else 0)

fails = run(SRC, MSRC)
print(f'\n❌ {len(fails)} 條失敗:{fails}' if fails else '\n✅ US_STALE_PASS(全部通過)')
sys.exit(1 if fails else 0)

#!/usr/bin/env python3
"""
🔐 V83.0.2 auto_trade 安全稽核修的三個程式 bug(docs/AUDIT_auto_trade.md F1~F3)—— 假永豐 API,⛔ 不連網、不下真單
  F1 log 只印委託摘要:假的委託物件帶著帳戶(身分證字號 / 帳號)→ `_trades_txt` 的字串一個都不可以出現;
     靜態:所有「✅ 買單 / 賣單 / 已送出」那幾行都經過 `_trades_txt`(⛔ 再直接印 `{_send_j(…)}` / `{sent}`)
     決定性對照:舊寫法(直接 f-string 印)字串裡就看得到身分證字號
  F2 `_with_today`:K 線最後一根是昨天 → 接一根今天的(昨天收盤還在、抱幾天 +1、進場隔天的出場線不退回 20 日代理);
     最後一根已經是今天 → 只換收盤;K 線比今天新(時鐘 / 資料錯)→ 照舊換最後一根;exit_step 用的是它(靜態)
     決定性對照:舊寫法(換掉最後一根)抱幾天少 1、昨天收盤不見
  F3 狀態檔寫不進去 → `_send_j` ⛔ 送任何單(place_order 一次都沒叫)、丟 SendError 帶 0 股;寫得進去時照常送
  ⛔ 三件都不動策略參數:`scripts/live_fingerprint.py` 指紋跟改之前一樣(test_release_gate 照樣綠)
INJECT=1:`_trades_txt` 換成 str、`_with_today` 換回舊寫法、`_SAVE_BROKEN` 檢查拿掉 → 各自必紅
跑法:python3 scripts/test_auto_audit.py ・INJECT=1 python3 scripts/test_auto_audit.py
"""
import os, re, sys, tempfile, types
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, ROOT)
import auto_trade as A

INJECT = os.environ.get('INJECT', '')
bad = 0
def ok(name, c, extra=''):
    global bad
    print(('✅ ' if c else '❌ ') + name + ('' if c else f'  {str(extra)[:240]}'))
    bad += (not c)

LOGS = []
A.log = lambda *a, **k: LOGS.append(' '.join(str(x) for x in a))
SRC = open(os.path.join(ROOT, 'auto_trade.py'), encoding='utf-8').read()

# ═══ F1 ═══
class Acct:   # 長得像永豐的 StockAccount(repr 會把身分證字號、帳號都印出來)
    def __repr__(self): return "StockAccount(person_id='A123456789', broker_id='9A95', account_id='0123456', signed=True, username='王小明')"
NS = types.SimpleNamespace
trade = NS(order=NS(id='abc123', action=NS(value='Buy'), price=123.5, quantity=1, order_lot='StockOrderLot.Common', account=Acct()),
           status=NS(status=NS(value='PreSubmitted')), contract=NS(code='2330'))
f = (lambda xs: str(xs)) if INJECT else A._trades_txt
txt = f([trade])
old = f"{[trade]}"
ok('F1 決定性對照:舊寫法直接印委託物件 → 字串裡看得到身分證字號(證明這條真的會漏)', 'A123456789' in old or 'person_id' in old, old[:120])
ok('F1 _trades_txt:⛔ 身分證字號 / 帳號 / 姓名,⛔ account 字樣', not any(k in txt for k in ('A123456789', '0123456', '王小明', 'person_id', 'account')), txt)
ok('F1 _trades_txt:有委託編號、買賣、數量、價格、狀態', all(k in txt for k in ('abc123', 'Buy', '1', '123.5', 'PreSubmitted')), txt)
ok('F1 _trades_txt:壞掉的物件 / 空的 ⛔ 丟例外', A._trades_txt([object(), None]) and A._trades_txt([]) and A._trades_txt(None))
send_logs = re.findall(r'log\(f"[^"\n]*✅[^"\n]*"\)', SRC)
raw = [l for l in send_logs if re.search(r'\{_send_j\(|\{sent\}', l)]
ok(f'F1 靜態:「✅ 買單 / 賣單 / 已送出」那幾行都經過 _trades_txt(⛔ 直接印委託物件;找到 {len(send_logs)} 行)',
   len(send_logs) >= 9 and not raw and SRC.count('_trades_txt(_send_j(') >= 7 and SRC.count('_trades_txt(sent)') >= 2, raw[:2])

# ═══ F2 ═══
def bars(days):
    return [{'date': d, 'open': 100 + i, 'high': 101 + i, 'low': 99 + i, 'close': 100 + i} for i, d in enumerate(days)]
days = [f'2026-11-{d:02d}' for d in range(2, 31) if d not in (8, 9, 15, 16, 22, 23, 29, 30)] + ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07']
rows = bars(days)   # 最後一根 = 12/07(昨天),今天 = 12/08
TODAY = '2026-12-08'
wt = (lambda r, px, d: r[:-1] + [dict(r[-1], close=px)]) if INJECT else A._with_today
new = wt(rows, 150.0, TODAY)
ok('F2 最後一根是昨天 → 接一根今天的(昨天的收盤還在)', len(new) == len(rows) + 1 and new[-2]['close'] == rows[-1]['close'] and new[-1]['date'] == TODAY and new[-1]['close'] == 150.0,
   (len(new), new[-2:]))
oldr = rows[:-1] + [dict(rows[-1], close=150.0)]
ok('F2 決定性對照:舊寫法把昨天換掉 → 昨天收盤不見、抱幾天少 1', oldr[-1]['date'] == '2026-12-07' and A.held_trading_days(oldr, '2026-12-01') == A.held_trading_days(rows, '2026-12-01'))
ok('F2 抱幾天:12/01 進場、今天 12/08 → 5 個交易日(12/02 03 04 07 08)',
   A.held_trading_days(new, '2026-12-01') == 5, A.held_trading_days(new, '2026-12-01'))
# 進場隔天:近 20 天前漲到 200、之後一路跌回 150,昨天(12/07)150 進場,今天 148
cl = [140 + 4 * i for i in range(16)] + [195 - 5 * i for i in range(10)]
r2 = [{'date': d, 'open': c, 'high': c + 1, 'low': c - 1, 'close': c} for d, c in zip(days, cl)]
n2 = wt(r2, 148.0, TODAY)
o2 = r2[:-1] + [dict(r2[-1], close=148.0)]
ln_new, ln_old = A.exit_line(n2, 'atr2', '2026-12-07'), A.exit_line(o2, 'atr2', '2026-12-07')
ok('F2 進場隔天:吊燈線從進場那天算(最高收盤 150 − 2×ATR < 今天 148 → 續抱)', ln_new is not None and ln_new < 148.0, (ln_new, ln_old))
ok('F2 決定性對照:舊寫法進場隔天退回「近 20 日」→ 最高收盤 200 那條線 > 今天 148 → 隔天就被賣掉', ln_old is not None and ln_old > 148.0 and abs(ln_new - ln_old) > 1, (ln_new, ln_old))
same = A._with_today(new, 151.0, TODAY)
ok('F2 最後一根已經是今天 → 只換收盤(⛔ 再接一根)', len(same) == len(new) and same[-1]['close'] == 151.0 and same[-2] == new[-2])
fut = A._with_today(rows, 152.0, '2026-12-05')
ok('F2 K 線比今天新(時鐘 / 資料錯)→ 照舊換最後一根(⛔ 亂接)', len(fut) == len(rows) and fut[-1]['close'] == 152.0 and fut[-1]['date'] == '2026-12-07')
ok('F2 空的 K 線 → 原樣回傳', A._with_today([], 1.0, TODAY) == [])
ok('F2 靜態:exit_step 用 _with_today(⛔ 舊的「換掉最後一根」寫法)',
   'rows = _with_today(rows, px, _day_of(st))' in SRC and 'rows = rows[:-1] + [dict(rows[-1], close=px)]' not in SRC)

# ═══ F3 ═══
C = NS(Action=NS(Buy='B', Sell='S'), StockPriceType=NS(LMT='LMT'), OrderType=NS(ROD='ROD'), StockOrderLot=NS(Common='C', IntradayOdd='O'))
sj = NS(constant=C)
class FakeApi:
    def __init__(self): self.orders = []; self.stock_account = 'ACC'
    def Order(self, **kw): return kw
    def place_order(self, contract, order):
        self.orders.append((contract, order)); return NS(order=NS(id=f'#{len(self.orders)}'))
    def update_status(self, acc=None): pass
    def list_trades(self): return []
A.DRY_RUN = False
with tempfile.TemporaryDirectory() as td:
    A.STATE_PATH = os.path.join(td, 'ok', 'state.json')
    os.makedirs(os.path.dirname(A.STATE_PATH))
    A._SAVE_BROKEN = False
    api = FakeApi(); st = {'pos': {}, 'done': [], 'd': '2026-12-08'}
    try:
        A._send_j(api, sj, st, '2330', 100.0, 1000, True, 'pos', '2330', '2026-12-08'); err = None
    except Exception as e:
        err = e
    ok('F3 對照:狀態檔寫得進去 → 照常送(1 筆)', err is None and len(api.orders) == 1, (err, len(api.orders)))
    A.STATE_PATH = os.path.join(td, 'nope', 'deeper', 'state.json')   # 資料夾不存在 → 寫不進去
    api2 = FakeApi(); st2 = {'pos': {}, 'done': [], 'd': '2026-12-08'}
    A.save_state(st2)
    if INJECT:   # 換回舊行為:寫不進去只印一行、照樣下單(⛔ 設旗標)
        A._SAVE_BROKEN = False
        A.save_state = lambda s_: A.log('🚨 狀態檔寫入失敗(舊寫法:只印這行、照樣下單)')
    try:
        A._send_j(api2, sj, st2, '2454', 100.0, 1000, True, 'pos', '2454', '2026-12-08'); err2 = None
    except Exception as e:
        err2 = e
    ok('F3 狀態檔寫不進去 → 有記下來(_SAVE_BROKEN)、log 有寫', A._SAVE_BROKEN is True and any('狀態檔寫入失敗' in l for l in LOGS))
    ok('F3 寫不進去之後 → ⛔ 送任何單(place_order 0 次)、丟 SendError 帶 0 股',
       isinstance(err2, A.SendError) and len(api2.orders) == 0 and getattr(err2, 'sent_sh', None) == 0, (type(err2).__name__, len(api2.orders)))

# ═══ 策略參數沒動 ═══
import subprocess
fp = subprocess.run([sys.executable, os.path.join(ROOT, 'scripts', 'test_release_gate.py')], capture_output=True, text=True, cwd=ROOT)
ok('⛔ 策略參數沒動:test_release_gate 照樣綠(指紋 = 使用者核准的那一份)', fp.returncode == 0, fp.stdout[-300:])

if INJECT:
    print(f"\n{'✅ 注入有被抓到(' + str(bad) + ' 條紅)' if bad else '❌ 注入沒被抓到'}")
    sys.exit(0 if bad else 1)
print(f"\n{'✅' if not bad else '❌'} AUTO_AUDIT {'全部通過' if not bad else f'{bad} 條沒過'}")
sys.exit(1 if bad else 0)

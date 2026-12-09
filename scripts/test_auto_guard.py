#!/usr/bin/env python3
"""
🔐 V83.0.3 auto_trade 安全守門 D1~D7(docs/AUDIT_auto_trade.md;使用者 12/08、12/09「都做,繼續」)—— 假永豐 API,⛔ 不連網、不下真單
  D1 休市 / 颱風:真實帳戶 0050 報價不是今天的 → ⛔ 送(決定性對照:同一筆換成今天的報價 → 照送);官方休市表有今天 → 模擬也不送;
     報價沒有時間欄位 → 照送並記住;報價那一次失敗 → 照送但 ⛔ 記住;模擬帳戶只警告;官方範例 ts 換出來是 2026-05-18;
     👑 開盤那一次先確認有開盤(沒開盤 ⛔ 換倉、過 09:10 就收;對照:開盤了 → 換倉)
  D2 交割款:錢不夠 ⛔ 買(對照:夠 → 買);今天先賣、已成交的錢算進來(對照:還沒成交 ⛔ 算);你手動掛的買單算進去;
     前一個交易日程式自己的買單算進去、更早的不算;10:00 前多算前兩天;前一天賣的只算對帳確認成交的;
     查不到餘額 ⛔ 買、CASH_CHECK=0 照買;查不到今天的單 → 只算程式自己的;賣單 / 模擬帳戶不查
  D3 同一個狀態檔只准一支:另一個行程拿著鎖 → 拿不到;那個行程被砍掉 → 鎖自動放開;main 直接結束回 1(⛔ 登入);DRY_RUN 不鎖
  D4 賣前對庫存:夠 → 照賣;不夠 → 只賣有的、紀錄清掉、🚨;0 → ⛔ 賣、紀錄留著;查不到 → 這一輪不賣、下一輪再查;
     其他帳本的同一檔要扣掉;👑 延後賣 / ✂️ 收一半也一樣;模擬帳戶不查
  D5 一天最多 MAX_PICKS 檔:名單中途重新發布 → ⛔ 再買(對照:隔天 → 照買);預覽也算
  D6 🔥 名單資料日 = 前一個交易日才買;舊的 / 沒有 / 讀不到加權 → ⛔ 買(讀到之後自己恢復);`_prev_days` 跳過休市日
  D7 停機檔 → 買賣都 ⛔ 送;拿掉 → 照送;主迴圈停機那幾輪 ⛔ 跑買進、今天有買又沒湊交割款 → 🚨;真實帳戶連續 3 次送單出錯 → 停送
     (對照:中間成功一次就歸零、模擬帳戶不算);python auto_trade.py stop / resume;F3 存檔失敗也走同一種守門
  守門順序:已經收到的單照樣認回來(⛔ 被交割款擋掉);守門擋下來 ⛔ 吃掉「查過永豐、可以重送一次」那一次
  最後跑 test_release_gate:策略參數指紋沒變
INJECT=1:原始碼注入,把守門一個一個拿掉 → 各自必紅
跑法:python3 scripts/test_auto_guard.py ・INJECT=1 python3 scripts/test_auto_guard.py
"""
import copy, os, re, subprocess, sys, tempfile, types
from datetime import datetime, timezone
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, ROOT)
INJECT = os.environ.get('INJECT', '')
SRC_PATH = os.path.join(ROOT, 'auto_trade.py')
SRC0 = open(SRC_PATH, encoding='utf-8').read()

# 💉 INJECT:把守門一個一個拿掉(其他一個字都不動)
INJ = [
    ("def _guard_send(api, sj, st, buy, shares, px, day):\n", "def _guard_send(api, sj, st, buy, shares, px, day):\n    return '', ''\n"),
    ("def _live_sell_qty(api, sj, st, sym, want, rec):\n", "def _live_sell_qty(api, sj, st, sym, want, rec):\n    return int(want), ''\n"),
    ("def _hot_list_fresh(meta, day):\n", "def _hot_list_fresh(meta, day):\n    return True, ''\n"),
    ("        if int(st.get('hot_n') or 0) >= MAX_PICKS:", "        if False:"),
    ("def _acquire_lock(path):\n", "def _acquire_lock(path):\n    return None, ''\n"),
    ("                    if x.get('st') == 'gone' and s0 != 'gone':", "                    if False:"),
    ("            if LIVE:   # 🛑 V83.0.3 D7", "            if False:   # 🛑 V83.0.3 D7"),
    ("        _mo, _mw = _market_open(api, day)   # 🗓️ V83.0.3 D1", "        _mo, _mw = True, ''   # 🗓️ V83.0.3 D1"),
    ("def halt_cmd(cmd):\n", "def halt_cmd(cmd):\n    return 0\n"),
    ("            _hw = _halt_why()\n", "            _hw = ''\n"),
]
SRC = SRC0
for a, b in INJ:
    assert SRC0.count(a) == 1, ('注入點對不上', a)
    if INJECT:
        SRC = SRC.replace(a, b)
A = types.ModuleType('auto_trade')
A.__file__ = SRC_PATH
sys.modules['auto_trade'] = A
exec(compile(SRC, SRC_PATH, 'exec'), A.__dict__)

bad = 0
def ok(name, c, extra=''):
    global bad
    print(('✅ ' if c else '❌ ') + name + ('' if c else f'  {str(extra)[:300]}'))
    bad += (not c)

NS = types.SimpleNamespace
TMP = tempfile.mkdtemp()
LOGS = []
A.log = lambda *a, **k: LOGS.append(' '.join(str(x) for x in a))
A.save_state = lambda st: None
A.HALT_FILE = os.path.join(TMP, 'STOP')
CLK = [1_790_000_000.0]
A._now_ts = lambda: CLK[0]
def nxt(sec=60):
    CLK[0] += sec
D, P1, P2, P3, DN = '2026-11-10', '2026-11-09', '2026-11-06', '2026-11-05', '2026-11-11'   # 週二;前一個交易日是週一、再前一個是上週五
NOW = [13 * 60 + 5]
A.tpe_now = lambda: (datetime(2026, 11, 10, NOW[0] // 60, NOW[0] % 60), NOW[0], D)
FJ = {}
def _fj(rel):
    if rel in FJ:
        return copy.deepcopy(FJ[rel])
    raise RuntimeError('⛔ 測試不連網')
A.fetch_json = _fj
A.fetch_klines = lambda sym: []      # 出場只看停損(⛔ 連網)
def ts_of(day, h=9, m=5):   # 永豐 ts:台北時間當成 UTC 存的奈秒(官方範例)
    return int(datetime(int(day[:4]), int(day[5:7]), int(day[8:10]), h, m, tzinfo=timezone.utc).timestamp()) * 10**9
TS_TODAY, TS_YDAY = ts_of(D, 9, 5), ts_of(P1, 13, 30)

C = NS(Action=NS(Buy='B', Sell='S'), StockPriceType=NS(LMT='LMT'), OrderType=NS(ROD='ROD'),
       StockOrderLot=NS(Common='C', IntradayOdd='O'), Unit=NS(Share='Share'))
sj = NS(constant=C)


class Broker:
    """假永豐:ts = 0050 報價的時間('today' / 昨天 / None = 報價沒有時間欄位);bal = 交割戶餘額;inv = 庫存 {代號: 股數}(None = 查不到)
    att = 收單後才丟例外;rej = 沒收單就丟例外(次數);fail_all = 前幾次送單一律出錯;query_fail = 問不到今天的委託;snap_fail = 報價查不到"""
    def __init__(self, px=None, ts='today', bal=10**9, bal_err=False, inv=None, att=(), rej=None, query_fail=False, snap_fail=False, fail_all=0):
        self.trades, self.px, self.att, self.rej = [], dict(px or {}), set(att), dict(rej or {})
        self.ts = TS_TODAY if ts == 'today' else ts
        self.bal, self.bal_err, self.inv, self.query_fail, self.snap_fail, self.fail_all = bal, bal_err, inv, query_fail, snap_fail, fail_all
        self.tries, self.q_calls, self.bal_calls, self.inv_calls = {}, 0, 0, 0
        self.stock_account = 'ACC'
        class Stocks(dict):
            def __getitem__(s, k): return k
        self.Contracts = NS(Stocks=Stocks())
    def snapshots(self, cs):
        if self.snap_fail:
            raise RuntimeError('報價查不到(假)')
        kw = dict(close=self.px.get(cs[0], 100.0), change_rate=0.0, open=self.px.get(cs[0], 100.0), change_price=0.0)
        if self.ts is not None:
            kw['ts'] = self.ts
        return [NS(**kw)]
    def account_balance(self):
        self.bal_calls += 1
        if self.bal_err:
            return NS(acc_balance=0.0, errmsg='這家銀行不支援餘額查詢(假)')
        return NS(acc_balance=float(self.bal), errmsg='')
    def Order(self, **kw): return kw
    def place_order(self, contract, order):
        key = (contract, order['order_lot'])
        self.tries[key] = self.tries.get(key, 0) + 1
        if self.fail_all > 0:
            self.fail_all -= 1
            raise RuntimeError('永豐 API 掛了(假)')
        if self.rej.get(key, 0) > 0:
            self.rej[key] -= 1
            raise RuntimeError('永豐沒收到(假)')
        oid = f'O{len(self.trades) + 1}'
        self.trades.append({'oid': oid, 'sym': contract, 'side': order['action'], 'lot': order['order_lot'],
                            'q': order['quantity'], 'px': order['price'], 'ot': CLK[0], 'st': 'Submitted', 'deals': []})
        if key in self.att:
            self.att.discard(key)
            raise TimeoutError('永豐收到了、但回應逾時(假)')
        return NS(order=NS(id=oid))
    def manual(self, sym, side, lot, q, px):   # 你自己在永豐 App 下的單
        self.trades.append({'oid': f'M{len(self.trades) + 1}', 'sym': sym, 'side': side, 'lot': lot, 'q': q, 'px': px,
                            'ot': CLK[0], 'st': 'Submitted', 'deals': []})
    def fill(self, i, q, px, st='Filled'):
        self.trades[i]['deals'].append((px, q)); self.trades[i]['st'] = st
    def update_status(self, acc=None):
        self.q_calls += 1
        if self.query_fail:
            raise RuntimeError('查不到(假)')
    def list_trades(self):
        if self.query_fail:
            raise RuntimeError('查不到(假)')
        return [NS(order=NS(id=t['oid'], action=t['side'], price=t['px'], quantity=t['q'], order_lot=t['lot']),
                   status=NS(status='Status.' + t['st'], deals=[NS(price=p, quantity=q) for p, q in t['deals']],
                             deal_quantity=sum(q for _, q in t['deals']), order_datetime=t['ot']),
                   contract=NS(code=t['sym'])) for t in self.trades]
    def list_positions(self, acc, unit=None):
        self.inv_calls += 1
        if self.inv is None:
            raise RuntimeError('查不到庫存(假)')
        return [NS(code=k, quantity=v, yd_quantity=v) for k, v in self.inv.items()]
    def n(self, sym=None, side=None):
        return len([t for t in self.trades if t['oid'].startswith('O') and (sym is None or t['sym'] == sym) and (side is None or t['side'] == side)])
    def shares(self, side, sym=None):
        return sum(t['q'] * (1000 if t['lot'] == 'C' else 1) for t in self.trades
                   if t['oid'].startswith('O') and t['side'] == side and (sym is None or t['sym'] == sym))


DEF = {k: getattr(A, k) for k in ('LIVE', 'DRY_RUN', 'CASH_CHECK', 'ACCOUNT_SIZE', 'POS_PCT', 'MAX_LOTS_PER_TRADE', 'MAX_AMT_PER_TRADE',
                                  'MAX_PICKS', 'BEAR_GATE', 'PARK', 'LEADER', 'LEADER_ACCOUNT', 'LOSS_LOCK_PCT', 'SELL_ENABLE')}
def setv(**kw):
    base = {**DEF, 'LIVE': False, 'DRY_RUN': False, 'CASH_CHECK': True, 'ACCOUNT_SIZE': 1_000_000, 'POS_PCT': 15,
            'MAX_LOTS_PER_TRADE': 99, 'MAX_AMT_PER_TRADE': 10**9, 'MAX_PICKS': 2, 'BEAR_GATE': False, 'PARK': False,
            'LEADER': False, 'LEADER_ACCOUNT': 0, 'LOSS_LOCK_PCT': 0.0, 'SELL_ENABLE': True}
    for k, v in {**base, **kw}.items():
        setattr(A, k, v)
def fresh(**kw):
    A._ONCE.clear(); A._SENT_IDS.clear(); A._MKT_OPEN.clear(); A._MKT_CLOSED.clear()
    A._TD.clear(); A._TD.update({D: [P1, P2], DN: [D, P1]})
    A._SEND_ERR_N, A._SEND_HALTED, A._SAVE_BROKEN, A._HALT_SEEN = 0, '', False, ''
    LOGS.clear(); FJ.clear(); NOW[0] = 13 * 60 + 5
    if os.path.exists(A.HALT_FILE):
        os.remove(A.HALT_FILE)
    setv(**kw)
has = lambda frag: sum(frag in x for x in LOGS)
def send(b, st, buy=True, sym='2330', sh=1000, px=100.0, book='pos', p=None):
    try:
        A._send_j(b, sj, st, sym, px, sh, buy, book, sym, D, p=p)
        return None
    except A.SendError as e:
        return e
held_ = lambda e: isinstance(getattr(e, 'err', None), A.GateHold) and e.err.kind == 'stop'


# ═══ D1 休市 / 颱風 ═══
fresh(LIVE=True)
b = Broker(ts=TS_YDAY); e = send(b, {'d': D})
ok('D1a 真實帳戶:0050 最新報價是昨天的(今天休市 / 颱風假 / 還沒開盤)→ ⛔ 送、丟守門(⛔ 算送單出錯)、🚨 講一次',
   b.n() == 0 and held_(e) and has('0050 最新報價是 2026-11-09') == 1, (b.trades, e, LOGS[-3:]))
send(b, {'d': D})
ok('D1a2 下一輪還是一樣 → 照樣 ⛔ 送、⛔ 洗版(還是只講一次)', b.n() == 0 and has('0050 最新報價是 2026-11-09') == 1, LOGS[-3:])
fresh(LIVE=True)
b = Broker(ts=TS_TODAY); e = send(b, {'d': D})
ok('D1b 🔬 決定性對照:同一筆、0050 報價是今天的 → 照送,而且記住今天有開盤', e is None and b.n() == 1 and D in A._MKT_OPEN, (e, b.trades))
fresh()
A._MKT_CLOSED[D] = True
b = Broker(); e = send(b, {'d': D})
ok('D1c 官方休市表有今天 → 模擬帳戶也 ⛔ 送', b.n() == 0 and held_(e) and has('證交所公布的休市日') == 1, (b.trades, e))
fresh()
b = Broker(ts=TS_YDAY); e = send(b, {'d': D})
ok('D1d 模擬帳戶報價是昨天的 → 只警告、照送(真實帳戶才會擋)', e is None and b.n() == 1 and has('模擬帳戶照常') == 1, (e, LOGS[-2:]))
fresh(LIVE=True)
b = Broker(ts=None); e = send(b, {'d': D})
ok('D1e 報價沒有時間欄位 → 照送 + 警告一次 + 記住(⛔ 因為查不到就整天不下單)', e is None and b.n() == 1 and D in A._MKT_OPEN
   and has('沒有時間欄位') == 1, (e, LOGS[-2:]))
fresh(LIVE=True)
b = Broker(snap_fail=True); e = send(b, {'d': D})
ok('D1f 0050 報價那一次查不到 → 照送,但 ⛔ 記成有開盤(下一次再查)', e is None and b.n() == 1 and D not in A._MKT_OPEN, (e, A._MKT_OPEN))
ok('D1g 永豐官方範例 ts=1779114600000000000 → 2026-05-18;毫秒 / 秒也認得;沒有 ts → None',
   A._snap_day(NS(ts=1779114600000000000)) == '2026-05-18' and A._snap_day(NS(ts=1779114600000)) == '2026-05-18'
   and A._snap_day(NS(ts=1779114600)) == '2026-05-18' and A._snap_day(NS(close=1)) is None and A._snap_day(NS(ts='壞')) is None)
fresh(LIVE=True)
FJ['data/macro_risk.json'] = {'tw_closed': {'days': [D, '2026-12-25']}}
r1 = A._market_open(Broker(), D, fetch=True)
fresh(LIVE=True)
r2 = A._market_open(Broker(), D, fetch=True)
ok('D1h 開工讀官方休市表:有今天 → 休市;讀不到 → 記成「不知道」、改看 0050 報價(今天的 → 有開盤)+ 警告',
   r1[0] is False and A._MKT_CLOSED.get(D) is None and r2 == (True, '') and has('讀不到官方休市表') == 1, (r1, r2, A._MKT_CLOSED))
_ls, _lr = A.leader_step, A.leader_retry_step
def open_window(ts):
    fresh(LIVE=True, LEADER=True)
    calls, st = [], {'d': D}
    A.leader_step = lambda api, sj_, st_, meta, day: (calls.append('換倉'), st_.__setitem__('lead_day', day))
    A.leader_retry_step = lambda *a, **k: calls.append('補賣')
    seq = [(datetime(2026, 11, 10, 9, m), 9 * 60 + m, D) for m in (1, 2, 11)]
    r = A.leader_open_window(Broker(ts=ts), sj, st, now_fn=lambda: seq.pop(0) if len(seq) > 1 else seq[0],
                             sleep_fn=lambda s: None, picks_fn=lambda: ({}, []))
    return r, calls, st
try:
    r, calls, st = open_window(TS_YDAY)
    ok('D1i 👑 開盤那一次:真實帳戶 0050 報價還是昨天的 → ⛔ 換倉、每分鐘再看、過 09:10 收(⛔ 記成今天做過 → 隔天還會換)',
       r is False and calls == [] and st.get('lead_day') != D and has('開盤這一次先不做') == 1, (r, calls, LOGS[-3:]))
    r, calls, st = open_window(TS_TODAY)
    ok('D1i2 🔬 對照:報價是今天的 → 照常換倉', r is True and '換倉' in calls and st.get('lead_day') == D, (r, calls))
finally:
    A.leader_step, A.leader_retry_step = _ls, _lr


# ═══ D2 交割款(真實帳戶買之前)═══
def buy_case(bal, prep=None, now=13 * 60 + 5, **kw):
    fresh(LIVE=True, **{k: v for k, v in kw.items() if k.isupper()})
    NOW[0] = now
    b = Broker(bal=bal, **{k: v for k, v in kw.items() if not k.isupper()})
    st = {'d': D}
    if prep:
        prep(b, st)
    nb = b.n('2330', 'B')
    e = send(b, st)
    return b.n('2330', 'B') - nb, e, b
n, e, _ = buy_case(100_000)
ok('D2a 交割戶 100,000 元、要買 1,000 股 × 100 元(含手續費約 100,300)→ ⛔ 買、講清楚差多少', n == 0 and held_(e) and has('不夠這一筆') == 1, (n, e, LOGS[-2:]))
n, e, b = buy_case(101_000)
ok('D2b 🔬 對照:101,000 元 → 照買(買之前查了一次餘額)', n == 1 and e is None and b.bal_calls == 1, (n, e, b.bal_calls))
def sold_today(filled):
    def prep(b, st):
        send(b, st, buy=False, sym='2454', p={'e': 90.0, 'd': '2026-10-01', 'sh': 1000})
        if filled:
            b.fill(0, 1, 100.0)
    return prep
n, e, _ = buy_case(10_000, sold_today(True))
ok('D2c 今天先賣掉 1,000 股 × 100(已成交)、餘額只有 10,000 → 賣掉的錢算進來 → 照買(⛔ 誤擋「先賣再買」)', n == 1 and e is None, (n, e, LOGS[-2:]))
n, e, _ = buy_case(10_000, sold_today(False))
ok('D2c2 🔬 對照:同一筆賣單還沒成交 → ⛔ 算進來 → ⛔ 買', n == 0 and held_(e), (n, e))
n, e, _ = buy_case(150_000, lambda b, st: b.manual('3008', 'B', 'C', 1, 100.0))
ok('D2d 你自己在永豐 App 掛了一張 100 元的買單(還沒成交)→ 算進要付的 → 150,000 不夠 → ⛔ 買', n == 0 and held_(e), (n, e))
n, e, _ = buy_case(150_000)
ok('D2d2 🔬 對照:沒有那張手動單 → 150,000 照買', n == 1 and e is None, (n, e))
PREV_B = lambda d, **x: {'d': d, 'sym': '1101', 'side': 'B', 'lot': 'C', 'q': 1000, 'px': 100.0, 'book': 'pos', 'st': 'ok', 'm': 'live', **x}
n, e, _ = buy_case(150_000, lambda b, st: st.__setitem__('ord', [PREV_B(P1)]))
ok('D2e 前一個交易日程式自己買了 100,000 元(T+2 還沒交割)→ 算進要付的 → ⛔ 買', n == 0 and held_(e), (n, e))
n, e, _ = buy_case(150_000, lambda b, st: st.__setitem__('ord', [PREV_B(P3)]))
ok('D2e2 🔬 對照:三個交易日以前那筆(已經交割)→ ⛔ 算 → 照買', n == 1 and e is None, (n, e))
n, e, _ = buy_case(150_000, lambda b, st: st.__setitem__('ord', [PREV_B(P2)]), now=9 * 60 + 5)
n2, e2, _ = buy_case(150_000, lambda b, st: st.__setitem__('ord', [PREV_B(P2)]), now=10 * 60 + 5)
ok('D2f 前兩個交易日的買單:10:00 前算(銀行可能還沒扣款)→ ⛔ 買;10:00 後不算 → 照買', n == 0 and held_(e) and n2 == 1 and e2 is None, (n, e, n2, e2))
PREV_S = lambda **x: {'d': P1, 'sym': '2603', 'side': 'S', 'lot': 'C', 'q': 1000, 'px': 100.0, 'book': 'pos', 'st': 'ok', 'm': 'live', **x}
n, e, _ = buy_case(10_000, lambda b, st: st.__setitem__('ord', [PREV_S(fq=1000, avg=100.0)]))
n2, e2, _ = buy_case(10_000, lambda b, st: st.__setitem__('ord', [PREV_S()]))
ok('D2g 前一個交易日賣掉的:收工對帳確認成交 → 算會收到的錢 → 照買;沒對到帳 → ⛔ 算 → ⛔ 買', n == 1 and e is None and n2 == 0 and held_(e2), (n, e, n2, e2))
n, e, _ = buy_case(10**9, bal_err=True)
ok('D2h 查不到交割戶餘額(你的交割銀行永豐查不到)→ ⛔ 買、講原因', n == 0 and held_(e) and has('查不到交割戶餘額') == 1, (n, e))
n, e, b = buy_case(10**9, bal_err=True, CASH_CHECK=False)
ok('D2h2 🔬 對照:CASH_CHECK=0(你自己關掉)→ ⛔ 查、照買', n == 1 and e is None and b.bal_calls == 0, (n, e, b.bal_calls))
n, e, _ = buy_case(150_000, lambda b, st: st.__setitem__('ord', [PREV_B(D, sym='2454')]), query_fail=True)
n2, e2, _ = buy_case(150_000, query_fail=True)
ok('D2i 問不到永豐今天的單 → 只算程式自己今天的買單(100,000)→ ⛔ 買;沒有的話照買', n == 0 and held_(e) and n2 == 1 and e2 is None, (n, e, n2, e2))
fresh(LIVE=True)
b = Broker(bal=0); e = send(b, {'d': D}, buy=False, p={'e': 90.0, 'd': '2026-10-01', 'sh': 1000})
ok('D2j 賣單 ⛔ 看交割款(餘額 0 也照賣、⛔ 查餘額)', e is None and b.n() == 1 and b.bal_calls == 0, (e, b.bal_calls))
fresh()
b = Broker(bal_err=True); e = send(b, {'d': D})
ok('D2k 模擬帳戶 ⛔ 看交割款(⛔ 查餘額)', e is None and b.n() == 1 and b.bal_calls == 0, (e, b.bal_calls))
ok('D2l 預設值:CASH_CHECK 開', DEF['CASH_CHECK'] is True, DEF['CASH_CHECK'])
fresh(LIVE=True)
b = Broker(bal=10**9)
b.manual('2317', 'B', 'C', 1, 100.0); b.fill(0, 1, 100.0); b.trades[0]['dq'] = 1000   # 總成交量跟逐筆加總對不上(單位不同)
_lt = b.list_trades
b.list_trades = lambda: [NS(order=t.order, status=NS(**{**vars(t.status), 'deal_quantity': 1000}), contract=t.contract) for t in _lt()]
for _ in range(3):
    send(b, {'d': D}, sym='2330'); nxt()
n_warn = has('總成交量')
A._fill_rows(b, sj, D)
ok('D2m 交割款檢查每一筆買單都問一次委託清單 → 逐筆「對不上」⛔ 每次都印(⛔ 洗版);收工記成交那支照印', n_warn == 0 and has('總成交量') == 1, (n_warn, LOGS[-3:]))


# ═══ D3 同一個狀態檔只准一支 ═══
lp = os.path.join(TMP, 'lock1.lock')
fh1, w1 = A._acquire_lock(lp)
fh2, w2 = A._acquire_lock(lp)
ok('D3a 同一個鎖:第一支拿到、第二支拿不到(講「另一支正在用」)', fh1 is not None and fh2 is None and '另一支' in w2, (fh1, fh2, w2))
if fh1:
    fh1.close()
fh3, _ = A._acquire_lock(lp)
ok('D3a2 第一支關掉之後 → 拿得到', fh3 is not None)
if fh3:
    fh3.close()
lp2 = os.path.join(TMP, 'lock2.lock')
child = subprocess.Popen([sys.executable, '-c', 'import fcntl,sys\nf=open(sys.argv[1],"a+")\nfcntl.flock(f.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)\nprint("L",flush=True)\nsys.stdin.read()', lp2],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
child.stdout.readline()
fa, wa = A._acquire_lock(lp2)
child.kill(); child.wait()
fb, _ = A._acquire_lock(lp2)
ok('D3b 另一個行程拿著鎖 → 拿不到;那個行程被砍掉(當掉)→ 作業系統自動放開、拿得到(⛔ 卡死)', fa is None and '另一支' in (wa or '') and fb is not None, (fa, wa, fb))
if fb:
    fb.close()
_sp, _shio = A.STATE_PATH, sys.modules.get('shioaji')
try:
    fresh()
    A.STATE_PATH = os.path.join(TMP, 's3.json')
    hold, _ = A._acquire_lock(A.STATE_PATH + '.lock')
    sys.modules['shioaji'] = None        # 走到登入那一步就會停(import 失敗)→ 用來分辨「被鎖擋下」還是「走到登入」
    rc = A.main()
    ok('D3c 已經有一支在跑 → main 直接結束、回 1、⛔ 走到登入那一步', rc == 1 and has('另一支自動下單') == 1 and not has('shioaji'), (rc, LOGS[-3:]))
    fresh(DRY_RUN=True)
    rc = A.main()
    ok('D3d 🔬 對照:預覽(DRY_RUN)不鎖 → 照樣走到登入那一步', rc == 1 and not has('另一支自動下單') and has('shioaji') >= 1, (rc, LOGS[-3:]))
    if hold:
        hold.close()
finally:
    A.STATE_PATH = _sp
    if _shio is None:
        sys.modules.pop('shioaji', None)
    else:
        sys.modules['shioaji'] = _shio


# ═══ D4 賣之前對永豐庫存 ═══
POS = {'e': 100.0, 'sl': 95.0, 'd': '2026-10-01', 'sh': 1000, 'k': 'atr2', 'mh': 20, 'm': 'live'}
def exit_case(inv, live=True, lead=None, rounds=1):
    fresh(LIVE=live)
    b = Broker({'2330': 90.0}, inv=inv)
    st = {'d': D, 'pos': {'2330': dict(POS, m='live' if live else 'sim')}, 'lead': lead or {}}
    for _ in range(rounds):
        A.exit_step(b, sj, st); nxt()
    return b, st
b, st = exit_case({'2330': 1000})
ok('D4a 🔬 對照:跌破停損、永豐庫存 1,000 股 = 程式記的 → 照賣 1,000 股、紀錄移除', b.shares('S') == 1000 and '2330' not in st['pos'], (b.trades, st['pos']))
b, st = exit_case({'2330': 400})
ok('D4b 永豐庫存只有 400 股(那天只成交一部分 / 你手動賣了)→ 只賣 400 股、紀錄清掉、🚨', b.shares('S') == 400 and '2330' not in st['pos']
   and has('永豐庫存只有 400 股') == 1, (b.trades, st['pos'], LOGS[-3:]))
b, st = exit_case({'2330': 0}, rounds=2)
ok('D4c 永豐那邊一股都沒有 → ⛔ 賣、紀錄留著(請你確認)、🚨 只講一次', b.n() == 0 and st['pos']['2330']['sh'] == 1000
   and has('永豐那邊已經沒有了') == 1, (b.trades, LOGS[-3:]))
b, st = exit_case(None)
ok('D4d 查不到永豐庫存 → 這一輪 ⛔ 賣、紀錄不動', b.n() == 0 and st['pos']['2330']['sh'] == 1000, b.trades)
b.inv = {'2330': 1000}; A.exit_step(b, sj, st)
ok('D4d2 下一輪查得到了 → 照賣', b.shares('S') == 1000 and '2330' not in st['pos'], b.trades)
b, st = exit_case({'2330': 1500}, lead={'2330': {'e': 80.0, 'd': '2026-10-01', 'sh': 1000, 'm': 'live'}})
ok('D4e 同一檔 👑 那本帳也記著 1,000 股、永豐庫存 1,500 → 🔥 這筆只賣得到 500 股(⛔ 賣到 👑 的)', b.shares('S') == 500
   and st['lead']['2330']['sh'] == 1000, (b.trades, st))
b, st = exit_case(None, live=False)
ok('D4f 模擬帳戶 ⛔ 查庫存 → 照賣', b.shares('S') == 1000 and b.inv_calls == 0, (b.trades, b.inv_calls))
fresh(LIVE=True)
b = Broker({'2001': 95.0}, inv={'2001': 500})
st = {'d': D, 'lead': {'2001': {'e': 100.0, 'd': '2026-10-01', 'sh': 2000, 'm': 'live'}}, 'lead_defer': {'d': D, 'sell': ['2001'], 'buy': [], 'book': 'lead'}}
A.leader_defer_step(b, sj, st, D, 'sell')
ok('D4g 👑 延後要賣的那筆:永豐只有 500 股 → 只賣 500 股、紀錄與清單都清掉', b.shares('S') == 500 and st['lead'] == {} and st['lead_defer']['sell'] == [],
   (b.trades, st))
def trim_case(inv):
    fresh(LIVE=True)
    b = Broker({'2001': 95.0}, inv=inv)
    held = {'2001': {'e': 100.0, 'd': '2026-10-01', 'sh': 2000, 'm': 'live'}}
    st = {'d': D, 'lead': held}
    left = A._trim_one(b, sj, st, held, '2001', held['2001'], '2001', 95.0, 1000, 'lead', D)
    return b, held, left
b, held, left = trim_case({'2001': 800})
ok('D4h ✂️ 收一半要賣 1,000 股、永豐只有 800 → 這一次先不收(回 1,000 股沒送)、紀錄不動、🚨', b.n() == 0 and left == 1000
   and held['2001']['sh'] == 2000 and has('收一半先不做') == 1, (b.trades, held, left))
b, held, left = trim_case({'2001': 2000})
ok('D4h2 🔬 對照:永豐 2,000 股 → 照收一半(賣 1,000、留 1,000)', b.shares('S') == 1000 and left == 0 and held['2001']['sh'] == 1000, (b.trades, held))
fresh(LIVE=True)
st = {'pos': {'2330': {'sh': 1000, 'm': 'live'}}, 'lead': {'2330': {'sh': 600, 'm': 'live'}}}
q1 = A._live_sell_qty(Broker(inv={'2330': 1600}), sj, st, '2330', 1000, 1000)
q2 = A._live_sell_qty(Broker(inv={'2330': 600}), sj, st, '2330', 1000, 1000)
ok('D4i 能賣的 = 永豐庫存 − 其他帳本記著的:1,600 − 600 = 1,000 → 照賣;600 − 600 = 0 → ⛔ 賣', q1 == (1000, '') and q2[0] == 0, (q1, q2))


# ═══ D5 一天最多 MAX_PICKS 檔 / D6 名單資料日 ═══
P_A = [{'s': '2330', 'trig': 100.0, 'stop': 95.0}, {'s': '2454', 'trig': 100.0, 'stop': 95.0}]
P_B = [{'s': '3008', 'trig': 100.0, 'stop': 95.0}, {'s': '1101', 'trig': 100.0, 'stop': 95.0}]
PX = {s['s']: 101.0 for s in P_A + P_B}
META = {'mkt': {'bear60': False}, 'data_date': P1}
bought = lambda b: sorted({t['sym'] for t in b.trades if t['side'] == 'B' and t['oid'].startswith('O')})
fresh()
b = Broker(PX); st = {'d': D, 'done': [], 'pos': {}}
A.hot_step(b, sj, st, META, P_A, D)
r1 = bought(b)
nxt(); A.hot_step(b, sj, st, META, P_B, D)
nxt(); A.hot_step(b, sj, st, META, P_B, D)
ok('D5a 今天已經買了 2 檔,名單中途重新發布(換成另外 2 檔)→ ⛔ 再買、講一次', r1 == ['2330', '2454'] and bought(b) == ['2330', '2454']
   and st.get('hot_n') == 2 and has('今天已經買了 2 檔') == 1, (r1, bought(b), st.get('hot_n'), LOGS[-3:]))
st2 = A.reset_day(st, DN)
b2 = Broker(PX)
A.hot_step(b2, sj, st2, dict(META, data_date=D), P_B, DN)
ok('D5b 🔬 對照:隔天(重置之後)→ 新名單照買', bought(b2) == ['1101', '3008'] and 'hot_n' in A.DAILY_KEYS and st2.get('hot_n') == 2, (bought(b2), st2.get('hot_n')))
fresh(DRY_RUN=True)
b = Broker(PX); st = {'d': D, 'done': [], 'pos': {}}
A.hot_step(b, sj, st, META, P_A, D); A.hot_step(b, sj, st, META, P_B, D)
ok('D5c 預覽(DRY_RUN)也照同一個上限算(⛔ 送單)', b.n() == 0 and st.get('hot_n') == 2 and sorted(st['done']) == ['2330', '2454'], (b.trades, st))
def fresh_case(meta, td=True):
    fresh()
    if not td:
        A._TD.clear()
    b = Broker(PX); st = {'d': D, 'done': [], 'pos': {}}
    A.hot_step(b, sj, st, meta, P_A, D)
    return b, st
b, _ = fresh_case(dict(META, data_date=P2))
ok('D6a 🔥 名單是上週五收盤算的(晚上掃描失敗那幾天)→ 今天 ⛔ 買、講原因', b.n() == 0 and has('不是今天之前最近的交易日') == 1, (b.trades, LOGS[-2:]))
b, _ = fresh_case({'mkt': {'bear60': False}})
ok('D6b 名單沒有資料日(舊格式 / 壞檔)→ ⛔ 買', b.n() == 0 and has('名單沒有資料日') == 1, b.trades)
b, _ = fresh_case(dict(META, data_date='2026/11/09'))
ok('D6c 資料日寫成 2026/11/09 也認得 → 照買', bought(b) == ['2330', '2454'], b.trades)
b, st = fresh_case(META, td=False)
ok('D6d 讀不到加權指數的日期 → 這一輪 ⛔ 買', b.n() == 0 and has('讀不到加權指數的日期') == 1, b.trades)
FJ['data/^TWII.json'] = [{'date': '2026/11/05'}, {'date': '2026/11/06'}, {'date': '2026/11/09'}, {'date': '2026/11/10'}]
nxt(); A.hot_step(b, sj, st, META, P_A, D)
ok('D6d2 下一輪讀得到了 → 自己恢復、照買', bought(b) == ['2330', '2454'], b.trades)
fresh()
FJ['data/^TWII.json'] = [{'date': '2026/11/05'}, {'date': '2026/11/06'}, {'date': '2026/11/09'}, {'date': '2026/11/10'}]
A._TD.clear()
ok('D6e 前兩個交易日:跳過週末、不含今天(⛔ 用天數)', A._prev_days(D) == [P1, P2] and A._prev_days(D, fetch=False) == [P1, P2], A._TD)


# ═══ D7 停機 ═══
fresh(LIVE=True)
open(A.HALT_FILE, 'w').close()
b = Broker(); e1 = send(b, {'d': D}); e2 = send(b, {'d': D}, buy=False, p={'e': 90.0, 'd': '2026-10-01', 'sh': 1000})
ok('D7a 停機檔在 → 買單、賣單都 ⛔ 送、丟守門、講原因', b.n() == 0 and held_(e1) and held_(e2) and has('手動停機檔') >= 1, (b.trades, e1, e2))
os.remove(A.HALT_FILE)
e3 = send(b, {'d': D})
ok('D7b 🔬 對照:刪掉停機檔 → 照送', e3 is None and b.n() == 1, (e3, b.trades))
def streak(fail_all, syms, live=True):
    fresh(LIVE=live)
    b = Broker(fail_all=fail_all)
    for s in syms:
        send(b, {'d': D}, sym=s); nxt()
    return b
b = streak(99, ['1101', '1102', '1103', '1104'])
ok('D7c 真實帳戶連續 3 次真的送單出錯(API 掛了)→ 第 4 檔 ⛔ 送、🛑 講一次;之後一直停著', b.tries.get(('1104', 'C'), 0) == 0
   and b.tries.get(('1103', 'C')) == 1 and A._SEND_HALTED and has('🛑 🚨 連續 3 次送單出錯') == 1, (b.tries, A._SEND_HALTED, LOGS[-3:]))
fresh(LIVE=True); b = Broker(fail_all=2)
for s in ('1101', '1102'):
    send(b, {'d': D}, sym=s)
send(b, {'d': D}, sym='1103')
b.fail_all = 2
for s in ('1104', '1105'):
    send(b, {'d': D}, sym=s)
send(b, {'d': D}, sym='1106')
ok('D7c2 🔬 對照:錯 2 次 → 成功一次(歸零)→ 再錯 2 次 → 還沒到 3 次,照送', not A._SEND_HALTED and b.n('1106') == 1, (A._SEND_HALTED, b.tries))
b = streak(99, ['1101', '1102', '1103', '1104'], live=False)
ok('D7c3 🔬 對照:模擬帳戶出錯 ⛔ 算(4 檔都有試)', b.tries.get(('1104', 'C')) == 1 and not A._SEND_HALTED, b.tries)
fresh()
A.halt_cmd('stop'); made = os.path.exists(A.HALT_FILE)
A.halt_cmd('resume'); gone = not os.path.exists(A.HALT_FILE)
ok('D7d halt_cmd:stop 建停機檔、resume 刪掉', made and gone, (made, gone))
home = tempfile.mkdtemp()
env = {k: v for k, v in os.environ.items() if k not in ('LIVE', 'STATE_PATH', 'AUTO_LOG')}
env.update(HOME=home, USERPROFILE=home)
r1 = subprocess.run([sys.executable, SRC_PATH, 'stop'], capture_output=True, text=True, env=env, cwd=home, timeout=60)
made = os.path.exists(os.path.join(home, '.stockai_auto_trade.STOP'))
r2 = subprocess.run([sys.executable, SRC_PATH, 'resume'], capture_output=True, text=True, env=env, cwd=home, timeout=60)
gone = not os.path.exists(os.path.join(home, '.stockai_auto_trade.STOP'))
ok('D7e 命令列:python auto_trade.py stop / resume 建 / 刪家目錄的停機檔(⛔ 登入、⛔ 下單)', r1.returncode == 0 and made and r2.returncode == 0 and gone
   and '停機檔' in r1.stdout, (r1.returncode, r1.stdout[-200:], r1.stderr[-300:], made, gone))
fresh()
A._SAVE_BROKEN = True
b = Broker(); e = send(b, {'d': D})
ok('D7f 狀態檔寫不進去(F3)→ 同一種守門:⛔ 送、丟守門(⛔ 算送單出錯)', b.n() == 0 and held_(e), (b.trades, e))
# 主迴圈:停機那幾輪 ⛔ 跑買進,今天有買、還沒湊交割款 → 🚨
def run_main(stop, st0=None):
    fresh()
    calls = []
    tmp = tempfile.mkdtemp()
    A.STATE_PATH, A._STATE_LIVE = os.path.join(tmp, 's.json'), os.path.join(tmp, 'live.json')
    if st0 is not None:
        import json
        with open(A.STATE_PATH, 'w', encoding='utf-8') as f:
            json.dump(st0, f)
    if stop:
        open(A.HALT_FILE, 'w').close()
    b = Broker({'2330': 101.0, '0050': 200.0})
    b.login = lambda **k: calls.append('login')
    b.logout = lambda: calls.append('logout')
    sys.modules['shioaji'] = NS(Shioaji=lambda simulation=True: b, constant=C)
    os.environ['SHIOAJI_API_KEY'], os.environ['SHIOAJI_SECRET_KEY'] = 'x', 'y'
    seq = [(datetime(2026, 11, 10, 13, 5), 13 * 60 + 5, D)] * 4 + [(datetime(2026, 11, 10, 13, 29), 13 * 60 + 29, D)]
    A.tpe_now = lambda: seq.pop(0) if len(seq) > 1 else seq[0]
    keep = (A.fetch_picks, A.hot_step, A.fills_report, A.reconcile_day, A.time.sleep, A.STATE_PATH, A._STATE_LIVE)
    A.fetch_picks = lambda: (META, P_A)
    A.hot_step = lambda *a, **k: calls.append('hot')
    A.fills_report = lambda *a, **k: calls.append('fills')
    A.reconcile_day = lambda *a, **k: calls.append('recon')
    A.time.sleep = lambda s: None
    try:
        rc = A.main()
    finally:
        A.fetch_picks, A.hot_step, A.fills_report, A.reconcile_day, A.time.sleep = keep[:5]
        A.tpe_now = lambda: (datetime(2026, 11, 10, NOW[0] // 60, NOW[0] % 60), NOW[0], D)
        sys.modules.pop('shioaji', None)
        if os.path.exists(A.HALT_FILE):
            os.remove(A.HALT_FILE)
    return rc, calls
_sp2, _sl2 = A.STATE_PATH, A._STATE_LIVE
try:
    rc, calls = run_main(True, {'d': D, 'done': [], 'pos': {}, 'hot_buy_amt': 150_000.0, 'park': {'sh': 3000, 'm': 'sim'}})
    ok('D7g 主迴圈:停機檔在 → 那幾輪 ⛔ 跑買進(hot 一次都沒叫)、照樣收工、🚨 今天有買又還沒湊交割款要你自己處理',
       rc == 0 and 'hot' not in calls and calls[-3:] == ['fills', 'recon', 'logout'] and has('這一輪不交易') == 1
       and has('停機中:今天自動下單買了') == 1, (rc, calls, LOGS[-6:]))
    rc, calls = run_main(False)
    ok('D7g2 🔬 對照:沒有停機檔 → 照常跑買進', rc == 0 and calls.count('hot') >= 1, (rc, calls))
finally:
    A.STATE_PATH, A._STATE_LIVE = _sp2, _sl2


# ═══ 守門順序 ═══
fresh(LIVE=True)
b = Broker({'2330': 101.0}, bal=10**9, att={('2330', 'C')}); st = {'d': D, 'done': [], 'pos': {}}
A.hot_step(b, sj, st, META, P_A[:1], D)
b.bal = 0; nxt()
A.hot_step(b, sj, st, META, P_A[:1], D)
ok('G1 整張那筆永豐其實收到了(回應逾時)、下一輪錢不夠 → 還是先把收到的那張認回來記部位(1,000 股),只擋還沒送的零股',
   st['pos'].get('2330', {}).get('sh') == 1000 and any(e.get('st') == 'adopt' for e in st['ord']) and b.n('2330') == 1, (st.get('pos'), b.trades, LOGS[-3:]))
fresh(LIVE=True)
b = Broker({'2330': 101.0}, rej={('2330', 'C'): 1}); st = {'d': D, 'done': [], 'pos': {}}
A.hot_step(b, sj, st, META, P_A[:1], D)
open(A.HALT_FILE, 'w').close(); nxt()
A.hot_step(b, sj, st, META, P_A[:1], D)
t2 = b.tries.get(('2330', 'C'))
os.remove(A.HALT_FILE); nxt()
A.hot_step(b, sj, st, META, P_A[:1], D)
ok('G2 送單出錯 → 下一輪查過永豐「確定沒收到」但被停機擋下 → ⛔ 吃掉唯一那次重送:停機解除後照樣重送一次、買到 1,485 股',
   t2 == 1 and st['pos'].get('2330', {}).get('sh') == 1485 and b.tries.get(('2330', 'C')) == 2, (t2, b.tries, st.get('pos'), LOGS[-4:]))


# ═══ 策略參數沒動 ═══
if not INJECT:
    fp = subprocess.run([sys.executable, os.path.join(ROOT, 'scripts', 'test_release_gate.py')], capture_output=True, text=True, cwd=ROOT)
    ok('⛔ 策略參數沒動:test_release_gate 照樣綠(指紋 = 使用者核准的那一份)', fp.returncode == 0, fp.stdout[-300:])
ok('預設值:停機檔在家目錄 .stockai_auto_trade.STOP、連續出錯上限 3 次', DEF and SRC0.count("HALT_FILE = os.path.expanduser('~/.stockai_auto_trade.STOP')") == 1
   and A._ERR_STREAK_MAX == 3)

if INJECT:
    print(f"\n{'✅ 注入有被抓到(' + str(bad) + ' 條紅)' if bad else '❌ 注入沒被抓到'}")
    sys.exit(0 if bad else 1)
print(f"\n{'✅' if not bad else '❌'} AUTO_GUARD {'全部通過' if not bad else f'{bad} 條沒過'}")
sys.exit(1 if bad else 0)

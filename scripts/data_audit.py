#!/usr/bin/env python3
"""🩺 全盤資料體檢 —— 一支指令查完「資料有沒有、新不新、對不對接、有沒有互相打架」。

╔══════════════════════════════════════════════════════════════════════╗
║ 這支存在的理由(使用者 2026-07-30 問的):                              ║
║   「為何我請你檢查整份資料,你還是一輪一輪才找到錯?                     ║
║     我要怎麼下指令你才能全盤找到,並檢查連動與資料連接錯誤?」            ║
║                                                                      ║
║ 老實說,之前的檢查是**結構性**的(檔案在不在、能不能解析、id 有沒有重複),║
║ 抓不到**語意性**錯誤(41,613 這個數字本身是錯的)。語意錯只有兩種抓法:  ║
║   ① 有外部對照(使用者給籌碼K線截圖)—— 這是最有效的,請繼續給          ║
║   ② 把「內部應該一致的東西」互相對帳 —— 這支就是做這件事,而且可重複跑  ║
║                                                                      ║
║ 下指令方式:直接說「跑資料體檢」,我就執行這支並逐項回報。               ║
╚══════════════════════════════════════════════════════════════════════╝

檢查五類:
  A. 檔案存在 / 可解析 / 內容非空          (前端 fetch 的每一個 data/*.json)
  B. 新鮮度                                (更新時間 vs 該檔的預期節奏)
  C. 錯誤欄位                              (任何 *_error 有值)
  D. 前後端對接                            (前端讀的欄名,後端到底有沒有產)← 連接錯誤
  D3. macro_cache 對接                     (前端用巢狀形狀讀的欄位,那份檔有沒有)← V75.2.4
  D2. 關鍵欄位缺漏                          (檔案在、能解析,但「該有的那半沒有」)← V72.2.6
  E. 連動一致性                            (同一個指標出現在多個檔,值要一致)← 連動
  E2. 榜單 vs 原始資料                      (今日訊號榜的價格/日期,跟 data/{sym}.json 對不對得上)

資料來源:gh-pages 分支(= 使用者手機真正讀到的那份),用 git 讀,不打網路。
用法:python3 scripts/data_audit.py [--ref origin/gh-pages]
"""
import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TW = timezone(timedelta(hours=8))

# 每個檔的預期更新節奏(小時)。超過 → 報「過期」。
# None = 不檢查新鮮度(靜態對照表 / 手動維護 / 週月更)
CADENCE_H = {
    'macro_risk.json': 6,        # 每 4 小時 cron
    'macro_cache.json': 30,      # 每日採礦
    'radar.json': 30,
    'top_picks.json': 30,
    'breadth.json': 30,
    'sector_heat.json': 30,
    'sector_chip_flow.json': 30,
    'attention_status.json': 30,
    'lowbase_picks.json': 30,
    'global_news.json': 12,
    'radar_news.json': 12,
    'industry_pe.json': 72,
    'industry_map.json': None,
    'concept_stocks.json': 168,
    'insider.json': 800,         # 董監月更
    'dividends.json': 192,       # 💰 dividend_sweep 一週一次(週六 21:30 UTC);V79.5.4 前沒登記 → 預設 30h 天天誤報
    'day_trade.json': None,      # V71.5.4 已被 daytrade.json 取代;🗑️ V79.0.0 前端兩個都不讀了
    # 🗑️ V79.0.0 券商分點 + 10 個付費資料集(daytrade/fmx_pack/disposition/broker_*/holders…)已移除,不再檢查
    # 🕐 盤中才產出的:收盤後 / 假日本來就會舊,不算問題
    'live_quotes.json': None,
    'tick_flow.json': None,
    'daytrade_pack.json': None,
    'live_index.json': None,     # 🌅 V73.9.0 盤前(08:45~09:00)才產的台指期快照
    'paper_trades.json': None,   # 紙上交易,有訊號才寫
    'premkt_log.json': 96,       # 🌅 V79.5.5 盤前紀錄:只有晚上 daily_miner 那輪寫(平日一天一次;週末 + 一天假 ≤96h)
    'trump_posts.json': 80,      # 🗽 V80.2.1 川普發文:跟在平日早上的總經採礦 / 盤前新聞後面(週一早上接週五 ≈ 72h)
    'mops_recent.json': 80,      # 📢 V82.2.9 重大訊息每天那一份:跟在每日採礦後面(週一傍晚接週五 ≈ 72h)
    'insider_recent.json': 80,   # 📢 V82.2.9 申報轉讓每天那一份:同上
    'dip_pick.json': 80,         # 📉 V82.0.0 大跌撿便宜清單:playbook_scan 每個平日晚上產(週一晚上接週五 ≈ 72h)
    'crash_events.json': 80,     # 📉 V82.0.0 大跌事件:同上,跟 dip_pick 同一步
    'lead_dd.json': 80,          # ✂️ V82.0.7 👑 跌 20% 收一半的狀態:playbook_scan 每個平日晚上產(自動下單 / App / Telegram 都讀它)
    'mood.json': 80,             # 🧠 V82.5.5 產業作戰室「🧠 人性」頁:playbook_scan 每個平日晚上產(只有作戰室讀)
    'mood_hist.json': 80,        # 🧠 V82.5.5 同上的累積檔(每天一列,只增不減)
    # 📚 V82.5.7 長歷史每天接著補(scripts/hist_daily.py,明日作戰清單那一步;只在有新資料時才寫 → updated = 最後一次真的接上的時間)
    'fi_mkt_hist.json': 80,      # 外資現貨 / 外資台指期 / 整體融資 / 期現基差(週一晚上接週五 ≈ 72h)
    'taifex_hist.json': 80,      # 選擇權 P/C / 台指期大額交易人 / 小台散戶多空比
    'dtr_hist.json': 80,         # 📊 全市場當沖占比(證交所 TWTB4U 統計表;同一步每晚收)
}

# 🏦 V82.1.5 這幾個檔的 updated 是「採礦那天」不是資料日:採礦每天把同一份舊資料重寫、updated 寫今天
#   → B 類照 updated 判新鮮度永遠通過(tdcc.json 資料停在 2026-08-07 整整三個月,體檢一次都沒叫)。
#   這裡改看資料日欄位;值 = (欄位, 允許幾天, 說明)。
DATA_DATE_RULE = {
    # 集保每週五的資料、週末公布;extras_miner 看到資料日超過 9 天會自己補抓一次 → 12 天還沒換 = 補抓失敗
    'tdcc.json': ('date', 12, '集保週資料;extras_miner 舊了會自己補抓(tdcc_sweep.update),去看那輪採礦 log 的「集保」那行'),
}


def data_date_findings(f, j, now):
    """🏦 V82.1.5 用資料日(⛔ updated)判新鮮度。回 [(等級, 訊息)]。"""
    rule = DATA_DATE_RULE.get(f)
    if not rule or not isinstance(j, dict):
        return []
    key, allow_days, why = rule
    raw = re.sub(r'[^0-9]', '', str(j.get(key) or ''))[:8]
    try:
        d = datetime.strptime(raw, '%Y%m%d').date()
    except ValueError:
        return [('⚠️', f'data/{f} 找不到資料日({key}),⛔ 拿 updated 代替(那是採礦日)')]
    gap = (now.date() - d).days
    if gap > allow_days:
        return [('⚠️', f'data/{f} 資料日 {d:%m/%d} 已距今 {gap} 天(預期 ≤{allow_days} 天;updated 是採礦日不算)—— {why}')]
    return []


# 🌅 V79.5.5 index.html 沒有 fetch、但也要體檢的檔(只有產業作戰室讀)
#    first = 第一次應該出現在 gh-pages 的台北日期;在那之前不在是正常的(⛔ 過了那天照常報 ❌,不是無條件豁免)
EXTRA_FILES = {
    'premkt_log.json': {'first': '2026-10-26',
                        'why': '盤前紀錄:平日早上 05:00~08:59 那幾輪先存進 macro_risk.premkt_recent,'
                               '晚上 daily_miner 那輪才寫成這個檔'},
    'mood.json': {'first': '2026-11-21',
                  'why': '🧠 人性頁(V82.5.5):平日晚上接在明日作戰清單後面算(scripts/mood_build.mjs)'},
    'mood_hist.json': {'first': '2026-11-21',
                       'why': '🧠 人性頁的累積檔(V82.5.5):同上,每天一列'},
    'fi_mkt_hist.json': {'first': '2026-10-20',
                         'why': '📚 大盤外資 / 融資 / 基差長歷史:10/20 手動補挖,V82.5.7 起明日作戰清單那一步每天接著補(scripts/hist_daily.py)'},
    'taifex_hist.json': {'first': '2026-10-20',
                         'why': '📚 選擇權 P/C / 期貨大戶長歷史:同上'},
    'dtr_hist.json': {'first': '2026-11-21',
                      'why': '📊 全市場當沖占比(V82.5.8):明日作戰清單那一步每晚從證交所收、往前補幾天(scripts/hist_daily.py)'},
}

META_KEYS = {'updated', 'generated', 'date', 'data_date', 'ts', 'miner_version', 'count', 'total'}

# 🕐 盤中才產出的檔:收盤後/假日不在 gh-pages 是正常的,不是缺口。
#    ⚠️ 要驗這幾個檔,必須**盤中**再跑一次體檢 —— 收盤後跑再久都不會出現。
INTRADAY_ONLY = {'live_quotes.json', 'tick_flow.json', 'daytrade_pack.json',
                 # 🌅 V73.9.0 盤前台指期快照 —— 收盤後不在 gh-pages 是正常的,
                 #    但 B2 仍會用「相對全站最新資料日」條件式檢查它有沒有默默停產。
                 'live_index.json'}

# 📌 「刻意不在 gh-pages」的檔:報成缺口會誤導,把「為什麼」寫在這裡當活文件。
#    2026-07-30 首跑時我把這幾條都寫成「缺口待修」,逐條讀原始碼才發現是刻意的 ——
#    照著修會把已經下架的東西又接回來。工具只知道「檔案不在」,不知道「本來就不該在」。
#    ⚠️ 新增項目前務必先 grep 過:`rm -f`、`= False`、「退役」「停用」「暫停」。
# 🗂️ V72.1.2 「已被取代、payload 空掉是正常的」舊檔 —— ⛔ 別報成錯誤
#   工具只知道「檔案是空的」,不知道「它已經退休了」。
#   ⚠️ 誤報留著會讓人養成忽略體檢輸出的習慣,真的壞掉那條就被淹掉了。
SUPERSEDED = {
    'day_trade.json': 'V71.5.4 起前端改讀 daytrade.json,這個舊檔只留備援,空掉不影響',
}

DELIBERATELY_ABSENT = {
    'chief_ai_cache.json':
        'chief_ai_batch.py 2026-06 退役,daily_miner.yml 每次部署都 rm -f 這個檔;'
        '前端 V16.7 已有 stale 判定(>2 天視同無 cache)並自動 fallback radar_matrix',
    'biz_profile.json':
        'theme_news.py::main() 的 ok_b=False 是寫死的 —— run#3 已印出 TWSE/TPEX '
        '「公司基本資料」全部欄位確認官方 API 沒有業務說明文字欄。要做是先找來源,不是改程式',
}


def sh(*a):
    return subprocess.run(a, capture_output=True, text=True).stdout


ROOT_LEVEL = {'macro_cache.json', 'futures_cache.json', 'margin_cache_stock.json'}


def parse_strict(text):
    """跟手機的 JSON.parse 一樣嚴格 → (物件, None) 或 (None, 'PARSE_FAIL: …')。純函式(selftest 測得動)。
    🇺🇸 2026-12-18:Python 的 json.loads 預設收字面 NaN / Infinity,手機收不了 —— 12/16 那份 macro_cache 整排 NaN,
       體檢照樣說「能解析」(⛔ 用 Python 的寬鬆標準替手機判)。"""
    def _bad(c):
        raise ValueError(f'字面 {c}(手機 JSON.parse 讀不了整份)')
    try:
        return json.loads(text, parse_constant=_bad), None
    except Exception as e:
        return None, f'PARSE_FAIL: {str(e)[:60]}'


def read_json(ref, path):
    raw = subprocess.run(['git', 'show', f'{ref}:{path}'], capture_output=True, text=True)
    if raw.returncode != 0 and Path(path).name in ROOT_LEVEL:
        # gh-pages 上這幾個歷史因素放在根目錄,不在 data/
        raw = subprocess.run(['git', 'show', f'{ref}:{Path(path).name}'], capture_output=True, text=True)
    if raw.returncode != 0:
        return None, 'MISSING'
    return parse_strict(raw.stdout)


def payload_size(j):
    if isinstance(j, list):
        return len(j)
    if not isinstance(j, dict):
        return 0
    real = {k: v for k, v in j.items() if k not in META_KEYS and not str(k).startswith('__')}
    if len(real) == 1:
        v = next(iter(real.values()))
        if isinstance(v, (list, dict)):
            return len(v)
    return len(real)


def parse_ts(j):
    """從常見欄位取更新時間,回 datetime(台北)或 None。"""
    if not isinstance(j, dict):
        return None
    for k in ('updated', 'generated', 'data_date', 'date'):
        v = j.get(k)
        if not isinstance(v, str) or len(v) < 8:
            continue
        t = v.strip().replace('/', '-')
        for fmt in ('%Y-%m-%d %H:%M', '%Y-%m-%dT%H:%M:%SZ', '%Y-%m-%dT%H:%M:%S',
                    '%Y-%m-%d %H:%M:%S', '%Y-%m-%d'):
            try:
                d = datetime.strptime(t[:len(datetime.now().strftime(fmt))], fmt)
                if fmt.endswith('Z'):
                    d = d.replace(tzinfo=timezone.utc).astimezone(TW)
                else:
                    d = d.replace(tzinfo=TW)
                return d
            except Exception:
                continue
        m = re.match(r'(\d{4})-(\d{2})-(\d{2})', t)
        if m:
            return datetime(int(m[1]), int(m[2]), int(m[3]), tzinfo=TW)
    return None


def frontend_fetched_files():
    """index.html 裡 fetch 的 data/*.json 檔名(去掉 data/chips/ 逐檔)。"""
    src = (ROOT / 'index.html').read_text(encoding='utf-8')
    names = set(re.findall(r"['\"`]data/([A-Za-z_][\w.^-]*\.json)['\"`?]", src))
    names |= set(re.findall(r"data/([A-Za-z_][\w.^-]*\.json)\?", src))
    return {n for n in names if '{' not in n and '$' not in n}


def macro_fields_read():
    """index.html 從 _macroRiskCache 讀了哪些欄名(mr.x / macro.x / this._macroRiskCache?.x)。"""
    src = (ROOT / 'index.html').read_text(encoding='utf-8')
    pats = [r'\bmr\.([a-z][a-z0-9_]{2,})', r'\bmacro\.([a-z][a-z0-9_]{2,})',
            r'_macroRiskCache\s*\?\?\s*\{\}\)\.([a-z][a-z0-9_]{2,})',
            r'_macroRiskCache\s*\)?\s*\?\.\s*([a-z][a-z0-9_]{2,})']
    out = set()
    for p in pats:
        out |= set(re.findall(p, src))
    # 過濾明顯是方法/JS 內建的
    skip = {'length', 'forEach', 'map', 'filter', 'then', 'catch', 'toFixed', 'slice',
            'push', 'join', 'sort', 'keys', 'values', 'includes', 'replace', 'split',
            'indexof', 'tolowercase', 'touppercase', 'concat', 'reduce', 'some', 'every'}
    return {f for f in out if f.lower() not in skip}


def macro_cache_fields_read():
    """index.html 用「巢狀形狀」(`X.<key>.close` / `X.<key>.chg_pct`)讀了哪些 macro_cache 欄名。

    🚨 V75.2.4 為什麼要有這一類:D 類**只檢查 macro_risk.json**,
       而 `_calcRiskScore` 整支讀的是 `macro_cache` —— 它要的
       `es_fut` / `nq_fut` / `gold` / `usdjpy` 在那份檔裡**根本不存在**
       → 那四個因子**永遠是 null = 永遠不計分**,而註解還寫著「期貨夜盤優先」。
       A/B/C/D/D2 五類**全部放過它**(檔案沒問題、沒有 error 可報、D 沒看這份檔)。
    ⭐ 判別用「形狀」不是變數名:`macro_cache` 是巢狀的(`sox.close` / `sox.chg_pct`),
       `macro_risk` 是扁平的(`sox` / `sox_chg_pct`)→ 看到巢狀寫法就是在讀 macro_cache。
    """
    src = (ROOT / 'index.html').read_text(encoding='utf-8')
    out = set()
    # ⚠️ ⛔ 註解行不算 —— 註解裡常常引用「舊寫法」來說明為什麼不能那樣寫
    #   (第一版就把自己剛寫的那句註解報成違規 = 誤報,而誤報會讓人養成忽略體檢的習慣)。
    for ln in src.split('\n'):
        t = ln.strip()
        if t.startswith('//') or t.startswith('*') or t.startswith('/*'):
            continue
        # 🚨 第一版寫 `\b\w+\.` 當前綴 → 注入 `(this._marketSnapshot || {}).banana?.chg_pct`
        #   **抓不到**(前面是 `)` 不是 \w)= 偵測器有洞。⭐ 前綴只要求一個 `.`,⛔ 不限定它前面是什麼。
        for m in re.finditer(r'\.\s*([a-z][a-z0-9_]{1,})\s*\??\.\s*(close|chg_pct)\b', ln):
            out.add(m.group(1))
    skip = {'data', 'value', 'val', 'item', 'row', 'last', 'prev', 'cur', 'bar', 'k', 'd'}
    # 🚨 V77.7.2 誤報:`_STOPFILL_EDGE.rows.don40.close`(停損「收盤成交」那組的成績)長得跟巢狀讀 macro_cache 一樣
    #   → 出場規則的 key(don / don40 / atr2 / chand2 / trail8 / ma5)⛔ 不是總經欄位,排除。
    return {f for f in out if f not in skip and not _EXIT_KEY.match(f)}


_EXIT_KEY = re.compile(r'^(?:don\d*w?|atr\d+|chand\d+|trail\d+|ma\d+)$')


# ── D2. 關鍵欄位缺漏(V72.2.6)────────────────────────────────────────
# ⭐ 為什麼要有這一類:`market_stats.json` 從 V72.0.3 上線到 V72.2.1 **一直只有 pb 沒有 margin**
#    —— 檔案在、能解析、118 bytes 也不算「空」,A 類全綠;而 D 類**只檢查 macro_risk.json**,
#    完全沒看它。於是「全市場融資維持率」做好了卻一次都沒產出過,零錯誤訊息、workflow 全綠。
#    (真因是採礦端兩層 `if` 巢狀,同一個坑修了兩次才對 —— 見 CLAUDE.md V72.2.1/V72.2.3。)
#
# ⛔ 這裡刻意用**明確清單**而不是自動推導:自動掃前端讀哪些欄位會產生大量誤報,
#    而 CLAUDE.md 鐵則說「誤報留著會讓人養成忽略體檢輸出的習慣」。
#    ⚠️ 新增任何「一個檔裡有多個互相獨立的區塊」的採礦產物時,記得加進來。
EXPECTED_KEYS = {
    # 檔名: (該有的頂層 key, 少了的話是什麼意思)
    'market_stats.json': [
        ('pb', '全市場 P/B 分位數(compute_market_pb_percentiles)'),
        ('margin', '全市場融資維持率(compute_market_margin_health)'),
    ],
    'today_signals.json': [
        ('bull', '今日正期望值訊號榜(daily_signal_scan.mjs)'),
        ('scanned', '掃了幾檔'),
    ],
    # 📦 V76.1.8 財報三表切片(fin_slice.mjs → fin_backfill.yml 推 data 分支 → daily_miner 帶上 gh-pages)
    #    抽 2330 一檔當代表:檔在但沒有 q(季資料)/ cum_fixed(累計還原標記)= 切片器壞了
    'fin/2330.json': [
        ('q', '財報三表 12 季(存貨/現金流/EPS,fin_slice.mjs)'),
        ('cum_fixed', '現金流量表累計→單季的還原標記(空 = 沒還原,DOI 會假裝一直去化)'),
    ],
    # 🏷️ V80.1.7 被動 ETF 成分進出(etf_miner.py):pbase = 明天的基準,pchg = 有進出的那幾天(累積,回補不了)
    #    少了 pbase = 那一段沒跑到 → 之後換成分的日子永遠記不到(⛔ pchg 是空的不算錯,一年才幾次)
    'etf_tracking.json': [
        ('pbase', '被動 ETF 每檔的成分基準(前一個交易日最後那份;少了就記不到換成分)'),
    ],
}

# 同一個指標出現在多個檔 → 值必須一致(連動對帳)
#  ⚠️ 已知結論(2026-07-30 對照籌碼K線驗過):同一指標在這兩個檔不一致時,
#     **macro_risk.json 是對的**(每 4 小時 cron,美股收完才抓);
#     macro_cache.json 由 miner.py 在 16:30 那輪抓,美股當天還沒收 → 拿到前一個 session,
#     卻被 yfinance 標上今天的日期,所以「日期一樣但數字不一樣」。
#     🚨 V75.2.3 更正:上面那句「前端目前沒有任何卡片讀 usMacroCache 的 dji/sox/tsm/vix
#     (已 grep 確認)」**是錯的** —— 實際上有兩處在讀 macro_cache 的 `vix.close`:
#     ① 美股列的 VIX 顯示 ② `_calcRiskScore`(風險指數)。
#     後者最嚴重:**畫面顯示的 VIX 跟拿去計分的 VIX 不是同一個數字**,而那在畫面上看不出來。
#     → 前端已抽成 `app._vixState()`(macro_risk 優先 → macro_cache 備援)。
#     ⭐ 教訓:**「已 grep 確認」要寫清楚 grep 了什麼字串** —— 當時大概只搜了 `usMacroCache.vix`,
#        而真正的呼叫端寫的是 `m.vix?.close` / `mr.vix`,搜不到。
#     ⭐ 這條對帳**照樣留著**,但它問的問題要講清楚(見下面的訊息):
#        日期相同 = 抓取時間不同(盤中報價),⛔ 不是誰算錯;
#        B 的日期明顯落後 = macro_cache 停更,**那才要動作**。
CROSS_CHECKS = [
    # (說明, 檔A, 取值路徑A, 檔B, 取值路徑B, 容差, 誰為準)
    ('費半 SOX',   'macro_risk.json', ('sox',), 'macro_cache.json', ('sox', 'close'), 0.5, 'macro_risk'),
    ('道瓊 DJI',   'macro_risk.json', ('dji',), 'macro_cache.json', ('dji', 'close'), 0.5, 'macro_risk'),
    ('VIX',        'macro_risk.json', ('vix',), 'macro_cache.json', ('vix', 'close'), 0.2, 'macro_risk'),
    ('台積電 ADR', 'macro_risk.json', ('tsm',), 'macro_cache.json', ('tsm', 'close'), 0.5, 'macro_risk'),
]


def _err_parts(v):
    """把一個 `*_error` 欄位攤成「真的有內容的那幾項」;沒有內容就回空 list。

    🐛 V77.4.5 —— C 類原本直接拿那個欄位當布林用,而 **非空 dict 恆為 truthy**
      → `confcall.json` 的 `src_error = {'sii': None, 'otc': None, 'names': None}`
      (三個市場都沒事)被當成「error 有值」,接著矛盾偵測又拿到有值的 `src`
      → ❌ 誤報「src 有值但 src_error 說有問題」。
    ⭐ 誤報留著會讓人養成忽略體檢輸出的習慣,真的壞掉那條就被淹掉了
      (同 `SUPERSEDED` 清單、同 V72.1.2 那三個美股期貨的理由)。
    ⛔ 但**不可**因此放過 V72.3.2 那種「錯誤包在 dict 裡」的情況 → dict 只往下走一層,
      有值的子項逐一回報(`src_error.sii = 403 …`),⛔ 不是整包丟掉。
    """
    #   ⚠️ 先用 `not v` 把**純量**的 falsy(None / False / 0 / '' / 空容器)一次擋掉 ——
    #   這樣純量的行為跟舊版 `and v` **完全一樣**(⛔ 不可趁機改掉它:`*_error = 0`
    #   舊版不報,新版也不該報)。只有「**非空容器**」才是這次要修的那件事。
    if not v:
        return []
    if isinstance(v, dict):
        return [(str(kk), vv) for kk, vv in v.items() if vv]
    if isinstance(v, (list, tuple)):
        return [(f'[{i}]', vv) for i, vv in enumerate(v) if vv]
    if isinstance(v, str) and not v.strip():
        return []
    return [('', v)]


def d2_findings(fname, j, keys):
    """D2 類(V72.2.6,V79.4.5 抽出來才測得動):檔案在,但「該有的那半」沒有。

    回 [(icon, msg)]:
      ❌ 沒有值、也沒有 `{k}_error` → 查不出是算不出來還是根本沒跑到(陷阱 #9 / #22)
      ⚠️ 沒有值、但有 `{k}_error`  → 守門刻意擋掉並留了原因
      ℹ️ **空的**、但有 `{k}_why`  → 💸 V79.4.5「今天就是沒有」有交代(例:today_signals 的 bull 今天沒有過關的),⛔ 不算缺
         ⚠️ `_why` 只認「空的」(空 list / dict / 字串);整個欄位不見 ⛔ 不可以拿 `_why` 搪塞
    """
    out = []
    for k, what in keys:
        v = j.get(k)
        if v is None or (isinstance(v, (dict, list, str)) and len(v) == 0):
            err = j.get(f'{k}_error')
            why = j.get(f'{k}_why')
            if v is not None and why:
                out.append(('ℹ️', f'{fname} 的 `{k}` 是空的,有交代原因:{str(why)[:90]}'))
            elif err:
                # ⭐ 有寫原因 = 守門刻意擋掉的(陷阱 #22 的正確做法)→ 降級成警告,不是明確錯誤
                out.append(('⚠️', f'{fname} 少了 `{k}`({what}),但有寫原因:{str(err)[:90]}'))
            else:
                out.append(('❌', f'{fname} 少了 `{k}`({what}),而且**沒有 {k}_error** '
                                 f'→ 查不出是「算不出來」還是「根本沒跑到」(同陷阱 #9/#22)'))
    return out


def c_findings(f, j):
    """C 類:把一個檔的 `*_error` 掃成 [(圖示, 訊息)]。

    ⭐ V77.4.5 抽成 module-level 純函式,才有辦法用**合成資料注入**驗它叫不叫得出來
      —— ⛔ 以前整段長在 `audit()` 裡,而 `audit()` 要打 git 讀 gh-pages
      → 注入驗證根本做不了 = 這個偵測器從來沒被驗過(它也因此誤報了很久)。
    ⛔ 迴圈內文與原本**逐字相同**(只是把 `add()` 換成本地閉包),⛔ 不可趁機改判定。
    """
    out = []

    def add(icon, _cls, msg):
        out.append((icon, msg))

    for k, v in j.items():
        if str(k).endswith('_error') and _err_parts(v):
            # ⭐ V77.4.5:dict 型的 error 只報**有值的子項**(全 None = 沒事,⛔ 不報)
            for _sub, _sv in _err_parts(v):
                _label = f'{k}.{_sub}' if _sub else str(k)
                add('⚠️', 'C', f'data/{f} 的 {_label} = {str(_sv)[:70]}')
            # 🐛 V72.1.2 ⭐ 新增「值與 error **自相矛盾**」偵測 ——
            #   體檢原本只會分別報「這個 error 有值」,**看不出值本身還在**,
            #   所以 taifex_backwardation = -156.0 配「不計價差」那次它漏報了。
            #   ⛔ 這一類比「那格空著」危險得多:使用者會拿一個不該信的數字去做決定。
            #   典型成因:守門把值設成 None,但斷崖防護(last-good)又把昨天的填回去
            #   → 昨天的數字配今天的日期(陷阱 #34)。
            base = str(k)[:-len('_error')]
            bv = j.get(base)
            # ⚠️ 但要先排除**刻意的**情況,否則會誤報(首跑就誤報了 3 個)——
            #   有些 error 針對的是**衍生欄位**而不是值本身:
            #   例如 es_fut_error =「不給漲跌%」→ **價位是可信的**,只是不給方向(V72.0.5),
            #   那不叫矛盾。同理「內插/fallback/已保留舊值」都是有交代的降級,不是壞掉。
            #   ⭐ 只有 error 針對「值本身不可信」時,值還在才是真矛盾。
            _intentional = ('不給漲跌', '不給方向', '方向待確認', '內插',
                            'fallback', '已保留', '沿用', '備援')
            #   ⚠️ V77.4.5 再收一道:**只對字串型 error 做矛盾偵測**。
            #   陷阱 #34 的實例(`taifex_backwardation_error` = 「不計價差」)全是字串;
            #   而 dict 型的 error(如 `src_error` 分市場)講的是「哪一條腿掛了」,
            #   那份值本身是**其他腿**湊出來的 → 有值⛔ 不算矛盾。
            if (isinstance(v, str) and bv is not None
                    and not (isinstance(bv, (list, dict, str)) and len(bv) == 0)
                    and not any(t in str(v) for t in _intentional)):
                add('❌', 'C', f'data/{f} 的 {base} 有值({str(bv)[:28]})但 {k} 說有問題'
                               f' → 兩者矛盾,多半是守門清掉後又被 last-good 填回昨天的值(陷阱 #34)')
        # 🆕 V72.3.2 ⭐ **巢狀** error:C 類原本只掃頂層 → 把錯誤包在 dict 裡的完全看不見。
        #   實例:`macro_risk.json` 的 `business_signal` = {'light':None,'score':None,
        #   'error':'Expecting value: line 1 column 1'} —— 景氣對策信號抓不到(陷阱 #23,
        #   拿到 HTML 去 parse JSON),而頂層 `business_signal_error` 是 None
        #   → **體檢從上線到 V72.3.2 一路放過它**。
        #   ⛔ 只往下走一層(再深就會開始誤報,而誤報會讓人養成忽略體檢的習慣)。
        elif isinstance(v, dict):
            for kk, vv in v.items():
                if not vv:
                    continue
                lk = str(kk).lower()
                if lk == 'err' or lk.endswith('error'):
                    add('⚠️', 'C', f'data/{f} 的 {k}.{kk} = {str(vv)[:70]}'
                                   f'(⭐ 巢狀 error —— 頂層 {k}_error 是空的,所以以前掃不到)')
    return out


# ── G. 上市融資券有沒有用到證交所「帶日期」那份(V79.6.6)────────────────
#   2026-05 起上市股融資錯位:帶日期那份讀不到 → 改用沒有日期參數的 OpenAPI 寫成當天
#   (傍晚證交所還沒更新時那份是前一天的);05-13~06-11 更是每天都跟前一天一模一樣。A~F 類全部放過它
#   (檔案在、能解析、沒有 *_error)。→ 讀 margin_cache_stock.json 的 `_src`(採礦每一天記的來源)。
def g_findings(mc):
    """回 [(圖示, 訊息)]。⛔ 傍晚還沒公布那一天沒收是正常的 → 只給 ⚠️;兩天一模一樣才是 ❌。"""
    out = []
    if not isinstance(mc, dict):
        return out
    days = sorted(k for k, v in mc.items() if not str(k).startswith('_') and isinstance(v, dict) and v)
    if not days:
        return out
    srcs = mc.get('_src') if isinstance(mc.get('_src'), dict) else {}
    if 'twse_dated' not in (srcs.get(days[-1]) or {}):
        out.append(('⚠️', f'margin_cache_stock.json 最新一天 {days[-1]} 的來源紀錄沒有 twse_dated'
                          '(V79.6.6 之前的格式)→ 看不出上市那份有沒有帶日期'))
    miss = [d for d in days[-5:] if 'twse_dated' in (srcs.get(d) or {}) and not (srcs.get(d) or {}).get('twse_dated')]
    for d in miss:
        out.append(('⚠️', f'上市融資券 {d} 沒有收(原因:{str((srcs.get(d) or {}).get("twse_why") or "?")[:70]})'
                          ' —— 傍晚還沒公布是正常的、下一輪會補;連好幾天都這樣才是壞掉'))
    dated = [d for d in days if sum(1 for x in mc[d].values() if isinstance(x, dict) and x.get('dt')) >= 300]
    _last = dated[-4:]
    for a, b in zip(_last, _last[1:]):        # 相鄰兩天(⛔ zip(x[-4:], x[-3:]) 會變成自己跟自己比)
        A, B = mc[a], mc[b]
        com = [k for k, v in A.items() if isinstance(v, dict) and v.get('dt') and (v.get('margin_balance') or 0) > 0
               and isinstance(B.get(k), dict) and B[k].get('dt')]
        if len(com) >= 300:
            same = sum(1 for k in com if A[k].get('margin_balance') == B[k].get('margin_balance'))
            if same / len(com) >= 0.9:
                out.append(('❌', f'上市融資 {a} 與 {b} 有 {same}/{len(com)} 檔一模一樣 → 很可能同一份資料寫成兩天'
                                  '(2026-05~06 那次就是這樣;正常一天只有一成左右沒變)'))
    return out


# ── F. 日 K 不是官方成交價(陷阱 #46,V77.7.0)────────────────────────
#   判準:收盤價不在台股跳動單位格上 = 不是官方成交價(還原價 / 盤中殘值)。
#   ⚠️ 分割還原過的舊列本來就不在格上 → 只看 2023-05 起 + 只算上市/上櫃個股(⛔ ETF、興櫃另一套)。
#   門檻用「比例」:修好之後上市約 0.4%、上櫃約 1%(分割前舊列 + 深歷史之後還沒修到的幾天)。
def _tick_of(p):
    return 0.01 if p < 10 else 0.05 if p < 50 else 0.1 if p < 100 else 0.5 if p < 500 else 1.0 if p < 1000 else 5.0


def _on_tick(p):
    try:
        p = float(p)
    except (TypeError, ValueError):
        return False
    if not p > 0:
        return False
    q = p / _tick_of(p)
    return abs(q - round(q)) < 0.01


F_WARN, F_BAD = 2.0, 5.0


def f_findings(rows_by_sym, market_of, since='2023/05'):
    """rows_by_sym = {sym: [K 線列]};market_of(sym) → 'twse'/'tpex'/其他。回 (findings, stats)。"""
    tot = {}; off = {}; worst = []
    for sym, rows in rows_by_sym.items():
        m = market_of(sym)
        if m not in ('twse', 'tpex') or str(sym).startswith('00') or not isinstance(rows, list):
            continue
        n = o = 0
        for r in rows:
            if not isinstance(r, dict) or str(r.get('date', '')) < since:
                continue
            c = r.get('close')
            if not isinstance(c, (int, float)) or c <= 0:
                continue
            n += 1
            if not _on_tick(c):
                o += 1
        tot[m] = tot.get(m, 0) + n; off[m] = off.get(m, 0) + o
        if n >= 50 and o / n >= 0.3:
            worst.append((o / n, sym))
    out = []
    for m in ('twse', 'tpex'):
        if not tot.get(m):
            continue
        pct = off[m] / tot[m] * 100
        name = '上市' if m == 'twse' else '上櫃'
        msg = (f'{name} {off[m]:,}/{tot[m]:,} 列({pct:.1f}%)收盤不在跳動單位格上 = 不是官方成交價'
               f'(陷阱 #46;修法:daily_miner 的 klines_deep 修復有沒有跑)')
        if pct >= F_BAD:
            out.append(('❌', msg))
        elif pct >= F_WARN:
            out.append(('⚠️', msg))
    worst.sort(reverse=True)
    return out, {'tot': tot, 'off': off, 'worst': [s for _p, s in worst[:10]]}


def dig(j, path):
    cur = j
    for k in path:
        if not isinstance(cur, dict) or k not in cur:
            return None
        cur = cur[k]
    return cur


def audit(ref, json_out=None):
    problems = []   # (等級, 類別, 訊息)
    add = lambda lv, cat, msg: problems.append((lv, cat, msg))
    now = datetime.now(TW)

    front = frontend_fetched_files()
    files = sorted(front | set(EXTRA_FILES))
    print(f'🩺 全盤資料體檢  ref={ref}  時間={now:%Y-%m-%d %H:%M} (台北)')
    print(f'   前端 fetch 的 data/*.json 共 {len(front)} 個 + 另外要查的 {len(set(EXTRA_FILES) - front)} 個\n')

    cache = {}
    # ── A/B/C ────────────────────────────────────────────────────────
    print('── A. 檔案存在 / 可解析 / 內容非空 ──────────────────────')
    for f in files:
        j, err = read_json(ref, f'data/{f}')
        cache[f] = j
        if err == 'MISSING':
            # 🕐 盤中才產的檔:收盤/假日不在 gh-pages 是正常的,報成 ❌ 只是噪音
            #    (跟 B 類新鮮度用同一份名單:CADENCE_H 標 None 且列在盤中清單裡的)
            if f in INTRADAY_ONLY:
                print(f'   ➖ data/{f} 不在 {ref} —— 盤中才產出,收盤/假日沒有是正常的'
                      f'(要驗這個檔必須**盤中**再跑一次)')
            elif f in DELIBERATELY_ABSENT:
                print(f'   ➖ data/{f} 不在 {ref} —— 刻意的,不是缺口:{DELIBERATELY_ABSENT[f]}')
            elif f in EXTRA_FILES and f'{now:%Y-%m-%d}' < EXTRA_FILES[f]['first']:
                print(f'   ⏳ data/{f} 還沒出現 —— 新檔,{EXTRA_FILES[f]["first"]} 以前沒有是正常的'
                      f'({EXTRA_FILES[f]["why"]})')
            else:
                add('❌', 'A', f'data/{f} 在 {ref} 不存在,但前端會去 fetch')
            continue
        if err:
            add('❌', 'A', f'data/{f} {err}')
            continue
        n = payload_size(j)
        if n == 0:
            # ⚠️ V72.1.2 已被取代的舊檔不算錯 —— 每次體檢都報一次會變雜訊,
            #   真的壞掉的那條反而被淹掉(CLAUDE.md:誤報要標掉,別讓人養成忽略的習慣)。
            if f in SUPERSEDED:
                print(f'   ➖ data/{f} payload 是空的 —— 刻意的:{SUPERSEDED[f]}')
            else:
                add('❌', 'A', f'data/{f} 內容是空的(payload 0 筆)')
    print(f'   完成,問題 {sum(1 for p in problems if p[1] == "A")} 件')

    print('\n── B. 新鮮度(更新時間 vs 預期節奏)─────────────────────')
    for f in files:
        j = cache.get(f)
        if not isinstance(j, dict):
            continue
        if f in DATA_DATE_RULE:   # 🏦 V82.1.5 updated 是採礦日 → 看資料日(理由見 DATA_DATE_RULE)
            for lv, m in data_date_findings(f, j, now):
                add(lv, 'B', m)
            continue
        cad = CADENCE_H.get(f, 'unknown')
        if cad is None:
            continue
        ts = parse_ts(j)
        if ts is None:
            if cad != 'unknown':
                add('⚠️', 'B', f'data/{f} 找不到更新時間欄位(updated/generated/date),無法判斷新舊')
            continue
        age_h = (now - ts).total_seconds() / 3600
        limit = 30 if cad == 'unknown' else cad
        # ⚠️ 只有日期沒有時間的檔(如 "2026-07-29"),parse 出來會是當天 00:00,
        #   於是隔天早上一律被算成「過期 32 小時」= 誤報。這種一律改用「日數」判斷。
        if ts.hour == 0 and ts.minute == 0:
            day_gap = (now.date() - ts.date()).days
            allow_days = max(1, int(round(limit / 24)) + 1)
            if day_gap > allow_days:
                add('⚠️', 'B', f'data/{f} 資料日期 {ts:%m/%d} 已距今 {day_gap} 天(預期 ≤{allow_days} 天)')
            continue
        if age_h > limit:
            add('⚠️', 'B', f'data/{f} 已過期 {age_h:.0f} 小時(預期 ≤{limit}h,更新於 {ts:%m/%d %H:%M})')
    print(f'   完成,問題 {sum(1 for p in problems if p[1] == "B")} 件')

    # ── B2. 盤中檔:相對「全站最新資料日」的落後 ─────────────────────
    # 🚨 V73.7.9 補上的盲點(2026-08-20 抓到,而且它已經瞎了 13 天):
    #    INTRADAY_ONLY 這幾個檔在 CADENCE_H 一律標 None → **B 類整個 continue 跳過**,
    #    A 類的 MISSING 也被無條件原諒 → `tick_flow.json` 停在 08-07、
    #    `live_quotes.json` 根本沒產出過,體檢每次都一片乾淨。
    #    ⭐ 原本的豁免本身沒錯(收盤/假日本來就會舊),錯在**無條件**。
    #
    # ⭐ 判準刻意用「相對」不用絕對天數 —— 這是為了**連假不誤報**:
    #    比的是「全站最新資料日」(所有檔案裡最新的那個 ts)。連假時所有採礦一起停、
    #    那個基準也跟著停 → 落後量不會膨脹。寫死「≤4 天」會在春節連假整排誤報,
    #    而誤報留著就會讓人養成忽略體檢輸出的習慣(同 SUPERSEDED 清單的理由)。
    print('\n── B2. 盤中檔有沒有默默停產(相對全站最新資料日)──────────')
    all_ts = [t for t in (parse_ts(j) for j in cache.values() if isinstance(j, dict)) if t]
    newest = max(all_ts) if all_ts else None
    LAG_DAYS = 3          # 全站還在更新,盤中檔卻落後這麼多天 = 停產,不是「今天剛好沒開盤」
    INTRADAY_FRESH_MIN = 60   # 盤中時段內,這幾個檔該有多新(分鐘)
    if newest is None:
        print('   ⏳ 全站一個時間戳都讀不到,跳過(這本身要先查 B 類)')
    else:
        print(f'   基準:全站最新資料日 = {newest:%m/%d %H:%M}')
        in_session = (now.weekday() < 5 and (9 * 60 + 5) <= (now.hour * 60 + now.minute) <= (13 * 60 + 30))
        for f in sorted(INTRADAY_ONLY):
            j = cache.get(f)
            if not isinstance(j, dict):
                # A 類已經印過「盤中才產出」那句 —— 但那句在停產時是**假的安慰**,
                # 所以這裡要在盤中時段補一句真正的錯誤。
                if in_session:
                    add('❌', 'B2', f'data/{f} 現在是盤中卻不在 {ref} —— 該產出的時段沒產出')
                else:
                    print(f'   ➖ data/{f} 不在 {ref},且現在非盤中 —— 無法判斷,請盤中再跑一次')
                continue
            ts = parse_ts(j)
            if ts is None:
                add('⚠️', 'B2', f'data/{f} 找不到更新時間欄位,無法判斷有沒有停產')
                continue
            lag_d = (newest.date() - ts.date()).days
            if lag_d > LAG_DAYS:
                add('❌', 'B2', f'data/{f} 停在 {ts:%m/%d %H:%M},比全站最新資料日落後 {lag_d} 天'
                                f' —— 這不是「收盤後本來就舊」,是那支採礦已經沒在跑了')
            elif in_session:
                age_m = (now - ts).total_seconds() / 60
                if age_m > INTRADAY_FRESH_MIN:
                    add('⚠️', 'B2', f'data/{f} 現在是盤中,但它 {age_m:.0f} 分鐘沒更新了'
                                    f'(預期 ≤{INTRADAY_FRESH_MIN} 分,更新於 {ts:%m/%d %H:%M})')
                else:
                    print(f'   ✅ data/{f} 盤中新鮮({age_m:.0f} 分鐘前)')
            else:
                print(f'   ✅ data/{f} 更新於 {ts:%m/%d %H:%M},沒有停產跡象')
    print(f'   完成,問題 {sum(1 for p in problems if p[1] == "B2")} 件')

    print('\n── C. 錯誤欄位(*_error 有值)───────────────────────────')
    for f in files:
        j = cache.get(f)
        if not isinstance(j, dict):
            continue
        for _icon, _msg in c_findings(f, j):
            add(_icon, 'C', _msg)
    print(f'   完成,問題 {sum(1 for p in problems if p[1] == "C")} 件')

    # ── D. 前後端對接 ────────────────────────────────────────────────
    print('\n── D. 前後端對接:前端讀的欄名,後端有沒有產 ─────────────')
    mr = cache.get('macro_risk.json')
    if isinstance(mr, dict):
        have = set(mr.keys())
        read = macro_fields_read()
        # ⚠️ V71.6.2 誤報修正:有些欄位是**前端自己算完寫進 `_macroRiskCache`** 的
        #    (如 taiex_ma240_bias / taiex_bubble_msg,`_loadTaiexMA240Bias` 用 ^TWII K 線純算式算),
        #    後端本來就不該有 → 報成「後端沒產出」是誤報,而且會把真的斷點淹掉。
        #    做法:凡是 index.html 裡出現 `_macroRiskCache.X =` 的欄位,一律視為前端自算。
        html = (ROOT / 'index.html').read_text(encoding='utf-8')
        self_computed = set(re.findall(r'_macroRiskCache(?:\s*\|\|\s*\{\})?\.([a-z][\w]*)\s*=', html))
        # 只報「看起來像後端欄位」的(有底線或已知前綴),避免誤傷區域變數
        suspicious = sorted(x for x in (read - have - self_computed) if '_' in x)
        for x in suspicious:
            add('⚠️', 'D', f'前端讀 macro_risk 的 {x},但檔案裡沒有這個欄位(可能改名或從沒產出)')
        if self_computed & read - have:
            print(f'   ➖ 前端自算(不算斷點):{sorted(self_computed & read - have)}')
        print(f'   前端讀 {len(read)} 個欄名 / 檔案有 {len(have)} 個 → 對不上的 {len(suspicious)} 個')
    else:
        add('❌', 'D', 'macro_risk.json 讀不到,無法做對接檢查')

    # ── D3. 前端用「巢狀形狀」讀 macro_cache 的欄位,那份檔有沒有 ────
    #   🚨 V75.2.4 血淋淋的實例:`_calcRiskScore` 讀 `m.es_fut?.chg_pct` / `m.gold?.chg_pct`,
    #      而 macro_cache.json **根本沒有那兩個 key** → 四個因子永遠不計分,
    #      而且 A/B/C/D/D2 五類全部放過它(檔案沒問題、沒有 error、D 只看 macro_risk)。
    print('\n── D3. 前端讀 macro_cache 的欄名,那份檔有沒有 ──────────────')
    mc = cache.get('macro_cache.json')
    if not isinstance(mc, dict):
        mc, _e = read_json(ref, 'macro_cache.json')      # ⚠️ 它在 gh-pages **根目錄**不在 data/
    if isinstance(mc, dict):
        have_mc = set(mc.keys())
        read_mc = macro_cache_fields_read()
        # ⭐ 只報「macro_risk 也沒有」的 —— 兩邊都沒有才是真的讀了個空氣;
        #   macro_risk 有的話,正解是改走 `_macroPick()`(而不是說 macro_cache 少東西)。
        mr_have = set(mr.keys()) if isinstance(mr, dict) else set()
        miss = sorted(x for x in (read_mc - have_mc)
                      if x not in mr_have and f'{x}_chg_pct' not in mr_have)
        soft = sorted(x for x in (read_mc - have_mc)
                      if x in mr_have or f'{x}_chg_pct' in mr_have)
        for x in miss:
            # ⭐ V77.4.5:照 D2 那條既有原則 ——「**有寫 `*_error` → ⚠️;沒有 error → ❌**」。
            #   前者代表採礦端刻意交代了原因(陷阱 #22 的正確做法),後者才是真的查不出
            #   「算不出來」還是「根本沒跑到」。實例:`twoii` 三個來源全空,
            #   V77.4.5 起 miner 會寫 `twoii_error` 講清楚 → 降級成 ⚠️。
            _why = mc.get(f'{x}_error')
            if _why:
                add('⚠️', 'D3', f'前端用巢狀形狀讀 macro_cache 的 {x},那份檔沒有這個欄位,'
                                f'**但採礦端有交代原因**:{str(_why)[:70]}')
            else:
                add('❌', 'D3', f'前端用巢狀形狀讀 macro_cache 的 {x},但**兩份總經檔都沒有這個欄位** '
                                f'→ 那個因子永遠是 null(零錯誤訊息)')
        for x in soft:
            add('⚠️', 'D3', f'前端用巢狀形狀讀 macro_cache 的 {x},macro_cache 沒有但 **macro_risk 有** '
                            f'→ 應改走 `app._macroPick(\'{x}\')`(V75.2.4)')
        print(f'   前端(巢狀形狀)讀 {len(read_mc)} 個欄名 / macro_cache 有 {len(have_mc)} 個 '
              f'→ 兩邊都沒有的 {len(miss)} 個 ・ 該改走共用入口的 {len(soft)} 個')
    else:
        add('⚠️', 'D3', 'macro_cache.json 讀不到(它在 gh-pages 根目錄不在 data/),無法做這項檢查')

    # ── D2. 關鍵欄位缺漏 ─────────────────────────────────────────────
    #   「檔案在 + 能解析 + 不是空的」全過,但**該有的那半沒有** —— A 類看不出來。
    print('\n── D2. 關鍵欄位缺漏:檔案在,但少了該有的區塊 ────────────')
    _d2 = 0
    for fname, keys in EXPECTED_KEYS.items():
        j = cache.get(fname)
        if j is None:
            j, _e = read_json(ref, f'data/{fname}')
        if not isinstance(j, dict):
            continue          # 檔案不存在/不是物件 → A 類已經報過,這裡不重複吵
        for icon, msg in d2_findings(fname, j, keys):
            if icon == 'ℹ️':
                print(f'   ℹ️ {msg}')        # 有交代的空(`{k}_why`)→ 只印,⛔ 不算缺
                continue
            add(icon, 'D2', msg)
            _d2 += 1
    print(f'   檢查 {sum(len(v) for v in EXPECTED_KEYS.values())} 個關鍵欄位 → 缺 {_d2} 個')

    # ── E. 連動一致性 ────────────────────────────────────────────────
    print('\n── E. 連動一致性:同一指標在多個檔要一致 ────────────────')
    checked = 0
    for name, fa, pa, fb, pb, tol, truth in CROSS_CHECKS:
        ja, jb = cache.get(fa), cache.get(fb)
        if not isinstance(jb, dict):
            jb, _e = read_json(ref, f'data/{fb}')
        if not isinstance(ja, dict) or not isinstance(jb, dict):
            continue
        va, vb = dig(ja, pa), dig(jb, pb)
        if va is None or vb is None:
            add('⚠️', 'E', f'{name}:{fa}{list(pa)}={va} / {fb}{list(pb)}={vb} → 有一邊缺值,無法對帳')
            continue
        checked += 1
        # 🚨 V75.2.3 把**兩邊的日期**一起印出來 —— 只報「值不一樣」會讓人分不出
        #   「抓取時間不同(正常)」與「其中一邊停更(要修)」,而這兩件事的處置完全相反。
        da = dig(ja, (f'{pa[0]}_date',)) or (ja.get('updated') or '')[:10]
        db = dig(jb, (pb[0], 'date')) or ''
        try:
            if abs(float(va) - float(vb)) > float(tol):
                same_day = bool(da) and bool(db) and str(da)[:10] == str(db)[:10]
                why = ('兩邊日期相同 → 多半是**抓取時間不同**(盤中報價),⛔ 不是誰算錯'
                       if same_day else
                       f'🚨 **日期就不一樣**({fa}={da or "?"} / {fb}={db or "?"})→ 比較可能是 {fb} 停更')
                add('⚠️', 'E', f'{name} 兩處值不同:{fa}={va}({da or "?"}) vs {fb}={vb}({db or "?"})'
                                f',容差 {tol};App 以 {truth} 為準。{why}')
        except Exception:
            add('⚠️', 'E', f'{name}:值不是數字({va} / {vb})')
    print(f'   對帳 {checked} 組')

    # ── E2. 榜單 vs 原始 K 線:價格與日期要對得上(V72.2.8)──────────
    #   ⭐ 這抓的是**流程時序**問題,不是數值問題:
    #      `daily_signal_scan` 排在 deploy job 裡、20 個平行採礦節點合併「之後」才跑。
    #      萬一哪天順序被動過(或某節點 artifact 沒到齊),榜單就會拿**舊價**去掃 ——
    #      使用者在選股頁第一眼看到的價格會跟點進去的個股頁**對不起來**,
    #      而檔案本身完全自洽、A/C/D 四類全都看不出來。
    #   ⚠️ 只抽前 40 筆(每檔要 `git show` 一次,全掃太慢);對不上就一定要人工看。
    ts = cache.get('today_signals.json')
    if ts is None:
        ts, _e = read_json(ref, 'data/today_signals.json')
    if isinstance(ts, dict) and isinstance(ts.get('bull'), list) and ts['bull']:
        n_ok = n_bad = 0
        for b in ts['bull'][:40]:
            sym = str(b.get('s') or '')
            kd, _e = read_json(ref, f'data/{sym}.json')
            if not isinstance(kd, list) or not kd:
                add('⚠️', 'E2', f'今日訊號榜有 {sym},但 data/{sym}.json 讀不到 → 點進去會沒資料')
                n_bad += 1
                continue
            last = kd[-1]
            try:
                c_k = round(float(last.get('close')), 2)
                c_s = round(float(b.get('c')), 2)
            except Exception:
                add('⚠️', 'E2', f'{sym} 收盤價不是數字(榜單 {b.get("c")} / K線 {last.get("close")})')
                n_bad += 1
                continue
            d_k = str(last.get('date') or '').replace('/', '-')
            if abs(c_k - c_s) > 0.011:
                add('❌', 'E2', f'{sym} 榜單價 {c_s} ≠ K線最後一根 {c_k} → 榜單可能是用**舊價**掃的(掃描排在合併之前?)')
                n_bad += 1
            elif d_k != str(ts.get('data_date') or ''):
                add('⚠️', 'E2', f'{sym} K線最後日期 {d_k} ≠ 榜單宣稱的 {ts.get("data_date")}')
                n_bad += 1
            else:
                n_ok += 1
        print(f'\n── E2. 今日訊號榜 vs 原始 K 線 ─────────────────────────')
        print(f'   抽驗 {n_ok + n_bad} 筆:對得上 {n_ok} ・對不上 {n_bad}')
        # ⛔ 截斷要誠實(no silent caps):沒有 bull_total 就代表採礦端還是舊版
        if ts.get('bull_total') is None:
            add('⚠️', 'E2', 'today_signals.json 沒有 bull_total/bull_syms → 顯示端算不出「今天總共幾檔/幾筆」,'
                            '只能拿截斷後的長度充數(採礦端還是 V72.2.7 之前的版本,下輪採礦後會有)')
        elif ts['bull_total'] > len(ts['bull']):
            print(f"   ℹ️ 榜單有截斷:{ts['bull_total']} 筆 → 輸出 {len(ts['bull'])} 筆(上限 {ts.get('bull_cap')});"
                  f"不重複 {ts.get('bull_syms')} 檔 —— 顯示端要用 bull_total/bull_syms 講總數")

    # ── F. 日 K 不是官方成交價(陷阱 #46)────────────────────────────
    try:
        import tarfile, io as _io
        _names, _e = read_json(ref, 'data/stock_names.json')
        _tbl = (_names or {}).get('names', _names) if isinstance(_names, dict) else {}
        def _mk(sym):
            v = _tbl.get(sym) if isinstance(_tbl, dict) else None
            return v[2] if isinstance(v, list) and len(v) > 2 else None
        _raw = subprocess.run(['git', 'archive', ref, 'data/'], capture_output=True).stdout
        _rows = {}
        if _raw:
            with tarfile.open(fileobj=_io.BytesIO(_raw)) as _tf:
                for _m in _tf:
                    _nm = Path(_m.name).name
                    if not (_m.isfile() and _nm.endswith('.json') and _nm[:1].isdigit() and '/' not in _m.name[5:]):
                        continue
                    try:
                        _rows[_nm[:-5]] = json.loads(_tf.extractfile(_m).read())
                    except Exception:
                        continue
        _fs, _st = f_findings(_rows, _mk)
        print('\n── F. 日 K 是不是官方成交價(陷阱 #46)──────────────────────')
        for _m in ('twse', 'tpex'):
            if _st['tot'].get(_m):
                print(f"   {'上市' if _m == 'twse' else '上櫃'}:{_st['off'][_m]:,}/{_st['tot'][_m]:,} 列不在格上"
                      f"({_st['off'][_m] / _st['tot'][_m] * 100:.1f}%)")
        if _st['worst']:
            print(f"   最嚴重(≥30% 的列):{', '.join(_st['worst'])}")
        for _lv, _msg in _fs:
            add(_lv, 'F', _msg)
        if not _st['tot']:
            add('⚠️', 'F', '一檔個股 K 線都讀不到 → F 類沒檢查到(⛔ 不可讀成沒問題)')
    except Exception as _ex:
        add('⚠️', 'F', f'F 類跑不動:{_ex}')

    # ── G. 上市融資券帶日期(V79.6.6)──────────────────────────────────
    print('\n── G. 上市融資券有沒有用到證交所帶日期那份 ──────────────────')
    _mc, _e = read_json(ref, 'margin_cache_stock.json')
    if not isinstance(_mc, dict):
        add('⚠️', 'G', f'margin_cache_stock.json 讀不到({_e})→ G 類沒檢查到(⛔ 不可讀成沒問題)')
    else:
        _gs = g_findings(_mc)
        _dd = sorted(k for k, v in (_mc.get('_src') or {}).items() if isinstance(v, dict) and v.get('twse_dated'))
        print(f'   帶日期收下來的日子:{len(_dd)} 天' + (f'(最新 {_dd[-1]})' if _dd else ''))
        for _lv, _msg in _gs:
            add(_lv, 'G', _msg)
        print(f'   完成,問題 {len(_gs)} 件')

    # ── 總結 ─────────────────────────────────────────────────────────
    print('\n' + '═' * 66)
    bad = [p for p in problems if p[0] == '❌']
    warn = [p for p in problems if p[0] == '⚠️']
    if json_out:   # 🩺 V82.1.2 每週 L1 報告讀這一份(⛔ 不改判定;只把同一份結果寫成 JSON)
        cats = {}
        for l, cat, _m in problems:
            c = cats.setdefault(cat, {'bad': 0, 'warn': 0}); c['bad' if l == '❌' else 'warn'] += 1
        try:
            with open(json_out, 'w', encoding='utf-8') as f:
                json.dump({'ref': ref, 'at': now.isoformat(), 'bad': len(bad), 'warn': len(warn), 'cats': cats,
                           'items': [[l, cat, str(m)[:200]] for l, cat, m in (bad + warn)[:60]]}, f, ensure_ascii=False)
        except Exception as _e:
            print(f'⚠️ --json 寫不進去:{_e}')
    if not problems:
        print('✅ 全部通過,沒有發現問題')
        return 0
    print(f'發現 {len(bad)} 個明確錯誤、{len(warn)} 個警告\n')
    for lv in ('❌', '⚠️'):
        for l, cat, msg in problems:
            if l == lv:
                print(f'{lv} [{cat}] {msg}')
    print('\n說明:❌ = 明確壞掉要修;⚠️ = 可能是正常現象(如週更檔、盤前尚未產出),需人工判斷。')
    return 1 if bad else 0


def inspect_src(fn):
    import inspect
    return inspect.getsource(fn)


def selftest():
    """🧪 C 類的注入驗證(V77.4.5)—— ⛔ 「沒有報錯」不等於「檢查過了」。

    這支工具以前整段長在 `audit()` 裡、而 `audit()` 要打 git 讀 gh-pages
    → 沒有任何方法用合成資料問它「你叫不叫得出來」,於是它誤報了很久都沒人發現。
    """
    fails = []

    def ok(name, cond, got=None):
        print(('  ✅ ' if cond else '  ❌ ') + name + ('' if cond else f'  → 實際:{got!r}'))
        if not cond:
            fails.append(name)

    def msgs(j, f='confcall.json'):
        return [m for _i, m in c_findings(f, j)]

    def icons(j, f='confcall.json'):
        return [i for i, _m in c_findings(f, j)]

    print('🧪 A —— 跟手機一樣嚴格(2026-12-18)')
    ok('A① 字面 NaN → PARSE_FAIL(⛔ 用 Python 的寬鬆標準說「能解析」)',
       parse_strict('{"tsm": {"close": NaN}}')[1].startswith('PARSE_FAIL') and 'NaN' in parse_strict('{"a": NaN}')[1], parse_strict('{"a": NaN}'))
    ok('A② Infinity / -Infinity 也一樣', all(parse_strict(t)[1] for t in ('{"a": Infinity}', '[-Infinity]')))
    ok('A③ 決定性對照:null 與一般數字照常解析', parse_strict('{"a": null, "b": 1.5}') == ({'a': None, 'b': 1.5}, None), parse_strict('{"a": null, "b": 1.5}'))
    ok('A④ read_json 真的走 parse_strict(⛔ 寫了函式沒接上)', 'return parse_strict(raw.stdout)' in inspect_src(read_json))

    print('🧪 D2 —— 空的欄位什麼時候算缺(V79.4.5)')
    K = [('bull', '今日訊號榜')]
    d2i = lambda j: [i for i, _m in d2_findings('today_signals.json', j, K)]
    ok('D2① 有值 → 不報', d2i({'bull': [{'s': '2330'}]}) == [])
    ok('D2② 空的、沒交代 → ❌', d2i({'bull': []}) == ['❌'], d2i({'bull': []}))
    ok('D2③ 空的、有 bull_why → ℹ️(⛔ 不算缺)', d2i({'bull': [], 'bull_why': '今天沒有過關的'}) == ['ℹ️'])
    ok('D2④ 整個欄位不見、只有 bull_why → 照樣 ❌(⛔ 不可以拿 _why 搪塞)',
       d2i({'bull_why': '今天沒有過關的'}) == ['❌'], d2i({'bull_why': 'x'}))
    ok('D2⑤ 不見但有 bull_error → ⚠️', d2i({'bull_error': '採礦失敗'}) == ['⚠️'])

    print('🧪 _err_parts —— 什麼叫「error 真的有值」')
    ok('① None / False / 空字串 / 空 dict / 空 list 都不算有值',
       all(_err_parts(x) == [] for x in (None, False, '', '   ', {}, [])),
       [(x, _err_parts(x)) for x in (None, False, '', '   ', {}, [])])
    ok('② 🚨 dict 裡全是 None 不算有值(這就是 confcall.json 誤報的成因)',
       _err_parts({'sii': None, 'otc': None, 'names': None}) == [])
    ok('③ dict 裡任一項有值 → 只回那幾項',
       _err_parts({'sii': '403', 'otc': None}) == [('sii', '403')],
       _err_parts({'sii': '403', 'otc': None}))
    ok('④ 字串照舊算有值', _err_parts('抓不到') == [('', '抓不到')])
    ok('④b ⭐ 純量的 falsy 行為要跟舊版 `and v` 完全一樣(⛔ 不可趁機改掉)'
       ' —— 0 / 0.0 不報、非 0 數字要報',
       _err_parts(0) == [] and _err_parts(0.0) == [] and _err_parts(404) == [('', 404)],
       [_err_parts(x) for x in (0, 0.0, 404)])
    ok('④c 只有「非空容器」才是這次改的那件事(空白字串 / 只有空白 也照舊不報)',
       _err_parts('') == [] and _err_parts('   ') == [] and _err_parts({'a': 0}) == [],
       [_err_parts(x) for x in ('', '   ', {'a': 0})])

    print('🧪 條件那一行:⛔ 不可退回裸 `and v`(靜態釘)')
    #   ⚠️ **誠實紀錄(V77.4.5)**:注入「條件退回 `endswith('_error') and v`」時
    #   下面 ⑤ 照樣綠 —— 因為修法有兩道,而 `_err_parts()` 單獨就足以壓掉那個誤報
    #   (進了 if 也產不出任何一筆)。⭐ 所以 ⑤ 對「條件那一行」**沒有鑑別力**,
    #   要另外用靜態斷言釘住;未來若有人在 if 分支裡加別的輸出,裸 `v` 就會讓誤報復活。
    #   🚨 而且比對前**必須剝掉註解與 docstring** —— `_err_parts` 的 docstring 裡
    #   就逐字引用了那個舊寫法,不剝的話這條會被自己的說明文字害成假紅燈(本 repo 第七次)。
    import tokenize as _tk
    with open(__file__, 'rb') as _fh:
        #   ⛔ 只剝 COMMENT(⛔ 不剝 STRING —— 那會把 '_error' 這個字面量一起吃掉,
        #   斷言就永遠找不到 = 假紅燈,我第一版就是這樣)。
        #   ⚠️ 代價是「禁止出現的寫法」⛔ 不可逐字寫在任何字串/docstring 裡,
        #   所以下面用字串相加組出來,而 docstring 那句話也已改寫過。
        #   ⭐ token 是用 '' 接起來的 → 產出**完全沒有空白**,所以樣式也要寫成無空白版
        #   (我第一版寫成帶空白的,在乾淨程式碼上就紅 = 假紅燈)。
        _code = re.sub(r'\s+', '', ''.join(
            '' if t.type == _tk.COMMENT else t.string
            for t in _tk.tokenize(_fh.readline)))
    _GOOD = "endswith('_error')" + "and_err_parts(v)"
    _BAD = "endswith('_error')" + "andv:"
    _lines = [l.strip() for l in open(__file__, encoding='utf-8') if "endswith('_error')" in l]
    ok('⑤s 條件必須走 _err_parts(v)', _GOOD in _code, _lines)
    ok('⑤s2 ⛔ 條件不可退回裸布林判斷', _BAD not in _code, _lines)

    print('🧪 注入:confcall.json 的 src_error')
    JC = {'src': {'host': 'https://mopsov.twse.com.tw'},
          'src_error': {'sii': None, 'otc': None, 'names': None}}
    ok('⑤ 全 None → 一筆都不報(修好的那件)', msgs(JC) == [], msgs(JC))
    JC_BAD = {'src': {'host': 'https://mopsov.twse.com.tw'},
              'src_error': {'sii': '403 forbidden', 'otc': None, 'names': None}}
    ok('⑥ ⭐ 決定性對照:上市那條腿掛了 → 必須報,而且要指名是哪一條腿',
       len(msgs(JC_BAD)) == 1 and 'src_error.sii' in msgs(JC_BAD)[0]
       and '403 forbidden' in msgs(JC_BAD)[0], msgs(JC_BAD))
    ok('⑥b 而且 ⛔ 不可因為 src 有值就報「矛盾」(dict 型 error 講的是哪條腿,不是值不可信)',
       '❌' not in icons(JC_BAD), icons(JC_BAD))

    print('🧪 陷阱 #34(字串型 error 配著有值)照舊要抓得到')
    J34 = {'taifex_backwardation': -156.0,
           'taifex_backwardation_error': '期貨(08-03)與現貨(08-04)不同交易日,不計價差'}
    ok('⑦ ❌ 值與 error 自相矛盾', '❌' in icons(J34, 'macro_risk.json'), c_findings('macro_risk.json', J34))
    J_OK = {'es_fut': 7829.25, 'es_fut_error': '盤中現價可信…刻意不給漲跌%'}
    ok('⑦b 但「刻意不給漲跌%」那種降級⛔ 不算矛盾(只 ⚠️)',
       icons(J_OK, 'macro_risk.json') == ['⚠️'], icons(J_OK, 'macro_risk.json'))
    J_NONE = {'taifex_backwardation': None, 'taifex_backwardation_error': '不計價差'}
    ok('⑦c 值已經清成 None → 只 ⚠️ 不 ❌', icons(J_NONE, 'macro_risk.json') == ['⚠️'],
       icons(J_NONE, 'macro_risk.json'))

    print('🧪 V72.3.2 巢狀 error(頂層 *_error 是空的)照舊要抓得到')
    JN = {'business_signal': {'light': None, 'score': None,
                              'error': 'Expecting value: line 1 column 1'},
          'business_signal_error': None}
    ok('⑧ 報得出 business_signal.error',
       any('business_signal.error' in m for m in msgs(JN, 'macro_risk.json')),
       msgs(JN, 'macro_risk.json'))
    ok('⑧b 而且⛔ 不可重複報(頂層那筆是 None,不該同時走兩條路)',
       len(msgs(JN, 'macro_risk.json')) == 1, msgs(JN, 'macro_risk.json'))

    print('🧪 F 類(陷阱 #46)—— 還原價叫不叫得出來')
    _mkt = lambda s: {'1111': 'twse', '2222': 'tpex', '0050': 'twse'}.get(s)
    _good = [{'date': f'2024/01/{d:02d}', 'close': round(60 + d * 0.1, 1)} for d in range(1, 29)] * 3
    _bad = [{'date': f'2024/01/{d:02d}', 'close': round(98.1 * 0.898 + d * 0.013, 2)} for d in range(1, 29)] * 3
    fs, st = f_findings({'1111': _good, '2222': _bad, '0050': _bad}, _mkt)
    ok('⑨ 上櫃整檔還原價 → ❌', any(l == '❌' and '上櫃' in m for l, m in fs), fs)
    ok('⑨b 上市乾淨 → 不報', not any('上市' in m for _l, m in fs), fs)
    ok('⑨c ETF(00 開頭)⛔ 不算進來', st['tot'].get('twse') == len(_good), st)
    fs2, _ = f_findings({'2222': [dict(r, date='2022/01/01') for r in _bad]}, _mkt)
    ok('⑨d 2023-05 以前的列不算(分割還原過的舊列本來就不在格上)', fs2 == [], fs2)

    print('🧪 G 類(V79.6.6)—— 上市融資「兩天一模一樣」與「沒帶日期」叫不叫得出來')
    def _day(seed, n=400, dt=1):
        return {str(1100 + i): ({'margin_balance': 1000 + (i * 7 + seed * 13) % 900, 'short_balance': 5, 'dt': 1} if dt
                                else {'margin_balance': 1000 + i, 'short_balance': 5}) for i in range(n)}
    _ok = {'2026-10-20': _day(1), '2026-10-21': _day(2), '2026-10-22': _day(3),
           '_src': {'2026-10-20': {'twse_dated': True}, '2026-10-21': {'twse_dated': True}, '2026-10-22': {'twse_dated': True}}}
    ok('⑩ 正常(每天都不一樣、都帶日期)→ 不報', g_findings(_ok) == [], g_findings(_ok))
    _frz = dict(_ok); _frz['2026-10-22'] = _day(2)
    ok('⑩b 兩天一模一樣 → ❌', any(l == '❌' for l, _m in g_findings(_frz)), g_findings(_frz))
    _und = dict(_ok); _und['_src'] = dict(_ok['_src'], **{'2026-10-22': {'twse_dated': False, 'twse_why': 'stat=很抱歉'}})
    ok('⑩c 最新一天沒收 → ⚠️(附原因)', any(l == '⚠️' and '很抱歉' in m for l, m in g_findings(_und)), g_findings(_und))
    _old = {'2026-10-22': _day(3, dt=0), '_src': {'2026-10-22': {'twse': 1298}}}
    ok('⑩d 舊格式(沒有 twse_dated)→ ⚠️ 看不出來', any('沒有 twse_dated' in m for _l, m in g_findings(_old)), g_findings(_old))
    _frz_old = {'2026-10-21': _day(2, dt=0), '2026-10-22': _day(2, dt=0), '_src': {}}
    ok('⑩e 沒帶 dt 的不拿來比「一模一樣」(那是上櫃 / 舊快取)', not any(l == '❌' for l, _m in g_findings(_frz_old)), g_findings(_frz_old))

    print('🧪 B 類資料日(V82.1.5)—— updated 是今天、資料日是三個月前,叫不叫得出來')
    _now = datetime(2026, 11, 12, 9, 0, tzinfo=TW)
    _stale = {'updated': '2026-11-12 03:10', 'date': '20260807', 'data': {'2330': {'top_pct': 80.1}}}
    ok('⑪ tdcc.json updated 今天、資料日 8/7 → ⚠️(寫出資料日)',
       any(l == '⚠️' and '08/07' in m for l, m in data_date_findings('tdcc.json', _stale, _now)), data_date_findings('tdcc.json', _stale, _now))
    ok('⑪b 決定性對照:同一份只把資料日換成 11/06 → 不報', data_date_findings('tdcc.json', dict(_stale, date='20261106'), _now) == [])
    ok('⑪c 沒有資料日 → ⚠️(⛔ 拿 updated 代替)', any('找不到資料日' in m for _l, m in data_date_findings('tdcc.json', {'updated': '2026-11-12'}, _now)))
    ok('⑪d 不在規則裡的檔照舊走 updated(這裡不管)', data_date_findings('radar.json', _stale, _now) == [])
    import inspect
    _src = inspect.getsource(audit)
    ok('⑪e audit 的 B 類真的先走資料日那條(⛔ 寫了函式沒接上)',
       'data_date_findings(f, j, now)' in _src and _src.index('data_date_findings(f, j, now)') < _src.index('ts = parse_ts(j)'))

    print(f"\n{'✅ 全過' if not fails else '❌ 失敗 ' + str(len(fails)) + ' 條:' + ', '.join(fails)}")
    return 1 if fails else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ref', default='origin/gh-pages', help='要體檢哪個 ref(預設 origin/gh-pages)')
    ap.add_argument('--selftest', action='store_true', help='🧪 用合成資料驗 C 類叫不叫得出來(不打 git)')
    ap.add_argument('--json', help='🩺 V82.1.2 把結果(各類幾個錯 / 警告 + 前 60 條)另外寫成 JSON(每週 L1 報告用)')
    args = ap.parse_args()
    if args.selftest:
        sys.exit(selftest())
    sys.exit(audit(args.ref, args.json))


if __name__ == '__main__':
    main()

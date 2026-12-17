"""
macro_miner.py — 輕量級總經風險採礦機
抓取：美債 10Y、TWSE 三大法人外資買賣超、TAIFEX 外資臺指期淨口數
複合判定：外資期現是否同步、套利避險或真實偏空
輸出：data/macro_risk.json（最輕量易解析）

設計準則：
- 1GB RAM 雲端可跑：不載入 pandas，全用內建 json + requests
- 全 try/except + urllib3 Retry：任何外部 API 故障絕不崩潰
- 🏛️ 美債殖利率(10Y / 2Y)走官方:美國財政部每日殖利率曲線 → FRED 備援(lib_official;⛔ 不再用 yfinance ^TNX)
- 不在 watchdog/cron 觸發崩潰，缺資料時欄位寫 null + reason
"""
import os
import json
import sys
import re
import time      # 🕐 V71.1.7 融資歷史回補的節流 sleep(原本只在某函式內 import,模組層級缺)
import traceback
from pathlib import Path
from datetime import datetime, timezone, timedelta
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from common import parse_twse_margin_ms   # 🧩 TWSE 融資餘額解析(與 miner.py 共用同一份)
# 🏛️ yfinance ⛔ 在模組層 import:以前這裡一行 `import yfinance`,yfinance 裝不起來 / 版本壞掉時
#   整支 macro_miner 直接當掉 → 連官方來源的法人、台指期、匯率都一起沒了。
#   還在用 yfinance 的那幾格(美股指數 / 期貨 / 原物料 / 亞股)各自在函式裡 import,壞了只少那幾格。
import lib_official as _LO   # 🏛️ 官方免費來源(財政部殖利率 / FRED / 證交所加權指數)

DATA_DIR = Path("data")
DATA_DIR.mkdir(exist_ok=True)
OUTPUT_FILE = DATA_DIR / "macro_risk.json"

# ══════════════════════════════════════════════════════════════════
# 📅 全球重大財經事件日曆(純演算法,零外部依賴,絕不崩潰)
# ── 跨年提醒:FOMC/BOJ 排程硬編碼到 2027 年,2027/Q3 起要補 2028(聯準會先更新 research/us_cal.json)──
# ══════════════════════════════════════════════════════════════════
# 📅 2026-11-17 聯準會決議日(= 會議最後一天)一律照 `research/us_cal.json` 的 `fomc`
#    (macro_probe which=us_cal 從 federalreserve.gov 抓的原文)。
#    🐛 以前手打的 2026-12-16 是錯的(官方 12/8~9),2027 整排是「預填」、8 個錯 4 個 ——
#    手打的日期看起來跟官方的一模一樣,錯了也不會有任何地方報錯。
#    ⛔ 只改這裡不改 us_cal.json(或反過來)→ `scripts/test_macro_calendar.py` ① 會紅。
FOMC_SCHEDULE = [
    "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17",
    "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09",
    "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09",
    "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17",
]
# ⚠️ 日銀的日期沒有像 us_cal.json 那樣抓過官方原文對照;2027 那排是 V17.0 預填的 →
#    2026 那排也一樣沒對過(只寫了出處)→ 2026-11-17 決定:日銀全部標「(日期大約)」。
#    換成對過官方原文的日期之後,再把 `_compute_upcoming_macro_events` 裡日銀那行的 approx 拿掉。
BOJ_SCHEDULE = [
    "2026-01-22", "2026-03-19", "2026-04-30", "2026-06-17",
    "2026-07-31", "2026-09-18", "2026-10-30", "2026-12-18",
    "2027-01-22", "2027-03-19", "2027-04-30", "2027-06-17",
    "2027-07-30", "2027-09-22", "2027-10-29", "2027-12-17",
]

# 日期是照規則湊的(不是官方公布的那一天)→ 事件文字一律接這個尾巴,而且事件帶 `approx: True`。
# ⛔ 定義上就確定的日子(台指期第三個星期三、美股第三個星期五)不接 —— 接了反而把確定的講成不確定。
# 文字跟欄位兩個都留:只印文字的地方(提示詞、通知)不會把大約講成確定;App 靠欄位決定能不能說「明天」。
APPROX_TAG = " (日期大約)"
APPROX_WORD = "日期大約"

# 🗓️ 事件是哪一種日子(App `_DAY_FACTS` 的鍵,數字來源 research/daytype_20261117/out.json)。
#    演算法產生的事件在 `_add` 直接給;data/manual_events.json 手寫的用 `_kind_of_text` 推。
#    ⛔ 對不到就不給 —— 給錯 kind 等於把別種日子的實測結果套上去。
#    ⚠️ 順序有意義:「美股四巫日」的文字也有「結算」,要排在台指期前面。
_KIND_RULES = [
    ("wit", r"四巫"), ("settle", r"台指期.*結算|台指結算"), ("fomc", r"FOMC|聯準會"), ("boj", r"日銀|BOJ"),
    ("cpi", r"CPI"), ("ppi", r"PPI"), ("nfp", r"NFP|非農"), ("ism", r"ISM"),
    ("cbc", r"央行理監事"), ("msci", r"MSCI"), ("earn", r"法說|財報"),
]


def _kind_of_text(text):
    import re as _re
    t = str(text or "")
    for k, rx in _KIND_RULES:
        if _re.search(rx, t):
            return k
    return None


# ═══ 🤖 V70.3.0 Groq 輪動呼叫(採礦端 AI;財經行事曆解讀用) ═══
_groq_env_mm = os.environ.get("GROQ_API_KEYS") or os.environ.get("GROQ_API_KEY", "")
GROQ_KEYS_MM = [t.strip() for t in _groq_env_mm.split(",") if t.strip()]
GROQ_URL_MM = "https://api.groq.com/openai/v1/chat/completions"
# 🚨 V73.9.1 ⛔ 不再寫死模型名 —— universal_radar 就是寫死 `llama-3.1-8b-instant`,
#    Groq 下架之後每次呼叫都 404,而錯誤訊息只有「API 錯誤 404」看不出真因。
#    這支目前用的 70b 還在,但**同一顆地雷**,一起拆掉(陷阱 #37:同一個修法要掃過所有地方)。
#    行事曆解讀屬「質化判讀」→ 走 heavy 層(70b 比 8b 準)。
from groq_common import groq_model as _groq_pick, groq_apply as _groq_apply, invalidate as _groq_invalidate
# 🚦 2026-11-13 失敗分類(每分鐘限流 / 今天額度用完 / 模型不存在 / 網址錯),規則同 index.html 的 _AIR
from groq_common import classify_response as _groq_kind, cool_model as _groq_cool, cooling_left as _groq_cooling
GROQ_TIER_MM = "heavy"
# 🏷️ V79.5.9 這一輪真的拿到回答的那個模型(寫進 macro_events_ai.model;⛔ 不再事後另外問一次解析器 ——
#    404 換過模型時,再問一次拿到的可能不是實際回答的那個 = 同名不同義)
_GROQ_USED_MM = {"model": None}


def _groq_chat_mm(messages, label="", max_tokens=1400, temperature=0.4):
    """429 自動換 key;全失敗回 None(呼叫端一律要能接受 None)。"""
    if not GROQ_KEYS_MM:
        print(f"  ⚠️ [Groq] 無 GROQ_API_KEYS,跳過 {label}")
        return None
    _tried = set()
    payload = {"model": None, "messages": messages,
               "temperature": temperature, "max_tokens": max_tokens}
    # ⚠️ 要多繞幾圈才夠「換模型」用(⛔ 只有 len(keys) 圈的話,404 會把換 key 的次數吃光)
    for i, key in enumerate(list(GROQ_KEYS_MM) * 2):
        try:
            # 🐛 V71.3.9 這裡原本寫 http_session —— macro_miner 根本沒有這個名字
            #    (本檔的 session 叫 http,定義在 L455)。每次呼叫都 NameError,
            #    又剛好被下面的 `except Exception` 吞掉只印「例外 NameError」,
            #    所以財經行事曆的 AI 解讀**從上線到現在一次都沒成功過**
            #    (實測 gh-pages 的 macro_risk.json:macro_events_ai 一直是空的)。
            if not payload.get("model"):
                # 🧠 V79.5.9 每個模型帶自己的參數(groq_common.groq_apply:qwen 不思考、gpt-oss 低強度 + 多給 400 字、
                #    llama ⛔ 什麼都不帶);max_tokens 一律從呼叫端原本的值重算(⛔ 換模型時不可一直往上疊)
                _groq_apply(payload, _groq_pick(GROQ_KEYS_MM, GROQ_TIER_MM, avoid=_tried), max_tokens)
            # 🚦 挑出來的還在冷卻 = 每個模型今天的額度都用完了 → 這次別打(⛔ 白打到次數用完)
            if _groq_cooling(payload.get("model")) > 0:
                print(f"  ⏳ [Groq] {label}:每個模型今天的額度都用完了,這次先不打")
                return None
            r = http.post(GROQ_URL_MM, json=payload,
                                  headers={"Authorization": f"Bearer {key}",
                                           "Content-Type": "application/json"}, timeout=45)
            # 🚦 讀回應內容分類(⛔ 只看狀態碼分不出限流 / 今天額度用完 / 404 是模型還是網址)
            info = _groq_kind(r) if r.status_code != 200 else {"kind": "", "delay": None}
            # 🩹 自我修復:回應說模型不存在(404 / 400)(⛔ 換 key 沒用,所有 key 看到的清單一樣)
            #    ⚠️ 404 但回應沒說是模型(網址錯)⛔ 不換模型、不作廢快取
            if info["kind"] == "missing" and len(_tried) < 3:
                bad = payload.get("model")
                print(f"  🩹 [Groq] 模型 {bad} 已下架(404 / 400 回應說模型不存在),換一個重試")
                _tried.add(bad); _groq_invalidate(GROQ_TIER_MM, bad); payload["model"] = None
                continue
            if info["kind"] == "quota":
                # 只有這個模型今天額度用完 → 記冷卻、換同一家下一個模型(⛔ 換金鑰再打同一個)
                _groq_cool(payload.get("model"), "quota", info["delay"]); payload["model"] = None
                continue
            if r.status_code == 429:
                print(f"  ⏳ [Groq] key#{i+1} 429,換下一把")
                continue
            if r.status_code != 200:
                print(f"  ⚠️ [Groq] HTTP {r.status_code} key#{i+1}: {r.text[:120]}")
                continue
            content = (r.json().get("choices") or [{}])[0].get("message", {}).get("content", "") or ""
            # 🧠 V79.5.9 有些模型會把思考過程包在 <think>…</think> 裡回來 → 先剝掉(⛔ 不然 JSON 解析會失敗)
            content = re.sub(r"<think>.*?</think>", "", content, flags=re.S).strip()
            _GROQ_USED_MM["model"] = payload.get("model")
            return content
        except Exception as e:
            print(f"  ⚠️ [Groq] 例外 key#{i+1}: {type(e).__name__}")
    return None


# ═══ 🧠 V71.3.9 Gemini 2.5 Flash(財經行事曆「深度判讀」主力,Groq 退居備援)═══
#   為什麼換:專案 AI 分工鐵則寫得很清楚 —— 輕量翻譯/簡訊走 Groq,**深度判讀走 Gemini**。
#   財經行事曆是「看未來兩週的事件 × 當下市場狀態 → 給具體操作建議」,屬深度判讀,
#   本來就該用 Gemini,之前用 llama-3.3-70b 是將就。
#   規格照專案既有 Gemini 慣例:safetySettings 四大類全 BLOCK_NONE(財經字眼常被誤攔)
#   + thinkingBudget=0(省預算、避免 2.5 Thinking 把 token 吃光導致輸出爆短)
#   + systemInstruction(避免廢話開場)。
#   ⚠️ 拿不到 key 或呼叫失敗一律回 None → 上層自動退回 Groq,不會讓行事曆解讀開天窗。
GEMINI_KEYS_MM = [t.strip() for t in (os.environ.get("GEMINI_API_KEYS")
                                      or os.environ.get("GEMINI_API_KEY", "")).split(",") if t.strip()]
GEMINI_MODEL_MM = "gemini-2.5-flash"   # 🤖 V78.5.6 只是「想要的」,實際用哪個由 _gemini_model_mm() 問官方清單決定
_GEM_BAD = re.compile(r"lite|image|tts|live|audio|embed|thinking|learnlm|gemma|aqa", re.I)
_gem_cache = {"ids": None, "at": 0.0}


def _pick_gemini_model(ids, want, avoid=()):
    """🤖 V78.5.6 純函式:清單有 want 就用它;沒有就挑版號最新的 gemini-X-flash。
    ⛔ 規則必須跟 index.html `_aiPickModel('gemini', …)` 一致(test_ai_model_pick.mjs 跨語言比對)。
    ⛔ 永遠回字串(清單空的 → 回 want = 不比改版前更糟)。"""
    av = set(avoid or ())
    lst = [str(x or "").replace("models/", "", 1) for x in (ids or [])]
    lst = [x for x in lst if x and x not in av]
    if not lst or want in lst:
        return want
    stable = [x for x in lst if re.fullmatch(r"gemini-\d+(\.\d+)?-flash", x, re.I)]
    loose = [x for x in lst if re.match(r"gemini-\d+(\.\d+)?-flash", x, re.I) and not _GEM_BAD.search(x)]
    pool = stable or loose
    if not pool:
        return want

    def _ver(x):
        m = re.match(r"gemini-(\d+(?:\.\d+)?)-", x, re.I)
        return float(m.group(1)) if m else -1.0
    return sorted(pool, key=lambda x: (-_ver(x), len(x), x))[0]


def _gemini_model_mm(force=False, avoid=()):
    """問 Gemini 官方現在有哪些模型(6 小時快取),挑一個。⛔ 失敗退回 GEMINI_MODEL_MM;🔐 只印第幾把 key。"""
    if force or _gem_cache["ids"] is None or (time.time() - _gem_cache["at"]) > 6 * 3600:
        ids = []
        for i, key in enumerate(GEMINI_KEYS_MM):
            try:
                r = http.get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
                             headers={"x-goog-api-key": key}, timeout=15)
                if r.status_code != 200:
                    print(f"  ⚠️ [Gemini] 模型清單 key#{i+1} HTTP {r.status_code}")
                    continue
                ids = [str(m.get("name", "")).replace("models/", "", 1) for m in (r.json().get("models") or [])
                       if "generateContent" in (m.get("supportedGenerationMethods") or ["generateContent"])]
                if ids:
                    break
            except Exception as e:
                print(f"  ⚠️ [Gemini] 模型清單 key#{i+1} {type(e).__name__}")
        if ids or _gem_cache["ids"] is None:
            _gem_cache.update(ids=ids, at=time.time())
    pick = _pick_gemini_model(_gem_cache["ids"] or [], GEMINI_MODEL_MM, avoid)
    if pick != GEMINI_MODEL_MM:
        print(f"  🔁 [Gemini] {GEMINI_MODEL_MM} 不在官方清單上,自動改用 {pick}")
    return pick


def _gemini_chat_mm(sys_msg, user_msg, label="", max_tokens=1400, temperature=0.4):
    if not GEMINI_KEYS_MM:
        return None
    payload = {
        "systemInstruction": {"parts": [{"text": sys_msg}]},
        "contents": [{"role": "user", "parts": [{"text": user_msg}]}],
        "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens,
                             "thinkingConfig": {"thinkingBudget": 0}},
        "safetySettings": [{"category": c, "threshold": "BLOCK_NONE"} for c in (
            "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT")],
    }
    model = _gemini_model_mm()
    remod = False
    i = 0
    while i < len(GEMINI_KEYS_MM):
        key = GEMINI_KEYS_MM[i]
        i += 1
        try:
            # 🔐 金鑰走 x-goog-api-key 標頭 ⛔ 不放網址:http 掛了 urllib3 Retry,重試時會用 logging
            #    印出含 query 的網址 → 沒設 logging 就落到 stderr = 公開的 Actions log(test_key_header.py 釘住)
            url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
                   f"{model}:generateContent")
            r = http.post(url, json=payload,
                          headers={"Content-Type": "application/json", "x-goog-api-key": key}, timeout=60)
            if r.status_code == 429:
                print(f"  ⏳ [Gemini] key#{i} 429,換下一把")
                continue
            # 🚑 V78.5.6 模型不存在 / 已下架 → 重問清單、換一個、同一把 key 只重試一次
            if not remod and (r.status_code == 404 or (r.status_code == 400 and re.search(
                    r"not found|not supported for generateContent|decommissioned", r.text or "", re.I))):
                remod = True
                m2 = _gemini_model_mm(force=True, avoid=(model,))
                if m2 and m2 != model:
                    print(f"  🔁 [Gemini] 模型 {model} 回 {r.status_code}(下架?),改用 {m2} 再試一次")
                    model = m2
                    i -= 1
                    continue
            if r.status_code != 200:
                print(f"  ⚠️ [Gemini] HTTP {r.status_code} key#{i}: {r.text[:120]}")
                continue
            j = r.json()
            parts = ((j.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
            txt = "".join(p.get("text", "") for p in parts).strip()
            if txt:
                print(f"  🧠 [Gemini {model}] {label} 成功")
                return txt
            print(f"  ⚠️ [Gemini] key#{i} 回空(finishReason="
                  f"{(j.get('candidates') or [{}])[0].get('finishReason')})")
        except Exception as e:
            print(f"  ⚠️ [Gemini] 例外 key#{i}: {type(e).__name__}")
    return None


def build_macro_events_ai(out):
    """📅 V70.3.0 財經行事曆 AI 解讀(使用者要求:後端 Groq 分析)。
    輸入:未來 14 日事件 + 當下市場狀態(VIX/外資期貨/加權位階/融資水位)。
    輸出:{summary, focus:[{date,event,impact,action}]} 寫進 macro_risk.json.macro_events_ai。
    鐵則:①禁 AI 算數 → 所有數字由這裡算好塞進 prompt ②AI 只做「事件→影響→怎麼做」的質化判讀
         ③失敗回 None 不影響主流程 ④燈號用 ✅⚠️⛔(紅綠只代表漲跌)。"""
    evs = out.get("upcoming_macro_events") or []
    if not evs:
        return None
    # 只餵「宏觀核彈事件」(法說會逐檔太多、前端另有折疊區),最多 12 筆
    import re as _re
    # 🗓️ 2026-11-17 採礦端算的日子(calc:連休前後、月營收公布期)⛔ 餵 —— 那不是新聞事件,餵了 AI 會替它編「影響」
    macro_evs = [e for e in evs if not e.get("calc") and not _re.search(r"法說|法人說明會", str(e.get("event", "")))][:12]
    if not macro_evs:
        return None
    # 有測過的日子把那一句(fact = data/day_facts.json 的 line)附在同一行,AI 才不會講出跟測試相反的話
    ev_lines = "\n".join(f"- {e['date']} {e['event']}(重要度 {e.get('severity', 'low')})"
                          + (f" —— {e['fact']}" if e.get('fact') else '') for e in macro_evs)
    # 市場現況(數字全部後端算好,AI 不准自己算)
    def _n(k, unit="", d=1):
        v = out.get(k)
        if v is None:
            return "無資料"
        try:
            return f"{float(v):.{d}f}{unit}"
        except Exception:
            return str(v)
    fi_fut = out.get("fi_futures_net")
    fi_txt = f"{int(fi_fut):,} 口" if isinstance(fi_fut, (int, float)) else "無資料"
    state = (
        f"VIX {_n('vix')}、標普昨日 {_n('sp500_chg_pct', '%', 2)}、"
        f"外資台指期未平倉 {fi_txt}、台幣 5 日 {_n('usdtwd_chg_5d', '%', 2)}(正=貶)、"
        f"韓股 {_n('kospi_chg_pct', '%', 2)}、日經 {_n('nikkei_chg_pct', '%', 2)}、"
        f"恐懼貪婪 {_n('fear_greed', '', 0)}、台指VIX {_n('tw_vix')}"
    )
    sys_msg = (
        "你是台股資深策略分析師,講白話文,像跟朋友解盤。"
        "鐵則:①只解讀事件對台股的影響,絕對不要自己計算或杜撰任何數字(所有數字我已給你,直接引用)。"
        "②不確定的事就說不確定,不要編造「市場預期 X%」這種假數據。"
        "③台股慣例紅漲綠跌,燈號只用 ✅(可照常操作)⚠️(留意)⛔(避開/降部位),不要用紅綠燈符號表示危險。"
        "④🚨 只講『這是什麼事件』與『要盯哪個數字看它有沒有兌現』,"
        "⛔ 絕對不要給多空方向、⛔ 不要給部位成數(幾成)、⛔ 不要說「減碼/出清/加碼/留倉」——"
        "本站用 37 種財經行事曆日做過逐檔回測(含期外驗證):**能講的方向一個都不成立**。給方向或部位就是在編一個沒有證據的東西。"
        "⑤事件那一行後面若附了「這種日子:…」,那是加權指數 26 年實際量過的結果:"
        "⛔ 不可講跟那一句相反的話(例如它寫「沒有比平常顛」,你就不可說那天會比較顛、波動會變大);沒附的日子也不要自己說會比較顛。"
    )
    user_msg = (
        f"【未來 14 日台股相關事件】\n{ev_lines}\n\n"
        f"【目前市場狀態(數字為實測,直接引用勿改)】\n{state}\n\n"
        "請輸出 JSON(不要 markdown 圍欄,直接輸出物件):\n"
        '{"summary":"這兩週最該注意什麼,2-3 句白話,講清楚現在市場狀態下這些事件的風險等級",'
        '"focus":[{"date":"YYYY-MM-DD","event":"事件簡稱","impact":"對台股/哪些族群的實際影響,一句話",'
        '"action":"要盯什麼(哪個數字/哪個時間點會知道有沒有兌現);⛔ 不可出現方向與部位成數","level":"✅或⚠️或⛔"}]}\n'
        "focus 只挑最重要的 3-5 個事件(依重要度與逼近程度),不要全列。"
    )
    # ⚡ V71.4.0 夜間自動採礦走「輕量」Groq,深度 Gemini 留給白天手動觸發。
    #   使用者的用法:晚上採礦每天都跑,用便宜的 Groq 先給一版「快速解讀」就夠;
    #   白天真的看到某件事覺得重要,再由前端按鈕手動叫 Gemini 深度分析覆蓋。
    #   這樣 Gemini 額度只花在「你真的在意的那幾次」,不會被每天 5 次的排程燒光。
    #   (V71.3.9 曾把順序反過來 —— 那會讓每天自動跑都吃 Gemini 額度,不符實際用法。)
    #   Gemini 仍留著當備援:Groq 全掛時頂上,行事曆解讀不開天窗。
    _engine = "groq"
    raw = _groq_chat_mm([{"role": "system", "content": sys_msg},
                         {"role": "user", "content": user_msg}], label="財經行事曆解讀(夜間輕量)")
    if not raw:
        _engine = "gemini"
        raw = _gemini_chat_mm(sys_msg, user_msg, label="財經行事曆解讀(Groq 失敗,退 Gemini)")
    if not raw:
        return None
    # JSON 防呆:剝除可能的 markdown 圍欄
    txt = raw.strip()
    if txt.startswith("```"):
        txt = _re.sub(r"^```[a-zA-Z]*\s*", "", txt)
        txt = _re.sub(r"\s*```$", "", txt)
    try:
        data = json.loads(txt)
    except Exception:
        m = _re.search(r"\{[\s\S]*\}", txt)
        if not m:
            print("  ⚠️ 行事曆 AI 回傳非 JSON,放棄(保留舊解讀)")
            return None
        try:
            data = json.loads(m.group(0))
        except Exception:
            print("  ⚠️ 行事曆 AI JSON 解析失敗,放棄")
            return None
    if not isinstance(data, dict) or not data.get("summary"):
        return None
    focus = [f for f in (data.get("focus") or []) if isinstance(f, dict) and f.get("event")][:5]
    return {
        "updated": datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M"),
        # 🧠 V71.3.9 誠實標示實際用哪個引擎產的(前端/日後除錯要看得出來)
        # ⚠️ V73.9.1 Groq 的模型名現在是動態解析的 → 這裡也要問一次同一支解析器,
        #    ⛔ 不可寫死(否則 JSON 上標的引擎跟實際用的會對不起來 = 又一個「同名不同義」)
        "model": (_gemini_model_mm() if _engine == "gemini" else (_GROQ_USED_MM["model"] or _groq_pick(GROQ_KEYS_MM, GROQ_TIER_MM))),
        "summary": str(data.get("summary", ""))[:400],
        "focus": [{
            "date": str(f.get("date", ""))[:10],
            "event": str(f.get("event", ""))[:60],
            "impact": str(f.get("impact", ""))[:200],
            "action": str(f.get("action", ""))[:200],
            "level": f.get("level") if f.get("level") in ("✅", "⚠️", "⛔") else "⚠️",
        } for f in focus],
    }


def _warn_schedule_expiry(today):
    """📅 V71.3.9 硬編碼排程表到期自我提醒。

    FOMC / BOJ 的開會日期是寫死的清單(federalreserve.gov / boj.or.jp 公開排程),
    排到 2027 年底就沒了。到期後不會報錯 —— 行事曆只是「靜靜地」再也不出現
    FOMC 和日銀,而這兩個剛好是影響最大的事件。這種靜默失效最難發現,
    所以剩不到 120 天就開始在 log 大聲喊,提醒回來補下一年度排程。
    (對應使用者定的鐵則:寫死的對照表要有更新機制,否則會過期。)
    """
    try:
        for nm, sched in (('FOMC', FOMC_SCHEDULE), ('BOJ', BOJ_SCHEDULE)):
            ds = sorted(d for d in sched if isinstance(d, str))
            if not ds:
                continue
            last = datetime.strptime(ds[-1], '%Y-%m-%d').date()
            left = (last - today).days
            if left < 0:
                print(f"  🚨 {nm} 排程表已於 {ds[-1]} 用完 —— 財經行事曆從此不再出現 {nm},請補下一年度排程!")
            elif left <= 120:
                print(f"  ⚠️ {nm} 排程表只排到 {ds[-1]}(剩 {left} 天)→ 請盡快補下一年度,否則到期後行事曆會靜靜少掉 {nm}")
    except Exception as _e:
        print(f"  ⚠️ 排程到期檢查略過:{str(_e)[:60]}")


# ═══ 📊 V73.9.1 美股巨頭財報日(使用者:「輝達財報…沒有抓到資料」)═══
#
# ⭐ 為什麼這個比「財報新聞」有價值:**新聞是發生後才知道,財報日是可以提前知道的。**
#    輝達財報當晚台股 AI 鏈整條會跳,提前兩天知道才來得及調部位;
#    等新聞出來的時候,台股已經反映完了。
#
# ⚠️ 既有的 `fetch_earnings_calls` 抓的是**台股法說會**(742 場,全是本土公司),
#    ⛔ 完全沒有美股巨頭 —— 這是真缺口,不是「已經有了」。
#
# ⛔ 三條刻意的設計:
#  ① **標 `us_earn: True` 旗標**,⛔ 不靠關鍵字比對 —— 前端把「法說會」整批收進摺疊區
#     (免得 742 場淹掉核彈事件),但**輝達財報對台股是宏觀等級事件**,不該被一起埋掉。
#     ⭐ 用旗標而不是文字比對,才不會因為文案改字就失效。
#  ② **附台股對應族群** —— 只寫「NVDA 財報」對使用者沒有可操作性;
#     要寫「台股 AI 伺服器鏈(2382 廣達・3231 緯創・2317 鴻海)看這個」。
#  ③ **沙箱連不到 Yahoo → 這支只能在 Actions 驗**。所以它自己要能說出「用哪條路拿到的」
#     (`_src`),⛔ 不然拿不到時分不出是 API 改了還是這台機器連不到(同對照組的道理)。
US_EARNINGS_WATCH = [
    # (ticker, 中文名, 台股對應族群)
    ("NVDA",  "輝達",     "AI 伺服器鏈(廣達2382・緯創3231・鴻海2317・台積電2330)"),
    ("TSM",   "台積電ADR", "台積電本尊 2330"),
    ("AVGO",  "博通",     "ASIC/網通(創意3443・世芯3661)"),
    ("AMD",   "超微",     "AI 加速器鏈(緯穎6669・技嘉2376)"),
    ("MU",    "美光",     "記憶體(南亞科2408・華邦電2344・威剛3260)"),
    ("GOOGL", "谷歌",     "TPU/雲端資本支出(創意3443・光寶科2301)"),
    ("MSFT",  "微軟",     "雲端資本支出(伺服器整機廠)"),
    ("AAPL",  "蘋果",     "蘋概股(大立光3008・鴻海2317・玉晶光3406)"),
    ("AMZN",  "亞馬遜",   "AWS 資本支出(伺服器/散熱)"),
    ("META",  "Meta",     "AI 資本支出(伺服器/光通訊)"),
    ("DELL",  "戴爾",     "AI 伺服器出貨指標"),
    ("MRVL",  "邁威爾",   "光通訊/ASIC"),
]


def fetch_us_earnings(window_days=21):
    """回 [{date, event, severity, us_earn}] —— 未來 N 天內的美股巨頭財報日。
    ⛔ 任何失敗都回 [](⚠️ 但要印出原因),絕不讓它擋住整個行事曆。"""
    try:
        import yfinance as yf
    except Exception as e:
        print(f"  ⚠️ [美股財報] 沒有 yfinance({type(e).__name__}),跳過")
        return []
    from datetime import date as _date
    today = _date.today()
    out, srcs, fails = [], {}, []
    for tk, zh, chain in US_EARNINGS_WATCH:
        d, src = None, ''
        try:
            t = yf.Ticker(tk)
            # 路線 A:calendar(新版是 dict,舊版是 DataFrame)
            try:
                cal = t.calendar
                if isinstance(cal, dict):
                    v = cal.get('Earnings Date') or cal.get('earningsDate')
                    if isinstance(v, (list, tuple)) and v:
                        v = v[0]
                    d, src = getattr(v, 'date', lambda: v)(), 'calendar.dict'
                elif cal is not None and hasattr(cal, 'loc'):
                    v = cal.loc['Earnings Date'][0]
                    d, src = getattr(v, 'date', lambda: v)(), 'calendar.df'
            except Exception:
                pass
            # 路線 B:get_earnings_dates(取第一個「未來」的)
            if d is None:
                ed = t.get_earnings_dates(limit=12)
                if ed is not None and len(ed):
                    for ix in sorted(ed.index):
                        dd = ix.date() if hasattr(ix, 'date') else ix
                        if dd >= today:
                            d, src = dd, 'earnings_dates'
                            break
        except Exception as e:
            fails.append(f'{tk}:{type(e).__name__}')
            continue
        if d is None:
            fails.append(f'{tk}:no-date')
            continue
        gap = (d - today).days
        if not (0 <= gap <= window_days):
            continue
        srcs[src] = srcs.get(src, 0) + 1
        out.append({
            "date": d.strftime("%Y-%m-%d"),
            # ⭐ ② 一定要帶台股對應族群 —— 只寫「NVDA 財報」沒有可操作性
            "event": f"📊 {zh}({tk}) 財報 — 看 {chain}",
            "severity": "high" if tk in ("NVDA", "TSM", "AVGO", "MU") else "mid",
            "us_earn": True,          # ⭐ ① 旗標,⛔ 前端不可用關鍵字比對
            "kind": "earn",           # App 日子清單:法說 / 財報類(還沒測過)
        })
    # ③ 說得出「用哪條路拿到的」,⛔ 不然分不出是 API 改了還是這台機器連不到
    print(f"  📊 [美股財報] {len(out)} 場(來源:{srcs or '無'}"
          + (f";失敗 {', '.join(fails[:6])}" if fails else "") + ")")
    return sorted(out, key=lambda x: x["date"])


# 🔟 西曆固定連假(春節 / 端午 / 中秋因農曆寫進 manual_events.json)。行事曆事件與「算出來的日子」共用這一份。
FIXED_HOLIDAYS = [(1, 1, "🎊 元旦", ""), (4, 4, "🌸 清明節", ";日期大約"), (10, 10, "🇹🇼 雙十國慶", "")]
DAY_FACTS_FILE = Path(__file__).parent / 'data' / 'day_facts.json'


def _manual_events():
    """data/manual_events.json → [(date, event)];讀不到回 [](印原因,⛔ 擋住整個行事曆)。"""
    from datetime import date
    out = []
    try:
        manual_file = Path(__file__).parent / 'data' / 'manual_events.json'
        if manual_file.exists():
            for e in json.loads(manual_file.read_text(encoding='utf-8')).get('events', []):
                try:
                    out.append((date.fromisoformat(e['date']), str(e['event'])))
                except (ValueError, KeyError, TypeError):
                    continue
    except Exception as _e:
        print(f"   ⚠️ manual_events.json 讀取失敗(不影響其他):{_e}")
    return out


def _day_facts():
    """data/day_facts.json 的 kinds(⚠️ 這個檔進 git,macro_cron 的乾淨 checkout 也讀得到)。讀不到 → {} 並印出來
    (事件照樣有,只是少了 fact;⛔ 擋住行事曆)。"""
    try:
        return (json.loads(DAY_FACTS_FILE.read_text(encoding='utf-8')) or {}).get('kinds') or {}
    except Exception as _e:
        print(f"   ⚠️ day_facts.json 讀不到({type(_e).__name__})→ 行事曆事件不附 fact")
        return {}


def fetch_tw_closed(now=None):
    """🗓️ 2026-11-17 證交所官方休市表 → (tw_closed 或 None, 原因)。
    tw_closed = {src, fetched, years:[表上有的年份], days:['YYYY-MM-DD'…], names:{日期: 官方名稱}}(只有這一輪抓到的)。
    ⭐ macro_cron 是乾淨的 checkout,拿不到 miner.py 那份(miner 只在記憶體用)→ 這裡自己抓;解析共用 lib_twclosed。
    ⚠️ 這張表只有一個年度,而且 11 月中就換成隔年 → 寫進 macro_risk.json 之前一定要過 `merge_tw_closed`(按年份跟上一份合併)。
    失敗回 None;原因分三種印出來:被擋(HTTP 4xx/5xx、回網頁)/ 連不上(逾時、連線錯誤)/ 回應裡沒有休市日。"""
    from lib_twclosed import TW_HOLIDAY_URL, HONEST_UA, parse_official_closed_named
    try:
        r = http.get(TW_HOLIDAY_URL, headers={'User-Agent': HONEST_UA}, timeout=15)
    except Exception as e:  # noqa: BLE001
        return None, f'連不上({type(e).__name__})'
    if r.status_code != 200:
        return None, f'被擋或伺服器錯誤(HTTP {r.status_code})'
    try:
        rows = r.json()
    except Exception:  # noqa: BLE001
        return None, '回應不是 JSON(可能被擋、回了網頁)'
    named = parse_official_closed_named(rows)
    if not named:
        return None, '回應裡沒有休市日'
    days = sorted(named)
    return {'src': TW_HOLIDAY_URL, 'fetched': (now or datetime.now(timezone(timedelta(hours=8)))).strftime('%Y-%m-%d %H:%M'),
            'years': sorted({int(d[:4]) for d in days}), 'days': days, 'names': {d: named[d] for d in days}}, ''


def merge_tw_closed(new, prev, this_year):
    """🗓️ 官方休市表按年份保存 → (合併後的 tw_closed 或 None, 說明)。
    🐛 2026-11-17 上線第一輪實測:官方表只給一個年度,11 月中就換成隔年(那一輪回 2027 年 26 列)→ 當年剩下的休市日
       (例:2026-12-25 行憲紀念日)整份被新的一年蓋掉。一年的官方休市日公布後不會變 → 按年份合併:
       ・這一輪有的年份 → 用新的(fetched_by_year 記這一輪的時間)
       ・這一輪沒有、上一份有、而且 ≥ 今年(台北)→ 留著,時間照舊(⛔ 把舊的寫成新的)
       ・< 今年 → 丟掉(⛔ 無限長大)
    這一輪抓不到(new=None)→ 上一份 ≥ 今年的那幾年整份沿用;兩邊都沒有 → None(退回固定連假 + manual_events)。
    最上層 years / days / names 維持原本的形狀(= 留下來的各年聯集),App 不用改。上一份格式壞掉 → 當作沒有,⛔ 讓採礦當掉。"""
    def split(tc, default_at):
        out = {}
        try:
            if not isinstance(tc, dict):
                return out
            names = tc.get('names') if isinstance(tc.get('names'), dict) else {}
            fby = tc.get('fetched_by_year') if isinstance(tc.get('fetched_by_year'), dict) else {}
            years = {int(y) for y in (tc.get('years') or []) if str(y).isdigit()}
            for d in tc.get('days') or []:
                d = str(d)
                if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', d) or int(d[:4]) not in years:
                    continue
                y = int(d[:4])
                o = out.setdefault(y, {'days': {}, 'at': str(fby.get(str(y)) or fby.get(y) or tc.get('fetched') or default_at)})
                o['days'][d] = str(names.get(d) or '台股休市')
        except Exception:  # noqa: BLE001
            return {}
        return out
    got = split(new, '')
    old = split(prev, '(時間不明)')
    keep = {y: v for y, v in old.items() if y >= this_year and y not in got}
    allm = {**keep, **got}
    if not allm:
        return None, '這一輪沒抓到、上一份也沒有可用的年份'
    days = sorted(d for v in allm.values() for d in v['days'])
    names = {d: n for v in allm.values() for d, n in v['days'].items()}
    fby = {str(y): allm[y]['at'] for y in sorted(allm)}
    src = (new or {}).get('src') if isinstance(new, dict) else None
    out = {'src': src or (prev or {}).get('src') or '', 'fetched': (new or {}).get('fetched') if new else (prev or {}).get('fetched'),
           'years': sorted(allm), 'days': days, 'names': names, 'fetched_by_year': fby}
    note = (f"這一輪 {sorted(got)}" if got else '這一輪抓不到') + (f"、沿用上一份 {sorted(keep)}" if keep else '')
    dropped = sorted(y for y in old if y < this_year)
    if dropped:
        note += f"、丟掉已過的 {dropped}"
    return out, note


def _official_by_year(tw_closed):
    """tw_closed → ({年份}, {date: 名稱})。格式不對 → 空的(= 全部照舊)。"""
    from datetime import date
    try:
        years = {int(y) for y in (tw_closed or {}).get('years') or []}
        names = (tw_closed or {}).get('names') or {}
        days = {}
        for d in (tw_closed or {}).get('days') or []:
            try:
                dd = date.fromisoformat(str(d))
            except ValueError:
                continue
            if dd.year in years:
                days[dd] = str(names.get(d) or '台股休市')
        return years, days
    except Exception:  # noqa: BLE001
        return set(), {}


def _closed_days(start, end, tw_closed=None):
    """start ~ end 之間不開盤的平日(週末另外算)。往回也算 → 今天那一筆才算得出來。
    ⭐ 官方休市表(tw_closed)上有的年份 → 用官方的日子(那一年 ⛔ 再用固定連假湊;春節 / 端午 / 中秋 / 補假都在表上);
       表上沒有的年份(這張表只有今年)→ 照舊:固定連假 + manual_events.json 寫「休市」的。manual 一律併進來(颱風假不在官方表)。"""
    from datetime import date
    off_years, off_days = _official_by_year(tw_closed)
    closed = set(off_days)
    for y in range(start.year, end.year + 1):
        if y in off_years:
            continue
        for hm, hd, _n, _t in FIXED_HOLIDAYS:
            try:
                closed.add(date(y, hm, hd))
            except ValueError:
                pass
    for d, t in _manual_events():
        if '休市' in t:
            closed.add(d)
    return {d for d in closed if start <= d <= end}


def _holiday_kinds(open_days):
    """一串交易日(升冪)→ [(date, kind, gap)]。⚠️ 定義 = scripts/daytype_probe.mjs `buildSets` = App `_holidayKinds`
    (gap = 跟上一個交易日差幾個日曆天;4~5 → 45、≥ 6 → 6);scripts/test_dayfacts.mjs 拿同一組日期比對三邊。"""
    out = []
    for i in range(1, len(open_days)):
        g = (open_days[i] - open_days[i - 1]).days
        if g >= 4:
            out.append((open_days[i], 'post6' if g >= 6 else 'post45', g))
            out.append((open_days[i - 1], 'pre6' if g >= 6 else 'pre45', g))
    return out


def _calc_day_events(today, end, tw_closed=None):
    """today ~ end 的「算出來的日子」→ 事件(`calc: True`)。文字跟 App 同一個說法(連休天數 = 實際沒開盤的天數 gap − 1)。"""
    from datetime import timedelta
    lo, hi = today - timedelta(days=30), end + timedelta(days=30)
    closed = _closed_days(lo, hi, tw_closed)
    open_days, d = [], lo
    while d <= hi:
        if d.weekday() < 5 and d not in closed:
            open_days.append(d)
        d += timedelta(days=1)
    out = []
    for d, kind, g in _holiday_kinds(open_days):
        if not (today <= d <= end):
            continue
        txt = (f"🗓️ 連休 {g - 1} 天後的第一個交易日" if kind.startswith('post')
               else f"🗓️ 連休前最後一個交易日(接著休 {g - 1} 天)")
        out.append({"date": d.isoformat(), "event": txt, "kind": kind, "calc": True})
    seen_m = set()
    for d in open_days:   # 月營收公布期:每月 9~11 日的交易日(= daytype_probe `rev`),每個月只列第一天
        if today <= d <= end and 9 <= d.day <= 11 and (d.year, d.month) not in seen_m:
            seen_m.add((d.year, d.month))
            out.append({"date": d.isoformat(), "event": "📊 月營收公布期(每月 9~11 日)", "kind": "rev", "calc": True})
    return sorted(out, key=lambda x: x["date"])


def _compute_upcoming_macro_events(today, window_days=14, tw_closed=None, tariff=None):
    """演算法計算未來 N 天的全球重大財經事件,純函式無 IO,絕對不會拋例外。
    14 天視窗(2026/06 起,從 7 → 14 涵蓋更多籌備期事件)。
    涵蓋類別:
      ✅ 全球結算:台指期月結算、美股四巫日
      ✅ 美國總經:CPI、PPI、NFP 非農、ISM PMI、FOMC、BOJ
      ✅ 台股財報:月營收旺季、季報法定截止、Q 季法說旺季廣域提醒
      ✅ 台股股權:股東會旺季+法定截止、除權息旺季月度提醒
      ✅ 台股政策:央行理監事會
      ✅ 被動資金:MSCI 季度權重調整
      ✅ 連假效應:西曆固定連假(春節/端午/中秋因農曆寫進 manual_events.json)
      ✅ 一次性:manual_events.json
      ✅ 🏛️ 2026-11-25 美國關稅生效日:tariff = [(date, 中文摘要)](呼叫端用 _tariff_upcoming() 讀 tariff_watch.json;這裡⛔ 讀檔)"""
    from datetime import date, timedelta
    if not isinstance(today, date):
        today = date.today()
    end = today + timedelta(days=window_days)
    events = []
    _off_years, _off_days = _official_by_year(tw_closed)

    def _add(d, evt, kind=None):
        """單筆加事件 helper(只加 window 內事件,避免重複包 if/append)。
        approx 直接看文字有沒有「日期大約」—— 欄位跟文字只有一個來源,⛔ 兩邊各標各的會打架。"""
        if today < d <= end:
            e = {"date": d.isoformat(), "event": evt}
            if kind:
                e["kind"] = kind
            if APPROX_WORD in evt:
                e["approx"] = True
            events.append(e)

    # 預先算下 3 個月(避免月底逼近時漏算下個月初的事件;_add 會擋掉 window 外)
    months_to_check = []
    cur_y, cur_m = today.year, today.month
    for off in range(3):
        ny, nm = cur_y, cur_m + off
        while nm > 12:
            ny += 1
            nm -= 12
        months_to_check.append((ny, nm))

    for year, month in months_to_check:
        first = date(year, month, 1)
        if month < 12:
            last_day = date(year, month + 1, 1) - timedelta(days=1)
        else:
            last_day = date(year + 1, 1, 1) - timedelta(days=1)

        # ── 既有:結算/四巫日/CPI/PPI ────────────────────────────────────
        # 🧹 2026-11-17 事件文字只講「是什麼日子」:以前的括號警語(提防外資結算洗盤 / 波動激增 / 終極利空利多…)
        #    一句都沒有測試撐 —— 加權 26 年(research/daytype_20261117)這些日子方向全部不成立,
        #    結算日、四巫日的漲跌幅也跟平常一樣。測過的事實由 App 另外顯示,⛔ 再寫回事件名稱。
        third_wed = first + timedelta(days=((2 - first.weekday()) % 7) + 14)
        _add(third_wed, "🇹🇼 台指期月結算 (每月第三個星期三)", "settle")

        if month in (3, 6, 9, 12):
            third_fri = first + timedelta(days=((4 - first.weekday()) % 7) + 14)
            _add(third_fri, "🇺🇸 美股四巫日 (季月期貨、選擇權同一天結算)", "wit")

        # ⚠️ CPI「每月 10~14 日第一個平日」是湊的:對 us_cal.json 2016 起 130 次只中 26 次 → 一定要標大約
        cpi_d = None
        for day in range(10, 15):
            try:
                cand = date(year, month, day)
            except ValueError:
                continue
            if cand.weekday() < 5:
                cpi_d = cand
                break
        if cpi_d is not None:
            _add(cpi_d, "🇺🇸 美國 CPI 消費者物價指數公布" + APPROX_TAG, "cpi")
            ppi_d = cpi_d + timedelta(days=1)
            while ppi_d.weekday() >= 5:
                ppi_d += timedelta(days=1)
            _add(ppi_d, "🇺🇸 美國 PPI 生產者物價指數公布" + APPROX_TAG, "ppi")

        # ── 🆕 新增 9 類台股關鍵事件 ───────────────────────────────────

        # 1️⃣ 月營收公布旺季:每月 5 日(法定 10 日截止前密集)
        try:
            _add(date(year, month, 5), f"📊 {month}月份 月營收公布旺季 (5-10 日全市場陸續公布)")
        except ValueError:
            pass

        # 2️⃣ 非農就業 NFP:每月第一個週五(⚠️ 規則湊的,2016 起 130 次中 107 次對 → 標大約)
        first_fri = first + timedelta(days=(4 - first.weekday()) % 7)
        _add(first_fri, "🇺🇸 美國非農就業報告 NFP" + APPROX_TAG, "nfp")

        # 3️⃣ ISM 製造業 PMI:每月第一個工作日(⚠️ 沒扣美國假日,例如 1/1 → 標大約)
        first_workday = first
        while first_workday.weekday() >= 5:
            first_workday += timedelta(days=1)
        _add(first_workday, "🇺🇸 美國 ISM 製造業 PMI 公布" + APPROX_TAG, "ism")

        # 4️⃣ 季報法定截止:5/15 (Q1)、8/14 (Q2)、11/14 (Q3)、3/31 (Q4+年報)
        season_deadlines = {3: (31, "Q4+年報"), 5: (15, "Q1"),
                            8: (14, "Q2"), 11: (14, "Q3")}
        if month in season_deadlines:
            day_n, q_label = season_deadlines[month]
            try:
                _add(date(year, month, day_n), f"📈 {q_label} 季報法定截止日")
            except ValueError:
                pass

        # 5️⃣ Q 季法說旺季廣域提醒:1/4/7/10 月 15 日(一段期間的起點標記,不是某一場的日期 → 不標大約)
        qs_map = {1: "Q4", 4: "Q1", 7: "Q2", 10: "Q3"}
        if month in qs_map:
            try:
                _add(date(year, month, 15), f"📞 {qs_map[month]} 法說旺季 (大型權值股密集召開)", "earn")
            except ValueError:
                pass
            # 🆕 V50.6 台積電法說:Jan16/Apr17/Jul17/Oct16 → 取該月第一個 ≥ 該日的平日。
            #    ⚠️ 固定幾號是湊的(台積電每季自己公告)→ 標大約;真的日期由 confcall 逐檔那份補上
            _tsmc_day = {1: 16, 4: 17, 7: 17, 10: 16}[month]
            try:
                _d = date(year, month, _tsmc_day)
                while _d.weekday() >= 5:   # 落到週末順延到週一
                    _d += timedelta(days=1)
                _add(_d, f"📞 台積電(2330){qs_map[month]}法說會" + APPROX_TAG, "earn")
            except ValueError:
                pass

        # 6️⃣ 股東會旺季 + 法定截止
        if month == 5:
            try:
                _add(date(year, 5, 30), "🏛️ 股東會旺季開跑 (6/30 法定截止前密集召開)")
            except ValueError:
                pass
        if month == 6:
            _add(date(year, 6, 30), "🏛️ 股東會法定截止日")

        # 7️⃣ 除權息旺季(7-9 月):月度提醒
        if month == 7:
            _add(date(year, 7, 1), "💰 除權息旺季開跑 (7~9 月密集)")
        if month == 8:
            _add(date(year, 8, 15), "💰 除權息高峰期")
        if month == 9:
            _add(date(year, 9, 30), "💰 除權息旺季收尾")

        # 8️⃣ 央行(中央銀行)理監事會:3/6/9/12 月最後一個週四
        #    ⚠️ 央行每年自己公告日期,「最後一個週四」是湊的 → 標大約
        if month in (3, 6, 9, 12):
            cb_d = last_day
            while cb_d.weekday() != 3:   # Thu=3
                cb_d -= timedelta(days=1)
            _add(cb_d, "🇹🇼 央行理監事會 利率決議" + APPROX_TAG, "cbc")

        # 9️⃣ MSCI 季度調整:2/5/8/11 月第三個週四
        #    ⚠️ 這條規則找不到出處(MSCI 官方 index review 日程沒對過)→ 標大約
        if month in (2, 5, 8, 11):
            third_thu = first + timedelta(days=((3 - first.weekday()) % 7) + 14)
            _add(third_thu, "📊 MSCI 季度成分股調整" + APPROX_TAG, "msci")

        # 🔟 西曆固定連假(春節/端午/中秋因農曆建議寫進 manual_events.json)
        #    ⛔ 括號裡一定要留「台股休市」:index.html `_colTrigEval` 靠 /休市/ 判斷哪天不開盤(休市前最後一個交易日)。
        #    🐛 以前還有一筆「12/31 跨年 台股休市」—— 12/31 平常有開盤(data/^TWII.json:2024-12-31、2025-12-31 都有收盤),
        #       App 會在 12/30 講「明天休市」→ 拿掉(真的遇到補假那年寫進 manual_events.json)。
        #    清明連假每年落在 4/3~4/6 不一定 → 標大約;元旦、國慶是固定日期。
        for hm, hd, name, tail in FIXED_HOLIDAYS:
            if hm == month and year not in _off_years:   # 官方休市表有這一年 → 用官方的(下面),⛔ 再湊
                try:
                    _add(date(year, hm, hd), f"{name} (台股休市{tail})")
                except ValueError:
                    pass

    # ── 預編排事件:FOMC、BOJ 利率決議 ──
    # 聯準會台北時間凌晨才公布 → 寫出來,不然散戶會以為「當天」台股就反映了
    for d_str in FOMC_SCHEDULE:
        try:
            dd = date.fromisoformat(d_str)
        except ValueError:
            continue
        _add(dd, "🇺🇸 FOMC 聯準會利率決議 (台灣時間隔天凌晨公布)", "fomc")
    for d_str in BOJ_SCHEDULE:
        try:
            dd = date.fromisoformat(d_str)
        except ValueError:
            continue
        _add(dd, "🇯🇵 日銀 BOJ 利率決議" + APPROX_TAG, "boj")

    # ── 🗓️ 官方休市表(平日那幾天;週末本來就沒開盤,不列)──
    for dd, nm in sorted(_off_days.items()):
        if dd.weekday() < 5:
            _add(dd, f"🗓️ {nm} (台股休市)")

    # ── 一次性事件:讀 data/manual_events.json(Claude 代為更新)──
    #    官方表已經寫休市的那一天,手寫的「休市」那筆不再重複列(官方的優先)
    for ev_date, ev_text in _manual_events():
        if '休市' in ev_text and ev_date in _off_days:
            continue
        _add(ev_date, ev_text, _kind_of_text(ev_text))

    # ── 🏛️ 2026-11-25 美國關稅生效日(tariff_watch.py → upcoming 的「生效」;kind tariff → _DAY_FACTS.kinds.tariff 那一句)──
    #    ⛔ 文字只講是什麼(test_macro_calendar ③b 禁方向 / 買賣字);中文摘要括號後面那段(點名哪些國家)行事曆不放
    for ev_date, zh in (tariff or []):
        try:
            _add(date.fromisoformat(str(ev_date)[:10]), f"🏛️ 美國關稅生效:{str(zh).split('(')[0][:40]}", 'tariff')
        except (TypeError, ValueError):
            continue

    # 去重 + 依日期升冪排序
    seen = set()
    uniq = []
    for e in sorted(events, key=lambda x: (x["date"], x["event"])):
        sig = (e["date"], e["event"])
        if sig in seen:
            continue
        seen.add(sig)
        uniq.append(e)

    # 🚨 事件分級:依關鍵字標 severity(high / mid / low)= 「大家關注的程度」,⛔ 不是風險高低。
    #    high 的讀者:App 行事曆「明天 / 今天」那一條、決策台「下一個交易日」那一列、Worker 盤前簡報那一行;
    #    還沒測過的日子只有 high 才附那一句(fact)。mid / low 只影響行事曆那顆小標。
    #    ⚠️ high ⛔ 代表測過比較顛(26 年實測只有長假後第一天比較顛 → 那是 `kind` / `fact` 的事)。
    #    ⚠️ 改事件文字時關鍵字要跟著對(`scripts/test_macro_calendar.py` ④ 釘住每一種事件的分級)。
    # 🧹 2026-11-17 拿掉 `direction`(利多 / 利空 / 震盪):是關鍵字湊的、沒有任何測試,而且全 repo 沒有人讀。
    HIGH_KW   = ['FOMC', '聯準會', 'BOJ', '日銀', 'CPI', '通膨', 'NFP', '非農', '台指期月結算',
                 '四巫', '央行理監事', 'MSCI', '股東會法定截止', '美股四巫', '美國關稅生效']
    MID_KW    = ['PPI', '生產者物價', 'ISM', '製造業 PMI', '季報法定截止', '法說旺季',
                 '股東會旺季', '除權息高峰']

    def _severity(ev_text):
        t = ev_text or ''
        if any(kw in t for kw in HIGH_KW):
            return 'high'
        if any(kw in t for kw in MID_KW):
            return 'mid'
        return 'low'

    for e in uniq:
        e['severity'] = _severity(e['event'])

    # 🗓️ 2026-11-17 算出來的日子也當事件(`calc: True`):連休前最後一個交易日、連休後第一個交易日、月營收公布期。
    #    為什麼採礦端也算:Telegram / Worker 這些只印文字的通道不該各自再算一次休市(⛔ 各算各的就會兜不攏)。
    #    App 自己用大盤實際的交易日算一份(`_appDayEvents`),所以 App 一律略過 calc 事件,⛔ 同一天出現兩次。
    for e in _calc_day_events(today, end, tw_closed):
        e['severity'] = _severity(e['event'])
        uniq.append(e)
    uniq.sort(key=lambda x: x["date"])

    # 每種日子測過的那一句(`fact`)= data/day_facts.json 的 `line`(scripts/embed_day_facts.mjs 產的,⛔ 這裡再組一次字串)
    #   還沒測過的只給重要度高的(跟 App `_dayFactLine` 同一條規則)
    facts = _day_facts()
    for e in uniq:
        f = facts.get(e.get('kind') or '')
        if not f or not f.get('line'):
            continue
        if f.get('type') == 'untested' and e.get('severity') != 'high':
            continue
        e['fact'] = f['line']
    return uniq

# Retry-equipped session（任何 5xx / 連線錯誤自動重試 3 次）
http = requests.Session()
http.mount("https://", HTTPAdapter(max_retries=Retry(
    total=3, backoff_factor=1.5,
    status_forcelist=[429, 500, 502, 503, 504],
    allowed_methods=frozenset(["GET", "POST"]),
)))
HEADERS = {"User-Agent": "Mozilla/5.0 macro_miner/1.0"}


def _parse_date_flexible(s):
    """'115/07/17'(民國) / '1150717' / '2026/07/17' / '2026-07-17' → date;失敗回 None。"""
    from datetime import date
    s = str(s or "").strip().replace("-", "/").replace(".", "/")
    if not s:
        return None
    # 純數字 7-8 碼:民國(1150717) 或西元(20260717)
    if s.isdigit() and len(s) in (7, 8):
        if len(s) == 7:      # 民國 YYYMMDD
            y, m, d = int(s[:3]) + 1911, int(s[3:5]), int(s[5:7])
        else:                # 西元 YYYYMMDD
            y, m, d = int(s[:4]), int(s[4:6]), int(s[6:8])
        try: return date(y, m, d)
        except Exception: return None
    parts = [p for p in s.split("/") if p != ""]
    if len(parts) != 3:
        return None
    try:
        y, m, d = int(parts[0]), int(parts[1]), int(parts[2])
        if y < 1911:         # 民國年
            y += 1911
        return date(y, m, d)
    except Exception:
        return None


def fetch_earnings_calls(window_days=14):
    """📞 未來 window 天內的台股法說會 → [{date, event}]。任何失敗回 [],絕不影響主流程。

    🚨 V77.2.7 整段改走 `confcall_miner`(探針 Actions #35294351143 定案):
       舊版打 TWSE OpenAPI `t187ap02_L/_O` —— 實跑證實 `t187ap02` 是**大股東名稱**表、
       `t187ap38` 是股東會/股利表,TWSE / TPEx 的 OpenAPI 目錄**都沒有**法人說明會資料集
       → 三個月來每天「法說會 上市: 0 場」不是配額、不是網路,是**打錯資料集**(陷阱 #23 的變形)。
       ⭐ 真正給得到的是公開資訊觀測站 mopsov 的 `ajax_t100sb02_1`,抓取與解析**只有一份**住在
       `confcall_miner.py`(它同時產 `data/confcall.json` 給產業作戰室的法說會分頁),這裡只是薄包裝。
    ⛔ 事件文字格式 `📞 {name}({code}) 法說會 {time}` 不可改 —— index.html `_findEarningsEvent`
       靠「文字含股名或代號」比對(陷阱 #37)。"""
    from datetime import date
    try:
        from confcall_miner import fetch_market, to_macro_events
    except Exception as e:
        print(f"  ⚠️ 法說會:匯入 confcall_miner 失敗({e})→ 回空")
        return []
    today = date.today()
    out = []
    for mk, typek in (("上市", "sii"), ("上櫃", "otc")):
        try:
            rows, err = fetch_market(typek, today)
            ev = to_macro_events(rows, today, window_days)
            print(f"  📞 法說會 {mk}: {len(ev)} 場(窗內 {window_days} 天)" + (f" ・⚠️ {err}" if err else ""))
            out.extend(ev)
        except Exception as e:
            print(f"  ⚠️ 法說會 {mk} 例外:{str(e)[:70]}")
    # 去重 + 依日期排序
    seen, uniq = set(), []
    for e in sorted(out, key=lambda x: x["date"]):
        kk = (e["date"], e["event"])
        if kk in seen:
            continue
        seen.add(kk)
        uniq.append(e)
    return uniq


# ── 🏛️ 美債殖利率走官方(換掉 yfinance 第一階段,docs/DECISIONS.md 的 V82.3.6 那一節)──────────────
#   以前:10 年 = yfinance ^TNX、2 年 = FRED(帶**假的 Chrome UA**)失敗再退 yfinance ^IRX + ^FVX 內插。
#   ⛔ yfinance 要冒充瀏覽器才連得到 Yahoo;FRED 那個假 UA 本身也違反「⛔ 偽裝瀏覽器」
#      (正式產物 11/12 那份 us2y_error = 「FRED 失敗，yfinance 內插」—— 推測就是假 UA 被當成機器人擋;未驗證)。
#   現在:① 美國財政部每日殖利率曲線(官方說美東 18:00 前公布 → 台北 08:00 那輪拿得到前一晚的收盤)
#        ② FRED DGS10 / DGS2(備援;聯準會 H.15 轉載同一條曲線,但通常晚一天才上 FRED → 用到時日期會舊一天,看 *_date)
#   10 年、2 年、10 年漲跌三個地方同一輪只問財政部一次(lib_official 快取)。
UST10Y_SRC = "美國財政部 10 Yr"   # _YF_LAST_DATE 的鍵(「日期不可倒退」守門靠它查這一筆是哪一天的)
_OFF_GATE = None


def _off_gate():
    """一輪共用一個連線守門(斷路狀態跨請求生效);macro_cron 整個 job 只有 8 分 → 逾時 12 秒、只退避 2 / 4 秒。
    ⏱️ 例外:財政部那一個 CSV 等 30 秒(lib_official.TREASURY_TIMEOUT;11/13 正式第一輪 12 秒退避 3 次都沒拿到);
       一輪最多等它一次(失敗也進快取)→ 最壞多花約 1.5 分,8 分的 job 放得下。"""
    global _OFF_GATE
    if _OFF_GATE is None:
        _OFF_GATE = _LO.make_gate(timeout=12, backoff=(2, 4))
    return _OFF_GATE


# ── 💱 換掉 yfinance 第二階段(docs/DECISIONS.md 的 V82.4.0 那一節;使用者 11/15「推薦的繼續」)──────────────
#   免金鑰、同一個東西換合規來源(App 的意思不變):
#     VIX / 標普 500 / 道瓊 / 台積電・日月光・聯電 ADR / 板塊對標的美國上市 ETF 與個股 → Cboe 延遲報價(lib_quotes.cboe_quotes)
#     比特幣 → Coinbase,失敗退 Kraken(交易所公開 API)・日經 225 → FRED NIKKEI225(官方)・台指期 → 期交所行情網(官方行情系統)
#   ⏸ 還沒換(沒有一模一樣的免費合規來源,等使用者決定):那斯達克綜合、費半、原油、銅、恆生、韓股、美股期貨盤中、
#     美元指數 / 黃金 / 匯率(等 TWELVEDATA_API_KEY)、韓股兩檔個股(板塊對標裡的 .KS)、美股財報日。
import lib_quotes as _LQ
_Q_GATE = None
_CBOE_BOOK = None


def _q_gate():
    """一輪共用一個(斷路狀態跨請求生效);macro_cron 整個 job 只有 8 分 → 逾時 12 秒、只退避 2 / 4 秒(同 _off_gate)。"""
    global _Q_GATE
    if _Q_GATE is None:
        _Q_GATE = _LQ.make_gate(timeout=12, backoff=(2, 4))
    return _Q_GATE


def _is_us_listed(tk):
    """Cboe 有的 = 美國上市(⛔ .KS / .TW 這種帶交易所後綴的、⛔ =F 期貨);^ 開頭的指數另查 lib_quotes.CBOE_SYM。"""
    tk = str(tk or '')
    return bool(tk) and '.' not in tk and '=' not in tk and (not tk.startswith('^') or tk in _LQ.CBOE_SYM)


def _cboe_tickers():
    """這一輪要跟 Cboe 拿的代號 —— **一次問完**,日期守門才比得出誰停住了(例:_SOX 停在 11/04)。"""
    big = ['^VIX', '^GSPC', '^DJI', 'TSM', 'ASX', 'UMC']
    sec = [t['ticker'] for m in SECTOR_ETF_MAP.values() for t in [m['primary']] + list(m.get('secondary') or [])]
    return list(dict.fromkeys(big + [t for t in sec if _is_us_listed(t)]))


def _cboe_book():
    global _CBOE_BOOK
    if _CBOE_BOOK is None:
        try:
            _CBOE_BOOK = _LQ.cboe_quotes(_q_gate(), _cboe_tickers())
        except Exception as e:   # ⛔ 讓整支當掉:這幾格寫 error,其他照跑
            _CBOE_BOOK = ({}, {'*': f'Cboe 例外 {type(e).__name__}'})
        got, bad = _CBOE_BOOK
        print(f"  📈 Cboe 延遲報價:拿到 {len(got)} 個" + (f",沒拿到 {len(bad)} 個:" + ' ・'.join(f'{k} {v}' for k, v in list(bad.items())[:5]) if bad else ''))
    return _CBOE_BOOK


_TD_BOOK = None
_TD_SYMS = ['XAU/USD'] + [p for p, _ in _LQ.DXY_W]   # 黃金現貨 + 美元指數公式的 6 個匯率 = 7 個 ≤ 免費方案每分鐘 8 個 → 一次問完


def _td_book():
    """💱 Twelve Data(要金鑰的免費方案):有 TWELVEDATA_API_KEY 才問、一輪只問一次;沒設定 → ('nokey', …) 安靜跳過(照舊走 yfinance)。"""
    global _TD_BOOK
    if _TD_BOOK is None:
        try:
            _TD_BOOK = _LQ.td_quote(_q_gate(), _TD_SYMS)
        except Exception as e:
            _TD_BOOK = ('fail', {}, f'Twelve Data 例外 {type(e).__name__}')
        st, got, note = _TD_BOOK
        if st != 'nokey':
            print(f"  💱 Twelve Data:{st} 拿到 {len(got)}/{len(_TD_SYMS)}" + (f" ・{note}" if note else ''))
    return _TD_BOOK


def _fetch_cboe_close(ticker, name):
    """簽章同 _fetch_yf_close → (收盤, 漲跌%, error);資料日記進 _YF_LAST_DATE[ticker](「日期不可倒退」守門照樣作用)。
    🛟 V82.6.9 Cboe 拿不到那一格 → 退回 yfinance 當備援(使用者 11/25 選):2026-11-20 起 Cboe 對 GitHub 機器整批回 HTTP 403,
       標普 / 道瓊 / VIX / 台積電·日月光·聯電 ADR 卡在 11/19 五天 → 大跌那幾天盤前體檢少了美股。
       error 寫「Cboe … → 備援 yfinance」(data_audit 認得「備援」= 有交代的降級);兩邊都拿不到才回 None。
       ⛔ 單一檔停住、其他的都有到(lib_quotes.CBOE_STOPPED_MARK;例:GRID 停在 11/04)= 那一檔自己停了 → ⛔ 退備援
          (yfinance 會把同一根舊 K 當今天,板塊對標的平均就被拉歪 —— test_yf2 ⑤b)。
       ⛔ 拿掉這段:test_cboe_fallback 會紅(注入 INJECT=1)。"""
    got, bad = _cboe_book()
    q = got.get(ticker)
    _INTRADAY.pop(ticker, None)
    if not q:
        _YF_LAST_DATE.pop(ticker, None)
        why = bad.get(ticker) or bad.get('*') or 'Cboe 沒有這一格'
        if _LQ.CBOE_STOPPED_MARK in why:
            return None, None, f"{name}:{why}(那一檔自己停了 → ⛔ 退備援;下一輪再試)"
        v, chg, err = _fetch_yf_close(ticker, name)
        if v is not None:
            note = f"{name}:{why} → 備援 yfinance"
            return v, chg, (f"{note} ・{err}" if err else note)
        return None, None, f"{name}:{why}(下一輪再試);備援 yfinance 也沒拿到:{err}"
    _YF_LAST_DATE[ticker] = q['date']
    # 🕐 V82.4.2 成交時間早於 15:59 + 美東現在還在交易 = 盤中 → 標起來(半天市收完那幾小時不算:那是真的收盤)
    if q.get('note') and q.get('time') and _LQ.us_cash_intraday(q['date']):
        _INTRADAY[ticker] = q['time'][:5]
    return q['close'], q['chg'], q.get('note')


def _ust_err(what, status, note):
    """兩條官方來源都拿不到時的 error:分清楚「官方還沒有值」(安靜等)跟「抓不到」(真的壞掉,要說下一步)。"""
    if status == "none":
        return f"{what}:官方還沒有值(休市或還沒公布;下一輪再抓)・{note}"[:240]
    return (f"{what}:財政部與 FRED 都抓不到 → 多半是 GitHub 機器被擋或對方暫時故障,下一輪會再試;"
            f"連續一天都這樣再看 Actions log ・{note}")[:240]


def fetch_us10y_yield():
    """美債 10 年期殖利率(%)→ (值, error)。🏛️ 官方:財政部 10 Yr → FRED DGS10(備援)。
    用到備援時 error 寫「…備援…」(值可信,只是交代來源;data_audit 認得「備援」= 有交代的降級)。"""
    st, pts, src, note = _LO.ust_series(_off_gate(), "10y")
    if st == "ok":
        print(f"     [US10Y] {src} {pts[-1][0]} = {pts[-1][1]}%")
        return round(pts[-1][1], 3), (note or None)
    return None, _ust_err("美債 10 年期", st, note)


def _bfi82u_parse_rwd(j):
    """把 rwd BFI82U 的 JSON(array-of-arrays)解成 [(單位名稱, 買賣差額_元)]。

    抽成純函式的理由:本機沙箱連不到 twse.com.tw(Host not in allowlist),
    只有把「解析」跟「連線」切開,解析邏輯才測得到(同 _pick_live_vs_settle 的做法)。
    """
    data = (j or {}).get("data") or []
    if not data:
        return []
    fields = j.get("fields") or []
    diff_idx = None
    for i, f in enumerate(fields):
        f = (f or "").replace(" ", "")
        if "差額" in f or "買賣超" in f:
            diff_idx = i
            break
    if diff_idx is None:
        diff_idx = len(data[0]) - 1 if len(data[0]) > 1 else None
    if diff_idx is None:
        return []
    rows = []
    for row in data:
        try:
            rows.append(((row[0] or "").replace(" ", ""), int(str(row[diff_idx]).replace(",", ""))))
        except (ValueError, IndexError, TypeError):
            pass
    return rows


def _foreign_net_100m(rows):
    """rows → (外資買賣超_億元, 命中的列)。找不到外資列回 (None, [])。
    寬鬆比對「外資」字頭,含「外資及陸資」「外資自營商」(跟 fetch_foreign_spot_net 同規則)。"""
    import re
    hit = [(n, v) for n, v in (rows or []) if re.search(r"外資", n or "")]
    if not hit:
        return None, []
    return round(sum(v for _, v in hit) / 1e8, 2), hit


def _month_weekdays(tw):
    """當月 1 號 ~ tw(含)的所有平日(YYYYMMDD)。純函式,供月累計備援逐日加總用。
    只濾週末;國定假日靠 TWSE 回「沒有符合條件的資料」自行辨識。"""
    out = []
    d = tw.replace(day=1)
    while d.date() <= tw.date():
        if d.weekday() < 5:
            out.append(d.strftime("%Y%m%d"))
        d += timedelta(days=1)
    return out


def fetch_foreign_month_net(today=None):
    """📅 V71.6.1 — 外資現貨「當月累計」買賣超(億元)。

    為什麼要有:單看「今天賣 222 億」看不出輕重,法人**月累計**才是市場最常引用的
    水位指標(理財達人秀 2026/07 引用約 −7,500 億)。

    ⛔ 為什麼不能自己把 risk_history.json 的每日值加總:
       那份是「每天跑採礦時的快照」,上游當天還沒更新就會沿用前值 —— 實測 07/09、
       07/10、07/13 都是 −472.53,07/29、07/30 都是 −222.52。加總會重複計算、
       嚴重灌水。所以一律向 TWSE 官方要月報的累計值。

    回 (net_100m, month_str, source, days, error)。
    拿不到就回 None —— **寧可不顯示,也不給半套的假累計**(使用者鐵則:不做假數字)。
    """
    tw = datetime.now(timezone(timedelta(hours=8))) if today is None else today
    ym = tw.strftime("%Y%m")

    # ① 官方月報:一次就回「該月累計」,最準也最省請求
    for p in ("monthDate", "date"):
        try:
            url = (f"https://www.twse.com.tw/rwd/zh/fund/BFI82U"
                   f"?{p}={ym}01&type=month&response=json")
            r = http.get(url, headers=HEADERS, timeout=12, allow_redirects=True)
            if r.status_code != 200:
                print(f"  [BFI82U月報/{p}] HTTP {r.status_code}")
                continue
            j = r.json()
            net, hit = _foreign_net_100m(_bfi82u_parse_rwd(j))
            if net is not None:
                print(f"  [BFI82U月報/{p}] {ym} 外資累計 {net} 億(命中 {hit})")
                return net, ym, f"twse-month:{p}", None, None
            print(f"  [BFI82U月報/{p}] 解析不到外資列,stat={j.get('stat')} "
                  f"fields={j.get('fields')}")
        except Exception as e:
            print(f"  ⚠️ BFI82U 月報({p}) 失敗:{e}")

    # ② 備援:逐日加總。**只有「一天都沒漏」才回傳** ——
    #    少抓幾天會讓累計偏小(把賣超少算),那比「顯示不出來」更糟。
    days = _month_weekdays(tw)
    total, ok, holiday, fail = 0.0, 0, 0, 0
    for d in days:
        try:
            url = (f"https://www.twse.com.tw/rwd/zh/fund/BFI82U"
                   f"?dayDate={d}&type=day&response=json")
            r = http.get(url, headers=HEADERS, timeout=10, allow_redirects=True)
            if r.status_code != 200:
                fail += 1
                continue
            j = r.json()
            rows = _bfi82u_parse_rwd(j)
            if not rows:
                # TWSE 對休市日會回 stat「沒有符合條件的資料」→ 那是正常的空,不是失敗
                if "沒有" in str(j.get("stat") or "") or (j.get("stat") or "").upper() != "OK":
                    holiday += 1
                else:
                    fail += 1
                continue
            net, _ = _foreign_net_100m(rows)
            if net is None:
                fail += 1
                continue
            total += net
            ok += 1
        except Exception as e:
            fail += 1
            print(f"  ⚠️ BFI82U 日報 {d} 失敗:{e}")
    print(f"  [BFI82U月累計/逐日] {ym} ok={ok} 休市={holiday} 失敗={fail}")
    if ok and not fail:
        return round(total, 2), ym, "twse-daily-sum", ok, None
    return None, ym, None, ok, f"月累計不完整(成功{ok}/失敗{fail})"


def _fetch_bfi82u_rows():
    """🌅 V41.3 — TWSE 三大法人買賣金額統計表(BFI82U)統一抓取器。
    回 ([(單位名稱, 買賣差額_元), ...], date_str, error)。

    根因:原本只打 www.twse.com.tw 的 rwd 端點,GHA runner 常被回 HTTP 307(WAF/轉址)
    → 外資現貨/投信/自營/合計 全採不到。改「官方 OpenAPI 為主、rwd 為備援」:
      ① openapi.twse.com.tw/v1/fund/BFI82U — 具名 JSON、專為程式存取、無 307,最穩。
      ② 失敗才 fallback 舊 rwd 端點(維持原行為,不會比現況更糟)。
    """
    # ① 官方 OpenAPI(dict 陣列,鍵:單位名稱 / 買賣差額)
    try:
        r = http.get("https://openapi.twse.com.tw/v1/fund/BFI82U",
                     headers={**HEADERS, "Accept": "application/json"}, timeout=12)
        if r.status_code == 200:
            arr = r.json()
            rows = []
            for o in (arr or []):
                if not isinstance(o, dict):
                    continue
                name = str(o.get("單位名稱") or o.get("name") or "").replace(" ", "")
                diff = o.get("買賣差額") or o.get("差額") or o.get("買賣超") or ""
                try:
                    rows.append((name, int(str(diff).replace(",", ""))))
                except (ValueError, TypeError):
                    pass
            if rows:
                print(f"  [BFI82U/OpenAPI] 命中 {len(rows)} 列")
                return rows, datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d"), None  # 🐛 修:用台北時區,避免 UTC runner 跨午夜標錯交易日
            print("  [BFI82U/OpenAPI] 回 200 但解析 0 列,改試 rwd")
        else:
            print(f"  [BFI82U/OpenAPI] HTTP {r.status_code},改試 rwd")
    except Exception as e:
        print(f"  ⚠️ BFI82U OpenAPI 失敗({e}),改試 rwd")

    # ② 備援:舊 rwd 端點(array-of-arrays,需找「買賣差額」欄位 index)
    try:
        url = "https://www.twse.com.tw/rwd/zh/fund/BFI82U?type=day&response=json"
        r = http.get(url, headers=HEADERS, timeout=10, allow_redirects=True)
        if r.status_code != 200:
            return None, None, f"HTTP {r.status_code}"
        j = r.json()
        data = j.get("data") or []
        date_str = j.get("date") or datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d")  # 🐛 修:台北時區
        if not data:
            return None, date_str, "BFI82U 回 0 列"
        rows = _bfi82u_parse_rwd(j)   # V71.6.1 抽成純函式共用(月累計也走同一支解析)
        if not rows:
            return None, date_str, "解析 0 列"
        print(f"  [BFI82U/rwd] 命中 {len(rows)} 列")
        return rows, date_str, None
    except Exception as e:
        print(f"  ⚠️ BFI82U rwd 也失敗: {e}")
        return None, None, str(e)[:100]


def fetch_foreign_spot_net():
    """TWSE 三大法人買賣超 — 外資（買賣差額，單位：億元）。
    寬鬆比對「外資」字頭,累加所有外資相關列(含「外資及陸資」「外資自營商」)。"""
    rows, date_str, err = _fetch_bfi82u_rows()
    if not rows:
        return None, date_str, err
    net, matched_rows = _foreign_net_100m(rows)   # V71.6.1 抽成純函式共用
    if net is None:
        print(f"  [BFI82U] 找不到外資列,全部 names={[n for n, _ in rows]}")
        return None, date_str, "找不到外資列"
    print(f"  [BFI82U] 外資命中:{matched_rows}（合計 {net:.2f} 億）")
    return net, date_str, None  # 億元


def fetch_three_inst_net():
    """🌅 V36.8 — TWSE BFI82U 三大法人:投信 / 自營商 / 三大法人合計買賣超(億元)。
    回 {trust, dealer, total} 億元(抓不到的鍵為 None)+ date + error。"""
    rows, date_str, err = _fetch_bfi82u_rows()
    if not rows:
        return {}, date_str, err
    trust_y, dealer_y, total_y = 0, 0, None
    trust_hit, dealer_hit = False, False
    for name, val in rows:
        if "投信" in name:
            trust_y += val; trust_hit = True
        elif "自營" in name and "外資" not in name:   # 自營商(自行買賣)+(避險);🐛 修:排除「外資自營商」(已計入外資,避免自營被重複灌數)
            dealer_y += val; dealer_hit = True
        elif "合計" in name or "三大法人" in name:
            total_y = val
    out = {
        "trust":  round(trust_y / 1e8, 2) if trust_hit else None,
        "dealer": round(dealer_y / 1e8, 2) if dealer_hit else None,
        "total":  round(total_y / 1e8, 2) if total_y is not None else None,
    }
    print(f"  [BFI82U 三大法人] 投信={out['trust']} 自營={out['dealer']} 合計={out['total']} 億")
    return out, date_str, None


# ════════ TAIFEX 官方 OpenAPI JSON（schema 具名、穩定，取代易碎的 CSV/HTML 爬蟲）════════
# 本機沙箱無法直連 taifex（Host not in allowlist），只有 GitHub Actions 可達；
# 故採「多候選端點 + 中/英 key 模糊比對 + 失敗 dump 全部 key」設計，讓 CI log 必能揭露真實 schema。
TAIFEX_OPENAPI_BASE = "https://openapi.taifex.com.tw/v1/"
_TAIFEX_OPENAPI_UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Accept": "application/json",
}
# 三大法人-區分各期貨契約-依日期 OpenAPI 端點（probe swagger 已確認正確名）
# 實測 keys: Date / ContractCode(商品中文名) / Item(身份別) / OpenInterest(Net|Long|Short) …
_TAIFEX_INST_ENDPOINTS = [
    "MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate",
]


def _taifex_openapi(paths):
    """依序試候選 OpenAPI 端點，回傳 (list_of_dicts, None)；全失敗回 (None, 診斷字串)。
    任一端點 200 且 body 為非空 list 即採用，並印出第一列 keys 供 schema 確認。"""
    diag = []
    for p in paths:
        url = TAIFEX_OPENAPI_BASE + p
        try:
            r = http.get(url, headers=_TAIFEX_OPENAPI_UA, timeout=20)
            if r.status_code != 200:
                diag.append(f"{p}:HTTP{r.status_code}")
                continue
            data = r.json()
            if isinstance(data, list) and data and isinstance(data[0], dict):
                print(f"  [TAIFEX OpenAPI] ✅ {p} 回 {len(data)} 列；keys={list(data[0].keys())}")
                return data, None
            diag.append(f"{p}:非list/空({type(data).__name__})")
        except Exception as e:
            diag.append(f"{p}:{str(e)[:40]}")
    return None, "OpenAPI 全失敗 → " + " | ".join(diag)


def _find_key(row, candidates):
    """回 row 中第一個『key 含任一 candidate 子字串』的 (key, value)；找不到回 (None, None)。"""
    for k in row.keys():
        kk = str(k)
        for c in candidates:
            if c in kk:
                return k, row[k]
    return None, None


def _row_pick(row, *substrs):
    """在 dict row 的 key 裡找『同時包含全部 substrs』的第一個鍵，回值轉 float（去逗號）；否則 None。"""
    for k, v in row.items():
        kk = str(k)
        if all(s in kk for s in substrs):
            try:
                return float(str(v).replace(",", "").strip())
            except (ValueError, AttributeError, TypeError):
                return None
    return None


# 實測 OpenAPI 欄位（英文）：商品=ContractCode、身份=Item、淨/多/空未平倉口數=OpenInterest(Net|Long|Short)
_PROD_KEYS = ['ContractCode', '商品名稱', '商品', '契約', 'ContractName', 'Commodity']
_IDENT_KEYS = ['Item', '身份別', '身分別', 'Identity', 'InstitutionalInvestor', 'Investors', '法人']


def _taifex_sum_net_oi(rows, product_match, want_identity=None):
    """三大法人 OpenAPI rows → 加總『多空淨額未平倉口數』OpenInterest(Net)。
    product_match(prod_str)->bool 決定該列商品是否納入；want_identity=None 表加總全部身份別
    （外資身份實際字串為「外資及陸資」，故用子字串 '外資' 比對即可命中）。
    回 (net_total, long_short_sum, 命中列數, 全部商品名集合)。"""
    net_total = 0.0
    ls_sum = 0.0
    matched = 0
    seen_products = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        _, prod = _find_key(row, _PROD_KEYS)
        if prod is not None and str(prod).strip():
            seen_products.add(str(prod).strip()[:24])
        if prod is None or not product_match(str(prod)):
            continue
        if want_identity is not None:
            _, ident = _find_key(row, _IDENT_KEYS)
            if ident is None or want_identity not in str(ident):
                continue
        # 淨未平倉口數：實測英文 'OpenInterest(Net)'（dict 順序在 ContractValueof… 之前，子字串首匹配即正確）
        net = _row_pick(row, 'OpenInterest(Net)')
        if net is None:
            net = _row_pick(row, '多空淨額', '未平倉', '口數')  # 中文 fallback
        if net is None:
            continue
        net_total += net
        long_oi = _row_pick(row, 'OpenInterest(Long)') or _row_pick(row, '多方', '未平倉', '口數') or 0
        short_oi = _row_pick(row, 'OpenInterest(Short)') or _row_pick(row, '空方', '未平倉', '口數') or 0
        ls_sum += (long_oi + short_oi)
        matched += 1
    return net_total, ls_sum, matched, seen_products


def fetch_foreign_futures_net():
    """TAIFEX 外資臺指期 OI 淨口數（多空淨額未平倉口數）
    ① 優先官方 OpenAPI JSON（schema 穩定）② 失敗退 CSV 端點 ③ 再退 HTML regex
    """
    # ── ① 官方 OpenAPI JSON ──
    data, err = _taifex_openapi(_TAIFEX_INST_ENDPOINTS)
    if data:
        net, _ls, matched, seen = _taifex_sum_net_oi(
            data, lambda p: "臺股期貨" in p, want_identity="外資")
        if matched > 0:
            print(f"  [TAIFEX OpenAPI] 外資臺指期 淨未平倉={int(net)} 口")
            return int(net), None
        print(f"  [TAIFEX OpenAPI] 外資臺指期未匹配；keys={list(data[0].keys())}；商品名={sorted(seen)[:20]}")
    else:
        print(f"  [TAIFEX OpenAPI] 外資期貨端點失敗：{err}")

    # ── ② 原 CSV 端點（保留為 fallback）──
    return _fetch_foreign_futures_net_csv()


def _fetch_foreign_futures_net_csv():
    """原本的 CSV 端點解析（/cht/3/futContractsDateDown）→ 保留為 OpenAPI 失敗時 fallback。"""
    try:
        import csv
        import io
        import re
        url = "https://www.taifex.com.tw/cht/3/futContractsDateDown"
        today_str = datetime.now().strftime("%Y/%m/%d")
        payload = {
            "queryType": "1",
            "marketCode": "0",
            "dateaddcnt": "",
            "commodity_id": "TXF",
            "queryDate": today_str,
        }
        r = http.post(url, data=payload, headers=HEADERS, timeout=10)
        if r.status_code != 200:
            return None, f"CSV HTTP {r.status_code}"
        text = r.text
        # CSV 可能是 BIG5；嘗試 BIG5 / UTF-8 兩個編碼
        try:
            r.encoding = "big5"
            text = r.text
        except Exception:
            pass
        if "外資" not in text and "Foreign" not in text:
            # fallback：原 HTML parser，保留向下相容
            print(f"  [TAIFEX] CSV 無外資資料，前 200 字：{text[:200]}")
            return _fetch_taifex_html_fallback()
        rows = list(csv.reader(io.StringIO(text)))
        if not rows:
            return None, "CSV 空白"
        print(f"  [TAIFEX] CSV header={rows[0][:6]} rows={len(rows)}")
        # 找「外資」+「臺股期貨/TX」交集列
        for row in rows[1:]:
            if len(row) < 8:
                continue
            joined = "".join(row[:4])
            if "外資" in joined and ("臺股期貨" in joined or "TX" in joined.upper()):
                # 淨 OI 口數通常在第 8 欄附近（不同版本欄位有偏移），用 regex 找第 5 個數字
                nums = []
                for c in row:
                    s = str(c).replace(",", "").strip()
                    if re.fullmatch(r"-?\d+", s):
                        nums.append(int(s))
                if len(nums) >= 5:
                    # 慣例：[多OI口, 多金額, 空OI口, 空金額, 淨OI口, 淨金額]
                    # 取最後一個合理區間內的淨值 — 第 5 個整數通常就是淨 OI 口數
                    net_oi = nums[4]
                    print(f"  [TAIFEX] 命中外資臺指期，淨OI={net_oi} 口")
                    return net_oi, None
        return None, "CSV 找不到外資+TXF 列"
    except Exception as e:
        print(f"  ⚠️ TAIFEX 外資期貨失敗: {e}")
        return None, str(e)[:100]


def _fetch_taifex_html_fallback():
    """舊版 HTML parser fallback（CSV 失敗時用），保留原本 regex 邏輯"""
    try:
        import re
        url = "https://www.taifex.com.tw/cht/3/futContractsDate"
        today_str = datetime.now().strftime("%Y/%m/%d")
        payload = {
            "queryType": "1",
            "marketCode": "0",
            "dateaddcnt": "",
            "commodity_id": "TXF",
            "queryDate": today_str,
        }
        r = http.post(url, data=payload, headers=HEADERS, timeout=10)
        if r.status_code != 200:
            return None, f"HTML fallback HTTP {r.status_code}"
        html = r.text
        m = re.search(r"外資[^<]*?(?:</td>\s*<td[^>]*>[\s\-,\d]+){8,}", html)
        if not m:
            return None, "TAIFEX 表格結構未匹配"
        chunk = m.group(0)
        nums = re.findall(r"-?[\d,]+", chunk)
        nums = [int(n.replace(",", "")) for n in nums if n.replace(",", "").lstrip("-").isdigit()]
        if len(nums) >= 5:
            return nums[4], None
        return None, "HTML fallback 數值欄位不足"
    except Exception as e:
        return None, str(e)[:100]


def fetch_us2y_yield():
    """美債 2 年期殖利率(%)→ (值, error)。🏛️ 官方:財政部 2 Yr → FRED DGS2(備援)。
    ⛔ 以前的兩件事都拿掉了:FRED 帶假的 Chrome UA(偽裝瀏覽器)、FRED 失敗退 yfinance ^IRX + ^FVX「內插近似」
       (那是估計值,不是 2 年期本身)。現在兩條都是官方的 2 年期本身;兩條都拿不到就誠實回 None + 原因,
       斷崖防護照舊會沿用上一份(us2y_yield 在那張清單裡)。"""
    st, pts, src, note = _LO.ust_series(_off_gate(), "2y")
    if st == "ok":
        print(f"     [US2Y] {src} {pts[-1][0]} = {pts[-1][1]}%")
        return round(pts[-1][1], 3), (note or None)
    print(f"  ⚠️ US2Y 官方兩條都拿不到:{note}")
    return None, _ust_err("美債 2 年期", st, note)


# ════════ 🌍 全球巨頭脈動採集（8 大國際資金真實流向）════════
_YF_LAST_DATE: dict = {}   # V71.5.1 來源鍵(yfinance ticker 或官方來源,如 UST10Y_SRC)→ 該筆收盤的資料日期(擋「成功但過期」的覆蓋)
# 🕐 V82.4.2 來源鍵 → 美東 'HH:MM'(這一格是美股還在交易時抓的盤中價)→ 寫成 `{key}_intraday`,App 寫「盤中」、⛔ 當收盤
_INTRADAY: dict = {}
_US_CASH_YF = ('^IXIC', '^SOX', '^GSPC', '^DJI', '^VIX', 'TSM', 'ASX', 'UMC')   # 美股現貨盤時段才在動的(⛔ 期貨 / 原油 / 匯率:幾乎 24 小時在交易,規則不適用)
#   🛟 V82.6.9 VIX / 三檔 ADR 也加進來:Cboe 擋住改走 yfinance 備援時,美股盤中抓到的照樣標盤中(App ⛔ 當收盤算分,同 Cboe 那條)


def _fetch_yf_future(ticker, name):
    """期貨/近月合約專用:現在盤中價 vs 上一個結算價。簽章與 _fetch_yf_close 相同(val, chg, err)。

    取法:日線抓結算、30 分 K 抓盤中現價,再由 _pick_live_vs_settle 決定怎麼配對。
    任何一步失敗都會退回 _fetch_yf_close(等同舊行為,不會比現在更糟)。
    """
    import time
    try:
        import yfinance as yf
        time.sleep(0.4)
        tk = yf.Ticker(ticker)
        daily = []
        try:
            dh = tk.history(period="7d", auto_adjust=False)
            if dh is not None and not dh.empty:
                dc = dh["Close"].dropna()
                daily = [(str(ix.date()), float(v)) for ix, v in dc.items() if v == v]
        except Exception:
            daily = []
        intra = []
        try:
            ih = tk.history(period="2d", interval="30m", auto_adjust=False)
            if ih is not None and not ih.empty:
                ic = ih["Close"].dropna()
                intra = [(str(ix.date()), float(v)) for ix, v in ic.items() if v == v]
        except Exception:
            intra = []
        picked = _pick_live_vs_settle(daily, intra)
        if picked:
            last, prev, dstr, src = picked
            if last == last and prev is None and src == 'inprogress':
                # 現價可信、方向不可信 → 只給價,不給 %(前端會標「盤中價・漲跌待確認」)
                # 🐛 V72.0.5 陷阱 #22:**把值設成 None 卻不寫原因**。
                #   實測 2026-08-04 讀 gh-pages:es/nq/ym 三支的 `*_chg_pct` 全是 None,
                #   而 `*_error` **也是 None** → 從 JSON 完全查不出是「抓不到」還是
                #   「抓到但刻意不給方向」,前端也只能靜默顯一個沒有漲跌的價位。
                #   ⭐ 而且照鐵則要把**判斷用的原始數字一起輸出**,否則永遠查不出
                #      是「兩根太接近」還是別的原因。
                _YF_LAST_DATE[ticker] = dstr
                _gapbp = abs(last - daily[-1][1]) / daily[-1][1] * 1e4 if daily and daily[-1][1] else -1
                _why = (f"盤中現價可信但拿不到「上一個結算」基準,刻意不給漲跌%"
                        f"(寧可不給方向也不給反的):盤中 {round(last, 2)} vs 日線末根 "
                        f"{round(daily[-1][1], 2) if daily else 'n/a'}({daily[-1][0] if daily else 'n/a'})"
                        f",差 {_gapbp:.1f} 個基點 < 10 → 判定那根日線就是「還在跑的這一盤」")
                print(f"     [{name}] {src} {last}({dstr})→ {_why}")
                return round(last, 2), None, _why
            if prev and prev > 0 and last == last:
                chg = round((last - prev) / prev * 100, 2)
                _YF_LAST_DATE[ticker] = dstr
                print(f"     [{name}] {src} {last} vs 前結算 {prev} → {chg:+.2f}% ({dstr})")
                return round(last, 2), chg, None
    except Exception as e:
        print(f"     [{name}] 盤中取價失敗({str(e)[:60]}),退回日線")
    return _fetch_yf_close(ticker, name)


def _pick_live_vs_settle(daily, intra):
    """期貨要的是「現在盤中價 vs 上一個結算價」,不是「上一根日線收盤」。純函式,好測。

    參數:daily / intra 皆為 [(date_str, close)],由舊到新。
    回傳:(last, prev, date_str, src) 或 None。

    ⚠️ 為什麼需要這支(2026-07-30 使用者拿籌碼K線對照抓到):
      _fetch_yf_close 用的是 history(period='5d') 的**日線**收盤。
      美股期貨幾乎 24 小時交易,日線最後一根給的是「上一個結算」,
      而盤前要看的是「現在這個盤中時段」——兩者方向常常相反:
        我的值   es_fut 7,339(−1.69%) / nq_fut 27,266(−2.35%) / ym_fut 51,800(−2.16%)
        真實值   小S&P 7,370(+0.26%) / 小那指 27,447(+0.39%) / 小道瓊 51,899(+0.26%)
      同一時間美股**現貨**四雄(道瓊/NASDAQ/S&P/費半)全部正確 → 證明不是採礦跑太早,
      而是「期貨拿日線」這個取法本身就錯。專案註解寫「美股期貨=盤後即時,
      比昨收更新的隔日開盤風向」,拿結算價等於完全失去這個功能,而且會把方向講反。
    """
    if not daily:
        return None
    d_date, d_close = daily[-1]
    if intra:
        i_date, i_close = intra[-1]
        if str(i_date) > str(d_date):
            # 盤中已經進到「比最後一根日線更新的交易日」→ 現在價 vs 上一個結算
            return (i_close, d_close, str(i_date), 'intraday')
        if str(i_date) == str(d_date) and d_close:
            # 🐛 V71.5.7 同一天的情況(實測 2026-07-30 清晨就是這種):
            #   美股期貨在 22:40 UTC 已經進到新的交易時段,但 UTC 日期還是 07/29,
            #   所以「盤中日期 > 日線日期」永遠不成立,舊版就退回日線兩根相比
            #   → 價格抓對了(7,376 vs 真值 7,370)但 % 是「07/29 settle vs 07/28 settle」
            #     = −1.2%,而真實的盤中方向是 +0.26% —— **方向剛好相反**。
            #   判斷方式:如果日線最後一根的 close 幾乎等於盤中現價,
            #   那根日線就是「還在跑的這一盤」(close 會跟著現價動),不是已完成的結算。
            if abs(i_close - d_close) / d_close < 0.001:
                # 現價是可信的,但「上一個結算」拿不到 ——
                # yfinance 日線裡沒有 CME 的當日結算價(實測真值基準 7,351.25 兩根都不是)。
                # → prev 回 None,呼叫端不要給漲跌%。**寧可不給方向,也不能給反的**
                #   (盤前看期貨就是為了判斷開盤方向,方向錯比沒有更糟;
                #    專案本來就規定「有真實漲跌% 才計分」,沒有就不計分)。
                return (i_close, None, str(i_date), 'inprogress')
            return (i_close, d_close, str(i_date), 'intraday-same-day')
    # 沒有更新的盤中資料 → 退回日線兩根相比(等同舊行為,不會比現在更糟)
    if len(daily) >= 2:
        return (d_close, daily[-2][1], str(d_date), 'daily')
    return None


def _should_keep_old(new_val, new_date, old_val, old_date):
    """V71.5.1 「日期不可倒退」判斷:這次抓到的資料是不是比上次存的還舊?

    背景(2026-07-30 實測):既有的 last-good 只在新值是 None 時沿用舊值,
    擋不住 yfinance「成功回應但是舊的」——
      ・韓股:前一輪存 −5.98%(07/29 正確),04:42 那輪回 −10.84%(07/28)直接蓋掉
      ・美股三大期貨:07/28 收綠、07/30 清晨其實翻紅,方向整個反過來,
        而盤前看期貨就是為了判斷今天開盤方向,方向錯等於誤導
    所以只要「新資料日期 < 已存日期」就保留舊的。

    刻意保守 —— 以下情況都**不擋**(寧可放過也不要誤擋成永遠不更新):
      ・新值是 None(交給既有 last-good 機制處理)
      ・任一邊沒有日期(拿不到日期就無法比較)
      ・沒有舊值可留
      ・日期相同或更新(正常情況)
    """
    if new_val is None or not new_date or not old_date or old_val is None:
        return False
    return str(new_date) < str(old_date)


# 🌅 V79.5.2 「日期不可倒退」守門要有「上一份」可以比 —— 以前只讀本機 data/macro_risk.json,
#   而 macro_cron 是乾淨 checkout、不還原舊檔(main 分支的 data/*.json 在 .gitignore)
#   → `_prev_json` 永遠是 {} → 這道守門在雲端**從來沒有作用過**(test_yf_no_regress 只測了純函式)。
#   🚨 2026-10-22 實例:前一晚 23:17 那份日經 / 韓股 / 恆指是正確的 10/21,00:17 起倒退成 10/20,
#      早上 08:12 盤前體檢照樣拿 10/20 的亞股算分。
#   → 本機沒有(或讀不到)就讀已發佈的那份:gh-pages 優先(macro_cron 只推 gh-pages,它比 data 分支新),
#     再退 data 分支;兩個都讀不到 → 照舊跑(回 {}),⛔ 不擋採礦,並把原因印出來。
_PREV_MACRO_URLS = (
    ("gh-pages", "https://xin7355-collab.github.io/StockAI-DB/data/macro_risk.json"),
    ("data 分支", "https://raw.githubusercontent.com/xin7355-collab/StockAI-DB/data/data/macro_risk.json"),
)


def _load_prev_macro(local_path=None, getter=None, local=True):
    """回 (上一份 macro_risk dict, 從哪裡讀到的)。⛔ 永遠不丟例外。
    local=False → 不看本機、直接讀已發佈那份(V79.5.5 盤前紀錄用:daily_miner 本機那份是 data 分支的舊檔,沒有早上那筆)。"""
    p = Path(local_path) if local_path else OUTPUT_FILE
    why = []
    if not local:
        why.append("只讀已發佈那份")
    else:
        try:
            if p.exists():
                j = json.loads(p.read_text(encoding="utf-8")) or {}
                if isinstance(j, dict) and j:
                    return j, f"本機 {p.name}"
                why.append("本機檔是空的")
            else:
                why.append("本機沒有上一份")
        except Exception as e:
            why.append(f"本機檔讀不到({str(e)[:40]})")
    get = getter or (lambda u: http.get(u, timeout=12))
    for label, url in _PREV_MACRO_URLS:
        try:
            r = get(f"{url}?t={int(time.time())}")
            if getattr(r, "status_code", 0) == 200:
                j = r.json()
                if isinstance(j, dict) and j:
                    return j, f"線上 {label}(" + ";".join(why) + ")"
                why.append(f"{label} 內容是空的")
            else:
                why.append(f"{label} HTTP {getattr(r, 'status_code', '?')}")
        except Exception as e:
            why.append(f"{label} {str(e)[:60]}")
    return {}, "讀不到上一份 → 這一輪日期守門不作用(" + ";".join(why) + ")"


# 🏛️ 2026-11-25 美國關稅生效日 → 財經行事曆(tariff_watch.py 產的 data/tariff_watch.json → upcoming 的「生效」)
#   macro_cron 是乾淨 checkout(data/ 在 main 是 .gitignore)→ 本機沒有就讀已發佈的那份(同 _load_prev_macro 那一招)
_TARIFF_URLS = (
    ("gh-pages", "https://xin7355-collab.github.io/StockAI-DB/data/tariff_watch.json"),
    ("data 分支", "https://raw.githubusercontent.com/xin7355-collab/StockAI-DB/data/data/tariff_watch.json"),
)


def _tariff_upcoming(local_path=None, getter=None):
    """回 ([(生效日, 中文摘要)], 從哪裡讀到的)。⛔ 永遠不丟例外;讀不到 → ([], 原因)(行事曆照常,只是少這一種)。"""
    def _pick(j):
        return [(u.get("date"), u.get("zh") or "") for u in ((j or {}).get("upcoming") or [])
                if isinstance(u, dict) and u.get("what") == "生效" and u.get("date")]
    p = Path(local_path) if local_path else DATA_DIR / "tariff_watch.json"
    why = []
    try:
        if p.exists():
            return _pick(json.loads(p.read_text(encoding="utf-8"))), f"本機 {p.name}"
        why.append("本機沒有")
    except Exception as e:
        why.append(f"本機讀不到({str(e)[:40]})")
    get = getter or (lambda u: http.get(u, timeout=12))
    for label, url in _TARIFF_URLS:
        try:
            r = get(f"{url}?t={int(time.time())}")
            if getattr(r, "status_code", 0) == 200:
                return _pick(r.json()), f"線上 {label}"
            why.append(f"{label} HTTP {getattr(r, 'status_code', '?')}")
        except Exception as e:
            why.append(f"{label} {str(e)[:60]}")
    return [], "讀不到(" + ";".join(why) + ")"


# 🌅 V79.5.5 盤前體檢「早上那份」每天留一筆 → 產業作戰室「早上那份準不準」
#   ⭐ 為什麼這樣存(⛔ 不寫進 risk_history):risk_history 只有 daily_miner 晚上那輪會寫並部署(macro_cron 只推 macro_risk.json),
#     而且晚上那輪讀的「上一份」是 data 分支的舊檔,看不到早上那份;散戶 App 還有 3 處會下載 risk_history,撐大會拖慢 App。
#   → ① 平日台北 05:00~08:59 的每一輪把計分欄位存進 macro_risk.json 的 premkt_recent(同一天後一輪蓋前一輪 = 開盤前最後一輪為準,
#        也就是 09:00 時 App 顯示的那份);其他時間只沿用。每輪合併「本機上一份」與「已發佈那份」,所以晚上那輪讀得到早上寫的。
#     ② daily_miner 那輪(本機本來就有底層資料)把 premkt_recent 併進 data/premkt_log.json(留 400 天),跟著 git add -f data/ 部署。
#   ⛔ 只存產業作戰室 _premktScore 會讀的欄位 + 只列出來的亞股與日期(test_premkt_log ⑤ 跨檔抽 pro.html 原始碼比對)。
PREMKT_SNAP_KEYS = (
    "dji_chg_pct", "nasdaq_chg_pct", "sp500_chg_pct", "sox_chg_pct",
    "tsm_chg_pct", "asx_chg_pct", "umc_chg_pct", "tsm_date", "asx_date", "umc_date",
    "sp500_date", "nasdaq_date", "vix", "nq_fut_chg_pct", "ust10y_chg_pct", "taifex_tx_now",
    "fear_greed", "usdtwd_chg_pct", "usdtwd_chg_5d", "krw_chg_5d", "cny_chg_5d",
    "nikkei_chg_pct", "kospi_chg_pct", "hsi_chg_pct", "nikkei_date", "kospi_date", "hsi_date",
    "taiex_date", "fi_three_date",
    # 🕐 V82.4.2 盤中標記(_premktScore 看到就不算那一格;⛔ 沒存的話回頭看「早上那份」會把盤中價算進去)
    "dji_intraday", "nasdaq_intraday", "sp500_intraday", "sox_intraday",
    "tsm_intraday", "asx_intraday", "umc_intraday", "vix_intraday",
)
PREMKT_WIN = (5 * 60, 9 * 60)   # 台北 05:00~08:59:美股收盤之後、台股開盤之前
PREMKT_RECENT_N = 5             # macro_risk.json 裡只留最近 5 天(約 4KB;晚上那輪漏跑一兩天也補得回來)
PREMKT_LOG_N = 400
PREMKT_LOG_FILE = DATA_DIR / "premkt_log.json"


def _premkt_clean(v):
    """NaN / inf → None(dict 往下走;taifex_tx_now 是 dict)。⛔ 寫檔用 allow_nan=False,沒清會整份寫不出來。"""
    if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
        return None
    if isinstance(v, dict):
        return {k: _premkt_clean(x) for k, x in v.items()}
    return v


def _premkt_ok(e):
    return isinstance(e, dict) and isinstance(e.get("d"), str) and len(e["d"]) == 10 and isinstance(e.get("x"), dict)


def _premkt_pick(a, b):
    """同一天兩筆 → 留比較晚寫的(都是開盤前寫的,越晚越接近 09:00 App 顯示的那份)。"""
    if a is None:
        return b
    return b if str(b.get("at") or "") > str(a.get("at") or "") else a


def _premkt_recent_step(out, prevs, now_tw, writer=None):
    """回 (recent 清單, 這一輪做了什麼)。prevs = [本機上一份, 已發佈那份](dict,可為 {} / None)。
    平日 05:00~08:59 → 今天那一筆用這一輪的值蓋掉;其他時間只沿用上一份(⛔ 不寫新的)。
    🧊 V82.7.0 只有 macro_cron 那輪(環境變數 PREMKT_WRITER=1)寫:早上那筆之後要接 forecast_freeze 凍結的結論(out / radar),
       那一步只掛在 macro_cron;daily_miner 早上被 push 帶起來那輪寫的會是「沒有結論」的一筆、還會蓋掉已經凍結的那筆 → 它只沿用。
       同一天重寫 = 全新的一筆(⛔ 沿用舊的 out / radar:那是比較早那輪的資料算的)。"""
    if writer is None:
        writer = os.environ.get("PREMKT_WRITER") == "1"
    merged = {}
    for pj in prevs:
        for e in (pj or {}).get("premkt_recent") or []:
            if _premkt_ok(e):
                merged[e["d"]] = _premkt_pick(merged.get(e["d"]), e)
    did = "只沿用"
    mins = now_tw.hour * 60 + now_tw.minute
    if writer and now_tw.weekday() < 5 and PREMKT_WIN[0] <= mins < PREMKT_WIN[1]:
        today = now_tw.strftime("%Y-%m-%d")
        merged[today] = {"d": today, "at": now_tw.strftime("%H:%M"),
                         "x": {k: _premkt_clean(out.get(k)) for k in PREMKT_SNAP_KEYS}}
        did = f"寫入今天({now_tw.strftime('%H:%M')})"
    recent = [merged[d] for d in sorted(merged)][-PREMKT_RECENT_N:]
    return recent, did


def _premkt_prevs(prev_json, prev_src, loader=None):
    """要拿來合併的「上一份」們。本機那份不是已發佈那份(daily_miner:data 分支的舊檔)→ 另讀已發佈那份;
    已經是線上那份(macro_cron)→ ⛔ 不再多打一次網路。回 (清單, log 文字)。"""
    prevs = [prev_json or {}]
    if str(prev_src or "").startswith("線上"):
        return prevs, "上一份就是已發佈那份"
    pub, src = (loader or _load_prev_macro)(local=False)
    prevs.append(pub or {})
    return prevs, f"另讀已發佈那份:{src}"


def _premkt_attach(freeze_path, path=None):
    """🧊 V82.7.0 scripts/forecast_freeze.mjs 算好的 { d, at, out, radar } → 塞進 macro_risk.json premkt_recent 裡 d / at 都對得上的那一筆。
    入口 = scripts/premkt_attach.py(macro_cron「🧊 凍結」那一步;⛔ 需要金鑰,所以 ⛔ 經過這支的 __main__)。
    只認這一輪的標記 premkt_w(⛔ 塞進別天 / 別輪那筆);用 main() 同一套 json.dumps 參數重寫(數字格式不飄)。⛔ 永遠不丟例外;回 (成功與否, 訊息)。"""
    path = Path(path) if path else OUTPUT_FILE
    try:
        fz = json.loads(Path(freeze_path).read_text(encoding="utf-8"))
        doc = json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:
        return False, f"⚠️ 凍結結果或 macro_risk.json 讀不到(不影響推送):{str(e)[:80]}"
    w = doc.get("premkt_w") if isinstance(doc, dict) else None
    if not isinstance(fz, dict) or not isinstance(w, dict) or not fz.get("d") or (fz.get("d"), fz.get("at")) != (w.get("d"), w.get("at")):
        return False, "ℹ️ 凍結結果跟這一輪寫的那一筆對不上(日期 / 時間)→ 不塞"
    hit = None
    for e in doc.get("premkt_recent") or []:
        if _premkt_ok(e) and e["d"] == fz["d"] and e.get("at") == fz["at"]:
            hit = e
    if hit is None:
        return False, "ℹ️ premkt_recent 裡找不到這一輪那一筆 → 不塞"
    n = 0
    for k in ("out", "radar"):
        if isinstance(fz.get(k), dict):
            hit[k] = _premkt_clean(fz[k])
            n += 1
    if not n:
        return False, "ℹ️ 凍結結果是空的 → 不塞"
    try:
        path.write_text(json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    except Exception as e:
        return False, f"⚠️ 寫回失敗(不影響推送,macro_risk.json 沒動):{str(e)[:80]}"
    return True, f"✅ 凍結結論塞進 {fz['d']} {fz['at']} 那一筆({n} 段)"


def _premkt_log_merge(rows, recent, keep=PREMKT_LOG_N):
    """把 recent 併進 log;同一天留比較晚寫的(log 只收早上寫的那幾筆,晚上那輪不會產生新的)。回 (新 rows, 新增天數, 更新天數)。"""
    by = {}
    for e in rows or []:
        if _premkt_ok(e):
            by[e["d"]] = e
    add = upd = 0
    for e in recent or []:
        if not _premkt_ok(e):
            continue
        old = by.get(e["d"])
        if old is None:
            by[e["d"]] = e; add += 1
        elif _premkt_pick(old, e) is not old:
            by[e["d"]] = e; upd += 1
    return [by[d] for d in sorted(by)][-keep:], add, upd


def _premkt_log_write(recent, path=None, now_tw=None):
    """daily_miner 那輪呼叫:併進 data/premkt_log.json。⛔ 永遠不丟例外;回一行 log 文字。"""
    path = Path(path) if path else PREMKT_LOG_FILE
    try:
        old = {}
        if path.exists():
            try:
                old = json.loads(path.read_text(encoding="utf-8")) or {}
            except Exception as e:
                return f"⚠️ premkt_log 讀不到(⛔ 不覆蓋,留著下一輪再試):{str(e)[:60]}"
        rows, add, upd = _premkt_log_merge(old.get("rows") or [], recent)
        if not rows:
            return "ℹ️ premkt_log:還沒有任何一筆早上的紀錄(平日 05:00~08:59 的那一輪才會寫)"
        now_tw = now_tw or datetime.now(timezone(timedelta(hours=8)))
        doc = {
            "updated": now_tw.strftime("%Y-%m-%d %H:%M %z"),
            "note": "每天早上開盤前最後一輪採礦的盤前資料(台北 05:00~08:59);只給產業作戰室「早上那份準不準」用",
            "win": "05:00-08:59",
            "keys": list(PREMKT_SNAP_KEYS),
            "rows": rows,
        }
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
        return f"✅ premkt_log.json:{len(rows)} 天(新增 {add}、更新 {upd};最新 {rows[-1]['d']} {rows[-1].get('at')})"
    except Exception as e:
        return f"⚠️ premkt_log 寫入失敗(不影響其他):{str(e)[:80]}"


def _apply_big_player(out, key, key_alias, val, chg, err, _new_d, _prev_json, intraday=None):
    """V71.5.1 / V79.5.2 寫入一個全球指標,套「日期不可倒退」;回 True = 這次抓到的比上一份舊、保留上一份。
    🕐 V82.4.2 `intraday` = 這一格是美股盤中抓的(美東 'HH:MM')→ 寫 `{key}_intraday`;保留上一份時標記跟著那一份走。"""
    _old_d = _prev_json.get(f"{key}_date")
    _old_v = _prev_json.get(key_alias[key])
    out.pop(f"{key}_intraday", None)
    if _should_keep_old(val, _new_d, _old_v, _old_d):
        out[key_alias[key]]   = _old_v
        out[f"{key}_chg_pct"] = _prev_json.get(f"{key}_chg_pct")
        out[f"{key}_date"]    = _old_d
        out[f"{key}_error"]   = f"來源回舊資料({_new_d}),已保留 {_old_d} 的值"
        if _prev_json.get(f"{key}_intraday"):
            out[f"{key}_intraday"] = _prev_json[f"{key}_intraday"]
        return True
    out[key_alias[key]]      = val
    out[f"{key}_chg_pct"]    = chg
    out[f"{key}_error"]      = err
    if intraday and val is not None:
        out[f"{key}_intraday"] = intraday
    if _new_d:
        out[f"{key}_date"]   = _new_d
    elif _old_d and val is None:
        out[f"{key}_date"]   = _old_d
    return False


def _apply_fx(out, key, val, c1, c5, err, new_d, prev):
    """💱 V79.5.2 匯率也記日期 + 套「日期不可倒退」(以前沒有 `_date`,倒退了也看不出來)。回 True = 保留上一份。"""
    old_d, old_v = prev.get(f"{key}_date"), prev.get(key)
    if _should_keep_old(val, new_d, old_v, old_d):
        out[key], out[f"{key}_chg_pct"], out[f"{key}_chg_5d"] = old_v, prev.get(f"{key}_chg_pct"), prev.get(f"{key}_chg_5d")
        out[f"{key}_date"] = old_d
        out[f"{key}_error"] = f"來源回舊資料({new_d}),已保留 {old_d} 的值"
        return True
    out[key], out[f"{key}_chg_pct"], out[f"{key}_chg_5d"], out[f"{key}_error"] = val, c1, c5, err
    if new_d:
        out[f"{key}_date"] = new_d
    elif old_d and val is None:
        out[f"{key}_date"] = old_d
    return False


def _fetch_yf_close(ticker, name):
    """通用 yfinance 收盤 + 日漲幅%。
    🛡️ 根治日經/恆生「休市回 NaN → 一直 null」:用 dropna() 取「最後兩筆有效收盤」,
    而非固定 iloc[-1]/[-2](日股港股假日多,最後一格常是 NaN)。
    退階重試:5d 取不到 → 拉長 1mo 再試,涵蓋連假。含防 429:呼叫前小睡。"""
    import time
    _INTRADAY.pop(ticker, None)   # 🕐 V82.4.2 先清掉(這輪沒抓到 → ⛔ 留著上一次的盤中標記)
    last_err = f"{name} 重試後仍失敗"
    periods = ["5d", "1mo"]   # 退階:5 日不夠就拉 1 個月,確保連假後仍有 2 個有效交易日
    for attempt, period in enumerate(periods):
        try:
            time.sleep(0.4 if attempt == 0 else 1.0)
            import yfinance as yf
            hist = yf.Ticker(ticker).history(period=period, auto_adjust=False)
            if hist is None or hist.empty:
                last_err = f"{name} yfinance 回空(period={period})"
                continue
            # dropna 去掉休市/缺值列,取最後兩筆「真實有效」收盤
            closes = hist["Close"].dropna()
            if len(closes) < 2:
                last_err = f"{name} 有效收盤 <2 筆(period={period},疑長假/新上市)"
                continue
            last = float(closes.iloc[-1])
            prev = float(closes.iloc[-2])
            # 雙保險:dropna 後仍自比 NaN(極端髒資料),避免寫進 JSON 變字面 NaN
            if last != last or prev != prev:
                last_err = f"{name} Close 仍含 NaN(資料髒,period={period})"
                continue
            chg_pct = round((last - prev) / prev * 100, 2) if prev > 0 else 0
            # 🐛 V71.5.1 記下「這筆收盤是哪一天的」。
            #   為什麼:yfinance 實測會回落後一個交易日的資料,而且是「成功回應」——
            #   既有的 last-good 機制只擋 None,擋不住「成功但是舊的」,於是舊值會直接覆蓋新值。
            #   2026-07-30 實測:23:xx 那輪存進去的韓股是 −5.98%(07/29 正確值),
            #   04:42 那輪 yfinance 回 07/28 的 −10.84% 就把它蓋掉了 → 使用者看到的是前一天。
            #   美股期貨更嚴重:07/28 三大期貨收綠、07/30 清晨其實翻紅,方向剛好相反,
            #   而盤前看期貨就是為了判斷今天開盤方向。
            try:
                _YF_LAST_DATE[ticker] = str(closes.index[-1].date())
            except Exception:
                _YF_LAST_DATE.pop(ticker, None)
            # 🕐 V82.4.2 美股現貨指數在美股還在交易時,最後一根 = 今天到現在 → 標盤中 + error 寫「方向待確認」
            #   (data_audit 認得這幾個字 = 有交代的降級;值照給、App 只顯示、⛔ 當收盤算分)
            _ia = _LQ.us_cash_intraday(_YF_LAST_DATE.get(ticker)) if ticker in _US_CASH_YF else ''
            if _ia:
                _INTRADAY[ticker] = _ia
                # 🇺🇸 V83.0.7 夜盤 / 盤前那種(美東 09:30 前、或日期已經算下一個交易日)說清楚是哪一種
                if _LQ.us_phase_word(_ia) == '夜盤':
                    return round(last, 2), chg_pct, f"{name}:美東 {_ia} 抓的,是夜盤 / 盤前成交、還不是收盤(方向待確認)"
                return round(last, 2), chg_pct, f"{name}:美東 {_ia} 抓的,美股還沒收盤(盤中價,方向待確認)"
            return round(last, 2), chg_pct, None
        except Exception as e:
            last_err = str(e)[:100]
            continue
    return None, None, last_err


# ────────────────────────────────────────────────────────────
# 🏦 戰區一升級:FRED 央行貨幣供給(M1B / Fed 資產負債表)
# ────────────────────────────────────────────────────────────
def fetch_fred_series(series_id, days_back=400):
    """通用 FRED CSV fetcher,免費無 key。回傳 list of (date_str, value)。
    GH Actions IP 偶被 FRED 封,失敗即回空 list,不拋例外。
    """
    try:
        end = datetime.now(timezone.utc).date()
        start = end - timedelta(days=days_back)
        url = (f"https://fred.stlouisfed.org/graph/fredgraph.csv"
               f"?id={series_id}&cosd={start.isoformat()}&coed={end.isoformat()}")
        r = requests.get(url, timeout=15,
                         headers={"User-Agent": "Mozilla/5.0 (compatible; macro_miner)"})
        if r.status_code != 200:
            print(f"   ⚠️ FRED {series_id} HTTP {r.status_code}")
            return []
        lines = r.text.strip().split('\n')[1:]
        out = []
        for ln in lines:
            parts = ln.split(',')
            if len(parts) < 2:
                continue
            try:
                v = float(parts[1])
                out.append((parts[0], v))
            except ValueError:
                continue
        return out
    except Exception as e:
        print(f"   ⚠️ FRED {series_id} 失敗:{e}")
        return []


def fetch_m1b_and_fed_assets():
    """M1SL (M1 貨幣供給,月頻) YoY + WALCL (Fed 資產負債表,週頻) 13 週變化。
    M1B YoY 正常 1-3%;>5% 代表熱錢氾濫,易催生資產泡沫。
    Fed 資產 13 週變化:正=QE 放水(風險偏好升);負=QT 縮表(風險偏好降)。
    """
    out = {"m1b_yoy": None, "fed_assets_chg_pct": None}
    m1 = fetch_fred_series("M1SL", days_back=420)
    if len(m1) >= 13:
        try:
            latest_val = m1[-1][1]
            target_date = (datetime.fromisoformat(m1[-1][0]).date()
                           - timedelta(days=365))
            prior = min(m1, key=lambda x: abs(
                (datetime.fromisoformat(x[0]).date() - target_date).days))
            if prior[1] > 0:
                out["m1b_yoy"] = round((latest_val - prior[1]) / prior[1] * 100, 2)
                print(f"   · M1B YoY: {out['m1b_yoy']}%")
        except Exception as e:
            print(f"   ⚠️ M1B YoY 計算失敗: {e}")
    fed = fetch_fred_series("WALCL", days_back=120)
    if len(fed) >= 13:
        try:
            latest_val = fed[-1][1]
            prior = fed[-13][1]
            if prior > 0:
                out["fed_assets_chg_pct"] = round((latest_val - prior) / prior * 100, 2)
                print(f"   · Fed 資產 13 週變化: {out['fed_assets_chg_pct']}%")
        except Exception as e:
            print(f"   ⚠️ Fed 資產計算失敗: {e}")
    return out


# ── 🌪️ V69.7.8 台指選擇權 VIX(FinMind TaiwanOptionVix,Backer;台股自己的恐慌溫度計)──
def _classify_finmind_fail(tried):
    """把 FinMind 一整串嘗試紀錄壓成「一句看得懂的結論」+ 原文附在後面。

    為什麼要有(V71.6.2):V71.5.7 補上全 token 輪動後,`tw_vix_error` 變成 400 字的原始堆疊:
      tok1/TaiwanOptionVix:400/Token is illegal. | tok1/TaiwanOptionVIX:400/Token is illegal. |
      tok2/TaiwanOptionVix:400/Your level is register. Please update your user level. | …
    真正的關鍵訊息(**tok2 是有效的,但帳號等級是免費層**)夾在中間,一眼看不出來,
    很容易又被誤診成「資料集改名」或「程式沒輪動」而白改一輪程式。

    分三類,因為**處置方式完全不同**:
      ・`level`  金鑰有效但帳號等級不足 → 這是**帳號問題,改程式沒用**(要升級或換付費金鑰)
      ・`illegal` 金鑰無效/過期/貼錯 → 換金鑰
      ・其他     可能真的是資料集名稱或網路問題 → 才值得動程式
    ⛔ 安全:全程只出現「第幾把」,不含任何 token 值。
    """
    joined = ' | '.join(tried)
    lvl = sorted({t.split('/')[0] for t in tried if 'level is' in t or 'user level' in t})
    ill = sorted({t.split('/')[0] for t in tried if 'illegal' in t.lower()})
    head = []
    if lvl:
        head.append(f"{'/'.join(lvl)} 金鑰有效但帳號等級不足(免費層無此資料集)—— 需升級或改用付費金鑰,改程式無效")
    if ill:
        head.append(f"{'/'.join(ill)} 金鑰無效或已過期")
    if not head:
        head.append('全部候選資料集名稱都回空(可能改名或連線問題)')
    return ('；'.join(head) + ' ｜ 原文:' + joined)[:400]


def _taifex_list_endpoints(keyword=''):
    """列出 TAIFEX OpenAPI 目前有哪些端點(找不到正確名稱時,讓 log 自己說答案)。

    這支的用途是**診斷**:候選名稱全猜錯時,與其下一輪再猜,不如把官方的清單印出來。
    同專案 V71.3.4 的教訓(FinMind 根本沒有 TaiwanBrokerInfo 這個資料集)就是這樣解掉的。
    """
    import re as _re
    # 🐛 V71.8.0 實測(2026-08-01 gh-pages 的 tw_vix_error):所有候選端點都回「HTTP 200 但不是 JSON」,
    #    連 swagger.json 也一樣 → 期交所對未知路徑是回**網頁**而不是 404。
    #    所以只試 JSON 是問不出答案的,必須連**首頁 HTML** 一起掃、把 /v1/<名稱> 抓出來。
    #    (同 V71.3.4 解 FinMind 資料集名的做法:與其一輪一輪猜,不如讓官方自己說。)
    # 🐛 V71.8.1 上一版只掃 `TAIFEX_OPENAPI_BASE + idx`(也就是永遠帶著 /v1/),
    #    實測回報「官方端點清單也抓不到」——**端點索引在網站根目錄,不在 /v1/ 底下**。
    #    改成一組**絕對網址**,把根目錄與官網的 OpenAPI 說明頁都掃進來。
    CANDS = [
        'https://openapi.taifex.com.tw/',
        'https://openapi.taifex.com.tw/swagger/index.html',
        'https://openapi.taifex.com.tw/swagger/v1/swagger.json',
        TAIFEX_OPENAPI_BASE + 'swagger/v1/swagger.json',
        TAIFEX_OPENAPI_BASE + 'swagger.json',
        TAIFEX_OPENAPI_BASE,
    ]
    probe = []           # 每個網址的實測結果,失敗時一併回報(才知道是連不到還是格式不同)
    for idx in CANDS:
        try:
            r = http.get(idx, headers=_TAIFEX_OPENAPI_UA, timeout=20)
            probe.append(f"{idx.split('taifex.com.tw')[-1] or '/'}:{r.status_code}"
                         f"/{len(r.text or '')}b")
            if r.status_code != 200:
                continue
            names = []
            try:
                j = r.json()
                if isinstance(j, dict) and isinstance(j.get('paths'), dict):
                    names = [k.strip('/').split('/')[-1] for k in j['paths']]
                elif isinstance(j, list):
                    names = [str(x.get('name') or x.get('path') or x) for x in j if x]
            except ValueError:
                # 不是 JSON(網頁)→ 從 HTML 把端點名撈出來。
                # 兩種寫法都吃:`/v1/Name`(連結)與 `"Name"`(swagger UI 的設定區塊)。
                _t = r.text or ''
                names = sorted(set(_re.findall(r'/v1/([A-Za-z][A-Za-z0-9_]{3,})', _t)))
                if not names:
                    names = sorted(set(_re.findall(r'["\'>/]([A-Z][A-Za-z0-9_]{8,60})["\'<]', _t)))[:80]
            if names:
                hit = [n for n in names if keyword.lower() in n.lower()] if keyword else names
                print(f"  [TAIFEX OpenAPI] 端點清單 {len(names)} 個"
                      f"{f',含「{keyword}」的:{hit[:12]}' if keyword else f':{names[:20]}'}")
                return hit or names
        except Exception as e:
            probe.append(f"{idx.split('taifex.com.tw')[-1] or '/'}:{type(e).__name__}")
            print(f"  [TAIFEX OpenAPI] 端點清單 {idx or '(root)'} 失敗:{str(e)[:50]}")
    # ⭐ 一個都沒撈到時,把「每個網址各自回了什麼」帶出去 —— 不然下一輪還是只知道「抓不到」,
    #    分不出是連不到(0/例外)、被擋(403)、還是拿到網頁但格式不同(200 但沒 match)。
    globals()['_TAIFEX_PROBE'] = probe
    print(f"  [TAIFEX OpenAPI] 端點清單全失敗;各網址實測:{probe}")
    return []


def _fetch_tw_vix_taifex():
    """📊 V71.7.0 台指 VIX 改先問**期交所官方**(免費,不需要任何金鑰)。

    ⭐ 為什麼要有這條(使用者問「台指金鑰要付費嗎?」):
       走 FinMind 的話,`TaiwanOptionVix` 需要付費會員層級 —— 實測回
       「Your level is register. Please update your user level.」。
       但**台指選擇權波動率指數(台指 VIX)本來就是期交所自己公布的公開資料**,
       期交所 OpenAPI 不需要金鑰、也不需要付費。所以正解是換來源,不是花錢。

    回 (rows, err):rows 為 [{'date':'YYYY-MM-DD','vix':float}, ...](由舊到新)。
    ⚠️ 沙箱連不到 taifex,候選端點名稱是推測的 → 全失敗時會把官方端點清單印進 log,
       下一輪採礦就能直接看到正確名稱(同 V71.3.4 解 FinMind 資料集名的做法)。
    """
    CAND = [
        'TaiwanIndexOptionsVolatilityIndex',
        'OptionsVolatilityIndex',
        'TaiwanIndexOptionVolatilityIndex',
        'VolatilityIndex',
        'TaiwanVIX',
    ]
    data, diag = _taifex_openapi(CAND)
    if not data:
        # 猜不到 → 讓官方清單自己說話。⭐ 一定要寫進**回傳字串**(會進 macro_risk.json),
        #    只印在 workflow log 的話我下一輪還是看不到(log 要翻 job、而且會過期)。
        found = (_taifex_list_endpoints('vol') + _taifex_list_endpoints('vix')
                 + _taifex_list_endpoints('option'))
        if not found:
            found = _taifex_list_endpoints('')[:40]      # 全清單也好過沒有
        _probe = globals().get('_TAIFEX_PROBE') or '無'
        extra = (f";⭐官方端點清單:{sorted(set(found))[:24]}" if found
                 else f";(端點清單也抓不到,各網址實測:{_probe})")
        return None, f'TAIFEX:{diag[:120]}{extra}'
    rows = []
    for r0 in data:
        if not isinstance(r0, dict):
            continue
        dk, dv = _find_key(r0, ('Date', '日期'))
        vk, vv = _find_key(r0, ('VIX', 'Vix', '波動率', 'Volatility'))
        if dv is None or vv is None:
            continue
        try:
            v = float(str(vv).replace(',', '').strip())
        except (ValueError, TypeError):
            continue
        d = str(dv).strip().replace('/', '-')
        if len(d) == 8 and d.isdigit():          # 20260730 → 2026-07-30
            d = f'{d[:4]}-{d[4:6]}-{d[6:]}'
        if len(d) >= 10 and v > 0:
            rows.append({'date': d[:10], 'vix': v})
    if not rows:
        _k = list(data[0].keys()) if isinstance(data[0], dict) else None
        return None, f'TAIFEX:端點有回應但解不出日期/VIX 欄(keys={_k})'
    rows.sort(key=lambda x: x['date'])
    print(f"  [台指VIX] ✅ 期交所官方(免費)命中 {len(rows)} 列,最新 {rows[-1]['date']}={rows[-1]['vix']}")
    return rows, None


def fetch_tw_vix():
    """回 (最新 vix, 5日變化%, error)。

    來源優先序(V71.7.0 起):
      ① **期交所官方 OpenAPI** —— 免費、不需金鑰。台指 VIX 本來就是期交所公布的公開資料。
      ② FinMind —— 需付費會員層級(免費層回 "Your level is register"),只當備援。
    """
    # ① 先問期交所(免費)
    try:
        _rows, _terr = _fetch_tw_vix_taifex()
        if _rows:
            _by = {r['date']: r['vix'] for r in _rows}
            _ds = sorted(_by)
            _cur = _by[_ds[-1]]
            _base = _by[_ds[-6]] if len(_ds) >= 6 else _by[_ds[0]]
            _chg = round((_cur - _base) / _base * 100, 2) if _base else None
            return round(_cur, 2), _chg, None
    except Exception as _e:
        _terr = f'TAIFEX 例外:{type(_e).__name__}: {str(_e)[:60]}'
    print(f"  [台指VIX] 期交所那條沒拿到({_terr})→ 改試 FinMind(需付費層)")

    # ② 備援:FinMind(需付費會員層級)
    # 🚨 V73.2.7 實測抓到:金鑰**內部**會夾到空白(從 FinMind 網頁複製時把換行帶進來)。
    #   `.strip()` 只清頭尾 → 中間那個空格留著 → FinMind 回 `Token is illegal.`
    #   實測使用者 4 把有 3 把中招(原始 174/173/176 → 清完 173/172/175 字元)。
    #   ⛔ 一律用 `''.join(t.split())`(同 miner.py:118 / finmind_check.py),別再寫 `.strip()`。
    #   ⚠️ 這正是「台指 VIX 三把回 illegal」的真因 —— **不是金鑰過期,是被自己這邊弄壞的**。
    toks = [''.join(t.split()) for t in (os.getenv('FINMIND_TOKENS') or os.getenv('FINMIND_TOKEN') or '').split(',') if t.strip()]
    if not toks:
        return None, None, f'{_terr};FinMind 無 token'
    sd = (datetime.now(timezone.utc) - timedelta(days=20)).strftime('%Y-%m-%d')
    # 🐛 V71.5.0 之前這裡只記 `empty(status=400)`,把 FinMind 回的 msg 整個丟掉
    #   → 只知道「失敗」不知道「為什麼」,台指 VIX 從上線就是空的卻無從下手。
    #   FinMind 改資料集名稱是已知的踩雷模式(V71.3.4 的 TaiwanBrokerInfo →
    #   TaiwanSecuritiesTraderInfo 就是同一種),而名稱錯時它會在 msg 裡回 enum 清單。
    #   所以:① 依序試幾個候選名稱 ② 把每個名稱拿到的 msg 原文記下來,
    #   下一輪採礦的 tw_vix_error 就會直接告訴我們正確名稱是什麼。
    CANDIDATES = ['TaiwanOptionVix', 'TaiwanOptionVIX', 'TaiwanVIX', 'TaiwanFuturesVIX']
    tried = []
    try:
        rows, used = [], None
        # 🐛 V71.5.7 **每一把 token 都試**,不要只試 toks[0]。
        #   V71.5.3 補上 env 之後,錯誤訊息從 'no-token' 變成 'Token is illegal' ——
        #   代表 token 有傳進來但那一把不被接受。使用者的 FINMIND_TOKENS 是
        #   「付費 1 把 + 免費 3 把」逗號分隔,順序不保證付費的在第一個,
        #   而且其中可能有過期/貼錯的。只試第一把 → 一把壞掉整個功能就死。
        #   miner.py 早就在做 token 輪動(fm_paid_get / rotate_finmind_token),這裡補上同樣的做法。
        #   ⛔ 安全:只記「第幾把」,絕不把 token 值印進 log 或寫進 JSON。
        for _ti, _tok in enumerate(toks, 1):
            for _ds in CANDIDATES:
                try:
                    res = requests.get('https://api.finmindtrade.com/api/v4/data',
                                       params={'dataset': _ds, 'start_date': sd},
                                       headers={'Authorization': f'Bearer {_tok}'}, timeout=15)
                    j = res.json()
                except Exception as _e:
                    tried.append(f"tok{_ti}/{_ds}:{str(_e)[:30]}")
                    continue
                _rows = j.get('data') or []
                if _rows:
                    rows, used = _rows, f'{_ds}(第{_ti}把)'
                    print(f"  [台指VIX] dataset={_ds} 用第 {_ti} 把 token 命中 {len(_rows)} 筆")
                    break
                # 把原文 msg 留下來(這是唯一能告訴我們真因的線索)
                tried.append(f"tok{_ti}/{_ds}:{j.get('status')}/{str(j.get('msg') or '')[:60]}")
                print(f"  [台指VIX] dataset={_ds} 第 {_ti} 把 token 回空"
                      f" status={j.get('status')} msg={str(j.get('msg'))[:100]}")
            if rows:
                break
        if not rows:
            # 兩條路都掛 → 錯誤訊息要同時交代「免費那條為什麼沒拿到」與「付費那條為什麼不給」,
            #   否則使用者只會看到 FinMind 的等級問題,誤以為非付費不可(其實期交所是免費的)。
            return None, None, (f'免費源:{_terr}｜' + _classify_finmind_fail(tried))[:400]
        # 每日可能多筆(含 time)→ 取每日最後一筆,再取近 6 個交易日
        by_day = {}
        for r in rows:
            d = str(r.get('date') or '')[:10]
            try:
                v = float(r.get('vix'))
            except (TypeError, ValueError):
                continue
            if d:
                by_day[d] = v
        ds = sorted(by_day.keys())
        if not ds:
            return None, None, 'no-valid-rows'
        cur = by_day[ds[-1]]
        base = by_day[ds[-6]] if len(ds) >= 6 else by_day[ds[0]]
        chg5 = round((cur - base) / base * 100, 1) if base > 0 else None
        print(f"  [台指VIX] {ds[-1]} = {cur:.2f}(5 日 {chg5}%),來源 dataset={used}")
        return round(cur, 2), chg5, None
    except Exception as e:
        return None, None, str(e)[:80]


def fetch_gold():
    """🪙 黃金:有 Twelve Data 金鑰 → 現貨 XAU/USD(⚠️ 以前是 GC=F 期貨,差約 0.5%);沒金鑰 → 照舊 yfinance(⏸ 等使用者設 Secrets)。
    日期鍵照舊 'GC=F'(「日期不可倒退」守門)。"""
    st, got, note = _td_book()
    if st == 'nokey':
        return _fetch_yf_close("GC=F", "黃金")
    q = got.get('XAU/USD')
    if not q:
        _YF_LAST_DATE.pop('GC=F', None)
        return None, None, f'黃金:Twelve Data {note or "沒有 XAU/USD"}(下一輪再試)'
    _YF_LAST_DATE['GC=F'] = q['date']
    return round(q['close'], 2), q['chg'], None
def fetch_wti_oil():  return _fetch_yf_close("CL=F",     "WTI 原油")    # usd/barrel
def fetch_dxy():
    """💵 美元指數:有 Twelve Data 金鑰 → 用 ICE 公開公式拿 6 個匯率算(lib_quotes.dxy_from_fx;Twelve Data 免費方案沒有 DXY 本身);
    沒金鑰 → 照舊 yfinance。日期鍵照舊 'DX-Y.NYB'(6 個匯率裡最舊的那天)。"""
    st, got, note = _td_book()
    if st == 'nokey':
        return _fetch_yf_close("DX-Y.NYB", "美元指數")
    now, prev, chg = _LQ.dxy_from_fx(got)
    if now is None:
        _YF_LAST_DATE.pop('DX-Y.NYB', None)
        return None, None, f'美元指數:Twelve Data 匯率不齊({note or "少了某個匯率"})→ 不硬算'
    ds = [got[p]['date'] for p, _ in _LQ.DXY_W if got.get(p, {}).get('date')]
    _YF_LAST_DATE['DX-Y.NYB'] = min(ds) if ds else None
    return now, chg, None
def fetch_btc():
    """₿ 比特幣(D 方案):Coinbase → Kraken(交易所公開 API,免金鑰;⚠️ 是交易所報價不是「官方」)。
    UTC 日線(跟以前 Yahoo BTC-USD 同一個切法:最後一根 = 今天 UTC 還在跑的)。日期鍵照舊 'BTC-USD'。"""
    try:
        st, pts, src, note = _LQ.btc_daily(_q_gate())
    except Exception as e:
        st, pts, src, note = 'fail', None, '', f'例外 {type(e).__name__}'
    if st != 'ok':
        _YF_LAST_DATE.pop('BTC-USD', None)
        return None, None, f'比特幣:{note}(交易所 API 都沒回,下一輪再試)'
    v, chg, d = _LO.last_change(pts)
    _YF_LAST_DATE['BTC-USD'] = d
    return round(v, 2), chg, (note or None)
def fetch_vix():      return _fetch_cboe_close("^VIX",   "VIX 恐慌指數")   # 💱 Cboe(VIX 本來就是 Cboe 算的)
def fetch_nikkei():
    """🇯🇵 日經 225 → FRED NIKKEI225(官方;約美中 07:02 更新 → 台北 08:00 那輪有前一天收盤,跟以前 Yahoo 一樣新)。"""
    try:
        st, pts, why = _LO.fred_series(_off_gate(), 'NIKKEI225')
    except Exception as e:
        st, pts, why = 'fail', None, f'例外 {type(e).__name__}'
    if st != 'ok' or not pts or len(pts) < 2:
        _YF_LAST_DATE.pop('^N225', None)
        return None, None, f"日經 225:FRED {why or '沒有值'}(下一輪再試)"
    v, chg, d = _LO.last_change(pts)
    _YF_LAST_DATE['^N225'] = d
    return round(v, 2), chg, None
def fetch_hsi():      return _fetch_yf_close("^HSI",     "恆生指數")
def fetch_kospi():    return _fetch_yf_close("^KS11",    "韓股 KOSPI")
def fetch_jpy():      return _fetch_yf_close("JPY=X",    "日圓匯率")     # ⚠️ JPY=X = USD/JPY(每美元兌幾日圓);日圓升值=此值下跌
def fetch_sp500():    return _fetch_cboe_close("^GSPC",  "標普 500")    # 💱 Cboe _SPX(收盤跟 FRED 官方 SP500 一字不差)
def fetch_nasdaq():   return _fetch_yf_close("^IXIC",    "那斯達克")    # 🌎 美股科技指標(台積電/半導體連動)
# 💡 V58.7 補齊盤前體檢美股欄(原只在 miner.py 的 macro_cache,會 stale;放進 macro_risk 每 4hr cron 保新鮮)
def fetch_dji():      return _fetch_cboe_close("^DJI",   "道瓊")        # 💱 Cboe _DJX × 100(DJX = 道瓊 ÷ 100,同一個指數)
def fetch_sox():      return _fetch_yf_close("^SOX",     "費半")        # 半導體最連動台股
def fetch_tsm_adr():  return _fetch_cboe_close("TSM",    "台積電ADR")    # NYSE:TSM(💱 Cboe)
def fetch_asx_adr():  return _fetch_cboe_close("ASX",    "日月光ADR")    # NYSE:ASX(💱 Cboe)
def fetch_umc_adr():  return _fetch_cboe_close("UMC",    "聯電ADR")      # NYSE:UMC(💱 Cboe)
# 💡 V68.8.2 使用者要求:美股期貨(盤後即時風向,比昨收更即時)+ 美債 10 年殖利率(升=科技股壓力)
def fetch_es_fut():   return _fetch_yf_future("ES=F",    "標普500期貨")   # 🐛 V71.5.2 改抓盤中現價(日線=上一個結算,方向會相反)
def fetch_ym_fut():   return _fetch_yf_future("YM=F",    "道瓊期貨")     # 🐛 V71.5.2 同上
def fetch_nq_fut():   return _fetch_yf_future("NQ=F",    "那斯達克期貨")  # 🐛 V71.5.2 同上(半導體最連動)
def fetch_ust10y():
    """美債 10 年期殖利率 + 日漲跌%(盤前體檢 ust 那一項;簽章同 _fetch_yf_close → (值, 漲跌%, error))。
    🏛️ 官方(財政部 → FRED 備援;同一輪跟 fetch_us10y_yield 共用一次請求)。⛔ 不再用 yfinance ^TNX。
    漲跌% = (最新 − 前一個交易日) ÷ 前一個交易日 × 100(跟以前 ^TNX 同一個算法:4.90% → 5.00% = +2.04%)。
    資料日期記進 _YF_LAST_DATE[UST10Y_SRC] → 「日期不可倒退」守門照樣作用(備援 FRED 晚一天時不會蓋掉較新的)。"""
    st, pts, src, note = _LO.ust_series(_off_gate(), "10y")
    if st != "ok":
        _YF_LAST_DATE.pop(UST10Y_SRC, None)
        return None, None, _ust_err("美債 10 年期", st, note)
    val, chg, d = _LO.last_change(pts)
    _YF_LAST_DATE[UST10Y_SRC] = d
    err = note or None
    if chg is None:   # 只有一天的值(1 月初 / 剛恢復)→ ⛔ 硬算 0%;「不給漲跌」是 data_audit 認得的刻意降級
        err = ((err + " ・") if err else "") + "只拿到一天的殖利率,不給漲跌%"
    return round(val, 2), chg, err


# 📈 V79.5.9 加權指數日 K(data/^TWII.json)本機沒有就讀已發佈那份 —— 順逆價差與 60 日位階共用
#   🚨 macro_cron 是乾淨 checkout(main 的 data/*.json 在 .gitignore)→ 本機沒有 ^TWII.json:
#      ① 順逆價差的現貨退到 yfinance(實測落後一個交易日),而「把現貨對齊到期貨那天」要用的歷史是 0 天
#         → 10/23 早上 06:33 / 08:09 兩輪都是「期貨 10/22、現貨 10/21、歷史 0 天 → 不計價差」=
#            `taifex_backwardation` 整個白天都是 None(反攻雷達「價差翻正」、順逆價差判讀跟著空)
#      ② 加權 60 日位階(twii_pos,主力出貨指數 / 風險指數有在用)一律 yfinance → 同樣慢一天
#         (10/23 08:09 那份 twii_close 是 10/21 的 46,887.77,證交所 10/22 早就收 46,041.43)
#   → 本機沒有就讀 data 分支 raw → gh-pages(⛔ 跟 V79.5.2 _load_prev_macro / V79.5.4 _rh_from_local_or_published 同一招);
#     全部拿不到才退 yfinance,並印原因(⛔ 不可靜默,陷阱 #22)。
_TWII_PUB_URLS = (
    ("data 分支 raw", "https://raw.githubusercontent.com/xin7355-collab/StockAI-DB/data/data/%5ETWII.json"),
    ("gh-pages", "https://xin7355-collab.github.io/StockAI-DB/data/%5ETWII.json"),
)


def _twii_rows(get=None):
    """回 (rows, 從哪裡讀到的);rows = [{'date': 'YYYY-MM-DD', 'close': float}, …](由舊到新,只留收盤 > 0 的)。
    本機 data/^TWII.json → 已發佈的(data 分支 raw → gh-pages);全部拿不到回 ([], 原因)。⛔ 永遠不丟例外。
    `get` 可注入假的 http.get(測試用)。"""
    def _norm(raw):
        out = []
        for r in (raw if isinstance(raw, list) else []):
            r = r if isinstance(r, dict) else {}
            d = str(r.get('date') or '').replace('/', '-')[:10]
            try:
                c = float(r.get('close') or 0)
            except Exception:
                c = 0
            if len(d) == 10 and c > 0:
                out.append({'date': d, 'close': c})
        return out
    why = []
    try:
        _tf = DATA_DIR / '^TWII.json'
        if _tf.exists():
            rows = _norm(json.loads(_tf.read_text(encoding='utf-8')))
            if rows:
                return rows, '本機 ^TWII.json'
            why.append('本機檔是空的')
        else:
            why.append('本機沒有 ^TWII.json')
    except Exception as e:
        why.append(f'本機讀不到({str(e)[:40]})')
    get = get or (lambda u: http.get(u, timeout=15))
    for label, url in _TWII_PUB_URLS:
        try:
            r = get(f'{url}?t={int(time.time())}')
            if getattr(r, 'status_code', 0) == 200:
                rows = _norm(r.json())
                if rows:
                    return rows, f'線上 {label}(' + ';'.join(why) + ')'
                why.append(f'{label} 內容是空的')
            else:
                why.append(f"{label} HTTP {getattr(r, 'status_code', '?')}")
        except Exception as e:
            why.append(f'{label} {str(e)[:60]}')
    return [], ';'.join(why)


def fetch_twii_position():
    """V25.4 — 算 ^TWII 在過去 60 日的位置百分位(0=最低,100=最高)
    給 marketMakerIndex 判讀「真低檔護盤」vs「高檔買超警訊」用。
    返回 {price, pos_60d, hi_60d, lo_60d, date, src}, 失敗回 {}
    📈 V79.5.9 先用證交所收盤(_twii_rows:本機 → 已發佈那份,多帶 date / src)
    🏛️ 那兩份都不夠 → 直接問證交所 MI_5MINS_HIST 最近 4 個月(⛔ 不再退 yfinance:Yahoo 要冒充瀏覽器,而且實測落後一個交易日)
    """
    def _pos(rows, src):
        # 取最近 60 個交易日(若不足 60,用所有可用的);百分位 = 現價在 [lo, hi] 區間的位置(0-100)
        _cl = [r['close'] for r in rows[-60:]]
        current, hi, lo = _cl[-1], max(_cl), min(_cl)
        pos = round((current - lo) / (hi - lo) * 100, 1) if hi > lo else 50.0
        return {'price': round(current, 2), 'pos_60d': pos, 'hi_60d': round(hi, 2), 'lo_60d': round(lo, 2),
                'date': str(rows[-1]['date']).replace('/', '-'), 'src': src}
    try:
        _rows, _src = _twii_rows()
        if len(_rows) >= 30:
            return _pos(_rows, _src)
        print(f"   ⚠️ 加權 60 日位階:本機 / 已發佈的收盤不夠({len(_rows)} 天;{_src})→ 直接問證交所")
    except Exception as e:
        print(f"   ⚠️ 加權 60 日位階:讀本機 / 已發佈的收盤失敗({str(e)[:60]})→ 直接問證交所")
    try:
        st, rows, note = _LO.taiex_months(_off_gate(), _LO.recent_months(4))
        if st == 'ok' and len(rows) >= 30:
            return _pos(rows, '證交所 MI_5MINS_HIST' + (f'({note})' if note else ''))
        why = (f'只有 {len(rows)} 天' if st == 'ok' else ('證交所這幾個月沒有資料' if st == 'none' else '抓不到')) + (f':{note}' if note else '')
        print(f"   ⚠️ 加權 60 日位階這輪沒有:{why}")
        return {}
    except Exception as e:
        print(f"   ⚠️ fetch_twii_position 失敗:{e}")
        return {}


# ── 🏭 美股對標 9 細分板塊 ──
# V23.1 黃金比例混合對標(精進):每板塊「主對標」+「副對標(個股 1-2 檔)」加權平均
#   理由:單一 ETF 易被權重股稀釋(SMH 被台積電/輝達拉走情緒);加個股對標更精準抓族群資金流
#   結構:primary(權重)+ secondary[](權重),失敗 ticker 從加權池移除等比例放大
SECTOR_ETF_MAP = {
    'server': {
        'primary':   {'ticker': 'SMH',  'name': '美半導體',     'weight': 0.4},
        'secondary': [
            {'ticker': 'NVDA', 'name': '輝達(晶片供貨體感)',   'weight': 0.4},
            {'ticker': 'SMCI', 'name': '美超微(財報供應鏈指引)', 'weight': 0.2},
        ],
        'desc': 'AI 伺服器(SMH + NVDA + SMCI 黃金比例,廣達/緯創/鴻海主旋律)',
    },
    'power':     {
        'primary':   {'ticker': 'GRID', 'name': '美智慧電網', 'weight': 1.0},
        'secondary': [],
        'desc': '重電基建對標 (GEV/POWL/ETN)',
    },
    'packaging': {
        'primary':   {'ticker': 'SOXX', 'name': '半導體 SOXX',  'weight': 0.4},
        'secondary': [
            {'ticker': 'TSM',  'name': '台積電 ADR(資本支出)', 'weight': 0.4},
            {'ticker': 'ASML', 'name': '艾司摩爾(設備拉貨)',   'weight': 0.2},
        ],
        'desc': '先進封裝(SOXX + TSM + ASML 黃金比例,CoWoS 弘塑/辛耘/萬潤)',
    },
    'cpo': {
        # 🚨 V23.1 糾錯:原 IGV(科技軟體 ETF,微軟/Adobe)方向錯 → 換 MRVL + AVGO(硬體巨頭)
        'primary':   {'ticker': 'MRVL', 'name': '邁威爾(光通訊主導)', 'weight': 0.5},
        'secondary': [
            {'ticker': 'AVGO', 'name': '博通(光通訊主導)', 'weight': 0.5},
        ],
        'desc': 'CPO 光通訊(MRVL + AVGO,V23.1 糾正:原 IGV 軟體 ETF 對錯方向)',
    },
    'cooling':   {
        'primary':   {'ticker': 'XLI', 'name': '美工業', 'weight': 1.0},
        'secondary': [],
        'desc': '散熱液冷供應鏈對標 (VRT/TT)',
    },
    'robot': {
        'primary':   {'ticker': 'BOTZ', 'name': '美機器人 BOTZ', 'weight': 0.5},
        'secondary': [
            {'ticker': 'TSLA', 'name': '特斯拉(Optimus 人形機器人題材)', 'weight': 0.5},
        ],
        'desc': '機器人(BOTZ + TSLA Optimus 題材外溢,所羅門/台灣精銳)',
    },
    'finance':   {
        'primary':   {'ticker': 'XLF', 'name': '美金融', 'weight': 1.0},
        'secondary': [],
        'desc': '金融避風港對標 (JPM/BAC)',
    },
    'leo':       {
        'primary':   {'ticker': 'ITA', 'name': '美航太', 'weight': 1.0},
        'secondary': [],
        'desc': '低軌衛星 / 航太對標 (IRDM/RKLB)',
    },
    'dram': {
        'primary':   {'ticker': 'MU',  'name': '美光', 'weight': 0.4},
        'secondary': [
            {'ticker': '005930.KS', 'name': '三星(HBM 霸主之一)',   'weight': 0.3},
            {'ticker': '000660.KS', 'name': 'SK海力士(HBM 龍頭)', 'weight': 0.3},
        ],
        'desc': 'DRAM 記憶體(MU + 三星 + SK海力士;HBM 現貨報價待付費源)',
    },
    # 🆕 V69.5.0 新增熱門板塊(前端 _sectorStocks 對齊;台股特有族群用近似 proxy 對標)
    'defense': {
        'primary':   {'ticker': 'PPA', 'name': '美航太國防 ETF', 'weight': 1.0},
        'secondary': [],
        'desc': '軍工國防對標(PPA;台股 漢翔/雷虎/龍德造船)',
    },
    'wafer': {
        'primary':   {'ticker': 'SOXX', 'name': '半導體 SOXX', 'weight': 0.6},
        'secondary': [
            {'ticker': 'TSM', 'name': '台積電 ADR(晶圓需求)', 'weight': 0.4},
        ],
        'desc': '矽晶圓(SOXX+TSM 近似 proxy,無純美股晶圓 ETF;台股 環球晶/中美晶/合晶)',
    },
    'pcb': {
        'primary':   {'ticker': 'SOXX', 'name': '半導體 SOXX', 'weight': 1.0},
        'secondary': [],
        'desc': 'PCB/載板(SOXX 近似 proxy,載板隨半導體資本支出;台股 欣興/南電/景碩)',
    },
    'asic': {
        'primary':   {'ticker': 'AVGO', 'name': '博通(客製晶片)', 'weight': 0.6},
        'secondary': [
            {'ticker': 'MRVL', 'name': '邁威爾(客製晶片)', 'weight': 0.4},
        ],
        'desc': 'ASIC 矽智財(AVGO+MRVL 客製晶片需求;台股 世芯/創意/晶心科)',
    },
    'security': {
        'primary':   {'ticker': 'CIBR', 'name': '美網路資安 ETF', 'weight': 1.0},
        'secondary': [],
        'desc': '資安(CIBR;台股 安碁資訊/零壹/精誠)',
    },
}


def fetch_sector_etfs(prev=None, ref_date=None):
    """🏭 V23.1 黃金比例混合對標:每板塊主對標(ETF)+ 副對標(個股)加權平均。
    回傳 dict: {sector_key: {etf, name, desc, price, chg_pct, components, primary_only_chg}}
    - `etf/price` 維持向下相容(主對標 ticker / 主對標 price)
    - `chg_pct` 改為加權平均(成功抓到的 weight 等比例放大重分配)
    - `components[]` 列每個 ticker 的 price/chg/weight/ok/err/date 細項(前端 tooltip / AI prompt 用)
    - `primary_only_chg` 純主對標 chg(對比/debug 用)
    V21.7 原 fallback 機制保留:全部 ticker 都失敗才走 stale 上一份
    🛡️ 2026-12-18 兩件事(美股 23 小時交易那次一起查到的):
      ① `ref_date` = 這一輪美股指數(標普)那天:美國掛牌的成分日期比它舊 = Yahoo 美東 20:00~24:00 那幾小時回了前一天
         (12/10 台北 09:55 那輪輝達 / 台積電 ADR 用 12/08 那根、方向翻掉;12/16 兩輪用 12/14)→ 這一輪不算(⛔ 拿舊的跟新的平均)。
         指數不受那個毛病影響、跟著美國假日走 → 拿它當基準;韓股(.KS)不比。
      ② 上一份改由呼叫端傳 `prev`(上一份 macro_risk 的 sector_etfs)—— 以前讀 macro_cache.json,那份根本沒有 sector_etfs
         → 「全部失敗用上一份」從來沒作用過。"""
    print("🏭 採集美股對標 9 細分板塊(V23.1 黃金比例混合對標,主+副個股加權)…")
    prev_cache = prev if isinstance(prev, dict) else {}
    ref = str(ref_date or '')[:10]

    out = {}
    for key, meta in SECTOR_ETF_MAP.items():
        primary = meta['primary']
        secondary = meta.get('secondary') or []
        all_targets = [primary] + secondary
        components = []
        for t in all_targets:
            try:
                # 💱 美國上市的走 Cboe;⏸ 韓股兩檔(.KS)還在 yfinance(沒有免費合規來源,等使用者決定)
                _us = _is_us_listed(t['ticker'])
                price, chg, err = (_fetch_cboe_close if _us else _fetch_yf_close)(t['ticker'], t['name'])
                ok = (price is not None) and (chg is not None)
                d = str(_YF_LAST_DATE.get(t['ticker']) or '')[:10] if ok else ''
                if ok and _us and ref and d and d < ref:
                    # 🛡️ ① 比美股指數那天舊 = 來源回了前一天 → 這一輪不算(⛔ 拿舊的跟新的平均)
                    ok, err = False, f"來源回舊資料({d}),比美股指數那天({ref})舊 → 這一輪不算"
                components.append({
                    'ticker': t['ticker'], 'name': t['name'],
                    'price': price if ok else None, 'chg': chg if ok else None,
                    'weight': t['weight'], 'ok': ok,
                    'err': (err or '')[:60] if not ok else None,
                    'date': d or None,
                })
                if ok:
                    print(f"   · [{key:9s}] {t['ticker']:10s} {t['name']:20s} ${price} ({chg:+.2f}%) w={t['weight']}")
                else:
                    print(f"   · [{key:9s}] {t['ticker']:10s} 失敗 ({err or '?'}) w={t['weight']}")
            except Exception as e:
                components.append({
                    'ticker': t['ticker'], 'name': t['name'], 'price': None, 'chg': None,
                    'weight': t['weight'], 'ok': False, 'err': str(e)[:60],
                })
                print(f"   · [{key:9s}] {t['ticker']:10s} 例外 ({str(e)[:40]})")

        ok_comps = [c for c in components if c['ok']]
        if ok_comps:
            total_w = sum(c['weight'] for c in ok_comps)
            weighted_chg = sum(c['chg'] * c['weight'] for c in ok_comps) / total_w if total_w > 0 else None
            primary_price = components[0]['price']
            primary_only_chg = components[0]['chg']
            out[key] = {
                'etf': primary['ticker'],
                'name': primary['name'],
                'desc': meta['desc'],
                'price': primary_price,
                'chg_pct': round(weighted_chg, 2) if weighted_chg is not None else None,
                'components': components,
                'primary_only_chg': round(primary_only_chg, 2) if primary_only_chg is not None else None,
            }
            if len(ok_comps) < len(components):
                out[key]['partial'] = True
        else:
            # 全部 ticker 失敗 → fallback stale prev_cache,或 error
            prev_etf = prev_cache.get(key) or {}
            if prev_etf.get('price') is not None:
                _why = next((c['err'] for c in components if c.get('err')), None) or '全部 ticker 抓取失敗'
                out[key] = {**prev_etf, 'stale': True, 'last_error': _why}
            else:
                out[key] = {
                    'etf': primary['ticker'], 'name': primary['name'], 'desc': meta['desc'],
                    'price': None, 'chg_pct': None, 'components': components,
                    'error': '全部 ticker 抓取失敗',
                }
    return out


def apply_business_signal(out, bsi_light, bsi_score, bsi_month, bsi_err, prev_path=None, prev=None):
    """寫入 out["business_signal"]。抽成純函式是為了測得動(⛔ 不要再 inline 回 main())。

    🚨🚨 V74.5.6 這裡曾經讓 **整支 macro_miner 每天都在同一行崩掉**,而且 workflow 全綠:
      舊版守門寫 `if "business_signal" not in out:` —— ⛔ 但 `out` 一開始就有
      `"business_signal": None`(初始化那一大包),所以那個 if **永遠是 False**
      → 抓到燈號時不會被填進去 → 下一行 `out["business_signal"].get("stale")`
      對 None 呼叫 .get → `'NoneType' object has no attribute 'get'` → 頂層 except
      印一行就 `sys.exit(0)` → rc=0 → daily_miner 印 `✅ macro_miner.py`。
      ⭐ 觸發時間點:V73.3.9 加了 FinMind 備援之後,燈號**第一次抓得到**
      (在那之前永遠是 None,走 elif 分支所以碰不到那行)→ 修好一個東西反而引爆另一個。
    ⭐⭐ 通用鐵則:**`x in dict` 與「x 有沒有值」是兩件事** —— 只要那個 key 被預先
      初始化成 None,`not in` 就永遠擋不住。要判「有沒有值」一律用 `not out.get(k)`。
    ⚠️ 而且崩在這裡 = 後面的 ^TWII 位階 / 板塊 ETF / 台指期 / risk_history / 寫檔
      **全部沒跑** → macro_risk.json 整份停在最後一次成功的日期(實測停了 4 天)。
    """
    if not bsi_light:
        # V23.2 — 失敗時 stale fallback:讀上次 macro_risk.json 保留 light,加 stale=True 標示
        # 🌅 V79.6.4 `prev` = main() 已用 `_load_prev_macro()` 讀好的上一份(本機 → 已發佈)。
        #   ⛔ 以前只讀本機檔 → macro_cron 是乾淨 checkout、本機沒有 → 早上那幾輪把燈號洗成空的,
        #      要等晚上 daily_miner(有還原 data/)才補回(macro_miner 讀本機檔的第 4 次,同 V79.5.2 / V79.5.4 / V79.6.0)
        try:
            if not isinstance(prev, dict) or not prev:
                pp = Path(prev_path) if prev_path else (DATA_DIR / 'macro_risk.json')
                prev = (json.loads(pp.read_text(encoding='utf-8')) or {}) if pp.exists() else {}
            if isinstance(prev, dict) and prev:
                prev_bsi = (prev.get('business_signal') or {})
                if prev_bsi.get('light'):
                    out["business_signal"] = {
                        # 舊檔若是少連字號的鍵(FinMind 備援那版)→ 順手改成 App 認得的
                        "light":  re.sub(r'^yellow(?=red|blue)', 'yellow-', str(prev_bsi['light'])),
                        "score":  prev_bsi.get('score'),
                        "month":  prev_bsi.get('month'),
                        "source": "ndc-stale",
                        "stale":  True,
                        "last_error": bsi_err,
                    }
                    print(f"   ⚠️ 景氣燈號抓取失敗({bsi_err}),保留上次 {prev_bsi.get('month')}: {prev_bsi['light']}")
                    return out["business_signal"]
        except Exception as e:
            print(f"   ⚠️ stale fallback 讀檔失敗:{e}")
        out["business_signal"] = {
            "light": None, "score": None, "month": None,
            "source": "ndc", "error": bsi_err,
        }
        print(f"   → 失敗(前端 fallback 手動下拉):{bsi_err}")
        return out["business_signal"]

    out["business_signal"] = {
        "light":  bsi_light,
        "score":  bsi_score,
        "month":  bsi_month,
        "source": "ndc",
        "error":  bsi_err,
    }
    print(f"   → {bsi_month}: {bsi_light} ({bsi_score} 分)")
    return out["business_signal"]


def _bsi_light(score):
    """國發會分數 → App 認得的燈號鍵(全檔唯一一份)。
    ⛔ 以前三條來源各寫一份:FinMind 備援那份寫成 'yellowred' / 'yellowblue',
       App(index.html)認的是 'yellow-red' / 'yellow-blue' → 黃紅燈 / 黃藍燈那幾個月會顯示不出來。"""
    s = int(score)
    return ('blue' if s <= 16 else 'yellow-blue' if s <= 22 else 'green' if s <= 31
            else 'yellow-red' if s <= 37 else 'red')


# 🌡️ V79.6.4 政府資料開放平臺「景氣指標及燈號」(國發會,每月)—— 國發會網站是前端組出來的網頁(陷阱 #23)、
#   FinMind 那份是付費層(10/01 起拿不到)→ 第三條路。⛔ 下載網址不寫死(沙箱連不到平臺,寫死 = 猜):
#   每次先問平臺的資料集清單 API,用它列出的下載網址;解析不了就把「網址 + 欄位 + 最後一列」寫進 error
#   (同 `_taifex_list_endpoints` 的做法:讓官方自己說答案,下一輪照實際格式補)。
BSI_OPEN_DATASET = '6099'
_BSI_ZH = (('黃紅', 'yellow-red'), ('黃藍', 'yellow-blue'), ('紅', 'red'), ('綠', 'green'), ('藍', 'blue'))


def _bsi_month(v):
    """年月的各種寫法 → 'YYYY-MM';認不得回 None(⛔ 不猜)。民國年(3 位數)自動 +1911。"""
    t = str(v or '').strip()
    for pat, roc in ((r'^(\d{4})[-/.](\d{1,2})(?:\D|$)', 0), (r'^(\d{4})年\s*(\d{1,2})月?', 0), (r'^(\d{4})(\d{2})$', 0), (r'^(\d{4})(\d{2})\d{2}$', 0),
                     (r'^(\d{3})[-/.年]\s*(\d{1,2})(?:\D|$)', 1911), (r'^(\d{3})(\d{2})$', 1911), (r'^(\d{3})(\d{2})\d{2}$', 1911)):
        m = re.match(pat, t)
        if m:
            y, mo = int(m.group(1)) + roc, int(m.group(2))
            if 1990 <= y <= 2100 and 1 <= mo <= 12:
                return f'{y:04d}-{mo:02d}'
            return None
    return None


def _bsi_zh_light(v):
    t = str(v or '')
    for zh, key in _BSI_ZH:            # 先比「黃紅 / 黃藍」再比單色
        if zh in t:
            return key
    low = t.lower()
    for en, key in (('yellow-red', 'yellow-red'), ('yellow red', 'yellow-red'), ('yellow-blue', 'yellow-blue'),
                    ('yellow blue', 'yellow-blue'), ('red', 'red'), ('green', 'green'), ('blue', 'blue')):
        if en in low:
            return key
    return None


def _bsi_pick(header, rows, now=None):
    """表格 → (light, score, month, None);認不出來 → (None, None, None, 診斷)。
    ⛔ 欄位只認「名字」:分數欄要有「分」+「信號 / 對策 / 綜合判斷」(或英文 score + signal/monitor),
       ⛔ 不拿「數值落在 9~45」去猜(領先指標之類也會落在那裡)。有燈號欄就一定要跟分數對得上。"""
    H = [str(h or '').strip() for h in header]
    i_sc = i_li = i_dt = None
    for i, h in enumerate(H):
        lo = h.lower()
        if i_sc is None and (('分' in h and any(k in h for k in ('信號', '對策', '綜合判斷')))
                             or ('score' in lo and any(k in lo for k in ('signal', 'monitor')))):
            i_sc = i
    for i, h in enumerate(H):
        lo = h.lower()
        if i != i_sc and i_li is None and ('燈' in h or 'light' in lo):
            i_li = i
        if i_dt is None and any(k in h for k in ('日期', '年月', '月份', '期間', '時間')) or (i_dt is None and lo in ('date', 'month', 'time', 'period')):
            i_dt = i
    if i_dt is None and rows and _bsi_month(rows[0][0] if rows[0] else ''):
        i_dt = 0
    cols = f'欄位 {H[:8]}'
    if i_sc is None or i_dt is None:
        return (None, None, None, f'找不到{"分數" if i_sc is None else "年月"}欄({cols}・最後一列 {list(rows[-1])[:8] if rows else []})')
    best = None
    for r in rows:
        if len(r) <= max(i_sc, i_dt):
            continue
        mo = _bsi_month(r[i_dt])
        try:
            sc = int(round(float(str(r[i_sc]).strip())))
        except Exception:
            continue
        if not mo or not (9 <= sc <= 45):
            continue
        if best is None or mo > best[0]:
            best = (mo, sc, (r[i_li] if (i_li is not None and len(r) > i_li) else None))
    if best is None:
        return (None, None, None, f'沒有一列同時有年月與 9~45 分({cols}・最後一列 {list(rows[-1])[:8] if rows else []})')
    mo, sc, raw_li = best
    key = _bsi_light(sc)
    if raw_li not in (None, ''):
        got = _bsi_zh_light(raw_li)
        # 認得出顏色才比對(燈號欄若是代碼就只看分數 —— 分數才是官方主值,燈號是照區間換的)
        if got is not None and got != key:
            return (None, None, None, f'{mo} 燈號「{raw_li}」跟 {sc} 分對不起來(分數應該是 {key})→ ⛔ 不用')
    tw = now or datetime.now(timezone(timedelta(hours=8)))
    cur = f'{tw.year:04d}-{tw.month:02d}'
    y, m_ = tw.year, tw.month - 6
    while m_ <= 0:
        y, m_ = y - 1, m_ + 12
    if mo > cur or mo < f'{y:04d}-{m_:02d}':
        return (None, None, None, f'最新月份 {mo} 不合理(現在 {cur},只收最近半年)→ ⛔ 不用({cols})')
    return (key, sc, mo, None)


def _bsi_rows_from(content, fmt=''):
    """下載回來的 bytes → (header, rows);認不出來回 (None, 原因)。"""
    raw = content if isinstance(content, (bytes, bytearray)) else str(content or '').encode('utf-8')
    head = raw[:200].lstrip().lower()
    if head.startswith(b'<!doctype') or head.startswith(b'<html'):
        return None, '回的是網頁(HTML)'
    txt = None
    for enc in ('utf-8-sig', 'cp950', 'big5'):
        try:
            txt = raw.decode(enc)
            break
        except Exception:
            continue
    if txt is None:
        return None, '編碼認不出來'
    st = txt.lstrip()
    if 'json' in fmt.lower() or st[:1] in ('[', '{'):
        try:
            j = json.loads(st)
        except Exception as e:
            return None, f'JSON 解析失敗:{str(e)[:40]}'
        recs = j if isinstance(j, list) else next((v for v in (j.values() if isinstance(j, dict) else []) if isinstance(v, list)), [])
        recs = [r for r in recs if isinstance(r, dict)]
        if not recs:
            return None, 'JSON 裡沒有資料列'
        keys = list(recs[0].keys())
        return keys, [[r.get(k) for k in keys] for r in recs]
    import csv as _csv
    import io as _io
    rows = [r for r in _csv.reader(_io.StringIO(txt)) if any(str(c).strip() for c in r)]
    if len(rows) < 2:
        return None, f'CSV 只有 {len(rows)} 列'
    return rows[0], rows[1:]


def _bsi_from_open_data(get, now=None):
    """政府資料開放平臺 → (light, score, month, None) 或 (None, None, None, 診斷)。get(url) 回 requests 風格的回應。"""
    meta = f'https://data.gov.tw/api/v2/rest/dataset/{BSI_OPEN_DATASET}'
    try:
        r = get(meta)
    except Exception as e:
        return (None, None, None, f'開放資料 {BSI_OPEN_DATASET} 清單連不到:{type(e).__name__}')
    if getattr(r, 'status_code', 0) != 200:
        return (None, None, None, f'開放資料 {BSI_OPEN_DATASET} 清單 HTTP {getattr(r, "status_code", "?")}')
    try:
        j = json.loads(r.text)
    except Exception:
        return (None, None, None, f'開放資料 {BSI_OPEN_DATASET} 清單不是 JSON(開頭 {str(getattr(r, "text", ""))[:80]!r})')
    found = []                                   # (格式, 網址) —— 走過整份清單,⛔ 不假設欄位名

    def walk(o):
        if isinstance(o, dict):
            fm = next((str(v) for k, v in o.items() if 'format' in str(k).lower() and isinstance(v, str)), '')
            for k, v in o.items():
                if isinstance(v, str) and v.startswith('http') and 'url' in str(k).lower():
                    found.append((fm, v))
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
    walk(j)
    seen, urls = set(), []
    for fm, u in sorted(found, key=lambda x: (0 if 'csv' in x[0].lower() else 1 if 'json' in x[0].lower() else 2)):
        if u not in seen and 'data.gov.tw/dataset' not in u:
            seen.add(u)
            urls.append((fm, u))
    if not urls:
        return (None, None, None, f'開放資料 {BSI_OPEN_DATASET} 清單裡沒有下載網址(鍵 {list(j)[:6] if isinstance(j, dict) else type(j).__name__})')
    notes = []
    for fm, u in urls[:3]:
        if fm and not any(k in fm.lower() for k in ('csv', 'json')):
            notes.append(f'{fm} {u[:90]}(不是 CSV / JSON,跳過)')
            continue
        try:
            rr = get(u)
        except Exception as e:
            notes.append(f'{u[:90]} 連不到:{type(e).__name__}')
            continue
        if getattr(rr, 'status_code', 0) != 200:
            notes.append(f'{u[:90]} HTTP {getattr(rr, "status_code", "?")}')
            continue
        hdr, rows = _bsi_rows_from(getattr(rr, 'content', None) or getattr(rr, 'text', ''), fm)
        if hdr is None:
            notes.append(f'{u[:90]} {rows}')
            continue
        res = _bsi_pick(hdr, rows, now=now)
        if res[0]:
            return res
        notes.append(f'{u[:90]} {res[3]}')
    return (None, None, None, f'開放資料 {BSI_OPEN_DATASET}:' + ' ;'.join(notes)[:700])


def fetch_business_signal():
    """🌡️ 國發會景氣對策信號自動抓取。每月 27 號發布上個月燈號(略有延遲)。

    分數區間(國發會官方規則):
      9-16  → 🔵 藍燈(衰退)
      17-22 → 🔷 黃藍燈(趨弱)
      23-31 → 🟢 綠燈(穩定)
      32-37 → 🟡 黃紅燈(轉強)
      38-45 → 🔴 紅燈(過熱)

    回傳 (light_key, score, month_str, error) 例:('green', 27, '2026-05', None)
    失敗時 (None, None, None, '錯誤訊息') — 前端 fallback 到手動下拉。
    V23.2 — 3 次 retry 指數退避(1s/2s/4s)+ UA 加強(完整瀏覽器標頭) +
            外層 stale fallback 機制移到 main() 處理(讀上次 macro_risk.json)
    """
    import requests as _req
    import time as _time
    headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://index.ndc.gov.tw/n/zh_tw',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
        # 🐛 V79.5.4 ⛔ 不可宣告 br:runner 沒裝 brotli → 回應是壓縮過的亂碼,JSON 解析失敗、官方頁面端點列舉也撈不到(macro_risk 的 last_error 開頭是 \x1bjV…)
        'Accept-Encoding': 'gzip, deflate',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
    }
    # 國發會景氣指標查詢系統(JSON 直接抓分數時間序列)
    candidates = [
        'https://index.ndc.gov.tw/n/json/data/IDF06',
        'https://index.ndc.gov.tw/api/data/IDF06',
    ]
    last_err_box = {'val': None}

    def _one_attempt():
        """單次嘗試:走 2 個 URL,成功 return (light, score, month, None),失敗 return None"""
        for url in candidates:
            try:
                r = _req.get(url, headers=headers, timeout=15)
                if r.status_code != 200:
                    last_err_box['val'] = f"HTTP {r.status_code} ({url.split('/')[-1]})"
                    continue
                data = r.json()
                # NDC 回傳格式通常是 list:[{'date':'1140531','value':'23'}, ...] 也可能是 dict 包含 series
                items = data if isinstance(data, list) else (
                    data.get('data') or data.get('series') or data.get('result') or []
                )
                if not items:
                    last_err_box['val'] = "empty payload"
                    continue
                score, month = None, None
                for item in reversed(items if isinstance(items, list) else []):
                    if not isinstance(item, dict):
                        continue
                    v = item.get('value') or item.get('Value') or item.get('score')
                    d = item.get('date') or item.get('Date') or item.get('month')
                    if v is None or d is None:
                        continue
                    try:
                        s = int(float(str(v).strip()))
                        if 5 <= s <= 50:
                            score = s
                            ds = str(d).strip()
                            if len(ds) == 7 and ds.isdigit():
                                month = f"{int(ds[:3]) + 1911}-{ds[3:5]}"
                            elif len(ds) >= 7 and '-' in ds:
                                month = ds[:7]
                            else:
                                month = ds
                            break
                    except Exception:
                        continue
                if score is None:
                    last_err_box['val'] = "no valid score in payload"
                    continue
                return (_bsi_light(score), score, month, None)
            except Exception as e:
                # 🐛 V72.3.2 陷阱 #23:`Expecting value: line 1 column 1` = 拿到 **HTML** 去 parse JSON
                #   (站方對不存在的路徑回 HTTP 200 + 網頁,不回 404)。光記這句話查不出真因,
                #   所以把 content-type + 前 120 字一起記下來,寫進 macro_risk.json 才讀得到。
                msg = str(e)[:100]
                if 'Expecting value' in msg:
                    try:
                        ct = (r.headers.get('Content-Type') or '?')[:40]
                        body = (r.text or '')[:120].replace('\n', ' ')
                        msg = f"{msg} | 拿到的不是JSON(content-type={ct}) | 開頭={body}"
                    except Exception:
                        pass
                last_err_box['val'] = msg[:400]
                continue
        return None

    # V23.2 — 3 次 retry 指數退避(1s / 2s / 4s)
    for attempt in range(3):
        if attempt > 0:
            backoff = 2 ** (attempt - 1)
            print(f"   ⏳ 景氣燈號 retry #{attempt} 等 {backoff}s ...")
            _time.sleep(backoff)
        result = _one_attempt()
        if result is not None:
            return result
    # ⭐ 全部失敗 → 照 `_taifex_list_endpoints()`(陷阱 #23)的做法:**讓官方自己說端點叫什麼**。
    #   ⛔ 沙箱連不到 index.ndc.gov.tw,候選網址是猜的 → 猜錯時至少要把線索留下來,
    #      而且要寫進 JSON(只印在 log 沒用,job log 會過期、還會被 5,000 行上限擠掉)。
    err = last_err_box['val'] or 'all retries failed'
    try:
        import re as _re
        pr = _req.get('https://index.ndc.gov.tw/n/zh_tw', headers=headers, timeout=15)
        if pr.status_code == 200 and pr.text:
            paths = sorted(set(_re.findall(r'["\'](/(?:n/)?(?:json|api)/[\w/\-.]+)["\']', pr.text)))[:12]
            if paths:
                err = f"{err} || 官方頁面上找到的候選端點:{', '.join(paths)}"
            else:
                err = f"{err} || 官方頁面沒撈到 /json/ 或 /api/ 路徑(可能是前端動態組出來的)"
    except Exception as _pe:
        err = f"{err} || 端點列舉也失敗:{str(_pe)[:60]}"

    # 🆕 V79.6.4 政府資料開放平臺(國發會「景氣指標及燈號」,免費)—— 排在 FinMind(付費層)前面
    try:
        # ⚠️ 壓縮格式交給 requests 自己宣告(只宣告它解得開的;⛔ 手寫 br 那次就是亂碼)
        _od = _bsi_from_open_data(lambda u: _req.get(u, timeout=30, headers={
            'User-Agent': headers['User-Agent'], 'Accept': '*/*'}))
        if _od[0]:
            print(f"  🌡️ 景氣對策信號(政府開放資料 {BSI_OPEN_DATASET}):{_od[1]} 分 / {_od[0]} / {_od[2]}")
            return _od
        err = f"{err} || {_od[3]}"
        print(f"  ⚠️ 景氣燈號開放資料:{_od[3][:300]}")
    except Exception as _oe:
        err = f"{err} || 開放資料備援失敗:{type(_oe).__name__} {str(_oe)[:60]}"

    # 🆕 V73.3.9 FinMind 備援(`TaiwanBusinessIndicator`)
    #   🚨 這一格從 V72.3.2 起就是空的 —— 真因是陷阱 #23(NDC 對不存在的路徑回 HTTP 200 + HTML,
    #      拿去 parse JSON 就爆 `Expecting value: line 1 column 1`),而且錯誤被包在 dict 裡
    #      → 連資料體檢的 C 類都掃不到。改了幾輪端點都沒猜中。
    #   ⭐ FinMind 缺口探針實測:這個 dataset **免費層就拿得到**,2015 起 138 個月。
    #      → ⛔ 別再猜 NDC 的端點了,換來源就好(同 V71.7.0 台指 VIX 改走期交所那次)。
    #   ⛔ 欄位名**不猜**:找「數值落在 9~45」的那一欄當分數(國發會分數區間),
    #      找不到就把原始列寫進 error 讓它自己說(同陷阱 #23 的做法)。
    try:
        import urllib.parse as _up
        import urllib.request as _ur
        _toks = [''.join(t.split()) for t in (os.getenv('FINMIND_TOKENS') or '').split(',') if t.strip()]
        _rows = None
        for _i in range(max(1, len(_toks))):
            _q = {'dataset': 'TaiwanBusinessIndicator', 'start_date': '2023-01-01'}
            if _toks:
                _q['token'] = _toks[_i]
            try:
                with _ur.urlopen('https://api.finmindtrade.com/api/v4/data?' + _up.urlencode(_q), timeout=40) as _r:
                    _j = json.loads(_r.read().decode('utf-8'))
            except Exception:
                continue        # ⭐ V72.5.3:換下一把再試,⛔ 不可當成「沒資料」
            _rows = (_j or {}).get('data') or None
            if _rows:
                break
        if _rows:
            _rows.sort(key=lambda x: str(x.get('date') or ''))
            _last = _rows[-1]
            _score = None
            _col = None
            for _k, _v in _last.items():
                if isinstance(_v, (int, float)) and 9 <= float(_v) <= 45 and 'date' not in _k.lower():
                    _score, _col = int(round(float(_v))), _k
                    break
            if _score is not None:
                _light = _bsi_light(_score)     # ⛔ 以前這裡自己寫一份、少了連字號(App 認不得黃紅 / 黃藍)
                _m = str(_last.get('date') or '')[:7]
                print(f"  🌡️ 景氣對策信號(FinMind 備援):{_score} 分 / {_light} / {_m} ・欄位 `{_col}`")
                return (_light, _score, _m, None)
            # ⛔ 找不到分數欄 → 把實際欄位寫進 error,別只說「失敗」(否則下一個人只能繼續猜)
            err = f"{err} || FinMind 有 {len(_rows)} 列但找不到 9~45 的分數欄;實際欄位:{sorted(_last.keys())[:12]}"
        else:
            err = f"{err} || FinMind TaiwanBusinessIndicator 也回空(token {len(_toks)} 把全試過)"
    except Exception as _fe:
        err = f"{err} || FinMind 備援失敗:{str(_fe)[:80]}"

    return (None, None, None, err[:1500])      # V79.6.4 600 → 1500:開放資料那段診斷要看得到


def _yf_chg_3d(ticker, name):
    """🦅 獵鷹建倉分用:取 ticker 近 3 個交易日累積變動率%(避險煞車判斷)。
    回傳 float 或 None。dropna 取最後一筆 vs 倒數第 4 筆(=3 個交易日前)。"""
    import time
    for attempt in range(2):
        try:
            time.sleep(0.4 if attempt == 0 else 1.0)
            import yfinance as yf
            hist = yf.Ticker(ticker).history(period="1mo", auto_adjust=False)
            if hist is None or hist.empty:
                continue
            closes = hist["Close"].dropna()
            if len(closes) < 4:
                continue
            last, base = float(closes.iloc[-1]), float(closes.iloc[-4])
            if last != last or base != base or base <= 0:
                continue
            return round((last - base) / base * 100, 2)
        except Exception:
            continue
    return None


def _fetch_fx(ticker, name):
    """通用匯率抓取(USD/XXX)— 回 (匯率, 1日%, 5日%, err)。
    V57.9 供台幣/韓元/人民幣共用:值上升=該幣貶值;亞幣競貶=外資撤亞洲風向。"""
    try:
        import yfinance as yf
        hist = yf.Ticker(ticker).history(period="1mo", auto_adjust=False)
        if hist is None or hist.empty:
            return None, None, None, "yfinance 回空"
        closes = hist["Close"].dropna()
        if not len(closes):
            return None, None, None, "無有效收盤"
        last = float(closes.iloc[-1])
        # 💱 V79.5.2 記下這一筆是哪一天的(給「日期不可倒退」守門用)
        try:
            _YF_LAST_DATE[ticker] = str(closes.index[-1].date())
        except Exception:
            _YF_LAST_DATE.pop(ticker, None)
        chg1 = round((last / float(closes.iloc[-2]) - 1) * 100, 2) if len(closes) >= 2 and float(closes.iloc[-2]) > 0 else None
        chg5 = round((last / float(closes.iloc[-6]) - 1) * 100, 2) if len(closes) >= 6 and float(closes.iloc[-6]) > 0 else None
        return round(last, 3), chg1, chg5, None
    except Exception as e:
        print(f"  ⚠️ {name} 抓取失敗: {e}")
        return None, None, None, str(e)[:100]


def fetch_usdtwd():
    """新台幣匯率 USD/TWD — V57.8 加 1日/5日變化%(貶值=外資提款風向)"""
    return _fetch_fx("TWD=X", "USD/TWD")


def fetch_copper():
    """🟠 V82.2.9 銅價(COMEX 銅期貨 HG=F,美元 / 磅)→ (價, 1 日%, 5 日%, err)。
    週報「AI 伺服器材料鏈」那一段只描述(CCL / 銅箔的原料;⛔ 拿它算分數、⛔ 給方向)。
    走 _fetch_fx 同一套(1 個月日線 → 最後一根 vs 前一根 / 前 5 根);⚠️ 期貨日線最後一根在美股盤中 = 這一盤到現在(陷阱 #13),
    只拿來講「這週漲跌」,⛔ 當作今天的結算價。"""
    return _fetch_fx("HG=F", "銅價 HG=F")


def fetch_fear_greed():
    """CNN 恐懼與貪婪指數（0-100，需瀏覽器 UA 否則 418）"""
    try:
        url = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata"
        ua = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                            "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
              "Accept": "application/json"}
        r = http.get(url, headers=ua, timeout=10)
        if r.status_code != 200:
            return None, None, f"HTTP {r.status_code}"
        fg = (r.json() or {}).get("fear_and_greed") or {}
        score = fg.get("score")
        rating = fg.get("rating")
        if score is None:
            return None, None, "回應無 score"
        label_map = {"extreme fear": "極度恐懼", "fear": "恐懼", "neutral": "中性",
                     "greed": "貪婪", "extreme greed": "極度貪婪"}
        label = label_map.get((rating or "").lower(), rating or "")
        return round(float(score), 1), label, None
    except Exception as e:
        print(f"  ⚠️ 恐懼貪婪指數抓取失敗: {e}")
        return None, None, str(e)[:100]


def _taifex_oi_rows(commodity_id: str):
    """共用：抓 TAIFEX 三大法人某商品的未平倉 CSV（沿用 fetch_foreign_futures_net 的端點/編碼防呆）"""
    import csv
    import io
    url = "https://www.taifex.com.tw/cht/3/futContractsDateDown"
    payload = {"queryType": "1", "marketCode": "0", "dateaddcnt": "",
               "commodity_id": commodity_id,
               "queryDate": datetime.now().strftime("%Y/%m/%d")}
    r = http.post(url, data=payload, headers=HEADERS, timeout=10)
    if r.status_code != 200:
        return None, f"HTTP {r.status_code}"
    try:
        r.encoding = "big5"
        text = r.text
    except Exception:
        text = r.text
    rows = list(csv.reader(io.StringIO(text)))
    return (rows or None), (None if rows else "CSV 空白")


def fetch_retail_long_short():
    """散戶多空比 — 用小型臺指期(MTX) 三大法人淨未平倉推算
    散戶多空比 ≈ -(三大法人 MTX 淨未平倉口數) / 全市場 MTX 未平倉量 ×100%（⭐ 正值＝散戶淨多 —— 法人淨空時散戶就是淨多）
    🐛 V79.0.9 更正:舊註解寫「負值＝散戶偏多」是反的,害主力出貨指數與 Telegram 跟著寫反(前端唯一判斷點 _retailLsDir)
    ① 優先官方 OpenAPI JSON（schema 穩定）② 失敗退原 CSV 解析
    """
    # ── ① 官方 OpenAPI JSON ──
    data, err = _taifex_openapi(_TAIFEX_INST_ENDPOINTS)
    if data:
        # MTX 商品名為「小型臺指期貨」；加總三大法人淨未平倉
        net, ls_max, matched, seen = _taifex_sum_net_oi(
            data, lambda p: ("小型臺指" in p) or ("小型台指" in p), want_identity=None)
        if matched > 0 and ls_max > 0:
            retail_pct = round(-(net) / ls_max * 100, 1)
            print(f"  [散戶多空比 OpenAPI] inst_net={int(net)} 近似總OI={int(ls_max)} → {retail_pct}%")
            return retail_pct, None
        print(f"  [散戶多空比 OpenAPI] 未匹配；keys={list(data[0].keys())}；商品名={sorted(seen)[:20]}")
    else:
        print(f"  [散戶多空比 OpenAPI] 端點失敗：{err}")

    # ── ② 原 CSV 解析（保留為 fallback）──
    try:
        import re
        rows, err = _taifex_oi_rows("MTX")
        if not rows:
            return None, f"MTX OI 取得失敗：{err}"
        inst_net = 0
        total_oi = 0
        matched = 0
        # 診斷用：收集所有不重複的「商品名稱」欄，幫助找出真實 commodity 字串
        product_names = set()
        for row in rows[1:]:
            if len(row) < 8:
                continue
            joined = "".join(row[:4])
            # 收集所有非空商品名（前 4 欄拼起來）方便比對
            if joined.strip():
                product_names.add(joined[:30])
            if "小型臺指" not in joined and "MTX" not in joined.upper():
                continue
            ints = []
            for c in row:
                s = str(c).replace(",", "").strip()
                if re.fullmatch(r"-?\d+", s):
                    ints.append(int(s))
            if len(ints) < 6:
                continue
            # 慣例尾端欄：… 多方未平倉口, 多方未平倉額, 空方未平倉口, 空方未平倉額, 淨額未平倉口, 淨額未平倉額
            net_oi = ints[-2]
            long_oi = ints[-6]
            short_oi = ints[-4]
            inst_net += net_oi
            total_oi = max(total_oi, long_oi + short_oi)  # 任一法人 long+short 近似全市場上限，取最大較穩
            matched += 1
        if matched == 0 or total_oi <= 0:
            # 印出實際 TAIFEX CSV 看到的商品名稱，方便下次 grep 出真實字串
            print(f"  [散戶多空比] 全部不重複商品名（前 30 個）: {sorted(product_names)[:30]}")
            return None, "MTX 三大法人列未匹配或總 OI 為 0"
        # 全市場 MTX 未平倉量：三大法人 long 合計 + 散戶；此處用三大法人 long+short 總和近似分母
        retail_pct = round(-(inst_net) / total_oi * 100, 1)
        print(f"  [散戶多空比] inst_net={inst_net} 近似總OI={total_oi} → {retail_pct}%")
        return retail_pct, None
    except Exception as e:
        print(f"  ⚠️ 散戶多空比推算失敗: {e}")
        return None, str(e)[:100]


def fetch_taifex_tx_now():
    """🌃 V23.3 — 台指期 TX 近月實時點 + 日漲跌% — 給前端頂部 3 指數區顯示
    來源:① 💱 期交所行情網(官方行情系統;日盤時段問日盤、其他問盤後)→ ② V27.3 TAIFEX 官方 OpenAPI 近月收盤(前一個交易日日盤)
    回傳:{price, chg, est, error}(est=True 代表只有收盤價、無可靠漲跌方向 → 前端顯「估」)
    """
    # ① 💱 期交所行情網(官方行情系統,換掉 yfinance ^TXF=F —— 它要冒充瀏覽器,而且實測落後一個交易日)
    #   台北 08:45~15:00(週一~五)= 日盤時段 → 問日盤:13:45 前 sess 'live'(盤中)、之後 sess 'day'(今天的日盤收盤);
    #   其他時間 → 問盤後:sess 'night'(真的夜盤;早上 8 點就有凌晨 5 點剛收的那一盤,OpenAPI 要等下午)。
    #   🌙 V82.6.7 夜盤開始算分(以前標 score False 只顯示):EXP-20261123-03 用期交所 2017-05 起的盤後歷史回測
    #      (scripts/txnight_probe.mjs,2,288 天)→ App 那條夜盤規則算進盤前分數,猜開盤方向 78.2% → 79.8%、10 年每一年都比較準。
    #      App / pro 只有「這次開盤前那一盤、而且已經收了」才算(index `_premktNight`:date 晚於台股上一個交易日、
    #      最後成交在 04:55~06:00)→ 這裡一定要給 date(夜盤結束那天)與 time(最後成交),⛔ 拿掉(test_txnight ④)。
    _tw = datetime.now(timezone(timedelta(hours=8)))
    _hm = _tw.strftime('%H%M')
    _day_hours = _tw.weekday() < 5 and '0845' <= _hm < '1500'
    try:
        q, why = _LQ.taifex_mis(_q_gate(), '0' if _day_hours else '1')
    except Exception as e:
        q, why = None, f'例外 {type(e).__name__}'
    if q and _day_hours and q['date'] != _tw.date().isoformat():
        q, why = None, f"期交所行情網日盤停在 {q['date']}(今天 {_tw.date()} 還沒開盤 / 休市)"
    if q:
        sess = 'night' if not _day_hours else ('live' if _hm < '1345' else 'day')
        print(f"   ✅ 台指期 期交所行情網({'盤後' if sess == 'night' else '日盤'}・{q.get('contract') or '近月'})"
              f" {q['price']}({q['chg']:+.2f}%)・{q['date']} {q.get('time') or ''} → sess {sess}")
        return {"price": q['price'], "chg": q['chg'], "est": False, "date": q['date'], "time": q.get('time'),
                "src": f"期交所行情網({'盤後' if sess == 'night' else '日盤'})", "sess": sess, "error": None}
    print(f"   ⚠️ 台指期 期交所行情網拿不到:{why} → 改用 OpenAPI 前一個交易日日盤")
    # ② V27.3 — 行情網拿不到 → TAIFEX 官方 OpenAPI 近月收盤
    #   🐛 V79.9.8 OpenAPI 給的是**前一個交易日的日盤**(10/29 早上拿到的是 10/28 日盤 +2.47%,10/27 早上拿到 10/22 日盤),
    #     那一天的漲跌前一天收盤早就反映了 —— ⛔ 不是夜盤。以前標 date=None、前端當成「台指期夜盤」算進盤前分數
    #     (10/29 那天 +1.5 分、分析師那行寫「夜盤走強」= 講錯)。→ 一律標 sess='day' + 那一列自己的日期;
    #     前端只有 sess === 'night'(真的夜盤)才計分(index renderMarketBriefing / pro _premktScore 同一條,test_premkt_formula)。
    try:
        off, off_pct, off_d = _taifex_openapi_tx_close_change()
        if off and off > 0:
            if off_pct is not None:
                print(f"   ✅ 台指期 OpenAPI 收盤 {off}、漲跌 {off_pct}%(資料日 {off_d or '不明'},日盤 → 盤前只列出來不計分)")
                return {"price": round(float(off), 2), "chg": off_pct, "est": False,
                        "date": off_d, "src": "TAIFEX OpenAPI", "sess": "day", "error": None}
            print(f"   ✅ 台指期改用 TAIFEX 官方 OpenAPI 收盤:{off}(無漲跌欄,顯純價)")
            return {"price": round(float(off), 2), "chg": None, "est": True,
                    "date": off_d, "src": "TAIFEX OpenAPI", "sess": "day", "error": None}
    except Exception as e:
        return {"price": None, "chg": None, "est": False, "error": f"both failed: {str(e)[:60]}"}
    return {"price": None, "chg": None, "est": False, "error": "期交所行情網與 OpenAPI 都沒有台指期"}


def _taifex_openapi_tx_fut_close():
    """官方 OpenAPI『期貨每日交易行情』→ 取 TX 近月收盤（排除週契約；以未沖銷量最大者當近月）。
    回 float 收盤價；失敗回 None。"""
    data, err = _taifex_openapi(["DailyMarketReportFut", "DailyMarketReportFutures"])
    if not data:
        print(f"  [台指逆價差 OpenAPI] 期貨行情端點失敗：{err}")
        return None
    best_close, best_oi, best_date = None, -1.0, None
    seen = set()
    for row in data:
        if not isinstance(row, dict):
            continue
        # 契約欄：實測 OpenAPI key 為英文 'Contract'（值如 TX/MTX/TE…）
        _, contract = _find_key(row, ['Contract', '契約', '商品', 'Commodity'])
        cstr = str(contract).strip() if contract is not None else ""
        if cstr:
            seen.add(cstr[:12])
        # TX 精確比對（避免誤抓 MTX / 電子 / 金融）
        if cstr not in ("TX", "TXF", "臺股期貨"):
            continue
        # 到期月份欄：實測英文 'ContractMonth(Week)'，週契約含 'W'
        _, exp = _find_key(row, ['ContractMonth', '到期', '契約月', '月份', 'Delivery'])
        if exp is not None and ("週" in str(exp) or "W" in str(exp).upper()):
            continue  # 排除週期貨
        # 收盤：實測英文 'Last'(最後成交) / 'SettlementPrice'(結算)；'-' 會被 _row_pick 視為 None
        close = (_row_pick(row, 'Last') or _row_pick(row, '收盤')
                 or _row_pick(row, 'SettlementPrice') or _row_pick(row, '結算')
                 or _row_pick(row, '最後成交'))
        if close is None or close <= 0:
            continue
        oi = (_row_pick(row, 'OpenInterest') or _row_pick(row, '未沖銷')
              or _row_pick(row, '未平倉') or 0)
        if oi >= best_oi:
            best_oi, best_close = oi, close
            # 🐛 V71.8.0 也要記下「這筆期貨是哪一天的」——
            #   V71.4.9 加的「兩條腿必須同一天」守門只有 yfinance 那條腿會設 _LAST_TX_FUT_DATE,
            #   而 OpenAPI 才是**主要**來源 → 主線根本沒被守到,期貨/現貨差一天照算,
            #   算出離譜價差後又被下游的「離譜值守門」默默設成 None(而且不留原因)
            #   → 前端只看到「沒有資料」,完全查不出為什麼。
            _, _d = _find_key(row, ['Date', '日期', 'TradeDate'])
            if _d is not None:
                _ds = str(_d).strip().replace('/', '-')
                if len(_ds) == 8 and _ds.isdigit():
                    _ds = f"{_ds[:4]}-{_ds[4:6]}-{_ds[6:]}"
                if len(_ds) >= 10:
                    best_date = _ds[:10]
    if best_close is None:
        print(f"  [台指逆價差 OpenAPI] 未匹配 TX 列；keys={list(data[0].keys())}；契約={sorted(seen)[:20]}")
    elif best_date:
        globals()['_LAST_TX_FUT_DATE'] = best_date
        print(f"  [台指逆價差 OpenAPI] TX 近月收盤 {best_close}(資料日 {best_date})")
    return best_close


def _taifex_openapi_tx_close_change():
    """V54.x — 官方 OpenAPI『期貨每日交易行情』→ TX 近月 (收盤價, 漲跌%, 資料日)。失敗回 (None, None, None)。
    期交所行情網拿不到時的備援。漲跌%:① 直接的百分比欄(ChangePercent/%Change/漲跌幅) ② 漲跌價 ÷ 昨收(收盤−漲跌價)。
    🐛 V79.9.8 這份是**前一個交易日的日盤**(⛔ 不是夜盤)→ 一定回「資料日」,呼叫端標 sess='day'。"""
    data, err = _taifex_openapi(["DailyMarketReportFut", "DailyMarketReportFutures"])
    if not data:
        print(f"  [台指期 OpenAPI] 期貨行情端點失敗：{err}")
        return None, None, None

    def _numf(v):
        try:
            return float(str(v).replace(",", "").replace("%", "").replace("▲", "").replace("▼", "-").strip())
        except Exception:
            return None

    best_close, best_pct, best_oi, best_date = None, None, -1.0, None
    for row in data:
        if not isinstance(row, dict):
            continue
        _, contract = _find_key(row, ['Contract', '契約', '商品', 'Commodity'])
        cstr = str(contract).strip() if contract is not None else ""
        if cstr not in ("TX", "TXF", "臺股期貨"):
            continue
        _, exp = _find_key(row, ['ContractMonth', '到期', '契約月', '月份', 'Delivery'])
        if exp is not None and ("週" in str(exp) or "W" in str(exp).upper()):
            continue  # 排除週契約
        close = (_row_pick(row, 'Last') or _row_pick(row, '收盤')
                 or _row_pick(row, 'SettlementPrice') or _row_pick(row, '結算')
                 or _row_pick(row, '最後成交'))
        if close is None or close <= 0:
            continue
        # 漲跌%:先找現成百分比欄,沒有再用漲跌價 ÷ 昨收
        pct = None
        _, praw = _find_key(row, ['ChangePercent', '%Change', 'Change%', '漲跌百分比', '漲跌幅'])
        pv = _numf(praw) if praw is not None else None
        if pv is not None and -20 < pv < 20:
            pct = round(pv, 2)
        else:
            _, craw = _find_key(row, ['Change', '漲跌'])
            cv = _numf(craw) if craw is not None else None
            if cv is not None and (close - cv) > 0:
                pct = round(cv / (close - cv) * 100, 2)
        oi = (_row_pick(row, 'OpenInterest') or _row_pick(row, '未沖銷')
              or _row_pick(row, '未平倉') or 0)
        if oi >= best_oi:
            best_oi, best_close, best_pct = oi, close, pct
            best_date = _openapi_row_date(row)
    if best_close is None:
        print(f"  [台指期 OpenAPI] 未匹配 TX 列；keys={list(data[0].keys())}")
        return None, None, None
    return best_close, best_pct, best_date


def _openapi_row_date(row):
    """OpenAPI 一列的資料日(Date / 日期 / TradeDate;20261028 / 2026/10/28 → 2026-10-28)。讀不到回 None。
    跟 _taifex_openapi_tx_fut_close 同一套欄名(V71.8.0)。"""
    _, _d = _find_key(row, ['Date', '日期', 'TradeDate'])
    if _d is None:
        return None
    _ds = str(_d).strip().replace('/', '-')
    if len(_ds) == 8 and _ds.isdigit():
        _ds = f"{_ds[:4]}-{_ds[4:6]}-{_ds[6:]}"
    return _ds[:10] if len(_ds) >= 10 else None


# 📌 V71.1.6 副產物:fetch_taifex_backwardation 內部本來就抓了 ^TWII 現貨收盤,
#    順手存起來給 fi_ratio_alert_level 算「一口台指期的合約價值(指數×200)」用,
#    免得為了同一個數字再打一次 yfinance。
_LAST_TWII_SPOT = None
_LAST_TX_FUT_DATE = None   # V71.4.9 期貨那條腿的資料日期(判斷是否與現貨同一天)
_TAIFEX_PROBE = []         # V71.8.1 端點索引各網址的實測結果(全失敗時寫進 JSON 回報)
_LAST_BACK_LEGS = {}       # V71.8.0 價差的兩條腿(期貨收盤/日期、加權收盤/日期),供輸出與診斷

# 🛡️ V72.1.2 「守門否決就別沿用昨天」清單 —— 這些欄位是**當日快照**且有明確守門,
#   一旦 `{key}_error` 有值就代表「今天這個數字不可信」,⛔ 斷崖防護不可把舊值填回去
#   (否則會出現「error 說不算、值卻還在」的自相矛盾,而且是**昨天的數字配今天的日期**)。
#   ⚠️ 新增任何「有守門會把值設成 None」的當日快照欄位,記得加進來。
_NO_CARRY_ON_ERROR = {'taifex_backwardation', 'fi_complex_conclusion'}   # 🔁 V81.0.2 期現結論是當日快照,缺腿 / 跨日 ⛔ 沿用昨天那句


def fetch_taifex_backwardation():
    """台指逆價差 = 臺股期貨(TX)近月收盤 − 加權指數(^TWII)現貨收盤（負值＝逆價差）
    期貨收盤：① 官方 OpenAPI JSON ② TAIFEX HTML regex(💱 第二階段拿掉 yfinance ^TXF=F)
    """
    global _LAST_TWII_SPOT
    try:
        import re
        # 1) ^TWII 現貨收盤
        #   🐛 V71.4.9 改「本地 data/^TWII.json 優先」:那份是 miner.py 直接抓證交所的權威收盤,
        #      當天下午就有;yfinance 的 ^TWII 實測會落後一個交易日
        #      (2026-07-30 04:42 抓到的還是 07/28 的 41,603,而證交所 07/29 早就是 40,039)。
        #      落後的現貨配上落後的期貨,逆價差算出來「數字自洽但整組是昨天的」,
        #      前端又把它跟當天的指數並排 → 使用者讀到不存在的價差。yfinance 留作備援。
        spot, spot_date = None, None
        twii_by_date = {}   # ⭐ V73.7.8 日期 → 收盤;期貨天生落後 1 天,要拿**同一天**的現貨來配
        # 📈 V79.5.9 本機沒有 ^TWII.json(macro_cron 乾淨 checkout)就讀已發佈那份(見 _twii_rows 上面的說明)
        _rows, _src = _twii_rows()
        if _rows:
            twii_by_date = {r['date']: r['close'] for r in _rows}
            spot, spot_date = _rows[-1]['close'], _rows[-1]['date']
            print(f"  [台指逆價差] 現貨用證交所收盤 {spot:.0f}({spot_date}),歷史 {len(twii_by_date)} 天 ← {_src}")
        else:
            print(f"  [台指逆價差] ^TWII 本機與已發佈的都讀不到({_src})")
        # 💱 換掉 yfinance 第二階段:⛔ 再退 yfinance ^TWII(要冒充瀏覽器、實測落後一個交易日)—— 官方那份讀不到就誠實說
        if spot is None:
            return None, f"^TWII 本機與已發佈的都讀不到({_src}),這輪不算價差(下一輪採礦會補)"
        _LAST_TWII_SPOT = spot   # V71.1.6 給期現比用(合約價值=指數×200)
        # 2) 期貨收盤：① 官方 OpenAPI JSON ② TAIFEX HTML(💱 第二階段拿掉 yfinance ^TXF=F 那條)
        fut_close = _taifex_openapi_tx_fut_close()
        if fut_close is not None:
            print(f"  [台指逆價差] OpenAPI TX 近月收盤 = {fut_close}")
        if fut_close is None:
            url = "https://www.taifex.com.tw/cht/3/futDailyMarketReport"
            payload = {"queryType": "2", "marketCode": "0", "commodity_id": "TX",
                       "queryDate": datetime.now().strftime("%Y/%m/%d"), "MarketCode": "0",
                       "commodity_idt": "TX"}
            r = http.post(url, data=payload, headers=HEADERS, timeout=10)
            if r.status_code != 200:
                return None, f"TAIFEX HTTP {r.status_code}"
            html = r.text
            m = re.search(r"TX[^0-9]{0,40}?([1-2]\d{4})", html)
            if not m:
                return None, "TX 近月收盤未匹配（yfinance + TAIFEX 雙失敗）"
            fut_close = float(m.group(1))
        # 🐛 V71.4.9 兩條腿必須是同一天,否則算出來的價差是假的。
        #   實例:期貨 41,613(07/28 夜盤)− 現貨 40,039(07/29 收盤)= +1,574 點「正價差」,
        #   而真相是兩者相隔一個交易日。正逆價差是判讀外資空單真假的關鍵配套
        #   (空單大但正價差=避險;空單大又深逆價差=真的在殺),算錯會把避險誤判成看空。
        #   對不上日期就誠實回 None,讓前端顯「整備中」——不硬給一個看起來合理的假數字。
        fut_date = _LAST_TX_FUT_DATE
        # 🚨🚨 V73.7.8 真因不是 API 壞掉,是**配對方式錯了**(`scripts/taifex_probe.py` 實測):
        #   官方每日期貨行情要**收盤後**才更新 → 盤中跑一定落後 1 天(實測 08-20 11:05 拿到 08-19,正常);
        #   而現貨那條腿用的是 `^TWII.json` 的**最後一根**(當天下午就有)。
        #   → 兩邊天生對不上 → V71.4.9 的守門每次都擋掉 → 實測 36 天裡只有 18 天有值。
        # ⛔ **正解不是放寬守門**(差一天的價差是假的,V71.4.9 記過:
        #    期貨 41,613 配現貨 40,039 = +1,574 點的假正價差)。
        # ⭐ 正解是**把現貨對齊到期貨那一天** —— `^TWII.json` 有完整歷史,查得到那天的收盤。
        #    價差因此標成「那一天的價差」而不是「今天的」(`taiex_date` 會跟著變)。
        if fut_date and spot_date and fut_date != spot_date and fut_date in twii_by_date:
            spot = twii_by_date[fut_date]
            spot_date = fut_date
            print(f"  [台指逆價差] 🔄 現貨對齊到期貨那天 {fut_date}:收盤 {spot:.0f}")
        globals()['_LAST_BACK_LEGS'] = {
            'taifex_near': round(float(fut_close), 2), 'taifex_fut_date': fut_date,
            'taiex_close': round(float(spot), 2),      'taiex_date': spot_date,
        }
        if spot_date and fut_date and spot_date != fut_date:
            # 對齊失敗(期貨那天不在 ^TWII 歷史裡)→ 仍然誠實回 None,⛔ 不硬算
            msg = (f"期貨({fut_date})與現貨({spot_date})不同交易日,而且 ^TWII 歷史裡沒有 {fut_date}"
                   f"(共 {len(twii_by_date)} 天),不計價差")
            print(f"  [台指逆價差] ⏭️ {msg}")
            return None, msg
        back = round(fut_close - spot, 0)
        # 🔎 V71.8.0 把兩條腿存起來一起輸出:沒有這兩個數字,價差是空的時候永遠查不出原因
        globals()['_LAST_BACK_LEGS'] = {
            'taifex_near': round(float(fut_close), 2), 'taifex_fut_date': fut_date,
            'taiex_close': round(float(spot), 2),      'taiex_date': spot_date,
        }
        print(f"  [台指逆價差] 期貨{fut_close} − 現貨{spot:.0f} = {back:+.0f} 點"
              f"({spot_date or '日期未知'})")
        return back, None
    except Exception as e:
        print(f"  ⚠️ 台指逆價差抓取失敗: {e}")
        return None, str(e)[:100]


def fi_fut_state(net, hist_vals):
    """🏦 V79.3.5 外資台指期「相對自己」的狀態 —— 跟前端 `_fiFutState()` 同一條規則(⛔ 不用絕對口數):
    5 日增減 ≤ −8,000 → danger(急遽加空)/ ≥ +8,000 → good;近 20 筆區間位階 ≤15 → warn(空單近期最重)/ ≥85 → good;
    5 日 ≤ −3,000 → warn(空單增加中)/ ≥ +3,000 → good;其他 neutral;沒有歷史 → unknown。
    hist_vals:過去的淨口數(舊→新,⛔ 不含今天);net:今天。回 (level, chg5, pct)。"""
    vals = [float(v) for v in (hist_vals or []) if v is not None]
    if net is None:
        return 'unknown', None, None
    seq = vals + [float(net)]
    chg5 = seq[-1] - seq[-6] if len(seq) >= 6 else None
    win = seq[-20:]
    pct = None
    if len(win) >= 8 and max(win) > min(win):
        pct = (float(net) - min(win)) / (max(win) - min(win)) * 100
    if chg5 is None and pct is None:
        return 'unknown', None, None
    if chg5 is not None and chg5 <= -8000:
        return 'danger', chg5, pct
    if chg5 is not None and chg5 >= 8000:
        return 'good', chg5, pct
    if pct is not None and pct <= 15:
        return 'warn', chg5, pct
    if pct is not None and pct >= 85:
        return 'good', chg5, pct
    if chg5 is not None and chg5 <= -3000:
        return 'warn', chg5, pct
    if chg5 is not None and chg5 >= 3000:
        return 'good', chg5, pct
    return 'neutral', chg5, pct


def _rh_from_local_or_published(get=None):
    """🏦 V79.5.4 外資期貨「相對自己」的基準:本機 data/risk_history.json → 沒有就讀已發佈的(data 分支 raw → gh-pages)。
    回 list / dict;全部拿不到回 None 並印原因(⛔ 不可靜默,陷阱 #22)。`get` 可注入假的 http.get(測試用)。"""
    try:
        return json.loads((DATA_DIR / 'risk_history.json').read_text(encoding='utf-8'))
    except Exception as _e:
        why = [f"本機 {str(_e)[:40]}"]
    get = get or http.get
    for label, url in (("data 分支 raw", "https://raw.githubusercontent.com/xin7355-collab/StockAI-DB/data/data/risk_history.json"),
                       ("gh-pages", "https://xin7355-collab.github.io/StockAI-DB/data/risk_history.json")):
        try:
            r = get(url, timeout=12)
            if getattr(r, 'status_code', 0) == 200:
                j = r.json()
                rows = j if isinstance(j, list) else (j.get('data') or [])
                if rows:
                    print(f"   🏦 本機沒有 risk_history → 外資期貨基準改讀 {label}({len(rows)} 天)")
                    return j
                why.append(f"{label} 內容是空的")
            else:
                why.append(f"{label} HTTP {getattr(r, 'status_code', '?')}")
        except Exception as e:
            why.append(f"{label} {str(e)[:40]}")
    print(f"   ⚠️ risk_history 讀不到 → 外資期貨相對狀態待累積:{';'.join(why)}")
    return None


def judge_fi_complex(net_futures, net_spot, hist_vals=None):
    """
    外資期現一句話(只描述)。🔕 V79.3.5 改用**相對自己**判「期貨空單偏重」(⛔ 舊的「空單 > 30,000 口」
    在小台/微台上市後天天成立 —— 近一個月淨額都在 −75,000 以下,等於這三句輪流天天出現):
    - 期貨偏空(急遽加空 / 空單近期最重 / 空單增加中)且現貨買超 > 0 億   → 期現不同調(多半是避險)
    - 期貨偏空 且現貨賣超 > 100 億                                     → 期現同步偏空
    - 期貨偏空 且現貨 −100~0 億                                         → 期貨偏空、現貨持平
    - 沒有歷史可比 → 基準累積中;其他 → 中性
    ⛔ 只描述外資部位,不是賣出訊號(crash_warn_probe:沒有一種大盤警示能穩定預告大跌)
    """
    if net_futures is None or net_spot is None:
        return None   # 🔁 V81.0.2 缺一條腿 → 不給結論(原因寫在 fi_complex_error,見 _fi_complex_pick);⛔ 舊的佔位字串會被前端當成結論印出來
    level, _, _ = fi_fut_state(net_futures, hist_vals)
    if level == 'unknown':
        return "外資期貨基準累積中"
    heavy = level in ('danger', 'warn')
    if heavy and net_spot > 0:
        return "外資期現不同調：期貨偏空、現貨買超(多半是避險)"
    if heavy and net_spot < -100:
        return "外資期現同步偏空：期貨偏空、現貨也賣超"
    if heavy and -100 <= net_spot <= 0:
        return "外資期貨偏空、現貨持平"
    return "外資動向中性"


def _ymd(d):
    """'20261105' / '2026-11-05' / '2026/11/05' → '2026-11-05';讀不出來回 None。"""
    t = re.sub(r"[^0-9]", "", str(d or ""))
    return f"{t[:4]}-{t[4:6]}-{t[6:8]}" if len(t) >= 8 else None


def _futures_cache_fallback(get=None, local_path=None, today=None, max_age_days=7):
    """🏦 V81.0.2 外資台指期淨口數備援:TAIFEX 那條(fetch_foreign_futures_net)抓不到時,改讀每日採礦 miner.py
    抓好的 futures_cache.json(同一個 job 的本機檔 → 沒有就讀已發佈的 gh-pages)。
    背景:11/05~11/06 那幾輪 TAIFEX 回「表格結構未匹配」→ fi_futures_net 被斷崖防護一路沿用 11/04 的 −91,812,
          而 miner.py 同一天抓到 11/05 −95,651 → risk_history 的「5 日增減」用的是舊數字。
    ⛔ 日期超過 max_age_days 天不收(陷阱 #16:別拿舊快照當今天)。回 (net, 'YYYY-MM-DD', src, why)。"""
    why = []
    today = today or datetime.now(timezone(timedelta(hours=8))).date()

    def _take(j, src):
        if not isinstance(j, dict):
            why.append(f"{src} 不是物件")
            return None
        net, d = j.get("fi_net"), _ymd(j.get("date"))
        if not isinstance(net, (int, float)) or isinstance(net, bool) or d is None:
            why.append(f"{src} 欄位不齊")
            return None
        try:
            age = (today - datetime.strptime(d, "%Y-%m-%d").date()).days
        except Exception:
            why.append(f"{src} 日期讀不出來")
            return None
        if age < 0 or age > max_age_days:
            why.append(f"{src} 日期 {d} 不在 {max_age_days} 天內")
            return None
        return (int(net), d, src, None)

    lp = Path(local_path) if local_path else Path("futures_cache.json")
    try:
        r = _take(json.loads(lp.read_text(encoding="utf-8")), "本機 futures_cache.json")
        if r:
            return r
    except Exception as e:
        why.append(f"本機 {str(e)[:40]}")
    get = get or http.get
    try:
        res = get("https://xin7355-collab.github.io/StockAI-DB/futures_cache.json", timeout=12)
        if getattr(res, "status_code", 0) == 200:
            r = _take(res.json(), "gh-pages futures_cache.json")
            if r:
                return r
        else:
            why.append(f"gh-pages HTTP {getattr(res, 'status_code', '?')}")
    except Exception as e:
        why.append(f"gh-pages {str(e)[:40]}")
    return (None, None, None, ";".join(why) or "沒有備援")


def _fi_futures_pick(fetched, fallback):
    """🏦 V81.0.2 外資台指期淨口數要用哪一份(run() 只呼叫這一支)。
    fetched = fetch_foreign_futures_net() 的 (net, err);fallback = 沒抓到時才呼叫的備援(_futures_cache_fallback)。
    ・TAIFEX 抓到 → src='taifex'(那條沒有日期 → date=None)
    ・抓不到 → 讀 futures_cache.json(日期 7 天內);拿到就用,⛔ 不寫 error(值是可信的,來源寫在 src)
    ・兩邊都沒有 → None + error(斷崖防護照舊沿用昨天,_from_cache_yesterday 會標)"""
    fut, ferr = fetched
    out = {"fi_futures_net": None, "fi_futures_error": None, "fi_futures_src": None, "fi_futures_date": None}
    if fut is not None:
        out.update(fi_futures_net=fut, fi_futures_src="taifex")
        return out
    net, d, src, why = fallback()
    if net is not None:
        out.update(fi_futures_net=net, fi_futures_src=src, fi_futures_date=d)
        print(f"   🏦 TAIFEX 外資期貨沒抓到({ferr})→ 改用 {src}({d}):{net:,} 口")
    else:
        out["fi_futures_error"] = f"{ferr};備援也沒有:{why}" if ferr else why
    return out


def _fi_complex_pick(fut, fut_date, spot, spot_date, hist_vals):
    """🏦 V81.0.2 期現一句話(run() 只呼叫這一支)→ (結論, 原因)。
    缺一條腿 / 兩條腿日期對不上 → (None, 原因)(⛔ 不拿兩天的數字湊一句話,陷阱 #34);其他交給 judge_fi_complex。"""
    fd, sd = _ymd(fut_date), _ymd(spot_date)
    if fut is None or spot is None:
        miss = [n for n, v in (("外資期貨", fut), ("外資現貨", spot)) if v is None]
        return None, f"{'、'.join(miss)}這一輪沒抓到"
    if fd and sd and fd != sd:
        return None, f"外資期貨({fd[5:]})跟現貨({sd[5:]})不是同一天,不湊一句話"
    return judge_fi_complex(fut, spot, hist_vals), None



def backfill_margin_history(hist: list) -> int:
    """💰 V71.1.7 回補 risk_history 裡缺 margin_100m 的舊日期(使用者問:能不能先補前 6 天?)

    背景:V70.2.7 才開始把「全市場融資餘額」寫進每日快照,所以歷史只有最近幾天有值,
    前端「融資斷頭宣洩」要 5 日增減 → 得空等約 6 個交易日。
    但 TWSE 的 MI_MARGN **本來就吃 date 參數可查歷史**,沒有理由乾等 —— 直接回補。

    ・只補 margin_100m 為 None 的日期,已有值的不動(不重打、不覆寫)
    ・每檔之間 sleep 1.2s,對 TWSE 客氣一點(一次最多補 MAX_BACKFILL 天)
    ・任何一天失敗就跳過該天,不中斷整體(週末/休市本來就會回 stat != OK)
    回傳實際補上幾天。
    """
    MAX_BACKFILL = 30
    todo = [h for h in hist if isinstance(h, dict) and h.get('margin_100m') is None and h.get('date')]
    if not todo:
        return 0
    todo = todo[-MAX_BACKFILL:]
    print(f"\n💰 回補融資餘額歷史:{len(todo)} 天待補(TWSE MI_MARGN 支援指定日期查詢)")
    filled = 0
    for h in todo:
        d8 = str(h['date']).replace('-', '')
        if len(d8) != 8:
            continue
        try:
            url = f'https://www.twse.com.tw/exchangeReport/MI_MARGN?response=json&date={d8}&selectType=MS'
            j = http.get(url, headers=HEADERS, timeout=15).json()
            v = parse_twse_margin_ms(j)
            if v is not None:
                h['margin_100m'] = round(v, 2)
                filled += 1
        except Exception as e:
            print(f"   ⚠️ {d8} 回補失敗:{str(e)[:60]}")
        time.sleep(1.2)   # 對 TWSE 客氣
    print(f"   ✅ 融資歷史回補完成:{filled}/{len(todo)} 天")
    return filled

def fi_ratio_alert_level(fi_spot, fi_futures, twii_spot=None):
    """⚠️ 期現比警示:外資期貨淨額換算成「相當於幾億現貨」後,跟現貨買賣超比。

    fi_spot:外資現貨淨額(億)、fi_futures:外資台指期淨口數、twii_spot:加權指數點數
    比值 > 2.5 且期貨大空 → 主力先用期貨佈空,現貨恐跟跌(警戒)

    🐛 V71.1.6 修「期現比永遠顯示 0.0」:
       舊碼 `spot_equiv = abs(fi_spot * 1e8 / 50000)` 把一口台指期的合約價值當成 5 萬元,
       但台指期一口 = 指數 × 200 元(指數 43,000 時約 860 萬),**差了約 175 倍**
       → 分母被灌大 175 倍 → ratio 恆為 0.0x,顯示成 0.0,而且 ratio 那兩個分支永遠不會觸發
       (之所以還會亮警戒,是靠 OR 的「期貨淨額小於負三萬口」那條,等於比值本身完全沒作用;V79.3.5 已拿掉那條)。
       改用真實合約乘數;拿不到指數時退回近似值 43,000(寧可粗估也不要 175 倍的錯)。
    任一資料源缺值時回字串「⏳ 期現比待採」(而非 None),讓前端顯示提示而非空白。
    """
    # 任一缺值 → 不返回 None,改成提示字串(避免前端 fi_ratio_alert 顯示空白)
    if fi_spot is None and fi_futures is None:
        return "⏳ 期現比待採(現貨/期貨皆無資料)"
    if fi_spot is None:
        return "⏳ 期現比待採(外資現貨買賣超尚無資料)"
    if fi_futures is None:
        return "⏳ 期現比待採(外資台指期未平倉尚無資料)"
    if fi_spot == 0:
        return "✅ 期現比 — 外資現貨持平(無顯著買賣超)"
    # 億 → 元 → 除以「一口台指期的合約價值(指數 × 200)」= 約等量期貨口數
    _idx = twii_spot if (twii_spot and twii_spot > 1000) else 43000.0
    spot_equiv = abs(fi_spot * 1e8) / (_idx * 200.0)
    ratio = abs(fi_futures) / max(spot_equiv, 1)
    # 🔕 V79.3.5 拿掉 OR 的「期貨 < −30,000 口」—— 小台/微台上市後天天成立 → 這句「警戒」天天亮(比值本身反而沒作用);
    #   而且「現貨恐跟跌」是預告,沒驗過 → 只描述期貨空單相對現貨的輕重
    if ratio > 2.5 and fi_futures < 0:
        return f"⚠️ 期現比 {ratio:.1f} — 期貨空單比現貨賣超重很多(可能是避險,只描述)"
    elif ratio > 1.8 and fi_futures < 0:
        return f"🟡 期現比 {ratio:.1f} — 期貨空單稍重於現貨"
    return f"✅ 期現比 {ratio:.1f} — 期現差不多"


def main():
    print("📡 macro_miner 啟動 — 抓取總經三維風險指標")
    # 🌅 V79.5.5 有沒有底層資料(daily_miner 部署 job 先鋪 origin/data;macro_cron 是乾淨 checkout)→ 決定要不要寫 premkt_log
    _had_base = (DATA_DIR / "risk_history.json").exists() or PREMKT_LOG_FILE.exists()
    out = {
        "updated":     datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M %z"),
        "us10y_yield": None,
        "us10y_error": None,
        "fi_spot_net":     None,   # 億元
        # 📅 V71.6.1 外資現貨「當月累計」(億元)。單日看不出輕重,月累計才是市場常引用的水位
        "fi_spot_mtd":       None,
        "fi_spot_mtd_month": None,   # YYYYMM
        "fi_spot_mtd_days":  None,   # 逐日加總時的交易日數(月報路徑為 None)
        "fi_spot_mtd_src":   None,   # twse-month:* / twse-daily-sum
        "fi_spot_mtd_error": None,
        "fi_spot_date":    None,
        "fi_spot_error":   None,
        "fi_futures_net":  None,   # 口數（淨）
        "fi_futures_error":None,
        "fi_futures_src":  None,   # 🔁 V81.0.2 taifex / 本機 futures_cache.json / gh-pages futures_cache.json
        "fi_futures_date": None,   # 備援那條才有日期(TAIFEX 那條沒有)
        "fi_complex_conclusion": None,
        "fi_complex_error": None,  # 🔁 V81.0.2 結論給不出來的原因(⛔ 舊版寫「資料整編中」當成結論)
        # ── 頂部戰略指揮部新增六大宏觀指標 ──
        "us2y_yield":   None,
        "us2y_error":   None,
        "usdtwd":       None,
        "usdtwd_error": None,
        "usdtwd_chg_pct": None,   # 💱 V57.8 台幣 1 日變化%(正=貶值)
        "usdtwd_chg_5d":  None,   # 💱 V57.8 台幣 5 日變化%(正=連貶=外資提款風向)
        "krw": None, "krw_chg_pct": None, "krw_chg_5d": None, "krw_error": None,   # 💱 V57.9 韓元(亞幣競貶)
        "cny": None, "cny_chg_pct": None, "cny_chg_5d": None, "cny_error": None,   # 💱 V57.9 人民幣(中國資金外逃)
        "copper": None, "copper_chg_pct": None, "copper_chg_5d": None, "copper_error": None,   # 🟠 V82.2.9 銅價(週報材料鏈,只描述)
        "fear_greed":       None,
        "fear_greed_label": None,
        "fear_greed_error": None,
        "retail_ls_pct":   None,   # 散戶多空比 %（負值＝散戶偏多）
        "retail_ls_error": None,
        "taifex_backwardation":       None,   # 台指逆價差（點，負值＝逆價差）
        "taifex_backwardation_error": None,
        "taifex_near":      None,   # V71.8.0 價差的兩條腿(分開輸出才查得出為何是空的)
        "taifex_fut_date":  None,
        "taiex_close":      None,
        "taiex_date":       None,
        "m1b_pct":     None,                                 # 由 m1b_yoy 換算(FRED M1SL),null=待採
        "m1b_label":   "待採",
        "m1b_note":    "由 FRED M1SL 年增率換算流動性熱度;FRED 失敗時為 null",
        # ── 🌍 全球巨頭脈動(10 大國際指標,V21 加 SP500/NASDAQ)──
        "gold_usd":       None, "gold_chg_pct":   None, "gold_error":   None,
        "wti_oil":        None, "wti_chg_pct":    None, "wti_error":    None,
        "dxy":            None, "dxy_chg_pct":    None, "dxy_error":    None,
        "btc_usd":        None, "btc_chg_pct":    None, "btc_error":    None,
        "vix":            None, "vix_chg_pct":    None, "vix_error":    None,
        "nikkei":         None, "nikkei_chg_pct": None, "nikkei_error": None,
        "hsi":            None, "hsi_chg_pct":    None, "hsi_error":    None,
        "kospi":          None, "kospi_chg_pct":  None, "kospi_error":  None,
        "sp500":          None, "sp500_chg_pct":  None, "sp500_error":  None,
        "nasdaq":         None, "nasdaq_chg_pct": None, "nasdaq_error": None,
        # 💡 V58.7 盤前體檢美股欄(道瓊/費半/三大 ADR),放新鮮檔避免 macro_cache stale
        "dji":            None, "dji_chg_pct":    None, "dji_error":    None,
        "sox":            None, "sox_chg_pct":    None, "sox_error":    None,
        "tsm":            None, "tsm_chg_pct":    None, "tsm_error":    None,
        "asx":            None, "asx_chg_pct":    None, "asx_error":    None,
        "umc":            None, "umc_chg_pct":    None, "umc_error":    None,
        # 💡 V68.8.2 美股期貨(盤後即時)+ 美債 10Y 殖利率
        "es_fut":         None, "es_fut_chg_pct": None, "es_fut_error": None,
        "ym_fut":         None, "ym_fut_chg_pct": None, "ym_fut_error": None,
        "nq_fut":         None, "nq_fut_chg_pct": None, "nq_fut_error": None,
        "ust10y":         None, "ust10y_chg_pct": None, "ust10y_error": None,
        # ── 🌡️ 景氣對策信號(Q2 自動,前端 fallback 手動下拉)──
        "business_signal": None,    # {light, score, month, source, error}
        # ── 🏭 美股產業 ETF 板塊對應(Q3 板塊輪動配 ETF)──
        "sector_etfs":     None,    # {sector_key: {etf, name, desc, price, chg_pct}}
        # ── 📅 未來 14 日核彈事件(純演算法,主流程結尾計算填入)──
        "upcoming_macro_events": [],
        "macro_events_ai": None,   # 🤖 V70.3.0 Groq 行事曆解讀
    }

    print("─" * 50)
    print("[1/8] 抓取美債 10Y 殖利率(美國財政部 → FRED 備援)…")
    y10, y10err = fetch_us10y_yield()
    out["us10y_yield"], out["us10y_error"] = y10, y10err
    print(f"     → {y10}% （err={y10err}）" if y10 is not None else f"     → 失敗：{y10err}")

    print("[2/8] 抓取美債 2Y 殖利率(美國財政部 → FRED 備援)…")
    y2, y2err = fetch_us2y_yield()
    out["us2y_yield"], out["us2y_error"] = y2, y2err
    print(f"     → {y2}% （err={y2err}）")

    print("[3/8] 抓取 TWSE 外資現貨買賣超…")
    spot, sdate, serr = fetch_foreign_spot_net()
    out["fi_spot_net"], out["fi_spot_date"], out["fi_spot_error"] = spot, sdate, serr
    print(f"     → {spot} 億（{sdate}, err={serr}）")

    # 📅 V71.6.1 外資「當月累計」(向官方月報要,不自己加總每日快照 —— 快照會沿用前值造成重複計算)
    _mtd, _mym, _msrc, _mdays, _merr = fetch_foreign_month_net()
    out["fi_spot_mtd"], out["fi_spot_mtd_month"] = _mtd, _mym
    out["fi_spot_mtd_src"], out["fi_spot_mtd_days"], out["fi_spot_mtd_error"] = _msrc, _mdays, _merr
    print(f"     → {_mym} 月累計 {_mtd} 億（src={_msrc}, err={_merr}）")

    # 🌅 V36.8 — 三大法人(投信/自營商/合計)買賣超,供盤前大盤體檢
    inst3, idate, ierr = fetch_three_inst_net()
    out["fi_trust_net"]  = inst3.get("trust")
    out["fi_dealer_net"] = inst3.get("dealer")
    out["fi_total_net"]  = inst3.get("total")
    out["fi_three_date"], out["fi_three_error"] = idate, ierr

    print("[4/8] 抓取 TAIFEX 外資臺指期淨口數…")
    #   🔁 V81.0.2 TAIFEX 抓不到 → 改讀 miner.py 的 futures_cache.json(見 _fi_futures_pick)
    out.update(_fi_futures_pick(fetch_foreign_futures_net(), _futures_cache_fallback))
    fut, ferr = out["fi_futures_net"], out["fi_futures_error"]
    print(f"     → {fut} 口（來源={out['fi_futures_src']} 日期={out['fi_futures_date']} err={ferr}）")

    # 🌅 V79.5.2 上一份(給下面匯率 / 全球指標的「日期不可倒退」守門比較;本機沒有就讀已發佈那份)
    _prev_json, _prev_src = _load_prev_macro()
    print(f"  🛡️ 日期守門的上一份:{_prev_src}")

    print("[5/8] 抓取新台幣匯率 (USD/TWD)…")
    twd, twd1, twd5, twderr = fetch_usdtwd()
    if _apply_fx(out, "usdtwd", twd, twd1, twd5, twderr, _YF_LAST_DATE.get("TWD=X"), _prev_json):   # 💱 V57.8 貶值=外資提款風向
        print(f"     ⏭️ 台幣抓到 {_YF_LAST_DATE.get('TWD=X')} 的舊資料(已存 {_prev_json.get('usdtwd_date')})→ 保留上一份,不倒退")
    print(f"     → {out['usdtwd']}（1日 {out['usdtwd_chg_pct']}% / 5日 {out['usdtwd_chg_5d']}%, {out.get('usdtwd_date')}, err={out['usdtwd_error']}）")

    # 💱 V57.9 韓元/人民幣(亞幣競貶偵測:台幣+韓元 5 日同貶=外資撤亞洲)
    for _tk, _nm, _key in (("KRW=X", "USD/KRW 韓元", "krw"), ("CNY=X", "USD/CNY 人民幣", "cny")):
        _fx, _fx1, _fx5, _fxerr = _fetch_fx(_tk, _nm)
        if _apply_fx(out, _key, _fx, _fx1, _fx5, _fxerr, _YF_LAST_DATE.get(_tk), _prev_json):
            print(f"     ⏭️ {_nm} 抓到 {_YF_LAST_DATE.get(_tk)} 的舊資料(已存 {_prev_json.get(f'{_key}_date')})→ 保留上一份,不倒退")
        print(f"     → {_nm}: {out[_key]}（1日 {out[f'{_key}_chg_pct']}% / 5日 {out[f'{_key}_chg_5d']}%, {out.get(f'{_key}_date')}, err={out[f'{_key}_error']}）")

    # 🟠 V82.2.9 銅價(週報「AI 伺服器材料鏈」那一段;只描述)—— 同一套「日期不可倒退」守門
    cu, cu1, cu5, cuerr = fetch_copper()
    if _apply_fx(out, "copper", cu, cu1, cu5, cuerr, _YF_LAST_DATE.get("HG=F"), _prev_json):
        print(f"     ⏭️ 銅價抓到 {_YF_LAST_DATE.get('HG=F')} 的舊資料(已存 {_prev_json.get('copper_date')})→ 保留上一份,不倒退")
    print(f"     → 銅價 {out['copper']} 美元/磅(1日 {out['copper_chg_pct']}% / 5日 {out['copper_chg_5d']}%, {out.get('copper_date')}, err={out['copper_error']})")

    print("[6/8] 抓取 CNN 恐懼與貪婪指數…")
    fg, fglabel, fgerr = fetch_fear_greed()
    out["fear_greed"], out["fear_greed_label"], out["fear_greed_error"] = fg, fglabel, fgerr
    print(f"     → {fg}（{fglabel}, err={fgerr}）")

    print("[6b] 抓取台指選擇權 VIX(台股自己的恐慌溫度計,FinMind)…")
    twv, twv5, twverr = fetch_tw_vix()
    out["tw_vix"], out["tw_vix_chg_5d"], out["tw_vix_error"] = twv, twv5, twverr
    print(f"     → {twv}(5日 {twv5}%, err={twverr})")

    print("[7/8] 推算散戶多空比 (TAIFEX 小型臺指期)…")
    rls, rlserr = fetch_retail_long_short()
    out["retail_ls_pct"], out["retail_ls_error"] = rls, rlserr
    print(f"     → {rls}%（err={rlserr}）")

    print("[8/16] 抓取台指逆價差 (TX − ^TWII)…")
    back, backerr = fetch_taifex_backwardation()
    out["taifex_backwardation"], out["taifex_backwardation_error"] = back, backerr
    out.update(_LAST_BACK_LEGS or {'taifex_near': None, 'taifex_fut_date': None,
                                   'taiex_close': None, 'taiex_date': None})
    print(f"     → {back} 點（err={backerr}）")

    # ── 🌍 全球巨頭脈動(10 大國際指標,V21 加 SP500 + NASDAQ)──
    print("─" * 50)
    print("🌍 採集全球巨頭脈動(黃金/油/美元/BTC/VIX/日經/恆指/韓股/SP500/NASDAQ)")
    big_player_fns = [
        ("黃金",         "gold",   fetch_gold),
        ("WTI原油",       "wti",    fetch_wti_oil),
        ("美元指數DXY",    "dxy",    fetch_dxy),
        ("比特幣BTC",     "btc",    fetch_btc),
        ("VIX恐慌",       "vix",    fetch_vix),
        ("日經225",       "nikkei", fetch_nikkei),
        ("恆生指數",       "hsi",    fetch_hsi),
        ("韓股KOSPI",     "kospi",  fetch_kospi),
        ("標普500",      "sp500",  fetch_sp500),
        ("那斯達克",      "nasdaq", fetch_nasdaq),
        ("道瓊",         "dji",    fetch_dji),        # 💡 V58.7 盤前體檢美股欄補進新鮮檔
        ("費半",         "sox",    fetch_sox),
        ("台積電ADR",     "tsm",    fetch_tsm_adr),
        ("日月光ADR",     "asx",    fetch_asx_adr),
        ("聯電ADR",       "umc",    fetch_umc_adr),
        ("標普期貨",       "es_fut", fetch_es_fut),      # 💡 V68.8.2 美股期貨(盤後即時)
        ("道瓊期貨",       "ym_fut", fetch_ym_fut),
        ("那指期貨",       "nq_fut", fetch_nq_fut),
        ("美債10Y",       "ust10y", fetch_ust10y),      # 💡 V68.8.2 美債殖利率(🏛️ 官方:財政部 → FRED 備援)
    ]
    # V71.5.1 key → 來源鍵(給「日期不可倒退」守門查 _YF_LAST_DATE 用;
    #   必須與上方 big_player_fns 各 fetch_* 實際寫進 _YF_LAST_DATE 的鍵完全一致 —— yfinance 那幾格是 ticker,
    #   🏛️ ust10y 是官方來源鍵 UST10Y_SRC)
    _BIG_PLAYER_TICKERS = {
        "gold": "GC=F", "wti": "CL=F", "dxy": "DX-Y.NYB", "btc": "BTC-USD", "vix": "^VIX",
        "nikkei": "^N225", "hsi": "^HSI", "kospi": "^KS11", "sp500": "^GSPC", "nasdaq": "^IXIC",
        "dji": "^DJI", "sox": "^SOX", "tsm": "TSM", "asx": "ASX", "umc": "UMC",
        "es_fut": "ES=F", "ym_fut": "YM=F", "nq_fut": "NQ=F", "ust10y": UST10Y_SRC,
    }
    key_alias = {"gold": "gold_usd", "wti": "wti_oil", "dxy": "dxy",
                 "btc": "btc_usd", "vix": "vix", "nikkei": "nikkei",
                 "hsi": "hsi", "kospi": "kospi",
                 "sp500": "sp500", "nasdaq": "nasdaq",
                 "dji": "dji", "sox": "sox", "tsm": "tsm", "asx": "asx", "umc": "umc",
                 "es_fut": "es_fut", "ym_fut": "ym_fut", "nq_fut": "nq_fut", "ust10y": "ust10y"}
    # 🐛 V71.5.1「日期不可倒退」守門(anti-regression)
    #   既有的 last-good 只在新值是 None 時沿用舊值,擋不住「yfinance 成功回應但是舊的」。
    #   實測 2026-07-30:前一輪存的韓股 −5.98%(07/29 正確)被 04:42 那輪的 −10.84%(07/28)蓋掉;
    #   美股三大期貨更嚴重 —— 07/28 收綠、07/30 清晨其實翻紅,方向整個反過來,
    #   而盤前看期貨就是為了判斷今天開盤方向,方向錯等於誤導。
    #   守門邏輯:新資料的日期若「明確早於」上次存的日期 → 保留舊值,不覆蓋,並記進 *_error 說明。
    #   🌅 V79.5.2 上一份改在匯率之前用 `_load_prev_macro()` 讀好(本機沒有 → 讀已發佈那份)。
    #   ⛔ 別再只讀本機 data/macro_risk.json —— macro_cron 是乾淨 checkout,那樣這道守門在雲端永遠不作用。
    _ticker_of = {k: t for k, t in _BIG_PLAYER_TICKERS.items()}
    _stale_kept = []
    for i, (name, key, fn) in enumerate(big_player_fns, 9):
        print(f"[{i}] {name}…")
        val, chg, err = fn()
        _tk = _ticker_of.get(key)
        _new_d = _YF_LAST_DATE.get(_tk) if _tk else None
        if _apply_big_player(out, key, key_alias, val, chg, err, _new_d, _prev_json, _INTRADAY.get(_tk) if _tk else None):
            # 這次抓到的比上次存的還舊 → 不覆蓋
            _old_d = _prev_json.get(f"{key}_date")
            _stale_kept.append(f"{name}({_new_d}<{_old_d})")
            print(f"     ⏭️ 抓到 {_new_d} 的舊資料(已存 {_old_d})→ 保留舊值 {_prev_json.get(key_alias[key])},不倒退")
            continue
        if val is not None:
            sign = "+" if (chg or 0) > 0 else ""
            print(f"     → {val} ({sign}{chg}%){f' [{_new_d}]' if _new_d else ''}")
        else:
            print(f"     → 失敗:{err}")
    if _stale_kept:
        print(f"  🛡️ 擋掉 {len(_stale_kept)} 個「成功但過期」的覆蓋:{', '.join(_stale_kept)}")

    # ── 🌡️ 國發會景氣對策信號(Q2 自動抓取,每月 27 號發布)──
    print("─" * 50)
    print("🌡️ 抓取國發會景氣對策信號(每月 27 號發布上月燈號)…")
    bsi_light, bsi_score, bsi_month, bsi_err = fetch_business_signal()
    apply_business_signal(out, bsi_light, bsi_score, bsi_month, bsi_err, prev=_prev_json)

    # V25.4 — ^TWII 60 日百分位(給主力護盤判讀真低/高檔用)
    print("📊 採集 ^TWII 60 日位置百分位…")
    twii_pos_data = fetch_twii_position()
    if twii_pos_data:
        out['twii_pos'] = twii_pos_data['pos_60d']
        out['twii_pos_detail'] = twii_pos_data
        print(f"   → ^TWII ${twii_pos_data['price']} = 過去 60 日 {twii_pos_data['pos_60d']}% 分位 (lo:{twii_pos_data['lo_60d']} / hi:{twii_pos_data['hi_60d']})")
    else:
        print("   → ^TWII 百分位抓取失敗")

    # ── 🏭 美股產業 ETF 板塊對應(Q3 板塊輪動配 ETF)──
    print("─" * 50)
    # 🛡️ 2026-12-18 傳上一份(macro_risk 的 sector_etfs)與這一輪美股指數那天(成分比它舊 = 來源回前一天 → 不算)
    out["sector_etfs"] = fetch_sector_etfs((_prev_json or {}).get('sector_etfs'),
                                           out.get('sp500_date') or out.get('nasdaq_date'))

    # ── 🌃 V23.3 — 台指期實時點(給前端頂部 3 指數區顯示) ──
    print("─" * 50)
    print("🌃 抓取台指期 TX 近月(期交所行情網 → OpenAPI)…")
    tx_now = fetch_taifex_tx_now()
    # 🐛 V71.5.1 台指期同樣套「日期不可倒退」:實測 07/30 清晨抓到的是 07/28 的 41,613,
    #   而真值是 39,645(對加權 40,039 是逆價差 −394)。差 1,968 點、而且正逆價差方向相反 ——
    #   正逆價差是判讀外資空單「真看空 vs 只是避險」的關鍵,不能讓舊值蓋掉新值。
    try:
        _pt = (_prev_json or {}).get('taifex_tx_now') or {}
        if _should_keep_old((tx_now or {}).get('price'), (tx_now or {}).get('date'),
                            _pt.get('price'), _pt.get('date')):
            print(f"     ⏭️ 台指期抓到 {(tx_now or {}).get('date')} 的舊資料"
                  f"(已存 {_pt.get('date')})→ 保留舊值 {_pt.get('price')},不倒退")
            tx_now = dict(_pt)
            tx_now['error'] = f"來源回舊資料({(tx_now or {}).get('date')}),已保留較新的值"
    except Exception as _e:
        print(f"     ⚠️ 台指期日期守門例外(不影響主流程):{str(_e)[:60]}")
    out["taifex_tx_now"] = tx_now
    if tx_now.get("price") is not None:
        # 🛡️ V36.9 修:OpenAPI fallback 時 chg=None,舊 f-string {None:+.2f} 會頂層崩潰
        #    → macro_risk.json 自 2026-06-26 起整支沒寫出。改成 chg 缺值時不格式化。
        if tx_now.get("chg") is not None:
            print(f"   → {tx_now['price']} ({tx_now['chg']:+.2f}%)")
        else:
            print(f"   → {tx_now['price']}(估,無前日比較)")
    else:
        print(f"   → 失敗:{tx_now.get('error')}")

    # ── 🦅 獵鷹建倉分:全球宏觀避險因子(日圓 / 3日變動 / 黑天鵝旗標;年線乖離已停用)──
    print("─" * 50)
    print("🦅 採集獵鷹建倉宏觀因子(日圓套利 / 3日變動 / 大盤懼高症)")
    # 日圓(JPY=X = USD/JPY,日圓升值=此值下跌)
    jpy_val, jpy_chg, jpy_err = fetch_jpy()
    out["jpy"], out["jpy_chg_pct"], out["jpy_error"] = jpy_val, jpy_chg, jpy_err
    # 3 日變動率(避險煞車:日圓急升=USDJPY 3日跌、金/油 3日暴漲)
    out["jpy_chg_3d"]  = _yf_chg_3d("JPY=X",  "日圓")
    out["gold_chg_3d"] = _yf_chg_3d("GC=F",   "黃金")
    out["wti_chg_3d"]  = _yf_chg_3d("CL=F",   "WTI原油")
    print(f"   · 日圓 {jpy_val}({jpy_chg}% 日/{out['jpy_chg_3d']}% 3日) 金3日 {out['gold_chg_3d']}% 油3日 {out['wti_chg_3d']}%")
    # V17.0 — 大盤 240MA 年線乖離率前端 V16.5 _loadTaiexMA240Bias 直接從 data/^TWII.json 算,
    #         macro_miner 不再嘗試寫此欄位(yfinance ^TWII 2y 在 GHA runner 不穩,改由 miner.py mine batch 0 抓)

    # 🦅 黑天鵝防禦旗標(全市場同步,供 radar_miner 算建倉分 + 前端防禦矩陣顯示)
    #    日圓急升:USDJPY 3日 < -1.5%(利差交易平倉);金/油單日 > 3%(通膨地緣恐慌);KOSPI 早盤 < -1.5%
    _jpy3 = out.get("jpy_chg_3d")
    _gold1 = out.get("gold_chg_pct")
    _wti1 = out.get("wti_chg_pct")
    _kospi1 = out.get("kospi_chg_pct")
    # V21 — Q5 風險指數整合:加美股大盤(昨夜 SP500/NASDAQ 跌 > 1% → 台股風險)+ 日經早盤同步
    _sp500_1 = out.get("sp500_chg_pct")
    _nasdaq_1 = out.get("nasdaq_chg_pct")
    _nikkei_1 = out.get("nikkei_chg_pct")
    out["blackswan"] = {
        # V17.0 — 移除 dead market_bias_high(永遠 False);大盤懼高判定改前端用 ^TWII 240MA 即時算
        "jpy_surge":        (_jpy3 is not None and _jpy3 < -1.5),    # 日圓急升(USDJPY 跌)→ -20
        "metal_oil_spike":  ((_gold1 is not None and _gold1 > 3) or (_wti1 is not None and _wti1 > 3)),  # 金/油暴漲 → -20
        "kospi_dump":       (_kospi1 is not None and _kospi1 < -1.5),  # 亞股提款 → -10
        # V21 新增:美股 + 日經風險(台股 80% 看美股臉色)
        "us_market_dump":   ((_sp500_1 is not None and _sp500_1 < -1.0) or (_nasdaq_1 is not None and _nasdaq_1 < -1.5)),  # 美股昨夜大跌 → -15
        "nikkei_dump":      (_nikkei_1 is not None and _nikkei_1 < -1.5),  # 日經早盤大跌 → -10
    }
    print(f"   🦅 黑天鵝旗標:{out['blackswan']}")

    # 🏦 V79.3.5 期貨偏空與否改看「相對自己」→ 讀 risk_history.json 的過去淨口數(⛔ 不含今天;讀不到 → 基準累積中)
    #   🐛 V79.5.4 macro_cron 是乾淨 checkout,本機沒有 data/risk_history.json → 一天 5~6 輪都寫「外資期貨基準累積中」
    #     (10/22 08:13 那輪 log 逐字)→ 本機沒有就讀已發佈的那份(同下面斷崖防護 / V79.5.2 _prev_json 的做法)。
    #     ⛔ 只拿來判斷,⛔ 不寫回(risk_history 由 daily_miner 那輪維護)。
    _fi_hist = []
    _rh = _rh_from_local_or_published()
    if _rh is not None:
        _rh = _rh if isinstance(_rh, list) else (_rh.get('data') or [])
        _today = (out.get('updated') or '')[:10]
        _fi_hist = [h.get('fi_futures_net') for h in _rh if isinstance(h, dict) and h.get('date') != _today]
    out["fi_complex_conclusion"], out["fi_complex_error"] = _fi_complex_pick(
        fut, out.get("fi_futures_date"), spot, out.get("fi_spot_date"), _fi_hist)
    print(f"\n🎯 複合判定：{out['fi_complex_conclusion']}(err={out['fi_complex_error']})")

    # 🛡️ 斷崖防護：對每個 None 欄位，用「上一次的 macro_risk.json」補值，
    # 並標記 _from_cache_yesterday=True；避免單日 API 抽風(如 TWSE 307)就讓使用者看到大片「採集中」。
    #   來源優先序(V41.13 修 macro_cron fresh-checkout 無本地檔 → 斷崖防護整個跳過、單次 307 就全 None):
    #     ① 本地 data/macro_risk.json(daily_miner 會 git archive origin/data 鋪好)
    #     ② 線上 data 分支 raw(snapshot 備份,通常最完整)
    #     ③ 線上 gh-pages(已部署版)
    try:
        prev = None
        if OUTPUT_FILE.exists():
            try: prev = json.loads(OUTPUT_FILE.read_text(encoding="utf-8"))
            except Exception: prev = None
        if not prev or all(prev.get(k) is None for k in ("fi_spot_net", "fi_total_net")):
            for _label, _url in (("data 分支 raw", "https://raw.githubusercontent.com/xin7355-collab/StockAI-DB/data/data/macro_risk.json"),
                                  ("gh-pages", "https://xin7355-collab.github.io/StockAI-DB/data/macro_risk.json")):
                try:
                    _r = http.get(_url, timeout=12)
                    if _r.status_code == 200:
                        _j = _r.json()
                        # 取「法人有值」的那份當基準,避免拿到同樣是 null 的版本
                        if _j.get("fi_total_net") is not None or (not prev):
                            prev = _j
                            print(f"  🛡️ 斷崖防護：本地舊檔缺法人,改抓線上 {_label} 版當基準")
                            if _j.get("fi_total_net") is not None:
                                break
                except Exception as _e:
                    print(f"  ⚠️ 斷崖防護抓線上 {_label} 失敗：{_e}")
        if prev:
            patched = []
            for key in ("us10y_yield", "us2y_yield", "fi_spot_net", "fi_futures_net",
                        # 🌅 V41.13 三大法人(投信/自營/合計)也納入斷崖防護(V36.8 加了欄位卻漏加保護 → 單次 307 就消失)
                        "fi_trust_net", "fi_dealer_net", "fi_total_net",
                        "fi_spot_date", "fi_three_date",
                        # 📅 V71.6.1 月累計也要斷崖防護(單次 307 就消失的話,卡片會忽有忽無)
                        "fi_spot_mtd", "fi_spot_mtd_month", "fi_spot_mtd_src", "fi_spot_mtd_days",
                        "usdtwd", "usdtwd_chg_pct", "usdtwd_chg_5d",
                        "krw", "krw_chg_pct", "krw_chg_5d", "cny", "cny_chg_pct", "cny_chg_5d",
                        "usdtwd_date", "krw_date", "cny_date",   # 💱 V79.5.2 匯率日期(下一輪守門要比)
                        "copper", "copper_chg_pct", "copper_chg_5d", "copper_date",   # 🟠 V82.2.9 銅價(抓不到那輪沿用上一份)
                        "fear_greed", "fear_greed_label",
                        "retail_ls_pct", "taifex_backwardation",
                        # 🌍 全球巨頭脈動 10 指標斷崖防護(V21 加 SP500/NASDAQ)
                        "gold_usd", "gold_chg_pct", "wti_oil", "wti_chg_pct",
                        "dxy", "dxy_chg_pct", "btc_usd", "btc_chg_pct",
                        # V71.5.1 各來源的資料日期(「不可倒退」守門下一輪要靠它比較)
                        "gold_date", "wti_date", "dxy_date", "btc_date", "vix_date",
                        "nikkei_date", "hsi_date", "kospi_date", "sp500_date", "nasdaq_date",
                        "dji_date", "sox_date", "tsm_date", "asx_date", "umc_date",
                        "es_fut_date", "ym_fut_date", "nq_fut_date", "ust10y_date",
                        "vix", "vix_chg_pct", "nikkei", "nikkei_chg_pct",
                        "hsi", "hsi_chg_pct", "kospi", "kospi_chg_pct",
                        "sp500", "sp500_chg_pct", "nasdaq", "nasdaq_chg_pct",
                        # 💡 V58.7 道瓊/費半/三大 ADR 斷崖防護
                        "dji", "dji_chg_pct", "sox", "sox_chg_pct", "tsm", "tsm_chg_pct",
                        "asx", "asx_chg_pct", "umc", "umc_chg_pct",
                        # 🌡️ 景氣燈號 + 🏭 板塊 ETF(V21 斷崖防護)
                        "business_signal", "sector_etfs",
                        # 🦅 獵鷹建倉宏觀因子(API 偶失敗時沿用昨日,避免顯示待採)
                        "jpy", "jpy_chg_pct", "jpy_chg_3d", "gold_chg_3d", "wti_chg_3d",
                        # 🏦 戰區一新增(FRED 偶失敗時沿用昨日)
                        "m1b_yoy", "fed_assets_chg_pct", "fi_ratio_alert",
                        # 🤖 V70.3.0 行事曆 AI 解讀(429/無 key 那次沿用上次,不讓卡片忽有忽無)
                        "macro_events_ai"):
                # 🐛 V72.1.2 **守門否決過的欄位⛔ 不可沿用昨天的值**。
                #   實測 2026-08-04 gh-pages:`taifex_backwardation = -156.0` 有值,
                #   但 `taifex_backwardation_error` 同時寫著「期貨(08-03)與現貨(08-04)
                #   不同交易日,不計價差」→ **兩個機制打架**:
                #     ・守門(fetch_taifex_backwardation)判定跨日 → 誠實回 None
                #     ・斷崖防護看到 None → 把**昨天的舊值**填回去
                #   結果前端拿到「昨天的價差」配「今天的日期」,而且 error 說不算、值卻還在。
                #   ⛔ 順逆價差是**當日快照**(昨天 +50 今天可能 −200),沿用昨天在語意上就是錯的
                #   —— 這正是陷阱 #16「把每日快照沿時間軸用」。
                #   而 macro_miner 自己的註解本來就寫「不硬給一個看起來合理的假數字」,
                #   斷崖防護等於推翻了那個明確意圖。
                #   ⭐ 區分兩件事:**「暫時抓不到」可以沿用**(匯率/金價那種變化慢的),
                #      **「守門刻意判定不可用」⛔ 不可沿用**。
                if key in _NO_CARRY_ON_ERROR and out.get(f"{key}_error"):
                    continue
                if out.get(key) is None and prev.get(key) is not None:
                    out[key] = prev[key]
                    patched.append(key)
                    # 🕐 V82.4.2 沿用的那一份是盤中抓的 → 標記一起沿用(⛔ 沿用之後就看起來像收盤)
                    if prev.get(f"{key}_intraday") and not out.get(f"{key}_intraday"):
                        out[f"{key}_intraday"] = prev[f"{key}_intraday"]
            # 📅 V71.6.1 月累計的斷崖防護只能在「同一個月內」沿用。
            #    跨月了還沿用上個月的累計 → 8/3 會顯示「7月累計 −7,582 億」,月份對但語意錯
            #    (使用者要的是「這個月賣多少」)。跨月且本輪沒抓到 → 整組清空,卡片自己隱藏。
            _now_ym = datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m")
            if out.get("fi_spot_mtd_month") and out["fi_spot_mtd_month"] != _now_ym:
                print(f"  📅 月累計是 {out['fi_spot_mtd_month']} 而非本月 {_now_ym} → 清空不沿用")
                for _k in ("fi_spot_mtd", "fi_spot_mtd_month", "fi_spot_mtd_src", "fi_spot_mtd_days"):
                    out[_k] = None
                    if _k in patched:
                        patched.remove(_k)
            if patched:
                out["_from_cache_yesterday"] = patched
                print(f"  🛡️ 斷崖防護：{len(patched)} 個欄位用昨天 cache 補值 → {patched}")
    except Exception as e:
        print(f"  ⚠️ 斷崖防護讀舊檔失敗：{e}（不影響本次寫檔）")

    # 🛡️ V27.8 — 全球指數/升貼水「離譜值守門」:超出合理範圍 = yfinance/來源誤值 → 設 None(前端顯 --);
    #          放斷崖防護「之後」,連昨日殘留壞值也一起擋。
    # 🐛 V57.7 — 絕對上限會過時!2026-07 日經真的漲到 68k、KOSPI 7.6k,被舊上限(65000/6000)每天誤殺
    #          → 前端「採集中」永不復原。改法:絕對範圍只留「數量級」超寬底線(擋 KOSPI 回成日經點位那種錯),
    #          精準守門改用「與上一份有效值比,單日 ±25% 不可能(熔斷都到不了)」的相對判斷,永不過時。
    try:
        _INDEX_SANITY = {'nikkei': (8000, 200000), 'kospi': (800, 30000), 'hsi': (5000, 90000),
                         'sp500': (1500, 40000), 'nasdaq': (4000, 120000),
                         'dji': (20000, 120000), 'sox': (2000, 60000)}   # 💡 V58.7 道瓊/費半數量級守門(ADR 是個股價,免守門)
        _prev_idx = prev if isinstance(prev, dict) else {}
        for _k, (_lo, _hi) in _INDEX_SANITY.items():
            _v = out.get(_k)
            if not isinstance(_v, (int, float)):
                continue
            _bad_reason = None
            if not (_lo <= _v <= _hi):
                _bad_reason = f"超出數量級範圍 [{_lo},{_hi}]"
            else:
                _pv = _prev_idx.get(_k)
                if isinstance(_pv, (int, float)) and _pv > 0 and abs(_v / _pv - 1) > 0.25:
                    _bad_reason = f"與上次有效值 {_pv} 差 {abs(_v / _pv - 1) * 100:.0f}%(單日不可能)"
            if _bad_reason:
                print(f"  ⚠️ {_k}={_v} {_bad_reason} → 判定來源誤值,設 None(不顯壞值)")
                out[_k] = None
                out[f"{_k}_chg_pct"] = None
        _tb = out.get('taifex_backwardation')
        if isinstance(_tb, (int, float)) and abs(_tb) > 600:
            # 🐛 V71.8.0 一定要留原因 —— 舊寫法只把值設成 None、error 仍是 None,
            #   前端就只顯「沒有資料」,而我從 JSON 也看不出是「抓不到」還是「抓到但被擋掉」。
            #   這是本專案重複踩過的同一種坑(只印結論、不印數字)。
            _r = (f"算出 {_tb:+.0f} 點離譜(正常 ±300)→ 不顯示。"
                  f"多半是期貨({out.get('taifex_fut_date') or '?'})與現貨"
                  f"({out.get('taiex_date') or '?'})不是同一個交易日")
            print(f"  ⚠️ taifex_backwardation={_tb} {_r}")
            out['taifex_backwardation'] = None
            out['taifex_backwardation_error'] = _r
    except Exception as e:
        print(f"  ⚠️ 離譜值守門失敗(不影響):{e}")

    # ── 🏦 戰區一升級:FRED 央行貨幣供給 + 期現比強化 ──
    try:
        fred_extra = fetch_m1b_and_fed_assets()
        out["m1b_yoy"] = fred_extra.get("m1b_yoy")
        out["fed_assets_chg_pct"] = fred_extra.get("fed_assets_chg_pct")
        # 流動性熱度:M1B 年增率換算 0-100(YoY 0%→30 偏冷、3%→55 中性、6%+→85 過熱)
        _yoy = out["m1b_yoy"]
        if _yoy is not None:
            pct = max(0, min(100, round(30 + _yoy * 9, 0)))
            out["m1b_pct"] = pct
            zone = "過熱⚠️" if pct >= 75 else "中性" if pct >= 45 else "偏冷"
            out["m1b_label"] = f"M1B年增 {_yoy}% · 熱度 {int(pct)}% ({zone})"
    except Exception as e:
        print(f"  ⚠️ FRED 央行資料失敗(不影響主流程):{e}")
        out["m1b_yoy"] = None
        out["fed_assets_chg_pct"] = None
    try:
        # V71.1.6 傳入加權指數,合約乘數才算得對(見 fi_ratio_alert_level 的說明)
        out["fi_ratio_alert"] = fi_ratio_alert_level(
            out.get("fi_spot_net"), out.get("fi_futures_net"), _LAST_TWII_SPOT)
        out["twii_close"] = _LAST_TWII_SPOT   # V71.1.6 一併吐給前端(反攻雷達的價差說明可引用)
        if out["fi_ratio_alert"]:
            print(f"  📊 {out['fi_ratio_alert']}")
    except Exception as e:
        print(f"  ⚠️ fi_ratio 計算失敗:{e}")
        out["fi_ratio_alert"] = None

    # ── 📅 全球重大財經事件日曆(純演算法,絕不拋例外)──
    try:
        from datetime import date as _date
        _warn_schedule_expiry(_date.today())   # 📅 V71.3.9 硬編碼 FOMC/BOJ 排程快用完就大聲喊
        # 🗓️ 2026-11-17 證交所官方休市表:按年份跟上一份合併(這張表只給一個年度、11 月中就換成隔年 → ⛔ 整份被新的一年蓋掉)
        #    抓不到 → 上一份 ≥ 今年的年份整份沿用(各年時間照舊);兩邊都沒有 → 沒有 tw_closed,退回固定連假 + manual_events
        _twc_new, _twc_why = fetch_tw_closed()
        _twc, _twc_note = merge_tw_closed(_twc_new, (_prev_json or {}).get("tw_closed"),
                                          datetime.now(timezone(timedelta(hours=8))).year)
        if _twc_new is None:
            print(f"  ⚠️ 官方休市表這一輪抓不到:{_twc_why}")
        if _twc:
            out["tw_closed"] = _twc
            print(f"  🗓️ 官方休市表:{len(_twc['days'])} 天(年份 {_twc['years']};{_twc_note})")
        else:
            print(f"  ⚠️ 官方休市表沒有可用的年份({_twc_note})→ 這一輪休市日只靠固定連假(1/1、4/4、10/10)+ manual_events.json")
        _tw_up, _tw_src = _tariff_upcoming()
        print(f"  🏛️ 美國關稅生效日:{len(_tw_up)} 個({_tw_src})")
        out["upcoming_macro_events"] = _compute_upcoming_macro_events(_date.today(), window_days=14, tw_closed=_twc, tariff=_tw_up)
        # 📞 併入 TWSE 法說會逐檔日期(失敗回 [] 不影響演算法事件)
        try:
            _ec = fetch_earnings_calls(window_days=14)
            if _ec:
                out["upcoming_macro_events"] = sorted(
                    out["upcoming_macro_events"] + _ec, key=lambda x: x["date"])
                print(f"  📞 法說會併入 {len(_ec)} 場 → 行事曆共 {len(out['upcoming_macro_events'])} 場")
        except Exception as _e:
            print(f"  ⚠️ 法說會併入失敗(不影響):{_e}")
        # 📊 V73.9.1 併入**美股巨頭財報日**(窗口放 21 天:輝達那種要提前幾天調部位)
        #   ⛔ 失敗回 [] 不影響其他事件
        try:
            _ue = fetch_us_earnings(window_days=21)
            if _ue:
                out["upcoming_macro_events"] = sorted(
                    out["upcoming_macro_events"] + _ue, key=lambda x: x["date"])
        except Exception as _e:
            print(f"  ⚠️ 美股財報併入失敗(不影響):{_e}")
        print(f"📅 未來 14 日財經行事曆:{len(out['upcoming_macro_events'])} 場")
        # 🤖 V70.3.0 Groq 解讀(失敗不影響行事曆本身)
        try:
            _ai = build_macro_events_ai(out)
            if _ai:
                out["macro_events_ai"] = _ai
                print(f"  🤖 行事曆 AI 解讀完成({len(_ai.get('focus') or [])} 則重點)")
            else:
                print("  ℹ️ 行事曆 AI 未產出(無 key/429/解析失敗)→ 前端顯純事件表")
        except Exception as _e:
            print(f"  ⚠️ 行事曆 AI 例外(不影響):{_e}")
        for ev in out["upcoming_macro_events"]:
            print(f"     · {ev['date']}  {ev['event']}")
    except Exception as e:
        print(f"  ⚠️ 事件日曆演算法失敗(不影響主流程):{e}")
        out["upcoming_macro_events"] = []

    # 🌅 V79.5.5 盤前體檢「早上那份」(說明見 PREMKT_SNAP_KEYS 上面)—— 失敗不影響其他
    try:
        _now_tw = datetime.now(timezone(timedelta(hours=8)))
        _prevs, _pv_msg = _premkt_prevs(_prev_json, _prev_src)
        print(f"  🌅 盤前紀錄的上一份:{_pv_msg}")
        out["premkt_recent"], _did = _premkt_recent_step(out, _prevs, _now_tw)
        if _did.startswith("寫入今天"):
            # 🧊 V82.7.0 標記「這一輪真的寫了今天早上那一筆」→ forecast_freeze.mjs / scripts/premkt_attach.py 只認這一筆
            out["premkt_w"] = {"d": _now_tw.strftime("%Y-%m-%d"), "at": _now_tw.strftime("%H:%M")}
        print(f"  🌅 盤前紀錄 premkt_recent:{_did} ・共 {len(out['premkt_recent'])} 天")
    except Exception as _e:
        print(f"  ⚠️ 盤前紀錄略過(不影響其他):{_e}")

    # 寫檔（最輕量）— 任何 IO 錯誤不能讓整個 daily_miner 崩潰
    # 🛡️ NaN 最後防線:json.dumps 預設 allow_nan=True 會輸出字面 NaN(非法 JSON),
    # 瀏覽器 JSON.parse 直接 throw → 前端整頁(範例)。寫檔前遞迴掃成 None,再用 allow_nan=False 鎖死。
    def _sanitize_nan(v):
        if isinstance(v, float) and (v != v or v in (float('inf'), float('-inf'))):
            return None
        if isinstance(v, dict):
            return {k: _sanitize_nan(x) for k, x in v.items()}
        if isinstance(v, list):
            return [_sanitize_nan(x) for x in v]
        return v
    # 🛡️ V69.8.4 P0-8 鐵律守門:外部源全掛時 out 幾乎全 None。macro_cron 每 4 小時
    #    reset --hard 後整檔覆蓋上線,空殼會直接蓋掉好資料且 4 小時後才有機會修 → 不寫檔。
    _key_fields = ['us10y_yield', 'fi_futures_net', 'fear_greed', 'sp500', 'vix', 'nikkei', 'usdtwd', 'gold_usd']
    _alive = sum(1 for k in _key_fields if out.get(k) is not None)
    if _alive < 3:
        print(f"❌ macro_risk 關鍵欄位只有 {_alive}/8 有值(疑似外部源全掛)→ 不寫檔,保留舊檔")
        sys.exit(0)
    try:
        OUTPUT_FILE.write_text(
            json.dumps(_sanitize_nan(out), ensure_ascii=False, indent=2, allow_nan=False),
            encoding="utf-8")
        print(f"✅ 已輸出 → {OUTPUT_FILE}")
    except Exception as e:
        print(f"⚠️ macro_risk.json 寫檔失敗（不影響其他流程）：{e}")
        sys.exit(0)   # 強制 exit 0 避免污染 workflow

    # 🌅 V79.5.5 daily_miner 那輪(有底層資料)才把早上那幾筆併進 data/premkt_log.json(macro_cron 只推 macro_risk.json,寫了也上不去)
    if _had_base:
        print("  " + _premkt_log_write(out.get("premkt_recent") or []))
    else:
        print("  ℹ️ premkt_log:這一輪沒有底層資料(macro_cron 乾淨 checkout)→ 不寫,由 daily_miner 那輪寫")

    # V27.6 — item 3:每日風險快照 append 到 data/risk_history.json(不覆蓋,保留歷史趨勢)
    #          讀既有(deploy 底層 git archive origin/data 會保留)→ 同日去重 → 留最近 90 筆 → 寫回
    try:
        rh_file = DATA_DIR / 'risk_history.json'
        # 🩺 10/24 巡邏:讀壞了 ⛔ 當成「本來沒有」(舊寫法 except → [] → 90 天快照被今天 1 筆蓋掉;外資期貨「相對自己」的基準也跟著沒了)
        from lib_jsonsafe import load_accum
        _prev, _rh_ok = load_accum(rh_file, [], what='data/risk_history.json')
        if not _rh_ok:
            raise RuntimeError('risk_history.json 讀不出來 → ⛔ 這輪不寫回(先修檔)')
        hist = _prev if isinstance(_prev, list) else ((_prev.get('data') or []) if isinstance(_prev, dict) else [])
        today_str = (out.get('updated') or '')[:10] or datetime.now().strftime('%Y-%m-%d')
        snap = {
            'date': today_str,
            'vix': out.get('vix'),
            'sp500_chg_pct': out.get('sp500_chg_pct'),
            'fi_spot_net': out.get('fi_spot_net'),
            # 📅 V71.6.1 也存「當月累計」官方值。
            #   ⚠️ 存這欄不是為了日後加總(那會重複計算,見 fetch_foreign_month_net 的說明),
            #      而是為了日後能看「同一個月內累計怎麼一天一天堆上去」的軌跡。
            'fi_spot_mtd': out.get('fi_spot_mtd'),
            'fi_spot_mtd_month': out.get('fi_spot_mtd_month'),
            'fi_futures_net': out.get('fi_futures_net'),
            'retail_ls_pct': out.get('retail_ls_pct'),
            'taifex_backwardation': out.get('taifex_backwardation'),
            'jpy_chg_pct': out.get('jpy_chg_pct'),
            # 🇰🇷 V71.1.9 開始存韓/日:反攻雷達「韓股翻紅」目前是結構性推理(韓股半導體權重高、
            #   日經由日圓主導),**沒有回測依據**。存起來累積 3-6 個月後就能真的驗證
            #   「韓股 vs 日經 誰對台股次日開盤更有預測力」,而不是繼續用推理。
            'kospi_chg_pct': out.get('kospi_chg_pct'),
            'nikkei_chg_pct': out.get('nikkei_chg_pct'),
            'fear_greed': out.get('fear_greed'),
            'business_signal': (out.get('business_signal') or {}).get('light'),
            'blackswan_flags': sum(1 for v in (out.get('blackswan') or {}).values() if v),
        }
        # 💰 V70.2.7 大盤融資餘額(億)一併入每日快照 → 前端可算「融資 N 日增減」偵測斷頭賣壓宣洩
        try:
            _bw = json.loads((DATA_DIR / 'bubble_warning.json').read_text(encoding='utf-8'))
            _m = ((_bw or {}).get('margin_leverage') or {}).get('total_100m')
            if _m is not None:
                snap['margin_100m'] = _m
        except Exception:
            pass
        # 💰 V71.1.7 使用者問「能不能先補前 6 天?」→ 可以,TWSE MI_MARGN 支援指定日期。
        #    在 append 今日之前先把舊日期補齊,前端「融資 5 日增減」當天就能用,不用空等 6 個交易日。
        try:
            backfill_margin_history(hist)
        except Exception as _e:
            print(f"  ⚠️ 融資歷史回補略過(不影響今日快照):{_e}")
        hist = [h for h in hist if isinstance(h, dict) and h.get('date') != today_str]  # 同日去重
        hist.append(snap)
        hist = hist[-90:]   # 留最近 90 筆(約一季)
        rh_file.write_text(json.dumps(hist, ensure_ascii=False), encoding='utf-8')
        print(f"✅ risk_history.json 已 append 今日風險快照(共 {len(hist)} 筆歷史)")
    except Exception as e:
        print(f"⚠️ risk_history append 失敗(不影響其他):{e}")


def generate_bubble_warning():
    """抓取台灣證交所「全市場融資餘額」，生成泡沫預警 JSON"""
    try:
        print("\n" + "─" * 50)
        print("📊 開始抓取大盤融資餘額 (TWSE MI_MARGN)...")
        url = "https://www.twse.com.tw/exchangeReport/MI_MARGN?response=json&selectType=MS"
        # 使用系統內建帶有重試機制的 http session
        res = http.get(url, headers=HEADERS, timeout=10).json()

        # 擷取全市場融資餘額 (單位: 仟元)
        margin_str = res['tables'][0]['data'][2][5]
        margin_value_k = int(margin_str.replace(',', ''))
        margin_value_100m = margin_value_k / 100000  # 轉換為億元

        status = "✅ 健康 (散戶槓桿安定)"
        if margin_value_100m > 3200:
            status = "⛔ 極度危險 (融資餘額破3200億，散戶槓桿過熱，提防多殺多斷頭潮)"
        elif margin_value_100m > 2800:
            status = "🟡 警戒 (融資水位偏高，盤勢易震盪)"

        bubble_data = {
            "大盤融資餘額_億元": round(margin_value_100m, 2),
            "融資槓桿水位狀態": status,
            "警報說明": "融資餘額代表散戶借錢炒股的金額。水位過高代表市場泡沫化，下跌時容易引發斷頭賣壓。"
        }

        # 確保檔案存放在 data 資料夾，這樣才能被 GitHub 同步到網頁端！
        bubble_path = DATA_DIR / "bubble_warning.json"
        with open(bubble_path, 'w', encoding='utf-8') as f:
            json.dump(bubble_data, f, ensure_ascii=False, indent=4)

        print(f"✅ 成功生成 {bubble_path}: 目前融資餘額 {margin_value_100m:.2f} 億元")

    except Exception as e:
        print(f"❌ 抓取大盤融資餘額失敗: {e}")

# ==========================================
# 🚀 程式執行起點 (雙引擎同時發動)
# ==========================================
if __name__ == "__main__":
    try:
        # 第一引擎：抓取總經三大指標
        main()

        # ⛔ V69.8.4 P0-1:generate_bubble_warning() 已移除 —— 它用「3 個中文 key」的舊 schema
        #    整檔覆寫 miner.py build_bubble_warning() 的富 schema(broker_heat/junk_count/
        #    margin_leverage/kline_status),導致泡沫預警卡四格永遠空白。融資水位 miner.py
        #    的 margin_leverage 已含 total_100m 絕對值,功能完全覆蓋。函式保留但不再呼叫。

    except Exception as e:
        print(f"💥 macro_miner 頂層異常：{e}")
        traceback.print_exc()
        sys.exit(0)

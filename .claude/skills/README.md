# 🧩 這個專案有哪些 Skill（給使用者看的速查表）

**Skill = 說明書**（符合情境時 Claude 自動載入，也可以打 `/名字` 直接叫）
**代理 = 分身**（可以同時派好幾個平行做事）

---

## 5 支 Skill

| 打什麼 | 什麼時候用 | 它會做什麼 |
|---|---|---|
| `/ship` | 「可以推了嗎」「上線」「發佈」 | 四驗證 → 版本號同步五處 → commit → push main → **部署後用版本號確認真的上線了** |
| `/probe` | 「這個策略有沒有用」「幫我回測」 | 先查以前測過沒 → 寫探針（防前視偏誤）→ **六道關卡** → 結論當場寫進實測總表並歸類 |
| `/audit` | 「跑資料體檢」「巡邏」「找 bug」 | 資料體檢六類 + 四支巡邏工具 → **逐條人工驗真偽（約 1/3 是誤報）** → 分批修 |
| `/mining` | 「採礦沒跑」「資料停在舊日期」 | ① 先問有沒有被觸發過 ② 看產物日期 ③ 確認那個日期是誰的 ④ 才查程式 |
| `/uicard` | 「加一張卡」「改版面」「改文案」 | 燈號鐵則 + 兩道守門 + 共用函式清單 + 連動檢查 + 390px／橫版驗證 |

## 2 支代理

| 名字 | 什麼時候用 |
|---|---|
| `scout`（`.claude/agents/scout.md`） | 要**同時**掃前端／採礦／workflow 找 bug 時，一次派 2~3 個，只回「問題 + 行號 + 失敗情境 + CONFIRMED/SUSPICIOUS」 |
| `financial-analyst`（`.claude/agents/financial-analyst.md`） | 「幫我整理某一檔的財報數字」—— 先讀本站 `data/fin` 切片、本站沒有才上網；每個數字附季別與來源、查不到寫 null，⛔ 不評分不給買賣。網頁版是產業作戰室「📑 財報」分頁（同一份資料） |

## 1 支既有的 slash command（⛔ 不要再包一支同樣的 Skill）

| 名字 | 用途 |
|---|---|
| `/finmind` | 查 FinMind 的資料集與欄位（`.claude/commands/finmind.md`） |

---

## ⛔ 刻意**不**做成 Skill 的（做了會出事）

| 想加的 | 為什麼不要 |
|---|---|
| 「查 FinMind 資料」 | 已經有 `/finmind`，兩支描述太像會互相搶（同「⛔ 不要再新增第二支只部署前端的 workflow」） |
| 把 CLAUDE.md 包成一支 | CLAUDE.md **每個 session 本來就完整載入**(2026-11-21 起細節在 `.claude/rules/`,讀到對應檔案就載入) → 會變成兩份真相，改一邊會忘另一邊 |
| 「UI 設計規範」單獨一支 | 那是**查表**不是**流程** → 已併進 `/uicard` |
| 「修 bug」單獨一支 | 觸發詞跟 `/audit` 幾乎一樣（檢查／巡邏／找 bug）→ 一定會選錯 → 已併進 `/audit` |
| 「使用者偏好／講話風格」 | 那是 CLAUDE.md 的工作，重複寫等於多一個會過期的地方 |
| 每支測試各一支 | 專案有 290 支 scripts，各開一支等於永遠選不到對的那支 |
| 「自動下單」 | 🔐 那支會動真錢，⛔ 不做成自動觸發的東西 |

---

## 🛠️ 怎麼自己改 / 自己加一支

1. 建資料夾 `.claude/skills/<名字>/SKILL.md`
2. 檔案最前面是 YAML frontmatter，**只有兩個必填**：
   ```yaml
   ---
   name: 名字（要跟資料夾同名，小寫、可含 -）
   description: 什麼時候該用這支（← 這句就是「提示詞」，決定它何時被叫出來）
   ---
   ```
3. 底下寫**步驟 + 指令**，並在需要細節的地方**指向 CLAUDE.md 或 `.claude/rules/*.md` 的哪一節**
   （⛔ 不要把 CLAUDE.md 的內容複製過來）
4. 每支都要有一段「**⛔ 這支不做什麼**」—— 邊界寫清楚，兩支才不會搶同一件事
5. 一支控制在 **60~120 行**（超過通常就是在複製 CLAUDE.md）
6. 改完跑：
   ```bash
   node scripts/test_skills.mjs
   ```
   它會擋下三件事：frontmatter 不合法 ・兩支 description 太像 ・
   **Skill 裡提到的腳本檔名根本不存在**（腳本改名後 Skill 會開始教錯的東西，而沒有人會發現）

---

## 📦 外部技能（從 skl 技能庫裝進來的，2026-09-24 / 2026-10-07 / 2026-10-17 / 2026-10-30 / 2026-12-08）

用 `xin7355-collab/skl` 的 `bootstrap_app.py install --skills … --no-hook` 裝的，清單在 `.claude/skills/.skl-vendor.json`。
⛔ **不要直接改這幾支的內容** —— 下次 update 會被蓋回去；要改就去 skl 改。

| 技能 | 為什麼留著 | ⛔ 不拿來做 |
|---|---|---|
| `senior-data-scientist` | 回測的統計方法：多重比較校正、信賴區間、資料洩漏 / 過度擬合檢查、基準對照 | 流程照 `/probe`；它教的 XGBoost / MLflow ⛔ 不套（`ml_probe` 已實測 ML 沒有樣本外預測力） |
| `senior-prompt-engineer` | 餵給 AI 的提示詞（報告、做圖、新聞翻譯、純 JSON）：`scripts/prompt_optimizer.py` 量長度、冗詞，並跟上一版比對 | ⛔ 不拿來改 AI 模型分工（CLAUDE.md 已定案） |
| `app-guardrails-audit` | 安裝器**一定會裝**；查 OOM、SQLite 鎖、API 限流與退避、金鑰進網址、工作流逾時 | 資料體檢與巡邏仍是 `/audit`；它是靜態掃描，每一條都要人工驗真偽 |
| `dependency-auditor` | 依賴有沒有釘版 / 漏洞 / 授權:`index.html` 的 `sortablejs@latest`、`requirements.txt` 全是 `>=`、`cloud-worker` 的 `wrangler ^3`(V74.7.2 踩過 CDN 套件載不到整個 App 打不開) | ⛔ 不拿來自動升級套件 —— 升版照「先實跑再推」(Shioaji 釘 `<1.7` 就是升版踩到的) |
| `context-budget` | 量上下文被誰吃掉(CLAUDE.md 2026-10-17 已 602KB,比 09-09 爆掉那次的 507KB 還大) | ⛔ 不自動刪 CLAUDE.md 內容 —— 要瘦身照 09-09 的做法把決策紀錄搬去 `docs/`,一個字不刪 |
| `llm-cost-optimizer` | AI 額度:提示詞長度、`max_tokens`、快取(Gemini / Groq / OpenRouter) | ⛔ 不拿來改 AI 模型分工(CLAUDE.md 已定案);⛔ 不叫你改用 Claude API |
| `strict-api` | 寫程式前先確認函式 / 套件版本真的存在(Shioaji 釘 `<1.7`、FinMind 資料集名曾猜錯) | ⛔ 不取代「先實跑再下結論」 —— 它只管 API 存不存在 |
| `ui-audit` | 外觀翻新的主流程:診斷(10 類)→ 照範圍改 → 驗證;報告寫在 `.ui-audit/` | ⛔ 拿來改卡片位置 / 功能(2026-12-08 使用者選「外觀翻新」,結構不動);它要的 `design-taste-frontend` 用專案的官方 `frontend-design` 外掛代替 |
| `ui-ux-pro-max` | ui-audit 的離線設計資料庫(純 Python):`scripts/search.py … --stack html-tailwind` 查看盤類 App 的配色 / 字級 / UX 規則 | ⛔ 照它換風格 —— 方向已定「深色券商風」;⛔ `--persist` 寫檔進 repo |
| `redesign-existing-projects` | 既有頁面漸進升級、不破壞功能;數字 `tabular-nums`、拿掉純裝飾的框(跟 V77.0.0 無框同方向) | ⛔ 套「換外載字型(Geist / Outfit)」「背景圖 / 漸層 / 彩色陰影」「卡片改 masonry」這幾條 —— 跟 ui.md 衝突 |
| `make-interfaces-feel-better` | 間距、字級、可點範圍、換行、焦點、數字等寬這些細節 | ⛔ 加陰影 / 動畫(ui.md:動畫要有理由、克制) |
| `accessibility` | WCAG 2.2 AA:深色底文字對比、44px 觸控、焦點框(`test_contrast` / `test_tap44` 已釘住一部分) | ⛔ 為了「語意」改 DOM 結構(幾百支測試用 id / class 當選擇器) |
| `design-qa` | 說「改好了」之前在真瀏覽器擋:沒反應的按鈕、佔位字、空白 / 載入狀態、焦點框被拿掉(3 支只用 Python 內建的腳本) | ⛔ 取代四驗證 |
| `ui-design-system` | 產生一份設計代幣(顏色 / 字級 / 間距),散戶 App 與作戰室共用 | ⛔ 為了代幣改 Tailwind class 字串(照 V77.0.0「一條 CSS 管全站」) |
| `llm-trading-agent-security` | `auto_trade.py`(真錢自動下單)的金額上限、先模擬、熔斷、金鑰保管稽核 | ⛔ 碰下單參數 / `PARK_LIVE_OK` / `LIVE`(CLAUDE.md 三件先問);它講的錢包 / MEV 那幾段跟台股無關 |
| `untrusted-content-guard` | 川普發文 / 法說會 / 新聞送進 AI 前先擋提示注入;附規則一致的 Python + JS 兩份模組 | ⛔ 直接 import `.claude/skills/` 底下的檔(update 會換掉)—— 抄一份進 repo,測試比對有沒有漂移 |
| `zh-tw-humanizer` | 寫給台灣散戶看的畫面文字、更新紀錄、專欄:交稿前用 `scripts/check.py`(只用 Python 內建)抓**大陸用語 / 隱形字元 / 引號**三類;它的「改寫不可加原文沒有的判斷、承諾、推銷」跟本站「只描述、不下指令」同一個方向 | ⛔ 不套「破折號」「emoji 密度」兩條(本站既有寫法;使用者 V25.8 明示保留 emoji);⛔ 不拿它整批重寫既有文案(會打壞釘字串的測試);「數據」不換(台灣財經用語也常用) |

**2026-12-08**:使用者要「挑真正用得到的技能 + 重新設計 UI」→ 新裝 9 支(上表 `ui-audit` ~ `untrusted-content-guard`),安裝器順帶把 `app-guardrails-audit` 更新到 skl a2b56ac;`--no-hook --no-claude-md`(⛔ 碰 `.claude/settings.json` 與 CLAUDE.md)。⭐ **外部設計技能跟本站規則衝突時,一律以 CLAUDE.md / `.claude/rules/ui.md` 為準**:⛔ 外載字型、⛔ 漸層 / 背景圖 / 彩色陰影、emoji 保留、🔴🟢 只講漲跌、風險用 ✅⚠️⛔🚨、無框、數字 font-mono、字級只用字級表裡有的。沒裝:`design-taste-frontend`(已有官方 `frontend-design` 外掛)、`tw-stock`(採礦已涵蓋官方資料)、`commit-craft` / `red-green-proof`(本站推送規則與注入驗證已經更嚴)、`apple-hig-expert` / `performance-profiler`(這次用不到)。裝完全部 22 支、清單約 7,423 字(官方保底 8,000)—— 再加之前先檢討要不要拿掉用不到的。

**2026-10-30**:新裝 `zh-tw-humanizer`;安裝器順帶把 `app-guardrails-audit` 更新到 skl 82ff80b(多了工作流權限 / 指令注入 / 機密檔被 commit 的檢查)。使用者給了 391 個候選,先讀說明、能試跑的先試跑,**寧缺勿濫**只裝 1 支。沒裝的:`full-page-screenshot`(試跑安全掃描 FAIL CMD-INJECT:用 `execSync` 拼字串跑指令 → ⛔ 不用 `--no-security-scan` 硬裝,整頁截圖照本站 Playwright 做法)/ `a11y-audit`(實跑 index + pro 479 筆:200 筆「div 有點擊沒鍵盤」+ 216 筆行內顏色,對只用手指點的手機 PWA 是雜訊;對比度已有 `test_contrast.mjs`)/ `tw-stock`(它的 5 個官方端點本站都在用)/ `tw-writing`(跟 zh-tw-humanizer 重疊,描述太像會互搶)/ `humanizer`(英文)/ `apple-hig-expert`(只有指引,UI 規範已定案)/ `adversarial-reviewer` / `code-reviewer` / `self-eval`(已有 scout + code-review)/ `statistical-analyst` / `data-quality-auditor`(已有 senior-data-scientist + `data_audit.py`)/ `zero-hallucination-coder`(已有 strict-api)/ `ship-gate`(會搶 /ship 的觸發)/ `playwright-pro` / `browser-automation`(測試慣例已完整)/ `performance-profiler`(給伺服器用)/ 其餘約 300 支行銷、經營、合規、雲端、專案管理跟這個 App 無關。

**2026-10-17**:6 支更新到 skl 5223088;新裝 `dependency-auditor` / `context-budget`;移除 `sql-database-assistant`(SQLite 只在 `miner.py` / `api.py`,而且每輪由 JSON 重建,用不到)。那次判定**可選、沒裝**的:`performance-profiler` / `pw`(Playwright,本 repo 測試慣例已完整)/ `llm-trading-agent-security`(一半在講加密錢包)/ `env-secrets-manager`(安全掃描仍 FAIL PROMPT-EXFIL)。

**2026-10-07 那次跳過的 9 支**(使用者點名 12 支,只裝 3 支):

| 技能 | 為什麼不裝 |
|---|---|
| `env-secrets-manager` | 安裝器的安全掃描沒過(PROMPT-EXFIL)⛔ 不用 `--no-security-scan` 硬裝;改成實際查一次歷史(見 DECISIONS 2026-10-07) |
| `security-guidance` | 本體是 PreToolUse hook,安裝器只會複製說明檔(hook 不會接上);就算接上,它看到 `.innerHTML =` 就擋,index.html 有上千處 |
| `database-designer` | 選 SQL/NoSQL、設計 schema、migration —— 本 repo 的 SQLite 是每輪重建的中介庫 |
| `api-design-reviewer` / `api-test-suite-builder` / `senior-backend` | 本 repo 沒有對外 REST API(`api.py` 沒接上、`cloud-worker` 是排程 + Telegram) |
| `cost-aware-llm-pipeline` | 整篇是 Anthropic SDK 範例,本站沒用 Claude API;主題跟 `llm-cost-optimizer` 重疊 |
| `prompt-optimizer` | 綁 ECC 生態(對應 ECC 的 skills/commands);改提示詞已有 `senior-prompt-engineer` |
| `oil-ui` | 新介面一律要做三處動效 + 滾動敘事、推銷付費版;跟 CLAUDE.md 的 UI 規範(無框、克制動畫、終端機密度)衝突,設計判斷已有 frontend-design 外掛 |

`scripts/test_skills.mjs` 對這幾支**只檢查** name / 描述相似度 / 撞名，
不要求「⛔ 這支不做」與行數，因為那是本專案寫技能的規範；而專案自己的 5 支**不可**列進那份清單。

**更新**：
```bash
(git -C /tmp/skl pull -q || git clone -q --depth 1 https://github.com/xin7355-collab/skl /tmp/skl)
python3 /tmp/skl/xin-toolkit/skills/app-bootstrap/scripts/bootstrap_app.py update --target . --no-hook
```

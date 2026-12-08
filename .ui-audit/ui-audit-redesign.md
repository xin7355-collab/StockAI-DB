# UI Audit — 改版報告(Phase 2)
Generated: 2026-12-08
版本:散戶 App(index.html)與產業作戰室(pro.html)一起上線 **V83.0.0**(原本計畫作戰室另出 V83.0.1;兩頁同一套代幣、同一輪四驗證 → 併成一版)

## Aesthetic Direction
- **Tone:深色券商風再精緻** —— 藍墨底(`#0b1118`)、slate 三層(底 / 卡 / 浮起)只靠底色深淺分、五階冷灰字、盤勢金當「你現在在這裡」。
- **Rationale:** 每天用的密集型金融終端機,一致與好掃視 > 獨特(`.claude/rules/ui.md`)。翻新只動「顏色 / 對比 / 觸控 / 焦點」,⛔ 動卡片位置與功能。
- **把大膽花在一個地方**:盤勢金(`--gold #f2b544`)只用在「你現在在哪」—— 底部分頁選中、作戰室選中的分頁與子分頁、選取文字。其餘全部安靜。
- ⛔ 不做(本站規則優先於設計技能):外載字型、漸層 / 背景圖 / 彩色陰影、拿掉 emoji、改無框規則、🔴🟢 拿來講風險、改 V44.2 預設字級表。

## 設計代幣(THEME v1,兩頁一字不差)
| 代幣 | 值 | 用途 | 在底 / 卡 / 浮起上的對比 |
|---|---|---|---|
| `--ink` | `#0b1118` | 頁面底色 | — |
| `--slate` | `#121a24` | 卡片 / 面板 | — |
| `--slate2` | `#18222e` | 浮起(chip、次要按鈕) | — |
| `--rule` / `--hair` | `#243142` / `#1a2431` | 有意義的框線 / 分隔線 | — |
| `--t1`…`--t5` | `#e9eef5` `#c6d0dc` `#9fadbe` `#8c99aa` `#8592a3` | 五階文字 | 最淡的 t5 在三層底上都 ≥ 4.5:1 |
| `--up` / `--down` | `#ff5a5f` / `#2cc57a` | 🔴 漲 / 🟢 跌(只講方向) | ≥ 4.5:1 |
| `--gold` | `#f2b544` | 你現在在這裡 | ≥ 4.5:1 |
| `--focus` | `#6cb6ff` | 鍵盤焦點框 | — |
- 套用方式:**一段 CSS 對應到代幣**(同 V77.0.0 無框的做法):`:root .bg-\[\#161b22\]`(0,2,0)贏過 Tailwind 的 `.bg-\[\#161b22\]`(0,1,0);`hover:` 也是 (0,2,0) 而且 Tailwind 插在 `<head>` 最後 → 滑過變亮照舊。⛔ 改任何 class 字串、⛔ 動版面結構。
- 作戰室:原本的 `--bg / --panel / --line / --dim / --dim2 …` 全部改成指向代幣(class 名一個都不改)。

## Issues Addressed
| Diagnosis # | Rule | Action Taken |
|---|---|---|
| P1-1 | color-contrast(作戰室 1,208 處) | `--dim` / `--dim2` 接到 `--t4` / `--t5`(以前 ≈3.2 / ≈2.5:1)→ 全部 ≥ 4.5:1 |
| P1-2 | focus-states | 兩頁都加 `:root :focus-visible{outline:2px solid var(--focus)}`(滑鼠點、手指點不會出現);作戰室以前 5 處 `outline:none` 被蓋過(搜尋框那 1 處本來就有換框色) |
| P1-3 | color-contrast(散戶 App 31 處) | 灰字 400 / 500 / 600 / 700 改讀代幣;`text-gray-700`(1.8:1)併到 t5;白字橘底「庫」標籤 / 賣出鈕 3.6 → 5.2:1;決策台小紅點數字改深字(2.2 → 約 8:1) |
| P1-4 | aria-labels | 頂端 5 顆圖示按鈕補 `aria-label`:搜尋股票・AI 股神・採礦進度・設定・到價提醒 |
| P2-1 | touch-target-size(導覽層級) | 只在觸控螢幕(`pointer: coarse`):選股三個模式鈕、大盤子分頁直接撐到 44px;設定裡的開關 / 展開列用看不見的外擴(樣子不變) |
| P2-2 | press-feedback | 觸控螢幕按下去一律亮一點(`filter:brightness(1.18)`,⛔ 動畫、⛔ 位移);滑鼠照舊 hover |
| P4-1 | consistency(兩頁兩套顏色) | 同一份 THEME v1;作戰室拿掉背景光暈(`body::before`),選中的分頁從藍色改成盤勢金,跟 App 底部分頁一致 |
| P4-2 | 左色條顏色統一 | **刻意不做**:左色條的顏色本身在講「這一節是哪一種事」(ui.md 三種 tone 只有顏色不同),統一 = 拿掉資訊 |
| P5-1 | text-wrap(庫存標題列) | `flex-wrap:wrap; white-space:nowrap` → 不再「庫存 / 股」「點看說 / 明」一個字一行,放不下整塊換行 |
| P6-1 | semantic-tokens | 散戶 App 1,550+ 處寫死的色碼不用改,一段對應全部接到代幣;作戰室變數接到同一份 |
| P6-2 | min-font-size | **沒動**:V44.2 預設字級表 ⛔ 不可改(ui.md:「刻意只補 large/xl,不動預設值」);作戰室的小字是密集表格(實測總表 167、法說會 79),要改字級得逐頁重排 → 留到下一輪 |
| — | numeric-alignment | `.font-mono` / `.mono` 加 `tabular-nums` |

## Files Changed
| File | Change Summary |
|---|---|
| index.html | `<style>` 最後一段「🎨 V83.0.0 外觀翻新」(THEME v1 + 對應 + 焦點框 + 觸控 + 庫存標題列);灰字 500 / 600 與無框分隔線改讀代幣;頂端 5 顆按鈕 `aria-label`;版本 V83.0.0 |
| pro.html | `<style>` 開頭同一份 THEME v1 + 舊變數改指向代幣;樣式表最後一段翻新(選中 = 盤勢金、拿掉光暈、焦點框、tabular-nums);`VER` V83.0.0 |
| scripts/test_theme.mjs(新) | 代幣守門:兩份一字不差、對比、規則面、真瀏覽器 computed、三種注入 |
| scripts/test_contrast.mjs | 「覆寫有贏過 Tailwind」那條改成跟代幣比(⛔ 釘舊色碼 `#8b949e`) |
| scripts/fourcheck.txt / docs/FOURCHECK.md | 加 test_theme |
| scripts/run_fourcheck.py | 沙箱瀏覽器換版本(1194 → 1243)時自動接上;少 Python 套件時提醒 |
| CHANGELOG.md | 搬 V81.0.2(App 內保留 80 筆) |

## Design Decisions
- **為什麼盤勢金而不是藍**:App 的分段鈕(大盤 / 選股)本來就是金色系;底部分頁以前選中是藍,跟連結的藍撞在一起。金色只給「位置」,連結照舊藍。
- **為什麼灰字 600 / 700 同一階**:要每一階都 ≥ 4.5:1,最淡那階就只能到 t5;700 的「分隔點」跟著變亮一點,可接受。
- **為什麼觸控放大只在 `pointer: coarse`**:桌機版面密,⛔ 吃掉空間;手機才需要 44px。
- **橘底改深一階**:白字在 `#ea580c` 上 3.6:1 → `#c2410c` 5.2:1;hover 的 `orange-500` 照舊(滑過變亮)。

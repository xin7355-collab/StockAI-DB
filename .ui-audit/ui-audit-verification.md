# UI Audit — 驗證報告(Phase 3)
Generated: 2026-12-08
版本:V83.0.0(已上線:gh-pages 的 `_APP_VERSION` 與作戰室 `VER` 都是 V83.0.0)

量測:`scripts/ui_snap.mjs`(390×844,觸控模式;Tailwind 用本機 3.4.19 編、ECharts 5.5.0 同版、資料 = fetch_testdata)。
全頁:散戶 App 17 頁 `.ui-audit/shots/before` → `after2`;作戰室 9 頁 `before_pro` → `after_pro`。
對照截圖(dpr 2):`.ui-audit/shots/compare/*.png`(左改版前 V82.8.3、右改版後 V83.0.0)。

## Before / After Comparison
| Diagnosis # | Rule | Severity | Status | Notes |
|---|---|---|---|---|
| P1-1 | color-contrast(作戰室) | CRITICAL | FIXED | 1,208 → **5**(剩成績單 4 段 4.45:1、專欄 1 段 4.13:1,都是彩色底上的 9~11px 字) |
| P1-2 | focus-states | CRITICAL | FIXED | 兩頁 `:focus-visible` 2px `--focus` 框;`test_theme ④` 真的按 Tab 量到 2px solid rgb(108,182,255) |
| P1-3 | color-contrast(散戶 App) | HIGH | IMPROVED | 31 → **12**(灰字全過;剩的是彩色 chip / 半透明字:籌碼頁 4、基本頁 2、策略頁 2、K 線 1、大盤 1、設定 2) |
| P1-4 | aria-labels | MEDIUM | FIXED | 頂端 5 顆圖示按鈕都有名字(`test_theme ④` 數 ≥ 5) |
| P2-1 | touch-target-size(導覽層級) | HIGH | IMPROVED | 可點 < 44px 422 → 413、中心 ±21px 點不到 147 → 138(選股三個模式鈕 7 → 4、板塊輪動 17 → 11);設定裡的開關用看不見的外擴(量測受彈窗蓋住頂端列影響,數字沒變) |
| P2-2 | press-feedback | LOW | FIXED | 觸控螢幕按下去一律亮一點(⛔ 動畫 / 位移) |
| P4-1 | consistency(兩頁兩套顏色) | HIGH | FIXED | 同一份 THEME v1(`test_theme ①` 逐字比對);選中 = 盤勢金兩頁一致 |
| P4-2 | 左色條顏色統一 | MEDIUM | UNCHANGED(刻意) | 顏色在講「這一節是哪種事」,統一 = 拿掉資訊 |
| P5-1 | text-wrap(庫存標題列) | MEDIUM | FIXED | `test_theme ④` 量到 `nowrap` + `wrap` |
| P6-1 | semantic-tokens | HIGH | FIXED | 散戶 App 1,550+ 處寫死的色碼經一段 CSS 接到代幣;作戰室舊變數指向代幣 |
| P6-2 | min-font-size | MEDIUM | UNCHANGED | 133 / 307 處 < 10px;預設字級表 ⛔ 可改(ui.md),作戰室密集表格要逐頁重排 → 下一輪 |
| P3-1 | build-css(Tailwind Play CDN) | LOW | UNCHANGED(不在範圍) | 要動部署流程 |

6 頁 dpr 2 對照(同一份資料):對比不夠 224 → **2**;< 10px 173 → 173;可點 < 44px 402 → 402;點不準 71 → 71;橫向溢出 0 → 0。

## Score
- **Issues in scope:** 11
- **Fixed:** 7(P1-1、P1-2、P1-4、P2-2、P4-1、P5-1、P6-1)
- **Improved:** 2(P1-3、P2-1)
- **Unchanged:** 2(P4-2 刻意不做、P6-2 規則凍結)
- **Regressed:** 0

## Regressions
- 無。四驗證 **350 / 350** 通過(含新的 `test_theme` 與 `test_noframe` / `test_contrast` / `test_tap44` / `test_prohtml`);兩頁 pageerror 0;橫向溢出 0。
- `test_theme` 三種注入(拿掉對應 / 只改作戰室一個代幣 / 淡字改回舊值)全部叫得出來。

## New Issues Introduced
- 無。過程中四驗證紅過的 4 條都不是這版造成的:
  - 2 條是容器少了 `origin/data`(環境)
  - 2 條(`test_fishapp ⓛ`、`test_deckfin ③b`)是今天的真資料混進合成情境。把 origin/main 原版放在同一份資料旁一樣紅;已改成自洽的合成資料,注入「補魚」照樣紅。

## 沒驗到的
- iPhone / Android 真機的樣子(沙箱只有 Chromium;iOS Safari 的字型與顏色渲染可能略有不同)
- 正式網站經 CDN 載入 Tailwind 的樣子(沙箱用本機編的同版 Tailwind,理論上相同)
- 讀屏軟體實際朗讀 aria-label

## Verdict
**PASS** —— 沒有退步,已上線。

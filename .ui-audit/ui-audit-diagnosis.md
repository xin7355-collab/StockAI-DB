# UI Audit — 診斷報告(Phase 1)
Generated: 2026-12-08
Project: StockAI-DB(散戶救星 index.html + 產業作戰室 pro.html)
Stack: 純 HTML 單檔;index.html = Tailwind v3 Play CDN(沒有自訂設定)+ ECharts 5.5.0 + 大量 inline style;pro.html = 自己的 CSS 變數(沒有 Tailwind)

範圍(使用者 2026-12-08 選定):兩頁都改・**外觀翻新**(顏色 / 字級 / 間距 / 觸控 / 對比;卡片位置與功能不動)・**深色券商風再精緻**。
最高原則:CLAUDE.md 與 `.claude/rules/ui.md` 優先於任何設計技能的建議。

量測工具:`node scripts/ui_snap.mjs`(沙箱連不到 Tailwind / jsDelivr CDN → 用 tools/ui 本機編的 Tailwind CSS 與同版 ECharts;資料 = fetch_testdata)。
基準截圖與數字:`.ui-audit/shots/before/`(散戶 App 17 頁)、`.ui-audit/shots/before_pro/`(作戰室 9 頁),390×844。

## Summary
| | 散戶 App(17 頁) | 作戰室(9 頁) |
|---|---|---|
| 文字對比 < 4.5:1(大字 < 3:1) | **31** | **1,208**(法說會 562、成績單 184、選哪一套 120、實測總表 108) |
| 字 < 10px | 133(消息面 78) | 307(實測總表 167、法說會 79) |
| 看得見的可點元素 < 44×44 | 422(設定 115、板塊輪動 83) | 627(實測總表 219、板塊輪動 165) |
| 橫向溢出(scrollTo(80,0)) | 0 | 0 |
| 鍵盤焦點框 `:focus-visible` | **0 條規則** | 1 條(另有 5 處 `outline:none`) |
| `aria-label` | **0 處** | 12 處 |
| 設計代幣 | **沒有**(`bg-[#0d1117]` ×409、`bg-[#161b22]` ×299、`border-[#30363d]` ×630、`border-[#21262d]` ×212 直接寫在 class) | 有 `:root` 變數,但跟散戶 App 不是同一套(底色 `#070b12` vs `#0d1117`),`--bg2` 用了沒定義 |

- Critical:2(作戰室淡灰字對比、散戶 App 沒有焦點框)・High:3・Medium:4・Low:2

## Design System Recommendation(ui-ux-pro-max `--design-system`,已依本站規則過濾)
- 採用:深色(OLED 系)藍黑底、slate 灰階分層(底 / 卡 / 線)、文字對比 ≥ 4.5:1、看得見的焦點框、減少動畫。
- ⛔ 不採用:「綠色 = 上漲」(美股慣例;台股 🔴 漲 🟢 跌)、外載 Fira 字型(⛔ 外載字型;中文字型也不能這樣載)、「不用 emoji 當圖示」(使用者 V25.8 明示保留 emoji)。

## Findings by Priority

### P1: Accessibility(CRITICAL)
| # | Rule | File | Current | Required | Severity |
|---|---|---|---|---|---|
| P1-1 | color-contrast | pro.html `:root` `--dim #5a6577` / `--dim2 #495669` 在 `--bg #070b12` | ≈3.2:1 / ≈2.5:1(1,208 處) | ≥ 4.5:1 | CRITICAL |
| P1-2 | focus-states | index.html 沒有任何 `:focus-visible`;pro.html 5 處 `outline:none` | 鍵盤 / 外接鍵盤看不到目前在哪 | 2px 焦點框 | CRITICAL |
| P1-3 | color-contrast | index.html 31 處(彩色字疊在彩色底、灰字疊在 `#21262d`) | 最低 ≈2.9:1 | ≥ 4.5:1 | HIGH |
| P1-4 | aria-labels | index.html 頂端圖示按鈕(🔍 SVG、🔔 SVG)沒有 `aria-label`,只有部分 `title` | 讀屏軟體只讀「按鈕」 | 每顆圖示按鈕有名字 | MEDIUM |

### P2: Touch & Interaction(HIGH)
| # | Rule | Where | Current | Required | Severity |
|---|---|---|---|---|---|
| P2-1 | touch-target-size | 設定裡的切換 / 選項、板塊輪動的篩選鈕、作戰室實測總表與板塊輪動的小按鈕 | 散戶 App 422、作戰室 627 個 < 44px | 導覽層級的按鈕 ≥ 44px(`test_tap44` 已釘頂端列與底部分頁) | HIGH |
| P2-2 | press-feedback | 按鈕按下沒有一致的回饋(有的變色、有的沒有) | 不一致 | 一致的 hover / active | LOW |

### P3: Performance
| # | Rule | Where | Note | Severity |
|---|---|---|---|---|
| P3-1 | build-css | index.html 用 Tailwind **Play CDN**(瀏覽器現場編譯) | Tailwind 官方說 Play CDN 不是給正式環境用的;改成預先編好的 CSS 會更快,但要動部署流程 → **不在這次範圍**,列為後續 | LOW |

### P4: Style Selection(HIGH)
| # | Rule | Where | Note | Severity |
|---|---|---|---|---|
| P4-1 | consistency | 兩頁兩套顏色(散戶 App GitHub 深色、作戰室更深更藍) | 從 App 點「產」進作戰室像換了一個 App | HIGH |
| P4-2 | consistency | 散戶 App 左色條(`border-l-4`)用了青 / 黃 / 藍 / 灰 / 橘多種,框線顏色 `#30363d` / 琥珀 / 彩色並存 | 左色條是 ui.md 保留的「這一節有事」→ 只統一色階與粗細,⛔ 拿掉 | MEDIUM |

### P5: Layout & Responsive
| # | Rule | Where | Note | Severity |
|---|---|---|---|---|
| P5-1 | text-wrap | 庫存頁標題列:「庫存股」斷成兩行、「📖 點看說明」斷成「點看說 / 明」、「勝率鏡子 還沒紀錄」擠成兩行 | 窄欄沒有 `white-space:nowrap` / `min-width:0` | MEDIUM |
| — | horizontal-scroll | 兩頁 0 | ✅ | — |

### P6: Typography & Color(HIGH)
| # | Rule | Where | Note | Severity |
|---|---|---|---|---|
| P6-1 | semantic-tokens | index.html 沒有代幣,1,550+ 處直接寫色碼 | 改顏色要改上千處 → 用「一條 CSS 對應到代幣」(同 V77.0.0 無框做法) | HIGH |
| P6-2 | min-font-size | 散戶 App 133、作戰室 307 處 < 10px | 字級表(ui.md)預設 8→9、9→10;作戰室沒有字級設定 | MEDIUM |
| P6-3 | numeric-alignment | 數字用 `font-mono`(等寬,本來就對齊)✅;作戰室 `--mono` 同 | — | — |

### P7: Animation
- `prefers-reduced-motion` 兩頁都有處理(index.html L641、`test_reducedmotion`)✅

### P8: Forms & Feedback
- 庫存輸入框 ≥ 16px(iOS 不會自動放大,`test_invmodal`)✅;空狀態有寫(「目前無庫存部位」)✅

### P9: Navigation
- 返回堆疊 `navStack` ✅;作戰室深連結 `?tab=` ✅

### P10: Charts & Data
- ECharts 圖上文字有底色(ui.md 規則)✅;不在這次範圍

## Files Scanned
- index.html(`<style>` L277–664、頂端列 L1703–1741、底部分頁 L3601–3615、設定 L921)
- pro.html(`<style>` L40–1067、`:root` L41–46、`PRO.NAV` L2849)
- 量測:`scripts/ui_snap.mjs` → `.ui-audit/shots/before*/metrics.json`

## 這次要處理的(依使用者選的範圍)
P1-1、P1-2、P1-3、P1-4、P2-1(導覽層級)、P2-2、P4-1、P4-2、P5-1、P6-1、P6-2。⛔ 不處理:P3-1(要動部署)、卡片位置與功能。

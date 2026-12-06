#!/usr/bin/env bash
# 🔄 V82.8.2 對照:四套出場「照最近成績自動換」vs 固定吊燈 vs 隨機 —— V77.7.6 那一題(docs/DECISIONS.md「情勢變了自動換」)在現在的資料上重跑。
#   .claude/rules/strategy.md:「下次有人提『自動換策略』,先重跑這支,別直接做」。EXP-20261206-01 只換資金去向、⛔ 換出場;這支只確認舊結論(固定一套 ≥ 自動換)還在。
#   設定照當時:600 檔(分層抽樣)・🧬 位階 85 / 波動 60・每天 2 檔・每筆 15 萬・四套都空頭不買(FILTER=bear60)・17 條起點(間距 5)。
#   需要:RP(d16)、T(工作資料夾)。產物:$T/out/ctrl.json + ctrl.txt
set -o pipefail
source scripts/regime_wf.sh
export NSYM=${CTRL_NSYM:-600}
rg_base_env
unset EXIT MAXD
export SELF=high+hivolat FILTER=bear60
RULES="chand2:20 trail8:20 don20:20 don40:40"
C="$T/ctrl"; mkdir -p "$C"
# ① 每一套:建交易快取 + 固定用那一套的影子帳戶成交(起點 240)
pids=""; rc=0
for r in $RULES; do
  ex=${r%%:*}; md=${r##*:}
  EXIT=$ex MAXD=$md TRADES_CACHE="$C/c_$ex.json" WARMUP=240 TAKEN_OUT="$C/taken_$ex.json" node --max-old-space-size=3500 scripts/portfolio_backtest.mjs "$NSYM" 2 > "$C/build_$ex.log" 2>&1 &
  pids="$pids $!"
done
for p in $pids; do wait "$p" || rc=1; done
for r in $RULES; do ex=${r%%:*}; echo "── $ex"; grep -aE "總損益|實際成交|最大回撤" "$C/build_$ex.log" | tail -3; done
[ "$rc" -eq 0 ] || { tail -20 "$C"/build_*.log; rg_fail "對照:有一套的快取沒建成"; }
echo "🧱 四套快取・$(rg_sec)"
SC=""; TK=""
for r in $RULES; do ex=${r%%:*}; SC="$SC$r=$C/c_$ex.json,"; TK="$TK$r=$C/taken_$ex.json,"; done
SC=${SC%,}; TK=${TK%,}
# ② 排程:每月看過去 6 個月 / 每年看過去 12 個月(影子帳戶實現損益)・隨機亂換・固定吊燈
SIGNAL=taken TAKENS="$TK" L=6 node scripts/exit_switch_probe.mjs "$C/s_t6.json" || rg_fail "排程 t6 失敗"
SIGNAL=taken TAKENS="$TK" L=12 STEP=12 node scripts/exit_switch_probe.mjs "$C/s_y12.json" || rg_fail "排程 y12 失敗"
SCHED_CACHES="$SC" MODE=sham node scripts/exit_switch_probe.mjs "$C/s_sham.json" || rg_fail "排程 sham 失敗"
SCHED_CACHES="$SC" MODE=fixed:chand2:20 node scripts/exit_switch_probe.mjs "$C/s_fix.json" || rg_fail "排程 fix 失敗"
# ③ 四種排程 × 兩段 × 17 條(4 個一起跑)
WAI=$(node -e "const c=JSON.parse(require('fs').readFileSync(process.argv[1]+'/^TWII.json','utf8')).filter(r=>+r.close>0).map(r=>String(r.date).replace(/\\//g,'-').slice(0,10));console.log(c.findIndex(d=>d>='2022-09-16'))" "$RP")
: > "$C/jobs.txt"
for m in fix t6 y12 sham; do for k in $(seq 0 16); do
  echo "$m long $((240 + 5 * k))" >> "$C/jobs.txt"; echo "$m ai $((WAI + 5 * k))" >> "$C/jobs.txt"
done; done
export C SC
run_one () { # 排程 段 起點
  EXIT_SCHED="$C/s_$1.json" SCHED_CACHES="$SC" WARMUP="$3" SUMMARY_OUT="$C/r_$1_$2_$3.json" EXIT=chand2 MAXD=20 node --max-old-space-size=3200 scripts/portfolio_backtest.mjs "$NSYM" 2 > "$C/run_$1_$2_$3.log" 2>&1 || { echo "FAIL $1 $2 $3"; tail -5 "$C/run_$1_$2_$3.log"; return 1; }
}
export -f run_one
xargs -P 4 -L 1 bash -c 'run_one $0 $1 $2' < "$C/jobs.txt" || rg_fail "對照:有幾條沒跑成"
echo "🏁 136 條・$(rg_sec)"
# ④ 彙整:每一種排程的總獲利(萬)中位、跟固定吊燈配對贏幾條
node -e "
const fs=require('fs'),C=process.argv[1],out=process.argv[2];
const med=a=>{const s=a.slice().sort((x,y)=>x-y),n=s.length;return n%2?s[(n-1)/2]:(s[n/2-1]+s[n/2])/2;};
const R={};
for(const f of fs.readdirSync(C)){const m=/^r_(\w+?)_(long|ai)_(\d+)\.json$/.exec(f);if(!m)continue;const j=JSON.parse(fs.readFileSync(C+'/'+f,'utf8'));((R[m[2]]||={})[m[1]]||={})[m[3]]={cum:j.cum,dd:j.dd,sched:(j.sched||{}).taken||null};}
const o={},L=[];
for(const w of ['ai','long']){o[w]={};const fx=R[w].fix;
  for(const m of ['fix','t6','y12','sham']){const r=R[w][m],ks=Object.keys(r);if(ks.length!==17)throw new Error(w+' '+m+' 只有 '+ks.length+' 條');
    o[w][m]={cum:Math.round(med(ks.map(k=>r[k].cum))/1e4),dd:+med(ks.map(k=>r[k].dd)).toFixed(1),win:m==='fix'?null:ks.filter(k=>r[k].cum>fx[k].cum).length};}
  L.push((w==='ai'?'近 4 年':'16 年')+'(600 檔・17 條中位,萬):固定吊燈 '+o[w].fix.cum+'(回撤 '+o[w].fix.dd+'%)・每月看 6 個月 '+o[w].t6.cum+'(贏 '+o[w].t6.win+'/17)・每年看 12 個月 '+o[w].y12.cum+'(贏 '+o[w].y12.win+'/17)・隨機亂換 '+o[w].sham.cum+'(贏 '+o[w].sham.win+'/17)');}
const hold=['ai','long'].every(w=>o[w].t6.win<12&&o[w].y12.win<12);
L.unshift('🔄 對照(自動換出場 vs 固定吊燈):'+(hold?'舊結論還在 —— 自動換在兩段都沒有 ≥12/17 贏過固定吊燈':'⚠️ 跟舊結論不一樣,有一種自動換在某一段 ≥12/17 贏過固定吊燈(要另外看)'));
fs.writeFileSync(out+'/ctrl.json',JSON.stringify({asof:new Date().toISOString().slice(0,10),hold,res:o}));fs.writeFileSync(out+'/ctrl.txt',L.join('\n')+'\n');console.log(L.join('\n'));
" "$C" "$T/out" || rg_fail "對照:彙整失敗"

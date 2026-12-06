#!/usr/bin/env bash
# 🧭 V82.8.2 「照情境自動切換」三題(EXP-20261206-01 / -02 / -03)的共用步驟
#   .github/workflows/regime_wf.yml 與本機小規模試跑 `source` 同一份(⛔ 兩邊各寫一份 —— 本機驗過的才是 CI 跑的)。
# 需要的環境變數:
#   RP    資料包資料夾(research_pack 的 d16;2004~2010 用截到 2010-12-31 的 d04)
#   T     工作資料夾(快取 / 名單 / 觸發 / 逐日市值 / 統計都放這裡)
#   NSYM  幾檔(正式 = 9999 全市場;本機試跑 200)
#   EXIT / HALFREL  題 B 的賣法(不設 = 吊燈 ATR 2 倍 chand2)
#   RG_W0 名單從第幾個交易日開始排(不設 = 251;2004~2010 用 240)
set -o pipefail

rg_fail () { echo "::error::$1"; exit 1; }
RG_T0=$(date +%s); rg_sec () { echo "$(( $(date +%s) - RG_T0 ))s"; }

# 看板 🅿️ 的固定設定(docs/PROBES.md「照 App 實際怎麼買」)
rg_base_env () {
  [ -f "$RP/^TWII.json" ] || rg_fail "RP=$RP 沒有 ^TWII.json"
  export DATA_DIR="$RP" DIV_TRADES="$RP/_div16.json" DIV="$RP/_div0050.json" BENCH0050="$RP/_bench0050.json"
  export LOT=150000 STOPFILL=close EXIT="${EXIT:-chand2}" MAXD=20 RANK_MIN=85 VOLAT_MIN=60
  mkdir -p "$T/eq" "$T/out" "$T/log" "$T/days"
  echo "🖥️ $(nproc) 核心・記憶體 $(free -m | awk '/Mem:/{print $2}') MB・EXIT=$EXIT${HALFREL:+・HALFREL=1}・$NSYM 檔"
}

# ① 交易快取:4 片平行 → 合併(⛔ 每一片的結束碼都要檢查)
rg_cache () {
  local pids="" rc=0 k p
  for k in 0 1 2 3; do
    SELF=high+hivolat ALLFIRE=1 WARMUP=251 SHARD=$k/4 TRADES_CACHE="$T/tc.s$k.ndjson" node --max-old-space-size="${RG_MEM_SHARD:-3500}" scripts/portfolio_backtest.mjs "$NSYM" 2 > "$T/log/tc.s$k.log" 2>&1 &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || rc=1; done
  for k in 0 1 2 3; do echo "── 片 $k"; tail -c 300 "$T/log/tc.s$k.log"; echo; done
  [ "$rc" -eq 0 ] || rg_fail "交易快取有一片失敗"
  node --max-old-space-size=6000 scripts/merge_trades_cache.mjs "$T/tc.ndjson" "$T/tc.s0.ndjson" "$T/tc.s1.ndjson" "$T/tc.s2.ndjson" "$T/tc.s3.ndjson" | tail -3 || rg_fail "交易快取合併失敗"
  rm -f "$T"/tc.s?.ndjson
  echo "🧱 交易快取 $(du -h "$T/tc.ndjson" | cut -f1)・$(rg_sec)"
}

# 模擬階段共用(名單 / 17 條都要)
rg_sim_env () { export TRADES_CACHE="$T/tc.ndjson" ALLFIRE=1 GATE=lb CLIFF=20 STATS_WIN=1200 MIN_MKT_N=0 MIN_N=8 LB_Z=0 LB_TOP=99 LISTK=2 FILTER=; }

# ② 每一晚的名單(前 60 筆)③ 判明天會不會觸發(App 自己的偵測器,4 片;TOPN 一定要 60)
rg_lists () {
  SELF=high+hivolat+nobear PARK= LIST_DUMP="$T/dump.ndjson" LIST_DUMP_N=60 WARMUP="${RG_W0:-251}" node --max-old-space-size="${RG_MEM:-6000}" scripts/portfolio_backtest.mjs "$NSYM" 2 > "$T/log/lists.log" 2>&1 || { tail -30 "$T/log/lists.log"; rg_fail "名單那一步失敗"; }
  tail -4 "$T/log/lists.log"
  [ -s "$T/dump.ndjson" ] || rg_fail "名單沒產出"
  echo "🧾 名單 $(wc -l < "$T/dump.ndjson") 晚・$(rg_sec)"
  local pids="" rc=0 k p
  for k in 0 1 2 3; do
    HTML_DIR=. TOPN=60 SHARD=$k/4 node scripts/list_trig.mjs "$T/dump.ndjson" "$T/trig.s$k.ndjson" > "$T/log/trig.s$k.log" 2>&1 &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || rc=1; done
  for k in 0 1 2 3; do tail -c 200 "$T/log/trig.s$k.log"; echo; done
  [ "$rc" -eq 0 ] || rg_fail "判觸發有一片失敗"
  cat "$T/trig.s0.ndjson" "$T/trig.s1.ndjson" "$T/trig.s2.ndjson" "$T/trig.s3.ndjson" > "$T/trig.ndjson"
  rm -f "$T"/trig.s?.ndjson
  echo "🎯 判了 $(wc -l < "$T/trig.ndjson") 筆・$(rg_sec)"
}

# 情境日期檔 + 撿便宜批次檔(幾秒)
rg_aux () {
  node scripts/regime_days.mjs "$RP" "$T/days" || rg_fail "情境日期檔失敗"
  cp "$T/days/regime_days.json" "$T/out/regime_days.json"
  DATA_DIR="$RP" DIV="$RP/_div16.json" node --max-old-space-size=6000 scripts/regime_dip.mjs "$T/dip.json" || rg_fail "撿便宜批次檔失敗"
}

# 起點清單:rg_ws long,ai → 兩段各 17 條(間距 3);d04 = 第 240 個交易日起
rg_ws () {
  node -e "
const c=JSON.parse(require('fs').readFileSync(process.argv[1]+'/^TWII.json','utf8')).filter(r=>+r.close>0).map(r=>String(r.date).replace(/\\//g,'-').slice(0,10));
const s=k=>k==='d04'?240:c.findIndex(d=>d>=(k==='long'?'2011-01-03':'2022-09-16'));
const o=process.argv[2].split(',').flatMap(k=>{const a=s(k);if(a<60)throw new Error('起點不對 '+k+' '+a);return Array.from({length:17},(_,i)=>a+3*i);});
console.log(o.join(','));" "$RP" "$1"
}
# 安慰劑的平移量:交易日數 × j / 7
rg_shift () { node -e "const L=JSON.parse(require('fs').readFileSync(process.argv[1]+'/^TWII.json','utf8')).filter(r=>+r.close>0).length;console.log(Math.floor(L*(+process.argv[2])/7))" "$RP" "$1"; }

# 一組 → 比現行 🅿️(B0)多加哪些開關
rg_set_env () {
  local A1="BEAR_MODE=cash BEAR_LAG=1"
  case "$1" in
    B0|H5|H8|H10|T8|T12) ;;
    A1|H5_A1|H8_A1|H10_A1|T8_A1|T12_A1) echo "$A1" ;;
    A2) echo "$A1 DIP=$T/dip.json" ;;
    A1x) echo "DAYGATE=$T/days/bear.json DAYGATE_MODE=cash" ;;
    HOTa) echo "$A1 DAYGATE=$T/days/hot.json DAYGATE_MODE=half" ;;
    HOTb) echo "$A1 DAYGATE=$T/days/hot.json" ;;
    HOTc) echo "$A1 DAYGATE=$T/days/hot.json DAYGATE_MODE=parkhalf" ;;
    RNGa) echo "$A1 DAYGATE=$T/days/rng.json DAYGATE_MODE=half" ;;
    RNGb) echo "$A1 DAYGATE=$T/days/rng.json" ;;
    RNGc) echo "$A1 DAYGATE=$T/days/rng.json DAYGATE_MODE=parkhalf" ;;
    *) rg_fail "不認得的組 $1" ;;
  esac
}

# 題 B 的賣法 → EXIT(+ 先賣一半那三種的錢當天回來)
rg_exit_env () {
  case "$1" in
    H5) export EXIT=chand2be5half5 HALFREL=1 ;;
    H8) export EXIT=chand2be8half8 HALFREL=1 ;;
    H10) export EXIT=chand2be10half10 HALFREL=1 ;;
    T8) export EXIT=chand2tp8 ;;
    T12) export EXIT=chand2tp12 ;;
    *) rg_fail "不認得的賣法 $1" ;;
  esac
}

# ④ 跑一組:rg_board <輸出名> <起點清單> [照哪一組的開關(不給 = 輸出名)] [檔名前綴] [再多加的 KEY=VAL …]
#   → $T/eq/<輸出名>/eq_<前綴>{W}.json + sum_<前綴>{W}.json
rg_board () {
  local n=$1 W=$2 grp=${3:-$1} tag=${4:-} ex; shift 2; [ $# -gt 0 ] && shift; [ $# -gt 0 ] && shift
  ex=$(rg_set_env "$grp") || rg_fail "不認得的組 $grp"   # ⛔ 寫在 $(…) 裡面的 exit 只離開子殼 → 先在這裡擋(打錯組名 ⛔ 安靜地跑成 B0)
  mkdir -p "$T/eq/$n"
  # shellcheck disable=SC2086
  env $ex "$@" SELF=high+hivolat+nobear LIST_TRIG="$T/trig.ndjson" PARK=idle NOLOCK=1 WARMUPS="$W" \
      EQUITY_OUT="$T/eq/$n/eq_${tag}{W}.json" SUMMARY_OUT="$T/eq/$n/sum_${tag}{W}.json" \
      node --max-old-space-size="${RG_MEM:-7000}" scripts/portfolio_backtest.mjs "$NSYM" 2 > "$T/log/$n$tag.log" 2>&1 || { tail -30 "$T/log/$n$tag.log"; rg_fail "$n$tag 失敗"; }
  # ⛔ log 裡沒有這幾種行(B0 / T8 / T12)grep 回 1 → GitHub 的 bash(-e -o pipefail)會在這裡一聲不響地整個結束(12/06 第一輪 2004~2010 就這樣倒)
  { grep -aE "^(🐻|🚦|🌡️|📉 DIP:|💵 HALFREL)" "$T/log/$n$tag.log" || true; } | tail -4
  echo "✅ $n$tag・$(rg_sec)"
}

# 統計:rg_stats <輸出名> <段…>(RG_POOL=1 = 安慰劑幾種平移混在一起)
rg_stats () {
  local n=$1 w; shift
  for w in "$@"; do
    node scripts/regime_gate.mjs stats "$T/eq/$n" "$RP" "$T/out/${n}__$w.json" --win "$w" ${RG_POOL:+--pool} || rg_fail "$n $w 統計失敗"
  done
}

# 把 2004~2010 的資料包截到 2010-12-31(只留那一段 → 快取只要掃 7 年)
rg_cut04 () {
  node -e "
const fs=require('fs'),path=require('path'),[src,dst,to]=process.argv.slice(1);
fs.mkdirSync(dst,{recursive:true});let n=0;
for(const f of fs.readdirSync(src)){const p=path.join(src,f);
  if(!f.endsWith('.json')||f==='MANIFEST.json'||f.startsWith('_div')||f==='industry_map.json'||f==='stock_names.json'){fs.copyFileSync(p,path.join(dst,f));continue;}
  let j;try{j=JSON.parse(fs.readFileSync(p,'utf8'));}catch(_){continue;}
  if(!Array.isArray(j)){fs.copyFileSync(p,path.join(dst,f));continue;}
  const r=j.filter(x=>String(x.date||'').replace(/\\//g,'-').slice(0,10)<=to);
  if(r.length){fs.writeFileSync(path.join(dst,f),JSON.stringify(r));n++;}
}
console.log('✂️ 截到 '+to+':'+n+' 檔');" "$1" "$2" "${3:-2010-12-31}"
}

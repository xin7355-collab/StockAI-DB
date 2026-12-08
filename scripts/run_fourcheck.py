#!/usr/bin/env python3
"""每次 push main 前必跑的「四驗證」—— 平行跑 scripts/fourcheck.txt 的每一條。

用法:
  python3 scripts/run_fourcheck.py                 # 全部跑(預設平行 6 條)
  python3 scripts/run_fourcheck.py -j 10           # 平行 10 條
  python3 scripts/run_fourcheck.py --only release_gate --only test_dupnum   # 只跑指令裡含這些字的
  python3 scripts/run_fourcheck.py --list          # 只列出清單
  python3 scripts/run_fourcheck.py --logdir /tmp/fc   # log 放哪(預設 /tmp/fourcheck_logs)

每一條的輸出存成 logdir/NNN.log;最後列出失敗的(含 log 最後幾行)。有失敗 → exit 1。
⚠️ 有些測試要真的採礦產物 → 先跑 `bash scripts/fetch_testdata.sh`(取完 `git status` 不該看到 data/ 有變動)。
清單的說明與每條的用意:docs/FOURCHECK.md。
"""
import argparse
import glob
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIST = ROOT / 'scripts' / 'fourcheck.txt'


def load(path=LIST):
    cmds = []
    for ln in path.read_text(encoding='utf-8').split('\n'):
        s = ln.strip()
        if s and not s.startswith('#'):
            cmds.append(s)
    return cmds


LEGACY_CHROME = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'


def ensure_browser():
    """🌐 2026-12-08 雲端沙箱換了瀏覽器版本(chromium-1194 → 1243,資料夾也從 chrome-linux 變 chrome-linux64)
    → 270 多支測試寫死的 /opt/pw-browsers/chromium-1194/… 不在了,一開瀏覽器就失敗(0.5 秒假紅一整排)。
    ⭐ 一處處理、⛔ 不去改 270 支測試:① 設 PW_CHROMIUM(認這個變數的測試用它)② 在舊路徑建一個連到現有瀏覽器的連結
    (寫死路徑的那些)。舊路徑本來就在 / 已經設了 PW_CHROMIUM → 什麼都不做。回傳要印的一行說明。"""
    if os.path.exists(LEGACY_CHROME):
        return ''
    cands = [os.environ.get('PW_CHROMIUM') or '', '/opt/pw-browsers/chromium']
    cands += sorted(glob.glob('/opt/pw-browsers/chromium-*/chrome-linux*/chrome'), reverse=True)
    real = next((os.path.realpath(c) for c in cands if c and os.path.exists(c)), '')
    if not real:
        return '⚠️ 找不到瀏覽器(/opt/pw-browsers 底下沒有 chromium)→ 開瀏覽器的測試會全紅'
    os.environ.setdefault('PW_CHROMIUM', real)
    try:
        os.makedirs(os.path.dirname(LEGACY_CHROME), exist_ok=True)
        os.symlink(real, LEGACY_CHROME)
        return f'🌐 舊瀏覽器路徑不在 → PW_CHROMIUM={real},並在舊路徑建了連結'
    except OSError as e:
        return f'⚠️ 舊瀏覽器路徑不在,PW_CHROMIUM={real};連結建不起來({e.__class__.__name__})→ 寫死路徑的測試會紅'


def missing_py():
    """🐍 測試會 import 採礦程式(requests / pandas…)→ 新開的沙箱沒裝就一整排 0.1 秒假紅。只提醒,⛔ 自己裝。"""
    miss = []
    for m in ('requests', 'pandas', 'numpy', 'bs4', 'feedparser', 'yfinance'):
        try:
            __import__(m)
        except Exception:
            miss.append(m)
    return miss


def run_one(idx, cmd, logdir, timeout):
    t0 = time.time()
    log = logdir / f'{idx:03d}.log'
    try:
        p = subprocess.run(['bash', '-c', cmd], cwd=ROOT, capture_output=True, text=True,
                           timeout=timeout, env={**os.environ, 'FORCE_COLOR': '0'})
        rc, out = p.returncode, (p.stdout or '') + (p.stderr or '')
    except subprocess.TimeoutExpired as e:
        rc, out = 124, f'⏱️ 超過 {timeout} 秒被砍掉\n' + ((e.stdout or b'').decode('utf-8', 'replace') if isinstance(e.stdout, bytes) else (e.stdout or ''))
    log.write_text(f'$ {cmd}\n{out}\n[rc={rc}]\n', encoding='utf-8')
    return idx, cmd, rc, time.time() - t0, log


def main():
    ap = argparse.ArgumentParser(description='四驗證(平行跑 scripts/fourcheck.txt)')
    ap.add_argument('-j', '--jobs', type=int, default=6)
    ap.add_argument('--only', action='append', default=[], help='只跑指令裡含這個字串的(可重複)')
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--logdir', default='/tmp/fourcheck_logs')
    ap.add_argument('--timeout', type=int, default=1800, help='每一條最多幾秒(預設 1800)')
    a = ap.parse_args()

    cmds = list(enumerate(load(), 1))
    if a.only:
        cmds = [(i, c) for i, c in cmds if any(o in c for o in a.only)]
    if a.list:
        for i, c in cmds:
            print(f'{i:3d}  {c}')
        print(f'共 {len(cmds)} 條')
        return 0
    if not cmds:
        print('⚠️ 一條都沒選到(--only 打錯?)')
        return 1
    logdir = Path(a.logdir)
    logdir.mkdir(parents=True, exist_ok=True)
    note = ensure_browser()
    if note:
        print(note, flush=True)
    miss = missing_py()
    if miss:
        print(f'⚠️ 少了 Python 套件 {"、".join(miss)} → 先跑 python3 -m pip install -r requirements.txt'
              f'(ddddocr 可略),不然 import 採礦程式的測試會一整排假紅', flush=True)
    print(f'🧪 四驗證:{len(cmds)} 條,平行 {a.jobs},log 在 {logdir}', flush=True)
    t0 = time.time()
    res = []
    with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
        futs = [ex.submit(run_one, i, c, logdir, a.timeout) for i, c in cmds]
        for f in as_completed(futs):
            r = f.result()
            res.append(r)
            mark = '✅' if r[2] == 0 else '❌'
            print(f'{mark} [{len(res)}/{len(cmds)}] {r[3]:6.1f}s  #{r[0]:03d} {r[1][:110]}', flush=True)
    fails = sorted([r for r in res if r[2] != 0])
    print(f'\n⏱️ 共 {time.time() - t0:.0f} 秒;通過 {len(res) - len(fails)} / {len(res)}')
    if fails:
        print(f'\n❌ 失敗 {len(fails)} 條:')
        for i, c, rc, dt, log in fails:
            tail = log.read_text(encoding='utf-8', errors='replace').rstrip().split('\n')[-6:]
            print(f'\n#{i:03d} rc={rc}  {c[:150]}\n   log:{log}')
            for t in tail:
                print('   │ ' + t[:200])
        return 1
    print('✅ 四驗證全部通過')
    return 0


if __name__ == '__main__':
    sys.exit(main())

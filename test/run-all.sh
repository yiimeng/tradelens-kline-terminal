#!/bin/bash
# 全量无头回归：依次跑所有 suite，汇总 pass/fail
# 用法: bash test/run-all.sh [suite名...]
set -u
cd "$(dirname "$0")/.." || exit 1
# Electron 运行时按优先级解析：$ELECTRON_BIN > ~/.tl-deps > node_modules
ELEC="${ELECTRON_BIN:-}"
if [ -z "$ELEC" ]; then
  for c in "$HOME/.tl-deps/dist/Electron.app/Contents/MacOS/Electron" \
           "$(cd "$(dirname "$0")/.." && pwd)/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"; do
    if [ -x "$c" ]; then ELEC="$c"; break; fi
  done
fi
if [ -z "$ELEC" ] || [ ! -x "$ELEC" ]; then
  echo "找不到 Electron 运行时。请设置 ELECTRON_BIN，或把 Electron 放到 ~/.tl-deps/dist/Electron.app，或先 npm i" >&2
  exit 1
fi
SUITES=${*:-"suite suite2 suite3 suite4 suite5 suite6 suite7 suite8 suite9 suite10 suite15 suite16 suite17 suite18 suite19 suite20"}

# 每次跑用独立 profile：既避免多个 Electron 抢 ~/Library/Application Support 的
# SingletonLock，也不会污染真实用户数据；顺便让 localStorage 从干净状态开始
PROFILE=$(mktemp -d /tmp/tl-test-XXXXXX)
trap 'rm -rf "$PROFILE" 2>/dev/null || true' EXIT

# 币安/OKX 在部分网络下不可达，套件就会卡在「首屏 K 线未加载」。
# 把本机跑过 app 后留下的 K 线磁盘缓存复制进来，离线也能出图；
# 没有缓存（新机器）就跳过，此时加密相关套件会自然退化。
SEED="$HOME/Library/Application Support/TradeLens/kline-cache"
if [ -d "$SEED" ]; then
  mkdir -p "$PROFILE/kline-cache"
  cp "$SEED"/*.json.gz "$PROFILE/kline-cache/" 2>/dev/null || true
fi

TOTAL=0; PASS=0; FAIL=0; BROKEN=0
for s in $SUITES; do
  f="test/$s.js"
  [ -f "$f" ] || { echo "== $s : 文件不存在"; BROKEN=$((BROKEN+1)); continue; }
  # TL_BG=1：窗口不显示 / 不激活 / 不进 Dock，避免回归时抢用户鼠标焦点。
  # 后台防节流参数保证隐藏窗口里的定时器、WS 与 rAF 照常运行。
  out=$(env -u ELECTRON_RUN_AS_NODE TL_BG=1 TL_EVAL="$f" TL_SHOT=/tmp/tl-$s.png TL_SHOT_DELAY=1200 \
    "$ELEC" --no-sandbox --disable-gpu \
    --disable-background-timer-throttling --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows \
    --user-data-dir="$PROFILE" . 2>&1 | grep -E 'eval result|console errors' | sed 's/^eval result //')
  printf '%s\n' "$out" > /tmp/report-$s.txt
  node -e '
    const fs=require("fs");
    const lines=fs.readFileSync("/tmp/report-'"$s"'.txt","utf8").split("\n");
    let r=null; try{ r=JSON.parse(lines[0]); }catch(e){}
    const name="'"$s"'";
    if(!r){ console.log("== "+name+" : 解析失败 -> "+(lines[0]||"").slice(0,160)); process.exit(2); }
    if(r.fatal){ console.log("== "+name+" : FATAL "+r.fatal); process.exit(3); }
    console.log("== "+name+" : total "+r.total+" pass "+r.pass+" fail "+r.fail);
    for(const f of (r.failed||[])) console.log("   FAIL "+f.name+" | "+f.info);
    const err=lines[1]; if(err && err.trim()) console.log("   "+err.slice(0,300));
    process.exit(r.fail>0?1:0);
  '
  case $? in
    0) ;; 1) FAIL=$((FAIL+1));; *) BROKEN=$((BROKEN+1));;
  esac
done
echo "---- 套件失败数: $FAIL  异常: $BROKEN"

# 纯 Node 单测（行情源 / 指标 / 画线 / 缓存等），不依赖 Electron。
# 用通配而不是逐个列：以前是硬编码清单，新加的单测忘了加进来就永远不跑（静默漏测）。
for uf in test/unit-*.mjs; do
  [ -f "$uf" ] || continue
  u=$(node "$uf" 2>&1 | tail -1)
  echo "== $(basename "$uf" .mjs) : $u"
  # 各家单测收尾格式不统一：多数是 "fail 0"，个别写成 "0 fail"，
  # 只匹配一种会把它误判成失败
  echo "$u" | grep -qE 'fail 0|0 fail' || FAIL=$((FAIL+1))
done

echo "---- 合计失败: $FAIL  异常: $BROKEN"
exit $(((FAIL + BROKEN) > 0 ? 1 : 0))

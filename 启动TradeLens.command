#!/bin/bash
# TradeLens 启动器 —— 双击运行即可（或在终端执行 ./启动TradeLens.command）
# 优先打开打包好的 release/TradeLens.app；没有就回退到直接用 Electron 运行时加载本目录。
cd "$(dirname "$0")" || exit 1

APP="$(pwd)/release/TradeLens.app"
# Electron 运行时按优先级解析：$ELECTRON_BIN > ~/.tl-deps > node_modules
ELECTRON_BIN="${ELECTRON_BIN:-}"
if [ -z "$ELECTRON_BIN" ]; then
  for c in "$HOME/.tl-deps/dist/Electron.app/Contents/MacOS/Electron" \
           "$(pwd)/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"; do
    if [ -x "$c" ]; then ELECTRON_BIN="$c"; break; fi
  done
fi

if [ -d "$APP" ]; then
  open "$APP"
  echo "已启动 TradeLens.app，可在 Dock 里找到它。"
  exit 0
fi

if [ -x "$ELECTRON_BIN" ]; then
  echo "未找到打包版，使用开发模式启动…"
  exec "$ELECTRON_BIN" "$(pwd)"
fi

echo "找不到运行环境：$APP 或 $ELECTRON_BIN 都不存在。"
echo "请先执行 SKIP_DMG=1 bash build/pack.sh 生成 TradeLens.app。"
read -n 1 -s -r -p "按任意键退出…"
exit 1

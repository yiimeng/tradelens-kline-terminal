#!/bin/bash
# 打包产物体检：结构 / Info.plist / 签名 / Helper 命名 / DMG 安装体验
# 用法: bash test/pack-check.sh [release/TradeLens.app 或 .dmg]
set -u
cd "$(dirname "$0")/.." || exit 1

TARGET=${1:-release/TradeLens.app}
PASS=0; FAIL=0
ok()   { echo "  ok   $1"; PASS=$((PASS+1)); }
bad()  { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
chk()  { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }

MOUNTED=""
cleanup() { [ -n "$MOUNTED" ] && diskutil eject "$MOUNTED" >/dev/null 2>&1; }
trap cleanup EXIT

case "$TARGET" in
  *.dmg)
    echo "== 挂载 $TARGET"
    MNT=$(hdiutil attach "$TARGET" -nobrowse -readonly 2>/dev/null | tail -1 | sed 's/.*\/Volumes\//\/Volumes\//')
    if [ ! -d "$MNT" ]; then echo "挂载失败"; exit 1; fi
    MOUNTED=$MNT
    chk "DMG 内含 /Applications 软链接（可拖拽安装）" "[ -L '$MNT/Applications' ]"
    APP="$MNT/TradeLens.app"
    ;;
  *)
    APP="$TARGET"
    ;;
esac

echo "== 检查 $APP"
chk "主可执行文件存在"            "[ -x '$APP/Contents/MacOS/TradeLens' ]"
chk "主可执行文件为 arm64"        "file '$APP/Contents/MacOS/TradeLens' | grep -q arm64"
chk "Resources/app/electron 已打包" "[ -d '$APP/Contents/Resources/app/electron' ]"
chk "Resources/app/src 已打包"      "[ -d '$APP/Contents/Resources/app/src' ]"
chk "Resources/app/package.json"   "[ -f '$APP/Contents/Resources/app/package.json' ]"
chk "未把 node_modules 打进包"      "[ ! -d '$APP/Contents/Resources/app/node_modules' ]"
chk "图标 icon.icns"               "[ -f '$APP/Contents/Resources/icon.icns' ]"
chk "Info.plist 可解析"            "/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' '$APP/Contents/Info.plist'"
chk "BundleId 为 com.tradelens.desktop" "test \"\$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' '$APP/Contents/Info.plist')\" = com.tradelens.desktop"
chk "可执行名指向 TradeLens"        "test \"\$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' '$APP/Contents/Info.plist')\" = TradeLens"
chk "签名可校验（ad-hoc 即可）"      "codesign --verify --deep --strict '$APP'"
chk "Helper 子进程已改名"           "! ls '$APP/Contents/Frameworks/' | grep -q 'Electron Helper'"

echo "---- 通过 $PASS / 失败 $FAIL"
[ "$FAIL" -eq 0 ]

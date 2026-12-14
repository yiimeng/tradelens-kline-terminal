#!/bin/bash
# 手工组装 TradeLens.app（不依赖 electron-builder，避免往工作区写 node_modules）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Electron 运行时按优先级解析：$ELECTRON_DIST > ~/.tl-deps > node_modules
if [ -z "${ELECTRON_DIST:-}" ]; then
  for c in "$HOME/.tl-deps/dist/Electron.app" "$ROOT/node_modules/electron/dist/Electron.app"; do
    if [ -d "$c" ]; then ELECTRON_DIST="$c"; break; fi
  done
  : "${ELECTRON_DIST:=$HOME/.tl-deps/dist/Electron.app}"
fi
VERSION="1.0.0"
APP="$ROOT/release/TradeLens.app"
PLIST_BUDDY=/usr/libexec/PlistBuddy

if [ ! -d "$ELECTRON_DIST" ]; then
  echo "找不到 Electron: $ELECTRON_DIST" >&2
  exit 1
fi

mkdir -p "$ROOT/release"
# 不批量删除旧产物（避免误删 / 触发安全保护），改为整体移出到临时目录
if [ -d "$APP" ]; then
  OLD="/tmp/tl-old-app-$(date +%s)"
  mv "$APP" "$OLD"
  echo "旧产物已移出: ${OLD}（可自行删除）"
fi
# 用 ditto 而不是 cp：Electron 官方包里的 default_app.asar 带 com.apple.provenance
# 属性，cp 在部分环境下会被文件代理层拒绝（Operation not permitted / token refused）
ditto "$ELECTRON_DIST" "$APP"

# 1. 主可执行文件改名
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/TradeLens"

# 2. 塞入应用代码
mkdir -p "$APP/Contents/Resources/app"
cp -R "$ROOT/electron" "$ROOT/src" "$APP/Contents/Resources/app/"
cp "$ROOT/package.json" "$APP/Contents/Resources/app/"
node "$ROOT/scripts/stamp-war.mjs" "$APP/Contents/Resources/app/src/war"

# 3. 图标
if [ -f "$ROOT/build/icon.icns" ]; then
  cp "$ROOT/build/icon.icns" "$APP/Contents/Resources/icon.icns"
fi

# 4. 主 Info.plist
P="$APP/Contents/Info.plist"
set_plist() {
  $PLIST_BUDDY -c "Set :$1 $2" "$P" 2>/dev/null || $PLIST_BUDDY -c "Add :$1 string $2" "$P"
}
set_plist CFBundleName "TradeLens"
set_plist CFBundleDisplayName "TradeLens"
set_plist CFBundleIdentifier "com.tradelens.desktop"
set_plist CFBundleExecutable "TradeLens"
set_plist CFBundleIconFile "icon.icns"
set_plist CFBundleShortVersionString "$VERSION"
set_plist CFBundleVersion "$VERSION"
set_plist LSApplicationCategoryType "public.app-category.finance"
set_plist NSHumanReadableCopyright "TradeLens"

# 5. Helper 子进程改名（否则活动监视器里显示 Electron）
#    注意：Electron 的 Helper Info.plist 里**没有** CFBundleExecutable 键，
#    它靠 bundle 名推断可执行文件，所以这里要先兜底取值、再用 Add 补键。
for h in "$APP/Contents/Frameworks/"*.app; do
  [ -d "$h" ] || continue
  hb=$(basename "$h" .app)
  case "$hb" in Electron*) ;; *) continue ;; esac
  nb=${hb/Electron/TradeLens}
  hp="$h/Contents/Info.plist"

  hexe=$($PLIST_BUDDY -c "Print :CFBundleExecutable" "$hp" 2>/dev/null || echo "$hb")
  newexe=${hexe/Electron/TradeLens}
  if [ -f "$h/Contents/MacOS/$hexe" ] && [ "$hexe" != "$newexe" ]; then
    mv "$h/Contents/MacOS/$hexe" "$h/Contents/MacOS/$newexe"
  fi
  $PLIST_BUDDY -c "Set :CFBundleExecutable $newexe" "$hp" 2>/dev/null \
    || $PLIST_BUDDY -c "Add :CFBundleExecutable string $newexe" "$hp" 2>/dev/null \
    || true

  hid=$($PLIST_BUDDY -c "Print :CFBundleIdentifier" "$hp" 2>/dev/null || echo "com.tradelens.helper")
  hid2=${hid/Electron/TradeLens}
  hid2=${hid2/electron/tradelens}
  $PLIST_BUDDY -c "Set :CFBundleIdentifier $hid2" "$hp" 2>/dev/null || true
  $PLIST_BUDDY -c "Set :CFBundleName $nb" "$hp" 2>/dev/null || true

  mv "$h" "$APP/Contents/Frameworks/$nb.app"
done

# 6. 临时签名（未公证，本机运行足够）
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || \
  echo "warn: codesign 失败，可能仍可运行"

# 7. 打 DMG（暂存目录里带上 /Applications 软链接，才能拖拽安装）
#    SKIP_DMG=1 可跳过：hdiutil 要在自己挂载的临时卷里删临时文件，
#    在受限沙箱里会被拦（file-delete denied），这时先只出 .app
if [ "${SKIP_DMG:-0}" = "1" ]; then
  echo "SKIP_DMG=1，跳过 DMG 制作"
  if [ -f "$ROOT/release/TradeLens-$VERSION.dmg" ]; then
    echo "warn: release 中的旧 DMG 未更新，请勿作为本次修复的分发包" >&2
  fi
elif command -v hdiutil >/dev/null 2>&1; then
  STAGE=$(mktemp -d)
  ditto "$APP" "$STAGE/TradeLens.app"
  ln -s /Applications "$STAGE/Applications"
  hdiutil create -volname "TradeLens" -srcfolder "$STAGE" -ov -format UDZO \
    "$ROOT/release/TradeLens-$VERSION.dmg" >/dev/null
  rm -rf "$STAGE"
fi

echo "--- 产物 ---"
du -sh "$APP" 2>/dev/null
ls -lh "$ROOT/release"

#!/bin/bash
# BrowserBot：以无调试提示条的方式启动 Chrome（macOS）
#   bash tools/start-chrome-mac.command          静默模式：日常配置 + --silent-debugger-extension-api
#                                                （插件引擎选「真实输入 CDP」，不再出现"正在调试此浏览器"提示条）
#   bash tools/start-chrome-mac.command remote   远程模式：独立配置 + --remote-debugging-port=9222
#                                                （插件引擎选「远程 CDP」，并运行 bridge 加 --cdp 9222，如 node extension/bridge/server.mjs --cdp 9222；
set -e
MODE="${1:-silent}"
APP="/Applications/Google Chrome.app"
PORT="${BROWSERBOT_CDP_PORT:-9222}"

if [ "$MODE" = "remote" ]; then
  # Chrome 136+ 不允许在默认用户目录上开启远程调试，必须使用独立目录（登录态在这个目录里单独保存）
  PROFILE="${BROWSERBOT_PROFILE:-$HOME/.browserbot/chrome-profile}"
  mkdir -p "$PROFILE"
  open -na "$APP" --args --remote-debugging-port="$PORT" --user-data-dir="$PROFILE" --silent-debugger-extension-api --no-first-run
  echo "已启动远程模式 Chrome：调试端口 $PORT，配置目录 $PROFILE"
  echo "首次使用：在该窗口打开 chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选择 extension 目录，并登录需要的网站。"
  exit 0
fi

if pgrep -x "Google Chrome" >/dev/null; then
  read -r -p "需要先退出正在运行的 Chrome（重新打开后会恢复标签页），继续？[y/N] " ans
  [ "$ans" = "y" ] || [ "$ans" = "Y" ] || exit 0
  osascript -e 'quit app "Google Chrome"'
  while pgrep -x "Google Chrome" >/dev/null; do sleep 0.5; done
fi
open -a "$APP" --args --silent-debugger-extension-api
echo "已以静默调试模式启动 Chrome（插件接管页面时不再显示调试提示条）。"

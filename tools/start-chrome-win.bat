@echo off
chcp 65001 >nul
rem BrowserBot：以无调试提示条的方式启动 Chrome（Windows）
rem   start-chrome-win.bat          静默模式：日常配置 + --silent-debugger-extension-api（引擎选「真实输入 CDP」）
rem   start-chrome-win.bat remote   远程模式：独立配置 + --remote-debugging-port=9222（引擎选「远程 CDP」，并运行 bridge --cdp 9222）
set MODE=%1
if "%MODE%"=="" set MODE=silent
set PORT=9222
set CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe

if /I "%MODE%"=="remote" (
  if not exist "%USERPROFILE%\.browserbot\chrome-profile" mkdir "%USERPROFILE%\.browserbot\chrome-profile"
  start "" "%CHROME%" --remote-debugging-port=%PORT% --user-data-dir="%USERPROFILE%\.browserbot\chrome-profile" --silent-debugger-extension-api --no-first-run
  echo 已启动远程模式 Chrome：调试端口 %PORT%
  echo 首次使用：在该窗口 chrome://extensions 加载 extension 目录，并登录需要的网站。
  goto :eof
)

echo 请先完全退出 Chrome（包括系统托盘里的后台进程），然后按任意键继续...
pause >nul
start "" "%CHROME%" --silent-debugger-extension-api
echo 已以静默调试模式启动 Chrome。

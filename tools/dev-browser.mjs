#!/usr/bin/env node
// 启动一个装好 BrowserBot 的开发用 Chrome，并保持运行：
//   - 有界面，独立配置目录（登录态、AI 配置保留在 ~/.browserbot/chrome-dev-profile）
//   - --silent-debugger-extension-api：插件用 CDP 真实输入时不显示"正在调试此浏览器"提示条
//   - --remote-debugging-port：供测试脚本 / 远程 CDP 驱动连接
//   - 通过 CDP Extensions.loadUnpacked 加载 extension 目录（Chrome 137+ 正式版不再支持 --load-extension）
// 用法：node tools/dev-browser.mjs [--port 9222] [--profile 目录]
//       node tools/dev-browser.mjs --reload     修改代码后重新加载插件（通过 CDP 加载的插件不能用 chrome.runtime.reload）
// 关闭浏览器窗口或 Ctrl+C 结束。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('--reload')) {
  const st = JSON.parse(readFileSync(join(homedir(), '.browserbot', 'dev-browser.json'), 'utf8'));
  process.kill(st.launcher, 'SIGUSR2');
  console.log('已通知开发浏览器重新加载插件');
  process.exit(0);
}
const flag = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const PORT = Number(flag('port', 9222));
const PROFILE = flag('profile', join(homedir(), '.browserbot', 'chrome-dev-profile'));
const EXT = fileURLToPath(new URL('../extension', import.meta.url));
const STATE = join(homedir(), '.browserbot', 'dev-browser.json');
const CHROME = process.env.CHROME_PATH || {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] || 'google-chrome';

mkdirSync(PROFILE, { recursive: true });
const proc = spawn(CHROME, [
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`, '--silent-debugger-extension-api',
  '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', '--window-size=1400,950',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

let buf = '';
let seq = 0;
const pending = new Map();
proc.stdio[4].on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const p = m.id && pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});

// 打开这个配置的「开发者模式」并确保插件处于启用状态：
// 开发者模式关闭时，Chrome 重启后会以 unsupportedDeveloperExtension 为由停用未打包的插件
async function ensureEnabled(extId) {
  const { targetId } = await send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await new Promise((r) => setTimeout(r, 1200));
  await send('Runtime.evaluate', {
    expression: `Promise.all([chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }), chrome.management.setEnabled('${extId}', true)])`,
    awaitPromise: true,
  }, sessionId).catch(() => {});
  await send('Target.closeTarget', { targetId }).catch(() => {});
}

const { id: extId } = await send('Extensions.loadUnpacked', { path: EXT });
await ensureEnabled(extId);
const panel = `chrome-extension://${extId}/ui/panel.html?mode=tab`;
await send('Target.createTarget', { url: panel });
writeFileSync(STATE, JSON.stringify({ port: PORT, extId, pid: proc.pid, launcher: process.pid, profile: PROFILE, panel, startedAt: new Date().toISOString() }, null, 2));

// 重新加载插件：再次 loadUnpacked 同一目录（插件 ID 不变，存储的流程与设置保留），并打开编辑器
process.on('SIGUSR2', async () => {
  try {
    await send('Extensions.loadUnpacked', { path: EXT });
    await ensureEnabled(extId);
    await send('Target.createTarget', { url: panel });
    console.log('插件已重新加载', new Date().toLocaleTimeString());
  } catch (e) {
    console.log('重新加载失败：' + e.message);
  }
});
console.log(`BrowserBot 开发浏览器已启动
  插件 ID：${extId}
  编辑器：${panel}
  调试端口：http://127.0.0.1:${PORT}
  配置目录：${PROFILE}`);

const cleanup = () => { try { rmSync(STATE); } catch { /* 已删除 */ } };
proc.on('exit', () => { cleanup(); console.log('浏览器已关闭'); process.exit(0); });
process.on('SIGINT', () => { send('Browser.close').catch(() => {}); setTimeout(() => proc.kill(), 1500); });

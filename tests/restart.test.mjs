// 一键重启的端到端测试：真实 Chrome（隔离配置）+ 真实侧边栏点按钮 + 真实的本机消息主机。
// 浏览器会真的退出再由本机服务打开，所以单独一个文件；重启后通过保留下来的 --remote-debugging-port 连上去检查。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib/harness.mjs';
import { startSite } from './serve.mjs';

const SRC = fileURLToPath(new URL('../extension', import.meta.url));
const GOOS = process.platform === 'darwin' ? 'darwin' : 'linux';
const BIN = join(SRC, `bridge/bin/browserbot-bridge-${GOOS}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`);
const PORT = 17391;
const SITE = 'http://127.0.0.1:17380';
// 用一份放在临时目录的插件：由系统重新打开的浏览器是独立的程序，不一定有权限读「桌面」「文稿」里的仓库
const home = mkdtempSync(join(tmpdir(), 'bb-restart-home-'));
const udd = mkdtempSync(join(tmpdir(), 'bb-restart-udd-'));
process.env.BROWSERBOT_HOME = join(home, 'data');
const EXT = join(realpathSync(home), 'extension');
cpSync(SRC, EXT, { recursive: true });
// 重启后用的第二份：未打包插件的 ID 由路径算出，换个路径就不会撞上第一份在配置里留下的后台注册
const EXT2 = join(realpathSync(home), 'extension2');
cpSync(SRC, EXT2, { recursive: true });
const ID2 = [...createHash('sha256').update(EXT2).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

async function until(fn, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = await Promise.race([Promise.resolve().then(fn).catch(() => null), sleep(4000)]); // 单次没有回应也会再试
    if (v) return v;
  }
  throw new Error('等待超时：' + what);
}
// 经调试端口连一个目标
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('连不上 ' + url)); setTimeout(() => j(new Error('连接超时 ' + url)), 5000); });
  let id = 0;
  const wait = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)?.(m); wait.delete(m.id); } };
  const send = (method, params = {}) => new Promise((r) => { wait.set(++id, (m) => r(m.result || { error: m.error })); ws.send(JSON.stringify({ id, method, params })); });
  return { send, eval: async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value };
}
const json = async (path) => (await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(3000) })).json(); // 浏览器启动途中的请求可能一直没有回应

const site = await startSite();
let b;
let again = false;
try {
  b = await launch({ extPath: EXT, headless: !process.env.HEADFUL, userDataDir: udd, extraArgs: [`--remote-debugging-port=${PORT}`] });
  const dev = await b.open('chrome://extensions/');
  await dev.eval('chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })'); // 否则重启后 Chrome 会停用未打包的插件
  for (const id of [b.extId, ID2]) execFileSync(BIN, ['install', id, '--profile-dir', udd, '--no-autostart', '--no-start'], { env: { ...process.env, HOME: home } });
  await b.open(`${SITE}/form.html`);
  await b.open(`${SITE}/shadow.html?q=1`);
  await b.evalSW(`chrome.windows.create({ url: '${SITE}/upload.html' })`);
  await sleep(800);
  const info = await b.api('browserInfo', { fresh: true });
  assert.equal(info.service, 'ready', JSON.stringify(info));
  assert.equal(info.silent, false);
  assert.equal(info.key, 'chrome');

  // 真实侧边栏：设置页的「静默重启浏览器」→ 确认
  const opener = await b.open(`chrome-extension://${b.extId}/ui/devapi.html`);
  await b.cdp.send('Runtime.evaluate', { expression: 'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id }))', awaitPromise: true, userGesture: true }, opener.session);
  const t = await until(async () => (await b.cdp.send('Target.getTargets')).targetInfos.find((x) => x.url.endsWith('/ui/panel.html')), 8000, '侧边栏');
  const { sessionId } = await b.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const ev = (e) => b.evalIn(sessionId, e);
  await until(() => ev("!!document.querySelector('#flowSel option')"), 8000, '面板加载');
  const click = async (sel) => {
    const { x, y } = await ev(`(() => { const e = document.querySelector('${sel}'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await b.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
  };
  await click('[data-tab=settings]');
  await until(() => ev("!document.querySelector('#btnRestart2').hidden"), 5000, '重启按钮');
  assert.match(await ev("document.querySelector('#silentState').textContent"), /普通启动/);
  await click('#btnRestart2');
  await until(() => ev("document.querySelector('#askDlg').open"), 3000, '确认框');
  assert.match(await ev("document.querySelector('#askMsg').textContent"), /关闭并重新打开 Google Chrome/);
  const exited = new Promise((r) => b.proc.once('exit', r));
  await click('#askBtns button[value=ok]');
  const plan = await until(() => b.evalSW("chrome.storage.local.get('restartPlan').then((r) => r.restartPlan && JSON.stringify(r.restartPlan))"), 5000, '标签页列表');
  await Promise.race([exited, sleep(30000).then(() => { throw new Error('浏览器没有退出'); })]);
  console.log('✔ 点按钮并确认后，浏览器正常退出');

  // 本机服务重新打开它
  const ver = await until(() => json('/json/version'), 30000, '浏览器重新打开');
  again = true;
  // 调试接口装的插件只是临时的，浏览器重启后不保留（正常安装的会保留）：在重开的浏览器里再装一次，放回重启前存的标签页列表，让它照常核对
  console.log('  已重新打开：' + ver.Browser);
  const swOf = async () => {
    const t = await until(async () => (await json('/json/list')).find((x) => x.type === 'service_worker' && x.url.includes(ID2)), 20000, '插件加载');
    const c = await connect(t.webSocketDebuggerUrl);
    await until(() => c.eval('!!globalThis.BB'), 10000, '后台就绪');
    return c;
  };
  // 浏览器刚启动、配置还没加载完时，这个请求得不到回应：限时重发
  const loaded = await until(async () => (await connect((await json('/json/version')).webSocketDebuggerUrl)).send('Extensions.loadUnpacked', { path: EXT2 }), 30000, '重新安装插件');
  assert.equal(loaded.id, ID2);
  let s = await swOf();
  await s.eval(`chrome.storage.local.set({ restartPlan: ${plan} }).then(() => { setTimeout(() => chrome.runtime.reload(), 100); })`);
  await sleep(1500);
  s = await swOf();
  const after = await until(async () => { const r = JSON.parse(await s.eval("BB.api('browserInfo', { fresh: true }).then(JSON.stringify)")); return r.silent && r; }, 15000, '静默参数生效');
  assert.equal(after.service, 'ready');
  const msg = await until(() => s.eval("chrome.storage.session.get('bbRestarted').then((r) => r.bbRestarted || '')"), 30000, '重启结果');
  assert.match(msg, /已静默重启/);
  const tabs = JSON.parse(await s.eval("chrome.tabs.query({}).then((l) => JSON.stringify(l.map((t) => [t.windowId, t.url || t.pendingUrl])))"));
  const urls = tabs.map((x) => x[1]).filter((u) => u.startsWith(SITE)).sort();
  assert.deepEqual(urls, [`${SITE}/form.html`, `${SITE}/shadow.html?q=1`, `${SITE}/upload.html`].sort(), '标签页全部恢复，不重复：' + JSON.stringify(tabs));
  assert.ok(new Set(tabs.map((x) => x[0])).size >= 2, '两个窗口都恢复');
  assert.equal(await s.eval("chrome.storage.local.get('restartPlan').then((r) => !r.restartPlan)"), true);
  console.log(`✔ 重新打开后带静默参数，标签页恢复、没有重复（${ver.Browser}）`);
  // 静默启动后「智能」引擎直接用真实输入，不警告
  const r = JSON.parse(await s.eval(`chrome.tabs.query({ url: '${SITE}/form.html' }).then(([t]) => BB.api('runSteps', { tabId: t.id, steps: [{ cmd: 'click', target: '#dbl' }], settings: { human: false } })).then((r) => JSON.stringify({ r, silent: BB.Run.silentOk, warned: !!BB.Run.infobarWarned }))`));
  assert.equal(r.r.ok, true, r.r.error);
  assert.equal(r.silent, true);
  assert.equal(r.warned, false);
  console.log('✔ 重启后运行流程：不再判断提示条，不警告');
} catch (e) {
  console.error('✘ ' + (e.stack || e));
  if (again) console.error(JSON.stringify((await json('/json/list')).map((x) => [x.type, x.url]), null, 1));
  if (again && process.env.DEBUG_RESTART) for (const x of await json('/json/list')) {
    if (!/chrome:\/\/extensions|chrome-extension/.test(x.url)) continue;
    const c = await connect(x.webSocketDebuggerUrl);
    console.error(x.url, await c.eval(x.url.startsWith('chrome:') ? "Promise.all([chrome.developerPrivate.getExtensionsInfo({includeDisabled:true}),chrome.developerPrivate.getProfileConfiguration()]).then(([l,p])=>JSON.stringify([l.map(e=>[e.id,e.state,e.location,e.disableReasons,e.runtimeErrors,e.manifestErrors,e.views]),p.inDeveloperMode]))" : "document.title+'|'+(globalThis.chrome?.runtime?.id)+'|'+document.body.innerText.slice(0,200)"));
  }
  try { console.error(readFileSync(join(process.env.BROWSERBOT_HOME, 'bridge.log'), 'utf8')); } catch { /* 没有日志 */ }
  process.exitCode = 1;
} finally {
  if (again) { // 重新打开的那个是本测试的浏览器（隔离配置、自己的端口）
    const c = await connect((await json('/json/version')).webSocketDebuggerUrl).catch(() => null);
    c?.send('Browser.close');
    await until(() => fetch(`http://127.0.0.1:${PORT}/json/version`).then(() => false, () => true), 10000, '关闭').catch(() => {});
  } else await b?.close();
  site.close();
  await sleep(500);
  for (const d of [home, udd]) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}
process.exit();

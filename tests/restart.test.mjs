// 一键重启的端到端测试：真实 Chrome（隔离配置）+ 真实侧边栏点按钮 + 真实的本机消息主机。
// 接着测桌面图标：真实侧边栏点按钮生成，再双击它（没开时、静默开着时、普通开着时）。
// 浏览器会真的退出再由本机服务打开，所以单独一个文件；重启后通过保留下来的 --remote-debugging-port 连上去检查。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const DESK = process.env.BROWSERBOT_DESKTOP = join(home, 'desktop'); // 图标放这里，不碰真实的桌面
mkdirSync(DESK);
const EXT = join(realpathSync(home), 'extension');
cpSync(SRC, EXT, { recursive: true });
// 重启后用的第二份：未打包插件的 ID 由路径算出，换个路径就不会撞上第一份在配置里留下的后台注册
const EXT2 = join(realpathSync(home), 'extension2');
cpSync(SRC, EXT2, { recursive: true });
const ID2 = [...createHash('sha256').update(EXT2).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

const stopService = async () => fetch('http://127.0.0.1:17392/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + readFileSync(join(process.env.BROWSERBOT_HOME, 'token'), 'utf8').trim() } }).catch(() => {});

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
let bridge;
try {
  b = await launch({ extPath: EXT, headless: !process.env.HEADFUL, userDataDir: udd, extraArgs: [`--remote-debugging-port=${PORT}`] });
  const dev = await b.open('chrome://extensions/');
  await dev.eval('chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })'); // 否则重启后 Chrome 会停用未打包的插件
  for (const id of [b.extId, ID2]) execFileSync(BIN, ['install', id, '--profile-dir', udd, '--port', '17392', '--no-autostart', '--no-start'], { env: { ...process.env, HOME: home } });
  // 图标由本机服务生成。平时服务由系统启动；这里由测试启动，同样不是 Chrome 启动的
  bridge = spawn(join(process.env.BROWSERBOT_HOME, 'bin/browserbot-bridge'), ['serve'], { stdio: 'ignore' });
  await until(() => fetch('http://127.0.0.1:17392/ping').then((r) => r.ok), 5000, '本机服务');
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
  // 桌面图标：点按钮生成，提示里写明放在哪
  await click('#btnIcon');
  const [icon] = await until(() => readdirSync(DESK).length && readdirSync(DESK), 8000, '生成图标');
  assert.match(icon, /^Google Chrome 静默启动\.(app|desktop)$/);
  await until(() => ev(`document.body.innerText.includes(${JSON.stringify('已生成：' + join(DESK, icon))})`), 5000, '生成图标的提示');
  if (process.env.SHOT) writeFileSync(process.env.SHOT, Buffer.from((await b.cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'));
  await until(() => ev("!document.querySelector('#btnIcon').disabled"), 3000, '按钮恢复');
  await assert.rejects(b.api('makeShortcut'), /只有用户/, 'AI 和脚本不能生成');
  // 双击图标重启前，服务会请插件存下标签页；连着的不是那个浏览器就不存
  assert.equal((await b.api('prepareRestart', { path: '/other/chrome' })).saved, false);
  assert.equal((await b.api('prepareRestart', { path: info.path })).saved, true);
  assert.equal(await b.evalSW("chrome.storage.local.get('restartPlan').then((r) => r.restartPlan.windows.flat().length >= 3)"), true);
  await b.evalSW("Promise.all([chrome.storage.local.remove('restartPlan'), chrome.storage.session.remove('bbRestarting')])");
  console.log('✔ 真实侧边栏里生成桌面图标：' + icon);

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

  // ---------- 双击桌面图标 ----------
  const recFile = readdirSync(join(process.env.BROWSERBOT_HOME, 'shortcuts')).find((f) => f.endsWith('.json'));
  const rec = JSON.parse(readFileSync(join(process.env.BROWSERBOT_HOME, 'shortcuts', recFile), 'utf8'));
  assert.deepEqual(rec.args.map((a) => a.split('=')[0]).sort(), ['--remote-debugging-port', '--user-data-dir'], '只记必要的参数，不含静默参数');
  if (!process.env.HEADFUL) writeFileSync(join(process.env.BROWSERBOT_HOME, 'shortcuts', recFile), JSON.stringify({ ...rec, args: [...rec.args, '--headless=new'] }));
  const key = recFile.replace('.json', '');
  const doubleClick = () => execFileSync('open', [join(DESK, icon)]);
  const mains = () => execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes('--user-data-dir=' + udd) && !l.includes('--type=') && !l.includes('Helper'));
  const pages = async () => (await json('/json/list')).filter((x) => x.type === 'page' && x.url.startsWith(SITE)).map((x) => x.url).sort();
  const quit = async () => {
    const c = await connect((await json('/json/version')).webSocketDebuggerUrl);
    c.send('Browser.close');
    await until(() => mains().length === 0, 15000, '退出');
  };
  if (process.platform === 'darwin') {
    // 系统正常启动的浏览器里生成的图标不能带「来自网络」标记，否则双击会被系统拦下
    const q = JSON.parse(await s.eval("chrome.runtime.sendNativeMessage('com.browserbot.bridge', { type: 'shortcut', text: { name: 'second' } }).then(JSON.stringify)"));
    assert.equal(q.ok, true, q.error);
    const attrs = execFileSync('xattr', ['-lr', q.file], { encoding: 'utf8' });
    assert.ok(!attrs.includes('com.apple.quarantine'), attrs);
    // 服务要是由 Chrome 启动的，标记去不掉：报错说明，不留下一个打不开的图标
    bridge.kill();
    await until(() => fetch('http://127.0.0.1:17392/ping').then(() => false, () => true), 5000, '服务停止');
    const bad = JSON.parse(await s.eval("chrome.runtime.sendNativeMessage('com.browserbot.bridge', { type: 'shortcut', text: { name: 'third' } }).then(JSON.stringify)"));
    assert.equal(bad.ok, false);
    assert.match(bad.error, /会被 macOS 拦下/);
    assert.ok(!readdirSync(DESK).some((f) => f.startsWith('third')));
    await stopService();
    console.log('✔ 生成的图标不带「来自网络」标记；做不到时报错');
    writeFileSync(join(process.env.BROWSERBOT_HOME, 'shortcuts', recFile), JSON.stringify({ ...rec, args: process.env.HEADFUL ? rec.args : [...rec.args, '--headless=new'] }));

    await quit();
    doubleClick();
    await until(() => json('/json/version'), 30000, '双击后打开');
    assert.equal(mains().length, 1);
    assert.ok(mains()[0].includes('--silent-debugger-extension-api'), mains()[0]);
    console.log('✔ 浏览器没开：双击图标，静默打开');

    const pid = mains()[0].trim().split(' ')[0];
    doubleClick();
    await sleep(3000);
    assert.deepEqual(mains().map((l) => l.trim().split(' ')[0]), [pid], '已经静默开着：不重启，也不多开一个');
    console.log('✔ 已经静默开着：双击图标不重启');
  }
  await quit();
  spawn(rec.path, [...rec.args, ...(process.env.HEADFUL ? [] : ['--headless=new']), '--no-first-run', `${SITE}/form.html`], { detached: true, stdio: 'ignore' }).unref();
  await until(() => json('/json/version'), 20000, '普通方式启动');
  await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(SITE + '/shadow.html?q=2')}`, { method: 'PUT' }); // 无头模式一次只能开一个网址
  await until(async () => (await pages()).length === 2, 20000, '普通方式打开');
  assert.ok(!mains()[0].includes('--silent-debugger-extension-api'));
  execFileSync(join(process.env.BROWSERBOT_HOME, 'bin/browserbot-bridge'), ['silent', '--shortcut', key, '--yes'], { timeout: 70000 }); // --yes：不弹确认框
  await until(async () => (await pages()).length === 2, 30000, '重启后恢复标签页');
  assert.deepEqual(await pages(), [`${SITE}/form.html`, `${SITE}/shadow.html?q=2`]);
  assert.ok(mains()[0].includes('--silent-debugger-extension-api'), mains()[0]);
  const cfg = JSON.parse(readFileSync(join(process.env.BROWSERBOT_HOME, 'config.json'), 'utf8'));
  assert.ok(cfg.chrome.args.includes('--silent-debugger-extension-api'), '服务之后自动打开浏览器时也是静默的');
  console.log('✔ 普通方式开着：确认后退出并静默打开，标签页恢复');
} catch (e) {
  console.error('✘ ' + (e.stack || e));
  if (again) console.error(JSON.stringify((await json('/json/list').catch(() => [])).map((x) => [x.type, x.url]), null, 1));
  if (again && process.env.DEBUG_RESTART) for (const x of await json('/json/list').catch(() => [])) {
    if (!/chrome:\/\/extensions|chrome-extension/.test(x.url)) continue;
    const c = await connect(x.webSocketDebuggerUrl);
    console.error(x.url, await c.eval(x.url.startsWith('chrome:') ? "Promise.all([chrome.developerPrivate.getExtensionsInfo({includeDisabled:true}),chrome.developerPrivate.getProfileConfiguration()]).then(([l,p])=>JSON.stringify([l.map(e=>[e.id,e.state,e.location,e.disableReasons,e.runtimeErrors,e.manifestErrors,e.views]),p.inDeveloperMode]))" : "document.title+'|'+(globalThis.chrome?.runtime?.id)+'|'+document.body.innerText.slice(0,200)"));
  }
  try { console.error(readFileSync(join(process.env.BROWSERBOT_HOME, 'bridge.log'), 'utf8')); } catch { /* 没有日志 */ }
  process.exitCode = 1;
} finally {
  if (again) { // 重新打开的那个是本测试的浏览器（隔离配置、自己的端口）
    const c = await json('/json/version').then((v) => connect(v.webSocketDebuggerUrl)).catch(() => null);
    c?.send('Browser.close');
    await until(() => fetch(`http://127.0.0.1:${PORT}/json/version`).then(() => false, () => true), 10000, '关闭').catch(() => {});
  } else await b?.close();
  await stopService();
  site.close();
  await sleep(500);
  for (const d of [home, udd]) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
}
process.exit();

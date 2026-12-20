// 真机实测系统级输入：会真的移动鼠标、敲键盘，只在本地测试页上操作，只能手动运行：
//   1. node tests/serve.mjs            本地测试页
//   2. node tools/dev-browser.mjs      开发浏览器（插件里勾选本机桥接，引擎选「系统级输入」，系统已授权）
//   3. CONFIRM=1 node tests/measure-native.mjs
// 运行期间不要碰鼠标键盘（动鼠标会让流程停下）。结果说明页面能看到什么，不代表任何平台的判定结果。
import { execSync } from 'node:child_process';
import { connectDev } from './lib/attach.mjs';
import { analyze } from './lib/signals.mjs';

if (!process.env.CONFIRM) { console.error('这个脚本会真的移动鼠标、敲键盘：确认后用 CONFIRM=1 运行'); process.exit(2); }
const SITE = 'http://127.0.0.1:17380';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await connectDev();
const clipboardHash = () => execSync('pbpaste | shasum -a 256', { env: { ...process.env, LC_CTYPE: 'UTF-8' } }).toString().slice(0, 16);
const report = { steps: [] };
const bad = (name, r) => { report.steps.push({ name, ok: r.ok, ms: r.durationMs, error: r.error || undefined }); return r.ok; };

await b.evalSW('self.__att = 0; self.__orig ??= chrome.debugger.attach; chrome.debugger.attach = (...a) => { self.__att++; return self.__orig.apply(chrome.debugger, a); }; 1');
report.status = await b.api('nativeStatus');
const t = await b.open(`${SITE}/observe.html`);
await sleep(400);
const run = (steps, settings) => b.api('runSteps', { tabId: t.tabId, steps, settings });
try {
  // 拟人开启的一组操作：点击、输入（含大小写和符号）、勾选、悬停、按键、双击
  await t.eval("document.querySelector('#name').value = '原有内容'");
  const r1 = await run([
    { cmd: 'click', target: '#a' }, { cmd: 'click', target: '#c' }, { cmd: 'type', target: '#name', value: 'Hi there, World!' },
    { cmd: 'click', target: '#d' }, { cmd: 'type', target: '#mail', value: 'someone@example.com' }, { cmd: 'check', target: '#ok' },
    { cmd: 'click', target: '#a' }, { cmd: 'uncheck', target: '#ok' }, { cmd: 'hover', target: '#d' }, { cmd: 'press', value: 'Tab' }, { cmd: 'dblclick', target: '#c' },
  ]);
  if (!bad('拟人：点击、输入、勾选、悬停、按键、双击', r1)) throw new Error(r1.error);
  report.values = await t.eval("({ name: document.querySelector('#name').value, mail: document.querySelector('#mail').value, ok: document.querySelector('#ok').checked, hover: document.querySelector('#hoverOut').textContent })");
  report.signals = analyze(await t.eval('window.__log'));
  report.h0 = await t.eval('window.__h0');
  report.resizes = await t.eval('window.__resizes');

  // 中文走粘贴：剪贴板的文本要放回去
  const before = clipboardHash();
  const r2 = await run([{ cmd: 'type', target: '#name', value: 'ab你好cd' }], { humanPace: 'fast' });
  await sleep(300);
  bad('中文（粘贴）', r2);
  report.chinese = await t.eval("document.querySelector('#name').value");
  report.clipboardRestored = before === clipboardHash();

  // 真实滚轮
  await t.eval("(() => { const d = document.createElement('div'); d.style.height = '3000px'; document.body.append(d); scrollTo(0, 0); window.__log.length = 0; })()");
  const r3 = await run([{ cmd: 'scroll', value: '+500' }]);
  bad('滚轮', r3);
  report.scrollY = await t.eval('scrollY');
  report.wheelTrusted = await t.eval("window.__log.filter((e) => e.type === 'wheel').map((e) => e.trusted)");
  await t.eval('scrollTo(0, 0)');

  // 不拟人：一步到位，按页面反馈校正
  await t.eval('window.__log.length = 0');
  const r4 = await run([{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#d' }, { cmd: 'click', target: '#c' }], { human: false });
  bad('不拟人', r4);
  report.fast = (await t.eval('window.__log')).filter((e) => e.type === 'click').map((e) => [e.target, e.trusted, e.x, e.y]);

  // 页面缩放 125%
  await b.evalSW(`chrome.tabs.setZoom(${t.tabId}, 1.25)`);
  await sleep(500);
  await t.eval('window.__log.length = 0');
  const r5 = await run([{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#c' }], { humanPace: 'fast' });
  bad('页面缩放 125%', r5);
  const rects = { a: await t.eval("(() => { const r = document.querySelector('#a').getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })()"), c: await t.eval("(() => { const r = document.querySelector('#c').getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })()") };
  const zoomed = (await t.eval('window.__log')).filter((e) => e.type === 'click');
  report.zoom = { clicks: zoomed.map((e) => [e.target, e.trusted, e.x, e.y]), rects };
  await b.evalSW(`chrome.tabs.setZoom(${t.tabId}, 1)`);
} catch (e) {
  report.stopped = e.message;
} finally {
  report.debuggerAttaches = await b.evalSW('self.__att');
  report.webdriver = await t.eval('navigator.webdriver');
  console.log(JSON.stringify(report, null, 1));
  await b.close();
  process.exit(report.stopped ? 1 : 0);
}

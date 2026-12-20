// 实测：网页脚本实际能观察到什么（按启动方式和输入模式对比）。
// 只打开本地测试页（tests/site/observe.html），不访问任何外部网站；结果说明页面能看到什么，不代表任何平台的判定结果。
//   node tests/measure-signals.mjs            输出 Markdown 表格（OUT=文件.json 同时保存数字，ROUNDS=轮数，默认 3）
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib/harness.mjs';
import { startSite } from './serve.mjs';
import { analyze, mean } from './lib/signals.mjs';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const EXT = fileURLToPath(new URL('../extension', import.meta.url));
const SITE = 'http://127.0.0.1:17380';
const ROUNDS = Number(process.env.ROUNDS) || 3;
process.env.BROWSERBOT_HOME = mkdtempSync(join(tmpdir(), 'bb-measure-home-'));
// 输入统计用无界面浏览器：有窗口时用户自己的鼠标划过会混进数据，窗口被挡住时渲染变慢、时间不准。
// 启动参数只影响提示条，不影响输入事件；提示条和视口变化另外用有窗口的浏览器测。

// ---------- 环境：不同启动参数下 navigator.webdriver 的值（不加载插件，不连接页面） ----------
async function envProbe(flags) {
  const udd = mkdtempSync(join(tmpdir(), 'bb-measure-env-'));
  const got = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><script>fetch('/report', { method: 'POST', body: JSON.stringify({ webdriver: navigator.webdriver }) });</script>`);
        return;
      }
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { res.end('ok'); srv.close(); resolve(JSON.parse(body)); });
    }).listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${srv.address().port}/`;
      const proc = spawn(CHROME, [`--user-data-dir=${udd}`, '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', ...flags, url],
        { stdio: flags.includes('--remote-debugging-pipe') ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore' });
      got.finally(() => { proc.kill('SIGKILL'); });
      setTimeout(() => reject(new Error('页面没有报告')), 20000);
    });
  });
  try { return await got; } finally { await sleep(300); rmSync(udd, { recursive: true, force: true }); }
}

// ---------- 输入：跑同一组操作，分析页面记录到的事件 ----------
const SCENARIO = [
  { cmd: 'click', target: '#a' },
  { cmd: 'click', target: '#b' },
  { cmd: 'type', target: '#name', value: 'hello world' },
  { cmd: 'click', target: '#c' },
  { cmd: 'type', target: '#mail', value: 'someone@example.com' },
  { cmd: 'check', target: '#ok' },
  { cmd: 'click', target: '#a' },
  { cmd: 'uncheck', target: '#ok' },
  { cmd: 'click', target: '#b' },
];

async function measureMode(b, settings) {
  const t = await b.open(`${SITE}/observe.html`);
  await sleep(500);
  const t0 = Date.now();
  const steps = [];
  for (let i = 0; i < ROUNDS; i++) steps.push(...SCENARIO);
  const r = await b.api('runSteps', { tabId: t.tabId, steps, settings });
  const ms = Date.now() - t0;
  if (!r.ok) throw new Error('运行失败：' + r.error);
  await sleep(300);
  const log = await t.eval('window.__log');
  const out = {
    ms, steps: steps.length, ...analyze(log),
    runtimeEnabled: await t.eval('window.__runtimeEnabled'), traces: await t.eval('window.__traces()'),
    visible: log.every((e) => e.vis === 'visible'), focused: mean(log.map((e) => (e.focus ? 1 : 0))),
  };
  await b.evalSW(`chrome.tabs.remove(${t.tabId})`).catch(() => {});
  return out;
}

// 网络监听（智能模式用页面挂钩）期间，页面的 fetch 看起来如何
async function measureHook(b) {
  const t = await b.open(`${SITE}/observe.html`);
  await sleep(300);
  const before = await t.eval('window.__fetchLooksNative()');
  let r = await b.api('runSteps', { tabId: t.tabId, steps: [{ cmd: 'listen', target: 'nothing-matches' }], settings: { engine: 'auto', human: false, persist: true } });
  if (!r.ok) throw new Error(r.error);
  await sleep(200);
  const during = await t.eval('window.__fetchLooksNative()');
  r = await b.api('runSteps', { tabId: t.tabId, steps: [{ cmd: 'stopListen' }], settings: { engine: 'auto', human: false } });
  await sleep(200);
  const after = await t.eval('window.__fetchLooksNative()');
  await b.evalSW(`chrome.tabs.remove(${t.tabId})`).catch(() => {});
  return { before, during, after };
}

// 对照：确实调用 Runtime.enable 后，页面的这个检测能不能发现（不能的话，「未发现」就说明不了什么）
async function runtimeControl(b) {
  const t = await b.open(`${SITE}/observe.html`);
  await sleep(600);
  const before = await t.eval('window.__runtimeEnabled');
  await b.cdp.send('Runtime.enable', {}, t.session);
  await sleep(800);
  const after = await t.eval('window.__runtimeEnabled');
  await b.evalSW(`chrome.tabs.remove(${t.tabId})`).catch(() => {});
  return { before, after };
}

// 提示条：有窗口的浏览器里接管页面前后的视口高度
async function measureInfobar(extraArgs, settings) {
  const b = await launch({ extPath: EXT, headless: false, extraArgs });
  try {
    const t = await b.open(`${SITE}/observe.html`);
    await sleep(800);
    const r = await b.api('runSteps', { tabId: t.tabId, steps: [{ cmd: 'click', target: '#a' }], settings: { human: false, ...settings } });
    if (!r.ok) throw new Error('运行失败：' + r.error);
    await sleep(800);
    return { h0: await t.eval('window.__h0'), resizes: await t.eval('window.__resizes') };
  } finally { await b.close(); }
}

// ---------- 主流程 ----------
const site = await startSite();
const results = { env: {}, infobar: {}, modes: {}, hook: null, runtimeControl: null };
try {
  for (const [name, flags] of Object.entries({
    '普通启动（无参数）': [],
    '--silent-debugger-extension-api': ['--silent-debugger-extension-api'],
    '--remote-debugging-port': ['--remote-debugging-port=17399'],
    '--remote-debugging-pipe（测试 / 开发浏览器）': ['--remote-debugging-pipe'],
    '--enable-automation（自动化框架常用）': ['--enable-automation'],
  })) {
    results.env[name] = (await envProbe(flags)).webdriver;
    console.error(`环境 ${name}: webdriver=${results.env[name]}`);
  }

  for (const [name, args, settings] of [
    ['智能，普通启动', [], { engine: 'auto' }],
    ['真实输入，普通启动', [], { engine: 'cdp' }],
    ['真实输入，静默启动', ['--silent-debugger-extension-api'], { engine: 'cdp' }],
  ]) {
    results.infobar[name] = await measureInfobar(args, settings);
    console.error(`提示条 ${name}: ${JSON.stringify(results.infobar[name])}`);
  }

  const b = await launch({ extPath: EXT });
  try {
    results.hook = await measureHook(b);
    results.runtimeControl = await runtimeControl(b);
    for (const [name, settings] of [
      ['智能，拟人开', { engine: 'auto', human: true }],
      ['智能，拟人关', { engine: 'auto', human: false }],
      ['真实输入，拟人开', { engine: 'cdp', human: true }],
      ['真实输入，拟人关', { engine: 'cdp', human: false }],
    ]) {
      results.modes[name] = await measureMode(b, settings);
      console.error(`完成 ${name}（${Math.round(results.modes[name].ms / 1000)} 秒）`);
    }
  } finally { await b.close(); }
} finally {
  site.close();
}

// ---------- 输出 ----------
const n = (s, d = 0) => (s.n ? `${s.mean.toFixed(d)} ± ${s.sd.toFixed(d)}` : '—');
const pct = (x) => (Number.isNaN(x) ? '—' : `${Math.round(x * 100)}%`);
const ROWS = [
  ['点击 isTrusted', (m) => pct(m.trustedClicks)],
  ['按键 isTrusted', (m) => pct(m.trustedKeys)],
  ['点击前 mousemove 数', (m) => n(m.movesPerClick, 1)],
  ['路径长 / 直线距离', (m) => n(m.pathRatio, 3)],
  ['偏离直线最大距离 px', (m) => n(m.pathDeviation, 1)],
  ['移动用时 ms', (m) => n(m.moveMs)],
  ['移动速度变异系数', (m) => n(m.speedCv, 2)],
  ['点击点偏离中心 px', (m) => n(m.clickOffset, 1)],
  ['不同点击偏移数 / 点击数', (m) => `${m.distinctOffsets} / ${m.clicks}`],
  ['到位后停顿 ms', (m) => n(m.dwellMs)],
  ['按下到抬起 ms', (m) => n(m.pressMs)],
  ['按键间隔 ms', (m) => n(m.keyGapMs)],
  ['按键按住 ms', (m) => n(m.keyHoldMs)],
  ['操作之间的间隔 ms', (m) => n(m.actionGapMs)],
  ['点击时目标 :hover', (m) => pct(m.hoverAtClick)],
  ['事件带 sourceCapabilities', (m) => pct(m.sourceCapabilities)],
  ['mousemove 带 movementX/Y', (m) => pct(m.movementNonZero)],
  ['pointerdown 的 pressure', (m) => n(m.pressureAtDown, 2)],
  ['页面里的插件痕迹', (m) => (m.traces.overlay || m.traces.attrs ? '有' : '无')],
  ['整组用时（秒）', (m) => (m.ms / 1000).toFixed(1)],
];
const keys = Object.keys(results.modes);
const md = [
  '### navigator.webdriver（按启动参数）', '',
  '| 启动参数 | navigator.webdriver |', '|---|---|',
  ...Object.entries(results.env).map(([k, v]) => `| ${k} | ${v} |`), '',
  '### 提示条与视口高度（有窗口的浏览器）', '',
  '| 模式 | 视口高度 |', '|---|---|',
  ...Object.entries(results.infobar).map(([k, v]) => `| ${k} | ${v.resizes.length ? `${v.h0} → ${v.resizes.at(-1)}` : `${v.h0}（不变）`} |`), '',
  `### 输入（每种模式 ${ROUNDS} 轮、每轮 ${SCENARIO.length} 步）`, '',
  `| 页面观察到 | ${keys.join(' | ')} |`, `|---|${keys.map(() => '---').join('|')}|`,
  ...ROWS.map(([label, f]) => `| ${label} | ${keys.map((k) => f(results.modes[k])).join(' | ')} |`), '',
  '### 网络监听的页面挂钩（智能模式）', '',
  '| 时机 | 页面自己的 toString 看 fetch | 新 iframe 的 toString 看 fetch |', '|---|---|---|',
  ...['before', 'during', 'after'].map((k) => `| ${{ before: '监听前', during: '监听中', after: '停止后' }[k]} | ${results.hook[k].sameRealm ? '原生' : '被替换'} | ${results.hook[k].freshRealm ? '原生' : '被替换'} |`),
].join('\n');
console.log(md + `\n\nRuntime.enable 检测的对照：调用前 ${results.runtimeControl.before}，调用后 ${results.runtimeControl.after}`);
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(results, null, 2));
process.exit(0);

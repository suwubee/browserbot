// 后台 Service Worker：统一 API（面板 / 外部桥接 / 测试共用）、运行调度、录制与拾取协调。
import * as store from './lib/store.js';
import * as cdp from './lib/cdp.js';
import * as ai from './lib/ai.js';
import { Run, flowHash, legacyFlowHash, emptyFields, netHookState, stopHook } from './lib/runner.js';
import { COMMANDS, CATEGORIES, LOCATOR_HELP, dslSpecText, normalizeFlow, normalizeStep, validateFlow, genId, locByPlace } from './lib/dsl.js';
import { configureBridge, bridgeEmit, bridgeRequest, bridgeStatus, ensureBridge, bridgeCheck } from './lib/bridge.js';
import { exampleFlows, RETIRED_EXAMPLES, LEGACY_EXAMPLE_HASHES } from './lib/examples.js';
import { $t, initI18n, trMsg, loadLang, inLang, LANGUAGES } from './i18n/i18n.js';
import * as tags from './lib/tabtags.js';
import { browserInfo, savePlan, requestRestart, cancelRestart, finishRestart, makeShortcut, captureTab, allowLeave, closeQuietly } from './lib/browser.js';
import { normalizeScope, inScope } from './lib/scope.js';
import { pageMessage, pageSnapshot, startCapture, capturePrefix } from './lib/frames.js';
import { panelUploads } from './lib/upload.js';
import { checkUpdates, downloadUpdate } from './lib/updates.js';

const ports = new Set();
// 运行中的流程：每个标签页同时只跑一个，不同标签页可并行
const runs = new Map();
const runOnTab = (tabId) => [...runs.values()].find((r) => r.tabId === tabId);
const latestRun = () => [...runs.values()].filter((r) => !r.byAi).pop() || null; // 面板跟踪的运行：不含外部 AI 的
const rec = { on: false, tabId: null, steps: [], paused: false };
const batches = new Set(); // 按范围运行：依次在多个标签页里运行同一个流程
let picking = null;
let lastWebTab = null;

// ---------- 事件广播 ----------
const recentEvents = [];
function broadcast(evt) {
  recentEvents.push(evt);
  if (recentEvents.length > 300) recentEvents.shift();
  for (const p of ports) {
    try { p.postMessage({ event: evt }); } catch { ports.delete(p); }
  }
  bridgeEmit(evt);
}

// ---------- 保活：运行或桥接期间定期调用扩展 API，防止 MV3 SW 被回收 ----------
let keepAliveTimer = null;
function keepAlive(on) {
  clearInterval(keepAliveTimer);
  keepAliveTimer = on ? setInterval(() => chrome.runtime.getPlatformInfo(), 20000) : null;
}

// ---------- 目标标签页 ----------
const isWeb = (url) => /^(https?|file):/.test(url || '');

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t && isWeb(t.url || t.pendingUrl)) lastWebTab = tabId;
  if (rec.on && t && tabId !== rec.tabId) onRecTabSwitch(t);
});

// 没指定标签页时：外部 AI / 脚本用它自己正在操作的标签页；还没有时用活动标签页，尽量避开别人占着的。
// 面板里的用户照旧用活动标签页（被 AI 占着时由面板问要不要接管）
// AI 看自己的标签页也算在用（不会看着看着被当成空闲关掉）；它的标签页因空闲被关掉时说明原因，不悄悄换成用户正在看的页面
async function resolveTab(tabId, agent) {
  const gone = (id) => {
    const c = agent && tags.closedTab(agent.id, id);
    return c && new Error($t('tags.closedIdle', { tab: c.tabId, url: c.url }));
  };
  if (tabId) {
    const t = await chrome.tabs.get(Number(tabId)).catch((e) => { throw gone(Number(tabId)) || e; });
    tags.touch(t.id, agent);
    return t;
  }
  const ext = !tags.isUser(agent);
  if (agent && ext) {
    const own = tags.ownTab(agent.id);
    const t = own != null ? await chrome.tabs.get(own).catch(() => null) : null;
    if (t) { tags.touch(t.id, agent); return t; }
    const e = gone();
    if (e) throw e;
  }
  const free = (t) => !ext || tags.usableBy(t.id, agent);
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && isWeb(active.url) && free(active)) return active;
  if (lastWebTab) {
    const t = await chrome.tabs.get(lastWebTab).catch(() => null);
    if (t && free(t)) return t;
  }
  const webs = (await chrome.tabs.query({})).filter((t) => isWeb(t.url) && free(t));
  if (webs.length) return webs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  // 网页都被别人占着：照旧给活动标签页（可以看；要操作时会被拒绝，并提示新开标签页）
  if (active && isWeb(active.url)) return active;
  if (active && !/^chrome-extension:/.test(active.url || '')) return active;
  return chrome.tabs.create({ url: 'about:blank', active: true });
}

// 等标签页加载完（新开的标签页）
async function tabLoaded(tabId, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || t.status === 'complete' || Date.now() > end) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
}

// 共用的窗口：最近用过的普通窗口（弹出窗口、无痕窗口不算）；一个都没有时返回 null
async function sharedWindow() {
  const fit = (w) => w && w.type === 'normal' && !w.incognito;
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (fit(last)) return last.id;
  return (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(fit)?.id ?? null;
}

async function toAllFrames(tabId, msg) {
  if (msg.bb === 'recStart' || msg.bb === 'pickStart') {
    try { return await startCapture(tabId, msg); } catch { /* 尚在加载的页面稍后通过 bbHello 取得状态 */ }
  }
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/human.js', 'content/locator.js', 'content/content.js'] }).catch(() => {});
    await chrome.tabs.sendMessage(tabId, msg).catch(() => {});
  }
}

// ---------- 运行 ----------
function aiDeps(settings) {
  if (!ai.aiReady(settings.ai)) return null;
  const cfg = settings.ai;
  return {
    agent: (o) => ai.runAgent(cfg, { ...o, vision: cfg.vision, onThought: (t) => broadcast({ type: 'agentThought', text: t }) }),
    extract: (o) => ai.extractData(cfg, o),
    heal: (o) => ai.healLocator(cfg, o),
    locate: (o) => ai.locateElement(cfg, o),
    visionMode: ai.visionMode(cfg.vision),
  };
}

// agent：谁在运行（面板里的用户、外部 AI / 脚本、定时任务，匿名为 null）。force：面板里的用户确认接管别人占着的标签页
async function startRun({ flow, tabId, vars, uploads, startAt, only, initLoops, settings: over, agent = null, force = false }) {
  const settings = await store.getSettings();
  const tab = await resolveTab(tabId, agent);
  if (runOnTab(tab.id)) throw new Error($t('bg.tabBusy'));
  await tags.claim(tab.id, agent, { force });
  const f = normalizeFlow(flow);
  const run = new Run({
    flow: f, tabId: tab.id, vars, startAt, only, initLoops, nativeAllowed: settings.engine === 'native', agent,
    settings: { engine: settings.engine, human: settings.human, humanPace: settings.humanPace, timeout: settings.timeout, pageLoadTimeout: settings.pageLoadTimeout, stepTimeout: settings.stepTimeout, runTimeout: settings.runTimeout, waitUserTimeout: settings.waitUserTimeout, stepDelay: settings.stepDelay, dialog: settings.dialog, onError: settings.onError, foreground: settings.foreground, keepAttached: settings.keepAttached, aiHeal: settings.aiHeal, ...over },
    deps: {
      emit: broadcast, getFlow: (n) => store.getFlow(n), ai: aiDeps(settings), uploads,
      kv: { get: store.kvGet, set: store.kvSet },
      datasets: { append: store.datasetAppend },
      checkpoint: { save: (c) => store.saveCheckpoint(c).then(() => broadcast({ type: 'checkpoint', flowId: c.flowId, pc: c.pc })), clear: (id) => store.clearCheckpoint(id) },
      // 运行中换标签页（switchTab、closeTab 退回）不能落到别人占着的标签页上
      tabs: {
        usable: (id) => tags.usableBy(id, agent), claim: (id) => tags.claim(id, agent), adopt: (id, opener) => tags.adopt(id, opener, true),
        // AI 运行时有这一项：是不是它自己在用的。共用一个窗口时旁边多半是用户的标签页，closeTab 退回、switchTab 按序号都只在自己的里面选
        mine: agent && !tags.isUser(agent) ? (id) => tags.tagOf(id)?.owner.id === agent.id : null,
      },
      downloadOwner: (item) => downloadOwner(item, run),
      browserInfo: () => browserInfo(),
    },
  });
  runs.set(run.id, run);
  keepAlive(true);
  const done = run.start().then(async (res) => {
    await store.addHistory({ runId: run.id, flowId: f.id, name: f.name, ok: res.ok, status: res.status, error: res.error, ms: res.durationMs, at: Date.now() }).catch(() => {});
    return res;
  }).finally(() => {
    runs.delete(run.id);
    for (const id of new Set([run.tabId, tab.id, ...run.tabStack])) tags.touch(id, agent); // 从运行结束时起算空闲
    keepAlive(runs.size > 0 || !!settingsCache?.bridge?.enabled);
  });
  return { run, done };
}

// 有几个运行同时在下载时，这个下载归谁：按发起下载的页面（referrer）找运行所在的标签页，再按网站找；分不清就说分不清
// 在下载出现时调用：那一刻正在运行的才算。本扩展自己发起的下载（download、export、截图）不归任何人等的 waitDownload
async function downloadOwner(item, run) {
  if (item.byExtensionId && item.byExtensionId === chrome.runtime.id) return 'other';
  const all = [...runs.values()].filter((r) => r === run || r.status === 'running');
  if (all.length < 2) return 'mine';
  const urls = await Promise.all(all.map(async (r) => (await chrome.tabs.get(r.tabId).catch(() => null))?.url || ''));
  const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };
  const ref = item.referrer || '';
  let hits = ref ? all.filter((r, i) => urls[i] === ref) : [];
  if (!hits.length) {
    const o = origin(ref || item.url);
    hits = o && o !== 'null' ? all.filter((r, i) => origin(urls[i]) === o) : [];
  }
  if (hits.length === 1) return hits[0] === run ? 'mine' : 'other';
  if (hits.length && !hits.includes(run)) return 'other';
  return 'ambiguous';
}

// 外部调用只能停止 / 暂停自己的运行；面板里的用户可以管所有运行
const ownsRun = (r, agent) => tags.isUser(agent) || (r.agent?.id ?? null) === (agent?.id ?? null);
function pickOwnRun(runId, agent) {
  if (!runId) return tags.isUser(agent) ? latestRun() : [...runs.values()].filter((r) => ownsRun(r, agent)).pop() || null; // 面板不带 runId：它跟踪的那个，不去停 AI 的
  const r = runs.get(runId);
  if (r && !ownsRun(r, agent)) throw new Error($t('tags.notYourRun', { owner: r.agent?.name || '?' }));
  return r || null;
}

function runInfo(r) {
  return { id: r.id, tabId: r.tabId, status: r.paused ? 'paused' : r.status, flowId: r.flow.id, name: r.flow.name };
}

// ---------- 按范围运行：匹配网站的标签页 / 整个浏览器 ----------
// 哪些标签页在范围里；别的 AI 占着的、正在运行别的流程的跳过，并说明原因
async function scopeTabs(scope, agent) {
  const targets = [];
  const skipped = [];
  for (const t of await chrome.tabs.query({})) {
    if (!inScope(scope, t.url)) continue;
    const brief = { tabId: t.id, title: t.title, url: t.url };
    const g = tags.tagOf(t.id);
    if (g && g.owner.id !== agent?.id) skipped.push({ ...brief, reason: $t('scope.busyBy', { owner: g.owner.name }) });
    else if (runOnTab(t.id)) skipped.push({ ...brief, reason: $t('bg.tabBusy') });
    else targets.push({ ...brief, windowId: t.windowId });
  }
  return { targets, skipped };
}

// 依次运行，不切换用户正在看的标签页。一个标签页失败不影响后面的；停止则全部停止
const isSched = (agent) => String(agent?.id || '').startsWith('sched:');
async function runBatch({ flow, scope, vars, uploads, settings, agent }) {
  const { targets, skipped } = await scopeTabs(scope, agent);
  if (!targets.length) throw new Error($t('scope.noTabs') + (scope.type === 'sites' ? scope.sites.join(', ') : ''));
  const batch = { agent, stopped: false };
  batches.add(batch);
  const ai = !!agent && !tags.isUser(agent);
  const front = { ...(await store.getSettings()), ...settings };
  const before = front.foreground || front.engine === 'native' ? new Map((await chrome.tabs.query({ active: true })).map((t) => [t.windowId, t.id])) : null;
  const results = [];
  const event = (o) => broadcast({ type: 'batch', flowId: flow.id, name: flow.name, total: targets.length, ai: ai && !isSched(agent), ...o });
  try {
    for (const [i, t] of targets.entries()) {
      if (batch.stopped) break;
      event({ status: 'running', n: i + 1, title: t.title });
      const entry = { tabId: t.tabId, title: t.title, url: t.url };
      const mine = tags.tagOf(t.tabId)?.owner.id === agent?.id;
      try {
        let tab = await chrome.tabs.get(t.tabId);
        if (tab.discarded || tab.status === 'unloaded') { await chrome.tabs.reload(t.tabId); await new Promise((r) => setTimeout(r, 300)); tab = await chrome.tabs.get(t.tabId); } // 休眠的标签页先加载
        if (tab.status !== 'complete') await tabLoaded(t.tabId);
        if (batch.stopped) break;
        const { done } = await startRun({ flow, tabId: t.tabId, vars, uploads, settings, agent });
        const res = await done;
        const out = Object.fromEntries(Object.entries(res.vars || {}).filter(([k]) => !['$runId', '$tabId', '$url', '$title', '$dialog'].includes(k)));
        results.push({ ...entry, ok: res.ok, ...(res.error ? { error: res.error } : {}), vars: out });
        if (res.status === 'stopped') batch.stopped = true;
      } catch (e) {
        results.push({ ...entry, ok: false, error: e.message });
      } finally {
        if (!mine && ai) await tags.release(t.tabId, agent).catch(() => {}); // 用户的标签页：跑完就还回去
      }
    }
    for (const id of before?.values() || []) await chrome.tabs.update(id, { active: true }).catch(() => {});
  } finally {
    batches.delete(batch);
  }
  const okCount = results.filter((r) => r.ok).length;
  const res = { ok: !batch.stopped && okCount === targets.length, batch: true, status: batch.stopped ? 'stopped' : 'done', total: targets.length, okCount, results, ...(skipped.length ? { skipped } : {}) };
  event({ ...res, status: 'end', stopped: batch.stopped });
  return res;
}

// ---------- 定时运行（chrome.alarms） ----------
function nextDaily(at) {
  const [h, m] = String(at || '09:00').split(':').map(Number);
  const d = new Date();
  d.setHours(h || 0, m || 0, 0, 0);
  if (d.getTime() <= Date.now() + 1000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

async function syncSchedules() {
  for (const a of await chrome.alarms.getAll()) if (a.name.startsWith('sched:')) await chrome.alarms.clear(a.name);
  for (const f of await store.listFlows()) {
    const s = f.schedule;
    if (!s?.enabled) continue;
    if (s.mode === 'daily') chrome.alarms.create('sched:' + f.id, { when: nextDaily(s.at), periodInMinutes: 1440 });
    else {
      const every = Math.max(1, Number(s.every) || 60);
      chrome.alarms.create('sched:' + f.id, { delayInMinutes: every, periodInMinutes: every });
    }
  }
}

async function runScheduled(flowId) {
  const flow = await store.getFlow(flowId);
  if (!flow?.schedule?.enabled) return;
  if ([...runs.values()].some((r) => r.flow.id === flowId)) return; // 上一次还没跑完
  const agent = { id: 'sched:' + flow.id, name: $t('tags.sched', { name: flow.name }) };
  const scope = normalizeScope(flow.scope);
  if (scope) { // 有范围：到点在已经打开的这些标签页里运行，不新开
    try {
      const res = await runBatch({ flow, scope, agent });
      broadcast({ type: 'log', level: res.ok ? 'info' : 'error', msg: res.ok ? $t('bg.schedDone', { name: flow.name }) : $t('bg.schedFailed', { name: flow.name, err: `${res.okCount} / ${res.total}` }), t: Date.now() });
    } finally { await tags.releaseAgent(agent.id); }
    return;
  }
  // 在最近使用的窗口里新开一个标签页，默认留在后台，不打断用户
  const set = await store.getSettings();
  const tab = await chrome.tabs.create({ url: 'about:blank', active: !!set.foreground || set.engine === 'native' });
  try {
    const { done } = await startRun({ flow, tabId: tab.id, agent });
    const res = await done;
    broadcast({ type: 'log', level: res.ok ? 'info' : 'error', msg: res.ok ? $t('bg.schedDone', { name: flow.name }) : $t('bg.schedFailed', { name: flow.name, err: res.error }), t: Date.now() });
  } finally {
    await tags.releaseAgent(agent.id);
    if (flow.schedule.closeTab !== false) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---------- 录制 ----------
// 内容脚本没有语言包：开始录制 / 拾取时把要显示的文字一起发过去
const contentStrings = () => ({ pickHint: $t('content.pickHint'), pwMasked: $t('content.pwMasked'), fileMasked: $t('content.fileMasked'), recOn: $t('panel.recording'), recPaused: $t('recx.paused'), recPause: $t('recx.pause'), recResume: $t('recx.resume'), recStop: $t('panel.stopRec') });
// 页面上的录制条显示步数和暂停状态
const recInfo = () => ({ n: rec.steps.length, paused: rec.paused });
function showRecInfo() {
  if (rec.on) chrome.tabs.sendMessage(rec.tabId, { bb: 'recInfo', ...recInfo() }, { frameId: 0 }).catch(() => {});
  broadcast({ type: 'recInfo', ...recInfo() });
}

// 新标签页 / 空白页：还没有网址，录制时等用户输入网址（导航记为 open）
const isBlankTab = (url) => /^(about:blank|chrome:\/\/newtab|chrome-search:\/\/|edge:\/\/newtab)/.test(url || '');

// 没指定标签页时录用户正在看的标签页（侧边栏旁边那个），包括新标签页；它是编辑器等插件页面时才退回最近的网页。
// append：追加到已有流程，接着原来的页面录，不加开始时的 open
// flowId / base：录进哪个流程、从第几步开始。面板中途关掉也不丢：停止时后台直接写进流程
async function recStart({ tabId, append = false, flowId = null, base = 0 }) {
  if (rec.on) throw new Error($t('bg.alreadyRecording'));
  let tab = tabId ? await chrome.tabs.get(Number(tabId)) : null;
  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active && (isWeb(active.url) || isBlankTab(active.url || active.pendingUrl)) ? active : await resolveTab();
  }
  const web = isWeb(tab.url);
  if (!web && !isBlankTab(tab.url || tab.pendingUrl)) throw new Error($t('bg.recNeedWebTab'));
  rec.on = true;
  rec.paused = false;
  rec.tabId = tab.id;
  rec.steps = [];
  rec.flowId = flowId;
  rec.base = base;
  if (web && !append) pushRec({ cmd: 'open', target: tab.url, comment: $t('rec.openStart') });
  if (web) await toAllFrames(tab.id, { bb: 'recStart', i18n: contentStrings(), ...recInfo() });
  return { tabId: tab.id };
}

async function recStop() {
  if (!rec.on) return { steps: [] };
  // 先让页面交出还没提交的输入（输入后直接点「停止录制」时还没触发 focusout），再结束录制
  await toAllFrames(rec.tabId, { bb: 'recStop' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  rec.on = false;
  if (picking?.as) await API.pickCancel();
  const f = rec.flowId && await store.getFlow(rec.flowId);
  if (f && rec.steps.length) await store.saveFlow({ ...f, steps: [...f.steps.slice(0, rec.base), ...rec.steps] });
  broadcast({ type: 'recState', on: false, steps: rec.steps });
  return { steps: rec.steps };
}

function pushRec(step, replaceLast = 0) {
  if (rec.paused) return;
  const s = normalizeStep(step);
  // 选文件的框是由上一步点击打开的：回放时直接给文件，不用再点（点了会弹出系统的选择框）
  const dropClick = !!step.dropClick && rec.steps[rec.steps.length - 1]?.cmd === 'click';
  if (dropClick) rec.steps.pop();
  if (replaceLast) {
    // 双击：撤掉之前同目标的单击
    for (let i = 0; i < replaceLast; i++) {
      const last = rec.steps[rec.steps.length - 1];
      if (last && last.cmd === 'click' && last.target === s.target) rec.steps.pop();
    }
  }
  rec.steps.push(s);
  broadcast({ type: 'rec', step: s, replaceLast, ...(dropClick ? { dropClick } : {}) });
  showRecInfo();
}

function recPause(on) {
  if (!rec.on) return;
  rec.paused = on;
  showRecInfo();
}

function recUndo() {
  if (!rec.on || !rec.steps.length) return;
  rec.steps.pop();
  broadcast({ type: 'recUndo' });
  showRecInfo();
}

// 录制中插入「提取文字」「等待出现」：在页面上点一下元素，这次点击不会触发网页、也不会被录成点击
async function recPick(as) {
  if (!rec.on || !['extract', 'waitFor'].includes(as)) return;
  await API.pick({ tabId: rec.tabId });
  picking.as = as;
}

function onRecTabSwitch(t) {
  const url = t.pendingUrl || t.url || '';
  if (!isWeb(url) && !isBlankTab(url)) return; // 去看了一眼设置、插件页面：不是流程的一部分
  let key = t.title || url;
  try { const u = new URL(url); key = u.host + u.pathname; } catch { /* 用标题 */ }
  pushRec({ cmd: 'switchTab', target: key, comment: $t('rec.switchTab') });
  const old = rec.tabId;
  rec.tabId = t.id;
  toAllFrames(old, { bb: 'recStop' }).catch(() => {});
  toAllFrames(t.id, { bb: 'recStart', i18n: contentStrings(), ...recInfo() }).catch(() => {});
}

chrome.webNavigation.onCommitted.addListener((d) => {
  if (!rec.on || d.tabId !== rec.tabId || d.frameId !== 0) return;
  if (d.transitionQualifiers?.includes('forward_back')) pushRec({ cmd: 'back', comment: $t('rec.backForward') });
  else if (d.transitionType === 'reload') pushRec({ cmd: 'reload' });
  else if (['typed', 'auto_bookmark', 'generated', 'keyword'].includes(d.transitionType)) pushRec({ cmd: 'open', target: d.url });
});

// ---------- 统一 API ----------
let settingsCache = null;

const API = {
  async state() {
    return {
      version: chrome.runtime.getManifest().version,
      running: latestRun() ? runInfo(latestRun()) : null,
      runs: [...runs.values()].map(runInfo),
      recording: rec.on ? { tabId: rec.tabId, steps: rec.steps, paused: rec.paused, flowId: rec.flowId, base: rec.base } : null,
      picking: !!picking,
      bridge: bridgeStatus(),
      bridgeFiles: await bridgeFiles(),
    };
  },
  meta: () => ({ commands: COMMANDS, categories: CATEGORIES, locatorHelp: LOCATOR_HELP, presets: ai.PROVIDER_PRESETS }),

  listFlows: () => store.listFlows(),
  getFlow: ({ id }) => store.getFlow(id),
  async saveFlow({ flow }) {
    const f = await store.saveFlow(flow);
    await syncSchedules();
    const issues = flowIssues(f);
    return issues.length ? { ...f, issues } : f;
  },
  async deleteFlow({ id }) {
    await store.deleteFlow(id);
    await syncSchedules();
  },
  async importFlows({ data }) {
    const list = Array.isArray(data) ? data : Array.isArray(data?.flows) ? data.flows : [data];
    const saved = [];
    for (const f of list) {
      const n = normalizeFlow(f);
      if (await store.getFlow(n.id)) n.id = genId();
      saved.push(await store.saveFlow(n));
    }
    return saved.map((f) => ({ id: f.id, name: f.name }));
  },
  async exportFlows({ ids }) {
    const all = ids?.length ? ids : (await store.listFlows()).map((f) => f.id);
    return { flows: (await Promise.all(all.map((id) => store.getFlow(id)))).filter(Boolean) };
  },

  getSettings: () => store.getSettings(),
  async saveSettings({ settings }) {
    const prevLang = settingsCache?.lang;
    const s = await store.saveSettings(settings);
    settingsCache = s;
    if (s.lang !== prevLang) await applyLang(s.lang);
    configureBridge(s.bridge, api, bridgeOpts);
    tags.configureTags({ idleMs: tagIdleMs(s), closeMs: closeIdleMs(s) });
    keepAlive(runs.size > 0 || s.bridge.enabled);
    await syncSchedules();
    broadcast({ type: 'settings' }); // 其他已打开的页面（侧边栏、开发者 API 页）同步本机桥接的开关
    return s;
  },
  history: () => store.getHistory(),

  // 仅面板按钮可以主动查询和下载。来源、版本和平台由扩展核对，不接受外部 URL。
  async extensionUpdate({ agent, download }) {
    if (!tags.isUser(agent)) throw new Error($t('update.userOnly'));
    return download ? downloadUpdate() : checkUpdates(true);
  },

  // 本机服务：立即检测 / 启动（「检测」按钮）
  bridgeCheck: (p) => bridgeCheck(!!p?.takeOver),
  async nativeStatus() {
    if (bridgeStatus().status !== 'on') return { bridge: false };
    try { return { bridge: true, ...(await bridgeRequest('input.status', {}, 5000)) }; } catch { return { bridge: true, old: true }; }
  },
  nativePrompt: () => bridgeRequest('input.prompt', {}, 5000),
  // 插件装在哪个浏览器、是不是静默启动的、能不能一键重启
  browserInfo: ({ fresh } = {}) => browserInfo({ fresh }),
  // 一键重启当前浏览器并带上静默参数。会关掉所有窗口：只有面板里的用户能用，外部 AI / 脚本不行
  async restartBrowser({ agent }) {
    if (!tags.isUser(agent)) throw new Error($t('silent.userOnly'));
    const info = await browserInfo({ fresh: true });
    if (info.service !== 'ready') throw new Error($t(info.service === 'old' ? 'silent.needUpdate' : 'silent.needService'));
    for (const r of runs.values()) r.stop();
    if (rec.on) await recStop();
    await requestRestart();
    keepAlive(true);
    // 浏览器还在：多半是有网页在问「要离开吗」，被取消了
    setTimeout(() => { cancelRestart(); broadcast({ type: 'restartFailed' }); }, 65000);
    return {};
  },
  // 在桌面生成「静默启动」图标：会往用户的电脑上放东西，只有面板里的用户能用
  async makeShortcut({ agent }) {
    if (!tags.isUser(agent)) throw new Error($t('silent.iconUserOnly'));
    const info = await browserInfo({ fresh: true });
    if (info.service === 'missing') throw new Error($t('silent.iconNeedService'));
    const v = { browser: info.name };
    const r = await makeShortcut({ name: $t('silent.iconName', v), ask: $t('silent.confirm', v), ok: $t('silent.restart'), cancel: $t('common.cancel'), failed: $t('silent.iconFailed', v) });
    if (r.old) throw new Error($t('silent.iconNeedUpdate'));
    return r;
  },
  // 双击桌面图标、用户同意重启后，由本机服务调用：只存下标签页列表，重新打开后核对。连着的不是要重启的那个浏览器时不存
  async prepareRestart({ path }) {
    if ((await browserInfo({ fresh: true })).path !== path) return { saved: false };
    await savePlan();
    keepAlive(true);
    setTimeout(cancelRestart, 65000); // 没有退出
    return { saved: true };
  },
  // 连接页（服务打开浏览器时打开它）：没勾选就启用本机桥接，等连上服务
  async bridgeConnectNow() {
    const s = await store.getSettings();
    if (!s.bridge.enabled) await API.saveSettings({ settings: { bridge: { ...s.bridge, enabled: true } } });
    await bridgeCheck(true);
    for (let i = 0; i < 40 && bridgeStatus().status !== 'on'; i++) await new Promise((r) => setTimeout(r, 250));
    return bridgeStatus();
  },
  // 页面保存了插件自带的文件（本机服务程序 / Python 客户端）后登记下载记录，用于显示路径与安装命令
  async bridgeFileSaved({ file, id, path, os }) {
    const { bridgeFiles: files = {} } = await chrome.storage.local.get('bridgeFiles');
    files[file === 'python' ? 'python' : 'bridge'] = { id, path, os, version: chrome.runtime.getManifest().version, at: Date.now() };
    await chrome.storage.local.set({ bridgeFiles: files });
    return files;
  },

  // 网页标签页。被占用的带 owner（谁在操作）、mine（是不是调用者自己）；AI 开的带 openedBy（谁开的）、openedByMe，没有的是用户自己的；
  // idleSec：多久没用了（AI 用过的从最后一次操作算，其它的从用户最后一次看它算）
  async tabs({ agent } = {}) {
    const tabs = await chrome.tabs.query({});
    return tabs.filter((t) => isWeb(t.url) || tags.tagOf(t.id) || tags.openedInfo(t.id)).map((t) => {
      const g = tags.tagOf(t.id);
      const o = tags.openedInfo(t.id);
      const last = g?.last ?? o?.last ?? (t.active ? Date.now() : t.lastAccessed);
      return {
        id: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId,
        ...(g ? { owner: g.owner.name, mine: g.owner.id === agent?.id, ...(g.owner.id === tags.USER_ID ? { user: true } : {}) } : {}),
        ...(o ? { openedBy: o.name, openedByMe: o.id === agent?.id } : {}),
        ...(last ? { idleSec: Math.max(0, Math.round((Date.now() - last) / 1000)) } : {}),
      };
    });
  },
  async targetTab({ tabId, agent } = {}) {
    const t = await resolveTab(tabId, agent);
    return { id: t.id, title: t.title, url: t.url };
  },

  // ---------- 多个 AI 同时操作：标签页的「操作标签」 ----------
  // 给 AI 一个自己的标签页，标记为它在操作，放进以它命名的标签组。
  // 多个 AI 共用一个窗口、各用各的后台标签页，用户正在看的页面不动；只有系统级输入要点看得见的页面，默认才放在 AI 自己的窗口里。
  // 它已经有一个自己开的标签页时换成新网址接着用；newTab：确实要再开一个（同时用两个页面）
  async openTab({ url, newWindow, newTab = false, agent }) {
    if (url && !/^[a-z][\w+.-]*:/i.test(url)) url = 'https://' + url;
    const ai = !!agent && !tags.isUser(agent);
    const set = await store.getSettings();
    const front = set.engine === 'native' || !!set.foreground;
    const ownWindow = ai && (newWindow ?? set.engine === 'native');
    let tab = ai && !newTab ? await reusableTab(agent, ownWindow) : null;
    const reused = !!tab;
    if (reused) {
      opening.add(tab.id);
      try {
        await allowLeave(tab.id);
        await chrome.tabs.update(tab.id, { url: url || 'about:blank', ...(front ? { active: true } : {}) });
        await new Promise((r) => setTimeout(r, 150)); // 等跳转开始，不把旧页面当成加载完了
      } catch (e) { opening.delete(tab.id); throw e; }
    } else if (ownWindow) {
      const wid = await tags.agentWindow(agent.id);
      if (wid != null) tab = await chrome.tabs.create({ windowId: wid, url: url || 'about:blank', active: true });
      else {
        // 不抢用户的焦点；和当前窗口错开一点，不会被完全挡住（完全被挡住的窗口 Chrome 会降低刷新频率）
        const cur = await chrome.windows.getLastFocused().catch(() => null);
        const at = cur?.state === 'normal' ? { left: cur.left + 48, top: cur.top + 48, width: cur.width, height: cur.height } : {};
        const make = (bounds) => chrome.windows.create({ url: url || 'about:blank', focused: false, type: 'normal', ...bounds });
        const w = await make(at).catch(() => make({})); // 错开后超出屏幕太多时 Chrome 不接受：改用默认位置
        tab = w.tabs[0];
        tags.setAgentWindow(agent.id, w.id);
      }
    } else if (ai) {
      const wid = await sharedWindow();
      tab = wid != null ? await chrome.tabs.create({ windowId: wid, url: url || 'about:blank', active: front })
        : (await chrome.windows.create({ url: url || 'about:blank', focused: false, type: 'normal' })).tabs[0];
    } else tab = await chrome.tabs.create({ url: url || 'about:blank', active: true }); // 没有身份的调用之后按「当前标签页」找它，要在前台
    try {
      if (ai) {
        opening.add(tab.id);
        if (!reused) tags.markOpened(tab.id, agent);
        await tags.claim(tab.id, agent);
        await tags.groupTab(tab.id, agent).catch(() => {});
      }
      const t = (url ? await tabLoaded(tab.id) : null) || (await chrome.tabs.get(tab.id));
      return { tabId: t.id, windowId: t.windowId, url: t.url || t.pendingUrl || 'about:blank', title: t.title || '', ...(reused ? { reused } : {}), ...(ai ? { note: $t('tags.openNote') } : {}) };
    } finally { opening.delete(tab.id); }
  },
  // 释放标签页；不传 tabId 释放调用者占用的全部。AI 自己开的一并关闭（keep：只释放，页面留给用户看），正在运行的不关。
  // 面板里的用户可以释放任何人的，只释放、不关闭
  async releaseTab({ tabId, keep = false, agent }) {
    if (!agent) return { released: [] };
    const user = tags.isUser(agent);
    if (tabId != null) tabId = Number(tabId);
    const own = user ? [] : tags.openedTabs(agent.id).filter((id) => tabId == null || id === tabId);
    const released = tabId == null ? await tags.releaseAgent(agent.id) : (await tags.release(tabId, agent, { any: user })) ? [tabId] : [];
    const closed = [];
    for (const id of own) {
      if (keep) tags.keep(id);
      else if (!runOnTab(id) && !opening.has(id) && await closeQuietly(id)) closed.push(id);
    }
    return { released, ...(user ? {} : { closed }) };
  },
  // 本机服务通知：AI 的会话结束了（stdio 客户端退出、HTTP 客户端结束会话）。只释放：客户端断线重连会换会话号，它开的标签页由空闲检查关掉
  async releaseAgent({ agent }) {
    return { released: agent && !tags.isUser(agent) ? await tags.releaseAgent(agent.id) : [] };
  },
  async tabTags() {
    const out = [];
    for (const g of tags.list()) {
      const t = await chrome.tabs.get(g.tabId).catch(() => null);
      if (t) out.push({ ...g, owner: g.owner.name, title: t.title, url: t.url, ago: tags.fmtAgo(g.idleMs) });
    }
    return out;
  },
  // 面板运行前问：目标标签页是不是正被别人占着（是的话面板问要不要接管）
  async tabOwner({ tabId, agent }) {
    const tab = await resolveTab(tabId, agent);
    const g = tags.tagOf(tab.id);
    if (!g || g.owner.id === agent?.id) return null;
    return { tabId: tab.id, owner: g.owner.name, ago: tags.fmtAgo(Date.now() - g.last), title: tab.title, running: !!runOnTab(tab.id) };
  },

  // 运行流程。wait=true 时等待结束并返回结果（桥接/测试使用）
  // resume=true：从该流程上次中断的位置（含循环进度与变量）继续
  // scope：运行范围（'tab' / 'browser' / 'sites' 或 { type, sites }），省略时用流程自己的；指定了 tabId 或只跑部分步骤时只在一个标签页运行
  async run({ flow, flowId, tabId, scope, sites, vars, uploads, startAt, only, settings, wait = false, resume = false, agent, force }) {
    const f = flow || (await store.getFlow(flowId));
    if (!f) throw new Error($t('bg.flowNotFound'));
    const range = tabId || only != null || startAt || resume ? null : normalizeScope(scope ?? f.scope, sites);
    if (range) {
      const nf = normalizeFlow(f);
      const { errors } = validateFlow(nf);
      if (errors.length) throw new Error($t('run.stepError', { n: errors[0].i + 1, msg: errors[0].msg }));
      const done = runBatch({ flow: nf, scope: range, vars, uploads, settings, agent });
      if (wait) return done;
      done.catch((e) => broadcast({ type: 'batch', status: 'end', flowId: nf.id, name: nf.name, ok: false, error: e.message, total: 0, okCount: 0, results: [], ai: !!agent && !tags.isUser(agent) }));
      return { batch: true };
    }
    let initLoops = null;
    if (resume) {
      const c = await store.getCheckpoint(f.id);
      if (!c) throw new Error($t('bg.noCheckpoint'));
      const nf = normalizeFlow(f);
      if (c.hash !== flowHash(nf) && c.hash !== legacyFlowHash(nf)) throw new Error($t('bg.checkpointStale'));
      vars = { ...c.vars, ...(vars || {}) };
      startAt = c.pc;
      initLoops = c.loops;
    }
    const { run, done } = await startRun({ flow: f, tabId, vars, uploads, startAt, only, initLoops, settings, agent, force });
    if (wait) return done;
    done.catch(() => {});
    return { runId: run.id, tabId: run.tabId };
  },
  scopeTabs: ({ scope, sites, agent }) => scopeTabs(normalizeScope(scope, sites) || { type: 'browser' }, agent),
  listVars: () => store.kvList(),
  deleteVar: ({ name }) => store.kvDelete(name),
  listDatasets: () => store.datasetList(),
  getDataset: ({ name }) => store.datasetGet(name),
  clearDataset: ({ name }) => store.datasetClear(name),
  restoreExamples: () => seedExamples(),
  getCheckpoint: ({ flowId }) => store.getCheckpoint(flowId),
  clearCheckpoint: ({ flowId }) => store.clearCheckpoint(flowId),

  // 直接执行一组步骤（脚本调用 / AI 工具调用）
  async runSteps({ steps, tabId, vars, settings, agent }) {
    const flow = { id: 'adhoc', name: $t('bg.adhocName'), steps: Array.isArray(steps) ? steps : [steps] };
    const { done } = await startRun({ flow, tabId, vars, settings, agent });
    return done;
  },
  stop({ runId, all, agent } = {}) {
    if (all || !runId || tags.isUser(agent)) batches.forEach((b) => { if ((b.agent?.id ?? null) === (agent?.id ?? null) || (tags.isUser(agent) && isSched(b.agent))) b.stopped = true; });
    if (all) runs.forEach((r) => ownsRun(r, agent) && r.stop());
    else pickOwnRun(runId, agent)?.stop();
    return {};
  },
  pause({ runId, agent } = {}) { pickOwnRun(runId, agent)?.pause(); return {}; },
  resume({ runId, agent } = {}) { pickOwnRun(runId, agent)?.resume(); return {}; },
  step({ runId, agent } = {}) { pickOwnRun(runId, agent)?.stepOnce(); return {}; },

  recStart: (p) => recStart(p),
  recStop: () => recStop(),
  recPause: ({ on }) => recPause(!!on),
  recUndo: () => recUndo(),
  recPick: ({ as }) => recPick(as),

  async pick({ tabId }) {
    const tab = await resolveTab(tabId);
    if (picking) await toAllFrames(picking.tabId, { bb: 'pickStop' }).catch(() => {});
    picking = { tabId: tab.id };
    await chrome.tabs.update(tab.id, { active: true });
    await toAllFrames(tab.id, { bb: 'pickStart', i18n: contentStrings() });
    return { tabId: tab.id };
  },
  async pickCancel() {
    if (picking) await toAllFrames(picking.tabId, { bb: 'pickStop' }).catch(() => {});
    picking = null;
    return {};
  },
  async locate({ target, tabId, index, frame, agent }) {
    const tab = await resolveTab(tabId, agent);
    const r = await pageMessage(tab.id, { bb: 'highlight', target, index }, frame);
    return { count: r.count, visible: r.visible, items: r.items };
  },
  async snapshot({ tabId, maxItems, format, frame, agent }) {
    const tab = await resolveTab(tabId, agent);
    const snap = await pageSnapshot(tab.id, { maxItems: maxItems ?? (format === 'text' ? 200 : 250), maxText: format === 'text' ? 3000 : 4000, frame });
    return format === 'text' ? ai.formatSnapshot(snap) : snap; // MCP 用文本版
  },
  async screenshot({ tabId, full, agent }) {
    const tab = await resolveTab(tabId, agent);
    const { engine, foreground } = await store.getSettings();
    // 智能模式：标签页在后台、浏览器又是静默启动的，就经调试接口截，不用切标签页
    const quiet = engine === 'auto' && !tab.active && (await browserInfo().catch(() => null))?.silent === true;
    if ((engine === 'dom' || engine === 'auto') && !full && !quiet) {
      // DOM 引擎下不接管页面：用可见区域截图（目标标签需在前台）。别人占着、又不在前台的标签页不去切换它
      const g = !tab.active && tags.tagOf(tab.id);
      if (g && g.owner.id !== agent?.id) throw new Error($t('tags.shotBusy', { tab: tab.id, owner: g.owner.name }));
      return { url: await captureTab(tab.id, { stay: foreground }) };
    }
    const attachedBefore = cdp.isAttached(tab.id);
    try {
      if (!attachedBefore) await cdp.attach(tab.id, { remote: engine === 'remote' });
      return { url: await cdp.screenshot(tab.id, { full }) };
    } finally {
      if (!attachedBefore && !runOnTab(tab.id)) await cdp.detach(tab.id);
    }
  },
  async detach({ tabId, agent }) {
    const tab = await resolveTab(tabId, agent);
    if (runOnTab(tab.id)) throw new Error($t('bg.cannotDetachRunning'));
    await tags.assertUsable(tab.id, agent);
    await cdp.listenStop(tab.id).catch(() => {});
    await stopHook(tab.id).catch(() => {});
    await cdp.detach(tab.id);
    return {};
  },
  async read({ tabId, target, prop, all, frame, agent }) {
    const tab = await resolveTab(tabId, agent);
    return (await pageMessage(tab.id, { bb: 'read', target, prop, all }, frame)).value;
  },

  // ---------- AI ----------
  async aiTest() {
    const s = await store.getSettings();
    return ai.testConnection(s.ai);
  },
  async aiCacheTest() {
    const s = await store.getSettings();
    return ai.cacheTest(s.ai);
  },
  async aiGenerate({ task, useSnapshot = true, flow, tabId, contract, verify = true }) {
    const s = await store.getSettings();
    const snapshot = useSnapshot ? await snapshotOrWarn(tabId) : null;
    const gen = await ai.generateFlow(s.ai, { task, snapshot, flow, contract });
    // 生成后用当前真实页面自检抓取步骤：取不到值的字段交给 AI 依据真实 HTML 修正，修正后再验证
    if (verify && snapshot) {
      gen.checks = await verifyScrapes(s.ai, gen, tabId, task).catch((e) => [{ error: e.message }]);
    }
    return gen;
  },
  async aiAgent({ goal, tabId, maxSteps = 15, settings, vars, agent }) {
    const s = await store.getSettings();
    if (!ai.aiReady(s.ai)) throw new Error($t('bg.aiNotConfigured'));
    const flow = { id: 'agent', name: $t('bg.agentName'), steps: [{ cmd: 'ai', value: goal, opts: { maxSteps } }] };
    const { done } = await startRun({ flow, tabId, vars, settings, agent });
    return done;
  },

  // ---------- 长流程：任务拆解 → 片段 + 工作流 ----------
  async aiPlan({ task, useSnapshot = true, tabId }) {
    const s = await store.getSettings();
    const snapshot = useSnapshot ? await snapshotOrWarn(tabId) : null;
    return ai.planWorkflow(s.ai, { task, snapshot });
  },
  // 按规划创建：每个片段单独保存（可单独运行 / 复用），工作流用 call 串联
  async createFromPlan({ plan }) {
    const names = new Set((await store.listFlows()).map((x) => x.name));
    const uniq = (n) => { let x = n, i = 2; while (names.has(x)) x = `${n} ${i++}`; names.add(x); return x; };
    const keyToName = {};
    const segments = [];
    for (const sg of plan.segments || []) {
      const name = uniq(sg.name);
      keyToName[sg.key] = name;
      const contract = { goal: sg.goal, startUrl: sg.startUrl, params: sg.inputs, outputs: sg.outputs };
      // 还没有确定步骤的片段先放一个 ai 步骤：可以直接运行（由 AI 现场完成），之后再「探索并固化」
      const steps = sg.steps?.length ? sg.steps : [{ cmd: 'ai', value: ai.contractText(contract), opts: { maxSteps: 15 }, comment: $t('bg.segPending') }];
      const f = await store.saveFlow({ id: genId(), name, kind: 'segment', goal: sg.goal, startUrl: sg.startUrl, params: sg.inputs, outputs: sg.outputs, steps });
      segments.push({ id: f.id, name: f.name, steps: f.steps.length, pending: !sg.steps?.length });
    }
    const mapStep = (st) => (st && st.cmd === 'call' && keyToName[st.target] ? { ...st, target: keyToName[st.target] } : st);
    const wf = await store.saveFlow({ id: genId(), name: uniq(plan.name || $t('bg.newWorkflow')), desc: plan.desc, kind: 'workflow', vars: plan.vars || {}, steps: (plan.workflow || []).map(mapStep) });
    await syncSchedules();
    return { workflowId: wf.id, workflowName: wf.name, segments };
  },
  // 按给定顺序把流程串成工作流（不用 AI）：依次 call；片段的输出按名称写回工作流变量，
  // 后面的片段按同名参数自动取用；还没有来源的参数汇总成工作流的运行参数
  async chainFlows({ flowIds, name }) {
    const flows = (await Promise.all((flowIds || []).map((id) => store.getFlow(id)))).filter(Boolean);
    if (flows.length < 2) throw new Error($t('org.needTwo'));
    const all = await store.listFlows();
    const params = [];
    const produced = new Set();
    const steps = flows.map((f) => {
      for (const p of f.params || []) if (!produced.has(p.name) && !params.some((x) => x.name === p.name)) params.push({ ...p });
      for (const o of f.outputs || []) produced.add(o.name);
      const target = all.filter((x) => x.name === f.name).length > 1 ? f.id : f.name; // 重名时用 id
      return { cmd: 'call', target, ...(f.goal || f.desc ? { comment: String(f.goal || f.desc).slice(0, 80) } : {}) };
    });
    const names = new Set(all.map((x) => x.name));
    let wfName = name || $t('org.chainName', { n: flows.length });
    for (let i = 2; names.has(wfName); i++) wfName = `${name || $t('org.chainName', { n: flows.length })} ${i}`;
    const wf = await store.saveFlow({ id: genId(), name: wfName, kind: 'workflow', desc: $t('org.chainDesc', { names: flows.map((f) => f.name).join(' → ') }), params, steps });
    await syncSchedules();
    return { id: wf.id, name: wf.name, steps: wf.steps.length, params: params.map((p) => p.name) };
  },
  // 让 AI 把已保存的流程重新梳理成片段 + 工作流：只返回方案（附校验结果），确认后用 createFromPlan 创建，原流程不改动
  async aiReorganize({ flowIds, goal }) {
    const s = await store.getSettings();
    if (!ai.aiReady(s.ai)) throw new Error($t('bg.aiNotConfigured'));
    const flows = (await Promise.all((flowIds || []).map((id) => store.getFlow(id)))).filter(Boolean);
    if (!flows.length) throw new Error($t('org.noneSelected'));
    if (JSON.stringify(flows.map((f) => f.steps)).length > 150000) throw new Error($t('org.tooLarge'));
    const plan = await ai.reorganizeFlows(s.ai, { flows, goal });
    plan.issues = await checkPlan(plan);
    return plan;
  },
  // 片段「探索并固化」：AI 在当前页面按片段约定完成一次，把执行过的动作换成稳定定位并参数化，替换片段步骤
  async aiCompileSegment({ id, tabId, vars = {}, maxSteps = 20, save = true }) {
    const seg = await store.getFlow(id);
    if (!seg) throw new Error($t('bg.segNotFound'));
    const params = seg.params || [];
    const values = { ...Object.fromEntries(params.filter((p) => p.default !== undefined).map((p) => [p.name, p.default])), ...(seg.vars || {}), ...vars };
    const contract = { goal: seg.goal || seg.desc || seg.name, startUrl: seg.startUrl, params, outputs: seg.outputs };
    const goal = ai.contractText(contract) + (params.length ? '\n本次参数取值：' + params.map((p) => `${p.name}=${JSON.stringify(values[p.name] ?? '')}`).join('，') : '');
    const r = await API.aiAgent({ goal, tabId, maxSteps, vars: values });
    if (!r.ok) throw new Error($t('bg.exploreFailed') + r.error);
    const recorded = parameterize(r.recorded || [], params, values);
    if (seg.startUrl && recorded[0]?.cmd !== 'open') recorded.unshift({ cmd: 'open', target: seg.startUrl, comment: $t('rec.segStart') });
    const missing = (seg.outputs || []).filter((o) => !recorded.some((st) => ['extract', 'scrape', 'set', 'eval', 'request', 'waitPacket'].includes(st.cmd) && (st.value === o.name || st.target === o.name)));
    if (save && recorded.length) await store.saveFlow({ ...seg, steps: recorded });
    return { steps: recorded, result: r.vars?.$ai ?? null, usage: r.vars?.$aiUsage || null, missingOutputs: missing.map((o) => o.name) };
  },
  async aiExtract({ instruction, schema, tabId, target, agent }) {
    const s = await store.getSettings();
    const tab = await resolveTab(tabId, agent);
    const page = await pageMessage(tab.id, { bb: 'pageText', target, max: 30000 });
    return ai.extractData(s.ai, { instruction, schema, text: page.value, url: tab.url });
  },
};

// 正在打开、还没加载完的标签页：同一个 AI 同时要两个标签页时不抢它，另开一个
const opening = new Set();

// 这个 AI 可以接着用的标签页：它自己开的、没在运行。要放在自己的窗口里时，只认那个窗口里的
async function reusableTab(agent, ownWindow) {
  const wid = ownWindow ? await tags.agentWindow(agent.id) : null;
  for (const id of tags.openedTabs(agent.id)) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t && (!ownWindow || t.windowId === wid) && !runOnTab(id) && !opening.has(id)) return t;
  }
  return null;
}

// 保存后给出的提醒（不阻止保存）：结构问题、只在那一次快照里有效的 ref 定位、没写网站的范围
function flowIssues(f) {
  const out = validateFlow(f).errors.map((e) => $t('run.stepError', { n: e.i + 1, msg: e.msg }));
  f.steps.forEach((s, i) => { if (/^ref:/.test(s.target)) out.push($t('run.stepError', { n: i + 1, msg: $t('scope.refTarget') })); });
  if (f.scope?.type === 'sites' && !f.scope.sites.length) out.push($t('scope.noSites'));
  return out;
}

// 方案校验：片段与工作流的结构问题、call 到不存在的片段或流程（只提示，不阻止创建）
async function checkPlan(plan) {
  const issues = [];
  const keys = new Set((plan.segments || []).map((s) => s.key));
  const names = new Set((await store.listFlows()).flatMap((f) => [f.name, f.id]));
  const check = (name, steps) => {
    try {
      for (const e of validateFlow(normalizeFlow({ name, steps })).errors) issues.push($t('org.stepIssue', { name, n: e.i + 1, msg: e.msg }));
    } catch (e) { issues.push(name + $t('common.colon') + e.message); }
    for (const st of steps || []) if (st?.cmd === 'call' && st.target && !keys.has(st.target) && !names.has(st.target)) issues.push($t('org.callMissing', { name: st.target }));
  };
  for (const sg of plan.segments || []) check(sg.name, sg.steps);
  check(plan.name, plan.workflow);
  return [...new Set(issues)];
}

// 补充缺少的演示；用户没改过步骤的演示（与任一语言的内置版本或上次内置的版本一致）换成当前语言的新版，
// 保留用户自己的定时设置和参数默认值；改过步骤的保持不动
async function seedExamples() {
  const { exampleHashes = {} } = await chrome.storage.local.get('exampleHashes');
  await Promise.all(LANGUAGES.map((l) => loadLang(l.code)));
  const variants = {};
  const names = {};
  for (const l of LANGUAGES) {
    for (const v of inLang(l.code, exampleFlows)) {
      (variants[v.id] ||= new Set()).add(flowHash(normalizeFlow(v)));
      (names[v.id] ||= new Set()).add(v.name);
    }
  }
  const added = [];
  for (const f of exampleFlows()) {
    if (RETIRED_EXAMPLES.includes(f.id)) continue;
    const freshHash = flowHash(normalizeFlow(f));
    const cur = await store.getFlow(f.id);
    if (!cur) {
      added.push((await store.saveFlow(f)).name);
      exampleHashes[f.id] = freshHash;
      continue;
    }
    const nf = normalizeFlow(cur);
    const curHash = flowHash(nf);
    const known = [exampleHashes[f.id], ...(LEGACY_EXAMPLE_HASHES[f.id] || [])];
    const pristine = variants[f.id]?.has(curHash) || known.includes(curHash) || known.includes(legacyFlowHash(nf));
    if (!pristine) continue;
    const ownName = !names[f.id]?.has(cur.name); // 用户改过名称就保留
    if (curHash !== freshHash || (!ownName && cur.name !== f.name)) {
      const params = (f.params || []).map((p) => {
        const old = cur.params?.find((x) => x.name === p.name);
        return old && old.default !== undefined ? { ...p, default: old.default } : p;
      });
      await store.saveFlow({ ...f, params, ...(ownName ? { name: cur.name } : {}), ...(cur.schedule ? { schedule: cur.schedule } : {}) });
      added.push(f.name + $t('bg.updatedSuffix'));
    }
    exampleHashes[f.id] = freshHash;
  }
  await chrome.storage.local.set({ exampleHashes });
  return added;
}

async function verifyScrapes(cfg, flow, tabId, task) {
  const tab = await resolveTab(tabId);
  const checks = [];
  for (const st of flow.steps) {
    if (st.cmd !== 'scrape' || !st.target || /\$\{/.test(st.target) || !st.opts?.fields) continue;
    const trial = async (fields) => (await pageMessage(tab.id, { bb: 'scrape', target: st.target, fields, limit: 5 }, st.opts.frame)).value;
    let rows;
    try { rows = await trial(st.opts.fields); } catch { continue; } // 列表不在当前页面上，无法自检
    if (!rows.length) { checks.push({ target: st.target, note: $t('bg.verifyNoItems') }); continue; }
    const empty = emptyFields(rows.length >= 3 ? rows : [...rows, ...rows, ...rows]);
    if (!empty.length) { checks.push({ target: st.target, ok: true, rows: rows.length }); continue; }
    const html = String((await pageMessage(tab.id, { bb: 'read', target: st.target, prop: 'html' }, st.opts.frame).catch(() => ({}))).value || '').slice(0, 8000);
    const fix = await ai.fixScrapeFields(cfg, { fields: st.opts.fields, emptyKeys: empty, itemHtml: html, task });
    const merged = { ...st.opts.fields, ...(fix?.fields || {}) };
    const after = await trial(merged).catch(() => []);
    const still = emptyFields(after.length >= 3 ? after : [...after, ...after, ...after]);
    const fixed = empty.filter((k) => !still.includes(k));
    if (fixed.length) st.opts.fields = merged;
    checks.push({ target: st.target, empty, fixed, still, reason: fix?.reason || '' });
  }
  return checks;
}

async function snapshotOrWarn(tabId) {
  try {
    return await API.snapshot({ tabId });
  } catch (e) {
    broadcast({ type: 'log', level: 'warn', msg: $t('bg.snapshotFailed') + e.message, t: Date.now() });
    return null;
  }
}

// 把录到的字面量（参数本次取值）替换回 ${参数名}，使固化后的片段可复用
function parameterize(steps, params, values) {
  const subs = params
    .map((p) => ({ name: p.name, v: values[p.name] }))
    .filter((x) => typeof x.v === 'string' && x.v.length >= 2)
    .sort((a, b) => b.v.length - a.v.length);
  const fix = (str) => (typeof str === 'string' ? subs.reduce((acc, x) => acc.split(x.v).join('${' + x.name + '}'), str) : str);
  return steps.map((st) => ({ ...st, value: fix(st.value), target: fix(st.target) }));
}

// ---------- 本机服务 ----------
// 服务的 MCP 工具描述要带命令表与定位语法；服务告知的端口与 token 写回设置（不用手动填）
const bridgeOpts = {
  docs: () => ({ spec: dslSpecText(), locators: LOCATOR_HELP }),
  onServiceInfo: async ({ token, url }) => {
    settingsCache = await store.saveSettings({ bridge: { token, url } });
    broadcast({ type: 'settings' });
  },
  onChange: () => broadcast({ type: 'bridge' }),
};

// 已下载的服务程序 / Python 客户端（exists=false：文件已被移走或删除，不再用它的路径生成安装命令）
async function bridgeFiles() {
  const { bridgeFiles: files = {} } = await chrome.storage.local.get('bridgeFiles');
  for (const f of Object.values(files)) {
    const [it] = await chrome.downloads.search({ id: f.id }).catch(() => []);
    f.exists = it ? it.exists !== false : true; // 下载记录被清除时无法判断，按存在处理
  }
  return files;
}

// 切换界面语言：重新加载语言包、更新右键菜单，并把用户没改过的演示换成新语言版本
async function applyLang(lang) {
  await initI18n(lang);
  setupMenus();
  await seedExamples();
}

async function api(method, params = {}, ctx = {}) {
  await boot.catch(() => {});
  // 首次安装时，演示流程还在写入的空列表会被面板当作「用户没有流程」。
  if (installing) await installing;
  const fn = API[method];
  if (!fn) throw new Error($t('bg.unknownMethod', { method }));
  // 谁在调用：面板 / 开发者页里的用户，或外部 AI / 脚本（本机服务传来的会话身份、脚本自报的名字，没有就是匿名）。
  // 只有面板里的用户能强行接管别人占着的标签页
  const p = { ...params, agent: ctx.panel ? tags.userAgent() : await tags.agentFrom(params?.agent) };
  if (method === 'run') p.uploads = ctx.panel && p.uploads?.length ? await panelUploads(p.uploads) : undefined;
  if (ctx.bridge) delete p.force;
  const res = await fn(p);
  // 经本机桥接（脚本 / MCP 客户端）读取设置时隐藏密钥：AI 编程工具不需要知道你的 API Key
  if (ctx.bridge && (method === 'getSettings' || method === 'saveSettings') && res) {
    return { ...res, ai: { ...res.ai, apiKey: res.ai?.apiKey ? '***' : '' }, bridge: { ...res.bridge, token: res.bridge?.token ? '***' : '' } };
  }
  return res;
}

// 供调试 / 端到端测试直接调用
self.BB = { api, API, store, cdp, tags, Run, events: recentEvents, runScheduled, syncSchedules };

// ---------- 面板连接 ----------
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel') return;
  ports.add(port);
  port.onMessage.addListener(async (m) => {
    if (!m?.call) return;
    const reply = { id: m.id };
    try {
      reply.result = await api(m.call, m.params || {}, { panel: true });
    } catch (e) {
      reply.error = trMsg(e.message || String(e));
    }
    // 等待结果期间侧栏可能已关闭，无法序列化的回复也必须让调用方结束等待。
    if (!ports.has(port)) return;
    try { port.postMessage(reply); }
    catch (e) {
      try { port.postMessage({ id: m.id, error: e.message }); } catch { ports.delete(port); }
    }
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    ports.delete(port);
  });
});

// ---------- 内容脚本消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  const tabId = sender.tab?.id;
  if (msg.bbHello) {
    const state = () => ({ recording: rec.on && tabId === rec.tabId, rec: recInfo(), picking: picking?.tabId === tabId, i18n: contentStrings(), net: netHookState(tabId) });
    languageReady.then(async () => {
      if (sender.frameId && ((rec.on && tabId === rec.tabId) || picking?.tabId === tabId)) {
        const prefix = await capturePrefix(tabId, sender.documentId).catch(() => '');
        sendResponse({ ...state(), prefix });
      } else sendResponse(state());
    });
    return true;
  }
  if (msg.bbEvent === 'rec') {
    if (rec.on && tabId === rec.tabId) pushRec(msg.step, msg.step.replaceLast || 0);
    return;
  }
  if (msg.bbEvent === 'recCtl') { // 页面上录制条的按钮
    if (rec.on && tabId === rec.tabId) msg.op === 'stop' ? recStop() : recPause(msg.op === 'pause');
    return;
  }
  if (msg.bbEvent === 'picked') {
    if (picking?.tabId === tabId) {
      const { as } = picking;
      picking = null;
      toAllFrames(tabId, { bb: 'pickStop' }).catch(() => {});
      if (as) {
        broadcast({ type: 'picked', cancel: true }); // 面板退出「正在拾取」状态
        if (!msg.cancel && rec.on) {
          const n = rec.steps.filter((s) => s.cmd === 'extract').length + 1;
          const { loc, alts } = as === 'extract' ? locByPlace(msg) : msg;
          pushRec({ cmd: as, target: loc, value: as === 'extract' ? 'text' + n : 'visible', targets: alts, comment: msg.desc, ...(msg.frame ? { opts: { frame: msg.frame } } : {}) });
        }
        return;
      }
      broadcast({ type: 'picked', ...msg, frameId: sender.frameId });
    }
    return;
  }
});

cdp.onDetach((tabId, reason) => {
  if (reason === 'canceled_by_user') broadcast({ type: 'log', level: 'warn', msg: $t('bg.debuggerCanceled'), t: Date.now() });
});

// ---------- 安装 / 启动 ----------
let installing;
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  // 在第一次 await 之前保存任务，所有先后打开的面板等待同一次安装。
  if (reason === 'install' || reason === 'update') {
    installing = boot.catch(() => {}).then(seedExamples).finally(() => { installing = null; });
    await installing.catch((e) => console.error('BrowserBot examples', e));
  } else await boot.catch(() => {});
  setupMenus();
});

// 浏览器启动时就唤醒后台：连上本机服务、核对一键重启后的标签页（要做的都在 boot 里，这里只需要有人监听）
chrome.runtime.onStartup.addListener(() => {});

function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'bb-open-dashboard', title: $t('bg.menuOpenEditor'), contexts: ['action'] });
    chrome.contextMenus.create({ id: 'bb-open-devapi', title: $t('bg.menuDevApi'), contexts: ['action'] });
  });
}

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === 'bb-open-dashboard') chrome.tabs.create({ url: chrome.runtime.getURL('ui/panel.html?mode=tab') });
  if (info.menuItemId === 'bb-open-devapi') chrome.tabs.create({ url: chrome.runtime.getURL('ui/devapi.html') });
});

// 页面打开的新标签页 / 弹出窗口（链接、window.open）：从 AI 占着的标签页打开的归同一个 AI。
// 只认页面发起的打开（用户按 Ctrl+T、其它程序新开的标签页不算，哪怕当时前台是 AI 的标签页）
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => { tags.adopt(d.tabId, d.sourceTabId).catch(() => {}); });
// 关掉的标签页不再占用
chrome.tabs.onRemoved.addListener((tabId) => { tags.loadTags().then(() => tags.forgetTab(tabId)); });

chrome.alarms.create('bb-bridge', { periodInMinutes: 0.5 });
chrome.alarms.create('bb-tags', { periodInMinutes: 1 });
// 不等待网络，后台被唤醒时也不推迟已有的检查计划。
chrome.alarms.get('bb-updates').then((a) => {
  if (!a) return chrome.alarms.create('bb-updates', { delayInMinutes: 1, periodInMinutes: 60 });
}).catch(() => {});
chrome.storage.local.onChanged.addListener(({ updateMode }) => {
  if (['notify', 'download'].includes(updateMode?.newValue)) checkUpdates().catch(() => {});
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'bb-bridge') ensureBridge();
  else if (a.name === 'bb-updates') checkUpdates().catch(() => {});
  else if (a.name === 'bb-tags') tags.sweep().catch(() => {});
  else if (a.name.startsWith('sched:')) runScheduled(a.name.slice(6)).catch((e) => broadcast({ type: 'log', level: 'error', msg: $t('bg.schedError') + e.message, t: Date.now() }));
});

// 标签页空闲多久自动释放（设置里按分钟）
const tagIdleMs = (s) => Math.max(0.05, Number(s?.tagIdleMin) || 5) * 60000;
const closeIdleMs = (s) => Math.max(0.05, Number(s?.closeIdleMin) || 30) * 60000;

// 启动：先加载界面语言；API 调用都会等它完成
const languageReady = (async () => {
  settingsCache = await store.getSettings().catch(() => store.DEFAULT_SETTINGS);
  await initI18n(settingsCache.lang).catch(() => {});
})();
const boot = (async () => {
  chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await languageReady;
  tags.configureTags({
    idleMs: tagIdleMs(settingsCache), closeMs: closeIdleMs(settingsCache), close: closeQuietly, onChange: () => broadcast({ type: 'tags' }),
    running: (id) => [...runs.values()].some((r) => r.tabId === id || r.tabStack.includes(id)),
    acting: (id) => { const r = runOnTab(id); return !!r && r.status === 'running' && !r.paused; }, // 等用户处理时 paused 为 true
  });
  await tags.loadTags();
  tags.sweep().catch(() => {});
  configureBridge(settingsCache.bridge, api, bridgeOpts);
  if (settingsCache.bridge.enabled) keepAlive(true);
  await syncSchedules();
  afterRestart().catch(() => {});
})();

// 一键重启之后：补上没恢复的标签页，并告诉用户结果（侧边栏要用户自己点开，插件不能代开）
async function afterRestart() {
  const r = await finishRestart();
  if (!r) return;
  const message = $t(r.silent ? 'silent.done' : 'silent.doneNoFlag', { browser: r.name });
  await chrome.storage.session.set({ bbRestarted: message }).catch(() => {});
  broadcast({ type: 'restarted', message });
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/128.png', title: 'BrowserBot', message }).catch(() => {});
}

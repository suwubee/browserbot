// 多个 AI 共用一个插件时的「操作标签」：记下每个标签页正由谁操作。
// 看（快照、读取、列标签页）不需要标签；点击、输入、跳转、运行流程前要先拿到标签，别人占着就拒绝，并告诉对方该怎么办。
// 谁：MCP 会话（本机服务发的会话号，id 以 mcp: 开头）、脚本（X-BrowserBot-Agent 或 agent 参数，api:）、
//     面板里的用户（user，平常运行不占用，只有接管时才占）、定时任务（sched:）。没有身份的调用是匿名的：不占用，也不能动别人占着的。
// 释放：AI 主动释放、空闲超时（运行中不算空闲）、标签页关闭、AI 会话结束。用户在面板里接管的标签不会自动过期。
// 谁开的（opened）和谁在操作（tags）分开记：AI 用 browser_open_tab 开的标签页，它释放时一并关闭，没人用了也由 sweep 关掉；
//     没有这条记录的标签页是用户自己的，只释放、从不关闭。
// 状态存在 chrome.storage.session：后台休眠后还在，浏览器关掉就清空。
import { $t } from '../i18n/i18n.js';

export const USER_ID = 'user';
const STORE = 'tabTags';
const COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
// MCP 客户端在 initialize 里自报的名字 → 显示名
const CLIENTS = {
  'claude-code': 'Claude Code', claude: 'Claude', 'claude-ai': 'Claude', cursor: 'Cursor', 'cursor-vscode': 'Cursor',
  codex: 'Codex', 'codex-mcp-client': 'Codex', vscode: 'VS Code', 'visual-studio-code': 'VS Code', windsurf: 'Windsurf',
  cline: 'Cline', 'gemini-cli': 'Gemini CLI', goose: 'Goose', zed: 'Zed', continue: 'Continue', trae: 'Trae',
};

// tags：tabId → { owner: { id, name }, since, last, grouped }；
// opened：tabId → { id, name, at, last, keep }，keep 表示留给用户，不再自动关闭；
// agents：id → { name, base, n, at, windowId, groups: { windowId: groupId }, closed: [{ tabId, url }] }，closed 是空闲太久被关掉的标签页
let st = { tags: {}, agents: {}, opened: {} };
let loading = null;
// running：标签页上有运行；acting：AI 的运行正在操作它（没有暂停、也不在等用户处理）
const opts = { idleMs: 5 * 60000, closeMs: 30 * 60000, running: () => false, acting: () => false, close: (tabId) => chrome.tabs.remove(tabId), onChange: () => {} };

export function configureTags(o) {
  Object.assign(opts, o);
}

export function loadTags() {
  loading ||= chrome.storage.session.get(STORE).then((r) => {
    if (r?.[STORE]?.tags) st = { opened: {}, ...r[STORE] };
  }).catch(() => {});
  return loading;
}

function save() {
  chrome.storage.session.set({ [STORE]: st }).catch(() => {});
  opts.onChange();
}

export const userAgent = () => ({ id: USER_ID, name: $t('tags.you') });
export const isUser = (agent) => agent?.id === USER_ID;

// 外部调用者的身份：本机服务传来 { id, client }，脚本传名字字符串。没有身份返回 null（匿名）
export async function agentFrom(raw) {
  await loadTags();
  if (!raw) return null;
  if (typeof raw === 'string') {
    const name = raw.trim().slice(0, 40);
    return name ? register('api:' + name, { name }) : null;
  }
  if (typeof raw !== 'object' || !raw.id) return null;
  const id = String(raw.id).slice(0, 160);
  if (id === USER_ID) return null; // 外部调用不能冒充面板里的用户
  return register(id, { client: raw.client ? String(raw.client).slice(0, 40) : '', name: raw.name ? String(raw.name).slice(0, 40) : '' });
}

// 同一种客户端开了几个会话：Claude Code #1、Claude Code #2
function register(id, { name, client }) {
  let a = st.agents[id];
  if (!a) {
    const base = name || CLIENTS[String(client || '').toLowerCase()] || client || 'AI';
    let n = 0;
    if (!name) {
      for (const x of Object.values(st.agents)) if (x.base === base) n = Math.max(n, x.n || 0);
      n += 1;
    }
    a = st.agents[id] = { base, n, name: name || `${base} #${n}`, at: Date.now() };
    save();
  }
  a.at = Date.now();
  return { id, name: a.name };
}

export const agentInfo = (id) => st.agents[id] || null;

function expired(tabId, t) {
  return t.owner.id !== USER_ID && !opts.running(Number(tabId)) && Date.now() - t.last > opts.idleMs;
}

function live(tabId) {
  const t = st.tags[tabId];
  if (!t) return null;
  if (expired(tabId, t)) {
    drop(tabId);
    return null;
  }
  return t;
}

function drop(tabId) {
  const t = st.tags[tabId];
  if (!t) return;
  delete st.tags[tabId];
  if (t.grouped) chrome.tabs.ungroup(Number(tabId)).catch(() => {});
  save();
}

export const tagOf = (tabId) => live(tabId);
export const usableBy = (tabId, agent) => {
  const t = live(tabId);
  return !t || t.owner.id === agent?.id;
};

export function fmtAgo(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 90 ? $t('tags.secs', { n: s }) : $t('tags.mins', { n: Math.round(s / 60) });
}

async function busyError(tabId, t) {
  const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
  const title = (tab?.title || tab?.url || '').slice(0, 40);
  const e = new Error(t.owner.id === USER_ID
    ? $t('tags.busyUser', { tab: tabId, title })
    : $t('tags.busy', { tab: tabId, title, owner: t.owner.name, ago: fmtAgo(Date.now() - t.last), idle: Math.round(opts.idleMs / 60000 * 10) / 10 }));
  e.code = 'tab_busy';
  return e;
}

// 不占用，只检查能不能动（例如断开调试连接）：别人占着就报错
export async function assertUsable(tabId, agent) {
  await loadTags();
  const t = live(tabId);
  if (t && t.owner.id !== agent?.id) throw await busyError(tabId, t);
}

// 要操作前拿标签。force：面板里的用户确认接管。返回标签（匿名或用户平常运行时返回 null，不留标签）
export async function claim(tabId, agent, { force = false } = {}) {
  await loadTags();
  const cur = live(tabId);
  if (cur && cur.owner.id === agent?.id) {
    touch(tabId, agent);
    return cur;
  }
  if (cur && !(force && isUser(agent))) throw await busyError(tabId, cur);
  if (!agent || (isUser(agent) && !cur)) return null;
  if (cur?.grouped) chrome.tabs.ungroup(Number(tabId)).catch(() => {});
  st.tags[tabId] = { owner: { id: agent.id, name: agent.name }, since: Date.now(), last: Date.now(), grouped: false };
  if (isUser(agent)) keep(tabId); // 用户接管了：以后不替他关
  touch(tabId, agent);
  return st.tags[tabId];
}

// 用到了这个标签页（操作结束、它的主人在看）：从这时起算空闲
export function touch(tabId, agent) {
  if (!agent) return;
  const t = st.tags[tabId];
  const o = st.opened[tabId];
  const mine = t?.owner.id === agent.id;
  if (mine) t.last = Date.now();
  if (o && (mine || o.id === agent.id)) o.last = Date.now();
  if (mine || o?.id === agent.id) save();
}

// ---------- AI 自己开的标签页 ----------
export function markOpened(tabId, agent) {
  st.opened[tabId] = { id: agent.id, name: agent.name, at: Date.now(), last: Date.now() };
  if (st.agents[agent.id]) delete st.agents[agent.id].closed;
  save();
}

export const openedInfo = (tabId) => st.opened[tabId] || null;

// 留给用户：不再随释放或空闲关闭
export function keep(tabId) {
  if (!st.opened[tabId]) return;
  st.opened[tabId].keep = true;
  save();
}

// 这个 AI 开的、没被别人占着的标签页，最近用过的在前（占用已过期的也算：它回来时接着用）
export function openedTabs(id) {
  return Object.entries(st.opened)
    .filter(([tabId, o]) => o.id === id && !o.keep && usableBy(tabId, { id }))
    .sort((a, b) => b[1].last - a[1].last)
    .map(([tabId]) => Number(tabId));
}

// 这个 AI 因空闲太久被关掉的标签页；不传 tabId 返回最近的一个
export function closedTab(id, tabId) {
  const list = st.agents[id]?.closed || [];
  return (tabId == null ? list[list.length - 1] : list.find((c) => c.tabId === tabId)) || null;
}

// 释放一个标签页。any：面板里的用户可以释放任何人的
export async function release(tabId, agent, { any = false } = {}) {
  await loadTags();
  const t = live(tabId);
  if (!t) return false;
  if (!any && t.owner.id !== agent?.id) throw new Error($t('tags.notYours', { owner: t.owner.name }));
  if (isUser(agent)) keep(tabId);
  drop(tabId);
  return true;
}

// 释放一个 AI 占用的全部标签页（它主动释放、会话结束）
export async function releaseAgent(id) {
  await loadTags();
  const out = [];
  for (const [tabId, t] of Object.entries(st.tags)) {
    if (t.owner.id === id) {
      drop(tabId);
      out.push(Number(tabId));
    }
  }
  return out;
}

// 这个 AI 最近操作的标签页（不传 tabId 时用它）；都已过期时用它自己开的，不落到用户正在看的页面上
export function ownTab(id) {
  let best = null;
  for (const [tabId, t] of Object.entries(st.tags)) {
    if (t.owner.id === id && live(tabId) && (!best || t.last > best.last)) best = { tabId: Number(tabId), last: t.last };
  }
  return best?.tabId ?? openedTabs(id)[0] ?? null;
}

export function list() {
  const out = [];
  for (const tabId of Object.keys(st.tags)) {
    const t = live(tabId);
    if (t) out.push({ tabId: Number(tabId), owner: t.owner, user: t.owner.id === USER_ID, since: t.since, last: t.last, idleMs: Date.now() - t.last, running: opts.running(Number(tabId)) });
  }
  return out.sort((a, b) => b.last - a.last);
}

// 从别人占着的标签页里打开的新标签页（链接、window.open、newTab 命令）归同一个 AI，在同一个标签组里。
// acting：是 AI 的运行打开的。只有这样、而且来源也是 AI 自己开的，才算它开的（会随释放关闭）；用户在 AI 的页面上点开的不算
export async function adopt(tabId, openerTabId, acting = opts.acting(Number(openerTabId))) {
  await loadTags();
  const o = live(openerTabId);
  if (!o || o.owner.id === USER_ID) return;
  const src = st.opened[openerTabId];
  if (acting && src && !src.keep && src.id === o.owner.id && !st.opened[tabId]) markOpened(tabId, o.owner);
  if (st.tags[tabId]) return;
  st.tags[tabId] = { owner: { ...o.owner }, since: Date.now(), last: Date.now(), grouped: false };
  save();
  if (o.grouped) await groupTab(tabId, o.owner).catch(() => {});
}

export function forgetTab(tabId) {
  if (st.opened[tabId]) {
    delete st.opened[tabId];
    save();
  }
  if (st.tags[tabId]) drop(tabId);
}

function colorOf(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

// AI 自己开的标签页放进以它命名的标签组（用户自己的标签页被占用时不去挪它）。弹出窗口不能分组
export async function groupTab(tabId, agent) {
  if (!chrome.tabGroups || !agent || isUser(agent)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  const w = await chrome.windows.get(tab.windowId).catch(() => null);
  if (w?.type !== 'normal') return;
  const a = st.agents[agent.id] ||= { base: agent.name, n: 0, name: agent.name, at: Date.now() };
  a.groups ||= {};
  let gid = a.groups[tab.windowId];
  if (gid != null && !(await chrome.tabGroups.get(gid).catch(() => null))) gid = null;
  if (gid != null) await chrome.tabs.group({ groupId: gid, tabIds: [tabId] });
  else {
    gid = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(gid, { title: '🤖 ' + agent.name, color: colorOf(agent.id), collapsed: false }).catch(() => {});
    a.groups[tab.windowId] = gid;
  }
  if (st.tags[tabId]) st.tags[tabId].grouped = true;
  save();
}

// 这个 AI 自己的窗口（系统级输入，或指定了 newWindow 时才有），关掉了返回 null
export async function agentWindow(id) {
  const wid = st.agents[id]?.windowId;
  if (wid == null) return null;
  return (await chrome.windows.get(wid).catch(() => null)) ? wid : null;
}

export function setAgentWindow(id, windowId) {
  if (!st.agents[id]) return;
  st.agents[id].windowId = windowId;
  save();
}

// 用户正在看它：在当前窗口的前台；或在有用户标签页的窗口里被选中（AI 只在后台开，是用户点过去的）
async function watching(tab) {
  if (!tab.active) return false;
  const w = await chrome.windows.get(tab.windowId, { populate: true }).catch(() => null);
  return !!w && (w.focused || w.tabs.some((t) => !st.opened[t.id]));
}

// 关掉 AI 开了又没人用的标签页。空闲从最后一次操作或用户最后一次看它算起
async function closeIdle() {
  for (const [tabId, o] of Object.entries(st.opened)) {
    const id = Number(tabId);
    if (o.keep || live(tabId) || opts.running(id)) continue;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab || tab.pinned) continue;
    if (await watching(tab)) { o.last = Date.now(); save(); continue; }
    if (Date.now() - Math.max(o.last, tab.lastAccessed || 0) < opts.closeMs || live(tabId)) continue;
    const a = st.agents[o.id];
    if (a) a.closed = [...(a.closed || []), { tabId: id, url: tab.url || '' }].slice(-5); // 它再来用时说明原因
    o.keep = true; // 只关一次：没关掉也不反复打扰
    save();
    await opts.close(id);
  }
}

// 定时检查：过期的标签、已经关掉的标签页、AI 开了没人用的标签页；很久没出现、也没有标签的 AI 不再记名字
export async function sweep() {
  await loadTags();
  const open = new Set((await chrome.tabs.query({}).catch(() => [])).map((t) => String(t.id)));
  for (const tabId of Object.keys(st.tags)) {
    if (!open.has(tabId)) drop(tabId);
    else live(tabId);
  }
  for (const tabId of Object.keys(st.opened)) if (!open.has(tabId)) forgetTab(tabId);
  await closeIdle();
  const owners = new Set(Object.values(st.tags).map((t) => t.owner.id));
  let pruned = false;
  for (const [id, a] of Object.entries(st.agents)) {
    if (!owners.has(id) && Date.now() - (a.at || 0) > 24 * 3600000) {
      delete st.agents[id];
      pruned = true;
    }
  }
  if (pruned) save();
}

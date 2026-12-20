// 开发者 API 页：本机服务状态与一次性安装，按当前语言生成 MCP 接入配置、参考提示词、工具 / 方法 / 命令参考。
import { $t, tOr, initI18n, applyI18n, LANGUAGES } from '../i18n/i18n.js';
import { COMMANDS, CATEGORIES, LOCATOR_HELP } from '../lib/dsl.js';
import {
  cmdDoc, buildPrompt, mcpSnippets, mcpUrl, MCP_TOOLS, HTTP_METHODS, curlExample, pythonExample, pythonDirOf,
  bridgePlatform, runServiceDownload, saveExtensionFile, installCommand, installRunHint, serviceFileOf, needsInstall, serviceOutdated, bridgeText, FLOW_EXAMPLE, DEFAULT_PORT,
} from './devdocs.js';

const settings = (await chrome.storage.local.get('settings')).settings || {};
await initI18n(settings.lang);
applyI18n();
document.title = `${$t('devapi.title')} · BrowserBot`;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 与后台的 RPC（与面板相同的端口协议）
const port = chrome.runtime.connect({ name: 'panel' });
let seq = 0;
const pending = new Map();
port.onMessage.addListener((m) => {
  if (['settings', 'bridge'].includes(m.event?.type)) refresh();
  const p = m.id && pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  port.postMessage({ id, call: method, params });
});

let toastTimer;
function toast(msg, err = false, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const copy = (text, okMsg = $t('common.copied')) => navigator.clipboard.writeText(text).then(() => toast(okMsg), () => toast($t('devapi.copyFailed'), true));

const info = { st: null, enabled: false, port: DEFAULT_PORT, token: '', exe: '', pyDir: '', plat: null };
const realText = {}; // 复制用的完整内容（页面上 token 打码）
let promptKind = 'mcp';

async function refresh() {
  const st = await call('state').catch(() => null);
  const s = (await chrome.storage.local.get('settings')).settings || {};
  const b = st?.bridge || {};
  Object.assign(info, { st, enabled: !!s.bridge?.enabled, token: s.bridge?.token || '', exe: b.server?.path || b.service?.info?.path || '', pyDir: pythonDirOf(st) });
  try { info.port = b.server?.port || Number(new URL(s.bridge?.url).port) || DEFAULT_PORT; } catch { info.port = DEFAULT_PORT; }
  $('#stText').textContent = bridgeText(st, info.enabled);
  $('#stDot').className = 'dot ' + (b.status === 'on' ? 'done' : needsInstall(st) || b.service?.state === 'error' ? 'error' : '');
  $('#stMcp').textContent = mcpUrl(info.port);
  $('#btnEnable').hidden = info.enabled;
  await renderInstall();
  render();
}

// 没安装本机服务（或版本比插件旧）时：下载程序 → 显示这台电脑的一次性安装命令
async function renderInstall() {
  const b = info.st?.bridge || {};
  const outdated = await serviceOutdated(info.st);
  const show = info.enabled && (needsInstall(info.st) || outdated);
  $('#installBox').hidden = !show;
  if (!show) return;
  info.plat ??= await bridgePlatform();
  $('#installLead').innerHTML = outdated ? esc($t('dev.updateHint', { version: b.server.version })) : $t('dev.installHint');
  $('#btnDownload').textContent = $t('dev.downloadService', { platform: info.plat.label });
  const f = serviceFileOf(info.st);
  $('#installCmdBox').hidden = !f;
  if (!f) return;
  realText.installCmd = installCommand({ os: info.plat.os, path: f.path, extId: chrome.runtime.id });
  $('#installCmd').textContent = realText.installCmd;
  $('#installCmdHint').textContent = installRunHint(info.plat.os);
}

function codeBlock(id, label, text) {
  return `<h4>${esc(label)}</h4><div class="dv-code"><button class="btn copy" data-copy="${id}">${esc($t('code.copy'))}</button><pre id="${id}" class="mono">${esc(text)}</pre></div>`;
}

function render() {
  const snippets = mcpSnippets({ port: info.port, token: info.token, exe: info.exe });
  for (const s of snippets) realText['mcp_' + s.id] = s.text;
  $('#mcpList').innerHTML = snippets.map((s) => codeBlock('mcp_' + s.id, s.label, s.display)).join('');
  $('#promptText').textContent = buildPrompt({ kind: promptKind, port: info.port });
  $('#curlEx').textContent = curlExample(info.port);
  $('#pyEx').textContent = pythonExample(info.pyDir);
}

function renderStatic() {
  $('#flowEx').textContent = FLOW_EXAMPLE;
  $('#locHelp').textContent = tOr('locatorHelp', LOCATOR_HELP);
  $('#exprHelp').textContent = $t('devapi.exprHelp');
  const head = (...cols) => `<tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
  $('#toolTable').innerHTML = head($t('devapi.colName'), $t('devapi.colParams'), $t('devapi.colDesc'))
    + MCP_TOOLS.map((x) => `<tr><td class="name">${x.name}</td><td class="params">${esc(x.params || '—')}</td><td>${esc($t('devapi.tool.' + x.name))}</td></tr>`).join('');
  $('#methodTable').innerHTML = head($t('devapi.colMethod'), $t('devapi.colParams'), $t('devapi.colDesc'))
    + HTTP_METHODS.map((g) => `<tr class="grp"><td colspan="3">${esc($t('devapi.group.' + g.group))}</td></tr>` + g.items.map(([m, p]) => `<tr><td class="name">${m}</td><td class="params">${esc(p || '—')}</td><td>${esc($t('devapi.api.' + m))}</td></tr>`).join('')).join('');
  renderCommands('');
}

function renderCommands(q) {
  const needle = q.trim().toLowerCase();
  const rows = [];
  for (const [cat, label] of Object.entries(CATEGORIES)) {
    const list = Object.entries(COMMANDS).filter(([n, c]) => c.cat === cat && (!needle || n.toLowerCase().includes(needle) || cmdDoc(n, 'desc').toLowerCase().includes(needle)));
    if (!list.length) continue;
    rows.push(`<tr class="grp"><td colspan="4">${esc(tOr('cat.' + cat, label))}</td></tr>`);
    for (const [n, c] of list) {
      const opts = c.opts ? Object.keys(c.opts).map((k) => `${k}: ${cmdDoc(n, 'opts.' + k)}`).join('\n') : '';
      rows.push(`<tr><td class="name">${n}</td><td>${esc(cmdDoc(n, 'desc'))}</td><td class="params">${c.target ? 'target: ' + esc(cmdDoc(n, 'target')) : ''}${c.target && c.value ? '<br>' : ''}${c.value ? 'value: ' + esc(cmdDoc(n, 'value')) : ''}</td><td class="params" style="white-space:pre-wrap">${esc(opts)}</td></tr>`);
    }
  }
  $('#cmdTable').innerHTML = `<table class="dv-table"><tr><th>${esc($t('devapi.colCommand'))}</th><th>${esc($t('devapi.colDesc'))}</th><th>target / value</th><th>opts</th></tr>${rows.join('')}</table>`;
}

async function busy(btn, fn) {
  btn.disabled = true;
  try { return await fn(); } finally { btn.disabled = false; }
}

$('#langSel').innerHTML = `<option value="auto">${esc($t('settings.langAuto'))}</option>` + LANGUAGES.map((l) => `<option value="${l.code}">${esc(l.name)}</option>`).join('');
$('#langSel').value = settings.lang || 'auto';
$('#langSel').addEventListener('change', async (e) => {
  await call('saveSettings', { settings: { lang: e.target.value } });
  location.reload();
});
$('#promptTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-kind]');
  if (!b) return;
  promptKind = b.dataset.kind;
  for (const x of document.querySelectorAll('#promptTabs button')) x.classList.toggle('on', x === b);
  render();
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  const id = b.dataset.copy;
  // 接入配置要带 token：还没取得时（本机桥接没启用或服务没装）先提示，不复制不完整的配置
  if (id.startsWith('mcp_') && id !== 'mcp_stdio' && !info.token) { toast($t('dev.needService'), true, 5000); return; }
  copy(realText[id] ?? document.getElementById(id).textContent);
});
$('#cmdSearch').addEventListener('input', (e) => renderCommands(e.target.value));
$('#btnSettings').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('ui/panel.html?mode=tab#settings') }));
$('#btnEnable').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  await call('saveSettings', { settings: { bridge: { enabled: true } } });
  await call('bridgeCheck', { takeOver: true });
  await refresh();
}));
$('#btnCheck').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  await call('bridgeCheck', { takeOver: true });
  await refresh();
  toast($('#stText').textContent);
}));
// 下载本机服务：进度、提示与错误留在按钮下方（见 runServiceDownload）
function installMsg(text, kind = '', openDownloads = false) {
  const el = $('#installMsg');
  el.textContent = text;
  el.className = `hint ${kind}`;
  el.hidden = !text;
  $('#btnOpenDownloads').hidden = !openDownloads;
}
$('#btnDownload').addEventListener('click', async () => {
  if (await runServiceDownload(call, installMsg)) await refresh();
});
$('#btnOpenDownloads').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads' }));
$('#btnDownloadPy').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  try {
    const f = await saveExtensionFile('bridge/browserbot.py', 'BrowserBot/browserbot.py');
    await call('bridgeFileSaved', { file: 'python', id: f.id, path: f.path });
    await refresh();
    toast($t('dev.downloaded', { path: f.path }), false, 5000);
  } catch (err) {
    toast($t('dev.downloadFailed', { err: err.message }), true, 6000);
  }
}));

// 等待安装：显示安装框时每 5 秒检测一次，用户在终端装好后页面自动变为「已连接」
setInterval(() => {
  if (!document.hidden && !$('#installBox').hidden) call('bridgeCheck').then(refresh, () => {});
}, 5000);

renderStatic();
render();
refresh();

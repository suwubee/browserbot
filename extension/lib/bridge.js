// 外部桥接：扩展作为 WebSocket 客户端连到本机服务（bridge：Go 编写的单个程序，扩展无法监听端口）。
// 勾选「本机桥接」时经 Chrome 本机消息（com.browserbot.bridge）让服务在后台运行，并取回端口与 token，无需手动填写。
// 本机脚本（Python / curl）与 MCP 客户端（Claude Code 等，地址 http://127.0.0.1:端口/mcp）经由服务调用插件的同一套 API。
import { $t } from '../i18n/i18n.js';

const HOST = 'com.browserbot.bridge';
let ws = null;
let cfg = null;
let handler = null;
let opts = {};
let retryTimer = null;
let pingTimer = null;
let waitTimer = null;
const WAIT_TURN_MS = 15000;
let status = 'off';
let lastError = '';
let server = null; // 服务在 welcome 中告知的自身信息（版本、MCP 地址、程序位置）
let reqSeq = 0;
const reqPending = new Map();
const eventHandlers = new Set();
// 本机服务：idle | starting | ok | notInstalled（没装本机消息主机）| forbidden（为别的插件 ID 安装的）| error
const service = { state: 'idle', error: '', info: null, at: 0 };
let nativePort = null;
let nativeTimer = null;
let probe = null;
let serviceWaiters = [];

// opts.docs()：命令表与定位语法（给 MCP 工具描述）；opts.onServiceInfo({ token, url })：保存服务告知的连接信息；
// opts.onChange()：连接状态、本机服务状态或服务版本变化时调用（面板据此刷新，不必等定时检测）
export function configureBridge(c, h, o = {}) {
  handler = h;
  opts = o;
  // 只改了别的设置：连接保持原样，被别的浏览器接管时也不抢回来
  const same = cfg && c && cfg.enabled === c.enabled && cfg.url === c.url && cfg.token === c.token;
  if (same && (ws || nativePort || probe || status === 'replaced')) return;
  cfg = c ? { ...c } : null;
  disconnect();
  // 先让本机消息主机启动服务并确认端口就绪，再建立 WebSocket。
  if (cfg?.enabled) startService();
}

let lastKey = '';
function changed() {
  const key = `${status}|${service.state}|${server?.version || ''}`;
  if (key === lastKey) return;
  lastKey = key;
  opts.onChange?.();
}

export function bridgeStatus() {
  const info = service.info && { status: service.info.status, port: service.info.port, version: service.info.version, path: service.info.path, mcp: service.info.mcp };
  return { status, url: cfg?.url || '', error: lastError, server, service: { state: service.state, error: service.error, info } };
}

export function ensureBridge() {
  if (!cfg?.enabled || status === 'replaced' || ws || nativePort) return;
  // 服务没在运行或还没安装：闹钟每 30 秒再试一次，装好后会自动连上
  if (Date.now() - service.at > 20000) startService();
  else connect();
}

// 立即检测 / 启动本机服务（「检测」按钮、连接页用），结束后返回状态。
// takeOver：用户点了「检测」或刚勾选——被别的浏览器接管时改用这个，另一个会让出来；页面定时的自动检测不抢
export function bridgeCheck(takeOver = false) {
  if (!cfg?.enabled) return Promise.resolve(bridgeStatus());
  if (takeOver && status === 'replaced') {
    clearTimeout(waitTimer);
    status = 'off';
  }
  return new Promise((resolve) => {
    serviceWaiters.push(() => resolve(bridgeStatus()));
    startService();
  });
}

function finishService(state, error = '', info = null) {
  clearTimeout(nativeTimer);
  Object.assign(service, { state, error, at: Date.now() });
  if (info) service.info = info;
  if (cfg?.enabled && status !== 'replaced' && !info?.busy) {
    if (state === 'ok') applyServiceInfo(info);
    connect(state === 'ok');
  }
  resolveServiceWaiters();
  changed();
}

function resolveServiceWaiters() {
  const list = serviceWaiters;
  serviceWaiters = [];
  list.forEach((f) => f());
}

const portOf = (url) => {
  try { return Number(new URL(url).port) || 17310; } catch { return 17310; }
};

function startService() {
  if (nativePort) return; // 进行中，结果出来后一并通知
  clearTimeout(retryTimer);
  probe?.abort();
  probe = null;
  if (!chrome.runtime.connectNative) return finishService('error', 'nativeMessaging');
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    return finishService('error', e.message);
  }
  nativePort = port;
  Object.assign(service, { state: 'starting', at: Date.now() });
  changed();
  const fail = (message) => {
    if (nativePort !== port) return;
    nativePort = null;
    try { port.disconnect(); } catch { /* 已断开 */ }
    finishService('error', message);
  };
  nativeTimer = setTimeout(() => fail($t('bridge.serviceFailed')), 20000);
  port.onMessage.addListener((m) => {
    if (m?.type !== 'info' || nativePort !== port) return;
    nativePort = null;
    try { port.disconnect(); } catch { /* 已断开 */ }
    if (!m.ok) return finishService('error', m.busy ? busyText(m) : m.error || $t('bridge.serviceFailed'), m);
    finishService('ok', '', m);
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || '';
    if (nativePort !== port) return;
    nativePort = null;
    finishService(/not found/i.test(err) ? 'notInstalled' : /forbidden/i.test(err) ? 'forbidden' : 'error', err || $t('bridge.serviceFailed'));
  });
  try {
    port.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version, port: portOf(cfg?.url), docs: opts.docs?.() });
  } catch (e) { fail(e.message); }
}

// 端口被占用：是另一个 BrowserBot 服务（token 不同）时说出版本、进程号、程序位置和结束它的命令；结束后闹钟重试时会自动连上
function busyText({ port, busy }) {
  if (!busy.app) return $t('bridge.portBusyOther', { port });
  return $t('bridge.portBusyBridge', { port, version: busy.version || '?', pid: busy.pid, kill: busy.kill })
    + (busy.path ? ' ' + $t('bridge.portBusyPath', { path: busy.path }) : '');
}

// 服务告知的端口与 token 和设置不同时：更新设置并重连
function applyServiceInfo(m) {
  const url = `ws://127.0.0.1:${m.port}/ext`;
  if (m.token && (m.token !== cfg.token || url !== cfg.url)) {
    cfg.token = m.token;
    cfg.url = url;
    opts.onServiceInfo?.({ token: m.token, url });
    disconnectWs();
  }
}

function disconnectWs() {
  probe?.abort();
  probe = null;
  clearTimeout(retryTimer);
  clearTimeout(waitTimer);
  clearInterval(pingTimer);
  if (ws) { ws.onclose = null; try { ws.close(); } catch { /* 忽略 */ } }
  ws = null;
  server = null;
  status = 'off';
  changed();
}

function disconnect() {
  disconnectWs();
  clearTimeout(nativeTimer);
  const old = nativePort;
  nativePort = null;
  if (old) { try { old.disconnect(); } catch { /* 忽略 */ } }
  resolveServiceWaiters();
}

async function connect(ready = false) {
  if (!cfg?.enabled || !cfg.token || ws || nativePort || probe) return;
  clearTimeout(retryTimer);
  clearTimeout(waitTimer);
  let url;
  try {
    url = new URL(cfg.url);
    if (!['ws:', 'wss:'].includes(url.protocol) || !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) throw new Error($t('bridge.localOnly'));
    url.searchParams.set('token', cfg.token);
  } catch (e) {
    status = 'error';
    lastError = e.message;
    changed();
    return;
  }
  // 手动运行的服务可能没有注册本机消息主机。先做无凭据的健康检查，
  // 避免服务未启动时反复创建失败的 WebSocket。禁用或切换配置会取消探测。
  if (!ready) {
    const current = probe = new AbortController();
    const timer = setTimeout(() => current.abort(), 2000);
    try {
      const scheme = url.protocol === 'wss:' ? 'https:' : 'http:';
      const r = await fetch(`${scheme}//${url.host}/ping`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: current.signal });
      ready = r.ok && (await r.json()).app === 'browserbot-bridge';
    } catch { /* 还没启动 */ }
    finally { clearTimeout(timer); }
    if (probe !== current) return;
    probe = null;
    if (!ready) {
      status = 'off';
      lastError = $t('bridge.connectFailed');
      changed();
      retryTimer = setTimeout(connect, 3000);
      return;
    }
  }
  status = 'connecting';
  changed();
  let sock;
  try { sock = new WebSocket(url.href); }
  catch {
    status = 'error';
    lastError = $t('bridge.connectFailed');
    changed();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    status = 'on';
    lastError = '';
    changed();
    send({ type: 'hello', name: 'BrowserBot', version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, docs: opts.docs?.() });
    clearInterval(pingTimer);
    // 定期收发消息，保持 MV3 Service Worker 存活
    pingTimer = setInterval(() => send({ type: 'ping', t: Date.now() }), 20000);
  };
  sock.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'welcome') { server = m.server || null; changed(); return; }
    if (m.type === 'res') {
      const p = reqPending.get(m.id);
      if (!p) return;
      reqPending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      return;
    }
    if (m.type === 'cdpEvent' || m.type === 'cdpDetached') {
      eventHandlers.forEach((fn) => fn(m));
      return;
    }
    if (m.type !== 'call') return;
    try {
      const result = await handler(m.method, m.params || {}, { bridge: true });
      send({ type: 'result', id: m.id, result: result ?? null });
    } catch (e) {
      send({ type: 'result', id: m.id, error: e.message || String(e) });
    }
  };
  sock.onerror = () => { lastError = $t('bridge.connectFailed'); };
  sock.onclose = (e) => {
    clearInterval(pingTimer);
    for (const p of reqPending.values()) p.reject(new Error($t('bridge.closed')));
    reqPending.clear();
    eventHandlers.forEach((fn) => fn({ type: 'bridgeClosed' }));
    if (ws !== sock) return;
    server = null;
    if (e.code === 4000 && cfg?.enabled) {
      // 另一个浏览器（或配置）连上了同一个本机服务：服务一次只连一个插件，后连上的接管。
      // 这边不再按 3 秒重连，否则两边会一直互相挤掉；等对方断开，或用户点「检测」改用这边
      ws = null;
      status = 'replaced';
      changed();
      waitForTurn();
      return;
    }
    status = e.code === 4401 ? 'error' : 'off';
    if (e.code === 4401) lastError = $t('bridge.badToken');
    changed();
    ws = null;
    if (!cfg?.enabled) return;
    // 服务不在或 token 变了：经本机消息重新取一次（有间隔），再按 3 秒重连
    if (Date.now() - service.at > 20000) startService();
    else if (e.code !== 4401) retryTimer = setTimeout(connect, 3000);
  };
}

// 每隔一会儿问服务现在有没有连着别的插件，没有了再连上
function waitForTurn() {
  clearTimeout(waitTimer);
  waitTimer = setTimeout(async () => {
    if (status !== 'replaced' || !cfg?.enabled) return;
    if (await otherConnected()) waitForTurn();
    else connect();
  }, WAIT_TURN_MS);
}

// 问不到（服务退出了、token 变了）就当没有，按平常的方式重连
async function otherConnected() {
  try {
    const u = new URL(cfg.url);
    const r = await fetch(`http://${u.host}/status`, { headers: { authorization: 'Bearer ' + cfg.token }, cache: 'no-store' });
    return r.ok && (await r.json()).connected === true;
  } catch {
    return false;
  }
}

function send(m) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
}

export function bridgeEmit(event) {
  if (status === 'on') send({ type: 'event', event });
}

// 扩展 → bridge 的请求（远程 CDP 驱动使用：由 bridge 经 --remote-debugging-port 执行，浏览器不显示调试提示条）
export function bridgeRequest(method, params = {}, timeoutMs = 30000) {
  if (status !== 'on') return Promise.reject(new Error($t('bridge.notConnected')));
  const id = ++reqSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reqPending.delete(id); reject(new Error($t('bridge.reqTimeout', { method }))); }, timeoutMs);
    reqPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    send({ type: 'req', id, method, params });
  });
}

export function onBridgeEvent(fn) {
  eventHandlers.add(fn);
  return () => eventHandlers.delete(fn);
}

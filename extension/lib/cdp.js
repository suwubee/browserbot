// CDP 引擎：向标签页发送 Chrome DevTools Protocol 命令（真实鼠标键盘、截图、网络监听、对话框）。
// 两种传输方式，上层命令完全一致：
//   ext    —— chrome.debugger（扩展内置）。浏览器会显示"正在调试此浏览器"提示条，
//             用 --silent-debugger-extension-api 启动 Chrome 即可去掉。
//   remote —— 经本机 bridge 走 --remote-debugging-port，不显示提示条；
//             Chrome 136+ 要求这种方式使用独立的用户数据目录。
import { bridgeRequest, onBridgeEvent } from './bridge.js';
import { MAX_TEXT, MAX_MSG, SseParser, isSse, normTypes, parseBody, parseData } from './netparse.js';
import { $t } from '../i18n/i18n.js';
import '../content/human.js';

const sessions = new Map(); // tabId -> { remote, targetId, mouse, net, dialog, lastDialog }
const remoteTabs = new Map(); // targetId -> tabId
let isMac = false;
chrome.runtime.getPlatformInfo?.().then((p) => { isMac = p.os === 'mac'; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const H = globalThis.BBHuman;

export function isAttached(tabId) {
  return sessions.has(tabId);
}

export function transportOf(tabId) {
  const s = sessions.get(tabId);
  return s ? (s.remote ? 'remote' : 'ext') : null;
}

// remote 未指定时复用已有连接；指定且与现有连接不同则切换
export async function attach(tabId, { remote } = {}) {
  const cur = sessions.get(tabId);
  if (cur && (remote === undefined || cur.remote === !!remote)) return cur;
  if (cur) await detach(tabId);
  let targetId = null;
  if (remote) {
    // getTargets 只读取目标列表，不会接管页面，也不会出现提示条
    const t = (await chrome.debugger.getTargets()).find((x) => x.tabId === tabId);
    if (!t) throw new Error($t('cdp.noTarget'));
    targetId = t.id;
    await bridgeRequest('cdp.attach', { targetId });
    remoteTabs.set(targetId, tabId);
  } else {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      if (!/already attached/i.test(e.message)) throw new Error($t('cdp.attachFailed', { err: e.message }));
    }
  }
  const s = { remote: !!remote, targetId, mouse: null, net: null, dialog: { action: 'accept', text: '' }, lastDialog: null };
  sessions.set(tabId, s);
  // 自动处理 alert/confirm/prompt，否则页面会被阻塞
  await send(tabId, 'Page.enable').catch(() => {});
  return s;
}

// 让后台标签页像在前台一样渲染和接收输入，不切换用户正在看的标签页。断开连接后自动恢复
export async function renderInBackground(tabId) {
  const s = sessions.get(tabId);
  if (!s || s.rendering) return;
  s.rendering = true;
  await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => { s.rendering = false; });
}

export async function detach(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  if (s.remote) {
    remoteTabs.delete(s.targetId);
    await bridgeRequest('cdp.detach', { targetId: s.targetId }).catch(() => {});
  } else await chrome.debugger.detach({ tabId }).catch(() => {});
}

export async function detachAll() {
  await Promise.all([...sessions.keys()].map(detach));
}

export function send(tabId, method, params = {}) {
  const s = sessions.get(tabId);
  const p = s?.remote
    ? bridgeRequest('cdp.send', { targetId: s.targetId, method, params }, 60000)
    : chrome.debugger.sendCommand({ tabId }, method, params);
  if (!method.startsWith('Input.')) return p;
  // 后台标签页不产生渲染帧，输入事件的确认会一直挂起；加超时给出明确错误
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error($t('cdp.inputTimeout'))), 15000); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const detachListeners = new Set();
export function onDetach(fn) { detachListeners.add(fn); }

function dropSession(tabId, reason) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  if (s.remote) remoteTabs.delete(s.targetId);
  s.net?.waiters.forEach((w) => w.reject(new Error($t('cdp.detached'))));
  detachListeners.forEach((fn) => fn(tabId, reason));
}

chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId != null && sessions.has(src.tabId) && !sessions.get(src.tabId).remote) dropSession(src.tabId, reason);
});

chrome.debugger.onEvent.addListener((src, method, params) => {
  const s = sessions.get(src.tabId);
  if (s && !s.remote) handleEvent(src.tabId, s, method, params);
});

onBridgeEvent((m) => {
  if (m.type === 'bridgeClosed') {
    for (const [tabId, s] of sessions) if (s.remote) dropSession(tabId, 'bridge_closed');
    return;
  }
  const tabId = remoteTabs.get(m.targetId);
  if (tabId == null) return;
  if (m.type === 'cdpDetached') return dropSession(tabId, 'target_closed');
  const s = sessions.get(tabId);
  if (s) handleEvent(tabId, s, m.method, m.params);
});

function handleEvent(tabId, s, method, params) {
  if (method === 'Page.javascriptDialogOpening') {
    s.lastDialog = { type: params.type, message: params.message, at: Date.now() };
    if (s.dialog.action !== 'ignore') {
      send(tabId, 'Page.handleJavaScriptDialog', {
        accept: s.dialog.action !== 'dismiss',
        promptText: params.type === 'prompt' ? s.dialog.text || params.defaultPrompt || '' : undefined,
      }).catch(() => {});
    }
    return;
  }
  if (s.net && method.startsWith('Network.')) onNetEvent(tabId, s, method, params);
}

export function setDialog(tabId, action, text = '') {
  const s = sessions.get(tabId);
  if (s) s.dialog = { action, text };
}

export function lastDialog(tabId) {
  return sessions.get(tabId)?.lastDialog || null;
}

// ---------- 鼠标 ----------
async function viewportSize(tabId) {
  const r = await send(tabId, 'Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true });
  const [w, h] = r.result?.value || [1280, 800];
  return { w, h };
}

export async function mouseMove(tabId, x, y, { human = true, pace, size, buttons = 0, button = 'none' } = {}) {
  const s = await attach(tabId);
  if (!s.mouse) {
    s.viewport = await viewportSize(tabId);
    s.mouse = { x: rand(s.viewport.w * 0.3, s.viewport.w * 0.7), y: rand(s.viewport.h * 0.3, s.viewport.h * 0.7) };
  }
  const pts = human ? H.path(s.mouse, { x, y }, { size, pace, bounds: s.viewport }) : [{ x, y }];
  // 不在轨迹点之间 sleep：CDP 派发鼠标事件本身按帧同步（约 16ms/次），节奏天然接近真人；
  // 而 MV3 Service Worker 的短定时器会被节流到几十毫秒，逐点 sleep 会让移动慢一个数量级。只有明显长于一帧的停顿才真的等。
  // 窗口被挡住时渲染很慢，超出预算就直接到终点，不把这一步拖垮
  const end = Date.now() + pts.reduce((t, p) => t + (p.dt || 0), 0) * 3 + 500;
  for (const [i, p] of pts.entries()) {
    if (i < pts.length - 1 && Date.now() > end) continue;
    if (p.dt > 40) await sleep(p.dt - 16);
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons, button, force: buttons ? 0.5 : 0 });
  }
  s.mouse = { x, y };
}

const BTN = { left: 1, right: 2, middle: 4 };

export async function click(tabId, x, y, { button = 'left', clickCount = 1, human = true, pace, size } = {}) {
  await mouseMove(tabId, x, y, { human, pace, size });
  if (human) await sleep(H.dwell(pace));
  for (let i = 1; i <= clickCount; i++) {
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: BTN[button], clickCount: i, force: 0.5 });
    if (human) await sleep(H.pressMs());
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: i });
    if (i < clickCount) await sleep(human ? H.dblGap() : 30);
  }
}

export async function drag(tabId, from, to, { human = true, pace } = {}) {
  await mouseMove(tabId, from.x, from.y, { human, pace });
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1, force: 0.5 });
  await sleep(human ? rand(80, 160) : 50);
  // 先小幅移动触发 dragstart，再移动到终点
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + 6, y: from.y + 6, button: 'left', buttons: 1, force: 0.5 });
  await mouseMove(tabId, to.x, to.y, { human, pace, buttons: 1, button: 'left' });
  await sleep(human ? rand(60, 140) : 50);
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
}

export async function wheel(tabId, x, y, deltaY, { human = true } = {}) {
  await attach(tabId);
  // 分段滚动，像真实滚轮那样一格一格
  const step = human ? 120 : Math.abs(deltaY) || 120;
  let left = deltaY;
  while (Math.abs(left) > 0.5) {
    const d = Math.sign(left) * Math.min(step, Math.abs(left));
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: d });
    left -= d;
    if (human) await sleep(rand(25, 60));
  }
}

// ---------- 键盘 ----------
const KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8, mac: 'deleteBackward' }, Delete: { code: 'Delete', vk: 46, mac: 'deleteForward' },
  ' ': { code: 'Space', vk: 32, text: ' ' }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', vk: 38, mac: 'moveUp' }, ArrowDown: { code: 'ArrowDown', vk: 40, mac: 'moveDown' },
  ArrowLeft: { code: 'ArrowLeft', vk: 37, mac: 'moveLeft' }, ArrowRight: { code: 'ArrowRight', vk: 39, mac: 'moveRight' },
  Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 },
  Shift: { code: 'ShiftLeft', vk: 16 }, Control: { code: 'ControlLeft', vk: 17 }, Alt: { code: 'AltLeft', vk: 18 }, Meta: { code: 'MetaLeft', vk: 91 },
};
for (let i = 1; i <= 12; i++) KEYS['F' + i] = { code: 'F' + i, vk: 111 + i };

const PUNCT_CODES = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' };

function charDef(ch) {
  if (/^[a-z]$/i.test(ch)) return { key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), text: ch, shift: ch !== ch.toLowerCase() };
  if (/^\d$/.test(ch)) return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), text: ch };
  if (PUNCT_CODES[ch]) return { key: ch, code: PUNCT_CODES[ch][0], vk: PUNCT_CODES[ch][1], text: ch };
  if (SHIFTED[ch]) { const b = charDef(SHIFTED[ch]); return { ...b, key: ch, text: ch, shift: true }; }
  return null;
}

const MOD_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MAC_SHORTCUTS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

export function parseCombo(combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  let key = parts.pop() || '';
  const mods = [];
  for (const p of parts) {
    const m = p.toLowerCase();
    if (m === 'ctrl' || m === 'control') mods.push('Control');
    else if (m === 'shift') mods.push('Shift');
    else if (m === 'alt' || m === 'option') mods.push('Alt');
    else if (m === 'meta' || m === 'cmd' || m === 'command') mods.push('Meta');
    else if (m === 'mod') mods.push(isMac ? 'Meta' : 'Control');
  }
  if (key.toLowerCase() === 'space') key = ' ';
  if (/^(esc)$/i.test(key)) key = 'Escape';
  if (/^(return)$/i.test(key)) key = 'Enter';
  return { key, mods };
}

async function keyDownUp(tabId, def, modifiers, commands, hold = 0) {
  const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers };
  const text = modifiers & (MOD_BITS.Control | MOD_BITS.Meta | MOD_BITS.Alt) ? undefined : def.text;
  await send(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text, unmodifiedText: text, commands });
  if (hold) await sleep(hold);
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

export async function press(tabId, combo, { human = true } = {}) {
  await attach(tabId);
  const { key, mods } = parseCombo(combo);
  let modifiers = 0;
  for (const m of mods) {
    modifiers |= MOD_BITS[m];
    await send(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: m, code: KEYS[m].code, windowsVirtualKeyCode: KEYS[m].vk, modifiers });
  }
  const named = KEYS[key];
  const def = named ? { key: named.key || key, code: named.code, vk: named.vk, text: named.text } : charDef(key.length === 1 ? key : key.toLowerCase());
  if (!def) throw new Error($t('cdp.badKey', { key }));
  if (def.shift && !mods.includes('Shift')) modifiers |= MOD_BITS.Shift;
  // macOS 下快捷键与编辑键需要显式附带编辑命令，否则不生效
  let commands;
  if (isMac) {
    if (mods.includes('Meta') && MAC_SHORTCUTS[key.toLowerCase()]) commands = [MAC_SHORTCUTS[key.toLowerCase()]];
    else if (named?.mac && !mods.length) commands = [named.mac];
  }
  await keyDownUp(tabId, def, modifiers, commands, human ? H.keyHold() : 0);
  for (const m of mods.reverse()) {
    modifiers &= ~MOD_BITS[m];
    await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: m, code: KEYS[m].code, windowsVirtualKeyCode: KEYS[m].vk, modifiers });
  }
  if (human) await sleep(rand(30, 80));
}

// 逐字输入：ASCII 走真实按键事件，中文等走 Input.insertText（等同输入法上屏）
export async function typeText(tabId, text, { human = true, pace, delay } = {}) {
  await attach(tabId);
  const chars = [...String(text)];
  if (delay == null && (!human || chars.length > H.MAX_TYPED)) {
    if (text) await send(tabId, 'Input.insertText', { text });
    return;
  }
  for (const [i, ch] of chars.entries()) {
    const hold = delay == null ? H.keyHold() : 0;
    if (ch === '\n') await press(tabId, 'Enter', { human: false });
    else {
      const def = charDef(ch);
      if (def) await keyDownUp(tabId, def, def.shift ? MOD_BITS.Shift : 0, undefined, hold);
      else await send(tabId, 'Input.insertText', { text: ch });
    }
    if (i < chars.length - 1 || delay != null) await sleep(Math.max(0, (delay ?? H.keyGap(chars[i + 1], ch, pace)) - hold));
  }
}

// ---------- 页面脚本 / 截图 / 文件 ----------
export async function evaluate(tabId, code) {
  await attach(tabId);
  const run = async (expression) => send(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, replMode: false });
  let r = await run(`(async () => (${code}\n))()`);
  if (r.exceptionDetails && /SyntaxError/.test(r.exceptionDetails.exception?.description || r.exceptionDetails.text || '')) {
    r = await run(`(async () => {${code}\n})()`);
  }
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error($t('cdp.scriptError') + (d.exception?.description || d.text || $t('common.unknownError')).split('\n')[0]);
  }
  return r.result?.value;
}

export async function screenshot(tabId, { clip, full = false } = {}) {
  await attach(tabId);
  const params = { format: 'png', captureBeyondViewport: full };
  if (clip) params.clip = { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: 1 };
  else if (full) {
    const m = await send(tabId, 'Page.getLayoutMetrics');
    const c = m.cssContentSize || m.contentSize;
    params.clip = { x: 0, y: 0, width: c.width, height: Math.min(c.height, 16000), scale: 1 };
  }
  const r = await send(tabId, 'Page.captureScreenshot', params);
  return 'data:image/png;base64,' + r.data;
}

export async function setFiles(tabId, token, files) {
  await attach(tabId);
  const r = await send(tabId, 'Runtime.evaluate', {
    expression: `(() => { const find = (root) => { const el = root.querySelector('[data-bb-upload="${token}"]'); if (el) return el;
      for (const n of root.querySelectorAll('*')) if (n.shadowRoot) { const f = find(n.shadowRoot); if (f) return f; } return null; }; return find(document); })()`,
  });
  if (!r.result?.objectId) throw new Error($t('cdp.noFileInput'));
  await send(tabId, 'DOM.enable').catch(() => {});
  await send(tabId, 'DOM.setFileInputFiles', { files, objectId: r.result.objectId });
}

// ---------- 网络监听（listen / waitPacket） ----------
function toMatcher(p) {
  if (!p) return () => true;
  if (p instanceof RegExp) return (u) => p.test(u);
  const m = String(p).match(/^\/(.+)\/([dgimsuy]*)$/);
  if (m) { const re = new RegExp(m[1], m[2]); return (u) => re.test(u); }
  return (u) => u.includes(p);
}

// types 含 EventSource：逐条交付 SSE 消息（EventSource，以及 fetch / XHR 的 text/event-stream 流）；
// 含 WebSocket：逐条交付收发的帧
export async function listenStart(tabId, { pattern = '', method = '', types = '' } = {}) {
  const s = await attach(tabId);
  const list = normTypes(types);
  const typeSet = list ? new Set(list) : null;
  s.net = {
    match: toMatcher(pattern), all: !pattern, method: method ? String(method).toUpperCase().split(/[,\s]+/) : null, types: typeSet,
    sse: !!typeSet?.has('eventsource'), ws: !!typeSet?.has('websocket'), sockets: new Map(), size: 0,
    reqs: new Map(), queue: [], waiters: [], count: 0,
  };
  await send(tabId, 'Network.enable', { maxPostDataSize: 65536 });
}

export async function listenStop(tabId) {
  const s = sessions.get(tabId);
  if (!s?.net) return;
  s.net.waiters.forEach((w) => w.reject(new Error($t('net.listenStopped'))));
  s.net = null;
  await send(tabId, 'Network.disable').catch(() => {});
}

function onNetEvent(tabId, s, method, p) {
  const net = s.net;
  if (method === 'Network.requestWillBeSent') {
    const req = p.request;
    if (!net.match(req.url)) return;
    if (net.method && !net.method.includes(req.method)) return;
    const t = String(p.type || '').toLowerCase();
    // full：需要完整响应；EventSource 连接只交付消息；要 SSE 消息时 fetch / XHR 也先跟踪，等响应类型确定
    const full = (!net.types || net.types.has(t)) && t !== 'eventsource';
    if (!full && !(net.sse && ['fetch', 'xhr', 'eventsource'].includes(t))) return;
    net.reqs.set(p.requestId, { url: req.url, method: req.method, type: p.type, postData: req.postData, reqHeaders: lowerKeys(req.headers), ts: Date.now(), full });
  } else if (method === 'Network.responseReceived') {
    const r = net.reqs.get(p.requestId);
    if (!r) return;
    Object.assign(r, { status: p.response.status, statusText: p.response.statusText, mimeType: p.response.mimeType, headers: lowerKeys(p.response.headers) });
    const t = String(r.type || '').toLowerCase();
    if (net.sse && (t === 'fetch' || t === 'xhr') && isSse(r.mimeType)) startStream(tabId, net, p.requestId, r);
    else if (!r.full && t !== 'eventsource') net.reqs.delete(p.requestId);
  } else if (method === 'Network.dataReceived') {
    const r = net.reqs.get(p.requestId);
    if (r?.stream && p.data) feedStream(r.stream, p.data);
  } else if (method === 'Network.eventSourceMessageReceived') {
    const r = net.reqs.get(p.requestId);
    if (!net.sse || (!r && !net.all)) return;
    const m = { type: 'EventSource', url: r?.url || '', method: r?.method || 'GET', event: p.eventName || 'message', data: parseData(cut(p.data, MAX_MSG)), ts: Date.now() };
    if (p.eventId) m.id = p.eventId;
    deliver(net, m, String(p.data || '').length);
  } else if (method === 'Network.webSocketCreated') {
    if (net.ws && net.match(p.url)) net.sockets.set(p.requestId, p.url);
  } else if (method === 'Network.webSocketFrameReceived' || method === 'Network.webSocketFrameSent') {
    const url = net.sockets.get(p.requestId);
    if (!net.ws || (url == null && !net.all)) return;
    const f = p.response || {};
    const pkt = { type: 'WebSocket', url: url || '', dir: method.endsWith('Sent') ? 'send' : 'recv', ts: Date.now() };
    const raw = String(f.payloadData || '');
    if (f.opcode === 1) {
      pkt.data = parseData(cut(raw, MAX_MSG));
      if (raw.length > MAX_MSG) pkt.truncated = true;
    } else {
      pkt.data = { base64: raw.slice(0, 349528) }; // 约 256KB
      pkt.binary = true;
      pkt.size = Math.floor(raw.length * 3 / 4);
    }
    deliver(net, pkt, Math.min(raw.length, MAX_MSG));
  } else if (method === 'Network.webSocketClosed') {
    net.sockets.delete(p.requestId);
  } else if (method === 'Network.loadingFinished') {
    const r = net.reqs.get(p.requestId);
    if (!r) return;
    net.reqs.delete(p.requestId);
    const streamed = r.stream ? endStream(r) : !r.streamFailed;
    if (!r.full && streamed) return;
    send(tabId, 'Network.getResponseBody', { requestId: p.requestId }).then(
      (b) => {
        const d = decodeBody(b, r.mimeType);
        // 不支持流式读取的旧版 Chrome：在结束时把整个流拆成消息补发
        if (!streamed && Array.isArray(d.body) && isSse(r.mimeType)) for (const ev of d.body) deliver(net, { type: 'EventSource', url: r.url, method: r.method, ...ev, ts: Date.now() });
        if (r.full) deliver(net, packetOf(r, d), d.n);
      },
      () => { if (r.full) deliver(net, packetOf(r, { body: null })); },
    );
  } else if (method === 'Network.loadingFailed') {
    const r = net.reqs.get(p.requestId);
    if (r?.stream) endStream(r);
    net.reqs.delete(p.requestId);
  }
}

const cut = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) : s; };

function lowerKeys(h) {
  if (!h) return undefined;
  const o = {};
  for (const [k, v] of Object.entries(h)) o[k.toLowerCase()] = v;
  return o;
}

function packetOf(r, d) {
  const pkt = {
    url: r.url, method: r.method, status: r.status, statusText: r.statusText, mimeType: r.mimeType, type: r.type,
    headers: r.headers, reqHeaders: r.reqHeaders, postData: r.postData, ts: r.ts, body: d.body,
  };
  if (d.truncated) pkt.truncated = true;
  return pkt;
}

// fetch / XHR 的 SSE 流：用 streamResourceContent 边到边读（实验性命令，较新的 Chrome 才有；不可用时结束后整体补发）
function startStream(tabId, net, requestId, r) {
  const st = { parser: new SseParser((ev) => deliver(net, { type: 'EventSource', url: r.url, method: r.method, ...ev, ts: Date.now() }, JSON.stringify(ev.data ?? '').length)), dec: new TextDecoder(), pending: [], ready: false };
  r.stream = st;
  send(tabId, 'Network.streamResourceContent', { requestId }).then((x) => {
    if (r.stream !== st) return;
    feedB64(st, x.bufferedData);
    st.ready = true;
    for (const d of st.pending) feedB64(st, d);
    st.pending = null;
  }, () => {
    if (r.stream === st) { r.stream = null; r.streamFailed = true; }
  });
}
function feedStream(st, data) {
  if (st.ready) feedB64(st, data);
  else st.pending.push(data);
}
function feedB64(st, b64) {
  if (!b64) return;
  const bin = atob(b64);
  st.parser.feed(st.dec.decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)), { stream: true }));
}
// 返回 true = 已逐条交付完毕；false = 流式读取还没生效（很短的流），由结束时的完整响应补发
function endStream(r) {
  const st = r.stream;
  r.stream = null;
  if (!st.ready) { r.streamFailed = true; return false; }
  st.parser.feed(st.dec.decode());
  st.parser.end();
  return true;
}

// 响应体：文本按类型解析（JSON；SSE → 事件数组；NDJSON → 数组）；二进制保留 base64 前缀。n 为原始长度（缓冲区计量用）
function decodeBody(b, mime) {
  let text = b.body;
  if (b.base64Encoded) {
    if (!/json|text|javascript|xml|html|event-stream/i.test(mime || '')) return { body: { base64: b.body.slice(0, 200000) }, n: Math.min(b.body.length, 200000) };
    const bin = atob(b.body);
    text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  const body = parseBody(text, mime);
  if (typeof body === 'string' && body.length > MAX_TEXT) return { body: body.slice(0, MAX_TEXT), truncated: true, n: MAX_TEXT };
  return { body, n: text.length };
}

// 缓冲区按条数和总大小限制（超出时丢弃最早的包）
const pktSize = new WeakMap();
function deliver(net, pkt, n = 0) {
  if (!net) return;
  net.count++;
  const i = net.waiters.findIndex((w) => w.match(pkt.url || ''));
  if (i >= 0) {
    const [w] = net.waiters.splice(i, 1);
    clearTimeout(w.timer);
    w.resolve(pkt);
    return;
  }
  pktSize.set(pkt, n);
  net.queue.push(pkt);
  net.size = (net.size || 0) + n;
  while (net.queue.length > 500 || (net.size > 64_000_000 && net.queue.length > 1)) net.size -= pktSize.get(net.queue.shift()) || 0;
}

// 取走匹配的包（runner 轮询用）：不足 min 个时一个也不取；max 为 0 不限
export function takePackets(tabId, { pattern = '', types = null, min = 1, max = 1 } = {}) {
  const s = sessions.get(tabId);
  if (!s?.net) throw new Error($t('net.notListening'));
  const match = toMatcher(pattern);
  const ts = normTypes(types);
  const q = s.net.queue;
  const idx = [];
  for (let i = 0; i < q.length && (!max || idx.length < max); i++) {
    if (match(q[i].url || '') && (!ts || ts.includes(String(q[i].type || '').toLowerCase()))) idx.push(i);
  }
  if (idx.length < min) return { pkts: [], available: idx.length };
  const pkts = idx.map((i) => q[i]);
  for (let k = idx.length - 1; k >= 0; k--) s.net.size -= pktSize.get(q.splice(idx[k], 1)[0]) || 0;
  return { pkts };
}

export function waitPacket(tabId, { pattern = '', timeout = 15000 } = {}) {
  const s = sessions.get(tabId);
  if (!s?.net) return Promise.reject(new Error($t('net.notListening')));
  const match = toMatcher(pattern);
  const i = s.net.queue.findIndex((p) => match(p.url));
  if (i >= 0) return Promise.resolve(s.net.queue.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = { match, resolve, reject };
    w.timer = setTimeout(() => {
      const k = s.net?.waiters.indexOf(w);
      if (k >= 0) s.net.waiters.splice(k, 1);
      reject(new Error($t('net.packetTimeout', { ms: timeout })));
    }, timeout);
    s.net.waiters.push(w);
  });
}

// 测试用的假系统输入（协议见 bridge/input.go 的 helperInput）：把「屏幕坐标」换算后用 CDP 发给测试页面，绝不碰真实的鼠标键盘。
//   node fake-input-helper.mjs <控制文件> <调试端口>
// 控制文件（JSON）决定模拟的环境，每次操作都重新读：
//   target 目标标签页的 targetId；origin {x, y} 页面原点的屏幕坐标；k 屏幕坐标 / 页面坐标的比例
//   trusted=false 系统没有授权；front 前台程序名；drop=true 页面收不到鼠标事件（窗口被挡住）
//   drift {x, y} 指针被用户移开（读取位置时加上）；ime=true 输入法接走字母键；log 操作记录文件
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [, , ctlFile, port] = process.argv;
const ctl = () => JSON.parse(readFileSync(ctlFile, 'utf8'));
const isMac = process.platform === 'darwin';

let ws, seq = 0;
const waiting = new Map();
async function browser() {
  if (ws) return;
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    const w = waiting.get(d.id);
    if (!w) return;
    waiting.delete(d.id);
    if (d.error) w.reject(new Error(d.error.message));
    else w.resolve(d.result);
  };
}
function send(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

const sessions = new Map();
async function page(c) {
  await browser();
  if (!sessions.has(c.target)) sessions.set(c.target, (await send('Target.attachToTarget', { targetId: c.target, flatten: true })).sessionId);
  return sessions.get(c.target);
}

const cursor = { x: 900, y: 700 };
const BUTTONS = { left: 1, right: 2, middle: 4 };
const MODS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const modBits = (mods) => (mods || []).reduce((n, m) => n | MODS[m], 0);
const toPage = (c, x, y) => ({ x: (x - (c.origin?.x ?? 0)) / (c.k ?? 1), y: (y - (c.origin?.y ?? 0)) / (c.k ?? 1) });
const NAMED = { enter: ['Enter', 13, '\r'], tab: ['Tab', 9], escape: ['Escape', 27], backspace: ['Backspace', 8], ' ': ['Space', 32, ' '], a: ['KeyA', 65, 'a'] };
const MAC_COMMANDS = { backspace: 'deleteBackward', a: 'selectAll' };

let composed = '';
const handlers = {
  trusted: (_, c) => ({ trusted: c.trusted !== false }),
  prompt: () => ({}),
  front: (_, c) => ({ app: c.front ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }),
  cursor: (_, c) => ({ x: cursor.x + (c.drift?.x ?? 0), y: cursor.y + (c.drift?.y ?? 0) }),
  async move(m, c) {
    cursor.x = m.x; cursor.y = m.y;
    if (c.drop) return {};
    const p = toPage(c, m.x, m.y);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p, button: m.held || 'none', buttons: BUTTONS[m.held] || 0, force: m.held ? 0.5 : 0 }, await page(c));
    return {};
  },
  async button(m, c) {
    const p = toPage(c, cursor.x, cursor.y);
    await send('Input.dispatchMouseEvent', { type: m.down ? 'mousePressed' : 'mouseReleased', ...p, button: m.button, buttons: m.down ? BUTTONS[m.button] : 0, clickCount: m.clicks, force: m.down ? 0.5 : 0 }, await page(c));
    return {};
  },
  async key(m, c) {
    const s = await page(c);
    const name = String(m.key || m.text);
    if (c.ime && m.text && /^[a-z]$/i.test(m.text)) { // 输入法接走字母键
      if (m.down) { composed += m.text; await send('Input.imeSetComposition', { text: composed, selectionStart: composed.length, selectionEnd: composed.length }, s); }
      return {};
    }
    if (name === 'Escape' && composed) {
      composed = '';
      await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }, s);
      return {};
    }
    const lower = name.toLowerCase();
    const def = NAMED[lower];
    const modifiers = modBits(m.mods);
    const printable = !(modifiers & (MODS.Control | MODS.Meta));
    const text = printable ? (m.text || def?.[2]) : undefined;
    const commands = isMac && MAC_COMMANDS[lower] && (lower !== 'a' || modifiers & MODS.Meta) ? [MAC_COMMANDS[lower]] : undefined;
    await send('Input.dispatchKeyEvent', m.down
      ? { type: text ? 'keyDown' : 'rawKeyDown', key: name, code: def?.[0] || '', windowsVirtualKeyCode: def?.[1] ?? name.toUpperCase().charCodeAt(0), modifiers, text, unmodifiedText: text, commands }
      : { type: 'keyUp', key: name, code: def?.[0] || '', windowsVirtualKeyCode: def?.[1] ?? name.toUpperCase().charCodeAt(0), modifiers }, s);
    return {};
  },
  modifier: () => ({}),
  async text(m, c) {
    await send('Input.insertText', { text: m.text }, await page(c));
    return {};
  },
  async wheel(m, c) {
    const p = toPage(c, cursor.x, cursor.y);
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX: m.dx, deltaY: m.dy }, await page(c));
    return {};
  },
};

// 一次处理一行，顺序回复
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  chain = chain.then(async () => {
    let out;
    try {
      const m = JSON.parse(line);
      const c = ctl();
      if (c.log && !['cursor', 'front', 'trusted'].includes(m.op)) appendFileSync(c.log, line + '\n');
      out = await handlers[m.op](m, c);
    } catch (e) {
      out = { error: String(e.message || e) };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
  });
});

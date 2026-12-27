// 连接到 tools/dev-browser.mjs 启动的开发浏览器（经调试端口 + WebSocket），复用 harness 的 Browser 接口：
//   const b = await connectDev();  await b.api('runSteps', {...});  const t = await b.open(url);
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Browser } from './harness.mjs';

export class WSCDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result);
      } else if (msg.method) for (const l of this.listeners) l(msg);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

export async function connectDev() {
  const state = JSON.parse(readFileSync(join(homedir(), '.browserbot', 'dev-browser.json'), 'utf8'));
  const ver = await (await fetch(`http://127.0.0.1:${state.port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('连接开发浏览器失败')); });
  const b = new Browser(new WSCDP(ws), null, state.extId, state.profile, false);
  b.state = state;
  b.close = async () => ws.close(); // 只断开连接，不关闭用户正在使用的浏览器
  // MV3 Service Worker 空闲时会休眠（调试目标随之消失）：打开一个插件页面把它唤醒
  const { targetInfos } = await b.cdp.send('Target.getTargets');
  if (!targetInfos.some((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${state.extId}/`))) {
    const { targetId } = await b.cdp.send('Target.createTarget', { url: `chrome-extension://${state.extId}/ui/panel.html?mode=tab`, background: true });
    await new Promise((r) => setTimeout(r, 1500));
    await b.attachSW();
    await b.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    return b;
  }
  await b.attachSW();
  return b;
}

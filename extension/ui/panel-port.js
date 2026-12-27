// 扩展页面共用一个连接策略。MV3 后台可能尚未启动，也可能在页面开着时被回收。
// 用只读的 state 确认后台能处理请求。恢复时只重新读取界面数据，绝不重放已发出的操作。
import { $t } from '../i18n/i18n.js';

export function panelClient({ onReady, onWaiting, onEvent }) {
  let active = null;
  let retry, delay = 200, seq = 0;
  const pending = new Map();

  function drop(conn, reason, reconnect = true) {
    if (conn !== active) return;
    active = null;
    clearTimeout(conn.deadline);
    try { conn.port?.disconnect(); } catch { /* 已断开 */ }
    for (const p of pending.values()) p.reject(new Error($t('panel.bgRestarted')));
    pending.clear();
    if (!reconnect) return;
    retry = setTimeout(connect, delay);
    delay = Math.min(8000, delay * 2);
    onWaiting?.(reason);
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const conn = active;
      if (!conn) return reject(new Error($t('panel.bgRestarted')));
      const id = ++seq;
      pending.set(id, { resolve, reject });
      try { conn.port.postMessage({ id, call: method, params }); }
      catch (e) { pending.delete(id); reject(e); drop(conn, e.message); }
    });
  }

  async function connect() {
    if (active) return;
    clearTimeout(retry);
    const conn = active = {};
    try {
      const port = conn.port = chrome.runtime.connect({ name: 'panel' });
      port.onDisconnect.addListener(() => {
        const reason = chrome.runtime.lastError?.message;
        drop(conn, reason);
      });
      port.onMessage.addListener((m) => {
        if (conn !== active) return;
        if (m.event) return onEvent?.(m.event);
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      });
      // 只给握手和首次读取限时。运行流程、等待人工等操作可以持续很久。
      conn.deadline = setTimeout(() => drop(conn), 15000);
      const state = await call('state');
      if (conn !== active) return;
      await onReady(state);
      if (conn !== active) return;
      clearTimeout(conn.deadline);
      delay = 200;
    } catch (e) { drop(conn, e.message); }
  }

  function close() {
    clearTimeout(retry);
    if (active) drop(active, '', false);
  }

  return { connect, call, close };
}

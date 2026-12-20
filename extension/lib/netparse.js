// 网络数据包解析：智能引擎的页面挂钩（content/netHook.js）与 CDP 两条监听路径共用。
//   完整响应：JSON 自动解析；text/event-stream 解析为事件数组；NDJSON 解析为数组
//   流消息：SSE 事件 / WebSocket 帧的 data 是 JSON 时自动解析
import { evaluate } from './expr.js';
import { $t } from '../i18n/i18n.js';

export const MAX_TEXT = 2_000_000; // 单个响应体最多保留的字符数
export const MAX_MSG = 1_000_000; // 单条流消息最多保留的字符数

export const isSse = (mime) => /text\/event-stream/i.test(mime || '');
export const isNdjson = (mime) => /application\/(x-)?(ndjson|jsonl|jsonlines)|application\/(stream\+json|json-seq)/i.test(mime || '');

// 页面挂钩只能抓到这几类；其他资源类型（Document、Script 等）需要 CDP
export const HOOK_TYPES = ['fetch', 'xhr', 'eventsource', 'websocket'];
const TYPE_ALIAS = { sse: 'eventsource', ws: 'websocket' };

// listen / waitPacket 的 types：'XHR,Fetch' 或数组 → 小写去重数组；空 → null（不限）
export function normTypes(t) {
  if (t == null || t === '' || t === true) return null;
  const list = (Array.isArray(t) ? t : String(t).split(/[,\s|]+/))
    .map((x) => String(x).trim().toLowerCase()).filter(Boolean).map((x) => TYPE_ALIAS[x] || x);
  return list.length ? [...new Set(list)] : null;
}

// 只解析对象 / 数组形式的 JSON，避免把 "00123" 之类的值变成数字
export function parseData(s) {
  if (typeof s !== 'string') return s;
  if (/^\s*[[{]/.test(s)) {
    try { return JSON.parse(s); } catch { /* 非 JSON */ }
  }
  return s;
}

// text/event-stream 增量解析器（按规范：data 多行用 \n 拼接，event 缺省为 message，: 开头为注释）
export class SseParser {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.rest = '';
    this.reset();
  }

  reset() { this.data = null; this.event = ''; this.id = undefined; }

  feed(chunk) {
    const s = this.rest + chunk;
    let pos = 0;
    for (;;) {
      const i = s.indexOf('\n', pos);
      if (i < 0) break;
      this.line(s.charCodeAt(i - 1) === 13 && i > pos ? s.slice(pos, i - 1) : s.slice(pos, i));
      pos = i + 1;
    }
    this.rest = s.slice(pos);
    if (this.rest.length > MAX_MSG) this.rest = this.rest.slice(0, MAX_MSG); // 超长且无换行：截断，防止无限增长
  }

  line(l) {
    if (l === '') return this.dispatch();
    if (l[0] === ':') return;
    const c = l.indexOf(':');
    const field = c < 0 ? l : l.slice(0, c);
    let v = c < 0 ? '' : l.slice(c + 1);
    if (v[0] === ' ') v = v.slice(1);
    if (field === 'data') this.data = this.data == null ? v : (this.data.length < MAX_MSG ? this.data + '\n' + v : this.data);
    else if (field === 'event') this.event = v;
    else if (field === 'id') this.id = v;
  }

  dispatch() {
    if (this.data != null) {
      const ev = { event: this.event || 'message', data: parseData(this.data.slice(0, MAX_MSG)) };
      if (this.id) ev.id = this.id;
      this.onEvent(ev);
    }
    this.reset();
  }

  // 流结束：最后一条没有以空行结尾时也交付（宽松处理）
  end() {
    if (this.rest) this.line(this.rest.endsWith('\r') ? this.rest.slice(0, -1) : this.rest);
    this.rest = '';
    this.dispatch();
  }
}

export function parseSse(text) {
  const out = [];
  const p = new SseParser((e) => out.push(e));
  p.feed(text);
  p.end();
  return out;
}

export function parseNdjson(text) {
  const out = [];
  for (const l of text.split('\n')) {
    const t = l.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { out.push(t); }
  }
  return out;
}

export function parseBody(text, mime) {
  if (typeof text !== 'string') return text;
  if (isSse(mime)) return parseSse(text);
  if (isNdjson(mime)) return parseNdjson(text);
  if (/json/i.test(mime || '') || /^\s*[[{]/.test(text)) {
    try { return JSON.parse(text); } catch { /* 非 JSON */ }
  }
  return text;
}

// 页面挂钩送来的原始包 → 与 CDP 路径相同的结构
export function finishPacket(raw) {
  const p = { ...raw };
  delete p.seq;
  delete p.iid;
  if (p.bodyB64 != null) { p.body = { base64: p.bodyB64 }; delete p.bodyB64; }
  else if (typeof p.body === 'string') p.body = parseBody(p.body, p.mimeType);
  if (p.dataB64 != null) { p.data = { base64: p.dataB64 }; p.binary = true; delete p.dataB64; }
  else if (typeof p.data === 'string') p.data = parseData(p.data);
  return p;
}

// 包的主要内容：完整响应取 body，流消息（SSE / WebSocket）取 data
export const payloadOf = (p) => (p == null ? null : 'body' in p ? p.body : p.data);

// opts.pick：按路径取值，如 data.items、list[0].name、[0].id
export function pickPath(v, path) {
  const p = String(path ?? '').trim();
  if (!p) return v;
  return evaluate('$v' + (p.startsWith('[') ? '' : '.') + p, { $v: v }) ?? null;
}

// 多个包时：各包取到的都是数组则合并为一个数组（翻页 / 滚动加载），否则为取值数组
export function pickPackets(v, path, single) {
  if (single) return v == null ? null : pickPath(payloadOf(v), path);
  const vals = v.map((p) => pickPath(payloadOf(p), path));
  return vals.length && vals.every(Array.isArray) ? vals.flat() : vals;
}

export function pktLabel(p) {
  if (!p) return '';
  if (p.type === 'WebSocket') return `WebSocket ${p.dir === 'send' ? $t('net.wsSend') : $t('net.wsRecv')} ${p.url || ''}`;
  if (p.type === 'EventSource' && !('status' in p)) return `${$t('net.sseMsg')}${p.event && p.event !== 'message' ? ` [${p.event}]` : ''} ${p.url || ''}`;
  return `${p.method || ''} ${p.url || ''} [${p.status}]`;
}

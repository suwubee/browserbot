// 页面环境（MAIN world）的网络挂钩：智能 / DOM 模式下的 listen 用它代替 CDP，不接管页面、不出现调试提示条。
// 只在监听期间注册（document_start，先于页面脚本）或在开始监听时注入当前页面；停止监听后恢复页面原生的函数。
//   fetch / XHR：响应克隆一份来读（不消耗页面自己的响应体），流式响应边到边读，单个响应与缓冲区都有上限
//   SSE（text/event-stream：fetch / XHR / EventSource）与 WebSocket：listen 的 types 含 EventSource / WebSocket 时逐条记录
//   低可见性：不留页面可见的全局变量 / 实例属性；替换的函数保持原名、参数个数、toString；
//            与内容脚本用私有事件名通信（不用 window.postMessage，页面的 message 监听看不到）
// 内容脚本（document_idle）晚于本脚本加载：连上之前先缓冲，收到配置后按条件过滤并补发。
(() => {
  'use strict';
  const W = window;
  const CTL = 'bb-net-ctl'; // 内容脚本 → 挂钩：probe / cfg / stop
  const PKT = 'bb-net-pkt'; // 挂钩 → 内容脚本：hello / 数据包
  const FLAG = '__bbNetMsg'; // netHookMsg.js 设置的一次性标记：本次监听要 SSE / WebSocket 消息

  let msgFlag = false;
  try {
    if (Object.prototype.hasOwnProperty.call(W, FLAG)) { msgFlag = true; delete W[FLAG]; }
  } catch { /* 忽略 */ }

  // ---------- 原生引用（document_start 时页面脚本还没运行，拿到的都是原生实现） ----------
  const { apply, construct, ownKeys } = Reflect;
  const defineProperty = Object.defineProperty, getOwnDesc = Object.getOwnPropertyDescriptor;
  const getProto = Object.getPrototypeOf, setProto = Object.setPrototypeOf;
  const ET = EventTarget.prototype;
  const addEL = ET.addEventListener, removeEL = ET.removeEventListener, dispatch = ET.dispatchEvent;
  const preventDefault = Event.prototype.preventDefault;
  const CustomEv = CustomEvent;
  const stringify = JSON.stringify, jparse = JSON.parse;
  const fnToString = Function.prototype.toString;
  const pThen = Promise.prototype.then;
  const wmGet = WeakMap.prototype.get, wmSet = WeakMap.prototype.set;
  const now = Date.now, fromCC = String.fromCharCode, btoa_ = W.btoa;
  const UrlCtor = URL, TD = TextDecoder;
  const respClone = Response.prototype.clone;
  const getReader = ReadableStream.prototype.getReader;
  const lockedGet = getOwnDesc(ReadableStream.prototype, 'locked').get, usedGet = getOwnDesc(Response.prototype, 'bodyUsed').get;
  const setIv = W.setInterval, clearIv = W.clearInterval;
  const rRead = ReadableStreamDefaultReader.prototype.read, rCancel = ReadableStreamDefaultReader.prototype.cancel;
  const hGet = Headers.prototype.get, hForEach = Headers.prototype.forEach;
  const Req = W.Request, Hdrs = W.Headers, USP = W.URLSearchParams, FD = W.FormData, BlobC = W.Blob, AB = ArrayBuffer;
  const fdForEach = FD && FD.prototype.forEach;
  const blobSlice = BlobC && BlobC.prototype.slice, blobAB = BlobC && BlobC.prototype.arrayBuffer;
  const XP = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
  const OrigWS = W.WebSocket, OrigES = W.EventSource;
  const noop = () => {};

  const MAX_RAW = 8_000_000; // 单个文本响应最多读取的字符数（JSON / SSE / NDJSON 由后台解析）
  const MAX_MSG = 1_000_000; // 单条 SSE / WebSocket 消息
  const MAX_BIN = 262_144; // 二进制内容最多保留的字节数（base64）
  const MAX_POST = 65_536;

  const ev = (type, detail, cancelable) => new CustomEv(type, { detail, cancelable: !!cancelable });
  const fire = (type, detail, cancelable) => { try { return apply(dispatch, W, [ev(type, detail, cancelable)]); } catch { return true; } };

  // 重复注入（注册的挂钩 + 开始监听时的注入）：已有实例收到 probe 会 preventDefault，新实例直接退出
  if (!fire(CTL, '{"op":"probe"}', true)) return;

  const S = {
    on: true, // 是否记录（停止监听后为 false，所有替换函数直接走原生）
    cfg: null, // 监听条件；null = 尚未收到（先全部记录，收到后再过滤）
    re: null,
    linked: false, // 内容脚本已连上
    buf: [], bufSize: 0, // 连上之前的缓冲
    seq: 0, iid: Math.random().toString(36).slice(2),
    readers: new Set(), // 进行中的响应读取（停止时取消，释放克隆的那一份）
    taps: [], // [目标, 事件, 监听函数]：挂在 WebSocket / EventSource / XHR 上的监听
    swaps: [], // [对象, 属性, 原值, 替换值]
    core: false, ws: false, es: false,
  };

  // ---------- 条件 ----------
  const types = () => (S.cfg && S.cfg.types) || null;
  const has = (list, x) => !!list && list.indexOf(x) >= 0;
  const wantType = (t) => !types() || has(types(), t);
  const wantSse = () => (S.cfg ? has(types(), 'eventsource') : msgFlag);
  const wantWs = () => (S.cfg ? has(types(), 'websocket') : msgFlag);
  const wantUrl = (u) => {
    if (!S.cfg || !S.cfg.pattern) return true;
    return S.re ? S.re.test(u) : String(u).indexOf(S.cfg.pattern) >= 0;
  };
  const wantMethod = (m) => { const ms = S.cfg && S.cfg.method; return !ms || !ms.length || !m || has(ms, m); };
  const keep = (b) => wantUrl(b.url || '') && wantMethod(b.method)
    && (b.type === 'WebSocket' ? wantWs() : b.type === 'EventSource' ? wantSse() : wantType(String(b.type).toLowerCase()));

  function compile(pat) {
    const m = /^\/(.+)\/([dgimsuy]*)$/.exec(pat || '');
    if (!m) return null;
    try { return new RegExp(m[1], m[2].replace(/[gy]/g, '')); } catch { return null; }
  }

  // ---------- 发送给内容脚本 ----------
  function emit(pkt) {
    if (!S.on) return;
    pkt.seq = ++S.seq;
    pkt.iid = S.iid;
    let s;
    try { s = stringify(pkt); } catch { return; }
    if (S.linked) { fire(PKT, s); return; }
    S.buf.push({ s, url: pkt.url, type: pkt.type, method: pkt.method });
    S.bufSize += s.length;
    while (S.buf.length > 200 || S.bufSize > 16_000_000) S.bufSize -= S.buf.shift().s.length;
  }

  // ---------- 工具 ----------
  const absUrl = (u) => { try { return new UrlCtor(String(u), document.baseURI).href; } catch { return String(u); } };
  const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);

  function headersOf(h) {
    if (h == null) return undefined;
    const out = {};
    try {
      if (Hdrs && h instanceof Hdrs) apply(hForEach, h, [(v, k) => { out[k] = v; }]);
      else if (Array.isArray(h)) for (let i = 0; i < h.length; i++) out[String(h[i][0]).toLowerCase()] = String(h[i][1]);
      else if (typeof h === 'object') for (const k of Object.keys(h)) out[k.toLowerCase()] = String(h[k]);
    } catch { /* 忽略 */ }
    return out;
  }

  function rawHeaders(raw) {
    const out = {};
    for (const line of String(raw || '').split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return out;
  }

  // 请求体：只记录文本类（字符串、URLSearchParams、FormData 的文本字段），不碰流和二进制
  function bodyText(b) {
    try {
      if (b == null) return undefined;
      if (typeof b === 'string') return cut(b, MAX_POST);
      if (USP && b instanceof USP) return cut(String(b), MAX_POST);
      if (FD && b instanceof FD) {
        const parts = [];
        apply(fdForEach, b, [(v, k) => { parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(typeof v === 'string' ? v : '[file:' + ((v && v.name) || '') + ']')); }]);
        return cut(parts.join('&'), MAX_POST);
      }
    } catch { /* 忽略 */ }
    return undefined;
  }

  function kindOf(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.indexOf('text/event-stream') >= 0) return 'sse';
    if (!m || /^text\/|json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql/.test(m)) return 'text';
    if (/^(image|video|audio|font)\/|^application\/(font|x-font)|^multipart\//.test(m)) return 'media';
    return 'bin';
  }

  function charsetOf(mime) {
    const m = /charset\s*=\s*"?([^";\s]+)/i.exec(mime || '');
    return m ? m[1] : 'utf-8';
  }

  function b64(chunks) {
    let s = '';
    for (const c of chunks) for (let i = 0; i < c.length; i += 0x8000) s += apply(fromCC, null, c.subarray(i, i + 0x8000));
    return apply(btoa_, W, [s]);
  }

  function tap(target, type, fn) {
    apply(addEL, target, [type, fn]);
    S.taps.push([target, type, fn]);
  }
  function untap(match) {
    for (let i = S.taps.length - 1; i >= 0; i--) {
      const t = S.taps[i];
      if (match && !match(t[0])) continue;
      try { apply(removeEL, t[0], [t[1], t[2]]); } catch { /* 忽略 */ }
      S.taps.splice(i, 1);
    }
  }

  // text/event-stream 增量解析（与 lib/netparse.js 的 SseParser 相同规则；页面环境不能加载模块，故各保留一份）
  function sseParser(onEvent) {
    let rest = '', data = null, event = '', id = '';
    const line = (l) => {
      if (l === '') {
        if (data != null) onEvent(id ? { event: event || 'message', data: cut(data, MAX_MSG), id } : { event: event || 'message', data: cut(data, MAX_MSG) });
        data = null; event = ''; id = '';
        return;
      }
      if (l[0] === ':') return;
      const c = l.indexOf(':');
      const f = c < 0 ? l : l.slice(0, c);
      let v = c < 0 ? '' : l.slice(c + 1);
      if (v[0] === ' ') v = v.slice(1);
      if (f === 'data') data = data == null ? v : data.length < MAX_MSG ? data + '\n' + v : data;
      else if (f === 'event') event = v;
      else if (f === 'id') id = v;
    };
    return {
      feed(chunk) {
        const s = rest + chunk;
        let pos = 0;
        for (;;) {
          const i = s.indexOf('\n', pos);
          if (i < 0) break;
          line(i > pos && s.charCodeAt(i - 1) === 13 ? s.slice(pos, i - 1) : s.slice(pos, i));
          pos = i + 1;
        }
        rest = cut(s.slice(pos), MAX_MSG);
      },
      end() { if (rest) line(rest); rest = ''; line(''); },
    };
  }

  // ---------- 读取克隆的响应体：边到边读，达到上限或停止监听时取消（只取消克隆的那一份，页面那份不受影响） ----------
  // 克隆后，只有两份都取消，浏览器才会断开连接。页面已放下自己那一份（读完或取消后释放、for await 中途 break、
  // pipeThrough 后取消）而这边还在读时，也取消这一份，不让连接因监听而多留；页面只 cancel() 不释放时无法得知，
  // 连接会保持到流结束 / 达到上限 / 停止监听。
  async function readBody(stream, kind, mime, pkt, wantDone, onMsg, page) {
    let reader;
    try { reader = apply(getReader, stream, []); } catch {
      try { apply(pThen, stream.cancel(), [noop, noop]); } catch { /* 忽略 */ }
      if (wantDone) emit(pkt);
      return;
    }
    S.readers.add(reader);
    const bin = kind === 'bin';
    let dec = null;
    if (!bin) { try { dec = new TD(charsetOf(mime)); } catch { dec = new TD(); } }
    const sse = onMsg ? sseParser(onMsg) : null;
    let text = '', chunks = [], n = 0, sent = !wantDone, ok = false, gone = 0;
    const pageBody = page && page.body;
    const watch = pageBody ? apply(setIv, W, [() => {
      try {
        if (apply(usedGet, page, []) && !apply(lockedGet, pageBody, [])) { if (++gone >= 2) apply(pThen, apply(rCancel, reader, []), [noop, noop]); } else gone = 0;
      } catch { /* 忽略 */ }
    }, 1000]) : 0;
    const finish = (truncated) => {
      if (sent) return;
      sent = true;
      if (bin) pkt.bodyB64 = b64(chunks); else pkt.body = text;
      if (truncated) pkt.truncated = true;
      emit(pkt);
      text = ''; chunks = [];
    };
    try {
      for (;;) {
        const r = await apply(rRead, reader, []);
        if (r.done) { ok = true; break; }
        if (!S.on) break;
        const v = r.value;
        if (bin) {
          if (n < MAX_BIN) chunks.push(v.subarray(0, MAX_BIN - n));
          n += v.byteLength;
          if (n >= MAX_BIN) { finish(true); break; }
          continue;
        }
        const s = dec.decode(v, { stream: true });
        if (sse) sse.feed(s);
        if (!sent) {
          if (text.length + s.length >= MAX_RAW) { text += s.slice(0, MAX_RAW - text.length); finish(true); }
          else text += s;
        }
        if (sent && !sse) break; // 只要完整包且已到上限：不再读
      }
    } catch { /* 页面中止请求或流出错：已交付的消息保留，完整包不交付 */ }
    if (watch) apply(clearIv, W, [watch]);
    S.readers.delete(reader);
    if (gone >= 2) ok = false; // 页面中途放弃：与请求被取消一样，不交付完整包
    if (!ok) {
      try { apply(pThen, apply(rCancel, reader, []), [noop, noop]); } catch { /* 忽略 */ }
      return;
    }
    if (dec) {
      const s = dec.decode();
      if (sse) { sse.feed(s); sse.end(); }
      if (!sent) text += s;
    }
    finish(false);
  }

  // ---------- fetch ----------
  function onFetch(resp, req) {
    if (!S.on) return;
    const url = resp.url || req.url;
    if (!req.hit && !wantUrl(url)) return;
    const mime = apply(hGet, resp.headers, ['content-type']) || '';
    const kind = kindOf(mime);
    const done = wantType('fetch');
    const onMsg = kind === 'sse' && wantSse() ? (m) => { m.type = 'EventSource'; m.url = url; m.method = req.method; m.ts = now(); emit(m); } : null;
    if (!done && !onMsg) return;
    const pkt = {
      type: 'Fetch', url, method: req.method, status: resp.status, statusText: resp.statusText, mimeType: mime,
      headers: headersOf(resp.headers), reqHeaders: req.reqHeaders, postData: req.postData, ts: now(),
    };
    const body = resp.body;
    if (!body || kind === 'media') { if (done) { pkt.body = null; emit(pkt); } return; }
    let c;
    try { c = apply(respClone, resp, []); } catch { if (done) emit(pkt); return; }
    readBody(c.body, kind, mime, pkt, done, onMsg, resp);
  }

  const origFetch = W.fetch;
  const fakeFetch = {
    fetch(input) {
      const p = apply(origFetch, this, arguments);
      if (!S.on) return p;
      let req;
      try {
        const init = arguments[1];
        const isReq = !!Req && input instanceof Req;
        const url = absUrl(isReq ? input.url : input);
        const method = String((init && init.method) || (isReq && input.method) || 'GET').toUpperCase();
        if (!wantMethod(method)) return p;
        const hit = wantUrl(url);
        req = { url, method, hit };
        if (hit) {
          req.reqHeaders = headersOf(init && init.headers != null ? init.headers : isReq ? input.headers : null);
          req.postData = bodyText(init && init.body);
        }
      } catch { return p; }
      // 返回由原生 Promise 派生的 Promise：先克隆响应，再交给页面；失败时页面看到的错误与原生一致
      return apply(pThen, p, [(resp) => { try { onFetch(resp, req); } catch { /* 不影响页面 */ } return resp; }]);
    },
  }.fetch;

  // ---------- XMLHttpRequest ----------
  const xhrs = new WeakMap(); // 请求信息不挂在实例上（页面看不到额外属性）
  const xOpen = XP && XP.open, xSend = XP && XP.send, xSetH = XP && XP.setRequestHeader;

  const fakeOpen = {
    open(method, url) {
      const r = apply(xOpen, this, arguments);
      try { if (S.on) apply(wmSet, xhrs, [this, { method: String(method).toUpperCase(), url: absUrl(url), headers: {} }]); } catch { /* 忽略 */ }
      return r;
    },
  }.open;

  const fakeSetH = {
    setRequestHeader(name, value) {
      const r = apply(xSetH, this, arguments);
      try { const st = apply(wmGet, xhrs, [this]); if (st) st.headers[String(name).toLowerCase()] = String(value); } catch { /* 忽略 */ }
      return r;
    },
  }.setRequestHeader;

  const fakeSend = {
    send() {
      try { const st = apply(wmGet, xhrs, [this]); if (st && S.on) watchXhr(this, st, arguments[0]); } catch { /* 忽略 */ }
      return apply(xSend, this, arguments);
    },
  }.send;

  function watchXhr(xhr, st, body) {
    if (st.watched || xhr.readyState !== 1 || !wantMethod(st.method)) return; // 重复 send 由原生报错，不重复记录
    st.watched = true;
    const hit = wantUrl(st.url);
    const req = { url: st.url, method: st.method, hit, reqHeaders: hit ? st.headers : undefined, postData: hit ? bodyText(body) : undefined };
    let sse = null, pos = 0, checked = false;
    const progress = () => {
      try {
        if (!checked && xhr.readyState >= 3) {
          checked = true;
          const url = xhr.responseURL || st.url;
          if ((hit || wantUrl(url)) && wantSse() && kindOf(xhr.getResponseHeader('content-type')) === 'sse' && (xhr.responseType === '' || xhr.responseType === 'text')) {
            sse = sseParser((m) => { m.type = 'EventSource'; m.url = url; m.method = st.method; m.ts = now(); emit(m); });
          }
        }
        if (sse && S.on) { const t = xhr.responseText; if (t.length > pos) { sse.feed(t.slice(pos)); pos = t.length; } }
      } catch { /* 忽略 */ }
    };
    const load = () => {
      progress();
      if (sse) sse.end();
      try { xhrDone(xhr, req); } catch { /* 忽略 */ }
    };
    const end = () => untap((t) => t === xhr);
    tap(xhr, 'progress', progress);
    tap(xhr, 'load', load);
    tap(xhr, 'loadend', end);
  }

  function xhrDone(xhr, req) {
    if (!S.on || !wantType('xhr')) return;
    const url = xhr.responseURL || req.url;
    if (!req.hit && !wantUrl(url)) return;
    const mime = xhr.getResponseHeader('content-type') || '';
    const pkt = {
      type: 'XHR', url, method: req.method, status: xhr.status, statusText: xhr.statusText, mimeType: mime,
      headers: rawHeaders(xhr.getAllResponseHeaders()), reqHeaders: req.reqHeaders, postData: req.postData, ts: now(),
    };
    const rt = xhr.responseType, kind = kindOf(mime);
    if (kind === 'media') { pkt.body = null; return emit(pkt); }
    let t = null;
    if (rt === '' || rt === 'text') t = xhr.responseText;
    else if (rt === 'json') t = stringify(xhr.response);
    else if (rt === 'arraybuffer' && xhr.response) {
      const a = xhr.response;
      pkt.bodyB64 = b64([new Uint8Array(a, 0, Math.min(a.byteLength, MAX_BIN))]);
      if (a.byteLength > MAX_BIN) pkt.truncated = true;
      return emit(pkt);
    } else if (rt === 'blob' && xhr.response) {
      const blob = xhr.response;
      const part = apply(blobSlice, blob, [0, kind === 'bin' ? MAX_BIN : MAX_RAW]);
      apply(pThen, apply(blobAB, part, []), [(a) => {
        const u8 = new Uint8Array(a);
        if (kind === 'bin') pkt.bodyB64 = b64([u8]);
        else { try { pkt.body = new TD(charsetOf(mime)).decode(u8); } catch { pkt.body = new TD().decode(u8); } }
        if (blob.size > a.byteLength) pkt.truncated = true;
        emit(pkt);
      }, noop]);
      return;
    }
    if (t != null) { if (t.length > MAX_RAW) pkt.truncated = true; pkt.body = cut(t, MAX_RAW); }
    emit(pkt);
  }

  // ---------- WebSocket / EventSource ----------
  // 构造函数替换后：名字、参数个数、静态常量（OPEN 等）、原型链、instanceof、constructor 都与原生一致
  function fakeCtor(Orig, name, onCreate) {
    const C = function (url) {
      if (!new.target) return apply(Orig, this, arguments); // 不用 new 调用：由原生抛出同样的错误
      const o = construct(Orig, arguments, new.target);
      try { onCreate(o); } catch { /* 忽略 */ }
      return o;
    };
    defineProperty(C, 'name', { value: name });
    defineProperty(C, 'length', { value: Orig.length });
    C.prototype = Orig.prototype;
    defineProperty(C, 'prototype', { writable: false });
    for (const k of ownKeys(Orig)) {
      if (k === 'length' || k === 'name' || k === 'prototype') continue;
      try { defineProperty(C, k, getOwnDesc(Orig, k)); } catch { /* 忽略 */ }
    }
    setProto(C, getProto(Orig));
    return C;
  }

  const wsUrl = new WeakMap();
  function frame(url, data, dir) {
    const base = () => ({ type: 'WebSocket', url, dir, ts: now() });
    if (typeof data === 'string') {
      const p = base();
      p.data = cut(data, MAX_MSG);
      if (data.length > MAX_MSG) p.truncated = true;
      return emit(p);
    }
    let u8 = null;
    if (data instanceof AB) u8 = new Uint8Array(data, 0, Math.min(data.byteLength, MAX_BIN));
    else if (AB.isView(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, MAX_BIN));
    if (u8) { const p = base(); p.dataB64 = b64([u8]); p.size = data.byteLength; return emit(p); }
    if (BlobC && data instanceof BlobC) {
      const p = base();
      p.size = data.size;
      apply(pThen, apply(blobAB, apply(blobSlice, data, [0, MAX_BIN]), []), [(a) => { p.dataB64 = b64([new Uint8Array(a)]); emit(p); }, noop]);
    }
  }

  const FakeWS = OrigWS && fakeCtor(OrigWS, 'WebSocket', (ws) => {
    if (!S.on || !wantWs()) return;
    const url = ws.url;
    if (!wantUrl(url)) return;
    apply(wmSet, wsUrl, [ws, url]);
    tap(ws, 'message', (e) => { if (S.on && wantWs() && wantUrl(url)) frame(url, e.data, 'recv'); });
    tap(ws, 'close', () => untap((t) => t === ws));
  });
  const wsSend = OrigWS && OrigWS.prototype.send;
  const fakeWsSend = {
    send(data) {
      const r = apply(wsSend, this, arguments);
      try {
        if (S.on && wantWs() && this.readyState === 1) {
          const url = apply(wmGet, wsUrl, [this]);
          if (url && wantUrl(url)) frame(url, data, 'send');
        }
      } catch { /* 忽略 */ }
      return r;
    },
  }.send;

  // EventSource：页面挂钩只能收到默认的 message 事件；自定义事件名（event: xxx）需用 cdp / remote 引擎
  const FakeES = OrigES && fakeCtor(OrigES, 'EventSource', (es) => {
    if (!S.on || !wantSse()) return;
    const url = es.url;
    if (!wantUrl(url)) return;
    tap(es, 'message', (e) => {
      if (!S.on || !wantSse() || !wantUrl(url)) return;
      const m = { type: 'EventSource', url, method: 'GET', event: e.type, data: cut(String(e.data), MAX_MSG), ts: now() };
      if (e.lastEventId) m.id = e.lastEventId;
      emit(m);
    });
  });

  // ---------- 安装 / 恢复 ----------
  const fakes = new WeakMap(); // 替换函数 → 原生函数（toString 返回原生的源码表示）
  const fakeToString = { toString() { return apply(fnToString, apply(wmGet, fakes, [this]) || this, arguments); } }.toString;

  // 页面把属性设为只读（冻结 fetch 等）时替换会失败：跳过，不影响其余部分
  function swap(obj, key, fake) {
    let orig;
    try { orig = obj[key]; } catch { return; }
    if (typeof orig !== 'function' || orig === fake) return;
    apply(wmSet, fakes, [fake, orig]);
    try { obj[key] = fake; } catch { return; }
    if (obj[key] === fake) S.swaps.push([obj, key, orig, fake]);
  }
  function restore(match) {
    for (let i = S.swaps.length - 1; i >= 0; i--) {
      const [obj, key, orig, fake] = S.swaps[i];
      if (match && !match(obj, key)) continue;
      try { if (obj[key] === fake) obj[key] = orig; } catch { /* 忽略 */ }
      S.swaps.splice(i, 1);
    }
  }

  function installCore() {
    if (S.core) return;
    S.core = true;
    swap(Function.prototype, 'toString', fakeToString);
    if (typeof origFetch === 'function') swap(W, 'fetch', fakeFetch);
    if (XP) { swap(XP, 'open', fakeOpen); swap(XP, 'setRequestHeader', fakeSetH); swap(XP, 'send', fakeSend); }
  }
  function installWs(on) {
    if (!OrigWS || S.ws === on) return;
    S.ws = on;
    if (on) { swap(W, 'WebSocket', FakeWS); swap(OrigWS.prototype, 'constructor', FakeWS); swap(OrigWS.prototype, 'send', fakeWsSend); return; }
    restore((obj, key) => (obj === W && key === 'WebSocket') || obj === OrigWS.prototype);
    untap((t) => t instanceof OrigWS);
  }
  function installEs(on) {
    if (!OrigES || S.es === on) return;
    S.es = on;
    if (on) { swap(W, 'EventSource', FakeES); swap(OrigES.prototype, 'constructor', FakeES); return; }
    restore((obj, key) => (obj === W && key === 'EventSource') || obj === OrigES.prototype);
    untap((t) => t instanceof OrigES);
  }

  // 停止监听：恢复原生函数、取消进行中的读取、移除监听；之前被页面保存的替换函数此后直接走原生
  function uninstall() {
    S.on = false;
    S.core = S.ws = S.es = false;
    for (const r of S.readers) { try { apply(pThen, apply(rCancel, r, []), [noop, noop]); } catch { /* 忽略 */ } }
    S.readers.clear();
    untap();
    restore();
    S.buf = []; S.bufSize = 0;
  }

  function configure(cfg, fresh) {
    S.cfg = { pattern: cfg.pattern || '', method: cfg.method || null, types: cfg.types || null };
    S.re = compile(S.cfg.pattern);
    S.on = true;
    installCore();
    installWs(wantWs());
    installEs(wantSse());
    if (fresh) { S.buf = []; S.bufSize = 0; }
    S.linked = true;
    const buf = S.buf;
    S.buf = []; S.bufSize = 0;
    for (const b of buf) if (keep(b)) fire(PKT, b.s);
  }

  apply(addEL, W, [CTL, (e) => {
    let m;
    try { m = jparse(e.detail); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.op === 'probe') apply(preventDefault, e, []);
    else if (m.op === 'cfg' && m.cfg) configure(m.cfg, !!m.fresh);
    else if (m.op === 'stop') uninstall();
  }]);

  installCore();
  if (msgFlag) { installWs(true); installEs(true); }
  fire(PKT, '{"op":"hello"}');
})();

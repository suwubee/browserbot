// 内容脚本：页面里的"眼睛"（定位/读取/快照）+ DOM 引擎的"手"（合成事件）+ 录制器 + 元素拾取器。
// CDP 引擎下，真实鼠标键盘事件由后台通过 chrome.debugger 发出，这里只负责定位与坐标。
(() => {
  if (globalThis.__bbContentLoaded) return;
  globalThis.__bbContentLoaded = true;

  const L = globalThis.BBLocator;
  const H = globalThis.BBHuman;
  // 内容脚本没有语言包：错误写成 "§键§参数JSON" 由后台翻译；界面文字由后台在开始录制 / 拾取时发来
  const bbMsg = (key, p) => '§' + key + (p ? '§' + JSON.stringify(p) : '');
  let strings = {};
  const setStrings = (s) => { if (s) strings = s; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isTop = window === window.top;

  // ---------- 元素句柄：locate 后续的 act/read 复用同一元素，避免二次定位漂移 ----------
  const handles = new Map();
  let handleSeq = 0;
  const putHandle = (el) => {
    const id = 'h' + ++handleSeq;
    handles.set(id, new WeakRef(el));
    if (handles.size > 500) handles.delete(handles.keys().next().value);
    return id;
  };

  function pick({ handle, target, index, visible = true }) {
    if (handle) {
      const el = handles.get(handle)?.deref();
      if (el && el.isConnected) return { el, count: 1 };
    }
    if (!target) return { el: null, count: 0 };
    return L.query(target, { index: index || 1, visible });
  }

  function need(args) {
    const { el } = pick(args);
    if (!el) throw new Error(bbMsg('content.notFound', { target: args.target }));
    return el;
  }

  // ---------- 几何 ----------
  function frameOffset(el) {
    let x = 0, y = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      let fe = null;
      try { fe = win.frameElement; } catch { break; }
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft;
      y += r.top + fe.clientTop;
      win = fe.ownerDocument.defaultView;
    }
    return { x, y };
  }

  function topElement(doc, cx, cy) {
    let hit = doc.elementFromPoint(cx, cy);
    for (let i = 0; hit && i < 20; i++) {
      const sr = L.shadowOf(hit);
      const inner = sr?.elementFromPoint?.(cx, cy);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function hitsElement(el, hit) {
    return !!hit && (hit === el || el.contains(hit) || composedContains(hit, el) ||
      (hit.tagName === 'LABEL' && hit.control === el));
  }

  function hitTest(el) {
    const r = el.getBoundingClientRect();
    const hit = topElement(el.ownerDocument, r.left + r.width / 2, r.top + r.height / 2);
    return hitsElement(el, hit) ? null : hit;
  }

  // 轨迹结束后页面可能已经变化。检查最后一次真实坐标处的原元素及其同源父框架。
  function canPress(el) {
    if (!realPointer || !el?.isConnected || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false;
    for (let node = el; node;) {
      const off = frameOffset(node);
      const doc = node.ownerDocument;
      if (!hitsElement(node, topElement(doc, realPointer.x - off.x, realPointer.y - off.y))) return false;
      if (doc === document) return true;
      node = doc.defaultView?.frameElement;
    }
    return false;
  }

  function composedContains(a, b) {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  }

  const isFileControl = (el) => el.matches('input[type=file]') || el.closest('label')?.control?.type === 'file';

  function geom(el) {
    const r = el.getBoundingClientRect();
    const off = frameOffset(el);
    const vis = L.isVisible(el);
    const obscuredBy = vis ? hitTest(el) : null;
    const vw = window.innerWidth, vh = window.innerHeight;
    const cx = r.left + off.x + r.width / 2, cy = r.top + off.y + r.height / 2;
    return {
      rect: { x: r.left + off.x, y: r.top + off.y, w: r.width, h: r.height },
      center: { x: cx, y: cy },
      visible: vis,
      inViewport: cx >= 0 && cy >= 0 && cx <= vw && cy <= vh,
      obscuredBy: obscuredBy ? L.describe(obscuredBy) : null,
      enabled: !el.disabled && el.getAttribute('aria-disabled') !== 'true',
      editable: isTextField(el),
      fileInput: isFileControl(el),
      tag: el.tagName.toLowerCase(),
      desc: L.describe(el),
      checked: 'checked' in el ? el.checked : undefined,
      link: (() => { const a = el.closest?.('a[href]'); return a ? { href: a.href, target: a.target } : null; })(),
    };
  }

  async function scrollIntoViewStable(el) {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const inView = r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw;
    if (!inView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    // 等待位置稳定（平滑滚动 / 懒加载布局变化）。后台标签页不触发 rAF，所以用定时器
    let last = '';
    for (let i = 0; i < 10; i++) {
      const b = el.getBoundingClientRect();
      const k = `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)}`;
      if (k === last) return;
      last = k;
      await sleep(40);
    }
  }

  // ---------- DOM 引擎（合成事件，isTrusted=false，无调试横幅） ----------
  function isTextField(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    return /^(text|search|email|url|tel|password|number|date|datetime-local|month|time|week)$/i.test(el.type || 'text');
  }

  function fire(el, type, init = {}, Ctor = MouseEvent) {
    return el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));
  }

  // ---------- 拟人：合成的鼠标移动（事件的 isTrusted 仍是 false，也不会改变 :hover） ----------
  let pointer = null, overEl = null; // 本框架内指针的位置、指针下的元素

  const canAnimate = () => document.visibilityState === 'visible'; // 后台标签页没有人在动鼠标，定时器也被节流
  const mouseInit = (x, y, extra) => ({ clientX: x, clientY: y, screenX: x + window.screenX, screenY: y + window.screenY, ...extra });
  const ptrInit = (base) => ({ ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true });
  const rectOf = (r) => ({ x: r.left, y: r.top, w: r.width, h: r.height });
  const chainOf = (el) => { const out = []; for (let n = el; n; n = n.parentElement || n.getRootNode().host) out.push(n); return out; };

  // 指针移到 el 上：离开旧元素、进入新元素的事件，顺序与真实鼠标相同
  function hoverTo(el, base) {
    if (el === overEl) return;
    const prev = overEl?.isConnected ? overEl : null;
    const ptr = ptrInit(base);
    const from = prev ? chainOf(prev) : [], to = chainOf(el);
    if (prev) {
      fire(prev, 'pointerout', { ...ptr, relatedTarget: el }, PointerEvent);
      fire(prev, 'mouseout', { ...base, relatedTarget: el });
      for (const n of from.filter((x) => !to.includes(x))) {
        fire(n, 'pointerleave', { ...ptr, bubbles: false, relatedTarget: el }, PointerEvent);
        fire(n, 'mouseleave', { ...base, bubbles: false, relatedTarget: el });
      }
    }
    fire(el, 'pointerover', { ...ptr, relatedTarget: prev }, PointerEvent);
    fire(el, 'mouseover', { ...base, relatedTarget: prev });
    for (const n of to.filter((x) => !from.includes(x)).reverse()) {
      fire(n, 'pointerenter', { ...ptr, bubbles: false, relatedTarget: prev }, PointerEvent);
      fire(n, 'mouseenter', { ...base, bubbles: false, relatedTarget: prev });
    }
    overEl = el;
  }

  // 沿轨迹把指针移到 to；事件发给每一点上实际的元素
  async function moveTo(to, { size, pace } = {}) {
    const from = pointer || { x: H.rand(0.3, 0.7) * window.innerWidth, y: H.rand(0.3, 0.7) * window.innerHeight };
    const t0 = performance.now();
    let due = 0, last = from;
    for (const p of H.path(from, to, { size, pace, bounds: { w: window.innerWidth, h: window.innerHeight } })) {
      due += p.dt;
      const wait = due - (performance.now() - t0);
      if (wait > 1) await sleep(wait);
      const el = L.deepFromPoint(p.x, p.y);
      if (el) {
        const base = mouseInit(p.x, p.y, { movementX: Math.round(p.x - last.x), movementY: Math.round(p.y - last.y) });
        hoverTo(el, base);
        fire(el, 'pointermove', ptrInit(base), PointerEvent);
        fire(el, 'mousemove', base);
      }
      last = p;
    }
    pointer = { x: to.x, y: to.y };
  }

  // 指针移到元素上（悬停、下拉选择之前）
  async function pointAt(el, { pace } = {}) {
    const r = el.getBoundingClientRect();
    await moveTo(H.clickPoint(rectOf(r)), { size: Math.min(r.width, r.height), pace });
  }

  async function domClick(el, { button = 'left', count = 1, offset, human, pace, again } = {}) {
    await scrollIntoViewStable(el);
    const animate = human && canAnimate();
    const pointOn = (r) => (offset ? { x: r.left + offset[0], y: r.top + offset[1] } : animate ? H.clickPoint(rectOf(r)) : { x: r.left + r.width / 2, y: r.top + r.height / 2 });
    let r = el.getBoundingClientRect();
    let p = pointOn(r);
    if (animate) {
      await moveTo(p, { size: Math.min(r.width, r.height), pace });
      // 移动期间页面可能变了：元素被替换就重新定位，元素挪开了就补一小段
      if (!el.isConnected && again) el = again();
      r = el.getBoundingClientRect();
      if (p.x < r.left || p.x > r.right || p.y < r.top || p.y > r.bottom) {
        p = pointOn(r);
        await moveTo(p, { size: Math.min(r.width, r.height), pace: 'fast' });
      }
      await sleep(H.dwell(pace));
    }
    const btn = { left: 0, middle: 1, right: 2 }[button] ?? 0;
    const bits = [1, 4, 2][btn];
    const base = mouseInit(p.x, p.y, { button: btn });
    const ptr = ptrInit(base);
    // 真实点击落在指针下最深的元素上（比如按钮里的文字），再冒泡上来；目标被挡住时仍点目标本身
    const under = animate ? L.deepFromPoint(p.x, p.y) : null;
    const target = under && el.contains(under) ? under : el;
    if (animate) hoverTo(target, base);
    else {
      fire(target, 'pointerover', ptr, PointerEvent);
      fire(target, 'mouseover', base);
      fire(target, 'pointermove', ptr, PointerEvent);
      fire(target, 'mousemove', base);
    }
    for (let i = 1; i <= count; i++) {
      fire(target, 'pointerdown', { ...ptr, buttons: bits, detail: i, pressure: 0.5 }, PointerEvent);
      const ok = fire(target, 'mousedown', { ...base, buttons: bits, detail: i });
      if (ok && typeof el.focus === 'function') el.focus({ preventScroll: true });
      if (animate) await sleep(H.pressMs());
      fire(target, 'pointerup', { ...ptr, buttons: 0, detail: i }, PointerEvent);
      fire(target, 'mouseup', { ...base, buttons: 0, detail: i });
      if (btn === 0) fire(target, 'click', { ...base, buttons: 0, detail: i });
      else if (btn === 2) fire(target, 'contextmenu', { ...base, buttons: 0, detail: i });
      else fire(target, 'auxclick', { ...base, buttons: 0, detail: i });
      if (animate && i < count) await sleep(H.dblGap());
    }
    if (count === 2) fire(target, 'dblclick', { ...base, detail: 2 });
  }

  function domHover(el) {
    const r = el.getBoundingClientRect();
    const base = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    fire(el, 'pointerover', base, PointerEvent);
    fire(el, 'pointerenter', { ...base, bubbles: false }, PointerEvent);
    fire(el, 'mouseover', base);
    fire(el, 'mouseenter', { ...base, bubbles: false });
    fire(el, 'pointermove', base, PointerEvent);
    fire(el, 'mousemove', base);
  }

  // 用原型上的原生 setter 写值：React/Vue 受控输入框能感知到变化
  function setNativeValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  }

  function selectContents(el) {
    el.focus({ preventScroll: true });
    if (el.isContentEditable) {
      const sel = el.ownerDocument.getSelection();
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } else if (typeof el.select === 'function') {
      try { el.select(); } catch { /* number 等类型不支持 select */ }
    }
  }

  function clearField(el) {
    el.focus({ preventScroll: true });
    if (el.isContentEditable) {
      selectContents(el);
      el.ownerDocument.execCommand('delete');
    } else {
      setNativeValue(el, '');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
    }
  }

  const KEY_DEFS = {
    Enter: { code: 'Enter', keyCode: 13 }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, Space: { key: ' ', code: 'Space', keyCode: 32 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
  };

  function keyInit(key) {
    const d = KEY_DEFS[key];
    if (d) return { key: d.key || key, code: d.code, keyCode: d.keyCode, which: d.keyCode };
    const up = key.length === 1 ? key.toUpperCase() : key;
    const code = /^[a-z]$/i.test(key) ? 'Key' + up : /^\d$/.test(key) ? 'Digit' + key : '';
    return { key, code, keyCode: up.charCodeAt(0), which: up.charCodeAt(0) };
  }

  function keyEv(el, type, key, mods = {}) {
    return el.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, composed: true, ...keyInit(key), ...mods }));
  }

  // 拟人输入分段发来：first=false 接着上一段（不用再滚动和清空，后台标签页的定时器很慢），last=false 还有下一段（先不触发 change）
  async function domType(el, text, { clear = true, delay = 0, human, pace, first = true, last = true } = {}) {
    if (first) await scrollIntoViewStable(el);
    el.focus({ preventScroll: true });
    if (clear && first) clearField(el);
    const paced = human && !delay && canAnimate();
    const chars = [...String(text)];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (paced) { const a = deepActive(); if (a !== el && !el.contains(a)) el.focus({ preventScroll: true }); }
      const ok = keyEv(el, 'keydown', ch);
      if (ok) keyEv(el, 'keypress', ch);
      if (ok) {
        if (el.isContentEditable) el.ownerDocument.execCommand('insertText', false, ch);
        else {
          setNativeValue(el, (el.value ?? '') + ch);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
        }
      }
      if (paced) {
        const hold = H.keyHold();
        await sleep(hold);
        keyEv(el, 'keyup', ch);
        if (i + 1 < chars.length || !last) await sleep(Math.max(0, H.keyGap(chars[i + 1], ch, pace) - hold));
      } else {
        keyEv(el, 'keyup', ch);
        if (delay) await sleep(delay);
      }
    }
    if (last) el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function parseCombo(combo) {
    const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
    const key = parts.pop() || '';
    const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    const isMac = /Mac/i.test(navigator.platform);
    for (const m of parts.map((p) => p.toLowerCase())) {
      if (m === 'control' || m === 'ctrl') mods.ctrlKey = true;
      else if (m === 'shift') mods.shiftKey = true;
      else if (m === 'alt' || m === 'option') mods.altKey = true;
      else if (m === 'meta' || m === 'cmd' || m === 'command') mods.metaKey = true;
      else if (m === 'mod') mods[isMac ? 'metaKey' : 'ctrlKey'] = true;
    }
    return { key: key === 'Space' ? ' ' : key, mods };
  }

  async function domPress(el, combo, { human } = {}) {
    const target = el || deepActive() || document.body;
    const { key, mods } = parseCombo(combo);
    const ok = keyEv(target, 'keydown', key, mods);
    if (ok && key.length === 1 && !mods.ctrlKey && !mods.metaKey) keyEv(target, 'keypress', key, mods);
    // 按住的时间放在提交表单之前：提交可能立刻跳转，之后的代码就来不及回复了
    if (human && canAnimate()) await sleep(H.keyHold());
    // 合成 Enter 不会触发表单隐式提交，这里补上
    if (ok && key === 'Enter' && target.tagName === 'INPUT' && target.form) {
      const btn = target.form.querySelector('[type=submit],button:not([type])');
      if (btn) btn.click(); else target.form.requestSubmit?.();
    }
    if (ok && (mods.ctrlKey || mods.metaKey) && key.toLowerCase() === 'a') selectContents(target);
    keyEv(target, 'keyup', key, mods);
  }

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    while (a && /^I?FRAME$/.test(a.tagName)) {
      try { a = a.contentDocument?.activeElement || a; } catch { break; }
      if (!a || !a.contentDocument) break;
    }
    return a;
  }

  function domSelect(el, value) {
    if (el.tagName !== 'SELECT') throw new Error(bbMsg('content.notSelect'));
    const v = L.norm(value);
    const opts = [...el.options];
    const o = opts.find((x) => L.norm(x.text) === v) || opts.find((x) => x.value === value) || opts.find((x) => L.norm(x.text).includes(v));
    if (!o) throw new Error(bbMsg('content.noOption', { value, options: opts.map((x) => x.text.trim()).slice(0, 10).join(' / ') }));
    el.focus({ preventScroll: true });
    setNativeValue(el, o.value);
    o.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return o.text.trim();
  }

  function domScroll(el, value) {
    const v = String(value ?? '').trim();
    const box = el || document.scrollingElement || document.documentElement;
    const isPage = !el;
    if (el && !v) { el.scrollIntoView({ block: 'center', behavior: 'instant' }); return; }
    if (v === 'top') { isPage ? window.scrollTo(0, 0) : (box.scrollTop = 0); return; }
    if (v === 'bottom') { isPage ? window.scrollTo(0, box.scrollHeight) : (box.scrollTop = box.scrollHeight); return; }
    const n = parseFloat(v);
    if (Number.isNaN(n)) throw new Error(bbMsg('content.badScroll', { value: v }));
    isPage ? window.scrollBy(0, n) : box.scrollBy(0, n);
  }

  // ---------- 读取 ----------
  function readProp(el, prop = 'text') {
    if (prop.startsWith('@')) return el.getAttribute(prop.slice(1));
    if (prop.startsWith('attr:')) return el.getAttribute(prop.slice(5));
    switch (prop) {
      case 'text': return L.elText(el);
      case 'innerText': return (el.innerText || '').trim();
      case 'html': return el.outerHTML;
      case 'inner': return el.innerHTML;
      case 'value': return el.value ?? el.getAttribute('value');
      case 'href': return el.href || el.getAttribute('href');
      case 'src': return el.currentSrc || el.src || el.getAttribute('src');
      case 'link': return el.href || el.currentSrc || el.src || el.closest('a')?.href || null;
      case 'checked': return !!el.checked;
      case 'selected': return el.tagName === 'SELECT' ? el.options[el.selectedIndex]?.text.trim() ?? null : null;
      case 'visible': return L.isVisible(el);
      case 'rect': { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }
      case 'table': return readTable(el);
      case 'loc': return L.suggest(el, { local: true }).best;
      default: {
        const a = el.getAttribute(prop);
        if (a != null) return a;
        const p = el[prop];
        return p == null || typeof p === 'object' || typeof p === 'function' ? null : p;
      }
    }
  }

  function readTable(el) {
    const table = el.tagName === 'TABLE' ? el : el.querySelector('table');
    if (!table) throw new Error(bbMsg('content.notTable'));
    const rows = [...table.rows].map((r) => [...r.cells].map((c) => L.norm(c.innerText)));
    if (!rows.length) return [];
    const hasHead = table.tHead?.rows.length || [...table.rows[0].cells].every((c) => c.tagName === 'TH');
    if (!hasHead) return rows;
    const head = rows[0].map((h, i) => h || `col${i + 1}`);
    return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
  }

  // 字段定义："子定位 | 属性"，子定位为空表示列表项自身；也可写 {loc, prop, all}
  // 指向列表项自身的常见写法（空、:scope、xpath:. 等）统一视为"列表项本身"
  const SELF_LOC = /^(?:\.|self|:scope|(?:css|c):\s*:scope|(?:xpath|x):\s*\.)$/i;
  function parseField(spec) {
    const f = parseFieldRaw(spec);
    if (SELF_LOC.test(f.loc.trim())) f.loc = '';
    return f;
  }

  function parseFieldRaw(spec) {
    // 对象写法：{loc, prop, all, match, group}；match 为正则（字符串），取第 group 个分组（默认有分组取 1，否则取整个匹配）
    if (spec && typeof spec === 'object') return { loc: spec.loc || '', prop: spec.prop || 'text', all: !!spec.all, match: spec.match ? new RegExp(spec.match) : null, group: spec.group };
    const s = String(spec);
    const i = s.lastIndexOf(' | ');
    if (i >= 0) return { loc: s.slice(0, i).trim(), prop: s.slice(i + 3).trim() || 'text' };
    if (s.startsWith('| ') || s.startsWith('|')) return { loc: '', prop: s.replace(/^\|\s*/, '') || 'text' };
    return { loc: s.trim(), prop: 'text' };
  }

  function scrape({ target, fields, limit = 0, index }) {
    let items = L.resolve(target);
    const vis = items.filter(L.isVisible);
    if (vis.length) items = vis;
    if (index) items = items.slice(index - 1);
    if (limit) items = items.slice(0, limit);
    const defs = fields && Object.keys(fields).length ? Object.entries(fields).map(([k, v]) => [k, parseField(v)]) : null;
    return items.map((item) => {
      if (!defs) return { text: L.elText(item), link: readProp(item, 'link') };
      const row = {};
      for (const [k, f] of defs) {
        const pick = (v) => {
          if (!f.match || v == null) return v;
          const m = String(v).match(f.match);
          return m ? (m[f.group ?? (m.length > 1 ? 1 : 0)] ?? null) : null;
        };
        try {
          if (!f.loc) { row[k] = pick(readProp(item, f.prop)); continue; }
          const found = L.resolve(f.loc, item);
          if (f.all) row[k] = found.map((e) => pick(readProp(e, f.prop)));
          else {
            const vf = found.filter(L.isVisible);
            const el = (vf.length ? vf : found)[0];
            row[k] = el ? pick(readProp(el, f.prop)) : null;
          }
        } catch (e) {
          row[k] = null;
        }
      }
      return row;
    });
  }

  // ---------- 页面内 UI：高亮框 / 拾取器（放进 closed shadow-root，不受页面样式影响） ----------
  let uiHost = null, uiRoot = null;
  function ui() {
    if (uiHost && uiHost.isConnected) return uiRoot;
    uiHost = document.createElement('bb-overlay');
    uiHost.setAttribute('data-bb-ui', '');
    uiHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    uiRoot = uiHost.attachShadow({ mode: 'closed' });
    uiRoot.innerHTML = `<style>
      .box{position:fixed;border:2px solid #2f6feb;background:rgba(47,111,235,.12);border-radius:3px;box-sizing:border-box;transition:all .05s}
      .box.err{border-color:#d1242f;background:rgba(209,36,47,.12)}
      .tag{position:fixed;font:12px/1.4 -apple-system,system-ui,sans-serif;background:#2f6feb;color:#fff;padding:1px 6px;border-radius:3px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis}
      .recbar{position:fixed;right:16px;bottom:16px;display:flex;align-items:center;gap:8px;pointer-events:auto;font:13px -apple-system,system-ui,sans-serif;background:#1f2328;color:#fff;padding:6px 8px 6px 12px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,.3)}
      .recbar i{width:9px;height:9px;border-radius:50%;background:#f85149;animation:bb 1.2s infinite}
      .recbar.paused i{background:#8b949e;animation:none}
      .recbar button{font:inherit;color:#fff;background:#3d444d;border:0;border-radius:5px;padding:3px 9px;cursor:pointer}
      .recbar button:hover{background:#59636e}
      @keyframes bb{50%{opacity:.3}}
      .bar{position:fixed;left:50%;top:10px;transform:translateX(-50%);font:13px -apple-system,system-ui,sans-serif;background:#1f2328;color:#fff;padding:6px 12px;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.25)}
    </style>`;
    (document.documentElement || document.body).appendChild(uiHost);
    return uiRoot;
  }

  function drawBox(el, label, cls = '') {
    const root = ui();
    const r = el.getBoundingClientRect();
    const off = frameOffset(el);
    const b = document.createElement('div');
    b.className = 'box ' + cls;
    Object.assign(b.style, { left: r.left + off.x + 'px', top: r.top + off.y + 'px', width: r.width + 'px', height: r.height + 'px' });
    root.appendChild(b);
    let t = null;
    if (label) {
      t = document.createElement('div');
      t.className = 'tag';
      t.textContent = label;
      Object.assign(t.style, { left: Math.max(0, r.left + off.x) + 'px', top: Math.max(0, r.top + off.y - 20) + 'px' });
      root.appendChild(t);
    }
    return () => { b.remove(); t?.remove(); };
  }

  function highlight({ target, ms = 2500, index }) {
    const all = L.resolve(target);
    const vis = all.filter(L.isVisible);
    const list = (vis.length ? vis : all).slice(0, 50);
    if (list[0]) list[0].scrollIntoView({ block: 'center', behavior: 'instant' });
    const removers = list.map((el, i) => drawBox(el, i === 0 || index === i + 1 ? `${i + 1}/${all.length} ${L.describe(el)}` : String(i + 1)));
    setTimeout(() => removers.forEach((f) => f()), ms);
    return { count: all.length, visible: vis.length, items: list.slice(0, 5).map(L.describe) };
  }

  function flash(el, ms = 600) {
    try { const rm = drawBox(el, '', ''); setTimeout(rm, ms); } catch { /* 忽略 */ }
  }

  // ---------- 拾取器 ----------
  let capturePrefix = '';
  function captureLocator(el) {
    if (!capturePrefix) return L.suggest(el);
    const { best, alts } = L.suggest(el, { local: true });
    return { best: capturePrefix + best, alts: alts.map((loc) => capturePrefix + loc) };
  }
  const picker = { on: false, hover: null, clear: null, bar: null };
  function pickerStart() {
    if (picker.on) return;
    if (rec.on) flushPending(); // 先记下正在输入的内容，保证顺序
    picker.on = true;
    if (isTop) {
      picker.bar = document.createElement('div');
      picker.bar.className = 'bar';
      picker.bar.textContent = strings.pickHint || '🎯 点击要选择的元素（Esc 取消）';
      ui().appendChild(picker.bar);
    }
    for (const t of ['mousemove', 'click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown']) window.addEventListener(t, onPickEvent, true);
  }
  function pickerStop() {
    if (!picker.on) return;
    picker.on = false;
    picker.clear?.();
    picker.bar?.remove();
    picker.bar = null;
    for (const t of ['mousemove', 'click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown']) window.removeEventListener(t, onPickEvent, true);
  }
  function onPickEvent(e) {
    if (e.type === 'keydown') {
      if (e.key === 'Escape') { e.preventDefault(); pickerStop(); send({ bbEvent: 'picked', cancel: true }); }
      return;
    }
    const el = e.composedPath()[0];
    if (!el || el.nodeType !== 1 || el === uiHost) return;
    if (e.type === 'mousemove') {
      if (el === picker.hover) return;
      picker.hover = el;
      picker.clear?.();
      picker.clear = drawBox(el, L.describe(el));
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (e.type !== 'click') return;
    const s = captureLocator(el);
    pickerStop();
    flash(el);
    send({ bbEvent: 'picked', loc: s.best, alts: s.alts, desc: L.describe(el), frame: frameHint(), fileInput: isFileControl(el) });
  }

  // ---------- 录制器 ----------
  const rec = { on: false, pending: null };
  // 录制条：在页面上看到正在录、录了几步，不用回面板就能暂停和停止（closed shadow-root，网页脚本点不到；只认真实点击）
  let recBar = null;
  function showRecBar({ n = 0, paused = false } = {}) {
    if (!isTop || !rec.on) return;
    if (!recBar?.isConnected || !uiHost?.isConnected) {
      recBar?.remove();
      recBar = document.createElement('div');
      recBar.className = 'recbar';
      recBar.append(document.createElement('i'), document.createElement('span'), document.createElement('button'), document.createElement('button'));
      const [pause, stop] = recBar.querySelectorAll('button');
      pause.addEventListener('click', (e) => { if (e.isTrusted) send({ bbEvent: 'recCtl', op: recBar.classList.contains('paused') ? 'resume' : 'pause' }); });
      stop.addEventListener('click', (e) => { if (e.isTrusted) send({ bbEvent: 'recCtl', op: 'stop' }); });
      stop.textContent = strings.recStop || '停止录制';
      ui().appendChild(recBar);
    }
    recBar.classList.toggle('paused', paused);
    recBar.querySelector('span').textContent = `${(paused ? strings.recPaused : strings.recOn) || ''} · ${n}`;
    recBar.querySelector('button').textContent = (paused ? strings.recResume : strings.recPause) || '';
  }

  const REC_EVENTS = ['click', 'dblclick', 'input', 'change', 'keydown', 'focusout'];
  function recStart() {
    if (rec.on) return;
    rec.on = true;
    for (const t of REC_EVENTS) window.addEventListener(t, onRecEvent, true);
  }
  function recStop() {
    if (!rec.on) return;
    flushPending();
    rec.on = false;
    recBar?.remove();
    recBar = null;
    for (const t of REC_EVENTS) window.removeEventListener(t, onRecEvent, true);
  }

  const CLICKABLE = 'a,button,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],input,select,textarea,label,summary';
  function liftTarget(el) {
    if (el.nodeType !== 1) el = el.parentElement;
    if (el instanceof SVGElement || el.ownerSVGElement) el = el.closest('svg')?.parentElement || el;
    return el.closest(CLICKABLE) || el;
  }

  function frameHint() {
    if (isTop || capturePrefix) return undefined;
    try { if (window.frameElement) return undefined; } catch { /* 跨域 */ }
    return location.origin + location.pathname;
  }

  function emitStep(step, el) {
    const frame = frameHint();
    if (frame) step.opts = { ...(step.opts || {}), frame };
    if (el) flash(el, 400);
    send({ bbEvent: 'rec', step });
  }

  function locOf(el) {
    const s = captureLocator(el);
    return { target: s.best, targets: s.alts.length ? s.alts : undefined };
  }

  function flushPending() {
    const p = rec.pending;
    rec.pending = null;
    if (!p || !p.el.isConnected) return;
    const el = p.el;
    const value = el.isContentEditable ? el.innerText : el.value;
    const step = { cmd: 'type', ...locOf(el), value };
    if (el.type === 'password') {
      step.value = '${password}';
      step.comment = strings.pwMasked || '密码已脱敏：运行前在流程变量里设置 password';
    }
    emitStep(step, el);
  }

  function onRecEvent(e) {
    const raw = e.composedPath()[0];
    const isFile = raw?.tagName === 'INPUT' && raw.type === 'file';
    // 点「上传」按钮或它的 label 时，网页再去点真正的文件框：记下来，选好文件后去掉多余的那次点击
    if (isFile && e.type === 'click') {
      if (Date.now() - (rec.lastClickAt || 0) < 500) rec.fileByClick = raw;
      return;
    }
    if (!e.isTrusted || picker.on) return; // 拾取元素时的点击不录
    if (!raw || raw === uiHost || raw.nodeType !== 1) return;
    switch (e.type) {
      case 'input': {
        const el = raw.isContentEditable ? raw.closest('[contenteditable]') || raw : raw;
        if (isTextField(el)) {
          if (rec.pending && rec.pending.el !== el) flushPending();
          rec.pending = { el };
        }
        break;
      }
      case 'focusout':
        if (rec.pending && (rec.pending.el === raw || rec.pending.el.contains(raw))) flushPending();
        break;
      case 'change':
        if (isFile) {
          flushPending();
          if (raw.files?.length) emitStep({ cmd: 'upload', ...locOf(raw), value: '${file}', comment: strings.fileMasked || '', dropClick: rec.fileByClick === raw });
          rec.fileByClick = null;
        } else if (raw.tagName === 'SELECT') {
          flushPending();
          emitStep({ cmd: 'select', ...locOf(raw), value: raw.options[raw.selectedIndex]?.text.trim() || raw.value }, raw);
        } else if (isTextField(raw)) flushPending();
        break;
      case 'keydown':
        if (e.key === 'Enter' && raw.tagName === 'INPUT') {
          flushPending();
          emitStep({ cmd: 'press', ...locOf(raw), value: 'Enter' });
        } else if (e.key === 'Escape') {
          flushPending();
          emitStep({ cmd: 'press', value: 'Escape' });
        }
        break;
      case 'click': {
        const el = liftTarget(raw);
        if (isTextField(el) || el.tagName === 'SELECT' || el.tagName === 'OPTION') return;
        // 点击 label 会再触发一次关联 input 的 click，跳过第二次
        if (el.tagName === 'INPUT' && rec.lastLabelFor === el && Date.now() - rec.lastLabelAt < 300) return;
        if (el.tagName === 'LABEL' && el.control) { rec.lastLabelFor = el.control; rec.lastLabelAt = Date.now(); }
        flushPending();
        rec.lastClickAt = Date.now();
        emitStep({ cmd: 'click', ...locOf(el) }, el);
        break;
      }
      case 'dblclick': {
        const el = liftTarget(raw);
        emitStep({ cmd: 'dblclick', ...locOf(el), replaceLast: 2 }, el);
        break;
      }
    }
  }

  // ---------- 等待状态 ----------
  function stateOf(args) {
    let el = null, count = 0;
    try { ({ el, count } = pick(args)); } catch (e) { return { error: e.message }; }
    return {
      attached: !!el, visible: !!el && L.isVisible(el), enabled: !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true',
      count, text: el ? L.elText(el).slice(0, 200) : null,
    };
  }

  // 父、子文档均可比较 WindowProxy 身份，不需要读取跨域文档，也不依赖 src 或 URL 唯一。
  const frameSlot = (parent, child) => Array.prototype.indexOf.call(parent.frames, child);
  function frameInfo() {
    const children = [];
    if (window.length) {
      for (const f of L.resolve('css:iframe, frame')) {
        if (!f.contentWindow || !L.isVisible(f)) continue;
        const slot = frameSlot(window, f.contentWindow);
        if (slot < 0) continue;
        const r = f.getBoundingClientRect();
        children.push({ slot, loc: L.suggestNoFrame(f), offscreen: r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth });
      }
    }
    return { slot: isTop ? -1 : frameSlot(parent, window), children };
  }

  function frameMatch({ target }) {
    const match = L.resolve(target, document, true);
    if (match.owner) return { slot: frameSlot(window, match.owner.contentWindow), target: match.target };
    return { count: match.length };
  }

  async function iframeRect({ slot, scroll }) {
    const f = L.resolve('css:iframe, frame').find((el) => el.contentWindow && el.contentWindow === window.frames[slot]);
    if (!f || !L.isVisible(f)) return { found: false };
    if (scroll) await scrollIntoViewStable(f);
    const r = f.getBoundingClientRect();
    return { found: true, x: r.left + f.clientLeft, y: r.top + f.clientTop };
  }

  // ---------- 网络挂钩数据（智能 / DOM 模式的 listen；挂钩脚本在页面环境，先于本脚本加载） ----------
  // 与挂钩（content/netHook.js）之间用私有事件名通信，不用 window.postMessage（页面的 message 监听看不到）；
  // 只有本标签页在监听时才联系挂钩。包体（字符串）由后台按类型解析。
  const NET_PKT = 'bb-net-pkt', NET_CTL = 'bb-net-ctl';
  const net = { buf: [], seen: new Set(), size: 0, cfg: null };
  const netCtl = (m) => { try { window.dispatchEvent(new CustomEvent(NET_CTL, { detail: JSON.stringify(m) })); } catch { /* 忽略 */ } };
  const netOk = (p, c) => !c || (urlMatch(c.pattern, p.url || '') && (!c.method || !p.method || c.method.includes(p.method))
    && (!c.types || c.types.includes(String(p.type || '').toLowerCase())));
  window.addEventListener(NET_PKT, (e) => {
    if (typeof e.detail !== 'string') return;
    let p;
    try { p = JSON.parse(e.detail); } catch { return; }
    if (p?.op === 'hello') { if (net.cfg) netCtl({ op: 'cfg', cfg: net.cfg }); return; }
    if (!p || !p.seq) return;
    const key = p.iid + ':' + p.seq;
    if (net.seen.has(key)) return;
    net.seen.add(key);
    if (net.seen.size > 5000) net.seen.delete(net.seen.values().next().value);
    if (net.cfg && !netOk(p, net.cfg)) return;
    net.buf.push({ p, n: e.detail.length });
    net.size += e.detail.length;
    while (net.buf.length > 500 || net.size > 32_000_000) net.size -= net.buf.shift().n;
  });
  // 页面加载后从后台得知本标签页是否在监听：在监听 → 把条件交给挂钩（挂钩随即补发缓冲的包）；否则让挂钩恢复原生函数
  const netLink = (cfg) => { net.cfg = cfg || null; netCtl(cfg ? { op: 'cfg', cfg } : { op: 'stop' }); };
  const urlMatch = (pat, url) => {
    if (!pat) return true;
    const m = String(pat).match(/^\/(.+)\/([dgimsuy]*)$/);
    return m ? new RegExp(m[1], m[2]).test(url) : url.includes(pat);
  };

  // ---------- 系统级输入：页面确认真实指针的位置（只认 isTrusted 的事件），以及输入法是否接走了按键 ----------
  let realPointer = null, composing = false;
  const pointerWins = new WeakSet(), imeWins = new WeakSet();
  function watchPointer(win, toFrame) {
    if (pointerWins.has(win)) return;
    pointerWins.add(win);
    win.addEventListener('mousemove', (e) => {
      if (!e.isTrusted) return;
      const o = toFrame();
      realPointer = { x: e.clientX + o.x, y: e.clientY + o.y, t: performance.now() };
    }, { capture: true, passive: true });
    // 路径穿过按钮后还可能移出网页。离开文档时废弃途中的位置，避免据此校准或按下。
    win.addEventListener('mouseout', (e) => {
      if (e.isTrusted && !e.relatedTarget) realPointer = null;
    }, { capture: true, passive: true });
  }
  function watchIme(win) {
    if (imeWins.has(win)) return;
    imeWins.add(win);
    win.addEventListener('compositionstart', (e) => { if (e.isTrusted) composing = true; }, true);
    win.addEventListener('compositionend', () => { composing = false; }, true);
  }

  // 系统级事件发出后没有回执（CDP 有）：页面处理完才能接着读状态，否则勾选之类的结果还没变
  let sawClicks = 0, sawKeyups = 0;
  const inputWins = new WeakSet();
  function watchInput(win) {
    if (inputWins.has(win)) return;
    inputWins.add(win);
    for (const type of ['click', 'auxclick', 'contextmenu']) win.addEventListener(type, (e) => { if (e.isTrusted) sawClicks++; }, true);
    win.addEventListener('keyup', (e) => { if (e.isTrusted) sawKeyups++; }, true);
  }

  // ---------- 消息路由 ----------
  const OPS = {
    ping: () => ({ top: isTop, url: location.href }),
    locate: async (a) => {
      const { el, count } = pick(a);
      if (!el) return { found: false, count };
      if (a.scroll) await scrollIntoViewStable(el);
      return { found: true, count, handle: putHandle(el), ...geom(el) };
    },
    state: (a) => stateOf(a),
    pointerWatch: (a) => {
      realPointer = null; // 只认这次移动之后收到的事件
      watchPointer(window, () => ({ x: 0, y: 0 }));
      const el = a.handle || a.target ? pick(a).el : null;
      if (el && el.ownerDocument !== document) watchPointer(el.ownerDocument.defaultView, () => frameOffset(el));
      return {};
    },
    // 等指针到 (x, y)。收到过事件、又停了一会儿还没到，就不会再变了，马上返回让后台校正
    pointerSeen: async ({ x, y, tol = 1.5, wait = 700 }) => {
      const t0 = performance.now();
      for (;;) {
        const s = realPointer, now = performance.now();
        if (s && Math.hypot(s.x - x, s.y - y) <= tol) return { hit: true, seen: s };
        if ((s && now - s.t > 150) || now - t0 > wait) return { hit: false, seen: s };
        await sleep(16);
      }
    },
    fieldState: () => ({ composing, pageFocus: document.hasFocus() }),
    inputArm: (a) => {
      // 不按原选择器另找替代元素，以免误点刚刚出现的新控件。
      if (a.verify && !canPress(handles.get(a.handle)?.deref())) return { ready: false };
      sawClicks = 0;
      sawKeyups = 0;
      watchInput(window);
      const el = a.handle || a.target ? pick(a).el : null;
      if (el && el.ownerDocument !== document) watchInput(el.ownerDocument.defaultView);
      return { ready: true };
    },
    inputSettled: async ({ clicks = 0, keys = 0, wait = 800 }) => {
      const t0 = performance.now();
      while ((sawClicks < clicks || sawKeyups < keys) && performance.now() - t0 < wait) await sleep(8);
      return { clicks: sawClicks, keys: sawKeyups };
    },
    act: async (a) => {
      const el = a.action === 'press' || (a.action === 'scroll' && !a.target && !a.handle) ? (a.target || a.handle ? need(a) : null) : need(a);
      const o = a.opts || {};
      switch (a.action) {
        case 'click': await domClick(el, { button: o.button, offset: o.offset, human: o.human, pace: o.pace, again: () => need(a) }); break;
        case 'dblclick': await domClick(el, { count: 2, offset: o.offset, human: o.human, pace: o.pace, again: () => need(a) }); break;
        case 'rightClick': await domClick(el, { button: 'right', offset: o.offset, human: o.human, pace: o.pace, again: () => need(a) }); break;
        case 'hover': {
          await scrollIntoViewStable(el);
          const moved = o.human && canAnimate();
          if (moved) await pointAt(el, o);
          if (!moved || !overEl || !el.contains(overEl)) domHover(el); // 被别的东西挡住时轨迹碰不到它
          break;
        }
        case 'type': {
          // 人是先点一下输入框再打字；分段发来时只有第一段点
          let box = el;
          if (o.human && o.first && canAnimate()) {
            await domClick(box, { human: true, pace: o.pace, again: () => need(a) });
            if (!box.isConnected) box = need(a);
          }
          await domType(box, a.value ?? '', { clear: o.clear !== false, delay: o.delay || 0, human: o.human, pace: o.pace, first: o.first !== false, last: o.last !== false });
          return { value: box.isContentEditable ? box.innerText : box.value };
        }
        case 'press': await domPress(el, a.value, o); break;
        case 'select':
          if (o.human && canAnimate()) await pointAt(el, o);
          return { selected: domSelect(el, a.value) };
        case 'scroll': domScroll(el, a.value); break;
        case 'focus': el.focus({ preventScroll: true }); break;
        case 'focusClear': {
          // CDP / 系统级输入前的准备：聚焦并选中已有内容，随后真实 Backspace 删除
          await scrollIntoViewStable(el);
          composing = false;
          watchIme(el.ownerDocument.defaultView);
          const page = { pageFocus: document.hasFocus(), secret: el.type === 'password' };
          if (o.keep) {
            el.focus({ preventScroll: true });
            if (el.isContentEditable) { const sel = el.ownerDocument.getSelection(); sel.selectAllChildren(el); sel.collapseToEnd(); }
            else try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* 部分类型不支持 */ }
            return { hadValue: false, ...page };
          }
          selectContents(el);
          const has = el.isContentEditable ? !!el.innerText.trim() : !!el.value;
          return { hadValue: has, focused: deepActive() === el || el.contains(deepActive()), ...page };
        }
        case 'blur': el.blur(); el.dispatchEvent(new Event('change', { bubbles: true })); break;
        case 'markUpload': {
          // 只在本扩展的隔离世界保留原始节点。CDP 按这个一次性标记找到正确文档的执行上下文。
          const token = 'bbUpload_' + crypto.getRandomValues(new Uint32Array(4)).join('_');
          const control = el.closest('label')?.control;
          globalThis[token] = control?.type === 'file' ? control : el;
          setTimeout(() => { delete globalThis[token]; }, 30000);
          return { token };
        }
        default: throw new Error(bbMsg('content.unknownAction', { action: a.action }));
      }
      return {};
    },
    read: (a) => {
      const prop = a.prop || 'text';
      if (prop === 'count') return { value: L.resolve(a.target).length };
      if (a.all) {
        let list = L.resolve(a.target);
        const vis = list.filter(L.isVisible);
        if (vis.length) list = vis;
        return { value: list.map((el) => readProp(el, prop)) };
      }
      const el = need(a);
      return { value: readProp(el, prop) };
    },
    scrape: (a) => ({ value: scrape(a) }),
    snapshot: (a) => ({ value: L.snapshot(a) }),
    pageText: (a) => ({ value: a.target ? L.elText(need(a)).slice(0, a.max || 20000) : (document.body?.innerText || '').slice(0, a.max || 20000), html: a.html ? (a.target ? need(a).outerHTML : document.documentElement.outerHTML).slice(0, a.max || 50000) : undefined }),
    suggest: (a) => { const el = a.ref ? L.getRef(a.ref) : need(a); return el ? L.suggest(el, { local: true }) : { best: null, alts: [] }; },
    highlight: (a) => highlight(a),
    pickStart: (m) => { capturePrefix = m.prefix || ''; setStrings(m.i18n); pickerStart(); return {}; },
    pickStop: () => { pickerStop(); return {}; },
    recStart: (m) => { capturePrefix = m.prefix || ''; setStrings(m.i18n); recStart(); showRecBar(m); return {}; },
    recInfo: (m) => { showRecBar(m); return {}; },
    recStop: () => { recStop(); return {}; },
    frameInfo, frameMatch, iframeRect, frameSlot: () => ({ slot: frameSlot(parent, window) }),
    // 取走匹配的包：不足 min 个时一个也不取（未取的包留在队列里）；max 为 0 不限
    netTake: ({ pattern, base, method, types, min = 1, max = 1 }) => {
      const idx = [];
      for (let i = 0; i < net.buf.length && (!max || idx.length < max); i++) {
        const p = net.buf[i].p;
        if (urlMatch(base, p.url || '') && urlMatch(pattern, p.url || '') && (!method || !p.method || method.includes(p.method))
          && (!types || types.includes(String(p.type || '').toLowerCase()))) idx.push(i);
      }
      if (idx.length < min) return { pkts: [], available: idx.length };
      const pkts = idx.map((i) => net.buf[i].p);
      for (let k = idx.length - 1; k >= 0; k--) net.size -= net.buf.splice(idx[k], 1)[0].n;
      return { pkts };
    },
    netClear: () => { net.buf.length = 0; net.size = 0; return {}; },
    netStart: ({ cfg }) => { net.buf.length = 0; net.size = 0; net.cfg = cfg; netCtl({ op: 'cfg', cfg, fresh: true }); return {}; },
    netStop: () => { net.buf.length = 0; net.size = 0; netLink(null); return {}; },
    info: () => ({ url: location.href, title: document.title, readyState: document.readyState, scrollY, scrollH: document.documentElement.scrollHeight, innerHeight, dpr: devicePixelRatio, screenX, screenY, outerW: outerWidth, outerH: outerHeight, innerW: innerWidth, innerH: innerHeight }),
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.bb) return;
    const fn = OPS[msg.bb];
    if (!fn) { sendResponse({ ok: false, error: bbMsg('content.unknownOp', { op: msg.bb }) }); return; }
    Promise.resolve().then(() => fn(msg)).then(
      (r) => sendResponse({ ok: true, ...r }),
      (e) => sendResponse({ ok: false, error: e?.message || String(e) }),
    );
    return true;
  });

  function send(m) {
    try { chrome.runtime.sendMessage(m).catch(() => {}); } catch { /* 扩展已重载 */ }
  }

  // 新页面加载时询问后台：是否处于录制/拾取状态（跨页面连续录制）
  try {
    chrome.runtime.sendMessage({ bbHello: true, top: isTop }).then((r) => {
      setStrings(r?.i18n);
      if (r?.prefix) capturePrefix = r.prefix;
      if (r?.recording) { recStart(); showRecBar(r.rec); }
      if (r?.picking) pickerStart();
      if (isTop && r?.net) netLink(r.net.cfg);
    }).catch(() => {});
  } catch { /* 忽略 */ }
})();

// 定位引擎（内容脚本隔离环境中运行）。
// 能力：#id / .cls / @属性 / text= / tag: / role: / css: / xpath: / 链式 >> / nth=，
// 自动穿透 open 与 closed shadow-root（chrome.dom.openOrClosedShadowRoot）以及同源 iframe。
(() => {
  if (globalThis.BBLocator) return;

  // 内容脚本没有语言包：错误写成 "§键§参数JSON"，由后台按当前语言翻译
  const bbMsg = (key, p) => '§' + key + (p ? '§' + JSON.stringify(p) : '');

  const norm = (s) => (s == null ? '' : String(s)).replace(/[\s ​　]+/g, ' ').trim();

  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    try { return chrome.dom?.openOrClosedShadowRoot?.(el) || null; } catch { return null; }
  }

  // root 可以是 Document / ShadowRoot / Element，返回 root 下所有可搜索的根（含嵌套 shadow-root）
  function collectRoots(root) {
    const roots = [root];
    const walk = (r) => {
      const tw = (r.ownerDocument || r).createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
      let n = tw.currentNode;
      if (n.nodeType !== 1) n = tw.nextNode();
      for (; n; n = tw.nextNode()) {
        const sr = shadowOf(n);
        if (sr) { roots.push(sr); walk(sr); }
      }
    };
    walk(root);
    return roots;
  }

  function allElements(root) {
    const out = [];
    for (const r of collectRoots(root)) {
      if (r.nodeType === 1) out.push(r);
      out.push(...r.querySelectorAll('*'));
    }
    return out;
  }

  // ---------- 解析 ----------
  function splitChain(loc) {
    return String(loc).split(/\s+>>\s+/).map((s) => s.trim()).filter(Boolean);
  }

  const SIMPLE_IDENT = /^[\p{L}\p{N}_-]+$/u;

  function parseSegment(s) {
    let m;
    if ((m = s.match(/^(?:css|c):([\s\S]+)$/i))) return { kind: 'css', css: m[1].trim() };
    if ((m = s.match(/^(?:xpath|x):([\s\S]+)$/i))) return { kind: 'xpath', xpath: m[1].trim() };
    if (/^\(?\.?\//.test(s)) return { kind: 'xpath', xpath: s };
    if ((m = s.match(/^nth=(-?\d+)$/))) return { kind: 'nth', n: parseInt(m[1], 10) };
    if (s === 'visible') return { kind: 'visible' };
    // 相对定位：parent / next / prev / child
    if ((m = s.match(/^(parent|next|prev|child)(?:=(\d+))?$/))) return { kind: 'rel', dir: m[1], n: m[2] ? parseInt(m[2], 10) : 1 };
    if (s === 'children') return { kind: 'rel', dir: 'children', n: 0 };
    if ((m = s.match(/^ref:(\S+)$/))) return { kind: 'ref', ref: m[1] };
    if ((m = s.match(/^xy:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)$/))) return { kind: 'xy', x: +m[1], y: +m[2] };
    if ((m = s.match(/^(?:text|tx)([=:^$])([\s\S]*)$/))) return cond(null, [{ name: 'text()', op: m[1], value: m[2] }]);
    if ((m = s.match(/^tag:([\w-]+|\*)([\s\S]*)$/i))) return { kind: 'cond', tag: m[1].toLowerCase(), ...parseConds(m[2]) };
    if ((m = s.match(/^role:([\w-]+)([\s\S]*)$/i))) return { kind: 'role', role: m[1].toLowerCase(), ...parseConds(m[2]) };
    if (s.startsWith('@')) return { kind: 'cond', tag: null, ...parseConds(s) };
    if ((m = s.match(/^#([=:^$]?)([\s\S]+)$/))) {
      if (m[1] || SIMPLE_IDENT.test(m[2])) return cond(null, [{ name: 'id', op: m[1] || '=', value: m[2] }]);
      if (isCss(s)) return { kind: 'css', css: s };
    }
    if ((m = s.match(/^\.([=:^$]?)([\s\S]+)$/))) {
      if (m[1]) return cond(null, [{ name: 'class', op: m[1], value: m[2] }]);
      if (SIMPLE_IDENT.test(m[2])) return cond(null, [{ name: 'class', op: '~', value: m[2] }]);
      if (isCss(s)) return { kind: 'css', css: s };
    }
    // 无前缀但明显是 CSS 写法（div.item、a > span、[data-id=1]）：先按 CSS 匹配，匹配不到再按文本包含
    if (looksLikeCss(s)) return { kind: 'auto', css: s, text: cond(null, [{ name: 'text()', op: ':', value: s }]) };
    return cond(null, [{ name: 'text()', op: ':', value: s }]);
  }

  function looksLikeCss(s) {
    if (!/^(?:[a-z*][\w-]*(?:[.#[:]|\s*[>+~]\s*|\s+[a-z.#[*])|\[[\w-]+)/i.test(s)) return false;
    return isCss(s);
  }

  function cond(tag, conds) { return { kind: 'cond', tag, conds, mode: 'and' }; }

  function isCss(s) {
    try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; }
  }

  // '@a=1' | '@@a=1@@b=2' | '@|a=1@|b=2' | '@!a=1' | 混合 '@@a=1@!b=2'
  function parseConds(str) {
    str = (str || '').trim();
    if (!str) return { conds: [], mode: 'and' };
    if (!str.startsWith('@')) throw new Error(bbMsg('loc.badCond', { cond: str }));
    if (!/^@[@|!]/.test(str) && !/@@|@\||@!/.test(str.slice(1))) {
      return { conds: [parseCond(str.slice(1), false)], mode: 'and' };
    }
    const conds = [];
    let mode = 'and';
    const re = /(@@|@\||@!|^@)/g;
    const marks = [];
    let m;
    while ((m = re.exec(str))) marks.push({ at: m.index, d: m[1] });
    marks.forEach((mk, i) => {
      const body = str.slice(mk.at + mk.d.length, i + 1 < marks.length ? marks[i + 1].at : str.length);
      if (!body) return;
      if (mk.d === '@|') mode = 'or';
      conds.push(parseCond(body, mk.d === '@!'));
    });
    return { conds, mode };
  }

  function parseCond(c, neg) {
    const m = c.match(/^(text\(\)|tag\(\)|[\w.\-]+?)(?:([=:^$])([\s\S]*))?$/);
    if (!m) throw new Error(bbMsg('loc.badCond', { cond: c }));
    return { name: m[1], op: m[2] || null, value: m[3] ?? null, neg };
  }

  // ---------- 匹配 ----------
  function elText(el) {
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) return norm(el.value);
    const t = el.innerText;
    return norm(t == null || (t === '' && !el.checkVisibility?.()) ? el.textContent : t);
  }

  function cmp(actual, op, expected, isText) {
    if (op == null) return actual != null;
    if (actual == null) return false;
    let a = String(actual), e = String(expected ?? '');
    if (isText) { a = norm(a); e = norm(e); }
    switch (op) {
      case '=': return a === e;
      case ':': return a.includes(e);
      case '^': return a.startsWith(e);
      case '$': return a.endsWith(e);
      case '~': return a.split(/\s+/).includes(e);
    }
    return false;
  }

  function matchCond(el, c, roleName) {
    let r;
    if (c.name === 'text()') r = cmp(elText(el), c.op, c.value, true);
    else if (c.name === 'tag()') r = cmp(el.tagName.toLowerCase(), c.op, c.value);
    else if (roleName && c.name === 'name') r = cmp(accName(el), c.op, c.value, true);
    else r = cmp(el.getAttribute(c.name), c.op, c.value, false);
    return c.neg ? !r : r;
  }

  function hasTextCond(p) { return p.conds.some((c) => c.name === 'text()' && !c.neg && c.op); }

  // 文本条件只保留最深层的匹配，避免把整个 body 也算进来
  function deepest(list) {
    const set = new Set(list);
    return list.filter((el) => {
      for (const other of set) if (other !== el && el.contains(other)) return false;
      return true;
    });
  }

  const IMPLICIT_ROLE = {
    button: 'button,input[type=button],input[type=submit],input[type=reset],input[type=image],summary',
    link: 'a[href],area[href]',
    textbox: 'input:not([type]),input[type=text],input[type=email],input[type=search],input[type=tel],input[type=url],input[type=password],input[type=number],textarea,[contenteditable=""],[contenteditable=true]',
    searchbox: 'input[type=search]',
    checkbox: 'input[type=checkbox]',
    radio: 'input[type=radio]',
    combobox: 'select',
    option: 'option',
    heading: 'h1,h2,h3,h4,h5,h6',
    img: 'img',
    list: 'ul,ol',
    listitem: 'li',
    table: 'table',
    row: 'tr',
    cell: 'td',
    navigation: 'nav',
    form: 'form',
    dialog: 'dialog',
    main: 'main',
  };

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0].toLowerCase();
    for (const [role, sel] of Object.entries(IMPLICIT_ROLE)) if (el.matches(sel)) return role;
    return null;
  }

  function accName(el) {
    const al = el.getAttribute('aria-label');
    if (al && norm(al)) return norm(al);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const root = el.getRootNode();
      const t = lb.split(/\s+/).map((id) => (root.getElementById?.(id) || document.getElementById(id))?.innerText || '').join(' ');
      if (norm(t)) return norm(t);
    }
    if (el.labels && el.labels.length) {
      const t = norm([...el.labels].map((l) => l.innerText).join(' '));
      if (t) return t;
    }
    if (el.tagName === 'IMG') return norm(el.alt);
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) return norm(el.value || el.type);
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return norm(el.getAttribute('placeholder') || el.getAttribute('title') || el.name || '');
    const t = elText(el);
    if (t) return t.slice(0, 200);
    return norm(el.getAttribute('title') || el.getAttribute('placeholder') || '');
  }

  function xpathAll(xp, ctx) {
    const doc = ctx.nodeType === 9 ? ctx : ctx.ownerDocument;
    if (ctx.nodeType === 1 && xp.startsWith('/')) xp = '.' + xp;
    const r = doc.evaluate(xp, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const out = [];
    for (let i = 0; i < r.snapshotLength; i++) {
      let n = r.snapshotItem(i);
      if (n.nodeType !== 1) n = n.parentElement;
      if (n) out.push(n);
    }
    return [...new Set(out)];
  }

  function matchSegment(p, scope) {
    switch (p.kind) {
      case 'auto': {
        const r = matchSegment({ kind: 'css', css: p.css }, scope);
        return r.length ? r : matchSegment(p.text, scope);
      }
      case 'css': {
        const out = [];
        for (const r of collectRoots(scope)) {
          if (r.nodeType === 1 && r !== scope && r.matches(p.css)) out.push(r);
          out.push(...r.querySelectorAll(p.css));
        }
        return out;
      }
      case 'xpath': return xpathAll(p.xpath, scope);
      case 'ref': {
        const el = refs.get(p.ref)?.deref();
        return el && el.isConnected ? [el] : [];
      }
      case 'xy': {
        const el = deepFromPoint(p.x, p.y);
        return el ? [el] : [];
      }
      case 'role': {
        const named = p.conds.length > 0;
        let list = allElements(scope).filter((el) => el !== scope && roleOf(el) === p.role);
        if (named) list = list.filter((el) => (p.mode === 'or' ? p.conds.some((c) => matchCond(el, c, true)) : p.conds.every((c) => matchCond(el, c, true))));
        return list;
      }
      case 'cond': {
        let list = allElements(scope).filter((el) => el !== scope);
        if (p.tag && p.tag !== '*') list = list.filter((el) => el.tagName.toLowerCase() === p.tag);
        if (!p.conds.length) return list;
        // 文本条件先用 textContent 粗筛，减少 innerText 的布局开销
        const tc = p.mode === 'and' && p.conds.find((c) => c.name === 'text()' && !c.neg && c.op && c.value);
        if (tc) {
          const needle = norm(tc.value);
          list = list.filter((el) => norm(el.textContent).includes(needle) || (el.tagName === 'INPUT' && norm(el.value).includes(needle)));
        }
        list = list.filter((el) => (p.mode === 'or' ? p.conds.some((c) => matchCond(el, c)) : p.conds.every((c) => matchCond(el, c))));
        if (hasTextCond(p)) list = deepest(list);
        return list;
      }
    }
    return [];
  }

  function resolve(loc, root, stopAtFrame = false) {
    const segs = splitChain(loc);
    if (!segs.length) throw new Error(bbMsg('loc.empty'));
    let cur = null;
    for (const [i, seg] of segs.entries()) {
      const p = parseSegment(seg);
      if (p.kind === 'nth') {
        const list = preferVisible(cur || []);
        const i = p.n > 0 ? p.n - 1 : list.length + p.n;
        cur = list[i] ? [list[i]] : [];
        continue;
      }
      if (p.kind === 'visible') { cur = (cur || []).filter(isVisible); continue; }
      if (p.kind === 'rel') {
        // 在某个元素内解析时（如 scrape 的字段），可以直接以相对定位开头：next >> css:.score
        if (!cur && root && root.nodeType === 1) cur = [root];
        if (!cur) throw new Error(bbMsg('loc.relFirst', { dir: p.dir }));
        cur = [...new Set(cur.flatMap((el) => relative(el, p)))];
        continue;
      }
      const scopes = cur || [root || document];
      // 后台可以按实际子文档投递后续定位，跨域时无需在父页面读取 contentDocument。
      if (stopAtFrame && scopes.length === 1 && /^I?FRAME$/.test(scopes[0].tagName)) {
        return { owner: scopes[0], target: segs.slice(i).join(' >> ') };
      }
      const next = [];
      for (let s of scopes) {
        if (s.nodeType === 1 && /^I?FRAME$/.test(s.tagName)) {
          let d = null;
          try { d = s.contentDocument; } catch { /* 跨域 */ }
          if (!d) throw new Error(bbMsg('loc.crossFrame'));
          s = d;
        }
        next.push(...matchSegment(p, s));
      }
      cur = [...new Set(next)];
    }
    return cur;
  }

  function relative(el, { dir, n }) {
    if (dir === 'children') return [...el.children];
    if (dir === 'child') return el.children[n - 1] ? [el.children[n - 1]] : [];
    let cur = el;
    for (let i = 0; i < n && cur; i++) {
      if (dir === 'parent') cur = cur.parentElement || cur.parentNode?.host || null; // 越过 shadow-root 边界
      else if (dir === 'next') cur = cur.nextElementSibling;
      else cur = cur.previousElementSibling;
    }
    return cur ? [cur] : [];
  }

  function preferVisible(list) {
    const vis = list.filter(isVisible);
    return vis.length ? vis : list;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // index 从 1 开始，负数从末尾倒数；默认优先可见元素
  function query(loc, { index = 1, visible = true, root } = {}) {
    const all = resolve(loc, root);
    const list = visible ? preferVisible(all) : all;
    const i = index > 0 ? index - 1 : list.length + index;
    return { el: list[i] || null, count: all.length };
  }

  function deepFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 20; i++) {
      const sr = shadowOf(el);
      if (!sr || !sr.elementFromPoint) break;
      const inner = sr.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // ---------- 生成定位（录制 / 拾取 / AI 快照） ----------
  const STABLE_ID = (id) => id && id.length < 40 && !/\d{4,}|^[:\d]|[a-f0-9]{8,}|^(ember|react|vue|ng|mui|radix|headlessui)[-_:]|:r[0-9a-z]+:/i.test(id);
  const STABLE_CLASS = (c) => c.length < 30 && !/^(css|sc|jsx|emotion|svelte|tw)-|[_-][a-zA-Z0-9]{5,}$|\d{3,}|^(is-|has-)?(active|hover|focus|focused|selected|open|show|visible|disabled|checked|current)$/i.test(c);
  const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy', 'data-e2e', 'data-automation-id'];

  function isUnique(loc, el) {
    try {
      const r = resolve(loc, el.ownerDocument);
      return r.length === 1 && (r[0] === el || el.contains(r[0]));
    } catch { return false; }
  }

  function attrLoc(name, v) {
    return `@${name}=${v}`;
  }

  function candidates(el) {
    const c = [];
    const tag = el.tagName.toLowerCase();
    if (el.id && STABLE_ID(el.id)) c.push(SIMPLE_IDENT.test(el.id) ? '#' + el.id : attrLoc('id', el.id));
    for (const a of TEST_ATTRS) if (el.hasAttribute(a)) c.push(attrLoc(a, el.getAttribute(a)));
    if (/^(input|textarea|select|button)$/.test(tag)) {
      for (const a of ['name', 'placeholder', 'aria-label']) {
        const v = el.getAttribute(a);
        if (v && v.length < 60) c.push(`tag:${tag}@${a}=${v}`);
      }
    }
    const t = elText(el);
    if (t && t.length <= 30 && !/[\n\r]/.test(el.innerText || '')) {
      c.push('text=' + t);
      c.push(`tag:${tag}@text()=${t}`);
    }
    for (const a of ['aria-label', 'title', 'alt']) {
      const v = el.getAttribute(a);
      if (v && v.length < 60) c.push(attrLoc(a, v));
    }
    if (tag === 'a') {
      const h = el.getAttribute('href');
      if (h && h.length < 100 && !/^javascript:|^#$/.test(h)) c.push(`tag:a@href=${h}`);
    }
    return c;
  }

  function cssPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      let sel = cur.tagName.toLowerCase();
      if (cur.id && STABLE_ID(cur.id) && SIMPLE_IDENT.test(cur.id)) {
        parts.unshift('#' + CSS.escape(cur.id));
        const cand = parts.join(' > ');
        if (isUnique('css:' + cand, el)) return cand;
        cur = cur.parentElement;
        continue;
      }
      const cls = [...cur.classList].filter(STABLE_CLASS).slice(0, 2);
      if (cls.length) sel += cls.map((x) => '.' + CSS.escape(x)).join('');
      const parent = cur.parentNode;
      if (parent && parent.children) {
        const same = [...parent.children].filter((x) => x.tagName === cur.tagName);
        if (same.length > 1) sel += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(sel);
      const cand = parts.join(' > ');
      if (isUnique('css:' + cand, el)) return cand;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  // 返回 { best, alts }，已带上同源 iframe 前缀链
  function suggest(el, { max = 5, local = false } = {}) {
    const uniq = [];
    for (const c of candidates(el)) {
      if (uniq.length >= max) break;
      if (!uniq.includes(c) && isUnique(c, el)) uniq.push(c);
    }
    const css = 'css:' + cssPath(el);
    if (!uniq.includes(css)) uniq.push(css);
    const prefix = local ? '' : framePrefix(el);
    const list = uniq.map((x) => prefix + x);
    return { best: list[0], alts: list.slice(1) };
  }

  function framePrefix(el) {
    let prefix = '';
    let win = el.ownerDocument.defaultView;
    while (win && win !== win.top) {
      let fe = null;
      try { fe = win.frameElement; } catch { /* 跨域 */ }
      if (!fe) break;
      const s = suggestNoFrame(fe);
      prefix = s + ' >> ' + prefix;
      win = fe.ownerDocument.defaultView;
    }
    return prefix;
  }

  function suggestNoFrame(el) {
    for (const c of candidates(el)) if (isUnique(c, el)) return c;
    return 'css:' + cssPath(el);
  }

  function describe(el) {
    if (!el) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const t = elText(el).slice(0, 30);
    if (t) s += ` "${t}"`;
    return s;
  }

  // ---------- AI 快照 ----------
  let refs = new Map();
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';

  function snapshot({ maxItems = 250, maxText = 4000, budgetMs = 1500, refBase = 0 } = {}) {
    refs = new Map();
    const t0 = performance.now();
    const items = [];
    let n = refBase;
    const vw = innerWidth, vh = innerHeight;
    for (const el of allElements(document)) {
      if (items.length >= maxItems) break;
      if (!el.matches(INTERACTIVE) || !isVisible(el)) continue;
      if (el.tagName === 'LABEL' && el.control && (el.control.type !== 'file' || isVisible(el.control))) continue;
      const ref = String(++n);
      refs.set(ref, new WeakRef(el));
      const r = el.getBoundingClientRect();
      const item = { ref, tag: el.tagName.toLowerCase(), role: roleOf(el) || undefined, name: accName(el).slice(0, 80) };
      if (el.type && el.tagName === 'INPUT') item.type = el.type;
      if (el.tagName === 'LABEL' && el.control?.type === 'file') item.type = 'file';
      if (el.placeholder) item.placeholder = el.placeholder.slice(0, 60);
      if (/^(INPUT|TEXTAREA)$/.test(el.tagName) && el.value && !/^(password|file)$/.test(el.type)) item.value = el.value.slice(0, 60);
      if (el.tagName === 'SELECT') item.options = [...el.options].slice(0, 15).map((o) => o.text.trim());
      if ('checked' in el && /^(checkbox|radio)$/.test(el.type)) item.checked = el.checked;
      if (el.disabled) item.disabled = true;
      if (el.tagName === 'A') item.href = (el.getAttribute('href') || '').slice(0, 80);
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) item.offscreen = true;
      // 预算内为元素生成稳定定位，超时后剩余元素只给 ref
      if (performance.now() - t0 < budgetMs) item.loc = suggest(el, { max: 1, local: true }).best;
      items.push(item);
    }
    return {
      url: location.href,
      title: document.title,
      viewport: { w: vw, h: vh, scrollY: Math.round(scrollY), scrollH: document.documentElement.scrollHeight },
      items,
      text: pageText(maxText),
    };
  }

  function pageText(max) {
    const out = [];
    let len = 0;
    const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(t) {
        const p = t.parentElement;
        if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        return norm(t.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let lastParent = null;
    for (let t = tw.nextNode(); t && len < max; t = tw.nextNode()) {
      const p = t.parentElement;
      if (!isVisible(p)) continue;
      const s = norm(t.data);
      const h = /^H[1-6]$/.test(p.tagName) ? '#'.repeat(+p.tagName[1]) + ' ' : '';
      const line = (h ? '\n' + h : p === lastParent ? '' : '\n') + s;
      out.push(line);
      len += line.length;
      lastParent = p;
    }
    return out.join(' ').replace(/\n\s+/g, '\n').trim().slice(0, max);
  }

  globalThis.BBLocator = {
    norm, resolve, query, isVisible, suggest, suggestNoFrame, describe, snapshot, accName, roleOf, elText,
    deepFromPoint, parseSegment, splitChain, collectRoots, shadowOf,
    getRef: (r) => refs.get(String(r))?.deref() || null,
  };
})();

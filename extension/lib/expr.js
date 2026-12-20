// 安全表达式引擎：MV3 扩展禁止 eval/new Function，且流程条件不应能执行任意代码。
// 支持：字面量、变量、成员访问、白名单函数/方法、算术、比较、逻辑、三元、数组字面量。
//   count < 10 && title.includes('结果')      len(items) > 0      $url ?? ''
import { parseCSV } from './util.js';
import { $t } from '../i18n/i18n.js';

const FUNCS = {
  csv: (s) => parseCSV(s),
  encode: (s) => encodeURIComponent(String(s ?? '')),
  decode: (s) => decodeURIComponent(String(s ?? '')),
  // 社交 / 电商数字："92.4M" "1.2K" "3B" "1.2万" "3亿"（繁体 萬 / 億 同样支持）"12,345" "1,234 ratings" → 整数
  count: (s) => {
    if (typeof s === 'number') return s;
    const m = String(s ?? '').replace(/,/g, '').match(/(-?\d+(?:\.\d+)?)\s*([kKmMbBwW万亿萬億千百]?)/);
    if (!m) return null;
    const k = { k: 1e3, K: 1e3, m: 1e6, M: 1e6, b: 1e9, B: 1e9, w: 1e4, W: 1e4, 万: 1e4, 亿: 1e8, 萬: 1e4, 億: 1e8, 千: 1e3, 百: 1e2 }[m[2]] || 1;
    return Math.round(parseFloat(m[1]) * k);
  },
  len: (x) => (x == null ? 0 : Array.isArray(x) ? x.length : typeof x === 'object' ? Object.keys(x).length : String(x).length),
  int: (x) => parseInt(x, 10),
  float: (x) => parseFloat(x),
  num: (x) => Number(String(x ?? '').replace(/[^\d.\-]/g, '')),
  str: (x) => (x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x)),
  trim: (x) => String(x ?? '').trim(),
  lower: (x) => String(x ?? '').toLowerCase(),
  upper: (x) => String(x ?? '').toUpperCase(),
  contains: (a, b) => (Array.isArray(a) ? a.includes(b) : String(a ?? '').includes(String(b))),
  match: (s, re, group = 0) => {
    const m = String(s ?? '').match(toRegExp(re));
    return m ? (m[group] ?? null) : null;
  },
  test: (s, re) => toRegExp(re).test(String(s ?? '')),
  replace: (s, re, rep) => String(s ?? '').replace(toRegExp(re, 'g'), rep ?? ''),
  split: (s, sep) => String(s ?? '').split(sep ?? ','),
  join: (a, sep) => (Array.isArray(a) ? a.join(sep ?? ',') : String(a ?? '')),
  keys: (o) => Object.keys(o || {}),
  json: (o) => JSON.stringify(o),
  parseJson: (s) => { try { return JSON.parse(s); } catch { return null; } },
  round: (x, d = 0) => { const p = 10 ** d; return Math.round(Number(x) * p) / p; },
  min: (...a) => Math.min(...a.flat()),
  max: (...a) => Math.max(...a.flat()),
  abs: (x) => Math.abs(x),
  random: (a = 0, b = 1) => a + Math.random() * (b - a),
  randInt: (a, b) => Math.floor(a + Math.random() * (b - a + 1)),
  now: () => Date.now(),
  date: (fmt = 'YYYY-MM-DD HH:mm:ss', t) => formatDate(t == null ? new Date() : new Date(t), fmt),
  isEmpty: (x) => x == null || x === '' || (Array.isArray(x) && !x.length) || (typeof x === 'object' && !Object.keys(x).length),
  first: (a) => (Array.isArray(a) ? a[0] : a),
  last: (a) => (Array.isArray(a) ? a[a.length - 1] : a),
  pluck: (a, k) => (Array.isArray(a) ? a.map((o) => o?.[k]) : []),
  unique: (a) => (Array.isArray(a) ? [...new Set(a.map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)))].map((x) => { try { return typeof x === 'string' && /^[[{]/.test(x) ? JSON.parse(x) : x; } catch { return x; } }) : a),
  concat: (...a) => [].concat(...a.map((x) => (x == null ? [] : x))),
  slice: (a, s, e) => (a == null ? a : a.slice(s, e)),
};

const SAFE_METHODS = new Set([
  'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'slice', 'substring', 'toLowerCase',
  'toUpperCase', 'trim', 'split', 'replace', 'replaceAll', 'join', 'at', 'concat', 'toFixed', 'padStart', 'padEnd', 'repeat',
]);
const BLOCKED_PROPS = new Set(['__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__']);

function toRegExp(re, extra = '') {
  if (re instanceof RegExp) return re;
  const s = String(re);
  const m = s.match(/^\/([\s\S]*)\/([dgimsuy]*)$/);
  if (m) return new RegExp(m[1], [...new Set((m[2] + extra).split(''))].join(''));
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), extra);
}

function formatDate(d, fmt) {
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return fmt
    .replace('YYYY', d.getFullYear()).replace('MM', p(d.getMonth() + 1)).replace('DD', p(d.getDate()))
    .replace('HH', p(d.getHours())).replace('mm', p(d.getMinutes())).replace('ss', p(d.getSeconds()));
}

// ---------- 词法 ----------
const PUNCT = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '(', ')', '[', ']', ',', '.', '{', '}'];

function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1]))) {
      const m = src.slice(i).match(/^(\d+\.?\d*(e[+-]?\d+)?|\.\d+)/i);
      toks.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1, s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') { const n = src[j + 1]; s += n === 'n' ? '\n' : n === 't' ? '\t' : n; j += 2; }
        else s += src[j++];
      }
      if (j >= src.length) throw new Error($t('expr.unclosedString'));
      toks.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (/[\p{L}_$]/u.test(c)) {
      const m = src.slice(i).match(/^[\p{L}\p{N}_$]+/u);
      toks.push({ t: 'id', v: m[0] }); i += m[0].length; continue;
    }
    if (c === '/' && regexAllowed(toks)) {
      const m = src.slice(i).match(/^\/((?:\\.|[^/\\\n])+)\/([gimsuy]*)/);
      if (m) { toks.push({ t: 're', v: new RegExp(m[1], m[2]) }); i += m[0].length; continue; }
    }
    const p = PUNCT.find((x) => src.startsWith(x, i));
    if (!p) throw new Error($t('expr.badChar', { c }));
    toks.push({ t: 'p', v: p }); i += p.length;
  }
  return toks;
}

function regexAllowed(toks) {
  const last = toks[toks.length - 1];
  return !last || (last.t === 'p' && !/^[)\]}]$/.test(last.v));
}

// ---------- 语法（Pratt） ----------
const BINARY = {
  '??': 2, '||': 3, '&&': 4, '==': 5, '!=': 5, '===': 5, '!==': 5,
  '<': 6, '<=': 6, '>': 6, '>=': 6, '+': 7, '-': 7, '*': 8, '/': 8, '%': 8,
};

function parse(src) {
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos];
  const next = () => toks[pos++];
  const eat = (v) => {
    const t = next();
    if (!t || t.v !== v) throw new Error($t('expr.expected', { want: v, got: t ? `"${t.v}"` : $t('expr.end') }));
  };

  function expr(minPrec = 0) {
    let left = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'p') break;
      if (t.v === '?' && minPrec <= 1) {
        next();
        const a = expr(0); eat(':'); const b = expr(1);
        left = { k: 'cond', c: left, a, b };
        continue;
      }
      const prec = BINARY[t.v];
      if (prec == null || prec < minPrec) break;
      next();
      left = { k: 'bin', op: t.v, l: left, r: expr(prec + 1) };
    }
    return left;
  }

  function unary() {
    const t = peek();
    if (t && t.t === 'p' && (t.v === '!' || t.v === '-' || t.v === '+')) {
      next();
      return { k: 'un', op: t.v, x: unary() };
    }
    return postfix(primary());
  }

  function postfix(node) {
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'p') return node;
      if (t.v === '.' || t.v === '?.') {
        next();
        const id = next();
        if (!id || id.t !== 'id') throw new Error($t('expr.badMember'));
        node = { k: 'mem', o: node, p: { k: 'lit', v: id.v }, opt: t.v === '?.' };
      } else if (t.v === '[') {
        next(); const p = expr(0); eat(']');
        node = { k: 'mem', o: node, p };
      } else if (t.v === '(') {
        next();
        const args = [];
        if (peek()?.v !== ')') { do { args.push(expr(0)); } while (peek()?.v === ',' && next()); }
        eat(')');
        node = { k: 'call', f: node, args };
      } else return node;
    }
  }

  function primary() {
    const t = next();
    if (!t) throw new Error($t('expr.incomplete'));
    if (t.t === 'num' || t.t === 'str' || t.t === 're') return { k: 'lit', v: t.v };
    if (t.t === 'id') {
      if (t.v === 'true') return { k: 'lit', v: true };
      if (t.v === 'false') return { k: 'lit', v: false };
      if (t.v === 'null') return { k: 'lit', v: null };
      if (t.v === 'undefined') return { k: 'lit', v: undefined };
      return { k: 'var', n: t.v };
    }
    if (t.v === '(') { const e = expr(0); eat(')'); return e; }
    if (t.v === '[') {
      const items = [];
      if (peek()?.v !== ']') { do { items.push(expr(0)); } while (peek()?.v === ',' && next()); }
      eat(']');
      return { k: 'arr', items };
    }
    if (t.v === '{') {
      const props = [];
      if (peek()?.v !== '}') {
        do {
          const key = next();
          if (!key || (key.t !== 'id' && key.t !== 'str')) throw new Error($t('expr.badKey'));
          eat(':');
          props.push([key.v, expr(0)]);
        } while (peek()?.v === ',' && next());
      }
      eat('}');
      return { k: 'obj', props };
    }
    throw new Error($t('expr.unexpected', { tok: t.v }));
  }

  const ast = expr(0);
  if (pos < toks.length) throw new Error($t('expr.extra', { tok: toks[pos].v }));
  return ast;
}

function getMember(o, p) {
  if (o == null) return undefined;
  if (typeof p === 'string' && BLOCKED_PROPS.has(p)) throw new Error($t('expr.forbiddenProp', { prop: p }));
  if (p === 'length' && (typeof o === 'string' || Array.isArray(o))) return o.length;
  if (typeof o === 'object' || typeof o === 'string') return Object.prototype.hasOwnProperty.call(Object(o), p) ? o[p] : undefined;
  return undefined;
}

function ev(n, scope) {
  switch (n.k) {
    case 'lit': return n.v;
    case 'var': return n.n in FUNCS && !(n.n in scope) ? FUNCS[n.n] : scope[n.n];
    case 'arr': return n.items.map((x) => ev(x, scope));
    case 'obj': return Object.fromEntries(n.props.map(([k, v]) => [k, ev(v, scope)]));
    case 'un': {
      const x = ev(n.x, scope);
      return n.op === '!' ? !x : n.op === '-' ? -x : +x;
    }
    case 'cond': return ev(n.c, scope) ? ev(n.a, scope) : ev(n.b, scope);
    case 'mem': {
      const o = ev(n.o, scope);
      if (o == null && n.opt) return undefined;
      return getMember(o, ev(n.p, scope));
    }
    case 'call': {
      const args = n.args.map((a) => ev(a, scope));
      if (n.f.k === 'var') {
        const f = FUNCS[n.f.n];
        if (!f) throw new Error($t('expr.unknownFn', { fn: n.f.n }));
        return f(...args);
      }
      if (n.f.k === 'mem') {
        const recv = ev(n.f.o, scope);
        const name = ev(n.f.p, scope);
        if (!SAFE_METHODS.has(name)) throw new Error($t('expr.methodNotAllowed', { name }));
        if (recv == null) return undefined;
        if (!(typeof recv === 'string' || typeof recv === 'number' || Array.isArray(recv))) throw new Error($t('expr.methodTarget', { name }));
        const fn = Object(recv)[name];
        if (typeof fn !== 'function') throw new Error($t('expr.notMethod', { name }));
        return fn.apply(recv, args.map((a) => (typeof a === 'function' ? undefined : a)));
      }
      throw new Error($t('expr.badCall'));
    }
    case 'bin': {
      if (n.op === '&&') return ev(n.l, scope) && ev(n.r, scope);
      if (n.op === '||') return ev(n.l, scope) || ev(n.r, scope);
      if (n.op === '??') return ev(n.l, scope) ?? ev(n.r, scope);
      const l = ev(n.l, scope), r = ev(n.r, scope);
      switch (n.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return l / r;
        case '%': return l % r;
        // 流程里的值多来自页面文本，== 采用宽松比较更符合直觉
        case '==': return l == r; // eslint-disable-line eqeqeq
        case '!=': return l != r; // eslint-disable-line eqeqeq
        case '===': return l === r;
        case '!==': return l !== r;
        case '<': return l < r;
        case '<=': return l <= r;
        case '>': return l > r;
        case '>=': return l >= r;
      }
    }
  }
  throw new Error($t('expr.cannotEval'));
}

const cache = new Map();
export function evaluate(src, scope = {}) {
  let ast = cache.get(src);
  if (!ast) {
    ast = parse(src);
    if (cache.size > 500) cache.clear();
    cache.set(src, ast);
  }
  return ev(ast, scope);
}

// 模板插值：整串恰为 ${expr} 时保留原始类型，否则拼成字符串。\${ 表示字面量。
export function interpolate(v, scope) {
  if (typeof v !== 'string' || !v.includes('${')) return v;
  const whole = v.match(/^\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}$/);
  if (whole) return evaluate(whole[1], scope);
  return v.replace(/\\?\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, (m, e) => {
    if (m.startsWith('\\')) return m.slice(1);
    const x = evaluate(e, scope);
    return x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x);
  });
}

// 模板里引用了、却从没赋值的变量（只看 ${名称} 这种单个变量；$ 开头的内置变量、函数名、表达式不算）。
// 例如录制时记成 ${password} 的密码：运行时没给值就报错，而不是悄悄输入空字符串
const LITERALS = new Set(['true', 'false', 'null', 'undefined']);
export function missingVars(v, scope) {
  if (typeof v !== 'string' || !v.includes('${')) return [];
  const out = [];
  for (const [, esc, name] of v.matchAll(/(\\?)\$\{\s*([\p{L}_][\p{L}\p{N}_]*)\s*\}/gu)) {
    if (!esc && !(name in scope) && !(name in FUNCS) && !LITERALS.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

// 深度插值 opts 对象里的字符串
export function interpolateDeep(o, scope) {
  if (typeof o === 'string') return interpolate(o, scope);
  if (Array.isArray(o)) return o.map((x) => interpolateDeep(x, scope));
  if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, interpolateDeep(v, scope)]));
  return o;
}

// set / assert 的值：以 = 开头视为表达式，否则做模板插值
export function valueOf(v, scope) {
  if (typeof v === 'string' && v.startsWith('=')) return evaluate(v.slice(1), scope);
  return interpolate(v, scope);
}

export const EXPR_FUNCS = Object.keys(FUNCS);

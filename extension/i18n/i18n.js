// 多语言：语言包为 i18n/<语言代码>.json（嵌套对象，{name} 为占位符），简体中文是源语言。
//   await initI18n(settings.lang)        'auto' 跟随浏览器界面语言
//   t('panel.run')、t('run.stepFailed', { n: 3, err })
// 缺少的条目依次回退：所选语言 → 该语言的 fallback（默认英文）→ 简体中文。
// 本模块不在顶层访问 chrome.*，bridge（Node）引用 dsl.js 时也能导入。
import source from './zh-CN.json' with { type: 'json' };
import LANGUAGES from './languages.json' with { type: 'json' };

export { LANGUAGES };
export const SOURCE_LANG = 'zh-CN';

function flatten(obj, pre = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = pre ? pre + '.' + k : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

const dicts = new Map([[SOURCE_LANG, flatten(source)]]);
let current = SOURCE_LANG;
let chain = [dicts.get(SOURCE_LANG)];

function browserLang() {
  try { return globalThis.chrome?.i18n?.getUILanguage?.() || globalThis.navigator?.language || ''; } catch { return ''; }
}

// 'auto' / 不支持的语言 → 最接近的已支持语言；都不匹配时用英文
export function resolveLang(pref, uiLang = browserLang()) {
  const codes = LANGUAGES.map((l) => l.code);
  if (pref && pref !== 'auto' && codes.includes(pref)) return pref;
  const want = String(uiLang || '').replace('_', '-');
  if (codes.includes(want)) return want;
  const lower = want.toLowerCase();
  if (lower.startsWith('zh')) return /tw|hk|mo|hant/.test(lower) ? 'zh-TW' : 'zh-CN';
  const base = lower.split('-')[0];
  return codes.find((c) => c.toLowerCase().split('-')[0] === base) || 'en';
}

async function loadDict(code) {
  if (dicts.has(code)) return dicts.get(code);
  let json;
  if (globalThis.chrome?.runtime?.getURL) {
    // 扩展内（含 Service Worker，不能用动态 import）
    const res = await fetch(chrome.runtime.getURL(`i18n/${code}.json`));
    if (!res.ok) throw new Error(`${code}: HTTP ${res.status}`);
    json = await res.json();
  } else {
    json = (await import(`./${code}.json`, { with: { type: 'json' } })).default; // Node：bridge 与单元测试
  }
  const d = flatten(json);
  dicts.set(code, d);
  return d;
}

export async function initI18n(pref) {
  const lang = resolveLang(pref);
  const fallback = langInfo(lang).fallback || (lang === SOURCE_LANG ? null : 'en');
  const order = [lang, fallback, SOURCE_LANG].filter((c, i, a) => c && a.indexOf(c) === i);
  const list = [];
  for (const c of order) {
    try { list.push(await loadDict(c)); } catch { /* 语言包缺失时跳过，继续回退 */ }
  }
  chain = list;
  current = lang;
  return lang;
}

// 确保某个语言包已加载（不切换当前语言）
export async function loadLang(code) {
  try { await loadDict(code); return true; } catch { return false; }
}

// 临时以某个已加载的语言同步执行 fn（如生成各语言版本的演示，用来判断用户有没有改过）
export function inLang(code, fn) {
  const d = dicts.get(code);
  if (!d) return fn();
  const saved = [current, chain];
  current = code;
  chain = [d, dicts.get(SOURCE_LANG)];
  try { return fn(); } finally { [current, chain] = saved; }
}

export function getLang() {
  return current;
}

export function langInfo(code = current) {
  return LANGUAGES.find((l) => l.code === code) || { code, name: code, english: code };
}

function fill(s, p) {
  return String(s).replace(/(?<!\$)\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(p, k) ? String(p[k]) : m));
}

export function t(key, params) {
  for (const d of chain) {
    const s = d[key];
    if (s != null) return params ? fill(s, params) : s;
  }
  return key;
}

// 有该条目时返回翻译，否则返回 def（命令说明等以代码中的中文为准的文本）
export function tOr(key, def, params) {
  const s = t(key, params);
  return s === key ? def : s;
}

// 内容脚本没有语言包：它们抛出 "§键§{参数JSON}" 形式的错误，由后台 / 执行器在这里翻译
export function trMsg(msg) {
  const m = /^§([\w.]+)(?:§([\s\S]*))?$/.exec(String(msg ?? ''));
  if (!m) return msg;
  let p;
  try { p = m[2] ? JSON.parse(m[2]) : undefined; } catch { p = undefined; }
  return t(m[1], p);
}

// 页面：data-i18n（文本）、data-i18n-html（含少量标记的说明）、data-i18n-title / -placeholder / -alt / -aria-label
export function applyI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-html]')) el.innerHTML = t(el.dataset.i18nHtml);
  for (const attr of ['title', 'placeholder', 'alt', 'aria-label']) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)));
  }
  if (root === document) {
    document.documentElement.lang = current;
    document.documentElement.dir = langInfo().dir || 'ltr';
  }
}

// 各模块里常有名为 t 的局部变量（标签页、时间等），统一用 $t 调用翻译
export const $t = t;

// 内容脚本错误的键（不是编码错误时为空串），用于按错误类型判断而不依赖文字
export function msgKey(msg) {
  return /^§([\w.]+)/.exec(String(msg ?? ''))?.[1] || '';
}

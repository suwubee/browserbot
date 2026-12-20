// 流程的运行范围：一个标签页（默认）、匹配网站的标签页、整个浏览器（所有网页标签页）。
// 保存在 flow.scope：{ type: 'browser' } 或 { type: 'sites', sites: ['example.com', 'https://a.com/list*', '/正则/'] }；没有表示一个标签页。

// 接受对象，或 'tab' / 'browser' / 'sites' 加单独的网站列表（MCP 工具的写法）。一个标签页时返回 null
export function normalizeScope(scope, sites) {
  const type = typeof scope === 'string' ? scope : scope?.type;
  if (type === 'browser') return { type };
  if (type !== 'sites') return null;
  const raw = (typeof scope === 'object' && scope.sites) || sites || [];
  const list = (Array.isArray(raw) ? raw : parseSites(raw)).map((s) => String(s).trim()).filter(Boolean);
  return { type, sites: [...new Set(list)] };
}

// 用户输入：逗号、空格或换行分隔；/正则/ 里可以有逗号
export function parseSites(text) {
  return (String(text || '').match(/\/(?:\\.|[^/\\\s])+\/i?(?=[\s,，、;；]|$)|[^\s,，、;；]+/g) || []).map((s) => s.trim());
}

// example.com 匹配它和所有子域名；带路径时按开头匹配；* 匹配任意内容；/…/ 为正则，匹配整个网址
export function matchSite(pattern, url) {
  const re = pattern.match(/^\/(.+)\/i?$/);
  if (re) {
    try { return new RegExp(re[1], 'i').test(url); } catch { return false; }
  }
  let u;
  try { u = new URL(url); } catch { return false; }
  const m = pattern.match(/^(?:(https?|file|\*):\/\/)?([^/]*)(\/.*)?$/i);
  if (!m) return false;
  const [, proto, host, path] = m;
  if (proto && proto !== '*' && u.protocol !== proto.toLowerCase() + ':') return false;
  const glob = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const h = host.toLowerCase().replace(/^\*\./, '');
  const full = h.includes(':') ? u.host : u.hostname; // 写了端口就连端口一起比
  if (h && h !== '*' && !new RegExp(`^(?:.*\\.)?${glob(h)}$`).test(full)) return false;
  return !path || path === '/' || new RegExp('^' + glob(path)).test(u.pathname + u.search + u.hash);
}

export const inScope = (scope, url) => /^(https?|file):/.test(url || '')
  && (scope.type === 'browser' || scope.sites.some((s) => matchSite(s, url)));

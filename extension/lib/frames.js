// 内容脚本各自只读所在文档。用 Chrome 的 documentId 锁定一次操作，避免导航后
// 同一个 frameId 或相同 URL 指向另一份文档。父子关系由 webNavigation 和窗口序号共同确定。
import { $t, trMsg, msgKey } from '../i18n/i18n.js';

const files = ['content/human.js', 'content/locator.js', 'content/content.js'];
const top = { frameId: 0, path: '' };
const endpoint = Symbol('frame');
const missing = (frame) => new Error($t('run.noIframe', { frame }));
const ambiguous = () => Object.assign(new Error($t('run.ambiguousFrame')), { noRetry: true });

async function send(tabId, frame, msg) {
  const dest = frame.documentId ? { documentId: frame.documentId } : { frameId: 0 };
  const request = () => chrome.tabs.sendMessage(tabId, msg, dest);
  let r;
  try { r = await request(); }
  catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(e.message)) throw e;
    const target = frame.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [0] };
    try { await chrome.scripting.executeScript({ target, files }); }
    catch (err) { throw new Error($t('run.cannotInject', { err: err.message })); }
    r = await request();
  }
  if (!r) throw new Error($t('run.pageNoResponseNav'));
  if (!r.ok) throw Object.assign(new Error(trMsg(r.error)), { fromPage: true, code: msgKey(r.error) });
  return r;
}

async function documents(tabId) {
  const list = await chrome.webNavigation.getAllFrames({ tabId });
  return (list || []).filter((f) => f.documentLifecycle === 'active' && f.frameType !== 'fenced_frame');
}

// 只给探测和只读的子文档请求设短时限。动作不会因超时重发。
async function probe(tabId, frame, msg) {
  if (!frame.frameId) return send(tabId, frame, msg);
  let timer;
  try {
    return await Promise.race([
      send(tabId, frame, msg).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2500); }),
    ]);
  } finally { clearTimeout(timer); }
}

// 只接纳从顶层沿可见 iframe 能到达的文档。一个受限、未加载或刚被删除的子帧不能使整个快照失败。
async function tree(tabId, docs) {
  const root = docs.find((f) => f.frameId === 0);
  if (!root || docs.length < 2) return [top];
  const info = new Map();
  await Promise.all(docs.map(async (f) => {
    info.set(f.frameId, await probe(tabId, f, { bb: 'frameInfo' }));
  }));
  const frames = [];
  function add(f, path, parent, slot, offscreen) {
    const node = { [endpoint]: true, frameId: f.frameId, documentId: f.documentId, path, parent, slot, offscreen };
    frames.push(node);
    for (const child of info.get(f.frameId).children) {
      const doc = docs.find((d) => d.parentDocumentId === f.documentId && info.get(d.frameId)?.slot === child.slot);
      if (doc) add(doc, path + child.loc + ' >> ', node, child.slot, offscreen || child.offscreen);
    }
  }
  add(root, '');
  return frames;
}

function byUrl(frames, docs, hint) {
  if (typeof hint !== 'string') throw missing(String(hint));
  const matches = frames.filter((f) => f.frameId && docs.some((d) => d.frameId === f.frameId && d.url.includes(hint)));
  if (!matches.length) throw missing(hint);
  if (matches.length > 1) throw ambiguous();
  return matches[0];
}

// 开始录制或拾取时先分发父级定位，点击触发导航后原文档可能已经不存在。
export async function startCapture(tabId, msg) {
  const frames = await tree(tabId, await documents(tabId));
  await Promise.all(frames.map((f) => probe(tabId, f, { ...msg, prefix: f.path })));
}

export async function capturePrefix(tabId, documentId) {
  const frames = await tree(tabId, await documents(tabId));
  return frames.find((f) => f.documentId === documentId)?.path || '';
}

// 已显式选中一个 iframe 的链只在该分支继续。普通定位优先匹配主页面，
// 主页面没有匹配时才查可见子帧。多个子帧命中时要求使用完整路径。
async function route(tabId, target, hint) {
  const docs = await documents(tabId);
  if (docs.length < 2 && !hint) return { frame: top, target };
  const match = (frame, target) => send(tabId, frame, { bb: 'frameMatch', target });
  let result;
  if (!hint) {
    result = await match(top, target);
    if (result.count) return { frame: top, target };
  }
  const frames = await tree(tabId, docs);
  let frame = hint ? byUrl(frames, docs, hint) : frames[0];
  if (!target) return { frame, target };
  if (hint) result = await match(frame, target);
  if (!hint && result.count === 0 && !/^xy:/.test(target)) {
    const found = (await Promise.all(frames.slice(1).map(async (f) => {
      const m = await probe(tabId, f, { bb: 'frameMatch', target });
      return m && (m.count || m.slot != null) ? { frame: f, result: m } : null;
    }))).filter(Boolean);
    if (found.length > 1) throw ambiguous();
    if (found.length) ({ frame, result } = found[0]);
  }
  while (result.slot != null) {
    const child = frames.find((f) => f.parent === frame && f.slot === result.slot);
    if (!child) throw missing(target);
    frame = child;
    target = result.target;
    if (!/\s+>>\s+/.test(target)) break;
    result = await match(frame, target);
  }
  return { frame, target };
}

export async function frameOffset(tabId, frame, scroll = false) {
  if (typeof frame === 'string' && frame) frame = (await route(tabId, '', frame)).frame;
  let x = 0, y = 0;
  for (let f = frame; f?.parent; f = f.parent) {
    const [r, child] = await Promise.all([
      send(tabId, f.parent, { bb: 'iframeRect', slot: f.slot, scroll }),
      send(tabId, f, { bb: 'frameSlot' }),
    ]);
    if (!r.found || child.slot !== f.slot) throw missing(f.path);
    x += r.x;
    y += r.y;
  }
  return { x, y };
}

export async function pageMessage(tabId, msg, hint) {
  const target = msg.bb === 'suggest' && msg.ref ? 'ref:' + msg.ref : msg.target;
  const lookup = target && !msg.handle && ['locate', 'state', 'read', 'scrape', 'highlight', 'suggest', 'pageText'].includes(msg.bb);
  if (!hint && msg.bb === 'pageText' && !target) {
    const frames = await tree(tabId, await documents(tabId));
    const parts = await Promise.all(frames.map(async (f) => {
      const r = await probe(tabId, f, msg);
      return { f, text: r?.value };
    }));
    return { value: combinedText(parts, msg.max || 20000) };
  }
  if (!lookup && !hint) return send(tabId, top, msg);
  const ctx = hint?.[endpoint] ? { frame: hint, target } : await route(tabId, lookup ? target : '', hint);
  const { frame } = ctx;
  const r = await send(tabId, frame, lookup ? { ...msg, target: ctx.target } : msg);
  if (frame.parent) {
    if (msg.bb === 'highlight' && r.count) await frameOffset(tabId, frame, true);
    if (msg.bb === 'locate' && r.found) {
      r.context = ctx;
      if (msg.scroll) await frameOffset(tabId, frame, true);
    }
    if (msg.bb === 'suggest' && r.best) {
      r.best = frame.path + r.best;
      r.alts = r.alts.map((l) => frame.path + l);
    }
    if (msg.bb === 'read' && msg.prop === 'loc') {
      r.value = msg.all ? r.value.map((l) => frame.path + l) : frame.path + r.value;
    }
  }
  return r;
}

// 让内容较少的子帧即使在长页面里也能获得一部分预算。剩余额度按文档顺序分配。
function shares(lengths, limit) {
  const sizes = lengths.map((n) => Math.min(n, Math.floor(limit / lengths.length)));
  let left = limit - sizes.reduce((sum, n) => sum + n, 0);
  return sizes.map((size, i) => {
    const extra = Math.min(left, lengths[i] - size);
    left -= extra;
    return size + extra;
  });
}

function combinedText(parts, maxText) {
  const texts = parts.map(({ f, text }) => text && (f.path ? '[iframe ' + f.path.slice(0, -4) + ']\n' : '') + text).filter(Boolean);
  const lengths = shares(texts.map((s) => s.length), Math.max(0, maxText - texts.length + 1));
  return texts.map((s, i) => s.slice(0, lengths[i])).join('\n').slice(0, maxText);
}

export async function pageSnapshot(tabId, { maxItems = 250, maxText = 4000, frame } = {}) {
  const docs = await documents(tabId);
  let frames = await tree(tabId, docs);
  if (frame) frames = [byUrl(frames, docs, frame)];
  const limit = Math.max(0, Math.min(10000, Math.trunc(maxItems) || 0));
  const pages = (await Promise.all(frames.map(async (f) => {
    const request = frame ? send : probe;
    const r = await request(tabId, f, {
      bb: 'snapshot', maxItems: limit, maxText, refBase: f.frameId * 10000,
      budgetMs: Math.max(50, Math.floor(1500 / frames.length)),
    });
    return r && { f, value: r.value, text: r.value.text };
  }))).filter(Boolean);
  const sizes = shares(pages.map(({ value }) => value.items.length), limit);
  const items = pages.flatMap(({ f, value }, i) => value.items.slice(0, sizes[i]).map((it) => {
    if (f.path) {
      if (it.loc) it.loc = f.path + it.loc;
      if (f.offscreen) it.offscreen = true;
      it.frame = f.path.slice(0, -4);
    }
    return it;
  }));
  return { ...pages[0].value, items, text: combinedText(pages, maxText) };
}

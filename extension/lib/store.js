// 本地存储：流程、设置、运行历史。全部保存在 chrome.storage.local，不上传任何服务器。
import { normalizeFlow } from './dsl.js';

export const DEFAULT_SETTINGS = {
  lang: 'auto',           // 界面语言：auto 跟随浏览器，或 zh-CN / en / es 等（见 i18n/languages.json）
  engine: 'auto',         // auto = 智能（DOM 为主，必要时 CDP），cdp = 真实输入，remote = 远程 CDP，dom = 只用合成事件（无调试横幅）
  human: true,            // 拟人：鼠标轨迹与抖动、随机点击点、逐字输入、动态操作间隔
  humanPace: 'normal',    // 拟人节奏：fast | normal | slow
  timeout: 10000,         // 元素等待超时 ms
  pageLoadTimeout: 60000, // 页面加载超时 ms
  stepTimeout: 120000,    // 单步最长时间 ms，0 不限
  runTimeout: 0,          // 整个流程最长时间 ms，0 不限
  waitUserTimeout: 600000, // 等待人工最长时间 ms，0 不限
  stepDelay: 0,           // 步骤间额外延时 ms
  dialog: 'accept',       // alert/confirm 自动处理
  onError: 'stop',        // stop | continue
  foreground: false,      // 运行时把标签页切到前台。默认在后台运行，不打断用户正在看的页面
  keepAttached: false,    // 运行结束后保持调试连接（避免横幅反复出现）
  tagIdleMin: 5,          // 多个 AI：AI 占用的标签页空闲多久（分钟）自动释放，运行中不算空闲
  closeIdleMin: 30,       // AI 自己开的标签页空闲多久（分钟）关闭。比释放晚得多：AI 常隔一阵才回来，或在等用户确认填好的表单
  aiHeal: false,          // 定位失败时让 AI 根据快照修复
  ai: {
    provider: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: '', model: 'claude-opus-5-5', effort: 'medium', temperature: '', vision: 'fallback', fallbacks: true,
    openaiApi: 'responses',  // OpenAI 接口风格：responses | chat
    cache: true,             // 提示缓存（Claude cache_control；OpenAI prompt_cache_key）
    cacheTtl: '',            // Claude 缓存时长：'' 5 分钟 | '1h'
    openaiCacheTtl: '',      // OpenAI：'' 默认 | 'retention:24h' | 'ttl:30m' | 'ttl:12h'
    explicitBreakpoint: false, // OpenAI GPT-5.6+ 显式缓存断点
    stateful: false,         // Responses 服务端会话续接（previous_response_id，store=true）
    chatCacheControl: false, // Chat 兼容显式缓存 cache_control（通义千问等）
    cacheKeyCompat: false,   // 向兼容网关也发送 prompt_cache_key
  },
  bridge: { enabled: false, url: 'ws://127.0.0.1:17310/ext', token: '' },
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = merge(DEFAULT_SETTINGS, settings);
  if (typeof s.ai.vision === 'boolean') s.ai.vision = s.ai.vision ? 'fallback' : 'off'; // 旧版勾选框
  return s;
}

export async function saveSettings(s) {
  const merged = merge(await getSettings(), s);
  await chrome.storage.local.set({ settings: merged });
  return merged;
}

const KEY = (id) => 'flow:' + id;

export async function listFlows() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith('flow:'))
    .map(([, f]) => ({ id: f.id, name: f.name, desc: f.desc, kind: f.kind, steps: f.steps.length, params: f.params?.length ? f.params.map((p) => p.name) : undefined, updatedAt: f.updatedAt, schedule: f.schedule, scope: f.scope }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getFlow(idOrName) {
  if (!idOrName) return null;
  const direct = (await chrome.storage.local.get(KEY(idOrName)))[KEY(idOrName)];
  if (direct) return direct;
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).find(([k, f]) => k.startsWith('flow:') && f.name === idOrName)?.[1] || null;
}

export async function saveFlow(flow) {
  const f = normalizeFlow(flow);
  f.updatedAt = Date.now();
  await chrome.storage.local.set({ [KEY(f.id)]: f });
  return f;
}

export async function deleteFlow(id) {
  await chrome.storage.local.remove([KEY(id), 'ckpt:' + id]);
}

// 断点：每个流程保留最近一次未完成运行的位置
export async function getCheckpoint(flowId) {
  return (await chrome.storage.local.get('ckpt:' + flowId))['ckpt:' + flowId] || null;
}

export async function saveCheckpoint(c) {
  await chrome.storage.local.set({ ['ckpt:' + c.flowId]: c });
}

export async function clearCheckpoint(flowId) {
  await chrome.storage.local.remove('ckpt:' + flowId);
}

// 持久变量（跨运行保留）
export async function kvGet(key) {
  const v = (await chrome.storage.local.get('kv:' + key))['kv:' + key];
  return v === undefined ? null : v.value;
}

export async function kvSet(key, value) {
  await chrome.storage.local.set({ ['kv:' + key]: { value, at: Date.now() } });
}

export async function kvList() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith('kv:')).map(([k, v]) => ({ name: k.slice(3), value: v.value, at: v.at }));
}

export async function kvDelete(key) {
  await chrome.storage.local.remove('kv:' + key);
}

// 持久数据集（监控记录、累计抓取结果）
export async function datasetAppend(name, rows, max = 10000) {
  const key = 'ds:' + name;
  const cur = (await chrome.storage.local.get(key))[key] || { rows: [] };
  cur.rows.push(...rows);
  if (cur.rows.length > max) cur.rows.splice(0, cur.rows.length - max);
  cur.updatedAt = Date.now();
  await chrome.storage.local.set({ [key]: cur });
  return cur.rows.length;
}

export async function datasetList() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith('ds:')).map(([k, v]) => ({ name: k.slice(3), rows: v.rows.length, updatedAt: v.updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function datasetGet(name) {
  return (await chrome.storage.local.get('ds:' + name))['ds:' + name]?.rows || [];
}

export async function datasetClear(name) {
  await chrome.storage.local.remove('ds:' + name);
}

export async function addHistory(entry) {
  const { history = [] } = await chrome.storage.local.get('history');
  history.unshift(entry);
  await chrome.storage.local.set({ history: history.slice(0, 50) });
}

export async function getHistory() {
  return (await chrome.storage.local.get('history')).history || [];
}

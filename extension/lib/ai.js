// AI 能力：自然语言 → 流程、运行时代理（观察-决策-执行）、结构化抽取、定位自愈、任务规划。
// 三种接口风格，各自按官方文档使用提示缓存：
//   anthropic           Claude Messages API（/v1/messages）：system 块打 cache_control 断点（5 分钟 / 1 小时）
//   openai · responses  OpenAI Responses API（/v1/responses）：静态提示作为首条 developer 消息 + prompt_cache_key；
//                       可选缓存时长、GPT-5.6+ 显式断点、previous_response_id 服务端会话续接（store=true）
//   openai · chat       Chat Completions（/v1/chat/completions）：内部网关 / DeepSeek / 通义 / Kimi / Ollama 等；
//                       prompt_cache_key（OpenAI）或自动前缀缓存，可选兼容 cache_control（通义千问等）
// 所有请求都把不变的系统提示放在最前、可变内容放在最后，保证前缀稳定可复用。
// 扩展零构建、无打包器，因此直接用 fetch 调用，不引入 SDK。
import { dslSpecText, LOCATOR_HELP, normalizeFlow } from './dsl.js';
import { $t, getLang, langInfo, SOURCE_LANG } from '../i18n/i18n.js';

export const PROVIDER_PRESETS = {
  anthropic: { label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' },
  openai: { label: 'OpenAI / 兼容网关', baseUrl: 'https://api.openai.com/v1', model: '', openaiApi: 'responses' },
};

const ANTHROPIC_VERSION = '2026-10-21';

export function aiReady(cfg) {
  return !!(cfg && cfg.baseUrl && cfg.model && (cfg.apiKey || cfg.provider === 'openai'));
}

export function apiLabel(cfg) {
  if (cfg.provider === 'anthropic') return 'Claude Messages';
  return cfg.openaiApi === 'responses' ? 'OpenAI Responses' : 'Chat Completions';
}

// 统一用量：input 为本次输入总 token（含缓存部分），cacheRead 命中缓存，cacheWrite 写入缓存
export function usageText(u) {
  if (!u) return '';
  const parts = [$t('ai.usageIn', { n: u.input })];
  if (u.cacheRead || u.cacheWrite) parts.push($t('ai.usageCache', { n: u.cacheRead, write: u.cacheWrite ? $t('ai.usageWrite', { n: u.cacheWrite }) : '' }));
  parts.push($t('ai.usageOut', { n: u.output }));
  return parts.join(' · ');
}

// messages: [{role: 'user'|'assistant', content: string, images?: [dataUrl]}]
// cacheKey：按用途区分（生成 / 代理 / 抽取 …），同类请求共享缓存
// state：仅 OpenAI Responses 使用 —— { previousId, store }，返回值带 responseId 供下一轮续接
export async function chat(cfg, { system, messages, maxTokens, signal, cacheKey = 'browserbot', state } = {}) {
  if (!aiReady(cfg)) throw new Error($t('ai.notConfigured'));
  const max = maxTokens || cfg.maxTokens || 16000;
  if (cfg.provider === 'anthropic') return chatAnthropic(cfg, system, messages, max, signal);
  if (cfg.openaiApi === 'responses') return chatResponses(cfg, system, messages, max, signal, cacheKey, state);
  return chatCompletions(cfg, system, messages, max, signal, cacheKey);
}

const dataUrlParts = (u) => ({ mime: u.slice(5, u.indexOf(';')), data: u.slice(u.indexOf(',') + 1) });

async function postJson(url, headers, body, signal, label, timeoutMs = 120000) {
  // 模型无响应时不无限等待
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error($t('ai.timeout', { api: label, s: Math.round(timeoutMs / 1000) }))), timeoutMs);
  signal?.addEventListener('abort', () => ctl.abort(signal.reason));
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctl.signal });
  } catch (e) {
    throw ctl.signal.aborted && ctl.signal.reason instanceof Error ? ctl.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error($t('ai.httpError', { api: label, status: res.status, msg: j.error?.message || j.message || res.statusText }));
  return j;
}

// ---------- Claude ----------
async function chatAnthropic(cfg, system, messages, maxTokens, signal) {
  const base = cfg.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const sys = { type: 'text', text: system };
  // 提示缓存：断点打在不变的 system 末尾；本扩展的系统提示远超 Claude 当前模型的最小可缓存长度
  if (cfg.cache !== false) sys.cache_control = cfg.cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
  const body = {
    model: cfg.model,
    max_tokens: maxTokens,
    system: [sys],
    messages: messages.map((m) => ({
      role: m.role,
      content: [
        ...(m.images || []).map((u) => { const p = dataUrlParts(u); return { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }; }),
        { type: 'text', text: m.content },
      ],
    })),
  };
  if (cfg.effort) body.output_config = { effort: cfg.effort };
  const headers = {
    'x-api-key': cfg.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  // 官方端点默认开启服务端拒答回退：被安全分类器拒绝时自动换推荐模型重跑
  if (cfg.fallbacks !== false && /api\.anthropic\.com/.test(base)) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  const j = await postJson(base + '/v1/messages', headers, body, signal, 'Claude');
  if (j.stop_reason === 'refusal') throw new Error($t('ai.refused') + (j.stop_details?.explanation ? $t('ai.reasonSuffix', { reason: j.stop_details.explanation }) : ''));
  const text = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text && j.stop_reason === 'max_tokens') throw new Error($t('ai.truncated'));
  const u = j.usage || {};
  const cacheRead = u.cache_read_input_tokens || 0, cacheWrite = u.cache_creation_input_tokens || 0;
  return { text, model: j.model, usage: { input: (u.input_tokens || 0) + cacheRead + cacheWrite, output: u.output_tokens || 0, cacheRead, cacheWrite } };
}

// ---------- OpenAI 缓存参数（以 OpenAI 文档为准） ----------
// openaiCacheTtl：'' 默认 | 'retention:24h'（prompt_cache_retention，GPT-5.5 及更早）| 'ttl:30m' / 'ttl:12h'（prompt_cache_options.ttl，GPT-5.6+；12h 仅 Responses）
function applyOpenAICache(cfg, body, cacheKey, isResponses) {
  if (cfg.cache === false) return;
  body.prompt_cache_key = cacheKey;
  const [kind, val] = String(cfg.openaiCacheTtl || '').split(':');
  if (kind === 'retention') body.prompt_cache_retention = val;
  else if (kind === 'ttl' && (isResponses || val !== '12h')) body.prompt_cache_options = { ttl: val };
}

function bearer(cfg) {
  return cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {};
}

// ---------- OpenAI Responses ----------
async function chatResponses(cfg, system, messages, maxTokens, signal, cacheKey, state) {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const input = [];
  // 静态提示作为首条 developer 消息（而非 instructions）：instructions 不能设缓存断点，
  // 且用 previous_response_id 续接时不会延续；developer 消息则保存在会话里，续接时无需重发
  if (!state?.previousId) {
    const dev = { type: 'input_text', text: system };
    if (cfg.cache !== false && cfg.explicitBreakpoint) dev.prompt_cache_breakpoint = { mode: 'explicit' };
    input.push({ role: 'developer', content: [dev] });
  }
  for (const m of messages) {
    input.push(m.role === 'assistant'
      ? { role: 'assistant', content: [{ type: 'output_text', text: m.content }] }
      : { role: m.role, content: [{ type: 'input_text', text: m.content }, ...(m.images || []).map((u) => ({ type: 'input_image', image_url: u }))] });
  }
  const body = { model: cfg.model, input, max_output_tokens: maxTokens, store: !!state?.store };
  if (state?.previousId) body.previous_response_id = state.previousId;
  if (cfg.temperature != null && cfg.temperature !== '') body.temperature = Number(cfg.temperature);
  applyOpenAICache(cfg, body, cacheKey, true);
  const j = await postJson(base + '/responses', bearer(cfg), body, signal, 'Responses');
  if (j.status === 'failed') throw new Error($t('ai.callFailed') + (j.error?.message || $t('common.unknownError')));
  const parts = (j.output || []).filter((o) => o.type === 'message').flatMap((o) => o.content || []);
  const refusal = parts.find((c) => c.type === 'refusal');
  if (refusal) throw new Error($t('ai.refusedColon') + refusal.refusal);
  const text = parts.filter((c) => c.type === 'output_text').map((c) => c.text).join('') || j.output_text || '';
  if (!text && j.status === 'incomplete') throw new Error($t('ai.incomplete') + (j.incomplete_details?.reason || ''));
  const u = j.usage || {};
  return {
    text, model: j.model, responseId: j.id,
    usage: { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.input_tokens_details?.cached_tokens || 0, cacheWrite: u.input_tokens_details?.cache_write_tokens || 0 },
  };
}

// ---------- Chat Completions（含兼容网关） ----------
async function chatCompletions(cfg, system, messages, maxTokens, signal, cacheKey) {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const official = /(^|\.)openai\.com|openai\.azure\.com/.test(new URL(base).hostname);
  // 兼容显式缓存（通义千问等支持在内容块上标 cache_control）
  const sys = cfg.cache !== false && cfg.chatCacheControl
    ? { role: 'system', content: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] }
    : { role: 'system', content: system };
  const body = {
    model: cfg.model,
    messages: [
      sys,
      ...messages.map((m) => ({
        role: m.role,
        content: m.images?.length ? [{ type: 'text', text: m.content }, ...m.images.map((u) => ({ type: 'image_url', image_url: { url: u } }))] : m.content,
      })),
    ],
  };
  // OpenAI 官方的推理模型只接受 max_completion_tokens；兼容网关普遍使用 max_tokens
  body[official ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  if (cfg.temperature != null && cfg.temperature !== '') body.temperature = Number(cfg.temperature);
  if (official) applyOpenAICache(cfg, body, cacheKey, false);
  else if (cfg.cache !== false && cfg.cacheKeyCompat) body.prompt_cache_key = cacheKey;
  const j = await postJson(base + '/chat/completions', bearer(cfg), body, signal, $t('ai.model'));
  const msg = j.choices?.[0]?.message || {};
  if (msg.refusal) throw new Error($t('ai.refusedColon') + msg.refusal);
  const raw = msg.content ?? '';
  const text = Array.isArray(raw) ? raw.map((p) => p.text || '').join('') : raw;
  const u = j.usage || {};
  // OpenAI / 通义：prompt_tokens_details.cached_tokens；DeepSeek：prompt_cache_hit_tokens
  const cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
  return { text, model: j.model, usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cacheRead, cacheWrite: 0 } };
}

// 从模型输出中稳健地取出 JSON（容忍 ```json 代码块、前后解释文字）
export function parseJson(text) {
  const s = String(text || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fence?.[1], s];
  for (const c of candidates) {
    if (!c) continue;
    try { return JSON.parse(c); } catch { /* 继续尝试 */ }
    const start = c.search(/[[{]/);
    if (start < 0) continue;
    const open = c[start], close = open === '{' ? '}' : ']';
    const end = c.lastIndexOf(close);
    if (end > start) {
      try { return JSON.parse(c.slice(start, end + 1)); } catch { /* 继续 */ }
    }
  }
  throw new Error($t('ai.badJson') + s.slice(0, 200));
}

function addUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

async function chatJson(cfg, opts) {
  const r = await chat(cfg, opts);
  try {
    return { json: parseJson(r.text), raw: r, usage: r.usage };
  } catch {
    // 一次纠错重试。不伪造 assistant 轮次（Claude 新模型会校验历史是否被改写）：
    // Responses 有服务端会话时接着上一轮追问；其余情况把要求追加到同一条用户消息里重新请求
    let retry;
    if (r.responseId && opts.state) {
      retry = { ...opts, state: { ...opts.state, previousId: r.responseId }, messages: [{ role: 'user', content: '上面的输出不是合法 JSON。请只输出 JSON 本身，不要任何解释或代码块标记。' }] };
    } else {
      const msgs = opts.messages.slice();
      const last = msgs[msgs.length - 1];
      msgs[msgs.length - 1] = { ...last, content: last.content + '\n\n（只输出 JSON 本身，不要任何解释或代码块标记。）' };
      retry = { ...opts, messages: msgs };
    }
    const r2 = await chat(cfg, retry);
    return { json: parseJson(r2.text), raw: r2, usage: addUsage(r.usage, r2.usage) };
  }
}

// ---------- 页面快照 → 紧凑文本 ----------
export function formatSnapshot(snap, { maxItems = 200, maxText = 3000 } = {}) {
  if (!snap) return '（无页面快照）';
  const lines = [`URL: ${snap.url}`, `标题: ${snap.title}`, `视口: ${snap.viewport.w}x${snap.viewport.h}，滚动 ${snap.viewport.scrollY}/${snap.viewport.scrollH}`, '可交互元素（[ref] 标签 角色 "名称" 属性 | loc=稳定定位）:'];
  for (const it of snap.items.slice(0, maxItems)) {
    const attrs = [];
    if (it.type) attrs.push(`type=${it.type}`);
    if (it.placeholder) attrs.push(`placeholder="${it.placeholder}"`);
    if (it.value) attrs.push(`value="${it.value}"`);
    if (it.href) attrs.push(`href=${it.href}`);
    if (it.options) attrs.push(`options=[${it.options.join('|')}]`);
    if (it.checked !== undefined) attrs.push(`checked=${it.checked}`);
    if (it.disabled) attrs.push('disabled');
    if (it.offscreen) attrs.push('offscreen');
    lines.push(`[${it.ref}] ${it.tag}${it.role && it.role !== it.tag ? ' ' + it.role : ''} "${it.name}" ${attrs.join(' ')}${it.loc ? ' | loc=' + it.loc : ''}`);
  }
  if (snap.items.length > maxItems) lines.push(`…另有 ${snap.items.length - maxItems} 个元素未列出`);
  lines.push('页面文本（节选）:', (snap.text || '').slice(0, maxText));
  return lines.join('\n');
}

// ---------- 提示词 ----------
const FLOW_SHAPE = `{"name": "流程名", "desc": "一句话说明", "vars": {"变量": "默认值"}, "steps": [{"cmd": "命令", "target": "定位或参数", "value": "值", "opts": {}, "comment": "简短说明"}]}`;

// 界面不是简体中文时，让模型用界面语言写名称、说明、注释和思考（提示词本身保持中文，便于缓存与维护）
function outputLang() {
  const lang = getLang();
  if (lang === SOURCE_LANG) return '';
  const l = langInfo(lang);
  return `\n\n## 输出语言\n所有给人看的文字（流程 / 片段 / 工作流的 name、desc、goal，步骤 comment，thought，result 中的说明）都使用 ${l.english}（${l.name}）。JSON 键名、命令名、定位、变量名保持原样。`;
}

function generateSystem() {
  return `你是 BrowserBot 浏览器自动化流程生成器。把用户的自然语言需求转换成可直接运行的 JSON 流程。

## 输出格式
只输出一个 JSON 对象，不要解释，不要代码块标记：
${FLOW_SHAPE}

## 可用命令
${dslSpecText()}

## ${LOCATOR_HELP}

## 规则
1. 定位优先使用页面快照里给出的 loc（已验证唯一）；没有快照时用最稳的语义定位（text=、@name=、@placeholder=、role:），少用依赖层级的 css/xpath。
2. 生成的流程会被反复运行，禁止使用 ref:N（只在本次快照有效）。
3. 交互命令自带等待元素出现，不需要在每步前加 waitFor；页面跳转、异步加载后再操作新内容时，可用 waitFor 等关键元素。
4. 列表数据用 scrape（target=列表项定位，opts.fields={字段:"子定位 | 属性"}，属性可为 text/href/src/@属性名）；翻页用 while 循环 + scrape 的 opts.append=true，并设置 opts.max 防止死循环。
5. 页面数据来自接口时，优先 listen（在触发请求的动作之前）+ waitPacket 取 JSON。
6. 需要用户提供的值（关键词、账号、页数）放进 vars 并用 \${变量} 引用；密码类用变量，不要写死。
7. 条件 / 循环的 value 是表达式，可用变量、比较、&&、||、len()、contains() 等；set 的 value 以 = 开头表示表达式。
8. 每一步写简短的 comment。
9. scrape 的字段直接写相对列表项的子定位，如 "css:h2 | text"、"css:a | href"；取列表项自身的属性写 "| @data-asin"。不要用 eval 改写页面或给元素加属性。${outputLang()}`;
}

// 片段约定 → 提示文字（生成、探索固化共用）
export function contractText(c) {
  if (!c) return '';
  const lines = [];
  if (c.goal) lines.push(`目标：${c.goal}`);
  if (c.startUrl) lines.push(`起始页：${c.startUrl}`);
  if (c.params?.length) lines.push('输入参数（步骤中用 ${参数名} 引用，不要写死）：' + c.params.map((p) => `${p.name}${p.desc ? `（${p.desc}）` : ''}${p.default !== undefined ? ` 默认 ${JSON.stringify(p.default)}` : ''}`).join('；'));
  if (c.outputs?.length) lines.push('必须产出的变量（用 extract / scrape / set 写入这些变量名）：' + c.outputs.map((o) => `${o.name}${o.desc ? `（${o.desc}）` : ''}`).join('；'));
  return lines.join('\n');
}

export async function generateFlow(cfg, { task, snapshot, flow, contract }) {
  const parts = [`## 需求\n${task}`];
  if (contract) parts.push(`## 片段约定（这是一个可复用的片段，只完成约定的这一段）\n${contractText(contract)}`);
  if (snapshot) parts.push(`## 当前页面快照\n${formatSnapshot(snapshot)}`);
  if (flow?.steps?.length) parts.push(`## 现有流程（在此基础上修改，输出完整的新流程）\n${JSON.stringify({ name: flow.name, vars: flow.vars, steps: flow.steps })}`);
  const { json, usage } = await chatJson(cfg, { system: generateSystem(), messages: [{ role: 'user', content: parts.join('\n\n') }], cacheKey: 'browserbot-generate' });
  const f = normalizeFlow(Array.isArray(json) ? { steps: json } : json);
  if (flow?.id) f.id = flow.id;
  return Object.assign(f, { usage });
}

function planSystem() {
  return `你是 BrowserBot 任务规划器。用户的业务需求往往很长，请把它拆成若干可以独立运行、单独保存、反复复用的「片段」，再用一个「工作流」把片段串起来。

## 输出格式（只输出 JSON）
{"name": "工作流名称", "desc": "一句话说明", "vars": {"工作流参数": "默认值"},
 "segments": [{"key": "英文标识", "name": "片段中文名", "goal": "进入哪个页面、找什么按钮/链接、提取哪些文本、提交什么", "startUrl": "已知时填写完整网址", "inputs": [{"name": "参数名", "desc": "说明", "default": "默认值"}], "outputs": [{"name": "变量名", "desc": "说明"}], "steps": []}],
 "workflow": [{"cmd": "call", "target": "片段 key", "value": "接收输出的变量名", "opts": {"args": {"参数名": "\${工作流变量}"}}, "comment": "说明"}]}

## 拆分原则
1. 片段边界 = 页面 / 阶段边界：进入某个页面后完成一件完整的事（登录、搜索、抓取列表、进入详情提取字段、填写并提交表单）。一个片段一般 3~15 步。
2. 片段之间只通过 inputs / outputs 传递数据，不依赖彼此的内部变量；变量名用英文。
3. 列表需要逐项处理时，工作流里用 forEach 遍历上一个片段的输出，在循环体里 call 处理单项的片段（单项通过 opts.args 传入）。
4. 扫码、验证码、二次验证等人工环节，在工作流里放 waitUser。
5. 附带了当前页面快照、且某个片段就在当前页面时，可以直接给出该片段的 steps（定位优先用快照里的 loc）；其余片段 steps 留空，之后由 AI 在对应页面探索生成。
6. 需要导出数据时，在工作流末尾用 export。

## DSL（workflow 与片段 steps 都使用）
${dslSpecText()}

## ${LOCATOR_HELP}${outputLang()}`;
}

// ---------- 梳理已有流程：重新拆分 / 合并 / 参数化成片段 + 工作流 ----------
function reorgSystem() {
  return `你是 BrowserBot 流程整理器。用户已经保存了若干流程（录制的、AI 代理执行后保存的、手工编写的），常见问题是：同样的步骤在多个流程里重复、关键词账号页数等写死在步骤里、一个流程做了好几件事、流程之间靠手工追加拼接。请把它们重新梳理成若干可复用的「片段」和一个把片段串起来的「工作流」。

## 输出格式（只输出 JSON）
{"name": "工作流名称", "desc": "一句话说明", "summary": "做了哪些整理（拆分 / 合并 / 参数化 / 去重），一两句话",
 "vars": {"工作流参数": "默认值"},
 "segments": [{"key": "英文标识", "name": "片段名", "goal": "这个片段完成什么", "startUrl": "起始网址（可选）", "from": ["来源流程 id"], "inputs": [{"name": "参数名", "desc": "说明", "default": "默认值"}], "outputs": [{"name": "变量名", "desc": "说明"}], "steps": [{"cmd": "...", "target": "...", "value": "...", "opts": {}, "comment": "..."}]}],
 "workflow": [{"cmd": "call", "target": "片段 key", "comment": "说明"}],
 "notes": ["需要用户确认或补充的地方"]}

## 整理原则
1. 只能使用原流程里已有的步骤和定位：可以拆分、合并、调整顺序，删除重复或多余的步骤（重复的 open、无意义的 wait），把写死的关键词、账号、页数、ID 改成 \${参数}；不要编造新的定位。确实缺少的环节放一个 ai 步骤描述要做的事，并写进 notes。
2. 片段边界 = 页面 / 阶段边界：进入某个页面后完成一件完整的事（登录、搜索、抓取列表、进入详情提取字段、提交表单）。多个流程中相同的步骤序列只保留一个片段。
3. 片段之间只通过 inputs / outputs 传递数据，变量名用英文。工作流里 call 不写 value 时，片段的输出按名称写回工作流变量，后面的片段按同名参数自动取用；也可以用 opts.args 显式传参。
4. 列表需要逐项处理时，工作流里用 forEach 遍历上一个片段的输出，循环体里 call 处理单项的片段。
5. 登录、验证码等人工环节在工作流里放 waitUser；需要导出时在工作流末尾用 export。
6. 每个片段的 from 写明它来自哪些原流程（id），便于用户核对。用户给了整理要求时以要求为准。

## DSL
${dslSpecText()}

## ${LOCATOR_HELP}${outputLang()}`;
}

// 给模型看的流程：去掉空字段和禁用的步骤，保留注释
function compactFlow(f) {
  const step = (s) => Object.fromEntries(Object.entries({ cmd: s.cmd, target: s.target, value: s.value, opts: s.opts, comment: s.comment }).filter(([, v]) => v !== undefined && v !== '' && !(v && typeof v === 'object' && !Object.keys(v).length)));
  const o = { id: f.id, name: f.name, kind: f.kind, goal: f.goal || f.desc, startUrl: f.startUrl, params: f.params, outputs: f.outputs, vars: f.vars && Object.keys(f.vars).length ? f.vars : undefined, steps: (f.steps || []).filter((s) => !s.disabled).map(step) };
  return JSON.stringify(o);
}

export async function reorganizeFlows(cfg, { flows, goal }) {
  const parts = [];
  if (goal) parts.push(`## 用户的整理要求\n${goal}`);
  parts.push('## 现有流程（每行一个 JSON）\n' + flows.map(compactFlow).join('\n'));
  const { json, usage } = await chatJson(cfg, { system: reorgSystem(), messages: [{ role: 'user', content: parts.join('\n\n') }], cacheKey: 'browserbot-reorganize' });
  const list = (x) => (Array.isArray(x) ? x : []);
  const known = new Set(flows.map((f) => f.id));
  return {
    name: String(json.name || $t('bg.newWorkflow')),
    desc: String(json.desc || ''),
    summary: String(json.summary || ''),
    vars: json.vars && typeof json.vars === 'object' && !Array.isArray(json.vars) ? json.vars : {},
    segments: list(json.segments).map((sg, i) => ({
      key: String(sg.key || `seg${i + 1}`), name: String(sg.name || sg.key || $t('ai.segName', { n: i + 1 })), goal: String(sg.goal || ''),
      startUrl: sg.startUrl ? String(sg.startUrl) : '', inputs: list(sg.inputs), outputs: list(sg.outputs), steps: list(sg.steps),
      from: list(sg.from).map(String).filter((id) => known.has(id)),
    })),
    workflow: list(json.workflow),
    notes: list(json.notes).map(String),
    usage,
  };
}

export async function planWorkflow(cfg, { task, snapshot }) {
  const parts = [`## 需求\n${task}`];
  if (snapshot) parts.push(`## 当前页面快照\n${formatSnapshot(snapshot)}`);
  const { json, usage } = await chatJson(cfg, { system: planSystem(), messages: [{ role: 'user', content: parts.join('\n\n') }], cacheKey: 'browserbot-plan' });
  const list = (x) => (Array.isArray(x) ? x : []);
  return {
    name: String(json.name || $t('bg.newWorkflow')),
    desc: String(json.desc || ''),
    vars: json.vars && typeof json.vars === 'object' && !Array.isArray(json.vars) ? json.vars : {},
    segments: list(json.segments).map((sg, i) => ({
      key: String(sg.key || `seg${i + 1}`), name: String(sg.name || sg.key || $t('ai.segName', { n: i + 1 })), goal: String(sg.goal || ''),
      startUrl: sg.startUrl ? String(sg.startUrl) : '', inputs: list(sg.inputs), outputs: list(sg.outputs), steps: list(sg.steps),
    })),
    workflow: list(json.workflow),
    usage,
  };
}

function agentSystem() {
  return `你是 BrowserBot 浏览器操作代理。你会逐轮收到：目标、当前页面快照、已执行的历史。每轮决定接下来的 1~3 个动作。

## 输出格式（只输出 JSON）
{"thought": "简短判断", "actions": [{"cmd": "...", "target": "...", "value": "...", "opts": {}}], "done": false, "result": null, "needScreenshot": false}
- 目标已完成：actions 为空，done=true，result 填要返回的结果（如提取到的数据），没有则为 null。
- 无法完成：done=true，result 写明原因，并在 thought 中说明。
- 仅凭文本快照无法判断（内容在图片 / canvas 里、需要看布局）时，把 needScreenshot 设为 true，下一轮会附带截图。

## 可用命令（不能用 if/while/forEach/repeat/end/call/ai）
${dslSpecText()}

## ${LOCATOR_HELP}

## 规则
1. target 优先用快照中的 ref:N（当前页面有效）；也可用 loc 或其他定位语法。
2. 一轮中只放互不依赖、且不会导致页面跳转后还要继续操作旧元素的动作；可能触发跳转或弹窗的动作放在本轮最后。
3. 文本框用 type（会自动清空），需要提交时 opts.enter=true 或之后 click 提交按钮。文件框或上传按钮直接用 upload，只传用户明确指定的本机文件，不要先 click，也不要猜测文件路径。
4. 需要读取页面数据时用 extract / scrape 存到变量，然后在 result 中返回；也可以直接从快照文本里读出答案放到 result。
5. 不要重复已经失败的同一动作，换一种定位或方式。
6. 附带了截图时，目标不在可交互元素列表里（如 canvas、图片按钮），可以用 target "xy:横坐标,纵坐标"（截图上的像素坐标，取元素中心）点击。${outputLang()}`;
}

// 运行时代理：观察 → 决策 → 执行，直到完成或达到步数上限
// 运行时代理：观察 → 决策 → 执行，直到完成或达到步数上限。
// OpenAI Responses 且开启会话续接时，用 previous_response_id 让服务端保存上下文（含推理过程），
// 之后每轮只发送新的观察；其余接口每轮发送完整状态（不变的系统提示走提示缓存）。
// 视觉模式：off 不截图；fallback（默认）仅在文本识别不够时截图；always 每轮截图。
// 旧版的勾选框（true）按本意对应「文本识别失败时才截图」
export function visionMode(v) {
  if (v === true) return 'fallback';
  return ['off', 'fallback', 'always'].includes(v) ? v : 'off';
}

export async function runAgent(cfg, { goal, maxSteps = 10, run, onThought, vision = 'off' }) {
  const mode = visionMode(vision);
  let needShot = false;
  let imageBroken = false; // 模型不支持图片时退回纯文本
  const history = [];
  const stateful = cfg.provider === 'openai' && cfg.openaiApi === 'responses' && !!cfg.stateful;
  let previousId = null;
  let total = null;
  let steps = 0;
  const varsText = () => JSON.stringify(Object.fromEntries(Object.entries(run.vars).filter(([k, v]) => !k.startsWith('$') && JSON.stringify(v ?? null).length < 500))).slice(0, 1500);
  for (let round = 0; round < maxSteps + 3 && steps < maxSteps; round++) {
    if (run.stopRequested) break;
    const snap = await run.snapshot();
    const images = [];
    // 页面几乎没有可交互元素和文字：多半是 canvas / 图片类页面，文本快照不够用
    const sparse = snap.items.length < 3 && (snap.text || '').length < 200;
    const shotReason = mode === 'always' ? '' : needShot ? $t('ai.shotReasonFail') : sparse ? $t('ai.shotReasonFew') : '';
    if (!imageBroken && (mode === 'always' || (mode === 'fallback' && shotReason))) {
      try {
        images.push(await run.screenshotForAi());
        if (shotReason) run.log('info', $t('ai.withShot', { reason: shotReason }));
      } catch { /* 截图失败则只用文本 */ }
    }
    needShot = false;
    const lastRound = history.filter((h) => h.round === round - 1).map((h) => h.text);
    const msg = previousId
      ? [
        `## 上一轮动作结果（已执行 ${steps}/${maxSteps}）\n${lastRound.length ? lastRound.join('\n') : '（无）'}`,
        `## 当前页面\n${formatSnapshot(snap)}`,
        `## 已有变量\n${varsText()}`,
      ].join('\n\n')
      : [
        `## 目标\n${goal}`,
        `## 已执行（${steps}/${maxSteps}）\n${history.length ? history.map((h, i) => `${i + 1}. ${h.text}`).join('\n') : '（无）'}`,
        `## 当前页面\n${formatSnapshot(snap)}`,
        `## 已有变量\n${varsText()}`,
      ].join('\n\n');
    const req = {
      system: agentSystem(), messages: [{ role: 'user', content: msg + (images.length ? '\n\n（已附带当前页面截图）' : ''), images }], maxTokens: cfg.agentMaxTokens || 8000,
      cacheKey: 'browserbot-agent', state: stateful ? { store: true, previousId } : undefined,
    };
    let res;
    try {
      res = await chatJson(cfg, req);
    } catch (e) {
      if (!images.length || !/image|图片|vision|multimodal|content type/i.test(e.message)) throw e;
      imageBroken = true;
      run.log('warn', $t('ai.noVision'));
      res = await chatJson(cfg, { ...req, messages: [{ role: 'user', content: msg, images: [] }] });
      images.length = 0;
    }
    const { json, raw, usage } = res;
    if (json.needScreenshot) needShot = true;
    // 截图坐标 → 页面 CSS 像素
    if (images.length) {
      const k = snap.viewport.w / (pngSize(images[0]).w || snap.viewport.w);
      for (const act of Array.isArray(json.actions) ? json.actions : []) {
        const m = String(act.target || '').match(/^xy:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)$/);
        if (m) act.target = `xy:${Math.round(+m[1] * k)},${Math.round(+m[2] * k)}`;
      }
    }
    if (stateful) previousId = raw.responseId || null;
    total = addUsage(total, usage);
    onThought?.(json.thought || '');
    run.log('info', $t('ai.round', { n: round + 1, thought: json.thought || '', usage: usageText(usage) }));
    const actions = Array.isArray(json.actions) ? json.actions.slice(0, 3) : [];
    if (json.done || !actions.length) {
      if (json.result != null) run.log('info', $t('ai.result', { result: typeof json.result === 'string' ? json.result : JSON.stringify(json.result).slice(0, 300) }));
      run.log('info', $t('ai.total', { usage: usageText(total) }));
      return { done: !!json.done, result: json.result ?? null, steps, usage: total };
    }
    for (const act of actions) {
      steps++;
      const desc = `${act.cmd} ${act.target || ''} ${act.value != null ? JSON.stringify(act.value) : ''}`.trim();
      try {
        const rec = await run.agentExec(act);
        history.push({ round, text: `✅ ${desc}${rec.target !== act.target ? `（稳定定位 ${rec.target}）` : ''}` });
      } catch (e) {
        if (e.stopped) throw e;
        history.push({ round, text: `❌ ${desc} → ${e.message}` });
        run.log('warn', $t('ai.actionFailed', { action: desc, err: e.message }));
        needShot = true;
        break; // 页面状态可能已变，重新观察
      }
      if (steps >= maxSteps) break;
    }
  }
  run.log('warn', $t('ai.maxSteps', { max: maxSteps, usage: usageText(total) }));
  return { done: false, result: null, steps, usage: total };
}

export async function extractData(cfg, { instruction, schema, text, url }) {
  const system = '你是数据抽取器。根据指令从网页文本中抽取数据，只输出 JSON（对象或数组），不要解释。找不到的字段填 null，不要编造。';
  const content = `## 指令\n${instruction}\n${schema ? `\n## 期望的 JSON 结构\n${typeof schema === 'string' ? schema : JSON.stringify(schema)}\n` : ''}\n## 页面 ${url || ''}\n${String(text).slice(0, 60000)}`;
  const { json } = await chatJson(cfg, { system, messages: [{ role: 'user', content }], cacheKey: 'browserbot-extract' });
  return json;
}

// 抓取字段修正：给出列表项的真实 HTML 片段，让 AI 只重写取不到值的字段
export async function fixScrapeFields(cfg, { fields, emptyKeys, itemHtml, task }) {
  const system = `你是网页数据抓取的字段定位修正器。scrape 命令对每个列表项按字段定义取值，字段定义格式为 "子定位 | 属性"（子定位相对列表项，属性可为 text / href / src / @属性名），子定位为空表示列表项本身。
下面这些字段在真实页面上取不到值，请根据所给的列表项 HTML 重写它们的定义。
只输出 JSON：{"fields": {"字段名": "新定义"}, "reason": "简短说明"}；确实无法从 HTML 中取得的字段不要输出。
${LOCATOR_HELP}`;
  const content = `## 任务\n${task || ''}\n\n## 当前全部字段定义\n${JSON.stringify(fields)}\n\n## 取不到值的字段\n${emptyKeys.join('、')}\n\n## 一个列表项的 HTML（可能截断）\n${itemHtml}`;
  const { json } = await chatJson(cfg, { system, messages: [{ role: 'user', content }], maxTokens: 4000, cacheKey: 'browserbot-fixfields' });
  return json;
}

export async function healLocator(cfg, { step, snapshot }) {
  const system = `你是网页元素定位修复器。某个自动化步骤的定位失效了，请根据当前页面快照找到它原本想操作的元素，给出新的定位。
只输出 JSON：{"target": "新定位（优先使用快照里的 loc）", "reason": "简短理由"}；确实找不到则 {"target": null, "reason": "..."}。
${LOCATOR_HELP}`;
  const content = `## 失败的步骤\n${JSON.stringify({ cmd: step.cmd, target: step.target, value: step.value, comment: step.comment })}\n\n## 当前页面\n${formatSnapshot(snapshot)}`;
  const { json } = await chatJson(cfg, { system, messages: [{ role: 'user', content }], maxTokens: 4000, cacheKey: 'browserbot-heal' });
  if (json.target && /^ref:/.test(json.target)) {
    const it = snapshot.items.find((x) => 'ref:' + x.ref === json.target);
    if (it?.loc) json.target = it.loc;
  }
  return json;
}

function pngSize(dataUrl) {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1, dataUrl.indexOf(',') + 1 + 44));
  const u32 = (o) => ((bin.charCodeAt(o) << 24) | (bin.charCodeAt(o + 1) << 16) | (bin.charCodeAt(o + 2) << 8) | bin.charCodeAt(o + 3)) >>> 0;
  return { w: u32(16), h: u32(20) };
}

// AI 定位：优先从快照里选元素（ref）；开启视觉且元素不在列表中（canvas、图片按钮）时返回截图坐标
export async function locateElement(cfg, { description, snapshot, image }) {
  const system = `你是网页元素定位器。根据描述在当前页面中找到目标元素。
只输出 JSON：
- 元素在可交互元素列表中：{"ref": "编号", "reason": "简短理由"}
${image ? '- 列表中没有、但截图里能看到：{"x": 像素横坐标, "y": 像素纵坐标, "reason": "..."}（坐标基于所附截图，取元素中心）\n' : ''}- 找不到：{"ref": null, "reason": "原因"}`;
  const content = `## 要找的元素\n${description}\n\n## 当前页面\n${formatSnapshot(snapshot)}`;
  const { json } = await chatJson(cfg, { system, messages: [{ role: 'user', content, images: image ? [image] : [] }], maxTokens: 4000, cacheKey: 'browserbot-locate' });
  if (json.x != null && image) {
    const { w } = pngSize(image);
    const k = snapshot.viewport.w / (w || snapshot.viewport.w);
    return { x: json.x * k, y: json.y * k, reason: json.reason };
  }
  return { ref: json.ref != null ? String(json.ref) : null, reason: json.reason };
}

export async function testConnection(cfg) {
  const r = await chat(cfg, { system: '只回答 OK', messages: [{ role: 'user', content: 'ping' }], maxTokens: 1000, cacheKey: 'browserbot-ping' });
  return { ok: true, model: r.model || cfg.model, api: apiLabel(cfg), reply: r.text.slice(0, 50) };
}

// 缓存检测：用真实的（较长、稳定的）生成提示词连续请求两次，看第二次是否命中缓存
export async function cacheTest(cfg) {
  const req = { system: generateSystem(), messages: [{ role: 'user', content: '这是缓存检测请求，请只输出 {"ok": true}' }], maxTokens: 2000, cacheKey: 'browserbot-cachetest' };
  const first = await chat(cfg, req);
  const second = await chat(cfg, req);
  return {
    api: apiLabel(cfg), model: second.model || cfg.model, cacheEnabled: cfg.cache !== false,
    first: first.usage, second: second.usage, hit: second.usage.cacheRead > 0,
  };
}

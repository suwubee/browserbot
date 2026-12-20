// 本地 mock 模型服务：同时模拟 OpenAI Chat Completions、OpenAI Responses、Claude Messages 三种协议，
// 按系统提示词类型返回固定回答，并模拟提示缓存（同一前缀第二次请求计为命中），用于测试请求格式与 AI 流水线。
import { createServer } from 'node:http';

function reply(system, text) {
  if (system.includes('只回答 OK')) return 'OK';
  if (system.includes('流程生成器')) {
    return '好的，流程如下：\n```json\n' + JSON.stringify({
      name: '登录', steps: [
        { cmd: 'type', target: '#username', value: 'dave' },
        { cmd: 'type', target: '@name=password', value: '123' },
        { cmd: 'click', target: '@data-testid=submit' },
      ],
    }) + '\n```';
  }
  if (system.includes('操作代理')) {
    // 有页面快照里的"用户名"输入框且还没执行过动作 → 填写并提交；否则完成
    if (/已执行（0\//.test(text)) {
      const u = text.match(/\[(\d+)\] input[^\n]*"用户名"/)?.[1];
      const s = text.match(/\[(\d+)\] button[^\n]*"提交"/)?.[1];
      return JSON.stringify({ thought: '填写并提交', actions: [{ cmd: 'type', target: 'ref:' + u, value: 'erin' }, { cmd: 'click', target: 'ref:' + s }], done: false });
    }
    return JSON.stringify({ thought: '已完成', actions: [], done: true, result: '已提交' });
  }
  if (system.includes('数据抽取器')) return JSON.stringify({ menus: ['菜单A', '菜单B'] });
  if (system.includes('网页元素定位器')) {
    const ref = text.match(/\[(\d+)\] button[^\n]*"提交"/)?.[1];
    return JSON.stringify(ref ? { ref, reason: '提交按钮' } : { ref: null, reason: '没找到' });
  }
  if (system.includes('任务规划器')) return JSON.stringify(PLAN);
  if (system.includes('流程整理器')) return JSON.stringify(reorg(text));
  if (system.includes('缓存检测') || text.includes('缓存检测')) return '{"ok": true}';
  return '{}';
}

// 任务规划器的固定回答：两个片段 + 一个串联工作流
const PLAN = {
  name: '商品采集工作流',
  desc: '搜索 → 列表抓取 → 详情补充',
  segments: [
    { key: 'search', name: '搜索商品', goal: '在首页输入关键词并搜索', inputs: [{ name: 'keyword', desc: '关键词' }], outputs: [], startUrl: 'http://127.0.0.1:17380/form.html' },
    { key: 'collect', name: '抓取列表', goal: '抓取当前列表页所有商品标题与链接', inputs: [], outputs: [{ name: 'items', desc: '商品数组' }] },
  ],
  workflow: [
    { cmd: 'call', target: 'search', opts: { args: { keyword: '${keyword}' } } },
    { cmd: 'call', target: 'collect', value: 'items' },
    { cmd: 'log', value: '共 ${len(items)} 条' },
  ],
  vars: { keyword: '耳机' },
};

// 流程整理器的固定回答：把"录入用户"流程整理成参数化片段 + 工作流（from 指向提示词里的原流程 id）
function reorg(text) {
  const id = text.match(/"id":"([^"]+)","name":"录入用户"/)?.[1];
  return {
    name: '整理后的录入工作流', desc: '参数化录入', summary: '把写死的用户名改成参数，去掉多余的等待',
    vars: { user: 'amy' },
    segments: [{
      key: 'fill', name: '填写并提交', goal: '在表单页填写用户名并提交，读取结果', startUrl: 'http://127.0.0.1:17380/form.html', from: id ? [id] : [],
      inputs: [{ name: 'user', desc: '用户名', default: 'amy' }], outputs: [{ name: 'out', desc: '提交结果' }],
      steps: [{ cmd: 'type', target: '#username', value: '${user}' }, { cmd: 'click', target: '@data-testid=submit' }, { cmd: 'extract', target: '#out', value: 'out' }],
    }],
    workflow: [{ cmd: 'call', target: 'fill' }, { cmd: 'log', value: '结果 ${out}' }],
    notes: ['原流程中的 wait 2000 已删除'],
  };
}

export function startMockLLM(port = 17381) {
  const state = { url: `http://127.0.0.1:${port}/v1`, base: `http://127.0.0.1:${port}`, last: '', calls: 0, requests: [] };
  const seen = new Set();
  const conversations = new Map(); // response id → developer 提示（模拟服务端会话）
  let respSeq = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      state.calls++;
      const j = JSON.parse(body || '{}');
      const path = new URL(req.url, 'http://x').pathname;
      state.requests.push({ path, headers: req.headers, body: j });
      const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const cachedFor = (prefix, cacheable) => {
        const hit = cacheable && seen.has(prefix);
        if (cacheable) seen.add(prefix);
        return hit;
      };

      if (path === '/v1/messages') {
        const system = (j.system || []).map((b) => b.text).join('');
        const user = j.messages?.[j.messages.length - 1];
        const text = (user?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
        state.last = text;
        const cacheable = !!j.system?.[0]?.cache_control;
        const hit = cachedFor('anthropic:' + system, cacheable);
        return send({
          id: 'msg_1', type: 'message', role: 'assistant', model: j.model, stop_reason: 'end_turn',
          content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: reply(system, text) }],
          usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: hit ? 3000 : 0, cache_creation_input_tokens: cacheable && !hit ? 3000 : 0 },
        });
      }

      if (path === '/v1/responses') {
        const items = j.input || [];
        const dev = items.find((x) => x.role === 'developer');
        const system = dev ? dev.content.map((c) => c.text).join('') : conversations.get(j.previous_response_id) || '';
        const user = [...items].reverse().find((x) => x.role === 'user');
        const text = (user?.content || []).filter((c) => c.type === 'input_text').map((c) => c.text).join('');
        state.last = text;
        const id = 'resp_' + ++respSeq;
        conversations.set(id, system);
        // 有服务端会话时：上一轮内容全部命中缓存；否则按 prompt_cache_key + 前缀判断
        const hit = j.previous_response_id ? conversations.has(j.previous_response_id) : cachedFor('resp:' + j.prompt_cache_key + system, !!j.prompt_cache_key);
        return send({
          id, object: 'response', status: 'completed', model: j.model,
          output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply(system, text) }] }],
          usage: { input_tokens: 3200, output_tokens: 40, input_tokens_details: { cached_tokens: hit ? 3072 : 0 } },
        });
      }

      // Chat Completions
      const system = j.messages?.find((m) => m.role === 'system');
      const sysText = typeof system?.content === 'string' ? system.content : (system?.content || []).map((p) => p.text).join('');
      const user = [...(j.messages || [])].reverse().find((m) => m.role === 'user');
      const text = typeof user?.content === 'string' ? user.content : (user?.content || []).map((p) => p.text || '').join('');
      state.last = text;
      const hit = cachedFor('chat:' + sysText, true);
      return send({ model: j.model, choices: [{ message: { role: 'assistant', content: reply(sysText, text) } }], usage: { prompt_tokens: 3200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: hit ? 3072 : 0 } } });
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(Object.assign(state, { close: () => server.close() }))));
}

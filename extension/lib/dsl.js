// 流程 DSL 规范：命令表是唯一事实来源 —— 编辑器下拉、校验、AI 提示词都从这里生成。
//
// 一个流程（Flow）：
// { id, name, desc, vars: {k: v}, settings: {engine, timeout, human, humanPace}, steps: [Step] }
// 一个步骤（Step）：
// { cmd, target, value, opts: {...}, comment, disabled, targets: [备选定位] }
import { $t } from '../i18n/i18n.js';
import { normalizeScope } from './scope.js';

export const COMMANDS = {
  // 导航 / 标签页
  open:        { cat: 'nav',  target: 'URL', desc: '在当前标签页打开网址', opts: { newTab: '是否在新标签打开' } },
  back:        { cat: 'nav',  desc: '后退' },
  forward:     { cat: 'nav',  desc: '前进' },
  reload:      { cat: 'nav',  desc: '刷新' },
  newTab:      { cat: 'nav',  target: 'URL(可选)', desc: '新建标签页并切换过去' },
  switchTab:   { cat: 'nav',  target: '序号(从1起) / URL 片段 / 标题片段', desc: '切换到指定标签页' },
  closeTab:    { cat: 'nav',  desc: '关闭当前标签页并回到上一个' },
  waitUrl:     { cat: 'nav',  value: 'URL 片段或 /正则/', desc: '等待地址栏匹配' },

  // 交互（engine=cdp 时为真实鼠标键盘事件，isTrusted=true）
  click:       { cat: 'act',  target: '定位', desc: '点击', opts: { button: 'left|right|middle', offset: '[x,y] 相对元素左上角', force: '被遮挡时也强制点击', waitNav: '点击后等待页面跳转完成' } },
  dblclick:    { cat: 'act',  target: '定位', desc: '双击' },
  rightClick:  { cat: 'act',  target: '定位', desc: '右键' },
  hover:       { cat: 'act',  target: '定位', desc: '鼠标悬停' },
  type:        { cat: 'act',  target: '定位', value: '文本', desc: '输入文本（默认先清空）', opts: { clear: '默认 true', enter: '输入后回车', delay: '每个字符间隔 ms' } },
  press:       { cat: 'act',  target: '定位(可选，先聚焦)', value: '按键，如 Enter / Tab / Escape / Mod+A / Shift+Tab', desc: '按键或组合键' },
  select:      { cat: 'act',  target: '<select> 定位', value: '选项文本或 value', desc: '选择下拉选项' },
  check:       { cat: 'act',  target: '定位', desc: '勾选复选框/单选框（已勾选则跳过）' },
  uncheck:     { cat: 'act',  target: '定位', desc: '取消勾选' },
  scroll:      { cat: 'act',  target: '定位(可选)', value: 'top / bottom / 像素(+下 -上)', desc: '滚动页面，或把元素滚到可见' },
  drag:        { cat: 'act',  target: '起点定位', value: '终点定位', desc: '拖拽（需 cdp 引擎）' },
  upload:      { cat: 'act',  target: '文件输入框、关联标签或上传按钮', value: '本机绝对路径或路径数组，面板留空可选文件', desc: '选择上传文件（CDP），无需先点击', opts: { success: '自动上传后出现的成功提示定位，省略时仅选择文件', failure: '与 success 配合，出现该提示即报错' } },

  // 等待 / 断言
  wait:        { cat: 'wait', value: '毫秒', desc: '固定等待' },
  waitFor:     { cat: 'wait', target: '定位', value: 'visible|hidden|attached|detached|enabled', desc: '等待元素达到某状态' },
  assert:      { cat: 'wait', target: '定位(可选)', value: '包含文本 或 =表达式', desc: '断言，失败即报错' },
  waitUser:    { cat: 'wait', value: '提示文字', desc: '暂停并等待人工处理（验证码、扫码登录等），在面板点「继续」后接着执行' },

  // 数据
  extract:     { cat: 'data', target: '定位', value: '变量名', desc: '提取元素数据到变量', opts: { prop: 'text|html|value|href|src|@属性名|count|table', all: '提取所有匹配为数组' } },
  scrape:      { cat: 'data', target: '列表项定位', value: '变量名', desc: '批量抓取列表为对象数组', opts: { fields: '{字段: "子定位 | 属性"}；"| @data-id" 取列表项自身属性；也可写 {loc, prop, match: 正则}', limit: '最多条数', append: '追加到已有数组(翻页用)' } },
  set:         { cat: 'data', target: '变量名', value: '值；以 = 开头为表达式，如 =count+1', desc: '设置变量' },
  eval:        { cat: 'data', target: '变量名(可选)', value: 'JS 代码（页面主环境执行，可 return）', desc: '在页面执行 JS' },
  log:         { cat: 'data', value: '文本，可含 ${变量}', desc: '输出日志' },
  screenshot:  { cat: 'data', target: '定位(可选，截元素)', value: '变量名 或 文件名.png', desc: '截图' },
  export:      { cat: 'data', target: '变量名', value: '文件名.csv / .json', desc: '导出数据并下载' },
  request:     { cat: 'data', target: 'URL', value: '变量名', desc: '发请求，结果存入变量；默认在页面环境发出（自动带当前登录态 cookie）', opts: { method: 'GET|POST…', headers: '{}', body: '字符串或对象(自动 JSON)', type: 'json|text，默认自动', via: 'page（默认）| extension：从插件后台发出，不受页面跨域限制，用于钉钉/飞书等 webhook' } },
  saveVar:     { cat: 'data', target: '名称', value: '值；以 = 开头为表达式', desc: '持久保存一个值，跨运行保留（如上次的粉丝数）' },
  loadVar:     { cat: 'data', target: '名称', value: '读入的变量名(默认同名)', desc: '读取持久保存的值，不存在时为 null' },
  appendData:  { cat: 'data', target: '数据集名称', value: '一行数据，如 ={followers: n}', desc: '向持久数据集追加一行（自动加 time 列），在「日志 / 数据」页查看和导出', opts: { max: '最多保留行数，默认 10000' } },
  notify:      { cat: 'data', target: '标题', value: '内容', desc: '发送系统通知（如监控到变化时）' },
  cookies:     { cat: 'data', value: '变量名', desc: '读取当前网站的 cookies（数组）', opts: { url: '指定网址，默认当前页' } },
  download:    { cat: 'data', target: 'URL 或 元素定位(取 href/src)', value: '保存文件名(可选)', desc: '下载文件并等待完成，结果在 $download' },
  waitDownload:{ cat: 'data', value: '变量名(默认 $download)', desc: '等待本次运行中由点击等触发的下一个下载完成', opts: { timeout: '默认 60000' } },

  // 网络（智能引擎用页面挂钩，不接管页面；cdp / remote 引擎用 CDP Network 域）
  listen:      { cat: 'net',  target: 'URL 片段或 /正则/（空=全部）', desc: '开始监听网络（先监听，再做触发请求的操作）', opts: { method: 'GET|POST', types: '默认 XHR,Fetch 的完整响应；EventSource：逐条收 SSE 消息（含 fetch / XHR 的 text/event-stream 流）；WebSocket：逐条收发送和接收的帧；Document 等其他类型需 CDP' } },
  waitPacket:  { cat: 'net',  target: 'URL 片段(可选)', value: '变量名', desc: '等待匹配的数据包。完整响应：url / method / status / headers / reqHeaders / postData / body（JSON 自动解析，SSE 解析为事件数组，NDJSON 解析为数组）；SSE 消息与 WebSocket 帧：type / event / dir / data', opts: { count: '等 N 个，结果为数组', all: '立即取走已收到的全部匹配包（数组，可为空）', fitCount: 'false：超时不报错，返回已收到的', pick: '只取内容（body / data）中的路径，如 data.items；多个包各取到数组时合并为一个数组', types: '只要某类包，如 EventSource', timeout: '默认 15000' } },
  stopListen:  { cat: 'net',  desc: '停止监听（智能引擎下页面恢复原生的 fetch / XHR 等）' },
  dialog:      { cat: 'net',  value: 'accept|dismiss', desc: '设置 alert/confirm/prompt 的自动处理方式', opts: { text: 'prompt 输入内容' } },
  initJs:      { cat: 'net', value: 'JS 代码', desc: '之后每次加载页面时，在页面自身脚本之前注入执行（需 cdp）' },

  // 流程控制
  if:          { cat: 'flow', value: '表达式', desc: '条件开始', block: 'open' },
  elseIf:      { cat: 'flow', value: '表达式', desc: '否则如果', block: 'mid' },
  else:        { cat: 'flow', desc: '否则', block: 'mid' },
  while:       { cat: 'flow', value: '表达式', desc: '循环（条件为真时）', block: 'open', opts: { max: '最大循环次数，默认 1000' } },
  forEach:     { cat: 'flow', target: '数组变量名或 =表达式', value: '每项的变量名(默认 item)', desc: '遍历数组', block: 'open' },
  repeat:      { cat: 'flow', value: '次数', desc: '重复 N 次（$index 从 0 起）', block: 'open' },
  end:         { cat: 'flow', desc: '结束 if / while / forEach / repeat', block: 'close' },
  break:       { cat: 'flow', desc: '跳出循环' },
  continue:    { cat: 'flow', desc: '进入下一轮循环' },
  call:        { cat: 'flow', target: '流程 / 片段名称', value: '接收输出的变量名(可选)', desc: '调用另一个流程或片段；片段声明了参数/输出时在独立作用域运行', opts: { args: '{参数名: 值或 ${变量}}' } },
  comment:     { cat: 'flow', value: '备注', desc: '注释行，不执行' },

  // AI（运行时调用大模型）
  ai:          { cat: 'ai',   value: '自然语言指令', desc: 'AI 观察页面并自主完成该指令', opts: { maxSteps: '最多动作数，默认 10' } },
  aiExtract:   { cat: 'ai',   target: '范围定位(可选)', value: '变量名', desc: 'AI 按描述从页面抽取结构化数据', opts: { instruction: '要抽取什么', schema: '期望的 JSON 结构示例' } },
  aiClick:     { cat: 'ai', value: '元素描述，如“右上角的购物车图标”', desc: 'AI 根据描述找到元素并点击（开启视觉时可识别 canvas/图片按钮）' },
};

export const CATEGORIES = {
  nav: '导航', act: '交互', wait: '等待/断言', data: '数据', net: '网络', flow: '流程控制', ai: 'AI',
};

// 命令别名：兼容其它工具常见的叫法，导入时自动规范化
export const ALIASES = {
  get: 'open', input: 'type', sendKeys: 'press', clickAndWait: 'click', mouseOver: 'hover',
  pause: 'wait', waitForElementVisible: 'waitFor', waitForElementPresent: 'waitFor',
  storeText: 'extract', storeAttribute: 'extract', store: 'set', executeScript: 'eval',
  echo: 'log', selectFrame: 'comment', elseif: 'elseIf', endIf: 'end', endWhile: 'end',
  times: 'repeat', captureScreenshot: 'screenshot', '#': 'comment',
};

export const LOCATOR_HELP = `定位语法（支持 shadow-root、同源及跨域 iframe）
  #id            id 等于（#:x 包含, #^x 开头, #$x 结尾）
  .cls           含有该 class
  @attr=v        属性等于；@attr:v 包含；@attr^v 开头；@attr$v 结尾；@attr 存在
  @@a=1@@b=2     多条件且；@|a=1@|b=2 或；@!a=1 非
  text=登录      文本完全等于；text:登录 包含；text^ 开头；text$ 结尾
  登录           无前缀 = 文本包含（同 text:）；明显的 CSS 写法（如 div.item > a）先按 CSS 匹配，匹配不到再按文本
  tag:button@@text():提交@@class:primary   标签 + 条件
  role:button@name=提交                     ARIA 角色 + 可访问名称
  css:div.list > a   CSS 选择器（c: 也可）
  xpath://a[1]       XPath（x: 也可，以 / 开头自动识别）
  A >> B             链式：在 A 内找 B；A 为 iframe 时进入其文档
  #frame >> #submit  优先查主页面，再查可见子页面。多个 iframe 匹配时使用快照中的完整路径
  A >> nth=2         取第 2 个（-1 为最后一个）
  A >> parent / parent=2 / next / prev / child=1 / children   相对定位：父级、后/前一个兄弟、子元素
  ref:12             AI 快照中的元素编号（仅当次会话有效）`;

// 提取文字的元素，文字本身会变：不用「按文字找」的定位，改用位置和属性
export function locByPlace({ loc, alts = [] }) {
  const all = [loc, ...alts].filter(Boolean);
  const list = all.filter((l) => !/^(text=|tag:\w+@text\(\)=)/.test(l.split(' >> ').pop()));
  const use = list.length ? list : all;
  return { loc: use[0], alts: use.slice(1) };
}

export function normalizeStep(s) {
  if (!s || typeof s !== 'object') return null;
  // 兼容三列式宏 {Command, Target, Value}
  let cmd = s.cmd ?? s.command ?? s.Command ?? '';
  cmd = ALIASES[cmd] || cmd;
  const step = {
    cmd,
    target: str(s.target ?? s.Target),
    value: str(s.value ?? s.Value),
  };
  const opts = s.opts && typeof s.opts === 'object' ? { ...s.opts } : {};
  if (Object.keys(opts).length) step.opts = opts;
  if (s.comment || s.Description) step.comment = String(s.comment || s.Description);
  if (s.disabled) step.disabled = true;
  if (s.bp) step.bp = true;
  const alts = s.targets || s.Targets;
  if (Array.isArray(alts) && alts.length) step.targets = alts.map(String).filter((t) => t && t !== step.target);
  if (!step.targets?.length) delete step.targets;
  // 宏的定位前缀转换为本插件语法
  step.target = convertMacroLocator(step.target);
  return step;
}

function str(v) {
  if (v == null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// 文件路径由浏览器所在的操作系统解析。数组可以保留文件名中的分号。
export function uploadPaths(value, os) {
  let paths = value;
  if (typeof paths === 'string') {
    if (paths.trim().startsWith('[')) {
      try { paths = JSON.parse(paths); } catch { throw new Error($t('run.filePath')); }
    } else {
      paths = paths.split(/[;\r\n]+/).map((s) => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    }
  }
  const valid = (p) => typeof p === 'string' && !p.includes('\0') && (os === 'win'
    ? /^[a-z]:[\\/]/i.test(p) && !/^[a-z]:[\\/]fakepath[\\/]/i.test(p)
    : p.startsWith('/'));
  if (!Array.isArray(paths) || !paths.length || !paths.every(valid)) throw new Error($t('run.filePath'));
  return paths;
}

export function convertMacroLocator(t) {
  if (!t) return t;
  const m = t.match(/^(id|name|css|xpath|linkText|link|partialLinkText)=([\s\S]*)$/);
  if (!m) return t;
  const [, k, v] = m;
  switch (k) {
    case 'id': return '#' + v;
    case 'name': return '@name=' + v;
    case 'css': return 'css:' + v;
    case 'xpath': return 'xpath:' + v;
    case 'linkText': case 'link': return 'tag:a@text()=' + v;
    case 'partialLinkText': return 'tag:a@text():' + v;
  }
  return t;
}

export function normalizeFlow(f) {
  if (!f || typeof f !== 'object') throw new Error($t('dsl.notObject'));
  // 宏文件: {Name, Commands}
  const rawSteps = f.steps || f.Commands || f.commands || [];
  if (!Array.isArray(rawSteps)) throw new Error($t('dsl.stepsNotArray'));
  return {
    id: f.id || genId(),
    name: String(f.name || f.Name || $t('dsl.untitled')),
    desc: f.desc ? String(f.desc) : '',
    vars: f.vars && typeof f.vars === 'object' ? f.vars : {},
    settings: f.settings && typeof f.settings === 'object' ? f.settings : {},
    steps: rawSteps.map(normalizeStep).filter(Boolean),
    ...(f.schedule && typeof f.schedule === 'object' ? { schedule: f.schedule } : {}),
    ...(normalizeScope(f.scope) ? { scope: normalizeScope(f.scope) } : {}),
    // 片段 / 工作流契约：类型、目标说明、起始页、输入参数、输出变量
    ...(['segment', 'workflow'].includes(f.kind) ? { kind: f.kind } : {}),
    ...(f.goal ? { goal: String(f.goal) } : {}),
    ...(f.startUrl ? { startUrl: String(f.startUrl) } : {}),
    ...(normVarList(f.params, true).length ? { params: normVarList(f.params, true) } : {}),
    ...(normVarList(f.outputs).length ? { outputs: normVarList(f.outputs) } : {}),
    updatedAt: f.updatedAt || Date.now(),
  };
}

// [{name, desc, default, secret}]；也接受字符串数组。secret：密码等，运行表单用密码框、不保存为默认值
function normVarList(list, withDefault = false) {
  if (!Array.isArray(list)) return [];
  return list.map((p) => {
    if (typeof p === 'string') return { name: p };
    if (!p || !p.name) return null;
    const o = { name: String(p.name) };
    if (p.desc) o.desc = String(p.desc);
    if (withDefault && p.default !== undefined && p.default !== '') o.default = p.default;
    if (withDefault && p.secret) o.secret = true;
    return o;
  }).filter(Boolean);
}

// 结构校验：返回 { errors: [{i, msg}], blocks: Map(openIndex -> {mids, end}) }
export function validateFlow(flow) {
  const errors = [];
  const stack = [];
  const blocks = new Map();
  flow.steps.forEach((s, i) => {
    if (s.disabled) return;
    const spec = COMMANDS[s.cmd];
    if (!spec) { errors.push({ i, msg: $t('dsl.unknownCmd', { cmd: s.cmd }) }); return; }
    const needTarget = spec.target && !spec.target.includes('可选');
    if (needTarget && !s.target && !(s.cmd === 'open' && s.value)) errors.push({ i, msg: $t('dsl.missingTarget', { cmd: s.cmd }) });
    if (spec.block === 'open') {
      const b = { cmd: s.cmd, mids: [], end: -1 };
      blocks.set(i, b);
      stack.push(i);
    } else if (spec.block === 'mid') {
      const top = stack[stack.length - 1];
      if (top == null || blocks.get(top).cmd !== 'if') errors.push({ i, msg: $t('dsl.midOutsideIf', { cmd: s.cmd }) });
      else blocks.get(top).mids.push(i);
    } else if (spec.block === 'close') {
      const top = stack.pop();
      if (top == null) errors.push({ i, msg: $t('dsl.extraEnd') });
      else blocks.get(top).end = i;
    } else if (s.cmd === 'break' || s.cmd === 'continue') {
      if (!stack.some((j) => blocks.get(j).cmd !== 'if')) errors.push({ i, msg: $t('dsl.loopOnly', { cmd: s.cmd }) });
    }
  });
  for (const i of stack) errors.push({ i, msg: $t('dsl.missingEnd', { cmd: flow.steps[i].cmd }) });
  return { errors, blocks };
}

export function genId() {
  return 'f_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// 给 AI 的 DSL 说明（生成提示词时使用）
export function dslSpecText() {
  const lines = [];
  for (const [cat, label] of Object.entries(CATEGORIES)) {
    lines.push(`# ${label}`);
    for (const [name, c] of Object.entries(COMMANDS)) {
      if (c.cat !== cat) continue;
      const parts = [`- ${name}: ${c.desc}`];
      if (c.target) parts.push(`target=${c.target}`);
      if (c.value) parts.push(`value=${c.value}`);
      if (c.opts) parts.push(`opts={${Object.entries(c.opts).map(([k, v]) => `${k}: ${v}`).join('; ')}}`);
      lines.push(parts.join(' | '));
    }
  }
  return lines.join('\n');
}

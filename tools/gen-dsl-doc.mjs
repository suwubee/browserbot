// 由命令表生成 docs/DSL.md（命令表是唯一事实来源：编辑器、校验、AI 提示词、本文档共用）
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS, CATEGORIES, LOCATOR_HELP, ALIASES } from '../extension/lib/dsl.js';
import { EXPR_FUNCS } from '../extension/lib/expr.js';

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');
const out = [
  '# BrowserBot 流程 DSL 参考',
  '',
  '> 本文件由 `node tools/gen-dsl-doc.mjs` 根据 `extension/lib/dsl.js` 的命令表自动生成，请勿手改。',
  '',
  '## 流程结构',
  '',
  '```json',
  JSON.stringify({
    id: 'f_xxx', name: '流程名', desc: '说明', kind: 'segment | workflow（可选）',
    goal: '片段目标（可选）', startUrl: '片段起始页（可选）',
    params: [{ name: 'keyword', desc: '关键词', default: '耳机' }], outputs: [{ name: 'items', desc: '商品数组' }],
    vars: { pages: 3 }, settings: { engine: 'cdp', timeout: 10000 },
    schedule: { enabled: false, mode: 'interval | daily', every: 60, at: '09:00' },
    steps: [{ cmd: 'click', target: 'text=登录', value: '', opts: { timeout: 5000, optional: true }, targets: ['#login'], comment: '说明' }],
  }, null, 2),
  '```',
  '',
  '- `target`：定位或命令参数；`value`：值；`opts`：选项；`targets`：备选定位（主定位失败时依次尝试）。',
  '- 通用选项（所有命令）：`timeout`（等待元素，毫秒）、`stepTimeout`（本步最长时间，毫秒，超时即中止）、`optional`（失败跳过）、`retry`（重试次数）、`index`（第几个匹配，1 起，负数倒数）、`frame`（跨域 iframe 的 URL 片段）、`engine`（`cdp` / `remote` / `dom`）。',
  '- 字符串中用 `${表达式}` 插值；`set` 的 value 以 `=` 开头时按表达式求值；`if` / `while` / `elseIf` 的 value 是表达式。',
  '',
  '## 命令',
  '',
];
for (const [cat, label] of Object.entries(CATEGORIES)) {
  out.push(`### ${label}`, '', '| 命令 | 说明 | target | value | opts |', '|---|---|---|---|---|');
  for (const [name, c] of Object.entries(COMMANDS)) {
    if (c.cat !== cat) continue;
    const opts = c.opts ? Object.entries(c.opts).map(([k, v]) => `\`${k}\` ${esc(v)}`).join('<br>') : '';
    out.push(`| \`${name}\` | ${esc(c.desc)} | ${esc(c.target || '')} | ${esc(c.value || '')} | ${opts} |`);
  }
  out.push('');
}
out.push('## 定位语法', '', '```', LOCATOR_HELP, '```', '');
out.push('## 表达式', '', '安全子集（不使用 eval）：字面量、变量、成员访问 `a.b` / `a[0]`、算术、比较、`&&` `||` `!` `??`、三元、数组 / 对象字面量、白名单字符串 / 数组方法（`includes`、`startsWith`、`slice`、`split`、`join`、`replace` 等）。', '');
out.push('内置函数：' + EXPR_FUNCS.map((f) => '`' + f + '()`').join('、'), '');
out.push('内置变量：`$url`、`$title`、`$tabId`、`$index`（循环序号）、`$error`（最近错误）、`$dialog`（最近对话框文字）、`$download`（最近下载）、`$ai`（AI 代理结果）、`$aiUsage`、`$runId`。', '');
out.push('## 兼容别名', '', '导入宏文件或沿用其它常见叫法时自动转换：', '', Object.entries(ALIASES).map(([a, b]) => `\`${a}\` → \`${b}\``).join('，'), '');
out.push('宏的定位前缀自动转换：`id=` → `#`，`name=` → `@name=`，`css=` → `css:`，`xpath=` → `xpath:`，`linkText=` → `tag:a@text()=`。', '');
writeFileSync(fileURLToPath(new URL('../docs/DSL.md', import.meta.url)), out.join('\n'));
console.log('docs/DSL.md written');

// 开发者文档数据与本机服务的界面辅助：给 AI 编程工具的参考提示词、MCP 接入配置、安装命令、MCP 工具与 HTTP 方法说明。
// 面板「设置 → 本机桥接」与开发者 API 页（devapi.html）共用；文字都在语言包的 dev.* / devapi.* / bridgeUi.* 下。
import { $t, tOr } from '../i18n/i18n.js';
import { COMMANDS, LOCATOR_HELP } from '../lib/dsl.js';

export const DEFAULT_PORT = 17310;
export const mcpUrl = (port = DEFAULT_PORT) => `http://127.0.0.1:${port}/mcp`;
const dirOf = (p) => p.replace(/[\\/][^\\/]*$/, '');

// Python 客户端 browserbot.py 所在目录（从开发者 API 页下载的位置）
export function pythonDirOf(st) {
  const f = st?.bridgeFiles?.python;
  return f?.path && f.exists !== false ? dirOf(f.path) : '';
}

// ---------- 本机服务：程序下载、一次性安装命令、状态文字 ----------

// 当前电脑对应的服务程序（插件包 bridge/bin/ 下）
export async function bridgePlatform() {
  const { os, arch } = await chrome.runtime.getPlatformInfo();
  const goos = { mac: 'darwin', win: 'windows' }[os] || 'linux';
  const goarch = goos !== 'windows' && /arm/.test(arch) ? 'arm64' : 'amd64';
  const ext = goos === 'windows' ? '.exe' : '';
  return {
    os,
    label: `${{ darwin: 'macOS', windows: 'Windows', linux: 'Linux' }[goos]} ${goarch === 'arm64' ? 'arm64' : 'x64'}`,
    resource: `bridge/bin/browserbot-bridge-${goos}-${goarch}${ext}`,
    filename: `BrowserBot/browserbot-bridge${ext}`,
  };
}

// 保存插件自带的文件到 下载目录/BrowserBot/。扩展自身的网址不能直接交给下载接口，先转成 blob。
// 用 <a download> 下载，文件名就是 Chrome 给出的默认名。下载管理类扩展常按默认名重新指定文件名，会盖掉
// chrome.downloads.download 的 filename，而 blob 地址的默认名是随机 ID（Windows 上没有 .exe 就运行不了）。
// 下载期间我们也参与指定文件名：放进 BrowserBot/ 并覆盖旧文件；别的扩展优先时文件名仍然正确。
// Chrome 认为文件可能有害时（Windows 上没有签名的 .exe 都会这样）调用一次 onDanger(id)，然后一直等用户选择「保留」或「舍弃」
const SAFE = ['safe', 'accepted', 'allowlistedByPolicy', 'deepScannedSafe'];
const SCANNING = ['asyncScanning', 'asyncLocalPasswordScanning'];
const BLOCKED = ['FILE_BLOCKED', 'FILE_SECURITY_CHECK_FAILED', 'FILE_VIRUS_INFECTED'];
const downloadError = (code) => (BLOCKED.includes(code) ? $t('bg.bridgeFileBlocked', { err: code })
  : code === 'USER_CANCELED' ? $t('bg.bridgeFileCanceled') : $t('bg.bridgeFileFailed', { err: code }));

export async function saveExtensionFile(resource, filename, onDanger) {
  const res = await fetch(chrome.runtime.getURL(resource)).catch(() => null);
  if (!res?.ok) throw new Error($t('bg.bridgeFileMissing', { file: resource.split('/').pop() }));
  const url = URL.createObjectURL(await res.blob());
  let onCreated;
  const created = new Promise((resolve) => {
    onCreated = (item) => { if (item.url === url) resolve(item.id); };
    chrome.downloads.onCreated.addListener(onCreated);
  });
  const decide = (item, suggest) => (item.url === url ? suggest({ filename, conflictAction: 'overwrite' }) : suggest());
  chrome.downloads.onDeterminingFilename.addListener(decide);
  try {
    Object.assign(document.createElement('a'), { href: url, download: filename.split('/').pop() }).click();
    // 页面发起的下载被浏览器拦下时（例如禁止自动下载），改用下载接口
    const id = await Promise.race([created, new Promise((r) => setTimeout(r, 5000))])
      ?? await chrome.downloads.download({ url, filename, conflictAction: 'overwrite', saveAs: false });
    let end = Date.now() + 120000;
    let seen = false;
    let warned = false;
    for (;;) {
      const [it] = await chrome.downloads.search({ id });
      if (!it && seen) throw new Error($t('bg.bridgeFileCanceled')); // 在 Chrome 的提示里选了「舍弃」：下载记录被删除
      seen ||= !!it;
      if (it?.state === 'complete') return { id, path: it.filename };
      if (it?.state === 'interrupted') throw new Error(downloadError(it.error));
      if (it?.danger && !SAFE.includes(it.danger)) {
        if (!warned && !SCANNING.includes(it.danger)) { warned = true; onDanger?.(id, it.danger); }
        end = Date.now() + 120000; // 等用户选择，不算超时
      }
      if (Date.now() > end) throw new Error($t('bg.bridgeFileTimeout'));
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    chrome.downloads.onCreated.removeListener(onCreated);
    chrome.downloads.onDeterminingFilename.removeListener(decide);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

// 下载本机服务程序并登记（call：页面与后台的 RPC）
export async function downloadService(call, onDanger) {
  const plat = await bridgePlatform();
  const r = await saveExtensionFile(plat.resource, plat.filename, onDanger);
  await call('bridgeFileSaved', { file: 'bridge', id: r.id, path: r.path, os: plat.os });
  return { ...r, os: plat.os };
}

// 「下载本机服务」按钮（面板与开发者 API 页共用）。按钮不会因为等待而一直变灰：Chrome 认为程序可能有害时，
// 弹出它的「保留 / 舍弃」确认，这时再点按钮会重新弹出确认；进度、提示与错误交给 show(text, kind, openDownloads)
// 显示在按钮下方（toast 几秒就消失，来不及看清）。成功时返回保存的文件，否则返回 null
const pendingDl = { busy: false, id: null };
export async function runServiceDownload(call, show) {
  if (pendingDl.busy) {
    if (pendingDl.id != null) chrome.downloads.acceptDanger(pendingDl.id).catch(() => {});
    return null;
  }
  pendingDl.busy = true;
  show($t('dev.downloading'), '');
  try {
    const f = await downloadService(call, (id) => {
      pendingDl.id = id;
      show($t('dev.keepDanger'), 'warn', true);
      chrome.downloads.acceptDanger(id).catch(() => {}); // 侧边栏等不可见的页面里会失败：用户可在下载列表中选择
    });
    show($t('dev.downloaded', { path: f.path }), 'ok');
    return f;
  } catch (err) {
    show($t('dev.downloadFailed', { err: err.message }), 'err');
    return null;
  } finally {
    pendingDl.busy = false;
    pendingDl.id = null;
  }
}

const shq = (p) => `'${p.replace(/'/g, `'\\''`)}'`;
const psq = (p) => `'${p.replace(/'/g, "''")}'`;

// 一次性安装命令（在终端运行；Windows 用 PowerShell）：macOS 先去掉下载隔离标记，再加执行权限并安装。
// Windows 只认 .exe 才当程序运行，而下载类扩展可能把文件改成随机名（没有后缀）：这时先复制一份 .exe；
// Unblock-File 去掉「来自网络」标记
export function installCommand({ os, path, extId }) {
  if (!path) return '';
  if (os === 'win') {
    const exe = /\.exe$/i.test(path) ? path : `${path}.exe`;
    const copy = exe === path ? '' : `Copy-Item -LiteralPath ${psq(path)} -Destination $f -Force; `;
    return `$f = ${psq(exe)}; ${copy}Unblock-File -LiteralPath $f; & $f install ${extId}`;
  }
  const p = shq(path);
  // macOS：终端第一次读「下载」文件夹时系统会弹窗询问，命令停在那里等；先打印一句说明，免得以为卡住了
  return `${os === 'mac' ? `echo ${shq($t('dev.macAccessEcho'))}; xattr -c ${p}; ` : ''}chmod +x ${p} && ${p} install ${extId}`;
}

// 安装命令上方的说明（macOS 另外提醒「下载」文件夹的访问权限）
export const installRunHint = (os) => $t(os === 'win' ? 'dev.installRunWin' : os === 'mac' ? 'dev.installRunMac' : 'dev.installRunUnix');

// 下载过的服务程序（文件还在时）
export const serviceFileOf = (st) => {
  const f = st?.bridgeFiles?.bridge;
  return f?.path && f.exists !== false ? f : null;
};

export const needsInstall = (st) => ['notInstalled', 'forbidden'].includes(st?.bridge?.service?.state);

// 版本号比较（a < b），按点分数字
export function versionLess(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

// 已连接的服务比插件包里带的旧时需要更新（服务版本只在服务程序改动时才升，见 tools/build-bridge.mjs）
let bundled;
export async function serviceOutdated(st) {
  const v = st?.bridge?.status === 'on' && st.bridge.server?.version;
  if (!v) return false;
  bundled ??= fetch(chrome.runtime.getURL('bridge/version.json')).then((r) => r.json()).then((j) => j.version, () => null);
  const b = await bundled;
  return !!b && versionLess(v, b);
}

// 本机桥接的状态文字：插件与服务的连接、服务是否安装 / 启动
export function bridgeText(st, enabled) {
  const b = st?.bridge || {};
  if (!enabled) return $t('bridgeUi.disabled');
  if (b.status === 'replaced') return $t('bridgeUi.replaced');
  if (b.status === 'on') return $t('bridgeUi.connectedTo', { version: b.server?.version || '?' });
  const s = b.service?.state;
  if (s === 'notInstalled') return $t('bridgeUi.notInstalled');
  if (s === 'forbidden') return $t('bridgeUi.forbidden');
  if (s === 'starting') return $t('bridgeUi.starting');
  if (s === 'error') return $t('bridgeUi.serviceError', { err: b.service.error || '' });
  if (b.status === 'error') return $t('bridgeUi.error') + (b.error || '');
  return b.status === 'connecting' ? $t('bridgeUi.connecting') : $t('bridgeUi.waiting');
}

// 提示词里列出的常用命令；完整说明在 MCP 工具 browser_run_steps 的描述和开发者 API 页
const COMMON = ['open', 'click', 'type', 'press', 'select', 'upload', 'scroll', 'waitFor', 'wait', 'extract', 'scrape', 'set', 'if', 'forEach', 'repeat', 'end', 'listen', 'waitPacket', 'request', 'waitUser', 'appendData', 'export', 'call'];

// 命令说明：当前语言的语言包里有就用翻译，否则用 dsl.js 中的中文原文
export const cmdDoc = (name, field) => tOr(`cmd.${name}.${field}`, field.split('.').reduce((o, k) => o?.[k], COMMANDS[name]) || '');

export function commandLines(names = COMMON) {
  return names.filter((n) => COMMANDS[n]).map((n) => {
    const c = COMMANDS[n];
    let line = `- ${n}: ${cmdDoc(n, 'desc')}`;
    if (c.target) line += ` | target: ${cmdDoc(n, 'target')}`;
    if (c.value) line += ` | value: ${cmdDoc(n, 'value')}`;
    return line;
  }).join('\n');
}

export function buildPrompt({ kind = 'mcp', port = DEFAULT_PORT } = {}) {
  return $t(kind === 'mcp' ? 'dev.promptMcp' : 'dev.promptHttp', {
    commands: commandLines(),
    locators: tOr('locatorHelp', LOCATOR_HELP),
    exprs: $t('devapi.exprHelp'),
    port,
  });
}

const maskToken = (t) => (t ? t.slice(0, 4) + '••••••••' : '<token>');

// 各编程工具的 MCP 接入：连接本机服务的地址（各系统相同）+ token。text 为完整内容（复制用），display 中 token 打码。
// 最后一种给只能用命令启动的客户端：由它运行已安装的服务程序（mcp 子命令转发给本机服务）
export function mcpSnippets({ port = DEFAULT_PORT, token = '', exe = '' } = {}) {
  const url = mcpUrl(port);
  const make = (t) => [
    { id: 'claude', label: $t('devapi.mcpClaude'), text: `claude mcp add --scope user --transport http browserbot ${url} --header "Authorization: Bearer ${t}"` },
    { id: 'codex', label: $t('devapi.mcpCodex'), text: `[mcp_servers.browserbot]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${t}" }` },
    { id: 'cursor', label: $t('devapi.mcpCursor'), text: JSON.stringify({ mcpServers: { browserbot: { url, headers: { Authorization: `Bearer ${t}` } } } }, null, 2) },
    { id: 'vscode', label: $t('devapi.mcpVscode'), text: JSON.stringify({ servers: { browserbot: { type: 'http', url, headers: { Authorization: `Bearer ${t}` } } } }, null, 2) },
    { id: 'stdio', label: $t('devapi.mcpStdio'), text: JSON.stringify({ mcpServers: { browserbot: { command: exe || '~/.browserbot/bin/browserbot-bridge', args: ['mcp'] } } }, null, 2) },
  ];
  const shown = make(maskToken(token));
  return make(token || '<token>').map((s, i) => ({ ...s, display: shown[i].text }));
}

// 与 bridge/mcp.go 的工具列表保持一致（单元测试会核对名称）
export const MCP_TOOLS = [
  { name: 'browser_tabs', params: '' },
  { name: 'browser_snapshot', params: 'tabId?, frame?, maxItems?' },
  { name: 'browser_run_steps', params: 'steps, tabId?, vars?' },
  { name: 'browser_screenshot', params: 'tabId?, full?' },
  { name: 'browser_list_flows', params: '' },
  { name: 'browser_get_flow', params: 'id' },
  { name: 'browser_save_flow', params: 'flow' },
  { name: 'browser_run_flow', params: 'id, vars?, tabId?, scope?, sites?' },
  { name: 'browser_open_tab', params: 'url?, newTab?, newWindow?' },
  { name: 'browser_release_tab', params: 'tabId?, keep?' },
];

// HTTP API（POST /api/<方法>）中对外说明的方法；其余方法供面板内部使用
export const HTTP_METHODS = [
  { group: 'page', items: [['tabs', ''], ['snapshot', 'tabId?, maxItems?, frame?'], ['screenshot', 'tabId?, full?'], ['read', 'target, prop?, all?, tabId?, frame?'], ['locate', 'target, index?, tabId?, frame?']] },
  { group: 'run', items: [['runSteps', 'steps, tabId?, vars?, settings?'], ['run', 'flowId | flow, vars?, tabId?, scope?, sites?, wait?, resume?'], ['stop', 'runId?, all?'], ['pause', 'runId?'], ['resume', 'runId?'], ['state', '']] },
  { group: 'flows', items: [['listFlows', ''], ['getFlow', 'id'], ['saveFlow', 'flow'], ['deleteFlow', 'id'], ['chainFlows', 'flowIds, name?'], ['importFlows', 'data'], ['exportFlows', 'ids?']] },
  { group: 'data', items: [['listDatasets', ''], ['getDataset', 'name'], ['clearDataset', 'name'], ['listVars', ''], ['deleteVar', 'name'], ['history', '']] },
  { group: 'tags', items: [['openTab', 'url?, newTab?, newWindow?'], ['releaseTab', 'tabId?, keep?'], ['tabTags', '']] },
  { group: 'ai', items: [['aiGenerate', 'task, useSnapshot?, tabId?, contract?'], ['aiAgent', 'goal, tabId?, maxSteps?'], ['aiPlan', 'task, useSnapshot?, tabId?'], ['aiReorganize', 'flowIds, goal?'], ['createFromPlan', 'plan'], ['aiCompileSegment', 'id, tabId?'], ['aiExtract', 'instruction, schema?, target?, tabId?']] },
];

export function curlExample(port = DEFAULT_PORT) {
  return `curl -s -X POST http://127.0.0.1:${port}/api/runSteps \\\n  -H "content-type: application/json" \\\n  -H "authorization: Bearer $(cat ~/.browserbot/token)" \\\n  -d '{"steps":[{"cmd":"open","target":"https://example.com"},{"cmd":"extract","target":"tag:h1","value":"title"}]}'`;
}

export const pythonExample = (dir) => `import sys; sys.path.insert(0, ${JSON.stringify(dir || '/path/to/folder-with-browserbot.py')})  # folder that contains browserbot.py
from browserbot import BrowserBot      # standard library only

page = BrowserBot().page()             # reads ~/.browserbot/token
page.get('https://www.bing.com')
page.ele('@name=q').input('browser automation', enter=True)
rows = page.scrape('css:#b_results > li.b_algo', {'title': 'css:h2', 'link': 'css:h2 a | href'})
print(rows[:3])`;

export const FLOW_EXAMPLE = JSON.stringify({
  name: 'Bing search',
  kind: 'segment',
  params: [{ name: 'keyword', default: 'browser automation' }],
  outputs: [{ name: 'rows' }],
  steps: [
    { cmd: 'open', target: 'https://www.bing.com/search?q=${encode(keyword)}' },
    { cmd: 'waitFor', target: 'css:#b_results' },
    { cmd: 'scrape', target: 'css:#b_results > li.b_algo', value: 'rows', opts: { fields: { title: 'css:h2 | text', link: 'css:h2 a | href' }, limit: 10 } },
    { cmd: 'if', value: 'len(rows) == 0' },
    { cmd: 'waitUser', value: 'Check the page, then click Continue' },
    { cmd: 'end' },
    { cmd: 'export', target: 'rows', value: 'bing-${keyword}.csv' },
  ],
}, null, 2);

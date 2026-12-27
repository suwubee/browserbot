// 多语言核心与开发者文档的单元测试（Node 直接运行，不需要浏览器）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveLang, initI18n, t, tOr, trMsg, msgKey, getLang, LANGUAGES } from '../../extension/i18n/i18n.js';
import { MCP_TOOLS, buildPrompt, mcpSnippets, installCommand, serviceFileOf, needsInstall, pythonDirOf, pythonExample, versionLess } from '../../extension/ui/devdocs.js';

let n = 0;
const it = (name, fn) => Promise.resolve(fn()).then(() => { n++; }, (e) => { console.error('✗ ' + name); throw e; });

await it('初始化时从语言列表加载支持的语言和源语言词典', async () => {
  await initI18n('zh-CN');
  assert.deepEqual(LANGUAGES, JSON.parse(readFileSync(new URL('../../extension/i18n/languages.json', import.meta.url), 'utf8')));
  assert.equal(t('panel.ready'), '就绪');
});

await it('浏览器语言映射到已支持的语言', () => {
  assert.equal(resolveLang('auto', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLang('auto', 'zh-HK'), 'zh-TW');
  assert.equal(resolveLang('auto', 'zh'), 'zh-CN');
  assert.equal(resolveLang('auto', 'es-419'), 'es');
  assert.equal(resolveLang('auto', 'pt-PT'), 'pt-BR');
  assert.equal(resolveLang('auto', 'en-GB'), 'en');
  assert.equal(resolveLang('auto', 'sw'), 'en');
  assert.equal(resolveLang('ja', 'en-US'), 'ja');
  assert.equal(resolveLang('xx', 'de-AT'), 'de');
});

await it('源语言回退；占位符填充；缺失键返回键名', async () => {
  await initI18n('zh-CN');
  assert.equal(getLang(), 'zh-CN');
  assert.equal(t('bg.unknownMethod', { method: 'foo' }), '未知方法 foo');
  assert.equal(t('run.waitUserMax', { time: '5 秒' }), '（最多等待 5 秒）');
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(tOr('no.such.key', '默认'), '默认');
  assert.equal(t('bg.unknownMethod', { other: 1 }), '未知方法 {method}', '没有提供的占位符原样保留');
});

await it('切换语言后按回退链取值（Node 中从文件加载语言包）', async () => {
  await initI18n('en');
  assert.equal(t('tb.run'), 'Run');
  assert.equal(t('content.notFound', { target: '#x' }), 'Element not found: #x');
  await initI18n('zh-CN');
});

await it('内容脚本的编码错误按当前语言翻译', async () => {
  const raw = '§loc.relFirst§{"dir":"parent"}';
  assert.equal(msgKey(raw), 'loc.relFirst');
  assert.equal(msgKey('普通错误'), '');
  assert.match(trMsg(raw), /^parent 必须跟在其他定位之后/);
  assert.equal(trMsg('普通错误'), '普通错误');
  await initI18n('en');
  assert.match(trMsg(raw), /^parent must follow another locator/);
  await initI18n('zh-CN');
});

await it('languages.json 中的语言代码唯一，且都有 _locales 目录', () => {
  const codes = LANGUAGES.map((l) => l.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const c of codes) readFileSync(new URL(`../../extension/_locales/${c.replace('-', '_')}/messages.json`, import.meta.url));
});

await it('开发者文档：MCP 工具与本机服务一致；提示词无残留占位符', () => {
  const src = readFileSync(new URL('../../bridge/mcp.go', import.meta.url), 'utf8');
  const bridgeTools = [...src.matchAll(/"name": "(browser_\w+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(MCP_TOOLS.map((x) => x.name).sort(), bridgeTools);
  for (const kind of ['mcp', 'http']) {
    const p = buildPrompt({ kind, port: 17310 });
    assert.doesNotMatch(p, /\{(commands|locators|exprs|port)\}/);
    assert.match(p, /scrape/);
  }
});

await it('接入配置是地址 + token（各系统相同）；页面上 token 打码，复制完整内容', () => {
  const s = mcpSnippets({ port: 17310, token: 'abcd1234secret' });
  assert.equal(s[0].text, 'claude mcp add --scope user --transport http browserbot http://127.0.0.1:17310/mcp --header "Authorization: Bearer abcd1234secret"');
  assert.doesNotMatch(s[0].display, /secret/);
  assert.match(s[1].text, /^\[mcp_servers\.browserbot\]\nurl = "http:\/\/127\.0\.0\.1:17310\/mcp"\nhttp_headers = \{ "Authorization" = "Bearer abcd1234secret" \}$/);
  assert.deepEqual(JSON.parse(s[2].text), { mcpServers: { browserbot: { url: 'http://127.0.0.1:17310/mcp', headers: { Authorization: 'Bearer abcd1234secret' } } } });
  assert.equal(JSON.parse(s[3].text).servers.browserbot.type, 'http');
  assert.deepEqual(JSON.parse(s[4].text).mcpServers.browserbot.args, ['mcp']);
  assert.ok(s.every((x) => !/node |\.mjs/.test(x.text)), '不再依赖 Node 与文件路径');
});

await it('一次性安装命令：macOS 先说明「下载」文件夹的访问询问、去掉隔离标记，Windows 用 PowerShell 调用（文件名不带 .exe 时先复制）', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  assert.equal(installCommand({ os: 'mac', path: "/Users/a b/Downloads/BrowserBot/browserbot-bridge", extId: id }),
    `echo 'BrowserBot：正在安装。如果 macOS 询问能否访问「下载」文件夹，请选择允许。'; xattr -c '/Users/a b/Downloads/BrowserBot/browserbot-bridge'; chmod +x '/Users/a b/Downloads/BrowserBot/browserbot-bridge' && '/Users/a b/Downloads/BrowserBot/browserbot-bridge' install ${id}`);
  assert.equal(installCommand({ os: 'linux', path: "/home/o'k/browserbot-bridge", extId: id }), `chmod +x '/home/o'\\''k/browserbot-bridge' && '/home/o'\\''k/browserbot-bridge' install ${id}`);
  assert.equal(installCommand({ os: 'win', path: 'C:\\Users\\me\\Downloads\\BrowserBot\\browserbot-bridge.exe', extId: id }),
    `$f = 'C:\\Users\\me\\Downloads\\BrowserBot\\browserbot-bridge.exe'; Unblock-File -LiteralPath $f; & $f install ${id}`);
  // 下载类扩展把文件改成了随机名（没有 .exe，Windows 不认它是程序）：先复制一份 .exe 再运行；路径里的单引号要写两次
  assert.equal(installCommand({ os: 'win', path: "C:\\Users\\o'k\\Downloads\\a17e3bff-a472-4e5f-b54e-76ee771b7b1e", extId: id }),
    `$f = 'C:\\Users\\o''k\\Downloads\\a17e3bff-a472-4e5f-b54e-76ee771b7b1e.exe'; Copy-Item -LiteralPath 'C:\\Users\\o''k\\Downloads\\a17e3bff-a472-4e5f-b54e-76ee771b7b1e' -Destination $f -Force; Unblock-File -LiteralPath $f; & $f install ${id}`);
  assert.match(installCommand({ os: 'win', path: 'C:\\D\\BROWSERBOT-BRIDGE.EXE', extId: id }), /^\$f = 'C:\\D\\BROWSERBOT-BRIDGE\.EXE'; Unblock-File/);
  assert.equal(installCommand({ os: 'mac', path: '', extId: id }), '');
  const dl = { bridge: { path: '/u/Downloads/BrowserBot/browserbot-bridge' }, python: { path: '/u/Downloads/BrowserBot/browserbot.py' } };
  assert.equal(serviceFileOf({ bridgeFiles: dl }).path, dl.bridge.path);
  assert.equal(serviceFileOf({ bridgeFiles: { bridge: { ...dl.bridge, exists: false } } }), null);
  assert.equal(pythonDirOf({ bridgeFiles: dl }), '/u/Downloads/BrowserBot');
  assert.match(pythonExample('C:\\x y'), /^import sys; sys\.path\.insert\(0, "C:\\\\x y"\)/);
  assert.equal(needsInstall({ bridge: { service: { state: 'notInstalled' } } }), true);
  assert.equal(needsInstall({ bridge: { service: { state: 'ok' } } }), false);
});

await it('服务版本比较：只有比插件包里带的旧才提示更新', () => {
  assert.equal(versionLess('0.1.3', '0.1.6'), true);
  assert.equal(versionLess('0.1.6', '0.1.6'), false);
  assert.equal(versionLess('0.1.10', '0.1.9'), false);
  assert.equal(versionLess('0.1', '0.1.1'), true);
  assert.equal(versionLess('1.0.0', '0.9.9'), false);
});

console.log(`i18n unit tests passed: ${n}`);

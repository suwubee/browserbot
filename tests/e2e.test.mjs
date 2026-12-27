// 端到端测试：真实 Chrome + 真实扩展 + 本地测试站点
//   node tests/e2e.test.mjs            （HEADFUL=1 可看到浏览器窗口，ONLY=关键字 只跑部分用例）
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, suite, sleep } from './lib/harness.mjs';
import { startSite } from './serve.mjs';
import { startMockLLM } from './lib/mock-llm.mjs';

const EXT = fileURLToPath(new URL('../extension', import.meta.url));
// 本机服务程序（Go 编译，插件包 bridge/bin/ 下当前平台的那个）
const GOOS = { darwin: 'darwin', win32: 'windows' }[process.platform] || 'linux';
const BRIDGE_BIN = fileURLToPath(new URL(`../extension/bridge/bin/browserbot-bridge-${GOOS}-${process.arch === 'arm64' && GOOS !== 'windows' ? 'arm64' : 'amd64'}${GOOS === 'windows' ? '.exe' : ''}`, import.meta.url));
// 模拟下载管理类扩展：按默认名重新指定每个下载的文件名
const RENAMER = fileURLToPath(new URL('./fixtures/rename-ext', import.meta.url));
// 服务的数据目录（token、配置、pid）用临时目录；测试浏览器与它启动的本机消息主机都继承这个环境变量，不碰真实的 ~/.browserbot
const BB_HOME = mkdtempSync(join(tmpdir(), 'bb-e2e-home-'));
process.env.BROWSERBOT_HOME = BB_HOME;
const SITE = 'http://127.0.0.1:17380';
const { test, run } = suite();

const steps = (b, tabId, list, settings) => b.api('runSteps', { tabId, steps: list, settings });
function ok(r) {
  assert.equal(r.ok, true, `运行失败：${r.error}`);
  return r;
}

// ---------- 定位引擎 ----------
test('定位语法：前缀语法 + 链式 + shadow + iframe', async ({ b }) => {
  const p = await b.open(`${SITE}/shadow.html`);
  const f = await b.open(`${SITE}/form.html`);
  const read = (tabId, target, prop = 'text') => b.api('read', { tabId, target, prop });
  assert.equal(await read(f.tabId, '#username', '@placeholder'), '请输入用户名');
  assert.equal(await read(f.tabId, '@name=password', 'tagName'), 'INPUT');
  assert.equal(await read(f.tabId, 'text=提交', '@data-testid'), 'submit');
  assert.equal(await read(f.tabId, '提交', '@data-testid'), 'submit');
  assert.equal(await read(f.tabId, 'tag:button@@text():提交@@class:primary', '@data-testid'), 'submit');
  assert.equal(await read(f.tabId, '@@type=submit@@data-testid^sub'), '提交');
  assert.equal(await read(f.tabId, 'role:button@name=提交', '@data-testid'), 'submit');
  assert.equal(await read(f.tabId, 'role:textbox@name=用户名', 'id'), 'username');
  assert.equal(await read(f.tabId, '.primary'), '提交');
  assert.equal(await read(f.tabId, 'css:form > button.btn'), '提交');
  assert.equal(await read(f.tabId, 'xpath://button[@data-testid="submit"]'), '提交');
  assert.equal(await read(f.tabId, '//h1'), '登录');
  assert.equal(await read(f.tabId, 'css:ul.menu >> tag:a >> nth=2'), '菜单B');
  assert.equal(await read(f.tabId, 'css:ul.menu a >> nth=-1'), '菜单B');
  assert.deepEqual(await b.api('read', { tabId: f.tabId, target: 'css:ul.menu a', prop: 'text', all: true }), ['菜单A', '菜单B']);
  assert.equal(await read(f.tabId, 'css:ul.menu a', 'count'), 2);
  assert.equal(await read(f.tabId, '@!type=submit@@id=dbl', 'id'), 'dbl');
  // shadow-root（open + closed）与同源 iframe
  assert.equal(await read(p.tabId, 'text=开放影子按钮', 'className'), 'sbtn');
  assert.equal(await read(p.tabId, '@placeholder=封闭影子输入', 'tagName'), 'INPUT');
  assert.equal(await read(p.tabId, '#f1 >> @name=q', '@placeholder'), 'iframe 输入');
  const loc = await b.api('locate', { tabId: f.tabId, target: 'css:ul.menu a' });
  assert.equal(loc.count, 2);
});

test('快照：可交互元素带唯一稳定定位', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const snap = await b.api('snapshot', { tabId: f.tabId });
  const byName = (n) => snap.items.find((x) => x.name === n);
  assert.ok(snap.items.length >= 8, '元素过少');
  assert.equal(byName('提交').loc, '@data-testid=submit');
  assert.equal(byName('用户名').loc, '#username');
  assert.ok(snap.text.includes('登录'));
});

// ---------- CDP 引擎：真实输入 ----------
test('CDP 引擎：表单填写为 isTrusted 真实事件，等待遮挡层消失', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await f.eval('location.reload()');
  await sleep(200);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#username', value: 'Alice 张三' },
    { cmd: 'type', target: '@name=password', value: 'p@ss' },
    { cmd: 'select', target: '@name=city', value: '上海' },
    { cmd: 'check', target: '@name=agree' },
    { cmd: 'click', target: 'text=提交' },
    { cmd: 'extract', target: '#out', value: 'out' },
  ], { engine: 'cdp' }));
  assert.equal(r.vars.out, 'submitted:Alice 张三|p@ss|sh|true|trusted=true');
  assert.equal(await f.eval('window.__lastKeyTrusted'), true);
  assert.ok((await f.eval('window.__moves')) > 3, '应有拟人鼠标轨迹');
});

test('CDP 引擎：受控输入、清空重输、追加、contenteditable、组合键', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#ctrl', value: 'abc' },
    { cmd: 'type', target: '#ctrl', value: 'xyz' },
    { cmd: 'type', target: '#ctrl', value: '123', opts: { clear: false } },
    { cmd: 'type', target: '#editor', value: '富文本' },
    { cmd: 'press', target: '#username', value: 'Tab' },
  ], { human: false, engine: 'cdp' }));
  assert.equal(await f.eval('document.getElementById("ctrlState").textContent'), 'xyz123');
  assert.equal(await f.eval('document.getElementById("editor").innerText.trim()'), '富文本');
  assert.ok((await f.eval('window.__keys')).includes('Tab'));
});

test('等待：延迟出现的元素、滚动到远处元素、双击、确认框自动接受', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'click', target: 'text=稍后出现' },
    { cmd: 'extract', target: '#out', value: 'a' },
    { cmd: 'click', target: '#far' },
    { cmd: 'extract', target: '#out', value: 'b' },
    { cmd: 'dblclick', target: '#dbl' },
    { cmd: 'extract', target: '#out', value: 'c' },
    { cmd: 'click', target: '#confirm-btn' },
    { cmd: 'wait', value: '300' },
    { cmd: 'extract', target: '#out', value: 'd' },
  ], { engine: 'cdp' }));
  assert.equal(r.vars.a, 'later clicked:true');
  assert.match(r.vars.b, /^far clicked:true:\d+$/);
  assert.ok(Number(r.vars.b.split(':')[2]) > 500, '应已滚动');
  assert.equal(r.vars.c, 'dbl:true');
  assert.equal(r.vars.d, 'confirm:true');
});

test('shadow-root 与 iframe 内真实点击与输入', async ({ b }) => {
  const p = await b.open(`${SITE}/shadow.html`);
  ok(await steps(b, p.tabId, [
    { cmd: 'click', target: 'text=开放影子按钮' },
  ], { engine: 'cdp' }));
  assert.equal(await p.eval('window.__shadow'), 'open:true');
  ok(await steps(b, p.tabId, [
    { cmd: 'type', target: '@placeholder=封闭影子输入', value: 'hello' },
    { cmd: 'click', target: 'text=封闭影子按钮' },
    { cmd: 'type', target: '#f1 >> @name=q', value: '框架内' },
    { cmd: 'click', target: '#f1 >> text=iframe 提交' },
  ], { engine: 'cdp' }));
  assert.equal(await p.eval('window.__shadow'), 'closed:hello:true');
  assert.equal(await p.eval('window.__frame'), '框架内:true');
});

// ---------- DOM 引擎 ----------
test('DOM 引擎：同一流程可运行（合成事件）', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#username', value: 'bob' },
    { cmd: 'type', target: '#ctrl', value: 'react' },
    { cmd: 'select', target: '@name=city', value: 'bj' },
    { cmd: 'check', target: '@name=agree' },
    { cmd: 'click', target: 'text=提交' },
    { cmd: 'extract', target: '#out', value: 'out' },
  ], { engine: 'dom' }));
  assert.equal(r.vars.out, 'submitted:bob||bj|true|trusted=false');
  assert.equal(await f.eval('document.getElementById("ctrlState").textContent'), 'react');
});

// ---------- 数据 / 网络 / 控制流 ----------
test('抓取 + 翻页 + 网络监听 waitPacket', async ({ b }) => {
  const l = await b.open(`${SITE}/list.html`);
  const r = ok(await steps(b, l.tabId, [
    { cmd: 'reload' },
    { cmd: 'listen', target: '/api/items' },
    { cmd: 'set', target: 'n', value: '=0' },
    { cmd: 'while', value: 'n < 3', opts: { max: 5 } },
    { cmd: 'scrape', target: 'css:#list li.item', value: 'rows', opts: { fields: { title: 'css:a.title', link: 'css:a.title | href', price: '.price' } } },
    { cmd: 'set', target: 'n', value: '=n + 1' },
    { cmd: 'if', value: 'n < 3' },
    { cmd: 'click', target: '#next' },
    { cmd: 'waitPacket', value: 'pkt' },
    { cmd: 'end' },
    { cmd: 'end' },
    { cmd: 'extract', target: '#tbl', value: 'table', opts: { prop: 'table' } },
  ]));
  assert.equal(r.vars.rows.length, 15);
  assert.equal(r.vars.rows[14].title, '商品 3-5');
  assert.match(r.vars.rows[0].link, /\/detail\/100$/);
  assert.equal(r.vars.rows[0].price, '¥10.50');
  assert.equal(r.vars.pkt.body.page, 3);
  assert.equal(r.vars.pkt.status, 200);
  assert.deepEqual(r.vars.table, [{ 名称: '苹果', 数量: '3' }, { 名称: '香蕉', 数量: '5' }]);
});

test('控制流：if/elseIf/else、forEach、repeat、break/continue、表达式', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'set', target: 'list', value: '=[1,2,3,4,5]' },
    { cmd: 'set', target: 'sum', value: '=0' },
    { cmd: 'forEach', target: 'list', value: 'x' },
    { cmd: 'if', value: 'x == 2' },
    { cmd: 'continue' },
    { cmd: 'elseIf', value: 'x >= 4' },
    { cmd: 'break' },
    { cmd: 'else' },
    { cmd: 'set', target: 'sum', value: '=sum + x' },
    { cmd: 'end' },
    { cmd: 'end' },
    { cmd: 'set', target: 'cnt', value: '=0' },
    { cmd: 'repeat', value: '3' },
    { cmd: 'repeat', value: '2' },
    { cmd: 'set', target: 'cnt', value: '=cnt + 1' },
    { cmd: 'end' },
    { cmd: 'end' },
    { cmd: 'set', target: 'title', value: '页面:${$title}' },
    { cmd: 'assert', value: 'sum == 4 && cnt == 6' },
    { cmd: 'assert', target: '#username' },
  ], { human: false }));
  assert.equal(r.vars.sum, 4);
  assert.equal(r.vars.cnt, 6);
  assert.equal(r.vars.title, '页面:表单测试');
});

test('失败处理：超时报错带原因、optional 跳过、备选定位生效', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const r1 = await steps(b, f.tabId, [{ cmd: 'click', target: '#nope', opts: { timeout: 800 } }]);
  assert.equal(r1.ok, false);
  assert.match(r1.error, /等待元素超时 800ms（未找到）/);
  const r2 = ok(await steps(b, f.tabId, [
    { cmd: 'click', target: '#nope', opts: { timeout: 500, optional: true } },
    { cmd: 'extract', target: '#gone', targets: ['#username'], value: 'v', opts: { prop: 'id', timeout: 500 } },
  ]));
  assert.equal(r2.vars.v, 'username');
  assert.match(r2.vars.$error, /#nope/);
});

test('标签页：链接新开标签 switchTab / closeTab、eval 页面脚本、截图', async ({ b }) => {
  const l = await b.open(`${SITE}/list.html`);
  await l.eval(`document.querySelector('#list a.title:not([href=""])') && [...document.querySelectorAll('#list a.title')].forEach(a => a.target = '_blank')`);
  const r = ok(await steps(b, l.tabId, [
    { cmd: 'click', target: 'text=商品 1-2' },
    { cmd: 'switchTab', target: '/detail/101' },
    { cmd: 'extract', target: '#detail', value: 'd' },
    { cmd: 'closeTab' },
    { cmd: 'eval', target: 'n', value: 'document.querySelectorAll("#list li.item").length' },
    { cmd: 'screenshot', target: 'tag:h1', value: 'shot' },
  ]));
  assert.equal(r.vars.d, '详情 101');
  assert.ok(r.vars.n >= 6);
  assert.match(r.vars.shot, /^data:image\/png;base64,/);
});

// ---------- 录制 / 拾取（用 CDP 模拟真实用户操作） ----------
async function realClick(b, page, selector) {
  const { x, y } = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await b.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, page.session);
  }
}

// 打开真正的侧边栏（与用户点工具栏图标相同）；返回的对象可在侧边栏里执行脚本、真实点击，close() 关闭侧边栏
async function openSidePanel(b) {
  const url = `chrome-extension://${b.extId}/ui/panel.html`;
  let t;
  let err = '';
  // 偶尔第一次调用没有打开（整套用例连续跑时出现过）：再试两次，仍失败时带上 Chrome 返回的错误
  for (let attempt = 0; attempt < 3 && !t; attempt++) {
    const opener = await b.open(`chrome-extension://${b.extId}/ui/devapi.html`);
    const r = await b.cdp.send('Runtime.evaluate', { expression: 'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id }))', awaitPromise: true, userGesture: true }, opener.session);
    err = r.exceptionDetails?.exception?.description || r.exceptionDetails?.text || err;
    await b.cdp.send('Target.closeTarget', { targetId: opener.targetId });
    for (let i = 0; i < 50 && !t; i++) {
      t = (await b.cdp.send('Target.getTargets')).targetInfos.find((x) => x.url === url);
      if (!t) await sleep(100);
    }
  }
  assert.ok(t, `侧边栏没有打开${err ? '：' + err : ''}`);
  const { sessionId } = await b.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const p = { session: sessionId, eval: (e) => b.evalIn(sessionId, e) };
  // 列表先到，后台的录制、运行状态和目标标签还要再读完才能操作。
  assert.ok(await waitFor(p, "document.readyState === 'complete' && !!document.querySelector('#flowSel option') && document.querySelector('#backgroundWait').hidden && !document.querySelector('.toolbar').inert"), '侧栏未就绪');
  // 侧边栏里 window.close() 不起作用：用 sidePanel.close（旧版 Chrome 先停用再启用）
  p.close = async () => {
    await b.evalSW('chrome.windows.getLastFocused().then((w) => chrome.sidePanel.close ? chrome.sidePanel.close({ windowId: w.id }) : chrome.sidePanel.setOptions({ enabled: false }).then(() => chrome.sidePanel.setOptions({ enabled: true })))').catch(() => {});
    for (let i = 0; i < 30 && (await b.cdp.send('Target.getTargets')).targetInfos.some((x) => x.targetId === t.targetId); i++) await sleep(100);
  };
  return p;
}

// 等侧边栏 / 页面里的条件成立（返回最后一次的值）
async function waitFor(page, expr, timeout = 6000) {
  let v;
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) if ((v = await page.eval(expr).catch(() => null))) return v;
  return v;
}

test('录制：真实操作生成步骤，并可回放', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  await b.api('recStart', { tabId: f.tabId });
  await realClick(b, f, '#username');
  await b.cdp.send('Input.insertText', { text: 'carol' }, f.session);
  await realClick(b, f, 'input[name=agree]');
  await f.eval(`(() => { const s = document.querySelector('[name=city]'); s.value = 'bj'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await realClick(b, f, 'button[type=submit]');
  await sleep(300);
  const { steps: rec } = await b.api('recStop');
  const brief = rec.map((s) => `${s.cmd} ${s.target}${s.value ? ' = ' + s.value : ''}`);
  assert.deepEqual(brief.slice(0, 2), [`open ${SITE}/form.html`, 'type #username = carol']);
  assert.ok(brief.includes('click tag:input@name=agree') || brief.some((x) => /^click .*agree/.test(x)), brief.join('\n'));
  assert.ok(brief.some((x) => x.startsWith('click @data-testid=submit')), brief.join('\n'));
  // select 的 change 来自合成事件，录制器只记录真实操作，不应出现
  assert.ok(!brief.some((x) => x.startsWith('select')));
  const r = ok(await steps(b, f.tabId, [...rec, { cmd: 'extract', target: '#out', value: 'out' }], { human: false, engine: 'cdp' }));
  assert.match(r.vars.out, /^submitted:carol\|\|.*\|true\|trusted=true$/);
});

test('录制（真实侧边栏，点按钮）：已有步骤时可新建流程来录，开始的 open 不丢、新流程出现在列表里；也可追加或取消', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(800);
  const p = await openSidePanel(b);
  const brief = (list) => list.map((s) => `${s.cmd} ${s.target}${s.value ? ' = ' + s.value : ''}`);
  const askOpen = () => waitFor(p, "document.querySelector('#askDlg').open");
  // 点「停止录制」，返回提示文字（先清空：提示框隐藏后文字还在）
  const stopRec = async () => {
    await p.eval("document.querySelector('#toast').textContent = ''");
    await realClick(b, p, '#btnRec');
    return waitFor(p, "document.querySelector('#toast').textContent");
  };
  let recId;
  try {
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    // 侧边栏里打开一个已有步骤的演示流程（用户第一次打开侧边栏时就是这样）
    const demo = (await b.api('listFlows')).find((x) => x.steps > 0 && !x.kind);
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(demo.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, `document.querySelector('#flowName').value === ${JSON.stringify(demo.name)}`));

    // 1) 点「录制」→ 选「新建流程」→ 在网页上操作 → 点「停止录制」
    await realClick(b, p, '#btnRec');
    assert.ok(await askOpen(), '应弹出面板自己的对话框（不用浏览器原生 confirm）');
    assert.equal(await p.eval("document.querySelector('#askMsg').textContent"), `当前流程「${demo.name}」已有 ${demo.steps} 步。录下的步骤放到哪里？`);
    await realClick(b, p, '#askBtns button[value=new]');
    assert.ok(await waitFor(p, "document.querySelector('#btnRec span').textContent === '停止录制'"));
    await realClick(b, f, '#username');
    await b.cdp.send('Input.insertText', { text: 'carol' }, f.session);
    await realClick(b, f, 'button[type=submit]');
    await sleep(500);
    assert.equal(await stopRec(), '录制结束：录下 3 步');
    const name = await p.eval("document.querySelector('#flowName').value");
    assert.match(name, /^录制 \d\d-\d\d \d\d:\d\d$/);
    assert.equal(await p.eval('document.querySelectorAll("#stepList > *").length'), 3);
    const flows = await b.api('listFlows');
    recId = flows.find((x) => x.name === name)?.id;
    assert.ok(recId, '新流程应出现在流程列表里');
    assert.deepEqual(brief((await b.api('getFlow', { id: recId })).steps), [`open ${SITE}/form.html`, 'type #username = carol', 'click @data-testid=submit']);
    assert.ok(await waitFor(p, `[...document.querySelectorAll('#flowSel option')].some((o) => o.textContent.startsWith(${JSON.stringify(name)}))`), '下拉列表里有新流程');
    assert.equal(flows.find((x) => x.id === demo.id).steps, demo.steps, '演示流程不应被改动');

    // 2) 追加到当前流程：接着原来的页面录，不加开始时的 open
    await realClick(b, p, '#btnRec');
    assert.ok(await askOpen());
    await realClick(b, p, '#askBtns button[value=append]');
    assert.ok(await waitFor(p, "document.querySelector('#btnRec span').textContent === '停止录制'"));
    await realClick(b, f, 'input[name=agree]');
    await sleep(500);
    assert.equal(await stopRec(), '录制结束：录下 1 步');
    const after = brief((await b.api('getFlow', { id: recId })).steps);
    assert.equal(after.length, 4, after.join('\n'));
    assert.match(after[3], /^click .*agree/);

    // 3) 取消（Esc）：不开始录制
    await realClick(b, p, '#btnRec');
    assert.ok(await askOpen());
    await b.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, p.session);
    assert.ok(await waitFor(p, "!document.querySelector('#askDlg').open"));
    assert.equal(await p.eval("document.querySelector('#btnRec span').textContent"), '录制');
    assert.equal((await b.api('state')).recording, null);

    // 4) 导入 CSV 用面板自己的输入框（代替原生 prompt）：改变量名后按回车
    const csv = join(tmpdir(), `bb-e2e-${Date.now()}.csv`);
    writeFileSync(csv, 'kw\nfoo\nbar\n');
    const { root } = await b.cdp.send('DOM.getDocument', {}, p.session);
    const { nodeId } = await b.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#csvInput' }, p.session);
    await b.cdp.send('DOM.setFileInputFiles', { files: [csv], nodeId }, p.session);
    assert.ok(await askOpen());
    assert.equal(await p.eval("document.querySelector('#askMsg').textContent"), '导入 2 行，保存为变量：');
    await p.eval("(() => { const i = document.querySelector('#askInput'); i.focus(); i.select(); })()");
    await b.cdp.send('Input.insertText', { text: 'keywords' }, p.session);
    await b.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, p.session);
    assert.ok(await waitFor(p, "!document.querySelector('#askDlg').open"));
    await sleep(1000);
    assert.deepEqual((await b.api('getFlow', { id: recId })).vars.keywords, [{ kw: 'foo' }, { kw: 'bar' }]);
    rmSync(csv, { force: true });

    // 5) 菜单「删除当前流程」也用面板自己的确认框：先取消，再确认删除
    for (const choice of ['cancel', 'ok']) {
      await realClick(b, p, '#btnMenu');
      await realClick(b, p, '#flowMenu [data-act=delete]');
      assert.ok(await askOpen());
      assert.equal(await p.eval("document.querySelector('#askMsg').textContent"), `删除流程「${name}」？`);
      await realClick(b, p, `#askBtns button[value=${choice}]`);
      await waitFor(p, "!document.querySelector('#askDlg').open");
      await sleep(400);
      assert.equal((await b.api('listFlows')).some((x) => x.id === recId), choice === 'cancel', choice);
    }
    recId = null;
  } finally {
    await p.close();
    if (recId) await b.api('deleteFlow', { id: recId });
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

test('录制（真实侧边栏）：在空白 / 新标签页点录制，录的就是这个标签页（输入网址记为 open）；输入后直接停止也不丢', async ({ b }) => {
  const t = await b.open('about:blank');
  const p = await openSidePanel(b);
  let recId;
  try {
    await b.evalSW(`chrome.tabs.update(${t.tabId}, { active: true })`);
    await realClick(b, p, '#btnNew'); // 空流程：点「录制」直接开始
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '新流程' && !!document.querySelector('#stepList .empty')"));
    await realClick(b, p, '#btnRec');
    assert.ok(await waitFor(p, "document.querySelector('#btnRec span').textContent === '停止录制'"), '空白页上也能开始录制');
    await b.cdp.send('Page.navigate', { url: `${SITE}/form.html`, transitionType: 'typed' }, t.session); // 在地址栏输入网址
    assert.ok(await waitFor(t, "!!document.querySelector('#username') && !document.querySelector('#ov')"), '测试页的遮挡层 0.8 秒后移除');
    await realClick(b, t, '#username');
    await b.cdp.send('Input.insertText', { text: 'dave' }, t.session);
    await p.eval("document.querySelector('#toast').textContent = ''");
    await realClick(b, p, '#btnRec'); // 输完直接停止（没有离开输入框）
    assert.equal(await waitFor(p, "document.querySelector('#toast').textContent"), '录制结束：录下 2 步');
    recId = (await b.api('listFlows')).find((x) => x.name === '新流程' && x.steps === 2)?.id;
    assert.ok(recId);
    const got = (await b.api('getFlow', { id: recId })).steps.map((s) => `${s.cmd} ${s.target}${s.value ? ' = ' + s.value : ''}`);
    assert.deepEqual(got, [`open ${SITE}/form.html`, 'type #username = dave']);
  } finally {
    await p.close();
    if (recId) await b.api('deleteFlow', { id: recId });
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('录制密码（真实侧边栏）：不记下真实密码，流程多出保密的输入参数 password；点运行先问（必填、不保存），API 不传就报错', async ({ b }) => {
  // 以前录的流程只有 ${password}、没有声明密码参数（这里另有一个普通参数 who）：点运行时也会先问密码
  const old = await b.api('saveFlow', { flow: { name: '旧版录制', params: [{ name: 'who', desc: '名字', default: 'amy' }], steps: [
    { cmd: 'open', target: `${SITE}/form.html` }, { cmd: 'type', target: '#username', value: '${who}' },
    { cmd: 'type', target: '@name=password', value: '${password}' }, { cmd: 'click', target: 'text=提交' }] } });
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const p = await openSidePanel(b);
  const status = () => p.eval("document.querySelector('#statusText').textContent");
  let recId;
  try {
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, p, '#btnNew');
    assert.ok(await waitFor(p, "!!document.querySelector('#stepList .empty')"));
    await realClick(b, p, '#btnRec');
    assert.ok(await waitFor(p, "document.querySelector('#btnRec span').textContent === '停止录制'"));
    await realClick(b, f, '#username');
    await b.cdp.send('Input.insertText', { text: 'erin' }, f.session);
    await realClick(b, f, 'input[name=password]');
    await b.cdp.send('Input.insertText', { text: 'pw-secret-1' }, f.session);
    await realClick(b, f, 'button[type=submit]');
    await sleep(500);
    await p.eval("document.querySelector('#toast').textContent = ''");
    await realClick(b, p, '#btnRec');
    assert.equal(await waitFor(p, "document.querySelector('#toast').textContent"), '录制结束：录下 4 步');
    recId = await p.eval("document.querySelector('#flowSel').value");
    const flow = await b.api('getFlow', { id: recId });
    assert.deepEqual([flow.steps[2].cmd, flow.steps[2].value, flow.steps[2].comment], ['type', '${password}', '密码没有录下来：运行时会询问 password']);
    assert.ok(!JSON.stringify(flow).includes('pw-secret-1'), '真实密码不应写进流程');
    assert.deepEqual(flow.params, [{ name: 'password', desc: '密码（录制时没有记下，运行时输入）', secret: true }]);

    // 点「运行」：先弹出运行参数，密码框必填；不填点运行不会开始
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#paramDlg').open"), '点运行应先问密码');
    assert.deepEqual(await p.eval("(() => { const i = document.querySelector('#param_0'); return [i.type, i.required, i.value, i.placeholder]; })()"), ['password', true, '', '每次运行时输入，不会保存']);
    await realClick(b, p, '#paramRun');
    await sleep(400);
    assert.equal(await p.eval("document.querySelector('#paramDlg').open"), true, '没填密码不能运行');
    await realClick(b, p, '#param_0');
    await b.cdp.send('Input.insertText', { text: 'pw-secret-1' }, p.session);
    assert.equal(await p.eval("document.querySelector('#paramRemember').closest('label').hidden"), true, '只有密码时不显示「保存为默认值」（密码不会保存）');
    await realClick(b, p, '#paramRun');
    assert.ok(await waitFor(p, "!document.querySelector('#paramDlg').open"));
    assert.match(await waitFor(f, "document.querySelector('#out')?.textContent", 20000) || '', /^submitted:erin\|pw-secret-1\|/, '运行时输入的密码应填进网页');
    assert.match(await waitFor(p, "/完成|出错/.test(document.querySelector('#statusText').textContent)", 10000) && await status(), /完成/);
    await sleep(800);
    assert.ok(!JSON.stringify(await b.api('getFlow', { id: recId })).includes('pw-secret-1'), '运行后流程里也没有密码');

    // 通过 API / MCP 运行却没传 password：明确报错，不再悄悄输入空字符串
    const r = await b.api('run', { flowId: recId, tabId: f.tabId, wait: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /变量 password 没有值/);
    assert.equal(ok(await b.api('run', { flowId: recId, tabId: f.tabId, vars: { password: 'pw-2' }, wait: true })).ok, true);
    assert.match(await f.eval("document.querySelector('#out').textContent"), /^submitted:erin\|pw-2\|/);

    // 旧版录下的流程：点运行也先问密码；取消不受必填限制；勾「保存为默认值」只保存普通参数，不保存密码
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(old.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '旧版录制'"));
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#paramDlg').open"), '旧流程也应先问密码');
    await realClick(b, p, '#paramDlg button[value=cancel]');
    assert.ok(await waitFor(p, "!document.querySelector('#paramDlg').open"), '取消不受必填限制');
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#paramDlg').open"));
    assert.deepEqual(await p.eval("[...document.querySelectorAll('#paramFields input')].map((i) => [i.dataset.name, i.type, i.value])"), [['who', 'text', 'amy'], ['password', 'password', '']]);
    assert.equal(await p.eval("document.querySelector('#paramRemember').closest('label').hidden"), false);
    await realClick(b, p, '#param_0');
    await p.eval("document.querySelector('#param_0').select()");
    await b.cdp.send('Input.insertText', { text: 'ben' }, p.session);
    await realClick(b, p, '#param_1');
    await b.cdp.send('Input.insertText', { text: 'pw-3' }, p.session);
    await realClick(b, p, '#paramRemember');
    await realClick(b, p, '#param_1');
    await b.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, p.session); // 回车 = 运行（不是排在前面的「取消」）
    const out3 = await waitFor(f, "/pw-3/.test(document.querySelector('#out')?.textContent || '') && document.querySelector('#out').textContent", 20000);
    assert.match(out3 || '', /^submitted:ben\|pw-3\|/, JSON.stringify({ dlg: await p.eval("document.querySelector('#paramDlg').open"), status: await status(), toast: await p.eval("document.querySelector('#toast').textContent"), out: await f.eval("document.querySelector('#out')?.textContent") }));
    let saved;
    for (let i = 0; i < 30; i++) { saved = await b.api('getFlow', { id: old.id }); if (saved.params?.[0]?.default === 'ben') break; await sleep(100); }
    assert.deepEqual(saved.params, [{ name: 'who', desc: '名字', default: 'ben' }, { name: 'password', desc: '密码（录制时没有记下，运行时输入）', secret: true }]);
    assert.ok(!JSON.stringify(saved).includes('pw-3'), '密码不保存为默认值');
  } finally {
    await p.close();
    if (recId) await b.api('deleteFlow', { id: recId });
    await b.api('deleteFlow', { id: old.id });
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

test('元素拾取：点击页面元素返回定位', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  await b.api('pick', { tabId: f.tabId });
  await sleep(200);
  await realClick(b, f, '#dbl');
  await sleep(300);
  const ev = await b.evalSW('BB.events.filter(e => e.type === "picked").pop()');
  assert.equal(ev.loc, '#dbl');
  assert.equal(await f.eval('document.getElementById("out").textContent'), '', '拾取时不应触发页面点击');
});

// ---------- AI（本地 mock 的 OpenAI 兼容服务） ----------
test('AI：生成流程、运行时代理（ref → 稳定定位）、结构化抽取', async ({ b, llm }) => {
  await b.api('saveSettings', { settings: { ai: { provider: 'openai', baseUrl: llm.url, apiKey: 'test', model: 'mock-model' } } });
  assert.equal((await b.api('aiTest')).ok, true);
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const flow = await b.api('aiGenerate', { task: '登录：用户名 dave 密码 123', tabId: f.tabId });
  assert.equal(flow.steps[0].cmd, 'type');
  assert.ok(llm.last.includes('#username'), '提示词应包含页面快照里的稳定定位');
  const r = ok(await b.api('aiAgent', { goal: '填写用户名 erin 并提交', tabId: f.tabId, maxSteps: 5 }));
  assert.deepEqual(r.recorded.map((s) => `${s.cmd} ${s.target}`), ['type #username', 'click @data-testid=submit']);
  assert.match(await f.eval('document.getElementById("out").textContent'), /^submitted:erin/);
  assert.equal(r.vars.$ai, '已提交');
  const data = await b.api('aiExtract', { tabId: f.tabId, instruction: '提取菜单名称' });
  assert.deepEqual(data, { menus: ['菜单A', '菜单B'] });
  const tree = await b.open(`${SITE}/iframe-tree.html`);
  await sleep(450);
  await b.api('aiExtract', { tabId: tree.tabId, instruction: '提取菜单名称' });
  assert.ok(llm.last.includes('子页正文') && llm.last.includes('跨域提交'));
  assert.ok(!llm.last.includes('隐藏内容') && !llm.last.includes('密码内容'));
});

// ---------- AI 接口：三种协议的请求格式与提示缓存 ----------
test('AI 接口：Chat Completions / Responses / Claude 请求格式与提示缓存检测', async ({ b, llm }) => {
  const lastReq = (path) => [...llm.requests].reverse().find((r) => r.path === path);
  const base = { apiKey: 'k', cache: true };
  // 1) Chat Completions（兼容网关：max_tokens，不发 prompt_cache_key）
  await b.api('saveSettings', { settings: { ai: { ...base, provider: 'openai', openaiApi: 'chat', baseUrl: llm.url, model: 'mock-chat' } } });
  let c = await b.api('aiCacheTest');
  assert.equal(c.api, 'Chat Completions');
  assert.equal(c.hit, true);
  let r = lastReq('/v1/chat/completions').body;
  assert.equal(r.max_tokens, 2000);
  assert.equal(r.prompt_cache_key, undefined);
  assert.equal(r.messages[0].role, 'system');
  // 2) Responses：developer 首条消息 + 显式断点 + prompt_cache_key + 缓存时长，默认不在服务端存储
  await b.api('saveSettings', { settings: { ai: { ...base, provider: 'openai', openaiApi: 'responses', baseUrl: llm.url, model: 'mock-resp', openaiCacheTtl: 'ttl:12h', explicitBreakpoint: true } } });
  c = await b.api('aiCacheTest');
  assert.equal(c.api, 'OpenAI Responses');
  assert.equal(c.hit, true);
  assert.equal(c.second.cacheRead, 3072);
  r = lastReq('/v1/responses').body;
  assert.equal(r.input[0].role, 'developer');
  assert.deepEqual(r.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit' });
  assert.equal(r.prompt_cache_key, 'browserbot-cachetest');
  assert.deepEqual(r.prompt_cache_options, { ttl: '12h' });
  assert.equal(r.store, false);
  assert.equal(r.max_output_tokens, 2000);
  assert.equal(r.instructions, undefined);
  // 3) Claude：system 块 cache_control（1 小时），API 版本头，非官方地址不加拒答回退
  await b.api('saveSettings', { settings: { ai: { ...base, provider: 'anthropic', baseUrl: llm.base, model: 'claude-opus-5-5', cacheTtl: '1h', effort: 'medium' } } });
  c = await b.api('aiCacheTest');
  assert.equal(c.api, 'Claude Messages');
  assert.equal(c.hit, true);
  assert.equal(c.first.cacheWrite, 3000);
  const m = lastReq('/v1/messages');
  assert.equal(m.headers['anthropic-version'], '2026-10-21');
  assert.deepEqual(m.body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(m.body.output_config, { effort: 'medium' });
  assert.equal(m.body.fallbacks, undefined);
  assert.equal(m.body.temperature, undefined, 'Claude 请求不应带 temperature');
  // 关闭缓存后不再发送缓存参数
  await b.api('saveSettings', { settings: { ai: { cache: false } } });
  await b.api('aiCacheTest');
  assert.equal(lastReq('/v1/messages').body.system[0].cache_control, undefined);
});

test('AI 代理：Responses 服务端会话续接（previous_response_id）与用量日志', async ({ b, llm }) => {
  await b.api('saveSettings', { settings: { ai: { provider: 'openai', openaiApi: 'responses', baseUrl: llm.url, apiKey: 'k', model: 'mock-resp', cache: true, stateful: true, explicitBreakpoint: false, openaiCacheTtl: '' } } });
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const n0 = llm.requests.length;
  const r = ok(await b.api('aiAgent', { goal: '填写用户名 erin 并提交', tabId: f.tabId, maxSteps: 5 }));
  assert.deepEqual(r.recorded.map((s) => s.cmd), ['type', 'click']);
  const reqs = llm.requests.slice(n0).filter((x) => x.path === '/v1/responses');
  assert.equal(reqs.length, 2);
  assert.equal(reqs[0].body.store, true);
  assert.equal(reqs[0].body.input[0].role, 'developer');
  assert.equal(reqs[0].body.prompt_cache_key, 'browserbot-agent');
  assert.ok(reqs[1].body.previous_response_id?.startsWith('resp_'), '第二轮应续接上一轮');
  assert.ok(!reqs[1].body.input.some((x) => x.role === 'developer'), '续接时不应重发系统提示');
  assert.match(reqs[1].body.input[0].content[0].text, /上一轮动作结果/);
  assert.ok(r.vars.$aiUsage.cacheRead >= 3072, '两轮合计应有缓存命中');
  const logs = await b.evalSW('BB.events.filter(e => e.type === "log").map(e => e.msg).join("\\n")');
  assert.match(logs, /🤖 第 2 轮：已完成（输入 3200 · 缓存命中 3072 · 输出 40）/);
  await b.api('saveSettings', { settings: { ai: { stateful: false } } });
});

// ---------- 智能引擎（默认）：DOM 为主，必要时才接管 ----------
test('智能引擎：常规操作不接管页面（无提示条），必须时才接管', async ({ b }) => {
  // 模拟普通启动的 Chrome（非静默）：不确定静默时，智能引擎只用 DOM 事件
  await b.evalSW(`BB.Run.silentOk = false; chrome.storage.session.set({ bbSilent: false }); self.__att = 0; self.__origAttach2 ??= chrome.debugger.attach; chrome.debugger.attach = (...a) => { self.__att++; return self.__origAttach2.apply(chrome.debugger, a); }; 1`);
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#username', value: '智能' },
    { cmd: 'type', target: '#ctrl', value: 'react' },
    { cmd: 'select', target: '@name=city', value: '上海' },
    { cmd: 'check', target: '@name=agree' },
    { cmd: 'click', target: '#confirm-btn' },
    { cmd: 'extract', target: '#out', value: 'dlg' },
    { cmd: 'click', target: 'text=提交' },
    { cmd: 'extract', target: '#out', value: 'out' },
    { cmd: 'request', target: '/api/items?page=2', value: 'res' },
    { cmd: 'eval', target: 'n', value: 'document.querySelectorAll("input").length' },
  ], { human: false }));
  assert.equal(r.vars.dlg, 'confirm:true', 'DOM 模式下也应自动处理 confirm');
  assert.match(r.vars.out, /^submitted:智能\|\|sh\|true\|trusted=false$/);
  assert.equal(r.vars.res.body.page, 2, 'request 不需要接管页面');
  assert.equal(r.vars.n, 4, "DOM 模式的 eval 经页面环境注入执行");
  assert.equal(await f.eval('document.getElementById("ctrlState").textContent'), 'react');
  assert.equal(await b.evalSW('self.__att'), 0, '常规步骤不应调用 chrome.debugger.attach');
  const frames = await b.open(`${SITE}/iframe-tree.html`);
  await sleep(400);
  const snap = await b.api('snapshot', { tabId: frames.tabId });
  const submit = snap.items.find((it) => it.loc === '#outer >> #second >> #go');
  ok(await steps(b, frames.tabId, [
    { cmd: 'type', target: '#outer >> #second >> @name=kw', value: 'auto' },
    { cmd: 'click', target: 'ref:' + submit.ref },
    { cmd: 'waitFor', target: '#outer >> #result', value: 'visible' },
  ], { engine: 'auto', human: false }));
  assert.equal(await b.api('read', { tabId: frames.tabId, target: '#outer >> #result' }), 'second:auto:false');
  assert.equal(await b.evalSW('self.__att'), 0, '快照和常规 iframe 操作无需调试器');
  // target=_blank 链接：合成点击被拦截时自动补开新标签
  const l = await b.open(`${SITE}/list.html`);
  await l.eval(`[...document.querySelectorAll('#list a.title')].forEach(a => a.target = '_blank')`);
  const r2 = ok(await steps(b, l.tabId, [
    { cmd: 'click', target: 'text=商品 1-3' },
    { cmd: 'switchTab', target: '/detail/102' },
    { cmd: 'extract', target: '#detail', value: 'd' },
    { cmd: 'closeTab' },
  ], { human: false }));
  assert.equal(r2.vars.d, '详情 102');
  assert.equal(await b.evalSW('self.__att'), 0);
  // 网络监听：智能模式下用页面挂钩抓 fetch / XHR，不接管页面；页面加载时发出的请求也能抓到
  const r3 = ok(await steps(b, l.tabId, [
    { cmd: 'listen', target: '/api/items' },
    { cmd: 'open', target: `${SITE}/list.html?again=1` },
    { cmd: 'waitPacket', value: 'p1' },
    { cmd: 'click', target: '#next' },
    { cmd: 'waitPacket', value: 'p2' },
    { cmd: 'stopListen' },
  ], { human: false }));
  assert.equal(r3.vars.p1.body.page, 1, '页面加载时的请求应被 document_start 挂钩抓到');
  assert.equal(r3.vars.p2.body.page, 2);
  assert.equal(r3.vars.p2.type, 'Fetch');
  assert.equal(await b.evalSW('self.__att'), 0, '页面挂钩监听不应接管页面');
  assert.deepEqual(await b.evalSW(`chrome.scripting.getRegisteredContentScripts({ ids: ['bb-nethook'] }).then(x => x.length)`), 0, '监听结束后应注销挂钩');
  // 真正只能用 CDP 的步骤（初始化脚本）才接管
  ok(await steps(b, l.tabId, [{ cmd: 'initJs', value: 'window.__x = 1' }], { human: false }));
  assert.equal(await b.evalSW('self.__att'), 1, '只有必须用 CDP 的步骤才接管页面');
  assert.match(await b.evalSW('BB.events.filter(e => e.type === "log").map(e => e.msg).join("\\n")'), /这一步需要 CDP，已临时接管页面/);
  // DOM 引擎下必须 CDP 的步骤给出明确错误
  const r4 = await steps(b, l.tabId, [{ cmd: 'initJs', value: '1' }], { engine: 'dom' });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /需要 CDP/);
});

// ---------- 数据流（SSE / NDJSON / WebSocket）：智能引擎不接管页面 ----------
// 模拟普通启动的 Chrome，并统计 chrome.debugger.attach 次数
const countAttach = (b) => b.evalSW(`BB.Run.silentOk = false; chrome.storage.session.set({ bbSilent: false }); self.__attN = 0; self.__origAttachN ??= chrome.debugger.attach; chrome.debugger.attach = (...a) => { self.__attN++; return self.__origAttachN.apply(chrome.debugger, a); }; 1`);
const ssePage = (n, q) => Array.from({ length: n }, (_, i) => `id: ${i + 1}\ndata: ${JSON.stringify({ n: i + 1, q })}\n\n`).join('');

test('数据流（智能引擎）：fetch / XHR 的 SSE 逐条抓取、完整响应解析、请求头与请求体，页面读取不受影响且不接管', async ({ b }) => {
  await countAttach(b);
  const f = await b.open(`${SITE}/stream.html`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/api/', opts: { types: 'Fetch,XHR,EventSource' } },
    { cmd: 'click', target: '#sse' },
    { cmd: 'waitPacket', value: 'msgs', opts: { types: 'EventSource', count: 5 } },
    { cmd: 'waitPacket', target: '/api/sse', value: 'full', opts: { types: 'Fetch' } },
    { cmd: 'click', target: '#nd' },
    { cmd: 'waitPacket', target: '/api/ndjson', value: 'row', opts: { pick: '[1].name' } },
    { cmd: 'click', target: '#xsse' },
    { cmd: 'waitPacket', value: 'xn', opts: { types: 'EventSource', count: 3, pick: 'n' } },
    { cmd: 'waitPacket', value: 'xfull', opts: { types: 'XHR' } },
    // 监听期间请求失败：页面看到的错误、未处理的拒绝（unhandledrejection）与原生一致
    { cmd: 'eval', target: 'fail', value: `(async () => {
      let unhandled = 0; const on = () => unhandled++; addEventListener('unhandledrejection', on);
      let msg = ''; try { await fetch('http://127.0.0.1:9/x'); } catch (e) { msg = e.constructor.name + ':' + e.message; }
      fetch('http://127.0.0.1:9/y');
      await new Promise((r) => setTimeout(r, 500));
      removeEventListener('unhandledrejection', on);
      return msg + '|' + unhandled; })()` },
    { cmd: 'stopListen' },
  ], { human: false }));
  const { msgs, full, row, xn, xfull } = r.vars;
  assert.equal(r.vars.fail, 'TypeError:Failed to fetch|1');
  assert.deepEqual(msgs.map((m) => m.data.n), [1, 2, 3, 4, 5], 'SSE 消息逐条到达，data 自动解析');
  assert.deepEqual([msgs[0].type, msgs[0].method, msgs[0].event, msgs[0].id, msgs[0].data.q], ['EventSource', 'POST', 'message', '1', '{"q":"你好"}']);
  assert.match(msgs[0].url, /\/api\/sse\?n=5$/);
  assert.deepEqual([full.type, full.status, full.statusText, full.reqHeaders['x-req'], full.postData], ['Fetch', 200, 'OK', 'chat', '{"q":"你好"}']);
  assert.match(full.headers['content-type'], /event-stream/);
  assert.deepEqual(full.body.map((e) => e.data.n), [1, 2, 3, 4, 5], '完整响应的 SSE 解析为事件数组');
  assert.equal(row, '第2行', 'NDJSON 解析为数组，pick 取路径');
  assert.deepEqual(xn, [1, 2, 3], 'XHR 的 SSE 流同样逐条到达');
  assert.deepEqual([xfull.type, xfull.reqHeaders['x-via'], xfull.body.length], ['XHR', 'xhr', 3]);
  // 页面自己的流式读取、XHR、NDJSON 结果与不监听时完全一致；没有 window.postMessage；没有接管页面
  const page = await f.eval(`({ sse: document.getElementById('sseOut').textContent, nd: document.getElementById('ndOut').textContent, x: document.getElementById('xsseOut').textContent, msg: window.__msgEvents })`);
  assert.equal(page.sse, ssePage(5, '{"q":"你好"}'));
  assert.equal(page.nd, [1, 2, 3, 4].map((i) => JSON.stringify({ i, name: `第${i}行` }) + '\n').join(''));
  assert.equal(page.x, ssePage(3, ''));
  assert.equal(page.msg, 0, '不应发出 window.postMessage');
  assert.equal(await b.evalSW('self.__attN'), 0, '页面挂钩不应接管页面');
});

test('数据流（智能引擎）：WebSocket 帧、EventSource、页面加载时建立的连接；替换的函数与原生无异，停止后恢复', async ({ b }) => {
  await countAttach(b);
  const f = await b.open(`${SITE}/stream.html`);
  const probe = `(() => {
    const T = Function.prototype.toString;
    let noNew;
    try { WebSocket('ws://127.0.0.1:1/'); } catch (e) { noNew = e.message; }
    return {
      src: [fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send, XMLHttpRequest.prototype.setRequestHeader, WebSocket, WebSocket.prototype.send, EventSource, T].map((x) => T.call(x)).join('|'),
      own: Function.prototype.toString.toString(),
      lens: [fetch.length, XMLHttpRequest.prototype.open.length, XMLHttpRequest.prototype.send.length, WebSocket.length, EventSource.length, WebSocket.prototype.send.length].join(),
      names: [fetch.name, XMLHttpRequest.prototype.send.name, WebSocket.name, EventSource.name].join(),
      shape: ['prototype' in fetch, 'prototype' in XMLHttpRequest.prototype.send, Object.getOwnPropertyNames(WebSocket).join(), Object.getOwnPropertyNames(fetch).join()].join('|'),
      descs: [[WebSocket, 'prototype'], [WebSocket, 'length'], [window, 'WebSocket'], [window, 'fetch'], [XMLHttpRequest.prototype, 'send'], [Function.prototype, 'toString']].map(([o, k]) => { const d = Object.getOwnPropertyDescriptor(o, k); return [d.writable, d.enumerable, d.configurable].join(); }).join('|'),
      consts: [WebSocket.OPEN, WebSocket.CLOSED, EventSource.CLOSED].join(), noNew,
      ctor: WebSocket.prototype.constructor === WebSocket && Object.getPrototypeOf(WebSocket) === EventTarget,
      sub: (() => { class X extends WebSocket {} return X.prototype instanceof WebSocket; })(),
      globals: Object.getOwnPropertyNames(window).filter((k) => /^__bbNet/i.test(k)).join(),
    };
  })()`;
  const native = await f.eval(probe);
  // 先监听再打开页面：页面一加载就建立的 WebSocket 也能抓到（document_start 挂钩）
  const r1 = ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/ws', opts: { types: 'WebSocket' } },
    { cmd: 'open', target: `${SITE}/stream.html?autows=1` },
    { cmd: 'waitPacket', value: 'frames', opts: { count: 7 } },
  ], { human: false, persist: true }));
  const fr = r1.vars.frames;
  const val = (x) => (x.binary ? x.data.base64 : x.data);
  assert.deepEqual(fr.filter((x) => x.dir === 'send').map(val), ['hello', { a: 1 }, 'AQID']);
  assert.deepEqual(fr.filter((x) => x.dir === 'recv').map(val), [{ hello: 'welcome' }, 'echo:hello', 'echo:{"a":1}', '/wECAw==']);
  assert.ok(fr.every((x) => x.type === 'WebSocket' && x.url === 'ws://127.0.0.1:17380/ws'));
  await sleep(200);
  assert.equal(await f.eval(`document.getElementById('wsOut').textContent`), JSON.stringify(['{"hello":"welcome"}', 'echo:hello', 'echo:{"a":1}', 'bin:255,1,2,3']));
  // 监听期间：替换后的函数在名字、参数个数、toString、属性形状、构造与继承上与原生一致，没有多出全局变量
  const hooked = await f.eval(probe);
  assert.deepEqual(hooked, native);
  await f.eval(`window.__hooked = { fetch, open: XMLHttpRequest.prototype.open, ws: WebSocket, es: EventSource }; 1`);
  // EventSource：页面挂钩记录默认的 message 事件（命名事件需 cdp 引擎）；页面自己的命名事件照常收到
  const r2 = ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/api/sse', opts: { types: 'EventSource' } },
    { cmd: 'click', target: '#es' },
    { cmd: 'waitPacket', value: 'es', opts: { count: 2 } },
  ], { human: false, persist: true }));
  assert.deepEqual(r2.vars.es.map((m) => [m.event, m.data.n, m.id]), [['message', 1, '1'], ['message', 3, '3']]);
  await f.eval(`window.__hooked.es = EventSource; 1`);
  for (let i = 0; i < 20 && !(await f.eval(`document.getElementById('esOut').textContent`)); i++) await sleep(100);
  assert.equal(await f.eval(`document.getElementById('esOut').textContent`), JSON.stringify(['{"n":1,"q":""}', 'tick:{"n":2}', '{"n":3,"q":""}', 'tick:{"n":4}']));
  // 停止监听：页面恢复原生函数，注销挂钩；全程没有接管页面、没有 postMessage
  ok(await steps(b, f.tabId, [{ cmd: 'stopListen' }], { human: false }));
  const after = await f.eval(`({ fetch: fetch !== __hooked.fetch, open: XMLHttpRequest.prototype.open !== __hooked.open, ws: WebSocket !== __hooked.ws, es: EventSource !== __hooked.es, ctor: WebSocket.prototype.constructor === WebSocket, msg: window.__msgEvents })`);
  assert.deepEqual(after, { fetch: true, open: true, ws: true, es: true, ctor: true, msg: 0 });
  assert.deepEqual(await f.eval(probe), native);
  assert.equal(await b.evalSW(`chrome.scripting.getRegisteredContentScripts({ ids: ['bb-nethook'] }).then(x => x.length)`), 0, '监听结束后应注销挂钩');
  assert.equal(await b.evalSW('self.__attN'), 0, '页面挂钩不应接管页面');
});

test('数据流：不会结束的流逐条到达（智能 / CDP）；页面中止、停止监听后连接都会关闭', async ({ b }) => {
  await countAttach(b);
  const open = async () => (await (await fetch(`${SITE}/api/open-streams`)).json()).open;
  // 等到服务器端仍打开的持续流连接数为 want，返回用时（毫秒）；超时返回 -1
  const until = async (want, ms = 9000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if ((await open()) === want) return Date.now() - t0; await sleep(100); }
    return -1;
  };
  const click = (id) => f.eval(`document.getElementById('${id}').click()`);
  const f = await b.open(`${SITE}/stream.html`);
  await click('fv');
  for (let i = 0; i < 50 && !(await f.eval(`document.getElementById('fvOut').textContent`)); i++) await sleep(100);
  await click('fvCancel');
  const native = await until(0);
  assert.ok(native >= 0, '不监听时：页面取消读取后连接关闭');
  for (const engine of ['auto', 'cdp']) {
    const r = ok(await steps(b, f.tabId, [
      { cmd: 'listen', target: '/api/forever', opts: { types: 'EventSource' } },
      { cmd: 'click', target: '#fv' },
      { cmd: 'waitPacket', value: 'm', opts: { count: 3, pick: 'i' } },
      { cmd: 'click', target: '#fvAbort' },
    ], { engine, human: false }));
    assert.deepEqual(r.vars.m, [1, 2, 3], `${engine}：流不结束也能逐条拿到`);
    assert.ok((await until(0)) >= 0, `${engine}：页面中止请求后连接应关闭`);
  }
  // 页面只取消读取、不中止请求：克隆的那一份在监听期间继续读；停止监听时取消它，连接随之关闭，不会残留
  ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/api/forever', opts: { types: 'EventSource' } },
    { cmd: 'click', target: '#fv' },
    { cmd: 'waitPacket', value: 'm', opts: { count: 2 } },
    { cmd: 'click', target: '#fvCancel' },
  ], { human: false, persist: true }));
  const during = await until(0, native + 1500);
  ok(await steps(b, f.tabId, [{ cmd: 'stopListen' }], { human: false }));
  const afterStop = await until(0);
  assert.ok(afterStop >= 0, '停止监听后连接应关闭');
  // pipeThrough 后取消（会释放源头的锁）：监听期间也能察觉页面已放弃，取消克隆的那一份，连接关闭
  ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/api/forever', opts: { types: 'EventSource' } },
    { cmd: 'click', target: '#fvPipe' },
    { cmd: 'waitPacket', value: 'm', opts: { count: 2 } },
    { cmd: 'click', target: '#fvPipeCancel' },
  ], { human: false, persist: true }));
  const piped = await until(0, 5000);
  ok(await steps(b, f.tabId, [{ cmd: 'stopListen' }], { human: false }));
  assert.ok(piped >= 0, '页面放弃自己那一份后，监听期间连接也应关闭');
  // 已知限制：克隆后页面只取消自己那一份时，连接要等克隆的那一份也取消（停止监听 / 流结束 / 达到上限）才关闭
  console.log(`    页面取消读取后连接关闭用时：不监听 ${native}ms；监听中 ${during < 0 ? '保持到停止监听' : during + 'ms'}，停止监听后 ${afterStop}ms；pipeThrough 后取消 ${piped}ms`);
  assert.equal(await b.evalSW('self.__attN'), 1, '只有 cdp 引擎那一轮接管页面');
});

test('waitPacket：count / all / fitCount / pick', async ({ b }) => {
  await countAttach(b);
  const l = await b.open(`${SITE}/list.html`);
  const r = ok(await steps(b, l.tabId, [
    { cmd: 'listen', target: '/api/items' },
    { cmd: 'click', target: '#next' },
    { cmd: 'waitPacket', value: 'x', opts: { count: 2, timeout: 1000, optional: true } },
    { cmd: 'click', target: '#next' },
    { cmd: 'waitPacket', value: 'items', opts: { count: 2, pick: 'items' } },
    { cmd: 'waitPacket', value: 'rest', opts: { all: true } },
    { cmd: 'waitPacket', value: 'none', opts: { count: 2, timeout: 600, fitCount: false } },
    { cmd: 'waitPacket', value: 'one', opts: { timeout: 500, fitCount: false } },
    { cmd: 'stopListen' },
  ], { human: false }));
  assert.equal(r.vars.x, undefined);
  assert.match(r.vars.$error, /需要 2 个，已收到 1 个/, '数量不够时报错');
  assert.deepEqual(r.vars.items.map((i) => i.title), [2, 3].flatMap((p) => [1, 2, 3, 4, 5].map((i) => `商品 ${p}-${i}`)), '超时时未取走的包仍在队列；多个包 pick 到的数组合并');
  assert.deepEqual([r.vars.rest, r.vars.none, r.vars.one], [[], [], null]);
  assert.equal(await b.evalSW('self.__attN'), 0);
});

test('CDP 引擎：SSE（fetch 流逐条、EventSource 含命名事件）、WebSocket 帧、请求头与请求体', async ({ b }) => {
  const f = await b.open(`${SITE}/stream.html`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'listen', target: '/api/sse', opts: { types: 'Fetch,EventSource' } },
    { cmd: 'click', target: '#sse' },
    { cmd: 'waitPacket', value: 'msgs', opts: { types: 'EventSource', count: 5, pick: 'n' } },
    { cmd: 'waitPacket', value: 'full', opts: { types: 'Fetch' } },
    { cmd: 'click', target: '#es' },
    { cmd: 'waitPacket', value: 'es', opts: { count: 4 } },
    { cmd: 'listen', target: '/ws', opts: { types: 'WebSocket' } },
    { cmd: 'click', target: '#ws' },
    { cmd: 'waitPacket', value: 'frames', opts: { count: 7 } },
  ], { engine: 'cdp', human: false }));
  const { msgs, full, es, frames } = r.vars;
  assert.deepEqual(msgs, [1, 2, 3, 4, 5]);
  assert.deepEqual([full.type, full.status, full.statusText, full.reqHeaders['x-req'], full.postData, full.body.length], ['Fetch', 200, 'OK', 'chat', '{"q":"你好"}', 5]);
  assert.deepEqual(es.map((m) => [m.event, m.data.n]), [['message', 1], ['tick', 2], ['message', 3], ['tick', 4]]);
  const val = (x) => (x.binary ? x.data.base64 : x.data);
  assert.deepEqual(frames.filter((x) => x.dir === 'send').map(val), ['hello', { a: 1 }, 'AQID']);
  assert.deepEqual(frames.filter((x) => x.dir === 'recv').map(val), [{ hello: 'welcome' }, 'echo:hello', 'echo:{"a":1}', '/wECAw==']);
  await sleep(200);
  assert.equal(await f.eval(`document.getElementById('sseOut').textContent`), ssePage(5, '{"q":"你好"}'));
});

test('运行参数：参数默认值生效、运行时传入覆盖；演示流程已内置且可补回', async ({ b }) => {
  const flow = await b.api('saveFlow', { flow: { id: 'p_test', name: '参数测试', params: [{ name: 'who', desc: '名字', default: '默认' }, { name: 'n', default: 2 }], steps: [{ cmd: 'set', target: 'out', value: '=who + "×" + n' }] } });
  const f = await b.open(`${SITE}/form.html`);
  assert.equal(ok(await b.api('run', { flowId: flow.id, tabId: f.tabId, wait: true })).vars.out, '默认×2');
  assert.equal(ok(await b.api('run', { flowId: flow.id, tabId: f.tabId, vars: { who: '张三' }, wait: true })).vars.out, '张三×2');
  const ids = (await b.api('listFlows')).map((x) => x.id);
  for (const id of ['ex_amazon_search', 'ex_amazon_detail', 'ex_tiktok_followers', 'ex_tiktok_search', 'ex_github_stars']) assert.ok(ids.includes(id), '缺少演示 ' + id);
  const amazon = await b.api('getFlow', { id: 'ex_amazon_search' });
  assert.deepEqual(amazon.params.map((p) => p.name), ['keyword', 'pages']);
  assert.deepEqual(await b.api('restoreExamples'), []);
  await b.api('deleteFlow', { id: 'ex_tiktok_search' });
  assert.deepEqual(await b.api('restoreExamples'), ['演示：TikTok 关键词搜索视频']);
  // 面板：点运行先弹出参数表单，修改后按新值运行
  const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  await sleep(500);
  await p.eval(`(async () => { const s = document.getElementById('flowSel'); s.value = 'p_test'; s.dispatchEvent(new Event('change')); await new Promise(r => setTimeout(r, 400)); const t = document.getElementById('tabSel'); t.dispatchEvent(new Event('focus')); await new Promise(r => setTimeout(r, 300)); t.value = '${f.tabId}'; document.getElementById('btnRun').click(); await new Promise(r => setTimeout(r, 300)); })()`);
  assert.equal(await p.eval('document.getElementById("paramDlg").open'), true, '应弹出运行参数表单');
  assert.equal(await p.eval('document.getElementById("param_0").value'), '默认');
  await p.eval(`document.getElementById('param_0').value = '李四'; document.getElementById('paramRun').click()`);
  for (let i = 0; i < 40 && !/完成|出错/.test(await p.eval('document.getElementById("statusText").textContent')); i++) await sleep(150);
  assert.match(await p.eval('document.getElementById("statusText").textContent'), /完成/);
  await p.eval(`document.querySelector('[data-tab=log]').click(); const v = document.getElementById('varSel'); v.value = 'out'; v.dispatchEvent(new Event('change'))`);
  assert.match(await p.eval('document.getElementById("dataView").textContent'), /李四×2/);
});

test('超时：单步最长时间、等待人工、整个流程，都不会无限等待', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const t0 = Date.now();
  const r1 = await steps(b, f.tabId, [{ cmd: 'eval', value: 'await new Promise(() => {})', opts: { stepTimeout: 1500 } }], { engine: 'dom' });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /超过单步最长时间 1\.5 秒/);
  assert.ok(Date.now() - t0 < 8000, '应在超时后很快结束');
  const r2 = await steps(b, f.tabId, [{ cmd: 'waitUser', value: '人工审核', opts: { timeout: 1200 } }, { cmd: 'set', target: 'x', value: '1' }]);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /等待人工处理超过 1\.2 秒/);
  const r3 = await steps(b, f.tabId, [{ cmd: 'wait', value: '5000' }, { cmd: 'set', target: 'x', value: '1' }], { runTimeout: 1500 });
  assert.equal(r3.status, 'timeout');
  assert.match(r3.error, /流程运行超过 1\.5 秒/);
  const r4 = ok(await steps(b, f.tabId, [
    { cmd: 'eval', value: 'await new Promise(() => {})', opts: { stepTimeout: 800, optional: true } },
    { cmd: 'set', target: 'after', value: 'yes' },
  ], { engine: 'dom' }));
  assert.equal(r4.vars.after, 'yes', 'optional 的超时步骤跳过后流程继续');
  assert.equal((await b.api('state')).running, null);
});

// ---------- 长流程：片段 / 工作流 / 断点续跑 ----------
test('片段：独立作用域、参数传入、输出带回、起始页自动打开', async ({ b }) => {
  await b.api('saveFlow', { flow: { id: 'seg_t1', name: '加感叹号', kind: 'segment', params: [{ name: 'kw', default: 'x' }], outputs: [{ name: 'result' }], steps: [
    { cmd: 'set', target: 'leak', value: '内部变量' },
    { cmd: 'set', target: 'result', value: '=kw + "!"' },
  ] } });
  await b.api('saveFlow', { flow: { id: 'seg_t2', name: '读标题', kind: 'segment', startUrl: `${SITE}/form.html`, outputs: [{ name: 'h' }, { name: 'u' }], steps: [
    { cmd: 'extract', target: 'tag:h1', value: 'h' },
    { cmd: 'set', target: 'u', value: '=$url' },
  ] } });
  const l = await b.open(`${SITE}/list.html`);
  const r = ok(await steps(b, l.tabId, [
    { cmd: 'set', target: 'word', value: 'abc' },
    { cmd: 'call', target: '加感叹号', value: 'out', opts: { args: { kw: '${word}' } } },
    { cmd: 'call', target: '加感叹号' },
    { cmd: 'call', target: '读标题', value: 'page' },
  ], { human: false }));
  assert.equal(r.vars.out, 'abc!');
  assert.equal(r.vars.result, 'x!', '不填 value 时按同名写回；参数取默认值');
  assert.equal(r.vars.leak, undefined, '片段内部变量不应泄漏到调用方');
  assert.deepEqual(r.vars.page, { h: '登录', u: `${SITE}/form.html` }, '多个输出合成对象；起始页不匹配时自动打开');
});

test('断点续跑：循环中途失败，修正后从断点继续（保留循环进度与变量）', async ({ b }) => {
  const flow = await b.api('saveFlow', { flow: { id: 'wf_ckpt', name: '断点测试', kind: 'workflow', vars: { list: [1, 2, 3], allow2: false }, steps: [
    { cmd: 'set', target: 'done', value: '=[]' },
    { cmd: 'forEach', target: 'list', value: 'item' },
    { cmd: 'assert', value: 'item != 2 || allow2 == true' },
    { cmd: 'set', target: 'done', value: '=concat(done, [item])' },
    { cmd: 'end' },
  ] } });
  const f = await b.open(`${SITE}/form.html`);
  const r1 = await b.api('run', { flowId: flow.id, tabId: f.tabId, wait: true });
  assert.equal(r1.ok, false);
  const c = await b.api('getCheckpoint', { flowId: flow.id });
  assert.equal(c.pc, 2);
  assert.equal(c.loops[0].i, 1);
  assert.deepEqual(c.vars.done, [1]);
  const r2 = ok(await b.api('run', { flowId: flow.id, tabId: f.tabId, resume: true, vars: { allow2: true }, wait: true }));
  assert.deepEqual(r2.vars.done, [1, 2, 3], '应从第 2 轮继续而不是从头开始');
  assert.equal(await b.api('getCheckpoint', { flowId: flow.id }), null, '成功后清除断点');
  // 流程改动后不允许用旧断点续跑
  await b.api('run', { flowId: flow.id, tabId: f.tabId, vars: { allow2: false }, wait: true });
  await b.api('saveFlow', { flow: { ...flow, steps: [...flow.steps, { cmd: 'log', value: 'x' }] } });
  await assert.rejects(b.api('run', { flowId: flow.id, tabId: f.tabId, resume: true, wait: true }), /修改过/);
});

test('AI 拆解：规划 → 创建片段与工作流 → 运行 → 探索并固化片段（参数化）', async ({ b, llm }) => {
  await b.api('saveSettings', { settings: { ai: { provider: 'openai', openaiApi: 'chat', baseUrl: llm.url, apiKey: 'k', model: 'mock', cache: true } } });
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const plan = await b.api('aiPlan', { task: '搜索关键词并采集商品列表', tabId: f.tabId });
  assert.equal(plan.segments.length, 2);
  const created = await b.api('createFromPlan', { plan });
  const wf = await b.api('getFlow', { id: created.workflowId });
  assert.equal(wf.kind, 'workflow');
  assert.deepEqual(wf.steps.filter((s) => s.cmd === 'call').map((s) => s.target), created.segments.map((s) => s.name), 'call 目标应映射为片段名称');
  const search = await b.api('getFlow', { id: created.segments[0].id });
  assert.equal(search.kind, 'segment');
  assert.deepEqual(search.params, [{ name: 'keyword', desc: '关键词' }]);
  assert.equal(search.steps[0].cmd, 'ai', '未确定步骤的片段先用 ai 步骤占位');
  const run = ok(await b.api('run', { flowId: wf.id, tabId: f.tabId, wait: true }));
  assert.ok('items' in run.vars || run.vars.items === undefined);
  // 探索并固化：录到的字面量 erin 应被替换为 ${keyword}
  const comp = await b.api('aiCompileSegment', { id: search.id, tabId: f.tabId, vars: { keyword: 'erin' } });
  assert.deepEqual(comp.steps.map((s) => s.cmd), ['open', 'type', 'click']);
  assert.equal(comp.steps[1].target, '#username');
  assert.equal(comp.steps[1].value, '${keyword}');
  const saved = await b.api('getFlow', { id: search.id });
  assert.equal(saved.steps.length, 3);
  const again = ok(await steps(b, f.tabId, [{ cmd: 'call', target: search.name, opts: { args: { keyword: 'zoe' } } }, { cmd: 'extract', target: '#out', value: 'out' }], { human: false }));
  assert.match(again.vars.out, /^submitted:zoe\|/, '固化后的片段可用新参数重放，无需 AI');
});

test('流程图：工作流结构渲染、片段展开、节点联动', async ({ b }) => {
  await b.api('saveFlow', { flow: { id: 'wf_chart', name: '图示工作流', kind: 'workflow', vars: { list: [1] }, steps: [
    { cmd: 'call', target: '加感叹号', value: 'o', opts: { args: { kw: 'a' } } },
    { cmd: 'forEach', target: 'list', value: 'it' },
    { cmd: 'if', value: 'it > 0' },
    { cmd: 'call', target: '读标题', value: 'p' },
    { cmd: 'else' },
    { cmd: 'log', value: 'skip' },
    { cmd: 'end' },
    { cmd: 'end' },
    { cmd: 'export', target: 'p', value: 'p.json' },
  ] } });
  const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  await sleep(500);
  await p.eval(`(async () => { const s = document.getElementById('flowSel'); s.value = 'wf_chart'; s.dispatchEvent(new Event('change')); await new Promise(r => setTimeout(r, 400)); document.querySelector('[data-tab=chart]').click(); await new Promise(r => setTimeout(r, 600)); })()`);
  const info = await p.eval(`({ calls: document.querySelectorAll('#chart .node.call').length, loops: document.querySelectorAll('#chart .block.loop').length, ifs: document.querySelectorAll('#chart .block.if').length, inner: document.querySelectorAll('#chart .seq.inner .node').length, text: document.getElementById('chart').innerText })`);
  assert.equal(info.calls, 2);
  assert.equal(info.loops, 1);
  assert.equal(info.ifs, 1);
  assert.ok(info.inner >= 4, '展开后应显示片段内部步骤');
  assert.match(info.text, /片段「加感叹号」/);
  assert.match(info.text, /输入：kw=a/);
  await p.eval(`document.querySelector('#chart .block.if .branch:last-child .node').click()`);
  assert.equal(await p.eval(`document.querySelector('.pane.on').id`), 'pane-steps');
  assert.equal(await p.eval(`document.querySelector('.step.sel')?.dataset.i`), '5');
});

// ---------- 能力补齐 ----------
test('相对定位：parent / next / prev / child / children', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const read = (target, prop = 'text') => b.api('read', { tabId: f.tabId, target, prop });
  assert.equal(await read('text=用户名 >> next', 'id'), 'username');
  assert.equal(await read('#username >> prev'), '用户名');
  assert.equal(await read('#username >> parent', 'id'), 'login');
  assert.equal(await read('css:ul.menu >> child=2 >> tag:a'), '菜单B');
  assert.equal(await read('css:ul.menu >> children', 'count'), 2);
  assert.deepEqual(await b.api('read', { tabId: f.tabId, target: 'css:ul.menu >> children', all: true }), ['菜单A', '菜单B']);
  const p = await b.open(`${SITE}/shadow.html`);
  assert.equal(await b.api('read', { tabId: p.tabId, target: 'text=开放影子按钮 >> parent', prop: 'id' }), 'host-open', 'parent 应能越过 shadow-root');
});

test('request（带登录态请求）/ cookies / initJs', async ({ b }) => {
  const l = await b.open(`${SITE}/list.html`);
  await l.eval(`document.cookie = 'bbtest=hello; path=/'`);
  const r = ok(await steps(b, l.tabId, [
    { cmd: 'request', target: '/api/items?page=2', value: 'res' },
    { cmd: 'cookies', value: 'ck' },
    { cmd: 'set', target: 'n', value: '=len(res.body.items)' },
    { cmd: 'initJs', value: 'window.__early = document.readyState' },
    { cmd: 'reload' },
    { cmd: 'eval', target: 'early', value: 'window.__early' },
  ]));
  assert.equal(r.vars.res.status, 200);
  assert.equal(r.vars.res.body.page, 2);
  assert.equal(r.vars.n, 5);
  assert.ok(r.vars.ck.some((c) => c.name === 'bbtest' && c.value === 'hello'));
  assert.equal(r.vars.early, 'loading', '初始化脚本应在页面脚本之前执行');
});

test('下载：download 命令、点击触发后 waitDownload、export 导出 CSV', async ({ b }) => {
  const { readFileSync, existsSync } = await import('node:fs');
  const d = await b.open(`${SITE}/dl.html`);
  const r = ok(await steps(b, d.tabId, [
    { cmd: 'download', target: '#exp', value: 'bb-direct.csv' },
    { cmd: 'set', target: 'first', value: '=$download' },
    { cmd: 'click', target: 'text=导出报表' },
    { cmd: 'waitDownload', value: 'dl' },
    { cmd: 'set', target: 'rows', value: '=csv("a,b\\n1,2")' },
    { cmd: 'export', target: 'rows', value: 'bb-export.csv' },
  ]));
  assert.match(r.vars.first.filename, /bb-direct\.csv$/);
  assert.match(r.vars.dl.filename, /report.*\.csv$/);
  assert.equal(readFileSync(r.vars.dl.filename, 'utf8'), '名称,数量\n苹果,3\n');
  assert.ok(r.vars.first.filename.startsWith(b.downloadDir), '下载应进入隔离目录');
  await sleep(500);
  const exported = `${b.downloadDir}/bb-export.csv`;
  assert.ok(existsSync(exported), '导出文件不存在');
  assert.equal(readFileSync(exported, 'utf8'), '﻿a,b\r\n1,2');
});

test('人工介入：waitUser 暂停，resume 后继续', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await b.evalSW(`self.__wu = BB.api('runSteps', { tabId: ${f.tabId}, steps: [{ cmd: 'waitUser', value: '请扫码登录' }, { cmd: 'set', target: 'after', value: 'yes' }] }); 1`);
  let st;
  for (let i = 0; i < 30; i++) {
    st = await b.api('state');
    if (st.running?.status === 'paused') break;
    await sleep(100);
  }
  assert.equal(st.running?.status, 'paused');
  assert.ok((await b.evalSW('BB.events.filter(e => e.waitUser).pop()?.waitUser')) === '请扫码登录');
  await b.api('resume', { runId: st.running.id });
  const r = ok(await b.evalSW('self.__wu'));
  assert.equal(r.vars.after, 'yes');
});

test('AI 视觉/语义定位点击 aiClick（mock 模型）', async ({ b, llm }) => {
  await b.api('saveSettings', { settings: { ai: { provider: 'openai', baseUrl: llm.url, apiKey: 'test', model: 'mock-model' } } });
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#username', value: 'ai' },
    { cmd: 'aiClick', value: '表单的提交按钮' },
    { cmd: 'extract', target: '#out', value: 'out' },
  ]));
  assert.match(r.vars.out, /^submitted:ai\|/);
  assert.ok((await b.evalSW('BB.events.filter(e => e.type === "log").map(e => e.msg).join("\\n")')).includes('AI 定位「表单的提交按钮」→ @data-testid=submit'));
});

test('跨域 iframe：opts.frame 定位、真实输入与点击', async ({ b }) => {
  const x = await b.open(`${SITE}/xframe.html`);
  await sleep(500);
  const frame = 'localhost:17380/frame2.html';
  ok(await steps(b, x.tabId, [
    { cmd: 'type', target: '@name=kw', value: '跨域', opts: { frame } },
    { cmd: 'click', target: 'text=跨域提交', opts: { frame } },
    { cmd: 'wait', value: '200' },
  ], { engine: 'cdp' }));
  assert.equal(await x.eval('window.__xframe'), '跨域:true');
});

test('iframe 快照：同源、跨域的文字和控件可直接读取、定位和操作', async ({ b }) => {
  for (const [file, frame, button, text, answer] of [
    ['shadow', '#f1', '#fb', 'iframe 提交', '__frame'],
    ['xframe', '#xf', '#go', '跨域提交', '__xframe'],
  ]) {
    const t = await b.open(`${SITE}/${file}.html`);
    const tabId = t.tabId;
    await sleep(350);
    const snap = await b.api('snapshot', { tabId });
    assert.ok(snap.text.includes(text), snap.text);
    const buttonItem = snap.items.find((x) => x.name === text);
    assert.equal(buttonItem.loc, `${frame} >> ${button}`);
    const field = snap.items.find((x) => x.loc?.startsWith(frame + ' >> ') && x.tag === 'input');
    assert.ok(field);
    assert.equal(new Set(snap.items.map((x) => x.ref)).size, snap.items.length);
    assert.equal(await b.api('read', { tabId, target: button }), text);
    assert.equal(await b.api('read', { tabId, target: buttonItem.loc }), text);
    assert.equal((await b.api('locate', { tabId, target: 'ref:' + buttonItem.ref })).count, 1);
    ok(await steps(b, tabId, [
      { cmd: 'type', target: 'ref:' + field.ref, value: '快照' },
      { cmd: 'click', target: buttonItem.loc },
      { cmd: 'wait', value: '100' },
    ], { engine: 'auto', human: false }));
    assert.equal(await t.eval('window.' + answer), '快照:false');
    assert.ok((await b.api('snapshot', { tabId, format: 'text' })).includes(buttonItem.loc));
    assert.equal((await b.api('snapshot', { tabId, maxItems: 1 })).items.length, 1);
  }
});

test('iframe 嵌套：同网址子帧独立，隐藏帧不泄露内容，刷新后旧 ref 失效', async ({ b }) => {
  const t = await b.open(`${SITE}/iframe-tree.html`);
  const tabId = t.tabId;
  await sleep(450);
  const snap = await b.api('snapshot', { tabId });
  assert.ok(snap.text.includes('子页正文'));
  assert.ok(!JSON.stringify(snap).includes('隐藏内容'));
  assert.ok(!JSON.stringify(snap).includes('密码内容'));
  const buttons = snap.items.filter((x) => x.name === '跨域提交');
  assert.equal(buttons.length, 2);
  const second = buttons.find((x) => x.loc === '#outer >> #second >> #go');
  assert.ok(second);
  assert.equal(await b.api('read', { tabId, target: '#same' }), '主页面');
  await assert.rejects(b.api('read', { tabId, target: '#go' }), /iframe/);
  const r = ok(await steps(b, tabId, [
    { cmd: 'type', target: '#outer >> #second >> @name=kw', value: '第二个' },
    { cmd: 'click', target: 'ref:' + second.ref },
    { cmd: 'waitFor', target: '#outer >> #result', value: 'visible' },
    { cmd: 'extract', target: '#outer >> #result', value: 'out' },
  ], { engine: 'cdp', human: false }));
  assert.equal(r.vars.out, 'second:第二个:true');
  assert.equal(await b.api('read', { tabId, target: '#outer >> #first >> @name=kw', prop: 'value' }), '');
  await t.eval('new Promise(resolve => { const f = document.querySelector("#outer"); f.onload = () => resolve(true); f.src = f.src; })');
  await assert.rejects(b.api('read', { tabId, target: 'ref:' + second.ref }));
  assert.equal(await b.api('read', { tabId, target: second.loc }), '跨域提交');
  const clickSecond = () => steps(b, tabId, [{ cmd: 'click', target: second.loc }], { engine: 'cdp', human: false });
  await b.api('pick', { tabId });
  ok(await clickSecond());
  await sleep(200);
  assert.equal((await b.evalSW('BB.events.findLast(e => e.type === "picked")')).loc, second.loc);
  await b.api('recStart', { tabId });
  try { ok(await clickSecond()); }
  finally {
    const { steps: recorded } = await b.api('recStop');
    assert.equal(recorded.at(-1).target, second.loc);
    assert.ok(!recorded.at(-1).opts?.frame);
  }
});

test('上传控件：隐藏文件框、自定义按钮、同源和跨域 iframe、路径错误与多选', async ({ b }) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-upload-'));
  const file = join(dir, '样例 one.txt'), empty = join(dir, 'empty.txt');
  writeFileSync(file, 'test-data');
  writeFileSync(empty, '');
  const t = await b.open(`${SITE}/upload.html`);
  const upload = (target, value) => steps(b, t.tabId, [{ cmd: 'upload', target, value }], { engine: 'auto', human: false });
  try {
    await t.eval(`Promise.all(['same', 'cross'].map(id => new Promise(resolve => {
      const f = document.createElement('iframe');
      f.id = id;
      f.src = id === 'same' ? '/upload.html' : 'http://localhost:17380/upload.html';
      f.onload = () => resolve(true);
      document.body.appendChild(f);
    })))`);
    await sleep(350);
    for (const prefix of ['', '#same >> ', '#cross >> ']) {
      ok(await upload(prefix + '#real', empty));
      assert.equal(await b.api('read', { tabId: t.tabId, target: prefix + '#out' }), '已选：empty.txt');
      ok(await upload(prefix + '#pick', file));
      assert.equal(await b.api('read', { tabId: t.tabId, target: prefix + '#out' }), '已选：样例 one.txt');
    }
    assert.equal(await t.eval('document.querySelector("#real").files[0].text()'), 'test-data');
    // 在本机测试站提交 multipart 表单，验证控件拿到的文件实际可读。
    const body = await t.eval(`(async () => {
      const form = new FormData();
      form.append('attachment', document.querySelector('#real').files[0]);
      const res = await fetch('/api/sse?n=1&gap=1', { method: 'POST', body: form });
      return (await res.text()).includes('test-data');
    })()`);
    assert.ok(body);
    await t.eval(`(() => {
      document.body.insertAdjacentHTML('beforeend', '<label id="label" for="real">选附件</label><button id="dynamic">新建</button><button id="none">空按钮</button>');
      document.querySelector('#dynamic').onclick = () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.onchange = () => document.querySelector('#out').textContent = input.files[0].name;
        input.click();
      };
      window.attempts = 0;
      document.querySelector('#pick').addEventListener('click', () => window.attempts++);
    })()`);
    const label = (await b.api('snapshot', { tabId: t.tabId })).items.find((it) => it.loc === '#label');
    assert.equal(label.type, 'file');
    assert.match((await steps(b, t.tabId, [{ cmd: 'click', target: '#label' }])).error, /upload/);
    assert.match((await upload('#real', 'relative.txt')).error, /绝对路径/);
    assert.match((await upload('#pick', join(dir, 'missing.txt'))).error, /无法读取/);
    assert.equal(await t.eval('window.attempts'), 0, '文件无效时不应点击按钮');
    assert.match((await upload('#real', [file, empty])).error, /多选/);
    assert.match((await upload('#none', file)).error, /未打开文件选择器/);
    ok(await upload('#dynamic', file));
    assert.equal(await t.eval("document.querySelector('#out').textContent"), '样例 one.txt');
    ok(await upload('ref:' + label.ref, empty));
    assert.equal(await t.eval("document.querySelector('#out').textContent"), '已选：empty.txt');
    await t.eval('document.querySelector("#real").multiple = true');
    ok(await upload('#real', [file, empty]));
    assert.deepEqual(await t.eval('Array.from(document.querySelector("#real").files, f => f.name)'), ['样例 one.txt', 'empty.txt']);
    await t.eval('document.querySelector("#real").style.display = "block"');
    assert.ok(!JSON.stringify((await b.api('snapshot', { tabId: t.tabId })).items).includes('fakepath'));
  } finally {
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('上传控件：等待新的成功或失败提示，超时不重复提交', async ({ b }) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-upload-result-'));
  const file = join(dir, 'sample.txt');
  writeFileSync(file, 'result test');
  const t = await b.open(`${SITE}/upload.html`);
  const opts = { success: '#success', failure: '#error', timeout: 2000, retry: 2 };
  const upload = (over = {}) => steps(b, t.tabId, [{ cmd: 'upload', target: '#pick', value: file, opts: { ...opts, ...over } }], { human: false });
  try {
    await t.eval(`(() => {
      window.attempts = 0;
      window.outcome = 'success';
      document.querySelector('#pick').addEventListener('click', () => window.attempts++);
      document.querySelector('#real').addEventListener('change', () => {
        if (window.outcome) setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<div id="' + window.outcome + '">result</div>'), 120);
      });
    })()`);
    ok(await upload());
    assert.match((await upload()).error, /已经可见/);
    assert.equal(await t.eval('window.attempts'), 1);
    await t.eval("document.querySelector('#success').remove(); window.outcome = 'error'; document.querySelector('#real').value = ''");
    assert.match((await upload()).error, /上传失败/);
    assert.equal(await t.eval('window.attempts'), 2);
    await t.eval("document.querySelector('#error').remove(); window.outcome = ''; document.querySelector('#real').value = ''");
    assert.match((await upload({ timeout: 600 })).error, /核对结果/);
    assert.equal(await t.eval('window.attempts'), 3);
  } finally {
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('上传控件（真实侧边栏）：本次运行选文件，保留原流程的参数', async ({ b }) => {
  const flow = await b.api('saveFlow', { flow: { name: '本次选择文件', steps: [
    { cmd: 'upload', target: '#pick', value: '${file}' },
    { cmd: 'upload', target: '#frame >> #real', value: '', opts: { success: '#frame >> text:已选：' } },
  ] } });
  const t = await b.open(`${SITE}/upload.html`);
  await t.eval(`new Promise(resolve => {
    const f = document.createElement('iframe');
    f.id = 'frame';
    f.src = 'http://localhost:17380/upload.html';
    f.onload = () => resolve(true);
    document.body.appendChild(f);
  })`);
  const dir = mkdtempSync(join(tmpdir(), 'bb-panel-upload-'));
  const file = join(dir, '本次选取.txt');
  const data = 'x'.repeat(6 * 1024 * 1024) + '选取成功';
  writeFileSync(file, data);
  const p = await openSidePanel(b);
  try {
    await b.evalSW(`chrome.tabs.update(${t.tabId}, { active: true })`);
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(flow.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#stepList .cmd')?.value === 'upload'"));
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#paramDlg').open && !!document.querySelector('#paramFields input[type=file]')"));
    assert.equal(await p.eval("document.querySelectorAll('#paramFields input[type=file]').length"), 2);
    for (const [attempt, i] of [0, 0, 1].entries()) {
      const { result } = await b.cdp.send('Runtime.evaluate', { expression: `document.querySelectorAll('#paramFields input[type=file]')[${i}]` }, p.session);
      await b.cdp.send('DOM.setFileInputFiles', { files: [file], objectId: result.objectId }, p.session);
      assert.ok(await waitFor(p, `document.querySelector('#param_${i}').disabled`));
      if (!attempt) {
        await realClick(b, p, '#paramFields .upload-param button');
        assert.ok(await waitFor(p, "!document.querySelector('#param_0').disabled && !document.querySelector('#file_0').files.length"));
      }
    }
    await p.eval(`(() => {
      window.percent = [];
      const bar = document.querySelector('#fileProgress');
      new MutationObserver(() => { if (bar.hasAttribute('value')) window.percent.push(bar.value); }).observe(bar, { attributes: true });
    })()`);
    await realClick(b, p, '#paramRun');
    const success = await waitFor(t, "document.querySelector('#out').textContent === '已选：本次选取.txt'", 15000);
    assert.ok(success, await p.eval("document.querySelector('#statusText').textContent + ' / ' + document.querySelector('#toast').textContent"));
    assert.deepEqual(await t.eval("document.querySelector('#real').files[0].text().then(s => [s.length, s.slice(-4)])"), [data.length, '选取成功']);
    assert.ok(await waitFor(p, "/^完成/.test(document.querySelector('#statusText').textContent)", 10000), await p.eval("document.querySelector('#statusText').textContent"));
    assert.equal(await b.api('read', { tabId: t.tabId, target: '#frame >> #out' }), '已选：本次选取.txt');
    assert.ok(await p.eval('window.percent.some(n => n > 0 && n < 100) && window.percent.includes(100)'));
    assert.ok(await p.eval("document.querySelector('#uploadProgress').hidden"));
    const saved = await b.api('getFlow', { id: flow.id });
    assert.equal(saved.steps[0].value, '${file}');
    assert.equal(saved.steps[1].value, '');
    assert.ok(!JSON.stringify(saved).includes('本次选取.txt'));
  } finally {
    await p.close();
    await b.api('deleteFlow', { id: flow.id });
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('并行：两个标签页同时运行不同流程', async ({ b }) => {
  const a = await b.open(`${SITE}/form.html`);
  const c = await b.open(`${SITE}/list.html`);
  const t0 = Date.now();
  const [r1, r2] = await b.evalSW(`Promise.all([
    BB.api('runSteps', { tabId: ${a.tabId}, settings: { engine: 'dom' }, steps: [{ cmd: 'wait', value: '1200' }, { cmd: 'extract', target: 'tag:h1', value: 'h' }] }),
    BB.api('runSteps', { tabId: ${c.tabId}, settings: { engine: 'dom' }, steps: [{ cmd: 'wait', value: '1200' }, { cmd: 'extract', target: 'tag:h1', value: 'h' }] }),
  ])`);
  assert.equal(r1.vars.h, '登录');
  assert.equal(r2.vars.h, '商品列表');
  assert.ok(Date.now() - t0 < 2300, `应并行执行，实际 ${Date.now() - t0}ms`);
  const busy = await b.evalSW(`(async () => { const p = BB.api('runSteps', { tabId: ${a.tabId}, steps: [{ cmd: 'wait', value: '600' }] }); try { await BB.api('runSteps', { tabId: ${a.tabId}, steps: [] }); return 'no-error'; } catch (e) { return e.message; } finally { await p; } })()`);
  assert.match(busy, /该标签页已有流程在运行/);
});

test('定时任务：保存后注册 alarm，触发时新开标签执行并关闭', async ({ b }) => {
  const f = await b.api('saveFlow', { flow: { name: '定时测试', schedule: { enabled: true, mode: 'interval', every: 5 }, steps: [{ cmd: 'open', target: `${SITE}/form.html` }, { cmd: 'extract', target: 'tag:h1', value: 'h' }] } });
  const alarm = await b.evalSW(`chrome.alarms.get('sched:${f.id}')`);
  assert.equal(alarm.periodInMinutes, 5);
  const tabsBefore = (await b.api('tabs')).length;
  await b.evalSW(`BB.runScheduled(${JSON.stringify(f.id)})`);
  const h = (await b.api('history')).find((x) => x.flowId === f.id);
  assert.equal(h.ok, true, h.error);
  assert.equal((await b.api('tabs')).length, tabsBefore, '执行后应关闭新开的标签页');
  await b.api('saveFlow', { flow: { ...f, schedule: { enabled: false } } });
  assert.equal(await b.evalSW(`chrome.alarms.get('sched:${f.id}').then(a => a || null)`), null);
});

// ---------- 本机桥接：HTTP API / 安全 / MCP ----------
const BRIDGE_PORT = 17311;
const BRIDGE_TOKEN = 'test-token-123';
const CDP_PORT = 9339;
// 系统级输入一律用假驱动：测试绝不能动真实的鼠标键盘
const INPUT_CTL = join(BB_HOME, 'input-ctl.json');
const INPUT_LOG = join(BB_HOME, 'input-ops.log');
writeFileSync(INPUT_CTL, '{}');
process.env.BROWSERBOT_INPUT_HELPER = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-input-helper.mjs', import.meta.url)), INPUT_CTL, String(CDP_PORT)]);
const http = async (path, { method = 'POST', body, headers = {} } = {}) => {
  const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + BRIDGE_TOKEN, ...headers }, body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
};

test('桥接：扩展连上本机 bridge，HTTP 调用 runSteps，跨调用持久监听', async ({ b }) => {
  await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
  let st;
  for (let i = 0; i < 50; i++) {
    st = (await http('/status', { method: 'GET' })).json;
    if (st.connected) break;
    await sleep(200);
  }
  assert.equal(st.connected, true, '扩展未连上 bridge');
  const l = await b.open(`${SITE}/list.html`);
  // 模拟 Python 客户端的逐条调用：listen / click / waitPacket 分三次请求
  const run = (steps) => http('/api/runSteps', { body: { tabId: l.tabId, steps, settings: { persist: true } } });
  assert.equal((await run([{ cmd: 'listen', target: '/api/items' }])).json.result.ok, true);
  assert.equal((await run([{ cmd: 'click', target: '#next' }])).json.result.ok, true);
  const r = (await run([{ cmd: 'waitPacket', value: 'p' }])).json.result;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.vars.p.body.page, 2);
  assert.deepEqual((await http('/api/detach', { body: { tabId: l.tabId } })).json, { result: {} });
  // 安全：网页 Origin 与错误 token 都应被拒绝
  assert.equal((await http('/api/tabs', { body: {}, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await http('/api/tabs', { body: {}, headers: { authorization: 'Bearer wrong' } })).status, 401);
  // 开发者 API：bridge 告知自身路径（用于生成 MCP 接入命令）；经桥接读取设置时隐藏密钥
  assert.match((await b.api('state')).bridge.server?.path || '', /browserbot-bridge/);
  await b.api('saveSettings', { settings: { ai: { apiKey: 'sk-secret' } } });
  const masked = (await http('/api/getSettings', { body: {} })).json.result;
  assert.equal(masked.ai.apiKey, '***');
  assert.equal(masked.bridge.token, '***');
});

// ---------- 串联与梳理已有流程 ----------
test('串联与梳理：按顺序串联（按名称传递输出与参数）、AI 梳理成片段 + 工作流、面板对话框', async ({ b, llm }) => {
  const S1 = await b.api('saveFlow', { flow: { name: '串联-填表', kind: 'segment', params: [{ name: 'user', default: 'amy' }], outputs: [{ name: 'out' }], steps: [
    { cmd: 'open', target: `${SITE}/form.html` }, { cmd: 'type', target: '#username', value: '${user}' }, { cmd: 'click', target: '@data-testid=submit' }, { cmd: 'extract', target: '#out', value: 'out' }] } });
  const S2 = await b.api('saveFlow', { flow: { name: '串联-统计', kind: 'segment', params: [{ name: 'out' }], outputs: [{ name: 'size' }], steps: [{ cmd: 'set', target: 'size', value: '=len(out)' }] } });
  const ch = await b.api('chainFlows', { flowIds: [S1.id, S2.id] });
  assert.deepEqual(ch.params, ['user'], '后一个片段的参数 out 由前一个的输出提供，不再作为工作流参数');
  const wf = await b.api('getFlow', { id: ch.id });
  assert.equal(wf.kind, 'workflow');
  assert.deepEqual(wf.steps.map((s) => `${s.cmd} ${s.target}`), ['call 串联-填表', 'call 串联-统计']);
  const f = await b.open(`${SITE}/form.html`);
  const r = ok(await b.api('run', { flowId: ch.id, tabId: f.tabId, vars: { user: 'kim' }, wait: true }));
  assert.match(r.vars.out, /^submitted:kim\|/);
  assert.equal(r.vars.size, r.vars.out.length);
  await assert.rejects(b.api('chainFlows', { flowIds: [S1.id] }), /至少/);

  // AI 梳理：只出方案（附校验），确认后创建；原流程不变
  await b.api('saveSettings', { settings: { ai: { provider: 'openai', openaiApi: 'chat', baseUrl: llm.url, apiKey: 'k', model: 'mock' } } });
  const A = await b.api('saveFlow', { flow: { name: '录入用户', steps: [{ cmd: 'open', target: `${SITE}/form.html` }, { cmd: 'wait', value: '2000' }, { cmd: 'type', target: '#username', value: 'amy' }, { cmd: 'click', target: '@data-testid=submit' }, { cmd: 'extract', target: '#out', value: 'out' }] } });
  const plan = await b.api('aiReorganize', { flowIds: [A.id], goal: '用户名做成参数' });
  assert.match(JSON.stringify(llm.requests.at(-1).body), /用户名做成参数/);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.segments[0].from, [A.id]);
  assert.equal(plan.notes.length, 1);
  const created = await b.api('createFromPlan', { plan });
  const r2 = ok(await b.api('run', { flowId: created.workflowId, tabId: f.tabId, vars: { user: 'lee' }, wait: true }));
  assert.match(r2.vars.out, /^submitted:lee\|/);
  assert.equal((await b.api('getFlow', { id: A.id })).steps.length, 5, '原流程保持不动');

  // 面板：菜单打开对话框，勾选两个片段按顺序串联
  const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  await sleep(800);
  await p.eval("document.querySelector('[data-act=organize]').click()");
  assert.equal(await p.eval("document.getElementById('orgDlg').open"), true);
  const rows = await p.eval("document.querySelectorAll('#orgList .org-row').length");
  assert.equal(rows, (await b.api('listFlows')).length);
  await p.eval(`(() => { for (const r of document.querySelectorAll('#orgList .org-row')) r.querySelector('input').checked = ['${S2.id}', '${S1.id}'].includes(r.dataset.id); document.getElementById('orgList').dispatchEvent(new Event('change')); })()`);
  // 把「串联-填表」移到「串联-统计」前面后再串联
  await p.eval(`(() => { const rows = [...document.querySelectorAll('#orgList .org-row')]; const a = rows.find((r) => r.dataset.id === '${S1.id}'); const b = rows.find((r) => r.dataset.id === '${S2.id}'); if (rows.indexOf(a) > rows.indexOf(b)) b.before(a); document.getElementById('orgChain').click(); })()`);
  let wf2;
  for (let i = 0; i < 30 && !wf2; i++) { await sleep(200); wf2 = (await b.api('listFlows')).find((x) => x.kind === 'workflow' && x.id !== ch.id && /串联工作流/.test(x.name)); }
  assert.ok(wf2, '面板串联后应生成工作流');
  assert.deepEqual((await b.api('getFlow', { id: wf2.id })).steps.map((s) => s.target), ['串联-填表', '串联-统计']);
});

// ---------- 多语言与开发者 API ----------
test('多语言：切换语言（面板 / 日志 / 演示 / 内容脚本错误 / AI 输出语言）与开发者 API 页', async ({ b, llm }) => {
  assert.equal((await b.api('getSettings')).lang, 'auto');
  const langs = await b.evalSW("fetch(chrome.runtime.getURL('i18n/languages.json')).then((r) => r.json())");
  assert.ok(langs.length >= 10);
  for (const { code } of langs) {
    const n = await b.evalSW(`fetch(chrome.runtime.getURL('i18n/${code}.json')).then((r) => r.json()).then((j) => Object.keys(j).length)`);
    assert.ok(n > 10, code);
  }
  await b.api('saveSettings', { settings: { lang: 'en' } });
  try {
    const names = (await b.api('listFlows')).map((f) => f.name);
    assert.ok(names.includes('Demo: Amazon search results scraper'), names.join(' | '));
    const f = await b.open(`${SITE}/form.html`);
    const r1 = await b.api('runSteps', { tabId: f.tabId, steps: [{ cmd: 'click', target: '#nope', opts: { timeout: 500 } }] });
    assert.match(r1.error, /Timed out waiting for the element after 500 ms \(not found\): #nope/);
    const r2 = await b.api('runSteps', { tabId: f.tabId, steps: [{ cmd: 'click', target: 'parent >> css:div', opts: { timeout: 500 } }] });
    assert.match(r2.error, /parent must follow another locator/, '内容脚本的编码错误应按界面语言翻译');
    const r3 = await b.api('runSteps', { tabId: f.tabId, steps: [{ cmd: 'set', target: 'x', value: '=foo(1)' }] });
    assert.match(r3.error, /Unknown function foo\(\)/);
    // 提示词保持中文，但要求模型用界面语言写名称、说明与思考
    await b.api('saveSettings', { settings: { ai: { provider: 'openai', baseUrl: llm.url, apiKey: 'test', model: 'mock-model' } } });
    await b.api('aiGenerate', { task: 'login as dave', tabId: f.tabId });
    assert.match(JSON.stringify(llm.requests.at(-1).body), /输出语言.*English/);
    const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
    await sleep(800);
    assert.equal(await p.eval('document.documentElement.lang'), 'en');
    assert.equal(await p.eval("document.querySelector('#btnRun span').textContent"), 'Run');
    assert.equal(await p.eval("document.querySelector('[data-tab=settings]').textContent"), 'Settings');
    assert.equal(await p.eval("document.querySelector('select[name=lang]').value"), 'en');
    assert.match(await p.eval("document.querySelector('#btnCopyPrompt').textContent"), /reference prompt/i);
    // 面板 AI 页：生成结果卡片也按界面语言显示
    await p.eval("(() => { document.querySelector('[data-tab=ai]').click(); document.getElementById('aiInput').value = 'login as dave'; document.getElementById('btnAiGen').click(); })()");
    for (let i = 0; i < 40 && !(await p.eval("!!document.querySelector('.msg.ai [data-x=replace]')")); i++) await sleep(250);
    assert.equal(await p.eval("document.querySelector('.msg.ai [data-x=replace]').textContent"), 'Load into editor');
    const d = await b.open(`chrome-extension://${b.extId}/ui/devapi.html`);
    await sleep(800);
    assert.equal(await d.eval('document.title'), 'Developer API · BrowserBot');
    const prompt = await d.eval("document.getElementById('promptText').textContent");
    assert.match(prompt, /browser_run_steps/);
    assert.match(prompt, /- scrape: /);
    assert.doesNotMatch(prompt, /\{commands\}|\{locators\}|\{exprs\}/);
    assert.equal(await d.eval("document.querySelectorAll('#mcpList pre').length"), 5);
    assert.ok(await d.eval("document.querySelectorAll('#cmdTable tr').length") > 60);
  } finally {
    await b.api('saveSettings', { settings: { lang: 'auto' } });
  }
  assert.ok((await b.api('listFlows')).some((f) => f.name === '演示：亚马逊搜索结果抓取'), '切回中文后演示名称应恢复');
});

// 以 stdio MCP 方式运行本机服务程序（mcp 子命令转发给正在运行的服务），返回进程和 JSON-RPC 调用函数
async function startMcp(args = [], env = process.env) {
  const { spawn } = await import('node:child_process');
  const proc = spawn(BRIDGE_BIN, ['mcp', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
  let out = '';
  const waiters = new Map();
  proc.stdout.on('data', (d) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const m = JSON.parse(out.slice(0, i));
      out = out.slice(i + 1);
      waiters.get(m.id)?.(m);
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve) => { const k = ++id; waiters.set(k, resolve); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: k, method, params }) + '\n'); });
  return { proc, rpc };
}

test('MCP：initialize / tools/list / snapshot / run_steps / 保存流程', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const { proc: mcp, rpc } = await startMcp(['--port', String(BRIDGE_PORT), '--token', BRIDGE_TOKEN]);
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'browserbot');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(tools.includes('browser_run_steps') && tools.includes('browser_snapshot'));
    const snap = (await rpc('tools/call', { name: 'browser_snapshot', arguments: { tabId: f.tabId } })).result.content[0].text;
    assert.match(snap, /"提交".*loc=@data-testid=submit/);
    const ref = snap.match(/\[(\d+)\] input[^\n]*"用户名"/)[1];
    const r = (await rpc('tools/call', { name: 'browser_run_steps', arguments: { tabId: f.tabId, steps: [{ cmd: 'type', target: 'ref:' + ref, value: 'mcp' }, { cmd: 'extract', target: '#username', value: 'v', opts: { prop: 'value' } }] } })).result;
    assert.equal(r.isError, false, r.content[0].text);
    assert.equal(JSON.parse(r.content[0].text).vars.v, 'mcp');
    const saved = JSON.parse((await rpc('tools/call', { name: 'browser_save_flow', arguments: { flow: { name: 'MCP 保存的流程', steps: [{ cmd: 'log', value: 'hi' }] } } })).result.content[0].text);
    assert.equal(saved.saved, true);
    const img = (await rpc('tools/call', { name: 'browser_screenshot', arguments: { tabId: f.tabId } })).result.content[0];
    assert.equal(img.type, 'image');
    assert.ok(img.data.length > 1000);
    const nested = await b.open(`${SITE}/iframe-tree.html`);
    await sleep(450);
    const args = { tabId: nested.tabId };
    const text = (await rpc('tools/call', { name: 'browser_snapshot', arguments: args })).result.content[0].text;
    assert.match(text, /子页正文/);
    const frameRef = text.match(/\[(\d+)\] input[^\n]*loc=#outer >> #second >> /)?.[1];
    assert.ok(frameRef, text);
    const inside = (await rpc('tools/call', { name: 'browser_run_steps', arguments: { ...args, steps: [
      { cmd: 'type', target: 'ref:' + frameRef, value: 'nested' },
      { cmd: 'extract', target: '#outer >> #second >> @name=kw', value: 'v', opts: { prop: 'value' } },
    ] } })).result;
    assert.equal(inside.isError, false, inside.content[0].text);
    assert.equal(JSON.parse(inside.content[0].text).vars.v, 'nested');
    const scoped = (await rpc('tools/call', { name: 'browser_snapshot', arguments: { ...args, frame: 'iframe-parent.html', maxItems: 0 } })).result.content[0].text;
    assert.match(scoped, /子页正文/);
    assert.doesNotMatch(scoped, /主页面|跨域提交|\[\d+\] input/);
    const dir = mkdtempSync(join(tmpdir(), 'bb-mcp-upload-'));
    try {
      const file = join(dir, 'MCP;样例.txt');
      writeFileSync(file, 'mcp');
      await nested.eval(`new Promise(resolve => {
        const frame = document.createElement('iframe');
        frame.id = 'files';
        frame.src = 'http://localhost:17380/upload.html';
        frame.onload = () => resolve(true);
        document.body.prepend(frame);
      })`);
      const upload = (await rpc('tools/call', { name: 'browser_run_steps', arguments: { ...args, steps: [
        { cmd: 'upload', target: '#files >> #pick', value: [file] },
        { cmd: 'extract', target: '#files >> #out', value: 'filename' },
      ] } })).result;
      assert.equal(upload.isError, false, upload.content[0].text);
      assert.equal(JSON.parse(upload.content[0].text).vars.filename, '已选：MCP;样例.txt');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } finally {
    mcp.kill();
  }
});

const mcpHttp = async (port, token, body) => (await fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})).json();

test('MCP（HTTP 地址）：编程工具用 http://127.0.0.1:端口/mcp 接入，工具与 stdio 相同', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const init = await mcpHttp(BRIDGE_PORT, BRIDGE_TOKEN, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.result.serverInfo.name, 'browserbot');
  assert.equal(init.result.serverInfo.version, JSON.parse(readFileSync(new URL('../extension/bridge/version.json', import.meta.url), 'utf8')).version);
  const runStepsTool = (await mcpHttp(BRIDGE_PORT, BRIDGE_TOKEN, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.find((t) => t.name === 'browser_run_steps');
  assert.match(runStepsTool.description, /- scrape: /, '插件连上时发来命令表');
  assert.match(runStepsTool.description, /定位语法/);
  const snap = (await mcpHttp(BRIDGE_PORT, BRIDGE_TOKEN, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_snapshot', arguments: { tabId: f.tabId } } })).result;
  assert.match(snap.content[0].text, /"提交".*loc=@data-testid=submit/);
  const noToken = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noToken.status, 401, '没有 token 应拒绝');
});

// ---------- 多个 AI 同时操作：标签页的「操作标签」 ----------
const failMsg = (p) => p.then(() => 'no-error', (e) => String(e.message || e));
const ownerOf = async (b, tabId, agent) => (await b.api('tabs', agent ? { agent } : {})).find((t) => t.id === tabId) || {};
const untilTrue = async (cond, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await cond()) return true;
  return !!(await cond());
};
const closeTabs = (b, ids) => b.evalSW(`Promise.all(${JSON.stringify(ids.filter(Boolean))}.map((id) => chrome.tabs.remove(id).catch(() => {})))`);

test('多个 AI（接口）：别人占着的标签页只能看不能动；不传 tabId 用自己的；只能停自己的运行；释放、空闲超时、关掉标签页都会放开', async ({ b }) => {
  const A = 'AI-甲', B = 'AI-乙';
  const t1 = await b.open(`${SITE}/form.html?tags=1`);
  const t2 = await b.open(`${SITE}/list.html?tags=2`);
  try {
    // A 在 t1 上输入：拿到 t1 的操作标签
    ok(await b.api('runSteps', { agent: A, tabId: t1.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'type', target: '#username', value: 'a' }] }));
    const seenByB = await ownerOf(b, t1.tabId, B);
    assert.deepEqual([seenByB.owner, seenByB.mine], [A, false]);
    assert.equal((await ownerOf(b, t1.tabId, A)).mine, true);
    // B 和匿名调用都不能操作：报错说清是谁占着、该怎么办
    const refused = await failMsg(b.api('runSteps', { agent: B, tabId: t1.tabId, steps: [{ cmd: 'click', target: 'text=提交' }] }));
    assert.match(refused, /标签页 \d+「[^」]*」正由 AI-甲 操作（\d+ 秒前最后一次操作）/);
    assert.match(refused, /browser_open_tab/);
    assert.match(await failMsg(b.api('runSteps', { tabId: t1.tabId, steps: [{ cmd: 'wait', value: '1' }] })), /正由 AI-甲 操作/);
    assert.match(await failMsg(b.api('detach', { agent: B, tabId: t1.tabId })), /正由 AI-甲 操作/);
    // 看可以：快照、读取
    assert.ok((await b.api('snapshot', { agent: B, tabId: t1.tabId })).items.length > 0);
    assert.equal(await b.api('read', { agent: B, tabId: t1.tabId, target: '#username', prop: 'value' }), 'a');
    // 不传 tabId：A 用自己的 t1（即使 t2 在前台）；B 用没人占着的 t2
    await b.evalSW(`chrome.tabs.update(${t2.tabId}, { active: true })`);
    assert.equal(ok(await b.api('runSteps', { agent: A, steps: [{ cmd: 'extract', target: 'tag:h1', value: 'h' }] })).vars.h, '登录');
    assert.equal(ok(await b.api('runSteps', { agent: B, steps: [{ cmd: 'extract', target: 'tag:h1', value: 'h' }] })).vars.h, '商品列表');
    assert.equal((await ownerOf(b, t2.tabId)).owner, B);

    // 只能停自己的运行：B 停不了 A 的；不带 runId 的 stop 也只停自己的
    const longA = b.api('runSteps', { agent: A, tabId: t1.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'wait', value: '6000' }] });
    let runId;
    assert.ok(await untilTrue(async () => (runId = (await b.api('state')).runs.find((r) => r.tabId === t1.tabId)?.id)));
    assert.match(await failMsg(b.api('stop', { agent: B, runId })), /这个流程是 AI-甲 启动的/);
    await b.api('stop', { agent: B });
    await b.evalSW("BB.api('stop', {}, { panel: true })"); // 面板不带 runId 的停止：只管它跟踪的运行
    await sleep(300);
    assert.ok((await b.api('state')).runs.some((r) => r.id === runId), 'B 和面板都不应停掉 A 的运行');
    await b.api('stop', { agent: A });
    assert.equal((await longA).ok, false);

    // 释放：A 放开 t1 后 B 能操作；A 放不掉 B 的
    assert.deepEqual(await b.api('releaseTab', { agent: A, tabId: t1.tabId }), { released: [t1.tabId], closed: [] }); // 不是它开的：只释放
    ok(await b.api('runSteps', { agent: B, tabId: t1.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'type', target: '#username', value: 'b' }] }));
    assert.match(await failMsg(b.api('releaseTab', { agent: A, tabId: t1.tabId })), /正由 AI-乙 操作，你不能释放它/);

    // 空闲超时（这里设成 3 秒）：B 停手的 t1 过时放开；B 还在运行的 t2 不算空闲
    await b.api('saveSettings', { settings: { tagIdleMin: 0.05 } });
    const longB = b.api('runSteps', { agent: B, tabId: t2.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'wait', value: '4500' }] });
    await sleep(3600);
    ok(await b.api('runSteps', { agent: A, tabId: t1.tabId, steps: [] }));
    assert.equal((await ownerOf(b, t2.tabId)).owner, B, '运行中不算空闲');
    ok(await longB);
    assert.equal((await ownerOf(b, t2.tabId)).owner, B, '从运行结束时起算空闲');
    assert.match(await failMsg(b.api('runSteps', { agent: A, tabId: t2.tabId, steps: [] })), /正由 AI-乙 操作/);
    await sleep(3400);
    ok(await b.api('runSteps', { agent: A, tabId: t2.tabId, steps: [] }));
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } });

    // 关掉标签页：标签随之消失
    assert.ok((await b.api('tabTags')).some((g) => g.tabId === t2.tabId));
    await b.cdp.send('Target.closeTarget', { targetId: t2.targetId });
    assert.ok(await untilTrue(async () => !(await b.api('tabTags')).some((g) => g.tabId === t2.tabId)), '关掉的标签页不再占用');
  } finally {
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } });
    await b.api('releaseTab', { agent: A });
    await b.api('releaseTab', { agent: B });
    await closeTabs(b, [t1.tabId, t2.tabId]);
  }
});

test('多个 AI（运行中）：从自己的标签页打开的新标签页也归自己；switchTab 跳过别人的标签页；同时下载时各拿各的，分不清就报错', async ({ b }) => {
  const A = 'AI-甲', B = 'AI-乙';
  const ids = [];
  const open = async (url) => { const t = await b.open(url); ids.push(t.tabId); return t; };
  try {
    // 1) A 在自己的标签页上点开新标签页（target=_blank）：新标签页也归 A
    const l = await open(`${SITE}/list.html?tags=run`);
    await l.eval(`[...document.querySelectorAll('#list a.title')].forEach(a => a.target = '_blank')`);
    ok(await b.api('runSteps', { agent: A, tabId: l.tabId, steps: [{ cmd: 'click', target: 'text=商品 1-2' }] }));
    let detail;
    assert.ok(await untilTrue(async () => (detail = (await b.api('tabs')).find((t) => /\/detail\/101/.test(t.url) && !ids.includes(t.id)))), '应打开详情页');
    ids.push(detail.id);
    assert.ok(await untilTrue(async () => (await ownerOf(b, detail.id)).owner === A), '从 A 的标签页打开的新标签页归 A');
    assert.match(await failMsg(b.api('runSteps', { agent: B, tabId: detail.id, steps: [] })), /正由 AI-甲 操作/);

    // 2) switchTab 跳过别人占着的标签页：B 占着一个，A 切到没人占的那个；只有 B 的匹配时报出是谁占着
    const held = await open(`${SITE}/form.html?who=b`);
    ok(await b.api('runSteps', { agent: B, tabId: held.tabId, steps: [] }));
    const free = await open(`${SITE}/form.html?who=free`);
    const sw = ok(await b.api('runSteps', { agent: A, tabId: l.tabId, steps: [{ cmd: 'switchTab', target: 'form.html?who=' }, { cmd: 'eval', target: 'u', value: 'location.search' }] }));
    assert.equal(sw.vars.u, '?who=free');
    assert.equal((await ownerOf(b, free.tabId)).owner, A, '切过去的标签页归 A');
    const blocked = await b.api('runSteps', { agent: A, tabId: l.tabId, steps: [{ cmd: 'switchTab', target: 'who=b' }] });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /正由 AI-乙 操作/);

    // 3) 同时下载：两个 AI 在不同页面上点下载，各拿到自己页面发起的那个文件
    const da = await open(`${SITE}/dl.html?who=a`);
    const db = await open(`${SITE}/dl.html?who=b`);
    await da.eval(`document.querySelector('#exp').href = '/download/report.csv?who=a'`);
    await db.eval(`document.querySelector('#exp').href = '/download/report.csv?who=b'`);
    const dlSteps = (wait) => [{ cmd: 'wait', value: String(wait) }, { cmd: 'click', target: '#exp' }, { cmd: 'waitDownload', value: 'dl', opts: { timeout: 15000 } }];
    const [ra, rb] = await b.evalSW(`Promise.all([
      BB.api('runSteps', { agent: ${JSON.stringify(A)}, tabId: ${da.tabId}, steps: ${JSON.stringify(dlSteps(1200))} }),
      BB.api('runSteps', { agent: ${JSON.stringify(B)}, tabId: ${db.tabId}, steps: ${JSON.stringify(dlSteps(300))} }),
    ])`);
    assert.equal(ra.ok, true, ra.error);
    assert.equal(rb.ok, true, rb.error);
    assert.match(ra.vars.dl.url, /who=a/, 'A 拿到的是自己的下载');
    assert.match(rb.vars.dl.url, /who=b/, 'B 拿到的是自己的下载');
    // 两个页面一模一样（同一网址）时分不清是谁的：报错，不去拿可能是别人的文件
    const dc = await open(`${SITE}/dl.html?same`);
    const dd = await open(`${SITE}/dl.html?same`);
    const [rc, rd] = await b.evalSW(`Promise.all([
      BB.api('runSteps', { agent: ${JSON.stringify(A)}, tabId: ${dc.tabId}, steps: [{ cmd: 'click', target: '#exp' }, { cmd: 'waitDownload', value: 'dl', opts: { timeout: 8000 } }] }),
      BB.api('runSteps', { agent: ${JSON.stringify(B)}, tabId: ${dd.tabId}, steps: [{ cmd: 'wait', value: '3000' }] }),
    ])`);
    assert.equal(rc.ok, false);
    assert.match(rc.error, /分不清「report[^」]*」是哪个流程下载的/);
    assert.equal(rd.ok, true, rd.error);

    // 4) 运行中用过的标签页不算空闲；closeTab 退回时不落到这期间被别人拿走的标签页上
    const x = await open(`${SITE}/form.html?back=x`);
    ok(await b.api('runSteps', { agent: A, tabId: x.tabId, steps: [] }));
    await b.api('saveSettings', { settings: { tagIdleMin: 0.05 } });
    const runA = b.api('runSteps', { agent: A, tabId: x.tabId, steps: [{ cmd: 'newTab', target: `${SITE}/list.html?back=y` }, { cmd: 'wait', value: '6500' }, { cmd: 'closeTab' }, { cmd: 'wait', value: '1' }] }); // 内置变量在每步之前更新：多一步才拿到退回后的 $tabId
    await sleep(3800);
    assert.equal((await ownerOf(b, x.tabId)).owner, A, '运行中用过的标签页不算空闲');
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } }); // 之后 B 拿走 x 的标签不能先过期
    const y = (await b.api('tabs')).find((t) => /back=y/.test(t.url));
    ids.push(y?.id);
    assert.equal(y?.owner, A, 'newTab 开的标签页归运行者');
    await b.evalSW(`BB.api('releaseTab', { tabId: ${x.tabId} }, { panel: true })`); // 用户在面板里释放 x，B 拿走它
    ok(await b.api('runSteps', { agent: B, tabId: x.tabId, steps: [] }));
    ok(await b.api('runSteps', { agent: A, tabId: da.tabId, steps: [] })); // A 另外在用的一个
    const back = ok(await runA);
    assert.equal(back.vars.$tabId, da.tabId, '退回 A 自己在用的，不是 B 拿走的 x，也不是没人占着的（多半是用户的）');
    assert.equal((await ownerOf(b, da.tabId)).owner, A);
  } finally {
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } });
    await b.api('releaseTab', { agent: A });
    await b.api('releaseTab', { agent: B });
    await closeTabs(b, ids);
  }
});

// MCP（HTTP 地址）的一个会话：initialize 拿到会话号，之后每次带上
async function mcpSession(client) {
  const url = `http://127.0.0.1:${BRIDGE_PORT}/mcp`;
  const headers = (sid) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + BRIDGE_TOKEN, ...(sid ? { 'mcp-session-id': sid } : {}) });
  const r = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: client, version: '1' } } }) });
  const sid = r.headers.get('mcp-session-id');
  await r.json();
  let id = 1;
  const tool = async (name, args = {}) => {
    const res = (await (await fetch(url, { method: 'POST', headers: headers(sid), body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })).json()).result;
    const text = res.content?.[0]?.text || '';
    return { isError: !!res.isError, text, json: () => JSON.parse(text) };
  };
  const end = async () => (await fetch(url, { method: 'DELETE', headers: headers(sid) })).status;
  return { sid, tool, end };
}

async function ensureBridge(b) {
  await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
  for (let i = 0; i < 50 && !(await http('/status', { method: 'GET' })).json.connected; i++) await sleep(200);
  assert.equal((await http('/status', { method: 'GET' })).json.connected, true, '扩展未连上 bridge');
}

test('多个 AI（MCP 与脚本）：每个会话一个名字；browser_open_tab 开在自己的标签组里；别的会话只能看；结束会话就放开（HTTP、stdio、Python）', async ({ b }) => {
  await ensureBridge(b);
  const A = await mcpSession('claude-code');
  const B = await mcpSession('claude-code');
  const ids = [];
  let stdio;
  try {
    assert.ok(A.sid && B.sid && A.sid !== B.sid, '每个会话一个会话号（Mcp-Session-Id）');
    // A 开自己的标签页：以它命名的标签组
    const a = (await A.tool('browser_open_tab', { url: `${SITE}/form.html?mcp=a` })).json();
    ids.push(a.tabId);
    const nameA = (await ownerOf(b, a.tabId)).owner;
    assert.match(nameA, /^Claude Code #\d+$/);
    assert.equal(await b.evalSW(`chrome.tabs.get(${a.tabId}).then((t) => t.groupId === -1 ? null : chrome.tabGroups.get(t.groupId)).then((g) => g && g.title)`), '🤖 ' + nameA);
    // 再开一个：放进同一个窗口
    const a2 = (await A.tool('browser_open_tab', { url: `${SITE}/list.html?mcp=a2`, newTab: true })).json();
    assert.notEqual(a2.tabId, a.tabId);
    ids.push(a2.tabId);
    assert.equal(a2.windowId, a.windowId);
    // 不传 tabId：落在 A 最近操作的标签页上
    const r = await A.tool('browser_run_steps', { steps: [{ cmd: 'extract', target: 'tag:h1', value: 'h' }] });
    assert.equal(r.isError, false, r.text);
    assert.equal(JSON.parse(r.text).vars.h, '商品列表');
    const r2 = await A.tool('browser_run_steps', { tabId: a.tabId, steps: [{ cmd: 'type', target: '#username', value: 'mcp-a' }] });
    assert.equal(r2.isError, false, r2.text);
    assert.equal(await b.api('read', { tabId: a.tabId, target: '#username', prop: 'value' }), 'mcp-a');
    // B：browser_tabs 里看得到谁占着；只能看，不能操作，也不能释放
    const row = (await B.tool('browser_tabs')).json().find((t) => t.id === a.tabId);
    assert.deepEqual([row.owner, row.mine], [nameA, false]);
    const refused = await B.tool('browser_run_steps', { tabId: a.tabId, steps: [{ cmd: 'click', target: 'text=提交' }] });
    assert.equal(refused.isError, true);
    assert.match(refused.text, new RegExp(`正由 ${nameA} 操作`));
    assert.equal((await B.tool('browser_snapshot', { tabId: a.tabId })).isError, false);
    assert.match((await B.tool('browser_release_tab', { tabId: a.tabId })).text, /你不能释放它/);
    const bt = (await B.tool('browser_open_tab', { url: `${SITE}/list.html?mcp=b`, newWindow: false })).json();
    ids.push(bt.tabId);
    const nameB = (await ownerOf(b, bt.tabId)).owner;
    assert.match(nameB, /^Claude Code #\d+$/);
    assert.notEqual(nameB, nameA);
    // A 结束会话（DELETE /mcp）：它的标签页放开、标签组解散，B 就能操作了
    assert.equal(await A.end(), 204);
    assert.ok(await untilTrue(async () => !(await ownerOf(b, a.tabId)).owner && !(await ownerOf(b, a2.tabId)).owner), '结束会话应释放标签');
    assert.ok(await untilTrue(async () => (await b.evalSW(`chrome.tabs.get(${a.tabId}).then((t) => t.groupId)`)) === -1), '标签组应解散');
    assert.equal((await B.tool('browser_run_steps', { tabId: a.tabId, steps: [] })).isError, false);
    const rel = (await B.tool('browser_release_tab')).json();
    assert.deepEqual(rel.released.sort(), [a.tabId, bt.tabId].sort());
    assert.deepEqual(rel.closed, [bt.tabId], '只关自己开的，A 开的只释放');

    // 脚本：X-BrowserBot-Agent 请求头
    const name = encodeURIComponent('日报脚本');
    const h = (await http('/api/openTab', { body: { url: `${SITE}/form.html?api=1`, newWindow: false }, headers: { 'x-browserbot-agent': name } })).json.result;
    ids.push(h.tabId);
    assert.equal((await ownerOf(b, h.tabId)).owner, '日报脚本');
    assert.match((await http('/api/runSteps', { body: { tabId: h.tabId, steps: [] }, headers: { 'x-browserbot-agent': 'nightly' } })).json.error, /正由 日报脚本 操作/);
    assert.deepEqual((await http('/api/releaseTab', { body: {}, headers: { 'x-browserbot-agent': name } })).json.result.released, [h.tabId]);

    // Python 客户端：BrowserBot(agent=...)。要异步运行：测试网站就在本进程里，同步等子进程会让网页加载不了
    const { execFile } = await import('node:child_process');
    const py = await new Promise((resolve) => execFile('python3', ['-I', '-c', [
      'import sys, json, faulthandler',
      'faulthandler.dump_traceback_later(40, exit=True)', // 卡住时打印卡在哪里
      `sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../extension/bridge', import.meta.url)))})`,
      'from browserbot import BrowserBot',
      `bot = BrowserBot(port=${BRIDGE_PORT}, token=${JSON.stringify(BRIDGE_TOKEN)}, agent='周报脚本')`,
      `page = bot.open_tab(${JSON.stringify(SITE + '/form.html?py=1')}, new_window=False)`,
      "page.ele('#username').input('py')",
      "row = [t for t in bot.call('tabs') if t['id'] == page.tab_id][0]",
      "print(json.dumps({'tab': page.tab_id, 'owner': row.get('owner'), 'mine': row.get('mine'), 'released': bot.release_tab()['released']}))",
    ].join('\n')], { encoding: 'utf8', timeout: 60000 }, (err, stdout, stderr) => resolve({ status: err ? err.code ?? err.signal : 0, stdout, stderr })));
    assert.equal(py.status, 0, py.stderr);
    const pr = JSON.parse(py.stdout.trim().split('\n').pop());
    ids.push(pr.tab);
    assert.deepEqual([pr.owner, pr.mine, pr.released], ['周报脚本', true, [pr.tab]]);

    // stdio 方式：客户端退出（stdin 关闭）时转发程序结束会话，标签放开
    stdio = await startMcp(['--port', String(BRIDGE_PORT), '--token', BRIDGE_TOKEN]);
    await stdio.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1' } });
    const s = JSON.parse((await stdio.rpc('tools/call', { name: 'browser_open_tab', arguments: { url: `${SITE}/form.html?stdio=1`, newWindow: false } })).result.content[0].text);
    ids.push(s.tabId);
    assert.match((await ownerOf(b, s.tabId)).owner, /^Codex #\d+$/);
    const exited = new Promise((res) => stdio.proc.once('exit', res));
    stdio.proc.stdin.end();
    await Promise.race([exited, sleep(10000)]);
    assert.ok(await untilTrue(async () => !(await ownerOf(b, s.tabId)).owner), '客户端退出后应释放标签');
  } finally {
    stdio?.proc.kill();
    await A.end().catch(() => {});
    await B.end().catch(() => {});
    await closeTabs(b, ids);
  }
});

// 用户自己的标签页（在前台）和窗口数：AI 开、关标签页时都不应变
const windowCount = (b) => b.evalSW("chrome.windows.getAll({ windowTypes: ['normal'] }).then((w) => w.length)");
const tabInfo = (b, id) => b.evalSW(`chrome.tabs.get(${id}).then((t) => ({ url: t.url, active: t.active, windowId: t.windowId }), () => null)`);
// 连到已经打开的标签页，在上面用真实鼠标点击
const attachTab = async (b, tabId) => {
  const targetId = await b.evalSW(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.tabId === ${tabId})?.id)`);
  const { sessionId } = await b.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  return { session: sessionId, eval: (e) => b.evalIn(sessionId, e) };
};
// 页面离开前要问「要离开吗」，并且用真实输入操作过（浏览器这时才会真的弹框）
const askOnLeave = async (b, tabId, agent) => {
  await b.evalSW(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN', func: () => { window.addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; }); } })`);
  ok(await b.api('runSteps', { agent, tabId, settings: { engine: 'cdp' }, steps: [{ cmd: 'type', target: '#username', value: 'draft' }] }));
};

test('多个 AI（共用窗口）：两个会话各开一个后台标签页，只有一个窗口，用户的页面留在前台；释放时关掉自己开的，用户的标签页不受影响', async ({ b }) => {
  await ensureBridge(b);
  const user = await b.open(`${SITE}/list.html?mine=1`);
  const before = await windowCount(b);
  const A = await mcpSession('claude-code');
  const B = await mcpSession('codex-mcp-client');
  const ids = [];
  try {
    const a = (await A.tool('browser_open_tab', { url: `${SITE}/form.html?shared=a` })).json();
    const c = (await B.tool('browser_open_tab', { url: `${SITE}/form.html?shared=b` })).json();
    ids.push(a.tabId, c.tabId);
    const mine = await tabInfo(b, user.tabId);
    assert.equal(await windowCount(b), before, '不新开窗口');
    assert.deepEqual([a.windowId, c.windowId], [mine.windowId, mine.windowId]);
    assert.notEqual(a.tabId, c.tabId);
    assert.equal(mine.active, true, '用户正在看的标签页还在前台');
    assert.match(a.note, /browser_release_tab/);
    // 在后台照常操作，不切标签页
    for (const [S, t] of [[A, a], [B, c]]) {
      const r = await S.tool('browser_run_steps', { steps: [{ cmd: 'type', target: '#username', value: 'bg' }, { cmd: 'extract', target: '#username', value: 'v', opts: { prop: 'value' } }] });
      assert.equal(r.isError, false, r.text);
      assert.equal(await b.api('read', { tabId: t.tabId, target: '#username', prop: 'value' }), 'bg');
    }
    assert.equal((await tabInfo(b, user.tabId)).active, true);

    // browser_tabs：谁开的、谁在操作、空闲多久；用户的标签页没有 openedBy
    const rows = (await A.tool('browser_tabs')).json();
    const row = (id) => rows.find((t) => t.id === id);
    assert.match(row(a.tabId).openedBy, /^Claude Code #\d+$/);
    assert.deepEqual([row(a.tabId).openedByMe, row(a.tabId).mine], [true, true]);
    assert.match(row(c.tabId).openedBy, /^Codex #\d+$/);
    assert.equal(row(c.tabId).openedByMe, false);
    assert.equal('openedBy' in row(user.tabId), false);
    for (const id of [a.tabId, c.tabId, user.tabId]) assert.ok(row(id).idleSec >= 0 && row(id).idleSec < 60, `idleSec：${row(id).idleSec}`);

    // A 又操作了用户的标签页：释放时 A 开的关掉，用户的只释放。页面离开前要确认，也不弹框、不卡住
    assert.equal((await A.tool('browser_run_steps', { tabId: user.tabId, steps: [] })).isError, false);
    await askOnLeave(b, c.tabId, { id: 'mcp:' + B.sid });
    const ra = (await A.tool('browser_release_tab')).json();
    assert.deepEqual([ra.released.sort(), ra.closed], [[a.tabId, user.tabId].sort(), [a.tabId]]);
    assert.equal(await tabInfo(b, a.tabId), null);
    assert.ok(await tabInfo(b, c.tabId), 'B 的标签页不受 A 释放影响');
    assert.deepEqual((await B.tool('browser_release_tab', { tabId: c.tabId })).json().closed, [c.tabId]);
    assert.equal(await tabInfo(b, c.tabId), null);
    assert.deepEqual(await tabInfo(b, user.tabId), { ...mine }, '用户的标签页原样留着，仍在前台');
    assert.equal(await windowCount(b), before);

    // keep：只释放，页面留给用户；以后也不会因空闲关掉
    const k = (await A.tool('browser_open_tab', { url: `${SITE}/form.html?shared=keep` })).json();
    ids.push(k.tabId);
    assert.deepEqual((await A.tool('browser_release_tab', { keep: true })).json(), { released: [k.tabId], closed: [] });
    assert.ok(await tabInfo(b, k.tabId));
  } finally {
    await A.end().catch(() => {});
    await B.end().catch(() => {});
    await closeTabs(b, [...ids, user.tabId]);
  }
});

test('多个 AI（复用标签页）：再次 openTab 换网址接着用；不动它操作过的用户标签页；newTab、同时要两个、正在运行时另开；系统级输入才新开窗口', async ({ b }) => {
  const A = 'AI-甲';
  const user = await b.open(`${SITE}/form.html?mine=2`);
  const before = await windowCount(b);
  const ids = [];
  const open = async (o = {}) => { const t = await b.api('openTab', { agent: A, ...o }); ids.push(t.tabId); return t; };
  try {
    // 只占着用户的标签页：不能拿它来换网址
    ok(await b.api('runSteps', { agent: A, tabId: user.tabId, steps: [] }));
    const t1 = await open({ url: `${SITE}/form.html?r=1` });
    assert.notEqual(t1.tabId, user.tabId);
    assert.match((await tabInfo(b, user.tabId)).url, /mine=2/);
    // 再开：同一个标签页换成新网址，等它加载完；页面离开前要确认也照样换
    await askOnLeave(b, t1.tabId, A);
    const t2 = await open({ url: `${SITE}/list.html?r=2` });
    assert.deepEqual([t2.tabId, t2.reused], [t1.tabId, true]);
    assert.match(t2.url, /list\.html\?r=2$/);
    assert.equal(await b.api('read', { agent: A, target: 'tag:h1' }), '商品列表');
    // 占用过期后回来，仍是它自己的那个；没传 tabId 也不会落到用户的页面上
    await b.api('saveSettings', { settings: { tagIdleMin: 0.05 } });
    await sleep(3400);
    assert.equal((await ownerOf(b, t1.tabId)).owner, undefined, '占用照旧按空闲时间放开');
    assert.equal((await b.api('targetTab', { agent: A })).id, t1.tabId);
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } });
    assert.equal((await open({ url: `${SITE}/form.html?r=3` })).tabId, t1.tabId);
    // 明确要再开一个
    const t3 = await open({ url: `${SITE}/form.html?r=4`, newTab: true });
    assert.notEqual(t3.tabId, t1.tabId);
    // 同时要两个：各得一个
    const [p1, p2] = await Promise.all([open({ url: `${SITE}/form.html?r=5` }), open({ url: `${SITE}/form.html?r=6` })]);
    assert.notEqual(p1.tabId, p2.tabId);
    // 正在运行的不拿来换网址；释放时也不关正在运行的
    await b.api('releaseTab', { agent: A });
    const r1 = await open({ url: `${SITE}/form.html?r=7` });
    const long = b.api('runSteps', { agent: A, tabId: r1.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'wait', value: '2500' }, { cmd: 'extract', target: 'tag:h1', value: 'h' }] });
    assert.ok(await untilTrue(async () => (await b.api('state')).runs.some((r) => r.tabId === r1.tabId)));
    const r2 = await open({ url: `${SITE}/list.html?r=8` });
    assert.notEqual(r2.tabId, r1.tabId);
    assert.deepEqual((await b.api('releaseTab', { agent: A })).closed, [r2.tabId]);
    assert.equal(ok(await long).vars.h, '登录');
    assert.equal(await windowCount(b), before, '到这里都没有新开窗口');

    // 系统级输入：默认放在自己的窗口里；释放后窗口随之消失
    await b.api('saveSettings', { settings: { engine: 'native' } });
    const n1 = await open({ url: `${SITE}/form.html?r=9` });
    assert.notEqual(n1.windowId, r1.windowId);
    assert.equal(await windowCount(b), before + 1);
    assert.equal((await open({ url: `${SITE}/form.html?r=10` })).tabId, n1.tabId, '自己窗口里的也复用');
    await b.api('releaseTab', { agent: A });
    assert.ok(await untilTrue(async () => (await windowCount(b)) === before));
  } finally {
    await b.api('saveSettings', { settings: { tagIdleMin: 5, engine: 'auto' } });
    await b.api('releaseTab', { agent: A });
    await closeTabs(b, [...ids, user.tabId]);
  }
});

test('多个 AI（空闲关闭）：AI 自己开的空闲太久才关，看着也算在用，用户正在看的、用户的、留下的都不关；它再来时说明原因', async ({ b }) => {
  const A = 'AI-甲', B = 'AI-乙';
  const user = await b.open(`${SITE}/list.html?mine=3`);
  const ids = [];
  const sweep = () => b.evalSW('BB.tags.sweep()');
  const open = async (agent, o) => { const t = await b.api('openTab', { agent, newTab: true, ...o }); ids.push(t.tabId); return t; };
  try {
    // 占用 3 秒放开，6 秒关闭
    await b.api('saveSettings', { settings: { tagIdleMin: 0.05, closeIdleMin: 0.1 } });
    ok(await b.api('runSteps', { agent: A, tabId: user.tabId, steps: [] }));
    const seen = await open(B, { url: `${SITE}/form.html?i=seen` });
    const kept = await open(B, { url: `${SITE}/form.html?i=kept` });
    await b.api('releaseTab', { agent: B, tabId: kept.tabId, keep: true });
    const t = await open(A, { url: `${SITE}/form.html?i=t` });
    await b.evalSW(`chrome.tabs.update(${seen.tabId}, { active: true })`); // 用户点过去看 B 的标签页
    // 一直在看（快照）：不算空闲
    for (let i = 0; i < 4; i++) { await sleep(2000); await b.api('snapshot', { agent: A, tabId: t.tabId }); await sweep(); }
    assert.ok(await tabInfo(b, t.tabId), '主人还在看，不关');
    // 占用放开了，但还没到关闭的时间
    await sleep(3500);
    await sweep();
    assert.equal((await ownerOf(b, t.tabId)).owner, undefined);
    assert.equal((await ownerOf(b, t.tabId)).openedBy, A, '放开后仍标出是谁开的');
    assert.ok(await tabInfo(b, t.tabId));
    await sleep(3000);
    await sweep();
    assert.equal(await tabInfo(b, t.tabId), null, '空闲太久：关掉');
    for (const [id, why] of [[seen.tabId, '用户正在看的'], [kept.tabId, '留给用户的'], [user.tabId, '用户自己的']]) assert.ok(await tabInfo(b, id), `${why}不关`);
    // A 再来：说明原因，不落到用户的页面上；重新打开后照常
    for (const p of [{ tabId: t.tabId }, {}]) assert.match(await failMsg(b.api('runSteps', { agent: A, ...p, steps: [] })), /空闲太久，已自动关闭（当时打开的是 http[^）]*i=t）。请用 browser_open_tab 重新打开/);
    await b.api('saveSettings', { settings: { tagIdleMin: 5, closeIdleMin: 30 } });
    const again = await open(A, { url: `${SITE}/form.html?i=again` });
    assert.equal((await b.api('targetTab', { agent: A })).id, again.tabId);
    // 用户离开后，B 的那个从用户最后一次看它算起
    await b.evalSW(`chrome.tabs.update(${user.tabId}, { active: true })`);
    await b.api('saveSettings', { settings: { tagIdleMin: 0.05, closeIdleMin: 0.1 } });
    await sweep();
    assert.ok(await tabInfo(b, seen.tabId), '刚看过，不马上关');
    await sleep(6500);
    await sweep();
    assert.equal(await tabInfo(b, seen.tabId), null);
    assert.ok(await tabInfo(b, user.tabId));
  } finally {
    await b.api('saveSettings', { settings: { tagIdleMin: 5, closeIdleMin: 30 } });
    await b.api('releaseTab', { agent: A });
    await b.api('releaseTab', { agent: B });
    await closeTabs(b, [...ids, user.tabId]);
  }
});

test('多个 AI（谁开的）：AI 运行中从自己的标签页打开的随它关闭；用户点开的、从用户标签页打开的、用户接管的都不关；closeTab 不占用户的标签页', async ({ b }) => {
  const A = 'AI-甲';
  const user = await b.open(`${SITE}/list.html?mine=4`);
  const ids = [];
  const find = async (re) => { let t; await untilTrue(async () => (t = (await b.api('tabs', { agent: A })).find((x) => re.test(x.url) && !ids.includes(x.id)))); assert.ok(t, String(re)); ids.push(t.id); return t; };
  const blank = (tabId) => b.evalSW(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => document.querySelectorAll('#list a.title').forEach((a) => { a.target = '_blank'; }) })`);
  try {
    const own = await b.api('openTab', { agent: A, url: `${SITE}/list.html?o=1` });
    ids.push(own.tabId);
    // 运行中：点链接和 newTab 命令打开的都算 A 开的
    await blank(own.tabId);
    ok(await b.api('runSteps', { agent: A, tabId: own.tabId, steps: [{ cmd: 'click', target: 'text=商品 1-2' }, { cmd: 'wait', value: '300' }] }));
    const linked = await find(/\/detail\/101/);
    assert.equal(linked.openedBy, A);
    await sleep(800);
    assert.equal((await b.api('tabs', { agent: A })).filter((t) => /\/detail\/101/.test(t.url)).length, 1, '后台标签页里点新窗口链接：只开一个');
    assert.equal((await tabInfo(b, user.tabId)).active, true, '用户正在看的还在前台');
    ok(await b.api('runSteps', { agent: A, tabId: own.tabId, steps: [{ cmd: 'newTab', target: `${SITE}/form.html?o=2` }] }));
    const made = await find(/o=2/);
    assert.equal(made.openedBy, A);
    // switchTab 按序号、last、网址：只在自己的里面数，不落到用户的标签页上（窗口最后一个是用户的，网址也一样）
    const tail = await b.open(`${SITE}/form.html?mine=tail`);
    ids.push(tail.tabId);
    await b.evalSW(`chrome.tabs.update(${user.tabId}, { active: true })`);
    for (const [key, want] of [['last', made.id], ['-1', made.id], ['1', own.tabId], ['2', linked.id], ['form.html', made.id]]) {
      const from = want === own.tabId ? made.id : own.tabId;
      const r = ok(await b.api('runSteps', { agent: A, tabId: from, steps: [{ cmd: 'switchTab', target: key }, { cmd: 'wait', value: '1' }] }));
      assert.equal(r.vars.$tabId, want, `switchTab ${key}`);
    }
    assert.equal((await ownerOf(b, tail.tabId)).owner, undefined);
    // 没有运行时在 A 的页面上打开的（用户过来自己点的）：归 A 操作，但不算它开的
    await b.evalSW(`chrome.tabs.update(${own.tabId}, { active: true })`);
    const page = await attachTab(b, own.tabId);
    await page.eval(`(() => { const a = document.createElement('a'); a.id = 'mine'; a.textContent = 'open'; a.href = '/form.html?o=byuser'; a.target = '_blank'; document.body.prepend(a); })()`);
    await realClick(b, page, '#mine');
    const byUser = await find(/o=byuser/);
    assert.equal(byUser.openedBy, undefined);
    await b.evalSW(`chrome.tabs.update(${user.tabId}, { active: true })`);
    // 从用户的标签页打开的：也不算
    ok(await b.api('runSteps', { agent: A, tabId: user.tabId, steps: [{ cmd: 'newTab', target: `${SITE}/form.html?o=3` }] }));
    const fromUser = await find(/o=3/);
    assert.equal(fromUser.openedBy, undefined);
    // A 开的，用户在面板里释放过：留给用户
    const given = await b.api('openTab', { agent: A, url: `${SITE}/form.html?o=4`, newTab: true });
    ids.push(given.tabId);
    await b.evalSW(`BB.api('releaseTab', { tabId: ${given.tabId} }, { panel: true })`);
    const r = await b.api('releaseTab', { agent: A });
    assert.deepEqual(r.closed.sort(), [own.tabId, linked.id, made.id].sort());
    for (const id of [byUser.id, fromUser.id, given.tabId, user.tabId]) assert.ok(await tabInfo(b, id));

    // closeTab 关掉自己最后一个标签页：算完成，不去占旁边用户的标签页；后面还有步骤才报错
    const last = await b.api('openTab', { agent: A, url: `${SITE}/form.html?o=5` });
    ids.push(last.tabId);
    ok(await b.api('runSteps', { agent: A, tabId: last.tabId, steps: [{ cmd: 'closeTab' }] }));
    assert.equal(await tabInfo(b, last.tabId), null);
    assert.deepEqual((await b.api('tabTags')).filter((g) => g.owner === A), []);
    const more = await b.api('openTab', { agent: A, url: `${SITE}/form.html?o=6` });
    ids.push(more.tabId);
    const bad = await b.api('runSteps', { agent: A, tabId: more.tabId, steps: [{ cmd: 'closeTab' }, { cmd: 'extract', target: 'tag:h1', value: 'h' }] });
    assert.deepEqual([bad.ok, bad.error], [false, '没有可返回的标签页']);
  } finally {
    await b.api('releaseTab', { agent: A });
    await closeTabs(b, [...ids, user.tabId]);
  }
});

test('多个 AI（真实侧边栏）：底栏的标签页列表标出谁在操作；点运行先问要不要接管，接管后 AI 不能再操作；设置页列出占用、点释放、改空闲时间', async ({ b }) => {
  const A = 'AI-甲', B = 'AI-乙';
  const flow = await b.api('saveFlow', { flow: { name: '接管测试', steps: [{ cmd: 'type', target: '#username', value: 'panel' }] } });
  const t2 = await b.open(`${SITE}/list.html?held=1`);
  const t = await b.open(`${SITE}/form.html?takeover=1`);
  await sleep(600);
  ok(await b.api('runSteps', { agent: A, tabId: t.tabId, settings: { engine: 'dom' }, steps: [{ cmd: 'type', target: '#username', value: 'ai' }] }));
  ok(await b.api('runSteps', { agent: B, tabId: t2.tabId, steps: [] }));
  const p = await openSidePanel(b);
  const opt = (id) => `document.querySelector('#tabSel option[value="${id}"]')?.textContent`;
  try {
    await realClick(b, p, 'button[data-tab=steps]');
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(flow.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '接管测试'"));
    // 底栏的标签页列表：AI 占着的标出名字
    await p.eval("document.querySelector('#tabSel').dispatchEvent(new Event('focus'))");
    assert.match(await waitFor(p, opt(t.tabId)) || '', /^🤖 AI-甲 · /);
    assert.match(await waitFor(p, opt(t2.tabId)) || '', /^🤖 AI-乙 · /);
    await p.eval(`document.querySelector('#tabSel').value = '${t.tabId}'`);
    // 点运行：先问要不要接管；取消就不运行
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#askDlg').open"), '应先问要不要接管');
    assert.match(await p.eval("document.querySelector('#askMsg').textContent"), /^这个标签页正由 AI-甲 操作（\d+ 秒前最后一次操作）。接管后对方不能再操作它/);
    assert.equal(await p.eval("document.querySelector('#askBtns button.primary').textContent"), '接管并运行');
    await realClick(b, p, '#askBtns button[value=cancel]');
    assert.ok(await waitFor(p, "!document.querySelector('#askDlg').open"));
    await sleep(500);
    assert.equal(await t.eval("document.querySelector('#username').value"), 'ai', '取消后不运行');
    // 接管并运行
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#askDlg').open"));
    await realClick(b, p, '#askBtns button[value=ok]');
    assert.match(await waitFor(p, "/完成|出错/.test(document.getElementById('statusText').textContent) && document.getElementById('statusText').textContent", 10000) || '', /完成/);
    assert.equal(await t.eval("document.querySelector('#username').value"), 'panel');
    // 接管后 AI 只能看
    assert.match(await failMsg(b.api('runSteps', { agent: A, tabId: t.tabId, steps: [] })), /已被用户在面板里接管/);
    assert.ok(await waitFor(p, `/^✋ /.test(${opt(t.tabId)} || '')`), '你接管的标签页标 ✋');
    // 设置页：列出谁占着哪个标签页
    await realClick(b, p, 'button[data-tab=settings]');
    const rows = await waitFor(p, "document.querySelectorAll('#tagList .tagrow').length >= 2 && [...document.querySelectorAll('#tagList .tagrow')].map((r) => r.dataset.tab + '|' + r.querySelector('.who').textContent).join('\\n')");
    assert.match(rows || '', new RegExp(`^${t.tabId}\\|✋ 你（面板）$`, 'm'));
    assert.match(rows || '', new RegExp(`^${t2.tabId}\\|🤖 AI-乙$`, 'm'));
    assert.equal(await p.eval("document.querySelector('#settingsForm [name=tagIdleMin]').value"), '5');
    // 点「释放」：AI 又能操作了
    await realClick(b, p, `#tagList [data-release="${t.tabId}"]`);
    assert.ok(await waitFor(p, `!document.querySelector('#tagList [data-tab="${t.tabId}"]')`), '释放后从列表里消失');
    ok(await b.api('runSteps', { agent: A, tabId: t.tabId, steps: [] }));
    // AI 自己释放时列表跟着更新
    await b.api('releaseTab', { agent: B });
    assert.ok(await waitFor(p, `!document.querySelector('#tagList [data-tab="${t2.tabId}"]')`), '标签变化后刷新列表');
    // 改空闲时间并保存
    await p.eval("document.querySelector('#settingsForm [name=tagIdleMin]').value = '7'");
    await realClick(b, p, '#settingsForm button[type=submit]');
    assert.ok(await untilTrue(async () => (await b.api('getSettings')).tagIdleMin === 7), '保存空闲时间');
  } finally {
    await b.api('saveSettings', { settings: { tagIdleMin: 5 } });
    await b.api('releaseTab', { agent: A });
    await b.api('releaseTab', { agent: B });
    await p.close();
    await b.api('deleteFlow', { id: flow.id });
    await closeTabs(b, [t.tabId, t2.tabId]);
  }
});

test('连接页：服务打开浏览器时的 connect.html 会启用本机桥接并连上服务', async ({ b }) => {
  await b.api('saveSettings', { settings: { bridge: { enabled: false } } });
  try {
    for (let i = 0; i < 20 && (await http('/status', { method: 'GET' })).json.connected; i++) await sleep(150);
    assert.equal((await http('/status', { method: 'GET' })).json.connected, false);
    const p = await b.open(`chrome-extension://${b.extId}/ui/connect.html?port=${BRIDGE_PORT}`);
    let text = '';
    for (let i = 0; i < 60 && !/已连接本机服务/.test(text); i++) {
      text = await p.eval("document.getElementById('msg').textContent").catch(() => text);
      await sleep(200);
    }
    assert.match(text, /已连接本机服务/);
    assert.equal((await b.api('getSettings')).bridge.enabled, true);
    assert.equal((await http('/status', { method: 'GET' })).json.connected, true);
  } finally {
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
  }
});

test('本机服务：勾选「本机桥接」后由 Chrome 启动（本机消息），自动取得端口与 token，MCP 地址可用', async ({ b }) => {
  const { execFileSync } = await import('node:child_process');
  const PORT3 = 17313;
  const home = mkdtempSync(join(tmpdir(), 'bb-e2e-user-'));
  const manifest = join(b.udd, 'NativeMessagingHosts', 'com.browserbot.bridge.json');
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  let token;
  try {
    // 一次性安装：临时 HOME（不碰真实的浏览器目录），清单写进测试浏览器的用户数据目录；不设登录启动、不立即启动
    const out = execFileSync(BRIDGE_BIN, ['install', b.extId, '--profile-dir', b.udd, '--no-autostart', '--no-start'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.match(out, /已安装 BrowserBot 本机服务/);
    assert.ok(existsSync(manifest));
    token = readFileSync(join(BB_HOME, 'token'), 'utf8').trim();
    assert.notEqual(token, BRIDGE_TOKEN);
    // 勾选本机桥接（地址指向还没有服务的端口，token 留空）：插件经本机消息启动服务、取回 token 并连上
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${PORT3}/ext`, token: '' } } });
    let st;
    for (let i = 0; i < 75; i++) {
      st = await b.api('state');
      if (st.bridge.status === 'on') break;
      await sleep(200);
    }
    assert.equal(st.bridge.status, 'on', JSON.stringify(st.bridge));
    assert.equal(st.bridge.service.state, 'ok');
    assert.equal(st.bridge.server.port, PORT3);
    assert.equal((await b.api('getSettings')).bridge.token, token, '服务告知的 token 写入设置');
    const snap = (await mcpHttp(PORT3, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: { tabId: f.tabId } } })).result;
    assert.match(snap.content[0].text, /"提交".*loc=@data-testid=submit/);
    // 记下插件 ID 与 Chrome 的启动方式：以后浏览器没开时据此打开
    const cfg = JSON.parse(readFileSync(join(BB_HOME, 'config.json'), 'utf8'));
    assert.equal(cfg.extensionIds[0], b.extId);
    assert.ok(cfg.chrome?.args?.some((a) => a.startsWith('--user-data-dir=')), JSON.stringify(cfg.chrome));
  } finally {
    if (token) await fetch(`http://127.0.0.1:${PORT3}/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + token } }).catch(() => {});
    rmSync(manifest, { force: true });
    rmSync(home, { recursive: true, force: true });
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
    for (let i = 0; i < 50 && !(await http('/status', { method: 'GET' })).json.connected; i++) await sleep(200);
  }
});

test('本机服务（真实侧边栏）：端口被另一个 BrowserBot 服务（token 不同）占着时说出版本、进程和结束命令，结束后点「检测」连上；被其它程序占着时提示换端口', async ({ b }) => {
  const { execFileSync, spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const PORT6 = 17318;
  const PORT7 = 17319;
  const version = JSON.parse(readFileSync(new URL('../extension/bridge/version.json', import.meta.url), 'utf8')).version;
  const home = mkdtempSync(join(tmpdir(), 'bb-e2e-busy-'));
  const manifest = join(b.udd, 'NativeMessagingHosts', 'com.browserbot.bridge.json');
  // 用别的数据目录和 token 运行的服务（例如测试或手动运行留下的）；另一个端口被普通程序占着
  const occ = spawn(BRIDGE_BIN, ['serve', '--port', String(PORT6), '--token', 'someone-else'], { env: { ...process.env, BROWSERBOT_HOME: join(home, 'other') }, stdio: 'ignore' });
  const other = createServer(() => {}).listen(PORT7, '127.0.0.1');
  const p = await openSidePanel(b);
  const state = () => p.eval("document.querySelector('#bridgeState').textContent");
  let started = false;
  try {
    execFileSync(BRIDGE_BIN, ['install', b.extId, '--profile-dir', b.udd, '--no-autostart', '--no-start'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    await realClick(b, p, '[data-tab=settings]');
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${PORT6}/ext`, token: '' } } });
    await waitFor(p, "/另一个 BrowserBot/.test(document.querySelector('#bridgeState').textContent)", 10000);
    const kill = GOOS === 'windows' ? `taskkill /PID ${occ.pid} /F` : `kill ${occ.pid}`;
    assert.equal(await state(), `本机服务出错：端口 ${PORT6} 被另一个 BrowserBot 本机服务占用（v${version}，进程 ${occ.pid}），它的 token 和这台电脑的不同，插件连不上它。在终端运行 ${kill} 结束它，然后点「检测」（或稍等片刻）就会连上。 程序位置：${realpathSync(BRIDGE_BIN)}`);
    assert.ok(await p.eval("(() => { const e = document.querySelector('#pane-settings'); return e.scrollWidth <= e.clientWidth; })()"), '很长的程序路径应换行，不撑出横向滚动条（会盖住「检测」按钮）');
    // 结束占用的服务，点「检测」：插件经本机消息启动自己的服务并连上
    occ.kill();
    for (let i = 0; i < 30 && (await fetch(`http://127.0.0.1:${PORT6}/ping`).then(() => true, () => false)); i++) await sleep(100);
    await realClick(b, p, '#btnBridgeCheck');
    started = true;
    // 出错时带上插件看到的状态和服务日志，便于排查
    const diag = async () => `${await state()}\n${JSON.stringify((await b.api('state')).bridge)}\n${readFileSync(join(BB_HOME, 'bridge.log'), 'utf8').split('\n').slice(-12).join('\n')}`;
    assert.ok(await waitFor(p, "document.querySelector('#bridgeState').textContent.startsWith('已连接本机服务')", 15000), await diag());
    // 普通程序占着端口：不是 BrowserBot，提示换一个端口
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${PORT7}/ext`, token: '' } } });
    await waitFor(p, "/其它程序/.test(document.querySelector('#bridgeState').textContent)", 15000);
    assert.equal(await state(), `本机服务出错：端口 ${PORT7} 被其它程序占用：在「本机桥接」的高级设置里把地址换成别的端口（例如 ws://127.0.0.1:17320/ext）并保存。`);
  } finally {
    occ.kill();
    other.close();
    await p.close();
    const token = readFileSync(join(BB_HOME, 'token'), 'utf8').trim();
    if (started) await fetch(`http://127.0.0.1:${PORT6}/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + token } }).catch(() => {});
    rmSync(manifest, { force: true });
    rmSync(home, { recursive: true, force: true });
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
    for (let i = 0; i < 50 && !(await http('/status', { method: 'GET' })).json.connected; i++) await sleep(200);
  }
});

test('下载服务程序：别的扩展按默认名重新指定文件名时，仍保存为 browserbot-bridge（Windows 上带 .exe）', async ({ b }) => {
  const name = `browserbot-bridge${GOOS === 'windows' ? '.exe' : ''}`;
  // 在开发者 API 页里调用（与面板「下载服务程序」相同的代码）；返回保存位置，出错时返回错误文字
  const save = async (resource, filename) => {
    const d = await b.open(`chrome-extension://${b.extId}/ui/devapi.html`);
    try {
      const expr = `import('/ui/devdocs.js').then(async (m) => { const p = await m.bridgePlatform(); return (await m.saveExtensionFile(${JSON.stringify(resource)} ?? p.resource, ${JSON.stringify(filename)} ?? p.filename)).path; }).catch((e) => 'ERR ' + e.message)`;
      return (await b.cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, d.session)).result.value;
    } finally {
      await b.cdp.send('Target.closeTarget', { targetId: d.targetId });
    }
  };
  assert.equal(await save(), join(b.downloadDir, 'BrowserBot', name));
  const { id } = await b.cdp.send('Extensions.loadUnpacked', { path: RENAMER }); // 模拟下载管理类扩展
  try {
    const p = await save();
    assert.ok([join(b.downloadDir, name), join(b.downloadDir, 'BrowserBot', name)].includes(p), `文件名应仍是 ${name}，实际：${p}`);
  } finally {
    await b.cdp.send('Extensions.uninstall', { id });
  }
  // 安装包里没有这个系统的程序（装错了系统的包）：给出明确提示
  assert.match(await save('bridge/bin/browserbot-bridge-plan9-amd64', 'BrowserBot/x'), /^ERR 安装包里没有 browserbot-bridge-plan9-amd64：/);
});

test('下载本机服务（真实侧边栏，点按钮）：未安装时下载后显示安装命令、按钮可以再点；Chrome 提示可能有害时说明怎么保留，不重复下载', async ({ b }) => {
  await b.api('saveSettings', { settings: { bridge: { enabled: false } } });
  const p = await openSidePanel(b);
  try {
    // 侧边栏开着时在别处（开发者 API 页）启用本机桥接：侧边栏跟着更新。这台电脑（测试配置）没装本机服务，与新用户相同
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: 'ws://127.0.0.1:17316/ext', token: '' } } });
    assert.ok(await waitFor(p, "document.querySelector('#bridgeEnabled').checked"), '已打开的侧边栏应同步「本机桥接」开关');
    let st;
    for (let i = 0; i < 50; i++) {
      await b.api('bridgeCheck').catch(() => {});
      st = await b.api('state');
      if (st.bridge.service?.state === 'notInstalled') break;
      await sleep(200);
    }
    assert.equal(st.bridge.service?.state, 'notInstalled', JSON.stringify(st.bridge));
    await realClick(b, p, '[data-tab=settings]');
    assert.ok(await waitFor(p, "!document.querySelector('#installBox').hidden"), '未安装时显示安装框：' + JSON.stringify(await p.eval("({ url: location.href, enabled: document.querySelector('#bridgeEnabled').checked, state: document.querySelector('#bridgeState').textContent, settingsOn: document.querySelector('#pane-settings')?.classList.contains('on') })")));
    const msg = () => p.eval("({ text: document.querySelector('#installMsg').textContent, kind: document.querySelector('#installMsg').className, downloads: !document.querySelector('#btnOpenDownloads').hidden, disabled: document.querySelector('#btnDownloadBridge').disabled })");
    const waitMsg = async (kind) => { await waitFor(p, `document.querySelector('#installMsg').classList.contains('${kind}')`, 15000); return msg(); };
    const path = join(b.downloadDir, 'BrowserBot', `browserbot-bridge${GOOS === 'windows' ? '.exe' : ''}`);
    for (let round = 0; round < 2; round++) { // 下载两次：下载完按钮可以再点
      await p.eval("document.querySelector('#installMsg').className = ''");
      await realClick(b, p, '#btnDownloadBridge');
      const m = await waitMsg('ok');
      assert.equal(m.text, `已保存：${path}`, JSON.stringify(m));
      assert.equal(m.disabled, false);
    }
    assert.ok(await waitFor(p, "!document.querySelector('#installCmdBox').hidden"), '下载后显示安装命令');
    assert.match(await p.eval("document.querySelector('#installCmd').textContent"), new RegExp(`install ${b.extId}$`));
    if (GOOS === 'darwin') {
      // macOS：终端第一次读「下载」文件夹会弹出询问，命令停着等；提示里说明，命令也先打印一句
      assert.match(await p.eval("document.querySelector('#installCmdHint').textContent"), /macOS 第一次会询问是否允许「终端」访问「下载」文件夹，请选择允许.*系统设置 → 隐私与安全性 → 文件与文件夹/);
      const cmd = await p.eval("document.querySelector('#installCmd').textContent");
      assert.ok(cmd.startsWith("echo 'BrowserBot：正在安装。"), cmd);
      const { execFileSync } = await import('node:child_process');
      assert.equal(execFileSync('/bin/zsh', ['-c', cmd.slice(0, cmd.indexOf('; xattr -c '))], { encoding: 'utf8' }).trim(), 'BrowserBot：正在安装。如果 macOS 询问能否访问「下载」文件夹，请选择允许。');
    }
    // Chrome 认为文件可能有害（Windows 上没有签名的 .exe 都会这样）：在侧边栏里模拟下载记录的危险状态
    await p.eval(`(() => {
      window.__dl = { danger: true, accept: 0 };
      const search = chrome.downloads.search.bind(chrome.downloads);
      chrome.downloads.search = async (q) => { const r = await search(q); return window.__dl.danger && q.id != null && r[0] ? [{ ...r[0], state: 'in_progress', danger: 'file' }] : r; };
      chrome.downloads.acceptDanger = async () => { window.__dl.accept++; };
    })()`);
    const count = () => b.evalSW('chrome.downloads.search({}).then((r) => r.length)');
    const before = await count();
    await realClick(b, p, '#btnDownloadBridge');
    const w = await waitMsg('warn');
    assert.match(w.text, /选择「保留」/);
    assert.ok(w.downloads, '显示「打开下载列表」按钮');
    assert.equal(w.disabled, false, '等待确认时按钮仍可点');
    assert.equal(await p.eval('window.__dl.accept'), 1, '弹出 Chrome 的保留确认');
    await realClick(b, p, '#btnDownloadBridge');
    assert.ok(await waitFor(p, 'window.__dl.accept === 2'), '再点一次重新弹出确认');
    assert.equal(await count(), before + 1, '不会重复下载');
    await p.eval('window.__dl.danger = false');
    assert.equal((await waitMsg('ok')).text, `已保存：${path}`);
  } finally {
    await p.close();
    await b.api('saveSettings', { settings: { bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
    for (let i = 0; i < 50 && !(await http('/status', { method: 'GET' })).json.connected; i++) await sleep(200);
  }
});

test('本机服务：安装命令从「下载」里的随机名文件运行，服务跑的是安装好的那份（下载的文件不被占用）', async () => {
  const { execFileSync } = await import('node:child_process');
  const PORT5 = 17315;
  const home = mkdtempSync(join(tmpdir(), 'bb-e2e-dl-'));
  const bbHome = join(home, '.browserbot');
  const dl = join(home, 'Downloads', 'a17e3bff-a472-4e5f-b54e-76ee771b7b1e'); // 下载类扩展改过的名字：没有后缀
  mkdirSync(join(home, 'Downloads'), { recursive: true });
  copyFileSync(BRIDGE_BIN, dl);
  chmodSync(dl, 0o755);
  let token;
  try {
    const out = execFileSync(dl, ['install', 'abcdefghijklmnopabcdefghijklmnop', '--port', String(PORT5), '--profile-dir', join(home, 'udd'), '--no-autostart'],
      { env: { ...process.env, HOME: home, BROWSERBOT_HOME: bbHome }, encoding: 'utf8' });
    assert.match(out, /服务：运行中/);
    token = readFileSync(join(bbHome, 'token'), 'utf8').trim();
    const st = await (await fetch(`http://127.0.0.1:${PORT5}/status`, { headers: { authorization: 'Bearer ' + token } })).json();
    assert.equal(st.path, realpathSync(join(bbHome, 'bin', GOOS === 'windows' ? 'browserbot-bridge.exe' : 'browserbot-bridge')));
  } finally {
    if (token) await fetch(`http://127.0.0.1:${PORT5}/shutdown`, { method: 'POST', headers: { authorization: 'Bearer ' + token } }).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});

test('本机服务：有任务而插件没连上时，按记下的方式打开浏览器（连接页网址），按需启动', async () => {
  const { spawn } = await import('node:child_process');
  const PORT4 = 17314;
  const home = mkdtempSync(join(tmpdir(), 'bb-e2e-launch-'));
  const argsFile = join(home, 'args.txt');
  const fake = join(home, 'fake-chrome.sh'); // 假 Chrome：记下收到的参数
  writeFileSync(fake, `#!/bin/sh\necho "$@" > '${argsFile}'\n`, { mode: 0o755 });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ extensionIds: ['abcdefghijklmnopabcdefghijklmnop'], chrome: { path: fake, args: ['--user-data-dir=/tmp/bb-profile'] } }));
  const svc = spawn(BRIDGE_BIN, ['serve', '--port', String(PORT4), '--token', 't-launch'], { env: { ...process.env, BROWSERBOT_HOME: home, BROWSERBOT_RECONNECT_WAIT: '0.3', BROWSERBOT_LAUNCH_WAIT: '1' }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 30; i++) {
      if (await fetch(`http://127.0.0.1:${PORT4}/ping`).then(() => true, () => false)) break;
      await sleep(100);
    }
    const r = (await mcpHttp(PORT4, 't-launch', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_tabs', arguments: {} } })).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /未连接/);
    for (let i = 0; i < 20 && !existsSync(argsFile); i++) await sleep(100);
    assert.equal(readFileSync(argsFile, 'utf8').trim(), `--user-data-dir=/tmp/bb-profile chrome-extension://abcdefghijklmnopabcdefghijklmnop/ui/connect.html?port=${PORT4}`);
  } finally {
    svc.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------- 拟人：网页实际收到的事件（tests/site/observe.html 只记录网页本来就能拿到的东西） ----------
// 按点击分段：每次点击前的 mousemove，以及它们偏离起点到落点连线的最大距离
function clickSegments(log) {
  const out = [];
  let moves = [];
  for (const e of log) {
    if (e.type === 'mousemove') moves.push(e);
    if (e.type !== 'click') continue;
    const from = moves[0];
    const dist = from ? Math.hypot(e.x - from.x, e.y - from.y) : 0;
    const dev = from ? Math.max(...moves.map((m) => Math.abs((m.x - from.x) * (e.y - from.y) - (m.y - from.y) * (e.x - from.x)) / (dist || 1))) : 0;
    out.push({ click: e, moves: moves.length, dist, dev });
    moves = [];
  }
  return out;
}
const pressTimes = (log) => {
  const out = [];
  let down = null;
  for (const e of log) {
    if (e.type === 'mousedown') down = e.t;
    if (e.type === 'mouseup' && down != null) { out.push(e.t - down); down = null; }
  }
  return out;
};
const keyTimes = (log) => {
  const downs = log.filter((e) => e.type === 'keydown').map((e) => e.t);
  const gaps = downs.slice(1).map((t, i) => t - downs[i]);
  const holds = [];
  let d = null;
  for (const e of log) {
    if (e.type === 'keydown') d = e.t;
    if (e.type === 'keyup' && d != null) { holds.push(e.t - d); d = null; }
  }
  return { gaps, holds };
};
const spread = (a) => Math.max(...a) - Math.min(...a);

test('拟人（智能引擎）：合成事件有轨迹、抖动、按压时长和动态间隔，不接管页面', async ({ b }) => {
  await countAttach(b);
  const t = await b.open(`${SITE}/observe.html`);
  ok(await steps(b, t.tabId, [
    { cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }, { cmd: 'click', target: '#c' },
    { cmd: 'type', target: '#name', value: 'Hi there' }, { cmd: 'click', target: '#b' }, { cmd: 'click', target: '#a' },
  ], { engine: 'auto' }));
  assert.equal(await b.evalSW('self.__attN'), 0, '拟人不应接管页面');
  assert.equal(await t.eval("document.querySelector('#name').value"), 'Hi there');
  const log = await t.eval('window.__log');
  assert.equal(log.filter((e) => e.type === 'change').length, 1, 'change 只触发一次');
  const seg = clickSegments(log);
  assert.equal(seg.length, 6, '输入前也要先点一下输入框');
  assert.ok(seg.every((s) => s.click.trusted === false), '合成事件的 isTrusted 仍是 false');
  const far = seg.slice(1).filter((s) => s.dist > 200);
  assert.ok(far.length >= 3);
  assert.ok(far.every((s) => s.moves >= 8), `远距离移动应有轨迹：${far.map((s) => s.moves)}`);
  assert.ok(Math.max(...far.map((s) => s.dev)) > 3, `轨迹应偏离直线：${far.map((s) => s.dev.toFixed(1))}`);
  assert.ok(new Set(seg.map((s) => `${s.click.x},${s.click.y}`)).size === 6, '每次落点都不同');
  assert.ok(seg.some((s) => Math.hypot(s.click.x - (s.click.rect.x + s.click.rect.w / 2), s.click.y - (s.click.rect.y + s.click.rect.h / 2)) > 1), '不是每次都点正中心');
  const moves = log.filter((e) => e.type === 'mousemove');
  assert.ok(moves.filter((m) => m.mx || m.my).length / moves.length > 0.8, '移动事件要带 movementX/Y');
  assert.ok(moves.every((m) => m.trusted === false));
  const presses = pressTimes(log);
  assert.ok(presses.every((x) => x >= 40), `按下到抬起要有时长：${presses.map(Math.round)}`);
  assert.ok(spread(presses) > 3, '按压时长要有变化');
  assert.ok(log.filter((e) => e.type === 'pointerdown').every((e) => e.pressure === 0.5), '按下时的压力值是规范规定的 0.5');
  const { gaps, holds } = keyTimes(log);
  assert.equal(gaps.length, 7);
  assert.ok(gaps.every((x) => x >= 25), `按键之间要有间隔：${gaps.map(Math.round)}`);
  assert.ok(spread(gaps) > 10, '按键间隔要有变化');
  assert.ok(holds.every((x) => x >= 25), `按键要按住一会儿：${holds.map(Math.round)}`);
  // 步骤之间的停顿：动态，不是固定值
  const betweenSteps = [];
  for (let i = 0; i < log.length - 1; i++) if (log[i].type === 'click' && ['pointerout', 'pointermove'].includes(log[i + 1].type)) betweenSteps.push(log[i + 1].t - log[i].t);
  assert.ok(betweenSteps.length >= 3, '点击之后到下一步开始移动');
  assert.ok(betweenSteps.every((x) => x >= 50), `步骤之间要停顿：${betweenSteps.map(Math.round)}`);
  // 悬停：轨迹走到元素上时真的触发了进入事件
  const h = await b.open(`${SITE}/observe.html`);
  ok(await steps(b, h.tabId, [{ cmd: 'hover', target: '#d' }], { engine: 'auto' }));
  assert.equal(await h.eval("document.querySelector('#hoverOut').textContent"), 'hovered');
  assert.ok((await h.eval("window.__log.filter((e) => e.type === 'mousemove').length")) >= 5, '悬停也有轨迹');
  await b.cdp.send('Target.closeTarget', { targetId: h.targetId }).catch(() => {});
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
});

test('拟人（真实输入）：isTrusted 事件、:hover 命中、按压与按键时长', async ({ b }) => {
  const t = await b.open(`${SITE}/observe.html`);
  ok(await steps(b, t.tabId, [
    { cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }, { cmd: 'type', target: '#name', value: 'Hi there' }, { cmd: 'click', target: '#c' },
  ], { engine: 'cdp' }));
  assert.equal(await t.eval("document.querySelector('#name').value"), 'Hi there');
  const log = await t.eval('window.__log');
  const seg = clickSegments(log);
  assert.equal(seg.length, 4);
  assert.ok(seg.every((s) => s.click.trusted && s.click.hover), '真实事件，且点击时目标处于 :hover');
  const far = seg.slice(1).filter((s) => s.dist > 200);
  assert.ok(far.length >= 2 && far.every((s) => s.moves >= 8), `远距离移动应有轨迹：${far.map((s) => s.moves)}`);
  assert.ok(log.filter((e) => e.type === 'pointerdown').every((e) => e.pressure === 0.5), `按下时的压力值应为 0.5：${log.filter((e) => e.type === 'pointerdown').map((e) => e.pressure)}`);
  const { holds, gaps } = keyTimes(log);
  assert.ok(holds.every((x) => x >= 20), `按键要按住一会儿：${holds.map(Math.round)}`);
  assert.ok(spread(gaps) > 10, '按键间隔要有变化');
  await b.api('detach', { tabId: t.tabId }).catch(() => {});
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
});

test('拟人关闭：没有轨迹和停顿，瞬间完成', async ({ b }) => {
  const t = await b.open(`${SITE}/observe.html`);
  const t0 = Date.now();
  ok(await steps(b, t.tabId, [{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }, { cmd: 'type', target: '#name', value: 'Hi there' }], { engine: 'auto', human: false }));
  assert.ok(Date.now() - t0 < 1500, `用时 ${Date.now() - t0}ms`);
  const log = await t.eval('window.__log');
  const seg = clickSegments(log);
  assert.equal(seg.length, 2, '不拟人时输入前不点击');
  assert.ok(seg.every((s) => s.moves === 1));
  assert.ok(seg.every((s) => Math.hypot(s.click.x - (s.click.rect.x + s.click.rect.w / 2), s.click.y - (s.click.rect.y + s.click.rect.h / 2)) < 1), '点正中心');
  assert.ok(pressTimes(log).every((x) => x < 15));
  assert.ok(keyTimes(log).gaps.every((x) => x < 15));
  // 设置里清空「步骤间额外延时」后是空字符串：不能和停顿时间拼成字符串（否则这一步几乎永远等下去）
  ok(await Promise.race([
    steps(b, t.tabId, [{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }], { engine: 'auto', stepDelay: '' }),
    sleep(20000).then(() => ({ ok: false, error: '步骤间延时为空时流程卡住了' })),
  ]));
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
});

test('拟人的边界：后台标签页、长文本、中途停止、移动途中元素变化', async ({ b }) => {
  // 中途切走后变成后台标签页：没有人在动鼠标，定时器也被节流，不做轨迹，不拖慢流程
  const bg = await b.open(`${SITE}/observe.html`);
  const front = await b.open(`${SITE}/form.html`);
  const text = 'background '.repeat(10); // 在前台逐字敲约要 15 秒
  const t0Bg = Date.now();
  const bgRun = b.api('runSteps', { tabId: bg.tabId, steps: [{ cmd: 'wait', value: '500' }, { cmd: 'click', target: '#a' }, { cmd: 'type', target: '#name', value: text }], settings: { engine: 'auto' } });
  await sleep(200);
  await b.evalSW(`chrome.tabs.update(${front.tabId}, { active: true })`);
  ok(await bgRun);
  assert.ok(Date.now() - t0Bg < 9000, `后台标签页不应被拖慢：${Date.now() - t0Bg}ms`);
  assert.equal(await bg.eval('document.visibilityState'), 'hidden', '这段确实在后台运行');
  assert.equal(await bg.eval("document.querySelector('#name').value"), text);
  assert.ok((await bg.eval('window.__log.filter((e) => e.type === "mousemove").length')) <= 1, '后台标签页没有轨迹');
  await b.cdp.send('Target.closeTarget', { targetId: bg.targetId }).catch(() => {});
  await b.cdp.send('Target.closeTarget', { targetId: front.targetId }).catch(() => {});

  const t = await b.open(`${SITE}/observe.html`);
  // 长文本不逐字敲，一步不会跑很久（人也会粘贴）
  const long = 'x'.repeat(400);
  let t0 = Date.now();
  ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#name', value: long }], { engine: 'auto' }));
  assert.equal(await t.eval("document.querySelector('#name').value"), long);
  assert.ok(Date.now() - t0 < 5000, `长文本用时 ${Date.now() - t0}ms`);
  t0 = Date.now();
  ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#mail', value: long }], { engine: 'cdp' }));
  assert.equal(await t.eval("document.querySelector('#mail').value"), long);
  assert.ok(Date.now() - t0 < 6000, `真实输入长文本用时 ${Date.now() - t0}ms`);
  await b.api('detach', { tabId: t.tabId }).catch(() => {});

  // 分段发送：只在第一段清空原有内容，change 只触发一次，中文和表情不被切坏
  await t.eval("document.querySelector('#name').value = '原有内容'; window.__log.length = 0");
  const mixed = '你好😀'.repeat(14);
  ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#name', value: mixed }], { engine: 'auto', humanPace: 'fast' }));
  assert.equal(await t.eval("document.querySelector('#name').value"), mixed);
  assert.equal(await t.eval('window.__log.filter((e) => e.type === "change" && e.target === "name").length'), 1);
  // opts.clear=false 时全程保留原有内容
  ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#name', value: 'y'.repeat(30), opts: { clear: false } }], { engine: 'auto', humanPace: 'fast' }));
  assert.equal(await t.eval("document.querySelector('#name').value"), mixed + 'y'.repeat(30));

  // 中途停止：不再继续敲字
  await t.eval("document.querySelector('#mail').value = ''");
  const running = b.api('runSteps', { tabId: t.tabId, steps: [{ cmd: 'type', target: '#mail', value: 'z'.repeat(200) }], settings: { engine: 'auto' } });
  await sleep(1800);
  const { runs } = await b.api('state');
  assert.ok(runs.length >= 1, '应正在运行');
  await b.api('stop', { all: true });
  const stopped = await running;
  assert.equal(stopped.ok, false);
  await sleep(300);
  const v1 = await t.eval("document.querySelector('#mail').value");
  await sleep(1200);
  assert.equal(await t.eval("document.querySelector('#mail').value"), v1, '停止后不应继续输入');
  assert.ok(v1.length > 0 && v1.length < 200, `已输入 ${v1.length} 字`);

  // 移动途中元素挪开：落点跟到新位置
  await t.eval("window.__log.length = 0; setTimeout(() => { const s = document.querySelector('#b').style; s.left = '200px'; s.top = '500px'; }, 60)");
  ok(await steps(b, t.tabId, [{ cmd: 'click', target: '#b' }], { engine: 'auto' }));
  let c = (await t.eval('window.__log')).findLast((e) => e.type === 'click');
  assert.ok(c.x >= 200 && c.x <= 340 && c.y >= 500 && c.y <= 544, `应点在新位置：${c.x},${c.y}`);

  // 移动途中元素被替换：重新定位，点到新元素
  await t.eval(`window.__hit = 0; document.addEventListener('click', (e) => { if (e.target.closest?.('#c')) window.__hit++; }, true);
    setTimeout(() => { const o = document.querySelector('#c'); o.replaceWith(o.cloneNode(true)); }, 60)`);
  ok(await steps(b, t.tabId, [{ cmd: 'click', target: '#c' }], { engine: 'auto' }));
  assert.equal(await t.eval('window.__hit'), 1, '替换后的元素应收到点击');

  // 目标被挡住：合成点击仍发给目标本身（与不拟人时一致）
  await t.eval("(() => { const r = document.querySelector('#d').getBoundingClientRect(); const m = document.createElement('div'); m.id = 'mask'; m.style.cssText = `position:fixed;left:${r.left - 5}px;top:${r.top - 5}px;width:${r.width + 10}px;height:${r.height + 10}px;background:#0002`; document.body.append(m); window.__log.length = 0; })()");
  ok(await steps(b, t.tabId, [{ cmd: 'click', target: '#d' }], { engine: 'auto' }));
  c = (await t.eval('window.__log')).findLast((e) => e.type === 'click');
  assert.equal(c.target, 'd');
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
});

test('拟人（真实侧边栏）：设置页的开关和节奏决定运行时网页看到的动作', async ({ b }) => {
  const flow = await b.api('saveFlow', { flow: { name: '拟人验证', steps: [{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }] } });
  const t = await b.open(`${SITE}/observe.html`);
  const p = await openSidePanel(b);
  const runOnce = async () => {
    await t.eval('window.__log.length = 0');
    await b.evalSW(`chrome.tabs.update(${t.tabId}, { active: true })`);
    await realClick(b, p, 'button[data-tab=steps]');
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(flow.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '拟人验证'"));
    const t0 = Date.now();
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(t, "window.__log.filter((e) => e.type === 'click').length >= 2", 15000), '运行应点到两个按钮');
    const ms = Date.now() - t0;
    await waitFor(p, "/完成/.test(document.querySelector('#statusText').textContent)", 8000);
    return { log: await t.eval('window.__log'), ms };
  };
  const save = async () => {
    await p.eval("document.querySelector('#settingsMsg').textContent = ''");
    await realClick(b, p, '#settingsForm button[type=submit]');
    assert.ok(await waitFor(p, "document.querySelector('#settingsMsg').textContent === '已保存'"), '设置应保存成功');
  };
  try {
    await realClick(b, p, 'button[data-tab=settings]');
    assert.equal(await p.eval("document.querySelector('[name=human]').checked"), true, '默认开启拟人');
    assert.equal(await p.eval("document.querySelector('[name=human]').closest('label').textContent.trim()"), '拟人操作（鼠标轨迹与抖动、随机点击位置、逐字输入、动态操作间隔）');
    assert.deepEqual(await p.eval("[...document.querySelector('[name=humanPace]').options].map((o) => [o.value, o.textContent])"), [['fast', '快'], ['normal', '正常'], ['slow', '慢']]);
    assert.equal(await p.eval("document.querySelector('[name=humanPace]').value"), 'normal');

    // 默认设置：网页看到轨迹
    const on = await runOnce();
    const seg = clickSegments(on.log);
    assert.equal(seg.length, 2);
    assert.ok(seg[1].dist > 200 && seg[1].moves >= 8, `应有轨迹：${seg[1].moves} 个移动事件`);
    assert.ok(pressTimes(on.log).every((x) => x >= 40));

    // 选「慢」并保存：设置生效
    await realClick(b, p, 'button[data-tab=settings]');
    await p.eval("(() => { const s = document.querySelector('[name=humanPace]'); s.value = 'slow'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await save();
    assert.equal((await b.api('getSettings')).humanPace, 'slow');
    const slow = await runOnce();
    const moveMs = (log) => { const m = log.filter((e) => e.type === 'mousemove'); return m.at(-1).t - m[0].t; };
    assert.ok(clickSegments(slow.log)[1].moves >= 8);
    assert.ok(moveMs(slow.log) > 300, `慢节奏的移动用时：${Math.round(moveMs(slow.log))}ms`);

    // 取消勾选（真实点击）并保存：网页看不到轨迹
    await realClick(b, p, 'button[data-tab=settings]');
    await realClick(b, p, '[name=human]');
    await p.eval("document.querySelector('[name=humanPace]').value = 'normal'");
    await save();
    assert.equal((await b.api('getSettings')).human, false);
    const off = await runOnce();
    assert.ok(clickSegments(off.log).every((s) => s.moves === 1), '关闭拟人后没有轨迹');
    assert.ok(pressTimes(off.log).every((x) => x < 15));
  } finally {
    await b.api('saveSettings', { settings: { human: true, humanPace: 'normal' } });
    await p.close();
    await b.api('deleteFlow', { id: flow.id });
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

// ---------- 系统级输入（假驱动 tests/fixtures/fake-input-helper.mjs：协议相同，经 CDP 发事件，不碰真实的鼠标键盘） ----------
function nativeEnv(tab, extra = {}) {
  const ctl = { target: tab.targetId, origin: { x: 137, y: 211 }, k: 1, log: INPUT_LOG, ...extra };
  writeFileSync(INPUT_CTL, JSON.stringify(ctl));
  writeFileSync(INPUT_LOG, '');
  return (more) => writeFileSync(INPUT_CTL, JSON.stringify(Object.assign(ctl, more)));
}
const inputOps = () => readFileSync(INPUT_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
async function nativeOn(b) {
  await b.api('saveSettings', { settings: { engine: 'native', bridge: { enabled: true, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext`, token: BRIDGE_TOKEN } } });
  let st;
  for (let i = 0; i < 50; i++) {
    st = await b.api('nativeStatus');
    if (st.bridge && st.supported) break;
    await sleep(200);
  }
  assert.equal(st.driver, 'helper', '测试必须用假驱动，不能动真实的鼠标键盘');
}
const nativeOff = (b) => b.api('saveSettings', { settings: { engine: 'auto' } });
const inRect = (c, r) => c.x >= r.x && c.x <= r.x + r.w && c.y >= r.y && c.y <= r.y + r.h;
const rectOf = (t, sel) => t.eval(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);

test('系统级输入：真实事件、页面确认到位才按下、不接管页面', async ({ b }) => {
  const t = await b.open(`${SITE}/observe.html`);
  nativeEnv(t);
  await nativeOn(b);
  await countAttach(b);
  try {
    await t.eval("document.querySelector('#name').value = '原有内容'");
    ok(await steps(b, t.tabId, [
      { cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }, { cmd: 'type', target: '#name', value: 'Hi there' },
      { cmd: 'dblclick', target: '#c' }, { cmd: 'hover', target: '#d' }, { cmd: 'press', value: 'Tab' },
    ]));
    assert.equal(await b.evalSW('self.__attN'), 0, '系统级输入不接管页面');
    assert.equal(await t.eval("document.querySelector('#name').value"), 'Hi there', '原有内容被真实按键清掉');
    assert.equal(await t.eval("document.querySelector('#hoverOut').textContent"), 'hovered');
    const log = await t.eval('window.__log');
    const clicks = log.filter((e) => e.type === 'click');
    assert.ok(clicks.length >= 5, `点击 ${clicks.length} 次`);
    assert.ok(clicks.every((c) => c.trusted && c.hover), '页面收到的是真实事件');
    assert.ok(log.filter((e) => e.type === 'keydown').every((e) => e.trusted));
    assert.ok(log.filter((e) => e.type === 'dblclick').length === 1, '双击');
    const want = [await rectOf(t, '#a'), await rectOf(t, '#b'), await rectOf(t, '#name'), await rectOf(t, '#c')];
    for (const [i, r] of want.entries()) assert.ok(inRect(clicks[i], r), `第 ${i + 1} 次点击应在元素上：${clicks[i].x},${clicks[i].y} ${JSON.stringify(r)}`);
    const far = clickSegments(log).slice(1).filter((s) => s.dist > 200);
    assert.ok(far.length >= 2 && far.every((s) => s.moves >= 8), `远距离移动应有轨迹：${far.map((s) => s.moves)}`);
    assert.ok(pressTimes(log).slice(0, 3).every((x) => x >= 30), '按下到抬起有时长');
    const { holds, gaps } = keyTimes(log);
    assert.ok(holds.every((x) => x >= 20), `按键要按住一会儿：${holds.map(Math.round)}`);
    assert.ok(spread(gaps) > 10, '按键间隔要有变化');
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('系统级输入：屏幕坐标对不上时按页面收到的位置校正', async ({ b }) => {
  await nativeOn(b);
  try {
    // 原点偏差很大，还带比例（高分屏），不拟人时每次都是一步到位，全靠校正
    for (const [extra, settings] of [[{ origin: { x: 301, y: 87 }, k: 1 }, {}], [{ origin: { x: 40, y: 150 }, k: 1.5 }, { human: false }], [{ origin: { x: -30, y: 60 }, k: 0.8 }, { human: false }]]) {
      const t = await b.open(`${SITE}/observe.html`);
      try {
        nativeEnv(t, extra);
        ok(await steps(b, t.tabId, [{ cmd: 'click', target: '#b' }, { cmd: 'click', target: '#c' }, { cmd: 'click', target: '#a' }], settings));
        const clicks = (await t.eval('window.__log')).filter((e) => e.type === 'click');
        assert.equal(clicks.length, 3, JSON.stringify(extra));
        const want = [await rectOf(t, '#b'), await rectOf(t, '#c'), await rectOf(t, '#a')];
        for (const [i, r] of want.entries()) assert.ok(inRect(clicks[i], r), `${JSON.stringify(extra)} 第 ${i + 1} 次点击应在元素上：${clicks[i].x},${clicks[i].y}`);
      } finally {
        await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      }
    }
  } finally {
    await nativeOff(b);
  }
});

test('系统级输入的保护：确认不了不点、不在前台不动、动鼠标就停、没授权不发', async ({ b }) => {
  await nativeOn(b);
  const t = await b.open(`${SITE}/observe.html`);
  const hits = () => t.eval("window.__log.filter((e) => e.type === 'mousedown' || e.type === 'keydown').length");
  const pressed = () => inputOps().filter((o) => o.op === 'button' || o.op === 'key' || o.op === 'text').length;
  try {
    // 从按钮上移出视口，途中经过的坐标不能再作为目标位置的回执。
    const pointer = (bb) => b.evalSW(`chrome.tabs.sendMessage(${t.tabId}, { bb: '${bb}', x: 130, y: 82, wait: 50 }, { frameId: 0 })`);
    await pointer('pointerWatch');
    await b.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 130, y: 82 }, t.session);
    assert.ok((await pointer('pointerSeen')).hit);
    await b.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -16, y: -36 }, t.session);
    const left = await pointer('pointerSeen');
    assert.equal(left.hit, false);
    assert.equal(left.seen, null);
    // 页面收不到鼠标事件（窗口被挡住）：绝不按下，否则会点到挡在上面的窗口
    nativeEnv(t, { drop: true });
    let r = await steps(b, t.tabId, [{ cmd: 'click', target: '#a' }], { human: false });
    assert.equal(r.ok, false);
    assert.match(r.error, /页面收不到真实鼠标事件，没有点击/);
    assert.equal(pressed(), 0, '不能按下');

    // 前台不是浏览器：什么都不发
    nativeEnv(t, { front: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' });
    r = await steps(b, t.tabId, [{ cmd: 'click', target: '#a' }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /浏览器窗口不在前台/);
    assert.equal(inputOps().length, 0);

    // 打字途中切到别的程序：后面的键不再发出（不会打进别的程序）
    const set = nativeEnv(t);
    await t.eval("document.querySelector('#mail').value = ''");
    const typing = steps(b, t.tabId, [{ cmd: 'type', target: '#mail', value: 'z'.repeat(60) }]);
    for (let i = 0; i < 60 && !(await t.eval("document.querySelector('#mail').value.length > 2")); i++) await sleep(100);
    set({ front: '/Applications/Safari.app/Contents/MacOS/Safari' });
    r = await typing;
    assert.equal(r.ok, false);
    assert.match(r.error, /浏览器窗口不在前台/);
    const typed = await t.eval("document.querySelector('#mail').value.length");
    assert.ok(typed > 0 && typed < 60, `输入了 ${typed} 个字`);
    await sleep(500);
    assert.equal(await t.eval("document.querySelector('#mail').value.length"), typed, '之后不再有按键');

    // 用户动了鼠标：停下，不再按下
    const set2 = nativeEnv(t);
    await t.eval('window.__log.length = 0');
    const moving = steps(b, t.tabId, [{ cmd: 'click', target: '#a' }, { cmd: 'wait', value: '1200' }, { cmd: 'click', target: '#b' }]);
    for (let i = 0; i < 60 && !(await t.eval("window.__log.some((e) => e.type === 'click')")); i++) await sleep(100);
    set2({ drift: { x: 60, y: 40 } });
    r = await moving;
    assert.equal(r.ok, false);
    assert.match(r.error, /检测到你动了鼠标/);
    assert.equal((await t.eval('window.__log')).filter((e) => e.type === 'click').length, 1, '第二次点击没有发生');

    // 没有授权
    nativeEnv(t, { trusted: false });
    r = await steps(b, t.tabId, [{ cmd: 'click', target: '#a' }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /系统没有授权发送鼠标键盘事件/);
    assert.equal(inputOps().length, 0);

    // 流程或 AI 不能自己打开：只有用户在设置里选了才行
    nativeEnv(t);
    await nativeOff(b);
    const before = await hits();
    r = await steps(b, t.tabId, [{ cmd: 'click', target: '#a', opts: { engine: 'native' } }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /只有在设置里把引擎选成「系统级输入」才能使用/);
    r = await b.api('run', { flow: { name: '自带系统级输入', settings: { engine: 'native' }, steps: [{ cmd: 'click', target: '#a' }] }, tabId: t.tabId, wait: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /只有在设置里把引擎选成「系统级输入」才能使用/);
    assert.equal(inputOps().length, 0, '没有发出任何事件');
    assert.equal(await hits(), before);
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('系统级输入：遮挡或失效时不按下，回执丢失时不重试', async ({ b }) => {
  const t = await b.open(`${SITE}/observe.html`);
  nativeEnv(t);
  await nativeOn(b);
  try {
    for (const mode of ['covered', 'hover', 'disabled', 'lost']) {
      ok(await steps(b, t.tabId, [{ cmd: 'hover', target: '#a' }], { human: false }));
      await t.eval(`(() => {
        document.querySelector('#test')?.remove();
        document.querySelector('#mask')?.remove();
        const el = document.createElement('button');
        el.id = 'test';
        el.style.cssText = 'position:fixed;left:370px;top:275px;width:120px;height:56px;z-index:100';
        document.body.append(el);
        function cover() {
          const overlay = el.cloneNode();
          overlay.id = 'mask';
          overlay.style.zIndex = '200';
          document.body.append(overlay);
        }
        switch (${JSON.stringify(mode)}) {
          case 'covered': cover(); break;
          case 'hover': el.addEventListener('mouseenter', cover, { once: true }); break;
          case 'disabled': el.addEventListener('mouseenter', () => { el.disabled = true; }, { once: true }); break;
          case 'lost': window.addEventListener('click', e => e.stopImmediatePropagation(), true); break;
        }
        window.__log.length = 0;
      })()`);
      writeFileSync(INPUT_LOG, '');
      const r = await steps(b, t.tabId, [{ cmd: 'click', target: '#test', opts: { retry: mode === 'lost' ? 1 : 0 } }], { human: false });
      assert.equal(r.ok, false, mode);
      assert.match(r.error, mode === 'lost' ? /未确认点击/ : /已停止点击/);
      assert.equal(inputOps().filter(op => op.op === 'button' && op.down).length, mode === 'lost' ? 1 : 0, mode);
      assert.deepEqual(await t.eval("window.__log.filter(e => e.type === 'click').map(e => [e.target, e.trusted])"), mode === 'lost' ? [['test', true]] : [], mode);
    }
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('系统级输入的文字：中文用粘贴、长文本、输入法接走按键、密码框只敲键', async ({ b }) => {
  await nativeOn(b);
  const t = await b.open(`${SITE}/observe.html`);
  try {
    nativeEnv(t);
    ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#name', value: 'ab你好cd' }], { humanPace: 'fast' }));
    assert.equal(await t.eval("document.querySelector('#name').value"), 'ab你好cd');
    assert.deepEqual(inputOps().filter((o) => o.op === 'text').map((o) => o.text), ['你好'], '只有中文部分用粘贴');

    const long = 'x'.repeat(400);
    nativeEnv(t);
    ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#mail', value: long }]));
    assert.equal(await t.eval("document.querySelector('#mail').value"), long);
    assert.equal(inputOps().filter((o) => o.op === 'key').some((o) => o.text), false, '长文本不逐字敲');

    // 输入法开着：第一个键就发现，取消后改用粘贴
    nativeEnv(t, { ime: true });
    const r = ok(await steps(b, t.tabId, [{ cmd: 'type', target: '#name', value: 'hello' }], { humanPace: 'fast' }));
    assert.equal(await t.eval("document.querySelector('#name').value"), 'hello', JSON.stringify(r.logs?.slice?.(-3) ?? ''));
    assert.deepEqual(inputOps().filter((o) => o.op === 'text').map((o) => o.text), ['hello']);
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
  // 密码框：系统不用输入法，也不能进剪贴板
  await nativeOn(b);
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900); // 这个页面开始时有遮挡层
  try {
    nativeEnv(f, { ime: false });
    ok(await steps(b, f.tabId, [{ cmd: 'type', target: 'input[name=password]', value: 'pw-Secret1' }], { humanPace: 'fast' }));
    assert.equal(await f.eval("document.querySelector('input[name=password]').value"), 'pw-Secret1');
    assert.equal(inputOps().filter((o) => o.op === 'text').length, 0, '密码不走剪贴板');
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

test('系统级输入的滚轮、拖拽和上传', async ({ b }) => {
  await nativeOn(b);
  const t = await b.open(`${SITE}/observe.html`);
  try {
    nativeEnv(t);
    await t.eval(`(() => {
      const tall = document.createElement('div'); tall.style.height = '3000px'; document.body.append(tall);
      const s = document.createElement('div'); s.id = 'src'; s.style.cssText = 'position:fixed;left:300px;top:300px;width:60px;height:60px;background:#ccc';
      const d = document.createElement('div'); d.id = 'dst'; d.style.cssText = 'position:fixed;left:800px;top:420px;width:80px;height:80px;background:#eee';
      document.body.append(s, d);
      window.__drag = [];
      for (const type of ['mousedown', 'mousemove', 'mouseup']) window.addEventListener(type, (e) => { if (window.__drag.at(-1)?.[0] === 'mousedown' || type !== 'mousemove') window.__drag.push([type, e.target.id, e.buttons, e.isTrusted]); }, true);
    })()`);
    ok(await steps(b, t.tabId, [{ cmd: 'scroll', value: '+500' }]));
    assert.ok((await t.eval('scrollY')) >= 400, `滚动了 ${await t.eval('scrollY')}`);
    assert.ok((await t.eval("window.__log.filter((e) => e.type === 'wheel')")).every((e) => e.trusted), '滚轮是真实事件');
    await t.eval('scrollTo(0, 0); window.__drag.length = 0');
    ok(await steps(b, t.tabId, [{ cmd: 'drag', target: '#src', value: '#dst' }]));
    const drag = await t.eval('window.__drag');
    assert.deepEqual(drag[0], ['mousedown', 'src', 1, true]);
    assert.deepEqual(drag.at(-1)[0], 'mouseup');
    assert.equal(drag.at(-1)[1], 'dst', '在目标上松开');
    assert.ok(drag.length >= 3, '拖拽途中有移动事件');
  } finally {
    await nativeOff(b);
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('系统级输入（真实侧边栏）：选引擎、看授权状态、点运行', async ({ b }) => {
  const flow = await b.api('saveFlow', { flow: { name: '系统级验证', steps: [{ cmd: 'click', target: '#a' }, { cmd: 'click', target: '#b' }] } });
  const t = await b.open(`${SITE}/observe.html`);
  const set = nativeEnv(t, { trusted: false });
  await nativeOn(b);
  await nativeOff(b);
  const p = await openSidePanel(b);
  try {
    await realClick(b, p, 'button[data-tab=settings]');
    assert.equal(await p.eval("document.querySelector('#nativeBox').hidden"), true, '没选系统级输入时不显示状态');
    assert.ok(await p.eval("[...document.querySelector('#settingsForm [name=engine]').options].some((o) => o.value === 'native' && o.textContent.startsWith('系统级输入'))"));
    await p.eval("(() => { const s = document.querySelector('#settingsForm [name=engine]'); s.value = 'native'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    assert.match(await waitFor(p, "!document.querySelector('#nativeBox').hidden && document.querySelector('#nativeState').textContent") || '', /还没有授权/);
    assert.equal(await p.eval("document.querySelector('#btnNativeTrust').hidden"), false);
    assert.equal(await p.eval("document.querySelector('#btnNativeTrust').textContent"), '打开辅助功能设置');
    assert.deepEqual(await p.eval("(() => { const pane = document.querySelector('#pane-settings'); return pane.scrollWidth > pane.clientWidth ? [pane.scrollWidth, pane.clientWidth, ...[...pane.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > pane.getBoundingClientRect().right + 1).slice(0, 5).map((e) => e.tagName + '#' + e.id + '[' + (e.name || '') + '] ' + Math.round(e.getBoundingClientRect().width))] : []; })()"), [], '没有横向滚动条');
    // 点按钮（真实点击）后等用户授权：授权后状态自动变化
    writeFileSync(INPUT_LOG, '');
    await realClick(b, p, '#btnNativeTrust');
    assert.ok(await waitFor(p, "document.querySelector('#nativeState').textContent !== ''"));
    for (let i = 0; i < 30 && !inputOps().some((o) => o.op === 'prompt'); i++) await sleep(100);
    assert.ok(inputOps().some((o) => o.op === 'prompt'), '应请求系统授权');
    set({ trusted: true });
    assert.match(await waitFor(p, "/可以使用/.test(document.querySelector('#nativeState').textContent) && document.querySelector('#nativeState').textContent", 9000) || '', /可以使用/);
    assert.equal(await p.eval("document.querySelector('#btnNativeTrust').hidden"), true);
    // 真实点击保存，工具栏跟着变；点「运行」后页面收到真实事件
    await realClick(b, p, '#settingsForm button[type=submit]');
    assert.ok(await waitFor(p, "document.querySelector('#settingsMsg').textContent === '已保存'"));
    assert.equal(await p.eval("document.querySelector('#engineSel').value"), 'native');
    assert.equal(await p.eval("document.querySelector('#engineSel').selectedOptions[0].textContent"), '系统级输入');
    await b.evalSW(`chrome.tabs.update(${t.tabId}, { active: true })`);
    await realClick(b, p, 'button[data-tab=steps]');
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(flow.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '系统级验证'"));
    await realClick(b, p, '#btnRun');
    if (!(await waitFor(t, "window.__log.filter((e) => e.type === 'click').length >= 2", 15000))) {
      // 失败时带上现场：面板状态、最近的日志、各标签页所在窗口
      const why = await p.eval("[document.querySelector('#statusText').textContent, ...[...document.querySelectorAll('#logList > *')].slice(-5).map((e) => e.textContent)].join(' | ')").catch((e) => e.message);
      const tabs = await b.evalSW("Promise.all([chrome.tabs.query({}), chrome.windows.getLastFocused()]).then(([ts, w]) => ({ focused: w.id, tabs: ts.map((x) => [x.id, x.windowId, x.active, x.url.slice(-24)]) }))").catch((e) => e.message);
      const seen = await t.eval("JSON.stringify({ log: window.__log.slice(-6), iw: innerWidth, ih: innerHeight, sx: scrollX, sy: scrollY, b: document.querySelector('#b').getBoundingClientRect() })").catch((e) => e.message);
      assert.fail(`运行应点到两个按钮：${why}；目标 ${t.tabId}；${JSON.stringify(tabs)}；输入 ${JSON.stringify(inputOps().slice(-8))}；页面 ${seen}`);
    }
    const clicks = (await t.eval('window.__log')).filter((e) => e.type === 'click');
    assert.ok(clicks.every((c) => c.trusted), '页面收到的是真实事件');
    await waitFor(p, "/完成/.test(document.querySelector('#statusText').textContent)", 8000);
  } finally {
    await b.api('saveSettings', { settings: { engine: 'auto' } });
    await p.close();
    await b.api('deleteFlow', { id: flow.id });
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('本机服务：两个浏览器连同一个服务时不互相挤掉，后连上的接管，另一个等它断开再连', async ({ b }) => {
  const url = `ws://127.0.0.1:${BRIDGE_PORT}/ext`;
  const status = async (x) => (await x.api('state')).bridge.status;
  const until = async (cond, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end && !(await cond());) await sleep(200); return cond(); };
  await b.api('saveSettings', { settings: { bridge: { enabled: true, url, token: BRIDGE_TOKEN } } });
  assert.ok(await until(async () => (await status(b)) === 'on'), '第一个浏览器应连上');
  let b2 = await launch({ extPath: EXT }); // 另一个浏览器（配置）
  const p = await openSidePanel(b);
  try {
    await b2.api('saveSettings', { settings: { bridge: { enabled: true, url, token: BRIDGE_TOKEN } } });
    assert.ok(await until(async () => (await status(b2)) === 'on' && (await status(b)) === 'replaced'), `后连上的接管：${await status(b)} / ${await status(b2)}`);
    // 以前两边每 3 秒互相挤掉：看 10 秒，状态一直不变
    const seen = new Set();
    for (let i = 0; i < 20; i++) { seen.add(`${await status(b)}|${await status(b2)}`); await sleep(500); }
    assert.deepEqual([...seen], ['replaced|on'], '不应来回挤掉');
    // 真实侧边栏里说明情况
    await realClick(b, p, 'button[data-tab=settings]');
    assert.match(await waitFor(p, "/另一个 Chrome/.test(document.querySelector('#bridgeState').textContent) && document.querySelector('#bridgeState').textContent") || '', /^另一个 Chrome（或另一个配置）正在使用本机服务。/);
    // 保存别的设置不会抢回来
    await b.api('saveSettings', { settings: { stepDelay: 0 } });
    await sleep(1500);
    assert.deepEqual([await status(b), await status(b2)], ['replaced', 'on']);
    // 点「检测」（真实点击）：改用这个浏览器，另一个让出来
    await realClick(b, p, '#btnBridgeCheck');
    assert.ok(await until(async () => (await status(b)) === 'on' && (await status(b2)) === 'replaced'), '点检测后改用这边');
    assert.match(await waitFor(p, "/已连接本机服务/.test(document.querySelector('#bridgeState').textContent) && document.querySelector('#bridgeState').textContent") || '', /已连接本机服务/);
    // 连着的那个关掉：等着的那个自动连上
    await b2.api('bridgeCheck', { takeOver: true });
    assert.ok(await until(async () => (await status(b2)) === 'on' && (await status(b)) === 'replaced'));
    await b2.close();
    b2 = null;
    assert.ok(await until(async () => (await status(b)) === 'on', 25000), '对方断开后应自动连上');
  } finally {
    await p.close();
    if (b2) await b2.close();
  }
});

test('远程 CDP 驱动：经 bridge 与调试端口执行真实输入，不使用 chrome.debugger', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  await b.evalSW(`self.__dbgAttach = 0; self.__origAttach ??= chrome.debugger.attach; chrome.debugger.attach = (...a) => { self.__dbgAttach++; return self.__origAttach.apply(chrome.debugger, a); }; 1`);
  const r = ok(await steps(b, f.tabId, [
    { cmd: 'type', target: '#username', value: '远程' },
    { cmd: 'click', target: '#confirm-btn' },
    { cmd: 'wait', value: '200' },
    { cmd: 'extract', target: '#out', value: 'dlg' },
    { cmd: 'listen', target: '/api/' },
    { cmd: 'eval', value: 'fetch("/api/items?page=3")' },
    { cmd: 'waitPacket', value: 'p' },
    { cmd: 'click', target: 'text=提交' },
    { cmd: 'extract', target: '#out', value: 'out' },
  ], { engine: 'remote' }));
  assert.equal(r.vars.dlg, 'confirm:true', '对话框事件应经 bridge 转发并自动处理');
  assert.equal(r.vars.p.body.page, 3, '网络事件应经 bridge 转发');
  assert.match(r.vars.out, /^submitted:远程\|.*trusted=true$/);
  const dir = mkdtempSync(join(tmpdir(), 'bb-remote-upload-'));
  try {
    const path = join(dir, 'remote.txt');
    writeFileSync(path, 'remote test');
    await f.eval(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.id = 'remote';
      frame.src = 'http://localhost:17380/upload.html';
      frame.onload = () => resolve(true);
      document.body.prepend(frame);
    })`);
    const u = ok(await steps(b, f.tabId, [
      { cmd: 'upload', target: '#remote >> #pick', value: path },
      { cmd: 'extract', target: '#remote >> #out', value: 'file' },
    ], { engine: 'remote' }));
    assert.equal(u.vars.file, '已选：remote.txt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(await b.evalSW('self.__dbgAttach'), 0, '远程模式不应调用 chrome.debugger.attach');
  assert.equal((await http('/status', { method: 'GET' })).json.remoteCdp.connected, true);
});

// ---------- 面板 UI ----------
test('面板启动：首次端口断开后自动加载，重连保留编辑，离线仍能查看更新入口', async ({ b }) => {
  const saved = await b.evalSW("chrome.storage.local.get(['updateMode', 'updateState'])");
  const before = await b.api('listFlows');
  assert.ok(before.length);
  let p;
  try {
    await b.evalSW(`
      self.__attempts = 0;
      self.__cut = (port) => {
        if (port.name !== 'panel') return;
        if (++__attempts === 1) port.disconnect();
        else self.__panel = port;
      };
      chrome.runtime.onConnect.addListener(__cut);
      self.__fetchUpdates = self.fetch;
      self.fetch = (url, opts) => String(url).startsWith('https://api.github.com/repos/suwubee/browserbot/')
        ? Promise.reject(new Error('offline')) : __fetchUpdates(url, opts);
      chrome.storage.local.set({updateMode: 'off'})
    `);
    p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab#settings`);
    const loaded = "document.querySelector('#backgroundWait')?.hidden && document.querySelector('#flowName').value && document.querySelector('#tabSel').options.length >= 3";
    assert.ok(await waitFor(p, loaded), '无需用户刷新即可显示流程、设置和目标标签');
    assert.equal(await b.evalSW('__attempts'), 2);
    assert.equal(await p.eval("document.querySelector('#flowSel').options.length"), before.length);
    assert.equal(await p.eval("document.querySelector('.updates a').href"), 'https://github.com/suwubee/browserbot/releases/latest');
    await p.eval("document.querySelector('#checkUpdate').click()");
    assert.ok(await waitFor(p, "!document.querySelector('#checkUpdate').disabled && document.querySelector('#updateStatus').textContent.includes('GitHub')"));
    await p.eval(`
      document.querySelector('[data-tab=code]').click();
      document.querySelector('#jsonText').value = 'unsaved';
      new MutationObserver(() => { if (!document.querySelector('#backgroundWait').hidden) window.sawDisconnect = true; })
        .observe(document.querySelector('#backgroundWait'), { attributes: true });
      true
    `);
    await b.evalSW('__panel.disconnect()');
    assert.ok(await waitFor(p, 'window.sawDisconnect && ' + loaded));
    assert.equal(await p.eval("document.querySelector('#jsonText').value"), 'unsaved');
    assert.equal(await b.evalSW('__attempts'), 3);
    assert.equal((await b.api('listFlows')).length, before.length);
  } finally {
    if (p) await b.cdp.send('Target.closeTarget', { targetId: p.targetId }).catch(() => {});
    await b.evalSW(`
      chrome.runtime.onConnect.removeListener(__cut);
      self.fetch = self.__fetchUpdates;
      delete self.__panel; delete self.__cut; delete self.__fetchUpdates; delete self.__attempts;
      chrome.storage.local.remove(['updateMode','updateState']).then(() => chrome.storage.local.set(${JSON.stringify(saved)}))
    `);
  }
});

test('面板：加载、通过 JSON 编辑流程、选择目标标签并运行', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  const errors = [];
  const off = b.cdp.on((m) => { if (m.sessionId === p.session && m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description); });
  await b.cdp.send('Runtime.enable', {}, p.session);
  await sleep(600);
  assert.ok(await p.eval('document.querySelectorAll("#flowSel option").length') >= 3);
  await p.eval(`document.getElementById('btnNew').click()`);
  await sleep(300);
  await p.eval(`document.querySelector('[data-tab=code]').click()`);
  await p.eval(`(() => { const t = document.getElementById('jsonText'); const j = JSON.parse(t.value); j.name = 'UI 测试'; j.steps = [{cmd:'type', target:'#username', value:'ui'}, {cmd:'click', target:'text=提交'}, {cmd:'extract', target:'#out', value:'out'}]; t.value = JSON.stringify(j); document.getElementById('btnApplyJson').click(); })()`);
  await p.eval(`document.querySelector('[data-tab=steps]').click()`);
  assert.equal(await p.eval('document.querySelectorAll(".step").length'), 3);
  await p.eval(`(async () => { const s = document.getElementById('tabSel'); s.dispatchEvent(new Event('focus')); await new Promise(r => setTimeout(r, 300)); s.value = '${f.tabId}'; })()`);
  await sleep(400);
  await p.eval(`document.getElementById('btnRun').click()`);
  for (let i = 0; i < 60; i++) {
    if (/完成|出错/.test(await p.eval('document.getElementById("statusText").textContent'))) break;
    await sleep(250);
  }
  assert.match(await p.eval('document.getElementById("statusText").textContent'), /完成/);
  assert.equal(await p.eval('document.querySelectorAll(".step.st-ok").length'), 3);
  assert.match(await f.eval('document.getElementById("out").textContent'), /^submitted:ui\|/);
  assert.match(await p.eval('document.getElementById("dataView").textContent'), /submitted:ui/);
  off();
  assert.deepEqual(errors, []);
});

test('面板：记住的流程已被接口删掉时打开另一个流程，点运行不抛错', async ({ b }) => {
  const gone = await b.api('saveFlow', { flow: { name: '将被接口删除', steps: [{ cmd: 'log', value: 'x' }] } });
  const p1 = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  await p1.eval(`localStorage.setItem('bb.lastFlow', ${JSON.stringify(gone.id)})`);
  await b.cdp.send('Target.closeTarget', { targetId: p1.targetId });
  // 像 AI 经开发者接口删掉它；最近保存的流程排在列表最前，面板应退回到它
  await b.api('deleteFlow', { id: gone.id });
  const keep = await b.api('saveFlow', { flow: { name: '兜底流程', steps: [{ cmd: 'set', target: 'v', value: '1' }] } });
  const p = await b.open(`chrome-extension://${b.extId}/ui/panel.html?mode=tab`);
  const errors = [];
  const off = b.cdp.on((m) => { if (m.sessionId === p.session && m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description); });
  try {
    await b.cdp.send('Runtime.enable', {}, p.session);
    assert.equal(await waitFor(p, "document.querySelector('#flowName').value"), '兜底流程', '应打开列表里的第一个流程');
    assert.equal(await p.eval("document.querySelector('#flowSel').value"), keep.id);
    await p.eval("document.getElementById('btnRun').click()");
    assert.match(await waitFor(p, "/完成|出错/.test(document.getElementById('statusText').textContent) && document.getElementById('statusText').textContent", 8000) || '', /完成/);
    assert.deepEqual(errors, []);
  } finally {
    off();
    await b.cdp.send('Target.closeTarget', { targetId: p.targetId }).catch(() => {});
    await b.api('deleteFlow', { id: keep.id });
  }
});

// ---------- 提示条误报、运行范围、录制条、快速添加（真实侧边栏） ----------
test('不抢前台：后台标签页里点击、真实输入、截图、新开和切换标签页都不切走用户正在看的；勾选「切到前台」或等待人工时才切', async ({ b }) => {
  const bg = await b.open(`${SITE}/form.html`);
  const mine = await b.open(`${SITE}/shadow.html`);
  await sleep(900);
  await b.evalSW(`chrome.tabs.update(${mine.tabId}, { active: true })`);
  // 记下这期间每一次标签页切换
  await b.evalSW('globalThis.__act = []; globalThis.__onAct = (i) => __act.push(i.tabId); chrome.tabs.onActivated.addListener(__onAct)');
  const moved = () => b.evalSW('__act.splice(0)');
  const extra = [];
  try {
    for (const engine of ['auto', 'cdp', 'dom']) {
      await bg.eval("document.querySelector('#username').value = ''; document.querySelector('#out').textContent = ''");
      ok(await steps(b, bg.tabId, [{ cmd: 'type', target: '#username', value: 'bg-' + engine }, { cmd: 'click', target: '#covered' }], { engine, human: false }));
      assert.equal(await bg.eval("document.querySelector('#username').value"), 'bg-' + engine, engine);
      assert.equal(await bg.eval("document.querySelector('#out').textContent"), `covered clicked:${engine === 'cdp'}`, engine);
      assert.deepEqual(await moved(), [], engine + '：不应切换标签页');
    }
    // 真实输入时的截图走调试接口，不切；智能模式只能切过去截，截完马上切回来
    let r = ok(await steps(b, bg.tabId, [{ cmd: 'screenshot', value: 'shot' }], { engine: 'cdp' }));
    assert.deepEqual(await moved(), []);
    r = ok(await steps(b, bg.tabId, [{ cmd: 'screenshot', value: 'shot' }], { engine: 'dom' }));
    assert.deepEqual(await moved(), [bg.tabId, mine.tabId]);
    assert.match((await b.api('screenshot', { tabId: bg.tabId })).url, /^data:image\/png/);
    assert.equal((await moved()).at(-1), mine.tabId);
    // 后台新开、切换、关闭标签页，以及真实点击打开的新标签页：用户看的始终是原来那个
    ok(await steps(b, bg.tabId, [{ cmd: 'newTab', target: `${SITE}/upload.html` }, { cmd: 'switchTab', target: 'form.html' }, { cmd: 'switchTab', target: 'upload.html' }, { cmd: 'closeTab' }], { engine: 'auto' }));
    assert.deepEqual(await moved(), []);
    await bg.eval(`document.querySelector('.menu').insertAdjacentHTML('beforebegin', '<a id="blank" target="_blank" href="${SITE}/upload.html?blank">新标签</a>')`);
    ok(await steps(b, bg.tabId, [{ cmd: 'click', target: '#blank' }, { cmd: 'wait', value: '600' }], { engine: 'cdp', human: false }));
    extra.push(...(await b.api('tabs')).filter((t) => t.url.includes('?blank')).map((t) => t.id));
    assert.equal(extra.length, 1, '真实点击应打开一个新标签页');
    assert.equal(await b.evalSW('chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([t]) => t.id)'), mine.tabId);
    await moved();
    // 等待人工：要用户操作，切过去；继续后不再切
    const run = steps(b, bg.tabId, [{ cmd: 'waitUser', value: '请处理' }]);
    await sleep(500);
    assert.deepEqual(await moved(), [bg.tabId]);
    await b.evalSW(`chrome.tabs.update(${mine.tabId}, { active: true })`);
    await b.evalSW("BB.api('resume', {}, { panel: true })");
    ok(await run);
    assert.deepEqual(await moved(), [mine.tabId]);
    // 设置里勾选后恢复成切到前台
    ok(await steps(b, bg.tabId, [{ cmd: 'click', target: '#covered' }], { foreground: true }));
    assert.deepEqual(await moved(), [bg.tabId]);
  } finally {
    await b.evalSW('chrome.tabs.onActivated.removeListener(__onAct)');
    for (const id of extra) await b.evalSW(`chrome.tabs.remove(${id})`).catch(() => {});
    for (const t of [bg, mine]) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('提示条判定：静默启动或窗口变矮不误报；确认是提示条（断开后视口恢复）才警告', async ({ b }) => {
  const t = await b.open(`${SITE}/form.html`);
  await sleep(900);
  // 用假的视口数据代替真实提示条（无界面浏览器里不会出现）：h(已过毫秒) 返回变化
  const play = async ({ native = null, shape }) => b.evalSW(`(async () => {
    const R = BB.Run; R.silentOk = null; R.infobarWarned = false;
    const base = { innerHeight: 813, innerW: 1280, outerW: 1280, outerH: 900, dpr: 1 };
    const t0 = Date.now(); const got = [];
    const run = new R({ flow: { steps: [] }, tabId: ${t.tabId}, deps: { emit: (e) => got.push(e.type), browserInfo: async () => ({ silent: ${JSON.stringify(native)} }) } });
    run.tabInfo = async () => ({ ...base, ...(${shape})(Date.now() - t0) });
    run.checkInfobar(base, true);
    await run.confirmInfobar();
    const r = { warned: got.includes('infobar'), silentOk: R.silentOk };
    R.silentOk = null; R.infobarWarned = false; await chrome.storage.session.remove('bbSilent');
    return r;
  })()`);
  const cases = await Promise.all([
    play({ native: true, shape: '() => ({ innerHeight: 757 })' }),
  ]);
  assert.deepEqual(cases[0], { warned: false, silentOk: true }, '已知静默启动：不警告');
  assert.deepEqual(await play({ shape: '() => ({ innerHeight: 733, outerH: 820 })' }), { warned: false, silentOk: null }, '窗口变矮：不警告，也不据此认定静默');
  assert.deepEqual(await play({ shape: '() => ({ innerHeight: 757 })' }), { warned: false, silentOk: false }, '断开后没有恢复（如打开了书签栏）：不警告');
  assert.deepEqual(await play({ shape: '(ms) => (ms < 2500 ? { innerHeight: 757 } : {})' }), { warned: true, silentOk: false }, '出现又消失：警告');
  assert.deepEqual(await play({ native: false, shape: '() => ({ innerHeight: 757 })' }), { warned: true, silentOk: false }, '已知没带静默参数：直接警告');
  assert.deepEqual(await play({ shape: '() => ({})' }), { warned: false, silentOk: true });
  // 真实运行中途缩小窗口（修复前会弹警告）
  const r = b.api('runSteps', { tabId: t.tabId, steps: [{ cmd: 'click', target: '#username' }, { cmd: 'wait', value: '1200' }], settings: { engine: 'cdp', human: false } });
  const { windowId, bounds } = await b.cdp.send('Browser.getWindowForTarget', { targetId: t.targetId });
  try {
    await sleep(250);
    await b.cdp.send('Browser.setWindowBounds', { windowId, bounds: { height: bounds.height - 80 } });
    ok(await r);
    await sleep(1500);
    assert.equal(await b.evalSW('!!BB.Run.infobarWarned'), false);
  } finally {
    await b.cdp.send('Browser.setWindowBounds', { windowId, bounds: { height: bounds.height } });
    await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('提示条警告（真实侧边栏）：没装本机服务时带去安装；命令对应当前浏览器；外部调用不能重启浏览器', async ({ b }) => {
  const p = await openSidePanel(b);
  try {
    await p.eval("localStorage.removeItem('bb.hideInfobarWarn')");
    await b.evalSW("chrome.storage.session.remove('bbBrowser')");
    assert.equal(await p.eval("document.querySelector('#infobarWarn').hidden"), true);
    const info = await b.api('browserInfo', { fresh: true });
    assert.equal(info.service, 'missing');
    assert.equal(info.silent, null);
    assert.match(info.command, /--silent-debugger-extension-api$/);
    await assert.rejects(b.api('restartBrowser'), /只能由用户/);
    await assert.rejects(b.api('restartBrowser', { agent: { id: 'user' } }), /只能由用户/);
    await p.eval("document.querySelector('[data-tab=settings]').click()");
    assert.match(await waitFor(p, "document.querySelector('#silentState').textContent"), /本机服务/);
  } finally { await p.close(); }
});

test('运行范围（真实侧边栏）：底栏选整个浏览器 / 指定网站，确认后依次运行并汇总；停止、失败互不影响；范围随流程保存', async ({ b }) => {
  for (const t of (await b.api('tabs')).filter((x) => /^http/.test(x.url))) await b.evalSW(`chrome.tabs.remove(${t.id})`);
  const a = await b.open(`${SITE}/form.html`);
  const c = await b.open(`${SITE}/upload.html`);
  const flow = await b.api('saveFlow', { flow: { name: '读标题', steps: [{ cmd: 'extract', target: 'tag:h1', value: 'h', opts: { timeout: 400 } }] } });
  const p = await openSidePanel(b);
  const choose = (v) => p.eval(`(() => { const s = document.querySelector('#tabSel'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const saved = async () => (await b.api('getFlow', { id: flow.id })).scope;
  try {
    await p.eval(`(() => { const s = document.querySelector('#flowSel'); s.value = ${JSON.stringify(flow.id)}; s.dispatchEvent(new Event('change')); })()`);
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '读标题'"));
    await p.eval("document.querySelector('#tabSel').dispatchEvent(new Event('focus'))");
    assert.ok(await waitFor(p, "!!document.querySelector('#tabSel option[value=\"@browser\"]')"));
    // 1) 整个浏览器：一个成功、一个没有 h1 失败
    await choose('@browser');
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#askDlg').open"), '先确认');
    assert.match(await p.eval("document.querySelector('#askMsg').textContent"), /2 个标签页[\s\S]*表单测试[\s\S]*上传测试|2 个标签页[\s\S]*上传测试[\s\S]*表单测试/);
    await realClick(b, p, '#askBtns button[value=ok]');
    assert.equal(await waitFor(p, "document.querySelector('#statusText').textContent.includes('运行成功') && document.querySelector('#statusText').textContent", 15000), '2 个标签页里有 1 个运行成功');
    assert.equal(await p.eval("document.querySelector('#btnRun').disabled"), false);
    assert.match(await p.eval("document.querySelector('#dataView').textContent"), /登录/);
    assert.deepEqual(await saved(), { type: 'browser' });
    // 2) 指定网站：输入路径，只剩一个
    await choose('@sites');
    assert.ok(await waitFor(p, "document.querySelector('#askDlg').open"));
    await p.eval("document.querySelector('#askInput').value = '127.0.0.1/form*'");
    await realClick(b, p, '#askBtns button[value=ok]');
    assert.ok(await waitFor(p, "document.querySelector('#tabSel').selectedOptions[0].textContent === '网站：127.0.0.1/form*'"));
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "document.querySelector('#askDlg').open"));
    await realClick(b, p, '#askBtns button[value=ok]');
    assert.ok(await waitFor(p, "document.querySelector('#statusText').textContent === '1 个标签页里有 1 个运行成功'", 15000));
    await sleep(800);
    assert.deepEqual(await saved(), { type: 'sites', sites: ['127.0.0.1/form*'] });
    // 3) 换成具体标签页：只跑那一个，流程保存的范围不变；改回「当前标签页」才去掉
    await choose(String(a.tabId));
    await realClick(b, p, '#btnRun');
    assert.ok(await waitFor(p, "/^完成/.test(document.querySelector('#statusText').textContent)", 8000), await p.eval("document.querySelector('#statusText').textContent"));
    assert.equal((await saved()).type, 'sites');
    await choose('');
    await sleep(1000);
    assert.equal(await saved(), undefined);
    // 4) 停止：后面的标签页不再运行
    const slow = { name: '慢', scope: { type: 'browser' }, steps: [{ cmd: 'wait', value: '5000' }] };
    const run = b.evalSW(`BB.api('run', { flow: ${JSON.stringify(slow)}, wait: true }, { panel: true })`);
    await sleep(700);
    await b.evalSW("BB.api('stop', {}, { panel: true })");
    const r = await run;
    assert.equal(r.status, 'stopped');
    assert.equal(r.results.length, 1);
  } finally {
    await p.close();
    await b.api('deleteFlow', { id: flow.id });
    for (const t of [a, c]) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('运行范围（MCP）：保存成独立流程并指出问题；按网站 / 整个浏览器 / 单个标签页运行；别的 AI 占着的跳过，跑完归还', async ({ b }) => {
  await ensureBridge(b);
  for (const t of (await b.api('tabs')).filter((x) => /^http/.test(x.url))) await b.evalSW(`chrome.tabs.remove(${t.id})`);
  const a = await b.open(`${SITE}/form.html`);
  const c = await b.open(`${SITE}/shadow.html`);
  const A = await mcpSession('claude-code');
  const B = await mcpSession('cursor');
  let id;
  try {
    const bad = (await A.tool('browser_save_flow', { flow: { name: '有问题', scope: { type: 'sites' }, steps: [{ cmd: 'click', target: 'ref:3' }] } })).json();
    assert.equal(bad.issues.length, 2, JSON.stringify(bad));
    await b.api('deleteFlow', { id: bad.id });
    const s = (await A.tool('browser_save_flow', { flow: { name: 'MCP 读标题', params: [{ name: 'tag', default: 'title' }], scope: { type: 'sites', sites: ['127.0.0.1/form*'] }, steps: [{ cmd: 'eval', target: 'v', value: 'return document.title' }] } })).json();
    id = s.id;
    assert.deepEqual(s.scope, { type: 'sites', sites: ['127.0.0.1/form*'] });
    let r = (await A.tool('browser_run_flow', { id })).json();
    assert.equal(r.ok, true);
    assert.deepEqual(r.results.map((x) => x.vars.v), ['表单测试'], '用流程自己的范围');
    r = (await A.tool('browser_run_flow', { id: 'MCP 读标题', scope: 'browser' })).json();
    assert.equal(r.total, 2);
    assert.equal(r.okCount, 2, JSON.stringify(r));
    assert.ok(!(await b.api('tabs')).some((t) => t.owner), '跑完不占着用户的标签页');
    const one = await A.tool('browser_run_flow', { id, tabId: c.tabId });
    assert.ok(!one.json().batch && one.json().vars.v, '指定 tabId 只在一个标签页运行');
    await A.tool('browser_release_tab');
    // Cursor 占着 a：Claude 的整个浏览器运行跳过它
    assert.equal((await B.tool('browser_run_steps', { tabId: a.tabId, steps: [{ cmd: 'click', target: '#username' }] })).isError, false);
    r = (await A.tool('browser_run_flow', { id, scope: 'browser' })).json();
    assert.equal(r.total, 1);
    assert.match(r.skipped[0].reason, /Cursor/);
    assert.equal((await A.tool('browser_run_flow', { id, scope: 'sites', sites: ['nothing.example'] })).isError, true);
  } finally {
    await A.end(); await B.end();
    if (id) await b.api('deleteFlow', { id });
    for (const t of [a, c]) await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }
});

test('录制条（真实侧边栏）：暂停、撤销、提取文字、等待出现；上传文件去掉多余点击；完成后选参数、试运行', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const p = await openSidePanel(b);
  const recN = (n) => waitFor(p, `document.querySelector('#recState').textContent.endsWith('· ${n}')`);
  const cmds = async (id) => (await b.api('getFlow', { id })).steps.map((s) => `${s.cmd} ${s.target}${s.value ? ' = ' + s.value : ''}`);
  const flowId = () => p.eval("document.querySelector('#flowSel').value");
  const file = join(tmpdir(), `bb-up-${Date.now()}.txt`);
  writeFileSync(file, 'x');
  const ids = [];
  try {
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, p, '#btnNew');
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '新流程' && document.querySelector('#flowSel').selectedOptions[0]?.textContent === '新流程 (0)'"));
    ids.push(await flowId());
    assert.equal(await p.eval("getComputedStyle(document.querySelector('#recPanel')).display"), 'none');
    await realClick(b, p, '#btnRec');
    assert.ok(await recN(1));
    await realClick(b, f, '#username');
    await b.cdp.send('Input.insertText', { text: 'carol' }, f.session);
    await realClick(b, f, 'input[name=agree]');
    assert.ok(await recN(3));
    // 暂停时的操作不录
    await realClick(b, p, '#recPause');
    assert.ok(await waitFor(p, "document.querySelector('#recState').textContent.startsWith('录制已暂停')"));
    await realClick(b, f, '#dbl');
    await realClick(b, p, '#recPause');
    assert.ok(await waitFor(p, "document.querySelector('#recState').textContent.startsWith('录制中')"));
    // 撤销
    await realClick(b, f, '#dbl');
    assert.ok(await recN(4));
    await realClick(b, p, '#recUndo');
    assert.ok(await recN(3));
    // 提取 / 等待：点选的元素不触发网页、也不录成点击
    await f.eval("document.querySelector('[type=submit]').addEventListener('click', () => { window.__hit = 1; })");
    await realClick(b, p, '[data-recpick=extract]');
    await sleep(300);
    await realClick(b, f, 'h1');
    assert.ok(await recN(4));
    await realClick(b, p, '[data-recpick=waitFor]');
    await sleep(300);
    await realClick(b, f, 'button[type=submit]');
    assert.ok(await recN(5));
    assert.equal(await f.eval('window.__hit'), undefined);
    await realClick(b, p, '#btnRec');
    assert.ok(await waitFor(p, "!document.querySelector('#recDone').hidden"));
    await sleep(300);
    const got = await cmds(ids[0]);
    assert.deepEqual([got[0], got[1], ...got.slice(3)], [`open ${SITE}/form.html`, 'type #username = carol', 'extract css:h1 = text1', 'waitFor @data-testid=submit = visible'], got.join('\n'));
    // 把输入的内容设为参数，试运行时先问
    assert.equal(await p.eval("document.querySelector('.recval input[type=text]').value"), 'username');
    await realClick(b, p, '.recval input[type=checkbox]');
    await sleep(900);
    let fl = await b.api('getFlow', { id: ids[0] });
    assert.equal(fl.steps[1].value, '${username}');
    assert.deepEqual(fl.params, [{ name: 'username', default: 'carol' }]);
    await realClick(b, p, '#recTry');
    assert.ok(await waitFor(p, "document.querySelector('#paramDlg').open"));
    await p.eval("document.querySelector('#param_0').value = 'dave'");
    await realClick(b, p, '#paramRun');
    assert.ok(await waitFor(p, "/^完成/.test(document.querySelector('#statusText').textContent)", 20000), await p.eval("document.querySelector('#statusText').textContent"));
    assert.equal(await f.eval("document.querySelector('#username').value"), 'dave');
    assert.match(await p.eval("document.querySelector('#dataView').textContent"), /登录/);
    // 取消勾选还原
    await realClick(b, p, '.recval input[type=checkbox]');
    await sleep(900);
    fl = await b.api('getFlow', { id: ids[0] });
    assert.equal(fl.steps[1].value, 'carol');
    assert.equal(fl.params, undefined);

    // 上传：网页按钮打开的隐藏文件框
    await b.cdp.send('Page.navigate', { url: `${SITE}/upload.html` }, f.session);
    assert.ok(await waitFor(f, "!!document.querySelector('#pick')"));
    await b.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, f.session);
    await realClick(b, p, '#btnNew');
    assert.ok(await waitFor(p, "!!document.querySelector('#stepList .empty') && document.querySelector('#flowSel').selectedOptions[0]?.textContent === '新流程 (0)'"));
    ids.push(await flowId());
    await realClick(b, p, '#btnRec');
    assert.ok(await recN(1));
    const chooser = b.cdp.waitEvent((m) => m.method === 'Page.fileChooserOpened');
    await realClick(b, f, '#pick');
    const { params: { backendNodeId } } = await chooser;
    assert.ok(await recN(2));
    await b.cdp.send('DOM.setFileInputFiles', { files: [file], backendNodeId }, f.session);
    assert.ok(await waitFor(f, "document.querySelector('#out').textContent.startsWith('已选')"));
    await sleep(300);
    // 用页面上的录制条停止（closed shadow-root 里，按位置点：右下角最后一个按钮）
    const { w, h } = await f.eval('({ w: innerWidth, h: innerHeight })');
    for (const type of ['mousePressed', 'mouseReleased']) await b.cdp.send('Input.dispatchMouseEvent', { type, x: w - 45, y: h - 33, button: 'left', clickCount: 1 }, f.session);
    assert.ok(await waitFor(p, "document.querySelector('#btnRec span').textContent === '录制'"), '页面上的「停止录制」应结束录制');
    await sleep(300);
    const up = await cmds(ids[1]);
    assert.equal(up.length, 2, up.join('\n'));
    assert.match(up[1], /^upload .*(real|doc).* = \$\{file\}$/);
    assert.deepEqual((await b.api('getFlow', { id: ids[1] })).params.map((x) => x.name), ['file']);
    await b.cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, f.session);
    const r = ok(await b.api('run', { flowId: ids[1], tabId: f.tabId, vars: { file }, wait: true }));
    assert.ok(r.ok);
    assert.match(await f.eval("document.querySelector('#out').textContent"), /已选：bb-up-/);
  } finally {
    await p.close();
    for (const id of ids) await b.api('deleteFlow', { id });
    rmSync(file, { force: true });
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

test('录制中关掉侧边栏（真实侧边栏）：重新打开接着录；面板关着时在页面上停止，步骤也已存进流程', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  let p = await openSidePanel(b);
  let id;
  try {
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, p, '#btnNew');
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '新流程' && document.querySelector('#flowSel').selectedOptions[0]?.textContent === '新流程 (0)'"));
    id = await p.eval("document.querySelector('#flowSel').value");
    await realClick(b, p, '#btnRec');
    assert.ok(await waitFor(p, "document.querySelectorAll('#stepList > .step').length === 1"));
    await p.close();
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, f, '#dbl');
    p = await openSidePanel(b);
    assert.ok(await waitFor(p, "document.querySelector('#recState').textContent === '录制中 · 2' && document.querySelectorAll('#stepList > .step').length === 2"), await p.eval("document.querySelector('#recState').textContent"));
    await p.close();
    p = null;
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, f, '#covered');
    await sleep(200);
    await b.api('recStop');
    assert.deepEqual((await b.api('getFlow', { id })).steps.map((s) => s.cmd), ['open', 'click', 'click']);
  } finally {
    await p?.close();
    if (id) await b.api('deleteFlow', { id });
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

test('快速添加（真实侧边栏）：点「输入文字」到页面上点选；按 Esc 不留空步骤；重复自动配好结束', async ({ b }) => {
  const f = await b.open(`${SITE}/form.html`);
  await sleep(900);
  const p = await openSidePanel(b);
  let id;
  const list = () => p.eval("[...document.querySelectorAll('#stepList > .step')].map((r) => r.querySelector('.cmd').value + ' ' + (r.querySelector('.target')?.value || '') + '|' + (r.querySelector('.value')?.value || ''))");
  try {
    await b.evalSW(`chrome.tabs.update(${f.tabId}, { active: true })`);
    await realClick(b, p, '#btnNew');
    assert.ok(await waitFor(p, "document.querySelector('#flowName').value === '新流程' && document.querySelector('#flowSel').selectedOptions[0]?.textContent === '新流程 (0)'"));
    id = await p.eval("document.querySelector('#flowSel').value");
    await realClick(b, p, '[data-q=open]');
    assert.ok(await waitFor(p, "document.querySelectorAll('#stepList > .step').length === 1"));
    await realClick(b, p, '[data-q=type]');
    await sleep(400);
    await realClick(b, f, '#username');
    assert.ok(await waitFor(p, "document.activeElement?.classList.contains('value')"), '选好元素后光标在内容框');
    await b.cdp.send('Input.insertText', { text: 'erin' }, p.session);
    await realClick(b, p, '[data-q=extract]');
    await sleep(400);
    await b.cdp.send('Page.bringToFront', {}, f.session);
    await b.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, f.session);
    assert.ok(await waitFor(p, "document.querySelectorAll('#stepList > .step').length === 2"), (await list()).join('\n'));
    await realClick(b, p, '[data-q=repeat]');
    assert.deepEqual(await list(), [`open ${SITE}/form.html|`, 'type #username|erin', 'repeat |3', 'end |']);
    await sleep(900);
    assert.equal((await b.api('getFlow', { id })).steps.length, 4);
    await f.eval("document.body.insertAdjacentHTML('afterbegin', '<input type=file id=attachment>')");
    await realClick(b, p, '[data-q=upload]');
    await sleep(400);
    await realClick(b, f, '#attachment');
    assert.ok(await waitFor(p, "[...document.querySelectorAll('.step')].some(row => row.querySelector('.cmd').value === 'upload' && row.querySelector('.target').value === '#attachment')"));
    await realClick(b, p, '[data-q=click]');
    await sleep(400);
    await realClick(b, f, '#attachment');
    assert.ok(await waitFor(p, "[...document.querySelectorAll('.step .cmd')].filter(s => s.value === 'upload').length === 2"), '拾取文件框应自动生成 upload 步骤');
  } finally {
    await p.close();
    if (id) await b.api('deleteFlow', { id });
    await b.cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
  }
});

// ---------- 运行 ----------
let stopping = false;
const bridge = await (async () => {
  const { spawn } = await import('node:child_process');
  const proc = spawn(BRIDGE_BIN, ['serve', '--port', String(BRIDGE_PORT), '--token', BRIDGE_TOKEN, '--cdp', String(CDP_PORT)], { stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((r) => proc.stderr.once('data', r));
  let tail = '';
  proc.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });
  proc.on('exit', (code, sig) => { if (!stopping) console.error(`\n[bridge 意外退出] code=${code} signal=${sig}\n${tail}`); });
  return proc;
})();
const site = await startSite();
const llm = await startMockLLM();
const b = await launch({ extPath: EXT, headless: !process.env.HEADFUL, extraArgs: [`--remote-debugging-port=${CDP_PORT}`] });
console.log(`Chrome 已启动，扩展 ID：${b.extId}\n`);
let res;
try {
  if (process.env.BB_TEST_LANG) await b.api('saveSettings', { settings: { lang: process.env.BB_TEST_LANG } });
  res = await run({ b, llm });
} finally {
  await b.close();
  site.close();
  llm.close();
  stopping = true;
  bridge.kill();
  rmSync(BB_HOME, { recursive: true, force: true });
}
process.exit(res.fail ? 1 : 0);

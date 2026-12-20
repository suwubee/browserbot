#!/usr/bin/env node
// 生成教程截图：在隔离的 Chrome 里操作真实的插件界面和示例商店（tests/site/shop.html），再排版成 docs/images/*.png。
//   node tools/make-screenshots.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from '../tests/lib/harness.mjs';
import { startSite } from '../tests/serve.mjs';

const OUT = fileURLToPath(new URL('../docs/images/', import.meta.url));
const SITE = 'http://northwind.example'; // 映射到本机测试站点，不访问外网
const H = 800, PAGE = 880, PANEL = 420;
mkdirSync(OUT, { recursive: true });
const site = await startSite();

async function until(fn, what, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const v = await fn().catch(() => null); if (v) return v; }
  throw new Error('等待超时：' + what);
}

async function shoot(lang) {
  const zh = lang === 'zh-CN';
  const b = await launch({ extPath: fileURLToPath(new URL('../extension', import.meta.url)), extraArgs: ['--host-resolver-rules=MAP northwind.example 127.0.0.1:17380'] });
  const size = (s, width, height = H) => b.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, s);
  const grab = async (s) => 'data:image/png;base64,' + (await b.cdp.send('Page.captureScreenshot', { format: 'png' }, s)).data;
  const shopUrl = `${SITE}/shop.html${zh ? '?lang=zh' : ''}`;
  try {
    await b.api('saveSettings', { settings: { lang, human: false } });
    const shop = await b.open(shopUrl);
    await size(shop.session, PAGE);
    const front = () => b.evalSW(`chrome.tabs.update(${shop.tabId}, { active: true })`);
    // 打开真实的侧边栏
    const opener = await b.open(`chrome-extension://${b.extId}/ui/devapi.html`);
    await b.cdp.send('Runtime.evaluate', { expression: 'chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id }))', awaitPromise: true, userGesture: true }, opener.session);
    const t = await until(async () => (await b.cdp.send('Target.getTargets')).targetInfos.find((x) => x.url.endsWith('/ui/panel.html')), '侧边栏');
    await b.cdp.send('Target.closeTarget', { targetId: opener.targetId });
    const { sessionId: ps } = await b.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    await size(ps, PANEL);
    const ev = (e) => b.evalIn(ps, e);
    const see = (e, what) => until(() => ev(e), what);
    const click = async (s, sel) => {
      const { x, y } = await b.evalIn(s, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await b.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, s);
    };
    await see("!!document.querySelector('#flowSel option')", '面板');

    // 1) 录制中
    await front();
    await click(ps, '#btnNew');
    await see("document.querySelector('#flowSel').selectedOptions[0]?.textContent.endsWith('(0)')", '新流程');
    await ev(`(() => { const n = document.querySelector('#flowName'); n.value = ${JSON.stringify(zh ? '查商品价格' : 'Check a product price')}; n.dispatchEvent(new Event('input', { bubbles: true })); n.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await click(ps, '#btnRec');
    const steps = (n) => see(`document.querySelectorAll('#stepList > .step').length >= ${n}`, `第 ${n} 步`);
    await steps(1);
    await click(shop.session, '#keyword');
    await b.cdp.send('Input.insertText', { text: zh ? '帐篷' : 'tent' }, shop.session);
    await click(shop.session, '#go');
    await steps(3);
    await click(ps, '[data-recpick=extract]');
    await sleep(300);
    await click(shop.session, '.price');
    await steps(4);
    await sleep(300);
    const recording = [await grab(shop.session), await grab(ps)];

    // 2) 录完：把输入的内容变成参数
    await click(ps, '#btnRec');
    await see("!document.querySelector('#recDone').hidden", '录制完成');
    await click(ps, '.recval input[type=checkbox]');
    await sleep(4000); // 等提示消失
    const done = [await grab(shop.session), await grab(ps)];

    // 3) 抓取商品列表并运行完
    const scrape = [
      { cmd: 'waitFor', target: '.card', value: 'visible' },
      { cmd: 'scrape', target: '.card', value: 'products', opts: { fields: { name: '.name', price: '.price', rating: '.rate' } } },
      { cmd: 'appendData', target: zh ? '价格记录' : 'price-history', value: '={count: len(products)}' },
      { cmd: 'log', value: zh ? '共 ${len(products)} 件商品' : '${len(products)} products' }];
    const flow = await b.api('saveFlow', { flow: { name: zh ? '抓取商品和价格' : 'Collect products and prices', steps: [{ cmd: 'open', target: shopUrl }, ...scrape] } });
    const flow2 = await b.api('saveFlow', { flow: { name: zh ? '抓取打开的列表页' : 'Collect open list pages', steps: scrape } });
    await ev('location.reload()').catch(() => {}); // 经接口新建的流程：重新加载面板后出现在列表里
    await sleep(800);
    await see(`!!document.querySelector('#flowSel option[value="${flow.id}"]')`, '流程列表');
    const choose = async (f, n) => {
      await ev(`(() => { const s = document.querySelector('#flowSel'); s.value = '${f.id}'; s.dispatchEvent(new Event('change')); })()`);
      await see(`document.querySelectorAll('#stepList > .step').length === ${n}`, '流程步骤');
    };
    await choose(flow, 5);
    await front();
    await click(ps, '#btnRun');
    await until(async () => { const s = await ev("document.querySelector('#runSummary').textContent"); return /\ds$/.test(s); }, '运行结束', 20000);
    await sleep(4500); // 等提示消失
    const run = [await grab(shop.session), await grab(ps)];

    // 4) 整个浏览器：运行前确认
    await choose(flow2, 4);
    const more = [await b.open(`${SITE}/shop.html?${zh ? 'lang=zh&' : ''}page=2`), await b.open(`${SITE}/shop.html?${zh ? 'lang=zh&' : ''}page=3`)];
    await front();
    await ev("document.querySelector('#tabSel').dispatchEvent(new Event('focus'))");
    await see("!!document.querySelector('#tabSel option[value=\"@browser\"]')", '范围');
    await ev("(() => { const s = document.querySelector('#tabSel'); s.value = '@browser'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await click(ps, '#btnRun');
    await see("document.querySelector('#askDlg').open", '确认框');
    await sleep(400);
    const scope = [await grab(shop.session), await grab(ps)];

    // 排版：把网页和侧边栏拼进一个窗口
    const c = await b.open('about:blank');
    const W = 1440, TH = 1010;
    await size(c.session, W, TH);
    const shots = {
      record: [recording, zh ? '录一遍，就能重放' : 'Do it once, replay it any time', zh ? '录制时可以暂停、撤销，直接在网页上点选要提取的文字' : 'Pause, undo a step, or pick text to extract while you record'],
      params: [done, zh ? '每次要改的内容，变成参数' : 'Turn what changes into parameters', zh ? '录完勾选一下，运行前会先问你' : 'Tick a value after recording and BrowserBot asks for it before each run'],
      run: [run, zh ? '把网页变成表格数据' : 'Turn pages into data', zh ? '抓取列表，导出 CSV 或 JSON，也可以定时运行' : 'Scrape lists, export CSV or JSON, or run on a schedule'],
      scope: [scope, zh ? '一个标签页，或整个浏览器' : 'One tab, or the whole browser', zh ? '先列出标签页让你确认，再依次运行' : 'See the tabs first, then run them one after another'],
    };
    for (const [name, [[page, panel], h, sub]] of Object.entries(shots)) {
      const html = `<style>*{box-sizing:border-box}body{margin:0;width:${W}px;height:${TH}px;overflow:hidden;background:#e7eef0;font-family:-apple-system,"PingFang SC",sans-serif;color:#14252b}
        .t{height:142px;padding:34px 70px 0}h1{font-size:37px;line-height:1.15;margin:0 0 8px;letter-spacing:-.5px}p{font-size:19px;margin:0;color:#48606a}
        .w{margin:0 70px;width:1300px;height:${H + 44}px;border-radius:14px;overflow:hidden;background:#fff;box-shadow:0 0 0 1px #0002,0 24px 60px #14252b38}
        .b{height:44px;background:#f1f3f4;border-bottom:1px solid #d9dfe2;display:flex;align-items:center;gap:8px;padding:0 18px}.b i{width:12px;height:12px;border-radius:50%;background:#c3ccd0}.b span{margin-left:16px;background:#fff;border-radius:8px;padding:4px 16px;font-size:13px;color:#5a6b73;width:420px}
        .c{display:flex}.c img{display:block;height:${H}px}.c img+img{border-left:1px solid #d9dfe2}</style>
        <div class="t"><h1>${h}</h1><p>${sub}</p></div><div class="w"><div class="b"><i></i><i></i><i></i><span>northwind.example/shop.html</span></div><div class="c"><img src="${page}" width="${PAGE}"><img src="${panel}" width="${PANEL}"></div></div>`;
      await c.eval(`document.documentElement.innerHTML = ${JSON.stringify(html)}; Promise.all([...document.images].map((i) => i.decode()))`);
      const file = `${name}${zh ? '.zh' : ''}.png`;
      writeFileSync(OUT + file, Buffer.from((await grab(c.session)).split(',')[1], 'base64'));
      console.log(file);
    }
  } finally { await b.close(); }
}

try { await shoot('en'); await shoot('zh-CN'); } finally { site.close(); }
process.exit();

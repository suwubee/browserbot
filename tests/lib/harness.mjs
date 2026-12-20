// 端到端测试工具：以 --remote-debugging-pipe 启动隔离配置的 Chrome，加载未打包扩展，
// 通过 CDP 调用扩展 Service Worker 中的 BB.api，并在页面主环境中断言结果。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export class CDP {
  constructor(proc) {
    this.proc = proc;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    let buf = '';
    proc.stdio[4].on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, method } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
          else resolve(msg.result);
        } else if (msg.method) {
          for (const l of this.listeners) l(msg);
        }
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  waitEvent(pred, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { off(); reject(new Error('等待 CDP 事件超时')); }, timeout);
      const off = this.on((m) => { if (pred(m)) { clearTimeout(t); off(); resolve(m); } });
    });
  }
}

export async function launch({ extPath, headless = true, userDataDir, extraArgs = [] } = {}) {
  const udd = userDataDir || mkdtempSync(join(tmpdir(), 'bb-chrome-'));
  // 下载目录放进临时配置里，测试不会往用户的「下载」文件夹写文件
  const downloadDir = join(udd, 'downloads');
  if (!userDataDir) {
    mkdirSync(join(udd, 'Default'), { recursive: true });
    writeFileSync(join(udd, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false, directory_upgrade: true } }));
  }
  const args = [
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${udd}`,
    '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
    '--window-size=1280,900', '--lang=zh-CN',
  ];
  if (headless) args.push('--headless=new');
  args.push(...extraArgs, 'about:blank');
  const proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
  const cdp = new CDP(proc);
  const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: extPath });
  const browser = new Browser(cdp, proc, extId, udd, !userDataDir);
  browser.downloadDir = downloadDir;
  await browser.attachSW();
  return browser;
}

export class Browser {
  constructor(cdp, proc, extId, udd, tmp) {
    Object.assign(this, { cdp, proc, extId, udd, tmp });
  }

  async attachSW() {
    const url = `chrome-extension://${this.extId}/background.js`;
    for (let i = 0; i < 50; i++) {
      const { targetInfos } = await this.cdp.send('Target.getTargets');
      const t = targetInfos.find((x) => x.type === 'service_worker' && x.url === url);
      if (t) {
        const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
        this.sw = sessionId;
        // 等待模块初始化完成
        for (let j = 0; j < 50; j++) {
          if (await this.evalSW('typeof self.BB === "object"').catch(() => false)) return;
          await sleep(100);
        }
      }
      await sleep(100);
    }
    throw new Error('找不到扩展 Service Worker');
  }

  async evalIn(sessionId, expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  evalSW(expr) { return this.evalIn(this.sw, expr); }

  api(method, params = {}) {
    return this.evalSW(`BB.api(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
  }

  // 新开标签页，返回 { tabId, session(页面主环境), targetId }
  async open(url) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await this.cdp.send('Page.enable', {}, sessionId);
    for (let i = 0; i < 100; i++) {
      const st = await this.evalIn(sessionId, 'document.readyState').catch(() => '');
      if (st === 'complete') break;
      await sleep(100);
    }
    const tabId = await this.evalSW(`chrome.debugger.getTargets().then(ts => ts.find(t => t.id === ${JSON.stringify(targetId)})?.tabId)`);
    await this.evalSW(`chrome.tabs.update(${tabId}, { active: true })`);
    return { tabId, session: sessionId, targetId, eval: (e) => this.evalIn(sessionId, e) };
  }

  async close() {
    try { await this.cdp.send('Browser.close'); } catch { /* 已退出 */ }
    await sleep(300);
    this.proc.kill('SIGKILL');
    if (this.tmp) rmSync(this.udd, { recursive: true, force: true });
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 极简测试运行器
export function suite() {
  const tests = [];
  const only = process.env.ONLY;
  return {
    test: (name, fn) => tests.push({ name, fn }),
    async run(ctx) {
      let pass = 0, fail = 0;
      const failures = [];
      for (const t of tests) {
        if (only && !only.split('|').some((k) => t.name.includes(k))) continue;
        const t0 = Date.now();
        try {
          await t.fn(ctx);
          pass++;
          console.log(`  ✔ ${t.name} (${Date.now() - t0}ms)`);
        } catch (e) {
          fail++;
          failures.push(t.name);
          console.log(`  ✘ ${t.name} (${Date.now() - t0}ms)\n      ${String(e.stack || e).split('\n').slice(0, 14).join('\n      ')}`);
        }
      }
      console.log(`\n${pass} passed, ${fail} failed`);
      return { pass, fail, failures };
    },
  };
}

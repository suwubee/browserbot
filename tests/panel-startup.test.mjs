// 需要支持 --load-extension 的 Chromium。用同一个临时配置真正重启，
// 验证从磁盘恢复的 MV3 worker。每次重新调用 Extensions.loadUnpacked 会掩盖这个故障。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WSCDP } from './lib/attach.mjs';
import { sleep } from './lib/harness.mjs';

const chrome = process.env.CHROMIUM_PATH;
assert.ok(chrome, 'Set CHROMIUM_PATH to a Chromium executable with --load-extension support');
const root = mkdtempSync(join(tmpdir(), 'bb-startup-'));
const profile = join(root, 'profile'), ext = join(root, 'extension');
const portFile = join(profile, 'DevToolsActivePort');
let extId, count;

async function until(fn, label) {
  for (let i = 0; i < 120; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error('Timeout waiting for ' + label);
}

async function launch(restart) {
  rmSync(portFile, { force: true });
  const proc = spawn(chrome, [
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--headless=new',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
    '--load-extension=' + ext, '--disable-extensions-except=' + ext,
    ...(restart ? ['--silent-debugger-extension-api', '--restore-last-session'] : ['about:blank']),
  ], { stdio: 'ignore', windowsHide: true, env: { ...process.env, BROWSERBOT_HOME: join(root, 'home') } });
  let error, ws, cdp;
  proc.on('error', (e) => { error = e; });
  try {
    const url = await until(() => {
      if (error) throw error;
      try {
        const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
        return port && path && 'ws://127.0.0.1:' + Number(port) + path;
      } catch { return null; }
    }, 'isolated Chromium');
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = new WSCDP(ws);
    const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
    if (!extId) {
      const sw = await until(async () => (await targets()).find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js')), 'extension worker');
      extId = new URL(sw.url).hostname;
    }
    const page = 'chrome-extension://' + extId + '/ui/panel.html?mode=tab';
    const target = restart ? await until(async () => (await targets()).find((t) => t.url === page), 'restored panel') : await cdp.send('Target.createTarget', { url: page });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      return r.result?.value;
    };
    const flows = await until(() => ev("document.querySelector('#backgroundWait')?.hidden && document.querySelector('#flowName').value && document.querySelector('#flowSel').options.length"), 'panel and flows');
    if (!restart) {
      count = flows;
      assert.ok(count >= 3);
      await ev("document.querySelector('#btnNew').click()");
      await until(() => ev("document.querySelector('#flowSel').options.length === " + (count + 1)), 'new flow');
      await ev("document.querySelector('#flowName').value = 'Restart test'; document.querySelector('#flowName').dispatchEvent(new Event('input'))");
      await until(() => ev("chrome.storage.local.get('flow:' + localStorage.getItem('bb.lastFlow')).then(o => Object.values(o)[0]?.name === 'Restart test')"), 'saved flow');
    } else {
      assert.equal(flows, count + 1);
      assert.equal(await ev("document.querySelector('#flowName').value"), 'Restart test');
      assert.ok((await targets()).some((t) => t.type === 'service_worker' && t.url === 'chrome-extension://' + extId + '/background.js'));
    }
  } finally {
    if (cdp) await Promise.race([cdp.send('Browser.close'), sleep(500)]).catch(() => {});
    ws?.close();
    if (proc.pid) {
      for (let i = 0; i < 50 && proc.exitCode === null; i++) await sleep(100);
      if (proc.exitCode === null) proc.kill();
    }
  }
}

try {
  cpSync(fileURLToPath(new URL('../extension', import.meta.url)), ext, { recursive: true });
  mkdirSync(join(profile, 'Default'), { recursive: true });
  writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
  await launch(false);
  await launch(true);
  await launch(true);
  console.log('Fresh installation and two silent restarts passed');
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

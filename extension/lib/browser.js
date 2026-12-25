// 插件装在哪个浏览器里、它是怎么启动的：用来给出对应的静默启动命令，以及一键重启。
// 名称先看浏览器自报的 brands；本机服务能看到启动它的程序路径和参数，以它为准（Vivaldi 等不在 brands 里说明自己）。
const HOST = 'com.browserbot.bridge';
export const SILENT_FLAG = '--silent-debugger-extension-api';

// app：macOS 应用名；win：Windows 注册的程序名（start 能直接找到）；linux：命令名
const BROWSERS = {
  edge: { name: 'Microsoft Edge', app: 'Microsoft Edge', win: 'msedge', linux: 'microsoft-edge', re: /msedge|microsoft[ -]edge/i },
  brave: { name: 'Brave', app: 'Brave Browser', win: 'brave', linux: 'brave-browser', re: /brave/i },
  vivaldi: { name: 'Vivaldi', app: 'Vivaldi', win: 'vivaldi', linux: 'vivaldi', re: /vivaldi/i },
  opera: { name: 'Opera', app: 'Opera', win: 'opera', linux: 'opera', re: /opera/i },
  chromium: { name: 'Chromium', app: 'Chromium', win: '', linux: 'chromium', re: /chromium/i },
  chrome: { name: 'Google Chrome', app: 'Google Chrome', win: 'chrome', linux: 'google-chrome', re: /chrome/i },
};

export function detectBrowser({ path = '', brands = [], platform = '' } = {}) {
  const base = path.split(/[\\/]/).pop();
  const names = brands.map((b) => b.brand);
  const key = (base && Object.keys(BROWSERS).find((k) => BROWSERS[k].re.test(base)))
    || ['edge', 'brave', 'vivaldi', 'opera', 'chrome'].find((k) => names.some((n) => BROWSERS[k].re.test(n)))
    || (names.includes('Chromium') ? 'chromium' : 'chrome');
  const p = platform.toLowerCase();
  return { key, name: BROWSERS[key].name, os: p.includes('mac') ? 'mac' : p.includes('win') ? 'win' : 'linux', path };
}

// 手动重新打开用的命令。Windows 的写法在「命令提示符」「PowerShell」和 Win+R 里都能用
export function silentCommand({ key, os, path = '' }) {
  const b = BROWSERS[key] || BROWSERS.chrome;
  if (os === 'mac') {
    const app = path.match(/([^/]+)\.app\/Contents\/MacOS\//)?.[1] || b.app;
    return `open -a "${app}" --args ${SILENT_FLAG}`;
  }
  if (os === 'win') return b.win ? `cmd /c start ${b.win} ${SILENT_FLAG}` : `cmd /c start "" "${path || 'chromium'}" ${SILENT_FLAG}`;
  return `${b.linux} ${SILENT_FLAG}`;
}

const here = (path) => {
  const ua = globalThis.navigator?.userAgentData;
  return detectBrowser({ path, brands: ua?.brands || [], platform: ua?.platform || globalThis.navigator?.platform || '' });
};

async function native(type, extra) {
  return chrome.runtime.sendNativeMessage(HOST, { type, ...extra });
}

// service：ready（可以一键重启）/ old（本机服务太旧，不认识这个请求）/ missing（没装）。silent：null 表示不知道
let cached = null;
export async function browserInfo({ fresh = false } = {}) {
  if (!fresh) {
    cached ||= (await chrome.storage.session.get('bbBrowser').catch(() => ({}))).bbBrowser || null;
    if (cached && (cached.service === 'ready' || Date.now() - cached.at < 60000)) return cached;
  }
  let service = 'missing';
  let b = null;
  try {
    const r = await native('browser');
    b = r?.browser || null;
    service = r?.type === 'browser' ? (b ? 'ready' : 'missing') : 'old'; // 旧版服务把它当成普通的连接请求
  } catch { /* 没安装，或是为别的插件 ID 安装的 */ }
  const me = here(b?.path || '');
  cached = { ...me, command: silentCommand(me), service, silent: b ? !!b.silent : null, at: Date.now() };
  await chrome.storage.session.set({ bbBrowser: cached }).catch(() => {});
  return cached;
}

// ---------- 一键重启 ----------
// 浏览器自己会恢复上次的窗口；这里另存一份标签页列表，重新打开后核对，少了的补上
const PLAN = 'restartPlan';
const restorable = (u) => /^(https?|file|chrome-extension|chrome|edge|brave):/i.test(u || '') && !/^(chrome|edge|brave):\/\/(newtab|new-tab-page|restart|quit)/i.test(u);
const urlOf = (t) => t.url || t.pendingUrl || '';
const same = (u) => u.replace(/[?#].*$/, '');

export async function savePlan() {
  const wins = (await chrome.windows.getAll({ populate: true })).filter((w) => w.type === 'normal' && !w.incognito);
  const plan = { at: Date.now(), windows: wins.map((w) => w.tabs.filter((t) => restorable(urlOf(t))).map((t) => ({ url: urlOf(t), pinned: t.pinned }))).filter((l) => l.length) };
  // session 里的标记只活在这次浏览器运行期间：后台脚本被唤醒时据此分辨「后台刚重启」和「浏览器已经重启」
  await chrome.storage.session.set({ bbRestarting: true });
  await chrome.storage.local.set({ [PLAN]: plan });
}

export async function requestRestart() {
  await savePlan();
  try {
    const r = await native('restart');
    if (r?.type !== 'restart' || !r.ok) throw new Error(r?.error || 'old service');
  } catch (e) {
    await cancelRestart();
    throw e;
  }
}

export async function cancelRestart() {
  await chrome.storage.local.remove(PLAN);
  await chrome.storage.session.remove('bbRestarting').catch(() => {});
}

// 缺的标签页：按窗口返回 [{ tabs, near }]，near 是原来同一个窗口里、现在还在的某个网址（补进它所在的窗口）
export function missingTabs(plan, current) {
  const total = plan.windows.reduce((n, w) => n + w.length, 0);
  if (current.length >= total) return [];
  const left = new Map();
  for (const u of current) left.set(same(u), (left.get(same(u)) || 0) + 1);
  const out = [];
  for (const w of plan.windows) {
    const tabs = [];
    let near = null;
    for (const t of w) {
      const n = left.get(same(t.url)) || 0;
      if (n > 0) { left.set(same(t.url), n - 1); near ||= same(t.url); } else tabs.push(t);
    }
    if (tabs.length) out.push({ tabs, near });
  }
  return out;
}

// 后台启动时调用：浏览器是被一键重启的，就核对标签页。返回 { silent, tabs, added }；不是则返回 null
export async function finishRestart() {
  const plan = (await chrome.storage.local.get(PLAN))[PLAN];
  if (!plan || (await chrome.storage.session.get('bbRestarting')).bbRestarting) return null;
  await chrome.storage.local.remove(PLAN);
  if (Date.now() - plan.at > 10 * 60000) return null;
  const open = async () => (await chrome.tabs.query({})).filter((t) => restorable(urlOf(t)));
  // 等浏览器自己恢复完：连续 2 秒数量没变
  let tabs = await open();
  for (let i = 0, calm = 0; i < 40 && calm < 4; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = await open();
    calm = now.length === tabs.length ? calm + 1 : 0;
    tabs = now;
  }
  let added = 0;
  for (const w of missingTabs(plan, tabs.map(urlOf))) {
    let windowId = w.near && tabs.find((t) => same(urlOf(t)) === w.near)?.windowId;
    for (const t of w.tabs) {
      try {
        if (windowId) await chrome.tabs.create({ windowId, url: t.url, pinned: t.pinned, active: false });
        else windowId = (await chrome.windows.create({ url: t.url, focused: false })).id;
        added++;
      } catch { /* 有的网址不让插件打开 */ }
    }
  }
  const info = await browserInfo({ fresh: true });
  return { silent: info.silent, name: info.name, tabs: plan.windows.reduce((n, w) => n + w.length, 0), added };
}

// ---------- 桌面图标 ----------
// 由本机服务在桌面生成；text 是图标名字和双击后提示框里的文字（按当前语言）。返回 { file }；服务太旧、不认识这个请求时 { old: true }
export async function makeShortcut(text) {
  const r = await native('shortcut', { text });
  if (r?.type !== 'shortcut') return { old: true };
  if (!r.ok) throw new Error(r.error);
  return { file: r.file };
}

// ---------- 截图 ----------
// 截可见区域要求标签页在前台：在后台就切过去截，截完切回用户原来看的（stay 时留在这里；用户中途自己换了也不动）
export async function captureTab(tabId, { stay = false } = {}) {
  const t = await chrome.tabs.get(tabId);
  if (t.active) return chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' });
  const [prev] = await chrome.tabs.query({ active: true, windowId: t.windowId });
  await chrome.tabs.update(tabId, { active: true });
  try {
    return await chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' });
  } finally {
    if (!stay && prev && (await chrome.tabs.get(tabId).catch(() => null))?.active) await chrome.tabs.update(prev.id, { active: true }).catch(() => {});
  }
}

// ---------- 关闭和换网址 ----------
// 页面可以在离开前问「要离开吗」：对话框会把标签页带到用户面前，并一直卡住关闭和跳转。
// 要关掉或换掉 AI 自己开的标签页时，先让页面的这个确认不起作用（后注册的监听器拦不住先注册的，所以改事件本身）
const within = (p, ms) => Promise.race([Promise.resolve(p).catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
export const allowLeave = (tabId) => within(chrome.scripting.executeScript({
  target: { tabId, allFrames: true }, world: 'MAIN', injectImmediately: true,
  func: () => {
    window.onbeforeunload = null;
    const p = BeforeUnloadEvent.prototype;
    Object.defineProperty(p, 'preventDefault', { value() {}, configurable: true });
    Object.defineProperty(p, 'returnValue', { get: () => '', set() {}, configurable: true });
  },
}), 2000);

// 返回是否真的关掉了
export async function closeQuietly(tabId) {
  await allowLeave(tabId);
  await within(chrome.tabs.remove(tabId), 3000);
  return !(await chrome.tabs.get(tabId).catch(() => null));
}

// ---------- 调试提示条 ----------
// 窗口大小、页面宽度和缩放都没变
export const sameWindow = (a, b) => a.outerW === b.outerW && a.outerH === b.outerH && a.innerW === b.innerW && a.dpr === b.dpr;
// 视口矮了一条提示条的高度（实测 56px；字体大或文字折行时更高）时返回矮了多少，否则返回 0
export function barShrink(before, now) {
  const d = before.innerHeight - now.innerHeight;
  return sameWindow(before, now) && d >= 30 && d <= 120 ? d : 0;
}

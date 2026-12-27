// 只查询这个仓库的正式发布。缓存版本和安装包名称，下载时重新构造并核对地址。
const REPO = 'https://github.com/suwubee/browserbot';
const LATEST = 'https://api.github.com/repos/suwubee/browserbot/releases/latest';
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const HOUR = 3600_000;
export const DEFAULT_MODE = 'notify';

export function versionLess(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

function packageFor(version, os) {
  if (!VERSION.test(version) || !['win', 'mac', 'linux'].includes(os)) return null;
  const file = `browserbot-extension-${version}-${os}.zip`;
  return { file, url: `${REPO}/releases/download/v${version}/${file}` };
}

export function parseRelease(release, os) {
  const tag = release?.tag_name;
  if (release?.draft !== false || release.prerelease !== false || typeof tag !== 'string' || !tag.startsWith('v') || !VERSION.test(tag.slice(1))) {
    throw new Error('Invalid release');
  }
  const version = tag.slice(1);
  const pkg = packageFor(version, os);
  const found = pkg && release.assets?.some((a) => a.name === pkg.file && a.state === 'uploaded' && a.size > 0 && a.browser_download_url === pkg.url);
  return { version, file: found ? pkg.file : null };
}

export const isNew = (state) => VERSION.test(state?.version) && versionLess(chrome.runtime.getManifest().version, state.version);

let checking, downloading;
export function checkUpdates(manual = false) {
  // 一个浏览器里可能同时打开侧栏、编辑器，或者正好遇到定时检测。
  checking ??= check(manual).finally(() => { checking = null; });
  return checking;
}

async function check(manual) {
  const { updateMode = DEFAULT_MODE, updateState: prev = {} } = await chrome.storage.local.get(['updateMode', 'updateState']);
  if (!manual && updateMode === 'off') return;
  const age = Date.now() - prev.at;
  let state = prev;
  if (manual || !(age >= 0 && age < (prev.failed ? HOUR : 24 * HOUR))) {
    try {
      const res = await fetch(LATEST, {
        headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', referrerPolicy: 'no-referrer',
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const latest = parseRelease(await res.json(), (await chrome.runtime.getPlatformInfo()).os);
      state = { ...latest, at: Date.now() };
      if (latest.file && latest.file === prev.file) state.downloadId = prev.downloadId;
    } catch {
      // 离线或 GitHub 限流时保留上次成功的结果。
      state = { ...prev, failed: true, at: Date.now() };
    }
    await chrome.storage.local.set({ updateState: state });
  }
  if (state.file && !state.failed && isNew(state) && state.downloadId == null &&
      (await chrome.storage.local.get('updateMode')).updateMode === 'download') {
    await downloadUpdate().catch(() => {}); // 浏览器拒绝下载时保留手动入口
  }
  return state;
}

export async function packageDownload(state) {
  if (state?.downloadId == null) return null;
  const [item] = await chrome.downloads.search({ id: state.downloadId }).catch(() => []);
  if (!item || item.url !== packageFor(state.version, (await chrome.runtime.getPlatformInfo()).os)?.url) return null;
  if (item.state === 'in_progress' || (item.state === 'complete' && item.exists !== false)) return item;
  return null;
}

export function downloadUpdate() {
  downloading ??= download().finally(() => { downloading = null; });
  return downloading;
}

async function download() {
  const { updateState: state } = await chrome.storage.local.get('updateState');
  const pkg = packageFor(state?.version, (await chrome.runtime.getPlatformInfo()).os);
  if (!pkg || state.file !== pkg.file || !isNew(state)) throw new Error('No package');
  const existing = await packageDownload(state);
  if (existing) return existing.id;
  const id = await chrome.downloads.download({ url: pkg.url, filename: 'BrowserBot/' + pkg.file, conflictAction: 'uniquify', saveAs: false });
  const { updateState: current } = await chrome.storage.local.get('updateState');
  if (current?.file === pkg.file) await chrome.storage.local.set({ updateState: { ...current, downloadId: id } });
  return id;
}

import { $t } from '../i18n/i18n.js';
import { DEFAULT_MODE, isNew, packageDownload } from '../lib/updates.js';

// 版本检查独立于流程和设置表单，断网时仍可编辑、运行和打开发布页。
export function setupUpdates(call) {
  const el = (id) => document.getElementById(id);
  const mode = el('updateMode'), check = el('checkUpdate'), get = el('getUpdate');
  const version = chrome.runtime.getManifest().version;
  el('updateVersion').textContent = 'BrowserBot v' + version;
  let generation = 0, downloadId, completed, busy = false;
  function message(text) {
    el('updateStatus').hidden = !text;
    el('updateStatus').textContent = text;
  }
  async function render() {
    const seq = ++generation;
    const { updateState: state, updateMode = DEFAULT_MODE } = await chrome.storage.local.get(['updateState', 'updateMode']);
    const newer = isNew(state);
    const item = newer && await packageDownload(state);
    if (seq !== generation) return;
    downloadId = state?.downloadId;
    completed = item?.state === 'complete';
    mode.value = updateMode;
    el('updateDot').hidden = !newer;
    el('updateVersion').closest('.updates').classList.toggle('new', newer);
    el('updateActions').hidden = el('updateHelp').hidden = !newer;
    get.hidden = !newer || !state.file;
    get.disabled = busy || item?.state === 'in_progress';
    get.textContent = $t(completed ? 'update.show' : item ? 'dev.downloading' : 'update.download');
    if (busy) return;
    const text = newer ? $t('update.available', { version: state.version }) : state?.version && !state.failed ? $t('update.current') : '';
    message([text, state?.failed && $t('update.failed')].filter(Boolean).join(' '));
  }
  async function action(download = false) {
    if (busy) return;
    busy = check.disabled = get.disabled = true;
    message($t(download ? 'dev.downloading' : 'update.checking'));
    let failed;
    try { await call('extensionUpdate', { download }); }
    catch { failed = true; }
    finally {
      busy = check.disabled = false;
      await render();
      if (failed) message($t(download ? 'update.downloadFailed' : 'update.failed'));
    }
  }
  check.addEventListener('click', () => action());
  get.addEventListener('click', () => {
    if (completed) chrome.downloads.show(downloadId).catch(() => render());
    else action(true);
  });
  el('manageExtension').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id }));
  mode.addEventListener('change', () => chrome.storage.local.set({ updateMode: mode.value }).catch(() => render()));
  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes.updateMode || changes.updateState) render();
  });
  chrome.downloads.onChanged.addListener((d) => {
    if (d.id === downloadId && (d.state || d.exists)) render();
  });
  chrome.downloads.onErased.addListener((id) => { if (id === downloadId) render(); });
  render();
}

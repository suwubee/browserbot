// 连接页：本机服务有任务而插件没连上时，会用 chrome-extension://<ID>/ui/connect.html 打开浏览器。
// 页面让后台启用本机桥接并连上服务；连上后若窗口里还有其它标签页就关闭自己，否则留着显示状态（任务会另开标签页）。
import { panelClient } from './panel-port.js';
import { $t, initI18n, applyI18n } from '../i18n/i18n.js';

const settings = (await chrome.storage.local.get('settings')).settings || {};
await initI18n(settings.lang);
applyI18n();

const msg = document.getElementById('msg');
// 等后台就绪后只发一次启用请求。即使答复丢失，也不重复接管服务。
const st = await new Promise((resolve) => {
  let started = false;
  const client = panelClient({ onReady() {
    if (started) return;
    started = true;
    client.call('bridgeConnectNow').then(finish, (e) => finish({ error: e.message }));
  } });
  const timer = setTimeout(() => finish({ error: $t('panel.bgRestarted') }), 30000);
  function finish(result) {
    clearTimeout(timer);
    client.close();
    resolve(result);
  }
  client.connect();
});

if (st?.status === 'on') {
  msg.textContent = $t('connect.done');
  const [self, others] = await Promise.all([chrome.tabs.getCurrent(), chrome.tabs.query({ currentWindow: true })]);
  if (self && others.length > 1) setTimeout(() => chrome.tabs.remove(self.id), 1500);
} else {
  msg.textContent = $t('connect.failed', { err: st?.error || st?.service?.error || $t('bridgeUi.waiting') });
}

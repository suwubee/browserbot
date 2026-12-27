// 文件在浏览器所在的电脑上选择。路径交给 CDP，面板选择的 File 只在本次运行内传递。
import { $t } from '../i18n/i18n.js';
import { attach } from './cdp.js';
import { bridgeRequest, onBridgeEvent } from './bridge.js';

// 只从面板本次明确选择的扩展 Blob 创建 File。不要将文件内容、Blob URL 或路径写入流程变量。
export async function panelUploads(entries) {
  const uploads = new Map();
  for (const [name, list] of entries) {
    const files = [];
    for (const item of list) {
      if (!item.url.startsWith('blob:' + chrome.runtime.getURL(''))) throw new Error($t('run.fileUnreadable'));
      const response = await fetch(item.url);
      if (!response.ok) throw new Error($t('run.fileUnreadable'));
      files.push(new File([await response.blob()], item.name, { type: item.type, lastModified: item.lastModified }));
    }
    if (files.length) uploads.set(name, files);
  }
  return uploads;
}

// 浏览器不向面板暴露本机路径。按块传到目标文档的扩展隔离世界，避免单条消息过大。
async function transferPicked({ send, call, contextId, group }, input, files, guard, progress) {
  const { result } = await send('Runtime.evaluate', {
    contextId, objectGroup: group, expression: '({parts: [], data: new DataTransfer()})',
  });
  const size = 512 * 1024;
  const total = files.reduce((n, file) => n + file.size, 0);
  let sent = 0, percent = 0;
  progress(0);
  for (const file of files) {
    for (let at = 0; at < file.size; at += size) {
      guard();
      const bytes = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
      guard();
      let chunk;
      if (bytes.toBase64) chunk = bytes.toBase64();
      else {
        let str = '';
        for (let i = 0; i < bytes.length; i += 32768) str += String.fromCharCode(...bytes.subarray(i, i + 32768));
        chunk = btoa(str);
      }
      await call(result.objectId, function (chunk) {
        // 及时把字节交给浏览器的 Blob 存储，避免 JS 堆里同时保留整个文件的字节数组。
        if (Uint8Array.fromBase64) this.parts.push(new Blob([Uint8Array.fromBase64(chunk)]));
        else {
          const binary = atob(chunk);
          const part = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
          this.parts.push(new Blob([part]));
        }
      }, chunk);
      sent += bytes.length;
      const next = Math.floor(100 * sent / total);
      if (next > percent && next < 100) {
        percent = next;
        progress(percent);
      }
    }
    await call(result.objectId, function (name, type, lastModified) {
      this.data.items.add(new File(this.parts, name, { type, lastModified }));
      this.parts = [];
    }, file.name, file.type, file.lastModified);
  }
  guard();
  const r = await send('Runtime.callFunctionOn', {
    objectId: input, arguments: [{ objectId: result.objectId }], returnByValue: true,
    functionDeclaration: function (source) {
      if (!this.matches('input[type=file]') || this.disabled || this.webkitdirectory) return false;
      this.files = source.data.files;
      if (this.files.length !== source.data.files.length) return false;
      this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }.toString(),
  });
  if (r.exceptionDetails || !r.result.value) throw new Error($t('run.fileUnreadable'));
  progress(100);
}

// 同一标签可能包含多个渲染进程。只检查本扩展自己的隔离上下文，
// 仅在需要时附加 iframe 子会话，操作结束后移除监听和临时会话。
async function withTarget(tabId, token, nested, use) {
  const { remote, targetId } = await attach(tabId);
  const group = 'upload-' + token;
  const targets = [remote ? targetId : ''];
  const contexts = new Map();
  const cleanup = [];
  let onChooser;
  function event(id, method, p) {
    if (!targets.includes(id)) return;
    if (method === 'Runtime.executionContextCreated' && p.context.origin === 'chrome-extension://' + chrome.runtime.id) {
      contexts.get(id)?.push(p.context);
    }
    if (method === 'Target.attachedToTarget' && p.targetInfo.type === 'iframe') {
      const child = remote ? p.targetInfo.targetId : p.sessionId;
      if (!targets.includes(child)) targets.push(child);
    }
    if (method === 'Page.fileChooserOpened') onChooser?.(id, p);
  }
  if (remote) {
    cleanup.push(onBridgeEvent((m) => { if (m.type === 'cdpEvent') event(m.targetId, m.method, m.params); }));
  } else {
    const listener = (src, method, p) => { if (src.tabId === tabId) event(src.sessionId || '', method, p); };
    chrome.debugger.onEvent.addListener(listener);
    cleanup.push(() => chrome.debugger.onEvent.removeListener(listener));
  }
  try {
    for (const id of targets) {
      const send = (method, params = {}) => remote
        ? bridgeRequest('cdp.send', { targetId: id, method, params })
        : chrome.debugger.sendCommand(id ? { tabId, sessionId: id } : { tabId }, method, params);
      if (remote && id !== targetId) {
        await bridgeRequest('cdp.attach', { targetId: id });
        cleanup.push(() => bridgeRequest('cdp.detach', { targetId: id }));
      }
      contexts.set(id, []);
      await send('Runtime.enable');
      cleanup.push(() => send('Runtime.disable'));
      for (const context of contexts.get(id)) {
        const key = JSON.stringify(token);
        const { result } = await send('Runtime.evaluate', {
          contextId: context.id, objectGroup: group,
          expression: '(() => {const el = globalThis[' + key + ']; delete globalThis[' + key + ']; return el})()',
        });
        if (!result?.objectId) continue;
        cleanup.push(() => send('Runtime.releaseObjectGroup', { objectGroup: group }));
        const call = async (objectId, fn, ...args) => {
          const r = await send('Runtime.callFunctionOn', {
            objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })),
            awaitPromise: true, userGesture: true, returnByValue: true,
          });
          if (r.exceptionDetails) throw new Error($t('cdp.noFileInput'));
          return r.result.value;
        };
        const listen = (fn) => { onChooser = (src, p) => {
          if (src === id && p.frameId === context.auxData.frameId) fn(p);
        }; };
        return await use({ send, call, contextId: context.id, group, listen, objectId: result.objectId });
      }
      if (nested) {
        await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] });
        cleanup.push(() => send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }));
      }
    }
    throw new Error($t('cdp.noFileInput'));
  } finally {
    for (const close of cleanup.reverse()) { try { await close(); } catch { /* 标签已关闭 */ } }
  }
}

// Chrome 对不存在的路径也可能返回零字节 File。先在隔离世界用未挂入页面的文件框
// 验证可读性，只读一个字节（空文件读整个空 Blob），不向网页分发事件。
async function verifyPaths({ send, call, contextId, group }, paths) {
  const { result } = await send('Runtime.evaluate', {
    contextId, objectGroup: group, expression: 'Object.assign(document.createElement("input"), {type:"file", multiple:true})',
  });
  const objectId = result.objectId;
  await send('DOM.setFileInputFiles', { objectId, files: paths });
  const ok = await call(objectId, async function (n) {
    if (this.files.length !== n) return false;
    try {
      for (const file of this.files) await (file.size ? file.slice(0, 1) : file).arrayBuffer();
      return true;
    } catch { return false; }
  }, paths.length);
  if (!ok) throw new Error($t('run.fileUnreadable'));
}

// 自定义按钮可能临时创建文件框。先拦截当前文档的文件选择事件，再触发按钮，
// 只使用该次事件指向的控件，不猜测页面上第一个 input 的用途。
async function fileInput({ objectId, send, call, listen, group, contextId }, guard) {
  const kind = await call(objectId, function () {
    if (!this.isConnected || this.matches(':disabled,[aria-disabled=true]')) return 'invalid';
    return this.matches('input[type=file]') ? 'file' : 'button';
  });
  if (kind === 'file') return objectId;
  if (kind === 'invalid') throw new Error($t('cdp.noFileInput'));
  await send('Page.enable');
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  let timer;
  try {
    const selected = new Promise((resolve) => {
      listen(resolve);
      timer = setTimeout(() => resolve(null), 3500);
    });
    guard();
    await call(objectId, function () { this.click(); });
    const event = await selected;
    if (!event?.backendNodeId) throw new Error($t('run.fileButton'));
    const r = await send('DOM.resolveNode', { backendNodeId: event.backendNodeId, executionContextId: contextId, objectGroup: group });
    if (!r.object?.objectId) throw new Error($t('cdp.noFileInput'));
    return r.object.objectId;
  } finally {
    clearTimeout(timer);
    await send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}

export async function selectFiles(tabId, { token, paths, picked, nested, guard, progress }) {
  return withTarget(tabId, token, nested, async (ctx) => {
    if (paths) await verifyPaths(ctx, paths);
    guard();
    const input = await fileInput(ctx, guard);
    const valid = await ctx.call(input, function (count) {
      if (!this.matches('input[type=file]') || this.disabled || this.webkitdirectory) return false;
      return this.multiple || count === 1;
    }, (paths || picked).length);
    if (!valid) throw new Error($t('run.fileCount'));
    guard();
    if (paths) await ctx.send('DOM.setFileInputFiles', { objectId: input, files: paths });
    else await transferPicked(ctx, input, picked, guard, progress);
  });
}

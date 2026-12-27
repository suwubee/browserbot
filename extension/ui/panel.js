// 面板：可视化编辑 / 运行 / 录制 / AI。所有能力都通过与后台的端口 RPC 调用同一套 API。
import { COMMANDS, CATEGORIES, LOCATOR_HELP, normalizeFlow, validateFlow, genId, locByPlace } from '../lib/dsl.js';
import { toCSV, preview, parseCSV } from '../lib/util.js';
import { usageText } from '../lib/ai.js';
import { cmdDoc, buildPrompt, mcpSnippets, mcpUrl, bridgePlatform, runServiceDownload, installCommand, installRunHint, serviceFileOf, needsInstall, serviceOutdated, bridgeText, DEFAULT_PORT } from './devdocs.js';
import { panelClient } from './panel-port.js';
import { setupUpdates } from './updates.js';
import { parseSites, normalizeScope } from '../lib/scope.js';
import { $t, tOr, initI18n, applyI18n, getLang, LANGUAGES } from '../i18n/i18n.js';

// 先确定界面语言（设置里的 lang，默认跟随浏览器），再翻译页面上的静态文字
await initI18n((await chrome.storage.local.get('settings')).settings?.lang);
applyI18n();

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ---------- 图标 ----------
const ICONS = {
  play: '<polygon points="7 4 20 12 7 20 7 4" fill="currentColor"/>',
  pause: '<rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>',
  step: '<polygon points="5 5 14 12 5 19 5 5"/><line x1="18" y1="5" x2="18" y2="19"/>',
  rec: '<circle cx="12" cy="12" r="6" fill="currentColor"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><line x1="12" y1="1.5" x2="12" y2="4.5"/><line x1="12" y1="19.5" x2="12" y2="22.5"/><line x1="1.5" y1="12" x2="4.5" y2="12"/><line x1="19.5" y1="12" x2="22.5" y2="12"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><line x1="20" y1="20" x2="15.8" y2="15.8"/>',
  more: '<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  trash: '<polyline points="4 7 20 7"/><path d="M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  up: '<polyline points="6 14 12 8 18 14"/>',
  down: '<polyline points="6 10 12 16 18 10"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  upload: '<path d="M12 16V5M7 10l5-5 5 5M5 20h14"/>',
  expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
  bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><line x1="12" y1="4" x2="12" y2="8"/><circle cx="9" cy="13.5" r="1.2" fill="currentColor"/><circle cx="15" cy="13.5" r="1.2" fill="currentColor"/>',
  spark: '<path d="M12 3l1.9 5.6L19.5 10.5 13.9 12.4 12 18l-1.9-5.6L4.5 10.5l5.6-1.9z"/><path d="M19 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
  bp: '<circle cx="12" cy="12" r="5"/>',
  code: '<polyline points="8 6 3 12 8 18"/><polyline points="16 6 21 12 16 18"/><line x1="14" y1="4" x2="10" y2="20"/>',
  flow: '<rect x="3" y="3" width="7" height="5" rx="1"/><rect x="14" y="16" width="7" height="5" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><path d="M6.5 8v4.5H17.5M17.5 8v8"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
function paintIcons(root = document) {
  for (const el of $$('[data-icon]', root)) {
    if (el.dataset.painted) continue;
    el.dataset.painted = '1';
    el.insertAdjacentHTML(el.tagName === 'I' ? 'beforebegin' : 'afterbegin', icon(el.dataset.icon));
    if (el.tagName === 'I') el.remove();
  }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- 与后台通信 ----------
let loaded = false;
const client = panelClient({
  onReady: loadPanel,
  onWaiting: (reason) => waiting(true, reason),
  onEvent: (event) => { if (loaded) onEvent(event); },
});
const { call } = client;

function waiting(on, reason) {
  const bar = $('#backgroundWait');
  bar.hidden = !on;
  bar.title = reason || '';
  if (!loaded) setStatus($t('panel.bgWaiting'));
  for (const el of $$('body > header, body > .toolbar, body > nav, body > main, body > footer, #recPanel')) el.inert = on;
}

// ---------- 状态 ----------
const S = {
  flows: [],
  flow: null,
  settings: null,
  status: { running: false, paused: false },
  stepState: {},
  open: new Set(),
  sel: -1,
  recording: false,
  pickFor: null,
  lastVars: {},
  logs: [],
  unreadErr: 0,
  tab: 'steps',
  agentMsg: null,
};

// ---------- 小部件 ----------
let toastTimer;
function toast(msg, err = false, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function download(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function setStatus(text, cls = '') {
  $('#statusText').textContent = text;
  $('#statusDot').className = 'dot ' + cls;
}

function switchTab(name) {
  S.tab = name;
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-' + name));
  if (name === 'code') renderJson();
  if (name === 'chart') renderChart();
  if (name === 'log') { S.unreadErr = 0; updateBadge(); }
  if (name === 'settings') { refreshBridge(); refreshTagList(); }
}

function updateBadge() {
  const b = $('#logBadge');
  b.hidden = !S.unreadErr;
  b.textContent = S.unreadErr;
}

// ---------- 流程加载 / 保存 ----------
async function loadFlows(selectId) {
  S.flows = await call('listFlows');
  const sel = $('#flowSel');
  const groups = [['workflow', $t('panel.groupWorkflows')], ['segment', $t('panel.groupSegments')], ['', $t('panel.groupFlows')]];
  sel.innerHTML = groups.map(([k, label]) => {
    const list = S.flows.filter((f) => (f.kind || '') === k);
    return list.length ? `<optgroup label="${label}">${list.map((f) => `<option value="${esc(f.id)}">${esc(f.name)} (${f.steps})</option>`).join('')}</optgroup>` : '';
  }).join('');
  $('#flowNames').innerHTML = S.flows.filter((f) => f.id !== S.flow?.id).map((f) => `<option value="${esc(f.name)}">${f.kind === 'segment' ? $t('common.segmentCap') : f.kind === 'workflow' ? $t('common.workflowCap') : $t('common.flowCap')}</option>`).join('');
  const known = (x) => !!x && S.flows.some((f) => f.id === x);
  // 上次打开的流程可能已在别处删掉（开发者 API、另一个面板）：退回列表里的第一个，不能让面板一个流程都没打开
  const id = selectId || S.flow?.id || [localStorage.getItem('bb.lastFlow'), S.flows[0]?.id].find(known);
  if (known(id)) {
    sel.value = id;
    if (!S.flow || S.flow.id !== id) await openFlow(id);
  } else if (!S.flows.length && !S.flow) {
    newFlow();
  } else if (!S.flow) {
    await openFlow(S.flows[0].id);
  }
}

async function openFlow(id) {
  const f = await call('getFlow', { id });
  if (!f) return;
  S.flow = f;
  S.stepState = {};
  S.open.clear();
  S.sel = -1;
  localStorage.setItem('bb.lastFlow', id);
  hideRecDone();
  renderFlow();
  syncScopeSel();
  refreshCheckpoint();
}

function newFlow(name) {
  S.flow = { id: genId(), name: name || $t('panel.newFlowName'), desc: '', vars: {}, steps: [] };
  localStorage.setItem('bb.lastFlow', S.flow.id);
  S.stepState = {};
  S.open.clear();
  hideRecDone();
  renderFlow();
  syncScopeSel();
  save(true);
}

let saveTimer;
function save(now = false) {
  clearTimeout(saveTimer);
  $('#savedMark').textContent = $t('panel.unsaved');
  const doSave = async () => {
    try {
      const f = await call('saveFlow', { flow: S.flow });
      S.flow.updatedAt = f.updatedAt;
      $('#savedMark').textContent = $t('panel.saved');
      const item = S.flows.find((x) => x.id === f.id);
      if (!item || item.name !== f.name || item.steps !== f.steps.length) await loadFlows(f.id);
    } catch (e) {
      $('#savedMark').textContent = $t('panel.saveFailedShort');
      toast($t('panel.saveFailed') + e.message, true);
    }
  };
  if (now) return doSave();
  saveTimer = setTimeout(doSave, 600);
}

// ---------- 步骤列表 ----------
const CMD_OPTIONS = Object.entries(CATEGORIES).map(([cat, label]) =>
  `<optgroup label="${esc(tOr('cat.' + cat, label))}">${Object.entries(COMMANDS).filter(([, c]) => c.cat === cat).map(([n]) => `<option value="${n}" title="${esc(cmdDoc(n, 'desc'))}">${n}</option>`).join('')}</optgroup>`).join('');

function depthMap(steps) {
  const d = [];
  let depth = 0;
  steps.forEach((s, i) => {
    const b = COMMANDS[s.cmd]?.block;
    if (b === 'close' || b === 'mid') depth = Math.max(0, depth - 1);
    d[i] = depth;
    if (b === 'open' || b === 'mid') depth++;
  });
  return d;
}

function renderFlow() {
  const f = S.flow;
  $('#flowName').value = f.name;
  $('#varsText').value = Object.entries(f.vars || {}).map(([k, v]) => `${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
  $('#varsCount').textContent = Object.keys(f.vars || {}).length ? `(${Object.keys(f.vars).length})` : '';
  $('#savedMark').textContent = '';
  renderSchedule();
  renderContract();
  renderSteps();
  if (S.tab === 'chart') renderChart();
  if (S.tab === 'code') renderJson();
}

function renderSchedule() {
  const s = S.flow.schedule || {};
  $('#schedOn').checked = !!s.enabled;
  $('#schedMode').value = s.mode || 'interval';
  $('#schedEvery').value = s.every || 60;
  $('#schedAt').value = s.at || '09:00';
  $('#schedClose').checked = s.closeTab !== false;
  $('#schedEveryBox').hidden = s.mode === 'daily';
  $('#schedAt').hidden = s.mode !== 'daily';
  $('#schedState').textContent = s.enabled ? (s.mode === 'daily' ? $t('panel.schedDaily', { at: s.at || '09:00' }) : $t('panel.schedEvery', { n: s.every || 60 })) : '';
}

function onScheduleChange() {
  S.flow.schedule = {
    enabled: $('#schedOn').checked,
    mode: $('#schedMode').value,
    every: Math.max(1, Number($('#schedEvery').value) || 60),
    at: $('#schedAt').value || '09:00',
    closeTab: $('#schedClose').checked,
  };
  renderSchedule();
  save();
}

async function onCsv(file) {
  try {
    const rows = parseCSV(await file.text());
    const def = file.name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_]/gu, '_') || 'rows';
    const name = await promptAsk($t('panel.csvPrompt', { n: rows.length }), def);
    if (!name) return;
    S.flow.vars = { ...(S.flow.vars || {}), [name]: rows };
    renderFlow();
    save();
    toast($t('panel.csvImported', { n: rows.length, name }));
  } catch (e) {
    toast($t('panel.csvFailed') + e.message, true);
  }
}

function renderSteps() {
  const list = $('#stepList');
  const steps = S.flow.steps;
  if (!steps.length) {
    list.innerHTML = `<div class="empty">${$t('panel.emptySteps')}</div>`;
    $('#flowErrors').textContent = '';
    return;
  }
  const depth = depthMap(steps);
  list.innerHTML = steps.map((s, i) => stepHtml(s, i, depth[i])).join('');
  paintIcons(list);
  const { errors } = validateFlow(normalizeFlow({ ...S.flow, steps }));
  $('#flowErrors').textContent = errors.length ? `⚠ ${errors.map((e) => $t('panel.stepErr', { n: e.i + 1, msg: e.msg })).join($t('common.listSep'))}` : $t('panel.stepCount', { n: steps.length });
}

function stepHtml(s, i, depth) {
  const spec = COMMANDS[s.cmd] || {};
  const st = S.stepState[i] || {};
  const cls = ['step', st.status ? 'st-' + st.status : '', s.disabled ? 'disabled' : '', S.open.has(i) ? 'open' : '', spec.cat === 'flow' ? 'flowctl' : '', s.cmd === 'comment' ? 'comment-row' : '', S.sel === i ? 'sel' : ''].join(' ');
  const showTarget = !!spec.target || !COMMANDS[s.cmd];
  const showValue = !!spec.value || !COMMANDS[s.cmd];
  const optsJson = s.opts && Object.keys(s.opts).length ? JSON.stringify(s.opts) : '';
  const opts = optsJson.length > 70 ? JSON.stringify(s.opts, null, 2) : optsJson;
  return `<div class="${cls}" data-i="${i}" style="--depth:${depth}" draggable="false">
    <div class="r1">
      <span class="idx ${s.bp ? 'bp' : ''}" title="${esc($t('step.dragHint'))}">${i + 1}</span>
      <select class="cmd" data-f="cmd">${COMMANDS[s.cmd] ? '' : `<option value="${esc(s.cmd)}">${esc(s.cmd)}</option>`}${CMD_OPTIONS.replace(`value="${s.cmd}"`, `value="${s.cmd}" selected`)}</select>
      ${showTarget ? `<input class="target" data-f="target" ${s.cmd === 'call' ? 'list="flowNames"' : ''} value="${esc(s.target)}" placeholder="${esc(cmdDoc(s.cmd, 'target') || 'target')}" spellcheck="false">
      <button class="ico pick" data-a="pick" title="${esc($t('step.pick'))}" data-icon="target"></button>
      <button class="ico find" data-a="find" title="${esc($t('step.find'))}" data-icon="search"></button>` : `<span class="grow muted small">${esc(cmdDoc(s.cmd, 'desc'))}</span>`}
      <button class="ico" data-a="toggle" title="${esc($t('step.more'))}" data-icon="more"></button>
    </div>
    ${showValue ? `<div class="r2"><input class="value" data-f="value" value="${esc(s.value)}" placeholder="${esc(cmdDoc(s.cmd, 'value') || 'value')}" spellcheck="false"></div>` : ''}
    ${s.comment && !S.open.has(i) ? `<div class="meta">${esc(s.comment)}</div>` : ''}
    ${st.error ? `<div class="err">${esc(st.error)}</div>` : ''}
    ${st.healed ? `<div class="meta">⚠ ${esc($t('step.healedWith'))}${esc(st.healed)} <button class="link" data-a="adoptHeal">${esc($t('step.adopt'))}</button></div>` : ''}
    <div class="details">
      <label>${esc($t('step.comment'))}<input data-f="comment" value="${esc(s.comment)}" placeholder="${esc($t('step.commentPh'))}"></label>
      <label>${esc($t('step.opts'))}${spec.opts ? `<span class="muted">${esc($t('step.optsAvail'))}${esc(Object.entries(spec.opts).map(([k, v]) => `${k}=${cmdDoc(s.cmd, 'opts.' + k) || v}`).join($t('common.listSep')))}${esc($t('common.listSep') + $t('step.optsCommon'))}</span>` : `<span class="muted">${esc($t('step.optsCommon'))}</span>`}
        <textarea data-f="opts" rows="2" class="mono" spellcheck="false" placeholder='{"timeout": 5000, "optional": true}'>${esc(opts)}</textarea></label>
      ${showTarget ? `<label>${esc($t('step.alts'))}<textarea data-f="targets" rows="2" class="mono" spellcheck="false">${esc((s.targets || []).join('\n'))}</textarea></label>` : ''}
      <div class="row-btns">
        <label class="chk"><input type="checkbox" data-f="disabled" ${s.disabled ? 'checked' : ''}>${esc($t('step.disable'))}</label>
        <label class="chk"><input type="checkbox" data-f="bp" ${s.bp ? 'checked' : ''}>${esc($t('step.bp'))}</label>
        <span class="grow"></span>
        <button class="btn" data-a="runOne"><i data-icon="play"></i>${esc($t('step.runOne'))}</button>
        <button class="btn" data-a="runFrom">${esc($t('step.runFrom'))}</button>
      </div>
      <div class="row-btns">
        <button class="btn" data-a="up"><i data-icon="up"></i>${esc($t('step.up'))}</button>
        <button class="btn" data-a="down"><i data-icon="down"></i>${esc($t('step.down'))}</button>
        <button class="btn" data-a="insert"><i data-icon="plus"></i>${esc($t('step.insert'))}</button>
        <button class="btn" data-a="dup"><i data-icon="copy"></i>${esc($t('step.dup'))}</button>
        <button class="btn" data-a="del" style="color:var(--err)"><i data-icon="trash"></i>${esc($t('step.del'))}</button>
      </div>
    </div>
  </div>`;
}

function updateStepRow(i) {
  const row = $(`.step[data-i="${i}"]`);
  if (!row) return;
  const st = S.stepState[i] || {};
  row.classList.remove('st-run', 'st-ok', 'st-err', 'st-skip', 'st-healed');
  if (st.status) row.classList.add('st-' + st.status);
  let err = $('.err', row);
  if (st.error) {
    if (!err) { err = document.createElement('div'); err.className = 'err'; $('.details', row).before(err); }
    err.textContent = st.error;
  } else err?.remove();
  if (st.status === 'run') row.scrollIntoView({ block: 'nearest' });
  const node = document.querySelector(`#chart [data-i="${i}"]`);
  if (node) {
    node.classList.remove('st-run', 'st-ok', 'st-err', 'st-skip', 'st-healed');
    if (st.status) node.classList.add('st-' + st.status);
  }
}

function parseOpts(text) {
  const t = text.trim();
  if (!t) return undefined;
  return JSON.parse(t);
}

function onStepInput(e) {
  const el = e.target;
  const row = el.closest('.step');
  if (!row || !el.dataset.f) return;
  const i = Number(row.dataset.i);
  const s = S.flow.steps[i];
  const f = el.dataset.f;
  if (f === 'opts') {
    try {
      const o = parseOpts(el.value);
      if (o === undefined) delete s.opts; else s.opts = o;
      el.style.borderColor = '';
    } catch {
      el.style.borderColor = 'var(--err)';
      return;
    }
  } else if (f === 'targets') {
    const list = el.value.split('\n').map((x) => x.trim()).filter(Boolean);
    if (list.length) s.targets = list; else delete s.targets;
  } else if (f === 'disabled' || f === 'bp') {
    if (el.checked) s[f] = true; else delete s[f];
    if (e.type === 'change') renderSteps();
  } else if (f === 'cmd') {
    s.cmd = el.value;
    if (e.type === 'change') renderSteps();
  } else {
    s[f] = el.value;
    if (f === 'comment' && !el.value) delete s.comment;
  }
  save();
}

async function onStepClick(e) {
  const btn = e.target.closest('[data-a]');
  const row = e.target.closest('.step');
  if (!row) return;
  const i = Number(row.dataset.i);
  if (!btn) {
    if (S.sel !== i) { $$('.step.sel').forEach((r) => r.classList.remove('sel')); S.sel = i; row.classList.add('sel'); }
    return;
  }
  const steps = S.flow.steps;
  const s = steps[i];
  switch (btn.dataset.a) {
    case 'toggle': S.open.has(i) ? S.open.delete(i) : S.open.add(i); row.classList.toggle('open'); return;
    case 'pick': return startPick(i);
    case 'find': {
      if (!s.target) return toast($t('panel.needTarget'));
      try {
        const r = await call('locate', { target: s.target, tabId: targetTabId(), frame: s.opts?.frame });
        toast(r.count ? $t('panel.matchCount', { n: r.count, visible: r.visible, first: r.items[0] }) : $t('panel.noMatch'), !r.count);
      } catch (err) { toast(err.message, true); }
      return;
    }
    case 'up': if (i > 0) { [steps[i - 1], steps[i]] = [steps[i], steps[i - 1]]; S.sel = i - 1; moveOpen(i, i - 1); } break;
    case 'down': if (i < steps.length - 1) { [steps[i + 1], steps[i]] = [steps[i], steps[i + 1]]; S.sel = i + 1; moveOpen(i, i + 1); } break;
    case 'insert': steps.splice(i + 1, 0, { cmd: 'click', target: '', value: '' }); S.open.clear(); S.sel = i + 1; break;
    case 'dup': steps.splice(i + 1, 0, structuredClone(s)); S.open.clear(); break;
    case 'del': steps.splice(i, 1); S.open.clear(); S.stepState = {}; S.sel = -1; break;
    case 'runOne': return runFlow({ only: i });
    case 'runFrom': return runFlow({ startAt: i });
    case 'adoptHeal': {
      const h = S.stepState[i]?.healed;
      if (h) { s.targets = [s.target, ...(s.targets || []).filter((t) => t !== h)].filter(Boolean); s.target = h; delete S.stepState[i].healed; }
      break;
    }
  }
  renderSteps();
  save();
}

function moveOpen(a, b) {
  const ao = S.open.has(a), bo = S.open.has(b);
  S.open.delete(a); S.open.delete(b);
  if (ao) S.open.add(b);
  if (bo) S.open.add(a);
}

// 拖动排序（按住序号拖）
let dragFrom = -1;
function setupDrag() {
  const list = $('#stepList');
  list.addEventListener('mousedown', (e) => {
    const idx = e.target.closest('.idx');
    if (!idx) return;
    const row = idx.closest('.step');
    row.draggable = true;
    dragFrom = Number(row.dataset.i);
  });
  list.addEventListener('dragstart', (e) => { e.dataTransfer.effectAllowed = 'move'; });
  list.addEventListener('dragover', (e) => { if (dragFrom >= 0) e.preventDefault(); });
  list.addEventListener('drop', (e) => {
    const row = e.target.closest('.step');
    if (!row || dragFrom < 0) return;
    e.preventDefault();
    const to = Number(row.dataset.i);
    const [s] = S.flow.steps.splice(dragFrom, 1);
    S.flow.steps.splice(to, 0, s);
    dragFrom = -1;
    S.open.clear();
    renderSteps();
    save();
  });
  list.addEventListener('dragend', () => { dragFrom = -1; $$('.step[draggable=true]').forEach((r) => { r.draggable = false; }); });
  list.addEventListener('dblclick', (e) => {
    const idx = e.target.closest('.idx');
    if (!idx) return;
    const s = S.flow.steps[Number(idx.closest('.step').dataset.i)];
    if (s.bp) delete s.bp; else s.bp = true;
    renderSteps();
    save();
  });
}

// ---------- 运行 ----------
function targetTabId() {
  const v = $('#tabSel').value;
  return v && !v.startsWith('@') ? Number(v) : undefined;
}

// 底栏选的运行范围：@browser / @sites；选了某个标签页或「当前标签页」时为 null
const selectedScope = () => ($('#tabSel').value.startsWith('@') ? normalizeScope(S.flow?.scope) : null);

// 打开流程时，底栏显示它保存的范围
function syncScopeSel() {
  const sel = $('#tabSel');
  const type = S.flow?.scope?.type;
  if (type) sel.value = '@' + type;
  else if (sel.value.startsWith('@') || sel.selectedIndex < 0) sel.value = '';
  const opt = $('option[value="@sites"]', sel);
  if (opt) opt.textContent = type === 'sites' ? $t('scope.sitesOf', { sites: S.flow.scope.sites.join(', ').slice(0, 40) }) : $t('scope.sites');
  $('#btnSites').hidden = type !== 'sites' || sel.value !== '@sites';
}

async function askSites() {
  let def = S.flow.scope?.sites?.join(', ') || '';
  if (!def) {
    const t = await call('targetTab').catch(() => null);
    try { def = new URL(t.url).hostname; } catch { /* 空白页 */ }
  }
  const text = await promptAsk($t('scope.sitesPrompt'), def);
  const sites = text == null ? [] : parseSites(text);
  if (sites.length) setScope({ type: 'sites', sites });
  else syncScopeSel();
}

function setScope(scope) {
  if (scope) S.flow.scope = scope; else delete S.flow.scope;
  syncScopeSel();
  save();
}

// 选某个标签页只影响这次运行，不改流程保存的范围
function onTargetChange() {
  const v = $('#tabSel').value;
  if (v === '@sites') askSites();
  else if (v === '@browser') setScope({ type: 'browser' });
  else if (!v && S.flow.scope) setScope(null);
  else $('#btnSites').hidden = true;
}

async function runFlow({ startAt, only } = {}) {
  if (S.status.running || S.batch) return;
  // 面板还没加载完（后台刚被唤醒）或流程已被删：先补加载一次，仍然没有就提示，不抛错
  if (!S.flow) await loadFlows().catch(() => {});
  if (!S.flow) return toast($t('panel.noFlowOpen'), true);
  const { errors } = validateFlow(normalizeFlow(S.flow));
  if (errors.length && only == null) return toast($t('panel.flowErrors', { n: errors[0].i + 1, msg: errors[0].msg }), true);
  // 声明了输入参数的流程：先让用户确认 / 修改（如关键词、ASIN、账号 ID）。旧版录下的 ${password} 也补成输入参数
  if (only == null && ensureRecParams(S.flow)) {
    renderContract();
    save();
  }
  // 范围是多个标签页：先说清楚会动哪些，再开始
  const scope = only == null && startAt == null ? selectedScope() : null;
  if (scope) {
    const { targets, skipped } = await call('scopeTabs', { scope });
    if (!targets.length) return toast($t('scope.noTabs') + (scope.sites?.join(', ') || ''), true, 4000);
    const list = targets.slice(0, 8).map((t) => '• ' + (t.title || t.url).slice(0, 50)).join('\n') + (targets.length > 8 ? '\n…' : '');
    const note = skipped.length ? '\n' + $t('scope.skipped', { n: skipped.length }) : '';
    if (!(await confirmAsk($t('scope.confirm', { name: S.flow.name, n: targets.length }) + '\n' + list + note, $t('tb.run')))) return;
  }
  // 文件路径留空时只为这次运行补一个参数，不把所选文件保存到流程。
  const params = only == null ? [...(S.flow.params || [])] : [];
  const fileTargets = new Map();
  const steps = S.flow.steps.map((s, i) => {
    if (s.disabled || s.cmd !== 'upload' || (only != null && i !== only) || i < (startAt || 0)) return s;
    const param = /^\$\{([\w\p{L}]+)\}$/u.exec(s.value)?.[1];
    const declared = params.find((p) => p.name === param);
    if (s.value && (!param || declared?.secret || (S.flow.vars?.[param] != null && !declared))) return s;
    let name = param || 'upload_' + (i + 1);
    if (!param) while (params.some((p) => p.name === name) || Object.hasOwn(S.flow.vars || {}, name)) name += '_';
    if (!fileTargets.has(name)) fileTargets.set(name, new Set());
    fileTargets.get(name).add(s.target);
    if (!params.some((p) => p.name === name)) params.push({ name, desc: $t('recx.fileParam') });
    return { ...s, value: '${' + name + '}' };
  });
  let vars, files = [];
  if (params.length) {
    const input = await askParams(S.flow, params, fileTargets);
    if (!input) return;
    ({ vars, files } = input);
  }
  // 目标标签页正由别的 AI 操作：问要不要接管（接管后它不能再操作这个标签页，直到在设置里释放）。正在运行的交给后台报「已有流程在运行」
  let force = false;
  const held = scope ? null : await call('tabOwner', { tabId: targetTabId() }).catch(() => null);
  if (held && !held.running) {
    if (!(await confirmAsk($t('tags.takeOverConfirm', { owner: held.owner, ago: held.ago }), $t('tags.takeOver')))) return;
    force = true;
  }
  S.stepState = {};
  renderSteps();
  const uploads = files.map(([key, list]) => [key, list.map((file) => ({
    url: URL.createObjectURL(file), name: file.name, type: file.type, lastModified: file.lastModified,
  }))]);
  try {
    await save(true);
    await call('run', { flow: { ...S.flow, steps }, vars, uploads, tabId: targetTabId(), scope: scope || 'tab', startAt, only, force, settings: { engine: $('#engineSel').value } });
  } catch (e) {
    toast(e.message, true);
  } finally {
    for (const [, list] of uploads) for (const item of list) URL.revokeObjectURL(item.url);
  }
}

function setRunning(running, paused = false) {
  S.status = { running, paused };
  $('#btnRun').disabled = running;
  $('#btnStop').disabled = !running;
  $('#btnPause').disabled = !running;
  $('#btnStep').disabled = !running || !paused;
  const p = $('#btnPause');
  p.title = paused ? $t('panel.resume') : $t('panel.pause');
  p.classList.toggle('on', paused);
}

// ---------- 录制 / 拾取 ----------
// 当前流程已有步骤时先问：新建流程来录（默认），还是追加到末尾（接着原来的页面录，不加开始时的 open）。
// 录制中的步骤实时加入列表；停止时以后台记下的步骤为准（面板可能错过个别事件）
async function toggleRec() {
  try {
    if (S.recording) {
      const { steps } = await call('recStop');
      endRec(steps);
    } else {
      if (S.flow.steps.length) {
        const { value } = await ask({
          title: $t('panel.recTitle'),
          message: $t('panel.recChoose', { name: S.flow.name, n: S.flow.steps.length }),
          buttons: [CANCEL(), { value: 'append', label: $t('panel.recAppend') }, { value: 'new', label: $t('panel.recNew'), primary: true }],
        });
        if (value === 'cancel') return;
        if (value === 'new') newFlow(recFlowName());
      }
      S.recBase = S.flow.steps.length;
      hideRecDone();
      setRec(true); // 先进入录制状态：开始录制时后台立刻发来第一步 open
      try {
        await call('recStart', { tabId: targetTabId(), append: S.recBase > 0, flowId: S.flow.id, base: S.recBase });
      } catch (e) {
        setRec(false);
        throw e;
      }
    }
  } catch (e) {
    toast(e.message, true);
  }
}

// 停止录制：点面板的按钮和点页面上的录制条都走这里（事件和调用结果谁先到都行，只处理一次）
function endRec(steps) {
  if (!S.recording) return;
  setRec(false);
  const base = S.recBase ?? S.flow.steps.length;
  const n = finishRec(steps);
  toast($t('panel.recEndedN', { n }));
  if (n) showRecDone(n, S.flow.steps.slice(base));
}

// ---------- 录制完成：选出每次要填的内容，试运行 ----------
function hideRecDone() { $('#recDone').hidden = true; }

// 从定位里取一个能当变量名的词：#username → username，@name=q → q
function paramNameOf(step, taken) {
  const word = step.target.match(/(?:#|@(?:name|id|data-testid|placeholder|aria-label)=|@name=)([A-Za-z_][\w-]*)/)?.[1]?.replace(/-/g, '_') || 'input';
  let name = word;
  for (let i = 2; taken.has(name); i++) name = word + i;
  return name;
}

function showRecDone(n, steps) {
  $('#recDoneTitle').textContent = $t('recx.doneTitle', { n });
  const taken = new Set([...(S.flow.params || []).map((p) => p.name), ...Object.keys(S.flow.vars || {})]);
  const rows = steps.filter((s) => ['type', 'select'].includes(s.cmd) && s.value && !s.value.includes('${')).slice(0, 12).map((step) => {
    const name = paramNameOf(step, taken);
    taken.add(name);
    return { step, name, value: step.value, on: false };
  });
  $('#recValues').hidden = !rows.length;
  const box = $('#recValueList');
  box.innerHTML = rows.map((r, i) => `<div class="recval" data-i="${i}"><label class="chk"><input type="checkbox"></label><span class="v" title="${esc(r.value)}">${esc(r.value)}</span><input type="text" value="${esc(r.name)}" spellcheck="false" disabled></div>`).join('');
  const apply = (r, el) => {
    const on = $('input[type=checkbox]', el).checked;
    const input = $('input[type=text]', el);
    const drop = () => { S.flow.params = (S.flow.params || []).filter((p) => p.name !== r.name); if (!S.flow.params.length) delete S.flow.params; };
    if (r.on) drop();
    const name = input.value.trim().replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^(?=\d)/, '_') || r.name;
    if (on && (S.flow.params || []).some((p) => p.name === name)) { // 和别的参数重名：不合并，保持原样
      toast($t('recx.nameTaken', { name }), true);
      input.value = r.name;
    } else if (on) r.name = input.value = name;
    r.on = on;
    r.step.value = on ? '${' + r.name + '}' : r.value;
    if (on) S.flow.params = [...(S.flow.params || []), { name: r.name, default: r.value }];
    input.disabled = !on;
    renderContract();
    renderSteps();
    save();
  };
  box.onchange = (e) => { const el = e.target.closest('.recval'); if (el) apply(rows[el.dataset.i], el); };
  $('#recDone').hidden = false;
  switchTab('steps');
}

// 录制新建的流程名，如「录制 11-03 10:20」
function recFlowName() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return $t('panel.recFlowName', { time: `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` });
}

// 停止录制：用后台记下的完整步骤替换录制期间加入的部分（与前一步相同网址的 open 不重复加），返回录下的步数
function finishRec(recorded) {
  const steps = S.flow.steps.slice(0, S.recBase ?? S.flow.steps.length);
  let n = 0;
  for (const s of recorded) {
    const last = steps[steps.length - 1];
    if (s.cmd === 'open' && last?.cmd === 'open' && last.target === s.target) continue;
    steps.push(s);
    n++;
  }
  S.flow.steps = steps;
  S.recBase = null;
  if (ensureRecParams(S.flow)) renderContract();
  renderSteps();
  save(true);
  return n;
}

// 录制时密码框记成 ${password}（不记下真实密码）：给流程声明保密的输入参数 password，点「运行」时先问；
// 流程变量里已经设了 password（以前的做法）就不再问
// 上传录为 ${file}，运行时可选择文件或填写路径。
function ensureRecParams(flow) {
  const need = (name, cmd, extra) => {
    if (flow.params?.some((p) => p.name === name) || name in (flow.vars || {})) return false;
    if (!flow.steps.some((st) => st.cmd === cmd && st.value === '${' + name + '}')) return false;
    flow.params = [...(flow.params || []), { name, ...extra }];
    return true;
  };
  const pw = need('password', 'type', { desc: $t('rec.pwParam'), secret: true });
  return need('file', 'upload', { desc: $t('recx.fileParam') }) || pw;
}

function setRec(on) {
  S.recording = on;
  const b = $('#btnRec');
  b.classList.toggle('recording', on);
  $('span', b).textContent = on ? $t('panel.stopRec') : $t('panel.rec');
  if (on) setStatus($t('panel.recordingHint'), 'rec');
  else if (!S.status.running) setStatus($t('panel.ready'));
  $('#recPanel').hidden = !on;
  $('#flowSel').disabled = $('#btnNew').disabled = on; // 录到一半换流程，步骤会录进别的流程里
  if (on) showRecInfo({ n: 0, paused: false });
}

function showRecInfo({ n, paused }) {
  S.recPaused = paused;
  $('#recPanel').classList.toggle('paused', paused);
  $('#recState').textContent = `${paused ? $t('recx.paused') : $t('panel.recording')} · ${n}`;
  $('#recPause').textContent = paused ? $t('recx.resume') : $t('recx.pause');
}

// ---------- 快速添加：常用步骤，需要元素的直接到页面上点选 ----------
async function quickAdd(kind) {
  const at = S.sel >= 0 ? S.sel + 1 : S.flow.steps.length;
  const add = (...steps) => {
    S.flow.steps.splice(at, 0, ...steps);
    S.sel = at;
    S.open.clear();
    S.stepState = {};
    renderSteps();
    save();
  };
  if (kind === 'open') {
    const t = await call('targetTab', { tabId: targetTabId() }).catch(() => null);
    add({ cmd: 'open', target: /^https?:/.test(t?.url || '') ? t.url : '', value: '' });
    $(`.step[data-i="${at}"] .target`)?.focus();
    return;
  }
  if (kind === 'wait' || kind === 'repeat') {
    add(...(kind === 'wait' ? [{ cmd: 'wait', target: '', value: '1000' }] : [{ cmd: 'repeat', target: '', value: '3' }, { cmd: 'end', target: '', value: '' }]));
    const input = $(`.step[data-i="${at}"] .value`);
    input?.focus();
    input?.select();
    return;
  }
  const names = new Set(S.flow.steps.filter((s) => s.cmd === 'extract').map((s) => s.value));
  let n = 1;
  while (names.has('text' + n)) n++;
  add({ cmd: kind, target: '', value: { extract: 'text' + n, waitFor: 'visible' }[kind] || '' });
  S.pickNew = S.flow.steps[at];
  await startPick(at);
}

// 快速添加时取消了点选：把刚加的空步骤去掉
function dropPickNew() {
  const i = S.flow.steps.indexOf(S.pickNew);
  S.pickNew = null;
  if (i < 0 || S.flow.steps[i].target) return;
  S.flow.steps.splice(i, 1);
  S.sel = -1;
  renderSteps();
  save();
}

async function startPick(i) {
  S.pickFor = i;
  try {
    await call('pick', { tabId: targetTabId() });
    setStatus($t('panel.pickingHint'), 'rec');
  } catch (e) {
    S.pickFor = null;
    if (S.pickNew) dropPickNew();
    toast(e.message, true);
  }
}

// ---------- 事件 ----------
function onEvent(e) {
  switch (e.type) {
    case 'run': return onRunEvent(e);
    case 'uploadProgress': {
      if (e.runId !== S.runId) return;
      $('#uploadProgress').hidden = e.percent == null;
      if (e.percent == null) return;
      const waiting = e.percent === 'waiting';
      if (waiting) $('#fileProgress').removeAttribute('value');
      else $('#fileProgress').value = e.percent;
      $('#uploadProgress label').textContent = waiting ? $t('run.fileWaiting') : $t('run.fileProgress', { percent: e.percent });
      return;
    }
    case 'step':
      if (S.runFlowId !== S.flow?.id || (S.runId && e.runId !== S.runId)) return;
      S.stepState[e.i] = { status: e.status, error: e.error, healed: e.status === 'healed' ? e.target : S.stepState[e.i]?.healed };
      if (e.status === 'healed') S.stepState[e.i].status = 'run';
      updateStepRow(e.i);
      if (e.status === 'healed' && S.flow.steps[e.i]) renderSteps();
      return;
    case 'log': return addLog(e);
    case 'settings': return syncBridgeFields();
    case 'bridge': return refreshBridge();
    case 'tags': return onTagsChanged();
    case 'rec': {
      if (!S.recording) return;
      const steps = S.flow.steps;
      if (e.dropClick && steps.length > S.recBase && steps[steps.length - 1]?.cmd === 'click') steps.pop();
      if (e.replaceLast) {
        for (let k = 0; k < e.replaceLast; k++) {
          const last = steps[steps.length - 1];
          if (last && last.cmd === 'click' && last.target === e.step.target) steps.pop();
        }
      }
      // 第一步是 open 且与上一个 open 相同则跳过
      const last = steps[steps.length - 1];
      if (!(e.step.cmd === 'open' && last?.cmd === 'open' && last.target === e.step.target)) steps.push(e.step);
      renderSteps();
      $('#stepList').lastElementChild?.scrollIntoView({ block: 'nearest' });
      save();
      return;
    }
    case 'recState': if (!e.on) endRec(e.steps || []); return;
    case 'recInfo': if (S.recording) showRecInfo(e); return;
    case 'recUndo':
      if (!S.recording || S.flow.steps.length <= S.recBase) return;
      S.flow.steps.pop();
      renderSteps();
      save();
      return;
    case 'batch': return onBatchEvent(e);
    case 'restartFailed':
      $('#btnRestart').disabled = $('#btnRestart2').disabled = false;
      return toast($t('silent.failed'), true, 8000);
    case 'restarted': return toast(e.message, false, 8000);
    case 'picked': return onPicked(e);
    case 'agentThought':
      if (S.agentMsg) S.agentMsg.append(Object.assign(document.createElement('div'), { className: 'thinking', textContent: '🤖 ' + e.text }));
      scrollChat();
      return;
    case 'agentStep':
      if (S.agentMsg) S.agentMsg.append(Object.assign(document.createElement('div'), { className: 'mono small', textContent: `✓ ${e.step.cmd} ${e.step.target || ''} ${e.step.value ? JSON.stringify(e.step.value) : ''}` }));
      scrollChat();
      return;
    case 'segment':
      if (e.status === 'start' && S.status.running) setStatus($t('panel.runningSeg', { name: e.name }), 'running');
      return;
    case 'infobar':
      showInfobarWarn();
      return;
    case 'dataset':
      refreshDatasets(e.name);
      return;
    case 'checkpoint':
      if (e.flowId === S.flow?.id) refreshCheckpoint();
      return;
    case 'screenshot': {
      const img = $('#shotView');
      img.src = e.url;
      img.hidden = false;
      return;
    }
  }
}

// 按范围运行：显示第几个标签页；全部结束后汇总。每个标签页的结果在「日志 / 数据」页的变量 results 里
function onBatchEvent(e) {
  if (e.ai) return;
  if (e.status === 'running') {
    S.batch = e;
    S.stepState = {};
    renderSteps();
    setRunning(true);
    setStatus($t('scope.progress', { n: e.n, total: e.total, title: (e.title || '').slice(0, 30) }), 'running');
    return;
  }
  S.batch = null;
  S.runId = null;
  setRunning(false);
  S.lastVars = { results: e.results.map(({ tabId, title, url, ok, error, vars }) => ({ ok, title, url, ...(error ? { error } : {}), ...vars, tabId })) };
  renderVars();
  if (e.error) { setStatus($t('panel.errorPrefix') + e.error, 'error'); return toast(e.error, true, 5000); }
  const msg = $t(e.stopped ? 'scope.stopped' : 'scope.done', { ok: e.okCount, total: e.total });
  setStatus(msg, e.ok ? 'done' : e.stopped ? '' : 'error');
  toast(msg, !e.ok && !e.stopped, 5000);
  $('#runSummary').textContent = msg;
}

function onRunEvent(e) {
  // 多个流程可在不同标签页并行；面板跟踪自己发起（或空闲时看到的第一个）运行。外部 AI / 脚本的运行不跟踪：不占着面板的运行按钮
  if (e.status === 'running' && (!S.status.running || S.batch) && e.flowId && !e.ai) {
    S.runId = e.runId;
    S.runFlowId = e.flowId;
  }
  if (e.runId && S.runId && e.runId !== S.runId) return;
  if (e.status === 'running') {
    setRunning(true, false);
    if (!S.batch) setStatus($t('panel.runningName', { name: e.name || S.flow.name }), 'running');
    return;
  }
  if (e.status === 'paused') {
    setRunning(true, true);
    if (e.waitUser) {
      setStatus($t('panel.waitUser', { msg: e.waitUser }), 'paused');
      toast($t('panel.needUser') + e.waitUser, false, 6000);
    } else setStatus($t('panel.paused', { at: e.at != null ? $t('panel.pausedAt', { n: e.at + 1 }) : '' }), 'paused');
    return;
  }
  if ('ok' in e) {
    S.runId = null;
    $('#uploadProgress').hidden = true;
    if (S.batch) return; // 还有别的标签页要跑，最后一起汇总
    setTimeout(refreshCheckpoint, 300);
    if (S.tab === 'chart') renderChart();
    setRunning(false);
    S.lastVars = e.vars || {};
    renderVars();
    const sec = (e.durationMs / 1000).toFixed(1);
    if (e.ok) { setStatus($t('panel.doneIn', { sec }), 'done'); toast($t('panel.runDone', { sec })); }
    else if (e.status === 'stopped') setStatus($t('run.stopped'));
    else { setStatus($t('panel.errorPrefix') + e.error, 'error'); toast(e.error, true, 5000); }
    $('#runSummary').textContent = `${e.ok ? $t('panel.sumOk') : e.status === 'stopped' ? $t('panel.sumStopped') : $t('panel.sumFailed')} · ${sec}s`;
  }
}

function onPicked(e) {
  setStatus(S.recording ? $t('panel.recording') : $t('panel.ready'), S.recording ? 'rec' : '');
  if (e.cancel) { S.pickFor = null; if (S.pickNew) dropPickNew(); return; }
  const loc = e.loc;
  if (S.pickFor != null && S.flow.steps[S.pickFor]) {
    const s = S.flow.steps[S.pickFor];
      if (e.fileInput && s.cmd === 'click') s.cmd = 'upload';
    const p = s.cmd === 'extract' ? locByPlace(e) : e;
    s.target = p.loc;
    if (p.alts?.length) s.targets = p.alts; else delete s.targets;
    if (e.frame) s.opts = { ...(s.opts || {}), frame: e.frame };
      else if (s.opts?.frame) delete s.opts.frame;
    const i = S.pickFor;
    S.pickFor = null;
    S.pickNew = null;
    if (!s.comment && e.desc) s.comment = e.desc;
    renderSteps();
    save();
    if (s.cmd === 'type' && !s.value) $(`.step[data-i="${i}"] .value`)?.focus();
    toast($t('panel.locFilled') + s.target);
    return;
  }
    // 文件框用 upload，避免普通点击打开系统选择器后无法继续。
    S.flow.steps.push({ cmd: e.fileInput ? 'upload' : 'click', target: loc, ...(e.alts?.length ? { targets: e.alts } : {}), ...(e.frame ? { opts: { frame: e.frame } } : {}) });
  renderSteps();
  save();
  navigator.clipboard?.writeText(loc).catch(() => {});
    toast($t(e.fileInput ? 'panel.locFilled' : 'panel.clickAdded') + loc);
}

function addLog(e) {
  S.logs.push(e);
  if (S.logs.length > 1500) S.logs.shift();
  if (e.level === 'error' && S.tab !== 'log') { S.unreadErr++; updateBadge(); }
  const list = $('#logList');
  const row = document.createElement('div');
  row.className = e.level;
  const t = new Date(e.t || Date.now());
  row.innerHTML = `<span class="t">${t.toTimeString().slice(0, 8)}</span>${esc(e.msg)}`;
  list.append(row);
  while (list.childElementCount > 1500) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
}

// ---------- 数据查看 / 导出 ----------
function renderVars() {
  const sel = $('#varSel');
  const names = Object.keys(S.lastVars).filter((k) => !k.startsWith('$') || k === '$ai');
  const prev = sel.value;
  sel.innerHTML = names.map((n) => `<option value="${esc(n)}">${esc(n)}${Array.isArray(S.lastVars[n]) ? ` (${S.lastVars[n].length})` : ''}</option>`).join('');
  const best = names.includes(prev) ? prev : names.find((n) => Array.isArray(S.lastVars[n])) || names.find((n) => !S.flow?.params?.some((p) => p.name === n)) || names[0]; // 先看结果，不是自己填的参数
  if (best) sel.value = best;
  renderData();
}

function renderData() {
  renderValue($('#dataView'), S.lastVars[$('#varSel').value]);
}

function renderValue(box, v) {
  if (v === undefined) { box.innerHTML = `<p class="muted small" style="padding:8px">${esc($t('panel.noData'))}</p>`; return; }
  if (Array.isArray(v) && v.length && v.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
    const cols = [...new Set(v.flatMap((r) => Object.keys(r)))];
    box.innerHTML = `<table><thead><tr><th>#</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${v.slice(0, 300).map((r, i) => `<tr><td>${i + 1}</td>${cols.map((c) => `<td title="${esc(typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c])}">${esc(typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c])}</td>`).join('')}</tr>`).join('')}</tbody></table>${v.length > 300 ? `<p class="muted small" style="padding:6px">${esc($t('panel.first300', { n: v.length }))}</p>` : ''}`;
  } else {
    box.innerHTML = `<pre class="mono">${esc(typeof v === 'string' && v.startsWith('data:') ? preview(v) : JSON.stringify(v, null, 2))}</pre>`;
  }
}

function exportVar(fmt) {
  const name = $('#varSel').value;
  const v = S.lastVars[name];
  if (v === undefined) return toast($t('panel.nothingToExport'), true);
  if (fmt === 'csv') download(`${name}.csv`, '﻿' + toCSV(v), 'text/csv;charset=utf-8');
  else download(`${name}.json`, JSON.stringify(v, null, 2));
}

// ---------- JSON 视图 ----------
function renderJson() {
  const { id, name, desc, vars, settings, scope, steps } = S.flow;
  $('#jsonText').value = JSON.stringify({ id, name, desc, vars, settings, ...(scope ? { scope } : {}), steps }, null, 2);
  $('#jsonMsg').textContent = '';
}

function applyJson() {
  try {
    const f = normalizeFlow({ ...S.flow, ...JSON.parse($('#jsonText').value) }); // JSON 里没有列出的（参数、定时、范围）保留
    f.id = S.flow.id;
    const { errors } = validateFlow(f);
    S.flow = f;
    S.stepState = {};
    renderFlow();
    syncScopeSel();
    save();
    $('#jsonMsg').textContent = errors.length ? $t('panel.appliedWithIssues', { n: errors.length, msg: errors[0].msg }) : $t('panel.applied');
  } catch (e) {
    $('#jsonMsg').textContent = $t('panel.jsonError') + e.message;
  }
}

// ---------- AI ----------
function scrollChat() { const c = $('#chat'); c.scrollTop = c.scrollHeight; }

function addMsg(cls, html) {
  const m = document.createElement('div');
  m.className = 'msg ' + cls;
  m.innerHTML = html;
  $('#chat').append(m);
  paintIcons(m);
  scrollChat();
  return m;
}

function stepsPreview(steps) {
  return `<ol>${steps.map((s) => `<li>${esc(s.cmd)} ${esc(s.target || '')}${s.value ? ' = ' + esc(String(s.value).slice(0, 60)) : ''}${s.comment ? ` <span class="muted">// ${esc(s.comment)}</span>` : ''}</li>`).join('')}</ol>`;
}

// 生成后自检结果的说明
function checkText(c) {
  const sep = $t('common.enumSep');
  if (c.error) return $t('chat.checkError') + c.error;
  if (c.ok) return $t('chat.checkOk', { n: c.rows });
  if (c.note) return c.note;
  return $t('chat.checkEmpty', { fields: c.empty.join(sep) }) + (c.fixed.length ? $t('chat.checkFixed', { fields: c.fixed.join(sep) }) : '') + (c.still.length ? $t('chat.checkStill', { fields: c.still.join(sep) }) : '');
}

async function aiGenerate() {
  const task = $('#aiInput').value.trim();
  if (!task) return;
  addMsg('user', esc(task));
  const m = addMsg('ai', `<span class="thinking">${esc($t('chat.generating'))}</span>`);
  $('#btnAiGen').disabled = true;
  try {
    const flow = await call('aiGenerate', { task, useSnapshot: $('#aiSnap').checked, flow: $('#aiModify').checked ? S.flow : null, tabId: targetTabId() });
    m.innerHTML = `<b>${esc(flow.name)}</b>${flow.desc ? ` — ${esc(flow.desc)}` : ''}${Object.keys(flow.vars || {}).length ? `<div class="small muted">${esc($t('chat.vars'))}${esc(JSON.stringify(flow.vars))}</div>` : ''}${stepsPreview(flow.steps)}${(flow.checks || []).map((c) => `<div class="small ${c.still?.length || c.error ? '' : 'muted'}">${esc(checkText(c))}</div>`).join('')}${flow.usage ? `<div class="small muted">${esc($t('chat.usage'))}${esc(usageText(flow.usage))}</div>` : ''}
      <div class="row-btns"><button class="btn primary" data-x="replace">${esc($t('chat.load'))}</button><button class="btn" data-x="append">${esc($t('chat.append'))}</button><button class="btn" data-x="new">${esc($t('chat.saveNew'))}</button><button class="btn ghost" data-x="run">${esc($t('chat.loadRun'))}</button></div>`;
    m.addEventListener('click', async (ev) => {
      const x = ev.target.closest('[data-x]')?.dataset.x;
      if (!x) return;
      if (x === 'append') S.flow.steps.push(...flow.steps);
      else if (x === 'new') { S.flow = { ...flow, id: genId() }; }
      else { S.flow = { ...flow, id: $('#aiModify').checked ? S.flow.id : S.flow.steps.length ? genId() : S.flow.id }; }
      S.stepState = {};
      renderFlow();
      await save(true);
      switchTab('steps');
      if (x === 'run') runFlow();
    });
    $('#aiInput').value = '';
  } catch (e) {
    m.className = 'msg err';
    m.textContent = e.message;
  } finally {
    $('#btnAiGen').disabled = false;
    scrollChat();
  }
}

async function aiAgent() {
  const goal = $('#aiInput').value.trim();
  if (!goal) return;
  addMsg('user', '🤖 ' + esc(goal));
  const m = addMsg('ai', `<span class="thinking">${esc($t('chat.agentStarted'))}</span>`);
  S.agentMsg = m;
  $('#btnAiAgent').disabled = true;
  try {
    const r = await call('aiAgent', { goal, tabId: targetTabId(), settings: { engine: $('#engineSel').value } });
    const rec = r.recorded || [];
    const res = r.vars?.$ai;
    m.insertAdjacentHTML('beforeend', `<div style="margin-top:6px">${r.ok ? esc($t('chat.agentDone')) : '⚠ ' + esc(r.error || r.status)}${res != null ? `${esc($t('common.colon'))}<b>${esc(typeof res === 'string' ? res : JSON.stringify(res))}</b>` : ''}</div>
      ${rec.length ? `<div class="small muted">${esc($t('chat.agentRecorded', { n: rec.length }))}</div>${stepsPreview(rec)}<div class="row-btns"><button class="btn primary" data-x="save">${esc($t('chat.saveAsNew'))}</button><button class="btn" data-x="segment" title="${esc($t('chat.saveAsSegmentTitle'))}">${esc($t('chat.saveAsSegment'))}</button><button class="btn" data-x="append">${esc($t('chat.append'))}</button></div>` : ''}`);
    m.addEventListener('click', async (ev) => {
      const x = ev.target.closest('[data-x]')?.dataset.x;
      if (!x) return;
      const outputs = outputsOf(rec);
      if (x === 'append') S.flow.steps.push(...rec);
      else if (x === 'segment') S.flow = { id: genId(), kind: 'segment', name: $t('chat.aiFlowPrefix') + goal.slice(0, 20), goal, vars: {}, steps: rec, ...(outputs.length ? { outputs } : {}) };
      else S.flow = { id: genId(), name: $t('chat.aiFlowPrefix') + goal.slice(0, 20), desc: goal, vars: {}, steps: rec };
      S.stepState = {};
      renderFlow();
      await save(true);
      switchTab('steps');
      if (x === 'segment') toast($t('chat.savedSegment', { name: S.flow.name, outputs: outputs.map((o) => o.name).join(', ') || '—' }), false, 5000);
    });
    $('#aiInput').value = '';
  } catch (e) {
    m.className = 'msg err';
    m.textContent = e.message;
  } finally {
    S.agentMsg = null;
    $('#btnAiAgent').disabled = false;
    scrollChat();
  }
}

// ---------- 设置 ----------
function getPath(o, p) { return p.split('.').reduce((x, k) => x?.[k], o); }
function setPath(o, p, v) { const ks = p.split('.'); const last = ks.pop(); ks.reduce((x, k) => (x[k] ??= {}), o)[last] = v; }

function fillSettings() {
  const s = S.settings;
  for (const el of $('#settingsForm').elements) {
    if (!el.name) continue;
    const v = getPath(s, el.name);
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  }
  $('#engineSel').value = s.engine;
  refreshNative();
  refreshSilent();
  toggleProviderFields();
  $('#aiNotice').hidden = !!(s.ai.model && s.ai.baseUrl && (s.ai.apiKey || s.ai.provider === 'openai'));
}

// 引擎选了系统级输入时，说明现在能不能用、还差什么
async function refreshNative() {
  const box = $('#nativeBox');
  const on = $('#settingsForm').elements.engine.value === 'native';
  box.hidden = !on;
  if (!on) return null;
  const st = await call('nativeStatus').catch(() => ({ bridge: false }));
  const key = !st.bridge ? 'nativeNeedBridge' : st.old ? 'nativeNeedUpdate' : !st.supported ? 'nativeUnsupported' : !st.trusted ? 'nativeNeedTrust' : 'nativeReady';
  $('#nativeState').textContent = $t('settings.' + key);
  $('#btnNativeTrust').hidden = key !== 'nativeNeedTrust';
  return st;
}

// 打开系统设置后等用户授权：页面每 3 秒检测一次（最多两分钟）
let nativeTimer;
async function requestNativeTrust() {
  await call('nativePrompt').catch(() => {});
  clearInterval(nativeTimer);
  const end = Date.now() + 120000;
  nativeTimer = setInterval(async () => {
    const st = await refreshNative();
    if (!st || st.trusted || Date.now() > end) clearInterval(nativeTimer);
  }, 3000);
}

function toggleProviderFields() {
  const f = $('#settingsForm').elements;
  const p = f['ai.provider'].value;
  const api = f['ai.openaiApi'].value;
  let official = false;
  try { official = /(^|\.)openai\.com$|openai\.azure\.com$/.test(new URL(f['ai.baseUrl'].value).hostname); } catch { /* 地址未填 */ }
  const apiTags = [api, api === 'chat' && official ? 'chat-official' : ''];
  $$('[data-provider]').forEach((el) => {
    const apiOk = !el.dataset.api || el.dataset.api.split(' ').some((t) => apiTags.includes(t));
    el.hidden = el.dataset.provider !== p || (p === 'openai' && !apiOk);
  });
}

function readSettingsForm() {
  const out = {};
  for (const el of $('#settingsForm').elements) {
    if (!el.name) continue;
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.type === 'number' && v !== '') v = Number(v);
    setPath(out, el.name, v);
  }
  return out;
}

// 界面语言选项：自动 + languages.json 中的语言（用各自的语言写名称）
function fillLangOptions() {
  $('#settingsForm').elements.lang.innerHTML = `<option value="auto">${esc($t('settings.langAuto'))}</option>` + LANGUAGES.map((l) => `<option value="${l.code}">${esc(l.name)}</option>`).join('');
}

async function saveSettings(e) {
  e?.preventDefault();
  try {
    const prevLang = S.settings?.lang;
    S.settings = await call('saveSettings', { settings: readSettingsForm() });
    if (prevLang && S.settings.lang !== prevLang) { location.reload(); return; } // 换语言：整页按新语言重新渲染
    fillSettings();
    $('#settingsMsg').textContent = $t('panel.saved');
    setTimeout(() => { $('#settingsMsg').textContent = ''; }, 2000);
    setTimeout(refreshBridge, 1200);
  } catch (err) {
    $('#settingsMsg').textContent = $t('panel.saveFailed') + err.message;
  }
}

async function refreshBridge() {
  const st = await call('state').catch(() => null);
  if (st) await renderBridge(st);
}

async function renderBridge(st) {
  const b = st.bridge;
  S.bridgeState = st;
  S.bridgeServer = b.server || null;
  const enabled = !!S.settings?.bridge?.enabled;
  $('#bridgeState').textContent = bridgeText(st, enabled);
  $('#mcpAddr').textContent = mcpUrl(bridgePort());
  // 没安装本机服务（或比插件旧）：下载程序 → 显示这台电脑的一次性安装命令
  const outdated = await serviceOutdated(st);
  const show = enabled && (needsInstall(st) || outdated);
  $('#installBox').hidden = !show;
  if (!show) return;
  S.bridgePlat ??= await bridgePlatform();
  $('#installLead').innerHTML = outdated ? esc($t('dev.updateHint', { version: b.server.version })) : $t('dev.installHint');
  $('#btnDownloadLabel').textContent = $t('dev.downloadService', { platform: S.bridgePlat.label });
  const f = serviceFileOf(st);
  $('#installCmdBox').hidden = !f;
  if (!f) return;
  S.installCmd = installCommand({ os: S.bridgePlat.os, path: f.path, extId: chrome.runtime.id });
  $('#installCmd').textContent = S.installCmd;
  $('#installCmdHint').textContent = installRunHint(S.bridgePlat.os);
}

// 下载本机服务的进度、提示与错误：留在安装框里，不会几秒后消失；Chrome 等待确认保留时显示「打开下载列表」
function installMsg(text, kind = '', openDownloads = false) {
  const el = $('#installMsg');
  el.textContent = text;
  el.className = `hint ${kind}`;
  el.hidden = !text;
  $('#btnOpenDownloads').hidden = !openDownloads;
}

// 设置在别处改了（服务告知新的端口 / token、开发者 API 页启用本机桥接）：只同步本机桥接这几项，
// 不覆盖正在编辑、还没保存的其它设置
async function syncBridgeFields() {
  const { bridge } = await call('getSettings').catch(() => ({}));
  if (!bridge || !S.settings) return;
  S.settings.bridge = bridge;
  const el = $('#settingsForm').elements;
  el['bridge.url'].value = bridge.url || '';
  el['bridge.token'].value = bridge.token || '';
  $('#bridgeEnabled').checked = !!bridge.enabled;
  refreshBridge();
}

// ---------- 本机桥接：本机服务、给 AI 编程工具的参考提示词与 MCP 接入 ----------
function bridgePort() {
  try { return S.bridgeServer?.port || Number(new URL($('#settingsForm').elements['bridge.url'].value).port) || DEFAULT_PORT; } catch { return DEFAULT_PORT; }
}
const devPrompt = () => buildPrompt({ kind: 'mcp', port: bridgePort() });
function copyText(text, okMsg = $t('common.copied'), ms) {
  navigator.clipboard.writeText(text).then(() => toast(okMsg, false, ms), () => toast($t('devapi.copyFailed'), true));
}

function setupBridgeUi() {
  // 勾选即生效（不用再点保存）：插件经本机消息启动服务并取得 token
  $('#bridgeEnabled').addEventListener('change', async (e) => {
    S.settings = await call('saveSettings', { settings: { bridge: { enabled: e.target.checked } } });
    if (e.target.checked) await call('bridgeCheck', { takeOver: true });
    syncBridgeFields();
  });
  $('#btnBridgeCheck').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    await call('bridgeCheck', { takeOver: true }).catch(() => {});
    await refreshBridge();
    btn.disabled = false;
    toast($('#bridgeState').textContent);
  });
  $('#btnDownloadBridge').addEventListener('click', async () => {
    if (await runServiceDownload(call, installMsg)) await refreshBridge();
  });
  $('#btnOpenDownloads').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads' }));
  $('#btnCopyInstall').addEventListener('click', () => copyText(S.installCmd || ''));
  $('#btnCopyPrompt').addEventListener('click', () => copyText(devPrompt()));
  // 接入命令：地址 + token（各系统相同）；还没取得 token 时提示先启用本机桥接、安装本机服务
  $('#btnCopyMcp').addEventListener('click', () => {
    const token = S.settings?.bridge?.token;
    if (!token) { toast($t('dev.needService'), true, 5000); return; }
    copyText(mcpSnippets({ port: bridgePort(), token })[0].text);
  });
  $('#btnDevApi').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('ui/devapi.html') }));
  $('#promptPreview').closest('details').addEventListener('toggle', (e) => { if (e.target.open) $('#promptPreview').textContent = devPrompt(); });
  // 等待安装：显示安装框时每 5 秒检测一次，在终端装好后自动连上
  setInterval(() => {
    if (!document.hidden && !$('#installBox').hidden) call('bridgeCheck').then(refreshBridge, () => {});
  }, 5000);
}

// ---------- 目标标签页 ----------
async function refreshTabs() {
  const tabs = await call('tabs').catch(() => []);
  const sel = $('#tabSel');
  const prev = sel.value;
  // 正被 AI 操作的标签页标上是谁（运行时会问要不要接管）；你接管的标 ✋
  const who = (t) => (!t.owner ? '' : t.user ? '✋ ' : `🤖 ${t.owner} · `);
  sel.innerHTML = `<option value="">${esc($t('panel.targetActive'))}</option><option value="@browser">${esc($t('scope.browser'))}</option><option value="@sites"></option>` + tabs.map((t) => `<option value="${t.id}">${esc(who(t) + (t.title || t.url || '').slice(0, 40))}</option>`).join('');
  if (tabs.some((t) => String(t.id) === prev)) sel.value = prev;
  if (sel.value === '' || sel.value.startsWith('@')) { if (prev.startsWith('@') || !prev) syncScopeSel(); }
  const opt = $('option[value="@sites"]', sel);
  if (!opt.textContent) opt.textContent = $t('scope.sites');
}

// 设置页：哪些标签页正被谁占着，可以逐个释放
async function refreshTagList() {
  const box = $('#tagList');
  const list = await call('tabTags').catch(() => []);
  if (!list.length) { box.innerHTML = `<p class="hint">${esc($t('tags.none'))}</p>`; return; }
  box.innerHTML = list.map((g) => `<div class="tagrow" data-tab="${g.tabId}"><span class="who">${g.user ? '✋' : '🤖'} ${esc(g.owner)}</span>` +
    `<span class="what" title="${esc(g.url)}">${esc(g.title || g.url)}</span>` +
    `<span class="muted">${esc(g.running ? $t('tags.running') : $t('tags.idleFor', { ago: g.ago }))}</span>` +
    `<button type="button" class="btn ghost" data-release="${g.tabId}">${esc($t('tags.release'))}</button></div>`).join('');
}

async function releaseTag(e) {
  const b = e.target.closest('[data-release]');
  if (!b) return;
  try {
    await call('releaseTab', { tabId: Number(b.dataset.release) });
    toast($t('tags.released'));
  } catch (err) {
    toast(err.message, true);
  }
  refreshTagList();
}

// 标签变了（AI 占用 / 释放）：更新底栏的标签页列表和设置页的占用列表。运行中会频繁变化，合并成一次
let tagsTimer;
function onTagsChanged() {
  clearTimeout(tagsTimer);
  tagsTimer = setTimeout(() => {
    refreshTabs();
    if (S.tab === 'settings') refreshTagList();
  }, 300);
}

// ---------- 导入导出 / 菜单 ----------
async function onMenu(act) {
  $('#flowMenu').hidden = true;
  switch (act) {
    case 'import': $('#fileInput').click(); break;
    case 'export': download(`${S.flow.name}.json`, JSON.stringify(S.flow, null, 2)); break;
    case 'exportAll': download('browserbot-flows.json', JSON.stringify(await call('exportFlows', {}), null, 2)); break;
    case 'duplicate': {
      S.flow = { ...structuredClone(S.flow), id: genId(), name: S.flow.name + $t('panel.copySuffix') };
      renderFlow();
      await save(true);
      break;
    }
    case 'openTab': chrome.tabs.create({ url: chrome.runtime.getURL('ui/panel.html?mode=tab') }); break;
    case 'organize': openOrganizer(); break;
    case 'devapi': chrome.tabs.create({ url: chrome.runtime.getURL('ui/devapi.html') }); break;
    case 'examples': {
      const added = await call('restoreExamples');
      await loadFlows();
      toast(added.length ? $t('panel.examplesRestored', { n: added.length, names: added.join($t('common.enumSep')) }) : $t('panel.examplesAllThere'));
      break;
    }
    case 'delete': {
      if (!(await confirmAsk($t('panel.deleteConfirm', { name: S.flow.name }), $t('common.delete')))) return;
      await call('deleteFlow', { id: S.flow.id });
      S.flow = null;
      localStorage.removeItem('bb.lastFlow');
      await loadFlows();
      break;
    }
  }
}

async function onImport(file) {
  try {
    const data = JSON.parse(await file.text());
    const saved = await call('importFlows', { data });
    await loadFlows(saved[0]?.id);
    toast($t('panel.imported', { n: saved.length }));
  } catch (e) {
    toast($t('panel.importFailed') + e.message, true);
  }
}

// ---------- 初始化 ----------
function setupPanel() {
  if (new URLSearchParams(location.search).get('mode') === 'tab') document.body.classList.add('tabmode');
  paintIcons();
  waiting(true);
  $('#retryBackground').addEventListener('click', () => { client.close(); client.connect(); });
  $('#locHelp').textContent = tOr('locatorHelp', LOCATOR_HELP);
  fillLangOptions();
  setupUpdates(call);
  setupBridgeUi();

  $('#tabs').addEventListener('click', (e) => { const t = e.target.closest('[data-tab]'); if (t) switchTab(t.dataset.tab); });
  document.addEventListener('click', (e) => {
    const g = e.target.closest('[data-goto]');
    if (g) switchTab(g.dataset.goto);
    if (!e.target.closest('.menu-wrap')) $('#flowMenu').hidden = true;
  });
  $('#flowSel').addEventListener('change', (e) => openFlow(e.target.value));
  $('#btnNew').addEventListener('click', () => newFlow());
  $('#btnMenu').addEventListener('click', () => { $('#flowMenu').hidden = !$('#flowMenu').hidden; });
  $('#flowMenu').addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) onMenu(b.dataset.act); });
  $('#fileInput').addEventListener('change', (e) => { if (e.target.files[0]) onImport(e.target.files[0]); e.target.value = ''; });

  $('#flowName').addEventListener('input', (e) => { S.flow.name = e.target.value || $t('dsl.untitled'); save(); });
  $('#varsText').addEventListener('change', (e) => {
    const vars = {};
    for (const line of e.target.value.split('\n')) {
      const m = line.match(/^\s*([^=\s]+)\s*=\s*(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      try { v = JSON.parse(v); } catch { /* 字符串 */ }
      vars[m[1]] = v;
    }
    S.flow.vars = vars;
    $('#varsCount').textContent = Object.keys(vars).length ? `(${Object.keys(vars).length})` : '';
    save();
  });

  for (const id of ['#schedOn', '#schedMode', '#schedEvery', '#schedAt', '#schedClose']) $(id).addEventListener('change', onScheduleChange);
  $('#btnCsv').addEventListener('click', () => $('#csvInput').click());
  $('#csvInput').addEventListener('change', (e) => { if (e.target.files[0]) onCsv(e.target.files[0]); e.target.value = ''; });

  const list = $('#stepList');
  list.addEventListener('input', onStepInput);
  list.addEventListener('change', onStepInput);
  list.addEventListener('click', onStepClick);
  setupDrag();
  $('#btnAddStep').addEventListener('click', () => {
    const at = S.sel >= 0 ? S.sel + 1 : S.flow.steps.length;
    S.flow.steps.splice(at, 0, { cmd: 'click', target: '', value: '' });
    S.sel = at;
    S.open.clear();
    renderSteps();
    save();
    $(`.step[data-i="${at}"] .target`)?.focus();
  });

  $('#quickAdd').addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) quickAdd(b.dataset.q); });
  $('#recPause').addEventListener('click', () => call('recPause', { on: !S.recPaused }));
  $('#recUndo').addEventListener('click', () => call('recUndo'));
  $('#recPanel').addEventListener('click', (e) => {
    const as = e.target.closest('[data-recpick]')?.dataset.recpick;
    if (as) call('recPick', { as }).then(() => setStatus($t('panel.pickingHint'), 'rec'), (err) => toast(err.message, true));
  });
  $('#recTry').addEventListener('click', () => runFlow());
  $('#recSched').addEventListener('click', () => { $('#schedBox').open = true; $('#schedBox').scrollIntoView({ block: 'nearest' }); });
  $('#recClose').addEventListener('click', hideRecDone);
  $('#btnSites').addEventListener('click', askSites);

  $('#btnRun').addEventListener('click', () => runFlow());
  $('#btnStop').addEventListener('click', () => call('stop', { runId: S.runId }));
  $('#btnPause').addEventListener('click', () => call(S.status.paused ? 'resume' : 'pause', { runId: S.runId }));
  $('#btnStep').addEventListener('click', () => call('step', { runId: S.runId }));
  $('#btnRec').addEventListener('click', toggleRec);
  $('#btnPick').addEventListener('click', () => startPick(null));
  $('#engineSel').addEventListener('change', (e) => call('saveSettings', { settings: { engine: e.target.value } }).then((s) => { S.settings = s; fillSettings(); }));

  $('#btnApplyJson').addEventListener('click', applyJson);
  $('#btnFormatJson').addEventListener('click', () => { try { $('#jsonText').value = JSON.stringify(JSON.parse($('#jsonText').value), null, 2); } catch (e) { $('#jsonMsg').textContent = e.message; } });
  $('#btnCopyJson').addEventListener('click', () => navigator.clipboard.writeText($('#jsonText').value).then(() => toast($t('common.copied'))));

  $('#btnAiGen').addEventListener('click', aiGenerate);
  $('#btnAiAgent').addEventListener('click', aiAgent);
  $('#aiInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); aiGenerate(); } });

  $('#btnClearLog').addEventListener('click', () => { S.logs = []; $('#logList').innerHTML = ''; });
  $('#varSel').addEventListener('change', renderData);
  $('#btnExportCsv').addEventListener('click', () => exportVar('csv'));
  $('#btnExportJson').addEventListener('click', () => exportVar('json'));

  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#settingsForm').elements.engine.addEventListener('change', refreshNative);
  $('#btnNativeTrust').addEventListener('click', requestNativeTrust);
  $('#settingsForm').elements['ai.provider'].addEventListener('change', (e) => {
    const f = $('#settingsForm').elements;
    const preset = { anthropic: ['https://api.anthropic.com', 'claude-opus-5-5'], openai: ['https://api.openai.com/v1', ''] }[e.target.value];
    if (preset) { f['ai.baseUrl'].value = preset[0]; f['ai.model'].value = preset[1]; }
    toggleProviderFields();
  });
  $('#settingsForm').elements['ai.openaiApi'].addEventListener('change', toggleProviderFields);
  $('#settingsForm').elements['ai.baseUrl'].addEventListener('change', toggleProviderFields);
  $('#btnAiTest').addEventListener('click', async () => {
    await saveSettings();
    $('#aiTestMsg').textContent = $t('settingsUi.testing');
    try {
      const r = await call('aiTest');
      $('#aiTestMsg').textContent = $t('settingsUi.testOk', { api: r.api, model: r.model });
    } catch (e) {
      $('#aiTestMsg').textContent = '✗ ' + e.message;
    }
  });
  $('#btnCacheTest').addEventListener('click', async () => {
    await saveSettings();
    $('#aiTestMsg').textContent = $t('settingsUi.cacheTesting');
    try {
      const r = await call('aiCacheTest');
      const u = r.second;
      $('#aiTestMsg').textContent = r.hit
        ? $t('settingsUi.cacheHit', { api: r.api, input: u.input, hit: u.cacheRead })
        : $t('settingsUi.cacheMiss', { api: r.api, reason: r.cacheEnabled ? $t('settingsUi.cacheMaybeUnsupported') : $t('settingsUi.cacheDisabled'), write: r.first.cacheWrite });
    } catch (e) {
      $('#aiTestMsg').textContent = '✗ ' + e.message;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!$('#backgroundWait').hidden) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(true); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && S.tab !== 'ai') { e.preventDefault(); runFlow(); }
  });

  $('#tabSel').addEventListener('focus', refreshTabs);
  $('#tabSel').addEventListener('change', onTargetChange);
  $('#tagList').addEventListener('click', releaseTag);
  chrome.tabs.onActivated.addListener(() => { if (loaded) refreshTabs(); });

  setupWorkflowUi();
  setupMonitorUi();
  setupOrganizer();
  client.connect();
}

// DOM 事件只绑定一次。初次加载中断时从头读，正常使用中断线时保留未提交的设置和编辑内容。
async function loadPanel() {
  if (!loaded) {
    S.settings = await call('getSettings');
    fillSettings();
  } else {
    await syncBridgeFields();
    refreshNative();
    refreshSilent();
  }
  await loadFlows();
  await refreshTabs();
  const st = await call('state');
  if (st.running) {
    S.runId = st.running.id;
    S.runFlowId = st.running.flowId;
    setRunning(true, st.running.status === 'paused');
    setStatus($t('panel.runningPrefix') + st.running.name, 'running');
  } else if (S.status.running) {
    S.runId = S.batch = null;
    setRunning(false);
    $('#uploadProgress').hidden = true;
    setStatus($t('panel.ready'));
  }
  if (st.recording) { // 录制中关掉又打开了面板：接着录进原来的流程
    if (st.recording.flowId && S.flow?.id !== st.recording.flowId) await loadFlows(st.recording.flowId);
    S.recBase = Math.min(st.recording.base || 0, S.flow.steps.length);
    S.flow.steps = [...S.flow.steps.slice(0, S.recBase), ...st.recording.steps];
    renderSteps();
    setRec(true);
    showRecInfo({ n: st.recording.steps.length, paused: st.recording.paused });
  } else if (S.recording) setRec(false);
  const first = !loaded;
  loaded = true;
  waiting(false);
  if (first && !st.running && !st.recording) setStatus($t('panel.ready'));
  renderBridge(st);
  refreshDatasets().catch(() => {});
  if (first && location.hash === '#settings') switchTab('settings');
  const { bbRestarted } = await chrome.storage.session.get('bbRestarted').catch(() => ({}));
  if (bbRestarted) { toast(bbRestarted, false, 8000); chrome.storage.session.remove('bbRestarted'); }
}

setupPanel();

// ---------- 片段 / 工作流约定 ----------
const KIND_LABEL = { segment: $t('common.segmentCap'), workflow: $t('common.workflowCap') };

function varListText(list, withDefault) {
  return (list || []).map((p) => `${p.name}${withDefault && p.default !== undefined ? ' = ' + (typeof p.default === 'string' ? p.default : JSON.stringify(p.default)) : ''}${p.desc ? ' # ' + p.desc : ''}`).join('\n');
}

function parseVarList(text, withDefault) {
  return text.split('\n').map((line) => {
    const [main, ...rest] = line.split('#');
    const desc = rest.join('#').trim();
    const m = main.match(/^\s*([^=\s]+)\s*(?:=\s*(.*?))?\s*$/);
    if (!m) return null;
    const o = { name: m[1] };
    if (desc) o.desc = desc;
    if (withDefault && m[2] !== undefined && m[2] !== '') {
      let v = m[2];
      try { v = JSON.parse(v); } catch { /* 字符串 */ }
      o.default = v;
    }
    return o;
  }).filter(Boolean);
}

function renderContract() {
  const f = S.flow;
  $('#kindSel').value = f.kind || '';
  $('#goalText').value = f.goal || '';
  $('#startUrl').value = f.startUrl || '';
  $('#paramsText').value = varListText(f.params, true);
  $('#outputsText').value = varListText(f.outputs, false);
  $('#kindLabel').textContent = f.kind ? `(${KIND_LABEL[f.kind]}${f.params?.length ? ` · ${$t('contract.in')} ${f.params.map((p) => p.name).join(',')}` : ''}${f.outputs?.length ? ` · ${$t('contract.out')} ${f.outputs.map((p) => p.name).join(',')}` : ''})` : '';
  $$('#contractBox [data-kind]').forEach((el) => { el.hidden = el.dataset.kind !== (f.kind || ''); });
  if (f.kind) $('#contractBox').open = true;
}

function onContractChange() {
  const f = S.flow;
  const kind = $('#kindSel').value;
  if (kind) f.kind = kind; else delete f.kind;
  const set = (k, v) => { if (v && (!Array.isArray(v) || v.length)) f[k] = v; else delete f[k]; };
  set('goal', $('#goalText').value.trim());
  set('startUrl', $('#startUrl').value.trim());
  const secret = new Set((f.params || []).filter((p) => p.secret).map((p) => p.name));
  set('params', parseVarList($('#paramsText').value, true).map((p) => (secret.has(p.name) ? { ...p, secret: true } : p)));
  set('outputs', parseVarList($('#outputsText').value, false));
  renderContract();
  save();
}

function contractOf(f) {
  return { goal: f.goal || f.desc || f.name, startUrl: f.startUrl, params: f.params || [], outputs: f.outputs || [] };
}

async function segGenerate() {
  const f = S.flow;
  if (!f.goal) return toast($t('panel.needGoal'), true);
  setStatus($t('panel.segGenerating'), 'running');
  try {
    const g = await call('aiGenerate', { task: f.goal, contract: contractOf(f), useSnapshot: true, tabId: targetTabId() });
    setStatus($t('panel.ready'));
    if (f.steps.length && !(await confirmAsk($t('panel.segReplaceConfirm', { n: g.steps.length, old: f.steps.length })))) return;
    f.steps = g.steps;
    S.stepState = {};
    renderSteps();
    save();
    toast($t('panel.segGenerated', { n: g.steps.length }) + (g.usage ? ' (' + usageText(g.usage) + ')' : ''));
  } catch (e) {
    setStatus($t('panel.ready'));
    toast(e.message, true, 5000);
  }
}

async function segCompile() {
  const f = S.flow;
  if (!f.goal) return toast($t('panel.needGoal'), true);
  if (!(await confirmAsk($t('panel.compileConfirm')))) return;
  await save(true);
  try {
    const r = await call('aiCompileSegment', { id: f.id, tabId: targetTabId() });
    await openFlow(f.id);
    toast($t('panel.compiled', { n: r.steps.length }) + (r.missingOutputs.length ? $t('panel.compiledMissing', { names: r.missingOutputs.join(',') }) : ''), !!r.missingOutputs.length, 6000);
  } catch (e) {
    toast(e.message, true, 6000);
  }
}

// ---------- 断点续跑 ----------
async function refreshCheckpoint() {
  const c = S.flow ? await call('getCheckpoint', { flowId: S.flow.id }).catch(() => null) : null;
  const bar = $('#ckptBar');
  bar.hidden = !c;
  if (!c) return;
  const loop = c.loops?.length ? $t('ckpt.loop', { n: c.loops[c.loops.length - 1].i + 1 }) : '';
  const when = new Date(c.at).toLocaleString(getLang());
  $('#ckptText').textContent = $t(c.status === 'stopped' ? 'ckpt.stopped' : 'ckpt.interrupted', { n: c.pc + 1, loop, when }) + (c.error ? $t('common.colon') + c.error.slice(0, 80) : '');
}

async function resumeRun() {
  try {
    S.stepState = {};
    renderSteps();
    await call('run', { flowId: S.flow.id, resume: true, tabId: targetTabId(), settings: { engine: $('#engineSel').value } });
  } catch (e) {
    toast(e.message, true, 5000);
  }
}

// ---------- 流程图（由结构自动生成，片段可展开） ----------
function buildTree(steps) {
  let i = 0;
  const seq = () => {
    const out = [];
    while (i < steps.length) {
      const st = steps[i];
      const b = COMMANDS[st.cmd]?.block;
      if (b === 'close' || b === 'mid') break;
      const idx = i++;
      if (st.disabled) continue;
      if (b === 'open' && st.cmd === 'if') {
        const branches = [{ label: $t('chart.if') + st.value, idx, body: seq() }];
        while (i < steps.length && COMMANDS[steps[i].cmd]?.block === 'mid') {
          const m = steps[i];
          const mi = i++;
          branches.push({ label: m.cmd === 'else' ? $t('chart.else') : $t('chart.elseIf') + m.value, idx: mi, body: seq() });
        }
        if (steps[i]?.cmd === 'end') i++;
        out.push({ type: 'if', idx, branches });
      } else if (b === 'open') {
        const body = seq();
        if (steps[i]?.cmd === 'end') i++;
        out.push({ type: 'loop', idx, step: st, body });
      } else out.push({ type: st.cmd === 'call' ? 'call' : 'step', idx, step: st });
    }
    return out;
  };
  const tree = [];
  while (i < steps.length) {
    tree.push(...seq());
    if (i < steps.length) i++; // 跳过多余的 end / else
  }
  return tree;
}

function stepSummary(st) {
  const t = st.target ? ' ' + st.target : '';
  const v = st.value != null && st.value !== '' ? ' = ' + String(st.value) : '';
  return (st.cmd + t + v).slice(0, 90);
}

function loopLabel(st) {
  if (st.cmd === 'forEach') return $t('chart.forEach', { list: st.target, item: st.value || 'item' });
  if (st.cmd === 'repeat') return $t('chart.repeat', { n: st.value });
  return $t('chart.while', { cond: st.value });
}

async function renderChart() {
  const box = $('#chart');
  if (!S.flow) return;
  const expand = $('#chartExpand').checked;
  const segs = new Map();
  if (expand) {
    for (const st of S.flow.steps) {
      if (st.cmd === 'call' && st.target && !segs.has(st.target)) segs.set(st.target, await call('getFlow', { id: st.target }).catch(() => null));
    }
  }
  const nodeHtml = (n, top, depth) => {
    const di = top ? ` data-i="${n.idx}"` : '';
    const stc = top && S.stepState[n.idx]?.status ? ' st-' + S.stepState[n.idx].status : '';
    if (n.type === 'if') {
      return `<div class="block if"><div class="block-h">◇ ${esc($t('chart.branch'))}</div><div class="branches">${n.branches.map((br) => `<div class="branch"><div class="branch-h"${top ? ` data-i="${br.idx}"` : ''}>${esc(br.label)}</div><div class="seq">${seqHtml(br.body, top, depth) || `<div class="node empty">${esc($t('chart.noOp'))}</div>`}</div></div>`).join('')}</div></div>`;
    }
    if (n.type === 'loop') {
      return `<div class="block loop"><div class="block-h"${di}>${esc(loopLabel(n.step))}</div><div class="seq">${seqHtml(n.body, top, depth)}</div></div>`;
    }
    const st = n.step;
    if (n.type === 'call') {
      const seg = segs.get(st.target);
      const args = st.opts?.args ? Object.entries(st.opts.args).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join($t('common.comma')) : '';
      const outs = seg?.outputs?.map((o) => o.name).join($t('common.comma'));
      const inner = expand && seg && depth < 1 ? `<div class="seq inner">${seqHtml(buildTree(seg.steps), false, depth + 1)}</div>` : '';
      return `<div class="node call${stc}"${di}><div class="call-h">▣ ${esc($t('chart.callTitle', { kind: seg?.kind === 'workflow' ? $t('common.workflowCap') : seg?.kind === 'segment' ? $t('common.segmentCap') : $t('common.flowCap'), name: st.target }))}${seg ? ` <button class="link" data-open="${esc(seg.id)}">${esc($t('chart.open'))}</button>` : ` <span class="err-text">${esc($t('chart.notFound'))}</span>`}</div>${args || outs || st.value ? `<div class="small mono">${args ? esc($t('chart.inputs')) + esc(args) : ''}${outs ? ' → ' + esc($t('chart.outputs')) + esc(outs) : ''}${st.value ? ' → ' + esc($t('chart.storeIn')) + esc(st.value) : ''}</div>` : ''}${seg?.goal ? `<div class="small muted">${esc(seg.goal)}</div>` : ''}${inner}</div>`;
    }
    const cat = COMMANDS[st.cmd]?.cat || 'data';
    return `<div class="node cat-${cat}${stc}"${di}><span class="cmdname">${esc(st.cmd)}</span> <span class="mono">${esc(stepSummary(st).slice(st.cmd.length))}</span>${st.comment ? `<div class="small muted">${esc(st.comment)}</div>` : ''}</div>`;
  };
  const seqHtml = (nodes, top, depth) => nodes.map((n) => nodeHtml(n, top, depth)).join('');
  const tree = buildTree(S.flow.steps);
  const kind = S.flow.kind ? KIND_LABEL[S.flow.kind] + $t('common.colon') : '';
  box.innerHTML = `<div class="seq root"><div class="node terminal">${esc($t('chart.start'))} · ${esc(kind + S.flow.name)}${S.flow.params?.length ? `<div class="small">${esc($t('chart.inputs'))}${esc(S.flow.params.map((p) => p.name).join($t('common.comma')))}</div>` : ''}</div>${seqHtml(tree, true, 0) || `<div class="node empty">${esc($t('chart.noSteps'))}</div>`}<div class="node terminal">${esc($t('chart.end'))}${S.flow.outputs?.length ? ` · ${esc($t('chart.outputs'))}${esc(S.flow.outputs.map((o) => o.name).join($t('common.comma')))}` : ''}</div></div>`;
}

function toMermaid(flow) {
  let n = 0;
  const lines = ['flowchart TD'];
  const id = () => 'n' + n++;
  const label = (t) => String(t).replace(/["\[\]{}()<>|#;]/g, ' ').slice(0, 48);
  const seq = (nodes) => {
    let first = null, lasts = null;
    for (const node of nodes) {
      const r = one(node);
      if (!r.first) continue;
      if (!first) first = r.first;
      if (lasts) for (const l of lasts) lines.push(`  ${l} --> ${r.first}`);
      lasts = r.lasts;
    }
    return { first, lasts: lasts || [] };
  };
  const one = (node) => {
    if (node.type === 'if') {
      const d = id();
      lines.push(`  ${d}{"${label(node.branches[0].label)}"}`);
      const lasts = [];
      node.branches.forEach((b, k) => {
        const r = seq(b.body);
        if (r.first) { lines.push(`  ${d} -->|${k === 0 ? $t('chart.yes') : label(b.label)}| ${r.first}`); lasts.push(...r.lasts); }
      });
      if (!node.branches.some((b) => b.label === $t('chart.else'))) lasts.push(d);
      return { first: d, lasts };
    }
    if (node.type === 'loop') {
      const h = id();
      lines.push(`  ${h}{{"${label(loopLabel(node.step))}"}}`);
      const r = seq(node.body);
      if (r.first) { lines.push(`  ${h} --> ${r.first}`); for (const l of r.lasts) lines.push(`  ${l} -.-> ${h}`); }
      return { first: h, lasts: [h] };
    }
    const x = id();
    lines.push(node.type === 'call' ? `  ${x}[["${label($t('chart.segPrefix') + node.step.target)}"]]` : `  ${x}["${label(stepSummary(node.step))}"]`);
    return { first: x, lasts: [x] };
  };
  const start = id();
  lines.push(`  ${start}(["${label($t('chart.start') + ' ' + flow.name)}"])`);
  const r = seq(buildTree(flow.steps));
  const end = id();
  lines.push(`  ${end}(["${label($t('chart.end'))}"])`);
  if (r.first) { lines.push(`  ${start} --> ${r.first}`); for (const l of r.lasts) lines.push(`  ${l} --> ${end}`); } else lines.push(`  ${start} --> ${end}`);
  return lines.join('\n');
}

function onChartClick(e) {
  const open = e.target.closest('[data-open]');
  if (open) { $('#flowSel').value = open.dataset.open; openFlow(open.dataset.open); return; }
  const node = e.target.closest('[data-i]');
  if (!node) return;
  const i = Number(node.dataset.i);
  switchTab('steps');
  S.sel = i;
  S.open.add(i);
  renderSteps();
  $(`.step[data-i="${i}"]`)?.scrollIntoView({ block: 'center' });
}

// ---------- AI：长需求拆解为工作流 ----------
async function aiPlan() {
  const task = $('#aiInput').value.trim();
  if (!task) return;
  addMsg('user', '🧩 ' + esc(task));
  const m = addMsg('ai', `<span class="thinking">${esc($t('chat.planning'))}</span>`);
  $('#btnAiPlan').disabled = true;
  try {
    const plan = await call('aiPlan', { task, useSnapshot: $('#aiSnap').checked, tabId: targetTabId() });
    showPlan(m, plan);
    $('#aiInput').value = '';
  } catch (e) {
    m.className = 'msg err';
    m.textContent = e.message;
  } finally {
    $('#btnAiPlan').disabled = false;
    scrollChat();
  }
}

// 片段 + 工作流方案卡片（拆解需求、梳理已有流程共用）：确认后才创建，不改动原流程
function showPlan(m, plan) {
  const flowName = (id) => S.flows.find((f) => f.id === id)?.name || id;
  m.classList.add('plan');
  const list = (title, items, cls = 'muted') => (items?.length ? `<div class="small ${cls}" style="margin-top:6px">${esc(title)}<ul>${items.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : '');
  m.innerHTML = `<b>${esc(plan.name)}</b>${plan.desc ? ' — ' + esc(plan.desc) : ''}
    ${plan.summary ? `<div class="small" style="margin-top:6px">${esc($t('org.summary'))}${esc(plan.summary)}</div>` : ''}
    <div class="small muted" style="margin-top:6px">${esc($t('chat.planSegments', { n: plan.segments.length }))}</div>
    <ol>${plan.segments.map((sg) => `<li><b>${esc(sg.name)}</b> <span class="muted">${esc(sg.goal)}</span>${sg.inputs.length ? `<br><span class="muted">${esc($t('chart.inputs'))}${esc(sg.inputs.map((p) => p.name).join(', '))}</span>` : ''}${sg.outputs.length ? ` <span class="muted">→ ${esc($t('chart.outputs'))}${esc(sg.outputs.map((p) => p.name).join(', '))}</span>` : ''}${sg.steps.length ? ` <span class="muted">${esc($t('chat.planStepsReady', { n: sg.steps.length }))}</span>` : ` <span class="muted">${esc($t('chat.planStepsPending'))}</span>`}${sg.from?.length ? `<br><span class="muted">${esc($t('org.from'))}${esc(sg.from.map(flowName).join(', '))}</span>` : ''}</li>`).join('')}</ol>
    <div class="small muted">${esc($t('chat.planWorkflow'))}</div>${stepsPreview(plan.workflow)}
    ${list($t('org.notes'), plan.notes, '')}${list($t('org.issues'), plan.issues, 'err-text')}
    ${plan.usage ? `<div class="small muted">${esc($t('chat.usage'))}${esc(usageText(plan.usage))}</div>` : ''}
    <div class="row-btns"><button class="btn primary" data-x="create">${esc($t('chat.planCreate'))}</button></div>`;
  m.addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-x]')?.dataset.x !== 'create') return;
    try {
      const r = await call('createFromPlan', { plan });
      await loadFlows(r.workflowId);
      switchTab('chart');
      const pending = r.segments.filter((x) => x.pending).length;
      toast($t('chat.planCreated', { name: r.workflowName, n: r.segments.length }) + (pending ? $t('chat.planPendingSegs', { n: pending }) : ''), false, 6000);
    } catch (e) {
      toast(e.message, true);
    }
  });
}

// 步骤写入的变量：保存为片段时作为输出，工作流串联时按名称传给后面的片段
function outputsOf(steps) {
  const names = [];
  for (const s of steps) {
    const n = ['extract', 'scrape', 'request', 'waitPacket', 'aiExtract', 'cookies', 'loadVar'].includes(s.cmd) ? s.value : s.cmd === 'set' ? s.target : '';
    if (n && /^[A-Za-z_$][\w$]*$/.test(n) && !names.includes(n)) names.push(n);
  }
  return names.map((name) => ({ name }));
}

// ---------- 串联与梳理：按顺序串联为工作流（不用 AI），或让 AI 重新梳理成片段 + 工作流 ----------
function openOrganizer() {
  const kindLabel = (k) => (k === 'segment' ? $t('common.segmentCap') : k === 'workflow' ? $t('common.workflowCap') : $t('common.flowCap'));
  $('#orgList').innerHTML = S.flows.map((f) => `<div class="org-row" data-id="${esc(f.id)}"><label class="chk"><input type="checkbox" ${f.id === S.flow?.id ? 'checked' : ''}><span class="kind k-${esc(f.kind || 'flow')}">${esc(kindLabel(f.kind))}</span> ${esc(f.name)} <span class="muted small">(${f.steps})</span></label><button type="button" class="ico" data-mv="-1" title="${esc($t('step.up'))}" data-icon="up"></button><button type="button" class="ico" data-mv="1" title="${esc($t('step.down'))}" data-icon="down"></button></div>`).join('');
  paintIcons($('#orgList'));
  updateOrgCount();
  $('#orgDlg').returnValue = '';
  $('#orgDlg').showModal();
}

// 函数声明（会提升）：init() 运行时这里的 const 还没初始化
function orgSelected() {
  return $$('#orgList .org-row').filter((r) => $('input', r).checked).map((r) => r.dataset.id);
}

function updateOrgCount() {
  $('#orgCount').textContent = $t('org.selected', { n: orgSelected().length });
}

function setupOrganizer() {
  for (const id of ['#btnOrg', '#btnAiOrg']) $(id).addEventListener('click', openOrganizer);
  $('#orgList').addEventListener('change', updateOrgCount);
  $('#orgList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mv]');
    if (!b) return;
    const row = b.closest('.org-row');
    if (b.dataset.mv === '-1') row.previousElementSibling?.before(row);
    else row.nextElementSibling?.after(row);
  });
  // 选择不够时不关闭对话框，在对话框里提示
  $('#orgForm').addEventListener('submit', (e) => {
    const v = e.submitter?.value;
    const n = orgSelected().length;
    if ((v === 'chain' && n < 2) || (v === 'ai' && n < 1)) {
      e.preventDefault();
      $('#orgCount').textContent = n ? $t('org.needTwo') : $t('org.noneSelected');
    }
  });
  $('#orgDlg').addEventListener('close', async () => {
    const act = $('#orgDlg').returnValue;
    const ids = orgSelected();
    if (act === 'chain') {
      try {
        const r = await call('chainFlows', { flowIds: ids });
        await loadFlows(r.id);
        switchTab('chart');
        toast($t('org.chained', { name: r.name, n: r.steps }) + (r.params.length ? $t('org.chainedParams', { names: r.params.join(', ') }) : ''), false, 6000);
      } catch (e) {
        toast(e.message, true, 5000);
      }
    } else if (act === 'ai') reorganize(ids, $('#orgGoal').value.trim());
  });
}

async function reorganize(ids, goal) {
  switchTab('ai');
  const names = ids.map((id) => S.flows.find((f) => f.id === id)?.name || id);
  addMsg('user', esc($t('org.aiAsk', { n: ids.length, names: names.join(', ') })) + (goal ? `<div class="small">${esc(goal)}</div>` : ''));
  const m = addMsg('ai', `<span class="thinking">${esc($t('org.thinking'))}</span>`);
  try {
    showPlan(m, await call('aiReorganize', { flowIds: ids, goal }));
  } catch (e) {
    m.className = 'msg err';
    m.textContent = e.message;
  } finally {
    scrollChat();
  }
}

function setupWorkflowUi() {
  for (const id of ['#kindSel', '#goalText', '#startUrl', '#paramsText', '#outputsText']) $(id).addEventListener('change', onContractChange);
  $('#btnSegGen').addEventListener('click', segGenerate);
  $('#btnSegCompile').addEventListener('click', segCompile);
  $('#btnResume').addEventListener('click', resumeRun);
  $('#btnCkptClear').addEventListener('click', async () => { await call('clearCheckpoint', { flowId: S.flow.id }); refreshCheckpoint(); });
  $('#chart').addEventListener('click', onChartClick);
  $('#chartExpand').addEventListener('change', renderChart);
  $('#btnMermaid').addEventListener('click', () => navigator.clipboard.writeText(toMermaid(S.flow)).then(() => toast($t('chart.mermaidCopied'))));
  $('#btnAiPlan').addEventListener('click', aiPlan);
}

// ---------- 调试提示条警告 ----------
// 确认出现过提示条时才显示；看不看得到「一键重启」取决于本机服务
async function showInfobarWarn() {
  try { if (localStorage.getItem('bb.hideInfobarWarn') === '1') return; } catch { /* 存储不可用 */ }
  const info = await refreshSilent();
  if (!info || info.silent) return;
  $('#infobarText').textContent = $t('silent.warn', { browser: info.name });
  $('#infobarWarn').hidden = false;
}

const COPY_HINT = { mac: 'silent.manualMac', win: 'silent.manualWin', linux: 'silent.manualLinux' };

// 当前浏览器是不是静默启动的、能不能一键重启；更新设置页和警告里的文字与命令
async function refreshSilent() {
  const info = await call('browserInfo').catch(() => null);
  if (!info) return null;
  S.browser = info;
  const vars = { browser: info.name };
  $$('.silent-cmd').forEach((el) => { el.textContent = info.command; });
  $('#manualHint').textContent = $t(COPY_HINT[info.os], vars);
  const need = info.service === 'ready' ? '' : $t(info.service === 'old' ? 'silent.needUpdate' : 'silent.needService');
  $('#restartHint').textContent = need;
  $('#restartHint').hidden = !need;
  $('#btnRestart').textContent = need ? $t('silent.install') : $t('silent.restart');
  $('#silentState').textContent = info.silent ? $t('silent.on', vars) : info.silent === false ? $t('silent.off', vars) : need;
  $('#btnRestart2').hidden = info.silent !== false;
  $('#iconHint').textContent = $t('silent.iconHint', vars);
  return info;
}

// 带用户去设置页的「本机桥接」安装或更新服务
async function goInstallService(message) {
  if (!S.settings.bridge.enabled) { // 启用后设置页会显示下载和安装步骤
    S.settings = await call('saveSettings', { settings: { bridge: { enabled: true } } });
    await syncBridgeFields();
  }
  switchTab('settings');
  $('#bridgeEnabled').scrollIntoView({ block: 'center' });
  toast(message, false, 6000);
}

// 桌面图标：双击就静默打开浏览器，或确认后静默重启
async function makeIcon() {
  const info = await call('browserInfo', { fresh: true }).catch(() => null);
  if (!info || info.service === 'missing') return goInstallService($t('silent.iconNeedService'));
  $('#btnIcon').disabled = true;
  try {
    const { file } = await call('makeShortcut');
    toast($t('silent.iconDone', { file }), false, 10000);
  } catch (e) {
    toast(e.message, true, 8000);
  } finally {
    $('#btnIcon').disabled = false;
  }
}

async function restartBrowser() {
  const info = await call('browserInfo', { fresh: true }).catch(() => null);
  if (info?.service !== 'ready') return goInstallService($t(info?.service === 'old' ? 'silent.needUpdate' : 'silent.needService'));
  if (!(await confirmAsk($t('silent.confirm', { browser: info.name }), $t('silent.restart')))) return;
  $('#btnRestart').disabled = $('#btnRestart2').disabled = true;
  try {
    await save(true);
    toast($t('silent.restarting', { browser: info.name }), false, 60000);
    await call('restartBrowser');
  } catch (e) {
    $('#btnRestart').disabled = $('#btnRestart2').disabled = false;
    toast(e.message, true, 6000);
  }
}

// ---------- 持久数据集 ----------
async function refreshDatasets(prefer) {
  const list = await call('listDatasets').catch(() => []);
  const sel = $('#dsSel');
  const prev = prefer || sel.value;
  sel.innerHTML = list.length ? list.map((d) => `<option value="${esc(d.name)}">${esc(d.name)} (${d.rows})</option>`).join('') : `<option value="">${esc($t('panel.none'))}</option>`;
  if (list.some((d) => d.name === prev)) sel.value = prev;
  await renderDataset();
}

async function renderDataset() {
  const name = $('#dsSel').value;
  if (!name) return;
  renderValue($('#dsView'), await call('getDataset', { name }));
}

function setupMonitorUi() {
  $$('[data-copy-cmd]').forEach((b) => b.addEventListener('click', () => copyText(S.browser?.command || '', $t('panel.cmdCopied'))));
  $('#btnRestart').addEventListener('click', restartBrowser);
  $('#btnRestart2').addEventListener('click', restartBrowser);
  $('#btnIcon').addEventListener('click', makeIcon);
  $('#btnCloseWarn').addEventListener('click', () => { $('#infobarWarn').hidden = true; });
  $('#btnHideWarn').addEventListener('click', () => {
    $('#infobarWarn').hidden = true;
    try { localStorage.setItem('bb.hideInfobarWarn', '1'); } catch { /* 存储不可用 */ }
  });
  $('#dsSel').addEventListener('change', renderDataset);
  const exportDs = async (fmt) => {
    const name = $('#dsSel').value;
    if (!name) return toast($t('panel.noDataset'), true);
    const rows = await call('getDataset', { name });
    if (fmt === 'csv') download(`${name}.csv`, '\ufeff' + toCSV(rows), 'text/csv;charset=utf-8');
    else download(`${name}.json`, JSON.stringify(rows, null, 2));
  };
  $('#btnDsCsv').addEventListener('click', () => exportDs('csv'));
  $('#btnDsJson').addEventListener('click', () => exportDs('json'));
  $('#btnDsClear').addEventListener('click', async () => {
    const name = $('#dsSel').value;
    if (!name || !(await confirmAsk($t('panel.clearDatasetConfirm', { name })))) return;
    await call('clearDataset', { name });
    refreshDatasets();
  });
}

// ---------- 确认 / 输入框 ----------
// 对话框的结果在点按钮（表单 submit，带按钮的 value）或按 Esc（cancel）时立即取得，read() 同时读出输入内容。
// 不等 close 事件：它稍后才派发，关掉后马上又打开同一个对话框时，上一次的 close 会被新的一次收到、当成「取消」
function dialogResult(dlg, read = () => null) {
  dlg.finish?.('cancel'); // 上一次没有正常结束（例如被代码关掉）：先了结
  const form = dlg.querySelector('form');
  return new Promise((resolve) => {
    const finish = (value) => {
      form.removeEventListener('submit', onSubmit);
      dlg.removeEventListener('cancel', onCancel);
      dlg.finish = null;
      resolve({ value: value || 'cancel', data: read() });
    };
    const onSubmit = (e) => finish(e.submitter?.value);
    const onCancel = () => finish('cancel');
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('cancel', onCancel);
    dlg.finish = finish;
  });
}

// 面板自己的对话框，不用浏览器原生 confirm / prompt：后者在有的浏览器侧边栏里不显示，直接当作「取消」。
// buttons: [{ value, label, primary? }]；返回点击的 value（Esc / 取消为 'cancel'），有 input 时同时返回输入内容
async function ask({ title = '', message = '', input = null, buttons }) {
  const dlg = $('#askDlg');
  $('#askTitle').textContent = title;
  $('#askTitle').hidden = !title;
  $('#askMsg').textContent = message;
  const inp = $('#askInput');
  inp.hidden = input == null;
  inp.value = input ?? '';
  inp.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = buttons.find((b) => b.primary)?.value || 'ok';
    dlg.finish?.(v);
    dlg.close(v);
  };
  $('#askBtns').innerHTML = buttons.map((b) => `<button class="btn ${b.primary ? 'primary' : 'ghost'}" value="${esc(b.value)}" type="submit">${esc(b.label)}</button>`).join('');
  const result = dialogResult(dlg, () => inp.value);
  dlg.returnValue = '';
  dlg.showModal();
  if (input != null) inp.select();
  const { value, data } = await result;
  return { value, text: data };
}

const CANCEL = () => ({ value: 'cancel', label: $t('common.cancel') });
const confirmAsk = async (message, okLabel = $t('common.ok')) => (await ask({ message, buttons: [CANCEL(), { value: 'ok', label: okLabel, primary: true }] })).value === 'ok';
async function promptAsk(message, def = '') {
  const r = await ask({ message, input: def, buttons: [CANCEL(), { value: 'ok', label: $t('common.ok'), primary: true }] });
  return r.value === 'ok' ? r.text : null;
}

// ---------- 运行参数表单 ----------
async function askParams(flow, params, fileTargets) {
  const dlg = $('#paramDlg');
  const os = fileTargets.size && (S.bridgePlat || await bridgePlatform()).os;
  const example = os === 'win' ? 'D:\\Docs\\sample.pdf' : os === 'mac' ? '/Users/ana/Downloads/sample.pdf' : '/home/ana/Downloads/sample.pdf';
  $('#paramHint').hidden = params.every((p) => fileTargets.has(p.name));
  $('#paramTitle').textContent = $t('panel.runTitle', { name: flow.name });
  $('#paramFields').innerHTML = params.map((p, i) => {
    const d = p.secret ? flow.vars?.[p.name] ?? p.default : p.default;
    const v = d === undefined ? '' : typeof d === 'string' ? d : JSON.stringify(d);
    if (fileTargets.has(p.name)) {
      const targets = [...fileTargets.get(p.name)].join(' · ');
      return `<div class="upload-param"><label for="file_${i}">${esc(p.desc || p.name)} <span class="mono">${esc(targets)}</span></label>
        <div><input id="file_${i}" type="file" multiple data-file="${esc(p.name)}"><button type="button" class="btn ghost" hidden>${esc($t('ckpt.clear'))}</button></div>
        <input id="param_${i}" data-name="${esc(p.name)}" required value="${esc(v)}" aria-label="${esc($t('run.filePath'))}" placeholder="${example}" spellcheck="false"></div>`;
    }
    const secret = p.secret ? ` type="password" required autocomplete="off" placeholder="${esc($t('params.secretPh'))}"` : '';
    return `<label>${esc(p.desc || p.name)} <span class="mono">${esc(p.name)}</span><input id="param_${i}" data-name="${esc(p.name)}"${p.secret ? ' data-secret="1"' : ''} value="${esc(v)}" spellcheck="false"${secret}></label>`;
  }).join('');
  $('#paramRemember').checked = false;
  $('#paramRemember').closest('label').hidden = !flow.params?.some((p) => !p.secret && !fileTargets.has(p.name));
  for (const input of $$('#paramFields [data-file]')) {
    const path = input.closest('.upload-param').querySelector('[data-name]');
    const clear = input.nextElementSibling;
    input.onchange = () => {
      path.disabled = !!input.files.length;
      clear.hidden = !path.disabled;
    };
    clear.onclick = () => { input.value = ''; input.onchange(); path.focus(); };
  }
  // 输入框里按回车 = 运行（表单的默认按钮是排在前面的「取消」，不处理的话回车会取消）；密码没填时照常提示必填
  $('#paramFields').onkeydown = (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || e.target.type === 'file') return;
    e.preventDefault();
    $('#paramRun').click();
  };
  const result = dialogResult(dlg, () => {
    const vars = {};
    const files = $$('#paramFields [data-file]').filter((el) => el.files.length).map((el) => [el.dataset.file, [...el.files]]);
    for (const input of $$('#paramFields [data-name]')) {
      let v = input.disabled ? '' : input.value;
      try { if (!input.dataset.secret && /^(-?\d+(\.\d+)?|true|false|null|\[.*\]|\{.*\})$/s.test(v.trim())) v = JSON.parse(v.trim()); } catch { /* 按字符串 */ }
      vars[input.dataset.name] = v;
    }
    return { vars, files, remember: $('#paramRemember').checked };
  });
  dlg.returnValue = '';
  dlg.showModal();
  if ($('#file_0')) $('#file_0').focus();
  else $('#param_0')?.select();
  const { value, data } = await result;
  for (const input of $$('#paramFields [data-file]')) input.value = '';
  if (value !== 'run') return null;
  if (data.remember && flow.params) {
    flow.params = flow.params.map((p) => (p.secret || fileTargets.has(p.name) || !(p.name in data.vars) ? p : { ...p, default: data.vars[p.name] }));
    save();
    renderContract();
  }
  return data;
}

// 流程执行器：解释执行 DSL 步骤。可视化编辑器、AI、外部桥接都通过它运行。
import * as cdp from './cdp.js';
import { bridgeRequest, bridgeStatus } from './bridge.js';
import { COMMANDS, validateFlow, normalizeStep, uploadPaths } from './dsl.js';
import { evaluate, interpolate, interpolateDeep, missingVars, valueOf } from './expr.js';
import { toCSV, preview } from './util.js';
import { HOOK_TYPES, normTypes, finishPacket, pickPackets, pktLabel } from './netparse.js';
import { $t, trMsg } from '../i18n/i18n.js';
import { pageMessage, pageSnapshot, frameOffset } from './frames.js';
import { selectFiles } from './upload.js';
import { sameWindow, barShrink, captureTab } from './browser.js';
import '../content/human.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const H = globalThis.BBHuman;

export class StopError extends Error {
  constructor() { super($t('run.stopped')); this.stopped = true; }
}

// 超时：保证任何节点都不会无限等待：
//   timeout          等待元素出现（毫秒）          pageLoadTimeout  页面加载（毫秒）
//   stepTimeout      单步最长时间（毫秒，0 不限）   runTimeout       整个流程最长时间（毫秒，0 不限）
//   waitUserTimeout  等待人工处理的最长时间（毫秒，0 不限）
// 单步还可以用 opts.timeout / opts.stepTimeout 单独设置。
export const DEFAULT_RUN_SETTINGS = {
  engine: 'auto', human: true, humanPace: 'normal', timeout: 10000, pageLoadTimeout: 60000, stepTimeout: 120000, runTimeout: 0, waitUserTimeout: 600000,
  stepDelay: 0, dialog: 'accept', onError: 'stop', foreground: false,
};

let runSeq = 0;

export class Run {
  // deps: { emit(evt), getFlow(nameOrId), ai: {agent, extract, heal} | null, tabs: { usable(id), mine(id) | null, claim(id), adopt(id, openerId) }, downloadOwner(item) }
  // agent：谁在运行（{ id, name }；匿名为 null），多个 AI 同时操作时据此判断标签页能不能用
  constructor({ flow, tabId, vars = {}, settings = {}, deps, only = null, startAt = 0, initLoops = null, nativeAllowed = false, agent = null }) {
    this.id = 'r_' + Date.now().toString(36) + (++runSeq).toString(36); // 几个 AI 同一毫秒开始运行也不重号
    this.agent = agent;
    this.byAi = !!agent && agent.id !== 'user' && !String(agent.id).startsWith('sched:'); // 外部 AI / 脚本发起：面板不跟踪它的运行
    this.nativeAllowed = nativeAllowed;
    this.flow = flow;
    this.tabId = tabId;
    this.tabStack = [];
    this.settings = { ...DEFAULT_RUN_SETTINGS, ...settings, ...(flow.settings || {}) };
    // 变量来源（后者覆盖前者）：参数默认值 → 流程变量 → 本次传入（如运行前表单里改的关键词）
    const defaults = Object.fromEntries((flow.params || []).filter((p) => p.default !== undefined).map((p) => [p.name, p.default]));
    this.vars = { ...defaults, ...(flow.vars || {}), ...vars, $runId: this.id };
    this.deps = deps;
    this.only = only;
    this.startAt = startAt;
    this.initLoops = initLoops; // 断点续跑时恢复的循环状态
    this.pos = null; // 顶层流程当前位置 { pc, loops }，出错 / 停止时写入断点
    this.status = 'idle';
    this.paused = false;
    this.stepping = false;
    this.resumeFn = null;
    this.logs = [];
    this.callDepth = 0;
    this.cdpFailed = false;
    this.attachedTabs = new Set();
    this.recorded = []; // AI 代理执行过的步骤（可保存为确定性流程）
  }

  // ---------- 生命周期 ----------
  async start() {
    this.status = 'running';
    this.t0 = Date.now();
    this.emit({ type: 'run', status: 'running', flowId: this.flow.id, name: this.flow.name, by: this.agent?.name || null, ai: this.byAi });
    let error = null;
    // 记录本次运行期间由页面触发的下载（供 waitDownload 使用；排除本扩展自己发起的）
    this.dlQueue = [];
    this.ownDownloads = new Set(); // 本扩展自己发起的下载（download / export / 截图），waitDownload 时排除
    // 同时有几个运行时，下载出现的那一刻就判断它归谁（等到 waitDownload 再判断，发起它的那个运行可能已经结束，会被当成自己的）
    this.onDl = (item) => {
      const who = Promise.resolve(this.deps.downloadOwner ? this.deps.downloadOwner(item) : 'mine').catch(() => 'ambiguous');
      this.dlQueue.push({ item, who });
    };
    chrome.downloads.onCreated.addListener(this.onDl);
    const runLimit = Number(this.settings.runTimeout) || 0;
    const runTimer = runLimit > 0 ? setTimeout(() => {
      this.timedOut = true;
      this.log('error', $t('run.runTimeoutStopped', { time: fmtMs(runLimit) }));
      this.stop();
    }, runLimit) : null;
    try {
      // 不抢用户正在看的标签页：在后台照常运行，需要时由各步骤自己处理（真实输入见 useCdp，截图见 captureTab）
      if (this.foreground) await chrome.tabs.update(this.tabId, { active: true }).catch(() => {});
      await this.watchView();
      await this.refreshBuiltins();
      if (this.only != null) await this.execStep(this.flow.steps[this.only], this.only, this.flow);
      else await this.execSteps(this.flow, this.startAt, this.initLoops);
      this.status = 'done';
    } catch (e) {
      error = e;
      this.status = e.stopped ? 'stopped' : 'error';
    } finally {
      clearTimeout(runTimer);
      if (this.timedOut) { this.status = 'timeout'; error = new Error($t('run.runTimeout', { time: fmtMs(runLimit) })); }
      await this.persistCheckpoint().catch(() => {});
      chrome.downloads.onCreated.removeListener(this.onDl);
      this.unwatchView?.();
      if (error && !error.stopped && !this.foreground && !(await this.isFront())) this.log('info', $t('run.bgHint'));
      if (this.nativeOn) {
        await bridgeRequest('input.release', {}, 5000).catch(() => {});
        if (Run.nativeOwner === this) Run.nativeOwner = null;
      }
      // persist：脚本 / 桥接逐条调用时保留调试连接与网络监听，供后续调用继续使用
      if (!this.settings.persist) {
        for (const t of this.hookTabs || []) await stopHook(t);
        for (const t of this.attachedTabs) {
          await cdp.listenStop(t).catch(() => {});
          if (!this.settings.keepAttached) await cdp.detach(t);
        }
      }
    }
    const result = {
      ok: this.status === 'done', status: this.status, error: error && !error.stopped ? error.message : null,
      vars: publicVars(this.vars), durationMs: Date.now() - this.t0, recorded: this.recorded.length ? this.recorded : undefined,
    };
    this.emit({ type: 'run', ...result });
    if (!this.settings.persist && !this.settings.keepAttached) this.confirmInfobar().catch(() => {});
    return result;
  }

  // ---------- 前台与后台 ----------
  // 要不要把标签页切到前台：用户在设置里选了，或用系统级输入（真实鼠标只能点看得见的页面）
  get foreground() { return !!this.settings.foreground || this.settings.engine === 'native'; }

  async isFront(tabId = this.tabId) { return !!(await chrome.tabs.get(tabId).catch(() => null))?.active; }

  // 换到另一个标签页时：用户正看着原来那个就跟着切过去，否则留在后台
  async show(tabId, wasFront) {
    if (wasFront || this.foreground) await chrome.tabs.update(tabId, { active: true });
  }

  // 后台的页面自己打开新标签页（真实点击 target=_blank 等）时，浏览器会把新标签页放到前台：切回用户原来看的那个
  async watchView() {
    if (this.foreground) return;
    const view = new Map((await chrome.tabs.query({ active: true })).map((t) => [t.windowId, [t.id]])); // [现在的, 上一个]
    const onActivated = (i) => view.set(i.windowId, [i.tabId, view.get(i.windowId)?.[0]]);
    // 用 webNavigation 认来源：真实点击打开的标签页，openerTabId 是用户正看着的那个，不是被点的页面
    const onOpened = async ({ sourceTabId, tabId }) => {
      const t = sourceTabId === this.tabId && await chrome.tabs.get(tabId).catch(() => null);
      if (!t || !t.active) return;
      const [now, last] = view.get(t.windowId) || [];
      const back = now === t.id ? last : now;
      if (back != null && back !== sourceTabId) await chrome.tabs.update(back, { active: true }).catch(() => {});
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.webNavigation.onCreatedNavigationTarget.addListener(onOpened);
    this.unwatchView = () => { chrome.tabs.onActivated.removeListener(onActivated); chrome.webNavigation.onCreatedNavigationTarget.removeListener(onOpened); };
  }

  stop() {
    this.stopRequested = true;
    this.paused = false;
    this.resumeFn?.();
  }

  pause() { this.paused = true; this.emit({ type: 'run', status: 'paused' }); }

  resume() {
    this.paused = false;
    this.stepping = false;
    this.resumeFn?.();
    this.emit({ type: 'run', status: 'running' });
  }

  stepOnce() {
    this.stepping = true;
    this.paused = false;
    this.resumeFn?.();
  }

  async checkpoint(step, i, flow) {
    if (this.stopRequested) throw new StopError();
    if (step?.bp && flow === this.flow && !this.skipBp) {
      this.paused = true;
      this.log('info', $t('run.breakpoint', { n: i + 1 }));
    }
    this.skipBp = false;
    if (this.paused) {
      this.emit({ type: 'run', status: 'paused', at: i });
      await new Promise((r) => { this.resumeFn = r; });
      this.resumeFn = null;
      if (this.stopRequested) throw new StopError();
      if (this.stepping) { this.paused = true; this.skipBp = true; }
    }
  }

  emit(e) { try { this.deps.emit({ runId: this.id, ...e }); } catch { /* 面板已关闭 */ } }

  log(level, msg, extra) {
    const entry = { t: Date.now(), level, msg: String(msg), ...extra };
    this.logs.push(entry);
    if (this.logs.length > 2000) this.logs.shift();
    this.emit({ type: 'log', ...entry });
  }

  async sleep(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      this.guard();
      await sleep(Math.min(200, end - Date.now()));
    }
  }

  // 停止 / 本步超时后，正在进行的等待循环尽快退出
  guard() {
    if (this.stopRequested) throw new StopError();
    if (this.stepAborted) throw new Error($t('run.stepAborted'));
  }

  // 单步最长时间：opts.stepTimeout 优先；等待类命令至少覆盖它自己的等待时间；waitUser / call / ai 由自身控制
  stepLimit(step) {
    const o = step.opts || {};
    if (o.stepTimeout != null) return Number(o.stepTimeout) || 0;
    if (['waitUser', 'call'].includes(step.cmd)) return 0;
    const base = Number(this.settings.stepTimeout) || 0;
    if (!base) return 0;
    if (step.cmd === 'ai') return Math.max(base * 5, 600000);
    const own = Math.max(Number(o.timeout ?? this.settings.timeout) || 0, step.cmd === 'wait' ? Number(step.value) || 0 : 0);
    const nav = ['open', 'back', 'forward', 'reload', 'newTab', 'switchTab'].includes(step.cmd) || o.waitNav ? Number(this.settings.pageLoadTimeout) || 60000 : 0;
    return Math.max(base, own + nav + 15000);
  }

  async refreshBuiltins() {
    try {
      const t = await chrome.tabs.get(this.tabId);
      this.vars.$url = t.url;
      this.vars.$title = t.title;
      this.vars.$tabId = t.id;
    } catch { /* 标签页已关闭 */ }
    this.vars.$dialog = cdp.lastDialog(this.tabId)?.message ?? null;
  }

  // ---------- 控制流 ----------
  async execSteps(flow, startAt = 0, initLoops = null) {
    const steps = flow.steps;
    const { errors, blocks } = validateFlow(flow);
    if (errors.length) throw new Error($t('run.flowHasErrors', { name: flow.name }) + errors.map((e) => $t('run.stepError', { n: e.i + 1, msg: e.msg })).join($t('common.listSep')));
    const owner = new Map();
    for (const [i, b] of blocks) { b.mids.forEach((m) => owner.set(m, i)); owner.set(b.end, i); }
    const loops = initLoops ? JSON.parse(JSON.stringify(initLoops)) : [];
    const cond = (v) => !!evaluate(String(v).includes('${') ? String(interpolate(v, this.vars)) : String(v || 'false'), this.vars);
    const nextBranch = (b) => {
      for (const m of b.mids) {
        const ms = steps[m];
        if (ms.disabled) continue;
        if (ms.cmd === 'else') return m + 1;
        if (cond(ms.value)) return m + 1;
      }
      return b.end + 1;
    };
    const innerLoop = () => {
      const fr = loops[loops.length - 1];
      if (!fr) throw new Error($t('run.breakOutside'));
      return fr;
    };

    let pc = startAt;
    while (pc < steps.length) {
      const s = steps[pc];
      if (!s || s.disabled || s.cmd === 'comment') { pc++; continue; }
      await this.checkpoint(s, pc, flow);
      if (flow === this.flow) this.pos = { pc, loops };
      const spec = COMMANDS[s.cmd];
      if (spec?.cat !== 'flow' || s.cmd === 'call') {
        await this.execStep(s, pc, flow);
        pc++;
        continue;
      }
      const at = pc;
      this.emitStep(flow, at, 'run');
      await this.refreshBuiltins();
      const b = blocks.get(pc);
      switch (s.cmd) {
        case 'if':
          pc = cond(s.value) ? pc + 1 : nextBranch(b);
          break;
        case 'elseIf':
        case 'else':
          pc = blocks.get(owner.get(pc)).end + 1; // 上一个分支执行完毕
          break;
        case 'end': {
          const ob = blocks.get(owner.get(pc));
          pc = ob.cmd === 'if' ? pc + 1 : owner.get(pc);
          break;
        }
        case 'while':
        case 'repeat':
        case 'forEach': {
          let fr = loops[loops.length - 1];
          const fresh = !fr || fr.start !== pc;
          if (fresh) {
            fr = { start: pc, end: b.end, i: 0 };
            if (s.cmd === 'forEach') {
              const src = s.target.startsWith('=') ? evaluate(s.target.slice(1), this.vars) : s.target.includes('${') ? interpolate(s.target, this.vars) : this.vars[s.target];
              fr.list = Array.isArray(src) ? src : src == null ? [] : typeof src === 'object' ? Object.values(src) : [src];
              fr.item = s.value || 'item';
            }
            if (s.cmd === 'repeat') fr.n = parseInt(interpolate(s.value, this.vars), 10) || 0;
            fr.max = s.opts?.max || 1000;
            loops.push(fr);
          } else fr.i++;
          let go;
          if (s.cmd === 'while') {
            if (fr.i >= fr.max) { this.log('warn', $t('run.whileMax', { max: fr.max })); go = false; }
            else go = cond(s.value);
          } else if (s.cmd === 'repeat') go = fr.i < fr.n;
          else go = fr.i < fr.list.length;
          if (go) {
            this.vars.$index = fr.i;
            if (s.cmd === 'forEach') this.vars[fr.item] = fr.list[fr.i];
            pc++;
          } else {
            loops.pop();
            pc = b.end + 1;
          }
          break;
        }
        case 'break': {
          const fr = innerLoop();
          loops.pop();
          pc = fr.end + 1;
          break;
        }
        case 'continue':
          pc = innerLoop().start;
          break;
        default:
          pc++;
      }
      this.emitStep(flow, at, 'ok');
    }
  }

  emitStep(flow, i, status, extra = {}) {
    if (flow !== this.flow) return;
    this.emit({ type: 'step', i, status, ...extra });
  }

  // ---------- 单步执行（含重试 / 可选 / 备选定位 / AI 自愈） ----------
  async execStep(step, i, flow) {
    const t0 = Date.now();
    this.emitStep(flow, i, 'run');
    const retry = step.opts?.retry ?? 0;
    let attempt = 0;
    for (;;) {
      try {
        await this.refreshBuiltins();
        this.stepAborted = false;
        const limit = this.stepLimit(step);
        const upload = step.cmd === 'upload' ? new AbortController() : null;
        let timer;
        const out = limit > 0
          ? await Promise.race([
            this.dispatch(step, upload?.signal),
            new Promise((_, reject) => { timer = setTimeout(() => {
              this.stepAborted = true;
              upload?.abort(); // 后续步骤可能重置 stepAborted，旧上传仍须中止
              reject(Object.assign(new Error($t('run.stepTimeout', { time: fmtMs(limit) })), { noRetry: !!upload }));
            }, limit); }),
          ]).finally(() => clearTimeout(timer))
          : await this.dispatch(step);
        if (out?.healed) this.emitStep(flow, i, 'healed', { target: out.healed });
        this.emitStep(flow, i, 'ok', { ms: Date.now() - t0 });
        const delay = (Number(this.settings.stepDelay) || 0) + (this.human && i < flow.steps.length - 1 ? H.stepPause(step.cmd, this.pace) : 0);
        if (delay > 0) await this.sleep(delay);
        return out;
      } catch (e) {
        if (e.stopped) throw e;
        if (!e.noRetry && attempt++ < retry) {
          this.log('warn', $t('run.retry', { n: i + 1, attempt, retry, err: e.message }));
          await this.sleep(800);
          continue;
        }
        this.vars.$error = e.message;
        const optional = step.opts?.optional || this.settings.onError === 'continue';
        this.emitStep(flow, i, optional ? 'skip' : 'err', { error: e.message, ms: Date.now() - t0 });
        this.log(optional ? 'warn' : 'error', $t('run.stepFailed', { n: i + 1, cmd: step.cmd, status: optional ? $t('run.failedSkipped') : $t('run.failed'), err: e.message }));
        if (optional) return null;
        e.stepIndex = i;
        throw e;
      }
    }
  }

  async dispatch(raw, signal) {
    const step = normalizeStep(raw);
    if (this.noTab) throw new Error($t('run.noPrevTab'));
    const handler = this['c_' + step.cmd];
    if (!handler) throw new Error($t('run.notImplemented', { cmd: step.cmd }));
    // set/assert/forEach 的 value 可能是表达式，保持原样交给命令自己求值
    const keepRaw = ['set', 'saveVar', 'appendData', 'assert', 'eval', 'if', 'while', 'elseIf', 'aiExtract', 'ai', 'initJs'].includes(step.cmd);
    if (!keepRaw) {
      const [name] = [...missingVars(step.target, this.vars), ...missingVars(step.value, this.vars)];
      if (name) throw new Error($t('run.varMissing', { name }));
    }
    const a = {
      target: interpolate(step.target || '', this.vars),
      value: keepRaw ? step.value : interpolate(step.value ?? '', this.vars),
      opts: interpolateDeep(step.opts || {}, this.vars),
      targets: (step.targets || []).map((t) => interpolate(t, this.vars)),
      raw: step,
      signal,
    };
    return handler.call(this, a);
  }

  // ---------- 与页面通信 ----------
  get engine() { return this.cdpFailed && this.settings.engine !== 'native' ? 'dom' : this.settings.engine; }
  get human() { return this.settings.human !== false; }
  get pace() { return this.settings.humanPace; }
  // 拟人节奏：传给 CDP 真实输入（el 用来按目标大小估移动时间）/ 传给内容脚本的合成事件
  feel(el) { return { human: this.human, pace: this.pace, size: el ? Math.min(el.rect.w, el.rect.h) : undefined }; }
  domOpts(a) { return { ...a.opts, human: this.human, pace: this.pace }; }

  // 引擎：
  //   auto   = 智能（默认）：DOM 事件为主，不接管页面、不出现调试提示条；
  //            只有必须用 CDP 的步骤（need=true）或 DOM 输入未生效时才临时接管；
  //            检测到 Chrome 以静默参数启动（接管时视口不变）后，本次浏览器会话内全部改用真实输入
  //   cdp    = 扩展内 chrome.debugger 真实输入；remote = 经 bridge 的远程调试端口；dom = 只用 DOM 事件
  async useCdp(a, need = false) {
    let engine = a?.opts?.engine || this.engine;
    // 系统级输入只管鼠标键盘；上传、整页截图这些和智能模式一样，必要时才临时接管
    if (engine === 'native') {
      if (!need && !cdp.isAttached(this.tabId)) return false;
      engine = 'cdp';
    }
    if (engine === 'auto') {
      if (Run.silentOk == null) Run.silentOk = (await chrome.storage.session.get('bbSilent').catch(() => ({}))).bbSilent ?? null;
      // 本机服务看得到浏览器的启动参数：带了静默参数就不用再猜
      if (Run.silentOk == null && await this.launchedSilent()) this.setSilent(true);
      if (cdp.isAttached(this.tabId) || Run.silentOk === true || need) engine = 'cdp';
      else return false;
    }
    if (engine === 'dom' || this.cdpFailed) {
      if (need) throw new Error(this.cdpFailed ? $t('run.cdpNeededFailed') : $t('run.cdpNeededDom'));
      return false;
    }
    try {
      if (!this.attachedTabs.has(this.tabId) || cdp.transportOf(this.tabId) !== (engine === 'remote' ? 'remote' : 'ext')) {
        const fresh = engine === 'cdp' && !cdp.isAttached(this.tabId);
        const front = await this.isFront(); // 后台标签页的视口不更新，不能拿来判断提示条
        const before = fresh && front ? await this.content('info').catch(() => null) : null;
        const ever = fresh ? (await chrome.storage.session.get('bbEverAttached').catch(() => ({}))).bbEverAttached : true;
        await cdp.attach(this.tabId, { remote: engine === 'remote' });
        if (engine === 'cdp') chrome.storage.session.set({ bbEverAttached: true }).catch(() => {});
        cdp.setDialog(this.tabId, this.settings.dialog, this.dialogText || '');
        this.attachedTabs.add(this.tabId);
        if (before) this.checkInfobar(before, !ever);
        if ((a?.opts?.engine || this.engine) === 'auto' && !this.autoNoted && Run.silentOk !== true) {
          this.autoNoted = true;
          this.log('info', $t('run.cdpTemp'));
        }
      }
      // 后台标签页不渲染，收不到真实的鼠标键盘：让它按前台的样子渲染，不用切过去
      if (!(await this.isFront())) await cdp.renderInBackground(this.tabId);
      return true;
    } catch (e) {
      if (need) throw new Error($t('run.cdpFailed', { err: e.message }));
      this.cdpFailed = true;
      this.log('warn', $t('run.cdpFallbackDom', { err: e.message }));
      return false;
    }
  }

  // 浏览器是不是带静默参数启动的：true / false，问不到（没装本机服务）为 null
  async launchedSilent() {
    this.silentInfo ??= Promise.resolve(this.deps.browserInfo?.()).then((i) => i?.silent ?? null, () => null);
    return this.silentInfo;
  }

  setSilent(v) {
    Run.silentOk = v;
    chrome.storage.session.set({ bbSilent: v }).catch(() => {});
  }

  // 接管后有没有出现调试提示条。只看视口变矮会误报（窗口缩放、书签栏、别的提示条都会让它变矮），所以：
  //   1. 本机服务说带了静默参数：一定没有，不再判断
  //   2. 窗口大小、页面宽度、缩放都没变，只有视口矮了一条的高度，才算疑似
  //   3. 启动参数确认没带静默参数时，疑似即成立；问不到时，等断开后视口恢复原来的高度才成立（见 confirmInfobar）
  // 视口不变且是本次浏览器会话的首次接管 ≈ 静默启动
  checkInfobar(before, clean) {
    const tabId = this.tabId;
    this.infobarCheck = (async () => {
      await sleep(800);
      const known = await this.launchedSilent();
      if (known === true) { this.setSilent(true); return; }
      const now = await this.tabInfo(tabId);
      if (!now) return;
      if (barShrink(before, now) > 0) {
        this.setSilent(false);
        if (known === false) this.warnInfobar();
        else this.infobarSuspect = { tabId, before };
      } else if (clean && known == null && Run.silentOk !== false && sameWindow(before, now)) this.setSilent(true);
    })().catch(() => {});
  }

  tabInfo(tabId) {
    return chrome.tabs.sendMessage(tabId, { bb: 'info' }, { frameId: 0 }).catch(() => null);
  }

  // 断开后提示条会再停留约 5 秒才消失：窗口没动过、视口回到原来的高度，说明刚才变矮的确是提示条
  async confirmInfobar() {
    await this.infobarCheck;
    const s = this.infobarSuspect;
    this.infobarSuspect = null;
    if (!s || Run.infobarWarned) return;
    for (const end = Date.now() + 12000; Date.now() < end;) {
      await sleep(500);
      if (cdp.isAttached(s.tabId)) return; // 又被接管了：留给下一次判断
      const now = await this.tabInfo(s.tabId);
      if (!now || !sameWindow(s.before, now)) return;
      if (Math.abs(now.innerHeight - s.before.innerHeight) <= 2) return this.warnInfobar();
    }
  }

  warnInfobar() {
    if (Run.infobarWarned) return;
    Run.infobarWarned = true;
    this.emit({ type: 'infobar' });
    this.log('warn', $t('run.infobarDetected'));
  }

  // DOM 模式下没有 CDP 对话框事件：在页面环境里接管 alert / confirm / prompt，避免页面被阻塞
  async armDialogs() {
    if (this.settings.dialog === 'ignore' || cdp.isAttached(this.tabId)) return;
    await chrome.scripting.executeScript({
      target: { tabId: this.tabId, allFrames: true }, world: 'MAIN',
      func: (action, text) => {
        const key = action + '|' + text;
        if (window.__bbDialogs === key) return;
        window.__bbDialogs = key;
        const accept = action !== 'dismiss';
        const note = (m) => { try { document.documentElement.setAttribute('data-bb-dialog', String(m ?? '').slice(0, 500)); } catch { /* 忽略 */ } };
        window.alert = (m) => { note(m); };
        window.confirm = (m) => { note(m); return accept; };
        window.prompt = (m, d) => { note(m); return accept ? (text || d || '') : null; };
      },
      args: [this.settings.dialog, this.dialogText || ''],
    }).catch(() => {});
  }

  // 合成点击打不开 target=_blank 链接（浏览器拦截无用户手势的弹窗）：没有新标签出现时代为打开
  watchNewTab(link) {
    if (!link || link.target !== '_blank' || !/^https?:/i.test(link.href || '')) return null;
    const opener = this.tabId;
    let created = false;
    const onCreated = (t) => { if (t.openerTabId === opener) created = true; };
    // 页面在后台时，新标签页的 openerTabId 是用户正看着的那个：按来源页面认，否则会以为没打开又开一个
    const onTarget = (d) => { if (d.sourceTabId === opener) created = true; };
    chrome.tabs.onCreated.addListener(onCreated);
    chrome.webNavigation.onCreatedNavigationTarget.addListener(onTarget);
    return async () => {
      await this.sleep(700);
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.webNavigation.onCreatedNavigationTarget.removeListener(onTarget);
      if (created) return;
      const t = await chrome.tabs.create({ url: link.href, openerTabId: opener, active: this.foreground || await this.isFront(opener) });
      await this.deps.tabs?.adopt?.(t.id, opener);
    };
  }

  async captureVisible() {
    return captureTab(this.tabId, { stay: this.foreground });
  }

  async content(op, args = {}, frame) {
    return withLimit(pageMessage(this.tabId, { bb: op, ...args }, frame), 30000, $t('run.pageTimeout30'));
  }

  // 自动等待：轮询直到元素出现（且可见/可用），依次尝试主定位与备选定位
  async findEl(a, { visible = true, enabled = false, scroll = true } = {}) {
    const timeout = a.opts.timeout ?? this.settings.timeout;
    const deadline = Date.now() + timeout;
    const targets = [a.target, ...a.targets].filter(Boolean);
    if (!targets.length) throw new Error($t('run.noTarget'));
    let last = null;
    for (;;) {
      this.guard();
      for (const t of targets) {
        try {
          const r = await this.content('locate', { target: t, index: a.opts.index, scroll, visible: true }, a.opts.frame);
          last = r;
          if (r.found && (!visible || r.visible) && (!enabled || r.enabled)) {
            if (t !== a.target) {
              this.log('warn', $t('run.usedAlt', { loc: t }));
              r.healed = t;
            }
            // 在同一份文档执行后续动作，避免跨帧使用相同编号的元素句柄。
            if (r.context) {
              a.opts = { ...a.opts, frame: r.context.frame };
              a.target = r.context.target;
            }
            return { ...r, target: r.context?.target ?? t };
          }
        } catch (e) {
          if (e.noRetry || (e.fromPage && /^loc\./.test(e.code))) throw e;
          last = { error: e.message };
        }
      }
      if (Date.now() >= deadline) break;
      await sleep(250);
    }
    // 运行时 AI 自愈：根据当前页面快照让 AI 给出新定位
    if (this.settings.aiHeal && this.deps.ai?.heal) {
      const healed = await this.tryHeal(a).catch((e) => { this.log('warn', $t('run.healFailed', { err: e.message })); return null; });
      if (healed) return healed;
    }
    const why = last?.found ? (last.visible ? $t('run.whyDisabled') : $t('run.whyHidden')) : last?.error ? last.error : $t('run.whyNotFound');
    throw new Error($t('run.waitElTimeout', { ms: timeout, why, target: a.target }));
  }

  async tryHeal(a) {
    const snap = await pageSnapshot(this.tabId, { maxItems: 200 });
    const r = await this.deps.ai.heal({ step: a.raw, snapshot: snap });
    if (!r?.target) return null;
    const res = await this.content('locate', { target: r.target, scroll: true }, a.opts.frame);
    if (!res.found) return null;
    this.log('warn', $t('run.healed', { from: a.target, to: r.target, reason: r.reason || '' }));
    if (res.context) {
      a.opts = { ...a.opts, frame: res.context.frame };
      a.target = res.context.target;
    }
    return { ...res, target: res.context?.target ?? r.target, healed: r.target };
  }

  frameOffset(frame) {
    return frameOffset(this.tabId, frame);
  }

  async pagePoint(frame, point) {
    const off = await this.frameOffset(frame);
    return { ...point, x: point.x + off.x, y: point.y + off.y };
  }

  // 元素中心附近的随机点（避开边缘），模拟真人点击
  clickPoint(el, offset) {
    const { rect } = el;
    if (offset) return { x: rect.x + Number(offset[0]), y: rect.y + Number(offset[1]) };
    if (!this.human) return { ...el.center };
    return H.clickPoint(rect);
  }

  // ---------- 系统级输入：真实鼠标键盘，经本机服务发出（bridge/input.go） ----------
  async useNative(a) {
    if ((a?.opts?.engine || this.engine) !== 'native') return false;
    // 会占用用户真实的鼠标键盘：只有用户在设置里选了才用，流程或 AI 不能自己打开
    if (!this.nativeAllowed) throw new Error($t('run.nativeNotEnabled'));
    if (!this.nativeOn) {
      if (Run.nativeOwner) throw new Error(Run.nativeOwner.agent ? $t('run.nativeBusyBy', { name: Run.nativeOwner.agent.name }) : $t('run.nativeBusy'));
      Run.nativeOwner = this;
      this.nativeOn = true;
      await this.nativeFront(true);
      await this.input('begin');
      this.log('info', $t('run.nativeStart'));
    }
    return true;
  }

  async input(method, params = {}, timeout = 30000) {
    if (bridgeStatus().status !== 'on') throw new Error($t('run.nativeNoBridge'));
    try {
      return await bridgeRequest('input.' + method, params, timeout);
    } catch (e) {
      const m = String(e.message);
      if (m.startsWith('input:unsupported')) throw new Error($t('run.native_unsupported'));
      if (m.startsWith('input:denied')) throw new Error($t('run.native_denied'));
      if (m.startsWith('input:not_front')) throw new Error($t('run.native_not_front'));
      if (m.startsWith('input:user_moved')) throw new Error($t('run.native_user_moved'));
      throw new Error(/未知请求 input\./.test(m) ? $t('run.nativeOldService') : m);
    }
  }

  // 目标窗口必须在前台。只有开始时才把它带到前台；中途用户切走了就停下，不和用户抢
  async nativeFront(bring) {
    const t = await chrome.tabs.get(this.tabId);
    if (!t.active && bring) await chrome.tabs.update(this.tabId, { active: true });
    else if (!t.active) throw new Error($t('run.native_not_front'));
    let w = await chrome.windows.get(t.windowId);
    if (!w.focused && bring) {
      await chrome.windows.update(t.windowId, { focused: true, ...(w.state === 'minimized' ? { state: 'normal' } : {}) });
      await sleep(250);
      w = await chrome.windows.get(t.windowId);
    }
    if (!w.focused) throw new Error($t('run.native_not_front'));
  }

  // 页面坐标 → 屏幕坐标：goal = o + (p + off) * k。一开始只是估算（窗口边框、侧边栏、高分屏都会影响），由 nativePoint 校正
  async nativeMap() {
    const g = await this.content('info');
    const zoom = await chrome.tabs.getZoom(this.tabId).catch(() => 1);
    const sig = [this.tabId, g.screenX, g.screenY, g.outerW, g.outerH, g.innerW, g.innerH, zoom].join();
    if (this.nmap?.sig !== sig) this.nmap = { sig, k: zoom, ox: g.screenX, oy: g.screenY + g.outerH - g.innerH * zoom, w: g.innerW, h: g.innerH };
    return this.nmap;
  }

  // 把真实指针移到 p（a.opts.frame 这个框架的坐标，off 是框架在页面里的偏移）。
  // 以页面实际收到的位置为准：确认到位才返回，确认不了就报错，绝不盲点（挡在上面的可能是别的窗口）
  async nativePoint(a, p, off, { el } = {}) {
    const frame = a.opts.frame;
    await this.nativeFront();
    const map = await this.nativeMap();
    const size = el?.rect ? Math.min(el.rect.w, el.rect.h) : 40;
    const watch = { handle: el?.handle, target: el?.target };
    let last = null, probed = false;
    for (let i = 0; i < 6; i++) {
      const goal = { x: Math.round(map.ox + (p.x + off.x) * map.k), y: Math.round(map.oy + (p.y + off.y) * map.k) };
      const cur = await this.input('cursor');
      let pts = this.human ? H.path(cur, goal, { size: size * map.k, pace: i ? 'fast' : this.pace }) : [{ ...goal, dt: 0 }];
      if (!pts.length || Math.hypot(cur.x - goal.x, cur.y - goal.y) < 1) pts = [{ x: goal.x + 1, y: goal.y, dt: 16 }, { ...goal, dt: 16 }]; // 已在目标上：动一下让页面看到
      await this.content('pointerWatch', watch, frame);
      await this.input('move', { points: pts });
      const s = await this.content('pointerSeen', { x: p.x, y: p.y }, frame);
      if (s.hit) return;
      if (!s.seen) {
        // 估算的位置落在页面外（比如侧边栏开在左边）：先到页面中间校正一次
        if (probed) break;
        probed = true;
        const c = { x: map.w / 2, y: map.h / 2 };
        const g2 = { x: Math.round(map.ox + c.x * map.k), y: Math.round(map.oy + c.y * map.k) };
        await this.content('pointerWatch', {});
        await this.input('move', { points: [{ ...g2, dt: 0 }] });
        const t = await this.content('pointerSeen', c);
        if (!t.seen) break;
        map.ox = g2.x - t.seen.x * map.k;
        map.oy = g2.y - t.seen.y * map.k;
        continue;
      }
      // 两次观察能算出比例（高分屏下屏幕坐标和页面坐标的比例可能不是缩放值）
      if (last && Math.abs(goal.x - last.goal.x) > 40 && Math.abs(s.seen.x - last.seen.x) > 10) {
        const k = (goal.x - last.goal.x) / (s.seen.x - last.seen.x);
        if (k > 0.2 && k < 5) map.k = k;
      }
      map.ox = goal.x - (s.seen.x + off.x) * map.k;
      map.oy = goal.y - (s.seen.y + off.y) * map.k;
      last = { goal, seen: s.seen };
    }
    throw new Error($t('run.nativeNoPointer'));
  }

  async nativeClick(a, p, off, { button = 'left', count = 1, el } = {}) {
    await this.nativePoint(a, p, off, { el });
    if (this.human) await this.sleep(H.dwell(this.pace));
    await this.nativeFront();
    const arm = await this.content('inputArm', { handle: el?.handle, target: el?.target, verify: !!el }, a.opts.frame);
    if (el && !arm.ready) throw new Error($t('run.nativeBlocked'));
    this.guard();
    await this.input('click', { button, count, hold: this.human ? H.pressMs() : 15, gap: this.human ? H.dblGap() : 40 });
    // 若导航销毁了内容脚本，保留原来的导航处理。仍在原文档但没有回执时禁止自动补点。
    const settled = await this.content('inputSettled', { clicks: count }, a.opts.frame).catch(() => null);
    if (settled && settled.clicks < count) throw Object.assign(new Error($t('run.nativeUnconfirmed')), { noRetry: true });
  }

  keyPlan(fields, next, cur) {
    const delay = fields.delay;
    return { hold: this.human || delay ? H.keyHold() : 0, gap: delay ?? (this.human ? H.keyGap(next, cur, this.pace) : 0) };
  }

  async nativePress(a, combo) {
    const st = await this.content('fieldState', {}, a.opts.frame);
    if (!st.pageFocus) throw new Error($t('run.nativeNoFocus'));
    await this.armDialogs();
    const { key, mods } = cdp.parseCombo(combo);
    await this.nativeKeys(a, [{ key, mods, hold: this.human ? H.keyHold() : 0 }]);
  }

  async nativeKeys(a, keys) {
    await this.content('inputArm', {}, a.opts.frame);
    await this.input('keys', { keys }, 60000);
    // macOS 上按住 Command 时不发 keyup，这种不等；按键也可能让页面跳转
    await this.content('inputSettled', { keys: keys.filter((k) => !k.mods?.length).length }, a.opts.frame).catch(() => {});
  }

  // 先真实点击输入框（也让页面拿到键盘焦点），再逐键输入。ASCII 敲键；中文等没有对应按键的文字用粘贴（Windows 直接发字符）；
  // 输入法开着时按键会被输入法接走：第一个键之后检查，发现就取消并改用粘贴
  async nativeType(a, el, text) {
    const frame = a.opts.frame;
    const off = await this.frameOffset(frame);
    await this.armDialogs();
    if (!el.obscuredBy) await this.nativeClick(a, this.clickPoint(el), off, { el });
    const keep = a.opts.clear === false;
    const f = await this.content('act', { action: 'focusClear', handle: el.handle, target: el.target, opts: { keep } }, frame);
    if (!f.pageFocus) throw new Error($t('run.nativeNoFocus'));
    if (!keep && f.hadValue) {
      await this.nativePress(a, 'Mod+A');
      await this.nativePress(a, 'Backspace');
    }
    const chars = [...text];
    const typable = (c) => f.secret || /^[\x20-\x7e\n\t]$/.test(c); // 密码绝不进剪贴板
    if (!f.secret && chars.length > H.MAX_TYPED) await this.input('insert', { text });
    else {
      let i = 0, imeChecked = !!f.secret; // 密码框里系统不用输入法
      while (i < chars.length) {
        this.guard();
        if (!typable(chars[i])) {
          let j = i;
          while (j < chars.length && !typable(chars[j])) j++;
          await this.input('insert', { text: chars.slice(i, j).join('') });
          i = j;
          continue;
        }
        const start = i;
        const keys = [];
        while (i < chars.length && keys.length < (imeChecked ? 6 : 1) && typable(chars[i])) {
          const c = chars[i];
          const plan = this.keyPlan(a.opts, chars[i + 1], c);
          keys.push(c === '\n' ? { key: 'Enter', ...plan } : c === '\t' ? { key: 'Tab', ...plan } : { text: c, ...plan });
          i++;
        }
        await this.nativeKeys(a, keys);
        const st = await this.content('fieldState', {}, frame);
        if (!st.pageFocus) throw new Error($t('run.nativeNoFocus'));
        if (!imeChecked) {
          imeChecked = true;
          if (st.composing) {
            this.log('warn', $t('run.nativeIme'));
            await this.nativeKeys(a, [{ key: 'Escape', hold: 30 }]);
            await this.sleep(120);
            await this.input('insert', { text: chars.slice(start).join('') });
            break;
          }
        }
      }
    }
    if (a.opts.enter) await this.nativePress(a, 'Enter');
  }

  // 滚轮作用在指针下的内容上：先把指针移到元素或页面中间
  async nativeWheel(a, el, delta) {
    const off = await this.frameOffset(a.opts.frame);
    if (el) await this.nativePoint(a, this.clickPoint(el), off, { el });
    else {
      const info = await this.content('info', {}, a.opts.frame);
      await this.nativePoint(a, H.clickPoint({ x: info.innerW * 0.3, y: info.innerH * 0.3, w: info.innerW * 0.4, h: info.innerH * 0.4 }), off);
    }
    const ticks = [];
    for (let left = delta; Math.abs(left) > 0.5;) {
      const d = this.human ? Math.sign(left) * Math.min(120, Math.abs(left)) : left;
      ticks.push({ dy: d, dt: this.human ? rand(25, 60) : 0 });
      left -= d;
    }
    await this.input('wheel', { ticks }, 60000);
  }

  // 拖拽途中页面收不到 mousemove（只有 dragover），所以按起点校正好的换算走到终点
  async nativeDrag(a) {
    const dest = { ...a, target: a.value, targets: [] };
    const from = await this.findEl(a);
    const to = await this.findEl(dest, { scroll: false });
    const end = await this.pagePoint(dest.opts.frame, to.center);
    const off = await this.frameOffset(a.opts.frame);
    await this.armDialogs();
    await this.nativePoint(a, from.center, off, { el: from });
    if (this.human) await this.sleep(H.dwell(this.pace));
    await this.input('button', { button: 'left', down: true });
    try {
      await this.sleep(this.human ? rand(80, 160) : 50);
      const map = await this.nativeMap();
      const goal = { x: Math.round(map.ox + end.x * map.k), y: Math.round(map.oy + end.y * map.k) };
      const cur = await this.input('cursor');
      await this.input('move', { points: [{ x: cur.x + 6, y: cur.y + 6, dt: 30 }, ...(this.human ? H.path({ x: cur.x + 6, y: cur.y + 6 }, goal, { pace: this.pace }) : [{ ...goal, dt: 30 }])] });
      await this.sleep(this.human ? rand(60, 140) : 50);
    } finally {
      await this.input('button', { button: 'left', down: false }).catch(() => {});
    }
  }

  async waitLoad(timeout = Number(this.settings.pageLoadTimeout) || 60000) {
    const tabId = this.tabId;
    const end = Date.now() + timeout;
    await sleep(150);
    while (Date.now() < end) {
      if (this.stopRequested) throw new StopError();
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) throw new Error($t('run.tabClosed'));
      if (t.status === 'complete') return;
      await sleep(150);
    }
    this.log('warn', $t('run.pageLoadSlow', { ms: timeout }));
  }

  async waitNavAfter(fn) {
    const tabId = this.tabId;
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    const onCommit = (d) => { if (d.tabId === tabId && d.frameId === 0) resolve(true); };
    chrome.webNavigation.onCommitted.addListener(onCommit);
    try {
      await fn();
      const ok = await Promise.race([done, sleep(Math.min(this.settings.timeout, 10000)).then(() => false)]);
      if (!ok) this.log('warn', $t('run.noNavAfterClick'));
      else await this.waitLoad();
    } finally {
      chrome.webNavigation.onCommitted.removeListener(onCommit);
    }
  }

  // ---------- 命令实现 ----------
  async c_open(a) {
    let url = a.target || a.value;
    if (!/^[a-z][\w+.-]*:/i.test(url)) url = 'https://' + url;
    if (a.opts.newTab) return this.c_newTab({ ...a, target: url });
    await chrome.tabs.update(this.tabId, { url });
    await this.waitLoad();
  }

  async c_back() { await chrome.tabs.goBack(this.tabId); await this.waitLoad(); }
  async c_forward() { await chrome.tabs.goForward(this.tabId); await this.waitLoad(); }
  async c_reload() { await chrome.tabs.reload(this.tabId); await this.waitLoad(); }

  async c_newTab(a) {
    const cur = await chrome.tabs.get(this.tabId);
    let url = a.target || a.value || undefined;
    if (url && !/^[a-z][\w+.-]*:/i.test(url)) url = 'https://' + url;
    const t = await chrome.tabs.create({ url, active: cur.active || this.foreground, windowId: cur.windowId, openerTabId: this.tabId });
    await this.deps.tabs?.adopt?.(t.id, this.tabId); // 多个 AI：自己开的标签页归自己
    this.tabStack.push(this.tabId);
    this.tabId = t.id;
    if (url) await this.waitLoad();
  }

  async c_switchTab(a) {
    const cur = await chrome.tabs.get(this.tabId);
    const end = Date.now() + (a.opts.timeout ?? this.settings.timeout);
    const key = String(a.target || a.value || '').trim();
    const usable = (x) => !this.deps.tabs || this.deps.tabs.usable(x.id);
    const mine = this.deps.tabs?.mine;
    for (;;) {
      const tabs = await chrome.tabs.query({ windowId: cur.windowId });
      // 序号和 last：AI 只数自己在用的，按打开先后（窗口里还有用户的标签页；后台页面打开的新标签页也不排在窗口最后）
      const list = mine ? tabs.filter((x) => x.id === this.tabId || mine(x.id)).sort((x, y) => x.id - y.id) : tabs;
      let t = null;
      if (/^-?\d+$/.test(key)) { const n = parseInt(key, 10); t = n > 0 ? list[n - 1] : list[list.length + n]; }
      else if (key === 'last') t = list[list.length - 1];
      else {
        // 按网址 / 标题找：AI 先找自己在用的；跳过别的 AI 正在操作的标签页；只有它们匹配时，下面拿标签会报出是谁占着
        const match = (x) => (x.url || '').includes(key) || (x.pendingUrl || '').includes(key) || (x.title || '').includes(key);
        t = (mine && list.find((x) => x.id !== this.tabId && match(x))) || tabs.find((x) => x.id !== this.tabId && match(x) && usable(x)) || tabs.find((x) => match(x) && usable(x)) || tabs.find(match);
      }
      if (t) {
        if (this.deps.tabs && t.id !== this.tabId) await this.deps.tabs.claim(t.id);
        await this.show(t.id, cur.active);
        if (t.id !== this.tabId) this.tabStack.push(this.tabId);
        this.tabId = t.id;
        if (t.status !== 'complete') await this.waitLoad();
        return;
      }
      if (Date.now() > end) throw new Error($t('run.tabNotFound', { key }));
      await this.sleep(300);
    }
  }

  async c_closeTab() {
    const closing = this.tabId;
    const wasFront = await this.isFront();
    let back = this.tabStack.pop();
    if (back != null && !(await chrome.tabs.get(back).catch(() => null))) back = null;
    if (back != null && this.deps.tabs && !this.deps.tabs.usable(back)) back = null; // 这期间被别的 AI 拿走了：换一个
    if (back == null) {
      const cur = await chrome.tabs.get(closing);
      const tabs = await chrome.tabs.query({ windowId: cur.windowId });
      back = tabs.find((t) => t.id !== closing && (!this.deps.tabs || (this.deps.tabs.mine || this.deps.tabs.usable)(t.id)))?.id; // 不退回到别的 AI 占着的标签页；AI 也不退到用户的标签页
    }
    await chrome.tabs.remove(closing);
    this.attachedTabs.delete(closing);
    if (back == null) { this.noTab = true; return; } // 关掉的是最后一个：后面没有步骤就算完成
    if (this.deps.tabs) await this.deps.tabs.claim(back);
    this.tabId = back;
    await this.show(back, wasFront);
  }

  async c_waitUrl(a) {
    const pat = a.value || a.target;
    const m = String(pat).match(/^\/(.+)\/([dgimsuy]*)$/);
    const test = m ? ((u) => new RegExp(m[1], m[2]).test(u)) : (u) => u.includes(pat);
    const end = Date.now() + (a.opts.timeout ?? this.settings.timeout);
    for (;;) {
      const t = await chrome.tabs.get(this.tabId);
      if (test(t.url || '')) return;
      if (Date.now() > end) throw new Error($t('run.waitUrlTimeout', { pattern: pat, url: t.url }));
      await this.sleep(200);
    }
  }

  async clickLike(a, { button = 'left', count = 1 } = {}) {
    const native = await this.useNative(a);
    // xy:x,y 坐标点击（AI 视觉定位 / canvas）：CDP 下直接点该坐标，不取元素中心
    const xy = String(a.target).match(/^xy:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)$/);
    if (xy && native) {
      await this.armDialogs();
      await this.nativeClick(a, { x: +xy[1], y: +xy[2] }, await this.frameOffset(a.opts.frame), { button, count });
      return;
    }
    if (xy && (await this.useCdp(a))) {
      const off = await this.frameOffset(a.opts.frame);
      await cdp.click(this.tabId, +xy[1] + off.x, +xy[2] + off.y, { ...this.feel(), button, clickCount: count });
      return;
    }
    const el = await this.findEl(a, { enabled: true });
    if (button === 'left' && el.fileInput) throw new Error($t('content.notFileInput'));
    const doIt = async () => {
      if (!native && !(await this.useCdp(a))) {
        await this.armDialogs();
        const opened = button === 'left' ? this.watchNewTab(el.link) : null;
        await this.content('act', { action: count === 2 ? 'dblclick' : button === 'right' ? 'rightClick' : 'click', handle: el.handle, target: el.target, opts: this.domOpts(a) }, a.opts.frame);
        await opened?.();
        return;
      }
      let g = el;
      const t0 = Date.now();
      while (g.obscuredBy && !a.opts.force && Date.now() - t0 < 2000) {
        await this.sleep(200);
        g = await this.content('locate', { handle: el.handle, target: el.target, scroll: true }, a.opts.frame);
        if (!g.found) throw new Error($t('run.elGone'));
      }
      if (g.obscuredBy && !a.opts.force) {
        if (native) throw new Error($t('run.nativeBlocked'));
        // 被遮挡时退回 JS 点击，保证流程不中断
        this.log('warn', $t('run.obscured', { by: g.obscuredBy }));
        const opened = this.watchNewTab(el.link);
        await this.content('act', { action: count === 2 ? 'dblclick' : 'click', handle: el.handle, target: el.target, opts: a.opts }, a.opts.frame);
        await opened?.();
        return;
      }
      const off = await this.frameOffset(a.opts.frame);
      const p = this.clickPoint(g, a.opts.offset);
      if (native) {
        await this.armDialogs();
        await this.nativeClick(a, p, off, { button, count, el: { ...g, handle: el.handle, target: el.target } });
      } else await cdp.click(this.tabId, p.x + off.x, p.y + off.y, { ...this.feel(g), button, clickCount: count });
    };
    if (a.opts.waitNav) await this.waitNavAfter(doIt);
    else await doIt();
    return el.healed ? { healed: el.healed } : undefined;
  }

  c_click(a) { return this.clickLike(a, { button: a.opts.button || 'left' }); }
  c_dblclick(a) { return this.clickLike(a, { count: 2 }); }
  c_rightClick(a) { return this.clickLike(a, { button: 'right' }); }

  async c_hover(a) {
    const el = await this.findEl(a);
    if (await this.useNative(a)) await this.nativePoint(a, this.clickPoint(el), await this.frameOffset(a.opts.frame), { el });
    else if (await this.useCdp(a)) {
      const off = await this.frameOffset(a.opts.frame);
      const p = this.clickPoint(el);
      await cdp.mouseMove(this.tabId, p.x + off.x, p.y + off.y, this.feel(el));
    } else await this.content('act', { action: 'hover', handle: el.handle, target: el.target, opts: this.domOpts(a) }, a.opts.frame);
  }

  // 合成事件输入。拟人时分段发给页面：单条消息有 30 秒上限，「停止」也能在两段之间生效
  async domTypeParts(a, el, text) {
    const o = this.domOpts(a);
    const chars = [...text];
    const paced = o.human && !o.delay && chars.length <= H.MAX_TYPED;
    const size = paced ? 24 : Math.max(chars.length, 1);
    let r;
    for (let i = 0; i === 0 || i < chars.length; i += size) {
      this.guard();
      r = await this.content('act', {
        action: 'type', handle: el.handle, target: el.target, value: chars.slice(i, i + size).join(''),
        opts: { ...o, human: paced, first: i === 0, last: i + size >= chars.length },
      }, a.opts.frame);
    }
    return r;
  }

  async c_type(a) {
    const el = await this.findEl(a, { enabled: true });
    if (el.fileInput) throw new Error($t('content.notFileInput'));
    const text = a.value == null ? '' : String(a.value);
    if (await this.useNative(a)) return this.nativeType(a, el, text);
    if (!(await this.useCdp(a))) {
      await this.armDialogs();
      const r = await this.domTypeParts(a, el, text);
      const took = text === '' || r.value == null || String(r.value).includes(text);
      if (took || (a.opts.engine || this.engine) !== 'auto') {
        if (a.opts.enter) await this.content('act', { action: 'press', handle: el.handle, target: el.target, value: 'Enter', opts: this.domOpts(a) }, a.opts.frame);
        return;
      }
      this.log('warn', $t('run.domTypeFailed', { value: String(r.value).slice(0, 40) }));
      await this.useCdp(a, true);
    }
    if (this.human && !el.obscuredBy) {
      const off = await this.frameOffset(a.opts.frame);
      const p = this.clickPoint(el);
      await cdp.click(this.tabId, p.x + off.x, p.y + off.y, this.feel(el));
    }
    const keep = a.opts.clear === false;
    const f = await this.content('act', { action: 'focusClear', handle: el.handle, target: el.target, opts: { keep } }, a.opts.frame);
    if (!keep && f.hadValue) {
      await cdp.press(this.tabId, 'Mod+A', { human: false });
      await cdp.press(this.tabId, 'Backspace', { human: false });
    }
    await cdp.typeText(this.tabId, text, { human: this.human, pace: this.pace, delay: a.opts.delay });
    if (a.opts.enter) await cdp.press(this.tabId, 'Enter', { human: this.human });
  }

  async c_press(a) {
    let el = null;
    if (a.target) {
      el = await this.findEl(a);
      await this.content('act', { action: 'focus', handle: el.handle, target: el.target }, a.opts.frame);
    }
    const keys = String(a.value || '').split(/\s+(?=\S)/).filter(Boolean);
    const native = await this.useNative(a);
    for (const [i, k] of keys.entries()) {
      if (native) await this.nativePress(a, k);
      else if (await this.useCdp(a)) await cdp.press(this.tabId, k, { human: this.human });
      else { await this.armDialogs(); await this.content('act', { action: 'press', handle: el?.handle, target: el?.target, value: k, opts: this.domOpts(a) }, a.opts.frame); }
      if (this.human && i < keys.length - 1) await this.sleep(H.keyGap('', '', this.pace));
    }
  }

  async c_select(a) {
    const el = await this.findEl(a, { enabled: true });
    // 下拉框的原生弹层没法用事件操作，真实输入时也只把鼠标移过去，再直接选中
    const native = await this.useNative(a);
    const real = native || (await this.useCdp(a));
    if (native) await this.nativePoint(a, this.clickPoint(el), await this.frameOffset(a.opts.frame), { el });
    else if (real) {
      const off = await this.frameOffset(a.opts.frame);
      const p = this.clickPoint(el);
      await cdp.mouseMove(this.tabId, p.x + off.x, p.y + off.y, this.feel(el));
    }
    const r = await this.content('act', { action: 'select', handle: el.handle, target: el.target, value: a.value, opts: real ? {} : this.domOpts(a) }, a.opts.frame);
    this.log('info', $t('run.selected', { option: r.selected }));
  }

  async checkLike(a, want) {
    const el = await this.findEl(a);
    if (el.checked === want) return;
    await this.clickLike({ ...a, target: el.target, targets: [] });
    const s = await this.content('locate', { target: el.target, handle: el.handle }, a.opts.frame);
    if (s.checked !== undefined && s.checked !== want) throw new Error($t('run.checkNoChange', { action: want ? $t('run.checkAction') : $t('run.uncheckAction') }));
  }

  c_check(a) { return this.checkLike(a, true); }
  c_uncheck(a) { return this.checkLike(a, false); }

  async c_scroll(a) {
    const v = String(a.value || '').trim();
    let el = null;
    if (a.target) el = await this.findEl(a, { scroll: !v });
    if (!v) return;
    const delta = parseFloat(v);
    if (!Number.isNaN(delta) && /^[+-]?\d/.test(v) && (await this.useNative(a))) {
      await this.nativeWheel(a, el, delta);
      await this.sleep(150);
      return;
    }
    if (!Number.isNaN(delta) && /^[+-]?\d/.test(v) && (await this.useCdp(a))) {
      let center = el?.center;
      if (!center) {
        const info = await this.content('info', {}, a.opts.frame);
        center = { x: Math.min(info.innerW / 2, rand(300, 600)), y: Math.min(info.innerH / 2, rand(250, 450)) };
      }
      const { x, y } = await this.pagePoint(a.opts.frame, center);
      await cdp.wheel(this.tabId, x, y, delta, { human: this.human });
      await this.sleep(150);
      return;
    }
    await this.content('act', { action: 'scroll', handle: el?.handle, target: el?.target, value: v }, a.opts.frame);
    await this.sleep(200);
  }

  async c_drag(a) {
    if (await this.useNative(a)) return this.nativeDrag(a);
    await this.useCdp(a, true);
    const dest = { ...a, target: a.value, targets: [] };
    const from = await this.findEl(a);
    const to = await this.findEl(dest, { scroll: false });
    const start = await this.pagePoint(a.opts.frame, from.center);
    const end = await this.pagePoint(dest.opts.frame, to.center);
    await cdp.drag(this.tabId, start, end, { human: this.human, pace: this.pace });
  }

  async c_upload(a) {
    const param = /^\$\{([^{}]+)\}$/.exec(a.raw.value)?.[1];
    const picked = param && this.deps.uploads?.get(param);
    const paths = picked ? null : uploadPaths(a.value, (await chrome.runtime.getPlatformInfo()).os);
    const { success, failure, frame, timeout = this.settings.timeout } = a.opts;
    if (failure && !success) throw new Error($t('cmd.upload.opts.failure'));
    const guard = () => {
      if (a.signal?.aborted) throw new Error($t('run.stepAborted'));
      this.guard();
    };
    const visible = async (target) => {
      if (!target) return false;
      const state = await this.content('state', { target }, frame);
      if (state.error) throw new Error(trMsg(state.error));
      return state.visible;
    };
    guard();
    await this.useCdp(a, true);
    const el = await this.findEl(a, { visible: false, enabled: true, scroll: false });
    // 只接受本次操作后出现的新提示，避免上一份文件的结果被重复使用。
    if (success && (await visible(failure) || await visible(success))) {
      throw Object.assign(new Error($t('run.fileStale')), { noRetry: true });
    }
    guard();
    const { token } = await this.content('act', { action: 'markUpload', handle: el.handle, target: el.target }, a.opts.frame);
    const progress = (percent) => {
      if (!a.signal?.aborted) this.emit({ type: 'uploadProgress', percent });
    };
    const hide = () => this.emit({ type: 'uploadProgress', percent: null });
    a.signal?.addEventListener('abort', hide, { once: true });
    try {
      guard();
      await selectFiles(this.tabId, { token, paths, picked, nested: !!a.opts.frame, guard, progress });
      guard();
      this.log('info', $t('run.filesSelected', { n: (paths || picked).length }));
      if (!success) return;
      progress('waiting');
      const end = Date.now() + Number(timeout);
      for (;;) {
        guard();
        if (await visible(failure)) throw new Error($t('run.fileRejected', { target: failure }));
        if (await visible(success)) {
          this.log('info', $t('run.fileConfirmed', { target: success }));
          return;
        }
        if (!(Date.now() < end)) throw new Error($t('run.fileUnconfirmed', { target: success }));
        await this.sleep(200);
      }
    } catch (e) {
      // 触发选文件后网站可能已经接收了文件，不能因等待提示失败就重复提交。
      e.noRetry = true;
      throw e;
    } finally {
      a.signal?.removeEventListener('abort', hide);
      if (picked || success) progress(null);
    }
  }

  async c_wait(a) { await this.sleep(parseInt(a.value || a.target, 10) || 1000); }

  async c_waitFor(a) {
    const want = (a.value || 'visible').trim();
    const end = Date.now() + (a.opts.timeout ?? this.settings.timeout);
    let s = {};
    for (;;) {
      try { s = await this.content('state', { target: a.target, index: a.opts.index }, a.opts.frame); }
      catch (e) { if (e.noRetry) throw e; s = { error: e.message }; }
      const ok = { visible: s.visible, hidden: !s.visible, attached: s.attached, detached: s.attached === false, enabled: s.enabled }[want];
      if (ok) return;
      if (Date.now() > end) throw new Error($t('run.waitStateTimeout', { target: a.target, state: want }));
      await this.sleep(200);
    }
  }

  async c_assert(a) {
    if (a.target) {
      const el = await this.findEl(a, { scroll: false });
      const v = interpolate(a.value || '', this.vars);
      if (v) {
        const { value } = await this.content('read', { handle: el.handle, target: el.target, prop: 'text' }, a.opts.frame);
        if (!String(value).includes(v)) throw new Error($t('run.assertText', { text: String(value).slice(0, 80), want: v }));
      }
      return;
    }
    const expr = String(a.value || '').replace(/^=/, '');
    if (!evaluate(expr, this.vars)) throw new Error($t('run.assertExpr', { expr }));
  }

  async c_extract(a) {
    const name = a.value || 'result';
    const prop = a.opts.prop || 'text';
    if (prop === 'count') {
      this.vars[name] = (await this.content('read', { target: a.target, prop: 'count' }, a.opts.frame)).value;
    } else if (a.opts.all) {
      await this.findEl(a, { visible: false, scroll: false }).catch((e) => { if (!a.opts.optional) throw e; });
      this.vars[name] = (await this.content('read', { target: a.target, prop, all: true }, a.opts.frame)).value;
    } else {
      const el = await this.findEl(a, { visible: false, scroll: false });
      this.vars[name] = (await this.content('read', { handle: el.handle, target: el.target, prop }, a.opts.frame)).value;
    }
    this.log('info', `${name} = ${preview(this.vars[name])}`);
  }

  async c_scrape(a) {
    const name = a.value || 'data';
    await this.findEl(a, { visible: false, scroll: false });
    const rows = (await this.content('scrape', { target: a.target, fields: a.opts.fields, limit: a.opts.limit }, a.opts.frame)).value;
    const prev = Array.isArray(this.vars[name]) && a.opts.append ? this.vars[name] : [];
    this.vars[name] = prev.concat(rows);
    this.log('info', $t('run.scraped', { n: rows.length, name, total: this.vars[name].length }));
    // 质量检查：某个字段在绝大多数行里都是空，多半是定位写错了（比报错更隐蔽）
    const empty = emptyFields(rows);
    if (empty.length) this.log('warn', $t('run.emptyFields', { fields: empty.join($t('common.enumSep')) }));
    this.emit({ type: 'data', name, count: this.vars[name].length });
  }

  async c_set(a) {
    const name = a.target;
    if (!name) throw new Error($t('run.setNeedsName'));
    this.vars[name] = valueOf(a.value ?? '', this.vars);
    this.log('info', `${name} = ${preview(this.vars[name])}`);
  }

  async c_eval(a) {
    const code = interpolate(a.value || '', this.vars);
    let v;
    if (await this.useCdp(a)) v = await cdp.evaluate(this.tabId, code);
    else {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: this.tabId }, world: 'MAIN',
        func: async (src) => {
          const AsyncFunction = (async () => {}).constructor;
          try {
            let fn;
            try { fn = new AsyncFunction(`return (${src}\n)`); } catch (e) { if (!(e instanceof SyntaxError)) throw e; fn = new AsyncFunction(src); }
            return { v: await fn() };
          } catch (e) { return { e: String(e && e.message || e), csp: e instanceof EvalError || /unsafe-eval|Content Security Policy/i.test(String(e && e.message)) }; }
        },
        args: [code],
      });
      const res = r?.result || {};
      if (res.e && res.csp && (a.opts.engine || this.engine) === 'auto') {
        this.log('info', $t('run.cspFallback'));
        await this.useCdp(a, true);
        v = await cdp.evaluate(this.tabId, code);
      } else if (res.e) throw new Error($t('cdp.scriptError') + res.e);
      else v = res.v;
    }
    if (a.target) this.vars[a.target] = v;
    this.log('info', `eval → ${preview(v)}`);
  }

  async c_log(a) { this.log('info', a.value); }

  async c_screenshot(a) {
    let url;
    const el = a.target ? await this.findEl(a) : null;
    if (el) el.rect = await this.pagePoint(a.opts.frame, el.rect);
    if (await this.useCdp(a, !!a.opts.full)) {
      url = await cdp.screenshot(this.tabId, { clip: el?.rect, full: !!a.opts.full });
    } else {
      try {
        url = await this.captureVisible();
        if (el) url = await cropDataUrl(url, el.rect, (await this.content('info')).dpr || 1);
      } catch (e) {
        if ((a.opts.engine || this.engine) !== 'auto') throw e;
        await this.useCdp(a, true);
        url = await cdp.screenshot(this.tabId, { clip: el?.rect });
      }
    }
    const name = a.value || 'screenshot';
    if (/\.png$/i.test(name)) await this.ownDownload({ url, filename: safeName(name), saveAs: false });
    else this.vars[name] = url;
    this.emit({ type: 'screenshot', url });
  }

  async c_export(a) {
    const data = this.vars[a.target];
    if (data == null) throw new Error($t('run.varEmpty', { name: a.target }));
    const name = a.value || `${a.target}.csv`;
    const csv = /\.csv$/i.test(name);
    const text = csv ? toCSV(data) : JSON.stringify(data, null, 2);
    const url = `data:${csv ? 'text/csv' : 'application/json'};charset=utf-8,` + encodeURIComponent((csv ? '﻿' : '') + text);
    await this.ownDownload({ url, filename: safeName(name), saveAs: false });
    this.log('info', Array.isArray(data) ? $t('run.exportedN', { n: data.length, file: name }) : $t('run.exported', { file: name }));
  }

  // 网络监听两种实现：已接管 / 静默启动 / CDP 引擎 → CDP Network 域；
  // 否则（智能 / DOM 模式）→ 在页面环境挂钩 fetch / XHR（content/netHook.js），不接管页面、不出现提示条。
  // types 含 EventSource / WebSocket 时逐条记录 SSE 消息与 WebSocket 帧（两种实现都支持）；
  // 挂钩抓不到 fetch / XHR / SSE / WebSocket 以外的资源（如文档本身的响应）：opts.types 含 Document 等时仍需 CDP。
  async c_listen(a) {
    const types = normTypes(a.opts.types);
    const needCdp = !!types?.some((t) => !HOOK_TYPES.includes(t));
    const typesNote = types ? ` (${types.join(', ')})` : '';
    if (await this.useCdp(a, needCdp)) {
      await stopHook(this.tabId);
      await cdp.listenStart(this.tabId, { pattern: a.target, method: a.opts.method, types });
      this.log('info', $t('net.listenCdp', { target: a.target || $t('net.all') }) + typesNote);
      return;
    }
    const cond = { pattern: a.target || '', method: a.opts.method ? String(a.opts.method).toUpperCase().split(/[,\s]+/).filter(Boolean) : null, types };
    await hookStart(this.tabId, cond);
    (this.hookTabs ||= new Set()).add(this.tabId);
    await chrome.scripting.executeScript({ target: { tabId: this.tabId }, world: 'MAIN', files: hookFiles([cond]) }).catch(() => {});
    await this.content('netStart', { cfg: cond }).catch(() => {});
    this.log('info', $t('net.listenHook', { target: a.target || $t('net.all') }) + typesNote);
  }

  // 取包规则：
  //   count 个都到了才一起取走（结果为数组）；超时时 fitCount=false 返回已收到的，否则报错且不取走任何包；
  //   all 立即取走当前已收到的全部匹配包；pick 只保留内容（body / data）中的某个路径
  async c_waitPacket(a) {
    const o = a.opts;
    const timeout = o.timeout ?? Math.max(this.settings.timeout, 15000);
    const all = o.all === true || o.all === 'true';
    const count = all ? 0 : Math.max(1, parseInt(o.count, 10) || 1);
    const fit = o.fitCount !== false && o.fitCount !== 'false';
    const types = normTypes(o.types);
    const hl = hookTabs.get(this.tabId);
    const take = async (min, max) => {
      if (!hl) return cdp.takePackets(this.tabId, { pattern: a.target, types, min, max });
      const r = await this.content('netTake', { pattern: a.target, base: hl.pattern, method: hl.method, types: types || hl.types, min, max }).catch(() => null);
      return { pkts: (r?.pkts || []).map(finishPacket), available: r?.available || 0 };
    };
    let got;
    if (all) got = (await take(0, 0)).pkts;
    else {
      const end = Date.now() + timeout;
      for (;;) {
        this.guard();
        const r = await take(count, count);
        if (r.pkts.length) { got = r.pkts; break; }
        if (Date.now() > end) {
          if (fit) throw new Error($t('net.packetTimeout', { ms: timeout }) + (count > 1 ? $t('net.packetCount', { want: count, got: r.available }) : ''));
          got = (await take(0, count)).pkts;
          break;
        }
        await sleep(hl ? 200 : 100);
      }
    }
    const single = !all && count === 1;
    let v = single ? got[0] ?? null : got;
    if (o.pick) v = pickPackets(v, o.pick, single);
    const name = a.value || 'packet';
    this.vars[name] = v;
    if (single && got[0]) this.log('info', $t('net.gotPacket', { label: pktLabel(got[0]) }));
    else this.log('info', $t('net.gotPackets', { n: got.length }) + (got.length ? $t('net.lastPacket', { label: pktLabel(got[got.length - 1]) }) : ''));
  }

  async c_stopListen() {
    if (hookTabs.has(this.tabId)) await stopHook(this.tabId);
    await cdp.listenStop(this.tabId);
  }

  async c_dialog(a) {
    this.settings.dialog = a.value || 'accept';
    this.dialogText = a.opts.text || '';
    if (await this.useCdp(a)) cdp.setDialog(this.tabId, this.settings.dialog, a.opts.text || '');
  }

  // 调用流程 / 片段。片段声明了 params / outputs 时在独立作用域运行：
  //   参数来源（优先级）：opts.args → 调用方同名变量 → 参数默认值；结束后只把 outputs 带回调用方
  //   value 填变量名时：单个输出直接赋值，多个输出赋为对象；不填则按同名写回
  async c_call(a) {
    if (this.callDepth > 8) throw new Error($t('run.callTooDeep'));
    const sub = await this.deps.getFlow(a.target);
    if (!sub) throw new Error($t('run.flowNotFound', { name: a.target }));
    const isolated = !!(sub.params?.length || sub.outputs?.length);
    const label = sub.kind === 'segment' ? $t('common.segment') : $t('common.flow');
    this.log('info', $t('run.callStart', { kind: label, name: sub.name }));
    this.emit({ type: 'segment', status: 'start', id: sub.id, name: sub.name });
    const saved = this.vars;
    this.callDepth++;
    try {
      if (isolated) {
        const args = a.opts.args || {};
        const child = { ...(sub.vars || {}) };
        for (const p of sub.params || []) {
          if (p.name in args) child[p.name] = args[p.name];
          else if (p.name in saved) child[p.name] = saved[p.name];
          else if (p.default !== undefined && !(p.name in child)) child[p.name] = p.default;
        }
        for (const [k, v] of Object.entries(args)) if (!(k in child)) child[k] = v;
        for (const [k, v] of Object.entries(saved)) if (k.startsWith('$')) child[k] = v;
        this.vars = child;
      } else {
        for (const [k, v] of Object.entries(sub.vars || {})) if (!(k in this.vars)) this.vars[k] = v;
      }
      if (sub.startUrl) await this.ensureStart(sub.startUrl);
      await this.execSteps(sub, 0);
      if (isolated) {
        const outs = sub.outputs || [];
        const result = Object.fromEntries(outs.map((o) => [o.name, this.vars[o.name]]));
        this.vars = saved;
        if (a.value) saved[a.value] = outs.length === 1 ? result[outs[0].name] : result;
        else Object.assign(saved, result);
        if (outs.length) this.log('info', $t('run.callOutput', { kind: label, name: sub.name, value: preview(a.value ? saved[a.value] : result) }));
      }
      this.emit({ type: 'segment', status: 'done', id: sub.id, name: sub.name });
    } catch (e) {
      this.emit({ type: 'segment', status: 'error', id: sub.id, name: sub.name, error: e.message });
      throw new Error($t('run.callFailed', { kind: label, name: sub.name, err: e.message }));
    } finally {
      this.vars = saved;
      this.callDepth--;
    }
  }

  // 片段的起始页：当前页面不匹配时自动打开（startUrl 为完整网址时）
  async ensureStart(startUrl) {
    await this.refreshBuiltins();
    const pat = interpolate(startUrl, this.vars);
    const cur = String(this.vars.$url || '');
    const norm = (u) => u.replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (cur && (cur.includes(pat) || norm(cur) === norm(pat))) return;
    if (/^https?:\/\//i.test(pat)) {
      this.log('info', $t('run.openSegStart', { url: pat }));
      await this.c_open({ target: pat, value: '', opts: {} });
    } else this.log('warn', $t('run.notSegStart', { url: pat }));
  }

  // ---------- 断点续跑 ----------
  async persistCheckpoint() {
    if (!this.deps.checkpoint || this.only != null || !this.pos || ['adhoc', 'agent'].includes(this.flow.id)) return;
    if (this.status === 'done') return this.deps.checkpoint.clear(this.flow.id);
    await this.deps.checkpoint.save({
      flowId: this.flow.id, name: this.flow.name, hash: flowHash(this.flow), status: this.status,
      pc: this.pos.pc, loops: this.pos.loops, vars: publicVars(this.vars), at: Date.now(), error: this.vars.$error || null,
    });
  }

  async c_ai(a) {
    if (!this.deps.ai?.agent) throw new Error($t('run.aiNotConfigured'));
    const goal = interpolate(a.value, this.vars);
    const r = await this.deps.ai.agent({ goal, maxSteps: a.opts.maxSteps || 10, run: this });
    if (r?.result !== undefined) this.vars.$ai = r.result;
    if (r?.usage) this.vars.$aiUsage = r.usage;
  }

  async c_aiExtract(a) {
    if (!this.deps.ai?.extract) throw new Error($t('run.aiNotConfigured'));
    const name = interpolate(a.value || 'data', this.vars);
    const page = await this.content('pageText', { target: a.target || undefined, max: 30000 }, a.opts.frame);
    const r = await this.deps.ai.extract({ instruction: a.opts.instruction || '提取页面中的主要结构化数据', schema: a.opts.schema, text: page.value, url: this.vars.$url });
    this.vars[name] = r;
    this.log('info', $t('run.aiExtracted', { name, value: preview(r) }));
  }

  // 在页面环境发请求：自动带上当前站点的登录态
  async c_request(a) {
    const url = new URL(a.target, this.vars.$url || undefined).href;
    const o = a.opts;
    const init = { method: String(o.method || (o.body != null ? 'POST' : 'GET')).toUpperCase(), headers: { ...(o.headers || {}) }, credentials: 'include' };
    if (o.body != null) {
      if (typeof o.body === 'object') {
        init.body = JSON.stringify(o.body);
        if (!Object.keys(init.headers).some((k) => k.toLowerCase() === 'content-type')) init.headers['content-type'] = 'application/json';
      } else init.body = String(o.body);
    }
    let r;
    if (o.via !== 'extension') {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: this.tabId }, world: 'MAIN',
        func: async (u, i) => {
          try {
            const resp = await fetch(u, i);
            return { status: resp.status, ok: resp.ok, headers: Object.fromEntries(resp.headers), text: await resp.text() };
          } catch (e) { return { error: String(e && e.message || e) }; }
        },
        args: [url, init],
      });
      r = res?.result;
      if (!r || r.error) throw new Error($t('run.requestFailed') + (r?.error || $t('run.noResult')));
    } else {
      const res = await fetch(url, init);
      r = { status: res.status, ok: res.ok, headers: Object.fromEntries(res.headers), text: await res.text() };
    }
    let body = r.text;
    if (o.type !== 'text') {
      try { body = JSON.parse(r.text); } catch { if (o.type === 'json') throw new Error($t('run.notJson', { status: r.status })); }
    }
    const name = a.value || 'response';
    this.vars[name] = { status: r.status, ok: r.ok, headers: r.headers, body };
    this.log('info', $t('run.requestDone', { method: init.method, url, status: r.status, name, body: preview(body) }));
  }

  async c_saveVar(a) {
    if (!a.target) throw new Error($t('run.saveVarNeedsName'));
    const v = valueOf(a.value ?? '', this.vars);
    await this.deps.kv.set(a.target, v);
    this.log('info', $t('run.savedVar', { name: a.target, value: preview(v) }));
  }

  async c_loadVar(a) {
    if (!a.target) throw new Error($t('run.loadVarNeedsName'));
    const name = a.value || a.target;
    this.vars[name] = await this.deps.kv.get(a.target);
    this.log('info', $t('run.loadedVar', { key: a.target, name, value: preview(this.vars[name]) }));
  }

  async c_appendData(a) {
    if (!a.target) throw new Error($t('run.appendNeedsName'));
    const v = valueOf(a.value ?? '', this.vars);
    const time = new Date().toLocaleString('zh-CN', { hour12: false });
    const rows = (Array.isArray(v) ? v : [v]).map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? { time, ...x } : { time, value: x }));
    const n = await this.deps.datasets.append(a.target, rows, a.opts.max || 10000);
    this.log('info', $t('run.appended', { name: a.target, n: rows.length, total: n }));
    this.emit({ type: 'dataset', name: a.target, rows: n });
  }

  async c_notify(a) {
    await chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'), title: String(a.target || 'BrowserBot'), message: String(a.value ?? ''), priority: 1 });
    this.log('info', $t('run.notified', { title: a.target, body: a.value ?? '' }));
  }

  async c_cookies(a) {
    const url = a.opts.url || this.vars.$url;
    const list = await chrome.cookies.getAll({ url });
    const name = a.value || 'cookies';
    this.vars[name] = list.map(({ name: n, value, domain, path, expirationDate, httpOnly, secure }) => ({ name: n, value, domain, path, expirationDate, httpOnly, secure }));
    this.log('info', $t('run.cookies', { n: list.length, name }));
  }

  async ownDownload(opts) {
    const id = await chrome.downloads.download(opts);
    this.ownDownloads.add(id);
    return id;
  }

  async waitDownloadDone(id, timeout) {
    const end = Date.now() + timeout;
    for (;;) {
      const [it] = await chrome.downloads.search({ id });
      if (it?.state === 'complete') return { id, url: it.finalUrl || it.url, filename: it.filename, fileSize: it.fileSize, mime: it.mime };
      if (it?.state === 'interrupted') throw new Error($t('run.downloadFailed', { err: it.error }));
      if (Date.now() > end) throw new Error($t('run.downloadTimeout', { ms: timeout }));
      await this.sleep(300);
    }
  }

  async c_download(a) {
    let url = a.target;
    if (!/^(https?|data):/i.test(url)) {
      const el = await this.findEl(a, { visible: false, scroll: false });
      url = (await this.content('read', { handle: el.handle, target: el.target, prop: 'link' }, a.opts.frame)).value;
      if (!url) throw new Error($t('run.noHref'));
    }
    url = new URL(url, this.vars.$url || undefined).href;
    const id = await this.ownDownload({ url, filename: a.value ? safeName(a.value) : undefined, saveAs: false, conflictAction: 'uniquify' });
    this.vars.$download = await this.waitDownloadDone(id, a.opts.timeout ?? 120000);
    this.log('info', $t('run.downloaded', { file: this.vars.$download.filename }));
  }

  async c_waitDownload(a) {
    const timeout = a.opts.timeout ?? 60000;
    const end = Date.now() + timeout;
    let id;
    for (;;) {
      while (this.dlQueue.length && this.ownDownloads.has(this.dlQueue[0].item.id)) this.dlQueue.shift();
      if (this.dlQueue.length) {
        // 同时有别的运行（别的 AI）也在下载：只认自己页面发起的
        const { item, who: owner } = this.dlQueue.shift();
        const who = await owner;
        if (who === 'ambiguous') throw new Error($t('run.downloadAmbiguous', { file: (item.filename || item.finalUrl || item.url || '').split(/[\\/]/).pop() }));
        if (who === 'mine') { id = item.id; break; }
        continue;
      }
      if (Date.now() > end) throw new Error($t('run.noNewDownload', { ms: timeout }));
      await this.sleep(200);
    }
    const item = await this.waitDownloadDone(id, Math.max(1000, end - Date.now()));
    this.vars[a.value || '$download'] = item;
    this.log('info', $t('run.downloadDone', { file: item.filename }));
  }

  // 人工介入：验证码、扫码登录、二次验证等，处理完在面板点「继续」
  async c_waitUser(a) {
    const msg = a.value || $t('run.waitUserDefault');
    if (this.nativeOn) await bridgeRequest('input.release', {}, 5000).catch(() => {}); // 用户要用鼠标了：之后以指针的新位置为准
    const limit = Number(a.opts.timeout ?? this.settings.waitUserTimeout) || 0;
    this.log('warn', $t('run.waitUser', { msg, max: limit ? $t('run.waitUserMax', { time: fmtMs(limit) }) : '' }));
    this.paused = true;
    await chrome.tabs.update(this.tabId, { active: true }).catch(() => {}); // 要用户在这个页面上操作：切过来给他看
    this.emit({ type: 'run', status: 'paused', waitUser: msg, until: limit ? Date.now() + limit : null });
    let timer;
    try {
      await new Promise((resolve, reject) => {
        this.resumeFn = resolve;
        if (limit) timer = setTimeout(() => reject(new Error($t('run.waitUserTimeout', { time: fmtMs(limit) }))), limit);
      });
    } catch (e) {
      this.paused = false;
      this.resumeFn = null;
      this.emit({ type: 'run', status: 'running' });
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.resumeFn = null;
    if (this.stopRequested) throw new StopError();
    if (this.stepping) { this.paused = true; this.skipBp = true; }
    if (this.foreground) await chrome.tabs.update(this.tabId, { active: true }).catch(() => {});
  }

  async c_initJs(a) {
    await this.useCdp(a, true);
    await cdp.send(this.tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: interpolate(a.value, this.vars) });
    this.log('info', $t('run.initJsDone'));
  }

  async c_aiClick(a) {
    if (!this.deps.ai?.locate) throw new Error($t('run.aiNotConfigured'));
    const description = a.value;
    const snapshot = await this.snapshot();
    const mode = this.deps.ai.visionMode || 'off';
    // 先只用文本快照找；找不到且允许视觉兜底时，再附带截图找一次（可返回坐标）
    let image = mode === 'always' ? await this.screenshotForAi().catch(() => null) : null;
    let r = await this.deps.ai.locate({ description, snapshot, image });
    if (r?.ref == null && r?.x == null && !image && mode === 'fallback') {
      image = await this.screenshotForAi().catch(() => null);
      if (image) {
        this.log('info', $t('run.aiClickRetryShot', { desc: description }));
        r = await this.deps.ai.locate({ description, snapshot, image });
      }
    }
    let target;
    if (r?.ref != null && snapshot.items.some((x) => x.ref === String(r.ref))) target = 'ref:' + r.ref;
    else if (r?.x != null && r?.y != null) target = `xy:${Math.round(r.x)},${Math.round(r.y)}`;
    else throw new Error($t('run.aiClickNotFound', { desc: description, reason: r?.reason ? $t('common.colon') + r.reason : '' }));
    let stable = target;
    if (target.startsWith('ref:')) stable = (await this.content('suggest', { ref: target.slice(4) }).catch(() => null))?.best || target;
    this.log('info', $t('run.aiLocated', { desc: description, loc: stable }));
    await this.clickLike({ ...a, target, targets: [] });
    return { healed: stable !== target ? stable : undefined };
  }

  // ---------- 供 AI 代理使用 ----------
  async snapshot() {
    return pageSnapshot(this.tabId, { maxItems: 200, maxText: 3000 });
  }

  async screenshotForAi() {
    if (cdp.isAttached(this.tabId) || (this.engine !== 'dom' && !(await this.isFront()) && await this.useCdp({ opts: {} }))) return cdp.screenshot(this.tabId);
    try {
      return await this.captureVisible();
    } catch (e) {
      if (await this.useCdp({ opts: {} })) return cdp.screenshot(this.tabId);
      throw e;
    }
  }

  // 执行 AI 给出的一步；ref:N 先换算成稳定定位，录入 recorded 以便保存为流程
  async agentExec(step) {
    const s = normalizeStep(step);
    if (!COMMANDS[s.cmd] || COMMANDS[s.cmd].cat === 'flow' || s.cmd === 'ai') throw new Error($t('run.agentCannot', { cmd: s.cmd }));
    const rec = { ...s };
    if (/^ref:/.test(s.target || '')) {
      const sug = await this.content('suggest', { ref: s.target.slice(4) }).catch(() => null);
      if (sug?.best) { rec.target = sug.best; if (sug.alts?.length) rec.targets = sug.alts; }
    }
    await this.dispatch(s);
    this.recorded.push(rec);
    this.emit({ type: 'agentStep', step: rec });
    return rec;
  }
}

// 页面网络挂钩：按标签页记录监听条件（bridge / Python 逐条调用时跨运行保留）；
// 只在有标签页在监听时注册（document_start、页面环境），平时不改动任何页面
const hookTabs = new Map();
// 要 SSE / WebSocket 消息时在挂钩前加一个一次性标记，让页面加载时建立的连接也能被记录
const hookFiles = (conds) => (conds.some((c) => c.types?.some((t) => t === 'eventsource' || t === 'websocket')) ? ['content/netHookMsg.js', 'content/netHook.js'] : ['content/netHook.js']);
async function syncHookScript() {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['bb-nethook'] }).catch(() => []);
  if (!hookTabs.size) {
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: ['bb-nethook'] }).catch(() => {});
    return;
  }
  const def = { id: 'bb-nethook', js: hookFiles([...hookTabs.values()]), world: 'MAIN', runAt: 'document_start', matches: ['<all_urls>'], allFrames: false, persistAcrossSessions: false };
  if (!existing.length) await chrome.scripting.registerContentScripts([def]).catch(() => chrome.scripting.updateContentScripts([def]));
  else if (existing[0].js?.join() !== def.js.join()) await chrome.scripting.updateContentScripts([def]);
}
async function hookStart(tabId, cond) {
  hookTabs.set(tabId, cond);
  await syncHookScript();
}
async function hookStop(tabId) {
  if (!hookTabs.delete(tabId)) return;
  await syncHookScript();
}
// 停止某标签页的页面挂钩监听：注销（没有其他标签页在监听时）并让页面恢复原生的 fetch / XHR 等
export async function stopHook(tabId) {
  const had = hookTabs.has(tabId);
  await hookStop(tabId);
  if (had) await chrome.tabs.sendMessage(tabId, { bb: 'netStop' }, { frameId: 0 }).catch(() => {});
}
// 页面加载时内容脚本询问：挂钩已注册时返回本标签页的监听条件（null = 本标签页没在监听，挂钩应恢复原生函数）
export function netHookState(tabId) {
  return hookTabs.size ? { cfg: hookTabs.get(tabId) || null } : null;
}

// 按元素区域裁剪可见区域截图（Service Worker 中用 OffscreenCanvas）
async function cropDataUrl(dataUrl, rect, dpr) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const sx = Math.max(0, Math.round(rect.x * dpr)), sy = Math.max(0, Math.round(rect.y * dpr));
  const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(rect.w * dpr))), sh = Math.max(1, Math.min(bmp.height - sy, Math.round(rect.h * dpr)));
  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return 'data:image/png;base64,' + btoa(bin);
}

function fmtMs(ms) {
  return ms >= 60000 ? $t('common.minutes', { n: Math.round(ms / 6000) / 10 }) : $t('common.seconds', { n: Math.round(ms / 100) / 10 });
}

function withLimit(p, ms, msg) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(msg)), ms); })]).finally(() => clearTimeout(timer));
}

// 抓取结果里大多数行为空的字段（至少 3 行时才判断）
export function emptyFields(rows) {
  if (!Array.isArray(rows) || rows.length < 3) return [];
  const keys = [...new Set(rows.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : [])))];
  return keys.filter((k) => rows.filter((r) => r?.[k] == null || r[k] === '' || (Array.isArray(r[k]) && !r[k].length)).length / rows.length >= 0.8);
}

// 流程步骤指纹：步骤改过之后不允许从旧断点续跑。对象的键先排序再计算：
// chrome.storage 读回的对象键是排好序的，与代码 / 编辑器里的顺序不一定相同
export function flowHash(flow) {
  return hashStr(stableJson(flow.steps || [])) + ':' + (flow.steps || []).length;
}

// 旧版指纹（键按原顺序）：用于识别更新前保存的断点和演示记录
export function legacyFlowHash(flow) {
  return hashStr(JSON.stringify(flow.steps || [])) + ':' + (flow.steps || []).length;
}

function hashStr(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : stableJson(x))).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}

function safeName(n) {
  return String(n).replace(/[\\:*?"<>|]/g, '_').replace(/^\/+/, '');
}


function publicVars(vars) {
  const out = {};
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === 'string' && v.startsWith('data:') && v.length > 2000) out[k] = v.slice(0, 64) + '…';
    else out[k] = v;
  }
  return out;
}

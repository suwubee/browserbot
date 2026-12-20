// 用默认设置（智能引擎）在普通启动的 Chrome（不带静默参数）里运行内置演示流程，
// 检查：流程是否跑通、有没有接管页面（chrome.debugger.attach 次数）、有没有出现调试提示条（视口高度变化）。
//   node tests/real-demos.mjs        （需要外网）
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib/harness.mjs';

const ONLY = process.env.ONLY;
const DEMOS = [
  { id: 'ex_amazon_search', check: (v) => v.items?.length >= 20 },
  { id: 'ex_amazon_detail', check: (v) => !!v.title && !!v.price },
  { id: 'ex_tiktok_followers', check: (v) => v.followers > 0 },
  { id: 'ex_github_stars', check: (v) => v.stars > 1000 },
  { id: 'ex_tiktok_search', check: (v) => v.videos?.length > 0, mayNeedLogin: true },
  { id: 'ex_listen', check: (v) => v.quotes?.length >= 30 },
];

const b = await launch({ extPath: fileURLToPath(new URL('../extension', import.meta.url)), headless: false });
await b.evalSW(`self.__att = 0; self.__orig ??= chrome.debugger.attach; chrome.debugger.attach = (...a) => { self.__att++; return self.__orig.apply(chrome.debugger, a); }; 1`);
let pass = 0;
for (const d of DEMOS.filter((x) => !ONLY || ONLY.split('|').includes(x.id))) {
  const t = await b.open('https://example.com/');
  await sleep(800);
  const h0 = await t.eval('innerHeight');
  await b.evalSW('self.__att = 0');
  const t0 = Date.now();
  // 在扩展里等待结果：遇到暂停（如需要登录的人工步骤）就停止；整体最多 150 秒，绝不无限等待
  const out = await b.evalSW(`(async () => {
    const p = BB.api('run', { flowId: ${JSON.stringify(d.id)}, tabId: ${t.tabId}, wait: true });
    const end = Date.now() + 150000;
    while (Date.now() < end) {
      const done = await Promise.race([p.then((x) => ({ x }), (e) => ({ x: { ok: false, error: e.message } })), new Promise((r) => setTimeout(() => r(null), 500))]);
      if (done) return { result: done.x };
      const mine = ((await BB.api('state')).runs || []).find((x) => x.flowId === ${JSON.stringify(d.id)});
      if (mine && mine.status === 'paused') { await BB.api('stop', { runId: mine.id }); return { paused: true, result: await p }; }
    }
    return { timeout: true };
  })()`);
  const r = out.result || { ok: false, error: '超过 150 秒' };
  const note = out.paused ? '暂停等待人工登录（符合预期：未登录时 TikTok 不显示搜索结果）' : '';
  const att = await b.evalSW('self.__att');
  const h1 = await t.eval('innerHeight').catch(() => null);
  const passed = note ? true : !!(r?.ok && d.check(r.vars || {}));
  if (passed) pass++;
  const v = r?.vars || {};
  const brief = Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('$') && !['page', 'pages', 'raw', 'pkt', 'api', 'n', 'last', 'todos'].includes(k)).map(([k, x]) => [k, Array.isArray(x) ? `[${x.length}] ` + JSON.stringify(x[0]).slice(0, 90) : x]));
  console.log(`${passed ? '✔' : '✘'} ${d.id}（${((Date.now() - t0) / 1000).toFixed(1)}s）接管 ${att} 次 · 视口 ${h0} → ${h1}${h1 != null && h0 - h1 >= 30 ? ' ⚠ 出现调试提示条' : ' · 无提示条'}${note ? '\n    ' + note : ''}${r?.error ? '\n    错误：' + r.error : ''}\n    ${JSON.stringify(brief).slice(0, 400)}`);
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  await sleep(1500); // 让提示条（如有）消失，避免影响下一个流程的测量
}
console.log(`\n${pass}/${DEMOS.filter((x) => !ONLY || ONLY.split('|').includes(x.id)).length} 通过`);
await b.close();

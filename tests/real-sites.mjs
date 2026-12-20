// 真实网站冒烟测试（需要外网，不在 npm test 中）：常见自动化流程在真实页面上能否跑通。
//   node tests/real-sites.mjs            新开一个有界面的隔离 Chrome 运行
//   node tests/real-sites.mjs --dev      在 tools/dev-browser.mjs 启动的开发浏览器里运行（可复用你的登录态）
//   ONLY=亚马逊 node tests/real-sites.mjs
// 每个流程都是普通的 BrowserBot 流程 JSON，可以直接粘贴进编辑器使用。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib/harness.mjs';
import { connectDev } from './lib/attach.mjs';

const OUT = fileURLToPath(new URL('./real-out/', import.meta.url));
mkdirSync(OUT, { recursive: true });

export const FLOWS = [
  {
    name: '亚马逊：搜索结果抓取（2 页）',
    check: (v) => v.items?.length >= 20 && v.items.filter((x) => x.title && x.asin).length >= 15,
    flow: {
      vars: { keyword: 'wireless earbuds', pages: 2 },
      steps: [
        { cmd: 'open', target: 'https://www.amazon.com/s?k=${encode(keyword)}' },
        { cmd: 'set', target: 'page', value: '=1' },
        { cmd: 'while', value: 'page <= pages', opts: { max: 5 } },
        { cmd: 'waitFor', target: 'css:div[data-component-type="s-search-result"]', opts: { timeout: 20000 } },
        { cmd: 'scrape', target: 'css:div[data-component-type="s-search-result"][data-asin]:not([data-asin=""])', value: 'items', opts: { append: true, fields: {
          asin: '| @data-asin',
          title: 'css:h2 | text',
          price: 'css:.a-price:not(.a-text-price) .a-offscreen | text',
          rating: 'css:.a-icon-alt | text',
          reviews: 'css:[data-cy="reviews-block"] a[href*="customerReviews"] | text',
          link: 'css:a[href*="/dp/"] | href',
        } } },
        { cmd: 'set', target: 'page', value: '=page + 1' },
        { cmd: 'if', value: 'page <= pages' },
        { cmd: 'click', target: 'css:a.s-pagination-next', opts: { waitNav: true } },
        { cmd: 'end' },
        { cmd: 'end' },
      ],
    },
  },
  {
    name: '亚马逊：商品详情提取',
    check: (v) => v.title && (v.price || v.availability),
    flow: {
      steps: [
        { cmd: 'open', target: 'https://www.amazon.com/s?k=usb+c+cable' },
        { cmd: 'extract', target: 'css:div[data-component-type="s-search-result"] a[href*="/dp/"]', value: 'url', opts: { prop: 'href', timeout: 20000 } },
        { cmd: 'open', target: '${url}' },
        { cmd: 'extract', target: '#productTitle', value: 'title', opts: { timeout: 20000 } },
        { cmd: 'extract', target: 'css:#corePrice_feature_div .a-offscreen, #corePriceDisplay_desktop_feature_div .a-offscreen, .a-price .a-offscreen', value: 'price', opts: { optional: true, timeout: 5000 } },
        { cmd: 'extract', target: '#acrPopover', value: 'rating', opts: { prop: '@title', optional: true, timeout: 3000 } },
        { cmd: 'extract', target: '#acrCustomerReviewText', value: 'reviewsText', opts: { optional: true, timeout: 3000 } },
        { cmd: 'set', target: 'reviews', value: '=count(reviewsText)' },
        { cmd: 'extract', target: '#availability', value: 'availability', opts: { optional: true, timeout: 3000 } },
      ],
    },
  },
  {
    name: 'TikTok：账号粉丝监控（持久记录 + 变化通知）',
    check: (v) => typeof v.followers === 'number' && v.followers > 0,
    flow: {
      vars: { account: 'tiktok' },
      steps: [
        { cmd: 'open', target: 'https://www.tiktok.com/@${account}' },
        { cmd: 'waitFor', target: '@data-e2e=followers-count', opts: { timeout: 25000 } },
        { cmd: 'extract', target: '@data-e2e=followers-count', value: 'followersText' },
        { cmd: 'eval', target: 'exact', value: 'JSON.parse(document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__")?.textContent || "{}")?.__DEFAULT_SCOPE__?.["webapp.user-detail"]?.userInfo?.stats?.followerCount ?? null', opts: { optional: true } },
        { cmd: 'set', target: 'followers', value: '=exact ?? count(followersText)' },
        { cmd: 'loadVar', target: 'tiktok_${account}', value: 'last' },
        { cmd: 'appendData', target: 'TikTok 粉丝', value: '={account: account, followers: followers, text: followersText}' },
        { cmd: 'if', value: 'last != null && followers != last' },
        { cmd: 'notify', target: 'TikTok 粉丝变化', value: '@${account}：${last} → ${followers}' },
        { cmd: 'end' },
        { cmd: 'saveVar', target: 'tiktok_${account}', value: '=followers' },
      ],
    },
  },
  {
    name: 'GitHub：仓库 Star 监控',
    check: (v) => v.stars > 1000,
    flow: {
      vars: { repo: 'microsoft/vscode' },
      steps: [
        { cmd: 'open', target: 'https://github.com/${repo}' },
        // 优先用公开 API 拿精确数字（页面改版不影响）；失败时退回页面上的 "12.6k stars"
        { cmd: 'request', target: 'https://api.github.com/repos/${repo}', value: 'api', opts: { via: 'extension', optional: true } },
        { cmd: 'set', target: 'stars', value: '=api?.body?.stargazers_count ?? null' },
        { cmd: 'if', value: 'stars == null' },
        { cmd: 'extract', target: 'css:a[href$="/stargazers"]', value: 'starsText', opts: { timeout: 15000 } },
        { cmd: 'set', target: 'stars', value: '=count(starsText)' },
        { cmd: 'end' },
        { cmd: 'appendData', target: 'GitHub Star', value: '={repo: repo, stars: stars}' },
      ],
    },
  },
  {
    name: '登录 + 翻页抓取全部（quotes.toscrape.com）',
    check: (v) => v.quotes?.length === 100 && v.loggedIn,
    flow: {
      steps: [
        { cmd: 'open', target: 'https://quotes.toscrape.com/login' },
        { cmd: 'type', target: '#username', value: 'browserbot' },
        { cmd: 'type', target: '#password', value: 'secret', opts: { enter: true } },
        { cmd: 'waitFor', target: 'text=Logout' },
        { cmd: 'set', target: 'loggedIn', value: '=true' },
        { cmd: 'while', value: 'true', opts: { max: 20 } },
        { cmd: 'scrape', target: '.quote', value: 'quotes', opts: { append: true, fields: { text: '.text', author: '.author', tags: { loc: '.tag', prop: 'text', all: true } } } },
        { cmd: 'extract', target: 'css:li.next > a', value: 'hasNext', opts: { prop: 'count' } },
        { cmd: 'if', value: 'hasNext == 0' },
        { cmd: 'break' },
        { cmd: 'end' },
        { cmd: 'click', target: 'css:li.next > a', opts: { waitNav: true } },
        { cmd: 'end' },
      ],
    },
  },
  {
    name: '无限滚动 + 接口抓包（quotes /scroll）',
    check: (v) => v.cards >= 30 && v.apiCount >= 10,
    flow: {
      steps: [
        { cmd: 'listen', target: '/api/quotes' },
        { cmd: 'open', target: 'https://quotes.toscrape.com/scroll' },
        { cmd: 'waitPacket', value: 'p1' },
        { cmd: 'set', target: 'apiCount', value: '=len(p1.body.quotes)' },
        { cmd: 'repeat', value: '3' },
        { cmd: 'scroll', value: 'bottom' },
        { cmd: 'waitPacket', value: 'pn', opts: { timeout: 8000, optional: true } },
        { cmd: 'set', target: 'apiCount', value: '=apiCount + len(pn?.body?.quotes ?? [])' },
        { cmd: 'end' },
        { cmd: 'extract', target: '.quote', value: 'cards', opts: { prop: 'count' } },
      ],
    },
  },
  {
    name: '列表 → 详情（books.toscrape.com，forEach 逐个打开）',
    check: (v) => v.details?.length === 3 && v.details.every((d) => d.upc && d.price),
    flow: {
      steps: [
        { cmd: 'open', target: 'https://books.toscrape.com/' },
        { cmd: 'scrape', target: 'article.product_pod', value: 'books', opts: { limit: 3, fields: { title: 'css:h3 a | @title', link: 'css:h3 a | href' } } },
        { cmd: 'set', target: 'details', value: '=[]' },
        { cmd: 'forEach', target: 'books', value: 'b' },
        { cmd: 'open', target: '${b.link}' },
        { cmd: 'extract', target: 'css:table.table', value: 'info', opts: { prop: 'table' } },
        { cmd: 'set', target: 'details', value: '=concat(details, [{title: b.title, upc: info[0][1], price: info[3][1], stock: info[5][1]}])' },
        { cmd: 'end' },
      ],
    },
  },
  {
    name: '表单填写提交（httpbin）',
    check: (v) => v.form?.custname === '张三' && v.form?.size === 'medium' && String(v.form?.topping).includes('cheese'),
    flow: {
      steps: [
        { cmd: 'open', target: 'https://httpbin.org/forms/post' },
        { cmd: 'type', target: '@name=custname', value: '张三' },
        { cmd: 'type', target: '@name=custtel', value: '13800000000' },
        { cmd: 'type', target: '@name=custemail', value: 'test@example.com' },
        { cmd: 'check', target: 'css:input[name=size][value=medium]' },
        { cmd: 'check', target: 'css:input[name=topping][value=cheese]' },
        { cmd: 'type', target: '@name=comments', value: 'BrowserBot 自动填写' },
        { cmd: 'click', target: 'tag:button', opts: { waitNav: true } },
        { cmd: 'extract', target: 'tag:pre', value: 'raw', opts: { timeout: 15000 } },
        { cmd: 'set', target: 'form', value: '=parseJson(raw).form' },
      ],
    },
  },
  {
    name: 'Hacker News：首页标题与分数（相对定位）',
    check: (v) => v.stories?.length === 30 && v.stories.filter((s) => s.points).length >= 20,
    flow: {
      steps: [
        { cmd: 'open', target: 'https://news.ycombinator.com/' },
        { cmd: 'scrape', target: 'css:tr.athing', value: 'stories', opts: { fields: {
          rank: '.rank', title: 'css:.titleline > a', link: 'css:.titleline > a | href',
          points: 'next >> css:.score', comments: 'next >> css:.subline > a:last-child',
        } } },
      ],
    },
  },
  {
    name: '豆瓣电影 Top250（中文站点，2 页）',
    check: (v) => v.movies?.length === 50 && v.movies[0].title,
    flow: {
      steps: [
        { cmd: 'open', target: 'https://movie.douban.com/top250' },
        { cmd: 'repeat', value: '2' },
        { cmd: 'scrape', target: 'css:ol.grid_view > li', value: 'movies', opts: { append: true, fields: { title: 'css:.title', rating: 'css:.rating_num', quote: { loc: 'css:.inq', prop: 'text' }, link: 'css:.hd a | href' } } },
        { cmd: 'if', value: '$index == 0' },
        { cmd: 'click', target: 'css:span.next > a', opts: { waitNav: true } },
        { cmd: 'end' },
        { cmd: 'end' },
      ],
    },
  },
];

const summarize = (v) => {
  const out = {};
  for (const [k, x] of Object.entries(v || {})) {
    if (k.startsWith('$') || ['page', 'pages'].includes(k)) continue;
    out[k] = Array.isArray(x) ? `[${x.length}] ${JSON.stringify(x[0] ?? null).slice(0, 160)}` : typeof x === 'object' && x ? JSON.stringify(x).slice(0, 160) : x;
  }
  return out;
};

const dev = process.argv.includes('--dev');
const b = dev ? await connectDev() : await launch({ extPath: fileURLToPath(new URL('../extension', import.meta.url)), headless: false });
const results = [];
for (const c of FLOWS) {
  if (process.env.ONLY && !process.env.ONLY.split('|').some((k) => c.name.includes(k))) continue;
  const t = await b.open('about:blank');
  const t0 = Date.now();
  let r;
  try {
    r = await b.api('run', { tabId: t.tabId, wait: true, flow: { name: c.name, ...c.flow } });
  } catch (e) {
    r = { ok: false, error: e.message, vars: {} };
  }
  const passed = r.ok && !!c.check(r.vars || {});
  const row = { name: c.name, passed, ok: r.ok, ms: Date.now() - t0, error: r.error || null, url: await t.eval('location.href').catch(() => ''), title: await t.eval('document.title').catch(() => ''), vars: summarize(r.vars) };
  if (!passed) {
    const shot = await b.cdp.send('Page.captureScreenshot', { format: 'png' }, t.session).catch(() => null);
    if (shot) { row.screenshot = OUT + c.name.replace(/[^\p{L}\p{N}]+/gu, '_') + '.png'; writeFileSync(row.screenshot, Buffer.from(shot.data, 'base64')); }
  }
  results.push(row);
  console.log(`${passed ? '✔' : '✘'} ${c.name}（${(row.ms / 1000).toFixed(1)}s）${row.error ? '\n    错误：' + row.error : ''}\n    ${JSON.stringify(row.vars)}`);
  await b.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  await sleep(500);
}
writeFileSync(OUT + 'results.json', JSON.stringify(results, null, 2));
console.log(`\n${results.filter((r) => r.passed).length}/${results.length} 通过；详情 ${OUT}results.json`);
await b.close();

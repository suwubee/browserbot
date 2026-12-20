// 运行范围（网站匹配）、浏览器识别与命令、重启后核对标签页、提示条判定
import assert from 'node:assert/strict';
import { matchSite, normalizeScope, parseSites, inScope } from '../../extension/lib/scope.js';
import { detectBrowser, silentCommand, missingTabs, barShrink } from '../../extension/lib/browser.js';
import { normalizeFlow } from '../../extension/lib/dsl.js';

const yes = (p, u) => assert.equal(matchSite(p, u), true, `${p} 应匹配 ${u}`);
const no = (p, u) => assert.equal(matchSite(p, u), false, `${p} 不应匹配 ${u}`);
yes('example.com', 'https://example.com/a'); yes('example.com', 'https://shop.example.com/'); yes('*.example.com', 'https://example.com/');
no('example.com', 'https://notexample.com/'); no('example.com', 'https://example.com.evil.net/'); no('example.com', 'https://evil.net/?u=example.com');
yes('a.com/orders*', 'https://a.com/orders/12'); yes('a.com/orders', 'https://a.com/orders?x=1'); no('a.com/orders*', 'https://a.com/cart');
yes('https://a.com', 'https://a.com/x'); no('https://a.com', 'http://a.com/x'); yes('127.0.0.1:8080', 'http://127.0.0.1:8080/'); no('127.0.0.1:8080', 'http://127.0.0.1:9090/');
yes('localhost', 'http://localhost:3000/'); yes('/item\\/\\d+/', 'https://x.com/item/12'); no('/item\\/\\d+/', 'https://x.com/item/a'); no('/[/', 'https://x.com/');
assert.deepEqual(parseSites('a.com, b.com/x*；c.com\n/q{1,2}/'), ['a.com', 'b.com/x*', 'c.com', '/q{1,2}/']);
assert.equal(normalizeScope('tab'), null); assert.equal(normalizeScope(undefined), null); assert.deepEqual(normalizeScope('browser'), { type: 'browser' });
assert.deepEqual(normalizeScope('sites', ['a.com', 'a.com ']), { type: 'sites', sites: ['a.com'] });
assert.deepEqual(normalizeScope({ type: 'sites', sites: 'a.com b.com' }), { type: 'sites', sites: ['a.com', 'b.com'] });
assert.equal(inScope({ type: 'browser' }, 'chrome://settings'), false); assert.equal(inScope({ type: 'browser' }, 'https://x.com'), true);
assert.deepEqual(normalizeFlow({ steps: [], scope: { type: 'browser', junk: 1 } }).scope, { type: 'browser' });
assert.equal('scope' in normalizeFlow({ steps: [] }), false);

// 浏览器识别：本机服务给的路径优先，其次 brands
const B = (...n) => n.map((brand) => ({ brand }));
assert.deepEqual([detectBrowser({ brands: B('Chromium', 'Microsoft Edge', 'Not.A/Brand'), platform: 'Windows' })].map((x) => [x.key, x.os])[0], ['edge', 'win']);
assert.equal(detectBrowser({ brands: B('Chromium', 'Google Chrome'), platform: 'macOS' }).key, 'chrome');
assert.equal(detectBrowser({ brands: B('Chromium', 'Brave'), platform: 'Linux' }).key, 'brave');
assert.equal(detectBrowser({ brands: B('Chromium'), platform: 'Linux' }).key, 'chromium');
assert.equal(detectBrowser({ path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', brands: B('Google Chrome'), platform: 'Windows' }).key, 'edge');
assert.equal(detectBrowser({ path: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi', brands: B('Google Chrome'), platform: 'macOS' }).key, 'vivaldi');
assert.equal(silentCommand({ key: 'edge', os: 'win' }), 'cmd /c start msedge --silent-debugger-extension-api');
assert.equal(silentCommand({ key: 'edge', os: 'mac' }), 'open -a "Microsoft Edge" --args --silent-debugger-extension-api');
assert.equal(silentCommand({ key: 'chrome', os: 'mac', path: '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta' }), 'open -a "Google Chrome Beta" --args --silent-debugger-extension-api');
assert.equal(silentCommand({ key: 'edge', os: 'linux' }), 'microsoft-edge --silent-debugger-extension-api');

// 重启后缺了哪些标签页
const plan = { windows: [[{ url: 'https://a.com/1' }, { url: 'https://b.com/' }], [{ url: 'https://c.com/' }]] };
assert.deepEqual(missingTabs(plan, ['https://a.com/1#x', 'https://b.com/', 'https://c.com/']), []);
assert.deepEqual(missingTabs(plan, ['https://a.com/1?s=2']), [{ tabs: [{ url: 'https://b.com/' }], near: 'https://a.com/1' }, { tabs: [{ url: 'https://c.com/' }], near: null }]);

// 提示条判定：只有视口变矮而窗口、宽度、缩放都不变才算
const g = { innerHeight: 813, innerW: 1280, outerW: 1280, outerH: 900, dpr: 1 };
assert.equal(barShrink(g, { ...g, innerHeight: 757 }), 56);
assert.equal(barShrink(g, { ...g, innerHeight: 733, outerH: 820 }), 0);
assert.equal(barShrink(g, { ...g, innerHeight: 740, dpr: 1.1 }), 0);
assert.equal(barShrink(g, { ...g, innerHeight: 757, innerW: 900 }), 0);
assert.equal(barShrink(g, { ...g, innerHeight: 400 }), 0);
console.log('scope / browser / infobar：通过');

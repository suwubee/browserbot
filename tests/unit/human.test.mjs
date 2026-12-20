// 拟人轨迹与节奏的纯计算部分（真实页面上的效果见 tests/e2e.test.mjs）
import '../../extension/content/human.js';
import assert from 'node:assert/strict';

const H = globalThis.BBHuman;
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
const many = (fn, n = 2000) => Array.from({ length: n }, fn);

// ---------- 轨迹 ----------
const from = { x: 60, y: 80 }, to = { x: 1100, y: 620 };
const dist = Math.hypot(to.x - from.x, to.y - from.y);
const total = (p) => p.reduce((s, q) => s + q.dt, 0);
const paths = many(() => H.path(from, to, { size: 44, bounds: { w: 1280, h: 800 } }), 500);
const stats = paths.map((p) => {
  let len = 0, prev = from, dev = 0;
  for (const q of p) {
    assert.ok(q.dt > 0, '时间必须前进');
    assert.ok(q.x >= 0 && q.x < 1280 && q.y >= 0 && q.y < 800, '轨迹不出界');
    assert.ok(q.x !== prev.x || q.y !== prev.y, '没动就不该有事件');
    len += Math.hypot(q.x - prev.x, q.y - prev.y);
    dev = Math.max(dev, Math.abs((q.x - from.x) * (to.y - from.y) - (q.y - from.y) * (to.x - from.x)) / dist);
    prev = q;
  }
  assert.deepEqual([p.at(-1).x, p.at(-1).y], [to.x, to.y], '终点必须正好是目标');
  return { len, dev, n: p.length, ms: total(p) };
});
assert.ok(mean(stats.map((s) => s.n)) > 15, '远距离应有足够多的点');
assert.ok(mean(stats.map((s) => s.len)) > dist * 1.005, '路径不是直线');
assert.ok(mean(stats.map((s) => s.dev)) > 15, '路径应明显偏离直线');
assert.ok(sd(stats.map((s) => s.dev)) > 5, '每次路径不同');
assert.ok(sd(stats.map((s) => s.ms)) > 30, '每次用时不同');
assert.ok(stats.every((s) => s.ms <= 2200), '一次移动不能太久');

// 速度是钟形：中段比两头快
const speedShape = paths.filter((p) => p.length > 15).map((p) => {
  const seg = (q, i) => Math.hypot(q.x - (i ? p[i - 1].x : from.x), q.y - (i ? p[i - 1].y : from.y)) / q.dt;
  const sp = p.map(seg);
  const third = Math.floor(sp.length / 3);
  return [mean(sp.slice(0, 2)), mean(sp.slice(third, 2 * third)), mean(sp.slice(-2))];
});
assert.ok(mean(speedShape.map((s) => s[1])) > mean(speedShape.map((s) => s[0])) * 1.5, '中段应快于起步');
assert.ok(mean(speedShape.map((s) => s[1])) > mean(speedShape.map((s) => s[2])) * 1.5, '中段应快于到位');

// 费茨定律：更远、目标更小都更慢
const msOf = (d, size) => median(many(() => total(H.path({ x: 0, y: 0 }, { x: d, y: 0 }, { size })), 400));
assert.ok(msOf(1000, 40) > msOf(100, 40) * 1.3, '越远越慢');
assert.ok(msOf(400, 10) > msOf(400, 200) * 1.3, '目标越小越慢');
// 节奏
assert.ok(median(many(() => total(H.path(from, to, { pace: 'slow' })), 400)) > median(many(() => total(H.path(from, to, { pace: 'fast' })), 400)) * 1.6, '慢节奏移动更久');
// 不用移动 / 很短的移动
assert.deepEqual(H.path({ x: 5, y: 5 }, { x: 5, y: 5 }), []);
const near = H.path({ x: 5, y: 5 }, { x: 8, y: 5 });
assert.deepEqual([near.at(-1).x, near.at(-1).y], [8, 5]);
// 指定落点带小数时也要精确到位
const frac = H.path({ x: 0, y: 0 }, { x: 300.5, y: 40.25 });
assert.deepEqual([frac.at(-1).x, frac.at(-1).y], [300.5, 40.25]);

// ---------- 落点 ----------
const rect = { x: 100, y: 200, w: 140, h: 44 };
const pts = many(() => H.clickPoint(rect));
for (const p of pts) {
  assert.ok(p.x >= rect.x + rect.w * 0.2 - 1 && p.x <= rect.x + rect.w * 0.8 + 1, '横向不落到边缘');
  assert.ok(p.y >= rect.y + rect.h * 0.2 - 1 && p.y <= rect.y + rect.h * 0.8 + 1, '纵向不落到边缘');
}
assert.ok(new Set(pts.map((p) => `${p.x},${p.y}`)).size > 50, '落点要有变化');
assert.ok(Math.abs(mean(pts.map((p) => p.x)) - 170) < 3, '落点围绕中心');
for (const p of many(() => H.clickPoint({ x: 10, y: 10, w: 4, h: 4 }), 200)) assert.ok(p.x >= 10 && p.x <= 14 && p.y >= 10 && p.y <= 14, '很小的元素也不出界');
const big = many(() => H.clickPoint({ x: 0, y: 0, w: 1200, h: 800 }));
assert.ok(big.every((p) => Math.abs(p.x - 600) < 150 && Math.abs(p.y - 400) < 80), '大元素也只点中心附近');

// ---------- 节奏 ----------
for (const cmd of ['set', 'if', 'extract', 'scrape', 'waitFor', 'wait', 'log', 'listen', 'request', 'comment']) assert.equal(H.stepPause(cmd), 0, `${cmd} 不是人手操作，不停顿`);
const pause = (cmd, pace) => many(() => H.stepPause(cmd, pace));
const clicks = pause('click');
assert.ok(median(pause('open')) > median(clicks) * 1.5, '打开页面后要停得更久');
assert.ok(median(clicks) > median(pause('press')) * 1.3, '点击后比按键后停得久');
assert.ok(sd(clicks) / mean(clicks) > 0.4, '间隔要有明显变化，不是固定值');
assert.ok(Math.max(...clicks) > median(clicks) * 3, '偶尔要有明显更长的停顿');
assert.ok(clicks.every((x) => x >= 60 && x <= 8000), '间隔有上下限');
assert.ok(median(pause('click', 'slow')) > median(clicks) * 1.4, '慢节奏');
assert.ok(median(pause('click', 'fast')) < median(clicks) * 0.75, '快节奏');
assert.equal(H.stepPause('click', 'unknown') > 0, true, '未知节奏按正常处理');

const gaps = many(() => H.keyGap('a', 'b'));
assert.ok(gaps.every((x) => x >= 25 && x <= 1800), '按键间隔有上下限');
assert.ok(sd(gaps) / mean(gaps) > 0.3, '按键间隔要有变化');
assert.ok(median(many(() => H.keyGap('a', ' '))) > median(gaps) * 1.2, '词之后慢一点');
assert.ok(median(many(() => H.keyGap('A', 'b'))) > median(gaps) * 1.1, '大写慢一点');
assert.ok(median(many(() => H.keyGap('a', 'a'))) < median(gaps) * 0.95, '连按同一个键更快');
for (const [fn, a, b] of [[H.dwell, 25, 500], [H.pressMs, 45, 220], [H.dblGap, 55, 220], [H.keyHold, 30, 170]]) {
  const v = many(() => fn());
  assert.ok(v.every((x) => x >= a && x <= b), `${fn} 超出范围`);
  assert.ok(sd(v) > 3, '要有变化');
}

console.log('human ok');

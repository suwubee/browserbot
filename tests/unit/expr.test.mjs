import { evaluate, interpolate, missingVars, valueOf } from '../../extension/lib/expr.js';
import { normalizeFlow, validateFlow, dslSpecText } from '../../extension/lib/dsl.js';
import assert from 'node:assert/strict';
const s = { count: 3, title: '搜索结果 - 百度', items: [{ t: 'a' }, { t: 'b' }], $url: 'https://x.com/a?b=1', 名称: '张三' };
const cases = [
  ['count < 10 && title.includes("结果")', true],
  ['len(items)', 2], ['items[1].t', 'b'], ['items.length + 1', 3],
  ['$url.startsWith("https")', true], ['count == "3"', true], ['count === "3"', false],
  ['missing ?? "def"', 'def'], ['count > 2 ? "big" : "small"', 'big'], ['-count + 1', -2],
  ['match(title, /(\\S+)结果/, 1)', '搜索'], ['num("¥1,234.5")', 1234.5], ['名称', '张三'],
  ['[1,2,3].includes(2)', true], ['({a: 1}).a', 1], ['pluck(items, "t")', ['a', 'b']],
  ['round(10/3, 2)', 3.33], ['!isEmpty(items)', true], ['upper("ab") + lower("CD")', 'ABcd'],
];
for (const [e, want] of cases) assert.deepEqual(evaluate(e, s), want, e);
for (const bad of ['items.constructor', 'title.constructor("x")', 'foo()', 'items.map(x)']) assert.throws(() => evaluate(bad, s), bad);
assert.equal(interpolate('第${count}页 ${title}', s), '第3页 搜索结果 - 百度');
assert.deepEqual(interpolate('${items}', s), s.items);
assert.equal(interpolate('\\${count}', s), '${count}');
assert.equal(valueOf('=count+1', s), 4);
// count()：社交 / 电商数字，简体与繁体的万 / 亿都支持
for (const [t, want] of [['92.4M', 92400000], ['1.2K', 1200], ['1.2万', 12000], ['1.2萬', 12000], ['3亿', 300000000], ['3億', 300000000], ['12,345 ratings', 12345]]) assert.equal(evaluate('count(x)', { x: t }), want, t);
assert.equal(valueOf('count+1', s), 'count+1');
const f = normalizeFlow({ Name: 'ui', Commands: [{ Command: 'open', Target: 'https://a.com' }, { Command: 'clickAndWait', Target: 'id=kw' }, { Command: 'if', Value: 'x>1' }, { Command: 'echo', Value: 'hi' }, { Command: 'endIf' }] });
assert.equal(f.steps[1].cmd, 'click'); assert.equal(f.steps[1].target, '#kw'); assert.equal(f.steps[4].cmd, 'end');
assert.deepEqual(validateFlow(f).errors, []);
const bad = validateFlow(normalizeFlow({ steps: [{ cmd: 'while', value: '1' }, { cmd: 'click' }, { cmd: 'zz' }] }));
assert.equal(bad.errors.length, 3, JSON.stringify(bad.errors));
assert.ok(dslSpecText().includes('waitPacket'));
console.log('expr/dsl unit tests passed:', cases.length + 12);

// CSV 解析（数据驱动 / csv() 表达式函数）
import { parseCSV } from '../../extension/lib/util.js';
assert.deepEqual(parseCSV('﻿名称,备注\r\n"苹果, 红色","他说""好""\n第二行"\n香蕉,\n'), [
  { 名称: '苹果, 红色', 备注: '他说"好"\n第二行' },
  { 名称: '香蕉', 备注: '' },
]);
assert.deepEqual(evaluate('csv("a,b\\n1,2")[0].b', {}), '2');
console.log('csv tests passed');

// 引用了却没赋值的变量：只认 ${名称}；内置变量（$ 开头）、函数名、字面量、转义的 \${…}、表达式都不算
assert.deepEqual(missingVars('${password}', {}), ['password']);
assert.deepEqual(missingVars('a${x}b${名称}${x}', { 名称: 1 }), ['x']);
assert.deepEqual(missingVars('${password}', { password: '' }), []);
assert.deepEqual(missingVars('${$url} ${len} ${true} \\${raw} ${a.b} ${encode(k)}', {}), []);
assert.deepEqual(missingVars('plain', {}), []);
assert.deepEqual(missingVars(undefined, {}), []);
console.log('missingVars tests passed');

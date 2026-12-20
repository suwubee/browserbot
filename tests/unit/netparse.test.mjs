// 数据包解析：SSE（增量 / 完整）、NDJSON、按类型解析、pick 取值、types 规范化
import assert from 'node:assert/strict';
import { SseParser, parseSse, parseNdjson, parseBody, parseData, finishPacket, pickPackets, normTypes } from '../../extension/lib/netparse.js';

// SSE：多行 data、命名事件、id、注释、\r\n、跨块切分
const events = [];
const p = new SseParser((e) => events.push(e));
for (const chunk of [': ping\n\ndata: {"n":1}\n', '\nevent: tick\r\nid: 7\r\ndata: a\r\nda', 'ta: b\r\n\r\ndata: [DONE]\n\n']) p.feed(chunk);
p.end();
assert.deepEqual(events, [
  { event: 'message', data: { n: 1 } },
  { event: 'tick', data: 'a\nb', id: '7' },
  { event: 'message', data: '[DONE]' },
]);
// 完整响应：最后一条没有空行结尾也交付；没有 data 的块不算事件
assert.deepEqual(parseSse('event: x\n\ndata: 1\n\ndata: {"a":2}'), [{ event: 'message', data: '1' }, { event: 'message', data: { a: 2 } }]);

assert.deepEqual(parseNdjson('{"a":1}\n\n{"a":2}\nnot json\n'), [{ a: 1 }, { a: 2 }, 'not json']);
assert.deepEqual(parseBody('data: {"x":1}\n\n', 'text/event-stream; charset=utf-8'), [{ event: 'message', data: { x: 1 } }]);
assert.deepEqual(parseBody('{"a":1}\n{"a":2}\n', 'application/x-ndjson'), [{ a: 1 }, { a: 2 }]);
assert.deepEqual(parseBody('{"ok":true}', 'application/json'), { ok: true });
assert.deepEqual(parseBody('[1,2]', 'text/plain'), [1, 2]);
assert.equal(parseBody('hello', 'text/plain'), 'hello');
assert.equal(parseData('00123'), '00123');

// 页面挂钩的原始包 → 统一结构
assert.deepEqual(finishPacket({ seq: 3, iid: 'x', type: 'Fetch', url: 'u', mimeType: 'application/json', body: '{"a":1}' }), { type: 'Fetch', url: 'u', mimeType: 'application/json', body: { a: 1 } });
assert.deepEqual(finishPacket({ type: 'WebSocket', dataB64: 'AQI=', size: 2 }), { type: 'WebSocket', data: { base64: 'AQI=' }, binary: true, size: 2 });
assert.deepEqual(finishPacket({ type: 'EventSource', data: '{"n":1}' }).data, { n: 1 });

// pick：单个包取路径；多个包各取到数组时合并
const pk = (items) => ({ body: { data: { items } } });
assert.deepEqual(pickPackets(pk([1, 2]), 'data.items', true), [1, 2]);
assert.deepEqual(pickPackets([pk([1, 2]), pk([3])], 'data.items', false), [1, 2, 3]);
assert.deepEqual(pickPackets([{ data: { n: 1 } }, { data: { n: 2 } }], 'n', false), [1, 2]);
assert.deepEqual(pickPackets({ body: [{ id: 5 }] }, '[0].id', true), 5);
assert.equal(pickPackets(null, 'a', true), null);
assert.equal(pickPackets(pk([]), 'data.missing.x', true), null);

assert.deepEqual(normTypes('XHR, Fetch,sse|WS'), ['xhr', 'fetch', 'eventsource', 'websocket']);
assert.equal(normTypes(''), null);
console.log('netparse unit tests passed');

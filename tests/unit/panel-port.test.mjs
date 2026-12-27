import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { panelClient } from '../../extension/ui/panel-port.js';

// 可控的端口和时钟，覆盖无接收端、握手无响应、加载到一半断开和旧回调迟到。
const timers = new Map(), ports = [], waiting = [], events = [], settings = [];
let lastErrors = 0, fail = true;
const original = { setTimeout, clearTimeout };
globalThis.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
globalThis.clearTimeout = (fn) => timers.delete(fn);
function fire(ms) {
  const timer = [...timers.keys()].find((t) => timers.get(t) === ms);
  assert.ok(timer, 'expected timer ' + ms);
  timers.delete(timer);
  timer();
}
globalThis.chrome = { runtime: {
  get lastError() { lastErrors++; return { message: 'Receiving end does not exist.' }; },
  connect() {
    if (fail) { fail = false; throw new Error('warming up'); }
    const port = {
      sent: [],
      onMessage: { addListener(fn) { port.message = fn; } },
      onDisconnect: { addListener(fn) { port.lost = fn; } },
      postMessage(msg) { port.sent.push(msg); },
      answer(result) { this.message({ id: this.sent.at(-1).id, result }); },
      disconnect() { this.closed = true; },
    };
    ports.push(port);
    return port;
  },
} };
const client = panelClient({
  onReady: async () => settings.push(await client.call('getSettings')),
  onWaiting: (msg) => waiting.push(msg),
  onEvent: (e) => events.push(e),
});
try {
  await client.connect();
  fire(200);
  ports[0].lost();
  assert.equal(lastErrors, 1);
  assert.equal(waiting[1], 'Receiving end does not exist.');
  fire(400);
  fire(15000);
  assert.ok(ports[1].closed);
  fire(800);
  const old = ports.at(-1);
  old.answer({});
  await tick();
  assert.equal(old.sent.at(-1).call, 'getSettings');
  old.lost();
  fire(1600);
  const live = ports.at(-1);
  old.lost();
  old.message({ event: 'old' });
  live.answer({});
  await tick();
  live.answer({ engine: 'dom' });
  await tick();
  assert.deepEqual(settings, [{ engine: 'dom' }]);
  assert.equal(timers.size, 0);
  live.message({ event: 'ok' });
  assert.deepEqual(events, ['ok']);
  const run = client.call('run');
  live.lost();
  await assert.rejects(run);
  fire(200);
  const next = ports.at(-1);
  next.answer({});
  await tick();
  next.answer({ engine: 'auto' });
  await tick();
  assert.equal(settings.length, 2);
  assert.equal(ports.flatMap((p) => p.sent).filter((m) => m.call === 'run').length, 1, '不重复发出已运行的操作');
  client.close();
  assert.ok(next.closed);
  assert.equal(timers.size, 0);
  console.log('panel startup, recovery and no replay passed');
} finally {
  Object.assign(globalThis, original);
}

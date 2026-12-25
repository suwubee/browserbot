// Exercise startup ordering without opening a socket or starting a native host.
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { bridgeCheck, bridgeStatus, configureBridge, ensureBridge } from '../../extension/lib/bridge.js';

const ports = [], sockets = [], probes = [];
const address = 'ws://127.0.0.1:17310/ext';
const setup = (token = '', url = address) => configureBridge({ enabled: true, url, token });
const stop = () => configureBridge({ enabled: false });
const ready = { type: 'info', ok: true, token: 'current', port: 17310 };
globalThis.chrome = {
  runtime: {
    getManifest: () => ({ version: 'test' }),
    connectNative() {
      const port = {
        onMessage: { addListener(fn) { port.message = fn; } },
        onDisconnect: { addListener(fn) { port.closed = fn; } },
        postMessage() {}, disconnect() {},
      };
      ports.push(port);
      return port;
    },
  },
};
globalThis.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
  close() { this.readyState = 3; }
};
let listening = true;
globalThis.fetch = async (url, options) => {
  probes.push({ url: String(url), options });
  if (!listening) throw new TypeError('Connection refused');
  return { ok: true, json: async () => ({ app: 'browserbot-bridge' }) };
};

try {
  setup();
  const check = bridgeCheck();
  ensureBridge();
  assert.equal(ports.length, 1);
  assert.equal(sockets.length, 0, 'wait for the host to confirm readiness');
  ports[0].message(ready);
  await check;
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, address + '?token=current');
  assert.equal(probes.length, 0);
  stop();

  setup();
  ports.at(-1).closed();
  await tick();
  assert.equal(sockets.length, 1, 'no unauthenticated connection when the host is absent');
  assert.equal(probes.length, 0);

  setup('old');
  const stale = ports.at(-1);
  setup('manual');
  stale.message(ready);
  stale.closed();
  assert.equal(bridgeStatus().service.state, 'starting');
  assert.equal(sockets.length, 1, 'ignore callbacks from the old configuration');
  ports.at(-1).closed();
  await tick();
  assert.equal(probes[0].url, 'http://127.0.0.1:17310/ping');
  assert.equal(probes[0].options.headers, undefined);
  assert.equal(sockets.at(-1).url, address + '?token=manual');
  sockets.at(-1).onclose({ code: 4000 });
  await tick();
  const passive = bridgeCheck();
  ports.at(-1).message(ready);
  await passive;
  assert.equal(bridgeStatus().status, 'replaced', 'background checks must not take over');
  assert.equal(sockets.length, 2);
  stop();

  listening = false;
  setup('manual');
  ports.at(-1).closed();
  await tick();
  assert.equal(sockets.length, 2, 'a stopped service must not trigger socket failures');
  listening = true;
  ensureBridge();
  await tick();
  assert.equal(sockets.length, 3, 'recover when the manual service starts');
  stop();

  setup('manual');
  ports.at(-1).closed();
  stop();
  await tick();
  assert.equal(sockets.length, 3, 'a late probe must not reconnect after disabling');
  setup('manual', 'ws://example.com/ext');
  ports.at(-1).closed();
  await tick();
  assert.equal(bridgeStatus().status, 'error');
  assert.ok(probes.every(p => p.url === 'http://127.0.0.1:17310/ping'));
  console.log('bridge startup and reconnect tests passed');
} finally {
  stop();
}

// 测试站点：静态文件 + 分页 JSON 接口 + 数据流（SSE / NDJSON / WebSocket）
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, join, normalize } from 'node:path';

const root = fileURLToPath(new URL('./site/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

export function startSite(port = 17380) {
  let openStreams = 0;
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (await streamRoutes(u, req, res, (d) => { openStreams += d; return openStreams; })) return;
    if (u.pathname === '/api/items') {
      const page = Number(u.searchParams.get('page') || 1);
      const items = Array.from({ length: 5 }, (_, i) => ({ id: page * 100 + i, title: `商品 ${page}-${i + 1}`, price: page * 10 + i + 0.5 }));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ page, total: 3, items }));
    }
    if (u.pathname.startsWith('/download/')) {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="report.csv"' });
      return res.end('名称,数量\n苹果,3\n');
    }
    if (u.pathname.startsWith('/detail/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>详情 ${u.pathname.slice(8)}</title><h1 id="detail">详情 ${u.pathname.slice(8)}</h1>`);
    }
    const file = normalize(join(root, u.pathname === '/' ? 'form.html' : u.pathname));
    if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  server.on('upgrade', (req, socket) => (req.url.startsWith('/ws') ? wsEcho(req, socket) : socket.destroy()));
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// 数据流接口：
//   /api/sse?n=5&gap=40[&named=1]   text/event-stream，可 POST（data 里带回请求体），named=1 时偶数条为 event: tick
//   /api/ndjson?n=4                 application/x-ndjson 逐行输出
//   /api/forever                    不会结束的 SSE；/api/open-streams 返回仍未关闭的连接数（检查取消 / 中止是否真正断开）
async function streamRoutes(u, req, res, track) {
  const n = Number(u.searchParams.get('n') || 3), gap = Number(u.searchParams.get('gap') || 40);
  if (u.pathname === '/api/sse') {
    let body = '';
    if (req.method === 'POST') for await (const c of req) body += c;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    for (let i = 1; i <= n; i++) {
      if (u.searchParams.get('named') && i % 2 === 0) res.write(`event: tick\nid: ${i}\ndata: {"n":${i}}\n\n`);
      else res.write(`id: ${i}\ndata: ${JSON.stringify({ n: i, q: body })}\n\n`);
      await pause(gap);
    }
    res.end();
    return true;
  }
  if (u.pathname === '/api/ndjson') {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    for (let i = 1; i <= n; i++) { res.write(JSON.stringify({ i, name: `第${i}行` }) + '\n'); await pause(gap); }
    res.end();
    return true;
  }
  if (u.pathname === '/api/forever') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    track(1);
    let i = 0;
    const t = setInterval(() => res.write(`data: {"i":${++i}}\n\n`), 60);
    res.on('close', () => { clearInterval(t); track(-1); });
    return true;
  }
  if (u.pathname === '/api/open-streams') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ open: track(0) }));
    return true;
  }
  return false;
}

// 极简 WebSocket 回显（RFC 6455，仅测试用）：连上先发欢迎消息；文本回 "echo:" + 原文；二进制回 0xff + 原数据
function wsEcho(req, socket) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (data, op = 1) => {
    const p = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    const head = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : Buffer.from([0x80 | op, 126, p.length >> 8, p.length & 255]);
    socket.write(Buffer.concat([head, p]));
  };
  send(JSON.stringify({ hello: 'welcome' }));
  let buf = Buffer.alloc(0);
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15;
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const p = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
      buf = buf.subarray(off + 4 + len);
      if (op === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (op === 1) send('echo:' + p.toString());
      else if (op === 2) send(Buffer.concat([Buffer.from([255]), p]), 2);
    }
  });
  socket.on('error', () => {});
}

if (import.meta.url === `file://${process.argv[1]}`) startSite().then(() => console.log('http://127.0.0.1:17380'));

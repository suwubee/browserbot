// 生成扩展图标（零依赖：手写 PNG 编码 + SDF 抗锯齿绘制）
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = fileURLToPath(new URL('../extension/icons/', import.meta.url));
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const rbox = (px, py, cx, cy, hw, hh, r) => { const qx = Math.abs(px - cx) - hw + r, qy = Math.abs(py - cy) - hh + r; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r; };
const circle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;
// 单位坐标 0..1 下的颜色
function shade(x, y) {
  let col = [0, 0, 0, 0];
  const over = (c, a) => { const ia = 1 - a; col = [c[0] * a + col[0] * ia, c[1] * a + col[1] * ia, c[2] * a + col[2] * ia, a + col[3] * ia]; };
  if (rbox(x, y, 0.5, 0.5, 0.48, 0.48, 0.2) <= 0) {
    const t = (x + y) / 2;
    over([79 + (37 - 79) * t, 70 + (99 - 70) * t, 229 + (235 - 229) * t], 1);
  }
  if (circle(x, y, 0.5, 0.17, 0.055) <= 0 || rbox(x, y, 0.5, 0.25, 0.018, 0.06, 0.01) <= 0) over([255, 255, 255], 1);
  if (rbox(x, y, 0.5, 0.56, 0.3, 0.24, 0.1) <= 0) over([255, 255, 255], 1);
  if (circle(x, y, 0.39, 0.53, 0.06) <= 0 || circle(x, y, 0.61, 0.53, 0.06) <= 0) over([45, 55, 140], 1);
  if (rbox(x, y, 0.5, 0.68, 0.1, 0.022, 0.02) <= 0) over([45, 55, 140], 1);
  return col;
}
for (const size of [16, 32, 48, 128, 256]) {
  const buf = Buffer.alloc(size * size * 4);
  const S = 4;
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    const acc = [0, 0, 0, 0];
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const c = shade((px + (sx + 0.5) / S) / size, (py + (sy + 0.5) / S) / size);
      acc[0] += c[0] * c[3]; acc[1] += c[1] * c[3]; acc[2] += c[2] * c[3]; acc[3] += c[3];
    }
    const a = acc[3] / (S * S), i = (py * size + px) * 4;
    buf[i] = a ? acc[0] / acc[3] : 0; buf[i + 1] = a ? acc[1] / acc[3] : 0; buf[i + 2] = a ? acc[2] / acc[3] : 0; buf[i + 3] = Math.round(a * 255);
  }
  // 256 的给桌面图标用，编进本机服务
  writeFileSync(size === 256 ? fileURLToPath(new URL('../bridge/icon.png', import.meta.url)) : out + size + '.png', png(size, size, buf));
}
console.log('icons written to', out);

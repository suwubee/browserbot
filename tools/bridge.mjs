#!/usr/bin/env node
// 在仓库里运行本机服务：选当前平台的程序（extension/bridge/bin/），参数原样传入。
//   npm run bridge            → browserbot-bridge serve
//   npm run mcp               → browserbot-bridge mcp
//   node tools/bridge.mjs status | install <插件ID> | …
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const os = { darwin: 'darwin', win32: 'windows' }[process.platform] || 'linux';
const arch = process.arch === 'arm64' && os !== 'windows' ? 'arm64' : 'amd64';
const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension/bridge/bin', `browserbot-bridge-${os}-${arch}${os === 'windows' ? '.exe' : ''}`);
if (!existsSync(bin)) {
  console.error(`找不到 ${bin}：先运行 node tools/build-bridge.mjs（需要 Go）`);
  process.exit(1);
}
const r = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' });
process.exit(r.status ?? 1);

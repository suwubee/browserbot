#!/usr/bin/env node
// 打包插件：每个系统一个 zip，只带该系统的本机服务程序（全部系统放在一起要大好几倍）。
//   node tools/package.mjs            → dist/browserbot-extension-<版本>-<日期>-{mac,win,linux}.zip
//   node tools/package.mjs win        只打 Windows 包
// 先用 tools/build-bridge.mjs 编译好服务程序；压缩用系统自带的 zip 命令（macOS、Linux 都有）。版本号取 extension/manifest.json。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'extension');
const DIST = join(ROOT, 'dist');
const version = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')).version;
// 各安装包带的服务程序，与插件里 bridgePlatform() 的选择一致（Windows 只有 x64，ARM 电脑上也能运行）
const PACKAGES = { mac: ['darwin-arm64', 'darwin-amd64'], win: ['windows-amd64'], linux: ['linux-amd64', 'linux-arm64'] };

const d = new Date();
const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const bins = readdirSync(join(EXT, 'bridge/bin')).filter((f) => f.startsWith('browserbot-bridge-'));
const platOf = (f) => f.replace(/^browserbot-bridge-/, '').replace(/\.exe$/, '');
const only = process.argv.slice(2);
mkdirSync(DIST, { recursive: true });
for (const [os, plats] of Object.entries(PACKAGES)) {
  if (only.length && !only.includes(os)) continue;
  const missing = plats.filter((p) => !bins.some((f) => platOf(f) === p));
  if (missing.length) throw new Error(`缺少服务程序 ${missing.join(', ')}：先运行 node tools/build-bridge.mjs`);
  const out = join(DIST, `browserbot-extension-${version}-${date}-${os}.zip`);
  rmSync(out, { force: true });
  const exclude = bins.filter((f) => !plats.includes(platOf(f))).map((f) => `bridge/bin/${f}`);
  execFileSync('zip', ['-r', '-X', '-q', out, '.', '-x', '*.DS_Store', ...exclude], { cwd: EXT, stdio: 'inherit' });
  console.log(`${os}: ${(statSync(out).size / 1048576).toFixed(2)} MB → ${out}`);
}

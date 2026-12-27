#!/usr/bin/env node
// 编译本机服务（bridge/，Go）为各平台的单个可执行文件，放到 extension/bridge/bin/ 随插件打包。
//   node tools/build-bridge.mjs            全部平台
//   node tools/build-bridge.mjs darwin-arm64
// 需要 Go 1.22+（PATH 中的 go，或用 GO=/path/to/go 指定）。
// 版本号取 bridge/VERSION：只在服务程序有改动时才升，插件升级不必让用户重新安装服务。
// 同时写入 extension/bridge/version.json，插件据此判断已安装的服务是否过旧。
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'extension/bridge/bin');
const GO = process.env.GO || 'go';
const version = readFileSync(join(ROOT, 'bridge/VERSION'), 'utf8').trim();
export const TARGETS = ['darwin-arm64', 'darwin-amd64', 'windows-amd64', 'linux-amd64', 'linux-arm64'];

// macOS 版用 cgo 调系统的输入接口（CGEvent），需要 clang（Command Line Tools）；没有时编出来的版本不支持系统级输入
let hasClang = false;
try { execFileSync('clang', ['--version'], { stdio: 'ignore' }); hasClang = process.platform === 'darwin'; } catch { /* 没有 clang */ }

// macOS 版用这台电脑上的自签名证书签名：系统的辅助功能授权认的是签名身份，ad-hoc 签名的身份随内容变化，每次更新服务都要重新授权；
// 证书不变就不用。证书和密钥只保存在 ~/.browserbot/signing/（不要上传），放在单独的钥匙串里，不进用户的钥匙串搜索列表。
function macSigner() {
  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts }).toString().trim();
  const dir = join(homedir(), '.browserbot', 'signing');
  const keychain = join(dir, 'signing.keychain-db');
  const pwFile = join(dir, 'password');
  const idFile = join(dir, 'identity');
  try {
    if (!existsSync(idFile)) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o700);
      const tmp = mkdtempSync(join(tmpdir(), 'bb-sign-'));
      const pw = run('openssl', ['rand', '-hex', '24']);
      writeFileSync(join(tmp, 'cert.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=BrowserBot Local Signing\n[ext]\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\nbasicConstraints=critical,CA:false\n');
      run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'cert.pem'), '-days', '3650', '-config', join(tmp, 'cert.cnf')]);
      run('openssl', ['pkcs12', '-export', '-inkey', join(tmp, 'key.pem'), '-in', join(tmp, 'cert.pem'), '-out', join(tmp, 'id.p12'), '-passout', 'pass:' + pw]);
      const searchList = run('security', ['list-keychains', '-d', 'user']).split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
      run('security', ['create-keychain', '-p', pw, keychain]);
      run('security', ['list-keychains', '-d', 'user', '-s', ...searchList]); // create-keychain 会把它加进搜索列表：恢复原样
      run('security', ['set-keychain-settings', keychain]);
      run('security', ['unlock-keychain', '-p', pw, keychain]);
      run('security', ['import', join(tmp, 'id.p12'), '-k', keychain, '-P', pw, '-T', '/usr/bin/codesign']);
      run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', pw, keychain]);
      const sha1 = run('openssl', ['x509', '-in', join(tmp, 'cert.pem'), '-noout', '-fingerprint', '-sha1']).split('=')[1].replaceAll(':', '');
      writeFileSync(pwFile, pw, { mode: 0o600 });
      writeFileSync(idFile, sha1 + '\n', { mode: 0o600 });
      rmSync(tmp, { recursive: true, force: true });
      console.log(`已创建本机签名证书：${dir}`);
    }
    run('security', ['unlock-keychain', '-p', readFileSync(pwFile, 'utf8'), keychain]);
    return ['--sign', readFileSync(idFile, 'utf8').trim(), '--keychain', keychain];
  } catch (e) {
    console.warn(`本机签名证书不可用（${e.message}），改用 ad-hoc 签名：每次更新服务都要重新授权辅助功能`);
    return ['--sign', '-'];
  }
}
// 临时构建机没有持久签名身份，不创建或修改钥匙串。
const macSign = hasClang ? (process.env.BROWSERBOT_ADHOC_SIGN === '1' ? ['--sign', '-'] : macSigner()) : null;

const only = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });
for (const t of only.length ? only : TARGETS) {
  const [os, arch] = t.split('-');
  const file = join(OUT, `browserbot-bridge-${t}${os === 'windows' ? '.exe' : ''}`);
  const cgo = os === 'darwin' && hasClang;
  if (os === 'darwin' && !hasClang) console.warn(`${t}：找不到 clang，这个版本不支持系统级输入`);
  const env = { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: cgo ? '1' : '0' };
  if (cgo) Object.assign(env, { CC: `clang -arch ${arch === 'amd64' ? 'x86_64' : 'arm64'}`, CGO_CFLAGS: '-mmacosx-version-min=13.0', CGO_LDFLAGS: '-mmacosx-version-min=13.0' });
  execFileSync(GO, ['build', '-trimpath', '-ldflags', `-s -w -X main.version=${version}`, '-o', file, '.'], { cwd: join(ROOT, 'bridge'), env, stdio: 'inherit' });
  // 用 cgo 链接出来的程序标识是 a.out，系统的授权提示可能显示这个名字
  if (cgo) execFileSync('codesign', ['--force', ...macSign, '--identifier', 'com.browserbot.bridge', file], { stdio: 'inherit' });
  console.log(`${t}: ${(statSync(file).size / 1048576).toFixed(1)} MB`);
}
writeFileSync(join(ROOT, 'extension/bridge/version.json'), JSON.stringify({ version }) + '\n');
console.log(`bridge v${version} → ${OUT}`);

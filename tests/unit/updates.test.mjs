import assert from 'node:assert/strict';
import { checkUpdates, downloadUpdate, parseRelease, isNew } from '../../extension/lib/updates.js';

const version = '0.2.10';
const pkg = (os) => {
  const name = `browserbot-extension-${version}-${os}.zip`;
  return { name, state: 'uploaded', size: 42, browser_download_url: 'https://github.com/suwubee/browserbot/releases/download/v' + version + '/' + name };
};
const release = { tag_name: 'v' + version, draft: false, prerelease: false, assets: ['mac', 'linux', 'win'].map(pkg) };
for (const os of ['mac', 'linux', 'win']) assert.equal(parseRelease(release, os).file, pkg(os).name);
for (const bad of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.0.0-rc.1' }, { tag_name: 'v1.2.3/other' }, { tag_name: '../file' }]) {
  assert.throws(() => parseRelease({ ...release, ...bad }, 'win'));
}
for (const bad of [{ browser_download_url: 'https://example.org/file.zip' }, { state: 'new' }, { size: 0 }, { name: 'source.zip' }]) {
  assert.equal(parseRelease({ ...release, assets: [{ ...pkg('win'), ...bad }] }, 'win').file, null);
}
assert.equal(parseRelease(release, 'android').file, null);

const db = { updateMode: 'off' }, downloads = [];
let requests = 0, offline = false;
globalThis.chrome = {
  runtime: { getPlatformInfo: async () => ({ os: 'win' }), getManifest: () => ({ version: '0.2.5' }) },
  storage: { local: { get: async () => structuredClone(db), set: async (data) => Object.assign(db, data) } },
  downloads: {
    download: async (opts) => downloads.push(opts),
    search: async ({ id }) => [{ ...downloads[id - 1], id, state: 'complete' }],
  },
};
globalThis.fetch = async (url, options) => {
  requests++;
  assert.equal(url, 'https://api.github.com/repos/suwubee/browserbot/releases/latest');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  return { ok: !offline, json: async () => release };
};
assert.ok(!isNew({ version: '0.2.5' }) && !isNew({ version: '0.2.4' }));
await checkUpdates();
assert.equal(requests, 0);
await Promise.all([checkUpdates(true), checkUpdates(true)]);
assert.ok(isNew(db.updateState));
db.updateMode = 'notify';
await checkUpdates();
assert.equal(requests, 1);
assert.equal(downloads.length, 0);
db.updateMode = 'download';
await checkUpdates();
await Promise.all([downloadUpdate(), downloadUpdate(), checkUpdates(true)]);
assert.deepEqual(downloads, [{ url: pkg('win').browser_download_url, filename: 'BrowserBot/' + pkg('win').name, conflictAction: 'uniquify', saveAs: false }]);
assert.equal(db.updateState.downloadId, 1);
offline = true;
await checkUpdates(true);
assert.ok(db.updateState.failed && isNew(db.updateState), '离线时保留已知的发布信息');
await checkUpdates();
assert.equal(requests, 3);
db.updateState.file = '../../other.zip';
await assert.rejects(downloadUpdate());
db.updateState = { file: pkg('win').name, version: '0.1.0' };
await assert.rejects(downloadUpdate());
assert.equal(downloads.length, 1);
console.log('GitHub release checks and platform downloads passed');

import assert from 'node:assert/strict';
import { uploadPaths, normalizeStep } from '../../extension/lib/dsl.js';

const win = String.raw`D:\资料\样例 1.txt`;
const mac = '/Users/ana/Downloads/résumé 1.pdf';
const linux = '/home/user/下载/说明.txt';
assert.deepEqual(uploadPaths('"' + win + '"; C:/samples/2.txt', 'win'), [win, 'C:/samples/2.txt']);
assert.deepEqual(uploadPaths(mac, 'mac'), [mac]);
assert.deepEqual(uploadPaths(linux + '\n/tmp/sample 2', 'linux'), [linux, '/tmp/sample 2']);
for (const [os, path] of [['win', win], ['mac', mac], ['linux', linux]]) {
  const files = [path, path + ';copy'];
  assert.deepEqual(uploadPaths(files, os), files);
  assert.deepEqual(uploadPaths(normalizeStep({ cmd: 'upload', value: files }).value, os), files);
  for (const bad of [null, [], '', 'x.txt', 'file:///tmp/a', '~/a', 'C:\\fakepath\\a', '[', [path, 'b'], path + '\0']) {
    assert.throws(() => uploadPaths(bad, os));
  }
}
assert.throws(() => uploadPaths(linux, 'win'));
assert.throws(() => uploadPaths(win, 'mac'));
console.log('upload paths: Windows / macOS / Linux passed');

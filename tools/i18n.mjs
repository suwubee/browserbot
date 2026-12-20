#!/usr/bin/env node
// 语言包工具：
//   node tools/i18n.mjs sync    把 dsl.js 的命令说明 / 分类 / 定位语法写入 zh-CN.json（cmd、cat、locatorHelp）
//   node tools/i18n.mjs check   检查各语言包：键是否齐全、占位符 {x} 与 ${…} 是否一致、HTML 标签是否一致、代码里用到的键是否存在
// 简体中文是源语言；新增语言：在 extension/i18n/languages.json 加一行，并复制 en.json 翻译成 <代码>.json。
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, CATEGORIES, LOCATOR_HELP } from '../extension/lib/dsl.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'extension/i18n');
const read = (code) => JSON.parse(readFileSync(join(DIR, code + '.json'), 'utf8'));
const LANGS = JSON.parse(readFileSync(join(DIR, 'languages.json'), 'utf8'));

function flatten(obj, pre = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = pre ? pre + '.' + k : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

function dslSection() {
  const cmd = {};
  for (const [name, c] of Object.entries(COMMANDS)) {
    const e = { desc: c.desc };
    if (c.target) e.target = c.target;
    if (c.value) e.value = c.value;
    if (c.opts) e.opts = { ...c.opts };
    cmd[name] = e;
  }
  return { cmd, cat: { ...CATEGORIES }, locatorHelp: LOCATOR_HELP };
}

function sync() {
  const zh = read('zh-CN');
  Object.assign(zh, dslSection());
  writeFileSync(join(DIR, 'zh-CN.json'), JSON.stringify(zh, null, 2) + '\n');
  console.log('zh-CN.json：已同步命令说明、分类与定位语法');
}

// {name} 是占位符；${…} 是流程表达式（不算占位符）
const placeholders = (s) => [...String(s).matchAll(/(?<!\$)\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const dslExprs = (s) => (String(s).match(/\$\{/g) || []).length;
// 只比较真正用到的 HTML 标签；<method>、<token> 这类尖括号说明不算
const tags = (s) => [...String(s).matchAll(/<\/?(b|code|br|i|em|strong|a|span|p|ul|ol|li)\b[^>]*>/g)].map((m) => m[0].startsWith('</') ? '/' + m[1] : m[1]).sort().join(',');

// 代码中直接写出的键：$t('x') / tOr('x' / t('x' / data-i18n*="x"
function usedKeys() {
  const keys = new Set();
  const walk = (d) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) { if (f.name !== 'i18n') walk(p); continue; }
      if (!/\.(js|html)$/.test(f.name)) continue;
      const src = readFileSync(p, 'utf8');
      for (const m of src.matchAll(/(?:\$t|tOr|[^\w.]t)\(\s*'([a-zA-Z][\w]*(?:\.[\w]+)+)'/g)) keys.add(m[1]);
      for (const m of src.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)) keys.add(m[1]);
    }
  };
  walk(join(ROOT, 'extension'));
  return keys;
}

function check() {
  let errors = 0;
  const err = (m) => { errors++; console.error('✗ ' + m); };
  const zh = flatten(read('zh-CN'));
  // 1. zh-CN 的命令说明与 dsl.js 一致
  const dsl = flatten(dslSection());
  for (const [k, v] of Object.entries(dsl)) if (zh[k] !== v) err(`zh-CN: ${k} 与 dsl.js 不一致，请运行 node tools/i18n.mjs sync`);
  for (const k of Object.keys(zh)) if (/^(cmd|cat)\./.test(k) && !(k in dsl)) err(`zh-CN: ${k} 在 dsl.js 中已不存在，请运行 sync`);
  // 2. 代码中用到的键都存在
  for (const k of usedKeys()) if (!(k in zh)) err(`代码使用了不存在的键 ${k}`);
  // 3. 各语言包与源语言一致
  for (const { code } of LANGS) {
    if (code === 'zh-CN') continue;
    if (!existsSync(join(DIR, code + '.json'))) { err(`${code}.json 不存在`); continue; }
    let d;
    try { d = flatten(read(code)); } catch (e) { err(`${code}.json 不是合法 JSON：${e.message}`); continue; }
    const missing = Object.keys(zh).filter((k) => typeof d[k] !== 'string' || !d[k].trim());
    const extra = Object.keys(d).filter((k) => !(k in zh));
    if (missing.length) err(`${code}: 缺少 ${missing.length} 个键：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`);
    if (extra.length) err(`${code}: 多余 ${extra.length} 个键：${extra.slice(0, 8).join(', ')}`);
    for (const k of Object.keys(zh)) {
      if (typeof d[k] !== 'string') continue;
      if (placeholders(zh[k]) !== placeholders(d[k])) err(`${code}: ${k} 占位符不一致（应为 {${placeholders(zh[k])}}，实际 {${placeholders(d[k])}}）`);
      if (dslExprs(zh[k]) !== dslExprs(d[k])) err(`${code}: ${k} 中 \${…} 表达式数量不一致`);
      if (tags(zh[k]) !== tags(d[k])) err(`${code}: ${k} 的 HTML 标签不一致`);
    }
  }
  const n = Object.keys(zh).length;
  if (errors) { console.error(`语言包检查：${errors} 个问题`); process.exit(1); }
  console.log(`语言包检查通过：${LANGS.length} 种语言 × ${n} 个条目`);
}

const cmd = process.argv[2];
if (cmd === 'sync') sync();
else if (cmd === 'check') check();
else { console.log('用法：node tools/i18n.mjs sync | check'); process.exit(1); }

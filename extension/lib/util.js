// 运行器与面板共用的小工具
import { $t } from '../i18n/i18n.js';
export function toCSV(data) {
  const rows = Array.isArray(data) ? data : [data];
  if (!rows.length) return '';
  const esc = (v) => {
    const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  if (rows.every((r) => Array.isArray(r))) return rows.map((r) => r.map(esc).join(',')).join('\r\n');
  const cols = [...new Set(rows.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : ['value'])))];
  const body = rows.map((r) => cols.map((c) => esc(r && typeof r === 'object' ? r[c] : r)).join(','));
  return [cols.map(esc).join(','), ...body].join('\r\n');
}

export function preview(v) {
  if (typeof v === 'string') return v.startsWith('data:') ? $t('util.dataUrl', { head: v.slice(0, 22), n: v.length }) : JSON.stringify(v.length > 120 ? v.slice(0, 120) + '…' : v);
  if (Array.isArray(v)) return $t('util.array', { n: v.length, sample: JSON.stringify(v.slice(0, 2)).slice(0, 120) });
  const s = JSON.stringify(v);
  return s && s.length > 160 ? s.slice(0, 160) + '…' : String(s);
}

// CSV → 对象数组（首行为表头）；支持引号、转义引号、引号内换行，自动去掉 BOM
export function parseCSV(text) {
  const s = String(text ?? '').replace(/^﻿/, '');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const data = rows.filter((r) => r.some((x) => x !== ''));
  if (!data.length) return [];
  const head = data[0].map((h, i) => h.trim() || `col${i + 1}`);
  return data.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

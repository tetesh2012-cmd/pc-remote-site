// Файлы на ПК: обзор, скачивание на телефон, загрузка с телефона.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isWindows } from './config.js';

export function roots() {
  const home = os.homedir();
  const quick = [
    { name: 'Домашняя папка', path: home },
    { name: 'Рабочий стол', path: path.join(home, 'Desktop') },
    { name: 'Загрузки', path: path.join(home, 'Downloads') },
    { name: 'Документы', path: path.join(home, 'Documents') },
    { name: 'Изображения', path: path.join(home, 'Pictures') },
  ].filter((r) => fs.existsSync(r.path));
  const drives = [];
  if (isWindows) {
    for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(`${l}:\\`)) drives.push({ name: `Диск ${l}:`, path: `${l}:\\` });
  } else drives.push({ name: '/', path: '/' });
  return [...quick, ...drives];
}

export function list(dir) {
  const abs = path.resolve(dir);
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  const items = [];
  for (const e of entries) {
    if (e.name.startsWith('$') || e.name === 'desktop.ini' || e.name === 'System Volume Information') continue;
    const full = path.join(abs, e.name);
    let size = 0;
    let mtime = 0;
    try {
      const st = fs.statSync(full);
      size = st.size;
      mtime = st.mtimeMs;
    } catch {}
    items.push({ name: e.name, path: full, dir: e.isDirectory(), size, mtime });
  }
  items.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, 'ru'));
  const parent = path.dirname(abs);
  return { path: abs, parent: parent !== abs ? parent : null, items };
}

// Одноразовые ссылки на скачивание (чтобы файл открывался обычной ссылкой — так удобнее на iPhone).
const links = new Map();
export function createDownloadLink(p) {
  const abs = path.resolve(p);
  if (!fs.statSync(abs).isFile()) throw new Error('Это не файл');
  const id = crypto.randomBytes(18).toString('base64url');
  links.set(id, { path: abs, expires: Date.now() + 5 * 60_000 });
  return `/dl/${id}/${encodeURIComponent(path.basename(abs))}`;
}

export function takeDownloadLink(id) {
  const l = links.get(id);
  if (!l) return null;
  if (Date.now() > l.expires) {
    links.delete(id);
    return null;
  }
  return l.path;
}

export function safeUploadTarget(dir, name) {
  const clean = path.basename(String(name || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'file';
  let target = path.join(path.resolve(dir), clean);
  const { name: base, ext } = path.parse(clean);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(path.resolve(dir), `${base} (${i})${ext}`);
  return target;
}

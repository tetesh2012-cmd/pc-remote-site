// Список установленных игр Steam и их запуск.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { isWindows } from './config.js';

// Не игры: редистрибутивы, Proton, SteamVR и т.п.
const SKIP = new Set(['228980', '1070560', '1391110', '1493710', '250820', '1628350', '2180100', '1161040', '1826330']);

function regQuery(key, value) {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', value], { windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      const m = out.match(new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`));
      resolve(m ? m[1].trim() : null);
    });
  });
}

async function steamRoot() {
  if (!isWindows) return null;
  const fromReg = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath')) ||
    (await regQuery('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'));
  const candidates = [fromReg, 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'].filter(Boolean);
  return candidates.map((p) => path.normalize(p)).find((p) => fs.existsSync(path.join(p, 'steamapps'))) || null;
}

function vdfValues(text, key) {
  const re = new RegExp(`"${key}"\\s+"([^"]*)"`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push(m[1].replace(/\\\\/g, '\\'));
  return out;
}

let cache = null;
let cacheAt = 0;

export async function listGames(force = false) {
  if (cache && !force && Date.now() - cacheAt < 60_000) return cache;
  const root = await steamRoot();
  if (!root) return { installed: false, games: [] };
  const libs = new Set([path.join(root, 'steamapps')]);
  try {
    const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const p of vdfValues(vdf, 'path')) libs.add(path.join(p, 'steamapps'));
  } catch {}
  const games = [];
  for (const lib of libs) {
    let files = [];
    try {
      files = fs.readdirSync(lib).filter((f) => /^appmanifest_\d+\.acf$/.test(f));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const acf = fs.readFileSync(path.join(lib, f), 'utf8');
        const appid = vdfValues(acf, 'appid')[0];
        const name = vdfValues(acf, 'name')[0];
        const lastPlayed = Number(vdfValues(acf, 'LastPlayed')[0] || 0);
        if (!appid || !name || SKIP.has(appid) || /redist|proton|steam linux runtime|steamworks/i.test(name)) continue;
        games.push({ appid, name, lastPlayed, image: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg` });
      } catch {}
    }
  }
  games.sort((a, b) => b.lastPlayed - a.lastPlayed || a.name.localeCompare(b.name));
  cache = { installed: true, root, games };
  cacheAt = Date.now();
  return cache;
}

export function openUrl(url) {
  if (!isWindows) throw new Error('Запуск поддерживается только на Windows');
  if (/["&|<>^%]/.test(url)) throw new Error('Недопустимый адрес');
  spawn('cmd.exe', ['/c', `start "" "${url}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
}

export function launchGame(appid) {
  if (!/^\d+$/.test(String(appid))) throw new Error('Неверный appid');
  openUrl(`steam://rungameid/${appid}`);
}

export function openSteam(page = '') {
  const pages = { library: 'steam://nav/games', store: 'steam://store', bigpicture: 'steam://open/bigpicture', '': 'steam://open/main' };
  openUrl(pages[page] ?? pages['']);
}

// Настройки и секреты. Всё хранится в папке data/ рядом с программой.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const defaults = {
  port: 8787,
  // 127.0.0.1 = доступ только через Tailscale Serve (рекомендуется).
  // 0.0.0.0 = доступ из домашней сети по IP (без HTTPS не будет пушей).
  host: '127.0.0.1',
  token: '',
  workdir: os.homedir(),
  claude: {
    model: '', // пусто = модель по умолчанию
    apiKey: '', // пусто = используется вход Claude Code на этом ПК
  },
  codex: {
    model: '',
    sandbox: 'workspace-write', // read-only | workspace-write | danger-full-access
  },
  screen: {
    fps: 6,
    width: 1280, // ширина картинки, которая уходит на телефон
    quality: 60,
  },
};

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(base[k] || {}, v) : v;
  }
  return out;
}

let config = defaults;
if (fs.existsSync(CONFIG_FILE)) {
  try {
    config = deepMerge(defaults, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
  } catch (e) {
    console.error('Не удалось прочитать data/config.json:', e.message);
  }
}
if (!config.token) config.token = crypto.randomBytes(24).toString('base64url');
saveConfig();

export function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

export function getConfig() {
  return config;
}

export function updateConfig(patch) {
  config = deepMerge(config, patch);
  saveConfig();
  return config;
}

export function publicConfig() {
  const { token, ...rest } = config;
  return { ...rest, claude: { ...rest.claude, apiKey: rest.claude.apiKey ? '••••' : '' } };
}

export function checkToken(t) {
  if (!t || typeof t !== 'string') return false;
  const a = Buffer.from(t);
  const b = Buffer.from(config.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const isWindows = process.platform === 'win32';

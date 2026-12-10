// Снимок экрана и управление мышью/клавиатурой.
import { execFile } from 'node:child_process';
import { isWindows } from './config.js';

let nut = null;
let nutError = null;
let sharp = null;
let shot = null;

async function loadNut() {
  if (nut || nutError) return nut;
  try {
    nut = await import('@nut-tree-fork/nut-js');
    nut.mouse.config.autoDelayMs = 0;
    nut.mouse.config.mouseSpeed = 100000;
    nut.keyboard.config.autoDelayMs = 0;
  } catch (e) {
    nutError = e;
    console.warn('Управление мышью недоступно (@nut-tree-fork/nut-js):', e.message);
  }
  return nut;
}

async function loadSharp() {
  if (sharp !== null) return sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch (e) {
    sharp = false;
    console.warn('sharp недоступен, сжатие кадров отключено:', e.message);
  }
  return sharp;
}

async function loadShot() {
  if (shot !== null) return shot;
  try {
    shot = (await import('screenshot-desktop')).default;
  } catch {
    shot = false;
  }
  return shot;
}

function needNut() {
  if (!nut) throw new Error('Управление вводом недоступно: ' + (nutError?.message || 'nut-js не загружен'));
  return nut;
}

export async function screenSize() {
  const n = await loadNut();
  if (!n) return null;
  return { width: await n.screen.width(), height: await n.screen.height() };
}

/** Снимок экрана в JPEG. Возвращает { buffer, width, height }. */
export async function captureJpeg({ width = 1280, quality = 60 } = {}) {
  const n = await loadNut();
  const s = await loadSharp();
  if (n && s) {
    const img = await (await n.screen.grab()).toRGB();
    const { data, info } = await s(img.data, { raw: { width: img.width, height: img.height, channels: img.channels } })
      .removeAlpha()
      .resize({ width: Math.min(width, img.width), withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height };
  }
  const sd = await loadShot();
  if (!sd) throw new Error('Нет способа сделать снимок экрана (установите sharp и nut-js или screenshot-desktop)');
  let buf = await sd({ format: 'jpg' });
  if (s) {
    const { data, info } = await s(buf).resize({ width, withoutEnlargement: true }).jpeg({ quality }).toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height };
  }
  return { buffer: buf, width: 0, height: 0 };
}

// --- Ввод. Координаты приходят нормированными (0..1) — так не важен масштаб картинки на телефоне.
async function toPoint(nx, ny) {
  const n = needNut();
  const w = await n.screen.width();
  const h = await n.screen.height();
  const x = Math.max(0, Math.min(w - 1, Math.round(nx * w)));
  const y = Math.max(0, Math.min(h - 1, Math.round(ny * h)));
  return new n.Point(x, y);
}

function btn(name) {
  const n = needNut();
  return name === 'right' ? n.Button.RIGHT : name === 'middle' ? n.Button.MIDDLE : n.Button.LEFT;
}

export async function move(nx, ny) {
  await loadNut();
  await needNut().mouse.setPosition(await toPoint(nx, ny));
}

export async function click(nx, ny, button = 'left', double = false) {
  await loadNut();
  const n = needNut();
  if (nx != null && ny != null) await n.mouse.setPosition(await toPoint(nx, ny));
  if (double) await n.mouse.doubleClick(btn(button));
  else if (button === 'right') await n.mouse.rightClick();
  else if (button === 'middle') await n.mouse.click(n.Button.MIDDLE);
  else await n.mouse.leftClick();
}

export async function mouseDown(button = 'left') {
  await loadNut();
  await needNut().mouse.pressButton(btn(button));
}

export async function mouseUp(button = 'left') {
  await loadNut();
  await needNut().mouse.releaseButton(btn(button));
}

export async function scroll(dy, dx = 0) {
  await loadNut();
  const m = needNut().mouse;
  const steps = (v) => Math.min(30, Math.max(1, Math.round(Math.abs(v))));
  if (dy > 0) await m.scrollDown(steps(dy));
  else if (dy < 0) await m.scrollUp(steps(dy));
  if (dx > 0) await m.scrollRight(steps(dx));
  else if (dx < 0) await m.scrollLeft(steps(dx));
}

const KEY_ALIASES = {
  ctrl: 'LeftControl', control: 'LeftControl', shift: 'LeftShift', alt: 'LeftAlt',
  win: 'LeftSuper', windows: 'LeftSuper', super: 'LeftSuper', cmd: 'LeftSuper', meta: 'LeftSuper',
  enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', space: 'Space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', printscreen: 'Print',
  volumeup: 'AudioVolUp', volumedown: 'AudioVolDown', mute: 'AudioMute',
  playpause: 'AudioPlay', next: 'AudioNext', prev: 'AudioPrev', previous: 'AudioPrev',
  minus: 'Minus', equal: 'Equal', plus: 'Equal',
};

function keyFromName(name) {
  const n = needNut();
  const k = String(name).trim().toLowerCase();
  let enumName = KEY_ALIASES[k];
  if (!enumName && /^f([1-9]|1[0-2])$/.test(k)) enumName = k.toUpperCase();
  if (!enumName && /^[a-z]$/.test(k)) enumName = k.toUpperCase();
  if (!enumName && /^[0-9]$/.test(k)) enumName = 'Num' + k;
  const key = enumName != null ? n.Key[enumName] : undefined;
  if (key === undefined) throw new Error('Неизвестная клавиша: ' + name);
  return key;
}

/** Нажать сочетание, например "ctrl+shift+esc", "alt+tab", "enter". */
export async function pressKeys(combo) {
  await loadNut();
  const n = needNut();
  const keys = String(combo).split('+').filter(Boolean).map(keyFromName);
  // Жмём по одной клавише и отпускаем в обратном порядке — так работают любые сочетания.
  for (const k of keys) await n.keyboard.pressKey(k);
  for (const k of [...keys].reverse()) await n.keyboard.releaseKey(k);
}

/** Напечатать текст. Не-латиницу вставляем через буфер обмена — так надёжнее с любой раскладкой. */
export async function typeText(text) {
  await loadNut();
  const n = needNut();
  if (/^[\x20-\x7e\n]*$/.test(text) && text.length < 200) {
    await n.keyboard.type(text);
    return;
  }
  await setClipboard(text);
  await pressKeys('ctrl+v');
}

function powershell(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(stdout),
    );
  });
}

export async function setClipboard(text) {
  if (!isWindows) throw new Error('Буфер обмена поддерживается только на Windows');
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  await powershell(`Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`);
}

export async function getClipboard() {
  if (!isWindows) throw new Error('Буфер обмена поддерживается только на Windows');
  const out = await powershell(
    `$t = Get-Clipboard -Raw; if ($t) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)) }`,
  );
  return Buffer.from(out.trim(), 'base64').toString('utf8');
}

export { powershell };

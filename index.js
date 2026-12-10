// PC Remote — сервер на компьютере. Телефон подключается к нему как к приложению (PWA).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import express from 'express';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-terminal';
import { ROOT, getConfig, updateConfig, publicConfig, checkToken, isWindows } from './config.js';
import { addClient, send, resolveApproval, clientCount } from './hub.js';
import { vapidPublicKey, addSubscription, sendPush } from './push.js';
import * as sessions from './sessions.js';
import * as screen from './screen.js';
import * as steam from './steam.js';
import * as system from './system.js';
import * as files from './files.js';
import { sendToClaude, stopClaude } from './agents/claude.js';
import { sendToCodex, stopCodex, shutdownCodex } from './agents/codex.js';

const cfg = getConfig();
const app = express();
app.disable('x-powered-by');

// --- Без авторизации: оболочка приложения и одноразовые ссылки на скачивание
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: 0 }));
app.get('/dl/:id/:name', (req, res) => {
  const p = files.takeDownloadLink(req.params.id);
  if (!p) return res.status(404).send('Ссылка устарела');
  res.download(p);
});

// --- Всё остальное только с токеном
function auth(req, res, next) {
  const h = req.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : req.get('x-token');
  if (!checkToken(t)) return res.status(401).json({ error: 'Нужен вход. Открой ссылку с токеном из окна программы на ПК.' });
  next();
}
app.use('/api', auth);
app.use('/api', express.json({ limit: '2mb' }));

const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) {
    console.warn(req.method, req.path, e.message);
    if (!res.headersSent) res.status(400).json({ error: e.message });
  }
};

app.get('/api/state', wrap(async () => ({
  config: publicConfig(),
  sessions: sessions.listSessions(),
  vapidKey: vapidPublicKey(),
  host: { name: (await import('node:os')).hostname(), windows: isWindows },
  screen: await screen.screenSize().catch(() => null),
})));

app.post('/api/config', wrap(async (req) => {
  const b = req.body || {};
  const patch = {};
  if (typeof b.workdir === 'string' && b.workdir.trim()) {
    if (!fs.existsSync(b.workdir)) throw new Error('Такой папки нет');
    patch.workdir = b.workdir.trim();
  }
  if (b.claude) patch.claude = { model: String(b.claude.model ?? getConfig().claude.model) };
  if (b.claude?.apiKey !== undefined && b.claude.apiKey !== '••••') patch.claude.apiKey = String(b.claude.apiKey);
  if (b.codex) {
    patch.codex = { model: String(b.codex.model ?? getConfig().codex.model) };
    if (['read-only', 'workspace-write', 'danger-full-access'].includes(b.codex.sandbox)) patch.codex.sandbox = b.codex.sandbox;
  }
  if (b.screen) {
    patch.screen = {
      fps: Math.max(1, Math.min(15, Number(b.screen.fps) || 6)),
      width: Math.max(480, Math.min(2560, Number(b.screen.width) || 1280)),
      quality: Math.max(20, Math.min(90, Number(b.screen.quality) || 60)),
    };
  }
  updateConfig(patch);
  return publicConfig();
}));

// --- Чаты с агентами
app.post('/api/sessions', wrap(async (req) => {
  const agent = req.body?.agent === 'codex' ? 'codex' : 'claude';
  const cwd = req.body?.cwd && fs.existsSync(req.body.cwd) ? req.body.cwd : undefined;
  return sessions.summary(sessions.createSession(agent, cwd));
}));
app.get('/api/sessions/:id', wrap(async (req) => {
  const s = sessions.getSession(req.params.id);
  if (!s) throw new Error('Чат не найден');
  return { ...sessions.summary(s), messages: s.messages };
}));
app.delete('/api/sessions/:id', wrap(async (req) => {
  const s = sessions.getSession(req.params.id);
  if (s?.busy) await (s.agent === 'codex' ? stopCodex(s.id) : stopClaude(s.id));
  sessions.deleteSession(req.params.id);
}));
app.post('/api/sessions/:id/send', wrap(async (req) => {
  const s = sessions.getSession(req.params.id);
  if (!s) throw new Error('Чат не найден');
  const text = String(req.body?.text || '').trim();
  if (!text) throw new Error('Пустое сообщение');
  if (s.busy) throw new Error('Агент ещё работает — дождись ответа или нажми «Стоп»');
  sessions.addMessage(s, 'user', text);
  const run = s.agent === 'codex' ? sendToCodex(s, text) : sendToClaude(s, text);
  run.catch((e) => {
    sessions.addMessage(s, 'error', e.message);
    sessions.setBusy(s, false);
  });
}));
app.post('/api/sessions/:id/stop', wrap(async (req) => {
  const s = sessions.getSession(req.params.id);
  if (s) await (s.agent === 'codex' ? stopCodex(s.id) : stopClaude(s.id));
}));
app.post('/api/approvals/:id', wrap(async (req) => {
  const d = req.body?.decision;
  if (!['allow', 'allow_session', 'deny'].includes(d)) throw new Error('Неверное решение');
  if (!resolveApproval(req.params.id, d)) throw new Error('Запрос уже обработан');
}));

// --- Экран и ввод
app.get('/api/screenshot', async (req, res) => {
  try {
    const shot = await screen.captureJpeg({ width: Number(req.query.width) || 1920, quality: 85 });
    res.type('jpeg').send(shot.buffer);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
async function handleInput(m) {
  switch (m.action) {
    case 'click': return screen.click(m.x, m.y, m.button, m.double);
    case 'move': return screen.move(m.x, m.y);
    case 'down': if (m.x != null) await screen.move(m.x, m.y); return screen.mouseDown(m.button);
    case 'up': if (m.x != null) await screen.move(m.x, m.y); return screen.mouseUp(m.button);
    case 'scroll': if (m.x != null) await screen.move(m.x, m.y); return screen.scroll(m.dy || 0, m.dx || 0);
    case 'keys': return screen.pressKeys(m.keys);
    case 'type': return screen.typeText(String(m.text || ''));
    default: throw new Error('Неизвестное действие ввода');
  }
}
app.post('/api/input', wrap(async (req) => handleInput(req.body || {})));
app.get('/api/clipboard', wrap(async () => ({ text: await screen.getClipboard() })));
app.post('/api/clipboard', wrap(async (req) => screen.setClipboard(String(req.body?.text || ''))));

// --- Steam и программы
app.get('/api/steam', wrap(async (req) => steam.listGames(req.query.refresh === '1')));
app.post('/api/steam/launch', wrap(async (req) => steam.launchGame(req.body?.appid)));
app.post('/api/steam/open', wrap(async (req) => steam.openSteam(req.body?.page)));
app.get('/api/apps', wrap(async () => system.listApps()));
app.post('/api/open', wrap(async (req) => system.openPath(String(req.body?.path || ''))));

// --- Система
app.get('/api/system', wrap(async () => system.systemInfo()));
app.post('/api/system/volume', wrap(async (req) => system.setVolume(req.body?.percent)));
app.post('/api/system/:action', wrap(async (req) => system.runAction(req.params.action)));

// --- Файлы
app.get('/api/files/roots', wrap(async () => files.roots()));
app.get('/api/files', wrap(async (req) => files.list(String(req.query.path || ''))));
app.post('/api/files/link', wrap(async (req) => ({ url: files.createDownloadLink(String(req.body?.path || '')) })));
app.post('/api/files/upload', (req, res) => {
  try {
    const dir = String(req.query.dir || '');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Папка не найдена');
    const target = files.safeUploadTarget(dir, req.query.name);
    const out = fs.createWriteStream(target);
    req.pipe(out);
    out.on('finish', () => res.json({ ok: true, path: target }));
    out.on('error', (e) => res.status(500).json({ error: e.message }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// --- Push
app.post('/api/push/subscribe', wrap(async (req) => addSubscription(req.body)));
app.post('/api/push/test', wrap(async () => sendPush({ title: 'PC Remote', body: 'Уведомления работают ✅', url: '/' })));

// --- WebSocket: события в реальном времени, поток экрана, быстрый ввод
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });
const screenSubs = new Set();
let screenLoop = null;

function runScreenLoop() {
  if (screenLoop) return;
  screenLoop = true;
  (async () => {
    let lastError = '';
    while (screenSubs.size) {
      const t0 = Date.now();
      const s = getConfig().screen;
      try {
        const shot = await screen.captureJpeg({ width: s.width, quality: s.quality });
        for (const ws of screenSubs) if (ws.readyState === 1 && ws.bufferedAmount < 1_500_000) ws.send(shot.buffer, { binary: true });
        lastError = '';
      } catch (e) {
        if (e.message !== lastError) for (const ws of screenSubs) send(ws, { type: 'screen_error', error: e.message });
        lastError = e.message;
        await new Promise((r) => setTimeout(r, 2000));
      }
      const wait = Math.max(0, 1000 / s.fps - (Date.now() - t0));
      await new Promise((r) => setTimeout(r, wait));
    }
    screenLoop = null;
  })();
}

wss.on('connection', (ws, req) => {
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  if (!checkToken(token)) {
    ws.close(4001, 'unauthorized');
    return;
  }
  addClient(ws);
  ws.on('close', () => screenSubs.delete(ws));
  ws.on('message', async (data, isBinary) => {
    if (isBinary) return;
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    try {
      if (m.type === 'screen_start') {
        screenSubs.add(ws);
        runScreenLoop();
      } else if (m.type === 'screen_stop') screenSubs.delete(ws);
      else if (m.type === 'input') await handleInput(m);
      else if (m.type === 'approve') resolveApproval(m.id, m.decision);
      else if (m.type === 'ping') send(ws, { type: 'pong' });
    } catch (e) {
      send(ws, { type: 'toast', error: e.message });
    }
  });
});

// --- Запуск
function findTailscale() {
  const candidates = isWindows ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'tailscale'] : ['tailscale'];
  return candidates.find((c) => c === 'tailscale' || fs.existsSync(c));
}
function tailscale(args) {
  return new Promise((resolve) => {
    execFile(findTailscale(), args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => resolve({ err, out: String(stdout || '') + String(stderr || '') }));
  });
}

async function printConnectInfo() {
  const token = getConfig().token;
  console.log('\n==============================================');
  console.log(' PC Remote запущен');
  console.log('==============================================');
  console.log(` На этом ПК:  http://localhost:${cfg.port}/#token=${token}`);
  const st = await tailscale(['status', '--json']);
  let dns = null;
  try {
    dns = JSON.parse(st.out.slice(st.out.indexOf('{'))).Self?.DNSName?.replace(/\.$/, '');
  } catch {}
  if (!dns) {
    console.log('\n Tailscale не найден или не запущен — с телефона вне дома подключиться не получится.');
    console.log(' Установи Tailscale (см. README.md), войди в аккаунт и перезапусти программу.\n');
    return;
  }
  const serve = await tailscale(['serve', '--bg', String(cfg.port)]);
  if (serve.err) {
    console.log('\n Не удалось включить Tailscale Serve:\n ' + serve.out.trim());
    console.log(' Если там есть ссылка — открой её и включи HTTPS для своей сети, потом перезапусти программу.\n');
  }
  const url = `https://${dns}/#token=${token}`;
  console.log(`\n С телефона:  ${url}\n`);
  console.log(' Отсканируй QR-код камерой телефона (на телефоне тоже должен быть включён Tailscale):\n');
  qrcode.generate(url, { small: true });
  console.log('\n Не показывай этот код и ссылку никому: по ним можно управлять компьютером.\n');
}

server.listen(cfg.port, cfg.host, () => {
  printConnectInfo().catch((e) => console.warn(e.message));
});

function shutdown() {
  shutdownCodex();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => console.warn('Ошибка:', e?.message || e));

export { clientCount };

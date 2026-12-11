// PC Remote Relay — сайт на хостинге.
// Раздаёт приложение для телефона и соединяет телефон с компьютером:
// компьютер сам подключается сюда (исходящее соединение, без открытых портов),
// а запросы телефона к /d/<id>/... пересылаются на него через это соединение.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = process.env.PUBLIC_DIR || (fs.existsSync(path.join(DIR, 'public')) ? path.join(DIR, 'public') : DIR);
// Отдаём наружу только файлы приложения
const ALLOWED = new Set(['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']);
const PORT = Number(process.env.PORT) || 8080;
const DATA = process.env.DATA_DIR || path.join(DIR, 'data');
fs.mkdirSync(DATA, { recursive: true });

// Бинарные кадры туннеля: [1 байт тип][4 байта id потока][данные]
const F_BODY = 1, F_END = 2, F_WS_TEXT = 3, F_WS_BIN = 4;
function frame(type, sid, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(sid, 1);
  return payload ? Buffer.concat([head, payload]) : head;
}

// --- Регистрация компьютеров: deviceId -> хэш секрета (первый подключившийся занимает id)
const REG_FILE = path.join(DATA, 'devices.json');
let registry = {};
try {
  registry = JSON.parse(fs.readFileSync(REG_FILE, 'utf8'));
} catch {}
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function claim(id, devkey) {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(id) || !devkey || String(devkey).length < 20) return false;
  const h = hash(devkey);
  if (registry[id] && registry[id] !== h) return false;
  if (!registry[id]) {
    registry[id] = h;
    fs.writeFile(REG_FILE, JSON.stringify(registry), () => {});
  }
  return true;
}

const agents = new Map(); // deviceId -> { ws, nextSid, streams: Map<sid, handler> }

// --- Статические файлы приложения
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC) || !ALLOWED.has(path.relative(PUBLIC, file).replace(/\\/g, '/').replace(/^icons\//, ''))) return send(res, 404, 'Not found');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': p.endsWith('sw.js') || p.endsWith('.html') ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
  });
}
function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');

// --- HTTP: /d/<id>/... пересылаем на компьютер
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'proxy-connection', 'te', 'trailer']);
function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (!HOP.has(k.toLowerCase())) out[k] = v;
  return out;
}

function proxyHttp(req, res, deviceId, rest) {
  const a = agents.get(deviceId);
  if (!a) return sendJson(res, 503, { error: 'Компьютер не в сети. Проверь, что на нём запущен PC Remote.', offline: true });
  const sid = a.nextSid++;
  let responded = false;
  a.streams.set(sid, {
    onJson(m) {
      if (m.op === 'res') {
        responded = true;
        res.writeHead(m.status, cleanHeaders(m.headers || {}));
      }
    },
    onFrame(type, data) {
      if (type === F_BODY) res.write(data);
      else if (type === F_END) {
        a.streams.delete(sid);
        if (!responded) res.writeHead(502);
        res.end();
      }
    },
    onClose() {
      if (!responded) sendJson(res, 502, { error: 'Компьютер отключился' });
      else res.end();
    },
  });
  a.ws.send(JSON.stringify({ op: 'req', sid, method: req.method, path: rest, headers: cleanHeaders(req.headers) }));
  req.on('data', (chunk) => {
    a.ws.send(frame(F_BODY, sid, chunk));
    // Простое управление потоком для больших загрузок
    if (a.ws.bufferedAmount > 4 * 1024 * 1024) {
      req.pause();
      const t = setInterval(() => {
        if (a.ws.bufferedAmount < 1024 * 1024 || a.ws.readyState !== 1) {
          clearInterval(t);
          req.resume();
        }
      }, 50);
    }
  });
  req.on('end', () => a.ws.readyState === 1 && a.ws.send(frame(F_END, sid)));
  res.on('close', () => {
    if (a.streams.has(sid) && !res.writableEnded) {
      a.streams.delete(sid);
      if (a.ws.readyState === 1) a.ws.send(JSON.stringify({ op: 'cancel', sid }));
    }
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const m = url.pathname.match(/^\/d\/([A-Za-z0-9_-]{12,64})(\/.*)$/);
  if (m) return proxyHttp(req, res, m[1], m[2] + url.search);
  if (url.pathname.startsWith('/relay/status/')) {
    const id = url.pathname.split('/').pop();
    return sendJson(res, 200, { online: agents.has(id) });
  }
  if (url.pathname === '/healthz') return send(res, 200, 'ok');
  serveStatic(req, res);
});

// --- WebSocket: компьютеры (/agent) и телефоны (/d/<id>/ws)
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/agent') {
    const id = url.searchParams.get('id');
    const devkey = req.headers['x-device-key'];
    if (!claim(id, devkey)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => onAgent(ws, id));
  }
  const m = url.pathname.match(/^\/d\/([A-Za-z0-9_-]{12,64})(\/ws)$/);
  if (m) {
    const a = agents.get(m[1]);
    if (!a) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => onClientWs(ws, a, m[2] + url.search));
  }
  socket.destroy();
});

function onAgent(ws, id) {
  const old = agents.get(id);
  if (old) old.ws.close(4000, 'replaced');
  const a = { ws, nextSid: 1, streams: new Map(), alive: true };
  agents.set(id, a);
  console.log(new Date().toISOString(), 'компьютер подключился', id.slice(0, 6) + '…', 'всего', agents.size);
  ws.on('pong', () => (a.alive = true));
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.from(data);
      const s = a.streams.get(buf.readUInt32BE(1));
      s?.onFrame(buf[0], buf.subarray(5));
    } else {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m.op === 'ping') return;
      a.streams.get(m.sid)?.onJson(m);
    }
  });
  ws.on('close', () => {
    if (agents.get(id) === a) agents.delete(id);
    for (const s of a.streams.values()) s.onClose();
    a.streams.clear();
    console.log(new Date().toISOString(), 'компьютер отключился', id.slice(0, 6) + '…');
  });
}

function onClientWs(client, a, pathWithQuery) {
  const sid = a.nextSid++;
  a.streams.set(sid, {
    onJson(m) {
      if (m.op === 'wsclose') client.close(m.code && m.code >= 4000 ? m.code : 1000);
    },
    onFrame(type, data) {
      if (client.readyState !== 1) return;
      if (type === F_WS_TEXT) client.send(data.toString());
      else if (type === F_WS_BIN && client.bufferedAmount < 2 * 1024 * 1024) client.send(data, { binary: true });
    },
    onClose() {
      client.close(1012, 'agent gone');
    },
  });
  a.ws.send(JSON.stringify({ op: 'wsopen', sid, path: pathWithQuery }));
  client.on('message', (data, isBinary) => {
    if (a.ws.readyState === 1) a.ws.send(frame(isBinary ? F_WS_BIN : F_WS_TEXT, sid, Buffer.from(data)));
  });
  client.on('close', () => {
    if (a.streams.delete(sid) && a.ws.readyState === 1) a.ws.send(JSON.stringify({ op: 'wsclose', sid }));
  });
}

// Пинги, чтобы хостинг не рвал «тихие» соединения
setInterval(() => {
  for (const [id, a] of agents) {
    if (!a.alive) {
      a.ws.terminate();
      continue;
    }
    a.alive = false;
    a.ws.ping();
  }
}, 25_000);

server.listen(PORT, () => console.log(`PC Remote Relay слушает порт ${PORT}`));

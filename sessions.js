// Чаты с агентами. Сохраняются в data/sessions.json, чтобы переживать перезапуск.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, getConfig } from './config.js';
import { broadcast } from './hub.js';

const FILE = path.join(DATA_DIR, 'sessions.json');
const MAX_MESSAGES = 400;

const sessions = new Map();
try {
  for (const s of JSON.parse(fs.readFileSync(FILE, 'utf8'))) {
    s.busy = false;
    sessions.set(s.id, s);
  }
} catch {}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(FILE, JSON.stringify([...sessions.values()], null, 1));
  }, 300);
}

export function summary(s) {
  const last = s.messages[s.messages.length - 1];
  return {
    id: s.id,
    agent: s.agent,
    title: s.title,
    cwd: s.cwd,
    busy: s.busy,
    updatedAt: s.updatedAt,
    preview: last ? String(last.text).slice(0, 100) : '',
  };
}

export function listSessions() {
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(summary);
}

export function getSession(id) {
  return sessions.get(id);
}

export function createSession(agent, cwd) {
  const s = {
    id: crypto.randomUUID(),
    agent,
    title: agent === 'codex' ? 'Codex' : 'Claude',
    cwd: cwd || getConfig().workdir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    busy: false,
    nativeId: null,
    messages: [],
  };
  sessions.set(s.id, s);
  save();
  broadcast({ type: 'session', session: summary(s) });
  return s;
}

export function deleteSession(id) {
  sessions.delete(id);
  save();
  broadcast({ type: 'session_deleted', id });
}

export function addMessage(s, role, text, extra = {}) {
  const m = { id: crypto.randomUUID(), role, text: String(text ?? ''), ts: Date.now(), ...extra };
  s.messages.push(m);
  if (s.messages.length > MAX_MESSAGES) s.messages.splice(0, s.messages.length - MAX_MESSAGES);
  if (role === 'user' && s.messages.filter((x) => x.role === 'user').length === 1) {
    s.title = m.text.replace(/\s+/g, ' ').slice(0, 48);
  }
  s.updatedAt = Date.now();
  save();
  broadcast({ type: 'message', sessionId: s.id, message: m });
  broadcast({ type: 'session', session: summary(s) });
  return m;
}

export function setBusy(s, busy) {
  s.busy = busy;
  s.updatedAt = Date.now();
  save();
  broadcast({ type: 'session', session: summary(s) });
}

export function touch(s) {
  save();
}

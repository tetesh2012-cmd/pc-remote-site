// Общая «шина»: подключённые телефоны, рассылка событий, ожидающие подтверждения.
import crypto from 'node:crypto';
import { sendPush } from './push.js';

const clients = new Set();
const approvals = new Map(); // id -> { info, resolve }

export function addClient(ws) {
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
  // Новому устройству сразу показываем всё, что ждёт решения.
  send(ws, { type: 'approvals', items: [...approvals.values()].map((a) => a.info) });
}

export function clientCount() {
  return clients.size;
}

export function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

export function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === 1) ws.send(data);
}

/**
 * Спросить пользователя на телефоне. Возвращает Promise с решением:
 * 'allow' | 'allow_session' | 'deny'.
 */
export function requestApproval({ agent, sessionId, sessionTitle, title, detail, signal }) {
  const id = crypto.randomUUID();
  const info = { id, agent, sessionId, sessionTitle, title, detail, createdAt: Date.now() };
  return new Promise((resolve) => {
    approvals.set(id, { info, resolve });
    broadcast({ type: 'approval', item: info });
    sendPush({
      title: `${agent === 'codex' ? 'Codex' : 'Claude'} просит подтверждение`,
      body: `${title}${detail ? ': ' + String(detail).slice(0, 140) : ''}`,
      tag: id,
      url: `/#approve=${id}`,
      approvalId: id,
    });
    signal?.addEventListener?.('abort', () => resolveApproval(id, 'deny', true));
  });
}

export function resolveApproval(id, decision, silent = false) {
  const a = approvals.get(id);
  if (!a) return false;
  approvals.delete(id);
  a.resolve(decision);
  broadcast({ type: 'approval_resolved', id, decision, silent });
  return true;
}

export function cancelApprovalsForSession(sessionId) {
  for (const [id, a] of approvals) if (a.info.sessionId === sessionId) resolveApproval(id, 'deny', true);
}

// Codex через `codex app-server` (JSON-RPC по stdio). Подтверждения команд и правок файлов уходят на телефон.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import readline from 'node:readline';
import { getConfig } from '../config.js';
import { requestApproval, cancelApprovalsForSession } from '../hub.js';
import { addMessage, setBusy, touch, getSession } from '../sessions.js';

const require = createRequire(import.meta.url);

const DEV_INSTRUCTIONS = `Ты работаешь на Windows-компьютере пользователя. Пользователь пишет с телефона и не видит терминал,
поэтому отвечай кратко и на языке пользователя. Используй PowerShell-синтаксис команд.`;

let proc = null;
let ready = null;
let nextId = 1;
const pending = new Map(); // rpc id -> {resolve, reject}
const threadToSession = new Map(); // threadId -> sessionId
const activeTurns = new Map(); // sessionId -> { turnId, done }
const startedItems = new Map(); // itemId -> item (для описания правок файлов)

function codexBin() {
  return require.resolve('@openai/codex/bin/codex.js');
}

function write(obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    write({ jsonrpc: '2.0', id, method, params });
  });
}

function start() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    proc = spawn(process.execPath, [codexBin(), 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    proc.on('error', (e) => reject(e));
    proc.on('exit', (code) => {
      console.warn('codex app-server завершился, код', code);
      for (const p of pending.values()) p.reject(new Error('Codex остановился'));
      pending.clear();
      for (const [sessionId, t] of activeTurns) {
        const s = getSession(sessionId);
        if (s) {
          addMessage(s, 'error', 'Процесс Codex завершился');
          setBusy(s, false);
        }
        t.done();
      }
      activeTurns.clear();
      threadToSession.clear();
      proc = null;
      ready = null;
    });
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      if (/ERROR/.test(s)) console.warn('[codex]', s.trim().slice(0, 400));
    });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      handle(msg).catch((e) => console.error('codex handler:', e));
    });
    rpc('initialize', { clientInfo: { name: 'pc_remote', title: 'PC Remote', version: '1.0.0' }, capabilities: null })
      .then(() => {
        write({ jsonrpc: '2.0', method: 'initialized' });
        resolve();
      })
      .catch(reject);
  });
  ready.catch(() => (ready = null));
  return ready;
}

async function handle(msg) {
  // Ответ на наш запрос
  if (msg.id != null && !msg.method) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else p.resolve(msg.result);
    return;
  }
  // Запрос от Codex к нам (подтверждения)
  if (msg.id != null && msg.method) {
    try {
      const result = await handleServerRequest(msg.method, msg.params || {});
      write({ jsonrpc: '2.0', id: msg.id, result });
    } catch (e) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(e.message || e) } });
    }
    return;
  }
  // Уведомления
  const p = msg.params || {};
  const sessionId = threadToSession.get(p.threadId);
  const s = sessionId && getSession(sessionId);
  switch (msg.method) {
    case 'item/started':
      if (p.item?.id) startedItems.set(p.item.id, p.item);
      break;
    case 'item/completed': {
      startedItems.delete(p.item?.id);
      if (!s) break;
      const it = p.item || {};
      if (it.type === 'agentMessage' && it.text?.trim()) addMessage(s, 'assistant', it.text);
      else if (it.type === 'commandExecution') {
        const code = it.exitCode != null ? ` (код ${it.exitCode})` : '';
        addMessage(s, 'tool', `Команда: ${it.command}${code}`, { output: String(it.aggregatedOutput || '').slice(-1500) });
      } else if (it.type === 'fileChange') addMessage(s, 'tool', `Файлы: ${describeChanges(it.changes)}`);
      else if (it.type === 'webSearch') addMessage(s, 'tool', `Поиск в интернете: ${it.query || ''}`);
      else if (it.type === 'mcpToolCall') addMessage(s, 'tool', `Инструмент ${it.server}/${it.tool}`);
      break;
    }
    case 'turn/completed': {
      if (!s) break;
      const t = activeTurns.get(s.id);
      if (p.turn?.status === 'failed') addMessage(s, 'error', p.turn?.error?.message || 'Codex завершил ход с ошибкой');
      if (p.turn?.status === 'interrupted') addMessage(s, 'system', 'Остановлено');
      activeTurns.delete(s.id);
      cancelApprovalsForSession(s.id);
      setBusy(s, false);
      t?.done();
      break;
    }
    case 'error':
      if (s && !p.willRetry) addMessage(s, 'error', friendlyError(p.error?.message || JSON.stringify(p.error || p)));
      break;
  }
}

function describeChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) return '';
  const verb = { add: 'создать', delete: 'удалить', update: 'изменить' };
  return changes.map((c) => `${verb[c.kind?.type] || ''} ${c.path}`.trim()).join(', ').slice(0, 600);
}

const DECISIONS_V2 = { allow: 'accept', allow_session: 'acceptForSession', deny: 'decline' };
const DECISIONS_V1 = { allow: 'approved', allow_session: 'approved_for_session', deny: 'abort' };

async function handleServerRequest(method, params) {
  const sessionId = threadToSession.get(params.threadId || params.conversationId);
  const s = sessionId && getSession(sessionId);
  const base = { agent: 'codex', sessionId, sessionTitle: s?.title || 'Codex' };
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const detail = [params.command, params.cwd && `в папке ${params.cwd}`, params.reason].filter(Boolean).join('\n');
      const d = await requestApproval({ ...base, title: 'Выполнить команду', detail });
      return { decision: DECISIONS_V2[d] };
    }
    case 'item/fileChange/requestApproval': {
      const item = startedItems.get(params.itemId);
      const detail = [describeChanges(item?.changes), params.reason, params.grantRoot && `доступ к ${params.grantRoot}`].filter(Boolean).join('\n');
      const d = await requestApproval({ ...base, title: 'Изменить файлы', detail });
      return { decision: DECISIONS_V2[d] };
    }
    case 'execCommandApproval': {
      const d = await requestApproval({ ...base, title: 'Выполнить команду', detail: [].concat(params.command || []).join(' ') });
      return { decision: DECISIONS_V1[d] };
    }
    case 'applyPatchApproval': {
      const d = await requestApproval({ ...base, title: 'Изменить файлы', detail: Object.keys(params.fileChanges || {}).join(', ') });
      return { decision: DECISIONS_V1[d] };
    }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null };
    default:
      throw new Error(`Запрос ${method} не поддерживается этим приложением`);
  }
}

async function ensureThread(s) {
  const cfg = getConfig();
  if (s.nativeId && threadToSession.get(s.nativeId) === s.id) return s.nativeId;
  if (s.nativeId) {
    try {
      await rpc('thread/resume', { threadId: s.nativeId });
      threadToSession.set(s.nativeId, s.id);
      return s.nativeId;
    } catch (e) {
      console.warn('Не удалось продолжить тред Codex, начинаю новый:', e.message);
    }
  }
  const res = await rpc('thread/start', {
    cwd: s.cwd,
    model: cfg.codex.model || null,
    approvalPolicy: 'on-request',
    sandbox: cfg.codex.sandbox || 'workspace-write',
    developerInstructions: DEV_INSTRUCTIONS,
  });
  s.nativeId = res.thread.id;
  threadToSession.set(s.nativeId, s.id);
  touch(s);
  return s.nativeId;
}

export async function sendToCodex(session, text) {
  if (activeTurns.has(session.id)) throw new Error('Codex ещё работает над прошлым сообщением');
  setBusy(session, true);
  let done;
  const finished = new Promise((r) => (done = r));
  try {
    await start();
    const threadId = await ensureThread(session);
    activeTurns.set(session.id, { turnId: null, done });
    const res = await rpc('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
    const t = activeTurns.get(session.id);
    if (t) t.turnId = res?.turn?.id;
  } catch (e) {
    activeTurns.delete(session.id);
    addMessage(session, 'error', friendlyError(e.message || String(e)));
    setBusy(session, false);
    return;
  }
  await finished;
}

function friendlyError(m) {
  if (/auth|login|401|unauthorized|not logged/i.test(m)) return `Codex не авторизован: ${m}\nОткрой на ПК терминал в папке программы и выполни «npx codex login».`;
  return m;
}

export async function stopCodex(sessionId) {
  const t = activeTurns.get(sessionId);
  const s = getSession(sessionId);
  if (!t || !s?.nativeId || !t.turnId) return;
  await rpc('turn/interrupt', { threadId: s.nativeId, turnId: t.turnId }).catch(() => {});
}

export function shutdownCodex() {
  proc?.kill();
}

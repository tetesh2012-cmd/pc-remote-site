// Claude Code через Claude Agent SDK. Все запросы на разрешение уходят на телефон.
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { requestApproval, cancelApprovalsForSession } from '../hub.js';
import { addMessage, setBusy, touch } from '../sessions.js';
import * as screen from '../screen.js';
import * as steam from '../steam.js';

const running = new Map(); // sessionId -> { abort, q }

const SYSTEM_APPEND = `
Ты работаешь прямо на Windows-компьютере пользователя. Пользователь пишет тебе с телефона и не видит терминал,
поэтому отвечай кратко и по-русски, если он пишет по-русски. Для команд используй PowerShell-синтаксис.
У тебя есть инструменты mcp__pc__*: снимок экрана, клики, ввод текста, горячие клавиши и запуск игр Steam —
используй их, когда нужно что-то сделать в графических программах. Перед кликом всегда делай свежий снимок экрана.`;

// Инструменты «управление компьютером» для Claude.
let lastShot = { width: 1280, height: 720 };
const pcServer = createSdkMcpServer({
  name: 'pc',
  version: '1.0.0',
  tools: [
    tool('screenshot', 'Снимок экрана компьютера. Координаты для click/scroll берутся из этой картинки.', {}, async () => {
      const shot = await screen.captureJpeg({ width: 1280, quality: 70 });
      lastShot = { width: shot.width, height: shot.height };
      return {
        content: [
          { type: 'image', data: shot.buffer.toString('base64'), mimeType: 'image/jpeg' },
          { type: 'text', text: `Размер снимка: ${shot.width}x${shot.height}` },
        ],
      };
    }),
    tool(
      'click',
      'Клик мышью в точке (x, y) последнего снимка экрана.',
      { x: z.number(), y: z.number(), button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional() },
      async ({ x, y, button, double }) => {
        await screen.click(x / lastShot.width, y / lastShot.height, button || 'left', !!double);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    ),
    tool('type_text', 'Напечатать текст в активное окно.', { text: z.string() }, async ({ text }) => {
      await screen.typeText(text);
      return { content: [{ type: 'text', text: 'ok' }] };
    }),
    tool('press_keys', 'Нажать сочетание клавиш, например "enter", "ctrl+c", "alt+tab", "win+r".', { keys: z.string() }, async ({ keys }) => {
      await screen.pressKeys(keys);
      return { content: [{ type: 'text', text: 'ok' }] };
    }),
    tool(
      'scroll',
      'Прокрутка колесом мыши в точке (x, y) снимка. amount > 0 — вниз, < 0 — вверх.',
      { x: z.number(), y: z.number(), amount: z.number() },
      async ({ x, y, amount }) => {
        await screen.move(x / lastShot.width, y / lastShot.height);
        await screen.scroll(amount);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    ),
    tool('list_steam_games', 'Список установленных игр Steam (appid и название).', {}, async () => {
      const { games, installed } = await steam.listGames();
      return { content: [{ type: 'text', text: installed ? JSON.stringify(games.map(({ appid, name }) => ({ appid, name }))) : 'Steam не найден' }] };
    }),
    tool('launch_steam_game', 'Запустить игру Steam по appid.', { appid: z.string() }, async ({ appid }) => {
      steam.launchGame(appid);
      return { content: [{ type: 'text', text: 'Запускаю' }] };
    }),
  ],
});

function describeTool(name, input) {
  const short = (v) => String(v ?? '').slice(0, 600);
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return { title: 'Выполнить команду', detail: short(input.command) };
    case 'Write':
      return { title: 'Создать файл', detail: short(input.file_path) };
    case 'Edit':
    case 'MultiEdit':
      return { title: 'Изменить файл', detail: short(input.file_path) };
    case 'WebFetch':
      return { title: 'Открыть страницу', detail: short(input.url) };
    case 'mcp__pc__click':
      return { title: 'Клик по экрану', detail: `x=${input.x}, y=${input.y}${input.button === 'right' ? ' (правой)' : ''}` };
    case 'mcp__pc__type_text':
      return { title: 'Напечатать текст', detail: short(input.text) };
    case 'mcp__pc__press_keys':
      return { title: 'Нажать клавиши', detail: short(input.keys) };
    case 'mcp__pc__launch_steam_game':
      return { title: 'Запустить игру', detail: `appid ${input.appid}` };
    default:
      return { title: `Инструмент ${name}`, detail: short(JSON.stringify(input)) };
  }
}

function toolLine(name, input) {
  const d = describeTool(name, input);
  return `${d.title}${d.detail ? ': ' + d.detail : ''}`;
}

export async function sendToClaude(session, text) {
  if (running.has(session.id)) throw new Error('Claude ещё работает над прошлым сообщением');
  const cfg = getConfig();
  const abort = new AbortController();
  setBusy(session, true);

  const canUseTool = async (toolName, input, { signal, suggestions }) => {
    const d = describeTool(toolName, input);
    const decision = await requestApproval({ agent: 'claude', sessionId: session.id, sessionTitle: session.title, ...d, signal });
    if (decision === 'allow') return { behavior: 'allow', updatedInput: input };
    if (decision === 'allow_session') return { behavior: 'allow', updatedInput: input, updatedPermissions: suggestions || [] };
    return { behavior: 'deny', message: 'Пользователь отклонил это действие с телефона.' };
  };

  const env = { ...process.env };
  if (cfg.claude.apiKey) env.ANTHROPIC_API_KEY = cfg.claude.apiKey;

  const q = query({
    prompt: text,
    options: {
      cwd: session.cwd,
      resume: session.nativeId || undefined,
      model: cfg.claude.model || undefined,
      permissionMode: 'default',
      canUseTool,
      abortController: abort,
      env,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM_APPEND },
      mcpServers: { pc: pcServer },
      allowedTools: ['mcp__pc__screenshot', 'mcp__pc__list_steam_games'],
    },
  });
  running.set(session.id, { abort, q });
  let reportedError = false;

  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        session.nativeId = msg.session_id;
        touch(session);
      } else if (msg.type === 'assistant') {
        if (msg.error) continue; // текст ошибки придёт в result
        for (const block of msg.message?.content || []) {
          if (block.type === 'text' && block.text.trim()) addMessage(session, 'assistant', block.text);
          else if (block.type === 'tool_use') addMessage(session, 'tool', toolLine(block.name, block.input || {}));
        }
      } else if (msg.type === 'result') {
        if (msg.session_id) session.nativeId = msg.session_id;
        if (msg.subtype !== 'success' || msg.is_error) {
          reportedError = true;
          addMessage(session, 'error', friendlyError(msg.errors?.join('\n') || msg.result || `Ошибка: ${msg.subtype}`));
        }
      }
    }
  } catch (e) {
    if (abort.signal.aborted) addMessage(session, 'system', 'Остановлено');
    else if (!reportedError) addMessage(session, 'error', friendlyError(e));
  } finally {
    running.delete(session.id);
    cancelApprovalsForSession(session.id);
    setBusy(session, false);
  }
}

function friendlyError(e) {
  const m = String(e?.message || e);
  if (/auth|login|api key|401|credit/i.test(m)) return `Claude не авторизован: ${m}\nОткрой на ПК терминал и выполни «claude», затем /login — или укажи API-ключ в настройках.`;
  return m;
}

export async function stopClaude(sessionId) {
  const r = running.get(sessionId);
  if (!r) return;
  try {
    await r.q.interrupt();
  } catch {
    r.abort.abort();
  }
}

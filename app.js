'use strict';
// PC Remote — приложение для телефона.

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  token: localStorage.getItem('pcr_token') || '',
  base: localStorage.getItem('pcr_base') || '', // '/d/<id>' при работе через сайт
  tab: 'chats',
  sessions: [],
  current: null, // открытый чат
  approvals: new Map(),
  config: null,
  vapidKey: null,
  ws: null,
  screenOn: false,
  mode: 'tap',
  zoom: 1,
  filesPath: null,
  games: [],
  apps: [],
};

// ---------- Вход ----------
function pairFromText(text) {
  const t = String(text).match(/token=([A-Za-z0-9_-]{16,})/);
  const d = String(text).match(/[#&?]d=([A-Za-z0-9_-]{12,64})/);
  if (!t) return null;
  return { token: t[1], base: d ? '/d/' + d[1] : '' };
}
function savePair(p) {
  state.token = p.token;
  state.base = p.base;
  localStorage.setItem('pcr_token', p.token);
  localStorage.setItem('pcr_base', p.base);
}
function readHash() {
  const h = location.hash.slice(1);
  const params = new URLSearchParams(h);
  const t = params.get('token');
  if (t) savePair({ token: t, base: params.get('d') ? '/d/' + params.get('d') : '' });
  const approve = params.get('approve');
  history.replaceState(null, '', location.pathname);
  return { approve };
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(state.base + path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + state.token, ...(opts.raw ? {} : { 'Content-Type': 'application/json' }) },
    body: opts.raw ? opts.body : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 503) {
    const j = await res.clone().json().catch(() => ({}));
    if (j.offline) {
      setOnline(false);
      throw new Error(j.error);
    }
  }
  if (res.status === 401) {
    showLogin('Токен не подошёл. Открой свежую ссылку с ПК.');
    throw new Error('Нет доступа');
  }
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.blob();
  if (!res.ok) throw new Error(data.error || 'Ошибка ' + res.status);
  return data;
}

function toast(text, err = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), err ? 4500 : 2200);
}
const act = (fn) => async (...a) => {
  try {
    await fn(...a);
  } catch (e) {
    toast(e.message, true);
  }
};

function dialog(title, text, buttons) {
  return new Promise((resolve) => {
    $('#dialog-title').textContent = title;
    $('#dialog-text').textContent = text || '';
    const box = $('#dialog-buttons');
    box.innerHTML = '';
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.cls || '');
      el.textContent = b.label;
      el.onclick = () => {
        $('#dialog').classList.add('hidden');
        resolve(b.value);
      };
      box.appendChild(el);
    }
    $('#dialog').classList.remove('hidden');
    $('#dialog').onclick = (e) => {
      if (e.target.id === 'dialog') {
        $('#dialog').classList.add('hidden');
        resolve(null);
      }
    };
  });
}
const confirmBox = (title, text, okLabel = 'Да', danger = false) =>
  dialog(title, text, [{ label: okLabel, value: true, cls: danger ? 'danger' : 'primary' }, { label: 'Отмена', value: false }]);

// ---------- WebSocket ----------
function connect() {
  if (state.ws && state.ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}${state.base}/ws?token=${encodeURIComponent(state.token)}`);
  ws.binaryType = 'blob';
  state.ws = ws;
  ws.onopen = () => {
    setOnline(true);
    if (state.screenOn) ws.send(JSON.stringify({ type: 'screen_start' }));
    refreshState();
  };
  ws.onclose = (e) => {
    if (state.ws !== ws) return;
    setOnline(false);
    if (e.code === 4001) return showLogin('Токен не подошёл. Открой свежую ссылку с ПК.');
    setTimeout(connect, 1500);
  };
  ws.onmessage = (e) => (typeof e.data === 'string' ? onEvent(JSON.parse(e.data)) : onFrame(e.data));
}
function wsSend(obj) {
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify(obj));
  else throw new Error('Нет связи с ПК');
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') connect();
});

function onEvent(m) {
  switch (m.type) {
    case 'approvals':
      state.approvals = new Map(m.items.map((a) => [a.id, a]));
      renderApprovals();
      break;
    case 'approval':
      state.approvals.set(m.item.id, m.item);
      renderApprovals(true);
      if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
      break;
    case 'approval_resolved':
      state.approvals.delete(m.id);
      renderApprovals();
      break;
    case 'session': {
      const i = state.sessions.findIndex((s) => s.id === m.session.id);
      if (i >= 0) state.sessions[i] = m.session;
      else state.sessions.unshift(m.session);
      state.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      renderSessions();
      if (state.current?.id === m.session.id) {
        Object.assign(state.current, m.session);
        renderChatState();
      }
      break;
    }
    case 'session_deleted':
      state.sessions = state.sessions.filter((s) => s.id !== m.id);
      renderSessions();
      break;
    case 'message':
      if (state.current?.id === m.sessionId) {
        state.current.messages.push(m.message);
        appendMessage(m.message, true);
      }
      break;
    case 'screen_error':
      $('#screen-msg').textContent = 'Экран недоступен: ' + m.error;
      $('#screen-msg').classList.remove('hidden');
      break;
    case 'toast':
      toast(m.error || m.text, !!m.error);
      break;
  }
}

async function refreshState() {
  const s = await api('/api/state');
  state.sessions = s.sessions;
  state.config = s.config;
  state.vapidKey = s.vapidKey;
  renderSessions();
  fillSettings();
}

// ---------- Навигация ----------
const TITLES = { chats: 'Чаты', screen: 'Экран', games: 'Игры', pc: 'Компьютер', files: 'Файлы' };
function showTab(tab) {
  state.tab = tab;
  $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.view').forEach((v) => v.classList.add('hidden'));
  const chatOpen = tab === 'chats' && state.current;
  $(chatOpen ? '#view-chat' : '#view-' + tab).classList.remove('hidden');
  $('#back-btn').classList.toggle('hidden', !chatOpen);
  $('#title').textContent = chatOpen ? state.current.title : TITLES[tab];
  setScreen(tab === 'screen');
  if (tab === 'games' && !state.games.length) loadGames();
  if (tab === 'pc') loadPc();
  if (tab === 'files' && !state.filesPath) loadRoots();
}
$$('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.tab === 'chats' && state.tab === 'chats' && state.current) closeChat();
    else showTab(b.dataset.tab);
  }),
);
$('#back-btn').onclick = () => closeChat();

// ---------- Подтверждения ----------
function renderApprovals(openSheet = false) {
  const n = state.approvals.size;
  $('#approvals-btn').classList.toggle('hidden', n === 0);
  $('#approvals-count').textContent = n;
  const list = $('#approvals-list');
  list.innerHTML = '';
  for (const a of state.approvals.values()) {
    const el = document.createElement('div');
    el.className = 'approval';
    el.innerHTML = `
      <div class="meta"><span class="badge ${a.agent}">${a.agent === 'codex' ? 'Codex' : 'Claude'}</span> ${esc(a.sessionTitle || '')}</div>
      <div class="what">${esc(a.title)}</div>
      ${a.detail ? `<pre>${esc(a.detail)}</pre>` : ''}
      <div class="btns">
        <button class="btn ok" data-d="allow">Разрешить</button>
        <button class="btn danger" data-d="deny">Отклонить</button>
        <button class="btn wide" data-d="allow_session">Разрешать такое в этом чате</button>
      </div>`;
    el.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', act(async () => {
        b.disabled = true;
        await api('/api/approvals/' + a.id, { body: { decision: b.dataset.d } });
        state.approvals.delete(a.id);
        renderApprovals();
      })),
    );
    list.appendChild(el);
  }
  if (n === 0) $('#approvals-sheet').classList.add('hidden');
  else if (openSheet) $('#approvals-sheet').classList.remove('hidden');
}
$('#approvals-btn').onclick = () => $('#approvals-sheet').classList.remove('hidden');
$('#approvals-close').onclick = () => $('#approvals-sheet').classList.add('hidden');

// ---------- Чаты ----------
function timeAgo(ts) {
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return 'сейчас';
  if (d < 3600) return Math.floor(d / 60) + ' мин';
  if (d < 86400) return Math.floor(d / 3600) + ' ч';
  return new Date(ts).toLocaleDateString('ru');
}
function renderSessions() {
  const box = $('#sessions');
  if (!state.sessions.length) {
    box.innerHTML = '<div class="empty">Создай чат с Claude или Codex и напиши, что сделать на компьютере.<br><br>Например: «открой Steam и запусти последнюю игру» или «найди большие файлы в Загрузках».</div>';
    return;
  }
  box.innerHTML = state.sessions
    .map(
      (s) => `<div class="item" data-id="${s.id}">
        <span class="badge ${s.agent}">${s.agent === 'codex' ? 'Codex' : 'Claude'}</span>
        <div class="grow"><div class="t">${esc(s.title)}</div><div class="s">${esc(s.preview || s.cwd)}</div></div>
        ${s.busy ? '<span class="dot-busy"></span>' : `<span class="s">${timeAgo(s.updatedAt)}</span>`}
      </div>`,
    )
    .join('');
  box.querySelectorAll('.item').forEach((el) => {
    el.onclick = () => openChat(el.dataset.id);
    let t;
    el.addEventListener('touchstart', () => (t = setTimeout(() => chatMenu(el.dataset.id), 600)), { passive: true });
    el.addEventListener('touchend', () => clearTimeout(t));
    el.addEventListener('touchmove', () => clearTimeout(t), { passive: true });
    el.oncontextmenu = (e) => {
      e.preventDefault();
      chatMenu(el.dataset.id);
    };
  });
}
async function chatMenu(id) {
  const ok = await confirmBox('Удалить чат?', 'История на телефоне пропадёт.', 'Удалить', true);
  if (ok) act(() => api('/api/sessions/' + id, { method: 'DELETE' }))();
}

$$('[data-new]').forEach((b) =>
  b.addEventListener('click', act(async () => {
    const s = await api('/api/sessions', { body: { agent: b.dataset.new } });
    if (!state.sessions.find((x) => x.id === s.id)) state.sessions.unshift(s);
    await openChat(s.id);
    $('#msg-input').focus();
  })),
);

async function openChat(id) {
  const s = await api('/api/sessions/' + id);
  state.current = s;
  $('#messages').innerHTML = '';
  s.messages.forEach((m) => appendMessage(m, false));
  showTab('chats');
  renderChatState();
  scrollChat(true);
}
function closeChat() {
  state.current = null;
  showTab('chats');
}
function renderChatState() {
  const s = state.current;
  if (!s) return;
  $('#title').textContent = s.title;
  $('#typing').classList.toggle('hidden', !s.busy);
  $('#stop-btn').classList.toggle('hidden', !s.busy);
  $('#send-btn').classList.toggle('hidden', !!s.busy);
}

function formatText(t) {
  // Минимальный markdown: блоки кода, `код`, **жирный**
  const parts = String(t).split(/```[\w-]*\n?([\s\S]*?)```/g);
  return parts
    .map((p, i) =>
      i % 2
        ? `<pre class="code">${esc(p.replace(/\n$/, ''))}</pre>`
        : esc(p).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>'),
    )
    .join('');
}
function appendMessage(m, live) {
  const el = document.createElement('div');
  el.className = 'msg ' + m.role;
  if (m.role === 'tool' && m.output) el.innerHTML = `${esc(m.text)}<details><summary>вывод</summary><pre>${esc(m.output)}</pre></details>`;
  else if (m.role === 'assistant') el.innerHTML = formatText(m.text);
  else el.textContent = m.text;
  $('#messages').appendChild(el);
  if (live) scrollChat();
}
function scrollChat(force) {
  const box = $('#messages');
  if (force || box.scrollHeight - box.scrollTop - box.clientHeight < 200) box.scrollTop = box.scrollHeight;
}

const input = $('#msg-input');
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(140, input.scrollHeight) + 'px';
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').addEventListener('submit', act(async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || !state.current) return;
  input.value = '';
  input.style.height = 'auto';
  await api(`/api/sessions/${state.current.id}/send`, { body: { text } });
  scrollChat(true);
}));
$('#stop-btn').onclick = act(() => api(`/api/sessions/${state.current.id}/stop`, { body: {} }));

// ---------- Экран ----------
const img = $('#screen-img');
const wrap = $('#screen-wrap');
let lastUrl = null;
function onFrame(blob) {
  if (!state.screenOn) return;
  const url = URL.createObjectURL(blob);
  img.onload = () => {
    if (lastUrl && lastUrl !== url) URL.revokeObjectURL(lastUrl);
    lastUrl = url;
  };
  img.src = url;
  $('#screen-msg').classList.add('hidden');
}
function setScreen(on) {
  if (state.screenOn === on) return;
  state.screenOn = on;
  try {
    wsSend({ type: on ? 'screen_start' : 'screen_stop' });
  } catch {}
}
$$('#mode-seg button').forEach((b) =>
  b.addEventListener('click', () => {
    state.mode = b.dataset.mode;
    $$('#mode-seg button').forEach((x) => x.classList.toggle('on', x === b));
    wrap.classList.toggle('no-pan', state.mode !== 'tap');
  }),
);
$$('#zoom-seg button').forEach((b) =>
  b.addEventListener('click', () => {
    state.zoom = Number(b.dataset.zoom);
    $$('#zoom-seg button').forEach((x) => x.classList.toggle('on', x === b));
    img.style.width = state.zoom * 100 + '%';
  }),
);
$('#kbd-btn').onclick = () => $('#kbd').classList.toggle('hidden');
$('#full-btn').onclick = () => {
  $('#app').classList.toggle('fullscreen');
  if (document.documentElement.requestFullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen();
};
$('#shot-btn').onclick = act(async () => {
  const blob = await api('/api/screenshot');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `screenshot-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.jpg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

function norm(touch) {
  const r = img.getBoundingClientRect();
  return { x: (touch.clientX - r.left) / r.width, y: (touch.clientY - r.top) / r.height };
}
function inside(p) {
  return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
}
function tapDot(touch) {
  const r = wrap.getBoundingClientRect();
  const d = document.createElement('div');
  d.className = 'tap-dot';
  d.style.left = touch.clientX - r.left + wrap.scrollLeft + 'px';
  d.style.top = touch.clientY - r.top + wrap.scrollTop + 'px';
  wrap.appendChild(d);
  setTimeout(() => d.remove(), 450);
}
const sendInput = (m) => {
  try {
    wsSend({ type: 'input', ...m });
  } catch (e) {
    toast(e.message, true);
  }
};

let touchStart = null;
let longTimer = null;
let lastMove = 0;
let scrollAcc = 0;
wrap.addEventListener('touchstart', (e) => {
  if (e.touches.length > 1) {
    touchStart = null;
    clearTimeout(longTimer);
    return;
  }
  const t = e.touches[0];
  const p = norm(t);
  touchStart = { x: t.clientX, y: t.clientY, p, time: Date.now(), moved: false, t, lastY: t.clientY };
  if (state.mode === 'tap') {
    longTimer = setTimeout(() => {
      if (touchStart && !touchStart.moved && inside(p)) {
        sendInput({ action: 'click', x: p.x, y: p.y, button: 'right' });
        tapDot(t);
        if (navigator.vibrate) navigator.vibrate(30);
        touchStart = null;
      }
    }, 550);
  } else if (state.mode === 'drag' && inside(p)) {
    e.preventDefault();
    sendInput({ action: 'down', x: p.x, y: p.y });
  } else if (state.mode === 'scroll') {
    e.preventDefault();
    if (inside(p)) sendInput({ action: 'move', x: p.x, y: p.y });
  }
}, { passive: false });

wrap.addEventListener('touchmove', (e) => {
  if (!touchStart) return;
  const t = e.touches[0];
  if (Math.hypot(t.clientX - touchStart.x, t.clientY - touchStart.y) > 10) touchStart.moved = true;
  if (state.mode === 'drag') {
    e.preventDefault();
    const now = Date.now();
    if (now - lastMove > 40) {
      lastMove = now;
      const p = norm(t);
      sendInput({ action: 'move', x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) });
    }
  } else if (state.mode === 'scroll') {
    e.preventDefault();
    scrollAcc += touchStart.lastY - t.clientY;
    touchStart.lastY = t.clientY;
    const steps = Math.trunc(scrollAcc / 30);
    if (steps) {
      scrollAcc -= steps * 30;
      sendInput({ action: 'scroll', dy: steps });
    }
  }
}, { passive: false });

wrap.addEventListener('touchend', (e) => {
  clearTimeout(longTimer);
  if (!touchStart) return;
  const s = touchStart;
  touchStart = null;
  if (state.mode === 'tap') {
    if (!s.moved && Date.now() - s.time < 550 && inside(s.p)) {
      e.preventDefault();
      sendInput({ action: 'click', x: s.p.x, y: s.p.y });
      tapDot(s.t);
    }
  } else if (state.mode === 'drag') {
    const t = e.changedTouches[0];
    const p = norm(t);
    sendInput({ action: 'up', x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) });
  }
}, { passive: false });

// Мышь (если открыть приложение на планшете/ПК)
img.addEventListener('mousedown', (e) => {
  if ('ontouchstart' in window) return;
  const p = norm(e);
  sendInput({ action: 'click', x: p.x, y: p.y, button: e.button === 2 ? 'right' : 'left' });
});
img.addEventListener('contextmenu', (e) => e.preventDefault());
wrap.addEventListener('wheel', (e) => {
  if ('ontouchstart' in window) return;
  e.preventDefault();
  sendInput({ action: 'scroll', dy: Math.sign(e.deltaY) * 3, x: norm(e).x, y: norm(e).y });
}, { passive: false });

$$('.keys button').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.keys) sendInput({ action: 'keys', keys: b.dataset.keys });
    else if (b.dataset.scroll) sendInput({ action: 'scroll', dy: Number(b.dataset.scroll) });
    else if (b.dataset.click) sendInput({ action: 'click', button: b.dataset.click });
  }),
);
$('#type-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#type-input').value;
  if (!v) return sendInput({ action: 'keys', keys: 'enter' });
  sendInput({ action: 'type', text: v });
  $('#type-input').value = '';
});

// ---------- Игры ----------
async function loadGames(refresh = false) {
  const box = $('#games');
  box.innerHTML = '<div class="empty">Загружаю…</div>';
  try {
    const r = await api('/api/steam' + (refresh ? '?refresh=1' : ''));
    if (!r.installed) {
      box.innerHTML = '<div class="empty">Steam не найден на этом ПК.</div>';
      return;
    }
    state.games = r.games;
    renderGames();
  } catch (e) {
    box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}
function renderGames() {
  const q = $('#games-search').value.trim().toLowerCase();
  const list = state.games.filter((g) => !q || g.name.toLowerCase().includes(q));
  $('#games').innerHTML = list.length
    ? list.map((g) => `<div class="game" data-id="${g.appid}"><img loading="lazy" src="${g.image}" onerror="this.style.visibility='hidden'"><div>${esc(g.name)}</div></div>`).join('')
    : '<div class="empty">Ничего не найдено</div>';
  $$('#games .game').forEach((el) => {
    el.onclick = act(async () => {
      const g = state.games.find((x) => x.appid === el.dataset.id);
      if (!(await confirmBox('Запустить игру?', g.name, '▶ Играть'))) return;
      await api('/api/steam/launch', { body: { appid: g.appid } });
      toast('Запускаю ' + g.name);
    });
  });
}
$('#games-search').addEventListener('input', renderGames);
$('#games-refresh').onclick = () => loadGames(true);
$$('[data-steam]').forEach((b) => (b.onclick = act(async () => {
  await api('/api/steam/open', { body: { page: b.dataset.steam } });
  toast('Открываю Steam');
})));

// ---------- ПК ----------
async function loadPc() {
  try {
    const i = await api('/api/system');
    $('#sysinfo').innerHTML = `<b>🖥 ${esc(i.hostname)}</b>${esc(i.platform)}<br>${esc(i.cpu || '')} · ${i.cores} потоков<br>
      Память: свободно ${i.memFreeGb} из ${i.memTotalGb} ГБ · Работает ${Math.floor(i.uptimeMin / 60)} ч ${i.uptimeMin % 60} мин`;
  } catch (e) {
    $('#sysinfo').textContent = e.message;
  }
  if (!state.apps.length) {
    try {
      state.apps = await api('/api/apps');
      renderApps();
    } catch {}
  }
  updatePushHint();
}
const DANGER_TEXT = { sleep: 'Отправить ПК в сон?', restart: 'Перезагрузить компьютер?', shutdown: 'Выключить компьютер?' };
$$('[data-act]').forEach((b) =>
  b.addEventListener('click', act(async () => {
    const a = b.dataset.act;
    if (DANGER_TEXT[a] && !(await confirmBox(DANGER_TEXT[a], a === 'sleep' ? '' : 'Несохранённые данные могут пропасть. Будет 5 секунд, чтобы отменить.', 'Да', true))) return;
    await api('/api/system/' + a, { body: {} });
    toast('Готово');
  })),
);
$('#volume').addEventListener('change', act(async (e) => {
  await api('/api/system/volume', { body: { percent: Number(e.target.value) } });
  toast('Громкость ' + e.target.value + '%');
}));
$('#clip-send').onclick = act(async () => {
  await api('/api/clipboard', { body: { text: $('#clip-text').value } });
  toast('Скопировано на ПК');
});
$('#clip-get').onclick = act(async () => {
  const r = await api('/api/clipboard');
  $('#clip-text').value = r.text;
  try {
    await navigator.clipboard.writeText(r.text);
    toast('Скопировано на телефон');
  } catch {}
});
function renderApps() {
  const q = $('#apps-search').value.trim().toLowerCase();
  const list = state.apps.filter((a) => !q || a.name.toLowerCase().includes(q)).slice(0, 80);
  $('#apps').innerHTML = list.map((a, i) => `<div class="item" data-i="${state.apps.indexOf(a)}"><span class="ico">▶</span><div class="grow t">${esc(a.name)}</div></div>`).join('') ||
    '<div class="empty">Нет программ</div>';
  $$('#apps .item').forEach((el) => (el.onclick = act(async () => {
    const a = state.apps[el.dataset.i];
    await api('/api/open', { body: { path: a.path } });
    toast('Запускаю ' + a.name);
  })));
}
$('#apps-search').addEventListener('input', renderApps);

// Настройки
const SCREEN_PRESETS = { low: { fps: 4, width: 960, quality: 45 }, mid: { fps: 6, width: 1280, quality: 60 }, high: { fps: 8, width: 1920, quality: 75 } };
function fillSettings() {
  const c = state.config;
  if (!c) return;
  $('#set-workdir').value = c.workdir;
  $('#set-sandbox').value = c.codex.sandbox;
  $('#set-claude-model').value = c.claude.model;
  $('#set-claude-key').value = c.claude.apiKey;
  $('#set-codex-model').value = c.codex.model;
  $('#set-screen').value = c.screen.width <= 960 ? 'low' : c.screen.width >= 1920 ? 'high' : 'mid';
}
$('#save-settings').onclick = act(async () => {
  if ($('#set-sandbox').value === 'danger-full-access' && state.config.codex.sandbox !== 'danger-full-access') {
    if (!(await confirmBox('Полный доступ для Codex?', 'Codex сможет менять любые файлы на ПК. Подтверждения всё равно будут приходить, но песочница отключится.', 'Включить', true))) return;
  }
  state.config = await api('/api/config', {
    body: {
      workdir: $('#set-workdir').value,
      claude: { model: $('#set-claude-model').value, apiKey: $('#set-claude-key').value },
      codex: { model: $('#set-codex-model').value, sandbox: $('#set-sandbox').value },
      screen: SCREEN_PRESETS[$('#set-screen').value],
    },
  });
  fillSettings();
  toast('Сохранено');
});
$('#logout').onclick = act(async () => {
  if (!(await confirmBox('Выйти?', 'Чтобы зайти снова, понадобится ссылка или QR-код с ПК.', 'Выйти', true))) return;
  localStorage.removeItem('pcr_token');
  localStorage.removeItem('pcr_base');
  location.reload();
});

// ---------- Push-уведомления ----------
function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone;
}
function updatePushHint() {
  const h = $('#push-hint');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    h.textContent = /iPhone|iPad/.test(navigator.userAgent) && !isStandalone()
      ? 'На iPhone уведомления работают только из установленного приложения: в Safari нажми «Поделиться» → «На экран Домой» и открой приложение оттуда.'
      : 'Этот браузер не поддерживает уведомления.';
    return;
  }
  h.textContent = Notification.permission === 'granted' ? 'Уведомления включены.' : 'Включи, чтобы получать запросы на подтверждение, когда приложение закрыто.';
}
function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function subscribePush() {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(state.vapidKey) });
  await api('/api/push/subscribe', { body: sub.toJSON() });
}
$('#push-btn').onclick = act(async () => {
  if (!('PushManager' in window)) return updatePushHint();
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Уведомления запрещены в настройках телефона');
  await subscribePush();
  updatePushHint();
  toast('Уведомления включены');
});
$('#push-test').onclick = act(() => api('/api/push/test', { body: {} }));

// Токен нужен service worker'у, чтобы кнопки «Разрешить» в уведомлении работали без открытия приложения.
function shareTokenWithSW() {
  navigator.serviceWorker?.ready.then((reg) => reg.active?.postMessage({ type: 'token', token: state.token, base: state.base }));
}

// ---------- Файлы ----------
function fmtSize(n) {
  if (n < 1024) return n + ' Б';
  if (n < 1024 ** 2) return (n / 1024).toFixed(0) + ' КБ';
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' МБ';
  return (n / 1024 ** 3).toFixed(2) + ' ГБ';
}
async function loadRoots() {
  state.filesPath = null;
  $('#files-path').textContent = 'Места';
  const roots = await api('/api/files/roots').catch((e) => (toast(e.message, true), []));
  $('#files').innerHTML = roots.map((r, i) => `<div class="item" data-i="${i}"><span class="ico">${r.name.startsWith('Диск') ? '💽' : '📂'}</span><div class="grow t">${esc(r.name)}</div></div>`).join('');
  $$('#files .item').forEach((el) => (el.onclick = () => openDir(roots[el.dataset.i].path)));
}
async function openDir(p) {
  try {
    const r = await api('/api/files?path=' + encodeURIComponent(p));
    state.filesPath = r.path;
    state.filesParent = r.parent;
    $('#files-path').textContent = r.path;
    $('#files').innerHTML = r.items.length
      ? r.items.map((it, i) => `<div class="item" data-i="${i}"><span class="ico">${it.dir ? '📁' : fileIcon(it.name)}</span>
          <div class="grow"><div class="t">${esc(it.name)}</div>${it.dir ? '' : `<div class="s">${fmtSize(it.size)} · ${new Date(it.mtime).toLocaleString('ru')}</div>`}</div></div>`).join('')
      : '<div class="empty">Пусто</div>';
    $$('#files .item').forEach((el) => {
      const it = r.items[el.dataset.i];
      el.onclick = () => (it.dir ? openDir(it.path) : fileMenu(it));
    });
    $('#view-files').scrollTop = 0;
  } catch (e) {
    toast(e.message, true);
  }
}
function fileIcon(n) {
  const ext = n.split('.').pop().toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'].includes(ext)) return '🖼';
  if (['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext)) return '🎬';
  if (['mp3', 'wav', 'flac', 'ogg', 'm4a'].includes(ext)) return '🎵';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜';
  if (['exe', 'msi', 'bat', 'lnk'].includes(ext)) return '⚙️';
  return '📄';
}
async function fileMenu(it) {
  const choice = await dialog(it.name, fmtSize(it.size), [
    { label: '⬇ Скачать на телефон', value: 'dl', cls: 'primary' },
    { label: '▶ Открыть на ПК', value: 'open' },
    { label: 'Отмена', value: null },
  ]);
  if (choice === 'dl') {
    const r = await api('/api/files/link', { body: { path: it.path } }).catch((e) => toast(e.message, true));
    if (r) location.href = state.base + r.url;
  } else if (choice === 'open') act(() => api('/api/open', { body: { path: it.path } }).then(() => toast('Открываю на ПК')))();
}
$('#files-roots').onclick = () => loadRoots();
$('#files-up').onclick = () => (state.filesParent ? openDir(state.filesParent) : loadRoots());
$('#upload').addEventListener('change', act(async (e) => {
  if (!state.filesPath) throw new Error('Сначала открой папку, куда загружать');
  for (const f of e.target.files) {
    toast(`Загружаю ${f.name}…`);
    await api(`/api/files/upload?dir=${encodeURIComponent(state.filesPath)}&name=${encodeURIComponent(f.name)}`, { method: 'POST', raw: true, body: f });
  }
  e.target.value = '';
  toast('Загружено');
  openDir(state.filesPath);
}));

// ---------- Запуск ----------
function showLogin(msg) {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  if (msg) toast(msg, true);
}
$('#login-btn').onclick = () => {
  const p = pairFromText($('#login-input').value);
  if (!p) return toast('Не нашёл в ссылке данные для подключения', true);
  savePair(p);
  start();
};

// ---------- Сканер QR ----------
let scanStream = null;
function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Не удалось загрузить сканер'));
    document.head.appendChild(s);
  });
}
async function startScan() {
  try {
    await loadJsQR();
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch (e) {
    return toast(e.name === 'NotAllowedError' ? 'Разреши доступ к камере' : e.message, true);
  }
  const video = $('#scan-video');
  video.srcObject = scanStream;
  $('#scanner').classList.remove('hidden');
  await video.play().catch(() => {});
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (!scanStream) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const w = (canvas.width = Math.min(640, video.videoWidth));
      const h = (canvas.height = Math.round((video.videoHeight / video.videoWidth) * w));
      ctx.drawImage(video, 0, 0, w, h);
      const code = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
      const p = code && pairFromText(code.data);
      if (p) {
        stopScan();
        savePair(p);
        if (navigator.vibrate) navigator.vibrate(60);
        toast('Подключаюсь…');
        return start();
      }
    }
    requestAnimationFrame(tick);
  };
  tick();
}
function stopScan() {
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  $('#scanner').classList.add('hidden');
}
$('#scan-btn').onclick = startScan;
$('#scan-close').onclick = stopScan;

// ---------- Статус связи ----------
let offlineTimer = null;
function setOnline(on) {
  $('#conn').classList.toggle('on', on);
  clearTimeout(offlineTimer);
  if (on) $('#offline').classList.add('hidden');
  else offlineTimer = setTimeout(() => $('#offline').classList.remove('hidden'), 2500);
}

async function start(approveId) {
  if (!state.token) return showLogin();
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  const old = state.ws;
  state.ws = null;
  old?.close();
  connect();
  shareTokenWithSW();
  showTab('chats');
  try {
    await refreshState();
    if (window.Notification?.permission === 'granted' && state.vapidKey) subscribePush().catch(() => {});
  } catch {}
  if (approveId) $('#approvals-sheet').classList.remove('hidden');
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open-approvals') $('#approvals-sheet').classList.remove('hidden');
  });
}
const { approve } = readHash();
start(approve);

/* Offline-First Private To-Do PWA + Optional Private Google Sheets Sync
 * Audio blobs stay 100% local in IndexedDB.
 */

const BUCKET_META = {
  inbox: { title: 'Вхідні', sub: 'Скидай усе сюди без роздумів' },
  today: { title: 'Сьогодні', sub: 'Фокус на найголовніше сьогодні' },
  later: { title: 'Потім', sub: 'Ідеї та справи без поспіху' },
  done: { title: 'Готово', sub: 'Закриті задачі й архів' }
};

const state = {
  tasks: [],
  bucket: 'inbox',
  filter: 'all',
  search: '',
  editingId: null,
  pendingAudio: null, // { blob, mime, duration }
  activeUrls: [],
  mediaRecorder: null,
  recChunks: [],
  recStream: null,
  recTimerId: null,
  recStartedAt: 0,
  recCanceled: false,
  undoHandler: null,
  toastTimer: null,
  syncCfg: null, // { url, token, lastSyncAt }
  isSyncing: false,
  syncDebounceId: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function generateId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 't-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9);
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 Б';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / (1024 * 1024)).toFixed(2) + ' МБ';
}

function formatRelativeDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' });
}

function showToast(text, undoFn = null) {
  const toast = $('#toast');
  const textEl = $('#toastText');
  const undoBtn = $('#toastUndoBtn');

  textEl.textContent = text;
  state.undoHandler = undoFn;
  undoBtn.classList.toggle('hidden', !undoFn);
  toast.classList.remove('hidden');

  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.classList.add('hidden');
    state.undoHandler = null;
  }, undoFn ? 4200 : 2500);
}

function revokeActiveAudioUrls() {
  for (const url of state.activeUrls) {
    URL.revokeObjectURL(url);
  }
  state.activeUrls = [];
}

function visibleTasks() {
  return state.tasks.filter((t) => !t.deleted);
}

function getFilteredTasks() {
  const q = state.search.trim().toLowerCase();
  return visibleTasks()
    .filter((t) => t.bucket === state.bucket)
    .filter((t) => {
      if (state.filter === 'audio') return Boolean(t.hasAudio && t.audioBlob);
      if (state.filter === 'high') return t.priority === 'high';
      return true;
    })
    .filter((t) => {
      if (!q) return true;
      return (t.title || '').toLowerCase().includes(q) || (t.notes || '').toLowerCase().includes(q);
    })
    .sort((a, b) => {
      if (state.bucket === 'done') return (b.completedAt || b.updatedAt) - (a.completedAt || a.updatedAt);
      if (a.priority !== b.priority) return a.priority === 'high' ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
}

function updateCounts() {
  const counts = { inbox: 0, today: 0, later: 0, done: 0 };
  for (const t of visibleTasks()) {
    if (counts[t.bucket] !== undefined) counts[t.bucket]++;
  }
  $$('[data-count]').forEach((el) => {
    const key = el.dataset.count;
    const val = counts[key] || 0;
    el.textContent = String(val);
    if (el.classList.contains('mobile-badge')) {
      el.classList.toggle('is-zero', val === 0);
    }
  });
}

async function updateStorageStats() {
  const { usage, quota } = await TodoDB.estimateStorage();
  const active = visibleTasks();
  const audioCount = active.filter((t) => t.hasAudio).length;
  const mini = $('#storageMini');
  const detail = $('#storageDetail');

  if (mini) {
    mini.textContent = usage > 0
      ? `Зайнято: ${formatBytes(usage)} · Задач: ${active.length}`
      : `Задач: ${active.length} · Аудіо: ${audioCount}`;
  }
  if (detail) {
    const quotaPart = quota > 0 ? ` з доступних ~${formatBytes(quota)}` : '';
    detail.textContent = `Задач: ${active.length} · Голосових: ${audioCount} · Локальне сховище: ${formatBytes(usage)}${quotaPart}`;
  }
}

function updateConnectionBadge(statusOverride = null) {
  const badge = $('#connectionBadge');
  if (!badge) return;
  if (statusOverride === 'syncing') {
    badge.innerHTML = '<span class="dot dot-local"></span> Синхронізація...';
    return;
  }
  if (!state.syncCfg || !state.syncCfg.url) {
    badge.innerHTML = '<span class="dot dot-local"></span> Лише локально';
    return;
  }
  if (!navigator.onLine) {
    badge.innerHTML = '<span class="dot dot-local"></span> Офлайн · локально';
    return;
  }
  badge.innerHTML = '<span class="dot dot-local"></span> Синк: Google Sheet';
}

function render() {
  revokeActiveAudioUrls();
  updateCounts();

  const meta = BUCKET_META[state.bucket];
  $('#viewTitle').textContent = meta.title;
  $('#viewSubtitle').textContent = meta.sub;

  $$('[data-bucket]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.bucket === state.bucket);
  });

  const list = $('#taskList');
  const empty = $('#emptyState');
  const items = getFilteredTasks();

  list.innerHTML = '';

  if (items.length === 0) {
    empty.classList.remove('hidden');
    $('#emptyTitle').textContent = state.search ? 'Нічого не знайдено' : 'Тут поки чисто';
    $('#emptySub').textContent = state.search
      ? 'Спробуй інший запит або перемкни фільтр.'
      : 'Додай задачу або запиши голосову — усе збережеться локально.';
  } else {
    empty.classList.add('hidden');
    const frag = document.createDocumentFragment();
    for (const task of items) {
      frag.appendChild(buildTaskCard(task));
    }
    list.appendChild(frag);
  }

  updateStorageStats();
}

function buildTaskCard(task) {
  const card = document.createElement('article');
  card.className = 'task-card';
  if (task.priority === 'high') card.classList.add('is-high');
  if (task.bucket === 'done') card.classList.add('is-done');

  // Check toggle
  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'task-check';
  check.title = task.bucket === 'done' ? 'Повернути в роботу' : 'Позначити виконаною';
  check.setAttribute('aria-label', check.title);
  check.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  check.addEventListener('click', () => toggleDone(task.id));

  // Body
  const body = document.createElement('div');
  body.className = 'task-body';

  const title = document.createElement('div');
  title.className = 'task-title';
  title.textContent = task.title;
  title.addEventListener('click', () => openEditModal(task.id));
  body.appendChild(title);

  if (task.notes && task.notes.trim()) {
    const notes = document.createElement('div');
    notes.className = 'task-notes';
    notes.textContent = task.notes;
    body.appendChild(notes);
  }

  if (task.hasAudio && task.audioBlob instanceof Blob) {
    const audioWrap = document.createElement('div');
    audioWrap.className = 'task-audio';
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    const url = URL.createObjectURL(task.audioBlob);
    state.activeUrls.push(url);
    audio.src = url;
    audioWrap.appendChild(audio);

    if (task.audioDuration) {
      const dur = document.createElement('span');
      dur.className = 'audio-meta';
      dur.textContent = formatDuration(task.audioDuration);
      audioWrap.appendChild(dur);
    }
    body.appendChild(audioWrap);
  }

  const metaRow = document.createElement('div');
  metaRow.className = 'task-meta';

  const timeChip = document.createElement('span');
  timeChip.className = 'chip';
  timeChip.textContent = formatRelativeDate(task.createdAt);
  metaRow.appendChild(timeChip);

  if (task.priority === 'high') {
    const pChip = document.createElement('span');
    pChip.className = 'chip chip-warn';
    pChip.textContent = 'Важливо';
    metaRow.appendChild(pChip);
  }

  if (task.hasAudio) {
    const aChip = document.createElement('span');
    aChip.className = 'chip chip-audio';
    aChip.textContent = 'Аудіо';
    metaRow.appendChild(aChip);
  }

  if (task.dueDate) {
    const dChip = document.createElement('span');
    dChip.className = 'chip chip-due';
    dChip.textContent = 'До ' + task.dueDate;
    metaRow.appendChild(dChip);
  }

  // Quick bucket move button
  if (task.bucket === 'inbox') {
    const toToday = document.createElement('button');
    toToday.type = 'button';
    toToday.className = 'bucket-btn';
    toToday.textContent = '→ Сьогодні';
    toToday.addEventListener('click', () => moveTask(task.id, 'today'));
    metaRow.appendChild(toToday);
  } else if (task.bucket === 'today') {
    const toLater = document.createElement('button');
    toLater.type = 'button';
    toLater.className = 'bucket-btn';
    toLater.textContent = '→ Потім';
    toLater.addEventListener('click', () => moveTask(task.id, 'later'));
    metaRow.appendChild(toLater);
  } else if (task.bucket === 'later') {
    const toToday = document.createElement('button');
    toToday.type = 'button';
    toToday.className = 'bucket-btn';
    toToday.textContent = '→ Сьогодні';
    toToday.addEventListener('click', () => moveTask(task.id, 'today'));
    metaRow.appendChild(toToday);
  }

  body.appendChild(metaRow);

  // Actions
  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const starBtn = document.createElement('button');
  starBtn.type = 'button';
  starBtn.className = 'icon-btn';
  starBtn.title = task.priority === 'high' ? 'Прибрати важливість' : 'Позначити важливим';
  starBtn.innerHTML = task.priority === 'high'
    ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="#f59e0b" stroke="#f59e0b" stroke-width="1.8"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>'
    : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
  starBtn.addEventListener('click', () => togglePriority(task.id));

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'icon-btn';
  editBtn.title = 'Редагувати';
  editBtn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>';
  editBtn.addEventListener('click', () => openEditModal(task.id));

  actions.appendChild(starBtn);
  actions.appendChild(editBtn);

  card.appendChild(check);
  card.appendChild(body);
  card.appendChild(actions);
  return card;
}

// --- CRUD ---
async function addTask({ title, audio = null }) {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle && !audio) return;

  const targetBucket = state.bucket === 'done' ? 'inbox' : state.bucket;
  const now = Date.now();
  const task = {
    id: generateId(),
    title: cleanTitle || `Голосова нотатка (${formatRelativeDate(now)})`,
    notes: '',
    bucket: targetBucket,
    priority: 'normal',
    dueDate: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    deleted: false,
    hasAudio: Boolean(audio),
    audioBlob: audio ? audio.blob : null,
    audioMime: audio ? audio.mime : null,
    audioDuration: audio ? audio.duration : 0
  };

  await TodoDB.saveTask(task);
  state.tasks.unshift(task);
  render();
  showToast(audio ? 'Голосову задачу збережено локально' : 'Задачу додано');
  scheduleAutoSync();
}

async function toggleDone(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  const prevBucket = task.bucket;
  const prevCompleted = task.completedAt;

  if (task.bucket === 'done') {
    task.bucket = task.prevBucket || 'inbox';
    task.completedAt = null;
  } else {
    task.prevBucket = task.bucket;
    task.bucket = 'done';
    task.completedAt = Date.now();
  }
  task.updatedAt = Date.now();
  await TodoDB.saveTask(task);
  render();
  scheduleAutoSync();

  showToast(task.bucket === 'done' ? 'Виконано!' : 'Повернуто в список', async () => {
    task.bucket = prevBucket;
    task.completedAt = prevCompleted;
    task.updatedAt = Date.now();
    await TodoDB.saveTask(task);
    render();
    scheduleAutoSync();
  });
}

async function moveTask(id, targetBucket) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  const prevBucket = task.bucket;
  task.bucket = targetBucket;
  task.completedAt = targetBucket === 'done' ? Date.now() : null;
  task.updatedAt = Date.now();
  await TodoDB.saveTask(task);
  render();
  scheduleAutoSync();
  showToast(`Перенесено в «${BUCKET_META[targetBucket].title}»`, async () => {
    task.bucket = prevBucket;
    task.updatedAt = Date.now();
    await TodoDB.saveTask(task);
    render();
    scheduleAutoSync();
  });
}

async function togglePriority(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  task.priority = task.priority === 'high' ? 'normal' : 'high';
  task.updatedAt = Date.now();
  await TodoDB.saveTask(task);
  render();
  scheduleAutoSync();
}

async function deleteTask(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  const prevDeleted = Boolean(task.deleted);
  const prevUpdated = task.updatedAt;

  // Soft-delete tombstone so sync propagates deletion to other devices
  task.deleted = true;
  task.updatedAt = Date.now();
  await TodoDB.saveTask(task);
  render();
  scheduleAutoSync();

  showToast('Задачу видалено', async () => {
    task.deleted = prevDeleted;
    task.updatedAt = Date.now() > prevUpdated ? Date.now() : prevUpdated + 1;
    await TodoDB.saveTask(task);
    render();
    scheduleAutoSync();
  });
}

// --- Google Sheets Two-Way Sync ---
function scheduleAutoSync() {
  if (!state.syncCfg || !state.syncCfg.url || !navigator.onLine) return;
  if (state.syncDebounceId) clearTimeout(state.syncDebounceId);
  state.syncDebounceId = setTimeout(() => {
    syncWithGoogleSheet(true);
  }, 1200);
}

async function refreshSyncUI() {
  const statusEl = $('#syncStatusText');
  const disconnectBtn = $('#disconnectSyncBtn');
  const privacyText = $('#privacyStatusText');
  if (!statusEl) return;

  if (state.syncCfg && state.syncCfg.url) {
    $('#syncUrlInput').value = state.syncCfg.url;
    $('#syncTokenInput').value = state.syncCfg.token || '';
    disconnectBtn.classList.remove('hidden');
    const last = state.syncCfg.lastSyncAt
      ? `Остання синхронізація: ${formatRelativeDate(state.syncCfg.lastSyncAt)}`
      : 'Готово до першої синхронізації';
    statusEl.textContent = `Підключено · ${last}`;
    if (privacyText) {
      privacyText.textContent = 'Текстові задачі синхронізуються лише з твоїм Google Sheet за секретним токеном. Аудіонотатки завжди лишаються локально на пристрої.';
    }
  } else {
    $('#syncUrlInput').value = '';
    $('#syncTokenInput').value = '';
    disconnectBtn.classList.add('hidden');
    statusEl.textContent = 'Не підключено';
    if (privacyText) {
      privacyText.textContent = 'Усі аудіонотатки завжди лежать локально в IndexedDB. За замовчуванням зовнішніх запитів немає.';
    }
  }
  updateConnectionBadge();
}

async function syncWithGoogleSheet(silent = false) {
  if (!state.syncCfg || !state.syncCfg.url || !state.syncCfg.token) {
    if (!silent) showToast('Спочатку налаштуй Google Sheet у «Безпека й синк»');
    return false;
  }
  if (!navigator.onLine) {
    if (!silent) showToast('Немає інтернету — працюємо офлайн');
    updateConnectionBadge();
    return false;
  }
  if (state.isSyncing) return false;

  state.isSyncing = true;
  updateConnectionBadge('syncing');

  try {
    const payload = {
      token: state.syncCfg.token,
      tasks: state.tasks.map((t) => ({
        id: t.id,
        title: t.title,
        notes: t.notes || '',
        bucket: t.bucket || 'inbox',
        priority: t.priority || 'normal',
        dueDate: t.dueDate || '',
        createdAt: t.createdAt || Date.now(),
        updatedAt: t.updatedAt || Date.now(),
        completedAt: t.completedAt || null,
        deleted: Boolean(t.deleted)
      }))
    };

    // text/plain avoids CORS preflight issues with Google Apps Script Web App
    const res = await fetch(state.syncCfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || !data.ok || !Array.isArray(data.tasks)) {
      throw new Error((data && data.error) || 'Sync error');
    }

    const localMap = new Map(state.tasks.map((t) => [t.id, t]));
    for (const remote of data.tasks) {
      if (!remote || !remote.id) continue;
      const local = localMap.get(remote.id);
      if (!local) {
        const created = {
          id: String(remote.id),
          title: String(remote.title || ''),
          notes: String(remote.notes || ''),
          bucket: String(remote.bucket || 'inbox'),
          priority: String(remote.priority || 'normal'),
          dueDate: remote.dueDate ? String(remote.dueDate) : '',
          createdAt: Number(remote.createdAt) || Date.now(),
          updatedAt: Number(remote.updatedAt) || Date.now(),
          completedAt: remote.completedAt ? Number(remote.completedAt) : null,
          deleted: Boolean(remote.deleted),
          hasAudio: false,
          audioBlob: null,
          audioMime: null,
          audioDuration: 0
        };
        await TodoDB.saveTask(created);
        localMap.set(created.id, created);
      } else if ((Number(remote.updatedAt) || 0) >= (Number(local.updatedAt) || 0)) {
        // Keep local audio blob intact!
        local.title = String(remote.title || local.title);
        local.notes = String(remote.notes || '');
        local.bucket = String(remote.bucket || 'inbox');
        local.priority = String(remote.priority || 'normal');
        local.dueDate = remote.dueDate ? String(remote.dueDate) : '';
        local.updatedAt = Number(remote.updatedAt) || local.updatedAt;
        local.completedAt = remote.completedAt ? Number(remote.completedAt) : null;
        local.deleted = Boolean(remote.deleted);
        await TodoDB.saveTask(local);
      }
    }

    state.tasks = Array.from(localMap.values());
    state.syncCfg.lastSyncAt = Date.now();
    await TodoDB.setSetting('sheetSync', state.syncCfg);

    render();
    refreshSyncUI();
    if (!silent) showToast('Синхронізовано з Google Sheet');
    return true;
  } catch (err) {
    if (!silent) {
      showToast('Помилка синку: перевір URL і SECRET_TOKEN');
    }
    return false;
  } finally {
    state.isSyncing = false;
    updateConnectionBadge();
  }
}

// --- Edit Modal ---
function openEditModal(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  state.editingId = id;
  $('#editTitle').value = task.title;
  $('#editNotes').value = task.notes || '';
  $('#editBucket').value = task.bucket;
  $('#editPriority').value = task.priority || 'normal';
  $('#editDue').value = task.dueDate || '';
  $('#editModal').classList.remove('hidden');
  $('#editTitle').focus();
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('hidden');
  if (id === 'editModal') state.editingId = null;
}

// --- Audio Recording ---
function pickSupportedAudioMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

async function startRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    $('#audioFileFallback').click();
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.recStream = stream;
    state.recChunks = [];
    state.recCanceled = false;

    const mime = pickSupportedAudioMime();
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    state.mediaRecorder = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) state.recChunks.push(e.data);
    };

    recorder.onstop = async () => {
      const durationSec = Math.max(1, Math.round((Date.now() - state.recStartedAt) / 1000));
      stopStreamTracks();
      clearInterval(state.recTimerId);
      $('#recordingBar').classList.add('hidden');

      if (state.recCanceled || state.recChunks.length === 0) {
        state.recChunks = [];
        return;
      }

      const finalMime = recorder.mimeType || mime || 'audio/mp4';
      const blob = new Blob(state.recChunks, { type: finalMime });
      state.recChunks = [];

      const titleVal = $('#taskTitleInput').value.trim();
      $('#taskTitleInput').value = '';
      clearPendingAudio();
      await addTask({ title: titleVal, audio: { blob, mime: finalMime, duration: durationSec } });
    };

    recorder.start(250);
    state.recStartedAt = Date.now();
    $('#recTimer').textContent = '00:00';
    $('#recordingBar').classList.remove('hidden');

    state.recTimerId = setInterval(() => {
      const elapsed = Math.floor((Date.now() - state.recStartedAt) / 1000);
      $('#recTimer').textContent = formatDuration(elapsed);
    }, 500);
  } catch (err) {
    stopStreamTracks();
    showToast('Немає доступу до мікрофона — обери аудіофайл');
    $('#audioFileFallback').click();
  }
}

function stopStreamTracks() {
  if (state.recStream) {
    state.recStream.getTracks().forEach((t) => t.stop());
    state.recStream = null;
  }
}

function stopRecording(cancel = false) {
  state.recCanceled = cancel;
  if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
    state.mediaRecorder.stop();
  } else {
    stopStreamTracks();
    clearInterval(state.recTimerId);
    $('#recordingBar').classList.add('hidden');
  }
}

function setPendingAudio(blob, mime, duration = 0) {
  clearPendingAudio();
  const url = URL.createObjectURL(blob);
  state.pendingAudio = { blob, mime, duration, url };
  $('#pendingAudioPlayer').src = url;
  $('#pendingAudioBar').classList.remove('hidden');
}

function clearPendingAudio() {
  if (state.pendingAudio && state.pendingAudio.url) {
    URL.revokeObjectURL(state.pendingAudio.url);
  }
  state.pendingAudio = null;
  $('#pendingAudioPlayer').removeAttribute('src');
  $('#pendingAudioBar').classList.add('hidden');
}

// --- PIN Lock ---
async function refreshPinUI() {
  const pinCfg = await TodoDB.getSetting('pinLock');
  const status = $('#pinStatus');
  const removeBtn = $('#removePinBtn');
  const lockNowBtn = $('#lockNowBtn');
  const saveBtn = $('#savePinBtn');

  if (pinCfg && pinCfg.hash) {
    status.textContent = 'PIN-код увімкнено на цьому пристрої.';
    removeBtn.classList.remove('hidden');
    lockNowBtn.classList.remove('hidden');
    saveBtn.textContent = 'Змінити PIN';
  } else {
    status.textContent = 'PIN-код вимкнено.';
    removeBtn.classList.add('hidden');
    lockNowBtn.classList.add('hidden');
    saveBtn.textContent = 'Увімкнути PIN';
  }
}

async function checkInitialLock() {
  const pinCfg = await TodoDB.getSetting('pinLock');
  if (pinCfg && pinCfg.hash) {
    $('#lockScreen').classList.remove('hidden');
    $('#unlockInput').focus();
  }
}

// --- Backup Export / Import ---
async function serializeTasks() {
  const out = [];
  for (const t of visibleTasks()) {
    const copy = { ...t };
    if (copy.audioBlob instanceof Blob) {
      copy.audioBase64 = await TodoDB.blobToBase64(copy.audioBlob);
      copy.audioMime = copy.audioMime || copy.audioBlob.type || 'audio/mp4';
    }
    delete copy.audioBlob;
    out.push(copy);
  }
  return JSON.stringify({ version: 1, exportedAt: Date.now(), tasks: out });
}

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportBackup(encrypted) {
  const payload = await serializeTasks();
  const stamp = new Date().toISOString().slice(0, 10);

  if (encrypted) {
    const pass = $('#backupPassInput').value;
    if (!pass || pass.length < 4) {
      showToast('Введи пароль (мінімум 4 символи) для шифрування');
      $('#backupPassInput').focus();
      return;
    }
    const encData = await TodoDB.encryptPayload(payload, pass);
    downloadFile(encData, `inbox-backup-${stamp}.todobackup`, 'application/json');
    showToast('Зашифрований бекап збережено');
  } else {
    downloadFile(payload, `inbox-backup-${stamp}.json`, 'application/json');
    showToast('JSON-бекап збережено');
  }
}

async function importBackup(file) {
  if (!file) return;
  try {
    let raw = await file.text();
    let parsed = JSON.parse(raw);

    if (parsed.format === 'inbox-todo-encrypted-v1') {
      const pass = $('#backupPassInput').value || prompt('Введи пароль від зашифрованого бекапу:');
      if (!pass) return;
      raw = await TodoDB.decryptPayload(raw, pass);
      parsed = JSON.parse(raw);
    }

    if (!Array.isArray(parsed.tasks)) {
      throw new Error('Невірний формат файлу');
    }

    let imported = 0;
    for (const item of parsed.tasks) {
      if (!item || !item.id || !item.title) continue;
      const task = { ...item, deleted: false };
      if (task.audioBase64) {
        task.audioBlob = TodoDB.base64ToBlob(task.audioBase64, task.audioMime || 'audio/mp4');
        delete task.audioBase64;
      }
      await TodoDB.saveTask(task);
      imported++;
    }

    state.tasks = await TodoDB.getAllTasks();
    render();
    scheduleAutoSync();
    showToast(`Імпортовано задач: ${imported}`);
  } catch (err) {
    showToast('Не вдалося імпортувати бекап (перевір пароль або файл)');
  }
}

// --- Events ---
function bindEvents() {
  // Navigation (sidebar + mobile bottom)
  $$('[data-bucket]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.bucket = btn.dataset.bucket;
      render();
    });
  });

  // Filters
  $$('[data-filter]').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.filter = pill.dataset.filter;
      $$('[data-filter]').forEach((p) => p.classList.toggle('active', p === pill));
      render();
    });
  });

  // Search
  $('#searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    render();
  });

  // Quick Add Form
  $('#quickAddForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('#taskTitleInput').value;
    const audio = state.pendingAudio ? { ...state.pendingAudio } : null;
    if (!title.trim() && !audio) return;
    $('#taskTitleInput').value = '';
    clearPendingAudio();
    await addTask({ title, audio });
  });

  // Audio recording
  $('#recordBtn').addEventListener('click', () => {
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      stopRecording(false);
    } else {
      startRecording();
    }
  });
  $('#stopRecBtn').addEventListener('click', () => stopRecording(false));
  $('#cancelRecBtn').addEventListener('click', () => stopRecording(true));
  $('#clearPendingAudio').addEventListener('click', clearPendingAudio);

  $('#audioFileFallback').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setPendingAudio(file, file.type || 'audio/mp4', 0);
    e.target.value = '';
  });

  // Toast undo
  $('#toastUndoBtn').addEventListener('click', async () => {
    if (state.undoHandler) {
      const fn = state.undoHandler;
      state.undoHandler = null;
      $('#toast').classList.add('hidden');
      await fn();
    }
  });

  // Edit modal
  $('#editTaskForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const task = state.tasks.find((t) => t.id === state.editingId);
    if (!task) return;
    task.title = $('#editTitle').value.trim() || task.title;
    task.notes = $('#editNotes').value;
    task.bucket = $('#editBucket').value;
    task.priority = $('#editPriority').value;
    task.dueDate = $('#editDue').value;
    task.completedAt = task.bucket === 'done' ? (task.completedAt || Date.now()) : null;
    task.updatedAt = Date.now();
    await TodoDB.saveTask(task);
    closeModal('editModal');
    render();
    scheduleAutoSync();
    showToast('Зміни збережено');
  });

  $('#editDeleteBtn').addEventListener('click', async () => {
    if (state.editingId) {
      const id = state.editingId;
      closeModal('editModal');
      await deleteTask(id);
    }
  });

  // Manual sync buttons
  const handleManualSync = () => syncWithGoogleSheet(false);
  const syncDesk = $('#syncNowDesktop');
  const syncMob = $('#syncNowMobile');
  if (syncDesk) syncDesk.addEventListener('click', handleManualSync);
  if (syncMob) syncMob.addEventListener('click', handleManualSync);

  // Settings modal triggers
  const openSettings = async () => {
    await refreshPinUI();
    await refreshSyncUI();
    await updateStorageStats();
    $('#settingsModal').classList.remove('hidden');
  };
  $('#openSettingsDesktop').addEventListener('click', openSettings);
  $('#openSettingsMobile').addEventListener('click', openSettings);

  // Save/disconnect Google Sheet sync
  $('#saveSyncBtn').addEventListener('click', async () => {
    const url = $('#syncUrlInput').value.trim();
    const token = $('#syncTokenInput').value.trim();
    if (!url || !token) {
      showToast('Введи і Web app URL, і SECRET_TOKEN');
      return;
    }
    state.syncCfg = { url, token, lastSyncAt: null };
    await TodoDB.setSetting('sheetSync', state.syncCfg);
    await refreshSyncUI();
    await syncWithGoogleSheet(false);
  });

  $('#disconnectSyncBtn').addEventListener('click', async () => {
    await TodoDB.deleteSetting('sheetSync');
    state.syncCfg = null;
    await refreshSyncUI();
    showToast('Синхронізацію вимкнено — режим лише локально');
  });

  // Close modals
  $$('[data-close]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.close));
  });

  // PIN controls
  $('#savePinBtn').addEventListener('click', async () => {
    const pin = $('#newPinInput').value.trim();
    if (!/^\d{4,12}$/.test(pin)) {
      showToast('PIN має містити від 4 до 12 цифр');
      return;
    }
    const { hash, salt } = await TodoDB.hashPin(pin);
    await TodoDB.setSetting('pinLock', { hash, salt });
    $('#newPinInput').value = '';
    await refreshPinUI();
    showToast('PIN-код збережено');
  });

  $('#removePinBtn').addEventListener('click', async () => {
    await TodoDB.deleteSetting('pinLock');
    await refreshPinUI();
    showToast('PIN-код вимкнено');
  });

  $('#lockNowBtn').addEventListener('click', () => {
    closeModal('settingsModal');
    $('#unlockInput').value = '';
    $('#unlockError').textContent = '';
    $('#lockScreen').classList.remove('hidden');
    $('#unlockInput').focus();
  });

  $('#unlockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const entered = $('#unlockInput').value.trim();
    const pinCfg = await TodoDB.getSetting('pinLock');
    if (!pinCfg) {
      $('#lockScreen').classList.add('hidden');
      return;
    }
    const { hash } = await TodoDB.hashPin(entered, pinCfg.salt);
    if (hash === pinCfg.hash) {
      $('#lockScreen').classList.add('hidden');
      $('#unlockInput').value = '';
      $('#unlockError').textContent = '';
    } else {
      $('#unlockError').textContent = 'Неправильний PIN-код';
    }
  });

  // Backup actions
  $('#exportEncBtn').addEventListener('click', () => exportBackup(true));
  $('#exportPlainBtn').addEventListener('click', () => exportBackup(false));
  $('#importBackupInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    importBackup(file);
    e.target.value = '';
  });

  // Clear all
  $('#clearAllBtn').addEventListener('click', async () => {
    if (!confirm('Точно видалити всі задачі й аудіо з цього пристрою?')) return;
    await TodoDB.clearAllTasks();
    state.tasks = [];
    render();
    closeModal('settingsModal');
    showToast('Усі локальні дані очищено');
  });

  // Auto-sync when connection returns
  window.addEventListener('online', () => {
    updateConnectionBadge();
    scheduleAutoSync();
  });
  window.addEventListener('offline', () => {
    updateConnectionBadge();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal('editModal');
      closeModal('settingsModal');
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (!typing && (e.key === 'n' || e.key === 'N' || e.key === 'т' || e.key === 'Т')) {
      e.preventDefault();
      $('#taskTitleInput').focus();
    }
  });
}

// --- Boot ---
async function init() {
  if (!window.isSecureContext) {
    $('#insecureNotice').classList.remove('hidden');
  }

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  TodoDB.requestPersistentStorage();

  state.tasks = await TodoDB.getAllTasks();
  state.syncCfg = await TodoDB.getSetting('sheetSync', null);
  bindEvents();
  render();
  await refreshSyncUI();
  await checkInitialLock();

  if (state.syncCfg && state.syncCfg.url && navigator.onLine) {
    syncWithGoogleSheet(true);
  }
}

init();

/* 현장 메모 - 화면 동작 */
'use strict';

const $ = (s) => document.querySelector(s);
const S = {
  memos: [], cats: [], rev: null,
  cat: '__all', q: '', hits: new Set(),
  cur: null, dirty: false, saving: false, again: false, conflict: false,
  online: true, trash: false, trashMemos: [], loggedIn: false, pendingKeys: new Set(),
};
const PDFJS = '/static/vendor/pdfjs/';
const APP_VER = 'v9'; // sw.js의 VER와 같이 올릴 것

/* ------------------------------------------------------------ 공통 */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
function fmtDate(iso, full) {
  if (!iso) return '';
  const d = new Date(iso);
  if (full) return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const t = new Date();
  if (d.toDateString() === t.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === t.getFullYear()) return `${d.getMonth() + 1}월 ${d.getDate()}일`;
  return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
}
function fmtSize(b) {
  if (b < 1024) return b + 'B';
  if (b < 1048576) return (b / 1024).toFixed(0) + 'KB';
  return (b / 1048576).toFixed(1) + 'MB';
}

let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

class ApiError extends Error {
  constructor(status, data) { super((data && data.error) || `오류 (${status})`); this.status = status; this.data = data; }
}

async function api(path, opts = {}) {
  const o = { method: opts.method || 'GET', headers: { 'X-Memo': '1', 'X-App-Ver': APP_VER }, credentials: 'same-origin' };
  if (opts.json !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.json); }
  if (opts.body) o.body = opts.body;
  if (opts.keepalive) o.keepalive = true;
  let res;
  try { res = await fetch(path, o); } catch (e) { setOnline(false); throw new ApiError(0, { error: 'PC에 연결할 수 없습니다' }); }
  setOnline(!res.headers.get('X-From-Cache'));
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (res.status === 401 && !path.startsWith('/api/login')) { S.loggedIn = false; showLogin(); }
  if (res.status === 423) { S.loggedIn = false; showLogin(); }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/* XHR 업로드 (진행률 표시용) */
function upload(url, form, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.setRequestHeader('X-Memo', '1');
    x.setRequestHeader('X-App-Ver', APP_VER);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    x.onload = () => {
      let d = null; try { d = JSON.parse(x.responseText); } catch (_) {}
      x.status >= 200 && x.status < 300 ? resolve(d) : reject(new ApiError(x.status, d));
    };
    x.onerror = () => { setOnline(false); reject(new ApiError(0, { error: 'PC에 연결할 수 없습니다' })); };
    x.send(form);
  });
}

function setOnline(v) {
  if (S.online === v) return;
  S.online = v;
  $('#netBadge').hidden = v;
  if (S.cur) applyReadonly();
  if (v && S.loggedIn) loadMemos().then(syncPending).catch(() => {});
}

/* ------------------------------------------------------------ 대화상자 */
function dialog({ title, body = '', buttons }) {
  return new Promise((resolve) => {
    const d = $('#dlg');
    $('#dlgTitle').textContent = title;
    const b = $('#dlgBody');
    if (typeof body === 'string') b.innerHTML = body ? `<p>${esc(body)}</p>` : '';
    else { b.innerHTML = ''; b.append(body); }
    const btns = $('#dlgBtns');
    btns.innerHTML = '';
    let result = null;
    for (const bt of buttons) {
      const el = document.createElement('button');
      el.className = 'btn ' + (bt.cls || '');
      el.textContent = bt.label;
      el.type = bt.submit ? 'submit' : 'button';
      el.onclick = (e) => { e.preventDefault(); result = bt.value; d.close(); };
      btns.append(el);
    }
    $('#dlgForm').onsubmit = (e) => {
      e.preventDefault();
      const s = buttons.find((x) => x.submit);
      if (s) { result = s.value; d.close(); }
    };
    d.onclose = () => resolve(result);
    d.showModal();
    const first = b.querySelector('input');
    if (first) setTimeout(() => first.focus(), 50);
  });
}
const confirmBox = (title, body, okLabel = '확인', danger = false) =>
  dialog({ title, body, buttons: [{ label: '취소', value: false }, { label: okLabel, value: true, cls: danger ? 'primary danger-bg' : 'primary', submit: true }] });

/* ------------------------------------------------------------ 로그인 */
async function showLogin(errMsg) {
  $('#app').hidden = true; $('#login').hidden = false;
  $('#loginErr').textContent = errMsg || '';
  let st = null;
  try { st = await api('/api/status'); } catch (e) { $('#loginErr').textContent = e.message; }
  const setup = st && st.setup_needed;
  S.setup = setup;
  $('#forgotBtn').hidden = !(st && st.encrypted);
  $('#pin2').hidden = !setup;
  $('#pin2').required = !!setup;
  $('#loginMsg').textContent = setup ? '처음 사용합니다. 사용할 비밀번호(4자 이상)를 정하세요'
    : st && st.locked ? '🔒 PC가 다시 시작되어 메모가 잠겨 있습니다. 비밀번호를 입력하면 풀립니다' : '비밀번호를 입력하세요';
  $('#loginBtn').textContent = setup ? '비밀번호 만들기' : '들어가기';
  setTimeout(() => $('#pin').focus(), 50);
}

$('#pinText').onchange = (e) => {
  for (const id of ['#pin', '#pin2']) $(id).inputMode = e.target.checked ? 'text' : 'numeric';
  $('#pin').focus();
};

$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const pin = $('#pin').value;
  $('#loginErr').textContent = '';
  try {
    if (S.setup) {
      if (pin !== $('#pin2').value) { $('#loginErr').textContent = '비밀번호 확인이 일치하지 않습니다'; return; }
      await api('/api/setup', { method: 'POST', json: { pin } });
    } else {
      await api('/api/login', { method: 'POST', json: { pin } });
    }
    $('#pin').value = $('#pin2').value = '';
    await enterApp();
  } catch (err) {
    $('#loginErr').textContent = err.message;
    $('#pin').select();
  }
};

async function enterApp() {
  S.loggedIn = true;
  $('#login').hidden = true; $('#app').hidden = false;
  await loadMemos();
  syncPending();
}

/* ------------------------------------------------------------ 목록 */
async function loadMemos() {
  const d = await api('/api/memos');
  S.memos = d.memos; S.cats = d.categories; S.rev = d.rev; S.encrypted = !!d.encrypted;
  await applyPending();
  if (S.cur && S.cur.id && !S.dirty && !S.saving && !S.conflict && !syncing && !S.pendingKeys.has(String(S.cur.id))) {
    const m = S.memos.find((x) => String(x.id) === String(S.cur.id));
    if (!m) { toast('다른 기기에서 삭제된 메모입니다'); closeEditor(true); }
    else if (m.version !== S.cur.version) { fillEditor(m); toast('다른 기기에서 수정된 내용을 불러왔습니다'); }
  }
  renderCats(); renderList();
  cacheOfflineFiles();
}

function sortMemos() {
  S.memos.sort((a, b) => (b.pinned - a.pinned) || (b.updated_at > a.updated_at ? 1 : b.updated_at < a.updated_at ? -1 : 0));
}

function renderCats() {
  const used = new Set(S.memos.map((m) => m.category));
  const chips = [['__all', '전체'], ['__pin', '★ 고정'], ...S.cats.map((c) => [c, c])];
  if (used.has('') || [...used].some((c) => c && !S.cats.includes(c))) chips.push(['__none', '미분류']);
  $('#cats').innerHTML = chips.map(([v, l]) => `<button class="chip ${S.cat === v ? 'on' : ''}" data-v="${esc(v)}">${esc(l)}</button>`).join('');
  // 편집기 카테고리 목록
  const sel = $('#edCat');
  const curCat = S.cur ? S.cur.category : '';
  const opts = ['', ...S.cats];
  if (curCat && !opts.includes(curCat)) opts.push(curCat);
  sel.innerHTML = opts.map((c) => `<option value="${esc(c)}">${c ? esc(c) : '카테고리 없음'}</option>`).join('');
  sel.value = curCat;
}

$('#cats').onclick = (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  S.cat = b.dataset.v;
  renderCats(); renderList();
};

function matches(m, q) {
  if (!q) return true;
  return (m.title + '\n' + m.content + '\n' + m.category + '\n' + m.attachments.map((a) => a.filename).join('\n')).toLowerCase().includes(q)
    || S.hits.has(m.id);
}

function highlight(text, q) {
  const t = esc(text);
  if (!q) return t;
  const re = new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return t.replace(re, (m) => `<mark>${m}</mark>`);
}

function snippet(m, q) {
  const c = m.content.replace(/\s+/g, ' ').trim();
  if (q) {
    const i = c.toLowerCase().indexOf(q);
    if (i > 40) return '…' + c.slice(i - 30, i + 120);
    if (i < 0 && S.hits.has(m.id)) return '📎 첨부파일 안에서 찾음 · ' + c.slice(0, 100);
  }
  return c.slice(0, 160);
}

function renderList() {
  const q = S.q.toLowerCase();
  const ul = $('#list');
  let list;
  if (S.trash) list = S.trashMemos.filter((m) => matches(m, q));
  else {
    list = S.memos.filter((m) => {
      if (S.cat === '__pin' && !m.pinned) return false;
      if (S.cat === '__none' && m.category && S.cats.includes(m.category)) return false;
      if (!S.cat.startsWith('__') && m.category !== S.cat) return false;
      return matches(m, q);
    });
  }
  ul.innerHTML = list.map((m) => {
    const pdfs = m.attachments.filter((a) => a.mime === 'application/pdf').length;
    const imgs = m.attachments.filter((a) => a.mime.startsWith('image/')).length;
    const auds = m.attachments.filter((a) => a.mime.startsWith('audio/')).length;
    const etc = m.attachments.length - pdfs - imgs - auds;
    return `<li class="item ${S.cur && S.cur.id === m.id ? 'active' : ''}" data-id="${m.id}">
      <div class="item-top">
        ${m.pinned ? '<span class="star"><svg viewBox="0 0 24 24"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg></span>' : ''}
        <span class="item-title ${m.title ? '' : 'untitled'}">${m.title ? highlight(m.title, q) : '제목 없음'}</span>
        ${m.offline ? '<span class="dl" title="휴대폰에 보관됨"><svg viewBox="0 0 24 24"><path d="M12 4v11m-4-4 4 4 4-4M5 20h14"/></svg></span>' : ''}
      </div>
      ${m.content ? `<div class="item-snip">${highlight(snippet(m, q), q)}</div>` : ''}
      <div class="item-foot">
        ${m.category ? `<span class="tag">${esc(m.category)}</span>` : ''}
        <span>${fmtDate(S.trash ? m.deleted_at : m.updated_at)}</span>
        ${m.pending ? '<span class="pend-tag">⏳ 전송 대기</span>' : ''}
        ${pdfs ? `<span>📄 PDF ${pdfs}</span>` : ''}${imgs ? `<span>🖼️ ${imgs}</span>` : ''}${auds ? `<span>🎙️ ${auds}</span>` : ''}${etc ? `<span>📎 ${etc}</span>` : ''}
      </div>
      ${S.trash ? `<div class="trash-actions"><button class="btn small" data-restore="${m.id}">복원</button><button class="btn small danger" data-purge="${m.id}">영구 삭제</button></div>` : ''}
    </li>`;
  }).join('');
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  ul.hidden = list.length === 0;
  empty.textContent = S.trash ? '휴지통이 비어 있습니다' : q ? `'${S.q}' 검색 결과가 없습니다` : S.memos.length ? '이 분류에 메모가 없습니다' : '아래 [새 메모] 버튼으로 첫 메모를 작성해 보세요';
}

$('#list').onclick = async (e) => {
  const r = e.target.closest('[data-restore]'), p = e.target.closest('[data-purge]');
  if (r) return restoreMemo(+r.dataset.restore);
  if (p) return purgeMemo(+p.dataset.purge);
  const li = e.target.closest('.item');
  if (!li || S.trash) return;
  const m = S.memos.find((x) => String(x.id) === li.dataset.id);
  if (m) { await flushSave(); openEditor(m); }
};

let searchTimer;
$('#q').oninput = (e) => {
  S.q = e.target.value.trim();
  S.hits = new Set();
  renderList();
  clearTimeout(searchTimer);
  if (S.q && S.online && !S.trash) {
    searchTimer = setTimeout(async () => {
      try {
        const d = await api('/api/search?q=' + encodeURIComponent(S.q));
        S.hits = new Set(d.ids); renderList();
      } catch (_) {}
    }, 350);
  }
};

/* ------------------------------------------------------------ 편집기 */
const edTitle = $('#edTitle'), edContent = $('#edContent'), edCat = $('#edCat');

function openEditor(m) {
  if (!history.state || !history.state.ed) history.pushState({ ed: 1 }, '');
  $('#editor').hidden = false; $('#placeholder').hidden = true; // 먼저 보이게 해야 높이 계산이 맞음
  fillEditor(m);
  $('#editor .ed-body').scrollTop = 0;
  renderList();
  if (!m.id && window.innerWidth >= 900) edTitle.focus();
}

function fillEditor(m) {
  S.cur = JSON.parse(JSON.stringify(m));
  S.dirty = false;
  edTitle.value = m.title; edContent.value = m.content;
  renderCats();
  edCat.value = m.category;
  $('#pinBtn').classList.toggle('on', !!m.pinned);
  $('#offBtn').classList.toggle('on', !!m.offline);
  renderAtts(); renderMeta(); autoGrow(); applyReadonly();
  setState(m.pending ? '📱 휴대폰에 저장됨 · 전송 대기' : m.id ? '' : '새 메모');
}

function newMemo() {
  const cat = S.cat.startsWith('__') ? '' : S.cat;
  openEditor({ id: null, title: '', content: '', category: cat, pinned: S.cat === '__pin', offline: false, version: 0, attachments: [], created_at: null, updated_at: null });
  edTitle.focus();
}

async function closeEditor(fromRemote) {
  if (!fromRemote) await flushSave();
  S.cur = null; S.dirty = false;
  $('#editor').hidden = true; $('#placeholder').hidden = false;
  renderList();
}

$('#fab').onclick = async () => { await flushSave(); newMemo(); };
$('#backBtn').onclick = () => (history.state && history.state.ed ? history.back() : closeEditor());
window.addEventListener('popstate', () => {
  if (!$('#viewer').hidden) return closeViewer(true);
  if (!$('#editor').hidden) closeEditor();
});

function applyReadonly() {
  // 오프라인에서도 작성·수정·첨부 가능 (휴대폰에 저장 후 전송). 음성 입력과 PC에 있는 것 삭제만 불가
  const off = !S.online;
  edTitle.readOnly = edContent.readOnly = false;
  edCat.disabled = false;
  $('#pinBtn').disabled = $('#offBtn').disabled = false;
  $('#delBtn').disabled = off && !(S.cur && isTemp(S.cur.id));
  document.querySelectorAll('.att-actions .btn').forEach((l) => (l.style.display = ''));
  $('#dictBtn').style.display = off ? 'none' : '';
  document.querySelectorAll('.att-del').forEach((b) => {
    const a = S.cur && S.cur.attachments.find((x) => String(x.id) === b.dataset.del);
    b.hidden = off && !(a && a.pending);
  });
}

function renderMeta() {
  const c = S.cur;
  $('#edMeta').textContent = c.id ? `작성 ${fmtDate(c.created_at, true)} · 수정 ${fmtDate(c.updated_at, true)}` : '';
}

function setState(t) { $('#saveState').textContent = t; }

function autoGrow() {
  if ($('#editor').hidden) return;
  edContent.style.height = 'auto';
  edContent.style.height = Math.max(edContent.scrollHeight, window.innerHeight * 0.4) + 'px';
}

function markDirty() {
  if (!S.cur) return;
  S.dirty = true;
  setState('입력 중…');
  scheduleSave();
}

edTitle.oninput = () => { S.cur.title = edTitle.value; markDirty(); };
edContent.oninput = () => { S.cur.content = edContent.value; autoGrow(); markDirty(); };
edCat.onchange = () => { S.cur.category = edCat.value; markDirty(); };
$('#pinBtn').onclick = () => { S.cur.pinned = !S.cur.pinned; $('#pinBtn').classList.toggle('on', S.cur.pinned); markDirty(); toast(S.cur.pinned ? '상단에 고정했습니다' : '고정을 해제했습니다'); };
$('#offBtn').onclick = () => {
  S.cur.offline = !S.cur.offline;
  $('#offBtn').classList.toggle('on', S.cur.offline);
  markDirty();
  toast(S.cur.offline ? '휴대폰에 보관합니다 (PC 연결 없이도 첨부파일 열람)' : '휴대폰 보관을 해제했습니다');
  if (!S.cur.offline) uncacheFiles(S.cur.attachments);
};

let saveTimer, refreshTimer;
function scheduleSave(ms = 800) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, ms);
}
async function flushSave() {
  clearTimeout(saveTimer);
  while (S.saving || syncing) await new Promise((r) => setTimeout(r, 50));
  if (S.dirty) await save();
  while (S.saving) await new Promise((r) => setTimeout(r, 50));
}

function upsert(m) {
  const i = S.memos.findIndex((x) => x.id === m.id);
  if (i >= 0) S.memos[i] = m; else S.memos.push(m);
  sortMemos();
}

async function save(force = false) {
  const c = S.cur;
  if (!c || (!S.dirty && !force) || S.conflict) return;
  if (S.saving) { S.again = true; return; }
  if (syncing) { scheduleSave(800); return; } // 전송이 끝난 뒤 저장
  if (!c.id && !c.title.trim() && !c.content.trim() && !force) { S.dirty = false; setState('새 메모'); return; }
  if (!S.online || isTemp(c.id) || S.pendingKeys.has(String(c.id))) {
    S.saving = true; S.dirty = false;
    try {
      await saveOffline(c);
      setState('📱 휴대폰에 저장됨 · PC 연결되면 자동 전송');
      if (S.online) setTimeout(syncPending, 300);
    } catch (e) {
      S.dirty = true; setState('⚠ 휴대폰 저장 실패');
      toast('휴대폰에 저장하지 못했습니다: ' + e.message, 4000);
    } finally {
      S.saving = false;
      if (S.again || S.dirty) { S.again = false; scheduleSave(S.dirty ? 1500 : 300); }
    }
    return;
  }
  const body = { title: c.title, content: c.content, category: c.category, pinned: c.pinned, offline: c.offline };
  S.saving = true; S.dirty = false; setState('저장 중…');
  try {
    const m = c.id
      ? await api(`/api/memos/${c.id}`, { method: 'PUT', json: { ...body, version: c.version, force: force === 'overwrite' }, keepalive: document.hidden })
      : await api('/api/memos', { method: 'POST', json: body, keepalive: document.hidden });
    if (S.cur === c) {
      c.id = m.id; c.version = m.version; c.created_at = m.created_at; c.updated_at = m.updated_at; c.attachments = m.attachments;
      renderMeta();
      setState('저장됨 ' + fmtDate(m.updated_at));
      if (m.offline) cacheFiles(m.attachments);
    }
    upsert(m); renderCats(); renderList();
    clearTimeout(refreshTimer); refreshTimer = setTimeout(poll, 2000); // 휴대폰 보관 사본 갱신
  } catch (e) {
    if (e.status === 409) { S.saving = false; return conflict(c, e.data.current); }
    if (e.status === 404) { toast(e.message); S.saving = false; return closeEditor(true); }
    if (e.status === 0) { // PC 연결이 끊김 → 휴대폰에 저장
      try {
        await saveOffline(c);
        setState('📱 휴대폰에 저장됨 · PC 연결되면 자동 전송');
        toast('PC에 연결되지 않아 휴대폰에 저장했습니다. 연결되면 자동으로 보냅니다', 3500);
      } catch (err) { S.dirty = true; setState('⚠ 저장 실패'); }
    } else {
      S.dirty = true;
      setState('⚠ 저장 실패');
    }
  } finally {
    S.saving = false;
    if (S.again || S.dirty) { S.again = false; scheduleSave(S.dirty ? 1500 : 300); }
  }
}

async function conflict(mine, theirs) {
  S.conflict = true;
  const v = await dialog({
    title: '다른 기기에서 먼저 수정했습니다',
    body: '같은 메모를 다른 기기(PC 또는 휴대폰)에서 방금 수정했습니다. 어떻게 할까요?',
    buttons: [
      { label: '내 내용은 새 메모로', value: 'copy' },
      { label: '다른 기기 내용 불러오기', value: 'theirs' },
      { label: '내 내용으로 덮어쓰기', value: 'mine', cls: 'primary' },
    ],
  });
  S.conflict = false;
  if (v === 'mine') { S.dirty = true; return save('overwrite'); }
  if (v === 'copy') {
    try {
      const m = await api('/api/memos', { method: 'POST', json: { title: (mine.title || '제목 없음') + ' (내 수정본)', content: mine.content, category: mine.category } });
      upsert(m); upsert(theirs); openEditor(m); toast('내 내용을 새 메모로 저장했습니다');
    } catch (e) { toast(e.message); }
    return;
  }
  upsert(theirs); fillEditor(theirs); renderList();
  if (v !== 'theirs') toast('다른 기기 내용을 불러왔습니다');
}

/* ------------------------------------------------------------ 오프라인 작성 */
// PC와 연결이 안 될 때 휴대폰(IndexedDB)에 저장 → 연결되면 자동 전송
const isTemp = (id) => typeof id === 'string' && id.startsWith('tmp-');
const newTmp = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function localIso() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
let idbConn = null;
function idbOpen() {
  if (idbConn) return Promise.resolve(idbConn);
  return new Promise((res, rej) => {
    const r = indexedDB.open('memo-offline', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('pending', { keyPath: 'key' });
    r.onsuccess = () => res((idbConn = r.result));
    r.onerror = () => rej(r.error);
  });
}
async function idbDo(mode, fn) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction('pending', mode);
    const req = fn(tx.objectStore('pending'));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = tx.onabort = () => rej(tx.error || new Error('휴대폰 저장소 오류'));
  });
}
const pendAll = () => idbDo('readonly', (st) => st.getAll()).then((x) => x || []);
const pendGet = (k) => idbDo('readonly', (st) => st.get(String(k)));
const pendPut = (p) => idbDo('readwrite', (st) => st.put(p));
const pendDel = (k) => idbDo('readwrite', (st) => st.delete(String(k)));
const pendClear = () => idbDo('readwrite', (st) => st.clear());

const blobUrls = new Map();
function localAtt(f) {
  if (!blobUrls.has(f.fid)) blobUrls.set(f.fid, URL.createObjectURL(f.blob));
  return { id: f.fid, memo_id: null, filename: f.name, mime: f.type || 'application/octet-stream', size: f.size,
    created_at: f.created_at, url: blobUrls.get(f.fid), pending: true };
}

function updatePendBadge(n) {
  const b = $('#pendBadge');
  b.hidden = !n;
  b.textContent = `⏳ 전송 대기 ${n}`;
}

async function applyPending() {
  let all = [];
  try { all = await pendAll(); } catch (_) {}
  S.pendingKeys = new Set(all.map((p) => p.key));
  for (const m of S.memos) { // 전송이 끝났거나 취소된 것 정리
    if (m.pending && !S.pendingKeys.has(String(m.id))) { m.pending = false; m.attachments = m.attachments.filter((x) => !x.pending); }
  }
  S.memos = S.memos.filter((m) => !isTemp(m.id) || S.pendingKeys.has(m.id));
  for (const p of all) {
    let m = S.memos.find((x) => String(x.id) === p.key);
    if (!m) {
      m = { id: isTemp(p.key) ? p.key : +p.key, title: '', content: '', category: '', pinned: false, offline: false,
        version: 0, attachments: [], created_at: p.created_at, updated_at: p.updated_at, deleted_at: null };
      S.memos.push(m);
    }
    if (p.fields) Object.assign(m, p.fields);
    m.updated_at = p.updated_at;
    m.pending = true;
    m.attachments = [...m.attachments.filter((a) => !a.pending), ...(p.files || []).map(localAtt)];
  }
  sortMemos();
  updatePendBadge(all.length);
}

async function refreshLocal() {
  await applyPending();
  renderCats(); renderList();
  if (S.cur) renderMeta();
}

async function saveOffline(c) {
  if (!c.id) c.id = newTmp('tmp-');
  const key = String(c.id);
  const p = (await pendGet(key)) || { key, base: isTemp(c.id) ? null : c.version, files: [], created_at: c.created_at || localIso() };
  p.fields = { title: c.title, content: c.content, category: c.category, pinned: !!c.pinned, offline: !!c.offline };
  p.updated_at = localIso();
  await pendPut(p);
  c.updated_at = p.updated_at;
  if (!c.created_at) c.created_at = p.created_at;
  await refreshLocal();
}

async function addFilesOffline(files) {
  const c = S.cur;
  if (!c.id) await saveOffline(c);
  const key = String(c.id);
  const p = (await pendGet(key)) || { key, base: c.version, files: [], created_at: c.created_at || localIso() };
  p.files = p.files || [];
  let total = 0;
  for (const f of files) {
    p.files.push({ fid: newTmp('p-'), name: f.name || `사진_${Date.now()}.jpg`, type: f.type || 'application/octet-stream',
      size: f.size, blob: f, created_at: localIso() });
    total += f.size;
  }
  p.updated_at = localIso();
  try { await pendPut(p); } catch (e) { return toast('휴대폰에 저장하지 못했습니다 (저장공간 부족?): ' + e.message, 5000); }
  await refreshLocal();
  const m = S.memos.find((x) => String(x.id) === key);
  if (S.cur === c && m) { c.attachments = m.attachments; renderAtts(); setState('📱 휴대폰에 저장됨 · 전송 대기'); }
  toast(`휴대폰에 저장했습니다 (${fmtSize(total)}). PC와 연결되면 자동으로 올립니다`, 3500);
  if (S.online) syncPending();
}

let syncing = false;
async function syncPending() {
  if (syncing || !S.online || !S.loggedIn) return;
  let all;
  try { all = await pendAll(); } catch (_) { return; }
  if (!all.length) return;
  syncing = true;
  let sent = 0, copies = 0;
  try {
    all.sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1));
    for (const p0 of all) {
      let p = p0, m = null;
      let id = isTemp(p.key) ? null : +p.key;
      if (p.fields) {
        if (id == null) m = await api('/api/memos', { method: 'POST', json: p.fields });
        else {
          try { m = await api(`/api/memos/${id}`, { method: 'PUT', json: { ...p.fields, version: p.base } }); }
          catch (e) { // PC에서도 수정됐거나 삭제됨 → 덮어쓰지 않고 새 메모로
            if (e.status !== 409 && e.status !== 404) throw e;
            m = await api('/api/memos', { method: 'POST', json: { ...p.fields, title: (p.fields.title || '제목 없음') + ' (오프라인 작성본)' } });
            copies++;
          }
        }
        id = m.id;
        if (p.files && p.files.length) { // 글은 보냈고 첨부만 남음 (중간에 끊겨도 글이 두 번 가지 않게)
          const rest = { key: String(id), base: m.version, files: p.files, created_at: p.created_at, updated_at: p.updated_at };
          await pendPut(rest);
          if (rest.key !== p.key) await pendDel(p.key);
          p = rest;
        }
      }
      if (p.files && p.files.length) {
        const fd = new FormData();
        for (const f of p.files) fd.append('file', new File([f.blob], f.name, { type: f.type }));
        try { m = await upload(`/api/memos/${id}/files`, fd); }
        catch (e) {
          if (e.status !== 404) throw e;
          const nm = await api('/api/memos', { method: 'POST', json: { title: '오프라인 첨부 (원래 메모가 삭제됨)' } });
          id = nm.id; m = await upload(`/api/memos/${id}/files`, fd); copies++;
        }
      }
      await pendDel(p.key);
      if (p0.key !== p.key) await pendDel(p0.key).catch(() => {});
      sent++;
      if (S.cur && String(S.cur.id) === p0.key && m) {
        S.cur.id = m.id; S.cur.version = m.version; S.cur.created_at = m.created_at; S.cur.updated_at = m.updated_at;
        S.cur.attachments = m.attachments;
        renderAtts(); renderMeta(); applyReadonly();
        setState('PC에 전송됨 ' + fmtDate(m.updated_at));
      }
    }
  } catch (e) {
    if (![0, 401, 423].includes(e.status)) toast('PC로 보내는 중 오류: ' + e.message + ' (잠시 후 다시 시도합니다)', 4500);
  } finally {
    syncing = false;
  }
  if (sent) {
    toast(copies ? `휴대폰에서 쓴 메모 ${sent}개를 PC에 보냈습니다. ${copies}개는 PC에서도 수정돼 '(오프라인 작성본)'으로 따로 저장했습니다`
      : `휴대폰에서 쓴 메모 ${sent}개를 PC에 보냈습니다`, 5000);
    await loadMemos().catch(() => {});
  } else {
    await refreshLocal().catch(() => {});
  }
}

$('#pendBadge').onclick = () => (S.online ? syncPending() : toast('PC와 연결되면 자동으로 보냅니다', 3000));

/* ------------------------------------------------------------ 첨부파일 */
function attIcon(a) {
  if (a.mime.startsWith('image/')) return `<img class="att-thumb" src="${a.url}" alt="" loading="lazy">`;
  if (a.mime.startsWith('audio/')) return '<span class="att-thumb" style="font-size:22px">🎙️</span>';
  const ext = (a.filename.split('.').pop() || '').slice(0, 4).toUpperCase();
  return `<span class="att-thumb">${a.mime === 'application/pdf' ? 'PDF' : esc(ext || '파일')}</span>`;
}

function renderAtts() {
  $('#atts').innerHTML = S.cur.attachments.map((a) => `
    <div class="att" data-id="${a.id}">
      ${attIcon(a)}
      <span class="att-name"><b>${esc(a.filename)}</b><small>${fmtSize(a.size)} · ${fmtDate(a.created_at)}${a.pending ? ' · <span class="pend-tag">⏳ 전송 대기</span>' : ''}</small></span>
      <button class="icon-btn att-del" data-del="${a.id}" aria-label="첨부 삭제"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>`).join('');
  applyReadonly();
}

$('#atts').onclick = async (e) => {
  const del = e.target.closest('[data-del]');
  const aid = del ? del.dataset.del : (e.target.closest('.att') || {}).dataset?.id;
  const att = S.cur.attachments.find((a) => String(a.id) === String(aid));
  if (!att) return;
  if (del && att.pending) { // 아직 PC에 안 보낸 첨부: 휴대폰에서만 지움
    if (!(await confirmBox('첨부 취소', `'${att.filename}' 파일을 보내지 않고 지울까요?`, '지우기', true))) return;
    const key = String(S.cur.id), p = await pendGet(key);
    if (p) {
      p.files = (p.files || []).filter((f) => f.fid !== att.id);
      if (!p.files.length && !p.fields) await pendDel(key); else await pendPut(p);
    }
    S.cur.attachments = S.cur.attachments.filter((a) => a !== att);
    await refreshLocal(); renderAtts();
    return;
  }
  if (del) {
    if (!(await confirmBox('첨부파일 삭제', `'${att.filename}' 파일을 삭제할까요?\n삭제하면 되돌릴 수 없습니다.`, '삭제', true))) return;
    try {
      const m = await api(`/api/files/${att.id}`, { method: 'DELETE' });
      uncacheFiles([att]);
      S.cur.attachments = m.attachments; S.cur.version = m.version; S.cur.updated_at = m.updated_at;
      upsert(m); renderAtts(); renderMeta(); renderList();
    } catch (err) { toast(err.message); }
    return;
  }
  openViewer(att);
};

async function addFiles(files) {
  if (!files.length || !S.cur) return;
  await flushSave();
  if (!S.online || isTemp(S.cur.id) || S.pendingKeys.has(String(S.cur.id))) return addFilesOffline(files);
  if (!S.cur.id) { await save(true); if (!S.cur || !S.cur.id) return toast('메모를 먼저 저장하지 못했습니다'); }
  const c = S.cur;
  const fd = new FormData();
  for (const f of files) fd.append('file', f, f.name || `사진_${Date.now()}.jpg`);
  const total = [...files].reduce((s, f) => s + f.size, 0);
  const st = document.createElement('p');
  st.className = 'uploading';
  $('#atts').after(st);
  const label = `${files.length}개 파일 (${fmtSize(total)})`;
  st.textContent = `⏫ 올리는 중… ${label}`;
  try {
    const before = c.attachments.length;
    const m = await upload(`/api/memos/${c.id}/files`, fd, (p) => (st.textContent = `⏫ 올리는 중… ${Math.round(p * 100)}% · ${label}`));
    if (m.attachments.length <= before) throw new ApiError(400, { error: 'PC에 파일이 저장되지 않았습니다' });
    if (S.cur === c) {
      c.attachments = m.attachments; c.version = m.version; c.updated_at = m.updated_at;
      renderAtts(); renderMeta();
      if (c.offline) cacheFiles(m.attachments);
    }
    upsert(m); renderList();
    const orig = [...files].reduce((s, f) => s + (f.origSize || f.size), 0);
    toast(orig > total ? `첨부했습니다 (사진 ${fmtSize(orig)} → ${fmtSize(total)})` : '첨부했습니다', 3000);
  } catch (e) { toast(`첨부 실패: ${e.message} [${[...files].map((f) => `${f.name} ${fmtSize(f.size)}`).join(', ')}]`, 6000); }
  finally { st.remove(); }
}
/* 사진 자동 줄이기: 긴 변 2000px, JPEG 82% (메뉴에서 끌 수 있음) */
const PHOTO_MAX = 2000, PHOTO_Q = 0.82, PHOTO_MIN_SIZE = 600 * 1024;
const photoResizeOn = () => localStorage.getItem('photoResize') !== 'off';
async function shrinkImage(file) {
  if (!photoResizeOn() || !/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < PHOTO_MIN_SIZE) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); // 사진 회전 정보 반영
    const scale = Math.min(1, PHOTO_MAX / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', PHOTO_Q));
    cv.width = cv.height = 0;
    if (!blob || blob.size >= file.size) return file;
    const out = new File([blob], file.name.replace(/\.(png|webp|jpe?g)$/i, '') + '.jpg', { type: 'image/jpeg' });
    out.origSize = file.size;
    return out;
  } catch (err) { // 줄이기에 실패하면 원본 그대로
    toast(`사진 줄이기 실패(${err && err.message || err}) - 원본으로 올립니다`, 5000);
    file.shrinkError = String(err && err.message || err);
    return file;
  }
}

// 안드로이드는 고른 파일을 '나중에 읽는 연결'로 넘기므로, 고르는 즉시 메모리로 읽어 둔 뒤 업로드
async function pickedFiles(input) {
  const list = [...input.files];
  const out = [];
  for (const f of list) {
    try {
      const buf = await f.arrayBuffer();
      if (!buf.byteLength) { toast(`'${f.name}' 파일을 휴대폰에서 읽지 못했습니다 (0바이트)`, 4000); continue; }
      let file = new File([buf], f.name || `사진_${Date.now()}.jpg`, { type: f.type || 'application/octet-stream' });
      if (file.type.startsWith('image/') && photoResizeOn() && file.size >= PHOTO_MIN_SIZE) {
        toast('사진 크기를 줄이는 중…', 8000);
        file = await shrinkImage(file);
      }
      out.push(file);
    } catch (err) {
      toast(`'${f.name}' 파일을 읽지 못했습니다: ${err.message}`, 4500);
    }
  }
  input.value = '';
  return out;
}
$('#fileIn').onchange = async (e) => addFiles(await pickedFiles(e.target));
$('#camIn').onchange = async (e) => addFiles(await pickedFiles(e.target));

/* 오프라인 보관: 휴대폰 캐시에 첨부파일 저장 */
async function cacheFiles(atts) {
  if (!('caches' in window)) return;
  const cache = await caches.open('memo-files');
  for (const a of atts.filter((x) => !x.pending)) {
    try {
      if (await cache.match(a.url)) continue;
      const r = await fetch(a.url, { credentials: 'same-origin' });
      if (r.ok && !r.headers.get('X-From-Cache')) await cache.put(a.url, r);
    } catch (_) { return; }
  }
}
async function uncacheFiles(atts) {
  if (!('caches' in window)) return;
  const cache = await caches.open('memo-files');
  for (const a of atts.filter((x) => !x.pending)) await cache.delete(a.url);
}
let offlineBusy = false;
async function cacheOfflineFiles() {
  if (offlineBusy || !S.online) return;
  offlineBusy = true;
  try { for (const m of S.memos) if (m.offline) await cacheFiles(m.attachments); }
  finally { offlineBusy = false; }
}

/* ------------------------------------------------------------ 첨부 보기 (PDF·사진) */
let viewer = { zoom: 1, att: null, pdf: null, obs: null, token: 0 };

async function openViewer(att) {
  history.pushState({ ed: 1, v: 1 }, '');
  viewer.att = att; viewer.zoom = 1; viewer.token++;
  $('#viewer').hidden = false;
  $('#vName').textContent = att.filename;
  const dl = $('#vDown'); dl.href = att.url; dl.download = att.filename;
  const body = $('#vBody');
  body.innerHTML = '<p class="viewer-msg">불러오는 중…</p>';
  const isImg = att.mime.startsWith('image/'), isPdf = att.mime === 'application/pdf', isAud = att.mime.startsWith('audio/');
  $('#vIn').hidden = $('#vOut').hidden = !(isImg || isPdf);
  if (isImg) {
    body.innerHTML = `<img class="full" src="${att.url}" alt="">`;
    fitImage();
  } else if (isPdf) {
    renderPdf(att);
  } else if (isAud) {
    playAudio(att);
  } else {
    body.innerHTML = `<p class="viewer-msg">이 파일은 미리보기를 지원하지 않습니다.<br>오른쪽 위 ⬇ 버튼으로 내려받아 여세요.</p>`;
  }
}

async function playAudio(att) {
  const token = viewer.token;
  try {
    // 휴대폰 보관(오프라인) 파일도 재생되도록 파일 전체를 받아서 재생
    const res = await fetch(att.url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('파일을 불러오지 못했습니다');
    const url = URL.createObjectURL(await res.blob());
    if (token !== viewer.token) return URL.revokeObjectURL(url);
    viewer.objUrl = url;
    $('#vBody').innerHTML = `<audio controls autoplay src="${url}"></audio><p class="viewer-msg">${esc(att.filename)} · ${fmtSize(att.size)}</p>`;
  } catch (e) {
    if (token === viewer.token) $('#vBody').innerHTML = `<p class="viewer-msg">재생할 수 없습니다: ${esc(e.message)}</p>`;
  }
}

function fitImage() {
  const img = $('#vBody img.full');
  if (!img) return;
  const w = $('#vBody').clientWidth;
  img.style.width = Math.round(w * viewer.zoom) + 'px';
}

async function renderPdf(att) {
  const token = viewer.token;
  const body = $('#vBody');
  try {
    const pdfjs = await import(PDFJS + 'pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
    const res = await fetch(att.url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(res.status === 401 ? '로그인이 필요합니다' : '파일을 불러오지 못했습니다');
    const data = new Uint8Array(await res.arrayBuffer());
    const pdf = await pdfjs.getDocument({
      data, cMapUrl: PDFJS + 'cmaps/', cMapPacked: true, standardFontDataUrl: PDFJS + 'standard_fonts/',
    }).promise;
    if (token !== viewer.token) return pdf.destroy();
    viewer.pdf = pdf;
    $('#vName').textContent = `${att.filename} (${pdf.numPages}쪽)`;
    await layoutPdf();
  } catch (e) {
    if (token === viewer.token) body.innerHTML = `<p class="viewer-msg">PDF를 열 수 없습니다: ${esc(e.message)}<br>⬇ 버튼으로 내려받아 여세요.</p>`;
  }
}

async function layoutPdf() {
  const pdf = viewer.pdf, body = $('#vBody'), token = viewer.token;
  if (!pdf) return;
  if (viewer.obs) viewer.obs.disconnect();
  const first = await pdf.getPage(1);
  const base = first.getViewport({ scale: 1 });
  const cssW = Math.round((body.clientWidth - 16) * viewer.zoom);
  body.innerHTML = '';
  const canvases = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const cv = document.createElement('canvas');
    cv.className = 'page'; cv.dataset.page = i;
    cv.style.width = cssW + 'px';
    cv.style.height = Math.round(cssW * base.height / base.width) + 'px';
    body.append(cv); canvases.push(cv);
  }
  viewer.obs = new IntersectionObserver((ents) => {
    for (const en of ents) if (en.isIntersecting && !en.target.dataset.done) {
      en.target.dataset.done = '1';
      drawPage(en.target, cssW, token);
    }
  }, { root: body, rootMargin: '600px 0px' });
  canvases.forEach((c) => viewer.obs.observe(c));
}

async function drawPage(cv, cssW, token) {
  try {
    const page = await viewer.pdf.getPage(+cv.dataset.page);
    if (token !== viewer.token) return;
    const v1 = page.getViewport({ scale: 1 });
    const scale = cssW / v1.width;
    let dpr = window.devicePixelRatio || 1;
    const maxPx = 12e6; // 메모리 보호
    const area = (cssW * dpr) * (cssW * v1.height / v1.width * dpr);
    if (area > maxPx) dpr *= Math.sqrt(maxPx / area);
    const vp = page.getViewport({ scale: scale * dpr });
    cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
    cv.style.height = Math.round(cssW * v1.height / v1.width) + 'px';
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
  } catch (_) {}
}

function zoomBy(f) {
  const body = $('#vBody');
  const ratio = body.scrollTop / Math.max(1, body.scrollHeight);
  viewer.zoom = Math.min(4, Math.max(0.5, viewer.zoom * f));
  if (viewer.pdf) layoutPdf().then(() => (body.scrollTop = ratio * body.scrollHeight));
  else fitImage();
}
$('#vIn').onclick = () => zoomBy(1.25);
$('#vOut').onclick = () => zoomBy(0.8);
$('#vClose').onclick = () => history.back();
$('#vShare').onclick = async () => {
  const a = viewer.att;
  try {
    const blob = await (await fetch(a.url, { credentials: 'same-origin' })).blob();
    const file = new File([blob], a.filename, { type: a.mime });
    if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: a.filename });
    else toast('이 브라우저는 파일 공유를 지원하지 않습니다 (HTTPS 주소로 접속하면 가능)', 3500);
  } catch (e) { if (e.name !== 'AbortError') toast('공유 실패: ' + e.message); }
};

function closeViewer() {
  viewer.token++;
  if (viewer.obs) viewer.obs.disconnect();
  if (viewer.pdf) { viewer.pdf.destroy(); viewer.pdf = null; }
  if (viewer.objUrl) { URL.revokeObjectURL(viewer.objUrl); viewer.objUrl = null; }
  $('#vBody').innerHTML = '';
  $('#viewer').hidden = true;
}
window.addEventListener('resize', () => {
  autoGrow();
  if ($('#viewer').hidden) return;
  if (viewer.pdf) layoutPdf(); else fitImage();
});

/* ------------------------------------------------------------ 음성 입력 (받아쓰기) */
const Voice = { mode: null, rec: null, active: false, finalText: '', interim: '', pos: 0, timer: null, start: 0,
  media: null, chunks: [], stream: null };

function voicePanel(mode) {
  Voice.mode = mode;
  $('#voice').hidden = false;
  $('#voice').classList.remove('idle');
  $('#voiceText').innerHTML = '';
  $('#voiceTime').textContent = '';
  $('#voiceTitle').textContent = mode === 'dict' ? '말씀하세요…' : '녹음 중';
  $('#voiceDone').textContent = mode === 'dict' ? '완료 (메모에 넣기)' : '중지하고 첨부';
  $('#voiceHint').textContent = mode === 'dict'
    ? '말을 멈추면 자동으로 이어서 듣습니다. 끝나면 [완료]를 누르세요.'
    : '녹음 파일은 내 PC에만 저장됩니다. 화면을 끄면 녹음이 멈출 수 있습니다.';
  Voice.start = Date.now();
  clearInterval(Voice.timer);
  Voice.timer = setInterval(() => {
    const t = Math.floor((Date.now() - Voice.start) / 1000);
    $('#voiceTime').textContent = `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  }, 500);
}
function voiceClose() {
  clearInterval(Voice.timer);
  $('#voice').hidden = true;
  Voice.mode = null;
}
function renderDict() {
  $('#voiceText').innerHTML = esc(Voice.finalText) + (Voice.interim ? `<span class="interim">${esc(Voice.interim)}</span>` : '');
  $('#voiceText').scrollTop = 1e6;
}

function startDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return toast('이 브라우저는 음성 입력을 지원하지 않습니다. 키보드의 🎤 마이크 버튼을 사용하세요', 4000);
  if (!S.cur || !S.online) return;
  Voice.pos = document.activeElement === edContent ? edContent.selectionStart : edContent.value.length;
  Voice.finalText = ''; Voice.interim = ''; Voice.active = true;
  voicePanel('dict');
  const rec = new SR();
  rec.lang = 'ko-KR';
  rec.interimResults = true;
  rec.continuous = false; // 안드로이드에서 중복 입력 방지: 한 문장씩 듣고 자동 재시작
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) Voice.finalText += (Voice.finalText && !/\s$/.test(Voice.finalText) ? ' ' : '') + r[0].transcript.trim();
      else interim += r[0].transcript;
    }
    Voice.interim = interim;
    renderDict();
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      Voice.active = false;
      toast('마이크 권한이 필요합니다. 크롬 주소창 왼쪽 아이콘 → 권한 → 마이크 허용', 4500);
      voiceClose();
    } else if (e.error === 'network') {
      Voice.active = false;
      $('#voiceTitle').textContent = '인터넷 연결이 필요합니다';
      $('#voice').classList.add('idle');
    }
  };
  rec.onend = () => {
    if (Voice.interim) { Voice.finalText += (Voice.finalText ? ' ' : '') + Voice.interim.trim(); Voice.interim = ''; renderDict(); }
    if (Voice.active) { try { rec.start(); } catch (_) {} }
  };
  Voice.rec = rec;
  try { rec.start(); } catch (e) { toast('음성 입력을 시작하지 못했습니다'); voiceClose(); }
}

function finishDictation(insert) {
  Voice.active = false;
  try { Voice.rec && Voice.rec.stop(); } catch (_) {}
  const text = (Voice.finalText + (Voice.interim ? ' ' + Voice.interim : '')).trim();
  voiceClose();
  if (!insert || !text || !S.cur) return;
  const v = edContent.value, p = Math.min(Voice.pos, v.length);
  const before = v.slice(0, p), after = v.slice(p);
  const sepB = before && !/\s$/.test(before) ? (before.endsWith('\n') ? '' : '\n') : '';
  const sepA = after && !/^\s/.test(after) ? ' ' : '';
  edContent.value = before + sepB + text + sepA + after;
  S.cur.content = edContent.value;
  const caret = (before + sepB + text).length;
  autoGrow(); markDirty();
  edContent.setSelectionRange(caret, caret);
  toast('음성 내용을 넣었습니다');
}

/* ------------------------------------------------------------ 녹음 첨부 */
async function startRecording() {
  if (!S.cur || !S.online) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) return toast('이 브라우저는 녹음을 지원하지 않습니다 (HTTPS 주소로 접속하세요)', 4000);
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { return toast('마이크 권한이 필요합니다. 크롬 주소창 왼쪽 아이콘 → 권한 → 마이크 허용', 4500); }
  const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const media = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  Voice.stream = stream; Voice.media = media; Voice.chunks = []; Voice.keep = false;
  media.ondataavailable = (e) => e.data && e.data.size && Voice.chunks.push(e.data);
  media.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    if (!Voice.keep) return;
    if (!Voice.chunks.length) return toast('녹음된 내용이 없습니다. 마이크를 확인하세요', 3500);
    const mt = (media.mimeType || type || 'audio/webm').split(';')[0];
    const ext = mt.includes('mp4') ? 'm4a' : mt.includes('ogg') ? 'ogg' : 'webm';
    const d = new Date();
    const name = `녹음_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
    addFiles([new File(Voice.chunks, name, { type: mt })]);
  };
  media.start(1000);
  voicePanel('rec');
  $('#voiceText').textContent = '🎙️ 녹음하고 있습니다…';
}

function finishRecording(keep) {
  Voice.keep = keep;
  try { if (Voice.media && Voice.media.state !== 'inactive') Voice.media.stop(); } catch (_) {}
  voiceClose();
}

$('#dictBtn').onclick = startDictation;
$('#recBtn').onclick = startRecording;
$('#voiceDone').onclick = () => (Voice.mode === 'dict' ? finishDictation(true) : finishRecording(true));
$('#voiceCancel').onclick = async () => {
  if (Voice.mode === 'rec' && (Date.now() - Voice.start) > 5000 &&
      !(await confirmBox('녹음 취소', '녹음한 내용을 버릴까요?', '버리기', true))) return;
  Voice.mode === 'dict' ? finishDictation(false) : finishRecording(false);
};

/* ------------------------------------------------------------ 복사·공유·TXT·삭제 */
const memoText = () => [S.cur.title, S.cur.content].filter(Boolean).join('\n\n');

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch (_) {}
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) {}
  ta.remove();
  return ok;
}

$('#copyBtn').onclick = async () => toast((await copyText(memoText())) ? '복사했습니다' : '복사하지 못했습니다');
$('#shareBtn').onclick = async () => {
  const text = memoText();
  if (navigator.share) {
    try { await navigator.share({ title: S.cur.title || '메모', text }); } catch (e) { if (e.name !== 'AbortError') toast('공유 실패'); }
  } else {
    const ok = await copyText(text);
    toast(ok ? '공유 기능이 없어 복사했습니다. 카톡에 붙여넣기 하세요' : '공유를 지원하지 않습니다', 3500);
  }
};
$('#txtBtn').onclick = () => {
  const name = (S.cur.title || '메모').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) + '.txt';
  const body = memoText() + (S.cur.updated_at ? `\n\n(최종 수정 ${fmtDate(S.cur.updated_at, true)})` : '');
  const url = URL.createObjectURL(new Blob(['﻿' + body.replace(/\r?\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
$('#delBtn').onclick = async () => {
  const c = S.cur;
  if (!c.id) { S.dirty = false; return closeEditor(true); }
  if (isTemp(c.id)) { // PC에 아직 안 보낸 메모
    if (!(await confirmBox('메모 삭제', '아직 PC에 보내지 않은 메모입니다. 삭제하면 되돌릴 수 없습니다.', '삭제', true))) return;
    clearTimeout(saveTimer); S.dirty = false;
    await pendDel(String(c.id));
    S.memos = S.memos.filter((m) => m.id !== c.id);
    if (history.state && history.state.ed) history.back();
    closeEditor(true); await refreshLocal();
    return toast('삭제했습니다');
  }
  if (!S.online) return toast('PC와 연결된 뒤 삭제할 수 있습니다');
  if (!(await confirmBox('메모 삭제', `'${c.title || '제목 없음'}' 메모를 휴지통으로 옮길까요?\n휴지통에서 30일 동안 복원할 수 있습니다.`, '삭제', true))) return;
  try {
    clearTimeout(saveTimer); S.dirty = false;
    await api(`/api/memos/${c.id}`, { method: 'DELETE' });
    await pendDel(String(c.id)).catch(() => {});
    S.memos = S.memos.filter((m) => m.id !== c.id);
    uncacheFiles(c.attachments);
    if (history.state && history.state.ed) history.back();
    closeEditor(true);
    toast('휴지통으로 옮겼습니다');
  } catch (e) { toast(e.message); }
};

/* ------------------------------------------------------------ 암호화 */
async function encryptionDialog() {
  if (S.encrypted) {
    return dialog({ title: '🔒 데이터 암호화: 켜짐', body:
      'PC에 저장된 메모 내용·첨부파일·백업이 암호화되어 있습니다.\n\n'
      + '• PC를 다시 켜면 잠긴 상태로 시작합니다. 휴대폰이나 PC에서 비밀번호를 한 번 입력하면 풀립니다.\n'
      + '• 비밀번호를 잊으면 로그인 화면의 [비밀번호를 잊었어요]에서 복구 코드로 다시 정할 수 있습니다.\n'
      + '• 휴대폰에 보관(⬇)한 메모는 휴대폰 화면 잠금으로 보호하세요.',
      buttons: [{ label: '닫기', value: true, cls: 'primary' }] });
  }
  const w = document.createElement('div');
  w.style.display = 'grid'; w.style.gap = '8px';
  w.innerHTML = `<p>PC에 저장된 <b>메모 제목·내용, 첨부파일(사진·PDF·녹음), 백업</b>을 암호화합니다.
PC나 백업 파일이 유출돼도 비밀번호 없이는 볼 수 없습니다.

⚠ 알아 두세요
• PC를 다시 켜면 <b>잠긴 상태</b>로 시작 → 비밀번호를 한 번 입력하면 풀립니다
• 비밀번호는 <b>6자 이상</b> 필요 (숫자+문자를 섞으면 더 안전)
• 켜면 끌 수 없고, 예전(암호화 안 된) 백업 파일은 지워집니다
• 다음 화면의 <b>복구 코드</b>를 꼭 적어 두세요. 비밀번호와 복구 코드를 모두 잊으면 메모를 열 수 없습니다</p>
    <input type="password" id="e0" placeholder="현재 비밀번호" required>
    <input type="password" id="e1" placeholder="새 비밀번호 (현재 것이 6자 미만이면 필수)">
    <input type="password" id="e2" placeholder="새 비밀번호 확인">`;
  w.querySelector('p').style.whiteSpace = 'pre-line';
  const ok = await dialog({ title: '🔒 데이터 암호화 켜기', body: w, buttons: [{ label: '취소', value: false }, { label: '암호화 켜기', value: true, cls: 'primary', submit: true }] });
  if (!ok) return;
  const [pin, n1, n2] = ['#e0', '#e1', '#e2'].map((x) => w.querySelector(x).value);
  if (n1 !== n2) return toast('새 비밀번호 확인이 일치하지 않습니다', 3500);
  await flushSave();
  toast('암호화하는 중입니다… (첨부파일이 많으면 1~2분)', 120000);
  try {
    const d = await api('/api/encryption', { method: 'POST', json: { pin, new_pin: n1 } });
    S.encrypted = true;
    toast('암호화를 켰습니다', 2500);
    await showRecoveryCode(d.recovery_code);
    await loadMemos();
  } catch (e) {
    toast(e.message, 5000);
  }
}

async function showRecoveryCode(code) {
  const w = document.createElement('div');
  w.style.display = 'grid'; w.style.gap = '10px';
  w.innerHTML = `<p>비밀번호를 잊었을 때 이 코드로 다시 정할 수 있습니다.
<b>종이에 적어 안전한 곳에 보관</b>하세요. 이 화면은 다시 볼 수 없습니다.</p>
    <div class="rcode">${esc(code)}</div>
    <button type="button" class="btn" id="rcCopy">코드 복사</button>
    <label class="check" style="justify-content:flex-start"><input type="checkbox" id="rcOk"> 복구 코드를 적어 두었습니다</label>`;
  w.querySelector('p').style.whiteSpace = 'pre-line';
  w.querySelector('#rcCopy').onclick = async () => toast((await copyText(code)) ? '복사했습니다. 메모장이 아닌 안전한 곳에 붙여 두세요' : '복사하지 못했습니다');
  for (;;) {
    await dialog({ title: '🔑 복구 코드', body: w, buttons: [{ label: '확인', value: true, cls: 'primary' }] });
    if (w.querySelector('#rcOk').checked) return;
    toast('복구 코드를 적어 두고 체크해 주세요', 3000);
  }
}

$('#forgotBtn').onclick = async () => {
  const w = document.createElement('div');
  w.style.display = 'grid'; w.style.gap = '8px';
  w.innerHTML = `<p>암호화를 켤 때 받은 복구 코드를 입력하고 새 비밀번호를 정하세요.</p>
    <input type="text" id="r0" placeholder="복구 코드 (예: ABCD-EFGH-...)" autocapitalize="characters" required>
    <input type="password" id="r1" placeholder="새 비밀번호 (6자 이상)" required minlength="6">
    <input type="password" id="r2" placeholder="새 비밀번호 확인" required>`;
  const ok = await dialog({ title: '비밀번호 다시 정하기', body: w, buttons: [{ label: '취소', value: false }, { label: '확인', value: true, cls: 'primary', submit: true }] });
  if (!ok) return;
  const [code, n1, n2] = ['#r0', '#r1', '#r2'].map((x) => w.querySelector(x).value);
  if (n1 !== n2) return ($('#loginErr').textContent = '새 비밀번호 확인이 일치하지 않습니다');
  try {
    await api('/api/recover', { method: 'POST', json: { code, new_pin: n1 } });
    toast('비밀번호를 새로 정했습니다');
    await enterApp();
  } catch (e) { $('#loginErr').textContent = e.message; }
};

/* ------------------------------------------------------------ 휴지통 */
async function openTrash() {
  await flushSave();
  if (S.cur) closeEditor(true);
  try {
    S.trashMemos = (await api('/api/trash')).memos;
    S.trash = true;
    $('#trashBar').hidden = false; $('#cats').hidden = true; $('#fab').hidden = true;
    renderList();
  } catch (e) { toast(e.message); }
}
function leaveTrash() {
  S.trash = false;
  $('#trashBar').hidden = true; $('#cats').hidden = false; $('#fab').hidden = false;
  renderList();
}
async function restoreMemo(id) {
  try {
    await api(`/api/memos/${id}/restore`, { method: 'POST' });
    S.trashMemos = S.trashMemos.filter((m) => m.id !== id);
    await loadMemos(); renderList(); toast('복원했습니다');
  } catch (e) { toast(e.message); }
}
async function purgeMemo(id) {
  if (!(await confirmBox('영구 삭제', '이 메모와 첨부파일을 완전히 삭제합니다.\n되돌릴 수 없습니다.', '영구 삭제', true))) return;
  try {
    await api(`/api/memos/${id}?permanent=1`, { method: 'DELETE' });
    S.trashMemos = S.trashMemos.filter((m) => m.id !== id); renderList();
  } catch (e) { toast(e.message); }
}
$('#leaveTrash').onclick = leaveTrash;
$('#emptyTrash').onclick = async () => {
  if (!S.trashMemos.length) return;
  if (!(await confirmBox('휴지통 비우기', `휴지통의 메모 ${S.trashMemos.length}개를 완전히 삭제합니다.\n되돌릴 수 없습니다.`, '모두 삭제', true))) return;
  try { await api('/api/trash', { method: 'DELETE' }); S.trashMemos = []; renderList(); } catch (e) { toast(e.message); }
};

/* ------------------------------------------------------------ 메뉴 */
$('#menuBtn').onclick = () => {
  $('[data-act="encrypt"]').textContent = `🔒 데이터 암호화: ${S.encrypted ? '켜짐' : '꺼짐'}`;
  $('[data-act="refresh"]').textContent = `🔄 새로고침 (앱 버전 ${APP_VER})`;
  $('[data-act="photo"]').textContent = `📷 사진 자동 줄이기: ${photoResizeOn() ? '켬 (약 1MB)' : '끔 (원본)'}`;
  document.querySelectorAll('.sheet-item').forEach((b) => {
    const needNet = ['cats', 'trash', 'backup', 'restore', 'pin', 'logout', 'connect', 'encrypt'].includes(b.dataset.act);
    b.disabled = needNet && !S.online;
  });
  $('#sheet').hidden = false;
};
$('#sheet').onclick = async (e) => {
  if (e.target === $('#sheet')) return ($('#sheet').hidden = true);
  const b = e.target.closest('.sheet-item');
  if (!b) return;
  $('#sheet').hidden = true;
  const act = b.dataset.act;
  if (act === 'theme') toggleTheme();
  else if (act === 'encrypt') encryptionDialog();
  else if (act === 'photo') {
    localStorage.setItem('photoResize', photoResizeOn() ? 'off' : 'on');
    toast(photoResizeOn() ? '사진을 자동으로 줄여서 올립니다' : '사진을 원본 그대로 올립니다', 3000);
  }
  else if (act === 'cats') manageCats();
  else if (act === 'trash') openTrash();
  else if (act === 'backup') { await flushSave(); location.href = '/api/backup'; toast('백업 파일을 만드는 중입니다…', 3000); }
  else if (act === 'restore') $('#restoreIn').click();
  else if (act === 'connect') showConnect();
  else if (act === 'pin') changePin();
  else if (act === 'refresh') location.reload();
  else if (act === 'logout') logout();
};

function toggleTheme() {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const t = dark ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
}

async function manageCats() {
  const wrap = document.createElement('div');
  const draw = () => {
    wrap.innerHTML = S.cats.map((c) => `<div class="cat-row"><span>${esc(c)}</span>
      <button type="button" class="btn small" data-ren="${esc(c)}">이름 변경</button>
      <button type="button" class="btn small danger" data-rm="${esc(c)}">삭제</button></div>`).join('')
      + '<div class="cat-row"><input type="text" id="newCat" placeholder="새 카테고리 이름" maxlength="30"><button type="button" class="btn small primary" id="addCat">추가</button></div>';
  };
  draw();
  wrap.onclick = async (e) => {
    const t = e.target;
    try {
      if (t.id === 'addCat') {
        const name = wrap.querySelector('#newCat').value.trim();
        if (!name) return;
        await api('/api/categories', { method: 'POST', json: { name } });
      } else if (t.dataset.ren) {
        const n = prompt('새 이름', t.dataset.ren);
        if (!n || n.trim() === t.dataset.ren) return;
        await api('/api/categories', { method: 'PUT', json: { old: t.dataset.ren, new: n.trim() } });
      } else if (t.dataset.rm) {
        if (!confirm(`'${t.dataset.rm}' 카테고리를 삭제할까요?\n들어 있던 메모는 '미분류'로 옮겨집니다.`)) return;
        await api('/api/categories?name=' + encodeURIComponent(t.dataset.rm), { method: 'DELETE' });
        if (S.cat === t.dataset.rm) S.cat = '__all';
      } else return;
      await loadMemos(); draw();
    } catch (err) { toast(err.message); }
  };
  wrap.onkeydown = (e) => { if (e.key === 'Enter' && e.target.id === 'newCat') { e.preventDefault(); wrap.querySelector('#addCat').click(); } };
  await dialog({ title: '카테고리 관리', body: wrap, buttons: [{ label: '닫기', value: true, cls: 'primary' }] });
}

async function showConnect() {
  try {
    const a = await api('/api/addresses');
    const w = document.createElement('div');
    w.style.display = 'grid'; w.style.gap = '10px';
    const ts = a.tailscale;
    w.innerHTML = `<div class="qr">${a.qr}</div>
      <p>휴대폰 카메라로 QR을 찍거나 아래 주소를 크롬에 입력하세요.</p>
      <div class="addr">${esc(a.best)}</div>
      ${ts.https ? '<p>✅ Tailscale HTTPS 사용 중 – 집 밖(LTE)에서도 접속됩니다.</p>'
        : ts.running ? '<p>⚠ Tailscale은 연결됐지만 HTTPS가 설정되지 않았습니다. PC에서 3_Tailscale_HTTPS설정.bat을 실행하세요.</p>'
        : '<p>⚠ Tailscale이 연결되지 않아 같은 Wi-Fi에서만 접속됩니다.</p>'}
      ${a.lan.length ? `<p>같은 Wi-Fi: ${a.lan.map(esc).join(', ')}</p>` : ''}`;
    await dialog({ title: '휴대폰 연결', body: w, buttons: [{ label: '닫기', value: true, cls: 'primary' }] });
  } catch (e) { toast(e.message); }
}

async function changePin() {
  const w = document.createElement('div');
  w.style.display = 'grid'; w.style.gap = '8px';
  w.innerHTML = `<input type="password" id="p0" placeholder="현재 비밀번호" required>
    <input type="password" id="p1" placeholder="새 비밀번호 (${S.encrypted ? '6' : '4'}자 이상)" required minlength="${S.encrypted ? 6 : 4}">
    <input type="password" id="p2" placeholder="새 비밀번호 확인" required>
    <p>변경하면 다른 기기는 다시 로그인해야 합니다.</p>`;
  const ok = await dialog({ title: '비밀번호 변경', body: w, buttons: [{ label: '취소', value: false }, { label: '변경', value: true, cls: 'primary', submit: true }] });
  if (!ok) return;
  const [p0, p1, p2] = ['#p0', '#p1', '#p2'].map((s) => w.querySelector(s).value);
  if (p1 !== p2) return toast('새 비밀번호 확인이 일치하지 않습니다');
  try { await api('/api/pin', { method: 'POST', json: { old: p0, new: p1 } }); toast('비밀번호를 변경했습니다'); }
  catch (e) { toast(e.message); }
}

async function logout() {
  const n = S.pendingKeys.size;
  if (!(await confirmBox('로그아웃', (n ? `⚠ 아직 PC에 보내지 않은 메모 ${n}개가 함께 지워집니다.\n` : '') + '로그아웃하면 이 기기에 보관된 메모 사본도 지워집니다.', '로그아웃', true))) return;
  await flushSave();
  try { await api('/api/logout', { method: 'POST' }); } catch (_) {}
  if ('caches' in window) { await caches.delete('memo-data'); await caches.delete('memo-files'); }
  await pendClear().catch(() => {});
  S.pendingKeys = new Set(); updatePendBadge(0);
  S.memos = []; S.cur = null;
  $('#editor').hidden = true;
  showLogin();
}

$('#restoreIn').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (!(await confirmBox('백업에서 복원', `'${f.name}' 파일로 모든 메모를 되돌립니다.\n현재 메모는 복원 직전에 PC에 자동 백업됩니다.`, '복원', true))) return;
  await flushSave();
  const fd = new FormData(); fd.append('file', f);
  toast('복원 중…', 10000);
  try {
    const d = await upload('/api/restore', fd);
    if (S.cur) closeEditor(true);
    if (d.relogin) {
      S.loggedIn = false;
      showLogin(`복원했습니다 (메모 ${d.count}개). 백업 당시 비밀번호로 로그인하세요`);
      return;
    }
    await loadMemos();
    toast(d.enc_off ? `복원했습니다 (메모 ${d.count}개). 암호화되지 않은 백업이라 암호화가 꺼졌습니다. 메뉴에서 다시 켜세요`
      : `복원했습니다 (메모 ${d.count}개)`, d.enc_off ? 7000 : 2500);
  } catch (err) { toast('복원 실패: ' + err.message, 4000); }
};

/* ------------------------------------------------------------ 동기화 */
async function poll() {
  if (!S.loggedIn || document.hidden) return;
  try {
    const d = await api('/api/rev');
    if (d.rev !== S.rev && !S.saving) await loadMemos();
    if (S.pendingKeys.size) syncPending();
    if (S.dirty && !S.saving) scheduleSave(100);
  } catch (_) {}
}
setInterval(poll, 10000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(saveTimer); if (S.dirty) save(); }
  else poll();
});
window.addEventListener('online', poll);
window.addEventListener('beforeunload', (e) => {
  if (S.dirty || S.saving) { save(); e.preventDefault(); e.returnValue = ''; }
});

/* 단축키: Ctrl+S 즉시 저장, Ctrl+N 새 메모 (PC) */
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); flushSave(); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'm' && !$('#app').hidden) { e.preventDefault(); $('#fab').click(); }
});

/* ------------------------------------------------------------ 시작 */
async function start() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').then((reg) => reg.update()).catch(() => {});
    // 새 버전이 설치되면 한 번 자동 새로고침 (작성 중이면 다음에)
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      if (S.dirty || S.saving || !$('#voice').hidden) return toast('새 버전이 준비됐습니다. 앱을 다시 열면 적용됩니다', 4000);
      reloaded = true;
      location.reload();
    });
  }
  try {
    const st = await api('/api/status');
    if (st.logged_in && !st.locked) return await enterApp();
  } catch (_) {}
  showLogin(S.online ? '' : 'PC에 연결할 수 없습니다. PC에서 메모장이 실행 중인지 확인하세요');
}
start();

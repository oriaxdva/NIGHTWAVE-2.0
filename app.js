'use strict';

/* ===== утилиты ===== */
const $ = id => document.getElementById(id);
const fmt = s => { s = Math.max(0, s | 0); return (s / 60 | 0) + ':' + String(s % 60).padStart(2, '0'); };
const esc = s => String(s).replace(/</g, '&lt;');
const store = {
  get(k, d){ try{ const v = localStorage.getItem('nw_' + k); return v === null ? d : JSON.parse(v); } catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem('nw_' + k, JSON.stringify(v)); } catch(e){} }
};

async function api(path, opts = {}){
  const r = await fetch(path, opts);
  if (r.status === 401){ showAuth(); throw new Error('СЕССИЯ ИСТЕКЛА'); }
  if (!r.ok){
    let m = 'ERROR ' + r.status;
    try{ m = (await r.json()).detail || m; }catch(e){}
    throw new Error(m);
  }
  return r.json();
}
const post = (path, body) => api(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

/* ===== эквалайзер ===== */
const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LABELS = ['32', '64', '125', '250', '500', '1K', '2K', '4K', '8K', '16K'];
const PRESETS = {
  'FLAT':       [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'BASS DRIVE': [9, 7, 5, 2, 0, -1, 0, 1, 2, 3],
  'NEON CITY':  [7, 5, 2, -2, -4, -2, 2, 5, 7, 8],
  'VOCAL':      [-3, -2, 0, 4, 6, 5, 2, 0, -2, -3],
  'NIGHT':      [-5, -3, -1, 1, 2, 1, 0, -1, -3, -5]
};

const audio = new Audio();
let user = null, myTracks = [], sharedTracks = [], friends = [], blockedList = [];
let cur = null, viewList = myTracks, sendTo = null, usersFound = [];
let shuffle = store.get('shuf', false), repeatOn = store.get('rep', false);
let actx = null, analyser = null, filters = [], freqData, timeData, masterNode;
let vizMode = store.get('viz', 'bars');
let eqGains = store.get('eq', PRESETS.FLAT.slice());
let masterDb = store.get('master', 0);
let liked = new Set(store.get('liked', []));
audio.volume = store.get('vol', 0.8);

function ensureAudio(){
  if (actx) return;
  actx = new (window.AudioContext || window.webkitAudioContext)();
  const src = actx.createMediaElementSource(audio);
  filters = BANDS.map((f, i) => {
    const bq = actx.createBiquadFilter();
    if (i === 0) bq.type = 'lowshelf';
    else if (i === BANDS.length - 1) bq.type = 'highshelf';
    else { bq.type = 'peaking'; bq.Q.value = 1.1; }
    bq.frequency.value = f;
    bq.gain.value = eqGains[i];
    return bq;
  });
  masterNode = actx.createGain();
  masterNode.gain.value = Math.pow(10, masterDb / 20);
  analyser = actx.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.8;
  freqData = new Uint8Array(analyser.frequencyBinCount);
  timeData = new Uint8Array(analyser.fftSize);
  let node = src;
  filters.forEach(f => { node.connect(f); node = f; });
  node.connect(masterNode);
  masterNode.connect(analyser);
  analyser.connect(actx.destination);
}

/* --- панель эквалайзера --- */
(function buildEq(){
  const slidersWrap = $('eqSliders');
  BANDS.forEach((f, i) => {
    const band = document.createElement('div');
    band.className = 'band';
    const val = document.createElement('span');
    val.className = 'band-val';
    val.textContent = (eqGains[i] > 0 ? '+' : '') + eqGains[i];
    const inp = document.createElement('input');
    inp.type = 'range'; inp.min = -12; inp.max = 12; inp.step = 1; inp.value = eqGains[i];
    inp.oninput = () => {
      eqGains[i] = +inp.value;
      val.textContent = (eqGains[i] > 0 ? '+' : '') + eqGains[i];
      if (filters[i]) filters[i].gain.value = eqGains[i];
      store.set('eq', eqGains);
      markPreset(null);
    };
    const lab = document.createElement('span');
    lab.className = 'band-label'; lab.textContent = LABELS[i];
    band.append(val, inp, lab);
    slidersWrap.appendChild(band);
  });
  const presetWrap = $('presets');
  Object.keys(PRESETS).forEach(name => {
    const b = document.createElement('button');
    b.className = 'preset'; b.textContent = name;
    b.onclick = () => applyPreset(name);
    presetWrap.appendChild(b);
  });
  Object.keys(PRESETS).some(n => {
    if (String(PRESETS[n]) === String(eqGains)) { markPreset(n); return true; }
    return false;
  });
})();

function markPreset(name){
  [...$('presets').children].forEach(x => x.classList.toggle('active', x.textContent === name));
}
function applyPreset(name){
  eqGains = PRESETS[name].slice();
  [...$('eqSliders').querySelectorAll('.band')].forEach((b, i) => {
    b.querySelector('input').value = eqGains[i];
    b.querySelector('.band-val').textContent = (eqGains[i] > 0 ? '+' : '') + eqGains[i];
  });
  if (filters.length) filters.forEach((f, i) => f.gain.value = eqGains[i]);
  store.set('eq', eqGains);
  markPreset(name);
}
$('master').value = masterDb;
$('master').oninput = e => {
  masterDb = +e.target.value;
  store.set('master', masterDb);
  if (masterNode) masterNode.gain.value = Math.pow(10, masterDb / 20);
};
$('resetEq').onclick = () => applyPreset('FLAT');
$('vizMode').onclick = () => {
  vizMode = vizMode === 'bars' ? 'wave' : 'bars';
  store.set('viz', vizMode);
  $('vizMode').textContent = 'ВИЗУАЛ: ' + vizMode.toUpperCase();
};
$('vizMode').textContent = 'ВИЗУАЛ: ' + vizMode.toUpperCase();

/* ===== визуализатор ===== */
const cv = $('viz'), cx = cv.getContext('2d');
(function loop(){
  requestAnimationFrame(loop);
  cx.clearRect(0, 0, cv.width, cv.height);
  if (!analyser) return;
  if (vizMode === 'bars'){
    analyser.getByteFrequencyData(freqData);
    const n = 20, step = Math.floor(freqData.length / n);
    for (let i = 0; i < n; i++){
      let v = 0;
      for (let j = 0; j < step; j++) v = Math.max(v, freqData[i * step + j]);
      const h = v / 255 * 38;
      cx.fillStyle = i % 2 ? '#00f0ff' : '#ff2bd6';
      cx.shadowColor = cx.fillStyle; cx.shadowBlur = 6;
      cx.fillRect(i * 10, 40 - h, 6, h);
    }
  } else {
    analyser.getByteTimeDomainData(timeData);
    cx.strokeStyle = '#00f0ff'; cx.shadowColor = '#00f0ff'; cx.shadowBlur = 8;
    cx.beginPath();
    for (let i = 0; i < timeData.length; i++){
      const x = i / timeData.length * cv.width;
      const y = 20 + (timeData[i] - 128) / 128 * 18;
      i ? cx.lineTo(x, y) : cx.moveTo(x, y);
    }
    cx.stroke();
  }
})();

/* ===== вход в сеть ===== */
let regMode = false;
$('tabLogin').onclick = () => setAuthMode(false);
$('tabReg').onclick = () => setAuthMode(true);
function setAuthMode(reg){
  regMode = reg;
  $('tabLogin').classList.toggle('active', !reg);
  $('tabReg').classList.toggle('active', reg);
  $('aPass2').style.display = reg ? 'block' : 'none';
  $('authGo').textContent = reg ? 'СОЗДАТЬ КОНТЕЙНЕР' : 'ВОЙТИ В СЕТЬ';
  $('authMsg').textContent = '';
}
$('authGo').onclick = doAuth;
$('aPass').addEventListener('keydown', e => { if (e.key === 'Enter') doAuth(); });
async function doAuth(){
  const nick = $('aNick').value.trim(), pass = $('aPass').value;
  if (regMode && pass !== $('aPass2').value){ $('authMsg').textContent = 'ПАРОЛИ НЕ СОВПАДАЮТ'; return; }
  if (!nick || !pass){ $('authMsg').textContent = 'ЗАПОЛНИ НИК И ПАРОЛЬ'; return; }
  try{
    await post(regMode ? '/api/register' : '/api/login', { nick, password: pass });
    $('authMsg').textContent = '';
    await boot();
  } catch(e){ $('authMsg').textContent = e.message; }
}
function showAuth(){
  $('app').style.display = 'none';
  $('auth').style.display = 'flex';
  user = null;
}
$('logout').onclick = async () => {
  try{ await post('/api/logout', {}); } catch(e){}
  showAuth();
};

async function boot(){
  try{ user = await api('/api/me'); } catch(e){ return; }
  $('auth').style.display = 'none';
  $('app').style.display = 'flex';
  await refresh();
}

/* ===== данные ===== */
async function refresh(){
  [user, myTracks, sharedTracks] = await Promise.all([
    api('/api/me'), api('/api/tracks'), api('/api/shared')
  ]);
  const c = await api('/api/contacts');
  friends = c.friends; blockedList = c.blocked;
  $('meNick').textContent = user.nick;
  $('meStats').textContent = 'ОПЕРАТОР: ' + user.nick + ' ▌ ТРЕКОВ: ' + user.tracks +
    ' ▌ ХРАНИЛИЩЕ: ' + user.mb + ' MB ▌ ДРУЗЕЙ: ' + user.friends;
  const tab = document.querySelector('.nav-btn.active');
  if (tab) showTab(tab.dataset.tab);
}

/* ===== отрисовка ===== */
function trackCard(t, extra = ''){
  const h = [...t.name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 0);
  return '<div class="track' + (cur && cur.id === t.id ? ' playing' : '') + '" data-tid="' + t.id + '">'
    + '<div class="cover" style="background:linear-gradient(135deg,hsl(' + h + ',70%,22%),hsl(' + ((h + 60) % 360) + ',80%,10%))">&#9650;</div>'
    + '<b>' + esc(t.name) + '</b>'
    + '<small>' + (t.ownerNick ? 'ОТ ' + esc(t.ownerNick) + ' // ' : 'MY // ') + (t.size / 1048576).toFixed(1) + ' MB</small>'
    + extra + '</div>';
}
function renderBase(){
  $('list').innerHTML = myTracks.length
    ? myTracks.map(t => trackCard(t,
        '<button class="like' + (liked.has(t.id) ? ' on' : '') + '" data-tid="' + t.id + '" title="в избранное">&#9829;</button>'
      + '<button class="t-del" data-tid="' + t.id + '" title="удалить из хранилища">✕</button>')).join('')
    : '<div class="empty">ХРАНИЛИЩЕ ПУСТО — ПЕРЕТАЩИ ТРЕКИ СЮДА</div>';
}
function renderInbox(){
  $('sharedList').innerHTML = sharedTracks.length
    ? sharedTracks.map(t => trackCard(t,
        '<button class="t-del" data-tid="' + t.id + '" title="убрать из принятого">✕</button>')).join('')
    : '<div class="empty">ПОКА НИКТО НИЧЕГО НЕ ПРИСЛАЛ</div>';
}
function renderFriends(){
  $('friendList').innerHTML = friends.length
    ? friends.map(f => '<div class="person"><span>◉ ' + esc(f.nick) + '<small>' + f.tracks + ' ТРЕКОВ</small></span>'
        + '<span><button class="p-btn" data-act="send" data-id="' + f.id + '">→ ТРЕК</button>'
        + '<button class="p-btn danger" data-act="unfriend" data-id="' + f.id + '">✕ УДАЛИТЬ</button></span></div>').join('')
    : '<div class="empty">ПОКА ПУСТО — НАЙДИ ЛЮДЕЙ ЧЕРЕЗ ПОИСК</div>';
  $('blockedList').innerHTML = blockedList.length
    ? blockedList.map(b => '<div class="person"><span class="badge-blocked">⛔ ' + esc(b.nick) + ' — ЗАБЛОКИРОВАН</span>'
        + '<button class="p-btn" data-act="unblock" data-id="' + b.id + '">РАЗБЛОКИРОВАТЬ</button></div>').join('')
    : '<div class="empty">ЧЁРНЫЙ СПИСОК ЧИСТ</div>';
}
function renderUsers(){
  $('userList').innerHTML = usersFound.length ? usersFound.map(u => {
    let right = '', badge = '';
    if (u.rel === 'friend'){
      badge = '<small style="color:var(--cyan)">◆ В СПИСКЕ ДРУЗЕЙ</small>';
      right = '<button class="p-btn" data-act="send" data-id="' + u.id + '">→ ТРЕК</button>';
    } else if (u.rel === 'blocked_by_me'){
      badge = '<span class="badge-blocked">⛔ ЗАБЛОКИРОВАН</span>';
      right = '<button class="p-btn" data-act="unblock" data-id="' + u.id + '">РАЗБЛОКИРОВАТЬ</button>';
    } else if (u.rel === 'blocked_me'){
      badge = '<small style="color:var(--mag)">ДОСТУП ЗАКРЫТ ЭТИМ ОПЕРАТОРОМ</small>';
    } else {
      right = '<button class="p-btn" data-act="add" data-id="' + u.id + '">+ В ДРУЗЬЯ</button>'
            + '<button class="p-btn danger" data-act="block" data-id="' + u.id + '">БЛОК</button>';
    }
    return '<div class="person"><span>◉ ' + esc(u.nick) + badge + '</span><span>' + right + '</span></div>';
  }).join('') : '<div class="empty">НИЧЕГО НЕ НАЙДЕНО В БАЗЕ</div>';
}

/* ===== отправка трека другу ===== */
function showSend(f){
  sendTo = f;
  ['base', 'inbox', 'friends', 'search'].forEach(t => $('tab-' + t).style.display = 'none');
  $('tab-send').style.display = 'block';
  $('sendTitle').textContent = 'ОТПРАВКА ДЛЯ: ' + f.nick.toUpperCase() + ' — ВЫБЕРИ ТРЕК ИЗ СВОЕГО ХРАНИЛИЩА';
  $('sendList').innerHTML = myTracks.length
    ? myTracks.map(t => trackCard(t, '<button class="p-btn" data-act="dosend" data-id="' + t.id + '">ОТПРАВИТЬ →</button>')).join('')
    : '<div class="empty">ТВОЯ БАЗА ПУСТА — СНАЧАЛА ЗАГРУЗИ ТРЕКИ</div>';
}
$('backBtn').onclick = () => showTab('friends');

/* ===== обработчики списков ===== */
$('list').onclick = e => {
  const like = e.target.closest('.like');
  if (like){
    const id = +like.dataset.tid;
    liked.has(id) ? liked.delete(id) : liked.add(id);
    store.set('liked', [...liked]);
    renderBase(); return;
  }
  const del = e.target.closest('.t-del');
  if (del){
    if (confirm('УДАЛИТЬ ТРЕК ИЗ ХРАНИЛИЩА НАВСЕГДА?')){
      api('/api/track/' + del.dataset.tid, { method: 'DELETE' }).then(refresh).catch(alertErr);
    }
    return;
  }
  const card = e.target.closest('.track');
  if (card){
    const t = myTracks.find(x => x.id == card.dataset.tid);
    if (t){ viewList = myTracks; playTrack(t); }
  }
};
$('sharedList').onclick = e => {
  const del = e.target.closest('.t-del');
  if (del){
    api('/api/share/' + del.dataset.tid, { method: 'DELETE' }).then(refresh).catch(alertErr);
    return;
  }
  const card = e.target.closest('.track');
  if (card){
    const t = sharedTracks.find(x => x.id == card.dataset.tid);
    if (t){ viewList = sharedTracks; playTrack(t); }
  }
};
$('sendList').onclick = e => {
  const b = e.target.closest('[data-act="dosend"]');
  if (!b) return;
  const t = myTracks.find(x => x.id == b.dataset.id);
  post('/api/share', { track_id: t.id, to_user: sendTo.id })
    .then(() => { $('sendTitle').textContent = '✔ ОТПРАВЛЕНО: ' + t.name + ' → ' + sendTo.nick.toUpperCase(); })
    .catch(alertErr);
};
$('friendList').onclick = personAction;
$('userList').onclick = personAction;
$('blockedList').onclick = e => personAction(e, true);
function personAction(e, onlyUnblock = false){
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = +b.dataset.id, act = b.dataset.act;
  if (act === 'unblock'){
    post('/api/unblock/' + id).then(refresh).catch(alertErr);
  } else if (onlyUnblock){ return; }
  else if (act === 'add'){
    post('/api/friends/' + id).then(refresh).catch(alertErr);
  } else if (act === 'unfriend'){
    post('/api/unfriend/' + id).then(refresh).catch(alertErr);
  } else if (act === 'block'){
    if (confirm('ЗАБЛОКИРОВАТЬ ОПЕРАТОРА? ОН ПОТЕРЯЕТ ДОСТУП К ТВОИМ ТРЕКАМ.')){
      post('/api/block/' + id).then(refresh).catch(alertErr);
    }
  } else if (act === 'send'){
    const f = friends.find(x => x.id === id) || usersFound.find(x => x.id === id);
    if (f) showSend(f);
  }
}
function alertErr(e){ alert(e.message); }

/* ===== табы ===== */
document.querySelectorAll('.nav-btn[data-tab]').forEach(b => {
  b.onclick = () => showTab(b.dataset.tab);
});
function showTab(name){
  document.querySelectorAll('.nav-btn[data-tab]').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  ['base', 'inbox', 'friends', 'search', 'send'].forEach(t => $('tab-' + t).style.display = 'none');
  $('tab-' + name).style.display = 'block';
  sendTo = null;
  if (name === 'base'){ renderBase(); viewList = myTracks; }
  if (name === 'inbox'){ renderInbox(); viewList = sharedTracks; }
  if (name === 'friends'){ renderFriends(); }
  if (name === 'search'){ renderUsers(); }
}

/* ===== поиск людей ===== */
$('qUser').oninput = e => {
  const q = e.target.value.trim();
  api('/api/users?q=' + encodeURIComponent(q))
    .then(list => { usersFound = list; renderUsers(); })
    .catch(() => {});
};

/* ===== загрузка файлов ===== */
async function upload(filesArr){
  for (const f of filesArr){
    $('drop').textContent = 'ЗАГРУЗКА В КОНТЕЙНЕР: ' + f.name;
    const fd = new FormData();
    fd.append('file', f);
    try{ await api('/api/tracks', { method: 'POST', body: fd }); }
    catch(e){ alertErr(e); }
  }
  $('drop').textContent = 'ПЕРЕТАЩИ mp3/ogg/wav — ФАЙЛ УЙДЁТ В ТВОЙ ПРИВАТНЫЙ КОНТЕЙНЕР';
  await refresh();
}
$('drop').onclick = () => $('file').click();
$('file').onchange = e => upload([...e.target.files]);
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  if (!user) return;
  upload([...e.dataTransfer.files].filter(f => f.type.startsWith('audio') || /\.(mp3|ogg|wav|flac|m4a)$/i.test(f.name)));
});

/* ===== плеер ===== */
function playTrack(t){
  ensureAudio();
  if (actx.state === 'suspended') actx.resume();
  cur = t;
  audio.src = '/api/track/' + t.id + '/raw';
  audio.play();
  $('play').textContent = '\u23F8';
  $('now').textContent = '\u25BA ' + esc(t.name).toUpperCase();
  document.querySelectorAll('.track').forEach(d => d.classList.toggle('playing', cur && d.dataset.tid == cur.id));
}
function findNeighbor(step){
  if (!viewList.length) return null;
  const i = viewList.findIndex(t => cur && t.id === cur.id);
  if (i < 0) return viewList[0];
  return viewList[(i + step + viewList.length) % viewList.length];
}
function next(){
  if (shuffle && viewList.length > 1){
    let r;
    do { r = Math.random() * viewList.length | 0; } while (cur && viewList[r].id === cur.id);
    playTrack(viewList[r]);
  } else {
    const t = findNeighbor(1);
    if (t) playTrack(t);
  }
}
function toggle(){
  if (!cur){ const t = viewList[0]; if (t) playTrack(t); return; }
  if (audio.paused){ audio.play(); $('play').textContent = '\u23F8'; }
  else { audio.pause(); $('play').textContent = '\u25BA'; }
}
$('play').onclick = toggle;
$('next').onclick = next;
$('prev').onclick = () => { const t = findNeighbor(-1); if (t) playTrack(t); };
$('shuffle').onclick = e => { shuffle = !shuffle; e.currentTarget.classList.toggle('on', shuffle); store.set('shuf', shuffle); };
$('repeat').onclick = e => { repeatOn = !repeatOn; e.currentTarget.classList.toggle('on', repeatOn); store.set('rep', repeatOn); };
$('shuffle').classList.toggle('on', shuffle);
$('repeat').classList.toggle('on', repeatOn);
$('vol').value = audio.volume;
$('vol').oninput = e => { audio.volume = +e.target.value; store.set('vol', audio.volume); };
audio.ontimeupdate = () => {
  $('prog').style.width = (audio.currentTime / audio.duration * 100 || 0) + '%';
  $('cur').textContent = fmt(audio.currentTime);
  $('dur').textContent = fmt(audio.duration);
};
$('bar').onclick = e => { if (audio.duration) audio.currentTime = e.offsetX / $('bar').offsetWidth * audio.duration; };
audio.onended = () => {
  if (repeatOn){ audio.currentTime = 0; audio.play(); }
  else next();
};
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || !user) return;
  if (e.code === 'Space'){ e.preventDefault(); toggle(); }
  if (e.code === 'ArrowRight') next();
  if (e.code === 'ArrowLeft'){ const t = findNeighbor(-1); if (t) playTrack(t); }
});

/* ===== старт ===== */
boot();

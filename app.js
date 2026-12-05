'use strict';

/* ===== утилиты ===== */
const $ = id => document.getElementById(id);
const store = {
  get(k, d){ try{ const v = localStorage.getItem('nw_' + k); return v === null ? d : JSON.parse(v); } catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem('nw_' + k, JSON.stringify(v)); } catch(e){} }
};
const fmt = s => { s = Math.max(0, s | 0); return (s / 60 | 0) + ':' + String(s % 60).padStart(2, '0'); };
const hueOf = name => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };

/* ===== состояние ===== */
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
let files = [], cur = -1, shuffle = false, repeatOn = false, filterMode = 'all';
let actx = null, analyser = null, filters = [], freqData = null, timeData = null, masterNode = null;
let vizMode = store.get('viz', 'bars');
let eqGains = store.get('eq', PRESETS.FLAT.slice());
let masterDb = store.get('master', 0);
let liked = new Set(store.get('liked', []));
audio.volume = store.get('vol', 0.8);

/* ===== аудио-граф: источник -> 10 фильтров -> master -> анализатор -> выход ===== */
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

/* ===== панель эквалайзера ===== */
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

function markPreset(name){
  [...presetWrap.children].forEach(x => x.classList.toggle('active', x.textContent === name));
}
function applyPreset(name){
  eqGains = PRESETS[name].slice();
  [...slidersWrap.querySelectorAll('.band')].forEach((b, i) => {
    b.querySelector('input').value = eqGains[i];
    b.querySelector('.band-val').textContent = (eqGains[i] > 0 ? '+' : '') + eqGains[i];
  });
  if (filters.length) filters.forEach((f, i) => f.gain.value = eqGains[i]);
  store.set('eq', eqGains);
  markPreset(name);
}
/* подсветить сохранённый пресет, если он совпадает */
Object.keys(PRESETS).some(n => { if (String(PRESETS[n]) === String(eqGains)) { markPreset(n); return true; } return false; });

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
  if (vizMode === 'bars') {
    analyser.getByteFrequencyData(freqData);
    const n = 24, step = Math.floor(freqData.length / n);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let j = 0; j < step; j++) v = Math.max(v, freqData[i * step + j]);
      const h = v / 255 * 44;
      cx.fillStyle = i % 2 ? '#00f0ff' : '#ff2bd6';
      cx.shadowColor = cx.fillStyle; cx.shadowBlur = 6;
      cx.fillRect(i * 10, 46 - h, 6, h);
    }
  } else {
    analyser.getByteTimeDomainData(timeData);
    cx.strokeStyle = '#00f0ff'; cx.shadowColor = '#00f0ff'; cx.shadowBlur = 8;
    cx.beginPath();
    for (let i = 0; i < timeData.length; i++) {
      const x = i / timeData.length * cv.width;
      const y = 23 + (timeData[i] - 128) / 128 * 20;
      i ? cx.lineTo(x, y) : cx.moveTo(x, y);
    }
    cx.stroke();
  }
})();

/* ===== библиотека ===== */
function visible(){
  const q = $('q').value.toLowerCase();
  return files.filter(f => (filterMode !== 'fav' || liked.has(f.name)) && f.name.toLowerCase().includes(q));
}
function renderList(){
  const list = $('list');
  list.innerHTML = '';
  visible().forEach(f => {
    const idx = files.indexOf(f);
    const h = hueOf(f.name);
    const d = document.createElement('div');
    d.className = 'track' + (idx === cur ? ' playing' : '');
    d.innerHTML = '<div class="cover" style="background:linear-gradient(135deg,hsl(' + h + ',70%,22%),hsl(' + ((h + 60) % 360) + ',80%,10%))">&#9650;</div>'
      + '<b>' + f.name.replace(/</g, '&lt;') + '</b>'
      + '<small>LOCAL // ' + (f.size / 1048576).toFixed(1) + ' MB</small>'
      + '<button class="like' + (liked.has(f.name) ? ' on' : '') + '" title="в избранное">&#9829;</button>';
    d.querySelector('.like').onclick = e => {
      e.stopPropagation();
      liked.has(f.name) ? liked.delete(f.name) : liked.add(f.name);
      store.set('liked', [...liked]);
      renderList();
    };
    d.onclick = () => play(idx);
    list.appendChild(d);
  });
  $('drop').style.display = files.length ? 'none' : 'block';
}
function play(i){
  if (!files.length) return;
  cur = (i + files.length) % files.length;
  ensureAudio();
  if (actx.state === 'suspended') actx.resume();
  audio.src = URL.createObjectURL(files[cur]);
  audio.play();
  $('play').textContent = '\u23F8';
  $('now').textContent = '\u25BA ' + files[cur].name.toUpperCase();
  renderList();
}
function next(){
  if (shuffle && files.length > 1) {
    let r;
    do { r = Math.random() * files.length | 0; } while (r === cur);
    play(r);
  } else play(cur + 1);
}
function toggle(){
  if (cur < 0) return play(0);
  if (audio.paused) { audio.play(); $('play').textContent = '\u23F8'; }
  else { audio.pause(); $('play').textContent = '\u25BA'; }
}

/* ===== управление ===== */
$('play').onclick = toggle;
$('next').onclick = next;
$('prev').onclick = () => play(cur - 1);
$('shuffle').onclick = e => { shuffle = !shuffle; e.currentTarget.classList.toggle('on', shuffle); };
$('repeat').onclick = e => { repeatOn = !repeatOn; e.currentTarget.classList.toggle('on', repeatOn); };
$('vol').value = audio.volume;
$('vol').oninput = e => { audio.volume = +e.target.value; store.set('vol', audio.volume); };
$('q').oninput = renderList;

document.querySelectorAll('.nav-btn[data-mode]').forEach(b => {
  b.onclick = () => {
    filterMode = b.dataset.mode;
    document.querySelectorAll('.nav-btn[data-mode]').forEach(x => x.classList.toggle('active', x === b));
    renderList();
  };
});
$('clear').onclick = () => { files = []; cur = -1; audio.pause(); $('now').textContent = '\u2014 NO SIGNAL \u2014'; renderList(); };

const fi = $('file');
$('drop').onclick = () => fi.click();
fi.onchange = () => { files.push(...fi.files); renderList(); };
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  files.push(...e.dataTransfer.files.filter(f => f.type.startsWith('audio') || /\.(mp3|ogg|wav)$/i.test(f.name)));
  renderList();
});

/* прогресс и время */
audio.ontimeupdate = () => {
  $('prog').style.width = (audio.currentTime / audio.duration * 100 || 0) + '%';
  $('cur').textContent = fmt(audio.currentTime);
  $('dur').textContent = fmt(audio.duration);
};
$('bar').onclick = e => { if (audio.duration) audio.currentTime = e.offsetX / $('bar').offsetWidth * audio.duration; };
audio.onended = () => {
  if (repeatOn) { audio.currentTime = 0; audio.play(); }
  else next();
};

/* горячие клавиши */
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  if (e.code === 'ArrowRight') next();
  if (e.code === 'ArrowLeft') play(cur - 1);
});

renderList();

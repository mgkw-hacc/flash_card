'use strict';

/* =========================================================
 * フラッシュカード
 *  - 内蔵カード: data/cards.json + audio/<setId>/<cardId>.m4a（VOICEVOX:ずんだもん で事前生成）
 *  - 自作カード: IndexedDB に保存、読み上げはブラウザの speechSynthesis
 * ========================================================= */

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SETTINGS_KEY = 'flashcard.settings.v1';
const DEFAULTS = {
  version: 2,
  interval: 1, volume: 0.9,
  laps: 2,        // おなじセットを つづけて何周みせるか
  reps: 3,        // 3カテゴリーのまとまりを 1ブロックで何回くりかえすか
  blocks: 3,      // ブロックの数（あいだに休憩をはさめる）
  restSec: 60,
  shuffle: true, showLabel: true, voice: true, manual: false, quiz: true,
  selected: ['animals-1', 'fruits-1', 'vehicles-1'],
};
const DECKS_PER_ROUND = 3;
let settings = loadSettings();

function loadSettings() {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  if (saved.version !== DEFAULTS.version) {
    // 以前の設定から：1まい1びょうにそろえ、初期値のままだったセットは3つにする
    delete saved.interval;
    if (!saved.selected || saved.selected.length === 0 || String(saved.selected) === 'animals-1') delete saved.selected;
    saved.version = DEFAULTS.version;
  }
  return { ...DEFAULTS, ...saved };
}
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

let builtinDecks = [];
let customDecks = [];
let phrases = {};
const allDecks = () => [...builtinDecks, ...customDecks];

/* ---------------- データ ---------------- */

function normalizeShow(c) {
  if (c.show) return c.show;
  if (c.emoji) return { type: 'emoji', value: c.emoji };
  if (c.shape) return { type: 'shape', value: c.shape, color: c.color };
  if (c.color) return { type: 'color', value: c.color, gradient: c.gradient };
  return { type: 'text', value: c.text ?? c.label };
}

function expandSet(set) {
  const audio = (id) => `audio/${set.id}/${id}.m4a`;
  if (set.generator === 'kana') {
    return [...set.chars].map((ch) => {
      const id = ch.codePointAt(0).toString(16);
      return { id, label: ch, reading: ch, show: { type: 'text', value: ch }, audio: audio(id), qAudio: audio('q_' + id) };
    });
  }
  if (set.generator === 'dots') {
    const cards = [];
    for (let n = set.min; n <= set.max; n++) {
      cards.push({ id: String(n), label: String(n), reading: String(n), show: { type: 'dots', value: n }, audio: audio(n), qAudio: audio('q_' + n) });
    }
    return cards;
  }
  return set.cards.map((c) => ({
    id: c.id, label: c.label, reading: c.reading ?? c.label, show: normalizeShow(c), audio: audio(c.id), qAudio: audio('q_' + c.id),
  }));
}

async function loadBuiltin() {
  const res = await fetch('data/cards.json');
  const data = await res.json();
  phrases = Object.fromEntries(Object.keys(data.phrases).map((k) => [k, `audio/phrases/${k}.m4a`]));
  builtinDecks = data.sets.flatMap((s) => splitSet(s, expandSet(s)));
}

/** カテゴリを 10まい ずつ（ひらがなは 行ごと）のセットに分ける */
function splitSet(set, cards) {
  let chunks;
  if (set.groups) {
    chunks = set.groups.map((g) => cards.filter((c) => g.includes(c.label)));
  } else {
    const n = set.split || cards.length;
    chunks = [];
    for (let i = 0; i < cards.length; i += n) chunks.push(cards.slice(i, i + n));
  }
  const ranged = set.generator === 'kana' || set.generator === 'dots';
  return chunks.map((cs, k) => ({
    id: chunks.length > 1 ? `${set.id}-${k + 1}` : set.id,
    category: set.id,
    categoryTitle: set.title,
    title: chunks.length === 1 ? set.title
      : ranged ? `${set.title} ${cs[0].label}〜${cs[cs.length - 1].label}` : `${set.title}${k + 1}`,
    icon: ['emoji', 'text'].includes(cs[0].show.type) ? cs[0].show.value : set.icon,
    cards: cs,
  }));
}

/* ---------------- IndexedDB（自作カード） ---------------- */

const db = {
  _p: null,
  open() {
    this._p ??= new Promise((resolve, reject) => {
      const req = indexedDB.open('flashcard', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('decks', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._p;
  },
  async tx(mode, fn) {
    const d = await this.open();
    return new Promise((resolve, reject) => {
      const t = d.transaction('decks', mode);
      const r = fn(t.objectStore('decks'));
      t.oncomplete = () => resolve(r?.result);
      t.onerror = () => reject(t.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(deck) { return this.tx('readwrite', (s) => s.put(deck)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
};

async function loadCustom() {
  try {
    customDecks = (await db.all()) || [];
    customDecks.sort((a, b) => a.created - b.created);
  } catch (e) {
    console.warn('IndexedDB を使えません', e);
    customDecks = [];
  }
}

/* ---------------- 音声 ---------------- */

let actx = null;
let gainNode = null;
let currentSource = null;
const bufferCache = new Map();

function ensureAudio() {
  if (!actx) {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    gainNode = actx.createGain();
    gainNode.connect(actx.destination);
  }
  if (actx.state === 'suspended') actx.resume();
  gainNode.gain.value = settings.volume;
}

async function loadBuffer(url) {
  if (bufferCache.has(url)) return bufferCache.get(url);
  const p = fetch(url)
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
    .then((ab) => actx.decodeAudioData(ab))
    .catch((e) => { console.warn('音声を読み込めません', url, e); bufferCache.delete(url); return null; });
  bufferCache.set(url, p);
  return p;
}

function stopSound() {
  if (currentSource) { try { currentSource.stop(); } catch {} currentSource = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
}

/** 再生して、その長さ（秒）を返す */
async function playUrl(url) {
  const buf = await loadBuffer(url);
  if (!buf) return 0;
  stopSound();
  const src = actx.createBufferSource();
  src.buffer = buf;
  src.connect(gainNode);
  src.start();
  currentSource = src;
  return buf.duration;
}

function speakSynth(text) {
  if (!window.speechSynthesis || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  u.rate = Math.min(2, Math.max(1, 1.6 / settings.interval));
  u.pitch = 1.3;
  u.volume = settings.volume;
  speechSynthesis.speak(u);
}

function speakCard(card) {
  if (!settings.voice) return;
  const cached = card.audio && bufferCache.get(card.audio);
  if (cached) {
    cached.then((buf) => (buf ? playUrl(card.audio) : speakSynth(card.reading)));
  } else {
    speakSynth(card.reading);
  }
}

/* ---------------- カードの描画 ---------------- */

function polygon(n, r, rot = -90, cx = 100, cy = 100) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = ((rot + (360 / n) * i) * Math.PI) / 180;
    pts.push(`${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(' ');
}

function starPoints(cx = 100, cy = 104, R = 88, r = 38) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 ? r : R;
    const a = ((-90 + 36 * i) * Math.PI) / 180;
    pts.push(`${(cx + rad * Math.cos(a)).toFixed(1)},${(cy + rad * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(' ');
}

const SHAPES = {
  circle: (f) => `<circle cx="100" cy="100" r="82" fill="${f}"/>`,
  triangle: (f) => `<polygon points="100,18 188,170 12,170" fill="${f}" stroke="${f}" stroke-width="8" stroke-linejoin="round"/>`,
  square: (f) => `<rect x="28" y="28" width="144" height="144" rx="6" fill="${f}"/>`,
  rectangle: (f) => `<rect x="10" y="55" width="180" height="90" rx="6" fill="${f}"/>`,
  star: (f) => `<polygon points="${starPoints()}" fill="${f}" stroke="${f}" stroke-width="6" stroke-linejoin="round"/>`,
  heart: (f) => `<path d="M100 178 C 30 128 8 88 22 56 C 36 24 80 18 100 54 C 120 18 164 24 178 56 C 192 88 170 128 100 178 Z" fill="${f}"/>`,
  diamond: (f) => `<polygon points="100,10 172,100 100,190 28,100" fill="${f}"/>`,
  ellipse: (f) => `<ellipse cx="100" cy="100" rx="90" ry="56" fill="${f}"/>`,
  pentagon: (f) => `<polygon points="${polygon(5, 88, -90, 100, 106)}" fill="${f}"/>`,
  hexagon: (f) => `<polygon points="${polygon(6, 86, 0)}" fill="${f}"/>`,
  moon: (f) => `<path d="M128 22 A 82 82 0 1 0 128 178 A 66 66 0 1 1 128 22 Z" fill="${f}"/>`,
  cross: (f) => `<path d="M72 18 h56 v54 h54 v56 h-54 v54 h-56 v-54 h-54 v-56 h54 z" fill="${f}"/>`,
  semicircle: (f) => `<path d="M12 140 A88 88 0 0 1 188 140 Z" fill="${f}"/>`,
  trapezoid: (f) => `<polygon points="58,48 142,48 190,158 10,158" fill="${f}"/>`,
  parallelogram: (f) => `<polygon points="60,52 192,52 140,148 8,148" fill="${f}"/>`,
  octagon: (f) => `<polygon points="${polygon(8, 88, -67.5)}" fill="${f}"/>`,
  sector: (f) => `<path d="M100 182 L32 64 A136 136 0 0 1 168 64 Z" fill="${f}"/>`,
  drop: (f) => `<path d="M100 12 C 100 12 38 92 38 128 A 62 62 0 0 0 162 128 C 162 92 100 12 100 12 Z" fill="${f}"/>`,
  cloud: (f) => `<g fill="${f}"><circle cx="66" cy="112" r="38"/><circle cx="108" cy="88" r="50"/><circle cx="148" cy="116" r="36"/><rect x="40" y="112" width="134" height="40" rx="20"/></g>`,
  arrow: (f) => `<path d="M12 78 h104 v-42 l74 64 l-74 64 v-42 h-104 z" fill="${f}"/>`,
};

function dotsSvg(n) {
  const W = 400, H = 280;
  const r = n <= 5 ? 26 : n <= 10 ? 20 : n <= 30 ? 13 : n <= 60 ? 10 : 8;
  let gap = r * 2.5;
  const pts = [];
  let tries = 0;
  while (pts.length < n) {
    const x = r + Math.random() * (W - 2 * r);
    const y = r + Math.random() * (H - 2 * r);
    if (pts.every(([px, py]) => (px - x) ** 2 + (py - y) ** 2 >= gap * gap)) pts.push([x, y]);
    if (++tries > 4000) { gap *= 0.9; tries = 0; }
  }
  const circles = pts.map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" fill="#e53935">${circles}</svg>`;
}

function isLight(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return false;
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 225;
}

function visualHtml(show) {
  switch (show.type) {
    case 'emoji': return `<div class="emoji">${esc(show.value)}</div>`;
    case 'text': {
      const long = [...show.value].length > 2 ? ' long' : '';
      return `<div class="text${long}">${esc(show.value)}</div>`;
    }
    case 'color': {
      const stroke = isLight(show.value) ? ' stroke="#cfcfcf" stroke-width="3"' : '';
      let defs = '', fill = esc(show.value);
      if (show.gradient) {
        // きんいろ・ぎんいろ は光ってみえるように
        const gid = 'g' + Math.random().toString(36).slice(2, 8);
        const stops = show.gradient.map((c, i, a) => `<stop offset="${i / (a.length - 1)}" stop-color="${esc(c)}"/>`).join('');
        defs = `<defs><radialGradient id="${gid}" cx="35%" cy="30%" r="80%">${stops}</radialGradient></defs>`;
        fill = `url(#${gid})`;
      }
      return `<svg viewBox="0 0 200 200">${defs}<circle cx="100" cy="100" r="84" fill="${fill}"${stroke}/></svg>`;
    }
    case 'shape': return `<svg viewBox="0 0 200 200">${(SHAPES[show.value] || SHAPES.circle)(esc(show.color || '#888'))}</svg>`;
    case 'dots': return dotsSvg(show.value);
    case 'image': return `<img src="${show.src}" alt="">`;
    default: return '';
  }
}

function cardHtml(card) {
  const label = settings.showLabel ? `<div class="label">${esc(card.label)}</div>` : '';
  return `<div class="visual">${card.html ?? visualHtml(card.show)}</div>${label}`;
}

/* ---------------- ホーム ---------------- */

function renderHome() {
  const grid = $('#deckGrid');
  const sel = new Set(settings.selected);
  grid.innerHTML = '';
  const groups = new Map();
  for (const d of builtinDecks) {
    if (!groups.has(d.category)) groups.set(d.category, { title: d.categoryTitle, decks: [] });
    groups.get(d.category).decks.push(d);
  }
  groups.set('_custom', { title: 'じぶんのカード', decks: customDecks, custom: true });

  for (const g of groups.values()) {
    const section = document.createElement('section');
    section.className = 'deck-group';
    section.innerHTML = `<h3>${esc(g.title)}</h3><div class="deck-grid"></div>`;
    const row = $('.deck-grid', section);
    for (const d of g.decks) row.appendChild(deckTile(d, sel));
    if (g.custom) {
      const add = document.createElement('div');
      add.className = 'deck add';
      add.innerHTML = '<div class="icon">＋</div><div class="name">じぶんでつくる</div>';
      add.onclick = () => openEditor(null);
      row.appendChild(add);
    }
    grid.appendChild(section);
  }
  const n = settings.selected.length;
  $('#selCount').textContent = n ? `${n}セット えらんだよ` : 'セットをえらんでね';
  $('#doneBtn').disabled = n === 0;
  renderEstimate();
}

function deckTile(d, sel) {
  const el = document.createElement('div');
  el.className = 'deck' + (sel.has(d.id) ? ' selected' : '');
  if (sel.has(d.id)) el.dataset.order = settings.selected.indexOf(d.id) + 1;
  el.innerHTML = `<div class="icon">${esc(d.icon || '🃏')}</div><div class="name">${esc(d.title)}</div><div class="num">${d.cards.length}まい</div>`;
  if (d.custom) {
    const b = document.createElement('button');
    b.className = 'edit'; b.textContent = '✏️'; b.title = 'へんしゅう';
    b.onclick = (e) => { e.stopPropagation(); openEditor(d); };
    el.appendChild(b);
  }
  el.onclick = () => {
    sel.has(d.id) ? sel.delete(d.id) : sel.add(d.id);
    settings.selected = [...sel];
    saveSettings();
    renderHome();
  };
  return el;
}

function bindSettings() {
  const iv = $('#setInterval'), out = $('#intervalOut');
  const showIv = () => { out.textContent = `${Number(settings.interval).toFixed(1)}びょう/まい`; renderEstimate(); };
  iv.value = settings.interval; showIv();
  iv.oninput = () => { settings.interval = Number(iv.value); showIv(); saveSettings(); };

  $('#setVolume').value = settings.volume;
  $('#setVolume').oninput = (e) => { settings.volume = Number(e.target.value); if (gainNode) gainNode.gain.value = settings.volume; saveSettings(); };

  for (const [id, key] of Object.entries({ setLaps: 'laps', setReps: 'reps', setBlocks: 'blocks', setRest: 'restSec' })) {
    const el = $('#' + id);
    el.value = String(settings[key]);
    el.onchange = () => { settings[key] = Number(el.value); saveSettings(); renderEstimate(); };
  }

  const toggles = { setShuffle: 'shuffle', setLabel: 'showLabel', setVoice: 'voice', setManual: 'manual', setQuiz: 'quiz' };
  for (const [id, key] of Object.entries(toggles)) {
    const el = $('#' + id);
    el.checked = settings[key];
    el.onchange = () => { settings[key] = el.checked; saveSettings(); };
  }
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  window.scrollTo(0, 0);
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ---------------- フラッシュ再生 ---------------- */

let run = null;

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** えらんだ順のセット */
const selectedDecks = () => settings.selected.map((id) => allDecks().find((d) => d.id === id)).filter(Boolean);

/** ブロック b でつかう3カテゴリー。4つ以上えらんだら、ブロックごとに順番にずらす */
function blockDecks(b, decks = selectedDecks()) {
  if (!decks.length) return [];
  return Array.from({ length: DECKS_PER_ROUND }, (_, k) => decks[(b * DECKS_PER_ROUND + k) % decks.length]);
}

/**
 * 1ブロック分のカードを1本にならべる：
 * （セットA×周回 → セットB×周回 → セットC×周回）× くりかえし
 */
function blockPlaylist(decks) {
  const base = new Map(decks.map((d) => [d.id, d.cards.map((c) => ({
    ...c, deck: d, category: d.category ?? d.id, html: visualHtml(c.show),
  }))]));
  const out = [];
  for (let r = 0; r < settings.reps; r++) {
    for (const d of decks) {
      for (let lap = 0; lap < settings.laps; lap++) {
        let cards = [...base.get(d.id)];
        if (settings.shuffle) {
          shuffle(cards);
          // 周のかわりめで おなじカードが2回つづかないように
          if (cards.length > 1 && out.at(-1)?.id === cards[0].id && out.at(-1).deck === d) cards.push(cards.shift());
        }
        // ドットは毎回ちがう配置に（表示の瞬間に計算しないよう、ここで作る）
        out.push(...cards.map((c) => (c.show.type === 'dots' ? { ...c, html: visualHtml(c.show) } : c)));
      }
    }
  }
  return out;
}

/* ---------------- 時間のめやす ---------------- */

const blockSeconds = (b) => blockDecks(b).reduce((n, d) => n + d.cards.length, 0) * settings.laps * settings.reps * settings.interval;

function formatDuration(sec) {
  const t = Math.round(sec), m = Math.floor(t / 60), r = t % 60;
  return [m && `${m}${[2, 5, 7, 9].includes(m % 10) ? 'ふん' : 'ぷん'}`, (r || !m) && `${r}びょう`].filter(Boolean).join('');
}
const clock = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

function estimateText() {
  if (!selectedDecks().length) return '';
  if (settings.manual) return `${settings.blocks}ブロック（てめくりなので、時間はきまっていません）`;
  let total = 0;
  for (let b = 0; b < settings.blocks; b++) total += blockSeconds(b);
  const extra = [settings.quiz && 'クイズ', settings.blocks > 1 && 'きゅうけい'].filter(Boolean).join('・');
  return `カード ${formatDuration(blockSeconds(0))} × ${settings.blocks}かい ＝ ${formatDuration(total)}${extra ? ` ＋ ${extra}` : ''}`;
}

function renderEstimate() {
  const text = estimateText();
  $('#estimate').textContent = text;
  $('#readyEstimate').textContent = text;
}

/* ---------------- タスクの進行：ブロック → クイズ → 休憩する？ → … ---------------- */

let plan = null;

function renderReady() {
  const decks = selectedDecks();
  // 3つまでなら毎回おなじ。4つ以上なら、つかう分をぜんぶ見せる
  const used = new Set();
  for (let b = 0; b < settings.blocks; b++) blockDecks(b, decks).forEach((d) => used.add(d));
  $('#readyList').innerHTML = [...used].map((d) => `<li><span class="icon">${esc(d.icon || '🃏')}</span>${esc(d.title)}</li>`).join('');
  $('#startBtn').disabled = decks.length === 0;
  renderEstimate();
}

function startPlan() {
  const decks = selectedDecks();
  if (!decks.length) return toast('セットをえらんでね');
  plan = { decks, blocks: settings.blocks, index: 0 };
  keepAwake(true);
  startBlock(0);
}

function startBlock(i) {
  plan.index = i;
  startFlash(blockPlaylist(blockDecks(i, plan.decks)));
}

const blockLabel = () => (plan ? `${plan.index + 1}かいめ / ${plan.blocks}かい` : '');

async function afterBlock(quizDone) {
  const token = run.token;
  const alive = () => run?.token === token;
  $('#progressFill').style.width = '100%';
  const last = plan.index >= plan.blocks - 1;

  confetti(last ? 60 : 40);
  if (last) {
    overlay('ぜんぶ おわったよ！\nよくがんばったね', [
      ['さいしょから', () => startBlock(0), 'primary'],
      ['おわる', exitFlash],
    ], `${plan.blocks}かい クリア！`);
  } else {
    overlay(`${plan.index + 1}かいめ おわり！\nよくがんばったね`, [
      [`☕ きゅうけい（${formatDuration(settings.restSec)}）`, startRest, 'big'],
      ['▶ つぎへすすむ', () => startBlock(plan.index + 1), 'primary big'],
      ['おわる', exitFlash, 'ghost'],
    ], `あと ${plan.blocks - plan.index - 1}かい`);
  }
  if (quizDone) {
    const d = await playPhrase('quizEnd');
    await sleep(d * 1000 + 250);
  }
  if (alive()) playPhrase(last ? 'allDone' : 'restAsk');
}

/** 休憩のカウントダウン。0になったら「つぎへすすむ」を待つ（席をはなれていても勝手に始まらない） */
function startRest() {
  stopRun();
  run = { token: {}, cards: [], i: 0, paused: false, timer: null, quiz: [] };
  const go = () => startBlock(plan.index + 1);
  const endAt = Date.now() + settings.restSec * 1000;
  overlay('', [['▶ もう はじめる', go, 'primary'], ['おわる', exitFlash, 'ghost']], 'きゅうけい ちゅう…');
  $('#overlayMsg').classList.add('countdown');
  playPhrase('restStart');

  const update = () => {
    const left = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
    if (left > 0) { $('#overlayMsg').textContent = clock(left); return; }
    clearInterval(run.timer);
    overlay('きゅうけい おわり！', [['▶ つぎへすすむ', go, 'primary big'], ['おわる', exitFlash, 'ghost']], `つぎは ${plan.index + 2}かいめ`);
    playPhrase('restEnd');
  };
  update();
  run.timer = setInterval(update, 200);
}

/* 自動でめくる間に、タブレットやスマホの画面が消えないようにする */
let wakeLock = null;
let wantAwake = false;
async function keepAwake(on) {
  wantAwake = on;
  try {
    if (!on) { await wakeLock?.release(); wakeLock = null; return; }
    if (wakeLock && !wakeLock.released) return;
    const lock = await navigator.wakeLock?.request('screen');
    if (wantAwake) wakeLock = lock; else lock?.release();
  } catch { /* 対応していない端末ではそのまま */ }
}

function overlay(msg, buttons = [], sub = '') {
  $('#overlayMsg').classList.remove('countdown');
  $('#overlayMsg').textContent = msg;
  $('#overlaySub').textContent = sub;
  const box = $('#overlayActions');
  box.innerHTML = '';
  for (const [label, fn, cls] of buttons) {
    const b = document.createElement('button');
    b.className = 'btn ' + (cls || '');
    b.textContent = label;
    b.onclick = fn;
    box.appendChild(b);
  }
  $('#overlay').classList.add('show');
}
const hideOverlay = () => $('#overlay').classList.remove('show');

async function startFlash(cards) {
  ensureAudio();
  stopRun();
  const token = {};
  run = { token, cards, i: -1, paused: false, timer: null, nextAt: 0, quiz: settings.quiz ? buildQuiz(cards) : [] };
  $('#flash').classList.remove('quiz-mode');
  showScreen('flash');
  $('#card').innerHTML = '';
  updateProgress();
  $('#pauseBtn').textContent = '⏸';

  // 音声と画像をまとめて先読み（高速めくりでも遅れないように）
  overlay('じゅんびちゅう… 0%', [], blockLabel());
  const tasks = [];
  if (settings.voice) {
    for (const url of Object.values(phrases)) tasks.push(loadBuffer(url));
    for (const url of new Set(cards.map((c) => c.audio).filter(Boolean))) tasks.push(loadBuffer(url));
    for (const q of run.quiz) if (q.answer.qAudio) tasks.push(loadBuffer(q.answer.qAudio));
  }
  for (const src of new Set(cards.filter((c) => c.show.type === 'image').map((c) => c.show.src))) {
    const img = new Image();
    img.src = src;
    tasks.push(img.decode().catch(() => {}));
  }
  let done = 0;
  await Promise.all(tasks.map((p) => p.then(() => {
    done++;
    if (run?.token === token) $('#overlayMsg').textContent = `じゅんびちゅう… ${Math.round((done / tasks.length) * 100)}%`;
  })));
  if (run?.token !== token) return;

  $('#overlayMsg').textContent = 'はじめるよ！';
  const dur = settings.voice ? await playUrl(phrases.start) : 0;
  await sleep(Math.max(900, dur * 1000 + 250));
  if (run?.token !== token) return;
  hideOverlay();
  run.nextAt = performance.now();
  tick();
}

function updateProgress() {
  if (!run) return;
  const n = run.cards.length;
  const i = Math.max(0, run.i + 1);
  $('#progressFill').style.width = `${(i / n) * 100}%`;
  const icon = run.cards[Math.max(0, run.i)]?.deck.icon ?? '';
  // カードの残り時間（てめくりのときは まいすう）
  $('#counter').textContent = settings.manual ? `${icon} ${i} / ${n}`
    : `${icon} のこり ${clock(Math.ceil((n - Math.max(0, run.i)) * settings.interval))}`;
}

function showCard(i) {
  const card = run.cards[i];
  $('#card').innerHTML = cardHtml(card);
  speakCard(card);
  updateProgress();
}

function tick() {
  if (!run || run.paused) return;
  run.i++;
  if (run.i >= run.cards.length) return finish();
  showCard(run.i);
  if (settings.manual) return;
  // 遅れが積み重ならないよう、予定時刻を基準に次を予約する
  run.nextAt += settings.interval * 1000;
  run.timer = setTimeout(tick, Math.max(0, run.nextAt - performance.now()));
}

function step(delta) {
  if (!run) return;
  clearTimeout(run.timer);
  const next = run.i + delta;
  if (next >= run.cards.length) return finish();
  run.i = Math.max(0, next);
  showCard(run.i);
  if (!settings.manual && !run.paused) {
    run.nextAt = performance.now() + settings.interval * 1000;
    run.timer = setTimeout(tick, settings.interval * 1000);
  }
}

function togglePause() {
  if (!run || run.i < 0 || run.i >= run.cards.length) return;
  if (settings.manual) return step(1);
  run.paused = !run.paused;
  run.autoPaused = false;
  $('#pauseBtn').textContent = run.paused ? '▶' : '⏸';
  if (run.paused) {
    clearTimeout(run.timer);
    stopSound();
  } else {
    run.nextAt = performance.now();
    tick();
  }
}

async function finish() {
  const cards = run.cards;
  clearTimeout(run.timer);
  run.i = cards.length;
  updateProgress();
  const token = run.token;
  await sleep(300);
  if (run?.token !== token) return;
  if (run.quiz.length) return runQuiz();
  afterBlock(false);
}

function stopRun() {
  if (run) clearTimeout(run.timer);
  run = null;
  stopSound();
}

function exitFlash() {
  stopRun();
  hideOverlay();
  $('#flash').classList.remove('quiz-mode');
  if (document.fullscreenElement) document.exitFullscreen?.();
  plan = null;
  keepAwake(false);
  renderReady();
  showScreen('ready');
}

/* ---------------- クイズ（ぜったいに まちがえさせない 2たく） ---------------- */

const QUIZ_COUNT = 3;
const HINT_DELAY_MS = 2000;      // 問題を読み終えてから、ヒントを出すまで
const REPEAT_HINT_MS = 6000;     // それでも答えないときに、問題文とヒントを繰り返す間隔
// まちがいの選択肢は、子どもが一目で見分けられる絵のセットから選ぶ
const DISTRACTOR_DECKS = ['animals', 'fruits', 'vehicles'];

function buildQuiz(cards) {
  const byLabel = new Map();
  for (const c of shuffle([...cards])) if (!byLabel.has(c.label)) byLabel.set(c.label, c);
  // みたカテゴリーから1問ずつ。たりない分は のこりのカードから
  const seen = new Set(), first = [], rest = [];
  for (const c of byLabel.values()) {
    if (seen.has(c.deck)) rest.push(c); else { seen.add(c.deck); first.push(c); }
  }
  return [...first, ...rest].slice(0, QUIZ_COUNT).map((answer) => {
    const pool = builtinDecks
      .filter((d) => DISTRACTOR_DECKS.includes(d.category) && d.category !== answer.category)
      .flatMap((d) => d.cards)
      .filter((c) => c.label !== answer.label);
    const wrong = pool[Math.floor(Math.random() * pool.length)];
    return {
      answer, wrong, answerFirst: Math.random() < 0.5,
      answerHtml: visualHtml(answer.show), wrongHtml: visualHtml(wrong.show),
    };
  });
}

const playPhrase = (key) => (settings.voice && phrases[key] ? playUrl(phrases[key]) : Promise.resolve(0));

async function speakQuestion(q) {
  if (!settings.voice) return 0;
  const buf = q.answer.qAudio && (await bufferCache.get(q.answer.qAudio));
  if (buf) return playUrl(q.answer.qAudio);
  speakSynth(`${q.answer.reading}は どっちかな？`);
  return 1.6;
}

function confetti(n = 28) {
  const box = $('#confetti');
  const marks = ['⭐', '✨', '🎉', '🌟', '🎊', '💮'];
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.textContent = marks[i % marks.length];
    const a = Math.random() * Math.PI * 2, d = 25 + Math.random() * 30;
    s.style.setProperty('--dx', `${Math.cos(a) * d}vw`);
    s.style.setProperty('--dy', `${Math.sin(a) * d}vh`);
    s.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
    s.style.animationDelay = `${Math.random() * 0.15}s`;
    box.appendChild(s);
    setTimeout(() => s.remove(), 1700);
  }
}

function askQuestion(q, qi, total) {
  const token = run.token;
  const alive = () => run?.token === token;
  return new Promise((resolve) => {
    $('#quizQuestion').innerHTML = `<span class="name">${esc(q.answer.label)}</span> は どっちかな？`;
    $('#counter').textContent = `もんだい ${qi + 1}/${total}`;
    $('#progressFill').style.width = `${(qi / total) * 100}%`;

    const mk = (html) => {
      const b = document.createElement('button');
      b.className = 'choice';
      b.innerHTML = `<div class="visual">${html}</div>`;
      return b;
    };
    const right = mk(q.answerHtml);
    const wrong = mk(q.wrongHtml);
    right.setAttribute('aria-label', q.answer.label);
    wrong.setAttribute('aria-label', q.wrong.label);
    const box = $('#quizChoices');
    box.innerHTML = '';
    q.answerFirst ? box.append(right, wrong) : box.append(wrong, right);

    let done = false, hintTimer = null, repeatTimer = null;
    const clear = () => { clearTimeout(hintTimer); clearInterval(repeatTimer); };

    // 「こっちだよ！」：正解がはねて大きくなる。答えないあいだは問題文とヒントをくりかえす
    const showHint = (strong) => {
      if (done || !alive()) return clear();
      right.classList.add('hint');
      if (strong) wrong.classList.add('dim');
      playPhrase('hint');
      if (repeatTimer) return;
      repeatTimer = setInterval(async () => {
        if (done || !alive()) return clear();
        wrong.classList.add('dim');
        const d = await speakQuestion(q);
        setTimeout(() => { if (!done && alive()) playPhrase('hint'); }, d * 1000 + 300);
      }, REPEAT_HINT_MS);
    };

    // まちがえても「ブブー」はなし。すぐに正解を教える
    wrong.onclick = () => { if (!done) { clearTimeout(hintTimer); showHint(true); } };

    right.onclick = async () => {
      if (done) return;
      done = true;
      clear();
      right.classList.remove('hint');
      right.classList.add('right');
      wrong.classList.add('gone');
      confetti();
      const d = await playPhrase(`correct${(qi % 3) + 1}`);
      await sleep(Math.max(1600, d * 1000 + 500));
      if (alive()) resolve();
    };

    speakQuestion(q).then((d) => {
      if (!done && alive()) hintTimer = setTimeout(() => showHint(false), d * 1000 + HINT_DELAY_MS);
    });
  });
}

async function runQuiz() {
  const token = run.token;
  const alive = () => run?.token === token;
  const quiz = run.quiz;

  overlay('つぎは クイズだよ！');
  const d = await playPhrase('quiz');
  await sleep(Math.max(1200, d * 1000 + 300));
  if (!alive()) return;
  $('#flash').classList.add('quiz-mode');
  hideOverlay();

  for (let i = 0; i < quiz.length; i++) {
    await askQuestion(quiz[i], i, quiz.length);
    if (!alive()) return;
  }

  afterBlock(true);
}

/* ---------------- 自作カードのエディタ ---------------- */

let editing = null;

function openEditor(deck) {
  editing = deck
    ? structuredClone(deck)
    : { id: 'c_' + Date.now().toString(36), title: '', icon: '🃏', custom: true, created: Date.now(), cards: [] };
  $('#editorTitle').textContent = deck ? 'カードをなおす' : 'カードをつくる';
  $('#edName').value = editing.title;
  $('#edIcon').value = editing.icon;
  $('#edDelete').style.display = deck ? '' : 'none';
  $('#edExport').style.display = deck ? '' : 'none';
  renderEdList();
  showScreen('editor');
}

function renderEdList() {
  const ul = $('#edList');
  ul.innerHTML = '';
  editing.cards.forEach((c, i) => {
    const li = document.createElement('li');
    const thumb = c.show.type === 'image' ? `<img src="${c.show.src}" alt="">` : esc(c.show.value);
    li.innerHTML = `
      <div class="thumb">${thumb}</div>
      <input type="text" class="lbl" value="${esc(c.label)}" placeholder="なまえ">
      <input type="text" class="rd" value="${esc(c.reading)}" placeholder="よみかた">
      <button class="move" title="うえへ">▲</button>
      <button class="del" title="けす">🗑</button>`;
    $('.lbl', li).oninput = (e) => {
      const old = c.label;
      c.label = e.target.value;
      if (!c.reading || c.reading === old) { c.reading = c.label; $('.rd', li).value = c.label; }
    };
    $('.rd', li).oninput = (e) => (c.reading = e.target.value);
    $('.move', li).onclick = () => {
      if (i === 0) return;
      [editing.cards[i - 1], editing.cards[i]] = [editing.cards[i], editing.cards[i - 1]];
      renderEdList();
    };
    $('.del', li).onclick = () => { editing.cards.splice(i, 1); renderEdList(); };
    ul.appendChild(li);
  });
  $('#edCount').textContent = editing.cards.length;
}

/** 画像を縮小して dataURL に（保存容量を抑える） */
function resizeImage(file, max = 800) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * scale);
      cv.height = Math.round(img.height * scale);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      resolve(cv.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読めません')); };
    img.src = url;
  });
}

const newCardId = () => Math.random().toString(36).slice(2, 10);

function bindEditor() {
  $('#edAddImage').onclick = () => $('#edImageFile').click();
  $('#edImageFile').onchange = async (e) => {
    for (const f of e.target.files) {
      try {
        const src = await resizeImage(f);
        const name = f.name.replace(/\.[^.]+$/, '');
        editing.cards.push({ id: newCardId(), label: name, reading: name, show: { type: 'image', src } });
      } catch (err) { toast(`${f.name} をよみこめませんでした`); }
    }
    e.target.value = '';
    renderEdList();
  };
  $('#edAddText').onclick = () => {
    const v = $('#edText').value.trim();
    if (!v) return toast('もじ か えもじ をいれてね');
    const label = $('#edTextLabel').value.trim() || v;
    const isEmoji = /\p{Extended_Pictographic}/u.test(v);
    editing.cards.push({ id: newCardId(), label, reading: label, show: { type: isEmoji ? 'emoji' : 'text', value: v } });
    $('#edText').value = ''; $('#edTextLabel').value = '';
    $('#edText').focus();
    renderEdList();
  };
  $('#edText').onkeydown = $('#edTextLabel').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) $('#edAddText').click(); };

  $('#edSave').onclick = async () => {
    editing.title = $('#edName').value.trim() || 'じぶんのカード';
    editing.icon = $('#edIcon').value.trim() || '🃏';
    if (!editing.cards.length) return toast('カードを1まいいじょう いれてね');
    try {
      await db.put(editing);
    } catch (e) {
      return toast('ほぞんできませんでした（ようりょうがいっぱいかも）');
    }
    await loadCustom();
    if (!settings.selected.includes(editing.id)) settings.selected.push(editing.id);
    saveSettings();
    renderHome();
    showScreen('home');
    toast('ほぞんしました');
  };
  $('#edCancel').onclick = () => showScreen('home');
  $('#edDelete').onclick = async () => {
    if (!confirm(`「${editing.title}」をけしますか？（もとにもどせません）`)) return;
    await db.del(editing.id);
    settings.selected = settings.selected.filter((id) => id !== editing.id);
    saveSettings();
    await loadCustom();
    renderHome();
    showScreen('home');
  };
  $('#edExport').onclick = () => {
    const blob = new Blob([JSON.stringify(editing)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${editing.title || 'cards'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
}

async function importDeck(file) {
  try {
    const d = JSON.parse(await file.text());
    if (!Array.isArray(d.cards)) throw new Error('形式が違います');
    const deck = {
      id: 'c_' + Date.now().toString(36), title: String(d.title || 'よみこんだカード'), icon: String(d.icon || '🃏'),
      custom: true, created: Date.now(),
      cards: d.cards.filter((c) => c && c.show && ['image', 'emoji', 'text'].includes(c.show.type)).map((c) => ({
        id: newCardId(), label: String(c.label ?? ''), reading: String(c.reading ?? c.label ?? ''),
        show: c.show.type === 'image'
          ? { type: 'image', src: String(c.show.src).startsWith('data:image/') ? c.show.src : '' }
          : { type: c.show.type, value: String(c.show.value ?? '') },
      })),
    };
    await db.put(deck);
    await loadCustom();
    renderHome();
    toast(`「${deck.title}」をよみこみました`);
  } catch (e) {
    toast('よみこめませんでした');
  }
}

/* ---------------- 起動 ---------------- */

function bindFlash() {
  $('#doneBtn').onclick = () => {
    if (!settings.selected.length) return toast('セットをえらんでね');
    renderReady();
    showScreen('ready');
  };
  $('#configBtn').onclick = () => { renderHome(); showScreen('home'); };
  $('#startBtn').onclick = () => {
    document.documentElement.requestFullscreen?.().catch(() => {});
    startPlan();
  };
  $('#exitBtn').onclick = exitFlash;
  $('#pauseBtn').onclick = togglePause;
  $('#card').onclick = togglePause;
  $('#newDeckBtn').onclick = () => openEditor(null);
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').onchange = (e) => { if (e.target.files[0]) importDeck(e.target.files[0]); e.target.value = ''; };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // ほかのアプリに切りかえたら止める（もどったときに早送りにならないように）
      if (run && !run.paused && !settings.manual && !$('#overlay').classList.contains('show')) {
        togglePause();
        run.autoPaused = run.paused;
      }
    } else {
      if (wantAwake) keepAwake(true);
      if (run?.autoPaused && run.paused) togglePause();   // 自動で止めたときだけ、自動で再開
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!$('#flash').classList.contains('active') || $('#overlay').classList.contains('show')) return;
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); togglePause(); }
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'Escape') exitFlash();
  });
}

(async function init() {
  bindSettings();
  bindFlash();
  bindEditor();
  try {
    await loadBuiltin();
  } catch (e) {
    toast('カードデータをよみこめませんでした。サーバーからひらいてね');
    console.error(e);
  }
  await loadCustom();
  const ids = new Set(allDecks().map((d) => d.id));
  const firstOf = (cat) => builtinDecks.find((d) => d.category === cat)?.id;
  settings.selected = [...new Set(settings.selected.map((id) => (ids.has(id) ? id : firstOf(id))).filter(Boolean))];
  saveSettings();
  renderHome();
  // せっていずみなら スタート画面から
  if (settings.selected.length) { renderReady(); showScreen('ready'); } else showScreen('home');
})();

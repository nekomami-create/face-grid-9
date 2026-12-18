import './style.css';
import * as db from './db.js';
import { normalize, place } from './image.js';
import QRCode from 'qrcode';

const $ = (s) => document.querySelector(s);

// 保存する状態。cells[i] = { name, ids: [画像ID...], idx: 表示中の候補 }
const state = { cells: [], showNames: true, mosaic: false, mosaicStrength: 3 };
// 画像ID → { blob, w, h, z, ox, oy, url }
const images = new Map();

let selected = -1;
let mode = null; // 'inbox' | null
let cropping = -1;
// ガイド用。探すを押したマスと、位置調整を済ませたマス（名前で覚える）
const searched = new Set();
const adjusted = new Set();

// ---------- 保存と読み込み ----------

// 変更のたびにすぐ保存する（候補の切り替えは番号が変わったときだけ呼ばれるので軽い）
function saveState() {
  db.set('state', state);
}

function saveImage(id) {
  const { url, ...rec } = images.get(id);
  return db.set('img:' + id, rec);
}

async function load() {
  const saved = await db.get('state');
  if (saved) Object.assign(state, saved);
  for (const c of state.cells) {
    for (const id of c.ids) {
      const rec = await db.get('img:' + id);
      if (rec) images.set(id, { ...rec, url: URL.createObjectURL(rec.blob) });
    }
    c.ids = c.ids.filter((id) => images.has(id));
    c.idx = clampIdx(c, c.idx);
  }
  if (state.cells.length === 9) showMain();
  else showSetup();
  $('#show-names').checked = state.showNames;
  $('#mosaic').checked = state.mosaic;
  $('#mosaic-strength').value = String(state.mosaicStrength);
  syncMosaicUi();
  await checkInbox();
}

const clampIdx = (c, idx) => Math.max(0, Math.min(idx, c.ids.length - 1));

// ---------- 名前入力 ----------

const nameInputs = Array.from({ length: 9 }, (_, i) => {
  const li = document.createElement('li');
  const input = document.createElement('input');
  input.type = 'text';
  input.enterKeyHint = i < 8 ? 'next' : 'done';
  input.placeholder = "名前";
  input.setAttribute('aria-label', `${i + 1}人目の名前`);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (i < 8) nameInputs[i + 1].focus();
    else $('#start').click();
  });
  // 改行区切りのリストを貼り付けたら、この枠から順に振り分ける
  input.addEventListener('paste', (e) => {
    const lines = e.clipboardData.getData('text').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length < 2) return;
    e.preventDefault();
    lines.slice(0, 9 - i).forEach((name, k) => (nameInputs[i + k].value = name));
  });
  li.append(input);
  $('#name-list').append(li);
  return input;
});

function showSetup() {
  $('#setup').hidden = false;
  $('#main').hidden = true;
  nameInputs.forEach((input, i) => (input.value = state.cells[i]?.name ?? ''));
}

$('#start').addEventListener('click', () => {
  const names = nameInputs.map((input) => input.value.trim());
  if (!names.some(Boolean)) return toast('名前を1人以上入れてください');
  state.cells = Array.from({ length: 9 }, (_, i) => ({
    name: names[i],
    ids: state.cells[i]?.ids ?? [],
    idx: state.cells[i]?.idx ?? 0,
  }));
  saveState();
  showMain();
});

$('#edit-names').addEventListener('click', () => {
  endCrop();
  showSetup();
});

// ---------- グリッド ----------

function showMain() {
  $('#setup').hidden = true;
  $('#main').hidden = false;
  renderGrid();
  // 最初は、まだ画像がない最初のマスを選んでおく
  if (selected < 0) {
    const n = nextEmpty(8);
    select(n < 0 ? 0 : n);
  } else {
    updateGuide();
  }
}

function renderGrid() {
  const grid = $('#grid');
  grid.replaceChildren(...state.cells.map((c, i) => renderCell(c, i)));
}

function rerenderCell(i) {
  const old = cellEl(i);
  old.replaceWith(renderCell(state.cells[i], i));
}

const cellEl = (i) => $(`#grid .cell[data-i="${i}"]`);

function applyPlace(img, rec) {
  const p = place(rec);
  img.style.left = p.dx * 100 + '%';
  img.style.top = p.dy * 100 + '%';
  img.style.width = p.dw * 100 + '%';
  img.style.height = p.dh * 100 + '%';
}

function renderCell(c, i) {
  const el = document.createElement('div');
  el.className = 'cell';
  el.dataset.i = i;
  if (i === selected) el.classList.add('selected');
  if (i === cropping) el.classList.add('cropping');

  const track = document.createElement('div');
  track.className = 'track';
  if (!c.ids.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '＋';
    track.append(empty);
  }
  for (const id of c.ids) {
    const slide = document.createElement('div');
    slide.className = 'slide';
    const img = new Image();
    img.src = images.get(id).url;
    img.draggable = false;
    img.alt = c.name;
    applyPlace(img, images.get(id));
    slide.append(img);
    track.append(slide);
  }
  el.append(track);

  if (c.name) {
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = c.name;
    el.append(label);
  }

  const badge = document.createElement('div');
  badge.className = 'badge';
  const updateBadge = () => {
    badge.textContent = `${c.idx + 1}/${c.ids.length}`;
    badge.hidden = c.ids.length < 2;
  };
  updateBadge();
  el.append(badge);

  // フリックで候補を切り替えたら、表示中の番号を覚えておく
  track.addEventListener(
    'scroll',
    () => {
      // 位置調整中は候補を切り替えない
      if (cropping === i) return;
      const w = track.clientWidth;
      if (!w) return;
      const idx = clampIdx(c, Math.round(track.scrollLeft / w));
      if (idx !== c.idx) {
        c.idx = idx;
        updateBadge();
        saveState();
      }
    },
    { passive: true },
  );
  requestAnimationFrame(() => {
    track.scrollLeft = c.idx * track.clientWidth;
  });

  el.addEventListener('click', () => onCellTap(i));
  el.addEventListener('dragover', (e) => e.preventDefault());
  el.addEventListener('drop', (e) => onDrop(e, i));
  attachCropHandlers(el, i);
  attachDragHandlers(el, i);
  return el;
}

function select(i) {
  selected = i;
  document.querySelectorAll('#grid .cell').forEach((el) => {
    el.classList.toggle('selected', Number(el.dataset.i) === i);
  });
  updateGuide();
}

async function onCellTap(i) {
  if (cropping >= 0) return;
  if (mode === 'inbox') {
    setMode(null);
    select(i);
    await importInbox(i);
    return;
  }
  select(i);
}

// ---------- 画像の追加 ----------

async function addImages(i, blobs) {
  const c = state.cells[i];
  let added = 0;
  for (const blob of blobs) {
    try {
      const n = await normalize(blob);
      const id = crypto.randomUUID();
      images.set(id, { ...n, z: 1, ox: 0, oy: 0, url: URL.createObjectURL(n.blob) });
      await saveImage(id);
      c.ids.push(id);
      added++;
    } catch {
      // 読めない形式は飛ばす
    }
  }
  if (!added) return toast('画像を読み込めませんでした');
  c.idx = c.ids.length - 1;
  saveState();
  rerenderCell(i);
  updateGuide();
  toast(`${c.name || 'マス'} に ${added} 枚追加しました`);
}

function needSelection() {
  if (selected >= 0) return false;
  toast('先にマスをタップして選んでください');
  return true;
}

async function pasteFromClipboard(i) {
  try {
    const items = await navigator.clipboard.read();
    const blobs = [];
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) blobs.push(await item.getType(type));
    }
    if (blobs.length) return addImages(i, blobs);
  } catch {
    // 権限がない、または未対応のブラウザ
  }
  toast('クリップボードに画像がありません。検索結果の画像を長押しして「画像をコピー」してください');
}

async function onDrop(e, i) {
  e.preventDefault();
  const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    select(i);
    return addImages(i, files);
  }
  const url = e.dataTransfer.getData('text/uri-list');
  if (url) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        select(i);
        return addImages(i, [await res.blob()]);
      }
    } catch {
      // 相手のサイトが外部からの取得を許していない
    }
  }
  toast('この画像はドロップで取り込めません。画像をコピーして貼り付けてください');
}

// PC で Ctrl+V したとき
document.addEventListener('paste', (e) => {
  if ($('#main').hidden) return;
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  if (needSelection()) return;
  addImages(selected, files);
});

$('#file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length && selected >= 0) await addImages(selected, files);
});

// ---------- ガイド ----------

const filled = (c) => c.ids.length > 0;
// 名前が空で画像もないマスは、使わないマスとして数えない
const needed = (c) => Boolean(c.name) || filled(c);

// 選択中のマスの次から順に、まだ画像がないマスを探す
function nextEmpty(from) {
  for (let k = 1; k <= 9; k++) {
    const j = (from + k) % 9;
    const c = state.cells[j];
    if (needed(c) && !filled(c)) return j;
  }
  return -1;
}

function updateGuide() {
  const head = $('#guide-head');
  const steps = [...document.querySelectorAll('#steps li')];
  const done = state.cells.filter(filled).length;
  const total = state.cells.filter(needed).length;
  if (selected < 0) {
    head.textContent = 'マスをタップして選んでください';
    steps.forEach((li) => li.classList.remove('done', 'current'));
    return;
  }
  const c = state.cells[selected];
  head.innerHTML = '';
  const who = document.createElement('b');
  who.textContent = `${selected + 1}人目　${c.name || '（名前なし）'}`;
  const count = document.createElement('span');
  count.textContent = `${done} / ${total} 人そろった`;
  head.append(who, count);

  const has = filled(c);
  const isDone = [
    has || searched.has(c.name),
    has,
    has && adjusted.has(c.name),
  ];
  let current;
  if (cropping >= 0) current = 3;
  else if (!isDone[0]) current = 1;
  else if (!isDone[1]) current = 2;
  else if (!isDone[2]) current = 3;
  else current = 4;
  steps.forEach((li, k) => {
    li.classList.toggle('done', k < 3 && isDone[k] && current !== k + 1);
    li.classList.toggle('current', current === k + 1);
  });

  const n = nextEmpty(selected);
  const nextBtn = $('#steps [data-act="next"]');
  if (n < 0) {
    $('#next-title').textContent = '書き出す';
    $('#next-desc').textContent = `${total}人そろいました。1枚の画像にまとめます`;
    nextBtn.textContent = '書き出し';
  } else {
    $('#next-title').textContent = '次の人へ';
    $('#next-desc').textContent = `次は ${state.cells[n].name || `${n + 1}番目のマス`}`;
    nextBtn.textContent = '次へ';
  }
  $('#steps [data-act="crop"]').textContent = cropping >= 0 ? '完了' : '位置調整';
}

$('#guide').addEventListener('click', async (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  if (act === 'crop' && cropping >= 0) return endCrop();
  if (needSelection()) return;
  const i = selected;
  const c = state.cells[i];
  switch (act) {
    case 'search': {
      if (!c.name) return toast('このマスには名前がありません');
      const q = encodeURIComponent(c.name);
      window.open(`https://www.google.com/search?tbm=isch&q=${q}`, '_blank');
      searched.add(c.name);
      updateGuide();
      break;
    }
    case 'paste':
      await pasteFromClipboard(i);
      break;
    case 'file':
      $('#file').click();
      break;
    case 'crop':
      startCrop(i);
      break;
    case 'next': {
      endCrop();
      const n = nextEmpty(i);
      if (n < 0) return openExport();
      select(n);
      cellEl(n).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      break;
    }
    case 'remove': {
      if (!c.ids.length) return toast('消す画像がありません');
      if (!confirm('表示中の画像を候補から外しますか？')) return;
      const [id] = c.ids.splice(c.idx, 1);
      URL.revokeObjectURL(images.get(id).url);
      images.delete(id);
      await db.del('img:' + id);
      c.idx = clampIdx(c, c.idx);
      saveState();
      rerenderCell(i);
      updateGuide();
      break;
    }
  }
});

function setMode(m) {
  mode = m;
  if (!m) hideBanner();
}

// ---------- 長押しドラッグでマスを入れ替え ----------

const LONG_PRESS_MS = 350;
let drag = null; // { from, ghost, offX, offY, over, rects }

function attachDragHandlers(el, i) {
  let timer = null;
  let start = null;

  const cancelWait = () => {
    clearTimeout(timer);
    timer = null;
    start = null;
  };

  el.addEventListener('pointerdown', (e) => {
    if (cropping >= 0 || drag || e.button > 0) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    if (e.pointerType === 'mouse') return; // マウスは少し動かした時点で始める
    timer = setTimeout(() => {
      timer = null;
      beginDrag(i, el, start);
    }, LONG_PRESS_MS);
  });
  el.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id || drag) return;
    const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
    if (e.pointerType === 'mouse' && e.buttons === 1 && moved > 6) {
      beginDrag(i, el, start);
    } else if (e.pointerType !== 'mouse' && moved > 10) {
      cancelWait(); // フリックで候補を切り替える動き
    }
  });
  el.addEventListener('pointerup', cancelWait);
  el.addEventListener('pointercancel', () => {
    if (!drag) cancelWait();
  });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

function beginDrag(from, el, start) {
  if (cropping >= 0) return;
  select(from);
  const rect = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.classList.add('ghost');
  ghost.classList.remove('selected');
  Object.assign(ghost.style, {
    left: rect.left + 'px',
    top: rect.top + 'px',
    width: rect.width + 'px',
    height: rect.height + 'px',
  });
  document.body.append(ghost);
  // クローンはスクロール位置を引き継がないので合わせる
  const t = ghost.querySelector('.track');
  t.scrollLeft = el.querySelector('.track').scrollLeft;
  el.classList.add('lifted');
  navigator.vibrate?.(15);
  const rects = [...document.querySelectorAll('#grid .cell')].map((c) => c.getBoundingClientRect());
  drag = { from, ghost, offX: start.x - rect.left, offY: start.y - rect.top, over: from, rects, pointerId: start.id };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragEnd);
}

// 指でつかんでいる間はページを縦スクロールさせない
document.addEventListener(
  'touchmove',
  (e) => {
    if (drag) e.preventDefault();
  },
  { passive: false },
);

function cellIndexAt(x, y) {
  return drag.rects.findIndex((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
}

function onDragMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.ghost.style.left = e.clientX - drag.offX + 'px';
  drag.ghost.style.top = e.clientY - drag.offY + 'px';
  const over = cellIndexAt(e.clientX, e.clientY);
  if (over === drag.over) return;
  // 前に重ねていたマスを元の位置へ戻す
  if (drag.over !== drag.from) {
    const prev = cellEl(drag.over);
    prev.style.transform = '';
    prev.classList.remove('drop-target');
  }
  drag.over = over < 0 ? drag.from : over;
  if (drag.over !== drag.from) {
    // 重ねたマスを、持ち上げたマスの位置へ滑らせて入れ替え後を見せる
    const a = drag.rects[drag.over];
    const b = drag.rects[drag.from];
    const target = cellEl(drag.over);
    target.style.transform = `translate(${b.left - a.left}px, ${b.top - a.top}px)`;
    target.classList.add('drop-target');
  }
}

function onDragEnd(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  window.removeEventListener('pointercancel', onDragEnd);
  const { from, over, ghost, rects } = drag;
  // つかんでいたマスを落とす先へ吸い付かせてから確定する
  const dest = rects[over];
  ghost.classList.add('dropping');
  ghost.style.left = dest.left + 'px';
  ghost.style.top = dest.top + 'px';
  setTimeout(() => {
    ghost.remove();
    drag = null;
    if (over !== from) {
      const cells = state.cells;
      [cells[from], cells[over]] = [cells[over], cells[from]];
      saveState();
      selected = over;
    }
    renderGrid();
    updateGuide();
  }, 160);
}

// ---------- 位置調整 ----------

function startCrop(i) {
  const c = state.cells[i];
  if (!c.ids.length) return toast('先に画像を追加してください');
  setMode(null);
  cropping = i;
  cellEl(i).classList.add('cropping');
  const zoom = document.createElement('div');
  zoom.className = 'zoom';
  const range = document.createElement('input');
  range.type = 'range';
  range.id = 'zoom';
  range.min = '1';
  range.max = String(MAX_ZOOM);
  range.step = '0.01';
  range.value = String(images.get(c.ids[c.idx]).z);
  range.setAttribute('aria-label', '拡大率');
  range.addEventListener('input', () => setZoom(i, Number(range.value)));
  const small = document.createElement('span');
  small.textContent = '縮小';
  const big = document.createElement('span');
  big.textContent = '拡大';
  zoom.append(small, range, big);
  showBanner('ドラッグで移動。大きさはスライダーかピンチで', [['完了', endCrop]], zoom);
  updateGuide();
}

const MAX_ZOOM = 6;

// 拡大率と位置を変えて、マスの表示とスライダーをそろえる
function moveImage(i, z, ox, oy) {
  const c = state.cells[i];
  const rec = images.get(c.ids[c.idx]);
  const p = place(rec, z, ox, oy);
  rec.z = z;
  rec.ox = p.ox;
  rec.oy = p.oy;
  const img = cellEl(i)?.querySelectorAll('.slide img')[c.idx];
  if (img) applyPlace(img, rec);
  const range = $('#zoom');
  if (range && Number(range.value) !== z) range.value = String(z);
}

function setZoom(i, z) {
  const c = state.cells[i];
  const rec = images.get(c.ids[c.idx]);
  moveImage(i, Math.max(1, Math.min(MAX_ZOOM, z)), rec.ox, rec.oy);
}

function endCrop() {
  if (cropping < 0) return;
  const i = cropping;
  const c = state.cells[i];
  cropping = -1;
  cellEl(i)?.classList.remove('cropping');
  hideBanner();
  saveImage(c.ids[c.idx]);
  adjusted.add(c.name);
  // 位置調整中にずれたスクロール位置を戻す
  rerenderCell(i);
  updateGuide();
}

function attachCropHandlers(el, i) {
  const pts = new Map();
  let base = null;

  const current = () => {
    const c = state.cells[i];
    return { rec: images.get(c.ids[c.idx]), img: el.querySelectorAll('.slide img')[c.idx] };
  };
  const begin = () => {
    const { rec } = current();
    base = { pts: new Map(pts), z: rec.z, ox: rec.ox, oy: rec.oy };
  };
  const apply = (z, ox, oy) => moveImage(i, z, ox, oy);

  el.addEventListener('pointerdown', (e) => {
    if (cropping !== i) return;
    el.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    begin();
  });
  el.addEventListener('pointermove', (e) => {
    if (cropping !== i || !pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const size = el.clientWidth;
    const now = [...pts.values()];
    const was = [...pts.keys()].map((k) => base.pts.get(k));
    if (was.some((p) => !p)) return begin();
    const mid = (a) => ({
      x: a.reduce((s, p) => s + p.x, 0) / a.length,
      y: a.reduce((s, p) => s + p.y, 0) / a.length,
    });
    const m1 = mid(now);
    const m0 = mid(was);
    let z = base.z;
    if (now.length >= 2) {
      const d = (a) => Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
      z = Math.max(1, Math.min(MAX_ZOOM, (base.z * d(now)) / Math.max(1, d(was))));
    }
    apply(z, base.ox + (m1.x - m0.x) / size, base.oy + (m1.y - m0.y) / size);
  });
  const up = (e) => {
    if (!pts.delete(e.pointerId)) return;
    if (pts.size) begin();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener(
    'wheel',
    (e) => {
      if (cropping !== i) return;
      e.preventDefault();
      setZoom(i, current().rec.z * Math.exp(-e.deltaY * 0.002));
    },
    { passive: false },
  );
}

// ---------- 共有で受け取った画像 ----------

async function checkInbox() {
  const ks = await db.keys('inbox:');
  if (new URLSearchParams(location.search).has('shared')) {
    history.replaceState(null, '', location.pathname);
  }
  if (!ks.length || $('#main').hidden) return;
  mode = 'inbox';
  showBanner(`共有された画像が ${ks.length} 枚あります。入れるマスをタップしてください`, [
    ['捨てる', async () => {
      for (const k of ks) await db.del(k);
      setMode(null);
    }],
  ]);
}

async function importInbox(i) {
  const ks = await db.keys('inbox:');
  const blobs = [];
  for (const k of ks) {
    blobs.push(await db.get(k));
    await db.del(k);
  }
  if (blobs.length) await addImages(i, blobs);
}

// ---------- 書き出し ----------

async function renderExport() {
  const S = 1080;
  const gap = 6;
  const cs = (S - gap * 2) / 3;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, S, S);

  for (let i = 0; i < 9; i++) {
    const c = state.cells[i];
    const x = (i % 3) * (cs + gap);
    const y = Math.floor(i / 3) * (cs + gap);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, cs, cs);
    ctx.clip();
    const id = c.ids[c.idx];
    if (id) {
      const rec = images.get(id);
      const bmp = await createImageBitmap(rec.blob);
      const p = place(rec);
      if (state.mosaic) {
        drawMosaic(ctx, bmp, p, x, y, cs, state.mosaicStrength);
      } else {
        ctx.drawImage(bmp, x + p.dx * cs, y + p.dy * cs, p.dw * cs, p.dh * cs);
      }
      bmp.close?.();
    } else {
      ctx.fillStyle = '#e5e5e5';
      ctx.fillRect(x, y, cs, cs);
    }
    if (state.mosaic && c.name) {
      drawBigName(ctx, c.name, x, y, cs);
    } else if (state.showNames && c.name) {
      const g = ctx.createLinearGradient(0, y + cs * 0.7, 0, y + cs);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.65)');
      ctx.fillStyle = g;
      ctx.fillRect(x, y + cs * 0.7, cs, cs * 0.3);
      let size = cs * 0.08;
      ctx.font = `bold ${size}px system-ui, sans-serif`;
      const maxW = cs * 0.9;
      const w = ctx.measureText(c.name).width;
      if (w > maxW) {
        size *= maxW / w;
        ctx.font = `bold ${size}px system-ui, sans-serif`;
      }
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(c.name, x + cs / 2, y + cs - cs * 0.06);
    }
    ctx.restore();
  }
  return new Promise((r) => canvas.toBlob(r, 'image/png'));
}

// 写真をいったん粗い解像度に縮めてから、なめらかに引き伸ばす。
// strength 1〜10 で、ブロックの大きさがマス幅の 1/90〜1/12 になる
function drawMosaic(ctx, bmp, p, x, y, cs, strength) {
  const blocks = Math.round(90 - (strength - 1) * (78 / 9));
  const cell = document.createElement('canvas');
  cell.width = cell.height = Math.round(cs);
  const cctx = cell.getContext('2d');
  cctx.drawImage(bmp, p.dx * cs, p.dy * cs, p.dw * cs, p.dh * cs);
  let step = document.createElement('canvas');
  step.width = step.height = blocks;
  step.getContext('2d').drawImage(cell, 0, 0, blocks, blocks);
  // 2倍ずつなめらかに引き伸ばして、ブロックの境界をぼかす
  while (step.width * 2 < cs) {
    const next = document.createElement('canvas');
    next.width = next.height = step.width * 2;
    const nctx = next.getContext('2d');
    nctx.imageSmoothingQuality = 'high';
    nctx.drawImage(step, 0, 0, next.width, next.height);
    step = next;
  }
  ctx.save();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(step, x, y, cs, cs);
  ctx.restore();
  // 名前が読みやすいよう少しだけ暗くする
  ctx.fillStyle = 'rgba(0,0,0,0.18)';
  ctx.fillRect(x, y, cs, cs);
}

// マスの中央に、縁取り付きの大きな名前を置く。（ ）の部分は2行目に小さく
function drawBigName(ctx, name, x, y, cs) {
  const m = name.match(/^(.+?)\s*[（(](.+)[）)]\s*$/);
  const lines = m ? [m[1], `（${m[2]}）`] : [name];
  const sizes = m ? [cs * 0.17, cs * 0.09] : [cs * 0.17];
  const maxW = cs * 0.88;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const fitted = lines.map((text, k) => {
    let size = sizes[k];
    ctx.font = `900 ${size}px system-ui, sans-serif`;
    const w = ctx.measureText(text).width;
    if (w > maxW) size *= maxW / w;
    return { text, size };
  });
  const gapY = cs * 0.03;
  const total = fitted.reduce((s, f) => s + f.size, 0) + gapY * (fitted.length - 1);
  let cy = y + cs / 2 - total / 2;
  for (const { text, size } of fitted) {
    ctx.font = `900 ${size}px system-ui, sans-serif`;
    const ty = cy + size / 2;
    ctx.lineWidth = Math.max(3, size * 0.16);
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.strokeText(text, x + cs / 2, ty);
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x + cs / 2, ty);
    cy += size + gapY;
  }
  ctx.restore();
}

// モザイク中は名前を必ず大きく入れるので、通常の名前のチェックは使えなくする
function syncMosaicUi() {
  $('#mosaic-level').hidden = !state.mosaic;
  $('#show-names').disabled = state.mosaic;
  $('#show-names').closest('label').classList.toggle('disabled', state.mosaic);
}

$('#mosaic').addEventListener('change', async (e) => {
  state.mosaic = e.target.checked;
  syncMosaicUi();
  saveState();
  await refreshExport();
});

let strengthTimer;
$('#mosaic-strength').addEventListener('input', (e) => {
  state.mosaicStrength = Number(e.target.value);
  clearTimeout(strengthTimer);
  strengthTimer = setTimeout(() => {
    saveState();
    refreshExport();
  }, 120);
});

let exportBlob;
async function refreshExport() {
  exportBlob = await renderExport();
  const prev = $('#export-preview');
  if (prev.src) URL.revokeObjectURL(prev.src);
  prev.src = URL.createObjectURL(exportBlob);
  const file = new File([exportBlob], 'x.png', { type: 'image/png' });
  const canShare = Boolean(navigator.canShare?.({ files: [file] }));
  $('#share').hidden = !canShare;
  $('#dl').textContent = canPickSave ? '保存先を選んで保存' : 'ダウンロード';
  $('#save-hint').textContent = canPickSave
    ? '保存するときに、フォルダとファイル名を選べます'
    : canShare
      ? '保存先を選ぶときは「共有」から「ファイルに保存」や Google ドライブ、写真アプリを選んでください。「ダウンロード」はいつものダウンロードフォルダに入ります'
      : '「ダウンロード」はいつものダウンロードフォルダに入ります。ブラウザの設定で「保存前に保存場所を確認する」をオンにすると、毎回選べます';
}

// 保存先を選ぶ画面を出せるブラウザか（PC の Chrome や Edge など）
const canPickSave = 'showSaveFilePicker' in window;

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function fileName() {
  const raw = $('#file-name').value.trim().replace(/\.png$/i, '');
  const safe = raw.replace(/[\\/:*?"<>|]/g, '_') || `9人選べ_${today()}`;
  return safe + '.png';
}

function download(name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(exportBlob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function openExport() {
  endCrop();
  await refreshExport();
  if (!$('#file-name').value) $('#file-name').value = `9人選べ_${today()}`;
  $('#export-dialog').showModal();
}
$('#show-names').addEventListener('change', async (e) => {
  state.showNames = e.target.checked;
  saveState();
  await refreshExport();
});
$('#dl').addEventListener('click', async () => {
  const name = fileName();
  if (!canPickSave) return download(name);
  try {
    const handle = await window.showSaveFilePicker({
      id: 'nine-export',
      suggestedName: name,
      startIn: 'pictures',
      types: [{ description: 'PNG 画像', accept: { 'image/png': ['.png'] } }],
    });
    const w = await handle.createWritable();
    await w.write(exportBlob);
    await w.close();
    toast(`${handle.name} を保存しました`);
  } catch (e) {
    if (e.name === 'AbortError') return; // 保存先の画面で取り消した
    download(name);
  }
});
$('#share').addEventListener('click', async () => {
  const file = new File([exportBlob], fileName(), { type: 'image/png' });
  try {
    await navigator.share({ files: [file] });
  } catch {
    // キャンセルされた
  }
});
$('#close-export').addEventListener('click', () => $('#export-dialog').close());

// ---------- アクセス先の QR コード ----------

// 共有で受け取ったときの ?shared などは付けず、アプリの入口の URL にする
const appUrl = () => location.origin + location.pathname;

document.querySelectorAll('.qr-open').forEach((btn) =>
  btn.addEventListener('click', async () => {
    const url = appUrl();
    $('#qr-image').src = await QRCode.toDataURL(url, {
      width: 480,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#111111', light: '#ffffff' },
    });
    $('#qr-url').textContent = url;
    $('#qr-dialog').showModal();
  }),
);
$('#qr-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(appUrl());
    toast('URLをコピーしました');
  } catch {
    toast('コピーできませんでした');
  }
});
$('#qr-close').addEventListener('click', () => $('#qr-dialog').close());
// 外側をタップしても閉じる
$('#qr-dialog').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

// ---------- バナーとトースト ----------

function showBanner(text, buttons = [], extra = null) {
  const b = $('#banner');
  b.replaceChildren();
  const span = document.createElement('span');
  span.textContent = text;
  b.append(span);
  if (extra) b.append(extra);
  for (const [label, fn] of buttons) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.addEventListener('click', fn);
    b.append(btn);
  }
  b.hidden = false;
}

function hideBanner() {
  $('#banner').hidden = true;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  // 書き出し画面を開いているときは、その上に出す
  const dialog = [...document.querySelectorAll('dialog')].find((d) => d.open);
  (dialog ?? document.body).append(t);
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

// ---------- 起動 ----------

// 画面の回転などでマスの幅が変わったら、表示中の候補の位置に戻す
window.addEventListener('resize', () => {
  document.querySelectorAll('#grid .cell').forEach((el) => {
    const c = state.cells[Number(el.dataset.i)];
    const track = el.querySelector('.track');
    track.scrollLeft = c.idx * track.clientWidth;
  });
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
load();

// 画面の動き（写真の読み込み・表示・保存）
import { estimateIlluminant, computeGains, applyGains, estimateCCT, skinGuard, sampleIlluminant } from './wb.js';

const DEFAULT = { strength: 85, temp: 0, tint: 0, skin: true };
const PREVIEW_MAX = 1600;        // 画面表示用の大きさ（長い辺）
const ESTIMATE_MAX = 400;        // 光源を推定するときの大きさ
const MAX_PIXELS = 16_000_000;   // iPhone の Safari で扱える画像の大きさの上限

const $ = (id) => document.getElementById(id);
const el = {
  empty: $('empty'), editor: $('editor'), pick: $('pick'), add: $('add'), file: $('file'),
  stage: $('stage'), view: $('view'), orig: $('orig'), split: $('split'), busy: $('busy'),
  info: $('info'), strip: $('strip'), toast: $('toast'),
  strength: $('strength'), temp: $('temp'), tint: $('tint'),
  vStrength: $('v-strength'), vTemp: $('v-temp'), vTint: $('v-tint'),
  skin: $('skin'), eyedrop: $('eyedrop'), marker: $('marker'),
  reset: $('reset'), applyAll: $('applyAll'), save: $('save'), saveAll: $('saveAll'),
};

const items = [];
let cur = -1;
let splitPos = 0.5;
let picking = false; // スポイトで場所を選んでいるところ
const ready = new Map(); // 保存用に作った画像のとっておき（key → File）

// ---------- 読み込み ----------
el.pick.onclick = el.add.onclick = () => el.file.click();
el.file.onchange = async () => {
  const files = [...el.file.files];
  el.file.value = '';
  if (!files.length) return;
  el.empty.hidden = true; el.editor.hidden = false; el.add.hidden = false;
  busy(true);
  let failed = 0;
  for (const f of files) {
    try {
      const item = await loadItem(f);
      items.push(item);
      addThumb(item, items.length - 1);
      if (cur < 0 || f === files[0]) select(items.length - 1);
    } catch (e) { console.error(e); failed++; }
  }
  busy(false);
  if (!items.length) { el.empty.hidden = false; el.editor.hidden = true; el.add.hidden = true; }
  updateMulti();
  if (failed) toast(`${failed}枚の写真を読み込めませんでした（対応していない形式の可能性があります）`);
};

async function loadItem(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode(); // 縦横の向き（Exif）はブラウザが反映してくれる
  const w = img.naturalWidth, h = img.naturalHeight;

  const preview = drawScaled(img, w, h, PREVIEW_MAX);
  const small = drawScaled(img, w, h, ESTIMATE_MAX);
  const smallData = small.getContext('2d').getImageData(0, 0, small.width, small.height).data;
  const est = estimateIlluminant(smallData);
  const skin = skinGuard(smallData, est);
  const thumb = drawScaled(img, w, h, 160);
  return {
    file, url, img, w, h, est, skin, cct: estimateCCT(est),
    pick: null, // スポイトで選んだ場所 { x, y（0〜1）, est }
    previewData: preview.getContext('2d').getImageData(0, 0, preview.width, preview.height),
    thumbUrl: thumb.toDataURL('image/jpeg', 0.8),
    opt: { ...DEFAULT },
  };
}

function drawScaled(img, w, h, maxSide) {
  const s = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

// ---------- 一覧 ----------
function addThumb(item, i) {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('aria-label', `${i + 1}枚目`);
  b.innerHTML = `<img alt="" src="${item.thumbUrl}">`;
  b.onclick = () => select(i);
  el.strip.appendChild(b);
}

function updateMulti() {
  const many = items.length > 1;
  el.strip.hidden = !many;
  el.applyAll.hidden = !many;
  el.saveAll.hidden = !many;
}

function select(i) {
  cur = i;
  setPicking(false);
  [...el.strip.children].forEach((b, k) => b.setAttribute('aria-current', String(k === i)));
  const it = items[i];
  const { width, height } = it.previewData;
  el.view.width = el.orig.width = width;
  el.view.height = el.orig.height = height;
  el.orig.getContext('2d').putImageData(it.previewData, 0, 0);
  syncSliders();
  render();
  showInfo(it);
}

function showInfo(it) {
  if (it.pick) {
    const k = Math.round(estimateCCT(it.pick.est) / 100) * 100;
    el.info.innerHTML = `<span class="ok">タップした場所を白・グレーの基準にして補正しています</span><span>その場所の光の色：<b>約 ${k.toLocaleString()}K</b></span>`;
    return;
  }
  const k = Math.round(it.cct / 100) * 100;
  let kind = '';
  if (k < 3300) kind = '電球のような光';
  else if (k < 4300) kind = '夕方・暖かい照明';
  else if (k < 5600) kind = '朝夕・昼白色の照明';
  else if (k < 7200) kind = '日中の太陽光に近い';
  else if (k < 9000) kind = '曇りの日の光';
  else kind = '日陰・青っぽい光';
  const low = it.est.confidence < 0.05 ? '<span>白っぽい部分が少ない写真のため、推定はおおまかです</span>' : '';
  const adj = it.opt.skin && it.skin.found && Math.abs(it.skin.dT) + Math.abs(it.skin.dM) > 0.03
    ? '<span class="ok">人物の肌が自然な色になるよう調整しました</span>' : '';
  el.info.innerHTML = `<span>推定した光の色：<b>約 ${k.toLocaleString()}K</b>（${kind}）</span>${adj}${adj ? '' : low}`;
}

// ---------- 調整 ----------
function syncSliders() {
  const o = items[cur].opt;
  el.strength.value = o.strength; el.temp.value = o.temp; el.tint.value = o.tint;
  el.skin.checked = o.skin; el.skin.disabled = !!items[cur].pick;
  labels();
}
function labels() {
  const o = items[cur].opt;
  el.vStrength.textContent = `${o.strength}%`;
  el.vTemp.textContent = o.temp > 0 ? `+${o.temp}` : `${o.temp}`;
  el.vTint.textContent = o.tint > 0 ? `+${o.tint}` : `${o.tint}`;
}
for (const key of ['strength', 'temp', 'tint']) {
  el[key].addEventListener('input', () => {
    if (cur < 0) return;
    items[cur].opt[key] = Number(el[key].value);
    labels();
    scheduleRender();
  });
}
el.skin.addEventListener('change', () => {
  if (cur < 0) return;
  items[cur].opt.skin = el.skin.checked;
  render(); showInfo(items[cur]);
});
el.reset.onclick = () => {
  if (cur < 0) return;
  const it = items[cur];
  it.opt = { ...DEFAULT }; it.pick = null;
  setPicking(false); syncSliders(); render(); showInfo(it);
};
el.applyAll.onclick = () => {
  if (cur < 0) return;
  for (const it of items) it.opt = { ...items[cur].opt };
  toast(`${items.length}枚すべてに同じ調整をしました`);
};

const gainsOf = (it) => {
  const o = { strength: it.opt.strength / 100, temp: it.opt.temp, tint: it.opt.tint };
  if (it.pick) return computeGains(it.pick.est, { ...o, exact: true });
  return computeGains(it.est, { ...o, skin: it.opt.skin ? it.skin : null });
};

let raf = 0;
function scheduleRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function render() {
  const it = items[cur];
  const out = new ImageData(new Uint8ClampedArray(it.previewData.data), it.previewData.width, it.previewData.height);
  applyGains(out.data, gainsOf(it));
  el.view.getContext('2d').putImageData(out, 0, 0);
  layoutSplit();
}

// ---------- 補正前・補正後の見比べ ----------
function layoutSplit() {
  const r = el.view.getBoundingClientRect();
  el.orig.style.width = `${r.width}px`;
  el.orig.style.height = `${r.height}px`;
  const sr = el.stage.getBoundingClientRect();
  const x = r.left - sr.left + r.width * splitPos;
  el.split.style.left = `${x - 1}px`;
  el.orig.style.clipPath = `inset(0 ${(1 - splitPos) * 100}% 0 0)`;
  const p = items[cur].pick;
  el.marker.hidden = !p;
  if (p) {
    el.marker.style.left = `${r.left - sr.left + r.width * p.x}px`;
    el.marker.style.top = `${r.top - sr.top + r.height * p.y}px`;
  }
}

// ---------- スポイト ----------
function setPicking(on) {
  picking = on;
  el.eyedrop.setAttribute('aria-pressed', String(on));
  el.eyedrop.textContent = on ? '写真の白・グレーの所をタップ（やめる）' : 'スポイト：白い所をタップして補正';
  el.stage.classList.toggle('picking', on);
}
el.eyedrop.onclick = () => {
  if (cur < 0) return;
  setPicking(!picking);
  if (picking) toast('白い服・壁・紙など、本来は白やグレーの所をタップしてください');
};
function pickAt(e) {
  const it = items[cur];
  const r = el.view.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  const { width, height, data } = it.previewData;
  const est = sampleIlluminant(data, width, height, x * width, y * height, Math.max(2, Math.min(width, height) * 0.012));
  setPicking(false);
  el.toast.hidden = true;
  if (!est) { toast('明るすぎる（白く飛んでいる）か暗すぎる場所です。別の場所を選んでください'); return; }
  it.pick = { x, y, est };
  it.opt.strength = 100; // 選んだ場所がちょうど白・グレーになるように
  syncSliders(); render(); showInfo(it);
}
new ResizeObserver(() => { if (cur >= 0) layoutSplit(); }).observe(el.view);

let dragging = false;
function moveSplit(e) {
  const r = el.view.getBoundingClientRect();
  splitPos = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  layoutSplit();
}
el.stage.addEventListener('pointerdown', (e) => {
  if (picking) { pickAt(e); return; }
  dragging = true; el.stage.setPointerCapture(e.pointerId); moveSplit(e); });
el.stage.addEventListener('pointermove', (e) => { if (dragging) moveSplit(e); });
el.stage.addEventListener('pointerup', () => { dragging = false; });
el.stage.addEventListener('pointercancel', () => { dragging = false; });

// ---------- 保存 ----------
const keyOf = (it) => `${items.indexOf(it)}:${JSON.stringify(it.opt)}:${it.pick ? `${it.pick.x},${it.pick.y}` : ''}`;

async function exportItem(it) {
  const key = keyOf(it);
  if (ready.has(key)) return ready.get(key);
  const s = Math.min(1, Math.sqrt(MAX_PIXELS / (it.w * it.h)));
  const c = document.createElement('canvas');
  c.width = Math.round(it.w * s); c.height = Math.round(it.h * s);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(it.img, 0, 0, c.width, c.height);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  applyGains(data.data, gainsOf(it));
  ctx.putImageData(data, 0, 0);
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/jpeg', 0.93));
  c.width = c.height = 0; // メモリをすぐ返す
  const base = it.file.name.replace(/\.[^.]+$/, '') || 'photo';
  const file = new File([blob], `${base}_wb.jpg`, { type: 'image/jpeg' });
  ready.set(key, file);
  return file;
}

async function saveFiles(list) {
  busy(true);
  let files;
  try {
    files = [];
    for (const it of list) files.push(await exportItem(it));
  } catch (e) {
    console.error(e); busy(false);
    toast('保存用の画像を作れませんでした'); return;
  }
  busy(false);

  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return; // 自分でキャンセルした
      if (e.name === 'NotAllowedError') {
        // 処理に時間がかかり、iPhoneがボタン操作と見なさなくなった場合
        toast('準備ができました。もう一度ボタンを押してください');
        return;
      }
      console.error(e);
    }
  }
  // 共有が使えないとき（パソコンなど）はダウンロード
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
}
el.save.onclick = () => { if (cur >= 0) saveFiles([items[cur]]); };
el.saveAll.onclick = () => saveFiles(items);

// ---------- その他 ----------
function busy(on) { el.busy.hidden = !on; el.save.disabled = el.saveAll.disabled = on; }
let toastTimer = 0;
function toast(msg) {
  el.toast.textContent = msg; el.toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3500);
}

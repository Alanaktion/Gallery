'use strict';

let dirPath = '';       // current directory (relative from root, no leading/trailing slash)
let dirMedia = [];      // [{name, type}] in current directory
let mediaIdx = 0;       // index of current fullscreen item
let navToken = 0;       // guards against stale navigate() responses
let browseModified = false;  // true when a fav/delete happened in fullscreen
let savedScrollY = 0;
let fsHistoryPushed = false; // true when a fullscreen history entry is on the stack

// Persist view mode and fit mode
let viewMode = localStorage.getItem('galleryView') || 'grid';
let fitMode  = localStorage.getItem('galleryFit')  || 'scale-down';

// ── Path helpers ────────────────────────────────────────────

function joinPath(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a + '/' + b;
}

function encPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

function inFavDir() {
  return dirPath.split('/').pop() === 'fav';
}

function inTrashDir() {
  return dirPath.split('/').pop() === 'trash';
}

// ── View toggle ─────────────────────────────────────────────

function setViewMode(mode) {
  viewMode = mode;
  localStorage.setItem('galleryView', mode);
  document.getElementById('btn-grid-view').classList.toggle('active', mode === 'grid');
  document.getElementById('btn-list-view').classList.toggle('active', mode === 'list');
}

document.getElementById('btn-grid-view').addEventListener('click', () => {
  if (viewMode !== 'grid') { setViewMode('grid'); renderMedia(lastData); }
});
document.getElementById('btn-list-view').addEventListener('click', () => {
  if (viewMode !== 'list') { setViewMode('list'); renderMedia(lastData); }
});

// ── Fit-mode toggle ──────────────────────────────────────────

// 'contain' scales images up to fill the viewport; 'scale-down' only shrinks them
if (fitMode !== 'contain') fitMode = 'scale-down';

function applyFitMode() {
  document.getElementById('fs-img').style.objectFit = fitMode;
  document.getElementById('fs-vid').style.objectFit = fitMode;
  fsPeek.style.objectFit = fitMode;
  document.getElementById('btn-fit').classList.toggle('active', fitMode === 'contain');
  clearTimeout(zoomTimer);
  setZoom(false);
  resetTouch();
}

function toggleFitMode() {
  fitMode = fitMode === 'scale-down' ? 'contain' : 'scale-down';
  localStorage.setItem('galleryFit', fitMode);
  applyFitMode();
}

document.getElementById('btn-fit').addEventListener('click', toggleFitMode);

// ── Click-to-zoom (actual size) with panning ────────────────

const fsStage = document.getElementById('fs-stage');
const fsImg = document.getElementById('fs-img');
const fsPeek = document.getElementById('fs-peek');
let zoomed = false;
let zoomTimer = null;
let drag = null;  // {x, y, left, top, moved} while a mouse drag-pan is in progress

// Scale the image is currently rendered at when not zoomed
function fitScale() {
  const nw = fsImg.naturalWidth, nh = fsImg.naturalHeight;
  if (!nw || !nh) return 1;
  const fit = Math.min(fsStage.clientWidth / nw, fsStage.clientHeight / nh);
  return fitMode === 'scale-down' ? Math.min(1, fit) : fit;
}

function updateZoomable() {
  fsImg.classList.toggle('zoomable', !zoomed && Math.abs(fitScale() - 1) > 0.001);
}

// Toggle actual size, keeping the clicked point under the cursor when zooming in
function setZoom(on, clientX, clientY) {
  if (on && !fsImg.classList.contains('zoomable')) return;
  if (on === zoomed) { updateZoomable(); return; }

  let fx = 0, fy = 0, ox = 0, oy = 0;
  if (on && clientX != null) {
    const rect = fsStage.getBoundingClientRect();
    const s = fitScale();
    ox = clientX - rect.left;
    oy = clientY - rect.top;
    // Position of the click in image pixels, accounting for object-fit centering
    fx = (ox - (rect.width - fsImg.naturalWidth * s) / 2) / s;
    fy = (oy - (rect.height - fsImg.naturalHeight * s) / 2) / s;
    fx = Math.max(0, Math.min(fsImg.naturalWidth, fx));
    fy = Math.max(0, Math.min(fsImg.naturalHeight, fy));
  }

  zoomed = on;
  fsStage.classList.toggle('zoomed', on);
  fsStage.classList.remove('dragging');
  drag = null;
  if (on) {
    fsStage.scrollLeft = fsImg.offsetLeft + fx - ox;
    fsStage.scrollTop = fsImg.offsetTop + fy - oy;
  } else {
    fsStage.scrollLeft = fsStage.scrollTop = 0;
  }
  updateZoomable();
}

fsImg.addEventListener('load', updateZoomable);
window.addEventListener('resize', updateZoomable);

fsImg.addEventListener('click', e => {
  if (e.button !== 0 || isTouch()) return;
  if (drag && drag.moved) { drag = null; return; }
  drag = null;
  // Delay so a double-click (browser fullscreen) doesn't also toggle zoom
  clearTimeout(zoomTimer);
  if (e.detail > 1) return;
  const { clientX, clientY } = e;
  zoomTimer = setTimeout(() => setZoom(!zoomed, clientX, clientY), 250);
});

fsImg.addEventListener('pointerdown', e => {
  if (!zoomed || e.button !== 0 || e.pointerType !== 'mouse') return;
  drag = { x: e.clientX, y: e.clientY, left: fsStage.scrollLeft, top: fsStage.scrollTop, moved: false };
  fsImg.setPointerCapture(e.pointerId);
});

fsImg.addEventListener('pointermove', e => {
  if (!drag || !fsImg.hasPointerCapture(e.pointerId)) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true;
  fsStage.classList.add('dragging');
  fsStage.scrollLeft = drag.left - dx;
  fsStage.scrollTop = drag.top - dy;
});

fsImg.addEventListener('pointerup', () => fsStage.classList.remove('dragging'));
fsImg.addEventListener('pointercancel', () => { fsStage.classList.remove('dragging'); drag = null; });

// ── Touch gestures ──────────────────────────────────────────
// Swipe left/right to browse, up to fav, down to trash. Tap toggles the
// controls, double-tap and pinch zoom. Mouse behaviour is handled elsewhere.

const SLOP_PX = 10;        // movement before a touch stops being a tap
const EDGE_PX = 24;        // leave edge swipes to the system back gesture
const SWIPE_ACT_PX = 120;  // vertical distance that commits fav/trash
const DOUBLE_TAP_MS = 300;

let lastPointerType = 'mouse';
window.addEventListener('pointerdown', e => { lastPointerType = e.pointerType; }, true);
const isTouch = () => lastPointerType !== 'mouse';

const pointers = new Map();  // active touches on the stage: id → {x, y}
let gesture = null;          // {x, y, time, panX, panY, axis, moved, noSwipe}
let scale = 1, panX = 0, panY = 0;  // touch zoom, as a CSS transform
let lastTap = null, tapTimer = null;
let settling = false;  // a committed swipe is finishing its slide

const fsMedia = () => {
  const vid = document.getElementById('fs-vid');
  return vid.style.display === 'block' ? vid : fsImg;
};

let peekDir = 0;  // which side the neighbour is on: 1 = next (right), -1 = previous, 0 = hidden

function hidePeek() {
  peekDir = 0;
  fsPeek.style.display = 'none';
  fsPeek.classList.remove('snapping');
  fsPeek.style.transform = '';
}

// Show the neighbour in direction `dir` (1 next, -1 prev) offset by the drag distance
function movePeek(dir, x) {
  const item = dirMedia[mediaIdx + dir];
  if (!item || item.type !== 'image') { hidePeek(); return; }
  const src = mediaHref(item.name);
  if (fsPeek.getAttribute('src') !== src) fsPeek.src = src;
  peekDir = dir;
  fsPeek.classList.remove('snapping');
  fsPeek.style.display = 'block';
  fsPeek.style.transform = `translateX(${x + dir * fsStage.clientWidth}px)`;
}

function resetSwipe(animate = false) {
  const el = fsMedia();
  if (animate && peekDir) {
    fsPeek.classList.add('snapping');
    fsPeek.style.transform = `translateX(${peekDir * fsStage.clientWidth}px)`;
    setTimeout(() => { if (!gesture) hidePeek(); }, 200);
  } else hidePeek();
  for (const m of [fsImg, document.getElementById('fs-vid')]) {
    m.classList.toggle('snapping', animate && m === el);
    m.style.transform = '';
  }
  document.getElementById('swipe-badge').className = '';
}

function resetTouch() {
  clearTimeout(tapTimer);
  lastTap = gesture = null;
  pointers.clear();
  scale = 1;
  panX = panY = 0;
  resetSwipe();
}

// Scale and pan the image, keeping its edges from leaving the screen edges
function applyZoom() {
  const s = fitScale() * scale;
  const maxX = Math.max(0, (fsImg.naturalWidth * s - fsStage.clientWidth) / 2);
  const maxY = Math.max(0, (fsImg.naturalHeight * s - fsStage.clientHeight) / 2);
  panX = Math.max(-maxX, Math.min(maxX, panX));
  panY = Math.max(-maxY, Math.min(maxY, panY));
  fsImg.classList.remove('snapping');
  fsImg.style.transform = scale === 1 ? '' : `translate(${panX}px, ${panY}px) scale(${scale})`;
}

// Zoom to `next`, keeping the image point at screen position `from` under `to`
function zoomTo(next, from, to = from) {
  const cx = fsStage.clientWidth / 2, cy = fsStage.clientHeight / 2;
  next = Math.max(1, Math.min(Math.max(4, 2 / fitScale()), next));
  const k = next / scale;
  panX = to.x - cx - (from.x - cx - panX) * k;
  panY = to.y - cy - (from.y - cy - panY) * k;
  scale = next;
  applyZoom();
}

function pinchShape() {
  const [a, b] = pointers.values();
  return {
    dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  };
}

function tap(e) {
  const t = { x: e.clientX, y: e.clientY, time: e.timeStamp };
  clearTimeout(tapTimer);
  if (lastTap && t.time - lastTap.time < DOUBLE_TAP_MS &&
      Math.hypot(t.x - lastTap.x, t.y - lastTap.y) < 40) {
    lastTap = null;
    if (fsMedia() !== fsImg || !fsImg.naturalWidth) return;
    const actual = 1 / fitScale();
    zoomTo(scale > 1 ? 1 : actual > 1.05 ? actual : 2.5, t);
    return;
  }
  lastTap = t;
  tapTimer = setTimeout(() => {
    fsEl.classList.contains('controls-hidden') ? showControls() : hideControls();
  }, DOUBLE_TAP_MS);
}

// The button a vertical swipe would press, or null if it isn't available
function swipeButton(dy) {
  const btn = document.getElementById(dy < 0 ? 'btn-fav' : 'btn-del');
  return btn.style.display === 'none' ? null : btn;
}

function dragSwipe(dx, dy) {
  const el = fsMedia();
  el.classList.remove('snapping');
  const badge = document.getElementById('swipe-badge');
  if (gesture.axis === 'x') {
    const blocked = document.getElementById(dx < 0 ? 'btn-next' : 'btn-prev').disabled;
    const x = blocked ? dx / 3 : dx;
    el.style.transform = `translateX(${x}px)`;
    blocked ? hidePeek() : movePeek(dx < 0 ? 1 : -1, x);
    return;
  }
  // The image stays put; the badge slides in from the edge the finger is moving toward
  const btn = swipeButton(dy);
  const p = Math.min(Math.abs(dy) / SWIPE_ACT_PX, 1);
  const off = (1 - p) * (fsStage.clientHeight / 2 + 60) * (dy < 0 ? 1 : -1);
  badge.textContent = dy > 0 ? '🗑' : inFavDir() ? '☆' : '★';
  badge.style.opacity = p;
  badge.style.transform = `translate(-50%, calc(-50% + ${off}px)) scale(${p === 1 ? 1.2 : 1})`;
  badge.className = !btn ? '' : (dy < 0 ? 'fav' : 'del') + (p === 1 ? ' armed' : '');
}

function endSwipe(dx, dy, ms) {
  if (gesture.axis === 'x') {
    const far = Math.abs(dx) > fsStage.clientWidth / 4;
    const flick = Math.abs(dx) > 30 && Math.abs(dx) / ms > 0.5;
    const btn = document.getElementById(dx < 0 ? 'btn-next' : 'btn-prev');
    if ((far || flick) && !btn.disabled) {
      // Finish the slide, then swap in the new image under a reset transform
      const dir = dx < 0 ? 1 : -1, w = fsStage.clientWidth;
      settling = true;
      movePeek(dir, dx);
      requestAnimationFrame(() => {
        for (const m of [fsMedia(), fsPeek]) m.classList.add('snapping');
        fsMedia().style.transform = `translateX(${-dir * w}px)`;
        fsPeek.style.transform = 'translateX(0)';
      });
      setTimeout(() => { settling = false; btn.click(); resetSwipe(); }, 200);
      return;
    }
  } else if (Math.abs(dy) > SWIPE_ACT_PX) {
    swipeButton(dy)?.click();
  }
  resetSwipe(true);
}

fsStage.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse' || settling) return;
  if (zoomed) setZoom(false);  // mouse click-zoom left on, on a hybrid device
  if (e.isPrimary) pointers.clear();
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) {
    gesture = {
      x: e.clientX, y: e.clientY, time: e.timeStamp, panX, panY, axis: null, moved: false,
      noSwipe: e.clientX < EDGE_PX || e.clientX > window.innerWidth - EDGE_PX,
    };
  } else {
    clearTimeout(tapTimer);
    lastTap = null;
    if (scale === 1) resetSwipe();
  }
});

fsStage.addEventListener('pointermove', e => {
  const p = pointers.get(e.pointerId);
  if (!p || !gesture) return;
  const before = pointers.size === 2 ? pinchShape() : null;
  p.x = e.clientX;
  p.y = e.clientY;
  if (before) {
    if (fsMedia() !== fsImg || !fsImg.naturalWidth) return;
    const after = pinchShape();
    zoomTo(scale * after.dist / before.dist, before.mid, after.mid);
    return;
  }
  if (pointers.size > 1) return;
  const dx = p.x - gesture.x, dy = p.y - gesture.y;
  if (!gesture.moved && Math.hypot(dx, dy) < SLOP_PX) return;
  gesture.moved = true;
  if (scale > 1) {
    panX = gesture.panX + dx;
    panY = gesture.panY + dy;
    applyZoom();
  } else if (!gesture.noSwipe && !actionPending) {
    gesture.axis ||= Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    dragSwipe(dx, dy);
  }
});

function endPointer(e) {
  if (!pointers.delete(e.pointerId) || !gesture) return;
  if (pointers.size) {
    // A pinch lifting one finger: the other may keep panning, but not swipe
    const [rest] = pointers.values();
    gesture = { x: rest.x, y: rest.y, panX, panY, axis: null, moved: true, noSwipe: true };
    return;
  }
  if (e.type === 'pointercancel') resetSwipe(true);
  else if (!gesture.moved) tap(e);
  else if (gesture.axis) endSwipe(e.clientX - gesture.x, e.clientY - gesture.y, e.timeStamp - gesture.time);
  gesture = null;
}
fsStage.addEventListener('pointerup', endPointer);
fsStage.addEventListener('pointercancel', endPointer);
// Long-press would otherwise open the browser's image menu mid-gesture
fsStage.addEventListener('contextmenu', e => { if (isTouch()) e.preventDefault(); });
window.addEventListener('resize', resetTouch);

applyFitMode();

// ── Directory navigation ─────────────────────────────────────

let lastData = null;
const scrollByPath = new Map();  // dir path -> scrollY, restored on back/forward

async function navigate(path, historyMode = 'push') {
  if (path !== dirPath) scrollByPath.set(dirPath, window.scrollY);
  const restoreY = historyMode === 'none' && path !== dirPath ? scrollByPath.get(path) : undefined;
  dirPath = path;
  const token = ++navToken;

  // Update browser history
  const url = path ? '/?path=' + encodeURIComponent(path) : '/';
  if (historyMode === 'push') history.pushState({ path }, '', url);
  else if (historyMode === 'replace') history.replaceState({ path }, '', url);

  // Show loading indicator immediately
  const container = document.getElementById('media-container');
  container.innerHTML = '<div class="loading"><div class="spinner"></div></div>';

  let data;
  try {
    const res = await fetch('/api/list?path=' + encodeURIComponent(path));
    if (!res.ok) { showToast('Could not load directory'); container.textContent = ''; return; }
    data = await res.json();
  } catch { showToast('Network error'); container.textContent = ''; return; }
  if (token !== navToken) return;  // stale

  dirMedia = data.media;
  lastData = data;
  renderBreadcrumb();
  renderMedia(data);
  if (restoreY != null) window.scrollTo(0, restoreY);
  document.getElementById('btn-empty-trash').style.display = data.has_trash && data.can_delete ? '' : 'none';
  const showEmptyNonFavs = data.has_fav && data.media.length && data.can_delete;
  document.getElementById('btn-empty-nonfavs').style.display = showEmptyNonFavs ? '' : 'none';
  // Server rejects favoriting fav/ and trash/ dirs or dirs already inside a fav/
  const parts = dirPath.split('/');
  const showFavDir = dirPath !== '' && data.can_fav
    && !['fav', 'trash'].includes(parts.at(-1)) && parts.at(-2) !== 'fav';
  document.getElementById('btn-favdir').style.display = showFavDir ? '' : 'none';
  updateFavBtn(data);
  document.getElementById('btn-del').style.display = inTrashDir() ? 'none' : '';
  const showDeleteDir = dirPath !== '' && data.can_delete && !data.has_trash && !data.has_fav && !data.dirs.length;
  document.getElementById('btn-delete-dir').style.display = showDeleteDir ? '' : 'none';
}

function renderBreadcrumb() {
  const bc = document.getElementById('breadcrumb');
  bc.textContent = '';

  const home = document.createElement('a');
  home.className = 'crumb';
  home.href = '/';
  home.textContent = '🏠 Home';
  home.addEventListener('click', e => {
    if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      navigate('');
    }
  });
  bc.appendChild(home);

  const parts = dirPath.split('/').filter(Boolean);
  let cum = '';
  for (const p of parts) {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = ' / ';
    bc.appendChild(sep);

    cum = cum ? cum + '/' + p : p;
    const crumb = document.createElement('a');
    crumb.className = 'crumb';
    crumb.href = '/?path=' + encodeURIComponent(cum);
    crumb.textContent = p;
    const target = cum;
    crumb.addEventListener('click', e => {
      if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        navigate(target);
      }
    });
    bc.appendChild(crumb);
  }
  bc.scrollLeft = bc.scrollWidth;  // keep the current folder visible on narrow screens
}

function renderMedia(data) {
  const container = document.getElementById('media-container');
  container.textContent = '';
  if (!data) return;

  if (!data.dirs.length && !data.media.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'No media or folders here.';
    container.appendChild(p);
    return;
  }

  if (viewMode === 'list') {
    renderList(data, container);
  } else {
    renderGrid(data, container);
  }
}

function renderGrid(data, container) {
  const grid = document.createElement('div');
  grid.className = 'grid';

  const favDirsSet = new Set(data.fav_dirs || []);
  for (const d of data.dirs) {
    const target = joinPath(dirPath, d);
    const item = makeGridFolder(d, favDirsSet.has(d), target);
    item.addEventListener('click', e => {
      if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        navigate(target);
      }
    });
    grid.appendChild(item);
  }

  for (let i = 0; i < data.media.length; i++) {
    const {name, type} = data.media[i];
    const item = type === 'video' ? makeGridVideo(name) : makeGridImage(name, i);
    bindOpenFS(item, i);
    grid.appendChild(item);
  }

  container.appendChild(grid);
}

function mediaHref(name) {
  return '/files/' + encPath(joinPath(dirPath, name));
}

function bindOpenFS(el, idx) {
  el.addEventListener('click', e => {
    if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      openFS(idx);
    }
  });
}

function makeGridFolder(name, hasFav, targetPath) {
  const item = document.createElement('a');
  item.className = 'item';
  item.href = targetPath ? '/?path=' + encodeURIComponent(targetPath) : '/';

  const icon = document.createElement('div');
  icon.className = 'item-icon';
  icon.textContent = '📁';

  const label = document.createElement('div');
  label.className = 'item-label';
  label.textContent = hasFav ? name + ' ♥' : name;

  item.appendChild(icon);
  item.appendChild(label);
  return item;
}

function makeGridImage(name, idx) {
  const item = document.createElement('a');
  item.className = 'item';
  item.href = mediaHref(name);

  const thumb = document.createElement('img');
  thumb.className = 'item-thumb';
  thumb.src = mediaHref(name);
  thumb.loading = 'lazy';
  thumb.alt = name;

  const label = document.createElement('div');
  label.className = 'item-label';
  label.textContent = name;

  item.appendChild(thumb);
  item.appendChild(label);
  return item;
}

function makeGridVideo(name) {
  const item = document.createElement('a');
  item.className = 'item';
  item.href = mediaHref(name);

  const icon = document.createElement('div');
  icon.className = 'item-icon video-icon';

  const play = document.createElement('span');
  play.textContent = '▶';

  const badge = document.createElement('span');
  badge.className = 'video-badge';
  badge.textContent = name.split('.').pop().toUpperCase();

  icon.appendChild(play);
  icon.appendChild(badge);

  const label = document.createElement('div');
  label.className = 'item-label';
  label.textContent = name;

  item.appendChild(icon);
  item.appendChild(label);
  return item;
}

// Compact local date for list rows: "Mar 4, 14:05" this year, "Mar 4, 2023" otherwise
function makeListDate(mtime) {
  const el = document.createElement('span');
  el.className = 'list-date';
  if (mtime == null) return el;
  const d = new Date(mtime * 1000);
  el.textContent = d.getFullYear() === new Date().getFullYear()
    ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  el.title = 'Modified ' + d.toLocaleString();
  return el;
}

function renderList(data, container) {
  const frag = document.createDocumentFragment();
  const ul = document.createElement('ul');
  ul.className = 'list-view';

  const favDirsSet = new Set(data.fav_dirs || []);
  for (const d of data.dirs) {
    const li = document.createElement('li');
    li.className = 'list-item';

    const target = joinPath(dirPath, d);
    const btn = document.createElement('a');
    btn.className = 'list-btn';
    btn.href = target ? '/?path=' + encodeURIComponent(target) : '/';

    const icon = document.createElement('span');
    icon.className = 'list-icon';
    icon.textContent = favDirsSet.has(d) ? '💌' : '📁';

    const nm = document.createElement('span');
    nm.className = 'list-name';
    nm.textContent = d;

    btn.appendChild(icon);
    btn.appendChild(nm);
    btn.appendChild(makeListDate(data.dir_mtimes?.[d]));
    btn.addEventListener('click', e => {
      if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        navigate(target);
      }
    });
    li.appendChild(btn);
    ul.appendChild(li);
  }

  for (let i = 0; i < data.media.length; i++) {
    const {name, type, mtime} = data.media[i];
    const li = document.createElement('li');
    li.className = 'list-item';

    const btn = document.createElement('a');
    btn.className = 'list-btn';
    btn.href = mediaHref(name);

    const icon = document.createElement('span');
    icon.className = 'list-icon';
    icon.textContent = type === 'video' ? '🎞️' : '🖼';

    const nm = document.createElement('span');
    nm.className = 'list-name';
    nm.textContent = name;

    btn.appendChild(icon);
    btn.appendChild(nm);
    btn.appendChild(makeListDate(mtime));

    bindOpenFS(btn, i);
    li.appendChild(btn);
    ul.appendChild(li);
  }

  frag.appendChild(ul);
  container.appendChild(frag);
}

// ── Fullscreen viewer ───────────────────────────────────────

function openFS(idx, pushHistory = true) {
  savedScrollY = window.scrollY;
  mediaIdx = idx;
  document.getElementById('fullscreen').style.display = 'block';
  document.getElementById('browse').style.display = 'none';
  document.getElementById('btn-close').focus();
  if (pushHistory) {
    history.pushState({ path: dirPath, fullscreen: true, mediaIdx: idx }, '');
  }
  fsHistoryPushed = true;
  updateFSMedia();
}

// Show a spinner only if the current media takes longer than 200ms to load
let loadTimer = null;
function stopLoading() {
  clearTimeout(loadTimer);
  loadTimer = null;
  document.getElementById('fs-spinner').classList.remove('visible');
}
function watchLoading(el, doneEvent) {
  stopLoading();
  const done = () => stopLoading();
  el.addEventListener(doneEvent, done, { once: true });
  el.addEventListener('error', done, { once: true });
  loadTimer = setTimeout(() => {
    document.getElementById('fs-spinner').classList.add('visible');
  }, 200);
}

function stopVideo() {
  const vid = document.getElementById('fs-vid');
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
  vid.style.display = 'none';
}

function closeFSUI() {
  stopLoading();
  stopVideo();
  resetTouch();
  showControls();
  fsEl.classList.remove('video-mode');
  document.getElementById('fs-img').style.display = 'none';
  document.getElementById('fs-img').src = '';
  document.getElementById('fullscreen').style.display = 'none';
  setZoom(false);
  document.getElementById('browse').style.display = 'block';
}

function closeFS(fromPopstate = false) {
  if (fsHistoryPushed && !fromPopstate) {
    // Let history.back() fire popstate, which calls closeFS(true) for real teardown
    fsHistoryPushed = false;
    history.back();
    return;
  }
  fsHistoryPushed = false;
  closeFSUI();
  if (fromPopstate) {
    // The popstate handler will call navigate() which handles any needed refresh
    browseModified = false;
    window.scrollTo(0, savedScrollY);
  } else if (browseModified) {
    browseModified = false;
    navigate(dirPath, 'replace').then(() => window.scrollTo(0, savedScrollY));
  } else {
    window.scrollTo(0, savedScrollY);
  }
}

function updateFSMedia() {
  const item = dirMedia[mediaIdx];
  const src = mediaHref(item.name);
  const img = document.getElementById('fs-img');
  const vid = document.getElementById('fs-vid');

  fsEl.classList.toggle('video-mode', item.type === 'video');
  if (item.type === 'video') {
    img.style.display = 'none';
    img.src = '';
    vid.style.display = 'block';
    vid.src = src;
    vid.load();
    watchLoading(vid, 'loadeddata');
  } else {
    stopVideo();
    img.style.display = 'block';
    img.src = src;
    if (img.complete) stopLoading();
    else watchLoading(img, 'load');
  }

  document.getElementById('fs-name').textContent = item.name;
  document.getElementById('fs-counter').textContent =
    (mediaIdx + 1) + ' / ' + dirMedia.length;
  document.getElementById('btn-prev').disabled = mediaIdx === 0;
  document.getElementById('btn-next').disabled = mediaIdx === dirMedia.length - 1;
  if (fsHistoryPushed) {
    history.replaceState({ path: dirPath, fullscreen: true, mediaIdx }, '');
  }
  applyFitMode();
  preloadNeighbours();
}

let preloadImgs = [];  // held so the browser keeps the decoded images
function preloadNeighbours() {
  preloadImgs = [dirMedia[mediaIdx + 1], dirMedia[mediaIdx - 1]]
    .filter(m => m && m.type === 'image')
    .map(m => Object.assign(new Image(), { src: mediaHref(m.name) }));
}

function removeCurrentAndAdvance() {
  browseModified = true;
  dirMedia.splice(mediaIdx, 1);
  if (dirMedia.length === 0) { closeFS(); return; }
  if (mediaIdx >= dirMedia.length) mediaIdx = dirMedia.length - 1;
  updateFSMedia();
}

document.getElementById('btn-prev').addEventListener('click', () => {
  if (mediaIdx > 0) { mediaIdx--; updateFSMedia(); }
});
document.getElementById('btn-next').addEventListener('click', () => {
  if (mediaIdx < dirMedia.length - 1) { mediaIdx++; updateFSMedia(); }
});
document.getElementById('btn-close').addEventListener('click', closeFS);

function toggleBrowserFS(e) {
  if (e.button !== 0 || isTouch()) {
    return;
  }
  e.preventDefault();
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen();
  } else {
    document.exitFullscreen();
  }
}

document.getElementById('fs-img').addEventListener('dblclick', toggleBrowserFS);
document.getElementById('fs-vid').addEventListener('dblclick', toggleBrowserFS);

// ── Controls auto-hide on keyboard use ──────────────────────

const fsEl = document.getElementById('fullscreen');

// While a video is playing, controls also hide after a few seconds idle
const IDLE_HIDE_MS = 3000;
let idleTimer = null;

function hideControls() {
  clearTimeout(idleTimer);
  fsEl.classList.add('controls-hidden');
}

function showControls() {
  fsEl.classList.remove('controls-hidden');
  scheduleIdleHide();
}

function scheduleIdleHide() {
  clearTimeout(idleTimer);
  const vid = document.getElementById('fs-vid');
  if (!fsEl.classList.contains('video-mode') || vid.paused) return;
  idleTimer = setTimeout(() => {
    if (!fsEl.classList.contains('video-mode') || vid.paused) return;
    // Don't yank controls out from under the pointer or an active seek drag
    // (:hover sticks after a tap, so it only counts for a mouse)
    const hovered = !isTouch() && fsEl.querySelector('.vid-bar:hover, .fs-actions:hover, .nav-btn:hover');
    if (hovered || fsEl.querySelector('.vid-slider.dragging')) {
      scheduleIdleHide();
    } else {
      hideControls();
    }
  }, IDLE_HIDE_MS);
}

// Pointer events, not mousemove: taps fire emulated mouse events
fsEl.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') showControls(); });
// Touching a control restarts the idle countdown
for (const el of fsEl.querySelectorAll('.fs-bar, .vid-bar, .nav-btn')) {
  el.addEventListener('pointerdown', showControls);
}

// ── Custom video controls ────────────────────────────────────

const fsVid = document.getElementById('fs-vid');
const vidPlayBtn = document.getElementById('vid-play');
const vidLoopBtn = document.getElementById('vid-loop');
const vidMuteBtn = document.getElementById('vid-mute');
const vidSeek = document.getElementById('vid-seek');
const vidVolume = document.getElementById('vid-volume');
const vidTime = document.getElementById('vid-time');
const vidDuration = document.getElementById('vid-duration');
const vidHoverTime = document.getElementById('vid-hover-time');
let seekDragging = false;
let vidRaf = 0;

function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  t = Math.floor(t);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function vidDur() {
  return isFinite(fsVid.duration) ? fsVid.duration : 0;
}

function setSeekPos(t) {
  const dur = vidDur();
  vidSeek.style.setProperty('--pos', dur ? Math.min(1, t / dur) : 0);
  vidSeek.setAttribute('aria-valuenow', Math.floor(t));
  vidSeek.setAttribute('aria-valuetext', fmtTime(t));
  vidTime.textContent = fmtTime(t);
}

function updateSeekUI() {
  const dur = vidDur();
  vidDuration.textContent = fmtTime(dur);
  vidSeek.setAttribute('aria-valuemax', Math.floor(dur));
  if (!seekDragging) setSeekPos(fsVid.currentTime);
  // Show the buffered range the playhead is in
  let buf = 0;
  const b = fsVid.buffered;
  for (let i = 0; i < b.length; i++) {
    if (b.start(i) <= fsVid.currentTime + 0.5) buf = b.end(i);
  }
  vidSeek.style.setProperty('--buf', dur ? Math.min(1, buf / dur) : 0);
}

function updatePlayUI() {
  const playing = !fsVid.paused;
  vidPlayBtn.classList.toggle('playing', playing);
  vidPlayBtn.title = playing ? 'Pause (Space)' : 'Play (Space)';
  vidPlayBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  // Animate the seek bar smoothly while playing (timeupdate is only ~4Hz)
  cancelAnimationFrame(vidRaf);
  if (playing) {
    const tick = () => { updateSeekUI(); vidRaf = requestAnimationFrame(tick); };
    vidRaf = requestAnimationFrame(tick);
  }
}

function updateVolumeUI() {
  const muted = fsVid.muted || fsVid.volume === 0;
  vidMuteBtn.classList.toggle('muted', muted);
  vidMuteBtn.title = muted ? 'Unmute (M)' : 'Mute (M)';
  vidMuteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  const vol = muted ? 0 : fsVid.volume;
  vidVolume.style.setProperty('--pos', vol);
  vidVolume.setAttribute('aria-valuenow', Math.round(vol * 100));
}

function updateLoopUI() {
  vidLoopBtn.classList.toggle('active', fsVid.loop);
  vidLoopBtn.setAttribute('aria-pressed', fsVid.loop);
}

function togglePlay() {
  fsVid.paused ? fsVid.play() : fsVid.pause();
}

for (const ev of ['play', 'pause', 'emptied', 'ended']) fsVid.addEventListener(ev, updatePlayUI);
// Start the idle countdown on play; bring controls back when paused
fsVid.addEventListener('play', scheduleIdleHide);
fsVid.addEventListener('pause', showControls);
fsVid.addEventListener('ended', showControls);
for (const ev of ['timeupdate', 'durationchange', 'loadedmetadata', 'progress', 'seeked', 'emptied']) {
  fsVid.addEventListener(ev, updateSeekUI);
}
fsVid.addEventListener('volumechange', updateVolumeUI);

fsVid.addEventListener('click', e => { if (e.button === 0 && !isTouch()) togglePlay(); });
vidPlayBtn.addEventListener('click', togglePlay);
vidLoopBtn.addEventListener('click', () => { fsVid.loop = !fsVid.loop; updateLoopUI(); });
vidMuteBtn.addEventListener('click', () => {
  if (fsVid.muted || fsVid.volume === 0) {
    fsVid.muted = false;
    if (fsVid.volume === 0) fsVid.volume = 0.5;
  } else {
    fsVid.muted = true;
  }
});

// Drag-to-set slider; onSet(frac) is called with 0–1 on press and while dragging
function bindSlider(el, onSet, onHover) {
  const frac = e => {
    const r = el.getBoundingClientRect();
    return r.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0;
  };
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    onSet(frac(e), true);
  });
  el.addEventListener('pointermove', e => {
    if (onHover) onHover(frac(e));
    if (el.hasPointerCapture(e.pointerId)) onSet(frac(e), true);
  });
  const end = e => {
    if (!el.classList.contains('dragging')) return;
    el.classList.remove('dragging');
    onSet(frac(e), false);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

bindSlider(vidSeek, (f, dragging) => {
  const dur = vidDur();
  if (!dur) return;
  seekDragging = dragging;
  setSeekPos(f * dur);
  fsVid.currentTime = f * dur;
}, f => {
  vidHoverTime.style.left = (f * 100) + '%';
  vidHoverTime.textContent = fmtTime(f * vidDur());
});

bindSlider(vidVolume, f => {
  fsVid.volume = Math.round(f * 100) / 100;
  fsVid.muted = f === 0;
});

updateVolumeUI();
updateLoopUI();

// ── Keyboard shortcuts ────────────────────────────────────────

// Capture phase on window so these run before a focused <video>'s built-in
// controls, which would otherwise consume keys like arrows and space
window.addEventListener('keydown', e => {
  // Leave browser shortcuts (Ctrl+F, Ctrl+D, Alt+←, …) alone
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.key === 'Backspace' && fsEl.style.display !== 'block' && dirPath !== '') {
    const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
    navigate(parentPath);
    e.preventDefault();
    return;
  }

  if (fsEl.style.display !== 'block') return;

  const vid = document.getElementById('fs-vid');
  const isVideo = vid.style.display === 'block';
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  let handled = true;

  // Video-specific shortcuts (active whenever a video is open). Space is
  // always consumed so it can't activate a focused button (e.g. close).
  if (key === ' ' || (isVideo && key === 'p')) {
    if (isVideo) vid.paused ? vid.play() : vid.pause();
  } else if (isVideo && (key === 'j' || (e.shiftKey && key === 'ArrowLeft'))) {
    vid.currentTime = Math.max(0, vid.currentTime - (key === 'j' ? 10 : 5));
  } else if (isVideo && (key === 'k' || (e.shiftKey && key === 'ArrowRight'))) {
    vid.currentTime = Math.min(vid.duration || Infinity, vid.currentTime + (key === 'k' ? 10 : 5));
  } else if (isVideo && key === 'l') {
    vid.loop = !vid.loop;
    updateLoopUI();
    showToast(vid.loop ? '🔁 Loop on' : '🔁 Loop off');
  } else if (isVideo && key === 'm') {
    vid.muted = !vid.muted;
    showToast(vid.muted ? '🔇 Muted' : '🔊 Unmuted');
  } else if (isVideo && (key === 'ArrowUp' || key === 'ArrowDown')) {
    const step = key === 'ArrowUp' ? 0.1 : -0.1;
    vid.volume = Math.round(Math.min(1, Math.max(0, vid.volume + step)) * 10) / 10;
    vid.muted = false;
    showToast('🔊 ' + Math.round(vid.volume * 100) + '%');
  }
  // Global fullscreen shortcuts. Keys are consumed even when they're a no-op
  // (first/last item, hidden button) so the video player doesn't act on them.
  else if (key === 'ArrowLeft') {
    if (mediaIdx > 0) { mediaIdx--; updateFSMedia(); }
  } else if (key === 'ArrowRight') {
    if (mediaIdx < dirMedia.length - 1) { mediaIdx++; updateFSMedia(); }
  } else if (key === 'Escape') {
    if (zoomed) setZoom(false);
    else closeFS();
  } else if (key === 'f') {
    const btn = document.getElementById('btn-fav');
    if (btn.style.display !== 'none') btn.click();
  } else if (key === 'Delete' || key === 'd') {
    const btn = document.getElementById('btn-del');
    if (btn.style.display !== 'none') btn.click();
  } else if (key === 'z') {
    toggleFitMode();
  } else {
    handled = false;
  }

  if (handled) {
    e.preventDefault();
    e.stopPropagation();
    hideControls();
  }
}, true);

// Buttons activate on Space keyup, so cancel that too while the viewer is open
window.addEventListener('keyup', e => {
  if (e.key === ' ' && fsEl.style.display === 'block') {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

let actionPending = false;  // prevents acting on the same item twice before it's removed

async function postAction(endpoint) {
  if (actionPending) return false;
  actionPending = true;
  const item = dirMedia[mediaIdx];
  // Release video resource before the server moves the file
  if (item.type === 'video') stopVideo();

  const path = joinPath(dirPath, item.name);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const d = await res.json().catch(() => ({}));
    if (res.ok) {
      const dir = dirPath, idx = mediaIdx;
      navigator.vibrate?.(15);  // Android only; iOS ignores it
      return () => undoMove(d.dest, path, item, idx, dir);
    }
    showToast('Error: ' + (d.error || res.status));
  } catch {
    showToast('Network error');
  } finally {
    actionPending = false;
  }
  // Reload the video stopped above
  if (item.type === 'video' && fsEl.style.display === 'block') updateFSMedia();
  return false;
}

// Move the file back and, if its folder is still open in the viewer, show it again
async function undoMove(from, to, item, idx, dir) {
  try {
    const res = await fetch('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: from, to }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      showToast('Error: ' + (d.error || res.status));
      return;
    }
  } catch { showToast('Network error'); return; }
  showToast('↩ Undone');
  if (dirPath === dir && fsEl.style.display === 'block') {
    browseModified = true;
    dirMedia.splice(idx, 0, item);
    mediaIdx = Math.min(idx, dirMedia.length - 1);
    updateFSMedia();
  } else {
    navigate(dirPath, 'replace');
  }
}

// In a fav/ dir the fav button un-favorites; elsewhere it's hidden if favoriting is blocked
function updateFavBtn(data) {
  const btn = document.getElementById('btn-fav');
  const unfav = inFavDir();
  btn.style.display = unfav || data.can_fav ? '' : 'none';
  btn.classList.toggle('active', unfav);
  btn.title = unfav ? 'Remove from favorites (F)' : 'Add to favorites (F)';
}

document.getElementById('btn-fav').addEventListener('click', async () => {
  if (inFavDir()) {
    const undo = await postAction('/api/unfavorite');
    if (undo) {
      showToast('☆ Removed from favorites', undo);
      removeCurrentAndAdvance();
    }
  } else {
    const undo = await postAction('/api/favorite');
    if (undo) {
      showToast('★ Added to favorites', undo);
      removeCurrentAndAdvance();
    }
  }
});

document.getElementById('btn-del').addEventListener('click', async () => {
  const undo = await postAction('/api/delete');
  if (undo) {
    showToast('🗑 Moved to trash', undo);
    removeCurrentAndAdvance();
  }
});

document.getElementById('btn-empty-trash').addEventListener('click', async () => {
  if (!confirm('Permanently delete ALL files in the trash folder?\nThis cannot be undone.')) return;
  try {
    const res = await fetch('/api/empty-trash', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    });
    if (res.ok) {
      const d = await res.json();
      showToast(`🗑 Deleted ${d.deleted} item(s) from trash`);
      navigate(dirPath, 'replace');
    } else {
      const d = await res.json().catch(() => ({}));
      showToast('Error: ' + (d.error || res.status));
    }
  } catch { showToast('Network error'); }
});

document.getElementById('btn-empty-nonfavs').addEventListener('click', async () => {
  if (!confirm('Permanently delete all files in this folder that are NOT in the fav subfolder?\nThis cannot be undone.')) return;
  try {
    const res = await fetch('/api/empty-nonfavs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    });
    if (res.ok) {
      const d = await res.json();
      showToast(`✂ Deleted ${d.deleted} non-fav file(s)`);
      navigate(dirPath, 'replace');
    } else {
      const d = await res.json().catch(() => ({}));
      showToast('Error: ' + (d.error || res.status));
    }
  } catch { showToast('Network error'); }
});

document.getElementById('btn-favdir').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/favdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    });
    if (res.ok) {
      const d = await res.json();
      showToast('★ Folder added to favorites');
      navigate(d.dest);
    } else {
      const d = await res.json().catch(() => ({}));
      showToast('Error: ' + (d.error || res.status));
    }
  } catch { showToast('Network error'); }
});

document.getElementById('btn-delete-dir').addEventListener('click', async () => {
  const dirName = dirPath.split('/').pop();
  if (!confirm(`Permanently delete the directory "${dirName}" and all its contents?\nThis cannot be undone.`)) return;
  const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
  try {
    const res = await fetch('/api/delete-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    });
    if (res.ok) {
      showToast(`🗑 Deleted "${dirName}"`);
      navigate(parentPath);
    } else {
      const d = await res.json().catch(() => ({}));
      showToast('Error: ' + (d.error || res.status));
    }
  } catch { showToast('Network error'); }
});

function showToast(msg, undo) {
  // Replace any visible toast so rapid repeats (e.g. volume) don't stack
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  if (undo) {
    el.classList.add('with-undo');
    const btn = document.createElement('button');
    btn.textContent = 'Undo';
    btn.addEventListener('click', () => { el.remove(); undo(); });
    el.appendChild(btn);
  }
  document.body.appendChild(el);
  setTimeout(() => el.remove(), undo ? 5000 : 2300);
}

// ── Boot ─────────────────────────────────────────────────────
window.addEventListener('popstate', e => {
  const state = e.state || {};

  if (state.fullscreen) {
    // Forward navigation back to a fullscreen state — restore only if dir still matches
    if (state.path === dirPath && state.mediaIdx < dirMedia.length) {
      openFS(state.mediaIdx, false);
    } else {
      navigate(state.path || '', 'none');
    }
    return;
  }

  const path = state.path != null
    ? state.path
    : (new URLSearchParams(location.search).get('path') ?? '');
  if (fsEl.style.display === 'block') {
    closeFS(true);
  }
  navigate(path, 'none');
});

const initPath = new URLSearchParams(location.search).get('path') ?? '';
setViewMode(viewMode);
navigate(initPath, 'replace');

/* Save picture (the floppy button in the header, Canvas tabs): a window with the canvas as it looks. Choose an area - click a
   layer, draw a box, or type numbers - and copy it to the clipboard or save it to a file, with or without the prompt and
   settings inside. What is saved: the visible raster layers, or only the layer that was clicked. Nothing on the canvas changes. */
'use strict';
(function () {
  const SP = App.savePic = {}, MIN = 0.02, MAX = 32;
  let dlg = null, U = {}, cv, x, V = null, A = null, only = null, picked = null, drag = null, raf = 0, checker = null, hover = null, guides = [], space = false, lastPick = null, busy = false;
  const opt = (k, d) => (App.ui.savePic || {})[k] ?? d, setOpt = (k, v) => { (App.ui.savePic = App.ui.savePic || {})[k] = v; App.saveStateSoon(); };
  const layers = () => App.layers.filter(L => L.visible && L.type === 'raster');
  const seen = new Map(), bounds = L => { const k = [L.ver, L.x, L.y, L.canvas.width, App.mask.sig(L)].join('|'), c = seen.get(L.id); if (c && c.k === k) return c.b; const b = App.mask.visBounds(L); seen.set(L.id, { k, b }); return b; };
  const union = l => { const b = l.map(bounds).filter(Boolean); if (!b.length) return null; const X = Math.min(...b.map(r => r.x)), Y = Math.min(...b.map(r => r.y)); return { x: X, y: Y, w: Math.max(...b.map(r => r.x + r.w)) - X, h: Math.max(...b.map(r => r.y + r.h)) - Y }; };
  const inside = (p, r) => r && p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h;
  const meets = (a, b) => a && b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  /* ---------- the picture itself ---------- */
  function paint(q, ls, ox, oy) { for (const L of ls) { q.globalAlpha = L.opacity; q.globalCompositeOperation = App.blendOp(L); q.drawImage(App.mask.px(L), L.x - ox, L.y - oy); } q.globalAlpha = 1; q.globalCompositeOperation = 'source-over'; }
  const back = () => { const b = opt('back', 'none'); return b === 'none' ? (opt('format', 'png') === 'jpg' ? '#ffffff' : null) : b === 'white' ? '#ffffff' : '#000000'; };
  const content = () => (only ? layers().filter(L => L === only) : layers());
  /* forClip: the clipboard always gets a PNG, so nothing is filled in because of JPEG */
  function compose(forClip) {
    const c = App.makeCanvas(A.w, A.h), q = c.getContext('2d'), b = forClip && opt('back', 'none') === 'none' ? null : back();
    if (b) { q.fillStyle = b; q.fillRect(0, 0, A.w, A.h); }
    paint(q, content(), A.x, A.y); return c;
  }
  SP.compose = compose; SP.area = () => A; SP.view = () => V;
  /* whose prompt and settings go into the file: the layers in the area that have some, the clicked one first, then from the top */
  const sources = () => { const l = content().filter(L => L.gen && meets(bounds(L), A)).reverse(); return picked && l.includes(picked) ? [picked, ...l.filter(L => L !== picked)] : l; };

  /* ---------- view ---------- */
  const dpr = () => cv.width / Math.max(1, cv.getBoundingClientRect().width), draw = () => { if (!raf) raf = requestAnimationFrame(render); };
  const toDoc = e => { const r = cv.getBoundingClientRect(), k = dpr(); return { x: ((e.clientX - r.left) * k - V.ox) / V.s, y: ((e.clientY - r.top) * k - V.oy) / V.s }; };
  function size() { const r = cv.getBoundingClientRect(), k = window.devicePixelRatio || 1, w = Math.max(1, Math.round(r.width * k)), h = Math.max(1, Math.round(r.height * k)); if (cv.width !== w || cv.height !== h) { const dx = (w - cv.width) / 2, dy = (h - cv.height) / 2; cv.width = w; cv.height = h; if (V) { V.ox += dx; V.oy += dy; } } }
  function fit(r) { if (!r) return; const s = App.clamp(Math.min(cv.width * 0.88 / r.w, cv.height * 0.88 / r.h), MIN, MAX); V = { s, ox: cv.width / 2 - (r.x + r.w / 2) * s, oy: cv.height / 2 - (r.y + r.h / 2) * s }; draw(); }
  function zoom(s, px, py) { s = App.clamp(s, MIN, MAX); px = px ?? cv.width / 2; py = py ?? cv.height / 2; const X = (px - V.ox) / V.s, Y = (py - V.oy) / V.s; V = { s, ox: px - X * s, oy: py - Y * s }; draw(); }
  function tiles() {
    const c = document.createElement('canvas'), q = c.getContext('2d'), st = getComputedStyle(document.documentElement), col = (n, d) => st.getPropertyValue(n).trim() || d; c.width = c.height = 32;
    q.fillStyle = col('--checker1', '#353535'); q.fillRect(0, 0, 32, 32); q.fillStyle = col('--checker2', '#323232'); q.fillRect(0, 0, 16, 16); q.fillRect(16, 16, 16, 16);
    return x.createPattern(c, 'repeat');
  }
  const accent = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e3a83f';
  const KNOBS = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
  const knob = ([hx, hy]) => ({ x: A.x + A.w * (hx + 1) / 2, y: A.y + A.h * (hy + 1) / 2 });
  function render() {
    raf = 0; if (!dlg || !dlg.open || !V) return;
    size(); const { s, ox, oy } = V, m = v => ((v % 32) + 32) % 32, k = window.devicePixelRatio || 1, px = 1 / s * k;
    checker = checker || tiles();
    x.setTransform(1, 0, 0, 1, m(ox), m(oy)); x.fillStyle = checker; x.fillRect(-32, -32, cv.width + 64, cv.height + 64);
    x.setTransform(s, 0, 0, s, ox, oy); x.imageSmoothingEnabled = s < 2; x.imageSmoothingQuality = 'high';
    const b = A && back(); if (b) { x.fillStyle = b; x.fillRect(A.x, A.y, A.w, A.h); }
    if (only) { x.save(); x.globalAlpha = 0.18; for (const L of layers()) if (L !== only) x.drawImage(App.mask.px(L), L.x, L.y); x.restore(); }
    paint(x, content(), 0, 0);
    if (A) {                                            // outside of the area: dimmed
      const X0 = -ox / s, Y0 = -oy / s, W = cv.width / s, H = cv.height / s;
      x.fillStyle = 'rgba(0,0,0,.5)'; x.beginPath(); x.rect(X0, Y0, W, H); x.rect(A.x, A.y, A.w, A.h); x.fill('evenodd');
    }
    const line = (r, w, col, dash) => { x.lineWidth = w * px; x.strokeStyle = col; x.setLineDash((dash || []).map(v => v * px)); x.strokeRect(r.x, r.y, r.w, r.h); x.setLineDash([]); };
    if (opt('snap', true)) for (const L of layers()) { const r = bounds(L); if (r) line(r, 1, 'rgba(255,255,255,.28)', [3, 4]); }
    line(App.bbox, 1, accent(), [6, 4]);
    if (hover && !drag && bounds(hover)) line(bounds(hover), 2, 'rgba(120,200,255,.95)');
    if (!A) { note(); return; }
    line(A, 3, 'rgba(0,0,0,.6)'); line(A, 1.5, '#fff');
    for (const g of guides) { x.lineWidth = px; x.strokeStyle = '#ff5fa8'; x.beginPath(); if (g.x != null) { x.moveTo(g.x, -oy / s); x.lineTo(g.x, (cv.height - oy) / s); } else { x.moveTo(-ox / s, g.y); x.lineTo((cv.width - ox) / s, g.y); } x.stroke(); }
    if (!drag || drag.kind !== 'draw') {
      for (const h of KNOBS) { const p = knob(h), r = 4.5 * px; x.fillStyle = '#fff'; x.strokeStyle = '#111'; x.lineWidth = px; x.fillRect(p.x - r, p.y - r, 2 * r, 2 * r); x.strokeRect(p.x - r, p.y - r, 2 * r, 2 * r); }
      const c = { x: A.x + A.w / 2, y: A.y + A.h / 2 }, r = 11 * px;           // the grip that moves the box
      x.fillStyle = 'rgba(0,0,0,.6)'; x.beginPath(); x.arc(c.x, c.y, r, 0, 7); x.fill(); x.strokeStyle = '#fff'; x.lineWidth = 1.5 * px; x.stroke();
      x.beginPath(); for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const e = 0.62 * r, t = 0.22 * r; x.moveTo(c.x, c.y); x.lineTo(c.x + dx * e, c.y + dy * e); x.moveTo(c.x + dx * (e - t) - dy * t, c.y + dy * (e - t) - dx * t); x.lineTo(c.x + dx * e, c.y + dy * e); x.lineTo(c.x + dx * (e - t) + dy * t, c.y + dy * (e - t) + dx * t); } x.stroke();
    }
    const t = `${A.w} × ${A.h}`; x.font = `${12 * px}px system-ui, sans-serif`; x.textBaseline = 'top'; const tw = x.measureText(t).width + 10 * px, ty = A.y - 21 * px;
    x.fillStyle = 'rgba(0,0,0,.75)'; x.fillRect(A.x, ty, tw, 18 * px); x.fillStyle = '#fff'; x.fillText(t, A.x + 5 * px, ty + 3 * px);
    note();
  }
  function note() { U.zoom.textContent = Math.round(V.s / (window.devicePixelRatio || 1) * 100) + '%'; }

  /* ---------- the area ---------- */
  const whole = r => { const X = Math.round(r.x), Y = Math.round(r.y); return { x: X, y: Y, w: App.clamp(Math.round(r.x + r.w) - X, 1, App.MAX_LAYER), h: App.clamp(Math.round(r.y + r.h) - Y, 1, App.MAX_LAYER) }; };
  function setArea(r, L) { if (!r) return; A = whole(r); if (L !== undefined) { picked = L; if (!L) only = null; else if (only) only = L; } sync(); draw(); }
  function pick(L) { const b = bounds(L); if (b) setArea(b, L); }
  /* snap: distances on screen, to the edges of the layers and of the bounding box - both directions at once is a corner */
  function near(v, dir) {
    let best = null, d = 9 * (window.devicePixelRatio || 1) / V.s;
    for (const r of [...layers().map(bounds), App.bbox]) if (r) for (const q of dir === 'x' ? [r.x, r.x + r.w] : [r.y, r.y + r.h]) if (Math.abs(q - v) < d) { d = Math.abs(q - v); best = q; }
    return best;
  }
  const snapOn = e => opt('snap', true) !== !!(e && e.altKey);             // Alt: the other way round for the moment
  function snapped(p, e, dirs = 'xy') { const o = { ...p }; if (snapOn(e)) for (const d of dirs) { const v = near(p[d], d); if (v != null) { o[d] = v; guides.push({ [d]: v }); } } return o; }
  function hit(p) {
    if (!A) return null; const r = 8 * (window.devicePixelRatio || 1) / V.s;
    for (const h of KNOBS) { const q = knob(h); if (Math.abs(q.x - p.x) < r && Math.abs(q.y - p.y) < r) return { h }; }
    if (Math.hypot(p.x - A.x - A.w / 2, p.y - A.y - A.h / 2) < r * 1.5 && Math.min(A.w, A.h) > r * 3) return { move: true };
    const ix = p.x > A.x - r && p.x < A.x + A.w + r, iy = p.y > A.y - r && p.y < A.y + A.h + r, e = r * 0.6;
    if (iy && Math.abs(p.x - A.x) < e) return { h: [-1, 0] }; if (iy && Math.abs(p.x - A.x - A.w) < e) return { h: [1, 0] };
    if (ix && Math.abs(p.y - A.y) < e) return { h: [0, -1] }; if (ix && Math.abs(p.y - A.y - A.h) < e) return { h: [0, 1] };
    return null;
  }
  const cursor = (p, e) => { if (drag) return drag.kind === 'pan' ? 'grabbing' : null; if (space) return 'grab'; const h = hit(p); return !h ? 'crosshair' : h.move ? 'move' : h.h[0] && h.h[1] ? (h.h[0] === h.h[1] ? 'nwse-resize' : 'nesw-resize') : h.h[0] ? 'ew-resize' : 'ns-resize'; };
  function down(e) {
    if (drag || !V) return; e.preventDefault(); if (document.activeElement && document.activeElement !== cv) cv.focus({ preventScroll: true });
    cv.setPointerCapture(e.pointerId); const p = toDoc(e);
    if (e.button === 1 || e.button === 2 || space) { drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox: V.ox, oy: V.oy }; return; }
    if (e.button) return;
    const h = hit(p); guides = [];
    drag = h ? { kind: h.move ? 'move' : 'size', h: h.h, p, a: { ...A } } : { kind: 'draw', p, from: null };
    drag.sx = e.clientX; drag.sy = e.clientY;
  }
  function move(e) {
    if (!V) return; const p = toDoc(e), c = cursor(p, e);
    if (!drag) { const l = !space && !hit(p) ? at(p)[0] || null : null; if (l !== hover) { hover = l; draw(); } if (c) cv.style.cursor = c; return; }
    if (drag.kind === 'pan') { const k = dpr(); V.ox = drag.ox + (e.clientX - drag.sx) * k; V.oy = drag.oy + (e.clientY - drag.sy) * k; cv.style.cursor = 'grabbing'; draw(); return; }
    if (!drag.far && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return;
    drag.far = true; guides = [];
    if (drag.kind === 'draw') {
      if (!drag.from) drag.from = snapped(drag.p, e); guides = [];
      let q = snapped(p, e); const f = drag.from;
      if (e.shiftKey) { guides = []; const s = Math.max(Math.abs(p.x - f.x), Math.abs(p.y - f.y)); q = { x: f.x + (p.x < f.x ? -s : s), y: f.y + (p.y < f.y ? -s : s) }; }
      setArea({ x: Math.min(f.x, q.x), y: Math.min(f.y, q.y), w: Math.abs(q.x - f.x), h: Math.abs(q.y - f.y) }, null);
    } else if (drag.kind === 'move') {
      const a = drag.a, r = { x: a.x + p.x - drag.p.x, y: a.y + p.y - drag.p.y, w: a.w, h: a.h };
      if (snapOn(e)) for (const [d, l] of [['x', 'w'], ['y', 'h']]) { const u = near(r[d], d), v = near(r[d] + r[l], d), du = u == null ? 1e9 : Math.abs(u - r[d]), dv = v == null ? 1e9 : Math.abs(v - r[d] - r[l]); if (du < 1e9 || dv < 1e9) { if (du <= dv) { r[d] = u; guides.push({ [d]: u }); } else { r[d] = v - r[l]; guides.push({ [d]: v }); } } }
      setArea(r, null);
    } else {
      const a = drag.a, [hx, hy] = drag.h, q = snapped({ x: hx < 0 ? a.x + p.x - drag.p.x : a.x + a.w + p.x - drag.p.x, y: hy < 0 ? a.y + p.y - drag.p.y : a.y + a.h + p.y - drag.p.y }, e, (hx ? 'x' : '') + (hy ? 'y' : ''));
      let x0 = a.x, x1 = a.x + a.w, y0 = a.y, y1 = a.y + a.h; if (hx < 0) x0 = q.x; if (hx > 0) x1 = q.x; if (hy < 0) y0 = q.y; if (hy > 0) y1 = q.y;
      if (e.shiftKey && hx && hy) { guides = []; const f = Math.max(Math.abs(x1 - x0) / a.w, Math.abs(y1 - y0) / a.h), w = a.w * f, h = a.h * f; if (hx < 0) x0 = x1 - w; else x1 = x0 + w; if (hy < 0) y0 = y1 - h; else y1 = y0 + h; }
      setArea({ x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) }, null);
    }
  }
  const at = p => layers().filter(L => inside(p, bounds(L))).reverse().filter(L => { const c = App.makeCanvas(1, 1), q = c.getContext('2d', { willReadFrequently: true }); q.drawImage(App.mask.px(L), Math.floor(L.x - p.x), Math.floor(L.y - p.y)); return q.getImageData(0, 0, 1, 1).data[3] > 8; });
  function up() {
    if (!drag) return; const d = drag; drag = null; guides = [];
    if (d.kind === 'draw' && !d.far) {                  // a click: the layer there; again on the same spot: the one below it
      const l = at(d.p); if (!l.length) { lastPick = null; draw(); return; }
      const again = lastPick && Math.hypot(d.sx - lastPick.x, d.sy - lastPick.y) < 5 && l.includes(lastPick.L), L = again ? l[(l.indexOf(lastPick.L) + 1) % l.length] : l[0];
      lastPick = { x: d.sx, y: d.sy, L }; hover = null; pick(L);
    }
    draw();
  }

  /* ---------- the window: place and size ---------- */
  const WIN = { w: 1612, h: 1066, minW: 720, minH: 460 };                  // CSS px; smaller screens: as much as fits
  /* where it is: {x, y, w, h}, always completely on the screen; nothing remembered: the full size in the middle */
  function place(r) {
    const z = App.Z(), W = innerWidth / z, H = innerHeight / z, m = 8, q = r || opt('win', null), w = Math.round(App.clamp(q ? q.w : WIN.w, Math.min(WIN.minW, W - 2 * m), W - 2 * m)), h = Math.round(App.clamp(q ? q.h : WIN.h, Math.min(WIN.minH, H - 2 * m), H - 2 * m));
    const o = { x: Math.round(App.clamp(q ? q.x : (W - w) / 2, m, W - m - w)), y: Math.round(App.clamp(q ? q.y : (H - h) / 2, m, H - m - h)), w, h };
    Object.assign(dlg.style, { left: o.x + 'px', top: o.y + 'px', width: w + 'px', height: h + 'px' }); return o;
  }
  function grab(el, dir) {                              // dir: '' = move, else the edges that follow the pointer (n, s, e, w)
    el.addEventListener('pointerdown', e => {
      if (e.button || (!dir && e.target.closest('button'))) return; e.preventDefault(); el.setPointerCapture(e.pointerId);
      const a = place(), z = App.Z(), sx = e.clientX, sy = e.clientY, W = innerWidth / z, H = innerHeight / z; let o = null;
      const mv = m => {
        const dx = (m.clientX - sx) / z, dy = (m.clientY - sy) / z; if (!o && Math.hypot(dx, dy) < 3) return;
        const r = { ...a }; if (!dir) { r.x += dx; r.y += dy; }
        if (dir.includes('e')) r.w = App.clamp(a.w + dx, WIN.minW, W - 8 - a.x); if (dir.includes('s')) r.h = App.clamp(a.h + dy, WIN.minH, H - 8 - a.y);
        if (dir.includes('w')) { r.w = App.clamp(a.w - dx, WIN.minW, a.x + a.w - 8); r.x = a.x + a.w - r.w; } if (dir.includes('n')) { r.h = App.clamp(a.h - dy, WIN.minH, a.y + a.h - 8); r.y = a.y + a.h - r.h; }
        o = place(r);
      };
      const end = () => { for (const t of ['pointerup', 'pointercancel']) el.removeEventListener(t, end); el.removeEventListener('pointermove', mv); if (o) setOpt('win', o); };
      el.addEventListener('pointermove', mv); for (const t of ['pointerup', 'pointercancel']) el.addEventListener(t, end);
    });
  }

  /* ---------- the window ---------- */
  function build() {
    const E = App.el, btn = (t, title, f, c) => E('button', { type: 'button', title, class: c || '', onclick: f }, t);
    const num = (k, title) => { const i = E('input', { type: 'number', step: 1, title }); i.addEventListener('change', () => { const v = Math.round(+i.value); if (i.value === '' || isNaN(v)) { sync(); return; } setArea({ ...A, [k]: k === 'w' || k === 'h' ? Math.max(1, v) : v }, null); }); return i; };
    const check = (k, d, t, title, after) => { const i = E('input', { type: 'checkbox', checked: opt(k, d) }); i.addEventListener('change', () => { setOpt(k, i.checked); if (after) after(); sync(); draw(); }); return { i, el: E('label', { class: 'chk', title }, i, t) }; };
    const pickOf = (k, d, list, title) => { const s = E('select', { title }, ...list.map(([v, l]) => E('option', { value: v }, l))); s.value = opt(k, d); s.addEventListener('change', () => { setOpt(k, s.value); sync(); draw(); }); return s; };
    cv = E('canvas', { class: 'spview', tabIndex: 0 }); x = cv.getContext('2d');
    U.box = btn('Bounding box', 'The orange box of the canvas', () => { setArea(App.bbox, null); }); U.all = btn('Everything', 'Around all visible raster layers', () => setArea(union(layers()), null)); U.sel = btn('Selection', 'Around what is selected on the canvas', () => { const s = App.selection.area(); setArea(s, null); });
    U.layer = E('select', { title: 'Or click the layer in the picture (again: the one below it)' }); U.layer.addEventListener('change', () => { const L = layers().find(l => l.id === +U.layer.value); if (L) pick(L); });
    U.only = E('input', { type: 'checkbox' }); U.only.addEventListener('change', () => { only = U.only.checked ? picked : null; sync(); draw(); });
    U.onlyL = E('label', { class: 'chk', title: 'Other layers in the same area are left out' }, U.only, U.onlyT = E('span', null, 'Only this layer'));
    U.n = { x: num('x', 'Left edge'), y: num('y', 'Top edge'), w: num('w', 'Width'), h: num('h', 'Height') };
    U.snap = check('snap', true, 'Snap to layer edges and corners', 'While drawing, moving or resizing the box; also to the bounding box. Hold Alt for the opposite');
    U.meta = check('meta', true, 'Include prompt and settings', 'Written into the PNG, so UnstableAI (and other tools) can read them again. File paths and file names never go in. Off: the file holds the picture and nothing else');
    U.src = E('select', { title: 'Whose prompt and settings' }); U.src.addEventListener('change', () => { U.srcId = +U.src.value; sync(); }); U.srcL = E('label', null, 'From', U.src); U.metaNote = E('div', { class: 'note' });
    U.format = pickOf('format', 'png', [['png', 'PNG (lossless)'], ['jpg', 'JPEG'], ['webp', 'WebP']], 'File format'); U.back = pickOf('back', 'none', [['none', 'Transparent'], ['white', 'White'], ['black', 'Black']], 'What is behind the layers');
    U.q = E('input', { type: 'range', min: 50, max: 100, step: 1, value: opt('quality', 95) }); U.qO = E('output', null, opt('quality', 95)); U.q.addEventListener('input', () => { setOpt('quality', +U.q.value); U.qO.textContent = U.q.value; }); U.qL = E('label', { title: 'Higher: better and larger' }, 'Quality', U.q, U.qO);
    U.zoom = E('span', { class: 'spzoom' });
    U.copy = btn('Copy to clipboard', 'Ctrl+C', copy); U.save = btn('Save to file…', 'Enter', save, 'primary'); U.info = E('div', { class: 'note' });
    const zb = E('div', { class: 'spbar' }, btn('−', 'Zoom out', () => zoom(V.s / 1.25)), U.zoom, btn('+', 'Zoom in', () => zoom(V.s * 1.25)), btn('100 %', 'One picture pixel per screen pixel', () => zoom(window.devicePixelRatio || 1)), btn('Fit area', 'The chosen area in the middle', () => fit(A)), btn('Fit all', 'Everything on the canvas', () => fit(union(layers()) || App.bbox)),
      E('span', { class: 'muted' }, 'Click a layer or draw a box · wheel: zoom · right-drag or Space: pan'));
    dlg = E('dialog', { id: 'dlgSavePic' },
      U.head = E('div', { class: 'sphead', title: 'Drag to move · double-click: full size, in the middle' }, E('h3', null, 'Save picture'), E('span', { class: 'spacer' }), btn('×', 'Close (Esc)', () => dlg.close(), 'lbclose')),
      E('div', { class: 'spbody' }, E('div', { class: 'spleft' }, cv, zb), E('div', { class: 'spside' },
        E('div', { class: 'subhead' }, 'Area'), E('div', { class: 'btnrow' }, U.box, U.all, U.sel), E('label', null, 'Layer', U.layer), U.onlyL,
        E('div', { class: 'spnums' }, E('label', null, 'X', U.n.x), E('label', null, 'Y', U.n.y), E('label', null, 'W', U.n.w), E('label', null, 'H', U.n.h)), U.snap.el,
        E('div', { class: 'subhead' }, 'Picture'), E('label', null, 'Background', U.back), E('label', null, 'Format', U.format), U.qL,
        E('div', { class: 'subhead' }, 'Metadata'), U.meta.el, U.srcL, U.metaNote,
        E('span', { class: 'spacer' }), U.info, E('div', { class: 'spacts' }, U.copy, U.save))));
    for (const d of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) { const g = E('i', { class: 'spgrip ' + d }); dlg.append(g); grab(g, d); }
    grab(U.head, ''); U.head.addEventListener('dblclick', e => { if (!e.target.closest('button')) { setOpt('win', null); place(); } });
    window.addEventListener('resize', () => { if (dlg.open) place(); });
    document.body.append(dlg);
    cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { if (hover && !drag) { hover = null; draw(); } }); cv.addEventListener('contextmenu', e => e.preventDefault()); cv.addEventListener('auxclick', e => e.preventDefault());
    cv.addEventListener('wheel', e => { e.preventDefault(); const r = cv.getBoundingClientRect(), k = dpr(); zoom(V.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.006 : 0.0015)), (e.clientX - r.left) * k, (e.clientY - r.top) * k); }, { passive: false });
    new ResizeObserver(draw).observe(cv);
    dlg.addEventListener('close', () => { drag = null; space = false; hover = null; seen.clear(); });
    dlg.addEventListener('keydown', e => {
      const t = e.target, typing = t.tagName === 'SELECT' || t.tagName === 'INPUT' && t.type === 'number', mod = e.ctrlKey || e.metaKey;
      if (e.key !== 'Escape') e.stopPropagation();     // nothing in here reaches the canvas behind
      if (mod && e.key.toLowerCase() === 'c' && !typing) { e.preventDefault(); copy(); return; }
      if (mod && (e.key === 'Enter' || /^[szyv]$/i.test(e.key))) { e.preventDefault(); return; }
      if (e.key === 'Enter' && t.tagName !== 'BUTTON') { e.preventDefault(); if (typing) t.blur(); else save(); return; }
      if (typing || mod) return;
      if (e.code === 'Space' && t.tagName !== 'BUTTON' && t.type !== 'checkbox') { e.preventDefault(); if (!space) { space = true; cv.style.cursor = 'grab'; } return; }
      const n = e.shiftKey ? 10 : 1, d = { ArrowLeft: [-n, 0], ArrowRight: [n, 0], ArrowUp: [0, -n], ArrowDown: [0, n] }[e.key];
      if (d && A && t.type !== 'range') { e.preventDefault(); setArea({ ...A, x: A.x + d[0], y: A.y + d[1] }, null); }
    });
    dlg.addEventListener('keyup', e => { if (e.code === 'Space') { space = false; cv.style.cursor = 'crosshair'; } });
    window.addEventListener('blur', () => { space = false; });
    const themed = App.themeChanged; App.themeChanged = () => { themed && themed(); checker = null; draw(); };
  }
  function sync() {
    if (!dlg || !A) return;
    for (const k of 'xywh') if (document.activeElement !== U.n[k]) U.n[k].value = A[k];
    const same = r => r && ['x', 'y', 'w', 'h'].every(k => Math.round(r[k]) === A[k]), sl = App.sel && App.selection.area();
    U.box.classList.toggle('on', same(App.bbox)); U.all.classList.toggle('on', !!same(union(layers()))); U.sel.hidden = !sl; U.sel.classList.toggle('on', !!same(sl));
    U.layer.textContent = ''; U.layer.append(App.el('option', { value: '' }, '— click one or choose —'), ...layers().slice().reverse().filter(bounds).map(L => App.el('option', { value: L.id }, L.name))); U.layer.value = picked ? picked.id : '';
    U.onlyL.hidden = !picked; U.only.checked = !!only; U.onlyT.textContent = picked ? `Only "${picked.name}"` : '';
    const f = opt('format', 'png'); U.qL.hidden = f === 'png'; U.back.options[0].textContent = f === 'jpg' ? 'Transparent (JPEG: white)' : 'Transparent';
    const src = sources(), png = f === 'png'; if (!src.some(L => L.id === U.srcId)) U.srcId = src.length ? src[0].id : null;
    U.src.textContent = ''; U.src.append(...src.map(L => App.el('option', { value: L.id }, L.name + (L.gen.seed != null ? ` (seed ${L.gen.seed})` : '')))); if (U.srcId) U.src.value = U.srcId;
    U.meta.i.disabled = !png || !src.length; U.meta.el.classList.toggle('dim', U.meta.i.disabled); U.srcL.hidden = src.length < 2 || !png || !opt('meta', true);
    U.metaNote.textContent = !png ? 'Only PNG files can carry them. This file will hold just the picture.' : !src.length ? 'No generated layer in this area, so there is nothing to include.' : opt('meta', true) ? `${src.length < 2 ? `From "${src[0].name}". ` : ''}File only: the clipboard gets just the picture.` : 'The file will hold just the picture.';
    const empty = !content().some(L => meets(bounds(L), A)); U.copy.disabled = U.save.disabled = busy || empty;
    U.info.textContent = empty ? 'There is nothing visible in this area.' : `${A.w} × ${A.h} px · ${(A.w * A.h / 1e6).toFixed(2)} MP`;
  }
  SP.open = function () {
    if (App.mode() !== 'canvas') { App.toast('Open a Canvas tab first.'); return; }
    if (App.xform && App.xform.on) { App.toast('Finish the transform first (Apply or Cancel).'); return; }
    if (App.text) App.text.finish();
    if (!layers().some(bounds)) { App.toast('There is no visible raster layer to save.'); return; }
    if (!dlg) build();
    picked = only = lastPick = hover = null; guides = []; checker = null; U.srcId = null;
    const all = union(layers()), sl = App.sel && App.selection.area();
    A = whole(sl || (meets(all, App.bbox) ? App.bbox : all));
    dlg.showModal(); place(); cv.focus({ preventScroll: true });
    V = null; size();                                   // the same view as on the canvas: its middle in the middle, the same zoom
    const v = document.querySelector('#view').getBoundingClientRect(), k = window.devicePixelRatio || 1, z = App.view, vk = App.dpr(), W = v.width, H = v.height, f = Math.min(1, cv.width / k / W, cv.height / k / H);
    V = { s: z.scale * vk * f, ox: 0, oy: 0 }; V.ox = cv.width / 2 - (W / 2 - z.ox) / z.scale * V.s; V.oy = cv.height / 2 - (H / 2 - z.oy) / z.scale * V.s;
    sync(); draw();
  };

  /* ---------- out ---------- */
  async function copy() {
    if (busy || U.copy.disabled) return;
    const c = compose(true); App.clip = c; let sys = false;            // App.clip: Ctrl+V inside the app works even if the system refuses
    try { const p = new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('no picture')), 'image/png')); await navigator.clipboard.write([new ClipboardItem({ 'image/png': await p })]); sys = true; } catch (e) { /* not allowed in this window */ }
    say(sys ? `Copied: ${A.w} × ${A.h} px.` : 'Copied, but only for pasting inside UnstableAI: this window may not use the system clipboard.', !sys);
  }
  const say = (t, bad) => { U.info.textContent = t; U.info.classList.toggle('warnnote', !!bad); setTimeout(() => { if (U.info.textContent === t) { U.info.classList.remove('warnnote'); sync(); } }, 6000); };
  async function save() {
    if (busy || U.save.disabled) return;
    const f = opt('format', 'png'), L = picked || layers()[layers().length - 1], tab = App.activeTab && App.activeTab(), name = ((only && L ? L.name : tab ? tab.name : 'picture').replace(/[^\p{L}\p{N} _-]+/gu, '_').trim() || 'picture').slice(0, 60);
    busy = true; sync();
    try {
      let path = null;
      try { path = (await App.api('/api/dialog', { mode: 'savepic', format: f, name, dir: opt('dir', '') })).path; } catch (e) { path = null; }        // no file dialog here: the browser downloads it
      if (path === '') return;                         // cancelled
      const src = sources().find(l => l.id === U.srcId), meta = f === 'png' && opt('meta', true) && src ? src.gen : null;
      const r = await App.api('/api/save_picture', { image: compose().toDataURL('image/png'), path, format: f, quality: opt('quality', 95), meta });
      if (r instanceof Response) {
        const a = App.el('a', { href: URL.createObjectURL(await r.blob()), download: `${name}.${f}` }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        dlg.close(); App.toast('Picture downloaded.', 3000);
      } else { setOpt('dir', r.dir); dlg.close(); App.toast(`Saved ${r.w} × ${r.h} px → ${r.file}`, 5000); }
    } catch (e) { say(e.message, true); } finally { busy = false; if (dlg.open) { const t = U.info.textContent, w = U.info.classList.contains('warnnote'); sync(); if (w) U.info.textContent = t; } }
  }
  App.initSavePic = () => { const b = document.querySelector('#btnSavePic'); if (b) b.addEventListener('click', SP.open); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', App.initSavePic); else App.initSavePic();
})();

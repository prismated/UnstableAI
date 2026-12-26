/* Select tool (S): a selection on the canvas, made with a box, a lasso, a smart brush (edges + similar colours), by pointing at
   subjects, or by a text (both SAM 3 in ComfyUI). It can be moved or transformed - ripped out of the layer or as a
   duplicate -, or become an inpaint mask or a regional prompt.
   App.sel (one per tab, null = nothing): {x, y, w, h, a: alpha 0..255 per pixel, grow, feather, float: ids of the layers
   already lifted from it}. A selection is never changed in place, so undo steps can simply keep the old one. */
'use strict';
(function () {
  const S = App.selection = {};
  const METHODS = [['box', 'Box', 'Drag a rectangle'], ['lasso', 'Lasso', 'Draw round it'], ['smart', 'Smart brush', 'Brush over it: edges and similar colours are followed'],
    ['subject', 'Subjects', 'Point at a subject and click it (SAM 3 in ComfyUI)'], ['prompt', 'By text', 'Write what to select (SAM 3 in ComfyUI)']];
  const MODES = [['new', 'New', 'Each selection replaces the last one'], ['add', '+ Add', 'Add to the selection (or hold Shift)'], ['sub', '− Subtract', 'Take away from the selection (or hold Alt)']];
  const COL = { new: [80, 190, 255], add: [90, 225, 130], sub: [255, 95, 95] };
  const ui = () => App.ui, opt = (k, d) => ui()['sel_' + k] ?? d, setOpt = (k, v) => { ui()['sel_' + k] = v; App.saveStateSoon(); };
  const method = () => METHODS.some(m => m[0] === opt('method')) ? opt('method') : 'lasso';
  const canvasTab = () => App.mode() === 'canvas';
  let mode = 'new', auto = false, bar = null, B = {}, stroke = null, poly = null, dup = false, busy = null, note = null;
  let found = {};                                  // {subject: map, prompt: map}: what SAM 3 found last
  const mapOn = () => !!opt('map', false);          // the segmentation shown as a colour map (F6, and the switch in the bar)
  let again = false;
  let hover = -1, depth = 0, stackKey = '', mods = '';
  const wait = f => { cancelAnimationFrame(wait.t); wait.t = requestAnimationFrame(f); };

  /* ---------- masks: plain pixel areas {x, y, w, h, a} ---------- */
  function trim(m) {
    const { w, h, a } = m; let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) if (a[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; }
    if (x1 < 0) return null;
    if (!x0 && !y0 && x1 === w - 1 && y1 === h - 1) return m;
    const W = x1 - x0 + 1, H = y1 - y0 + 1, o = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) o.set(a.subarray((y + y0) * w + x0, (y + y0) * w + x0 + W), y * W);
    return { x: m.x + x0, y: m.y + y0, w: W, h: H, a: o };
  }
  function join(p, q, how) {                       // how: add | sub
    if (!p) return how === 'add' ? q : null;
    if (!q) return p;
    const x0 = how === 'add' ? Math.min(p.x, q.x) : p.x, y0 = how === 'add' ? Math.min(p.y, q.y) : p.y;
    const x1 = how === 'add' ? Math.max(p.x + p.w, q.x + q.w) : p.x + p.w, y1 = how === 'add' ? Math.max(p.y + p.h, q.y + q.h) : p.y + p.h;
    const w = x1 - x0, h = y1 - y0, o = new Uint8Array(w * h);
    for (let y = 0; y < p.h; y++) o.set(p.a.subarray(y * p.w, (y + 1) * p.w), (y + p.y - y0) * w + p.x - x0);
    for (let y = Math.max(y0, q.y); y < Math.min(y1, q.y + q.h); y++) for (let x = Math.max(x0, q.x); x < Math.min(x1, q.x + q.w); x++) {
      const i = (y - y0) * w + x - x0, v = q.a[(y - q.y) * q.w + x - q.x];
      if (how === 'add') { if (v > o[i]) o[i] = v; } else if (v) o[i] = Math.round(o[i] * (255 - v) / 255);
    }
    return trim({ x: x0, y: y0, w, h, a: o });
  }
  function fromCanvas(c, x, y) {
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data, a = new Uint8Array(c.width * c.height);
    for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
    return trim({ x, y, w: c.width, h: c.height, a });
  }
  const canvases = new WeakMap();                  // alpha array -> {colour: canvas}
  function toCanvas(m, col = [255, 255, 255]) {
    let c = canvases.get(m.a); if (!c) canvases.set(m.a, c = {});
    const k = col.join();
    if (c[k]) return c[k];
    const cv = App.makeCanvas(m.w, m.h), x = cv.getContext('2d'), im = x.createImageData(m.w, m.h), u = new Uint32Array(im.data.buffer);
    const rgb = col[0] | col[1] << 8 | col[2] << 16;
    for (let i = 0; i < u.length; i++) if (m.a[i]) u[i] = (m.a[i] << 24 | rgb) >>> 0;
    x.putImageData(im, 0, 0);
    return c[k] = cv;
  }
  /* round off the stairs of a hard mask */
  function smooth(b, w, h) {
    const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) t[i] = (x ? b[i - 1] : 0) + b[i] * 2 + (x < w - 1 ? b[i + 1] : 0);
    for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) {
      const v = (y ? t[i - w] : 0) + t[i] * 2 + (y < h - 1 ? t[i + w] : 0);       // 0..16
      o[i] = Math.max(0, Math.min(255, (v / 16 - 0.5) * 255 * 1.6 + 127.5));
    }
    return o;
  }

  /* ---------- grow and feather: the distance to the outline, so the sliders only re-read it ---------- */
  const PAD = 130, dists = new WeakMap(), effs = new WeakMap();
  function distance(s) {
    let d = dists.get(s.a); if (d) return d;
    const k = (s.w + 2 * PAD) * (s.h + 2 * PAD) > 6e6 ? 2 : 1, W = Math.ceil((s.w + 2 * PAD) / k), H = Math.ceil((s.h + 2 * PAD) / k);      // very large: at half size
    const inside = new Uint8Array(W * H), outside = new Uint8Array(W * H).fill(1);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = x * k - PAD, sy = y * k - PAD;
      if (sx >= 0 && sy >= 0 && sx < s.w && sy < s.h && s.a[sy * s.w + sx] > 127) { inside[y * W + x] = 1; outside[y * W + x] = 0; }
    }
    const o = App.edt(inside, W, H), i = App.edt(outside, W, H), v = new Float32Array(W * H);
    for (let n = 0; n < v.length; n++) v[n] = (inside[n] ? 0.5 - i[n] : o[n] - 0.5) * k;
    d = { W, H, k, v }; dists.set(s.a, d); return d;
  }
  /* the selection as it is used: grown / shrunk and feathered */
  function effective(s) {
    if (!s) return null;
    const g = s.grow || 0, f = s.feather || 0;
    if (!g && !f) return s;
    const c = effs.get(s.a), key = g + ',' + f;
    if (c && c.key === key) return c.m && { ...c.m, x: s.x + c.dx, y: s.y + c.dy };
    const D = distance(s), a = new Uint8Array(D.W * D.H), span = Math.max(1, 2 * f);
    for (let n = 0; n < a.length; n++) { let t = Math.max(0, Math.min(1, (g - D.v[n]) / span + 0.5)); if (f) t = t * t * (3 - 2 * t); a[n] = Math.round(t * 255); }
    let m = { x: 0, y: 0, w: D.W, h: D.H, a };
    if (D.k > 1) { const b = App.makeCanvas(D.W * D.k, D.H * D.k), x = b.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(toCanvas(m), 0, 0, b.width, b.height); m = fromCanvas(b, 0, 0); } else m = trim(m);
    const dx = m ? m.x - PAD : 0, dy = m ? m.y - PAD : 0;
    effs.set(s.a, { key, m, dx, dy });
    return m && { ...m, x: s.x + dx, y: s.y + dy };
  }

  /* ---------- the selection ---------- */
  function set(m, how) {
    m = m && trim(m); if (!m && how !== 'new') return;
    App.pushSelUndo();
    const old = App.sel, base = how === 'new' ? null : old;
    const r = how === 'new' ? m : join(base, m, how);
    App.sel = r ? { x: r.x, y: r.y, w: r.w, h: r.h, a: r.a, grow: base ? base.grow || 0 : 0, feather: base ? base.feather || 0 : opt('feather', 0), float: null } : null;
    S.changed();
  }
  S.changed = () => { syncBar(); if (App.syncToolHint) App.syncToolHint(); if (App.adjSelection) App.adjSelection(); if (App.bgfixSelection) App.bgfixSelection(); App.requestRender(); };
  const fresh = () => { if (auto) { mode = 'new'; auto = false; } };          // Add was only for the next strokes
  S.clear = () => { if (!App.sel) return; App.pushSelUndo(); App.sel = null; fresh(); S.changed(); };
  S.all = () => { const b = App.bbox; set({ x: b.x, y: b.y, w: b.w, h: b.h, a: new Uint8Array(b.w * b.h).fill(255) }, 'new'); };
  S.invert = () => { const b = App.bbox, e = App.sel; set(join({ x: b.x, y: b.y, w: b.w, h: b.h, a: new Uint8Array(b.w * b.h).fill(255) }, e, 'sub'), 'new'); };
  S.inside = p => { const e = effective(App.sel); if (!e) return false; const x = Math.floor(p.x - e.x), y = Math.floor(p.y - e.y); return x >= 0 && y >= 0 && x < e.w && y < e.h && e.a[y * e.w + x] > 100; };
  const floats = () => { const s = App.sel, l = s && s.float && s.float.map(id => App.layers.find(L => L.id === id)); return l && l.every(L => L && L.visible) && l.includes(App.active()) ? l : null; };

  /* ---------- out of the layer ---------- */
  function piece(L, e) {                           // the selected pixels of a layer
    const x0 = Math.max(e.x, L.x), y0 = Math.max(e.y, L.y), x1 = Math.min(e.x + e.w, L.x + L.canvas.width), y1 = Math.min(e.y + e.h, L.y + L.canvas.height);
    if (x1 <= x0 || y1 <= y0) return null;
    const c = App.makeCanvas(x1 - x0, y1 - y0), x = c.getContext('2d');
    x.drawImage(App.mask.px(L), L.x - x0, L.y - y0); x.globalCompositeOperation = 'destination-in'; x.drawImage(toCanvas(e), e.x - x0, e.y - y0);
    const b = App.trimBounds({ canvas: c, ctx: x, x: x0, y: y0 });
    return b && { L, c, x: x0, y: y0 };
  }
  /* which layers it works on: the current one (or all layers selected in the list), never another one */
  function pieces() {
    const e = effective(App.sel); if (!e) return [];
    const s = App.selected(), l = s.filter(L => L.visible).map(L => piece(L, e)).filter(Boolean);
    if (!l.length) App.toast(!s.length ? 'Select a layer first.' : s.some(L => L.visible) ? `"${App.active().name}" has nothing inside the selection. Choose the layer to work on in the Layers list.` : 'The current layer is hidden.', 4000);
    return l;
  }
  function hole(L, e) {
    const c = App.cloneCanvas(L.canvas), x = c.getContext('2d');
    x.globalCompositeOperation = 'destination-out'; x.drawImage(toCanvas(e), e.x - L.x, e.y - L.y);
    App.setLayerCanvas(L, c, L.x, L.y);            // a new buffer: the old one belongs to the undo step
  }
  /* the selected pixels as layers of their own, right above where they come from; copy = the source stays whole */
  S.lift = function (copy) {
    const ps = pieces(), e = effective(App.sel); if (!ps.length) return null;
    App.pushDocUndo();
    const made = ps.map(({ L, c, x, y }) => {
      const name = L.name + (copy ? ' copy' : ' cut'), D = App.newLayer(L.type, name, App.copyProps(L));
      D.name = name; D.fromPsd = false;
      App.setLayerCanvas(D, c, x, y);
      if (!copy) hole(L, e);
      App.layers.splice(App.layers.indexOf(L) + 1, 0, D);
      return D;
    });
    App.activeId = made[made.length - 1].id; App.selIds = new Set(made.map(l => l.id));
    App.sel = { ...App.sel, float: made.map(l => l.id) };
    App.pristine = false; App.layersChanged(); App.saveStateSoon(); S.changed();
    return made;
  };
  S.toLayer = copy => { const m = S.lift(copy); if (m) App.toast(`"${m[0].name}" is a layer of its own now${m.length > 1 ? ` (and ${m.length - 1} more)` : ''}.`, 2500); };
  S.erase = function () {
    const A = App.active(); if (App.mask.editing(A)) { S.eraseOn(App.mask.target(A)); return; }        // on a mask: hidden
    const ps = pieces(), e = effective(App.sel); if (!ps.length) return;
    App.pushDocUndo(); ps.forEach(p => hole(p.L, e)); App.pristine = false; App.layersChanged(); App.saveStateSoon();
  };
  /* Transform: the lifted pixels get the handles. Cancel puts everything back, the selection too. */
  S.transform = function (copy = dup) {
    let l = floats(); const lifted = !l || copy;
    if (lifted) l = S.lift(copy);
    if (!l) return true;
    App.selIds = new Set(l.map(L => L.id)); App.activeId = l[l.length - 1].id;
    const keep = App.sel, after = esc => { if (esc) S.clear(); else App.setTool('select'); };      // Esc drops the selection too, the Cancel button keeps it
    App.sel = null;
    App.setTool('move');
    if (App.xform.start('free', l, lifted ? esc => { App.doUndo(); after(esc); } : esc => { App.sel = keep; after(esc); })) App.setTool('xform');
    return true;
  };
  /* ---------- painting tools only work inside the selection ---------- */
  S.area = () => effective(App.sel);
  /* cut a picture (its top left corner at x, y) down to the selection */
  S.cut = function (ctx, x, y, k = 1) {
    const e = effective(App.sel); if (!App.sel) return;
    ctx.save(); ctx.setTransform(k, 0, 0, k, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'destination-in';
    if (e) ctx.drawImage(toCanvas(e), e.x - x, e.y - y); else ctx.clearRect(0, 0, 1e5, 1e5);
    ctx.restore();
  };
  /* before / after of a whole-layer change: after inside the selection, before outside (both may be scaled previews) */
  S.limit = function (L, before, after) {
    const e = effective(App.sel); if (!App.sel) return after;
    const w = after.width, h = after.height, k = w / L.canvas.width, c = App.makeCanvas(w, h), x = c.getContext('2d');
    x.drawImage(before, 0, 0, w, h);
    if (!e) return c;
    x.setTransform(k, 0, 0, h / L.canvas.height, 0, 0); x.globalCompositeOperation = 'destination-out'; x.drawImage(toCanvas(e), e.x - L.x, e.y - L.y);
    const a = App.cloneCanvas(after), ax = a.getContext('2d'); S.cut(ax, L.x, L.y, k);
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalCompositeOperation = 'lighter'; x.drawImage(a, 0, 0);
    return c;
  };
  S.picture = () => { const e = effective(App.sel); return e && toCanvas(e); };
  S.eraseOn = function (L) { const e = effective(App.sel); if (!e) return; if (L.type === 'mask') { App.mask.area(L, App.mask.black(toCanvas(e)), e.x, e.y, 0); return; } App.pushUndo(L, L.canvas); hole(L, e); App.requestRender(); };
  S.fillOn = function (L, color) {
    const e = effective(App.sel); if (!e) return;
    App.pushUndo(L); App.ensureRect(L, e.x, e.y, e.x + e.w, e.y + e.h);
    const c = App.cloneCanvas(toCanvas(e)), x = c.getContext('2d'); x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, e.w, e.h);
    L.ctx.drawImage(c, e.x - L.x, e.y - L.y); App.touch(L); App.requestRender();
  };
  S.toMask = function (type) {
    const e = effective(App.sel); if (!e) return;
    App.pushDocUndo();
    const M = App.newLayer(type, null, { x: e.x, y: e.y, canvas: App.cloneCanvas(toCanvas(e)) });
    M.ctx = M.canvas.getContext('2d'); M.ctx.globalCompositeOperation = 'source-in'; M.ctx.fillStyle = M.color; M.ctx.fillRect(0, 0, e.w, e.h); M.ctx.globalCompositeOperation = 'source-over';
    App.touch(M); App.layers.push(M); App.activeId = M.id; App.selIds = new Set([M.id]); App.sel = null; App.pristine = false;
    if (App.ui.collapsedGroups) delete App.ui.collapsedGroups[type];
    App.layersChanged(); App.saveStateSoon(); S.changed();
    if (type === 'region') setTimeout(() => { const t = $(`#layerList [data-rid="${M.id}"] .regpos`); if (t) t.focus(); }, 60);
    App.toast(type === 'region' ? `"${M.name}" created – write its prompt under the layer.` : `"${M.name}" created.`, 3000);
  };
  /* copy / cut (Ctrl+C / Ctrl+X): only what is selected */
  S.clip = function (merged) {
    const e = effective(App.sel); if (!e) return null;
    const b = { x: e.x, y: e.y, w: e.w, h: e.h };
    const L = App.active(), c = merged ? App.composeBox(l => l.type === 'raster', true, b) : App.composeBox(l => l === L, false, b, true), x = c.getContext('2d');
    x.globalCompositeOperation = 'destination-in'; x.drawImage(toCanvas(e), 0, 0); x.globalCompositeOperation = 'source-over';
    return c;
  };

  /* dragging the selected pixels: Move tool, or Ctrl+drag with the Select tool */
  S.grab = (p, e) => ({ kind: 'selmove', p, sx: e.clientX, sy: e.clientY, copy: dup || e.altKey, l: null });
  S.drag = function (d, p, e) {
    if (!d.l) {
      if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 3 || d.off) return;
      const f = floats();
      if (f && !e.altKey) { App.pushDocUndo(); d.l = f; App.selIds = new Set(f.map(L => L.id)); App.activeId = f[f.length - 1].id; } else d.l = S.lift(d.copy);
      if (!d.l) { d.off = true; return; }
      d.at = d.l.map(L => [L.x, L.y]); d.s = App.sel;
    }
    let dx = Math.round(p.x - d.p.x), dy = Math.round(p.y - d.p.y);
    if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
    d.l.forEach((L, i) => { L.x = d.at[i][0] + dx; L.y = d.at[i][1] + dy; });
    App.sel = { ...d.s, x: d.s.x + dx, y: d.s.y + dy };
  };
  S.nudge = function (dx, dy) {                    // arrow keys with the Move tool
    let f = floats();
    if (f) App.pushDocUndo(); else f = S.lift(dup);
    if (!f) return;
    for (const L of f) { L.x += dx; L.y += dy; }
    App.sel = { ...App.sel, x: App.sel.x + dx, y: App.sel.y + dy }; App.saveStateSoon(); App.requestRender();
  };

  /* ---------- smart brush: spreads from the brushed pixels over similar colours, and stops at edges ----------
     Colours are compared in CIELAB (how different they look); a table holds every colour in steps of 4. */
  let LAB = null, near = null, pal = [];
  function labTable() {
    if (LAB) return;
    LAB = new Float32Array(262145 * 3); near = new Float32Array(262145);
    const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }, f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116, L1 = Array.from({ length: 64 }, (_, i) => lin(i * 4 + 2));
    for (let r = 0, i = 0; r < 64; r++) for (let g = 0; g < 64; g++) for (let b = 0; b < 64; b++, i += 3) {
      const X = f((0.4124 * L1[r] + 0.3576 * L1[g] + 0.1805 * L1[b]) / 0.9505), Y = f(0.2126 * L1[r] + 0.7152 * L1[g] + 0.0722 * L1[b]), Z = f((0.0193 * L1[r] + 0.1192 * L1[g] + 0.9505 * L1[b]) / 1.089);
      LAB[i] = 116 * Y - 16; LAB[i + 1] = 500 * (X - Y); LAB[i + 2] = 200 * (Y - Z);
    }
    LAB[262144 * 3] = -300;                        // empty pixels: like nothing else
  }
  const labDist = (i, j) => { i *= 3; j *= 3; const a = LAB[i] - LAB[j], b = LAB[i + 1] - LAB[j + 1], c = LAB[i + 2] - LAB[j + 2]; return Math.sqrt(a * a + b * b + c * c); };
  let pic = null;
  /* the picture it looks at: everything visible, or the active layer */
  function picture() {
    const only = opt('look', 'all') === 'layer' && App.active(), ls = App.layers.filter(L => only ? L === only : L.visible && L.type === 'raster'), b = App.bbox;
    const key = App.tabId + JSON.stringify([ls.map(L => [L.id, L.ver, L.x, L.y, L.opacity, L.blend, App.mask.sig(L), App.adjust.sig(L)]), b]);
    if (pic && pic.key === key) return pic;
    let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
    for (const L of ls) { const r = App.layerBounds(L); if (r) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); } }
    if ((x1 - x0) * (y1 - y0) > 4e7) { x0 = b.x; y0 = b.y; x1 = b.x + b.w; y1 = b.y + b.h; }          // huge canvas: only the box
    const w = x1 - x0, h = y1 - y0, c = App.makeCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
    for (const L of ls) { if (!only) { x.globalAlpha = L.opacity; x.globalCompositeOperation = App.blendOp(L); } x.drawImage(App.mask.px(L), L.x - x0, L.y - y0); }
    const d = x.getImageData(0, 0, w, h).data, bin = new Uint32Array(w * h);
    for (let i = 0, q = 0; i < bin.length; i++, q += 4) bin[i] = d[q + 3] < 8 ? 262144 : (d[q] >> 2) << 12 | (d[q + 1] >> 2) << 6 | d[q + 2] >> 2;
    return pic = { key, x: x0, y: y0, w, h, bin, stack: new Int32Array(w * h) };
  }
  function smartStart(p, how) {
    labTable(); pal = []; near.fill(-1);
    const P = picture();
    stroke = { P, how, last: p, disc: new Uint8Array(P.w * P.h), seed: new Uint8Array(P.w * P.h), seeds: [], hist: new Map(), got: null, t: 0, ms: 0 };
    stamp(p); grow();
  }
  function stamp(p) {
    const { P, disc, seed, seeds, hist } = stroke, r = Math.max(0.6, opt('size', 40) / 2), rs = Math.max(0.6, r * 0.35), cx = p.x - P.x, cy = p.y - P.y;
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(P.h - 1, cy + r); y++) for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(P.w - 1, cx + r); x++) {
      const q = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2, i = y * P.w + x;
      if (q > r * r) continue;
      disc[i] = 1;
      if (q <= rs * rs && !seed[i]) { seed[i] = 1; seeds.push(i); hist.set(P.bin[i], (hist.get(P.bin[i]) || 0) + 1); }
    }
  }
  function grow() {
    const { P, disc, seed, seeds, hist } = stroke, { w, h, bin, stack } = P, t0 = performance.now();
    if (!seeds.length) { stroke.got = null; return; }
    // the colours to look for: the common ones under the brush's middle, each clearly different from the others
    const want = [...hist].sort((a, b) => b[1] - a[1]), next = [];
    for (const [c, n] of want) { if (next.length >= 14 || (next.length && n < seeds.length * 0.01)) break; if (next.every(o => labDist(o, c) > 3)) next.push(c); }
    if (next.join() !== pal.join()) { pal = next; near.fill(-1); }
    const tol = opt('tol', 14), e = opt('edge', 50), edge = e ? 45 * (1 - e / 100) ** 1.6 + 3 : Infinity, spread = opt('spread', true);
    const ok = new Uint8Array(w * h); let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
    const seen = i => { const y = i / w | 0, x = i - y * w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; };
    for (const i of seeds) { ok[i] = 1; stack[n++] = i; seen(i); }
    while (n) {
      const i = stack[--n], x = i % w;
      for (let k = 0; k < 4; k++) {
        const j = k === 0 ? (x ? i - 1 : -1) : k === 1 ? (x < w - 1 ? i + 1 : -1) : k === 2 ? i - w : i + w;
        if (j < 0 || j >= ok.length || ok[j] || (!spread && !disc[j])) continue;
        const c = bin[j]; let d = near[c];
        if (d < 0) { d = Infinity; for (const o of pal) d = Math.min(d, labDist(o, c)); near[c] = d; }
        if (d > tol) continue;
        ok[j] = 1; seen(j);
        const jx = j % w, g = Math.max(labDist(bin[jx ? j - 1 : j], bin[jx < w - 1 ? j + 1 : j]), labDist(bin[j >= w ? j - w : j], bin[j + w < ok.length ? j + w : j]));
        if (g <= edge) stack[n++] = j;             // on an edge: this pixel still counts, but nothing spreads from it
      }
    }
    const W = x1 - x0 + 3, H = y1 - y0 + 3, b = new Uint8Array(W * H);
    for (let y = y0; y <= y1; y++) b.set(ok.subarray(y * w + x0, y * w + x1 + 1), (y - y0 + 1) * W + 1);
    fillHoles(b, W, H, Math.max(12, tol * 4));
    stroke.got = trim({ x: P.x + x0 - 1, y: P.y + y0 - 1, w: W, h: H, a: smooth(b, W, H) });
    stroke.ms = performance.now() - t0; stroke.t = performance.now();
  }
  /* specks inside (noise, grain) up to a small size belong to it */
  function fillHoles(b, w, h, max) {
    const seen = new Uint8Array(w * h), q = [];
    for (let s = 0; s < b.length; s++) {
      if (b[s] || seen[s]) continue;
      q.length = 0; q.push(s); seen[s] = 1; let open = false;
      for (let n = 0; n < q.length; n++) {
        const i = q[n], x = i % w;
        if (!x || x === w - 1 || i < w || i >= b.length - w) open = true;
        for (const j of [x ? i - 1 : i, x < w - 1 ? i + 1 : i, i - w, i + w]) if (j >= 0 && j < b.length && !b[j] && !seen[j]) { seen[j] = 1; q.push(j); }
      }
      if (!open && q.length <= max) for (const i of q) b[i] = 1;
    }
  }
  function smartTo(p) {
    const a = stroke.last, r = Math.max(1, opt('size', 40) / 6), n = Math.max(1, Math.ceil(Math.hypot(p.x - a.x, p.y - a.y) / r));
    for (let i = 1; i <= n; i++) stamp({ x: a.x + (p.x - a.x) * i / n, y: a.y + (p.y - a.y) * i / n });
    stroke.last = p;
    if (performance.now() - stroke.t > Math.max(30, stroke.ms * 1.5)) grow();
  }

  /* ---------- lasso ---------- */
  function lassoMask(q) {
    if (q.length < 3) return null;
    const x0 = Math.floor(Math.min(...q.map(p => p.x))), y0 = Math.floor(Math.min(...q.map(p => p.y))), w = Math.ceil(Math.max(...q.map(p => p.x))) - x0, h = Math.ceil(Math.max(...q.map(p => p.y))) - y0;
    if (w < 1 || h < 1 || w * h > 1.2e8) return null;
    const c = App.makeCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
    x.beginPath(); q.forEach((p, i) => i ? x.lineTo(p.x - x0, p.y - y0) : x.moveTo(p.x - x0, p.y - y0)); x.closePath(); x.fill();
    return fromCanvas(c, x0, y0);
  }
  /* the box: whole pixels. Shift / Alt pressed after the drag began (held from the start they mean add / subtract): square, from the centre */
  function boxPts(d, p, e) {
    if (!e.shiftKey) d.sh = false; if (!e.altKey) d.al = false;
    let w = p.x - d.box.x, h = p.y - d.box.y;
    if (e.shiftKey && !d.sh) { const s = Math.max(Math.abs(w), Math.abs(h)); w = w < 0 ? -s : s; h = h < 0 ? -s : s; }
    const c = e.altKey && !d.al, x0 = Math.round(c ? d.box.x - w : d.box.x), y0 = Math.round(c ? d.box.y - h : d.box.y), x1 = Math.round(d.box.x + w), y1 = Math.round(d.box.y + h);
    return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  }
  function closePoly() { const q = poly; poly = null; const m = q && lassoMask(q.pts); if (m) set(m, q.how); App.requestRender(); syncBar(); }

  /* ---------- subjects (SAM 3) ----------
     The server sends pictures that hold 24 masks each (one per colour bit), largest first. */
  async function decode(r, box) {
    const F = { ...r, box, bits: [], tints: {}, map: null };
    for (const src of r.masks) {
      const im = await App.loadImage(src), c = App.makeCanvas(r.w, r.h), x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(im, 0, 0); F.bits.push(new Uint32Array(x.getImageData(0, 0, r.w, r.h).data.buffer));
    }
    F.has = (i, n) => F.bits[i / 24 | 0][n] >>> (i % 24) & 1;
    F.area = new Array(r.count).fill(0);
    F.bits.forEach((d, k) => { const a = new Uint32Array(24); for (let n = 0; n < d.length; n++) for (let v = d[n] & 0xffffff; v; v &= v - 1) a[31 - Math.clz32(v & -v)]++; for (let b = 0; b < 24 && k * 24 + b < r.count; b++) F.area[k * 24 + b] = a[b]; });
    return F;
  }
  const hue = i => { const h = i * 137.508 % 360, f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (0.58 - 0.42 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }; return [f(0), f(8), f(4)]; };
  /* mask number i in canvas pixels */
  function subjectMask(F, i) {
    const { w, h, box } = F, b = new Uint8Array(w * h);
    for (let n = 0; n < b.length; n++) b[n] = F.has(i, n);
    const m = { x: 0, y: 0, w, h, a: smooth(b, w, h) };
    if (w === box.w && h === box.h) return trim({ ...m, x: box.x, y: box.y });
    const c = App.makeCanvas(box.w, box.h), x = c.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'high'; x.drawImage(toCanvas(m), 0, 0, box.w, box.h);
    return fromCanvas(c, box.x, box.y);
  }
  const cached = (F, i) => F.tints[i] || (F.tints[i] = subjectMask(F, i) || { x: 0, y: 0, w: 1, h: 1, a: new Uint8Array(1) });
  /* what is under the pointer: "whole" = the biggest thing there that is not most of the picture, "part" = the smallest; Tab = the next one */
  function under(p) {
    const F = current(); if (!F || !F.count) return -1;
    const x = Math.floor((p.x - F.box.x) / F.box.w * F.w), y = Math.floor((p.y - F.box.y) / F.box.h * F.h);
    if (x < 0 || y < 0 || x >= F.w || y >= F.h) return -1;
    const n = y * F.w + x, l = []; for (let i = 0; i < F.count; i++) if (F.has(i, n)) l.push(i);
    l.sort((a, b) => F.area[b] - F.area[a]);         // largest first
    if (!l.length) return -1;
    if (l.join() !== stackKey) { stackKey = l.join(); depth = 0; }
    const small = l.slice().reverse(), whole = F.matches != null ? 0 : l.findIndex(i => F.area[i] < F.w * F.h * 0.6);      // a match counts whole, however large
    const order = opt('pick', 'whole') === 'part' ? small : whole < 0 ? l.slice().reverse() : l.slice(whole).concat(l.slice(0, whole));
    return order[depth % order.length];
  }
  const current = () => method() === 'subject' || method() === 'prompt' ? found[method()] && found[method()].tab === App.tabId ? found[method()] : null : null;
  function say(text, tab) { note = text ? { text, tab } : null; syncBar(); }
  S.find = async function (kind, keep) {            // keep: only the parts are looked for again, the selection stays
    if (busy) { again = kind; return; }
    const box = { ...App.bbox }, img = App.boxPicture(box), tab = App.tabId, how = mode;
    if (!img) { say('There is no visible picture in the bounding box.'); return; }
    const text = opt('text', '').trim();
    if (kind === 'prompt' && !text) { say('Write what to select, for example: person, red car'); if (B.text) B.text.focus(); return; }
    const me = busy = {}; hover = -1; say(null);
    try {
      const r = await App.api('/api/segment', { image: img.toDataURL('image/png'), mode: kind === 'prompt' ? 'prompt' : 'everything', prompt: text, threshold: opt('conf', 50) / 100, sensitivity: kind === 'prompt' ? opt('tdetail', 98) : opt('sens', 65) });
      if (r.setup) { busy = null; say(r.setup, r.tab); return; }
      const F = await decode(r, box); F.tab = tab; F.text = text;
      found[kind === 'prompt' ? 'prompt' : 'subject'] = F;
      busy = null;
      if (!F.count) { say(kind === 'prompt' ? `Nothing found for "${text}". Try other words or a lower Certainty.` : 'No subjects found in this picture.'); return; }
      if (kind === 'prompt') {
        if (App.tabId !== tab) return;
        if (keep && App.sel) { say(`${F.matches} matches. Parts inside: ${F.parts}. The selection was kept.`); return; }
        let all = null; for (let i = 0; i < F.matches; i++) all = join(all, cached(F, i), 'add');
        set(all, how); say(F.simple ? `${F.matches} found and selected. For their parts, update the UnstableAI nodes.` : `${F.matches} found and selected. Parts inside: ${F.parts}. Tab or Pick › parts reaches the parts; Alt+click takes one away.`, F.simple ? 'packs' : null);
      } else say(`${F.count} subjects and parts. Something missing? Raise Sensitivity.`);
    } catch (e) { say(e.message); } finally { if (busy === me) busy = null; syncBar(); App.requestRender(); if (again) { const k = again; again = false; if (App.tool === 'select' && method() === (k === 'prompt' ? 'prompt' : 'subject')) S.find(k, k === 'prompt'); } }
  };
  function colourMap(F) {
    if (F.map) return F.map;
    const c = App.makeCanvas(F.w, F.h), x = c.getContext('2d'), im = x.createImageData(F.w, F.h), u = new Uint32Array(im.data.buffer);
    // the smallest area of every pixel is on top
    const col = Array.from({ length: F.count }, (_, i) => { const [r, g, b] = hue(i); return (255 << 24 | b << 16 | g << 8 | r) >>> 0; }), best = new Uint32Array(u.length).fill(0xffffffff);
    F.bits.forEach((d, k) => { for (let n = 0; n < d.length; n++) for (let v = d[n] & 0xffffff; v; v &= v - 1) { const i = k * 24 + 31 - Math.clz32(v & -v); if (F.area[i] < best[n]) { best[n] = F.area[i]; u[n] = col[i]; } } });
    x.putImageData(im, 0, 0);
    return F.map = c;
  }
  S.toggleDebug = function () {
    const on = !mapOn(); setOpt('map', on);
    if (on && App.tool !== 'select') App.setTool('select');
    App.requestRender(); syncBar();
    if (on && !debugMap()) App.toast('Segmentation map on. It appears once Subjects or By text has looked at the picture.', 3000);
  };
  const debugMap = () => { const F = current() || found.subject || found.prompt; return F && F.tab === App.tabId && F.count ? F : null; };

  /* ---------- pointer (canvas.js hands over while the tool is on) ---------- */
  const near2 = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) * App.view.scale < 6;
  const howFor = e => e && e.shiftKey ? 'add' : e && e.altKey ? 'sub' : mode;
  S.down = function (p, e) {
    const how = howFor(e), m = method();
    if ((e.ctrlKey || e.metaKey) && App.sel && !poly) return S.inside(p) ? S.grab(p, e) : { kind: 'done' };
    if (m === 'smart') { smartStart(p, how); return { kind: 'select' }; }
    if (m === 'box') return { kind: 'select', box: p, pts: null, how, sh: e.shiftKey, al: e.altKey, sx: e.clientX, sy: e.clientY };
    if (m === 'lasso') {
      if (poly) {
        if (poly.pts.length > 2 && Math.hypot(p.x - poly.pts[0].x, p.y - poly.pts[0].y) * App.view.scale < 10 || (performance.now() - poly.t < 350 && near2(p, poly.pts[poly.pts.length - 1]))) { closePoly(); return { kind: 'done' }; }
        poly.pts.push(p); poly.t = performance.now(); return { kind: 'done' };
      }
      return { kind: 'select', lasso: [p], how, sx: e.clientX, sy: e.clientY };
    }
    const i = under(p), F = current();
    if (i >= 0) set(cached(F, i), how);
    else if (!busy && !F) S.find(m === 'prompt' ? 'prompt' : 'everything');
    return { kind: 'done' };
  };
  S.move = function (d, p, e) {
    if (d.box) { d.far = d.far || Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 4; if (d.far) d.pts = boxPts(d, p, e); return; }
    if (d.lasso) { const l = d.lasso[d.lasso.length - 1]; if (Math.hypot(p.x - l.x, p.y - l.y) * App.view.scale > 1.5) d.lasso.push(p); d.far = d.far || Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 4; } else if (stroke) smartTo(p);
  };
  S.up = function (d) {
    if (d.box) {
      const m = d.pts && lassoMask(d.pts);
      if (m) set(m, d.how); else if (!d.far && d.how === 'new' && App.sel) S.clear();      // a click beside it: deselect
      return;
    }
    if (d.lasso) {
      if (d.far) { const m = lassoMask(d.lasso); if (m) set(m, d.how); } else { poly = { pts: [d.lasso[0]], how: d.how, t: performance.now() }; syncBar(); }
      return;
    }
    if (!stroke) return;
    grow();
    const { got, how } = stroke; stroke = null;
    if (got) set(got, how); else App.toast('Brush over the picture.', 2000);
    if (how === 'new' && mode === 'new') { mode = 'add'; auto = true; syncBar(); }       // the next stroke continues it
  };
  S.hover = (p, e) => { mods = e.shiftKey ? 'add' : e.altKey ? 'sub' : ''; const h = method() === 'subject' || method() === 'prompt' ? under(p) : -1; if (h !== hover) hover = h; };
  S.cursor = function (p, e) { if (e && (e.ctrlKey || e.metaKey) && App.sel) return S.inside(p) ? 'move' : 'default'; const m = method(); return m === 'smart' ? 'none' : m === 'lasso' || m === 'box' ? 'crosshair' : busy ? 'progress' : 'pointer'; };

  /* ---------- on the canvas ---------- */
  let stripes = null;
  const outline = m => { const t = toCanvas(m), k = canvases.get(m.a); return App.edgePath(k.ref || (k.ref = { canvas: t, ver: 1 })); };
  function ants(c, m, px) {
    const path = outline(m);
    if (!path) return;
    if (!stripes) { const s = App.makeCanvas(8, 8), x = s.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 8, 8); x.fillStyle = '#000'; for (let y = 0; y < 8; y++) for (let i = 0; i < 4; i++) x.fillRect((y + i) % 8, y, 1, 1); stripes = c.createPattern(s, 'repeat'); }
    const o = still ? 0 : Math.floor(performance.now() / 90) % 8;
    c.save(); c.translate(m.x, m.y); c.setLineDash([]); c.lineCap = 'round';
    c.lineWidth = 2.6 * px; c.strokeStyle = 'rgba(0,0,0,.35)'; c.stroke(path);
    stripes.setTransform(new DOMMatrix().translate(o * px, 0).scale(px)); c.lineWidth = 1.5 * px; c.strokeStyle = stripes; c.stroke(path);
    c.restore();
  }
  const tint = (c, m, col, al) => { c.globalAlpha = al; c.drawImage(toCanvas(m, col), m.x, m.y); c.globalAlpha = 1; };
  S.draw = function (c, px, drag, ptr) {
    const on = App.tool === 'select';
    c.save(); c.globalCompositeOperation = 'source-over';
    const F = on && mapOn() && debugMap();
    if (F) { c.globalAlpha = 0.6; c.drawImage(colourMap(F), F.box.x, F.box.y, F.box.w, F.box.h); c.globalAlpha = 1; }
    const e = effective(App.sel);
    if (e) { if (on && !stroke) tint(c, e, COL.new, 0.16); ants(c, e, px); }
    if (on) {
      if (stroke && stroke.got) { tint(c, stroke.got, COL[stroke.how], 0.42); }
      const G = current();
      if (G && hover >= 0 && ptr.inside && !busy) { const m = cached(G, hover); tint(c, m, mods || mode !== 'new' ? COL[mods || mode] : hue(hover), 0.45); const l = outline(m); if (l) { c.save(); c.translate(m.x, m.y); c.lineWidth = 4 * px; c.strokeStyle = 'rgba(0,0,0,.45)'; c.stroke(l); c.lineWidth = 2 * px; c.strokeStyle = '#fff'; c.stroke(l); c.restore(); } }
      const R = drag && drag.box && drag.pts;
      const q = R ? R.concat(R[0]) : drag && drag.lasso || poly && poly.pts.concat(ptr.inside ? [ptr] : []);
      if (q) {
        const line = (w, s) => { c.beginPath(); q.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.lineWidth = w * px; c.strokeStyle = s; c.stroke(); };
        c.lineJoin = 'round'; line(3, 'rgba(0,0,0,.6)'); line(1.25, '#fff');
        if (R) {
          const t = `${Math.abs(R[1].x - R[0].x)} × ${Math.abs(R[2].y - R[1].y)}`, x = Math.min(R[0].x, R[1].x), y = Math.max(R[0].y, R[2].y) + 6 * px;
          c.font = `${12 * px}px system-ui, sans-serif`; c.textBaseline = 'top'; c.fillStyle = 'rgba(0,0,0,.7)'; c.fillRect(x, y, c.measureText(t).width + 10 * px, 18 * px); c.fillStyle = '#fff'; c.fillText(t, x + 5 * px, y + 3 * px);
        }
        if (poly) { const p = poly.pts[0]; c.beginPath(); c.arc(p.x, p.y, 5 * px, 0, 7); c.fillStyle = `rgb(${COL[poly.how]})`; c.fill(); c.lineWidth = px; c.strokeStyle = '#111'; c.stroke(); }
      }
      if (busy) { const b = App.bbox; c.lineWidth = 3 * px; c.strokeStyle = 'rgba(80,190,255,.9)'; c.setLineDash([14 * px, 10 * px]); c.lineDashOffset = -performance.now() / 30 * px; c.strokeRect(b.x, b.y, b.w, b.h); c.setLineDash([]); }
      if (method() === 'smart' && ptr.inside && !(drag && drag.kind !== 'select')) {
        const r = opt('size', 40) / 2, k = stroke ? stroke.how : mods || mode;
        c.lineWidth = 3 * px; c.strokeStyle = 'rgba(0,0,0,.55)'; c.beginPath(); c.arc(ptr.x, ptr.y, r, 0, 7); c.stroke(); c.lineWidth = 1.25 * px; c.strokeStyle = `rgb(${COL[k]})`; c.stroke();
        c.beginPath(); c.moveTo(ptr.x - 4 * px, ptr.y); c.lineTo(ptr.x + 4 * px, ptr.y); if (k !== 'sub') { c.moveTo(ptr.x, ptr.y - 4 * px); c.lineTo(ptr.x, ptr.y + 4 * px); } c.stroke();
      }
    }
    c.restore();
  };
  const still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  setInterval(() => { if (!document.hidden && canvasTab() && (App.sel && !still || busy) && !App.isDragging()) App.requestRender(); }, 180);

  /* ---------- what is in the picture: a vision model lists it (app/subjects.py), picks fill the text ---------- */
  const lists = {};                                // tab id -> {subjects, model}
  let listing = null, vms = null;
  const GROUP = { people: 'People', body: 'Body', clothing: 'Clothing', accessories: 'Accessories', objects: 'Objects', background: 'Background' };
  const words = t => t.split(',').map(s => s.trim()).filter(Boolean), bare = s => s.replace(/\s*:\s*[\d.]+$/, '').toLowerCase();
  const nameOf = (s, tint) => (tint && s.color ? s.color + ' ' : '') + s.name;
  const setText = l => { B.text.value = l.join(', '); setOpt('text', B.text.value); syncSubjects(); };
  function pickSubject(s, only) {
    const n = nameOf(s, opt('tint', true)), both = [nameOf(s, true), nameOf(s, false)], l = words(B.text.value);
    if (only) { setText([n]); S.find('prompt'); return; }
    const rest = l.filter(w => !both.includes(bare(w)));
    setText(rest.length < l.length ? rest : [...l, n]);
  }
  /* "Use colours" switched: the subjects picked already are written the other way */
  function retint() {
    const L = lists[App.tabId], on = opt('tint', true); if (!L) return;
    const seen = new Set();
    setText(words(B.text.value).map(w => { const s = L.subjects.find(x => bare(w) === nameOf(x, !on)); return s ? nameOf(s, on) : w; }).filter(w => !seen.has(w) && seen.add(w)));
    drawSubjects();
  }
  function drawSubjects() {
    if (!B.subs) return;
    const L = lists[App.tabId]; B.subs.textContent = ''; B.subs.hidden = !L; B.json.hidden = !L; B.tint.hidden = !L;
    if (!L) return;
    for (const g in GROUP) {
      const l = L.subjects.filter(s => s.group === g); if (!l.length) continue;
      B.subs.append(App.el('div', { class: 'selgroup' }, App.el('span', { class: 'muted' }, GROUP[g]), ...l.map(s => {
        const b = App.el('button', { class: 'selsub', type: 'button', title: (s.of ? `Of: ${s.of}. ` : '') + 'Click: add it to the text or take it out. Double-click: select only this, now' }, nameOf(s, opt('tint', true)));
        // the second click of a double-click undoes the first, then the double-click counts
        b.addEventListener('click', () => pickSubject(s)); b.addEventListener('dblclick', () => pickSubject(s, true)); b.subject = s; return b;
      })));
    }
    syncSubjects();
  }
  function syncSubjects() {
    if (!B.subs) return;
    const l = words(B.text.value).map(bare);
    for (const b of B.subs.querySelectorAll('.selsub')) { const on = l.includes(nameOf(b.subject, true)) || l.includes(nameOf(b.subject, false)); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); }
  }
  async function copyJson() {
    const L = lists[App.tabId]; if (!L) return;
    try { await navigator.clipboard.writeText(JSON.stringify({ subjects: L.subjects }, null, 2)); App.toast('The list was copied as JSON.', 2000); } catch (e) { App.toast('Copying is not allowed here.'); }
  }
  function drawModels() {
    if (!B.vm) return;
    const nice = n => n.split(/[\\/]/).pop().replace(/\.(safetensors|sft|gguf)$/i, ''), l = (vms || []).filter(m => !m.tool && m.ok), v = opt('vm', '');
    B.vm.textContent = ''; B.vm.append(App.el('option', { value: '' }, vms ? l.length ? `Auto (${nice(l[0].name)})` : 'no vision model found' : 'Auto'));
    for (const m of l) B.vm.append(App.el('option', { value: m.id }, nice(m.name) + (m.size ? ` · ${m.size} GB` : '')));
    B.vm.value = l.some(m => m.id === v) ? v : '';
  }
  async function loadModels() {
    try { vms = (await App.api('/api/vision/models')).models; } catch (e) { /* asked again next time */ }
    drawModels();
  }
  const STAGE = { waiting: 'Waiting for ComfyUI', loading: 'Loading', warming: 'Loading', writing: 'Listing', generating: 'Listing' };
  S.list = async function () {
    if (listing) return;
    const img = App.boxPicture({ ...App.bbox }), tab = App.tabId;
    if (!img) { say('There is no visible picture in the bounding box.'); return; }
    let id = null, stopped = false;
    const me = listing = { stop: () => { stopped = true; if (id) App.api(`/api/llm/${id}/cancel`, {}).catch(() => {}); } };
    const show = t => { if (B.listed) B.listed.textContent = t; };
    say(null); show('Looking at the picture…'); syncBar();
    try {
      id = (await App.api('/api/llm', { mode: 'subjects', image: img.toDataURL('image/png'), model: opt('vm', '') && (!vms || vms.some(m => m.id === opt('vm', ''))) ? opt('vm', '') : '' })).id;
      if (stopped) me.stop();
      for (;;) {
        await new Promise(r => setTimeout(r, 300));
        const s = await App.api('/api/llm/' + id);
        if (s.done) { if (s.error) throw new Error(s.error); lists[tab] = { subjects: s.subjects, model: s.model }; break; }
        show(`${STAGE[s.stage] || 'Looking at the picture'}… ${Math.round(s.elapsed)} s`);
      }
      if (App.tabId === tab) show(`${lists[tab].subjects.length} found. Pick, then Select.`);
    } catch (e) { show(''); if (!stopped) say(e.message, vms && !vms.some(m => !m.tool && m.ok) ? 'models' : null); }
    finally { listing = null; drawSubjects(); syncBar(); }
  };

  /* ---------- the bar ---------- */
  function makeBar() {
    const E = App.el, slide = (k, d, min, max, unit, title, after) => {
      const v = E('output', null, opt(k, d) + unit), i = E('input', { type: 'range', min, max, step: 1, value: opt(k, d), title });
      i.addEventListener('input', () => { setOpt(k, +i.value); v.textContent = i.value + unit; if (after) after(+i.value); App.requestRender(); });
      return { i, v, el: E('label', { title }, '', i, v) };
    };
    const lab = (t, s) => { s.el.prepend(t); return s.el; };
    const pick = (k, d, list, title, twins) => { const s = E('select', { title }, ...list.map(([v, l]) => E('option', { value: v }, l))); s.value = opt(k, d); s.addEventListener('change', () => { setOpt(k, s.value); depth = 0; for (const o of twins || []) o.value = s.value; }); if (twins) twins.push(s); return s; };
    B = { methods: E('div', { class: 'xfmodes' }, ...METHODS.map(([m, l, t]) => E('button', { 'data-m': m, title: t, onclick: () => S.setMethod(m) }, l))),
      modes: E('div', { class: 'xfmodes' }, ...MODES.map(([m, l, t]) => E('button', { 'data-m': m, title: t, onclick: () => { mode = m; auto = false; syncBar(); App.requestRender(); } }, l))), rows: {} };
    B.size = slide('size', 40, 2, 400, ' px', 'Brush size ([ and ])');
    const chk = (k, d, t, title) => { const i = E('input', { type: 'checkbox', checked: opt(k, d) }); i.addEventListener('change', () => setOpt(k, i.checked)); return E('label', { class: 'chk', title }, i, t); };
    const look = pick('look', 'all', [['all', 'everything visible'], ['layer', 'the current layer']], 'Where edges and colours are read from');
    B.rows.lasso = E('div', { class: 'xfrow' }, E('span', { class: 'muted' }, ''));
    B.rows.smart = E('div', { class: 'xfrow' }, lab('Size', B.size), lab('Tolerance', slide('tol', 14, 1, 60, '', 'How different a colour may look and still belong to it')),
      lab('Edges', slide('edge', 50, 0, 100, '', 'How weak an edge may be and still stop the selection. 0 = edges are ignored')), chk('spread', true, 'Spread', 'On: spreads over the whole connected area. Off: only under the brush'), E('label', { title: 'Where edges and colours are read from' }, 'Look at', look));
    B.go = E('button', { class: 'primary', onclick: () => S.find('everything') }, 'Find subjects');
    const map = () => { const i = E('input', { type: 'checkbox', checked: mapOn() }); i.addEventListener('change', S.toggleDebug); B.maps.push(i); return E('label', { class: 'chk', title: 'Every area it found in its own colour (F6). Places without a colour belong to nothing.' }, i, 'Show map'); };
    B.maps = [];
    const sens = slide('sens', 65, 0, 100, '', 'How much counts as a subject. Higher finds more, fainter and smaller things, and takes longer');
    sens.i.addEventListener('change', () => S.find('everything'));             // on letting go
    const picks = [], picker = () => E('label', null, 'Pick', pick('pick', 'whole', [['whole', 'whole subjects'], ['part', 'parts']], 'What pointing at something highlights first. Tab goes through the others', picks));
    B.rows.subject = E('div', { class: 'xfrow' }, B.go, lab('Sensitivity', sens),
      picker(), map());
    B.text = E('input', { type: 'text', value: opt('text', ''), placeholder: 'person, red car, the hat …', spellcheck: false, title: 'Short descriptions, separated by commas. "car:2" = the 2 best matches' });
    B.text.addEventListener('input', () => { setOpt('text', B.text.value); syncSubjects(); });
    B.text.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && !e.ctrlKey) { e.preventDefault(); S.find('prompt'); } else if (e.key === 'Escape') B.text.blur(); });
    const tdet = slide('tdetail', 98, 0, 100, '', 'Higher finds smaller matches and splits every match into more and finer parts. 0 = only the matches');
    tdet.i.addEventListener('change', () => { if (opt('text', '').trim()) S.find('prompt', true); });       // on letting go
    B.go2 = E('button', { class: 'primary', onclick: () => S.find('prompt') }, 'Select');
    B.rows.prompt = E('div', { class: 'xfrow seltext' }, B.text, lab('Certainty', slide('conf', 50, 5, 95, ' %', 'How sure the model has to be. Lower finds more')), B.go2,
      E('div', { class: 'xfrow selwide' }, lab('Detail', tdet), picker(), map()),
      E('div', { class: 'xfrow selwide' }, B.list = E('button', { title: 'A vision model looks at the picture in the bounding box and lists what is in it, with colours. Pick from the list what to select', onclick: () => listing ? listing.stop() : S.list() }, 'List subjects'),
        E('label', { class: 'selvm', title: 'The vision model that lists the subjects' }, 'with', B.vm = E('select')), B.tint = chk('tint', true, 'Use colours', 'On: "black gloves". Off: only "gloves", when the colour leads it astray'), B.listed = E('span', { class: 'muted' }), E('span', { class: 'spacer' }), B.json = E('button', { class: 'mini', title: 'Copy the list as JSON', onclick: copyJson }, 'Copy JSON')),
      B.subs = E('div', { class: 'selsubs selwide' }));
    B.vm.addEventListener('change', () => setOpt('vm', B.vm.value)); B.tint.firstChild.addEventListener('change', retint);
    drawModels(); drawSubjects();
    B.note = E('div', { class: 'selnote', hidden: true });
    const re = (k, v) => { if (!App.sel) return; App.sel = { ...App.sel, [k]: v }; wait(() => { syncBar(); App.requestRender(); }); };
    B.grow = slide('grow', 0, -64, 64, ' px', 'Make the selection larger or smaller', v => re('grow', v)); B.feather = slide('feather', 0, 0, 64, ' px', 'Soft edge', v => re('feather', v));
    const act = (l, t, f, c) => { const b = E('button', { title: t, class: c || '', onclick: f }, l); B.acts.push(b); return b; };
    B.acts = [];
    B.dup = E('div', { class: 'xfmodes' }, ...[[false, 'Rip out', 'Moving or transforming takes the pixels out of their layer'], [true, 'Duplicate', 'Moving or transforming takes a copy; the layer stays whole (or hold Alt while dragging)']].map(([v, l, t]) => E('button', { 'data-d': +v, title: t, onclick: () => { dup = v; syncBar(); } }, l)));
    B.edit = E('div', { class: 'xfrow' }, lab('Grow', B.grow), lab('Feather', B.feather), E('span', { class: 'spacer' }),
      act('All', 'Select the whole bounding box (Ctrl+A)', S.all), act('Invert', 'Swap selected and not selected inside the bounding box (Ctrl+Shift+I)', S.invert), act('Deselect', 'Ctrl+D or Esc', S.clear));
    B.acts.shift();                                 // "All" works without a selection
    B.use = E('div', { class: 'xfrow' }, B.dup, act('Transform…', 'Move, rotate, resize, perspective, grid, mesh, puppet (T)', () => S.transform(dup), 'primary'), act('To new layer', 'The selected pixels become a layer of their own', () => S.toLayer(dup)),
      E('span', { class: 'spacer' }), act('To inpaint mask', 'The selection becomes an inpaint mask layer', () => S.toMask('inpaint')), act('To regional prompt', 'The selection becomes a region with its own prompt', () => S.toMask('region')));
    B.hint = E('div', { class: 'xfhint' });
    bar = E('div', { class: 'canvasbar xfbar selbar' }, E('div', { class: 'xfrow' }, B.methods, E('span', { class: 'spacer' }), B.modes), ...Object.values(B.rows), B.note, B.edit, B.use, B.hint);
    App.placeCanvasBar(bar, { key: 'select', title: 'Select', close: S.close, tip: 'Close and drop the selection' });
  }
  const HINT = {
    box: '<b>Drag</b> a rectangle · <b>Shift</b> adds, <b>Alt</b> takes away · pressed while dragging: <b>Shift</b> square, <b>Alt</b> from the centre · a click deselects',
    lasso: '<b>Drag</b> round something, or <b>click</b> corner by corner (double-click or Enter closes)',
    smart: '<b>Brush</b> over it · <b>Shift</b> adds, <b>Alt</b> takes away · <b>[ ]</b> brush size',
    subject: '<b>Point</b> at something and <b>click</b> · <b>Shift</b> adds, <b>Alt</b> takes away · <b>Tab</b> next size',
    prompt: 'Every match is selected · then <b>click</b> one to keep only that · <b>Tab</b> goes to its parts · <b>Shift</b> adds, <b>Alt</b> takes away',
  };
  function syncBar() {
    if (!bar) return;
    const m = method();
    for (const b of B.methods.children) b.classList.toggle('on', b.dataset.m === m);
    for (const b of B.modes.children) b.classList.toggle('on', b.dataset.m === mode);
    for (const b of B.dup.children) b.classList.toggle('on', !!+b.dataset.d === dup);
    for (const k in B.rows) B.rows[k].hidden = k !== m || k === 'lasso';
    for (const b of B.acts) b.disabled = !App.sel;
    const s = App.sel; B.grow.i.disabled = !s;
    B.grow.i.value = s ? s.grow || 0 : 0; B.grow.v.textContent = B.grow.i.value + ' px';
    B.feather.i.value = s ? s.feather || 0 : opt('feather', 0); B.feather.v.textContent = B.feather.i.value + ' px';
    B.size.i.value = opt('size', 40); B.size.v.textContent = opt('size', 40) + ' px';
    for (const i of B.maps) i.checked = mapOn();
    B.list.textContent = listing ? 'Stop' : lists[App.tabId] ? 'List again' : 'List subjects';
    if (B.subsTab !== App.tabId) { B.subsTab = App.tabId; if (!listing) B.listed.textContent = ''; drawSubjects(); }
    B.go.disabled = B.go2.disabled = !!busy;
    const F = current(); B.go.textContent = busy ? 'Looking …' : F ? 'Look again' : 'Find subjects'; B.go2.textContent = busy ? 'Looking …' : 'Select';
    const ai = m === 'subject' || m === 'prompt';
    B.note.hidden = !ai || !(note || busy); B.note.textContent = busy ? 'SAM 3 is looking at the picture in the bounding box. The first time takes longer: the model is loaded.' : note ? note.text : '';
    if (!busy && note && note.tab) B.note.append(' ', App.el('button', { class: 'mini', onclick: () => App.openManager({ tab: note.tab }) }, 'Open Model Manager'));
    B.hint.innerHTML = poly ? 'Click the next corner · <b>double-click</b>, <b>Enter</b> or the first point closes · <b>Backspace</b> one back · <b>Esc</b> cancels' : HINT[m] + (s ? ' · <b>Ctrl</b>+drag moves it' : '');
  }
  S.setMethod = function (m) {
    fresh();
    setOpt('method', m); poly = null; hover = -1; note = null; syncBar(); App.requestRender();
    if (m === 'subject' && !current()) S.find('everything');
    if (m === 'prompt') { B.text.focus(); loadModels(); }
  };
  S.size = f => { const v = App.clamp(Math.round(opt('size', 40) * f) || 2, 2, 400); setOpt('size', v === opt('size', 40) ? App.clamp(v + (f > 1 ? 1 : -1), 2, 400) : v); syncBar(); App.requestRender(); };
  /* the tool was chosen or left, or another tab opened */
  S.sync = function () {
    const on = App.tool === 'select' && canvasTab();
    if (!on) { poly = null; stroke = null; hover = -1; }
    if (on && !bar) { if (!App.sel || auto) { mode = 'new'; auto = false; } makeBar(); if (method() === 'prompt') loadModels(); } else if (!on && bar) { bar.remove(); bar = null; B = {}; }
    syncBar(); App.requestRender();
  };
  /* the ×: what is half drawn and the selection go, the Move tool comes back */
  S.close = function () { poly = stroke = null; S.clear(); App.setTool('move'); };
  /* keys while the tool is on; true = done */
  S.key = function (e) {
    const k = e.key;
    if (k === 'F6') { S.toggleDebug(); return true; }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'd') { S.clear(); return true; }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'a') { S.all(); if (App.tool !== 'select') App.setTool('select'); return true; }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && k.toLowerCase() === 'i') { S.invert(); return true; }
    if (k === 'Delete' && App.sel && App.tool !== 'pbox' && !(App.xform && App.xform.on)) { S.erase(); return true; }
    // Esc with any tool drops the selection (first what is half done: a curve, results under review)
    if (k === 'Escape' && App.tool !== 'select' && App.sel && !App.staging && !App.curving()) { S.clear(); return true; }
    if (App.tool !== 'select' || e.ctrlKey || e.metaKey) return false;
    if (poly && k === 'Enter') { closePoly(); return true; }
    if (poly && k === 'Backspace') { poly.pts.pop(); if (!poly.pts.length) poly = null; syncBar(); App.requestRender(); return true; }
    if (k === 'Escape' && (poly || (App.sel && !App.staging))) { if (poly) { poly = null; syncBar(); App.requestRender(); } else S.clear(); return true; }
    if (k === '[' || k === ']') { S.size(k === '[' ? 1 / 1.15 : 1.15); return true; }
    if (k === 'Tab' && current()) { depth += e.shiftKey ? Math.max(1, stackKey.split(',').length - 1) : 1; if (S.at) hover = under(S.at); App.requestRender(); return true; }
    return false;
  };
  S.menuItem = () => !App.sel ? null : { label: 'Selection', title: 'What is selected on the canvas', sub: [
    { label: 'Transform…', run: () => S.transform(false) }, { label: 'Transform a duplicate…', run: () => S.transform(true) },
    { label: 'Rip out to a new layer', run: () => S.toLayer(false) }, { label: 'Duplicate to a new layer', run: () => S.toLayer(true) },
    { label: 'To inpaint mask', run: () => S.toMask('inpaint') }, { label: 'To regional prompt', run: () => S.toMask('region') },
    { label: 'Delete the selected pixels', run: S.erase }, { label: 'Deselect', run: S.clear } ] };
})();

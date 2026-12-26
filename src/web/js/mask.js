/* Layer masks: a raster layer can have a second picture that says what of it is hidden. Its own pixels are never changed by it.
   App.maskEdit = id of the layer whose mask is worked on (brush, eraser, shapes, fill, selection, adjustments go there).
   L.mask is a small layer of its own ({type: 'mask', canvas, ctx, x, y, ver}), so the painting tools can work on it:
     canvas: black, alpha = how much is HIDDEN (0 = visible). Outside of the canvas: visible, or hidden with `out`.
     on: in use · link: moves and transforms with the layer · lx, ly: L.x, L.y when its place was last settled
   Undo steps keep the canvas itself, so it is copied before anything is painted on it.
   MK.px(L): the layer as it is seen - what drawing, generation, export and picking use instead of L.canvas. */
'use strict';
(function () {
  const MK = App.mask = {}, mk = (w, h) => App.makeCanvas(w, h);
  let vers = 1; App.maskEdit = null;
  const has = L => !!(L && L.mask && L.type === 'raster');
  MK.has = has;
  MK.owner = M => App.layers.find(l => l.mask === M) || null;
  function settle(L, M = L.mask) { if (!M) return; if (M.link) { M.x += L.x - M.lx; M.y += L.y - M.ly; } M.lx = L.x; M.ly = L.y; }
  MK.settle = settle;
  MK.pinned = L => { if (L.mask) { L.mask.lx = L.x; L.mask.ly = L.y; } };        // the layer's canvas was replaced: that was no move
  const pos = (L, M = L.mask) => { return M.link ? { x: M.x + L.x - M.lx, y: M.y + L.y - M.ly } : { x: M.x, y: M.y }; };
  MK.posOf = pos;                                        // (the areas of adjustments move the same way: adjust.js)
  MK.snap = function (L) { if (!L || !L.mask) return null; const M = L.mask, p = pos(L); return { canvas: M.canvas, x: p.x, y: p.y, on: M.on, link: M.link, out: M.out, low: M.low }; };
  MK.bind = function (L, s) {
    delete L._mx; if (!s) { delete L.mask; return; }
    L.mask = Object.assign({ id: 'm' + L.id, type: 'mask', name: 'Mask', visible: true, enabled: true, opacity: 1 }, s, { ctx: s.canvas.getContext('2d'), ver: vers++, lx: L.x, ly: L.y });
  };
  MK.copy = (from, to) => { const s = MK.snap(from); if (s) MK.bind(to, Object.assign(s, { canvas: App.cloneCanvas(s.canvas) })); };
  MK.sig = L => { if (!has(L)) return ''; const M = L.mask, p = pos(L); return [M.ver, M.on ? 1 : 0, M.link ? 1 : 0, M.out ? 1 : 0, p.x - L.x, p.y - L.y].join(','); };

  /* ---------- the layer as it is seen ---------- */
  function punch(x, L, kx, ky, M, src) {                // take what is hidden out of a picture of the layer
    const p = pos(L), mx = (p.x - L.x) * kx, my = (p.y - L.y) * ky, w = M.canvas.width * kx, h = M.canvas.height * ky, W = x.canvas.width, H = x.canvas.height;
    x.save(); x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'destination-out'; x.imageSmoothingEnabled = kx !== 1 || ky !== 1; x.imageSmoothingQuality = 'high';
    x.drawImage(src || M.canvas, mx, my, w, h);
    if (M.out) { x.beginPath(); x.rect(0, 0, W, H); x.rect(mx, my, w, h); x.fillStyle = '#000'; x.fill('evenodd'); }
    x.restore();
  }
  MK.px = function (L) {
    const own = App.adjust.px(L);                      // with its adjustments
    if (!has(L) || !L.mask.on) return own;
    const M = L.mask, key = [L.ver, L._pv || 0, M._pv || 0, MK.sig(L), App.adjust.sig(L)].join('|'), c = L._mx;
    if (c && c.key === key && c.of === L.canvas && c.by === M.canvas) return c.out;
    const o = c && c.out.width === L.canvas.width && c.out.height === L.canvas.height ? c.out : mk(L.canvas.width, L.canvas.height), x = o.getContext('2d');
    x.globalCompositeOperation = 'copy'; x.drawImage(own, 0, 0); x.globalCompositeOperation = 'source-over';
    punch(x, L, 1, 1, M);
    L._mx = { key, of: L.canvas, by: M.canvas, out: o };
    return o;
  };
  /* the same for a preview picture of the layer (maybe smaller), or with another picture of the mask */
  MK.over = function (L, img, maskImg) {
    if (!has(L) || !L.mask.on) return img;
    const c = App.cloneCanvas(img); punch(c.getContext('2d'), L, c.width / L.canvas.width, c.height / L.canvas.height, L.mask, maskImg); return c;
  };
  /* where it is visible at all */
  MK.visBounds = L => { if (!has(L) || !L.mask.on) return App.layerBounds(L); const c = MK.px(L); return App.trimBounds({ canvas: c, ctx: c.getContext('2d'), x: L.x, y: L.y }); };

  /* ---------- changing it ---------- */
  MK.editing = L => has(L) && App.maskEdit === L.id;
  /* what the tools work on: the layer, or its mask when that is selected */
  MK.target = function (L) { if (!MK.editing(L)) return L; settle(L); return L.mask; };
  const entry = L => ({ id: L.id, canvas: L.canvas, x: L.x, y: L.y, smart: App.smart.snap(L), mask: MK.snap(L), adj: App.adjust.snap(L) });
  MK.entry = entry;
  /* App.pushUndo for a mask: the step is the owner's; the mask then gets a copy of its own to change */
  MK.push = function (M, replaced) {
    const L = MK.owner(M); if (!L) return;
    settle(L); App.pushLayerState(entry(L));
    if (!replaced) { M.canvas = App.cloneCanvas(M.canvas); M.ctx = M.canvas.getContext('2d'); }
    M.low = null; App.touch(M);
  };
  /* larger so that it covers a rectangle; new parts count as before (visible, or hidden with `out`) */
  MK.grown = function (M, old, dx, dy) {               // called by App.ensureRect
    if (!M.out) return; const x = M.ctx; x.fillStyle = '#000'; x.beginPath(); x.rect(0, 0, M.canvas.width, M.canvas.height); x.rect(dx, dy, old.width, old.height); x.fill('evenodd');
  };
  MK.cover = function (L, more = 8) { settle(L); const M = L.mask, b = App.layerBounds(L); if (b) App.ensureRect(M, b.x - more, b.y - more, b.x + b.w + more, b.y + b.h + more); return M; };
  /* paint into it: shape = black picture (alpha counts) at x, y; v: 0 hides ... 1 shows */
  MK.blend = function (M, shape, x, y, v, alpha = 1) {
    const c = M.ctx; c.save(); c.globalAlpha = alpha; c.globalCompositeOperation = 'destination-out'; c.drawImage(shape, x - M.x, y - M.y);
    if (v < 1) { c.globalCompositeOperation = 'lighter'; c.globalAlpha = alpha * (1 - v); c.drawImage(shape, x - M.x, y - M.y); }
    c.restore();
  };
  /* the brush colour as a shade: black hides, white shows; the eraser hides */
  MK.shade = function (erase) { if (erase) return 0; const h = App.brush.color.replace('#', ''), n = i => parseInt(h.slice(i, i + 2), 16) / 255; return App.clamp(0.2126 * n(0) + 0.7152 * n(2) + 0.0722 * n(4), 0, 1); };
  /* a selection (black picture at x, y) hidden or shown */
  MK.area = function (M, shape, x, y, v) { MK.push(M); App.ensureRect(M, x, y, x + shape.width, y + shape.height); MK.blend(M, shape, x, y, v); App.touch(M); done(); };

  /* as a grey picture (white = visible) and back: adjustments, PSD, thumbnails */
  MK.gray = function (src) {
    const c = App.cloneCanvas(src), x = c.getContext('2d'); x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); return c;      // black over white
  };
  MK.fromGray = function (g) {
    const c = mk(g.width, g.height), x = c.getContext('2d'); x.drawImage(g, 0, 0);
    const im = x.getImageData(0, 0, c.width, c.height), d = im.data;
    for (let i = 0; i < d.length; i += 4) { const v = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2], a = d[i + 3]; d[i] = d[i + 1] = d[i + 2] = 0; d[i + 3] = a < 255 ? 255 - v * a / 255 : 255 - v; }
    x.putImageData(im, 0, 0); return c;
  };
  /* Adjustments (adjust.js) on the mask; soft: feather in px */
  MK.adjusted = function (M, a, maxSide) {
    let g = App.applyAdjust(MK.gray(M.canvas), a, maxSide), c = MK.fromGray(g);
    const r = (a.p.soft || 0) * c.width / M.canvas.width;
    if (r > 0.05) { const b = mk(c.width, c.height), x = b.getContext('2d'); x.filter = `blur(${r / 2}px)`; x.drawImage(c, 0, 0); c = b; }
    return c;
  };

  /* ---------- it follows the layer's transforms ---------- */
  MK.follow = function (L, st0, st1) {
    if (App.adjust.areas(L).length) { App.adjust.follow(L, st0, st1); App.adjust.pinned(L); }
    if (!has(L) || !L.mask.link) return;
    const M = L.mask; if (!M.low || M.low.canvas !== M.canvas) MK.cover(L);
    MK.followOne(L, M, st0, st1); MK.pinned(L);
  };
  MK.followOne = function (L, M, st0, st1) {
    let op;
    if (st0.H && st1.H) op = { H: Warp.mul3(st1.H, Warp.invert3(st0.H)) };
    else { const m = st0.H ? st1 : st0; op = { src: Warp.forward(st0, m.src), dst: Warp.forward(st1, m.src), tris: m.tris }; }
    // resized or turned only: always from the mask as it was before the first of these, so nothing gets blurred over time
    const low = M.low && M.low.canvas === M.canvas ? M.low : { src: M.canvas, x: M.x, y: M.y, dx: 0, dy: 0, H: Warp.ID3 };
    const moved = low.canvas ? [1, 0, M.x - low.at.x, 0, 1, M.y - low.at.y, 0, 0, 1] : Warp.ID3;
    if (op.H && Warp.isAffine(op.H)) {
      const H = Warp.mul3(op.H, Warp.mul3(moved, low.H)), b = Warp.stateBox({ H }, { x: low.x, y: low.y, w: low.src.width, h: low.src.height });
      const x = Math.floor(b.x + 1e-6), y = Math.floor(b.y + 1e-6), w = Math.min(App.MAX_LAYER, Math.ceil(b.x + b.w - 1e-6) - x), h = Math.min(App.MAX_LAYER, Math.ceil(b.y + b.h - 1e-6) - y), c = mk(w, h), q = c.getContext('2d');
      q.imageSmoothingQuality = 'high'; q.setTransform(H[0], H[3], H[1], H[4], H[2] - x, H[5] - y); q.drawImage(low.src, low.x, low.y);
      place(M, c, x, y); M.low = { src: low.src, x: low.x, y: low.y, H, canvas: c, at: { x, y } };
    } else {
      const S = { data: M.ctx.getImageData(0, 0, M.canvas.width, M.canvas.height).data, w: M.canvas.width, h: M.canvas.height, x: M.x, y: M.y }, r = Warp.renderState(S, Warp.then({ H: Warp.ID3 }, op), 1, true, null, App.MAX_LAYER);
      if (r) { const c = mk(r.w, r.h); c.getContext('2d').putImageData(new ImageData(r.data, r.w, r.h), 0, 0); place(M, c, r.x, r.y); }
      M.low = null;
    }
  };
  function place(M, c, x, y) { M.canvas = c; M.ctx = c.getContext('2d'); M.x = x; M.y = y; App.touch(M); }

  /* ---------- commands ---------- */
  function done() { App.pristine = false; App.layersChanged(); App.saveStateSoon(); App.requestRender(); }
  const colours = on => {                              // black hides, white shows: ready to paint; the brush gets its own colours back after
    const b = App.brush;
    if (on && !MK.kept) { MK.kept = [b.color, b.color2]; b.color = '#000000'; b.color2 = '#ffffff'; } else if (!on && MK.kept) { [b.color, b.color2] = MK.kept; MK.kept = null; } else return;
    if (App.showColors) App.showColors();
  };
  MK.edit = function (L, on = true) {
    if (App.adj) App.adj = null;
    if (on && has(L)) { App.activeId = L.id; App.selIds = new Set([L.id]); if (App.maskEdit !== L.id && !App.ui.maskTold) { App.ui.maskTold = 1; App.toast('Working on the mask: black hides, white shows (X switches), the eraser hides. Click the layer\'s own picture to leave.', 6000); } App.maskEdit = L.id; colours(true); }
    else { App.maskEdit = null; colours(false); }
    App.layersChanged(); App.requestRender();
  };
  /* another layer became current, the mask is gone: back to layers */
  MK.sync = function () { if (App.maskEdit == null) { if (MK.kept) colours(false); return; } const L = App.active(); if (!L || L.id !== App.maskEdit || !has(L) || App.mode() !== 'canvas') { App.maskEdit = null; colours(false); } };
  MK.add = function (list, how) {                      // how: 'show' (all visible), 'hide', 'sel' (only the selection), 'unsel'
    const l = list.filter(L => L.type === 'raster' && !L.mask); if (!l.length) return;
    if (App.text) App.text.finish();
    const e = /sel/.test(how) && App.sel && App.selection.area(); if (/sel/.test(how) && !e) { App.toast('Select something first.'); return; }
    App.pushDocUndo();
    for (const L of l) {
      const b = App.layerBounds(L) || { x: L.x, y: L.y, w: 1, h: 1 }, x = b.x - 8, y = b.y - 8, c = mk(b.w + 16, b.h + 16), q = c.getContext('2d'), out = how === 'hide' || how === 'sel';
      if (out) { q.fillStyle = '#000'; q.fillRect(0, 0, c.width, c.height); }
      if (e) { if (how === 'sel') q.globalCompositeOperation = 'destination-out'; q.drawImage(black(App.selection.picture()), e.x - x, e.y - y); }
      MK.bind(L, { canvas: c, x, y, on: true, link: true, out });
    }
    if (e) App.selection.clear();
    App.pristine = false; if (l.length === 1) MK.edit(l[0]); else done();
    App.saveStateSoon();
  };
  const black = c => { const o = App.cloneCanvas(c), x = o.getContext('2d'); x.globalCompositeOperation = 'source-in'; x.fillStyle = '#000'; x.fillRect(0, 0, o.width, o.height); return o; };
  MK.black = black;
  const each = (list, f) => { const l = list.filter(has); if (!l.length) return; App.undoGroup(() => l.forEach(f)); done(); };
  MK.toggle = list => { const on = !list.filter(has).every(L => L.mask.on); each(list, L => { App.pushLayerState(entry(L)); L.mask.on = on; }); };
  MK.link = list => { const on = !list.filter(has).every(L => L.mask.link); each(list, L => { App.pushLayerState(entry(L)); settle(L); L.mask.link = on; }); };
  MK.invert = list => each(list, L => {
    const M = MK.cover(L, 64); MK.push(M); const c = mk(M.canvas.width, M.canvas.height), x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, c.width, c.height); x.globalCompositeOperation = 'destination-out'; x.drawImage(M.canvas, 0, 0);
    M.canvas = c; M.ctx = x; x.globalCompositeOperation = 'source-over'; M.out = !M.out; App.touch(M);
  });
  MK.fill = (list, hide) => each(list, L => { const M = MK.cover(L); MK.push(M); M.ctx.clearRect(0, 0, M.canvas.width, M.canvas.height); M.out = hide; if (hide) { M.ctx.fillStyle = '#000'; M.ctx.fillRect(0, 0, M.canvas.width, M.canvas.height); } App.touch(M); });
  MK.remove = list => { each(list, L => { App.pushLayerState(entry(L)); MK.bind(L, null); }); };
  /* the hidden parts are really erased, the mask is gone (no undo step of its own: callers) */
  MK.bake = function (L) { if (!has(L)) return; if (L.mask.on) { const c = App.cloneCanvas(MK.over(L, L.canvas)); MK.bind(L, null); App.setLayerCanvas(L, c, L.x, L.y); } else MK.bind(L, null); };
  MK.applyTo = list => each(list, L => { App.pushUndo(L, L.canvas); MK.bake(L); });

  MK.menuItem = function (list) {
    const l = list.filter(L => L.type === 'raster'); if (!l.length) return null;
    const w = l.filter(has), n = l.filter(L => !L.mask), one = l.length === 1 && w.length === 1 ? w[0] : null, s = l.length > 1 ? ` (${l.length})` : '';
    return { label: (w.length ? 'Layer mask' : 'Add layer mask') + s, title: 'Hides parts of a layer without erasing anything', sub: [
      ...(n.length ? [{ label: 'Add: everything visible', title: 'Then hide parts with the eraser or a black brush', run: () => MK.add(n, 'show') }, { label: 'Add: everything hidden', title: 'Then bring parts back with a white brush', run: () => MK.add(n, 'hide') },
        { label: 'Add: show only the selection', disabled: !App.sel, run: () => MK.add(n, 'sel') }, { label: 'Add: hide the selection', disabled: !App.sel, run: () => MK.add(n, 'unsel') }] : []),
      ...(w.length ? [one ? { label: MK.editing(one) ? 'Work on the layer' : 'Work on the mask', run: () => MK.edit(one, !MK.editing(one)) } : null,
        { label: w.every(L => L.mask.on) ? 'Switch off' : 'Switch on', title: 'Shift+click on the mask picture', run: () => MK.toggle(w) }, { label: 'Invert', run: () => MK.invert(w) },
        { label: w.every(L => L.mask.link) ? 'Unlink from the layer' : 'Link to the layer', title: 'Linked: it moves and transforms with the layer', run: () => MK.link(w) },
        { label: 'Apply', title: 'Really erases what is hidden; the mask is gone', run: () => MK.applyTo(w) }, { label: 'Delete mask', title: 'Everything is visible again', run: () => MK.remove(w) }] : []),
    ] };
  };
  /* the small picture beside the layer's in the list */
  MK.thumb = function (L) {
    const M = L.mask, cv = App.el('canvas', { class: 'thumb maskthumb' + (MK.editing(L) ? ' cur' : '') + (M.on ? '' : ' off'), width: 92, height: 68, title: 'Layer mask: white = visible, black = hidden\nClick: work on it · Shift+click: switch on / off · right-click: more' });
    cv.dataset.mask = L.id; MK.drawThumb(L, cv);
    cv.addEventListener('click', e => { e.stopPropagation(); if (e.shiftKey) MK.toggle([L]); else MK.edit(L); });
    cv.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); if (!App.isSelected(L)) App.selectLayer(L, {}); App.popMenu(MK.menuItem([L]).sub, e.clientX, e.clientY); });
    return cv;
  };
  MK.drawThumb = function (L, cv) {
    const x = cv.getContext('2d'), M = L.mask, b = App.layerBounds(L), p = pos(L); cv._key = MK.sig(L) + '|' + L.ver;
    x.setTransform(1, 0, 0, 1, 0, 0); x.fillStyle = '#1b1b1b'; x.fillRect(0, 0, cv.width, cv.height); if (!b) return;
    const k = Math.min(cv.width / b.w, cv.height / b.h), w = b.w * k, h = b.h * k; x.save(); x.beginPath(); x.rect((cv.width - w) / 2, (cv.height - h) / 2, w, h); x.clip();
    x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.translate((cv.width - w) / 2, (cv.height - h) / 2); x.scale(k, k); x.imageSmoothingQuality = 'high'; x.drawImage(M.canvas, p.x - b.x, p.y - b.y);
    if (M.out) { x.fillStyle = '#000'; x.beginPath(); x.rect(-1e5, -1e5, 2e5, 2e5); x.rect(p.x - b.x, p.y - b.y, M.canvas.width, M.canvas.height); x.fill('evenodd'); }
    x.restore();
    if (!M.on) { x.strokeStyle = '#ff4d4d'; x.lineWidth = 6; x.beginPath(); x.moveTo(6, 6); x.lineTo(cv.width - 6, cv.height - 6); x.moveTo(cv.width - 6, 6); x.lineTo(6, cv.height - 6); x.stroke(); }
  };
  setInterval(() => { if (App.isDragging && App.isDragging()) return; for (const cv of document.querySelectorAll('#layerList canvas.maskthumb')) { const L = App.layers.find(l => l.id === +cv.dataset.mask); if (L && L.mask && cv._key !== MK.sig(L) + '|' + L.ver) MK.drawThumb(L, cv); } }, 400);

  /* Layer settings: which of the two is worked on, and the mask's own buttons */
  MK.props = function (box, L) {
    const E = App.el, M = L.mask, on = MK.editing(L), b = (t, title, f, c) => E('button', { title, class: c || '', onclick: f }, t);
    box.append(E('div', { class: 'subhead' }, 'Layer mask'), E('div', { class: 'segbtns masksw' }, b('Layer', 'Tools and adjustments change the layer itself', () => MK.edit(L, false), on ? '' : 'on'), b('Mask', 'Tools and adjustments change the mask: black hides, white shows', () => MK.edit(L), on ? 'on' : '')));
    if (!on) return;
    const red = E('input', { type: 'checkbox', checked: !!App.ui.maskRed }); red.addEventListener('change', () => { App.ui.maskRed = red.checked; App.saveStateSoon(); App.requestRender(); });
    box.append(E('div', { class: 'btnrow' }, b('Invert', 'Hidden becomes visible and the other way round', () => MK.invert([L])), b('Show all', 'Nothing is hidden', () => MK.fill([L], false)), b('Hide all', 'Everything is hidden', () => MK.fill([L], true)), b(M.on ? 'Switch off' : 'Switch on', 'Shift+click on the mask picture', () => MK.toggle([L]))),
      E('label', { class: 'chk', title: 'Shows the whole layer, with what is hidden in red – to bring parts back' }, red, 'Show hidden parts in red'));
  };
  /* over the layers: what is hidden, in red */
  let tint = null;
  MK.red = L => MK.editing(L) && App.ui.maskRed && L.mask.on;
  MK.drawRed = function (c) {
    const L = App.active(); if (!L || !L.visible || !MK.red(L)) return;
    const M = L.mask, p = pos(L), key = [L.ver, L._pv || 0, M._pv || 0, MK.sig(L)].join('|');
    if (!tint || tint.key !== key || tint.of !== M.canvas || tint.on !== L.canvas) {
      const t = mk(L.canvas.width, L.canvas.height), x = t.getContext('2d'), mx = p.x - L.x, my = p.y - L.y; x.drawImage(M.canvas, mx, my);
      if (M.out) { x.beginPath(); x.rect(0, 0, t.width, t.height); x.rect(mx, my, M.canvas.width, M.canvas.height); x.fill('evenodd'); }
      x.globalCompositeOperation = 'source-in'; x.fillStyle = '#ff2a2a'; x.fillRect(0, 0, t.width, t.height); x.globalCompositeOperation = 'destination-in'; x.drawImage(L.canvas, 0, 0);      // only where the layer has something
      tint = { key, of: M.canvas, on: L.canvas, c: t };
    }
    c.save(); c.globalAlpha = 0.5; c.drawImage(tint.c, L.x, L.y); c.restore();
  };

  /* ---------- saving ---------- */
  MK.data = L => { const s = MK.snap(L); return s && { x: s.x, y: s.y, on: s.on, link: s.link, out: !!s.out, canvas: s.canvas }; };
  MK.load = async function (L, d) {                     // d.png: a URL
    try { const im = await App.loadImage(d.png), c = mk(im.naturalWidth, im.naturalHeight); c.getContext('2d').drawImage(im, 0, 0); MK.bind(L, { canvas: c, x: d.x, y: d.y, on: d.on !== false, link: d.link !== false, out: !!d.out }); } catch (e) { /* the layer is there without it */ }
  };
})();

/* Viewport, rendering, tools (brush / eraser / move+transform / bounding box / pan / picker), undo, copy.
   World coordinates are unbounded; the view maps them to the screen with scale + offset.
   Modifiers: Shift = keep aspect ratio while resizing (box and layers), straight line while moving a layer;
              Ctrl = snap a layer to the 8 px grid while moving or resizing. The box always sits on the grid. */
'use strict';
(function () {
  const view = $('#view');
  const vctx = view.getContext('2d');
  let dirty = true, dpr = 1;
  let pointer = { x: 0, y: 0, inside: false };
  let spaceDown = false;
  let drag = null;           // current pointer interaction
  let checker = null;
  const HANDLE = 9;          // px on screen
  const BOX_MIN = 64, BOX_MAX = 16384;   // as big as a browser canvas can be; the box itself has no other limit
  App.GRID = 8;

  App.requestRender = () => { dirty = true; };
  App.dpr = () => dpr;
  App.blendOp = L => (L.type === 'raster' && L.blend && L.blend !== 'normal') ? L.blend : 'source-over';

  function resizeView() {
    dpr = window.devicePixelRatio || 1;
    const r = view.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (view.width !== w || view.height !== h) { view.width = w; view.height = h; dirty = true; }
  }

  /* Frame a world rectangle (default: all layers + the bounding box). */
  App.fitView = function (rect) {
    resizeView();
    if (!rect) {
      const lr = App.layersRect(), b = App.bbox;
      const x0 = Math.min(b.x, lr ? lr.x : b.x), y0 = Math.min(b.y, lr ? lr.y : b.y);
      const x1 = Math.max(b.x + b.w, lr ? lr.x + lr.w : b.x + b.w), y1 = Math.max(b.y + b.h, lr ? lr.y + lr.h : b.y + b.h);
      rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    const r = view.getBoundingClientRect();
    const s = Math.min((r.width - 80) / Math.max(1, rect.w), (r.height - 80) / Math.max(1, rect.h));
    App.view.scale = App.clamp(s, 0.02, 32);
    App.view.ox = (r.width - rect.w * App.view.scale) / 2 - rect.x * App.view.scale;
    App.view.oy = (r.height - rect.h * App.view.scale) / 2 - rect.y * App.view.scale;
    dirty = true;
  };
  /* Zoom to scale s1 keeping the screen point (sx, sy) fixed (default: view centre). */
  App.zoomTo = function (s1, sx, sy) {
    const r = view.getBoundingClientRect();
    if (sx == null) { sx = r.width / 2; sy = r.height / 2; }
    const s0 = App.view.scale;
    s1 = App.clamp(s1, 0.02, 32);
    App.view.ox = sx - (sx - App.view.ox) * s1 / s0;
    App.view.oy = sy - (sy - App.view.oy) * s1 / s0;
    App.view.scale = s1; dirty = true;
  };
  /* Zoom as the user sees it: 1 = one image pixel per physical screen pixel. */
  App.zoomPct = () => App.view.scale * dpr;

  function toDoc(e) {
    const r = view.getBoundingClientRect();
    return { x: (e.clientX - r.left - App.view.ox) / App.view.scale, y: (e.clientY - r.top - App.view.oy) / App.view.scale };
  }
  App.viewCenter = function () {
    const r = view.getBoundingClientRect();
    return { x: (r.width / 2 - App.view.ox) / App.view.scale, y: (r.height / 2 - App.view.oy) / App.view.scale };
  };
  /* Where new content should land: under the pointer if it is over the canvas, else the view centre. */
  App.dropPoint = () => pointer.inside ? { x: pointer.x, y: pointer.y } : App.viewCenter();
  App.eventPoint = toDoc;

  const cssVar = (n, d) => (getComputedStyle(document.documentElement).getPropertyValue(n) || '').trim() || d;
  let boxColor = '#e3a83f';
  function makeChecker() {
    const c = App.makeCanvas(32, 32), x = c.getContext('2d');
    x.fillStyle = cssVar('--checker1', '#353535'); x.fillRect(0, 0, 32, 32);
    x.fillStyle = cssVar('--checker2', '#323232'); x.fillRect(0, 0, 16, 16); x.fillRect(16, 16, 16, 16);
    boxColor = cssVar('--accent', '#e3a83f');
    return vctx.createPattern(c, 'repeat');
  }
  /* Preferences changed the theme: rebuild the colours the canvas paints itself. */
  App.themeChanged = () => { checker = null; dirty = true; };

  /* What a layer shows right now: adjustment preview, processed control map, or its own pixels. */
  function layerImage(L) {
    const MK = App.mask, bf = App.bgfixImage && App.bgfixImage(L);
    const AJ = App.adjust, a = App.adj;
    if (bf) return MK.over(L, AJ.over(L, bf));
    if (AJ.raw === L.id) return MK.over(L, L.canvas);   // "Before" is held down
    if (AJ.live === L.id) return MK.over(L, AJ.quick(L));
    if (MK.red(L)) return AJ.px(L);                     // the hidden parts are shown, tinted red
    if (a && L.mask && a.id === L.mask.id && a.preview && a.srcCanvas === L.mask.canvas && a.srcVer === L.mask.ver) return MK.over(L, AJ.px(L), a.preview);
    const painting = drag && drag.kind === 'stroke' && drag.layer === L;
    if (L.type === 'control' && !painting && !L.showSource && App.procValid(L)) return L.proc.canvas;
    return MK.px(L);
  }

  function render() {
    requestAnimationFrame(render);
    resizeView();
    if (!dirty) return;
    dirty = false;
    const { scale: s, ox, oy } = App.view, b = App.bbox;
    // unbounded canvas: a subtle checker that pans with the content marks "nothing here"
    checker = checker || makeChecker();
    const px0 = ((ox % 32) + 32) % 32, py0 = ((oy % 32) + 32) % 32;
    vctx.setTransform(dpr, 0, 0, dpr, px0 * dpr, py0 * dpr);
    vctx.globalCompositeOperation = 'source-over';
    vctx.fillStyle = checker;
    vctx.fillRect(-32, -32, view.width / dpr + 64, view.height / dpr + 64);
    vctx.setTransform(s * dpr, 0, 0, s * dpr, ox * dpr, oy * dpr);
    vctx.imageSmoothingEnabled = s * dpr < 2;
    const rv = App.regionView;
    // while generating (and while results are under review) only the image layers are drawn:
    // masks, region tints and control maps would cover the preview / result
    const genView = !!(App.generatingView && App.generatingView());
    for (const L of App.layers) {
      if (!L.visible) continue;
      if (genView && L.type !== 'raster') continue;
      if (rv.on && rv.img && L.type === 'region') continue;      // the resolved overlay replaces the tints
      let a = L.opacity, op = App.blendOp(L);
      if (L.type !== 'raster' && !App.isUsed(L)) a *= 0.3;        // disabled: shown faintly
      if (L.type === 'inpaint' || L.type === 'region') a *= 0.55;
      else if (L.type === 'control') {
        if (App.controlOverlay(L)) { a *= 0.7; op = 'screen'; } else a *= 0.85;
      }
      vctx.globalAlpha = a; vctx.globalCompositeOperation = op;
      const xf = App.xform && App.xform.image(L);                 // being transformed: its preview
      if (xf !== undefined) { if (xf) vctx.drawImage(xf.img, xf.x, xf.y, xf.w, xf.h); continue; }
      const img = layerImage(L), cw = L.canvas.width, ch = L.canvas.height;
      if (drag && drag.kind === 'layerscale' && drag.layer === L) {
        const sl = drag.srcLocal, d = drag.rect, kx = img.width / cw, ky = img.height / ch;
        vctx.drawImage(img, sl.x * kx, sl.y * ky, sl.w * kx, sl.h * ky, d.x, d.y, d.w, d.h);
      } else vctx.drawImage(img, L.x, L.y, cw, ch);
    }
    vctx.globalAlpha = 1; vctx.globalCompositeOperation = 'source-over';
    if (!genView) App.mask.drawRed(vctx);
    if (rv.on && rv.img && !genView) {          // final, non-overlapping region masks (crisp: one block per model grid cell)
      vctx.globalAlpha = 0.6; vctx.imageSmoothingEnabled = false;
      vctx.drawImage(rv.img, rv.bbox.x, rv.bbox.y, rv.bbox.w, rv.bbox.h);
      vctx.globalAlpha = 1; vctx.imageSmoothingEnabled = s * dpr < 2;
    }
    const shown = App.stagingImage();
    if (shown) vctx.drawImage(shown.img, shown.bbox.x, shown.bbox.y, shown.bbox.w, shown.bbox.h);
    const px = 1 / s;
    const vx0 = -ox / s, vy0 = -oy / s, vw = view.width / dpr / s, vh = view.height / dpr / s;
    // everything outside the bounding box is dimmed slightly
    vctx.fillStyle = 'rgba(0,0,0,0.25)';
    vctx.beginPath(); vctx.rect(vx0, vy0, vw, vh); vctx.rect(b.x, b.y, b.w, b.h); vctx.fill('evenodd');
    // other selected layers: outline only
    if (App.tool === 'move' && App.selected().length > 1) {
      vctx.setLineDash([3 * px, 3 * px]); vctx.lineWidth = px; vctx.strokeStyle = 'rgba(241,241,241,.7)';
      for (const L of App.selected()) { const r = L.visible && App.layerBounds(L); if (r && L !== App.active()) vctx.strokeRect(r.x, r.y, r.w, r.h); }
      vctx.setLineDash([]);
    }
    // the layer under the pointer (Move tool) or under the mouse in the Layers list: its outline along the
    // edge of its painted pixels, so you can see which layer a click will select
    const HL = App.hoverLayer;
    if (HL && HL.visible && !drag && App.layers.includes(HL)) drawHoverOutline(HL, px);
    // line / rectangle being dragged
    if ((drag && drag.kind === 'shape') || curve) {
      vctx.save();
      vctx.globalAlpha = App.paintOpacity(App.active());
      const sh = drag && drag.kind === 'shape' ? drag : curve, cutS = App.sel && shapeInside(sh);
      if (cutS) vctx.drawImage(cutS.c, cutS.x, cutS.y); else if (!App.sel) drawShape(vctx, sh, 0, 0);
      if (curve) {                         // the points the curve goes through (fixed ones filled, the moving one hollow)
        vctx.globalAlpha = 1; vctx.lineWidth = px; vctx.strokeStyle = boxColor; vctx.setLineDash([4 * px, 3 * px]);
        const seq = curvePoints(curve);
        vctx.beginPath(); seq.forEach((q, i) => i ? vctx.lineTo(q.x, q.y) : vctx.moveTo(q.x, q.y)); vctx.stroke();
        vctx.setLineDash([]);
        for (const q of seq) {
          const moving = q === curve.c;
          vctx.beginPath(); vctx.arc(q.x, q.y, (moving ? 4.5 : 3.5) * px, 0, Math.PI * 2);
          vctx.fillStyle = moving ? 'rgba(0,0,0,.35)' : boxColor; vctx.fill(); vctx.stroke();
        }
      }
      vctx.restore();
    }
    // active layer outline + transform handles in the Move tool
    const AL = App.active();
    if (AL && App.tool === 'move' && AL.visible) {
      const r = drag && drag.kind === 'layerscale' ? drag.rect : App.layerBounds(AL);
      if (r) {
        vctx.setLineDash([6 * px, 4 * px]); vctx.lineWidth = px; vctx.strokeStyle = '#f1f1f1';
        vctx.strokeRect(r.x, r.y, r.w, r.h); vctx.setLineDash([]);
        if (!App.sel) drawHandles(r, '#f1f1f1', '#111', px);
      }
    }
    if (App.xform && App.xform.on) App.xform.draw(vctx, px);
    if (App.text) App.text.draws(vctx, px);
    if (App.selection) App.selection.draw(vctx, px, drag, pointer);
    if (App.pbox) App.pbox.draw(vctx, px, drag);
    vctx.lineWidth = 3 * px; vctx.strokeStyle = 'rgba(0,0,0,.6)'; vctx.strokeRect(b.x, b.y, b.w, b.h);
    vctx.lineWidth = 1.5 * px; vctx.strokeStyle = boxColor; vctx.strokeRect(b.x, b.y, b.w, b.h);
    if (App.tool === 'bbox') drawHandles(b, boxColor, '#2a2110', px);
    vctx.font = `${12 * px}px "Segoe UI", sans-serif`;
    const label = `${b.w} × ${b.h}`;
    const tw = vctx.measureText(label).width;
    vctx.fillStyle = 'rgba(20,20,20,.85)'; vctx.fillRect(b.x, b.y - 18 * px, tw + 10 * px, 16 * px);
    vctx.fillStyle = '#f1f1f1'; vctx.fillText(label, b.x + 5 * px, b.y - 6 * px);
    if (drag && drag.kind === 'layerscale') {
      const d = drag.rect, t = `${Math.round(d.w)} × ${Math.round(d.h)}`, w2 = vctx.measureText(t).width;
      vctx.fillStyle = 'rgba(20,20,20,.85)'; vctx.fillRect(d.x, d.y + d.h + 4 * px, w2 + 10 * px, 16 * px);
      vctx.fillStyle = '#f1f1f1'; vctx.fillText(t, d.x + 5 * px, d.y + d.h + 16 * px);
    }
    if (pointer.inside && picking() && !spaceDown) {
      // colour picking: a crosshair with an empty centre (the picked pixel stays visible) + the colour picked
      const g = 4 * px, len = 11 * px, X = pointer.x, Y = pointer.y;
      const arms = () => { vctx.beginPath();
        vctx.moveTo(X - g - len, Y); vctx.lineTo(X - g, Y); vctx.moveTo(X + g, Y); vctx.lineTo(X + g + len, Y);
        vctx.moveTo(X, Y - g - len); vctx.lineTo(X, Y - g); vctx.moveTo(X, Y + g); vctx.lineTo(X, Y + g + len); vctx.stroke(); };
      vctx.lineCap = 'butt';
      vctx.lineWidth = 3 * px; vctx.strokeStyle = 'rgba(0,0,0,.85)'; arms();
      vctx.lineWidth = px; vctx.strokeStyle = '#fff'; arms();
      const q = 13 * px;
      vctx.fillStyle = App.brush.color; vctx.fillRect(X + 9 * px, Y + 9 * px, q, q);
      vctx.lineWidth = px; vctx.strokeStyle = '#fff'; vctx.strokeRect(X + 9 * px, Y + 9 * px, q, q);
      vctx.strokeStyle = '#000'; vctx.strokeRect(X + 8 * px, Y + 8 * px, q + 2 * px, q + 2 * px);
    } else if (pointer.inside && (App.tool === 'brush' || App.tool === 'eraser' || ((App.tool === 'line' || App.tool === 'curve') && !drag && !curve) || (App.tool === 'rect' && !drag && !App.brush.rectFill)) && !spaceDown) {
      vctx.lineWidth = px; vctx.strokeStyle = '#000';
      vctx.beginPath(); vctx.arc(pointer.x, pointer.y, App.brush.size / 2, 0, 6.2832); vctx.stroke();
      vctx.strokeStyle = '#fff';
      vctx.beginPath(); vctx.arc(pointer.x, pointer.y, App.brush.size / 2 + px, 0, 6.2832); vctx.stroke();
    }
    if (App.onViewChange) App.onViewChange();
    $('#cursorPos').textContent = pointer.inside ? `x ${Math.round(pointer.x)}   y ${Math.round(pointer.y)}` : '';
  }

  function drawHandles(r, fill, stroke, px) {
    vctx.fillStyle = fill; vctx.strokeStyle = stroke; vctx.lineWidth = px;
    const k = HANDLE * px;
    for (const h of handles(r)) { vctx.fillRect(h.x - k / 2, h.y - k / 2, k, k); vctx.strokeRect(h.x - k / 2, h.y - k / 2, k, k); }
  }

  /* ---------- undo (per layer: pixel buffer + position) ---------- */
  /* Undo entries (newest last; one step each):
       {id, canvas, x, y, smart}     one layer's pixels + position (strokes, fills, moves, transforms), and what a smart layer kept, and the layer mask
       {group: [...]}                several of those together (multi-layer move, fit / crop)
       {kind: 'doc', layers, ...}    the layer stack: which layers exist, their order and properties
                                     (add, delete, duplicate, merge, reorder, show / hide, enable)
       {kind: 'bbox', bbox}          the bounding box (moved, resized, aspect, around content …)
     Entries only keep references to pixel buffers that are replaced, so they are cheap. */
  const UNDO_MAX = 60;
  let group = null;            // undo entries collected by App.undoGroup become one step
  function pushEntry(u) {
    if (group) group.push(u);
    else {
      App.undo.push(u);
      if (App.undo.length > UNDO_MAX) App.undo.shift();
    }
    App.redo.length = 0;
  }
  App.pushUndo = function (L, snap, moveOnly) {
    if (L.type === 'mask') { App.mask.push(L, snap); return; }        // the mask of a layer: the step belongs to that layer
    App.pristine = false;
    const smart = App.smart.snap(L), mask = App.mask.snap(L), adj = App.adjust.snap(L);
    if (smart && !moveOnly && !snap) { snap = L.canvas; App.smart.release(L); }        // painted on: normal pixels from here
    pushEntry({ id: L.id, canvas: moveOnly ? L.canvas : (snap || App.cloneCanvas(L.canvas)), x: L.x, y: L.y, smart, mask, adj });
    if (!moveOnly) App.touch(L);
  };
  App.pushLayerState = u => { App.pristine = false; pushEntry(u); };
  const SNAP_SKIP = new Set(['smart', 'mask', 'adj', '_ax', '_mx', '_pv', 'ctx', '_tb', '_thumbKey', 'proc', 'procErr', 'procBusy', 'ver']);
  function docSnap() {
    return {
      kind: 'doc', groups: (App.groups || []).map(g => ({ ...g })), bbox: Object.assign({}, App.bbox), activeId: App.activeId, sel: App.selIds ? [...App.selIds] : [], area: App.sel || null,
      layers: App.layers.map(L => { const p = {}; for (const k in L) if (!SNAP_SKIP.has(k)) p[k] = L[k]; return { L, p, smart: App.smart.snap(L), mask: App.mask.snap(L), adj: App.adjust.snap(L) }; }),
    };
  }
  /* Call BEFORE changing the layer stack. */
  App.pushDocUndo = function () { App.pristine = false; pushEntry(docSnap()); };
  let lastBox = { t: 0, src: '' };
  /* Call before the box changes; calls from the same source within a moment (typing, a slider) merge. */
  App.pushBoxUndo = function (src) {
    const now = Date.now(), top = App.undo[App.undo.length - 1];
    if (src && lastBox.src === src && now - lastBox.t < 800 && top && top.kind === 'bbox') { lastBox.t = now; return; }
    lastBox = { t: now, src: src || '' };
    pushEntry({ kind: 'bbox', bbox: Object.assign({}, App.bbox) });
  };
  /* prompt boxes: call BEFORE changing them, with a copy of the list */
  App.pushSelUndo = () => pushEntry({ kind: 'sel', area: App.sel || null });          // the selection, before it changes
  App.pushPboxUndo = function (list) { App.pristine = false; pushEntry({ kind: 'pboxes', list }); };
  App.undoGroup = function (fn) {
    if (group) return fn();
    group = [];
    try { fn(); } finally {
      const g = group; group = null;
      if (g.length === 1) App.undo.push(g[0]); else if (g.length) App.undo.push({ group: g });
      if (App.undo.length > 24) App.undo.shift();
    }
  };
  function restore(u) {
    const L = App.layers.find(l => l.id === u.id);
    if (!L) return null;
    const back = { id: L.id, canvas: L.canvas, x: L.x, y: L.y, smart: App.smart.snap(L), mask: App.mask.snap(L), adj: App.adjust.snap(L), name: u.name && L.name };
    App.setLayerCanvas(L, u.canvas, u.x, u.y); App.smart.bind(L, u.smart); App.mask.bind(L, u.mask); App.adjust.bind(L, u.adj); if (u.name) L.name = u.name;
    return back;
  }
  function restoreDoc(u) {
    const back = docSnap();
    if (u.groups) App.groups = u.groups.map(g => ({ ...g }));
    App.layers = u.layers.map(({ L, p, smart, mask, adj }) => {
      const { canvas, x, y, ...rest } = p;
      for (const k of Object.keys(L)) if (!SNAP_SKIP.has(k) && !(k in p)) delete L[k];
      Object.assign(L, rest);
      App.setLayerCanvas(L, canvas, x, y); App.smart.bind(L, smart); App.mask.bind(L, mask); App.adjust.bind(L, adj);
      return L;
    });
    App.activeId = u.activeId; App.selIds = new Set(u.sel); App.sel = u.area || null; if (App.selection) App.selection.changed();
    if (u.bbox) { App.bbox = Object.assign({}, u.bbox); App.refreshBBoxUI(); }
    return back;
  }
  function swap(from, to) {
    while (from.length) {
      const u = from.pop();
      if (u.kind === 'doc') { to.push(restoreDoc(u)); App.layersChanged(); App.saveStateSoon(); return; }
      if (u.kind === 'sel') { to.push({ kind: 'sel', area: App.sel || null }); App.sel = u.area; App.selection.changed(); return; }
      if (u.kind === 'pboxes') {
        to.push({ kind: 'pboxes', list: (App.pboxes || []).map(b => Object.assign({}, b)) });
        App.pboxes = u.list.map(b => Object.assign({}, b)); dirty = true; App.saveStateSoon();
        if (App.renderPboxes) App.renderPboxes();
        return;
      }
      if (u.kind === 'bbox') {
        to.push({ kind: 'bbox', bbox: Object.assign({}, App.bbox) });
        App.bbox = Object.assign({}, u.bbox); App.refreshBBoxUI(); dirty = true; App.saveStateSoon();
        lastBox = { t: 0, src: '' };
        return;
      }
      if (u.group) {
        const back = u.group.map(restore).filter(Boolean);
        if (!back.length) continue;
        to.push({ group: back });
      } else {
        const back = restore(u);
        if (!back) continue;
        to.push(back);
      }
      App.layersChanged();
      return;
    }
  }
  // while a layer is being transformed: the steps of that transform
  App.doUndo = () => { if (App.text) { App.text.finish(); setTimeout(() => App.text.sync(true), 0); } undo(); };
  App.doRedo = () => { if (App.text) { App.text.finish(); setTimeout(() => App.text.sync(true), 0); } redo(); };
  const undo = () => App.xform && App.xform.on ? App.xform.undo() : swap(App.undo, App.redo);
  const redo = () => App.xform && App.xform.on ? App.xform.redo() : swap(App.redo, App.undo);

  /* ---------- rectangles, handles, snapping ---------- */
  function handles(r) {
    const xs = [r.x, r.x + r.w / 2, r.x + r.w], ys = [r.y, r.y + r.h / 2, r.y + r.h];
    const out = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (i !== 1 || j !== 1) out.push({ x: xs[i], y: ys[j], hx: i - 1, hy: j - 1 });
    return out;
  }
  function hitHandle(p, r) {
    const tol = (HANDLE + 4) / App.view.scale;
    return handles(r).find(h => Math.abs(h.x - p.x) <= tol && Math.abs(h.y - p.y) <= tol) || null;
  }
  const inRect = (p, r) => p.x >= r.x && p.y >= r.y && p.x <= r.x + r.w && p.y <= r.y + r.h;
  const snapG = v => Math.round(v / App.GRID) * App.GRID;

  /* Resize rect s by dragging handle h to point p. keep = preserve aspect ratio. */
  App.resizeRect = function (s, h, p, keep, min, max) {
    let x0 = s.x, y0 = s.y, x1 = s.x + s.w, y1 = s.y + s.h;
    if (h.hx < 0) x0 = Math.min(p.x, x1 - min); if (h.hx > 0) x1 = Math.max(p.x, x0 + min);
    if (h.hy < 0) y0 = Math.min(p.y, y1 - min); if (h.hy > 0) y1 = Math.max(p.y, y0 + min);
    let w = x1 - x0, ht = y1 - y0;
    if (keep) {
      const ar = s.w / s.h;
      if (h.hx && h.hy) { if (w / ar > ht) ht = w / ar; else w = ht * ar; }
      else if (h.hx) ht = w / ar; else w = ht * ar;
      const k = Math.min(1, max / w, max / ht); w *= k; ht *= k;
      const m = Math.max(1, min / w, min / ht); w *= m; ht *= m;
    } else { w = App.clamp(w, min, max); ht = App.clamp(ht, min, max); }
    const x = h.hx < 0 ? s.x + s.w - w : h.hx > 0 ? s.x : s.x + (s.w - w) / 2;
    const y = h.hy < 0 ? s.y + s.h - ht : h.hy > 0 ? s.y : s.y + (s.h - ht) / 2;
    return { x, y, w, h: ht };
  };
  function snapRect(r) {
    const x0 = snapG(r.x), y0 = snapG(r.y);
    const x1 = Math.max(x0 + App.GRID, snapG(r.x + r.w)), y1 = Math.max(y0 + App.GRID, snapG(r.y + r.h));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const intRect = r => ({ x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) });

  /* ---------- bounding box: anywhere, always on the 8 px grid ---------- */
  App.setBBox = function (x, y, w, h, quiet) {
    // box changes from fields, menus and buttons are undoable; drags record one step when they end
    if (!quiet && !(drag && drag.box0)) App.pushBoxUndo(App._boxUndoSrc || 'set');
    const snap = Math.max(App.GRID, +App.settings.snap || App.GRID);
    w = App.clamp(App.roundTo(w, snap), BOX_MIN, BOX_MAX);
    h = App.clamp(App.roundTo(h, snap), BOX_MIN, BOX_MAX);
    App.bbox = { x: Math.round(x / App.GRID) * App.GRID, y: Math.round(y / App.GRID) * App.GRID, w, h };
    if (!quiet) { App.refreshBBoxUI(); App.saveStateSoon(); }
    dirty = true;
  };

  /* ---------- hover outline: the layer's opacity border traced as a smooth vector line (marching squares on
     its alpha, at most 1024 samples a side), stroked thin and anti-aliased at any zoom. Cached until the
     layer's pixels change. ---------- */
  App.hoverLayer = null;
  App.edgePath = L => edgePath(L);              // select.js: the outline of a selection
  App.setHoverLayer = function (L) { if (App.hoverLayer !== L) { App.hoverLayer = L || null; dirty = true; } };
  function edgePath(L) {
    const W = L.canvas.width, H = L.canvas.height;
    if (!W || !H) return null;
    const key = (L.ver || 0) + ':' + W + 'x' + H + ':' + App.mask.sig(L) + ':' + App.adjust.sig(L);
    if (L._edge && L._edge.key === key) return L._edge.path;
    const k = Math.min(1, 1024 / Math.max(W, H)), w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
    const src = App.makeCanvas(w, h), sx = src.getContext('2d', { willReadFrequently: true });
    sx.imageSmoothingEnabled = true; sx.imageSmoothingQuality = 'high'; sx.drawImage(App.mask.px(L), 0, 0, w, h);
    const a = sx.getImageData(0, 0, w, h).data;
    // samples at pixel centres, with an empty border so every shape closes
    const gw = w + 2, gh = h + 2, f = new Float32Array(gw * gh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f[(y + 1) * gw + x + 1] = a[(y * w + x) * 4 + 3] / 255;
    const T = 0.5, sxk = W / w, syk = H / h, path = new Path2D();
    const P = (x, y) => [(x - 0.5) * sxk, (y - 0.5) * syk];       // grid point -> layer pixels
    const lerp = (v0, v1) => (T - v0) / ((v1 - v0) || 1e-6);
    for (let y = 0; y < gh - 1; y++) for (let x = 0; x < gw - 1; x++) {
      const v0 = f[y * gw + x], v1 = f[y * gw + x + 1], v2 = f[(y + 1) * gw + x + 1], v3 = f[(y + 1) * gw + x];
      const c = (v0 > T ? 8 : 0) | (v1 > T ? 4 : 0) | (v2 > T ? 2 : 0) | (v3 > T ? 1 : 0);
      if (c === 0 || c === 15) continue;
      const top = () => P(x + lerp(v0, v1), y), right = () => P(x + 1, y + lerp(v1, v2)),
        bottom = () => P(x + lerp(v3, v2), y + 1), left = () => P(x, y + lerp(v0, v3));
      const seg = (p, q) => { path.moveTo(p[0], p[1]); path.lineTo(q[0], q[1]); };
      switch (c) {
        case 1: case 14: seg(left(), bottom()); break;
        case 2: case 13: seg(bottom(), right()); break;
        case 3: case 12: seg(left(), right()); break;
        case 4: case 11: seg(top(), right()); break;
        case 6: case 9: seg(top(), bottom()); break;
        case 7: case 8: seg(left(), top()); break;
        case 5: seg(left(), top()); seg(bottom(), right()); break;
        case 10: seg(top(), right()); seg(left(), bottom()); break;
      }
    }
    L._edge = { key, path };
    return path;
  }
  function drawHoverOutline(L, px) {
    const path = edgePath(L); if (!path) return;
    vctx.save();
    vctx.translate(L.x, L.y);
    vctx.lineJoin = 'round'; vctx.lineCap = 'round';
    vctx.lineWidth = 2.4 * px; vctx.strokeStyle = 'rgba(0,0,0,.55)'; vctx.stroke(path);
    vctx.lineWidth = 1.1 * px; vctx.strokeStyle = '#5ec8ff'; vctx.stroke(path);
    vctx.restore();
  }

  /* ---------- brush ---------- */
  // inpaint and regional-prompt masks are always painted (and erased) with a hard edge: their softness comes
  // only from Mask blur / Edge blend when a picture is generated, so the mask itself stays exact
  App.maskLayer = L => !!L && (L.type === 'inpaint' || L.type === 'region');
  // ...and at full opacity: a mask pixel is either in or out
  App.paintOpacity = L => App.maskLayer(L) ? 1 : App.brush.opacity;
  App.syncHardnessUI = function () {
    const mask = App.maskLayer(App.active());
    for (const [id, key, tip] of [['brushHardness', 'hardness', 'Masks are always painted with a hard edge (100%); they are softened only when generating – by Mask blur (inpaint) or Edge blend (regions).'],
                                  ['brushOpacity', 'opacity', 'Masks are always painted at full opacity (100%): a pixel is either in the mask or not.']]) {
      const inp = $('#' + id), o = $('#' + id + 'O'); if (!inp) continue;
      inp.disabled = mask;
      inp.value = mask ? 1 : App.brush[key];
      if (o) o.textContent = mask ? '100%' : Math.round(App.brush[key] * 100) + '%';
      inp.parentElement.title = mask ? tip : '';
    }
  };
  function makeTip(size, hardness, color) {
    const d = Math.max(2, Math.ceil(size)), c = App.makeCanvas(d, d), x = c.getContext('2d');
    if (hardness >= 0.98) {
      x.fillStyle = color; x.beginPath(); x.arc(d / 2, d / 2, d / 2, 0, 6.2832); x.fill();
    } else {
      const g = x.createRadialGradient(d / 2, d / 2, 0, d / 2, d / 2, d / 2);
      g.addColorStop(0, color); g.addColorStop(Math.max(0, hardness), color);
      g.addColorStop(1, color + '00');
      x.fillStyle = g; x.fillRect(0, 0, d, d);
    }
    return c;
  }
  function regrow(canvas, g) {
    const c = App.makeCanvas(g.w, g.h);
    c.getContext('2d').drawImage(canvas, g.dx, g.dy);
    return c;
  }
  function stamp(S, x, y, p) {
    const d = Math.max(1, App.brush.size * p), L = S.layer;
    if (!S.erase) {     // painting past the edge of the layer's buffer makes the buffer larger
      const g = App.ensureRect(L, x - d / 2 - 1, y - d / 2 - 1, x + d / 2 + 1, y + d / 2 + 1);
      if (g) { S.snap = regrow(S.snap, g); S.stroke = regrow(S.stroke, g); S.sctx = S.stroke.getContext('2d'); }
    }
    S.sctx.drawImage(S.tip, x - L.x - d / 2, y - L.y - d / 2, d, d);
    App.adjust.dirty(L, x - L.x - d / 2 - 1, y - L.y - d / 2 - 1, x - L.x + d / 2 + 1, y - L.y + d / 2 + 1);
  }
  function applyStroke(S) {
    const c = S.layer.ctx;
    c.save();
    c.globalCompositeOperation = 'copy'; c.globalAlpha = 1; c.drawImage(S.snap, 0, 0);
    let paint = S.stroke;
    if (App.sel) {                                 // only inside the selection
      const k = S.cut && S.cut.width === paint.width && S.cut.height === paint.height ? S.cut : (S.cut = App.makeCanvas(paint.width, paint.height)), x = k.getContext('2d');
      x.globalCompositeOperation = 'copy'; x.drawImage(paint, 0, 0); App.selection.cut(x, S.layer.x, S.layer.y); paint = k;
    }
    S.layer._pv = (S.layer._pv || 0) + 1;            // (a masked layer is put together again)
    if (S.layer.type === 'mask') { c.restore(); App.mask.blend(S.layer, paint, S.layer.x, S.layer.y, S.shade, App.brush.opacity); dirty = true; return; }
    c.globalCompositeOperation = S.erase ? 'destination-out' : 'source-over';
    c.globalAlpha = App.paintOpacity(S.layer); c.drawImage(paint, 0, 0);
    c.restore();
    dirty = true;
  }
  function beginStroke(L, p, e) {
    const erase = App.tool === 'eraser'; if (!erase) App.adjust.tell(L);
    const smart = App.smart.snap(L); App.smart.release(L);
    const mask = L.type === 'mask', undo = mask ? App.mask.entry(App.mask.owner(L)) : null;       // as it was, for the undo step
    if (mask) { L.canvas = App.cloneCanvas(L.canvas); L.ctx = L.canvas.getContext('2d'); L.low = null; App.touch(L); }
    const r = App.brush.size / 2 + 1;
    const x0 = L.x, y0 = L.y;
    if (!erase) App.ensureRect(L, p.x - r, p.y - r, p.x + r, p.y + r);
    const stroke = App.makeCanvas(L.canvas.width, L.canvas.height);
    const S = { kind: 'stroke', layer: L, snap: App.cloneCanvas(L.canvas), erase, stroke, sctx: stroke.getContext('2d'), last: p, carry: 0,
      tip: makeTip(App.brush.size, App.maskLayer(L) ? 1 : App.brush.hardness, erase || mask ? '#000000' : App.layerColor(L)), x0, y0, smart, undo, shade: mask ? App.mask.shade(erase) : 0 };
    stamp(S, p.x, p.y, pressure(e));
    applyStroke(S);
    return S;
  }
  const pressure = e => (e.pointerType === 'pen' && e.pressure > 0) ? Math.max(0.08, e.pressure) : 1;
  function strokeTo(S, p, e) {
    const dx = p.x - S.last.x, dy = p.y - S.last.y, dist = Math.hypot(dx, dy);
    const step = Math.max(0.75, App.brush.size * 0.1), pr = pressure(e);
    let t = step - S.carry;
    while (t <= dist) { stamp(S, S.last.x + dx * t / dist, S.last.y + dy * t / dist, pr); t += step; }
    S.carry = dist - (t - step);
    S.last = p;
    applyStroke(S);
  }

  /* Hold Ctrl (with a painting tool): the colour under the pointer is picked continuously until Ctrl is let go.
     Picking starts once Ctrl has been held alone for a moment, so Ctrl+Z, Ctrl+wheel … don't pick; another key
     or the wheel while Ctrl is down puts the previous colour back. */
  const PICK_TOOLS = new Set(['brush', 'line', 'curve', 'rect', 'fill']);
  let ctrlPick = null;              // {prev, active, timer}
  const picking = () => App.tool === 'picker' || !!(ctrlPick && ctrlPick.active) || (drag && drag.kind === 'pick');
  function ctrlPickStart() {
    if (ctrlPick || drag || !pointer.inside || !PICK_TOOLS.has(App.tool) || App.mode() !== 'canvas') return;
    ctrlPick = { prev: App.brush.color, active: false };
    ctrlPick.timer = setTimeout(() => {
      if (!ctrlPick) return;
      ctrlPick.active = true; pickColor(pointer); view.style.cursor = 'none'; dirty = true;
    }, 140);
  }
  function ctrlPickEnd(restore) {
    if (!ctrlPick) return;
    clearTimeout(ctrlPick.timer);
    if (restore && ctrlPick.active && App.brush.color !== ctrlPick.prev) { App.brush.color = ctrlPick.prev; $('#brushColor').value = ctrlPick.prev; }
    ctrlPick = null;
    view.style.cursor = cursorFor(pointer); dirty = true;
  }

  function pickColor(p) {
    const c = App.makeCanvas(1, 1), x = c.getContext('2d');
    for (const L of App.layers) {
      if (!L.visible || L.type !== 'raster') continue;
      x.globalAlpha = L.opacity; x.globalCompositeOperation = App.blendOp(L);
      x.drawImage(App.mask.px(L), L.x - Math.floor(p.x), L.y - Math.floor(p.y));
    }
    const d = x.getImageData(0, 0, 1, 1).data;
    if (d[3] === 0) return;
    App.brush.color = '#' + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, '0')).join('');
    $('#brushColor').value = App.brush.color;
  }

  /* ---------- copy / cut ---------- */
  App.clip = null;            // internal clipboard (canvas), used when the system clipboard is unavailable
  App.copy = async function (merged, cut) {
    const b = App.bbox, L = App.active();
    if (!merged && !L) { App.toast('Select a layer first.'); return; }
    // smart and text layers are copied whole, as layers
    if (!merged && !App.sel && App.selected().some(l => App.smart.of(l))) {
      if (App.text) App.text.finish();
      const l = App.selected(); App.copyLayers(l, cut); if (cut) { App.layerClip.cut = true; App.deleteSelected(); App.toast(`${l.length > 1 ? l.length + ' layers' : `"${l[0].name}"`} cut.`, 2000); }
      return;
    }
    const c = App.sel ? App.selection.clip(merged) : merged ? App.composeBox(l => l.type === 'raster', true, b) : App.composeBox(l => l === L, false, b, true);
    if (!c) return;
    App.clip = c;
    if (cut && App.sel && !merged) App.selection.erase();
    else if (cut && L && !merged) {
      App.pushUndo(L); L.ctx.clearRect(b.x - L.x, b.y - L.y, b.w, b.h); dirty = true;
    }
    let sys = false;
    try {
      const blob = await new Promise(res => c.toBlob(res, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      sys = true;
    } catch (e) { /* webview or permission: the internal clipboard still works */ }
    App.toast((cut ? 'Cut' : 'Copied') + (merged ? ' the visible image' : ` "${L.name}"`) + (App.sel ? ' inside the selection' : ' inside the box') + (sys ? '.' : ' (inside this app only).'), 2500);
  };

  /* ---------- line / rectangle ---------- */
  function shapeRect(d) {
    let { a, b } = d;
    if (d.center) a = { x: 2 * a.x - b.x, y: 2 * a.y - b.y };       // Alt: from the centre
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  }
  /* curve waiting for its bends: {a, b, pts: [fixed points], c: the point following the mouse, layer, color, size}.
     The curve goes smoothly through a → pts … → c → b (Catmull-Rom). Right-click fixes c as a point and
     starts a new one; a left click places c and draws the curve. */
  let curve = null;
  function curvePoints(d) {
    const mid = (d.pts || []).slice();
    if (d.c) mid.push(d.c);
    return [d.a, ...mid, d.b];
  }
  function tracePath(cx, q, ox, oy) {
    cx.moveTo(q[0].x - ox, q[0].y - oy);
    if (q.length === 2) { cx.lineTo(q[1].x - ox, q[1].y - oy); return; }
    for (let i = 0; i < q.length - 1; i++) {
      const p0 = q[i - 1] || q[i], p1 = q[i], p2 = q[i + 1], p3 = q[i + 2] || q[i + 1];
      cx.bezierCurveTo(p1.x + (p2.x - p0.x) / 6 - ox, p1.y + (p2.y - p0.y) / 6 - oy,
        p2.x - (p3.x - p1.x) / 6 - ox, p2.y - (p3.y - p1.y) / 6 - oy, p2.x - ox, p2.y - oy);
    }
  }
  function drawShape(cx, d, ox, oy) {
    cx.strokeStyle = cx.fillStyle = d.color; cx.lineWidth = d.size; cx.lineCap = 'round'; cx.lineJoin = 'round';
    if (d.tool === 'curve') {
      cx.beginPath(); tracePath(cx, curvePoints(d), ox, oy); cx.stroke();
    } else if (d.tool === 'line') {
      cx.beginPath(); cx.moveTo(d.a.x - ox, d.a.y - oy); cx.lineTo(d.b.x - ox, d.b.y - oy); cx.stroke();
    } else {
      const r = shapeRect(d);
      cx.lineJoin = 'miter';
      if (d.fill) cx.fillRect(r.x - ox, r.y - oy, r.w, r.h); else cx.strokeRect(r.x - ox, r.y - oy, r.w, r.h);
    }
  }
  /* the part of a line / curve / rectangle that lies in the selection */
  let shapeBuf = null;
  function shapeInside(d) {
    const e = App.selection.area(); if (!e) return null;
    if (!shapeBuf || shapeBuf.width !== e.w || shapeBuf.height !== e.h) shapeBuf = App.makeCanvas(e.w, e.h);
    const x = shapeBuf.getContext('2d'); x.save(); x.clearRect(0, 0, e.w, e.h); drawShape(x, d, e.x, e.y); x.restore();
    App.selection.cut(x, e.x, e.y);
    return { c: shapeBuf, x: e.x, y: e.y };
  }
  function commitShape(d) {
    if (d.tool === 'curve' && !d.c) {            // first stage: ends placed; the bend follows the pointer until a click
      if (Math.hypot(d.b.x - d.a.x, d.b.y - d.a.y) < 2) return;
      curve = Object.assign({}, d, { pts: [], c: { x: (d.a.x + d.b.x) / 2, y: (d.a.y + d.b.y) / 2 } });
      curveHint();
      dirty = true;
      return;
    }
    const pts = d.tool === 'curve' ? curvePoints(d) : [d.a, d.b];
    const r = d.tool === 'rect' ? shapeRect(d)
      : { x: Math.min(...pts.map(q => q.x)), y: Math.min(...pts.map(q => q.y)), w: Math.max(...pts.map(q => q.x)) - Math.min(...pts.map(q => q.x)), h: Math.max(...pts.map(q => q.y)) - Math.min(...pts.map(q => q.y)) };
    if (r.w < 1 && r.h < 1 && d.tool === 'rect') return;
    const L = d.layer, m = (d.fill ? 1 : d.size / 2 + 2) + (d.tool === 'curve' ? Math.max(r.w, r.h) * 0.25 : 0);
    App.pushUndo(L);
    App.ensureRect(L, r.x - m, r.y - m, r.x + r.w + m, r.y + r.h + m);
    if (L.type === 'mask') {
      const t = App.makeCanvas(L.canvas.width, L.canvas.height), tx = t.getContext('2d'), k = Object.assign({}, d, { color: '#000000' });
      if (App.sel) { const s = shapeInside(k); if (s) tx.drawImage(s.c, s.x - L.x, s.y - L.y); } else drawShape(tx, k, L.x, L.y);
      App.mask.blend(L, t, L.x, L.y, App.mask.shade(), App.brush.opacity); App.touch(L); dirty = true; return;
    }
    const cx = L.ctx;
    cx.save(); cx.globalAlpha = App.paintOpacity(L);
    if (App.sel) { const s = shapeInside(d); if (s) cx.drawImage(s.c, s.x - L.x, s.y - L.y); } else drawShape(cx, d, L.x, L.y);
    cx.restore();
    App.touch(L); App.pristine = false; dirty = true;
  }

  /* ---------- flood fill (contiguous, colour tolerance; Shift = sample all visible layers) ---------- */
  function floodFill(L, p, sampleAll) {
    let bx = Math.floor(p.x), by = Math.floor(p.y);
    // the fill can reach the whole layer buffer; clicking outside it (or on an empty layer) grows the
    // layer to the bounding box, so an empty area fills the box rather than an unbounded canvas
    const b = App.bbox, sel = App.sel && App.selection.area();
    if (App.sel) {                                 // the fill stays inside the selection and can reach all of it
      if (!App.selection.inside(p)) { App.toast('Click inside the selection to fill it (Esc deselects).'); return; }
      App.ensureRect(L, sel.x, sel.y, sel.x + sel.w, sel.y + sel.h);
    }
    const inLayer = bx >= L.x && by >= L.y && bx < L.x + L.canvas.width && by < L.y + L.canvas.height;
    if (!sel && (!inLayer || !App.layerBounds(L))) {
      if (bx < b.x || by < b.y || bx >= b.x + b.w || by >= b.y + b.h) { App.toast('Click inside the layer or the bounding box to fill.'); return; }
      App.ensureRect(L, b.x, b.y, b.x + b.w, b.y + b.h);
    }
    const W = L.canvas.width, H = L.canvas.height, sx = bx - L.x, sy = by - L.y;
    let ref;
    if (sampleAll) {          // boundaries from everything visible, painted onto the active layer
      const c = App.makeCanvas(W, H), x = c.getContext('2d');
      for (const l of App.layers) if (l.visible && l.type === 'raster') { x.globalAlpha = l.opacity; x.drawImage(App.mask.px(l), l.x - L.x, l.y - L.y); }
      ref = x.getImageData(0, 0, W, H).data;
    }
    const img = L.ctx.getImageData(0, 0, W, H), d = img.data, src = ref || d;
    const k0 = (sy * W + sx) * 4, r0 = src[k0], g0 = src[k0 + 1], b0 = src[k0 + 2], a0 = src[k0 + 3];
    const tol = (App.brush.tolerance ?? 32) * 4;
    const hex = App.layerColor(L).replace('#', ''), fr = parseInt(hex.slice(0, 2), 16), fg = parseInt(hex.slice(2, 4), 16), fb = parseInt(hex.slice(4, 6), 16);
    const fa0 = Math.round(255 * App.paintOpacity(L));
    const shade = L.type === 'mask' ? App.mask.shade() : -1;
    const inSel = !sel ? null : (() => { const m = new Uint8Array(W * H); for (let y = 0; y < sel.h; y++) { const yy = y + sel.y - L.y; if (yy < 0 || yy >= H) continue; for (let x = 0; x < sel.w; x++) { const xx = x + sel.x - L.x; if (xx >= 0 && xx < W) m[yy * W + xx] = sel.a[y * sel.w + x]; } } return m; })();
    const same = i => (!inSel || inSel[i >> 2]) && Math.abs(src[i] - r0) + Math.abs(src[i + 1] - g0) + Math.abs(src[i + 2] - b0) + Math.abs(src[i + 3] - a0) * 1.5 <= tol;
    const seen = new Uint8Array(W * H), stack = [sx, sy];
    App.pushUndo(L);
    let n = 0;
    while (stack.length) {
      const y = stack.pop(); let x = stack.pop();
      let i = y * W + x;
      while (x >= 0 && !seen[i] && same(i * 4)) { x--; i--; }
      x++; i++;
      let up = false, dn = false;
      while (x < W && !seen[i] && same(i * 4)) {
        seen[i] = 1; n++;
        const q = i * 4, fa = inSel ? fa0 * inSel[i] / 255 : fa0, ia = 1 - fa / 255;     // paint "over" what was there, with the brush opacity
        if (shade >= 0) d[q + 3] = d[q + 3] * ia + (1 - shade) * fa;        // a mask: only how much is hidden
        else {
        d[q] = fr * fa / 255 + d[q] * ia; d[q + 1] = fg * fa / 255 + d[q + 1] * ia; d[q + 2] = fb * fa / 255 + d[q + 2] * ia;
        d[q + 3] = fa + d[q + 3] * ia;
        }
        if (y > 0) { const j = i - W; if (!seen[j] && same(j * 4)) { if (!up) { stack.push(x, y - 1); up = true; } } else up = false; }
        if (y < H - 1) { const j = i + W; if (!seen[j] && same(j * 4)) { if (!dn) { stack.push(x, y + 1); dn = true; } } else dn = false; }
        x++; i++;
      }
    }
    if (!n) { App.undo.pop(); return; }
    L.ctx.putImageData(img, 0, 0);
    App.touch(L); App.pristine = false; dirty = true;
  }

  /* ---------- pointer handling ---------- */
  const RESIZE_CURSORS = ['nwse-resize', 'ew-resize', 'nesw-resize', 'ns-resize'];
  const handleCursor = h => RESIZE_CURSORS[h.hx === 0 ? 3 : h.hy === 0 ? 1 : h.hx === h.hy ? 0 : 2];
  function cursorFor(p, e) {
    if (spaceDown || App.tool === 'pan') return drag ? 'grabbing' : 'grab';
    if (App.tool === 'select') return App.selection.cursor(p, e);
    if (App.tool === 'pbox') return App.pbox.cursor(p);
    if (App.tool === 'text') return App.text.cursor(p);
    if (App.tool === 'xform') return App.xform.cursor(p);
    if (App.tool === 'bbox') {
      const h = hitHandle(p, App.bbox);
      if (h) return handleCursor(h);
      return inRect(p, App.bbox) ? 'move' : 'crosshair';
    }
    if (App.tool === 'move') {
      const L = App.active(), r = L && L.visible && App.layerBounds(L), h = r && !App.sel && hitHandle(p, r);
      return h ? handleCursor(h) : 'move';
    }
    if (picking()) return 'none';             // the crosshair is drawn on the canvas
    if (App.tool === 'brush' || App.tool === 'eraser' || App.tool === 'line' || App.tool === 'curve' || (App.tool === 'rect' && !App.brush.rectFill)) return 'none';
    if (App.tool === 'fill') return 'cell';
    return 'crosshair';
  }

  view.addEventListener('pointerdown', e => {
    if (drag) return;
    clearTimeout(App.pickTimer);
    view.setPointerCapture(e.pointerId);
    const p = toDoc(e);
    if (e.button === 2 && curve && App.tool === 'curve') {     // right click while bending: add a curve point
      curve.pts.push(p); curve.c = { x: p.x, y: p.y }; curveHint(); dirty = true;
      drag = { kind: 'done' };
    } else if (e.button === 2 && App.tool === 'xform' && App.xform.on && App.xform.right(p)) {     // a puppet pin removed
      drag = { kind: 'done' };
    } else if (e.button === 2) {    // right button: drag = pan, click = layer menu (not with the Curve tool)
      drag = { kind: 'pan', right: true, moved: false, nomenu: App.tool === 'curve' || App.tool === 'xform', p, sx: e.clientX, sy: e.clientY, ox: App.view.ox, oy: App.view.oy };
    } else if (e.button === 1 || spaceDown || App.tool === 'pan') {
      drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox: App.view.ox, oy: App.view.oy };
    } else if (App.tool === 'picker' || (e.altKey && App.tool === 'brush') || (ctrlPick && ctrlPick.active)) {
      pickColor(p); drag = { kind: 'pick' };
    } else if (App.tool === 'pbox') {
      drag = App.pbox.down(p);
    } else if (App.tool === 'xform') {
      drag = App.xform.on ? App.xform.down(p, e) : { kind: 'done' };
    } else if (App.tool === 'select') {
      drag = App.selection.down(p, e);
    } else if (App.tool === 'text') {
      drag = App.text.down(p, e);
    } else if (App.tool === 'move' && App.sel) {              // the selected pixels, not the whole layer
      drag = App.selection.grab(p, e);
    } else if (App.tool === 'bbox') {
      const h = hitHandle(p, App.bbox);
      if (h) drag = { kind: 'resize', h, start: Object.assign({}, App.bbox) };
      else if (inRect(p, App.bbox)) drag = { kind: 'boxmove', p, start: Object.assign({}, App.bbox) };
      else drag = { kind: 'boxnew', p };
      drag.box0 = Object.assign({}, App.bbox);
    } else {
      const L = App.active();
      // Move tool with no usable current layer: a click can still pick one
      if (App.tool === 'move' && (!L || !L.visible)) { drag = { kind: 'pickonly', p }; return; }
      if (!L) { App.toast('Add or select a layer first.'); return; }
      if (!L.visible) { App.toast('The active layer is hidden.'); return; }
      const T = App.tool === 'move' ? L : App.mask.target(L);             // the mask, when that is worked on
      if (App.tool !== 'move' && T === L && App.smart.guard(L)) { drag = { kind: 'done' }; return; }
      if (App.tool === 'move') {
        const r = App.layerBounds(L), h = r && hitHandle(p, r);
        if (h) drag = { kind: 'layerscale', layer: L, h, start: r, rect: Object.assign({}, r), srcLocal: { x: r.x - L.x, y: r.y - L.y, w: r.w, h: r.h } };
        else {
          // all selected (visible) layers move together
          const others = App.selected().filter(l => l !== L && l.visible).map(l => ({ layer: l, x0: l.x, y0: l.y }));
          drag = { kind: 'layermove', layer: L, p, x0: L.x, y0: L.y, b0: r, moved: false, others, sx: e.clientX, sy: e.clientY };
        }
      } else if (App.tool === 'fill') {
        floodFill(T, p, e.shiftKey); drag = { kind: 'done' };
      } else if (curve && App.tool === 'curve') {
        curve.c = p; commitShape(curve); curve = null; curveHint(); App.setTool('curve'); drag = { kind: 'done' };
      } else if (App.tool === 'line' || App.tool === 'rect' || App.tool === 'curve') {
        drag = { kind: 'shape', tool: App.tool, layer: T, a: p, b: p, color: App.layerColor(T), size: App.brush.size, fill: App.tool === 'rect' && !!App.brush.rectFill };
      } else drag = beginStroke(T, p, e);
    }
    view.style.cursor = cursorFor(p, e);
  });

  view.addEventListener('pointermove', e => {
    const p = toDoc(e);
    pointer = { x: p.x, y: p.y, inside: true };
    if (curve && !drag) curve.c = p;
    if (ctrlPick && ctrlPick.active && !drag) { pickColor(p); view.style.cursor = 'none'; dirty = true; return; }
    if (!drag) {
      if (App.tool === 'select') { App.selection.at = p; App.selection.hover(p, e); }
      view.style.cursor = cursorFor(p, e); dirty = true;
      if (App.tool === 'move' && !spaceDown) {                 // which layer a right-click would select
        const now = performance.now();
        if (now - (hoverAt || 0) > 40) { hoverAt = now; const hit = App.layerAt(p); App.setHoverLayer(hit && hit !== App.active() ? hit : null); }
      } else if (App.hoverLayer && hoverFromView) App.setHoverLayer(null);
      hoverFromView = App.tool === 'move';
      return;
    }
    const evs = (e.getCoalescedEvents && (drag.kind === 'stroke' || drag.kind === 'select')) ? e.getCoalescedEvents() : [e];
    switch (drag.kind) {
      case 'pbox': App.pbox.move(drag, p, e); break;
      case 'xform': App.xform.move(drag, p, e); break;
      case 'text': App.text.move(drag, p, e); break;
      case 'select': for (const ce of (evs.length ? evs : [e])) App.selection.move(drag, toDoc(ce), e); break;
      case 'selmove': App.selection.drag(drag, p, e); break;
      case 'pan':
        if (drag.right && !drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) break;
        drag.moved = true;
        App.view.ox = drag.ox + e.clientX - drag.sx; App.view.oy = drag.oy + e.clientY - drag.sy; break;
      case 'shape': {
        let q = p;
        if (e.shiftKey) {
          const dx = p.x - drag.a.x, dy = p.y - drag.a.y;
          if (drag.tool === 'line' || drag.tool === 'curve') {           // 45° steps
            const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), len = Math.hypot(dx, dy);
            q = { x: drag.a.x + Math.cos(ang) * len, y: drag.a.y + Math.sin(ang) * len };
          } else {                              // square
            const m = Math.max(Math.abs(dx), Math.abs(dy));
            q = { x: drag.a.x + Math.sign(dx || 1) * m, y: drag.a.y + Math.sign(dy || 1) * m };
          }
        }
        drag.b = q; drag.center = e.altKey;
        break;
      }
      case 'pick': pickColor(p); break;
      case 'stroke':
        for (const ce of (evs.length ? evs : [e])) strokeTo(drag, toDoc(ce), ce);
        break;
      case 'layermove': {
        // a click (under 3 screen px of movement) picks a layer instead of nudging this one
        if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 3) break;
        let dx = p.x - drag.p.x, dy = p.y - drag.p.y;
        if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
        if (e.ctrlKey || e.metaKey) {          // snap the content's top-left corner to the grid
          const bx = drag.b0 ? drag.b0.x : drag.x0, by = drag.b0 ? drag.b0.y : drag.y0;
          dx = snapG(bx + dx) - bx; dy = snapG(by + dy) - by;
        }
        drag.layer.x = drag.x0 + Math.round(dx); drag.layer.y = drag.y0 + Math.round(dy);
        for (const o of drag.others || []) { o.layer.x = o.x0 + Math.round(dx); o.layer.y = o.y0 + Math.round(dy); }
        drag.moved = true;
        break;
      }
      case 'layerscale': {
        let r = App.resizeRect(drag.start, drag.h, p, e.shiftKey, 4, App.MAX_LAYER);
        if (e.ctrlKey || e.metaKey) r = snapRect(r);
        drag.rect = intRect(r);
        break;
      }
      case 'boxmove':
        App.setBBox(drag.start.x + p.x - drag.p.x, drag.start.y + p.y - drag.p.y, drag.start.w, drag.start.h); break;
      case 'boxnew': {
        let r = { x: Math.min(drag.p.x, p.x), y: Math.min(drag.p.y, p.y), w: Math.abs(p.x - drag.p.x), h: Math.abs(p.y - drag.p.y) };
        const ar = App.settings.box_lock ? drag.box0.w / drag.box0.h : e.shiftKey ? 1 : 0;   // locked: the box's shape
        if (ar) {
          let w = r.w, h = r.h; if (w / ar > h) h = w / ar; else w = h * ar;
          r = { x: p.x < drag.p.x ? drag.p.x - w : drag.p.x, y: p.y < drag.p.y ? drag.p.y - h : drag.p.y, w, h };
        }
        if (r.w > 8 && r.h > 8) App.setBBox(r.x, r.y, r.w, r.h);
        break;
      }
      case 'resize': {
        const r = App.resizeRect(drag.start, drag.h, p, e.shiftKey || !!App.settings.box_lock, BOX_MIN, BOX_MAX);
        App.setBBox(r.x, r.y, r.w, r.h);
        break;
      }
    }
    dirty = true;
  });

  function endDrag(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'stroke') {
      // d.snap is the pre-stroke pixels, regrown alongside the layer, so it matches the layer's current position
      App.pristine = false;
      App.undo.push(d.undo || { id: d.layer.id, canvas: d.snap, x: d.layer.x, y: d.layer.y, smart: d.smart, mask: App.mask.snap(d.layer), adj: App.adjust.snap(d.layer) });
      if (App.undo.length > 24) App.undo.shift();
      App.redo.length = 0;
      App.adjust.touched(d.layer);
    }
    if (d.kind === 'layermove' && d.moved) {
      App.undoGroup(() => {
        for (const o of [{ layer: d.layer, x0: d.x0, y0: d.y0 }, ...(d.others || [])]) {
          const L = o.layer, nx = L.x, ny = L.y;
          L.x = o.x0; L.y = o.y0; App.pushUndo(L, null, true); L.x = nx; L.y = ny;
        }
      });
    }
    if (d.kind === 'pan' && d.right && !d.moved && !d.nomenu) App.canvasMenu(d.p, e.clientX, e.clientY);
    if ((d.kind === 'layermove' && !d.moved) || d.kind === 'pickonly' || (d.kind === 'selmove' && !d.l && !d.off && App.tool === 'move')) App.pickRasterAt(d.p, e.clientX, e.clientY);
    if (d.box0) {
      const a = d.box0, b = App.bbox;
      if (a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h) { pushEntry({ kind: 'bbox', bbox: a }); lastBox = { t: 0, src: '' }; }
    }
    if (d.kind === 'shape') commitShape(d);
    if (d.kind === 'pbox') App.pbox.up(d);
    if (d.kind === 'xform') App.xform.up(d);
    if (d.kind === 'text') App.text.up(d);
    if (d.kind === 'select') App.selection.up(d);
    if (d.kind === 'selmove' && d.l) { App.layersChanged(); App.saveStateSoon(); }
    if (d.kind === 'layerscale') {
      const s = d.start, r = d.rect, L = d.layer;
      if ((r.x !== s.x || r.y !== s.y || r.w !== s.w || r.h !== s.h) && !App.smart.step(L, s, r)) {
        const c = App.makeCanvas(r.w, r.h), x = c.getContext('2d');
        x.imageSmoothingQuality = 'high';
        x.drawImage(L.canvas, d.srcLocal.x, d.srcLocal.y, d.srcLocal.w, d.srcLocal.h, 0, 0, r.w, r.h);
        App.pushUndo(L, L.canvas);           // the old buffer is not modified, so it can be the undo copy
        App.setLayerCanvas(L, c, r.x, r.y);
      }
    }
    view.style.cursor = cursorFor(toDoc(e), e);
    dirty = true;
  }
  view.addEventListener('pointerup', endDrag);
  view.addEventListener('pointercancel', endDrag);
  view.addEventListener('dblclick', e => { if (App.tool !== 'move' || App.sel) return; clearTimeout(App.pickTimer); const L = App.layerAt(toDoc(e)); if (App.smart.isText(L)) { const m = $('#tabMenu'); if (m) m.hidden = true; App.text.edit(L); } });
  let hoverAt = 0, hoverFromView = false;
  view.addEventListener('pointerleave', () => { pointer.inside = false; dirty = true; if (hoverFromView) { App.setHoverLayer(null); hoverFromView = false; } });
  view.addEventListener('pointerenter', () => { pointer.inside = true; });
  view.addEventListener('contextmenu', e => e.preventDefault());
  view.addEventListener('wheel', e => {
    e.preventDefault();
    const r = view.getBoundingClientRect();
    App.zoomTo(App.view.scale * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  const HINTS = {
    select: 'Shift: add · Alt: take away · Ctrl+drag: move the selected pixels · Ctrl+D or Esc: deselect · F6: segmentation map',
    xform: 'Enter: apply · Esc: cancel · Ctrl+Z: one step back · Space or right-drag: pan',
    move: 'Drag to move · handles resize · Shift: keep aspect / straight line · Ctrl: snap to 8 px · arrows nudge',
    bbox: 'Drag to move · handles resize · Shift: keep aspect · always on the 8 px grid',
    pbox: 'Drag on empty canvas: new prompt box · drag a box to move it, its handles to resize · Delete removes the selected box · write what goes in it on the right',
    brush: 'Alt+click picks a colour · [ ] size', eraser: '[ ] size', pan: '', picker: '',
    fill: 'Click fills the connected area · Tolerance below · Shift+click: boundaries from all visible layers · empty layer: fills the box',
    line: 'Drag a line · Shift: 45° steps · width = brush size · hold the tool button for Curve',
    curve: 'Drag from end to end, then move to bend · right-click adds a curve point · click places it · Esc cancels · width = brush size',
    rect: 'Drag a rectangle · Shift: square · Alt: from the centre · outline width = brush size',
  };
  const LINE_ICON = {
    line: '<svg viewBox="0 0 24 24"><path d="M4.4 21 3 19.6 19.6 3 21 4.4z"/></svg>',
    curve: '<svg viewBox="0 0 24 24"><path d="M3 20c2-9 7-14 18-16l.3 2C11.6 7.8 7.4 12.2 5 20.5z"/></svg>',
  };
  /* the banner over the canvas while a curve is being bent */
  function curveHint() {
    let h = $('#curveHint');
    if (!h) { h = App.el('div', { id: 'curveHint', class: 'canvashint' }); $('#view').parentNode.append(h); }
    h.hidden = !curve;
    if (!curve) return;
    const n = curve.pts.length;
    h.innerHTML = '<b>Right-click</b> adds a curve point' + (n ? ` (${n} placed)` : '') +
      ' · <b>Click</b> places the curve · ' + (n ? '<b>Backspace</b> removes the last point · ' : '') + '<b>Esc</b> cancels';
  }
  App.setTool = function (t) {
    if (curve && t !== 'curve') { curve = null; curveHint(); }
    if (App.xform) {                    // another tool applies the transform; Transform needs a layer to start on
      if (t === 'xform') { if (!App.xform.on && App.sel) { App.selection.transform(); return; } if (!App.xform.start()) return; } else if (App.xform.on) App.xform.end(true, true);
    }
    App.tool = t;
    if (t === 'line' || t === 'curve') {
      App.lineKind = t;
      const lb = $('#lineBtn'); lb.innerHTML = LINE_ICON[t]; lb.title = (t === 'curve' ? 'Curve' : 'Line') + ' (L) · hold or right-click: Line / Curve';
    }
    $$('#toolbar [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t || (b.dataset.tool === 'line' && t === 'curve')));
    for (const el of $$('#toolopts [data-tools]')) el.classList.toggle('modehide', !el.dataset.tools.split(' ').includes(t));
    App.syncToolHint();
    if (App.selection) App.selection.sync();
    if (App.text) App.text.sync();
    dirty = true;
  };
  App.syncToolHint = () => { $('#toolHint').textContent = (App.sel && !['select', 'pan', 'picker', 'bbox', 'pbox', 'xform', 'text'].includes(App.tool) ? 'Only inside the selection on the current layer (Esc deselects) · ' : '') + (HINTS[App.tool] || ''); };
  App.curving = () => !!curve;
  App.isDragging = () => !!drag;

  let nudged = null;            // the last arrow-key move: {ids, t, u: its undo step}
  App.initCanvas = function () {
    $$('#toolbar [data-tool]').forEach(b => { if (b.id !== 'lineBtn') b.addEventListener('click', () => App.setTool(b.dataset.tool)); });
    // Line / Curve: click = the current kind; hold (or right-click) = menu with both
    const lb = $('#lineBtn'), fly = $('#lineFly');
    let holdT = 0, held = false;
    const openFly = () => {
      const r = lb.getBoundingClientRect();
      fly.style.left = (r.right + 6) / App.Z() + 'px'; fly.style.top = r.top / App.Z() + 'px';
      $$('button', fly).forEach(b => b.classList.toggle('on', b.dataset.kind === (App.lineKind || 'line')));
      fly.hidden = false; held = true;
    };
    lb.addEventListener('pointerdown', e => { if (e.button !== 0) return; held = false; holdT = setTimeout(openFly, 450); });
    lb.addEventListener('pointerup', () => { clearTimeout(holdT); if (!held) App.setTool(App.lineKind || 'line'); });
    lb.addEventListener('pointerleave', () => clearTimeout(holdT));
    lb.addEventListener('contextmenu', e => { e.preventDefault(); openFly(); });
    $$('button', fly).forEach(b => b.addEventListener('click', () => { fly.hidden = true; App.setTool(b.dataset.kind); }));
    document.addEventListener('pointerdown', e => { if (!fly.hidden && !fly.contains(e.target) && e.target !== lb && !lb.contains(e.target)) fly.hidden = true; });
    $('#btnUndo').addEventListener('click', App.doUndo);
    $('#btnRedo').addEventListener('click', App.doRedo);
    $('#btnFit').addEventListener('click', () => App.fitView());
    const bind = (id, key, fmt) => {
      const inp = $('#' + id), o = $('#' + id + 'O');
      const show = () => { if (o) o.textContent = fmt(App.brush[key]); };
      inp.value = App.brush[key]; show();
      inp.addEventListener('input', () => { App.brush[key] = +inp.value; show(); dirty = true; App.saveStateSoon(); });
    };
    bind('brushSize', 'size', v => String(Math.round(v)));
    bind('brushOpacity', 'opacity', v => Math.round(v * 100) + '%');
    bind('brushHardness', 'hardness', v => Math.round(v * 100) + '%');
    App.syncHardnessUI();
    if (App.brush.tolerance == null) App.brush.tolerance = 32;
    bind('fillTol', 'tolerance', v => String(Math.round(v)));
    $('#rectFill').checked = !!App.brush.rectFill;
    $('#rectFill').addEventListener('change', e => { App.brush.rectFill = e.target.checked; dirty = true; App.saveStateSoon(); });
    $('#brushColor').value = App.brush.color;
    $('#brushColor').addEventListener('input', e => { App.brush.color = e.target.value; App.saveStateSoon(); });
    const back = $('#brushColor2'), showBack = () => { back.style.background = App.brush.color2 = App.brush.color2 || '#000000'; };
    App.showColors = () => { $('#brushColor').value = App.brush.color; showBack(); };
    /* the brush has two colours; the one behind is the other one (X) */
    App.swapColors = function () {
      if (ctrlPick) ctrlPickEnd(false);
      [App.brush.color, App.brush.color2] = [App.brush.color2 || '#000000', App.brush.color];
      $('#brushColor').value = App.brush.color; showBack(); App.saveStateSoon(); dirty = true;
    };
    back.addEventListener('click', () => { App.swapColors(); back.blur(); }); showBack();

    window.addEventListener('keydown', e => {
      const ae = document.activeElement;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && ae.type !== 'range' && ae.type !== 'checkbox' && ae.type !== 'color';
      if (e.key === 'Control') { if (!e.repeat && !typing && !document.querySelector('dialog[open]')) ctrlPickStart(); }
      else if (ctrlPick) ctrlPickEnd(true);           // Ctrl+Z, Ctrl+C …: Ctrl was a modifier, not a pick
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); App.generate(); return; }
      if (typing || document.querySelector('dialog[open]')) return;
      if (App.mode() !== 'canvas') return;          // drawing shortcuts only in Canvas tabs
      if (App.selection.key(e)) { e.preventDefault(); return; }
      const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
      if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? App.doRedo() : App.doUndo(); return; }
      if (mod && k === 'y') { e.preventDefault(); App.doRedo(); return; }
      if (mod && k === 'c') { e.preventDefault(); App.copy(e.shiftKey, false); return; }
      if (mod && k === 'g') { e.preventDefault(); App.groupSelected(); return; }
      if (e.key === 'F2') { e.preventDefault(); if (App.active()) App.renameLayer(App.active()); return; }
      if (mod && k === 'x') { e.preventDefault(); App.copy(false, true); return; }
      if (mod) return;        // Ctrl+V arrives as a 'paste' event (files.js)
      if (e.code === 'Space') { e.preventDefault(); if (!spaceDown) { spaceDown = true; view.style.cursor = 'grab'; dirty = true; } return; }
      if (App.staging) {
        if (e.key === 'Enter') { App.stagingAccept(); return; }
        if (e.key === 'Escape') { App.stagingDiscard(); return; }
        if (e.key === 'ArrowLeft') { App.stagingStep(-1); return; }
        if (e.key === 'ArrowRight') { App.stagingStep(1); return; }
      }
      if (e.key === 'Escape' && curve) { curve = null; curveHint(); App.setTool('curve'); dirty = true; return; }
      if (e.key === 'Backspace' && curve) { e.preventDefault(); if (curve.pts.length) curve.c = curve.pts.pop(); curveHint(); dirty = true; return; }
      const tools = { b: 'brush', e: 'eraser', v: 'move', c: 'bbox', p: 'pan', i: 'picker', g: 'fill', l: App.lineKind || 'line', u: 'rect', o: 'pbox', t: 'xform', s: 'select' };
      if (k === 't' && e.shiftKey) App.setTool('text');
      else if (tools[k]) App.setTool(tools[k]);
      else if (k === '[' || k === ']') {
        const f = k === '[' ? 1 / 1.15 : 1.15;
        App.brush.size = App.clamp(Math.round(App.brush.size * f) || 1, 1, 400);
        $('#brushSize').value = App.brush.size; $('#brushSizeO').textContent = App.brush.size; dirty = true;
      } else if (k === 'r') App.swapBox();
      else if (k === '0') App.fitVisible();
      else if (k === '1') App.zoomTo(1 / dpr);
      else if (k === '-') App.zoomTo(App.view.scale / 1.25);
      else if (k === '=' || k === '+') App.zoomTo(App.view.scale * 1.25);
      else if (k === 'x') App.swapColors();
      else if (k === 'h') { if (App.active()) App.setVisibleSelected(!App.active().visible);
      } else if (e.key.startsWith('Arrow') && App.tool === 'move' && App.active()) {
        const L = App.active(), n = e.shiftKey ? 10 : 1;
        if (App.sel) { e.preventDefault(); App.selection.nudge(e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0); return; }
        // all selected layers move as one; quick presses in a row are one undo step
        const l = App.selected().filter(o => o === L || o.visible), dx = e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, dy = e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0;
        const ids = l.map(o => o.id).join(), now = performance.now();
        if (!(nudged && nudged.ids === ids && now - nudged.t < 700 && App.undo[App.undo.length - 1] === nudged.u)) App.undoGroup(() => { for (const o of l) App.pushUndo(o, null, true); });
        nudged = { ids, t: now, u: App.undo[App.undo.length - 1] };
        for (const o of l) { o.x += dx; o.y += dy; }
        App.saveStateSoon(); e.preventDefault(); dirty = true;
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && App.tool === 'pbox') {
        App.pbox.deleteSelected();
      } else if (e.key === 'Delete' && App.active() && App.mask.editing(App.active())) {
        App.mask.remove([App.active()]);             // working on the mask: that is what goes
      } else if (e.key === 'Delete' && App.active()) {
        App.deleteSelected();                        // the selected layer(s), wherever they are; Ctrl+Z brings them back
      }
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') { spaceDown = false; dirty = true; } if (e.key === 'Control') ctrlPickEnd(false); });
    window.addEventListener('blur', () => ctrlPickEnd(false));
    view.addEventListener('wheel', () => { if (ctrlPick) ctrlPickEnd(true); }, { capture: true, passive: true });
    window.addEventListener('resize', () => { dirty = true; });
    App.setTool('brush');
    requestAnimationFrame(render);
  };
})();

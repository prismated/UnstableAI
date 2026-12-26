/* Layer transform (T): the selected layers get handles and a bar at the bottom of the canvas.
   Modes: Free (move, resize, rotate, flip) · Perspective · Grid 2 × 2 / 3 × 3 (smooth) · Mesh (triangles that follow
   the layer's outline) · Puppet (pins; the shape bends like rubber between them).
   Raster layers keep their original ("Keep the original", smart.js): every change is made from it, also after changing the
   mode or another day, so quality is never lost twice and each change can be reset.
   Nothing is changed until Apply: the canvas shows a preview, Ctrl+Z steps back inside the transform, Cancel drops it.
   Clicking anything else applies it, so work is never lost. The maths is in warp.js. */
'use strict';
(function () {
  const X = App.xform = { on: false };
  const MODES = [['free', 'Free', 'Move, resize, rotate, flip'], ['persp', 'Perspective', 'Drag the corners: each one moves on its own'],
    ['grid2', 'Grid 2 × 2', 'Bend the layer with a grid of 2 × 2 cells, smooth in between'], ['grid3', 'Grid 3 × 3', 'Bend the layer with a grid of 3 × 3 cells, smooth in between'],
    ['mesh', 'Mesh', 'Triangles that follow the layer\'s outline: drag their corners'], ['puppet', 'Puppet', 'Set pins, then drag them: the shape bends between the pins']];
  const HINT = {
    free: 'Drag inside: move · handles: resize (<b>Shift</b> keeps the shape, <b>Alt</b> from the centre) · outside or the round handle: rotate (<b>Shift</b> 15° steps)',
    persp: 'Drag a corner · a side handle moves that side · <b>Mirror</b>, or hold <b>Shift</b> (left/right), <b>Alt</b> (top/bottom), both (diagonal): the opposite corner follows · inside: move',
    grid2: 'Drag the points; the layer bends smoothly through them · <b>Shift+click</b> or a frame drawn from outside picks several: then drag, scale or turn them together',
    grid3: 'Drag the points; the layer bends smoothly through them · <b>Shift+click</b> or a frame drawn from outside picks several: then drag, scale or turn them together',
    mesh: 'Drag the points · <b>Reach</b>: how far neighbours follow · <b>Shift+click</b> or a frame drawn from outside picks several: drag, scale or turn them together',
    puppet: '<b>Click</b> the layer to set pins (2 or more) · drag a pin to bend · <b>right-click</b> or <b>Delete</b> removes a pin',
  };
  const DENSITY = { low: 10, mid: 17, high: 27 };
  const ICON = {
    fh: '<svg viewBox="0 0 24 24"><path d="M11 3h2v18h-2zM9 6v12H2zM15 6l7 12h-7zm2 7.200V16h1.600z" fill-rule="evenodd"/></svg>',
    fv: '<svg viewBox="0 0 24 24"><path d="M3 11h18v2H3zM6 9h12V2zM6 15l12 7v-7zm7.200 2H16v1.600z" fill-rule="evenodd"/></svg>',
    ccw: '<svg viewBox="0 0 24 24"><path d="M12 5V1L6 6.500 12 12V8a5.500 5.500 0 1 1-5.500 5.500h-3A8.500 8.500 0 1 0 12 5z"/></svg>',
    cw: '<svg viewBox="0 0 24 24"><path d="M12 5V1l6 5.500L12 12V8a5.500 5.500 0 1 0 5.500 5.500h3A8.500 8.500 0 1 1 12 5z"/></svg>',
  };
  let items = [], st = null, first = null, hist = [], redo = [], drag = null, bar = null, stale = false, sharp = false, timer = 0;
  const changed = () => st.bent || st.steps !== first.steps;        // anything to apply?

  /* ---------- state ----------
     st: {mode, steps: [changes made in earlier modes of this transform], src: [the layers as they are after those], B: box round them, bent (changed since src was made),
          f: {cx, cy, sx, sy, r}  q: [TL TR BR BL], q0: where they were when Perspective took over from Free  g: {n, p}  m: {mesh, dst, dens}  pins, sel,
          pick: numbers of the grid / mesh points picked together} */
  const copy = s => Object.assign({}, s, { f: s.f && { ...s.f }, q: s.q && s.q.map(p => ({ ...p })), q0: s.q0, g: s.g && { n: s.g.n, p: s.g.p.map(p => ({ ...p })) },
    m: s.m && { ...s.m, dst: s.m.dst.slice() }, pins: s.pins && s.pins.map(p => ({ ...p })), pick: s.pick && s.pick.slice() });
  const push = () => { hist.push(copy(st)); if (hist.length > 60) hist.shift(); redo = []; };
  const box = src => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of src) if (s) { x0 = Math.min(x0, s.x); y0 = Math.min(y0, s.y); x1 = Math.max(x1, s.x + s.w); y1 = Math.max(y1, s.y + s.h); }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  const cornersOf = b => [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }];
  const freeOf = b => ({ cx: b.x + b.w / 2, cy: b.y + b.h / 2, sx: 1, sy: 1, r: 0 });
  function freeQuad(s) {
    const { cx, cy, sx, sy, r } = s.f, c = Math.cos(r), n = Math.sin(r), w = s.B.w * sx / 2, h = s.B.h * sy / 2;
    const q = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => ({ x: cx + c * x - n * y, y: cy + n * x + c * y }));
    if (s.drawn) return q;                           // text is drawn at its place, not resampled
    // upright (also after 90° turns and flips): whole pixels, so nothing gets blurred
    const up = (a, b) => Math.abs(a.x - b.x) < 1e-6 || Math.abs(a.y - b.y) < 1e-6;
    return up(q[0], q[1]) && up(q[1], q[2]) ? snapQuad(q) : q;
  }
  function snapQuad(q) {
    const xs = q.map(p => p.x), ys = q.map(p => p.y), x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(1, Math.round(Math.max(...xs) - x0)), h = Math.max(1, Math.round(Math.max(...ys) - y0));
    const X0 = Math.round(x0 + 1e-6), Y0 = Math.round(y0 + 1e-6), mx = (x0 + Math.max(...xs)) / 2, my = (y0 + Math.max(...ys)) / 2;
    return q.map(p => ({ x: p.x > mx ? X0 + w : X0, y: p.y > my ? Y0 + h : Y0 }));
  }
  const quad = s => s.mode === 'free' ? freeQuad(s) : s.q;
  const isGrid = m => m === 'grid2' || m === 'grid3', isMesh = m => m === 'mesh' || m === 'puppet';

  /* the change of the current mode as steps (see smart.js); [] when there is none */
  const isId = m => m.every((v, i) => Math.abs(v - Warp.ID3[i]) < (i === 2 || i === 5 ? 1e-6 : 1e-10));
  function curSteps(s) {
    const out = [], H = (b, q) => { const m = Warp.homography(b, q); return m && Warp.norm3(m); };
    if (s.mode === 'free') { const m = H(s.B, freeQuad(s)); if (m && !isId(m)) out.push({ k: 'free', m: tidy(m) }); }
    else if (s.mode === 'persp') {
      const m = H(s.B, s.q); if (!m) return out;
      const m0 = s.q0 ? tidy(H(s.B, s.q0)) : Warp.ID3, p = Warp.mul3(m, Warp.invert3(m0));
      if (!isId(m0)) out.push({ k: 'free', m: m0 });
      if (!isId(p)) out.push({ k: 'persp', m: p });
    } else if (!s.bent) return out;
    else if (isGrid(s.mode)) out.push({ k: s.mode, b: { ...s.B }, n: s.g.n, p: s.g.p.map(p => ({ x: p.x, y: p.y })) });
    else out.push({ k: s.mode, src: Array.from(s.m.mesh.src), dst: Array.from(s.m.dst), tris: Array.from(s.m.mesh.tris) });
    return out;
  }
  const tidy = m => { const o = m.slice(); o[6] = o[7] = 0; o[8] = 1; for (const i of [0, 1, 3, 4]) if (Math.abs(o[i] - Math.round(o[i])) < 1e-12) o[i] = Math.round(o[i]); return o; };      // a parallelogram: exactly affine
  /* the original of layer i: read once; text is drawn again when it is shown clearly larger */
  function source(it, st0, k) {
    if (!it.sm) return { S: it.S, q: 1 };
    if (!it.from || (it.sm.text && st0 && k && it.from.q * 1.3 < Math.min(32, it.need = SMstretch(it, st0) * k))) it.from = App.smart.source(it.sm, it.sm.text ? Math.max(1, it.need || 1) : 1);
    return it.from;
  }
  const SMstretch = (it, st0) => App.smart.stretch(st0, App.text.box(it.sm.text));
  function total(s, it, hq) {
    const M = it.memo || (it.memo = {}), q = it.sm ? source(it).q : 1;
    if (M.steps !== s.steps || M.base !== it.base || M.q !== q) Object.assign(M, { steps: s.steps, base: it.base, q, st: App.smart.state([...it.base, ...s.steps], q), a: {}, b: {} });
    const m = hq ? M.a : M.b;
    if (s.mode === 'free' || s.mode === 'persp') { const H = Warp.homography(s.B, quad(s)); return H && Warp.invert3(H) ? Warp.then(M.st, { H }) : null; }
    if (isGrid(s.mode)) return Warp.then(M.st, Object.assign(Warp.gridMesh(s.B, s.g.n, s.g.p, hq ? 24 : 12), { key: [s.B.x, s.B.y, s.B.w, s.B.h, s.g.n].join() }), m);
    return Warp.then(M.st, Warp.smoothOp(s.m.mesh.src, s.m.dst, s.m.mesh.tris, hq), m);
  }
  /* what the current state makes of layer number i: {data, w, h, x, y} (k = pixels per document pixel) or null */
  function render(s, i, k, hq, clip) {
    if (!s.src[i]) return null;
    const it = items[i]; let t = total(s, it, hq); if (!t) return null;
    if (hq && it.sm && it.sm.text) {                  // letters large enough for what is shown, and twice the pixels: crisp edges
      const q = it.from.q; k *= 2; source(it, App.smart.state([...it.base, ...s.steps, ...curSteps(s)]), k); if (it.from.q !== q) t = total(s, it, hq);
    }
    return Warp.renderState(source(it).S, t, k, hq, clip, App.MAX_LAYER);
  }
  const area = s => { const p = isMesh(s.mode) ? null : isGrid(s.mode) ? s.g.p : quad(s); if (!p) return s.B.w * s.B.h; const b = bounds(p); return b.w * b.h; };
  const bounds = p => { const xs = p.map(q => q.x), ys = p.map(q => q.y), x = Math.min(...xs), y = Math.min(...ys); return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }; };
  function toCanvas(r) { const c = App.makeCanvas(r.w, r.h); c.getContext('2d').putImageData(new ImageData(r.data, r.w, r.h), 0, 0); return c; }

  /* ---------- preview ---------- */
  function touch() { stale = true; clearTimeout(timer); App.requestRender(); }
  const viewK = () => Math.min(1, App.view.scale * App.dpr());
  function draw(hq) {
    const v = $('#view').getBoundingClientRect(), z = App.view, a = Math.max(1, Math.min(area(st) * items.length, v.width * v.height / z.scale / z.scale * 1.7));
    const k = Math.min(viewK(), Math.sqrt((hq ? 2e6 : 0.5e6) / a));
    // only what is on screen (and a little around it)
    const w = v.width / z.scale, h = v.height / z.scale, clip = { x: Math.floor(-z.ox / z.scale - w * 0.15), y: Math.floor(-z.oy / z.scale - h * 0.15), w: Math.ceil(w * 1.3), h: Math.ceil(h * 1.3) };
    items.forEach((it, i) => { const r = render(st, i, k, hq, clip); it.view = r && { img: toCanvas(r), x: r.x, y: r.y, w: r.dw, h: r.dh }; if (it.view && it.areas) tone(it, k, hq, clip); if (it.view && it.mask) veil(it, k, hq, clip); });
    stale = false; sharp = hq; X._at = [z.scale, z.ox, z.oy].join();
  }
  /* its adjustments, on the picture that is shown; where they are limited to an area, that is transformed with it */
  function tone(it, k, hq, clip) {
    const v = it.view, kx = v.img.width / v.w, ky = v.img.height / v.h;
    for (const { e, m } of it.areas) {
      const n = App.applyAdjust(v.img, e, 0, Math.min(1, kx)); if (!m) { v.img = n; continue; }
      const t = total(st, m, hq), r = t && Warp.renderState(m.S, t, k, hq, clip, App.MAX_LAYER);
      if (r) v.img = App.adjust.mix(v.img, n, x => x.drawImage(toCanvas(r), (r.x - v.x) * kx, (r.y - v.y) * ky, r.dw * kx, r.dh * ky));
    }
  }
  /* the layer mask goes along (or stays, when it is not linked) */
  function veil(it, k, hq, clip) {
    const v = it.view, m = it.mask, x = v.img.getContext('2d'), kx = v.img.width / v.w, ky = v.img.height / v.h;
    x.globalCompositeOperation = 'destination-out';
    if (!m.link) { x.drawImage(m.canvas, (m.x - v.x) * kx, (m.y - v.y) * ky, m.canvas.width * kx, m.canvas.height * ky); return; }
    const t = total(st, m, hq), r = t && Warp.renderState(m.S, t, k, hq, clip, App.MAX_LAYER);
    if (r) x.drawImage(toCanvas(r), (r.x - v.x) * kx, (r.y - v.y) * ky, r.dw * kx, r.dh * ky);
  }
  /* canvas.js asks what to draw for a layer: undefined = not part of it, null = nothing (all off screen) */
  X.image = function (L) {
    if (!X.on) return undefined;
    const it = items.find(o => o.L === L);
    if (!it) return undefined;
    if (stale) draw(false);
    const at = [App.view.scale, App.view.ox, App.view.oy].join();
    if (!drag && (!sharp || at !== X._at)) { clearTimeout(timer); timer = setTimeout(() => { if (X.on && !drag) { draw(true); App.requestRender(); } }, 140); }
    return it.view;
  };

  /* ---------- start / modes / finish ---------- */
  X.start = function (mode, list, cancelled) {        // cancelled: called when the transform is dropped (select.js puts lifted pixels back)
    if (X.on) { if (mode) X.setMode(mode); return true; }
    const ls = (list || App.selected()).filter(L => L.visible && App.layers.includes(L) && App.layerBounds(L));
    if (!ls.length) { App.toast('Select a visible layer with something on it first.'); return false; }
    if (App.text) App.text.finish();
    items = ls.map(L => {
      const b = App.layerBounds(L), sm = App.smart.snap(L);
      const S = { data: L.ctx.getImageData(b.x - L.x, b.y - L.y, b.w, b.h).data, w: b.w, h: b.h, x: b.x, y: b.y };
      let mask = null;
      if (App.mask.has(L) && L.mask.on) { const M = App.mask.cover(L), c = M.canvas; mask = { link: M.link, canvas: c, x: M.x, y: M.y, base: [], sm: null, S: M.link && { data: M.ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height, x: M.x, y: M.y } }; }
      let areas = null;
      if (App.adjust.has(L)) {
        App.adjust.settle(L);
        areas = L.adj.list.map(e => { const M = e.area, c = M && M.canvas; return { e, m: M && { base: [], sm: null, S: { data: M.ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height, x: M.x, y: M.y } } }; });
      }
      return { L, canvas: L.canvas, ver: L.ver, S, sm, base: sm ? sm.steps : [], mask, areas };
    });
    const src = items.map((it, i) => solid(i, App.smart.state(it.base)) || it.S);
    let B = box(src), f = freeOf(B);
    // one smart layer that was only moved, resized or turned: the handles come back the way they were left
    const one = items.length === 1 && items[0], b0 = one && one.sm && one.base.length === 1 && one.base[0].k === 'free' && App.smart.parts(one.base[0].m);
    if (b0 && !b0.skew) {
      const F = one.sm.text ? App.text.frame(one.sm.text) : source(one).S;
      B = { x: F.x, y: F.y, w: F.w, h: F.h };
      const c = Warp.apply3(one.base[0].m, B.x + B.w / 2, B.y + B.h / 2);
      f = { cx: c.x, cy: c.y, sx: b0.sx, sy: b0.sy, r: b0.r }; { const back = [{ k: 'free', m: Warp.invert3(one.base[0].m) }]; if (one.mask) one.mask.base = back; for (const o of one.areas || []) if (o.m) o.m.base = back; } one.base = [];
    }
    st = { mode: 'free', drawn: items.every(it => it.sm && it.sm.text), steps: [], src, B, bent: false, f, pins: [], sel: -1 };
    first = copy(st); hist = []; redo = []; drag = null; X.on = true; X._cancelled = cancelled || null;
    const want = mode || 'free';
    if (want !== 'free') enter(want);
    first = copy(st);
    makeBar(); stale = true; App.requestRender();
    return true;
  };
  /* a text layer counts as the whole block of its lines, so bends also reach letters typed later */
  function solid(i, state) {
    const it = items[i]; if (!it.sm || !it.sm.text) return null;
    const b = Warp.stateBox(state, App.text.frame(it.sm.text)), x = Math.floor(b.x), y = Math.floor(b.y), w = Math.max(1, Math.min(App.MAX_LAYER, Math.ceil(b.x + b.w) - x)), h = Math.max(1, Math.min(App.MAX_LAYER, Math.ceil(b.y + b.h) - y));
    return { data: new Uint8ClampedArray(w * h * 4).fill(255), w, h, x, y };
  }
  /* the change made so far joins the steps; the next mode starts from what is there now */
  function bake() {
    const add = curSteps(st), src = st.src.map((_, i) => { const sd = solid(i, App.smart.state([...items[i].base, ...st.steps, ...add])); if (sd) return sd; const r = render(st, i, 1, true), t = r && Warp.trim(r); return t && { data: t.data, w: t.w, h: t.h, x: r.x + t.dx, y: r.y + t.dy }; });
    if (!src.some(Boolean)) return false;
    st = Object.assign({}, st, { steps: add.length ? [...st.steps, ...add] : st.steps, src, B: box(src), bent: false, q0: null });
    return true;
  }
  /* text: the mesh is its box (turned and bent with it), not the outline of the letters */
  function textMesh(div) {
    if (items.length > 1) return Warp.boxMesh(st.B, div);
    const m = Warp.boxMesh(App.text.frame(items[0].sm.text), div);
    m.src = Warp.forward(App.smart.state([...items[0].base, ...st.steps]), m.src); return m;
  }
  function enter(mode) {
    const from = st.mode;
    if (mode === 'persp' && from === 'free') { st.q = freeQuad(st); st.q0 = st.q.map(p => ({ ...p })); st.mode = mode; return true; }
    if ((st.bent || curSteps(st).length) && !bake()) { App.toast('Nothing is left of the layer.'); return false; }
    if (mode === 'free') st.f = freeOf(st.B);
    if (mode === 'persp') { st.q = cornersOf(st.B); st.q0 = null; }
    if (isGrid(mode)) { const n = mode === 'grid2' ? 2 : 3; st.g = { n, p: Warp.gridPoints(st.B, n) }; }
    if (isMesh(mode)) {
      const dens = App.ui.xfDensity in DENSITY ? App.ui.xfDensity : 'mid', mesh = st.drawn ? textMesh(DENSITY[dens]) : Warp.outlineMesh(st.src.filter(Boolean), st.B, DENSITY[dens]);
      if (!mesh) { App.toast('No mesh can be made of this layer.'); return false; }
      st.m = { mesh, dst: mesh.src.slice(), dens };
      if (mode === 'puppet') mesh.pup = mesh.pup || new Warp.Puppet(mesh.src, mesh.tris);
    }
    st.pins = []; st.pick = []; st.sel = -1; st.mode = mode;
    return true;
  }
  X.setMode = function (mode) {
    if (!X.on || mode === st.mode) return;
    push();
    if (!enter(mode)) { st = hist.pop(); syncBar(); return; }
    syncBar(); touch();
  };
  X.setDensity = function (d) {
    App.ui.xfDensity = d; App.saveStateSoon();
    if (!isMesh(st.mode)) return;
    const m = st.mode; push();
    if (!enter(m)) st = hist.pop();
    syncBar(); touch();
  };
  X.end = function (apply, keepTool, esc) {
    if (!X.on) return;
    clearTimeout(timer);
    let done = 0;
    const back = apply ? null : X._cancelled;
    X._cancelled = null;
    if (apply && changed()) {
      const now = [...st.steps, ...curSteps(st)], ok = it => App.layers.includes(it.L) && it.L.canvas === it.canvas;       // changed or removed meanwhile?
      const keep = items.map(it => !!it.sm || App.smart.wanted(it.L));
      const out = items.map((it, i) => { if (keep[i]) return null; const r = render(st, i, 1, true), t = r && Warp.trim(r); return t && Object.assign(t, { x: r.x, y: r.y }); });
      App.undoGroup(() => items.forEach((it, i) => {
        const r = out[i], L = it.L;
        if (!ok(it)) return;
        if (keep[i]) { if (App.smart.apply(L, { steps: [...it.base, ...now] }, it.sm || App.smart.make(L, true))) done++; return; }
        if (!r) return;
        App.pushUndo(L, L.canvas);              // the old buffer is not modified, so it can be the undo copy
        App.setLayerCanvas(L, toCanvas(r), r.x + r.dx, r.y + r.dy); done++;
      }));
      if (!done) App.toast('The transform left nothing to see, so the layer was not changed.');
      App.saveStateSoon();
    }
    X.on = false; items = []; st = first = drag = null; hist = []; redo = [];
    if (bar) { bar.remove(); bar = null; }
    if (!keepTool && App.tool === 'xform') App.setTool('move');
    App.layersChanged(); App.requestRender();
    if (back) back(esc);
  };
  X.undo = () => { if (!hist.length) { App.toast('Nothing more to undo in this transform – Cancel leaves it.', 2000); return; } redo.push(copy(st)); st = hist.pop(); syncBar(); touch(); };
  X.redo = () => { if (!redo.length) return; hist.push(copy(st)); st = redo.pop(); syncBar(); touch(); };
  X.reset = () => { push(); st = copy(first); if (st.mode !== hist[hist.length - 1].mode) enter(hist[hist.length - 1].mode); syncBar(); touch(); };

  /* flips and quarter turns: exact, round the middle of what is there now */
  const TURN = { fh: (x, y) => [-x, y], fv: (x, y) => [x, -y], cw: (x, y) => [-y, x], ccw: (x, y) => [y, -x] };
  X.turn = function (kind) {
    push(); st.bent = true;
    if (st.mode === 'free') {
      const f = st.f;
      if (kind === 'cw' || kind === 'ccw') f.r += (kind === 'cw' ? 1 : -1) * Math.PI / 2;
      else { if (kind === 'fh') f.sx = -f.sx; else f.sy = -f.sy; f.r = -f.r; }      // mirrored on screen, whatever the angle
    } else {
      if (st.mode === 'puppet') bakeKeep();
      const flat = isMesh(st.mode) ? Array.from({ length: st.m.dst.length / 2 }, (_, i) => ({ x: st.m.dst[i * 2], y: st.m.dst[i * 2 + 1] })) : isGrid(st.mode) ? st.g.p : st.q;
      const b = bounds(flat), cx = Math.round(b.x + b.w / 2), cy = Math.round(b.y + b.h / 2);
      for (const p of flat) { const [x, y] = TURN[kind](p.x - cx, p.y - cy); p.x = cx + x; p.y = cy + y; }
      if (isMesh(st.mode)) flat.forEach((p, i) => { st.m.dst[i * 2] = p.x; st.m.dst[i * 2 + 1] = p.y; });
      if (st.mode === 'puppet') { st.bent = true; bakeKeep(); }                      // the pins start fresh on the turned picture
    }
    syncBar(); touch();
  };
  function bakeKeep() { const m = st.mode; if (st.bent) { st.bent = true; enter(m); } }

  /* the same without opening the tool: Move tool buttons and the layer menus */
  App.turnLayers = function (kind, list) {
    if (X.on) { X.turn(kind); return; }
    if (App.text) App.text.finish();
    const ls = (list || App.selected()).filter(L => L.visible && App.layerBounds(L));
    if (!ls.length) { App.toast('Select a visible layer with something on it first.'); return; }
    const B = box(ls.map(L => App.layerBounds(L))), quarter = kind === 'cw' || kind === 'ccw', cx2 = 2 * B.x + B.w, cy2 = 2 * B.y + B.h;
    // quarter turns: the turned box round the same middle, rounded so that four turns come back exactly
    const d = Math.trunc((B.w - B.h) / 2), ux = B.x + d, uy = B.y - d;
    App.undoGroup(() => {
      for (const L of ls) {
        const b = App.layerBounds(L), c = App.makeCanvas(quarter ? b.h : b.w, quarter ? b.w : b.h), x = c.getContext('2d');
        x.imageSmoothingEnabled = false;
        if (kind === 'fh') x.setTransform(-1, 0, 0, 1, b.w, 0); else if (kind === 'fv') x.setTransform(1, 0, 0, -1, 0, b.h);
        else if (kind === 'cw') x.setTransform(0, 1, -1, 0, b.h, 0); else x.setTransform(0, -1, 1, 0, 0, b.w);
        x.drawImage(L.canvas, b.x - L.x, b.y - L.y, b.w, b.h, 0, 0, b.w, b.h);
        let nx = b.x, ny = b.y;
        if (kind === 'fh') nx = cx2 - b.x - b.w; else if (kind === 'fv') ny = cy2 - b.y - b.h;
        else if (kind === 'cw') { nx = ux + B.y + B.h - b.y - b.h; ny = uy + b.x - B.x; }
        else { nx = ux + b.y - B.y; ny = uy + B.x + B.w - b.x - b.w; }
        const W = c.width, H = c.height, P = (x, y) => ({ x: nx + x * W, y: ny + y * H });
        const to = kind === 'fh' ? [P(1, 0), P(0, 0), P(0, 1), P(1, 1)] : kind === 'fv' ? [P(0, 1), P(1, 1), P(1, 0), P(0, 0)] : kind === 'cw' ? [P(1, 0), P(1, 1), P(0, 1), P(0, 0)] : [P(0, 1), P(0, 0), P(1, 0), P(1, 1)];
        if (App.smart.step(L, b, to)) continue;
        App.pushUndo(L, L.canvas); App.setLayerCanvas(L, c, nx, ny);
      }
    });
    App.layersChanged(); App.saveStateSoon(); App.requestRender();
  };

  /* ---------- pointer ---------- */
  const near = (p, q, px) => Math.hypot(p.x - q.x, p.y - q.y) * App.view.scale <= px;
  const inQuad = (p, q) => { let c = false; for (let i = 0, j = q.length - 1; i < q.length; j = i++) if ((q[i].y > p.y) !== (q[j].y > p.y) && p.x < (q[j].x - q[i].x) * (p.y - q[i].y) / (q[j].y - q[i].y) + q[i].x) c = !c; return c; };
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  // corners and sides: position on the box (-1 0 1)
  const HX = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [1, 0], [0, 1], [-1, 0]];
  const handlePts = q => [...q, mid(q[0], q[1]), mid(q[1], q[2]), mid(q[2], q[3]), mid(q[3], q[0])];
  function knob(q) {                                // the round handle, always outside the top side
    const a = mid(q[0], q[1]), c = mid(q[0], q[2]), l = Math.hypot(a.x - c.x, a.y - c.y) || 1, d = 26 / App.view.scale;
    return { x: a.x + (a.x - c.x) / l * d, y: a.y + (a.y - c.y) / l * d };
  }
  const meshPt = i => ({ x: st.m.dst[i * 2], y: st.m.dst[i * 2 + 1] });
  function hit(p) {
    if (st.mode === 'free' || st.mode === 'persp') {
      const q = quad(st), hs = handlePts(q);
      if (st.mode === 'free' && near(p, knob(q), 11)) return { k: 'rot' };
      for (let i = 0; i < 8; i++) if (near(p, hs[i], 11)) return { k: 'h', i };
      return inQuad(p, q) ? { k: 'move' } : st.mode === 'free' ? { k: 'rot' } : null;
    }
    if (many()) {
      const q = pickBox(), hs = handlePts(q);
      if (near(p, knob(q), 11)) return { k: 'grot' };
      for (let i = 0; i < 8; i++) if (near(p, hs[i], 9)) return { k: 'gh', i };
    }
    let best = -1, bd = 12 / App.view.scale;
    const n = isGrid(st.mode) ? st.g.p.length : st.mode === 'mesh' ? st.m.dst.length / 2 : st.pins.length;
    for (let i = 0; i < n; i++) { const q = isGrid(st.mode) ? st.g.p[i] : st.mode === 'mesh' ? meshPt(i) : st.pins[i], d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = i; } }
    if (best >= 0) return { k: 'pt', i: best };
    if (isGrid(st.mode)) return inQuad(p, gridEdge()) ? { k: 'move' } : null;
    const h = Warp.hitMesh(st.m.dst, st.m.mesh.tris, p.x, p.y);
    return h ? { k: st.mode === 'mesh' ? 'move' : 'pin', h } : null;
  }
  function gridEdge() { const g = st.g, M = Warp.gridMesh(st.B, g.n, g.p, 1), e = [], N = 10 * g.n; for (const f of [t => [t, 0], t => [g.n, t], t => [g.n - t, g.n], t => [0, g.n - t]]) for (let i = 0; i < N; i++) e.push(M.line(...f(i / 10))); return e; }

  /* several grid or mesh points picked: they get a frame with handles and a round handle of their own */
  const many = () => (isGrid(st.mode) || st.mode === 'mesh') && st.pick && st.pick.length > 1;
  const ptOf = (s, i) => isGrid(s.mode) ? s.g.p[i] : { x: s.m.dst[i * 2], y: s.m.dst[i * 2 + 1] };
  const pickRaw = s => bounds(s.pick.map(i => ptOf(s, i)));
  function pickBox() {
    const pad = 15 / App.view.scale, s = drag && drag.T ? drag.s0 : st, b = pickRaw(s), q = cornersOf({ x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad });
    return drag && drag.T ? q.map(drag.T) : q;
  }
  /* put the picked points (or point i alone) through T; mesh neighbours follow by Reach */
  function movePicked(s0, ids, T) {
    const set = new Set(ids);
    if (isGrid(st.mode)) { st.g.p = s0.g.p.map((o, i) => set.has(i) ? T(o) : { ...o }); return; }
    const a = s0.m.dst, o = st.m.dst, src = st.m.mesh.src, reach = (App.ui.xfReach ?? 0) * Math.max(st.B.w, st.B.h) / 200;
    for (let i = 0; i < a.length; i += 2) {
      let r = set.has(i / 2) ? 1 : 0;
      if (!r && reach > 0) for (const h of ids) r = Math.max(r, Math.exp(-((src[i] - src[h * 2]) ** 2 + (src[i + 1] - src[h * 2 + 1]) ** 2) / (2 * reach * reach)));
      if (r < 1e-4) { o[i] = a[i]; o[i + 1] = a[i + 1]; continue; }
      const q = T({ x: a[i], y: a[i + 1] }); o[i] = a[i] + (q.x - a[i]) * r; o[i + 1] = a[i + 1] + (q.y - a[i + 1]) * r;
    }
  }

  X.cursor = function (p) {
    if (!X.on) return 'default';
    const h = drag ? drag.h : hit(p);
    if (!h) return 'default';
    if (h.k === 'move') return 'move';
    if (h.k === 'pin') return 'copy';
    if (h.k === 'mq') return 'crosshair';
    if (h.k === 'gh') return ['nwse-resize', 'nesw-resize', 'nwse-resize', 'nesw-resize', 'ns-resize', 'ew-resize', 'ns-resize', 'ew-resize'][h.i];
    if (h.k === 'rot' || h.k === 'grot') return drag ? 'grabbing' : 'grab';
    if (h.k === 'h' && st.mode === 'free') {
      const q = quad(st), a = handlePts(q)[h.i], c = mid(q[0], q[2]), t = (Math.round(Math.atan2(a.y - c.y, a.x - c.x) / (Math.PI / 4)) + 8) % 4;
      return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][t];
    }
    return drag ? 'grabbing' : 'pointer';
  };
  X.down = function (p, e = {}) {
    let h = hit(p); const pts = isGrid(st.mode) || st.mode === 'mesh';
    if (pts && e.shiftKey && h && h.k === 'pt') {       // one more, or one less
      st.pick = st.pick.includes(h.i) ? st.pick.filter(i => i !== h.i) : [...st.pick, h.i]; App.requestRender(); return { kind: 'done' };
    }
    if (pts && (!h || e.shiftKey && h.k === 'move')) h = { k: 'mq', add: !!e.shiftKey };
    if (!h) { if (st.mode === 'puppet') { st.sel = -1; App.requestRender(); } return { kind: 'done' }; }
    const s0 = copy(st);
    push();
    drag = { kind: 'xform', h, p, s0, went: false };
    if (h.k === 'pin') {
      const { t, a, b, c } = h.h;
      st.pins.push({ t, a, b, c, x: p.x, y: p.y }); st.sel = st.pins.length - 1;
      drag.h = { k: 'pt', i: st.sel }; drag.pin = true; syncBar();
    } else if (h.k === 'pt' && st.mode === 'puppet') st.sel = h.i;
    else if (h.k === 'pt' && !st.pick.includes(h.i)) st.pick = [h.i];
    App.requestRender();
    return drag;
  };
  X.move = function (d, p, e) {
    if (!X.on || d !== drag) return;
    const s0 = d.s0, h = d.h, dx = p.x - d.p.x, dy = p.y - d.p.y;
    if (!d.went && Math.hypot(dx, dy) * App.view.scale < 2) return;
    d.went = true;
    if (h.k === 'mq') {                                 // a frame round points
      const r = d.r = bounds([d.p, p]), n = isGrid(st.mode) ? st.g.p.length : st.m.dst.length / 2, l = h.add ? s0.pick.slice() : [];
      for (let i = 0; i < n; i++) { const q = ptOf(st, i); if (q.x >= r.x && q.x <= r.x + r.w && q.y >= r.y && q.y <= r.y + r.h && !l.includes(i)) l.push(i); }
      st.pick = l; App.requestRender(); return;
    }
    st.bent = true;
    if (st.mode === 'free') {
      const f0 = s0.f, f = st.f = { ...f0 };
      if (h.k === 'move') { f.cx = f0.cx + (e.shiftKey && Math.abs(dy) > Math.abs(dx) ? 0 : dx); f.cy = f0.cy + (e.shiftKey && Math.abs(dy) <= Math.abs(dx) ? 0 : dy); }
      else if (h.k === 'rot') {
        f.r = f0.r + Math.atan2(p.y - f0.cy, p.x - f0.cx) - Math.atan2(d.p.y - f0.cy, d.p.x - f0.cx);
        const step = e.shiftKey ? Math.PI / 12 : 0;
        if (step) f.r = Math.round(f.r / step) * step;
      } else {
        const [hx, hy] = HX[h.i], c = Math.cos(f0.r), n = Math.sin(f0.r), W = s0.B.w, H = s0.B.h;
        const an = e.altKey ? { x: f0.cx, y: f0.cy } : { x: f0.cx + c * (-hx * W * f0.sx / 2) - n * (-hy * H * f0.sy / 2), y: f0.cy + n * (-hx * W * f0.sx / 2) + c * (-hy * H * f0.sy / 2) };
        const vx = c * (p.x - an.x) + n * (p.y - an.y), vy = -n * (p.x - an.x) + c * (p.y - an.y), m = e.altKey ? 2 : 1;
        const lim = (v, full) => { const min = 2 / full, max = App.MAX_LAYER / full; return (v < 0 ? -1 : 1) * Math.min(max, Math.max(min, Math.abs(v))); };
        if (hx) f.sx = lim(vx * hx * m / W, W);
        if (hy) f.sy = lim(vy * hy * m / H, H);
        if (e.shiftKey) {
          const k = Math.max(hx ? Math.abs(f.sx / f0.sx) : 0, hy ? Math.abs(f.sy / f0.sy) : 0);
          f.sx = (hx ? Math.sign(f.sx) : Math.sign(f0.sx)) * Math.abs(f0.sx) * k; f.sy = (hy ? Math.sign(f.sy) : Math.sign(f0.sy)) * Math.abs(f0.sy) * k;
        }
        if (!e.altKey) { const ox = hx * W * f.sx / 2, oy = hy * H * f.sy / 2; f.cx = an.x + c * ox - n * oy; f.cy = an.y + n * ox + c * oy; }
      }
    } else if (st.mode === 'persp') {
      const q = s0.q.map(o => ({ ...o })), ids = h.k === 'move' ? [0, 1, 2, 3] : h.i < 4 ? [h.i] : [h.i - 4, (h.i - 3) % 4];
      for (const i of ids) { q[i].x += dx; q[i].y += dy; }
      const mir = h.k === 'move' ? '' : e.shiftKey && e.altKey ? 'both' : e.shiftKey ? 'lr' : e.altKey ? 'ud' : App.ui.xfMirror || '';
      if (mir) {                                        // the opposite corners do the same, mirrored along the picture's own axes
        const o = s0.q, ux = o[1].x - o[0].x + o[2].x - o[3].x, uy = o[1].y - o[0].y + o[2].y - o[3].y, l = Math.hypot(ux, uy) || 1, a = ux / l, b = uy / l, u = dx * a + dy * b, v = -dx * b + dy * a;
        const [mu, mv, to] = mir === 'lr' ? [-u, v, [1, 0, 3, 2]] : mir === 'ud' ? [u, -v, [3, 2, 1, 0]] : [-u, -v, [2, 3, 0, 1]];
        for (const i of ids) if (!ids.includes(to[i])) { const c = q[to[i]]; c.x += mu * a - mv * b; c.y += mu * b + mv * a; }
      }
      if (Warp.goodQuad(q, 4)) st.q = q;            // a folded shape is no perspective: stay at the last good one
    } else if (h.k === 'grot' || h.k === 'gh') {
      const b = pickRaw(s0), c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      if (h.k === 'grot') {
        let r = Math.atan2(p.y - c.y, p.x - c.x) - Math.atan2(d.p.y - c.y, d.p.x - c.x); if (e.shiftKey) r = Math.round(r / (Math.PI / 12)) * (Math.PI / 12);
        const cs = Math.cos(r), sn = Math.sin(r); d.T = o => ({ x: c.x + (o.x - c.x) * cs - (o.y - c.y) * sn, y: c.y + (o.x - c.x) * sn + (o.y - c.y) * cs });
      } else {
        const [hx, hy] = HX[h.i], an = { x: e.altKey ? c.x : c.x - hx * b.w / 2, y: e.altKey ? c.y : c.y - hy * b.h / 2 }, k = e.altKey ? 2 : 1;
        let sx = hx && b.w > 1 ? 1 + dx * hx * k / b.w : 1, sy = hy && b.h > 1 ? 1 + dy * hy * k / b.h : 1;
        if (e.shiftKey) sx = sy = hx && hy ? (Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy) : hx ? sx : sy;
        d.T = o => ({ x: an.x + (o.x - an.x) * sx, y: an.y + (o.y - an.y) * sy });
      }
      movePicked(s0, s0.pick, d.T);
    } else if (h.k === 'pt' && (isGrid(st.mode) || st.mode === 'mesh')) {
      movePicked(s0, st.pick.length ? st.pick : [h.i], o => ({ x: o.x + dx, y: o.y + dy }));
    } else if (isGrid(st.mode)) {
      st.g.p = s0.g.p.map(o => ({ x: o.x + dx, y: o.y + dy }));
    } else if (st.mode === 'mesh') {
      const a = s0.m.dst, o = st.m.dst;
      for (let i = 0; i < a.length; i += 2) { o[i] = a[i] + dx; o[i + 1] = a[i + 1] + dy; }
    } else {
      const pin = st.pins[h.i], b = d.pin ? d.p : s0.pins[h.i];
      pin.x = b.x + dx; pin.y = b.y + dy;
      st.m.mesh.pup.solve(st.m.dst, st.pins, 14);
    }
    touch(); syncAngle();
  };
  X.up = function (d) {
    if (d !== drag) return;
    drag = null;
    if (!X.on) return;
    if (d.h.k === 'mq') { hist.pop(); if (!d.went && !d.h.add) st.pick = []; App.requestRender(); return; }      // picking is no step to undo
    if (!d.went && !d.pin) { hist.pop(); App.requestRender(); return; }
    if (d.went && st.mode === 'puppet') st.m.mesh.pup.solve(st.m.dst, st.pins, 150, 600);       // let it settle
    syncBar(); touch();
  };
  function dropPin(i) {
    if (i < 0 || i >= st.pins.length) return;
    push(); st.pins.splice(i, 1); st.sel = -1;
    if (st.pins.length) { if (st.bent) st.m.mesh.pup.solve(st.m.dst, st.pins, 150, 600); }
    syncBar(); touch();
  }
  /* right button on a pin: remove it (true = handled) */
  X.right = function (p) { if (st.mode !== 'puppet') return false; const h = hit(p); if (!h || h.k !== 'pt') return false; dropPin(h.i); return true; };

  /* ---------- on the canvas ---------- */
  X.draw = function (c, px) {
    if (!X.on) return;
    const acc = (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#e3a83f').trim();
    const line = (f, w = 1.25, col = '#fff') => { c.beginPath(); f(); c.lineWidth = (w + 2) * px; c.strokeStyle = 'rgba(0,0,0,.45)'; c.stroke(); c.lineWidth = w * px; c.strokeStyle = col; c.stroke(); };
    const dot = (p, r, on) => { c.beginPath(); c.arc(p.x, p.y, r * px, 0, 7); c.fillStyle = on ? acc : '#fff'; c.fill(); c.lineWidth = 1.5 * px; c.strokeStyle = '#111'; c.stroke(); };
    c.save(); c.setLineDash([]); c.lineJoin = 'round';
    const act = drag && drag.h && (drag.h.k === 'pt' || drag.h.k === 'h') ? drag.h.i : -1;
    if (st.mode === 'free' || st.mode === 'persp') {
      const q = quad(st);
      line(() => { q.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.closePath(); });
      if (st.mode === 'persp') {                    // thirds, in perspective
        const H = Warp.homography(st.B, q), P = (u, v) => Warp.apply3(H, st.B.x + st.B.w * u, st.B.y + st.B.h * v);
        c.globalAlpha = 0.55;
        for (const t of [1 / 3, 2 / 3]) for (const [a, b] of [[P(t, 0), P(t, 1)], [P(0, t), P(1, t)]]) line(() => { c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); }, 0.75);
        c.globalAlpha = 1;
      } else { const k = knob(q), a = mid(q[0], q[1]); line(() => { c.moveTo(a.x, a.y); c.lineTo(k.x, k.y); }); dot(k, 5.5, drag && drag.h.k === 'rot'); }
      const s = 9 * px; c.lineWidth = px; c.strokeStyle = '#111';
      handlePts(q).forEach((p, i) => { if (st.mode === 'persp' && i < 4) { dot(p, 6, i === act); return; } c.lineWidth = px; c.strokeStyle = '#111'; c.fillStyle = i === act ? acc : '#fff'; c.fillRect(p.x - s / 2, p.y - s / 2, s, s); c.strokeRect(p.x - s / 2, p.y - s / 2, s, s); });
      if (st.mode === 'free' && drag && drag.went) {
        const t = drag.h.k === 'rot' ? `${deg()}°` : `${Math.round(Math.abs(st.f.sx) * st.B.w)} × ${Math.round(Math.abs(st.f.sy) * st.B.h)}`, b = bounds(q);
        c.font = `${12 * px}px "Segoe UI", sans-serif`; const w = c.measureText(t).width;
        c.fillStyle = 'rgba(20,20,20,.85)'; c.fillRect(b.x, b.y + b.h + 8 * px, w + 10 * px, 16 * px); c.fillStyle = '#f1f1f1'; c.fillText(t, b.x + 5 * px, b.y + b.h + 20 * px);
      }
    } else if (isGrid(st.mode)) {
      const n = st.g.n, M = Warp.gridMesh(st.B, n, st.g.p, 1);
      line(() => { for (let i = 0; i <= n; i++) for (const f of [t => M.line(i, t), t => M.line(t, i)]) for (let j = 0; j <= n * 12; j++) { const p = f(j / 12); j ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y); } }, 1);
      st.g.p.forEach((p, i) => dot(p, 5.5, i === act || st.pick.includes(i)));
    } else {
      const d = st.m.dst, t = st.m.mesh.tris;
      if (st.mode === 'mesh' || App.ui.xfShowMesh !== false) {
        const seen = new Set();
        c.globalAlpha = st.mode === 'mesh' ? 0.8 : 0.45;
        line(() => { for (let i = 0; i < t.length; i += 3) for (let e = 0; e < 3; e++) { const a = t[i + e], b = t[i + (e + 1) % 3], k = a < b ? a * 1e5 + b : b * 1e5 + a; if (seen.has(k)) continue; seen.add(k); c.moveTo(d[a * 2], d[a * 2 + 1]); c.lineTo(d[b * 2], d[b * 2 + 1]); } }, 0.75);
        c.globalAlpha = 1;
      }
      if (st.mode === 'mesh') for (let i = 0; i < d.length / 2; i++) dot(meshPt(i), 3.5, i === act || st.pick.includes(i));
      else st.pins.forEach((p, i) => { dot(p, 7, i === st.sel); c.beginPath(); c.arc(p.x, p.y, 2 * px, 0, 7); c.fillStyle = '#111'; c.fill(); });
    }
    if (many() && !(drag && drag.h.k === 'mq')) {
      const q = pickBox(), k = knob(q), a = mid(q[0], q[1]), s = 8 * px;
      c.setLineDash([5 * px, 4 * px]); line(() => { q.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.closePath(); }, 1, acc); c.setLineDash([]);
      line(() => { c.moveTo(a.x, a.y); c.lineTo(k.x, k.y); }, 1, acc); dot(k, 5, drag && drag.h.k === 'grot');
      c.lineWidth = px; c.strokeStyle = '#111'; for (const p of handlePts(q)) { c.fillStyle = acc; c.fillRect(p.x - s / 2, p.y - s / 2, s, s); c.strokeRect(p.x - s / 2, p.y - s / 2, s, s); }
    }
    if (drag && drag.r) { c.setLineDash([4 * px, 3 * px]); line(() => c.rect(drag.r.x, drag.r.y, drag.r.w, drag.r.h), 1, acc); }
    c.restore();
  };

  /* ---------- the bar ---------- */
  const deg = () => { let a = Math.round(st.f.r * 1800 / Math.PI) / 10 % 360; if (a > 180) a -= 360; if (a <= -180) a += 360; return a || 0; };
  let ui = {};
  function makeBar() {
    const E = App.el, btn = (k, title) => { const b = E('button', { title, class: 'xfico', onclick: () => X.turn(k) }); b.innerHTML = ICON[k]; return b; };
    ui = {
      modes: E('div', { class: 'xfmodes' }, ...MODES.map(([m, l, t]) => E('button', { title: t, 'data-m': m, onclick: () => X.setMode(m) }, l))),
      ang: E('input', { type: 'number', step: 1, min: -360, max: 360, title: 'Rotation in degrees (clockwise)' }),
      hint: E('div', { class: 'xfhint' }),
      reach: E('input', { type: 'range', min: 0, max: 100, step: 1, value: App.ui.xfReach ?? 0, title: 'How far the points around the dragged one follow it (0 = only that point)' }),
      dens: E('select', { title: 'How fine the mesh is. A new mesh starts from the picture as it is now.' }, E('option', { value: 'low' }, 'Coarse'), E('option', { value: 'mid' }, 'Medium'), E('option', { value: 'high' }, 'Fine')),
      show: E('input', { type: 'checkbox', checked: App.ui.xfShowMesh !== false }),
      smart: E('input', { type: 'checkbox', checked: App.ui.xfSmart !== false }),
      undo: E('button', { title: 'One step back in this transform (Ctrl+Z)', onclick: () => X.undo() }, '↶'),
      redo: E('button', { title: 'One step forward (Ctrl+Y)', onclick: () => X.redo() }, '↷'),
      reset: E('button', { title: 'Back to the layer as it was', onclick: () => X.reset() }, 'Reset'),
    };
    ui.ang.addEventListener('change', () => { const v = parseFloat(ui.ang.value); if (isNaN(v)) { syncAngle(); return; } push(); st.f.r = v * Math.PI / 180; st.bent = true; syncBar(); touch(); });
    ui.ang.addEventListener('keydown', e => { if (e.key === 'Enter') { e.stopPropagation(); ui.ang.blur(); } });
    ui.reach.addEventListener('input', () => { App.ui.xfReach = +ui.reach.value; App.saveStateSoon(); });
    ui.dens.addEventListener('change', () => X.setDensity(ui.dens.value));
    ui.show.addEventListener('change', () => { App.ui.xfShowMesh = ui.show.checked; App.saveStateSoon(); App.requestRender(); });
    ui.smart.addEventListener('change', () => { App.ui.xfSmart = ui.smart.checked; App.saveStateSoon(); });
    ui.smartL = E('label', { class: 'chk', title: 'The layer becomes a smart layer: the original picture stays with it, so every change can be reset later and scaling down and up again loses nothing' }, ui.smart, 'Keep the original');
    ui.smartL.hidden = !items.some(it => it.L.type === 'raster' && !it.sm);
    ui.mir = E('div', { class: 'xfmodes' }, ...[['', 'Off', 'Each corner moves on its own'], ['lr', '↔', 'Left and right move as mirror images (or hold Shift)'], ['ud', '↕', 'Top and bottom move as mirror images (or hold Alt)'], ['both', '⤡', 'The diagonally opposite corner mirrors it (or hold Shift+Alt)']].map(([v, l, t]) => E('button', { title: t, 'data-v': v, onclick: () => { App.ui.xfMirror = v; App.saveStateSoon(); syncBar(); } }, l)));
    ui.mirL = E('span', { class: 'xfmir' }, 'Mirror', ui.mir);
    ui.angL = E('label', null, 'Angle', ui.ang, '°'); ui.reachL = E('label', null, 'Reach', ui.reach);
    ui.densL = E('label', null, 'Mesh', ui.dens); ui.showL = E('label', { class: 'chk' }, ui.show, 'Show mesh');
    bar = E('div', { class: 'canvasbar xfbar' },
      E('div', { class: 'xfrow' }, ui.modes),
      E('div', { class: 'xfrow' }, btn('ccw', 'Rotate 90° to the left'), btn('cw', 'Rotate 90° to the right'), btn('fh', 'Flip horizontally'), btn('fv', 'Flip vertically'),
        ui.angL, ui.mirL, ui.densL, ui.reachL, ui.showL, ui.smartL, E('span', { class: 'spacer' }), ui.undo, ui.redo, ui.reset,
        E('button', { title: 'Leave the layer as it was (Esc)', onclick: () => X.end(false) }, 'Cancel'),
        E('button', { class: 'primary', title: 'Change the layer (Enter)', onclick: () => X.end(true) }, 'Apply')),
      ui.hint);
    App.placeCanvasBar(bar, { key: 'xform', title: 'Transform', name: items.length > 1 ? `${items.length} layers` : items[0].L.name, close: () => X.end(false, false, true), tip: 'Close and leave everything as it was (Esc)' });
    syncBar();
  }
  function syncAngle() { if (ui.ang && st.mode === 'free' && document.activeElement !== ui.ang) ui.ang.value = deg(); }
  function syncBar() {
    if (!bar || !st) return;
    const m = st.mode;
    for (const b of ui.modes.children) b.classList.toggle('on', b.dataset.m === m);
    ui.angL.hidden = m !== 'free'; ui.mirL.hidden = m !== 'persp'; for (const b of ui.mir.children) b.classList.toggle('on', b.dataset.v === (App.ui.xfMirror || '')); ui.densL.hidden = !isMesh(m); ui.reachL.hidden = m !== 'mesh'; ui.showL.hidden = m !== 'puppet';
    if (isMesh(m)) ui.dens.value = st.m.dens;
    ui.hint.innerHTML = HINT[m];
    ui.undo.disabled = !hist.length; ui.redo.disabled = !redo.length; ui.reset.disabled = !hist.length;
    syncAngle();
  }

  /* ---------- keys, and clicks elsewhere ---------- */
  window.addEventListener('keydown', e => {
    if (!X.on || document.querySelector('dialog[open]')) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !['range', 'checkbox', 'color'].includes(document.activeElement.type);
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { X.end(true); return; }          // Generate: with the transform applied
    if (typing) return;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (e.key === 'Escape') { stop(); X.end(false, false, true); }
    else if (e.key === 'Enter') { stop(); X.end(true); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { stop(); if (st.mode === 'puppet') dropPin(st.sel); }      // never the layer itself
    else if (e.key.startsWith('Arrow') && document.activeElement.type !== 'range') {
      stop(); const n = e.shiftKey ? 10 : 1, dx = e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, dy = e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0;
      push(); st.bent = true;
      if (st.pick && st.pick.length && (isGrid(st.mode) || st.mode === 'mesh')) { movePicked(copy(st), st.pick, o => ({ x: o.x + dx, y: o.y + dy })); syncBar(); touch(); return; }
      if (st.mode === 'free') { st.f.cx += dx; st.f.cy += dy; } else for (const p of st.mode === 'persp' ? st.q : isGrid(st.mode) ? st.g.p : st.pins) { p.x += dx; p.y += dy; }
      if (isMesh(st.mode)) for (let i = 0; i < st.m.dst.length; i += 2) { st.m.dst[i] += dx; st.m.dst[i + 1] += dy; }
      syncBar(); touch();
    } else if (!(e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') stop();                  // the layer being transformed is not hidden
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && (isGrid(st.mode) || st.mode === 'mesh')) { stop(); st.pick = Array.from({ length: isGrid(st.mode) ? st.g.p.length : st.m.dst.length / 2 }, (_, i) => i); App.requestRender(); }
    else if ((e.ctrlKey || e.metaKey) && /^[xcv]$/i.test(e.key)) X.end(true);
  }, true);
  document.addEventListener('pointerdown', e => {
    if (X.on && !e.target.closest('#view, .canvasbar, #viewbar, .splitter, #btnUndo, #btnRedo, #btnFit, #toast, [data-tool=xform], [data-tool=pan]')) X.end(true);
  }, true);

  X.menuItem = function (list) {
    const ls = list.filter(L => L.visible && App.layerBounds(L)), s = ls.length > 1 ? ` (${ls.length})` : '', no = !ls.length;
    const open = m => () => { App.setTool('move'); if (X.start(m, ls)) App.setTool('xform'); };
    return { label: 'Transform' + s, disabled: no, title: 'Rotate, flip, perspective, grid, mesh and puppet pins', sub: [
      { label: 'Rotate 90° right', run: () => App.turnLayers('cw', ls) }, { label: 'Rotate 90° left', run: () => App.turnLayers('ccw', ls) },
      { label: 'Flip horizontally', run: () => App.turnLayers('fh', ls) }, { label: 'Flip vertically', run: () => App.turnLayers('fv', ls) },
      ...MODES.map(([m, l, t]) => ({ label: (m === 'free' ? 'Rotate / resize freely' : l) + '…', title: t, run: open(m) })),
    ] };
  };
  App.initTransform = function () {
    for (const b of $$('[data-turn]')) { b.innerHTML = ICON[b.dataset.turn]; b.addEventListener('click', () => App.turnLayers(b.dataset.turn)); }
    $('#btnXform').addEventListener('click', () => App.setTool('xform'));
  };
})();

/* Smart layers: a raster layer that keeps its original picture and the list of what was done to it (scale, rotation,
   perspective, grid, mesh, puppet). What you see is always made from the original in one go, so scaling down and up
   again loses nothing, and every change can be taken back on its own, in any order.
   L.smart (never changed in place, always replaced - undo steps keep older ones):
     src: canvas with the original, x, y: where it lay (text layers have `text` instead: text.js draws them at any size)
     steps: [{k: 'free' | 'persp', m: matrix} | {k: 'grid2' | 'grid3', b, n, p, pre, post} | {k: 'mesh' | 'puppet', src, dst, tris, pre, post}]
     auto: made by itself when the layer was transformed; painting on it simply makes it a normal layer
     out, ver: the pixels this belongs to. Anything else that changes the pixels ends it. ox, oy: L.x, L.y at that time */
'use strict';
(function () {
  const SM = App.smart = {}, T = (x, y) => [1, 0, x, 0, 1, y, 0, 0, 1];
  let seq = 1;
  SM.of = L => { const s = L && L.smart; return s && L.type === 'raster' && s.out === L.canvas && s.ver === L.ver ? s : null; };
  SM.isText = L => { const s = SM.of(L); return !!(s && s.text); };
  SM.sig = L => { const s = SM.of(L); return s ? s.id + (s.auto ? 'a' : '') : ''; };
  SM.bind = function (L, s) { if (!s) { delete L.smart; return; } L.smart = Object.assign({}, s, { id: seq++, out: L.canvas, ver: L.ver, ox: L.x, oy: L.y }); };
  /* the steps including where the layer was moved to since */
  SM.steps = function (L) { const s = SM.of(L); if (!s) return []; const dx = L.x - s.ox, dy = L.y - s.oy; return dx || dy ? merge([...s.steps, { k: 'free', m: T(dx, dy) }]) : s.steps; };
  /* as it is now, for an undo step or a copy: bind() it to the layer that gets it */
  SM.snap = L => { const s = SM.of(L); return s ? Object.assign({}, s, { steps: SM.steps(L), out: null }) : null; };
  SM.copy = (from, to) => SM.bind(to, SM.snap(from));
  /* a normal layer as a smart one (not bound yet) */
  SM.make = function (L, auto) {
    const b = App.layerBounds(L); if (!b) return null;
    const c = App.makeCanvas(b.w, b.h); c.getContext('2d').drawImage(L.canvas, L.x - b.x, L.y - b.y);
    return { src: c, x: b.x, y: b.y, steps: [], auto: !!auto };
  };
  SM.wanted = L => L.type === 'raster' && (!!SM.of(L) || !!L.mask || App.adjust.areas(L).length > 0 || App.ui.xfSmart !== false);          // (a mask has to follow: always from the original then)

  /* ---------- steps ---------- */
  const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;
  const isId = m => m.every((v, i) => near(v, Warp.ID3[i], i === 2 || i === 5 ? 1e-6 : 1e-9));
  const isMove = m => near(m[0], 1) && near(m[4], 1) && near(m[1], 0) && near(m[3], 0) && near(m[6], 0, 1e-12) && near(m[7], 0, 1e-12);
  function merge(steps) {
    const out = [];
    for (const s of steps) {
      const p = out[out.length - 1];
      if (s.k !== 'free') { out.push(s); continue; }
      if (isId(s.m)) continue;
      if (p && p.k === 'free') { const m = Warp.mul3(s.m, p.m); out.pop(); if (!isId(m)) out.push({ k: 'free', m }); }
      else if (p && isMove(s.m)) { out.pop(); out.push(p.m ? { ...p, m: Warp.mul3(s.m, p.m) } : { ...p, post: Warp.mul3(s.m, p.post || Warp.ID3) }); }     // moving a bent layer is no step of its own
      else out.push(s);
    }
    return out;
  }
  SM.merge = merge;
  const cores = new WeakMap(), states = new WeakMap();
  function core(s) {
    let c = cores.get(s);
    if (!c) { c = s.m ? { H: s.m } : s.p ? Warp.gridMesh(s.b, s.n, s.p, 24) : Warp.smoothOp(Float64Array.from(s.src), Float64Array.from(s.dst), Uint32Array.from(s.tris), true); cores.set(s, c); }
    return c;
  }
  /* all steps as one; q: pixels of the source per document px (text is drawn larger than it is) */
  SM.state = function (steps, q = 1) {
    let m = states.get(steps); if (!m) states.set(steps, m = new Map());
    if (m.has(q)) return m.get(q);
    let st = { H: q === 1 ? Warp.ID3 : [1 / q, 0, 0, 0, 1 / q, 0, 0, 0, 1] };
    for (const s of steps) { if (s.pre) st = Warp.then(st, { H: s.pre }); st = Warp.then(st, core(s)); if (s.post) st = Warp.then(st, { H: s.post }); }
    if (m.size > 3) m.clear();
    m.set(q, st); return st;
  };
  /* scale, angle and skew of a free step */
  SM.parts = function (m) {
    const a = m[0], b = m[3], c = m[1], d = m[4], sx = Math.hypot(a, b) || 1e-9, r = Math.atan2(b, a), k = (a * c + b * d) / sx, sy = (a * d - b * c) / sx, side = sy < 0 && Math.abs(r) > Math.PI / 2 + 1e-9;
    // turn: the angle as one would say it; side: mirrored left to right (else a flip is top to bottom)
    return { sx, sy, r, k, side, turn: side ? r - Math.sign(r) * Math.PI : r, skew: Math.abs(k) > 1e-6 * (Math.abs(sy) + 1) };
  };
  const linear = (r, sx, k, sy) => { const c = Math.cos(r), n = Math.sin(r); return [c * sx, c * k - n * sy, 0, n * sx, n * k + c * sy, 0, 0, 0, 1]; };
  const box = s => s.text ? App.text.box(s.text) : { x: s.x, y: s.y, w: s.src.width, h: s.src.height };
  const mid = b => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  SM.bounds = (s, steps) => Warp.stateBox(SM.state(steps || s.steps), box(s));
  /* the middle stays where it was; whole pixels when nothing is left to resample */
  function centred(s, steps, was) {
    const n = mid(SM.bounds(s, steps)), dx = was.x - n.x, dy = was.y - n.y, plain = steps.every(o => o.k === 'free' && isMove(o.m));
    const out = merge([...steps, { k: 'free', m: T(dx, dy) }]);
    return plain && out.length ? [{ k: 'free', m: T(Math.round(out[0].m[2]), Math.round(out[0].m[5])) }] : out;
  }
  const around = (o, pre, post) => o.m ? { ...o, m: Warp.mul3(Warp.mul3(post, o.m), pre) } : { ...o, pre: Warp.mul3(o.pre || Warp.ID3, pre), post: Warp.mul3(post, o.post || Warp.ID3) };
  /* the steps without number i (part: only 'scale' or 'rot' of it); what came later still fits */
  SM.without = function (s, steps, i, part) {
    const st = steps[i], was = mid(SM.bounds(s, steps)), head = steps.slice(0, i); let tail = steps.slice(i + 1);
    if (st.k === 'free') {
      const p = SM.parts(st.m), m = part === 'scale' ? linear(p.r, 1, 0, p.sy < 0 ? -1 : 1) : part === 'rot' ? linear(p.side ? Math.PI : 0, p.sx, p.k, p.sy) : part === 'flip' ? linear(p.turn, p.sx, p.k, -p.sy) : Warp.ID3;
      const N = Warp.mul3(m, Warp.invert3(st.m)), back = Warp.invert3(N);
      tail = tail.map(o => around(o, back, N));             // the later changes, as seen from the new size and angle
      head.push({ k: 'free', m });
    } else if (tail.some(o => o.k !== 'free')) {              // a later bend was made for the shape as it was: fit the new shape into it
      const a = SM.bounds(s, head), b = SM.bounds(s, steps.slice(0, i + 1)); let C = [b.w / a.w, 0, b.x - a.x * b.w / a.w, 0, b.h / a.h, b.y - a.y * b.h / a.h, 0, 0, 1], done = false;
      tail = tail.map(o => { if (done) return o; if (o.k === 'free') { C = Warp.mul3(Warp.mul3(o.m, C), Warp.invert3(o.m)); return o; } done = true; return around(o, C, Warp.ID3); });
    }
    return centred(s, merge([...head, ...tail]), was);
  };
  /* the text became longer or shorter: bends made for the old size grow with it. a, b: its frame before and now */
  SM.refit = function (steps, a, b) {
    if (steps.every(o => o.k === 'free')) return steps;
    let N = [b.w / a.w, 0, b.x - a.x * b.w / a.w, 0, b.h / a.h, b.y - a.y * b.h / a.h, 0, 0, 1];
    return steps.map(o => {
      const back = Warp.invert3(N);
      if (o.k === 'free') { N = Warp.mul3(Warp.mul3(o.m, N), Warp.invert3(o.m)); return o; }
      return around(o, back, N);
    });
  };
  SM.cleared = (s, steps) => centred(s, [], mid(SM.bounds(s, steps)));

  /* ---------- from the original to the layer ---------- */
  const pixels = (c, x, y) => ({ data: c.getContext('2d').getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height, x, y });
  /* {S: the source for warp.js, q}. need: how many times larger than drawn it will be shown (text only) */
  SM.source = function (s, need = 1) {
    if (!s.text) return { S: pixels(s.src, s.x, s.y), q: 1 };
    const r = App.text.raster(s.text, need); return { S: pixels(r.canvas, r.x, r.y), q: r.q };
  };
  SM.stretch = (st, b) => Warp.zoom(st, b);
  const canvasOf = (r, t) => { const c = App.makeCanvas(t.w, t.h); c.getContext('2d').putImageData(new ImageData(t.data, t.w, t.h), 0, 0); return { canvas: c, x: r.x + t.dx, y: r.y + t.dy }; };
  SM.render = function (s, steps, quick) {               // quick: while typing
    const st = SM.state(steps);
    if (s.text && st.H && Warp.isAffine(st.H)) return App.text.draw(s.text, st.H);         // drawn, not resampled
    if (!s.text && st.H && Warp.isAffine(st.H)) {
      const m = st.H, W = s.src.width, H = s.src.height;
      if (Math.abs(m[1]) + Math.abs(m[3]) < 1e-9 || Math.abs(m[0]) + Math.abs(m[4]) < 1e-9) {     // upright, turned by 90° or flipped
        const b = SM.bounds(s, steps), x = Math.round(b.x), y = Math.round(b.y), w = Math.max(1, Math.round(b.w)), h = Math.max(1, Math.round(b.h));
        if (Math.abs(b.x - x) + Math.abs(b.y - y) + Math.abs(b.w - w) + Math.abs(b.h - h) < 0.02 && w <= App.MAX_LAYER && h <= App.MAX_LAYER) {
          const c = App.makeCanvas(w, h), q = c.getContext('2d'), g = v => Math.abs(v) < 1e-9 ? 0 : v, turn = !g(m[0]);
          const fx = turn ? w / H * Math.sign(m[1]) : w / W * Math.sign(m[0]), fy = turn ? h / W * Math.sign(m[3]) : h / H * Math.sign(m[4]);
          if (near(Math.abs(fx), 1) && near(Math.abs(fy), 1)) q.imageSmoothingEnabled = false; else q.imageSmoothingQuality = 'high';
          if (turn) q.setTransform(0, fy, fx, 0, fx < 0 ? w : 0, fy < 0 ? h : 0); else q.setTransform(fx, 0, 0, fy, fx < 0 ? w : 0, fy < 0 ? h : 0);
          q.drawImage(s.src, 0, 0);
          return { canvas: c, x, y };
        }
      }
    }
    // bent text: letters drawn at least as large as they get anywhere, the result made n times larger and brought down - edges as crisp as drawn ones
    const a = s.text && SM.bounds(s, steps), n = !s.text || quick ? 1 : a.w * a.h < 9e5 ? 4 : a.w * a.h < 2.2e6 ? 3 : a.w * a.h < 6e6 ? 2 : 1;
    const { S, q } = SM.source(s, s.text ? SM.stretch(st, box(s)) * n : 1); let r = Warp.renderState(S, SM.state(steps, q), n, true, null, App.MAX_LAYER);
    if (r && n > 1) r = Warp.shrink(r, n);
    const t = r && Warp.trim(r);
    return t ? canvasOf(r, t) : null;
  };
  /* give a layer new steps / a new text: one undo step. s: what to start from (default: the layer's own) */
  SM.apply = function (L, change, s, noUndo) {
    const from = (s || SM.snap(L)).steps;
    s = Object.assign({}, s || SM.snap(L), change); s.steps = merge(s.steps);
    const r = SM.render(s, s.steps);
    if (!r) { App.toast('That leaves nothing to see, so the layer was not changed.'); return false; }
    if (!noUndo) App.pushUndo(L, L.canvas);
    App.setLayerCanvas(L, r.canvas, r.x, r.y); SM.bind(L, s);
    if (change.steps) App.mask.follow(L, SM.state(from), SM.state(s.steps));
    return true;
  };
  /* one more change to a layer's place, size or angle, for everything outside the Transform tool. false: not a smart layer */
  SM.step = function (L, from, to) {                   // from: rectangle, to: rectangle or its four corners
    if (!SM.wanted(L)) return false;
    const q = Array.isArray(to) ? to : [{ x: to.x, y: to.y }, { x: to.x + to.w, y: to.y }, { x: to.x + to.w, y: to.y + to.h }, { x: to.x, y: to.y + to.h }];
    const s = SM.snap(L) || SM.make(L, true), m = Warp.homography(from, q);
    return !!(s && m && SM.apply(L, { steps: [...s.steps, { k: 'free', m: Warp.norm3(m) }] }, s));
  };

  /* ---------- commands ---------- */
  const finish = () => { App.pristine = false; App.layersChanged(); App.saveStateSoon(); App.requestRender(); };
  SM.convert = function (list) {
    const l = list.filter(L => L.type === 'raster' && !(SM.of(L) && !SM.of(L).auto) && App.layerBounds(L));
    if (!l.length) { App.toast('Nothing to convert: the layer is empty or smart already.'); return; }
    App.pushDocUndo();
    for (const L of l) SM.bind(L, Object.assign(SM.snap(L) || SM.make(L), { auto: false }));
    finish(); App.toast(`${l.length > 1 ? l.length + ' layers are' : `"${l[0].name}" is`} smart now: the original is kept, every transform can be reset.`, 3000);
  };
  SM.rasterize = function (list) {
    const l = list.filter(SM.of); if (!l.length) return;
    if (App.text) App.text.finish();
    App.pushDocUndo(); for (const L of l) if (SM.of(L)) delete L.smart;
    finish(); App.toast(`${l.length > 1 ? l.length + ' layers are' : `"${l[0].name}" is`} normal pixels now. Ctrl+Z brings the ${l.some(SM.isText) ? 'text' : 'original'} back.`, 3000);
  };
  const KINDS = { persp: 'perspective', grid2: 'grid 2 × 2', grid3: 'grid 3 × 3', mesh: 'mesh', puppet: 'puppet' };
  const num = v => String(Math.round(v * 1000) / 10), deg = r => Math.round(r * 1800 / Math.PI) / 10;
  /* what can be reset, for lists and menus: [{i, part, label}] */
  SM.list = function (steps) {
    const out = [];
    steps.forEach((s, i) => {
      if (s.k !== 'free') { out.push({ i, k: s.k, label: KINDS[s.k][0].toUpperCase() + KINDS[s.k].slice(1) }); return; }
      const p = SM.parts(s.m), flip = p.sy < 0, sy = Math.abs(p.sy), scaled = !near(p.sx, 1, 5e-4) || !near(sy, 1, 5e-4);
      if (scaled || p.skew) out.push({ i, part: 'scale', k: 'scale', label: near(p.sx, sy, 2e-3) ? `Scale ${num(p.sx)}%` : `Scale ${num(p.sx)} × ${num(sy)}%` });
      if (!near(p.turn, 0, 1e-6)) out.push({ i, part: 'rot', k: 'rot', label: `Rotation ${deg(p.turn)}°` });
      if (flip) out.push({ i, part: 'flip', k: 'flip', label: p.side ? 'Flipped horizontally' : 'Flipped vertically' });
    });
    return out;
  };
  SM.reset = function (list, k) {                       // k: a kind of SM.list, 'warp' (grid, mesh, puppet) or nothing for everything
    const l = list.filter(SM.of); if (!l.length) return;
    if (App.text) App.text.finish();
    App.undoGroup(() => l.forEach(L => {
      const s = SM.of(L); if (!s) return; let steps = SM.steps(L); const was = steps;
      if (!k) steps = SM.cleared(s, steps);
      else for (let n = 0; n < 40; n++) { const o = SM.list(steps).find(o => o.k === k || k === 'warp' && ['grid2', 'grid3', 'mesh', 'puppet'].includes(o.k)); if (!o) break; steps = SM.without(s, steps, o.i, o.part); }
      if (steps !== was) SM.apply(L, { steps });
    }));
    finish();
  };
  SM.removeStep = (L, o) => { const s = SM.of(L); if (s && SM.apply(L, { steps: SM.without(s, SM.steps(L), o.i, o.part) })) finish(); };

  SM.menuItems = function (list) {
    const ras = list.filter(L => L.type === 'raster'), sm = ras.filter(SM.of), text = sm.filter(SM.isText), plain = ras.filter(L => !SM.of(L) || SM.of(L).auto), n = a => a.length > 1 ? ` (${a.length})` : '';
    if (!ras.length) return [];
    const has = new Map(); for (const L of sm) for (const o of SM.list(SM.steps(L))) has.set(o.k, true);
    const warp = ['grid2', 'grid3', 'mesh', 'puppet'].some(k => has.has(k)), it = (label, k) => ({ label, run: () => SM.reset(sm, k) });
    return [
      text.length === 1 && list.length === 1 ? { label: 'Edit text…', title: 'Text tool (Shift+T); with the Move tool a double-click on the text does the same', run: () => App.text.edit(text[0]) } : null,
      plain.length ? { label: 'Convert to smart layer' + n(plain), title: 'Keeps the original: scaling, rotation, perspective, grid, mesh and puppet can be reset or changed later without losing quality', run: () => SM.convert(plain) } : null,
      sm.length && has.size ? { label: 'Reset transforms' + n(sm), title: 'From the kept original', sub: [it('Everything (original size and shape)'), has.has('scale') ? it('Scale', 'scale') : null, has.has('rot') ? it('Rotation', 'rot') : null, has.has('flip') ? it('Flip', 'flip') : null,
        has.has('persp') ? it('Perspective', 'persp') : null, warp ? it('Grid, mesh and puppet', 'warp') : null] } : null,
      sm.length ? { label: (text.length === sm.length ? 'Rasterize text' : 'Rasterize') + n(sm), title: 'Becomes a normal layer of pixels: you can paint on it, the kept original' + (text.length ? ' / text' : '') + ' is dropped', run: () => SM.rasterize(sm) } : null,
    ];
  };
  /* Layer settings: what was done to it, each with a × */
  SM.props = function (box2, L) {
    const s = SM.of(L), E = App.el; if (!s) return;
    const steps = SM.steps(L), l = SM.list(steps), b = SM.bounds(s, []), wrap = E('div', { class: 'smartbox' });
    box2.append(E('div', { class: 'subhead' }, s.text ? 'Text layer' : 'Smart layer'), wrap);
    if (!s.text) wrap.append(E('div', { class: 'note' }, `Original kept: ${Math.round(b.w)} × ${Math.round(b.h)} px.` + (s.auto ? ' Painting on the layer makes it a normal one.' : '')));
    for (const o of l) wrap.append(E('div', { class: 'smartstep' }, E('span', null, o.label), E('button', { class: 'mini', title: 'Reset this; everything else stays', onclick: () => SM.removeStep(L, o) }, '×')));
    if (!l.length) wrap.append(E('div', { class: 'note' }, 'Not transformed.'));
    wrap.append(E('div', { class: 'btnrow' }, s.text ? E('button', { class: 'primary', onclick: () => App.text.edit(L) }, 'Edit text…') : null,
      l.length ? E('button', { title: 'Original size, angle and shape; the middle stays where it is', onclick: () => SM.reset([L]) }, 'Reset all') : null,
      E('button', { title: 'Becomes a normal layer of pixels', onclick: () => SM.rasterize([L]) }, 'Rasterize')));
  };

  /* ---------- painting on it ---------- */
  /* true: not here (a text or a layer made smart on purpose) */
  SM.guard = function (L) {
    const s = SM.of(L); if (!s || s.auto) return false;
    App.toast(`"${L.name}" is a ${s.text ? 'text' : 'smart'} layer. Right-click it › Rasterize to paint on it, or paint on another layer.`, 4500);
    return true;
  };
  /* before pixels are changed in place: the layer gets a copy to change, the old picture stays with the undo step */
  SM.release = function (L) {
    const s = SM.of(L); if (!s) return false;
    App.setLayerCanvas(L, App.cloneCanvas(L.canvas), L.x, L.y); delete L.smart;
    if (!s.auto) App.toast(`"${L.name}" is normal pixels now. Ctrl+Z brings the ${s.text ? 'text' : 'original'} back.`, 3500);
    return true;
  };
  /* what lost its original through some other change of its pixels */
  SM.prune = function () {
    for (const L of App.layers) if (L.smart && L.type === 'raster' && !SM.of(L)) { const s = L.smart; delete L.smart; if (!s.auto) App.toast(`"${L.name}" is normal pixels now. Ctrl+Z brings the ${s.text ? 'text' : 'original'} back.`, 3500); }
  };

  /* ---------- saving ---------- */
  const r4 = a => Array.from(a, v => Math.round(v * 1e4) / 1e4);
  SM.data = function (L) {                              // src stays a canvas: the caller decides how to write it
    const s = SM.snap(L); if (!s) return null;
    return { v: 1, x: s.x, y: s.y, auto: !!s.auto, text: s.text || undefined, src: s.text ? undefined : s.src, steps: s.steps.map(o => o.tris ? { ...o, src: r4(o.src), dst: r4(o.dst), tris: Array.from(o.tris) } : o) };
  };
  SM.load = async function (L, d) {                     // d.src: a URL
    try {
      if (!d || !Array.isArray(d.steps) || !(d.text || d.src)) return;
      const s = { x: d.x, y: d.y, auto: !!d.auto, steps: d.steps };
      if (d.text) s.text = d.text; else { const im = await App.loadImage(d.src), c = App.makeCanvas(im.naturalWidth, im.naturalHeight); c.getContext('2d').drawImage(im, 0, 0); s.src = c; }
      SM.bind(L, s);
    } catch (e) { /* the layer itself is there: a normal one then */ }
  };
  /* do two pictures show the same (a PSD that came back)? returns how far it was moved, or null */
  SM.same = function (A, B) {
    const a = App.trimBounds(A), b = App.trimBounds(B);
    if (!a || !b || a.w !== b.w || a.h !== b.h) return null;
    const p = A.ctx.getImageData(a.x - A.x, a.y - A.y, a.w, a.h).data, q = B.ctx.getImageData(b.x - B.x, b.y - B.y, b.w, b.h).data; let sum = 0;
    for (let i = 0; i < p.length; i += 4) {
      const u = p[i + 3], v = q[i + 3]; if (Math.abs(u - v) > 6) return null;
      const d = (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) * u / 255; if (d > 60) return null; sum += d;
    }
    return sum / (p.length / 4) < 1.5 ? { x: b.x - a.x, y: b.y - a.y } : null;
  };
  /* after a PSD came in: L keeps what it was, if nothing was painted on it over there */
  SM.fromPsd = function (L, cur, saved) {
    let s = cur && SM.snap(cur), at = s && SM.same(cur, L);
    if (!at && saved && saved.text) {
      s = { x: 0, y: 0, auto: false, text: saved.text, steps: saved.steps || [] };
      const r = SM.render(s, s.steps); at = r && SM.same({ canvas: r.canvas, ctx: r.canvas.getContext('2d'), x: r.x, y: r.y }, L);
    }
    if (at) SM.bind(L, Object.assign({}, s, { steps: merge([...s.steps, { k: 'free', m: T(at.x, at.y) }]) }));
  };
})();

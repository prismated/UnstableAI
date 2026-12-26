/* Layer adjustments: hue / saturation / lightness, vibrance, brightness / contrast, gamma, curves (RGB + per channel), sharpness.
   They never change the layer's pixels. L.adj says what is done to them, and what is seen is made from both, so everything
   can be changed or taken back at any time, also after saving and reopening:
     L.adj (always replaced, never changed in place - undo steps keep older ones):
       id, on: switched on
       list: [{p: the sliders, curves, area}]  applied in this order. area: only there - a small picture of its own like a
             layer mask ({type: 'area', canvas: alpha = how much, x, y, lx, ly, ver}), it goes along with the layer
   AJ.px(L): the layer's pixels with its adjustments (App.mask.px puts the layer mask on top of that).
   A layer mask is adjusted the old way: a preview (App.adj) that Apply writes into the mask. The controls sit in the window
   at the bottom of the canvas (layerbar.js). */
'use strict';
(function () {
  const DEF = { hue: 0, sat: 0, light: 0, vib: 0, bright: 0, contrast: 0, gamma: 1, sharp: 0, soft: 0 };
  const SLIDERS = [
    ['hue', 'Hue', -180, 180, 1, v => v + '°'],
    ['sat', 'Saturation', -100, 100, 1], ['light', 'Lightness', -100, 100, 1], ['vib', 'Vibrance', -100, 100, 1],
    ['bright', 'Brightness', -100, 100, 1], ['contrast', 'Contrast', -100, 100, 1],
    ['gamma', 'Gamma', 0.1, 3, 0.01, v => (+v).toFixed(2)], ['sharp', 'Sharpness', 0, 100, 1],
  ];
  // a layer mask is grey: only what changes light and dark, and a feather
  const isMask = L => L.type === 'mask', MASK_SLIDERS = [...SLIDERS.filter(s => ['light', 'bright', 'contrast', 'gamma', 'sharp'].includes(s[0])), ['soft', 'Feather', 0, 200, 1, v => v + ' px']];
  const work = (M, a, side) => App.mask.adjusted(M, a, side);
  const CHANNELS = [['rgb', 'RGB'], ['r', 'R'], ['g', 'G'], ['b', 'B']];
  const CHAN_COLOR = { rgb: '#e8e8e8', r: '#ff6b6b', g: '#6bdc6b', b: '#6ba8ff' };
  const PREVIEW_MAX = 1280;          // longest side while a slider is being dragged
  const ident = () => [[0, 0], [255, 255]];
  App.adj = null;                    // a layer mask being adjusted: { id, p, curves, chan, preview, srcCanvas, srcVer }
  const AJ = App.adjust = {};
  let seq = 1;
  const freshCurves = () => ({ rgb: ident(), r: ident(), g: ident(), b: ident() });

  function stateFor(L) {
    if (!App.adj || App.adj.id !== L.id)
      App.adj = { id: L.id, p: Object.assign({}, DEF), curves: freshCurves(), chan: 'rgb', preview: null };
    return App.adj;
  }
  const curveIdentity = pts => pts.length === 2 && pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 255 && pts[1][1] === 255;
  const isIdentity = a => Object.keys(DEF).every(k => a.p[k] === DEF[k]) && Object.values(a.curves).every(curveIdentity);

  /* Monotone cubic (Fritsch–Carlson) curve through the points -> 256-entry lookup table. */
  function curveLUT(pts) {
    const lut = new Uint8ClampedArray(256);
    const P = pts.slice().sort((a, b) => a[0] - b[0]), n = P.length;
    if (curveIdentity(P)) { for (let i = 0; i < 256; i++) lut[i] = i; return lut; }
    const xs = P.map(p => p[0]), ys = P.map(p => p[1]), d = [], m = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]));
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    for (let x = 0, i = 0; x < 256; x++) {
      let v;
      if (x <= xs[0]) v = ys[0];
      else if (x >= xs[n - 1]) v = ys[n - 1];
      else {
        while (x > xs[i + 1]) i++;
        const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
        v = (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
      }
      lut[x] = v;
    }
    return lut;
  }

  function hue2rgb(p, q, t) {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  /* Apply the adjustment to a canvas; maxSide > 0 works on a smaller copy (fast preview). */
  App.applyAdjust = function (src, a, maxSide, dens = 1) {              // dens: src is that much smaller than the layer
    const k = maxSide ? Math.min(1, maxSide / Math.max(src.width, src.height)) : 1;
    const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
    const c = App.makeCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(src, 0, 0, w, h);
    const img = x.getImageData(0, 0, w, h), d = img.data, p = a.p;
    // 1) brightness, contrast, gamma
    const lutA = new Uint8ClampedArray(256);
    const cf = p.contrast >= 0 ? 1 / Math.max(0.01, 1 - p.contrast / 100 * 0.99) : 1 + p.contrast / 100;
    for (let i = 0; i < 256; i++) {
      let v = i / 255 + p.bright / 200;
      v = (v - 0.5) * cf + 0.5;
      v = Math.pow(Math.max(0, Math.min(1, v)), 1 / p.gamma);
      lutA[i] = v * 255 + 0.5;
    }
    // 3) curves: master, then per channel
    const cm = curveLUT(a.curves.rgb), cr = curveLUT(a.curves.r), cg = curveLUT(a.curves.g), cb = curveLUT(a.curves.b);
    const lr = new Uint8ClampedArray(256), lg = new Uint8ClampedArray(256), lb = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) { lr[i] = cr[cm[i]]; lg[i] = cg[cm[i]]; lb[i] = cb[cm[i]]; }
    // 2) hue, saturation, lightness, vibrance
    const doHsl = p.hue || p.sat || p.light || p.vib;
    const hs = p.hue / 360, sk = p.sat / 100, lk = p.light / 100, vk = p.vib / 100;
    for (let i = 0; i < d.length; i += 4) {
      if (!d[i + 3]) continue;
      let r = lutA[d[i]], g = lutA[d[i + 1]], b = lutA[d[i + 2]];
      if (doHsl) {
        r /= 255; g /= 255; b /= 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, dd = mx - mn;
        let hh = 0, s = 0;
        if (dd > 1e-6) {
          s = l > 0.5 ? dd / (2 - mx - mn) : dd / (mx + mn);
          hh = (mx === r ? (g - b) / dd + (g < b ? 6 : 0) : mx === g ? (b - r) / dd + 2 : (r - g) / dd + 4) / 6;
        }
        hh += hs; hh -= Math.floor(hh);
        if (vk) s = Math.max(0, Math.min(1, s * (1 + vk * (1 - s) * 1.5)));   // boosts dull colours most
        if (sk) s = Math.max(0, Math.min(1, s * (1 + sk)));
        const L2 = lk > 0 ? l + (1 - l) * lk : l * (1 + lk);
        if (s === 0) { r = g = b = L2; }
        else {
          const q = L2 < 0.5 ? L2 * (1 + s) : L2 + s - L2 * s, pp = 2 * L2 - q;
          r = hue2rgb(pp, q, hh + 1 / 3); g = hue2rgb(pp, q, hh); b = hue2rgb(pp, q, hh - 1 / 3);
        }
        r = Math.round(r * 255); g = Math.round(g * 255); b = Math.round(b * 255);
        r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; b = b < 0 ? 0 : b > 255 ? 255 : b;
      }
      d[i] = lr[r]; d[i + 1] = lg[g]; d[i + 2] = lb[b];
    }
    // 4) sharpness: unsharp mask with a 3x3 gaussian
    if (p.sharp > 0) {
      const amt = p.sharp / 50 * Math.min(1, k * dens), s0 = new Uint8ClampedArray(d);
      for (let y = 0; y < h; y++) {
        const ym = (y > 0 ? y - 1 : 0) * w, yc = y * w, yp = (y < h - 1 ? y + 1 : y) * w;
        for (let xx = 0; xx < w; xx++) {
          const i = (yc + xx) * 4;
          if (!s0[i + 3]) continue;
          const xm = xx > 0 ? xx - 1 : 0, xp = xx < w - 1 ? xx + 1 : xx;
          for (let ch = 0; ch < 3; ch++) {
            const blur = (s0[(ym + xm) * 4 + ch] + 2 * s0[(ym + xx) * 4 + ch] + s0[(ym + xp) * 4 + ch]
              + 2 * s0[(yc + xm) * 4 + ch] + 4 * s0[i + ch] + 2 * s0[(yc + xp) * 4 + ch]
              + s0[(yp + xm) * 4 + ch] + 2 * s0[(yp + xx) * 4 + ch] + s0[(yp + xp) * 4 + ch]) / 16;
            d[i + ch] = s0[i + ch] + amt * (s0[i + ch] - blur);
          }
        }
      }
    }
    x.putImageData(img, 0, 0);
    return c;
  };

  /* ---------- what a layer carries ---------- */
  const active = L => { const A = L && L.type === 'raster' && L.adj; return A && A.on ? A.list.filter(e => !isIdentity(e)) : []; };
  AJ.has = L => active(L).length > 0;                 // it looks different from its own pixels
  AJ.any = L => !!(L && L.type === 'raster' && L.adj && L.adj.list.some(e => !isIdentity(e)));
  AJ.areas = L => (L && L.type === 'raster' && L.adj ? L.adj.list : []).map(e => e.area).filter(Boolean);
  const pos = (L, M) => App.mask.posOf(L, M);
  AJ.sig = L => { if (!L || !L.adj || L.type !== 'raster') return ''; const A = L.adj; return [A.id, A.on ? 1 : 0, ...A.list.map(e => { if (!e.area) return 0; const p = pos(L, e.area); return [e.area.ver, p.x - L.x, p.y - L.y].join(); })].join(':'); };
  AJ.settle = L => AJ.areas(L).forEach(M => App.mask.settle(L, M));
  AJ.pinned = L => AJ.areas(L).forEach(M => { M.lx = L.x; M.ly = L.y; });
  AJ.follow = (L, a, b) => AJ.areas(L).forEach(M => App.mask.followOne(L, M, a, b));
  /* as it is now, for an undo step or a copy: bind() it to the layer that gets it */
  AJ.snap = L => (L && L.adj ? { on: L.adj.on, list: L.adj.list.map(e => ({ p: e.p, curves: e.curves, area: e.area ? { canvas: e.area.canvas, ...pos(L, e.area), low: e.area.low } : null })) } : null);
  const areaOf = (L, a) => ({ id: 'a' + seq++, type: 'area', link: true, canvas: a.canvas, ctx: a.canvas.getContext('2d'), x: a.x, y: a.y, low: a.low || null, ver: seq++, lx: L.x, ly: L.y });
  AJ.bind = function (L, s) {
    if (!s || !s.list.length) { delete L.adj; delete L._ax; return; }
    L.adj = { id: seq++, on: s.on !== false, list: s.list.map(e => ({ p: e.p, curves: e.curves, area: e.area ? areaOf(L, e.area) : null })) };
  };
  AJ.copy = (from, to) => AJ.bind(to, AJ.snap(from));

  /* ---------- the layer as it looks ---------- */
  const mk = (w, h) => App.makeCanvas(w, h);
  function mix(before, after, area) {                  // after where the area is, before elsewhere
    const w = before.width, h = before.height, m = mk(w, h); area(m.getContext('2d'));
    const c = App.cloneCanvas(before), x = c.getContext('2d'), a = App.cloneCanvas(after), ax = a.getContext('2d');
    x.globalCompositeOperation = 'destination-out'; x.drawImage(m, 0, 0); ax.globalCompositeOperation = 'destination-in'; ax.drawImage(m, 0, 0);
    x.globalCompositeOperation = 'lighter'; x.drawImage(a, 0, 0); return c;
  }
  AJ.mix = mix;
  /* img: a picture of the layer, kx, ky times its size, from ox, oy on (layer pixels) */
  function run(L, img, kx, ky, ox, oy) {
    let c = img;
    for (const e of active(L)) {
      const n = App.applyAdjust(c, e, 0, Math.min(1, kx)); if (!e.area) { c = n; continue; }
      const M = e.area, p = pos(L, M);
      c = mix(c, n, x => { x.imageSmoothingQuality = 'high'; x.drawImage(M.canvas, (p.x - L.x - ox) * kx, (p.y - L.y - oy) * ky, M.canvas.width * kx, M.canvas.height * ky); });
    }
    return c;
  }
  const keyOf = L => [L.ver, L._pv || 0, AJ.sig(L)].join('|');
  AJ.px = function (L) {
    if (!AJ.has(L)) return L.canvas;
    const key = keyOf(L), c = L._ax, W = L.canvas.width, H = L.canvas.height;
    if (c && c.of === L.canvas && c.key === key) return c.out;
    // a brush stroke: only what it touched is made again
    if (c && c.of === L.canvas && c.dirty && c.ver === L.ver && c.sig === AJ.sig(L)) {
      const d = c.dirty, n = active(L).length + 1, x0 = Math.max(0, Math.floor(d.x0) - n), y0 = Math.max(0, Math.floor(d.y0) - n), x1 = Math.min(W, Math.ceil(d.x1) + n), y1 = Math.min(H, Math.ceil(d.y1) + n);
      c.dirty = null; c.key = key; c.rev++;
      if (x1 > x0 && y1 > y0) {
        const X0 = Math.max(0, x0 - n), Y0 = Math.max(0, y0 - n), X1 = Math.min(W, x1 + n), Y1 = Math.min(H, y1 + n), q = mk(X1 - X0, Y1 - Y0); q.getContext('2d').drawImage(L.canvas, -X0, -Y0);
        const o = run(L, q, 1, 1, X0, Y0), x = c.out.getContext('2d'); x.clearRect(x0, y0, x1 - x0, y1 - y0); x.drawImage(o, x0 - X0, y0 - Y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
      }
      return c.out;
    }
    L._ax = { key, ver: L.ver, sig: AJ.sig(L), of: L.canvas, out: run(L, L.canvas, 1, 1, 0, 0), dirty: null, rev: 0 };
    return L._ax.out;
  };
  /* canvas.js while a stroke is painted: what it covers (layer pixels); done: the layer counts as changed, the picture made for it is still right */
  AJ.dirty = function (L, x0, y0, x1, y1) { const c = L._ax; if (!c) return; const d = c.dirty; c.dirty = d ? { x0: Math.min(d.x0, x0), y0: Math.min(d.y0, y0), x1: Math.max(d.x1, x1), y1: Math.max(d.y1, y1) } : { x0, y0, x1, y1 }; };
  AJ.touched = function (L) { const c = L._ax, ok = c && AJ.has(L) && (AJ.px(L), L._ax === c) && c.of === L.canvas; App.touch(L); if (ok) { c.ver = L.ver; c.key = keyOf(L); } };
  /* on a preview of the layer (maybe smaller): the background filter, the Transform tool does it itself */
  AJ.over = (L, img) => (AJ.has(L) ? run(L, img, img.width / L.canvas.width, img.height / L.canvas.height, 0, 0) : img);
  /* while a slider is dragged: from a smaller copy */
  let small = null; AJ.live = null; AJ.raw = null;       // raw: "Before" is held down
  AJ.quick = function (L) {
    if (!AJ.has(L)) return L.canvas;
    if (!small || small.of !== L.canvas || small.ver !== L.ver) { const k = Math.min(1, PREVIEW_MAX / Math.max(L.canvas.width, L.canvas.height)), c = mk(Math.max(1, Math.round(L.canvas.width * k)), Math.max(1, Math.round(L.canvas.height * k))), x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(L.canvas, 0, 0, c.width, c.height); small = { of: L.canvas, ver: L.ver, c }; }
    const sig = AJ.sig(L); if (small.sig !== sig || small.id !== L.id) { small.out = AJ.over(L, small.c); small.sig = sig; small.id = L.id; }
    return small.out;
  };

  /* ---------- changing them ---------- */
  let gesture = null;                                  // one undo step per slider that was dragged
  function put(L, list, what, on) {
    if (!what || gesture !== L.id + what) { App.pushLayerState(App.mask.entry(L)); gesture = what ? L.id + what : null; }
    AJ.settle(L);
    if (!list.length) { delete L.adj; delete L._ax; } else L.adj = { id: seq++, on: on == null ? !L.adj || L.adj.on : on, list };
    App.requestRender();
  }
  const finish = () => { gesture = null; App.saveStateSoon(); App.layersChanged(); };
  AJ.toggle = L => { if (!L.adj) return; put(L, L.adj.list, null, !L.adj.on); finish(); };
  AJ.clear = L => { if (!L.adj) return; put(L, [], null); finish(); };
  /* for good: the adjusted pixels are the layer's own from now on (no undo step of its own) */
  AJ.bake = function (L) { if (!AJ.has(L)) { AJ.bind(L, null); return; } const c = App.cloneCanvas(AJ.px(L)); AJ.bind(L, null); App.setLayerCanvas(L, c, L.x, L.y); };
  AJ.permanent = L => { if (!AJ.any(L)) return; App.pushUndo(L, L.canvas); AJ.bake(L); delete L.smart; finish(); App.toast('The adjustments are part of the pixels now. Ctrl+Z brings the original back.', 3000); };
  let told = false;
  AJ.tell = L => { if (told || !AJ.has(L)) return; told = true; App.toast(`"${L.name}" has adjustments: what you paint on it goes through them too.`, 4500); };

  /* ---------- saving ---------- */
  const urls = new WeakMap(), url = c => { let u = urls.get(c); if (!u) urls.set(c, u = c.toDataURL('image/png')); return u; };       // (an area is never painted on, only replaced)
  AJ.data = L => { const s = AJ.snap(L); return s && { v: 1, on: s.on, list: s.list.map(e => ({ p: e.p, curves: e.curves, area: e.area ? { x: e.area.x, y: e.area.y, png: url(e.area.canvas) } : undefined })) }; };
  AJ.load = async function (L, d) {
    try {
      const list = [];
      for (const e of d.list || []) {
        let area = null;
        if (e.area) { const im = await App.loadImage(e.area.png), c = mk(im.naturalWidth, im.naturalHeight); c.getContext('2d').drawImage(im, 0, 0); urls.set(c, e.area.png); area = { canvas: c, x: e.area.x, y: e.area.y }; }
        list.push({ p: Object.assign({}, DEF, e.p), curves: Object.assign(freshCurves(), e.curves), area });
      }
      AJ.bind(L, { on: d.on, list });
    } catch (e) { /* the layer is there without them */ }
  };
  /* a PSD came back: if the layer still looks the way it did, it gets its own pixels and its adjustments back */
  AJ.fromPsd = function (L, cur) {
    if (!AJ.has(cur)) return;
    const c = AJ.px(cur), at = App.smart.same({ canvas: c, ctx: c.getContext('2d'), x: cur.x, y: cur.y }, L); if (!at) return;
    const s = AJ.snap(cur), mask = App.mask.snap(L); for (const e of s.list) if (e.area) { e.area.x += at.x; e.area.y += at.y; }
    App.setLayerCanvas(L, App.cloneCanvas(cur.canvas), cur.x + at.x, cur.y + at.y); App.mask.bind(L, mask); AJ.bind(L, s);
  };

  /* ---------- a layer mask: preview, then Apply ---------- */
  /* a feather needs room round the mask to fade out in */
  function room(M, a) { const L = App.mask.owner(M), b = L && App.layerBounds(L), r = 16 + a.p.soft * 2; if (b) App.ensureRect(M, b.x - r, b.y - r, b.x + b.w + r, b.y + b.h + r); }
  let pending = null;
  function schedule(M, a, full) {
    pending = { M, a, full: full || (pending && pending.full) };
    requestAnimationFrame(() => {
      if (!pending) return;
      const { M: P, a: pa, full: f } = pending;
      pending = null;
      if (App.adj !== pa) return;
      pa.preview = isIdentity(pa) ? null : (pa.p.soft && room(P, pa), App.selection.limit(P, P.canvas, work(P, pa, f ? 0 : PREVIEW_MAX)));
      pa.srcCanvas = P.canvas; pa.srcVer = P.ver;
      App.requestRender();
    });
  }
  function apply(M) {
    const a = App.adj;
    if (!a || a.id !== M.id || isIdentity(a)) return;
    if (a.p.soft) room(M, a);
    const res = App.selection.limit(M, M.canvas, work(M, a, 0));
    App.pushUndo(M);
    M.ctx.save(); M.ctx.globalCompositeOperation = 'copy'; M.ctx.drawImage(res, 0, 0); M.ctx.restore();
    App.adj = null; App.touch(M);
    App.layersChanged();
    App.toast('Applied to the mask (Ctrl+Z to undo).', 2500);
  }
  /* the selection changed */
  App.adjSelection = function () {
    const L = App.adj && (App.layers.find(l => l.mask && l.mask.id === App.adj.id) || {}).mask; if (L && !isIdentity(App.adj)) schedule(L, App.adj, true);
    if (App.layerBar) App.layerBar.sync();
  };

  /* ---------- curves editor ---------- */
  function curvesEditor(a, chanOn, changed) {
    const cv = App.el('canvas', { class: 'curves', width: 256, height: 256, title: 'Click to add a point · drag to move · double-click or right-click to remove' });
    const x = cv.getContext('2d');
    function draw() {
      x.clearRect(0, 0, 256, 256);
      x.strokeStyle = 'rgba(255,255,255,.08)'; x.lineWidth = 1;
      for (let i = 64; i < 256; i += 64) { x.beginPath(); x.moveTo(i + .5, 0); x.lineTo(i + .5, 256); x.moveTo(0, i + .5); x.lineTo(256, i + .5); x.stroke(); }
      x.strokeStyle = 'rgba(255,255,255,.18)'; x.beginPath(); x.moveTo(0, 256); x.lineTo(256, 0); x.stroke();
      for (const [ch] of CHANNELS) {          // other channels faintly
        if (ch === a.chan || curveIdentity(a.curves[ch])) continue;
        drawCurve(a.curves[ch], CHAN_COLOR[ch], 0.35);
      }
      drawCurve(a.curves[a.chan], CHAN_COLOR[a.chan], 1);
      x.fillStyle = CHAN_COLOR[a.chan];
      for (const [px, py] of a.curves[a.chan]) { x.beginPath(); x.arc(px, 255 - py, 4.5, 0, 6.2832); x.fill(); }
    }
    function drawCurve(pts, color, alpha) {
      const lut = curveLUT(pts);
      x.globalAlpha = alpha; x.strokeStyle = color; x.lineWidth = 1.6;
      x.beginPath(); for (let i = 0; i < 256; i++) i ? x.lineTo(i, 255 - lut[i]) : x.moveTo(i, 255 - lut[i]); x.stroke();
      x.globalAlpha = 1;
    }
    const pos = e => { const r = cv.getBoundingClientRect(); return [App.clamp((e.clientX - r.left) / r.width * 255, 0, 255), App.clamp(255 - (e.clientY - r.top) / r.height * 255, 0, 255)]; };
    const nearest = p => {
      const pts = a.curves[a.chan];
      let best = -1, bd = 12;
      pts.forEach((q, i) => { const dd = Math.hypot(q[0] - p[0], q[1] - p[1]); if (dd < bd) { bd = dd; best = i; } });
      return best;
    };
    let dragIdx = -1;
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      cv.setPointerCapture(e.pointerId);
      const p = pos(e), pts = a.curves[a.chan];
      dragIdx = nearest(p);
      if (dragIdx < 0) {
        pts.push([Math.round(p[0]), Math.round(p[1])]);
        pts.sort((u, v) => u[0] - v[0]);
        dragIdx = pts.findIndex(q => q[0] === Math.round(p[0]) && q[1] === Math.round(p[1]));
      }
      draw(); changed('curve', false);
    });
    cv.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      const p = pos(e), pts = a.curves[a.chan], last = pts.length - 1;
      const lo = dragIdx === 0 ? 0 : pts[dragIdx - 1][0] + 1, hi = dragIdx === last ? 255 : pts[dragIdx + 1][0] - 1;
      pts[dragIdx] = [Math.round(App.clamp(p[0], lo, hi)), Math.round(p[1])];
      draw(); changed('curve', false);
    });
    cv.addEventListener('pointerup', () => { if (dragIdx >= 0) { dragIdx = -1; changed('curve', true); } });
    const remove = e => {
      e.preventDefault();
      const i = nearest(pos(e)), pts = a.curves[a.chan];
      if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); draw(); changed('curve', true); }
    };
    cv.addEventListener('dblclick', remove);
    cv.addEventListener('contextmenu', remove);
    const chans = App.el('div', { class: 'chanrow' });
    for (const [ch, label] of chanOn ? CHANNELS : []) {
      const b = App.el('button', { class: ch === a.chan ? 'on' : '', onclick: () => { a.chan = ch; AJ.chan = ch; $$('button', chans).forEach(z => z.classList.toggle('on', z === b)); draw(); } }, label);
      chans.append(b);
    }
    draw();
    return [chans, cv];
  }

  /* ---------- the controls, in the window at the bottom ---------- */
  let cur = null;                                      // {id: layer, i: which of its adjustments; list.length: a new one, sel: for the selection}
  function current(L) {
    const list = L.adj ? L.adj.list : [], whole = list.findIndex(e => !e.area);
    if (cur && cur.id === L.id && cur.i < list.length && !cur.sel) return cur;
    if (cur && cur.id === L.id && cur.sel && App.sel) return Object.assign(cur, { i: list.length });
    return cur = App.sel && !(cur && cur.id === L.id && cur.stay) ? { id: L.id, i: list.length, sel: true } : { id: L.id, i: whole >= 0 ? whole : list.length, stay: cur && cur.id === L.id && cur.stay };
  }
  AJ.start = () => { cur = null; };
  AJ.uiKey = L => { const T = App.mask.editing(L) ? L.mask : L; if (T !== L) return 'm' + T.id + ':' + T.ver + ':' + (App.sel ? 1 : 0) + (App.adj && App.adj.id === T.id ? 1 : 0); return [L.id, L.adj ? L.adj.id : 0, App.sel ? 1 : 0].join(); };
  AJ.controls = function (E, L) {                      // E: App.el; fills the window
    const T = App.mask.editing(L) ? L.mask : L, mask = T !== L, A = L.adj, out = [];
    let a, changed, foot;
    if (mask) {
      a = stateFor(T); changed = (k, end) => schedule(T, a, end);
      foot = [E('button', { title: 'Back to the mask as it was', onclick: () => { App.adj = null; App.requestRender(); App.layerBar.sync(true); } }, 'Reset'), E('button', { class: 'primary', title: 'Change the mask (Ctrl+Z takes it back)', onclick: () => apply(T) }, 'Apply to the mask')];
    } else {
      const c = current(L), list = A ? A.list : [], e = list[c.i];
      a = { p: Object.assign({}, DEF, e && e.p), curves: JSON.parse(JSON.stringify(e ? e.curves : freshCurves())), chan: AJ.chan || 'rgb' };
      changed = (k, end) => {
        AJ.live = end ? null : L.id;
        const now = L.adj ? L.adj.list.slice() : [], old = now[c.i]; let area = old ? old.area : null;
        if (!old && c.sel) { const r = App.selection.area(); if (r) area = areaOf(L, { canvas: App.cloneCanvas(App.selection.picture()), x: r.x, y: r.y }); }
        now[c.i] = { p: Object.assign({}, a.p), curves: JSON.parse(JSON.stringify(a.curves)), area };
        if (!old) { c.i = now.length - 1; c.sel = false; }
        put(L, now, c.i + k, true);
        App.layerBar.mine();                           // our own change: the controls stay as they are
        if (end) finish();
      };
      const go = n => { cur = Object.assign({ id: L.id }, n); App.layerBar.sync(true); }, chip = (t, title, on, f, dim) => E('button', { class: (on ? 'on' : '') + (dim ? ' dim' : ''), title, onclick: f }, t);
      let n = 0; const chips = list.map((q, i) => chip(q.area ? `Selection ${++n}` : 'Whole layer', q.area ? 'These only act where the selection was' : 'These act on the whole layer', i === c.i, () => go({ i, stay: true })));
      if (!list.some(q => !q.area)) chips.unshift(chip('Whole layer', 'Adjust the whole layer', c.i === list.length && !c.sel, () => go({ i: list.length, stay: true }), true));
      if (App.sel) chips.push(chip('+ Selection', 'Adjust only what is selected now', !!c.sel, () => go({ i: list.length, sel: true }), true));
      if (chips.length > 1) out.push(E('div', { class: 'xfmodes adjsets' }, ...chips));
      const before = E('button', { disabled: !AJ.any(L), title: 'Hold: the layer without its adjustments' }, 'Before');
      before.addEventListener('pointerdown', ev => { before.setPointerCapture(ev.pointerId); AJ.raw = L.id; App.requestRender(); });
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) before.addEventListener(t, () => { AJ.raw = null; App.requestRender(); });
      foot = [before, E('button', { disabled: !A, title: 'Shows and uses the layer with or without them; they are kept', onclick: () => AJ.toggle(L) }, A && !A.on ? 'Switch on' : 'Switch off'),
        E('button', { disabled: !e, title: 'Takes these adjustments away', onclick: () => { const l = L.adj.list.filter((_, i) => i !== c.i); cur = null; put(L, l, null); finish(); } }, 'Reset'),
        list.length > 1 ? E('button', { title: 'The original layer', onclick: () => { cur = null; AJ.clear(L); } }, 'Reset all') : null,
        E('button', { disabled: !AJ.any(L), title: 'Writes them into the pixels; the original is only in the undo steps then', onclick: () => { cur = null; AJ.permanent(L); } }, 'Make permanent')].filter(Boolean);
      foot.enable = () => { for (const b of foot) b.disabled = false; };
      const inner = changed; changed = (k, end) => { inner(k, end); foot.enable(); };
    }
    const grid = E('div', { class: 'adjgrid' + (mask ? ' ofmask' : '') });
    for (const [key, label, min, max, step, fmt] of mask ? MASK_SLIDERS : SLIDERS) {
      const show = v => fmt ? fmt(v) : String(v), o = E('output', null, show(a.p[key])), inp = E('input', { type: 'range', min, max, step, value: a.p[key], title: 'Double-click to reset' });
      inp.addEventListener('input', () => { a.p[key] = +inp.value; o.textContent = show(a.p[key]); changed(key, false); });
      inp.addEventListener('change', () => changed(key, true));
      inp.addEventListener('dblclick', () => { a.p[key] = DEF[key]; inp.value = DEF[key]; o.textContent = show(DEF[key]); changed(key, true); });
      grid.append(E('label', null, label, inp, o));
    }
    out.push(E('div', { class: 'adjbody' }, grid, E('div', { class: 'adjcurve' }, ...curvesEditor(a, !mask, changed))));
    return { title: mask ? 'Mask adjustments' : 'Adjustments', body: out, foot,
      hint: mask ? 'Black = hidden, white = visible. The layer itself is not touched.' : 'The original layer is kept: change or reset these whenever you like.' + (A && !A.on ? ' Switched off now.' : '') };
  };
})();

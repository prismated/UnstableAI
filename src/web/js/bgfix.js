/* Experimental filter (Canvas › Layer settings): "Clean flat background".
   Fixes purple / green blotches in smooth, dark, near-grey backgrounds of generated pictures. Those are real
   pixels: ±1–2 level errors per channel (VAE colour noise locked in by 8-bit rounding without dithering).
   1. find the background: dark (brightness < limit) and flat (local std. dev. over 15 px < flatness);
      opening, then eroded by the edge margin to stay off hair / outlines; feathered 3 px
   2. masked (normalized) heavy blur of the background only, so the subject's colours don't bleed in
   3. one hue: keep only the brightness of that estimate x the background's median colour
      (or: keep slow colour gradients - the blurred colour itself)
   4. grey-only grain, so 8-bit rounding cannot form coloured patches again
   5. blend through the feathered mask.
   Blurs and morphology are box filters (3 boxes ≈ Gaussian), in a worker; preview until Apply. */
'use strict';
(function () {
  const DEF = { bright: 55, flat: 2, margin: 4, sigma: 40, grain: 0.6, hue: 'single', inBox: false, view: 'result' };
  App.bgfix = null;            // { id, p, preview, srcCanvas, srcVer, busy, stats, err, open }

  /* ---------- the algorithm (runs in a worker) ---------- */
  function workerMain() {
    // running-sum box blur with clamped edges, along x (dir 0) or y (dir 1)
    function box1(src, dst, W, H, r, dir) {
      const n = 2 * r + 1, inv = 1 / n;
      if (dir === 0) {
        for (let y = 0; y < H; y++) {
          const o = y * W; let s = 0;
          for (let k = -r; k <= r; k++) s += src[o + Math.min(W - 1, Math.max(0, k))];
          for (let x = 0; x < W; x++) {
            dst[o + x] = s * inv;
            s += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
          }
        }
      } else {
        for (let x = 0; x < W; x++) {
          let s = 0;
          for (let k = -r; k <= r; k++) s += src[Math.min(H - 1, Math.max(0, k)) * W + x];
          for (let y = 0; y < H; y++) {
            dst[y * W + x] = s * inv;
            s += src[Math.min(H - 1, y + r + 1) * W + x] - src[Math.max(0, y - r) * W + x];
          }
        }
      }
    }
    function boxBlur(a, W, H, r) {          // in place, square window (2r+1)²
      if (r < 1) return a;
      const t = new Float32Array(a.length);
      box1(a, t, W, H, r, 0); box1(t, a, W, H, r, 1);
      return a;
    }
    function gauss(a, W, H, sigma) {        // three boxes ≈ Gaussian
      if (sigma < 0.5) return a;
      const wIdeal = Math.sqrt(12 * sigma * sigma / 3 + 1);
      let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
      const wu = wl + 2, m = Math.round((12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4));
      for (let i = 0; i < 3; i++) boxBlur(a, W, H, ((i < m ? wl : wu) - 1) / 2);
      return a;
    }
    function erode(m, W, H, r) {            // square erosion: every pixel of the window set
      if (r < 1) return m;
      const f = Float32Array.from(m); boxBlur(f, W, H, r);
      for (let i = 0; i < m.length; i++) m[i] = f[i] > 0.9999 ? 1 : 0;
      return m;
    }
    function dilate(m, W, H, r) {
      if (r < 1) return m;
      const f = Float32Array.from(m); boxBlur(f, W, H, r);
      for (let i = 0; i < m.length; i++) m[i] = f[i] > 1e-4 ? 1 : 0;
      return m;
    }
    function median(hist, n) {
      let c = 0; for (let v = 0; v < 256; v++) { c += hist[v]; if (c * 2 >= n) return v; } return 255;
    }
    self.onmessage = e => {
      const { W, H, px, p, box, seq } = e.data, N = W * H, t0 = performance.now();
      const valid = new Uint8Array(N);
      const [bx0, by0, bx1, by1] = box || [0, 0, W, H];
      for (let y = Math.max(0, by0); y < Math.min(H, by1); y++)
        for (let x = Math.max(0, bx0); x < Math.min(W, bx1); x++) { const i = y * W + x; valid[i] = px[i * 4 + 3] > 250 ? 1 : 0; }
      // 1. dark + flat
      const Y = new Float32Array(N), Y2 = new Float32Array(N);
      for (let i = 0; i < N; i++) { const v = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]; Y[i] = v; Y2[i] = v * v; }
      const Yr = Float32Array.from(Y);
      boxBlur(Y, W, H, 7); boxBlur(Y2, W, H, 7);
      let flat = new Uint8Array(N);
      for (let i = 0; i < N; i++) flat[i] = valid[i] && Math.sqrt(Math.max(0, Y2[i] - Y[i] * Y[i])) < p.flat && Yr[i] < p.bright ? 1 : 0;
      erode(flat, W, H, 3); dilate(flat, W, H, 3);                   // opening: drop specks
      erode(flat, W, H, Math.round(p.margin));                       // stay off hair / outlines
      for (let i = 0; i < N; i++) flat[i] &= valid[i];
      let n = 0; for (let i = 0; i < N; i++) n += flat[i];
      if (n < 64) { self.postMessage({ seq, err: 'No flat background found – raise the Darkness limit (lighter background) or Flatness.' }); return; }
      const w = new Float32Array(N); for (let i = 0; i < N; i++) w[i] = flat[i];
      gauss(w, W, H, 3);                                             // feathered edge
      for (let i = 0; i < N; i++) if (!valid[i]) w[i] = 0;
      // 2. masked heavy blur
      const den = new Float32Array(N); for (let i = 0; i < N; i++) den[i] = flat[i];
      gauss(den, W, H, p.sigma);
      const sm = [0, 1, 2].map(c => {
        const a = new Float32Array(N);
        for (let i = 0; i < N; i++) a[i] = flat[i] ? px[i * 4 + c] : 0;
        gauss(a, W, H, p.sigma);
        for (let i = 0; i < N; i++) a[i] = a[i] / (den[i] + 1e-6);
        return a;
      });
      // 3. one hue (median colour of the background) on the smooth brightness
      const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
      for (let i = 0; i < N; i++) if (flat[i]) { hist[0][px[i * 4]]++; hist[1][px[i * 4 + 1]]++; hist[2][px[i * 4 + 2]]++; }
      const med = hist.map(h => median(h, n)), mm = (med[0] + med[1] + med[2]) / 3 || 1, hue = med.map(v => v / mm);
      // 4. grey-only grain (seeded: the same result every time) and 5. blend
      let s = 0x9e3779b9 >>> 0;
      const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return (s + 0.5) / 4294967296; };
      const out = new Uint8ClampedArray(px), mask = new Uint8ClampedArray(N);
      let cleaned = 0;
      for (let i = 0; i < N; i++) {
        const wi = w[i]; mask[i] = Math.round(wi * 255);
        if (wi <= 0.002) continue;
        cleaned += wi;
        const g = p.grain > 0 ? Math.sqrt(-2 * Math.log(rnd())) * Math.cos(6.283185307 * rnd()) * p.grain : 0;
        let r = sm[0][i], gg = sm[1][i], b = sm[2][i];
        if (p.hue === 'single') { const l = (r + gg + b) / 3; r = l * hue[0]; gg = l * hue[1]; b = l * hue[2]; }
        const o = i * 4;
        out[o] = Math.round(px[o] * (1 - wi) + (r + g) * wi);
        out[o + 1] = Math.round(px[o + 1] * (1 - wi) + (gg + g) * wi);
        out[o + 2] = Math.round(px[o + 2] * (1 - wi) + (b + g) * wi);
      }
      const nv = valid.reduce((a, v) => a + v, 0) || 1;
      self.postMessage({ seq, out, mask, stats: { pct: cleaned / nv * 100, med, ms: Math.round(performance.now() - t0) } }, [out.buffer, mask.buffer]);
    };
  }
  let worker = null, seq = 0;
  function getWorker() {
    if (!worker) worker = new Worker(URL.createObjectURL(new Blob([`(${workerMain.toString()})()`], { type: 'text/javascript' })));
    return worker;
  }

  /* ---------- contrast check: histogram equalization per channel (the report's verification) ---------- */
  function equalize(id) {
    const d = id.data, n = d.length / 4;
    for (let c = 0; c < 3; c++) {
      const h = new Uint32Array(256); let cnt = 0;
      for (let i = 0; i < n; i++) if (d[i * 4 + 3]) { h[d[i * 4 + c]]++; cnt++; }
      let lo = 0; while (lo < 255 && !h[lo]) lo++;
      const lut = new Uint8ClampedArray(256); let acc = 0; const first = h[lo];
      for (let v = 0; v < 256; v++) { acc += h[v]; lut[v] = cnt > first ? Math.round((acc - first) / (cnt - first) * 255) : v; }
      for (let i = 0; i < n; i++) d[i * 4 + c] = lut[d[i * 4 + c]];
    }
    return id;
  }

  function stateFor(L) {
    if (!App.bgfix || App.bgfix.id !== L.id) App.bgfix = { id: L.id, p: Object.assign({}, DEF, App.bgfixLast || {}), preview: null, open: App.bgfix ? App.bgfix.open : false };
    return App.bgfix;
  }
  /* the canvas shows this instead of the layer while the panel is open */
  App.bgfixImage = function (L) {
    const s = App.bgfix;
    return s && s.id === L.id && s.open && s.shown && s.srcCanvas === L.canvas && s.srcVer === L.ver ? s.shown : null;
  };

  let timer = 0;
  function schedule(L, s) { clearTimeout(timer); timer = setTimeout(() => compute(L, s), 220); }
  function compute(L, s) {
    if (App.bgfix !== s || !s.open) return;
    const W = L.canvas.width, H = L.canvas.height;
    if (!W || !H) return;
    const src = L.ctx.getImageData(0, 0, W, H);
    let box = null;
    if (s.p.inBox) { const b = App.bbox; box = [Math.round(b.x - L.x), Math.round(b.y - L.y), Math.round(b.x - L.x + b.w), Math.round(b.y - L.y + b.h)]; }
    const my = ++seq;
    s.busy = true; s.err = null; status(s);
    const wk = getWorker();
    wk.onmessage = e => {
      const r = e.data; if (r.seq !== seq || App.bgfix !== s) return;
      s.busy = false;
      if (r.err) { s.err = r.err; s.result = null; s.mask = null; }
      else { s.result = new ImageData(new Uint8ClampedArray(r.out), W, H); if (App.sel) s.result = inside(L, src, s.result); s.mask = r.mask; s.stats = r.stats; s.orig = src; }
      s.srcCanvas = L.canvas; s.srcVer = L.ver; s.W = W; s.H = H;
      show(s); status(s);
    };
    wk.postMessage({ W, H, px: src.data, p: s.p, box, seq: my });
  }
  /* with a selection: cleaned only inside it */
  function inside(L, before, after) {
    const c = d => { const k = App.makeCanvas(d.width, d.height); k.getContext('2d').putImageData(d, 0, 0); return k; };
    return App.selection.limit(L, c(before), c(after)).getContext('2d').getImageData(0, 0, after.width, after.height);
  }
  App.bgfixSelection = () => { const s = App.bgfix, L = s && s.open && App.layers.find(l => l.id === s.id); if (L) schedule(L, s); };
  /* what the canvas shows: the result, the mask over the picture, or a contrast stretch */
  function show(s) {
    if (!s.result && s.p.view !== 'check0') { s.shown = null; App.requestRender(); return; }
    const W = s.W, H = s.H, c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    let id;
    if (s.p.view === 'mask') {
      id = new ImageData(new Uint8ClampedArray(s.orig.data), W, H);
      const d = id.data;
      for (let i = 0; i < W * H; i++) {           // cleaned area tinted, the rest dimmed
        const m = s.mask[i] / 255, o = i * 4;
        d[o] = d[o] * (1 - m * 0.55) + 40 * m * 0.55 + (1 - m) * 0; d[o + 1] = d[o + 1] * (1 - m * 0.55) + 200 * m * 0.55; d[o + 2] = d[o + 2] * (1 - m * 0.55) + 255 * m * 0.55;
        if (m < 0.01) { d[o] *= 0.55; d[o + 1] *= 0.55; d[o + 2] *= 0.55; }
      }
    } else if (s.p.view === 'check') id = equalize(new ImageData(new Uint8ClampedArray(s.result.data), W, H));
    else if (s.p.view === 'check0') id = equalize(new ImageData(new Uint8ClampedArray((s.orig || App.bgfixSrc(s)).data), W, H));
    else id = s.result;
    x.putImageData(id, 0, 0);
    s.shown = c; App.requestRender();
  }
  App.bgfixSrc = s => { const L = App.layers.find(l => l.id === s.id); return L.ctx.getImageData(0, 0, L.canvas.width, L.canvas.height); };
  function status(s) {
    const e = document.getElementById('bgfixStatus'); if (!e) return;
    e.classList.toggle('warn', !!s.err);
    e.textContent = s.busy ? 'Working…' : s.err ? s.err
      : s.stats ? `Cleans ${s.stats.pct.toFixed(0)}% of the layer · background RGB ${s.stats.med.join(' / ')} · ${s.stats.ms} ms` : '';
    const ap = document.getElementById('bgfixApply'); if (ap) ap.disabled = s.busy || !s.result;
  }

  function apply(L) {
    const s = App.bgfix;
    if (!s || s.id !== L.id || !s.result || s.srcVer !== L.ver) return;
    App.pushUndo(L);
    L.ctx.putImageData(s.result, 0, 0);
    App.bgfixLast = Object.assign({}, s.p, { view: 'result' });
    App.bgfix = { id: L.id, p: Object.assign({}, s.p, { view: 'result' }), preview: null, open: false };
    App.renderLayerProps(); App.requestRender();
    App.toast('Background cleaned (Ctrl+Z to undo).', 2500);
  }

  App.renderBgfix = function (box, L) {
    const s = stateFor(L);
    const det = App.el('details', { class: 'bgfix' });
    det.open = !!s.open;
    det.append(App.el('summary', null, 'Clean flat background ', App.el('span', { class: 'muted exp' }, 'experimental')));
    det.addEventListener('toggle', () => {
      s.open = det.open;
      if (det.open) compute(L, s); else { s.shown = null; App.requestRender(); }
    });
    det.append(App.el('div', { class: 'note' }, 'Removes purple / green blotches and streaks from smooth, dark backgrounds of generated pictures (tiny colour errors made permanent by 8-bit rounding). The subject stays untouched. Check with "Contrast check".'));
    const SL = [
      ['bright', 'Darkness limit', 5, 255, 1, v => v, 'Only pixels darker than this count as background (raise it for a lighter background)'],
      ['flat', 'Flatness', 0.5, 8, 0.1, v => (+v).toFixed(1), 'How smooth the background must be (local std. dev. in levels). Raise it if blotches survive on a steep gradient.'],
      ['margin', 'Edge margin', 0, 16, 1, v => v + ' px', 'Distance kept from the subject. Raise it if a coloured rim remains next to it.'],
      ['sigma', 'Smoothing', 5, 150, 1, v => v + ' px', 'Blur radius of the rebuilt background. Raise it if large blotches remain; lower keeps more of the vignette.'],
      ['grain', 'Grain', 0, 3, 0.1, v => (+v).toFixed(1), 'Grey-only noise in levels, so 8-bit rounding cannot form coloured patches again. Raise it if banding shows.'],
    ];
    for (const [k, label, min, max, step, fmt, tip] of SL) {
      const o = App.el('output', null, fmt(s.p[k]));
      const inp = App.el('input', { type: 'range', min, max, step, value: s.p[k], title: tip + ' – double-click to reset' });
      inp.addEventListener('input', () => { s.p[k] = +inp.value; o.textContent = fmt(s.p[k]); schedule(L, s); });
      inp.addEventListener('dblclick', () => { s.p[k] = DEF[k]; inp.value = DEF[k]; o.textContent = fmt(DEF[k]); schedule(L, s); });
      det.append(App.el('label', { title: tip }, label, inp, o));
    }
    const hue = App.el('select', null, App.el('option', { value: 'single' }, 'One colour (removes every tint swing)'), App.el('option', { value: 'gradient' }, 'Keep slow colour gradients'));
    hue.value = s.p.hue;
    hue.addEventListener('change', () => { s.p.hue = hue.value; schedule(L, s); });
    det.append(App.el('label', { title: 'One colour: the whole background gets its median tint (as in the report). Keep gradients: for backgrounds that change colour on purpose; blotches smaller than Smoothing still go.' }, 'Colour', hue));
    const inBox = App.el('input', { type: 'checkbox' }); inBox.checked = !!s.p.inBox;
    inBox.addEventListener('change', () => { s.p.inBox = inBox.checked; schedule(L, s); });
    det.append(App.el('label', { class: 'chk', title: 'Clean only the part of the layer inside the bounding box' }, inBox, ' Only inside the bounding box'));
    const view = App.el('select', null,
      App.el('option', { value: 'result' }, 'Result'),
      App.el('option', { value: 'mask' }, 'Cleaned area (blue)'),
      App.el('option', { value: 'check' }, 'Contrast check – result'),
      App.el('option', { value: 'check0' }, 'Contrast check – original'));
    view.value = s.p.view;
    view.addEventListener('change', () => { s.p.view = view.value; show(s); });
    det.append(App.el('label', { title: 'Contrast check = histogram equalization, which makes 1-level colour errors obvious: after cleaning the background should show only even grey grain' }, 'Show', view));
    det.append(App.el('div', { class: 'note', id: 'bgfixStatus' }));
    det.append(App.el('div', { class: 'btnrow' },
      App.el('button', { class: 'primary', id: 'bgfixApply', title: 'Bake the cleaned background into the layer', onclick: () => apply(L) }, 'Apply'),
      App.el('button', { title: 'Default settings', onclick: () => { s.p = Object.assign({}, DEF); App.bgfixLast = null; App.renderLayerProps(); if (s.open) compute(L, s); } }, 'Defaults')));
    box.append(det);
    status(s);
    if (s.open && (!s.result || s.srcVer !== L.ver)) schedule(L, s);
  };
  /* Edit menu: open the filter for the active raster layer */
  App.openBgfix = function () {
    const L = App.active();
    if (!L || L.type !== 'raster') { App.toast('Select a raster layer first.'); return; }
    const s = stateFor(L); s.open = true;
    App.renderLayerProps();
    const d = document.querySelector('#layerProps details.bgfix'); if (d) d.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    compute(L, s);
  };
})();

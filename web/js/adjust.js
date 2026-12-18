/* Raster layer adjustments with live preview: hue / saturation / lightness, vibrance,
   brightness / contrast, gamma, curves (RGB + per channel) and sharpness.
   The preview is drawn instead of the layer until Apply bakes it into the pixels. */
'use strict';
(function () {
  const DEF = { hue: 0, sat: 0, light: 0, vib: 0, bright: 0, contrast: 0, gamma: 1, sharp: 0 };
  const SLIDERS = [
    ['hue', 'Hue', -180, 180, 1, v => v + '°'],
    ['sat', 'Saturation', -100, 100, 1], ['light', 'Lightness', -100, 100, 1], ['vib', 'Vibrance', -100, 100, 1],
    ['bright', 'Brightness', -100, 100, 1], ['contrast', 'Contrast', -100, 100, 1],
    ['gamma', 'Gamma', 0.1, 3, 0.01, v => (+v).toFixed(2)], ['sharp', 'Sharpness', 0, 100, 1],
  ];
  const CHANNELS = [['rgb', 'RGB'], ['r', 'R'], ['g', 'G'], ['b', 'B']];
  const CHAN_COLOR = { rgb: '#e8e8e8', r: '#ff6b6b', g: '#6bdc6b', b: '#6ba8ff' };
  const PREVIEW_MAX = 1280;          // longest side while a slider is being dragged
  const ident = () => [[0, 0], [255, 255]];
  App.adj = null;                    // { id, p, curves, chan, preview, srcCanvas, srcVer }

  function stateFor(L) {
    if (!App.adj || App.adj.id !== L.id)
      App.adj = { id: L.id, p: Object.assign({}, DEF), curves: { rgb: ident(), r: ident(), g: ident(), b: ident() }, chan: 'rgb', preview: null };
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
  App.applyAdjust = function (src, a, maxSide) {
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
      const amt = p.sharp / 50 * (k < 1 ? k : 1), s0 = new Uint8ClampedArray(d);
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

  /* ---------- preview scheduling ---------- */
  let pending = null;
  function schedule(L, a, full) {
    pending = { L, a, full: full || (pending && pending.full) };
    requestAnimationFrame(() => {
      if (!pending) return;
      const { L: PL, a: pa, full: f } = pending;
      pending = null;
      if (App.adj !== pa) return;
      pa.preview = isIdentity(pa) ? null : App.applyAdjust(PL.canvas, pa, f ? 0 : PREVIEW_MAX);
      pa.srcCanvas = PL.canvas; pa.srcVer = PL.ver;
      App.requestRender();
    });
  }

  function apply(L) {
    const a = App.adj;
    if (!a || a.id !== L.id || isIdentity(a)) return;
    const res = App.applyAdjust(L.canvas, a, 0);
    App.pushUndo(L);
    L.ctx.save(); L.ctx.globalCompositeOperation = 'copy'; L.ctx.drawImage(res, 0, 0); L.ctx.restore();
    App.adj = null;
    App.renderLayerProps(); App.requestRender();
    App.toast('Adjustments applied (Ctrl+Z to undo).', 2500);
  }

  /* ---------- curves editor ---------- */
  function curvesEditor(L, a) {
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
      draw(); schedule(L, a, false);
    });
    cv.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      const p = pos(e), pts = a.curves[a.chan], last = pts.length - 1;
      const lo = dragIdx === 0 ? 0 : pts[dragIdx - 1][0] + 1, hi = dragIdx === last ? 255 : pts[dragIdx + 1][0] - 1;
      pts[dragIdx] = [Math.round(App.clamp(p[0], lo, hi)), Math.round(p[1])];
      draw(); schedule(L, a, false);
    });
    cv.addEventListener('pointerup', () => { if (dragIdx >= 0) { dragIdx = -1; schedule(L, a, true); } });
    const remove = e => {
      e.preventDefault();
      const i = nearest(pos(e)), pts = a.curves[a.chan];
      if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); draw(); schedule(L, a, true); }
    };
    cv.addEventListener('dblclick', remove);
    cv.addEventListener('contextmenu', remove);
    const chans = App.el('div', { class: 'chanrow' });
    for (const [ch, label] of CHANNELS) {
      const b = App.el('button', { class: ch === a.chan ? 'on' : '', onclick: () => { a.chan = ch; $$('button', chans).forEach(z => z.classList.toggle('on', z === b)); draw(); } }, label);
      chans.append(b);
    }
    draw();
    return [chans, cv];
  }

  /* ---------- panel ---------- */
  App.renderAdjust = function (box, L) {
    const a = stateFor(L);
    const wrap = App.el('div', { class: 'adjust' });
    wrap.append(App.el('div', { class: 'subhead' }, App.el('span', null, 'Adjustments'),
      App.el('span', { class: 'muted', style: 'font-weight:400;font-size:11.5px' }, 'live preview')));
    for (const [key, label, min, max, step, fmt] of SLIDERS) {
      const show = v => fmt ? fmt(v) : String(v);
      const o = App.el('output', null, show(a.p[key]));
      const inp = App.el('input', { type: 'range', min, max, step, value: a.p[key], title: 'Double-click to reset' });
      inp.addEventListener('input', () => { a.p[key] = +inp.value; o.textContent = show(a.p[key]); schedule(L, a, false); });
      inp.addEventListener('change', () => schedule(L, a, true));
      inp.addEventListener('dblclick', () => { a.p[key] = DEF[key]; inp.value = DEF[key]; o.textContent = show(DEF[key]); schedule(L, a, true); });
      wrap.append(App.el('label', null, label, inp, o));
    }
    wrap.append(App.el('div', { class: 'subhead' }, 'Curves'), ...curvesEditor(L, a));
    wrap.append(App.el('div', { class: 'btnrow' },
      App.el('button', { class: 'primary', title: 'Bake the adjustments into the layer', onclick: () => apply(L) }, 'Apply'),
      App.el('button', { title: 'Back to the original layer', onclick: () => { App.adj = null; App.renderLayerProps(); App.requestRender(); } }, 'Reset')),
      App.el('div', { class: 'note' }, 'Generation and export use the layer as it is until you press Apply.'));
    box.append(wrap);
  };
})();

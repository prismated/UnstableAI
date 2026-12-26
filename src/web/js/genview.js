/* Generate tab: the viewport the results are shown in. It looks and moves like the canvas (wheel zooms at the
   pointer, dragging pans, 0 / 1 / + / -) but only shows: no box, no layers, no tools.
   App.genView.show(src | loaded Image, w, h): w, h = the picture's real size (a live preview is smaller than it). */
'use strict';
(function () {
  const $ = s => document.querySelector(s), MIN = 0.02, MAX = 32;
  const views = {};                 // tab id -> {fit, dw: width on screen in device px, cx, cy: the point of the picture (0..1) in the middle}
  let cv, x, cur = null, want = null, checker = null, raf = 0, drag = null;
  const G = App.genView = {};
  const V = () => views[App.tabId] = views[App.tabId] || { fit: true, dw: 1, cx: 0.5, cy: 0.5 };
  const draw = () => { if (!raf) raf = requestAnimationFrame(render); };
  const active = () => App.mode() === 'generate' && cv && cv.clientWidth > 0;

  G.show = function (src, w, h) {
    if (!src) { want = null; put(null); return; }
    if (typeof src !== 'string') { want = src; put({ img: src, w: w || src.naturalWidth, h: h || src.naturalHeight }); return; }
    if (want === src && (!cur || cur.src === src && cur.tab === App.tabId)) return;                // shown already, or on its way
    want = src;
    const img = new Image();                                                     // the last picture stays until this one is ready
    img.onload = () => { if (want === src) put({ img, src, w: img.naturalWidth, h: img.naturalHeight }); };
    img.onerror = () => { if (want === src) { put(null); $('#galPaneNote').textContent = 'This picture can\'t be shown: its file is missing.'; } };
    img.src = src;
  };
  function put(p) {
    const v = V();
    // the same shape as before (another seed, the preview becoming the result): the view stays, so details can be compared
    if (p && v.ar && Math.abs(v.ar / (p.w / p.h) - 1) > 0.02) v.fit = true;
    if (p) v.ar = p.w / p.h;
    cur = p && Object.assign(p, { tab: App.tabId }); $('#galPaneNote').textContent = ''; draw();
  }

  function size() {
    const r = cv.getBoundingClientRect(), k = window.devicePixelRatio || 1, w = Math.max(1, Math.round(r.width * k)), h = Math.max(1, Math.round(r.height * k));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    return { r, k };
  }
  function place() {
    const v = V(), pad = 24 * (window.devicePixelRatio || 1);
    if (v.fit) { v.dw = cur.w * App.clamp(Math.min((cv.width - pad) / cur.w, (cv.height - pad) / cur.h), MIN, MAX); v.cx = v.cy = 0.5; }
    const s = v.dw / cur.w;
    return { v, s, X: cv.width / 2 - v.cx * v.dw, Y: cv.height / 2 - v.cy * cur.h * s };
  }
  function tiles() {
    const c = document.createElement('canvas'), q = c.getContext('2d'), st = getComputedStyle(document.documentElement), col = (n, d) => st.getPropertyValue(n).trim() || d; c.width = c.height = 32;
    q.fillStyle = col('--checker1', '#353535'); q.fillRect(0, 0, 32, 32); q.fillStyle = col('--checker2', '#323232'); q.fillRect(0, 0, 16, 16); q.fillRect(16, 16, 16, 16);
    return x.createPattern(c, 'repeat');
  }
  function render() {
    raf = 0;
    if (!active()) return;
    const { k } = size(), p = cur && cur.tab === App.tabId ? place() : null;
    const ox = p ? p.X / k : 0, oy = p ? p.Y / k : 0, m = v => ((v % 32) + 32) % 32;
    checker = checker || tiles();
    x.setTransform(k, 0, 0, k, m(ox) * k, m(oy) * k); x.fillStyle = checker; x.fillRect(-32, -32, cv.width / k + 64, cv.height / k + 64);
    x.setTransform(1, 0, 0, 1, 0, 0);
    if (p) {
      x.imageSmoothingEnabled = p.v.dw / cur.img.naturalWidth < 2 || cur.img.naturalWidth < cur.w; x.imageSmoothingQuality = 'high';
      const at = p.s === 1 ? Math.round : a => a;               // 100 %: exactly pixel on pixel
      x.drawImage(cur.img, at(p.X), at(p.Y), p.v.dw, cur.h * p.s);
    }
    const s = p ? p.s : 1;
    $('#galZoomText').textContent = p ? (s < 0.1 ? (s * 100).toFixed(1) : Math.round(s * 100)) + '%' : '';
    if (document.activeElement !== $('#galZoom') || !drag) $('#galZoom').value = toSlider(s);
    $('#galFit').classList.toggle('on', !!p && p.v.fit);
    for (const b of document.querySelectorAll('#galZoomBar button, #galZoomBar input')) b.disabled = !p;
    cv.style.cursor = !p ? '' : drag ? 'grabbing' : 'grab';
  }
  const L0 = Math.log(MIN), L1 = Math.log(MAX), toSlider = s => Math.round((Math.log(s) - L0) / (L1 - L0) * 1000), fromSlider = v => Math.exp(L0 + (L1 - L0) * v / 1000);

  /* s: device pixels per picture pixel; (cx, cy): what stays where it is, in client pixels (default: the middle) */
  G.zoomTo = function (s, cx, cy) {
    if (!cur || !active()) return;
    const { r, k } = size(), p = place(), v = p.v, px = cx == null ? cv.width / 2 : (cx - r.left) * k, py = cy == null ? cv.height / 2 : (cy - r.top) * k;
    const u = (px - p.X) / v.dw, w = (py - p.Y) / (cur.h * p.s);
    s = App.clamp(s, MIN, MAX); v.fit = false; v.dw = cur.w * s;
    v.cx = u - (px - cv.width / 2) / v.dw; v.cy = w - (py - cv.height / 2) / (cur.h * s);
    hold(v, s); draw();
  };
  const hold = (v, s) => {                             // a piece of the picture always stays in view
    const mx = (cv.width / 2 - 40) / v.dw, my = (cv.height / 2 - 40) / (cur.h * s);
    v.cx = App.clamp(v.cx, -mx, 1 + mx); v.cy = App.clamp(v.cy, -my, 1 + my);
  };
  const by = f => cur && G.zoomTo(place().s * f);
  G.fit = () => { V().fit = true; draw(); };
  G.state = () => cur && active() ? Object.assign({ w: cur.w, h: cur.h, pic: cur.src || 'live', fit: V().fit }, (({ s, X, Y }) => ({ s, X, Y }))(place())) : null;

  App.initGenView = function (menu) {
    cv = $('#galView'); x = cv.getContext('2d');
    new ResizeObserver(draw).observe(cv);
    window.addEventListener('resize', draw);
    const themed = App.themeChanged; App.themeChanged = () => { themed && themed(); checker = null; draw(); };
    cv.addEventListener('wheel', e => { e.preventDefault(); if (cur) G.zoomTo(place().s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.006 : 0.0015)), e.clientX, e.clientY); }, { passive: false });
    cv.addEventListener('pointerdown', e => {
      if (!cur || e.button > 2) return;
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();       // so 0, 1, + and - work
      e.preventDefault(); cv.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, far: false, b: e.button }; draw();
    });
    cv.addEventListener('pointermove', e => {
      if (!drag || !cur) return;
      if (!drag.far && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return;
      const { k } = size(), p = place(), v = p.v; drag.far = true; v.fit = false;
      v.cx -= (e.clientX - drag.x) * k / v.dw; v.cy -= (e.clientY - drag.y) * k / (cur.h * p.s); drag.x = e.clientX; drag.y = e.clientY; hold(v, p.s); draw();
    });
    const end = () => { if (drag) { drag = null; draw(); } };
    cv.addEventListener('pointerup', e => { const tap = drag && !drag.far && drag.b === 2; end(); if (tap) menu(e.clientX, e.clientY); });      // right button: drag moves, click opens the menu
    cv.addEventListener('pointercancel', end); cv.addEventListener('lostpointercapture', end);
    cv.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
    cv.addEventListener('dblclick', e => { if (V().fit) G.zoomTo(1, e.clientX, e.clientY); else G.fit(); });
    $('#galZoom').addEventListener('input', e => G.zoomTo(fromSlider(+e.target.value)));
    $('#galZoomIn').addEventListener('click', () => by(1.25)); $('#galZoomOut').addEventListener('click', () => by(1 / 1.25));
    $('#gal100').addEventListener('click', () => G.zoomTo(1)); $('#galFit').addEventListener('click', G.fit);
    window.addEventListener('keydown', e => {
      const a = document.activeElement;
      if (!active() || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]') || a && (/^(TEXTAREA|SELECT)$/.test(a.tagName) || a.tagName === 'INPUT' && !/^(range|checkbox|radio)$/.test(a.type))) return;
      if (e.key === '0') G.fit(); else if (e.key === '1') G.zoomTo(1); else if (e.key === '+' || e.key === '=') by(1.25); else if (e.key === '-') by(1 / 1.25); else return;
      e.preventDefault();
    });
  };
})();

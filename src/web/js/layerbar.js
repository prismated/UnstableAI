/* The floating window (first over the bottom of the canvas) with the settings of the current layer: Adjustments for a raster layer (or its
   mask), ControlNet for a control layer. Opened with the button at the right end of the layer's row; it follows the current
   layer until it is closed.
   First: what all these windows share (Select, Transform, Text, mask offset too) - they lie on top of the whole app, not in the
   canvas, so they can stand anywhere, also over the side panels; a title to drag them by (double-click: back over the canvas) and a × that closes them and drops what is not finished. */
'use strict';
(function () {
  const BASE = 52, stage = () => document.querySelector('#stage'), spots = () => App.ui.barPos = App.ui.barPos || {};
  /* the title bar. o: {key: whose place is remembered, title, name, extra: buttons, close, tip: what × does} */
  App.barHead = function (bar, o) {
    const E = App.el, head = E('div', { class: 'lbhead', title: 'Drag to move · double-click: back over the canvas' }, E('b', null, o.title), o.name ? E('span', { class: 'lbname' }, o.name) : null, E('span', { class: 'spacer' }), ...(o.extra || []),
      E('button', { class: 'lbclose', title: o.tip || 'Close', onclick: o.close }, '×'));
    bar.dataset.bar = o.key; bar.classList.add('headed'); bar.prepend(head);
    head.addEventListener('pointerdown', e => {
      if (e.button || e.target.closest('button')) return;
      e.preventDefault();
      const z = App.Z(), sx = e.clientX, sy = e.clientY, l0 = bar.offsetLeft, t0 = bar.offsetTop; let on = false;
      head.setPointerCapture(e.pointerId);
      const move = m => { if (!on && Math.hypot(m.clientX - sx, m.clientY - sy) < 4) return; on = true; spots()[o.key] = { l: l0 + (m.clientX - sx) / z, t: t0 + (m.clientY - sy) / z }; spots()[o.key] = place(bar); };
      const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up); if (on) App.saveStateSoon(); };
      head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
    });
    head.addEventListener('dblclick', e => { if (e.target.closest('button')) return; delete spots()[o.key]; App.placeBars(); App.saveStateSoon(); });
    bar.addEventListener('pointerdown', () => { for (const b of all()) b.style.zIndex = b === bar ? 44 : 43; }, true);       // the one in use on top
    return bar;
  };
  const all = () => [...document.querySelectorAll('body > .canvasbar.headed')], placed = b => { const p = spots()[b.dataset.bar]; return p && p.l != null ? p : null; };
  App.showBar = function (bar) { document.body.append(bar); App.placeBars(); };
  /* CSS px of the window. Moved by hand: where it was put, always completely visible below the tabs. Else over the bottom of the
     canvas, `below` px from its lower edge */
  function place(bar, below) {
    const z = App.Z(), q = stage().getBoundingClientRect(), tb = document.querySelector('#tabbar'), W = innerWidth / z, H = innerHeight / z, w = bar.offsetWidth, h = bar.offsetHeight, p = placed(bar), top = tb && tb.offsetHeight ? tb.getBoundingClientRect().bottom / z + 2 : 4;
    const l = Math.round(App.clamp(p ? p.l : (q.left + q.width / 2) / z - w / 2, 4, Math.max(4, W - w - 4))), t = Math.round(App.clamp(p ? p.t : q.bottom / z - below - h, top, Math.max(top, H - h - 4)));
    if (bar.style.left !== l + 'px') bar.style.left = l + 'px'; if (bar.style.top !== t + 'px') bar.style.top = t + 'px';
    return { l, t };
  }
  App.placeBars = function () {
    const bars = all().sort((a, b) => a.classList.contains('layerbar') - b.classList.contains('layerbar')), sg = document.querySelector('#staging'); if (!bars.length || !stage()) return;
    let y = sg && !sg.hidden && sg.offsetHeight ? sg.offsetHeight + 54 : BASE;
    for (const b of bars) { if (!b.offsetHeight) continue; place(b, y); if (!placed(b)) y += b.offsetHeight + 8; }
  };
  setInterval(App.placeBars, 300); window.addEventListener('resize', () => App.placeBars());
})();
(function () {
  const LB = App.layerBar = { on: false };
  let bar = null, key = null, held = false, again = false;
  const kindOf = L => (L && L.type === 'raster' ? 'adjust' : L && L.type === 'control' ? 'control' : null);
  const keyOf = L => { const k = kindOf(L); return k + ':' + L.name + ':' + (k === 'adjust' ? App.adjust.uiKey(L) : App.controlKey(L)); };
  LB.open = function (L) {
    if (!kindOf(L)) return;
    if (App.activeId !== L.id) App.selectLayer(L, {});
    if (!LB.on || kindOf(L) !== LB.kind) App.adjust.start();
    LB.on = true; LB.sync(true);
  };
  LB.toggle = L => { if (LB.on && App.activeId === L.id && bar) LB.close(); else LB.open(L); };
  LB.close = function () { LB.on = false; key = null; if (bar) { bar.remove(); bar = null; } App.adjust.live = App.adjust.raw = null; if (App.adj) { App.adj = null; App.requestRender(); } };
  /* our own change: what is shown fits it already */
  LB.mine = () => { const L = App.active(); if (L) key = keyOf(L); };
  /* called whenever layers, the selection or a preprocessed map changed */
  LB.sync = function (force) {
    if (!LB.on) return;
    const L = App.active(), k = kindOf(L);
    if (!k || App.mode() !== 'canvas') { LB.close(); return; }
    if (held && !force) { again = true; return; }                       // a slider is being dragged
    const n = keyOf(L); if (!force && bar && n === key) return;
    LB.kind = k; draw(L, k); key = keyOf(L);
  };
  function draw(L, k) {
    const E = App.el, c = k === 'adjust' ? App.adjust.controls(E, L) : App.controlControls(E, L), old = bar, f = document.activeElement;
    const nth = old && old.contains(f) ? [...old.querySelectorAll('input, select, button')].indexOf(f) : -1;
    const body = E('div', { class: 'lbbody' }, ...c.body, c.hint ? E('div', { class: 'xfhint' }, c.hint) : null);
    bar = App.barHead(E('div', { class: 'canvasbar layerbar ' + k + 'bar' + (old ? ' still' : '') }, body), { key: 'layer', title: c.title, name: L.name, extra: c.foot, close: LB.close });
    body.addEventListener('pointerdown', () => { held = true; });
    if (old) old.replaceWith(bar); else App.showBar(bar);
    if (nth >= 0) { const g = bar.querySelectorAll('input, select, button')[nth]; if (g) g.focus({ preventScroll: true }); }
    App.placeBars();
  }
  const release = () => { if (!held) return; held = false; if (again) { again = false; setTimeout(() => LB.sync(), 0); } };
  window.addEventListener('pointerup', () => setTimeout(release, 0), true); window.addEventListener('pointercancel', release, true);
  setInterval(() => { if (bar && !held) LB.sync(); }, 300);
})();

/* Text layers and the Text tool (Shift+T). A text layer is a smart layer (smart.js) whose original is the text itself:
   L.smart.text = {text, font, size, bold, italic, color, align, line, space, stroke, strokeColor, auto}. Moved, scaled, turned
   or flipped text is drawn directly at its final size and angle; with perspective, grid, mesh or puppet it is drawn large
   enough first. The text's own space: (0, 0) is the top of the first line at the left end, the middle or the right end
   (align), so the text grows from there while you type. PSDs, exports and generation get the pixels. */
'use strict';
(function () {
  const TX = App.text = {}, SM = () => App.smart;
  const DEF = { text: '', font: 'Arial', size: 64, bold: false, italic: false, align: 'left', line: 1.15, space: 0, stroke: 0, strokeColor: '#000000' };
  const KEEP = ['font', 'size', 'bold', 'italic', 'color', 'align', 'line', 'space', 'stroke', 'strokeColor'];
  const mc = App.makeCanvas(1, 1).getContext('2d');
  let fonts = null, ed = null, bar = null, B = {}, blink = 0;
  const cur = () => { const L = App.active(); return SM().isText(L) ? L : null; };
  const live = () => ed && App.layers.includes(ed.L) && SM().isText(ed.L);

  /* ---------- drawing ---------- */
  const family = f => `"${String(f || 'Arial').replace(/["\\]/g, '')}", "Segoe UI", Arial, sans-serif`;
  function setFont(c, t) { c.font = `${t.italic ? 'italic ' : ''}${t.bold ? 700 : 400} ${t.size}px ${family(t.font)}`; if ('letterSpacing' in c) c.letterSpacing = `${t.space || 0}px`; c.textBaseline = 'alphabetic'; c.textAlign = 'left'; c.fontKerning = 'normal'; }
  const layouts = new WeakMap();
  function layout(t) {
    let l = layouts.get(t); if (l) return l;
    setFont(mc, t);
    const m = mc.measureText('Mg'), asc = m.fontBoundingBoxAscent || t.size * 0.9, desc = m.fontBoundingBoxDescent || t.size * 0.25, lh = t.size * (t.line || 1.15);
    const lines = String(t.text).split('\n').map((s, i) => { const w = Math.max(0, mc.measureText(s).width - (s ? t.space || 0 : 0)); return { s, w, x: t.align === 'center' ? -w / 2 : t.align === 'right' ? -w : 0, y: asc + i * lh }; });
    const w = Math.max(...lines.map(o => o.w)), h = asc + desc + (lines.length - 1) * lh;
    l = { lines, asc, desc, lh, x: t.align === 'center' ? -w / 2 : t.align === 'right' ? -w : 0, y: 0, w, h };
    layouts.set(t, l); return l;
  }
  function paint(c, t) {
    const l = layout(t);
    setFont(c, t); c.lineJoin = 'round'; c.miterLimit = 2;
    if (t.stroke > 0) { c.strokeStyle = t.strokeColor || '#000000'; c.lineWidth = t.stroke * 2; for (const o of l.lines) c.strokeText(o.s, o.x, o.y); }      // the outline lies behind the letters
    c.fillStyle = t.color || '#ffffff'; for (const o of l.lines) c.fillText(o.s, o.x, o.y);
  }
  /* the frame round the text (handles, transforms), and the room the letters may need beyond it */
  TX.box = t => { const l = layout(t), p = t.stroke || 0; return { x: l.x - p, y: l.y - p, w: Math.max(1, l.w) + 2 * p, h: l.h + 2 * p }; };
  /* the same with a little air, as whole pixels: what a transform takes hold of. Bends must also hold letters typed later */
  TX.frame = t => { const b = TX.box(t), p = Math.ceil(t.size * 0.08); const x = Math.floor(b.x) - p, y = Math.floor(b.y) - 1; return { x, y, w: Math.ceil(b.x + b.w) + p - x, h: Math.ceil(b.y + b.h) + 1 - y }; };
  const room = t => { const b = TX.box(t), p = t.size * 0.4 + 2; return { x: b.x - p, y: b.y - p, w: b.w + 2 * p, h: b.h + 2 * p }; };
  function cut(c, x, y) {
    const r = App.trimBounds({ canvas: c, ctx: c.getContext('2d'), x: 0, y: 0 }); if (!r) return null;
    const o = App.makeCanvas(r.w, r.h); o.getContext('2d').drawImage(c, -r.x, -r.y); return { canvas: o, x: x + r.x, y: y + r.y };
  }
  /* straight to its place in the document; H: affine matrix */
  TX.draw = function (t, H) {
    const b = Warp.stateBox({ H }, room(t)), max = App.MAX_LAYER;
    let x = Math.floor(b.x), y = Math.floor(b.y), w = Math.ceil(b.x + b.w) - x, h = Math.ceil(b.y + b.h) - y;
    if (w > max) { x += Math.floor((w - max) / 2); w = max; } if (h > max) { y += Math.floor((h - max) / 2); h = max; }
    const c = App.makeCanvas(w, h), q = c.getContext('2d'); q.setTransform(H[0], H[3], H[1], H[4], H[2] - x, H[5] - y); paint(q, t);
    return cut(c, x, y);
  };
  /* the text as a picture, q times its size, for warp.js; x, y in those pixels */
  TX.raster = function (t, need) {
    const r = room(t), q = Math.max(0.05, Math.min(need || 1, 32, 12000 / r.w, 12000 / r.h, Math.sqrt(3.2e7 / (r.w * r.h)))), x = Math.floor(r.x * q), y = Math.floor(r.y * q), c = App.makeCanvas(Math.ceil((r.x + r.w) * q) - x, Math.ceil((r.y + r.h) * q) - y), p = c.getContext('2d');
    p.setTransform(q, 0, 0, q, -x, -y); paint(p, t);
    return { canvas: c, x, y, q };
  };

  /* ---------- editing: the layer follows every key; the whole edit is one undo step ---------- */
  const style = () => { const s = Object.assign({}, DEF, { color: App.brush.color || '#ffffff', size: Math.max(12, Math.round(App.bbox.h / 14)) }, App.ui.text || {}); delete s.text; return s; };
  const remember = t => { const o = App.ui.text = App.ui.text || {}; for (const k of KEEP) if (t[k] !== undefined) o[k] = t[k]; App.saveStateSoon(); };
  const nameOf = s => { const n = s.replace(/\[\d{4}\]/g, '').replace(/\s+/g, ' ').trim(); return n ? (n.length > 28 ? n.slice(0, 27) + '…' : n) : 'Text'; };
  function begin(L) {
    if (live() && ed.L === L) return;
    TX.finish();
    ed = { L, isNew: false, was: Object.assign(App.mask.entry(L), { name: L.name }), dirty: false };
  }
  /* bent text is made quickly at every key and in full quality as soon as you pause */
  let late = 0;
  function sharpen() {
    clearTimeout(late); if (!late) return; late = 0;
    if (!live()) return;
    const L = ed.L, n = SM().snap(L), r = SM().render(n, n.steps); if (!r) return;
    App.setLayerCanvas(L, r.canvas, r.x, r.y); SM().bind(L, n); App.requestRender();
  }
  /* write a change into the layer */
  function set(change) {
    if (!live()) return;
    const L = ed.L, s = SM().snap(L), t = Object.assign({}, s.text, change), n = Object.assign({}, s, { text: t, steps: SM().refit(s.steps, TX.box(s.text), TX.box(t)) });
    if (change.text !== undefined && t.auto === L.name) { L.name = t.auto = nameOf(t.text); App.redrawLayerName && App.redrawLayerName(L); }
    const bent = !!t.text.trim() && n.steps.some(o => o.k !== 'free');
    clearTimeout(late); late = bent ? setTimeout(sharpen, 350) : 0;
    const r = SM().render(n, n.steps, bent) || { canvas: App.makeCanvas(1, 1), x: L.x, y: L.y };
    App.setLayerCanvas(L, r.canvas, r.x, r.y); SM().bind(L, n);
    ed.dirty = true; App.pristine = false; blink = performance.now(); App.requestRender();
  }
  TX.finish = function () {
    if (!ed) return;
    sharpen();
    const e = ed; ed = null;
    if (!App.layers.includes(e.L)) return;
    const t = SM().isText(e.L) && SM().of(e.L).text, empty = t && !t.text.trim();
    if (e.isNew) {
      if (empty) { App.layers = App.layers.filter(l => l !== e.L); App.undo.pop(); App.activeId = e.back; App.selIds = new Set(e.back ? [e.back] : []); App.layersChanged(); }
      else App.layersChanged();
    } else if (e.dirty) {
      if (empty) {                                       // all text deleted: the layer goes, undo brings back what it was
        App.setLayerCanvas(e.L, e.was.canvas, e.was.x, e.was.y); SM().bind(e.L, e.was.smart); e.L.name = e.was.name;
        App.activeId = e.L.id; App.selIds = new Set([e.L.id]); App.deleteSelected();
      } else { App.pushLayerState(e.was); App.layersChanged(); }
    }
    if (e.dirty) App.saveStateSoon();
    if (B.ta && document.activeElement === B.ta) B.ta.blur();
  };
  /* the text as it was before this edit; a new one goes again */
  TX.discard = function () {
    if (!ed) return;
    clearTimeout(late); late = 0;
    const e = ed; ed = null; if (!App.layers.includes(e.L)) return;
    if (e.isNew) { App.layers = App.layers.filter(l => l !== e.L); App.undo.pop(); App.activeId = e.back; App.selIds = new Set(e.back ? [e.back] : []); }
    else if (e.dirty) { App.setLayerCanvas(e.L, e.was.canvas, e.was.x, e.was.y); SM().bind(e.L, e.was.smart); App.mask.bind(e.L, e.was.mask); App.adjust.bind(e.L, e.was.adj); e.L.name = e.was.name; }
    App.layersChanged(); App.saveStateSoon();
  };
  function create(p) {
    TX.finish();
    const back = App.activeId, t = Object.assign(style(), { text: '', auto: 'Text' }), l = layout(t);
    const L = App.newLayer('raster', 'Text', { x: Math.round(p.x), y: Math.round(p.y), canvas: App.makeCanvas(1, 1) });
    App.addRasterOnTop(L);                              // (its own undo step)
    // the click is where the writing begins: the middle of the line's height
    SM().bind(L, { x: 0, y: 0, auto: false, text: t, steps: [{ k: 'free', m: [1, 0, Math.round(p.x), 0, 1, Math.round(p.y - (l.asc + l.desc) / 2), 0, 0, 1] }] });
    ed = { L, isNew: true, back, dirty: false };
    App.activeId = L.id; App.selIds = new Set([L.id]); App.layersChanged();
    TX.sync(true); focus();
  }
  const focus = all => setTimeout(() => { if (B.ta && B.ta.isConnected) { B.ta.focus(); if (all) B.ta.select(); } }, 0);
  /* from the menus, a double-click, Layer settings */
  TX.edit = function (L) {
    if (!SM().isText(L)) return;
    App.activeId = L.id; App.selIds = new Set([L.id]);
    if (App.tool !== 'text') App.setTool('text');
    App.layersChanged(); begin(L); TX.sync(true); focus(true);
  };

  /* ---------- on the canvas ---------- */
  const inv = L => { const st = SM().state(SM().steps(L)); return st.H && Warp.invert3(st.H); };
  function hit(p) {
    for (let i = App.layers.length - 1; i >= 0; i--) {
      const L = App.layers[i]; if (!L.visible || !SM().isText(L)) continue;
      const H = inv(L), b = H ? TX.box(SM().of(L).text) : App.layerBounds(L), q = H ? Warp.apply3(H, p.x, p.y) : p;
      if (b && q.x >= b.x && q.y >= b.y && q.x <= b.x + b.w && q.y <= b.y + b.h) return L;
    }
    return null;
  }
  function indexAt(L, p) {                              // the place in the text under a point
    const H = inv(L), t = SM().of(L).text, l = layout(t); if (!H) return t.text.length;
    const q = Warp.apply3(H, p.x, p.y), n = App.clamp(Math.floor(q.y / l.lh), 0, l.lines.length - 1), o = l.lines[n]; let at = 0, best = Infinity;
    setFont(mc, t);
    for (let i = 0; i <= o.s.length; i++) { const d = Math.abs(o.x + mc.measureText(o.s.slice(0, i)).width - q.x); if (d < best) { best = d; at = i; } }
    return l.lines.slice(0, n).reduce((s, x) => s + x.s.length + 1, 0) + at;
  }
  TX.cursor = p => hit(p) ? 'text' : 'crosshair';
  TX.down = function (p, e) {
    const L = hit(p);
    if (L) {
      if (cur() !== L || !live() || ed.L !== L) { App.activeId = L.id; App.selIds = new Set([L.id]); App.layersChanged(); begin(L); TX.sync(true); }
      const s = SM().snap(L); return { kind: 'text', L, p, s, x: L.x, y: L.y, sx: e.clientX, sy: e.clientY, moved: false };
    }
    // a click beside the text being written only ends it
    if (live() && document.activeElement === B.ta && (ed.dirty || !ed.isNew)) { TX.finish(); TX.sync(); return { kind: 'done' }; }
    create(p); return { kind: 'done' };
  };
  TX.move = function (d, p, e) {
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 4) return;
    let dx = Math.round(p.x - d.p.x), dy = Math.round(p.y - d.p.y); if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
    d.moved = true; d.L.x = d.x + dx; d.L.y = d.y + dy; if (live()) ed.dirty = true;
  };
  TX.up = function (d) { if (!d.moved) { const i = indexAt(d.L, d.p); setTimeout(() => { if (B.ta) { B.ta.focus(); B.ta.setSelectionRange(i, i); } }, 0); } else App.saveStateSoon(); };
  TX.draws = function (c, px) {
    if (App.tool !== 'text') return;
    const L = cur(); if (!L || !L.visible) return;
    const t = SM().of(L).text, st = SM().state(SM().steps(L)), P = st.H ? (x, y) => Warp.apply3(st.H, x, y) : null;
    c.save(); c.lineWidth = px; c.strokeStyle = '#5ec8ff'; c.setLineDash([5 * px, 4 * px]); c.beginPath();
    if (P) { const b = TX.box(t); [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => { const q = P(b.x + b.w * u, b.y + b.h * v); i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y); }); c.closePath(); } else { const b = App.layerBounds(L); if (b) c.rect(b.x, b.y, b.w, b.h); }
    c.stroke(); c.setLineDash([]);
    if (P && B.ta && document.activeElement === B.ta) {
      const l = layout(t), a = B.ta.selectionStart, z = B.ta.selectionEnd, X = (o, i) => o.x + (i ? mc.measureText(o.s.slice(0, i)).width : 0);
      setFont(mc, t); let at = 0; c.fillStyle = 'rgba(94,200,255,.35)';
      for (const o of l.lines) {
        const s = Math.max(a, at), e = Math.min(z, at + o.s.length), y0 = o.y - l.asc, y1 = o.y + l.desc;
        if (z > a && e > s) { const q = [P(X(o, s - at), y0), P(X(o, e - at), y0), P(X(o, e - at), y1), P(X(o, s - at), y1)]; c.beginPath(); q.forEach((v, i) => i ? c.lineTo(v.x, v.y) : c.moveTo(v.x, v.y)); c.fill(); }
        if (z === a && a >= at && a <= at + o.s.length && (performance.now() - blink) % 1060 < 560) {
          const u = P(X(o, a - at), y0), v = P(X(o, a - at), y1);
          for (const [w, k] of [[3, 'rgba(0,0,0,.6)'], [1.4, '#fff']]) { c.beginPath(); c.moveTo(u.x, u.y); c.lineTo(v.x, v.y); c.lineWidth = w * px; c.strokeStyle = k; c.stroke(); }
        }
        at += o.s.length + 1;
      }
    }
    c.restore();
  };
  setInterval(() => { if (bar && B.ta && document.activeElement === B.ta && !document.hidden) App.requestRender(); }, 265);

  /* ---------- the bar ---------- */
  const ICON = { left: 'M3 5h18v2H3zM3 9h11v2H3zM3 13h18v2H3zM3 17h11v2H3z', center: 'M3 5h18v2H3zM6 9h12v2H6zM3 13h18v2H3zM6 17h12v2H6z', right: 'M3 5h18v2H3zM10 9h11v2H10zM3 13h18v2H3zM10 17h11v2H10z' };
  async function loadFonts() {
    if (!fonts) { try { fonts = (await App.api('/api/fonts')).fonts; } catch (e) { fonts = null; } }
    fillFonts();
  }
  function fillFonts() {
    if (!B.font) return;
    const v = value().font, l = (fonts && fonts.length ? fonts : ['Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Impact', 'Comic Sans MS']).slice(), has = l.includes(v);
    B.font.textContent = ''; if (!has) B.font.append(App.el('option', { value: v }, v + (fonts ? ' (not installed)' : '')));
    for (const f of l) B.font.append(App.el('option', { value: f }, f));
    B.font.value = v; if (B.fontBtn) B.font.dispatchEvent(new Event('sync'));
  }
  const value = () => { const L = cur(); return L ? SM().of(L).text : Object.assign({ text: '' }, style()); };
  function change(o) {                                  // a control of the bar
    const L = cur();
    if (L) { begin(L); set(o); }
    remember(Object.assign({}, value(), o)); syncBar();
  }
  function makeBar() {
    const E = App.el, tog = (k, l, t, css) => { const b = E('button', { title: t, style: css, onclick: () => { change({ [k]: !value()[k] }); focusBack(); } }, l); b.k = k; return b; };
    const number = (k, min, max, step, title) => { const i = E('input', { type: 'number', min, max, step, title }); i.addEventListener('input', () => { const v = parseFloat(i.value); if (!isNaN(v)) change({ [k]: App.clamp(v, min, max) }); }); i.k = k; return i; };
    const color = (k, title) => { const i = E('input', { type: 'color', title }); i.addEventListener('input', () => change({ [k]: i.value })); i.k = k; return i; };
    const focusBack = () => { if (live()) focus(); };
    B = { ta: E('textarea', { rows: 2, spellcheck: false, placeholder: 'Click on the canvas and write …' }) };
    B.ta.addEventListener('input', () => { const L = cur(); if (!L) return; begin(L); set({ text: B.ta.value }); });
    B.ta.addEventListener('focus', () => { blink = performance.now(); });
    for (const ev of ['keyup', 'pointerup', 'select']) B.ta.addEventListener(ev, () => { blink = performance.now(); App.requestRender(); });
    B.ta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); TX.finish(); TX.sync(); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); TX.finish(); App.setTool('move'); } });
    B.font = E('select'); B.font.addEventListener('change', () => { change({ font: B.font.value }); });
    B.fontWrap = E('div', { class: 'txfont' }, B.font); B.fontBtn = App.makeSearchable(B.font, { title: 'Font (installed on this computer)', placeholder: 'Search fonts' });
    B.font.addEventListener('sync', () => { const l = B.fontBtn.querySelector('.sslabel'); if (l) l.textContent = B.font.value; });
    B.size = number('size', 4, 2000, 1, 'Size of the letters in pixels, before any transform'); B.line = number('line', 0.5, 4, 0.05, 'Distance between the lines (1.15 = normal)'); B.space = number('space', -50, 200, 0.5, 'Extra space between the letters in pixels');
    B.stroke = number('stroke', 0, 200, 0.5, 'Width of the outline round the letters (0 = none)'); B.color = color('color', 'Colour of the letters'); B.strokeColor = color('strokeColor', 'Colour of the outline');
    B.toggles = [tog('bold', 'B', 'Bold', 'font-weight:700'), tog('italic', 'I', 'Italic', 'font-style:italic')];
    B.align = ['left', 'center', 'right'].map(a => { const b = E('button', { class: 'xfico', title: `Lines ${a === 'center' ? 'centred' : 'to the ' + a}`, onclick: () => { align(a); focusBack(); } }); b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${ICON[a]}"/></svg>`; b.a = a; return b; });
    B.act = [E('button', { title: 'Rotate, resize, perspective, grid, mesh, puppet (T). The text stays editable', onclick: () => { TX.finish(); App.setTool('move'); App.setTool('xform'); } }, 'Transform…'), E('button', { title: 'Turn the text into pixels', onclick: () => { const L = cur(); if (L) SM().rasterize([L]); TX.sync(); } }, 'Rasterize')];
    B.done = E('button', { class: 'primary', title: 'Ctrl+Enter', onclick: () => { TX.finish(); App.setTool('move'); } }, 'Done');
    bar = E('div', { class: 'canvasbar xfbar textbar' },
      E('div', { class: 'xfrow' }, B.fontWrap, E('label', null, 'Size', B.size), E('div', { class: 'xfmodes' }, ...B.toggles), E('div', { class: 'xfmodes' }, ...B.align), B.color),
      B.ta,
      E('div', { class: 'xfrow' }, E('label', null, 'Lines', B.line), E('label', null, 'Letters', B.space), E('label', null, 'Outline', B.stroke, B.strokeColor), E('span', { class: 'spacer' }), ...B.act, B.done),
      E('div', { class: 'xfhint' }, '<>'));
    bar.lastChild.innerHTML = '<b>Click</b> the canvas to write there · click a text to change it · <b>drag</b> moves it · <b>Esc</b> ends writing · <b>Ctrl+Enter</b> done';
    App.placeCanvasBar(bar, { key: 'text', title: 'Text', close: () => { TX.discard(); App.setTool('move'); }, tip: 'Close; what was changed since you clicked the text is dropped' }); loadFonts();
  }
  /* other alignment, same place: the anchor moves from one end of the text to the other */
  function align(a) {
    const L = cur(); if (!L) { change({ align: a }); return; }
    const s = SM().of(L), t = s.text; if (t.align === a) return;
    begin(L);
    const l = layout(t), k = { left: 0, center: 0.5, right: 1 }, dx = (k[a] - k[t.align]) * l.w, n = SM().snap(L), nt = Object.assign({}, t, { align: a });
    const move = [1, 0, l.x === undefined ? 0 : dx, 0, 1, 0, 0, 0, 1], f = n.steps[0];
    const steps = f && f.m ? [{ ...f, m: Warp.mul3(f.m, move) }, ...n.steps.slice(1)] : [{ k: 'free', m: move }, ...n.steps];
    SM().bind(L, Object.assign({}, n, { text: t, steps: SM().merge(steps) })); set({ align: a }); remember(nt); syncBar();
  }
  function syncBar(all) {
    if (!bar) return;
    const t = value(), L = cur();
    for (const i of [B.size, B.line, B.space, B.stroke, B.color, B.strokeColor]) if (all || document.activeElement !== i) i.value = t[i.k] ?? '';
    for (const b of B.toggles) b.classList.toggle('on', !!t[b.k]);
    for (const b of B.align) b.classList.toggle('on', b.a === t.align);
    if (B.ta.value !== t.text) B.ta.value = t.text;
    B.ta.disabled = !L; for (const b of B.act) b.disabled = !L || !t.text.trim();
    if (B.font.value !== t.font) fillFonts();
  }
  /* the tool was chosen or left, another layer or tab became current */
  TX.sync = function (all) {
    const on = App.tool === 'text' && App.mode() === 'canvas';
    if (ed && (!on || !live() || cur() !== ed.L)) TX.finish();
    if (on && !bar) makeBar(); else if (!on && bar) { bar.remove(); bar = null; B = {}; }
    syncBar(all); App.requestRender();
  };
  /* clicks elsewhere in the app end the writing (never lost, one undo step) */
  document.addEventListener('pointerdown', e => { if (ed && !e.target.closest('#view, .canvasbar, .sspop, #viewbar, #toast')) { TX.finish(); syncBar(); } }, true);
  window.addEventListener('keydown', e => { if (ed && (e.ctrlKey || e.metaKey) && e.key === 'Enter') TX.finish(); }, true);
})();

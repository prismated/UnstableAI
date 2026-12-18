/* Layer model + the Layers / Layer settings panels.
   The canvas is unbounded: every layer owns a pixel buffer placed at (x, y) in world
   coordinates, and the buffer grows on demand (up to MAX_LAYER px per side). */
'use strict';
(function () {
  const TYPE_LABEL = { raster: 'Raster', inpaint: 'Inpaint', region: 'Region', control: 'Control' };
  const REGION_COLORS = ['#4fb3ff', '#7be07b', '#ffb347', '#d58cff', '#ff7f7f', '#5fe0d0'];
  const MAX_LAYER = 16384, CHUNK = 256;   // per side: the largest canvas browsers allow
  const BLEND_MODES = [['normal', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'],
    ['soft-light', 'Soft light'], ['hard-light', 'Hard light'], ['darken', 'Darken'], ['lighten', 'Lighten'],
    ['color-dodge', 'Color dodge'], ['color-burn', 'Color burn'], ['difference', 'Difference'], ['exclusion', 'Exclusion'],
    ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Color'], ['luminosity', 'Luminosity']];
  App.MAX_LAYER = MAX_LAYER;
  let uid = 1, lastLimitToast = 0;

  const CONTROL_DEFAULTS = L => ({
    model: L.model || '', preprocessor: L.preprocessor || 'none', strength: L.strength == null ? 1 : L.strength,
    start: L.start == null ? 0 : L.start, end: L.end == null ? 1 : L.end, union_type: L.union_type || 'auto',
    limit: L.limit == null ? true : L.limit, display: L.display || 'auto',
  });
  function initType(L, type, n) {
    L.type = type;
    if (type === 'raster') L.blend = L.blend || 'normal';
    if (type === 'inpaint') L.color = L.color || '#ff4f7b';
    if (type === 'region') Object.assign(L, {
      color: L.color || REGION_COLORS[(n - 1) % REGION_COLORS.length], prompt: L.prompt || '', negative: L.negative || '', strength: L.strength == null ? 1 : L.strength,
      ref: L.ref || null, ref_weight: L.ref_weight == null ? 0.8 : L.ref_weight, ref_mode: L.ref_mode || 'full', ref_enc: L.ref_enc || 'vit_h_plus',
    });
    if (type === 'control') Object.assign(L, CONTROL_DEFAULTS(L));
  }

  /* Default names: "Layer 1", "Layer 2" … for raster layers ("Region 1", "Control 1" … for the others),
     always the next unused number, so every layer keeps a unique name - the PSD round trip links a layer
     to its saved data (seed, prompt …) by its name. */
  App.nextLayerName = function (type) {
    const base = type === 'raster' ? 'Layer' : TYPE_LABEL[type];
    const rx = new RegExp('^' + base + ' (\\d+)$');
    let max = 0;
    for (const l of App.layers) { const m = rx.exec(l.name || ''); if (m) max = Math.max(max, +m[1]); }
    return `${base} ${max + 1}`;
  };
  /* Make every name unique (before a PSD export): later duplicates get " 2", " 3" … */
  App.uniqueLayerNames = function () {
    const seen = new Set();
    for (const l of App.layers) {
      let nm = l.name || App.nextLayerName(l.type), k = 2;
      while (seen.has(nm)) nm = `${l.name} ${k++}`;
      l.name = nm; seen.add(nm);
    }
  };
  App.newLayer = function (type, name, opts) {
    const n = App.layers.filter(l => l.type === type).length + 1, b = App.bbox;
    const L = Object.assign({
      id: uid++, type, name: name || App.nextLayerName(type), visible: true, enabled: true, opacity: 1,
      x: b.x, y: b.y, canvas: App.makeCanvas(b.w, b.h), fromPsd: false, ver: 0,
    }, opts || {});
    L.ctx = L.canvas.getContext('2d');
    initType(L, type, n);
    return L;
  };

  /* Pixel content changed in place: invalidates cached bounds, processed control maps and previews. */
  App.touch = function (L) { L.ver = (L.ver || 0) + 1; };

  /* Cached world bounds of the painted pixels (recomputed only when the content changes). */
  App.layerBounds = function (L) {
    const c = L._tb;
    if (!c || c.ver !== L.ver || c.canvas !== L.canvas) {
      const t = App.trimBounds(L);
      L._tb = { ver: L.ver, canvas: L.canvas, local: t && { x: t.x - L.x, y: t.y - L.y, w: t.w, h: t.h } };
    }
    const l = L._tb.local;
    return l && { x: L.x + l.x, y: L.y + l.y, w: l.w, h: l.h };
  };

  /* ---------- ControlNet layers: processed map + overlay display ---------- */
  const MAP_RE = /line_?art|canny|depth|zoe|midas|leres|metric3d/i;
  App.controlOverlay = function (L) {
    if (L.display === 'screen' || L.display === 'overlay') return true;    // 'overlay' = older saves
    if (L.display === 'normal') return false;
    return MAP_RE.test((L.preprocessor || '') + ' ' + (L.model || ''));
  };
  App.procValid = L => !!(L.proc && L.proc.canvasRef === L.canvas && L.proc.ver === L.ver && L.proc.pre === L.preprocessor);
  const needsProc = L => L.type === 'control' && L.preprocessor && L.preprocessor !== 'none';
  let procBusy = false;
  App.processControl = async function (L) {
    if (procBusy || !needsProc(L)) return;
    const pre = L.preprocessor, ver = L.ver, canvasRef = L.canvas, t = App.layerBounds(L);
    if (!t) { L.proc = null; return; }
    procBusy = true; L.procBusy = true;
    if (App.activeId === L.id) App.renderLayerProps();
    try {
      const k = Math.min(1, 2048 / Math.max(t.w, t.h));
      const c = App.makeCanvas(Math.round(t.w * k), Math.round(t.h * k));
      c.getContext('2d').drawImage(L.canvas, t.x - L.x, t.y - L.y, t.w, t.h, 0, 0, c.width, c.height);
      const r = await App.api('/api/preprocess', { image: c.toDataURL('image/png'), preprocessor: pre });
      const img = await App.loadImage(r.image);
      if (L.canvas !== canvasRef || L.ver !== ver || L.preprocessor !== pre) return;   // changed meanwhile
      const pc = App.makeCanvas(L.canvas.width, L.canvas.height);
      pc.getContext('2d').drawImage(img, t.x - L.x, t.y - L.y, t.w, t.h);
      L.proc = { canvas: pc, canvasRef, ver, pre }; L.procErr = null;
    } catch (e) {
      L.procErr = { msg: e.message, ver, canvasRef, pre };
      App.toast(`Preprocessing "${L.name}" failed: ${e.message}`, 6000);
    } finally {
      procBusy = false; L.procBusy = false;
      if (App.activeId === L.id) App.renderLayerProps();
      App.requestRender();
    }
  };
  // keep processed maps up to date: one layer at a time, only while nothing is being dragged
  setInterval(() => {
    if (procBusy || App.isDragging() || !App.models.connected) return;
    for (const L of App.layers) {
      if (!App.isUsed(L) || !needsProc(L) || App.procValid(L)) continue;
      const e = L.procErr;
      if (e && e.ver === L.ver && e.canvasRef === L.canvas && e.pre === L.preprocessor) continue;
      App.processControl(L);
      break;
    }
  }, 600);

  App.convertToControl = function (L, quiet) {
    if (!quiet) App.pushDocUndo();
    L.proc = null; delete L.blend; L.enabled = true;
    initType(L, 'control', 1);
    if (!/^control/i.test(L.name)) L.name = 'Control ' + L.name;
    if (quiet) return;
    App.layersChanged();
    App.toast('Converted to a ControlNet layer. Pick a control model and a preprocessor.', 4000);
  };

  /* Inpaint mask <-> region mask: the painted shape is kept, recoloured in the new type's colour.
     copy = a new layer above the original (the original stays). */
  const MASK_PROPS = ['prompt', 'negative', 'strength', 'ref', 'ref_weight', 'ref_mode', 'ref_enc', 'ref_ipa', 'ref_clipv',
    'ref_w_style', 'ref_w_comp', 'ref_start', 'ref_end'];
  App.convertMasks = function (list, to, copy) {
    list = list.filter(l => (l.type === 'inpaint' || l.type === 'region') && (copy || l.type !== to));
    if (!list.length) return;
    App.pushDocUndo();
    const made = [];
    for (const L of list) {
      let T = L;
      if (copy) {
        const c = App.makeCanvas(L.canvas.width, L.canvas.height);
        c.getContext('2d').drawImage(L.canvas, 0, 0);
        T = App.newLayer(to, null, { x: L.x, y: L.y, canvas: c, visible: L.visible, enabled: L.enabled });
        T.ctx = c.getContext('2d');
        App.layers.splice(App.layers.indexOf(L) + 1, 0, T);
      } else {
        delete L.color;
        if (to === 'inpaint') for (const k of MASK_PROPS) delete L[k];
        initType(L, to, App.layers.filter(l => l.type === to).length + 1);
        L.name = App.nextLayerName(to);
      }
      T.ctx.save(); T.ctx.globalCompositeOperation = 'source-in'; T.ctx.fillStyle = T.color;
      T.ctx.fillRect(0, 0, T.canvas.width, T.canvas.height); T.ctx.restore();
      App.touch(T); made.push(T);
    }
    App.selIds = new Set(made.map(l => l.id)); App.activeId = made[made.length - 1].id;
    App.layersChanged(); App.saveStateSoon && App.saveStateSoon();
    App.toast(`${copy ? 'Copied' : 'Converted'} ${made.length > 1 ? made.length + ' masks' : 'the mask'} to ${to === 'region' ? 'a regional prompt layer – write its prompt below the layer' : 'an inpaint mask'}.`, 3500);
  };
  /* ControlNet layer -> raster layer: what you see (the processed map if there is one), fully opaque,
     Normal blending, opacity 100 %. */
  App.controlToRaster = function (list) {
    list = list.filter(l => l.type === 'control');
    if (!list.length) return;
    App.pushDocUndo();
    for (const L of list) {
      const done = App.procValid(L), c = App.makeCanvas(L.canvas.width, L.canvas.height), x = c.getContext('2d');
      if (done) {          // the map covers the painted area: black behind it, so it stays exactly as shown
        const t = App.layerBounds(L);
        if (t) { x.fillStyle = '#000'; x.fillRect(t.x - L.x, t.y - L.y, t.w, t.h); }
        x.drawImage(L.proc.canvas, 0, 0);
      } else x.drawImage(L.canvas, 0, 0);
      for (const k of Object.keys(CONTROL_DEFAULTS(L))) delete L[k];
      delete L.display; L.proc = null; L.procErr = null;
      App.setLayerCanvas(L, c, L.x, L.y); App.touch(L);
      initType(L, 'raster', 1);
      L.blend = 'normal'; L.opacity = 1; L.visible = true; L.enabled = true;
      if (/^control \d+$/i.test(L.name)) L.name = App.nextLayerName('raster');
      else L.name = L.name.replace(/^control /i, '');
    }
    App.layersChanged(); App.saveStateSoon && App.saveStateSoon();
  };

  /* Replace a layer's pixel buffer. */
  App.setLayerCanvas = function (L, canvas, x, y) {
    if (L.canvas !== canvas) App.touch(L);
    L.canvas = canvas; L.ctx = canvas.getContext('2d'); L.x = Math.round(x); L.y = Math.round(y);
  };

  /* Grow the layer so it covers the world rectangle. Returns null if nothing changed,
     otherwise {dx, dy, w, h}: where the old buffer sits inside the new one. */
  App.ensureRect = function (L, x0, y0, x1, y1) {
    const cw = L.canvas.width, ch = L.canvas.height;
    let nx0 = Math.min(L.x, Math.floor(x0 / CHUNK) * CHUNK), ny0 = Math.min(L.y, Math.floor(y0 / CHUNK) * CHUNK);
    let nx1 = Math.max(L.x + cw, Math.ceil(x1 / CHUNK) * CHUNK), ny1 = Math.max(L.y + ch, Math.ceil(y1 / CHUNK) * CHUNK);
    let limited = false;
    if (nx1 - nx0 > MAX_LAYER) { nx0 = Math.max(nx0, Math.min(L.x, nx1 - MAX_LAYER)); nx1 = Math.min(nx1, nx0 + MAX_LAYER); limited = true; }
    if (ny1 - ny0 > MAX_LAYER) { ny0 = Math.max(ny0, Math.min(L.y, ny1 - MAX_LAYER)); ny1 = Math.min(ny1, ny0 + MAX_LAYER); limited = true; }
    if (limited && Date.now() - lastLimitToast > 4000) { lastLimitToast = Date.now(); App.toast(`A single layer is limited to ${MAX_LAYER} × ${MAX_LAYER} px. Use another layer for content further away.`, 5000); }
    if (nx0 === L.x && ny0 === L.y && nx1 === L.x + cw && ny1 === L.y + ch) return null;
    const c = App.makeCanvas(nx1 - nx0, ny1 - ny0), dx = L.x - nx0, dy = L.y - ny0;
    c.getContext('2d').drawImage(L.canvas, dx, dy);
    App.setLayerCanvas(L, c, nx0, ny0);
    return { dx, dy, w: c.width, h: c.height };
  };

  /* World-space bounds of the non-transparent pixels, or null if the layer is empty. */
  App.trimBounds = function (L) {
    const w = L.canvas.width, h = L.canvas.height;
    const d = new Uint32Array(L.ctx.getImageData(0, 0, w, h).data.buffer);
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let first = -1, last = -1;
      for (let x = 0; x < w; x++) if (d[row + x] >>> 24) { first = x; break; }
      if (first < 0) continue;
      for (let x = w - 1; x >= first; x--) if (d[row + x] >>> 24) { last = x; break; }
      if (first < x0) x0 = first; if (last > x1) x1 = last;
      if (y < y0) y0 = y; y1 = y;
    }
    return x1 < 0 ? null : { x: L.x + x0, y: L.y + y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  };

  /* Union of the layers' buffers (cheap) - used for fitting the view. */
  App.layersRect = function (filter) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const L of App.layers) {
      if (filter && !filter(L)) continue;
      x0 = Math.min(x0, L.x); y0 = Math.min(y0, L.y); x1 = Math.max(x1, L.x + L.canvas.width); y1 = Math.max(y1, L.y + L.canvas.height);
    }
    return x1 === -Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  /* Exact union of what is actually painted. */
  App.contentRect = function (filter) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const L of App.layers) {
      if (filter && !filter(L)) continue;
      const t = App.layerBounds(L);
      if (!t) continue;
      x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y); x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h);
    }
    return x1 === -Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  /* Layers are kept grouped by type. Bottom -> top: Raster, Control, Regional, Inpaint (that is also the drawing
     order on the canvas). Inside a group the order is the user's: it decides raster stacking and which region
     wins where regions overlap. */
  const GROUP_RANK = { raster: 0, control: 1, region: 2, inpaint: 3 };
  App.normalizeOrder = function () {
    const idx = new Map(App.layers.map((L, i) => [L, i]));
    App.layers.sort((a, b) => (GROUP_RANK[a.type] - GROUP_RANK[b.type]) || (idx.get(a) - idx.get(b)));
  };
  /* raster: visible = used for generation. Mask / region / control: shown and used are separate switches. */
  App.isUsed = L => L.type === 'raster' ? L.visible : L.enabled !== false;

  App.addLayer = function (L, above, noUndo) {
    if (!noUndo) App.pushDocUndo();
    let i = above;
    if (i == null) {
      const a = App.active();
      i = a && a.type === L.type ? App.layers.indexOf(a) : App.layers.length - 1;   // above the active one, else on top of its group
    }
    App.layers.splice(i < 0 ? App.layers.length : i + 1, 0, L);
    App.activeId = L.id;
    App.layersChanged();
    return L;
  };
  App.addRasterOnTop = function (L, noUndo) {
    let top = -1;
    App.layers.forEach((l, i) => { if (l.type === 'raster') top = i; });
    return App.addLayer(L, top >= 0 ? top : App.layers.length - 1, noUndo);
  };
  App.active = () => App.layers.find(l => l.id === App.activeId) || null;
  /* Multiple selection: App.selIds (a Set). It only counts while it contains the active layer - anything
     that makes another layer active (adding one, clicking) quietly falls back to that single layer. */
  App.selected = function () {
    const a = App.active();
    if (!a) return [];
    if (!App.selIds || !App.selIds.has(a.id)) return [a];
    return App.layers.filter(l => App.selIds.has(l.id));
  };
  App.isSelected = L => App.selected().includes(L);
  App.displayOrder = () => ['inpaint', 'region', 'control', 'raster'].flatMap(t => App.layers.filter(L => L.type === t).reverse());
  App.selectLayer = function (L, e) {
    const cur = App.selected().map(l => l.id);
    if (e && (e.ctrlKey || e.metaKey)) {
      const s = new Set(cur);
      if (s.has(L.id) && s.size > 1) {
        s.delete(L.id);
        if (App.activeId === L.id) App.activeId = [...s][s.size - 1];
      } else { s.add(L.id); App.activeId = L.id; }
      App.selIds = s;
    } else if (e && e.shiftKey && App.active()) {
      const order = App.displayOrder(), a = order.indexOf(App.active()), b = order.indexOf(L);
      const [i0, i1] = a < b ? [a, b] : [b, a];
      App.selIds = new Set(order.slice(i0, i1 + 1).map(l => l.id));
      App.activeId = L.id;
    } else {
      App.activeId = L.id; App.selIds = new Set([L.id]);
    }
    App.layersChanged();
  };
  App.layerColor = L => (L.type === 'inpaint' || L.type === 'region') ? L.color : App.brush.color;

  App.layersChanged = function () {
    App.normalizeOrder();
    renderList(); App.renderLayerProps(); App.requestRender();
    if (App.syncHardnessUI) App.syncHardnessUI();
  };

  const ICONS = {
    eye: '<svg viewBox="0 0 24 24"><path d="M12 5C6.5 5 2.7 9.4 1.5 12c1.2 2.6 5 7 10.5 7s9.3-4.4 10.5-7C21.3 9.4 17.5 5 12 5zm0 11.5A4.5 4.5 0 1 1 12 7.5a4.5 4.5 0 0 1 0 9zm0-2.3a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24"><path d="M3.3 2 2 3.3l3.2 3.2C3.4 8 2.1 10 1.5 12c1.2 2.6 5 7 10.5 7 1.9 0 3.6-.5 5-1.3l3.7 3.7 1.3-1.3L3.3 2zM12 16.5A4.5 4.5 0 0 1 7.8 10.3l1.6 1.6a2.2 2.2 0 0 0 2.7 2.7l1.6 1.6c-.5.2-1.1.3-1.7.3zM12 5c5.5 0 9.3 4.4 10.5 7-.5 1.2-1.6 2.8-3.1 4.1l-2.9-2.9A4.5 4.5 0 0 0 11 7.6L8.8 5.4C9.8 5.1 10.9 5 12 5z"/></svg>',
    power: '<svg viewBox="0 0 24 24"><path d="M11 2h2v10h-2zM6.3 5.1l1.4 1.4A7 7 0 1 0 16.3 6.5l1.4-1.4A9 9 0 1 1 6.3 5.1z"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7z"/></svg>',
  };
  const GROUPS = [   // top -> bottom in the panel
    { type: 'inpaint', name: 'Inpaint masks', add: 'Add an inpaint mask: the painted area is regenerated', empty: 'No inpaint masks.' },
    { type: 'region', name: 'Regional prompts', add: 'Add a regional prompt layer: the painted area gets its own prompt', empty: 'No regional prompts.' },
    { type: 'control', name: 'Control layers', add: 'Add a ControlNet layer', empty: 'No control layers.' },
    { type: 'reference', name: 'References', add: 'Add a reference image', empty: '' },
    { type: 'raster', name: 'Raster layers', add: 'Add a paintable image layer', empty: 'No raster layers.' },
  ];
  const ibtn = (icon, title, on, fn) => {
    const b = App.el('button', { class: 'ibtn' + (on ? '' : ' off'), title, onclick: e => { e.stopPropagation(); fn(); } });
    b.innerHTML = ICONS[icon];
    return b;
  };

  /* ---------- thumbnails ---------- */
  const TW = 46, TH = 34;
  let thumbChecker = null;
  const thumbKey = L => [L.ver, L.canvas.width, L.canvas.height, App.procValid(L), L.color, L.type].join('|');
  function drawThumb(L, cv) {
    const x = cv.getContext('2d');
    if (!thumbChecker) {
      const c = App.makeCanvas(8, 8), cx = c.getContext('2d');
      cx.fillStyle = '#2f2f2f'; cx.fillRect(0, 0, 8, 8); cx.fillStyle = '#272727'; cx.fillRect(0, 0, 4, 4); cx.fillRect(4, 4, 4, 4);
      thumbChecker = x.createPattern(c, 'repeat');
    }
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.fillStyle = L.type === 'control' ? '#111' : thumbChecker;
    x.fillRect(0, 0, cv.width, cv.height);
    const r = App.layerBounds(L);
    L._thumbKey = thumbKey(L);
    if (!r) return;
    const src = L.type === 'control' && App.procValid(L) ? L.proc.canvas : L.canvas;
    const k = Math.min(cv.width / r.w, cv.height / r.h);
    const w = r.w * k, h = r.h * k;
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, r.x - L.x, r.y - L.y, r.w, r.h, (cv.width - w) / 2, (cv.height - h) / 2, w, h);
  }
  // thumbnails follow painting, transforms, preprocessing and undo without rebuilding the list
  setInterval(() => {
    for (const cv of $$('#layerList canvas.thumb')) {
      const L = App.layers.find(l => l.id === +cv.dataset.id);
      if (L && !App.isDragging() && L._thumbKey !== thumbKey(L)) drawThumb(L, cv);
    }
  }, 400);

  function layerRow(L) {
    const nm = App.el('span', { class: 'nm', title: 'Double-click to rename' }, L.name);
    if (L.type === 'control' && L.model) nm.append(App.el('small', null, (L.preprocessor && L.preprocessor !== 'none' ? L.preprocessor + ' · ' : '') + L.model.replace(/\.[^.]+$/, '')));
    if (L.type === 'raster' && L.blend && L.blend !== 'normal') nm.append(App.el('small', null, L.blend));
    // generated raster layers: their seed, and (with Random off) a button that sets it as the seed to use
    if (L.type === 'raster' && L.gen && L.gen.seed != null) {
      const sm = App.el('small', { class: 'lyseed' }, `seed ${L.gen.seed}`);
      if (!App.settings.random_seed) {
        const cur = +App.settings.seed === +L.gen.seed;
        sm.append(App.el('button', { class: 'lyseedbtn' + (cur ? ' cur' : ''), title: cur ? 'This is the seed set now' : `Use seed ${L.gen.seed} for the next generation`,
          onclick: e => {
            e.stopPropagation();
            App.settings.seed = L.gen.seed;
            const f = $('[data-s=seed]'); if (f) f.value = L.gen.seed;
            App.saveStateSoon(); App.layersChanged();
            App.toast(`Seed ${L.gen.seed} set.`, 1800);
          } }, cur ? '✓ in use' : '↺ use seed'));
      }
      nm.append(sm);
    }
    nm.addEventListener('dblclick', e => {
      e.stopPropagation();
      const inp = App.el('input', { type: 'text', value: L.name });
      nm.textContent = ''; nm.append(inp); inp.focus(); inp.select();
      const done = () => { L.name = inp.value.trim() || L.name; renderList(); };
      inp.addEventListener('blur', done);
      inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') inp.blur(); ev.stopPropagation(); });
    });
    const cv = App.el('canvas', { class: 'thumb', width: TW * 2, height: TH * 2 });
    cv.dataset.id = L.id;
    drawThumb(L, cv);
    const used = App.isUsed(L);
    const selected = App.isSelected(L) && App.selected().length > 1;
    const row = App.el('div', { class: 'layer' + (L.id === App.activeId ? ' active' : '') + (selected ? ' selected' : '') + (L.visible ? '' : ' hiddenL') + (L.type !== 'raster' && !used ? ' disabledL' : ''),
      title: 'Click: select · Ctrl+click: add / remove · Shift+click: range · right-click: menu' + (L.gen && L.gen.positive ? '\n\nPrompt: ' + L.gen.positive : '') });
    row.dataset.id = L.id;
    row.append(ibtn(L.visible ? 'eye' : 'eyeOff', L.type === 'raster' ? 'Show / hide (hidden raster layers are not used)' : 'Show / hide on the canvas (does not change whether it is used)', L.visible,
      () => { App.pushDocUndo(); L.visible = !L.visible; App.layersChanged(); }));
    row.append(L.type === 'raster' ? App.el('span', { style: 'width:24px' })
      : ibtn('power', used ? 'Enabled: used for generation. Click to disable.' : 'Disabled: ignored for generation. Click to enable.', used,
        () => { App.pushDocUndo(); L.enabled = !used; App.layersChanged(); }));
    row.append(cv, nm);
    row.addEventListener('click', e => App.selectLayer(L, e));
    row.addEventListener('pointerenter', () => App.setHoverLayer && App.setHoverLayer(L));
    row.addEventListener('pointerleave', () => { if (App.hoverLayer === L) App.setHoverLayer(null); });
    row.addEventListener('contextmenu', e => { e.preventDefault(); if (!App.isSelected(L)) App.selectLayer(L, {}); App.layerMenu(e.clientX, e.clientY); });
    if (L.type !== 'region') return row;
    const wrap = App.el('div', { class: 'layerwrap' + (L.id === App.activeId ? ' active' : '') });
    wrap.append(row, regionPrompts(L));
    return wrap;
  }

  /* a regional layer's prompts live right under its row (typing there does not select or re-render) */
  function grow(ta, lines) {           // grows with its text up to `lines` lines, then scrolls
    const fit = () => {
      const cs = getComputedStyle(ta), lh = parseFloat(cs.lineHeight) || 16;
      const max = lines * lh + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2;
      ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, max) + 'px';
    };
    ta.addEventListener('input', fit);
    requestAnimationFrame(fit);
    return ta;
  }
  function regionPrompts(L) {
    const box = App.el('div', { class: 'regprompts' + (App.isUsed(L) ? '' : ' disabledL') });
    for (const ev of ['click', 'pointerdown', 'mousedown', 'dblclick', 'contextmenu']) box.addEventListener(ev, e => e.stopPropagation());
    const ta = grow(App.el('textarea', { rows: 1, spellcheck: false, 'data-aihelp': '', value: L.prompt || '', class: 'regpos',
      placeholder: 'Regional prompt – what goes in the painted area', title: 'Positive prompt for the area painted on this layer' }), 4);
    ta.addEventListener('input', () => { L.prompt = ta.value; App.saveStateSoon && App.saveStateSoon(); });
    box.append(ta);
    const negOn = L.negOn || !!(L.negative || '').trim();
    if (negOn) {
      const tn = grow(App.el('textarea', { rows: 1, spellcheck: false, 'data-aihelp': '', value: L.negative || '', class: 'regneg',
        placeholder: 'Regional negative – what should NOT be in it', title: 'Negative prompt that only applies inside this region' }), 4);
      tn.addEventListener('input', () => { L.negative = tn.value; App.saveStateSoon && App.saveStateSoon(); });
      const x = App.el('button', { class: 'mini regx', title: 'Remove the negative prompt from this region',
        onclick: e => { e.preventDefault(); App.pushLayerUndo && App.pushLayerUndo(L); L.negative = ''; L.negOn = false; renderList(); App.saveStateSoon(); } }, '×');
      box.append(App.el('div', { class: 'regnegrow' }, tn, x));
    } else {
      box.append(App.el('button', { class: 'mini regaddneg', title: 'Add a negative prompt that only applies inside this region',
        onclick: e => { e.preventDefault(); L.negOn = true; renderList(); setTimeout(() => { const t = $(`.layerwrap [data-rid="${L.id}"] .regneg`); if (t) t.focus(); }, 60); } }, '+ negative'));
    }
    box.dataset.rid = L.id;
    return box;
  }

  /* References group: the reference pictures (with Auto-ref and Head swap) of the Canvas tab. Its body is the
     #refHost block, which is never rebuilt or moved while it is in the list - so a field being typed in keeps
     its focus when the layer list re-renders. In the other tabs #refHost goes back to the "Image references" panel. */
  let refGrp = null;
  function refGroup(collapsed) {
    if (!refGrp) {
      refGrp = App.el('div', { class: 'lgroup lgref' });
      refGrp.append(App.el('div', { class: 'lghead', title: 'Click to fold / unfold' }), App.el('div', { class: 'lgbody' }));
      refGrp.firstChild.addEventListener('click', () => {
        App.ui.collapsedGroups = App.ui.collapsedGroups || {};
        App.ui.collapsedGroups.reference = !App.ui.collapsedGroups.reference;
        refGroup(App.ui.collapsedGroups); App.saveStateSoon();
      });
    }
    const head = refGrp.firstChild, refs = App.refs || [], on = refs.filter(r => r.enabled).length;
    refGrp.classList.toggle('collapsed', !!collapsed.reference);
    head.textContent = '';
    head.append(App.el('span', { class: 'caret' }, collapsed.reference ? '▸' : '▾'),
      App.el('span', { class: 'lgname' }, 'References'),
      App.el('span', { class: 'lgcount' }, refs.length ? `(${on === refs.length ? refs.length : on + '/' + refs.length})` : ''),
      App.el('span', { class: 'spacer' }));
    if (refs.length) head.append(ibtn('power', on ? 'Disable all references' : 'Enable all references', !!on,
      () => { refs.forEach(r => { r.enabled = !on; }); App.renderRefs(); App.saveStateSoon(); }));
    head.append(ibtn('plus', 'Add a reference image', true, () => {
      if (App.ui && App.ui.collapsedGroups) delete App.ui.collapsedGroups.reference;
      $('#fileRef').click();
    }));
    return refGrp;
  }
  App.homeRefs = function () {
    const host = $('#refHost'); if (!host) return;
    if (App.mode() === 'canvas') {
      const body = refGroup((App.ui && App.ui.collapsedGroups) || {}).lastChild;
      if (host.parentElement !== body) body.append(host);
      if (!refGrp.isConnected) renderList();
    } else if (host.parentElement !== $('#refPanel')) $('#refPanel').append(host);
  };
  App.refGroupHead = () => { if (refGrp) refGroup((App.ui && App.ui.collapsedGroups) || {}); };

  function renderList() {
    const list = $('#layerList');
    const collapsed = (App.ui && App.ui.collapsedGroups) || {};
    const rg = refGroup(collapsed);
    for (const ch of [...list.children]) if (ch !== rg) ch.remove();
    let before = true;
    for (const G of GROUPS) {
      if (G.type === 'reference') {
        if (!rg.isConnected) list.append(rg);
        before = false;
        continue;
      }
      const members = App.layers.filter(L => L.type === G.type).reverse();       // top first
      const grp = App.el('div', { class: 'lgroup' + (collapsed[G.type] ? ' collapsed' : '') });
      const head = App.el('div', { class: 'lghead', title: 'Click to fold / unfold' },
        App.el('span', { class: 'caret' }, collapsed[G.type] ? '▸' : '▾'),
        App.el('span', { class: 'lgname' }, G.name),
        App.el('span', { class: 'lgcount' }, members.length ? `(${members.length})` : ''),
        App.el('span', { class: 'spacer' }));
      if (members.length) {
        const anyVis = members.some(L => L.visible);
        head.append(ibtn(anyVis ? 'eye' : 'eyeOff', anyVis ? 'Hide all in this group' : 'Show all in this group', anyVis,
          () => { App.pushDocUndo(); members.forEach(L => { L.visible = !anyVis; }); App.layersChanged(); }));
        if (G.type !== 'raster') {
          const anyOn = members.some(L => L.enabled !== false);
          head.append(ibtn('power', anyOn ? 'Disable all in this group' : 'Enable all in this group', anyOn,
            () => { App.pushDocUndo(); members.forEach(L => { L.enabled = !anyOn; }); App.layersChanged(); }));
        }
      }
      const addBtn = ibtn('plus', G.add, true, () => {
        if (App.ui && App.ui.collapsedGroups) delete App.ui.collapsedGroups[G.type];
        App.addLayer(App.newLayer(G.type));
      });
      addBtn.dataset.add = G.type;
      head.append(addBtn);
      head.addEventListener('click', () => {
        App.ui.collapsedGroups = App.ui.collapsedGroups || {};
        App.ui.collapsedGroups[G.type] = !App.ui.collapsedGroups[G.type];
        renderList(); App.saveStateSoon();
      });
      const body = App.el('div', { class: 'lgbody' });
      body.dataset.empty = G.empty;
      for (const L of members) body.append(layerRow(L));
      grp.append(head, body);
      if (before && rg.isConnected) list.insertBefore(grp, rg); else list.append(grp);
    }
    if (App.mode() === 'canvas' && $('#refHost') && $('#refHost').parentElement !== rg.lastChild) rg.lastChild.append($('#refHost'));
  }

  function rangeRow(label, L, key, min, max, step, fmt) {
    const o = App.el('output', null, fmt ? fmt(L[key]) : String(L[key]));
    const inp = App.el('input', { type: 'range', min, max, step, value: L[key] });
    inp.addEventListener('input', () => { L[key] = +inp.value; o.textContent = fmt ? fmt(L[key]) : String(L[key]); App.requestRender(); });
    return App.el('label', null, label, inp, o);
  }
  function selectRow(label, L, key, options, groups, after) {
    const sel = App.el('select');
    const add = (parent, v, text) => parent.append(App.el('option', { value: v }, text == null ? v : text));
    for (const o of options) add(sel, o.value == null ? o : o.value, o.text);
    for (const [gname, items] of Object.entries(groups || {})) {
      if (!items.length) continue;
      const og = App.el('optgroup', { label: gname });
      for (const it of items) add(og, it);
      sel.append(og);
    }
    if (L[key] && !Array.from(sel.options).some(o => o.value === L[key])) add(sel, L[key], L[key] + ' (missing)');
    sel.value = L[key];
    sel.addEventListener('change', () => { L[key] = sel.value; if (after) after(); App.requestRender(); });
    return App.el('label', null, label, sel);
  }
  const pct = v => Math.round(v * 100) + '%';

  App.renderLayerProps = function () {
    renderProps();
    const L = App.active(), box = $('#layerProps'), n = App.selected().length;
    if (L && n > 1) box.prepend(App.el('div', { class: 'note' }, `${n} layers selected – the buttons and the right-click menu act on all of them; the settings below are "${L.name}"'s.`));
    if (L && (L.type === 'raster' || L.gen)) {
      box.append(App.el('div', { class: 'subhead' }, 'Generation'), App.genInfoBox(L));
    }
  };
  function renderProps() {
    const box = $('#layerProps');
    box.textContent = '';
    const L = App.active();
    if (!L) { box.append(App.el('div', { class: 'note' }, 'No layer selected.')); return; }
    box.append(rangeRow('Opacity', L, 'opacity', 0, 1, 0.01, pct));
    const btns = App.el('div', { class: 'btnrow' });
    const m = App.models;
    if (L.type === 'raster') {
      const bl = App.optionSelect(BLEND_MODES, L.blend || 'normal', v => { L.blend = v; App.requestRender(); }, 'Blending mode');
      box.append(App.el('label', null, 'Blending', bl));
      const sc = App.el('input', { type: 'number', min: 5, max: 800, step: 5, value: 50, title: 'Scale in percent' });
      box.append(App.el('label', null, 'Scale %', sc));
      btns.append(
        App.el('button', { title: 'Resize the layer content by the percentage above', onclick: () => App.scaleLayer(L, (+sc.value || 100) / 100) }, 'Apply scale'),
        App.el('button', { title: 'Resize the layer content so it fits inside the bounding box', onclick: () => App.scaleLayer(L, 'fit') }, 'Fit to box'),
        App.el('button', { title: 'Use this layer as a ControlNet guide image', onclick: () => App.convertToControl(L) }, 'To ControlNet'));
    }
    if (L.type === 'inpaint') {
      box.append(colorRow(L), App.el('div', { class: 'note' }, 'Paint where the image should be regenerated. Softer / more transparent strokes change less when soft inpainting is on.'));
    }
    if (L.type === 'region') {
      box.append(App.el('div', { class: 'note' }, 'The prompts for this region are in the layer list, under its row.'));
      box.append(rangeRow('Strength', L, 'strength', 0, 2, 0.05), colorRow(L));
      box.append(regionRef(L));
      const rv = App.regionView;
      box.append(App.el('div', { class: 'subhead' }, 'Final region masks'),
        App.el('div', { class: 'btnrow' }, App.el('button', { class: rv.on ? 'primary' : '', onclick: () => App.toggleRegionView() },
          rv.on ? 'Hide final regions' : 'Show final regions')),
        App.el('div', { class: 'note', id: 'regionStats' }, App.regionStatsText()));
    }
    if (L.type === 'control') {
      // Anima has no regular ControlNets: only its LLLite model patches (AnyTest, lineart, depth …) apply
      const anima = App.settings.family === 'anima', patches = m.model_patches || [];
      const krea2 = App.settings.family === 'krea2';
      // Krea 2: Control LoRAs from models/loras (comfyui-krea2-controlnet); likely ones first
      const k2Likely = (m.loras || []).filter(n => /control/i.test(n) && !/krea2_(identity|general)_edit/i.test(n));
      const animaPatches = patches.filter(n => /anima|lllite/i.test(n));
      const animaCn = (m.controlnets || []).filter(n => /lllite/i.test(n) && /anima/i.test(n));   // kohya's Anima-LLLite pack
      const animaVace = (m.controlnets || []).filter(n => /vace/i.test(n));                       // Anima VACE ControlNets (depth …)
      const vaceOn = anima && /vace/i.test(L.model || '');
      const models = krea2 ? { 'Krea 2 Control LoRAs': k2Likely, 'Other LoRAs': (m.loras || []).filter(n => !k2Likely.includes(n)) }
        : anima ? { 'Anima VACE ControlNet': animaVace, 'Anima ControlNet (model patches)': animaPatches.length ? animaPatches : patches, 'Anima LLLite in models/controlnet': animaCn }
        : { 'ControlNet': m.controlnets || [], 'Model patches (LLLite etc.)': patches };
      box.append(
        selectRow('Control model', L, 'model', [{ value: '', text: '— choose —' }], models, () => {
          // VACE Depth: a depth map from Depth Anything V2 (as recommended), unless the layer already has a preprocessor
          if (anima && /vace/i.test(L.model) && /depth/i.test(L.model) && (!L.preprocessor || L.preprocessor === 'none')) {
            const dav2 = (m.preprocessors || []).find(n => /depthanythingv2/i.test(n)) || (m.preprocessors || []).find(n => /depth_?anything/i.test(n));
            if (dav2) L.preprocessor = dav2;
          }
          App.renderLayerProps();
        }),
        selectRow('Preprocessor', L, 'preprocessor', m.preprocessors || ['none'], null, () => { App.renderLayerProps(); App.requestRender(); }),
        rangeRow('Strength', L, 'strength', 0, 2, 0.05));
      if (!krea2) box.append(rangeRow('Start', L, 'start', 0, 1, 0.01, pct), rangeRow('End', L, 'end', 0, 1, 0.01, pct));
      if (krea2) {
        const inv = App.el('input', { type: 'checkbox', checked: !!L.invert });
        inv.addEventListener('change', () => { L.invert = inv.checked; });
        box.append(App.el('label', { class: 'chk', title: 'The depth LoRA wants near = white. Tick this only if the depth map shows near things dark.' }, inv, 'Invert the control picture'));
      }
      if (!anima && !krea2 && (m.union_types || []).length) box.append(selectRow('Union type', L, 'union_type', ['auto'].concat(m.union_types.filter(t => t !== 'auto'))));
      const chk = App.el('input', { type: 'checkbox', checked: L.limit });
      chk.addEventListener('change', () => { L.limit = chk.checked; });
      if (!krea2 && !vaceOn) box.append(App.el('label', { class: 'chk' }, chk, 'Only affect the area this layer covers'));
      box.append(
        App.el('label', null, 'Display', App.optionSelect([['auto', 'Auto (screen for lineart / canny / depth)'], ['screen', 'Screen, 70%'], ['normal', 'Normal']],
          L.display === 'overlay' ? 'screen' : (L.display || 'auto'), v => { L.display = v; App.requestRender(); })));
      const st = L.preprocessor === 'none' ? 'Shown as painted: no preprocessor.'
        : L.procBusy ? 'Preprocessing in ComfyUI…'
        : App.procValid(L) ? 'Showing the preprocessed map; it is what gets sent to ComfyUI.'
        : (L.procErr && L.procErr.ver === L.ver && L.procErr.canvasRef === L.canvas && L.procErr.pre === L.preprocessor) ? 'Preprocessing failed: ' + L.procErr.msg
        : !m.connected ? 'Connect ComfyUI to see the preprocessed map.' : 'Waiting to preprocess…';
      box.append(App.el('div', { class: 'note' + (L.procBusy ? ' busy' : '') }, st));
      if (krea2) box.append(App.el('div', { class: 'note' },
        'Krea 2 uses Control LoRAs (models/loras) through comfyui-krea2-controlnet' + (m.connected && !m.krea2control ? ' – install it: File › Model Manager › Node packs.' : '.') +
        ' Depth LoRA: preprocessor Depth Anything (V2), a photo or render with real perspective works best; the map is sent as grayscale, near = white. ' +
        'One control layer per picture; it acts on every step (no Start / End) and on the whole picture. Strength below 1 loosens the structure, above 1 tightens it.'));
      if (vaceOn) box.append(App.el('div', { class: 'note' },
        'Anima VACE ControlNet (TaihoC, trained on Anima Base V1.0; non-commercial licence) through the Anima VACE fork of ComfyUI-Advanced-ControlNet' +
        (m.connected && !m.acn_anima ? ' – install it: File › Model Manager › Node packs.' : '.') +
        ' Depth: preprocessor Depth Anything V2 (recommended; other depth maps should work too) or a loaded depth picture. ' +
        'Strength 1 = as trained; lower loosens the structure. Start / End apply; it acts on the whole picture.'));
      else if (App.settings.family === 'anima') box.append(App.el('div', { class: 'note' },
        'Anima uses VACE ControlNets (models/controlnet, e.g. VACE Depth) and ControlNet-LLLite patches from models/model_patches; regular ControlNets are hidden' + (m.connected && !m.anima_lllite ? ' – this ComfyUI has no Apply Anima LLLite node yet, update it.' : '.') +
        ' Start / End apply; area limiting does not.'));
      btns.append(
        App.el('button', { onclick: () => App.pickImage(img => App.drawImageToLayer(L, img)) }, 'Load image…'),
        App.el('button', { title: 'Copy the visible raster layers into this layer', onclick: () => {
          App.pushUndo(L);
          for (const r of App.layers) {
            if (r.type !== 'raster' || !r.visible) continue;
            App.ensureRect(L, r.x, r.y, r.x + r.canvas.width, r.y + r.canvas.height);
            L.ctx.globalAlpha = r.opacity; L.ctx.drawImage(r.canvas, r.x - L.x, r.y - L.y);
          }
          L.ctx.globalAlpha = 1; App.requestRender();
        } }, 'From canvas'));
    }
    if (L.type === 'inpaint' || L.type === 'region') {
      btns.append(App.el('button', { title: 'Fill the bounding box area on this layer', onclick: () => {
        const b = App.bbox;
        App.pushUndo(L); App.ensureRect(L, b.x, b.y, b.x + b.w, b.y + b.h);
        L.ctx.fillStyle = L.color; L.ctx.fillRect(b.x - L.x, b.y - L.y, b.w, b.h); App.requestRender();
      } }, 'Fill box'));
    }
    btns.append(App.el('button', { onclick: () => { App.pushUndo(L); L.ctx.clearRect(0, 0, L.canvas.width, L.canvas.height); App.requestRender(); } }, 'Clear'));
    box.append(btns);
    if (App.adj && App.adj.id !== L.id) { App.adj = null; App.requestRender(); }    // pending adjustment of another layer
    if (App.bgfix && App.bgfix.id !== L.id) { App.bgfix = null; App.requestRender(); }  // another layer's preview
    if (L.type === 'raster' && App.renderAdjust) App.renderAdjust(box, L);
    if (L.type === 'raster' && App.renderBgfix) App.renderBgfix(box, L);
  }


  /* A region's reference image: only a "+ Reference image" button until you add one; then the picture
     (load / from box), the IP-Adapter and the same influence controls as Image references. */
  function regionRef(L) {
    const E = App.el, wrap = E('div', { class: 'regionrefbox' });
    const ipa = (App.fam().features || {}).reference === 'ipadapter';
    if (!L.ref && !L.refOn) {
      wrap.append(E('div', { class: 'btnrow' }, E('button', { title: ipa ? 'Guide this region with a picture (IP-Adapter, only inside the painted area)'
        : 'Per-region references use IP-Adapter: SDXL / Illustrious / V-pred models', onclick: () => { L.refOn = true; App.renderLayerProps(); } }, '+ Reference image')));
      return wrap;
    }
    wrap.append(E('div', { class: 'subhead' }, 'Reference image for this region',
      E('button', { class: 'mini subx', title: 'Remove the reference image from this region',
        onclick: () => { App.pushLayerUndo && App.pushLayerUndo(L); L.ref = null; L.refOn = false; App.renderLayerProps(); App.saveStateSoon(); } }, '×')));
    const thumb = L.ref ? E('img', { src: L.ref, title: 'Click to view full size', onclick: () => App.viewImage(L.ref, `${L.name} – reference`) })
      : E('div', { class: 'empty' }, 'no picture yet');
    const col = E('div', { class: 'col' });
    col.append(E('div', { class: 'btnrow' },
      E('button', { title: 'Load a picture from a file', onclick: () => App.pickImage((img, src) => { L.ref = src; App.renderLayerProps(); App.saveStateSoon(); }) }, L.ref ? 'Replace…' : 'Load image…'),
      E('button', { title: 'Use what is inside the bounding box (visible raster layers)',
        onclick: () => {
          const c = App.layers.some(l => l.type === 'raster' && l.visible && App.layerBounds(l)) && App.boxPicture(App.bbox);
          if (!c) { App.toast('Nothing visible inside the box.'); return; }
          L.ref = c.toDataURL('image/png'); App.renderLayerProps(); App.saveStateSoon();
        } }, 'From box')));
    if (ipa) col.append(...App.ipaPicker(L, { ipa: 'ref_ipa', clipv: 'ref_clipv', enc: 'ref_enc' }, App.renderLayerProps));
    wrap.append(E('div', { class: 'regionref' }, thumb, col));
    if (ipa) wrap.append(App.ipaControls(L, { mode: 'ref_mode', weight: 'ref_weight', ws: 'ref_w_style', wc: 'ref_w_comp', start: 'ref_start', end: 'ref_end' }, App.renderLayerProps));
    wrap.append(E('div', { class: 'note' }, ipa
      ? 'Applied through IP-Adapter only inside the painted area – with or without a regional prompt.'
      : `Per-region references use IP-Adapter: they work with SDXL / Illustrious / V-pred models, not ${App.fam().label}.`));
    return wrap;
  }

  function colorRow(L) {
    const inp = App.el('input', { type: 'color', value: L.color });
    inp.addEventListener('change', () => {
      L.color = inp.value;              // recolour what is already painted
      L.ctx.save(); L.ctx.globalCompositeOperation = 'source-in'; L.ctx.fillStyle = L.color;
      L.ctx.fillRect(0, 0, L.canvas.width, L.canvas.height); L.ctx.restore();
      App.layersChanged();
    });
    return App.el('label', null, 'Colour', inp);
  }

  /* Draw an image into a layer, centred on the bounding box and scaled down to fit it if larger. */
  App.drawImageToLayer = function (L, img, fit) {
    App.pushUndo(L);
    const b = App.bbox;
    let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (fit === undefined) fit = w > b.w || h > b.h;
    if (fit) { const k = Math.min(b.w / w, b.h / h); w = Math.round(w * k); h = Math.round(h * k); }
    const x = Math.round(b.x + (b.w - w) / 2), y = Math.round(b.y + (b.h - h) / 2);
    App.ensureRect(L, x, y, x + w, y + h);
    L.ctx.imageSmoothingQuality = 'high';
    L.ctx.drawImage(img, x - L.x, y - L.y, w, h);
    App.requestRender();
  };

  /* Resample a layer's content: k = factor, or 'fit' to fit inside the bounding box. */
  App.scaleLayer = function (L, k) {
    const t = App.layerBounds(L);
    if (!t) { App.toast('This layer is empty.'); return; }
    const b = App.bbox;
    let cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    if (k === 'fit') { k = Math.min(b.w / t.w, b.h / t.h); cx = b.x + b.w / 2; cy = b.y + b.h / 2; }
    k = Math.min(k, MAX_LAYER / t.w, MAX_LAYER / t.h);
    const w = Math.max(1, Math.round(t.w * k)), h = Math.max(1, Math.round(t.h * k));
    App.pushUndo(L);
    const c = App.makeCanvas(w, h), x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(L.canvas, t.x - L.x, t.y - L.y, t.w, t.h, 0, 0, w, h);
    App.setLayerCanvas(L, c, cx - w / 2, cy - h / 2);
    App.requestRender();
  };

  function activeIndex() { return App.layers.findIndex(l => l.id === App.activeId); }

  /* ---------- reordering by dragging (like the side-panel sections) ----------
     Press a layer and drag: it lifts out and follows the pointer, a dashed slot shows where it lands and
     the other layers slide out of the way. With several layers selected, all selected layers of the same
     kind move together. Layers stay in their own group (raster, region, control, inpaint). */
  let justDragged = false;
  const elOf = id => { const r = $(`#layerList .layer[data-id="${id}"]`); return r ? (r.closest('.layerwrap') || r) : null; };
  function startLayerDrag(L, e0) {
    const list = $('#layerList'), z = App.Z();
    const group = App.layers.filter(l => l.type === L.type);
    const moving = (App.isSelected(L) ? App.selected().filter(l => l.type === L.type) : [L]);
    const lead = elOf(L.id); if (!lead) return;
    const body = lead.parentNode;
    const r0 = lead.getBoundingClientRect(), grabY = e0.clientY - r0.top;
    const slot = App.el('div', { class: 'lyslot' });
    slot.style.height = r0.height / z + 'px';
    body.insertBefore(slot, lead);
    const rest = moving.filter(l => l !== L).map(l => elOf(l.id)).filter(Boolean);
    rest.forEach(el => el.classList.add('lycollapsed'));
    Object.assign(lead.style, { position: 'fixed', left: r0.left / z + 'px', top: r0.top / z + 'px', width: r0.width / z + 'px', margin: 0, zIndex: 9000 });
    lead.classList.add('lydragging');
    if (moving.length > 1) lead.append(App.el('span', { class: 'lycount' }, String(moving.length)));
    document.body.classList.add('secdrag');
    requestAnimationFrame(() => lead.classList.add('lifted'));
    const others = () => [...body.children].filter(x => x !== lead && x !== slot && !rest.includes(x) && x.offsetParent !== null);
    function flip(fn) {
      const ol = others(), before = new Map(ol.map(o => [o, o.getBoundingClientRect().top]));
      fn();
      for (const o of ol) {
        const dy = before.get(o) - o.getBoundingClientRect().top;
        if (!dy) continue;
        o.style.transition = 'none'; o.style.transform = `translateY(${dy}px)`;
        requestAnimationFrame(() => { o.style.transition = 'transform .16s ease'; o.style.transform = ''; });
      }
    }
    let lastY = e0.clientY, scrollTimer = null;
    const scroller = (() => { let e = list; while (e && e !== document.body) { if (e.scrollHeight > e.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(e).overflowY)) return e; e = e.parentElement; } return null; })();
    function place(y) {
      lead.style.top = (y - grabY) / z + 'px';
      const mid = y - grabY + r0.height / 2;
      let target = null;
      for (const o of others()) { const r = o.getBoundingClientRect(); if (mid < r.top + r.height / 2) { target = o; break; } }
      const next = (() => { let n = slot.nextElementSibling; while (n && (n === lead || rest.includes(n))) n = n.nextElementSibling; return n; })();
      if (target ? next !== target : next !== null) flip(() => body.insertBefore(slot, target));
    }
    const move = ev => {
      lastY = ev.clientY; place(ev.clientY);
      clearInterval(scrollTimer);
      if (scroller) {
        const br = scroller.getBoundingClientRect();
        if (ev.clientY < br.top + 30 || ev.clientY > br.bottom - 30) {
          const dir = ev.clientY < br.top + 30 ? -1 : 1;
          scrollTimer = setInterval(() => { scroller.scrollTop += dir * 12; place(lastY); }, 16);
        }
      }
    };
    const up = () => {
      clearInterval(scrollTimer);
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      // the group's new order, top first: the rows as they are now, the moved layers at the slot
      const order = [];
      for (const ch of body.children) {
        if (ch === slot) { order.push(...moving.slice().sort((a, b) => App.layers.indexOf(b) - App.layers.indexOf(a))); continue; }
        if (ch === lead || rest.includes(ch)) continue;
        const id = +(ch.querySelector('.layer') || ch).dataset.id, l = group.find(x => x.id === id);
        if (l) order.push(l);
      }
      const sr = slot.getBoundingClientRect();
      lead.classList.remove('lifted'); lead.classList.add('settling');
      lead.style.top = sr.top / z + 'px'; lead.style.left = sr.left / z + 'px';
      setTimeout(() => {
        document.body.classList.remove('secdrag');
        const old = group.map(l => l.id).join(), now = order.slice().reverse().map(l => l.id).join();
        if (order.length === group.length && old !== now) {
          App.pushDocUndo();
          const bottomFirst = order.slice().reverse();
          let k = 0;
          App.layers = App.layers.map(l => l.type === L.type ? bottomFirst[k++] : l);
          App.saveStateSoon && App.saveStateSoon();
        }
        App.layersChanged();
      }, 170);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }

  App.initLayerPanel = function () {
    const list = $('#layerList');
    // the seed buttons follow the Random checkbox and the seed field
    for (const sel of ['[data-s=random_seed]', '[data-s=seed]']) {
      const f = $(sel); if (f) f.addEventListener(sel.includes('random') ? 'change' : 'change', () => setTimeout(() => { if (App.mode() === 'canvas') App.layersChanged(); }));
    }
    list.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const row = e.target.closest('.layer');
      if (!row || e.target.closest('button, input, textarea, select, .regprompts')) return;
      const L = App.layers.find(l => l.id === +row.dataset.id); if (!L) return;
      const x0 = e.clientX, y0 = e.clientY;
      const mv = ev => {
        if (Math.abs(ev.clientY - y0) < 5 && Math.abs(ev.clientX - x0) < 5) return;
        stop();
        justDragged = true;
        startLayerDrag(L, ev);
      };
      const stop = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', stop); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', stop);
    });
    // the click that ends a drag does not change the selection
    list.addEventListener('click', e => { if (justDragged) { justDragged = false; e.stopPropagation(); e.preventDefault(); } }, true);
    list.addEventListener('contextmenu', e => { if (!e.target.closest('.layer, .regprompts')) { e.preventDefault(); App.layerMenu(e.clientX, e.clientY); } });
  };
})();

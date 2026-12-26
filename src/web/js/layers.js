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
     always the next unused number. Names are free: what identifies a layer is its [ID]. */
  App.nextLayerName = function (type) {
    const base = type === 'raster' ? 'Layer' : TYPE_LABEL[type];
    const rx = new RegExp('^' + base + ' (\\d+)$');
    let max = 0;
    for (const l of App.layers) { const m = rx.exec(l.name || ''); if (m) max = Math.max(max, +m[1]); }
    return `${base} ${max + 1}`;
  };
  /* The layer's ID, 4 digits, shown as [4711] in front of the name. It never changes: a PSD layer finds its saved data
     (seed, regional prompt …) by it. Random, so an ID left over in an old PSD is not taken by a new layer. */
  const CODE = /^\d{4}$/;
  function newCode(used) {
    let c; do c = String(1000 + Math.floor(Math.random() * 9000)); while (used.has(c) && used.size < 8900);
    return c;
  }

  /* ---------- groups (raster, inpaint and region layers) ----------
     App.groups: {id, type, name, hid, off, collapsed}; a layer belongs to one through L.gid. L.visible / L.enabled are
     always what counts, everywhere in the app. Hiding a group switches its layers off and remembers each one's own state
     (L.gv, L.ge = as it was); a layer shown again inside a hidden group is an exception and stays shown. Showing the
     group gives every layer its own state back. Disabling a group works the same way. */
  const GROUPABLE = { raster: 'Raster', inpaint: 'Inpaint', region: 'Region' };
  App.groupOf = L => (L && L.gid && (App.groups || []).find(g => g.id === L.gid)) || null;
  const membersOf = g => App.layers.filter(l => l.gid === g.id);
  App.makeGroup = function (type, name, opts) {
    return Object.assign({ id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), type, name, hid: false, off: false, collapsed: false }, opts || {});
  };
  function groupName(type, want, self) {              // one name per kind: the PSD tells groups apart by it
    const used = new Set((App.groups || []).filter(g => g.type === type && g !== self).map(g => g.name));
    if (want && !used.has(want)) return want;
    const base = want || 'Group'; let i = want ? 2 : 1;
    while (used.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  }
  /* the layer's own state, as if it were in no group */
  App.ungroupedProps = function (L, o) {
    const g = App.groupOf(L);
    if (g && g.hid && !L.visible && L.gv !== false) o.visible = true;
    if (g && g.off && L.enabled === false && L.ge !== false) o.enabled = true;
    delete o.gid; delete o.gv; delete o.ge;
    return o;
  };
  const leave = L => { App.ungroupedProps(L, L); };
  function join(L, g) {
    if (L.gid === g.id || L.type !== g.type) return;
    leave(L); L.gid = g.id;
    if (g.hid) { L.gv = L.visible; L.visible = false; }
    if (g.off) { L.ge = L.enabled !== false; L.enabled = false; }
  }
  function setGroup(g, key, on) {                     // key: 'hid' or 'off'
    if (!!g[key] === on) return;
    g[key] = on;
    const [now, own] = key === 'hid' ? ['visible', 'gv'] : ['enabled', 'ge'];
    for (const L of membersOf(g)) {
      if (on) { L[own] = L[now] !== false; L[now] = false; }
      else { L[now] = L[now] !== false || L[own] !== false; delete L[own]; }
    }
  }
  const done = () => { App.pristine = false; App.layersChanged(); App.saveStateSoon && App.saveStateSoon(); };
  App.toggleGroup = (g, key) => { App.pushDocUndo(); setGroup(g, key, !g[key]); done(); };
  /* a new group of the given layers (or an empty one), ready to be named */
  App.newGroup = function (type, list) {
    App.pushDocUndo();
    const g = App.makeGroup(type, groupName(type));
    App.groups.push(g);
    for (const L of list || []) join(L, g);
    if (App.ui && App.ui.collapsedGroups) delete App.ui.collapsedGroups[type];
    done(); renameGroup(g);
    return g;
  };
  App.groupSelected = function () {
    const sel = App.selected().filter(l => GROUPABLE[l.type]);
    if (!sel.length) { App.toast('Select raster, inpaint or region layers to group.'); return; }
    const types = [...new Set(sel.map(l => l.type))];
    App.pushDocUndo();
    const made = types.map(t => { const g = App.makeGroup(t, groupName(t)); App.groups.push(g); for (const L of sel) if (L.type === t) join(L, g); return g; });
    done(); renameGroup(made[0]);
  };
  App.groupItem = function (sel, s) {
    const can = sel.filter(l => GROUPABLE[l.type]);
    if (!can.length) return null;
    const type = can[0].type, same = can.every(l => l.type === type), others = same ? App.groups.filter(g => g.type === type && !can.every(l => l.gid === g.id)) : [];
    return { label: 'Group' + s, title: 'Layer groups', sub: [
      { label: 'New group from selection', title: 'Ctrl+G', run: App.groupSelected },
      ...others.map(g => ({ label: `Move to "${g.name}"`, run: () => { App.pushDocUndo(); for (const L of can) join(L, g); done(); } })),
      can.some(l => l.gid) ? { label: 'Take out of the group', run: () => { App.pushDocUndo(); for (const L of can) leave(L); done(); } } : null,
    ] };
  };
  function selectGroup(g) {
    const m = membersOf(g); if (!m.length) return;
    App.selIds = new Set(m.map(l => l.id)); App.activeId = m[m.length - 1].id; App.layersChanged();
  }
  function groupMenu(g, x, y) {
    const m = membersOf(g);
    App.popMenu([
      { label: `Group "${g.name}"`, disabled: true, run: () => {} }, '-',
      { label: 'Rename…', run: () => renameGroup(g) },
      { label: 'Select its layers', title: 'Ctrl+click the group', disabled: !m.length, run: () => selectGroup(g) },
      { label: g.hid ? 'Show group' : 'Hide group', run: () => App.toggleGroup(g, 'hid') },
      g.type !== 'raster' ? { label: g.off ? 'Enable group' : 'Disable group', run: () => App.toggleGroup(g, 'off') } : null, '-',
      { label: 'Ungroup', title: 'The layers stay', run: () => { App.pushDocUndo(); m.forEach(leave); App.groups = App.groups.filter(o => o !== g); done(); } },
      { label: `Delete group and its ${m.length} layer${m.length === 1 ? '' : 's'}`, run: () => {
        App.pushDocUndo(); App.layers = App.layers.filter(l => l.gid !== g.id); App.groups = App.groups.filter(o => o !== g);
        if (!App.active()) { const n = App.layers[App.layers.length - 1]; App.activeId = n ? n.id : null; App.selIds = new Set(n ? [n.id] : []); }
        done(); } },
    ], x, y);
  }
  App.newLayer = function (type, name, opts) {
    const n = App.layers.filter(l => l.type === type).length + 1, b = App.bbox;
    const L = Object.assign({
      id: uid++, type, name: name || App.nextLayerName(type), visible: true, enabled: true, opacity: 1,
      x: b.x, y: b.y, canvas: App.makeCanvas(b.w, b.h), fromPsd: false, ver: 0,
    }, opts || {});
    if (!CODE.test(L.code)) L.code = newCode(new Set(App.layers.map(l => l.code)));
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

  const plainName = n => /^(layer|inpaint|region|control)( layer)?( \d+)?$/i.test(n || '');
  /* A ControlNet layer with what is visible of a raster layer; the raster layer stays as it is. (no undo step of its own) */
  App.controlFrom = function (L) {
    const b = App.mask.visBounds(L); if (!b) return null;
    const c = App.makeCanvas(b.w, b.h); c.getContext('2d').drawImage(App.mask.px(L), L.x - b.x, L.y - b.y);
    const C = App.newLayer('control', plainName(L.name) ? null : 'Control ' + L.name, { x: b.x, y: b.y, canvas: c });
    let at = App.layers.length; App.layers.forEach((l, i) => { if (l.type === 'control') at = i + 1; });
    App.layers.splice(at, 0, C); return C;
  };
  /* ControlNet layer -> a new raster layer: what you see (the processed map if there is one), fully opaque,
     Normal blending, opacity 100 %. The ControlNet layer stays. */
  App.controlToRaster = function (list) {
    list = list.filter(l => l.type === 'control' && App.layerBounds(l));
    if (!list.length) { App.toast('This ControlNet layer is empty.'); return; }
    App.pushDocUndo();
    const made = list.map(L => {
      const t = App.layerBounds(L), c = App.makeCanvas(t.w, t.h), x = c.getContext('2d'), map = App.procValid(L) && !L.showSource;
      if (map) { x.fillStyle = '#000'; x.fillRect(0, 0, t.w, t.h); }          // the map covers the painted area: black behind it, so it stays exactly as shown
      x.drawImage(map ? L.proc.canvas : L.canvas, L.x - t.x, L.y - t.y);
      const R = App.newLayer('raster', /^control( \d+)?$/i.test(L.name) ? null : L.name.replace(/^control /i, '') + (map ? ' map' : ''), { x: t.x, y: t.y, canvas: c });
      App.layers.push(R); return R;
    });
    App.selIds = new Set(made.map(l => l.id)); App.activeId = made[made.length - 1].id;
    App.layersChanged(); App.saveStateSoon && App.saveStateSoon();
    App.toast(`Copied to ${made.length > 1 ? made.length + ' raster layers' : `the raster layer "${made[0].name}"`}. The ControlNet layer${made.length > 1 ? 's stay' : ' stays'}.`, 3000);
  };

  /* Replace a layer's pixel buffer. */
  App.setLayerCanvas = function (L, canvas, x, y) {
    if (L.canvas !== canvas) App.touch(L);
    if (L.mask) App.mask.settle(L);                  // (moved since: the mask went along)
    if (L.adj) App.adjust.settle(L);
    L.canvas = canvas; L.ctx = canvas.getContext('2d'); L.x = Math.round(x); L.y = Math.round(y);
    if (L.mask) App.mask.pinned(L);
    if (L.adj) App.adjust.pinned(L);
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
    const old = L.canvas; c.getContext('2d').drawImage(old, dx, dy);
    App.setLayerCanvas(L, c, nx0, ny0);
    if (L.type === 'mask') App.mask.grown(L, old, dx, dy);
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
    App.groups = App.groups || [];
    const codes = new Set();
    for (const L of App.layers) {
      if (!CODE.test(L.code) || codes.has(L.code)) L.code = newCode(new Set(App.layers.map(l => l.code)));
      codes.add(L.code);
      if (L.gid) { const g = App.groupOf(L); if (!g || g.type !== L.type) leave(L); }      // group gone, or the layer became another kind
    }
    // the layers of a group lie together, where its topmost one is
    if (App.layers.some(l => l.gid)) {
      const top = App.layers.slice().reverse(), seen = new Set(), out = [];
      for (const L of top) {
        if (!L.gid) out.push(L);
        else if (!seen.has(L.gid)) { seen.add(L.gid); out.push(...top.filter(l => l.gid === L.gid)); }
      }
      App.layers.splice(0, App.layers.length, ...out.reverse());
    }
  };
  /* raster: visible = used for generation. Mask / region / control: shown and used are separate switches. */
  App.isUsed = L => L.type === 'raster' ? L.visible : L.enabled !== false;

  App.addLayer = function (L, above, noUndo) {
    if (!noUndo) App.pushDocUndo();
    let i = above;
    if (i == null) {
      const a = App.active();
      i = a && a.type === L.type ? App.layers.indexOf(a) : App.layers.length - 1;   // above the active one, else on top of its kind
      const g = a && a.type === L.type && App.groupOf(a);
      if (g) { L.gid = g.id; if (g.hid) L.gv = true; if (g.off) L.ge = true; }      // inside the active layer's group (shown and used, even if that is hidden)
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
    if (App.maskEdit != null) App.maskEdit = null;                       // a click on the layer: the layer itself again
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
    App.smart.prune(); App.mask.sync();
    App.normalizeOrder();
    renderList(); App.renderLayerProps(); App.requestRender();
    if (App.syncHardnessUI) App.syncHardnessUI();
    if (App.text && App.tool === 'text') App.text.sync();
  };

  const ICONS = {
    folder: '<svg viewBox="0 0 24 24"><path d="M3 5h6.500l2 2H21v12H3zm2 4v8h14V9z" fill-rule="evenodd"/></svg>',
    folderAdd: '<svg viewBox="0 0 24 24"><path d="M3 5h6.500l2 2H21v5h-2V9H5v8h7v2H3z" fill-rule="evenodd"/><path d="M17 13h2v3h3v2h-3v3h-2v-3h-3v-2h3z"/></svg>',
    eye: '<svg viewBox="0 0 24 24"><path d="M12 5C6.5 5 2.7 9.4 1.5 12c1.2 2.6 5 7 10.5 7s9.3-4.4 10.5-7C21.3 9.4 17.5 5 12 5zm0 11.5A4.5 4.5 0 1 1 12 7.5a4.5 4.5 0 0 1 0 9zm0-2.3a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24"><path d="M3.3 2 2 3.3l3.2 3.2C3.4 8 2.1 10 1.5 12c1.2 2.6 5 7 10.5 7 1.9 0 3.6-.5 5-1.3l3.7 3.7 1.3-1.3L3.3 2zM12 16.5A4.5 4.5 0 0 1 7.8 10.3l1.6 1.6a2.2 2.2 0 0 0 2.7 2.7l1.6 1.6c-.5.2-1.1.3-1.7.3zM12 5c5.5 0 9.3 4.4 10.5 7-.5 1.2-1.6 2.8-3.1 4.1l-2.9-2.9A4.5 4.5 0 0 0 11 7.6L8.8 5.4C9.8 5.1 10.9 5 12 5z"/></svg>',
    power: '<svg viewBox="0 0 24 24"><path d="M11 2h2v10h-2zM6.3 5.1l1.4 1.4A7 7 0 1 0 16.3 6.5l1.4-1.4A9 9 0 1 1 6.3 5.1z"/></svg>',
    swap: '<svg viewBox="0 0 24 24"><path d="M7 4 2.500 8.500 7 13v-3.500h13v-2H7zM17 11l4.500 4.500L17 20v-3.500H4v-2h13z"/></svg>',
    curves: '<svg viewBox="0 0 24 24"><path class="ln" d="M4 3v17h17"/><path class="ln" d="M6.500 17.500C13 17.500 11.500 6 19.500 6"/><circle cx="12.200" cy="12" r="2.300"/></svg>',
    cog: '<svg viewBox="0 0 24 24"><path fill-rule="evenodd" d="M10.300 2h3.400l.5 2.700 1.700.7 2.300-1.500 2.400 2.400-1.500 2.300.7 1.700 2.700.5v3.400l-2.700.5-.7 1.700 1.500 2.300-2.400 2.400-2.300-1.500-1.700.7-.5 2.700h-3.400l-.5-2.700-1.700-.7-2.300 1.500-2.400-2.400 1.500-2.300-.7-1.700L1.500 14.200v-3.400l2.700-.5.7-1.700-1.500-2.300 2.400-2.400 2.300 1.500 1.700-.7zM12 8.500a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7z"/></svg>',
  };
  const GROUPS = [   // top -> bottom in the panel
    { type: 'inpaint', name: 'Inpaint masks', add: 'Add an inpaint mask: the painted area is regenerated', empty: 'No inpaint masks.' },
    { type: 'region', name: 'Regional prompts', add: 'Add a regional prompt layer: the painted area gets its own prompt', empty: 'No regional prompts.' },
    { type: 'control', name: 'Control layers', add: 'Make a ControlNet layer from the selected raster layer (which stays)', empty: 'Select a raster layer and press + to make one.' },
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
  const thumbKey = L => [L.ver, L.canvas.width, L.canvas.height, App.procValid(L), L.color, L.type, !!L.showSource, App.mask.sig(L), App.adjust.sig(L)].join('|');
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
    const src = L.type === 'control' && App.procValid(L) && !L.showSource ? L.proc.canvas : App.mask.px(L);
    const k = Math.min(cv.width / r.w, cv.height / r.h);
    const w = r.w * k, h = r.h * k;
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, r.x - L.x, r.y - L.y, r.w, r.h, (cv.width - w) / 2, (cv.height - h) / 2, w, h);
  }
  // thumbnails follow painting, transforms, preprocessing and undo without rebuilding the list
  setInterval(() => {
    for (const cv of $$('#layerList canvas.thumb:not(.maskthumb)')) {
      const L = App.layers.find(l => l.id === +cv.dataset.id);
      if (L && !App.isDragging() && App.adjust.live !== L.id && L._thumbKey !== thumbKey(L)) drawThumb(L, cv);
    }
  }, 400);

  function layerRow(L) {
    const nm = App.el('span', { class: 'nm', title: `${L.name}\nLayer ID [${L.code}] – it stays when you rename the layer.\nDouble-click (or F2) to rename` },
      App.el('span', { class: 'lcode' }, `[${L.code}]`), ' ', App.el('span', { class: 'lname' }, L.name));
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
    const smart = App.smart.of(L);
    if (smart) nm.prepend(App.el('span', { class: 'smarttag' + (smart.auto ? ' auto' : ''), title: smart.text ? 'Text layer: double-click it on the canvas (Move tool) to edit' : 'Smart layer: the original is kept, transforms can be reset (right-click)' }, smart.text ? 'T' : 'S'));
    const cv = App.el('canvas', { class: 'thumb', width: TW * 2, height: TH * 2 });
    cv.dataset.id = L.id;
    drawThumb(L, cv);
    const used = App.isUsed(L), G = App.groupOf(L);
    // shown / used although its group is hidden / disabled
    const excV = !!(G && G.hid && L.visible), excE = !!(G && G.off && L.type !== 'raster' && used);
    const selected = App.isSelected(L) && App.selected().length > 1;
    const row = App.el('div', { class: 'layer' + (L.id === App.activeId ? ' active' : '') + (selected ? ' selected' : '') + (L.visible ? '' : ' hiddenL') + (L.type !== 'raster' && !used ? ' disabledL' : ''),
      title: 'Click: select · Ctrl+click: add / remove · Shift+click: range · right-click: menu' + (L.gen && L.gen.positive ? '\n\nPrompt: ' + L.gen.positive : '') });
    row.dataset.id = L.id;
    row.append(ibtn(L.visible ? 'eye' : 'eyeOff', excV ? 'Shown although its group is hidden. Click to hide it with the group.' : G && G.hid ? 'Hidden with its group. Click to show only this layer.' : L.type === 'raster' ? 'Show / hide (H; hidden raster layers are not used)' : 'Show / hide on the canvas (does not change whether it is used)', L.visible,
      () => { App.pushDocUndo(); L.visible = !L.visible; App.layersChanged(); }));
    row.append(L.type === 'raster' ? App.el('span', { style: 'width:24px' })
      : ibtn('power', excE ? 'Used although its group is disabled. Click to disable it with the group.' : G && G.off ? 'Disabled with its group. Click to use only this layer.' : used ? 'Enabled: used for generation. Click to disable.' : 'Disabled: ignored for generation. Click to enable.', used,
        () => { App.pushDocUndo(); L.enabled = !used; App.layersChanged(); }));
    if (excV) row.children[0].classList.add('exc');
    if (excE) row.children[1].classList.add('exc');
    if (L.mask && L.type === 'raster') { row.classList.add('hasmask'); cv.classList.toggle('cur', L.id === App.activeId && !App.mask.editing(L)); row.append(cv, App.mask.thumb(L), nm); } else row.append(cv, nm);
    if (L.type === 'inpaint' || L.type === 'region') {     // a copy as the other kind, with an offset
      const to = L.type === 'region' ? 'inpaint' : 'region';
      row.append(ibtn('swap', to === 'inpaint' ? 'Make an inpaint mask of this shape (this region stays). You can set how much larger or smaller it is' : 'Make a regional prompt of this shape (this mask stays). You can set how much larger or smaller it is', true, () => App.maskFromLayers([L], to)));
    } else if (L.type === 'raster') {
      row.append(ibtn('curves', App.adjust.any(L) ? (App.adjust.has(L) ? 'Adjustments – this layer has some; its original is kept' : 'Adjustments (switched off)') : 'Adjustments: colours, brightness, curves … The original is kept', true, () => App.layerBar.toggle(L)));
      row.lastChild.classList.toggle('used', App.adjust.has(L));
    } else row.append(ibtn('cog', 'ControlNet settings: model, preprocessor, strength …', true, () => App.layerBar.toggle(L)));
    row.classList.add('hasconv'); row.lastChild.classList.add('convbtn');
    // the list is rebuilt on the first click, so a double click is told by its count, not by 'dblclick'
    row.addEventListener('click', e => { if (e.detail >= 2 && e.target.closest('.nm') && !(e.ctrlKey || e.metaKey || e.shiftKey)) App.renameLayer(L); else App.selectLayer(L, e); });
    row.addEventListener('pointerenter', () => App.setHoverLayer && App.setHoverLayer(L));
    row.addEventListener('pointerleave', () => { if (App.hoverLayer === L) App.setHoverLayer(null); });
    row.addEventListener('contextmenu', e => { e.preventDefault(); if (!App.isSelected(L)) App.selectLayer(L, {}); App.layerMenu(e.clientX, e.clientY); });
    if (G) row.dataset.gid = G.id;
    if (L.type !== 'region') { row.classList.toggle('ingrp', !!G); return row; }
    const wrap = App.el('div', { class: 'layerwrap' + (L.id === App.activeId ? ' active' : '') });
    wrap.append(row, regionPrompts(L));
    if (G) { wrap.classList.add('ingrp'); wrap.dataset.gid = G.id; }
    return wrap;
  }

  /* ---------- groups in the list: a header row, its layers indented below ---------- */
  function groupRow(g) {
    const m = membersOf(g), key = g.type === 'raster' ? null : 'off';
    const exc = m.filter(l => (g.hid && l.visible) || (g.off && l.type !== 'raster' && l.enabled !== false)).length;
    const row = App.el('div', { class: 'lsub' + (g.hid ? ' hiddenL' : '') + (g.off ? ' disabledL' : '') + (m.length && m.every(App.isSelected) && App.selected().length === m.length ? ' selected' : ''),
      title: 'Click: fold / unfold · double-click: rename · Ctrl+click: select its layers · drag: move the group · right-click: menu' });
    row.dataset.g = g.id;
    row.append(App.el('span', { class: 'caret' }, g.collapsed ? '▸' : '▾'),
      ibtn(g.hid ? 'eyeOff' : 'eye', g.hid ? 'Show the group: every layer as it was' : 'Hide the whole group. A layer you show again stays shown.', !g.hid, () => App.toggleGroup(g, 'hid')));
    if (key) row.append(ibtn('power', g.off ? 'Enable the group: every layer as it was' : 'Disable the whole group (not used for generation). A layer you enable again stays in use.', !g.off, () => App.toggleGroup(g, 'off')));
    const ic = App.el('span', { class: 'lsico' }); ic.innerHTML = ICONS.folder;
    row.append(ic, App.el('span', { class: 'nm' }, App.el('span', { class: 'lname' }, g.name)),
      App.el('span', { class: 'lgcount' }, m.length ? `(${m.length}${exc ? `, ${exc} on` : ''})` : '(empty)'));
    row.addEventListener('click', e => {
      if (e.ctrlKey || e.metaKey) { selectGroup(g); return; }
      if (e.detail >= 2) { g.collapsed = !g.collapsed; renameGroup(g); return; }        // (the first click folded it)
      g.collapsed = !g.collapsed; renderList(); App.saveStateSoon();
    });
    row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); groupMenu(g, e.clientX, e.clientY); });
    return row;
  }

  /* ---------- renaming, in place ---------- */
  function editName(nm, value, code, apply) {
    const inp = App.el('input', { type: 'text', value, spellcheck: false });
    nm.textContent = '';
    nm.append(...[code ? App.el('span', { class: 'lcode' }, `[${code}]`) : null, inp].filter(Boolean));
    nm.classList.add('editing');
    for (const ev of ['click', 'pointerdown', 'dblclick']) inp.addEventListener(ev, e => e.stopPropagation());
    let over = false;
    const end = keep => {
      if (over) return; over = true;
      const v = inp.value.replace(/\[\d{4}\]/g, '').replace(/\s+/g, ' ').trim();          // the ID is not part of the name
      if (keep && v && v !== value) apply(v);
      setTimeout(() => { renderList(); App.renderLayerProps(); });
    };
    inp.addEventListener('blur', () => end(true));
    inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') end(true); else if (e.key === 'Escape') end(false); });
    inp.focus(); inp.select();
  }
  const setName = (L, v) => { App.pushDocUndo(); L.name = v; App.saveStateSoon && App.saveStateSoon(); };
  App.renameLayer = function (L) {
    const g = App.groupOf(L);
    if (g && g.collapsed) g.collapsed = false;
    if (App.ui && App.ui.collapsedGroups) delete App.ui.collapsedGroups[L.type];
    renderList();
    const nm = $(`#layerList .layer[data-id="${L.id}"] .nm`); if (!nm) return;
    nm.scrollIntoView({ block: 'nearest' });
    editName(nm, L.name, L.code, v => setName(L, v));
  };
  function renameGroup(g) {
    renderList();
    const nm = $(`#layerList .lsub[data-g="${g.id}"] .nm`); if (!nm) return;
    nm.scrollIntoView({ block: 'nearest' });
    editName(nm, g.name, null, v => { App.pushDocUndo(); g.name = groupName(g.type, v, g); App.saveStateSoon(); });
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
    const head = refGrp.firstChild, refs = App.shownRefs ? App.shownRefs() : App.refs || [], on = refs.filter(r => r.enabled).length;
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

  /* the eye / power button of a whole kind: groups and single layers */
  function all(type, key, off) {
    for (const g of App.groups) if (g.type === type) setGroup(g, key, off);
    for (const L of App.layers) if (L.type === type) { if (key === 'hid') L.visible = !off; else L.enabled = !off; }
  }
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
          () => { App.pushDocUndo(); all(G.type, 'hid', anyVis); App.layersChanged(); }));
        if (G.type !== 'raster') {
          const anyOn = members.some(L => L.enabled !== false);
          head.append(ibtn('power', anyOn ? 'Disable all in this group' : 'Enable all in this group', anyOn,
            () => { App.pushDocUndo(); all(G.type, 'off', anyOn); App.layersChanged(); }));
        }
      }
      if (GROUPABLE[G.type]) head.append(ibtn('folderAdd', 'New group: of the selected layers when several are selected, else an empty one to drag layers into', true, () => {
        const sel = App.selected().filter(l => l.type === G.type);
        App.newGroup(G.type, sel.length > 1 ? sel : []);
      }));
      const addBtn = ibtn('plus', G.add, true, () => {
        if (App.ui && App.ui.collapsedGroups) delete App.ui.collapsedGroups[G.type];
        if (G.type === 'control') {                    // always made from a raster layer
          const from = App.selected().filter(l => l.type === 'raster');
          if (from.length) App.convertLayersToControl(from); else App.toast('Select the raster layer to make a ControlNet layer from.');
          return;
        }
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
      const mine = App.groups.filter(g => g.type === G.type), shown = new Set();
      for (const g of mine) if (!members.some(L => L.gid === g.id)) body.append(groupRow(g));       // empty groups on top
      for (const L of members) {
        const g = App.groupOf(L);
        if (g && !shown.has(g.id)) { shown.add(g.id); body.append(groupRow(g)); }
        if (!g || !g.collapsed) body.append(layerRow(L));
      }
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
  function selectRow(label, L, key, options, groups, after, before) {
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
    sel.addEventListener('change', () => { if (before) before(); L[key] = sel.value; if (after) after(); App.requestRender(); });
    return App.el('label', null, label, sel);
  }
  const pct = v => Math.round(v * 100) + '%';

  /* ControlNet settings, in the window at the bottom (layerbar.js). The layer keeps the picture it was given; the
     preprocessed map is made from it and only stands in for it, so another preprocessor or none can be chosen any time. */
  App.controlKey = L => [L.id, L.model, L.preprocessor, L.procBusy ? 1 : 0, App.procValid(L) ? 1 : 0, L.showSource ? 1 : 0, L.procErr ? L.procErr.msg + L.procErr.ver : '', L.ver, App.settings.family, App.models.connected ? 1 : 0, (App.models.controlnets || []).length, (App.models.loras || []).length, (App.models.preprocessors || []).length].join('|');
  App.controlControls = function (E, L) {
    const m = App.models, left = E('div', { class: 'ctlcol' }), right = E('div', { class: 'ctlcol' }), notes = E('div', { class: 'ctlnotes' }), foot = [];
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
    left.append(
      selectRow('Control model', L, 'model', [{ value: '', text: '— choose —' }], models, () => {
        // VACE Depth: a depth map from Depth Anything V2 (as recommended), unless the layer already has a preprocessor
        if (anima && /vace/i.test(L.model) && /depth/i.test(L.model) && (!L.preprocessor || L.preprocessor === 'none')) {
          const dav2 = (m.preprocessors || []).find(n => /depthanythingv2/i.test(n)) || (m.preprocessors || []).find(n => /depth_?anything/i.test(n));
          if (dav2) L.preprocessor = dav2;
        }
        App.layersChanged();
      }, App.pushDocUndo),
      selectRow('Preprocessor', L, 'preprocessor', [{ value: 'none', text: 'none – the original picture' }, ...(m.preprocessors || []).filter(p => p !== 'none')], null, () => { L.showSource = false; App.layersChanged(); }, App.pushDocUndo));
    right.append(rangeRow('Strength', L, 'strength', 0, 2, 0.05));
    if (!krea2) right.append(rangeRow('Start', L, 'start', 0, 1, 0.01, pct), rangeRow('End', L, 'end', 0, 1, 0.01, pct));
    if (krea2) {
      const inv = App.el('input', { type: 'checkbox', checked: !!L.invert });
      inv.addEventListener('change', () => { L.invert = inv.checked; });
      right.append(App.el('label', { class: 'chk', title: 'The depth LoRA wants near = white. Tick this only if the depth map shows near things dark.' }, inv, 'Invert the control picture'));
    }
    if (!anima && !krea2 && (m.union_types || []).length) left.append(selectRow('Union type', L, 'union_type', ['auto'].concat(m.union_types.filter(t => t !== 'auto'))));
    const chk = App.el('input', { type: 'checkbox', checked: L.limit });
    chk.addEventListener('change', () => { L.limit = chk.checked; });
    if (!krea2 && !vaceOn) right.append(App.el('label', { class: 'chk' }, chk, 'Only affect the area this layer covers'));
    left.append(
      App.el('label', null, 'Display', App.optionSelect([['auto', 'Auto (screen for lineart / canny / depth)'], ['screen', 'Screen, 70%'], ['normal', 'Normal']],
        L.display === 'overlay' ? 'screen' : (L.display || 'auto'), v => { L.display = v; App.requestRender(); })));
    const st = L.preprocessor === 'none' ? 'The original picture is used: no preprocessor.'
      : L.procBusy ? 'Preprocessing in ComfyUI…'
      : App.procValid(L) ? (L.showSource ? 'The original picture is shown; ComfyUI gets the preprocessed map.' : 'Showing the preprocessed map; it is what gets sent to ComfyUI.')
      : (L.procErr && L.procErr.ver === L.ver && L.procErr.canvasRef === L.canvas && L.procErr.pre === L.preprocessor) ? 'Preprocessing failed: ' + L.procErr.msg
      : !m.connected ? 'Connect ComfyUI to see the preprocessed map.' : 'Waiting to preprocess…';
    notes.append(App.el('div', { class: 'note' + (L.procBusy ? ' busy' : '') }, st));
    if (krea2) notes.append(App.el('div', { class: 'note' },
      'Krea 2 uses Control LoRAs (models/loras) through comfyui-krea2-controlnet' + (m.connected && !m.krea2control ? ' – install it: File › Model Manager › Node packs.' : '.') +
      ' Depth LoRA: preprocessor Depth Anything (V2), a photo or render with real perspective works best; the map is sent as grayscale, near = white. ' +
      'One control layer per picture; it acts on every step (no Start / End) and on the whole picture. Strength below 1 loosens the structure, above 1 tightens it.'));
    if (vaceOn) notes.append(App.el('div', { class: 'note' },
      'Anima VACE ControlNet (TaihoC, trained on Anima Base V1.0; non-commercial licence) through the Anima VACE fork of ComfyUI-Advanced-ControlNet' +
      (m.connected && !m.acn_anima ? ' – install it: File › Model Manager › Node packs.' : '.') +
      ' Depth: preprocessor Depth Anything V2 (recommended; other depth maps should work too) or a loaded depth picture. ' +
      'Strength 1 = as trained; lower loosens the structure. Start / End apply; it acts on the whole picture.'));
    else if (App.settings.family === 'anima') notes.append(App.el('div', { class: 'note' },
      'Anima uses VACE ControlNets (models/controlnet, e.g. VACE Depth) and ControlNet-LLLite patches from models/model_patches; regular ControlNets are hidden' + (m.connected && !m.anima_lllite ? ' – this ComfyUI has no Apply Anima LLLite node yet, update it.' : '.') +
      ' Start / End apply; area limiting does not.'));
    const map = App.procValid(L) && L.preprocessor !== 'none', has = !!App.layerBounds(L);
    foot.unshift(E('button', { disabled: !map, title: 'Only what the canvas shows; ComfyUI always gets the map', onclick: () => { L.showSource = !L.showSource; App.layersChanged(); } }, L.showSource ? 'Show the map' : 'Show the original'));
    foot.push(E('button', { disabled: !has, title: 'What you see becomes a new raster layer; this one stays', onclick: () => App.controlToRaster([L]) }, 'Copy to raster layer'));
    return { title: 'ControlNet', body: [E('div', { class: 'ctlgrid' }, left, right), notes], foot };
  };

  App.renderLayerProps = function () {
    renderProps();
    const L = App.active(), box = $('#layerProps'), n = App.selected().length;
    if (L && n > 1) box.prepend(App.el('div', { class: 'note' }, `${n} layers selected – the buttons and the right-click menu act on all of them; the settings below are "${L.name}"'s.`));
    if (L && (L.type === 'raster' || L.gen)) {
      box.append(App.el('div', { class: 'subhead' }, 'Generation'), App.genInfoBox(L));
    }
    if (App.layerBar) App.layerBar.sync();
  };
  function renderProps() {
    const box = $('#layerProps');
    box.textContent = '';
    const L = App.active();
    if (!L) { box.append(App.el('div', { class: 'note' }, 'No layer selected.')); return; }
    const nmIn = App.el('input', { type: 'text', value: L.name, spellcheck: false, title: `The layer's name. Its ID [${L.code}] stays the same and links it to its PSD layer.` });
    nmIn.addEventListener('change', () => { const v = nmIn.value.replace(/\[\d{4}\]/g, '').replace(/\s+/g, ' ').trim(); if (v && v !== L.name) setName(L, v); App.layersChanged(); });
    nmIn.addEventListener('keydown', e => { if (e.key === 'Enter') nmIn.blur(); });
    box.append(App.el('label', null, App.el('span', null, 'Name ', App.el('span', { class: 'lcode' }, `[${L.code}]`)), nmIn));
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
        App.el('button', { title: 'A copy of this layer becomes a ControlNet guide picture; the layer stays', onclick: () => App.convertLayersToControl([L]) }, 'To ControlNet'));
    }
    if (L.type === 'raster') App.smart.props(box, L);
    if (App.mask.has(L)) App.mask.props(box, L);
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
    if (L.type === 'inpaint' || L.type === 'region') {
      btns.append(App.el('button', { title: 'Fill the bounding box area on this layer (with a selection: only that)', onclick: () => {
        if (App.sel) { App.selection.fillOn(L, L.color); return; }
        const b = App.bbox;
        App.pushUndo(L); App.ensureRect(L, b.x, b.y, b.x + b.w, b.y + b.h);
        L.ctx.fillStyle = L.color; L.ctx.fillRect(b.x - L.x, b.y - L.y, b.w, b.h); App.requestRender();
      } }, 'Fill box'));
    }
    btns.append(App.el('button', { title: 'Empty this layer (with a selection: only inside it)', onclick: () => { if (App.mask.editing(L)) { if (App.sel) App.selection.eraseOn(App.mask.target(L)); else App.mask.fill([L], false); return; } if (App.sel) { App.selection.eraseOn(L); return; } App.pushUndo(L); L.ctx.clearRect(0, 0, L.canvas.width, L.canvas.height); App.requestRender(); } }, 'Clear'));
    box.append(btns);
    const T = App.mask.editing(L) ? L.mask : L;
    if (App.adj && App.adj.id !== T.id) { App.adj = null; App.requestRender(); }    // pending adjustment of another mask
    if (App.bgfix && App.bgfix.id !== L.id) { App.bgfix = null; App.requestRender(); }  // another layer's preview
    if (L.type === 'raster' || L.type === 'control') btns.append(App.el('button', { title: 'Opens at the bottom of the canvas', onclick: () => App.layerBar.open(L) }, L.type === 'control' ? 'ControlNet settings…' : T !== L ? 'Mask adjustments…' : 'Adjustments…'));
    if (T !== L) return;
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
      : E('div', { class: 'empty', title: 'Drop a picture here, or point here and press Ctrl+V' }, 'drop or paste a picture');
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
    App.picZone(wrap, l => { L.ref = l[0]; App.renderLayerProps(); App.saveStateSoon(); });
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
    if (App.smart.step(L, t, { x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w, h })) { App.layersChanged(); return; }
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
     kind move together. Layers stay with their own kind (raster, region, control, inpaint).
     Groups: drop a layer between the layers of a group, or on the group's row, to put it in. Below the last one, the
     pointer decides: to the right = in the group, to the left = out. A group's row drags the whole group. */
  let justDragged = false;
  const elOf = id => { const r = $(`#layerList .layer[data-id="${id}"]`); return r ? (r.closest('.layerwrap') || r) : null; };
  function startLayerDrag(L, e0, G) {               // a layer, or (G) a whole group
    const list = $('#layerList'), z = App.Z();
    const type = G ? G.type : L.type, group = App.layers.filter(l => l.type === type);
    const moving = G ? membersOf(G) : (App.isSelected(L) ? App.selected().filter(l => l.type === type) : [L]);
    const lead = G ? $(`#layerList .lsub[data-g="${G.id}"]`) : elOf(L.id); if (!lead || !moving.length) return;
    const groupById = id => App.groups.find(g => g.id === id) || null;
    let into = null, inG = null;                     // dropped on a group's row / between a group's layers
    const body = lead.parentNode;
    const r0 = lead.getBoundingClientRect(), grabY = e0.clientY - r0.top;
    const slot = App.el('div', { class: 'lyslot' + (L && L.gid ? ' ingrp' : '') });
    slot.style.height = r0.height / z + 'px';
    inG = (L && L.gid) || null;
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
    let lastY = e0.clientY, lastX = e0.clientX, scrollTimer = null;
    const scroller = (() => { let e = list; while (e && e !== document.body) { if (e.scrollHeight > e.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(e).overflowY)) return e; e = e.parentElement; } return null; })();
    const skip = el => el === lead || rest.includes(el);
    /* which group the slot is in now */
    function context(x) {
      let p = slot.previousElementSibling, n = slot.nextElementSibling;
      while (p && skip(p)) p = p.previousElementSibling;
      while (n && skip(n)) n = n.nextElementSibling;
      const pg = !p ? null : p.dataset.g ? ((groupById(p.dataset.g) || {}).collapsed ? null : p.dataset.g) : p.dataset.gid || null, ng = (n && n.dataset.gid) || null;
      const dx = x - e0.clientX;
      inG = !pg ? null : pg === ng ? pg : dx > 20 ? pg : dx < -20 ? null : L.gid === pg ? pg : null;
      slot.classList.toggle('ingrp', !!inG);
    }
    function place(y, x) {
      lead.style.top = (y - grabY) / z + 'px';
      const mid = y - grabY + r0.height / 2;
      if (!G) {                                      // over the middle of a group's row: into that group
        const over = others().find(o => { if (!o.dataset.g) return false; const r = o.getBoundingClientRect(); return y > r.top + r.height * 0.22 && y < r.bottom - r.height * 0.22; }) || null;
        if (into && into !== over) into.classList.remove('dropin');
        into = over;
        slot.classList.toggle('off', !!into);
        if (into) { into.classList.add('dropin'); return; }
      }
      let target = null;
      for (const o of others()) { const r = o.getBoundingClientRect(); if (mid < r.top + r.height / 2) { target = o; break; } }
      const next = (() => { let n = slot.nextElementSibling; while (n && (n === lead || rest.includes(n))) n = n.nextElementSibling; return n; })();
      if (target ? next !== target : next !== null) flip(() => body.insertBefore(slot, target));
      if (!G) context(x);
    }
    const move = ev => {
      lastY = ev.clientY; lastX = ev.clientX; place(ev.clientY, ev.clientX);
      clearInterval(scrollTimer);
      if (scroller) {
        const br = scroller.getBoundingClientRect();
        if (ev.clientY < br.top + 30 || ev.clientY > br.bottom - 30) {
          const dir = ev.clientY < br.top + 30 ? -1 : 1;
          scrollTimer = setInterval(() => { scroller.scrollTop += dir * 12; place(lastY, lastX); }, 16);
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
        if (skip(ch)) continue;
        if (ch.dataset.g) {                          // a folded group: its layers have no rows
          const g = groupById(ch.dataset.g);
          if (g && g.collapsed) order.push(...membersOf(g).reverse().filter(l => !moving.includes(l)));
          continue;
        }
        const id = +(ch.querySelector('.layer') || ch).dataset.id, l = group.find(x => x.id === id);
        if (l) order.push(l);
      }
      const hidden = group.filter(l => moving.includes(l) && !order.includes(l));
      order.push(...hidden);
      const to = into ? groupById(into.dataset.g) : groupById(inG);
      if (into) {                                    // on top inside that group
        into.classList.remove('dropin');
        const mv = moving.slice().sort((a, b) => App.layers.indexOf(b) - App.layers.indexOf(a)), left = order.filter(l => !moving.includes(l));
        const at = left.findIndex(l => l.gid === to.id);
        order.splice(0, order.length, ...left.slice(0, Math.max(0, at)), ...mv, ...left.slice(Math.max(0, at)));
      }
      const sr = slot.getBoundingClientRect();
      lead.classList.remove('lifted'); lead.classList.add('settling');
      lead.style.top = sr.top / z + 'px'; lead.style.left = sr.left / z + 'px';
      setTimeout(() => {
        document.body.classList.remove('secdrag');
        const old = group.map(l => l.id).join(), now = order.slice().reverse().map(l => l.id).join();
        const regroup = !G && moving.some(l => (l.gid || null) !== (to ? to.id : null));
        if (order.length === group.length && (old !== now || regroup)) {
          App.pushDocUndo();
          if (regroup) for (const l of moving) { if (to) join(l, to); else leave(l); }
          const bottomFirst = order.slice().reverse();
          let k = 0;
          App.layers = App.layers.map(l => l.type === type ? bottomFirst[k++] : l);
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
      justDragged = false;                           // (a drag that ended elsewhere had no click to swallow)
      if (e.button !== 0) return;
      const row = e.target.closest('.layer'), sub = e.target.closest('.lsub');
      if ((!row && !sub) || e.target.closest('button, input, textarea, select, .regprompts')) return;
      const G = sub && App.groups.find(g => g.id === sub.dataset.g), L = row && App.layers.find(l => l.id === +row.dataset.id); if (!L && !G) return;
      const x0 = e.clientX, y0 = e.clientY;
      const mv = ev => {
        if (Math.abs(ev.clientY - y0) < 5 && Math.abs(ev.clientX - x0) < 5) return;
        stop();
        justDragged = true;
        startLayerDrag(L, ev, G);
      };
      const stop = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', stop); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', stop);
    });
    // the click that ends a drag does not change the selection
    list.addEventListener('click', e => { if (justDragged) { justDragged = false; e.stopPropagation(); e.preventDefault(); } }, true);
    list.addEventListener('contextmenu', e => { if (!e.target.closest('.layer, .lsub, .regprompts')) { e.preventDefault(); App.layerMenu(e.clientX, e.clientY); } });
  };
})();

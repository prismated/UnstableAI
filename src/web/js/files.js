/* PSD import / export / reload, image import, snapshots, canvas dialogs. */
'use strict';
(function () {
  const PREFIX = { inpaint: '[inpaint] ', region: '[region] ', control: '[control] ' };
  const META_KEYS = ['color', 'prompt', 'negative', 'negOn', 'strength', 'model', 'preprocessor', 'start', 'end', 'union_type', 'limit', 'ref', 'ref_weight', 'ref_mode', 'ref_enc', 'display', 'blend', 'enabled', 'gen', 'gv', 'ge'];

  // PSD layer groups, top to bottom: masks above the regions above the control maps, image layers below
  const GROUP = { inpaint: 'Inpaints', region: 'Regional', control: 'ControlNet' };
  const GROUP_ORDER = ['raster', 'control', 'region', 'inpaint'];          // bottom -> top
  const groupType = g => { const k = String(g || '').replace(/[\[\]]/g, '').trim().toLowerCase();
    return Object.keys(GROUP).find(t => GROUP[t].toLowerCase() === k) || null; };
  /* "[inpaint] [4711] Face": the type, the layer's ID and its name. The ID finds the layer's saved data (seed, regional
     prompt …) again, whatever the layer is called - here or in the other program. */
  function psdName(L) { return `${PREFIX[L.type] || ''}[${L.code}] ${L.name}`; }
  const CODE = /\[(\d{4})\]/;
  const splitCode = n => { const m = CODE.exec(n || ''); return { code: m ? m[1] : null, name: m ? (n.slice(0, m.index) + ' ' + n.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim() : n }; };
  function parseName(name, groups) {
    for (const [type, p] of Object.entries(PREFIX)) if (name.toLowerCase().startsWith(p.trim())) return { type, name: name.slice(p.trim().length).trim() || type };
    // a layer made in the other program inside one of the groups takes the group's type
    const gt = groupType((groups || [])[0]);
    return { type: gt || 'raster', name };
  }

  /* ---------- import ---------- */
  async function buildLayers(doc, origin, groups, open) {
    const side = {}, byCode = {}, used = new Set();
    for (const m of (doc.sidecar && doc.sidecar.layers) || []) { side[m.psd_name] = m; if (m.code) byCode[m.code] = m; }
    const now = new Map((open || []).map(l => [l.code, l]));          // reload: the layers on the canvas know their data too
    const out = [];
    for (const pl of doc.layers) {
      const id = splitCode(pl.base_name || pl.name), cur = id.code && now.get(id.code);
      const meta = (id.code && byCode[id.code]) || side[pl.base_name] || side[pl.name] || (cur && Object.assign({}, cur, { psd_processed: true })) || {};
      let { type, name } = parseName(id.name, pl.groups);
      if (meta.type && type === 'raster' && !Object.values(PREFIX).some(p => id.name.toLowerCase().startsWith(p.trim()))) type = meta.type;
      name = name || (cur && cur.name) || type;
      const opts = { visible: pl.visible, opacity: (type === 'inpaint' || type === 'region') ? 1 : pl.opacity, fromPsd: true };
      if (type === 'raster' && pl.blend && pl.blend !== 'normal') opts.blend = pl.blend;
      for (const k of META_KEYS) if (meta[k] != null) opts[k] = meta[k];
      if (id.code && !used.has(id.code)) { opts.code = id.code; used.add(id.code); }     // a layer duplicated over there gets an ID of its own
      // its group: what is left of the PSD groups after "Inpaints" / "Regional" / "ControlNet"
      const own = groupType((pl.groups || [])[0]) ? 1 : 0, path = (pl.groups || []).slice(own), eyes = (pl.group_visible || []).slice(own);
      delete opts.gv;
      if (path.length && type !== 'control') {
        const gname = path.join(' / ');
        let g = groups.find(q => q.type === type && q.name === gname);
        if (!g) {
          const sg = ((doc.sidecar && doc.sidecar.groups) || []).find(q => q.type === type && q.name === gname) || {};
          g = App.makeGroup(type, gname, { hid: !!sg.hid, off: !!sg.off, collapsed: !!sg.collapsed }); groups.push(g);
        }
        if (eyes.some(v => v === false)) g.hid = true;       // the whole group was hidden in the other program
        opts.gid = g.id;
        if (g.hid) opts.gv = pl.own_visible !== false;
      }
      // a control layer was saved as its preprocessed map: it comes back as that map, with no preprocessor
      if (type === 'control' && meta.psd_processed) opts.preprocessor = 'none';
      if (type === 'control') delete opts.blend;
      const L = App.newLayer(type, name, opts);
      const img = await App.loadImage(pl.png);
      const c = App.makeCanvas(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, 0, 0);
      App.setLayerCanvas(L, c, pl.left + origin.x, pl.top + origin.y);
      if (pl.mask) {                                     // a layer mask made here or in the other program
        const im = await App.loadImage(pl.mask.png), g = App.makeCanvas(im.naturalWidth, im.naturalHeight); g.getContext('2d').drawImage(im, 0, 0);
        App.mask.bind(L, { canvas: App.mask.fromGray(g), x: pl.mask.left + origin.x, y: pl.mask.top + origin.y, on: !pl.mask.off, link: !pl.mask.unlinked, out: pl.mask.outside < 128 });
        if (type !== 'raster') { const t = L.type; L.type = 'raster'; App.mask.bake(L); L.type = t; }         // other kinds have none: what is visible counts
      }
      if (type === 'raster' && cur && !out.some(o => o.code === cur.code)) App.adjust.fromPsd(L, cur);      // looks as before: its own pixels and the adjustments on top come back
      if (type === 'control' && cur && cur.type === 'control' && App.procValid(cur) && !out.some(o => o.code === cur.code)) {      // the map is as it was: the picture it was made from comes back too
        const m = cur.proc, at = App.smart.same({ canvas: m.canvas, ctx: m.canvas.getContext('2d'), x: cur.x, y: cur.y }, L);
        if (at) { App.setLayerCanvas(L, App.cloneCanvas(cur.canvas), cur.x + at.x, cur.y + at.y); L.preprocessor = m.pre; L.proc = { canvas: m.canvas, canvasRef: L.canvas, ver: L.ver, pre: m.pre }; }
      }
      if (type === 'raster' && !(cur && out.some(o => o.code === cur.code))) App.smart.fromPsd(L, cur, meta.smart);      // text and smart layers stay what they are unless painted on over there
      out.push(L);
    }
    return out;
  }

  async function applyPsd(doc, reload) {
    // the PSD's top-left corner sits at this world position (remembered from the last export / open)
    const sc = doc.sidecar;
    const origin = (sc && sc.origin) || (reload && App.psd.origin) || { x: 0, y: 0 };
    App.psd.origin = origin;
    const groups = reload ? (App.groups || []).map(g => ({ ...g })) : [], had = new Set(App.layers.map(l => l.gid).filter(Boolean));
    const fresh = await buildLayers(doc, origin, groups, reload ? App.layers : null);
    const keep = reload ? App.layers.filter(l => !l.fromPsd) : [];
    const activeWas = App.active() || {};
    // the layers that were not in the file stay where they were: above the same neighbour
    const stack = fresh.slice(), was = App.layers;
    for (const L of keep) {
      let at = 0;
      for (let i = was.indexOf(L) - 1; i >= 0; i--) { const j = stack.findIndex(l => l.code === was[i].code); if (j >= 0) { at = j + 1; break; } }
      stack.splice(at, 0, L);
    }
    App.layers = stack;
    App.groups = groups.filter(g => !had.has(g.id) || App.layers.some(l => l.gid === g.id));       // groups emptied over there are gone
    App.undo.length = 0; App.redo.length = 0;
    const again = App.layers.find(l => l.code === activeWas.code);
    App.activeId = (again || App.layers[App.layers.length - 1] || {}).id || null;
    if (!reload) {
      if (sc && sc.settings) { Object.assign(App.settings, sc.settings); App.populateModels(); }
      if (sc && sc.bbox) App.bbox = sc.bbox;
      else { const n = App.fam().native || 1024; App.bbox = { x: origin.x, y: origin.y, w: Math.min(doc.width, n), h: Math.min(doc.height, n) }; }
      App.setBBox(App.bbox.x, App.bbox.y, App.bbox.w, App.bbox.h);
      App.fitView();
    }
    App.psd.mtime = doc.mtime || 0;
    App.pristine = false;
    App.layersChanged();
  }

  App.openPsdPath = async function (path, reload) {
    path = (path || '').trim();
    if (!path) { App.toast('Enter the PSD path in the top bar first.'); return; }
    try {
      const doc = await App.api('/api/psd/import', { path });
      App.psd.path = path; $('#psdPath').value = path;
      await applyPsd(doc, reload);
      App.saveStateSoon();
      App.toast((reload ? 'Reloaded ' : 'Opened ') + doc.layers.length + ' layer(s) from the PSD.');
    } catch (e) { App.toast(e.message, 6000); }
  };

  async function openPsd() {
    let path = '';
    try { path = (await App.api('/api/dialog', { mode: 'open' })).path; } catch (e) { path = null; }
    if (path) return App.openPsdPath(path, false);
    if (path === '') return;                 // dialog cancelled
    $('#filePsd').click();                   // no native dialog: upload instead (no reload path)
  }

  /* ---------- export: the visible layers, cropped to what is actually painted ---------- */
  async function exportPsd(pathArg) {
    let path = (typeof pathArg === 'string' && pathArg) || $('#psdPath').value.trim();
    if (!path) {
      try { path = (await App.api('/api/dialog', { mode: 'save' })).path; } catch (e) { path = ''; }
    }
    App.normalizeOrder();                    // every layer has its own [ID]: it links the PSD to the saved data
    // visible layers, plus every ControlNet layer (hidden ones stay hidden in the PSD), grouped by kind
    const vis = GROUP_ORDER.flatMap(t => App.layers.filter(L => L.type === t && (L.visible || t === 'control')));
    if (!vis.length) { App.toast('Nothing to export: every layer is hidden.'); return false; }
    const trims = vis.map(L => App.layerBounds(L));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const t of trims) if (t) { x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y); x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h); }
    if (x1 === -Infinity) { const b = App.bbox; x0 = b.x; y0 = b.y; x1 = b.x + b.w; y1 = b.y + b.h; }
    const processed = L => L.type === 'control' && L.preprocessor && L.preprocessor !== 'none' && App.procValid(L);
    const layers = vis.map((L, i) => {
      const t = trims[i];
      const c = App.makeCanvas(t ? t.w : 1, t ? t.h : 1);
      if (t) {
        // control layers go out as the map ControlNet actually gets (the preprocessed one when there is one)
        const src = processed(L) ? L.proc.canvas : App.adjust.px(L), kx = src.width / L.canvas.width, ky = src.height / L.canvas.height;
        c.getContext('2d').drawImage(src, (t.x - L.x) * kx, (t.y - L.y) * ky, t.w * kx, t.h * ky, 0, 0, t.w, t.h);
      }
      // inpaint / region layers: 30 % layer opacity in the PSD so the picture stays visible under them there;
      // in the app (and for generation) they always count at full strength. Control maps: Screen.
      return { name: psdName(L), visible: L.visible, opacity: (L.type === 'inpaint' || L.type === 'region') ? 0.3 : L.opacity,
        blend: L.type === 'raster' ? (L.blend || 'normal') : L.type === 'control' ? 'screen' : 'normal',
        group: [GROUP[L.type], (App.groupOf(L) || {}).name].filter(Boolean),
        left: t ? t.x - x0 : 0, top: t ? t.y - y0 : 0, png: c.toDataURL('image/png'),
        mask: App.mask.has(L) ? (m => ({ png: App.mask.gray(m.canvas).toDataURL('image/png'), left: Math.round(m.x - x0), top: Math.round(m.y - y0), outside: m.out ? 0 : 255, off: !m.on, unlinked: !m.link }))(App.mask.data(L)) : undefined };
    });
    const sidecar = {
      version: 3, settings: App.settings, bbox: App.bbox, origin: { x: x0, y: y0 },
      groups: (App.groups || []).map(({ type, name, hid, off, collapsed }) => ({ type, name, hid: !!hid, off: !!off, collapsed: !!collapsed })),
      layers: vis.map(L => { const m = { psd_name: psdName(L), type: L.type, code: L.code, name: L.name }; for (const k of META_KEYS) if (L[k] != null) m[k] = L[k];
        if (processed(L)) m.psd_processed = true;
        if (App.smart.isText(L)) m.smart = App.smart.data(L);          // the PSD has the pixels; this file beside it the text
        return m; }),
    };
    const hidden = App.layers.filter(L => !vis.includes(L)).length;
    try {
      const r = await App.api('/api/psd/export', { path, width: x1 - x0, height: y1 - y0, layers, sidecar });
      if (r instanceof Response) {            // no path: download through the browser
        const a = App.el('a', { href: URL.createObjectURL(await r.blob()), download: 'canvas.psd' });
        a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        App.toast('PSD downloaded. Set a PSD path to save in place and enable Reload.');
        return false;
      }
      App.psd.path = r.path; App.psd.mtime = r.mtime; App.psd.origin = { x: x0, y: y0 }; $('#psdPath').value = r.path;
      App.layers.forEach(L => { L.fromPsd = vis.includes(L); });       // what was left out (hidden) is not in the file: Reload keeps it
      App.saveStateSoon();
      App.psd.sig = App.canvasSig();
      App.toast(`Saved ${x1 - x0} × ${y1 - y0} px, ${vis.length} layer(s)` + (hidden ? `, ${hidden} hidden layer(s) left out` : '') + ` → ${r.path}`, 5000);
      return true;
    } catch (e) { App.toast(e.message, 6000); return false; }
  }
  App.exportPsd = exportPsd;

  /* Edit externally: the canvas goes to the PSD (unless the PSD already holds exactly this canvas), the PSD
     opens in the editor from Settings, and Auto reload brings every save there back into the canvas. */
  App.externalEdit = async function () {
    let path = $('#psdPath').value.trim();
    if (!path) {
      try {
        const { output_dir } = await App.api('/api/config');
        const sep = output_dir.includes('\\') ? '\\' : '/';
        const name = (App.activeTab() ? App.activeTab().name : 'canvas').replace(/[^\w \-]+/g, '_');
        // a tab that never had a PSD gets a file of its own: "Canvas 2 (2).psd" if "Canvas 2.psd" exists
        path = await App.uniquePsdPath(`${output_dir}${sep}psd${sep}${name}.psd`);
        App.psd.path = path; $('#psdPath').value = path; App.saveStateSoon();
      } catch (e) { App.toast(e.message); return; }
    }
    let exists = false, mtime = 0;
    try { const st = await App.api('/api/psd/stat?path=' + encodeURIComponent(path)); exists = st.exists; mtime = st.mtime || 0; } catch (e) { /* new file */ }
    const changedHere = !exists || App.psd.path !== path || App.psd.sig !== App.canvasSig();
    const changedThere = exists && App.psd.path === path && App.psd.mtime && mtime > App.psd.mtime + 0.001;
    if (changedHere) {
      if (changedThere && !confirm('The PSD was changed in the other program since it was last loaded here, and the canvas has changed too.\n\nOK: overwrite the PSD with the canvas.\nCancel: keep the PSD (use Reload to bring it in).')) return;
      if (exists && App.psd.path !== path && !confirm(`Overwrite ${path} with this canvas?`)) return;
      if (!(await exportPsd(path))) return;
    }
    try {
      const r = await App.api('/api/open_external', { path });
      $('#psdWatch').checked = true; App.saveStateSoon();
      App.toast(`Opened in ${r.editor === 'default program' ? 'the default program for .psd' : r.editor.split(/[\\/]/).pop()} – save there and the canvas reloads it.`, 5000);
    } catch (e) { App.toast(e.message, 6000); }
  };

  /* First free file name: "x.psd", "x (2).psd", "x (3).psd", ... */
  App.uniquePsdPath = async function (path) {
    const m = path.match(/^(.*?)(?: \((\d+)\))?(\.psd)$/i);
    if (!m) return path;
    const taken = new Set(App.tabs.filter(t => t.id !== App.tabId).map(t => (t.id === App.tabId ? App.psd.path : t.doc.psd.path)).filter(Boolean).map(p => p.toLowerCase()));
    for (let i = m[2] ? +m[2] : 1; i < 1000; i++) {
      const p = i === 1 ? `${m[1]}${m[3]}` : `${m[1]} (${i})${m[3]}`;
      if (taken.has(p.toLowerCase())) continue;
      try { if (!(await App.api('/api/psd/stat?path=' + encodeURIComponent(p))).exists) return p; } catch (e) { return p; }
    }
    return path;
  };

  /* ---------- images ---------- */
  let pickCb = null;
  App.pickImage = function (cb) { pickCb = cb; $('#fileImage').click(); };
  /* Put an image on a new raster layer, centred on a world point, at its own size. */
  App.importImageSrc = async function (src, name, at) {
    const img = await App.loadImage(src);
    let w = img.naturalWidth, h = img.naturalHeight;
    const k = Math.min(1, App.MAX_LAYER / w, App.MAX_LAYER / h);
    if (k < 1) { w = Math.round(w * k); h = Math.round(h * k); App.toast(`Image scaled down to ${w} × ${h} (layer limit ${App.MAX_LAYER} px).`, 5000); }
    const c = App.makeCanvas(w, h), x = c.getContext('2d');
    x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, w, h);
    const first = App.pristine && App.layers.length <= 1;
    App.pushDocUndo();                      // one undo step removes the imported image again
    if (first) App.layers = [];             // the untouched starter layer makes way for the image
    const p = at || App.dropPoint();
    const L = App.newLayer('raster', name);
    App.setLayerCanvas(L, c, first ? App.bbox.x : p.x - w / 2, first ? App.bbox.y : p.y - h / 2);
    App.addRasterOnTop(L, true);
    App.pristine = false;
    if (first) App.fitView();
    App.setTool('move');                    // ready to drag it where it belongs
    App.layersChanged();
    return L;
  };

  /* ---------- a generated picture (and / or the .json saved next to it) into the Canvas ----------
     r: {image: data URL | null, name, meta | null, meta_from}. The picture becomes a layer: where it was generated
     (the box it came from) when its settings say so, else as the whole canvas when the canvas is empty, else in
     the middle of the box. The prompt and settings go into the panel (as Reuse does, seed included). */
  App.openGenerated = async function (r) {
    if (App.mode() !== 'canvas') { App.toast('Open it in a Canvas tab.'); return; }
    const meta = r.meta || null;
    const fromOtherTab = meta && (meta.tab === 'upscale' || meta.tab === 'restore');
    const usable = meta && !fromOtherTab && (meta.settings || meta.model);
    let L = null;
    if (r.image) {
      let img;
      try { img = await App.loadImage(r.image); } catch (e) { App.toast(e.message); return; }
      const w = Math.min(img.naturalWidth, App.MAX_LAYER), h = Math.min(img.naturalHeight, App.MAX_LAYER);
      const bb = meta && meta.bbox, empty = App.pristine || !App.layers.some(l => l.type === 'raster');
      let x, y;
      if (bb && Math.abs(bb.w - w) <= 1 && Math.abs(bb.h - h) <= 1) { x = bb.x; y = bb.y; App.setBBox(x, y, w, h); }
      else if (empty) { x = 0; y = 0; App.setBBox(0, 0, w, h); }
      else { const b = App.bbox; x = Math.round(b.x + (b.w - w) / 2); y = Math.round(b.y + (b.h - h) / 2); }
      try {
        L = await App.importImageSrc(r.image, r.name || App.nextLayerName('raster'), { x: x + w / 2, y: y + h / 2 });
        if (L) { App.setLayerCanvas(L, L.canvas, x, y); if (meta) L.gen = App.genRecord(meta); App.layersChanged(); }
      } catch (e) { App.toast(e.message); return; }
      if (empty) App.fitView && App.fitView();
    }
    if (usable) App.reuseSettings(meta);          // its own toast names the seed
    const what = [L ? `layer "${L.name}"` : null, usable ? `prompt and settings${r.meta_from === 'png' ? ' (from the picture)' : ''}` : null].filter(Boolean);
    const seed = usable && meta.seed != null ? ` · seed ${meta.seed} (tick Random to vary it)` : '';
    const note = !meta ? ' – no settings from this app found with it.'
      : fromOtherTab ? ` – its settings are for the ${meta.tab === 'upscale' ? 'Upscale' : 'Restoration'} tab, so only the picture was added.` : '.';
    App.toast(what.length ? `Opened: ${what.join(' + ')}${seed}${note}` : 'Nothing to open.', 6000);
  };
  async function openGeneratedDialog() {
    try {
      const p = (await App.api('/api/dialog', { mode: 'output', dir: App.ui.lastOutputDir || '' })).path;
      if (!p) return;
      App.ui.lastOutputDir = p.replace(/[\\/][^\\/]*$/, '');
      await App.openGenerated(await App.api('/api/open_output', { path: p }));
    } catch (e) { App.toast(e.message, 6000); }
  }
  App.openGeneratedDialog = openGeneratedDialog;
  // dropped files: a .json opens with the dropped picture of the same name; a lone .json brings only its settings
  async function dropGenerated(files, at) {
    const stem = f => f.name.replace(/\.[^.]+$/, '').toLowerCase();
    const jsons = files.filter(f => /\.json$/i.test(f.name)), used = new Set();
    for (const j of jsons) {
      let meta = null;
      try { meta = JSON.parse(await j.text()); } catch (e) { App.toast(`${j.name}: not readable JSON.`); continue; }
      if (!meta || typeof meta !== 'object' || !('settings' in meta || 'model' in meta || 'positive' in meta)) { App.toast(`${j.name} has no settings from this app.`); continue; }
      const img = files.find(f => f.type.startsWith('image/') && stem(f) === stem(j));
      if (img) used.add(img);
      if (img && App.metaFits(meta)) await App.bringPicture({ src: await App.readFile(img), name: img.name.replace(/\.[^.]+$/, ''), at, meta });
      else await App.openGenerated({ image: img ? await App.readFile(img) : null, name: stem(j), meta, meta_from: 'json' });
    }
    return used;
  }

  async function snapshot() {
    const full = App.contentRect(l => l.visible && (l.type === 'raster' || l.type === 'inpaint'));
    if (!full) { App.toast('Nothing to save: the visible layers are empty.'); return; }
    try {
      const r = await App.api('/api/snapshot', {
        image: App.composeBox(l => l.type === 'raster', true, full).toDataURL('image/png'),
        mask: App.layers.some(l => l.type === 'inpaint' && App.isUsed(l)) ? App.composeBox(l => l.type === 'inpaint' && App.isUsed(l), false, full, true).toDataURL('image/png') : null,
        settings: App.settings,
        regions: App.layers.filter(l => l.type === 'region').map(l => ({ name: l.name, prompt: l.prompt, negative: l.negative || '', strength: l.strength })),
      });
      App.toast('Saved ' + r.saved.length + ' file(s) to the outputs folder.');
    } catch (e) { App.toast(e.message, 6000); }
  }

  function newCanvas() {
    if (!App.pristine && !confirm('Start a new canvas? Unsaved layers are lost.')) return;
    App.layers = []; App.undo.length = 0; App.redo.length = 0; App.stagingDiscard();
    const n = App.fam().native || 1024;
    App.setBBox(0, 0, n, n);
    App.addLayer(App.newLayer('raster', 'Layer 1'), null, true); App.pristine = true;
    App.psd.origin = null;
    App.fitView(); App.saveStateSoon();
  }

  async function settingsDialog() {
    const dlg = $('#dlgSettings');
    const { config: c, output_dir } = await App.api('/api/config');
    $('#cfgComfy').value = c.comfy_url; $('#cfgUi').value = c.ui_mode; $('#cfgBrowser').value = c.browser_path || '';
    $('#cfgOut').value = c.output_dir; $('#cfgOut').title = output_dir;
    $('#cfgSave').checked = c.save_generations; $('#cfgSaveMask').checked = c.save_init_and_mask;
    $('#cfgPreview').value = c.preview_method || 'auto';
    $('#cfgEditor').value = c.external_editor || ''; $('#cfgSession').value = c.session_autosave_seconds || 60;
    dlg.returnValue = '';
    dlg.onclose = async () => {
      if (dlg.returnValue !== 'ok') return;
      await App.api('/api/config', {
        comfy_url: $('#cfgComfy').value.trim(), ui_mode: $('#cfgUi').value, browser_path: $('#cfgBrowser').value.trim(),
        output_dir: $('#cfgOut').value.trim() || 'outputs', save_generations: $('#cfgSave').checked, save_init_and_mask: $('#cfgSaveMask').checked, preview_method: $('#cfgPreview').value,
        external_editor: $('#cfgEditor').value.trim(), session_autosave_seconds: Math.max(10, +$('#cfgSession').value || 60),
      });
      App.loadModels(true);
    };
    dlg.showModal();
  }

  function pasteInternal() {
    if (App.layerClip && App.layerClip.clip && App.clip === App.layerClip.clip) { App.pasteLayers(true); return; }
    if (!App.clip) { App.toast('Nothing to paste. Copy an image, or use Ctrl+C on a layer first.'); return; }
    App.importImageSrc(App.clip.toDataURL('image/png'), 'Pasted');
  }

  // after a (re)load from the PSD the canvas equals the file: External edit can open it without re-exporting
  const openPsdOrig = App.openPsdPath;
  App.openPsdPath = async function (...args) { const r = await openPsdOrig(...args); App.psd.sig = App.canvasSig(); return r; };

  App.initFiles = function () {
    // File and Edit menus: one open at a time; hovering the other while one is open switches
    const menus = [['#btnFile', '#fileMenu .menulist'], ['#btnEdit', '#editMenu .menulist']].map(([b, m]) => [$(b), $(m)]);
    const closeMenus = () => menus.forEach(([, m]) => { m.hidden = true; });
    for (const [btn, list] of menus) {
      btn.addEventListener('click', e => { e.stopPropagation(); const was = list.hidden; closeMenus(); list.hidden = !was; });
      btn.addEventListener('mouseenter', () => { if (menus.some(([, m]) => !m.hidden) && list.hidden) { closeMenus(); list.hidden = false; } });
    }
    document.addEventListener('click', closeMenus);
    const acts = {
      new: newCanvas, copy: () => App.copy(false, false), copyMerged: () => App.copy(true, false), cut: () => App.copy(false, true),
      paste: () => pasteInternal(),
      importImage: () => App.pickImage(null), openGenerated: openGeneratedDialog, openPsd, exportPsd, snapshot,
      newTabCanvas: () => App.newTab('canvas'), newTabGenerate: () => App.newTab('generate'), newTabUpscale: () => App.newTab('upscale'), newTabRestore: () => App.newTab('restore'), newTab3D: () => App.newTab('view3d'), newTabDream: () => App.newTab('dream'),
      dupTab: () => App.duplicateTab(App.tabId),
      closeOthers: () => App.closeTabsAsk(App.tabs.filter(t => t.id !== App.tabId).map(t => t.id), 'Close the other tabs?'),
      closeAll: () => App.closeTabsAsk(App.tabs.map(t => t.id), 'Close all tabs?'),
      openProject: () => App.projectsDialog(), saveProject: () => App.saveProject(App.tabId), saveProjectAs: () => App.saveProject(App.tabId, true),
      manager: () => App.openManager(), queue: () => App.openQueue(), preferences: () => App.openPreferences(), settings: () => settingsDialog().catch(e => App.toast(e.message)), quit: () => App.requestQuit(), restart: () => App.requestRestart(),
      reloadPsd: () => App.openPsdPath($('#psdPath').value, true),
      undo: () => App.doUndo(), redo: () => App.doRedo(), resetPanels: () => App.resetPanels(),
      adjust: () => { const L = App.active(); if (L && L.type === 'raster') App.layerBar.open(L); else App.toast('Select a raster layer first.'); },
      bgfix: () => App.openBgfix(),
      clearBox: () => { const L = App.active(), b = App.bbox; if (L && App.sel) App.selection.eraseOn(App.mask.target(L)); else if (L && App.mask.editing(L)) App.mask.fill([L], false); else if (L) { App.pushUndo(L); L.ctx.clearRect(b.x - L.x, b.y - L.y, b.w, b.h); App.layersChanged(); } },
      selectAll: () => { App.selIds = new Set(App.layers.map(l => l.id)); if (!App.active() && App.layers.length) App.activeId = App.layers[App.layers.length - 1].id; App.layersChanged(); },
      dupLayers: () => App.duplicateSelected(), mergeLayers: () => App.mergeSelected(), deleteLayers: () => App.deleteSelected(),
      boxContent: () => App.boxAround(App.layers.filter(l => l.visible && l.type === 'raster')),
      boxLayer: () => { const L = App.active(); if (L) App.boxAround([L]); },
      fitBox: () => App.fitToBox(App.selected(), 'fit'), cropBox: () => App.cropToBox(App.selected()),
      openOutputs: () => App.api('/api/open_outputs', {}).catch(e => App.toast(e.message)),
    };
    $$('#fileMenu [data-act], #editMenu [data-act]').forEach(b => b.addEventListener('click', () => acts[b.dataset.act]()));
    $('#btnPsdReload').addEventListener('click', acts.reloadPsd);
    $('#btnPsdBrowse').addEventListener('click', async () => {
      try { const p = (await App.api('/api/dialog', { mode: 'open' })).path; if (p) { $('#psdPath').value = p; App.psd.path = p; App.psd.mtime = 0; App.saveStateSoon(); } }
      catch (e) { App.toast(e.message, 6000); }
    });
    $('#btnExtEdit').addEventListener('click', () => App.externalEdit());
    $('#psdPath').addEventListener('change', e => { App.psd.path = e.target.value.trim(); App.psd.mtime = 0; App.saveStateSoon(); });
    $('#psdWatch').addEventListener('change', App.saveStateSoon);
    $('#fileImage').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      const src = await App.readFile(f);
      try {
        if (pickCb) pickCb(await App.loadImage(src), src); else await App.bringPicture({ src, name: f.name.replace(/\.[^.]+$/, ''), file: App.mode() === 'canvas' ? f : null });
      } catch (err) { App.toast(err.message); }
      pickCb = null;
    });
    $('#filePsd').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      try {
        const doc = await App.api('/api/psd/upload', await App.readFile(f, 'buffer'), true);
        await applyPsd(doc, false);
        App.toast('Opened ' + doc.layers.length + ' layer(s). Enter the file path in the top bar to enable Reload.');
      } catch (err) { App.toast(err.message, 6000); }
    });
    // drag & drop: images land where they are dropped
    const stage = $('#stage');
    stage.addEventListener('dragover', e => e.preventDefault());
    stage.addEventListener('drop', async e => {
      e.preventDefault();
      if (App.mode() !== 'canvas') return;          // Generate / Upscale views handle their own drops
      const at = App.eventPoint(e);
      const files = [...e.dataTransfer.files];
      const used = await dropGenerated(files, at), single = files.filter(f => f.type.startsWith('image/') && !used.has(f)).length === 1;
      for (const f of files) {
        if (used.has(f) || /\.json$/i.test(f.name)) continue;
        if (/\.psd$/i.test(f.name)) { const doc = await App.api('/api/psd/upload', await App.readFile(f, 'buffer'), true).catch(err => App.toast(err.message)); if (doc) await applyPsd(doc, false); }
        else if (f.type.startsWith('image/')) {
          // one picture this app made: ask what to do with it; several: layers, each remembers its settings
          await App.bringPicture({ src: await App.readFile(f), name: f.name.replace(/\.[^.]+$/, ''), at, file: f, ask: single });
        }
      }
    });
    // Ctrl+V: an image from the system clipboard, else whatever was last copied inside the app
    window.addEventListener('paste', async e => {
      if (/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
      if (App.mode() === 'upscale' || App.mode() === 'restore') {           // paste = the picture to upscale / restore
        const it = Array.from((e.clipboardData && e.clipboardData.items) || []).find(x => x.type.startsWith('image/'));
        if (it) { e.preventDefault(); App.setUpscaleSource(await App.readFile(it.getAsFile()), 'pasted'); }
        else if (App.clip) App.setUpscaleSource(App.clip.toDataURL('image/png'), 'copied');
        return;
      }
      if (App.mode() !== 'canvas') return;
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []).filter(it => it.type.startsWith('image/'));
      if (items.length) {
        e.preventDefault();
        const fs = items.map(it => it.getAsFile()), l = await Promise.all(fs.map(f => App.readFile(f)));
        if (l.length === 1 && await App.clipIsLayers(l[0])) { App.pasteLayers(true); return; }
        for (let i = 0; i < l.length; i++) await App.bringPicture({ src: l[i], name: 'Pasted', file: fs[i], ask: l.length === 1 });
      }
      else pasteInternal();
    });
    // auto-reload when the PSD changes on disk
    setInterval(async () => {
      if (!$('#psdWatch').checked || !App.psd.path || !App.psd.mtime || App.isDragging() || App.job) return;
      try {
        const st = await App.api('/api/psd/stat?path=' + encodeURIComponent(App.psd.path));
        if (st.exists && st.mtime > App.psd.mtime + 0.001) { App.psd.mtime = st.mtime; await App.openPsdPath(App.psd.path, true); }
      } catch (e) { /* server busy */ }
    }, 1500);
  };
})();

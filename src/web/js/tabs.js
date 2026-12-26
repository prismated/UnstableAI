/* Tabs. Each tab is a separate document: its own mode (Canvas / Generate / Upscale), settings, layers,
   bounding box, view, undo history, references and results. The active tab's document lives in the
   usual App fields (App.layers, App.settings, ...), so the rest of the app needs no knowledge of tabs;
   switching stores those fields into the old tab and loads the new tab's into App.
   One ComfyUI job runs at a time; it belongs to the tab that started it and keeps delivering there
   while you work in another tab. */
'use strict';
(function () {
  const DOC_KEYS = ['layers', 'groups', 'activeId', 'bbox', 'view', 'undo', 'redo', 'refs', 'settings', 'psd', 'staging',
    'pristine', 'gallery', 'upscale', 'regionView', 'selIds', 'wf', 'v3', 'pboxes', 'sel'];
  const MODES = {
    canvas: { label: 'Canvas', icon: '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4zM6 6v12h12V6z" fill-rule="evenodd"/><path d="M8 15l3-4 2 3 2-2 3 3z"/></svg>' },
    generate: { label: 'Generate', icon: '<svg viewBox="0 0 24 24"><path d="M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z"/></svg>' },
    upscale: { label: 'Upscale', icon: '<svg viewBox="0 0 24 24"><path d="M3 13h8v8H3zM14 3h7v7h-2V6.4l-5.3 5.3-1.4-1.4L17.6 5H14z"/></svg>' },
    view3d: { label: '3D View', icon: '<svg viewBox="0 0 24 24"><path d="M12 2 3 7v10l9 5 9-5V7zm0 2.3 6.6 3.7L12 11.7 5.4 8zM5 9.7l6 3.4v6.6l-6-3.4zm8 10V13.1l6-3.4v6.6z"/></svg>' },
    restore: { label: 'Restoration', icon: '<svg viewBox="0 0 24 24"><path d="M3 5h12v2H5v12h12v-6h2v8H3z"/><path d="M19 1l1.1 2.9L23 5l-2.9 1.1L19 9l-1.1-2.9L15 5l2.9-1.1zM12 8l.8 2.2L15 11l-2.2.8L12 14l-.8-2.2L9 11l2.2-.8z"/></svg>' },
    dream: { label: 'Dream Machine', flag: 'dream', icon: '<svg viewBox="0 0 24 24"><path d="M14.5 2.5a8.5 8.5 0 1 0 7 13.4A9 9 0 0 1 14.5 2.5z"/><path d="M18 3l.8 2.2L21 6l-2.2.8L18 9l-.8-2.2L15 6l2.2-.8zM8 2l.5 1.5L10 4l-1.5.5L8 6l-.5-1.5L6 4l1.5-.5z"/></svg>' },
    dreamdebug: { label: 'Dream Debug', flag: 'dreamdebug', icon: '<svg viewBox="0 0 24 24"><path d="M14.5 2.5a8.5 8.5 0 1 0 7 13.4A9 9 0 0 1 14.5 2.5z"/><path d="M15 12h7v2h-7zM15 16h7v2h-7zM15 8h7v2h-7z"/></svg>' },
    workflow: { label: 'Workflow', icon: '<svg viewBox="0 0 24 24"><path d="M3 4h7v5H3zM14 15h7v5h-7zM14 4h7v5h-7z"/><path d="M10 6.5h2.5c1 0 1.5.5 1.5 1.5v0M10 6.5h1v10.5h3" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>' },
  };
  App.MODES = MODES;
  /* a tab type behind a developer flag in config.json ("dream", "dreamdebug") only exists when the flag is on */
  App.modeOn = m => !!MODES[m] && (!MODES[m].flag || !!(App.flags || {})[MODES[m].flag]);
  App.tabs = [];
  App.tabId = null;
  let tabSeq = 1;

  const clone = o => JSON.parse(JSON.stringify(o));
  App.activeTab = () => App.tabs.find(t => t.id === App.tabId) || null;
  App.mode = () => (App.activeTab() || { mode: 'canvas' }).mode;
  App.tabById = id => App.tabs.find(t => t.id === id) || null;
  /* A document field of any tab (the live App field for the active tab). */
  App.docGet = (id, k) => id === App.tabId ? App[k] : (App.tabById(id) || { doc: {} }).doc[k];
  App.docSet = (id, k, v) => { if (id === App.tabId) App[k] = v; else { const t = App.tabById(id); if (t) t.doc[k] = v; } };

  App.defaultUpscale = () => ({
    method: 'tiled', source: null, source_name: '', target: 'scale', scale: 2, mp: 4, tile: 1024, overlap: 128,
    tile_mp: 2, denoise: 0.35, keep_colors: 0, upscale_model: '', cn_type: 'none', cn_model: '', cn_strength: 0.6,
    cn_end: 0.9, union_modes: ['tile'], turbo: true, steps: 0, restore_lora: '', restore_weight: 1, turbo_lora: '',
    turbo_weight: 1, prompt: '', qkeep_colors: 1, qdenoise: 1, llm_tokens: 0, llm_prompt: '', llm_clip: '', llm_describe: false, llm_reuse: true, desc_saved: null, results: [], sel: -1, tiled_family: 'sdxl',
    sv_model: '', sv_blur: true, sv_color: 'lab', sv_input_noise: 0, sv_latent_noise: 0, sv_swap: 36, sv_attention: 'sdpa', sv_compile: false, sv_tile: 1024, sv_overlap: 256,
    ...(App.enhanceDefaults ? App.enhanceDefaults() : {}),
  });
  function freshRegionView() { return { on: false, key: null, img: null, stats: null, bbox: null, size: null, busy: false }; }
  function freshDoc(mode, settings) {
    const n = 1024;
    return {
      layers: [], groups: [], activeId: null, bbox: { x: 0, y: 0, w: n, h: n }, view: { scale: 1, ox: 0, oy: 0 }, undo: [], redo: [],
      refs: [], settings: clone(settings || App.settings), psd: { path: '', mtime: 0, origin: null }, staging: null,
      pristine: true, gallery: [], upscale: App.defaultUpscale(), regionView: freshRegionView(), selIds: new Set(),
      wf: mode === 'workflow' && App.freshWorkflow ? App.freshWorkflow() : null,
      v3: mode === 'view3d' && App.freshV3 ? App.freshV3() : null,
      pboxes: [], sel: null,
    };
  }
  function stash() {
    const t = App.activeTab(); if (!t) return;
    for (const k of DOC_KEYS) t.doc[k] = App[k];
  }

  function nameFor(mode) {
    const base = MODES[mode].label, used = new Set(App.tabs.map(t => t.name));
    if (!used.has(base)) return base;
    let i = 2; while (used.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  }

  /* ---------- switching ---------- */
  App.switchTab = function (id) {
    const t = App.tabById(id);
    if (!t || id === App.tabId) return;
    if (App.closeMaskPanel) App.closeMaskPanel(true);          // work open on this canvas is kept, not lost
    if (App.xform && App.xform.on) App.xform.end(true);
    if (App.text) App.text.finish();
    if (App.maskEdit != null) { App.maskEdit = null; App.mask.sync(); }
    stash();
    App.tabId = id;
    for (const k of DOC_KEYS) App[k] = t.doc[k];
    if (t.mode === 'canvas') App.lastCanvasTab = id;
    applyMode();
    refreshAll();
    renderTabs();
    if (App.selection) App.selection.sync();
    if (App.text) App.text.sync(true);
    App.saveStateSoon();
  };
  function refreshAll() {
    const t = App.activeTab();
    if (!Array.isArray(App.settings.loras)) App.settings.loras = [];
    if (t.mode === 'canvas' && !App.layers.length) { App.addLayer(App.newLayer('raster', 'Layer 1'), null, true); App.pristine = true; }
    $('#psdPath').value = App.psd.path || '';
    App.populateModels();               // model selects, LoRAs, references, settings fields, layer settings
    App.layersChanged();
    App.setBBox(App.bbox.x, App.bbox.y, App.bbox.w, App.bbox.h, true);
    App.refreshBBoxUI();
    App.updateStaging();
    if (App.renderPboxes) App.renderPboxes();
    if (t.mode === 'canvas' && t.doc.needFit) { t.doc.needFit = false; requestAnimationFrame(() => App.fitView()); }
    App.updateJobUI();
    App.renderGallery && App.renderGallery();
    App.renderUpscale && App.renderUpscale();
    App.renderDream && App.renderDream();
    App.renderDreamDebug && App.renderDreamDebug();
    App.renderWorkflow && App.renderWorkflow();
    App.renderV3 && App.renderV3();
    App.requestRender();
  }
  /* Show only what belongs to the current mode: elements carry data-modes="canvas generate ...". */
  function applyMode() {
    const m = App.mode();
    [...document.body.classList].filter(c => c.startsWith('mode-')).forEach(c => document.body.classList.remove(c));   // every mode, Dream included
    document.body.classList.add('mode-' + m);
    for (const e of $$('[data-modes]')) e.classList.toggle('modehide', !e.dataset.modes.split(/\s+/).includes(m));
    App.homeRefs && App.homeRefs();
    $('#btnGenerate').textContent = m === 'upscale' ? 'Upscale' : m === 'restore' ? 'Restore' : m === 'dream' ? 'Dream' : m === 'view3d' ? 'Generate 3D' : 'Generate';
    App.queueBadge && App.queueBadge();
    App.requestRender();
  }
  App.applyMode = applyMode;

  /* ---------- create / duplicate / close ---------- */
  App.newTab = function (mode, opts) {
    if (!App.modeOn(mode)) mode = 'canvas';            // a flag-only tab type that is switched off
    opts = opts || {};
    stash();
    const base = opts.settings || App.settings;
    const t = { id: 't' + (tabSeq++), name: opts.name || nameFor(mode), mode, doc: freshDoc(mode, base) };
    if (mode === 'canvas') t.doc.needFit = true;
    if (mode === 'upscale' && App.models.families && t.doc.settings.family !== 'qwen21') t.doc.upscale.tiled_family = t.doc.settings.family;
    if (mode === 'restore') App.initRestoreState(t.doc.upscale);
    const at = App.tabs.findIndex(x => x.id === App.tabId);
    App.tabs.splice(at < 0 ? App.tabs.length : at + 1, 0, t);
    if (opts.activate !== false) App.switchTab(t.id); else renderTabs();
    // restoration is Qwen-Image 2.1 only: the tab starts on that family (once it is active)
    if (mode === 'restore' && opts.activate !== false && App.settings.family !== 'qwen21' && App.models.families && App.models.families.qwen21) App.switchFamily('qwen21');
    return t;
  };
  App.duplicateTab = function (id) {
    stash();
    const src = App.tabById(id || App.tabId); if (!src) return;
    const d = src.doc;
    const t = { id: 't' + (tabSeq++), name: uniqueName(src.name + ' copy'), mode: src.mode, doc: freshDoc(src.mode, d.settings) };
    Object.assign(t.doc, {
      bbox: clone(d.bbox), view: clone(d.view), refs: clone(d.refs), psd: { path: '', mtime: 0, origin: null },
      v3: d.v3 ? clone(d.v3) : t.doc.v3,
      pristine: d.pristine, gallery: d.gallery.map(it => Object.assign({}, it)), upscale: Object.assign(clone(Object.assign({}, d.upscale, { results: [] })), { results: d.upscale.results.map(r => Object.assign({}, r)) }),
    });
    t.doc.groups = clone(d.groups || []);
    // layers: pixel buffers copied; processed control maps are rebuilt on demand
    t.doc.layers = d.layers.map(L => {
      const { id, canvas, ctx, proc, _tb, procErr, procBusy, ver, smart, mask, adj, _ax, _mx, _pv, _edge, ...rest } = L;
      const D = App.newLayer(L.type, L.name, rest);
      D.name = L.name;
      App.setLayerCanvas(D, App.cloneCanvas(L.canvas), L.x, L.y); App.smart.copy(L, D); App.mask.copy(L, D); App.adjust.copy(L, D);
      if (L.id === d.activeId) t.doc.activeId = D.id;
      return D;
    });
    const at = App.tabs.findIndex(x => x.id === src.id);
    App.tabs.splice(at + 1, 0, t);
    App.switchTab(t.id);
    // its own PSD next to the source's: "<folder>\<copy tab name>.psd" (first free name) - never the source's file
    if (src.mode === 'canvas' && d.psd.path) {
      const dir = d.psd.path.replace(/[\\/][^\\/]*$/, ''), sep = d.psd.path.includes('\\') ? '\\' : '/';
      App.uniquePsdPath(`${dir}${sep}${t.name.replace(/[^\w \-]+/g, '_')}.psd`).then(p => {
        App.docSet(t.id, 'psd', Object.assign(App.docGet(t.id, 'psd') || {}, { path: p }));
        if (App.tabId === t.id) $('#psdPath').value = p;
        App.saveStateSoon();
      });
    }
    return t;
  };
  function uniqueName(n) {
    const used = new Set(App.tabs.map(t => t.name));
    if (!used.has(n)) return n;
    let i = 2; while (used.has(`${n} ${i}`)) i++;
    return `${n} ${i}`;
  }
  /* force = already asked (see App.closeTabsAsk, which offers to save unsaved canvases as projects). */
  App.closeTab = function (id, force) {
    const t = App.tabById(id); if (!t) return;
    if (!force) { App.closeTabsAsk([id], `Close "${t.name}"?`); return; }
    if (App.tabs.length === 1) {          // never empty: the last tab is replaced by a fresh one of the same kind
      App.newTab(t.mode);
    }
    const i = App.tabs.findIndex(x => x.id === id);
    if (id === App.tabId) {
      const next = App.tabs[i + 1] || App.tabs[i - 1];
      App.switchTab(next.id);
    }
    App.tabs.splice(App.tabs.findIndex(x => x.id === id), 1);
    if (App.lastCanvasTab === id) App.lastCanvasTab = null;
    renderTabs(); App.saveStateSoon();
  };
  App.renameTab = function (id) {
    const t = App.tabById(id); if (!t) return;
    const el = $(`#tabbar .tab[data-id="${id}"] .tname`); if (!el) return;
    const inp = App.el('input', { type: 'text', value: t.name, class: 'tabedit', maxLength: 40 });
    el.replaceWith(inp); inp.focus(); inp.select();
    let fin = false;
    const done = ok => { if (fin) return; fin = true; if (ok && inp.value.trim() && inp.value.trim() !== t.name) { t.name = inp.value.trim(); t.renamed = true; } renderTabs(); App.saveStateSoon(); };
    inp.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
    inp.addEventListener('blur', () => done(true));
  };

  /* Run fn with another tab's document loaded into App (synchronously), e.g. to compose its bounding box. */
  App.withTab = function (id, fn) {
    if (id === App.tabId) return fn();
    const t = App.tabById(id); if (!t) return undefined;
    const keep = {};
    for (const k of DOC_KEYS) { keep[k] = App[k]; App[k] = t.doc[k]; }
    try { return fn(); } finally { for (const k of DOC_KEYS) App[k] = keep[k]; }
  };

  /* The canvas tab that "Send to canvas" uses: the last canvas tab you worked in, else a new one. */
  App.canvasTabForSend = function () {
    const t = App.tabById(App.lastCanvasTab) || App.tabs.find(x => x.mode === 'canvas');
    return t || App.newTab('canvas', { activate: false });
  };

  /* ---------- tab bar ---------- */
  function renderTabs() {
    const bar = $('#tabList'); bar.textContent = '';
    for (const t of App.tabs) {
      const busy = App.job && App.job.tabId === t.id;
      const dirty = App.tabDirty && App.tabDirty(t);
      const el = App.el('div', { class: 'tab' + (t.id === App.tabId ? ' active' : '') + (busy ? ' busy' : '') + (dirty ? ' dirty' : ''),
        title: `${MODES[t.mode].label} tab${t.projectPath ? ' · project ' + t.projectName : ''}${dirty ? ' · unsaved changes' : ''} · double-click to rename · right-click for more`, draggable: true });
      el.dataset.id = t.id;
      const ic = App.el('span', { class: 'ticon' }); ic.innerHTML = MODES[t.mode].icon;
      const x = App.el('button', { class: 'tclose', title: 'Close tab' }, '×');
      x.addEventListener('click', e => { e.stopPropagation(); App.closeTab(t.id); });
      el.append(ic, App.el('span', { class: 'tname' }, t.name), App.el('i', { class: 'tbusy' }), x);
      el.addEventListener('click', () => App.switchTab(t.id));
      el.addEventListener('dblclick', () => App.renameTab(t.id));
      el.addEventListener('auxclick', e => { if (e.button === 1) App.closeTab(t.id); });
      el.addEventListener('contextmenu', e => { e.preventDefault(); tabMenu(t, e.clientX, e.clientY); });
      el.addEventListener('dragstart', e => { e.dataTransfer.setData('text/x-tab', t.id); if (App.tabDragStart) App.tabDragStart(t, e); });
      el.addEventListener('dragend', e => { if (App.tabDragEnd) App.tabDragEnd(t, e); });
      el.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-tab')) e.preventDefault(); });
      el.addEventListener('drop', e => {
        const from = e.dataTransfer.getData('text/x-tab'); if (!from || from === t.id || !App.tabById(from)) return;
        e.preventDefault();
        if (App.tabDroppedHere) App.tabDroppedHere();
        const a = App.tabs.findIndex(x => x.id === from), moved = App.tabs.splice(a, 1)[0];
        App.tabs.splice(App.tabs.findIndex(x => x.id === t.id) + (a <= App.tabs.findIndex(x => x.id === t.id) ? 1 : 0), 0, moved);
        renderTabs(); App.saveStateSoon();
      });
      bar.append(el);
    }
    syncAddButton();
  }
  App.renderTabs = renderTabs;
  // the "+" button takes the exact height of a tab and sits on the same baseline,
  // above the tab strip's scrollbar when the tabs overflow
  function syncAddButton() {
    const add = $('#tabAdd'), bar = $('#tabList'), t = bar && bar.querySelector('.tab');
    if (!add || !t) return;
    add.style.height = t.offsetHeight + 'px';
    add.style.marginBottom = Math.max(0, bar.offsetHeight - bar.clientHeight) + 'px';
  }
  App.syncAddButton = syncAddButton;
  if (window.ResizeObserver) new ResizeObserver(syncAddButton).observe($('#tabList'));
  function popMenu(items, x, y) {
    const m = $('#tabMenu'); m.textContent = '';
    for (const it of items) {
      if (!it) continue;
      if (it === '-') { m.append(App.el('hr')); continue; }
      const b = App.el('button', { title: it.title || '' }, it.label);
      b.addEventListener('click', () => { m.hidden = true; it.run(); });
      m.append(b);
    }
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) / App.Z() + 'px'; m.style.top = Math.min(y, innerHeight - r.height - 8) / App.Z() + 'px';
  }
  function tabMenu(t, x, y) {
    popMenu([
      { label: 'Duplicate tab', run: () => App.duplicateTab(t.id) },
      { label: 'Rename…', run: () => { App.switchTab(t.id); App.renameTab(t.id); } },
      t.mode !== 'canvas' && t.mode !== 'workflow' ? { label: 'Make Canvas from this tab', title: 'A new Canvas tab with this tab\'s picture (the latest image, the selected result, or the source) as its first layer, the box at its size',
        run: () => { App.switchTab(t.id); App.canvasFromTab(); } } : null,
      '-',
      ...Object.keys(MODES).filter(App.modeOn).map(m => ({ label: `New ${MODES[m].label} tab (same settings)`, run: () => { App.switchTab(t.id); App.newTab(m); } })),
      '-',
      { label: 'Save as project' + (t.projectPath ? ' (Ctrl+S)' : '…'), run: () => App.saveProject(t.id) },
      { label: 'Close tab', run: () => App.closeTab(t.id) },
      { label: 'Close other tabs', run: () => App.closeTabsAsk(App.tabs.filter(x => x.id !== t.id).map(x => x.id), 'Close the other tabs?') },
    ], x, y);
  }

  /* ---------- persistence (settings per tab; layers are not saved - use PSD export) ---------- */
  App.tabsState = function () {
    stash();
    return {
      active: App.tabId,
      list: App.tabs.map(t => ({
        id: t.id, name: t.name, mode: t.mode, settings: t.doc.settings, bbox: t.doc.bbox, refs: [],
        projectPath: t.projectPath || null, projectName: t.projectName || null, renamed: !!t.renamed,
        psdPath: t.doc.psd.path,
        gallery: t.doc.gallery.filter(it => it.file).slice(-300).map(it => ({ file: it.file, meta: it.meta, w: it.w, h: it.h })),
        upscale: Object.assign({}, t.doc.upscale, { source: null, results: t.doc.upscale.results.filter(r => r.file).slice(-100).map(r => ({ file: r.file, meta: r.meta, w: r.w, h: r.h, before: App.keptBefore(r) })) }),
        wf: t.mode === 'workflow' ? t.doc.wf : undefined,
        v3: t.mode === 'view3d' && t.doc.v3 ? Object.assign({}, t.doc.v3, { src: null, orig: null, snaps: [] }) : undefined,
      })),
    };
  };
  /* a result's own source picture, as saved with the tab: its address only, never the picture itself */
  App.keptBefore = r => r.before && !r.before.src.startsWith('data:') ? { src: r.before.src, w: r.before.w, h: r.before.h } : undefined;
  App.fileUrl = f => '/api/output_file?path=' + encodeURIComponent(f);
  App.initTabs = function (saved, legacySettings) {
    if (saved && Array.isArray(saved.list) && saved.list.length) {
      for (const s of saved.list) {
        if (!MODES[s.mode] || !App.modeOn(s.mode)) continue;      // Dream / Dream Debug: only with their config.json flag
        const t = { id: s.id || 't' + tabSeq, name: s.name || MODES[s.mode].label, mode: s.mode, doc: freshDoc(s.mode, Object.assign({}, App.settings, s.settings)),
          projectPath: s.projectPath || null, projectName: s.projectName || null, renamed: !!s.renamed };
        const n = parseInt(String(t.id).slice(1), 10); if (n >= tabSeq) tabSeq = n + 1;
        if (s.bbox && s.bbox.w) t.doc.bbox = s.bbox;
        t.doc.psd.path = s.psdPath || '';
        t.doc.gallery = (s.gallery || []).map(it => Object.assign({}, it, { src: App.fileUrl(it.file) }));
        t.doc.upscale = Object.assign(App.defaultUpscale(), s.upscale || {});
        t.doc.upscale.results = (t.doc.upscale.results || []).map(r => Object.assign({}, r, { src: App.fileUrl(r.file) }));
        t.doc.upscale.sel = Math.min(t.doc.upscale.sel, t.doc.upscale.results.length - 1);
        if (s.mode === 'canvas') t.doc.needFit = true;
        if (s.mode === 'workflow' && s.wf && s.wf.nodes) t.doc.wf = s.wf;
        if (s.mode === 'view3d' && s.v3) t.doc.v3 = Object.assign(App.freshV3(), s.v3);
        App.tabs.push(t);
      }
    }
    if (!App.tabs.length) {
      const t = { id: 't' + (tabSeq++), name: 'Canvas', mode: 'canvas', doc: freshDoc('canvas', legacySettings || App.settings) };
      t.doc.bbox = clone(App.bbox); t.doc.psd.path = App.psd.path; t.doc.needFit = true;
      App.tabs.push(t);
    }
    const first = App.tabById(saved && saved.active) || App.tabs[0];
    App.tabId = first.id;
    for (const k of DOC_KEYS) App[k] = first.doc[k];
    if (first.mode === 'canvas') App.lastCanvasTab = first.id;
    applyMode();
    renderTabs();
  };
  App.afterTabsInit = refreshAll;
  /* Session restore: replace the tab list with fresh tabs (documents are filled in afterwards). */
  App.makeTab = function (mode, name, id, settings) {
    const t = { id: id || 't' + (tabSeq++), name: name || MODES[mode].label, mode, doc: freshDoc(mode, Object.assign({}, App.settings, settings || {})) };
    const n = parseInt(String(t.id).slice(1), 10); if (n >= tabSeq) tabSeq = n + 1;
    return t;
  };
  App.activateInitial = function (id) {
    const first = App.tabById(id) || App.tabs[0];
    App.tabId = first.id;
    for (const k of DOC_KEYS) App[k] = first.doc[k];
    if (first.mode === 'canvas') App.lastCanvasTab = first.id;
    applyMode(); renderTabs();
  };

  App.initTabBar = function () {
    $('#tabAdd').addEventListener('click', e => {
      const r = e.currentTarget.getBoundingClientRect();
      popMenu([
        ...Object.keys(MODES).filter(App.modeOn).map(m => ({ label: `New ${MODES[m].label} tab`, run: () => App.newTab(m) })),
        '-',
        { label: 'Duplicate this tab', run: () => App.duplicateTab(App.tabId) },
      ], r.left, r.bottom + 4);
      e.stopPropagation();
    });
    document.addEventListener('click', e => { if (!e.target.closest('#tabMenu, [data-opens-menu]')) $('#tabMenu').hidden = true; });
    window.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || !e.altKey) return;
      if (/^Digit[1-9]$/.test(e.code)) { const t = App.tabs[+e.code.slice(5) - 1]; if (t) { e.preventDefault(); App.switchTab(t.id); } }
    });
  };
})();

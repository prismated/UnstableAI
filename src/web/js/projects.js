/* Projects: a tab saved as one .uai file (JSON) in <outputs>/projects – layers with their pixels and
   recorded prompts, bounding box, view, settings, references and (Generate / Upscale) results.
   A canvas tab that has changes since it was last saved counts as unsaved: closing it, closing all /
   other tabs or quitting asks whether to save it. Tabs that belong to a project reopen it at start. */
'use strict';
(function () {
  const LAYER_SKIP = new Set(['canvas', 'ctx', 'proc', '_tb', 'procErr', 'procBusy', '_thumbKey', 'ver', 'smart', 'mask', 'adj', '_ax', '_mx', '_pv', '_edge']);

  /* ---------- small name dialog (window.prompt is not reliable in the stand-alone window) ---------- */
  App.askName = function (title, value, note, okLabel) {
    return new Promise(res => {
      const d = $('#dlgName');
      $('#nameTitle').textContent = title; $('#nameInput').value = value || ''; $('#nameNote').textContent = note || '';
      $('button[value=ok]', d).textContent = okLabel || 'Save';
      d.returnValue = '';
      d.onclose = () => res(d.returnValue === 'ok' ? $('#nameInput').value.trim() : null);
      d.showModal(); $('#nameInput').select();
    });
  };

  /* ---------- unsaved changes ---------- */
  function sigOf(doc) {
    return doc.layers.map(L => [L.id, L.ver, L.x, L.y, L.visible ? 1 : 0, L.opacity, L.name, L.enabled === false ? 0 : 1, L.blend || '', L.type, L.gid || '', L.gv === false ? 0 : 1, L.ge === false ? 0 : 1,
      L.prompt || '', L.canvas.width, L.canvas.height, App.smart.sig(L), App.mask.sig(L), App.adjust.sig(L)].join(':')).join('|') + '#' + JSON.stringify(doc.bbox) + '#' + JSON.stringify(doc.pboxes || []) + ((doc.groups || []).length ? '#' + JSON.stringify(doc.groups) : '');
  }
  App.canvasSig = () => sigOf(App);
  App.tabDirty = function (t) {
    if (!t || t.mode !== 'canvas') return false;
    const doc = t.id === App.tabId ? App : t.doc;
    if (t.savedSig == null) return (!doc.pristine && doc.layers.some(L => App.layerBounds(L))) || !!(doc.pboxes || []).length;   // never saved: anything painted
    return sigOf(doc) !== t.savedSig;
  };

  /* ---------- save ---------- */
  function serialize(t) {
    return App.withTab(t.id, () => ({
      app: 'UnstableAI', kind: 'project', version: 1, saved: new Date().toISOString(),
      name: t.projectName || t.name, mode: t.mode, settings: App.settings, bbox: App.bbox, view: App.view, refs: App.refs,
      activeId: App.activeId, psdPath: App.psd.path, pboxes: App.pboxes || [], groups: App.groups || [],
      layers: App.layers.map(L => {
        const o = {};
        for (const [k, v] of Object.entries(L)) if (!LAYER_SKIP.has(k) && typeof v !== 'function') o[k] = v;
        o.png = L.canvas.toDataURL('image/png');
        const sm = App.smart.data(L); if (sm) o.smart = sm.src ? Object.assign(sm, { src: sm.src.toDataURL('image/png') }) : sm;
        const mk = App.mask.data(L); if (mk) { o.mask = Object.assign(mk, { png: mk.canvas.toDataURL('image/png') }); delete mk.canvas; }
        const aj = App.adjust.data(L); if (aj) o.adj = aj;
        return o;
      }),
      gallery: App.gallery.filter(it => it.file).map(it => ({ file: it.file, meta: it.meta, w: it.w, h: it.h })),
      upscale: Object.assign({}, App.upscale, { results: App.upscale.results.filter(r => r.file).map(r => ({ file: r.file, meta: r.meta, w: r.w, h: r.h, before: App.keptBefore(r) })) }),
      wf: t.mode === 'workflow' ? App.wf : undefined,
      v3: t.mode === 'view3d' && App.v3 ? App.v3 : undefined,
    }));
  }
  /* moving a tab to another window: the whole tab as project data (+ its name and unsaved state) */
  App.serializeTab = t => Object.assign(serialize(t), { _tabName: t.name, _renamed: !!t.renamed, _dirty: !!(App.tabDirty && App.tabDirty(t)),
    _projectPath: t.projectPath || null, _projectName: t.projectName || null });
  App.applyTabData = async function (data) {
    const t = App.newTab(App.MODES[data.mode] ? data.mode : 'canvas', { activate: false, name: data._tabName || data.name });
    await applyProject(t, data, data._projectPath || null);
    t.projectName = data._projectName || null; t.renamed = !!data._renamed;
    if (data._dirty) t.savedSig = null;             // unsaved changes stay unsaved in the new window
    App.renderTabs();
    return t;
  };
  App.saveProject = async function (id, saveAs) {
    const t = App.tabById(id || App.tabId); if (!t) return false;
    let name = t.projectName || t.name, path = saveAs ? null : t.projectPath;
    if (!path) {
      name = await App.askName(`Save "${t.name}" as a project`, name, 'Saved in the projects folder inside your outputs folder (.uai).');
      if (!name) return false;
    }
    try {
      const r = await App.api('/api/project/save', { name, path, data: serialize(t) });
      t.projectPath = r.path; t.projectName = r.name;
      if (!t.renamed) t.name = r.name;
      t.savedSig = App.withTab(t.id, () => sigOf(App));
      App.renderTabs(); App.saveStateSoon();
      App.toast(`Saved project "${r.name}".`, 2500);
      return true;
    } catch (e) { App.toast('Saving failed: ' + e.message, 6000); return false; }
  };

  /* ---------- open ---------- */
  async function buildLayers(list) {
    const out = [];
    for (const o of list || []) {
      const { png, id, smart, _sname, mask, _mname, adj, ...props } = o;
      const L = App.newLayer(o.type, o.name, props);
      L._oldId = id;
      if (png) {
        const img = await App.loadImage(png);
        const c = App.makeCanvas(img.naturalWidth, img.naturalHeight);
        c.getContext('2d').drawImage(img, 0, 0);
        App.setLayerCanvas(L, c, o.x, o.y);
        if (smart) await App.smart.load(L, smart);
        if (mask) await App.mask.load(L, mask);
        if (adj) await App.adjust.load(L, adj);
      }
      out.push(L);
    }
    return out;
  }
  /* Fill tab t's document from project data (the tab need not be active). */
  async function applyProject(t, data, path) {
    const layers = await buildLayers(data.layers);
    const doc = t.id === App.tabId ? App : t.doc;
    doc.layers = layers;
    doc.groups = Array.isArray(data.groups) ? data.groups.map(g => Object.assign({}, g)) : [];
    const act = layers.find(L => L._oldId === data.activeId) || layers[layers.length - 1];
    doc.activeId = act ? act.id : null;
    doc.selIds = new Set(act ? [act.id] : []);
    layers.forEach(L => delete L._oldId);
    if (data.settings) doc.settings = Object.assign({}, App.settings, data.settings);
    if (data.bbox) doc.bbox = data.bbox;
    if (data.view) doc.view = data.view;
    doc.pboxes = Array.isArray(data.pboxes) ? data.pboxes.map(b => Object.assign({}, b)) : [];
    doc.refs = data.refs || [];
    doc.pristine = !layers.length;
    doc.psd = { path: data.psdPath || '', mtime: 0, origin: null };
    doc.gallery = (data.gallery || []).map(it => Object.assign({}, it, { src: App.fileUrl(it.file) }));
    if (data.upscale) doc.upscale = Object.assign(App.defaultUpscale(), data.upscale, { results: (data.upscale.results || []).map(r => Object.assign({}, r, { src: App.fileUrl(r.file) })) });
    if (data.wf && data.wf.nodes) doc.wf = data.wf;
    if (data.v3) doc.v3 = Object.assign(App.freshV3(), data.v3);
    t.projectPath = path; t.projectName = data.name || t.name;
    t.savedSig = sigOf(doc);
    if (!data.view && t.mode === 'canvas') t.doc.needFit = true;
  }
  App.openProject = async function (path) {
    const open = App.tabs.find(t => t.projectPath === path);
    if (open) { App.switchTab(open.id); App.toast('That project is already open.', 2000); return; }
    let r;
    try { r = await App.api('/api/project/load?path=' + encodeURIComponent(path)); } catch (e) { App.toast(e.message, 5000); return; }
    const data = r.data || {};
    const t = App.newTab(App.MODES[data.mode] ? data.mode : 'canvas', { activate: false, name: r.name || data.name });
    await applyProject(t, data, r.path);
    App.renderTabs();
    App.switchTab(t.id);
    App.toast(`Opened "${t.name}".`, 2000);
  };
  /* At start: tabs that belonged to a project get their layers back from the file. */
  App.reopenProjects = async function () {
    for (const t of App.tabs) {
      if (!t.projectPath) continue;
      try {
        const r = await App.api('/api/project/load?path=' + encodeURIComponent(t.projectPath));
        const keepSettings = t.id === App.tabId ? App.settings : t.doc.settings;
        await applyProject(t, r.data || {}, r.path);
        // settings changed after the last save are newer than the file's
        if (t.id === App.tabId) App.settings = keepSettings; else t.doc.settings = keepSettings;
      } catch (e) { t.projectPath = null; }
    }
    App.afterTabsInit();
    App.renderTabs();
  };

  async function projectsDialog() {
    const d = $('#dlgProjects'), list = $('#projList');
    let r;
    try { r = await App.api('/api/project/list'); } catch (e) { App.toast(e.message); return; }
    $('#projFolder').textContent = r.folder;
    const fill = () => {
      list.textContent = '';
      if (!r.projects.length) list.append(App.el('div', { class: 'note' }, 'No projects yet – use File › Save project.'));
      for (const p of r.projects) {
        const when = new Date(p.mtime * 1000).toLocaleString();
        const row = App.el('div', { class: 'projrow' },
          App.el('span', { class: 'pn', title: p.path }, p.name),
          App.el('small', {}, `${when} · ${(p.size / 1048576).toFixed(1)} MB`),
          App.el('button', { type: 'button', class: 'primary', onclick: () => { d.close(); App.openProject(p.path); } }, 'Open'),
          App.el('button', { type: 'button', title: 'Delete the project file', onclick: async () => {
            if (!confirm(`Delete the project "${p.name}"? This removes the file.`)) return;
            await App.api('/api/project/delete', { path: p.path }).catch(e => App.toast(e.message));
            r.projects = r.projects.filter(x => x !== p); fill();
          } }, '×'));
        row.addEventListener('dblclick', () => { d.close(); App.openProject(p.path); });
        list.append(row);
      }
    };
    fill();
    d.showModal();
  }
  App.projectsDialog = projectsDialog;

  /* ---------- close / quit with "save these?" ---------- */
  /* Ask about the unsaved tabs among `tabs`. Resolves true when it is fine to go on. */
  function askSave(tabs, opts) {
    const dirty = tabs.filter(App.tabDirty);
    const jobHere = App.job && (opts.quit || tabs.some(t => t.id === App.job.tabId));
    if (!dirty.length && !opts.quit && !jobHere && !opts.workspace) return Promise.resolve(true);
    return new Promise(res => {
      const d = $('#dlgClose');
      $('#closeTitle').textContent = opts.title;
      $('#closeText').textContent = (opts.text ? opts.text + ' ' : '') + (opts.workspace
        ? (dirty.length ? 'Its tabs close with it. Ticked canvases are saved as project files first:' : 'Its tabs close with it. Generated images stay in the output folder; the main window keeps running.')
        : opts.quit
        ? 'All tabs – layers included – are kept in the session and reopen at the next start.' + (dirty.length ? ' Tick canvases to also save them as project files:' : '')
        : (dirty.length ? `${dirty.length === 1 ? 'This canvas has' : 'These canvases have'} unsaved changes. Ticked ones are saved as projects first:` : ''));
      const list = $('#closeList'); list.textContent = '';
      const boxes = dirty.map(t => {
        // quitting keeps everything in the session anyway: only canvases that already are projects are ticked
        const cb = App.el('input', { type: 'checkbox', checked: !opts.quit || !!t.projectPath });
        list.append(App.el('label', { class: 'chk' }, cb, t.name, App.el('small', {}, t.projectPath ? 'project: ' + t.projectName : 'new project')));
        return [t, cb];
      });
      $('#closeJob').hidden = !jobHere;
      $('#closeDiscard').hidden = !dirty.length || !!opts.quit;
      $('#closeDiscard').textContent = "Don't save";
      $('#closeSave').textContent = dirty.length && !opts.quit ? `Save & ${opts.verb}` : opts.verbCap;
      d.returnValue = '';
      d.onclose = async () => {
        const v = d.returnValue;
        if (v !== 'save' && v !== 'discard') return res(false);
        if (v === 'save') {
          for (const [t, cb] of boxes) {
            if (!cb.checked) continue;
            const ok = await App.saveProject(t.id);
            if (!ok) return res(false);          // a cancelled name dialog / failed save stops here
          }
        }
        if (jobHere && App.job) App.api('/api/jobs/' + App.job.id + '/cancel', {}).catch(() => {});
        res(true);
      };
      d.showModal();
    });
  }
  App.askSaveTabs = askSave;

  /* ---------- session: every tab, saved on change (every N s) and on exit ----------
     session/session.json lists the tabs; each tab that needs it has its own folder session/tabs/<id>/ with
     tab.json and its image files (layers, masks, references, the upscale source) as real PNG files.
     Saving is a queue: one tab at a time, one file at a time, only what changed since the last save, with
     the PNGs encoded off the main thread (toBlob) and pauses in between - so it never freezes the page.
     A closed tab loses its folder; a project tab without unsaved changes needs none (it reopens from its
     project file). The old one-file session (session.uai) is still read once and then replaced. */
  const canvasTok = new WeakMap(); let tokSeq = 0;
  const tokOf = c => { let v = canvasTok.get(c); if (!v) { v = ++tokSeq; canvasTok.set(c, v); } return v; };
  const rnd = () => Math.random().toString(36).slice(2, 10);
  const saved = new Map();        // tab id -> { sig, files: Map(layer key or data URL -> file name) }
  let indexSig = null, sessionBusy = null, sessionAt = 0;
  const pause = () => new Promise(r => (window.requestIdleCallback ? requestIdleCallback(() => r(), { timeout: 500 }) : setTimeout(r, 40)));

  function tabSigOf(t) {
    const d = t.id === App.tabId ? App : t.doc;
    return [t.name, t.mode, t.projectPath || '', t.mode === 'canvas' ? sigOf(d) : '', JSON.stringify(d.settings),
      d.gallery.length, d.upscale.results.length, d.upscale.source ? d.upscale.source.length : 0,
      d.upscale.dream ? JSON.stringify(Object.assign({}, d.upscale.dream, { images: (d.upscale.dream.images || []).map(i => [i.src ? i.src.length : 0, i.on, (i.desc || '').length]) })) : '',
      JSON.stringify(d.refs.map(r => [r.src ? r.src.length : 0, r.enabled, r.weight])), App.tabDirty(t) ? 1 : 0,
      d.v3 ? JSON.stringify(d.v3, (k, v) => typeof v === 'string' && v.length > 300 ? v.length + ':' + v.slice(-40) : v) : ''].join('~');
  }
  function sessionSignature() { return App.tabs.map(t => t.id + ':' + tabSigOf(t)).join('|') + '@' + App.tabId; }
  const needsFolder = t => !(t.projectPath && !App.tabDirty(t));

  /* the tab as data, with every image replaced by "@file:<name>" and a list of what to write */
  function lightData(t, files) {
    const todo = [];
    const data = App.withTab(t.id, () => ({
      app: 'UnstableAI', kind: 'project', version: 2, saved: new Date().toISOString(),
      name: t.projectName || t.name, mode: t.mode, settings: App.settings, bbox: App.bbox, view: App.view, refs: App.refs,
      activeId: App.activeId, psdPath: App.psd.path, pboxes: App.pboxes || [], groups: App.groups || [],
      layers: App.layers.map(L => {
        const o = {};
        for (const [k, v] of Object.entries(L)) if (!LAYER_SKIP.has(k) && typeof v !== 'function') o[k] = v;
        const key = 'L' + tokOf(L.canvas) + ':' + (L.ver || 0) + ':' + L.canvas.width + 'x' + L.canvas.height;
        let name = files.get(key);
        if (!name) { name = 'layer_' + rnd() + '.png'; todo.push({ key, name, canvas: L.canvas }); }
        o.png = '@file:' + name; o._key = key;
        const sm = App.smart.data(L);
        if (sm && sm.src) {                              // the original of a smart layer never changes: written once
          const k2 = 'S' + tokOf(sm.src); let n2 = files.get(k2) || (todo.find(j => j.key === k2) || {}).name;
          if (!n2) { n2 = 'orig_' + rnd() + '.png'; todo.push({ key: k2, name: n2, canvas: sm.src }); }
          sm.src = '@file:' + n2;
        }
        if (sm) o.smart = sm;
        const mk = App.mask.data(L);
        if (mk) {
          const k3 = 'M' + tokOf(mk.canvas) + ':' + L.mask.ver; let n3 = files.get(k3);
          if (!n3) { n3 = 'mask_' + rnd() + '.png'; todo.push({ key: k3, name: n3, canvas: mk.canvas }); }
          mk.png = '@file:' + n3; delete mk.canvas; o.mask = mk;
        }
        const aj = App.adjust.data(L); if (aj) o.adj = aj;         // (the pictures in it become files below)
        return o;
      }),
      gallery: App.gallery.filter(it => it.file).map(it => ({ file: it.file, meta: it.meta, w: it.w, h: it.h })),
      upscale: Object.assign({}, App.upscale, { results: App.upscale.results.filter(r => r.file).map(r => ({ file: r.file, meta: r.meta, w: r.w, h: r.h, before: App.keptBefore(r) })) }),
      wf: t.mode === 'workflow' ? App.wf : undefined,
      v3: t.mode === 'view3d' && App.v3 ? App.v3 : undefined,
    }));
    // any other picture inside (references, the upscale source ...): a file of its own
    const walk = (v, depth) => {
      if (depth > 6 || !v || typeof v !== 'object') return v;
      for (const k of Object.keys(v)) {
        const x = v[k];
        if (typeof x === 'string' && x.length > 2048 && x.startsWith('data:')) {
          let name = files.get(x);
          if (!name) {
            const ext = (/^data:image\/(png|jpe?g|webp)/.exec(x) || [0, 'bin'])[1].replace('jpeg', 'jpg');
            name = 'img_' + rnd() + '.' + ext; todo.push({ key: x, name, dataUrl: x });
          }
          v[k] = '@file:' + name;
        } else if (x && typeof x === 'object') v[k] = walk(Array.isArray(x) ? x.slice() : Object.assign({}, x), depth + 1);
      }
      return v;
    };
    // (layers too: a region layer can carry its own reference picture)
    for (const k of ['settings', 'refs', 'upscale', 'wf', 'layers']) if (data[k]) data[k] = walk(Array.isArray(data[k]) ? data[k].slice() : Object.assign({}, data[k]), 0);
    return { data, todo };
  }
  const toBlob = c => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode'))), 'image/png'));

  async function saveTabNow(t) {
    const prev = saved.get(t.id) || { sig: null, files: new Map() };
    const files = new Map(prev.files);
    const sig = tabSigOf(t);
    const { data, todo } = lightData(t, files);
    for (const job of todo) {
      if (!App.tabById(t.id)) return false;                      // closed meanwhile
      await pause();
      const blob = job.canvas ? await toBlob(job.canvas) : await (await fetch(job.dataUrl)).blob();
      const r = await fetch(`/api/session2/file?tab=${encodeURIComponent(t.id)}&name=${encodeURIComponent(job.name)}`, { method: 'POST', body: blob });
      if (!r.ok) throw new Error('session file');
      files.set(job.key, job.name);
    }
    // only what this version of the tab uses stays in its folder
    const used = new Set(data.layers.map(o => o.png.slice(6)));
    JSON.stringify(data, (k, v) => { if (typeof v === 'string' && v.startsWith('@file:')) used.add(v.slice(6)); return v; });
    for (const [k, n] of [...files]) if (!used.has(n)) files.delete(k);
    data.layers.forEach(o => delete o._key);
    await pause();
    await App.api('/api/session2/tab', { tab: t.id, data, files: [...used] });
    saved.set(t.id, { sig, files });
    return true;
  }

  const indexTabs = () => App.tabs.map(t => ({ id: t.id, name: t.name, mode: t.mode, projectPath: t.projectPath || null,
    projectName: t.projectName || null, renamed: !!t.renamed, dirty: App.tabDirty(t), folder: saved.has(t.id) && needsFolder(t) }));
  /* anything to write? (cheap: no pictures are touched to find out) */
  const nothingNew = () => indexSig !== null && indexSig === JSON.stringify(indexTabs()) + App.tabId
    && App.tabs.every(t => !needsFolder(t) || (saved.get(t.id) || {}).sig === tabSigOf(t));

  async function saveQueue(force) {
    for (const t of App.tabs.slice()) {
      if (!App.tabById(t.id)) continue;
      if (!needsFolder(t)) { saved.delete(t.id); continue; }      // a saved project: its file is enough
      const s0 = saved.get(t.id);
      if (!force && s0 && s0.sig === tabSigOf(t)) continue;
      try { await saveTabNow(t); } catch (e) { /* this tab next time */ }
      await pause();
    }
    const index = { app: 'UnstableAI', kind: 'session', version: 2, saved: new Date().toISOString(), active: App.tabId, tabs: indexTabs() };
    const isig = JSON.stringify(index.tabs) + index.active;
    if (force || isig !== indexSig) { await App.api('/api/session2/index', index); indexSig = isig; }
  }
  App.saveSession = async function (force) {
    while (sessionBusy) { if (!force) return; await sessionBusy; }   // exit: wait for the running one, then save again
    if (!force && nothingNew()) return;
    sessionBusy = saveQueue(!!force).catch(() => {}).finally(() => { sessionBusy = null; sessionAt = Date.now(); });
    await sessionBusy;
  };

  /* reading it back: "@file:" pictures as URLs (layers) or data URLs (everything else) */
  const fileUrl = (tab, name) => `/api/session2/file?tab=${encodeURIComponent(tab)}&name=${encodeURIComponent(name)}`;
  const asDataUrl = async url => { const b = await (await fetch(url)).blob(); return App.readFile(b, 'dataurl'); };
  async function resolveFiles(tab, data, files) {
    for (const o of data.layers || []) {
      if (typeof o.png === 'string' && o.png.startsWith('@file:')) { o._name = o.png.slice(6); o.png = fileUrl(tab, o._name); }
      if (o.smart && typeof o.smart.src === 'string' && o.smart.src.startsWith('@file:')) { o._sname = o.smart.src.slice(6); o.smart.src = fileUrl(tab, o._sname); }
      if (o.mask && typeof o.mask.png === 'string' && o.mask.png.startsWith('@file:')) { o._mname = o.mask.png.slice(6); o.mask.png = fileUrl(tab, o._mname); }
    }
    const walk = async (v, depth) => {
      if (depth > 6 || !v || typeof v !== 'object') return;
      for (const k of Object.keys(v)) {
        const x = v[k];
        if (typeof x === 'string' && x.startsWith('@file:')) {
          const name = x.slice(6);
          try { v[k] = await asDataUrl(fileUrl(tab, name)); files.set(v[k], name); } catch (e) { v[k] = ''; }
        } else if (x && typeof x === 'object') await walk(x, depth + 1);
      }
    };
    for (const k of ['settings', 'refs', 'upscale', 'wf', 'layers']) await walk(data[k], 0);
  }

  App.restoreSession = async function () {
    let index = null;
    try { const r = await fetch('/api/session2/index'); index = await r.json(); } catch (e) { index = null; }
    const v2 = index && index.kind === 'session' && Array.isArray(index.tabs) && index.tabs.length;
    let data = index;
    if (!v2) {                                                        // the old one-file session
      try { const r = await fetch('/api/session/load'); data = await r.json(); } catch (e) { return false; }
      if (!data || data.kind !== 'session' || !Array.isArray(data.tabs) || !data.tabs.length) return false;
    }
    const tabs = [], prevId = App.tabId;
    App.tabId = null;               // documents are filled into the new tabs, never into the live App fields
    for (const e of data.tabs) {
      if (!App.MODES[e.mode]) continue;
      let td = e.data || null, files = new Map(), fromProject = false;
      try {
        if (v2 && e.folder) {
          td = await (await fetch('/api/session2/tab?tab=' + encodeURIComponent(e.id))).json();
          if (td.error) throw new Error(td.error);
          await resolveFiles(e.id, td, files);
        } else if (v2 && e.projectPath) {
          const r = await App.api('/api/project/load?path=' + encodeURIComponent(e.projectPath));
          td = r.data || {}; fromProject = true;
        }
      } catch (err) { if (!td) continue; }
      if (!td) continue;
      const t = App.makeTab(e.mode, e.name, e.id, td.settings);
      t.renamed = !!e.renamed;
      try { await applyProject(t, td, e.projectPath || null); } catch (err) { continue; }
      t.projectName = e.projectName || null;
      if (!e.projectPath) t.projectName = null;
      if (!fromProject) {
        // unsaved state survives the restart: a project tab stays "changed", a never-saved canvas keeps its layers
        if (e.dirty) { if (e.projectPath) t.savedSig = '!changed'; else { t.savedSig = null; t.doc.pristine = false; } }
        else if (!e.projectPath) t.savedSig = null;
      }
      if (e.mode === 'canvas' && !td.view) t.doc.needFit = true;
      // what is on disk already counts as saved: the first save after the start writes nothing new
      if (v2 && e.folder) {
        t.doc.layers.forEach((L, i) => { const o = (td.layers || [])[i]; if (o && o._name) files.set('L' + tokOf(L.canvas) + ':' + (L.ver || 0) + ':' + L.canvas.width + 'x' + L.canvas.height, o._name); const s = o && o._sname && App.smart.of(L); if (s && s.src) files.set('S' + tokOf(s.src), o._sname); if (o && o._mname && L.mask) files.set('M' + tokOf(L.mask.canvas) + ':' + L.mask.ver, o._mname); });
        saved.set(t.id, { sig: null, files });
      }
      tabs.push(t);
    }
    if (!tabs.length) { App.tabId = prevId; return false; }
    App.tabs = tabs;
    App.activateInitial(data.active);
    for (const t of tabs) { const s0 = saved.get(t.id); if (s0) s0.sig = tabSigOf(t); }
    indexSig = v2 ? JSON.stringify(indexTabs()) + App.tabId : null;   // the old layout: write the new one soon
    return true;
  };
  App.startSessionAutosave = function (seconds) {
    const every = Math.max(10, +seconds || 60) * 1000;
    sessionAt = Date.now();
    setInterval(() => {
      if (App.isDragging() || App.job) return;               // not in the middle of a stroke or a generation
      if (Date.now() - sessionAt >= every) App.saveSession(false).then(() => { sessionAt = Date.now(); });
    }, 5000);
  };
  App.closeTabsAsk = async function (ids, what) {
    const tabs = ids.map(App.tabById).filter(Boolean);
    if (!tabs.length) return;
    if (!(await askSave(tabs, { title: what, verb: 'close', verbCap: 'Close' }))) return;
    for (const t of tabs) {
      if (App.job && App.job.tabId === t.id) App.job.tabId = null;   // its results have nowhere to go now
      App.closeTab(t.id, true);
    }
  };
  /* File › Restart (and after installing node packs): the window closes, ComfyUI started by UnstableAI is
     stopped, and UnstableAI starts again – in the same console – and starts ComfyUI with it. */
  App.requestRestart = async function (why) {
    if ($('#dlgClose').open || App.WS) return;
    let ours = false;
    try { ours = !!(await App.api('/api/app/restart_info')).comfy_ours; } catch (e) { /* older server */ }
    const text = (why ? why + ' ' : '') + (ours
      ? 'UnstableAI closes, stops its ComfyUI and starts again together with ComfyUI (the console stays open meanwhile).'
      : 'UnstableAI closes and starts again. ComfyUI was not started by UnstableAI, so restart it yourself if it needs to load new nodes.');
    if (!(await App.closeWorkspacesFirst())) return;
    if (!(await askSave(App.tabs, { title: 'Restart UnstableAI?', verb: 'restart', verbCap: 'Restart', quit: true, text }))) return;
    await App.saveSession(true);
    await App.flushState();
    try { await App.api('/api/app/restart', {}); } catch (e) { App.toast('Restart unavailable: ' + e.message); return; }
    App.reallyQuit();
  };
  App.requestQuit = async function () {
    if ($('#dlgClose').open) return;
    if (App.WS) return App.workspaceQuit();
    if (!(await App.closeWorkspacesFirst())) return;
    if (!(await askSave(App.tabs, { title: 'Quit UnstableAI?', verb: 'quit', verbCap: 'Quit', quit: true }))) return;
    await App.saveSession(true);
    await App.flushState();
    App.reallyQuit();
  };
})();

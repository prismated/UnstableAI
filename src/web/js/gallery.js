/* Generate tab: text-to-image straight to the outputs folder. No bounding box and no Accept step -
   every image is saved as soon as it is done (with the ComfyUI workflow and this app's settings inside
   the PNG) and appears in the tab's gallery, from where it can go to a Canvas or Upscale tab. */
'use strict';
(function () {
  const S = () => App.settings;

  function genSizeDirect() {
    const f = App.fam(), m = f.multiple || 8, n = f.native || 1024, s = S();
    return [App.roundTo(+s.txt_w || n, m), App.roundTo(+s.txt_h || n, m)];
  }
  App.buildDirectRequest = function () {
    const [w, h] = genSizeDirect();
    return {
      kind: 'generate', settings: S(), bbox: { x: 0, y: 0, w, h }, gen_w: w, gen_h: h,
      init: null, mask: null, regions: [], controls: [],
      refs: App.refsForRequest(),
    };
  };

  App.generateDirect = async function () {
    const tabId = App.tabId, gallery = App.gallery;
    const total = Math.max(1, Math.min(64, Math.round(+S().count || 1)));
    const [w, h] = genSizeDirect();
    App.ui.galPick = null;                    // the stage follows the live preview of this run
    await App.startJob(App.buildDirectRequest(), {
      kind: 'generate', total, w, h,
      onItem: it => {
        gallery.push({ src: it.src, file: it.file, meta: it.meta, w: it.w, h: it.h });
        if (App.tabId === tabId) App.renderGallery();
        App.saveStateSoon();
      },
      onUpdate: () => { if (App.tabId === tabId) renderPending(); },
      onDone: () => { if (App.tabId === tabId) App.renderGallery(); },
    });
    if (App.tabId === tabId) App.renderGallery();
  };

  /* ---------- gallery ---------- */
  let pendWrap = null;
  function itemTitle(m) {
    return [m.positive, `seed ${m.seed}`, m.model, m.file].filter(Boolean).join('\n');
  }
  /* Generate: a big stage (the live preview while generating, else the picture picked below) over a horizontal
     strip of thumbnails. Dream keeps the card grid. */
  const strip = () => App.mode() === 'generate';
  const keyOf = it => it.file || it.src;
  App.renderGallery = function () {
    const view = $('#galleryView'); if (!view) return;
    const gal = App.gallery || [];
    if (App.mode() !== 'generate' && App.mode() !== 'dream') return;
    view.classList.toggle('strip', strip());
    if (strip()) {
      const sz = App.ui.galStrip || 120;
      view.style.setProperty('--strip', sz + 'px');
      $('#galSize').min = 60; $('#galSize').max = 260; $('#galSize').step = 5; $('#galSize').value = sz;
    } else {
      view.style.setProperty('--gal', (App.ui.galSize || 220) + 'px');
      $('#galSize').min = 120; $('#galSize').max = 420; $('#galSize').step = 10; $('#galSize').value = App.ui.galSize || 220;
    }
    const grid = $('#galGrid'); grid.textContent = '';
    pendWrap = App.el('div', { style: 'display:contents' });
    grid.append(pendWrap);
    for (let i = gal.length - 1; i >= 0; i--) {
      const it = gal[i], m = it.meta || {};
      const card = App.el('div', { class: 'gitem', title: itemTitle(m) + (strip() ? '\nClick: show above · double-click: full size · right-click: more' : '\nClick: view · right-click: more') });
      card.dataset.key = keyOf(it);
      card.style.setProperty('--ar', (it.w && it.h) ? `${it.w} / ${it.h}` : '1');
      const img = App.el('img', { class: 'gimg', src: it.src, alt: '', loading: 'lazy', draggable: true });
      img.addEventListener('error', () => { card.classList.add('missing'); img.alt = 'file missing'; });
      const acts = App.el('div', { class: 'gacts' },
        App.el('button', { title: 'Add as a layer in the last Canvas tab', onclick: e => { e.stopPropagation(); App.sendToCanvas(it.src, null, false, m); } }, 'Canvas'),
        App.el('button', { title: 'Open in an Upscale tab', onclick: e => { e.stopPropagation(); App.sendToUpscale(it.src, `seed ${m.seed ?? ''}`); } }, 'Upscale'),
        App.el('button', { title: 'Open in a Restoration tab', onclick: e => { e.stopPropagation(); App.sendToRestore(it.src, `seed ${m.seed ?? ''}`); } }, 'Restore'),
        App.el('button', { title: 'Load this image\'s settings (prompt, model, LoRAs, sampler, size, seed)', onclick: e => { e.stopPropagation(); App.reuseSettings(m); } }, 'Reuse'),
        App.el('button', { title: 'Remove from the gallery (the file stays in the outputs folder)', onclick: e => { e.stopPropagation(); gal.splice(i, 1); App.renderGallery(); App.saveStateSoon(); } }, '×'));
      const foot = App.el('div', { class: 'gfoot' }, App.el('span', { class: 'gname' }, m.positive || '(no prompt)'), App.el('span', {}, `${it.w || '?'}×${it.h || '?'} · ${m.seed ?? ''}`));
      card.append(img, acts, foot);
      const full = () => App.viewImage(it.src, `seed ${m.seed} · ${it.w}×${it.h}` + (m.file ? ' · ' + m.file : ''));
      if (strip()) {
        card.addEventListener('click', () => { App.ui.galPick = keyOf(it); renderStage(); App.saveStateSoon(); });
        card.addEventListener('dblclick', full);
      } else card.addEventListener('click', full);
      card.addEventListener('contextmenu', e => { e.preventDefault(); itemMenu(it, i, e.clientX, e.clientY); });
      grid.append(card);
    }
    renderPending();
    renderStage();
    view.classList.toggle('has', gal.length > 0 || pendingCount() > 0);
    const [w, h] = genSizeDirect();
    $('#galInfo').textContent = `${gal.length} image${gal.length === 1 ? '' : 's'} · next: ${w} × ${h}, saved to the outputs folder`;
  };
  function pendingCount() {
    const job = App.job;
    return job && (job.kind === 'generate' || job.kind === 'dream') && job.tabId === App.tabId ? Math.max(0, (job.total || 1) - job.got) : 0;
  }
  function renderPending() {
    if (!pendWrap || (App.mode() !== 'generate' && App.mode() !== 'dream')) return;
    pendWrap.textContent = '';
    const job = App.job, n = pendingCount();
    for (let k = 0; k < n; k++) {
      const card = App.el('div', { class: 'gitem pending', title: 'Click: show the live preview above' });
      card.addEventListener('click', () => { App.ui.galPick = null; renderStage(); });
      card.style.setProperty('--ar', `${job.w} / ${job.h}`);
      if (k === 0 && job.previewImg) card.append(App.el('img', { class: 'gimg', src: job.previewImg.src, alt: '' }));
      else card.append(App.el('div', { class: 'gimg' }));
      card.append(App.el('div', { class: 'gwait' }, k === 0 ? (job.max ? `step ${job.step} / ${job.max}` : 'waiting for ComfyUI…') : 'queued'));
      if (k === 0 && job.max) card.append(App.el('div', { class: 'gbar', style: `width:${Math.round(job.step / job.max * 100)}%` }));
      card.append(App.el('div', { class: 'gfoot' }, App.el('span', { class: 'gname' }, `image ${job.got + k + 1} / ${job.total}`)));
      pendWrap.append(card);
    }
    $('#galleryView').classList.toggle('has', (App.gallery || []).length > 0 || n > 0);
    renderStage();
  }

  /* the stage: the live preview while this tab generates and nothing is picked; else the picked (or newest) picture */
  App.galleryShown = () => { const g = App.gallery || []; return (App.ui.galPick && g.find(x => keyOf(x) === App.ui.galPick)) || g[g.length - 1] || null; };
  function renderStage() {
    if (!strip()) return;
    const gal = App.gallery || [], job = App.job, n = pendingCount();
    const show = App.genView.show, wait = $('#galStageWait'), bar = $('#galStageBar'), info = $('#galStageInfo'), acts = $('#galStageActs');
    let it = App.ui.galPick ? gal.find(g => keyOf(g) === App.ui.galPick) : null;
    if (App.ui.galPick && !it) App.ui.galPick = null;
    const live = !it && n > 0;
    if (!it && !live) it = gal[gal.length - 1];
    for (const c of document.querySelectorAll('#galGrid .gitem')) c.classList.toggle('sel', live ? c.classList.contains('pending') && c === document.querySelector('#galGrid .gitem.pending') : !!it && c.dataset.key === keyOf(it));
    acts.textContent = '';
    if (live) {
      show(job.previewImg || null, job.w, job.h);
      wait.textContent = job.max ? `step ${job.step} / ${job.max}` : 'waiting for ComfyUI…';
      wait.hidden = false;
      bar.style.width = job.max ? Math.round(job.step / job.max * 100) + '%' : '0';
      info.textContent = `image ${job.got + 1} / ${job.total} · live preview`;
      return;
    }
    wait.hidden = true; bar.style.width = '0';
    if (!it) { show(null); info.textContent = ''; return; }
    show(it.src);
    const m = it.meta || {}, i = gal.indexOf(it);
    info.textContent = `${it.w || '?'} × ${it.h || '?'} · seed ${m.seed ?? '?'}` + (m.positive ? ' · ' + m.positive : '');
    info.title = itemTitle(m);
    const b = (t, title, run) => acts.append(App.el('button', { title, onclick: run }, t));
    b('Full size', 'Open full size', () => App.viewImage(it.src, `seed ${m.seed} · ${it.w}×${it.h}` + (m.file ? ' · ' + m.file : '')));
    b('Canvas', 'Open in a new Canvas tab with the same prompt, model, settings and references (right-click the picture to add it to an open canvas)', () => App.newCanvasFrom(it.src, m));
    b('Upscale', 'Open in an Upscale tab', () => App.sendToUpscale(it.src, `seed ${m.seed ?? ''}`));
    b('Restore', 'Open in a Restoration tab', () => App.sendToRestore(it.src, `seed ${m.seed ?? ''}`));
    b('Reuse', 'Load this image\'s settings (prompt, model, LoRAs, sampler, size, seed)', () => App.reuseSettings(m));
    b('×', 'Remove from the gallery (the file stays in the outputs folder)', () => { gal.splice(i, 1); App.ui.galPick = null; App.renderGallery(); App.saveStateSoon(); });
  }
  App.renderGalleryStage = renderStage;
  function itemMenu(it, i, x, y) {
    const m = $('#tabMenu'); m.textContent = '';
    const add = (label, run) => { const b = App.el('button', {}, label); b.addEventListener('click', () => { m.hidden = true; run(); }); m.append(b); };
    add('Open full size', () => App.viewImage(it.src, it.file || ''));
    add('New Canvas from this image', () => App.newCanvasFrom(it.src, it.meta));
    add('Add as layer in last Canvas tab', () => App.sendToCanvas(it.src, null, false, it.meta));
    add('Open in Upscale tab', () => App.sendToUpscale(it.src, `seed ${it.meta.seed ?? ''}`));
    add('Open in Restoration tab', () => App.sendToRestore(it.src, `seed ${it.meta.seed ?? ''}`));
    add('Use as image reference', async () => App.addRef(await toDataUrl(it.src)));
    add('Reuse settings (incl. seed)', () => App.reuseSettings(it.meta));
    add('Copy prompt', () => navigator.clipboard && navigator.clipboard.writeText(it.meta.positive || ''));
    m.append(App.el('hr'));
    add('Remove from gallery', () => { App.gallery.splice(i, 1); App.renderGallery(); App.saveStateSoon(); });
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) / App.Z() + 'px'; m.style.top = Math.min(y, innerHeight - r.height - 8) / App.Z() + 'px';
  }

  async function toDataUrl(src) {
    if (src.startsWith('data:')) return src;
    const b = await (await fetch(src)).blob();
    return App.readFile(b);
  }
  App.toDataUrl = toDataUrl;

  /* ---------- moving images between tabs ---------- */
  App.sendToCanvas = async function (src, name, fresh, meta) {
    const t = fresh ? App.newTab('canvas', { activate: false }) : App.canvasTabForSend();
    App.switchTab(t.id);
    const b = App.bbox;
    try {
      const L = await App.importImageSrc(await toDataUrl(src), name || App.nextLayerName('raster'), { x: b.x + b.w / 2, y: b.y + b.h / 2 });
      if (L && meta) { L.gen = App.genRecord(meta); App.layersChanged(); }
    } catch (e) { App.toast(e.message); return; }
    App.toast(`Added as a layer in "${t.name}".`, 2500);
  };
  /* A new Canvas tab made from a picture: the box takes the picture's size, the picture is Layer 1 inside it.
     A Generate image also brings its prompt, model and settings (not the seed), and the tab's references. */
  App.newCanvasFrom = async function (src, meta) {
    let img;
    try { src = await toDataUrl(src); img = await App.loadImage(src); } catch (e) { App.toast(e.message); return; }
    const refs = App.mode() === 'generate' ? (App.refs || []).map(r => Object.assign({}, r)) : [];
    const t = App.newTab('canvas', { activate: false });
    App.switchTab(t.id);
    if (refs.length) { App.refs = refs; App.renderRefs(); }
    if (meta && meta.tab !== 'upscale' && meta.tab !== 'restore' && (meta.settings || meta.model)) App.reuseSettings(Object.assign({}, meta, { seed: null }));
    const w = Math.min(img.naturalWidth, App.MAX_LAYER), h = Math.min(img.naturalHeight, App.MAX_LAYER);
    App.setBBox(0, 0, w, h);
    try {
      const L = await App.importImageSrc(src, null, { x: App.bbox.x + w / 2, y: App.bbox.y + h / 2 });
      if (L) { App.setLayerCanvas(L, L.canvas, App.bbox.x, App.bbox.y); if (meta) L.gen = App.genRecord(meta); App.layersChanged(); }
    } catch (e) { App.toast(e.message); return; }
    App.fitView && App.fitView();
    App.toast(`New Canvas "${t.name}": ${w} × ${h}.`, 2500);
  };
  // the picture of the active Generate / Upscale / Restoration tab: the latest image, the selected result or the source
  App.canvasFromTab = function () {
    if (App.mode() === 'generate' || App.mode() === 'dream') {
      const g = App.gallery || [], it = g[g.length - 1];
      if (!it) { App.toast('No image in this tab yet – generate one first.'); return; }
      return App.newCanvasFrom(it.src, it.meta);
    }
    const u = App.upscale || {}, r = (u.results || [])[u.sel];
    if (r) return App.newCanvasFrom(r.src, r.meta);
    if (u.source) return App.newCanvasFrom(u.source, null);
    App.toast('No picture in this tab yet.');
  };
  App.sendToRestore = async function (src, name) {
    const t = App.tabById(App.lastRestoreTab) || App.tabs.find(x => x.mode === 'restore') || App.newTab('restore', { activate: false });
    App.switchTab(t.id);
    if (App.settings.family !== 'qwen21' && App.models.families && App.models.families.qwen21) App.switchFamily('qwen21');
    await App.setUpscaleSource(await toDataUrl(src), name);
  };
  App.sendToUpscale = async function (src, name) {
    const t = App.tabById(App.lastUpscaleTab) || App.tabs.find(x => x.mode === 'upscale') || App.newTab('upscale', { activate: false });
    App.switchTab(t.id);
    await App.setUpscaleSource(await toDataUrl(src), name);
  };

  /* ---------- settings stored in PNGs ---------- */
  const RESTORE = ['family', 'model', 'clip', 'clip_type', 'vae', 'positive', 'negative', 'loras', 'steps', 'cfg', 'sampler',
    'scheduler', 'clip_skip', 'rescale_cfg', 'shift', 'denoise', 'mask_blur', 'outpaint_blend', 'soft_inpaint', 'color_transfer', 'anima_ref_use', 'ref_calm_anima', 'ref_calm_moss', 'ref_calm_ipa', 'ref_calm_amount'];
  App.reuseSettings = function (meta) {
    if (!meta) { App.toast('No settings found in this image.'); return; }
    const src = meta.settings || {
      family: meta.family, model: meta.model, clip: meta.clip, vae: meta.vae, positive: meta.positive_template || meta.positive,
      negative: meta.negative, loras: (meta.loras || []).map(l => ({ name: l.name, weight: l.weight, enabled: true })),
      steps: meta.steps, cfg: meta.cfg, sampler: meta.sampler, scheduler: meta.scheduler,
    };
    const s = S(), famChanged = src.family && src.family !== s.family && App.models.families[src.family];
    if (famChanged) App.switchFamily(src.family);
    for (const k of RESTORE) if (src[k] !== undefined && src[k] !== null) s[k] = JSON.parse(JSON.stringify(src[k]));
    if (meta.settings && meta.settings.positive) s.positive = meta.settings.positive;      // the template, with {a|b} groups
    if (meta.seed != null) { s.seed = meta.seed; s.random_seed = false; }
    const g = meta.generation_size;
    if (g && App.mode() === 'generate' && meta.tab !== 'upscale') { s.txt_w = g.w; s.txt_h = g.h; }
    App.populateModels();
    App.renderGallery();
    App.saveStateSoon();
    App.toast(`Settings loaded${meta.seed != null ? ` · seed ${meta.seed} (tick Random to vary it)` : ''}.`, 4000);
  };
  App.loadSettingsFromFile = async function (file, none) {         // none(): called instead of the message when it has no settings
    try {
      const r = await App.api('/api/png_meta', await App.readFile(file, 'buffer'), true);
      if (!r.meta && none) { none(); return; }
      if (!r.meta) { App.toast(r.has_workflow ? 'This PNG has a ComfyUI workflow but no settings from this app.' : 'No settings from this app in that image.', 5000); return; }
      App.reuseSettings(r.meta);
    } catch (e) { if (none) none(); else App.toast(e.message); }
  };

  /* ---------- image size (Generate tab) ---------- */
  function sizeNote() {
    const [w, h] = genSizeDirect(), f = App.fam();
    $('#txtNote').textContent = `Generates at ${w} × ${h} (${(w * h / 1e6).toFixed(2)} MP; ${f.label} native ≈ ${f.native || 1024}²).`;
  }
  App.refreshDirectSize = function () {
    const s = S();
    if (!s.txt_w) s.txt_w = App.fam().native || 1024;
    if (!s.txt_h) s.txt_h = App.fam().native || 1024;
    $('#txtW').value = s.txt_w; $('#txtH').value = s.txt_h;
    sizeNote();
  };

  App.initGallery = function () {
    $('#galSize').addEventListener('input', e => {
      if (strip()) { App.ui.galStrip = +e.target.value; $('#galleryView').style.setProperty('--strip', App.ui.galStrip + 'px'); }
      else { App.ui.galSize = +e.target.value; $('#galleryView').style.setProperty('--gal', App.ui.galSize + 'px'); }
      App.saveStateSoon();
    });
    // the strip: the mouse wheel scrolls it sideways; ← / → pick the neighbour picture
    $('#galGrid').addEventListener('wheel', e => {
      if (!strip() || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault(); $('#galGrid').scrollLeft += e.deltaY;
    }, { passive: false });
    App.initGenView((x, y) => { const it = App.galleryShown(); if (it && (App.ui.galPick || !pendingCount())) itemMenu(it, App.gallery.indexOf(it), x, y); });
    document.addEventListener('keydown', e => {
      if (!strip() || !/^Arrow(Left|Right)$/.test(e.key) || /input|textarea|select/i.test((document.activeElement || {}).tagName || '')) return;
      const cards = [...document.querySelectorAll('#galGrid .gitem:not(.pending)')];
      if (!cards.length) return;
      let k = cards.findIndex(c => c.classList.contains('sel'));
      k = Math.max(0, Math.min(cards.length - 1, (k < 0 ? 0 : k + (e.key === 'ArrowRight' ? 1 : -1))));
      App.ui.galPick = cards[k].dataset.key; renderStage(); cards[k].scrollIntoView({ inline: 'nearest', block: 'nearest' });
      e.preventDefault();
    });
    $('#galClear').addEventListener('click', () => {
      if (!App.gallery.length || !confirm('Remove all images from this gallery? The files stay in the outputs folder.')) return;
      App.gallery.length = 0; App.renderGallery(); App.saveStateSoon();
    });
    $('#galLoad').addEventListener('click', () => $('#fileMeta').click());
    $('#fileMeta').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) App.loadSettingsFromFile(f); });
    $('#txtSwap').addEventListener('click', () => { const s = S(); [s.txt_w, s.txt_h] = [s.txt_h, s.txt_w]; App.refreshDirectSize(); App.renderGallery(); App.saveStateSoon(); });
    $('#txtAspect').addEventListener('change', e => {
      const v = e.target.value; if (!v) return;
      const [a, b] = v.split(':').map(Number), f = App.fam(), n = f.native || 1024, m = f.multiple || 8;
      const k = Math.sqrt(n * n / (a * b));
      S().txt_w = App.roundTo(a * k, m); S().txt_h = App.roundTo(b * k, m);
      e.target.value = '';
      App.refreshDirectSize(); App.renderGallery(); App.saveStateSoon();
    });
    for (const id of ['#txtW', '#txtH']) $(id).addEventListener('input', () => { sizeNote(); if (App.mode() === 'generate') $('#galInfo').textContent = $('#galInfo').textContent.replace(/next: \d+ × \d+/, 'next: ' + genSizeDirect().join(' × ')); });
    const gv = $('#galleryView');
    gv.addEventListener('dragover', e => e.preventDefault());
    gv.addEventListener('drop', e => {
      e.preventDefault(); e.stopPropagation();
      const f = Array.from(e.dataTransfer.files).find(x => x.type.startsWith('image/'));
      if (App.mode() === 'dream') { App.dreamAddFiles && App.dreamAddFiles(Array.from(e.dataTransfer.files)); return; }   // Dream: more input pictures
      if (f && App.mode() === 'generate') {                      // a picture made here: its settings; any other: a reference
        const pics = App.dropPictures(e.dataTransfer), tab = App.tabId;
        App.loadSettingsFromFile(f, async () => { const l = await pics; if (l.length) App.addRefs(l, tab); });
      } else if (f) App.loadSettingsFromFile(f);
      else if (App.mode() === 'generate') { const tab = App.tabId; App.dropPictures(e.dataTransfer).then(l => { if (l.length) App.addRefs(l, tab); }); }
    });
    App.renderGalleryPending = () => renderPending();
  };
})();

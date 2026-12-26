/* Sends the bounding-box contents to the server, follows the job, stages the results. */
'use strict';
(function () {
  /* Composite the matching layers, cropped to a world rectangle (default: the bounding box). */
  App.composeBox = function (filter, useOpacity, bbox, includeHidden) {
    const b = bbox || App.bbox, c = App.makeCanvas(b.w, b.h), x = c.getContext('2d');
    for (const L of App.layers) {
      if ((!L.visible && !includeHidden) || !filter(L)) continue;
      x.globalAlpha = useOpacity ? L.opacity : 1;
      x.globalCompositeOperation = useOpacity ? App.blendOp(L) : 'source-over';
      x.drawImage(App.mask.px(L), L.x - b.x, L.y - b.y);
    }
    return c;
  };
  /* Is there really a picture? Pixels under ~3 % opacity (eraser leftovers) count as transparent, and a box
     with almost nothing visible counts as empty: then no init image is sent and generation starts from an
     empty latent - the checker on screen is only the UI's way of drawing "nothing". */
  App.hasPicture = function (c, minCover = 0.002) {
    const w = c.width, h = c.height;
    if (!w || !h) return false;
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    let n = 0;
    const need = Math.max(1, Math.ceil(w * h * minCover));
    for (let i = 3; i < d.length; i += 4) if (d[i] >= 8 && ++n >= need) return true;
    return false;
  };
  App.boxPicture = function (b) {
    if (!App.layers.some(L => L.visible && L.type === 'raster')) return null;
    const c = App.composeBox(L => L.type === 'raster', true, b);
    return App.hasPicture(c) ? c : null;
  };
  const layerBox = App.layerBox = (L, b, src) => { const c = App.makeCanvas(b.w, b.h); c.getContext('2d').drawImage(src || App.mask.px(L), L.x - b.x, L.y - b.y); return c; };
  const png = c => c.toDataURL('image/png');

  /* Where the result will actually change the image: the inpaint mask plus any empty (outpaint) area,
     feathered like the server does. null = the whole box (text-to-image / image-to-image). */
  function previewMask(b) {
    const init = App.boxPicture(b);
    if (!init) return null;
    const holes = App.makeCanvas(b.w, b.h), hx = holes.getContext('2d');
    hx.fillStyle = '#000'; hx.fillRect(0, 0, b.w, b.h);
    hx.globalCompositeOperation = 'destination-out'; hx.drawImage(init, 0, 0);       // empty areas stay
    const m = App.makeCanvas(b.w, b.h), x = m.getContext('2d', { willReadFrequently: true });
    const blend = +App.settings.outpaint_blend || 0;
    if (blend > 0) {      // outpaint blend band reaching into the existing image (approximation of the server's ramp)
      x.filter = `blur(${blend / 3}px)`; x.drawImage(holes, 0, 0); x.drawImage(holes, 0, 0); x.filter = 'none';
    }
    x.drawImage(holes, 0, 0);
    if (App.layers.some(L => L.type === 'inpaint' && App.isUsed(L))) x.drawImage(App.composeBox(L => L.type === 'inpaint' && App.isUsed(L), false, b, true), 0, 0);
    const d = x.getImageData(0, 0, b.w, b.h).data;
    let any = false, full = true;
    for (let i = 3; i < d.length; i += 4) { if (d[i] > 5) any = true; else full = false; if (any && !full) break; }
    if (!any || full) return null;
    const blur = +App.settings.mask_blur || 0;
    if (!blur) return m;
    const f = App.makeCanvas(b.w, b.h), fx = f.getContext('2d');
    fx.filter = `blur(${Math.max(1, blur / 2)}px)`; fx.drawImage(m, 0, 0);
    return f;
  }
  /* Cut a live preview frame down to the area being regenerated (at the frame's own resolution). */
  function maskFrame(im, job) {
    if (!job.previewMask) return im;
    const c = App.makeCanvas(im.naturalWidth || im.width, im.naturalHeight || im.height), x = c.getContext('2d');
    x.drawImage(im, 0, 0);
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(job.previewMask, 0, 0, c.width, c.height);
    return c;
  }

  function setBusy(busy) {
    $('#btnCancel').hidden = !busy && !App.queue.length;
    $('#progress').hidden = !busy;
    if (busy) { $('#progressBar').style.width = '0'; $('#progressText').textContent = 'Preparing…'; }
    queueBadge();
    App.renderTabs && App.renderTabs();
  }
  function showBox(id, text) { const e = $(id); e.hidden = !text; e.textContent = text || ''; }
  App.showBox = showBox;
  /* Busy state / messages after a tab switch: there is one ComfyUI job at a time, in one tab. */
  App.updateJobUI = function () {
    const job = App.job;
    $('#btnCancel').hidden = !job && !App.queue.length;
    $('#progress').hidden = !job;
    queueBadge();
    const t = App.activeTab(), msg = (t && t.msg) || {};
    showBox('#genError', msg.error || ''); showBox('#genWarn', msg.warn || '');
  };
  function tabMsg(job, key, text) {
    const t = App.tabById(job.tabId); if (t) { t.msg = t.msg || {}; t.msg[key] = text; }
    if (job.tabId === App.tabId) showBox(key === 'error' ? '#genError' : '#genWarn', text);
  }
  function clearMsg() { const t = App.activeTab(); if (t) t.msg = {}; showBox('#genError', ''); showBox('#genWarn', ''); }

  /* ---------- queue ----------
     Generate (any tab) adds a run to the queue: the request is taken now (prompt, settings, the box's
     pixels …), so you can keep working and queue more. Runs go to ComfyUI one after another; results go
     to the tab that queued them. File › Queue Manager shows the queue and the finished runs. */
  App.queue = [];          // waiting: {qid, tabId, tabName, kind, body, opts, total, info, added}
  App.queueDone = [];      // running + finished (newest last): {..., status, started, ended, seeds, job}
  let qseq = 0;
  const clone = o => JSON.parse(JSON.stringify(o));
  function runInfo(body, kind) {
    const s = body.settings || {};
    const info = { prompt: (s.positive || '').trim(), negative: (s.negative || '').trim(), family: s.family,
      model: s.model || '', seed: s.random_seed ? null : s.seed,
      w: body.gen_w || (body.bbox && body.bbox.w) || null, h: body.gen_h || (body.bbox && body.bbox.h) || null };
    if (kind === 'dream') info.prompt = 'Dream: ' + (((body.dream || {}).request || '').trim() || 'a surprise');
    if (kind === 'view3d' || kind === 'view3d_cut') {
      const v = body.view3d || {};
      info.prompt = kind === 'view3d_cut' ? '3D View: remove background' : '3D: ' + ((v.description || '').trim() || 'no shape hint');
      info.model = 'TripoSplat'; info.w = info.h = null; info.seed = v.random_seed ? null : v.seed;
    }
    if (kind === 'upscale') {
      const u = body.upscale || {};
      info.prompt = (u.prompt || '').trim() || (u.method === 'qwen_restore' ? 'Restoration' : 'Upscale');
      info.w = info.h = null;
      if (App.isEnhance(u.method)) {
        const m = ((App.models.enhance || {}).list || []).find(x => x.id === u.ai_model);
        const name = u.method === 'repair' ? 'Repair tools' : u.ai_model === 'kandinsky' ? 'Kandinsky ImageSR 2.0' : u.ai_model === 'other' ? (u.ai_other || '').split(/[\\/]/).pop() : m ? m.label : 'AI upscaler';
        info.prompt = u.method === 'repair' ? 'Restoration: Repair tools' : 'Upscale: ' + name; info.negative = ''; info.model = info.family = name; info.seed = null;
      }
      if (u.method === 'seedvr2') { info.prompt = 'Upscale: SeedVR2'; info.negative = ''; info.model = u.sv_model || 'SeedVR2'; info.family = 'SeedVR2'; info.seed = u.random_seed === false ? u.seed : null; }
    }
    return info;
  }
  function queueBadge() {
    const n = App.queue.length, b = $('#btnGenerate');
    const m = App.mode(), base = m === 'upscale' ? 'Upscale' : m === 'restore' ? 'Restore' : m === 'dream' ? 'Dream' : m === 'view3d' ? 'Generate 3D' : 'Generate';
    b.textContent = n ? `${base} · ${n} queued` : base;
    b.title = 'Ctrl+Enter · adds a run to the queue' + (App.job || n ? ' (File › Queue Manager shows it)' : '');
    const tq = $('#tbGenerate .tbq');
    if (tq) { tq.hidden = !n; tq.textContent = n; $('#tbGenerate').title = `${base} (Ctrl+Enter)` + (n ? ` · ${n} queued` : ''); }
    App.renderQueue && App.renderQueue();
  }
  App.queueBadge = queueBadge;
  function enqueue(kind, body, opts) {
    const total = opts.total || Math.max(1, Math.min(64, Math.round(+((body.settings || {}).count) || 1)));
    const t = App.tabById(App.tabId);
    const item = { qid: ++qseq, tabId: App.tabId, tabName: t ? t.name : '', kind, body: clone(body), opts, total,
      info: runInfo(body, kind), added: Date.now(), status: 'queued' };
    App.queue.push(item);
    if (App.job) App.toast(`Queued (${App.queue.length} waiting).`, 1500);
    queueBadge();
    runNext();
    return item;
  }
  async function runNext() {
    if (App.job || starting) return;
    let item;
    while ((item = App.queue.shift())) {
      if (App.tabById(item.tabId)) break;
      item.status = 'cancelled'; item.note = 'its tab was closed'; App.queueDone.push(item);
    }
    queueBadge();
    if (!item) { setBusy(false); return; }
    starting = true;
    item.status = 'starting'; item.started = Date.now();
    App.queueDone.push(item);
    trimDone();
    setBusy(true);
    try {
      const r = await App.api('/api/generate', item.body);
      item.job = r.job; item.status = 'running';
      const base = { id: r.job, tabId: item.tabId, got: 0, previewImg: null, lastPreview: null, loading: false, step: 0, max: 0, qitem: item };
      if (item.kind === 'canvas') {
        const b = item.body.bbox;
        let st = App.docGet(item.tabId, 'staging');
        if (st) { st.running = true; st.picked = false; }        // results join the strip still open in that tab
        else { st = { items: [], idx: -1, picked: false, bbox: b, total: 0, running: true }; App.docSet(item.tabId, 'staging', st); }
        App.job = Object.assign(base, { kind: 'canvas', staging: st, base: st.items.length, bbox: b, total: item.total, previewMask: item.opts.previewMask || null });
        st.total = st.items.length + item.total;
        if (item.tabId === App.tabId) updateStaging();
      } else {
        App.job = Object.assign(base, item.opts);
      }
      item.opts.onStart && item.opts.onStart();
      setBusy(true);
      poll();
    } catch (e) {
      item.status = 'error'; item.error = e.message; item.ended = Date.now();
      tabMsg({ tabId: item.tabId }, 'error', e.message);
      setBusy(false);
      starting = false;
      setTimeout(runNext, 50);
      return;
    }
    starting = false;
  }
  let starting = false;
  function trimDone() { if (App.queueDone.length > 200) App.queueDone.splice(0, App.queueDone.length - 200); }
  App.runQueue = runNext;

  /* Cancel: the run in progress, the waiting ones, or both. */
  App.cancelCurrent = function () { if (App.job) App.api('/api/jobs/' + App.job.id + '/cancel', {}).catch(() => {}); };
  App.cancelQueued = function (qid) {
    const out = qid == null ? App.queue.splice(0) : App.queue.splice(App.queue.findIndex(q => q.qid === qid), 1);
    for (const q of out) { q.status = 'cancelled'; q.ended = Date.now(); App.queueDone.push(q); }
    trimDone(); queueBadge(); App.updateJobUI();
  };
  App.cancelAll = function () { App.cancelQueued(); App.cancelCurrent(); };
  function cancelMenu(e) {
    const n = App.queue.length;
    if (!n) { App.cancelCurrent(); return; }
    if (!App.job) { App.cancelQueued(); return; }
    const m = $('#tabMenu'); m.textContent = '';
    const add = (label, title, run) => { const b = App.el('button', { title }, label); b.addEventListener('click', () => { m.hidden = true; run(); }); m.append(b); };
    add('Cancel the current run', 'Stop the image being generated now; the queue goes on', App.cancelCurrent);
    add(`Cancel the ${n} queued run${n > 1 ? 's' : ''}`, 'The current run finishes; the waiting ones are dropped', () => App.cancelQueued());
    add('Cancel everything', 'Stop the current run and drop the queue', App.cancelAll);
    m.append(App.el('hr'));
    add('Queue Manager…', '', () => App.openQueue());
    m.hidden = false;
    const r = m.getBoundingClientRect(), br = e.currentTarget.getBoundingClientRect();
    m.style.left = Math.min(br.left, innerWidth - r.width - 8) / App.Z() + 'px'; m.style.top = Math.min(br.bottom + 4, innerHeight - r.height - 8) / App.Z() + 'px';
  }

  /* Generate button / Ctrl+Enter: what it does depends on the tab. */
  App.generate = async function () {
    const m = App.mode();
    if (App.recordPrompts && m !== 'workflow') App.recordPrompts();     // prompt history (the clock in each prompt box)
    if (m === 'workflow') { App.toast('Workflow tabs are run in ComfyUI: "Open in ComfyUI".'); return; }
    if (m === 'generate') return App.generateDirect();
    if (m === 'dream') return App.runDream();
    if (m === 'upscale' || m === 'restore') return App.runUpscale();
    if (m === 'view3d') { clearMsg(); return App.runV3(); }
    clearMsg();
    const body = App.buildRequest(), b = body.bbox;
    const total = Math.max(1, Math.min(64, Math.round(+App.settings.count || 1)));
    enqueue('canvas', body, { total, previewMask: previewMask(b) });
  };

  /* Jobs of the Generate and Upscale tabs: results go to the tab's gallery through callbacks.
     opts: {kind, total, onItem({img, src, meta, w, h}), onUpdate(), onDone(status), onStart()} */
  App.startJob = async function (body, opts) {
    clearMsg();
    enqueue(opts.kind || 'generate', body, opts);
    return true;
  };

  App.refsForRequest = () => App.shownRefs().filter(r => r.enabled).map(r => ({ image: r.src, weight: r.weight, keep: r.keep, enc: r.enc, mode: r.mode,
    ipa: r.ipa && r.ipa !== '__preset__' ? r.ipa : '', clipv: r.clipv || '',
    w_style: r.mode === 'style_comp' ? r.w_style : null, w_comp: r.mode === 'style_comp' ? r.w_comp : null,
    start: r.start != null ? r.start : 0, end: r.end != null ? r.end : 1 }));

  /* Everything the server needs to build the workflow: depends on the tab (Workflow button uses it too). */
  App.buildRequest = function () {
    if (App.mode() === 'generate') return App.buildDirectRequest();
    if (App.mode() === 'upscale' || App.mode() === 'restore') return App.buildUpscaleRequest();
    if (App.mode() === 'view3d') return App.buildV3Request();
    const b = Object.assign({}, App.bbox), [gw, gh] = App.genSize();
    const vis = L => L.visible;
    return {
      settings: App.settings, bbox: b, gen_w: gw, gen_h: gh,
      init: (c => c ? png(c) : null)(App.boxPicture(b)),
      // masks, regions and control layers count when enabled - hiding them only hides them on the canvas
      mask: App.layers.some(L => L.type === 'inpaint' && App.isUsed(L)) ? png(App.composeBox(L => L.type === 'inpaint' && App.isUsed(L), false, b, true)) : null,
      regions: App.layers.filter(App.regionUsable)
        .map(L => ({ name: L.name, prompt: L.prompt, negative: (L.negative || '').trim(), strength: L.strength, mask: png(layerBox(L, b)),
          ref: L.ref || null, ref_weight: L.ref_weight, ref_mode: L.ref_mode, ref_enc: L.ref_enc, ref_ipa: L.ref_ipa && L.ref_ipa !== '__preset__' ? L.ref_ipa : '', ref_clipv: L.ref_clipv || '',
          ref_w_style: L.ref_mode === 'style_comp' ? L.ref_w_style : null, ref_w_comp: L.ref_mode === 'style_comp' ? L.ref_w_comp : null,
          ref_start: L.ref_start != null ? L.ref_start : 0, ref_end: L.ref_end != null ? L.ref_end : 1 })),
      // a control layer whose processed map is up to date sends that map (what you see), unprocessed
      controls: App.layers.filter(L => L.type === 'control' && App.isUsed(L) && L.model)
        .map(L => { const done = App.procValid(L); return { model: L.model, preprocessor: done ? 'none' : L.preprocessor, strength: L.strength,
          start: L.start, end: L.end, union_type: L.union_type, limit: L.limit, invert: !!L.invert, name: L.name, image: png(layerBox(L, b, done ? L.proc.canvas : null)) }; }),
      refs: autoRef(b).concat(App.refsForRequest()),
      pboxes: App.pboxesForRequest ? App.pboxesForRequest(b) : [],
    };
  };
  // Auto-ref: what is inside the box right now becomes image_1 (taken when the job is queued)
  function autoRef(b) {
    const why = App.autoRefWhy && App.autoRefWhy();
    if (!why) return [];
    const c = App.boxPicture(b);
    // no reference on and nothing in the box: plain generation from the prompt
    if (!c) { if (why === 'on') App.toast('Auto-ref: nothing visible inside the box – generating without it.', 3500); return []; }
    return [{ image: png(c), weight: 1, enc: '', mode: 'full', ipa: '', clipv: '', w_style: null, w_comp: null, start: 0, end: 1, auto: true }];
  }

  async function poll() {
    const job = App.job;
    if (!job) return;
    let j;
    try { j = await App.api('/api/jobs/' + job.id); }
    catch (e) {       // a failed run comes back as an error: its warnings often say why
      const w = (e.data && e.data.warnings) || [];
      if (w.length) tabMsg(job, 'warn', w.join('\n'));
      if (job.qitem) job.qitem.error = e.message; finish(job, 'error'); tabMsg(job, 'error', e.message); return; }
    const canvasJob = job.kind === 'canvas';
    // the strip of the job's own tab (it may not be the active tab); null once that strip was closed
    const st = canvasJob && App.docGet(job.tabId, 'staging') === job.staging ? job.staging : null;
    job.plan = j.plan || job.plan;
    job.last = j;
    job.node = j.node;
    if (j.tile_texts) job.tileTexts = j.tile_texts;
    // Upscale: decoded tiles, one by one as they finish
    if (j.tiles_done && j.tiles_done.length > (job.tilesAsked || 0)) {
      job.doneTiles = job.doneTiles || [];
      for (const t of j.tiles_done.slice(job.tilesAsked || 0)) {
        App.loadImage(`/api/job_tile/${job.id}/${t.n}`).then(img => { job.doneTiles.push(Object.assign({ img }, t)); job.onUpdate && job.onUpdate(); }).catch(() => {});
      }
      job.tilesAsked = j.tiles_done.length;
    }
    if (j.warnings && j.warnings.length) tabMsg(job, 'warn', j.warnings.join('\n'));
    if (j.preview && j.preview !== job.lastPreview) {
      job.lastPreview = j.preview;
      App.loadImage(j.preview).then(im => {
        if (App.job === job) { job.previewImg = canvasJob ? maskFrame(im, job) : im; job.previewTile = j.tile || 0; job.previewIndex = j.index || 0; App.requestRender(); job.onUpdate && job.onUpdate(); }
      }).catch(() => {});
    }
    // results arrive one by one: each is shown as soon as it is done
    if (!job.loading && j.count > job.got) {
      job.loading = true;
      try {
        for (let i = job.got; i < j.count; i++) {
          const url = `/api/result/${job.id}/${i}`, meta = j.meta[i] || {};
          const img = await App.loadImage(url);
          job.got = i + 1;
          if (job.qitem && meta.seed != null) (job.qitem.seeds = job.qitem.seeds || []).push(meta.seed);
          if (job.qitem && !job.qitem.w && img.naturalWidth) { job.qitem.w = img.naturalWidth; job.qitem.h = img.naturalHeight; }
          if (canvasJob) {
            if (!st) break;
            st.items.push({ img, meta, applied: false, bbox: job.bbox });
            if (!st.picked) st.idx = st.items.length - 1;
          } else if (job.onItem) {
            job.onItem({ img, src: meta.file ? App.fileUrl(meta.file) : url, file: meta.file || null, meta, w: img.naturalWidth, h: img.naturalHeight });
          }
        }
        job.previewImg = null;            // show the finished image until the next run's preview arrives
      } catch (e) { tabMsg(job, 'error', e.message); }
      job.loading = false;
    }
    if (st) st.total = (job.base || 0) + (j.total || job.total || 0);
    job.total = j.total || job.total;
    job.index = j.index || 0;
    job.step = j.step; job.max = j.max;
    const per = j.max ? j.step / j.max : 0, n = j.total || 1;
    $('#progressBar').style.width = Math.round(((j.count || 0) + (j.status === 'done' ? 0 : per)) / n * 100) + '%';
    const which = (n > 1 ? `Image ${Math.min(n, (j.index || 0) + 1)} / ${n} · ` : '') ;
    const waiting = App.queue.length ? ` · ${App.queue.length} queued` : '';
    $('#progressText').textContent = j.status === 'running' || (job.kind === 'dream' && j.node && j.status !== 'done')
      ? which + (job.kind === 'dream' && j.node ? j.node + (j.max ? ` · ${j.step} / ${j.max}` : '') : j.max ? `step ${j.step} / ${j.max}` : (j.node || 'running…'))
      : j.status === 'queued' ? which + 'queued in ComfyUI…' : j.status === 'preparing' ? 'Preparing…' : j.status;
    $('#progressText').textContent += waiting;
    if (job.qitem) { job.qitem.step = j.step; job.qitem.max = j.max; job.qitem.index = j.index || 0; job.qitem.count = j.count || 0;
      if (j.plan && (j.plan.result || j.plan.redraw)) { const r = j.plan.result || j.plan.redraw; job.qitem.w = r[0]; job.qitem.h = r[1]; } }
    if (canvasJob) updateStaging(); else job.onUpdate && job.onUpdate();
    if (['done', 'error', 'cancelled'].includes(j.status) && !job.loading && job.got >= j.count) {
      finish(job, j.status);
      if (j.status === 'error') { if (job.qitem) job.qitem.error = j.error || 'Generation failed.'; tabMsg(job, 'error', j.error || 'Generation failed.'); if (/not reachable/.test(j.error || '')) App.loadModels(true); }
      return;
    }
    setTimeout(poll, 350);
  }

  function finish(job, status) {
    if (App.job === job) App.job = null;
    if (job.qitem) { job.qitem.status = status; job.qitem.ended = Date.now(); job.qitem.count = job.got; }
    setBusy(false);
    App.updateJobUI();
    if (job.kind === 'canvas') {
      const st = job.staging;
      st.running = false;
      st.total = st.items.length;
      if (!st.items.length && App.docGet(job.tabId, 'staging') === st) App.docSet(job.tabId, 'staging', null);
      updateStaging();
    } else if (job.onDone) job.onDone(status);
    if (job.tabId !== App.tabId && status === 'done') {
      const t = App.tabById(job.tabId);
      if (t) App.toast(`Finished in "${t.name}".`, 3000);
    }
    App.requestRender();
    setTimeout(runNext, 30);          // the next queued run
  }

  /* ---------- result strip ---------- */
  function thumbWidth(st) { return Math.round(72 * st.bbox.w / st.bbox.h) + 4; }
  /* "Live" = the strip follows the image being generated (its pending thumbnail is selected) and the
     box shows ComfyUI's latent preview. Clicking a finished thumbnail leaves live mode, clicking the
     pending one returns to it. */
  const isLive = st => !!(st && st.running && !st.picked);
  App.generatingView = () => App.mode() === 'canvas' && !!((App.job && App.job.tabId === App.tabId && App.job.kind === 'canvas') || App.staging);
  App.updateStaging = () => updateStaging();
  function updateStaging() {
    const st = App.mode() === 'canvas' ? App.staging : null, bar = $('#staging');
    bar.hidden = !st;
    App.requestRender();
    if (!st) return;
    const box = $('#stThumbs'), tw = thumbWidth(st);
    box.textContent = '';
    st.items.forEach((it, i) => {
      const isSel = i === st.idx && !isLive(st);
      const t = App.el('div', { class: 'thumb' + (isSel ? ' sel' : '') + (isSel && st.hidden ? ' hid' : ''), title: `seed ${it.meta.seed}` + (it.applied ? ' · added as a layer' : '')
        + (isSel ? (st.hidden ? '\nClick: show the result again' : '\nClick: hide the result to see the original') : '\nClick: show in the box') + ' · Right-click: add as a layer' });
      t.append(it.img, App.el('span', { class: 'seed' }, String(it.meta.seed)));
      if (it.applied) t.append(App.el('span', { class: 'done' }, '✓'));
      // clicking the selected result again hides / shows it, so the original under it can be compared
      t.addEventListener('click', () => { if (isSel) st.hidden = !st.hidden; else { st.idx = i; st.picked = true; st.hidden = false; } updateStaging(); });
      t.addEventListener('dblclick', () => App.viewImage(it.img.src, `Result · seed ${it.meta.seed}`));
      if (it.meta.positive) t.title += '\n' + it.meta.positive;
      t.addEventListener('contextmenu', e => { e.preventDefault(); st.idx = i; st.picked = true; App.applyResult(i); });
      box.append(t);
    });
    for (let i = st.items.length; i < st.total; i++) {
      const now = st.running && i === st.items.length;
      const t = App.el('div', { class: 'thumb pending' + (now ? ' now' : '') + (now && isLive(st) ? ' sel' : ''), style: `width:${tw}px`,
        title: st.running ? 'Click: show the live preview' : '' }, now ? 'generating' : String(i + 1));
      if (now && App.job && App.job.max) t.append(App.el('div', { class: 'bar', style: `width:${Math.round(App.job.step / App.job.max * 100)}%` }));
      if (st.running) t.addEventListener('click', () => { st.picked = false; st.hidden = false; if (st.items.length) st.idx = st.items.length - 1; updateStaging(); });
      box.append(t);
    }
    const live = isLive(st), sel = live ? null : st.items[st.idx];
    const parts = [];
    if (live) parts.push('Live preview', `image ${Math.min(st.total, st.items.length + 1)} / ${st.total}`);
    else if (sel && st.hidden) parts.push('Result hidden – showing the original', 'click the thumbnail again to show it');
    else if (sel) parts.push(`seed ${sel.meta.seed}`, `${st.idx + 1} / ${st.total}`, sel.applied ? 'added as layer' : (sel.meta.file ? 'saved' : ''));
    else if (st.running) parts.push('Generating…');
    $('#stInfo').textContent = parts.filter(Boolean).join(' · ');
    $('#stInfo').title = sel ? [sel.meta.positive, sel.meta.file].filter(Boolean).join('\n') : '';
    $('#stApplyOne').disabled = !sel || sel.applied;
    $('#stAccept').disabled = !sel;
  }
  /* What the canvas shows in the box: the live preview while a run is in progress (unless you
     picked a thumbnail), otherwise the selected result. */
  App.stagingImage = function () {
    const st = App.staging, job = App.job;
    if (job && job.kind === 'canvas' && job.tabId === App.tabId && job.previewImg && !(st && st.picked)) return { img: job.previewImg, bbox: job.bbox };
    const it = st && !st.hidden && st.items[st.idx];
    return it ? { img: it.img, bbox: it.bbox || st.bbox } : null;
  };
  App.stagingStep = function (d) {
    const st = App.staging; if (!st || !st.items.length) return;
    st.idx = ((st.idx < 0 ? 0 : st.idx) + d + st.items.length) % st.items.length; st.picked = true; st.hidden = false; updateStaging();
  };
  /* Add one result as a raster layer; the strip stays open. */
  App.applyResult = function (i) {
    const st = App.staging, it = st && st.items[i];
    if (!it) return;
    if (it.applied && !confirm('This result was already added as a layer. Add it again?')) return;
    const m = it.meta;
    const L = App.newLayer('raster');       // "Layer N" - the seed is shown under the name (L.gen)
    const bb = it.bbox || st.bbox;
    const c = App.makeCanvas(bb.w, bb.h), x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(it.img, 0, 0, bb.w, bb.h);
    App.setLayerCanvas(L, c, bb.x, bb.y);
    L.gen = App.genRecord(m);                // the layer remembers its prompt and settings
    App.pristine = false;
    App.addRasterOnTop(L);      // above the topmost raster layer so older pixels do not hide the result
    it.applied = true;
    updateStaging();
  };
  function stopRunning() {
    if (App.job && App.job.staging === App.staging) {
      const left = App.staging ? App.staging.total - App.staging.items.length : 0;
      App.api('/api/jobs/' + App.job.id + '/cancel', {}).catch(() => {});
      if (left > 0) App.toast(`Stopped – ${left} image(s) were not generated.`, 3000);
    }
  }
  /* Accept: add the selected result (unless already added) and close the strip. */
  App.stagingAccept = function () {
    const st = App.staging; if (!st) return;
    const it = isLive(st) ? null : st.items[st.idx];
    if (it && !it.applied) App.applyResult(st.idx);
    stopRunning();
    App.staging = null; updateStaging();
  };
  /* Discard: close the strip; layers added with right-click stay. */
  App.stagingDiscard = function () {
    if (!App.staging) return;
    stopRunning();
    App.staging = null; updateStaging();
  };

  App.initGenerate = function () {
    $('#btnGenerate').addEventListener('click', App.generate);
    $('#tbGenerate') && $('#tbGenerate').addEventListener('click', App.generate);
    $('#btnCancel').addEventListener('click', cancelMenu);
    $('#stApplyOne').addEventListener('click', () => { const st = App.staging; if (st) App.applyResult(st.idx); });
    $('#stAccept').addEventListener('click', App.stagingAccept);
    $('#stDiscard').addEventListener('click', App.stagingDiscard);
  };
})();

/* Dream Machine tab: input pictures (a grid you drop them into) + a request -> a language model writes a prompt
   in the style the chosen model reads best (SDXL tags / Anima / natural language) -> the picture is generated and
   saved to the outputs folder, and appears in the results below. Each queued run can make several pictures, each
   with its own prompt. The tab's state lives in its document (App.upscale.dream), so sessions and projects keep it. */
'use strict';
(function () {
  const S = () => App.settings;
  const DEF = { images: [], llm: '', style: '', request: '', exceptions: '', creativity: 0.6, randomness: 0.4, effort: 'medium',
    tokens: 0, grid: 4, last: '', brief: '', content: 'auto', split: 0.42, gguf_engine: '', gguf_gpu: false };
  const D = () => {
    const u = App.upscale; if (!u) return Object.assign({}, DEF);
    if (!u.dream || typeof u.dream !== 'object') u.dream = {};
    for (const [k, v] of Object.entries(DEF)) if (u.dream[k] === undefined) u.dream[k] = Array.isArray(v) ? [] : v;   // in place: a running job keeps its reference
    if (!Array.isArray(u.dream.images)) u.dream.images = [];
    return u.dream;
  };
  const save = () => App.saveStateSoon();
  const short = n => String(n).split(/[\\/]/).pop();
  const STYLE_NAME = { tags: 'SDXL tags', anima: 'Anima tags + sentences', natural: 'natural language' };

  function autoStyle() {
    const k = S().family || '', f = App.fam() || {};
    if (k === 'anima') return 'anima';
    if ((f.features || {}).clip_skip || ['sdxl', 'illustrious', 'sdxl_vpred', 'sd15'].includes(k) || f.arch === 'sdxl' || f.arch === 'sd15') return 'tags';
    return 'natural';
  }
  function genSize() {
    const f = App.fam(), m = f.multiple || 8, n = f.native || 1024, s = S();
    return [App.roundTo(+s.txt_w || n, m), App.roundTo(+s.txt_h || n, m)];
  }

  /* ---------- side panel ---------- */
  // models ComfyUI's TextGenerate can show a picture to: Qwen3-VL, Qwen3.5, Gemma 3 / 4
  const sees = n => /qwen[\d._-]*vl|qwen[-_ ]?3[._]?5|qwen35|gemma[-_ ]?[34]|(^|[_\-.])vl([_\-.]|$)|llava|pixtral/i.test(short(n));
  const llmLike = n => sees(n) || /qwen|gemma|llama|mistral|phi|glm|ministral/i.test(short(n));
  function autoLlm(clips) {
    const tests = [/qwen3[-_]?vl[-_]?8b/i, /qwen[-_ ]?3[._]?5|qwen35/i, /gemma[-_ ]?4/i, /qwen[\d._-]*vl/i, /gemma[-_ ]?3/i];
    for (const t of tests) { const h = clips.find(n => t.test(short(n))); if (h) return h; }
    return clips.find(sees) || null;
  }
  let mmSt = {}, forkTask = null;
  function fillLlm(d) {
    if (d.llm === 'mascot') d.llm = '';                                   // older choices
    if ((d.llm || '').startsWith('gguf:')) d.llm = short(d.llm.slice(5));
    const sel = $('#drLlm'), meta = App.models.gguf_meta || {}, eng = App.models.gguf_engines || {};
    const pack = eng.pack || {}, L = eng.llama || {};
    // for now: only Gemma GGUFs, on llama.cpp (best first: with a vision file, then Gemma 4)
    const clips = [];
    const ggufs = Object.keys(meta).filter(n => meta[n].llm !== false && /gemma/i.test(meta[n].arch + ' ' + n))
      .sort((a, b) => (!meta[a].mmproj - !meta[b].mmproj) || (!/gemma[-_ ]?4/i.test(a) - !/gemma[-_ ]?4/i.test(b)) || a.localeCompare(b));
    if (d.llm && !ggufs.includes(d.llm)) d.llm = '';
    d.gguf_engine = 'llama';
    const auto = ggufs[0] || null;
    sel.textContent = '';
    sel.append(App.el('option', { value: '' }, auto ? `Auto (${short(auto)})` : 'No Gemma GGUF found'));
    const group = (title, list, lab) => {
      if (!list.length) return;
      const g = App.el('optgroup', { label: title });
      for (const n of list) g.append(App.el('option', { value: n, title: n }, lab ? lab(n) : short(n)));
      sel.append(g);
    };
    group('Sees pictures', clips.filter(sees));
    group('Text only', clips.filter(n => !sees(n) && llmLike(n)));
    group('Gemma (llama.cpp)', ggufs, n => `${short(n)} · ${(meta[n].size / 2 ** 30).toFixed(1)} GB` + (meta[n].mmproj ? ' · sees pictures' : ''));
    group('Other text encoders', clips.filter(n => !sees(n) && !llmLike(n)));
    if (d.llm && ![...sel.options].some(o => o.value === d.llm)) sel.append(App.el('option', { value: d.llm }, short(d.llm) + ' (not found)'));
    sel.value = d.llm || '';
    const cur = d.llm || auto || ggufs[0] || '', gm = meta[cur], isG = !!gm, pics = d.images.filter(i => i.on !== false).length;
    if (isG && !d.gguf_engine) d.gguf_engine = gm.comfy_ok ? 'comfy' : 'llama';      // a sensible start: what can run it
    const engine = isG ? d.gguf_engine || 'comfy' : '';
    $('#drEngineRow').hidden = true;                                       // llama.cpp only, for now
    $('#drEngine').value = engine || 'comfy';
    $('#drEngine').options[0].textContent = 'ComfyUI (ComfyUI-GGUF)' + (isG ? (gm.comfy_ok ? (gm.comfy_vision ? ' – sees pictures' : ' – text only') : ' – can\'t load ' + gm.arch) : '');
    $('#drEngine').options[1].textContent = 'llama.cpp' + (isG ? (gm.mmproj ? ' – sees pictures' : ' – text only (no vision file)') : '');
    $('#drGpuRow').hidden = !(isG && engine === 'llama');
    $('#drGguGpu').checked = !!d.gguf_gpu;
    // buttons: what the chosen engine still needs
    const needLlama = isG && engine === 'llama' && (d.gguf_gpu ? !L.cuda : !L.cpu);
    const canFork = isG && engine === 'comfy' && !gm.comfy_ok && gm.fork_ok && pack.installed !== false;
    const wantMm = isG && !mmSt.running && (engine === 'llama' ? !gm.mmproj : (gm.comfy_ok && gm.comfy_vision_arch && !gm.comfy_vision));
    $('#drFork').hidden = !canFork; $('#drFork').disabled = !!forkTask;
    $('#drLlamaInst').hidden = !needLlama;
    $('#drLlamaInst').textContent = d.gguf_gpu ? 'Install llama.cpp (CUDA, ≈0.6 GB)' : 'Install llama.cpp (≈30 MB)';
    $('#drLlamaInst').disabled = !!(L.install && L.install.running);
    $('#drMmGet').hidden = !wantMm;
    $('#drEngBtns').hidden = !(canFork || needLlama || wantMm);
    $('#drEngStat').textContent = mmSt.running ? `${mmSt.step}…` + (mmSt.total ? ` ${Math.round(mmSt.done / mmSt.total * 100)} % (${(mmSt.done / 2 ** 20).toFixed(0)} / ${(mmSt.total / 2 ** 20).toFixed(0)} MB)` : '')
      : L.install && L.install.running ? `${L.install.step}…` : forkTask ? forkTask : mmSt.error ? '⚠ ' + mmSt.error : L.install && L.install.error ? '⚠ ' + L.install.error : '';
    $('#drLlmNote').textContent = !cur ? 'Dream uses Gemma models on llama.cpp for now: put a Gemma 3 / 4 .gguf (and its mmproj-….gguf to see pictures) in ComfyUI\'s models/text_encoders.'
      : isG && engine === 'comfy' && !gm.comfy_ok ? `⚠ ${gm.why}.` + (gm.fork_ok ? ' Switch to molbal\'s fork, or use llama.cpp.' : ' Use llama.cpp.')
      : isG && engine === 'comfy' && pics && !gm.comfy_vision ? '⚠ Through ComfyUI-GGUF this model ' + (gm.comfy_vision_arch ? 'needs its vision file (mmproj) named after it' : `gets no vision part (${gm.arch})`) + ' – your input pictures are left out. llama.cpp sees them with the mmproj.'
      : isG && engine === 'llama' && needLlama ? 'The llama.cpp engine is installed once (into the mascot_llm folder).'
      : isG && engine === 'llama' && pics && !gm.mmproj ? '⚠ No vision file next to it – your input pictures are left out. Download its vision file below.'
      : isG && engine === 'llama' ? (gm.mmproj ? `Sees pictures with ${short(gm.mmproj)}. ` : '') + 'Loaded for the prompts, closed again before the pictures.'
      : !isG && pics && !sees(cur) ? '⚠ This model can\'t look at pictures – your input pictures are left out with it.'
      : !isG && !llmLike(cur) ? '⚠ This looks like a plain text encoder (CLIP / T5), not a language model – it can\'t write prompts.' : '';
  }
  async function refreshEngines() {
    try { App.models.gguf_engines = await App.api('/api/dream/engines'); } catch (e) { /* next model refresh */ }
    if (App.mode() === 'dream') fillLlm(D());
  }
  async function watchLlama() {
    await refreshEngines();
    const L = (App.models.gguf_engines || {}).llama || {};
    if (L.install && L.install.running) setTimeout(watchLlama, 800);
  }
  async function watchMm() {
    try {
      mmSt = await App.api('/api/dream/mmproj');
      if (App.mode() === 'dream') fillLlm(D());
      if (mmSt.running) { setTimeout(watchMm, 800); return; }
      if (mmSt.file) { await App.loadModels(true); if (App.mode() === 'dream') fillLlm(D()); App.toast('Vision file downloaded.', 3000); }
    } catch (e) { /* shown on the next refresh */ }
  }
  async function watchFork(tid) {
    try {
      const t = await App.api('/api/install/' + tid);
      forkTask = t.state === 'running' ? (t.step || 'Switching ComfyUI-GGUF') + '…' : null;
      if (t.state === 'running') { fillLlm(D()); setTimeout(() => watchFork(tid), 1000); return; }
      if (t.state === 'failed') { $('#drEngStat').textContent = '⚠ ' + (t.error || 'failed'); return; }
      forkTask = 'Restarting ComfyUI…'; fillLlm(D());
      await App.api('/api/comfy/restart', {}).catch(() => {});
      setTimeout(async () => { forkTask = null; await App.loadModels(true); fillLlm(D()); App.toast("ComfyUI-GGUF is now molbal's fork.", 3000); }, 12000);
    } catch (e) { forkTask = null; $('#drEngStat').textContent = '⚠ ' + e.message; }
  }
  function renderPanel() {
    const d = D();
    fillLlm(d);
    $('#drStyle').value = d.style || '';
    $('#drStyle').options[0].textContent = `Auto – ${STYLE_NAME[autoStyle()]} (from the model)`;
    if ($('#drRequest') !== document.activeElement) $('#drRequest').value = d.request || '';
    if ($('#drExceptions') !== document.activeElement) $('#drExceptions').value = d.exceptions || '';
    $('#drCreativity').value = d.creativity; $('#drCreativityO').textContent = Math.round(d.creativity * 100) + '%';
    $('#drContent').value = d.content || 'auto';
    if ($('#drTokens') !== document.activeElement) $('#drTokens').value = d.tokens || 0;
    $('#drLog').value = d.log || '';
    { let t = d.brief || ''; try { t = t ? JSON.stringify(JSON.parse(t), null, 1) : ''; } catch (e) { /* plain text */ } $('#drBrief').value = t; }
    $('#drLast').value = d.last || '';
    $('#drCopy').disabled = $('#drToGen').disabled = !d.last;
    $('#drGrid').value = String(d.grid || 4);
  }

  /* ---------- input pictures: n cells per row at a normal size; more rows than fit = a scrollbar ---------- */
  function layoutGrid() {
    const box = $('#drGridBox'); if (!box || !box.clientWidth) return;
    const n = D().grid || 4, gap = 6, sb = 12;          // room for the scrollbar, so the width doesn't jump
    const cell = Math.max(90, Math.min(170, Math.floor((box.clientWidth - sb - gap * (n + 1)) / n)));
    box.style.setProperty('--cell', cell + 'px');
    box.style.setProperty('--cols', n);
  }
  function renderInputs() {
    const d = D(), wrap = $('#drCells'); if (!wrap) return;
    wrap.textContent = '';
    const n = d.grid || 4;
    d.images.forEach((im, i) => {
      const cell = App.el('div', { class: 'drcell' + (im.on === false ? ' off' : '') + (im.desc ? ' described' : ''),
        title: (im.desc ? 'Description:\n' + im.desc : 'Not described yet – the LLM looks at it on the next run') + '\n\nClick: view · checkbox: use it or not' });
      const img = App.el('img', { src: im.src, alt: '' });
      img.addEventListener('click', () => App.viewImage(im.src, `Input picture ${i + 1}`));
      const on = App.el('input', { type: 'checkbox', title: 'Use this picture' }); on.checked = im.on !== false;
      on.addEventListener('change', () => { im.on = on.checked; renderInputs(); fillLlm(d); save(); });
      const x = App.el('button', { class: 'mini drx', title: 'Remove' }, '×');
      x.addEventListener('click', e => { e.stopPropagation(); d.images.splice(i, 1); renderInputs(); fillLlm(d); save(); });
      const badge = App.el('span', { class: 'drbadge', title: im.desc || '' }, im.desc ? '✓ described' : '');
      cell.append(img, App.el('div', { class: 'drcellbar' }, on, App.el('span', { class: 'drnum' }, String(i + 1)), badge, x));
      wrap.append(cell);
    });
    // empty slots up to a full grid (and always at least one to drop into)
    const empty = Math.max(1, n * n - d.images.length);
    for (let k = 0; k < Math.min(empty, n * n); k++) {
      const c = App.el('div', { class: 'drcell empty', title: 'Drop pictures here, paste them (Ctrl+V) or click to choose' }, '+');
      c.addEventListener('click', () => $('#fileDream').click());
      wrap.append(c);
    }
    const on = d.images.filter(i => i.on !== false).length;
    $('#drInInfo').textContent = d.images.length ? `${on} of ${d.images.length} used · ${d.images.filter(i => i.desc).length} described`
      : 'none – the LLM dreams from your request alone';
    layoutGrid();
  }
  App.dreamAddFiles = files => addFiles(files);
  async function addFiles(files) {
    const d = D();
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      const src = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(f); });
      d.images.push({ src: await shrink(src), on: true, desc: '', descBy: '' });
    }
    renderInputs(); fillLlm(d); save();
  }
  // large photos are scaled to 1536 px: the LLM looks at about 1 MP anyway, and the session stays small
  async function shrink(src) {
    try {
      const img = await App.loadImage(src), m = Math.max(img.naturalWidth, img.naturalHeight);
      if (m <= 1536) return src;
      const k = 1536 / m, c = App.makeCanvas(Math.round(img.naturalWidth * k), Math.round(img.naturalHeight * k));
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.92);
    } catch (e) { return src; }
  }

  /* ---------- run ---------- */
  App.runDream = async function () {
    const d = D(), tabId = App.tabId, gallery = App.gallery;
    const [w, h] = genSize();
    const total = Math.max(1, Math.min(64, Math.round(+S().count || 1)));
    const llm = d.llm || '';
    // descriptions are kept per picture and language model: the same pair is not described again
    const images = d.images.filter(im => im.on !== false).map(im => ({ src: im.src, on: true, desc: im.descBy === llm ? im.desc || '' : '' }));
    const used = d.images.filter(im => im.on !== false);
    const body = {
      kind: 'dream', settings: S(), bbox: { x: 0, y: 0, w, h }, gen_w: w, gen_h: h,
      dream: { llm, style: d.style || autoStyle(), request: d.request, exceptions: d.exceptions, creativity: d.creativity,
        tokens: d.tokens || 0, images, gguf_engine: d.gguf_engine || 'comfy', gguf_gpu: !!d.gguf_gpu, content: d.content || 'auto' },
    };
    let seen = 0;
    await App.startJob(body, {
      kind: 'dream', total, w, h,
      onItem: it => {
        gallery.push({ src: it.src, file: it.file, meta: it.meta, w: it.w, h: it.h });
        if (App.tabId === tabId) App.renderGallery();
        save();
      },
      onUpdate: () => {
        const j = App.job && App.job.last, dr = j && j.dream; if (!dr) return;
        (dr.descs || []).forEach((t, k) => { if (t && used[k] && used[k].desc !== t) { used[k].desc = t; used[k].descBy = llm; seen = -1; } });
        const p = (dr.prompts || [])[dr.prompts.length - 1];
        if (p && p !== d.last) { d.last = p; seen = -1; }
        const lg = (dr.log || []).join('\n');
        if (lg !== (d.log || '')) { d.log = lg; seen = -1; }
        const br = (dr.briefs || [])[(dr.briefs || []).length - 1];
        if (br && br !== d.brief) { d.brief = br; seen = -1; }
        if (seen === -1 && App.tabId === tabId) { renderInputs(); renderPanel(); save(); seen = 0; }
        if (App.tabId === tabId && App.renderGalleryPending) App.renderGalleryPending();
      },
      onDone: () => { if (App.tabId === tabId) { App.renderGallery(); renderInputs(); renderPanel(); } },
    });
    if (App.tabId === tabId) App.renderGallery();
  };

  App.renderDream = function () {
    if (App.mode() !== 'dream') return;
    renderPanel(); renderInputs();
    const d = D();
    $('#dreamInputs').style.flex = `0 0 ${Math.round((d.split || 0.42) * 100)}%`;
    requestAnimationFrame(layoutGrid);
  };

  App.initDream = function () {
    const set = (k, v, re) => { D()[k] = v; save(); if (re) renderPanel(); };
    $('#drLlm').addEventListener('change', e => set('llm', e.target.value, true));
    $('#drStyle').addEventListener('change', e => set('style', e.target.value));
    $('#drEngine').addEventListener('change', e => set('gguf_engine', e.target.value, true));
    $('#drGguGpu').addEventListener('change', e => set('gguf_gpu', e.target.checked, true));
    $('#drLlamaInst').addEventListener('click', async () => {
      try { await App.api('/api/dream/llama/install', { cuda: !!D().gguf_gpu }); watchLlama(); } catch (e) { $('#drEngStat').textContent = '⚠ ' + e.message; }
    });
    $('#drMmGet').addEventListener('click', async () => {
      const d = D(), meta = App.models.gguf_meta || {}, name = d.llm || Object.keys(meta)[0];
      try { mmSt = await App.api('/api/dream/mmproj', { name }); fillLlm(d); watchMm(); } catch (e) { $('#drEngStat').textContent = '⚠ ' + e.message; }
    });
    $('#drFork').addEventListener('click', async () => {
      if (!confirm("Replace ComfyUI-GGUF with molbal's fork (it loads Gemma 4 and Qwen3.5)? The current one is kept as a disabled folder, and ComfyUI restarts.")) return;
      try { const r = await App.api('/api/dream/gguf_fork', {}); forkTask = 'Switching…'; fillLlm(D()); watchFork(r.task); } catch (e) { $('#drEngStat').textContent = '⚠ ' + e.message; }
    });
    $('#drRequest').addEventListener('input', e => set('request', e.target.value));
    $('#drExceptions').addEventListener('input', e => set('exceptions', e.target.value));
    for (const k of ['creativity']) {
      const id = '#dr' + k[0].toUpperCase() + k.slice(1);
      $(id).addEventListener('input', e => { D()[k] = +e.target.value; $(id + 'O').textContent = Math.round(e.target.value * 100) + '%'; save(); });
    }
    $('#drContent').addEventListener('change', e => set('content', e.target.value));
    $('#drTokens').addEventListener('input', e => { const v = Math.round(+e.target.value); if (isFinite(v) && v >= 0) set('tokens', v); });
    $('#drGrid').addEventListener('change', e => { D().grid = +e.target.value; renderInputs(); save(); });
    $('#drAdd').addEventListener('click', () => $('#fileDream').click());
    $('#drClear').addEventListener('click', () => { const d = D(); if (d.images.length && confirm('Remove all input pictures?')) { d.images = []; renderInputs(); fillLlm(d); save(); } });
    $('#fileDream').addEventListener('change', async e => { await addFiles([...e.target.files]); e.target.value = ''; });
    const box = $('#dreamInputs');
    box.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); box.classList.add('drop'); } });
    box.addEventListener('dragleave', e => { if (!box.contains(e.relatedTarget)) box.classList.remove('drop'); });
    box.addEventListener('drop', e => { e.preventDefault(); box.classList.remove('drop'); addFiles([...e.dataTransfer.files]); });
    window.addEventListener('paste', e => {
      if (App.mode() !== 'dream' || e.target.closest('input, textarea')) return;
      const files = [...(e.clipboardData || {}).files || []].filter(f => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); e.stopImmediatePropagation(); addFiles(files); }
    }, true);
    $('#drCopy').addEventListener('click', async () => {
      const t = D().last; if (!t) return;
      try { await navigator.clipboard.writeText(t); } catch (er) { const ta = $('#drLast'); ta.select(); document.execCommand('copy'); }
      App.toast('Prompt copied.', 1500);
    });
    $('#drToGen').addEventListener('click', () => {
      const t = D().last; if (!t) return;
      App.newTab('generate', { settings: Object.assign(JSON.parse(JSON.stringify(S())), { positive: t }) });
    });
    // the splitter between input pictures and results
    const sp = $('#drSplit');
    sp.addEventListener('pointerdown', e => {
      e.preventDefault(); sp.setPointerCapture(e.pointerId);
      const stage = $('#stage').getBoundingClientRect();
      const move = ev => {
        const k = App.clamp((ev.clientY - stage.top) / stage.height, 0.15, 0.85);
        D().split = k; box.style.flex = `0 0 ${Math.round(k * 100)}%`; layoutGrid();
      };
      const up = () => { sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up); save(); };
      sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up);
    });
    new ResizeObserver(() => layoutGrid()).observe($('#drGridBox'));
  };
})();

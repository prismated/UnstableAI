/* Prompt helper: the ✦ button on prompt boxes opens a small panel that
   - describes an image (the bounding box, an input picture you drop, paste or choose, a reference, the picture
     shown in the Generate tab) with any vision model that is there, JoyCaption or the WD Tagger (app/vision.py), and
   - edits the prompt on request ("set weight of X to 1.3", "remove mentions about ...",
     "dynamic prompt for hair, 4 variations", "creative dynamic prompt for hair styles",
     "fix the order - styles, subjects, backgrounds, lighting").
   It runs in ComfyUI (TextGenerate node) - see app/llm.py. */
'use strict';
(function () {
  const EXAMPLES = [
    'set weight of … to 1.3',
    'remove mentions about …',
    'write me dynamic prompt for hair - 4 different hair styles',
    'write me dynamic prompt for creative hair styles',
    'fix the order - styles, subjects, backgrounds, lighting',
    'make it more detailed',
  ];
  const DESCRIBE = ['describe the character', 'describe the style', 'describe the background', 'describe the clothing', 'describe the lighting and colours'];
  let target = null, busy = false, lastBefore = null;
  const P = () => $('#aiHelp');
  const st = () => (App.ui.aiHelp = App.ui.aiHelp || { mode: 'edit', tokens: 0, model: '', style: '' });

  function famStyle() {
    const f = (App.models.families || {})[App.settings.family] || {};
    if ((f.features || {}).clip_skip) return 'tags';
    return App.settings.family === 'anima' ? 'simple' : 'natural';
  }
  const visionLike = n => /qwen[\d._-]*vl|(^|[_\-.])vl([_\-.]|$)/i.test(n.split(/[\\/]/).pop());

  function build() {
    const p = App.el('div', { id: 'aiHelp', class: 'aihelp', hidden: true });
    p.innerHTML = `
      <div class="aihead"><b>✦ Prompt helper</b><span class="aiseg"><button data-m="edit">Edit prompt</button><button data-m="describe">Describe image</button></span><button class="aiclose" title="Close (Esc)">×</button></div>
      <div class="aibody">
        <div class="aigrid">
          <label data-for="describe">Image<select id="aiSrc"></select></label>
          <label title="How the prompt is written: tags for SDXL-type models, short simple sentences for Anima's small text encoder, natural sentences for Qwen, Flux and Krea">Write as<select id="aiStyle"><option value="tags">Tags (SDXL / NoobAI / Illustrious)</option><option value="simple">Short simple sentences (Anima)</option><option value="natural">Sentences (Qwen, Flux, Krea)</option></select></label>
        </div>
        <div class="aipic" id="aiPic" data-for="describe" tabindex="0" title="Drop, paste (Ctrl+V) or choose a picture"><canvas id="aiThumb" width="1" height="1" hidden></canvas><span id="aiPicTxt"></span><button type="button" class="mini" id="aiPick">Choose…</button></div>
        <label class="col" id="aiInstWrap"><span id="aiInstLabel">What should change?</span><input type="text" id="aiInst" spellcheck="false"></label>
        <div class="aichips" id="aiChips"></div>
        <div class="aigrid">
          <label id="aiTokWrap" title="Upper limit of the answer (tokens ≈ ¾ of a word)">Token limit<input type="number" id="aiTokens" min="16" max="4096" step="16"></label>
          <label>Model<select id="aiModel"></select></label>
        </div>
        <div class="aigrid" id="aiWd" hidden>
          <label title="How sure the tagger must be of a tag. Lower = more tags, also wrong ones (default 0.35)">Tag threshold<input type="number" id="aiWdGen" min="0.05" max="1" step="0.05"></label>
          <label title="The same for character names (default 0.85)">Character threshold<input type="number" id="aiWdChar" min="0.05" max="1" step="0.05"></label>
        </div>
        <div class="note" id="aiNote" hidden></div>
        <div class="enhneeds" id="aiNeed" hidden></div>
        <div class="enhdl"></div>
        <div class="btnrow"><button class="primary" id="aiRun">Run</button><span class="aistatus" id="aiStatus"></span></div>
        <div id="aiOut" hidden>
          <textarea id="aiResult" rows="5" spellcheck="false"></textarea>
          <div class="btnrow" id="aiApply"></div>
        </div>
      </div>`;
    document.body.append(p);
    draggable(p);
    p.querySelector('.aiclose').addEventListener('click', close);
    p.querySelectorAll('.aiseg button').forEach(b => b.addEventListener('click', () => { st().mode = b.dataset.m; render(); }));
    $('#aiRun').addEventListener('click', runIt);
    $('#aiInst').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runIt(); } });
    $('#aiTokens').addEventListener('input', e => { st().tokens = +e.target.value || 0; App.saveStateSoon(); });
    $('#aiModel').addEventListener('change', e => { if (st().mode === 'describe') st().vmodel = e.target.value; else st().model = e.target.value; App.saveStateSoon(); renderModel(); });
    for (const [id, k] of [['#aiWdGen', 'wdGen'], ['#aiWdChar', 'wdChar']]) $(id).addEventListener('input', e => { st()[k] = +e.target.value || 0; App.saveStateSoon(); });
    $('#aiSrc').addEventListener('change', e => { st().srcBy = Object.assign({}, st().srcBy, { [App.mode()]: e.target.value }); thumb(); if (e.target.value === 'input' && !input[App.tabId]) choose(); });
    $('#aiPick').addEventListener('click', e => { e.preventDefault(); choose(); });
    p.addEventListener('dragover', e => { if (st().mode === 'describe') { e.preventDefault(); $('#aiPic').classList.add('drop'); } });
    p.addEventListener('dragleave', () => $('#aiPic').classList.remove('drop'));
    p.addEventListener('drop', async e => {
      if (st().mode !== 'describe') return;
      e.preventDefault(); e.stopPropagation(); $('#aiPic').classList.remove('drop');
      const f = [...e.dataTransfer.files].find(x => x.type.startsWith('image/'));
      if (f) setInput(await App.readFile(f), f.name);
    });
    // a picture pasted while the helper describes goes here, unless the pointer is over the references (refdrop.js, it
    // comes first) or over the canvas; pasted text still goes into the boxes
    window.addEventListener('paste', async e => {
      if (e.defaultPrevented || P().hidden || st().mode !== 'describe' || App.mode() === 'canvas' && (at => at && at.closest('#stage') && !at.closest('#aiHelp'))(App.underPointer())) return;
      const it = [...((e.clipboardData || {}).items || [])].find(x => x.type.startsWith('image/'));
      if (!it) return;
      e.preventDefault(); e.stopImmediatePropagation();
      setInput(await App.readFile(it.getAsFile()), 'pasted picture');
    }, true);
    // the writing style is remembered per model family (default: what that family understands best)
    $('#aiStyle').addEventListener('change', e => { (st().styleBy = st().styleBy || {})[App.settings.family] = e.target.value; App.saveStateSoon(); });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && !P().hidden) close(); });
    document.addEventListener('pointerdown', e => {
      if (!P().hidden && !e.target.closest('#aiHelp') && !e.target.closest('.aibtn') && !e.target.closest('.aidesc') && !busy) close();
    });
  }

  /* what to describe: the bounding box contents (default in Canvas tabs), an input picture (dropped, pasted or
     chosen; one per tab, kept until the app closes), the tab's references, the picture shown in the Generate tab */
  const input = {};
  const shownPicture = () => App.galleryShown ? App.galleryShown() : null;
  function sources() {
    const out = [], m = App.mode();
    if (m === 'canvas') out.push({ v: 'box', t: 'Bounding box contents' });
    out.push({ v: 'input', t: 'Input picture' + (input[App.tabId] ? `: ${input[App.tabId].name}` : '…') });
    if (m === 'generate' && shownPicture()) out.push({ v: 'shown', t: 'Picture shown in this tab' });
    if ((m === 'upscale' || m === 'restore') && App.upscale && App.upscale.source) out.push({ v: 'source', t: 'Picture of this tab' });
    if (m === 'canvas' || m === 'generate') (App.shownRefs ? App.shownRefs() : []).forEach((r, i) => { if (r.src) out.push({ v: 'ref' + i, t: `Reference ${i + 1}` }); });
    return out;
  }
  function setInput(src, name) {
    if (!src) return;
    input[App.tabId] = { src, name: name || 'picture' };
    st().srcBy = Object.assign({}, st().srcBy, { [App.mode()]: 'input' });
    renderSources();
  }
  function choose() {
    const inp = App.el('input', { type: 'file', accept: 'image/*' });
    inp.addEventListener('change', async () => { if (inp.files[0]) setInput(await App.readFile(inp.files[0]), inp.files[0].name); });
    inp.click();
  }
  function renderSources() {
    const src = $('#aiSrc'), list = sources(), want = (st().srcBy || {})[App.mode()];
    src.textContent = '';
    for (const o of list) src.append(App.el('option', { value: o.v }, o.t));
    // an input picture is only offered again while it is there
    src.value = list.some(o => o.v === want) && !(want === 'input' && !input[App.tabId]) ? want : list[0].v;
    thumb();
  }
  let thumbNo = 0;
  async function thumb() {
    const no = ++thumbNo, c = $('#aiThumb'), t = $('#aiPicTxt'), v = $('#aiSrc').value;
    const empty = v === 'box' ? 'Nothing visible in the bounding box' : 'Drop or paste a picture here';
    let img = null;
    try { const url = await imageFor(v); if (url) { img = new Image(); img.src = url; await img.decode(); } } catch (e) { img = null; }
    if (no !== thumbNo) return;
    c.hidden = !img; t.textContent = img ? `${img.naturalWidth} × ${img.naturalHeight}` : empty;
    if (!img) return;
    const k = Math.min(110 / img.naturalWidth, 74 / img.naturalHeight, 1);
    c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
  }

  /* ---------- the models that can look at a picture (app/vision.py) ---------- */
  let vis = null, visBusy = false;
  async function loadVision() {
    if (visBusy) return;
    visBusy = true;
    try { vis = await App.api('/api/vision/models'); } catch (e) { vis = { models: [], auto: '', error: e.message }; }
    visBusy = false;
    if (P() && !P().hidden && st().mode === 'describe') renderModels();
  }
  App.promptHelperRefresh = () => { if (P() && !P().hidden) loadVision(); };
  const short = n => (n || '').split(/[\\/]/).pop().replace(/\.(safetensors|sft|gguf|bin|onnx)$/i, '');
  function renderModels() {
    const sel = $('#aiModel'), s = st(); sel.textContent = '';
    sel.title = 'What looks at the picture. Any vision model you put into ComfyUI\'s models/text_encoders appears here.';
    if (!vis) { sel.append(App.el('option', { value: '' }, 'Looking for models…')); renderModel(); return; }
    const ms = vis.models, a = ms.find(m => m.id === vis.auto);
    sel.append(App.el('option', { value: '' }, a ? `Auto (${short(a.name)})` : 'Auto – no vision model found'));
    const group = (label, list) => { if (!list.length) return; const g = App.el('optgroup', { label }); for (const [v, t] of list) g.append(App.el('option', { value: v }, t)); sel.append(g); };
    const line = m => [m.id, `${short(m.name)}${m.size ? ` · ${m.size} GB` : ''}${m.why === 'mmproj' ? ' · no vision file' : m.why === 'llama' ? ' · needs llama.cpp' : ''}`];
    const tool = t => ms.filter(m => m.tool === t);
    group('Made for captioning', [...(tool('joycaption').length ? tool('joycaption').map(line) : [['get:joy', 'JoyCaption Beta One · not installed']]),
      ...(tool('wd').length ? tool('wd').map(m => [m.id, `WD Tagger: ${short(m.name)}${m.size ? ` · ${m.size} GB` : ''}`]) : [['get:wd', 'WD Tagger · not installed']])]);
    const plain = ms.filter(m => !m.tool);
    group('Vision models', plain.filter(m => m.engine === 'comfy').map(line));
    group('GGUF (llama.cpp)', plain.filter(m => m.engine === 'llama').map(line));
    sel.value = [...sel.options].some(o => o.value === (s.vmodel || '')) ? s.vmodel || '' : '';
    renderModel();
  }
  /* what the chosen model needs, and which fields mean something to it */
  function renderModel() {
    const desc = st().mode === 'describe', v = $('#aiModel').value, m = desc && vis ? vis.models.find(x => x.id === (v || vis.auto)) : null;
    const wd = desc && ((m && m.tool === 'wd') || v === 'get:wd'), joy = desc && ((m && m.tool === 'joycaption') || v === 'get:joy');
    $('#aiWd').hidden = !wd; $('#aiTokWrap').hidden = wd; $('#aiInstWrap').hidden = wd; $('#aiChips').hidden = wd; $('#aiStyle').closest('label').hidden = wd;
    $('#aiWdGen').value = st().wdGen || 0.35; $('#aiWdChar').value = st().wdChar || 0.85;
    const note = $('#aiNote'); note.hidden = !desc;
    note.textContent = wd ? 'Writes Danbooru tags in about a second. Best for anime and illustrations; made for SDXL, Illustrious and NoobAI prompts.'
      : joy ? 'Made for captioning, uncensored. It knows a few kinds of caption (Write as) and follows a focus only roughly. Runs in llama.cpp, closed again after each caption.'
      : m && m.note ? m.note : '';
    note.hidden = !note.textContent;
    const box = $('#aiNeed'); box.textContent = '';
    const need = (text, ...btns) => { box.append(App.el('div', {}, text)); const r = App.el('div', { class: 'btnrow' }); for (const [l, fn] of btns) { const b = App.el('button', { type: 'button', class: 'mini' }, l); b.addEventListener('click', fn); r.append(b); } if (btns.length) box.append(r); };
    const get = slots => () => App.downloadHere(slots);
    if (desc && vis) {
      const L = vis.llama || {}, noLlama = !L.cpu && !L.cuda;
      if (v === 'get:joy') need('JoyCaption Beta One is not installed. Choose one (both with the 0.9 GB vision part):', ['Q4, 4.9 GB (8 GB VRAM)', get(['cap.joy', 'cap.joymm'])], ['Q8, 8.5 GB (12 GB VRAM)', get([['cap.joy', 1], 'cap.joymm'])]);
      if (v === 'get:wd') {
        if (!vis.wd_node) need('WD Tagger needs the current UnstableAI nodes in ComfyUI: Install / Update them, then restart ComfyUI.', ['Open Model Manager', () => App.openManager({ tab: 'packs' })]);
        need('Choose a WD Tagger:', ['EVA02 Large, 1.3 GB (most accurate)', get(['cap.wd', 'cap.wdtags'])], ['ViT, 0.4 GB (small)', get([['cap.wd', 1], 'cap.wdtags'])]);
      }
      if (m && m.why === 'mmproj') need(`${short(m.name)} has no vision file (mmproj) beside it, so it can't see pictures yet.`, m.tool === 'joycaption' ? ['Download it (0.9 GB)', get(['cap.joymm'])] : ['Download it', () => side('/api/vision/mmproj', { id: m.id }, '/api/dream/mmproj')]);
      if ((v === 'get:joy' && noLlama) || (m && m.why === 'llama')) need('GGUF models run in llama.cpp, which is not installed yet.', ['Install for NVIDIA cards (0.6 GB)', () => side('/api/dream/llama/install', { cuda: true })], ['CPU only (30 MB, slow)', () => side('/api/dream/llama/install', { cuda: false })]);
      if (!v && !vis.auto) need('No vision model is ready. JoyCaption and the WD Tagger can be downloaded here: pick one under Model.');
    }
    box.hidden = !box.children.length;
    $('#aiRun').disabled = !busy && desc && !!(v.startsWith('get:') || (m && !m.ok) || (vis && !v && !vis.auto));
  }
  /* llama.cpp or a vision file: downloaded by the server, followed here */
  async function side(url, body, poll) {
    const line = $('#aiStatus');
    try {
      let r = await App.api(url, body);
      for (;;) {
        const s = poll ? r : r.install || {};
        if (s.error) throw new Error(s.error);
        line.textContent = `${s.step || 'Working…'}${s.total ? ` ${Math.round(s.done / s.total * 100)} %` : ''}`;
        if (!s.running) break;
        await new Promise(res => setTimeout(res, 800));
        r = poll ? await App.api(poll) : (await App.api('/api/dream/engines')).llama;
      }
    } catch (e) { line.textContent = e.message; }
    loadVision();
  }

  function render() {
    const s = st(), m = s.mode, p = P();
    p.querySelectorAll('.aiseg button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
    p.querySelectorAll('.aibody [data-for]').forEach(e => { e.hidden = e.dataset.for !== m; });
    $('#aiInstLabel').textContent = m === 'edit' ? 'What should change?' : 'What to describe (optional)';
    $('#aiInst').placeholder = m === 'edit' ? 'e.g. set weight of quasarcake to 1.3' : 'e.g. describe the character';
    const chips = $('#aiChips'); chips.textContent = '';
    for (const ex of (m === 'edit' ? EXAMPLES : DESCRIBE)) {
      const c = App.el('button', { class: 'chip', title: 'Use this instruction' }, ex);
      c.addEventListener('click', e => {
        e.preventDefault();
        const inp = $('#aiInst'); inp.value = ex; inp.focus();
        const i = ex.indexOf('…'); if (i >= 0) inp.setSelectionRange(i, i + 1);
      });
      chips.append(c);
    }
    $('#aiTokens').value = s.tokens || (m === 'describe' ? 120 : 300);
    $('#aiStyle').value = (s.styleBy || {})[App.settings.family] || famStyle();
    if (m === 'describe') { renderSources(); renderModels(); loadVision(); return; }
    // Edit works with any language model
    const clips = (App.models.clips || []), vl = clips.filter(visionLike), auto = vl.find(n => /qwen3[-_]?vl[-_]?8b/i.test(n)) || vl[0];
    const sel = $('#aiModel'); sel.textContent = '';
    sel.title = 'The language model that edits the prompt (a text encoder in models/text_encoders)';
    sel.append(App.el('option', { value: '' }, auto ? `Auto (${auto.split(/[\\/]/).pop()})` : 'Auto – no Qwen-VL model found'));
    for (const n of [...vl, ...clips.filter(c => !visionLike(c))]) sel.append(App.el('option', { value: n }, n.split(/[\\/]/).pop()));
    sel.value = [...sel.options].some(o => o.value === s.model) ? s.model : '';
    renderModel();
  }

  App.openPromptHelper = function (ta, mode) {
    if (!P()) build();
    target = ta;
    if (mode) st().mode = mode;
    render();
    $('#aiOut').hidden = true; if (!busy) $('#aiStatus').textContent = '';
    const p = P(); p.hidden = false;
    if (dragged) place(dragged.x, dragged.y);           // where you last dragged it to
    else {
      const r = ta.getBoundingClientRect(), pr = p.getBoundingClientRect();
      let y = r.bottom + 6;
      if (y + pr.height > innerHeight - 8) y = r.top - pr.height - 6;
      place(r.left, y);
    }
    $('#aiInst').focus();
  };
  /* keep the whole panel inside the window (screen px in, CSS px out – the interface scale is CSS zoom) */
  let dragged = null;
  function place(x, y) {
    const p = P(), z = App.Z();
    p.style.maxHeight = Math.max(160, innerHeight - 16) / z + 'px';
    const pr = p.getBoundingClientRect();
    x = Math.max(8, Math.min(x, innerWidth - pr.width - 8));
    y = Math.max(8, Math.min(y, innerHeight - pr.height - 8));
    p.style.left = x / z + 'px'; p.style.top = y / z + 'px';
  }
  const reclamp = () => { const p = P(); if (p && !p.hidden) { const r = p.getBoundingClientRect(); place(r.left, r.top); } };
  function draggable(p) {
    const head = p.querySelector('.aihead');
    head.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, input, select')) return;
      e.preventDefault();
      const r = p.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      head.setPointerCapture(e.pointerId); head.classList.add('dragging');
      const move = ev => { place(ev.clientX - dx, ev.clientY - dy); const q = p.getBoundingClientRect(); dragged = { x: q.left, y: q.top }; };
      const up = () => { head.removeEventListener('pointermove', move); head.classList.remove('dragging'); };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up, { once: true });
      head.addEventListener('pointercancel', up, { once: true });
    });
    // growing (results, status lines) or a smaller window never pushes it past the edges
    new ResizeObserver(reclamp).observe(p);
    window.addEventListener('resize', reclamp);
  }
  function close() { if (P()) P().hidden = true; target = null; }
  App._aiState = () => ({ busy, target: !!target, mode: st().mode });

  async function imageFor(src) {
    if (src === 'box') { const c = App.boxPicture(App.bbox); return c ? c.toDataURL('image/png') : null; }
    const url = src === 'input' ? (input[App.tabId] || {}).src : src === 'shown' ? (shownPicture() || {}).src : src === 'source' ? App.upscale.source
      : /^ref\d/.test(src) ? (App.shownRefs()[+src.slice(3)] || {}).src : null;
    if (!url || url.startsWith('data:')) return url || null;
    const b = await (await fetch(url)).blob();         // a saved picture: sent as it is
    return App.readFile(b);
  }

  async function runIt(e) {
    if (e) e.preventDefault();
    if (busy || !target) return;
    const s = st(), mode = s.mode, ta = target;
    const body = { mode, instruction: $('#aiInst').value.trim(), prompt: ta.value, tokens: +$('#aiTokens').value || 0,
      model: $('#aiModel').value, threshold: st().wdGen || 0.35, character_threshold: st().wdChar || 0.85, family: App.settings.family, style: $('#aiStyle').value };
    if (mode === 'describe') {
      body.image = await imageFor($('#aiSrc').value);
      if (!body.image) { $('#aiStatus').textContent = $('#aiSrc').value === 'box' ? 'Nothing visible inside the bounding box – choose, drop or paste a picture instead.' : 'Choose, drop or paste a picture first.'; return; }
    }
    busy = true;
    const run = $('#aiRun'); run.textContent = 'Stop'; run.classList.remove('primary');
    let rid = null, stopped = false;
    run.onclick = async ev => { ev.preventDefault(); if (rid && !stopped) { stopped = true; $('#aiStatus').textContent = 'Stopping…'; App.api(`/api/llm/${rid}/cancel`, {}).catch(() => {}); } };
    try {
      let r = await App.api('/api/llm', body);
      if (r.id) {
        rid = r.id;
        // follow the run: waiting in ComfyUI's queue / loading the model / tokens as they come
        for (;;) {
          await new Promise(res => setTimeout(res, 250));
          const st = await App.api('/api/llm/' + rid);
          if (st.done) { if (st.error) throw new Error(st.error); r = st; break; }
          $('#aiStatus').textContent = statusText(st, short(st.model));
        }
      }
      $('#aiResult').value = r.text || '';
      $('#aiOut').hidden = false;
      $('#aiStatus').textContent = r.local ? 'Applied directly (no model needed).' : `Done in ${Math.round(r.elapsed || 0)} s · ${short(r.model)}`;
      showApply(mode, ta);
    } catch (err) {
      $('#aiStatus').textContent = err.message;
    } finally {
      busy = false; run.textContent = 'Run'; run.classList.add('primary'); run.onclick = null;
    }
  }

  function statusText(st, model) {
    const t = `${Math.round(st.elapsed)} s`;
    switch (st.stage) {
      case 'waiting': return `Waiting for ComfyUI (another job is running)… ${t}`;
      case 'loading': return `Loading ${model} from disk… ${t}`;
      case 'tagging': return `Tagging… ${t}`;
      case 'writing': return `Writing · ${model} · ${t}`;
      case 'image': return `Reading the image… ${t}`;
      case 'warming': return `${st.in_memory ? model + ' is loaded' : 'Loading ' + model + ' into VRAM'} – starting… ${t}`;
      case 'generating': return `Writing · ${st.tokens} / ${st.max || '?'} tokens${st.rate ? ` · ${st.rate} tok/s` : ''} · ${model}${st.in_memory ? ' (already loaded)' : ''} · ${t}`;
      default: return `Starting… ${t}`;
    }
  }

  function setText(ta, v) {
    lastBefore = { ta, value: ta.value };
    ta.value = v;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function showApply(mode, ta) {
    const row = $('#aiApply'); row.textContent = '';
    const add = (label, fn, primary) => { const b = App.el('button', { class: primary ? 'primary' : '' }, label); b.addEventListener('click', ev => { ev.preventDefault(); fn(); }); row.append(b); };
    const res = () => $('#aiResult').value.trim();
    if (mode === 'edit') add('Replace prompt', () => { setText(ta, res()); close(); }, true);
    else {
      add('Append to prompt', () => { const v = ta.value.trim(); setText(ta, v ? `${v.replace(/,\s*$/, '')}, ${res()}` : res()); close(); }, true);
      add('Insert at cursor', () => { const a = ta.selectionStart || ta.value.length, b = ta.selectionEnd || a; setText(ta, ta.value.slice(0, a) + res() + ta.value.slice(b)); close(); });
      add('Replace prompt', () => { setText(ta, res()); close(); });
    }
    add('Copy', () => navigator.clipboard && navigator.clipboard.writeText(res()));
  }

  /* undo the helper's last change (Ctrl+Z inside the box also works for typed text) */
  App.undoPromptHelper = function () {
    if (!lastBefore) return;
    const { ta, value } = lastBefore; lastBefore = null;
    ta.value = value; ta.dispatchEvent(new Event('input', { bubbles: true }));
  };

  function attach(ta) {
    if (ta.dataset.aiReady) return;
    ta.dataset.aiReady = '1';
    const wrap = App.el('span', { class: 'aiwrap' });
    ta.parentNode.insertBefore(wrap, ta);
    wrap.append(ta);
    const b = App.el('button', { class: 'aibtn', type: 'button', title: 'Prompt helper: describe an image or edit this prompt with a language model' }, '✦');
    b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (!P() || P().hidden || target !== ta) App.openPromptHelper(ta); else close(); });
    wrap.append(b);
  }
  App.initPromptHelper = function () {
    // Canvas and Generate: straight to "describe a picture" for the positive prompt
    const btn = App.el('button', { type: 'button', class: 'mini aidesc', id: 'btnDescribe', 'data-modes': 'canvas generate', title: 'Write a prompt from a picture: the bounding box (Canvas), or a picture you drop, paste or choose' }, '✦ Prompt from a picture…');
    btn.addEventListener('click', e => { e.preventDefault(); App.openPromptHelper(document.querySelector('#posWrap textarea'), 'describe'); });
    $('#posWrap').after(btn);
    document.querySelectorAll('textarea[data-aihelp]').forEach(attach);
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches('textarea[data-aihelp]')) attach(n);
        else n.querySelectorAll && n.querySelectorAll('textarea[data-aihelp]').forEach(attach);
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
})();

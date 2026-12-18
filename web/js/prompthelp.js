/* Prompt helper: the ✦ button on prompt boxes opens a small panel that
   - describes an image with a vision-language model (inside the box, a reference image or a file), and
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
        <label class="col"><span id="aiInstLabel">What should change?</span><input type="text" id="aiInst" spellcheck="false"></label>
        <div class="aichips" id="aiChips"></div>
        <div class="aigrid">
          <label title="Upper limit of the answer (tokens ≈ ¾ of a word)">Token limit<input type="number" id="aiTokens" min="16" max="4096" step="16"></label>
          <label>Model<select id="aiModel"></select></label>
        </div>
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
    $('#aiModel').addEventListener('change', e => { st().model = e.target.value; App.saveStateSoon(); });
    // the writing style is remembered per model family (default: what that family understands best)
    $('#aiStyle').addEventListener('change', e => { (st().styleBy = st().styleBy || {})[App.settings.family] = e.target.value; App.saveStateSoon(); });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && !P().hidden) close(); });
    document.addEventListener('pointerdown', e => {
      if (!P().hidden && !e.target.closest('#aiHelp') && !e.target.closest('.aibtn')) close();
    });
  }

  /* what to describe: the bounding box contents (default, Canvas tabs) or an image file */
  function sources() {
    const out = [];
    if (App.mode() === 'canvas') out.push({ v: 'box', t: 'Bounding box contents' });
    out.push({ v: 'file', t: 'Image file…' });
    return out;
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
    const src = $('#aiSrc'); src.textContent = '';
    for (const o of sources()) src.append(App.el('option', { value: o.v }, o.t));
    src.value = src.options[0].value;                 // box contents by default
    // Describe needs a vision-language model; Edit works with any language model
    const clips = (App.models.clips || []), vl = clips.filter(visionLike), auto = vl.find(n => /qwen3[-_]?vl[-_]?8b/i.test(n)) || vl[0];
    const sel = $('#aiModel'); sel.textContent = '';
    sel.title = m === 'describe' ? 'The vision-language model that looks at the image (Qwen-VL text encoder)' : 'The language model that edits the prompt (a text encoder in models/text_encoders)';
    sel.append(App.el('option', { value: '' }, auto ? `Auto (${auto.split(/[\\/]/).pop()})` : 'Auto – no Qwen-VL model found'));
    for (const n of (m === 'describe' ? vl : [...vl, ...clips.filter(c => !visionLike(c))])) sel.append(App.el('option', { value: n }, n.split(/[\\/]/).pop()));
    sel.value = [...sel.options].some(o => o.value === s.model) ? s.model : '';
  }

  App.openPromptHelper = function (ta, mode) {
    if (!P()) build();
    target = ta;
    if (mode) st().mode = mode;
    render();
    $('#aiOut').hidden = true; $('#aiStatus').textContent = '';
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
    if (src === 'file') {
      return new Promise(res => {
        const inp = App.el('input', { type: 'file', accept: 'image/*' });
        inp.addEventListener('change', async () => res(inp.files[0] ? await App.readFile(inp.files[0]) : null));
        inp.click();
      });
    }
    return null;
  }

  async function runIt(e) {
    if (e) e.preventDefault();
    if (busy || !target) return;
    const s = st(), mode = s.mode, ta = target;
    const body = { mode, instruction: $('#aiInst').value.trim(), prompt: ta.value, tokens: +$('#aiTokens').value || 0,
      model: $('#aiModel').value, family: App.settings.family, style: $('#aiStyle').value };
    if (mode === 'describe') {
      body.image = await imageFor($('#aiSrc').value);
      if (!body.image) { $('#aiStatus').textContent = $('#aiSrc').value === 'box' ? 'Nothing visible inside the bounding box – pick Image file… instead.' : 'No image chosen.'; return; }
    }
    busy = true;
    const run = $('#aiRun'); run.textContent = 'Stop'; run.classList.remove('primary');
    let rid = null, stopped = false;
    run.onclick = async ev => { ev.preventDefault(); if (rid && !stopped) { stopped = true; $('#aiStatus').textContent = 'Stopping…'; App.api(`/api/llm/${rid}/cancel`, {}).catch(() => {}); } };
    const short = m => (m || '').split(/[\\/]/).pop().replace(/\.(safetensors|gguf|bin)$/i, '');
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

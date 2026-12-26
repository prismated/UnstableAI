/* Unstable-chan - EXPERIMENTAL mascot (see app/mascot.py).
   Self-contained: adds its own File menu item, settings dialog, avatar and speech bubble. Remove this file,
   css/mascot.css and the two "mascot (experimental)" lines in index.html to take her out again.
   She watches the queue (no hooks in the generator), reads the prompt / regions and, if allowed, looks at a
   small picture of the result. The language model runs outside ComfyUI, on the CPU. */
'use strict';
(function () {
  const M = { cfg: null, busy: false, quietUntil: 0, seen: new WeakSet(), lastActivity: Date.now(), lastSpoke: 0, hideT: 0 };
  const api = (p, body) => fetch(p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j; });
  const el = (t, a, ...c) => { const e = document.createElement(t); for (const [k, v] of Object.entries(a || {})) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); } e.append(...c.filter(x => x != null)); return e; };

  // an original little character: honey bob, graphite hoodie, a glitch streak in her hair
  const AVATAR = `<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs><linearGradient id="mcH" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f6c35a"/><stop offset="1" stop-color="#d9962a"/></linearGradient></defs>
    <path d="M22 118c2-22 18-34 38-34s36 12 38 34z" fill="#3a3d44"/><path d="M50 86l10 12 10-12" fill="none" stroke="#f0b440" stroke-width="3"/>
    <ellipse cx="60" cy="58" rx="30" ry="31" fill="#ffe3cf"/>
    <path d="M27 62c-4-30 12-46 33-46s38 14 33 46c-4-14-10-22-14-24-6 8-24 12-40 8-4 4-8 10-12 16z" fill="url(#mcH)"/>
    <path d="M70 22l6 14-4 1 7 12" fill="none" stroke="#7fd4ff" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="48" cy="62" rx="5" ry="7" fill="#2b2b33"/><ellipse cx="72" cy="62" rx="5" ry="7" fill="#2b2b33"/>
    <circle cx="50" cy="59" r="2" fill="#fff"/><circle cx="74" cy="59" r="2" fill="#fff"/>
    <ellipse cx="40" cy="72" rx="5" ry="3" fill="#ffb3a8" opacity=".7"/><ellipse cx="80" cy="72" rx="5" ry="3" fill="#ffb3a8" opacity=".7"/>
    <path class="mcmouth" d="M54 75q6 6 12 0" fill="none" stroke="#2b2b33" stroke-width="2.5" stroke-linecap="round"/></svg>`;

  /* She stands in the bottom-right corner, inside the window: resting at 30 % opacity, fully there while she
     talks. Her figure never takes clicks: when the pointer comes near her she fades out completely (bubble
     too), so the panels underneath are always reachable. The bubble itself can be used: under each line there
     is a field to talk back - every answer of hers can be answered, so you can chat. Her options are in File › Unstable-chan.
     Her picture: web/img/unstable-chan.png (transparent PNG); a small drawn face if it is missing. */
  function build() {
    const box = el('div', { id: 'mascot', class: 'mchide' });
    const fig = el('div', { class: 'mcfig' });
    const bubble = el('div', { class: 'mcbubble', role: 'status' });
    const btext = el('div', { class: 'mctext' });
    const rin = el('input', { type: 'text', class: 'mcreplyin', maxlength: '300', placeholder: 'Talk back…   ·   Help: how does regional prompting work?', title: 'Enter to send. Start with Help: to ask how something works (denoise, IP-Adapter, regional prompting …) or where something is in the app.', spellcheck: 'false' });
    const rbox = el('div', { class: 'mcreply' }, rin);
    // a prompt she suggested: shown under her line, one click puts it into the prompt field
    const ptext = el('div', { class: 'mcprompt', title: 'The prompt alone – select it or press Copy' });
    const pfor = el('div', { class: 'mcpfor' });
    const puse = el('button', { type: 'button', class: 'primary', title: 'Put this prompt into the Positive prompt field' }, 'Use this prompt');
    const pcopy = el('button', { type: 'button', title: 'Copy the prompt' }, 'Copy');
    const pbox = el('div', { class: 'mcpbox' }, pfor, ptext, el('div', { class: 'mcpbtns' }, puse, pcopy));
    pbox.hidden = true;
    puse.addEventListener('click', () => {
      const t = ptext.textContent;
      if (!t || !App.settings) return;
      App.settings.positive = t;
      App.refreshSettingsUI && App.refreshSettingsUI(); App.saveStateSoon && App.saveStateSoon();
      App.toast && App.toast('Prompt set – press Generate.', 2500);
      hideBubble(true);
    });
    // copy the prompt alone; if the clipboard API is blocked in this window, the old way (a hidden text field)
    pcopy.addEventListener('click', async () => {
      const t = ptext.textContent || '';
      let ok = false;
      try { await navigator.clipboard.writeText(t); ok = true; } catch (e) { /* fall back */ }
      if (!ok) {
        const ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0;opacity:0' }); ta.value = t;
        document.body.append(ta); ta.select();
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        ta.remove();
      }
      if (!ok) { const r = document.createRange(); r.selectNodeContents(ptext); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); }
      pcopy.textContent = ok ? 'Copied ✓' : 'Selected – press Ctrl+C';
      clearTimeout(M.hideT);
    });
    const xbtn = el('button', { type: 'button', class: 'mcclose', title: 'Close' }, '✕');
    xbtn.addEventListener('click', () => { M.rin.blur(); hideBubble(true); });
    bubble.append(xbtn, btext, pbox, rbox);
    M.ptext = ptext; M.pbox = pbox; M.pcopy = pcopy; M.pfor = pfor;
    bubble.addEventListener('pointerenter', () => clearTimeout(M.hideT));
    bubble.addEventListener('pointerleave', () => { if (M.box.classList.contains('talk') && !M.box.classList.contains('typing')) restartHide(); });
    rin.addEventListener('focus', () => { box.classList.add('typing'); clearTimeout(M.hideT); });
    rin.addEventListener('blur', () => { box.classList.remove('typing'); if (!rin.value.trim() && box.classList.contains('talk')) restartHide(); });
    rin.addEventListener('keydown', e => {
      e.stopPropagation();                         // no app shortcuts while typing to her
      if (e.key === 'Escape') { rin.value = ''; rin.blur(); hideBubble(); }
      if (e.key === 'Enter' && rin.value.trim()) { e.preventDefault(); talkBack(rin.value.trim()); }
    });
    M.btext = btext; M.rin = rin; M.rbox = rbox;
    const art = new Image();
    art.alt = '';
    art.onload = () => { fig.append(art); box.classList.add('art'); };
    art.onerror = () => { fig.innerHTML = AVATAR; box.classList.add('face'); };
    art.src = 'img/unstable-chan.png';
    box.append(bubble, fig);
    // "near": the pointer within 40 px of her figure (worked out from the pointer position, as she lets every
    // click through); the bubble stays usable, so you can talk back
    let raf = 0;
    addEventListener('pointermove', e => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (box.classList.contains('mchide')) return;
        const m = 40, inside = r => r.width && e.clientX > r.left - m && e.clientX < r.right + m && e.clientY > r.top - m && e.clientY < r.bottom + m;
        box.classList.toggle('near', inside(fig.getBoundingClientRect()) && !inside(bubble.getBoundingClientRect()));
      });
    }, { passive: true });
    document.addEventListener('pointerleave', () => box.classList.remove('near'));
    document.body.append(box);
    M.box = box; M.bubble = bubble;
  }

  // id: the line can be answered (once); without it the bubble has no reply field
  function say(text, ms, id, prompt, promptFor) {
    if (!text) return;
    clearTimeout(M.hideT);
    M.btext.textContent = text;
    M.pbox.hidden = !prompt; M.ptext.textContent = prompt || ''; M.pcopy.textContent = 'Copy';
    M.pfor.textContent = prompt ? (promptFor ? promptFor + ' prompt' : 'Prompt') : '';
    M.lineId = id || null;
    M.rbox.hidden = !id; M.rin.value = ''; M.rin.disabled = false;
    M.box.classList.add('talk');
    // how long it stays: her settings (0 = until you close it with ✕); the "…" while she thinks is passed as ms
    const secs = M.cfg && M.cfg.bubble_secs != null ? +M.cfg.bubble_secs : 30;
    if (ms) M.hideT = setTimeout(hideBubble, ms);
    else if (secs > 0) M.hideT = setTimeout(hideBubble, secs * 1000 + (prompt ? 30000 : 0));
  }
  // the bubble's timer from the start again, by her settings (0 = stays until ✕)
  function restartHide() {
    clearTimeout(M.hideT);
    const secs = M.cfg && M.cfg.bubble_secs != null ? +M.cfg.bubble_secs : 30;
    if (secs > 0) M.hideT = setTimeout(hideBubble, secs * 1000);
  }
  function hideBubble(force) {
    if (!force && M.box.classList.contains('typing')) return;            // never while you are typing to her
    clearTimeout(M.hideT); M.box.classList.remove('talk');
  }
  async function talkBack(text) {
    const id = M.lineId;
    if (!id) return;
    M.lineId = null; M.rin.disabled = true; M.rin.value = '';
    M.box.classList.remove('typing'); M.rin.blur();
    M.btext.textContent = '…'; M.rbox.hidden = true;
    M.box.classList.add('think'); clearTimeout(M.hideT);
    try {
      const r = await api('/api/mascot/reply', { id, text });
      say(r.text || '…', null, r.id || null, r.prompt || '', r.prompt_for || '');      // and the chat goes on
      if (r.id) setTimeout(() => M.rin.focus(), 50);
    } catch (e) { say('⚠ ' + e.message, 6000); }
    finally { M.box.classList.remove('think'); }
  }

  /* ---------- what is being made ---------- */
  // the picture she looks at: the result just made (Canvas: the one under review, else what is in the box;
  // Generate: the newest image; Upscale / Restoration: the selected result, else the source). -> {data} or {note}
  async function smallPicture() {
    let src = null, why = '';
    try {
      const mode = App.mode();
      if (mode === 'canvas') {
        const shown = App.stagingImage && App.stagingImage();
        src = shown && shown.img && (shown.img.naturalWidth || shown.img.width) ? shown.img : App.boxPicture(App.bbox);
        if (!src) why = 'nothing visible in the bounding box';
      } else if (mode === 'generate') {
        const g = App.gallery || []; src = g.length ? g[g.length - 1].src : null;
        if (!src) why = 'the gallery is empty';
      } else if (mode === 'upscale' || mode === 'restore') {
        const u = App.upscale || {}; const r = (u.results || [])[u.sel]; src = r ? r.src : u.source;
        if (!src) why = 'no picture in this tab';
      } else why = 'this tab has no picture';
      if (!src) return { note: why };
      const img = (src instanceof HTMLCanvasElement || src instanceof HTMLImageElement) ? src : await App.loadImage(src);
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, k = Math.min(1, 672 / Math.max(w, h));
      const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
      const x = c.getContext('2d'); x.fillStyle = '#808080'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
      return { data: c.toDataURL('image/jpeg', 0.85) };
    } catch (e) { return { note: 'could not read the picture: ' + e.message }; }
  }
  async function context(event, job) {
    const s = App.settings || {}, mode = App.mode();
    const fam = (App.fam && App.fam()) || {};
    const ctx = { mode, event, model: (s.model || '').split(/[\\/]/).pop(), prompt: s.positive || '', negative: s.negative || '',
      family: s.family || '', family_label: fam.label || s.family || '', tags: !!(fam.features || {}).clip_skip, cfg: s.cfg };
    if (mode === 'upscale' || mode === 'restore') ctx.prompt = (App.upscale && App.upscale.prompt) || ctx.prompt;
    // a finished run: its own prompt (the prompt box may be empty or changed by now)
    const ji = job && job.info;
    if (ji && ji.prompt && !/^(Upscale|Restoration)$/.test(ji.prompt)) { ctx.prompt = ji.prompt; if (ji.negative) ctx.negative = ji.negative; }
    if (mode === 'canvas') ctx.regions = (App.layers || []).filter(l => l.type === 'region' && l.enabled !== false && l.prompt).map(l => l.prompt);
    if (M.cfg.look) { const p = await smallPicture(); if (p.data) ctx.image = p.data; else ctx.image_note = p.note; }
    return ctx;
  }

  // page-side decisions go to her console too
  const plog = (kind, msg) => api('/api/mascot/log', { kind, msg }).catch(() => {});
  async function speak(event, asked, job) {
    if (!M.cfg || !M.cfg.enabled) return;
    if (M.busy) { plog('skip', `"${event}" ignored: she is still busy with the last one`); return; }
    if (!asked && Date.now() < M.quietUntil) { plog('skip', `"${event}" ignored: quiet hour (${Math.ceil((M.quietUntil - Date.now()) / 60000)} min left)`); return; }
    M.busy = true; M.box.classList.add('think');
    if (asked) say('…', 60000);
    try {
      const r = await api('/api/mascot/quip', await context(event, job));
      if (r.text) { say(r.text, null, r.id); M.lastSpoke = Date.now(); }
      else if (!asked) plog('skip', r.mode === 'silent' ? 'nothing shown (silent: rules)' : 'nothing shown');
      else if (asked) say(r.mode === 'silent' ? 'Nope. Not touching that one.' : '…nothing. I\'m speechless.', 3500);
    } catch (e) {
      if (asked) say('⚠ ' + e.message, 9000);
      else console.warn('[Unstable-chan]', e.message);
    } finally { M.busy = false; M.box.classList.remove('think'); }
  }

  /* ---------- triggers: a finished run (watched in the queue), or a long idle ---------- */
  function tick() {
    if (!M.cfg || !M.cfg.enabled) return;
    const fresh = (App.queueDone || []).filter(q => q.status === 'done' && !M.seen.has(q));
    if (fresh.length) {
      fresh.forEach(q => M.seen.add(q)); M.lastActivity = Date.now();
      const q = fresh[fresh.length - 1], seed = q.info && q.info.seed;
      const ev = `A ${q.kind === 'upscale' ? 'upscale / restoration' : 'generation'} just finished` + (seed != null ? ` (seed ${seed})` : '') + '.';
      if (!M.cfg.after_generation) plog('skip', 'generation finished - comments after generations are off');
      else if (Math.random() < (+M.cfg.chance || 0)) speak(ev, false, q);
      else plog('skip', `generation finished - she let this one pass (speaks ${Math.round((+M.cfg.chance || 0) * 100)} % of the time)`);
    }
    if (App.job) M.lastActivity = Date.now();
    const idle = +M.cfg.idle_minutes || 0;
    if (idle > 0 && Date.now() - M.lastActivity > idle * 60e3 && Date.now() - M.lastSpoke > idle * 60e3) {
      M.lastActivity = Date.now();
      speak(`The user has been idle for ${idle} minutes, staring at this.`);
    }
  }

  /* ---------- settings ---------- */
  async function saveCfg(part) {
    M.cfg = await api('/api/mascot/config', part);
    M.box.classList.toggle('mchide', !M.cfg.enabled);
    if (!M.cfg.enabled) hideBubble();
    return M.cfg;
  }
  function openSettings() {
    let d = $('#dlgMascot');
    if (!d) {
      d = el('dialog', { id: 'dlgMascot' });
      document.body.append(d);
    }
    const c = M.cfg;
    const row = (label, input, tip) => el('label', tip ? { title: tip } : {}, label, input);
    const chk = (k, label, tip) => { const i = el('input', { type: 'checkbox' }); i.checked = !!c[k]; i.dataset.k = k; return el('label', { class: 'chk', title: tip || '' }, i, ' ' + label); };
    const txt = (k, type, extra) => { const i = el('input', Object.assign({ type: type || 'text', value: c[k] }, extra || {})); i.dataset.k = k; return i; };
    const level = el('select', {}, el('option', { value: 'sfw' }, 'Clean jokes'), el('option', { value: 'explicit' }, 'Adult humour (18+, adult characters only)'));
    level.value = c.level; level.dataset.k = 'level';
    // her personality: its own text (and file) for clean and for adult humour
    const pers = el('textarea', { rows: '9', spellcheck: 'false', class: 'mcpers', maxlength: '4000' });
    const count = () => ` · ${pers.value.length} / 4000 characters`;
    const persLbl = el('span', {}, '');
    const persState = el('span', { class: 'muted' }, '');
    const persReset = el('button', { type: 'button', title: 'Back to the built-in personality for this humour' }, 'Restore default');
    let persLevel = c.level, persDirty = false;
    const PERS_FILE = { sfw: 'mascot_personality_clean.txt', explicit: 'mascot_personality_adult.txt' };
    async function loadPers(lv) {
      persLevel = lv; persDirty = false;
      persLbl.textContent = lv === 'explicit' ? 'Personality – adult humour' : 'Personality – clean jokes';
      try {
        const r = await api('/api/mascot/personality?level=' + lv);
        pers.value = r.text; showPers(r.custom);
      } catch (e) { persState.textContent = '⚠ ' + e.message; }
    }
    function showPers(custom) {
      persState.textContent = (custom ? `edited · saved in mascot_llm\\data\\${PERS_FILE[persLevel]}` : 'built-in default') + count();
      persReset.disabled = !custom;
    }
    async function savePers() {
      if (!persDirty) return;
      const r = await api('/api/mascot/personality', { level: persLevel, text: pers.value });
      persDirty = false; showPers(r.custom);
    }
    pers.addEventListener('input', () => { persDirty = true; persState.textContent = 'edited · not saved yet' + count(); persReset.disabled = false; });
    persReset.addEventListener('click', async () => {
      const r = await api('/api/mascot/personality', { level: persLevel, reset: true });
      pers.value = r.text; persDirty = false; showPers(r.custom);
    });
    level.addEventListener('change', async () => { await savePers(); loadPers(level.value); });
    loadPers(c.level);
    const persBox = el('div', { class: 'mcpersbox' },
      el('div', { class: 'mcpershead' }, persLbl, persState, el('span', { class: 'spacer' }), persReset), pers,
      el('div', { class: 'note' }, 'Who she is and how she jokes. Her rules can\'t be edited away: one short plain-text line within Max words; with adult humour, adults only – never minors, non-consent or real people.'));
    const backend = el('select', {}, el('option', { value: 'builtin' }, 'Built-in – on the CPU, set up by UnstableAI (recommended)'),
      el('option', { value: 'ollama' }, 'Ollama'), el('option', { value: 'openai' }, 'OpenAI-compatible (llama-server, LM Studio, KoboldCpp)'));
    backend.value = c.backend; backend.dataset.k = 'backend';
    const bubbleSel = el('select', {}, ...[[10, '10 seconds'], [20, '20 seconds'], [30, '30 seconds'], [60, '1 minute'],
      [120, '2 minutes'], [300, '5 minutes'], [0, 'until I close it (✕)']].map(([v, t]) => el('option', { value: String(v) }, t)));
    bubbleSel.value = String(c.bubble_secs != null ? c.bubble_secs : 30); bubbleSel.dataset.k = 'bubble_secs'; bubbleSel.dataset.num = '1';
    const unloadSel = el('select', {}, ...[[3, '3 minutes'], [5, '5 minutes'], [10, '10 minutes'], [30, '30 minutes'], [60, '1 hour'], [0, 'never']]
      .map(([v, t]) => el('option', { value: String(v) }, t)));
    unloadSel.value = String(c.unload_minutes != null ? c.unload_minutes : 10); unloadSel.dataset.k = 'unload_minutes'; unloadSel.dataset.num = '1';
    const cpuSel = el('select', {}, ...[[10, '10 % – barely noticeable, slow'], [25, '25 %'], [40, '40 %'], [60, '60 % (default) – fast'], [80, '80 % – fastest, you\'ll feel it']]
      .map(([v, t]) => el('option', { value: String(v) }, t)));
    cpuSel.value = String(c.cpu_limit || 60); cpuSel.dataset.k = 'cpu_limit'; cpuSel.dataset.num = '1';
    const thinkSel = el('select', {}, el('option', { value: 'deep' }, 'thorough (default) – full thinking budget'),
      el('option', { value: 'quick' }, 'quick – about half, faster but shallower'), el('option', { value: 'off' }, 'off – answers straight away'));
    thinkSel.value = c.think_depth || 'deep'; thinkSel.dataset.k = 'think_depth';
    const reasonSel = el('select', {}, el('option', { value: 'deep' }, 'thorough (default) – thinks before every comment and answer'),
      el('option', { value: 'light' }, 'quick – a short read of your replies only'), el('option', { value: 'off' }, 'off – speaks straight away'));
    reasonSel.value = c.reasoning || 'deep'; reasonSel.dataset.k = 'reasoning';
    const reasonRow = row('Reasoning', reasonSel, 'Before a picture comment she works out who and what is really there, what stands out or went wrong, and the joke; before a chat answer, what you mean, what it refers to, what she said before, and the actual answer. One extra step each time (a few seconds on the CPU, about a second on the graphics card). Her console shows what she thought.');
    const thinkRow = row('Thinking', thinkSel, 'Qwen3.5 models think privately before reading your replies, answering Help: questions and compiling memory. Thorough keeps her smartest; the context window is the same either way.');
    const bmodel = el('select', {}, el('option', { value: '2b' }, 'Qwen3-VL 2B abliterated – fast (≈2 GB)'), el('option', { value: '4b' }, 'Qwen3-VL 4B abliterated – wittier, slower (≈3.5 GB)'),
      el('option', { value: 'q35-2b' }, 'Qwen3.5 2B uncensored – thinks, sees pictures (≈2 GB)'),
      el('option', { value: 'q35-4b' }, 'Qwen3.5 4B uncensored – thinks, sees pictures best, slowest (≈3.3 GB)'),
      el('option', { value: 'vl-8b' }, 'Qwen3-VL 8B abliterated – large, on the graphics card while ComfyUI is idle (≈10 GB, test)'));
    // your own model: a placeholder entry until her model list arrives, so the choice can't fall back to the default
    if ((c.builtin_model || '').startsWith('c-')) bmodel.append(el('option', { value: c.builtin_model }, 'your model (loading…)'));
    bmodel.value = c.builtin_model || '2b'; bmodel.dataset.k = 'builtin_model';
    // the big model borrows the graphics card
    const holdSel = el('select', {}, ...[[20, '20 seconds'], [60, '1 minute'], [180, '3 minutes'], [600, '10 minutes']].map(([v, t]) => el('option', { value: String(v) }, t)));
    holdSel.value = String(c.gpu_hold || 60); holdSel.dataset.k = 'gpu_hold'; holdSel.dataset.num = '1';
    const fbSel = el('select', {}, el('option', { value: 'skip' }, 'she waits (no answer then)'), el('option', { value: 'cpu' }, 'she answers on the CPU (very slow)'));
    fbSel.value = c.gpu_fallback || 'skip'; fbSel.dataset.k = 'gpu_fallback';
    const gpuBox = el('div', { class: 'mcgpu' },
      chk('gpu_big', 'Run it on the graphics card while ComfyUI is idle', 'Her server starts on the graphics card for her lines and closes again afterwards, so ComfyUI gets all the VRAM back. The model file stays cached in RAM: the next load takes seconds.'),
      chk('gpu_make_room', 'Make room: move ComfyUI\'s models to RAM when VRAM is short', 'Asks ComfyUI to unload its models from the graphics card (they stay in RAM, the next generation loads them back) when her model doesn\'t fit beside them.'),
      row('Keep the graphics card for', holdSel, 'How long after her last request her server stays on the graphics card (for a quick reply), unless ComfyUI starts generating – then it is closed at once.'),
      row('While ComfyUI is generating', fbSel, 'The graphics card is ComfyUI\'s then. An 8B model on a capped CPU takes minutes per answer.'),
      el('div', { class: 'note' }, 'Needs an NVIDIA card with about 11 GB free (or freed). Install also downloads llama.cpp\'s CUDA build (≈0.6 GB).'));
    // her models: the built-in list plus GGUF files of your own (added below); MI = what each one can do
    let MI = {};
    const showGpu = () => {
      const i = MI[bmodel.value] || {};
      gpuBox.hidden = !(bmodel.value === 'vl-8b' || i.gpu); thinkRow.hidden = !(/^q35/.test(bmodel.value) || i.think);
      rmBtn.hidden = !i.custom;
    };
    function fillModels(models) {
      MI = models || {};
      for (const o of [...bmodel.options]) if (o.value.startsWith('c-')) o.remove();
      for (const [k, v] of Object.entries(MI)) if (v.custom) bmodel.append(el('option', { value: k }, v.label + (v.missing ? ' – file missing!' : '')));
      if (c.builtin_model && [...bmodel.options].some(o => o.value === c.builtin_model)) bmodel.value = c.builtin_model;
      showGpu();
    }
    const rmBtn = el('button', { type: 'button', hidden: '', title: 'Take this model off her list (the file itself stays where it is)' }, 'Remove from list');
    rmBtn.addEventListener('click', async () => {
      const k = bmodel.value; if (!k.startsWith('c-') || !confirm('Take "' + ((MI[k] || {}).label || k) + '" off her list? The file stays on your disk.')) return;
      try { const st = await api('/api/mascot/model/remove', { key: k }); c.builtin_model = '2b'; bmodel.value = '2b'; fillModels(st.models); await apply(); } catch (e) { stat.textContent = '⚠ ' + e.message; }
    });
    bmodel.addEventListener('change', showGpu);
    showGpu();
    // ---- add a model from a file (e.g. an abliterated Gemma GGUF): checked for real before it is added ----
    const pathIn = el('input', { type: 'text', spellcheck: 'false', placeholder: 'Full path to the model, e.g. D:\\models\\gemma-4-E4B-it-…-Q8_0.gguf' });
    const mmIn = el('input', { type: 'text', spellcheck: 'false', placeholder: 'Optional: its vision part (mmproj-….gguf) so she can see pictures' });
    const labelIn = el('input', { type: 'text', spellcheck: 'false', placeholder: 'Name in the list (optional)' });
    const ownGpu = el('input', { type: 'checkbox' });
    const browse = (inp, title) => el('button', { type: 'button', title: 'Choose the file with Windows\' Open dialog' , onclick: async () => {
      try { const r = await api('/api/mascot/browse', { title }); if (r.path) { inp.value = r.path; if (inp === pathIn) autoMm(); } } catch (e) { ownStat.textContent = '⚠ ' + e.message; }
    } }, 'Browse…');
    function autoMm() { if (!mmIn.value && ownRes && ownRes.mmproj_hint) mmIn.value = ownRes.mmproj_hint; }
    const checkBtn = el('button', { type: 'button', class: 'primary' }, 'Check model');
    const addBtn = el('button', { type: 'button', disabled: '' }, 'Add to her models');
    const updBtn = el('button', { type: 'button', hidden: '', title: 'Downloads the newest llama.cpp (and its CUDA build, if you use it): new model families need a recent build' }, 'Update llama.cpp');
    const ownStat = el('div', { class: 'note' }), ownList = el('div', { class: 'mcchecks' });
    let ownRes = null, ownT = 0;
    function showCheck(st) {
      ownRes = st.result || ownRes;
      checkBtn.disabled = !!st.running;
      ownStat.textContent = st.running ? (st.step || 'Checking') + '…' : ownRes ? (ownRes.ok ? '✓ All requirements met – you can add it.' : '✗ Not usable as it is – see the red lines.') : '';
      ownList.textContent = '';
      if (ownRes && !st.running) for (const k of ownRes.checks || [])
        ownList.append(el('div', { class: k.ok ? 'ok' : 'bad' }, el('b', {}, (k.ok ? '✓ ' : '✗ ') + k.name), ' ' + k.text));
      addBtn.disabled = !(ownRes && ownRes.ok && !st.running);
      updBtn.hidden = !(ownRes && ownRes.needs_update);
      if (ownRes && ownRes.mmproj_hint && !mmIn.value) ownStat.textContent += ' A vision file was found next to it – press Check again to include it.';
      autoMm();
    }
    async function pollCheck() {
      clearTimeout(ownT);
      try { const st = await api('/api/mascot/model/check'); showCheck(st); if (st.running && d.open) ownT = setTimeout(pollCheck, 900); } catch (e) { ownStat.textContent = '⚠ ' + e.message; }
    }
    checkBtn.addEventListener('click', async () => {
      if (!pathIn.value.trim()) { ownStat.textContent = 'Choose the model file first.'; return; }
      ownRes = null;
      try { showCheck(await api('/api/mascot/model/check', { path: pathIn.value.trim(), mmproj: mmIn.value.trim(), gpu: ownGpu.checked })); pollCheck(); } catch (e) { ownStat.textContent = '⚠ ' + e.message; }
    });
    addBtn.addEventListener('click', async () => {
      try {
        const st = await api('/api/mascot/model/add', { path: ownRes.path, label: labelIn.value.trim(), gpu: ownGpu.checked });
        const k = Object.keys(st.models || {}).find(x => st.models[x].path === ownRes.path);
        c.builtin_model = k; fillModels(st.models); bmodel.value = k; showGpu();
        ownStat.textContent = '✓ Added and chosen.'; await apply();
      } catch (e) { ownStat.textContent = '⚠ ' + e.message; }
    });
    updBtn.addEventListener('click', async () => {
      try { await api('/api/mascot/llama/update', {}); ownStat.textContent = 'Updating llama.cpp… then press Check model again.'; watchInstall(); } catch (e) { ownStat.textContent = '⚠ ' + e.message; }
    });
    const ownBox = el('details', { class: 'mcown' }, el('summary', {}, 'Add a model from a file (GGUF)…'),
      el('div', { class: 'note' }, 'Any chat (instruct, "-it") model in GGUF format that llama.cpp runs – e.g. an abliterated Gemma, Llama or Mistral. Check model reads the file, compares its size with your RAM, then really loads it with her llama.cpp and asks it one question (her own server pauses meanwhile). Only then can you add it.'),
      el('div', { class: 'mcpath' }, pathIn, browse(pathIn, 'Choose the model GGUF')),
      el('div', { class: 'mcpath' }, mmIn, browse(mmIn, 'Choose its vision part (mmproj GGUF)')),
      labelIn,
      el('label', { class: 'chk', title: 'Like the 8B model: her server starts on the graphics card while ComfyUI is idle and frees the VRAM afterwards' }, ownGpu, ' Run it on the graphics card while ComfyUI is idle'),
      el('div', { class: 'btnrow' }, checkBtn, addBtn, updBtn), ownStat, ownList);
    api('/api/mascot/status').then(st => { fillModels(st.models); if (st.check && (st.check.running || st.check.result)) { if (st.check.result) { pathIn.value = st.check.result.path || ''; mmIn.value = st.check.result.mmproj || ''; } showCheck(st.check); if (st.check.running) pollCheck(); } }).catch(() => {});
    const instBtn = el('button', { type: 'button', class: 'primary' }, 'Install');
    const bar = el('div', { class: 'mcbar' }, el('div'));
    const builtinBox = el('div', { class: 'mcbuiltin' },
      row('Model', bmodel, 'Downloaded once into the mascot_llm folder next to UnstableAI (your own files stay where they are). llama.cpp\'s CPU build runs it: no graphics card, idle priority, a hard CPU cap, efficiency mode, lowest memory and disk priority; it ends with UnstableAI. It starts on her first line.'),
      el('div', { class: 'btnrow mcrm' }, rmBtn), ownBox,
      gpuBox, reasonRow, thinkRow,
      row('CPU limit', cpuSel, 'The most of your whole CPU her model may ever use - a hard cap enforced by Windows, on top of idle priority. Lower = she answers more slowly but you won\'t notice her at all.'),
      row('Free her RAM after', unloadSel, 'Her model is unloaded (its RAM freed) after this many quiet minutes, and loaded again for her next line (a few seconds).'),
      el('div', { class: 'btnrow' }, instBtn, bar));
    const extBox = el('div', { class: 'mcext' });
    // her memory: compiled notes (editable) + how many raw moments wait to be compiled
    const coreTa = el('textarea', { rows: '3', spellcheck: 'false', class: 'mcpers mccore', placeholder: 'Core memory – what she never forgets. Distilled from her notes every few compiles.' });
    const memTa = el('textarea', { rows: '5', spellcheck: 'false', class: 'mcpers', placeholder: 'Notes – nothing yet. Her notes about you appear here after a few exchanges.' });
    const memLbl = el('span', {}, ''), memState = el('span', { class: 'muted' }, '');
    const memForget = el('button', { type: 'button', title: 'Delete everything she remembers for this humour' }, 'Forget everything');
    let memLevel = c.level, memDirty = false;
    async function loadMem(lv) {
      memLevel = lv; memDirty = false;
      memLbl.textContent = lv === 'explicit' ? 'Memory – adult humour' : 'Memory – clean jokes';
      try { showMem(await api('/api/mascot/memory?level=' + lv)); } catch (e) { memState.textContent = '⚠ ' + e.message; }
    }
    function showMem(m) {
      memTa.value = m.summary || ''; coreTa.value = m.core || '';
      memTa.maxLength = m.summary_max || 1400; coreTa.maxLength = m.core_max || 700;
      memState.textContent = `Relationship: ${m.stage_name} (stage ${m.stage + 1} of ${m.stages}` + (m.next ? `, ${m.bond} / ${m.next} to the next` : '') + ') · ' +
        `${m.moments} recent moment${m.moments === 1 ? '' : 's'} word for word · notes compiled every ${m.compile_at}` +
        (m.compiled ? ` (last ${m.compiled})` : '') + (m.distilled ? ` · core distilled ${m.distilled}` : '');
    }
    async function saveMem() {
      if (!memDirty) return;
      showMem(await api('/api/mascot/memory', { level: memLevel, summary: memTa.value, core: coreTa.value })); memDirty = false;
    }
    memTa.addEventListener('input', () => { memDirty = true; });
    coreTa.addEventListener('input', () => { memDirty = true; });
    memForget.addEventListener('click', async () => {
      if (!confirm('Make her forget everything (' + (memLevel === 'explicit' ? 'adult humour' : 'clean jokes') + ')?')) return;
      showMem(await api('/api/mascot/memory', { level: memLevel, forget: true })); memDirty = false;
    });
    level.addEventListener('change', async () => { await saveMem(); loadMem(level.value); });
    loadMem(c.level);
    const memBox = el('div', { class: 'mcpersbox' },
      el('div', { class: 'mcpershead' }, memLbl, el('span', { class: 'spacer' }), memForget),
      el('div', { class: 'mcsub' }, 'Core – what she never forgets'), coreTa,
      el('div', { class: 'mcsub' }, 'Notes – recent and specific'), memTa,
      el('div', { class: 'note' }, memState, el('br'), 'She warms up slowly: every line counts a little, every reply of yours much more. ' + 'Three layers, each with a size limit, so her memory always fits her small model: the latest exchanges (and what she saw in your pictures) word for word → every 8 compiled into notes (names, tastes, running jokes, what was said) → every 4 compiles the lasting things distilled into the core. You can edit the core and the notes.'));
    const stat = el('div', { class: 'note' }, 'Checking the language model…');
    d.textContent = '';
    d.append(
      el('h3', {}, 'Unstable-chan ', el('span', { class: 'muted' }, '(experimental)')),
      el('div', { class: 'note' }, 'A small language model reads your prompt and regions (and, if you allow it, a small picture of the result) and she makes a one-liner about it. It runs outside ComfyUI on the CPU, so it doesn\'t slow down generation on the graphics card.'),
      chk('enabled', 'Enabled'),
      row('Humour', level, 'Adult humour is used only when nothing hints at a minor; with a picture, the model must also answer that everyone is an adult. Otherwise she stays clean - or silent.'),
      persBox,
      memBox,
      chk('after_generation', 'Comment when a generation finishes'),
      row('How often', txt('chance', 'number', { min: 0, max: 1, step: 0.1 }), '0 = never after a generation, 1 = every time'),
      row('Also when idle (minutes, 0 = never)', txt('idle_minutes', 'number', { min: 0, max: 240, step: 1 })),
      chk('look', 'Let her look at the picture', 'Sends a small (448 px) JPEG of the result. Needs a vision model (e.g. the Qwen3-VL ones) and is slower on the CPU.'),
      row('Max words', txt('max_words', 'number', { min: 8, max: 80, step: 1 })),
      row('Speech stays', bubbleSel, 'How long her speech bubble stays open - or until you close it with ✕'),
      el('div', { class: 'subhead' }, 'Language model'),
      row('Server', backend),
      builtinBox,
      extBox,
      stat,
      el('div', { class: 'btnrow' },
        el('button', { type: 'button', onclick: async () => { await apply(); speak('The user is testing you - introduce yourself in one cheeky line.', true); } }, 'Save & test'),
        el('button', { type: 'button', title: 'No comments after generations or when idle for the next hour', onclick: () => { M.quietUntil = Date.now() + 3600e3; plog('skip', 'quiet for an hour (from her settings)'); d.close(); } }, 'Quiet for an hour'),
        el('button', { type: 'button', onclick: openConsole }, 'Console'),
        el('span', { class: 'spacer' }),
        el('button', { type: 'button', class: 'primary', onclick: async () => { await apply(); d.close(); } }, 'Save'),
        el('button', { type: 'button', onclick: () => d.close() }, 'Cancel')));
    extBox.append(
      row('Address', txt('url')),
      row('Model', txt('model'), 'Ollama model name, or the model id your OpenAI-compatible server lists'),
      chk('cpu_only', 'CPU only (Ollama: no GPU layers)', 'Keeps the language model off the graphics card. Ollama only - for other servers, start them without GPU offload.'),
      el('details', {}, el('summary', {}, 'How to set it up (Ollama)'),
        el('ol', { class: 'note' },
          el('li', {}, 'Install Ollama from ollama.com.'),
          el('li', {}, 'In a console: ', el('code', {}, 'ollama pull huihui_ai/qwen3-vl-abliterated:2b-instruct-q4_K_M')),
          el('li', {}, 'Leave Ollama running; UnstableAI talks to it at http://127.0.0.1:11434.'))));
    const showBackend = () => { builtinBox.hidden = backend.value !== 'builtin'; extBox.hidden = backend.value === 'builtin'; };
    backend.addEventListener('change', async () => { showBackend(); await apply(); });
    bmodel.addEventListener('change', async () => { await apply(); });
    showBackend();
    instBtn.addEventListener('click', async () => {
      d.querySelector('[data-k=enabled]').checked = true;      // installing her means you want her
      await apply();
      try { await api('/api/mascot/install', { model: bmodel.value }); } catch (e) { stat.textContent = '⚠ ' + e.message; return; }
      watchInstall();
    });
    let instT = 0;
    function watchInstall() {
      clearTimeout(instT);
      api('/api/mascot/status').then(st => {
        const i = st.install || {};
        const pct = i.total ? Math.round(i.done / i.total * 100) : 0;
        bar.firstChild.style.width = (i.running ? pct : st.model ? 100 : 0) + '%';
        bar.title = i.total ? `${(i.done / 1e6).toFixed(0)} / ${(i.total / 1e6).toFixed(0)} MB` : '';
        instBtn.disabled = !!i.running;
        if (i.running) { stat.textContent = `${i.step}…` + (i.total ? ` ${pct} % (${(i.done / 1e6).toFixed(0)} / ${(i.total / 1e6).toFixed(0)} MB)` : ''); stat.classList.remove('warn'); }
        if (i.running && d.open) instT = setTimeout(watchInstall, 700);
        else check();
      }).catch(() => {});
    }
    async function apply() {
      await savePers(); await saveMem();
      const part = {};
      for (const i of d.querySelectorAll('[data-k]')) part[i.dataset.k] = i.type === 'checkbox' ? i.checked : (i.type === 'number' || i.dataset.num) ? +i.value : i.value;
      await saveCfg(part);
      check();
    }
    async function check() {
      try {
        const s = await api('/api/mascot/status');
        if (M.cfg.backend === 'builtin') {
          const i = s.install || {};
          const own = bmodel.value.startsWith('c-');
          instBtn.textContent = s.server && s.model ? 'Installed ✓' : own ? (s.model ? 'Install (downloads llama.cpp only)' : 'Model file missing') : 'Install (downloads ' + ({ '2b': '≈2', '4b': '≈3.5', 'q35-2b': '≈2', 'q35-4b': '≈3.3', 'vl-8b': '≈10' }[bmodel.value] || '≈2') + ' GB)';
          instBtn.disabled = !!i.running || (s.server && s.model);
          bar.hidden = !i.running && !(s.server && s.model);
          bar.firstChild.style.width = s.server && s.model ? '100%' : '0';
          stat.textContent = i.error ? `⚠ Install failed: ${i.error}` : s.server && s.model
            ? `✓ Ready${s.vision ? ' (sees pictures)' : ' (text only)'}${s.running ? ' · running' : ' · starts with her first line'}${s.llama ? ' · ' + s.llama : ''}.`
            : 'Not installed yet – press Install. Everything goes into the mascot_llm folder (delete it to remove).';
          stat.classList.toggle('warn', !!i.error || !(s.server && s.model));
          if (i.running) watchInstall();
          return;
        }
        stat.textContent = !s.ok ? `⚠ ${s.error}` : s.has_model ? `✓ Connected · model "${M.cfg.model}" is there.`
          : `⚠ Connected, but "${M.cfg.model}" isn't installed` + (M.cfg.backend === 'ollama' ? ` – run: ollama pull ${M.cfg.model}` : '') + (s.models.length ? ` (has: ${s.models.slice(0, 6).join(', ')})` : '');
        stat.classList.toggle('warn', !s.ok || !s.has_model);
      } catch (e) { stat.textContent = '⚠ ' + e.message; }
    }
    if (!d.open) d.showModal();
    App.movableDialog && App.movableDialog(d); App.centerDialog && App.centerDialog(d);
    check();
  }

  // File › Talk to Unstable-chan: she opens with a line you can answer (ask how to do something, ask for an idea …)
  async function openTalk() {
    if (!M.cfg || !M.cfg.enabled) { openSettings(); return; }
    try {
      const r = await api('/api/mascot/open', await context('The user opened a conversation with you.'));
      say(r.text, 60000, r.id);
      setTimeout(() => M.rin.focus(), 50);
    } catch (e) { say('⚠ ' + e.message, 6000); }
  }
  App.mascotTalk = openTalk;

  /* ---------- her console: what happens in the backend, live ---------- */
  const KIND_COLOR = { lag: '#e6c34a',  trigger: '#5fd7d7', skip: '#8a8a8a', gate: '#e5c07b', safety: '#ff6b6b', budget: '#6cb6ff', llm: '#d58cff',
    line: '#7be07b', drop: '#ff6b6b', reply: '#5fd7ff', name: '#5fd7ff', help: '#5fd7ff', idea: '#5fd7ff', memory: '#8fb8ff',
    bond: '#ff8fd0', server: '#7be07b', install: '#7be07b', error: '#ff5555' };
  const CL = { last: 0, timer: 0, paused: false };
  function openConsole() {
    let d = $('#dlgMascotLog');
    if (!d) {
      const log = el('div', { class: 'mclog' });
      const stat = el('div', { class: 'mclogstat' });
      const pause = el('button', { type: 'button' }, 'Pause');
      const filt = el('select', {}, el('option', { value: '' }, 'everything'), el('option', { value: 'decisions' }, 'decisions only'),
        el('option', { value: 'llm' }, 'model calls'), el('option', { value: 'memory' }, 'memory & relationship'));
      d = el('dialog', { id: 'dlgMascotLog' },
        el('h3', {}, 'Unstable-chan console ', el('span', { class: 'muted' }, '(experimental)')), stat, log,
        el('div', { class: 'btnrow' }, el('span', { class: 'muted' }, 'Show '), filt, pause,
          el('button', { type: 'button', onclick: () => { log.textContent = ''; } }, 'Clear'),
          el('span', { class: 'spacer' }), el('button', { type: 'button', class: 'primary', onclick: () => { d.close(); clearInterval(CL.timer); } }, 'Close')));
      document.body.append(d);
      pause.addEventListener('click', () => { CL.paused = !CL.paused; pause.textContent = CL.paused ? 'Resume' : 'Pause'; });
      const GROUPS = { decisions: ['trigger', 'skip', 'gate', 'safety', 'line', 'drop', 'reply', 'name', 'help', 'idea', 'error'],
        llm: ['llm', 'budget', 'server', 'install', 'error'], memory: ['memory', 'bond', 'name', 'error'] };
      const apply = () => { for (const r of log.children) r.hidden = !!filt.value && !GROUPS[filt.value].includes(r.dataset.kind); };
      filt.addEventListener('change', apply);
      CL.log = log; CL.stat = stat; CL.apply = apply;
    }
    if (!d.open) d.show();                     // not modal: you keep working while it runs
    App.movableDialog && App.movableDialog(d); App.centerDialog && App.centerDialog(d);
    clearInterval(CL.timer);
    const poll = async () => {
      if (CL.paused) return;
      try {
        const r = await api('/api/mascot/log?since=' + CL.last);
        const st = r.status || {};
        CL.stat.textContent = [
          st.enabled ? 'on' : 'off', st.level === 'explicit' ? 'adult humour' : 'clean jokes',
          st.backend === 'builtin' ? `built-in ${st.model || ''} · server ${st.server ? 'running' : 'stopped'}` : `${st.backend} · ${st.model || ''}`,
          st.busy ? `busy: ${st.busy} (${st.busy_for} s)` : 'idle',
          st.mood ? `mood: ${st.mood}` : '',
          st.compiling ? 'compiling memory…' : `${st.moments} moments`,
          `${st.stage} · ${st.bond}${st.next ? ' / ' + st.next : ''} pts`, st.name ? `name: ${st.name}` : 'no name yet',
          st.install && st.install.running ? `installing: ${st.install.step}` : '',
        ].filter(Boolean).join('  ·  ');
        const atEnd = CL.log.scrollHeight - CL.log.scrollTop - CL.log.clientHeight < 30;
        for (const e of r.entries) {
          const row = el('div', { class: 'mcrow' }, el('span', { class: 'mct' }, e.t),
            el('span', { class: 'mck', style: `color:${KIND_COLOR[e.kind] || 'inherit'}` }, e.kind), el('span', { class: 'mcm' }, e.msg));
          row.dataset.kind = e.kind;
          CL.log.append(row);
        }
        while (CL.log.children.length > 800) CL.log.firstChild.remove();
        CL.last = r.last || CL.last;
        if (r.entries.length) { CL.apply(); if (atEnd) CL.log.scrollTop = CL.log.scrollHeight; }
      } catch (e) { CL.stat.textContent = '⚠ ' + e.message; }
    };
    poll(); CL.timer = setInterval(poll, 1000);
  }
  App.mascotConsole = openConsole;

  function addMenuItem() {
    const prefs = document.querySelector('#fileMenu [data-act="preferences"]');
    if (!prefs) return;
    const b = el('button', { title: 'Experimental: a mascot that comments on what you make (small language model on the CPU)' }, 'Unstable-chan (experimental)…');
    b.addEventListener('click', openSettings);       // the menu closes itself (document click)
    const t = el('button', { title: 'Chat with her – or ask for a prompt idea' }, 'Talk to Unstable-chan');
    t.addEventListener('click', openTalk);
    const c = el('button', { title: 'What happens behind her: triggers, decisions, safety checks, model calls, memory' }, 'Unstable-chan console');
    c.addEventListener('click', openConsole);
    prefs.after(b);
    b.after(t);
    t.after(c);
  }

  async function init() {
    for (let i = 0; i < 40 && !App.flags; i++) await new Promise(r => setTimeout(r, 250));
    if (!(App.flags || {}).mascot) return;       // only with "mascot": true in config.json
    try { M.cfg = await api('/api/mascot/config'); } catch (e) { return; }   // set but UnstableAI not restarted yet
    build(); addMenuItem();
    (App.queueDone || []).filter(q => q.status === 'done').forEach(q => M.seen.add(q));       // runs from before she was loaded don't count
    M.box.classList.toggle('mchide', !M.cfg.enabled);
    setInterval(tick, 1500);
    // the app has started: a joke to say hello (clean one run, dirty the next)
    if (M.cfg.enabled) setTimeout(async () => {
      try { const r = await api('/api/mascot/hello', {}); if (r.text) say(r.text, null, r.id); } catch (e) { /* her console has it */ }
    }, 6000);
    for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { M.lastActivity = Date.now(); }, { passive: true });
    watchPage();
  }

  // freeze detector for the page: long blocks of the page's main thread (it can't take keys then) go to her
  // console, summed up at most every 5 s, with what the browser blames when it knows
  function watchPage() {
    if (!('PerformanceObserver' in window)) return;
    let sum = 0, worst = 0, n = 0, who = '', t = null;
    const flush = () => {
      t = null; if (!n) return;
      plog('lag', `the page was frozen ${n}× (longest ${Math.round(worst)} ms, ${Math.round(sum)} ms in all)` + (who ? ' · ' + who : '') + (M.busy ? ' · she was busy' : ''));
      sum = worst = n = 0; who = '';
    };
    try {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (e.duration < 300) continue;
          n++; sum += e.duration;
          if (e.duration > worst) {
            worst = e.duration;
            const a = (e.attribution || [])[0];
            who = a ? [a.containerType, a.containerName || a.containerSrc || a.containerId].filter(Boolean).join(' ') : '';
          }
        }
        if (n && !t) t = setTimeout(flush, 5000);
      }).observe({ type: 'longtask', buffered: false });
    } catch (e) { /* not supported here */ }
  }
  if (document.readyState === 'complete') setTimeout(init, 1500); else addEventListener('load', () => setTimeout(init, 1500));
})();

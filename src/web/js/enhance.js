/* Upscale tab › AI upscaler (method "aiup") and Restoration tab › Repair tools (method "repair").
   Small fixed networks (Real-ESRGAN, DAT2, RealPLKSR, GFPGAN), Kandinsky ImageSR 2.0 and FLUX.2 Klein 4B, all run in
   ComfyUI (app/enhance.py). No prompt, no seed: the same settings always give the same picture. Settings are kept in the
   tab's upscale object: ai_... for the upscaler, rp_... for the repair tools. */
'use strict';
(function () {
  const U = () => App.upscale, E = (...a) => App.el(...a);
  const S = () => App.models.enhance || null;
  const base = n => (n || '').split(/[\\/]/).pop();
  App.enhanceDefaults = () => ({
    ai_model: 'general', ai_other: '', ai_kandinsky: '', ai_size: 'factor', ai_factor: 4, ai_mp: 16, ai_w: 0, ai_h: 0, ai_detail: 'auto',
    ai_denoise: 100, ai_decomp: 0, ai_sharpen: 0, ai_creativity: 4, ai_tile: 1024, ai_faces: false, ai_face_strength: 80,
    rp_dust: false, rp_color: false, rp_color_strength: 75, rp_decomp: 0, rp_denoise: 0, rp_sharpen: 0, rp_faces: false, rp_face_strength: 80, rp_klein: '',
  });
  function ensure(u) { const d = App.enhanceDefaults(); for (const k in d) if (u[k] == null) u[k] = d[k]; }
  App.isEnhance = m => m === 'aiup' || m === 'repair';
  const SIZES = { general: 0.005, dat2: 0.14, x4plus: 0.067, nomosweb: 0.03, anime: 0.003, text2hd: 0.03 };
  const size = gb => gb < 0.1 ? Math.max(1, Math.round(gb * 1000)) + ' MB' : gb < 1 ? Math.round(gb * 1000) + ' MB' : gb.toFixed(1) + ' GB';

  /* ---------- what is missing for the settings chosen, with what gets it ---------- */
  function needs(u) {
    const s = S(), list = [];
    if (!App.models.connected || !s) return list;
    const rep = u.method === 'repair', p = rep ? 'rp_' : 'ai_';
    const den = +u[p + 'denoise'], faces = !!u[p + 'faces'], klein = rep && (u.rp_dust || u.rp_color);
    const general = rep ? den > 0 : u.ai_model === 'general';
    if (!s.nodes && (faces || klein || (general && den < 100)))
      list.push({ text: 'This needs the current UnstableAI nodes in ComfyUI: Install / Update them, then restart ComfyUI.', open: 'packs' });
    if (general && !s.models.general) list.push({ text: 'Real-ESRGAN General v3 is not installed.', get: [['Download (10 MB)', ['ai.general', 'ai.wdn']]] });
    else if (general && den < 100 && !s.wdn) list.push({ text: 'Denoise below 100 % needs the second half of Real-ESRGAN General v3.', get: [['Download (5 MB)', ['ai.wdn']]] });
    if (!rep && u.ai_model === 'kandinsky') {
      if (!s.kand_nodes) list.push({ text: `Kandinsky ImageSR 2.0 needs ComfyUI 0.50.0 or newer${s.comfy_version ? `; yours is ${s.comfy_version}` : ''}. The Kandinsky 5 nodes of older versions are for video and can't run it. `
        + (s.updatable ? 'Model Manager › Workflows has the Update ComfyUI button.' : 'UnstableAI cannot update this ComfyUI (it is neither a git checkout nor the portable build): update it the way you installed it.'), open: s.updatable ? 'workflows' : null });
      const ae = s.ae ? [] : ['ai.ae'];
      if (!s.kandinsky.length) list.push({ text: 'Kandinsky ImageSR 2.0 is not installed. Choose one:', get: [['INT8, 3.7 GB (8 to 12 GB VRAM)', ['ai.kandinsky', ...ae]], ['Full BF16, 7.9 GB (16 GB VRAM)', [['ai.kandinsky', 1], ...ae]]] });
      else if (ae.length) list.push({ text: 'Kandinsky ImageSR needs the FLUX.1 VAE (ae.safetensors).', get: [['Download (0.3 GB)', ae]] });
    } else if (!rep && u.ai_model !== 'general' && u.ai_model !== 'other' && !s.models[u.ai_model]) {
      const m = s.list.find(x => x.id === u.ai_model);
      if (m) list.push({ text: `${m.label} is not installed.`, get: [[`Download (${size(SIZES[m.id])})`, [m.slot]]] });
    }
    if (+u[p + 'decomp'] > 0 && !s.dejpg) list.push({ text: 'Compression repair needs 1xDeJPG RealPLKSR.', get: [['Download (30 MB)', ['rp.dejpg']]] });
    if (faces && !s.faces) list.push({ text: 'Restore faces needs GFPGAN v1.4.', get: [['Download (0.35 GB)…', ['rp.faces']]] });
    if (klein) {
      const more = [...(s.klein_clip ? [] : ['klein.clip']), ...(s.klein_vae ? [] : ['klein.vae'])];
      if (!s.klein.length) list.push({ text: 'Dust and Colorize need FLUX.2 Klein 4B. Choose one:', get: [['fp8, 3.9 GB (8 to 12 GB VRAM)', ['rp.klein', ...more]], ['Full, 7.8 GB (16 GB VRAM)', [['rp.klein', 1], ...more]]] });
      else if (more.length) list.push({ text: `FLUX.2 Klein 4B also needs ${[s.klein_clip ? '' : 'its text encoder (Qwen3 4B, 8 GB)', s.klein_vae ? '' : 'the FLUX.2 VAE'].filter(Boolean).join(' and ')}.`, get: [['Download', more]] });
    }
    return list;
  }

  /* ---------- downloads started here ---------- */
  let dl = [], dlTimer = 0;
  const busy = () => dl.some(d => ['queued', 'running', 'cancelling'].includes(d.state));
  async function get(slots) {
    try { if (!await App.managerDownload(slots.map(x => Array.isArray(x) ? { slot: x[0], option: x[1] } : { slot: x, option: 0 }))) return; }
    catch (e) { App.toast(e.message); return; }
    follow();
  }
  async function follow() {
    clearTimeout(dlTimer);
    let r; try { r = await App.api('/api/manager/downloads'); } catch (e) { dlTimer = setTimeout(follow, 3000); return; }
    const was = busy();
    dl = r.downloads || [];
    showDownloads();
    if (busy()) dlTimer = setTimeout(follow, 1000);
    else if (was) { try { await App.api('/api/manager/rescan', {}); } catch (e) { /* offline */ } await App.loadModels(true); if (App.promptHelperRefresh) App.promptHelperRefresh(); }
  }
  function showDownloads() {
    for (const box of $$('.enhdl')) {
      box.textContent = '';
      for (const d of dl.filter(x => /^(ai|rp|klein|up|cap)\./.test(x.slot || '') && !['done', 'cancelled'].includes(x.state))) {
        const pct = d.size ? Math.min(100, d.done / d.size * 100) : 0;
        box.append(E('div', { class: 'enhdlrow' + (d.state === 'failed' ? ' warn' : '') }, E('span', {}, d.label.split(' – ').pop()),
          E('span', { class: 'muted' }, d.state === 'failed' ? 'failed: ' + d.error : d.state === 'queued' ? 'waiting' : `${pct.toFixed(0)} %`),
          E('div', { class: 'enhbar' }, E('i', { style: `width:${pct.toFixed(1)}%` }))));
      }
    }
  }
  App.downloadHere = get;                         // also for the Prompt helper: progress shows in every .enhdl box
  function renderNeeds(box, u) {
    box.textContent = '';
    const list = needs(u);
    box.hidden = !list.length;
    for (const n of list) {
      box.append(E('div', {}, n.text));
      const row = E('div', { class: 'btnrow' });
      for (const [label, slots] of n.get || []) { const b = E('button', { type: 'button', class: 'mini' }, label); b.addEventListener('click', () => get(slots)); row.append(b); }
      if (n.open) { const b = E('button', { type: 'button', class: 'mini' }, 'Open Model Manager'); b.addEventListener('click', () => App.openManager({ tab: n.open })); row.append(b); }
      box.append(row);
    }
  }

  /* ---------- the time, from earlier runs on this computer ---------- */
  const TK = 'uai.enhanceTimes';
  const times = () => { try { return JSON.parse(localStorage.getItem(TK) || '{}') || {}; } catch (e) { return {}; } };
  App.enhanceTiming = function (meta) {
    const t = meta && meta.timing;
    if (!t || !t.key || !(t.seconds > 0)) return;
    const all = times(); all[t.key] = { work: t.work, seconds: t.seconds };
    try { localStorage.setItem(TK, JSON.stringify(all)); } catch (e) { /* private mode */ }
  };
  const dur = s => s < 60 ? `${Math.max(1, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
  function timeText(p) {
    const t = times()[p.key], parts = [];
    if (p.tiles > 1) parts.push(`${p.tiles} tiles` + (p.tile ? ` of ${p.tile} px` : ''));
    if (t) parts.unshift(`about ${dur(t.seconds * p.work / t.work)}`), parts.push('from an earlier run on this computer');
    else parts.push('known after the first run');
    return 'Time: ' + parts.join(' · ');
  }

  /* ---------- real detail of the source (Auto) ---------- */
  const detail = { src: null, k: 1, busy: false };
  async function measure(u) {
    if (detail.src === u.source || !u.source) return;
    detail.src = u.source; detail.busy = true;
    try { const r = await App.api('/api/upscale/detail', { source: u.source }); if (detail.src === u.source) detail.k = r.detail || 1; } catch (e) { detail.k = 1; }
    detail.busy = false;
    App.enhancePlanSoon();
  }

  /* ---------- plan lines ---------- */
  let timer = 0;
  App.enhancePlanSoon = function () { clearTimeout(timer); timer = setTimeout(plan, 120); };
  const px = (w, h) => `${w} × ${h} px · ${(w * h / 1e6).toFixed(1)} MP`;
  async function plan() {
    const u = U(), m = App.mode();
    if (!u || !App.isEnhance(u.method) || (m !== 'upscale' && m !== 'restore')) return;
    const box = m === 'restore' ? $('#rpPlan') : $('#aiPlan');
    if (!u.source) { box.textContent = ''; return; }
    if (u.method === 'aiup' && u.ai_model !== 'kandinsky' && u.ai_detail === 'auto') measure(u);
    let p; try {
      const { results, sel, source, desc_saved, ...rest } = u, s = S() || {};
      if (u.method === 'aiup' && u.ai_model === 'kandinsky' && !(s.kandinsky || []).includes(u.ai_kandinsky)) rest.ai_kandinsky = (s.kandinsky || [])[0] || '';
      if (u.method === 'repair' && !(s.klein || []).includes(u.rp_klein)) rest.rp_klein = (s.klein || [])[0] || '';
      p = (await App.api('/api/upscale/plan', { w: u.src_w, h: u.src_h, upscale: rest, detail: detail.k })).plan;
    } catch (e) { box.textContent = ''; return; }
    if (!p || U() !== u) return;
    box.textContent = '';
    const line = (k, v, c) => box.append(E('div', {}, k + ': ', E('b', { class: c || '' }, v)));
    line('Original', px(u.src_w, u.src_h));
    if (u.method === 'aiup') {
      line('Output', px(p.final_w, p.final_h), 'fut');
      if (Math.max(p.final_w, p.final_h) > 16384) box.append(E('div', { class: 'warn' }, 'Too large: at most 16384 px per side.'));
      const n = (p.passes || p.runs || []).length;
      if (n > 1) box.append(E('div', {}, `${n} passes, one after another.`));
      if (p.detail > 1) box.append(E('div', {}, `The upscaler gets ${p.in_w} × ${p.in_h}: about all the real detail this picture holds.`));
    }
    box.append(E('div', {}, timeText(p)));
  }

  /* ---------- fields ---------- */
  const FIELDS = [
    ['#aiDenoise', 'ai_denoise', '%'], ['#aiDecomp', 'ai_decomp', '%'], ['#aiSharpen', 'ai_sharpen', '%'], ['#aiFaceStr', 'ai_face_strength', '%'],
    ['#aiCreat', 'ai_creativity', 'of8'], ['#rpColorStr', 'rp_color_strength', '%'], ['#rpDecomp', 'rp_decomp', '%'], ['#rpDenoise', 'rp_denoise', '%'],
    ['#rpSharpen', 'rp_sharpen', '%'], ['#rpFaceStr', 'rp_face_strength', '%'],
  ];
  const CHECKS = [['#aiFaces', 'ai_faces'], ['#rpDust', 'rp_dust'], ['#rpColor', 'rp_color'], ['#rpFaces', 'rp_faces']];
  const show = (v, f) => f === 'of8' ? `${v} of 8` : +v ? `${v}%` : 'off';
  function fields(u) {
    for (const [id, k, f] of FIELDS) { $(id).value = u[k]; $(id + 'O').textContent = show(u[k], f); }
    for (const [id, k] of CHECKS) $(id).checked = !!u[k];
  }
  function fileList(sel, files, value) {
    sel.textContent = '';
    for (const f of files) sel.append(E('option', { value: f }, base(f)));
    sel.value = files.includes(value) ? value : files[0] || '';
  }

  App.renderEnhance = function () {                     // Upscale tab
    const u = U(), s = S(); ensure(u); fields(u);
    const box = $('#aiModels'); box.textContent = '';
    const row = (id, label, note, has, gb) => {
      const r = E('input', { type: 'radio', name: 'aiModel', value: id }); r.checked = u.ai_model === id;
      r.addEventListener('change', () => { u.ai_model = id; App.saveStateSoon(); App.renderUpscale(); });
      box.append(E('label', { class: 'aimdl' + (u.ai_model === id ? ' on' : ''), title: note }, r, E('span', { class: 'ainame' }, E('b', {}, label), E('span', { class: 'muted' }, note)),
        E('span', { class: 'aist' + (has ? ' ok' : '') }, has ? '✓' : gb ? size(gb) : '')));
    };
    for (const m of (s || {}).list || []) row(m.id, m.label, m.note, !!s.models[m.id], SIZES[m.id]);
    if (s) {
      row('kandinsky', 'Kandinsky ImageSR 2.0', 'Draws new, sharp detail. Slow; 8 to 16 GB VRAM.', s.kandinsky.length > 0, 3.7);
      row('other', 'Other file', 'Any other upscale model in models/upscale_models.', s.others.length > 0, 0);
    } else box.append(E('div', { class: 'note' }, 'ComfyUI is not connected.'));
    const kand = u.ai_model === 'kandinsky';
    for (const e of $$('#upPanel [data-ai]')) e.classList.toggle('modehide', !e.dataset.ai.split(' ').includes(kand ? 'kandinsky' : u.ai_model === 'other' ? 'other' : u.ai_model === 'general' ? 'general' : 'small'));
    if (s) {
      fileList($('#aiKandFile'), s.kandinsky, u.ai_kandinsky); $('#aiKandWrap').classList.toggle('modehide', !kand || !s.kandinsky.length);
      const big = s.kandinsky.some(f => !/int8/i.test(f)), small = s.kandinsky.some(f => /int8/i.test(f));
      const other = kand && s.kandinsky.length && big !== small, b = $('#aiKandOther');
      b.hidden = !other; b.textContent = big ? 'Also get INT8 (3.7 GB, less memory)' : 'Also get full BF16 (7.9 GB)'; b.onclick = () => get([['ai.kandinsky', big ? 0 : 1]]);
      if (u.ai_model === 'other') { fileList($('#aiOther'), s.others, u.ai_other); u.ai_other = $('#aiOther').value; if (!s.others.length) $('#aiOther').append(E('option', { value: '' }, '— none —')); }
    }
    for (const b of $$('#aiFactors button')) b.classList.toggle('on', u.ai_size === 'factor' && +b.dataset.f === +u.ai_factor);
    $('#aiSize').value = u.ai_size;
    $('#aiFactors').classList.toggle('modehide', u.ai_size !== 'factor');
    $('#aiMpWrap').classList.toggle('modehide', u.ai_size !== 'mp'); $('#aiExact').classList.toggle('modehide', u.ai_size !== 'exact');
    if ($('#aiMp') !== document.activeElement) $('#aiMp').value = u.ai_mp;
    if (u.ai_size === 'exact') fit(u, 'w');
    $('#aiDetail').value = u.ai_detail; $('#aiTile').value = u.ai_tile;
    $('#aiFaceStrWrap').classList.toggle('modehide', !u.ai_faces);
    renderNeeds($('#aiNeeds'), u); showDownloads(); App.enhancePlanSoon();
  };
  /* width and height stay in the picture's proportions */
  function fit(u, from) {
    if (!u.src_w || !u.src_h) return;
    if (!u.ai_w || !u.ai_h) { u.ai_w = u.src_w * 2; from = 'w'; }
    if (from === 'w') u.ai_h = Math.max(1, Math.round(u.ai_w * u.src_h / u.src_w)); else u.ai_w = Math.max(1, Math.round(u.ai_h * u.src_w / u.src_h));
    for (const [id, k] of [['#aiW', 'ai_w'], ['#aiH', 'ai_h']]) if ($(id) !== document.activeElement) $(id).value = u[k];
  }

  App.renderRepair = function () {                      // Restoration tab
    const u = U(), s = S(); ensure(u); fields(u);
    $('#rpColorStrWrap').classList.toggle('modehide', !u.rp_color); $('#rpFaceStrWrap').classList.toggle('modehide', !u.rp_faces);
    const klein = (s || {}).klein || [], on = (u.rp_dust || u.rp_color) && klein.length;
    $('#rpKleinWrap').classList.toggle('modehide', !on); fileList($('#rpKlein'), klein, u.rp_klein);
    $('#rpKleinNote').textContent = on && /base/i.test(base($('#rpKlein').value)) ? 'This is the base model: 20 steps instead of 2, about 20 times slower. The distilled Klein 4B is in the Model Manager under Repair tools.' : '';
    renderNeeds($('#rpNeeds'), u); showDownloads(); App.enhancePlanSoon();
  };

  App.initEnhance = function () {
    const again = () => App.mode() === 'restore' ? App.renderRepair() : App.renderEnhance();
    for (const [id, k, f] of FIELDS) {
      $(id).addEventListener('input', e => { U()[k] = +e.target.value; $(id + 'O').textContent = show(+e.target.value, f); App.enhancePlanSoon(); App.saveStateSoon(); });
      $(id).addEventListener('change', again);
      $(id).addEventListener('dblclick', () => { U()[k] = App.enhanceDefaults()[k]; again(); App.saveStateSoon(); });
    }
    for (const [id, k] of CHECKS) $(id).addEventListener('change', e => { U()[k] = e.target.checked; again(); App.saveStateSoon(); });
    for (const [id, k] of [['#aiOther', 'ai_other'], ['#aiKandFile', 'ai_kandinsky'], ['#aiDetail', 'ai_detail'], ['#aiTile', 'ai_tile'], ['#aiSize', 'ai_size'], ['#rpKlein', 'rp_klein']])
      $(id).addEventListener('change', e => { U()[k] = e.target.value; again(); App.saveStateSoon(); });
    for (const b of $$('#aiFactors button')) b.addEventListener('click', () => { U().ai_factor = +b.dataset.f; again(); App.saveStateSoon(); });
    $('#aiMp').addEventListener('input', e => { const v = +e.target.value; if (v > 0) { U().ai_mp = App.clamp(v, 0.1, 256); App.enhancePlanSoon(); App.saveStateSoon(); } });
    for (const [id, k, from] of [['#aiW', 'ai_w', 'w'], ['#aiH', 'ai_h', 'h']])
      $(id).addEventListener('input', e => { const v = Math.round(+e.target.value); if (v > 0) { U()[k] = Math.min(v, 16384); fit(U(), from); App.enhancePlanSoon(); App.saveStateSoon(); } });
    $('#rsTool').addEventListener('change', e => { U().method = e.target.value; App.renderUpscale(); App.saveStateSoon(); });
  };
})();

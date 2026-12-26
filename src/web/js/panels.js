/* Left panel: model family, checkpoints, LoRA slots, prompts, sampling, bounding box. Right: references. */
'use strict';
(function () {
  const S = () => App.settings;
  const INT_OUT = new Set(['mask_blur', 'outpaint_blend']);

  /* ---------- denoise: slider in 0.05 steps, any value can be typed ---------- */
  function showDenoise(skip) {
    const v = +S().denoise;
    if (skip !== 'range') $('#denoiseRange').value = v;
    if (skip !== 'num') $('#denoiseNum').value = +v.toFixed(3);
  }
  function initDenoise() {
    $('#denoiseRange').addEventListener('input', e => { S().denoise = Math.round(+e.target.value * 20) / 20; showDenoise('range'); mossNote(); App.saveStateSoon(); });
    const num = $('#denoiseNum');
    num.addEventListener('input', () => {
      const v = parseFloat(num.value);
      if (!isNaN(v)) { S().denoise = App.clamp(v, 0, 1); showDenoise('num'); mossNote(); App.saveStateSoon(); }
    });
    num.addEventListener('change', () => showDenoise());
    showDenoise();
  }
  const FAM_KEYS = ['model', 'clip', 'clip_type', 'vae', 'steps', 'cfg', 'sampler', 'scheduler', 'clip_skip', 'rescale_cfg', 'shift', 'ipa_model', 'ipa_clip'];

  function fillSelect(sel, items, value, extra) {
    sel.textContent = '';
    for (const e of extra || []) sel.append(App.el('option', { value: e.value }, e.text));
    for (const it of items) sel.append(App.el('option', { value: it }, it));
    if (value && !Array.from(sel.options).some(o => o.value === value)) sel.append(App.el('option', { value }, value + ' (missing)'));
    sel.value = value || '';
    if (sel.selectedIndex < 0 && sel.options.length) sel.selectedIndex = 0;
  }

  /* generic two-way binding for [data-s] controls */
  App.refreshSettingsUI = function () {
    for (const elm of $$('[data-s]')) {
      const k = elm.dataset.s, v = S()[k];
      if (elm.type === 'checkbox') elm.checked = !!v;
      else if (elm.tagName !== 'SELECT' || Array.from(elm.options).some(o => o.value === String(v))) elm.value = v == null ? '' : v;
      else if (k === 'scale_mode') { S()[k] = 'none'; elm.value = 'none'; }     // e.g. "auto" from an old preset
    }
    for (const o of $$('[data-o]')) o.textContent = (+S()[o.dataset.o]).toFixed(INT_OUT.has(o.dataset.o) ? 0 : o.dataset.o === 'degrid_limit' ? 3 : 2);
    if ($('#genScale')) { syncGenToModel(); showGen(); }
    if ($('#denoiseRange')) showDenoise();
    updateVisibility();
  };
  function bindSettings() {
    for (const elm of $$('[data-s]')) {
      const handler = () => {
        const k = elm.dataset.s;
        let v = elm.type === 'checkbox' ? elm.checked
          : elm.dataset.auto !== undefined && elm.value.trim() === '' ? ''          // blank = automatic
          : (elm.type === 'number' || elm.type === 'range') ? +elm.value : elm.value;
        if (k === 'family') { switchFamily(v); return; }
        S()[k] = v;
        if (['model', 'clip', 'clip_type', 'vae'].includes(k)) { App.renderPresets(); updateVisibility(); }
        for (const o of $$(`[data-o="${k}"]`)) o.textContent = (+v).toFixed(INT_OUT.has(k) ? 0 : k === 'degrid_limit' ? 3 : 2);
        if (k === 'snap') App.setBBox(App.bbox.x, App.bbox.y, App.bbox.w, App.bbox.h);
        if (k === 'scale_mode' && v === 'manual') { if (S().gen_lock) genFromScale(); showGen(); }
        if (k.startsWith('anima_ref') || k.startsWith('krea2_ref') || k.startsWith('moss_ref') || k.startsWith('moss_edit') || k.startsWith('h3_')) App.renderRefs();
        updateVisibility(); App.saveStateSoon();
      };
      elm.addEventListener(elm.tagName === 'SELECT' || elm.type === 'checkbox' ? 'change' : 'input', handler);
    }
  }

  /* Parameter count read from a file name: "qwen3vl_8b_bf16" -> 8, "qwen_3_06b" -> 0.6 (same rule as
     the server's check, which blocks generation; this only warns early). */
  function sizeToken(name) {
    const base = String(name || '').toLowerCase().split(/[\\/]/).pop();
    const m = base.match(/(?:^|[_\-.\s])(\d+(?:\.\d+)?)b(?=$|[_\-.\s])/);
    if (!m) return null;
    const t = m[1];
    return t.length > 1 && t[0] === '0' && !t.includes('.') ? parseFloat('0.' + t.slice(1)) : parseFloat(t);
  }
  App.encoderMismatch = function () {
    const f = App.fam(), s = S();
    if (f.loader !== 'unet' || !s.clip) return '';
    let need = f.encoder_size;
    if (f.encoder_size_by_model) { const ms = sizeToken(s.model); need = ms == null ? null : f.encoder_size_by_model[String(ms)]; }
    const have = sizeToken(s.clip);
    if (!need || have == null || need.some(n => Math.abs(n - have) < 1e-6)) return '';
    return `Text encoder "${s.clip}" looks like a ${have}B model, but ${f.label} needs the ${need.map(n => n + 'B').join(' or ')} one – generation would fail. Pick the matching file.`;
  };
  App.initHeadSwap = function () {
    $('#hsOn').addEventListener('change', e => { S().headswap = e.target.checked; App.renderRefs(); App.saveStateSoon(); });
    $('#autoRefOn').addEventListener('change', e => { S().qwen_autoref = e.target.checked; App.renderRefs(); App.saveStateSoon(); });
    $('#hsFast').addEventListener('change', () => { S()._hsFastPicked = true; });
    $('#hsLora').addEventListener('change', () => { S()._hsLoraPicked = true; });
  };
  function updateVisibility() {
    const f = App.fam(), unet = f.loader === 'unet', feats = f.features || {};
    $$('.unetOnly').forEach(e => { e.style.display = unet ? '' : 'none'; });
    $('#lblModel').textContent = unet ? 'Diffusion model' : 'Checkpoint';
    $('#manualSize').style.display = S().scale_mode === 'manual' ? '' : 'none';
    $('#clipSkipWrap').style.display = feats.clip_skip ? '' : 'none';
    $('#rescaleWrap').style.display = f.vpred ? '' : 'none';
    // regional prompts: which method the next run uses
    const rn = $('#regionMethodNote');
    if (rn) {
      const sdxlType = ['sdxl', 'illustrious', 'sdxl_vpred', 'sd15'].includes(S().family);
      const ditFam = S().family === 'moss', ditHas = !!(App.models.region_attention_dit || {})[S().family];
      const att = S().region_method !== 'mask' && ((sdxlType && App.models.region_attention) || (ditFam && ditHas));
      rn.textContent = att && ditFam ? 'Regional attention (one prediction; where regions overlap, both prompts apply).'
        : att ? 'Attention masking (one prediction, seamless region edges).'
        : sdxlType && S().region_method !== 'mask' && App.models.connected ? 'Mask blending – install comfyui-tooling-nodes (File › Model Manager › Node packs) for attention masking.'
        : ditFam && S().region_method !== 'mask' && App.models.connected ? 'Mask blending – install "UnstableAI nodes" (File › Model Manager › Node packs) for regional attention.'
        : 'Mask blending: the main prompt covers what no region claims; regions blend at their edges.';
      const fe = $('[data-s=region_feather]'); if (fe) fe.closest('label').style.display = att ? 'none' : '';
    }
    $('#shiftWrap').style.display = f.has_shift ? '' : 'none';
    $('#softWrap').style.display = App.models.connected && !App.models.soft_inpaint ? 'none' : '';
    // VAE DeGrid: only for the families whose VAE leaves the grid
    const dgFam = (App.models.degrid_families || ['anima', 'krea2', 'moss', 'qwen21', 'qwen']).includes(S().family);
    $('#degridWrap').style.display = dgFam ? '' : 'none';
    if (dgFam) {
      const manual = S().degrid_mode === 'manual';
      $('#degridLimitWrap').style.display = manual ? '' : 'none';
      $('#degridNote').textContent = App.models.connected && !App.models.degrid
        ? 'ComfyUI-DeGrid is not installed – File › Model Manager › Node packs › ComfyUI-DeGrid (then restart ComfyUI).'
        : S().degrid === false ? 'Off: pictures keep the grid the VAE may leave.'
        : manual ? 'Manual: every picture gets at most the Limit above.' : 'Auto: each picture is measured; pictures without a grid pass through untouched.';
    }
    const [gw, gh] = App.genSize();
    const b = App.bbox;
    const natA = Math.pow(f.native || 1024, 2), over = gw * gh / natA;
    let up = '';
    if (f.min_mp && gw * gh < f.min_mp * 1e6 * 0.97) {
      const k = Math.sqrt(f.min_mp * 1e6 / (gw * gh)), m = f.multiple || 32, r = v => Math.max(m, Math.round(v / m) * m);
      up = ` ${f.label} works at 4 MP and up: it generates at ${r(gw * k)} × ${r(gh * k)} and the result is scaled to fit.`;
    }
    $('#genSizeNote').textContent = ((gw === b.w && gh === b.h)
      ? `Generates at ${gw} × ${gh}.`
      : `Generates at ${gw} × ${gh}, then the result is scaled back into the ${b.w} × ${b.h} box.`)
      + up + (over > 2.5 ? ` ⚠ ${(gw * gh / 1e6).toFixed(1)} MP = ${over.toFixed(1)}× the model's native area: much slower and needs far more VRAM.` : '');
    $('#genSizeNote').classList.toggle('warnnote', over > 2.5);
    const notes = (f.notes || []).slice();
    const encBad = App.encoderMismatch();
    if (encBad) notes.unshift(encBad);
    $('#selClip').classList.toggle('bad', !!encBad);
    const n = $('#famNotes'); n.hidden = !notes.length; n.textContent = notes.join(' ');
    const mode = feats.reference, M = App.models;
    const refText = mode === 'ipadapter'
      ? (M.connected && !M.ipadapter ? 'SDXL references need the ComfyUI_IPAdapter_plus node pack, which this ComfyUI does not have.'
        : 'IP-Adapter: pick the model for your checkpoint (e.g. an Illustrious / NoobAI one for Illustrious) or a preset, and how the reference should influence the result.' + (M.connected && !M.ipadapter_modes ? ' (Influence modes need the IPAdapterAdvanced node.)' : ''))
      : mode === 'reference_latent' || mode === 'qwen_encode' ? ''
      : mode === 'h3_encode' ? `References are read with the prompt as <Picture N>; ${f.label} takes up to ${f.h3 === 'fast' ? 9 : 16} pictures, the box picture included.`
      : mode === 'anima_ref' ? (S().anima_ref_use === 'restyle'
        ? (M.connected && !M.anima_restyle ? 'Restyling needs the Anima Single-LoRA Style Transfer node pack, which this ComfyUI does not have.'
          : 'Restyle: the raster image in the box is redrawn in the style of the first enabled reference. No prompt is used; the node works at 1024 × 1024 and the result is fitted back into the box. Paint an inpaint layer to restyle only part of it.')
        : (M.connected && !M.anima_ref ? 'Anima references need the SnapRef or ComfyUI-Anima-Ref-Adapter node pack (File › Model Manager › Node packs).'
          : 'Pictures go in the slots below. The menu under each one says what it gives (Character, Character & Style or Style); its Strength is how much it counts (1 = as trained).'))
      : mode === 'snapref_moss' && mossMod() !== 'snapref' ? ''
      : mode === 'snapref_moss' ? (M.connected && !M.snapref_moss ? 'MOSS-Image references need the SnapRef Moss node pack (File › Model Manager › Node packs › SnapRef Moss) and its adapter (Model Manager › MOSS-Image › SnapRef Moss v4).'
        : M.connected && !(M.snapref_moss_files || []).length ? 'SnapRef Moss needs its adapter file, which this ComfyUI does not have: File › Model Manager › MOSS-Image › SnapRef Moss v4.'
        : 'Pictures go in the slots below (up to eight). The menu under each one says what it gives (Character, Character & Style or Style); its Weight is how much it counts.')
      : mode === 'krea2_edit' ? (M.connected && !M.krea2edit ? 'Krea 2 references need the ComfyUI-Krea2Edit node pack (File › Model Manager › Node packs) and the Identity / General Edit V2 LoRAs (Model Manager › Krea 2).'
        : 'The person\'s photo goes in the first slot (a second slot: a second person). Turbo, 8 steps, CFG 1 work for most uses.')
      : `${f.label} has no reference-image input; slots are ignored.`;
    // warnings (a node pack missing, slots ignored) stay in sight; the rest goes under the Hints rollout
    const isWarn = !!refText && (!mode || /\bneeds?\b[^.]*(node pack|ComfyUI_|which this ComfyUI)/i.test(refText) || /does not have/.test(refText));
    $('#refWarn').textContent = isWarn ? refText : '';
    $('#refWarn').hidden = !isWarn;
    $('#refNote').textContent = isWarn ? '' : refText;
    $('#refNote').hidden = isWarn || !refText;
    document.body.dataset.refmode = mode || '';
    $('#animaRefBox').style.display = mode === 'anima_ref' ? '' : 'none';
    $('#k2RefBox').style.display = mode === 'krea2_edit' ? '' : 'none';
    $('#mossMods').style.display = mode === 'snapref_moss' ? '' : 'none';
    $('#mossRefBox').style.display = mode === 'snapref_moss' && mossMod() === 'snapref' ? '' : 'none';
    $('#mossEditBox').style.display = mode === 'snapref_moss' && mossMod() === 'edit' ? '' : 'none';
    $('#h3Box').style.display = mode === 'h3_encode' ? '' : 'none';
    $('#h3RefBox').style.display = mode === 'h3_encode' ? '' : 'none';
    $('#h3BoxNote').textContent = S().h3_box === false ? 'Off: the first reference is <Picture 1>; the box is only where the result goes.' : '';
    $('#h3BoxNote').hidden = S().h3_box !== false;
    $('#h3PeOpts').hidden = S().h3_pe === false;
    $('#h3Box [data-s="h3_pe_tokens"]').placeholder = f.h3 === 'fast' ? '1536' : '8196';
    if (mode === 'h3_encode') {
      const pe = (M.h3_pe || {})[f.h3], lora = M.h3_lora;
      $('#h3PeNote').textContent = !M.connected ? ''
        : f.h3 === 'fast' && !lora && !/p-?h3-?image/i.test(S().model || '') ? 'The MiniMax H3 fl2va model needs the p-h3-image LoRA (File › Model Manager › MiniMax H3 (fast)) – or pick the one-file p-h3-image model, which has it built in.'
        : S().h3_pe === false ? 'Off: no tokens are generated – the prompt goes to the model as written.'
        : pe ? `Uses ${pe.split(/[\\/]/).pop()}.` : (f.h3 === 'fast' ? 'No prompt upsampler found (Model Manager › MiniMax H3 (fast)): the prompt is used as written.'
          : 'No Qwen3.5 9B found (Model Manager › MiniMax H3 › Prompt enhancer): the prompt is used as written.');
    }
    if (mode === 'snapref_moss') { syncMossSliders(); mossNote(); }
    if (mode === 'krea2_edit') syncK2Boost();
    if (mode === 'krea2_edit') {
      const use = App.mode() === 'canvas' ? S().krea2_ref_use : 'identity';
      $('#k2Tip').textContent = {
        identity: 'Prompt the new picture and say how much of the person shows ("full body, sitting cross-legged on a log") – vague wording copies the photo\'s head-and-shoulders crop. Describe the outfit concretely and say what to remove ("only a white tank top, remove her coat"), and where light lands ("a magenta sign paints the left half of her face pink").',
        scene: 'The box picture is the scene, the first reference the person. Say where the person is and what they do; Denoise 1 lets the model redraw the scene around them, lower keeps more of it. Paint an inpaint mask to limit the change.',
        edit: 'Write an instruction: "remove the lamp", "recolor the car to matte black", "change the background to a beach at sunset". For removals use Krea 2 Raw at CFG 3, about 20 steps – the Raw fp8 file (Model Manager › Krea 2) is as large as Turbo fp8, so it fits the same VRAM; each step runs twice. With Turbo, paint an inpaint mask over the object so only that area is redrawn. A reference, if any, is the second picture (an object, an outfit).',
      }[use] || '';
    }
    syncCalm(); updateHints();
    if (App.renderPboxes) App.renderPboxes();
    $('#astPaths').style.display = S().anima_ref_use === 'restyle' ? '' : 'none';
    if (mode === 'anima_ref') renderAnimaRef();
  }

  /* ---------- SnapRef Moss: Strength / Fidelity sliders (0.05 steps), the trained settings ---------- */
  function syncMossSliders() {
    for (const box of $$('#mossRefBox .mossslider, #mossEditBox .mossslider')) {
      const k = box.dataset.k, def = +box.dataset.def;
      if (!box._r) {
        const label = box.textContent.trim(); box.textContent = '';
        box._r = App.el('input', { type: 'range', min: box.dataset.min, max: box.dataset.max, step: 0.05 });
        box._val = App.el('span', { class: 'arval' });
        box._reset = App.el('button', { type: 'button', class: 'mini', title: `Back to ${def} (as trained)` }, '↺');
        box.append(App.el('span', { class: 'arlab' }, label, box._val, box._reset), box._r);
        box._r.addEventListener('input', () => { S()[k] = +box._r.value; App.saveStateSoon(); syncMossSliders(); });
        box._reset.addEventListener('click', () => { S()[k] = def; App.saveStateSoon(); syncMossSliders(); });
      }
      const v = S()[k] === '' || S()[k] == null || isNaN(+S()[k]) ? def : +S()[k];
      if (document.activeElement !== box._r) box._r.value = v;
      box._val.textContent = v.toFixed(2) + (v === def ? ' · as trained' : '');
      box._reset.disabled = v === def;
    }
  }
  /* MOSS-Image has two reference modules, each with its own pictures: SnapRef (characters / a style) and MOSS Edit (the
     edit LoRA: change the picture by instruction). SnapRef refuses to run beside edit references: one at a time. */
  const isMoss = () => ((App.fam() && App.fam().features) || {}).reference === 'snapref_moss';
  const mossMod = () => { const m = S().moss_ref_on; return m == null ? 'snapref' : m === 'edit' || m === 'snapref' ? m : ''; };
  const modOf = r => r.mod === 'edit' ? 'edit' : 'snapref';
  App.shownRefs = () => !isMoss() ? (App.refs || []) : (App.refs || []).filter(r => modOf(r) === mossMod());
  function setMossMod(m) { S().moss_ref_on = m; updateVisibility(); App.renderRefs(); App.saveStateSoon(); }
  for (const [id, m] of [['#modSnapOn', 'snapref'], ['#modEditOn', 'edit']]) $(id).addEventListener('change', e => setMossMod(e.target.checked ? m : ''));
  const mossEditBoxOn = () => App.mode() === 'canvas' && S().moss_edit_box !== false;
  function renderMossMods() {
    const m = mossMod();
    $('#modSnapOn').checked = m === 'snapref'; $('#modEditOn').checked = m === 'edit';
    for (const [id, k] of [['#modSnap', 'snapref'], ['#modEdit', 'edit']]) {
      const list = App.refs.filter(r => modOf(r) === k), on = list.filter(r => r.enabled).length;
      $(id).classList.toggle('on', m === k);
      $(id + ' .modcount').textContent = list.length ? `(${on === list.length ? on : on + '/' + list.length})` : '';
    }
  }
  function renderMossEdit() {
    const M = App.models, s = S(), loras = M.moss_edit_loras || [];
    fillSelect($('#mossEditLora'), M.loras || [], s.moss_edit_lora || '', [{ value: '', text: loras.length ? `Auto (${loras[0].split(/[\\/]/).pop()})` : 'Auto' }]);
    fillSelect($('#mossEditFormat'), M.moss_edit_formats && M.moss_edit_formats.length ? M.moss_edit_formats : ['Moss-Image-Edit'], s.moss_edit_format || 'Moss-Image-Edit', []);
    mossNote();
  }
  function mossNote() {        // what stands in the way of a good edit
    if (!isMoss() || mossMod() !== 'edit') return;
    const M = App.models, s = S(), loras = M.moss_edit_loras || [], w = [];
    if (M.connected && !M.moss_edit) w.push('MOSS Edit needs ComfyUI 0.43 or newer: update ComfyUI.');
    if (M.connected && !loras.length && !s.moss_edit_lora) w.push('MOSS Edit needs its LoRA: File › Model Manager › MOSS-Image › Image Edit LoRA.');
    const canvas = App.mode() === 'canvas', box = mossEditBoxOn();
    if (!box && !App.shownRefs().some(r => r.enabled)) w.push('Add the picture to edit.');
    if ((+s.cfg || 0) < 3) w.push('Edits are weak at a low CFG: 4 is recommended.');
    if (canvas && +s.denoise < 0.999) w.push('Set Denoise to 1 for edits.');
    $('#mossEditWarn').textContent = w.join(' '); $('#mossEditWarn').hidden = !w.length;
  }
  $('#mossEditTuned').addEventListener('click', () => {
    const s = S();
    Object.assign(s, { steps: 30, cfg: 4, sampler: 'euler', scheduler: 'normal', moss_edit_strength: 1, moss_edit_slg: true });
    if (App.mode() === 'canvas') s.denoise = 1;
    App.saveStateSoon(); App.refreshSettingsUI(); App.renderRefs();
    App.toast('Steps 30 · CFG 4 · euler / normal · Denoise 1 – as the edit LoRA is meant to run.', 3500);
  });

  /* what each MOSS picture gives, and which ones a run reads (the same rules as moss_snapref in app/workflows.py) */
  const mossV4File = () => (App.models.snapref_moss_files || []).some(f => /v([4-9]|\d\d)[^/\\]*$/i.test(f));
  const mossV4 = () => !App.models.connected || (!!App.models.snapref_moss_v4 && mossV4File());
  const mossRole = r => { if (!AR_ROLES.some(x => x[0] === r.keep)) r.keep = S().moss_ref_keep || 'char'; return r.keep; };
  function mossSent() {
    let on = App.shownRefs().filter(r => r.enabled && +r.weight > 0);
    if (!mossV4()) return new Set(on.filter(r => mossRole(r) !== 'style').slice(0, 4));
    if (S().moss_ref_multi === 'separate') {
      const four = on.filter(r => mossRole(r) !== 'style').slice(0, 4);
      on = on.filter(r => mossRole(r) === 'style' || four.includes(r));
    }
    return new Set(on.slice(0, 8));
  }
  function renderMossRef() {
    const M = App.models, sent = [...mossSent()], kinds = sent.map(mossRole), v4 = mossV4();
    const all = App.shownRefs().filter(r => r.enabled).map(mossRole), nChar = kinds.filter(k => k !== 'style').length;
    // the two extra strengths work when a character and a style are read together
    const both = kinds.some(k => k !== 'style') && kinds.some(k => k !== 'char');
    $('#mossCharW').hidden = $('#mossStyleW').hidden = !(v4 && both);
    $('#mossMulti').hidden = !v4;
    const w = [];
    if (M.connected && M.snapref_moss && !M.snapref_moss_v4) w.push('Your SnapRef Moss node pack is an older version: File › Model Manager › Node packs › SnapRef Moss › Update, then restart ComfyUI.');
    if (M.connected && (M.snapref_moss_files || []).length && !mossV4File()) w.push('Character & Style, Style and separate characters need the v4 file: Model Manager › MOSS-Image › SnapRef Moss v4.');
    if (!v4 && w.length) w.push(all.includes('style') ? 'Until then every picture is read as one character and style pictures are not used.' : 'Until then every picture is read as one character.');
    const sep = S().moss_ref_multi === 'separate';
    if (v4 && sep && nChar === 1) w.push('Separate characters: add one picture for each person (two to four).');
    $('#mossWarn').textContent = w.join(' '); $('#mossWarn').hidden = !w.length;
    const styleOnly = all.length && all.every(k => k === 'style');
    $('#mossPrompt').textContent = styleOnly ? 'Prompt the characters and the scene (who, hair, outfit, pose, place): the pictures only bring the style.'
      : v4 && sep && nChar > 1 ? 'Prompt the number of people first (two girls …), then give each one a place, an action or a feature that tells them apart.'
      : 'Prompt only the scene: pose, place, light, camera. Do not describe the character.';
  }
  $('#mossTrained') && $('#mossTrained').addEventListener('click', () => {
    const s = S();
    Object.assign(s, { steps: 28, cfg: 4, sampler: 'euler', scheduler: 'simple' });
    if (App.mode() !== 'canvas') { s.width = 1024; s.height = 1024; }
    App.saveStateSoon(); App.refreshSettingsUI();
    App.toast('Steps 28 · CFG 4 · euler / simple – as SnapRef Moss was evaluated on MOSS-Image Base.', 3500);
  });

  /* ---------- Krea 2 reference strength: a slider (0.05 steps); empty setting = auto, by use ---------- */
  const K2_AUTO = { identity: 2, scene: 2.5, edit: 4 };
  function syncK2Boost() {
    const box = $('#k2Boost');
    if (!box._r) {
      const label = box.textContent.trim(); box.textContent = '';
      box._r = App.el('input', { type: 'range', min: 0, max: 8, step: 0.05 });
      box._val = App.el('span', { class: 'arval' });
      box._reset = App.el('button', { type: 'button', class: 'mini', title: 'Back to auto' }, '↺');
      box.append(App.el('span', { class: 'arlab' }, label, box._val, box._reset), box._r);
      box._r.addEventListener('input', () => { S().krea2_ref_boost = +box._r.value; App.saveStateSoon(); syncK2Boost(); });
      box._reset.addEventListener('click', () => { S().krea2_ref_boost = ''; App.saveStateSoon(); syncK2Boost(); });
    }
    const s = S(), set = !(s.krea2_ref_boost === '' || s.krea2_ref_boost == null || isNaN(+s.krea2_ref_boost));
    const use = App.mode() === 'canvas' ? s.krea2_ref_use : 'identity';
    const v = set ? +s.krea2_ref_boost : (K2_AUTO[use] || 2);
    if (document.activeElement !== box._r) box._r.value = v;
    box._val.textContent = v.toFixed(2) + (set ? '' : ' · auto');
    box._reset.disabled = !set;
  }

  /* ---------- Anima reference options (Anima Ref Adapter v2 / SnapRef) ---------- */
  const LIKE_TIP = {
    loose: 'Loose: the character stays recognisable, the prompt is followed freely (outfits and details may change).',
    balanced: 'Balanced: most details kept, more room for the prompt.',
    close: 'Close: the adapters\' trained setting – hair, eyes, outfit and drawing style as in the reference.',
    exact: 'Very close: an extra push toward the reference every step (slower); lower it if colours get too strong.',
  };
  function animaEngine() {
    const s = S(), M = App.models, files = M.snapref_files || [];
    if (s.anima_ref_engine === 'adapter' || !files.length) return 'adapter';
    return 'snapref';
  }
  /* what each picture gives: r.keep = char (Character) / cs (Character & Style) / style (Style). A picture without a choice (new,
     or from an older project) takes the last one picked, which older versions kept as one setting for all. */
  const AR_ROLES = [['char', 'Character', 'Only the character; the style comes from a style picture, your prompt, model and LoRAs (SnapRef)'],
    ['cs', 'Character & Style', 'The character and how the picture is drawn'],
    ['style', 'Style', 'Only the style: line weight, colour palette, lighting and shading; none of its character (SnapRef)']];
  const arRole = r => { if (!AR_ROLES.some(x => x[0] === r.keep)) r.keep = S().anima_ref_keep || 'cs'; return r.keep; };
  const hasStyleFile = () => (App.models.snapref_files || []).some(f => /v2s|v[3-9]/i.test(f));
  function arRoles() {
    const on = App.refs.filter(r => r.enabled).map(arRole), kinds = new Set(on);
    return { on, mixed: kinds.size > 1, styleOnly: kinds.size === 1 && kinds.has('style'), hasStyle: kinds.has('style') };
  }
  // v3: SnapRef reads one picture of each character itself; older ones get the two pictures side by side
  const twoNative = () => animaEngine() === 'snapref' && !!App.models.snapref_two;
  // SnapRef's Mix is what a run with different roles uses - when this ComfyUI has it
  const usesMix = R => R.mixed && animaEngine() === 'snapref' && !!App.models.snapref_mix && (!R.hasStyle || hasStyleFile());
  // the pictures a run really reads (the same rules as app/generate.py and anima_reference in app/workflows.py)
  function animaSent() {
    const on = App.refs.filter(r => r.enabled), R = arRoles(), snap = animaEngine() === 'snapref';
    if (S().anima_ref_use === 'restyle') return new Set(on.slice(0, 1));
    const chars = on.filter(r => arRole(r) !== 'style'), styles = on.filter(r => arRole(r) === 'style');
    const mixOk = usesMix(R);
    if (S().anima_ref_multi === 'two' && chars.length >= 2) return new Set(chars.slice(0, 2).concat(mixOk ? styles.slice(0, 7) : []));
    if (R.mixed) return new Set(mixOk ? on.slice(0, 8) : chars.slice(0, snap ? 3 : 1));
    return new Set(on.slice(0, snap ? 3 : 1));
  }
  function renderAnimaRef() {
    const s = S(), M = App.models;
    const box = $('#arOpts');
    box.style.display = s.anima_ref_use === 'restyle' ? 'none' : '';
    if (s.anima_ref_use === 'restyle') return;
    const snapOk = !!(M.snapref || (M.snapref_files || []).length);
    const engine = animaEngine();
    const enabled = App.refs.filter(r => r.enabled).length;
    const roles = arRoles(), styleOnly = roles.styleOnly, mixed = usesMix(roles);
    const nChar = roles.on.filter(k => k !== 'style').length;
    // options that only SnapRef has
    for (const e of $$('#arOpts [data-snap]')) e.classList.toggle('dim', engine !== 'snapref');
    if (styleOnly || mixed) $('#arOpts [data-s="anima_ref_caption"]').closest('label').classList.add('dim');
    const notes = [LIKE_TIP[s.anima_ref_likeness || 'close']];
    if (engine === 'snapref') notes.push(`Engine: SnapRef${M.snapref_files && M.snapref_files[0] ? ' (' + M.snapref_files[0] + ')' : ''}` +
      (nChar > 1 && s.anima_ref_multi !== 'two' ? ` – your ${Math.min(nChar, mixed ? 8 : 3)} character pictures are used as views of one character.` : '.'));
    else {
      notes.push('Engine: Anima Ref Adapter v2' + (M.connected && !snapOk ? ' – for "Character" and several pictures of one character, install SnapRef (File › Model Manager › Node packs).' : '.'));
      if (enabled > 1 && s.anima_ref_multi !== 'two') notes.push('It takes one picture: the first enabled one is used.');
      if (roles.on.includes('char')) notes.push('"Character" without the style needs SnapRef; this engine keeps the drawing style too.');
    }
    if (s.anima_ref_multi === 'two' && twoNative()) notes.push(styleOnly ? 'Two characters does nothing with Style pictures only.' : 'Two characters: one picture of each, two at most (Style pictures may be added). Prompt 2girls, 2boys or 1girl, 1boy and the scene; outfits can swap between the two, so try a few seeds. Which one stands left can not be set.');
    else if (s.anima_ref_multi === 'two') notes.push('Two characters works better with SnapRef v3 (File › Model Manager › Anima). With this version the 1st enabled character picture is the left one, the 2nd the right one. Prompt 2girls (or 1boy, 1girl), say who is where, and use a landscape size.');
    // Style only: its own prompt advice
    const v2s = hasStyleFile();
    if (roles.mixed && M.connected) {
      const what = roles.hasStyle ? 'the style picture is not used.' : 'the pictures\' own roles are not used: all are read like the first one.';
      notes.push(engine !== 'snapref' ? `A different role per picture needs SnapRef – with this engine ${what}`
        : roles.hasStyle && !v2s ? `Style needs SnapRef v3 (File › Model Manager › Anima). Until then ${what}`
        : !M.snapref_mix ? `A different role per picture needs a newer SnapRef node pack: File › Model Manager › Node packs › SnapRef › Update, then restart ComfyUI. Until then ${what}`
        : roles.hasStyle ? 'The character comes from the character picture, the drawing style from the style picture (experimental in SnapRef). If the character drifts, set its picture to "Character & Style".'
        : 'Each picture gives what its menu says.');
    }
    if (styleOnly) notes.push(engine !== 'snapref' ? 'Style needs SnapRef – with this engine the reference is not used.'
      : !v2s ? 'Style needs SnapRef v3: File › Model Manager › Anima › "SnapRef v3", and Node packs › SnapRef › Update (then restart ComfyUI). Until then the reference is not used.'
      : 'Style: line weight, colour palette, lighting and shading of the pictures (same artist; up to 3), none of their characters. Strength is held at 1 or below.');
    const ap = $('#arPrompt');
    if (ap) ap.innerHTML = styleOnly
      ? 'Prompt the <b>character and the scene</b> as usual (who, hair, outfit, pose, place) – the pictures only bring the drawing style. Name colours that matter; leave out artist tags. CFG ≈ 4.5, no Turbo LoRA.'
      : 'Prompt only the <b>scene</b>: framing, pose, expression, place (<i>1girl, solo, cowboy shot, sitting, cafe, smile</i>) – no name, artist or outfit tags. CFG ≈ 4.5, no Turbo LoRA.';
    syncArSliders(engine);
    // "… is not used" / "needs …" stay in sight; the rest are hints
    const warnRx = /not used|needs SnapRef|\binstall\b/i;
    $('#arWarn').textContent = notes.filter(n => warnRx.test(n)).join(' ');
    $('#arWarn').hidden = !$('#arWarn').textContent;
    $('#arTip').textContent = notes.filter(n => !warnRx.test(n)).join(' ');
    updateHints();
    // what the run will really use (blank fields come from Likeness; mirrors LIKENESS in app/workflows.py)
    const L = AR_LIKE[s.anima_ref_likeness || 'close'] || AR_LIKE.close;
    const num = k => (s[k] === '' || s[k] == null || isNaN(+s[k])) ? null : +s[k];
    const rg = num('anima_ref_guidance'), fid = num('anima_ref_fidelity'), end = num('anima_ref_end'), mp = num('anima_ref_mp');
    const parts = [];
    const style = styleOnly;
    if (mixed) {
      parts.push('SnapRef Mix', `Fidelity ${fid != null ? fid : L.fidelity}`, `character Strength × ${L.snap_w} (at most 1.5), style Strength as set (at most 1)`, 'no Ref guidance');
    } else if (engine === 'snapref') {
      const g = rg != null && rg > 0 ? rg : rg === 0 || style ? null : L.snap_guid;
      parts.push(g != null ? `Ref guidance ${g} (APG)` : 'Ref guidance off');
      parts.push(g != null ? 'Fidelity – (ignored while Ref guidance is on)' : `Fidelity ${fid != null ? fid : L.fidelity}`);
      parts.push(style ? 'picture Strength as set (at most 1), global strength 0' : `picture Strength × ${L.snap_w} (at most 1.5)`);
      if (g != null) parts.push(`until ${end != null ? end : 1}`);
      if (style) parts.push('mode style');
    } else {
      const g = rg != null && rg >= 1 ? rg : (+s.cfg || 4.5) <= 1.5 ? 1 : L.rg;
      parts.push(`Ref guidance ${g} (APG)` + (rg == null && (+s.cfg || 4.5) <= 1.5 ? ' – CFG 1 / Turbo' : ''), `strength × ${L.strength}`, `until ${end != null ? end : 1}`);
    }
    parts.push(`reference ${mp != null && !mixed ? mp : 1} MP`);
    $('#arNow').textContent = 'Used now: ' + parts.join(' · ');
  }
  /* fine-tune sliders: held inside the safe ranges (the server clamps the same - AR_SAFE = SAFE in app/workflows.py);
     ↺ = auto (blank: the value comes from Likeness, shown on the slider) */
  const AR_SAFE = { anima_ref_guidance: [0, 6], anima_ref_fidelity: [0.4, 1], anima_ref_end: [0.4, 1], anima_ref_mp: [0.5, 1.5] };
  function arAuto(k, engine) {
    const s = S(), L = AR_LIKE[s.anima_ref_likeness || 'close'] || AR_LIKE.close;
    if (k === 'anima_ref_guidance') return engine === 'snapref' ? (arRoles().styleOnly ? 0 : (L.snap_guid || 0)) : ((+s.cfg || 4.5) <= 1.5 ? 1 : L.rg);
    if (k === 'anima_ref_fidelity') return L.fidelity;
    return 1;
  }
  /* References > Weaken reference colours: remembered for each kind of adapter (on for Anima); generate.py does it */
  const calmKind = () => { const m = (App.fam().features || {}).reference; return m === 'anima_ref' ? (S().anima_ref_use === 'restyle' ? '' : 'anima') : m === 'snapref_moss' ? (mossMod() === 'snapref' ? 'moss' : '') : m === 'ipadapter' ? 'ipa' : ''; };
  const calmOn = () => { const k = calmKind(); return !!k && (S()['ref_calm_' + k] ?? k === 'anima'); };
  function syncCalm() {
    const k = calmKind(), v = +(S().ref_calm_amount ?? 0.3) || 0.3; $('#calmBox').hidden = !k;
    $('#calmOn').checked = calmOn(); $('#calmAmt').hidden = !calmOn();
    if (document.activeElement !== $('#calmR')) $('#calmR').value = v;
    $('#calmO').textContent = Math.round(v * 100) + '%';
    // the little pictures show roughly what is sent
    $('#refList').style.setProperty('--calm', calmOn() ? 1 - v * 0.85 : 1);
  }
  $('#calmOn').addEventListener('change', e => { const k = calmKind(); if (k) S()['ref_calm_' + k] = e.target.checked; syncCalm(); App.saveStateSoon(); });
  $('#calmR').addEventListener('input', e => { S().ref_calm_amount = +e.target.value; syncCalm(); App.saveStateSoon(); });
  $('#calmR').addEventListener('dblclick', () => { S().ref_calm_amount = 0.3; $('#calmR').value = 0.3; syncCalm(); App.saveStateSoon(); });
  function initArSliders() {
    for (const box of $$('#arOpts .arslider')) {
      if (box._ok) continue; box._ok = true;
      const k = box.dataset.k, label = box.textContent.trim();
      box.textContent = '';
      const r = App.el('input', { type: 'range', min: box.dataset.min, max: box.dataset.max, step: box.dataset.step });
      const val = App.el('span', { class: 'arval' });
      const reset = App.el('button', { type: 'button', class: 'mini', title: 'Back to auto (from Likeness)' }, '↺');
      box.append(App.el('span', { class: 'arlab' }, label, val, reset), r);
      r.addEventListener('input', () => {
        const [lo, hi] = AR_SAFE[k]; S()[k] = Math.max(lo, Math.min(hi, +r.value));
        App.saveStateSoon(); renderAnimaRef();
      });
      reset.addEventListener('click', () => { S()[k] = ''; App.saveStateSoon(); renderAnimaRef(); });
      box._r = r; box._val = val; box._reset = reset;
    }
  }
  function syncArSliders(engine) {
    initArSliders();
    const s = S();
    for (const box of $$('#arOpts .arslider')) {
      const k = box.dataset.k, set = !(s[k] === '' || s[k] == null || isNaN(+s[k]));
      const v = set ? +s[k] : arAuto(k, engine);
      if (document.activeElement !== box._r) box._r.value = v;
      const off = k === 'anima_ref_guidance' && engine === 'snapref' && v <= 0;
      const lo = k === 'anima_ref_guidance' && engine !== 'snapref' ? 1 : AR_SAFE[k][0];
      box._r.min = lo;
      box._val.textContent = (off ? 'off' : (+v).toFixed(2).replace(/0$/, '')) + (set ? '' : ' · auto');
      box._reset.disabled = !set;
      // what does not apply now is dimmed: Fidelity only on SnapRef (and not while its guidance is on), Guidance
      // until only while there is guidance
      const g0 = s.anima_ref_guidance === '' || s.anima_ref_guidance == null ? arAuto('anima_ref_guidance', engine) : +s.anima_ref_guidance;
      const mix = usesMix(arRoles());       // SnapRef's Mix only has Fidelity
      const snapGuid = engine === 'snapref' && !mix && g0 > 0;
      box.classList.toggle('dim', (k === 'anima_ref_fidelity' && (engine !== 'snapref' || snapGuid))
        || (k === 'anima_ref_end' && engine === 'snapref' && !snapGuid) || (mix && k !== 'anima_ref_fidelity'));
    }
  }
  const AR_LIKE = { loose: { snap_w: 0.75, fidelity: 0.55, snap_guid: null, rg: 3.0, strength: 0.85 },
    balanced: { snap_w: 1.0, fidelity: 0.8, snap_guid: null, rg: 4.0, strength: 1.0 },
    close: { snap_w: 1.0, fidelity: 1.0, snap_guid: null, rg: 4.5, strength: 1.0 },
    exact: { snap_w: 1.3, fidelity: 1.0, snap_guid: 6.0, rg: 6.0, strength: 1.15 } };

  /* ---------- manual "resize before generation": multiplier slider + W / H with aspect lock ---------- */
  const GEN_MIN = 64, GEN_MAX = 16384;
  const genMult = () => App.fam().multiple || 8;
  const fmtScale = k => '×' + (+k).toFixed(2);
  function showGen(skip) {
    const s = S();
    if (skip !== 'w') $('#genW').value = s.gen_w;
    if (skip !== 'h') $('#genH').value = s.gen_h;
    $('#genScale').value = s.gen_scale;
    $('#genScaleO').textContent = fmtScale(s.gen_scale);
    $('#genLock').classList.toggle('on', !!s.gen_lock);
  }
  /* Gen W / H = box size × multiplier, rounded to what the model needs. */
  function genFromScale() {
    const b = App.bbox, m = genMult(), k = +S().gen_scale || 1;
    S().gen_w = App.clamp(App.roundTo(b.w * k, m), GEN_MIN, GEN_MAX);
    S().gen_h = App.clamp(App.roundTo(b.h * k, m), GEN_MIN, GEN_MAX);
  }
  /* Keep the fields equal to the size that is really used (the model family decides the rounding). */
  function syncGenToModel() {
    const s = S(), m = genMult();
    if (s.gen_lock) genFromScale();
    else {
      s.gen_w = App.clamp(App.roundTo(+s.gen_w || App.bbox.w, m), GEN_MIN, GEN_MAX);
      s.gen_h = App.clamp(App.roundTo(+s.gen_h || App.bbox.h, m), GEN_MIN, GEN_MAX);
    }
  }
  function genEdited(which, final) {
    const s = S(), b = App.bbox, m = genMult();
    let v = +$(which === 'w' ? '#genW' : '#genH').value || 0;
    if (final) v = App.clamp(App.roundTo(v || GEN_MIN, m), GEN_MIN, GEN_MAX);
    s[which === 'w' ? 'gen_w' : 'gen_h'] = v;
    if (v > 0) {
      const k = v / (which === 'w' ? b.w : b.h);
      s.gen_scale = Math.round(k * 100) / 100;
      if (s.gen_lock) {                       // the other side follows the box's aspect ratio
        const other = App.clamp(App.roundTo((which === 'w' ? b.h : b.w) * k, m), GEN_MIN, GEN_MAX);
        s[which === 'w' ? 'gen_h' : 'gen_w'] = other;
      }
    }
    showGen(final ? null : which);
    updateVisibility(); App.saveStateSoon();
  }
  function initGenSize() {
    $('#genScale').addEventListener('input', e => { S().gen_scale = +e.target.value; genFromScale(); showGen(); updateVisibility(); App.saveStateSoon(); });
    $('#genScale').addEventListener('dblclick', () => { S().gen_scale = 1; genFromScale(); showGen(); updateVisibility(); App.saveStateSoon(); });
    for (const w of ['w', 'h']) {
      const inp = $(w === 'w' ? '#genW' : '#genH');
      inp.addEventListener('input', () => genEdited(w, false));
      inp.addEventListener('change', () => genEdited(w, true));
    }
    $('#genLock').addEventListener('click', () => {
      const s = S();
      s.gen_lock = !s.gen_lock;
      if (s.gen_lock) { s.gen_scale = Math.round(s.gen_w / App.bbox.w * 100) / 100; genFromScale(); }
      showGen(); updateVisibility(); App.saveStateSoon();
    });
    showGen();
  }

  App.genSize = function () {
    const f = App.fam(), m = f.multiple || 8, b = App.bbox, s = S();
    if (s.scale_mode === 'manual') return [App.roundTo(s.gen_w || b.w, m), App.roundTo(s.gen_h || b.h, m)];
    return [App.roundTo(b.w, m), App.roundTo(b.h, m)];
  };

  /* ---------- model family ---------- */
  function rememberFamily() {
    const mem = {};
    for (const k of FAM_KEYS) mem[k] = S()[k];
    App.famMem[S().family] = mem;
  }
  function switchFamily(key) {
    rememberFamily();
    App.renderPresets();
    S().family = key;
    const f = App.fam(), mem = App.famMem[key];
    if (mem) Object.assign(S(), mem);
    else {
      Object.assign(S(), { model: '', clip: '', clip_type: '', vae: '', clip_skip: 1, rescale_cfg: 0, shift: 0 }, f.defaults || {});
    }
    App.populateModels();
    App.saveStateSoon();
  }

  App.switchFamily = k => switchFamily(k);
  App.populateModels = function () {
    const m = App.models, f = App.fam(), s = S(), unet = f.loader === 'unet';
    fillSelect($('#selFamily'), [], s.family, Object.entries(m.families).map(([k, v]) => ({ value: k, text: v.label })));
    const list = unet ? (m.unets || []) : (m.checkpoints || []);
    const sug = f.suggest || {};
    if (!s.model || (m.connected && !list.includes(s.model))) s.model = (unet && sug.model) || s.model || list[0] || '';
    fillSelect($('#selModel'), list, s.model);
    if (unet) {
      if (!s.clip) s.clip = sug.clip || '';
      if (!s.vae) s.vae = sug.vae || '';
      fillSelect($('#selClip'), m.clips || [], s.clip, [{ value: '', text: '— choose —' }]);
      fillSelect($('#selClipType'), m.clip_types || [], s.clip_type, [{ value: '', text: 'Auto' + (f.clip_type ? ` (${f.clip_type})` : '') }]);
      fillSelect($('#selVae'), m.vaes || [], s.vae, [{ value: '', text: '— choose —' }]);
    } else {
      fillSelect($('#selVae'), m.vaes || [], s.vae, [{ value: '', text: 'From checkpoint' }]);
    }
    s.model = $('#selModel').value;
    fillSelect($('#selSampler'), m.samplers || [], s.sampler);
    fillSelect($('#selScheduler'), m.schedulers || [], s.scheduler);
    $('#negWrap').style.display = (f.features || {}).negative === false ? 'none' : '';
    App.renderLoras();
    App.renderRefs();
    App.refreshSettingsUI();
    App.renderLayerProps();
    if (App.refreshDirectSize) App.refreshDirectSize();
    if (App.renderUpscale) App.renderUpscale();
    if (App.renderGallery) App.renderGallery();
  };

  App.loadModels = async function (refresh) {
    try {
      App.models = await App.api('/api/models' + (refresh ? '?refresh=1' : ''));
    } catch (e) {
      App.models = Object.assign(App.models, { connected: false, error: e.message });
    }
    const c = $('#conn');
    c.classList.toggle('on', !!App.models.connected); c.classList.toggle('off', !App.models.connected);
    $('#connText').textContent = App.models.connected ? 'ComfyUI connected' : 'ComfyUI not reachable';
    c.title = App.models.connected ? '' : (App.models.error || '');
    if (!App.models.families[S().family]) S().family = Object.keys(App.models.families)[0] || 'sdxl';
    App.populateModels();
  };

  /* ---------- LoRA slots ---------- */
  /* ---------- searchable dropdown ----------
     A <select> shown as a button that opens a list with a search box: every word you type has to appear
     somewhere in the name (start, middle or end; case doesn't matter; sub-folders count). The <select> stays
     (hidden) and keeps the value, so 'change' listeners work as before. */
  let openSS = null;
  function closeSS() { if (openSS) { openSS.pop.remove(); openSS.btn.classList.remove('open'); openSS = null; } }
  document.addEventListener('pointerdown', e => { if (openSS && !e.target.closest('.sspop') && e.target !== openSS.btn && !openSS.btn.contains(e.target)) closeSS(); }, true);
  window.addEventListener('resize', closeSS);
  App.makeSearchable = function (sel, opts) {
    opts = opts || {};
    sel.classList.add('ssnative');
    const label = App.el('span', { class: 'sslabel' });
    const btn = App.el('button', { type: 'button', class: 'ssbtn', title: opts.title || 'Click and type any part of the name' }, label, App.el('span', { class: 'sscaret' }, '▾'));
    const sync = () => { const o = sel.options[sel.selectedIndex]; label.textContent = o ? o.textContent : ''; btn.title = (o && o.value) || opts.title || ''; };
    sync();
    sel.addEventListener('change', sync);
    if (sel.parentNode) sel.after(btn);      // in place of a <select> already on the page (else: put the button yourself)
    btn.addEventListener('click', e => {
      e.preventDefault();
      if (openSS && openSS.btn === btn) { closeSS(); return; }
      closeSS();
      const items = [...sel.options].map(o => ({ value: o.value, text: o.textContent }));
      const q = App.el('input', { type: 'text', class: 'ssq', placeholder: opts.placeholder || 'Search – any part of the name', spellcheck: false, autocomplete: 'off' });
      const list = App.el('div', { class: 'sslist' }), info = App.el('div', { class: 'ssinfo muted' });
      const pop = App.el('div', { class: 'sspop' }, q, list, info);
      let shown = [], cur = 0;
      const mark = (text, words) => {
        // highlight every searched word inside the name
        const low = text.toLowerCase(), hit = new Uint8Array(text.length);
        for (const w of words) { let i = low.indexOf(w); while (i >= 0) { hit.fill(1, i, i + w.length); i = low.indexOf(w, i + 1); } }
        const out = []; let i = 0;
        while (i < text.length) { const h = hit[i]; let j = i; while (j < text.length && hit[j] === h) j++; out.push(h ? App.el('mark', null, text.slice(i, j)) : text.slice(i, j)); i = j; }
        return out;
      };
      const render = () => {
        const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
        shown = items.filter(it => !words.length || !it.value || words.every(w => (it.text + ' ' + it.value).toLowerCase().includes(w)));
        if (words.length) shown = shown.filter(it => it.value);           // "— none —" only without a search
        cur = Math.max(0, shown.findIndex(it => it.value === sel.value));
        if (words.length) cur = 0;
        list.textContent = '';
        shown.forEach((it, i) => {
          const row = App.el('div', { class: 'ssitem' + (it.value === sel.value ? ' sel' : '') + (i === cur ? ' cur' : ''), title: it.value }, ...mark(it.text, words));
          row.addEventListener('pointerdown', ev => { ev.preventDefault(); pick(it); });
          row.addEventListener('pointerenter', () => { cur = i; for (const r of list.children) r.classList.toggle('cur', r === row); });
          list.append(row);
        });
        info.textContent = words.length ? `${shown.length} of ${items.filter(it => it.value).length}` : `${items.filter(it => it.value).length} files`;
        const c = list.children[cur]; if (c) c.scrollIntoView({ block: 'nearest' });
      };
      const pick = it => { if (sel.value !== it.value) { sel.value = it.value; sel.dispatchEvent(new Event('change', { bubbles: true })); } closeSS(); btn.focus(); };
      q.addEventListener('input', render);
      q.addEventListener('keydown', ev => {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault(); cur = App.clamp(cur + (ev.key === 'ArrowDown' ? 1 : -1), 0, shown.length - 1);
          [...list.children].forEach((r, i) => r.classList.toggle('cur', i === cur));
          const c = list.children[cur]; if (c) c.scrollIntoView({ block: 'nearest' });
        } else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[cur]) pick(shown[cur]); }
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeSS(); btn.focus(); }
      });
      document.body.append(pop);
      const r = btn.getBoundingClientRect(), Z = App.Z ? App.Z() : 1;
      const w = Math.max(r.width, 340);
      pop.style.width = w / Z + 'px';
      pop.style.left = Math.max(4, Math.min(r.left, innerWidth - w - 8)) / Z + 'px';
      const below = innerHeight - r.bottom, h = Math.min(420, Math.max(below, r.top) - 12);
      pop.style.maxHeight = h / Z + 'px';
      if (below >= Math.min(260, r.top)) pop.style.top = (r.bottom + 2) / Z + 'px';
      else pop.style.top = Math.max(4, r.top - 2 - Math.min(h, pop.getBoundingClientRect().height)) / Z + 'px';
      btn.classList.add('open');
      openSS = { pop, btn };
      render();
      q.focus();
    });
    // typing on the focused button starts a search
    btn.addEventListener('keydown', e => {
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); btn.click();
        if (openSS) { const q = openSS.pop.querySelector('.ssq'); q.value = e.key; q.dispatchEvent(new Event('input')); }
      } else if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); btn.click(); }
    });
    return btn;
  };

  App.renderLoras = function () {
    const box = $('#loraList'), list = App.models.loras || [];
    box.textContent = '';
    if (!S().loras.length) box.append(App.el('div', { class: 'note' }, 'No LoRAs. Use + to add a slot.'));
    S().loras.forEach((l, i) => {
      const sel = App.el('select');
      fillSelect(sel, list, l.name, [{ value: '', text: '— none —' }]);
      sel.addEventListener('change', () => { l.name = sel.value; App.saveStateSoon(); });
      const on = App.el('input', { type: 'checkbox', checked: l.enabled !== false, title: 'Enable' });
      on.addEventListener('change', () => { l.enabled = on.checked; App.saveStateSoon(); });
      const w = App.el('input', { type: 'number', step: 0.05, min: -4, max: 4, value: l.weight, title: 'Weight' });
      // the slider under the row covers -2…2; the number takes anything from -4 to 4
      const r = App.el('input', { type: 'range', class: 'lorarange', step: 0.05, min: -2, max: 2, value: l.weight, title: 'Weight (type a number above for -4…4)' });
      w.addEventListener('input', () => { if (w.value === '' || isNaN(+w.value)) return; l.weight = +w.value; r.value = l.weight; App.saveStateSoon(); });
      r.addEventListener('input', () => { l.weight = +r.value; w.value = l.weight; App.saveStateSoon(); });
      r.addEventListener('dblclick', () => { l.weight = 1; w.value = 1; r.value = 1; App.saveStateSoon(); });
      const pickBtn = App.makeSearchable(sel, { placeholder: 'Search LoRAs – any part of the name' });   // the <select> keeps the value
      box.append(App.el('div', { class: 'lora' }, on, pickBtn, w,
        App.el('button', { title: 'Remove', onclick: () => { S().loras.splice(i, 1); App.renderLoras(); App.saveStateSoon(); } }, '×'), r));
    });
  };

  /* ---------- reference image slots ---------- */
  /* Head swap (Canvas + Qwen-Image 2.1): image_1 is the box, the references start at image_2. */
  const HS_PROMPT = 'head_swap: start with <image1> as the base image, keeping its lighting, environment, and background. remove the head from <image1> completely and replace it with the head from <image2>, preserving the hair, eye color, nose structure from <image2>. copy the direction of the eye, head rotation, micro expressions from <image1>, high quality, sharp details, 4k';
  const HS_LORA = 'bfs_head_v1.1_qwen_2.1.safetensors', HS_FAST = 'p_qwen_image_2.1_8step_v0.1.safetensors';
  App.headSwapOn = () => App.mode() === 'canvas' && S().family === 'qwen21' && !!S().headswap;
  // Auto-ref (Qwen-Image 2.1, Canvas): the box picture goes in as image_1 at Generate (head swap does that itself).
  // With no reference switched on the box is image_1 anyway; with references on, only when Auto-ref is ticked.
  App.refsActive = () => (App.refs || []).some(r => r.enabled);
  App.autoRefWhy = () => App.mode() !== 'canvas' || S().family !== 'qwen21' || S().headswap ? null
    : !App.refsActive() ? 'norefs' : S().qwen_autoref ? 'on' : null;
  App.autoRefOn = () => !!App.autoRefWhy();
  function renderHeadSwap() {
    const s = S(), qwen = s.family === 'qwen21', loras = App.models.loras || [];
    $('#hsBox').classList.toggle('modehide', !qwen || App.mode() !== 'canvas');
    $('#rgbaBox').classList.toggle('modehide', !qwen || App.mode() === 'upscale' || App.mode() === 'restore');
    $('#rgbaOn').checked = !!s.qwen_rgba;
    $('#hsFields').hidden = !s.headswap;
    App.updateRefHints && App.updateRefHints();
    const why = App.autoRefWhy();
    $('#autoRefOn').checked = why === 'norefs' || !!s.qwen_autoref;
    $('#autoRefOn').disabled = !!s.headswap || why === 'norefs';
    $('#autoRefNote').textContent = why === 'norefs' ? '(automatic: no reference is on)' : '';
    $('#autoRefRow').classList.toggle('dim', !!s.headswap);
    if (!qwen) return;
    // the LoRAs of the IDSwap workflow, found by file name in any sub-folder of models/loras; until you pick
    // one yourself the workflow's file is used whenever it is installed
    const byName = f => loras.find(n => n.replace(/\\/g, '/').split('/').pop().toLowerCase() === f.toLowerCase()) || '';
    const swapL = byName(HS_LORA), fastL = byName(HS_FAST);
    if (s.headswap && !s._hsLoraPicked && (swapL || !s.hs_lora)) s.hs_lora = swapL || loras.find(n => /bfs.?head|head.?swap/i.test(n)) || '';
    if (s.headswap && !s._hsFastPicked && (fastL || s.hs_fast_lora === '')) s.hs_fast_lora = fastL || loras.find(n => /qwen.*(8.?step|turbo|lightning)|pruna/i.test(n)) || '';
    const missing = [!swapL && HS_LORA, !fastL && HS_FAST].filter(Boolean);
    $('#hsLoraNote').textContent = missing.length && App.models.connected ? `Workflow LoRA${missing.length > 1 ? 's' : ''} not found in models/loras: ${missing.join(', ')}` : '';
    if (s.headswap && !s.hs_prompt) s.hs_prompt = HS_PROMPT;
    fillSelect($('#hsLora'), loras, s.hs_lora, [{ value: '', text: '— choose —' }]);
    fillSelect($('#hsFast'), loras, s.hs_fast_lora, [{ value: '', text: 'None (25 steps)' }]);
    $('#hsPrompt').value = s.hs_prompt || '';
    $('#hsPrompt').placeholder = HS_PROMPT;
  }
  /* references reorder like layers: drag a card up or down (not by its controls); the top one is sent first */
  let refFrom = -1;
  function refDrag(card, i) {
    card.dataset.i = i;
    card.addEventListener('pointerdown', e => { card.draggable = !e.target.closest('input, select, button, textarea, .numbox'); });
    card.addEventListener('dragstart', e => {
      refFrom = i; card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/x-uai-ref', String(i)); } catch (er) { }
    });
    card.addEventListener('dragend', () => { refFrom = -1; card.classList.remove('dragging'); $$('#refList .ref').forEach(c => c.classList.remove('dropbefore', 'dropafter')); });
    card.addEventListener('dragover', e => {
      if (refFrom < 0) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      const r = card.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
      $$('#refList .ref').forEach(c => { if (c !== card) c.classList.remove('dropbefore', 'dropafter'); });
      card.classList.toggle('dropafter', after); card.classList.toggle('dropbefore', !after);
    });
    card.addEventListener('dragleave', e => { if (!card.contains(e.relatedTarget)) card.classList.remove('dropbefore', 'dropafter'); });
    card.addEventListener('drop', e => {
      if (refFrom < 0) return;
      e.preventDefault();
      const r = card.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
      let to = i + (after ? 1 : 0);
      const [moved] = App.refs.splice(refFrom, 1);
      if (refFrom < to) to--;
      App.refs.splice(to, 0, moved);
      refFrom = -1;
      App.renderRefs(); App.saveStateSoon();
    });
  }
  /* "Hints" rollouts in References: closed unless you open one; the choice is shared by all and remembered */
  function syncHints() { for (const d of $$('details.refhints')) if (d.open !== !!App.ui.refHints) d.open = !!App.ui.refHints; }
  document.addEventListener('toggle', e => {
    const d = e.target;
    if (!(d instanceof HTMLElement) || !d.classList.contains('refhints') || d.open === !!App.ui.refHints) return;
    App.ui.refHints = d.open; syncHints(); App.saveStateSoon && App.saveStateSoon();
  }, true);
  App.syncRefHints = syncHints;
  /* one Hints rollout for the whole References section: only the hints of the current family / settings */
  function updateHints() {
    const s = S(), mode = (App.fam() && (App.fam().features || {}).reference) || null;
    $('#arTip').hidden = $('#arPrompt').hidden = !(mode === 'anima_ref' && s.anima_ref_use !== 'restyle');
    $('#k2Tip').hidden = mode !== 'krea2_edit';
    $('#mossTip').hidden = !(mode === 'snapref_moss' && mossMod() === 'snapref');
    $('#mossEditTip').hidden = !(mode === 'snapref_moss' && mossMod() === 'edit');
    $('#h3Tip').hidden = mode !== 'h3_encode';
    $('#hsHint').hidden = !(s.family === 'qwen21' && s.headswap && App.mode() === 'canvas');
    const any = [...$('#refHints').querySelectorAll(':scope > .note')].some(n => !n.hidden && n.textContent.trim());
    $('#refHints').hidden = !any;
    syncHints();
  }
  App.updateRefHints = updateHints;

  App.renderRefs = function () {
    const box = $('#refList'), mode = (App.fam().features || {}).reference, ipa = mode === 'ipadapter';
    const hs = App.headSwapOn();
    const h3 = mode === 'h3_encode', h3box = h3 && App.mode() === 'canvas' && S().h3_box !== false;
    const limit = mode === 'qwen_encode' ? 16 : h3 ? (App.fam().h3 === 'fast' ? 9 : 16) : isMoss() && mossMod() === 'edit' ? 4 : Infinity;
    const anima = mode === 'anima_ref', edit = mode === 'snapref_moss' && mossMod() === 'edit',
      sent = anima ? animaSent() : mode === 'snapref_moss' && !edit ? mossSent() : null;
    renderHeadSwap();
    box.textContent = '';
    let slot = hs || App.autoRefOn() || h3box || (edit && mossEditBoxOn()) ? 1 : 0;     // head swap / Auto-ref / MiniMax H3: image_1 = the box
    const shown = App.shownRefs();
    App.refs.forEach((r, i) => {
      if (!shown.includes(r)) return;          // MOSS-Image: the other module's picture
      // slot names follow the order the images are sent in: enabled references only
      const n = r.enabled ? ++slot : 0, over = sent ? !sent.has(r) : n > limit;
      const tag = h3 ? `<Picture ${n}>` : edit ? `image ${n}` : `image_${n}`;
      const name = !r.enabled ? 'off' : over ? `${tag} · not sent` : (hs && n === 2 ? 'image_2 · head' : tag);
      const tip = !r.enabled ? 'Disabled – not sent' : over ? (sent ? 'This picture is not sent (see the note above the pictures)' : `${App.fam().label} takes ${limit} reference image(s); this one is not sent`)
        : edit ? `Name it in the prompt as image ${n}` : `image_${n}`;
      // Strength of this picture (Anima): a slider held in its safe range - 1.5, or 1 in Style mode
      const moss = mode === 'snapref_moss' && !edit;
      const wmax = moss ? 2 : anima && arRole(r) === 'style' ? 1 : 1.5;
      if ((mode === 'anima_ref' || moss) && (+r.weight || 0) > wmax) r.weight = wmax;
      const wv = App.el('span', { class: 'arval' }, (+r.weight || 0).toFixed(2));
      const wr = App.el('input', { type: 'range', step: 0.05, min: 0, max: wmax, value: r.weight,
        title: moss ? 'How much this picture counts: 0 = not read, 1 = as trained, up to 2'
          : `Strength of this picture: 0 = off, 1 = as trained, at most ${wmax}` + (wmax === 1 ? ' for a style picture (above it its character comes along)' : ' (above it the reference\'s pose and framing take over)') });
      wr.addEventListener('input', () => { r.weight = +wr.value; wv.textContent = (+wr.value).toFixed(2); App.saveStateSoon(); });
      const w = App.el('span', { class: 'refw' }, wr, wv);
      const img = App.el('img', { src: r.src, title: 'Click to view full size' });
      img.addEventListener('click', () => App.viewImage(r.src, name === 'off' ? `Reference ${i + 1} (off)` : name));
      const on = App.el('input', { type: 'checkbox', checked: r.enabled, title: 'Send this reference' });
      on.addEventListener('change', () => { r.enabled = on.checked; App.renderRefs(); });
      const card = App.el('div', { class: 'ref' + (r.enabled ? '' : ' off'), title: tip + '\nDrag to reorder: the top one is the first image' },
        App.el('span', { class: 'slot' + (r.enabled && !over ? '' : ' off') }, name),
        App.el('span', { class: 'refbtns' },
          App.el('button', { class: 'mini', title: 'Remove', onclick: () => { App.refs.splice(i, 1); App.renderRefs(); App.saveStateSoon(); } }, '×')),
        img,
        App.el('div', { class: 'refrow' }, on, mode === 'anima_ref' || moss ? w : ipa ? App.el('span', { class: 'muted' }, r.enabled ? 'on' : 'off') : App.el('span', { class: 'muted' }, r.enabled ? '' : 'off')));
      if (moss || (anima && S().anima_ref_use !== 'restyle')) {
        const role = App.el('select', { class: 'refrole', title: 'What this picture gives' });
        for (const [v, label, t] of AR_ROLES) role.append(App.el('option', { value: v, title: t }, label));
        role.value = (moss ? mossRole : arRole)(r);
        role.addEventListener('change', () => { r.keep = S()[moss ? 'moss_ref_keep' : 'anima_ref_keep'] = role.value; App.saveStateSoon(); App.renderRefs(); });
        card.append(role);
      }
      if (ipa) card.append(...App.ipaPicker(r, { ipa: 'ipa', clipv: 'clipv', enc: 'enc' }, App.renderRefs),
        App.ipaControls(r, { mode: 'mode', weight: 'weight', ws: 'w_style', wc: 'w_comp', start: 'start', end: 'end' }, App.renderRefs));
      refDrag(card, i);
      box.append(card);
    });
    if (mode === 'anima_ref') renderAnimaRef();
    if (mode === 'snapref_moss') { renderMossMods(); if (edit) renderMossEdit(); else renderMossRef(); }
    App.refGroupHead && App.refGroupHead();
  };

  /* Full-size viewer (click to toggle fit / actual pixels, Esc to close). */
  App.viewImage = function (src, title) {
    const dlg = $('#dlgImage'), img = $('#viewImg');
    img.classList.remove('actual');
    img.onload = () => { $('#viewTitle').textContent = `${title}  ·  ${img.naturalWidth} × ${img.naturalHeight}`; };
    $('#viewTitle').textContent = title;
    img.src = src;
    if (!dlg.open) dlg.showModal();
  };
  App.addRef = function (src) {
    // a new reference uses the IP-Adapter last chosen for this model family (kept per family)
    // SnapRef: 1 = as trained (Anima, MOSS-Image); IP-Adapter's 0.8 is its usual strength
    if (isMoss() && !mossMod()) { S().moss_ref_on = 'snapref'; updateVisibility(); App.toast('SnapRef was switched on for the new reference.', 2500); }
    const rel = ['snapref_moss', 'anima_ref'].includes(((App.fam() && App.fam().features) || {}).reference);
    App.refs.push({ src, weight: rel ? 1 : 0.8, enabled: true, enc: 'vit_h_plus', mode: 'full', ipa: '', clipv: '', ...(isMoss() && mossMod() === 'edit' ? { mod: 'edit' } : {}) });
    App.renderRefs();
  };
  /* IP-Adapter choice for a reference (obj[keys.ipa] = file in models/ipadapter, '' = preset):
     "Auto" uses IPAdapter_plus's preset for the encoder below; a file brings its own image-encoder
     choice (models/clip_vision), guessed from the file name until you pick one. */
  /* Which IP-Adapter file fits the model family: the one last chosen for this family, else by name
     (Illustrious / V-pred: NoobAI / Illustrious adapters first; SDXL: the SDXL ViT-H Plus one first).
     SD 1.5 and face adapters are only used when nothing else exists. */
  function autoIpa(files) {
    if (!files.length) return '';
    const mem = S().ipa_model;
    if (mem && files.includes(mem)) return mem;
    const ill = /illustrious|vpred/.test(S().family);
    const ok = files.filter(f => !/sd15|sd1\.5|faceid|face/i.test(f));
    const pool = ok.length ? ok : files;
    const tries = ill ? [/noob|illu/i, /plus.*sdxl.*vit-?h|sdxl.*plus.*vit-?h/i, /sdxl.*vit-?h/i, /sdxl/i]
                      : [/plus.*sdxl.*vit-?h|sdxl.*plus.*vit-?h/i, /sdxl.*vit-?h/i, /sdxl/i];
    for (const re of tries) { const f = pool.find(x => re.test(x)); if (f) return f; }
    return pool[0];
  }
  const PRESET = '__preset__';
  App.ipaPicker = function (obj, keys, rerender) {
    const M = App.models, files = M.ipadapter_models || [], cvs = M.clip_vision_models || [];
    // no choice yet: pick a file now so the menu always shows the model that will really be used
    // auto-picked ones follow the model family (Illustrious <-> SDXL) until you choose one yourself
    if (files.length && (!obj[keys.ipa] || obj[keys.ipa + '_auto'])) {
      const f = autoIpa(files);
      if (f !== obj[keys.ipa]) { obj[keys.ipa] = f; obj[keys.clipv] = ''; }
      obj[keys.ipa + '_auto'] = true;
    }
    const usePreset = !obj[keys.ipa] || obj[keys.ipa] === PRESET;
    const auto = !usePreset && obj[keys.ipa + '_auto'];
    const sel = App.el('select', { class: 'ipasel', title: 'IP-Adapter model used for this reference (models/ipadapter). Pick the one made for your checkpoint – e.g. a NoobAI / Illustrious adapter for Illustrious.' });
    for (const f of files) sel.append(App.el('option', { value: f }, (auto && f === obj[keys.ipa] ? 'auto · ' : '') + f));
    if (!usePreset && !files.includes(obj[keys.ipa])) sel.append(App.el('option', { value: obj[keys.ipa] }, obj[keys.ipa] + ' (missing)'));
    sel.append(App.el('option', { value: PRESET }, 'Preset (IPAdapter_plus chooses by encoder)'));
    sel.value = usePreset ? PRESET : obj[keys.ipa];
    sel.addEventListener('change', () => {
      obj[keys.ipa] = sel.value; obj[keys.ipa + '_auto'] = false;
      obj[keys.clipv] = sel.value !== PRESET ? kindOf(sel.value) : '';
      S().ipa_model = sel.value === PRESET ? '' : obj[keys.ipa]; S().ipa_clip = obj[keys.clipv];   // default for this family
      App.saveStateSoon(); rerender();
    });
    // say why the list is short, instead of silently offering only the preset
    let why = '';
    if (M.connected && M.ipadapter_models === undefined) why = 'The app server is older than this page – restart run.bat to list your IP-Adapter files.';
    else if (M.connected && !files.length) why = 'No IP-Adapter files found in ComfyUI\'s models/ipadapter folder (or an "ipadapter:" entry in extra_model_paths.yaml). Put them there and press Refresh models.';
    else if (M.connected && M.ipadapter_file_loader === false) why = 'Using a chosen file needs the ComfyUI_IPAdapter_plus nodes IPAdapterModelLoader + CLIPVisionLoader.';
    const note = why ? App.el('div', { class: 'note warn' }, why) : null;
    if (usePreset) {
      return [sel, App.optionSelect(App.IPA_ENCODERS, obj[keys.enc], v => { obj[keys.enc] = v; }, 'Preset: image encoder / adapter type'), note].filter(Boolean);
    }
    if (!obj[keys.clipv]) obj[keys.clipv] = (S().ipa_model === obj[keys.ipa] && S().ipa_clip) || kindOf(obj[keys.ipa]);
    const cv = App.el('select', { class: 'ipasel', title: 'Image encoder the IP-Adapter was trained with. ViT-H / ViT-G: the app uses the matching file from models/clip_vision. Or pick a file yourself.' });
    const resolved = k => { const f = guessClip(k === '@vit-g' ? 'vit-g' : 'vit-h', cvs); return f ? ` (${f})` : ' – not found'; };
    cv.append(App.el('option', { value: '@vit-h' }, 'ViT-H' + resolved('@vit-h')), App.el('option', { value: '@vit-g' }, 'ViT-G' + resolved('@vit-g')));
    if (cvs.length) {
      const grp = App.el('optgroup', { label: 'Files in models/clip_vision' });
      for (const f of cvs) grp.append(App.el('option', { value: f }, f));
      cv.append(grp);
    }
    if (obj[keys.clipv] && !obj[keys.clipv].startsWith('@') && !cvs.includes(obj[keys.clipv])) cv.append(App.el('option', { value: obj[keys.clipv] }, obj[keys.clipv] + ' (missing)'));
    cv.value = obj[keys.clipv] || '@vit-h';
    cv.addEventListener('change', () => { obj[keys.clipv] = cv.value; S().ipa_clip = cv.value; App.saveStateSoon(); });
    const cvNote = !cvs.length && M.connected ? App.el('div', { class: 'note warn' }, 'No image encoders found in models/clip_vision (ViT-H: CLIP-ViT-H-14…, ViT-bigG: CLIP-ViT-bigG-14…).') : null;
    return [sel, cv, note, cvNote].filter(Boolean);
  };
  /* "ViT-G" for adapters trained with bigG (vit-g / bigG / NoobAI in the name), else "ViT-H". */
  function kindOf(file) { return /vit-?g|vitg|bigg|big-g|noob/i.test(String(file).replace(/_/g, '-')) ? '@vit-g' : '@vit-h'; }
  function guessClip(file, cvs) {
    const n = String(file).toLowerCase().replace(/_/g, '-');
    const g = /vit-g|vitg|bigg|big-g|noob/.test(n);
    return cvs.find(o => (g ? /bigg|big-g|vit-g|g-14|vision-g\b/ : /vit-h|h-14|vith|vision-h\b/).test(o.toLowerCase().replace(/_/g, '-').replace(/\.[a-z]+$/, ''))) || '';
  }

  /* ---------- model set presets ---------- */
  const PRESET_MODEL = ['family', 'model', 'clip', 'clip_type', 'vae'];
  const PRESET_SAMPLING = ['steps', 'cfg', 'sampler', 'scheduler', 'clip_skip', 'rescale_cfg', 'shift'];
  App.renderPresets = function (selected) {
    const sel = $('#selPreset'), names = Object.keys(App.presets).sort((a, b) => a.localeCompare(b));
    sel.textContent = '';
    sel.append(App.el('option', { value: '' }, names.length ? '— model sets —' : '— no saved model sets —'));
    for (const n of names) sel.append(App.el('option', { value: n }, n));
    sel.value = selected && App.presets[selected] ? selected : '';
    $('#btnPresetDel').disabled = !sel.value;
  };
  function applyPreset(name) {
    const pr = App.presets[name];
    if (!pr) return;
    rememberFamily();
    for (const k of PRESET_MODEL.concat(PRESET_SAMPLING)) if (pr[k] !== undefined) S()[k] = pr[k];
    if (Array.isArray(pr.loras)) S().loras = pr.loras.map(l => Object.assign({}, l));
    App.populateModels();
    App.renderPresets(name);
    App.saveStateSoon();
    const missing = [];
    const m = App.models, unet = App.fam().loader === 'unet';
    if (m.connected) {
      if (pr.model && !(unet ? m.unets : m.checkpoints).includes(pr.model)) missing.push(pr.model);
      if (unet && pr.clip && !m.clips.includes(pr.clip)) missing.push(pr.clip);
      if (pr.vae && !m.vaes.includes(pr.vae)) missing.push(pr.vae);
    }
    App.toast(missing.length ? `Loaded "${name}", but ComfyUI does not list: ${missing.join(', ')}` : `Loaded model set "${name}".`, missing.length ? 6000 : 2500);
  }
  function savePresetDialog() {
    const dlg = $('#dlgPreset'), s = S(), f = App.fam();
    $('#presetName').value = $('#selPreset').value || f.label;
    $('#presetSummary').textContent = [f.label, s.model, f.loader === 'unet' ? s.clip : null, s.vae || (f.loader === 'unet' ? null : 'VAE from checkpoint')].filter(Boolean).join('  ·  ');
    dlg.returnValue = '';
    dlg.onclose = () => {
      const name = $('#presetName').value.trim();
      if (dlg.returnValue !== 'ok' || !name) return;
      if (App.presets[name] && name !== $('#selPreset').value && !confirm(`Replace the existing model set "${name}"?`)) return;
      const pr = {};
      for (const k of PRESET_MODEL) pr[k] = s[k];
      if ($('#presetSampling').checked) for (const k of PRESET_SAMPLING) pr[k] = s[k];
      if ($('#presetLoras').checked) pr.loras = s.loras.map(l => Object.assign({}, l));
      App.presets[name] = pr;
      App.renderPresets(name); App.saveStateSoon();
      App.toast(`Saved model set "${name}".`, 2500);
    };
    dlg.showModal();
    $('#presetName').select();
  }

  /* ---------- bounding box fields ---------- */
  /* box W ⇄ H around its centre (portrait <-> landscape); Gen W / H follow in manual size mode */
  App.swapBox = function () {
    const b = App.bbox;
    if (b.w === b.h) { App.toast('The box is square – nothing to swap.', 1500); return; }
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    App.setBBox(cx - b.h / 2, cy - b.w / 2, b.h, b.w);
    const s = S();
    if (s.scale_mode === 'manual' && !s.gen_lock && s.gen_w && s.gen_h) { const t = s.gen_w; s.gen_w = s.gen_h; s.gen_h = t; showGen && showGen(); }
    App.toast(`Box ${App.bbox.w} × ${App.bbox.h}`, 1500);
  };
  App.refreshBBoxUI = function () {
    const b = App.bbox;
    $('#bbX').value = b.x; $('#bbY').value = b.y; $('#bbW').value = b.w; $('#bbH').value = b.h;
    if ($('#boxSizeO')) $('#boxSizeO').textContent = `${b.w} × ${b.h}`;
    if (S().scale_mode === 'manual' && S().gen_lock) { genFromScale(); showGen(); }
    updateVisibility();
  };

  function initViewer() {
    const dlg = $('#dlgImage');
    $('#viewClose').addEventListener('click', () => dlg.close());
    $('#viewImg').addEventListener('click', e => e.target.classList.toggle('actual'));
    dlg.addEventListener('click', e => { if (e.target === dlg || e.target.classList.contains('viewbody')) dlg.close(); });
  }

  const S_ = () => App.settings;
  App.initPanels = function () {
    App.initHeadSwap();
    initViewer();
    bindSettings();
    initGenSize();
    initDenoise();
    App.renderPresets();
    $('#selPreset').addEventListener('change', e => { if (e.target.value) applyPreset(e.target.value); else App.renderPresets(); });
    $('#btnPresetSave').addEventListener('click', savePresetDialog);
    $('#btnPresetDel').addEventListener('click', () => {
      const n = $('#selPreset').value;
      if (n && confirm(`Delete the model set "${n}"?`)) { delete App.presets[n]; App.renderPresets(); App.saveStateSoon(); }
    });
    for (const id of ['bbX', 'bbY', 'bbW', 'bbH']) {
      $('#' + id).addEventListener('change', () => {
        const b = App.bbox;
        let w = +$('#bbW').value || b.w, h = +$('#bbH').value || b.h, x = +$('#bbX').value, y = +$('#bbY').value;
        if (S_().box_lock && (id === 'bbW' || id === 'bbH')) {      // locked: the other side follows, around the centre
          if (id === 'bbW') h = w * b.h / b.w; else w = h * b.w / b.h;
          x = b.x + (b.w - w) / 2; y = b.y + (b.h - h) / 2;
        }
        App.setBBox(x, y, w, h);
      });
    }
    const showBoxLock = () => $('#boxLock').classList.toggle('on', !!S_().box_lock);
    $('#boxLock').addEventListener('click', () => { S_().box_lock = !S_().box_lock; showBoxLock(); App.saveStateSoon(); });
    showBoxLock();
    if (S_().scale_mode === 'auto') S_().scale_mode = 'none';      // the old "Auto" choice: the Native size button does that now
    $('#btnBoxDoc').addEventListener('click', () => App.boxAround(App.layers.filter(l => l.visible && l.type === 'raster')));
    $('#boxAspect').addEventListener('change', e => {
      const v = e.target.value, b = App.bbox; e.target.value = '';
      if (!v) return;
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      let w, h;
      const [a, c] = v.split(':').map(Number), k = Math.sqrt(b.w * b.h / (a * c)); w = a * k; h = c * k;
      const S = Math.max(App.GRID, +S_().snap || App.GRID);
      w = App.roundTo(w, S); h = App.roundTo(h, S);
      App.setBBox(cx - w / 2, cy - h / 2, w, h);
      App.toast(`Box ${App.bbox.w} × ${App.bbox.h}`, 1500);
    });
    for (const ev of ['input', 'change']) $('#arOpts').addEventListener(ev, () => setTimeout(renderAnimaRef));
    $('#btnBoxSwap').addEventListener('click', () => App.swapBox());
    $('#btnBoxSwap2').addEventListener('click', () => App.swapBox());
    // − / + around the image count
    for (const b of $$('.stepper .stp')) b.addEventListener('click', () => {
      const inp = $('#genCount'); inp.value = App.clamp((+inp.value || 1) + +b.dataset.d, 1, 64);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    $('#btnBoxNative').addEventListener('click', () => {
      const n = App.fam().native || 1024, b = App.bbox;
      App.setBBox(b.x + (b.w - n) / 2, b.y + (b.h - n) / 2, n, n);
    });
    $('#btnAddLora').addEventListener('click', e => { e.preventDefault(); S().loras.push({ name: '', weight: 1, enabled: true }); App.renderLoras(); });
    $('#btnAddRef').addEventListener('click', e => { e.preventDefault(); $('#fileRef').click(); });
    $('#fileRef').addEventListener('change', async e => {
      const l = e.target.files.length ? await App.dropPictures({ files: [...e.target.files], getData: () => '' }) : [];
      e.target.value = '';
      if (l.length) App.addRefs(l);
    });
    $('#btnRefresh').addEventListener('click', async e => {
      const btn = e.currentTarget, label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Rescanning…';
      await App.loadModels(true);
      btn.disabled = false; btn.textContent = label;
      const m = App.models, nw = m.new_models || [];
      App.toast(!m.connected ? 'ComfyUI is not reachable.'
        : `ComfyUI rescanned ${(m.rescanned || []).length || 'its'} model folders – ` + (nw.length ? `${nw.length} new: ${nw.slice(0, 4).map(s => s.split(': ')[1]).join(', ')}${nw.length > 4 ? ' …' : ''}` : 'no new models.'), 6000);
    });
  };
})();

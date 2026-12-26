/* Restoration tab: Qwen-Image 2.1 redraws a picture clean (noise, grain, blur, scratches, compression
   artifacts). The picture is image_1; the tab's reference pictures are image_2, image_3 … and the request
   says what each is for. Same view as the Upscale tab (before / after, live preview, results);
   the tab's state lives in its upscale object with method "qwen_restore". */
'use strict';
(function () {
  const U = () => App.upscale;
  const RESTORE_LORA = 'qwen-image-2.1-restore.safetensors';
  const TURBO_LORA = 'Qwen-Image-2.1-viggle-turbo-v0.3-6step-lora-r128.safetensors';
  App.RESTORE_PROMPT = 'Restore image_1: remove noise, grain, blur, scratches and compression artifacts and recover clean, sharp, natural detail. Keep the composition, people, faces, poses, text and colors of image_1 exactly.';
  const CHIPS = [
    'Remove the dust, scratches and cracks of the old print.',
    'Keep the natural film grain look, only remove the digital noise.',
    'Sharpen the out-of-focus parts without inventing new objects.',
    'Recover the faded colors, natural skin tones.',
  ];
  const REF_CHIPS = [
    n => `Use image_${n} as the reference for the faces and fine details.`,
    n => `Match the colors and lighting of image_${n}.`,
    n => `image_${n} is a sharper photo of the same person – keep their likeness.`,
  ];

  const byName = (list, f) => (list || []).find(n => n.replace(/\\/g, '/').split('/').pop().toLowerCase() === f.toLowerCase()) || '';
  const pick = (list, re) => (list || []).find(n => re.test(n)) || '';
  function optList(sel, list, value, first) {
    sel.textContent = '';
    if (first) sel.append(App.el('option', { value: '' }, first));
    for (const n of list || []) sel.append(App.el('option', { value: n }, n));
    if (value && !(list || []).includes(value)) sel.append(App.el('option', { value }, value + ' (missing)'));
    sel.value = value || '';
  }

  /* what a new Restoration tab starts with (kept in the tab's upscale object) */
  App.initRestoreState = function (u) {
    Object.assign(u, {
      method: 'qwen_restore', prompt: App.RESTORE_PROMPT, rs_refs: [], qdenoise: 1, work_mp: 2, steps: 0,
      keep_size: true, rs_keep_colors: 0, restore_weight: 1, turbo: true, rs_mode: 'tiled', rs_scale: 1, rs_tile_mp: 2, overlap: 128,
    });
    return u;
  };
  function ensure(u) {
    if (u.method !== 'qwen_restore' && u.method !== 'repair') App.initRestoreState(u);
    if (!Array.isArray(u.rs_refs)) u.rs_refs = [];
    if (u.work_mp == null) u.work_mp = 2;
    if (u.keep_size == null) u.keep_size = true;
    if (u.rs_keep_colors == null) u.rs_keep_colors = 0;
    if (!u.rs_mode) u.rs_mode = 'tiled';
    if (u.rs_scale == null) u.rs_scale = 1;
    if (u.rs_tile_mp == null) u.rs_tile_mp = 2;
  }
  const MODE_NOTE = {
    tiled: 'The picture is cut into overlapping tiles; each tile is redrawn clean (it is image_1 of its own run, your references stay image_2 …) and the tiles are blended – full detail for large pictures.',
    single: 'One run for the whole picture at the Work MP size – quick, fine for small and medium pictures.',
  };

  App.renderRestore = function () {
    const u = U(); if (!u || App.mode() !== 'restore') return;
    ensure(u);
    $('#rsTool').value = u.method;
    for (const e of $$('#rsPanel [data-rstool]')) e.classList.toggle('modehide', e.dataset.rstool !== u.method);
    if (u.method === 'repair') { App.renderRepair(); return; }
    const m = App.models;
    if (!u._restorePicked) u.restore_lora = byName(m.loras, RESTORE_LORA) || pick(m.loras, /qwen.*restore|restore/i) || u.restore_lora || '';
    if (!u._turboPicked) u.turbo_lora = byName(m.loras, TURBO_LORA) || u.turbo_lora || pick(m.loras, /qwen.*turbo|turbo.*qwen/i) || pick(m.loras, /turbo/i);
    optList($('#rsLora'), m.loras, u.restore_lora, 'None');
    u.restore_weight = App.clamp(u.restore_weight == null ? 1 : +u.restore_weight || 0, 0, 1); u.turbo_weight = App.clamp(u.turbo_weight == null ? 1 : +u.turbo_weight || 0, 0, 1);
    if ($('#rsLoraW') !== document.activeElement) $('#rsLoraW').value = u.restore_weight;
    $('#rsLoraWR').value = u.restore_weight;
    $('#rsTurbo').checked = !!u.turbo;
    optList($('#rsTurboLora'), m.loras, u.turbo_lora, '— choose —');
    if (u.turbo_weight == null) u.turbo_weight = 1;
    if ($('#rsTurboW') !== document.activeElement) $('#rsTurboW').value = u.turbo_weight;
    $('#rsTurboWR').value = u.turbo_weight;
    $('#rsTurboLoraWrap').classList.toggle('modehide', !u.turbo);
    $('#rsDenoise').value = u.qdenoise; if ($('#rsDenoiseN') !== document.activeElement) $('#rsDenoiseN').value = (+u.qdenoise).toFixed(2);
    $('#rsMp').value = u.work_mp;
    $('#rsMode').value = u.rs_mode; $('#rsModeNote').textContent = MODE_NOTE[u.rs_mode];
    for (const e of $$('#rsPanel [data-rs]')) e.classList.toggle('modehide', e.dataset.rs !== u.rs_mode);
    $('#rsDescribe').checked = !!u.rs_describe;
    $('#rsScale').value = u.rs_scale; $('#rsTileMp').value = u.rs_tile_mp; $('#rsOverlap').value = u.overlap;
    $('#rsSteps').value = u.steps; $('#rsSteps').placeholder = u.turbo ? '8' : '25';
    $('#rsKeepSize').checked = u.keep_size !== false;
    $('#rsKeep').value = u.rs_keep_colors; $('#rsKeepO').textContent = (+u.rs_keep_colors).toFixed(2);
    if ($('#rsPrompt') !== document.activeElement) $('#rsPrompt').value = u.prompt || '';
    $('#rsPrompt').placeholder = App.RESTORE_PROMPT;
    renderRefs(); renderChips(); planSoon();
  };

  /* ---------- reference pictures: image_2, image_3 … ---------- */
  function renderRefs() {
    const u = U(), box = $('#rsRefs'); box.textContent = '';
    if (!u.rs_refs.length) box.append(App.el('div', { class: 'muted rsempty' }, 'No references – the picture alone is restored. Add e.g. a sharper photo of the same face, or a picture with the right colours.'));
    let n = 2;
    u.rs_refs.forEach((r, i) => {
      const on = r.on !== false, slot = on ? n++ : null;
      const t = App.el('div', { class: 'rsref' + (on ? '' : ' off'), title: (r.name || 'reference') + (on ? `\nimage_${slot} in the request` : '\nswitched off – not sent') + '\nClick: on / off · double-click: view' });
      t.append(App.el('img', { src: r.src, alt: '' }), App.el('span', { class: 'rslbl' }, on ? `image_${slot}` : 'off'));
      const x = App.el('button', { class: 'rsx', title: 'Remove' }, '×');
      x.addEventListener('click', e => { e.stopPropagation(); u.rs_refs.splice(i, 1); changed(); });
      t.append(x);
      t.addEventListener('click', () => { r.on = !on; changed(); });
      t.addEventListener('dblclick', e => { e.preventDefault(); r.on = on; App.viewImage(r.src, r.name || 'reference'); });
      box.append(t);
    });
  }
  function renderChips() {
    const u = U(), box = $('#rsChips'); box.textContent = '';
    const nRefs = u.rs_refs.filter(r => r.on !== false).length;
    const list = [...CHIPS];
    for (let k = 2; k < 2 + Math.min(nRefs, 3); k++) list.push(REF_CHIPS[(k - 2) % REF_CHIPS.length](k));
    for (const t of list) {
      const c = App.el('button', { class: 'chip', title: 'Add this sentence to the request' }, t);
      c.addEventListener('click', e => {
        e.preventDefault();
        const ta = $('#rsPrompt'), v = ta.value.trim();
        if (v.includes(t)) return;
        ta.value = v ? v + ' ' + t : t;
        U().prompt = ta.value; App.saveStateSoon();
      });
      box.append(c);
    }
  }
  function changed() { App.saveStateSoon(); renderRefs(); renderChips(); planSoon(); }

  /* references are kept small (Qwen looks at them at about 1 MP anyway) so the tab / session stays light */
  async function shrink(src) {
    const im = await App.loadImage(src);
    const k = Math.min(1, 1536 / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.92);
  }
  App.addRestoreRef = async function (src, name) {
    const u = U(); ensure(u);
    if (u.rs_refs.length >= 15) { App.toast('At most 15 reference pictures (image_2 … image_16).'); return; }
    try { u.rs_refs.push({ src: await shrink(src), name: name || 'reference', on: true }); }
    catch (e) { App.toast(e.message); return; }
    changed();
  };

  /* ---------- size plan ---------- */
  let planTimer = 0;
  function planSoon() { clearTimeout(planTimer); planTimer = setTimeout(plan, 150); }
  async function plan() {
    const u = U();
    if (!u || App.mode() !== 'restore' || u.method === 'repair') return;
    // right under the size fields of the mode in use (Tile MP / Overlap, or Work MP)
    const at = (u.rs_mode === 'tiled' ? $('#rsOverlap') : $('#rsMp')).closest('label');
    if (at.nextElementSibling !== $('#rsPlan')) at.after($('#rsPlan'));
    if (!u.source) { $('#rsPlan').textContent = ''; return; }
    try {
      const r = await App.api('/api/upscale/plan', { w: u.src_w, h: u.src_h, family: 'qwen21', upscale: { method: 'qwen_restore', work_mp: u.work_mp,
        keep_size: u.keep_size, rs_mode: u.rs_mode, rs_scale: u.rs_scale, rs_tile_mp: u.rs_tile_mp, overlap: u.overlap } });
      const p = r.plan; if (!p) return;
      const refs = u.rs_refs.filter(x => x.on !== false).length, tiles = p.cols * p.rows, tiled = u.rs_mode === 'tiled';
      const steps = +u.steps || (u.turbo ? 8 : 25);
      $('#rsPlan').innerHTML = App.planHTML((tiled
          ? `Refines at ${p.w} × ${p.h} in ${tiles} tile${tiles > 1 ? 's' : ''} (${p.cols} × ${p.rows}) of ${p.tile_w} × ${p.tile_h}`
          : `Works at ${p.w} × ${p.h}`)
        + (p.final_w !== p.w || p.final_h !== p.h ? `, result ${p.final_w} × ${p.final_h}` : '') + '. '
        + `${steps} steps${tiled && tiles > 1 ? ' per tile' : ''} · image_1 = ${tiled ? 'the tile' : 'the picture'}`
        + (refs ? ` + ${refs} reference${refs > 1 ? 's' : ''} (image_2${refs > 1 ? ` … image_${refs + 1}` : ''})` : '') + '.'
        + (tiled && u.rs_describe ? ` First ${tiles} vision-model description${tiles > 1 ? 's' : ''} (or the saved ones).` : ''));
    } catch (e) { $('#rsPlan').textContent = ''; }
  }

  App.initRestore = function () {
    const u = () => U();
    const save = () => App.saveStateSoon();
    App.bindSeedCfg('rs', () => App.upscale, () => App.renderUpscale(), save);
    $('#rsPick').addEventListener('click', () => $('#fileUp').click());
    $('#rsSrcThumb').addEventListener('click', () => $('#fileUp').click());
    $('#rsFromCanvas').addEventListener('click', () => $('#upFromCanvas').click());
    $('#rsAddRef').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); $('#fileRsRef').click(); });
    $('#fileRsRef').addEventListener('change', async e => {
      const fs = Array.from(e.target.files); e.target.value = '';
      for (const f of fs) await App.addRestoreRef(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
    });
    $('#rsRefFromCanvas').addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation();
      const t = App.tabById(App.lastCanvasTab) || App.tabs.find(x => x.mode === 'canvas');
      if (!t) { App.toast('There is no Canvas tab.'); return; }
      const src = App.withTab(t.id, () => { const c = App.boxPicture(App.bbox); return c ? c.toDataURL('image/png') : null; });
      if (!src) { App.toast(`Nothing visible inside the box in "${t.name}".`); return; }
      App.addRestoreRef(src, `${t.name} box`);
    });
    const refs = $('#rsRefs');
    refs.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); refs.classList.add('over'); });
    refs.addEventListener('dragleave', () => refs.classList.remove('over'));
    refs.addEventListener('drop', async e => {
      e.preventDefault(); e.stopPropagation(); refs.classList.remove('over');
      for (const f of Array.from(e.dataTransfer.files).filter(x => x.type.startsWith('image/'))) await App.addRestoreRef(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
    });
    // the source picture can be dropped anywhere else on the panel
    $('#rsPanel').addEventListener('dragover', e => e.preventDefault());
    $('#rsPanel').addEventListener('drop', async e => {
      e.preventDefault();
      const f = Array.from(e.dataTransfer.files).find(x => x.type.startsWith('image/'));
      if (f) App.setUpscaleSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
    });
    $('#rsPrompt').addEventListener('input', e => { u().prompt = e.target.value; save(); });
    $('#rsLora').addEventListener('change', e => { u().restore_lora = e.target.value; u()._restorePicked = true; save(); });
    App.numSlider('#rsLoraW', '#rsLoraWR', v => { u().restore_weight = v; save(); }, 1);
    $('#rsTurbo').addEventListener('change', e => { u().turbo = e.target.checked; App.renderRestore(); save(); });
    App.numSlider('#rsTurboW', '#rsTurboWR', v => { u().turbo_weight = v; save(); }, 1);
    $('#rsTurboLora').addEventListener('change', e => { u().turbo_lora = e.target.value; u()._turboPicked = true; save(); });
    $('#rsDenoise').addEventListener('input', e => { u().qdenoise = Math.round(+e.target.value * 20) / 20; $('#rsDenoiseN').value = u().qdenoise.toFixed(2); save(); });
    $('#rsDenoiseN').addEventListener('input', e => { const v = parseFloat(e.target.value); if (!isNaN(v)) { u().qdenoise = App.clamp(v, 0.01, 1); $('#rsDenoise').value = u().qdenoise; save(); } });
    $('#rsDenoiseN').addEventListener('change', () => { $('#rsDenoiseN').value = (+u().qdenoise).toFixed(2); });
    $('#rsMp').addEventListener('input', e => { const v = +e.target.value; if (v > 0) { u().work_mp = App.clamp(v, 0.5, 4); planSoon(); save(); } });
    $('#rsMode').addEventListener('change', e => { u().rs_mode = e.target.value; App.renderRestore(); save(); });
    $('#rsScale').addEventListener('input', e => { const v = +e.target.value; if (v > 0) { u().rs_scale = App.clamp(v, 1, 2); planSoon(); save(); } });
    $('#rsTileMp').addEventListener('input', e => { const v = +e.target.value; if (v > 0) { u().rs_tile_mp = App.clamp(v, 0.5, 4); planSoon(); save(); } });
    $('#rsOverlap').addEventListener('input', e => { u().overlap = App.clamp(Math.round(+e.target.value || 0), 0, 512); planSoon(); save(); });
    $('#rsSteps').addEventListener('input', e => { u().steps = Math.max(0, Math.round(+e.target.value || 0)); planSoon(); save(); });
    $('#rsDescribe').addEventListener('change', e => { u().rs_describe = e.target.checked; planSoon(); save(); });
    $('#rsKeepSize').addEventListener('change', e => { u().keep_size = e.target.checked; planSoon(); save(); });
    $('#rsKeep').addEventListener('input', e => { u().rs_keep_colors = +e.target.value; $('#rsKeepO').textContent = (+e.target.value).toFixed(2); save(); });
  };
})();

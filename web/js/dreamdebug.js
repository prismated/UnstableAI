/* Dream Debug tab (only with "dreamdebug": true in config.json): Dream's prompt expansion step by step.
   1 · Request + up to 5 pictures (the vision model describes them)  2 · Draft prompt (expanded and polished)
   3 · Result. Creativity / Randomness show the real sampling values they send. */
(() => {
  const $ = s => document.querySelector(s);
  const short = n => String(n).split(/[\\/]/).pop();
  const MAX = 5;
  let info = { describe: '', expand: '' }, busy = false, poll = null;

  App.dreamDebug = !!App.dreamDebug;
  const D = () => {
    const u = App.upscale || (App.upscale = App.defaultUpscale());
    const d = u.dd || (u.dd = {});
    const dflt = { llm: '', engine: '', gpu: false, style: 'natural', helper: false, creativity: 0.5, randomness: 0.5,
                   seed: 0, random_seed: true, tokens: 1500, tidy: true, request: '', draft: '', result: '', images: [],
                   describe: '', expand: '', user: '', log: '' };
    for (const k in dflt) if (d[k] === undefined) d[k] = dflt[k];
    return d;
  };
  const save = () => App.saveStateSoon && App.saveStateSoon();

  /* the same formula as app/dream_debug.py sampling() */
  function sampling(c, r) {
    return { temperature: c <= 0 ? 0 : +(0.1 + 1.4 * c).toFixed(2), top_p: +(0.5 + 0.5 * r).toFixed(2),
             top_k: Math.round(5 + 95 * r), min_p: +(0.1 - 0.09 * r).toFixed(3) };
  }
  function showParams() {
    const d = D(), s = sampling(d.creativity, d.randomness);
    $('#ddCreO').textContent = `${Math.round(d.creativity * 100)} % · ` + (d.helper ? 'not sent (Prompt Helper call)' : s.temperature === 0 ? 'temperature 0 (greedy)' : `temperature ${s.temperature}`);
    $('#ddRandO').textContent = `${Math.round(d.randomness * 100)} % · ` + (d.helper || s.temperature === 0 ? 'not used' : `top_p ${s.top_p} · top_k ${s.top_k} · min_p ${s.min_p}`);
  }

  function fillLlm() {
    const d = D(), sel = $('#ddLlm'), meta = App.models.gguf_meta || {};
    // for now: only Gemma GGUFs, on llama.cpp
    const clips = [];
    const ggufs = Object.keys(meta).filter(n => meta[n].llm !== false && /gemma/i.test(meta[n].arch + ' ' + n))
      .sort((a, b) => (!meta[a].mmproj - !meta[b].mmproj) || (!/gemma[-_ ]?4/i.test(a) - !/gemma[-_ ]?4/i.test(b)) || a.localeCompare(b));
    if (d.llm && !ggufs.includes(d.llm)) d.llm = '';
    d.engine = 'llama';
    sel.textContent = '';
    sel.append(App.el('option', { value: '' }, ggufs.length ? `Auto (${short(ggufs[0])})` : 'No Gemma GGUF found'));
    const grp = (t, l, lab) => { if (!l.length) return; const g = App.el('optgroup', { label: t }); for (const n of l) g.append(App.el('option', { value: n, title: n }, lab ? lab(n) : short(n))); sel.append(g); };
    grp('safetensors (ComfyUI)', clips);
    grp('Gemma (llama.cpp)', ggufs, n => short(n) + (meta[n].mmproj ? ' · sees pictures' : ' · text only'));
    if (d.llm && ![...sel.options].some(o => o.value === d.llm)) sel.append(App.el('option', { value: d.llm }, short(d.llm) + ' (not found)'));
    sel.value = d.llm;
    const gm = meta[d.llm || ggufs[0]];
    $('#ddEngRow').hidden = true;                                           // llama.cpp only, for now
    $('#ddEngine').value = d.engine || 'comfy';
    $('#ddGpuRow').hidden = !gm;
    $('#ddGpu').checked = !!d.gpu;
  }

  function renderPics() {
    const d = D(), box = $('#ddPics');
    box.textContent = '';
    d.images.forEach((im, i) => {
      const x = App.el('button', { class: 'mini ddx', title: 'Remove this picture' }, '×');
      x.addEventListener('click', () => { d.images.splice(i, 1); renderPics(); save(); });
      const ta = App.el('textarea', { rows: 6, placeholder: 'Not described yet – Describe, or write it yourself', spellcheck: false });
      ta.value = im.desc || '';
      ta.addEventListener('input', () => { im.desc = ta.value; save(); });
      box.append(App.el('div', { class: 'ddpic' },
        App.el('div', { class: 'ddthumb' }, App.el('img', { src: im.src, alt: '' }), x,
          App.el('span', { class: 'ddnum' }, String(i + 1))), ta));
    });
    if (d.images.length < MAX) {
      const add = App.el('button', { class: 'ddadd', title: 'Add pictures (or drop / paste them here)' }, '+ picture');
      add.addEventListener('click', pick);
      box.append(add);
    }
    $('#ddPicInfo').textContent = `${d.images.length} / ${MAX}`;
  }
  function addFiles(files) {
    const d = D();
    for (const f of [...files].filter(f => /^image\//.test(f.type)).slice(0, MAX - d.images.length)) {
      const r = new FileReader();
      r.onload = () => { if (D().images.length < MAX) { D().images.push({ src: r.result, desc: '' }); renderPics(); save(); } };
      r.readAsDataURL(f);
    }
  }
  function pick() {
    const inp = App.el('input', { type: 'file', accept: 'image/*', multiple: true });
    inp.addEventListener('change', () => addFiles(inp.files));
    inp.click();
  }

  App.renderDreamDebug = function () {
    if (App.mode() !== 'dreamdebug') return;
    const d = D();
    fillLlm();
    $('#ddStyle').value = d.style; $('#ddHelper').checked = !!d.helper; $('#ddTidy').checked = d.tidy !== false;
    $('#ddCre').value = d.creativity; $('#ddRand').value = d.randomness;
    $('#ddSeed').value = d.seed; $('#ddRndSeed').checked = !!d.random_seed; $('#ddSeed').disabled = !!d.random_seed;
    $('#ddTokens').value = d.tokens;
    for (const k of ['request', 'draft', 'result']) { const e = $('#dd_' + k); if (e !== document.activeElement) e.value = d[k] || ''; }
    $('#ddDescribeTxt').value = d.describe || info.describe || '';
    $('#ddExpandTxt').value = d.expand || info.expand || '';
    $('#ddUser').value = d.user || '';
    $('#ddLog').value = d.log || '';
    showParams();
    renderPics();
    setBusy(busy);
  };

  function setBusy(on, note) {
    busy = on;
    for (const b of ['#ddRunAll', '#ddDescribe', '#ddExpand']) $(b).disabled = on;
    $('#ddStop').hidden = !on;
    if (note !== undefined) $('#ddStatus').textContent = note;
  }
  async function refreshDefaults() {
    const d = D();
    try { info = await App.api(`/api/dream/debug?style=${encodeURIComponent(d.style)}&creativity=${d.creativity}`); } catch (e) { /* offline */ }
    if (!d.expand) $('#ddExpandTxt').value = info.expand || '';
    if (!d.describe) $('#ddDescribeTxt').value = info.describe || '';
  }

  async function run(step) {
    const d = D();
    if (busy) return;
    if (d.random_seed) { d.seed = Math.floor(Math.random() * 2 ** 31); $('#ddSeed').value = d.seed; }
    setBusy(true, step === 'describe' ? 'Describing the pictures…' : step === 'expand' ? 'Expanding the draft…' : 'Describing, then expanding…');
    poll = setInterval(async () => {
      try { const p = (await App.api('/api/dream/debug')).progress; if (p.running && p.node) $('#ddStatus').textContent = p.node + (p.max ? ` · ${p.step} / ${p.max}` : '') + '…'; } catch (e) { /* ignore */ }
    }, 800);
    const t0 = performance.now();
    try {
      const r = await App.api('/api/dream/debug', {
        step, llm: d.llm, engine: d.engine, gpu: d.gpu, style: d.style, helper: d.helper, tidy: d.tidy !== false,
        creativity: d.creativity, randomness: d.randomness, seed: d.seed, tokens: d.tokens,
        request: d.request, draft: d.draft, images: d.images.map(i => ({ src: i.src, desc: step === 'describe' ? '' : i.desc })),
        describe: d.describe || '', expand: d.expand || '',
      });
      (r.descs || []).forEach((t, i) => { if (d.images[i] && (step === 'describe' || !d.images[i].desc)) d.images[i].desc = t; });
      if (r.result !== undefined) d.result = r.result;
      if (r.user !== undefined) d.user = 'SYSTEM:\n' + r.system + '\n\nUSER:\n' + r.user + '\n\nRAW ANSWER:\n' + (r.raw || '');
      const p = r.params || {};
      d.log = `${new Date().toLocaleTimeString()} · ${r.model}${r.vision ? ' (sees pictures)' : ' (text only)'} · seed ${r.seed}` +
        (Object.keys(p).length ? ` · temperature ${p.temperature} · top_p ${p.top_p} · top_k ${p.top_k} · min_p ${p.min_p}` : ' · Prompt Helper call (no sampling options)') +
        '\n' + (r.steps || []).map(s => '  ' + s).join('\n') + '\n\n' + (d.log || '');
      setBusy(false, `Done in ${((performance.now() - t0) / 1000).toFixed(1)} s.`);
    } catch (e) {
      setBusy(false, '⚠ ' + e.message);
    } finally {
      clearInterval(poll);
      save();
      App.renderDreamDebug();
    }
  }

  App.initDreamDebug = async function () {
    App.dreamDebug = !!(App.flags || {}).dreamdebug;
    const d = () => D();
    $('#ddLlm').addEventListener('change', e => { d().llm = e.target.value; d().engine = ''; fillLlm(); save(); });
    $('#ddEngine').addEventListener('change', e => { d().engine = e.target.value; fillLlm(); save(); });
    $('#ddGpu').addEventListener('change', e => { d().gpu = e.target.checked; save(); });
    $('#ddStyle').addEventListener('change', async e => { d().style = e.target.value; save(); if (!d().expand) await refreshDefaults(); });
    $('#ddHelper').addEventListener('change', e => { d().helper = e.target.checked; showParams(); save(); });
    $('#ddTidy').addEventListener('change', e => { d().tidy = e.target.checked; save(); });
    $('#ddCre').addEventListener('input', e => { d().creativity = +e.target.value; showParams(); save(); });
    $('#ddCre').addEventListener('change', () => { if (!d().expand) refreshDefaults(); });
    $('#ddRand').addEventListener('input', e => { d().randomness = +e.target.value; showParams(); save(); });
    $('#ddSeed').addEventListener('change', e => { d().seed = Math.max(0, parseInt(e.target.value, 10) || 0); save(); });
    $('#ddRndSeed').addEventListener('change', e => { d().random_seed = e.target.checked; $('#ddSeed').disabled = e.target.checked; save(); });
    $('#ddTokens').addEventListener('change', e => { d().tokens = Math.max(60, Math.min(4096, parseInt(e.target.value, 10) || 600)); save(); });
    for (const k of ['request', 'draft', 'result']) $('#dd_' + k).addEventListener('input', e => { d()[k] = e.target.value; save(); });
    $('#ddDescribeTxt').addEventListener('input', e => { d().describe = e.target.value === info.describe ? '' : e.target.value; save(); });
    $('#ddExpandTxt').addEventListener('input', e => { d().expand = e.target.value === info.expand ? '' : e.target.value; save(); });
    $('#ddDescribeReset').addEventListener('click', () => { d().describe = ''; $('#ddDescribeTxt').value = info.describe; save(); });
    $('#ddExpandReset').addEventListener('click', async () => { d().expand = ''; await refreshDefaults(); save(); });
    $('#ddRunAll').addEventListener('click', () => run('all'));
    $('#ddDescribe').addEventListener('click', () => run('describe'));
    $('#ddExpand').addEventListener('click', () => run('expand'));
    $('#ddStop').addEventListener('click', () => App.api('/api/dream/debug/cancel', {}).catch(() => {}));
    $('#ddCopy').addEventListener('click', async () => {
      const t = d().result || '';
      try { await navigator.clipboard.writeText(t); } catch (e) { const ta = $('#dd_result'); ta.select(); document.execCommand('copy'); }
      App.toast('Result copied.', 1500);
    });
    $('#ddToDraft').addEventListener('click', () => { d().draft = d().result || ''; $('#dd_draft').value = d().draft; save(); });
    $('#ddClearLog').addEventListener('click', () => { d().log = ''; $('#ddLog').value = ''; save(); });
    const zone = $('#ddView');
    zone.addEventListener('dragover', e => { if (App.mode() === 'dreamdebug') e.preventDefault(); });
    zone.addEventListener('drop', e => { if (App.mode() !== 'dreamdebug') return; e.preventDefault(); addFiles(e.dataTransfer.files); });
    document.addEventListener('paste', e => {
      if (App.mode() !== 'dreamdebug' || /textarea|input/i.test((document.activeElement || {}).tagName || '')) return;
      const fs = [...(e.clipboardData || {}).files || []]; if (fs.length) { e.preventDefault(); addFiles(fs); }
    });
    await refreshDefaults();
  };
})();

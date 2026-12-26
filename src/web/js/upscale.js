/* Upscale tab.
   - Tiled redraw with the tab's SDXL / Illustrious / Anima model: the picture is enlarged (lanczos or an
     upscale model), cut into overlapping tiles, every tile is redrawn at the chosen denoise (optionally
     guided by Canny, AnyTest or Union Pro ControlNets fed with the tile itself) and the tiles are blended.
   - Qwen-Image 2.1 2K upscale: one pass, the picture is the reference image (image_1).
   - Qwen-Image 2.1 tiled upscale: the core-nodes workflow - each tile is its own reference, Restore LoRA,
     colours matched per tile.
   - SeedVR2: one step, no prompt; its own node pack and models (the tab's model, LoRAs and prompt are not used).
   - AI upscaler (ESRGAN and similar): enhance.js.
   Qwen Turbo = Turbo LoRA + 8 steps; off = 25 steps. */
'use strict';
(function () {
  const U = () => App.upscale;
  const isQwen = m => m === 'qwen_2k' || m === 'qwen_tiled' || m === 'qwen_tiled_llm' || m === 'qwen_restore';
  const isH3 = m => m === 'h3_x' || m === 'h3_tiled';                       // MiniMax H3 Image one pass (experimental)
  const isSv = m => m === 'seedvr2', isAi = m => m === 'aiup';
  const isReq = m => isQwen(m) || isH3(m);              // methods with their own panel and Request
  const DEFAULT_PROMPT = {
    qwen_2k: 'Enhance this image to high resolution while preserving the original composition, lighting, and atmosphere. Image can be illustration or real photo, keep the original input style.',
    qwen_tiled: 'Restore the photo: remove blur, noise and compression artifacts and recover sharp, natural detail, keeping the same composition, people and colors.',
    h3_tiled: 'Enhance <Picture 1> to high resolution: recover sharp, natural fine detail and clean textures while keeping the composition, people, faces, poses, text, colors, lighting and style of <Picture 1> exactly.',
    h3_x: 'Enhance <Picture 1> to high resolution: recover sharp, natural fine detail and clean textures while keeping the composition, people, faces, poses, text, colors, lighting and style of <Picture 1> exactly.',
  };
  DEFAULT_PROMPT.qwen_tiled_llm = DEFAULT_PROMPT.qwen_tiled;
  const DESCRIBE = {
    qwen: 'Describe what this image crop shows: the kind of image (photo, painting, illustration, 3D render ...), the subjects and objects, materials and textures, colours, lighting and any readable text. Describe only what is visible - no instructions, no quality words, no guessing about what lies outside the crop. Factual and concise, one paragraph.',
    tags: "List what is visible in this image crop as Danbooru-style tags: lowercase, comma-separated, underscores replaced by spaces, most important first. Include subjects, hair, clothing, objects, materials, background and lighting, e.g. '1girl, long hair, red dress, window, sunlight, wooden floor'. Only tags - no sentences, no numbering, no explanation.",
    simple: 'Describe this image crop in very simple English: two or three short sentences with common words. Say what is there, its colours and the light. No fancy words, no guessing beyond the crop.',
  };
  const DESCRIBE_TOKENS = { qwen: 160, tags: 60, simple: 80 };
  const STYLE_NOTE = {
    qwen: 'First a vision model describes every tile; then each tile is redrawn with the Request above plus its own description.',
    tags: 'SDXL: each tile gets Danbooru-style tags (e.g. "1girl, red dress, window, sunlight") appended to your positive prompt.',
    simple: 'Anima: each tile gets two or three very simple sentences (its small Qwen3 0.6B encoder reads plain words best), added after your positive prompt.',
  };
  // how the caption is written: Qwen's own wording, SDXL tags, or plain sentences for Anima's tiny encoder
  function descStyle(u) {
    if (isQwen(u.method) || isH3(u.method)) return 'qwen';
    const f = (App.models && App.models.families || {})[App.settings.family] || {};
    return (f.features || {}).clip_skip ? 'tags' : 'simple';
  }
  /* saved tile descriptions belong to one picture + describe settings (the tile grid is checked by the server) */
  function hashStr(t) {
    let h = 2166136261 >>> 0; const n = t.length, step = Math.max(1, Math.floor(n / 4096));
    for (let i = 0; i < n; i += step) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return (h >>> 0).toString(36) + ':' + n;
  }
  function descKey(u) {
    const st = descStyle(u);
    return [hashStr(u.source || ''), st, u.llm_clip || '', u.llm_tokens || DESCRIBE_TOKENS[st], (u.llm_prompt || '').trim()].join('|');
  }
  function savedFor(u) {
    const d = u.desc_saved;
    return d && d.key === descKey(u) && Array.isArray(d.list) && d.list.length ? d : null;
  }
  const visionLike = n => /qwen3[-_]?vl|qwen2\.5.*vl|(^|[_\-.])vl([_\-.]|$)/i.test(n.split(/[\\/]/).pop());
  const NOTES = {
    aiup: 'Enlarges with a small fixed network, or with Kandinsky ImageSR. No prompt, no seed. The model, LoRAs and prompt of this tab are not used. Transparency is kept.',
    seedvr2: 'Restores and enlarges the picture in one step, without a prompt: fine detail is added, the picture itself stays. The model, LoRAs and prompt of this tab are not used. Transparency is kept.',
    tiled: 'Uses the model, LoRAs, prompt and sampler of this tab. Denoise 0.3–0.45 adds detail without changing the picture; a ControlNet keeps it closer to the source at higher denoise.',
    qwen_2k: 'One pass at about 2K (the picture is plugged in as image_1, at most 4× its side). Needs the Qwen-Image 2.1 family below.',
    qwen_tiled_llm: 'Like the tiled upscale, but first a vision model (Qwen3-VL – Qwen-Image 2.1\'s own text encoder) describes every tile, and each tile is redrawn with the Request plus its description – more faithful detail for what each part really shows.',
    h3_x: 'Experimental: MiniMax H3 Image redraws the whole picture in one pass at the Result MP (20 MP like the community workflow) – the picture is <Picture 1>, LCM sampler with per-step noise, 6 steps. Needs the MiniMax H3 family; very slow and VRAM-hungry at 20 MP. The prompt enhancer is optional (below).',
    h3_tiled: 'Experimental: the picture is enlarged to the Result MP and cut into tiles of about Tile MP (4 or more – MiniMax H3 is weak below); every tile is <Picture 1> in turn, redrawn as in the 20 MP workflow (LCM, 6 steps), colour-matched to its part of the source and blended. The prompt enhancer runs once per tile.',
    qwen_tiled: 'Redraws tile by tile with each tile as its own reference (Restore LoRA), then blends the tiles. A small picture is redrawn at up to 8× its megapixels and enlarged the plain way after that.',
  };

  const RESTORE_LORA = 'qwen-image-2.1-restore.safetensors';                              // Qwen tiled-upscale workflow
  const TURBO_LORA = 'Qwen-Image-2.1-viggle-turbo-v0.3-6step-lora-r128.safetensors';      // "Fast" in the same workflow
  const byName = (list, f) => (list || []).find(n => n.replace(/\\/g, '/').split('/').pop().toLowerCase() === f.toLowerCase()) || '';
  function pick(list, re) { return (list || []).find(n => re.test(n)) || ''; }
  function optList(sel, list, value, first) {
    sel.textContent = '';
    if (first) sel.append(App.el('option', { value: '' }, first));
    for (const n of list || []) sel.append(App.el('option', { value: n }, n));
    if (value && !(list || []).includes(value)) sel.append(App.el('option', { value }, value + ' (missing)'));
    sel.value = value || '';
  }
  function cnModels() {
    const m = App.models;
    return App.settings.family === 'anima' ? (m.model_patches || []) : (m.controlnets || []);
  }
  function cnGuess(type) {
    const list = cnModels();
    return type === 'canny' ? pick(list, /canny/i) : type === 'anytest' ? pick(list, /any.?test/i) : type === 'union' ? pick(list, /union|promax/i) : '';
  }

  App.renderUpscale = function () {
    const u = U(); if (!u) return;
    const restore = App.mode() === 'restore';
    const qwenNow = (App.mode() === 'upscale' && isReq(u.method)) || (restore && u.method !== 'repair');
    // the regular Prompt / Sampling sections only matter for the tiled SDXL-type redraw
    const svNow = App.mode() === 'upscale' ? isSv(u.method) || isAi(u.method) : restore && u.method === 'repair';
    $('#promptSec').classList.toggle('modehide', qwenNow || svNow);
    $('#samplingSec').classList.toggle('modehide', qwenNow || svNow);
    for (const id of ['#selFamily', '#btnAddLora']) $(id).closest('details').classList.toggle('svhide', svNow);     // SeedVR2 has its own models
    if (restore) {             // Restoration tab: its own panel, the same view
      $('#upEmpty').textContent = 'Choose a picture to restore – drop it here, paste it (Ctrl+V), or take it from a Canvas bounding box.';
      $('#upAgain').title = 'Restore the result again (use it as the new source)';
      App.renderRestore(); renderSource(); renderResult();
      return;
    }
    if (App.mode() !== 'upscale') return;
    $('#upEmpty').textContent = 'Choose a picture to upscale – drop it here, paste it (Ctrl+V), or send one from a Canvas or Generate tab.';
    $('#upAgain').title = 'Upscale the result again (use it as the new source)';
    const m = App.models;
    $('#upMethod').value = u.method;
    $('#upMethodNote').textContent = NOTES[u.method] + (m.connected && !m.tiling && u.method !== 'qwen_2k' && !isH3(u.method) && !isSv(u.method) && !isAi(u.method) ? ' – This ComfyUI has no SplitImageToTileList / ImageMergeTileList yet: update ComfyUI.' : '');
    for (const e of $$('#upPanel [data-up]')) {
      const want = e.dataset.up;
      e.classList.toggle('modehide', !(want === 'tiled' ? !isReq(u.method) && !isSv(u.method) && !isAi(u.method) : want === 'qwen' ? isReq(u.method) : want.split(' ').includes(u.method)));
    }
    if (isSv(u.method)) renderSv(u);
    if (isAi(u.method)) App.renderEnhance();
    // tiled
    $('#upTarget').value = u.target;
    $('#upScaleWrap').classList.toggle('modehide', u.target !== 'scale');
    $('#upMpWrapT').classList.toggle('modehide', u.target !== 'mp');
    $('#upScale').value = u.scale; $('#upMpT').value = u.mp; $('#upMp').value = u.mp;
    optList($('#upModel'), m.upscale_models, u.upscale_model, 'Lanczos (no model)');
    $('#upTile').value = u.tile; $('#upOverlap').value = u.overlap; $('#upOverlapQ').value = u.overlap;
    if (u.qdenoise == null) u.qdenoise = 1;
    for (const [r, n, k] of [['#upDenoise', '#upDenoiseN', 'denoise'], ['#upQDenoise', '#upQDenoiseN', 'qdenoise']]) {
      $(r).value = u[k]; if ($(n) !== document.activeElement) $(n).value = (+u[k]).toFixed(2);
    }
    $('#upKeepT').value = u.keep_colors; $('#upKeepTO').textContent = (+u.keep_colors).toFixed(2);
    $('#upCnType').value = u.cn_type;
    $('#upCnBox').classList.toggle('modehide', u.cn_type === 'none');
    if (u.cn_type !== 'none' && (!u.cn_model || !cnModels().includes(u.cn_model))) u.cn_model = cnGuess(u.cn_type) || u.cn_model;
    optList($('#upCnModel'), cnModels(), u.cn_model, '— choose —');
    $('#upUnionBox').classList.toggle('modehide', u.cn_type !== 'union');
    $('#upUnTile').checked = (u.union_modes || []).includes('tile'); $('#upUnCanny').checked = (u.union_modes || []).includes('canny');
    $('#upCnStrength').value = u.cn_strength; $('#upCnStrengthO').textContent = (+u.cn_strength).toFixed(2);
    $('#upCnEnd').value = u.cn_end; $('#upCnEndO').textContent = (+u.cn_end).toFixed(2);
    $('#upCnNote').textContent = App.settings.family === 'anima'
      ? (u.cn_type === 'union' ? 'Union Pro is an SDXL ControlNet – with Anima use AnyTest / Canny LLLite weights (models/model_patches).' : 'Anima: pick an LLLite file from models/model_patches (e.g. anima-lllite-any-test).')
      : (u.cn_type === 'union' ? 'Tile keeps colours and shapes of each tile; Canny adds its edges. Both together = two guidances from the same Union model.' : '');
    // qwen
    $('#upTurbo').checked = !!u.turbo;
    // the workflows' LoRA files (found by name in any sub-folder), until you pick others yourself
    if (!u._turboPicked) u.turbo_lora = byName(m.loras, TURBO_LORA) || u.turbo_lora || pick(m.loras, /qwen.*turbo|turbo.*qwen/i) || pick(m.loras, /turbo/i);
    if (!u._restorePicked) u.restore_lora = byName(m.loras, RESTORE_LORA) || pick(m.loras, /qwen.*restore|restore/i) || '';
    optList($('#upTurboLora'), m.loras, u.turbo_lora, '— choose —');
    if (u.turbo_weight == null) u.turbo_weight = 1;
    u.turbo_weight = App.clamp(+u.turbo_weight || 0, 0, 1); u.restore_weight = App.clamp(u.restore_weight == null ? 1 : +u.restore_weight || 0, 0, 1);      // older settings went up to 2
    if ($('#upTurboW') !== document.activeElement) $('#upTurboW').value = u.turbo_weight;
    $('#upTurboWR').value = u.turbo_weight;
    $('#upTurboLoraWrap').classList.toggle('modehide', !u.turbo || isH3(u.method));
    optList($('#upRestoreLora'), m.loras, u.restore_lora, 'None');
    if ($('#upRestoreW') !== document.activeElement) $('#upRestoreW').value = u.restore_weight;
    $('#upRestoreWR').value = u.restore_weight;
    $('#upSteps').value = u.steps; $('#upSteps').placeholder = isH3(u.method) ? '6' : u.turbo ? '8' : '25';
    $('#upTileMp').value = u.tile_mp;
    $('#upKeepQ').value = u.qkeep_colors; $('#upKeepQO').textContent = (+u.qkeep_colors).toFixed(2);
    if (u.h3_keep == null) u.h3_keep = 0.75;
    if (!u.h3_keep_method) u.h3_keep_method = 'wavelet';
    $('#upH3Keep').value = u.h3_keep; $('#upH3KeepO').textContent = (+u.h3_keep).toFixed(2);
    $('#upH3KeepMethod').value = u.h3_keep_method;
    if (isReq(u.method) && !u.prompt) u.prompt = DEFAULT_PROMPT[u.method];
    // AI tile descriptions
    const st = descStyle(u), on = u.method === 'h3_x' ? !!u.h3_describe : (st === 'qwen' && !isH3(u.method)) || !!u.llm_describe;
    $('#upLlmOn').checked = !!u.llm_describe;
    $('#upH3Desc').checked = !!u.h3_describe;
    $('#upLlmFields').hidden = !on;
    $('#upLlmNote').textContent = u.method === 'h3_x'
      ? 'Before the redraw a vision model describes the whole picture; "The picture shows: …" is added to the Request – and goes through the prompt enhancer with it when that is on.'
      : isH3(u.method)
      ? 'Before the redraw a vision model describes every tile; "This part of the picture shows: …" is added to the Request of that tile – and goes through the prompt enhancer with it when that is on.'
      : STYLE_NOTE[st];
    $('#upLlmTokens').value = u.llm_tokens || (u.method === 'h3_x' ? 300 : DESCRIBE_TOKENS[st]);
    if ($('#upLlmPrompt') !== document.activeElement) $('#upLlmPrompt').value = u.llm_prompt || '';
    $('#upLlmPrompt').placeholder = st === 'tags' ? 'Optional, e.g. “skip background tags, more detail on clothing”' : 'Optional, e.g. “focus on faces, hands and fabric; do not mention the background or guess names”';
    const clips = m.clips || [];
    if (isH3(u.method)) {
      // MiniMax H3: the prompt enhancer's Qwen3.5 (it sees pictures, and is loaded anyway), else a Qwen3-VL file
      const vl = clips.filter(n => visionLike(n) || /qwen_?3\.?[58]_?(9|27)b/i.test(n.split(/[\\/]/).pop()));
      const auto = (m.h3_pe || {}).full || vl.find(n => /qwen3[-_]?vl[-_]?8b/i.test(n)) || vl[0];
      optList($('#upLlmClip'), [...vl, ...clips.filter(n => !vl.includes(n))], u.llm_clip,
        auto ? `Auto (${auto.split(/[\\/]/).pop()})` : 'Auto – no vision model found!');
    } else if (st === 'qwen') {
      optList($('#upLlmClip'), clips.filter(n => n !== App.settings.clip), u.llm_clip, `Same as the text encoder${App.settings.clip ? ' (' + App.settings.clip.split(/[\\/]/).pop() + ')' : ''}`);
    } else {
      // vision-language files first; the SDXL/Anima encoders can't see images
      const vl = clips.filter(visionLike), auto = vl.find(n => /qwen3[-_]?vl[-_]?8b/i.test(n)) || vl[0];
      optList($('#upLlmClip'), [...vl, ...clips.filter(n => !visionLike(n))], u.llm_clip,
        auto ? `Auto (${auto.split(/[\\/]/).pop()})` : 'Auto – no Qwen3-VL file found!');
    }
    const sv = savedFor(u);
    $('#upLlmReuse').checked = u.llm_reuse !== false;
    $('#upLlmSaved').textContent = sv ? `(${sv.list.length} saved${sv.grid ? `, ${sv.grid[0]}×${sv.grid[1]} tiles` : ''})`
      : u.desc_saved ? '(saved ones were for another picture or settings)' : '(none saved yet)';
    renderDescs();
    if ($('#upPrompt') !== document.activeElement) $('#upPrompt').value = u.prompt;
    renderSource();
    renderResult();
    planSoon();
  };

  /* ---------- SeedVR2 ---------- */
  function svMissing() {
    const m = App.models, s = m.seedvr2 || {};
    if (!m.connected) return null;
    if (!s.nodes) return { tab: 'packs', text: 'The SeedVR2 node pack is not installed: Model Manager › Node packs › SeedVR2 › Install, then restart ComfyUI.' };
    const no = [(s.dit || []).length ? '' : 'a SeedVR2 model', s.vae ? '' : 'the SeedVR2 VAE'].filter(Boolean);
    return no.length ? { tab: 'models', text: `Missing: ${no.join(' and ')} – Model Manager › Models › SeedVR2.` } : null;
  }
  function renderSv(u) {
    const d = App.defaultUpscale();                 // tabs from before SeedVR2 have none of these yet
    for (const k in d) if (k.startsWith('sv_') && u[k] == null) u[k] = d[k];
    if (u.random_seed == null) u.random_seed = true;
    if (u.seed == null) u.seed = 0;
    const s = App.models.seedvr2 || {}, miss = svMissing(), set = (id, v) => { const e = $(id); if (e !== document.activeElement) e.value = v; };
    optList($('#svModel'), s.dit, u.sv_model, (s.dit || []).length ? `Auto (${s.dit[0]})` : '— none installed —');
    $('#svBlur').checked = u.sv_blur !== false; $('#svColor').value = u.sv_color; $('#svCompile').checked = !!u.sv_compile;
    set('#svSeed', u.seed); $('#svSeed').disabled = !!u.random_seed; $('#svSeedRnd').checked = !!u.random_seed;
    const max = /3b/i.test(u.sv_model || (s.dit || [])[0] || '') ? 32 : 36;
    $('#svSwap').max = $('#svSwapR').max = max; set('#svSwap', Math.min(max, u.sv_swap)); $('#svSwapR').value = Math.min(max, u.sv_swap);
    set('#svTile', u.sv_tile); set('#svOverlap', u.sv_overlap);
    $('#svInNoise').value = u.sv_input_noise; $('#svInNoiseO').textContent = (+u.sv_input_noise).toFixed(2);
    $('#svLatNoise').value = u.sv_latent_noise; $('#svLatNoiseO').textContent = (+u.sv_latent_noise).toFixed(2);
    const names = { sdpa: 'SDPA (always works)', flash_attn_2: 'Flash Attention 2', flash_attn_3: 'Flash Attention 3', sageattn_2: 'SageAttention 2', sageattn_3: 'SageAttention 3 (RTX 50)' };
    const at = $('#svAttention'); at.textContent = '';
    for (const n of (s.attention || []).length ? s.attention : ['sdpa']) at.append(App.el('option', { value: n }, names[n] || n));
    at.value = u.sv_attention; if (at.selectedIndex < 0) at.value = 'sdpa';
    if (miss) $('#upMethodNote').append(' ', App.el('b', {}, miss.text));
    $('#svGet').hidden = !miss;
  }
  function initSv() {
    const save = () => { planSoon(); App.saveStateSoon(); };
    const on = (id, ev, fn) => $(id).addEventListener(ev, e => { fn(e.target); save(); });
    on('#svModel', 'change', t => { U().sv_model = t.value; App.renderUpscale(); });
    on('#svBlur', 'change', t => { U().sv_blur = t.checked; });
    on('#svColor', 'change', t => { U().sv_color = t.value; });
    on('#svAttention', 'change', t => { U().sv_attention = t.value; });
    on('#svCompile', 'change', t => { U().sv_compile = t.checked; });
    on('#svSeed', 'input', t => { const v = Math.round(+t.value); if (isFinite(v) && v >= 0) U().seed = Math.min(v, 4294967295); });
    on('#svSeed', 'change', t => { t.value = U().seed; });
    on('#svSeedRnd', 'change', t => { U().random_seed = t.checked; App.renderUpscale(); });
    $('#svSeedLast').addEventListener('click', () => {
      const u = U(), r = u.results[u.sel], v = r && r.meta && r.meta.seed;
      if (v == null) { App.toast('Select a result first.'); return; }
      u.seed = +v % 4294967296; u.random_seed = false; App.renderUpscale(); save();
    });
    App.numSlider('#svSwap', '#svSwapR', v => { U().sv_swap = App.clamp(Math.round(v), 0, 36); save(); }, 36);
    for (const [id, k, lo, hi] of [['#svTile', 'sv_tile', 256, 4096], ['#svOverlap', 'sv_overlap', 0, 1024]]) {
      on(id, 'input', t => { if (t.value !== '') U()[k] = App.clamp(Math.round(+t.value / 32) * 32, lo, hi); });
      on(id, 'change', t => { t.value = U()[k]; });
    }
    for (const [id, k] of [['#svInNoise', 'sv_input_noise'], ['#svLatNoise', 'sv_latent_noise']]) on(id, 'input', t => { U()[k] = +t.value; $(id + 'O').textContent = (+t.value).toFixed(2); });
    $('#svGetBtn').addEventListener('click', () => { const m = svMissing(); App.openManager({ tab: m ? m.tab : 'models' }); });
  }

  /* the descriptions of the running job, or of the selected result */
  function renderDescs() {
    const u = U(), job = App.job, mine = job && job.kind === 'upscale' && job.tabId === App.tabId;
    const list = !tileDescs(u) ? [] : (mine && job.tileTexts) || ((u.results[u.sel] || {}).meta || {}).tile_descriptions || (savedFor(u) || {}).list || [];
    $('#upDescN').textContent = list.length;
    const ol = $('#upDescs'); ol.textContent = '';
    list.forEach(t => ol.append(App.el('li', {}, t || '(empty)')));
    renderDescLayer();
  }

  /* ---------- descriptions on the picture: one label per tile, placed on the part of the picture that tile
     owns (the overlaps split in the middle), the text shrunk until it fits its chunk ---------- */
  let descOn = true, layerKey = '', lastPlan = null;
  try { descOn = localStorage.getItem('uai.upDescOn') !== '0'; } catch (e) { }
  // tile descriptions belong to the methods that describe tiles; elsewhere (one pass …) they are not shown
  const tileDescs = u => App.mode() === 'restore' || u.method === 'qwen_tiled_llm' || ((u.method === 'tiled' || u.method === 'h3_tiled') && !!u.llm_describe);
  function descSource() {
    const u = U(), job = App.job, mine = job && job.kind === 'upscale' && job.tabId === App.tabId;
    if (!tileDescs(u)) return null;
    if (mine && job.plan && u.source && (job.tileTexts || []).length) {
      const p = job.plan, [W, H] = p.redraw || p.result, [cols, rows] = p.tiles || [1, 1];
      const xs = [], ys = [];
      for (let c = 0; c < cols; c++) xs.push(tileRect(p, c).x);
      for (let r = 0; r < rows; r++) ys.push(tileRect(p, r * cols).y);
      return { W, H, tw: (p.tile || [W])[0], th: (p.tile || [W, H])[1], xs, ys, list: job.tileTexts };
    }
    const r = u.results[u.sel], m = (r && r.meta) || {};
    const list = m.tile_descriptions, L = m.tile_layout;
    if (Array.isArray(list) && list.length && L && L.xs && L.ys)
      return { W: L.redraw[0], H: L.redraw[1], tw: L.tile[0], th: L.tile[1], xs: L.xs, ys: L.ys, list };
    // older results (no layout saved): the current plan, when its grid matches the descriptions
    const p = lastPlan, g = m.tile_grid;
    if (Array.isArray(list) && list.length && p && g && p.cols === g[0] && p.rows === g[1] && list.length === g[0] * g[1]) {
      const q = { redraw: [p.w, p.h], tiles: [p.cols, p.rows], tile: [p.tile_w, p.tile_h] }, xs = [], ys = [];
      for (let c = 0; c < p.cols; c++) xs.push(tileRect(q, c).x);
      for (let k = 0; k < p.rows; k++) ys.push(tileRect(q, k * p.cols).y);
      return { W: p.w, H: p.h, tw: p.tile_w, th: p.tile_h, xs, ys, list };
    }
    return null;
  }
  // the part of the picture a tile owns: from the middle of the overlap with the one before to the middle of the next
  const cells = (pos, t, size) => pos.map((x, i) => [i ? (x + pos[i - 1] + t) / 2 : 0, i + 1 < pos.length ? (pos[i + 1] + x + t) / 2 : size]);
  /* the captions read at the interface's own font size on screen, whatever the zoom: the layer is laid out in
     picture pixels and scaled with the picture, so the size in picture pixels is (interface size / zoom).
     Only a caption that overflows its chunk is shrunk until it fits. Re-fitted after every zoom. */
  const uiFontPx = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--font')) || 13;
  function fitText(box, inner, want) {
    const cw = box.clientWidth, ch = box.clientHeight;
    const fits = f => { inner.style.fontSize = f + 'px'; inner.style.padding = (f * 0.3) + 'px ' + (f * 0.45) + 'px';
      return inner.scrollHeight <= ch + 0.5 && inner.scrollWidth <= cw + 0.5 && inner.offsetHeight <= ch + 0.5; };
    if (fits(want)) return;
    let lo = Math.min(want, Math.max(0.5, want * 0.08)), hi = want;
    for (let k = 0; k < 12; k++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
    fits(lo);
  }
  let fitTimer = 0, fitAt = 0;
  function fitDescs() {
    const layer = $('#upDescLayer');
    if (!layer.childElementCount || !layer.clientHeight) return;
    const want = uiFontPx() / Math.max(1e-3, zv.k);
    fitAt = zv.k;
    for (const b of layer.children) fitText(b, b.firstChild, want);
  }
  function fitDescsSoon() {           // while wheeling: once the zoom settles
    if (!$('#upView').classList.contains('descs') || zv.k === fitAt) return;
    clearTimeout(fitTimer); fitTimer = setTimeout(fitDescs, 120);
  }
  function renderDescLayer() {
    const src = descSource(), view = $('#upView'), btn = $('#upDescToggle'), layer = $('#upDescLayer');
    btn.hidden = !src;
    btn.classList.toggle('on', descOn); btn.textContent = 'Description: ' + (descOn ? 'on' : 'off');
    view.classList.toggle('descs', !!src && descOn);
    if (!src || !descOn) { return; }
    const key = [src.W, src.H, src.tw, src.th, src.xs.join(','), src.ys.join(','), zv.nat.join('x'), getComputedStyle(document.documentElement).getPropertyValue('--ui-font') + uiFontPx(), src.list.join('\u0001')].join('|');
    if (key === layerKey && layer.childElementCount) return;
    if (!layer.clientHeight) { layerKey = ''; return; }        // not on screen yet: fit when it is
    layerKey = key; layer.textContent = '';
    const cx = cells(src.xs, src.tw, src.W), cy = cells(src.ys, src.th, src.H), cols = src.xs.length;
    src.list.forEach((t, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      if (!cx[c] || !cy[r]) return;
      const box = App.el('div', { class: 'udesc', style: `left:${cx[c][0] / src.W * 100}%;top:${cy[r][0] / src.H * 100}%;width:${(cx[c][1] - cx[c][0]) / src.W * 100}%;height:${(cy[r][1] - cy[r][0]) / src.H * 100}%` });
      const inner = App.el('div', {}, App.el('b', {}, '#' + (i + 1)), (t || '').trim() || '(empty)');
      box.append(inner); layer.append(box);
    });
    fitDescs();
  }
  function initDescToggle() {
    $('#upDescToggle').addEventListener('pointerdown', e => e.stopPropagation());
    $('#upDescToggle').addEventListener('dblclick', e => e.stopPropagation());
    $('#upDescToggle').addEventListener('click', e => {
      e.stopPropagation(); descOn = !descOn;
      try { localStorage.setItem('uai.upDescOn', descOn ? '1' : '0'); } catch (er) { }
      layerKey = ''; renderDescLayer();
    });
  }

  /* ---------- source ---------- */
  App.setUpscaleSource = async function (src, name) {
    const u = U();
    try {
      const im = await App.loadImage(src);
      u.source = src; u.source_name = name || 'picture'; u.src_w = im.naturalWidth; u.src_h = im.naturalHeight;
      u.sel = -1;
    } catch (e) { App.toast(e.message); return; }
    App.upscaleFit();
    if (App.mode() === 'restore') App.lastRestoreTab = App.tabId; else App.lastUpscaleTab = App.tabId;
    App.renderUpscale();
  };
  function renderSource() {
    const u = U();
    $('#upSrcThumb').style.backgroundImage = u.source ? `url("${u.source}")` : '';
    $('#upSrcInfo').textContent = u.source ? `${u.source_name} · ${u.src_w} × ${u.src_h}` : 'no picture yet';
    $('#rsSrcThumb').style.backgroundImage = $('#upSrcThumb').style.backgroundImage;
    $('#rsSrcInfo').textContent = $('#upSrcInfo').textContent;
  }

  /* ---------- before / after ---------- */
  $('#upBefore').addEventListener('error', () => {      // the kept picture was cleared: the result alone
    const r = U() && U().results[U().sel];
    if (r && r.before) { r.before = null; renderResult(); }
  });
  function renderResult() {
    const u = U(), r = u.results[u.sel];
    const view = $('#upView');
    view.classList.toggle('has', !!(u.source || r));
    const cmp = $('#upCompare');
    const job = App.job, mine = job && job.kind === 'upscale' && job.tabId === App.tabId;
    // each result is compared with the picture it was made from, not with the tab's source, which may be another one by
    // now; a run in progress is drawn over its own picture. Results from before this was kept are shown alone.
    const liveSrc = mine && job.plan ? job.before || (u.source ? { src: u.source, w: u.src_w, h: u.src_h } : null) : null;
    const liveOn = !!liveSrc, from = liveSrc || (r ? r.before || null : u.source ? { src: u.source, w: u.src_w, h: u.src_h } : null);
    const both = !!(r && from);
    $('#upBefore').src = from ? from.src : r ? r.src : '';
    cmp.classList.toggle('single', !both);
    if (r) $('#upAfter').src = r.src;
    cmp.classList.toggle('live', liveOn);
    $('#upStage').classList.toggle('cmp', both && !liveOn);
    layoutNatural(liveOn ? (job.plan.redraw || job.plan.result) : r ? [r.w, r.h] : [u.src_w, u.src_h]);
    if (liveOn) drawLive(job);
    let info = from ? `Source ${from.w} × ${from.h}` : '';
    if (r) info += `${info ? '  →  ' : ''}result ${r.w} × ${r.h}` + (r.meta && r.meta.method ? ` · ${r.meta.method === 'qwen_restore' ? 'Restoration' : App.isEnhance(r.meta.method) ? r.meta.family_label : $('#upMethod').querySelector(`option[value="${r.meta.method}"]`)?.textContent.split(' – ')[0] || r.meta.method}` : '') + (r.meta && r.meta.seed != null && !r.meta.deterministic ? ` · seed ${r.meta.seed}` : '');
    if (r) info += both ? ' · drag the line to compare' : ' · its source picture was not kept, so there is nothing to compare';
    if (!liveOn) $('#upInfo').textContent = info;
    App.renderSeedCfg(App.mode() === 'restore' ? 'rs' : 'up', u);
    renderDescLayer();
    for (const id of ['#upOpen', '#upToCanvas', '#upAgain']) $(id).disabled = !r;
    $('#upNewCanvas').disabled = !r && !u.source;
    $('#upNewCanvas').title = r ? 'A new Canvas tab made from the selected result (box = its size, the picture is Layer 1)' : 'A new Canvas tab made from the source picture (box = its size)';
    // thumbnails: results of this tab + a pending one while it runs
    const box = $('#upThumbs'); box.textContent = '';
    u.results.forEach((it, i) => {
      const t = App.el('div', { class: 'thumb' + (i === u.sel ? ' sel' : ''), title: `${it.w} × ${it.h}` + (it.meta && it.meta.file ? '\n' + it.meta.file : '') + '\nClick: compare · double-click: open · right-click: remove' });
      t.append(App.el('img', { src: it.src, alt: '' }), App.el('span', { class: 'seed' }, `${it.w}×${it.h}`));
      t.addEventListener('click', () => { u.sel = i; renderResult(); });
      t.addEventListener('dblclick', () => App.viewImage(it.src, `${it.w} × ${it.h}` + (it.meta.file ? ' · ' + it.meta.file : '')));
      t.addEventListener('contextmenu', e => { e.preventDefault(); u.results.splice(i, 1); u.sel = Math.min(u.sel, u.results.length - 1); renderResult(); App.saveStateSoon(); });
      box.append(t);
    });
    if (mine) {
      for (let k = 0; k < Math.max(0, (job.total || 1) - job.got); k++) {
        const t = App.el('div', { class: 'thumb pending' + (k === 0 ? ' now' : ''), style: 'width:96px;height:68px' }, k === 0 ? (!job.max ? 'working…' : job.node === 'SeedVR2VideoUpscaler' ? `${Math.round(job.step / job.max * 100)} %` : `step ${job.step}/${job.max}`) : 'queued');
        if (k === 0 && job.previewImg) { t.textContent = ''; t.append(App.el('img', { src: job.previewImg.src, alt: '' })); }
        if (k === 0 && job.max) t.append(App.el('div', { class: 'bar', style: `width:${Math.round(job.step / job.max * 100)}%` }));
        box.append(t);
      }
    }
  }
  /* While upscaling: the source (dimmed) with each tile's live preview painted where that tile goes, so the
     picture fills in tile by tile; the frame marks the tile being sampled. Single-pass = one tile. */
  const live = { key: null, last: null };
  function tileRect(p, t) {
    const [W, H] = p.redraw || p.result, [cols, rows] = p.tiles || [1, 1], [tw, th] = p.tile || [W, H];
    const col = t % cols, row = Math.min(rows - 1, Math.floor(t / cols));
    return { W, H, x: cols > 1 ? (W - tw) * col / (cols - 1) : 0, y: rows > 1 ? (H - th) * row / (rows - 1) : 0, w: tw, h: th };
  }
  function drawLive(job) {
    const cv = $('#upLive'), p = job.plan, src = $('#upBefore'), tl = $('#upLiveTiles');
    const [W, H] = p.redraw || p.result;
    const idx = job.index || 0, key = job.id + ':' + idx;
    const x = cv.getContext('2d');
    if (live.key !== key) {      // a new picture of the series: start over
      // the dimmed source underneath only needs the source's own pixels
      const sw = src.naturalWidth || 1, sh = src.naturalHeight || 1;
      cv.width = sw; cv.height = sh;
      if (src.complete && src.naturalWidth) x.drawImage(src, 0, 0);
      x.fillStyle = 'rgba(0,0,0,.45)'; x.fillRect(0, 0, cv.width, cv.height);
      live.key = key; live.drawn = new Set(); tl.textContent = '';
    }
    // finished tiles at their full resolution, placed where they go (the feathered stitch comes at the end),
    // so zooming in (1:1) shows exactly what each tile made
    for (const t of job.doneTiles || []) {
      if (t.index !== idx || live.drawn.has(t.n)) continue;
      tl.append(App.el('img', { src: t.img.src, alt: '', style: `left:${t.x / W * 100}%;top:${t.y / H * 100}%;width:${t.w / W * 100}%;height:${t.h / H * 100}%` }));
      live.drawn.add(t.n);
    }
    // the tile being sampled: its latent preview floats on top, so it never paints over finished tiles
    const cur = job.previewTile || 0, r = tileRect(p, cur);
    const curDone = (job.doneTiles || []).some(t => t.index === idx && t.i === cur);
    const pv = $('#upPrevImg'), box = `left:${r.x / W * 100}%;top:${r.y / H * 100}%;width:${r.w / W * 100}%;height:${r.h / H * 100}%`;
    if (job.previewImg && !p.no_preview && !curDone && job.node !== 'stitching') { if (pv.src !== job.previewImg.src) pv.src = job.previewImg.src; pv.style.cssText = box; pv.hidden = false; }
    else pv.hidden = true;
    $('#upTileMark').style.cssText = box;
    const [cols, rows] = p.tiles || [1, 1], n = cols * rows;
    const done = (job.doneTiles || []).filter(t => t.index === idx).length;
    renderDescs();
    $('#upInfo').textContent = job.node === 'describing' ? `Describing tile ${cur + 1} / ${n} with the vision model…`
      : job.node === 'stitching' ? `Stitching ${n} tiles…`
      : n > 1 ? `Tile ${Math.min(n, cur + 1)} / ${n} (${done} done)` + (job.max ? ` · step ${job.step} / ${job.max}` : '') + ` · redraw ${W} × ${H}` + (job.total > 1 ? ` · image ${idx + 1} / ${job.total}` : '')
        : (!job.max ? 'Working…' : job.node === 'SeedVR2VideoUpscaler' ? `SeedVR2: ${Math.round(job.step / job.max * 100)} %` : job.node === 'ImageUpscaleWithModel' ? `Upscale model: ${Math.round(job.step / job.max * 100)} %` : job.node === 'UAI_RestoreFaces' ? `Faces: ${job.step} / ${job.max}` : `Step ${job.step} / ${job.max}`) + ` · ${W} × ${H}`;
  }

  /* ---------- zoom / pan (also while it runs): wheel = zoom at the pointer, drag = pan (on the line =
     compare), double-click = fit; a click without dragging puts the compare line there ---------- */
  /* #upCompare is laid out at the picture's real size (CSS px = picture px); the view only scales it with a
     transform. Fit = the whole picture in the window, 1:1 = one picture pixel per screen pixel. */
  const zv = { k: 1, tx: 0, ty: 0, fitted: true, nat: [0, 0] };
  const Z = () => App.Z();
  function layoutNatural(sz) {
    const w = Math.max(1, Math.round(+sz[0] || 0)), h = Math.max(1, Math.round(+sz[1] || 0));
    if (!sz[0] || (w === zv.nat[0] && h === zv.nat[1])) { if (zv.fitted) App.upscaleFit(); return; }
    const old = zv.nat[0];
    zv.nat = [w, h];
    const cmp = $('#upCompare');
    cmp.style.width = w + 'px'; cmp.style.height = h + 'px';
    if (zv.fitted || !old) App.upscaleFit();          // a new size: resize first, then fit it in the window
    else { zv.k *= old / w; applyZoom(); }             // you zoomed in: same place on screen (e.g. redraw size -> result size)
  }
  function applyZoom() {
    const cmp = $('#upCompare');
    cmp.style.transform = `translate(${zv.tx}px, ${zv.ty}px) scale(${zv.k})`;
    cmp.style.setProperty('--inv', String(1 / zv.k));     // the compare line, handle and tile frame keep their screen size
    $('#upZoom').textContent = Math.round(zv.k * Z() * 100) + '%';
    fitDescsSoon();
  }
  App.upscaleFit = function () {
    const st = $('#upStage'), [w, h] = zv.nat;
    const sw = st.clientWidth, sh = st.clientHeight;
    if (!w || !sw || !sh) return;
    const m = 30;
    zv.k = Math.max(1e-3, Math.min((sw - m) / w, (sh - m) / h));
    zv.tx = (sw - w * zv.k) / 2; zv.ty = (sh - h * zv.k) / 2; zv.fitted = true;
    applyZoom();
  };
  function zoomAt(cx, cy, k2) {
    const st = $('#upStage').getBoundingClientRect();
    const px = (cx - st.left) / Z(), py = (cy - st.top) / Z();     // screen px -> CSS px of the stage
    const [w, h] = zv.nat, fit = Math.min(($('#upStage').clientWidth - 30) / (w || 1), ($('#upStage').clientHeight - 30) / (h || 1));
    k2 = App.clamp(k2, Math.min(fit, 1 / Z()) * 0.5, 32 / Z());
    const lx = (px - zv.tx) / zv.k, ly = (py - zv.ty) / zv.k;
    zv.k = k2; zv.tx = px - lx * k2; zv.ty = py - ly * k2; zv.fitted = false;
    applyZoom();
  }
  function initCompare() {
    const cmp = $('#upCompare'), stage = $('#upStage');
    const setCut = e => { const r = cmp.getBoundingClientRect(); cmp.style.setProperty('--cut', App.clamp((e.clientX - r.left) / r.width * 100, 0, 100) + '%'); };
    let mode = null, sx = 0, sy = 0, t0 = null, moved = false;
    stage.addEventListener('pointerdown', e => {
      if (!$('#upView').classList.contains('has')) return;
      e.preventDefault();
      stage.setPointerCapture(e.pointerId);
      sx = e.clientX; sy = e.clientY; moved = false; t0 = { tx: zv.tx, ty: zv.ty };
      mode = e.button === 0 && e.target === $('#upHandle') ? 'cut' : 'pan';
    });
    stage.addEventListener('pointermove', e => {
      if (!mode) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 3) moved = true;
      if (mode === 'cut') setCut(e);
      else if (moved) { zv.tx = t0.tx + (e.clientX - sx) / Z(); zv.ty = t0.ty + (e.clientY - sy) / Z(); zv.fitted = false; applyZoom(); stage.classList.add('panning'); }
    });
    const end = e => {
      if (mode === 'pan' && !moved && e.button === 0 && !cmp.classList.contains('single') && !cmp.classList.contains('live') && cmp.contains(e.target)) setCut(e);
      mode = null; stage.classList.remove('panning');
    };
    stage.addEventListener('pointerup', end); stage.addEventListener('pointercancel', end);
    stage.addEventListener('contextmenu', e => e.preventDefault());
    stage.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, zv.k * Math.pow(1.0015, -e.deltaY)); }, { passive: false });
    stage.addEventListener('dblclick', () => App.upscaleFit());
    $('#upFit').addEventListener('click', () => App.upscaleFit());
    $('#up100').addEventListener('click', () => {
      const st = stage.getBoundingClientRect();
      zoomAt(st.left + st.width / 2, st.top + st.height / 2, 1 / Z());
    });
    // the view keeps fitting the window while you have not zoomed or panned yourself
    new ResizeObserver(() => { if (zv.fitted) App.upscaleFit(); }).observe(stage);
    // Before / After labels sit on the view, not on the zoomed picture
    stage.append(App.el('span', { class: 'lbl uplbl', style: 'left:8px' }, 'Before'), App.el('span', { class: 'lbl uplbl', style: 'right:8px' }, 'After'));
    applyZoom();
  }

  /* ---------- size plan (computed by the server with the same maths the run uses) ---------- */
  // the plan line as HTML: the sizes it will make in the accent colour (the first `skip` sizes are the source's);
  // a tile grid such as "3 × 2" is not a size and stays plain
  App.planHTML = function (t, skip = 0) {
    let n = 0;
    const esc = String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return esc.replace(/(\d+) × (\d+)( \([\d.]+ MP\))?/g, (m, a, b) => (+a < 64 || +b < 64 || n++ < skip) ? m : `<b class="fut">${m}</b>`);
  };
  // under the size fields of the method in use (tile size / tile MP + overlap, or the result size)
  function placePlan(method) {
    const at = isSv(method) ? $('#upScale') : method === 'tiled' ? $('#upTile') : method === 'qwen_2k' || method === 'h3_x' ? $('#upMp') : $('#upTileMp');
    const row = at && at.closest('.grid2');
    if (row && row.nextElementSibling !== $('#upPlan')) row.after($('#upPlan'));
  }
  let planTimer = 0;
  function planSoon() { clearTimeout(planTimer); planTimer = setTimeout(plan, 150); }
  async function plan() {
    const u = U();
    if (!u || App.mode() !== 'upscale') return;
    if (isAi(u.method)) { $('#upPlan').textContent = ''; lastPlan = null; return; }        // its own lines (enhance.js)
    placePlan(u.method);
    if (!u.source) { $('#upPlan').textContent = ''; return; }
    try {
      const r = await App.api('/api/upscale/plan', { w: u.src_w, h: u.src_h, upscale: reqUpscale(), family: App.settings.family });
      const p = r.plan; if (!p) return;
      lastPlan = p; renderDescLayer();
      const tiles = p.cols * p.rows;
      let t = `${u.src_w} × ${u.src_h}  →  ${p.final_w} × ${p.final_h} (${(p.final_w * p.final_h / 1e6).toFixed(1)} MP). `;
      if (u.method === 'qwen_2k' || u.method === 'h3_x' || isSv(u.method)) t += 'One pass.' + (u.method === 'h3_x' && u.h3_describe ? ' First one vision-model description of the whole picture.' : '');
      else {
        t += `Redraw at ${p.w} × ${p.h} in ${tiles} tile${tiles > 1 ? 's' : ''} (${p.cols} × ${p.rows}) of ${p.tile_w} × ${p.tile_h}`;
        t += (p.w !== p.final_w ? `, then plain enlargement.` : '.');
      }
      if (isReq(u.method)) t += ` ${(+u.steps || (isH3(u.method) ? 6 : u.turbo ? 8 : 25))} steps per ${u.method === 'qwen_2k' || u.method === 'h3_x' ? 'run' : 'tile'}.`;
      if (u.method === 'qwen_tiled_llm' || ((u.method === 'tiled' || u.method === 'h3_tiled') && u.llm_describe)) {
        const sv = u.llm_reuse !== false && savedFor(u);
        t += sv && sv.list.length === tiles ? ` Re-uses the ${tiles} saved tile descriptions.` : ` First ${tiles} vision-model description${tiles > 1 ? 's' : ''}.`;
      }
      $('#upPlan').innerHTML = App.planHTML(t, 1);
    } catch (e) { $('#upPlan').textContent = ''; }
  }

  /* ---------- run ---------- */
  function reqUpscale() {
    const u = U(), q = isReq(u.method);
    const { results, sel, source, _restorePicked, _turboPicked, desc_saved, ...rest } = u;
    const sv = u.llm_reuse !== false && savedFor(u);
    return Object.assign(rest, { keep_colors: q ? u.qkeep_colors : u.keep_colors, prompt: q ? u.prompt : '' },
      sv ? { reuse_descriptions: sv.list, reuse_grid: sv.grid || null } : {});
  }
  App.buildUpscaleRequest = function () {
    const u = U();
    return { kind: 'upscale', settings: App.settings, upscale: reqUpscale(), source: u.source };
  };
  App.runUpscale = async function () {
    const u = U(), tabId = App.tabId, restore = App.mode() === 'restore';
    const own = App.isEnhance(u.method);          // the AI upscaler and Repair tools: no model family, always one picture
    if (restore && !own) u.method = 'qwen_restore';
    if (!u.source) { App.showBox('#genError', `Choose the picture to ${restore ? 'restore' : 'upscale'} first (drop it on the view, paste it or use "Choose picture…").`); return; }
    if (!own && (restore || isQwen(u.method)) && App.settings.family !== 'qwen21') App.switchFamily('qwen21');
    if (!restore && isH3(u.method) && App.settings.family !== 'h3') App.switchFamily('h3');
    const total = own ? 1 : Math.max(1, Math.min(16, Math.round(+App.settings.count || 1)));
    if (restore) App.lastRestoreTab = tabId; else App.lastUpscaleTab = tabId;
    const key = descKey(u);                     // the settings these descriptions are written for
    const req = App.buildUpscaleRequest(), before = { src: u.source, w: u.src_w, h: u.src_h };
    // kept as a file, so the comparison still works after a restart; the run doesn't wait for it
    App.api('/api/upscale/source', { source: before.src }).then(x => { if (x.url) { before.src = x.url; App.saveStateSoon(); } }).catch(() => {});
    const ok = await App.startJob(req, {
      kind: 'upscale', total, before,
      onItem: it => {
        const td = (it.meta || {}).tile_descriptions;
        App.enhanceTiming(it.meta);
        if (Array.isArray(td) && td.length) u.desc_saved = { key, list: td.slice(), grid: (it.meta || {}).tile_grid || null, at: Date.now() };
        u.results.push({ src: it.src, file: it.file, meta: it.meta, w: it.w, h: it.h, before }); u.sel = u.results.length - 1; if (App.tabId === tabId) renderResult(); App.saveStateSoon(); },
      onUpdate: () => { if (App.tabId === tabId && (App.mode() === 'upscale' || App.mode() === 'restore')) renderResult(); },
      onDone: () => { if (App.tabId === tabId) App.renderUpscale(); },
    });
    if (ok && App.tabId === tabId) renderResult();
  };

  /* ---------- method / family ---------- */
  function setMethod(m) {
    const u = U(), was = u.method;
    if (m === was) return;
    const famOf = x => isQwen(x) ? 'qwen21' : isH3(x) ? 'h3' : null;
    if (!famOf(was) && famOf(m)) u.tiled_family = App.settings.family;
    if (famOf(m) && App.settings.family !== famOf(m)) App.switchFamily(famOf(m));
    if (famOf(was) && !famOf(m)) { const f = u.tiled_family && !['qwen21', 'h3'].includes(u.tiled_family) ? u.tiled_family : 'sdxl'; if (App.models.families[f]) App.switchFamily(f); }
    if (isReq(m) && (!u.prompt || Object.values(DEFAULT_PROMPT).includes(u.prompt))) u.prompt = DEFAULT_PROMPT[m];
    if (isH3(m) && (+u.mp || 0) < 8) u.mp = 20;          // the community workflow's 20 MP
    if (m === 'h3_tiled' && (+u.tile_mp || 0) < 4) u.tile_mp = 4;   // MiniMax H3 is weak below about 4 MP
    if (isH3(was) && !isH3(m) && (+u.mp || 0) > 8) u.mp = 4;
    if (!u._restorePicked) u.restore_lora = byName(App.models.loras, RESTORE_LORA) || pick(App.models.loras, /qwen.*restore|restore/i) || '';
    u.method = m;
    App.renderUpscale(); App.saveStateSoon();
  }

  /* Seed / CFG of the Qwen-Image runs (Upscale's Qwen methods and Restoration): the tab's Sampling
     section is hidden there, so these panels carry their own. pfx = 'up' or 'rs'. */
  App.renderSeedCfg = function (pfx, u) {
    if (u.cfg == null) u.cfg = 1;
    if (u.random_seed == null) u.random_seed = true;
    if (u.seed == null) u.seed = 0;
    const c = $('#' + pfx + 'Cfg'), sd = $('#' + pfx + 'Seed');
    if (c !== document.activeElement) c.value = u.cfg;
    if (sd !== document.activeElement) sd.value = u.seed;
    sd.disabled = !!u.random_seed;
    $('#' + pfx + 'SeedRnd').checked = !!u.random_seed;
    const r = u.results[u.sel], rs = r && r.meta && r.meta.seed;
    $('#' + pfx + 'SeedLast').disabled = rs == null;
    $('#' + pfx + 'SeedLast').title = rs == null ? 'Use the seed of the selected result (select one first)' : `Use the seed of the selected result (${rs}) and switch Random off`;
    $('#' + pfx + 'CfgNote').textContent = +u.cfg > 1 && u.turbo ? 'CFG above 1 with the Turbo LoRA tends to burn the picture – use 1, or switch Turbo off.'
      : +u.cfg > 1 ? `CFG ${(+u.cfg).toFixed(1)}: a second (negative) pass per step – about twice as slow.` : '';
  };
  App.bindSeedCfg = function (pfx, getU, rerender, save) {
    $('#' + pfx + 'Cfg').addEventListener('input', e => { const v = parseFloat(e.target.value); if (!isNaN(v)) { getU().cfg = App.clamp(Math.round(v * 10) / 10, 1, 10); rerender(); save(); } });
    $('#' + pfx + 'Cfg').addEventListener('change', e => { e.target.value = getU().cfg; });
    $('#' + pfx + 'Seed').addEventListener('input', e => { const v = Math.round(+e.target.value); if (isFinite(v) && v >= 0) { getU().seed = v; save(); } });
    $('#' + pfx + 'Seed').addEventListener('change', e => { e.target.value = getU().seed; });
    $('#' + pfx + 'SeedRnd').addEventListener('change', e => { getU().random_seed = e.target.checked; rerender(); save(); });
    $('#' + pfx + 'SeedLast').addEventListener('click', () => {
      const u = getU(), r = u.results[u.sel], v = r && r.meta && r.meta.seed;
      if (v == null) return;
      u.seed = +v; u.random_seed = false; rerender(); save();
    });
  };

  /* a number field with a slider on the line under it, kept in step (double-click the slider: dflt) */
  App.numSlider = function (numSel, rangeSel, set, dflt) {
    const n = $(numSel), r = $(rangeSel);
    // what is typed stays inside the slider's range
    const lim = v => App.clamp(v, +r.min, +r.max);
    n.addEventListener('input', () => { if (n.value === '' || isNaN(+n.value)) return; const v = lim(+n.value); r.value = v; set(v); });
    n.addEventListener('change', () => { if (n.value !== '' && !isNaN(+n.value)) n.value = lim(+n.value); });
    r.addEventListener('input', () => { n.value = r.value; set(+r.value); });
    if (dflt != null) r.addEventListener('dblclick', () => { r.value = dflt; n.value = dflt; set(dflt); });
  };
  App.initUpscale = function () {
    App.bindSeedCfg('up', U, () => App.renderUpscale(), () => App.saveStateSoon());
    const u = () => U();
    const num = (id, key, after) => $(id).addEventListener('input', e => { u()[key] = +e.target.value; if (after) after(); planSoon(); App.saveStateSoon(); });
    $('#upMethod').addEventListener('change', e => setMethod(e.target.value));
    $('#upTarget').addEventListener('change', e => { u().target = e.target.value; App.renderUpscale(); App.saveStateSoon(); });
    num('#upScale', 'scale'); num('#upMpT', 'mp', () => { $('#upMp').value = u().mp; }); num('#upMp', 'mp', () => { $('#upMpT').value = u().mp; });
    num('#upTile', 'tile'); num('#upOverlap', 'overlap', () => { $('#upOverlapQ').value = u().overlap; }); num('#upOverlapQ', 'overlap', () => { $('#upOverlap').value = u().overlap; });
    // denoise: slider in 0.05 steps, the number field takes any value
    for (const [r, n, k] of [['#upDenoise', '#upDenoiseN', 'denoise'], ['#upQDenoise', '#upQDenoiseN', 'qdenoise']]) {
      $(r).addEventListener('input', e => { u()[k] = Math.round(+e.target.value * 20) / 20; $(n).value = u()[k].toFixed(2); App.saveStateSoon(); });
      $(n).addEventListener('input', e => { const v = parseFloat(e.target.value); if (!isNaN(v)) { u()[k] = App.clamp(v, 0.01, 1); $(r).value = u()[k]; App.saveStateSoon(); } });
      $(n).addEventListener('change', () => { $(n).value = (+u()[k]).toFixed(2); });
    }
    num('#upKeepT', 'keep_colors', () => { $('#upKeepTO').textContent = (+u().keep_colors).toFixed(2); });
    num('#upKeepQ', 'qkeep_colors', () => { $('#upKeepQO').textContent = (+u().qkeep_colors).toFixed(2); });
    num('#upH3Keep', 'h3_keep', () => { $('#upH3KeepO').textContent = (+u().h3_keep).toFixed(2); });
    $('#upH3KeepMethod').addEventListener('change', e => { u().h3_keep_method = e.target.value; App.saveStateSoon(); });
    num('#upCnStrength', 'cn_strength', () => { $('#upCnStrengthO').textContent = (+u().cn_strength).toFixed(2); });
    num('#upCnEnd', 'cn_end', () => { $('#upCnEndO').textContent = (+u().cn_end).toFixed(2); });
    num('#upTileMp', 'tile_mp'); num('#upSteps', 'steps');
    App.numSlider('#upRestoreW', '#upRestoreWR', v => { u().restore_weight = v; planSoon(); App.saveStateSoon(); }, 1);
    $('#upModel').addEventListener('change', e => { u().upscale_model = e.target.value; App.saveStateSoon(); });
    $('#upCnType').addEventListener('change', e => { const x = u(); x.cn_type = e.target.value; x.cn_model = cnGuess(x.cn_type) || x.cn_model; App.renderUpscale(); App.saveStateSoon(); });
    $('#upCnModel').addEventListener('change', e => { u().cn_model = e.target.value; App.saveStateSoon(); });
    for (const [id, mode] of [['#upUnTile', 'tile'], ['#upUnCanny', 'canny']]) {
      $(id).addEventListener('change', e => {
        const x = u(), set = new Set(x.union_modes || []);
        e.target.checked ? set.add(mode) : set.delete(mode);
        if (!set.size) { set.add(mode === 'tile' ? 'canny' : 'tile'); }
        x.union_modes = Array.from(set); App.renderUpscale(); App.saveStateSoon();
      });
    }
    $('#upTurbo').addEventListener('change', e => { u().turbo = e.target.checked; App.renderUpscale(); App.saveStateSoon(); });
    App.numSlider('#upTurboW', '#upTurboWR', v => { u().turbo_weight = v; App.saveStateSoon(); }, 1);
    $('#upTurboLora').addEventListener('change', e => { u().turbo_lora = e.target.value; u()._turboPicked = true; App.saveStateSoon(); });
    $('#upRestoreLora').addEventListener('change', e => { u().restore_lora = e.target.value; u()._restorePicked = true; App.saveStateSoon(); });
    $('#upPrompt').addEventListener('input', e => { u().prompt = e.target.value; App.saveStateSoon(); });
    $('#upLlmTokens').addEventListener('input', e => { u().llm_tokens = +e.target.value ? App.clamp(Math.round(+e.target.value), 16, 2048) : 0; App.saveStateSoon(); });
    $('#upLlmPrompt').addEventListener('input', e => { u().llm_prompt = e.target.value; App.saveStateSoon(); App.renderUpscale(); });
    $('#upLlmOn').addEventListener('change', e => { u().llm_describe = e.target.checked; App.saveStateSoon(); App.renderUpscale(); plan(); });
    $('#upH3Desc').addEventListener('change', e => { u().h3_describe = e.target.checked; App.saveStateSoon(); App.renderUpscale(); plan(); });
    $('#upLlmClip').addEventListener('change', e => { u().llm_clip = e.target.value; App.saveStateSoon(); App.renderUpscale(); });
    $('#upLlmReuse').addEventListener('change', e => { u().llm_reuse = e.target.checked; App.saveStateSoon(); plan(); });
    $('#upPick').addEventListener('click', () => $('#fileUp').click());
    $('#upSrcThumb').addEventListener('click', () => $('#fileUp').click());
    $('#fileUp').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) App.setUpscaleSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, '')); });
    $('#upFromCanvas').addEventListener('click', () => {
      const t = App.tabById(App.lastCanvasTab) || App.tabs.find(x => x.mode === 'canvas');
      if (!t) { App.toast('There is no Canvas tab.'); return; }
      const src = App.withTab(t.id, () => { const c = App.boxPicture(App.bbox); return c ? c.toDataURL('image/png') : null; });
      if (!src) { App.toast(`Nothing visible inside the box in "${t.name}".`); return; }
      App.setUpscaleSource(src, `${t.name} box`);
    });
    $('#upOpen').addEventListener('click', () => { const r = U().results[U().sel]; if (r) App.viewImage(r.src, `${r.w} × ${r.h}` + (r.meta.file ? ' · ' + r.meta.file : '')); });
    const done = () => App.mode() === 'restore' ? 'Restored' : 'Upscaled';
    $('#upToCanvas').addEventListener('click', () => { const r = U().results[U().sel]; if (r) App.sendToCanvas(r.src, `${done()} ${r.w}×${r.h}`, false, r.meta); });
    $('#upNewCanvas').addEventListener('click', () => { const u = U(), r = u.results[u.sel]; if (r) App.newCanvasFrom(r.src, r.meta); else if (u.source) App.newCanvasFrom(u.source, null); });
    $('#upAgain').addEventListener('click', async () => { const r = U().results[U().sel]; if (r) App.setUpscaleSource(await App.toDataUrl(r.src), `${done().toLowerCase()} ${r.w}×${r.h}`); });
    const stage = $('#upView');
    stage.addEventListener('dragover', e => e.preventDefault());
    stage.addEventListener('drop', async e => {
      e.preventDefault(); e.stopPropagation();
      const f = Array.from(e.dataTransfer.files).find(x => x.type.startsWith('image/'));
      if (f) App.setUpscaleSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
    });
    $('#upPanel').addEventListener('dragover', e => e.preventDefault());
    $('#upPanel').addEventListener('drop', async e => {
      e.preventDefault();
      const f = Array.from(e.dataTransfer.files).find(x => x.type.startsWith('image/'));
      if (f) App.setUpscaleSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
    });
    initSv(); initCompare(); initDescToggle();
  };
})();

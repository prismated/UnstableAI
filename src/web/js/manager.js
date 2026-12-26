/* Manager (File › Model Manager): the models and node packs UnstableAI needs in ComfyUI.
   - Models: per family, what is there (also under another name, or a file you located) and what is missing;
     download the default (sized for most PCs) or, with "24 GB+ options", the full-precision files.
   - Node packs: the custom nodes UnstableAI uses; install into ComfyUI (then restart ComfyUI).
   - From a link: any Hugging Face / Civitai model; its type (LoRA, checkpoint, diffusion model, VAE …) is
     read from Civitai and from the file itself, and decides the ComfyUI folder.
   - API keys: Hugging Face token and Civitai key, for files behind a licence agreement or a login.
   It opens by itself on the first two starts while basic models are missing. */
'use strict';
(function () {
  const E = (t, p, ...k) => App.el(t, p, ...k);
  let st = null, wfs = null, tab = 'models', advanced = false, timer = 0, picked = new Map(), link = null, task = null;
  const gb = b => b == null ? '' : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e10 ? 0 : 1) + ' GB' : (b / 1e6).toFixed(0) + ' MB';
  const KINDS = [['checkpoints', 'Checkpoint'], ['diffusion_models', 'Diffusion model'], ['text_encoders', 'Text encoder'], ['vae', 'VAE'],
    ['loras', 'LoRA'], ['controlnet', 'ControlNet'], ['model_patches', 'Model patch (LLLite)'], ['ipadapter', 'IP-Adapter'],
    ['clip_vision', 'Image encoder (CLIP Vision)'], ['upscale_models', 'Upscale model'], ['seedvr2', 'SeedVR2 model'], ['embeddings', 'Embedding']];
  const D = () => $('#dlgManager');

  /* "Loading entries…" with a moving bar in the middle of the window, over whatever is shown meanwhile */
  const loader = (text = 'Loading entries…') => E('div', { class: 'mgrloading' },
    E('div', { class: 'mgrloadbox' }, E('div', null, text), E('div', { class: 'mgrbar' }, E('i'))));
  function busy(on, text) {
    const old = D().querySelector(':scope > .mgrloading');
    if (old) old.remove();
    if (on) D().append(loader(text));
  }
  let loads = 0;
  async function load() {
    busy(true); loads++;
    try { st = await App.api('/api/manager/status'); }
    catch (e) { $('#mgrBody').textContent = e.message; return; }
    finally { if (!--loads) busy(false); }
    render();
  }

  /* ---------------- models ---------------- */
  function slotRow(g, s, skipped) {
    const opts = s.options.filter(o => advanced || !o.advanced);
    const key = s.id;
    const sel = picked.get(key);
    const cb = E('input', { type: 'checkbox', disabled: !!s.have || skipped, checked: !!sel && !s.have });
    cb.addEventListener('change', () => { if (cb.checked) picked.set(key, +(osel.value || 0)); else picked.delete(key); summary(); });
    const osel = E('select', { class: 'mgropt', title: 'Which file to download' });
    for (const o of opts) osel.append(E('option', { value: o.i, title: o.file || '' }, `${o.label}${o.size_gb ? ` · ${o.size_gb} GB` : ''}${o.src === 'civitai' ? ' · Civitai' : ''}`));
    if (sel != null) osel.value = sel;
    osel.hidden = opts.length < 2 || !!s.have;
    osel.addEventListener('change', () => { if (picked.has(key)) picked.set(key, +osel.value); summary(); });
    const o0 = opts[0] || s.options[0];
    const cur = () => s.options[+osel.value] || o0;
    // what will be downloaded: the model's name (and file), not just the slot ("Checkpoint")
    const name = E('div', { class: 'mgrname' });
    const showName = () => {
      const o = cur(); name.textContent = '';
      if (s.have) return;
      name.append(...[E('span', { class: 'muted' }, 'Suggested: '), E('b', null, o.label || o.file || ''),
        o.file && o.file !== o.label ? E('span', { class: 'muted mgrfile' }, ' · ' + o.file) : null,
        o.src === 'civitai' ? E('span', { class: 'muted' }, ' · latest file from Civitai') : null,
        o.size_gb ? E('span', { class: 'muted' }, ` · ${o.size_gb < 0.1 ? Math.max(1, Math.round(o.size_gb * 1000)) + ' MB' : o.size_gb + ' GB'}`) : null,
        o.licence ? E('span', { class: 'muted' }, ' · Licence: ' + o.licence) : null].filter(Boolean));
    };
    osel.addEventListener('change', showName);
    showName();
    const have = s.have
      ? E('span', { class: 'mgrhave', title: s.have.path }, '✓ ', s.have.name, s.have.located ? E('span', { class: 'muted' }, ' (located)') : s.have.extra ? E('span', { class: 'muted' }, ' (other folder)') : null)
      : E('span', { class: 'mgrmiss' }, s.basic ? 'missing' : 'not installed');
    const src = E('a', { href: '#', class: 'mgrsrc', title: 'Open the source page in your browser', onclick: e => { e.preventDefault(); openUrl((s.options[+osel.value] || o0).page); } },
      (s.options[+osel.value] || o0).src === 'civitai' ? 'Civitai' : (s.options[+osel.value] || o0).src === 'hf' ? 'Hugging Face' : 'GitHub');
    const btns = E('span', { class: 'mgrbtns' });
    if (!s.have) {
      btns.append(E('button', { class: 'mini', title: 'Download this file now', disabled: skipped, onclick: () => download([{ slot: s.id, option: +(osel.value || 0) }]) }, 'Download'));
    }
    // a slot with a smaller and a larger file: the other one can be had as well
    if (s.have && s.more && opts.length > 1) {
      const o = opts.find(x => (x.file || '').toLowerCase() !== s.have.name.split(/[\\/]/).pop().toLowerCase());
      if (o) btns.append(E('button', { class: 'mini', title: `Also download ${o.file} (${o.size_gb} GB)`, onclick: () => download([{ slot: s.id, option: o.i }]) }, 'Other size…'));
    }
    btns.append(E('button', { class: 'mini', title: `Use a file you already have (any name, any folder). Outside ComfyUI's ${s.kind_label} folder it is linked into it.`, onclick: () => locate(s) }, s.have ? 'Change…' : 'Locate…'));
    if (s.have && s.have.located) btns.append(E('button', { class: 'mini', title: 'Forget the located file', onclick: () => unlocate(s) }, '×'));
    return E('div', { class: 'mgrrow' + (s.have ? ' ok' : '') },
      cb, E('div', { class: 'mgrlbl' }, E('b', null, s.label), s.label !== s.kind_label ? E('span', { class: 'muted' }, ` · ${s.kind_label}`) : null, !s.basic ? E('span', { class: 'tag' }, 'optional') : null, name),
      E('div', { class: 'mgrstate' }, have, ' ', !s.have ? src : null), osel, btns);
  }
  function renderModels(box) {
    const skip = new Set(st.skipped || []);
    for (const g of st.groups) {
      const skipped = g.family && skip.has(g.family);
      const miss = g.slots.filter(s => s.basic && !s.have && !(s.for && s.for.every(f => skip.has(f)))).length;
      const head = E('header', null, E('b', null, g.label),
        E('span', { class: miss && !skipped ? 'mgrcount bad' : 'mgrcount ok' }, skipped ? 'not needed' : miss ? `${miss} missing` : 'ready'));
      if (g.family) {
        const sk = E('label', { class: 'chk mgrskip', title: 'You don\'t use this family: no reminders for it' }, E('input', { type: 'checkbox', checked: !!skipped }), ' Not needed');
        sk.querySelector('input').addEventListener('change', async e => {
          try { st.skipped = (await App.api('/api/manager/skip', { family: g.family, skip: e.target.checked })).skipped; } catch (err) { App.toast(err.message); }
          for (const sl of g.slots) if (e.target.checked) picked.delete(sl.id);
          load();
        });
        head.append(sk);
      }
      const sec = E('section', { class: 'mgrgrp' + (skipped ? ' skipped' : '') }, head);
      for (const s of g.slots) {
        if (s.for && s.for.every(f => skip.has(f))) continue;
        sec.append(slotRow(g, s, skipped));
      }
      box.append(sec);
    }
  }
  function summary() {
    let n = 0, size = 0;
    for (const [sid, oi] of picked) {
      const s = st.groups.flatMap(g => g.slots).find(x => x.id === sid);
      if (!s || s.have) continue;
      n++; size += (s.options[oi] || s.options[0]).size_gb || 0;
    }
    $('#mgrSum').textContent = n ? `${n} selected · about ${size.toFixed(size >= 10 ? 0 : 1)} GB` : '';
    $('#mgrDlSel').disabled = !n;
  }
  function selectMissing() {
    const skip = new Set(st.skipped || []);
    for (const g of st.groups) {
      if (g.family && skip.has(g.family)) continue;
      for (const s of g.slots) if (s.basic && !s.have && !(s.for && s.for.every(f => skip.has(f)))) picked.set(s.id, 0);
    }
    render();
  }

  /* ---------------- node packs ---------------- */
  function renderPacks(box) {
    const sec = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'Custom node packs'), E('span', { class: 'muted' }, 'everything else UnstableAI uses is built into ComfyUI')));
    for (const p of st.packs) {
      const state = p.outdated ? E('span', { class: 'mgrmiss' }, '⚠ out of date', E('span', { class: 'muted' }, ' – ' + p.outdated))
        : p.installed ? E('span', { class: 'mgrhave' }, '✓ installed', p.loaded === false ? E('span', { class: 'muted' }, ' (loads at the next ComfyUI start)') : null)
        : E('span', { class: 'mgrmiss' }, p.basic ? 'missing' : 'not installed');
      const btn = !p.installed ? E('button', { class: 'mini', onclick: () => installPacks([p.id]) }, 'Install')
        : E('button', { class: 'mini' + (p.outdated ? ' primary' : ''), title: (p.local ? 'Copy the version that comes with UnstableAI' : p.git ? 'git pull' : 'Download the newest version over it') + ' – ComfyUI loads it at its next start',
            onclick: () => installPacks([p.id], true) }, 'Update');
      sec.append(E('div', { class: 'mgrrow' + (p.installed ? ' ok' : '') }, E('span'),
        E('div', { class: 'mgrlbl' }, E('b', null, p.label), !p.basic ? E('span', { class: 'tag' }, 'optional') : null, E('div', { class: 'muted' }, p.why)),
        E('div', { class: 'mgrstate' }, state, ' ', p.page ? E('a', { href: '#', class: 'mgrsrc', onclick: e => { e.preventDefault(); openUrl(p.page); } }, 'GitHub') : E('span', { class: 'muted' }, 'comes with UnstableAI')), E('span'), E('span', { class: 'mgrbtns' }, btn)));
    }
    box.append(sec);
    const miss = st.packs.filter(p => p.basic && !p.installed);
    if (miss.length) box.append(E('div', { class: 'btnrow' }, E('button', { class: 'primary', onclick: () => installPacks(miss.map(p => p.id)) }, `Install the ${miss.length} missing basic pack${miss.length > 1 ? 's' : ''}`)));
    if (task) box.append(taskBox());
  }
  function taskBox() {
    const t = task;
    const box = E('div', { class: 'mgrtask' }, E('b', null, t.title), E('div', { class: 'muted' }, t.state === 'failed' ? 'Failed: ' + t.error : t.step || '…'));
    if (t.progress != null && t.state === 'running') box.append(E('div', { class: 'mgrbar' }, E('i', { style: `width:${(t.progress * 100).toFixed(1)}%` })));
    box.append(E('pre', { class: 'mgrlog' }, (t.log || []).slice(-14).join('\n')));
    if (t.state === 'done' && t.result && t.result.restart) {
      box.append(E('div', { class: 'btnrow' },
        E('button', { class: 'primary', title: 'Close UnstableAI, stop ComfyUI and start both again so the new nodes load',
          onclick: () => { D().close(); App.requestRestart('The new node packs load when ComfyUI starts.'); } }, 'Restart UnstableAI + ComfyUI'),
        st.comfy_running_here ? E('button', { title: 'Only restart ComfyUI; this window stays open', onclick: restartComfy }, 'Only ComfyUI') : null));
    }
    return box;
  }
  async function installPacks(ids, update) {
    try { const r = await App.api('/api/manager/packs', { ids, update: !!update }); task = { id: r.task, title: update ? 'Updating…' : 'Installing…', state: 'running', log: [] }; pollTask(); }
    catch (e) { App.toast(e.message); }
    render();
  }
  async function pollTask() {
    if (!task) return;
    try { task = await App.api('/api/install/' + task.id); } catch (e) { return; }
    if (tab === 'packs' || tab === 'workflows') render();
    if (task.state === 'running') setTimeout(pollTask, 800); else { wfs = null; load(); }
  }
  async function restartComfy() {
    try { await App.api('/api/comfy/restart', {}); App.toast('ComfyUI is restarting…', 4000); } catch (e) { App.toast(e.message); }
  }

  /* ---------------- ComfyUI workflows ---------------- */
  async function loadWorkflows() {
    try { wfs = await App.api('/api/manager/workflows'); } catch (e) { wfs = { error: e.message }; }
    if (tab === 'workflows') render();
  }
  function renderWorkflows(box) {
    if (!wfs) { box.append(loader('Looking at ComfyUI…')); loadWorkflows(); return; }
    if (wfs.error) { box.append(E('div', { class: 'warn mgrerr' }, wfs.error)); return; }
    const list = wfs.workflows || [];
    // their nodes are all built into ComfyUI: what is missing comes with a newer ComfyUI, not with a node pack
    const lack = [...new Set(list.flatMap(w => w.missing_nodes))];
    const old = list.filter(w => w.comfy_old);
    const need = old.length ? old.map(w => w.min_comfy).sort().pop() : (list.filter(w => w.missing_nodes.length).map(w => w.min_comfy).filter(v => v !== '0.0.0').sort().pop() || 'a newer version');
    if (lack.length || old.length) {
      const how = wfs.updatable ? null
        : E('div', { class: 'muted' }, 'This ComfyUI is neither a git checkout nor the portable build – update it the way you installed it (ComfyUI Desktop updates itself).');
      box.append(E('div', { class: 'warnbox mgrwfwarn' },
        E('b', null, `ComfyUI ${wfs.comfy_version || ''} is too old for these workflows`), E('br'),
        lack.length ? `It has no ${lack.join(', ')}. ` : '',
        `These nodes are built into ComfyUI ${need} and later – no custom node pack provides them; updating ComfyUI adds them.`,
        how, wfs.updatable ? E('div', { class: 'btnrow' }, E('button', { class: 'primary', title: wfs.update_how === 'git'
          ? 'git pull in the ComfyUI folder, then its Python packages. The ComfyUI UnstableAI started is stopped and started again.'
          : 'The portable build\'s own updater, then its Python packages. The ComfyUI UnstableAI started is stopped and started again.',
          onclick: updateComfy }, 'Update ComfyUI')) : null));
    } else if (wfs.updatable) {
      box.append(E('div', { class: 'btnrow' }, E('span', { class: 'muted' }, `ComfyUI ${wfs.comfy_version || ''}`), E('button', { class: 'mini', title: 'Brings ComfyUI to its newest version, then its Python packages', onclick: updateComfy }, 'Update ComfyUI')));
    } else if (!list.some(w => w.comfy_reachable)) {
      box.append(E('div', { class: 'muted mgrwfwarn' }, 'ComfyUI is not running – start it to check that it has these workflows\' nodes.'));
    }
    const sec = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'ComfyUI workflows'),
      E('span', { class: 'muted' }, 'official templates, saved into ComfyUI\'s Workflows list with your model files set')));
    for (const w of list) {
      const miss = w.models.filter(m => !m.have && !m.optional);
      const packs = w.missing_packs || [];
      const nodesOk = w.comfy_reachable && !w.missing_nodes.length && !w.comfy_old && !packs.length;
      const models = E('div', { class: 'mgrwfmodels' }, ...w.models.map(m => E('span', { class: m.have ? 'mgrhave' : m.optional ? 'muted' : 'mgrmiss', title: m.have ? m.have : 'Template file: ' + m.template_file },
        m.have ? '✓ ' : m.optional ? '– ' : '✗ ', m.label, m.have && m.have.split(/[\\/]/).pop() !== m.template_file ? E('span', { class: 'muted' }, ` (${m.have.split(/[\\/]/).pop()})`) : null)));
      const state = E('div', { class: 'mgrstate' },
        w.installed ? E('span', { class: 'mgrhave', title: 'ComfyUI › Workflows › ' + w.save.replace(/\.json$/, '') }, '✓ in ComfyUI') : E('span', { class: 'mgrmiss' }, 'not installed'),
        E('br'), !w.comfy_reachable ? E('span', { class: 'muted' }, 'nodes: not checked') : nodesOk ? E('span', { class: 'mgrhave' }, '✓ nodes')
          : !w.missing_nodes.length && !w.comfy_old ? E('span', { class: 'mgrmiss', title: 'Installed with the workflow (Install); ComfyUI loads it at its next start' }, `needs ${packs.join(', ')}`)
          : E('span', { class: 'mgrmiss', title: w.missing_nodes.join(', ') }, `needs ComfyUI ${w.min_comfy !== '0.0.0' ? w.min_comfy + '+' : 'updated'}`),
        ' ', E('a', { href: '#', class: 'mgrsrc', onclick: e => { e.preventDefault(); openUrl(w.page); } }, 'Guide'));
      const btns = E('span', { class: 'mgrbtns' },
        E('button', { class: 'mini' + (w.installed ? '' : ' primary'), title: `Save it as Workflows › ${w.save.replace(/\.json$/, '')} in ComfyUI` + (w.installed ? ' (replaces the saved one)' : ''),
          onclick: () => installWorkflows([w.id]) }, w.installed ? 'Reinstall' : 'Install'),
        miss.length ? E('button', { class: 'mini', title: 'Download: ' + miss.map(m => m.label).join(', '),
          onclick: () => download(miss.map(m => ({ slot: m.slot, option: 0 }))) }, `Get ${miss.length} model${miss.length > 1 ? 's' : ''}`) : null);
      sec.append(E('div', { class: 'mgrrow mgrwf' + (w.installed && !miss.length && nodesOk ? ' ok' : '') }, E('span'),
        E('div', { class: 'mgrlbl' }, E('b', null, w.label), E('div', { class: 'muted' }, w.why), models), state, E('span'), btns));
    }
    box.append(sec);
    const todo = list.filter(w => !w.installed);
    if (todo.length > 1) box.append(E('div', { class: 'btnrow' }, E('button', { class: 'primary', onclick: () => installWorkflows(todo.map(w => w.id)) }, `Install all ${todo.length}`)));
    box.append(E('div', { class: 'muted mgrwfnote' }, 'In ComfyUI: Workflow › Open, or the Workflows panel › MOSS-Image / 3D. Files you have under other names are filled in for the template\'s ones. The TripoSplat workflow also installs UnstableAI\'s own nodes (its shape hint). ',
      'MOSS-Image has no image input of its own: the Image Edit workflow uses the Edit LoRA (Models › MOSS-Image) to change a picture by instruction. In UnstableAI: References › MOSS Edit.'));
    if (task) box.append(taskBox());
  }
  async function installWorkflows(ids) {
    try { const r = await App.api('/api/manager/workflows', { ids }); task = { id: r.task, title: 'Installing workflows…', state: 'running', log: [] }; pollTask(); }
    catch (e) { App.toast(e.message); }
    render();
  }
  async function updateComfy() {
    if (!confirm('Update ComfyUI now?\n\nIt is brought up to date in its folder (git pull or the portable updater) and its Python packages are updated. '
      + 'The ComfyUI that UnstableAI started is stopped for it and started again; a generation that is running is cancelled.')) return;
    try { const r = await App.api('/api/manager/update_comfy', {}); task = { id: r.task, title: 'Updating ComfyUI…', state: 'running', log: [] }; pollTask(); }
    catch (e) { App.toast(e.message, 9000); }
    render();
  }

  /* ---------------- from a link ---------------- */
  function renderLink(box) {
    const inp = E('input', { type: 'text', placeholder: 'https://huggingface.co/… or https://civitai.com/models/…', spellcheck: false, value: link ? link.url : '' });
    const go = E('button', { class: 'primary' }, 'Detect');
    const run = async () => {
      const url = inp.value.trim(); if (!url) return;
      link = { url, busy: true }; render();
      try { link = Object.assign(await App.api('/api/manager/detect', { link: url }), { url }); }
      catch (e) { link = { url, error: e.message }; }
      if (link.files) {
        link.files.forEach((f, i) => { f.on = link.files.length === 1 || f.primary || i === 0; });
        render();
        for (const f of link.files.slice(0, 8)) if (f.sniff) sniff(f);    // read the real type from the file header
      } else render();
    };
    go.addEventListener('click', run);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
    box.append(E('div', { class: 'note' }, 'Paste a model page or file link. The type – LoRA, checkpoint, diffusion model, VAE, text encoder, ControlNet … – comes from Civitai and from the file itself (its first bytes are read), and decides the ComfyUI folder. You can change it before installing.'),
      E('div', { class: 'pathrow mgrlink' }, inp, go));
    if (!link) return;
    if (link.busy) { box.append(E('div', { class: 'muted' }, 'Looking it up…')); return; }
    if (link.error) { box.append(E('div', { class: 'warn mgrerr' }, link.error)); return; }
    const sec = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, link.title || ''), E('a', { href: '#', class: 'mgrsrc', onclick: e => { e.preventDefault(); openUrl(link.page); } }, 'open page')));
    if (!link.files.length) sec.append(E('div', { class: 'muted', style: 'padding:8px 10px' }, 'No model files there.'));
    for (const f of link.files) {
      const cb = E('input', { type: 'checkbox', checked: !!f.on });
      cb.addEventListener('change', () => { f.on = cb.checked; });
      const ks = E('select', { class: 'mgropt', title: 'ComfyUI folder it goes into' });
      for (const [k, l] of KINDS) ks.append(E('option', { value: k }, l));
      ks.value = f.kind;
      ks.addEventListener('change', () => { f.kind = ks.value; f.note = 'chosen by you'; });
      sec.append(E('div', { class: 'mgrrow' }, cb, E('div', { class: 'mgrlbl' }, E('b', null, f.label), f.size ? E('span', { class: 'muted' }, ' · ' + gb(f.size)) : null),
        E('div', { class: 'mgrstate muted', title: f.note }, f.sniffing ? 'reading the file…' : f.note || ''), ks, E('span')));
    }
    box.append(sec);
    if (link.files.length) box.append(E('div', { class: 'btnrow' }, E('button', { class: 'primary', onclick: installLink }, 'Install selected')));
  }
  async function sniff(f) {
    f.sniffing = true; if (tab === 'link') render();
    try {
      const r = await App.api('/api/manager/sniff', f);
      if (r.kind) { f.kind = r.kind; f.note = r.note; } else if (r.error) f.note = (f.note || '') + ' – ' + r.error;
    } catch (e) { /* keep the guess */ }
    f.sniffing = false; if (tab === 'link') render();
  }
  async function installLink() {
    const items = (link.files || []).filter(f => f.on).map(f => ({ name: f.name, url: f.url, kind: f.kind, auth: f.auth, size: f.size, label: f.name }));
    if (!items.length) return;
    await download(items);
  }

  /* ---------------- folders & files ----------------
     1. another ComfyUI: all its models (its models/ folder) without copying them;
     2. your own folders, one type each (diffusion models, LoRAs, text encoders, VAE, ControlNets …);
     3. single model files: the type is read from the file (or chosen by you), then linked into ComfyUI.
     ComfyUI reads 1 and 2 when it starts (UnstableAI starts it with them); the Manager sees them right away. */
  let paths = null, added = [];
  async function loadPaths() {
    try { paths = await App.api('/api/manager/paths'); } catch (e) { paths = { error: e.message }; }
    if (tab === 'paths') render();
  }
  async function changePaths(body) {
    try { paths = await App.api('/api/manager/paths', body); } catch (e) { App.toast(e.message, 6000); return; }
    render(); load();
  }
  const pick = async (mode, title) => { try { return await App.api('/api/dialog', { mode, title }); } catch (e) { App.toast(e.message); return {}; } };
  const activeTag = a => a === true ? E('span', { class: 'mgrhave' }, '✓ ComfyUI reads it')
    : a === false ? E('span', { class: 'mgrmiss soft' }, 'ComfyUI reads it after a restart') : E('span', { class: 'muted' }, '');
  function renderPaths(box) {
    if (!paths) { box.append(loader()); loadPaths(); return; }
    if (paths.error) { box.append(E('div', { class: 'warn mgrerr' }, paths.error)); return; }
    // 0. where big models are downloaded (then linked into ComfyUI's models folders)
    const s0 = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'Download folder for big models'),
      E('span', { class: 'muted' }, (paths.store_groups || []).join(' · ') + ' – saved here (subfolders diffusion_models, text_encoders, vae, loras) and linked into ComfyUI')));
    const storeIn = E('input', { type: 'text', spellcheck: false, value: paths.store || '', placeholder: 'e.g. G:\\AI_3\\comfyui – empty: straight into ComfyUI\'s models folder' });
    const setStore = v => changePaths({ set_store: v });
    storeIn.addEventListener('keydown', e => { if (e.key === 'Enter') setStore(storeIn.value.trim()); });
    s0.append(E('div', { class: 'pathrow mgradd' }, storeIn,
      E('button', { onclick: async () => { const r = await pick('folder', 'Folder for big model downloads'); if (r.path) { storeIn.value = r.path.replace(/\//g, '\\'); setStore(storeIn.value); } } }, 'Browse…'),
      E('button', { class: 'primary', onclick: () => setStore(storeIn.value.trim()) }, 'Save')),
      E('div', { class: 'muted mgrempty' }, paths.store ? `Now: ${paths.store}. Windows needs Developer Mode (or administrator rights) for the links.`
        : 'Not set: these models go straight into ComfyUI\'s models folder.'));
    box.append(s0);
    // 1. another ComfyUI
    const s1 = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'Models from another ComfyUI'),
      E('span', { class: 'muted' }, 'use the models you already have there – nothing is copied')));
    for (const r of paths.roots) {
      const counts = Object.entries(r.counts || {}).map(([k, n]) => `${k}: ${n}`).join(' · ');
      s1.append(E('div', { class: 'mgrprow' + (r.ok ? '' : ' bad') },
        E('div', { class: 'mgrlbl' }, E('b', { class: 'mgrpath', title: r.models || r.path }, r.path), E('div', { class: 'muted' }, r.ok ? (counts || 'no model files found') : 'not found – is the drive connected?')),
        E('div', { class: 'mgrstate' }, r.ok ? activeTag(r.active) : null),
        E('span', { class: 'mgrbtns' }, E('button', { class: 'mini', title: 'Stop using this ComfyUI\'s models (its files are not touched)', onclick: () => changePaths({ remove_root: r.path }) }, 'Remove'))));
    }
    if (!paths.roots.length) s1.append(E('div', { class: 'mgrempty muted' }, 'None. Pick the folder of another ComfyUI (with main.py, or the portable folder) – or its models folder.'));
    const rootIn = E('input', { type: 'text', spellcheck: false, placeholder: 'e.g. D:\\ComfyUI_windows_portable' });
    const addRoot = () => rootIn.value.trim() && changePaths({ add_root: rootIn.value.trim() });
    rootIn.addEventListener('keydown', e => { if (e.key === 'Enter') addRoot(); });
    s1.append(E('div', { class: 'pathrow mgradd' }, rootIn,
      E('button', { onclick: async () => { const r = await pick('folder', 'Folder of the other ComfyUI'); if (r.path) { rootIn.value = r.path.replace(/\//g, '\\'); addRoot(); } } }, 'Browse…'),
      E('button', { class: 'primary', onclick: addRoot }, 'Add')));
    box.append(s1);

    // 2. your folders, per type
    const s2 = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'Your model folders'),
      E('span', { class: 'muted' }, 'extra folders ComfyUI reads, one type each')));
    for (const d of paths.dirs) {
      s2.append(E('div', { class: 'mgrprow' + (d.ok ? '' : ' bad') },
        E('div', { class: 'mgrlbl' }, E('b', null, d.kind_label), ' ', E('span', { class: 'mgrpath', title: d.path }, d.path),
          E('div', { class: 'muted' }, d.ok ? `${d.count} model file${d.count === 1 ? '' : 's'}` : 'not found')),
        E('div', { class: 'mgrstate' }, d.ok ? activeTag(d.active) : null),
        E('span', { class: 'mgrbtns' }, E('button', { class: 'mini', onclick: () => changePaths({ remove_dir: { kind: d.kind, path: d.path } }) }, 'Remove'))));
    }
    if (!paths.dirs.length) s2.append(E('div', { class: 'mgrempty muted' }, 'None. Add e.g. a LoRA collection on another drive.'));
    const kindSel = E('select', { class: 'mgropt', title: 'What the folder holds' });
    for (const [k, l] of paths.kinds) kindSel.append(E('option', { value: k }, l));
    kindSel.value = 'loras';
    const dirIn = E('input', { type: 'text', spellcheck: false, placeholder: 'folder with the models' });
    const addDir = () => dirIn.value.trim() && changePaths({ add_dir: { kind: kindSel.value, path: dirIn.value.trim() } });
    dirIn.addEventListener('keydown', e => { if (e.key === 'Enter') addDir(); });
    s2.append(E('div', { class: 'pathrow mgradd' }, kindSel, dirIn,
      E('button', { onclick: async () => { const r = await pick('folder', 'Folder with ' + kindSel.selectedOptions[0].textContent + ' files'); if (r.path) { dirIn.value = r.path.replace(/\//g, '\\'); addDir(); } } }, 'Browse…'),
      E('button', { class: 'primary', onclick: addDir }, 'Add')));
    box.append(s2);

    // 3. single files
    const s3 = E('section', { class: 'mgrgrp' }, E('header', null, E('b', null, 'Add model files'),
      E('span', { class: 'muted' }, '.safetensors · .gguf · .ckpt · .pt / .pth · .bin – the type is read from the file')));
    for (const f of added) {
      const ks = E('select', { class: 'mgropt', title: 'The type decides the ComfyUI folder', disabled: !!f.done });
      for (const [k, l] of paths.kinds) ks.append(E('option', { value: k }, l));
      if (f.kind) ks.value = f.kind;
      ks.addEventListener('change', () => { f.kind = ks.value; f.note = 'chosen by you'; render(); });
      const cb = E('input', { type: 'checkbox', checked: !!f.on && !f.error && !f.done, disabled: !!f.error || !!f.done });
      cb.addEventListener('change', () => { f.on = cb.checked; });
      s3.append(E('div', { class: 'mgrrow' + (f.done ? ' ok' : '') }, cb,
        E('div', { class: 'mgrlbl' }, E('b', { class: 'mgrpath', title: f.path }, f.name), f.size ? E('span', { class: 'muted' }, ' · ' + gb(f.size)) : null),
        E('div', { class: 'mgrstate' + (f.error ? ' warn' : ' muted'), title: f.note || f.error || '' }, f.done ? E('span', { class: 'mgrhave' }, '✓ ' + f.done) : f.error || f.note || ''),
        f.error ? E('span') : ks,
        E('span', { class: 'mgrbtns' }, E('button', { class: 'mini', title: 'Remove from this list', onclick: () => { added = added.filter(x => x !== f); render(); } }, '×'))));
    }
    const fileIn = E('input', { type: 'text', spellcheck: false, placeholder: 'path of a model file – or Choose files…' });
    const addPaths = async list => {
      list = list.map(x => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
      if (!list.length) return;
      try {
        const r = await App.api('/api/manager/classify', { paths: list });
        for (const f of r.files) { added = added.filter(x => x.path !== f.path); added.push(Object.assign(f, { on: !f.error })); }
      } catch (e) { App.toast(e.message); }
      fileIn.value = ''; render();
    };
    fileIn.addEventListener('keydown', e => { if (e.key === 'Enter') addPaths([fileIn.value]); });
    s3.append(E('div', { class: 'pathrow mgradd' }, fileIn,
      E('button', { onclick: async () => { const r = await pick('models', 'Model files to add'); addPaths(r.paths || (r.path ? [r.path] : [])); } }, 'Choose files…'),
      E('button', { onclick: () => addPaths([fileIn.value]) }, 'Check')));
    const todo = added.filter(f => f.on && !f.error && !f.done);
    if (added.length) s3.append(E('div', { class: 'btnrow' }, E('button', { class: 'primary', disabled: !todo.length, onclick: addFiles },
      todo.length ? `Add ${todo.length} file${todo.length > 1 ? 's' : ''} to ComfyUI` : 'Add to ComfyUI')));
    s3.append(E('div', { class: 'note' }, 'Files outside ComfyUI\'s folders are hard-linked into the right one (no extra disk space on the same drive), else linked or copied. To use a whole folder of them, add it under "Your model folders" instead.'));
    box.append(s3);

    const pending = paths.roots.some(r => r.ok && r.active === false) || paths.dirs.some(d => d.ok && d.active === false);
    if (pending) box.append(E('div', { class: 'note mgrpending' }, 'ComfyUI reads new folders when it starts. ',
      E('button', { class: 'primary', onclick: () => { D().close(); App.requestRestart('ComfyUI then reads your model folders.'); } }, 'Restart UnstableAI + ComfyUI'),
      paths.comfy_ours ? null : E('span', { class: 'muted' }, ' – ComfyUI was not started by UnstableAI: it reads them only when UnstableAI starts it (Preferences › ComfyUI › start with UnstableAI).')));
  }
  async function addFiles() {
    const todo = added.filter(f => f.on && !f.error && !f.done);
    try {
      const r = await App.api('/api/manager/add_files', { items: todo.map(f => ({ path: f.path, kind: f.kind })) });
      r.results.forEach((x, i) => { const f = todo[i]; if (x.ok) f.done = x.note; else { f.error = x.error; f.on = false; } });
    } catch (e) { App.toast(e.message); return; }
    try { await App.api('/api/manager/rescan', {}); } catch (e) { /* offline */ }
    App.loadModels && App.loadModels(true);
    render(); load();
  }

  /* ---------------- API keys ---------------- */
  function renderKeys(box) {
    const row = (id, label, set, help, url) => {
      const inp = E('input', { type: 'password', id, placeholder: set ? '•••••••• (saved – type to replace)' : 'not set', spellcheck: false, autocomplete: 'off' });
      return E('label', { class: 'col' }, E('span', null, label, ' ', E('span', { class: set ? 'mgrhave' : 'muted' }, set ? '✓ saved' : '')),
        E('span', { class: 'pathrow' }, inp, E('button', { type: 'button', class: 'mini', onclick: () => openUrl(url) }, 'Get one…')), E('span', { class: 'muted mgrhelp' }, help));
    };
    box.append(E('div', { class: 'note' }, 'Some files are behind a licence agreement (e.g. FLUX.2 Klein 9B) or need a login (many Civitai files). Accept the agreement once on the model page while logged in; with your key here the downloads then just work. Keys are kept in config.json on this PC only.'),
      row('mgrHf', 'Hugging Face token', st.keys.hf, 'huggingface.co › Settings › Access Tokens – a "Read" token is enough.', 'https://huggingface.co/settings/tokens'),
      row('mgrCiv', 'Civitai API key', st.keys.civitai, 'civitai.com › Account settings › API Keys.', 'https://civitai.com/user/account'),
      E('div', { class: 'btnrow' },
        E('button', { class: 'primary', onclick: saveKeys }, 'Save keys'),
        E('button', { onclick: () => saveKeys(true) }, 'Remove both')));
  }
  async function saveKeys(clear) {
    const body = {};
    if (clear === true) { body.hf_token = ''; body.civitai_key = ''; }
    else {
      if ($('#mgrHf').value.trim()) body.hf_token = $('#mgrHf').value.trim();
      if ($('#mgrCiv').value.trim()) body.civitai_key = $('#mgrCiv').value.trim();
    }
    try { st.keys = (await App.api('/api/manager/keys', body)).keys; App.toast('Saved.', 1500); } catch (e) { App.toast(e.message); }
    render();
  }

  /* ---------------- downloads ---------------- */
  /* some models come with terms to read first: asked once per download */
  function acceptAll(items) {
    return items.filter(it => {
      const s = it.slot && st && st.groups.flatMap(g => g.slots).find(x => x.id === it.slot), o = s && (s.options[it.option || 0] || s.options[0]);
      if (!o || !o.accept) return true;
      it.accepted = confirm(o.accept);
      return it.accepted;
    });
  }
  /* download from elsewhere (Upscale, Restoration): starts it; App.managerDownloads() follows it */
  App.managerDownload = async function (items) {
    if (!st) await load();
    items = acceptAll(items);
    if (!items.length) return false;
    const r = await App.api('/api/manager/download', { items });
    if (r.errors && r.errors.length) { App.toast(r.errors.join('\n'), 9000); return false; }
    return true;
  };
  App.managerSlot = async function (id) { if (!st) await load(); return st && st.groups.flatMap(g => g.slots).find(x => x.id === id); };
  async function download(items) {
    items = acceptAll(items);
    if (!items.length) return;
    try {
      const r = await App.api('/api/manager/download', { items });
      if (r.errors && r.errors.length) App.toast(r.errors.join('\n'), 8000);
      for (const it of items) if (it.slot) picked.delete(it.slot);
    } catch (e) { App.toast(e.message); }
    poll();
  }
  function renderDownloads() {
    const box = $('#mgrDl'); box.textContent = '';
    const list = (st && st.downloads) || [];
    box.hidden = !list.length;
    for (const d of list.slice().reverse()) {
      const pct = d.size ? Math.min(100, d.done / d.size * 100) : null;
      const state = { queued: 'waiting', running: d.size ? `${gb(d.done)} / ${gb(d.size)} · ${(d.rate / 1e6).toFixed(0)} MB/s` : gb(d.done),
        done: '✓ done' + (d.note ? ` (${d.note})` : ''), failed: 'failed', cancelled: 'cancelled', cancelling: 'stopping…' }[d.state];
      const btn = ['queued', 'running'].includes(d.state) ? E('button', { class: 'mini', onclick: () => act(d.id, 'cancel') }, 'Cancel')
        : ['failed', 'cancelled'].includes(d.state) ? E('button', { class: 'mini', onclick: () => act(d.id, 'retry') }, 'Retry') : E('span');
      box.append(E('div', { class: 'mgrdl ' + d.state, title: `${d.folder}\\${d.name}` },
        E('div', { class: 'mgrdlname' }, d.label, E('span', { class: 'muted' }, ` → ${d.folder.split(/[\\/]/).slice(-1)[0]}`)),
        E('div', { class: 'mgrbar' }, E('i', { style: `width:${pct == null ? (d.state === 'done' ? 100 : 0) : pct.toFixed(1)}%` })),
        E('div', { class: 'mgrdlstate' + (d.state === 'failed' ? ' warn' : '') }, d.state === 'failed' ? d.error : state), btn));
    }
    if (list.some(d => !['queued', 'running', 'cancelling'].includes(d.state)))
      box.append(E('div', { class: 'btnrow' }, E('button', { class: 'mini', onclick: () => act('-', 'clear') }, 'Clear finished')));
  }
  async function act(id, a) { try { st.downloads = (await App.api(`/api/manager/downloads/${id}/${a}`, {})).downloads; } catch (e) { App.toast(e.message); } renderDownloads(); poll(); }
  let wasActive = false;
  async function poll() {
    clearTimeout(timer);
    try { const r = await App.api('/api/manager/downloads'); if (st) st.downloads = r.downloads; } catch (e) { return; }
    renderDownloads();
    const active = st.downloads.some(d => ['queued', 'running', 'cancelling'].includes(d.state));
    if (wasActive && !active) {            // all finished: ComfyUI reads its folders again, the model lists refresh
      try { await App.api('/api/manager/rescan', {}); } catch (e) { /* offline */ }
      App.loadModels && App.loadModels(true);
      load();
    }
    wasActive = active;
    if (active || D().open) timer = setTimeout(poll, active ? 1000 : 4000);
  }

  /* ---------------- locate ---------------- */
  async function locate(s) {
    let path = null;
    try { path = (await App.api('/api/dialog', { mode: 'model', title: `Model file for: ${s.label}` })).path; } catch (e) { App.toast(e.message); return; }
    if (!path) return;
    try { const r = await App.api('/api/manager/locate', { slot: s.id, path }); App.toast(`${s.label}: ${r.note}`, 4000); }
    catch (e) { App.toast(e.message); return; }
    try { await App.api('/api/manager/rescan', {}); } catch (e) { /* offline */ }
    App.loadModels && App.loadModels(true);
    load();
  }
  async function unlocate(s) {
    try { await App.api('/api/manager/locate', { slot: s.id, remove: true }); } catch (e) { App.toast(e.message); }
    load();
  }
  function openUrl(u) { if (u) window.open(u, '_blank'); }

  /* ---------------- frame ---------------- */
  function render() {
    if (!st) return;
    for (const b of $$('#mgrTabs button')) b.classList.toggle('on', b.dataset.tab === tab);
    const box = $('#mgrBody'), keep = box.scrollTop; box.textContent = '';
    if (!st.root) box.append(E('div', { class: 'warn mgrerr' }, 'No ComfyUI folder set – Preferences › ComfyUI › Setup… (or the setup window at start).'));
    if (tab === 'models') renderModels(box);
    else if (tab === 'packs') renderPacks(box);
    else if (tab === 'workflows') renderWorkflows(box);
    else if (tab === 'link') renderLink(box);
    else if (tab === 'paths') renderPaths(box);
    else renderKeys(box);
    box.scrollTop = keep;
    const modelsTab = tab === 'models';
    $('#mgrFoot').hidden = !modelsTab;
    $('#mgrAdv').checked = advanced;
    const nMiss = (st.missing || []).length;
    $('#mgrTabs button[data-tab=models]').textContent = 'Models' + (st.missing.filter(m => !m.startsWith('pack.')).length ? ` (${st.missing.filter(m => !m.startsWith('pack.')).length} missing)` : '');
    $('#mgrTabs button[data-tab=packs]').textContent = 'Node packs' + (st.missing.some(m => m.startsWith('pack.')) ? ' (missing)' : '');
    $('#mgrStatus').textContent = nMiss ? `${nMiss} basic item${nMiss > 1 ? 's' : ''} missing` : 'Everything basic is in place';
    if (modelsTab) summary();
    renderDownloads();
  }

  /* sized from the real window (the interface scale is CSS zoom, which vw / vh do not follow) */
  function fit() {
    const z = App.Z ? App.Z() : 1;
    D().style.width = Math.min(1040, innerWidth * 0.95 / z) + 'px';
    D().style.height = Math.min(840, innerHeight * 0.92 / z) + 'px';
  }
  App.openManager = function (opts = {}) {
    fit();
    if (!D().open) D().showModal();
    if (opts.tab) tab = opts.tab;
    $('#mgrIntro').hidden = !opts.reminder;
    if (opts.reminder) $('#mgrIntro').textContent = `Some basic models or node packs UnstableAI uses are missing. Download what you need, locate files you already have under other names, or mark families you don't use as "Not needed". (This reminder shows on ${opts.left ? 'one more start' : 'no further starts'}; File › Model Manager opens it any time.)`;
    wfs = null;
    load().then(poll);
  };

  App.initManager = function () {
    for (const b of $$('#mgrTabs button')) b.addEventListener('click', () => { tab = b.dataset.tab; if (tab === 'paths') paths = null; if (tab === 'workflows') wfs = null; render(); });
    $('#mgrClose').addEventListener('click', () => D().close());
    $('#mgrAdv').addEventListener('change', e => { advanced = e.target.checked; render(); });
    $('#mgrSelMiss').addEventListener('click', selectMissing);
    $('#mgrDlSel').addEventListener('click', () => download([...picked].map(([slot, option]) => ({ slot, option }))));
    $('#mgrRefresh').addEventListener('click', () => { wfs = null; load(); });
    window.addEventListener('resize', () => { if (D().open) fit(); });
  };
  /* first two starts: open by itself while something basic is missing */
  App.managerStartup = async function () {
    if (App.WS) return;                  // not in extra workspace windows
    try {
      const r = await App.api('/api/manager/startup');
      if (r.open) App.openManager({ reminder: true, left: r.left });
    } catch (e) { /* offline */ }
  };
})();

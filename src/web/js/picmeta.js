/* A picture that carries UnstableAI's prompt and settings comes into a Canvas (dropped, pasted, imported): ask what to do with
   it - add it as a layer, open a new canvas with its settings, or load the settings into this canvas. */
'use strict';
(function () {
  let dlg = null;
  const base = n => String(n || '').split(/[\\/]/).pop().replace(/\.(safetensors|gguf|sft|ckpt|pt|pth|bin)$/i, '');
  /* settings that fit a Canvas tab? (an upscale's or a 3D view's do not) */
  App.metaFits = function (m) {
    if (!m || typeof m !== 'object' || ['upscale', 'restore', 'view3d', 'dream'].includes(m.tab)) return false;
    const s = m.settings || m, fam = s.family || m.family, known = App.models.families;
    return !!(m.settings || m.model || m.positive != null) && (!fam || !known || !Object.keys(known).length || !!known[fam]);
  };
  const lorasOf = m => ((m.loras && m.loras.length ? m.loras : (m.settings || {}).loras) || []).filter(l => l && l.name && l.enabled !== false);
  const have = (list, n) => !App.models.connected || !n || (list || []).some(o => o === n || base(o) === base(n));
  function rows(m) {
    const s = m.settings || {}, g = m.generation_size, E = App.el, out = [], add = (k, v, warn) => { if (v != null && v !== '') out.push(E('div', { class: 'pmrow' }, E('span', { class: 'muted' }, k), E('span', { class: warn ? 'pmwarn' : '' }, v))); };
    const model = m.model || s.model, M = App.models, known = [...(M.checkpoints || []), ...(M.unets || [])], miss = known.length && !have(known, model);
    add('Model', [m.family_label, base(model)].filter(Boolean).join(' · ') + (miss ? ' (not installed here)' : ''), miss);
    const lo = lorasOf(m); if (!lo.length) add('LoRA', 'none'); for (const l of lo) { const no = !have(M.loras, l.name); add('LoRA', `${base(l.name)} · ${l.weight ?? l.strength ?? 1}${no ? ' (not installed here)' : ''}`, no); }
    add('Seed', m.seed); add('Sampling', [m.steps != null && `${m.steps} steps`, m.cfg != null && `CFG ${m.cfg}`, m.sampler, m.scheduler].filter(Boolean).join(' · ')); if (g && g.w) add('Size', `${g.w} × ${g.h}`);
    return out;
  }
  /* -> 'layer' | 'new' | 'load' | 'both' | null (cancelled) */
  App.askPicture = function (src, name, m) {
    const E = App.el; if (dlg) dlg.remove();
    return new Promise(done => {
      let res = null; const both = E('input', { type: 'checkbox', checked: !!App.ui.metaBoth }); both.addEventListener('change', () => { App.ui.metaBoth = both.checked; App.saveStateSoon(); });
      const pick = (v, t, d, c) => E('button', { type: 'button', class: 'pmpick ' + (c || ''), onclick: () => { res = v === 'load' && both.checked ? 'both' : v; dlg.close(); } }, E('b', null, t), E('span', null, d));
      const p = m.positive || (m.settings || {}).positive || '';
      dlg = E('dialog', { id: 'dlgPicMeta' }, E('h3', null, 'This picture has UnstableAI settings'),
        E('div', { class: 'pmtop' }, E('img', { src, alt: '' }), E('div', { class: 'pminfo' }, E('div', { class: 'pmname' }, name), ...rows(m), p ? E('div', { class: 'pmprompt', title: p }, p) : null)),
        pick('layer', 'Add to this canvas as a layer', 'Only the picture. The layer remembers its prompt and settings; yours stay as they are.', 'primary'),
        pick('new', 'New canvas with these settings', 'A new Canvas tab with the picture as its layer and its prompt, model, LoRAs and seed in the panel.'),
        pick('load', 'Load the settings into this canvas', 'Replaces the prompt, model, LoRAs, sampling and seed in this tab. The layers stay.'),
        E('label', { class: 'chk pmboth' }, both, 'also add the picture as a layer'),
        E('div', { class: 'btnrow right' }, E('button', { type: 'button', onclick: () => dlg.close() }, 'Cancel')));
      dlg.addEventListener('close', () => { const d = dlg; dlg = null; d.remove(); done(res); });
      dlg.addEventListener('keydown', e => { if (e.key !== 'Escape') e.stopPropagation(); });
      document.body.append(dlg); dlg.showModal(); dlg.querySelector('.pmpick').focus();
    });
  };
  /* bring a picture into the current canvas; meta: what is known about it already, else file (PNG) is looked at. ask false: a layer, no question */
  App.bringPicture = async function (o) {               // {src, name, at, file, meta, ask}
    let m = o.meta || null;
    if (!m && o.file && o.file.type === 'image/png') { try { m = (await App.api('/api/png_meta', await App.readFile(o.file, 'buffer'), true)).meta || null; } catch (e) { /* not ours */ } }
    const act = o.ask !== false && App.metaFits(m) ? await App.askPicture(o.src, o.name, m) : 'layer';
    if (!act) return null;
    if (act === 'new') {
      App.newTab('canvas', { settings: JSON.parse(JSON.stringify(App.settings)), name: (o.name || '').slice(0, 30) || undefined });
      await App.openGenerated({ image: o.src, name: o.name, meta: m, meta_from: 'png' }); return App.active();
    }
    let L = null;
    if (act !== 'load') { L = await App.importImageSrc(o.src, o.name, o.at); if (L && m) { L.gen = App.genRecord(m); App.layersChanged(); } }
    if (act !== 'layer') App.reuseSettings(m);
    return L;
  };
})();

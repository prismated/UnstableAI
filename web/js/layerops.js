/* Operations on the selected layers (layer list buttons, right-click menus in the list and on the canvas):
   duplicate, delete, merge, show / hide, fit / stretch / crop to the bounding box, save to the outputs
   folder, and the prompt + settings each generated layer carries (L.gen). */
'use strict';
(function () {
  const GEN_KEYS = ['positive', 'negative', 'seed', 'model', 'clip', 'vae', 'family', 'family_label', 'loras', 'steps', 'cfg',
    'sampler', 'scheduler', 'denoise', 'mode', 'method', 'generation_size', 'file', 'settings', 'tab', 'regions', 'controls'];
  /* What a layer remembers about how it was made (from a result's metadata). */
  App.genRecord = function (meta) {
    if (!meta) return null;
    const g = {};
    for (const k of GEN_KEYS) if (meta[k] !== undefined) g[k] = meta[k];
    g.time = meta.time || new Date().toISOString().slice(0, 19).replace('T', ' ');
    return g;
  };

  const copyProps = L => { const { id, canvas, ctx, proc, _tb, procErr, procBusy, ver, _thumbKey, ...rest } = L; return JSON.parse(JSON.stringify(rest)); };
  function dup(L) {
    const D = App.newLayer(L.type, L.name + ' copy', copyProps(L));
    D.name = L.name + ' copy'; D.fromPsd = false;
    App.setLayerCanvas(D, App.cloneCanvas(L.canvas), L.x, L.y);
    return D;
  }
  App.duplicateSelected = function () {
    const sel = App.selected(); if (!sel.length) return;
    App.pushDocUndo();
    // the copies go on top of their group (above every other layer of that kind), in the same order
    // as the originals - not next to them; normalizeOrder keeps each kind in its own group
    const made = sel.slice().sort((a, b) => App.layers.indexOf(a) - App.layers.indexOf(b)).map(dup);
    App.layers.push(...made);
    App.activeId = made[made.length - 1].id; App.selIds = new Set(made.map(l => l.id));
    App.pristine = false;
    App.layersChanged();
  };
  App.deleteSelected = function () {
    const sel = App.selected(); if (!sel.length) return;
    App.pushDocUndo();              // Ctrl+Z brings them back
    const order = App.layers, first = order.indexOf(sel[0]);
    App.layers = order.filter(l => !sel.includes(l));
    const next = App.layers[Math.min(Math.max(0, first - 1), App.layers.length - 1)];
    App.activeId = next ? next.id : null; App.selIds = new Set(next ? [next.id] : []);
    App.pristine = false;
    App.layersChanged();
  };
  /* Several raster layers: flattened into the lowest one (each with its opacity and blending mode).
     One raster layer: merged into the raster layer below it. */
  App.mergeAllVisible = function () {
    const vis = App.layers.filter(l => l.type === 'raster' && l.visible);
    if (vis.length < 2) { App.toast('There are fewer than two visible raster layers.'); return; }
    App.selIds = new Set(vis.map(l => l.id));
    App.activeId = vis[vis.length - 1].id;
    App.mergeSelected();
  };
  App.mergeSelected = function () {
    let sel = App.selected().filter(l => l.type === 'raster');
    if (sel.length === 1) {
      const i = App.layers.indexOf(sel[0]);
      let j = i - 1; while (j >= 0 && App.layers[j].type !== 'raster') j--;
      if (j < 0) { App.toast('Merge needs another raster layer below, or select several raster layers (Ctrl+click).'); return; }
      sel = [App.layers[j], sel[0]];
    }
    if (sel.length < 2) { App.toast('Select two or more raster layers to merge (Ctrl+click in the list).'); return; }
    sel.sort((a, b) => App.layers.indexOf(a) - App.layers.indexOf(b));
    const x0 = Math.min(...sel.map(l => l.x)), y0 = Math.min(...sel.map(l => l.y));
    const x1 = Math.max(...sel.map(l => l.x + l.canvas.width)), y1 = Math.max(...sel.map(l => l.y + l.canvas.height));
    const c = App.makeCanvas(x1 - x0, y1 - y0), x = c.getContext('2d');
    for (const L of sel) {
      if (!L.visible) continue;
      x.globalAlpha = L.opacity; x.globalCompositeOperation = App.blendOp(L);
      x.drawImage(L.canvas, L.x - x0, L.y - y0);
    }
    const B = sel[0];
    App.pushDocUndo();              // undo restores every merged layer, not just the bottom one
    App.setLayerCanvas(B, c, x0, y0);
    B.opacity = 1; delete B.blend; B.visible = true;
    const gens = sel.map(l => l.gen).filter(Boolean);
    if (!B.gen && gens.length) B.gen = gens[gens.length - 1];
    App.layers = App.layers.filter(l => l === B || !sel.includes(l));
    App.activeId = B.id; App.selIds = new Set([B.id]);
    App.layersChanged();
    App.toast(`Merged ${sel.length} layers into "${B.name}".`, 2500);
  };
  App.setVisibleSelected = function (v) { App.pushDocUndo(); for (const L of App.selected()) L.visible = v; App.layersChanged(); };

  /* ---------- bounding box operations ---------- */
  function replaceCanvas(L, w, h, draw, x, y) {
    const c = App.makeCanvas(w, h), cx = c.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    draw(cx);
    App.pushUndo(L, L.canvas);                 // the old buffer is kept untouched as the undo copy
    App.setLayerCanvas(L, c, x, y);
  }
  App.fitToBox = function (layers, mode) {
    const b = App.bbox;
    let n = 0;
    App.undoGroup(() => {
      for (const L of layers) {
        const r = App.layerBounds(L); if (!r) continue;
        const sx = r.x - L.x, sy = r.y - L.y;
        if (mode === 'stretch') {
          replaceCanvas(L, b.w, b.h, cx => cx.drawImage(L.canvas, sx, sy, r.w, r.h, 0, 0, b.w, b.h), b.x, b.y);
        } else {
          const k = Math.min(b.w / r.w, b.h / r.h), w = Math.max(1, Math.round(r.w * k)), h = Math.max(1, Math.round(r.h * k));
          replaceCanvas(L, w, h, cx => cx.drawImage(L.canvas, sx, sy, r.w, r.h, 0, 0, w, h), b.x + Math.round((b.w - w) / 2), b.y + Math.round((b.h - h) / 2));
        }
        n++;
      }
    });
    if (!n) App.toast('Nothing to fit: the layer is empty.');
    App.layersChanged();
  };
  App.cropToBox = function (layers) {
    const b = App.bbox;
    App.undoGroup(() => {
      for (const L of layers) replaceCanvas(L, b.w, b.h, cx => cx.drawImage(L.canvas, L.x - b.x, L.y - b.y), b.x, b.y);
    });
    App.layersChanged();
    App.toast(layers.length > 1 ? `${layers.length} layers cropped to the box.` : `"${layers[0].name}" cropped to the box.`, 2500);
  };
  App.saveLayersToOutputs = async function (layers) {
    const saved = [];
    for (const L of layers) {
      const r = App.layerBounds(L);
      if (!r) continue;
      const c = App.makeCanvas(r.w, r.h);
      c.getContext('2d').drawImage(L.type === 'control' && App.procValid(L) ? L.proc.canvas : L.canvas, r.x - L.x, r.y - L.y, r.w, r.h, 0, 0, r.w, r.h);
      try {
        const res = await App.api('/api/save_layer', { image: c.toDataURL('image/png'), name: L.name, meta: Object.assign({}, L.gen || {}, { layer_type: L.type, position: { x: r.x, y: r.y, w: r.w, h: r.h } }) });
        saved.push(res.file);
      } catch (e) { App.toast(e.message, 5000); return; }
    }
    App.toast(saved.length ? `Saved ${saved.length === 1 ? saved[0] : saved.length + ' layers to the outputs folder'}` : 'Nothing to save: empty layer(s).', 5000);
  };

  /* ---------- menus ---------- */
  function popMenu(items, x, y) {
    const m = $('#tabMenu'); m.textContent = '';
    const closeSubs = keep => { for (const o of m.querySelectorAll(':scope > .submenu')) if (o !== keep) o.hidden = true; };
    for (const it of items) {
      if (!it) continue;
      if (it === '-') { if (m.lastChild && m.lastChild.tagName !== 'HR') m.append(App.el('hr')); continue; }
      if (it.sub) {                      // "Convert … To ›": a submenu that opens beside its item
        const subs = it.sub.filter(Boolean);
        const b = App.el('button', { disabled: !!it.disabled || !subs.some(t => !t.disabled), title: it.title || '', class: 'hassub' },
          App.el('span', null, it.label), App.el('span', { class: 'subarrow' }, '›'));
        const sm = App.el('div', { class: 'menulist submenu' });
        sm.hidden = true;
        for (const t of subs) {
          const sb = App.el('button', { disabled: !!t.disabled, title: t.title || '' }, t.label);
          sb.addEventListener('click', e => { e.stopPropagation(); m.hidden = true; t.run(); });
          sm.append(sb);
        }
        const open = () => {
          if (b.disabled) return;
          closeSubs(sm); sm.hidden = false; sm.classList.remove('left');
          sm.style.top = (b.offsetTop - 5) + 'px';
          if (sm.getBoundingClientRect().right > innerWidth - 8) sm.classList.add('left');
        };
        b.addEventListener('pointerenter', open);
        b.addEventListener('click', e => { e.stopPropagation(); open(); });
        m.append(b, sm);
        continue;
      }
      const b = App.el('button', { disabled: !!it.disabled, title: it.title || '', class: it.cls || '' }, it.label);
      b.addEventListener('pointerenter', () => closeSubs(null));
      b.addEventListener('click', () => { m.hidden = true; if (it.hover) App.setHoverLayer(null); it.run(); });
      if (it.hover) {                    // e.g. outline the layer an item stands for
        b.addEventListener('pointerenter', () => it.hover(true));
        b.addEventListener('pointerleave', () => it.hover(false));
      }
      m.append(b);
    }
    while (m.lastChild && m.lastChild.tagName === 'HR') m.lastChild.remove();
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 8)) / App.Z() + 'px'; m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 8)) / App.Z() + 'px';
  }
  App.popMenu = popMenu;
  /* Enable / disable for generation (one or several layers): masks, regions and control layers have their
     own switch; a raster layer is used when it is visible. */
  App.enableItem = function (list, s) {
    if (!list.length) return null;
    const on = list.every(App.isUsed);
    return { label: (on ? 'Disable' : 'Enable') + s, title: on ? 'Not used for generation (raster layers: hidden)' : 'Used for generation (raster layers: shown)',
      run: () => {
        App.pushDocUndo();
        for (const l of list) { if (l.type === 'raster') l.visible = !on; else l.enabled = !on; }
        App.layersChanged(); App.saveStateSoon && App.saveStateSoon();
      } };
  };
  /* conversions for the selection: inpaint <-> region masks, ControlNet -> raster */
  function convertItems(sel) {
    const inp = sel.filter(l => l.type === 'inpaint'), reg = sel.filter(l => l.type === 'region'), ctl = sel.filter(l => l.type === 'control');
    const n = a => a.length > 1 ? ` (${a.length})` : '';
    return [
      inp.length ? { label: 'Convert to regional prompt mask' + n(inp), run: () => App.convertMasks(inp, 'region', false) } : null,
      inp.length ? { label: 'Copy as regional prompt mask' + n(inp), title: 'A new region layer with the same shape; the inpaint mask stays', run: () => App.convertMasks(inp, 'region', true) } : null,
      reg.length ? { label: 'Convert to inpaint mask' + n(reg), title: 'The region\'s prompt and reference are dropped', run: () => App.convertMasks(reg, 'inpaint', false) } : null,
      reg.length ? { label: 'Copy as inpaint mask' + n(reg), title: 'A new inpaint mask with the same shape; the region stays', run: () => App.convertMasks(reg, 'inpaint', true) } : null,
      ctl.length ? { label: 'Convert to raster layer' + n(ctl), title: 'What you see (the processed map, if any) becomes an opaque raster layer with Normal blending', run: () => App.controlToRaster(ctl) } : null,
    ];
  }
  /* ---------- Copy / paste layers (the same canvas or another Canvas tab) ----------
     The copy holds each layer's pixels as they are now and all its settings (region prompt, ControlNet model …). */
  App.layerClip = null;
  App.copyLayers = function (list) {
    list = (list || App.selected()).slice().sort((a, b) => App.layers.indexOf(a) - App.layers.indexOf(b));
    if (!list.length) { App.toast('Select a layer first.'); return; }
    App.layerClip = { from: App.tabId, layers: list.map(L => ({ type: L.type, name: L.name, x: L.x, y: L.y, props: copyProps(L), canvas: App.cloneCanvas(L.canvas) })) };
    App.toast(`${list.length > 1 ? list.length + ' layers' : `"${list[0].name}"`} copied – paste with right-click › Paste in the Layers panel (this or another Canvas tab).`, 3500);
  };
  App.pasteLayers = function () {
    const c = App.layerClip;
    if (!c || !c.layers.length) { App.toast('No copied layers.'); return; }
    if (App.mode() !== 'canvas') { App.toast('Paste layers in a Canvas tab.'); return; }
    App.pushDocUndo();
    const names = new Set(App.layers.map(l => l.name));
    const made = c.layers.map(o => {
      let nm = o.name;
      if (names.has(nm)) { nm = o.name + ' copy'; let k = 2; while (names.has(nm)) nm = `${o.name} copy ${k++}`; }
      names.add(nm);
      const D = App.newLayer(o.type, nm, JSON.parse(JSON.stringify(o.props)));
      D.name = nm; D.fromPsd = false;
      App.setLayerCanvas(D, App.cloneCanvas(o.canvas), o.x, o.y);
      return D;
    });
    App.layers.push(...made);
    App.activeId = made[made.length - 1].id; App.selIds = new Set(made.map(l => l.id));
    App.pristine = false;
    App.layersChanged();
    App.saveStateSoon && App.saveStateSoon();
    App.toast(`Pasted ${made.length > 1 ? made.length + ' layers' : `"${made[0].name}"`}${c.from !== App.tabId ? ' from another tab' : ''}.`, 2500);
  };
  function pasteItem() {
    const n = App.layerClip ? App.layerClip.layers.length : 0;
    return { label: n > 1 ? `Paste ${n} layers` : 'Paste layer', disabled: !n,
      title: n ? 'The copied layer(s), at the same position, with their settings' : 'Copy layers first (right-click › Copy)', run: App.pasteLayers };
  }

  /* ---------- Send Bbox To… / Send Layer To… (Upscale, Refine, New Canvas, New Edit Canvas) ---------- */
  App.layerPicture = function (L) {
    const r = App.layerBounds(L);
    if (!r) return null;
    const c = App.makeCanvas(r.w, r.h);
    c.getContext('2d').drawImage(L.type === 'control' && App.procValid && App.procValid(L) ? L.proc.canvas : L.canvas, r.x - L.x, r.y - L.y, r.w, r.h, 0, 0, r.w, r.h);
    return c;
  };
  const EDIT_FAMILIES = { anima: 'Anima', qwen21: 'Qwen' };
  App.sendPicture = async function (c, where, label) {
    if (!c) { App.toast(where === 'box' ? 'Nothing visible inside the bounding box.' : 'Nothing to send.'); return; }
    const src = c.toDataURL('image/png'), from = (App.activeTab() || {}).name || 'Canvas';
    if (where === 'view3d') {                       // a new 3D View tab with the picture as its source
      App.newTab('view3d');
      await App.v3SetSource(src, `${from} · ${label}`);
      return;
    }
    if (where === 'upscale' || where === 'restore') {
      App.newTab(where);
      await App.setUpscaleSource(src, `${from} · ${label}`);
      App.saveStateSoon();
      return;
    }
    await App.newCanvasFrom(src, null);            // a new Canvas tab with this tab's settings, the picture as its layer
    const fam = where.startsWith('edit:') ? where.slice(5) : null;
    if (fam) {
      const t = App.activeTab();
      if (t) { t.name = `Edit (${EDIT_FAMILIES[fam]})`; t.renamed = true; App.renderTabs(); }
      if (App.models.families && App.models.families[fam]) {
        if (App.settings.family !== fam) App.switchFamily(fam);
        App.toast(`New tab "${t ? t.name : 'Edit'}": ${c.width} × ${c.height}, ${App.models.families[fam].label}.`, 3000);
      } else App.toast(`${EDIT_FAMILIES[fam] === 'Qwen' ? 'Qwen-Image 2.1' : 'Anima'} is not available (ComfyUI not connected, or no such models) – the family was not switched.`, 5000);
    }
    App.saveStateSoon();
  };
  function sendSub(get, label) {
    const go = where => () => App.sendPicture(get(), where, label);
    return [
      { label: 'Upscale', title: 'A new Upscale tab with this picture, with this tab\'s prompt and settings', run: go('upscale') },
      { label: 'Refine', title: 'A new Restoration tab with this picture (it refines the picture tile by tile)', run: go('restore') },
      { label: 'New Canvas', title: 'A new Canvas tab with this tab\'s settings: the picture as its layer, the box around it', run: go('canvas') },
      { label: 'New Edit Canvas (Anima)', title: 'A new Canvas tab with the picture, switched to Anima', run: go('edit:anima') },
      { label: 'New Edit Canvas (Qwen)', title: 'A new Canvas tab with the picture, switched to Qwen-Image 2.1', run: go('edit:qwen21') },
      { label: '3D View', title: 'A new 3D View tab with this picture: TripoSplat turns it into a 3D splat to look at from any side', run: go('view3d') },
    ];
  }
  const sendBoxItem = () => ({ label: 'Send Bbox To…', title: 'What is visible on the raster layers inside the bounding box', sub: sendSub(() => App.boxPicture(Object.assign({}, App.bbox)), 'bbox') });
  const sendLayerItem = L => ({ label: 'Send Layer To…', disabled: !L || L.type === 'inpaint' || L.type === 'region' || !App.layerBounds(L),
    title: L && (L.type === 'inpaint' || L.type === 'region') ? 'A mask is not a picture – use Send Bbox To, or right-click a raster layer' : 'This layer\'s picture (cropped to its painted pixels)',
    sub: sendSub(() => App.layerPicture(L), `layer "${L ? L.name : ''}"`) });

  /* ---------- Convert Layer To… / Convert Bbox To… (ControlNet layer, Reference) ---------- */
  const withPixels = l => l.type === 'raster' && App.layerBounds(l);
  function convertLayerItem(list) {
    const ras = list.filter(withPixels), s = ras.length > 1 ? ` (${ras.length})` : '';
    return { label: 'Convert Layer To…', title: 'The raster layer(s) under the pointer / selected', sub: [
      { label: 'ControlNet layer' + s, title: 'The layer becomes a ControlNet layer (pick a control model and a preprocessor)', disabled: !ras.length,
        run: () => App.convertLayersToControl(ras) },
      { label: 'Reference' + s, title: 'The layer\'s picture (cropped to its painted pixels) is added to the References; the layer stays', disabled: !ras.length,
        run: () => { for (const l of ras) App.layerAsRef(l); } },
    ] };
  }
  function convertBoxItem() {
    return { label: 'Convert Bbox To…', title: 'What is visible on the raster layers inside the bounding box', sub: [
      { label: 'ControlNet layer', title: 'A new ControlNet layer with the visible picture inside the bounding box', run: () => App.boxToControl() },
      { label: 'Reference', title: 'The visible picture inside the bounding box is added to the References', run: () => App.boxToRef() },
    ] };
  }
  function createMaskItem(list, x, y) {
    const src = list.filter(l => App.layerBounds(l)), s = src.length > 1 ? ` (${src.length})` : '';
    return { label: 'Create inpaint mask' + s, disabled: !src.length,
      title: 'One inpaint mask covering the layer(s), grown outward by an offset you choose', run: () => App.maskFromLayers(src, x, y) };
  }
  App.convertLayersToControl = function (list) {
    list = list.filter(l => l.type === 'raster');
    if (!list.length) return;
    App.pushDocUndo();
    for (const L of list) App.convertToControl(L, true);
    App.layersChanged();
    App.toast(`${list.length > 1 ? list.length + ' layers' : 'Layer'} converted to ControlNet. Pick a control model and a preprocessor.`, 4000);
  };
  App.boxToControl = function () {
    const b = Object.assign({}, App.bbox), c = App.boxPicture(b);
    if (!c) { App.toast('Nothing visible inside the bounding box.'); return; }
    const L = App.newLayer('control', null, { x: b.x, y: b.y, canvas: c });
    App.addLayer(L);
    App.toast(`"${L.name}" made from the bounding box. Pick a control model and a preprocessor.`, 4000);
  };
  App.boxToRef = function () {
    const c = App.boxPicture(Object.assign({}, App.bbox));
    if (!c) { App.toast('Nothing visible inside the bounding box.'); return; }
    App.addRef(c.toDataURL('image/png'));
    App.saveStateSoon();
    App.toast('The bounding box picture was added to the References.', 2000);
  };

  /* ---------- Create inpaint mask: the layers' shape grown outward by an offset ----------
     The pixels of the layers together (any alpha counts), then the exact distance of every pixel to that shape
     (Euclidean distance transform, Felzenszwalb & Huttenlocher) - so changing the offset only re-thresholds. */
  const MASK_MAX = 64;
  function edt(inside, W, H) {
    const INF = 1e20, n = Math.max(W, H), f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    const D = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) D[i] = inside[i] ? 0 : INF;
    const pass = (len, get, set) => {
      for (let q = 0; q < len; q++) f[q] = get(q);
      let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
      for (let q = 1; q < len; q++) {
        let sv = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (sv <= z[k]) { k--; sv = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
        k++; v[k] = q; z[k] = sv; z[k + 1] = INF;
      }
      k = 0;
      for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; const dq = q - v[k]; d[q] = dq * dq + f[v[k]]; }
      for (let q = 0; q < len; q++) set(q, d[q]);
    };
    for (let x = 0; x < W; x++) pass(H, y => D[y * W + x], (y, val) => { D[y * W + x] = val; });
    for (let y = 0; y < H; y++) { const o = y * W; pass(W, xx => D[o + xx], (xx, val) => { D[o + xx] = val; }); }
    for (let i = 0; i < W * H; i++) D[i] = Math.sqrt(D[i]);
    return D;
  }
  App.maskFromLayers = function (list, cx, cy) {
    closeMaskPanel(false);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const L of list) { const t = App.layerBounds(L); if (t) { x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y); x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h); } }
    if (x1 === -Infinity) { App.toast('Nothing painted on the chosen layer(s).'); return; }
    const R = { x: x0 - MASK_MAX - 1, y: y0 - MASK_MAX - 1, w: x1 - x0 + 2 * MASK_MAX + 2, h: y1 - y0 + 2 * MASK_MAX + 2 };
    const a = App.makeCanvas(R.w, R.h), ax = a.getContext('2d', { willReadFrequently: true });
    for (const L of list) ax.drawImage(L.canvas, L.x - R.x, L.y - R.y);
    const px = ax.getImageData(0, 0, R.w, R.h).data, inside = new Uint8Array(R.w * R.h);
    for (let i = 0; i < inside.length; i++) inside[i] = px[i * 4 + 3] > 8 ? 1 : 0;
    const dist = edt(inside, R.w, R.h);
    const color = '#ff4f7b', rgb = [1, 3, 5].map(i => parseInt(color.substr(i, 2), 16));
    const M = App.newLayer('inpaint', null, { x: R.x, y: R.y, canvas: App.makeCanvas(R.w, R.h), color });
    const img = M.ctx.createImageData(R.w, R.h), o = img.data;
    for (let i = 0; i < inside.length; i++) { o[i * 4] = rgb[0]; o[i * 4 + 1] = rgb[1]; o[i * 4 + 2] = rgb[2]; }
    const draw = r => {
      for (let i = 0; i < dist.length; i++) o[i * 4 + 3] = Math.round(255 * Math.max(0, Math.min(1, r + 0.5 - dist[i])));   // 1 px smooth edge
      M.ctx.putImageData(img, 0, 0);
      App.touch(M); App.requestRender();
    };
    let r = App.clamp(+(App.ui.maskOffset ?? 8), 0, MASK_MAX);
    draw(r);
    // a preview until Apply (no undo step yet): on top of the other masks
    App.layers.push(M); App.activeId = M.id; App.layersChanged();
    const val = App.el('b', null, r + ' px');
    const slider = App.el('input', { type: 'range', min: 0, max: MASK_MAX, step: 1, value: r });
    slider.addEventListener('input', () => { r = +slider.value; val.textContent = r + ' px'; draw(r); });
    const panel = App.el('div', { class: 'maskpanel' },
      App.el('div', { class: 'maskhead' }, App.el('span', null, 'Inpaint mask offset'), val),
      slider,
      App.el('div', { class: 'btnrow' },
        App.el('button', { onclick: () => closeMaskPanel(false) }, 'Cancel'),
        App.el('button', { class: 'primary', onclick: () => closeMaskPanel(true) }, 'Apply')));
    document.body.append(panel);
    const pr = panel.getBoundingClientRect();
    panel.style.left = Math.max(4, Math.min(cx - 20, innerWidth - pr.width - 8)) / App.Z() + 'px';
    panel.style.top = Math.max(4, Math.min(cy - 12, innerHeight - pr.height - 8)) / App.Z() + 'px';
    slider.focus();
    maskPanel = { panel, M, r: () => r };
  };
  let maskPanel = null;
  function closeMaskPanel(apply) {
    if (!maskPanel) return;
    const { panel, M } = maskPanel, r = maskPanel.r();
    maskPanel = null;
    panel.remove();
    const i = App.layers.indexOf(M);
    if (i < 0) return;
    App.layers.splice(i, 1);
    if (apply) {
      App.ui.maskOffset = r;
      App.pushDocUndo();                     // the step is "before the mask": Undo removes it
      App.layers.splice(i, 0, M); App.activeId = M.id;
      App.saveStateSoon && App.saveStateSoon();
      App.toast(`"${M.name}" created (${r} px around the layer${App.selected().length > 1 ? 's' : ''}).`, 2500);
    }
    App.layersChanged();
  }
  App.closeMaskPanel = closeMaskPanel;
  document.addEventListener('keydown', e => {
    if (!maskPanel) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMaskPanel(false); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); closeMaskPanel(true); }
  }, true);
  document.addEventListener('pointerdown', e => { if (maskPanel && !e.target.closest('.maskpanel')) closeMaskPanel(false); }, true);

  /* Right-click in the layer list (acts on the selection). */
  App.layerMenu = function (x, y) {
    const sel = App.selected(), n = sel.length, rasters = sel.filter(l => l.type === 'raster').length;
    const s = n > 1 ? ` (${n})` : '', L = App.active();
    popMenu([
      { label: 'Copy' + s, title: 'Copy the layer(s) – paste them here or in another Canvas tab', disabled: !n, run: () => App.copyLayers(sel) },
      pasteItem(),
      '-',
      { label: 'Duplicate' + s, run: App.duplicateSelected },
      { label: 'Delete' + s, run: App.deleteSelected },
      rasters >= 2 ? { label: `Merge ${rasters} selected layers`, title: 'Into one raster layer (hidden ones are left out)', run: App.mergeSelected } : (rasters === 1 ? { label: 'Merge down', title: 'Into the raster layer below', run: App.mergeSelected } : null),
      { label: 'Merge all visible raster layers', title: 'Every visible raster layer into one; hidden layers stay as they are',
        disabled: App.layers.filter(l => l.type === 'raster' && l.visible).length < 2, run: App.mergeAllVisible },
      '-',
      { label: sel.every(l => l.visible) ? 'Hide' + s : 'Show' + s, run: () => App.setVisibleSelected(!sel.every(l => l.visible)) },
      App.enableItem(sel, s),
      { label: 'Fit to bounding box' + s, title: 'Scale the content to fit inside the box, keeping its aspect ratio', run: () => App.fitToBox(sel, 'fit') },
      { label: 'Stretch to bounding box' + s, run: () => App.fitToBox(sel, 'stretch') },
      { label: 'Crop to bounding box' + s, title: 'Keep only what is inside the box', run: () => App.cropToBox(sel) },
      '-',
      { label: 'Save to outputs folder' + s, title: 'PNG of the layer content, with its recorded prompt and settings', run: () => App.saveLayersToOutputs(sel) },
      n === 1 && L && L.gen ? { label: 'Reuse its prompt & settings', run: () => App.reuseSettings(L.gen) } : null,
      convertLayerItem(sel),
      createMaskItem(sel, x, y),
      ...convertItems(sel),
      '-',
      { label: 'Select all layers', run: () => { App.selIds = new Set(App.layers.map(l => l.id)); if (!App.active() && App.layers.length) App.activeId = App.layers[App.layers.length - 1].id; App.layersChanged(); } },
    ], x, y);
  };
  /* Topmost visible layer with a pixel under world point p (any type). */
  App.layerAt = function (p) {
    const c = App.makeCanvas(1, 1), x = c.getContext('2d', { willReadFrequently: true });
    for (let i = App.layers.length - 1; i >= 0; i--) {
      const L = App.layers[i];
      if (!L.visible || p.x < L.x || p.y < L.y || p.x >= L.x + L.canvas.width || p.y >= L.y + L.canvas.height) continue;
      x.clearRect(0, 0, 1, 1);
      x.drawImage(L.canvas, Math.floor(p.x - L.x), Math.floor(p.y - L.y), 1, 1, 0, 0, 1, 1);
      if (x.getImageData(0, 0, 1, 1).data[3] > 8) return L;
    }
    return null;
  };
  /* Every visible layer with a pixel under world point p, topmost first (optionally of one type). */
  App.layersAt = function (p, type) {
    const c = App.makeCanvas(1, 1), x = c.getContext('2d', { willReadFrequently: true }), out = [];
    for (let i = App.layers.length - 1; i >= 0; i--) {
      const L = App.layers[i];
      if (!L.visible || (type && L.type !== type) || p.x < L.x || p.y < L.y || p.x >= L.x + L.canvas.width || p.y >= L.y + L.canvas.height) continue;
      x.clearRect(0, 0, 1, 1);
      x.drawImage(L.canvas, Math.floor(p.x - L.x), Math.floor(p.y - L.y), 1, 1, 0, 0, 1, 1);
      if (x.getImageData(0, 0, 1, 1).data[3] > 8) out.push(L);
    }
    return out;
  };
  /* Left click (Move tool, without dragging): the raster layer there becomes the current one; where several
     raster layers overlap, a menu lists them (top first) - hovering an entry outlines that layer. */
  App.pickRasterAt = function (p, cx, cy) {
    const hits = App.layersAt(p, 'raster');
    if (!hits.length) return;
    if (hits.length === 1) { if (hits[0] !== App.active() || App.selected().length > 1) App.selectLayer(hits[0], {}); return; }
    // opened after the click that follows this mouse-up (that click would close it again at once)
    setTimeout(() => popMenu([{ label: 'Raster layers here', disabled: true, run: () => {} }, '-',
      ...hits.map(L => ({ label: (L === App.active() ? '● ' : '\u2003') + L.name, title: L === App.active() ? 'The current layer' : 'Make this the current layer',
        cls: L === App.active() ? 'cur' : '', hover: on => App.setHoverLayer(on ? L : null), run: () => App.selectLayer(L, {}) }))], cx, cy), 0);
  };
  /* A raster layer's picture (cropped to its painted pixels) as a new reference image. */
  App.layerAsRef = function (L) {
    const r = App.layerBounds(L); if (!r) { App.toast('This layer is empty.'); return; }
    const c = App.makeCanvas(r.w, r.h);
    c.getContext('2d').drawImage(L.canvas, r.x - L.x, r.y - L.y, r.w, r.h, 0, 0, r.w, r.h);
    App.addRef(c.toDataURL('image/png'));
    App.saveStateSoon();
    App.toast(`"${L.name}" added to the references.`, 2000);
  };
  /* The picture inside the bounding box in a new Upscale / Restoration tab; the new tab starts with this tab's
     settings, so its prompt (and model, LoRAs …) come along. */
  App.sendBoxTo = async function (mode) {
    const b = Object.assign({}, App.bbox), c = App.boxPicture(b);
    if (!c) { App.toast('Nothing visible inside the bounding box.'); return; }
    const src = c.toDataURL('image/png'), from = (App.activeTab() || {}).name || 'Canvas';
    App.newTab(mode);
    await App.setUpscaleSource(src, `${from} · bbox ${b.w}×${b.h}`);
    App.saveStateSoon();
  };
  /* Right-click on the canvas: the layer under the pointer (or the selection, if it is part of it). */
  App.canvasMenu = function (p, x, y) {
    const hit = App.layerAt(p);
    if (hit && !App.isSelected(hit)) App.selectLayer(hit, {});
    const sel = App.selected(), L = hit || App.active();
    if (!L) {
      popMenu([{ label: 'No layer here', disabled: true, run: () => {} }, '-', convertBoxItem(), sendBoxItem()], x, y);
      return;
    }
    const many = sel.length > 1 ? sel : [L], s = many.length > 1 ? ` (${many.length})` : '';
    popMenu([
      { label: (many.length > 1 ? `${many.length} layers` : `"${L.name}"`), disabled: true, run: () => {} },
      '-',
      { label: 'Duplicate layer' + s, run: App.duplicateSelected },
      { label: 'Fit to bounding box' + s, title: 'Scale the content to fit inside the box, keeping its aspect ratio', run: () => App.fitToBox(many, 'fit') },
      { label: 'Stretch to bounding box' + s, run: () => App.fitToBox(many, 'stretch') },
      { label: 'Crop using bounding box' + s, run: () => App.cropToBox(many) },
      { label: 'Save to outputs folder' + s, run: () => App.saveLayersToOutputs(many) },
      '-',
      convertLayerItem(many),
      convertBoxItem(),
      createMaskItem(many, x, y),
      ...convertItems(many),
      '-',
      sendLayerItem(L),
      sendBoxItem(),
      '-',
      { label: 'Fit bbox to layer', title: 'Put the bounding box on this layer\'s content', run: () => App.boxAround([L]) },
      { label: 'Fit bbox to visible content', title: 'Put the bounding box on everything visible on the raster layers', run: () => App.boxAround(App.layers.filter(l => l.visible && l.type === 'raster')) },
      L.gen ? { label: 'Reuse its prompt & settings', run: () => App.reuseSettings(L.gen) } : null,
      { label: L.visible ? 'Hide' + s : 'Show' + s, run: () => App.setVisibleSelected(!L.visible) },
      App.enableItem(many, s),
      { label: 'Delete' + s, run: App.deleteSelected },
    ], x, y);
  };

  /* Bounding box around content WITHOUT empty pixels: an empty or half-transparent pixel inside the box
     counts as "to be outpainted", so the box is fitted to the fully opaque part and rounded INWARDS to
     the grid. Content that is not rectangular gets the largest box whose edges are all covered (unless
     that would lose more than half of it - then the opaque bounds are used and you are told). */
  App.boxAround = function (layers) {
    const vis = layers.filter(l => l.visible);
    const r = (() => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const L of vis) { const t = App.layerBounds(L); if (t) { x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y); x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h); } }
      return x1 === -Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    })();
    if (!r) { App.toast('Nothing visible to put the box around.'); return; }
    // alpha of the layers together (each counts at full opacity: what matters is whether pixels exist)
    const c = App.makeCanvas(r.w, r.h), cx = c.getContext('2d', { willReadFrequently: true });
    for (const L of vis) cx.drawImage(L.canvas, L.x - r.x, L.y - r.y);
    const d = cx.getImageData(0, 0, r.w, r.h).data, W = r.w, H = r.h;
    const solid = (x, y) => d[(y * W + x) * 4 + 3] >= 250;
    // opaque bounds
    let ox0 = W, oy0 = H, ox1 = -1, oy1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (solid(x, y)) { if (x < ox0) ox0 = x; if (x > ox1) ox1 = x; if (y < oy0) oy0 = y; if (y > oy1) oy1 = y; }
    if (ox1 < 0) { App.toast('The content has no fully opaque pixels – the box was not changed.'); return; }
    const G = App.GRID, S = Math.max(G, +App.settings.snap || G);
    const inward = (a0, a1, off) => { const s0 = Math.ceil((off + a0) / G) * G, s1 = Math.floor((off + a1 + 1) / G) * G; return [s0, s1]; };
    let [bx0, bx1] = inward(ox0, ox1, r.x), [by0, by1] = inward(oy0, oy1, r.y);
    const holeRow = (y, a, b) => { let n = 0; for (let x = a; x < b; x++) if (!solid(x, y)) n++; return n; };
    const holeCol = (x, a, b) => { let n = 0; for (let y = a; y < b; y++) if (!solid(x, y)) n++; return n; };
    const full = (bx1 - bx0) * (by1 - by0);
    // shrink the edge with the most uncovered pixels until all four edges are covered
    let guard = 0;
    while (bx1 - bx0 >= 64 && by1 - by0 >= 64 && guard++ < 2000) {
      const lx = bx0 - r.x, rx = bx1 - r.x - 1, ty = by0 - r.y, byy = by1 - r.y - 1;
      const holes = [holeCol(lx, ty, byy + 1), holeCol(rx, ty, byy + 1), holeRow(ty, lx, rx + 1), holeRow(byy, lx, rx + 1)];
      const worst = holes.indexOf(Math.max(...holes));
      if (!holes[worst]) break;
      if (worst === 0) bx0 += G; else if (worst === 1) bx1 -= G; else if (worst === 2) by0 += G; else by1 -= G;
    }
    let note = '';
    if ((bx1 - bx0) * (by1 - by0) < full * 0.5 || bx1 - bx0 < 64 || by1 - by0 < 64) {
      [bx0, bx1] = inward(ox0, ox1, r.x); [by0, by1] = inward(oy0, oy1, r.y);
      note = ' The content is not rectangular, so some corners stay empty (they would be outpainted).';
    }
    // the box size must be a multiple of the box snap: trim the far edges
    const w = Math.max(64, Math.floor((bx1 - bx0) / S) * S), h = Math.max(64, Math.floor((by1 - by0) / S) * S);
    App.setBBox(bx0, by0, w, h);
    const lost = (r.w - App.bbox.w) + (r.h - App.bbox.h);
    App.toast(`Box ${App.bbox.w} × ${App.bbox.h} inside the content` + (lost > 0 ? ' (edges trimmed to the grid / to covered pixels).' : '.') + note, 4000);
  };

  /* Layer settings panel: what a generated layer was made with. */
  App.genInfoBox = function (L) {
    const g = L.gen;
    const box = App.el('div', { class: 'geninfo' });
    if (!g) { box.append(App.el('div', { class: 'note' }, 'Painted / imported layer – no generation settings recorded.')); return box; }
    const loras = (g.loras || []).map(l => `${String(l.name).replace(/\.[^.]+$/, '')} ${l.weight}`).join(', ');
    const rows = [
      ['Prompt', g.positive], ['Negative', g.negative], ['Seed', g.seed], ['Model', [g.family_label, g.model].filter(Boolean).join(' · ')],
      ['Sampling', [g.steps && `${g.steps} steps`, g.cfg != null && `CFG ${g.cfg}`, g.sampler, g.scheduler, g.denoise != null && g.denoise < 1 && `denoise ${g.denoise}`].filter(Boolean).join(' · ')],
      ['LoRAs', loras], ['Made', [g.mode || g.method, g.generation_size && `${g.generation_size.w}×${g.generation_size.h}`, g.time].filter(Boolean).join(' · ')],
    ];
    const dl = App.el('div', { class: 'genrows' });
    for (const [k, v] of rows) if (v !== undefined && v !== null && v !== '') dl.append(App.el('span', { class: 'k' }, k), App.el('span', { class: 'v', title: String(v) }, String(v)));
    box.append(dl, App.el('div', { class: 'btnrow' },
      App.el('button', { title: 'Load this prompt, model, LoRAs, sampler and seed into the panel', onclick: () => App.reuseSettings(g) }, 'Reuse settings'),
      App.el('button', { onclick: () => navigator.clipboard && navigator.clipboard.writeText(g.positive || '').then(() => App.toast('Prompt copied.', 1500)) }, 'Copy prompt')));
    return box;
  };
})();

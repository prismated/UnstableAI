/* Shared state and helpers. All scripts hang their functions off the global App. */
'use strict';
const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

const App = {
  layers: [],
  groups: [],            // layer groups: {id, type, name, hid, off, collapsed} (layers.js)            // index 0 = bottom
  activeId: null,
  sel: null,             // the selection on the canvas (select.js)
  selIds: new Set(),
  bbox: { x: 0, y: 0, w: 1024, h: 1024 },
  view: { scale: 1, ox: 0, oy: 0 },
  tool: 'brush',
  brush: { size: 40, opacity: 1, hardness: 0.8, color: '#ffffff' },
  undo: [], redo: [],
  refs: [],              // {src, weight, enabled}
  models: { connected: false, families: {} },
  famMem: {},            // per-family remembered model + sampling choices
  psd: { path: '', mtime: 0, origin: null },
  staging: null,         // {items:[{img, meta, applied}], idx, picked, bbox, total, running}
  job: null,
  settings: {
    family: 'sdxl', model: '', clip: '', clip_type: '', vae: '',
    positive: '', negative: '', loras: [],
    steps: 28, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras', seed: 0, random_seed: true, count: 1,
    denoise: 0.75, mask_blur: 8, outpaint_blend: 64, soft_inpaint: true, color_transfer: false,
    degrid: true, degrid_mode: 'auto', degrid_limit: 0.02, degrid_skip: true,
    clip_skip: 1, rescale_cfg: 0.7, shift: 0, region_root: true, region_method: 'auto', region_feather: 16,
    scale_mode: 'none', box_lock: false, gen_w: 1024, gen_h: 1024, txt_w: 1024, txt_h: 1024, gen_scale: 1, gen_lock: true, snap: '8',
    headswap: false, hs_prompt: '', hs_lora: '', hs_lora_w: 1, hs_fast_lora: '', hs_steps: 0, hs_mp: 2,
    anima_ref_use: 'adapter', anima_ref_keep: 'cs', anima_ref_likeness: 'close', anima_ref_multi: 'same', anima_ref_engine: 'auto',
    anima_ref_caption: '', anima_ref_guidance: '', anima_ref_fidelity: '', anima_ref_end: '', anima_ref_mp: '', ref_calm_anima: true, ref_calm_moss: false, ref_calm_ipa: false, ref_calm_amount: 0.3,
    krea2_ref_use: 'identity', krea2_ref_pos: 'beside', krea2_ref_boost: '', krea2_ref_ground: '768', krea2_ref_lora: true, moss_ref_on: 'snapref', moss_edit_box: true, moss_edit_lora: '', moss_edit_strength: 1, moss_edit_format: 'Moss-Image-Edit', moss_edit_slg: true, moss_ref_keep: 'char', moss_ref_multi: 'same', moss_ref_char: 1, moss_ref_style: 1, moss_ref_strength: 1, moss_ref_fidelity: 1, moss_ref_bg: 'auto', moss_ref_slg: true, moss_ref_adapter: '', h3_pe: true, h3_box: true, h3_pe_tokens: '', h3_pe_think: true, krea2_layout_bg: '', krea2_box_order: 'yx',
    ast_base: '', ast_vae: '', ast_te: '', ast_lora: '',
  },
};

App.presets = {};         // name -> model set
App.IPA_ENCODERS = [['vit_h_plus', 'ViT-H Plus'], ['vit_h', 'ViT-H'], ['vit_g', 'ViT-G']];
App.IPA_MODES = [['full', 'Everything (subject, style, layout)'], ['style_low', 'Style'], ['style_strong', 'Style – strong'],
  ['style_only', 'Style – precise'], ['comp_only', 'Composition (layout, pose)'], ['comp_precise', 'Composition – precise'],
  ['style_comp', 'Style + composition (own weights)']];
App.IPA_TIPS = {
  full: 'The whole picture guides the result: subject, colours, style and layout (one weight).',
  style_low: 'Only the look – colours, brushwork, lighting. The prompt keeps the subject and layout.',
  style_strong: 'The look, pushed harder (also more of the picture\'s content leaks in).',
  style_only: 'The look with the least content leaking in – the cleanest style copy.',
  comp_only: 'Only the layout: placement, pose, framing. The prompt and model set the style.',
  comp_precise: 'Layout, followed more strictly.',
  style_comp: 'Style and layout from the same picture, each with its own weight.',
};
/* IP-Adapter influence controls, the same for image references and region references:
   Influence, its weight(s) (style + composition: two), and from / to (the part of the steps it acts in).
   k = property names on o: {mode, weight, ws, wc, start, end}. */
App.ipaControls = function (o, k, rerender) {
  const E = App.el, box = E('div', { class: 'ipactl' });
  const mode = o[k.mode] || 'full';
  const sel = App.optionSelect(App.IPA_MODES, mode, v => { o[k.mode] = v; rerender && rerender(); }, 'Influence – what the picture passes on');
  for (const op of sel.options) op.title = App.IPA_TIPS[op.value] || '';
  box.append(E('label', { class: 'ipainf', title: App.IPA_TIPS[mode] || '' }, 'Influence', sel));
  const num = (label, key, def, min, max, step, tip) => {
    const inp = E('input', { type: 'number', min, max, step, value: o[key] != null && o[key] !== '' ? o[key] : def, title: tip });
    inp.addEventListener('input', () => { o[key] = inp.value === '' ? null : +inp.value; App.saveStateSoon && App.saveStateSoon(); });
    return E('label', { title: tip }, label, inp);
  };
  // strengths: sliders (0.05 steps) with the value beside the label
  const slide = (label, key, def, min, max, step, tip) => {
    const v0 = o[key] != null && o[key] !== '' ? +o[key] : def;
    const val = E('span', { class: 'ipaval' }, v0.toFixed(2));
    const r = E('input', { type: 'range', min, max, step, value: v0, title: tip });
    r.addEventListener('input', () => { o[key] = +r.value; val.textContent = (+r.value).toFixed(2); App.saveStateSoon && App.saveStateSoon(); });
    return E('label', { class: 'ipaslide', title: tip }, E('span', { class: 'ipalab' }, label, val), r);
  };
  if (mode === 'style_comp') {
    if (o[k.ws] == null) o[k.ws] = o[k.weight] != null ? o[k.weight] : 0.8;
    if (o[k.wc] == null) o[k.wc] = o[k.weight] != null ? o[k.weight] : 0.8;
    box.append(slide('Style', k.ws, 0.8, 0, 2, 0.05, 'How much of the look (colours, brushwork, lighting)'),
      slide('Composition', k.wc, 0.8, 0, 2, 0.05, 'How much of the layout (placement, pose, framing)'));
  } else box.append(slide('Weight', k.weight, 0.8, 0, 2, 0.05, 'How strongly the picture guides the result'));
  const row = E('div', { class: 'ipanums' });
  row.append(num('From', k.start, 0, 0, 1, 0.05, 'Starts acting at this part of the steps (0 = from the first step)'),
    num('To', k.end, 1, 0, 1, 0.05, 'Stops acting after this part of the steps (1 = until the end). Lower lets the prompt finish the details.'));
  box.append(row);
  return box;
};
App.optionSelect = function (pairs, value, onchange, title) {
  const sel = App.el('select', { title: title || '' });
  for (const [v, t] of pairs) sel.append(App.el('option', { value: v }, t));
  sel.value = value;
  sel.addEventListener('change', () => onchange(sel.value));
  return sel;
};

App.clamp = (v, a, b) => Math.max(a, Math.min(b, v));
App.roundTo = (v, m) => Math.max(m, Math.round(v / m) * m);
App.fam = () => App.models.families[App.settings.family] || { label: App.settings.family, loader: 'checkpoint', native: 1024, multiple: 8, defaults: {}, features: {}, suggest: {}, notes: [] };

/* interface scale (Preferences > Interface): CSS zoom on the whole page. Mouse positions and element
   rectangles are in screen pixels; CSS lengths set from them are divided by App.Z(). */
App.Z = () => App.uiScale || 1;
App.setUiScale = function (s) {
  App.uiScale = Math.min(3, Math.max(0.5, +s || 1));
  document.documentElement.style.zoom = App.uiScale === 1 ? '' : String(App.uiScale);
  window.dispatchEvent(new Event('resize'));
  if (App.requestRender) App.requestRender();
};
App.el = function (tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) e.append(kid);
  return e;
};

App.makeCanvas = function (w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
};
App.cloneCanvas = function (src) {
  const c = App.makeCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
};

App.api = async function (path, body, raw) {
  const opt = body === undefined ? {} : {
    method: 'POST',
    headers: raw ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' },
    body: raw ? body : JSON.stringify(body),
  };
  let r;
  try { r = await fetch(path, opt); } catch (e) { throw new Error('The app server is not responding.'); }
  const type = r.headers.get('content-type') || '';
  if (!type.includes('json')) {
    if (!r.ok) throw new Error('Request failed (' + r.status + ')');
    return r;
  }
  const j = await r.json();
  if (!r.ok || j.error) throw Object.assign(new Error(j.error || 'Request failed (' + r.status + ')'), { data: j });
  return j;
};

App.loadImage = function (src) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('Could not read the image.'));
    im.src = src;
  });
};
App.readFile = function (file, how) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(fr.error);
    how === 'buffer' ? fr.readAsArrayBuffer(file) : fr.readAsDataURL(file);
  });
};

let toastTimer = 0;
App.toast = function (msg, ms) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms || 3500);
};

/* Persisted UI state (settings, box, brush, PSD path) lives in state.json on the server
   so it survives both browser and webview modes. Layers are not persisted - use PSD export. */
let stateTimer = 0;
App.stateBody = () => ({
  settings: App.settings, famMem: App.famMem, presets: App.presets, bbox: App.bbox, brush: App.brush,
  psdPath: App.psd.path, psdWatch: $('#psdWatch').checked, ui: App.ui,
  tabs: App.tabsState ? App.tabsState() : null,
});
App.flushState = function () { clearTimeout(stateTimer); return App.api('/api/state', App.stateBody()).catch(() => {}); };
App.saveStateSoon = function () {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    App.api('/api/state', App.stateBody()).catch(() => {});
    if (App.renderTabs) App.renderTabs();       // unsaved-changes marks
  }, 700);
};

/* Dialogs that stay inside the window (with a margin) and can be moved by their title.
   The interface scale is CSS zoom: screen pixels are divided by App.Z() for CSS lengths. */
App.DLG_MARGIN = 16;
App.keepDialogInView = function (dlg, pos) {
  if (!dlg || !dlg.open) return;
  const Z = App.Z(), M = App.DLG_MARGIN;
  dlg.style.maxWidth = (innerWidth - 2 * M) / Z + 'px';
  dlg.style.maxHeight = (innerHeight - 2 * M) / Z + 'px';
  dlg.style.overflow = 'auto';
  const r = dlg.getBoundingClientRect();
  let x = pos ? pos.x : r.left, y = pos ? pos.y : r.top;
  x = Math.min(Math.max(x, M), Math.max(M, innerWidth - M - r.width));
  y = Math.min(Math.max(y, M), Math.max(M, innerHeight - M - r.height));
  Object.assign(dlg.style, { margin: '0', position: 'fixed', left: x / Z + 'px', top: y / Z + 'px' });
};
App.centerDialog = function (dlg) {
  for (const k of ['margin', 'position', 'left', 'top']) dlg.style[k] = '';
  const Z = App.Z(), M = App.DLG_MARGIN;
  dlg.style.maxWidth = (innerWidth - 2 * M) / Z + 'px';
  dlg.style.maxHeight = (innerHeight - 2 * M) / Z + 'px';
  const r = dlg.getBoundingClientRect();
  App.keepDialogInView(dlg, { x: (innerWidth - r.width) / 2, y: Math.max(M, (innerHeight - r.height) / 2) });
};
App.movableDialog = function (dlg, handle) {
  handle = handle || dlg.querySelector('h3');
  if (!handle || dlg.dataset.movable) return;
  dlg.dataset.movable = '1';
  handle.classList.add('dlgdrag');
  handle.title = handle.title || 'Drag to move';
  let d = null;
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button, input, select')) return;
    e.preventDefault();
    const r = dlg.getBoundingClientRect();
    d = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', e => { if (d) App.keepDialogInView(dlg, { x: e.clientX - d.dx, y: e.clientY - d.dy }); });
  const end = () => { d = null; };
  handle.addEventListener('pointerup', end); handle.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => { if (dlg.open) App.keepDialogInView(dlg); });
};

/* Workflow tab: a small node editor for ComfyUI graphs, in the interface's own look.
   - The graph is ComfyUI's API format ({id: {class_type, inputs}}) plus where each node sits;
     node definitions come from ComfyUI (/object_info).
   - Only the essential nodes can be added here (loaders, text encode, sampler, latent, VAE, image);
     everything else: "Open in ComfyUI".
   - "Save workflow…" writes a real ComfyUI workflow file (the UI format, with these positions).
   Pan: drag the background (or middle button) · zoom: wheel · connect: drag from an output dot to an
   input dot · drag an input's dot away to disconnect · Delete removes the selected node · right-click
   for menus. */
'use strict';
(function () {
  const E = (t, p, ...k) => App.el(t, p, ...k);
  const WIDGETS = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO']);
  const DYN = ['COMFY_AUTOGROW', 'COMFY_DYNAMICCOMBO', 'COMFY_MATCHTYPE'];
  const TYPE_COLOR = { MODEL: '#b39ddb', CLIP: '#e6cf62', VAE: '#e57373', CONDITIONING: '#efa35a', LATENT: '#f06292',
    IMAGE: '#64b5f6', MASK: '#81c784', CONTROL_NET: '#4db6ac', CLIP_VISION: '#a1887f', UPSCALE_MODEL: '#90a4ae', IPADAPTER: '#ce93d8' };
  const ESSENTIAL = [
    ['Loaders', ['CheckpointLoaderSimple', 'UNETLoader', 'CLIPLoader', 'DualCLIPLoader', 'VAELoader', 'LoraLoader', 'LoraLoaderModelOnly', 'ControlNetLoader', 'UpscaleModelLoader']],
    ['Conditioning', ['CLIPTextEncode', 'ConditioningCombine', 'ControlNetApplyAdvanced']],
    ['Sampling', ['KSampler', 'KSamplerAdvanced']],
    ['Latent', ['EmptyLatentImage', 'EmptySD3LatentImage', 'VAEEncode', 'VAEDecode', 'LatentUpscaleBy']],
    ['Image', ['LoadImage', 'SaveImage', 'PreviewImage', 'ImageScale', 'ImageScaleBy', 'ImageUpscaleWithModel']],
  ];
  let info = null, infoBusy = null;
  let sel = null;                     // selected node id
  let world, svg, view, tmpPath = null;

  const W = () => App.wf;
  const isLink = v => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && Number.isInteger(v[1]);
  const clone = o => JSON.parse(JSON.stringify(o));
  const fresh = () => ({ nodes: {}, next: 1, view: { x: 60, y: 60, s: 0.8 }, name: 'workflow', source: null });
  App.freshWorkflow = fresh;

  async function loadInfo(refresh) {
    if (info && !refresh) return info;
    if (!infoBusy) infoBusy = App.api('/api/wf/info').then(r => { info = r.nodes || {}; return info; }).finally(() => { infoBusy = null; });
    return infoBusy;
  }
  const def = cls => (info && info[cls]) || null;
  function specOptions(spec) {
    if (!spec) return null;
    if (Array.isArray(spec[0])) return spec[0];
    if (spec[0] === 'COMBO' && spec[1] && Array.isArray(spec[1].options)) return spec[1].options;
    return null;
  }
  const specType = spec => (Array.isArray(spec[0]) ? 'COMBO' : spec[0]);
  const specMeta = spec => (spec && spec[1] && typeof spec[1] === 'object' && !Array.isArray(spec[1])) ? spec[1] : {};
  function orderedInputs(d) {
    const out = [], inp = (d && d.input) || {}, order = (d && d.input_order) || {};
    for (const sect of ['required', 'optional']) {
      const specs = inp[sect] || {};
      for (const n of order[sect] || Object.keys(specs)) if (specs[n]) out.push([n, specs[n], sect === 'optional']);
    }
    return out;
  }
  function widgetDefault(spec) {
    const m = specMeta(spec), o = specOptions(spec), t = specType(spec);
    if ('default' in m) return m.default;
    if (o && o.length) return o[0];
    return { INT: m.min || 0, FLOAT: m.min || 0, STRING: '', BOOLEAN: false }[t];
  }
  function outputsOf(cls) {
    const d = def(cls); if (!d) return [];
    const outs = d.output || [], names = d.output_name || outs;
    return outs.map((t, i) => ({ type: Array.isArray(t) ? 'COMBO' : t, name: names[i] || t }));
  }

  /* ---------- graph edits ---------- */
  function addNode(cls, x, y, inputs) {
    const d = def(cls); if (!d) { App.toast(`${cls} is not in this ComfyUI.`); return null; }
    const wf = W(), id = String(wf.next++);
    const vals = {};
    for (const [name, spec] of orderedInputs(d)) {
      if (DYN.some(p => String(spec[0]).startsWith(p))) continue;
      if (WIDGETS.has(specType(spec))) vals[name] = widgetDefault(spec);
    }
    wf.nodes[id] = { class_type: cls, inputs: Object.assign(vals, inputs || {}), pos: [Math.round(x), Math.round(y)], w: 300 };
    sel = id;
    return id;
  }
  function removeNode(id) {
    const wf = W();
    delete wf.nodes[id];
    for (const n of Object.values(wf.nodes)) for (const [k, v] of Object.entries(n.inputs)) if (isLink(v) && v[0] === id) disconnect(n, k);
    if (sel === id) sel = null;
  }
  function disconnect(n, name) {
    const spec = (orderedInputs(def(n.class_type)).find(x => x[0] === name) || [])[1];
    if (spec && WIDGETS.has(specType(spec))) n.inputs[name] = widgetDefault(spec);    // back to a widget
    else delete n.inputs[name];
  }
  function compatible(outType, inType) {
    if (!outType || !inType) return true;
    if (outType === '*' || inType === '*') return true;
    const a = String(outType).split(','), b = String(inType).split(',');
    return a.some(t => b.includes(t));
  }
  function changed() { App.saveStateSoon && App.saveStateSoon(); }

  /* ---------- rendering ---------- */
  function dotColor(t) { return TYPE_COLOR[t] || '#9e9e9e'; }
  function nodeEl(id, n) {
    const d = def(n.class_type);
    const el = E('div', { class: 'wfnode' + (sel === id ? ' sel' : '') + (d ? '' : ' unknown') });
    el.dataset.id = id;
    el.style.left = n.pos[0] + 'px'; el.style.top = n.pos[1] + 'px'; el.style.width = (n.w || 300) + 'px';
    const title = n.title || (d && d.display_name) || n.class_type;
    const head = E('div', { class: 'wfhead', title: n.class_type }, E('span', { class: 'wftitle' }, title),
      E('button', { class: 'wfx', title: 'Delete node', onclick: e => { e.stopPropagation(); removeNode(id); render(); changed(); } }, '×'));
    el.append(head);
    const body = E('div', { class: 'wfbody' });
    if (!d) { body.append(E('div', { class: 'wfnote' }, 'This ComfyUI has no such node.')); el.append(body); return el; }
    const slots = [], widgets = [];
    const known = new Set();
    for (const [name, spec, opt] of orderedInputs(d)) {
      known.add(name);
      if (DYN.some(p => String(spec[0]).startsWith(p))) continue;
      const t = specType(spec), v = n.inputs[name];
      if (WIDGETS.has(t) && !isLink(v)) widgets.push([name, spec, opt]);
      else slots.push({ name, type: t === 'COMBO' ? 'COMBO' : t, opt, linked: isLink(v) });
    }
    for (const [k, v] of Object.entries(n.inputs)) if (!known.has(k) && isLink(v)) slots.push({ name: k, type: '*', opt: true, linked: true });
    const outs = outputsOf(n.class_type);
    for (let i = 0; i < Math.max(slots.length, outs.length); i++) {
      const s = slots[i], o = outs[i];
      const row = E('div', { class: 'wfrow' });
      const left = E('span', { class: 'wfin' });
      if (s) {
        const dot = E('span', { class: 'wfdot' + (s.linked ? ' on' : ''), title: `${s.name}: ${s.type}` + (s.opt ? ' (optional)' : '') });
        dot.style.setProperty('--c', dotColor(s.type));
        dot.dataset.in = s.name; dot.dataset.type = s.type;
        left.append(dot, E('span', { class: 'wfname' + (s.opt ? ' opt' : '') }, s.name));
      }
      const right = E('span', { class: 'wfout' });
      if (o) {
        const dot = E('span', { class: 'wfdot', title: `${o.name}: ${o.type}` });
        dot.style.setProperty('--c', dotColor(o.type));
        dot.dataset.out = i; dot.dataset.type = o.type;
        right.append(E('span', { class: 'wfname' }, o.name), dot);
      }
      row.append(left, right);
      body.append(row);
    }
    for (const [name, spec] of widgets) body.append(widgetRow(n, name, spec));
    el.append(body);
    return el;
  }
  function widgetRow(n, name, spec) {
    const t = specType(spec), m = specMeta(spec), v = n.inputs[name];
    const set = val => { n.inputs[name] = val; changed(); };
    let ctl;
    if (t === 'COMBO') {
      const opts = (specOptions(spec) || []).slice();
      if (v != null && !opts.includes(v)) opts.unshift(v);
      ctl = E('select', { title: String(v ?? '') });
      for (const o of opts) ctl.append(E('option', { value: o }, String(o)));
      ctl.value = v;
      ctl.addEventListener('change', () => { set(ctl.value); ctl.title = ctl.value; });
    } else if (t === 'BOOLEAN') {
      ctl = E('input', { type: 'checkbox', checked: !!v });
      ctl.addEventListener('change', () => set(ctl.checked));
    } else if (t === 'INT' || t === 'FLOAT') {
      ctl = E('input', { type: 'number', value: v, step: m.step || (t === 'INT' ? 1 : 0.01), min: m.min, max: m.max, 'data-numbox': '1' });
      ctl.addEventListener('input', () => { if (ctl.value !== '') set(t === 'INT' ? Math.round(+ctl.value) : +ctl.value); });
      if (t === 'INT' && /seed/.test(name)) {
        const dice = E('button', { class: 'mini wfdice', title: 'New random seed', onclick: () => { const r = Math.floor(Math.random() * 2 ** 32); ctl.value = r; set(r); } }, '⚄');
        ctl = E('span', { class: 'wfseed' }, ctl, dice);
      }
    } else if (m.multiline) {
      ctl = E('textarea', { rows: 3, spellcheck: false, value: v ?? '' });
      ctl.value = v ?? '';
      ctl.addEventListener('input', () => set(ctl.value));
    } else {
      ctl = E('input', { type: 'text', value: v ?? '', spellcheck: false });
      ctl.addEventListener('input', () => set(ctl.value));
    }
    const row = E('label', { class: 'wfwidget' + (m.multiline ? ' multi' : ''), title: m.tooltip || name }, E('span', { class: 'wfwname' }, name), ctl);
    return row;
  }

  function localPos(el, stop) {
    let x = el.offsetWidth / 2, y = el.offsetHeight / 2, e = el;
    while (e && e !== stop) { x += e.offsetLeft; y += e.offsetTop; e = e.offsetParent; }
    return { x, y };
  }
  function dotPos(id, kind, key) {
    const el = world.querySelector(`.wfnode[data-id="${id}"] .wfdot[data-${kind}="${key}"]`);
    if (!el) return null;
    const p = localPos(el, world);
    return p;
  }
  const curve = (a, b) => { const dx = Math.max(40, Math.abs(b.x - a.x) * 0.5); return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`; };
  function drawLinks() {
    if (!svg) return;
    svg.textContent = '';
    const NS = 'http://www.w3.org/2000/svg';
    for (const [id, n] of Object.entries(W().nodes)) {
      for (const [k, v] of Object.entries(n.inputs)) {
        if (!isLink(v) || !W().nodes[v[0]]) continue;
        const a = dotPos(v[0], 'out', v[1]), b = dotPos(id, 'in', k);
        if (!a || !b) continue;
        const t = (outputsOf(W().nodes[v[0]].class_type)[v[1]] || {}).type;
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', curve(a, b));
        p.setAttribute('stroke', dotColor(t));
        p.setAttribute('class', 'wflink');
        svg.append(p);
      }
    }
    if (tmpPath) svg.append(tmpPath);
  }
  function applyView() {
    const v = W().view;
    world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
    const g = 24 * v.s;
    view.style.backgroundSize = `${g * 2}px ${g * 2}px`;
    view.style.backgroundPosition = `${v.x}px ${v.y}px`;
    $('#wfZoom').textContent = Math.round(v.s * 100) + '%';
  }
  function render() {
    if (App.mode() !== 'workflow' || !world) return;
    if (!W()) App.wf = fresh();
    world.querySelectorAll('.wfnode').forEach(e => e.remove());
    for (const [id, n] of Object.entries(W().nodes)) world.append(nodeEl(id, n));
    applyView();
    requestAnimationFrame(drawLinks);
    const count = Object.keys(W().nodes).length;
    $('#wfEmpty').hidden = count > 0;
    $('#wfInfo').textContent = `${count} node${count === 1 ? '' : 's'}` + (W().note ? ' · ' + W().note : '');
  }
  App.renderWorkflow = function () {
    if (App.mode() !== 'workflow') return;
    if (!info) { $('#wfInfo').textContent = 'Reading ComfyUI\'s nodes…'; loadInfo().then(render).catch(e => { $('#wfInfo').textContent = 'ComfyUI is not reachable: ' + e.message; }); return; }
    render();
  };

  /* ---------- interaction ---------- */
  const toWorld = (cx, cy) => {
    const r = view.getBoundingClientRect(), Z = App.Z(), v = W().view;
    return { x: ((cx - r.left) / Z - v.x) / v.s, y: ((cy - r.top) / Z - v.y) / v.s };
  };
  function startPan(e) {
    const v = W().view, x0 = e.clientX, y0 = e.clientY, ox = v.x, oy = v.y, Z = App.Z();
    view.setPointerCapture(e.pointerId);
    view.classList.add('panning');
    const mv = ev => { v.x = ox + (ev.clientX - x0) / Z; v.y = oy + (ev.clientY - y0) / Z; applyView(); };
    const up = () => { view.removeEventListener('pointermove', mv); view.removeEventListener('pointerup', up); view.classList.remove('panning'); changed(); };
    view.addEventListener('pointermove', mv); view.addEventListener('pointerup', up);
  }
  function startNodeDrag(e, id) {
    const n = W().nodes[id], el = world.querySelector(`.wfnode[data-id="${id}"]`);
    const p0 = toWorld(e.clientX, e.clientY), x0 = n.pos[0], y0 = n.pos[1];
    view.setPointerCapture(e.pointerId);
    const mv = ev => {
      const p = toWorld(ev.clientX, ev.clientY);
      n.pos = [Math.round(x0 + p.x - p0.x), Math.round(y0 + p.y - p0.y)];
      el.style.left = n.pos[0] + 'px'; el.style.top = n.pos[1] + 'px';
      drawLinks();
    };
    const up = () => { view.removeEventListener('pointermove', mv); view.removeEventListener('pointerup', up); changed(); };
    view.addEventListener('pointermove', mv); view.addEventListener('pointerup', up);
  }
  /* drag a link: from an output dot (new link), or from a connected input dot (re-route / disconnect) */
  function startLinkDrag(e, from) {
    const NS = 'http://www.w3.org/2000/svg';
    tmpPath = document.createElementNS(NS, 'path');
    tmpPath.setAttribute('class', 'wflink tmp');
    tmpPath.setAttribute('stroke', dotColor(from.type));
    const a = dotPos(from.id, 'out', from.slot);
    view.setPointerCapture(e.pointerId);
    const mv = ev => { const p = toWorld(ev.clientX, ev.clientY); tmpPath.setAttribute('d', curve(a, p)); drawLinks(); };
    mv(e);
    const up = ev => {
      view.removeEventListener('pointermove', mv); view.removeEventListener('pointerup', up);
      tmpPath = null;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      const dot = hit && hit.closest && hit.closest('.wfdot[data-in]');
      if (dot) {
        const tid = dot.closest('.wfnode').dataset.id, name = dot.dataset.in;
        if (tid === from.id) App.toast('A node cannot feed itself.');
        else if (!compatible(from.type, dot.dataset.type)) App.toast(`${from.type} does not fit ${name} (${dot.dataset.type}).`);
        else { W().nodes[tid].inputs[name] = [from.id, from.slot]; changed(); }
      } else {
        // dropped on empty space: offer the essential nodes that take this type, connected
        const p = toWorld(ev.clientX, ev.clientY);
        if (!hit || !hit.closest('.wfnode')) return addMenu(ev.clientX, ev.clientY, p, from);
      }
      render();
    };
    view.addEventListener('pointermove', mv); view.addEventListener('pointerup', up);
  }
  function onDown(e) {
    if (e.button === 1) { e.preventDefault(); return startPan(e); }
    if (e.button !== 0) return;
    const t = e.target;
    const dot = t.closest('.wfdot');
    if (dot) {
      e.preventDefault(); e.stopPropagation();
      const id = dot.closest('.wfnode').dataset.id;
      if (dot.dataset.out != null) return startLinkDrag(e, { id, slot: +dot.dataset.out, type: dot.dataset.type });
      const n = W().nodes[id], v = n.inputs[dot.dataset.in];
      if (isLink(v)) {                 // pick the link up from its input
        disconnect(n, dot.dataset.in); render(); changed();
        const src = W().nodes[v[0]];
        if (src) return startLinkDrag(e, { id: v[0], slot: v[1], type: (outputsOf(src.class_type)[v[1]] || {}).type });
      }
      return;
    }
    const nodeE = t.closest('.wfnode');
    if (nodeE) {
      const id = nodeE.dataset.id;
      if (sel !== id) { sel = id; world.querySelectorAll('.wfnode').forEach(x => x.classList.toggle('sel', x.dataset.id === id)); }
      if (t.closest('.wfhead') && !t.closest('button')) { e.preventDefault(); startNodeDrag(e, id); }
      return;
    }
    if (t.closest('.wftools')) return;
    sel = null; world.querySelectorAll('.wfnode.sel').forEach(x => x.classList.remove('sel'));
    e.preventDefault();
    startPan(e);
  }
  function onWheel(e) {
    if (e.target.closest('textarea, select') && !e.ctrlKey) return;
    e.preventDefault();
    const v = W().view, r = view.getBoundingClientRect(), Z = App.Z();
    const mx = (e.clientX - r.left) / Z, my = (e.clientY - r.top) / Z;
    const k = Math.exp(-e.deltaY * 0.0015), s = Math.min(2.5, Math.max(0.15, v.s * k));
    v.x = mx - (mx - v.x) * s / v.s; v.y = my - (my - v.y) * s / v.s; v.s = s;
    applyView(); changed();
  }

  /* ---------- menus ---------- */
  function popMenu(items, x, y) {
    const m = $('#tabMenu'); m.textContent = '';
    for (const it of items) {
      if (it === '-') { m.append(E('hr')); continue; }
      if (it.head) { m.append(E('div', { class: 'menuhead' }, it.head)); continue; }
      const b = E('button', { disabled: !!it.disabled, title: it.title || '' }, it.label);
      b.addEventListener('click', () => { m.hidden = true; it.run(); });
      m.append(b);
    }
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) / App.Z() + 'px';
    m.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) / App.Z() + 'px';
  }
  function essentialList(filterType) {
    const out = [];
    for (const [group, list] of ESSENTIAL) {
      const avail = list.filter(c => def(c) && (!filterType || orderedInputs(def(c)).some(([, sp]) => compatible(filterType, specType(sp)) && !WIDGETS.has(specType(sp)))));
      if (avail.length) out.push([group, avail]);
    }
    return out;
  }
  function addMenu(x, y, at, from) {
    const items = [];
    for (const [group, list] of essentialList(from && from.type)) {
      items.push({ head: group });
      for (const c of list) items.push({ label: def(c).display_name || c, title: c, run: () => {
        const id = addNode(c, at.x, at.y);
        if (id && from) {
          const slot = orderedInputs(def(c)).find(([, sp]) => !WIDGETS.has(specType(sp)) && compatible(from.type, specType(sp)));
          if (slot) W().nodes[id].inputs[slot[0]] = [from.id, from.slot];
        }
        render(); changed();
      } });
    }
    if (!items.length) items.push({ label: 'No essential node takes this – open in ComfyUI for more', disabled: true, run: () => {} });
    popMenu(items, x, y);
  }
  function nodeMenu(id, x, y) {
    const n = W().nodes[id];
    popMenu([
      { label: 'Rename…', run: () => { const t = prompt('Node title', n.title || (def(n.class_type) || {}).display_name || n.class_type); if (t != null) { n.title = t.trim() || undefined; render(); changed(); } } },
      { label: 'Duplicate', run: () => { const c = clone(n); const nid = String(W().next++); c.pos = [n.pos[0] + 30, n.pos[1] + 30]; W().nodes[nid] = c; sel = nid; render(); changed(); } },
      { label: 'Disconnect all inputs', run: () => { for (const k of Object.keys(n.inputs)) if (isLink(n.inputs[k])) disconnect(n, k); render(); changed(); } },
      '-',
      { label: 'Delete', run: () => { removeNode(id); render(); changed(); } },
    ], x, y);
  }
  function onContext(e) {
    e.preventDefault();
    const nodeE = e.target.closest('.wfnode');
    if (nodeE) return nodeMenu(nodeE.dataset.id, e.clientX, e.clientY);
    if (e.target.closest('.wftools')) return;
    addMenu(e.clientX, e.clientY, toWorld(e.clientX, e.clientY));
  }

  /* ---------- whole-graph actions ---------- */
  function arrange() {
    const nodes = W().nodes, depth = {};
    const dep = (id, stack = []) => {
      if (depth[id] != null) return depth[id];
      let d = 0;
      for (const v of Object.values(nodes[id].inputs)) if (isLink(v) && nodes[v[0]] && !stack.includes(v[0])) d = Math.max(d, dep(v[0], stack.concat(id)) + 1);
      return (depth[id] = d);
    };
    Object.keys(nodes).forEach(id => dep(id));
    const cols = {};
    for (const id of Object.keys(nodes).sort((a, b) => +a - +b)) (cols[depth[id]] = cols[depth[id]] || []).push(id);
    for (const [c, ids] of Object.entries(cols)) {
      let y = 0;
      for (const id of ids) {
        nodes[id].pos = [c * 360, y];
        const el = world.querySelector(`.wfnode[data-id="${id}"]`);
        y += (el ? el.offsetHeight : 160) + 40;
      }
    }
    render(); fit(); changed();
  }
  function fit() {
    const els = [...world.querySelectorAll('.wfnode')];
    if (!els.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const el of els) { const n = W().nodes[el.dataset.id]; x0 = Math.min(x0, n.pos[0]); y0 = Math.min(y0, n.pos[1]); x1 = Math.max(x1, n.pos[0] + el.offsetWidth); y1 = Math.max(y1, n.pos[1] + el.offsetHeight); }
    const r = view.getBoundingClientRect(), Z = App.Z(), vw = r.width / Z, vh = (r.height / Z) - 50;
    const s = Math.min(1.2, Math.max(0.15, Math.min((vw - 80) / (x1 - x0), (vh - 80) / (y1 - y0))));
    const v = W().view; v.s = s; v.x = (vw - (x1 - x0) * s) / 2 - x0 * s; v.y = 50 + (vh - (y1 - y0) * s) / 2 - y0 * s;
    applyView(); drawLinks(); changed();
  }
  App.wfFit = fit;
  const layout = () => Object.fromEntries(Object.entries(W().nodes).map(([id, n]) => [id, { pos: n.pos, w: n.w, title: n.title }]));
  const apiGraph = () => Object.fromEntries(Object.entries(W().nodes).map(([id, n]) => [id, { class_type: n.class_type, inputs: clone(n.inputs) }]));
  function setGraph(graph, lay, name, note) {
    const wf = fresh();
    wf.name = name || 'workflow'; wf.note = note || '';
    let mx = 0;
    for (const [id, n] of Object.entries(graph || {})) {
      const l = (lay || {})[id] || {};
      wf.nodes[id] = { class_type: n.class_type, inputs: clone(n.inputs || {}), pos: l.pos ? [Math.round(l.pos[0]), Math.round(l.pos[1])] : [0, 0], w: Math.min(520, Math.max(240, l.w || 300)), title: l.title };
      mx = Math.max(mx, parseInt(id, 10) || 0);
    }
    wf.next = mx + 1;
    App.wf = wf;
    const t = App.activeTab(); if (t) t.doc.wf = wf;
    render();
    requestAnimationFrame(() => { if (!lay || !Object.keys(lay).length) arrange(); else fit(); });
    changed();
  }
  /* the graph of another tab's current settings (built, not run) */
  async function graphOfTab(tabId) {
    const back = App.tabId;
    App.switchTab(tabId);
    let body;
    try { body = App.buildRequest(); } finally { App.switchTab(back); }
    return App.api('/api/workflow/build', body);
  }
  async function fromTab(tabId) {
    const t = App.tabById(tabId);
    try {
      const r = await graphOfTab(tabId);
      setGraph(r.graph, null, t.name, r.warnings && r.warnings.length ? r.warnings.join(' · ') : `from "${t.name}"`);
      W().source = tabId;
    } catch (e) { App.toast(e.message, 6000); }
  }
  function template() {
    const has = c => !!def(c);
    if (!has('CheckpointLoaderSimple')) { App.toast('This ComfyUI has no checkpoint loader.'); return; }
    App.wf = fresh(); const t = App.activeTab(); if (t) t.doc.wf = App.wf;
    const ck = addNode('CheckpointLoaderSimple', 0, 120);
    const pos = addNode('CLIPTextEncode', 380, 0, { text: 'a beautiful landscape, golden hour', clip: [ck, 1] });
    const neg = addNode('CLIPTextEncode', 380, 260, { text: 'blurry, low quality', clip: [ck, 1] });
    const lat = addNode('EmptyLatentImage', 380, 520, { width: 1024, height: 1024 });
    const ks = addNode('KSampler', 760, 120, { model: [ck, 0], positive: [pos, 0], negative: [neg, 0], latent_image: [lat, 0], seed: Math.floor(Math.random() * 2 ** 32) });
    const dec = addNode('VAEDecode', 1140, 120, { samples: [ks, 0], vae: [ck, 2] });
    addNode('SaveImage', 1420, 120, { images: [dec, 0], filename_prefix: 'UnstableAI' });
    W().name = 'text to image'; sel = null;
    render(); requestAnimationFrame(fit); changed();
  }
  async function openFile() {
    let path;
    try { path = (await App.api('/api/dialog', { mode: 'openjson', title: 'Open a ComfyUI workflow' })).path; } catch (e) { App.toast(e.message); return; }
    if (!path) return;
    try {
      const r = await App.api('/api/wf/import', { path });
      setGraph(r.graph, r.layout, path.split(/[\\/]/).pop().replace(/\.json$/i, ''), (r.warnings || []).join(' · '));
      if ((r.warnings || []).length) App.toast(r.warnings.join('\n'), 7000);
    } catch (e) { App.toast(e.message, 6000); }
  }
  async function save(format) {
    if (!Object.keys(W().nodes).length) { App.toast('The graph is empty.'); return; }
    let path = '';
    try { path = (await App.api('/api/dialog', { mode: 'savejson', title: format === 'api' ? 'Save API JSON' : 'Save ComfyUI workflow', name: (W().name || 'workflow') + (format === 'api' ? '_api' : '') })).path; }
    catch (e) { /* no dialog: outputs/workflows */ }
    if (path === '' && !confirm('Save into the outputs\\workflows folder?')) return;
    try {
      const r = await App.api('/api/wf/export', { graph: apiGraph(), layout: layout(), format, path });
      App.toast('Saved: ' + r.path, 5000);
    } catch (e) { App.toast(e.message, 6000); }
  }
  async function openInComfy() {
    if (!Object.keys(W().nodes).length) { App.toast('The graph is empty.'); return; }
    try {
      const r = await App.api('/api/workflow/open', { graph: apiGraph(), layout: layout(), source: 'tab', name: W().name || (App.activeTab() || {}).name });
      App.toast(r.saved_as ? `In ComfyUI's Workflows panel as "${r.saved_as}" (press W there).` : `Saved to ${r.file} – drag it onto ComfyUI.`, 6000);
    } catch (e) { App.toast(e.message, 6000); }
  }
  function sourceMenu(e) {
    const tabs = App.tabs.filter(t => t.mode !== 'workflow');
    const b = e.currentTarget.getBoundingClientRect();
    popMenu([
      { head: 'Current settings of a tab' },
      ...tabs.map(t => ({ label: `${t.name}`, title: `${App.MODES[t.mode].label} tab – its graph as it would be generated now`, run: () => fromTab(t.id) })),
      '-',
      { label: 'Last generation', run: async () => { try { const r = await App.api('/api/workflow/last'); if (r.graph) setGraph(r.graph, null, 'last generation', 'last generation'); else App.toast(r.error || 'Nothing generated yet.'); } catch (err) { App.toast(err.message); } } },
      { label: 'Simple text to image', run: template },
      { label: 'Empty', run: () => setGraph({}, {}, 'workflow', '') },
      '-',
      { label: 'Open workflow file…', run: openFile },
    ], b.left, b.bottom + 4);
  }
  function addGroupMenu(e, group) {
    const list = (essentialList().find(g => g[0] === group) || [null, []])[1];
    const b = e.currentTarget.getBoundingClientRect(), r = view.getBoundingClientRect();
    const at = toWorld(r.left + r.width / 2 - 120, r.top + r.height / 2 - 60);
    popMenu(list.map(c => ({ label: def(c).display_name || c, title: c, run: () => { addNode(c, at.x + Math.random() * 40, at.y + Math.random() * 40); render(); changed(); } })), b.left, b.bottom + 4);
  }

  /* Top bar "Workflow": the current tab's graph in a Workflow tab (reused for the same source tab). */
  App.openWorkflowTab = async function () {
    if (App.mode() === 'workflow') { App.renderWorkflow(); return; }
    const src = App.activeTab();
    let r;
    try { await loadInfo(); r = await App.api('/api/workflow/build', App.buildRequest()); }
    catch (e) { App.toast(e.message, 6000); return; }
    let t = App.tabs.find(x => x.mode === 'workflow' && x.doc.wf && x.doc.wf.source === src.id);
    if (t) App.switchTab(t.id);
    else t = App.newTab('workflow', { name: 'Workflow · ' + src.name });
    setGraph(r.graph, null, src.name, r.warnings && r.warnings.length ? r.warnings.join(' · ') : `from "${src.name}"`);
    W().source = src.id;
  };

  App.initWorkflowEditor = function () {
    view = $('#wfView'); world = $('#wfWorld'); svg = $('#wfLinks');
    view.addEventListener('pointerdown', onDown);
    view.addEventListener('wheel', onWheel, { passive: false });
    view.addEventListener('contextmenu', onContext);
    window.addEventListener('keydown', e => {
      if (App.mode() !== 'workflow' || !sel) return;
      const ae = document.activeElement;
      if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeNode(sel); render(); changed(); }
    });
    $('#wfSource').addEventListener('click', sourceMenu);
    for (const b of $$('#wfAdd [data-group]')) b.addEventListener('click', e => addGroupMenu(e, b.dataset.group));
    $('#wfArrange').addEventListener('click', arrange);
    $('#wfFitBtn').addEventListener('click', fit);
    $('#wfSave').addEventListener('click', () => save('ui'));
    $('#wfSaveApi').addEventListener('click', () => save('api'));
    $('#wfOpenComfy').addEventListener('click', openInComfy);
    $('#wfReload').addEventListener('click', async () => { info = null; await loadInfo(true).catch(e => App.toast(e.message)); render(); });
    new ResizeObserver(() => { if (App.mode() === 'workflow') drawLinks(); }).observe(view);
  };
})();

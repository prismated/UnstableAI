/* Prompt boxes: coloured outlines on the canvas that say WHERE something goes - "the woman from Image_1, red coat" in
   one box, "the man from Image_2" in another. Not painted regions: a simple hint of placement that the model gets in
   the prompt (Krea 2: its JSON layout caption with a bbox per element; other models: a sentence per box).
   At generation only the part of a box inside the bounding box counts, measured on the bounding box.
   Kept per canvas tab (App.pboxes); drawn and edited with the Prompt box tool (P). */
(function () {
  const $ = s => document.querySelector(s);
  const COLORS = ['#ff5a5a', '#4db3ff', '#5ad46a', '#ffb340', '#c77dff', '#ff7fc8', '#40d9d0', '#e6e65a'];
  const HANDLE = 8, MIN = 16;
  let sel = null;                                  // the selected box id (this tab)
  const boxes = () => App.pboxes || (App.pboxes = []);
  const byId = id => boxes().find(b => b.id === id) || null;
  const clone = () => boxes().map(b => Object.assign({}, b));
  const changed = () => { App.requestRender(); App.saveStateSoon(); render(); };
  const nextColor = () => { const used = new Set(boxes().map(b => b.color)); return COLORS.find(c => !used.has(c)) || COLORS[boxes().length % COLORS.length]; };

  function handles(r) {
    const xs = [r.x, r.x + r.w / 2, r.x + r.w], ys = [r.y, r.y + r.h / 2, r.y + r.h], out = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (i !== 1 || j !== 1) out.push({ x: xs[i], y: ys[j], hx: i - 1, hy: j - 1 });
    return out;
  }
  function hitHandle(p, r) {
    const tol = (HANDLE + 4) / App.view.scale;
    return handles(r).find(h => Math.abs(h.x - p.x) <= tol && Math.abs(h.y - p.y) <= tol) || null;
  }
  const inside = (p, r) => p.x >= r.x && p.y >= r.y && p.x <= r.x + r.w && p.y <= r.y + r.h;
  // topmost first; a click near a box edge also picks it (thin outlines are hard to hit)
  function hitBox(p) {
    const tol = 6 / App.view.scale;
    for (let i = boxes().length - 1; i >= 0; i--) {
      const b = boxes()[i];
      if (inside(p, { x: b.x - tol, y: b.y - tol, w: b.w + 2 * tol, h: b.h + 2 * tol })) return b;
    }
    return null;
  }
  const label = (b, i) => `${i + 1}${(b.text || '').trim() ? ' · ' + b.text.trim().replace(/\s+/g, ' ').slice(0, 40) + (b.text.trim().length > 40 ? '…' : '') : ''}`;

  /* the part of a box inside the bounding box, in 0..1 of the box (= the generated picture); null when none */
  function inBox(b, bb) {
    const x0 = Math.max(b.x, bb.x), y0 = Math.max(b.y, bb.y), x1 = Math.min(b.x + b.w, bb.x + bb.w), y1 = Math.min(b.y + b.h, bb.y + bb.h);
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const r = v => Math.round(v * 10000) / 10000;
    return [r((x0 - bb.x) / bb.w), r((y0 - bb.y) / bb.h), r((x1 - bb.x) / bb.w), r((y1 - bb.y) / bb.h)];
  }
  /* what the generation request carries */
  App.pboxesForRequest = function (bb) {
    return boxes().filter(b => b.enabled !== false && (b.text || '').trim())
      .map(b => ({ text: b.text.trim(), box: inBox(b, bb) })).filter(b => b.box);
  };

  const P = App.pbox = {
    draw(ctx, px, drag) {
      const list = boxes();
      if (!list.length) return;
      ctx.save();
      ctx.font = `${12 * px}px "Segoe UI", sans-serif`;
      list.forEach((b, i) => {
        const off = b.enabled === false, on = App.tool === 'pbox' && b.id === sel;
        ctx.setLineDash(off ? [6 * px, 5 * px] : []);
        ctx.lineWidth = (on ? 4 : 3.5) * px; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.strokeRect(b.x, b.y, b.w, b.h);
        ctx.lineWidth = (on ? 2.5 : 2) * px; ctx.strokeStyle = b.color; ctx.globalAlpha = off ? 0.55 : 1;
        ctx.strokeRect(b.x, b.y, b.w, b.h);
        ctx.setLineDash([]);
        const t = label(b, i), tw = ctx.measureText(t).width;
        ctx.fillStyle = b.color; ctx.fillRect(b.x, b.y, tw + 10 * px, 17 * px);
        ctx.fillStyle = '#111'; ctx.fillText(t, b.x + 5 * px, b.y + 12.5 * px);
        ctx.globalAlpha = 1;
        if (on) {
          ctx.fillStyle = b.color; ctx.strokeStyle = '#111'; ctx.lineWidth = px;
          const k = HANDLE * px;
          for (const h of handles(b)) { ctx.fillRect(h.x - k / 2, h.y - k / 2, k, k); ctx.strokeRect(h.x - k / 2, h.y - k / 2, k, k); }
        }
      });
      if (drag && drag.kind === 'pbox' && drag.mode === 'new' && !drag.id && drag.rect) {
        const r = drag.rect;
        ctx.setLineDash([5 * px, 4 * px]); ctx.lineWidth = 2 * px; ctx.strokeStyle = nextColor(); ctx.strokeRect(r.x, r.y, r.w, r.h);
      }
      ctx.restore();
    },
    cursor(p) {
      const s = byId(sel), h = s && hitHandle(p, s);
      if (h) return ['nwse-resize', 'ew-resize', 'nesw-resize', 'ns-resize'][h.hx === 0 ? 3 : h.hy === 0 ? 1 : h.hx === h.hy ? 0 : 2];
      return hitBox(p) ? 'move' : 'crosshair';
    },
    down(p) {
      const s = byId(sel), h = s && hitHandle(p, s), undo = clone();
      if (h) return { kind: 'pbox', mode: 'resize', id: s.id, h, start: { x: s.x, y: s.y, w: s.w, h: s.h }, undo };
      const b = hitBox(p);
      if (b) { sel = b.id; render(); App.requestRender(); return { kind: 'pbox', mode: 'move', id: b.id, p0: p, start: { x: b.x, y: b.y }, undo }; }
      sel = null; render();
      return { kind: 'pbox', mode: 'new', p0: p, undo };
    },
    move(d, p, e) {
      if (d.mode === 'resize') {
        const b = byId(d.id); if (!b) return;
        const r = App.resizeRect(d.start, d.h, p, e.shiftKey, MIN, 16384);
        Object.assign(b, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }); d.changed = true;
      } else if (d.mode === 'move') {
        const b = byId(d.id); if (!b) return;
        b.x = Math.round(d.start.x + p.x - d.p0.x); b.y = Math.round(d.start.y + p.y - d.p0.y); d.changed = true;
      } else {
        let r = { x: Math.min(d.p0.x, p.x), y: Math.min(d.p0.y, p.y), w: Math.abs(p.x - d.p0.x), h: Math.abs(p.y - d.p0.y) };
        if (e.shiftKey) { const m = Math.max(r.w, r.h); r = { x: p.x < d.p0.x ? d.p0.x - m : d.p0.x, y: p.y < d.p0.y ? d.p0.y - m : d.p0.y, w: m, h: m }; }
        d.rect = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
      }
    },
    up(d) {
      if (d.mode === 'new') {
        const r = d.rect;
        if (!r || r.w < MIN || r.h < MIN) { App.requestRender(); return; }
        App.pushPboxUndo(d.undo);
        const b = { id: 'pb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), x: r.x, y: r.y, w: r.w, h: r.h,
                    text: '', color: nextColor(), enabled: true };
        boxes().push(b); sel = b.id; changed(); focusText(b.id);
        return;
      }
      if (d.changed) { App.pushPboxUndo(d.undo); changed(); }
    },
    deleteSelected() {
      const b = byId(sel); if (!b) return false;
      App.pushPboxUndo(clone());
      App.pboxes = boxes().filter(x => x !== b); sel = null; changed();
      return true;
    },
    select(id) { sel = id; render(); App.requestRender(); },
    hasSelection: () => !!byId(sel),
  };

  function focusText(id) {
    setTimeout(() => { const t = document.querySelector(`#pboxList [data-id="${id}"] textarea`); if (t) { t.focus(); t.scrollIntoView({ block: 'nearest' }); } }, 30);
  }

  /* ---------- the panel ---------- */
  function addBox() {
    const bb = App.bbox, w = Math.round(bb.w / 3), h = Math.round(bb.h / 2), n = boxes().length;
    App.pushPboxUndo(clone());
    const b = { id: 'pb' + Date.now().toString(36), x: Math.round(bb.x + bb.w / 2 - w / 2 + (n % 4) * 24), y: Math.round(bb.y + bb.h / 2 - h / 2 + (n % 4) * 24),
                w, h, text: '', color: nextColor(), enabled: true };
    boxes().push(b); sel = b.id;
    if (App.setTool && App.tool !== 'pbox') App.setTool('pbox');
    changed(); focusText(b.id);
  }
  function where(b) {
    const r = inBox(b, App.bbox);
    if (!r) return 'outside the bounding box – not used';
    const cut = b.x < App.bbox.x || b.y < App.bbox.y || b.x + b.w > App.bbox.x + App.bbox.w || b.y + b.h > App.bbox.y + App.bbox.h;
    const pct = Math.round((r[2] - r[0]) * (r[3] - r[1]) * 100);
    const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
    const col = cx < 1 / 3 ? 'left' : cx >= 2 / 3 ? 'right' : '', row = cy < 1 / 3 ? 'top' : cy >= 2 / 3 ? 'bottom' : '';
    return `${row && col ? row + ' ' + col : row || col || 'centre'}, ${pct}% of the picture${cut ? ' (cut by the bounding box)' : ''}`;
  }
  function render() {
    const host = $('#pboxList');
    if (!host) return;
    const f = (App.fam && App.fam()) || {}, krea = !!(f.features || {}).layout_boxes;
    $('#pboxKrea').hidden = !krea;
    $('#pboxNote').textContent = !boxes().length
      ? 'Draw boxes with the Prompt box tool (P) or press +. Each says what goes where, e.g. "the woman from Image_1, red coat, standing".'
      : krea ? 'Krea 2: the boxes go into its JSON layout caption (a box per element, plus a position phrase). A placement hint, not exact.'
      : `${f.label || 'This model'}: the boxes are added to the prompt as text ("Placement – on the left side of the image: …"), a loose hint. For real box layouts use Krea 2.`;
    if (host.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') {   // typing: only refresh the "where"
      host.querySelectorAll('[data-id]').forEach(el => { const b = byId(el.dataset.id); if (b) el.querySelector('.pbwhere').textContent = where(b); });
      return;
    }
    host.textContent = '';
    boxes().forEach((b, i) => {
      const ta = App.el('textarea', { rows: 2, spellcheck: false, placeholder: 'What goes here – e.g. "the woman from Image_1, red coat, standing"' });
      ta.value = b.text || '';
      ta.addEventListener('focus', () => { if (sel !== b.id) { sel = b.id; App.requestRender(); host.querySelectorAll('.pbox').forEach(x => x.classList.toggle('on', x.dataset.id === b.id)); } });
      ta.addEventListener('input', () => {
        const top = App.undo[App.undo.length - 1];
        if (!(top && top.kind === 'pboxes' && top.typing === b.id)) { App.pushPboxUndo(clone()); const t2 = App.undo[App.undo.length - 1]; if (t2 && t2.kind === 'pboxes') t2.typing = b.id; }
        b.text = ta.value; App.requestRender(); App.saveStateSoon();
      });
      const en = App.el('input', { type: 'checkbox', title: 'Use this box' }); en.checked = b.enabled !== false;
      en.addEventListener('change', () => { App.pushPboxUndo(clone()); b.enabled = en.checked; changed(); });
      const sw = App.el('button', { class: 'pbsw', title: 'Change the colour', style: `background:${b.color}` });
      sw.addEventListener('click', () => { App.pushPboxUndo(clone()); b.color = COLORS[(COLORS.indexOf(b.color) + 1) % COLORS.length]; changed(); });
      const del = App.el('button', { class: 'mini', title: 'Delete this box' }, '×');
      del.addEventListener('click', () => { sel = b.id; P.deleteSelected(); });
      const up = App.el('button', { class: 'mini', title: 'Earlier in the list (written first)', disabled: i === 0 ? true : null }, '↑');
      up.addEventListener('click', () => { App.pushPboxUndo(clone()); const L = boxes(); [L[i - 1], L[i]] = [L[i], L[i - 1]]; changed(); });
      const row = App.el('div', { class: 'pbox' + (b.id === sel ? ' on' : ''), 'data-id': b.id },
        App.el('div', { class: 'pbhead' }, sw, App.el('b', null, String(i + 1)), en, App.el('span', { class: 'pbwhere muted' }, where(b)), up, del), ta);
      row.addEventListener('pointerdown', e => { if (e.target === row || e.target.classList.contains('pbhead')) P.select(b.id); });
      host.append(row);
    });
  }
  App.renderPboxes = render;

  App.initPboxes = function () {
    $('#btnAddPbox').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); addBox(); });
    render();
  };
})();

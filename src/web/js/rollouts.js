/* Side-panel sections (Prompt, LoRA slots, Sampling …) can be reordered: drag the ⠿ grip in a section's
   header. Order and open / closed state are kept in panels.json (separate from the other settings). */
'use strict';
(function () {
  const CONTAINERS = { left: '#left .leftscroll', right: '#right' };
  const GRIP = '<svg viewBox="0 0 10 16"><circle cx="3" cy="3" r="1.4"/><circle cx="7" cy="3" r="1.4"/><circle cx="3" cy="8" r="1.4"/><circle cx="7" cy="8" r="1.4"/><circle cx="3" cy="13" r="1.4"/><circle cx="7" cy="13" r="1.4"/></svg>';
  const keyOf = d => d.dataset.panel;
  const sections = box => Array.from(box.children).filter(e => e.tagName === 'DETAILS');
  let saveT = 0;
  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      const out = { open: {} };
      for (const [side, sel] of Object.entries(CONTAINERS)) {
        out[side] = sections($(sel)).map(keyOf);
        for (const d of sections($(sel))) out.open[keyOf(d)] = d.open;
      }
      App.api('/api/panels', out).catch(() => {});
    }, 300);
  }
  function apply(layout) {
    for (const [side, sel] of Object.entries(CONTAINERS)) {
      const box = $(sel), order = layout && layout[side];
      if (!Array.isArray(order)) continue;
      const all = sections(box), byKey = new Map(all.map(d => [keyOf(d), d]));
      const anchor = all.length ? all[all.length - 1].nextSibling : null;
      for (const k of order) { const d = byKey.get(k); if (d) box.insertBefore(d, anchor); }
    }
    const open = (layout && layout.open) || {};
    for (const sel of Object.values(CONTAINERS)) for (const d of sections($(sel))) if (keyOf(d) in open) d.open = !!open[keyOf(d)];
  }
  let defaults = null;
  App.resetPanels = function () { apply(defaults); App.api('/api/panels', {}).catch(() => {}); App.toast('Panel layout reset.', 1500); };

  function initDrag(d, box) {
    const sum = d.querySelector('summary');
    const g = App.el('span', { class: 'grip', title: 'Drag to move this section up or down' });
    g.innerHTML = GRIP;
    sum.append(g);
    g.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); });
    g.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      startDrag(d, box, e);
    });
  }

  /* The section is lifted out of the panel and follows the pointer; a dashed slot of the same height
     marks where it will land, and the other sections slide out of the way (FLIP animation). */
  function startDrag(d, box, e) {
    const r0 = d.getBoundingClientRect(), grabY = e.clientY - r0.top;
    const slot = App.el('div', { class: 'secslot' });
    const z = App.Z();
    slot.style.height = r0.height / z + 'px';
    box.insertBefore(slot, d);
    Object.assign(d.style, { position: 'fixed', left: r0.left / z + 'px', top: r0.top / z + 'px', width: r0.width / z + 'px', margin: 0, zIndex: 9000 });
    d.classList.add('dragging');
    document.body.classList.add('secdrag');
    requestAnimationFrame(() => d.classList.add('lifted'));
    let lastY = e.clientY, scrollTimer = null;

    const others = () => sections(box).filter(x => x !== d && x.offsetParent !== null);
    function flip(fn) {                   // animate the sections that move because the slot moved
      const list = others(), before = new Map(list.map(o => [o, o.getBoundingClientRect().top]));
      fn();
      for (const o of list) {
        const dy = before.get(o) - o.getBoundingClientRect().top;
        if (!dy) continue;
        o.style.transition = 'none'; o.style.transform = `translateY(${dy}px)`;
        requestAnimationFrame(() => { o.style.transition = 'transform .16s ease'; o.style.transform = ''; });
      }
    }
    function place(y) {
      d.style.top = (y - grabY) / z + 'px';
      const mid = y - grabY + r0.height / 2;
      let target = null;
      for (const o of others()) {
        const r = o.getBoundingClientRect();
        if (mid < r.top + r.height / 2) { target = o; break; }
      }
      const ref = target || null;
      const next = (() => { let n = slot.nextElementSibling; while (n === d) n = n.nextElementSibling; return n; })();
      if (ref ? next !== ref : next !== null) flip(() => box.insertBefore(slot, ref));
    }
    const move = ev => {
      lastY = ev.clientY;
      place(ev.clientY);
      const br = box.getBoundingClientRect();
      clearInterval(scrollTimer);
      if (ev.clientY < br.top + 36 || ev.clientY > br.bottom - 36) {
        const dir = ev.clientY < br.top + 36 ? -1 : 1;
        scrollTimer = setInterval(() => { box.scrollTop += dir * 14; place(lastY); }, 16);
      }
    };
    const up = () => {
      clearInterval(scrollTimer);
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      const sr = slot.getBoundingClientRect();
      d.classList.remove('lifted');
      d.classList.add('settling');
      d.style.top = sr.top / z + 'px'; d.style.left = sr.left / z + 'px';
      setTimeout(() => {
        box.insertBefore(d, slot); slot.remove();
        d.classList.remove('dragging', 'settling');
        document.body.classList.remove('secdrag');
        for (const k of ['position', 'left', 'top', 'width', 'margin', 'zIndex']) d.style[k] = '';
        save();
      }, 170);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }

  App.initRollouts = async function () {
    for (const [side, sel] of Object.entries(CONTAINERS)) {
      const box = $(sel);
      for (const d of sections(box)) {
        const s = d.querySelector('summary');
        d.dataset.panel = d.id || (s.childNodes[0] ? s.childNodes[0].textContent : 'section').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
        initDrag(d, box);
        d.addEventListener('toggle', save);
      }
    }
    defaults = { open: {} };
    for (const [side, sel] of Object.entries(CONTAINERS)) {
      defaults[side] = sections($(sel)).map(keyOf);
      for (const d of sections($(sel))) defaults.open[keyOf(d)] = d.open;
    }
    try { apply(await App.api('/api/panels')); } catch (e) { /* first start */ }
  };
})();

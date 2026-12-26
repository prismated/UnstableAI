/* Nothing overlaps when the window gets small:
   - top bar: items that would run into the centred title, the window buttons or each other are hidden
     (least important first) and come back when there is room again;
   - canvas bars (brush options, zoom): controls that do not fit are hidden whole, from the end. */
'use strict';
(function () {
  // top bar: hidden first -> last (File / Edit menus, the title and the window buttons always stay)
  const TOP_ORDER = ['label:has(#psdWatch)', '#btnExtEdit', '#btnPsdReload', '#btnWorkflow', '#btnPsdBrowse', '#connText',
    '#btnRefresh', '#psdPath', '#btnFreeVram', '#conn'];
  const GAP = 8;

  const shown = el => el && !el.classList.contains('fithide') && el.offsetParent !== null && el.getClientRects().length;
  const hit = (a, b, pad = 0) => a.left < b.right + pad && b.left < a.right + pad && a.top < b.bottom && b.top < a.bottom;

  /* items hidden for lack of room stay reachable from the "⋯" button next to the menus */
  function fitTop() {
    const bar = $('#topbar'); if (!bar) return;
    const more = $('#topMore');
    if (more) more.classList.add('tmhide');          // a class: the bar's observer ignores it (no loop)
    fitPass(bar);
    const hidden = TOP_ORDER.map(s => bar.querySelector(s)).filter(e => e && e.classList.contains('fithide') && !e.closest('.modehide'));
    if (more && hidden.length) { more.classList.remove('tmhide'); fitPass(bar); }
  }
  function moreMenu(e) {
    const bar = $('#topbar'), m = $('#tabMenu');
    const hidden = [...bar.querySelectorAll('.fithide')].filter(x => !x.closest('.modehide') && TOP_ORDER.some(s => x.matches(s)));
    m.textContent = '';
    for (const x of hidden) {
      if (x.id === 'psdPath') {
        const inp = App.el('input', { type: 'text', spellcheck: false, value: x.value, placeholder: x.placeholder, class: 'moreinput' });
        inp.addEventListener('change', () => { x.value = inp.value; x.dispatchEvent(new Event('change', { bubbles: true })); });
        inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') inp.blur(); ev.stopPropagation(); });
        m.append(App.el('div', { class: 'moreinputrow' }, App.el('span', { class: 'muted' }, 'PSD path'), inp));
        continue;
      }
      const cb = x.querySelector && x.querySelector('input[type=checkbox]');
      if (cb) {
        const b = App.el('button', { title: x.title || '' }, (cb.checked ? '✓ ' : '') + x.textContent.trim());
        b.addEventListener('click', () => { cb.click(); m.hidden = true; });
        m.append(b); continue;
      }
      if (x.tagName === 'BUTTON') {
        const b = App.el('button', { title: x.title || '', disabled: x.disabled }, x.textContent.trim());
        b.addEventListener('click', () => { m.hidden = true; x.click(); });
        m.append(b); continue;
      }
      const t = x.textContent.trim();
      if (t) m.append(App.el('div', { class: 'menuhead' }, t));
    }
    m.hidden = false;
    const r = m.getBoundingClientRect(), br = e.currentTarget.getBoundingClientRect();
    m.style.left = Math.min(br.left, innerWidth - r.width - 8) / App.Z() + 'px'; m.style.top = (br.bottom + 4) / App.Z() + 'px';
  }
  function fitPass(bar) {
    const items = TOP_ORDER.map(s => bar.querySelector(s)).filter(Boolean);
    items.forEach(e => e.classList.remove('fithide'));
    const fixed = ['.apptitle', '#fileMenu', '#editMenu', '#btnSavePic', '#topMore', '#winCtl'].map(s => bar.querySelector(s)).filter(e => e && e.offsetParent !== null);
    const br = bar.getBoundingClientRect();
    for (let guard = 0; guard < items.length; guard++) {
      const vis = items.filter(shown);
      const rects = new Map(vis.map(e => [e, e.getBoundingClientRect()]));
      const fixedR = fixed.map(e => e.getBoundingClientRect());
      const clash = e => {
        const r = rects.get(e);
        if (r.right > br.right - 2 || r.left < br.left) return true;
        if (fixedR.some(f => hit(r, f, GAP))) return true;
        return vis.some(o => o !== e && !o.contains(e) && !e.contains(o) && hit(r, rects.get(o), 2));
      };
      const bad = vis.filter(clash);
      if (!bad.length) break;
      // items are packed against one side, so hiding the clashing item itself may free nothing:
      // hide the least important visible item on the same side of the title instead
      // side = before or after the spacer in the bar (left group / right group)
      const sp = bar.querySelector(':scope > .spacer');
      const side = e => !sp || !!(sp.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_PRECEDING);
      const s0 = side(bad[0]);
      (vis.find(e => side(e) === s0) || bad[0]).classList.add('fithide');
    }
  }

  /* a bar of controls in one row: hide trailing controls that do not fit */
  function fitRow(row) {
    if (!row || row.offsetParent === null) return;
    const kids = [...row.children].filter(k => !k.classList.contains('spacer'));
    kids.forEach(k => k.classList.remove('fithide'));
    for (let i = kids.length - 1; i > 0 && row.scrollWidth > row.clientWidth + 1; i--) {
      if (kids[i].offsetParent !== null) kids[i].classList.add('fithide');
    }
  }

  let pending = 0;
  App.fitBars = function () {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => { fitTop(); fitRow($('#toolopts')); fitRow($('#viewbar')); });
  };
  App.initFit = function () {
    const more = $('#topMore'); if (more) more.addEventListener('click', moreMenu);
    const ro = new ResizeObserver(App.fitBars);
    ['#topbar', '#stage', '#toolopts', '#viewbar'].forEach(s => { const e = $(s); if (e) ro.observe(e); });
    // text and tool changes (connection status, tool options, mode) change what fits
    const mo = new MutationObserver(App.fitBars);
    ['#topbar', '#toolopts', '#viewbar'].forEach(s => { const e = $(s); if (e) mo.observe(e, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'data-modes', 'style'] }); });
    window.addEventListener('resize', App.fitBars);
    // the tab strip scrolls sideways with the mouse wheel when the tabs don't fit
    const tl = $('#tabList');
    if (tl) tl.addEventListener('wheel', e => {
      if (tl.scrollWidth <= tl.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault(); tl.scrollLeft += e.deltaY;
    }, { passive: false });
    App.fitBars();
  };
})();

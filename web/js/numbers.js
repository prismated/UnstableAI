/* Number fields: the browser's tiny spin arrows are replaced everywhere by accent-coloured + / - buttons
   (+ on top, - below, on the right - like the image-count stepper). Hold a button to repeat; Shift = x10.
   Works for fields added later too (layer properties, references, regions …). */
'use strict';
(function () {
  const dec = v => { const s = String(v); const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; };

  function bump(inp, dir, big) {
    if (inp.disabled || inp.readOnly) return;
    const stepAttr = inp.getAttribute('step');
    const step = stepAttr && stepAttr !== 'any' ? +stepAttr : 1;
    const min = inp.min !== '' ? +inp.min : -Infinity, max = inp.max !== '' ? +inp.max : Infinity;
    const cur = inp.value === '' ? (isFinite(min) ? min : 0) : +inp.value;
    let v = cur + dir * step * (big ? 10 : 1);
    // snap to the step grid (from min when there is one), then clamp
    const base = isFinite(min) ? min : 0;
    v = base + Math.round((v - base) / step) * step;
    v = Math.min(max, Math.max(min, v));
    const d = Math.max(dec(step), dec(base));
    inp.value = d ? String(parseFloat(v.toFixed(d))) : String(Math.round(v));
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function button(inp, dir) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'stp'; b.tabIndex = -1;
    // small chevrons in the text colour (the accent +/- stepper next to Generate is separate)
    b.innerHTML = dir > 0 ? '<svg viewBox="0 0 10 6"><path d="M1 5 5 1 9 5"/></svg>' : '<svg viewBox="0 0 10 6"><path d="M1 1 5 5 9 1"/></svg>';
    b.title = (dir > 0 ? 'Increase' : 'Decrease') + ' (hold to repeat, Shift = ×10)';
    let t1 = null, t2 = null;
    const stop = () => { clearTimeout(t1); clearInterval(t2); t1 = t2 = null; };
    b.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      bump(inp, dir, e.shiftKey);
      t1 = setTimeout(() => { t2 = setInterval(() => bump(inp, dir, e.shiftKey), 60); }, 380);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
    return b;
  }

  function enhance(inp) {
    if (inp.dataset.numbox || inp.closest('.stepper') || inp.closest('.numbox')) return;
    inp.dataset.numbox = '1';
    const box = document.createElement('span');
    box.className = 'numbox';
    if (inp.id) box.dataset.numFor = inp.id;   // not data-for: panels use that to show/hide their own rows
    inp.parentNode.insertBefore(box, inp);
    box.append(inp);
    const col = document.createElement('span');
    col.className = 'stpcol';
    col.append(button(inp, 1), button(inp, -1));
    box.append(col);
    // the buttons follow the field's state
    const sync = () => box.classList.toggle('disabled', inp.disabled);
    sync();
    new MutationObserver(sync).observe(inp, { attributes: true, attributeFilter: ['disabled'] });
  }

  App.enhanceNumbers = function (root) {
    (root || document).querySelectorAll('input[type=number]').forEach(enhance);
  };
  App.initNumbers = function () {
    App.enhanceNumbers(document);
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches && n.matches('input[type=number]')) enhance(n);
        else if (n.querySelectorAll) n.querySelectorAll('input[type=number]').forEach(enhance);
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
})();

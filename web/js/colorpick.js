/* Colour picker in the interface's own style, used by every <input type="color"> (brush colour, mask /
   region colours, theme colours …) instead of the system's white picker window.
   A square saturation / brightness field, a hue bar, hex + RGB fields, recent colours.
   The input keeps working as before: it gets the new value and its 'input' / 'change' events. */
'use strict';
(function () {
  const SZ = 202;                       // the square field, CSS px
  let pop = null, target = null, hsv = [0, 0, 1], before = '', drag = null;
  const recent = () => (App.ui && App.ui.recentColors) || [];

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function hsv2rgb(h, s, v) {
    const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5), f(3), f(1)].map(x => Math.round(x * 255));
  }
  function rgb2hsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, mx ? d / mx : 0, mx];
  }
  const hex = rgb => '#' + rgb.map(x => x.toString(16).padStart(2, '0')).join('');
  const parse = t => {
    t = (t || '').trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(t)) t = t.split('').map(c => c + c).join('');
    return /^[0-9a-f]{6}$/i.test(t) ? [0, 2, 4].map(i => parseInt(t.slice(i, i + 2), 16)) : null;
  };

  function build() {
    const E = App.el;
    pop = E('div', { class: 'cpop', tabindex: '-1' });
    pop.innerHTML = `
      <div class="cpfield"><canvas width="${SZ * 2}" height="${SZ * 2}"></canvas><i class="cpknob"></i></div>
      <div class="cphue"><i class="cphknob"></i></div>
      <div class="cprow"><span class="cpsw"><i class="cpold" title="Before – click to go back"></i><i class="cpnew"></i></span>
        <input class="cphex" type="text" spellcheck="false" maxlength="7" title="Hex colour">
        <input class="cpch" data-numbox="1" type="number" min="0" max="255" title="Red"><input class="cpch" data-numbox="1" type="number" min="0" max="255" title="Green"><input class="cpch" data-numbox="1" type="number" min="0" max="255" title="Blue"></div>
      <div class="cprecent"></div>`;
    document.body.append(pop);
    const field = pop.querySelector('.cpfield'), hue = pop.querySelector('.cphue');
    const onField = e => {
      const r = field.getBoundingClientRect();
      hsv[1] = clamp((e.clientX - r.left) / r.width, 0, 1);
      hsv[2] = 1 - clamp((e.clientY - r.top) / r.height, 0, 1);
      update(true);
    };
    const onHue = e => {
      const r = hue.getBoundingClientRect();
      hsv[0] = clamp((e.clientX - r.left) / r.width, 0, 0.9999) * 360;
      update(true, true);
    };
    for (const [el, fn] of [[field, onField], [hue, onHue]]) {
      el.addEventListener('pointerdown', e => { e.preventDefault(); el.setPointerCapture(e.pointerId); drag = fn; fn(e); });
      el.addEventListener('pointermove', e => { if (drag === fn) fn(e); });
      el.addEventListener('pointerup', () => { if (drag) { drag = null; commit(); } });
    }
    pop.querySelector('.cphex').addEventListener('change', e => { const c = parse(e.target.value); if (c) { hsv = rgb2hsv(...c); update(true, true); commit(); } else update(); });
    for (const inp of pop.querySelectorAll('.cpch')) inp.addEventListener('change', () => {
      const c = [...pop.querySelectorAll('.cpch')].map(x => clamp(+x.value || 0, 0, 255));
      hsv = rgb2hsv(...c); update(true, true); commit();
    });
    pop.querySelector('.cpold').addEventListener('click', () => { const c = parse(before); if (c) { hsv = rgb2hsv(...c); update(true, true); commit(); } });
    pop.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.dispatchEvent(new Event('change'));
    });
  }
  function drawField() {
    const cv = pop.querySelector('canvas'), x = cv.getContext('2d'), w = cv.width;
    x.fillStyle = `hsl(${hsv[0]},100%,50%)`; x.fillRect(0, 0, w, w);
    let g = x.createLinearGradient(0, 0, w, 0); g.addColorStop(0, '#fff'); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, w, w);
    g = x.createLinearGradient(0, 0, 0, w); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, '#000');
    x.fillStyle = g; x.fillRect(0, 0, w, w);
  }
  let lastHue = -1;
  function update(send, hueChanged) {
    if (hueChanged || lastHue !== hsv[0]) { drawField(); lastHue = hsv[0]; }
    const rgb = hsv2rgb(...hsv), h = hex(rgb);
    const k = pop.querySelector('.cpknob');
    k.style.left = hsv[1] * 100 + '%'; k.style.top = (1 - hsv[2]) * 100 + '%'; k.style.background = h;
    const hk = pop.querySelector('.cphknob');
    hk.style.left = hsv[0] / 360 * 100 + '%'; hk.style.background = `hsl(${hsv[0]},100%,50%)`;
    pop.querySelector('.cpnew').style.background = h;
    pop.querySelector('.cpold').style.background = before;
    const hx = pop.querySelector('.cphex');
    if (document.activeElement !== hx) hx.value = h;
    pop.querySelectorAll('.cpch').forEach((inp, i) => { if (document.activeElement !== inp) inp.value = rgb[i]; });
    if (send && target) {
      target.value = h;
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  function commit() {
    if (!target) return;
    target.dispatchEvent(new Event('change', { bubbles: true }));
    const h = target.value.toLowerCase();
    if (App.ui) {
      App.ui.recentColors = [h].concat(recent().filter(c => c !== h)).slice(0, 12);
      App.saveStateSoon && App.saveStateSoon();
    }
    renderRecent();
  }
  function renderRecent() {
    const box = pop.querySelector('.cprecent'); box.textContent = '';
    const list = recent();
    box.hidden = !list.length;
    for (const c of list) {
      const b = App.el('button', { type: 'button', class: 'cprc', title: c, style: `background:${c}` });
      b.addEventListener('click', () => { const v = parse(c); if (v) { hsv = rgb2hsv(...v); update(true, true); commit(); } });
      box.append(b);
    }
  }
  function place(anchor) {
    const r = anchor.getBoundingClientRect(), Z = App.Z ? App.Z() : 1;
    pop.style.left = '0px'; pop.style.top = '0px';
    const pw = pop.offsetWidth * Z, ph = pop.offsetHeight * Z;
    let x = r.left, y = r.bottom + 6 * Z;
    if (y + ph > innerHeight - 6) y = Math.max(6, r.top - ph - 6 * Z);
    x = clamp(x, 6, innerWidth - pw - 6);
    pop.style.left = x / Z + 'px'; pop.style.top = y / Z + 'px';
  }
  function open(inp) {
    if (!pop) build();
    // inside an open <dialog> the popup must be in the top layer too
    const dlg = inp.closest('dialog[open]');
    (dlg || document.body).append(pop);
    target = inp; before = inp.value || '#000000';
    hsv = rgb2hsv(...(parse(before) || [0, 0, 0]));
    lastHue = -1;
    pop.hidden = false;
    update(false, true); renderRecent();
    place(inp);
    pop.focus({ preventScroll: true });
  }
  function close() {
    if (!pop || pop.hidden) return;
    pop.hidden = true; target = null;
  }
  App.openColorPicker = open;

  // every colour input opens this picker instead of the system one
  document.addEventListener('click', e => {
    const inp = e.target.closest && e.target.closest('input[type=color]');
    if (!inp || inp.disabled) return;
    e.preventDefault();
    if (pop && !pop.hidden && target === inp) close(); else open(inp);
  }, true);
  document.addEventListener('keydown', e => {          // Enter / Space on a focused colour input
    const inp = document.activeElement;
    if ((e.key === 'Enter' || e.key === ' ') && inp && inp.matches && inp.matches('input[type=color]')) { e.preventDefault(); open(inp); }
  }, true);
  document.addEventListener('pointerdown', e => {
    if (!pop || pop.hidden) return;
    if (pop.contains(e.target) || (target && e.target === target)) return;
    close();
  }, true);
  window.addEventListener('resize', close);
})();

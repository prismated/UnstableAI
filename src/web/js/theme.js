/* File > Preferences: UI colours (CSS variables), font size and corner radius. Changes apply as you
   make them; the theme and your own presets are kept in App.ui (state.json). */
'use strict';
(function () {
  const VARS = [
    ['--app', 'Window background'], ['--header', 'Header'], ['--tabbar', 'Tab bar'], ['--tab', 'Inactive tab'],
    ['--panel', 'Panels'], ['--panel-hi', 'Buttons / raised'], ['--hover', 'Hover'], ['--pressed', 'Pressed'],
    ['--input', 'Inputs'], ['--stage', 'Canvas area'], ['--deep', 'Image wells'], ['--border', 'Borders'],
    ['--line', 'Separators'], ['--text', 'Text'], ['--muted', 'Secondary text'], ['--accent', 'Accent'],
    ['--accent-hi', 'Accent hover'], ['--accent-line', 'Accent border'], ['--accent-ink', 'Text on accent'],
    ['--danger', 'Errors'], ['--ok', 'Success'], ['--close', 'Close button'], ['--checker1', 'Canvas checker A'],
    ['--checker2', 'Canvas checker B'],
  ];
  const DEFAULT = {
    '--app': '#2a2a2a', '--header': '#303030', '--tabbar': '#262626', '--tab': '#2e2e2e', '--panel': '#303030',
    '--panel-hi': '#363636', '--hover': '#3b3b3b', '--pressed': '#2d2d2d', '--input': '#242424', '--stage': '#242424',
    '--deep': '#1c1c1c', '--border': '#202020', '--line': '#3b3b3b', '--text': '#f1f1f1', '--muted': '#c9c9c9',
    '--accent': '#e3a83f', '--accent-hi': '#efb850', '--accent-line': '#b9862b', '--accent-ink': '#1d170b',
    '--danger': '#e77a6c', '--ok': '#8fd18a', '--close': '#c42b1c', '--checker1': '#353535', '--checker2': '#323232',
    font: 13, radius: 4, uiFont: 'bahnschrift',
  };
  const BUILTIN = {
    'Default (dark grey)': DEFAULT,
    'Graphite': Object.assign({}, DEFAULT, {
      '--app': '#1f2023', '--header': '#26272b', '--tabbar': '#1b1c1f', '--tab': '#232428', '--panel': '#26272b',
      '--panel-hi': '#2f3035', '--hover': '#383a40', '--pressed': '#232428', '--input': '#1a1b1e', '--stage': '#18191b',
      '--deep': '#141517', '--border': '#141518', '--line': '#34363b', '--checker1': '#232428', '--checker2': '#202124',
      '--accent': '#5aa9e6', '--accent-hi': '#79bbee', '--accent-line': '#3d86bf', '--accent-ink': '#0b1620' }),
    'Midnight': Object.assign({}, DEFAULT, {
      '--app': '#161a24', '--header': '#1c2130', '--tabbar': '#131722', '--tab': '#1a1f2c', '--panel': '#1c2130',
      '--panel-hi': '#242a3b', '--hover': '#2c3348', '--pressed': '#1a1f2c', '--input': '#12151e', '--stage': '#11141c',
      '--deep': '#0d1016', '--border': '#0e1118', '--line': '#2a3043', '--text': '#e8ecf6', '--muted': '#a9b2c8',
      '--accent': '#8b7cf6', '--accent-hi': '#a497f8', '--accent-line': '#6c5ce0', '--accent-ink': '#120f2a',
      '--checker1': '#1a1f2c', '--checker2': '#171b27' }),
    'Light': Object.assign({}, DEFAULT, {
      '--app': '#e9e9ec', '--header': '#f4f4f6', '--tabbar': '#dedee2', '--tab': '#e6e6ea', '--panel': '#f4f4f6',
      '--panel-hi': '#ffffff', '--hover': '#e2e2e8', '--pressed': '#d6d6dc', '--input': '#ffffff', '--stage': '#d9d9de',
      '--deep': '#cfcfd5', '--border': '#c3c3ca', '--line': '#d7d7dd', '--text': '#1d1d22', '--muted': '#5d5d68',
      '--accent': '#d4891a', '--accent-hi': '#e39a2c', '--accent-line': '#b06f10', '--accent-ink': '#ffffff',
      '--danger': '#c0392b', '--ok': '#2e8b3d', '--checker1': '#e4e4e8', '--checker2': '#dadade' }),
  };
  const ui = () => App.ui;
  const cur = () => Object.assign({}, DEFAULT, (ui() && ui().theme) || {});

  App.applyTheme = function (t) {
    t = Object.assign({}, DEFAULT, t || cur());
    const st = document.documentElement.style;
    for (const [k] of VARS) st.setProperty(k, t[k]);
    st.setProperty('--font', (+t.font || 13) + 'px');
    st.setProperty('--radius', (+t.radius >= 0 ? +t.radius : 4) + 'px');
    st.setProperty('--ui-font', t.uiFont === 'system' ? FONT_SYSTEM : FONT_BAHN);
    if (App.themeChanged) App.themeChanged();
  };

  /* ---- interface font: Bahnschrift (Windows 10/11) by default. It may not be redistributed, so where it is
     missing the stack falls through to Barlow - a free DIN-style look-alike the user can download once (fonts/
     next to config.json) - and then to the current system font: a missing font is never a problem. */
  const FONT_SYSTEM = '"Segoe UI", system-ui, -apple-system, Roboto, sans-serif';
  const FONT_BAHN = '"Bahnschrift", "UAI Barlow", ' + FONT_SYSTEM;
  let fontState = { bahnschrift: null, barlow: false };
  function hasFont(name) {
    // a font is there if text in it measures differently from both generic fallbacks
    const c = document.createElement('canvas').getContext('2d'), txt = 'mmmmWWWwwwiilll 0123456789';
    return ['monospace', 'serif'].some(base => {
      c.font = '40px ' + base; const a = c.measureText(txt).width;
      c.font = `40px "${name}", ${base}`; return Math.abs(c.measureText(txt).width - a) > 0.5;
    });
  }
  function loadBarlow() {
    if (document.getElementById('uaiBarlow')) return;
    const w = { Regular: 400, Medium: 500, SemiBold: 600, Bold: 700 };
    document.head.append(App.el('style', { id: 'uaiBarlow' }, Object.entries(w).map(([n, wt]) =>
      `@font-face { font-family: "UAI Barlow"; font-weight: ${wt}; font-style: normal; font-display: swap; src: url("/api/fonts/file/Barlow-${n}.ttf") format("truetype"); }`).join('\n')));
  }
  App.initFonts = async function () {
    fontState.bahnschrift = hasFont('Bahnschrift');
    try { const r = await App.api('/api/fonts/status'); fontState.barlow = !!r.barlow; } catch (e) { fontState.barlow = false; }
    if (!fontState.bahnschrift && fontState.barlow) loadBarlow();      // only needed where Bahnschrift is missing
    renderFontNote();
  };
  function renderFontNote() {
    const n = $('#thFontNote'), b = $('#thFontGet');
    if (!n) return;
    const t = cur();
    if (t.uiFont === 'system') { n.textContent = 'Segoe UI (the system font).'; b.hidden = true; return; }
    if (fontState.bahnschrift) { n.textContent = '✓ Bahnschrift is installed.'; b.hidden = true; return; }
    if (fontState.barlow) { n.textContent = 'Bahnschrift isn\'t on this system – using Barlow, the downloaded look-alike.'; b.hidden = true; return; }
    n.textContent = 'Bahnschrift isn\'t on this system (it comes with Windows 10 / 11), so Segoe UI is used. Download Barlow – a free look-alike (SIL Open Font License, about 0.4 MB) – to get the same look:';
    b.hidden = false;
  }
  async function getBarlow() {
    const b = $('#thFontGet'); b.disabled = true; b.textContent = 'Downloading…';
    try {
      const r = await App.api('/api/fonts/download', {});
      fontState.barlow = !!r.barlow; if (fontState.barlow) loadBarlow();
      App.toast('Barlow downloaded – the interface uses it now.', 3000);
    } catch (e) { App.toast('Font download failed: ' + e.message, 6000); }
    b.disabled = false; b.textContent = 'Download Barlow';
    renderFontNote();
  }
  function setTheme(t, preset) {
    ui().theme = Object.assign({}, t);
    if (preset !== undefined) ui().themeName = preset;
    App.applyTheme(ui().theme);
    App.saveStateSoon();
  }
  const presets = () => Object.assign({}, BUILTIN, (ui() && ui().themePresets) || {});

  function fillPresets(sel) {
    const s = $('#thPreset'); s.textContent = '';
    s.append(App.el('option', { value: '' }, '— custom —'));
    for (const n of Object.keys(BUILTIN)) s.append(App.el('option', { value: n }, n));
    const own = Object.keys((ui().themePresets) || {});
    if (own.length) {
      const g = App.el('optgroup', { label: 'Your presets' });
      for (const n of own) g.append(App.el('option', { value: n }, n));
      s.append(g);
    }
    s.value = sel || '';
    $('#thDelete').disabled = !(ui().themePresets || {})[s.value];
  }
  function fillVars() {
    const t = cur(), box = $('#thVars'); box.textContent = '';
    for (const [k, label] of VARS) {
      const inp = App.el('input', { type: 'color', value: t[k] });
      inp.addEventListener('input', () => {
        const nt = cur(); nt[k] = inp.value;
        setTheme(nt, '');
        $('#thPreset').value = '';
      });
      box.append(App.el('label', { title: k }, label, inp));
    }
    $('#thFont').value = t.font; $('#thRadius').value = t.radius;
    $('#thUiFont').value = t.uiFont === 'system' ? 'system' : 'bahnschrift';
    renderFontNote();
  }
  /* Memory: kept in config.json (the server adds the kept models to every ComfyUI run). */
  async function fillMemory() {
    try {
      const [{ config: c }, r] = await Promise.all([App.api('/api/config'), App.api('/api/ram_models')]);
      $('#prefKeepRam').checked = !!c.keep_models_in_ram;
      $('#prefKeepN').value = c.keep_models_count || 2;
      $('#prefKeepN').disabled = !c.keep_models_in_ram;
      const kept = (r.kept || []).filter(s => s.length);
      $('#prefKeepNote').textContent = (c.keep_models_in_ram
        ? (kept.length ? 'Kept now: ' + kept.map(s => s.map(n => n.split(/[\\/]/).pop()).join(' + ')).join('  |  ') : 'Nothing kept yet – it starts with the next model switch.')
        : 'Off: ComfyUI keeps only the models of the last run.') +
        ' Needs enough RAM for all of them; Free VRAM releases them too. (Starting ComfyUI with --cache-lru has a similar effect.)';
    } catch (e) { $('#prefKeepNote').textContent = e.message; }
  }
  async function saveMemory() {
    const on = $('#prefKeepRam').checked, n = App.clamp(Math.round(+$('#prefKeepN').value || 2), 1, 8);
    $('#prefKeepN').disabled = !on;
    try { await App.api('/api/config', { keep_models_in_ram: on, keep_models_count: n }); } catch (e) { App.toast(e.message); }
    fillMemory();
  }
  /* ---------- ComfyUI: where it lives, started with UnstableAI ---------- */
  async function fillComfy() {
    try {
      const [{ config: c }, li] = await Promise.all([App.api('/api/config'), App.api('/api/comfy/launch_info')]);
      if (document.activeElement !== $('#prefComfyPath')) $('#prefComfyPath').value = /^path here$/i.test((c.comfyui_path || '').trim()) ? '' : c.comfyui_path || '';
      if (document.activeElement !== $('#prefComfyArgs')) $('#prefComfyArgs').value = c.comfyui_args || '';
      $('#prefComfyAuto').checked = c.comfyui_autostart !== false;
      $('#prefComfyConsole').checked = !!c.comfyui_console;
      $('#prefComfyMirror').checked = c.comfyui_output_in_console !== false;
      if ($('#prefMascotEcho')) $('#prefMascotEcho').checked = !!c.mascot_output_in_console;   // mascot (experimental)
      $('#prefComfyKeep').checked = !!c.comfyui_keep_running;
      $('#prefComfyStart').disabled = li.reachable || !li.ok;
      const note = $('#prefComfyNote');
      note.classList.toggle('warn', !li.ok && !!c.comfyui_path);
      note.textContent = (li.reachable ? `ComfyUI is running at ${c.comfy_url}${li.running_here ? ' (started by UnstableAI)' : ''}. `
        : li.running_here ? 'ComfyUI is starting… ' + (li.last_line ? '– ' + li.last_line + ' ' : '') : `ComfyUI is not reachable at ${c.comfy_url}. `)
        + (li.ok ? `Starts: ${li.command}` : c.comfyui_path ? li.error : 'Set the folder to let UnstableAI start ComfyUI when it is not running.');
    } catch (e) { $('#prefComfyNote').textContent = e.message; }
  }
  // each control saves only its own value (so a half-filled dialog never overwrites the others)
  const COMFY_FIELDS = { '#prefComfyPath': 'comfyui_path', '#prefComfyArgs': 'comfyui_args', '#prefComfyAuto': 'comfyui_autostart',
    '#prefComfyConsole': 'comfyui_console', '#prefComfyKeep': 'comfyui_keep_running', '#prefComfyMirror': 'comfyui_output_in_console',
    '#prefMascotEcho': 'mascot_output_in_console' };
  async function saveComfy(id) {
    const el = $(id), v = el.type === 'checkbox' ? el.checked : el.value.trim();
    try { await App.api('/api/config', { [COMFY_FIELDS[id]]: v }); } catch (e) { App.toast(e.message); }
    fillComfy();
  }
  async function browseComfy(mode) {
    try {
      const p = (await App.api('/api/dialog', { mode, title: 'ComfyUI folder' })).path;
      if (p) { $('#prefComfyPath').value = p.replace(/\//g, '\\'); saveComfy('#prefComfyPath'); }
    } catch (e) { App.toast(e.message); }
  }
  /* ---------- interface scale ---------- */
  let scaleT = 0;
  function showScale(pct) { $('#prefScale').value = pct; $('#prefScaleVal').textContent = pct + ' %'; }
  App.changeUiScale = function (s) {
    App.setUiScale(s);
    showScale(Math.round(App.Z() * 100));
    clearTimeout(scaleT);
    scaleT = setTimeout(() => App.api('/api/config', { ui_scale: App.Z() }).catch(() => {}), 400);
  };
  /* Dragging the scale slider: the value follows the mouse movement (not the slider's position, which
     moves as the interface grows / shrinks), and after each change the Preferences window is moved so the
     slider's knob stays under the mouse pointer. */
  function scaleDrag() {
    const inp = $('#prefScale'), dlg = $('#dlgPrefs');
    let d = null;
    const knobAt = () => {
      const r = inp.getBoundingClientRect(), min = +inp.min, max = +inp.max, kw = 16 * App.Z();
      return { x: r.left + kw / 2 + (+inp.value - min) / (max - min) * (r.width - kw), y: r.top + r.height / 2 };
    };
    const follow = (px, py) => {
      App.keepDialogInView(dlg);                      // new size first (the scale changed)
      const k = knobAt(), r = dlg.getBoundingClientRect();
      App.keepDialogInView(dlg, { x: r.left + px - k.x, y: r.top + py - k.y });   // knob under the mouse, inside the window
    };
    inp.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); inp.focus();
      inp.setPointerCapture(e.pointerId);
      const r = inp.getBoundingClientRect(), steps = (+inp.max - +inp.min) / (+inp.step || 1);
      d = { x0: e.clientX, v0: +inp.value, per: Math.max(4, r.width / steps) };
      // a click on the track jumps there first (like a normal slider)
      const k = knobAt();
      if (Math.abs(e.clientX - k.x) > 10 * App.Z()) {
        const min = +inp.min, max = +inp.max, kw = 16 * App.Z();
        const v = Math.round((min + (e.clientX - r.left - kw / 2) / (r.width - kw) * (max - min)) / +inp.step) * +inp.step;
        d.v0 = Math.min(max, Math.max(min, v));
        if (d.v0 !== +inp.value) { App.changeUiScale(d.v0 / 100); follow(e.clientX, e.clientY); }
      }
    });
    inp.addEventListener('pointermove', e => {
      if (!d) return;
      const st = +inp.step || 1;
      const v = Math.min(+inp.max, Math.max(+inp.min, d.v0 + Math.round((e.clientX - d.x0) / d.per) * st));
      if (v === Math.round(App.Z() * 100)) return;
      App.changeUiScale(v / 100);
      // the movement so far is now measured from here (the slider moved under the mouse)
      d.x0 = e.clientX; d.v0 = v;
      const r = inp.getBoundingClientRect(), steps = (+inp.max - +inp.min) / st;
      d.per = Math.max(4, r.width / steps);
      follow(e.clientX, e.clientY);
    });
    const end = () => { d = null; };
    inp.addEventListener('pointerup', end); inp.addEventListener('pointercancel', end);

  }
  async function fillInterface() {
    showScale(Math.round(App.Z() * 100));
    try { const { config: c } = await App.api('/api/config'); $('#prefStartMax').checked = c.start_maximized !== false; $('#prefSplash').value = c.splash_screen === 'legacy' ? 'legacy' : 'current'; } catch (e) { /* offline */ }
  }
  let comfyTimer = null;
  function openPrefs() {
    fillPresets(ui().themeName || '');
    fillVars();
    fillMemory();
    fillComfy();
    fillInterface();
    clearInterval(comfyTimer);
    comfyTimer = setInterval(() => { if ($('#dlgPrefs').open) fillComfy(); else clearInterval(comfyTimer); }, 2000);
    $('#dlgPrefs').showModal();
    App.movableDialog($('#dlgPrefs'));
    App.centerDialog($('#dlgPrefs'));
  }
  App.openPreferences = openPrefs;

  App.initTheme = function () {
    App.applyTheme();
    App.initFonts();          // Bahnschrift there? else the downloaded look-alike, if any
    $('#prefKeepRam').addEventListener('change', saveMemory);
    $('#prefScale').addEventListener('input', e => App.changeUiScale(+e.target.value / 100));   // keyboard
    scaleDrag();
    $('#prefStartMax').addEventListener('change', e => App.api('/api/config', { start_maximized: e.target.checked }).catch(err => App.toast(err.message)));
    $('#prefSplash').addEventListener('change', e => App.api('/api/config', { splash_screen: e.target.value }).catch(err => App.toast(err.message)));
    window.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey && e.code !== 'Equal') return;
      const steps = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300], cur = Math.round(App.Z() * 100);
      if (e.code === 'Equal' || e.code === 'NumpadAdd') { e.preventDefault(); App.changeUiScale((steps.find(v => v > cur) || 300) / 100); }
      else if (e.code === 'Minus' || e.code === 'NumpadSubtract') { e.preventDefault(); App.changeUiScale((steps.slice().reverse().find(v => v < cur) || 50) / 100); }
      else if (e.code === 'Digit0' || e.code === 'Numpad0') { e.preventDefault(); App.changeUiScale(1); }
    });
    for (const id of Object.keys(COMFY_FIELDS)) { const e = $(id); if (e) e.addEventListener('change', () => saveComfy(id)); }
    $('#prefComfyBrowse').addEventListener('click', () => browseComfy('folder'));
    $('#prefComfySetup').addEventListener('click', async () => {
      const b = $('#prefComfySetup'); b.disabled = true;
      try { await App.api('/api/setup/open', {}); } catch (e) { App.toast(e.message); }
      b.disabled = false; fillComfy();
    });
    $('#prefComfyFile').addEventListener('click', () => browseComfy('any'));
    $('#prefComfyStart').addEventListener('click', async () => {
      try { await App.api('/api/comfy/start', {}); App.toast('Starting ComfyUI… UnstableAI connects when it is ready.'); } catch (e) { App.toast(e.message, 6000); }
      fillComfy();
    });
    $('#prefKeepN').addEventListener('change', saveMemory);
    $('#thPreset').addEventListener('change', e => {
      const n = e.target.value, p = presets()[n];
      if (p) { setTheme(p, n); fillVars(); }
      $('#thDelete').disabled = !(ui().themePresets || {})[n];
    });
    $('#thFont').addEventListener('input', e => { const t = cur(); t.font = App.clamp(+e.target.value || 13, 10, 20); setTheme(t); });
    $('#thUiFont').addEventListener('change', e => { const t = cur(); t.uiFont = e.target.value; setTheme(t); renderFontNote(); });
    $('#thFontGet').addEventListener('click', getBarlow);
    $('#thRadius').addEventListener('input', e => { const t = cur(); t.radius = App.clamp(+e.target.value || 0, 0, 16); setTheme(t); });
    $('#thSave').addEventListener('click', async () => {
      const n = (await App.askName('Save theme preset', ui().themeName && !BUILTIN[ui().themeName] ? ui().themeName : 'My theme', 'Saved with your settings; pick it again under Preferences.') || '').trim();
      if (!n) return;
      if (BUILTIN[n]) { App.toast('That name belongs to a built-in preset – pick another.'); return; }
      ui().themePresets = Object.assign({}, ui().themePresets, { [n]: cur() });
      ui().themeName = n;
      fillPresets(n); App.saveStateSoon();
      App.toast(`Theme "${n}" saved.`, 2000);
    });
    $('#thDelete').addEventListener('click', () => {
      const n = $('#thPreset').value;
      if (!(ui().themePresets || {})[n] || !confirm(`Delete the theme preset "${n}"?`)) return;
      delete ui().themePresets[n];
      if (ui().themeName === n) ui().themeName = '';
      fillPresets(''); App.saveStateSoon();
    });
    $('#thDefault').addEventListener('click', () => { setTheme(DEFAULT, 'Default (dark grey)'); fillPresets('Default (dark grey)'); fillVars(); });
    $('#thExport').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ unstableai_theme: 1, name: ui().themeName || 'theme', theme: cur() }, null, 2)], { type: 'application/json' });
      const a = App.el('a', { href: URL.createObjectURL(blob), download: (ui().themeName || 'theme').replace(/[^\w -]+/g, '_') + '.json' });
      document.body.append(a); a.click(); a.remove();
    });
    $('#thImport').addEventListener('click', () => $('#fileTheme').click());
    $('#fileTheme').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      try {
        const j = JSON.parse(await f.text()), t = j.theme || j;
        const clean = {};
        for (const [k] of VARS) if (/^#[0-9a-f]{3,8}$/i.test(t[k] || '')) clean[k] = t[k];
        if (t.font) clean.font = +t.font; if (t.radius != null) clean.radius = +t.radius; if (t.uiFont) clean.uiFont = t.uiFont === 'system' ? 'system' : 'bahnschrift';
        if (!Object.keys(clean).length) throw new Error('No theme colours in that file.');
        const name = (j.name || f.name.replace(/\.json$/i, '')).slice(0, 40);
        ui().themePresets = Object.assign({}, ui().themePresets, { [name]: Object.assign({}, DEFAULT, clean) });
        setTheme(Object.assign({}, DEFAULT, clean), name);
        fillPresets(name); fillVars();
      } catch (err) { App.toast('Could not read the theme: ' + err.message, 5000); }
    });
  };
})();

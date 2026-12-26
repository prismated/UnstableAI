/* Window chrome. In the stand-alone (frameless) window the header is the title bar: drag it to move the
   window, double-click to maximise, the buttons minimise / maximise / quit, and the window edges resize it
   (window.pywebview.api, see app/main.py). In a browser the red X quits the app (stops the server). */
'use strict';
(function () {
  const api = () => (window.pywebview && window.pywebview.api) || null;
  let framed = false;
  let nativeDrag = false;    // Linux: the title bar / edges hand moving and resizing to the window manager

  async function setupWebview() {
    if (!api() || framed) return;
    framed = true;
    // the desktop draws the title bar ("frameless": false): no own window buttons, edge grips or title-bar dragging
    try { if (api().is_frameless && !(await api().is_frameless())) { document.body.classList.add('framed'); return; } } catch (e) { /* older app */ }
    try { nativeDrag = !!(api().native_drag && await api().native_drag()); } catch (e) { nativeDrag = false; }
    if (nativeDrag) $('#dragZone').classList.remove('pywebview-drag-region');
    $('#winMin').hidden = false; $('#winMax').hidden = false;
    $('#grips').hidden = false;
    document.body.classList.add('frameless');
    syncMax();
  }
  /* maximized = fitted to the screen: no edge grips, and the title bar does not drag the window
     (double-click it to restore first) */
  function showMax(m) {
    document.body.classList.toggle('maximized', !!m);
    $('#grips').hidden = !!m;
    $('#dragZone').classList.toggle('pywebview-drag-region', !m && !nativeDrag);
  }
  async function syncMax() {
    try { showMax(await api().is_maximized()); } catch (e) { /* ignore */ }
  }
  App.syncMax = syncMax;
  function showFull(f) {
    document.body.classList.toggle('fullscreen', !!f);
    if (api()) {
      $('#grips').hidden = !!f || document.body.classList.contains('maximized');
      $('#dragZone').classList.toggle('pywebview-drag-region', !f && !nativeDrag && !document.body.classList.contains('maximized'));
    }
  }
  App.toggleFullscreen = async function () {
    if (api() && api().toggle_fullscreen) {
      let f = false;
      try { f = await api().toggle_fullscreen(); } catch (e) { /* ignore */ }
      if (!f) await syncMax();
      showFull(f);
      App.toast(f ? 'Full screen – F10 / F12 to leave' : 'Full screen off', 1600);
      return;
    }
    // in a browser: the browser's own full screen
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch (e) { App.toast('The browser did not allow full screen.'); }
  };
  document.addEventListener('fullscreenchange', () => showFull(!!document.fullscreenElement));
  async function toggleMax() {
    if (!api()) return;
    try { showMax(await api().toggle_maximize()); } catch (e) { /* ignore */ }
  }

  /* Resize from the edges: the window has no native border. */
  function initGrips() {
    let st = null, busy = false, pending = null;
    const push = async () => {
      if (busy || !pending) return;
      busy = true; const b = pending; pending = null;
      try { await api().set_bounds(b.x, b.y, b.w, b.h); } catch (e) { /* ignore */ }
      busy = false; if (pending) push();
    };
    for (const g of $$('#grips i')) {
      g.addEventListener('pointerdown', async e => {
        if (!api()) return;
        if (nativeDrag) { e.preventDefault(); api().start_resize(g.dataset.g); return; }   // Linux: the window manager resizes
        e.preventDefault(); g.setPointerCapture(e.pointerId);
        const b = await api().bounds();
        st = { g: g.dataset.g, sx: e.screenX, sy: e.screenY, b };
      });
      g.addEventListener('pointermove', e => {
        if (!st) return;
        const dx = e.screenX - st.sx, dy = e.screenY - st.sy, d = st.g, b = st.b;
        let { x, y, width: w, height: h } = b;
        if (d.includes('e')) w = b.width + dx;
        if (d.includes('s')) h = b.height + dy;
        if (d.includes('w')) { w = b.width - dx; x = b.x + dx; }
        if (d.includes('n')) { h = b.height - dy; y = b.y + dy; }
        if (w < 640) { if (d.includes('w')) x -= 640 - w; w = 640; }
        if (h < 420) { if (d.includes('n')) y -= 420 - h; h = 420; }
        pending = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
        push();
      });
      const end = () => { st = null; };
      g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end);
    }
  }

  /* After the save prompt: close the window / stop the server. */
  App.reallyQuit = async function () {
    if (api()) { try { await api().close(); return; } catch (e) { /* fall through */ } }
    try { await App.api('/api/quit', {}); } catch (e) { /* already gone */ }
    window.__quitting = true;
    $('#stopped').hidden = false;
    setTimeout(() => { try { window.close(); } catch (e) { /* tabs opened by the user cannot be closed by script */ } }, 150);
  };

  App.initChrome = function () {
    $('#winClose').addEventListener('click', () => App.requestQuit());
    $('#btnFreeVram').addEventListener('click', async e => {
      const btn = e.currentTarget;
      if (App.job) { App.toast('A generation is running – wait for it or cancel it first.'); return; }
      btn.disabled = true; const label = btn.textContent; btn.textContent = 'Freeing…';
      try {
        const r = await App.api('/api/free_vram', {});
        const gb = mb => (mb / 1024).toFixed(1) + ' GB';
        App.toast(r.before_mb == null ? 'Models unloaded (ComfyUI does not report VRAM use).'
          : `VRAM in use: ${gb(r.before_mb)} → ${gb(r.after_mb)} of ${gb(r.total_mb)}` + (r.attempts > 1 ? ` (${r.attempts} rounds)` : '') +
            (r.after_mb > 1500 ? ' – something still holds memory (another program, or a custom node that keeps its model).' : ''), 6000);
      } catch (err) { App.toast(err.message, 5000); }
      btn.disabled = false; btn.textContent = label;
    });
    $('#winMin').addEventListener('click', () => api() && api().minimize());
    $('#winMax').addEventListener('click', toggleMax);
    $('#dragZone').addEventListener('dblclick', toggleMax);
    // Linux: press on the title bar and move - the window manager takes the drag over (only once the mouse moves,
    // so clicks and double-clicks still reach the title bar)
    let press = null;
    $('#dragZone').addEventListener('mousedown', e => {
      const b = document.body.classList;
      press = (nativeDrag && e.button === 0 && !b.contains('maximized') && !b.contains('fullscreen')) ? { x: e.screenX, y: e.screenY } : null;
    });
    window.addEventListener('mousemove', e => {
      if (!press) return;
      if (!(e.buttons & 1)) { press = null; return; }
      if (Math.abs(e.screenX - press.x) + Math.abs(e.screenY - press.y) < 4) return;
      press = null; api().start_move();
    });
    window.addEventListener('mouseup', () => { press = null; });
    initGrips();
    if (window.pywebview) setupWebview();
    window.addEventListener('pywebviewready', setupWebview);
    // F10 / F11 / F12: full screen (the whole monitor, taskbar included, no title bar); again to go back
    window.addEventListener('keydown', e => {
      if (!['F10', 'F11', 'F12'].includes(e.key) || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault(); e.stopPropagation();
      App.toggleFullscreen();
    }, true);
    // Ctrl+S: save the tab as a project; Ctrl+Shift+S: save as
    window.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); App.saveProject(App.tabId, e.shiftKey); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'q') { e.preventDefault(); App.requestQuit(); }
    });
    // browser modes: closing the tab with unsaved canvases asks the browser's own question
    window.addEventListener('beforeunload', e => {
      if (window.__quitting || api()) return;
      App.flushState();
      if (App.tabs.some(App.tabDirty)) { e.preventDefault(); e.returnValue = ''; }
    });
  };
})();

/* Tabs between windows. Drag a tab out of the tab bar and drop it anywhere off the bar: it opens in a new
   "UnstableAI - Additional Workspace" window (handy for a second screen). Drop it on the tab bar of another
   UnstableAI window to move it there. A workspace window has no saved state or session of its own: closing
   it asks about unsaved canvases, and the main window keeps running. */
'use strict';
(function () {
  const q = new URLSearchParams(location.search);
  App.WS = q.get('ws') || null;                     // this page is an Additional Workspace
  App.winId = App.WS || 'main';
  const TAKE = q.get('take');
  const api = () => window.pywebview && window.pywebview.api;
  let dragKey = null, droppedHere = false;

  if (App.WS) {
    document.title = 'UnstableAI - Additional Workspace';
    // a workspace never writes the main window's settings file or session
    App.saveStateSoon = function () { if (App.renderTabs) setTimeout(App.renderTabs, 0); };
    App.flushState = () => Promise.resolve();
  }

  /* screen rectangle of this window's tab bar (in the same units as event.screenX) */
  function barRect() {
    const r = $('#tabbar').getBoundingClientRect();
    const bx = window.screenX + Math.max(0, (window.outerWidth - window.innerWidth) / 2);
    const by = window.screenY + Math.max(0, window.outerHeight - window.innerHeight);
    return { x: bx + r.left, y: by + r.top, w: r.width, h: r.height };
  }
  function overOwnBar(sx, sy) {
    if (App._barOverride) return App._barOverride(sx, sy);
    const b = barRect();
    return sx >= b.x - 12 && sx <= b.x + b.w + 12 && sy >= b.y - 30 && sy <= b.y + b.h + 30;
  }

  /* ---------- sending ---------- */
  function newKey() { return 'x' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  App.tabDragStart = function (t, e) {
    dragKey = newKey(); droppedHere = false;
    try { e.dataTransfer.setData('text/x-utab', JSON.stringify({ win: App.winId, key: dragKey, tab: t.id })); } catch (err) { /* ignore */ }
    e.dataTransfer.effectAllowed = 'move';
    const key = dragKey;
    // upload the whole tab while it is being dragged (layers included), so the receiving window gets it at once
    setTimeout(async () => {
      try { await App.api('/api/xfer/' + key, App.serializeTab(t)); } catch (err) { /* reported on drop */ }
    }, 0);
  };
  App.tabDroppedHere = () => { droppedHere = true; };

  App.tabDragEnd = async function (t, e) {
    const key = dragKey; dragKey = null;
    if (!key || droppedHere) return;
    const sx = e.screenX, sy = e.screenY;
    if (!sx && !sy) return;                          // drag cancelled (Esc)
    // taken by another window's drop handler?
    const claimed = async () => { try { return (await App.api(`/api/xfer/${key}/status`)).claimed; } catch (err) { return false; } };
    for (let i = 0; i < 4 && !(await claimed()); i++) await new Promise(r => setTimeout(r, 150));
    if (await claimed()) { moved(t); return; }
    if (overOwnBar(sx, sy)) return;                  // dropped back on its own bar: nothing to do
    // over another window's tab bar?
    let target = null;
    try { target = (await App.api('/api/tab/drop', { from: App.winId, key, sx, sy })).target; } catch (err) { /* offline */ }
    if (target) { await waitClaimed(key); moved(t); return; }
    // anywhere else: a new Additional Workspace window
    if (App.tabs.length === 1 && App.WS) return;     // the only tab of a workspace: just stays
    try {
      if (api() && api().open_workspace) await api().open_workspace(key, sx, sy);
      else window.open(`${location.origin}/?ws=w${Date.now().toString(36)}&take=${key}`, '_blank', 'popup,width=1400,height=900');
    } catch (err) { App.toast(err.message); return; }
    if (await waitClaimed(key)) moved(t);
    else App.toast('The new window did not take the tab; it stays here.', 4000);
  };
  async function waitClaimed(key) {
    for (let i = 0; i < 60; i++) {
      try { if ((await App.api(`/api/xfer/${key}/status`)).claimed) return true; } catch (err) { /* retry */ }
      await new Promise(r => setTimeout(r, 250));
    }
    return false;
  }
  function moved(t) {
    App.closeTab(t.id, true);
    App.toast(`"${t.name}" moved to another window.`, 2000);
    if (App.WS && !App.tabs.length) closeSelf();
  }

  /* ---------- receiving ---------- */
  async function take(key) {
    let r;
    try { r = await App.api('/api/xfer/' + key); } catch (err) { App.toast(err.message, 5000); return; }
    const data = r.data || {};
    // a new workspace starts with an empty start-up tab: the first tab it receives replaces it
    const old = App.WS && !App._tookFirst && App.tabs.length === 1 ? App.tabs[0].id : null;
    const t = await App.applyTabData(data);
    App._tookFirst = true;
    if (old && old !== t.id) App.closeTab(old, true);
    App.switchTab(t.id);
  }
  App.takeTab = take;

  function initBarDrop() {
    const bar = $('#tabbar');
    bar.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('text/x-utab')) e.preventDefault(); });
    bar.addEventListener('drop', e => {
      const raw = e.dataTransfer.getData('text/x-utab'); if (!raw) return;
      let m; try { m = JSON.parse(raw); } catch (err) { return; }
      if (m.win === App.winId) return;               // own tab: reordering is handled by the tabs themselves
      e.preventDefault();
      take(m.key);
    });
  }

  /* ---------- window registry: tab bar position + inbox ---------- */
  async function hello() {
    try {
      const r = await App.api('/api/win/hello', { id: App.winId, bar: barRect() });
      for (const m of r.inbox || []) if (m.type === 'take' && m.key) take(m.key);
    } catch (err) { /* server gone */ }
  }

  function closeSelf() {
    if (api() && api().close) api().close();
    else window.close();
  }

  App.initWorkspace = async function () {
    initBarDrop();
    if (App.WS) {
      document.body.classList.add('workspace');
      const t = document.querySelector('.apptitle');
      if (t) t.append(App.el('span', { class: 'wstitle' }, ' · Additional Workspace'));
    }
    hello();
    setInterval(hello, 700);
    if (App.WS && TAKE) await take(TAKE);
  };

  /* closing: a workspace asks about its own unsaved canvases and closes only itself; the main window
     first lets every workspace do that */
  App.workspaceQuit = async function () {
    const ok = await App.askSaveTabs(App.tabs, { title: 'Close this Additional Workspace?', verb: 'close', verbCap: 'Close workspace', quit: false, workspace: true });
    if (!ok) { if (api() && api().quit_cancelled) api().quit_cancelled(); return; }
    closeSelf();
  };
  App.closeWorkspacesFirst = async function () {
    if (App.WS || !api() || !api().workspace_count) return true;
    if (!(await api().workspace_count())) return true;
    const left = await api().close_workspaces();
    if (left) { App.toast('An Additional Workspace is still open (closing it was cancelled).', 4000); return false; }
    return true;
  };
})();

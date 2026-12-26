/* Side panel splitters, bottom view bar (zoom), ComfyUI workflow preview. */
'use strict';
(function () {
  App.ui = { leftW: 318, rightW: 318, leftHidden: false, rightHidden: false };
  const MIN_W = 220, MAX_W = 640;

  /* ---------- resizable / collapsible side panels ---------- */
  function applyPanels() {
    for (const side of ['left', 'right']) {
      const panel = $('#' + side), split = $(side === 'left' ? '#splitLeft' : '#splitRight');
      const hidden = App.ui[side + 'Hidden'];
      panel.classList.toggle('hidden', hidden);
      panel.style.width = App.ui[side + 'W'] + 'px';
      split.classList.toggle('closed', hidden);
      const btn = $('.collapse', split);
      // the arrow points the way the panel will move when clicked
      btn.textContent = (side === 'left') !== hidden ? '‹' : '›';
      btn.title = hidden ? 'Show panel' : 'Hide panel';
    }
    App.requestRender();
  }
  function initSplitters() {
    for (const side of ['left', 'right']) {
      const split = $(side === 'left' ? '#splitLeft' : '#splitRight');
      $('.collapse', split).addEventListener('click', e => {
        e.stopPropagation();
        App.ui[side + 'Hidden'] = !App.ui[side + 'Hidden'];
        applyPanels(); App.saveStateSoon();
      });
      split.addEventListener('pointerdown', e => {
        if (e.target.closest('.collapse') || App.ui[side + 'Hidden']) return;
        split.setPointerCapture(e.pointerId);
        split.classList.add('drag');
        const x0 = e.clientX, w0 = App.ui[side + 'W'];
        const move = ev => {
          const dx = (ev.clientX - x0) / App.Z();
          App.ui[side + 'W'] = Math.round(App.clamp(side === 'left' ? w0 + dx : w0 - dx, MIN_W, MAX_W));
          applyPanels();
        };
        const up = () => {
          split.classList.remove('drag');
          split.removeEventListener('pointermove', move);
          split.removeEventListener('pointerup', up);
          App.saveStateSoon();
        };
        split.addEventListener('pointermove', move);
        split.addEventListener('pointerup', up);
      });
      split.addEventListener('dblclick', e => {        // double-click the edge: back to the default width
        if (e.target.closest('.collapse')) return;
        App.ui[side + 'W'] = 318; applyPanels(); App.saveStateSoon();
      });
    }
    applyPanels();
  }

  /* ---------- bottom view bar ---------- */
  const ZMIN = Math.log(0.02), ZMAX = Math.log(32);
  const toSlider = z => Math.round((Math.log(z) - ZMIN) / (ZMAX - ZMIN) * 1000);
  const fromSlider = v => Math.exp(ZMIN + (ZMAX - ZMIN) * v / 1000);
  let lastZoom = 0;
  App.onViewChange = function () {
    const z = App.zoomPct();
    if (z === lastZoom) return;
    lastZoom = z;
    $('#zoomText').textContent = (z >= 10 ? Math.round(z * 100) : (z * 100).toFixed(z < 0.1 ? 1 : 0)) + '%';
    if (document.activeElement !== $('#zoomSlider')) $('#zoomSlider').value = toSlider(z);
  };
  App.fitVisible = function () {
    const r = App.contentRect(l => l.visible);
    App.fitView(r || undefined);
  };
  App.fitLayer = function () {
    const L = App.active(), r = L && App.layerBounds(L);
    if (!r) { App.toast(L ? 'The active layer is empty.' : 'No layer selected.'); return; }
    App.fitView(r);
  };
  function initViewBar() {
    $('#zoomSlider').addEventListener('input', e => App.zoomTo(fromSlider(+e.target.value) / App.dpr()));
    $('#zoomIn').addEventListener('click', () => App.zoomTo(App.view.scale * 1.25));
    $('#zoomOut').addEventListener('click', () => App.zoomTo(App.view.scale / 1.25));
    $('#zoom100').addEventListener('click', () => App.zoomTo(1 / App.dpr()));
    $('#fitLayer').addEventListener('click', App.fitLayer);
    $('#fitVisible').addEventListener('click', App.fitVisible);
  }

  /* ---------- Workflow: the current tab's ComfyUI graph in a Workflow tab (nodes.js) ---------- */
  function initWorkflow() {
    $('#btnWorkflow').addEventListener('click', () => {
      if (!App.models.connected) { App.toast('ComfyUI is not reachable.'); return; }
      App.openWorkflowTab();
    });
  }

  /* ---------- regional prompting: show the final, non-overlapping masks ---------- */
  App.regionUsable = L => L.type === 'region' && App.isUsed(L) && !!((L.prompt || '').trim() || (L.negative || '').trim() || L.ref);
  App.regionView = { on: false, key: null, img: null, stats: null, bbox: null, size: null, busy: false };
  function regionKey() {
    const [gw, gh] = App.genSize();
    return JSON.stringify([App.bbox, gw, gh, App.settings.family,
      App.layers.filter(App.regionUsable).map(L => [L.id, L.ver, L.x, L.y, L.color, L.name])]);
  }
  App.regionStatsText = function () {
    const rv = App.regionView;
    const base = 'Where regions overlap, the upper layer wins. Masks are split on the model\'s grid so no pixel '
      + 'of the generated latent belongs to two regions. Regions without a prompt or reference are ignored.';
    if (!rv.on || !rv.stats) return base;
    if (!rv.stats.length) return 'No visible region with a prompt or reference inside the box.';
    return rv.stats.map(s => `${s.name}: ${Math.round(s.kept * 100)}% of the painted area kept`).join(' · ')
      + (rv.size ? `  (${rv.size.w} × ${rv.size.h}, ${rv.size.cell} px grid)` : '');
  };
  async function refreshRegionView() {
    const rv = App.regionView;
    if (!rv.on || rv.busy || App.isDragging()) return;
    const key = regionKey();
    if (key === rv.key) return;
    rv.busy = true;
    try {
      const b = Object.assign({}, App.bbox), [gw, gh] = App.genSize();
      const regs = App.layers.filter(App.regionUsable)
        .map(L => ({ mask: App.layerBox(L, b).toDataURL('image/png'), color: L.color, name: L.name }));
      if (!regs.length) { rv.img = null; rv.stats = []; }
      else {
        const r = await App.api('/api/regions/preview', { settings: { family: App.settings.family }, bbox: b, gen_w: gw, gen_h: gh, regions: regs });
        rv.img = await App.loadImage(r.image); rv.stats = r.regions; rv.size = r.size;
      }
      rv.bbox = b; rv.key = key;
    } catch (e) { App.toast(e.message, 5000); rv.on = false; }
    rv.busy = false;
    const n = $('#regionStats'); if (n) n.textContent = App.regionStatsText();
    App.requestRender();
  }
  App.toggleRegionView = function () {
    const rv = App.regionView;
    rv.on = !rv.on; rv.key = null; rv.img = null; rv.stats = null;
    App.renderLayerProps(); App.requestRender();
    if (rv.on) refreshRegionView();
  };
  setInterval(refreshRegionView, 400);        // follows painting, moving, box and size changes while shown

  App.initUI = function () {
    initSplitters();
    initViewBar();
    initWorkflow();
  };
  App.applyPanels = applyPanels;
})();

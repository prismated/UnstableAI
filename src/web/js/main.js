/* Start-up. */
'use strict';
(async function () {
  let saved = null;
  try {
    const st = await App.api('/api/state');
    saved = st.tabs || null;
    if (st.settings) Object.assign(App.settings, st.settings);
    if (st.famMem) App.famMem = st.famMem;
    if (st.presets) App.presets = st.presets;
    if (st.brush) Object.assign(App.brush, st.brush);
    if (st.bbox && st.bbox.w) App.bbox = st.bbox;
    if (st.psdPath) { App.psd.path = st.psdPath; $('#psdPath').value = st.psdPath; }
    $('#psdWatch').checked = !!st.psdWatch;
    if (st.ui) Object.assign(App.ui, st.ui);
  } catch (e) { /* first start */ }
  if (!Array.isArray(App.settings.loras)) App.settings.loras = [];

  try {
    const r = await App.api('/api/config'), c = r.config;
    App.flags = r.dev || {};                    // developer flags in config.json: "dream", "dreamdebug", "mascot"
    App.version = r.version || 'dev';           // from the build's version.json; "dev" from the source folder
    const pv = document.querySelector('#prefVersion'); if (pv) pv.textContent = 'UnstableAI ' + App.version;
    App.dreamDebug = !!App.flags.dreamdebug;
    if (c.ui_scale && +c.ui_scale !== 1) App.setUiScale(c.ui_scale);
  } catch (e) { App.flags = {}; }
  for (const b of document.querySelectorAll('[data-flag]')) b.hidden = !App.flags[b.dataset.flag];
  if (App.WS) saved = null;          // an Additional Workspace starts empty and takes the tab dragged into it
  // tabs first: each tab's document is loaded into App before the panels read it
  App.initTheme();
  App.initChrome();
  App.initTabs(saved, App.settings);
  App.initTabBar();
  App.initCanvas();
  App.initTransform();
  App.initLayerPanel();
  App.initPanels();
  App.initPboxes();
  App.initGenerate();
  App.initFiles();
  App.initGallery();
  App.initRefDrop();
  App.initUpscale();
  App.initRestore();
  App.initEnhance();
  App.initV3();
  App.initDream();
  await App.initDreamDebug();
  App.initUI();
  App.initRollouts();
  App.initNumbers();
  App.initPromptHelper();
  App.initPromptHistory();

  App.afterTabsInit();
  if (App.mode() === 'canvas') App.fitView();
  // the last session (all tabs with their layers) comes back; without one, project tabs reopen their files
  if (!App.WS) {
    if (await App.restoreSession()) App.afterTabsInit();
    else if (App.tabs.some(t => t.projectPath)) await App.reopenProjects();
    try { App.startSessionAutosave((await App.api('/api/config')).config.session_autosave_seconds); } catch (e) { App.startSessionAutosave(60); }
  }
  App.initWorkspace();
  App.initFit();
  App.initManager();
  App.initWorkflowEditor && App.initWorkflowEditor();
  await App.loadModels(false);
  App.managerStartup();
  // keep trying quietly until ComfyUI is up
  setInterval(() => { if (!App.models.connected && !App.job) App.loadModels(false); }, 5000);
})();

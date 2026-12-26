/* Pictures for the references (SnapRef, IP-Adapter, MOSS Edit, Qwen, Krea 2 ...) by drag & drop and Ctrl+V.
   Works in the Generate tab and in a Canvas tab's References group: it is the same block (#refHost).
   App.dropPictures(dataTransfer) -> data URLs of what was dropped or pasted (files, the app's own thumbnails, web pictures)
   App.picZone(el, add) makes any element take pictures: dropped on it, or pasted while the pointer is over it. */
'use strict';
(function () {
  const $ = s => document.querySelector(s);
  let inside = false;                                // something of this window is being dragged
  document.addEventListener('dragstart', () => { inside = true; }, true);
  document.addEventListener('dragend', () => { inside = false; }, true);

  /* the element under the pointer right now (:hover can still name a panel that was hidden since) */
  let px = -1, py = -1;
  for (const t of ['pointermove', 'pointerdown', 'dragover']) document.addEventListener(t, e => { px = e.clientX; py = e.clientY; }, { capture: true, passive: true });
  document.documentElement.addEventListener('pointerleave', () => { px = py = -1; });
  App.underPointer = () => px < 0 ? null : document.elementFromPoint(px, py);

  const OWN = ['text/x-uai-ref', 'text/x-tab', 'text/x-utab'];        // cards and tabs being moved, not pictures
  const types = dt => [...(dt && dt.types) || []];
  const hasPicture = dt => { const t = types(dt); return !t.some(x => OWN.includes(x)) && (t.includes('Files') || t.includes('text/uri-list') || t.includes('text/html')); };
  const isPic = f => f.type.startsWith('image/') && !/photoshop/.test(f.type);

  /* what was dropped or pasted. Everything is read before the first await: the browser empties it afterwards */
  App.dropPictures = async function (dt) {
    const all = [...dt.files || []], files = all.filter(isPic), html = dt.getData('text/html'), uri = (dt.getData('text/uri-list') || '').split(/\r?\n/).find(l => l && l[0] !== '#');
    const im = html && new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]');
    const links = [im && im.getAttribute('src'), uri].filter(u => u && /^(https?:|data:image\/|blob:|\/)/i.test(u));
    const out = [], say = t => { App.toast(t, 5000); return []; };
    if (files.length && !(inside && links.length)) for (const f of files) out.push(await App.readFile(f));
    else {
      for (const u of links) {
        try {
          const b = await (await fetch(u)).blob();
          if (isPic(b)) { out.push(await App.readFile(b)); break; }
        } catch (e) { /* another site: it does not let a page read its pictures */ }
      }
      if (!out.length && files.length) for (const f of files) out.push(await App.readFile(f));
      if (!out.length) return say(links.length ? 'That website does not hand its picture over. Right-click it › Copy image, then paste it here (Ctrl+V).' : all.length ? 'Only pictures can be a reference (PNG, JPG, WebP …).' : 'There is no picture in that.');
    }
    const good = [];
    for (const src of out) { try { await App.loadImage(src); good.push(src); } catch (e) { /* not readable */ } }
    if (!good.length) return say('This picture format can\'t be read here. Save it as PNG or JPG first.');
    good.skipped = out.length - good.length;
    return good;
  };

  App.picZone = function (el, add) {
    el.dataset.piczone = ''; el._addPictures = add;
    el.addEventListener('dragover', e => { if (!hasPicture(e.dataTransfer)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('dropping'); });
    el.addEventListener('dragleave', e => { if (!el.contains(e.relatedTarget)) el.classList.remove('dropping'); });
    el.addEventListener('drop', async e => {
      el.classList.remove('dropping');
      if (!hasPicture(e.dataTransfer)) return;
      e.preventDefault(); e.stopPropagation();
      const l = await App.dropPictures(e.dataTransfer); if (l.length) add(l);
    });
    return el;
  };

  /* new references, wherever they came from; tab: the tab they were given to */
  App.addRefs = function (list, tab) {
    if (tab && tab !== App.tabId) { if (!App.tabById(tab)) return; App.withTab(tab, () => list.forEach(s => App.addRef(s))); App.saveStateSoon(); return; }
    if (App.ui.collapsedGroups) delete App.ui.collapsedGroups.reference;
    if (App.mode() === 'generate') $('#refPanel').open = true;
    list.forEach(s => App.addRef(s)); App.saveStateSoon();
    const takes = !App.models.connected || !!((App.fam() || {}).features || {}).reference;
    App.toast(takes ? (list.length > 1 ? `${list.length} references added.` : 'Reference added.') + (list.skipped ? ` ${list.skipped} could not be read.` : '') : `Reference added, but ${(App.fam() || {}).label || 'this model'} can't use reference pictures.`, takes ? 1800 : 5000);
    const c = $('#refList').lastElementChild; if (c) c.scrollIntoView({ block: 'nearest' });
  };

  App.initRefDrop = function () {
    const pick = () => $('#fileRef').click();
    const spot = App.el('div', { class: 'refdrop', id: 'refDrop', tabindex: 0, role: 'button', title: 'Drop pictures here, also from the results or from a website; point here and press Ctrl+V; or click to choose files', onclick: pick,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } } }, 'Drop or choose pictures, or point here and press Ctrl+V');
    $('#refList').after(spot);
    // the whole right side takes them, so there is no need to aim
    App.picZone($('#right'), l => App.addRefs(l));
    $('#right')._addPictures = null;                   // pasting: only over the references themselves
    for (const id of ['#refPanel', '#refHost']) { $(id).dataset.piczone = ''; $(id)._addPictures = l => App.addRefs(l); }

    // Ctrl+V goes where the pointer is: over the references (or a region's reference) a picture goes there.
    // The Prompt helper (prompthelp.js) and the canvas (files.js) take the others.
    const pastedPics = e => [...(e.clipboardData || {}).files || []].filter(isPic), refMode = () => ['generate', 'canvas'].includes(App.mode()) && !document.querySelector('dialog[open]');
    window.addEventListener('paste', async e => {
      if (e.defaultPrevented || !e.clipboardData || !refMode()) return;
      const at = App.underPointer(), zone = at && at.closest('[data-piczone]');
      if (!zone || !zone._addPictures) return;
      const a = document.activeElement, typing = a && (a.isContentEditable || a.matches('textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=color])'));
      const text = e.clipboardData.getData('text/plain').trim(), pics = pastedPics(e);
      if (typing && (text || !pics.length)) return;                 // text goes into the text field
      if (!pics.length && (text || !App.clip)) return;              // App.clip: copied inside this app, where the system clipboard was refused
      e.preventDefault(); e.stopImmediatePropagation();
      const l = pics.length ? await App.dropPictures({ files: pics, getData: () => '' }) : [App.clip.toDataURL('image/png')];
      if (l.length) zone._addPictures(l);
    }, true);
    window.addEventListener('paste', e => {
      if (!e.defaultPrevented && App.mode() === 'generate' && refMode() && pastedPics(e).length && !e.clipboardData.getData('text/plain').trim())
        App.toast('Point at Image references or the Prompt helper, then press Ctrl+V: the picture goes where the pointer is.', 4500);
    });

    // a file dropped beside every place that takes one would otherwise open in the window, in place of UnstableAI
    for (const t of ['dragover', 'drop']) window.addEventListener(t, e => { if (!e.defaultPrevented && types(e.dataTransfer).includes('Files')) { e.preventDefault(); if (t === 'dragover') e.dataTransfer.dropEffect = 'none'; } });
  };
})();

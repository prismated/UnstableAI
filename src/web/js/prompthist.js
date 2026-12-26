/* Prompt history: a clock button in the corner of every prompt box (under the prompt helper's star, if the box
   has one) opens the prompts used before in that kind of box - Positive, Negative, the Dream request,
   the Upscale / Restoration requests, the head swap prompt. Every Generate records the boxes in use;
   the history is shared by all tabs and kept by the server (prompt_history.json next to state.json).
   Picking an entry puts it into the box (Ctrl+Z inside the box brings the text back); the text that was
   there goes into the history first, so you can switch back and forth. */
'use strict';
(function () {
  const MAX = 300;                       // entries per kind of box
  let H = {};                            // key -> [{text, t, tab, family}] newest first
  let loaded = false, saveTimer = null, pop = null;

  const LABEL = { positive: 'Positive', negative: 'Negative', dream: 'Dream request', upscale: 'Upscale request',
    restore: 'Restoration request', headswap: 'Head swap prompt', dreamneg: 'Dream exceptions' };

  async function load() {
    if (loaded) return;
    try { const r = await App.api('/api/prompt_history'); H = (r && r.history) || {}; } catch (e) { H = {}; }
    loaded = true;
  }
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { App.api('/api/prompt_history', { history: H }).catch(() => {}); }, 600);
  }
  const norm = t => String(t || '').replace(/\s+/g, ' ').trim();

  /* Put a text at the top of a box kind's history (an equal entry moves up instead of repeating). */
  function remember(key, text) {
    const n = norm(text);
    if (!n) return false;
    const list = H[key] = (H[key] || []).filter(e => norm(e.text) !== n);
    list.unshift({ text: String(text).trim(), t: Date.now(), tab: App.mode(), family: (App.fam && App.fam() || {}).label || App.settings.family || '' });
    if (list.length > MAX) list.length = MAX;
    return true;
  }
  /* Generate: every visible prompt box with text goes into its history. */
  App.recordPrompts = async function () {
    await load();
    let any = false;
    for (const ta of document.querySelectorAll('textarea[data-hist]')) {
      if (!ta.offsetParent || !ta.value.trim()) continue;
      any = remember(ta.dataset.hist, ta.value) || any;
    }
    if (any) saveSoon();
  };

  function ago(t) {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    const d = new Date(t);
    return s < 7 * 86400 ? Math.round(s / 86400) + ' d ago' : d.toLocaleDateString();
  }
  function close() { if (pop) { pop.el.remove(); pop.btn.classList.remove('on'); pop = null; } }

  /* Replace the box's text, keeping it undoable (Ctrl+Z) and letting the box's own listeners see it. */
  function setText(ta, text) {
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (!ok || ta.value !== text) { ta.value = text; ta.dispatchEvent(new Event('input', { bubbles: true })); }
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    ta.setSelectionRange(0, 0); ta.scrollTop = 0;
  }

  async function open(ta, btn) {
    if (pop && pop.ta === ta) { close(); return; }
    close();
    await load();
    const key = ta.dataset.hist;
    const q = App.el('input', { type: 'text', class: 'phq', placeholder: 'Search the history – any words', spellcheck: false, autocomplete: 'off' });
    const list = App.el('div', { class: 'phlist' });
    const foot = App.el('div', { class: 'phfoot muted' });
    const head = App.el('div', { class: 'phhead' }, App.el('b', null, `${LABEL[key] || 'Prompt'} history`),
      App.el('button', { type: 'button', class: 'mini', title: 'Close (Esc)', onclick: close }, '×'));
    const el = App.el('div', { class: 'phpop' }, head, q, list, foot);
    let shown = [], cur = 0;
    const render = () => {
      const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
      const all = H[key] || [];
      shown = all.filter(e => words.every(w => e.text.toLowerCase().includes(w)));
      cur = Math.min(cur, Math.max(0, shown.length - 1));
      list.textContent = '';
      const now = norm(ta.value);
      if (!shown.length) list.append(App.el('div', { class: 'phempty muted' }, all.length ? 'Nothing matches.' : 'No prompts yet – every Generate adds the prompts it used.'));
      shown.forEach((e, i) => {
        const del = App.el('button', { type: 'button', class: 'phdel', title: 'Remove from the history' }, '×');
        del.addEventListener('pointerdown', ev => {
          ev.preventDefault(); ev.stopPropagation();
          H[key] = (H[key] || []).filter(x => x !== e); saveSoon(); render();
        });
        const row = App.el('div', { class: 'phitem' + (i === cur ? ' cur' : '') + (norm(e.text) === now ? ' same' : ''), title: e.text },
          App.el('div', { class: 'phtext' }, e.text),
          App.el('div', { class: 'phmeta muted' }, [ago(e.t), e.family, e.tab && e.tab !== 'canvas' ? (App.MODES[e.tab] || {}).label || e.tab : ''].filter(Boolean).join(' · '),
            norm(e.text) === now ? App.el('span', { class: 'phnow' }, ' · in the box') : null),
          del);
        row.addEventListener('pointerdown', ev => { if (ev.button === 0) { ev.preventDefault(); use(e); } });
        row.addEventListener('pointerenter', () => { cur = i; for (const r of list.children) r.classList.toggle('cur', r === row); });
        list.append(row);
      });
      foot.textContent = `${shown.length}${words.length ? ' of ' + all.length : ''} · click puts it into the box (Ctrl+Z there brings yours back) · ↑ ↓ Enter`;
      const c = list.children[cur]; if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest' });
    };
    const use = e => {
      if (norm(ta.value) !== norm(e.text)) {
        // what was in the box goes into the history first: switching back is one more click
        if (remember(key, ta.value)) saveSoon();
        setText(ta, e.text);
      }
      close();
    };
    q.addEventListener('input', () => { cur = 0; render(); });
    q.addEventListener('keydown', ev => {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault(); cur = App.clamp(cur + (ev.key === 'ArrowDown' ? 1 : -1), 0, Math.max(0, shown.length - 1));
        [...list.children].forEach((r, i) => r.classList.toggle('cur', i === cur));
        const c = list.children[cur]; if (c) c.scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[cur]) use(shown[cur]); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); ta.focus(); }
    });
    document.body.append(el);
    // beside the box (to its right if there is room, else under it)
    const r = ta.getBoundingClientRect(), Z = App.Z ? App.Z() : 1, W = 440;
    el.style.width = W / Z + 'px';
    let left = r.right + 6, top = r.top;
    if (left + W > innerWidth - 8) { left = Math.max(4, Math.min(r.left, innerWidth - W - 8)); top = r.bottom + 4; }
    const h = Math.min(520, innerHeight - 16);
    el.style.maxHeight = h / Z + 'px';
    el.style.left = left / Z + 'px';
    el.style.top = Math.max(8, Math.min(top, innerHeight - Math.min(h, 520) - 8)) / Z + 'px';
    btn.classList.add('on');
    pop = { el, ta, btn };
    render();
    q.focus();
  }
  document.addEventListener('pointerdown', e => { if (pop && !e.target.closest('.phpop') && !e.target.closest('.histbtn')) close(); }, true);

  const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1 3v6l5 3 1-1.7-4-2.4V7z"/></svg>';
  function attach(ta) {
    if (ta.dataset.histReady) return;
    ta.dataset.histReady = '1';
    let wrap = ta.parentNode;
    if (!wrap.classList || !wrap.classList.contains('aiwrap')) {           // a box without the prompt helper
      wrap = App.el('span', { class: 'aiwrap' });
      ta.parentNode.insertBefore(wrap, ta);
      wrap.append(ta);
    }
    const b = App.el('button', { class: 'histbtn', type: 'button', title: 'Prompt history: the prompts used before in this box' });
    b.innerHTML = CLOCK;
    b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); open(ta, b); });
    wrap.append(b);
    wrap.classList.add('hashist');
  }
  App.initPromptHistory = function () {
    document.querySelectorAll('textarea[data-hist]').forEach(attach);
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches('textarea[data-hist]')) attach(n);
        else if (n.querySelectorAll) n.querySelectorAll('textarea[data-hist]').forEach(attach);
      }
    }).observe(document.body, { childList: true, subtree: true });
    load();
  };
})();

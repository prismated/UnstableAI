/* Queue Manager (File › Queue Manager): the runs waiting, the one in progress and the finished ones,
   with prompt, seed, size and how long they took. Waiting runs can be cancelled, moved or re-ordered. */
'use strict';
(function () {
  const E = (t, p, ...k) => App.el(t, p, ...k);
  const D = () => $('#dlgQueue');
  let timer = 0;

  const dur = ms => {
    if (ms == null || ms < 0) return '';
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min`;
  };
  const KIND = { canvas: 'Canvas', generate: 'Generate', upscale: 'Upscale / Restore' };
  const STATUS = { queued: 'waiting', starting: 'starting', running: 'running', done: 'done', error: 'failed', cancelled: 'cancelled' };

  function row(q, n) {
    const i = q.info || {}, now = Date.now();
    const running = q.status === 'running' || q.status === 'starting';
    let time = '';
    if (q.status === 'queued') time = 'waiting ' + dur(now - q.added);
    else if (running) time = dur(now - q.started) + (q.max ? ` · step ${q.step} / ${q.max}` : '');
    else if (q.started && q.ended) time = dur(q.ended - q.started) + (q.count > 1 ? ` (${dur((q.ended - q.started) / q.count)} each)` : '');
    const seeds = q.seeds && q.seeds.length ? (q.seeds.length > 3 ? `${q.seeds[0]} … ${q.seeds[q.seeds.length - 1]}` : q.seeds.join(', '))
      : i.seed != null ? String(i.seed) + (q.total > 1 ? ` +${q.total - 1}` : '') : 'random';
    const w = q.w || i.w, h = q.h || i.h;
    const imgs = q.total > 1 ? ` × ${q.total}` : '';
    const st = STATUS[q.status] || q.status;
    const acts = E('span', { class: 'qacts' });
    if (q.status === 'queued') {
      const idx = App.queue.indexOf(q);
      acts.append(
        E('button', { class: 'mini', title: 'Run earlier', disabled: idx <= 0, onclick: () => move(q, -1) }, '▲'),
        E('button', { class: 'mini', title: 'Run later', disabled: idx >= App.queue.length - 1, onclick: () => move(q, 1) }, '▼'),
        E('button', { class: 'mini', title: 'Cancel this run', onclick: () => App.cancelQueued(q.qid) }, '×'));
    } else if (running) {
      acts.append(E('button', { class: 'mini', title: 'Cancel the current run', onclick: App.cancelCurrent }, '×'));
    } else {
      acts.append(E('button', { class: 'mini', title: 'Queue the same run again (same request; a random seed is drawn again)', onclick: () => again(q) }, '↻'));
    }
    const tr = E('tr', { class: 'q-' + q.status },
      E('td', { class: 'qn' }, String(n)),
      E('td', null, E('span', { class: 'qst' }, st), q.status === 'error' && q.error ? E('div', { class: 'qerr', title: q.error }, q.error) : null,
        q.note ? E('div', { class: 'muted' }, q.note) : null,
        running && q.max ? E('div', { class: 'qprog' }, E('i', { style: `width:${Math.round(((q.count || 0) + q.step / q.max) / (q.total || 1) * 100)}%` })) : null),
      E('td', { class: 'qtab' }, q.tabName || '', E('div', { class: 'muted' }, KIND[q.kind] || q.kind)),
      E('td', { class: 'qprompt', title: [i.prompt, i.negative ? 'Negative: ' + i.negative : '', i.model].filter(Boolean).join('\n\n') },
        E('div', { class: 'qp' }, i.prompt || E('span', { class: 'muted' }, '(no prompt)')), i.model ? E('div', { class: 'muted' }, String(i.model).replace(/\.[^.]+$/, '')) : null),
      E('td', { class: 'qseed' }, seeds),
      E('td', { class: 'qsize' }, (w && h ? `${w} × ${h}` : '—') + imgs),
      E('td', { class: 'qtime' }, time),
      E('td', null, acts));
    return tr;
  }
  function move(q, d) {
    const a = App.queue, i = a.indexOf(q), j = i + d;
    if (i < 0 || j < 0 || j >= a.length) return;
    [a[i], a[j]] = [a[j], a[i]];
    App.renderQueue();
  }
  function again(q) {
    const copy = Object.assign({}, q, { qid: undefined, status: 'queued', added: Date.now(), started: null, ended: null, seeds: null, job: null, error: null, note: null, count: 0, step: 0, max: 0 });
    copy.body = JSON.parse(JSON.stringify(q.body));
    if (!App.tabById(copy.tabId)) { App.toast('Its tab is closed.'); return; }
    copy.qid = Date.now();
    App.queue.push(copy);
    App.queueBadge(); App.runQueue();
  }

  App.renderQueue = function () {
    if (!D() || !D().open) return;
    const body = $('#qBody'); body.textContent = '';
    const done = App.queueDone.filter(q => !['running', 'starting'].includes(q.status));
    const active = App.queueDone.filter(q => ['running', 'starting'].includes(q.status));
    const list = [...active, ...App.queue, ...done.slice().reverse()];
    let n = 0;
    for (const q of active) body.append(row(q, ++n));
    for (const q of App.queue) body.append(row(q, ++n));
    if (done.length) body.append(E('tr', { class: 'qsep' }, E('td', { colspan: 8 }, 'Finished')));
    for (const q of done.slice().reverse()) body.append(row(q, ++n));
    $('#qEmpty').hidden = !!list.length;
    const total = done.filter(q => q.status === 'done' && q.started && q.ended);
    const imgs = total.reduce((a, q) => a + (q.count || 0), 0), ms = total.reduce((a, q) => a + (q.ended - q.started), 0);
    $('#qSum').textContent = `· ${active.length ? 'running' : 'idle'} · ${App.queue.length} waiting` + (imgs ? ` · ${imgs} image${imgs > 1 ? 's' : ''} in ${dur(ms)}` : '');
    $('#qCancelCur').disabled = !App.job;
    $('#qCancelWait').disabled = !App.queue.length;
    $('#qCancelAll').disabled = !App.job && !App.queue.length;
    $('#qClear').disabled = !done.length;
  };
  App.openQueue = function () {
    const d = D();
    if (!d.open) d.showModal();
    App.movableDialog(d);
    App.renderQueue();
    App.centerDialog(d);
    clearInterval(timer);
    timer = setInterval(() => { if (d.open) App.renderQueue(); else clearInterval(timer); }, 700);
  };
  App.initQueue = function () {
    $('#qClose').addEventListener('click', () => D().close());
    $('#qCancelCur').addEventListener('click', App.cancelCurrent);
    $('#qCancelWait').addEventListener('click', () => App.cancelQueued());
    $('#qCancelAll').addEventListener('click', App.cancelAll);
    $('#qClear').addEventListener('click', () => {
      App.queueDone = App.queueDone.filter(q => ['running', 'starting'].includes(q.status));
      App.renderQueue();
    });
  };
  document.addEventListener('DOMContentLoaded', () => { if (D()) App.initQueue(); });
})();

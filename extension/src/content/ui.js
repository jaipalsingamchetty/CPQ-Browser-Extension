/*
 * In-page UI: environment banner, guardrail dock (counters + issues), recorder
 * pill and toasts. Everything lives in a shadow root so CPQ styles and the
 * extension's styles never clash. All text is set with textContent (no HTML from
 * data is ever parsed).
 */
(function (root) {
  'use strict';

  var host, shadow, els = {}, handlers = {};
  var collapsed = false, hiddenBanner = false;
  var SEV_COLOR = { Critical: '#991b1b', High: '#c2410c', Medium: '#a16207', Low: '#475569' };

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}',
    '.prod-line{position:fixed;left:0;right:0;top:0;height:3px;background:#b91c1c;z-index:2147483646;pointer-events:none}',
    '.pill{position:fixed;left:12px;bottom:12px;z-index:2147483646;display:flex;gap:6px;align-items:center;padding:5px 10px;border-radius:999px;color:#fff;font-size:12px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.25);cursor:pointer;user-select:none}',
    '.pill small{font-weight:400;opacity:.9}',
    '.rec{position:fixed;left:12px;bottom:46px;z-index:2147483646;display:none;gap:8px;align-items:center;padding:5px 10px;border-radius:999px;background:#fff;color:#991b1b;border:1px solid #fecaca;font-size:12px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.2)}',
    '.rec .dot{width:8px;height:8px;border-radius:50%;background:#dc2626;animation:p 1.2s infinite}',
    '@keyframes p{50%{opacity:.3}}',
    '.dock{position:fixed;right:14px;bottom:14px;width:360px;max-height:60vh;display:none;flex-direction:column;z-index:2147483646;background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,.18);font-size:12.5px;overflow:hidden}',
    '.dock.min .body{display:none}',
    '.hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#0f172a;color:#fff;cursor:pointer}',
    '.hd b{font-size:12.5px}',
    '.hd .src{font-size:10.5px;padding:1px 6px;border-radius:999px;background:#334155}',
    '.hd .sum{margin-left:auto;font-size:11px;opacity:.9}',
    '.body{display:flex;flex-direction:column;min-height:0}',
    '.ctr{display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid #e2e8f0}',
    '.c{flex:1;border:1px solid #e2e8f0;border-radius:8px;padding:5px 6px;text-align:center}',
    '.c .v{font-size:15px;font-weight:700}',
    '.c .l{font-size:10.5px;color:#475569}',
    '.c.amber{border-color:#f59e0b;background:#fffbeb}',
    '.c.red{border-color:#dc2626;background:#fef2f2}',
    '.list{overflow:auto;padding:4px 0;flex:1}',
    '.it{padding:6px 10px;border-bottom:1px solid #f1f5f9;cursor:pointer}',
    '.it:hover{background:#f8fafc}',
    '.row{display:flex;gap:6px;align-items:baseline}',
    '.sev{font-size:10px;font-weight:700;color:#fff;border-radius:4px;padding:1px 5px;flex:none}',
    '.rid{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#334155;flex:none}',
    '.ln{margin-left:auto;font-size:11px;color:#64748b;flex:none}',
    '.msg{margin-top:2px;color:#0f172a}',
    '.more{display:none;margin-top:4px;color:#334155;font-size:11.5px;line-height:1.4}',
    '.it.open .more{display:block}',
    '.tag{font-size:10px;border:1px solid #cbd5e1;border-radius:4px;padding:0 4px;color:#475569;flex:none}',
    '.empty{padding:14px 10px;color:#166534}',
    '.ft{display:flex;gap:6px;padding:8px 10px;border-top:1px solid #e2e8f0;align-items:center}',
    'button{font:inherit;font-size:12px;padding:5px 10px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;cursor:pointer}',
    'button.primary{background:#0f172a;color:#fff;border-color:#0f172a}',
    'button:disabled{opacity:.5;cursor:default}',
    '.note{font-size:11px;color:#64748b;margin-left:auto}',
    '.toast{position:fixed;right:14px;top:14px;z-index:2147483647;max-width:360px;padding:8px 12px;border-radius:8px;background:#0f172a;color:#fff;font-size:12.5px;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none}',
    '.toast.err{background:#991b1b}'
  ].join('\n');

  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'text') el.textContent = attrs[k];
      else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), attrs[k]);
      else if (k === 'style') el.setAttribute('style', attrs[k]);
      else el.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
  }

  function init() {
    if (host) return;
    host = h('div', { id: 'cpq360-assist-root', 'data-cpq360': '1' });
    shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(h('style', { text: CSS }));
    els.prodLine = h('div', { class: 'prod-line', style: 'display:none' });
    els.pill = h('div', { class: 'pill', title: 'CPQ 360 Assist - click to hide for this page', onclick: function () { hiddenBanner = true; els.pill.style.display = 'none'; } });
    els.rec = h('div', { class: 'rec' }, [h('span', { class: 'dot' }), els.recText = h('span', { text: 'Recording' }),
      h('button', { text: 'Stop', onclick: function (e) { e.stopPropagation(); fire('stopRecording'); } })]);
    els.toast = h('div', { class: 'toast' });
    buildDock();
    [els.prodLine, els.pill, els.rec, els.dock, els.toast].forEach(function (e) { shadow.appendChild(e); });
    (document.body || document.documentElement).appendChild(host);
    injectPageStyles();
  }

  // Line markers inside the page's code editor need page-level CSS (cosmetic only).
  function injectPageStyles() {
    if (document.getElementById('cpq360-assist-editor-css')) return;
    var st = document.createElement('style');
    st.id = 'cpq360-assist-editor-css';
    st.textContent = [
      '.cpq360-line.cpq360-error{background:rgba(220,38,38,.10)!important;box-shadow:inset 3px 0 #dc2626}',
      '.cpq360-line.cpq360-warning{background:rgba(245,158,11,.12)!important;box-shadow:inset 3px 0 #f59e0b}',
      '.cpq360-line.cpq360-info{background:rgba(37,99,235,.08)!important;box-shadow:inset 3px 0 #2563eb}',
      '.cpq360-ace-error{position:absolute;background:rgba(220,38,38,.12)}',
      '.cpq360-ace-warning{position:absolute;background:rgba(245,158,11,.14)}',
      '.cpq360-ace-info{position:absolute;background:rgba(37,99,235,.10)}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  function buildDock() {
    els.dock = h('div', { class: 'dock' });
    els.src = h('span', { class: 'src', text: '' });
    els.sum = h('span', { class: 'sum', text: '' });
    var hd = h('div', { class: 'hd', title: 'Collapse or expand', onclick: function () { collapsed = !collapsed; els.dock.classList.toggle('min', collapsed); } },
      [h('b', { text: 'CPQ 360 guardrails' }), els.src, els.sum]);
    els.ctr = h('div', { class: 'ctr' });
    els.list = h('div', { class: 'list' });
    els.check = h('button', { class: 'primary', text: 'Check now', title: 'Full analysis on the CPQ 360 server (nothing is saved in CPQ)', onclick: function () { fire('checkNow'); } });
    els.wb = h('button', { text: 'Open in workbench', title: 'Edit, search, debug and diff this code in the CPQ 360 developer workbench', onclick: function () { fire('openWorkbench'); } });
    els.note = h('span', { class: 'note', text: '' });
    var ft = h('div', { class: 'ft' }, [els.check, els.wb, els.note]);
    els.dock.appendChild(hd);
    els.dock.appendChild(h('div', { class: 'body' }, [els.ctr, els.list, ft]));
  }

  function setEnv(env, opts) {
    init();
    opts = opts || {};
    if (!env) { els.pill.style.display = 'none'; return; }
    els.prodLine.style.display = env.type === 'PROD' ? 'block' : 'none';
    els.pill.style.background = env.color || '#475569';
    els.pill.textContent = '';
    els.pill.appendChild(document.createTextNode(env.type === 'PROD' ? 'PRODUCTION' : env.label));
    var sub = env.type === 'PROD' ? (opts.recordingAllowed ? 'recording allowed by policy' : 'read-only, recording off')
      : env.type === 'UNKNOWN' ? 'register this site in Settings' : 'CPQ 360 Assist';
    els.pill.appendChild(h('small', { text: '· ' + sub }));
    els.pill.style.display = hiddenBanner ? 'none' : 'flex';
  }

  function levelOf(r) {
    if (r.status === 'FAIL' && (r.severity === 'Critical' || r.severity === 'High')) return 'error';
    if (r.status === 'FAIL') return 'warning';
    return 'info';
  }

  /**
   * model: null to hide, or {source, counters, results, summary, busy, note}
   */
  function setDock(model) {
    init();
    if (!model) { els.dock.style.display = 'none'; return; }
    els.dock.style.display = 'flex';
    els.src.textContent = model.source || '';
    var issues = (model.results || []).filter(function (r) { return r.status === 'FAIL' || r.candidate; });
    var fails = issues.filter(function (r) { return r.status === 'FAIL'; }).length;
    var cands = issues.length - fails;
    els.sum.textContent = fails + ' fail' + (cands ? ' · ' + cands + ' to confirm' : '');
    els.ctr.textContent = '';
    (model.counters || []).forEach(function (c) {
      els.ctr.appendChild(h('div', { class: 'c ' + c.state, title: c.limit != null ? c.label + ' limit ' + c.limit + (c.source ? ' (set by ' + c.source + ' layer)' : '') : 'No limit configured' },
        [h('div', { class: 'v', text: String(c.value) + (c.limit != null ? ' / ' + c.limit : '') }), h('div', { class: 'l', text: c.label })]));
    });
    els.list.textContent = '';
    var rows = [];
    issues.forEach(function (r) {
      var hits = r.hits && r.hits.length ? r.hits : [{ line: null, message: r.message }];
      hits.forEach(function (hit) { rows.push({ r: r, hit: hit }); });
    });
    rows.sort(function (a, b) {
      var s = (sevRank(b.r.severity) - sevRank(a.r.severity));
      if (a.r.status !== b.r.status) return a.r.status === 'FAIL' ? -1 : 1;
      return s || ((a.hit.line || 0) - (b.hit.line || 0));
    });
    if (!rows.length) els.list.appendChild(h('div', { class: 'empty', text: 'No guardrail issues in this code.' }));
    rows.slice(0, 150).forEach(function (x) {
      var r = x.r;
      var it = h('div', { class: 'it' }, [
        h('div', { class: 'row' }, [
          h('span', { class: 'sev', style: 'background:' + (SEV_COLOR[r.severity] || '#475569'), text: r.severity }),
          h('span', { class: 'rid', text: r.rule_id }),
          r.candidate ? h('span', { class: 'tag', text: 'confirm' }) : null,
          r.enforcement === 'gate' ? h('span', { class: 'tag', text: 'gate' }) : null,
          h('span', { class: 'ln', text: x.hit.line ? 'line ' + x.hit.line : '' })
        ]),
        h('div', { class: 'msg', text: x.hit.message || r.message }),
        h('div', { class: 'more' }, [
          r.why ? h('div', { text: 'Why: ' + r.why }) : null,
          r.fix ? h('div', { text: 'Fix: ' + r.fix }) : null,
          r.reason ? h('div', { text: 'Status: ' + r.reason }) : null,
          h('div', { text: 'Rule from the ' + (r.source || 'unknown') + ' layer' })
        ])
      ]);
      it.addEventListener('click', function () {
        it.classList.toggle('open');
        if (x.hit.line) fire('gotoLine', { line: x.hit.line });
      });
      els.list.appendChild(it);
    });
    els.check.disabled = !!model.busy || !model.canServerCheck;
    els.check.title = model.canServerCheck ? 'Full analysis on the CPQ 360 server (nothing is saved in CPQ)' : 'Connect a CPQ 360 server in Settings to run a full check';
    els.note.textContent = model.note || '';
  }

  function sevRank(s) { return { Critical: 4, High: 3, Medium: 2, Low: 1 }[s] || 0; }

  function setRecording(state) {
    init();
    if (state && state.recording) {
      els.rec.style.display = 'flex';
      els.recText.textContent = 'Recording · ' + (state.count || 0) + ' steps';
    } else els.rec.style.display = 'none';
  }

  var toastTimer;
  function toast(msg, kind) {
    init();
    els.toast.textContent = msg;
    els.toast.className = 'toast' + (kind === 'error' ? ' err' : '');
    els.toast.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.style.display = 'none'; }, kind === 'error' ? 7000 : 3500);
  }

  function on(name, fn) { handlers[name] = fn; }
  function fire(name, data) { if (handlers[name]) handlers[name](data); }
  function isOwn(node) { return !!(host && node && (node === host || host.contains(node))); }

  root.CPQ360UI = { init: init, setEnv: setEnv, setDock: setDock, setRecording: setRecording, toast: toast, on: on, levelOf: levelOf, isOwn: isOwn, hostEl: function () { return host; } };
})(typeof globalThis !== 'undefined' ? globalThis : this);

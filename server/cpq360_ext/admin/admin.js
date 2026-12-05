/* CPQ 360 · Rules & catalogues admin page (reference). No external libraries; text is set with textContent. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var layer = 'customer';
  var key = sessionStorage.getItem('cpq360-admin-key') || '';

  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') el.textContent = v; else if (k === 'class') el.className = v;
      else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
    });
    (Array.isArray(kids) ? kids : [kids]).forEach(function (c) { if (c != null) el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c); });
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  async function api(method, path, body, raw) {
    var headers = { Authorization: 'Bearer ' + key };
    var payload;
    if (body !== undefined) {
      if (raw) { payload = body.text; headers['Content-Type'] = body.type; }
      else { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    }
    var r = await fetch(path, { method: method, headers: headers, body: payload });
    var text = await r.text();
    var data; try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!r.ok) { var e = new Error((data && data.error) || ('HTTP ' + r.status)); e.detail = data && data.detail; throw e; }
    return data;
  }

  function show(nodes) { var o = clear($('out')); (Array.isArray(nodes) ? nodes : [nodes]).forEach(function (n) { if (n) o.appendChild(n); }); }
  function fail(e) {
    var list = Array.isArray(e.detail) ? h('ul', {}, e.detail.slice(0, 50).map(function (x) { return h('li', { text: (x.path || '') + ' ' + (x.msg || JSON.stringify(x)) }); })) : null;
    show([h('div', { class: 'err', text: e.message }), list]);
  }

  // YAML is sent as text; the server parses it. For display we use JSON or a simple YAML dump.
  function dumpYaml(obj, ind) {
    ind = ind || '';
    if (obj === null || obj === undefined) return 'null';
    if (Array.isArray(obj)) {
      if (!obj.length) return '[]';
      return obj.map(function (v) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          var inner = dumpYaml(v, ind + '  ');
          return ind + '- ' + inner.replace(/^\s+/, '');
        }
        return ind + '- ' + scalar(v);
      }).join('\n');
    }
    if (typeof obj === 'object') {
      var keys = Object.keys(obj);
      if (!keys.length) return '{}';
      return keys.map(function (k) {
        var v = obj[k];
        if (v && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) return ind + k + ':\n' + dumpYaml(v, ind + '  ');
        return ind + k + ': ' + (v && typeof v === 'object' ? (Array.isArray(v) ? '[]' : '{}') : scalar(v));
      }).join('\n');
    }
    return scalar(obj);
  }
  function scalar(v) {
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (v === null) return 'null';
    return JSON.stringify(String(v));
  }
  function editorText(pack) {
    var clean = JSON.parse(JSON.stringify(pack || {}));
    delete clean.published;
    return $('fmt').value === 'yaml' ? dumpYaml(clean) + '\n' : JSON.stringify(clean, null, 2);
  }

  // ---------------------------------------------------------------- packs
  async function refreshLayers() {
    var all = await api('GET', '/api/admin/packs');
    var box = clear($('layers'));
    ['baseline', 'customer', 'project'].forEach(function (l) {
      var m = all[l];
      box.appendChild(h('div', { class: 'layer' + (l === layer ? ' on' : ''), onclick: function () { layer = l; $('layerName').textContent = l; refreshLayers(); loadActive(); } }, [
        h('b', { text: l }),
        h('div', { class: 'small', text: 'active: ' + (m.active ? 'v' + m.active : 'none') + (m.pilot ? ' · pilot v' + m.pilot.version : '') }),
        h('div', { class: 'small ' + (m.draft ? (m.draft.ok ? 'warn' : 'err') : 'muted'), text: m.draft ? 'draft by ' + m.draft.author + (m.draft.ok ? ' (valid' + (m.draft.dry_run ? ', dry-run done)' : ')') : ' (' + m.draft.errors + ' errors)') : 'no draft' })
      ]));
    });
    var meta = await api('GET', '/api/admin/packs/' + layer);
    var v = clear($('versions'));
    var hist = (meta.meta.history || []).slice().reverse();
    if (!hist.length) v.appendChild(h('p', { class: 'muted', text: 'No published versions.' }));
    else v.appendChild(h('table', {}, [h('tr', {}, ['Version', 'When', 'Author', 'Approver', 'Rollout', ''].map(function (t) { return h('th', { text: t }); }))].concat(hist.map(function (e) {
      return h('tr', {}, [h('td', { text: 'v' + e.version + (meta.meta.active === e.version ? ' (active)' : '') }), h('td', { text: String(e.at).slice(0, 16).replace('T', ' ') }),
        h('td', { text: e.author || '' }), h('td', { text: e.approver || '' }), h('td', { text: e.rollout || '' }),
        h('td', {}, [meta.meta.active !== e.version ? h('button', { text: 'Roll back to this', onclick: function () { rollback(e.version); } }) : null,
          meta.meta.active && meta.meta.active !== e.version ? h('button', { text: 'Diff', onclick: function () { diff(e.version, meta.meta.active); } }) : null,
          meta.meta.pilot && meta.meta.pilot.version === e.version ? h('button', { text: 'Promote pilot', onclick: promote }) : null])]);
    }))));
  }

  async function loadActive() {
    try {
      var meta = await api('GET', '/api/admin/packs/' + layer);
      $('editor').value = meta.active ? editorText(meta.active) : editorText({ layer: layer, version: '', thresholds: {}, rules: [], overrides: [] });
      show(h('div', { class: 'muted', text: meta.active ? 'Loaded active version v' + meta.meta.active + '.' : 'No active pack for this layer yet.' }));
    } catch (e) { fail(e); }
  }
  async function loadDraft() {
    try {
      var meta = await api('GET', '/api/admin/packs/' + layer);
      if (!meta.meta.draft) return show(h('div', { class: 'muted', text: 'No draft for this layer.' }));
      $('editor').value = editorText(meta.meta.draft.pack);
      show(h('div', { class: 'muted', text: 'Loaded the draft by ' + meta.meta.draft.author + '.' }));
    } catch (e) { fail(e); }
  }

  async function validate() {
    try {
      var text = $('editor').value;
      var res = await api('PUT', '/api/admin/packs/' + layer + '/draft', { text: text, type: $('fmt').value === 'yaml' ? 'application/yaml' : 'application/json' }, true);
      var v = res.validation;
      show([h('div', { class: v.ok ? 'ok' : 'err', text: v.ok ? 'Draft saved and valid (' + res.draft.rules + ' rules). Next: dry run.' : 'Draft saved with ' + v.errors.length + ' error(s). It cannot be published until they are fixed.' }),
        v.errors.length ? h('ul', {}, v.errors.map(function (x) { return h('li', { class: 'err', text: x.path + ': ' + x.msg }); })) : null,
        v.warnings.length ? h('ul', {}, v.warnings.map(function (x) { return h('li', { class: 'warn', text: x.path + ': ' + x.msg }); })) : null]);
      refreshLayers();
    } catch (e) { fail(e); }
  }

  async function dryRun() {
    try {
      var samples = $('samples').value.trim() ? JSON.parse($('samples').value) : [];
      var r = await api('POST', '/api/admin/packs/' + layer + '/dry-run', { samples: samples });
      show([h('div', { class: 'ok', text: 'Dry run on ' + r.samples + ' object(s). Fails before ' + r.before.FAIL + ' → after ' + r.after.FAIL + '; passes ' + r.before.PASS + ' → ' + r.after.PASS + '.' }),
        r.slow.length ? h('div', { class: 'err', text: 'Over the ' + r.budget_ms + ' ms budget: ' + r.slow.map(function (s) { return s.rule_id + ' (' + s.avg_ms + ' ms, ' + s.enforcement + ')'; }).join(', ') }) : h('div', { class: 'muted', text: 'All rules within the ' + r.budget_ms + ' ms budget.' }),
        h('table', {}, [h('tr', {}, ['Rule', 'Fail', 'Pass', 'Not tested', 'ms', 'Example'].map(function (t) { return h('th', { text: t }); }))].concat(r.rules.slice(0, 80).map(function (x) {
          var ex = x.examples[0];
          return h('tr', {}, [h('td', {}, [h('code', { text: x.rule_id })]), h('td', { text: x.fail }), h('td', { text: x.pass }), h('td', { text: x.not_tested }), h('td', { text: x.avg_ms != null ? x.avg_ms : '' }),
            h('td', { class: 'small', text: ex ? (ex.object || '') + (ex.line ? ' line ' + ex.line : '') + ': ' + ex.detail : '' })]);
        })))]);
      refreshLayers();
    } catch (e) { fail(e); }
  }

  async function approve() {
    try {
      var body = {};
      if ($('pilot').checked) body.rollout = { mode: 'pilot', users: $('pilotUsers').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean) };
      var r = await api('POST', '/api/admin/packs/' + layer + '/approve', body);
      show(h('div', { class: 'ok', text: 'Published ' + layer + ' v' + r.version + ' to ' + (r.rollout === 'pilot' ? 'pilot users' : 'everyone') + '. Extensions pick it up within 15 minutes.' }));
      refreshLayers();
    } catch (e) { fail(e); }
  }
  async function rollback(v) {
    if (!confirm('Make v' + v + ' the active ' + layer + ' pack?')) return;
    try { var r = await api('POST', '/api/admin/packs/' + layer + '/rollback', { version: v }); show(h('div', { class: 'ok', text: 'Rolled back to v' + r.active + ' (was v' + r.previous + ').' })); refreshLayers(); } catch (e) { fail(e); }
  }
  async function promote() {
    try { var r = await api('POST', '/api/admin/packs/' + layer + '/promote', {}); show(h('div', { class: 'ok', text: 'Pilot promoted: v' + r.active + ' is active for everyone.' })); refreshLayers(); } catch (e) { fail(e); }
  }
  async function diff(a, b) {
    try {
      var d = await api('GET', '/api/admin/packs/' + layer + '/diff?from=' + a + '&to=' + b);
      show([h('div', { text: 'v' + a + ' → v' + b }),
        h('div', { text: 'Added: ' + (d.added.join(', ') || 'none') }), h('div', { text: 'Removed: ' + (d.removed.join(', ') || 'none') }),
        h('ul', {}, d.changed.map(function (c) { return h('li', { text: c.rule_id + ': ' + c.fields.join(', ') }); })),
        Object.keys(d.thresholds).length ? h('div', { text: 'Thresholds: ' + Object.keys(d.thresholds).map(function (k) { return k + ' ' + d.thresholds[k].from + ' → ' + d.thresholds[k].to; }).join('; ') }) : null]);
    } catch (e) { fail(e); }
  }

  // ---------------------------------------------------------------- evidence / defects / audit
  async function evidence() {
    var box = clear($('evList'));
    try {
      var list = await api('GET', '/api/admin/evidence?status=pending_approval');
      if (!list.length) return box.appendChild(h('p', { class: 'muted', text: 'Nothing waiting.' }));
      box.appendChild(h('table', {}, [h('tr', {}, ['ID', 'Rules', 'Result', 'Object', 'By', 'Rationale', 'Steps', ''].map(function (t) { return h('th', { text: t }); }))].concat(list.map(function (e) {
        return h('tr', {}, [h('td', { text: e.id }), h('td', { text: (e.rule_ids || []).join(', ') }), h('td', { text: e.result }), h('td', { text: (e.objectName || '') + ' (' + (e.env || '') + ')' }),
          h('td', { text: e.submitted_by }), h('td', { text: e.rationale }), h('td', { text: String((e.steps || []).length) }),
          h('td', {}, [h('button', { text: 'Approve', onclick: function () { decide(e.id, 'approved'); } }), h('button', { text: 'Reject', onclick: function () { decide(e.id, 'rejected'); } })])]);
      }))));
    } catch (e) { box.appendChild(h('p', { class: 'err', text: e.message })); }
  }
  async function decide(id, d) {
    var note = prompt('Note for the record (optional)') || '';
    try { await api('POST', '/api/admin/evidence/' + id + '/decision', { decision: d, note: note }); evidence(); } catch (e) { alert(e.message); }
  }
  async function defects() {
    var box = clear($('dfList'));
    try {
      var list = await api('GET', '/api/admin/defects');
      if (!list.length) return box.appendChild(h('p', { class: 'muted', text: 'No defects.' }));
      box.appendChild(h('table', {}, [h('tr', {}, ['ID', 'Target', 'Status', 'Key', 'Title', 'Rule', 'By'].map(function (t) { return h('th', { text: t }); }))].concat(list.reverse().map(function (d) {
        return h('tr', {}, [h('td', { text: d.id }), h('td', { text: d.target }), h('td', { text: d.status }), h('td', { text: d.key || '' }), h('td', { text: d.title }), h('td', { text: d.rule_id || '' }), h('td', { text: d.raised_by })]);
      }))));
    } catch (e) { box.appendChild(h('p', { class: 'err', text: e.message })); }
  }
  async function csv(target) {
    try {
      var r = await fetch('/api/admin/defects.csv?target=' + target, { headers: { Authorization: 'Bearer ' + key } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var blob = await r.blob();
      var a = h('a', { href: URL.createObjectURL(blob), download: 'cpq360-defects-' + target + '.csv' });
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { alert(e.message); }
  }
  async function audit() {
    var box = clear($('auditList'));
    try {
      var list = await api('GET', '/api/admin/audit?n=300');
      box.appendChild(h('table', {}, [h('tr', {}, ['When', 'User', 'Action', 'Target', 'Detail'].map(function (t) { return h('th', { text: t }); }))].concat(list.reverse().map(function (a) {
        return h('tr', {}, [h('td', { text: String(a.at).replace('T', ' ').slice(0, 19) }), h('td', { text: a.user }), h('td', { text: a.action }), h('td', { text: a.target }), h('td', {}, [h('code', { text: a.detail ? JSON.stringify(a.detail).slice(0, 300) : '' })])]);
      }))));
    } catch (e) { box.appendChild(h('p', { class: 'err', text: e.message })); }
  }

  // ---------------------------------------------------------------- wiring
  $('nav').addEventListener('click', function (e) {
    var v = e.target.getAttribute('data-v'); if (!v) return;
    Array.prototype.forEach.call($('nav').children, function (b) { b.classList.toggle('on', b === e.target); });
    ['packs', 'evidence', 'defects', 'audit'].forEach(function (x) { $('v-' + x).hidden = x !== v; });
    if (v === 'evidence') evidence(); if (v === 'defects') defects(); if (v === 'audit') audit();
  });
  $('btnKey').addEventListener('click', async function () {
    key = $('key').value.trim(); sessionStorage.setItem('cpq360-admin-key', key); start();
  });
  $('btnLoadActive').addEventListener('click', loadActive);
  $('btnLoadDraft').addEventListener('click', loadDraft);
  $('btnValidate').addEventListener('click', validate);
  $('btnDry').addEventListener('click', dryRun);
  $('btnApprove').addEventListener('click', approve);
  $('fmt').addEventListener('change', loadActive);
  $('csvJira').addEventListener('click', function (e) { e.preventDefault(); csv('jira'); });
  $('csvAdo').addEventListener('click', function (e) { e.preventDefault(); csv('ado'); });

  async function start() {
    if (!key) { $('who').textContent = 'Sign in with an admin or approver API key.'; return; }
    try {
      var s = await api('GET', '/api/admin/settings');
      $('who').textContent = 'Signed in';
      await refreshLayers(); await loadActive();
      void s;
    } catch (e) { $('who').textContent = e.message; }
  }
  start();
})();

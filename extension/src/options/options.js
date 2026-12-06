/* global CPQ360Dom, CPQ360Settings */
(function () {
  'use strict';
  var h = CPQ360Dom.h, clear = CPQ360Dom.clear, sw = CPQ360Dom.sw;
  var $ = function (id) { return document.getElementById(id); };
  var TYPES = ['DEV', 'TEST', 'UAT', 'PROD'];
  var settings;

  function msg(el, text, ok) { clear(el).appendChild(h('div', { class: ok ? 'ok' : 'err', text: text })); }

  async function init() {
    settings = await CPQ360Settings.load();
    $('ver').textContent = 'Version ' + chrome.runtime.getManifest().version;
    $('serverUrl').value = settings.serverUrl;
    $('rememberKey').checked = !!settings.rememberKey;
    $('telemetry').checked = !!settings.telemetry;
    $('role').value = settings.role || 'developer';
    var key = await CPQ360Settings.getApiKey();
    $('apiKey').value = key ? key : '';
    if (settings.managed.length) $('managedNote').hidden = false;
    settings.locked.forEach(function (k) {
      if (k === 'serverUrl') $('serverUrl').disabled = true;
      if (k === 'telemetry') $('telemetry').disabled = true;
      if (k === 'environments') { $('btnAddEnv').disabled = true; $('btnSaveEnv').disabled = true; }
      if (k === 'allowOffline') { /* shown below */ }
    });
    if (settings.allowOffline === false) { $('offlineFile').disabled = true; msg($('offOut'), 'Offline mode is turned off by your organisation.', false); }
    drawEnvs(settings.environments || []);
    await showRules();
    document.body.setAttribute('data-ready', 'true');
  }

  // ---------------------------------------------------------------- server
  async function requestHostPermission(url) {
    try {
      var u = new URL(url);
      var pattern = u.protocol + '//' + u.hostname + '/*';
      var has = await chrome.permissions.contains({ origins: [pattern] });
      if (has) return true;
      return await chrome.permissions.request({ origins: [pattern] });
    } catch (e) { return false; }
  }

  $('btnSave').addEventListener('click', async function () {
    var out = $('connOut');
    var url = CPQ360Settings.normaliseUrl($('serverUrl').value);
    if (url && !/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) return msg(out, 'Use an https:// address (http is allowed only for localhost).', false);
    if (url && !(await requestHostPermission(url))) return msg(out, 'Permission to reach ' + url + ' was not granted.', false);
    await CPQ360Settings.save({ serverUrl: url, role: $('role').value, telemetry: $('telemetry').checked });
    await CPQ360Settings.setApiKey($('apiKey').value.trim(), $('rememberKey').checked);
    if (!url) { await sw({ type: 'refreshConfig' }); msg(out, 'Saved. Not connected: the bundled starter rules are used.', true); showRules(); return; }
    await test();
    await sw({ type: 'refreshConfig' }).catch(function () { });
    showRules();
  });

  async function test() {
    var out = $('connOut');
    clear(out).appendChild(h('div', { text: 'Connecting…' }));
    try {
      var r = await sw({ type: 'testConnection' });
      var v = r.version || {};
      if (!r.compat.ok) return msg(out, r.compat.message, false);
      msg(out, 'Connected to ' + (v.product || 'CPQ 360') + ' ' + (v.version || '') + ' as ' + (v.user ? v.user.name + ' (' + v.user.role + ')' : 'unknown user') + '.', true);
    } catch (e) { msg(out, e.message, false); }
  }
  $('btnTest').addEventListener('click', test);
  $('btnSignOut').addEventListener('click', async function () {
    await sw({ type: 'signOut' });
    $('apiKey').value = '';
    msg($('connOut'), 'Signed out. Cached rules and data were cleared.', true);
    showRules();
  });
  $('role').addEventListener('change', function () { CPQ360Settings.save({ role: $('role').value }); });
  $('telemetry').addEventListener('change', function () { CPQ360Settings.save({ telemetry: $('telemetry').checked }); });

  // ---------------------------------------------------------------- environments
  function drawEnvs(list) {
    var tb = clear($('envTable').querySelector('tbody'));
    var locked = settings.locked.indexOf('environments') >= 0;
    list.forEach(function (e) { tb.appendChild(envRow(e, locked)); });
    if (!list.length) tb.appendChild(envRow({ host: '', label: '', type: 'DEV' }, locked));
  }
  function envRow(e, locked) {
    return h('tr', {}, [
      h('td', {}, [h('input', { type: 'text', class: 'eh', value: e.host || '', placeholder: 'acme-test.bigmachines.com', disabled: locked })]),
      h('td', {}, [h('input', { type: 'text', class: 'el', value: e.label || '', placeholder: 'Acme TEST', disabled: locked })]),
      h('td', {}, [h('select', { class: 'et', disabled: locked }, TYPES.map(function (t) { var o = h('option', { value: t, text: t }); if (t === String(e.type || '').toUpperCase()) o.selected = true; return o; }))]),
      h('td', {}, [h('button', { class: 'x', title: 'Remove', 'aria-label': 'Remove site', text: '✕', disabled: locked, onclick: function (ev) { ev.target.closest('tr').remove(); } })])
    ]);
  }
  $('btnAddEnv').addEventListener('click', function () { $('envTable').querySelector('tbody').appendChild(envRow({ type: 'DEV' }, false)); });
  $('btnSaveEnv').addEventListener('click', async function () {
    var rows = Array.prototype.slice.call($('envTable').querySelectorAll('tbody tr'));
    var list = [], bad = [];
    rows.forEach(function (r) {
      var host = r.querySelector('.eh').value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (!host) return;
      if (!/^[a-z0-9*.-]+$/.test(host)) { bad.push(host); return; }
      list.push({ host: host, label: r.querySelector('.el').value.trim() || host, type: r.querySelector('.et').value });
    });
    if (bad.length) return msg($('envOut'), 'Not a valid host: ' + bad.join(', '), false);
    settings = await CPQ360Settings.save({ environments: list });
    msg($('envOut'), 'Saved ' + list.length + ' site' + (list.length === 1 ? '' : 's') + '. Reload open CPQ tabs to update their banner.', true);
  });

  // ---------------------------------------------------------------- offline
  $('offlineFile').addEventListener('change', async function (e) {
    var f = e.target.files[0];
    var out = $('offOut');
    if (!f) return;
    if (f.size > 200 * 1024 * 1024) return msg(out, 'The file is larger than 200 MB.', false);
    clear(out).appendChild(h('div', { text: 'Reading ' + f.name + '…' }));
    try {
      var data = JSON.parse(await f.text());
      var r = await sw({ type: 'loadOffline', data: data, fileName: f.name });
      msg(out, 'Loaded ' + r.findings + ' findings, ' + r.guidelines + ' guideline results, ' + r.assets + ' assets, ' + r.dependencies + ' dependencies and ' + r.packs + ' rule packs' + (r.run && r.run.date ? ' (run ' + String(r.run.date).slice(0, 10) + ')' : '') + '.', true);
      showRules();
    } catch (err) { msg(out, err instanceof SyntaxError ? 'The file is not valid JSON.' : err.message, false); }
    e.target.value = '';
  });
  $('btnClearOffline').addEventListener('click', async function () {
    await sw({ type: 'clearOffline' });
    msg($('offOut'), 'Offline data removed.', true);
    showRules();
  });

  // ---------------------------------------------------------------- rules
  async function showRules() {
    var out = clear($('rulesOut'));
    try {
      var c = await sw({ type: 'getConfig', url: '' });
      var builtIn = /^catalogue-/.test(c.effective.versions.baseline || '');
      var rows = [h('dt', { text: 'Source' }), h('dd', { text: c.source === 'server' ? 'CPQ 360 server' : c.source === 'offline' ? 'Offline export' : builtIn ? 'Built-in guidelines (works without a server)' : 'Bundled starter rules (not connected)' })];
      Object.keys(c.effective.versions).forEach(function (k) { rows.push(h('dt', { text: k + ' pack' }), h('dd', { text: c.effective.versions[k] })); });
      rows.push(h('dt', { text: 'Active rules' }), h('dd', { text: String(c.effective.rules.filter(function (r) { return r.status === 'active'; }).length) }));
      rows.push(h('dt', { text: 'Refreshed' }), h('dd', { text: new Date(c.fetchedAt).toLocaleString() }));
      out.appendChild(h('dl', {}, rows));
      (c.validation || []).filter(function (v) { return !v.ok; }).forEach(function (v) {
        out.appendChild(h('div', { class: 'err', text: v.layer + ' pack ' + v.version + ' is invalid and not applied: ' + v.errors.slice(0, 3).map(function (e) { return e.path + ' ' + e.msg; }).join('; ') }));
      });
      if (c.error) out.appendChild(h('div', { class: 'err', text: c.error }));
    } catch (e) { out.appendChild(h('div', { class: 'err', text: e.message })); }
  }
  $('btnRefresh').addEventListener('click', async function () { await sw({ type: 'refreshConfig' }).catch(function () { }); showRules(); });

  init();
})();

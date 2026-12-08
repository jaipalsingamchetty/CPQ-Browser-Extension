/*
 * CPQ 360 Assist - service worker.
 *
 * Owns: settings, rule-pack and selector-pack distribution (ETag, every 15 min),
 * every call to the CPQ 360 server, per-tab state, the scenario recorder store,
 * screenshots and the offline export. Holds no long-lived memory state: all state
 * is in chrome.storage so the worker can be stopped at any time (MV3).
 */
/* global importScripts, CPQ360Settings, CPQ360Rules */
importScripts('../engine/bml.js', '../engine/rules.js', '../lib/settings.js');

var EXT_VERSION = chrome.runtime.getManifest().version;
var API_PREFIX = '/api/ext';
var REFRESH_MINUTES = 15;
var REQUEST_TIMEOUT_MS = 15000;
var MAX_STEPS = 500;

// ------------------------------------------------------------------ lifecycle
chrome.runtime.onInstalled.addListener(function (details) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(function () {});
  chrome.alarms.create('cfg-refresh', { periodInMinutes: REFRESH_MINUTES });
  refreshConfig(true);
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(function () {
  chrome.alarms.create('cfg-refresh', { periodInMinutes: REFRESH_MINUTES });
  refreshConfig(false);
});
chrome.alarms.onAlarm.addListener(function (a) { if (a.name === 'cfg-refresh') refreshConfig(false); });
chrome.storage.onChanged.addListener(function (changes, area) {
  if (area === 'managed' || (area === 'local' && (changes.serverUrl || changes.environments || changes.offlineExport))) {
    refreshConfig(true);
  }
});
chrome.tabs.onRemoved.addListener(function (tabId) {
  chrome.storage.session.remove(['tab:' + tabId, 'rec:' + tabId]);
});

// ------------------------------------------------------------------ server API
async function api(path, opts) {
  opts = opts || {};
  var s = await CPQ360Settings.load();
  if (!s.serverUrl) throw apiError('not_configured', 'No CPQ 360 server is configured. Open Settings to connect.');
  var key = await CPQ360Settings.getApiKey();
  if (!key) throw apiError('signed_out', 'Sign in: add your CPQ 360 API key in Settings.');
  var headers = Object.assign({
    'Authorization': 'Bearer ' + key,
    'Accept': 'application/json',
    'X-CPQ360-Extension': EXT_VERSION
  }, opts.headers || {});
  var body = opts.body;
  if (body !== undefined && typeof body !== 'string') { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, opts.timeout || REQUEST_TIMEOUT_MS);
  var res;
  try {
    res = await fetch(s.serverUrl + path, { method: opts.method || 'GET', headers: headers, body: body, signal: ctrl.signal, credentials: 'omit', cache: 'no-store' });
  } catch (e) {
    throw apiError('network', e.name === 'AbortError' ? 'CPQ 360 did not answer within ' + Math.round((opts.timeout || REQUEST_TIMEOUT_MS) / 1000) + ' s.' : 'Cannot reach CPQ 360 at ' + s.serverUrl + '. Check the URL and your network.');
  } finally { clearTimeout(timer); }
  if (res.status === 304) return { status: 304, data: null, headers: res.headers };
  var text = await res.text();
  var data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    var msg = (data && (data.error || data.message)) || ('HTTP ' + res.status);
    var code = res.status === 401 ? 'signed_out' : res.status === 403 ? 'forbidden' : res.status === 404 ? 'not_found' : res.status === 409 ? 'conflict' : 'server';
    if (res.status === 401) msg = 'Your API key was rejected. Sign in again in Settings.';
    if (res.status === 403) msg = 'Your CPQ 360 role does not allow this action. ' + (data && data.error ? data.error : '');
    throw apiError(code, msg, data);
  }
  return { status: res.status, data: data, headers: res.headers };
}
function apiError(code, message, data) { var e = new Error(message); e.code = code; e.data = data; return e; }

// ------------------------------------------------------------------ config
async function bundled(name) {
  var r = await fetch(chrome.runtime.getURL('config/' + name));
  return r.json();
}

/** Build the effective configuration: server > offline export > bundled starter packs. */
async function refreshConfig(force) {
  var s = await CPQ360Settings.load();
  var cache = (await chrome.storage.local.get('cfgCache')).cfgCache || null;
  var cfg = null;
  if (s.serverUrl) {
    try {
      var headers = {};
      if (!force && cache && cache.source === 'server' && cache.etag && cache.serverUrl === s.serverUrl) headers['If-None-Match'] = cache.etag;
      var ver = await api(API_PREFIX + '/version');
      var compat = checkCompat(ver.data);
      var res = await api(API_PREFIX + '/config', { headers: headers });
      if (res.status === 304 && cache) {
        cfg = Object.assign({}, cache, { fetchedAt: Date.now(), error: null, compat: compat, user: ver.data.user || cache.user });
      } else {
        var d = res.data || {};
        cfg = {
          source: 'server', serverUrl: s.serverUrl, etag: res.headers.get('ETag') || d.etag || null,
          packs: d.packs || [], selectors: d.selectors || await bundled('starter-selectors.json'),
          panels: d.panels || null, policy: d.policy || {}, environments: d.environments || [],
          user: ver.data.user || null, server: { version: ver.data.version, api: ver.data.api }, compat: compat,
          fetchedAt: Date.now(), error: null
        };
      }
    } catch (e) {
      if (cache && cache.source === 'server' && cache.serverUrl === s.serverUrl) {
        cfg = Object.assign({}, cache, { error: e.message, errorCode: e.code });
      } else {
        cfg = await offlineOrStarter(s);
        cfg.error = e.message; cfg.errorCode = e.code;
      }
    }
  } else {
    cfg = await offlineOrStarter(s);
  }
  var validation = validateAll(cfg.packs);
  cfg.validation = validation;
  await chrome.storage.local.set({ cfgCache: cfg });
  broadcast({ type: 'configChanged' });
  broadcastTabs({ type: 'configChanged' });
  return cfg;
}

async function offlineOrStarter(s) {
  var off = (await chrome.storage.local.get('offlineExport')).offlineExport;
  var selectors = await bundled('starter-selectors.json');
  if (off && s.allowOffline !== false) {
    return {
      source: 'offline', packs: off.packs && off.packs.length ? off.packs : [await builtInBaseline()],
      selectors: off.selectors || selectors, panels: null, policy: {}, environments: [], user: null,
      server: null, fetchedAt: Date.now(), offlineMeta: { run: off.run || null, loadedAt: off.loadedAt, fileName: off.fileName }
    };
  }
  return { source: 'starter', packs: [await builtInBaseline()], selectors: selectors, panels: null, policy: {}, environments: [], user: null, server: null, fetchedAt: Date.now() };
}

/** The guideline catalogue built into this package (tools/build.py --catalogue), else the illustrative starter pack. */
async function builtInBaseline() {
  try { return await bundled('catalogue-baseline.json'); }
  catch (e) { return bundled('starter-baseline.json'); }
}

function checkCompat(v) {
  if (!v || !v.api) return { ok: false, message: 'Server did not report an extension API version.' };
  if (String(v.api).split('/')[1] !== '1') return { ok: false, message: 'Server API ' + v.api + ' is not supported by this extension (needs ext/1). Update the extension.' };
  if (v.minExtension && cmpVer(EXT_VERSION, v.minExtension) < 0) return { ok: false, message: 'CPQ 360 needs extension ' + v.minExtension + ' or later. You have ' + EXT_VERSION + '.' };
  return { ok: true, message: null };
}
function cmpVer(a, b) {
  var x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (var i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); }
  return 0;
}

function validateAll(packs) {
  var out = [], known = [];
  (packs || []).slice().sort(function (a, b) { return ['baseline', 'customer', 'project'].indexOf(a.layer) - ['baseline', 'customer', 'project'].indexOf(b.layer); })
    .forEach(function (p) {
      var v = CPQ360Rules.validatePack(p, { knownThresholds: known });
      out.push({ layer: p.layer, version: p.version, ok: v.ok, errors: v.errors.slice(0, 20), warnings: v.warnings.slice(0, 20) });
      known = known.concat(Object.keys(p.thresholds || {}));
    });
  return out;
}

async function getConfig(url) {
  var cfg = (await chrome.storage.local.get('cfgCache')).cfgCache;
  if (!cfg) cfg = await refreshConfig(true);
  var s = await CPQ360Settings.load();
  // Invalid packs are never applied: an invalid layer is dropped and reported.
  var valid = (cfg.packs || []).filter(function (p) {
    var v = (cfg.validation || []).find(function (x) { return x.layer === p.layer && String(x.version) === String(p.version); });
    return !v || v.ok;
  });
  var effective = CPQ360Rules.mergePacks(valid, {});
  var envs = (s.environments || []).concat(cfg.environments || []);
  var role = (cfg.user && cfg.user.role) || s.role || 'developer';
  return {
    source: cfg.source, fetchedAt: cfg.fetchedAt, error: cfg.error || null, errorCode: cfg.errorCode || null,
    compat: cfg.compat || null, server: cfg.server || null, user: cfg.user || null, role: role,
    effective: effective, selectors: cfg.selectors, panels: cfg.panels, policy: cfg.policy || {},
    validation: cfg.validation || [], offlineMeta: cfg.offlineMeta || null,
    env: url ? CPQ360Settings.envFor(url, envs) : null,
    settings: { serverUrl: s.serverUrl, recordOnProd: s.recordOnProd || !!(cfg.policy && cfg.policy.recordOnProd), freshnessDays: (cfg.policy && cfg.policy.freshnessDays) || s.freshnessDays, lang: s.lang, telemetry: s.telemetry, allowOffline: s.allowOffline }
  };
}

// ------------------------------------------------------------------ context data
async function contextData(q) {
  var cfg = (await chrome.storage.local.get('cfgCache')).cfgCache || {};
  if (cfg.source === 'server') {
    var qs = new URLSearchParams({ host: q.host || '', objectType: q.objectType || '', objectName: q.objectName || '', pageType: q.pageType || '' }).toString();
    var cacheKey = 'ctx:' + qs;
    try {
      var r = await api(API_PREFIX + '/context?' + qs);
      var entry = {}; entry[cacheKey] = { at: Date.now(), data: r.data };
      chrome.storage.session.set(entry);
      return Object.assign({ origin: 'server' }, r.data);
    } catch (e) {
      var c = (await chrome.storage.session.get(cacheKey))[cacheKey];
      if (c) return Object.assign({ origin: 'cache', warning: e.message }, c.data);
      throw e;
    }
  }
  var off = (await chrome.storage.local.get('offlineExport')).offlineExport;
  if (off) return Object.assign({ origin: 'offline' }, offlineLookup(off, q));
  return { origin: 'none', object: { type: q.objectType, name: q.objectName, found: false }, findings: [], guidelines: [], dependents: [], dependencies: [], performance: null, gate: null, run: null };
}

function norm(x) { return String(x || '').trim().toLowerCase(); }

/** Look up one object in a normalised CPQ 360 export (see docs/export-format.md). */
function offlineLookup(off, q) {
  var name = norm(q.objectName);
  function same(o) {
    if (!o) return false;
    var n = norm(o.name || o.object_name || o.objectName || o.variableName || o.id);
    var t = norm(o.type || o.object_type || o.objectType);
    return n && n === name && (!q.objectType || !t || t === norm(q.objectType));
  }
  function objOf(x) { return x.object || { type: x.object_type || x.objectType, name: x.object_name || x.objectName || x.asset || x.asset_name }; }
  var findings = (off.findings || []).filter(function (f) { return same(objOf(f)); });
  var guidelines = (off.guidelines || []).filter(function (g) { return same(objOf(g)); });
  var deps = off.dependencies || [];
  var dependents = deps.filter(function (d) { return norm(d.to || d.target) === name; }).map(function (d) { return { name: d.from || d.source, type: d.from_type || d.source_type || null, relation: d.relation || d.type || 'uses' }; });
  var dependencies = deps.filter(function (d) { return norm(d.from || d.source) === name; }).map(function (d) { return { name: d.to || d.target, type: d.to_type || d.target_type || null, relation: d.relation || d.type || 'uses' }; });
  var perf = (off.performance || []).find(function (p) { return same(objOf(p)) || norm(p.object_name || p.name) === name; }) || null;
  var asset = (off.assets || []).find(same) || null;
  return {
    run: off.run || null,
    object: { type: q.objectType, name: q.objectName, found: !!(asset || findings.length || guidelines.length || perf) },
    findings: findings, guidelines: guidelines, dependents: dependents, dependencies: dependencies,
    performance: perf, metadata: asset && asset.metadata ? asset.metadata : null, gate: off.gate || null
  };
}

// ------------------------------------------------------------------ per-tab state
// Session storage writes are read-modify-write: run them one at a time so
// near-simultaneous messages (context + lint, fast recorder steps) never lose data.
var writeQueue = Promise.resolve();
function serial(fn) {
  var run = writeQueue.then(fn, fn);
  writeQueue = run.catch(function () {});
  return run;
}

function setTab(tabId, patch) { return serial(function () { return setTabNow(tabId, patch); }); }
async function setTabNow(tabId, patch) {
  var k = 'tab:' + tabId;
  var cur = (await chrome.storage.session.get(k))[k] || {};
  var next = Object.assign(cur, patch, { updatedAt: Date.now() });
  var o = {}; o[k] = next;
  await chrome.storage.session.set(o);
  broadcast({ type: 'tabStateChanged', tabId: tabId });
  return next;
}
async function getTab(tabId) { var k = 'tab:' + tabId; return (await chrome.storage.session.get(k))[k] || null; }

async function recorder(tabId) { var k = 'rec:' + tabId; return (await chrome.storage.session.get(k))[k] || { recording: false, steps: [], snapshots: [], startedAt: null }; }
async function saveRecorder(tabId, rec) {
  var o = {}; o['rec:' + tabId] = rec;
  await chrome.storage.session.set(o);
  broadcast({ type: 'recorderChanged', tabId: tabId, recording: rec.recording, count: rec.steps.length });
  chrome.tabs.sendMessage(tabId, { type: 'recorder:state', recording: rec.recording, count: rec.steps.length }).catch(function () {});
}

function broadcast(msg) { chrome.runtime.sendMessage(msg).catch(function () {}); }

/** Content scripts do not receive runtime messages: tell every CPQ tab directly. */
async function broadcastTabs(msg) {
  try {
    var patterns = [];
    chrome.runtime.getManifest().content_scripts.forEach(function (cs) { patterns = patterns.concat(cs.matches); });
    var tabs = await chrome.tabs.query({ url: patterns });
    tabs.forEach(function (t) { chrome.tabs.sendMessage(t.id, msg).catch(function () {}); });
  } catch (e) { /* no CPQ tabs open */ }
}

async function screenshot(windowId) {
  try { return await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 70 }); }
  catch (e) { throw apiError('screenshot', 'Screenshot not available on this page (' + e.message + '). Click the extension icon on the page first.'); }
}

async function activeTab() {
  var tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs[0] || null;
}

// ------------------------------------------------------------------ messages
function serialised(fn) { return function (m, sender) { return serial(function () { return fn(m, sender); }); }; }

var handlers = {
  getConfig: function (m, sender) { return getConfig(m.url || (sender.tab && sender.tab.url)); },
  refreshConfig: function () { return refreshConfig(true).then(function (c) { return { source: c.source, error: c.error || null, validation: c.validation }; }); },
  testConnection: async function () {
    var v = await api(API_PREFIX + '/version');
    return { version: v.data, compat: checkCompat(v.data) };
  },
  pageContext: function (m, sender) {
    if (!sender.tab) return null;
    return setTab(sender.tab.id, { context: m.context, url: sender.tab.url, title: sender.tab.title });
  },
  lintResult: function (m, sender) {
    if (!sender.tab) return null;
    return setTab(sender.tab.id, { lint: m.lint, pageResults: m.pageResults || null });
  },
  getTabState: async function (m) {
    var tab = m.tabId ? await chrome.tabs.get(m.tabId) : await activeTab();
    if (!tab) return { tab: null };
    var st = await getTab(tab.id);
    var rec = await recorder(tab.id);
    return { tab: { id: tab.id, url: tab.url, title: tab.title, windowId: tab.windowId }, state: st, recorder: rec };
  },
  contextData: function (m) { return contextData(m.query || {}); },
  serverLint: async function (m) {
    var r = await api(API_PREFIX + '/lint', { method: 'POST', body: m.payload, timeout: 20000 });
    return r.data;
  },
  forwardToTab: async function (m) {
    return chrome.tabs.sendMessage(m.tabId, m.message);
  },
  'recorder:start': serialised(async function (m) {
    var tab = await chrome.tabs.get(m.tabId);
    var cfg = await getConfig(tab.url);
    if (!CPQ360Settings.recordingAllowed(cfg.env, cfg.settings)) {
      throw apiError('forbidden', cfg.env.type === 'PROD' ? 'Recording is off on PROD by policy.' : 'Recording is off on unregistered sites. Register this site as DEV, TEST or UAT in Settings.');
    }
    var rec = { recording: true, steps: [], snapshots: [], startedAt: new Date().toISOString(), env: cfg.env, url: tab.url };
    await saveRecorder(m.tabId, rec);
    return rec;
  }),
  'recorder:stop': serialised(async function (m) { var rec = await recorder(m.tabId); rec.recording = false; rec.stoppedAt = new Date().toISOString(); await saveRecorder(m.tabId, rec); return rec; }),
  'recorder:clear': serialised(async function (m) { var rec = { recording: false, steps: [], snapshots: [], startedAt: null }; await saveRecorder(m.tabId, rec); return rec; }),
  'recorder:removeStep': serialised(async function (m) { var rec = await recorder(m.tabId); rec.steps.splice(m.index, 1); await saveRecorder(m.tabId, rec); return rec; }),
  'recorder:step': serialised(async function (m, sender) {
    if (!sender.tab) return null;
    var rec = await recorder(sender.tab.id);
    if (!rec.recording) return { ignored: true };
    if (rec.steps.length >= MAX_STEPS) { rec.recording = false; await saveRecorder(sender.tab.id, rec); return { stopped: 'limit' }; }
    rec.steps.push(m.step);
    await saveRecorder(sender.tab.id, rec);
    return { count: rec.steps.length };
  }),
  'recorder:snapshot': serialised(async function (m) {
    var snap = await chrome.tabs.sendMessage(m.tabId, { type: 'snapshotQuote' });
    var rec = await recorder(m.tabId);
    rec.snapshots.push(snap);
    await saveRecorder(m.tabId, rec);
    return snap;
  }),
  'recorder:get': function (m) { return recorder(m.tabId); },
  'recorder:getSelf': function (m, sender) { return sender.tab ? recorder(sender.tab.id) : null; },
  'recorder:stopSelf': serialised(async function (m, sender) {
    if (!sender.tab) return null;
    var rec = await recorder(sender.tab.id); rec.recording = false; rec.stoppedAt = new Date().toISOString();
    await saveRecorder(sender.tab.id, rec); return rec;
  }),
  screenshot: function (m) { return screenshot(m.windowId); },
  submitEvidence: async function (m) {
    var p = Object.assign({}, m.payload);
    if (m.withScreenshot && m.windowId) p.screenshot = await screenshot(m.windowId);
    var r = await api(API_PREFIX + '/evidence', { method: 'POST', body: p, timeout: 30000 });
    return r.data;
  },
  raiseDefect: async function (m) {
    var p = Object.assign({}, m.payload);
    if (m.withScreenshot && m.windowId) p.screenshot = await screenshot(m.windowId);
    var r = await api(API_PREFIX + '/defects', { method: 'POST', body: p, timeout: 30000 });
    return r.data;
  },
  telemetry: async function (m) {
    var s = await CPQ360Settings.load();
    if (!s.telemetry || !s.serverUrl) return { skipped: true };
    try { await api(API_PREFIX + '/telemetry', { method: 'POST', body: { events: [m.event] }, timeout: 5000 }); } catch (e) { /* never surface */ }
    return { ok: true };
  },
  loadOffline: async function (m) {
    var data = m.data;
    if (!data || typeof data !== 'object') throw apiError('invalid', 'The file is not a CPQ 360 JSON export.');
    var norm = normaliseExport(data);
    if (!norm.findings.length && !norm.guidelines.length && !norm.assets.length && !norm.packs.length) throw apiError('invalid', 'No findings, guideline results, assets or rule packs were found in this file.');
    norm.loadedAt = new Date().toISOString();
    norm.fileName = m.fileName || null;
    await chrome.storage.local.set({ offlineExport: norm });
    await refreshConfig(true);
    return { findings: norm.findings.length, guidelines: norm.guidelines.length, assets: norm.assets.length, dependencies: norm.dependencies.length, packs: norm.packs.length, run: norm.run };
  },
  clearOffline: async function () { await chrome.storage.local.remove('offlineExport'); await refreshConfig(true); return { ok: true }; },
  signOut: async function () { await CPQ360Settings.signOut(); await refreshConfig(true); return { ok: true }; },

  // ---------------------------------------------------------------- developer workbench
  'workbench:open': async function (m, sender) {
    var id = 'wb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    var tabId = (sender.tab && sender.tab.id) || m.tabId || null;
    var entry = {};
    entry['wbs:' + id] = { text: typeof m.text === 'string' ? m.text : null, context: m.context || null, tabId: tabId, at: Date.now(), name: m.name || null };
    await chrome.storage.session.set(entry);
    var url = chrome.runtime.getURL('src/workbench/workbench.html') + '?s=' + id + (tabId ? '&tab=' + tabId : '') + (m.view ? '&view=' + encodeURIComponent(m.view) : '');
    var opener = sender.tab ? { openerTabId: sender.tab.id, index: sender.tab.index + 1, windowId: sender.tab.windowId } : {};
    var t = await chrome.tabs.create(Object.assign({ url: url }, opener));
    return { tabId: t.id };
  },
  'workbench:session': async function (m) {
    var k = 'wbs:' + m.id;
    return (await chrome.storage.session.get(k))[k] || null;
  },
  'cpq:tabs': async function () {
    var patterns = [];
    chrome.runtime.getManifest().content_scripts.forEach(function (cs) { patterns = patterns.concat(cs.matches); });
    var tabs = await chrome.tabs.query({ url: patterns });
    var s = await CPQ360Settings.load();
    var cfg = (await chrome.storage.local.get('cfgCache')).cfgCache || {};
    var envs = (s.environments || []).concat(cfg.environments || []);
    var out = [];
    for (var i = 0; i < tabs.length; i++) {
      var st = await getTab(tabs[i].id);
      out.push({ id: tabs[i].id, title: tabs[i].title, url: tabs[i].url, env: CPQ360Settings.envFor(tabs[i].url, envs), context: st && st.context || null });
    }
    return out;
  },
  'cpq:fetch': async function (m) {
    if (!m.tabId) throw apiError('no_tab', 'Pick an open Oracle CPQ tab to run this against.');
    var tab = await chrome.tabs.get(m.tabId);
    var host = '';
    try { host = new URL(tab.url).hostname; } catch (e) { }
    var req = Object.assign({}, m.req);
    var cred = host ? (await chrome.storage.session.get('cpqCred:' + host))['cpqCred:' + host] : null;
    if (cred && cred.mode === 'basic' && cred.user) req.headers = { Authorization: 'Basic ' + btoa(unescape(encodeURIComponent(cred.user + ':' + (cred.pass || '')))) };
    else if (cred && cred.mode === 'bearer' && cred.token) req.headers = { Authorization: 'Bearer ' + cred.token.trim() };
    else delete req.headers;
    var r = await chrome.tabs.sendMessage(m.tabId, { type: 'cpq:fetch', req: req });
    if (!r) throw apiError('no_tab', 'The CPQ tab did not answer. Reload it and retry.');
    return r;
  },
  // Per-site workbench connection. Non-secret settings in local storage; credentials in session
  // storage only (cleared when the browser closes, never written to disk by the extension).
  'cpq:conn:get': async function (m) {
    var k = 'cpqConn:' + m.host, c = 'cpqCred:' + m.host;
    var conn = (await chrome.storage.local.get(k))[k] || {};
    var cred = (await chrome.storage.session.get(c))[c] || null;
    return { conn: conn, auth: cred ? { mode: cred.mode, user: cred.user || null, hasSecret: !!(cred.pass || cred.token) } : { mode: 'session' } };
  },
  'cpq:conn:set': async function (m) {
    if (!m.host) throw apiError('invalid', 'No CPQ site selected.');
    var o = {};
    if (m.conn) {
      var allowed = ['apiVersion', 'processVarName', 'mainDocVarName', 'lineDocVarName', 'quoteNumberField', 'stage'];
      var clean = {};
      allowed.forEach(function (f) { if (m.conn[f] !== undefined && m.conn[f] !== '') clean[f] = String(m.conn[f]).trim().replace(/[^A-Za-z0-9_]/g, ''); });
      o['cpqConn:' + m.host] = clean;
      await chrome.storage.local.set(o);
    }
    if (m.auth) {
      var c = 'cpqCred:' + m.host;
      if (m.auth.mode === 'session') await chrome.storage.session.remove(c);
      else {
        var prev = (await chrome.storage.session.get(c))[c] || {};
        var next = { mode: m.auth.mode, user: m.auth.user || prev.user || '', pass: m.auth.pass || (m.auth.mode === prev.mode ? prev.pass : '') || '', token: m.auth.token || (m.auth.mode === prev.mode ? prev.token : '') || '' };
        var oo = {}; oo[c] = next;
        await chrome.storage.session.set(oo);
      }
    }
    return { ok: true };
  },
  'site:register': async function (m) {
    var type = String(m.siteType || '').toUpperCase();
    if (['DEV', 'TEST', 'UAT', 'PROD'].indexOf(type) < 0) throw apiError('invalid', 'Type must be DEV, TEST, UAT or PROD.');
    var s = await CPQ360Settings.load();
    if (s.locked.indexOf('environments') >= 0) throw apiError('forbidden', 'Sites are managed by your organisation and cannot be changed here.');
    var list = (s.environments || []).filter(function (e) { return e.host !== m.host; });
    list.push({ host: m.host, label: m.label || (type + ' ' + m.host.split('.')[0]), type: type });
    await CPQ360Settings.save({ environments: list });
    broadcastTabs({ type: 'configChanged' });
    return { ok: true };
  },
  'editor:get': async function (m) { return chrome.tabs.sendMessage(m.tabId, { type: 'editor:get' }); },
  'editor:set': async function (m) { return chrome.tabs.sendMessage(m.tabId, { type: 'editor:set', text: m.text }); }
};

/** Accepts the CPQ 360 JSON export and close variants; see docs/export-format.md. */
function normaliseExport(d) {
  var root = d.assessment || d.export || d;
  function arr(x) { return Array.isArray(x) ? x : []; }
  var run = root.run || root.meta || root.metadata || null;
  if (run) run = { id: run.id || run.run_id || null, date: run.date || run.completed_at || run.created_at || null, project: run.project || run.project_name || null, tenant: run.tenant || null };
  var packs = arr(root.rule_packs || root.packs).filter(function (p) { return p && p.layer; });
  return {
    run: run,
    findings: arr(root.findings),
    guidelines: arr(root.guidelines || root.guideline_results || root.guideline_objects),
    dependencies: arr(root.dependencies || root.dependency_graph && root.dependency_graph.edges),
    performance: arr(root.performance || root.hotspots),
    assets: arr(root.assets || root.inventory),
    gate: root.gate || root.release_gate || null,
    packs: packs,
    selectors: root.selector_pack || null
  };
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  var h = msg && handlers[msg.type];
  if (!h) return false;
  Promise.resolve().then(function () { return h(msg, sender); })
    .then(function (data) { sendResponse({ ok: true, data: data }); })
    .catch(function (e) { sendResponse({ ok: false, error: e.message || String(e), code: e.code || 'error' }); });
  return true;
});

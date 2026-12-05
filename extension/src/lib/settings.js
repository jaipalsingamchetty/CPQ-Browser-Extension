/*
 * Settings: managed policy (chrome.storage.managed) wins over user settings
 * (chrome.storage.local). The API key lives in chrome.storage.session unless the
 * user (and policy) allow "remember on this device".
 * Usable from the service worker (importScripts), the side panel and options page.
 */
(function (root) {
  'use strict';

  var DEFAULTS = {
    serverUrl: '',
    environments: [],
    recordOnProd: false,
    allowOffline: true,
    telemetry: false,
    freshnessDays: 14,
    lockSettings: false,
    role: 'developer',
    lang: 'en',
    rememberKey: false
  };
  var MANAGED_KEYS = ['serverUrl', 'environments', 'recordOnProd', 'allowOffline', 'telemetry', 'freshnessDays', 'lockSettings'];
  var ENV_COLORS = { DEV: '#2563eb', TEST: '#7c3aed', UAT: '#b45309', PROD: '#b91c1c', UNKNOWN: '#475569' };

  function getManaged() {
    return new Promise(function (resolve) {
      try {
        if (!chrome.storage.managed) return resolve({});
        chrome.storage.managed.get(null, function (v) {
          if (chrome.runtime.lastError) return resolve({});
          resolve(v || {});
        });
      } catch (e) { resolve({}); }
    });
  }

  async function load() {
    var managed = await getManaged();
    var local = await chrome.storage.local.get(Object.keys(DEFAULTS));
    var s = Object.assign({}, DEFAULTS, local);
    var locked = [];
    MANAGED_KEYS.forEach(function (k) {
      if (managed[k] !== undefined) { s[k] = managed[k]; locked.push(k); }
    });
    s.managed = locked;
    s.locked = managed.lockSettings ? locked : [];
    s.serverUrl = normaliseUrl(s.serverUrl);
    return s;
  }

  async function save(patch) {
    var s = await load();
    var clean = {};
    Object.keys(patch).forEach(function (k) {
      if (!(k in DEFAULTS)) return;
      if (s.locked.indexOf(k) >= 0) return;
      clean[k] = k === 'serverUrl' ? normaliseUrl(patch[k]) : patch[k];
    });
    await chrome.storage.local.set(clean);
    return load();
  }

  async function getApiKey() {
    var ses = await chrome.storage.session.get('apiKey');
    if (ses.apiKey) return ses.apiKey;
    var loc = await chrome.storage.local.get(['apiKeyRemembered']);
    return loc.apiKeyRemembered || '';
  }

  async function setApiKey(key, remember) {
    await chrome.storage.session.set({ apiKey: key || '' });
    if (remember && key) await chrome.storage.local.set({ apiKeyRemembered: key, rememberKey: true });
    else await chrome.storage.local.remove('apiKeyRemembered').then(function () { return chrome.storage.local.set({ rememberKey: false }); });
  }

  async function signOut() {
    await chrome.storage.session.clear();
    await chrome.storage.local.remove(['apiKeyRemembered', 'cfgCache', 'contextCache']);
  }

  function normaliseUrl(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    return u.replace(/\/+$/, '');
  }

  function hostMatches(pattern, host) {
    pattern = String(pattern || '').toLowerCase().trim();
    host = String(host || '').toLowerCase();
    if (!pattern) return false;
    if (pattern.indexOf('*') >= 0) {
      var re = new RegExp('^' + pattern.split('*').map(function (p) { return p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'); }).join('[^.]*') + '$');
      return re.test(host);
    }
    return pattern === host;
  }

  /** Environment for a page URL. Unknown sites are treated as PROD for safety. */
  function envFor(url, environments) {
    var host = '';
    try { host = new URL(url).hostname; } catch (e) { host = ''; }
    var list = environments || [];
    for (var i = 0; i < list.length; i++) {
      if (hostMatches(list[i].host, host)) {
        var type = String(list[i].type || 'UNKNOWN').toUpperCase();
        return { host: host, label: list[i].label || type, type: type, project: list[i].project || null, known: true, color: ENV_COLORS[type] || ENV_COLORS.UNKNOWN };
      }
    }
    var guess = /(^|[.-])(dev|devl|sandbox|sbx)\d*([.-]|$)/.test(host) ? 'DEV'
      : /(^|[.-])(test|tst|qa|sit)\d*([.-]|$)/.test(host) ? 'TEST'
        : /(^|[.-])(uat|stg|stage|preprod)\d*([.-]|$)/.test(host) ? 'UAT' : 'UNKNOWN';
    return { host: host, label: guess === 'UNKNOWN' ? 'Unregistered site' : guess + ' (guessed)', type: guess, project: null, known: false, color: ENV_COLORS[guess] };
  }

  /** Recording is allowed only on known or guessed non-PROD sites, unless policy allows PROD. */
  function recordingAllowed(env, settings) {
    if (!env) return false;
    if (env.type === 'PROD') return !!settings.recordOnProd;
    if (env.type === 'UNKNOWN') return false;
    return true;
  }

  root.CPQ360Settings = {
    DEFAULTS: DEFAULTS, ENV_COLORS: ENV_COLORS,
    load: load, save: save, getApiKey: getApiKey, setApiKey: setApiKey, signOut: signOut,
    envFor: envFor, hostMatches: hostMatches, recordingAllowed: recordingAllowed, normaliseUrl: normaliseUrl
  };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Settings;
})(typeof globalThis !== 'undefined' ? globalThis : this);

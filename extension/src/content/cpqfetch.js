/*
 * CPQ REST proxy (developer workbench). Runs in the CPQ page's content script, so
 * requests go to the same origin with the developer's own CPQ session and CPQ's own
 * permissions apply. The allowlist below is code, not configuration: no rule pack or
 * endpoint file can widen it.
 *   - GET  any /rest/... (or /cpq/rest/...) path       -> read only
 *   - POST the BML debug action only, never on PROD     -> runs a function in debug mode
 *   - everything else (PUT, PATCH, DELETE, other POST) -> refused
 */
(function (root) {
  'use strict';

  var REST = /^\/(cpq\/)?rest\/v\d+\/[A-Za-z0-9_.{}$\-\/]*$/;
  var POST_ALLOWED = [/^\/(cpq\/)?rest\/v\d+\/bml\/library\/functions\/actions\/debug$/];
  var MAX_BYTES = 15 * 1024 * 1024;
  var TIMEOUT_MS = 60000;

  /** checkRequest(method, path, envType) -> null if allowed, else the reason. Pure; unit tested. */
  function checkRequest(method, path, envType) {
    method = String(method || 'GET').toUpperCase();
    var p = String(path || '');
    var q = p.indexOf('?');
    var pathOnly = q >= 0 ? p.slice(0, q) : p;
    if (/^[a-z]+:/i.test(p) || p.indexOf('//') === 0) return 'only paths on this CPQ site are allowed';
    if (pathOnly.indexOf('..') >= 0) return 'path may not contain ..';
    if (!REST.test(pathOnly)) return 'only Oracle CPQ REST paths (/rest/v…/…) are allowed';
    if (method === 'GET') return null;
    if (method === 'POST') {
      if (!POST_ALLOWED.some(function (re) { return re.test(pathOnly); })) return 'the workbench only reads from CPQ; POST is allowed for the BML debug action only';
      if (envType === 'PROD' || envType === 'UNKNOWN' || !envType) return 'debug runs only on registered DEV, TEST or UAT sites';
      return null;
    }
    return method + ' is not allowed: the workbench never changes CPQ data';
  }

  async function cpqFetch(req, envType) {
    var why = checkRequest(req.method, req.path, envType);
    if (why) return { ok: false, status: 0, refused: true, error: why };
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, req.timeout || TIMEOUT_MS);
    var t0 = performance.now();
    try {
      var headers = { Accept: 'application/json' };
      var body;
      if (req.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(req.body); }
      // Only an Authorization header may be added (site sign-in set in the workbench); nothing else.
      var auth = req.headers && typeof req.headers.Authorization === 'string' && /^(Basic|Bearer) [A-Za-z0-9+/=._~-]+$/.test(req.headers.Authorization) ? req.headers.Authorization : null;
      if (auth) headers.Authorization = auth;
      var res = await fetch(req.path, { method: (req.method || 'GET').toUpperCase(), headers: headers, body: body, credentials: auth ? 'omit' : 'same-origin', cache: 'no-store', signal: ctrl.signal, redirect: 'manual' });
      var ms = Math.round(performance.now() - t0);
      if (res.type === 'opaqueredirect') return { ok: false, status: 302, ms: ms, error: 'CPQ redirected the request (session expired?). Log in to CPQ in this tab and retry.' };
      var text = await res.text();
      if (text.length > MAX_BYTES) text = text.slice(0, MAX_BYTES);
      var data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
      var out = { ok: res.ok, status: res.status, ms: ms, data: data, text: data === null ? text.slice(0, 20000) : null, contentType: res.headers.get('content-type'), auth: auth ? auth.split(' ')[0] : 'session', path: req.path };
      if (!res.ok) {
        out.cpqMessage = cpqMessage(data, text);
        out.error = 'HTTP ' + res.status + (out.cpqMessage ? ': ' + out.cpqMessage : '');
        if (res.status === 401) out.hint = auth ? 'CPQ rejected the sign-in set for this site. Check the user name and password (or token) on the Connection tab.'
          : 'CPQ did not accept your browser session for REST. This is usual when CPQ is opened through single sign-on: set an integration user or token on the Connection tab.';
        else if (res.status === 403) out.hint = 'Your CPQ user is signed in but lacks permission for this resource (admin or web-service rights).';
        else if (res.status === 404) out.hint = 'Not found on this site: check the name, or the API version and commerce variable names on the Connection tab.';
        else if (res.status >= 500) out.hint = 'CPQ could not process this request. For commerce calls this usually means the process or document variable name is wrong: set them on the Connection tab.';
      }
      return out;
    } catch (e) {
      return { ok: false, status: 0, error: e.name === 'AbortError' ? 'CPQ did not answer in time' : 'Network error: ' + e.message };
    } finally { clearTimeout(timer); }
  }

  /** CPQ error bodies: {title, detail, o:errorDetails:[{title, detail}]}, or an HTML/text page. */
  function cpqMessage(data, text) {
    if (data && typeof data === 'object') {
      var parts = [];
      if (data.title) parts.push(String(data.title));
      if (data.detail && data.detail !== data.title) parts.push(String(data.detail));
      (data['o:errorDetails'] || []).forEach(function (d) { var m = d && (d.detail || d.title); if (m && parts.indexOf(m) < 0) parts.push(String(m)); });
      if (data.message && parts.indexOf(data.message) < 0) parts.push(String(data.message));
      return parts.join(' · ').slice(0, 400);
    }
    var t = String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return t.slice(0, 200);
  }

  root.CPQ360Fetch = { checkRequest: checkRequest, cpqFetch: cpqFetch, cpqMessage: cpqMessage };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Fetch;
})(typeof globalThis !== 'undefined' ? globalThis : this);

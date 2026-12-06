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
      var res = await fetch(req.path, { method: (req.method || 'GET').toUpperCase(), headers: headers, body: body, credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal, redirect: 'manual' });
      var ms = Math.round(performance.now() - t0);
      if (res.type === 'opaqueredirect') return { ok: false, status: 302, ms: ms, error: 'CPQ redirected the request (session expired?). Log in to CPQ in this tab and retry.' };
      var text = await res.text();
      if (text.length > MAX_BYTES) text = text.slice(0, MAX_BYTES);
      var data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
      var out = { ok: res.ok, status: res.status, ms: ms, data: data, text: data === null ? text.slice(0, 20000) : null, contentType: res.headers.get('content-type') };
      if (!res.ok) out.error = (data && (data.title || data.detail || data['o:errorDetails'] && JSON.stringify(data['o:errorDetails']))) || ('HTTP ' + res.status);
      if (res.status === 401 || res.status === 403) out.error = 'CPQ refused the call (' + res.status + '): your CPQ user may lack admin rights for this resource, or the session expired.';
      if (res.status === 404) out.error = out.error || 'Not found on this site (older CPQ release or different variable name? Check config/cpq-endpoints.json).';
      return out;
    } catch (e) {
      return { ok: false, status: 0, error: e.name === 'AbortError' ? 'CPQ did not answer in time' : 'Network error: ' + e.message };
    } finally { clearTimeout(timer); }
  }

  root.CPQ360Fetch = { checkRequest: checkRequest, cpqFetch: cpqFetch };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Fetch;
})(typeof globalThis !== 'undefined' ? globalThis : this);

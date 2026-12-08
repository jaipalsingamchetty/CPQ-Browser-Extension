/*
 * Oracle CPQ REST helpers for the developer workbench. Pure helpers (paths, queries,
 * matching) plus search functions that take a `call(req)` transport, so they run in the
 * browser (through the CPQ tab) and in Node tests (against a mock).
 * Paths come from config/cpq-endpoints.json: a site with a custom process or an older
 * API version is a config change.
 */
(function (root) {
  'use strict';

  /** CPQ error text plus the proxy's hint on what to change. */
  function errOf(r) { return r ? (r.refused ? 'Refused: ' : '') + (r.error || ('HTTP ' + r.status)) + (r.hint ? ' — ' + r.hint : '') : 'no response'; }

  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }

  /** path(cfg, key, vars) -> '/rest/v19/...' with {v}, {Stage}, {Process}, {MainDoc}, {lineDoc}, {Table}, {table}, {name}, {id}, {processSetup}. */
  function path(cfg, key, vars) {
    var t = cfg.paths[key];
    if (!t) throw new Error('No path "' + key + '" in cpq-endpoints.json');
    var c = cfg.commerce || {};
    vars = vars || {};
    var map = {
      v: cfg.apiVersion || 'v19', Stage: cap(c.stage || 'Documents'), Process: cap(c.processVarName || 'oraclecpqo'),
      MainDoc: cap(c.mainDocVarName || 'Transaction'), lineDoc: c.lineDocVarName || 'transactionLine',
      processSetup: c.processSetupVarName || c.processVarName || 'oraclecpqo'
    };
    Object.keys(vars).forEach(function (k) { map[k] = vars[k]; });
    if (vars.table) map.Table = cap(vars.table);
    return t.replace(/\{([A-Za-z]+)\}/g, function (all, k) {
      if (map[k] === undefined || map[k] === null) throw new Error('Missing value for {' + k + '}');
      return encodeURIComponent(String(map[k])).replace(/%2E/g, '.');
    });
  }

  function qs(params) {
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === undefined || v === null || v === '') return;
      parts.push(k + '=' + encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : String(v)));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /** Lines of `text` that contain `term` (case-insensitive): [{line, text}] */
  function matchLines(text, term, max) {
    var out = [];
    if (!text || !term) return out;
    var t = term.toLowerCase();
    var lines = String(text).split('\n');
    for (var i = 0; i < lines.length && out.length < (max || 5); i++) {
      if (lines[i].toLowerCase().indexOf(t) >= 0) out.push({ line: i + 1, text: lines[i].trim().slice(0, 200) });
    }
    return out;
  }

  function contains(obj, term) {
    if (!term) return true;
    try { return JSON.stringify(obj).toLowerCase().indexOf(term.toLowerCase()) >= 0; } catch (e) { return false; }
  }

  /** Fetch every page of a collection (CPQ offset/limit/hasMore). */
  async function collect(call, p, params, cfg) {
    var limit = (cfg.limits && cfg.limits.pageSize) || 200;
    var max = (cfg.limits && cfg.limits.maxRows) || 2000;
    var items = [], offset = 0, res;
    for (;;) {
      res = await call({ method: 'GET', path: p + qs(Object.assign({}, params, { limit: limit, offset: offset })) });
      if (!res.ok) { res.items = items; return res; }
      var page = (res.data && res.data.items) || [];
      items = items.concat(page);
      if (!(res.data && res.data.hasMore) || !page.length || items.length >= max) break;
      offset += page.length;
    }
    return { ok: true, status: 200, items: items.slice(0, max), truncated: items.length >= max };
  }

  // ---------------------------------------------------------------- searches
  async function searchBml(call, cfg, term) {
    var res = await collect(call, path(cfg, 'bmlGlobalSearch'), { q: { scriptText: { $contains: term, $options: 'i' } }, fields: 'scriptText,path,dateModified' }, cfg);
    var via = 'BML global search';
    var items = res.items || [];
    if (!res.ok && (res.status === 404 || res.status === 400 || res.status === 405)) {
      // CPQ before 26A: scan Util Library functions instead
      via = 'Util Library (global search needs CPQ 26A or later)';
      res = await collect(call, path(cfg, 'libraryFunctions'), { fields: 'name,variableName,folderName,scriptText' }, cfg);
      items = (res.items || []).filter(function (f) { return String(f.scriptText || '').toLowerCase().indexOf(term.toLowerCase()) >= 0 || contains([f.name, f.variableName], term); })
        .map(function (f) { return { scriptText: f.scriptText, path: 'Util Library : ' + (f.folderName || 'util') + ' : ' + (f.name || f.variableName), variableName: f.variableName, folderName: f.folderName }; });
    }
    if (!res.ok) return { type: 'bml', ok: false, error: errOf(res), results: [] };
    return {
      type: 'bml', ok: true, via: via, truncated: !!res.truncated,
      results: items.map(function (it) {
        return { type: 'bml', title: it.path || it.variableName || 'BML script', text: it.scriptText || '', matches: matchLines(it.scriptText, term, 4), modified: it.dateModified || null, variableName: it.variableName || libraryVarFromPath(it.path) };
      })
    };
  }

  /** "Util Library : util : Calc Discount" -> null (names, not variable names, are in paths) */
  function libraryVarFromPath() { return null; }

  async function searchDataTables(call, cfg, term, opts) {
    opts = opts || {};
    var res = await collect(call, path(cfg, 'dataTables'), {}, cfg);
    if (!res.ok) return { type: 'datatable', ok: false, error: errOf(res), results: [] };
    var tables = res.items;
    var results = tables.filter(function (t) { return contains([t.name, t.description, t.folder && t.folder.name], term); })
      .map(function (t) { return { type: 'datatable', title: t.name, table: t.name, detail: (t.folder && t.folder.name ? t.folder.name + ' · ' : '') + (t.hasUndeployedChanges ? 'undeployed changes' : 'deployed ' + (t.deployedDate || '')), matchOn: 'table name' }; });
    if (opts.columns) {
      var scan = tables.slice(0, opts.maxTables || 150);
      var found = {};
      results.forEach(function (r) { found[r.table] = true; });
      for (var i = 0; i < scan.length; i += 4) {
        var batch = scan.slice(i, i + 4);
        var cols = await Promise.all(batch.map(function (t) { return call({ method: 'GET', path: path(cfg, 'dataTableFields', { table: t.name }) + qs({ limit: 500 }) }); }));
        batch.forEach(function (t, j) {
          var items = cols[j].ok && cols[j].data && cols[j].data.items || [];
          var hit = items.filter(function (c) { return contains([c.name, c.label, c.description], term); });
          if (hit.length && !found[t.name]) {
            found[t.name] = true;
            results.push({ type: 'datatable', title: t.name, table: t.name, detail: 'columns: ' + hit.map(function (c) { return c.name; }).join(', '), matchOn: 'column' });
          }
        });
      }
    }
    return { type: 'datatable', ok: true, results: results.slice(0, (cfg.limits && cfg.limits.searchResults) || 300) };
  }

  async function searchTableRows(call, cfg, table, term) {
    var res = await collect(call, path(cfg, 'dataTableRows', { table: table }), {}, cfg);
    if (!res.ok) return { ok: false, error: errOf(res), rows: [] };
    var rows = res.items.filter(function (r) { return contains(stripLinks(r), term); });
    return { ok: true, rows: rows.map(stripLinks), total: res.items.length, truncated: res.truncated };
  }

  function stripLinks(o) {
    var c = {};
    Object.keys(o || {}).forEach(function (k) { if (k !== 'links') c[k] = o[k]; });
    return c;
  }

  async function searchList(call, cfg, key, type, term, label) {
    var res = await collect(call, path(cfg, key), {}, cfg);
    if (!res.ok) return { type: type, ok: false, error: errOf(res), results: [] };
    return {
      type: type, ok: true,
      results: res.items.filter(function (x) { return contains(stripLinks(x), term); }).map(function (x) {
        return { type: type, title: x.name || x.variableName || x.label || String(x.id || ''), detail: label + (x.variableName ? ' · ' + x.variableName : '') + (x.type ? ' · ' + (x.type.displayValue || x.type) : ''), data: stripLinks(x) };
      })
    };
  }

  async function searchIntegrations(call, cfg, term) {
    var a = await searchList(call, cfg, 'integrationVendors', 'integration', term, 'Integration');
    var b = await searchList(call, cfg, 'commerceIntegrations', 'integration', term, 'Commerce integration');
    var results = (a.results || []).concat(b.results || []);
    return { type: 'integration', ok: a.ok || b.ok, error: !a.ok && !b.ok ? (a.error || b.error) : null, results: results };
  }

  function searchDocuments(call, cfg, term) { return searchList(call, cfg, 'commerceDocuments', 'document', term, 'Commerce document'); }

  // ---------------------------------------------------------------- quotes
  function summarise(cfg, t) {
    var out = {};
    (cfg.commerce.summaryFields || []).forEach(function (f) {
      var v = t[f];
      if (v && typeof v === 'object') v = v.displayValue !== undefined ? v.displayValue : (v.value !== undefined ? v.value : JSON.stringify(v));
      if (v !== undefined && v !== null && v !== '') out[f] = v;
    });
    return out;
  }

  /** findTransaction: by internal id (bs_id) when numeric, else by quote number field. */
  async function findTransaction(call, cfg, term) {
    term = String(term || '').trim();
    if (!term) return { ok: false, error: 'Enter a transaction ID or quote number' };
    var tried = [];
    if (/^\d+$/.test(term)) {
      var r = await call({ method: 'GET', path: path(cfg, 'transaction', { id: term }) });
      tried.push('id');
      if (r.ok && r.data) return { ok: true, matches: [hit(cfg, r.data, term)] };
    }
    var field = cfg.commerce.quoteNumberField || 'transactionID_t';
    var q = {}; q[field] = term;
    var res = await call({ method: 'GET', path: path(cfg, 'transactions') + qs({ q: q, limit: 20 }) });
    tried.push(field);
    if (!res.ok) return { ok: false, error: errOf(res), tried: tried };
    var items = (res.data && res.data.items) || [];
    if (!items.length) return { ok: true, matches: [], tried: tried };
    return { ok: true, matches: items.map(function (t) { return hit(cfg, t, term); }), tried: tried };
  }

  function hit(cfg, t, term) {
    var id = t._id !== undefined ? t._id : (t.id !== undefined ? t.id : (t.bs_id !== undefined ? t.bs_id : term));
    return { id: id, summary: summarise(cfg, t), raw: stripLinks(t), ui: (cfg.ui.transaction || []).map(function (u) { return u.replace('{id}', encodeURIComponent(String(id))); }) };
  }

  async function transactionLines(call, cfg, id) {
    var res = await collect(call, path(cfg, 'transactionLines', { id: id }), {}, cfg);
    return res.ok ? { ok: true, lines: res.items.map(stripLinks) } : { ok: false, error: errOf(res), lines: [] };
  }

  // ---------------------------------------------------------------- library function + debug
  /** Get a Util Library function; if the name is not found directly (functions in folders or
   *  namespaces), look it up in the list and follow its own self link. */
  async function getLibraryFunction(call, cfg, name) {
    var r = await call({ method: 'GET', path: path(cfg, 'libraryFunction', { name: name }) });
    if (r.ok || (r.status !== 404 && r.status !== 400)) return r;
    var short = String(name).split('.').pop();
    var list = await call({ method: 'GET', path: path(cfg, 'libraryFunctions') + qs({ q: { variableName: short }, limit: 20 }) });
    var items = list.ok && list.data && list.data.items || [];
    var hit = items.find(function (f) { return f.variableName === short; }) || items[0];
    var self = hit && (hit.links || []).find(function (l) { return l.rel === 'self'; });
    if (!self) return r;
    var href = String(self.href);
    try { href = new URL(href, 'https://x').pathname; } catch (e) { }
    var r2 = await call({ method: 'GET', path: href });
    if (r2.ok) r2.note = 'Found as ' + (hit.folderName ? hit.folderName + ' / ' : '') + hit.variableName;
    return r2.ok ? r2 : r;
  }

  /** Endpoint config with one site's overrides (API version, commerce names). */
  function withSite(base, site) {
    var c = JSON.parse(JSON.stringify(base));
    site = site || {};
    if (site.apiVersion) c.apiVersion = /^v\d+$/.test(site.apiVersion) ? site.apiVersion : 'v' + String(site.apiVersion).replace(/\D/g, '');
    ['processVarName', 'mainDocVarName', 'lineDocVarName', 'quoteNumberField', 'stage'].forEach(function (k) { if (site[k]) c.commerce[k] = site[k]; });
    if (site.processVarName) c.commerce.processSetupVarName = site.processVarName;
    return c;
  }

  /** Body for POST .../functions/actions/debug (per the Oracle REST guide sample). */
  function debugBody(fn, scriptText, values) {
    return {
      name: fn.name, variableName: fn.variableName, namespace: fn.folderName && fn.folderName !== 'util' ? fn.folderName : undefined,
      returnType: fn.returnType ? { value: fn.returnType.value } : undefined,
      attributes: fn.attributes || [], libraryFunctions: fn.libraryFunctions || [],
      parameters: (fn.parameters || []).map(function (p) { return { name: p.name, dataType: { value: p.dataType && p.dataType.value }, value: values[p.name] === undefined ? '' : String(values[p.name]) }; }),
      scriptText: scriptText, useTestScript: false
    };
  }

  root.CPQ360Api = {
    path: path, qs: qs, matchLines: matchLines, collect: collect,
    searchBml: searchBml, searchDataTables: searchDataTables, searchTableRows: searchTableRows,
    searchIntegrations: searchIntegrations, searchDocuments: searchDocuments,
    findTransaction: findTransaction, transactionLines: transactionLines,
    getLibraryFunction: getLibraryFunction, debugBody: debugBody, errOf: errOf, withSite: withSite
  };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

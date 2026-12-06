/*
 * Page context detection, driven entirely by the selector pack (no hard-coded
 * Oracle CPQ markup). Pure functions over (location, document, selectorPack) so they
 * can be unit tested with a fake document.
 */
(function (root) {
  'use strict';

  function first(doc, list) {
    for (var i = 0; i < (list || []).length; i++) {
      var sel = list[i];
      try {
        if (sel === 'title') { if (doc.title) return { el: null, text: doc.title }; continue; }
        var el = doc.querySelector(sel);
        if (el) return { el: el, text: valueOf(el) };
      } catch (e) { /* invalid selector in pack: skip */ }
    }
    return null;
  }

  function valueOf(el) {
    if (!el) return '';
    var tag = (el.tagName || '').toLowerCase();
    var v = (tag === 'input' || tag === 'select' || tag === 'textarea') ? el.value : el.textContent;
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function detectUi(doc, pack) {
    var ui = (pack && pack.ui) || {};
    if (first(doc, ui.redwood)) return 'redwood';
    if (first(doc, ui.legacy)) return 'legacy';
    return 'unknown';
  }

  function nameFor(page, loc, doc) {
    var n = page.name || {};
    var hit = first(doc, n.selectors);
    if (hit && hit.text) return hit.text;
    var params;
    try { params = new URL(loc.href).searchParams; } catch (e) { params = null; }
    for (var i = 0; params && i < (n.urlParams || []).length; i++) {
      var v = params.get(n.urlParams[i]);
      if (v) return v.slice(0, 160);
    }
    return null;
  }

  /**
   * detect(location, document, selectorPack, editorInfo) -> context
   * editorInfo: {found, kind, count} as reported by the main-world bridge.
   */
  function detect(loc, doc, pack, editorInfo) {
    pack = pack || { pages: [] };
    var path = (loc.pathname || '') + (loc.search || '');
    var hasEditor = !!(editorInfo && editorInfo.found);
    var pages = pack.pages || [];
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i], m = p.match || {};
      if (m.needsEditor && !hasEditor) continue;
      if (m.url) {
        var re;
        try { re = new RegExp(m.url, 'i'); } catch (e) { continue; }
        if (!re.test(path)) continue;
      }
      if (m.selector && !first(doc, [m.selector])) continue;
      return {
        recognised: true, pageType: p.id.replace(/_any$/, ''), label: p.label || p.id, objectType: p.objectType || null, kind: p.kind || (hasEditor ? 'bml' : null),
        objectName: nameFor(p, loc, doc), ui: detectUi(doc, pack), editor: hasEditor ? { kind: editorInfo.kind, count: editorInfo.count } : null,
        host: loc.hostname, path: loc.pathname, selectorPack: pack.version || null
      };
    }
    return {
      recognised: false, pageType: 'unknown', label: 'Page not recognised', objectType: null, objectName: null,
      ui: detectUi(doc, pack), editor: hasEditor ? { kind: editorInfo.kind, count: editorInfo.count } : null,
      host: loc.hostname, path: loc.pathname, selectorPack: pack.version || null
    };
  }

  /** DOM adapter for `dom` rules: resolves a named selector from the pack. */
  function domAdapter(doc, pack) {
    return function (ref) {
      var list = pack && pack.selectors && pack.selectors[ref];
      if (!list) return { unknown: true };
      var hit = first(doc, list);
      return { exists: !!hit, text: hit ? hit.text : '' };
    };
  }

  /** Read a quote snapshot (QA-01) from named selectors. */
  function quoteSnapshot(doc, pack) {
    var sel = (pack && pack.selectors) || {};
    function txt(ref) { var h = first(doc, sel[ref]); return h ? h.text : null; }
    var lines = 0;
    (sel.quote_lines || []).some(function (s) { try { var n = doc.querySelectorAll(s).length; if (n) { lines = n; return true; } } catch (e) { } return false; });
    return { at: new Date().toISOString(), total: txt('quote_total'), status: txt('quote_status'), approval: txt('approval_status'), lineCount: lines };
  }

  root.CPQ360Context = { detect: detect, domAdapter: domAdapter, quoteSnapshot: quoteSnapshot, valueOf: valueOf, first: first };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Context;
})(typeof globalThis !== 'undefined' ? globalThis : this);

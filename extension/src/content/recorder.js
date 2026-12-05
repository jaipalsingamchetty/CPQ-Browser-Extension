/*
 * Scenario recorder (QA-01). Captures what a tester does on a CPQ page: values
 * set and buttons pressed, with labels. Sensitive values are masked before they
 * leave the page; the mask rules come from the selector pack (configurable).
 * Nothing is replayed or submitted to Oracle CPQ.
 */
(function (root) {
  'use strict';

  var on = false, pack = null, send = null, ctxFn = null, last = null;
  var MAX_VALUE = 200;

  function labelFor(el) {
    if (!el) return '';
    var id = el.id;
    if (id) {
      try {
        var l = document.querySelector('label[for="' + CSS.escape(id) + '"]');
        if (l && l.textContent.trim()) return clean(l.textContent);
      } catch (e) { }
    }
    var wrap = el.closest && el.closest('label');
    if (wrap && wrap.textContent.trim()) return clean(wrap.textContent);
    var aria = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder'));
    if (aria) return clean(aria);
    var lb = el.getAttribute && el.getAttribute('aria-labelledby');
    if (lb) { var t = document.getElementById(lb.split(' ')[0]); if (t) return clean(t.textContent); }
    if ((el.tagName === 'BUTTON' || el.tagName === 'A') && el.textContent.trim()) return clean(el.textContent);
    if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') && el.value) return clean(el.value);
    return el.name || el.id || (el.tagName || '').toLowerCase();
  }

  function clean(s) { return String(s).replace(/\s+/g, ' ').trim().slice(0, 120); }

  function isSensitive(el) {
    var mask = (pack && pack.mask) || {};
    var types = mask.inputTypes || ['password'];
    if (el.type && types.indexOf(String(el.type).toLowerCase()) >= 0) return true;
    if (String(el.autocomplete || '').match(/cc-|password|one-time-code/)) return true;
    var re;
    try { re = new RegExp(mask.nameRegex || 'pass', 'i'); } catch (e) { re = /pass/i; }
    return re.test((el.name || '') + ' ' + (el.id || '') + ' ' + labelFor(el));
  }

  function valueOf(el) {
    if (el.tagName === 'SELECT') {
      var opt = el.options[el.selectedIndex];
      return opt ? clean(opt.textContent) : el.value;
    }
    if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? 'checked' : 'unchecked';
    return String(el.value == null ? '' : el.value).slice(0, MAX_VALUE);
  }

  function base(el, action) {
    var c = ctxFn ? ctxFn() : {};
    return {
      at: new Date().toISOString(), action: action, label: labelFor(el), field: el.name || el.id || null,
      page: c.pageType || null, object: c.objectName || null, path: location.pathname
    };
  }

  function onChange(e) {
    var el = e.target;
    if (!el || !el.tagName || root.CPQ360UI.isOwn(el)) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].indexOf(el.tagName) < 0) return;
    if (el.type === 'hidden') return;
    var step = base(el, 'set');
    var sensitive = isSensitive(el);
    step.value = sensitive ? '••••' : valueOf(el);
    step.masked = sensitive;
    emit(step);
  }

  function onClick(e) {
    var el = e.target && e.target.closest ? e.target.closest('button, a, input[type=submit], input[type=button], [role=button]') : null;
    if (!el || root.CPQ360UI.isOwn(el)) return;
    var step = base(el, 'click');
    if (el.tagName === 'A' && el.href) { try { step.target = new URL(el.href).pathname; } catch (x) { } }
    emit(step);
  }

  // The same change can be reported more than once (widget scripts re-dispatch events): keep one.
  function emit(step) {
    var key = step.action + '|' + step.field + '|' + step.label + '|' + step.value;
    var now = Date.now();
    if (last && last.key === key && (step.action === 'set' || now - last.at < 400)) return;
    last = { key: key, at: now };
    send(step);
  }

  function start(selectorPack, sender, contextFn) {
    pack = selectorPack; send = sender; ctxFn = contextFn;
    if (on) return;
    on = true;
    last = null;
    document.addEventListener('change', onChange, true);
    document.addEventListener('click', onClick, true);
  }

  function stop() {
    if (!on) return;
    on = false;
    document.removeEventListener('change', onChange, true);
    document.removeEventListener('click', onClick, true);
  }

  root.CPQ360Recorder = { start: start, stop: stop, isOn: function () { return on; }, isSensitive: isSensitive, labelFor: labelFor };
})(typeof globalThis !== 'undefined' ? globalThis : this);

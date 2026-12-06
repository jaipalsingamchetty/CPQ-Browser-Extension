/*
 * CPQ 360 Assist - main-world editor bridge.
 *
 * Runs in the page's own JavaScript world (manifest "world": "MAIN") so it can use
 * the editor objects the CPQ page created (CodeMirror 5, Ace, Monaco) or a plain
 * textarea. It only READS editor text and adds visual markers; it never changes the
 * code, submits forms or calls Oracle CPQ.
 *
 * Protocol (window.postMessage, same window only):
 *   content -> bridge  {__cpq360:'req', id, action, payload}
 *   bridge  -> content {__cpq360:'res', id, ok, data}
 *   bridge  -> content {__cpq360:'evt', event:'editor'|'change', data}
 */
(function () {
  'use strict';
  if (window.__cpq360Bridge) return;
  window.__cpq360Bridge = true;

  var CHANNEL = '__cpq360';
  var TEXTAREA_HINTS = /(bml|script|function|code|body|advanced)/i;
  var active = null;          // {kind, editor, el}
  var cmHandles = [];
  var aceMarkers = [];
  var monacoDecor = [];
  var debounce = null;
  var lastText = null;

  function post(msg) { msg[CHANNEL] = msg[CHANNEL] || 'evt'; window.postMessage(msg, window.location.origin); }

  // ---------------------------------------------------------------- discovery
  function findEditor() {
    // Monaco
    try {
      if (window.monaco && window.monaco.editor && window.monaco.editor.getEditors) {
        var eds = window.monaco.editor.getEditors();
        if (eds && eds.length) return { kind: 'monaco', editor: eds[0], el: eds[0].getDomNode(), count: eds.length };
      }
    } catch (e) { }
    // CodeMirror 5
    var cms = document.querySelectorAll('.CodeMirror');
    for (var i = 0; i < cms.length; i++) {
      if (cms[i].CodeMirror) return { kind: 'codemirror5', editor: cms[i].CodeMirror, el: cms[i], count: cms.length };
    }
    // Ace
    var aces = document.querySelectorAll('.ace_editor');
    for (var j = 0; j < aces.length; j++) {
      var ed = aces[j].env && aces[j].env.editor;
      if (!ed && window.ace && window.ace.edit) { try { ed = window.ace.edit(aces[j]); } catch (e) { ed = null; } }
      if (ed) return { kind: 'ace', editor: ed, el: aces[j], count: aces.length };
    }
    // CodeMirror 6 (text only; it renders lazily, so very long code may be partial)
    var cm6 = document.querySelector('.cm-editor .cm-content');
    if (cm6) return { kind: 'codemirror6', editor: null, el: cm6, count: document.querySelectorAll('.cm-editor').length };
    // Textarea: prefer one whose name/id suggests code, else the largest visible one
    var tas = Array.prototype.slice.call(document.querySelectorAll('textarea')).filter(function (t) { return t.getClientRects().length > 0; });
    var hinted = tas.filter(function (t) { return TEXTAREA_HINTS.test((t.name || '') + ' ' + (t.id || '') + ' ' + (t.className || '')); });
    var pool = hinted.length ? hinted : tas.filter(function (t) { return t.offsetHeight > 120 && t.offsetWidth > 300; });
    if (pool.length) {
      pool.sort(function (a, b) { return (b.offsetHeight * b.offsetWidth) - (a.offsetHeight * a.offsetWidth); });
      return { kind: 'textarea', editor: null, el: pool[0], count: pool.length };
    }
    return null;
  }

  function getText() {
    if (!active) return '';
    try {
      switch (active.kind) {
        case 'monaco': return active.editor.getValue();
        case 'codemirror5': return active.editor.getValue();
        case 'ace': return active.editor.getValue();
        case 'codemirror6': return Array.prototype.map.call(active.el.querySelectorAll('.cm-line'), function (l) { return l.textContent; }).join('\n');
        case 'textarea': return active.el.value;
      }
    } catch (e) { }
    return '';
  }

  function attach(found) {
    active = found;
    lastText = null;
    var fire = function () {
      clearTimeout(debounce);
      debounce = setTimeout(function () {
        var t = getText();
        if (t !== lastText) { lastText = t; post({ event: 'change', data: { text: t } }); }
      }, 400);
    };
    try {
      if (found.kind === 'monaco') found.editor.onDidChangeModelContent(fire);
      else if (found.kind === 'codemirror5') found.editor.on('change', fire);
      else if (found.kind === 'ace') found.editor.session.on('change', fire);
      else if (found.kind === 'codemirror6') new MutationObserver(fire).observe(found.el, { childList: true, subtree: true, characterData: true });
      else if (found.kind === 'textarea') found.el.addEventListener('input', fire);
    } catch (e) { }
    post({ event: 'editor', data: { found: true, kind: found.kind, count: found.count } });
    fire();
  }

  function scan() {
    var visible = active && document.contains(active.el) && (active.kind !== 'textarea' || active.el.getClientRects().length > 0);
    if (visible && active.kind !== 'textarea') return;
    var f = findEditor();
    // A plain textarea is often replaced by a code editor after load: switch to the richer editor.
    if (visible && (!f || f.kind === 'textarea')) return;
    if (active && !f) { active = null; post({ event: 'editor', data: { found: false } }); return; }
    if (f && (!active || f.el !== active.el)) attach(f);
  }

  // ---------------------------------------------------------------- markers
  function clearMarks() {
    try {
      if (!active) return;
      if (active.kind === 'codemirror5') {
        cmHandles.forEach(function (h) { active.editor.removeLineClass(h.handle, 'wrap', h.cls); });
        cmHandles = [];
      } else if (active.kind === 'ace') {
        active.editor.session.clearAnnotations();
        aceMarkers.forEach(function (id) { active.editor.session.removeMarker(id); });
        aceMarkers = [];
      } else if (active.kind === 'monaco') {
        var model = active.editor.getModel();
        if (model && window.monaco) window.monaco.editor.setModelMarkers(model, 'cpq360', []);
        monacoDecor = active.editor.deltaDecorations(monacoDecor, []);
      }
    } catch (e) { }
  }

  function mark(list) {
    clearMarks();
    if (!active || !list || !list.length) return { marked: 0 };
    var n = 0;
    try {
      if (active.kind === 'codemirror5') {
        list.forEach(function (m) {
          if (!m.line) return;
          var cls = 'cpq360-line cpq360-' + m.level;
          var handle = active.editor.addLineClass(m.line - 1, 'wrap', cls);
          if (handle) { cmHandles.push({ handle: handle, cls: cls }); n++; }
        });
      } else if (active.kind === 'ace') {
        var Range = window.ace && window.ace.require ? window.ace.require('ace/range').Range : null;
        active.editor.session.setAnnotations(list.filter(function (m) { return m.line; }).map(function (m) {
          return { row: m.line - 1, column: 0, text: m.text, type: m.level === 'error' ? 'error' : m.level === 'warning' ? 'warning' : 'info' };
        }));
        if (Range) list.forEach(function (m) { if (m.line) aceMarkers.push(active.editor.session.addMarker(new Range(m.line - 1, 0, m.line - 1, 1), 'cpq360-ace-' + m.level, 'fullLine')); });
        n = list.length;
      } else if (active.kind === 'monaco' && window.monaco) {
        var model = active.editor.getModel();
        var sev = window.monaco.MarkerSeverity || { Error: 8, Warning: 4, Info: 2 };
        window.monaco.editor.setModelMarkers(model, 'cpq360', list.filter(function (m) { return m.line; }).map(function (m) {
          return { startLineNumber: m.line, endLineNumber: m.line, startColumn: 1, endColumn: model.getLineMaxColumn(Math.min(m.line, model.getLineCount())), message: m.text, severity: m.level === 'error' ? sev.Error : m.level === 'warning' ? sev.Warning : sev.Info, source: 'CPQ 360' };
        }));
        n = list.length;
      }
    } catch (e) { }
    return { marked: n };
  }

  /** Put text into the open editor (developer then saves in CPQ). Keeps undo where the editor supports it. */
  function setText(text) {
    if (!active) return { ok: false, error: 'No code editor on this page' };
    text = String(text == null ? '' : text);
    try {
      switch (active.kind) {
        case 'codemirror5': {
          var cm = active.editor, last = cm.lastLine();
          cm.replaceRange(text, { line: 0, ch: 0 }, { line: last, ch: cm.getLine(last).length }, '+cpq360');
          break;
        }
        case 'ace': active.editor.session.getDocument().setValue(text); break;
        case 'monaco': {
          var model = active.editor.getModel();
          active.editor.pushUndoStop();
          active.editor.executeEdits('cpq360', [{ range: model.getFullModelRange(), text: text }]);
          active.editor.pushUndoStop();
          break;
        }
        case 'textarea': {
          var ta = active.el;
          var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, text);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
          break;
        }
        default: return { ok: false, error: 'This editor type (' + active.kind + ') cannot be written to; copy the code instead' };
      }
      return { ok: true, kind: active.kind, length: text.length };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  function gotoLine(line) {
    if (!active || !line) return { ok: false };
    try {
      if (active.kind === 'codemirror5') { active.editor.focus(); active.editor.setCursor({ line: line - 1, ch: 0 }); active.editor.scrollIntoView({ line: line - 1, ch: 0 }, 120); }
      else if (active.kind === 'ace') { active.editor.focus(); active.editor.gotoLine(line, 0, true); }
      else if (active.kind === 'monaco') { active.editor.revealLineInCenter(line); active.editor.setPosition({ lineNumber: line, column: 1 }); active.editor.focus(); }
      else if (active.kind === 'textarea') {
        var ta = active.el, lines = ta.value.split('\n'), pos = 0;
        for (var i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
        ta.focus(); ta.setSelectionRange(pos, pos + (lines[line - 1] || '').length);
        var lh = parseFloat(getComputedStyle(ta).lineHeight) || 16;
        ta.scrollTop = Math.max(0, (line - 4) * lh);
      } else if (active.kind === 'codemirror6') {
        var el = active.el.querySelectorAll('.cm-line')[line - 1];
        if (el) el.scrollIntoView({ block: 'center' });
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // ---------------------------------------------------------------- requests
  window.addEventListener('message', function (e) {
    if (e.source !== window || !e.data || e.data[CHANNEL] !== 'req') return;
    var req = e.data, data = null, ok = true;
    try {
      switch (req.action) {
        case 'detect': scan(); data = active ? { found: true, kind: active.kind, count: active.count } : { found: false }; break;
        case 'getText': data = { text: getText() }; break;
        case 'mark': data = mark(req.payload && req.payload.marks); break;
        case 'clear': clearMarks(); data = { ok: true }; break;
        case 'goto': data = gotoLine(req.payload && req.payload.line); break;
        case 'setText': data = setText(req.payload && req.payload.text); break;
        default: ok = false; data = 'unknown action';
      }
    } catch (err) { ok = false; data = err.message; }
    window.postMessage({ __cpq360: 'res', id: req.id, ok: ok, data: data }, window.location.origin);
  });

  // Editors often load after the page; watch for them without polling hard.
  var pending = false;
  new MutationObserver(function () {
    if (pending) return;
    pending = true;
    setTimeout(function () { pending = false; scan(); }, 800);
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();
})();

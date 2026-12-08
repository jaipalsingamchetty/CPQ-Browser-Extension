/*
 * CPQ 360 Assist - developer workbench.
 * Editor (BML / script / XSL) with live guardrails, read from and apply to the CPQ editor,
 * diff, local-editor sync, global search, quote lookup, debug + test cases, REST explorer
 * and snippets. All CPQ access goes through the selected CPQ tab (the developer's own
 * session) and the content script's allowlist.
 */
/* global CodeMirror, CPQ360Dom, CPQ360Api, CPQ360Dev, CPQ360Rules, CPQ360Bml */
(function () {
  'use strict';
  var h = CPQ360Dom.h, clear = CPQ360Dom.clear, sw = CPQ360Dom.sw;
  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);

  var S = {
    tabs: [], target: Number(params.get('tab')) || null, env: null, ep: null, epBase: null, host: '', snippets: [],
    cfg: null, live: null, original: '', fn: null, lintTimer: null,
    local: { url: '', token: '', path: null, mtime: null, timer: null, lastPushed: null }
  };

  // ---------------------------------------------------------------- status
  function status(text, kind) { var s = $('status'); s.textContent = text || ''; s.className = 'status' + (kind === 'err' ? ' err' : ''); }
  function busy(btn, on) { if (btn) btn.disabled = !!on; }

  // ---------------------------------------------------------------- CPQ tabs
  async function loadTabs() {
    try { S.tabs = await sw({ type: 'cpq:tabs' }); } catch (e) { S.tabs = []; }
    var sel = clear($('target'));
    if (!S.tabs.length) sel.appendChild(h('option', { value: '', text: 'Open an Oracle CPQ tab first' }));
    S.tabs.forEach(function (t) {
      var label = (t.env ? t.env.label + ' · ' : '') + (t.context && t.context.objectName ? t.context.objectName + ' · ' : '') + (t.title || t.url).slice(0, 70);
      var o = h('option', { value: String(t.id), text: label });
      sel.appendChild(o);
    });
    if (!S.target || !S.tabs.some(function (t) { return t.id === S.target; })) S.target = S.tabs[0] ? S.tabs[0].id : null;
    if (S.target) sel.value = String(S.target);
    await onTarget();
  }
  // Writing into the editor and debug need a site explicitly registered as DEV, TEST or UAT.
  function writable() { return !!(S.env && S.env.known && ['DEV', 'TEST', 'UAT'].indexOf(S.env.type) >= 0); }

  function notice(content, kind) {
    var n = clear($('notice'));
    if (!content) { n.hidden = true; return; }
    n.hidden = false; n.className = 'notice' + (kind === 'err' ? ' err' : '');
    (Array.isArray(content) ? content : [content]).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
  }

  async function onTarget() {
    var t = S.tabs.find(function (x) { return x.id === S.target; });
    S.env = t ? t.env : null;
    S.host = ''; try { S.host = t ? new URL(t.url).hostname : ''; } catch (e) { }
    var conn = S.host ? await sw({ type: 'cpq:conn:get', host: S.host }).catch(function () { return null; }) : null;
    S.ep = CPQ360Api.withSite(S.epBase, conn && conn.conn);
    fillConnection(conn);
    if (!t) notice('Open an Oracle CPQ tab (logged in), then pick it at the top.');
    else if (!writable()) notice([(S.env && S.env.type === 'PROD' ? 'This site is registered as PROD: the workbench is read-only here (no Apply, no Debug). ' : 'This site (' + S.host + ') is not registered' + (S.env && S.env.type !== 'UNKNOWN' ? ' (it only looks like ' + S.env.type + ')' : '') + ', so Apply and Debug are off. '),
      S.env && S.env.type === 'PROD' ? null : h('button', { text: 'Register it as DEV / TEST / UAT', onclick: function () { show('conn'); } })]);
    else notice(null);
    var e = $('env');
    e.textContent = S.env ? (S.env.type === 'PROD' ? 'PRODUCTION · read-only' : S.env.label) : 'no CPQ tab';
    e.style.background = S.env ? S.env.color : '#475569';
    $('btnApply').disabled = !t || !writable();
    $('btnApply').title = $('btnApply').disabled ? 'Writing into the CPQ editor needs a site registered as DEV, TEST or UAT (Connection tab)' : 'Write this code into the editor open in the CPQ tab (you still click Save in CPQ)';
    $('btnDbgRun').disabled = $('btnApply').disabled;
    try { S.cfg = await sw({ type: 'getConfig', url: t ? t.url : '' }); } catch (err) { S.cfg = null; }
    S.live = S.cfg ? Object.assign({}, S.cfg.effective, { rules: S.cfg.effective.rules.filter(CPQ360Rules.isLive) }) : null;
    lint();
  }
  function origin() { var t = S.tabs.find(function (x) { return x.id === S.target; }); try { return t ? new URL(t.url).origin : ''; } catch (e) { return ''; } }

  /** One CPQ REST call through the selected tab. */
  async function call(req) {
    if (!S.target) return { ok: false, status: 0, error: 'Open an Oracle CPQ tab and select it at the top.' };
    try { return await sw({ type: 'cpq:fetch', tabId: S.target, req: req }); }
    catch (e) { return { ok: false, status: 0, error: e.message }; }
  }

  // ---------------------------------------------------------------- editor
  var MODES = { bml: 'bml', script: 'javascript', template: 'xml' };
  var cm = CodeMirror.fromTextArea($('code'), {
    mode: 'bml', lineNumbers: true, indentUnit: 4, tabSize: 4, indentWithTabs: true, lineWrapping: false,
    gutters: ['cpq-issues', 'CodeMirror-linenumbers'], extraKeys: { 'Ctrl-S': function () { status('Use "Apply to CPQ editor", then Save in CPQ.'); }, 'Cmd-S': function () { status('Use "Apply to CPQ editor", then Save in CPQ.'); } }
  });
  cm.on('change', function () { clearTimeout(S.lintTimer); S.lintTimer = setTimeout(lint, 300); });
  $('kind').addEventListener('change', function () { cm.setOption('mode', MODES[$('kind').value] || null); lint(); });

  var marked = [];
  function lint() {
    marked.forEach(function (m) { cm.removeLineClass(m.h, 'background', m.c); });
    marked = [];
    cm.clearGutter('cpq-issues');
    var box = clear($('issues'));
    clear($('counters'));
    if (!S.live) { box.appendChild(h('div', { class: 'muted', text: 'Rules not loaded.' })); return; }
    var kind = $('kind').value;
    var target = { kind: kind, objectType: 'bml_function', objectName: $('objName').value, text: cm.getValue() };
    var res = CPQ360Rules.evaluate(S.live, target, { pageType: 'bml_editor', envType: S.env && S.env.type }, { role: S.cfg.role });
    if (kind === 'bml') {
      CPQ360Rules.counters(S.cfg.effective, target._facts || CPQ360Bml.analyse(target.text)).forEach(function (c) {
        $('counters').appendChild(h('div', { class: c.state, title: c.limit != null ? 'limit ' + c.limit : '' }, [h('b', { text: c.value + (c.limit != null ? ' / ' + c.limit : '') }), h('span', { text: c.label })]));
      });
    }
    var rows = [];
    res.forEach(function (r) {
      if (!(r.status === 'FAIL' || r.candidate)) return;
      (r.hits.length ? r.hits : [{ line: null, message: r.message }]).forEach(function (x) { rows.push({ r: r, x: x }); });
    });
    rows.sort(function (a, b) { return (a.x.line || 0) - (b.x.line || 0); });
    $('issueCount').textContent = rows.length ? rows.length + ' issue' + (rows.length === 1 ? '' : 's') : '';
    if (!rows.length) box.appendChild(h('div', { class: 'ok', text: 'No guardrail issues.' }));
    rows.slice(0, 300).forEach(function (o) {
      var r = o.r, level = r.status === 'FAIL' && (r.severity === 'Critical' || r.severity === 'High') ? 'error' : r.status === 'FAIL' ? 'warning' : 'info';
      if (o.x.line && o.x.line <= cm.lineCount()) {
        var hd = cm.addLineClass(o.x.line - 1, 'background', 'ln-' + level);
        marked.push({ h: hd, c: 'ln-' + level });
        cm.setGutterMarker(o.x.line - 1, 'cpq-issues', h('div', { class: 'gm ' + level, title: r.rule_id + ': ' + (o.x.message || r.message) }));
      }
      box.appendChild(h('div', { class: 'it', onclick: function () { if (o.x.line) { cm.focus(); cm.setCursor({ line: o.x.line - 1, ch: 0 }); cm.scrollIntoView(null, 120); } } }, [
        h('div', {}, [h('span', { class: 'sev ' + r.severity, text: r.severity }), ' ', h('span', { class: 'rid', text: r.rule_id }), ' ',
          r.candidate ? h('span', { class: 'tag', text: 'confirm' }) : null, o.x.line ? h('span', { class: 'muted', text: ' line ' + o.x.line }) : null]),
        h('div', { text: o.x.message || r.message }),
        r.fix ? h('div', { class: 'muted small', text: 'Fix: ' + r.fix }) : null
      ]));
    });
  }

  function setCode(text, meta) {
    meta = meta || {};
    cm.setValue(String(text == null ? '' : text));
    cm.clearHistory();
    if (meta.name !== undefined) $('objName').value = meta.name || '';
    if (meta.kind) { $('kind').value = meta.kind; cm.setOption('mode', MODES[meta.kind]); }
    if (meta.original !== false) S.original = cm.getValue();
    lint();
  }

  $('btnRead').addEventListener('click', async function () {
    if (!S.target) return status('Select a CPQ tab first.', 'err');
    try {
      var r = await sw({ type: 'editor:get', tabId: S.target });
      if (!r || !r.ok) return status('No code editor is open in that CPQ tab.', 'err');
      if (cm.getValue() !== S.original && cm.getValue().trim() && !confirm('Replace the workbench code (it has unapplied changes) with the code from CPQ?')) return;
      setCode(r.text, { name: r.context && r.context.objectName, kind: r.context && r.context.kind || 'bml' });
      status('Read ' + cm.lineCount() + ' lines from the CPQ editor.');
    } catch (e) { status(e.message, 'err'); }
  });

  $('btnApply').addEventListener('click', async function () {
    if (!S.target) return status('Select a CPQ tab first.', 'err');
    var cur;
    try { cur = await sw({ type: 'editor:get', tabId: S.target }); } catch (e) { return status(e.message, 'err'); }
    if (!cur || !cur.ok) return status('No code editor is open in that CPQ tab. Open the function or rule in CPQ first.', 'err');
    var d = CPQ360Dev.diffLines(cur.text, cm.getValue());
    var st = CPQ360Dev.diffStats(d);
    if (!st.changed) return status('The CPQ editor already has this code.');
    showDiff(d, 'Apply to CPQ editor: ' + st.added + ' added, ' + st.removed + ' removed', async function () {
      var r = await sw({ type: 'editor:set', tabId: S.target, text: cm.getValue() });
      if (r && r.ok) { S.original = cm.getValue(); status('Applied. Review in CPQ and click Save there.'); $('diffPane').hidden = true; }
      else status((r && r.error) || 'Could not write into the editor.', 'err');
    });
  });

  $('btnDiff').addEventListener('click', function () {
    var d = CPQ360Dev.diffLines(S.original, cm.getValue());
    var st = CPQ360Dev.diffStats(d);
    showDiff(d, st.changed ? 'Changes since last read: ' + st.added + ' added, ' + st.removed + ' removed' : 'No changes since the code was last read');
  });
  $('btnDiffClose').addEventListener('click', function () { $('diffPane').hidden = true; });

  function showDiff(d, title, onApply) {
    $('diffTitle').textContent = title;
    var box = clear($('diff'));
    var ctx = 3, keep = d.map(function () { return false; });
    d.forEach(function (x, i) { if (x.op !== ' ') for (var k = Math.max(0, i - ctx); k <= Math.min(d.length - 1, i + ctx); k++) keep[k] = true; });
    var gap = false;
    d.forEach(function (x, i) {
      if (!keep[i]) { if (!gap) { box.appendChild(h('div', { class: 'muted', text: '…' })); gap = true; } return; }
      gap = false;
      box.appendChild(h('div', { class: x.op === '+' ? 'add' : x.op === '-' ? 'del' : '' }, [h('span', { class: 'n', text: String(x.a || '') }), h('span', { class: 'n', text: String(x.b || '') }), x.op + ' ' + x.text]));
    });
    var bar = $('diffPane').querySelector('.bar');
    var old = bar.querySelector('.applyNow'); if (old) old.remove();
    if (onApply) bar.insertBefore(h('button', { class: 'primary applyNow', text: 'Apply now', onclick: onApply }), $('btnDiffClose'));
    $('diffPane').hidden = false;
  }

  $('btnLoadFn').addEventListener('click', async function () {
    var name = prompt('Util Library function variable name (namespace.name if it is in a folder):', $('objName').value || '');
    if (!name) return;
    await loadFunction(name.trim(), true);
  });

  async function loadFunction(name, intoEditor) {
    status('Loading ' + name + '…');
    var r = await CPQ360Api.getLibraryFunction(call, S.ep, name);
    if (!r.ok || !r.data) {
      status('Could not load ' + name + '.', 'err');
      notice(['Could not load ' + name + ': ' + CPQ360Api.errOf(r) + ' ', r.status === 401 || r.status === 403 || r.status >= 500 ? h('button', { text: 'Open Connection', onclick: function () { show('conn'); } }) : null], 'err');
      return null;
    }
    if (r.note) status(r.note);
    S.fn = r.data;
    if (intoEditor) setCode(r.data.scriptText || '', { name: r.data.variableName || name, kind: 'bml' });
    renderDebugMeta();
    status('Loaded ' + (r.data.name || name) + ' (' + (r.data.parameters || []).length + ' parameters).');
    return r.data;
  }

  $('btnDownload').addEventListener('click', function () {
    var ext = { bml: '.bml', script: '.js', template: '.xsl' }[$('kind').value] || '.txt';
    var blob = new Blob([cm.getValue()], { type: 'text/plain' });
    var a = h('a', { href: URL.createObjectURL(blob), download: CPQ360Dom.safeName($('objName').value || 'cpq-code') + ext });
    document.body.appendChild(a); a.click(); setTimeout(function () { a.remove(); }, 500);
  });

  // ---------------------------------------------------------------- local editor (companion)
  async function comp(method, pathq, body) {
    if (!S.local.url || !S.local.token) throw new Error('Connect the local-editor companion first (Local editor tab).');
    var r = await fetch(S.local.url + pathq, { method: method, headers: { 'X-CPQ360-Token': S.local.token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(d.error || ('companion HTTP ' + r.status));
    return d;
  }
  $('btnComp').addEventListener('click', async function () {
    S.local.url = $('compUrl').value.trim().replace(/\/+$/, '');
    S.local.token = $('compToken').value.trim();
    try {
      var u = new URL(S.local.url);
      if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) throw new Error('The companion must run on this computer (127.0.0.1).');
      var pattern = u.protocol + '//' + u.hostname + '/*';
      if (!(await chrome.permissions.contains({ origins: [pattern] })) && !(await chrome.permissions.request({ origins: [pattern] }))) throw new Error('Permission to reach the companion was not granted.');
      var info = await comp('GET', '/info');
      await chrome.storage.local.set({ wbCompanion: { url: S.local.url, token: S.local.token } });
      clear($('compOut')).appendChild(h('div', { class: 'ok', text: 'Connected. Files go to ' + info.folder + '; editor: ' + info.editor + '.' }));
    } catch (e) { clear($('compOut')).appendChild(h('div', { class: 'err', text: e.message })); }
  });
  $('btnLocal').addEventListener('click', async function () {
    try {
      var host = ''; try { host = new URL((S.tabs.find(function (x) { return x.id === S.target; }) || {}).url).hostname; } catch (e) { }
      var r = await comp('POST', '/open', { site: host || 'local', name: $('objName').value || 'untitled', kind: $('kind').value, text: cm.getValue() });
      S.local.path = r.path; S.local.mtime = r.mtime; S.local.lastPushed = cm.getValue();
      status('Opened ' + r.path + ' in ' + r.editor + '. Saved changes come back here.');
      watchLocal();
    } catch (e) { status(e.message, 'err'); }
  });
  function watchLocal() {
    clearInterval(S.local.timer);
    S.local.timer = setInterval(async function () {
      if (!S.local.path) return;
      try {
        var f = await comp('GET', '/file?path=' + encodeURIComponent(S.local.path) + '&since=' + encodeURIComponent(S.local.mtime));
        if (!f.changed) return;
        S.local.mtime = f.mtime;
        if (f.text === cm.getValue()) return;
        var edited = cm.getValue() !== S.local.lastPushed;
        if (!$('compAuto').checked || edited) {
          if (!confirm('The local file changed' + (edited ? ' and the workbench also has edits' : '') + '. Load the local version?')) return;
        }
        var pos = cm.getCursor();
        cm.setValue(f.text); cm.setCursor(pos);
        S.local.lastPushed = f.text;
        status('Loaded saved changes from ' + S.local.path + '.');
      } catch (e) { status('Companion: ' + e.message, 'err'); }
    }, 1500);
  }

  // ---------------------------------------------------------------- global search
  function hl(text, term) {
    var out = [], t = term.toLowerCase(), s = String(text), i = 0, j;
    while ((j = s.toLowerCase().indexOf(t, i)) >= 0 && term) { out.push(s.slice(i, j)); out.push(h('mark', { text: s.slice(j, j + term.length) })); i = j + term.length; }
    out.push(s.slice(i));
    return out;
  }
  $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') runSearch(); });
  $('btnSearch').addEventListener('click', runSearch);
  async function runSearch() {
    var term = $('q').value.trim();
    if (term.length < 2) return status('Type at least 2 characters.', 'err');
    var on = {};
    Array.prototype.forEach.call(document.querySelectorAll('#v-search input[data-t]'), function (c) { on[c.getAttribute('data-t')] = c.checked; });
    var box = clear($('results'));
    box.appendChild(h('div', { class: 'muted', text: 'Searching…' }));
    busy($('btnSearch'), true);
    var jobs = [];
    if (on.bml) jobs.push(['BML scripts', CPQ360Api.searchBml(call, S.ep, term)]);
    if (on.datatable) jobs.push(['Data Tables', CPQ360Api.searchDataTables(call, S.ep, term, { columns: on.columns })]);
    if (on.integration) jobs.push(['Integrations', CPQ360Api.searchIntegrations(call, S.ep, term)]);
    if (on.document) jobs.push(['Commerce documents', CPQ360Api.searchDocuments(call, S.ep, term)]);
    if (on.transaction) jobs.push(['Transactions', CPQ360Api.findTransaction(call, S.ep, term).then(function (r) { return { ok: r.ok, error: r.error, results: (r.matches || []).map(function (m) { return { type: 'transaction', title: 'Transaction ' + m.id, match: m }; }) }; })]);
    var res = await Promise.all(jobs.map(function (j) { return j[1].catch(function (e) { return { ok: false, error: e.message, results: [] }; }); }));
    busy($('btnSearch'), false);
    clear(box);
    var total = 0;
    jobs.forEach(function (j, i) {
      var r = res[i];
      var g = h('div', { class: 'group' }, [h('h3', { text: j[0] + (r.ok ? ' · ' + r.results.length + (r.truncated ? '+' : '') : '') + (r.via ? ' (' + r.via + ')' : '') })]);
      if (!r.ok) g.appendChild(h('div', { class: 'err small', text: r.error || 'failed' }));
      else if (!r.results.length) g.appendChild(h('div', { class: 'muted small', text: 'No matches.' }));
      r.results.slice(0, 300).forEach(function (x) { total++; g.appendChild(resultCard(x, term)); });
      box.appendChild(g);
    });
    status(total + ' result' + (total === 1 ? '' : 's') + ' for "' + term + '".');
  }

  function resultCard(x, term) {
    if (x.type === 'bml') {
      return h('div', { class: 'res' }, [
        h('div', { class: 't' }, hl(x.title, term)),
        x.modified ? h('div', { class: 'muted small', text: 'modified ' + String(x.modified).slice(0, 10) }) : null,
        h('pre', {}, x.matches.map(function (m) { return h('div', {}, [h('span', { class: 'muted', text: String(m.line).padStart(4, ' ') + '  ' })].concat(hl(m.text, term))); })),
        h('div', { class: 'bar small' }, [
          h('button', { text: 'Open in editor', onclick: function () { setCode(x.text, { name: x.title.split(':').pop().trim(), kind: 'bml' }); show('editor'); var m = x.matches[0]; if (m) { cm.setCursor({ line: m.line - 1, ch: 0 }); cm.scrollIntoView(null, 120); } } }),
          h('button', { text: 'Copy location', onclick: function () { navigator.clipboard.writeText(x.title); status('Copied.'); } })
        ])
      ]);
    }
    if (x.type === 'datatable') {
      var rowsBox = h('div');
      return h('div', { class: 'res' }, [
        h('div', { class: 't' }, hl(x.title, term)), h('div', { class: 'muted small', text: x.detail }),
        h('div', { class: 'bar small' }, [h('button', { text: 'Rows containing "' + term + '"', onclick: async function () {
          clear(rowsBox).appendChild(h('div', { class: 'muted', text: 'Loading rows…' }));
          var r = await CPQ360Api.searchTableRows(call, S.ep, x.table, term);
          clear(rowsBox).appendChild(r.ok ? rowsTable(r.rows, term, r.total + ' rows scanned' + (r.truncated ? ' (first ' + r.total + ' only)' : '')) : h('div', { class: 'err small', text: r.error }));
        } })]), rowsBox
      ]);
    }
    if (x.type === 'transaction') return quoteCard(x.match);
    return h('div', { class: 'res' }, [h('div', { class: 't' }, hl(x.title, term)), h('div', { class: 'muted small', text: x.detail }),
      h('details', {}, [h('summary', { class: 'small', text: 'Details' }), h('pre', { text: JSON.stringify(x.data, null, 2).slice(0, 20000) })])]);
  }

  function rowsTable(rows, term, caption) {
    if (!rows.length) return h('div', { class: 'muted small', text: 'No rows match (' + caption + ').' });
    var cols = Object.keys(rows[0]).slice(0, 12);
    return h('div', {}, [h('div', { class: 'muted small', text: rows.length + ' matching · ' + caption }), h('table', {}, [h('tr', {}, cols.map(function (c) { return h('th', { text: c }); }))]
      .concat(rows.slice(0, 200).map(function (r) { return h('tr', {}, cols.map(function (c) { var v = r[c]; return h('td', {}, hl(v && typeof v === 'object' ? JSON.stringify(v) : String(v == null ? '' : v), term)); })); })))]);
  }

  // ---------------------------------------------------------------- quote / transaction
  $('qid').addEventListener('keydown', function (e) { if (e.key === 'Enter') findQuote(); });
  $('btnQuote').addEventListener('click', findQuote);
  async function findQuote() {
    var box = clear($('quoteOut'));
    box.appendChild(h('div', { class: 'muted', text: 'Looking up…' }));
    var r = await CPQ360Api.findTransaction(call, S.ep, $('qid').value);
    clear(box);
    if (!r.ok) {
      box.appendChild(h('div', { class: 'err', text: r.error }));
      box.appendChild(h('div', { class: 'small muted' }, ['Using process "' + S.ep.commerce.processVarName + '", document "' + S.ep.commerce.mainDocVarName + '", quote field "' + S.ep.commerce.quoteNumberField + '". ',
        h('button', { text: 'Check on the Connection tab', onclick: function () { show('conn'); } })]));
      return;
    }
    if (!r.matches.length) return box.appendChild(h('div', { class: 'muted', text: 'No transaction with that ID or ' + (S.ep.commerce.quoteNumberField || 'quote number') + '.' }));
    r.matches.forEach(function (m) { box.appendChild(quoteCard(m)); });
  }
  function quoteCard(m) {
    var linesBox = h('div');
    var o = origin();
    return h('div', { class: 'res' }, [
      h('div', { class: 't', text: 'Transaction ' + m.id }),
      h('table', {}, Object.keys(m.summary).map(function (k) { return h('tr', {}, [h('th', { text: k }), h('td', { text: String(m.summary[k]) })]); })),
      h('div', { class: 'bar small' }, m.ui.map(function (u, i) {
        return h('button', { text: i === 0 ? 'Open in CPQ' : 'Open (legacy UI)', onclick: function () { chrome.tabs.create({ url: o + u }); } });
      }).concat([
        h('button', { text: 'Lines', onclick: async function () {
          clear(linesBox).appendChild(h('div', { class: 'muted', text: 'Loading lines…' }));
          var r = await CPQ360Api.transactionLines(call, S.ep, m.id);
          clear(linesBox).appendChild(r.ok ? rowsTable(r.lines.map(function (l) {
            var o2 = {}; ['_document_number', '_part_number', '_price_quantity', '_line_item_comment', 'netPrice_l', 'status_l'].forEach(function (k) { if (l[k] !== undefined) o2[k] = l[k] && typeof l[k] === 'object' && l[k].value !== undefined ? l[k].value : l[k]; });
            return Object.keys(o2).length ? o2 : l;
          }), '', r.lines.length + ' lines') : h('div', { class: 'err small', text: r.error }));
        } }),
        h('button', { text: 'Copy ID', onclick: function () { navigator.clipboard.writeText(String(m.id)); status('Copied.'); } })
      ])),
      h('details', {}, [h('summary', { class: 'small', text: 'All fields (JSON)' }), h('pre', { text: JSON.stringify(m.raw, null, 2).slice(0, 50000) })]),
      linesBox
    ]);
  }

  // ---------------------------------------------------------------- debug & test
  function renderDebugMeta() {
    var f = S.fn;
    var meta = clear($('dbgMeta')), box = clear($('dbgParams'));
    if (!f) { meta.textContent = 'Load a Util Library function to debug it.'; return; }
    $('dbgName').value = (f.folderName && f.folderName !== 'util' ? f.folderName + '.' : '') + (f.variableName || '');
    meta.textContent = (f.name || f.variableName) + ' · returns ' + (f.returnType && f.returnType.displayValue || '?') + (f.isReferred ? ' · used elsewhere' : '') + (f.description ? ' · ' + f.description : '');
    (f.parameters || []).forEach(function (p) {
      box.appendChild(h('label', { for: 'p_' + p.name, text: p.name + ' (' + (p.dataType && p.dataType.displayValue || '?') + ')' }));
      box.appendChild(h('input', { type: 'text', id: 'p_' + p.name, 'data-p': p.name, placeholder: /\[\]|array/i.test(p.dataType && p.dataType.displayValue || '') ? 'comma-separated values' : 'value' }));
    });
    if (!(f.parameters || []).length) box.appendChild(h('div', { class: 'muted small', text: 'No parameters.' }));
    renderCases();
  }
  function values() { var v = {}; Array.prototype.forEach.call(document.querySelectorAll('#dbgParams input[data-p]'), function (i) { v[i.getAttribute('data-p')] = i.value; }); return v; }
  function debugScript() {
    var src = S.fn ? (S.useEditor ? cm.getValue() : S.fn.scriptText || '') : '';
    if (!$('dbgInstr').checked) return { text: src, probes: [] };
    var vars = $('dbgVars').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return CPQ360Dev.instrument(src, { vars: vars });
  }
  $('btnDbgLoad').addEventListener('click', function () { var n = $('dbgName').value.trim(); if (n) { S.useEditor = false; loadFunction(n, false); } });
  $('btnDbgFromEditor').addEventListener('click', async function () {
    if (!S.fn) { var n = $('dbgName').value.trim() || $('objName').value.trim(); if (!n || !(await loadFunction(n, false))) return status('Load the function first so its parameters are known.', 'err'); }
    S.useEditor = true;
    status('Debug will run the code from the Editor tab with ' + (S.fn.variableName) + "'s parameters.");
  });
  $('btnDbgScript').addEventListener('click', function () {
    if (!S.fn) return status('Load a function first.', 'err');
    var d = debugScript();
    var out = clear($('dbgOut'));
    out.appendChild(h('div', { class: 'small muted', text: d.probes.length + ' probes added. Paste into the CPQ debugger, or run it here.' }));
    out.appendChild(h('pre', { class: 'json', text: d.text }));
    out.appendChild(h('div', { class: 'bar small' }, [h('button', { text: 'Copy', onclick: function () { navigator.clipboard.writeText(d.text); status('Copied.'); } }),
      h('button', { text: 'Open in editor', onclick: function () { setCode(d.text, { name: (S.fn.variableName || '') + '_debug', kind: 'bml', original: false }); show('editor'); } })]));
  });
  async function runDebug(vals) {
    var d = debugScript();
    var body = CPQ360Api.debugBody(S.fn, d.text, vals);
    var r = await call({ method: 'POST', path: CPQ360Api.path(S.ep, 'bmlDebug'), body: body, timeout: 120000 });
    return { r: r, probes: d.probes };
  }
  $('btnDbgRun').addEventListener('click', async function () {
    if (!S.fn) return status('Load a function first.', 'err');
    if (!confirm('Run ' + S.fn.variableName + ' in debug mode on ' + (S.env ? S.env.label : 'this site') + '? External calls in the function will run.')) return;
    var out = clear($('dbgOut'));
    out.appendChild(h('div', { class: 'muted', text: 'Running…' }));
    busy($('btnDbgRun'), true);
    var res = await runDebug(values());
    busy($('btnDbgRun'), false);
    clear(out);
    var r = res.r;
    if (!r.ok) return out.appendChild(h('div', { class: 'err', text: CPQ360Api.errOf(r) }));
    var data = r.data || {};
    out.appendChild(h('div', { class: 'ok', text: 'Result' + (data.scriptSize ? ' · ' + data.scriptSize.replace(/\*/g, '').trim() : '') + ' · ' + r.ms + ' ms' }));
    out.appendChild(h('pre', { class: 'json', text: data.returnData !== undefined ? String(data.returnData) : JSON.stringify(data, null, 2) }));
    var trace = CPQ360Dev.parseTrace(JSON.stringify(data).replace(/\\n/g, '\n'));
    if (trace.length) {
      out.appendChild(h('h3', { text: 'Trace' }));
      out.appendChild(h('table', {}, [h('tr', {}, ['Line', 'Variable', 'Value'].map(function (t) { return h('th', { text: t }); }))].concat(trace.map(function (t) {
        return h('tr', {}, [h('td', { text: String(t.line) }), h('td', { text: (t.loop ? 'loop ' : '') + t.variable }), h('td', {}, [h('code', { text: t.value })])]);
      }))));
    } else if ($('dbgInstr').checked) out.appendChild(h('div', { class: 'muted small', text: res.probes.length + ' probes ran; CPQ returned no print output in the API response. Use "Show debug script" in the CPQ debugger to see the values there.' }));
  });

  function casesKey() { return 'wbcases:' + (S.fn && S.fn.variableName || ''); }
  async function getCases() { return (await chrome.storage.local.get(casesKey()))[casesKey()] || []; }
  async function setCases(c) { var o = {}; o[casesKey()] = c; await chrome.storage.local.set(o); }
  $('btnCaseAdd').addEventListener('click', async function () {
    if (!S.fn) return status('Load a function first.', 'err');
    var c = await getCases();
    c.push({ name: $('caseName').value.trim() || 'case ' + (c.length + 1), values: values(), expected: $('caseExpected').value });
    await setCases(c); renderCases();
  });
  async function renderCases() {
    var box = clear($('cases'));
    if (!S.fn) return;
    var c = await getCases();
    if (!c.length) return box.appendChild(h('div', { class: 'muted small', text: 'No saved cases for ' + S.fn.variableName + '.' }));
    box.appendChild(h('table', {}, [h('tr', {}, ['Case', 'Values', 'Expected', ''].map(function (t) { return h('th', { text: t }); }))].concat(c.map(function (x, i) {
      return h('tr', {}, [h('td', { text: x.name }), h('td', { class: 'small', text: JSON.stringify(x.values) }), h('td', { text: x.expected }),
        h('td', {}, [h('button', { text: '✕', title: 'Remove', onclick: async function () { c.splice(i, 1); await setCases(c); renderCases(); } })])]);
    }))));
  }
  $('btnCasesRun').addEventListener('click', async function () {
    if (!S.fn) return status('Load a function first.', 'err');
    var c = await getCases();
    if (!c.length) return status('Save at least one case.', 'err');
    if (!confirm('Run ' + c.length + ' cases in debug mode on ' + (S.env ? S.env.label : 'this site') + '?')) return;
    var box = clear($('casesOut'));
    var instr = $('dbgInstr').checked; $('dbgInstr').checked = false;
    var rows = [], pass = 0;
    for (var i = 0; i < c.length; i++) {
      var res = await runDebug(c[i].values);
      var got = res.r.ok ? String((res.r.data || {}).returnData) : 'ERROR: ' + CPQ360Api.errOf(res.r);
      var ok = res.r.ok && got.trim() === String(c[i].expected).trim();
      if (ok) pass++;
      rows.push(h('tr', {}, [h('td', { text: c[i].name }), h('td', { class: ok ? 'ok' : 'err', text: ok ? 'PASS' : 'FAIL' }), h('td', { text: c[i].expected }), h('td', {}, [h('code', { text: got.slice(0, 500) })])]));
    }
    $('dbgInstr').checked = instr;
    box.appendChild(h('div', { class: pass === c.length ? 'ok' : 'err', text: pass + ' of ' + c.length + ' passed' }));
    box.appendChild(h('table', {}, [h('tr', {}, ['Case', 'Result', 'Expected', 'Actual'].map(function (t) { return h('th', { text: t }); }))].concat(rows)));
  });
  $('btnTestUtil').addEventListener('click', async function () {
    if (!S.fn) return status('Load a function first.', 'err');
    var src = CPQ360Dev.testUtil(S.fn, await getCases());
    var box = clear($('casesOut'));
    box.appendChild(h('pre', { class: 'json', text: src }));
    box.appendChild(h('div', { class: 'bar small' }, [h('button', { text: 'Copy', onclick: function () { navigator.clipboard.writeText(src); status('Copied.'); } }),
      h('button', { text: 'Open in editor', onclick: function () { setCode(src, { name: 'test_' + S.fn.variableName, kind: 'bml', original: false }); show('editor'); } })]));
  });

  // ---------------------------------------------------------------- REST explorer
  function presets() {
    var sel = clear($('restPreset'));
    sel.appendChild(h('option', { value: '', text: 'Endpoint…' }));
    Object.keys(S.ep.paths).forEach(function (k) {
      var p; try { p = CPQ360Api.path(S.ep, k, { table: 'TableName', id: '0', name: 'functionName' }); } catch (e) { return; }
      if (k === 'bmlDebug') return;
      sel.appendChild(h('option', { value: p, text: k + '  ' + p }));
    });
    sel.addEventListener('change', function () { if (sel.value) $('restPath').value = sel.value; });
  }
  $('restPath').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendRest(); });
  $('btnRest').addEventListener('click', sendRest);
  async function sendRest() {
    var p = $('restPath').value.trim();
    if (!p) return;
    $('restOut').textContent = 'Sending…';
    var r = await call({ method: 'GET', path: p });
    $('restMeta').textContent = (r.status || '') + (r.ms ? ' · ' + r.ms + ' ms' : '') + (r.contentType ? ' · ' + r.contentType : '');
    $('restOut').textContent = (r.ok ? '' : CPQ360Api.errOf(r) + '\n\n') + (r.data !== null && r.data !== undefined ? JSON.stringify(r.data, null, 2) : (r.text || ''));
    $('restOut').className = 'json' + (r.ok ? '' : ' err');
  }
  $('btnCurl').addEventListener('click', function () {
    var c = 'curl -u "<integration user>:<password>" -H "Accept: application/json" "' + origin() + $('restPath').value.trim() + '"';
    navigator.clipboard.writeText(c); status('cURL copied (fill in an integration user).');
  });
  $('btnBmlCall').addEventListener('click', function () {
    var b = '// Calls this CPQ REST endpoint from BML. Use an integration user stored outside the code.\nheaders = dict("string");\nput(headers, "Accept", "application/json");\nput(headers, "Authorization", "Basic " + util.${getCredential}("CPQ_REST"));\nresponse = urldatabyget("' + origin() + $('restPath').value.trim() + '", "", "", headers, true);\ndoc = json(response);';
    navigator.clipboard.writeText(b); status('BML call copied.');
  });

  // ---------------------------------------------------------------- snippets
  function renderSnippets() {
    var box = clear($('snipList'));
    S.snippets.forEach(function (sn) {
      box.appendChild(h('div', { class: 'res' }, [h('div', { class: 't', text: sn.title }), h('div', { class: 'muted small', text: sn.group + ' · ' + sn.kind }), h('pre', { text: sn.body }),
        h('div', { class: 'bar small' }, [h('button', { text: 'Insert into editor', onclick: function () { show('editor'); if (sn.kind && sn.kind !== $('kind').value && !cm.getValue().trim()) { $('kind').value = sn.kind; cm.setOption('mode', MODES[sn.kind]); } cm.replaceSelection(sn.body); cm.focus(); } }),
          h('button', { text: 'Copy', onclick: function () { navigator.clipboard.writeText(sn.body); status('Copied.'); } })])]));
    });
  }

  // ---------------------------------------------------------------- connection
  function authMode() { var r = document.querySelector('input[name=auth]:checked'); return r ? r.value : 'session'; }
  function syncAuthFields() { $('authBasic').hidden = authMode() !== 'basic'; $('authBearer').hidden = authMode() !== 'bearer'; }
  Array.prototype.forEach.call(document.querySelectorAll('input[name=auth]'), function (r) { r.addEventListener('change', syncAuthFields); });

  function fillConnection(conn) {
    $('connHost').textContent = S.host || '–';
    $('connEnv').textContent = S.env ? S.env.label + (S.env.known ? '' : ' (not registered)') : '';
    if (S.env && S.env.known) $('siteType').value = S.env.type;
    var c = (conn && conn.conn) || {};
    $('cApi').value = c.apiVersion || ''; $('cProc').value = c.processVarName || ''; $('cDoc').value = c.mainDocVarName || '';
    $('cLine').value = c.lineDocVarName || ''; $('cQuote').value = c.quoteNumberField || '';
    $('cApi').placeholder = S.epBase.apiVersion; $('cProc').placeholder = S.epBase.commerce.processVarName; $('cDoc').placeholder = S.epBase.commerce.mainDocVarName;
    $('cLine').placeholder = S.epBase.commerce.lineDocVarName; $('cQuote').placeholder = S.epBase.commerce.quoteNumberField;
    var a = (conn && conn.auth) || { mode: 'session' };
    var radio = document.querySelector('input[name=auth][value="' + a.mode + '"]');
    if (radio) radio.checked = true;
    $('authUser').value = a.user || ''; $('authPass').value = ''; $('authToken').value = '';
    $('authPass').placeholder = a.hasSecret && a.mode === 'basic' ? 'saved for this session' : 'password';
    $('authToken').placeholder = a.hasSecret && a.mode === 'bearer' ? 'saved for this session' : 'OAuth bearer token';
    syncAuthFields();
  }

  $('btnRegister').addEventListener('click', async function () {
    if (!S.host) return status('Pick a CPQ tab first.', 'err');
    try {
      await sw({ type: 'site:register', host: S.host, siteType: $('siteType').value, label: $('siteLabel').value.trim() });
      status(S.host + ' saved as ' + $('siteType').value + '.');
      setTimeout(loadTabs, 400);
    } catch (e) { status(e.message, 'err'); }
  });

  $('btnConnSave').addEventListener('click', async function () {
    if (!S.host) return status('Pick a CPQ tab first.', 'err');
    var mode = authMode();
    var auth = { mode: mode };
    if (mode === 'basic') { auth.user = $('authUser').value.trim(); auth.pass = $('authPass').value; if (!auth.user) return status('Enter the CPQ user name.', 'err'); }
    if (mode === 'bearer') auth.token = $('authToken').value.trim();
    var conn = { apiVersion: $('cApi').value, processVarName: $('cProc').value, mainDocVarName: $('cDoc').value, lineDocVarName: $('cLine').value, quoteNumberField: $('cQuote').value };
    try {
      await sw({ type: 'cpq:conn:set', host: S.host, conn: conn, auth: auth });
      var c = await sw({ type: 'cpq:conn:get', host: S.host });
      S.ep = CPQ360Api.withSite(S.epBase, c.conn);
      fillConnection(c);
      await testConnection();
    } catch (e) { status(e.message, 'err'); }
  });
  $('btnConnTest').addEventListener('click', testConnection);

  async function testConnection() {
    var box = clear($('connOut'));
    if (!S.target) return box.appendChild(h('div', { class: 'err', text: 'Pick a CPQ tab first.' }));
    box.appendChild(h('div', { class: 'muted', text: 'Testing…' }));
    var P = CPQ360Api.path, ep = S.ep;
    var probes = [
      ['REST access (Data Tables)', P(ep, 'dataTables') + '?limit=1'],
      ['Util Library', P(ep, 'libraryFunctions') + '?limit=1'],
      ['BML global search (26A+)', P(ep, 'bmlGlobalSearch') + CPQ360Api.qs({ q: { scriptText: { $contains: 'return' } }, limit: 1 })],
      ['Commerce process "' + ep.commerce.processVarName + '" documents', P(ep, 'commerceDocuments')],
      ['Transactions (' + ep.commerce.processVarName + ' / ' + ep.commerce.mainDocVarName + ')', P(ep, 'transactions') + '?limit=1']
    ];
    var rows = [], res = [];
    for (var i = 0; i < probes.length; i++) res.push(await call({ method: 'GET', path: probes[i][1] }));
    clear(box);
    probes.forEach(function (p, i) {
      var r = res[i];
      rows.push(h('tr', { class: 'probe' }, [h('td', { text: p[0] }), h('td', { class: r.ok ? 'ok' : 'err', text: r.ok ? 'OK' : String(r.status || 'error') }),
        h('td', { class: 'small' }, [r.ok ? (r.ms + ' ms · signed in by ' + (r.auth || 'session')) : CPQ360Api.errOf(r), h('div', { class: 'muted', text: p[1] })])]));
    });
    box.appendChild(h('table', {}, [h('tr', {}, ['Check', 'Result', 'Detail'].map(function (t) { return h('th', { text: t }); }))].concat(rows)));
    var all401 = res.every(function (r) { return r.status === 401; });
    var commerceBad = !res[3].ok || !res[4].ok;
    var tips = [];
    if (all401 && authMode() === 'session') tips.push('CPQ does not accept the browser session for REST on this site. Choose "CPQ user and password" (or a token) and save.');
    if (!all401 && res[0].ok && commerceBad) tips.push('REST works, but the commerce names look wrong. Enter the process and main document variable names from Admin › Commerce and Documents, then save.');
    if (res[0].ok && !res[2].ok && res[1].ok) tips.push('Global search falls back to the Util Library on this release (the BML global search endpoint needs CPQ 26A).');
    if (res.every(function (r) { return r.ok; })) tips.push('Everything works.');
    tips.forEach(function (t) { box.appendChild(h('p', { class: res.every(function (r) { return r.ok; }) ? 'ok' : 'small', text: t })); });
    status('Connection test finished.');
    return res;
  }

  // ---------------------------------------------------------------- navigation + start
  function show(v) {
    Array.prototype.forEach.call($('nav').children, function (b) { b.classList.toggle('on', b.getAttribute('data-v') === v); });
    Array.prototype.forEach.call(document.querySelectorAll('.view'), function (s) { s.hidden = s.id !== 'v-' + v; });
    if (v === 'editor') setTimeout(function () { cm.refresh(); }, 0);
  }
  $('nav').addEventListener('click', function (e) { var v = e.target.getAttribute('data-v'); if (v) show(v); });
  $('target').addEventListener('change', function () { S.target = Number($('target').value) || null; onTarget(); });
  $('btnTabs').addEventListener('click', loadTabs);
  chrome.runtime.onMessage.addListener(function (m) { if (m && m.type === 'configChanged') onTarget(); });

  async function start() {
    S.epBase = await (await fetch(chrome.runtime.getURL('config/cpq-endpoints.json'))).json();
    S.ep = S.epBase;
    S.snippets = ((await (await fetch(chrome.runtime.getURL('config/snippets.json'))).json()).snippets) || [];
    var saved = (await chrome.storage.local.get('wbCompanion')).wbCompanion;
    if (saved) { $('compUrl').value = saved.url; $('compToken').value = saved.token; S.local.url = saved.url; S.local.token = saved.token; }
    presets(); renderSnippets(); renderDebugMeta();
    await loadTabs();
    var sid = params.get('s');
    if (sid) {
      var ses = await sw({ type: 'workbench:session', id: sid }).catch(function () { return null; });
      if (ses && typeof ses.text === 'string') {
        setCode(ses.text, { name: ses.context && ses.context.objectName, kind: ses.context && ses.context.kind || 'bml' });
        status('Opened ' + (($('objName').value) || 'code') + ' from CPQ (' + cm.lineCount() + ' lines).');
      }
    }
    if (params.get('view')) show(params.get('view'));
    document.body.setAttribute('data-ready', 'true');
  }
  start().catch(function (e) { status(e.message, 'err'); });
})();

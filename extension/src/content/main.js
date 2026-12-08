/*
 * CPQ 360 Assist - content script orchestrator.
 * Reads the page (never writes to CPQ), detects context, runs the configured
 * guardrails locally for instant feedback, and reports to the service worker.
 */
/* global CPQ360Rules, CPQ360Bml, CPQ360Context, CPQ360UI, CPQ360Recorder */
(function () {
  'use strict';
  if (window.__cpq360Content) return;
  window.__cpq360Content = true;

  var cfg = null;          // from service worker getConfig
  var ctx = null;          // detected page context
  var editor = { found: false };
  var lastText = '';
  var lastLint = null;
  var reqSeq = 0, pending = {};
  var serverBusy = false;
  var lintTimer = null;

  // ---------------------------------------------------------------- messaging
  function sw(msg) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(msg, function (res) {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!res) return reject(new Error('No response'));
          if (!res.ok) { var e = new Error(res.error); e.code = res.code; return reject(e); }
          resolve(res.data);
        });
      } catch (e) { reject(e); } // extension reloaded: context invalidated
    });
  }

  function bridge(action, payload) {
    return new Promise(function (resolve) {
      var id = 'r' + (++reqSeq) + '-' + Date.now();
      pending[id] = resolve;
      window.postMessage({ __cpq360: 'req', id: id, action: action, payload: payload || null }, window.location.origin);
      setTimeout(function () { if (pending[id]) { delete pending[id]; resolve(null); } }, 3000);
    });
  }

  window.addEventListener('message', function (e) {
    if (e.source !== window || !e.data) return;
    var d = e.data;
    if (d.__cpq360 === 'res' && pending[d.id]) { var r = pending[d.id]; delete pending[d.id]; r(d.ok ? d.data : null); return; }
    if (d.__cpq360 === 'evt') {
      if (d.event === 'editor') { editor = d.data || { found: false }; redetect(); }
      if (d.event === 'change' && d.data && typeof d.data.text === 'string') { lastText = d.data.text; scheduleLint(); }
    }
  });

  // ---------------------------------------------------------------- core
  async function loadConfig() {
    cfg = await sw({ type: 'getConfig', url: location.href });
    CPQ360UI.setEnv(cfg.env, { recordingAllowed: recordingAllowed() });
  }

  function recordingAllowed() {
    if (!cfg || !cfg.env) return false;
    if (cfg.env.type === 'PROD') return !!cfg.settings.recordOnProd;
    return cfg.env.type !== 'UNKNOWN';
  }

  function redetect() {
    if (!cfg) return;
    var next = CPQ360Context.detect(location, document, cfg.selectors, editor);
    next.env = cfg.env;
    var changed = !ctx || ctx.pageType !== next.pageType || ctx.objectName !== next.objectName || !!ctx.editor !== !!next.editor || ctx.path !== next.path;
    ctx = next;
    if (changed) {
      sw({ type: 'pageContext', context: ctx }).catch(function () { });
      if (ctx.editor) {
        bridge('getText').then(function (r) { if (r && typeof r.text === 'string') { lastText = r.text; lint(); } });
      } else {
        CPQ360UI.setDock(null);
        lastLint = null;
        pageChecks();
      }
    }
  }

  function scheduleLint() { clearTimeout(lintTimer); lintTimer = setTimeout(lint, 250); }

  function target(text) {
    return { kind: (ctx && ctx.kind) || 'bml', objectType: (ctx && ctx.objectType) || 'bml_function', objectName: ctx && ctx.objectName, text: text };
  }

  // Live checks use only rules the browser can decide; assessment, scenario and manual rules are shown from CPQ 360.
  function liveRules() {
    if (!cfg._live) cfg._live = Object.assign({}, cfg.effective, { rules: (cfg.effective.rules || []).filter(CPQ360Rules.isLive) });
    return cfg._live;
  }

  function evalCtx() {
    return { pageType: ctx && ctx.pageType, ui: ctx && ctx.ui, envType: cfg.env && cfg.env.type, dom: CPQ360Context.domAdapter(document, cfg.selectors) };
  }

  function lint() {
    if (!cfg || !ctx || !ctx.editor) return;
    var t0 = performance.now();
    var tg = target(lastText);
    var results = CPQ360Rules.evaluate(liveRules(), tg, evalCtx(), { role: cfg.role, lang: cfg.settings.lang });
    var facts = tg._facts || CPQ360Bml.analyse(lastText);
    var counters = tg.kind === 'bml' ? CPQ360Rules.counters(cfg.effective, facts) : [];
    var summary = CPQ360Rules.summarize(results);
    var ms = Math.round(performance.now() - t0);
    lastLint = { origin: 'local', results: results, counters: counters, summary: summary, ms: ms, at: Date.now(), versions: cfg.effective.versions, facts: { lines: facts.lines, complexity: facts.complexity, nesting: facts.nesting } };
    render();
    markEditor(results);
    sw({ type: 'lintResult', lint: lastLint }).catch(function () { });
  }

  function render(note) {
    if (!lastLint) return;
    CPQ360UI.setDock({
      source: cfg.source === 'server' ? 'server rules' : cfg.source === 'offline' ? 'offline export' : /^catalogue-/.test(cfg.effective.versions.baseline || '') ? 'built-in guidelines' : 'starter rules',
      counters: lastLint.counters, results: lastLint.results, summary: lastLint.summary,
      canServerCheck: cfg.source === 'server', busy: serverBusy,
      note: note || (lastLint.origin === 'server' ? 'Server check · ' + new Date(lastLint.at).toLocaleTimeString() : 'Live · ' + lastLint.ms + ' ms')
    });
  }

  function markEditor(results) {
    var marks = [];
    results.forEach(function (r) {
      if (!(r.status === 'FAIL' || r.candidate)) return;
      if (r.enforcement === 'inform' && r.status !== 'FAIL') return;
      (r.hits || []).forEach(function (hit) {
        if (hit.line) marks.push({ line: hit.line, level: CPQ360UI.levelOf(r), text: r.rule_id + ' (' + r.severity + '): ' + (hit.message || r.message) + (r.fix ? ' Fix: ' + r.fix : '') });
      });
    });
    bridge('mark', { marks: marks.slice(0, 300) });
  }

  // Rules that check the page itself (dom rules, and rules scoped to this page type).
  function pageChecks() {
    if (!cfg || !ctx || !ctx.recognised) { sw({ type: 'lintResult', lint: null, pageResults: null }).catch(function () { }); return; }
    var rules = (cfg.effective.rules || []).filter(function (r) {
      return r.detector && (r.detector.type === 'dom' || (r.applies_to && r.applies_to.pages && r.applies_to.pages.indexOf(ctx.pageType) >= 0));
    });
    var eff = Object.assign({}, cfg.effective, { rules: rules });
    var results = CPQ360Rules.evaluate(eff, { kind: 'page', objectType: ctx.objectType, objectName: ctx.objectName }, evalCtx(), { role: cfg.role, lang: cfg.settings.lang });
    sw({ type: 'lintResult', lint: null, pageResults: { results: results, summary: CPQ360Rules.summarize(results), at: Date.now() } }).catch(function () { });
  }

  async function checkNow() {
    if (serverBusy || !ctx || !ctx.editor) return;
    serverBusy = true; render('Checking on CPQ 360…');
    try {
      var r = await bridge('getText');
      var text = r && typeof r.text === 'string' ? r.text : lastText;
      var res = await sw({ type: 'serverLint', payload: { kind: ctx.kind || 'bml', objectType: ctx.objectType, objectName: ctx.objectName, host: location.hostname, text: text } });
      lastLint = Object.assign({}, lastLint, { origin: 'server', results: res.results, summary: res.summary, counters: res.counters || lastLint.counters, at: Date.now() });
      serverBusy = false;
      render();
      markEditor(res.results);
      sw({ type: 'lintResult', lint: lastLint }).catch(function () { });
      CPQ360UI.toast('CPQ 360 check finished: ' + res.summary.FAIL + ' fail, ' + res.summary.NOT_TESTED + ' not tested.');
    } catch (e) {
      serverBusy = false; render();
      CPQ360UI.toast(e.message, 'error');
    }
  }

  // ---------------------------------------------------------------- recorder
  function recorderSync(state) {
    CPQ360UI.setRecording(state);
    if (state && state.recording) {
      CPQ360Recorder.start(cfg.selectors, function (step) {
        sw({ type: 'recorder:step', step: step }).then(function (r) {
          if (r && r.stopped === 'limit') CPQ360UI.toast('Recording stopped: 500-step limit reached.', 'error');
        }).catch(function () { });
      }, function () { return ctx || {}; });
    } else CPQ360Recorder.stop();
  }

  CPQ360UI.on('stopRecording', function () {
    chrome.runtime.sendMessage({ type: 'recorder:stopSelf' });
  });
  CPQ360UI.on('checkNow', checkNow);
  CPQ360UI.on('openWorkbench', async function () {
    var r = await bridge('getText');
    sw({ type: 'workbench:open', text: r && typeof r.text === 'string' ? r.text : lastText, context: ctx }).catch(function (e) { CPQ360UI.toast(e.message, 'error'); });
  });

  /** Environment type for write and debug decisions: only explicitly registered sites count. */
  function registeredType() { return cfg && cfg.env && cfg.env.known ? cfg.env.type : 'UNKNOWN'; }
  function writeAllowed() {
    var t = registeredType();
    if (t === 'PROD') return 'Writing into the editor is off on PROD.';
    if (['DEV', 'TEST', 'UAT'].indexOf(t) < 0) return 'Register this site as DEV, TEST or UAT (workbench Connection tab or Settings) to write into its editor.';
    return null;
  }
  CPQ360UI.on('gotoLine', function (d) { bridge('goto', { line: d.line }); });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    switch (msg.type) {
      case 'configChanged':
        loadConfig().then(function () { ctx = null; redetect(); if (ctx && ctx.editor) lint(); }).catch(function () { });
        return false;
      case 'recorder:state': recorderSync(msg); return false;
      case 'gotoLine': bridge('goto', { line: msg.line }).then(function (r) { sendResponse(r || { ok: false }); }); return true;
      case 'checkNow': checkNow(); sendResponse({ ok: true }); return false;
      case 'snapshotQuote': sendResponse(CPQ360Context.quoteSnapshot(document, cfg && cfg.selectors)); return false;
      case 'getContext': sendResponse({ context: ctx, lint: lastLint }); return false;
      case 'cpq:fetch':
        CPQ360Fetch.cpqFetch(msg.req || {}, registeredType()).then(sendResponse);
        return true;
      case 'editor:get':
        bridge('getText').then(function (r) { sendResponse({ ok: !!(r && typeof r.text === 'string'), text: r ? r.text : null, context: ctx, env: cfg && cfg.env }); });
        return true;
      case 'editor:set': {
        var why = writeAllowed();
        if (why) { sendResponse({ ok: false, error: why }); return false; }
        if (!ctx || !ctx.editor) { sendResponse({ ok: false, error: 'No code editor is open in this tab.' }); return false; }
        bridge('setText', { text: msg.text }).then(function (r) {
          if (r && r.ok) CPQ360UI.toast('Code from the workbench is in the editor. Review it and click Save in CPQ.');
          sendResponse(r || { ok: false, error: 'The editor did not answer' });
        });
        return true;
      }
    }
    return false;
  });

  // SPA-style navigation inside CPQ: re-detect when the URL changes.
  var lastHref = location.href;
  setInterval(function () {
    if (location.href !== lastHref) { lastHref = location.href; ctx = null; redetect(); }
  }, 1000);

  async function start() {
    try {
      CPQ360UI.init();
      await loadConfig();
      redetect(); // page context right away; the editor bridge may report later
      var found = await bridge('detect');
      if (found) { editor = found; ctx = null; redetect(); }
      // Recording survives page navigation within the same tab.
      var rec = await sw({ type: 'recorder:getSelf' }).catch(function () { return null; });
      if (rec && rec.recording) recorderSync({ recording: true, count: rec.steps.length });
    } catch (e) {
      // Never break the CPQ page; log once for support diagnostics.
      console.warn('[CPQ 360 Assist] not started:', e && e.message);
    }
  }
  start();
})();

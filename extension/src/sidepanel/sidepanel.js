/*
 * CPQ 360 Assist - side panel. Role-based tabs over the current CPQ tab:
 * Findings, Guidelines, Impact, Evidence (scenario recorder), Defect and Rules.
 */
/* global CPQ360Dom */
(function () {
  'use strict';
  var h = CPQ360Dom.h, clear = CPQ360Dom.clear, sw = CPQ360Dom.sw;

  var TABS = {
    findings: 'Findings', guidelines: 'Guidelines', impact: 'Impact',
    evidence: 'Evidence', defect: 'Defect', rules: 'Rules'
  };
  var DEFAULT_PANELS = {
    developer: ['guidelines', 'findings', 'impact', 'defect', 'rules'],
    tester: ['guidelines', 'evidence', 'defect', 'findings', 'impact'],
    analyst: ['findings', 'guidelines', 'impact', 'defect'],
    sales: ['guidelines', 'defect'],
    admin: ['guidelines', 'findings', 'impact', 'evidence', 'defect', 'rules']
  };
  var HELP = {
    findings: ['Findings come from the last CPQ 360 assessment run for this object.', 'Severity: Critical, High, Medium, Low. Guideline IDs link a finding to the customer guideline catalogue.', 'If the data is older than the freshness limit, re-run the assessment in CPQ 360.'],
    guidelines: ['Live results come from the configured rule packs, checked in your browser as you type. Nothing is sent to Oracle CPQ.', 'FAIL: the rule found a problem. PASS: the rule checked and found none. NOT TESTED: the rule needs a scenario, telemetry or a reviewer. N/A: the rule does not apply here.', '"Confirm" marks a candidate: the code matches the rule, but a scenario or telemetry must confirm it.', 'Pass rate = PASS / (PASS + FAIL). Evidence coverage = (PASS + FAIL) / (PASS + FAIL + NOT TESTED).'],
    impact: ['Objects that depend on this one (they may break if you change it) and objects this one uses, from the CPQ 360 dependency graph.', 'Performance comes from CPQ logs analysed by CPQ 360 (p50, p95, p99).'],
    evidence: ['Record a test scenario on a DEV, TEST or UAT site, link it to the rules it proves, then submit it. An approver in CPQ 360 accepts it as a reviewer-verified result.', 'Passwords and fields that look personal are masked before they leave the page. Recording is off on PROD and on unregistered sites.'],
    defect: ['Raises a Jira issue or Azure DevOps work item through CPQ 360, with the rule, page and steps attached.', 'Without a server connection you can download the defect as JSON.'],
    rules: ['The effective guardrails: baseline (Oracle catalogue), then the customer pack, then project overrides. A later layer wins.', 'Rules are data: administrators change them in CPQ 360 and the extension picks them up within 15 minutes, with no release.']
  };

  var state = { tab: null, tabState: null, recorder: null, cfg: null, data: null, dataKey: null, current: null, loading: false };
  // ?tabId=N pins the panel to one tab (used when the panel is opened as a page, e.g. in automated tests).
  var pinnedTab = Number(new URLSearchParams(location.search).get('tabId')) || null;
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- load
  var reloadPending = false;
  async function load() {
    if (state.loading) { reloadPending = true; return; }
    state.loading = true;
    try {
      var ts = await sw({ type: 'getTabState', tabId: pinnedTab });
      state.tab = ts.tab; state.tabState = ts.state; state.recorder = ts.recorder;
      state.cfg = await sw({ type: 'getConfig', url: ts.tab ? ts.tab.url : '' });
      var c = context();
      var key = c ? [c.host, c.objectType, c.objectName].join('|') : null;
      if (c && c.recognised && key !== state.dataKey) {
        state.dataKey = key;
        state.data = null;
        try { state.data = await sw({ type: 'contextData', query: { host: c.host, objectType: c.objectType, objectName: c.objectName, pageType: c.pageType } }); }
        catch (e) { state.data = { origin: 'error', error: e.message }; }
      } else if (!c || !c.recognised) { state.data = null; state.dataKey = null; }
      render();
    } catch (e) {
      banner('Cannot read this tab: ' + e.message, 'err');
    } finally {
      state.loading = false;
      if (reloadPending) { reloadPending = false; setTimeout(load, 50); }
    }
  }

  function context() { return state.tabState && state.tabState.context; }
  function role() { return (state.cfg && state.cfg.role) || 'developer'; }
  function panels() {
    var p = state.cfg && state.cfg.panels && state.cfg.panels[role()];
    return (p && p.length ? p : DEFAULT_PANELS[role()] || DEFAULT_PANELS.developer).filter(function (x) { return TABS[x]; });
  }

  function banner(text, kind) {
    var b = $('banner');
    if (!text) { b.hidden = true; return; }
    b.hidden = false; b.className = 'banner' + (kind ? ' ' + kind : ''); b.textContent = text;
  }

  // ---------------------------------------------------------------- header
  function renderHeader() {
    var cfg = state.cfg, c = context();
    var env = cfg && cfg.env;
    var envEl = $('env');
    envEl.textContent = env ? (env.type === 'PROD' ? 'PRODUCTION' : env.label) : 'No CPQ page';
    envEl.style.background = env ? env.color : '#475569';
    $('objName').textContent = c && c.objectName ? c.objectName : (c ? c.label : 'Open an Oracle CPQ page');
    $('objMeta').textContent = c ? [c.label, c.objectType, c.ui !== 'unknown' ? c.ui + ' UI' : null].filter(Boolean).join(' · ') : '';
    var builtIn = cfg && /^catalogue-/.test(cfg.effective.versions.baseline || '');
    var src = cfg ? (cfg.source === 'server' ? 'CPQ 360 ' + (cfg.server && cfg.server.version ? cfg.server.version : '') : cfg.source === 'offline' ? 'Offline export' : builtIn ? 'Built-in guidelines' : 'Starter rules (not connected)') : '';
    var versions = cfg ? Object.keys(cfg.effective.versions).map(function (k) { return k + ' ' + cfg.effective.versions[k]; }).join(', ') : '';
    var run = state.data && state.data.run;
    var age = run && run.date ? Math.floor((Date.now() - Date.parse(run.date)) / 864e5) : null;
    $('dataMeta').textContent = [src, versions ? 'rules: ' + versions : null, run && run.date ? 'run ' + String(run.date).slice(0, 10) + (age != null ? ' (' + age + ' d)' : '') : null].filter(Boolean).join(' · ');
    var gate = state.data && state.data.gate;
    var g = $('gate');
    if (gate && gate.decision) {
      var d = String(gate.decision).toUpperCase();
      g.hidden = false; g.textContent = d;
      g.className = 'gate ' + (d === 'GO' ? 'go' : d.indexOf('CONDITION') >= 0 ? 'cond' : 'nogo');
      g.title = 'Latest release gate' + (gate.date ? ' (' + String(gate.date).slice(0, 10) + ')' : '');
    } else g.hidden = true;

    if (!cfg) return banner('Loading…', 'info');
    if (cfg.compat && cfg.compat.ok === false) return banner(cfg.compat.message, 'err');
    if (cfg.error) return banner((cfg.source === 'server' ? 'Using cached rules: ' : '') + cfg.error, cfg.errorCode === 'signed_out' ? 'err' : '');
    var bad = (cfg.validation || []).filter(function (v) { return !v.ok; });
    if (bad.length) return banner('Rule pack ' + bad.map(function (b) { return b.layer + ' ' + b.version; }).join(', ') + ' is invalid and was not applied. Fix it in CPQ 360.', 'err');
    if (!c) return banner('Open an Oracle CPQ page to see guardrails for it.', 'info');
    if (!c.recognised) return banner('This page is not recognised. Showing site-level information. Ask your administrator to update the selector pack.', 'info');
    if (age != null && age > (cfg.settings.freshnessDays || 14)) return banner('Assessment data is ' + age + ' days old. Re-run the assessment in CPQ 360 for current findings.');
    if (state.data && state.data.warning) return banner('Showing cached data: ' + state.data.warning);
    if (state.data && state.data.origin === 'error') return banner(state.data.error, 'err');
    banner(null);
  }

  // ---------------------------------------------------------------- tabs
  function renderTabs() {
    var nav = clear($('tabs'));
    var list = panels();
    if (!state.current || list.indexOf(state.current) < 0) state.current = list[0];
    list.forEach(function (id) {
      var count = id === 'guidelines' ? failCount() : id === 'findings' ? (state.data && state.data.findings ? state.data.findings.length : 0) : 0;
      var b = h('button', { role: 'tab', id: 't-' + id, 'aria-selected': String(id === state.current), 'aria-controls': 'p-' + id, onclick: function () { state.current = id; render(); } },
        [TABS[id], count ? h('span', { class: 'count', text: String(count) }) : null]);
      nav.appendChild(b);
    });
    Object.keys(TABS).forEach(function (id) { $('p-' + id).hidden = id !== state.current; });
    var help = clear($('help'));
    (HELP[state.current] || []).forEach(function (p) { help.appendChild(h('p', { text: p })); });
  }

  function failCount() {
    var r = liveResults();
    return r ? r.filter(function (x) { return x.status === 'FAIL'; }).length : 0;
  }

  function liveResults() {
    var ts = state.tabState;
    if (ts && ts.lint && ts.lint.results) return ts.lint.results;
    if (ts && ts.pageResults && ts.pageResults.results) return ts.pageResults.results;
    return null;
  }

  function render() {
    renderHeader();
    renderTabs();
    var fn = { findings: renderFindings, guidelines: renderGuidelines, impact: renderImpact, evidence: renderEvidence, defect: renderDefect, rules: renderRules }[state.current];
    if (fn) fn(clear($('p-' + state.current)));
  }

  // ---------------------------------------------------------------- helpers
  function sevBadge(s) { return h('span', { class: 'sev ' + (s || 'Low'), text: s || '—' }); }
  function stBadge(s) { return h('span', { class: 'st ' + s, text: s === 'NOT_TESTED' ? 'NOT TESTED' : s === 'NOT_APPLICABLE' ? 'N/A' : s }); }
  function goto(line) {
    if (!state.tab || !line) return;
    sw({ type: 'forwardToTab', tabId: state.tab.id, message: { type: 'gotoLine', line: line } }).catch(function () { });
  }
  function arr(x) { return Array.isArray(x) ? x : []; }
  function noData(el, msg) { el.appendChild(h('div', { class: 'empty', text: msg })); }

  // ---------------------------------------------------------------- findings
  function renderFindings(el) {
    var d = state.data;
    if (!context() || !context().recognised) return noData(el, 'Findings appear when you open a recognised CPQ object.');
    if (!d || d.origin === 'none') return noData(el, 'No assessment data. Connect a CPQ 360 server or load an offline export in Settings.');
    var list = arr(d.findings).slice().sort(function (a, b) { return rank(b.severity) - rank(a.severity); });
    el.appendChild(h('h2', { text: list.length + ' finding' + (list.length === 1 ? '' : 's') + ' from the last assessment' }));
    if (!list.length) return noData(el, d.object && d.object.found ? 'The last assessment found no issues for this object.' : 'This object was not in the last assessment run.');
    list.forEach(function (f) {
      var gl = arr(f.guidelines || f.guideline_ids || f.guidelineIds);
      var line = f.line || f.line_number || (f.location && f.location.line);
      el.appendChild(h('div', { class: 'item' }, [
        h('div', { class: 'row' }, [sevBadge(f.severity), h('span', { class: 'rid', text: f.id || f.finding_id || '' }),
          f.category ? h('span', { class: 'tag', text: f.category }) : null,
          line ? h('button', { class: 'link right', text: 'line ' + line, onclick: function () { goto(line); } }) : null]),
        h('div', { class: 'msg', text: f.title || f.summary || f.message || '' }),
        (f.description || f.recommendation || f.fix || gl.length) ? h('details', {}, [
          h('summary', { text: 'Details' }),
          f.description ? h('p', { text: f.description }) : null,
          (f.recommendation || f.fix) ? h('p', { text: 'Fix: ' + (f.recommendation || f.fix) }) : null,
          gl.length ? h('p', { text: 'Guidelines: ' + gl.join(', ') }) : null,
          f.url ? h('a', { href: f.url, target: '_blank', rel: 'noopener', text: 'Open in CPQ 360' }) : null
        ]) : null
      ]));
    });
  }
  function rank(s) { return { Critical: 4, High: 3, Medium: 2, Low: 1 }[s] || 0; }

  // ---------------------------------------------------------------- guidelines
  function renderGuidelines(el) {
    var ts = state.tabState, c = context();
    var live = ts && ts.lint;
    var results = liveResults();
    if (!c) return noData(el, 'Open an Oracle CPQ page.');
    if (live) {
      var s = live.summary;
      el.appendChild(h('h2', { text: live.origin === 'server' ? 'CPQ 360 check of this code' : 'Live check of this code' }));
      el.appendChild(chips(s));
      if (live.counters) el.appendChild(h('div', { class: 'chips' }, live.counters.map(function (k) {
        return h('div', { class: 'chip ' + (k.state === 'red' ? 'fail' : ''), title: k.source ? 'Limit set by the ' + k.source + ' layer' : '' }, [h('b', { text: k.value + (k.limit != null ? ' / ' + k.limit : '') }), h('span', { text: k.label })]);
      })));
      var act = h('div', { class: 'actions' }, [
        h('button', { class: 'btn', text: 'Check now on CPQ 360', disabled: state.cfg.source !== 'server', onclick: function () { sw({ type: 'forwardToTab', tabId: state.tab.id, message: { type: 'checkNow' } }).catch(function () { }); } }),
        state.cfg.source !== 'server' ? h('span', { class: 'muted small', text: 'Connect a server for the full check.' }) : null
      ]);
      el.appendChild(act);
    } else if (ts && ts.pageResults) {
      el.appendChild(h('h2', { text: 'Rules for this page' }));
      el.appendChild(chips(ts.pageResults.summary));
    } else {
      el.appendChild(h('h2', { text: 'No code editor on this page' }));
      el.appendChild(h('p', { class: 'muted', text: 'Live checks run on BML and script editors. Guideline results from the last assessment are below.' }));
    }
    if (results && results.length) {
      var groups = [['FAIL', 'Failing'], ['NOT_TESTED', 'Not tested (needs a scenario, telemetry or reviewer)'], ['PASS', 'Passing'], ['NOT_APPLICABLE', 'Not applicable']];
      groups.forEach(function (g) {
        var items = results.filter(function (r) { return r.status === g[0]; });
        if (!items.length) return;
        var wrap = h('details', { open: g[0] === 'FAIL' || g[0] === 'NOT_TESTED' ? '' : null }, [h('summary', { text: g[1] + ' (' + items.length + ')' })]);
        items.sort(function (a, b) { return rank(b.severity) - rank(a.severity); }).forEach(function (r) { wrap.appendChild(ruleItem(r)); });
        el.appendChild(wrap);
      });
    }
    var server = state.data && arr(state.data.guidelines);
    if (server && server.length) {
      el.appendChild(h('h2', { text: 'Guideline results from the last assessment' }));
      var byId = {};
      (state.cfg.effective.rules || []).forEach(function (r) { byId[r.id] = r; });
      server.forEach(function (g) {
        var rule = byId[g.rule_id || g.id] || {};
        el.appendChild(h('div', { class: 'item' }, [
          h('div', { class: 'row' }, [stBadge(String(g.status || g.result || 'NOT_TESTED').toUpperCase()), h('span', { class: 'rid', text: g.rule_id || g.id || '' }), g.severity ? sevBadge(g.severity) : null,
            g.reviewer_verified ? h('span', { class: 'tag', text: 'reviewer verified' }) : null]),
          h('div', { class: 'msg', text: rule.title || g.title || g.rule_title || '' }),
          g.observed && typeof g.observed === 'string' ? h('div', { class: 'small', text: g.observed }) : null,
          g.why || g.reason ? h('div', { class: 'small muted', text: g.why || g.reason }) : null,
          rule.fix ? h('details', {}, [h('summary', { text: 'How to fix' }), h('p', { text: rule.fix })]) : null
        ]));
      });
    }
  }

  function chips(s) {
    if (!s) return h('div');
    return h('div', { class: 'chips' }, [
      h('div', { class: 'chip fail' }, [h('b', { text: String(s.FAIL) }), h('span', { text: 'fail' })]),
      h('div', { class: 'chip pass' }, [h('b', { text: String(s.PASS) }), h('span', { text: 'pass' })]),
      h('div', { class: 'chip nt' }, [h('b', { text: String(s.NOT_TESTED) }), h('span', { text: 'not tested' })]),
      h('div', { class: 'chip' }, [h('b', { text: s.passRate == null ? '—' : s.passRate + '%' }), h('span', { text: 'pass rate' })]),
      h('div', { class: 'chip' }, [h('b', { text: s.readiness || '—' }), h('span', { text: 'readiness' })])
    ]);
  }

  function ruleItem(r) {
    var hits = arr(r.hits);
    return h('div', { class: 'item' }, [
      h('div', { class: 'row' }, [stBadge(r.status), sevBadge(r.severity), h('span', { class: 'rid', text: r.rule_id }),
        r.candidate ? h('span', { class: 'tag', text: 'confirm' }) : null, r.enforcement === 'gate' ? h('span', { class: 'tag', text: 'gate' }) : null,
        r.source ? h('span', { class: 'tag', text: r.source }) : null]),
      h('div', { class: 'msg', text: r.status === 'PASS' || r.status === 'NOT_APPLICABLE' ? r.title : (r.message || r.title) }),
      hits.length > 1 || (hits[0] && hits[0].line) ? h('div', { class: 'small' }, hits.slice(0, 20).map(function (x) {
        return x.line ? h('button', { class: 'link', style: 'margin-right:8px', text: 'line ' + x.line, title: x.detail, onclick: function () { goto(x.line); } }) : h('span', { class: 'muted', text: x.detail + ' ' });
      })) : null,
      (r.why || r.fix || r.reason) ? h('details', {}, [h('summary', { text: 'Why and how to fix' }),
        r.why ? h('p', { text: 'Why: ' + r.why }) : null, r.fix ? h('p', { text: 'Fix: ' + r.fix }) : null, r.reason ? h('p', { class: 'muted', text: r.reason }) : null]) : null
    ]);
  }

  // ---------------------------------------------------------------- impact
  function renderImpact(el) {
    var d = state.data;
    if (!d || d.origin === 'none' || !context() || !context().recognised) return noData(el, 'Impact appears for recognised objects when CPQ 360 data is available.');
    var dep = arr(d.dependents), uses = arr(d.dependencies);
    el.appendChild(h('h2', { text: dep.length + ' object' + (dep.length === 1 ? '' : 's') + ' depend on this one' }));
    if (dep.length) el.appendChild(h('ul', {}, dep.slice(0, 200).map(function (x) { return h('li', {}, [x.name, x.type ? h('span', { class: 'muted small', text: ' · ' + x.type }) : null, x.relation ? h('span', { class: 'muted small', text: ' · ' + x.relation }) : null]); })));
    else el.appendChild(h('p', { class: 'muted', text: 'Nothing depends on this object in the last run.' }));
    el.appendChild(h('h2', { text: 'Uses ' + uses.length }));
    if (uses.length) el.appendChild(h('ul', {}, uses.slice(0, 200).map(function (x) { return h('li', {}, [x.name, x.relation ? h('span', { class: 'muted small', text: ' · ' + x.relation }) : null]); })));
    var p = d.performance;
    el.appendChild(h('h2', { text: 'Performance' }));
    if (p) {
      el.appendChild(h('dl', { class: 'kv' }, [
        h('dt', { text: 'p50' }), h('dd', { text: fmtMs(p.p50 || p.p50_ms) }),
        h('dt', { text: 'p95' }), h('dd', { text: fmtMs(p.p95 || p.p95_ms) }),
        h('dt', { text: 'p99' }), h('dd', { text: fmtMs(p.p99 || p.p99_ms) }),
        h('dt', { text: 'ms per quote line' }), h('dd', { text: p.ms_per_line != null ? String(p.ms_per_line) : '—' }),
        p.root_cause_line ? h('dt', { text: 'Root-cause line' }) : null, p.root_cause_line ? h('dd', {}, [h('button', { class: 'link', text: 'line ' + p.root_cause_line, onclick: function () { goto(p.root_cause_line); } })]) : null
      ]));
    } else el.appendChild(h('p', { class: 'muted', text: 'No performance data for this object (load CPQ logs in CPQ 360).' }));
  }
  function fmtMs(v) { return v == null ? '—' : Math.round(v) + ' ms'; }

  // ---------------------------------------------------------------- evidence
  function canRecord() {
    var env = state.cfg && state.cfg.env;
    if (!env) return { ok: false, why: 'Open an Oracle CPQ page to record.' };
    if (env.type === 'PROD' && !state.cfg.settings.recordOnProd) return { ok: false, why: 'Recording is off on PROD by policy.' };
    if (env.type === 'UNKNOWN') return { ok: false, why: 'Register this site as DEV, TEST or UAT in Settings to record.' };
    return { ok: true };
  }

  function scenarioRules() {
    var rules = (state.cfg && state.cfg.effective.rules) || [];
    var r = role();
    return rules.filter(function (x) {
      return (x.evaluation === 'Scenario' || x.evaluation === 'Hybrid' || x.evaluation === 'Manual') && (x.status || 'active') === 'active' &&
        (!x.personas || !x.personas.length || r === 'admin' || x.personas.indexOf(r) >= 0);
    });
  }

  function renderEvidence(el) {
    var rec = state.recorder || { recording: false, steps: [], snapshots: [] };
    var can = canRecord();
    var tabId = state.tab && state.tab.id;
    el.appendChild(h('h2', { text: rec.recording ? 'Recording…' : 'Scenario recorder' }));
    if (!can.ok) el.appendChild(h('div', { class: 'banner', text: can.why }));
    el.appendChild(h('div', { class: 'actions' }, [
      rec.recording
        ? h('button', { class: 'btn danger', text: 'Stop recording', onclick: function () { act('recorder:stop', { tabId: tabId }); } })
        : h('button', { class: 'btn primary', text: rec.steps.length ? 'Record more steps' : 'Start recording', disabled: !can.ok || !tabId, onclick: function () { rec.steps.length ? resume() : act('recorder:start', { tabId: tabId }); } }),
      h('button', { class: 'btn', text: 'Capture quote values', disabled: !tabId || !can.ok, onclick: function () { act('recorder:snapshot', { tabId: tabId }); } }),
      rec.steps.length ? h('button', { class: 'btn', text: 'Clear', onclick: function () { if (confirm('Clear all recorded steps?')) act('recorder:clear', { tabId: tabId }); } }) : null
    ]));
    function resume() { sw({ type: 'recorder:start', tabId: tabId }).then(function () { }).catch(function (e) { banner(e.message, 'err'); }); }

    var ol = h('ol', { class: 'steps' });
    if (!rec.steps.length) ol.appendChild(h('li', {}, [h('span', { class: 'muted', text: 'No steps yet. Start recording, then work through the scenario on the CPQ page.' })]));
    rec.steps.forEach(function (s, i) {
      ol.appendChild(h('li', {}, [h('span', { class: 'n', text: String(i + 1) }),
        h('span', { text: s.action === 'set' ? 'Set ' + s.label + ' = ' + s.value : 'Click ' + s.label }),
        h('button', { class: 'x', title: 'Remove step', 'aria-label': 'Remove step ' + (i + 1), text: '✕', onclick: function () { act('recorder:removeStep', { tabId: tabId, index: i }); } })]));
    });
    el.appendChild(ol);
    if (rec.snapshots && rec.snapshots.length) {
      el.appendChild(h('h2', { text: 'Captured quote values' }));
      rec.snapshots.forEach(function (sn, i) {
        el.appendChild(h('div', { class: 'item small' }, [h('b', { text: '#' + (i + 1) + ' ' }), 'Total ' + (sn.total || '—') + ' · status ' + (sn.status || '—') + ' · approval ' + (sn.approval || '—') + ' · ' + sn.lineCount + ' lines']));
      });
    }

    el.appendChild(h('h2', { text: 'Submit as reviewer evidence' }));
    var rules = scenarioRules();
    var pageType = context() && context().pageType;
    // rules scoped to this page first, then the rest
    rules.sort(function (a, b) {
      var pa = a.applies_to && a.applies_to.pages && a.applies_to.pages.indexOf(pageType) >= 0 ? 0 : 1;
      var pb = b.applies_to && b.applies_to.pages && b.applies_to.pages.indexOf(pageType) >= 0 ? 0 : 1;
      return pa - pb || (a.id < b.id ? -1 : 1);
    });
    var checks = h('div', { class: 'checks', id: 'evRules' });
    if (!rules.length) checks.appendChild(h('div', { class: 'muted small', text: 'No Scenario, Hybrid or Manual rules in the active rule packs.' }));
    rules.forEach(function (r) {
      var scoped = r.applies_to && r.applies_to.pages && r.applies_to.pages.indexOf(pageType) >= 0;
      checks.appendChild(h('label', { 'data-search': (r.id + ' ' + r.title + ' ' + (r.family || '')).toLowerCase(), title: (r.catalogue && r.catalogue.fail_when) || r.why || '' },
        [h('input', { type: 'checkbox', value: r.id }), h('span', { class: 'rid', text: r.id }), h('span', { text: r.title }), scoped ? h('span', { class: 'tag', text: 'this page' }) : null]));
    });
    var evq = h('input', { type: 'text', id: 'evSearch', placeholder: 'Search ' + rules.length + ' rules by ID, title or family', oninput: function () {
      var q = evq.value.trim().toLowerCase();
      Array.prototype.forEach.call(checks.querySelectorAll('label[data-search]'), function (l) {
        l.hidden = !!q && l.getAttribute('data-search').indexOf(q) < 0 && !l.querySelector('input').checked;
      });
    } });
    el.appendChild(h('label', { class: 'f', for: 'evSearch', text: 'Rules this scenario proves' }));
    el.appendChild(evq);
    el.appendChild(checks);
    el.appendChild(h('label', { class: 'f', text: 'Result' }));
    el.appendChild(h('div', { class: 'actions' }, [
      h('label', {}, [h('input', { type: 'radio', name: 'evRes', value: 'PASS', checked: true }), ' PASS']),
      h('label', {}, [h('input', { type: 'radio', name: 'evRes', value: 'FAIL' }), ' FAIL'])
    ]));
    el.appendChild(h('label', { class: 'f', for: 'evWhy', text: 'Rationale (required)' }));
    el.appendChild(h('textarea', { id: 'evWhy', placeholder: 'What the scenario showed, and why it proves the rule' }));
    el.appendChild(h('label', { class: 'f', for: 'evRef', text: 'Evidence reference' }));
    el.appendChild(h('input', { type: 'text', id: 'evRef', placeholder: 'Test case ID, quote number or document link' }));
    el.appendChild(h('div', { class: 'actions' }, [h('label', {}, [h('input', { type: 'checkbox', id: 'evShot', checked: true }), ' Attach a screenshot of the page'])]));
    var out = h('div', { id: 'evOut' });
    el.appendChild(h('div', { class: 'actions' }, [
      h('button', { class: 'btn primary', text: 'Submit for approval', disabled: state.cfg.source !== 'server', onclick: function () { submitEvidence(false, out); } }),
      h('button', { class: 'btn', text: 'Download JSON', onclick: function () { submitEvidence(true, out); } }),
      state.cfg.source !== 'server' ? h('span', { class: 'muted small', text: 'Connect a server to submit.' }) : null
    ]));
    el.appendChild(out);
  }

  function evidencePayload() {
    var c = context() || {};
    var ids = Array.prototype.map.call(document.querySelectorAll('#evRules input:checked'), function (i) { return i.value; });
    var res = (document.querySelector('input[name=evRes]:checked') || {}).value || 'PASS';
    var rec = state.recorder || { steps: [], snapshots: [] };
    return {
      host: c.host, env: state.cfg.env ? state.cfg.env.type : null, pageType: c.pageType, objectType: c.objectType, objectName: c.objectName,
      rule_ids: ids, result: res, rationale: $('evWhy').value.trim(), evidence_ref: $('evRef').value.trim(),
      steps: rec.steps, snapshots: rec.snapshots || [], recordedAt: rec.startedAt, packVersions: state.cfg.effective.versions,
      extension: chrome.runtime.getManifest().version
    };
  }

  async function submitEvidence(asFile, out) {
    var p = evidencePayload();
    clear(out);
    if (!p.rule_ids.length) return out.appendChild(h('div', { class: 'result err', text: 'Select at least one rule.' }));
    if (p.rationale.length < 10) return out.appendChild(h('div', { class: 'result err', text: 'Write a rationale of at least 10 characters.' }));
    if (asFile) { CPQ360Dom.download(CPQ360Dom.safeName('evidence ' + (p.objectName || p.pageType) + ' ' + new Date().toISOString().slice(0, 10)) + '.json', p); return; }
    try {
      var r = await sw({ type: 'submitEvidence', payload: p, withScreenshot: $('evShot').checked, windowId: state.tab && state.tab.windowId });
      out.appendChild(h('div', { class: 'result ok', text: 'Submitted: ' + (r.id || '') + ' · ' + (r.status || 'pending approval').replace(/_/g, ' ') + '. An approver confirms it in CPQ 360.' }));
    } catch (e) { out.appendChild(h('div', { class: 'result err', text: e.message })); }
  }

  // ---------------------------------------------------------------- defect
  function renderDefect(el) {
    var c = context() || {};
    var targets = (state.cfg.policy && state.cfg.policy.defectTargets) || ['jira', 'ado'];
    var failing = (liveResults() || []).filter(function (r) { return r.status === 'FAIL' || r.candidate; });
    var rec = state.recorder || { steps: [] };
    el.appendChild(h('h2', { text: 'Raise a defect' }));
    el.appendChild(h('label', { class: 'f', for: 'dfTarget', text: 'Send to' }));
    el.appendChild(h('select', { id: 'dfTarget' }, targets.map(function (t) { return h('option', { value: t, text: t === 'jira' ? 'Jira' : t === 'ado' ? 'Azure DevOps' : t }); })));
    el.appendChild(h('label', { class: 'f', for: 'dfRule', text: 'Guardrail rule' }));
    var rs = h('select', { id: 'dfRule', onchange: function () { prefill(); } }, [h('option', { value: '', text: '(none)' })].concat(failing.map(function (r) { return h('option', { value: r.rule_id, text: r.rule_id + ' · ' + r.title }); })));
    el.appendChild(rs);
    el.appendChild(h('label', { class: 'f', for: 'dfTitle', text: 'Title' }));
    el.appendChild(h('input', { type: 'text', id: 'dfTitle', value: c.objectName ? c.objectName + ': ' : '' }));
    el.appendChild(h('label', { class: 'f', for: 'dfSev', text: 'Severity' }));
    el.appendChild(h('select', { id: 'dfSev' }, ['High', 'Critical', 'Medium', 'Low'].map(function (s) { return h('option', { value: s, text: s }); })));
    el.appendChild(h('label', { class: 'f', for: 'dfDesc', text: 'What is wrong' }));
    el.appendChild(h('textarea', { id: 'dfDesc' }));
    el.appendChild(h('label', { class: 'f', for: 'dfSteps', text: 'Steps to reproduce' }));
    el.appendChild(h('textarea', { id: 'dfSteps', value: rec.steps.map(function (s, i) { return (i + 1) + '. ' + (s.action === 'set' ? 'Set ' + s.label + ' = ' + s.value : 'Click ' + s.label); }).join('\n') }));
    el.appendChild(h('div', { class: 'actions' }, [h('label', {}, [h('input', { type: 'checkbox', id: 'dfShot', checked: true }), ' Attach a screenshot'])]));
    var out = h('div');
    el.appendChild(h('div', { class: 'actions' }, [
      h('button', { class: 'btn primary', text: 'Create defect', disabled: state.cfg.source !== 'server', onclick: function () { raise(false, out); } }),
      h('button', { class: 'btn', text: 'Download JSON', onclick: function () { raise(true, out); } })
    ]));
    el.appendChild(out);
    function prefill() {
      var r = failing.find(function (x) { return x.rule_id === rs.value; });
      if (!r) return;
      $('dfTitle').value = (c.objectName ? c.objectName + ': ' : '') + r.title;
      $('dfSev').value = r.severity;
      var lines = arr(r.hits).filter(function (x) { return x.line; }).map(function (x) { return x.line; });
      $('dfDesc').value = r.message + (lines.length ? '\nLines: ' + lines.join(', ') : '') + (r.fix ? '\nSuggested fix: ' + r.fix : '');
    }
  }

  async function raise(asFile, out) {
    var c = context() || {};
    var p = {
      target: $('dfTarget').value, title: $('dfTitle').value.trim(), rule_id: $('dfRule').value || null, severity: $('dfSev').value,
      description: $('dfDesc').value.trim(), steps: $('dfSteps').value.trim(),
      context: { host: c.host, env: state.cfg.env ? state.cfg.env.type : null, pageType: c.pageType, objectType: c.objectType, objectName: c.objectName, url: state.tab ? state.tab.url : null, packVersions: state.cfg.effective.versions }
    };
    clear(out);
    if (p.title.length < 5) return out.appendChild(h('div', { class: 'result err', text: 'Give the defect a title.' }));
    if (asFile) { CPQ360Dom.download(CPQ360Dom.safeName('defect ' + p.title) + '.json', p); return; }
    try {
      var r = await sw({ type: 'raiseDefect', payload: p, withScreenshot: $('dfShot').checked, windowId: state.tab && state.tab.windowId });
      out.appendChild(h('div', { class: 'result ok' }, ['Created ' + (r.key || r.id || '') + ' (' + (r.status || 'created') + '). ', r.url ? h('a', { href: r.url, target: '_blank', rel: 'noopener', text: 'Open' }) : null]));
    } catch (e) { out.appendChild(h('div', { class: 'result err', text: e.message })); }
  }

  // ---------------------------------------------------------------- rules
  function renderRules(el) {
    var cfg = state.cfg, eff = cfg.effective;
    el.appendChild(h('h2', { text: 'Active rule packs' }));
    el.appendChild(h('dl', { class: 'kv' }, Object.keys(eff.versions).reduce(function (acc, k) {
      var v = (cfg.validation || []).find(function (x) { return x.layer === k; });
      return acc.concat([h('dt', { text: k }), h('dd', { text: eff.versions[k] + (v && !v.ok ? ' (invalid, not applied)' : '') })]);
    }, [])));
    el.appendChild(h('p', { class: 'small muted', text: 'Source: ' + cfg.source + ' · refreshed ' + new Date(cfg.fetchedAt).toLocaleString() }));
    (cfg.validation || []).forEach(function (v) {
      if (v.ok && !v.warnings.length) return;
      el.appendChild(h('div', { class: 'item small' }, [h('b', { text: v.layer + ' ' + v.version + ': ' }),
        h('ul', {}, v.errors.map(function (e) { return h('li', { text: e.path + ' ' + e.msg }); }).concat(v.warnings.map(function (w) { return h('li', { class: 'muted', text: w.path + ' ' + w.msg }); })))]));
    });
    if (eff.notices && eff.notices.length) {
      el.appendChild(h('h2', { text: 'Notices' }));
      el.appendChild(h('ul', { class: 'small' }, eff.notices.map(function (n) { return h('li', { text: n.rule_id + ' (' + n.layer + '): ' + n.msg }); })));
    }
    el.appendChild(h('h2', { text: 'Thresholds' }));
    el.appendChild(h('dl', { class: 'kv' }, Object.keys(eff.thresholds).reduce(function (acc, k) {
      return acc.concat([h('dt', { text: k }), h('dd', { text: eff.thresholds[k] + ' (' + eff.thresholdSource[k] + ')' })]);
    }, [])));
    el.appendChild(h('h2', { text: eff.rules.length + ' rules' }));
    var q = h('input', { type: 'text', placeholder: 'Filter by ID, title or family', oninput: function () { draw(); } });
    var kind = h('select', { onchange: function () { draw(); } }, [
      h('option', { value: '', text: 'All rules' }), h('option', { value: 'live', text: 'Checked live in the browser' }),
      h('option', { value: 'assessment', text: 'Decided by the CPQ 360 assessment' }), h('option', { value: 'scenario', text: 'Need a recorded scenario' }),
      h('option', { value: 'manual', text: 'Need a reviewer record' })]);
    el.appendChild(h('div', { class: 'actions' }, [kind]));
    el.appendChild(q);
    var list = h('div');
    el.appendChild(list);
    function draw() {
      clear(list);
      var f = q.value.trim().toLowerCase();
      var LIVE = { pattern: 1, ast_query: 1, metric: 1, metadata: 1, dom: 1, composite: 1 };
      eff.rules.filter(function (r) {
        var t = r.detector && r.detector.type;
        if (kind.value === 'live' && !LIVE[t]) return false;
        if (kind.value && kind.value !== 'live' && t !== kind.value) return false;
        return !f || (r.id + ' ' + r.title + ' ' + (r.family || '')).toLowerCase().indexOf(f) >= 0;
      }).slice(0, 400).forEach(function (r) {
        var c = r.catalogue || {};
        list.appendChild(h('div', { class: 'item' }, [
          h('div', { class: 'row' }, [sevBadge(r.severity), h('span', { class: 'rid', text: r.id }), h('span', { class: 'tag', text: r.enforcement }), h('span', { class: 'tag', text: r.evaluation }),
            h('span', { class: 'tag', text: r.detector && r.detector.type }), r.status !== 'active' ? h('span', { class: 'tag', text: r.status }) : null, h('span', { class: 'tag right', text: r._source.rule })]),
          h('div', { class: 'msg', text: r.title }),
          r._overrides ? h('div', { class: 'small muted', text: r._overrides.map(function (o) { return 'Override (' + o.layer + '): ' + Object.keys(o.set).join(', ') + (o.expires ? ' until ' + o.expires : '') + (o.justification ? ' · ' + o.justification : ''); }).join(' | ') }) : null,
          h('details', {}, [h('summary', { text: 'Details' }),
            c.method ? h('p', { text: 'Method: ' + c.method + (LIVE[r.detector && r.detector.type] ? ' · checked live in the browser' : r.detector && r.detector.type === 'assessment' ? ' · decided by the CPQ 360 assessment' : '') }) : null,
            c.fail_when ? h('p', { text: 'Fails when: ' + c.fail_when }) : (r.why ? h('p', { text: r.why }) : null),
            c.evidence ? h('p', { text: 'Evidence: ' + c.evidence }) : null,
            r.fix ? h('p', { text: 'Fix: ' + r.fix }) : null,
            c.related && c.related.length ? h('p', { text: 'Related: ' + c.related.join(', ') }) : null,
            (c.sources || []).length ? h('p', {}, ['Source: '].concat(c.sources.map(function (sr, i) {
              return h('span', {}, [i ? ', ' : '', /^https:\/\//.test(sr.url) ? h('a', { href: sr.url, target: '_blank', rel: 'noopener', text: sr.label }) : sr.label]);
            }))) : (r.source ? h('p', { class: 'muted', text: 'Source: ' + r.source }) : null)
          ])
        ]));
      });
    }
    draw();
  }

  // ---------------------------------------------------------------- actions
  async function act(type, payload) {
    try { await sw(Object.assign({ type: type }, payload)); await load(); }
    catch (e) { banner(e.message, 'err'); }
  }

  $('btnSettings').addEventListener('click', function () { chrome.runtime.openOptionsPage(); });
  $('btnWorkbench').addEventListener('click', async function () {
    var c = context();
    var text = null;
    if (state.tab && c && c.editor) { try { var r = await sw({ type: 'editor:get', tabId: state.tab.id }); text = r && r.ok ? r.text : null; } catch (e) { } }
    sw({ type: 'workbench:open', tabId: state.tab && state.tab.id, text: text, context: c || null }).catch(function (e) { banner(e.message, 'err'); });
  });
  $('btnRefresh').addEventListener('click', async function () { state.dataKey = null; try { await sw({ type: 'refreshConfig' }); } catch (e) { } load(); });
  $('btnHelp').addEventListener('click', function () {
    var hp = $('help'); hp.hidden = !hp.hidden; $('btnHelp').setAttribute('aria-expanded', String(!hp.hidden));
  });

  var reloadTimer;
  function soon() { clearTimeout(reloadTimer); reloadTimer = setTimeout(load, 150); }
  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg) return;
    if (msg.type === 'configChanged') { state.dataKey = null; soon(); }
    if (msg.type === 'tabStateChanged' || msg.type === 'recorderChanged') {
      if (!state.tab || msg.tabId === state.tab.id) {
        // Do not wipe a form the user is typing in; refresh only non-form tabs live.
        if (state.current === 'evidence' || state.current === 'defect') { if (msg.type === 'recorderChanged') refreshStepsOnly(); }
        else soon();
      }
    }
  });
  async function refreshStepsOnly() {
    var ts = await sw({ type: 'getTabState', tabId: pinnedTab }).catch(function () { return null; });
    if (!ts) return;
    state.recorder = ts.recorder; state.tabState = ts.state;
    if (state.current === 'evidence') {
      // keep form values while redrawing
      var keep = { why: $('evWhy') && $('evWhy').value, ref: $('evRef') && $('evRef').value, ids: Array.prototype.map.call(document.querySelectorAll('#evRules input:checked'), function (i) { return i.value; }) };
      renderEvidence(clear($('p-evidence')));
      if (keep.why) $('evWhy').value = keep.why;
      if (keep.ref) $('evRef').value = keep.ref;
      keep.ids.forEach(function (id) { var cb = document.querySelector('#evRules input[value="' + CSS.escape(id) + '"]'); if (cb) cb.checked = true; });
    }
  }
  chrome.tabs.onActivated.addListener(function () { if (pinnedTab) return; state.dataKey = null; soon(); });
  chrome.tabs.onUpdated.addListener(function (id, info) { if (state.tab && id === state.tab.id && info.status === 'complete') soon(); });
  load();
})();

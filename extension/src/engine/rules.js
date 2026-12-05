/*
 * CPQ 360 Assist - declarative guardrail engine.
 *
 * Guardrails are data. A rule pack lists rules; each rule names one built-in
 * detector type and its parameters. This file validates packs, merges the three
 * layers (baseline -> customer -> project) and evaluates rules against a target
 * (BML text, a script, page metadata or the live page).
 *
 * Adding or changing a rule never needs a change here. Only a new detector TYPE does.
 * The Python port (server/cpq360_ext/rules.py) mirrors this file; tests/vectors keep
 * them in step.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./bml.js'));
  else root.CPQ360Rules = factory(root.CPQ360Bml);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Bml) {
  'use strict';

  var ENGINE_VERSION = '1.0.0';
  var LAYERS = ['baseline', 'customer', 'project'];
  var SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];
  var SEVERITY_RANK = { Critical: 4, High: 3, Medium: 2, Low: 1 };
  var ENFORCEMENTS = ['inform', 'warn', 'gate'];
  var ENFORCEMENT_RANK = { inform: 1, warn: 2, gate: 3 };
  var EVALUATIONS = ['Auto', 'Hybrid', 'Scenario', 'Manual'];
  var STATUSES = ['draft', 'review', 'approved', 'active', 'retired', 'disabled'];
  var PERSONAS = ['developer', 'tester', 'analyst', 'sales', 'admin'];
  var OPERATORS = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'];
  var META_OPERATORS = OPERATORS.concat(['in', 'not_in', 'exists', 'missing', 'regex', 'not_regex']);
  var TARGET_KINDS = ['bml', 'script', 'css', 'html', 'template'];
  var ID_RE = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$/;
  var MAX_HITS = 200;
  var MAX_TEXT = 500000;
  var NOT_FOUND = 'required condition not found';

  // Parameters each detector type accepts. Anything else is rejected, so a pack
  // can never smuggle executable content in.
  var DETECTORS = {
    pattern: { required: ['regex'], optional: ['flags', 'targets', 'max_hits', 'code_only'] },
    ast_query: { required: ['node'], optional: ['name_in', 'name_regex', 'inside', 'assign_to_regex', 'value_regex', 'gt', 'gte', 'lt', 'lte', 'depth_gt'] },
    metric: { required: ['metric', 'operator'], optional: ['value', 'threshold_ref'] },
    metadata: { required: ['object', 'field', 'operator'], optional: ['value', 'threshold_ref', 'name_field'] },
    dependency: { required: ['relation'], optional: ['count_gt', 'threshold_ref'] },
    dom: { required: ['selector_ref', 'condition'], optional: ['text_regex'] },
    composite: { required: [], optional: ['all', 'any', 'not'] },
    scenario: { required: ['steps'], optional: ['expected'] },
    manual: { required: [], optional: ['evidence_needed'] },
    assessment: { required: [], optional: ['evidence_needed'] }
  };
  var AST_NODES = ['call', 'numeric_literal', 'string_literal', 'loop'];
  var METRICS = ['lines', 'lines_total', 'complexity', 'nesting', 'length_chars', 'p50_ms', 'p95_ms', 'p99_ms', 'ms_per_line', 'error_rate'];
  var SERVER_ONLY = { dependency: 1, scenario: 1, manual: 1, assessment: 1 };
  // Detector types that can decide a rule from the open page or code (used for live checks).
  var LIVE = { pattern: 1, ast_query: 1, metric: 1, metadata: 1, dom: 1, composite: 1 };
  function isLive(rule) {
    var d = rule && rule.detector;
    if (!d || !LIVE[d.type]) return false;
    if (d.type !== 'composite') return true;
    var subs = d.all || d.any || (d.not ? [d.not] : []);
    return subs.every(function (x) { return isLive({ detector: x }); });
  }

  /** Blank comments and string contents (line numbers and lengths kept), as CPQ 360 does before regex checks. */
  function stripCode(src) {
    var out = '', i = 0, n = src.length, c, q;
    while (i < n) {
      c = src[i];
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') { out += ' '; i++; } continue; }
      if (c === '/' && src[i + 1] === '*') {
        out += '  '; i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
        if (i < n) { out += '  '; i += 2; }
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        q = c; out += c; i++;
        while (i < n && src[i] !== q) {
          if (src[i] === '\\' && i + 1 < n) { out += ' ' + (src[i + 1] === '\n' ? '\n' : ' '); i += 2; continue; }
          out += src[i] === '\n' ? '\n' : ' '; i++;
        }
        if (i < n) { out += q; i++; }
        continue;
      }
      out += c; i++;
    }
    return out;
  }

  // ---------------------------------------------------------------- helpers
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
  function today(now) { return (now ? new Date(now) : new Date()).toISOString().slice(0, 10); }

  function unsafeRegexReason(src) {
    if (typeof src !== 'string' || !src.length) return 'must be a non-empty string';
    if (src.length > 500) return 'is longer than 500 characters';
    if (/\\[1-9]/.test(src)) return 'uses a back-reference (not allowed: slow matching)';
    if (/\(\?[imsx]+\)/.test(src)) return 'uses inline flags; use the "flags" field instead';
    if (/\(\?</.test(src)) return 'uses look-behind or named groups (not portable)';
    if (/\(\?>/.test(src)) return 'uses atomic groups (not portable)';
    if (/(^|[^\\])[*+?}]\+/.test(src)) return 'uses possessive quantifiers (not portable)';
    // nested quantifier: a group that contains + or * and is itself quantified
    if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(src)) return 'nests quantifiers (catastrophic backtracking risk)';
    try { new RegExp(src); } catch (e) { return 'does not compile: ' + e.message; }
    return null;
  }

  function buildRegex(src, flags, global) {
    var f = (flags || '').replace(/[^im]/g, '');
    if (global) f += 'g';
    return new RegExp(src, f);
  }

  function trimWs(x) { return String(x).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ''); }

  function lineOf(text, index) {
    var line = 1;
    for (var i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
  }

  function compare(a, op, b) {
    switch (op) {
      case 'gt': return a > b;
      case 'gte': return a >= b;
      case 'lt': return a < b;
      case 'lte': return a <= b;
      case 'eq': return a === b || String(a) === String(b);
      case 'ne': return !(a === b || String(a) === String(b));
    }
    return false;
  }

  function getPath(obj, path) {
    var parts = String(path).split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  // ---------------------------------------------------------------- validation
  function validateDetector(det, path, errors, thresholdNames) {
    if (!isObj(det)) { errors.push({ path: path, msg: 'detector must be an object' }); return; }
    var spec = DETECTORS[det.type];
    if (!spec) { errors.push({ path: path + '.type', msg: 'unknown detector type "' + det.type + '" (allowed: ' + Object.keys(DETECTORS).join(', ') + ')' }); return; }
    var allowed = ['type'].concat(spec.required, spec.optional);
    Object.keys(det).forEach(function (k) {
      if (allowed.indexOf(k) < 0) errors.push({ path: path + '.' + k, msg: 'parameter "' + k + '" is not allowed for detector "' + det.type + '"' });
    });
    spec.required.forEach(function (k) {
      if (det[k] === undefined || det[k] === null || det[k] === '') errors.push({ path: path + '.' + k, msg: 'required for detector "' + det.type + '"' });
    });
    function checkNum(k) {
      var v = det[k];
      if (v === undefined) return;
      if (isObj(v)) {
        if (typeof v.threshold_ref !== 'string') errors.push({ path: path + '.' + k, msg: 'must be a number or {threshold_ref}' });
        else if (thresholdNames && thresholdNames.indexOf(v.threshold_ref) < 0) errors.push({ path: path + '.' + k, msg: 'threshold "' + v.threshold_ref + '" is not defined' });
      } else if (typeof v !== 'number') errors.push({ path: path + '.' + k, msg: 'must be a number or {threshold_ref}' });
    }
    function checkRegex(k) {
      if (det[k] === undefined) return;
      var r = unsafeRegexReason(det[k]);
      if (r) errors.push({ path: path + '.' + k, msg: 'regex ' + r });
    }
    if (det.threshold_ref !== undefined && thresholdNames && thresholdNames.indexOf(det.threshold_ref) < 0) {
      errors.push({ path: path + '.threshold_ref', msg: 'threshold "' + det.threshold_ref + '" is not defined' });
    }
    switch (det.type) {
      case 'pattern':
        checkRegex('regex');
        if (det.flags !== undefined && !/^[im]*$/.test(det.flags)) errors.push({ path: path + '.flags', msg: 'flags may only contain i and m' });
        if (det.code_only !== undefined && typeof det.code_only !== 'boolean') errors.push({ path: path + '.code_only', msg: 'must be true or false' });
        if (det.targets !== undefined && (!Array.isArray(det.targets) || det.targets.some(function (t) { return TARGET_KINDS.indexOf(t) < 0; })))
          errors.push({ path: path + '.targets', msg: 'targets must be a list of: ' + TARGET_KINDS.join(', ') });
        break;
      case 'ast_query':
        if (AST_NODES.indexOf(det.node) < 0) errors.push({ path: path + '.node', msg: 'node must be one of: ' + AST_NODES.join(', ') });
        checkRegex('name_regex'); checkRegex('assign_to_regex'); checkRegex('value_regex');
        if (det.inside !== undefined && det.inside !== 'loop') errors.push({ path: path + '.inside', msg: 'inside must be "loop"' });
        if (det.name_in !== undefined && !Array.isArray(det.name_in)) errors.push({ path: path + '.name_in', msg: 'must be a list' });
        ['gt', 'gte', 'lt', 'lte', 'depth_gt'].forEach(checkNum);
        break;
      case 'metric':
        if (METRICS.indexOf(det.metric) < 0) errors.push({ path: path + '.metric', msg: 'metric must be one of: ' + METRICS.join(', ') });
        if (OPERATORS.indexOf(det.operator) < 0) errors.push({ path: path + '.operator', msg: 'operator must be one of: ' + OPERATORS.join(', ') });
        if (det.value === undefined && det.threshold_ref === undefined) errors.push({ path: path, msg: 'metric needs value or threshold_ref' });
        break;
      case 'metadata':
        if (META_OPERATORS.indexOf(det.operator) < 0) errors.push({ path: path + '.operator', msg: 'operator must be one of: ' + META_OPERATORS.join(', ') });
        if ((det.operator === 'regex' || det.operator === 'not_regex')) checkRegex('value');
        break;
      case 'dom':
        if (['exists', 'absent', 'text_matches'].indexOf(det.condition) < 0) errors.push({ path: path + '.condition', msg: 'condition must be exists, absent or text_matches' });
        if (det.condition === 'text_matches') { if (!det.text_regex) errors.push({ path: path + '.text_regex', msg: 'required when condition is text_matches' }); else checkRegex('text_regex'); }
        break;
      case 'composite':
        var parts = ['all', 'any', 'not'].filter(function (k) { return det[k] !== undefined; });
        if (parts.length !== 1) errors.push({ path: path, msg: 'composite needs exactly one of all, any, not' });
        if (det.all) (Array.isArray(det.all) ? det.all : []).forEach(function (d, i) { validateDetector(d, path + '.all[' + i + ']', errors, thresholdNames); });
        if (det.any) (Array.isArray(det.any) ? det.any : []).forEach(function (d, i) { validateDetector(d, path + '.any[' + i + ']', errors, thresholdNames); });
        if (det.not) validateDetector(det.not, path + '.not', errors, thresholdNames);
        if ((det.all && !Array.isArray(det.all)) || (det.any && !Array.isArray(det.any))) errors.push({ path: path, msg: 'all/any must be lists' });
        break;
      case 'scenario':
        if (!Array.isArray(det.steps) || !det.steps.length) errors.push({ path: path + '.steps', msg: 'must be a non-empty list of steps' });
        break;
      case 'dependency':
        if (['fan_in', 'fan_out', 'cycle', 'orphan'].indexOf(det.relation) < 0) errors.push({ path: path + '.relation', msg: 'relation must be fan_in, fan_out, cycle or orphan' });
        checkNum('count_gt');
        break;
    }
  }

  /**
   * validatePack(pack, opts) -> {ok, errors, warnings}
   * opts.knownThresholds: threshold names defined by lower layers (for cross-layer refs).
   */
  function validatePack(pack, opts) {
    opts = opts || {};
    var errors = [], warnings = [];
    if (!isObj(pack)) return { ok: false, errors: [{ path: '', msg: 'pack must be an object' }], warnings: warnings };
    if (LAYERS.indexOf(pack.layer) < 0) errors.push({ path: 'layer', msg: 'layer must be one of: ' + LAYERS.join(', ') });
    if (pack.version !== undefined && typeof pack.version !== 'string' && typeof pack.version !== 'number') errors.push({ path: 'version', msg: 'must be a string or number' });
    var thresholds = isObj(pack.thresholds) ? pack.thresholds : {};
    if (pack.thresholds !== undefined && !isObj(pack.thresholds)) errors.push({ path: 'thresholds', msg: 'must be an object' });
    Object.keys(thresholds).forEach(function (k) {
      if (typeof thresholds[k] !== 'number') errors.push({ path: 'thresholds.' + k, msg: 'must be a number' });
    });
    var globalNames = Object.keys(thresholds).concat(opts.knownThresholds || []);
    var rules = pack.rules === undefined ? [] : pack.rules;
    if (!Array.isArray(rules)) { errors.push({ path: 'rules', msg: 'must be a list' }); rules = []; }
    var seen = {};
    rules.forEach(function (r, i) {
      var p = 'rules[' + i + ']';
      if (!isObj(r)) { errors.push({ path: p, msg: 'rule must be an object' }); return; }
      if (typeof r.id !== 'string' || !ID_RE.test(r.id)) errors.push({ path: p + '.id', msg: 'id must look like ABC-123 or CUS-PRC-014' });
      else if (seen[r.id]) errors.push({ path: p + '.id', msg: 'duplicate id ' + r.id });
      else seen[r.id] = true;
      if (!r.title) errors.push({ path: p + '.title', msg: 'required' });
      if (SEVERITIES.indexOf(r.severity) < 0) errors.push({ path: p + '.severity', msg: 'must be one of: ' + SEVERITIES.join(', ') });
      if (r.enforcement !== undefined && ENFORCEMENTS.indexOf(r.enforcement) < 0) errors.push({ path: p + '.enforcement', msg: 'must be one of: ' + ENFORCEMENTS.join(', ') });
      if (r.evaluation !== undefined && EVALUATIONS.indexOf(r.evaluation) < 0) errors.push({ path: p + '.evaluation', msg: 'must be one of: ' + EVALUATIONS.join(', ') });
      if (r.status !== undefined && STATUSES.indexOf(r.status) < 0) errors.push({ path: p + '.status', msg: 'must be one of: ' + STATUSES.join(', ') });
      if (r.personas !== undefined && (!Array.isArray(r.personas) || r.personas.some(function (x) { return PERSONAS.indexOf(x) < 0; })))
        errors.push({ path: p + '.personas', msg: 'must be a list of: ' + PERSONAS.join(', ') });
      if (r.thresholds !== undefined) {
        if (!isObj(r.thresholds)) errors.push({ path: p + '.thresholds', msg: 'must be an object' });
        else Object.keys(r.thresholds).forEach(function (k) { if (typeof r.thresholds[k] !== 'number') errors.push({ path: p + '.thresholds.' + k, msg: 'must be a number' }); });
      }
      if (!r.message) errors.push({ path: p + '.message', msg: 'required (shown to users)' });
      if (!r.fix) warnings.push({ path: p + '.fix', msg: 'no fix text; users will not see how to resolve it' });
      if (r.applies_to !== undefined && !isObj(r.applies_to)) errors.push({ path: p + '.applies_to', msg: 'must be an object' });
      var names = globalNames.concat(isObj(r.thresholds) ? Object.keys(r.thresholds) : []);
      validateDetector(r.detector, p + '.detector', errors, names);
      if (r.messages !== undefined && !isObj(r.messages)) errors.push({ path: p + '.messages', msg: 'must map language codes to {message, why, fix}' });
    });
    var overrides = pack.overrides === undefined ? [] : pack.overrides;
    if (!Array.isArray(overrides)) { errors.push({ path: 'overrides', msg: 'must be a list' }); overrides = []; }
    if (pack.layer === 'baseline' && overrides.length) errors.push({ path: 'overrides', msg: 'the baseline layer cannot carry overrides' });
    overrides.forEach(function (o, i) {
      var p = 'overrides[' + i + ']';
      if (!isObj(o) || typeof o.rule_id !== 'string') { errors.push({ path: p + '.rule_id', msg: 'required' }); return; }
      if (!isObj(o.set) || !Object.keys(o.set).length) { errors.push({ path: p + '.set', msg: 'must set at least one field' }); return; }
      var allowedSet = ['severity', 'enforcement', 'status', 'thresholds', 'personas', 'message', 'fix'];
      Object.keys(o.set).forEach(function (k) { if (allowedSet.indexOf(k) < 0) errors.push({ path: p + '.set.' + k, msg: 'field cannot be overridden' }); });
      if (o.set.severity !== undefined && SEVERITIES.indexOf(o.set.severity) < 0) errors.push({ path: p + '.set.severity', msg: 'invalid severity' });
      if (o.set.enforcement !== undefined && ENFORCEMENTS.indexOf(o.set.enforcement) < 0) errors.push({ path: p + '.set.enforcement', msg: 'invalid enforcement' });
      if (o.set.status !== undefined && ['active', 'disabled'].indexOf(o.set.status) < 0) errors.push({ path: p + '.set.status', msg: 'override status may only be active or disabled' });
      var weakens = o.set.status === 'disabled' || o.set.severity !== undefined || o.set.enforcement !== undefined;
      if (weakens) {
        if (!o.justification || String(o.justification).trim().length < 10) errors.push({ path: p + '.justification', msg: 'a justification of at least 10 characters is required to disable or change a rule' });
        if (!o.expires || !/^\d{4}-\d{2}-\d{2}$/.test(o.expires)) errors.push({ path: p + '.expires', msg: 'an expiry date (YYYY-MM-DD) is required to disable or change a rule' });
      }
    });
    if (pack.layer === 'baseline' && rules.some(function (r) { return r && r.id && /^CUS-/.test(r.id); }))
      warnings.push({ path: 'rules', msg: 'baseline pack contains CUS- rules; customer rules normally live in the customer layer' });
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  // ---------------------------------------------------------------- merge
  /**
   * mergePacks(packs, opts) -> effective rule set
   * packs: any order; merged baseline -> customer -> project.
   * A customer may add rules and override baseline fields; it may not redefine a
   * baseline rule. Overrides past their expiry date are ignored (reported).
   */
  function mergePacks(packs, opts) {
    opts = opts || {};
    var now = today(opts.now);
    var ordered = (packs || []).filter(Boolean).slice().sort(function (a, b) { return LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer); });
    var rules = {}, order = [], thresholds = {}, thresholdSource = {}, versions = {}, notices = [];
    ordered.forEach(function (pack) {
      versions[pack.layer] = pack.version != null ? String(pack.version) : '0';
      Object.keys(pack.thresholds || {}).forEach(function (k) { thresholds[k] = pack.thresholds[k]; thresholdSource[k] = pack.layer; });
      (pack.rules || []).forEach(function (r) {
        if (rules[r.id]) {
          if (rules[r.id]._source.rule === 'baseline' && pack.layer !== 'baseline') {
            notices.push({ rule_id: r.id, layer: pack.layer, msg: 'cannot redefine a baseline rule; use an override' });
            return;
          }
        } else order.push(r.id);
        var e = clone(r);
        e.enforcement = e.enforcement || 'warn';
        e.evaluation = e.evaluation || 'Auto';
        e.status = e.status || 'active';
        e.thresholds = e.thresholds || {};
        e._source = { rule: pack.layer, severity: pack.layer, enforcement: pack.layer, status: pack.layer, thresholds: {} };
        Object.keys(e.thresholds).forEach(function (k) { e._source.thresholds[k] = pack.layer; });
        rules[r.id] = e;
      });
      (pack.overrides || []).forEach(function (o) {
        var target = rules[o.rule_id];
        if (!target) { notices.push({ rule_id: o.rule_id, layer: pack.layer, msg: 'override for unknown rule ignored' }); return; }
        if (o.expires && o.expires < now) { notices.push({ rule_id: o.rule_id, layer: pack.layer, msg: 'override expired on ' + o.expires + ' and was ignored' }); return; }
        Object.keys(o.set).forEach(function (k) {
          if (k === 'thresholds') {
            Object.keys(o.set.thresholds || {}).forEach(function (t) { target.thresholds[t] = o.set.thresholds[t]; target._source.thresholds[t] = pack.layer; });
          } else {
            target[k] = clone(o.set[k]);
            target._source[k] = pack.layer;
          }
        });
        target._overrides = (target._overrides || []).concat([{ layer: pack.layer, set: o.set, justification: o.justification || null, expires: o.expires || null, by: o.by || null }]);
      });
    });
    return {
      engine: ENGINE_VERSION,
      versions: versions,
      thresholds: thresholds,
      thresholdSource: thresholdSource,
      rules: order.map(function (id) { return rules[id]; }),
      notices: notices
    };
  }

  // ---------------------------------------------------------------- evaluation
  function resolveNum(v, rule, effective) {
    if (isObj(v) && v.threshold_ref) return resolveThreshold(v.threshold_ref, rule, effective);
    return v;
  }
  function resolveThreshold(name, rule, effective) {
    if (rule.thresholds && rule.thresholds[name] !== undefined) return rule.thresholds[name];
    if (effective && effective.thresholds && effective.thresholds[name] !== undefined) return effective.thresholds[name];
    return undefined;
  }

  function factsFor(target) {
    if (target._facts) return target._facts;
    var f = target.kind === 'bml' || target.kind === undefined ? Bml.analyse(target.text || '') : { lines: 0, lines_total: 0, complexity: 0, nesting: 0, nesting_line: 0, calls: [], numbers: [], strings: [], loops: [] };
    if (target.kind && target.kind !== 'bml' && target.text) {
      var t = String(target.text);
      f.lines_total = t.length ? t.split('\n').length : 0;
      f.lines = t.split('\n').filter(function (l) { return l.trim().length > 0; }).length;
    }
    f.length_chars = String(target.text || '').length;
    var m = target.metrics || {};
    Object.keys(m).forEach(function (k) { f[k] = m[k]; });
    target._facts = f;
    return f;
  }

  function runDetector(det, rule, target, ctx, effective) {
    // returns {hits:[{line, detail}]} or {unsupported:true, reason}
    var hits = [];
    var facts;
    switch (det.type) {
      case 'pattern': {
        var kinds = det.targets || ['bml'];
        if (kinds.indexOf(target.kind || 'bml') < 0) return { hits: [] };
        var raw = String(target.text || '').slice(0, MAX_TEXT);
        var text = raw;
        if (det.code_only && (target.kind || 'bml') !== 'html' && (target.kind || 'bml') !== 'template' && (target.kind || 'bml') !== 'css') text = stripCode(raw);
        var re = buildRegex(det.regex, det.flags, true);
        var max = Math.min(det.max_hits || MAX_HITS, MAX_HITS);
        var m;
        while ((m = re.exec(text)) !== null) {
          // match on the stripped text, show the original (same offsets)
          hits.push({ line: lineOf(text, m.index), detail: trimWs(raw.substr(m.index, m[0].length).slice(0, 120)) });
          if (m[0].length === 0) re.lastIndex++;
          if (hits.length >= max) break;
        }
        return { hits: hits };
      }
      case 'ast_query': {
        if ((target.kind || 'bml') !== 'bml') return { hits: [] };
        facts = factsFor(target);
        var nameRe = det.name_regex ? buildRegex(det.name_regex, 'i') : null;
        var assignRe = det.assign_to_regex ? buildRegex(det.assign_to_regex, 'i') : null;
        var valueRe = det.value_regex ? buildRegex(det.value_regex, 'i') : null;
        var lower = (det.name_in || []).map(function (s) { return String(s).toLowerCase(); });
        function numOk(v) {
          var ok = true;
          ['gt', 'gte', 'lt', 'lte'].forEach(function (op) {
            if (det[op] === undefined) return;
            var lim = resolveNum(det[op], rule, effective);
            if (typeof lim !== 'number' || !compare(v, op, lim)) ok = false;
          });
          return ok;
        }
        if (det.node === 'call') {
          facts.calls.forEach(function (c) {
            if (det.inside === 'loop' && !c.in_loop) return;
            if (lower.length && lower.indexOf(c.name.toLowerCase()) < 0 && lower.indexOf(c.name.split('.').pop().toLowerCase()) < 0) return;
            if (nameRe && !nameRe.test(c.name)) return;
            hits.push({ line: c.line, detail: c.name + '()' + (c.in_loop ? ' inside a loop' : '') });
          });
        } else if (det.node === 'numeric_literal') {
          facts.numbers.forEach(function (n) {
            if (det.inside === 'loop' && !n.in_loop) return;
            if (assignRe && !(n.assign_to && assignRe.test(n.assign_to))) return;
            if (!numOk(n.value)) return;
            hits.push({ line: n.line, detail: (n.assign_to ? n.assign_to + ' = ' : '') + n.value });
          });
        } else if (det.node === 'string_literal') {
          facts.strings.forEach(function (s) {
            if (det.inside === 'loop' && !s.in_loop) return;
            if (assignRe && !(s.assign_to && assignRe.test(s.assign_to))) return;
            if (valueRe && !valueRe.test(s.value)) return;
            hits.push({ line: s.line, detail: '"' + s.value.slice(0, 60) + '"' });
          });
        } else if (det.node === 'loop') {
          var dlim = det.depth_gt !== undefined ? resolveNum(det.depth_gt, rule, effective) : 0;
          facts.loops.forEach(function (l) {
            if (l.depth > dlim) hits.push({ line: l.line, detail: 'loop depth ' + l.depth });
          });
        }
        return { hits: hits.slice(0, MAX_HITS) };
      }
      case 'metric': {
        facts = factsFor(target);
        var val = facts[det.metric];
        if (val === undefined || val === null) return { unsupported: true, reason: 'metric ' + det.metric + ' not available' };
        var lim2 = det.threshold_ref !== undefined ? resolveThreshold(det.threshold_ref, rule, effective) : det.value;
        if (typeof lim2 !== 'number') return { unsupported: true, reason: 'threshold not set' };
        if (compare(val, det.operator, lim2)) {
          var line = det.metric === 'nesting' ? (facts.nesting_line || 1) : (['lines', 'lines_total', 'complexity', 'length_chars'].indexOf(det.metric) >= 0 ? 1 : null);
          hits.push({ line: line, detail: det.metric + ' ' + val + ' (limit ' + lim2 + ')', value: val, limit: lim2 });
        }
        return { hits: hits };
      }
      case 'metadata': {
        var meta = target.metadata && target.metadata[det.object];
        if (meta === undefined) return { unsupported: true, reason: 'no ' + det.object + ' metadata on this page' };
        var items = Array.isArray(meta) ? meta : [meta];
        var expected = det.threshold_ref !== undefined ? resolveThreshold(det.threshold_ref, rule, effective) : det.value;
        items.forEach(function (it, idx) {
          var v = getPath(it, det.field);
          var bad = false;
          switch (det.operator) {
            case 'exists': bad = v !== undefined && v !== null && v !== ''; break;
            case 'missing': bad = v === undefined || v === null || v === ''; break;
            case 'in': bad = Array.isArray(expected) && expected.map(String).indexOf(String(v)) >= 0; break;
            case 'not_in': bad = Array.isArray(expected) && expected.map(String).indexOf(String(v)) < 0; break;
            case 'regex': bad = v != null && buildRegex(expected, 'i').test(String(v)); break;
            case 'not_regex': bad = v == null || !buildRegex(expected, 'i').test(String(v)); break;
            default: bad = v !== undefined && v !== null && compare(typeof expected === 'number' ? Number(v) : v, det.operator, expected);
          }
          if (bad) {
            var nm = it && (it[det.name_field || 'name'] || it.variableName || it.id) || (det.object + '[' + idx + ']');
            hits.push({ line: null, detail: nm + ': ' + det.field + ' = ' + JSON.stringify(v === undefined ? null : v) });
          }
        });
        return { hits: hits.slice(0, MAX_HITS) };
      }
      case 'dom': {
        if (!ctx || typeof ctx.dom !== 'function') return { unsupported: true, reason: 'page checks run only in the browser' };
        var r = ctx.dom(det.selector_ref);
        if (!r || r.unknown) return { unsupported: true, reason: 'selector ' + det.selector_ref + ' not in the selector pack' };
        var failDom = false;
        if (det.condition === 'exists') failDom = !!r.exists;
        else if (det.condition === 'absent') failDom = !r.exists;
        else if (det.condition === 'text_matches') failDom = !!r.exists && buildRegex(det.text_regex, 'i').test(r.text || '');
        if (failDom) hits.push({ line: null, detail: det.selector_ref + ' ' + det.condition });
        return { hits: hits };
      }
      case 'composite': {
        var subs, results;
        if (det.not) {
          var nr = runDetector(det.not, rule, target, ctx, effective);
          if (nr.unsupported) return nr;
          return { hits: nr.hits.length ? [] : [{ line: null, detail: NOT_FOUND }] };
        }
        subs = det.all || det.any || [];
        results = subs.map(function (d) { return runDetector(d, rule, target, ctx, effective); });
        if (results.some(function (x) { return x.unsupported; }) && det.all) return { unsupported: true, reason: 'part of the condition cannot be checked here' };
        var withHits = results.filter(function (x) { return !x.unsupported && x.hits.length; });
        var fire = det.all ? withHits.length === subs.length : withHits.length > 0;
        if (!fire) return { hits: [] };
        withHits.forEach(function (x) { hits = hits.concat(x.hits); });
        // a satisfied "not" condition is context, not a location: keep it only if nothing else matched
        var located = hits.filter(function (h) { return h.detail !== NOT_FOUND; });
        return { hits: (located.length ? located : hits).slice(0, MAX_HITS) };
      }
      default:
        if (SERVER_ONLY[det.type]) return { unsupported: true, reason: det.type + ' rules are decided by CPQ 360 or a reviewer' };
        return { unsupported: true, reason: 'unknown detector ' + det.type };
    }
  }

  function applies(rule, target, ctx) {
    var a = rule.applies_to;
    if (!a) return true;
    ctx = ctx || {};
    if (a.objects && a.objects.length && a.objects.indexOf(target.objectType) < 0) return false;
    if (a.kinds && a.kinds.length && a.kinds.indexOf(target.kind || 'bml') < 0) return false;
    if (a.pages && a.pages.length && ctx.pageType && a.pages.indexOf(ctx.pageType) < 0) return false;
    if (a.ui && a.ui.length && ctx.ui && a.ui.indexOf(ctx.ui) < 0) return false;
    if (a.environments && a.environments.length && ctx.envType && a.environments.indexOf(ctx.envType) < 0) return false;
    return true;
  }

  function fill(template, rule, effective, hit) {
    if (!template) return '';
    var t = String(template);
    if (!hit) t = t.replace(/:?\s*\{(detail|value)\}/g, '');
    return t.replace(/\{([a-z0-9_]+)\}/gi, function (all, name) {
      if (name === 'detail' && hit) return hit.detail;
      if (name === 'value' && hit && hit.value !== undefined) return String(hit.value);
      var t = resolveThreshold(name, rule, effective);
      return t === undefined ? all : String(t);
    });
  }

  function textFor(rule, lang) {
    var loc = lang && rule.messages && rule.messages[lang];
    return {
      message: (loc && loc.message) || rule.message,
      why: (loc && loc.why) || rule.why || '',
      fix: (loc && loc.fix) || rule.fix || ''
    };
  }

  /**
   * evaluate(effective, target, ctx, opts) -> [result]
   * target: {kind:'bml'|'script'|'css'|'html'|'template', objectType, objectName, text, metrics, metadata}
   * ctx:    {pageType, ui, envType, dom(selectorRef)->{exists,text}|{unknown:true}}
   * opts:   {role, lang, includeDraft, onlyIds}
   * result: {rule_id, title, severity, enforcement, evaluation, status, candidate, hits, message, why, fix, reason, source}
   */
  function evaluate(effective, target, ctx, opts) {
    opts = opts || {};
    target = target || {};
    var out = [];
    (effective.rules || []).forEach(function (rule) {
      if (opts.onlyIds && opts.onlyIds.indexOf(rule.id) < 0) return;
      var st = rule.status || 'active';
      if (st === 'disabled' || st === 'retired') return;
      if (st !== 'active' && !opts.includeDraft) return;
      if (opts.role && opts.role !== 'admin' && rule.personas && rule.personas.length && rule.personas.indexOf(opts.role) < 0) return;
      var tx = textFor(rule, opts.lang);
      var base = {
        rule_id: rule.id, title: rule.title, family: rule.family || null, severity: rule.severity,
        enforcement: rule.enforcement || 'warn', evaluation: rule.evaluation || 'Auto',
        why: tx.why, fix: tx.fix, source: rule._source ? rule._source.rule : null, candidate: false, hits: []
      };
      if (!applies(rule, target, ctx)) { base.status = 'NOT_APPLICABLE'; base.message = ''; out.push(base); return; }
      var t0 = Date.now();
      var res;
      try { res = runDetector(rule.detector, rule, target, ctx, effective); }
      catch (e) { res = { unsupported: true, reason: 'rule error: ' + e.message }; }
      base.ms = Date.now() - t0;
      if (res.unsupported) { base.status = 'NOT_TESTED'; base.reason = res.reason; base.message = fill(tx.message, rule, effective); out.push(base); return; }
      base.hits = res.hits.map(function (h) { return { line: h.line, detail: h.detail, message: fill(tx.message, rule, effective, h) }; });
      if (res.hits.length) {
        if (rule.evaluation === 'Hybrid') { base.status = 'NOT_TESTED'; base.candidate = true; base.reason = 'candidate - confirm by scenario'; }
        else if (rule.evaluation === 'Scenario' || rule.evaluation === 'Manual') { base.status = 'NOT_TESTED'; base.candidate = true; base.reason = 'decided by a reviewer'; }
        else base.status = 'FAIL';
      } else {
        // Hybrid with no static candidate passes (as CPQ 360 reports it); Scenario/Manual are never auto-decided.
        base.status = (rule.evaluation === 'Scenario' || rule.evaluation === 'Manual') ? 'NOT_TESTED' : 'PASS';
        if (base.status === 'NOT_TESTED') base.reason = 'needs a scenario or reviewer record';
      }
      base.message = base.hits.length ? base.hits[0].message : fill(tx.message, rule, effective);
      out.push(base);
    });
    return out;
  }

  function summarize(results) {
    var s = { PASS: 0, FAIL: 0, NOT_TESTED: 0, NOT_APPLICABLE: 0, candidates: 0, bySeverity: { Critical: 0, High: 0, Medium: 0, Low: 0 }, gateFails: 0 };
    results.forEach(function (r) {
      s[r.status] = (s[r.status] || 0) + 1;
      if (r.candidate) s.candidates++;
      if (r.status === 'FAIL') { s.bySeverity[r.severity]++; if (r.enforcement === 'gate') s.gateFails++; }
    });
    var decided = s.PASS + s.FAIL;
    s.passRate = decided ? Math.round(1000 * s.PASS / decided) / 10 : null;
    s.coverage = (decided + s.NOT_TESTED) ? Math.round(1000 * decided / (decided + s.NOT_TESTED)) / 10 : null;
    s.readiness = s.bySeverity.Critical > 0 ? 'BLOCKED' : (s.FAIL > 0 || s.NOT_TESTED > 0 ? 'PENDING' : 'READY');
    return s;
  }

  /** Policy counters (DEV-02): value vs limit with amber at 80%. */
  function counters(effective, facts) {
    var defs = [
      { key: 'lines', label: 'Lines', threshold: 'bml_max_lines' },
      { key: 'complexity', label: 'Complexity', threshold: 'bml_max_complexity' },
      { key: 'nesting', label: 'Nesting', threshold: 'bml_max_nesting' }
    ];
    return defs.map(function (d) {
      var limit = effective.thresholds ? effective.thresholds[d.threshold] : undefined;
      var value = facts[d.key] || 0;
      var state = 'ok';
      if (typeof limit === 'number') {
        if (value > limit) state = 'red';
        else if (value >= 0.8 * limit) state = 'amber';
      }
      return { key: d.key, label: d.label, value: value, limit: limit === undefined ? null : limit, state: state, source: effective.thresholdSource ? effective.thresholdSource[d.threshold] || null : null };
    });
  }

  return {
    ENGINE_VERSION: ENGINE_VERSION,
    DETECTORS: Object.keys(DETECTORS),
    SEVERITY_RANK: SEVERITY_RANK,
    ENFORCEMENT_RANK: ENFORCEMENT_RANK,
    validatePack: validatePack,
    mergePacks: mergePacks,
    evaluate: evaluate,
    summarize: summarize,
    counters: counters,
    unsafeRegexReason: unsafeRegexReason,
    isLive: isLive,
    stripCode: stripCode
  };
});

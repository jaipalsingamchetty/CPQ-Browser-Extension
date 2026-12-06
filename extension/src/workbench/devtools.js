/*
 * Developer tools that work on BML text: debug instrumentation, trace parsing,
 * test-util generation and a line diff. Pure functions; unit tested in Node.
 */
(function (root) {
  'use strict';

  var Rules = root.CPQ360Rules || (typeof require === 'function' ? require('../engine/rules.js') : null);
  var ASSIGN = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*(=|\+=|-=)\s*(?!=)(.+?);\s*(\/\/.*)?$/;
  var LOOP = /^(\s*)for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+.+\{\s*(\/\/.*)?$/;
  var MARK = 'CPQ360';

  /**
   * instrument(src, opts) -> {text, probes}
   * Adds print() probes after simple assignments and at the top of for-loops so the
   * CPQ debugger output shows each value with its line number. Lines inside comments
   * or strings are left alone. opts.vars: only these variables; opts.maxProbes.
   */
  function instrument(src, opts) {
    opts = opts || {};
    var only = opts.vars && opts.vars.length ? opts.vars.map(function (v) { return v.toLowerCase(); }) : null;
    var max = opts.maxProbes || 200;
    var lines = String(src || '').split('\n');
    var code = (Rules && Rules.stripCode ? Rules.stripCode(String(src || '')) : String(src || '')).split('\n');
    var out = [], probes = [];
    for (var i = 0; i < lines.length; i++) {
      out.push(lines[i]);
      if (probes.length >= max) continue;
      var c = code[i] || '';
      // only single-line statements whose code part matches (not inside a comment or string)
      var m = ASSIGN.exec(lines[i]);
      if (m && ASSIGN.test(c.replace(/\s+$/, '') + (/;\s*$/.test(c) ? '' : ';'))) {
        var v = m[2];
        if (!only || only.indexOf(v.toLowerCase()) >= 0) {
          out.push(m[1] + 'print("' + MARK + ' L' + (i + 1) + ' ' + v + ' ="); print(' + v + ');');
          probes.push({ line: i + 1, variable: v });
        }
        continue;
      }
      var l = LOOP.exec(lines[i]);
      if (l && LOOP.test(c)) {
        var lv = l[2];
        if (!only || only.indexOf(lv.toLowerCase()) >= 0) {
          out.push(l[1] + '\tprint("' + MARK + ' L' + (i + 1) + ' loop ' + lv + ' ="); print(' + lv + ');');
          probes.push({ line: i + 1, variable: lv, loop: true });
        }
      }
    }
    return { text: out.join('\n'), probes: probes };
  }

  /** Remove probes added by instrument(). */
  function uninstrument(src) {
    return String(src || '').split('\n').filter(function (l) { return l.indexOf('print("' + MARK + ' L') < 0; }).join('\n');
  }

  /** parseTrace(output) -> [{line, variable, loop, value}] from CPQ debugger output of an instrumented script. */
  function parseTrace(output) {
    var rows = [], cur = null;
    String(output || '').split(/\r?\n/).forEach(function (raw) {
      var line = raw.replace(/^\s*(\[[^\]]*\]\s*)?/, '');
      var m = /^CPQ360 L(\d+) (loop )?([A-Za-z_][A-Za-z0-9_]*) =\s*(.*)$/.exec(line);
      if (m) {
        cur = { line: Number(m[1]), variable: m[3], loop: !!m[2], value: m[4] || '' };
        rows.push(cur);
        if (m[4]) cur = null;
        return;
      }
      if (cur) { cur.value = cur.value ? cur.value + '\n' + raw : raw; cur = null; }
    });
    return rows;
  }

  function bmlString(s) { return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"'; }

  /** A BML literal for a value of a CPQ data type (by display name). */
  function literal(value, typeName) {
    var t = String(typeName || 'String').toLowerCase();
    var v = value === undefined || value === null ? '' : String(value);
    if (t.indexOf('[]') >= 0 || t.indexOf('array') >= 0) {
      var base = t.replace(/\[\]|array/g, '').trim();
      var items = v === '' ? [] : v.split(',').map(function (x) { return x.trim(); });
      if (base.indexOf('int') === 0) return 'integer[]{' + items.map(function (x) { return String(parseInt(x, 10) || 0); }).join(', ') + '}';
      if (base.indexOf('float') === 0 || base.indexOf('decimal') === 0) return 'float[]{' + items.map(function (x) { return String(parseFloat(x) || 0); }).join(', ') + '}';
      if (base.indexOf('bool') === 0) return 'boolean[]{' + items.map(function (x) { return /^(true|1|yes)$/i.test(x) ? 'true' : 'false'; }).join(', ') + '}';
      return 'string[]{' + items.map(bmlString).join(', ') + '}';
    }
    if (t.indexOf('int') === 0) return String(/^-?\d+$/.test(v.trim()) ? v.trim() : 0);
    if (t.indexOf('float') === 0 || t.indexOf('decimal') === 0 || t.indexOf('currency') === 0) return String(isFinite(parseFloat(v)) ? parseFloat(v) : 0);
    if (t.indexOf('bool') === 0) return /^(true|1|yes)$/i.test(v.trim()) ? 'true' : 'false';
    return bmlString(v);
  }

  /**
   * testUtil(fn, cases) -> BML source of a test function. fn: {variableName, folderName,
   * parameters:[{name, dataType:{displayValue}}]}; cases: [{name, values:{param: value}, expected}].
   * Run it with the CPQ debugger: it returns a pass/fail report.
   */
  function testUtil(fn, cases) {
    var ns = fn.folderName && fn.folderName !== 'util' ? fn.folderName + '.' : '';
    var call = 'util.' + ns + fn.variableName;
    var params = fn.parameters || [];
    var out = [
      '// Test util for ' + call + ' generated by CPQ 360 Assist on ' + new Date().toISOString().slice(0, 10) + '.',
      '// Create it as a Util Library function (no parameters, returns String) and run it with Debug.',
      ns ? '// The function sits in folder "' + fn.folderName + '": check the call prefix for your CPQ release.' : null,
      'report = "";',
      'passed = 0;',
      'failed = 0;',
      'actual = "";'
    ].filter(Boolean);
    (cases || []).forEach(function (c, i) {
      var args = params.map(function (p) { return literal(c.values ? c.values[p.name] : '', p.dataType && (p.dataType.displayValue || p.dataType.name)); });
      var label = c.name || ('case ' + (i + 1));
      out.push('');
      out.push('// ' + label);
      out.push('actual = string(' + call + '(' + args.join(', ') + '));');
      out.push('if (actual == ' + bmlString(c.expected === undefined ? '' : c.expected) + ') {');
      out.push('\tpassed = passed + 1;');
      out.push('} else {');
      out.push('\tfailed = failed + 1;');
      out.push('\treport = report + "FAIL ' + label.replace(/"/g, "'") + ': expected " + ' + bmlString(c.expected === undefined ? '' : c.expected) + ' + ", got " + actual + "\\n";');
      out.push('}');
    });
    out.push('');
    out.push('return "passed=" + string(passed) + " failed=" + string(failed) + "\\n" + report;');
    return out.join('\n');
  }

  /** Line diff (Myers / LCS). Returns [{op: ' ' | '+' | '-', a, b, text}] with 1-based line numbers. */
  function diffLines(aText, bText) {
    var a = String(aText || '').split('\n'), b = String(bText || '').split('\n');
    var n = a.length, m = b.length;
    // trim common prefix/suffix to keep the table small
    var pre = 0;
    while (pre < n && pre < m && a[pre] === b[pre]) pre++;
    var suf = 0;
    while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
    var A = a.slice(pre, n - suf), B = b.slice(pre, m - suf);
    var N = A.length, M = B.length;
    var out = [];
    for (var p = 0; p < pre; p++) out.push({ op: ' ', a: p + 1, b: p + 1, text: a[p] });
    if (N * M > 4e6) { // very large change: show as replace
      A.forEach(function (t, i) { out.push({ op: '-', a: pre + i + 1, b: null, text: t }); });
      B.forEach(function (t, i) { out.push({ op: '+', a: null, b: pre + i + 1, text: t }); });
    } else {
      var L = [];
      for (var i = 0; i <= N; i++) { L.push(new Int32Array(M + 1)); }
      for (i = N - 1; i >= 0; i--) for (var j = M - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      i = 0; j = 0;
      while (i < N && j < M) {
        if (A[i] === B[j]) { out.push({ op: ' ', a: pre + i + 1, b: pre + j + 1, text: A[i] }); i++; j++; }
        else if (L[i + 1][j] >= L[i][j + 1]) { out.push({ op: '-', a: pre + i + 1, b: null, text: A[i] }); i++; }
        else { out.push({ op: '+', a: null, b: pre + j + 1, text: B[j] }); j++; }
      }
      while (i < N) { out.push({ op: '-', a: pre + i + 1, b: null, text: A[i] }); i++; }
      while (j < M) { out.push({ op: '+', a: null, b: pre + j + 1, text: B[j] }); j++; }
    }
    for (var s = 0; s < suf; s++) out.push({ op: ' ', a: n - suf + s + 1, b: m - suf + s + 1, text: a[n - suf + s] });
    return out;
  }

  function diffStats(d) {
    var add = 0, del = 0;
    d.forEach(function (x) { if (x.op === '+') add++; else if (x.op === '-') del++; });
    return { added: add, removed: del, changed: add + del > 0 };
  }

  root.CPQ360Dev = { instrument: instrument, uninstrument: uninstrument, parseTrace: parseTrace, testUtil: testUtil, literal: literal, diffLines: diffLines, diffStats: diffStats };
  if (typeof module === 'object' && module.exports) module.exports = root.CPQ360Dev;
})(typeof globalThis !== 'undefined' ? globalThis : this);

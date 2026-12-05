/*
 * CPQ 360 Assist - BML analyser.
 *
 * Turns BML source text into a set of "facts" that declarative rules query:
 * line counts, cyclomatic complexity, nesting depth, calls (and whether they sit
 * inside a loop), numeric and string literals (with the variable they are
 * assigned to) and loops. It is a tolerant tokenizer + block tracker, not a full
 * compiler: it never throws on malformed input.
 *
 * The Python port (server/cpq360_ext/bml.py) must produce identical facts; the
 * shared vectors in tests/vectors/ enforce this.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CPQ360Bml = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var KEYWORDS = {
    'if': 1, 'elif': 1, 'else': 1, 'for': 1, 'in': 1, 'while': 1, 'return': 1,
    'and': 1, 'or': 1, 'not': 1, 'true': 1, 'false': 1, 'break': 1, 'continue': 1
  };
  var BRANCH_WORDS = { 'if': 1, 'elif': 1, 'for': 1, 'while': 1, 'and': 1, 'or': 1 };
  var LOOP_WORDS = { 'for': 1, 'while': 1 };
  var MAX_INPUT = 500000;

  function isIdentStart(c) { return /[A-Za-z_$]/.test(c); }
  function isIdentPart(c) { return /[A-Za-z0-9_$]/.test(c); }
  function isDigit(c) { return c >= '0' && c <= '9'; }

  function tokenize(src) {
    var tokens = [];
    var i = 0, line = 1, n = src.length;
    while (i < n) {
      var c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') { i++; continue; }
      if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
        i += 2;
        continue;
      }
      if (c === '"' || c === "'") {
        var q = c, start = line, s = '';
        i++;
        while (i < n && src[i] !== q) {
          if (src[i] === '\\' && i + 1 < n) { s += src[i + 1]; if (src[i + 1] === '\n') line++; i += 2; continue; }
          if (src[i] === '\n') line++;
          s += src[i]; i++;
        }
        i++;
        tokens.push({ t: 'str', v: s, line: start });
        continue;
      }
      if (isDigit(c) || (c === '.' && isDigit(src[i + 1] || ''))) {
        var j = i;
        while (j < n && (isDigit(src[j]) || src[j] === '.')) j++;
        if (j < n && (src[j] === 'e' || src[j] === 'E')) {
          var k = j + 1;
          if (src[k] === '+' || src[k] === '-') k++;
          if (isDigit(src[k] || '')) { j = k; while (j < n && isDigit(src[j])) j++; }
        }
        tokens.push({ t: 'num', v: parseFloat(src.slice(i, j)), line: line });
        i = j;
        continue;
      }
      if (isIdentStart(c)) {
        var m = i;
        while (m < n && isIdentPart(src[m])) m++;
        var word = src.slice(i, m);
        tokens.push({ t: KEYWORDS[word.toLowerCase()] ? 'kw' : 'id', v: word, line: line });
        i = m;
        continue;
      }
      var two = src.substr(i, 2);
      if (two === '&&' || two === '||' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '+=' || two === '-=') {
        tokens.push({ t: 'op', v: two, line: line });
        i += 2;
        continue;
      }
      tokens.push({ t: 'op', v: c, line: line });
      i++;
    }
    return tokens;
  }

  function lineStats(src) {
    var lines = src.split('\n');
    var total = src.length === 0 ? 0 : lines.length;
    var code = 0, inBlock = false;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].trim();
      var hasCode = false;
      var p = 0;
      while (p < l.length) {
        if (inBlock) {
          var end = l.indexOf('*/', p);
          if (end < 0) { p = l.length; break; }
          inBlock = false; p = end + 2; continue;
        }
        var rest = l.slice(p).trim();
        if (rest.length === 0) break;
        if (rest.indexOf('//') === 0) break;
        if (rest.indexOf('/*') === 0) { inBlock = true; p = l.indexOf('/*', p) + 2; continue; }
        hasCode = true; break;
      }
      if (hasCode) code++;
    }
    return { total: total, code: code };
  }

  /**
   * analyse(src) -> facts
   * facts = {
   *   lines, lines_total, complexity, nesting, nesting_line,
   *   calls: [{name, line, in_loop}], numbers: [{value, line, assign_to, in_loop}],
   *   strings: [{value, line, assign_to, in_loop}], loops: [{line, depth}]
   * }
   */
  function analyse(src) {
    src = String(src == null ? '' : src);
    if (src.length > MAX_INPUT) src = src.slice(0, MAX_INPUT);
    var tokens = tokenize(src);
    var ls = lineStats(src);
    var facts = {
      lines: ls.code, lines_total: ls.total, complexity: 1, nesting: 0, nesting_line: 0,
      calls: [], numbers: [], strings: [], loops: []
    };
    var stack = [];           // block stack: true = loop block
    var loopDepth = 0;
    var pendingLoop = 0;      // loop keywords waiting for their '{'
    var assignTarget = null;  // variable being assigned in the current statement
    var parenDepth = 0;

    for (var i = 0; i < tokens.length; i++) {
      var tk = tokens[i];
      var lower = tk.t === 'kw' ? tk.v.toLowerCase() : null;
      if (lower && BRANCH_WORDS[lower]) facts.complexity++;
      if (tk.t === 'op' && (tk.v === '&&' || tk.v === '||' || tk.v === '?')) facts.complexity++;
      if (lower && LOOP_WORDS[lower]) {
        pendingLoop++;
        facts.loops.push({ line: tk.line, depth: loopDepth + 1 });
      }
      if (tk.t === 'op' && tk.v === '(') parenDepth++;
      if (tk.t === 'op' && tk.v === ')') parenDepth = Math.max(0, parenDepth - 1);
      if (tk.t === 'op' && tk.v === '{') {
        var isLoop = pendingLoop > 0;
        if (isLoop) { pendingLoop--; loopDepth++; }
        stack.push(isLoop);
        if (stack.length > facts.nesting) { facts.nesting = stack.length; facts.nesting_line = tk.line; }
        assignTarget = null;
        continue;
      }
      if (tk.t === 'op' && tk.v === '}') {
        if (stack.length) { if (stack.pop()) loopDepth--; }
        assignTarget = null;
        continue;
      }
      if (tk.t === 'op' && tk.v === ';' && parenDepth === 0) { assignTarget = null; continue; }
      if (tk.t === 'op' && (tk.v === '=' || tk.v === '+=' || tk.v === '-=')) {
        // walk back over a dotted / indexed target: a.b[c] = ...
        var j = i - 1, name = null;
        while (j >= 0) {
          var p = tokens[j];
          if (p.t === 'id') { name = name || p.v; j--; continue; }
          if (p.t === 'op' && (p.v === '.' || p.v === ']' || p.v === '[')) { j--; continue; }
          if (p.t === 'num' || p.t === 'str') { j--; continue; }
          break;
        }
        if (name) assignTarget = name;
        continue;
      }
      var inLoop = loopDepth > 0;
      if (tk.t === 'id') {
        var full = tk.v, k = i;
        while (tokens[k + 1] && tokens[k + 1].t === 'op' && tokens[k + 1].v === '.' && tokens[k + 2] && tokens[k + 2].t === 'id') {
          full += '.' + tokens[k + 2].v; k += 2;
        }
        var prev = tokens[i - 1];
        var dotted = prev && prev.t === 'op' && prev.v === '.';
        if (!dotted && tokens[k + 1] && tokens[k + 1].t === 'op' && tokens[k + 1].v === '(') {
          facts.calls.push({ name: full, line: tk.line, in_loop: inLoop });
        }
        continue;
      }
      if (tk.t === 'num') {
        var neg = tokens[i - 1] && tokens[i - 1].t === 'op' && tokens[i - 1].v === '-' &&
          !(tokens[i - 2] && (tokens[i - 2].t === 'num' || tokens[i - 2].t === 'id' || (tokens[i - 2].t === 'op' && tokens[i - 2].v === ')')));
        facts.numbers.push({ value: neg ? -tk.v : tk.v, line: tk.line, assign_to: assignTarget, in_loop: inLoop });
        continue;
      }
      if (tk.t === 'str') {
        facts.strings.push({ value: tk.v, line: tk.line, assign_to: assignTarget, in_loop: inLoop });
      }
    }
    return facts;
  }

  return { analyse: analyse, tokenize: tokenize };
});

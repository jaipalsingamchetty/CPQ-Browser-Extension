/* CodeMirror 5 mode for Oracle CPQ BML (keywords, BML functions, strings, numbers, comments). */
/* global CodeMirror */
(function () {
  'use strict';
  function words(list) { var o = {}; list.split(' ').forEach(function (w) { o[w] = true; }); return o; }
  var KEYWORDS = words('if elif else for in while return and or not true false break continue');
  var TYPES = words('string integer float boolean date dict json string[] integer[] float[] boolean[] date[]');
  var BUILTINS = words('bmql print get put containskey keys values remove dict json jsonget jsonput jsongetarray jsonarraysize jsonarrayget jsonarrayappend jsonarray jsontostr jsonpathgetsingle jsonpathgetmultiple ' +
    'atoi atof atobool isnumber isnull string integer float len substring find startswith endswith upper lower trim split join replace concat range append sizeofarray isempty ' +
    'urldata urldatabypost urldatabyget urldatabyput urldatabydelete makehttprequest urlencode urldecode encodebase64 decodebase64 ' +
    'datetostr strtodate getdate adddays comparedates round floor ceil abs max min sqrt pow ' +
    'getconfigattrvalue setattrvalue getpartsdata gettabledata sort createhash hashtostr');
  var SPECIAL = words('util commerce config transactionLine transaction');

  CodeMirror.defineMode('bml', function () {
    return {
      startState: function () { return { inComment: false }; },
      token: function (stream, state) {
        if (state.inComment) {
          if (stream.skipTo('*/')) { stream.match('*/'); state.inComment = false; } else stream.skipToEnd();
          return 'comment';
        }
        if (stream.eatSpace()) return null;
        if (stream.match('//')) { stream.skipToEnd(); return 'comment'; }
        if (stream.match('/*')) { state.inComment = true; return 'comment'; }
        var ch = stream.peek();
        if (ch === '"' || ch === "'") {
          var q = stream.next(), esc = false, c;
          while ((c = stream.next()) != null) { if (c === q && !esc) break; esc = !esc && c === '\\'; }
          return 'string';
        }
        if (stream.match(/^-?\d+(\.\d+)?([eE][+-]?\d+)?/)) return 'number';
        if (stream.match(/^\$[A-Za-z_]\w*/)) return 'variable-3';
        if (stream.match(/^[A-Za-z_][\w]*(\[\])?/)) {
          var w = stream.current();
          if (KEYWORDS[w.toLowerCase()]) return 'keyword';
          if (TYPES[w.toLowerCase()]) return 'type';
          if (BUILTINS[w.toLowerCase()]) return 'builtin';
          if (SPECIAL[w]) return 'atom';
          if (/_t$|_l$|_pf$|_c$/.test(w)) return 'variable-2';
          return 'variable';
        }
        if (stream.match(/^(==|<>|!=|<=|>=|\+=|-=|\|\||&&)/)) return 'operator';
        stream.next();
        return /[+\-*/=<>!%]/.test(ch) ? 'operator' : null;
      },
      lineComment: '//', blockCommentStart: '/*', blockCommentEnd: '*/'
    };
  });
  CodeMirror.defineMIME('text/x-bml', 'bml');
})();

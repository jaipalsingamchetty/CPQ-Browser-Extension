// node --test tests/js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const root = path.resolve(__dirname, '../..');
require(path.join(root, 'extension/src/engine/bml.js'));
globalThis.CPQ360Rules = require(path.join(root, 'extension/src/engine/rules.js'));
const F = require(path.join(root, 'extension/src/content/cpqfetch.js'));
const A = require(path.join(root, 'extension/src/workbench/cpqapi.js'));
const D = require(path.join(root, 'extension/src/workbench/devtools.js'));
const cfg = require(path.join(root, 'extension/config/cpq-endpoints.json'));

test('proxy allowlist: reads anywhere under /rest, debug only off PROD, never writes', () => {
  assert.equal(F.checkRequest('GET', '/rest/v19/datatables', 'PROD'), null);
  assert.equal(F.checkRequest('GET', '/cpq/rest/v18/parts?q={"a":1}', 'DEV'), null);
  assert.equal(F.checkRequest('POST', '/rest/v19/bml/library/functions/actions/debug', 'TEST'), null);
  assert.match(F.checkRequest('POST', '/rest/v19/bml/library/functions/actions/debug', 'PROD'), /DEV, TEST or UAT/);
  assert.match(F.checkRequest('POST', '/rest/v19/bml/library/functions/actions/debug', 'UNKNOWN'), /DEV, TEST or UAT/);
  for (const m of ['PUT', 'PATCH', 'DELETE']) assert.match(F.checkRequest(m, '/rest/v19/bml/library/functions/x', 'DEV'), /never changes/);
  assert.match(F.checkRequest('POST', '/rest/v19/datatables/actions/deploy', 'DEV'), /only reads/);
  assert.match(F.checkRequest('POST', '/rest/v19/bml/library/functions/actions/debug/../deploy', 'DEV'), /\.\./);
  assert.match(F.checkRequest('GET', 'https://evil.example/rest/v19/x', 'DEV'), /this CPQ site/);
  assert.match(F.checkRequest('GET', '/admin/commerce/x.jsp', 'DEV'), /REST paths/);
});

test('endpoint paths come from config (process, version, table)', () => {
  assert.equal(A.path(cfg, 'transaction', { id: 9 }), '/rest/v19/commerceDocumentsOraclecpqoTransaction/9');
  const custom = JSON.parse(JSON.stringify(cfg));
  custom.apiVersion = 'v18'; custom.commerce.processVarName = 'acmeQuote'; custom.commerce.mainDocVarName = 'quote';
  assert.equal(A.path(custom, 'transactions'), '/rest/v18/commerceDocumentsAcmeQuoteQuote');
  assert.equal(A.path(cfg, 'dataTableRows', { table: 'discount_Limits' }), '/rest/v19/adminCustomDiscount_Limits');
  assert.throws(() => A.path(cfg, 'transaction', {}), /Missing value/);
});

function mock(routes) {
  const seen = [];
  const call = async (req) => {
    seen.push(req);
    const [p, q] = req.path.split('?');
    const r = routes[req.method + ' ' + p];
    if (!r) return { ok: false, status: 404, error: 'not found' };
    const params = new URLSearchParams(q || '');
    return { ok: true, status: 200, data: typeof r === 'function' ? r(params, req) : r };
  };
  call.seen = seen;
  return call;
}

test('global search: BML via 26A endpoint, with matching lines', async () => {
  const call = mock({ 'GET /rest/v19/bml/scripts': (p) => {
    assert.deepEqual(JSON.parse(p.get('q')), { scriptText: { $contains: 'bmql', $options: 'i' } });
    return { items: [{ scriptText: 'a = 1;\nr = bmql("x");', path: 'Util Library : util : f' }], hasMore: false };
  } });
  const r = await A.searchBml(call, cfg, 'bmql');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'BML global search');
  assert.deepEqual(r.results[0].matches, [{ line: 2, text: 'r = bmql("x");' }]);
});

test('global search: falls back to Util Library scan on releases before 26A', async () => {
  const call = mock({ 'GET /rest/v19/bml/library/functions': { items: [{ name: 'F', variableName: 'f', scriptText: 'x = bmql("y");' }, { name: 'G', variableName: 'g', scriptText: 'x=1;' }], hasMore: false } });
  const r = await A.searchBml(call, cfg, 'BMQL');
  assert.match(r.via, /26A/);
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].variableName, 'f');
});

test('collect pages through hasMore', async () => {
  const call = mock({ 'GET /rest/v19/datatables': (p) => {
    const off = Number(p.get('offset'));
    return { items: off === 0 ? [{ name: 'A' }, { name: 'B' }] : [{ name: 'C' }], hasMore: off === 0 };
  } });
  const r = await A.searchDataTables(call, cfg, '');
  assert.deepEqual(r.results.map((x) => x.table), ['A', 'B', 'C']);
});

test('quote lookup: numeric id first, then quote number field', async () => {
  const call = mock({
    'GET /rest/v19/commerceDocumentsOraclecpqoTransaction/123': { _id: 123, transactionID_t: 'Q-1', status_t: { displayValue: 'Created' } },
    'GET /rest/v19/commerceDocumentsOraclecpqoTransaction': (p) => ({ items: JSON.parse(p.get('q')).transactionID_t === 'Q-9' ? [{ _id: 9, transactionID_t: 'Q-9' }] : [] })
  });
  const a = await A.findTransaction(call, cfg, '123');
  assert.equal(a.matches[0].id, 123);
  assert.equal(a.matches[0].summary.status_t, 'Created');
  assert.equal(a.matches[0].ui[0], '/commerce/transaction/123');
  const b = await A.findTransaction(call, cfg, 'Q-9');
  assert.equal(b.matches[0].id, 9);
  const c = await A.findTransaction(call, cfg, 'Q-0');
  assert.equal(c.matches.length, 0);
});

test('debug body follows the Oracle sample (parameters carry values)', () => {
  const fn = { name: 'Calc', variableName: 'calc', folderName: 'util', returnType: { value: 1, displayValue: 'String' }, parameters: [{ name: 'qty', dataType: { value: 3 } }] };
  const b = A.debugBody(fn, 'return "x";', { qty: 5 });
  assert.deepEqual(b.parameters, [{ name: 'qty', dataType: { value: 3 }, value: '5' }]);
  assert.equal(b.scriptText, 'return "x";');
  assert.equal(b.namespace, undefined);
  assert.equal(A.debugBody(Object.assign({}, fn, { folderName: 'pricing' }), '', {}).namespace, 'pricing');
});

test('instrument adds probes only on code lines and round-trips', () => {
  const src = '// x = 1;\ns = "a = b;";\nfor l in xs {\n  q = l + 1;\n}\nreturn q;';
  const r = D.instrument(src);
  assert.deepEqual(r.probes.map((p) => p.line), [2, 3, 4]);
  assert.equal(D.uninstrument(r.text), src);
  assert.deepEqual(D.instrument(src, { vars: ['q'] }).probes.map((p) => p.variable), ['q']);
  const t = D.parseTrace('CPQ360 L4 q =\n2\nCPQ360 L3 loop l =\n7');
  assert.deepEqual(t.map((x) => [x.line, x.variable, x.value, x.loop]), [[4, 'q', '2', false], [3, 'l', '7', true]]);
});

test('test util and literals', () => {
  assert.equal(D.literal('5', 'Integer'), '5');
  assert.equal(D.literal('x', 'Integer'), '0');
  assert.equal(D.literal('a "b"', 'String'), '"a \\"b\\""');
  assert.equal(D.literal('1, 2', 'Integer[]'), 'integer[]{1, 2}');
  assert.equal(D.literal('yes', 'Boolean'), 'true');
  const src = D.testUtil({ variableName: 'f', parameters: [{ name: 'a', dataType: { displayValue: 'String' } }] }, [{ name: 'one', values: { a: 'x' }, expected: '1' }]);
  assert.match(src, /actual = string\(util\.f\("x"\)\);/);
  assert.match(src, /if \(actual == "1"\)/);
});

test('diff marks changed lines', () => {
  const d = D.diffLines('a\nb\nc', 'a\nB\nc\nd');
  assert.deepEqual(d.map((x) => x.op + x.text), [' a', '-b', '+B', ' c', '+d']);
  assert.deepEqual(D.diffStats(d), { added: 2, removed: 1, changed: true });
  assert.equal(D.diffStats(D.diffLines('x', 'x')).changed, false);
});

// ---------------------------------------------------------------- v1.2.1: connection, auth, error text, folder fallback
test('cpqMessage reads Oracle REST error bodies', () => {
  assert.equal(F.cpqMessage({ title: 'An unknown error has occurred. Please contact system administrator.' }, ''), 'An unknown error has occurred. Please contact system administrator.');
  assert.match(F.cpqMessage({ title: 'Bad', 'o:errorDetails': [{ detail: 'Field x is invalid' }] }, ''), /Bad.*Field x is invalid/);
  assert.equal(F.cpqMessage(null, ''), '');
});

test('withSite applies per-site API version and commerce names without touching the base', () => {
  const s = A.withSite(cfg, { apiVersion: '18', processVarName: 'acmeQuote', mainDocVarName: 'quote' });
  assert.equal(s.apiVersion, 'v18');
  assert.equal(A.path(s, 'transactions'), '/rest/v18/commerceDocumentsAcmeQuoteQuote');
  assert.equal(A.path(s, 'commerceDocuments'), '/rest/v18/commerceProcesses/acmeQuote/documents');
  assert.equal(cfg.commerce.processVarName, 'oraclecpqo');
  assert.equal(A.path(A.withSite(cfg, {}), 'transactions'), '/rest/v19/commerceDocumentsOraclecpqoTransaction');
});

test('errOf joins the error and the hint', () => {
  assert.equal(A.errOf({ status: 401, error: 'HTTP 401', hint: 'set a user' }), 'HTTP 401 — set a user');
  assert.equal(A.errOf({ refused: true, error: 'no' }), 'Refused: no');
  assert.equal(A.errOf(null), 'no response');
});

test('getLibraryFunction falls back to the function\'s own link when it lives in a folder', async () => {
  const seen = [];
  const call = async (req) => {
    seen.push(req.path);
    if (req.path.endsWith('/functions/getVolumePricing')) return { ok: false, status: 404 };
    if (req.path.indexOf('/functions?') >= 0) return { ok: true, data: { items: [{ variableName: 'getVolumePricing', folderName: 'pricing', links: [{ rel: 'self', href: 'https://acme.bigmachines.com/rest/v19/bml/library/functions/pricing.getVolumePricing' }] }] } };
    if (req.path === '/rest/v19/bml/library/functions/pricing.getVolumePricing') return { ok: true, data: { name: 'Get Volume Pricing' } };
    return { ok: false, status: 500 };
  };
  const r = await A.getLibraryFunction(call, cfg, 'getVolumePricing');
  assert.equal(r.ok, true);
  assert.equal(r.data.name, 'Get Volume Pricing');
  assert.match(r.note, /pricing \/ getVolumePricing/);
  const r401 = await A.getLibraryFunction(async () => ({ ok: false, status: 401 }), cfg, 'x');
  assert.equal(r401.status, 401);
});

test('cpqFetch adds only a well-formed Authorization header and explains failures', async () => {
  const sent = [];
  globalThis.fetch = async (url, opt) => {
    sent.push(opt);
    const status = opt.headers.Authorization ? 200 : 401;
    return { ok: status === 200, status, type: 'basic', text: async () => status === 200 ? '{"items":[]}' : '{"title":"Authentication required"}', headers: { get: () => 'application/json' } };
  };
  const ok = await F.cpqFetch({ method: 'GET', path: '/rest/v19/datatables', headers: { Authorization: 'Basic ZGV2LmludDpwdzEyMw==' } }, 'DEV');
  assert.equal(ok.ok, true); assert.equal(ok.auth, 'Basic');
  assert.equal(sent[0].credentials, 'omit');
  const bad = await F.cpqFetch({ method: 'GET', path: '/rest/v19/datatables', headers: { Authorization: 'Basic x\r\nCookie: a=b', 'X-Other': '1' } }, 'DEV');
  assert.equal(bad.status, 401);
  assert.equal(sent[1].headers.Authorization, undefined);
  assert.equal(sent[1].headers['X-Other'], undefined);
  assert.equal(sent[1].credentials, 'same-origin');
  assert.match(bad.hint, /Connection tab/);
  assert.match(bad.error, /Authentication required/);
  delete globalThis.fetch;
});

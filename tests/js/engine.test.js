// node --test tests/js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const root = path.resolve(__dirname, '../..');
const R = require(path.join(root, 'extension/src/engine/rules.js'));
const B = require(path.join(root, 'extension/src/engine/bml.js'));
const C = require(path.join(root, 'extension/src/content/context.js'));
const S = require(path.join(root, 'extension/src/lib/settings.js'));
const baseline = require(path.join(root, 'extension/config/starter-baseline.json'));
const customer = require(path.join(root, 'extension/config/sample-customer.json'));
const selectors = require(path.join(root, 'extension/config/starter-selectors.json'));

const clone = (x) => JSON.parse(JSON.stringify(x));
const byId = (res, id) => res.find((r) => r.rule_id === id);

test('BML facts: lines, complexity, nesting, loops, calls in loops', () => {
  const f = B.analyse('// c\nfor a in b {\n  x = bmql("q");\n  if (a and b) { y = 1; }\n}\nz = util.f(1);\n');
  assert.equal(f.lines, 5);
  assert.equal(f.lines_total, 7);
  assert.equal(f.complexity, 4); // 1 + for + if + and
  assert.equal(f.nesting, 2);
  assert.deepEqual(f.calls.map((c) => [c.name, c.in_loop]), [['bmql', true], ['util.f', false]]);
  assert.deepEqual(f.loops, [{ line: 2, depth: 1 }]);
  assert.deepEqual(f.numbers.map((n) => [n.value, n.assign_to]), [[1, 'y'], [1, 'z']]);
});

test('BML analyser never throws on malformed input', () => {
  for (const s of ['{{{{', '"unterminated', '/* open', '}}}}', '1.2.3e', '\u0000￿', 'a.(b']) assert.ok(B.analyse(s));
});

test('bundled packs are valid; customer pack can reference baseline thresholds', () => {
  assert.equal(R.validatePack(baseline).ok, true);
  assert.equal(R.validatePack(customer, { knownThresholds: Object.keys(baseline.thresholds) }).ok, true);
});

test('validation rejects executable content and unsafe regex', () => {
  const p = { layer: 'customer', rules: [
    { id: 'CUS-X-1', title: 't', severity: 'Low', message: 'm', detector: { type: 'script', code: 'alert(1)' } },
    { id: 'CUS-X-2', title: 't', severity: 'Low', message: 'm', detector: { type: 'pattern', regex: '(a+)+$', eval: 'x' } }
  ] };
  const v = R.validatePack(p);
  assert.equal(v.ok, false);
  const msgs = v.errors.map((e) => e.msg).join(' | ');
  assert.match(msgs, /unknown detector type "script"/);
  assert.match(msgs, /parameter "eval" is not allowed/);
  assert.match(msgs, /nests quantifiers/);
});

test('weakening a rule needs justification and expiry', () => {
  const v = R.validatePack({ layer: 'customer', overrides: [{ rule_id: 'AST-BML-004', set: { status: 'disabled' } }] });
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors.map((e) => e.path).sort(), ['overrides[0].expires', 'overrides[0].justification']);
});

test('layers merge: customer threshold wins, baseline rule cannot be redefined', () => {
  const c = clone(customer);
  c.rules.push(Object.assign(clone(baseline.rules[0]), { severity: 'Low' }));
  const eff = R.mergePacks([c, baseline], { now: '2026-12-05' });
  assert.equal(eff.thresholds.bml_max_lines, 200);
  assert.equal(eff.thresholdSource.bml_max_lines, 'customer');
  assert.equal(eff.rules.find((r) => r.id === 'AST-BML-001').severity, 'Medium');
  assert.match(eff.notices[0].msg, /cannot redefine a baseline rule/);
  const r5 = eff.rules.find((r) => r.id === 'AST-BML-005');
  assert.equal(r5.enforcement, 'inform');
  assert.equal(r5._source.enforcement, 'customer');
});

test('expired override is ignored and reported', () => {
  const eff = R.mergePacks([customer, baseline], { now: '2027-04-01' });
  assert.equal(eff.rules.find((r) => r.id === 'AST-BML-005').enforcement, 'warn');
  assert.ok(eff.notices.some((n) => /expired on 2027-03-31/.test(n.msg)));
});

test('acceptance: new customer rule CUS-PRC-014 fires with no code change', () => {
  const eff = R.mergePacks([baseline, customer], { now: '2026-12-05' });
  const res = R.evaluate(eff, { kind: 'bml', objectType: 'bml_function', text: 'discount = 45;\nother = 99;\ndiscountPct = 10;' }, {}, { role: 'developer' });
  const r = byId(res, 'CUS-PRC-014');
  assert.equal(r.status, 'FAIL');
  assert.deepEqual(r.hits.map((h) => h.line), [1]);
  assert.equal(r.message, 'Discount above 30% is hard-coded: discount = 45.');
});

test('acceptance: changing a threshold changes results and counters', () => {
  const src = Array.from({ length: 220 }, (_, i) => 'x' + i + ' = ' + i + ';').join('\n');
  const effA = R.mergePacks([baseline], {});
  const effB = R.mergePacks([baseline, customer], { now: '2026-12-05' });
  assert.equal(byId(R.evaluate(effA, { kind: 'bml', text: src }), 'AST-BML-001').status, 'PASS');
  assert.equal(byId(R.evaluate(effB, { kind: 'bml', text: src }), 'AST-BML-001').status, 'FAIL');
  const f = B.analyse(src);
  assert.equal(R.counters(effA, f)[0].state, 'amber');
  assert.equal(R.counters(effB, f)[0].state, 'red');
});

test('Hybrid hits are candidates (NOT_TESTED), Scenario rules never auto-pass', () => {
  const eff = R.mergePacks([baseline], {});
  const res = R.evaluate(eff, { kind: 'bml', text: 'for a in b { util.x(a); }' }, { pageType: 'transaction' });
  const h = byId(res, 'AST-BML-008');
  assert.equal(h.status, 'NOT_TESTED');
  assert.equal(h.candidate, true);
  assert.equal(byId(res, 'AST-APR-001').status, 'NOT_TESTED');
});

test('persona filter and disabled/draft rules', () => {
  const eff = R.mergePacks([baseline], {});
  const dev = R.evaluate(eff, { kind: 'bml', text: '' }, {}, { role: 'sales' }).map((r) => r.rule_id);
  assert.deepEqual(dev, ['AST-PRF-001']);
  const p = clone(baseline);
  p.rules[0].status = 'draft';
  const e2 = R.mergePacks([p], {});
  assert.equal(byId(R.evaluate(e2, { kind: 'bml', text: '' }), 'AST-BML-001'), undefined);
  assert.ok(byId(R.evaluate(e2, { kind: 'bml', text: '' }, {}, { includeDraft: true }), 'AST-BML-001'));
});

test('dom detector uses the selector pack through the adapter', () => {
  const eff = R.mergePacks([{ layer: 'customer', rules: [{ id: 'CUS-UI-1', title: 't', severity: 'Low', message: 'No total', fix: 'f', detector: { type: 'dom', selector_ref: 'quote_total', condition: 'absent' } }] }]);
  const fakeDoc = (has) => ({ title: 'x', querySelector: (s) => (has && s === "[name='totalOneTimeNetAmount_t']" ? { tagName: 'INPUT', value: '100.00' } : null), querySelectorAll: () => [] });
  const r1 = R.evaluate(eff, { kind: 'page' }, { dom: C.domAdapter(fakeDoc(false), selectors) });
  const r2 = R.evaluate(eff, { kind: 'page' }, { dom: C.domAdapter(fakeDoc(true), selectors) });
  assert.equal(r1[0].status, 'FAIL');
  assert.equal(r2[0].status, 'PASS');
});

test('page detection is driven by the selector pack', () => {
  const doc = { title: 'Oracle CPQ', querySelector: (s) => (s === "input[name='variableName']" ? { tagName: 'INPUT', value: 'calcDiscount' } : null), querySelectorAll: () => [] };
  const loc = new URL('https://acme-test.bigmachines.com/admin/bm/lib/edit_function.jsp?id=12');
  const c1 = C.detect(loc, doc, selectors, { found: true, kind: 'codemirror5', count: 1 });
  assert.equal(c1.pageType, 'bml_editor');
  assert.equal(c1.objectName, 'calcDiscount');
  const c2 = C.detect(new URL('https://acme.bigmachines.com/commerce/buyside/document.jsp?bs_id=777'), { title: '', querySelector: () => null, querySelectorAll: () => [] }, selectors, { found: false });
  assert.equal(c2.pageType, 'transaction');
  assert.equal(c2.objectName, '777');
  const c3 = C.detect(new URL('https://acme.bigmachines.com/somewhere/else'), { title: '', querySelector: () => null, querySelectorAll: () => [] }, selectors, { found: false });
  assert.equal(c3.recognised, false);
  const c4 = C.detect(new URL('https://acme.bigmachines.com/x/y'), doc, selectors, { found: true, kind: 'textarea', count: 1 });
  assert.equal(c4.pageType, 'bml_editor');
});

test('environment detection: registered, guessed, unknown treated as no-recording', () => {
  const envs = [{ host: 'acme-*.bigmachines.com', label: 'Acme non-prod', type: 'TEST' }, { host: 'acme.bigmachines.com', label: 'Acme', type: 'PROD' }];
  assert.equal(S.envFor('https://acme-sit.bigmachines.com/x', envs).type, 'TEST');
  assert.equal(S.envFor('https://acme.bigmachines.com/x', envs).type, 'PROD');
  assert.equal(S.envFor('https://foo-uat.bigmachines.com/x', []).type, 'UAT');
  const unk = S.envFor('https://foo.bigmachines.com/x', []);
  assert.equal(unk.type, 'UNKNOWN');
  assert.equal(S.recordingAllowed(unk, {}), false);
  assert.equal(S.recordingAllowed({ type: 'PROD' }, { recordOnProd: false }), false);
  assert.equal(S.recordingAllowed({ type: 'PROD' }, { recordOnProd: true }), true);
  assert.equal(S.recordingAllowed({ type: 'TEST' }, {}), true);
});

test('performance: 5,000-line function lints well inside the page budget', () => {
  const body = [];
  for (let i = 0; i < 1000; i++) body.push('for a in list' + i + ' {', '  if (a > ' + i + ' and b) { v = bmql("q"); }', '  discount = ' + (i % 50) + ';', '}', 'url = "https://h' + i + '.example.com";');
  const src = body.join('\n');
  const eff = R.mergePacks([baseline, customer], { now: '2026-12-05' });
  const t0 = process.hrtime.bigint();
  const res = R.evaluate(eff, { kind: 'bml', text: src });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(res.length > 5);
  assert.ok(ms < 400, 'took ' + ms + ' ms');
});

// Dumps JS engine output for the shared vectors (consumed by tests/py/test_parity.py).
const path = require('path');
const root = path.resolve(__dirname, '../..');
const R = require(path.join(root, 'extension/src/engine/rules.js'));
const B = require(path.join(root, 'extension/src/engine/bml.js'));
const V = require(path.join(root, 'tests/vectors/cases.json'));
const invalid = require(path.join(root, 'tests/vectors/invalid-packs.json'));
const packs = {
  baseline: require(path.join(root, 'extension/config/starter-baseline.json')),
  customer: require(path.join(root, 'extension/config/sample-customer.json')),
  project: V.project_pack,
  catalogue: require(path.join(root, 'tests/vectors/catalogue-sample-pack.json'))
};
const out = { cases: [], invalid: [], valid: {} };
for (const c of V.cases) {
  const eff = R.mergePacks(c.packs.map(p => packs[p]), { now: V.now });
  const target = JSON.parse(JSON.stringify(c.target));
  if (target.metadata === null) delete target.metadata;
  const res = R.evaluate(eff, target, c.ctx, { role: c.role || undefined, lang: c.lang || undefined });
  res.forEach(r => delete r.ms);
  out.cases.push({ name: c.name, facts: B.analyse(c.target.text || ''), results: res, summary: R.summarize(res), notices: eff.notices, versions: eff.versions, thresholds: eff.thresholds });
}
for (const p of invalid) {
  const v = R.validatePack(p, {});
  out.invalid.push({ ok: v.ok, errors: v.errors.map(e => e.path + ' | ' + e.msg.split(':')[0]).sort(), warnings: v.warnings.map(w => w.path).sort() });
}
for (const k of ['baseline', 'customer', 'project']) {
  const known = k === 'baseline' ? [] : Object.keys(packs.baseline.thresholds).concat(k === 'project' ? Object.keys(packs.customer.thresholds) : []);
  out.valid[k] = R.validatePack(packs[k], { knownThresholds: known });
}
process.stdout.write(JSON.stringify(out));

import test from 'node:test';
import assert from 'node:assert/strict';
import { collectAdvisories, evaluateAudit, formatReport } from '../../scripts/audit-gate.mjs';

const adv = (id, name, severity, extra = {}) => ({
  source: Math.floor(Math.random() * 1e7),
  name,
  dependency: name,
  title: `${name} problem`,
  url: `https://github.com/advisories/${id}`,
  severity,
  range: '<1.0.0',
  ...extra,
});
// Same shape as `npm audit --json`: one entry per package, `via` mixes advisory objects and names of other packages.
const audit = (...entries) => ({ vulnerabilities: Object.fromEntries(entries) });
const NOW = Date.parse('2026-11-18T00:00:00Z');
const exception = (id, over = {}) => ({
  id,
  package: 'x',
  severity: 'high',
  reason: 'not reachable',
  plan: 'upgrade in 2.6',
  reviewBy: '2027-01-31',
  ...over,
});

test('collectAdvisories dedupes by advisory id and ignores package-name pointers', () => {
  const a = adv('GHSA-aaaa-aaaa-aaaa', 'undici', 'high');
  const found = collectAdvisories(audit(['undici', { via: [a] }], ['@firebase/auth', { via: ['undici', a] }]));
  assert.equal(found.size, 1);
  assert.equal(found.get('GHSA-aaaa-aaaa-aaaa').name, 'undici');
});

test('a high advisory that is not accepted fails the gate', () => {
  const r = evaluateAudit(audit(['pkg', { via: [adv('GHSA-new1-new1-new1', 'pkg', 'high')] }]), { accepted: [] }, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.failures[0].why, 'NOT_ACCEPTED');
});

test('an accepted high advisory passes while its review date is in the future', () => {
  const r = evaluateAudit(
    audit(['pkg', { via: [adv('GHSA-ok01-ok01-ok01', 'pkg', 'high')] }]),
    { accepted: [exception('GHSA-ok01-ok01-ok01')] },
    NOW,
  );
  assert.equal(r.ok, true);
  assert.equal(r.accepted.length, 1);
});

test('an accepted advisory fails again once its review date has passed', () => {
  const r = evaluateAudit(
    audit(['pkg', { via: [adv('GHSA-old1-old1-old1', 'pkg', 'high')] }]),
    { accepted: [exception('GHSA-old1-old1-old1', { reviewBy: '2026-11-17' })] },
    NOW,
  );
  assert.equal(r.ok, false);
  assert.equal(r.failures[0].why, 'EXCEPTION_EXPIRED');
});

test('an exception without a reason, plan or review date does not count', () => {
  for (const missing of ['reason', 'plan', 'reviewBy']) {
    const r = evaluateAudit(
      audit(['pkg', { via: [adv('GHSA-inc1-inc1-inc1', 'pkg', 'high')] }]),
      { accepted: [exception('GHSA-inc1-inc1-inc1', { [missing]: '' })] },
      NOW,
    );
    assert.equal(r.ok, false, `missing ${missing}`);
    assert.equal(r.failures[0].why, 'EXCEPTION_INCOMPLETE');
  }
});

test('a critical advisory can never be accepted', () => {
  const r = evaluateAudit(
    audit(['pkg', { via: [adv('GHSA-crit-crit-crit', 'pkg', 'critical')] }]),
    { accepted: [exception('GHSA-crit-crit-crit', { severity: 'critical' })] },
    NOW,
  );
  assert.equal(r.ok, false);
  assert.equal(r.failures[0].why, 'CRITICAL_NEVER_ACCEPTED');
});

test('moderate and low advisories are below the gate; baseline entries that no longer apply are reported as stale', () => {
  const r = evaluateAudit(
    audit(['pkg', { via: [adv('GHSA-mod1-mod1-mod1', 'pkg', 'moderate'), adv('GHSA-low1-low1-low1', 'pkg', 'low')] }]),
    { accepted: [exception('GHSA-gone-gone-gone')] },
    NOW,
  );
  assert.equal(r.ok, true);
  assert.equal(r.informational.length, 2);
  assert.deepEqual(r.stale, ['GHSA-gone-gone-gone']);
  assert.match(formatReport(r), /Stale baseline entries/);
});

test('failOn can be tightened to moderate', () => {
  const r = evaluateAudit(
    audit(['pkg', { via: [adv('GHSA-mod2-mod2-mod2', 'pkg', 'moderate')] }]),
    { failOn: 'moderate', accepted: [] },
    NOW,
  );
  assert.equal(r.ok, false);
});

test('the committed baseline is well formed: every entry has a reason, a plan and a future-dated or valid review date', async () => {
  const { readFileSync } = await import('node:fs');
  const baseline = JSON.parse(readFileSync(new URL('../../security/audit-baseline.json', import.meta.url), 'utf8'));
  assert.ok(baseline.accepted.length > 0);
  const ids = new Set();
  for (const e of baseline.accepted) {
    assert.match(e.id, /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
    assert.ok(!ids.has(e.id), `duplicate ${e.id}`);
    ids.add(e.id);
    assert.ok(e.reason.length > 20 && e.plan.length > 10, `${e.id} needs a real reason and plan`);
    assert.ok(Number.isFinite(Date.parse(e.reviewBy)), `${e.id} needs a valid reviewBy date`);
    assert.notEqual(e.severity, 'critical', 'critical advisories cannot be accepted');
  }
});

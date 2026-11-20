#!/usr/bin/env node
// Dependency audit gate for CI.
//
//   node scripts/audit-gate.mjs                      run `npm audit --omit=dev --json` and evaluate it
//   node scripts/audit-gate.mjs --json-file x.json   evaluate a saved audit result (offline, tests)
//   node scripts/audit-gate.mjs --allow-unavailable  exit 0 when the registry cannot be reached (local use only, never in CI)
//
// Policy (security/audit-baseline.json):
//   * a high or critical advisory fails the build unless it is listed in `accepted` with a reason, a plan and a review date;
//   * an accepted advisory whose review date has passed fails the build again, so exceptions cannot be forgotten;
//   * a CRITICAL advisory can never be accepted;
//   * baseline entries whose advisory has disappeared are reported so they can be deleted.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

/** Every distinct advisory in an `npm audit --json` result, keyed by GHSA id (or the numeric source id). */
export function collectAdvisories(audit) {
  const found = new Map();
  const vulnerabilities = (audit && audit.vulnerabilities) || {};
  for (const entry of Object.values(vulnerabilities)) {
    for (const via of entry.via || []) {
      if (typeof via === 'string') continue; // a transitive pointer to another package, not an advisory itself
      const id =
        String(via.url || '')
          .split('/')
          .pop() || `source-${via.source}`;
      if (!found.has(id)) {
        found.set(id, { id, name: via.name, severity: via.severity, title: via.title, url: via.url, range: via.range });
      }
    }
  }
  return found;
}

/**
 * @param {object} audit     parsed `npm audit --json`
 * @param {object} baseline  parsed security/audit-baseline.json
 * @param {number} now       epoch ms (injectable for tests)
 */
export function evaluateAudit(audit, baseline, now = Date.now()) {
  const failOn = SEVERITY_RANK[(baseline && baseline.failOn) || 'high'];
  const accepted = new Map(((baseline && baseline.accepted) || []).map((a) => [a.id, a]));
  const advisories = collectAdvisories(audit);
  const failures = [];
  const accepted_ = [];
  const informational = [];

  for (const adv of advisories.values()) {
    const rank = SEVERITY_RANK[adv.severity] ?? 0;
    if (rank < failOn) {
      informational.push(adv);
      continue;
    }
    const exception = accepted.get(adv.id);
    if (adv.severity === 'critical') {
      failures.push({ ...adv, why: 'CRITICAL_NEVER_ACCEPTED' });
    } else if (!exception) {
      failures.push({ ...adv, why: 'NOT_ACCEPTED' });
    } else if (!exception.reason || !exception.plan || !exception.reviewBy) {
      failures.push({ ...adv, why: 'EXCEPTION_INCOMPLETE' });
    } else if (Date.parse(exception.reviewBy) < now) {
      failures.push({ ...adv, why: 'EXCEPTION_EXPIRED', reviewBy: exception.reviewBy });
    } else {
      accepted_.push({ ...adv, reviewBy: exception.reviewBy });
    }
  }

  const stale = [...accepted.keys()].filter((id) => !advisories.has(id));
  return { ok: failures.length === 0, failures, accepted: accepted_, informational, stale };
}

export function formatReport(result) {
  const lines = [];
  const line = (a) => `  ${a.id}  [${a.severity}] ${a.name} ${a.range || ''} - ${a.title}`;
  if (result.accepted.length) {
    lines.push(`Accepted exceptions (${result.accepted.length}):`);
    for (const a of result.accepted) lines.push(`${line(a)}\n      review by ${a.reviewBy}`);
  }
  if (result.informational.length)
    lines.push(`Below the gate (${result.informational.length} lower-severity advisories): fix opportunistically.`);
  if (result.stale.length)
    lines.push(`Stale baseline entries, remove them from security/audit-baseline.json: ${result.stale.join(', ')}`);
  if (result.failures.length) {
    lines.push(`\nFAILED - ${result.failures.length} advisory(ies) violate the policy:`);
    for (const f of result.failures)
      lines.push(`${line(f)}\n      -> ${f.why}${f.reviewBy ? ` (review date was ${f.reviewBy})` : ''}`);
  } else {
    lines.push('\nAudit gate passed.');
  }
  return lines.join('\n');
}

function runCli() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..');
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--json-file');
  const allowUnavailable = args.includes('--allow-unavailable');
  const baseline = JSON.parse(readFileSync(path.join(root, 'security', 'audit-baseline.json'), 'utf8'));

  let raw;
  if (fileIdx !== -1) {
    raw = readFileSync(args[fileIdx + 1], 'utf8');
  } else {
    const r = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    raw = r.stdout; // npm audit exits non-zero when it finds something; the JSON is still on stdout
  }

  let audit;
  try {
    audit = JSON.parse(raw);
  } catch {
    audit = null;
  }
  if (!audit || audit.error || !audit.vulnerabilities) {
    const detail =
      audit && audit.error ? `${audit.error.code || ''} ${audit.error.summary || ''}`.trim() : 'no parsable output';
    console.error(`Audit could not run (${detail}).`);
    process.exit(allowUnavailable ? 0 : 2); // fail closed in CI
  }

  const result = evaluateAudit(audit, baseline);
  console.log(formatReport(result));
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();

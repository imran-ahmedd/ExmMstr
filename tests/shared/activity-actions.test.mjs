// The browser may only write the activity-log actions listed in src/shared/audit/activityActions.js (the tightened rules enforce the
// list). This test reads the app's own source, so a new `logActivity(...)` call with a new action name cannot ship unnoticed: the entry
// would silently be refused by the rules once they are tightened, and the admin's activity feed would lose it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PUBLISHED_STATUSES } from '../../src/shared/permissions/tenant.js';
import { CLIENT_ACTIVITY_ACTIONS, PAPER_WORKFLOW_STATUSES } from '../../src/shared/audit/activityActions.js';

const LEGACY = path.resolve(import.meta.dirname, '../../src/legacy');

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.jsx?$/.test(entry.name)) yield full;
  }
}

// logActivity(institutionId, user.uid, 'member.invite', ...) or logActivity(institutionId, user.uid, `paper.${to}`, ...)
const CALL = /logActivity\(\s*[^,()]+,\s*[^,()]+,\s*(?:'([^']*)'|`([^`]*)`)/g;

function actionsInSource() {
  const found = [];
  for (const file of sourceFiles(LEGACY)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(CALL)) {
      const where = `${path.relative(LEGACY, file)}`;
      if (m[1] !== undefined) found.push({ action: m[1], where });
      else if (m[2].startsWith('paper.${') && /^paper\.\$\{\w+\}$/.test(m[2]))
        for (const status of PAPER_WORKFLOW_STATUSES) found.push({ action: `paper.${status}`, where });
      else
        assert.fail(`${where}: this logActivity call builds its action in a way this test cannot expand: \`${m[2]}\``);
    }
  }
  return found;
}

test('the scanner finds the real call sites (so a pass means something)', () => {
  const found = actionsInSource();
  assert.ok(found.length >= 7, `only ${found.length} actions found`);
  for (const action of ['member.invite', 'paper.create', 'paper.review', 'questions.delete'])
    assert.ok(
      found.some((f) => f.action === action),
      `${action} was not found`,
    );
});

test('every action the app logs is on the list the rules will accept, and the list holds nothing the app never logs', () => {
  const found = actionsInSource();
  const logged = new Set(found.map((f) => f.action));
  for (const { action, where } of found)
    assert.ok(
      CLIENT_ACTIVITY_ACTIONS.includes(action),
      `${where} logs "${action}", which is not in CLIENT_ACTIVITY_ACTIONS`,
    );
  for (const action of CLIENT_ACTIVITY_ACTIONS)
    assert.ok(logged.has(action), `"${action}" is listed but nothing logs it`);
});

test('the list is well formed: unique, dotted lower-case names, short, and the workflow statuses are the ones the rules know', () => {
  assert.equal(new Set(CLIENT_ACTIVITY_ACTIONS).size, CLIENT_ACTIVITY_ACTIONS.length);
  for (const action of CLIENT_ACTIVITY_ACTIONS) assert.match(action, /^[a-z]+(\.[a-z]+)+$/, action);
  assert.ok(Math.max(...CLIENT_ACTIVITY_ACTIONS.map((a) => a.length)) <= 40);
  for (const status of PUBLISHED_STATUSES) assert.ok(PAPER_WORKFLOW_STATUSES.includes(status), status);
  assert.deepEqual(PAPER_WORKFLOW_STATUSES, ['draft', 'review', 'approved', 'published']);
});

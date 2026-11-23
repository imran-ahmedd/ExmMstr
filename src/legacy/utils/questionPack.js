import { questionMarks } from './marks.js';
import { searchTextOf, fingerprintOf } from './question.js';

// The metadata fields a question carries besides its body.
export const META = ['className', 'group', 'department', 'subject', 'chapter', 'topic'];

// The flat Firestore document a question is stored as (without owner, status, version and timestamps, which the writer adds).
// Kept in its own file, free of Firebase imports, so the server tests can pack real questions with the exact same code.
export function packQuestion(q, institutionId) {
  const out = {
    institutionId, type: q.type, marks: questionMarks(q), difficulty: q.difficulty || 'medium', tags: q.tags || [],
    searchText: searchTextOf(q), fingerprint: fingerprintOf(q), data: JSON.stringify(q.body || {}),
  };
  META.forEach((k) => { out[k] = q[k] || ''; });
  return out;
}

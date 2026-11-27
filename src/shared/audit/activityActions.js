// The entries of the ACTIVITY FEED that the browser is allowed to write (collection `activityLogs`).
//
// Activity logs are a convenience feed for institution admins, written by the browser, so they are NOT evidence: a member can always
// write a true-looking entry about something that did not happen. What the tightened rules (docs/phase-2/04-RULES-R3.md) take away is
// the cheap forgery: invented action names, extra fields, back-dated times. The evidence is `auditLogs`, written only by the server.
//
// The list is closed on purpose. tests/shared/activity-actions.test.mjs reads the app's source and fails if a call site writes an action
// that is not listed here, so adding a new logged action means adding it here AND regenerating the rules (`npm run rules:r3`).
export const PAPER_WORKFLOW_STATUSES = ['draft', 'review', 'approved', 'published'];

export const CLIENT_ACTIVITY_ACTIONS = [
  'member.invite',
  'paper.create',
  ...PAPER_WORKFLOW_STATUSES.map((status) => `paper.${status}`),
  'questions.delete',
];

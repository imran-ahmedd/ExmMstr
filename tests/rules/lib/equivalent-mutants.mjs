// Mutants of the rules that NO case can tell apart from the real rules, because they do not change what the rules decide.
//
// `npm run rules:mutation` (scripts/rules-mutation.mjs) weakens every condition of firestore.rules and firestore.rules.r3 one at a time
// and runs the case table against the result (tests/rules/lib/mutation.mjs). A mutant that survives is either one of these or a
// missing case. The list has to stay EXACT in both directions: a survivor that is not listed fails the run (add a case, or explain it
// here), and a listed mutant that is killed now fails it too (delete the entry). Without the second half this file would turn into a
// place where gaps are hidden.
//
// `suites`: which of the two rule files the entry applies to ('base' = firestore.rules, 'r3' = firestore.rules.r3).
// `where` / `label`: exactly as the report prints them. `count`: how many mutants carry that same name (default 1).

const BOTH = ['base', 'r3'];

export const EQUIVALENT_MUTANTS = [
  // ------------------------------------------------------------------------------------------------ role helper functions
  {
    suites: BOTH,
    where: 'function canVersion',
    label: 'or: keep only the left (drop `canPublishPapers(r)`)',
    reason:
      'the roles that may publish (institution_admin, examination_controller) can also review, and canReviewPapers(r) is already one ' +
      'of the alternatives: the third alternative adds no role',
  },
  {
    suites: ['r3'],
    where: 'function canWritePapers',
    label: 'drop list item "institution_admin"',
    reason:
      'in the R3 rules canWritePapers() is only used by paperDelete() (whose first alternative already admits the administrator) and ' +
      'by canVersion() (whose canReviewPapers() alternative admits the administrator); creating a paper, its other use, is `if false` ' +
      'there. In today\'s rules the same mutant IS killed (by "create a draft").',
  },

  // ------------------------------------------------------------------------------------------------ the paper status machine
  // paperUpdate(o, n) is  A || B || C || D  with
  //   A  canEdit && o.status == 'draft' && (!changed || n.status in ['draft', 'review'])
  //   B  canEdit && changed && statusOnly && o.status == 'review' && n.status == 'draft'
  //   C  changed && statusOnly && canReviewPapers(r) && ((review -> approved|draft) || (approved -> draft))
  //   D  changed && statusOnly && canPublishPapers(r) && ((approved -> published) || (published -> approved))
  {
    suites: BOTH,
    where: 'function paperUpdate',
    label: 'or: keep only the right (drop `!changed`)',
    reason:
      'in A the status is "draft" before; when it is unchanged it is "draft" after, and "draft" is in the list of allowed new ' +
      'statuses, so `!changed` and the list item "draft" are each redundant given the other (the next entry is the same fact)',
  },
  {
    suites: BOTH,
    where: 'function paperUpdate',
    label: 'drop list item "draft"',
    reason: 'see the entry before: with `!changed` present the list item "draft" never decides anything',
  },
  {
    suites: BOTH,
    where: 'function paperUpdate',
    label: 'and: keep only the left (drop `changed`)',
    reason: '`changed` in B is implied by the pair that follows it: review -> draft changes the status',
  },
  {
    suites: BOTH,
    where: 'function paperUpdate',
    label: 'and: keep only the right (drop `changed`)',
    count: 2,
    reason:
      '`changed` in C and in D is implied by the status pairs that follow it: review -> approved|draft, approved -> draft, ' +
      'approved -> published and published -> approved all change the status',
  },

  // ------------------------------------------------------------------------------------------ the academic collections rule
  {
    suites: BOTH,
    where: '/{coll}/{docId} #2',
    label: 'and: keep only the left (drop `signedIn()`)',
    reason:
      'roleIn() reads request.auth.uid, which is an error for a signed-out request, and an error denies: the explicit signedIn() is ' +
      'kept for readability',
  },
  {
    suites: BOTH,
    where: '/{coll}/{docId} #3',
    label: 'and: keep only the left (drop `signedIn()`)',
    reason: 'same as #2 for update: the rule also starts from roleIn(), which is an error without a sign-in',
  },
  {
    suites: BOTH,
    where: '/{coll}/{docId} #4',
    label: 'and: keep only the left (drop `signedIn()`)',
    reason: 'same as #2 for delete: the rule also starts from roleIn(), which is an error without a sign-in',
  },

  // ---------------------------------------------------------------------------------------------------- R3 additions
  {
    suites: ['r3'],
    where: 'function paidLayoutBlocked',
    label: 'and: keep only the right (drop `hasLayout(o)`)',
    reason:
      'the guard keeps `layoutId(o)` from being evaluated on a paper that has no design (an error). Whether the mutant behaves ' +
      'differently depends on how Firestore treats an error on one side of `&&` when the other side is false: if errors are absorbed ' +
      '(the interpreter\'s default, as in CEL) nothing changes, if the left error wins the case "paid institution, paper without ' +
      'any design gets a paid layout" would show it. The emulator run settles this; the guard is correct under both readings.',
  },
  {
    suites: ['r3'],
    where: '/users/{uid} #3',
    label: 'and: keep only the left (drop `request.resource.data.uid == resource.data.uid`)',
    reason:
      'the R3 whitelist `affectedKeys().hasOnly([displayName, photoURL, prefs, updatedAt])` does not contain `uid`, so the uid cannot ' +
      "change anyway; the older condition stays because R3 only ever adds conditions to today's rules",
  },
];

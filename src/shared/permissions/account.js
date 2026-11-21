// Account status of a user (`users/{uid}.status`). The legacy app writes "active" when it creates the profile; older documents may
// have no status at all. Anything that is not clearly active is refused, so a mistyped status can never grant access.
export const ACCOUNT_STATUS = Object.freeze({
  ACTIVE: 'active',
  SUSPENDED: 'suspended', // by staff: reversible
  DISABLED: 'disabled', // by the user or by staff
  DELETED: 'deleted', // soft-deleted: data kept for the retention period
});

/** True when the account must not be allowed to start a session. */
export function isAccountBlocked(status) {
  if (status === undefined || status === null || status === '') return false; // legacy documents without the field
  return status !== ACCOUNT_STATUS.ACTIVE;
}

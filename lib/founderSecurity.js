// Founder seat and super admin protection (audit finding M3).
// FOUNDER_CEO is the super admin. Only the super admin may grant or remove a
// founder role, and the last active super admin must always remain.
const FOUNDER_ROLES = Object.freeze([
  'FOUNDER_CEO',
  'FOUNDER_CTO',
  'FOUNDER_COO',
  'FOUNDER_CFO',
  'FOUNDER_CCO'
]);
const SUPER_ADMIN_ROLE = 'FOUNDER_CEO';
const FOUNDER_ROLE_ERROR = 'Only the super admin can assign or remove a founder role.';
const LAST_SUPER_ADMIN_ERROR = 'You cannot deactivate, delete or demote the last active super admin.';

function isFounderRole(role) {
  return FOUNDER_ROLES.includes(role);
}

function isSuperAdmin(role) {
  return role === SUPER_ADMIN_ROLE;
}

// Returns an error message when the actor may not make this change, or null.
// nextRole === undefined means the role is not changed.
// nextRole === null means the user is deleted (the role is removed).
function founderRoleChangeError({
  actorRole,
  targetRole,
  nextRole,
  targetIsActive = true,
  nextIsActive = true
} = {}) {
  if (isSuperAdmin(actorRole)) return null;

  const roleChanges = nextRole !== undefined && nextRole !== targetRole;
  const grantsFounder = roleChanges && isFounderRole(nextRole);
  const removesFounder = isFounderRole(targetRole) && (
    nextRole === null ||
    roleChanges ||
    (targetIsActive && nextIsActive === false)
  );

  if (grantsFounder || removesFounder) return FOUNDER_ROLE_ERROR;
  return null;
}

// Returns an error message when the change would remove the last active super
// admin, or null. otherActiveSuperAdmins excludes the target user.
function lastSuperAdminError({
  targetRole,
  targetIsActive = true,
  nextRole,
  nextIsActive,
  otherActiveSuperAdmins = 0
} = {}) {
  if (targetRole !== SUPER_ADMIN_ROLE || !targetIsActive) return null;

  const staysActiveSuperAdmin = nextIsActive !== false &&
    (nextRole === undefined || nextRole === SUPER_ADMIN_ROLE);
  if (staysActiveSuperAdmin) return null;
  if (otherActiveSuperAdmins > 0) return null;

  return LAST_SUPER_ADMIN_ERROR;
}

module.exports = {
  FOUNDER_ROLES,
  SUPER_ADMIN_ROLE,
  FOUNDER_ROLE_ERROR,
  LAST_SUPER_ADMIN_ERROR,
  isFounderRole,
  isSuperAdmin,
  founderRoleChangeError,
  lastSuperAdminError
};

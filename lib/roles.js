// Single source of truth for system roles and what each role may do.
// Route access is always checked from the live user role against this map.
const ROLE_PERMISSIONS = Object.freeze({
  FOUNDER_CEO: Object.freeze([
    'manage_team',
    'view_audit',
    'manage_portfolio',
    'delete_leads',
    'manage_leads',
    'manage_clients',
    'manage_projects',
    'manage_support',
    'manage_finance',
    'view_analytics',
    'manage_client_communication'
  ]),
  FOUNDER_CTO: Object.freeze([
    'manage_team',
    'view_audit',
    'manage_portfolio',
    'delete_leads',
    'manage_leads',
    'manage_clients',
    'manage_projects',
    'manage_support',
    'manage_finance',
    'view_analytics',
    'manage_client_communication'
  ]),
  FOUNDER_COO: Object.freeze([
    'manage_clients',
    'manage_projects',
    'manage_support',
    'view_analytics',
    'manage_client_communication'
  ]),
  FOUNDER_CFO: Object.freeze([
    'manage_clients',
    'manage_finance',
    'view_analytics'
  ]),
  FOUNDER_CCO: Object.freeze([
    'manage_leads',
    'manage_clients',
    'manage_support',
    'manage_finance',
    'manage_client_communication'
  ]),
  EXECUTIVE_TECHNICAL_DIRECTOR: Object.freeze([
    'manage_team',
    'view_audit',
    'manage_portfolio',
    'delete_leads',
    'manage_leads',
    'manage_clients',
    'manage_projects',
    'manage_support',
    'manage_finance',
    'view_analytics',
    'manage_client_communication'
  ]),
  BUSINESS_DEVELOPMENT: Object.freeze([
    'manage_leads',
    'manage_clients',
    'manage_support',
    'manage_finance'
  ]),
  MARKETING: Object.freeze([
    'view_analytics'
  ]),
  ENGINEER: Object.freeze([
    'manage_projects',
    'manage_client_communication'
  ]),
  CLIENT: Object.freeze([
    'view_projects'
  ])
});

const SYSTEM_ROLES = Object.freeze(Object.keys(ROLE_PERMISSIONS));
const STAFF_ROLES = Object.freeze(SYSTEM_ROLES.filter(role => role !== 'CLIENT'));

function isValidRole(role) {
  return typeof role === 'string' && Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role);
}

// Returns a fresh array so callers can store or edit it safely.
function permissionsFor(role) {
  return isValidRole(role) ? [...ROLE_PERMISSIONS[role]] : [];
}

function hasPermission(role, permission) {
  return isValidRole(role) && ROLE_PERMISSIONS[role].includes(permission);
}

module.exports = {
  ROLE_PERMISSIONS,
  SYSTEM_ROLES,
  STAFF_ROLES,
  isValidRole,
  permissionsFor,
  hasPermission
};

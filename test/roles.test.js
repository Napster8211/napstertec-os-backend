const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROLE_PERMISSIONS,
  SYSTEM_ROLES,
  STAFF_ROLES,
  isValidRole,
  permissionsFor,
  hasPermission
} = require('../lib/roles');
const { selfRemovalError } = require('../lib/teamProfile');

const root = path.join(__dirname, '..');
const FOUNDERS = ['FOUNDER_CEO', 'FOUNDER_CTO', 'FOUNDER_COO', 'FOUNDER_CFO', 'FOUNDER_CCO'];
const ALL_STAFF_PERMISSIONS = [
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
];

const plain = value => JSON.parse(JSON.stringify(value));

test('role map matches the approved role-to-permission table', () => {
  assert.deepEqual(plain(ROLE_PERMISSIONS), {
    FOUNDER_CEO: ALL_STAFF_PERMISSIONS,
    FOUNDER_CTO: ALL_STAFF_PERMISSIONS,
    FOUNDER_COO: ['manage_clients', 'manage_projects', 'manage_support', 'view_analytics', 'manage_client_communication'],
    FOUNDER_CFO: ['manage_clients', 'manage_finance', 'view_analytics'],
    FOUNDER_CCO: ['manage_leads', 'manage_clients', 'manage_support', 'manage_finance', 'manage_client_communication'],
    EXECUTIVE_TECHNICAL_DIRECTOR: ALL_STAFF_PERMISSIONS,
    BUSINESS_DEVELOPMENT: ['manage_leads', 'manage_clients', 'manage_support', 'manage_finance'],
    MARKETING: ['view_analytics'],
    ENGINEER: ['manage_projects', 'manage_client_communication'],
    CLIENT: ['view_projects']
  });
});

test('role map covers every SystemRole in the Prisma schema', () => {
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const enumBlock = schema.match(/enum SystemRole \{([\s\S]*?)\}/);
  assert.ok(enumBlock, 'SystemRole enum must exist');
  const schemaRoles = enumBlock[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  assert.deepEqual(schemaRoles, [...FOUNDERS, 'EXECUTIVE_TECHNICAL_DIRECTOR', 'BUSINESS_DEVELOPMENT', 'MARKETING', 'ENGINEER', 'CLIENT']);
  for (const role of schemaRoles) {
    assert.ok(isValidRole(role), `missing role in map: ${role}`);
    assert.ok(Array.isArray(ROLE_PERMISSIONS[role]), `permissions missing for ${role}`);
  }
  assert.deepEqual([...SYSTEM_ROLES].sort(), [...schemaRoles].sort());
});

test('STAFF_ROLES holds every non-client role and includes all founders', () => {
  assert.equal(STAFF_ROLES.includes('CLIENT'), false);
  assert.equal(STAFF_ROLES.length, 9);
  for (const role of FOUNDERS) assert.ok(STAFF_ROLES.includes(role));
  assert.deepEqual([...STAFF_ROLES].sort(), [...SYSTEM_ROLES].filter(role => role !== 'CLIENT').sort());
});

test('founder roles get the expected permissions and nothing more', () => {
  for (const role of ['FOUNDER_CEO', 'FOUNDER_CTO']) {
    for (const permission of ALL_STAFF_PERMISSIONS) assert.equal(hasPermission(role, permission), true);
    assert.equal(hasPermission(role, 'view_projects'), false);
  }

  assert.equal(hasPermission('FOUNDER_COO', 'manage_clients'), true);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_projects'), true);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_support'), true);
  assert.equal(hasPermission('FOUNDER_COO', 'view_analytics'), true);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_finance'), false);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_leads'), false);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_team'), false);

  assert.equal(hasPermission('FOUNDER_CFO', 'manage_clients'), true);
  assert.equal(hasPermission('FOUNDER_CFO', 'manage_finance'), true);
  assert.equal(hasPermission('FOUNDER_CFO', 'view_analytics'), true);
  assert.equal(hasPermission('FOUNDER_CFO', 'manage_leads'), false);
  assert.equal(hasPermission('FOUNDER_CFO', 'manage_team'), false);

  assert.equal(hasPermission('FOUNDER_CCO', 'manage_leads'), true);
  assert.equal(hasPermission('FOUNDER_CCO', 'manage_clients'), true);
  assert.equal(hasPermission('FOUNDER_CCO', 'manage_support'), true);
  assert.equal(hasPermission('FOUNDER_CCO', 'manage_finance'), true);
  assert.equal(hasPermission('FOUNDER_CCO', 'manage_projects'), false);
  assert.equal(hasPermission('FOUNDER_CCO', 'view_analytics'), false);
  assert.equal(hasPermission('FOUNDER_CCO', 'manage_client_communication'), true);

  assert.equal(hasPermission('FOUNDER_CFO', 'manage_client_communication'), false);
  assert.equal(hasPermission('FOUNDER_CTO', 'manage_client_communication'), true);
  assert.equal(hasPermission('FOUNDER_COO', 'manage_client_communication'), true);
  assert.equal(hasPermission('FOUNDER_CEO', 'manage_client_communication'), true);
});

test('legacy and support roles keep their scoped access', () => {
  for (const permission of ALL_STAFF_PERMISSIONS) {
    assert.equal(hasPermission('EXECUTIVE_TECHNICAL_DIRECTOR', permission), true);
  }
  assert.deepEqual(permissionsFor('BUSINESS_DEVELOPMENT'), ['manage_leads', 'manage_clients', 'manage_support', 'manage_finance']);
  assert.deepEqual(permissionsFor('MARKETING'), ['view_analytics']);
  assert.deepEqual(permissionsFor('ENGINEER'), ['manage_projects', 'manage_client_communication']);
  assert.deepEqual(permissionsFor('CLIENT'), ['view_projects']);
  assert.equal(hasPermission('CLIENT', 'manage_team'), false);
  assert.equal(hasPermission('MARKETING', 'manage_projects'), false);
  assert.equal(hasPermission('ENGINEER', 'manage_leads'), false);
  assert.equal(hasPermission('ENGINEER', 'manage_client_communication'), true);
  assert.equal(hasPermission('BUSINESS_DEVELOPMENT', 'manage_client_communication'), false);
  assert.equal(hasPermission('MARKETING', 'manage_client_communication'), false);
  assert.equal(hasPermission('CLIENT', 'manage_client_communication'), false);
});

test('role helpers validate roles and return defensive copies', () => {
  assert.equal(isValidRole('FOUNDER_CEO'), true);
  assert.equal(isValidRole('SUPER_ADMIN'), false);
  assert.equal(isValidRole(undefined), false);
  assert.equal(isValidRole(42), false);

  assert.deepEqual(permissionsFor('UNKNOWN'), []);
  const perms = permissionsFor('FOUNDER_CFO');
  perms.push('manage_team');
  assert.equal(hasPermission('FOUNDER_CFO', 'manage_team'), false);
  assert.equal(hasPermission('UNKNOWN', 'manage_clients'), false);
  assert.equal(hasPermission(undefined, 'manage_clients'), false);
});

test('migration and boot SQL add the five founder enum values without changing users', () => {
  const migration = fs.readFileSync(
    path.join(root, 'prisma/migrations/20261229140000_founder_roles/migration.sql'),
    'utf8'
  );
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

  for (const role of FOUNDERS) {
    assert.ok(migration.includes(`ALTER TYPE "SystemRole" ADD VALUE IF NOT EXISTS '${role}';`), `migration missing ${role}`);
    assert.ok(server.includes(`ALTER TYPE "SystemRole" ADD VALUE IF NOT EXISTS '${role}';`), `boot SQL missing ${role}`);
  }
  assert.equal(/UPDATE\s+"User"/i.test(migration), false);
});

test('self-removal protection applies to every role, including founders', () => {
  for (const role of [...FOUNDERS, 'EXECUTIVE_TECHNICAL_DIRECTOR']) {
    const actorId = `${role}-id`;
    assert.equal(selfRemovalError(actorId, actorId), 'You cannot remove your own account.');
    assert.equal(selfRemovalError(actorId, 'another-user-id'), null);
  }
});

test('seed.js uses the shared role permissions instead of stale hardcoded names', () => {
  const seed = fs.readFileSync(path.join(root, 'seed.js'), 'utf8');
  assert.ok(seed.includes("permissionsFor('EXECUTIVE_TECHNICAL_DIRECTOR')"));
  for (const stale of ['manage_users', 'deploy_projects', 'manage_servers', 'access_security_logs']) {
    assert.equal(seed.includes(stale), false, `seed.js still mentions ${stale}`);
  }
  assert.deepEqual(permissionsFor('EXECUTIVE_TECHNICAL_DIRECTOR'), [...ALL_STAFF_PERMISSIONS]);
});

test('dead permission files are deleted and nothing imports them', () => {
  assert.equal(fs.existsSync(path.join(root, 'middleware/authorize.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'security/rbacMatrix.js')), false);
  const importPattern = /require\(\s*['"][^'"]*(?:middleware\/authorize|security\/rbacMatrix)/;
  for (const dir of ['lib', 'test']) {
    for (const file of fs.readdirSync(path.join(root, dir))) {
      const text = fs.readFileSync(path.join(root, dir, file), 'utf8');
      assert.equal(importPattern.test(text), false, `${dir}/${file} imports deleted code`);
    }
  }
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.equal(importPattern.test(server), false);
  const seed = fs.readFileSync(path.join(root, 'seed.js'), 'utf8');
  assert.equal(importPattern.test(seed), false);
});

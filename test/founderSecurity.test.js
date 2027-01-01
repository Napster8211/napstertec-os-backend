const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  FOUNDER_ROLES,
  SUPER_ADMIN_ROLE,
  FOUNDER_ROLE_ERROR,
  LAST_SUPER_ADMIN_ERROR,
  isFounderRole,
  isSuperAdmin,
  founderRoleChangeError,
  lastSuperAdminError
} = require('../lib/founderSecurity');

const root = path.join(__dirname, '..');

test('the five founder roles and the super admin role are recognised', () => {
  assert.deepEqual([...FOUNDER_ROLES], [
    'FOUNDER_CEO', 'FOUNDER_CTO', 'FOUNDER_COO', 'FOUNDER_CFO', 'FOUNDER_CCO'
  ]);
  assert.equal(SUPER_ADMIN_ROLE, 'FOUNDER_CEO');
  for (const role of FOUNDER_ROLES) assert.equal(isFounderRole(role), true);
  assert.equal(isFounderRole('EXECUTIVE_TECHNICAL_DIRECTOR'), false);
  assert.equal(isFounderRole('ENGINEER'), false);
  assert.equal(isFounderRole('CLIENT'), false);
  assert.equal(isFounderRole(undefined), false);
  assert.equal(isSuperAdmin('FOUNDER_CEO'), true);
  assert.equal(isSuperAdmin('FOUNDER_CTO'), false);
  assert.equal(isSuperAdmin('EXECUTIVE_TECHNICAL_DIRECTOR'), false);
});

test('only the super admin can grant, remove or change a founder role', () => {
  // Non-super-admin manage_team holder (ETD) is blocked for every founder move.
  const etd = 'EXECUTIVE_TECHNICAL_DIRECTOR';
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: null, nextRole: 'FOUNDER_CTO' }),
    FOUNDER_ROLE_ERROR
  );
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'ENGINEER', nextRole: 'FOUNDER_COO' }),
    FOUNDER_ROLE_ERROR
  );
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'FOUNDER_CTO', nextRole: 'ENGINEER' }),
    FOUNDER_ROLE_ERROR
  );
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'FOUNDER_CTO', nextRole: 'FOUNDER_CFO' }),
    FOUNDER_ROLE_ERROR
  );
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'FOUNDER_CTO', nextRole: null }),
    FOUNDER_ROLE_ERROR
  );
  assert.equal(
    founderRoleChangeError({
      actorRole: etd, targetRole: 'FOUNDER_CTO', nextRole: undefined,
      targetIsActive: true, nextIsActive: false
    }),
    FOUNDER_ROLE_ERROR
  );

  // A non-founder account can still be managed by non-super-admin staff.
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'ENGINEER', nextRole: 'MARKETING' }),
    null
  );
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'ENGINEER', nextRole: undefined }),
    null
  );
  // Profile edits on a founder account with no role change stay allowed.
  assert.equal(
    founderRoleChangeError({ actorRole: etd, targetRole: 'FOUNDER_CTO', nextRole: undefined }),
    null
  );
  assert.equal(
    founderRoleChangeError({ actorRole: 'FOUNDER_CEO', targetRole: 'FOUNDER_CTO', nextRole: 'FOUNDER_CFO' }),
    null
  );
  assert.equal(
    founderRoleChangeError({ actorRole: 'FOUNDER_CEO', targetRole: null, nextRole: 'FOUNDER_CEO' }),
    null
  );
  // Other roles without manage_team are treated as non-super-admin too.
  assert.equal(
    founderRoleChangeError({ actorRole: 'ENGINEER', targetRole: null, nextRole: 'FOUNDER_CCO' }),
    FOUNDER_ROLE_ERROR
  );
});

test('the last active super admin cannot be deactivated, deleted or demoted', () => {
  const base = { targetRole: 'FOUNDER_CEO', targetIsActive: true, otherActiveSuperAdmins: 0 };
  assert.equal(lastSuperAdminError({ ...base, nextIsActive: false }), LAST_SUPER_ADMIN_ERROR);
  assert.equal(lastSuperAdminError({ ...base, nextIsActive: false, nextRole: null }), LAST_SUPER_ADMIN_ERROR);
  assert.equal(lastSuperAdminError({ ...base, nextRole: 'FOUNDER_CTO' }), LAST_SUPER_ADMIN_ERROR);
  assert.equal(lastSuperAdminError({ ...base, nextRole: 'ENGINEER' }), LAST_SUPER_ADMIN_ERROR);

  // Other changes are allowed.
  assert.equal(lastSuperAdminError({ ...base, nextRole: 'FOUNDER_CEO', nextIsActive: true }), null);
  assert.equal(lastSuperAdminError({ ...base, nextRole: undefined, nextIsActive: undefined }), null);
  // Another active super admin exists.
  assert.equal(lastSuperAdminError({ ...base, nextIsActive: false, otherActiveSuperAdmins: 1 }), null);
  assert.equal(lastSuperAdminError({ ...base, nextRole: 'ENGINEER', otherActiveSuperAdmins: 2 }), null);
  // An inactive target or a non-CEO target is allowed.
  assert.equal(lastSuperAdminError({ ...base, targetIsActive: false, nextIsActive: false }), null);
  assert.equal(lastSuperAdminError({ targetRole: 'FOUNDER_CTO', targetIsActive: true, nextRole: 'ENGINEER' }), null);
});

test('team routes, schema and boot SQL wire the founder protection and login tables', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(
    path.join(root, 'prisma/migrations/20270101000000_login_security/migration.sql'),
    'utf8'
  );

  // Every team route that can change a founder role calls the guards.
  const provision = server.slice(server.indexOf("app.post('/api/team/provision'"), server.indexOf("app.patch('/api/team/:id'"));
  const patch = server.slice(server.indexOf("app.patch('/api/team/:id'"), server.indexOf("app.delete('/api/team/:id'"));
  const remove = server.slice(server.indexOf("app.delete('/api/team/:id'"), server.indexOf('// --- MODULE 3'));
  assert.ok(provision.includes('founderRoleChangeError'));
  assert.ok(patch.includes('founderRoleChangeError'));
  assert.ok(patch.includes('lastSuperAdminError'));
  assert.ok(patch.includes('prisma.user.count'));
  assert.ok(remove.includes('founderRoleChangeError'));
  assert.ok(remove.includes('lastSuperAdminError'));

  // Login routes are mounted through the new router, with the email step off by default.
  assert.ok(!server.includes("app.post('/api/auth/login'"));
  assert.ok(server.includes("app.use('/api/auth', createAuthRouter("));
  assert.ok(server.includes("process.env.FOUNDER_2FA_ENABLED === 'true'"));
  assert.ok(server.includes('createLoginThrottle'));
  assert.ok(server.includes('createTwoFactorService'));

  // Tables exist in the schema, the migration and the boot SQL.
  for (const table of ['LoginThrottle', 'LoginChallenge']) {
    assert.ok(schema.includes(`model ${table} {`), `schema missing ${table}`);
    assert.ok(migration.includes(`CREATE TABLE IF NOT EXISTS "${table}"`), `migration missing ${table}`);
    assert.ok(server.includes(`CREATE TABLE IF NOT EXISTS "${table}"`), `boot SQL missing ${table}`);
  }
});

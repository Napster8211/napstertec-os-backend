const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { createAuth } = require('../lib/auth');

const SECRET = 'test-secret';
const tokenFor = (userId, role) => jwt.sign({ userId, role }, SECRET, { expiresIn: '12h' });

function mockRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.body = payload; return res; };
  return res;
}

function run(middleware, req) {
  return new Promise(resolve => {
    const res = mockRes();
    const next = () => resolve({ res, nextCalled: true });
    Promise.resolve(middleware(req, res, next)).then(() => {
      if (res.body !== undefined || res.statusCode !== 200) resolve({ res, nextCalled: false });
    });
  });
}

function setup(user) {
  const prisma = {
    user: { findUnique: async () => user }
  };
  return createAuth(prisma, SECRET);
}

test('requireAuth rejects missing and invalid tokens with 401', async () => {
  const { requireAuth } = setup({ id: 'u1', role: 'FOUNDER_CEO', isActive: true });

  const missing = await run(requireAuth, { headers: {} });
  assert.equal(missing.res.statusCode, 401);
  assert.equal(missing.nextCalled, false);

  const bad = await run(requireAuth, { headers: { authorization: 'Bearer not-a-jwt' } });
  assert.equal(bad.res.statusCode, 401);
  assert.equal(bad.nextCalled, false);

  const wrongSecret = await run(requireAuth, {
    headers: { authorization: `Bearer ${jwt.sign({ userId: 'u1', role: 'FOUNDER_CEO' }, 'other-secret')}` }
  });
  assert.equal(wrongSecret.res.statusCode, 401);
  assert.equal(wrongSecret.nextCalled, false);
});

test('requireAuth rejects an inactive user with a still-valid token', async () => {
  const { requireAuth } = setup({ id: 'u1', role: 'FOUNDER_CEO', isActive: false });

  const result = await run(requireAuth, {
    headers: { authorization: `Bearer ${tokenFor('u1', 'FOUNDER_CEO')}` }
  });
  assert.equal(result.res.statusCode, 403);
  assert.equal(result.nextCalled, false);
  assert.equal(result.res.body.error, 'Account suspended. Contact system administrator.');
});

test('requireAuth rejects a deleted user with a still-valid token', async () => {
  const { requireAuth } = setup(null);

  const result = await run(requireAuth, {
    headers: { authorization: `Bearer ${tokenFor('deleted-user', 'FOUNDER_CEO')}` }
  });
  assert.equal(result.res.statusCode, 403);
  assert.equal(result.nextCalled, false);
});

test('requireAuth loads the live user and ignores the stale role in the token', async () => {
  const liveUser = { id: 'u1', fullName: 'Sayibu', email: 'sayibu@example.com', role: 'FOUNDER_CEO', permissions: [], isActive: true };
  const { requirePermission } = setup(liveUser);
  const [auth, guard] = requirePermission('manage_team');

  // Token still carries the old CLIENT role, but the live user is CEO.
  const req = { headers: { authorization: `Bearer ${tokenFor('u1', 'CLIENT')}` } };
  const authed = await run(auth, req);
  assert.equal(authed.nextCalled, true);
  assert.deepEqual(req.user, liveUser);

  const allowed = await run(guard, req);
  assert.equal(allowed.nextCalled, true);
});

test('founder permissions are enforced from the role map', async () => {
  const check = async (role, permission, expected) => {
    const { requirePermission } = setup({ id: 'u1', role, isActive: true });
    const [auth, guard] = requirePermission(permission);
    const req = { headers: { authorization: `Bearer ${tokenFor('u1', role)}` } };
    const authed = await run(auth, req);
    if (!authed.nextCalled) return false;
    const result = await run(guard, req);
    return result.nextCalled === expected && (expected || result.res.statusCode === 403);
  };

  assert.equal(await check('FOUNDER_CEO', 'manage_team', true), true);
  assert.equal(await check('FOUNDER_CTO', 'view_audit', true), true);
  assert.equal(await check('FOUNDER_COO', 'manage_projects', true), true);
  assert.equal(await check('FOUNDER_COO', 'manage_finance', false), true);
  assert.equal(await check('FOUNDER_CFO', 'manage_finance', true), true);
  assert.equal(await check('FOUNDER_CFO', 'manage_leads', false), true);
  assert.equal(await check('FOUNDER_CCO', 'manage_leads', true), true);
  assert.equal(await check('FOUNDER_CCO', 'manage_projects', false), true);
  assert.equal(await check('FOUNDER_CCO', 'manage_support', true), true);
  assert.equal(await check('FOUNDER_CCO', 'manage_client_communication', true), true);
  assert.equal(await check('FOUNDER_CFO', 'manage_client_communication', false), true);
  assert.equal(await check('BUSINESS_DEVELOPMENT', 'manage_client_communication', false), true);
  assert.equal(await check('MARKETING', 'manage_client_communication', false), true);
  assert.equal(await check('CLIENT', 'manage_client_communication', false), true);
  assert.equal(await check('ENGINEER', 'manage_client_communication', true), true);
  assert.equal(await check('EXECUTIVE_TECHNICAL_DIRECTOR', 'manage_client_communication', true), true);
  assert.equal(await check('ENGINEER', 'manage_projects', true), true);
  assert.equal(await check('ENGINEER', 'manage_team', false), true);
  assert.equal(await check('MARKETING', 'view_analytics', true), true);
  assert.equal(await check('MARKETING', 'manage_projects', false), true);
  assert.equal(await check('BUSINESS_DEVELOPMENT', 'manage_clients', true), true);
  assert.equal(await check('BUSINESS_DEVELOPMENT', 'manage_team', false), true);
  assert.equal(await check('EXECUTIVE_TECHNICAL_DIRECTOR', 'delete_leads', true), true);
});

test('CLIENT stays confined to client routes', async () => {
  const { requirePermission, requireClient } = setup({ id: 'c1', role: 'CLIENT', isActive: true });
  const [auth, guard] = requirePermission('manage_leads');
  const req = { headers: { authorization: `Bearer ${tokenFor('c1', 'CLIENT')}` } };
  await run(auth, req);
  const denied = await run(guard, req);
  assert.equal(denied.res.statusCode, 403);
  assert.equal(denied.nextCalled, false);

  const [clientAuth, clientGuard] = requireClient;
  const clientReq = { headers: { authorization: `Bearer ${tokenFor('c1', 'CLIENT')}` } };
  await run(clientAuth, clientReq);
  const allowed = await run(clientGuard, clientReq);
  assert.equal(allowed.nextCalled, true);

  const { requireClient: founderClient } = setup({ id: 'u1', role: 'FOUNDER_CEO', isActive: true });
  const [founderAuth, founderGuard] = founderClient;
  const founderReq = { headers: { authorization: `Bearer ${tokenFor('u1', 'FOUNDER_CEO')}` } };
  await run(founderAuth, founderReq);
  const blocked = await run(founderGuard, founderReq);
  assert.equal(blocked.res.statusCode, 403);
  assert.equal(blocked.res.body.error, 'Restricted: Client clearance required.');
});

test('requireAnyPermission allows any listed permission and keeps the guard paired with auth', async () => {
  const canAccess = async (role, permissions, expected) => {
    const { requireAnyPermission } = setup({ id: 'u1', role, isActive: true });
    const [auth, guard] = requireAnyPermission(permissions);
    const req = { headers: { authorization: `Bearer ${tokenFor('u1', role)}` } };
    const authed = await run(auth, req);
    if (!authed.nextCalled) return false;
    const result = await run(guard, req);
    return result.nextCalled === expected && (expected || result.res.statusCode === 403);
  };

  const projectList = ['manage_projects', 'manage_client_communication'];
  assert.equal(await canAccess('FOUNDER_CCO', projectList, true), true);
  assert.equal(await canAccess('ENGINEER', projectList, true), true);
  assert.equal(await canAccess('FOUNDER_CFO', projectList, false), true);
  assert.equal(await canAccess('BUSINESS_DEVELOPMENT', projectList, false), true);
  assert.equal(await canAccess('MARKETING', projectList, false), true);
  assert.equal(await canAccess('CLIENT', projectList, false), true);

  const { requireAnyPermission } = setup(null);
  const [auth, guard] = requireAnyPermission(projectList);
  const result = await run(guard, { user: null });
  assert.equal(result.res.statusCode, 403);
  assert.equal(result.nextCalled, false);
});

test('lead list allows view_analytics roles while lead writes stay on manage_leads', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  assert.ok(server.includes("app.get('/api/leads', requireAnyPermission(['manage_leads', 'view_analytics'])"));
  assert.ok(server.includes("app.post('/api/leads', requirePermission('manage_leads')"));
  assert.ok(server.includes("app.patch('/api/leads/:id', requirePermission('manage_leads')"));
  assert.ok(server.includes("app.delete('/api/leads/:id', requirePermission('delete_leads')"));
  assert.ok(server.includes("app.post('/api/leads/:id/activities', requirePermission('manage_leads')"));

  // The lead list returns all leads (no owner filter), so MARKETING sees every lead.
  const leadsRoute = server.slice(
    server.indexOf("app.get('/api/leads'"),
    server.indexOf("app.post('/api/leads'")
  );
  assert.ok(leadsRoute.includes('prisma.lead.findMany'));
  assert.ok(!leadsRoute.includes('where:'), 'lead list must not filter rows by owner');

  const canUse = async (role, permissions, expected) => {
    const { requireAnyPermission, requirePermission } = setup({ id: 'u1', role, isActive: true });
    const guard = permissions.length > 1 ? requireAnyPermission(permissions) : requirePermission(permissions[0]);
    const [auth, check] = guard;
    const req = { headers: { authorization: `Bearer ${tokenFor('u1', role)}` } };
    const authed = await run(auth, req);
    if (!authed.nextCalled) return false;
    const result = await run(check, req);
    return result.nextCalled === expected && (expected || result.res.statusCode === 403);
  };

  const readPermissions = ['manage_leads', 'view_analytics'];
  const writePermissions = ['manage_leads'];

  // FOUNDER_COO has view_analytics: reads leads, cannot write them.
  assert.equal(await canUse('FOUNDER_COO', readPermissions, true), true);
  assert.equal(await canUse('FOUNDER_COO', writePermissions, false), true);

  // Other view_analytics roles can also read all leads.
  assert.equal(await canUse('FOUNDER_CFO', readPermissions, true), true);
  assert.equal(await canUse('FOUNDER_CFO', writePermissions, false), true);
  assert.equal(await canUse('MARKETING', readPermissions, true), true);
  assert.equal(await canUse('MARKETING', writePermissions, false), true);

  // Roles with manage_leads are unchanged for reads and writes.
  for (const role of ['FOUNDER_CCO', 'BUSINESS_DEVELOPMENT', 'FOUNDER_CEO', 'FOUNDER_CTO', 'EXECUTIVE_TECHNICAL_DIRECTOR']) {
    assert.equal(await canUse(role, readPermissions, true), true);
    assert.equal(await canUse(role, writePermissions, true), true);
  }

  // Roles without either permission cannot read or write leads.
  assert.equal(await canUse('ENGINEER', readPermissions, false), true);
  assert.equal(await canUse('CLIENT', readPermissions, false), true);
  assert.equal(await canUse('CLIENT', writePermissions, false), true);
});

test('communication routes use the new permission and project create/update stay on manage_projects', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  for (const route of [
    "app.get('/api/projects/:id/messages', requirePermission('manage_client_communication')",
    "app.post('/api/projects/:id/messages', requirePermission('manage_client_communication')",
    "app.get('/api/projects/:id/meetings', requirePermission('manage_client_communication')",
    "app.patch('/api/meetings/:id', requirePermission('manage_client_communication')"
  ]) {
    assert.ok(server.includes(route), `missing route guard: ${route}`);
  }
  assert.ok(server.includes("app.get('/api/projects', requireAnyPermission(['manage_projects', 'manage_client_communication'])"));
  assert.ok(server.includes("app.post('/api/projects', requirePermission('manage_projects')"));
  assert.ok(server.includes("app.patch('/api/projects/:id', requirePermission('manage_projects')"));
});

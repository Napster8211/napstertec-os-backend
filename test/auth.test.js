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

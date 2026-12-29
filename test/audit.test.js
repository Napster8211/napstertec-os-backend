const test = require('node:test');
const assert = require('node:assert/strict');
const { writeAudit } = require('../lib/audit');

test('writeAudit stores action, user and metadata', async () => {
  const calls = [];
  const fakePrisma = {
    auditLog: {
      create: async ({ data }) => {
        calls.push(data);
        return data;
      }
    }
  };

  const ok = await writeAudit(fakePrisma, {
    action: 'LEAD_CREATED',
    userId: 'user-1',
    metadata: { leadId: 'lead-1' }
  });

  assert.equal(ok, true);
  assert.deepEqual(calls, [
    { action: 'LEAD_CREATED', userId: 'user-1', metadata: { leadId: 'lead-1' } }
  ]);
});

test('writeAudit swallows database errors so requests still succeed', async () => {
  const failingPrisma = {
    auditLog: {
      create: async () => {
        throw new Error('audit table missing');
      }
    }
  };

  const ok = await writeAudit(failingPrisma, { action: 'LOGIN_FAILED', userId: null });
  assert.equal(ok, false);
});

test('writeAudit handles a missing prisma client safely', async () => {
  assert.equal(await writeAudit(null, { action: 'LEAD_DELETED' }), false);
  assert.equal(await writeAudit({}, { action: 'LEAD_DELETED' }), false);
});

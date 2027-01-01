const test = require('node:test');
const assert = require('node:assert/strict');
const { createMailer, RESEND_ENDPOINT } = require('../lib/mailer');
const { notifyPasswordSet } = require('../lib/passwordNotice');

function capturingFetch({ ok = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok, status: ok ? 200 : 500, text: async () => (ok ? '' : 'server error') };
  };
  return { calls, fetchImpl };
}

function fakeAuditLog() {
  const entries = [];
  return {
    entries,
    writeAudit: async (prisma, entry) => {
      entries.push(entry);
      return true;
    }
  };
}

test('mailer sendEmail posts subject and text to Resend', async () => {
  const { calls, fetchImpl } = capturingFetch();
  const mailer = createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' }, fetchImpl);
  assert.equal(mailer.isConfigured(), true);

  await mailer.sendEmail({ to: 'staff@example.com', subject: 'Password set', text: 'Hello there' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_ENDPOINT);
  const payload = JSON.parse(calls[0].options.body);
  assert.equal(payload.from, 'security@napstertec.com');
  assert.deepEqual(payload.to, ['staff@example.com']);
  assert.equal(payload.subject, 'Password set');
  assert.equal(payload.text, 'Hello there');

  const failing = createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' }, capturingFetch({ ok: false }).fetchImpl);
  await assert.rejects(() => failing.sendEmail({ to: 'a@b.com', subject: 'x', text: 'y' }), /Email send failed/);
});

test('notifyPasswordSet sends a short email and writes an audit log line', async () => {
  const { calls, fetchImpl } = capturingFetch();
  const mailer = createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' }, fetchImpl);
  const audit = fakeAuditLog();
  const targetUser = { id: 'u2', email: 'staff@example.com', fullName: 'New Staff' };

  await notifyPasswordSet({
    mailer,
    prisma: {},
    writeAudit: audit.writeAudit,
    actorId: 'u1',
    targetUser,
    mode: 'PROVISION'
  });

  assert.equal(calls.length, 1);
  const payload = JSON.parse(calls[0].options.body);
  assert.deepEqual(payload.to, ['staff@example.com']);
  assert.match(payload.subject, /password was set/i);
  assert.match(payload.text, /New Staff/);
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].action, 'TEAM_PASSWORD_SET');
  assert.equal(audit.entries[0].metadata.targetUserId, 'u2');
});

test('notifyPasswordSet never throws when email is off or the mailer fails', async () => {
  const audit = fakeAuditLog();
  const targetUser = { id: 'u2', email: 'staff@example.com', fullName: 'New Staff' };

  const off = createMailer({}, async () => { throw new Error('should not call'); });
  await notifyPasswordSet({ mailer: off, prisma: {}, writeAudit: audit.writeAudit, targetUser, mode: 'PROVISION' });
  assert.equal(audit.entries.length, 1);

  const failing = createMailer(
    { RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' },
    capturingFetch({ ok: false }).fetchImpl
  );
  await notifyPasswordSet({ mailer: failing, prisma: {}, writeAudit: audit.writeAudit, targetUser, mode: 'CHANGE' });
  assert.equal(audit.entries.length, 2);
  assert.equal(audit.entries[1].action, 'TEAM_PASSWORD_CHANGED');
});

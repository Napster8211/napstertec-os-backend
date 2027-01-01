const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { createAuthRouter, resolveTokenLife } = require('../lib/loginRoutes');
const { createLoginAlert } = require('../lib/loginAlert');
const { createLoginThrottle, MAX_FAILED_ATTEMPTS, BLOCK_MINUTES } = require('../lib/loginThrottle');
const { createTwoFactorService } = require('../lib/twoFactor');
const { createMailer, RESEND_ENDPOINT } = require('../lib/mailer');
const { writeAudit } = require('../lib/audit');

const SECRET = 'test-secret';
const PASSWORD = 'correct-password';
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

function memoryThrottleStore() {
  const rows = new Map();
  return {
    rows,
    async get(key) { return rows.get(key) || null; },
    async set(key, state) { rows.set(key, { ...state }); },
    async clear(key) { rows.delete(key); }
  };
}

function memoryChallengeStore() {
  const rows = new Map();
  return {
    rows,
    async create(challenge) { rows.set(challenge.id, { ...challenge }); return challenge; },
    async findById(id) { return rows.get(id) || null; },
    async update(id, fields) {
      const current = rows.get(id);
      if (current) rows.set(id, { ...current, ...fields });
    }
  };
}

function fakeMailer({ fail = false } = {}) {
  const sent = [];
  const emails = [];
  return {
    sent,
    emails,
    fail,
    isConfigured: () => true,
    async sendEmail(message) {
      if (this.fail) throw new Error('mail down');
      emails.push(message);
      return true;
    },
    async sendCode(message) {
      if (this.fail) throw new Error('mail down');
      sent.push(message);
      return true;
    }
  };
}

function createFakePrisma() {
  const users = [
    { id: 'ceo', email: 'ceo@example.com', fullName: 'CEO', role: 'FOUNDER_CEO', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'cto', email: 'cto@example.com', fullName: 'CTO', role: 'FOUNDER_CTO', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'coo', email: 'coo@example.com', fullName: 'COO', role: 'FOUNDER_COO', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'cfo', email: 'cfo@example.com', fullName: 'CFO', role: 'FOUNDER_CFO', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'cco', email: 'cco@example.com', fullName: 'CCO', role: 'FOUNDER_CCO', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'engineer', email: 'engineer@example.com', fullName: 'Engineer', role: 'ENGINEER', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'client', email: 'client@example.com', fullName: 'Client', role: 'CLIENT', isActive: true, passwordHash: PASSWORD_HASH },
    { id: 'inactive', email: 'inactive@example.com', fullName: 'Inactive', role: 'ENGINEER', isActive: false, passwordHash: PASSWORD_HASH }
  ];
  const auditLogs = [];
  return {
    users,
    auditLogs,
    user: {
      async findUnique({ where }) {
        if (where.id) return users.find(user => user.id === where.id) || null;
        return users.find(user => user.email === where.email) || null;
      }
    },
    auditLog: {
      async create({ data }) {
        auditLogs.push({ ...data, timestamp: new Date() });
        return data;
      }
    }
  };
}

async function startServer({ twoFactorEnabled = false, mailer = fakeMailer(), tokenLife, alertConfig } = {}) {
  let clock = new Date('2027-01-01T10:00:00.000Z').getTime();
  const now = () => new Date(clock);
  const prisma = createFakePrisma();
  const throttleStore = memoryThrottleStore();
  const challengeStore = memoryChallengeStore();
  const throttle = createLoginThrottle({ store: throttleStore, now });
  const twoFactor = createTwoFactorService({
    store: challengeStore,
    mailer,
    enabled: twoFactorEnabled,
    now
  });
  const loginAlert = alertConfig
    ? createLoginAlert({
      store: throttleStore,
      mailer,
      founderEmail: alertConfig.founderEmail || 'founder@example.com',
      threshold: alertConfig.threshold || 3,
      now
    })
    : undefined;

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({
    prisma,
    jwtSecret: SECRET,
    throttle,
    twoFactor,
    loginAlert,
    tokenLife,
    writeAudit,
    now
  }));

  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const request = async (route, body, { ip = '10.0.0.1' } = {}) => {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };

  return {
    prisma,
    mailer,
    challengeStore,
    throttleStore,
    request,
    advance: ms => { clock += ms; },
    close: () => new Promise(resolve => server.close(resolve))
  };
}

const SIGN_IN = '/api/auth/login';
const VERIFY = '/api/auth/login/verify';

test('staff and client sign-in still works and keeps an 8 hour token by default', async (t) => {
  const { request, close, prisma } = await startServer();
  t.after(close);

  for (const [email, role] of [['engineer@example.com', 'ENGINEER'], ['client@example.com', 'CLIENT']]) {
    const result = await request(SIGN_IN, { email, password: PASSWORD });
    assert.equal(result.status, 200);
    assert.equal(result.body.success, true);
    assert.equal(result.body.role, role);
    assert.equal(result.body.requires2fa, undefined);
    const decoded = jwt.verify(result.body.token, SECRET);
    assert.equal(decoded.role, role);
    assert.equal(decoded.exp - decoded.iat, 8 * 60 * 60);
  }

  assert.ok(prisma.auditLogs.some(log => log.action === 'LOGIN_SUCCESS' && log.userId === 'engineer'));
});

test('the token lifetime comes from JWT_EXPIRES_IN and defaults to 8 hours', async (t) => {
  assert.equal(resolveTokenLife({}), '8h');
  assert.equal(resolveTokenLife({ JWT_EXPIRES_IN: '  ' }), '8h');
  assert.equal(resolveTokenLife({ JWT_EXPIRES_IN: '30m' }), '30m');

  const { request, close } = await startServer({ tokenLife: '30m' });
  t.after(close);
  const result = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD });
  assert.equal(result.status, 200);
  const decoded = jwt.verify(result.body.token, SECRET);
  assert.equal(decoded.exp - decoded.iat, 30 * 60);
});

test('5 wrong passwords block the email for 15 minutes, then sign-in works again', async (t) => {
  const { request, close, prisma, advance } = await startServer();
  t.after(close);

  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    const result = await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: `10.0.0.${i + 1}` });
    assert.equal(result.status, 401);
    assert.equal(result.body.error, 'Invalid credentials');
  }

  const failures = prisma.auditLogs.filter(log => log.action === 'LOGIN_FAILED');
  assert.equal(failures.length, 5);
  for (const log of failures) {
    assert.equal(log.metadata.email, 'engineer@example.com');
    assert.match(log.metadata.ip, /^10\.0\.0\.\d$/);
    assert.ok(typeof log.metadata.time === 'string' && !Number.isNaN(Date.parse(log.metadata.time)));
  }
  assert.ok(prisma.auditLogs.some(log => log.action === 'LOGIN_BLOCKED' && log.metadata.waitMinutes === BLOCK_MINUTES));

  // Even the correct password is refused during the wait.
  const blocked = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '10.0.0.99' });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /15 minutes/);
  assert.match(blocked.body.error, /Time left: \d+ minutes?\./);
  assert.equal(blocked.body.token, undefined);

  // A different email from another IP still signs in.
  assert.equal((await request(SIGN_IN, { email: 'client@example.com', password: PASSWORD }, { ip: '10.0.0.50' })).status, 200);

  // After the wait, sign-in works normally.
  advance(BLOCK_MINUTES * 60 * 1000 + 1000);
  const afterWait = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '10.0.0.100' });
  assert.equal(afterWait.status, 200);
  assert.equal(afterWait.body.success, true);
  assert.ok(afterWait.body.token);
});

test('unknown emails get the same 401 and 429 messages, so the response never says the email exists', async (t) => {
  const { request, close, prisma } = await startServer();
  t.after(close);

  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    const unknown = await request(SIGN_IN, { email: 'nobody@example.com', password: 'wrong' }, { ip: `10.1.0.${i + 1}` });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error, 'Invalid credentials');
  }
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    const known = await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: `10.2.0.${i + 1}` });
    assert.equal(known.status, 401);
  }

  const unknownBlocked = await request(SIGN_IN, { email: 'nobody@example.com', password: 'wrong' }, { ip: '10.1.0.99' });
  const knownBlocked = await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.2.0.99' });
  assert.equal(unknownBlocked.status, 429);
  assert.equal(knownBlocked.status, 429);
  assert.equal(unknownBlocked.body.error, knownBlocked.body.error);

  const unknownFailures = prisma.auditLogs.filter(log => log.action === 'LOGIN_FAILED' && log.metadata.email === 'nobody@example.com');
  assert.equal(unknownFailures.length, 5);
  assert.ok(unknownFailures.every(log => log.userId === null));
});

test('the per IP count stops one password tried on many emails', async (t) => {
  const { request, close, prisma } = await startServer();
  t.after(close);

  const emails = ['ceo@example.com', 'cto@example.com', 'coo@example.com', 'cfo@example.com', 'cco@example.com'];
  for (const email of emails) {
    const result = await request(SIGN_IN, { email, password: 'one-common-password' }, { ip: '203.0.113.7' });
    assert.equal(result.status, 401);
  }

  // Another email from the same IP is now blocked, even with the correct password.
  const blocked = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '203.0.113.7' });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /15 minutes/);

  // The same email from another IP is not blocked.
  const otherIp = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '198.51.100.20' });
  assert.equal(otherIp.status, 200);
  assert.ok(otherIp.body.token);

  assert.ok(prisma.auditLogs.some(log => log.action === 'LOGIN_BLOCKED' && log.metadata.ip === '203.0.113.7'));
});

test('a correct sign-in clears the failed count for that email', async (t) => {
  const { request, close } = await startServer();
  t.after(close);

  for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i += 1) {
    assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: `10.3.0.${i + 1}` })).status, 401);
  }
  assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '10.3.1.1' })).status, 200);

  // Fresh count: four more wrong tries from new IPs do not block the email.
  for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i += 1) {
    const result = await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: `10.3.2.${i + 1}` });
    assert.equal(result.status, 401);
  }
  const stillOk = await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '10.3.3.1' });
  assert.equal(stillOk.status, 200);
});

test('when the email step is off, founder sign-in works with the normal 8 hour token', async (t) => {
  const { request, close, mailer } = await startServer({ twoFactorEnabled: false });
  t.after(close);

  for (const email of ['ceo@example.com', 'cto@example.com', 'coo@example.com', 'cfo@example.com', 'cco@example.com']) {
    const result = await request(SIGN_IN, { email, password: PASSWORD });
    assert.equal(result.status, 200);
    assert.equal(result.body.requires2fa, undefined);
    const decoded = jwt.verify(result.body.token, SECRET);
    assert.equal(decoded.exp - decoded.iat, 8 * 60 * 60);
  }
  assert.equal(mailer.sent.length, 0);
});

test('founder sign-in needs the emailed 6 digit code, which works once and limits tries', async (t) => {
  const { request, close, mailer, prisma, advance } = await startServer({ twoFactorEnabled: true });
  t.after(close);

  // The five founder roles need the second step.
  for (const email of ['cto@example.com', 'coo@example.com', 'cfo@example.com', 'cco@example.com']) {
    const result = await request(SIGN_IN, { email, password: PASSWORD }, { ip: '10.4.0.1' });
    assert.equal(result.status, 200);
    assert.equal(result.body.requires2fa, true);
    assert.ok(result.body.challengeId);
    assert.equal(result.body.token, undefined);
  }

  // Staff and clients do not need the code.
  assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: PASSWORD }, { ip: '10.4.0.2' })).body.token !== undefined, true);
  assert.equal((await request(SIGN_IN, { email: 'client@example.com', password: PASSWORD }, { ip: '10.4.0.3' })).body.token !== undefined, true);

  // Founder CEO flow.
  mailer.sent.length = 0;
  const start = await request(SIGN_IN, { email: 'ceo@example.com', password: PASSWORD }, { ip: '10.4.1.1' });
  assert.equal(start.status, 200);
  assert.equal(start.body.requires2fa, true);
  assert.equal(start.body.token, undefined);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'ceo@example.com');
  assert.match(mailer.sent[0].code, /^\d{6}$/);
  assert.equal(mailer.sent[0].expiresInMinutes, 10);

  const code = mailer.sent[0].code;
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await request(VERIFY, { challengeId: start.body.challengeId, code: wrong })).status, 401);

  const verified = await request(VERIFY, { challengeId: start.body.challengeId, code });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.success, true);
  assert.equal(verified.body.role, 'FOUNDER_CEO');
  const decoded = jwt.verify(verified.body.token, SECRET);
  assert.equal(decoded.userId, 'ceo');
  assert.equal(decoded.role, 'FOUNDER_CEO');
  assert.equal(decoded.exp - decoded.iat, 8 * 60 * 60);
  assert.ok(prisma.auditLogs.some(log => log.action === 'LOGIN_2FA_CHALLENGE' && log.userId === 'ceo'));
  assert.ok(prisma.auditLogs.some(log => log.action === 'LOGIN_SUCCESS' && log.metadata.method === 'PASSWORD_2FA'));

  // Single use: the same code cannot be used again.
  const reused = await request(VERIFY, { challengeId: start.body.challengeId, code });
  assert.equal(reused.status, 401);
  assert.match(reused.body.error, /already been used/);

  // Code expiry: 10 minutes.
  const expiredStart = await request(SIGN_IN, { email: 'ceo@example.com', password: PASSWORD }, { ip: '10.4.1.2' });
  const expiredCode = mailer.sent[mailer.sent.length - 1].code;
  advance(10 * 60 * 1000 + 1000);
  const expired = await request(VERIFY, { challengeId: expiredStart.body.challengeId, code: expiredCode });
  assert.equal(expired.status, 401);
  assert.match(expired.body.error, /expired/);

  // Only a few tries: after 5 wrong codes the challenge is closed.
  const limitedStart = await request(SIGN_IN, { email: 'ceo@example.com', password: PASSWORD }, { ip: '10.4.1.3' });
  const limitedCode = mailer.sent[mailer.sent.length - 1].code;
  const wrongLimited = limitedCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await request(VERIFY, { challengeId: limitedStart.body.challengeId, code: wrongLimited })).status, 401);
  }
  const tooMany = await request(VERIFY, { challengeId: limitedStart.body.challengeId, code: limitedCode });
  assert.equal(tooMany.status, 401);
  assert.match(tooMany.body.error, /Too many wrong codes/);
});

test('a founder sign-in is refused when the code email cannot be sent', async (t) => {
  const mailer = fakeMailer();
  const { request, close, challengeStore } = await startServer({ twoFactorEnabled: true, mailer });
  t.after(close);

  mailer.fail = true;
  const result = await request(SIGN_IN, { email: 'ceo@example.com', password: PASSWORD });
  assert.equal(result.status, 503);
  assert.equal(result.body.token, undefined);
  assert.match(result.body.error, /verification email/);
  // The unsent code is marked as used, so it cannot be used later.
  const challenge = [...challengeStore.rows.values()][0];
  assert.ok(challenge.usedAt);
});

test('repeated blocks send one founder alert email and then rate limit it', async (t) => {
  const mailer = fakeMailer();
  const { request, close, advance } = await startServer({
    mailer,
    alertConfig: { founderEmail: 'founder@example.com', threshold: 3 }
  });
  t.after(close);

  // Five wrong passwords create the first LOGIN_BLOCKED event.
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.1' });
  }
  assert.equal(mailer.emails.length, 0);

  // Two more blocked attempts reach the threshold of three events.
  assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.1' })).status, 429);
  assert.equal(mailer.emails.length, 0);
  assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.1' })).status, 429);
  assert.equal(mailer.emails.length, 1);
  assert.equal(mailer.emails[0].to, 'founder@example.com');
  assert.match(mailer.emails[0].subject, /security alert/i);

  // More blocked attempts do not spam the founder.
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.1' })).status, 429);
  }
  assert.equal(mailer.emails.length, 1);

  // After the alert cooldown and the login block window, a new burst alerts again.
  advance(60 * 60 * 1000 + 1000);
  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.2' });
  }
  await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.2' });
  await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.0.2' });
  assert.equal(mailer.emails.length, 2);
});

test('an alert email failure does not change the blocked sign-in response', async (t) => {
  const mailer = fakeMailer({ fail: true });
  const { request, close } = await startServer({ mailer, alertConfig: { threshold: 1 } });
  t.after(close);

  for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
    await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.1.1' });
  }
  const blocked = await request(SIGN_IN, { email: 'engineer@example.com', password: 'wrong' }, { ip: '10.9.1.1' });
  assert.equal(blocked.status, 429);
});

test('the mailer uses Resend settings and stays off without them', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => '' };
  };

  const off = createMailer({}, fetchImpl);
  assert.equal(off.isConfigured(), false);
  await assert.rejects(() => off.sendCode({ to: 'ceo@example.com', code: '123456', expiresInMinutes: 10 }), /not configured/);
  assert.equal(calls.length, 0);

  const on = createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' }, fetchImpl);
  assert.equal(on.isConfigured(), true);
  await on.sendCode({ to: 'ceo@example.com', code: '512940', expiresInMinutes: 10 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESEND_ENDPOINT);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer re_test');
  const payload = JSON.parse(calls[0].options.body);
  assert.equal(payload.from, 'security@napstertec.com');
  assert.deepEqual(payload.to, ['ceo@example.com']);
  assert.match(payload.text, /512940/);
  assert.match(payload.text, /10 minutes/);

  const failing = createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'security@napstertec.com' }, async () => ({
    ok: false, status: 500, text: async () => 'server error'
  }));
  await assert.rejects(() => failing.sendCode({ to: 'ceo@example.com', code: '111111', expiresInMinutes: 10 }), /Email send failed/);
});

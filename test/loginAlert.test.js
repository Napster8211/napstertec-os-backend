const test = require('node:test');
const assert = require('node:assert/strict');
const { createLoginAlert, ALERT_KEY, ALERT_THRESHOLD } = require('../lib/loginAlert');

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async get(key) { return rows.get(key) || null; },
    async set(key, state) { rows.set(key, { ...state }); },
    async clear(key) { rows.delete(key); }
  };
}

function fakeMailer({ fail = false } = {}) {
  const emails = [];
  return {
    emails,
    fail,
    isConfigured: () => true,
    async sendEmail(message) {
      if (this.fail) throw new Error('mail down');
      emails.push(message);
      return true;
    }
  };
}

test('one alert email is sent after several blocks, then the alert is rate limited', async () => {
  let clock = new Date('2027-01-01T10:00:00.000Z').getTime();
  const now = () => new Date(clock);
  const store = memoryStore();
  const mailer = fakeMailer();
  const alert = createLoginAlert({ store, mailer, founderEmail: 'founder@example.com', now });

  for (let i = 0; i < ALERT_THRESHOLD - 1; i += 1) {
    assert.equal((await alert.recordBlock({ email: 'a@example.com', ip: '1.1.1.1' })).sent, false);
  }
  assert.equal(mailer.emails.length, 0);

  assert.equal((await alert.recordBlock({ email: 'a@example.com', ip: '1.1.1.1' })).sent, true);
  assert.equal(mailer.emails.length, 1);
  assert.equal(mailer.emails[0].to, 'founder@example.com');
  assert.match(mailer.emails[0].subject, /security alert/i);
  assert.match(mailer.emails[0].text, /LOGIN_BLOCKED/);

  // More blocks right away do not send again.
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await alert.recordBlock({ email: 'a@example.com', ip: '1.1.1.1' })).sent, false);
  }
  assert.equal(mailer.emails.length, 1);

  // After the cooldown, a new burst of blocks sends one new alert.
  clock += 60 * 60 * 1000 + 1000;
  for (let i = 0; i < ALERT_THRESHOLD - 1; i += 1) {
    assert.equal((await alert.recordBlock({ email: 'b@example.com', ip: '2.2.2.2' })).sent, false);
  }
  assert.equal((await alert.recordBlock({ email: 'b@example.com', ip: '2.2.2.2' })).sent, true);
  assert.equal(mailer.emails.length, 2);
  assert.ok(store.rows.has(ALERT_KEY));
});

test('an alert mail failure is swallowed and does not break sign-in', async () => {
  const store = memoryStore();
  const mailer = fakeMailer({ fail: true });
  const alert = createLoginAlert({ store, mailer, founderEmail: 'founder@example.com', threshold: 1 });

  const result = await alert.recordBlock({ email: 'a@example.com', ip: '1.1.1.1' });
  assert.deepEqual(result, { sent: false });
});

test('no alert is sent when email is not configured or founder address is missing', async () => {
  const store = memoryStore();
  const unconfigured = { isConfigured: () => false, sendEmail: async () => true };
  const alert = createLoginAlert({ store, mailer: unconfigured, founderEmail: 'founder@example.com', threshold: 1 });
  assert.deepEqual(await alert.recordBlock({ email: 'a@example.com' }), { sent: false });

  const mailer = fakeMailer();
  const noAddress = createLoginAlert({ store, mailer, founderEmail: '', threshold: 1 });
  assert.deepEqual(await noAddress.recordBlock({ email: 'a@example.com' }), { sent: false });
  assert.equal(mailer.emails.length, 0);
});

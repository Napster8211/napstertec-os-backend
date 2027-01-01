const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeContactPayload, validateContactPayload } = require('../lib/contactLead');
const { createContactThrottle, MAX_PER_WINDOW, WINDOW_MS } = require('../lib/contactThrottle');

test('normalizes a valid contact inquiry', () => {
  const payload = normalizeContactPayload({
    name: '  QA Customer  ',
    company: '  QA Organization  ',
    email: 'qa@example.com',
    phone: '  +233 24 123 4567  ',
    projectType: 'Web System Development',
    preferredContact: 'WhatsApp',
    budgetRange: 'GHS 10,000 - 25,000',
    timeline: '1-3 months',
    message: '  Build a secure client portal.  '
  });

  assert.deepEqual(payload, {
    name: 'QA Customer',
    company: 'QA Organization',
    email: 'qa@example.com',
    phone: '+233 24 123 4567',
    projectType: 'Web System Development',
    preferredContact: 'WhatsApp',
    budgetRange: 'GHS 10,000 - 25,000',
    timeline: '1-3 months',
    message: 'Build a secure client portal.'
  });
  assert.equal(validateContactPayload(payload), null);
});

test('rejects missing or malformed required fields', () => {
  assert.equal(validateContactPayload(normalizeContactPayload({ name: 'Test', email: 'bad', message: '' })), 'Name, a valid email and a message are required.');
});

test('caps user-controlled field length', () => {
  const payload = normalizeContactPayload({ name: 'a'.repeat(5000), company: 'c'.repeat(5000), phone: 'd'.repeat(5000), email: 'qa@example.com', message: 'b'.repeat(5000) });
  assert.equal(payload.name.length, 4000);
  assert.equal(payload.company.length, 4000);
  assert.equal(payload.phone.length, 4000);
  assert.equal(payload.message.length, 4000);
});

test('applies professional defaults for optional qualification fields', () => {
  const payload = normalizeContactPayload({ name: 'Test', email: 'qa@example.com', message: 'Hello' });
  assert.equal(payload.projectType, 'Other / Consultation');
  assert.equal(payload.preferredContact, 'Email');
  assert.equal(payload.budgetRange, 'Not sure yet');
  assert.equal(payload.timeline, 'Exploring options');
});

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async get(key) { return rows.get(key) || null; },
    async set(key, state) { rows.set(key, { ...state }); },
    async clear(key) { rows.delete(key); }
  };
}

test('contact throttle allows 3 messages per hour for one email address', async () => {
  let clock = new Date('2027-01-01T10:00:00.000Z').getTime();
  const store = memoryStore();
  const throttle = createContactThrottle({ store, now: () => new Date(clock) });

  for (let i = 0; i < MAX_PER_WINDOW; i += 1) {
    assert.equal((await throttle.check('a@example.com', `10.0.0.${i + 1}`)).limited, false);
  }
  assert.equal((await throttle.check('a@example.com', '10.0.0.99')).limited, true);
  // Another email from a new IP is still allowed.
  assert.equal((await throttle.check('b@example.com', '10.0.1.1')).limited, false);

  // The count is cleared after the one hour window.
  clock += WINDOW_MS + 1000;
  assert.equal((await throttle.check('a@example.com', '10.0.0.100')).limited, false);
  assert.ok(store.rows.has('email:a@example.com'));
});

test('contact throttle also limits by IP address across different emails', async () => {
  const store = memoryStore();
  const throttle = createContactThrottle({ store });

  for (let i = 0; i < MAX_PER_WINDOW; i += 1) {
    assert.equal((await throttle.check(`user${i}@example.com`, '203.0.113.5')).limited, false);
  }
  assert.equal((await throttle.check('another@example.com', '203.0.113.5')).limited, true);
  assert.equal((await throttle.check('another@example.com', '203.0.113.6')).limited, false);
  assert.ok(store.rows.has('ip:203.0.113.5'));
});

test('server.js uses the PostgreSQL contact store and the clientIp key', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.includes('createContactThrottle({ store: securityStore.contact })'));
  assert.ok(server.includes('contactThrottle.check(email, clientIp(req))'));
  assert.equal(/const hits = new Map\(\)/.test(server), false);
});

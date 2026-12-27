const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeContactPayload, validateContactPayload } = require('../lib/contactLead');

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

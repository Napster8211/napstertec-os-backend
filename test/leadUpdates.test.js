const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LEAD_STATUSES,
  TICKET_STATUSES,
  sanitizeOptionalText,
  parseEstimatedValue,
  parseFollowUpDate,
  buildLeadCreate,
  buildLeadUpdate
} = require('../lib/leadUpdates');

test('sanitizes literal null and undefined strings as empty', () => {
  assert.equal(sanitizeOptionalText('null'), null);
  assert.equal(sanitizeOptionalText('  NULL  '), null);
  assert.equal(sanitizeOptionalText('undefined'), null);
  assert.equal(sanitizeOptionalText(' Undefined '), null);
  assert.equal(sanitizeOptionalText(''), null);
  assert.equal(sanitizeOptionalText('   '), null);
});

test('drops leading placeholder lines from follow-up notes', () => {
  assert.equal(sanitizeOptionalText('null\n\nQA note'), 'QA note');
  assert.equal(sanitizeOptionalText('undefined\r\n\r\nCall back'), 'Call back');
  assert.equal(sanitizeOptionalText('\n\n  QA note  '), 'QA note');
  assert.equal(sanitizeOptionalText('null about pricing'), 'null about pricing');
});

test('sanitizes only string values and caps length', () => {
  assert.equal(sanitizeOptionalText(undefined), undefined);
  assert.equal(sanitizeOptionalText(null), undefined);
  assert.equal(sanitizeOptionalText(123), undefined);
  assert.equal(sanitizeOptionalText('a'.repeat(50), 10).length, 10);
});

test('parses estimated value safely', () => {
  assert.deepEqual(parseEstimatedValue(15000), { provided: true, valid: true, value: 15000 });
  assert.deepEqual(parseEstimatedValue('15000'), { provided: true, valid: true, value: 15000 });
  assert.deepEqual(parseEstimatedValue(0), { provided: true, valid: true, value: 0 });
  assert.deepEqual(parseEstimatedValue(undefined), { provided: false });
  assert.deepEqual(parseEstimatedValue(null), { provided: false });
  assert.deepEqual(parseEstimatedValue(''), { provided: false });
  assert.deepEqual(parseEstimatedValue('null'), { provided: false });
  assert.deepEqual(parseEstimatedValue(-5), { provided: true, valid: false });
  assert.deepEqual(parseEstimatedValue('abc'), { provided: true, valid: false });
  assert.deepEqual(parseEstimatedValue(Infinity), { provided: true, valid: false });
  assert.deepEqual(parseEstimatedValue(true), { provided: true, valid: false });
});

test('parses follow-up dates and ignores invalid ones', () => {
  const date = parseFollowUpDate('2026-12-31');
  assert.ok(date instanceof Date);
  assert.equal(date.toISOString(), '2026-12-31T00:00:00.000Z');
  assert.equal(parseFollowUpDate(null), null);
  assert.equal(parseFollowUpDate(''), null);
  assert.equal(parseFollowUpDate('null'), null);
  assert.equal(parseFollowUpDate('not-a-date'), undefined);
  assert.equal(parseFollowUpDate(undefined), undefined);
});

test('lead statuses include DISCOVERY_CALL and all CRM stages', () => {
  assert.deepEqual(LEAD_STATUSES, [
    'NEW_LEAD',
    'DISCOVERY_CALL',
    'CONTACTED',
    'DEMO_SCHEDULED',
    'PROPOSAL_SENT',
    'NEGOTIATION',
    'CLOSED_WON',
    'REJECTED'
  ]);
});

test('ticket statuses match the support workflow', () => {
  assert.deepEqual(TICKET_STATUSES, ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_CLIENT', 'RESOLVED']);
});

test('builds a lead update from a CRM follow-up payload', () => {
  const result = buildLeadUpdate({
    status: 'DISCOVERY_CALL',
    meetingNotes: 'null\n\nQA note',
    proposalLink: 'null',
    preferredContact: 'undefined',
    nextFollowUp: 'not-a-date',
    estimatedValue: 15000
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 'DISCOVERY_CALL');
  assert.deepEqual(result.data, {
    status: 'DISCOVERY_CALL',
    meetingNotes: 'QA note',
    proposalLink: null,
    preferredContact: null,
    estimatedValue: 15000
  });
});

test('rejects invalid lead status and estimated value', () => {
  assert.equal(buildLeadUpdate({ status: 'NOT_A_STAGE' }).error, 'Invalid lead status.');
  assert.equal(buildLeadUpdate({ estimatedValue: -1 }).error, 'estimatedValue must be a non-negative finite number.');
  assert.equal(buildLeadUpdate({ estimatedValue: 'garbage' }).error, 'estimatedValue must be a non-negative finite number.');
  assert.equal(buildLeadUpdate({}).error, 'At least one lead field is required.');
});

test('builds a new lead with estimated value and project type', () => {
  const result = buildLeadCreate({
    companyName: ' QA Org ',
    contactPerson: 'QA User',
    email: 'qa@example.com',
    estimatedValue: 15000,
    projectType: 'Web System Development'
  });
  assert.equal(result.error, undefined);
  assert.equal(result.data.companyName, 'QA Org');
  assert.equal(result.data.estimatedValue, 15000);
  assert.equal(result.data.projectType, 'Web System Development');
  assert.equal(result.data.status, 'NEW_LEAD');
  assert.equal(result.data.source, 'MANUAL');
});

test('defaults estimated value to 0 when absent and rejects missing required fields', () => {
  const result = buildLeadCreate({ companyName: 'QA Org', email: 'qa@example.com' });
  assert.equal(result.data.estimatedValue, 0);
  assert.equal(result.data.projectType, null);
  assert.equal(buildLeadCreate({ email: 'qa@example.com' }).error, 'Company Name and Email are required.');
  assert.equal(buildLeadCreate({ companyName: 'QA', email: 'qa@example.com', estimatedValue: 'bad' }).error, 'estimatedValue must be a non-negative finite number.');
});

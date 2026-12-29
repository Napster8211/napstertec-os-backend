const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MEETING_STATUSES,
  MAX_DOCUMENT_BYTES,
  parseMeetingDateTime,
  buildMeetingRequest,
  meetingStatusFromBody,
  validateDocumentUpload,
  parseDataUrl
} = require('../lib/clientPortal');

test('combines meeting date and time into a UTC DateTime', () => {
  const result = parseMeetingDateTime('2026-12-31', '14:30');
  assert.ok(result.scheduledFor instanceof Date);
  assert.equal(result.scheduledFor.toISOString(), '2026-12-31T14:30:00.000Z');
});

test('rejects malformed meeting date and time', () => {
  assert.equal(parseMeetingDateTime('31-12-2026', '14:30').error, 'date must be a valid YYYY-MM-DD date.');
  assert.equal(parseMeetingDateTime('2026-12-31', '25:00').error, 'time must be a valid HH:MM time.');
  assert.equal(parseMeetingDateTime('2026-12-31', '9:00').error, 'time must be a valid HH:MM time.');
  assert.equal(parseMeetingDateTime('2026-02-30', '10:00').error, 'date must be a valid calendar date.');
  assert.equal(parseMeetingDateTime(undefined, '10:00').error, 'date must be a valid YYYY-MM-DD date.');
});

test('builds a meeting request with REQUESTED status', () => {
  const result = buildMeetingRequest({ purpose: ' Project kickoff ', date: '2027-01-05', time: '09:15', notes: ' Bring the spec ' });
  assert.equal(result.error, undefined);
  assert.equal(result.data.purpose, 'Project kickoff');
  assert.equal(result.data.notes, 'Bring the spec');
  assert.equal(result.data.status, 'REQUESTED');
  assert.equal(result.data.scheduledFor.toISOString(), '2027-01-05T09:15:00.000Z');

  const noNotes = buildMeetingRequest({ purpose: 'Review', date: '2027-01-05', time: '09:15' });
  assert.equal(noNotes.data.notes, null);
});

test('rejects a meeting request with missing purpose', () => {
  assert.equal(buildMeetingRequest({ purpose: '  ', date: '2027-01-05', time: '09:15' }).error, 'Meeting purpose is required.');
  assert.equal(buildMeetingRequest({}).error, 'Meeting purpose is required.');
});

test('validates meeting status updates', () => {
  assert.deepEqual(MEETING_STATUSES, ['APPROVED', 'CANCELLED', 'COMPLETED']);
  assert.deepEqual(meetingStatusFromBody({ status: 'APPROVED' }), { status: 'APPROVED' });
  assert.deepEqual(meetingStatusFromBody({ status: 'COMPLETED' }), { status: 'COMPLETED' });
  assert.equal(meetingStatusFromBody({ status: 'REQUESTED' }).error, 'Status must be one of: APPROVED, CANCELLED, COMPLETED.');
  assert.equal(meetingStatusFromBody({}).error, 'Status must be one of: APPROVED, CANCELLED, COMPLETED.');
});

test('accepts a valid small base64 document upload', () => {
  const dataUrl = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test').toString('base64');
  const result = validateDocumentUpload({ fileName: ' spec.pdf ', fileType: 'PDF', dataUrl });
  assert.equal(result.error, undefined);
  assert.equal(result.fileName, 'spec.pdf');
  assert.equal(result.fileType, 'PDF');
  assert.equal(result.dataUrl, dataUrl);
});

test('rejects document uploads with missing fields or bad data URL', () => {
  const dataUrl = 'data:text/plain;base64,aGVsbG8=';
  assert.equal(validateDocumentUpload({ fileType: 'TXT', dataUrl }).error, 'fileName is required.');
  assert.equal(validateDocumentUpload({ fileName: 'a.txt', dataUrl }).error, 'fileType is required.');
  assert.equal(validateDocumentUpload({ fileName: 'a.txt', fileType: 'TXT', dataUrl: 'https://example.com/a.txt' }).error, 'dataUrl must be a base64 data URL (data:<type>;base64,<data>).');
  assert.equal(validateDocumentUpload({ fileName: 'a.txt', fileType: 'TXT', dataUrl: 'data:text/plain,hello' }).error, 'dataUrl must be a base64 data URL (data:<type>;base64,<data>).');
  assert.equal(validateDocumentUpload({ fileName: 'a.txt', fileType: 'TXT', dataUrl: 'data:text/plain;base64,***' }).error, 'dataUrl contains invalid base64 data.');
});

test('allows a document at the 5 MB limit and rejects anything larger with 413', () => {
  const atLimit = 'data:application/octet-stream;base64,' + Buffer.alloc(MAX_DOCUMENT_BYTES, 1).toString('base64');
  assert.equal(validateDocumentUpload({ fileName: 'big.bin', fileType: 'BIN', dataUrl: atLimit }).error, undefined);

  const tooLarge = 'data:application/octet-stream;base64,' + Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 1).toString('base64');
  const result = validateDocumentUpload({ fileName: 'big.bin', fileType: 'BIN', dataUrl: tooLarge });
  assert.equal(result.status, 413);
  assert.equal(result.error, 'File is too large. Maximum size is 5 MB.');
});

test('parseDataUrl decodes stored bytes and mime type', () => {
  const dataUrl = 'data:text/plain;charset=utf-8;base64,aGVsbG8=';
  const parsed = parseDataUrl(dataUrl);
  assert.equal(parsed.mime, 'text/plain');
  assert.equal(parsed.buffer.toString('utf8'), 'hello');
  assert.equal(parseDataUrl('https://example.com/file.pdf'), null);
  assert.equal(parseDataUrl(null), null);
});

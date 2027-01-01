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
  const pdfAtLimit = Buffer.alloc(MAX_DOCUMENT_BYTES, 0x41);
  pdfAtLimit.write('%PDF-1.7', 0, 'latin1');
  const atLimit = 'data:application/pdf;base64,' + pdfAtLimit.toString('base64');
  assert.equal(validateDocumentUpload({ fileName: 'big.pdf', fileType: 'PDF', dataUrl: atLimit }).error, undefined);

  const pdfTooLarge = Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 0x41);
  pdfTooLarge.write('%PDF-1.7', 0, 'latin1');
  const tooLarge = 'data:application/pdf;base64,' + pdfTooLarge.toString('base64');
  const result = validateDocumentUpload({ fileName: 'big.pdf', fileType: 'PDF', dataUrl: tooLarge });
  assert.equal(result.status, 413);
  assert.equal(result.error, 'File is too large. Maximum size is 5 MB.');
});

test('accepts only allowed document types with matching magic bytes', () => {
  const cases = [
    ['PDF', 'spec.pdf', 'application/pdf', Buffer.from('%PDF-1.7 test')],
    ['image/jpeg', 'photo.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ['PNG', 'photo.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])],
    ['image/webp', 'photo.webp', 'image/webp', Buffer.from('RIFF\x10\x00\x00\x00WEBP', 'latin1')],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'doc.docx', 'application/octet-stream', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ['XLSX', 'sheet.xlsx', 'application/octet-stream', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ['TXT', 'notes.txt', 'text/plain', Buffer.from('hello world')],
    ['ZIP', 'archive.zip', 'application/zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])]
  ];

  for (const [fileType, fileName, mime, bytes] of cases) {
    const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    const result = validateDocumentUpload({ fileName, fileType, dataUrl });
    assert.equal(result.error, undefined, `${fileType} should be accepted`);
  }
});

test('rejects unsupported document types and content that does not match the declared type', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

  const mismatch = validateDocumentUpload({ fileName: 'fake.pdf', fileType: 'PDF', dataUrl: pngDataUrl });
  assert.equal(mismatch.error, 'File content does not match its declared type.');

  const exeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]);
  const unsupported = validateDocumentUpload({
    fileName: 'tool.exe',
    fileType: 'application/x-msdownload',
    dataUrl: `data:application/x-msdownload;base64,${exeBytes.toString('base64')}`
  });
  assert.match(unsupported.error, /Unsupported file type/);

  const htmlBytes = Buffer.from('<html><script>alert(1)</script></html>');
  const disguised = validateDocumentUpload({
    fileName: 'page.pdf',
    fileType: 'PDF',
    dataUrl: `data:application/pdf;base64,${htmlBytes.toString('base64')}`
  });
  assert.equal(disguised.error, 'File content does not match its declared type.');
});

test('parseDataUrl decodes stored bytes and mime type', () => {
  const dataUrl = 'data:text/plain;charset=utf-8;base64,aGVsbG8=';
  const parsed = parseDataUrl(dataUrl);
  assert.equal(parsed.mime, 'text/plain');
  assert.equal(parsed.buffer.toString('utf8'), 'hello');
  assert.equal(parseDataUrl('https://example.com/file.pdf'), null);
  assert.equal(parseDataUrl(null), null);
});

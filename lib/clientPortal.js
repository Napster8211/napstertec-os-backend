// Pure helpers for the client portal API: meetings, document uploads and downloads.

const MEETING_STATUSES = ['APPROVED', 'CANCELLED', 'COMPLETED'];
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Combines a YYYY-MM-DD date and an HH:MM time into one UTC DateTime.
// Returns { scheduledFor } or { error }.
function parseMeetingDateTime(date, time) {
  const dateText = typeof date === 'string' ? date.trim() : '';
  const timeText = typeof time === 'string' ? time.trim() : '';

  const dateMatch = DATE_PATTERN.exec(dateText);
  if (!dateMatch) return { error: 'date must be a valid YYYY-MM-DD date.' };

  const timeMatch = TIME_PATTERN.exec(timeText);
  if (!timeMatch) return { error: 'time must be a valid HH:MM time.' };

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);

  const scheduledFor = new Date(Date.UTC(year, month - 1, day, hours, minutes, 0, 0));
  if (
    scheduledFor.getUTCFullYear() !== year ||
    scheduledFor.getUTCMonth() !== month - 1 ||
    scheduledFor.getUTCDate() !== day
  ) {
    return { error: 'date must be a valid calendar date.' };
  }

  return { scheduledFor };
}

// Validates a client meeting request body and returns Prisma-ready data.
function buildMeetingRequest(body = {}) {
  const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
  if (!purpose) return { error: 'Meeting purpose is required.' };

  const parsed = parseMeetingDateTime(body.date, body.time);
  if (parsed.error) return { error: parsed.error };

  const notes = typeof body.notes === 'string' && body.notes.trim()
    ? body.notes.trim().slice(0, 4000)
    : null;

  return {
    data: {
      purpose: purpose.slice(0, 500),
      notes,
      scheduledFor: parsed.scheduledFor,
      status: 'REQUESTED'
    }
  };
}

function meetingStatusFromBody(body = {}) {
  const status = typeof body.status === 'string' ? body.status.trim() : '';
  if (!MEETING_STATUSES.includes(status)) {
    return { error: `Status must be one of: ${MEETING_STATUSES.join(', ')}.` };
  }
  return { status };
}

// Splits a base64 data URL into its mime type and base64 payload.
function splitDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  if (!dataUrl.startsWith('data:')) return null;
  const markerIndex = dataUrl.indexOf(';base64,');
  if (markerIndex === -1) return null;

  const header = dataUrl.slice('data:'.length, markerIndex);
  const payload = dataUrl.slice(markerIndex + ';base64,'.length);
  const mime = header.split(';')[0].trim().toLowerCase();
  return { mime, payload };
}

// Allowed upload types: pdf, jpeg, png, webp, docx, xlsx, txt and zip.
const DOCUMENT_TYPE_ALIASES = {
  pdf: 'pdf',
  'application/pdf': 'pdf',
  jpeg: 'jpeg',
  jpg: 'jpeg',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  png: 'png',
  'image/png': 'png',
  webp: 'webp',
  'image/webp': 'webp',
  docx: 'docx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  xlsx: 'xlsx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  txt: 'txt',
  'text/plain': 'txt',
  zip: 'zip',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip'
};

const EXTENSION_TYPES = {
  pdf: 'pdf', jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp',
  docx: 'docx', xlsx: 'xlsx', txt: 'txt', zip: 'zip'
};

const ZIP_KINDS = new Set(['docx', 'xlsx', 'zip']);

function normalizeDeclaredType(fileType, fileName) {
  const raw = typeof fileType === 'string' ? fileType.trim().toLowerCase() : '';
  if (DOCUMENT_TYPE_ALIASES[raw]) return DOCUMENT_TYPE_ALIASES[raw];

  // Some browsers send application/octet-stream. Fall back to the file extension.
  const extension = typeof fileName === 'string' && fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).trim().toLowerCase()
    : '';
  return EXTENSION_TYPES[extension] || null;
}

function isPlainTextBuffer(buffer) {
  if (!buffer.length) return false;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (byte === 0) return false;
  }
  const text = buffer.toString('utf8');
  return !text.includes('\uFFFD');
}

// Reads the real file type from the bytes. Returns a kind name or null.
function detectDocumentKind(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;

  if (buffer.length >= 5 && buffer.slice(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'png';
  if (
    buffer.length >= 12 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) return 'webp';
  if (
    buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  ) return 'zip';
  if (isPlainTextBuffer(buffer)) return 'txt';
  return null;
}

function documentKindMatches(declared, detected) {
  if (!detected) return false;
  if (declared === 'txt') return detected === 'txt';
  if (ZIP_KINDS.has(declared)) return detected === 'zip';
  return detected === declared;
}

// Validates a client document upload. Returns Prisma-ready fields or
// { error, status } (status 413 when the decoded file is over the limit).
function validateDocumentUpload(body = {}) {
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
  if (!fileName) return { error: 'fileName is required.' };

  const fileType = typeof body.fileType === 'string' ? body.fileType.trim() : '';
  if (!fileType) return { error: 'fileType is required.' };

  const parts = splitDataUrl(body.dataUrl);
  if (!parts) return { error: 'dataUrl must be a base64 data URL (data:<type>;base64,<data>).' };

  const payload = parts.payload.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 === 1) {
    return { error: 'dataUrl contains invalid base64 data.' };
  }

  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const byteLength = Math.floor((payload.length * 3) / 4) - padding;
  if (byteLength > MAX_DOCUMENT_BYTES) {
    return { error: 'File is too large. Maximum size is 5 MB.', status: 413 };
  }

  const declared = normalizeDeclaredType(fileType, fileName);
  if (!declared) {
    return { error: 'Unsupported file type. Allowed: PDF, JPEG, PNG, WebP, DOCX, XLSX, TXT, ZIP.' };
  }

  const buffer = Buffer.from(payload, 'base64');
  const detected = detectDocumentKind(buffer);
  if (!documentKindMatches(declared, detected)) {
    return { error: 'File content does not match its declared type.' };
  }

  return {
    fileName: fileName.slice(0, 255),
    fileType: fileType.slice(0, 100),
    dataUrl: body.dataUrl
  };
}

// Decodes a stored base64 data URL to raw bytes. Returns null when unsupported.
function parseDataUrl(dataUrl) {
  const parts = splitDataUrl(dataUrl);
  if (!parts) return null;
  const payload = parts.payload.replace(/\s+/g, '');
  return {
    mime: parts.mime || 'application/octet-stream',
    buffer: Buffer.from(payload, 'base64')
  };
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(typeof value === 'string' ? value : '');
}

module.exports = {
  MEETING_STATUSES,
  MAX_DOCUMENT_BYTES,
  parseMeetingDateTime,
  buildMeetingRequest,
  meetingStatusFromBody,
  splitDataUrl,
  normalizeDeclaredType,
  detectDocumentKind,
  validateDocumentUpload,
  parseDataUrl,
  isHttpUrl
};

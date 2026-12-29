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
  validateDocumentUpload,
  parseDataUrl,
  isHttpUrl
};

const LEAD_STATUSES = [
  'NEW_LEAD',
  'DISCOVERY_CALL',
  'CONTACTED',
  'DEMO_SCHEDULED',
  'PROPOSAL_SENT',
  'NEGOTIATION',
  'CLOSED_WON',
  'REJECTED'
];

const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_CLIENT', 'RESOLVED'];

const EMPTY_WORDS = new Set(['', 'null', 'undefined']);

function isNullWord(value) {
  return EMPTY_WORDS.has(String(value).trim().toLowerCase());
}

// Turns optional text into a clean string, null for empty, or undefined when
// the field was not provided at all (so callers can skip it in an update).
function sanitizeOptionalText(value, maxLength = 4000) {
  if (typeof value !== 'string') return undefined;

  const text = value.trim();
  if (isNullWord(text)) return null;

  // Drop leading placeholder/blank lines, e.g. "null\n\nQA note" -> "QA note"
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && (isNullWord(lines[index]) || lines[index].trim() === '')) {
    index += 1;
  }
  const cleaned = lines.slice(index).join('\n').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
}

// Returns { provided } when the field is absent, { provided, valid: false }
// for garbage, or { provided, valid: true, value } for a usable number.
function parseEstimatedValue(value) {
  if (value === undefined || value === null) return { provided: false };

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (isNullWord(trimmed)) return { provided: false };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return { provided: true, valid: false };
    return { provided: true, valid: true, value: parsed };
  }

  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return { provided: true, valid: false };
  }
  return { provided: true, valid: true, value };
}

// Returns undefined to ignore the field, null to clear it, or a valid Date.
function parseFollowUpDate(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  if (isNullWord(trimmed)) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return undefined;
  return date;
}

function buildLeadCreate(body = {}) {
  const companyName = typeof body.companyName === 'string' ? body.companyName.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!companyName || !email) return { error: 'Company Name and Email are required.' };

  const estimatedValue = parseEstimatedValue(body.estimatedValue);
  if (estimatedValue.provided && !estimatedValue.valid) {
    return { error: 'estimatedValue must be a non-negative finite number.' };
  }

  const contactPerson = typeof body.contactPerson === 'string' ? body.contactPerson.trim() : '';
  const phone = sanitizeOptionalText(body.phone, 100) ?? null;
  const projectType = sanitizeOptionalText(body.projectType, 200) ?? null;

  return {
    data: {
      companyName,
      contactPerson,
      email,
      phone,
      projectType,
      estimatedValue: estimatedValue.provided ? estimatedValue.value : 0,
      status: 'NEW_LEAD',
      source: 'MANUAL'
    }
  };
}

function buildLeadUpdate(body = {}) {
  const data = {};
  let status;

  if (body.status !== undefined && body.status !== null && body.status !== '') {
    if (!LEAD_STATUSES.includes(body.status)) {
      return { error: 'Invalid lead status.' };
    }
    status = body.status;
    data.status = status;
  }

  const textFields = [
    ['meetingNotes', 4000],
    ['projectType', 200],
    ['inquiryMessage', 4000],
    ['preferredContact', 100],
    ['budgetRange', 100],
    ['timeline', 100],
    ['proposalLink', 1000]
  ];
  for (const [field, limit] of textFields) {
    const clean = sanitizeOptionalText(body[field], limit);
    if (clean !== undefined) data[field] = clean;
  }

  const nextFollowUp = parseFollowUpDate(body.nextFollowUp);
  if (nextFollowUp !== undefined) data.nextFollowUp = nextFollowUp;

  if (typeof body.assignedToId === 'string') {
    const assigned = body.assignedToId.trim();
    if (isNullWord(assigned)) data.assignedToId = null;
    else data.assignedToId = assigned;
  } else if (body.assignedToId === null) {
    data.assignedToId = null;
  }

  const estimatedValue = parseEstimatedValue(body.estimatedValue);
  if (estimatedValue.provided) {
    if (!estimatedValue.valid) return { error: 'estimatedValue must be a non-negative finite number.' };
    data.estimatedValue = estimatedValue.value;
  }

  if (Object.keys(data).length === 0) {
    return { error: 'At least one lead field is required.' };
  }
  return { data, status };
}

module.exports = {
  LEAD_STATUSES,
  TICKET_STATUSES,
  sanitizeOptionalText,
  parseEstimatedValue,
  parseFollowUpDate,
  buildLeadCreate,
  buildLeadUpdate
};

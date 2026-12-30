// Pure helpers for the finance admin API: invoices and contracts.

const INVOICE_STATUSES = Object.freeze(['PENDING', 'PAID', 'OVERDUE']);
const CONTRACT_STATUSES = Object.freeze(['DRAFT', 'SENT', 'SIGNED', 'ACTIVE', 'COMPLETED', 'CANCELLED']);

const FINANCE_PROJECT_SELECT = Object.freeze({
  select: {
    id: true,
    title: true,
    lead: { select: { companyName: true, contactPerson: true, email: true } }
  }
});

const MAX_NUMBER_ATTEMPTS = 5;

const DOCUMENT_KINDS = Object.freeze({
  invoice: Object.freeze({ model: 'invoice', field: 'invoiceNumber', prefix: 'INV' }),
  contract: Object.freeze({ model: 'contract', field: 'contractNumber', prefix: 'CTR' })
});

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

// Accepts a YYYY-MM-DD date or any string Date can parse. Returns
// { provided, valid, value } where an empty value means null.
function parseDate(value) {
  if (value === undefined) return { provided: false };
  if (value === null) return { provided: true, valid: true, value: null };
  if (typeof value !== 'string') return { provided: true, valid: false };

  const text = value.trim();
  if (!text) return { provided: true, valid: true, value: null };

  const match = DATE_ONLY.exec(text);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      return { provided: true, valid: false };
    }
    return { provided: true, valid: true, value: date };
  }

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return { provided: true, valid: false };
  return { provided: true, valid: true, value: date };
}

function parseRequiredDate(value, name) {
  const parsed = parseDate(value);
  if (!parsed.provided || !parsed.valid || !parsed.value) {
    return { error: `${name} must be a valid date.` };
  }
  return { value: parsed.value };
}

function parseAmount(value) {
  if (value === undefined || value === null) return { provided: false };
  if (typeof value === 'boolean') return { provided: true, valid: false };

  let number = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { provided: false };
    number = Number(text);
  }

  if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) {
    return { provided: true, valid: false };
  }
  return { provided: true, valid: true, value: number };
}

function parseRequiredAmount(value) {
  const amount = parseAmount(value);
  if (!amount.provided) return { error: 'amount is required.' };
  if (!amount.valid) return { error: 'amount must be a non-negative finite number.' };
  return { value: amount.value };
}

function parseOptionalUrl(value) {
  if (value === undefined) return { provided: false };
  if (value === null) return { provided: true, value: null };
  if (typeof value !== 'string') return { provided: true, invalid: true };

  const text = value.trim();
  if (!text) return { provided: true, value: null };
  if (!/^https?:\/\//i.test(text)) return { provided: true, invalid: true };
  return { provided: true, value: text.slice(0, 2000) };
}

function parseOptionalText(value, name, maxLength) {
  if (value === undefined) return { provided: false };
  if (value === null) return { provided: true, value: null };
  if (typeof value !== 'string') return { error: `${name} must be a string.` };
  const text = value.trim();
  return { provided: true, value: text ? text.slice(0, maxLength) : null };
}

function parseStatus(value, statuses) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!statuses.includes(text)) {
    return { error: `Status must be one of: ${statuses.join(', ')}.` };
  }
  return { status: text };
}

function parseDocumentNumber(value) {
  if (value === undefined || value === null) return { provided: false };
  if (typeof value !== 'string') return { provided: true, invalid: true };
  const text = value.trim();
  if (!text) return { provided: false };
  if (text.length > 64) return { provided: true, invalid: true };
  return { provided: true, value: text };
}

function buildInvoiceCreate(body = {}) {
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!projectId) return { error: 'projectId is required.' };

  const amount = parseRequiredAmount(body.amount);
  if (amount.error) return { error: amount.error };

  const dueDate = parseRequiredDate(body.dueDate, 'dueDate');
  if (dueDate.error) return { error: dueDate.error };

  const issueDate = parseDate(body.issueDate);
  if (issueDate.provided && (!issueDate.valid || !issueDate.value)) {
    return { error: 'issueDate must be a valid date.' };
  }

  const pdfUrl = parseOptionalUrl(body.pdfUrl);
  if (pdfUrl.provided && pdfUrl.invalid) return { error: 'pdfUrl must be a valid http(s) URL.' };

  const status = body.status === undefined || body.status === null || body.status === ''
    ? null
    : parseStatus(body.status, INVOICE_STATUSES);
  if (status && status.error) return { error: status.error };

  const invoiceNumber = parseDocumentNumber(body.invoiceNumber);
  if (invoiceNumber.provided && invoiceNumber.invalid) {
    return { error: 'invoiceNumber must be a non-empty string.' };
  }

  return {
    projectId,
    invoiceNumber: invoiceNumber.provided ? invoiceNumber.value : null,
    data: {
      amount: amount.value,
      dueDate: dueDate.value,
      ...(issueDate.provided ? { issueDate: issueDate.value } : {}),
      ...(pdfUrl.provided ? { pdfUrl: pdfUrl.value } : {}),
      ...(status ? { status: status.status } : {})
    }
  };
}

function buildInvoiceUpdate(body = {}) {
  const data = {};

  if (body.amount !== undefined) {
    const amount = parseRequiredAmount(body.amount);
    if (amount.error) return { error: amount.error };
    data.amount = amount.value;
  }

  if (body.status !== undefined) {
    const status = parseStatus(body.status, INVOICE_STATUSES);
    if (status.error) return { error: status.error };
    data.status = status.status;
  }

  if (body.issueDate !== undefined) {
    const issueDate = parseDate(body.issueDate);
    if (!issueDate.valid || !issueDate.value) return { error: 'issueDate must be a valid date.' };
    data.issueDate = issueDate.value;
  }

  if (body.dueDate !== undefined) {
    const dueDate = parseRequiredDate(body.dueDate, 'dueDate');
    if (dueDate.error) return { error: dueDate.error };
    data.dueDate = dueDate.value;
  }

  if (body.pdfUrl !== undefined) {
    const pdfUrl = parseOptionalUrl(body.pdfUrl);
    if (pdfUrl.invalid) return { error: 'pdfUrl must be a valid http(s) URL.' };
    data.pdfUrl = pdfUrl.value;
  }

  if (Object.keys(data).length === 0) return { error: 'At least one invoice field is required.' };
  return { data };
}

function buildContractCreate(body = {}) {
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!projectId) return { error: 'projectId is required.' };

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) return { error: 'title is required.' };

  const summary = parseOptionalText(body.summary, 'summary', 10000);
  if (summary.error) return { error: summary.error };

  const amount = parseRequiredAmount(body.amount);
  if (amount.error) return { error: amount.error };

  const status = body.status === undefined || body.status === null || body.status === ''
    ? null
    : parseStatus(body.status, CONTRACT_STATUSES);
  if (status && status.error) return { error: status.error };

  const startDate = parseDate(body.startDate);
  if (startDate.provided && !startDate.valid) return { error: 'startDate must be a valid date.' };

  const endDate = parseDate(body.endDate);
  if (endDate.provided && !endDate.valid) return { error: 'endDate must be a valid date.' };

  const documentUrl = parseOptionalUrl(body.documentUrl);
  if (documentUrl.provided && documentUrl.invalid) return { error: 'documentUrl must be a valid http(s) URL.' };

  const contractNumber = parseDocumentNumber(body.contractNumber);
  if (contractNumber.provided && contractNumber.invalid) {
    return { error: 'contractNumber must be a non-empty string.' };
  }

  return {
    projectId,
    contractNumber: contractNumber.provided ? contractNumber.value : null,
    data: {
      title: title.slice(0, 500),
      ...(summary.provided ? { summary: summary.value } : {}),
      amount: amount.value,
      ...(status ? { status: status.status } : {}),
      ...(startDate.provided ? { startDate: startDate.value } : {}),
      ...(endDate.provided ? { endDate: endDate.value } : {}),
      ...(documentUrl.provided ? { documentUrl: documentUrl.value } : {})
    }
  };
}

function buildContractUpdate(body = {}) {
  const data = {};

  if (body.title !== undefined) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) return { error: 'title is required.' };
    data.title = title.slice(0, 500);
  }

  if (body.summary !== undefined) {
    const summary = parseOptionalText(body.summary, 'summary', 10000);
    if (summary.error) return { error: summary.error };
    data.summary = summary.value;
  }

  if (body.amount !== undefined) {
    const amount = parseRequiredAmount(body.amount);
    if (amount.error) return { error: amount.error };
    data.amount = amount.value;
  }

  if (body.status !== undefined) {
    const status = parseStatus(body.status, CONTRACT_STATUSES);
    if (status.error) return { error: status.error };
    data.status = status.status;
  }

  if (body.startDate !== undefined) {
    const startDate = parseDate(body.startDate);
    if (!startDate.valid) return { error: 'startDate must be a valid date.' };
    data.startDate = startDate.value;
  }

  if (body.endDate !== undefined) {
    const endDate = parseDate(body.endDate);
    if (!endDate.valid) return { error: 'endDate must be a valid date.' };
    data.endDate = endDate.value;
  }

  if (body.documentUrl !== undefined) {
    const documentUrl = parseOptionalUrl(body.documentUrl);
    if (documentUrl.invalid) return { error: 'documentUrl must be a valid http(s) URL.' };
    data.documentUrl = documentUrl.value;
  }

  if (Object.keys(data).length === 0) return { error: 'At least one contract field is required.' };
  return { data };
}

function formatDocumentNumber(prefix, year, sequence) {
  return `${prefix}-${year}-${String(sequence).padStart(4, '0')}`;
}

// Finds the highest sequence for one prefix and year, then returns the next one.
function nextSequence(numbers, prefix, year) {
  const head = `${prefix}-${year}-`;
  let max = 0;
  for (const value of numbers) {
    if (typeof value !== 'string' || !value.startsWith(head)) continue;
    const suffix = value.slice(head.length);
    if (!/^\d+$/.test(suffix)) continue;
    const parsed = Number(suffix);
    if (Number.isSafeInteger(parsed) && parsed > max) max = parsed;
  }
  return max + 1;
}

// Builds the next free document number, for example INV-2026-0001.
async function generateDocumentNumber(prisma, kind, date = new Date()) {
  const config = DOCUMENT_KINDS[kind];
  if (!config) throw new Error(`Unknown document kind: ${kind}`);
  const year = date.getUTCFullYear();
  const head = `${config.prefix}-${year}-`;
  const rows = await prisma[config.model].findMany({
    where: { [config.field]: { startsWith: head } },
    select: { [config.field]: true }
  });
  const sequence = nextSequence(rows.map(row => row[config.field]), config.prefix, year);
  return formatDocumentNumber(config.prefix, year, sequence);
}

function isUniqueError(err) {
  return Boolean(err && err.code === 'P2002');
}

// True when an invoice is still PENDING and its due date has passed.
function isOverdue(invoice, current = new Date()) {
  if (!invoice || invoice.status !== 'PENDING' || !invoice.dueDate) return false;
  const due = invoice.dueDate instanceof Date ? invoice.dueDate : new Date(invoice.dueDate);
  if (Number.isNaN(due.getTime())) return false;
  return due.getTime() < current.getTime();
}

function toProjectSummary(project) {
  if (!project) return null;
  const lead = project.lead || null;
  return {
    id: project.id,
    title: project.title,
    name: project.title,
    companyName: lead && lead.companyName ? lead.companyName : null,
    clientName: lead && lead.contactPerson ? lead.contactPerson : null,
    lead
  };
}

function toInvoiceResponse(invoice, current = new Date()) {
  if (!invoice) return invoice;
  const { project, ...rest } = invoice;
  return {
    ...rest,
    overdue: isOverdue(invoice, current),
    ...('project' in invoice ? { project: toProjectSummary(project) } : {})
  };
}

function toContractResponse(contract) {
  if (!contract) return contract;
  const { project, ...rest } = contract;
  return {
    ...rest,
    ...('project' in contract ? { project: toProjectSummary(project) } : {})
  };
}

module.exports = {
  INVOICE_STATUSES,
  CONTRACT_STATUSES,
  FINANCE_PROJECT_SELECT,
  MAX_NUMBER_ATTEMPTS,
  DOCUMENT_KINDS,
  parseDate,
  parseAmount,
  parseOptionalUrl,
  parseStatus,
  parseDocumentNumber,
  buildInvoiceCreate,
  buildInvoiceUpdate,
  buildContractCreate,
  buildContractUpdate,
  formatDocumentNumber,
  nextSequence,
  generateDocumentNumber,
  isUniqueError,
  isOverdue,
  toProjectSummary,
  toInvoiceResponse,
  toContractResponse
};

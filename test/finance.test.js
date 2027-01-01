const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const {
  INVOICE_STATUSES,
  CONTRACT_STATUSES,
  parseDate,
  parseAmount,
  buildInvoiceCreate,
  buildInvoiceUpdate,
  buildContractCreate,
  buildContractUpdate,
  formatDocumentNumber,
  nextSequence,
  generateDocumentNumber,
  isOverdue,
  toInvoiceResponse,
  toContractResponse
} = require('../lib/finance');
const { createFinanceRouter } = require('../lib/financeRoutes');
const { createAuth } = require('../lib/auth');
const { writeAudit } = require('../lib/audit');

const root = path.join(__dirname, '..');
const SECRET = 'test-secret';
const YEAR = new Date().getUTCFullYear();

// --- UNIT TESTS FOR HELPERS ---

test('status lists match the Prisma InvoiceStatus and ContractStatus enums', () => {
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const parseEnum = name => {
    const block = schema.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`));
    assert.ok(block, `${name} enum must exist`);
    return block[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  };

  assert.deepEqual(parseEnum('InvoiceStatus'), [...INVOICE_STATUSES]);
  assert.deepEqual(parseEnum('ContractStatus'), [...CONTRACT_STATUSES]);
  assert.deepEqual([...CONTRACT_STATUSES], ['DRAFT', 'SENT', 'SIGNED', 'ACTIVE', 'COMPLETED', 'CANCELLED']);
});

test('parseDate accepts YYYY-MM-DD, ISO strings and empty values', () => {
  const day = parseDate('2026-12-31');
  assert.equal(day.provided, true);
  assert.equal(day.valid, true);
  assert.equal(day.value.toISOString(), '2026-12-31T00:00:00.000Z');

  const iso = parseDate('2026-12-31T10:30:00.000Z');
  assert.equal(iso.value.toISOString(), '2026-12-31T10:30:00.000Z');

  assert.equal(parseDate(undefined).provided, false);
  assert.equal(parseDate(null).value, null);
  assert.equal(parseDate('').value, null);
  assert.equal(parseDate('2026-02-30').valid, false);
  assert.equal(parseDate('not-a-date').valid, false);
  assert.equal(parseDate(42).valid, false);
});

test('parseAmount accepts non-negative numbers and numeric strings', () => {
  assert.deepEqual(parseAmount(15000), { provided: true, valid: true, value: 15000 });
  assert.deepEqual(parseAmount(' 15000 '), { provided: true, valid: true, value: 15000 });
  assert.deepEqual(parseAmount(0), { provided: true, valid: true, value: 0 });
  assert.equal(parseAmount(-5).valid, false);
  assert.equal(parseAmount('abc').valid, false);
  assert.equal(parseAmount(Infinity).valid, false);
  assert.equal(parseAmount(true).valid, false);
  assert.equal(parseAmount(null).provided, false);
  assert.equal(parseAmount('   ').provided, false);
});

test('builds a valid invoice create payload with optional fields', () => {
  const result = buildInvoiceCreate({
    projectId: ' p1 ',
    amount: '2500',
    dueDate: '2027-01-31',
    issueDate: '2027-01-01',
    pdfUrl: 'https://cdn.example.com/invoice.pdf',
    status: 'pending'
  });
  assert.equal(result.error, undefined);
  assert.equal(result.projectId, 'p1');
  assert.equal(result.invoiceNumber, null);
  assert.equal(result.data.amount, 2500);
  assert.equal(result.data.status, 'PENDING');
  assert.equal(result.data.dueDate.toISOString(), '2027-01-31T00:00:00.000Z');
  assert.equal(result.data.issueDate.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(result.data.pdfUrl, 'https://cdn.example.com/invoice.pdf');

  const minimal = buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2027-01-31' });
  assert.equal(minimal.error, undefined);
  assert.equal('issueDate' in minimal.data, false);
  assert.equal('pdfUrl' in minimal.data, false);
  assert.equal('status' in minimal.data, false);

  const custom = buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2027-01-31', invoiceNumber: ' INV-9 ' });
  assert.equal(custom.invoiceNumber, 'INV-9');
});

test('rejects invalid invoice create payloads', () => {
  assert.equal(buildInvoiceCreate({ amount: 10, dueDate: '2027-01-31' }).error, 'projectId is required.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', dueDate: '2027-01-31' }).error, 'amount is required.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: -1, dueDate: '2027-01-31' }).error, 'amount must be a non-negative finite number.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: 10 }).error, 'dueDate must be a valid date.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2026-02-30' }).error, 'dueDate must be a valid date.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2027-01-31', issueDate: 'bad' }).error, 'issueDate must be a valid date.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2027-01-31', pdfUrl: 'not-a-url' }).error, 'pdfUrl must be a valid http(s) URL.');
  assert.equal(buildInvoiceCreate({ projectId: 'p1', amount: 10, dueDate: '2027-01-31', status: 'LOST' }).error, 'Status must be one of: PENDING, PAID, OVERDUE.');
});

test('builds partial invoice updates and rejects empty or invalid ones', () => {
  const result = buildInvoiceUpdate({ amount: 3000, status: 'paid', dueDate: '2027-02-01', pdfUrl: null });
  assert.equal(result.error, undefined);
  assert.equal(result.data.amount, 3000);
  assert.equal(result.data.status, 'PAID');
  assert.equal(result.data.pdfUrl, null);
  assert.equal(result.data.dueDate.toISOString(), '2027-02-01T00:00:00.000Z');

  assert.equal(buildInvoiceUpdate({}).error, 'At least one invoice field is required.');
  assert.equal(buildInvoiceUpdate({ status: '' }).error, 'Status must be one of: PENDING, PAID, OVERDUE.');
  assert.equal(buildInvoiceUpdate({ amount: null }).error, 'amount is required.');
  assert.equal(buildInvoiceUpdate({ dueDate: null }).error, 'dueDate must be a valid date.');
  assert.equal(buildInvoiceUpdate({ pdfUrl: 'ftp://example.com/a.pdf' }).error, 'pdfUrl must be a valid http(s) URL.');
});

test('builds and validates contract create and update payloads', () => {
  const created = buildContractCreate({
    projectId: 'p1',
    title: ' Shipping Retainer ',
    summary: ' Monthly support ',
    amount: 12000,
    status: 'signed',
    startDate: '2027-01-01',
    endDate: '2027-12-31',
    documentUrl: 'https://cdn.example.com/contract.pdf'
  });
  assert.equal(created.error, undefined);
  assert.equal(created.projectId, 'p1');
  assert.equal(created.contractNumber, null);
  assert.equal(created.data.title, 'Shipping Retainer');
  assert.equal(created.data.summary, 'Monthly support');
  assert.equal(created.data.status, 'SIGNED');
  assert.equal(created.data.amount, 12000);
  assert.equal(created.data.startDate.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(created.data.endDate.toISOString(), '2027-12-31T00:00:00.000Z');
  assert.equal(created.data.documentUrl, 'https://cdn.example.com/contract.pdf');

  const minimal = buildContractCreate({ projectId: 'p1', title: 'Maintenance', amount: 0 });
  assert.equal(minimal.error, undefined);
  assert.equal('status' in minimal.data, false);
  assert.equal('summary' in minimal.data, false);
  assert.equal('contractNumber' in minimal, true);

  assert.equal(buildContractCreate({ title: 'T', amount: 1 }).error, 'projectId is required.');
  assert.equal(buildContractCreate({ projectId: 'p1', amount: 1 }).error, 'title is required.');
  assert.equal(buildContractCreate({ projectId: 'p1', title: 'T' }).error, 'amount is required.');
  assert.equal(buildContractCreate({ projectId: 'p1', title: 'T', amount: 1, status: 'PAUSED' }).error, 'Status must be one of: DRAFT, SENT, SIGNED, ACTIVE, COMPLETED, CANCELLED.');
  assert.equal(buildContractCreate({ projectId: 'p1', title: 'T', amount: 1, summary: 5 }).error, 'summary must be a string.');
  assert.equal(buildContractCreate({ projectId: 'p1', title: 'T', amount: 1, startDate: 'bad' }).error, 'startDate must be a valid date.');
  assert.equal(buildContractCreate({ projectId: 'p1', title: 'T', amount: 1, documentUrl: 'bad' }).error, 'documentUrl must be a valid http(s) URL.');

  const updated = buildContractUpdate({ title: 'Updated', summary: null, status: 'ACTIVE', amount: 15000, startDate: null, endDate: '2028-01-31', documentUrl: null });
  assert.equal(updated.error, undefined);
  assert.deepEqual(updated.data, {
    title: 'Updated',
    summary: null,
    amount: 15000,
    status: 'ACTIVE',
    startDate: null,
    endDate: new Date('2028-01-31T00:00:00.000Z'),
    documentUrl: null
  });
  assert.equal(buildContractUpdate({}).error, 'At least one contract field is required.');
  assert.equal(buildContractUpdate({ title: '  ' }).error, 'title is required.');
  assert.equal(buildContractUpdate({ status: 'PAUSED' }).error, 'Status must be one of: DRAFT, SENT, SIGNED, ACTIVE, COMPLETED, CANCELLED.');
});

test('formats document numbers and picks the next sequence for the year', () => {
  assert.equal(formatDocumentNumber('INV', 2026, 1), 'INV-2026-0001');
  assert.equal(formatDocumentNumber('CTR', 2026, 42), 'CTR-2026-0042');
  assert.equal(formatDocumentNumber('INV', 2026, 12345), 'INV-2026-12345');

  assert.equal(nextSequence([], 'INV', 2026), 1);
  assert.equal(nextSequence(['INV-2026-0001', 'INV-2026-0003'], 'INV', 2026), 4);
  assert.equal(nextSequence(['INV-2025-0099', 'INV-2026-0002', 'INV-2026-abc', 'CTR-2026-0007'], 'INV', 2026), 3);
});

test('generateDocumentNumber reads existing numbers for the current year', async () => {
  const prisma = {
    invoice: {
      findMany: async ({ where }) => {
        assert.equal(where.invoiceNumber.startsWith, `INV-${YEAR}-`);
        return [
          { invoiceNumber: `INV-${YEAR}-0001` },
          { invoiceNumber: `INV-${YEAR}-0004` }
        ];
      }
    },
    contract: {
      findMany: async ({ where }) => {
        assert.equal(where.contractNumber.startsWith, `CTR-${YEAR}-`);
        return [];
      }
    }
  };

  assert.equal(await generateDocumentNumber(prisma, 'invoice'), `INV-${YEAR}-0005`);
  assert.equal(await generateDocumentNumber(prisma, 'contract'), `CTR-${YEAR}-0001`);
  await assert.rejects(() => generateDocumentNumber(prisma, 'receipt'), /Unknown document kind/);
});

test('isOverdue is true only for PENDING invoices past their due date', () => {
  const now = new Date('2026-12-30T12:00:00.000Z');
  assert.equal(isOverdue({ status: 'PENDING', dueDate: new Date('2026-12-29T00:00:00.000Z') }, now), true);
  assert.equal(isOverdue({ status: 'PENDING', dueDate: '2026-12-29T00:00:00.000Z' }, now), true);
  assert.equal(isOverdue({ status: 'PENDING', dueDate: new Date('2026-12-31T00:00:00.000Z') }, now), false);
  assert.equal(isOverdue({ status: 'PAID', dueDate: new Date('2026-12-29T00:00:00.000Z') }, now), false);
  assert.equal(isOverdue({ status: 'OVERDUE', dueDate: new Date('2026-12-29T00:00:00.000Z') }, now), false);
  assert.equal(isOverdue({ status: 'PENDING', dueDate: null }, now), false);
  assert.equal(isOverdue(null, now), false);
});

test('response shapers add overdue and project company fields', () => {
  const project = { id: 'p1', title: 'Next.js', lead: { companyName: 'AKT Shipping Logistics', contactPerson: 'Ama Owusu', email: 'ama@akt.example' } };
  const invoice = {
    id: 'i1', invoiceNumber: 'INV-2026-0001', amount: 100, status: 'PENDING',
    dueDate: new Date('2020-01-01T00:00:00.000Z'), projectId: 'p1', project
  };
  const shaped = toInvoiceResponse(invoice, new Date('2026-12-30T00:00:00.000Z'));
  assert.equal(shaped.overdue, true);
  assert.equal(shaped.invoiceNumber, 'INV-2026-0001');
  assert.deepEqual(shaped.project, {
    id: 'p1',
    title: 'Next.js',
    name: 'Next.js',
    companyName: 'AKT Shipping Logistics',
    clientName: 'Ama Owusu',
    lead: project.lead
  });

  const noProject = toInvoiceResponse({ ...invoice, project: null }, new Date('2026-12-30T00:00:00.000Z'));
  assert.equal(noProject.project, null);
  assert.equal(toInvoiceResponse(null), null);

  const contract = { id: 'c1', contractNumber: 'CTR-2026-0001', title: 'Retainer', amount: 50, status: 'DRAFT', projectId: 'p1', project };
  const shapedContract = toContractResponse(contract);
  assert.equal(shapedContract.project.companyName, 'AKT Shipping Logistics');
  assert.equal('overdue' in shapedContract, false);
});

// --- HTTP TESTS AGAINST THE REAL ROUTER WITH FAKE PRISMA ---

function createFakePrisma() {
  const state = {
    users: [
      { id: 'ceo', fullName: 'CEO', email: 'ceo@example.com', role: 'FOUNDER_CEO', permissions: [], isActive: true },
      { id: 'cto', fullName: 'CTO', email: 'cto@example.com', role: 'FOUNDER_CTO', permissions: [], isActive: true },
      { id: 'coo', fullName: 'COO', email: 'coo@example.com', role: 'FOUNDER_COO', permissions: [], isActive: true },
      { id: 'cfo', fullName: 'CFO', email: 'cfo@example.com', role: 'FOUNDER_CFO', permissions: [], isActive: true },
      { id: 'cco', fullName: 'CCO', email: 'cco@example.com', role: 'FOUNDER_CCO', permissions: [], isActive: true },
      { id: 'bd', fullName: 'BD', email: 'bd@example.com', role: 'BUSINESS_DEVELOPMENT', permissions: [], isActive: true },
      { id: 'engineer', fullName: 'Engineer', email: 'eng@example.com', role: 'ENGINEER', permissions: [], isActive: true },
      { id: 'marketing', fullName: 'Marketing', email: 'mkt@example.com', role: 'MARKETING', permissions: [], isActive: true },
      { id: 'client', fullName: 'Client', email: 'client@example.com', role: 'CLIENT', permissions: [], isActive: true }
    ],
    projects: [
      { id: 'p1', title: 'Next.js', lead: { companyName: 'AKT Shipping Logistics', contactPerson: 'Ama Owusu', email: 'ama@akt.example' } }
    ],
    invoices: [],
    contracts: [],
    auditLogs: []
  };

  const withInclude = (row, include) => {
    if (!row) return row;
    const copy = { ...row };
    if (include && include.project) {
      const project = state.projects.find(item => item.id === row.projectId) || null;
      copy.project = project ? { ...project } : null;
    }
    return copy;
  };

  const matchesWhere = (row, where = {}) => Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && typeof cond.startsWith === 'string') {
      return typeof row[key] === 'string' && row[key].startsWith(cond.startsWith);
    }
    return row[key] === cond;
  });

  const collection = (name, uniqueField, idPrefix) => ({
    async findMany({ where, orderBy, include } = {}) {
      let rows = state[name].filter(row => matchesWhere(row, where));
      if (orderBy && orderBy.createdAt === 'desc') {
        rows = [...rows].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      }
      return rows.map(row => withInclude(row, include));
    },
    async findUnique({ where, include } = {}) {
      const row = state[name].find(item => item.id === where.id) || null;
      return withInclude(row, include);
    },
    async create({ data, include } = {}) {
      if (uniqueField && state[name].some(item => item[uniqueField] === data[uniqueField])) {
        const err = new Error('Unique constraint failed');
        err.code = 'P2002';
        throw err;
      }
      const stamp = new Date();
      const row = { id: `${idPrefix}-${state[name].length + 1}`, createdAt: stamp, updatedAt: stamp, ...data };
      if (name === 'invoices' && !('issueDate' in data)) row.issueDate = stamp;
      if (name === 'invoices' && !('status' in data)) row.status = 'PENDING';
      if (name === 'contracts' && !('status' in data)) row.status = 'DRAFT';
      state[name].push(row);
      return withInclude(row, include);
    },
    async update({ where, data, include } = {}) {
      const index = state[name].findIndex(item => item.id === where.id);
      const row = { ...state[name][index], ...data, updatedAt: new Date() };
      state[name][index] = row;
      return withInclude(row, include);
    },
    async delete({ where } = {}) {
      const index = state[name].findIndex(item => item.id === where.id);
      const [row] = state[name].splice(index, 1);
      return row;
    }
  });

  return {
    state,
    user: { findUnique: async ({ where }) => state.users.find(user => user.id === where.id) || null },
    project: { findUnique: async ({ where }) => state.projects.find(project => project.id === where.id) || null },
    invoice: collection('invoices', 'invoiceNumber', 'inv'),
    contract: collection('contracts', 'contractNumber', 'ctr'),
    auditLog: { create: async ({ data }) => { state.auditLogs.push(data); return data; } }
  };
}

async function startServer() {
  const prisma = createFakePrisma();
  const auth = createAuth(prisma, SECRET);
  const app = express();
  app.use(express.json());
  app.use('/api', createFinanceRouter({ prisma, auth, writeAudit }));

  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // The token role is deliberately wrong: the live user role must win.
  const request = async (method, route, { user, body } = {}) => {
    const headers = {};
    if (user) headers.authorization = `Bearer ${jwt.sign({ userId: user, role: 'CLIENT' }, SECRET, { expiresIn: '12h' })}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };

  return { prisma, request, close: () => new Promise(resolve => server.close(resolve)) };
}

test('invoice and contract endpoints require auth and check finance permissions', async (t) => {
  const { request, close } = await startServer();
  t.after(close);

  const invoiceBody = { projectId: 'p1', amount: 100, dueDate: '2099-01-01' };
  const contractBody = { projectId: 'p1', title: 'Retainer', amount: 100 };

  assert.equal((await request('GET', '/api/invoices')).status, 401);
  assert.equal((await request('POST', '/api/invoices', { body: invoiceBody })).status, 401);
  assert.equal((await request('PATCH', '/api/invoices/i1', { body: { amount: 1 } })).status, 401);
  assert.equal((await request('DELETE', '/api/invoices/i1')).status, 401);
  assert.equal((await request('GET', '/api/contracts')).status, 401);
  assert.equal((await request('POST', '/api/contracts', { body: contractBody })).status, 401);
  assert.equal((await request('PATCH', '/api/contracts/c1', { body: { title: 'T' } })).status, 401);
  assert.equal((await request('DELETE', '/api/contracts/c1')).status, 401);

  for (const user of ['marketing', 'client']) {
    assert.equal((await request('GET', '/api/invoices', { user })).status, 403);
    assert.equal((await request('GET', '/api/contracts', { user })).status, 403);
    assert.equal((await request('POST', '/api/invoices', { user, body: invoiceBody })).status, 403);
    assert.equal((await request('POST', '/api/contracts', { user, body: contractBody })).status, 403);
  }

  // manage_finance holders can read and write.
  for (const user of ['ceo', 'cto', 'cfo', 'cco', 'bd']) {
    assert.equal((await request('GET', '/api/invoices', { user })).status, 200);
    assert.equal((await request('GET', '/api/contracts', { user })).status, 200);
  }

  // manage_projects holders without manage_finance can read but not write.
  for (const user of ['coo', 'engineer']) {
    assert.equal((await request('GET', '/api/invoices', { user })).status, 200);
    assert.equal((await request('GET', '/api/contracts', { user })).status, 200);
    assert.equal((await request('POST', '/api/invoices', { user, body: invoiceBody })).status, 403);
    assert.equal((await request('PATCH', '/api/invoices/i1', { user, body: { amount: 1 } })).status, 403);
    assert.equal((await request('DELETE', '/api/invoices/i1', { user })).status, 403);
    assert.equal((await request('POST', '/api/contracts', { user, body: contractBody })).status, 403);
    assert.equal((await request('PATCH', '/api/contracts/c1', { user, body: { title: 'T' } })).status, 403);
    assert.equal((await request('DELETE', '/api/contracts/c1', { user })).status, 403);
  }

  for (const user of ['ceo', 'cto', 'cfo', 'cco', 'bd']) {
    const created = await request('POST', '/api/invoices', {
      user,
      body: { ...invoiceBody, invoiceNumber: `INV-${user.toUpperCase()}` }
    });
    assert.equal(created.status, 200);
  }
});

test('ENGINEER reads invoices and contracts but cannot change them; CLIENT gets 403', async (t) => {
  const { request, close } = await startServer();
  t.after(close);

  const createdInvoice = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: { projectId: 'p1', amount: 100, dueDate: '2099-01-01' }
  });
  assert.equal(createdInvoice.status, 200);
  const createdContract = await request('POST', '/api/contracts', {
    user: 'cfo',
    body: { projectId: 'p1', title: 'Retainer', amount: 100 }
  });
  assert.equal(createdContract.status, 200);

  const invoices = await request('GET', '/api/invoices', { user: 'engineer' });
  assert.equal(invoices.status, 200);
  assert.equal(invoices.body.invoices.length, 1);
  assert.equal(invoices.body.invoices[0].id, createdInvoice.body.invoice.id);

  const contracts = await request('GET', '/api/contracts', { user: 'engineer' });
  assert.equal(contracts.status, 200);
  assert.equal(contracts.body.contracts.length, 1);
  assert.equal(contracts.body.contracts[0].id, createdContract.body.contract.id);

  // Read only: writes stay on manage_finance.
  assert.equal((await request('POST', '/api/invoices', { user: 'engineer', body: { projectId: 'p1', amount: 1, dueDate: '2099-01-02' } })).status, 403);
  assert.equal((await request('PATCH', `/api/invoices/${createdInvoice.body.invoice.id}`, { user: 'engineer', body: { amount: 1 } })).status, 403);
  assert.equal((await request('DELETE', `/api/invoices/${createdInvoice.body.invoice.id}`, { user: 'engineer' })).status, 403);
  assert.equal((await request('POST', '/api/contracts', { user: 'engineer', body: { projectId: 'p1', title: 'X', amount: 1 } })).status, 403);
  assert.equal((await request('PATCH', `/api/contracts/${createdContract.body.contract.id}`, { user: 'engineer', body: { title: 'X' } })).status, 403);
  assert.equal((await request('DELETE', `/api/contracts/${createdContract.body.contract.id}`, { user: 'engineer' })).status, 403);

  // Roles below the read guard get 403.
  for (const user of ['client', 'marketing']) {
    assert.equal((await request('GET', '/api/invoices', { user })).status, 403);
    assert.equal((await request('GET', '/api/contracts', { user })).status, 403);
  }
});

test('invoice endpoints create, list newest first, flag overdue, update and delete', async (t) => {
  const { request, close, prisma } = await startServer();
  t.after(close);

  const first = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: {
      projectId: 'p1',
      amount: 2500,
      dueDate: '2020-01-01',
      issueDate: '2019-12-01',
      pdfUrl: 'https://cdn.example.com/inv1.pdf'
    }
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);
  assert.equal(first.body.invoice.invoiceNumber, `INV-${YEAR}-0001`);
  assert.equal(first.body.invoice.status, 'PENDING');
  assert.equal(first.body.invoice.overdue, true);
  assert.equal(first.body.invoice.amount, 2500);
  assert.equal(first.body.invoice.issueDate, '2019-12-01T00:00:00.000Z');
  assert.equal(first.body.invoice.pdfUrl, 'https://cdn.example.com/inv1.pdf');
  assert.equal(first.body.invoice.project.id, 'p1');
  assert.equal(first.body.invoice.project.title, 'Next.js');
  assert.equal(first.body.invoice.project.name, 'Next.js');
  assert.equal(first.body.invoice.project.companyName, 'AKT Shipping Logistics');
  assert.equal(first.body.invoice.project.clientName, 'Ama Owusu');

  const second = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: { projectId: 'p1', amount: '1000', dueDate: '2099-01-01' }
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.invoice.invoiceNumber, `INV-${YEAR}-0002`);
  assert.equal(second.body.invoice.overdue, false);
  assert.equal(second.body.invoice.amount, 1000);

  // A supplied number is kept and does not move the auto sequence.
  const custom = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: { projectId: 'p1', amount: 10, dueDate: '2099-01-01', invoiceNumber: 'INV-CUSTOM-9' }
  });
  assert.equal(custom.status, 200);
  assert.equal(custom.body.invoice.invoiceNumber, 'INV-CUSTOM-9');

  const third = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: { projectId: 'p1', amount: 10, dueDate: '2099-01-01' }
  });
  assert.equal(third.body.invoice.invoiceNumber, `INV-${YEAR}-0003`);

  const duplicate = await request('POST', '/api/invoices', {
    user: 'cfo',
    body: { projectId: 'p1', amount: 10, dueDate: '2099-01-01', invoiceNumber: 'INV-CUSTOM-9' }
  });
  assert.equal(duplicate.status, 409);

  const list = await request('GET', '/api/invoices', { user: 'coo' });
  assert.equal(list.status, 200);
  assert.equal(list.body.success, true);
  assert.equal(list.body.invoices.length, 4);
  assert.equal(list.body.invoices[0].id, third.body.invoice.id);
  assert.equal(list.body.invoices[3].id, first.body.invoice.id);
  for (const invoice of list.body.invoices) {
    assert.equal(typeof invoice.overdue, 'boolean');
    assert.equal(invoice.project.companyName, 'AKT Shipping Logistics');
  }
  assert.equal(list.body.invoices[3].overdue, true);
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'INVOICE_CREATED'));

  // PATCH: amount, status, due date and pdfUrl.
  const id = first.body.invoice.id;
  const patched = await request('PATCH', `/api/invoices/${id}`, {
    user: 'cfo',
    body: { status: 'PAID', amount: 3000, dueDate: '2099-12-31', pdfUrl: 'https://cdn.example.com/v2.pdf' }
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.invoice.status, 'PAID');
  assert.equal(patched.body.invoice.amount, 3000);
  assert.equal(patched.body.invoice.overdue, false);
  assert.equal(patched.body.invoice.dueDate, '2099-12-31T00:00:00.000Z');
  assert.equal(patched.body.invoice.pdfUrl, 'https://cdn.example.com/v2.pdf');

  const overdueStatus = await request('PATCH', `/api/invoices/${id}`, {
    user: 'cfo',
    body: { status: 'OVERDUE', dueDate: '2020-01-01' }
  });
  assert.equal(overdueStatus.body.invoice.overdue, false);
  const pendingAgain = await request('PATCH', `/api/invoices/${id}`, { user: 'cfo', body: { status: 'PENDING' } });
  assert.equal(pendingAgain.body.invoice.overdue, true);

  const cleared = await request('PATCH', `/api/invoices/${id}`, { user: 'cfo', body: { pdfUrl: null } });
  assert.equal(cleared.body.invoice.pdfUrl, null);

  assert.equal((await request('PATCH', `/api/invoices/${id}`, { user: 'cfo', body: { status: 'LOST' } })).status, 400);
  assert.equal((await request('PATCH', `/api/invoices/${id}`, { user: 'cfo', body: {} })).status, 400);
  assert.equal((await request('PATCH', '/api/invoices/missing', { user: 'cfo', body: { amount: 5 } })).status, 404);
  assert.equal((await request('POST', '/api/invoices', { user: 'cfo', body: { projectId: 'nope', amount: 5, dueDate: '2099-01-01' } })).status, 404);
  assert.equal((await request('POST', '/api/invoices', { user: 'cfo', body: { projectId: 'p1', dueDate: '2099-01-01' } })).status, 400);
  assert.equal((await request('POST', '/api/invoices', { user: 'cfo', body: { projectId: 'p1', amount: -1, dueDate: '2099-01-01' } })).status, 400);

  const removed = await request('DELETE', `/api/invoices/${id}`, { user: 'cfo' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { success: true });
  assert.equal((await request('DELETE', `/api/invoices/${id}`, { user: 'cfo' })).status, 404);

  const afterDelete = await request('GET', '/api/invoices', { user: 'cfo' });
  assert.equal(afterDelete.body.invoices.length, 3);
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'INVOICE_UPDATED'));
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'INVOICE_DELETED'));
});

test('contract endpoints create, list with project and company, update and delete', async (t) => {
  const { request, close, prisma } = await startServer();
  t.after(close);

  const first = await request('POST', '/api/contracts', {
    user: 'cco',
    body: {
      projectId: 'p1',
      title: ' Shipping Retainer ',
      summary: ' Monthly support ',
      amount: 12000,
      startDate: '2027-01-01',
      endDate: '2027-12-31',
      documentUrl: 'https://cdn.example.com/ctr.pdf'
    }
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);
  assert.equal(first.body.contract.contractNumber, `CTR-${YEAR}-0001`);
  assert.equal(first.body.contract.status, 'DRAFT');
  assert.equal(first.body.contract.title, 'Shipping Retainer');
  assert.equal(first.body.contract.summary, 'Monthly support');
  assert.equal(first.body.contract.amount, 12000);
  assert.equal(first.body.contract.startDate, '2027-01-01T00:00:00.000Z');
  assert.equal(first.body.contract.endDate, '2027-12-31T00:00:00.000Z');
  assert.equal(first.body.contract.documentUrl, 'https://cdn.example.com/ctr.pdf');
  assert.equal(first.body.contract.project.id, 'p1');
  assert.equal(first.body.contract.project.name, 'Next.js');
  assert.equal(first.body.contract.project.companyName, 'AKT Shipping Logistics');
  assert.equal(first.body.contract.project.clientName, 'Ama Owusu');

  const custom = await request('POST', '/api/contracts', {
    user: 'cco',
    body: { projectId: 'p1', title: 'Legacy', amount: 10, contractNumber: 'CTR-LEGACY-01' }
  });
  assert.equal(custom.status, 200);
  assert.equal(custom.body.contract.contractNumber, 'CTR-LEGACY-01');
  assert.equal(custom.body.contract.status, 'DRAFT');

  const duplicate = await request('POST', '/api/contracts', {
    user: 'cco',
    body: { projectId: 'p1', title: 'Dup', amount: 10, contractNumber: 'CTR-LEGACY-01' }
  });
  assert.equal(duplicate.status, 409);

  const second = await request('POST', '/api/contracts', {
    user: 'cco',
    body: { projectId: 'p1', title: 'Maintenance', amount: '500', status: 'ACTIVE' }
  });
  assert.equal(second.body.contract.contractNumber, `CTR-${YEAR}-0002`);
  assert.equal(second.body.contract.status, 'ACTIVE');
  assert.equal(second.body.contract.amount, 500);

  const list = await request('GET', '/api/contracts', { user: 'cfo' });
  assert.equal(list.status, 200);
  assert.equal(list.body.contracts.length, 3);
  assert.equal(list.body.contracts[0].id, second.body.contract.id);
  assert.equal(list.body.contracts[2].id, first.body.contract.id);
  for (const contract of list.body.contracts) {
    assert.equal(contract.project.companyName, 'AKT Shipping Logistics');
  }

  const id = first.body.contract.id;
  const patched = await request('PATCH', `/api/contracts/${id}`, {
    user: 'bd',
    body: { title: 'Updated Retainer', summary: null, status: 'SIGNED', amount: 15000, endDate: '2028-01-31', documentUrl: null }
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.contract.title, 'Updated Retainer');
  assert.equal(patched.body.contract.summary, null);
  assert.equal(patched.body.contract.status, 'SIGNED');
  assert.equal(patched.body.contract.amount, 15000);
  assert.equal(patched.body.contract.endDate, '2028-01-31T00:00:00.000Z');
  assert.equal(patched.body.contract.documentUrl, null);

  assert.equal((await request('PATCH', `/api/contracts/${id}`, { user: 'cco', body: { status: 'PAUSED' } })).status, 400);
  assert.equal((await request('PATCH', `/api/contracts/${id}`, { user: 'cco', body: { title: ' ' } })).status, 400);
  assert.equal((await request('PATCH', `/api/contracts/${id}`, { user: 'cco', body: {} })).status, 400);
  assert.equal((await request('PATCH', '/api/contracts/missing', { user: 'cco', body: { title: 'T' } })).status, 404);
  assert.equal((await request('POST', '/api/contracts', { user: 'cco', body: { projectId: 'nope', title: 'T', amount: 1 } })).status, 404);
  assert.equal((await request('POST', '/api/contracts', { user: 'cco', body: { projectId: 'p1', amount: 1 } })).status, 400);
  assert.equal((await request('POST', '/api/contracts', { user: 'cco', body: { projectId: 'p1', title: 'T' } })).status, 400);
  assert.equal((await request('POST', '/api/contracts', { user: 'cco', body: { projectId: 'p1', title: 'T', amount: 1, status: 'PAUSED' } })).status, 400);
  assert.equal((await request('POST', '/api/contracts', { user: 'cco', body: { projectId: 'p1', title: 'T', amount: 1, documentUrl: 'bad' } })).status, 400);

  const removed = await request('DELETE', `/api/contracts/${id}`, { user: 'cco' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { success: true });
  assert.equal((await request('DELETE', `/api/contracts/${id}`, { user: 'cco' })).status, 404);

  const afterDelete = await request('GET', '/api/contracts', { user: 'cco' });
  assert.equal(afterDelete.body.contracts.length, 2);
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'CONTRACT_CREATED'));
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'CONTRACT_UPDATED'));
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'CONTRACT_DELETED'));
});

test('migration, schema and boot SQL add the Contract model and keep the client portal invoices', () => {
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(
    path.join(root, 'prisma/migrations/20261230120000_finance_contracts/migration.sql'),
    'utf8'
  );
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

  assert.ok(schema.includes('model Contract {'));
  assert.ok(schema.includes('model Invoice {'));
  assert.ok(schema.includes('contracts      Contract[]'));
  assert.ok(/invoices:\s*\{\s*orderBy:\s*\{\s*issueDate:\s*'desc'\s*\}/.test(server), 'client portal must still read project.invoices');

  for (const status of CONTRACT_STATUSES) {
    assert.ok(migration.includes(`'${status}'`), `migration missing ${status}`);
    assert.ok(server.includes(`'${status}'`), `boot SQL missing ${status}`);
  }
  assert.ok(migration.includes('CREATE TYPE "ContractStatus" AS ENUM'));
  assert.ok(migration.includes('CREATE TABLE "Contract"'));
  assert.ok(migration.includes('"Contract_contractNumber_key"'));
  assert.ok(migration.includes('"Contract_contractId_fkey"') || migration.includes('FOREIGN KEY ("projectId") REFERENCES "Project"("id")'));

  assert.ok(server.includes('CREATE TABLE IF NOT EXISTS "Contract"'));
  assert.ok(server.includes('CREATE UNIQUE INDEX IF NOT EXISTS "Contract_contractNumber_key"'));
  assert.ok(server.includes(`IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ContractStatus')`));
  assert.ok(server.includes(`IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Contract_projectId_fkey')`));
  assert.ok(server.includes('createFinanceRouter'));
});

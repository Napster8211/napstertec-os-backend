// Express router for the finance admin API: invoices and contracts.
// Dependencies are passed in so tests can run the real routes with fake data.
const express = require('express');
const {
  FINANCE_PROJECT_SELECT,
  MAX_NUMBER_ATTEMPTS,
  buildInvoiceCreate,
  buildInvoiceUpdate,
  buildContractCreate,
  buildContractUpdate,
  generateDocumentNumber,
  isUniqueError,
  toInvoiceResponse,
  toContractResponse
} = require('./finance');

function createFinanceRouter({ prisma, auth, writeAudit, now = () => new Date() }) {
  const router = express.Router();
  // Engineers may read invoices and contracts (manage_projects).
  // Finance and management roles manage them (manage_finance).
  const readGuard = auth.requireAnyPermission(['manage_finance', 'manage_projects']);
  const writeGuard = auth.requirePermission('manage_finance');
  const projectInclude = { project: FINANCE_PROJECT_SELECT };

  const run = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
      console.error('[BACKEND]', err.message);
      res.status(500).json({ error: 'Request failed.' });
    }
  };

  const audit = (action, userId, metadata) => (
    writeAudit ? writeAudit(prisma, { action, userId, metadata }) : Promise.resolve(false)
  );

  // Creates a record with its supplied number, or with the next free auto number.
  // A unique conflict on an auto number retries with the next number.
  const createRecord = async (kind, suppliedNumber, buildData) => {
    const isInvoice = kind === 'invoice';
    const model = isInvoice ? prisma.invoice : prisma.contract;
    const field = isInvoice ? 'invoiceNumber' : 'contractNumber';

    for (let attempt = 0; attempt < MAX_NUMBER_ATTEMPTS; attempt += 1) {
      const number = suppliedNumber || await generateDocumentNumber(prisma, kind, now());
      try {
        return await model.create({
          data: { ...buildData(), [field]: number },
          include: projectInclude
        });
      } catch (err) {
        const canRetry = isUniqueError(err) && !suppliedNumber && attempt < MAX_NUMBER_ATTEMPTS - 1;
        if (!canRetry) throw err;
      }
    }
    return null;
  };

  // --- INVOICES ---

  router.get('/invoices', readGuard, run(async (req, res) => {
    const invoices = await prisma.invoice.findMany({
      orderBy: { createdAt: 'desc' },
      include: projectInclude
    });
    const current = now();
    res.json({ success: true, invoices: invoices.map(invoice => toInvoiceResponse(invoice, current)) });
  }));

  router.post('/invoices', writeGuard, run(async (req, res) => {
    const parsed = buildInvoiceCreate(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const project = await prisma.project.findUnique({ where: { id: parsed.projectId }, select: { id: true } });
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    let invoice;
    try {
      invoice = await createRecord('invoice', parsed.invoiceNumber, () => ({
        ...parsed.data,
        projectId: parsed.projectId
      }));
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'Invoice number already exists.' });
      throw err;
    }

    await audit('INVOICE_CREATED', req.user.id, {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      projectId: invoice.projectId,
      amount: invoice.amount
    });
    res.json({ success: true, invoice: toInvoiceResponse(invoice, now()) });
  }));

  router.patch('/invoices/:id', writeGuard, run(async (req, res) => {
    const parsed = buildInvoiceUpdate(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const existing = await prisma.invoice.findUnique({
      where: { id: req.params.id },
      select: { id: true, invoiceNumber: true }
    });
    if (!existing) return res.status(404).json({ error: 'Invoice not found.' });

    const invoice = await prisma.invoice.update({
      where: { id: existing.id },
      data: parsed.data,
      include: projectInclude
    });
    await audit('INVOICE_UPDATED', req.user.id, {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      fields: Object.keys(parsed.data)
    });
    res.json({ success: true, invoice: toInvoiceResponse(invoice, now()) });
  }));

  router.delete('/invoices/:id', writeGuard, run(async (req, res) => {
    const existing = await prisma.invoice.findUnique({
      where: { id: req.params.id },
      select: { id: true, invoiceNumber: true }
    });
    if (!existing) return res.status(404).json({ error: 'Invoice not found.' });

    await prisma.invoice.delete({ where: { id: existing.id } });
    await audit('INVOICE_DELETED', req.user.id, {
      invoiceId: existing.id,
      invoiceNumber: existing.invoiceNumber
    });
    res.json({ success: true });
  }));

  // --- CONTRACTS ---

  router.get('/contracts', readGuard, run(async (req, res) => {
    const contracts = await prisma.contract.findMany({
      orderBy: { createdAt: 'desc' },
      include: projectInclude
    });
    res.json({ success: true, contracts: contracts.map(toContractResponse) });
  }));

  router.post('/contracts', writeGuard, run(async (req, res) => {
    const parsed = buildContractCreate(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const project = await prisma.project.findUnique({ where: { id: parsed.projectId }, select: { id: true } });
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    let contract;
    try {
      contract = await createRecord('contract', parsed.contractNumber, () => ({
        ...parsed.data,
        projectId: parsed.projectId
      }));
    } catch (err) {
      if (isUniqueError(err)) return res.status(409).json({ error: 'Contract number already exists.' });
      throw err;
    }

    await audit('CONTRACT_CREATED', req.user.id, {
      contractId: contract.id,
      contractNumber: contract.contractNumber,
      projectId: contract.projectId,
      amount: contract.amount
    });
    res.json({ success: true, contract: toContractResponse(contract) });
  }));

  router.patch('/contracts/:id', writeGuard, run(async (req, res) => {
    const parsed = buildContractUpdate(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const existing = await prisma.contract.findUnique({
      where: { id: req.params.id },
      select: { id: true, contractNumber: true }
    });
    if (!existing) return res.status(404).json({ error: 'Contract not found.' });

    const contract = await prisma.contract.update({
      where: { id: existing.id },
      data: parsed.data,
      include: projectInclude
    });
    await audit('CONTRACT_UPDATED', req.user.id, {
      contractId: contract.id,
      contractNumber: contract.contractNumber,
      fields: Object.keys(parsed.data)
    });
    res.json({ success: true, contract: toContractResponse(contract) });
  }));

  router.delete('/contracts/:id', writeGuard, run(async (req, res) => {
    const existing = await prisma.contract.findUnique({
      where: { id: req.params.id },
      select: { id: true, contractNumber: true }
    });
    if (!existing) return res.status(404).json({ error: 'Contract not found.' });

    await prisma.contract.delete({ where: { id: existing.id } });
    await audit('CONTRACT_DELETED', req.user.id, {
      contractId: existing.id,
      contractNumber: existing.contractNumber
    });
    res.json({ success: true });
  }));

  return router;
}

module.exports = { createFinanceRouter };

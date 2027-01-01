const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  canCreateTicket,
  canDownloadDocument,
  publicTeamPhotoWhere,
  findPublicTeamPhoto,
  ticketInclude,
  clientTicketInclude
} = require('../lib/accessControl');

const root = path.join(__dirname, '..');

test('clients can download only documents from their own project', () => {
  const document = { id: 'd2', projectId: 'p2' };
  const client = { id: 'c1', role: 'CLIENT' };

  assert.equal(canDownloadDocument(client, document, { id: 'p1' }), false);
  assert.equal(canDownloadDocument(client, document, { id: 'p2' }), true);
  assert.equal(canDownloadDocument(client, document, null), false);
});

test('staff with manage_client_communication or manage_clients can download any document', () => {
  const document = { id: 'd2', projectId: 'p2' };

  for (const role of ['ENGINEER', 'FOUNDER_COO', 'FOUNDER_CEO']) {
    assert.equal(canDownloadDocument({ id: 'u1', role }, document, null), true, `${role} has manage_client_communication`);
  }
  for (const role of ['BUSINESS_DEVELOPMENT', 'FOUNDER_CFO']) {
    assert.equal(canDownloadDocument({ id: 'u1', role }, document, null), true, `${role} has manage_clients`);
  }
  assert.equal(canDownloadDocument({ id: 'u1', role: 'MARKETING' }, document, null), false);
});

test('public team photo lookup applies the public team filter and returns 404 cases as no photo', async () => {
  assert.deepEqual(publicTeamPhotoWhere('u1'), {
    id: 'u1',
    isActive: true,
    showOnSite: true,
    role: { not: 'CLIENT' }
  });

  const users = [
    { id: 'visible', photoData: 'data:image/png;base64,AAAA', isActive: true, showOnSite: true, role: 'ENGINEER' },
    { id: 'hidden', photoData: 'data:image/png;base64,AAAA', isActive: true, showOnSite: false, role: 'ENGINEER' },
    { id: 'inactive', photoData: 'data:image/png;base64,AAAA', isActive: false, showOnSite: true, role: 'ENGINEER' },
    { id: 'client', photoData: 'data:image/png;base64,AAAA', isActive: true, showOnSite: true, role: 'CLIENT' }
  ];
  const prisma = {
    user: {
      findFirst: async ({ where }) => {
        const match = users.find(user => (
          (!where.id || user.id === where.id) &&
          (where.isActive === undefined || user.isActive === where.isActive) &&
          (where.showOnSite === undefined || user.showOnSite === where.showOnSite) &&
          (!where.role || !where.role.not || user.role !== where.role.not)
        ));
        return match ? { photoData: match.photoData } : null;
      }
    }
  };

  assert.deepEqual(await findPublicTeamPhoto(prisma, 'visible'), { photoData: 'data:image/png;base64,AAAA' });
  assert.equal(await findPublicTeamPhoto(prisma, 'hidden'), null);
  assert.equal(await findPublicTeamPhoto(prisma, 'inactive'), null);
  assert.equal(await findPublicTeamPhoto(prisma, 'client'), null);
});

test('client ticket include filters to PUBLIC messages while staff keep the full thread', () => {
  assert.equal(ticketInclude.messages.where, undefined);
  assert.deepEqual(clientTicketInclude.messages.where, { type: 'PUBLIC' });
  assert.equal(clientTicketInclude.messages.orderBy.createdAt, 'asc');
  assert.deepEqual(clientTicketInclude.messages.include, ticketInclude.messages.include);
  assert.deepEqual(clientTicketInclude.client, ticketInclude.client);
  assert.deepEqual(clientTicketInclude.project, ticketInclude.project);

  const messages = [
    { id: 'm1', type: 'PUBLIC', content: 'hello' },
    { id: 'm2', type: 'INTERNAL', content: 'staff note' }
  ];
  const visible = messages.filter(message => message.type === clientTicketInclude.messages.where.type);
  assert.deepEqual(visible.map(message => message.id), ['m1']);
});

test('server.js wires the fixes and the noindex header', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

  assert.ok(server.includes("app.use('/api', (req, res, next) => {"));
  assert.ok(server.includes("res.set('X-Robots-Tag', 'noindex');"));
  assert.ok(server.includes('canDownloadDocument(req.user, document, clientProject)'));
  assert.ok(server.includes('findPublicTeamPhoto(prisma, req.params.id)'));
  assert.ok(server.includes('include: clientTicketInclude'));
});

test('ticket creation allows clients and staff with manage_support only', () => {
  assert.equal(canCreateTicket('CLIENT'), true);
  for (const role of ['FOUNDER_CEO', 'FOUNDER_CTO', 'FOUNDER_COO', 'FOUNDER_CCO', 'EXECUTIVE_TECHNICAL_DIRECTOR', 'BUSINESS_DEVELOPMENT']) {
    assert.equal(canCreateTicket(role), true, `${role} has manage_support`);
  }
  for (const role of ['FOUNDER_CFO', 'ENGINEER', 'MARKETING', 'UNKNOWN', undefined, null]) {
    assert.equal(canCreateTicket(role), false, `${role} may not create tickets`);
  }
});

test('server.js wires ticket auth, project existence, password notice, login alert and no duplicate route', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

  assert.ok(server.includes("app.post('/api/client/tickets', ticketCreator, async (req, res) => {"));
  assert.ok(server.includes('canCreateTicket(req.user && req.user.role)'));
  assert.ok(server.includes("if (!project) return res.status(404).json({ error: \"Project not found.\" });"));
  assert.ok(server.includes('notifyPasswordSet({'));
  assert.ok(server.includes('createLoginAlert({'));
  assert.equal(server.includes("app.get('/clients'"), false);
  assert.ok(server.includes("app.get('/api/clients', requirePermission('manage_clients')"));
  assert.equal(/middleware\/authorize|security\/rbacMatrix/.test(server), false);
});

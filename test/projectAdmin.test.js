const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const {
  PROJECT_STATUSES,
  MILESTONE_STATUSES,
  buildProjectUpdate,
  buildMilestoneCreate,
  buildMilestoneUpdate,
  buildActivityCreate,
  shapeProjectDetail
} = require('../lib/projectAdmin');
const { createProjectAdminHandlers } = require('../lib/projectAdminHandlers');
const { createAuth } = require('../lib/auth');
const { writeAudit } = require('../lib/audit');

const root = path.join(__dirname, '..');
const SECRET = 'test-secret';
const NOW = new Date('2027-01-02T00:00:00.000Z');

// --- UNIT TESTS FOR HELPERS ---

test('status lists match the Prisma ProjectStatus and MilestoneStatus enums', () => {
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const parseEnum = name => {
    const block = schema.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`));
    assert.ok(block, `${name} enum must exist`);
    return block[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  };

  assert.deepEqual([...PROJECT_STATUSES], parseEnum('ProjectStatus'));
  assert.deepEqual([...MILESTONE_STATUSES], parseEnum('MilestoneStatus'));
  assert.deepEqual([...MILESTONE_STATUSES], ['PENDING', 'IN_PROGRESS', 'COMPLETED']);
});

test('buildProjectUpdate accepts all editable fields', () => {
  const result = buildProjectUpdate({
    title: ' Portal v2 ',
    description: ' New description ',
    deadline: '2027-03-31',
    progress: 60,
    status: 'development',
    repoUrl: 'https://github.com/Napster8211/portal',
    deploymentUrl: 'https://portal.example.com'
  });
  assert.equal(result.error, undefined);
  assert.equal(result.data.title, 'Portal v2');
  assert.equal(result.data.description, 'New description');
  assert.equal(result.data.deadline.toISOString(), '2027-03-31T00:00:00.000Z');
  assert.equal(result.data.progress, 60);
  assert.equal(result.data.status, 'DEVELOPMENT');
  assert.equal(result.data.repoUrl, 'https://github.com/Napster8211/portal');
  assert.equal(result.data.deploymentUrl, 'https://portal.example.com');
});

test('buildProjectUpdate keeps the old partial calls working and clears optional fields', () => {
  assert.deepEqual(buildProjectUpdate({ status: 'DEPLOYED' }).data, { status: 'DEPLOYED' });
  assert.deepEqual(buildProjectUpdate({ progress: 100 }).data, { progress: 100 });
  assert.deepEqual(buildProjectUpdate({ repoUrl: null, deploymentUrl: '' }).data, { repoUrl: null, deploymentUrl: null });
  assert.deepEqual(buildProjectUpdate({ deadline: null }).data, { deadline: null });
  assert.equal(buildProjectUpdate({ progress: '50' }).data.progress, 50);
});

test('buildProjectUpdate rejects empty and invalid payloads', () => {
  assert.equal(buildProjectUpdate({}).error, 'At least one project field is required.');
  assert.equal(buildProjectUpdate({ title: '  ' }).error, 'title must be a non-empty string.');
  assert.equal(buildProjectUpdate({ title: 42 }).error, 'title must be a non-empty string.');
  assert.equal(buildProjectUpdate({ description: '' }).error, 'description must be a non-empty string.');
  assert.equal(buildProjectUpdate({ progress: -1 }).error, 'progress must be an integer between 0 and 100.');
  assert.equal(buildProjectUpdate({ progress: 101 }).error, 'progress must be an integer between 0 and 100.');
  assert.equal(buildProjectUpdate({ progress: 12.5 }).error, 'progress must be an integer between 0 and 100.');
  assert.equal(buildProjectUpdate({ progress: 'abc' }).error, 'progress must be an integer between 0 and 100.');
  assert.equal(buildProjectUpdate({ progress: true }).error, 'progress must be an integer between 0 and 100.');
  assert.equal(buildProjectUpdate({ status: 'LOST' }).error, 'Status must be one of: PLANNING, DEVELOPMENT, TESTING, DEPLOYED, MAINTENANCE.');
  assert.equal(buildProjectUpdate({ deadline: '2027-02-30' }).error, 'deadline must be a valid date.');
  assert.equal(buildProjectUpdate({ repoUrl: 'ftp://example.com/repo' }).error, 'repoUrl must be a valid http(s) URL.');
  assert.equal(buildProjectUpdate({ deploymentUrl: 'not-a-url' }).error, 'deploymentUrl must be a valid http(s) URL.');
});

test('buildMilestoneCreate and buildMilestoneUpdate validate milestone payloads', () => {
  const created = buildMilestoneCreate({ title: ' Beta release ', dueDate: '2027-02-15', status: 'in_progress' });
  assert.equal(created.error, undefined);
  assert.equal(created.data.title, 'Beta release');
  assert.equal(created.data.dueDate.toISOString(), '2027-02-15T00:00:00.000Z');
  assert.equal(created.data.status, 'IN_PROGRESS');

  const minimal = buildMilestoneCreate({ title: 'Kickoff' });
  assert.equal(minimal.error, undefined);
  assert.equal(minimal.data.dueDate, null);
  assert.equal(minimal.data.status, 'PENDING');

  assert.equal(buildMilestoneCreate({}).error, 'title must be a non-empty string.');
  assert.equal(buildMilestoneCreate({ title: 'X', dueDate: 'bad' }).error, 'dueDate must be a valid date.');
  assert.equal(buildMilestoneCreate({ title: 'X', status: 'DONE' }).error, 'Status must be one of: PENDING, IN_PROGRESS, COMPLETED.');

  const updated = buildMilestoneUpdate({ title: 'GA', dueDate: null, status: 'completed' });
  assert.equal(updated.error, undefined);
  assert.equal(updated.data.title, 'GA');
  assert.equal(updated.data.dueDate, null);
  assert.equal(updated.data.status, 'COMPLETED');

  assert.equal(buildMilestoneUpdate({}).error, 'At least one milestone field is required.');
  assert.equal(buildMilestoneUpdate({ status: 'DONE' }).error, 'Status must be one of: PENDING, IN_PROGRESS, COMPLETED.');
  assert.equal(buildMilestoneUpdate({ dueDate: '2027-13-01' }).error, 'dueDate must be a valid date.');
});

test('buildActivityCreate maps type and content onto the Activity model', () => {
  const result = buildActivityCreate({ type: 'milestone', content: ' Completed the beta milestone. ' });
  assert.equal(result.error, undefined);
  assert.equal(result.data.title, 'milestone');
  assert.equal(result.data.description, 'Completed the beta milestone.');

  const defaultType = buildActivityCreate({ content: 'Deployment finished.' });
  assert.equal(defaultType.data.title, 'UPDATE');
  assert.equal(defaultType.data.description, 'Deployment finished.');

  assert.equal(buildActivityCreate({ type: 'NOTE' }).error, 'content is required.');
  assert.equal(buildActivityCreate({ content: '   ' }).error, 'content is required.');
  assert.equal(buildActivityCreate({ type: 5, content: 'Text' }).error, 'type must be a string.');
});

test('shapeProjectDetail removes base64 fileUrl and adds downloadUrl', () => {
  const shaped = shapeProjectDetail({
    id: 'p1',
    documents: [{ id: 'd1', fileName: 'spec.pdf', fileUrl: 'data:application/pdf;base64,AAAA' }]
  });
  assert.equal('fileUrl' in shaped.documents[0], false);
  assert.equal(shaped.documents[0].downloadUrl, '/api/documents/d1/download');
  assert.equal(shaped.documents[0].fileName, 'spec.pdf');
  assert.equal(shapeProjectDetail(null), null);
});

// --- HTTP ROUTE TESTS ---

function createFakePrisma() {
  const state = {
    users: [
      { id: 'eng', fullName: 'Engineer', email: 'eng@example.com', role: 'ENGINEER', permissions: [], isActive: true },
      { id: 'cco', fullName: 'CCO', email: 'cco@example.com', role: 'FOUNDER_CCO', permissions: [], isActive: true },
      { id: 'cfo', fullName: 'CFO', email: 'cfo@example.com', role: 'FOUNDER_CFO', permissions: [], isActive: true },
      { id: 'client', fullName: 'Client', email: 'client@example.com', role: 'CLIENT', permissions: [], isActive: true }
    ],
    projects: [
      {
        id: 'p1',
        title: 'Next.js Portal',
        description: 'Client portal',
        status: 'PLANNING',
        progress: 10,
        repoUrl: null,
        deploymentUrl: null,
        deadline: null,
        lead: { id: 'l1', companyName: 'AKT Shipping Logistics', contactPerson: 'Ama Owusu', email: 'ama@example.com' },
        team: [{ id: 'eng', fullName: 'Engineer', role: 'ENGINEER', profileImage: null }],
        activities: [{ id: 'a0', title: 'KICKOFF', description: 'Project started', timestamp: NOW, user: null }],
        milestones: [{ id: 'm0', title: 'Discovery', status: 'COMPLETED', dueDate: null }],
        documents: [{
          id: 'd1',
          fileName: 'spec.pdf',
          fileType: 'PDF',
          createdAt: NOW,
          uploadedBy: { id: 'client', fullName: 'Client' },
          fileUrl: 'data:application/pdf;base64,AAAA'
        }],
        invoices: [{ id: 'i1', invoiceNumber: 'INV-1', amount: 100, status: 'PENDING' }],
        messages: [{ id: 'msg1', content: 'Hello', sender: { id: 'eng', fullName: 'Engineer', role: 'ENGINEER' } }],
        meetings: [{ id: 'meet1', purpose: 'Kickoff', status: 'APPROVED', requestedBy: { id: 'client', fullName: 'Client', role: 'CLIENT' } }]
      }
    ],
    milestones: [],
    activities: [],
    auditLogs: []
  };

  return {
    state,
    user: { findUnique: async ({ where }) => state.users.find(user => user.id === where.id) || null },
    project: {
      findUnique: async ({ where }) => {
        const project = state.projects.find(item => item.id === where.id);
        return project ? { ...project } : null;
      },
      update: async ({ where, data }) => {
        const project = state.projects.find(item => item.id === where.id);
        if (!project) throw new Error('Project not found');
        Object.assign(project, data, { updatedAt: new Date() });
        return { ...project };
      }
    },
    milestone: {
      findUnique: async ({ where }) => {
        const row = state.milestones.find(item => item.id === where.id);
        return row ? { ...row } : null;
      },
      create: async ({ data }) => {
        const row = { id: `m${state.milestones.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        state.milestones.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const row = state.milestones.find(item => item.id === where.id);
        if (!row) throw new Error('Milestone not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
      delete: async ({ where }) => {
        const index = state.milestones.findIndex(item => item.id === where.id);
        if (index === -1) throw new Error('Milestone not found');
        const [row] = state.milestones.splice(index, 1);
        return row;
      }
    },
    activity: {
      create: async ({ data }) => {
        const row = { id: `a${state.activities.length + 1}`, timestamp: new Date(), ...data };
        state.activities.push(row);
        return { ...row, user: { id: 'eng', fullName: 'Engineer', role: 'ENGINEER' } };
      }
    },
    auditLog: { create: async ({ data }) => { state.auditLogs.push(data); return data; } }
  };
}

async function startServer(options = {}) {
  const prisma = createFakePrisma();
  const auth = createAuth(prisma, SECRET);
  const handlers = createProjectAdminHandlers({
    prisma,
    writeAudit: options.writeAudit === undefined ? writeAudit : options.writeAudit,
    now: () => NOW
  });
  const app = express();
  app.use(express.json());

  app.get('/api/projects/:id', auth.requireAnyPermission(['manage_projects', 'manage_client_communication']), handlers.getProject);
  app.patch('/api/projects/:id', auth.requirePermission('manage_projects'), handlers.updateProject);
  app.post('/api/projects/:id/milestones', auth.requirePermission('manage_projects'), handlers.createMilestone);
  app.patch('/api/milestones/:id', auth.requirePermission('manage_projects'), handlers.updateMilestone);
  app.delete('/api/milestones/:id', auth.requirePermission('manage_projects'), handlers.deleteMilestone);
  app.post('/api/projects/:id/activities', auth.requirePermission('manage_projects'), handlers.createActivity);

  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const request = async (method, route, { user, body } = {}) => {
    const headers = {};
    if (user) headers.authorization = `Bearer ${jwt.sign({ userId: user }, SECRET, { expiresIn: '12h' })}`;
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

test('GET /api/projects/:id returns the full project without base64 fileUrl', async (t) => {
  const { request, close } = await startServer();
  t.after(close);

  assert.equal((await request('GET', '/api/projects/p1')).status, 401);
  for (const user of ['cfo', 'client']) {
    assert.equal((await request('GET', '/api/projects/p1', { user })).status, 403);
  }

  const allowed = await request('GET', '/api/projects/p1', { user: 'eng' });
  assert.equal(allowed.status, 200);
  const project = allowed.body.project;
  assert.equal(project.id, 'p1');
  assert.equal(project.lead.companyName, 'AKT Shipping Logistics');
  assert.equal(project.team.length, 1);
  assert.equal(project.activities.length, 1);
  assert.equal(project.milestones.length, 1);
  assert.equal(project.documents.length, 1);
  assert.equal(project.invoices.length, 1);
  assert.equal(project.messages.length, 1);
  assert.equal(project.meetings.length, 1);
  assert.equal('fileUrl' in project.documents[0], false);
  assert.equal(project.documents[0].downloadUrl, '/api/documents/d1/download');
  assert.equal(JSON.stringify(project).includes('data:application/pdf;base64'), false);

  // manage_client_communication without manage_projects can also read.
  assert.equal((await request('GET', '/api/projects/p1', { user: 'cco' })).status, 200);
  assert.equal((await request('GET', '/api/projects/missing', { user: 'eng' })).status, 404);
});

test('PATCH /api/projects/:id edits all fields, validates and keeps old calls working', async (t) => {
  const { prisma, request, close } = await startServer();
  t.after(close);

  assert.equal((await request('PATCH', '/api/projects/p1', { body: { title: 'X' } })).status, 401);
  for (const user of ['cfo', 'client']) {
    assert.equal((await request('PATCH', '/api/projects/p1', { user, body: { title: 'X' } })).status, 403);
  }

  // Old payload shape still works.
  const oldCall = await request('PATCH', '/api/projects/p1', { user: 'eng', body: { status: 'TESTING', progress: 50 } });
  assert.equal(oldCall.status, 200);
  assert.equal(oldCall.body.project.status, 'TESTING');
  assert.equal(oldCall.body.project.progress, 50);

  const updated = await request('PATCH', '/api/projects/p1', {
    user: 'eng',
    body: {
      title: 'Updated Portal',
      description: 'New scope',
      deadline: '2027-06-30',
      progress: 75,
      status: 'DEPLOYED',
      repoUrl: 'https://github.com/Napster8211/portal',
      deploymentUrl: 'https://portal.example.com'
    }
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.project.title, 'Updated Portal');
  assert.equal(updated.body.project.description, 'New scope');
  assert.equal(updated.body.project.progress, 75);
  assert.equal(updated.body.project.status, 'DEPLOYED');
  assert.equal(updated.body.project.repoUrl, 'https://github.com/Napster8211/portal');

  for (const body of [
    {},
    { title: '  ' },
    { progress: 150 },
    { progress: -5 },
    { progress: 1.5 },
    { status: 'LOST' },
    { deadline: 'not-a-date' },
    { repoUrl: 'ftp://example.com/repo' }
  ]) {
    const bad = await request('PATCH', '/api/projects/p1', { user: 'eng', body });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.ok(bad.body.error);
  }

  assert.equal((await request('PATCH', '/api/projects/missing', { user: 'eng', body: { progress: 10 } })).status, 404);
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'PROJECT_UPDATED' && log.metadata.projectId === 'p1'));
});

test('milestone routes create, update and delete with validation, permissions and audit', async (t) => {
  const { prisma, request, close } = await startServer();
  t.after(close);

  const body = { title: 'Beta release', dueDate: '2027-02-15', status: 'IN_PROGRESS' };
  assert.equal((await request('POST', '/api/projects/p1/milestones', { body })).status, 401);
  for (const user of ['cfo', 'client']) {
    assert.equal((await request('POST', '/api/projects/p1/milestones', { user, body })).status, 403);
  }
  assert.equal((await request('POST', '/api/projects/missing/milestones', { user: 'eng', body })).status, 404);
  assert.equal((await request('POST', '/api/projects/p1/milestones', { user: 'eng', body: { title: 'X', status: 'DONE' } })).status, 400);
  assert.equal((await request('POST', '/api/projects/p1/milestones', { user: 'eng', body: { title: 'X', dueDate: 'bad' } })).status, 400);
  assert.equal((await request('POST', '/api/projects/p1/milestones', { user: 'eng', body: { status: 'PENDING' } })).status, 400);

  const created = await request('POST', '/api/projects/p1/milestones', { user: 'eng', body });
  assert.equal(created.status, 200);
  const milestone = created.body.milestone;
  assert.equal(milestone.title, 'Beta release');
  assert.equal(milestone.dueDate, '2027-02-15T00:00:00.000Z');
  assert.equal(milestone.status, 'IN_PROGRESS');
  assert.equal(milestone.projectId, 'p1');
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'MILESTONE_CREATED' && log.metadata.milestoneId === milestone.id));

  // PATCH: title and due date, then status -> COMPLETED sets completedAt.
  const renamed = await request('PATCH', `/api/milestones/${milestone.id}`, {
    user: 'eng',
    body: { title: 'GA release', dueDate: '2027-03-01' }
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.milestone.title, 'GA release');

  const completed = await request('PATCH', `/api/milestones/${milestone.id}`, {
    user: 'eng',
    body: { status: 'COMPLETED' }
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.milestone.status, 'COMPLETED');
  assert.equal(completed.body.milestone.completedAt, NOW.toISOString());

  // Reopen clears completedAt.
  const reopened = await request('PATCH', `/api/milestones/${milestone.id}`, {
    user: 'eng',
    body: { status: 'IN_PROGRESS' }
  });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.milestone.completedAt, null);

  assert.equal((await request('PATCH', `/api/milestones/${milestone.id}`, { user: 'eng', body: {} })).status, 400);
  assert.equal((await request('PATCH', `/api/milestones/${milestone.id}`, { user: 'eng', body: { status: 'DONE' } })).status, 400);
  assert.equal((await request('PATCH', '/api/milestones/missing', { user: 'eng', body: { title: 'X' } })).status, 404);
  assert.equal((await request('PATCH', `/api/milestones/${milestone.id}`, { user: 'client', body: { title: 'X' } })).status, 403);

  const deleted = await request('DELETE', `/api/milestones/${milestone.id}`, { user: 'eng' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.success, true);
  assert.equal((await request('DELETE', `/api/milestones/${milestone.id}`, { user: 'eng' })).status, 404);
  assert.equal((await request('DELETE', '/api/milestones/missing', { user: 'client' })).status, 403);

  for (const action of ['MILESTONE_CREATED', 'MILESTONE_UPDATED', 'MILESTONE_DELETED']) {
    assert.ok(prisma.state.auditLogs.some(log => log.action === action), `missing audit action ${action}`);
  }
});

test('POST /api/projects/:id/activities adds an activity entry', async (t) => {
  const { prisma, request, close } = await startServer();
  t.after(close);

  assert.equal((await request('POST', '/api/projects/p1/activities', { body: { type: 'NOTE', content: 'Hi' } })).status, 401);
  for (const user of ['cfo', 'client']) {
    assert.equal((await request('POST', '/api/projects/p1/activities', { user, body: { type: 'NOTE', content: 'Hi' } })).status, 403);
  }

  assert.equal((await request('POST', '/api/projects/p1/activities', { user: 'eng', body: { type: 'NOTE' } })).status, 400);
  assert.equal((await request('POST', '/api/projects/missing/activities', { user: 'eng', body: { type: 'NOTE', content: 'Hi' } })).status, 404);

  const created = await request('POST', '/api/projects/p1/activities', {
    user: 'eng',
    body: { type: 'MILESTONE', content: ' Beta milestone completed. ' }
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.activity.title, 'MILESTONE');
  assert.equal(created.body.activity.description, 'Beta milestone completed.');
  assert.equal(created.body.activity.projectId, 'p1');
  assert.equal(prisma.state.activities.length, 1);
  assert.ok(prisma.state.auditLogs.some(log => log.action === 'PROJECT_ACTIVITY_ADDED'));
});

test('server.js wires the new project admin routes with the right permission guards', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const routes = [
    "app.get('/api/projects/:id', requireAnyPermission(['manage_projects', 'manage_client_communication']), projectAdmin.getProject)",
    "app.patch('/api/projects/:id', requirePermission('manage_projects'), projectAdmin.updateProject)",
    "app.post('/api/projects/:id/milestones', requirePermission('manage_projects'), projectAdmin.createMilestone)",
    "app.patch('/api/milestones/:id', requirePermission('manage_projects'), projectAdmin.updateMilestone)",
    "app.delete('/api/milestones/:id', requirePermission('manage_projects'), projectAdmin.deleteMilestone)",
    "app.post('/api/projects/:id/activities', requirePermission('manage_projects'), projectAdmin.createActivity)"
  ];
  for (const route of routes) {
    assert.ok(server.includes(route), `missing route: ${route}`);
  }
});

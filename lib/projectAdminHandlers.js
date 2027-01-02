// Route handlers for the project admin API. Dependencies are passed in so
// tests can run the real handlers with fake data.
const {
  buildProjectUpdate,
  buildMilestoneCreate,
  buildMilestoneUpdate,
  buildActivityCreate,
  shapeProjectDetail
} = require('./projectAdmin');

// Documents never select fileUrl: it can hold base64 data.
const PROJECT_DETAIL_INCLUDE = Object.freeze({
  lead: { select: { id: true, companyName: true, contactPerson: true, email: true, phone: true, status: true } },
  team: { select: { id: true, fullName: true, role: true, profileImage: true } },
  activities: {
    orderBy: { timestamp: 'desc' },
    include: { user: { select: { id: true, fullName: true, role: true } } }
  },
  milestones: { orderBy: { dueDate: 'asc' } },
  documents: {
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      fileName: true,
      fileType: true,
      createdAt: true,
      uploadedBy: { select: { id: true, fullName: true } }
    }
  },
  invoices: { orderBy: { issueDate: 'desc' } },
  messages: {
    orderBy: { createdAt: 'asc' },
    include: { sender: { select: { id: true, fullName: true, role: true } } }
  },
  meetings: {
    orderBy: { scheduledFor: 'asc' },
    include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
  }
});

function createProjectAdminHandlers({ prisma, writeAudit, now = () => new Date() }) {
  const audit = (action, userId, metadata) => (
    writeAudit ? writeAudit(prisma, { action, userId, metadata }) : Promise.resolve(false)
  );

  const getProject = async (req, res) => {
    try {
      const project = await prisma.project.findUnique({
        where: { id: req.params.id },
        include: PROJECT_DETAIL_INCLUDE
      });
      if (!project) return res.status(404).json({ error: 'Project not found.' });
      res.json({ success: true, project: shapeProjectDetail(project) });
    } catch (err) {
      console.error('[BACKEND] ❌ Project Detail Error:', err.message);
      res.status(500).json({ error: 'Failed to load project details.' });
    }
  };

  const updateProject = async (req, res) => {
    try {
      const parsed = buildProjectUpdate(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      const existing = await prisma.project.findUnique({
        where: { id: req.params.id },
        select: { id: true }
      });
      if (!existing) return res.status(404).json({ error: 'Project not found.' });

      const project = await prisma.project.update({
        where: { id: existing.id },
        data: parsed.data
      });
      await audit('PROJECT_UPDATED', req.user ? req.user.id : null, {
        projectId: project.id,
        fields: Object.keys(parsed.data)
      });
      res.json({ success: true, project });
    } catch (err) {
      console.error('[BACKEND] ❌ Project Update Error:', err.message);
      res.status(500).json({ error: 'Failed to update project data.' });
    }
  };

  const createMilestone = async (req, res) => {
    try {
      const parsed = buildMilestoneCreate(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      const project = await prisma.project.findUnique({
        where: { id: req.params.id },
        select: { id: true }
      });
      if (!project) return res.status(404).json({ error: 'Project not found.' });

      const data = { ...parsed.data, projectId: project.id };
      if (data.status === 'COMPLETED') data.completedAt = now();

      const milestone = await prisma.milestone.create({ data });
      await audit('MILESTONE_CREATED', req.user ? req.user.id : null, {
        milestoneId: milestone.id,
        projectId: project.id,
        title: milestone.title,
        status: milestone.status
      });
      res.json({ success: true, milestone });
    } catch (err) {
      console.error('[BACKEND] ❌ Milestone Create Error:', err.message);
      res.status(500).json({ error: 'Failed to create milestone.' });
    }
  };

  const updateMilestone = async (req, res) => {
    try {
      const parsed = buildMilestoneUpdate(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      const existing = await prisma.milestone.findUnique({
        where: { id: req.params.id },
        select: { id: true, projectId: true, status: true, title: true }
      });
      if (!existing) return res.status(404).json({ error: 'Milestone not found.' });

      const data = { ...parsed.data };
      if (data.status !== undefined) {
        if (data.status === 'COMPLETED' && existing.status !== 'COMPLETED') {
          data.completedAt = now();
        } else if (data.status !== 'COMPLETED') {
          data.completedAt = null;
        }
      }

      const milestone = await prisma.milestone.update({
        where: { id: existing.id },
        data
      });
      await audit('MILESTONE_UPDATED', req.user ? req.user.id : null, {
        milestoneId: milestone.id,
        projectId: milestone.projectId,
        from: existing.status,
        to: milestone.status,
        fields: Object.keys(parsed.data)
      });
      res.json({ success: true, milestone });
    } catch (err) {
      console.error('[BACKEND] ❌ Milestone Update Error:', err.message);
      res.status(500).json({ error: 'Failed to update milestone.' });
    }
  };

  const deleteMilestone = async (req, res) => {
    try {
      const existing = await prisma.milestone.findUnique({
        where: { id: req.params.id },
        select: { id: true, projectId: true, title: true }
      });
      if (!existing) return res.status(404).json({ error: 'Milestone not found.' });

      await prisma.milestone.delete({ where: { id: existing.id } });
      await audit('MILESTONE_DELETED', req.user ? req.user.id : null, {
        milestoneId: existing.id,
        projectId: existing.projectId,
        title: existing.title
      });
      res.json({ success: true });
    } catch (err) {
      console.error('[BACKEND] ❌ Milestone Delete Error:', err.message);
      res.status(500).json({ error: 'Failed to delete milestone.' });
    }
  };

  const createActivity = async (req, res) => {
    try {
      const parsed = buildActivityCreate(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });

      const project = await prisma.project.findUnique({
        where: { id: req.params.id },
        select: { id: true }
      });
      if (!project) return res.status(404).json({ error: 'Project not found.' });

      const activity = await prisma.activity.create({
        data: {
          ...parsed.data,
          projectId: project.id,
          userId: req.user ? req.user.id : null
        },
        include: { user: { select: { id: true, fullName: true, role: true } } }
      });
      await audit('PROJECT_ACTIVITY_ADDED', req.user ? req.user.id : null, {
        activityId: activity.id,
        projectId: project.id,
        type: activity.title
      });
      res.json({ success: true, activity });
    } catch (err) {
      console.error('[BACKEND] ❌ Project Activity Error:', err.message);
      res.status(500).json({ error: 'Failed to add project activity.' });
    }
  };

  return {
    getProject,
    updateProject,
    createMilestone,
    updateMilestone,
    deleteMilestone,
    createActivity
  };
}

module.exports = { createProjectAdminHandlers, PROJECT_DETAIL_INCLUDE };

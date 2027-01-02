// Pure helpers for the project admin API: project updates, milestones and activities.

const PROJECT_STATUSES = Object.freeze(['PLANNING', 'DEVELOPMENT', 'TESTING', 'DEPLOYED', 'MAINTENANCE']);
const MILESTONE_STATUSES = Object.freeze(['PENDING', 'IN_PROGRESS', 'COMPLETED']);
const DEFAULT_ACTIVITY_TYPE = 'UPDATE';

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

function parseProjectStatus(value) {
  const status = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!PROJECT_STATUSES.includes(status)) {
    return { error: `Status must be one of: ${PROJECT_STATUSES.join(', ')}.` };
  }
  return { status };
}

function parseMilestoneStatus(value) {
  const status = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!MILESTONE_STATUSES.includes(status)) {
    return { error: `Status must be one of: ${MILESTONE_STATUSES.join(', ')}.` };
  }
  return { status };
}

function parseProgress(value) {
  if (value === undefined) return { provided: false };
  if (value === null || typeof value === 'boolean') return { provided: true, valid: false };

  let number = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { provided: true, valid: false };
    number = Number(text);
  }

  if (typeof number !== 'number' || !Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > 100) {
    return { provided: true, valid: false };
  }
  return { provided: true, valid: true, value: number };
}

// Returns undefined to skip the field, null to clear it, or a trimmed URL.
// Returns { invalid: true } for anything that is not an http(s) URL.
function parseOptionalUrl(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return { invalid: true };

  const text = value.trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) return { invalid: true };
  return text.slice(0, 2000);
}

function parseRequiredText(value, name, maxLength) {
  if (typeof value !== 'string') return { error: `${name} must be a non-empty string.` };
  const text = value.trim();
  if (!text) return { error: `${name} must be a non-empty string.` };
  return { value: text.slice(0, maxLength) };
}

// Validates a project update body. Only provided fields are written, so the
// old partial calls ({ status }, { progress }, { repoUrl }) still work.
function buildProjectUpdate(body = {}) {
  const data = {};

  if (body.title !== undefined) {
    const title = parseRequiredText(body.title, 'title', 200);
    if (title.error) return { error: title.error };
    data.title = title.value;
  }

  if (body.description !== undefined) {
    const description = parseRequiredText(body.description, 'description', 4000);
    if (description.error) return { error: description.error };
    data.description = description.value;
  }

  if (body.deadline !== undefined) {
    const deadline = parseDate(body.deadline);
    if (!deadline.valid) return { error: 'deadline must be a valid date.' };
    data.deadline = deadline.value;
  }

  if (body.progress !== undefined) {
    const progress = parseProgress(body.progress);
    if (!progress.valid) return { error: 'progress must be an integer between 0 and 100.' };
    data.progress = progress.value;
  }

  if (body.status !== undefined) {
    const status = parseProjectStatus(body.status);
    if (status.error) return { error: status.error };
    data.status = status.status;
  }

  for (const field of ['repoUrl', 'deploymentUrl']) {
    if (body[field] === undefined) continue;
    const url = parseOptionalUrl(body[field]);
    if (url && url.invalid) return { error: `${field} must be a valid http(s) URL.` };
    data[field] = url;
  }

  if (Object.keys(data).length === 0) {
    return { error: 'At least one project field is required.' };
  }
  return { data };
}

function buildMilestoneCreate(body = {}) {
  const title = parseRequiredText(body.title, 'title', 200);
  if (title.error) return { error: title.error };

  const dueDate = parseDate(body.dueDate);
  if (dueDate.provided && !dueDate.valid) return { error: 'dueDate must be a valid date.' };

  let status = 'PENDING';
  if (body.status !== undefined && body.status !== null && body.status !== '') {
    const parsed = parseMilestoneStatus(body.status);
    if (parsed.error) return { error: parsed.error };
    status = parsed.status;
  }

  return {
    data: {
      title: title.value,
      dueDate: dueDate.value ?? null,
      status
    }
  };
}

function buildMilestoneUpdate(body = {}) {
  const data = {};

  if (body.title !== undefined) {
    const title = parseRequiredText(body.title, 'title', 200);
    if (title.error) return { error: title.error };
    data.title = title.value;
  }

  if (body.dueDate !== undefined) {
    const dueDate = parseDate(body.dueDate);
    if (!dueDate.valid) return { error: 'dueDate must be a valid date.' };
    data.dueDate = dueDate.value;
  }

  if (body.status !== undefined) {
    const status = parseMilestoneStatus(body.status);
    if (status.error) return { error: status.error };
    data.status = status.status;
  }

  if (Object.keys(data).length === 0) {
    return { error: 'At least one milestone field is required.' };
  }
  return { data };
}

// Maps { type, content } onto the Activity model (title + description).
function buildActivityCreate(body = {}) {
  if (body.type !== undefined && typeof body.type !== 'string') {
    return { error: 'type must be a string.' };
  }
  const rawType = typeof body.type === 'string' ? body.type.trim() : '';
  const title = (rawType || DEFAULT_ACTIVITY_TYPE).slice(0, 50);

  if (typeof body.content !== 'string' || !body.content.trim()) {
    return { error: 'content is required.' };
  }
  const description = body.content.trim().slice(0, 4000);

  return { data: { title, description } };
}

// Removes any stored base64 fileUrl from documents and adds a download link.
function shapeProjectDetail(project) {
  if (!project || !Array.isArray(project.documents)) return project;
  return {
    ...project,
    documents: project.documents.map(doc => {
      const { fileUrl, ...rest } = doc;
      return { ...rest, downloadUrl: `/api/documents/${doc.id}/download` };
    })
  };
}

module.exports = {
  PROJECT_STATUSES,
  MILESTONE_STATUSES,
  DEFAULT_ACTIVITY_TYPE,
  parseDate,
  parseProgress,
  parseOptionalUrl,
  buildProjectUpdate,
  buildMilestoneCreate,
  buildMilestoneUpdate,
  buildActivityCreate,
  shapeProjectDetail
};

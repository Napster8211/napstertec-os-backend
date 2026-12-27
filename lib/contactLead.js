const EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

function normalizeContactPayload(body = {}) {
  const get = key => String(body[key] || '').trim().slice(0, 4000);
  return {
    name: get('name'),
    company: get('company'),
    email: get('email'),
    phone: get('phone'),
    projectType: get('projectType') || 'Other / Consultation',
    preferredContact: get('preferredContact') || 'Email',
    budgetRange: get('budgetRange') || 'Not sure yet',
    timeline: get('timeline') || 'Exploring options',
    message: get('message')
  };
}

function validateContactPayload(payload) {
  if (!payload.name || !EMAIL_PATTERN.test(payload.email) || !payload.message) {
    return 'Name, a valid email and a message are required.';
  }
  return null;
}

module.exports = { normalizeContactPayload, validateContactPayload };

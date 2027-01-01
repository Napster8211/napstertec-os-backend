// Contact form rate limit. Three messages per hour for one email address or
// one IP address. The counters live in the PostgreSQL security store.
const { normalizeEmail, normalizeIp } = require('./loginThrottle');

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 3;

function contactKeys(email, ip) {
  const keys = [];
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) keys.push(`email:${normalizedEmail}`);
  const normalizedIp = normalizeIp(ip);
  if (normalizedIp) keys.push(`ip:${normalizedIp}`);
  return keys;
}

function createContactThrottle({ store, now = () => new Date() }) {
  const currentTime = () => new Date(now()).getTime();

  // Checks both keys, then records one message for both. Returns { limited }.
  async function check(email, ip) {
    const timestamp = currentTime();
    const keys = contactKeys(email, ip);
    if (!keys.length) return { limited: false };

    const counts = [];
    for (const key of keys) {
      const row = await store.get(key);
      let count = 0;
      let started = timestamp;
      if (row) {
        const windowStart = row.windowStartedAt ? new Date(row.windowStartedAt).getTime() : timestamp;
        if (timestamp - windowStart < WINDOW_MS) {
          count = row.failedCount || 0;
          started = windowStart;
        }
      }
      if (count >= MAX_PER_WINDOW) return { limited: true };
      counts.push({ key, count, started });
    }

    for (const item of counts) {
      await store.set(item.key, {
        failedCount: item.count + 1,
        windowStartedAt: new Date(item.started),
        blockedUntil: null
      });
    }
    return { limited: false };
  }

  return { check };
}

module.exports = {
  WINDOW_MS,
  MAX_PER_WINDOW,
  contactKeys,
  createContactThrottle
};

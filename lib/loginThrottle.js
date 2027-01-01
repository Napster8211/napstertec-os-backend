// Login attempt limit (audit finding L3).
// Five wrong passwords for one email address or one IP address trigger a
// 15 minute wait. The store keeps the counters in PostgreSQL.
const MAX_FAILED_ATTEMPTS = 5;
const BLOCK_MINUTES = 15;
const FAIL_WINDOW_MS = BLOCK_MINUTES * 60 * 1000;
const BLOCK_MS = BLOCK_MINUTES * 60 * 1000;

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function normalizeIp(ip) {
  return typeof ip === 'string' ? ip.trim() : '';
}

function throttleKeys(email, ip) {
  const keys = [];
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) keys.push(`email:${normalizedEmail}`);
  const normalizedIp = normalizeIp(ip);
  if (normalizedIp) keys.push(`ip:${normalizedIp}`);
  return keys;
}

function remainingMinutes(remainingMs) {
  return Math.max(1, Math.ceil(remainingMs / 60000));
}

// The message is the same for known and unknown emails, so it never says
// whether an email address exists.
function blockMessage(remainingMs) {
  const minutes = remainingMinutes(remainingMs);
  return `Too many login attempts. Wait about ${BLOCK_MINUTES} minutes before trying again. Time left: ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

function createLoginThrottle({ store, now = () => new Date() }) {
  const currentTime = () => new Date(now()).getTime();
  const freshState = timestamp => ({
    failedCount: 0,
    windowStartedAt: new Date(timestamp),
    blockedUntil: null
  });

  async function loadState(key, timestamp) {
    const row = await store.get(key);
    if (!row) return freshState(timestamp);

    const blockedUntil = row.blockedUntil ? new Date(row.blockedUntil).getTime() : null;
    if (blockedUntil !== null && blockedUntil <= timestamp) return freshState(timestamp);

    const windowStartedAt = row.windowStartedAt ? new Date(row.windowStartedAt).getTime() : timestamp;
    if (timestamp - windowStartedAt >= FAIL_WINDOW_MS) return freshState(timestamp);

    return {
      failedCount: row.failedCount || 0,
      windowStartedAt: new Date(windowStartedAt),
      blockedUntil: row.blockedUntil ? new Date(row.blockedUntil) : null
    };
  }

  // Returns the longest active block for the email or the IP, or null.
  async function getBlock(email, ip) {
    const keys = throttleKeys(email, ip);
    if (!keys.length) return null;

    const timestamp = currentTime();
    let until = 0;
    for (const key of keys) {
      const row = await store.get(key);
      if (!row || !row.blockedUntil) continue;
      const blockedUntil = new Date(row.blockedUntil).getTime();
      if (blockedUntil > timestamp && blockedUntil > until) until = blockedUntil;
    }
    if (!until) return null;

    const remainingMs = until - timestamp;
    return {
      remainingMs,
      remainingMinutes: remainingMinutes(remainingMs),
      blockedUntil: new Date(until),
      message: blockMessage(remainingMs)
    };
  }

  // Counts one wrong password for the email and the IP.
  async function recordFailure(email, ip) {
    const keys = throttleKeys(email, ip);
    const timestamp = currentTime();
    const newlyBlocked = [];

    for (const key of keys) {
      const state = await loadState(key, timestamp);
      const failedCount = state.failedCount + 1;
      const blockedUntil = failedCount >= MAX_FAILED_ATTEMPTS
        ? new Date(timestamp + BLOCK_MS)
        : null;
      await store.set(key, {
        failedCount,
        windowStartedAt: state.windowStartedAt,
        blockedUntil
      });
      if (blockedUntil) newlyBlocked.push({ key, blockedUntil });
    }

    return {
      blocked: newlyBlocked.length > 0,
      blockedUntil: newlyBlocked.length > 0 ? newlyBlocked[0].blockedUntil : null,
      keys: newlyBlocked.map(item => item.key)
    };
  }

  // A correct sign-in clears the count for that email address only.
  async function clearEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return;
    await store.clear(`email:${normalized}`);
  }

  return { getBlock, recordFailure, clearEmail };
}

module.exports = {
  MAX_FAILED_ATTEMPTS,
  BLOCK_MINUTES,
  FAIL_WINDOW_MS,
  BLOCK_MS,
  normalizeEmail,
  normalizeIp,
  throttleKeys,
  remainingMinutes,
  blockMessage,
  createLoginThrottle
};

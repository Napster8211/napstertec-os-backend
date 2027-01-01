// Sends one alert email to the founder when the login throttle blocks
// sign-in several times in a short window. The alert cooldown lives in the
// same store as the login throttle, so it cannot spam.
const ALERT_KEY = 'security-alert:login-blocked';
const ALERT_THRESHOLD = 3;
const ALERT_WINDOW_MS = 15 * 60 * 1000;
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_FOUNDER_EMAIL = process.env.FOUNDER_ALERT_EMAIL || 'hello@napstertec.com';

function createLoginAlert({
  store,
  mailer,
  founderEmail = DEFAULT_FOUNDER_EMAIL,
  threshold = ALERT_THRESHOLD,
  windowMs = ALERT_WINDOW_MS,
  cooldownMs = ALERT_COOLDOWN_MS,
  now = () => new Date()
}) {
  const currentTime = () => new Date(now()).getTime();

  // Records one LOGIN_BLOCKED event. Returns { sent } when an alert goes out.
  // Never throws: the login route must not fail because of an alert.
  async function recordBlock({ email = '', ip = '' } = {}) {
    try {
      if (!mailer || typeof mailer.isConfigured !== 'function' || !mailer.isConfigured()) {
        return { sent: false };
      }
      if (typeof mailer.sendEmail !== 'function' || !founderEmail) return { sent: false };

      const timestamp = currentTime();
      const row = await store.get(ALERT_KEY);
      const cooldownUntil = row && row.blockedUntil ? new Date(row.blockedUntil).getTime() : null;
      if (cooldownUntil !== null && cooldownUntil > timestamp) return { sent: false };

      const windowStart = row && row.windowStartedAt ? new Date(row.windowStartedAt).getTime() : timestamp;
      const inWindow = row && (timestamp - windowStart < windowMs);
      const count = (inWindow ? (row.failedCount || 0) : 0) + 1;

      if (count < threshold) {
        await store.set(ALERT_KEY, {
          failedCount: count,
          windowStartedAt: new Date(inWindow ? windowStart : timestamp),
          blockedUntil: null
        });
        return { sent: false };
      }

      await store.set(ALERT_KEY, {
        failedCount: 0,
        windowStartedAt: new Date(timestamp),
        blockedUntil: new Date(timestamp + cooldownMs)
      });

      try {
        await mailer.sendEmail({
          to: founderEmail,
          subject: 'NapsterTec security alert: repeated blocked sign-in attempts',
          text: `The login throttle wrote LOGIN_BLOCKED ${count} times in a short window.\n\n`
            + `Last email: ${email || 'unknown'}\nLast IP: ${ip || 'unknown'}\n\n`
            + 'Check the audit log for details.'
        });
        return { sent: true };
      } catch (err) {
        console.error('[BACKEND] Login alert email failed:', err && err.message ? err.message : err);
        return { sent: false };
      }
    } catch (err) {
      console.error('[BACKEND] Login alert failed:', err && err.message ? err.message : err);
      return { sent: false };
    }
  }

  return { recordBlock };
}

module.exports = {
  ALERT_KEY,
  ALERT_THRESHOLD,
  ALERT_WINDOW_MS,
  ALERT_COOLDOWN_MS,
  DEFAULT_FOUNDER_EMAIL,
  createLoginAlert
};

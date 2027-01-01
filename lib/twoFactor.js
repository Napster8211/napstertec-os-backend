// Second step at sign-in for founder accounts (audit finding M3).
// A 6 digit code is sent to the account email. It expires in 10 minutes,
// can be tried 5 times and works only once.
const crypto = require('node:crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashCode(challengeId, code) {
  return crypto.createHash('sha256').update(`${challengeId}:${code}`).digest('hex');
}

function isSixDigitCode(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim());
}

function createTwoFactorService({
  store,
  mailer,
  enabled = false,
  now = () => new Date(),
  codeTtlMs = CODE_TTL_MS,
  maxAttempts = MAX_CODE_ATTEMPTS
}) {
  const currentTime = () => new Date(now()).getTime();
  const isActive = () => Boolean(enabled) &&
    Boolean(mailer && typeof mailer.isConfigured === 'function' && mailer.isConfigured());

  // Creates a code, stores its hash and sends the email.
  // Returns { challengeId, expiresAt } or { error }.
  async function startChallenge(user) {
    const id = crypto.randomUUID();
    const code = generateCode();
    const expiresAt = new Date(currentTime() + codeTtlMs);
    await store.create({
      id,
      userId: user.id,
      email: user.email,
      codeHash: hashCode(id, code),
      expiresAt,
      attempts: 0,
      usedAt: null
    });

    try {
      await mailer.sendCode({
        to: user.email,
        code,
        expiresInMinutes: Math.max(1, Math.round(codeTtlMs / 60000))
      });
    } catch (err) {
      // Make the unsent code unusable.
      await store.update(id, { usedAt: new Date(currentTime()) });
      console.error('[BACKEND] Founder sign-in code email failed:', err && err.message ? err.message : err);
      return { error: 'Could not send the verification email. Try again later.' };
    }

    return { challengeId: id, expiresAt };
  }

  async function verifyChallenge(challengeId, code) {
    if (typeof challengeId !== 'string' || !challengeId) {
      return { ok: false, error: 'Invalid or expired verification code.' };
    }
    if (!isSixDigitCode(code)) {
      return { ok: false, error: 'Enter the 6 digit code from your email.' };
    }

    const challenge = await store.findById(challengeId);
    if (!challenge) return { ok: false, error: 'Invalid or expired verification code.' };

    const timestamp = currentTime();
    if (new Date(challenge.expiresAt).getTime() <= timestamp) {
      return { ok: false, error: 'This code has expired. Sign in again.' };
    }
    if (challenge.attempts >= maxAttempts) {
      return { ok: false, error: 'Too many wrong codes. Sign in again.' };
    }
    if (challenge.usedAt) return { ok: false, error: 'This code has already been used. Sign in again.' };

    const expected = hashCode(challenge.id, code.trim());
    const matches = expected.length === challenge.codeHash.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(challenge.codeHash));

    if (!matches) {
      const attempts = challenge.attempts + 1;
      await store.update(challenge.id, { attempts });
      return {
        ok: false,
        error: attempts >= maxAttempts
          ? 'Too many wrong codes. Sign in again.'
          : 'Invalid or expired verification code.'
      };
    }

    // Single use: mark the code as used before returning success.
    await store.update(challenge.id, { usedAt: new Date(timestamp) });
    return { ok: true, userId: challenge.userId };
  }

  return { isActive, startChallenge, verifyChallenge };
}

module.exports = {
  CODE_TTL_MS,
  MAX_CODE_ATTEMPTS,
  generateCode,
  hashCode,
  isSixDigitCode,
  createTwoFactorService
};

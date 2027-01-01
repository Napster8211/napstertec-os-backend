// Sign-in routes with the login attempt limit and the founder second step.
// Dependencies are passed in so tests can run the real routes with fake data.
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { isFounderRole } = require('./founderSecurity');
const { BLOCK_MINUTES, remainingMinutes } = require('./loginThrottle');

const DEFAULT_TOKEN_LIFE = '8h';

function resolveTokenLife(env = process.env) {
  const value = env && typeof env.JWT_EXPIRES_IN === 'string' ? env.JWT_EXPIRES_IN.trim() : '';
  return value || DEFAULT_TOKEN_LIFE;
}

function clientIp(req) {
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || '';
  return String(raw).replace(/^::ffff:/, '');
}

function createAuthRouter({
  prisma,
  jwtSecret,
  throttle,
  twoFactor,
  loginAlert,
  writeAudit,
  tokenLife = resolveTokenLife(process.env),
  now = () => new Date()
}) {
  const router = express.Router();
  const audit = entry => (writeAudit ? writeAudit(prisma, entry) : Promise.resolve(false));

  const issueToken = user => jwt.sign(
    { userId: user.id, role: user.role },
    jwtSecret,
    { expiresIn: tokenLife }
  );

  const reportBlock = async (email, ip) => {
    if (!loginAlert || typeof loginAlert.recordBlock !== 'function') return;
    try {
      await loginAlert.recordBlock({ email, ip });
    } catch (err) {
      console.error('[BACKEND] Login alert error:', err && err.message ? err.message : err);
    }
  };

  router.post('/login', async (req, res) => {
    try {
      const body = req.body || {};
      const lookupEmail = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const ip = clientIp(req);
      const time = new Date(now()).toISOString();

      // The block applies before the password check and gives the same message
      // for known and unknown emails.
      const block = await throttle.getBlock(lookupEmail, ip);
      if (block) {
        await audit({
          action: 'LOGIN_BLOCKED',
          userId: null,
          metadata: {
            email: lookupEmail,
            ip,
            time,
            blockedUntil: block.blockedUntil.toISOString(),
            remainingMinutes: remainingMinutes(block.remainingMs)
          }
        });
        await reportBlock(lookupEmail, ip);
        return res.status(429).json({ error: block.message });
      }

      const user = lookupEmail ? await prisma.user.findUnique({ where: { email: lookupEmail } }) : null;
      const passwordOk = user ? await bcrypt.compare(password, user.passwordHash) : false;

      if (!user || !passwordOk) {
        const failure = await throttle.recordFailure(lookupEmail, ip);
        await audit({
          action: 'LOGIN_FAILED',
          userId: user ? user.id : null,
          metadata: {
            email: lookupEmail,
            ip,
            time,
            reason: user ? 'WRONG_PASSWORD' : 'UNKNOWN_EMAIL'
          }
        });
        if (failure.blocked) {
          await audit({
            action: 'LOGIN_BLOCKED',
            userId: user ? user.id : null,
            metadata: {
              email: lookupEmail,
              ip,
              time,
              blockedUntil: failure.blockedUntil.toISOString(),
              waitMinutes: BLOCK_MINUTES
            }
          });
          await reportBlock(lookupEmail, ip);
        }
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      if (!user.isActive) {
        await audit({
          action: 'LOGIN_FAILED',
          userId: user.id,
          metadata: { email: user.email, ip, time, reason: 'ACCOUNT_INACTIVE' }
        });
        return res.status(403).json({ error: 'Account suspended. Contact system administrator.' });
      }

      // Founder accounts need the 6 digit email code when the email step is on.
      if (isFounderRole(user.role) && twoFactor && twoFactor.isActive()) {
        const challenge = await twoFactor.startChallenge(user);
        if (challenge.error) {
          await audit({
            action: 'LOGIN_2FA_SEND_FAILED',
            userId: user.id,
            metadata: { email: user.email, ip, time }
          });
          return res.status(503).json({ error: challenge.error });
        }
        await audit({
          action: 'LOGIN_2FA_CHALLENGE',
          userId: user.id,
          metadata: { email: user.email, ip, time, expiresAt: challenge.expiresAt.toISOString() }
        });
        return res.json({ success: true, requires2fa: true, challengeId: challenge.challengeId });
      }

      await throttle.clearEmail(user.email);
      const token = issueToken(user);
      await audit({
        action: 'LOGIN_SUCCESS',
        userId: user.id,
        metadata: { role: user.role }
      });
      return res.json({ success: true, token, role: user.role });
    } catch (err) {
      console.error('[BACKEND] Login Error:', err.message);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/login/verify', async (req, res) => {
    try {
      const body = req.body || {};
      if (!twoFactor || !twoFactor.isActive()) {
        return res.status(400).json({ error: 'Two-step sign-in is not enabled.' });
      }

      const checked = await twoFactor.verifyChallenge(body.challengeId, body.code);
      if (!checked.ok) return res.status(401).json({ error: checked.error });

      const user = await prisma.user.findUnique({ where: { id: checked.userId } });
      if (!user || !user.isActive) {
        return res.status(403).json({ error: 'Account suspended. Contact system administrator.' });
      }

      await throttle.clearEmail(user.email);
      const token = issueToken(user);
      await audit({
        action: 'LOGIN_SUCCESS',
        userId: user.id,
        metadata: { role: user.role, method: 'PASSWORD_2FA' }
      });
      return res.json({ success: true, token, role: user.role });
    } catch (err) {
      console.error('[BACKEND] Login Verify Error:', err.message);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

module.exports = { createAuthRouter, clientIp, DEFAULT_TOKEN_LIFE, resolveTokenLife };

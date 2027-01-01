// Sends a short email when a staff password is set or changed.
// Best effort only: callers do not await it and it never throws.
async function notifyPasswordSet({
  mailer,
  prisma,
  writeAudit,
  actorId = null,
  targetUser,
  mode = 'SET'
}) {
  const action = mode === 'PROVISION' ? 'TEAM_PASSWORD_SET' : 'TEAM_PASSWORD_CHANGED';
  try {
    if (writeAudit) {
      await writeAudit(prisma, {
        action,
        userId: actorId,
        metadata: { targetUserId: targetUser.id, email: targetUser.email }
      });
    }
  } catch (err) {
    console.error('[BACKEND] Password audit write failed:', err && err.message ? err.message : err);
  }

  try {
    if (!mailer || typeof mailer.isConfigured !== 'function' || !mailer.isConfigured()) return;
    if (typeof mailer.sendEmail !== 'function') return;

    await mailer.sendEmail({
      to: targetUser.email,
      subject: mode === 'PROVISION' ? 'Your NapsterTec staff password was set' : 'Your NapsterTec password was changed',
      text: `Hello ${targetUser.fullName || ''},\n\n`
        + 'Your NapsterTec staff password was set or changed by an administrator. '
        + 'If you did not expect this, contact the founder right away.'
    });
  } catch (err) {
    console.error('[BACKEND] Password notice email failed:', err && err.message ? err.message : err);
  }
}

module.exports = { notifyPasswordSet };

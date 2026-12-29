// Writes one audit row. Never throws: audit failures must not break the request.
async function writeAudit(prisma, { action, userId = null, metadata = null }) {
  try {
    if (!prisma || !prisma.auditLog) return false;
    const data = { action, userId: userId || null };
    if (metadata !== null && metadata !== undefined) data.metadata = metadata;
    await prisma.auditLog.create({ data });
    return true;
  } catch (err) {
    console.error('[BACKEND] Audit log write failed:', err && err.message ? err.message : err);
    return false;
  }
}

module.exports = { writeAudit };

// One authentication middleware for every protected route.
// It verifies the JWT, then loads the live user so deactivation and role
// changes take effect before the 12h token expires.
const jwt = require('jsonwebtoken');
const { hasPermission } = require('./roles');

function createAuth(prisma, jwtSecret) {
  const requireAuth = async (req, res, next) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Unauthorized access' });
    }

    let decoded;
    try {
      decoded = jwt.verify(header.slice(7), jwtSecret);
    } catch (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (!decoded || !decoded.userId) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, fullName: true, email: true, role: true, permissions: true, isActive: true }
      });

      if (!user || !user.isActive) {
        return res.status(403).json({ error: 'Account suspended. Contact system administrator.' });
      }

      req.user = user;
      return next();
    } catch (err) {
      return res.status(500).json({ error: 'Internal server error' });
    }
  };

  const permissionGuard = (permission, error = 'Insufficient clearance.') => (req, res, next) => {
    if (hasPermission(req.user && req.user.role, permission)) return next();
    return res.status(403).json({ error });
  };

  // Returns [authenticate, check permission] so a route cannot forget requireAuth.
  const requirePermission = (permission, error) => [
    requireAuth,
    permissionGuard(permission, error)
  ];

  // Allows access when the user holds at least one of the listed permissions.
  const requireAnyPermission = (permissions, error = 'Insufficient clearance.') => [
    requireAuth,
    (req, res, next) => {
      const role = req.user && req.user.role;
      if (permissions.some(permission => hasPermission(role, permission))) return next();
      return res.status(403).json({ error });
    }
  ];

  const requireClient = [
    requireAuth,
    (req, res, next) => {
      if (req.user && req.user.role === 'CLIENT') return next();
      return res.status(403).json({ error: 'Restricted: Client clearance required.' });
    }
  ];

  return { requireAuth, permissionGuard, requirePermission, requireAnyPermission, requireClient };
}

module.exports = { createAuth };

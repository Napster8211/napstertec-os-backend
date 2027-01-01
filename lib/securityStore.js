// PostgreSQL storage for login throttle counters and founder sign-in codes.
// The database keeps the state when the Render free tier restarts on idle.
function createSecurityStore(pool) {
  const throttle = {
    async get(key) {
      const result = await pool.query(
        'SELECT "failedCount", "windowStartedAt", "blockedUntil" FROM "LoginThrottle" WHERE "key" = $1',
        [key]
      );
      return result.rows[0] || null;
    },
    async set(key, state) {
      await pool.query(
        `INSERT INTO "LoginThrottle" ("key", "failedCount", "windowStartedAt", "blockedUntil")
         VALUES ($1, $2, $3, $4)
         ON CONFLICT ("key") DO UPDATE SET
           "failedCount" = EXCLUDED."failedCount",
           "windowStartedAt" = EXCLUDED."windowStartedAt",
           "blockedUntil" = EXCLUDED."blockedUntil"`,
        [key, state.failedCount, state.windowStartedAt, state.blockedUntil]
      );
    },
    async clear(key) {
      await pool.query('DELETE FROM "LoginThrottle" WHERE "key" = $1', [key]);
    }
  };

  const challenges = {
    async create(challenge) {
      await pool.query(
        `INSERT INTO "LoginChallenge" ("id", "userId", "email", "codeHash", "expiresAt", "attempts", "usedAt", "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
        [
          challenge.id,
          challenge.userId,
          challenge.email,
          challenge.codeHash,
          challenge.expiresAt,
          challenge.attempts,
          challenge.usedAt
        ]
      );
      return challenge;
    },
    async findById(id) {
      const result = await pool.query(
        `SELECT "id", "userId", "email", "codeHash", "expiresAt", "attempts", "usedAt"
         FROM "LoginChallenge" WHERE "id" = $1`,
        [id]
      );
      return result.rows[0] || null;
    },
    async update(id, fields) {
      const sets = [];
      const values = [id];
      if ('attempts' in fields) {
        values.push(fields.attempts);
        sets.push(`"attempts" = $${values.length}`);
      }
      if ('usedAt' in fields) {
        values.push(fields.usedAt);
        sets.push(`"usedAt" = $${values.length}`);
      }
      if (!sets.length) return;
      await pool.query(`UPDATE "LoginChallenge" SET ${sets.join(', ')} WHERE "id" = $1`, values);
    }
  };

  // Contact form counters share the LoginThrottle table with a key prefix so
  // they never collide with sign-in counters.
  const contact = {
    async get(key) { return throttle.get(`contact:${key}`); },
    async set(key, state) { return throttle.set(`contact:${key}`, state); },
    async clear(key) { return throttle.clear(`contact:${key}`); }
  };

  return { throttle, challenges, contact };
}

module.exports = { createSecurityStore };

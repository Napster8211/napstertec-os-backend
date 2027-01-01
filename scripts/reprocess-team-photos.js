// One-time reprocessing for stored team profile photos.
// Usage: npm run reprocess-team-photos -- [--dry-run] [--id <userId>]
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { processStoredPhotoDataUrl } = require('../lib/teamPhoto');

function parseArgs(argv) {
  const args = { dryRun: false, id: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--id') args.id = argv[++i] || null;
    else if (!argv[i].startsWith('--') && !args.id) args.id = argv[i];
  }
  return args;
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set.');
  }

  const { dryRun, id } = parseArgs(process.argv.slice(2));
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const counts = { updated: 0, skipped: 0, invalid: 0 };

  try {
    const users = await prisma.user.findMany({
      where: { photoData: { not: null }, ...(id ? { id } : {}) },
      select: { id: true, fullName: true, photoData: true }
    });

    for (const user of users) {
      const result = await processStoredPhotoDataUrl(user.photoData);
      counts[result.action] += 1;

      if (result.action === 'updated') {
        if (!dryRun) {
          await prisma.user.update({
            where: { id: user.id },
            data: { photoData: result.dataUrl }
          });
        }
        console.log(
          `${dryRun ? '[dry-run] ' : ''}updated ${user.id} (${user.fullName}): ` +
          `${result.beforeBytes} -> ${result.afterBytes} bytes`
        );
      } else if (result.action === 'skipped') {
        console.log(`skipped ${user.id} (${user.fullName}): already small`);
      } else {
        console.warn(`invalid ${user.id} (${user.fullName}): not a readable image, left unchanged`);
      }
    }

    console.log(`Done. updated=${counts.updated} skipped=${counts.skipped} invalid=${counts.invalid}${dryRun ? ' (dry run)' : ''}`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch(err => {
  console.error('Reprocess failed:', err.message);
  process.exit(1);
});

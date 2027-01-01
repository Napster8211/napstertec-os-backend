require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const { permissionsFor } = require('./lib/roles');

// --- PRISMA 7 DRIVER ADAPTER ---
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });
// ------------------------------------

async function main() {
    console.log("Initiating Genesis Sequence for Cloud Database...");

    // 1. Hash your master password
    const rawPassword = process.env.SEED_PASSWORD;
    if (!rawPassword) throw new Error('Set SEED_PASSWORD first');
    const hashedPassword = await bcrypt.hash(rawPassword, 10);

    // 2. Inject the Executive Technical Director into the database
    const cto = await prisma.user.upsert({
        where: { email: 'hello@napstertec.com' },
        update: {},
        create: {
            email: 'hello@napstertec.com',
            passwordHash: hashedPassword,
            fullName: 'Napster',
            role: 'EXECUTIVE_TECHNICAL_DIRECTOR',
            permissions: permissionsFor('EXECUTIVE_TECHNICAL_DIRECTOR'),
            isActive: true,
        },
    });

    console.log(`✅ System Override Complete. Master Account created for: ${cto.email}`);
}

main()
    .catch((e) => {
        console.error("❌ Genesis Sequence Failed:");
        console.error(e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { normalizeContactPayload, validateContactPayload } = require('./lib/contactLead');
const { TICKET_STATUSES, buildLeadCreate, buildLeadUpdate } = require('./lib/leadUpdates');
const { writeAudit } = require('./lib/audit');
const {
    decodePhotoDataUrl,
    buildTeamProfileData,
    selfRemovalError,
    toTeamMember,
    toPublicTeamMember,
    PUBLIC_TEAM_WHERE
} = require('./lib/teamProfile');
const {
    buildMeetingRequest,
    meetingStatusFromBody,
    validateDocumentUpload,
    parseDataUrl,
    isHttpUrl
} = require('./lib/clientPortal');

// --- PRISMA 7 CLOUD ADAPTER SETUP ---
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');

const connectionString = process.env.DATABASE_URL;
const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET is not set');

// Render's free tier does not provide Shell access, so keep the small schema
// extension required by the CRM safe to apply during every service startup.
const ensureLeadSchema = async () => {
    // ADD VALUE cannot share a transaction with other statements on older Postgres.
    await pool.query(`ALTER TYPE "LeadStatus" ADD VALUE IF NOT EXISTS 'DISCOVERY_CALL';`);

    await pool.query(`
        ALTER TABLE "Lead"
            ADD COLUMN IF NOT EXISTS "projectType" TEXT,
            ADD COLUMN IF NOT EXISTS "inquiryMessage" TEXT,
            ADD COLUMN IF NOT EXISTS "preferredContact" TEXT,
            ADD COLUMN IF NOT EXISTS "budgetRange" TEXT,
            ADD COLUMN IF NOT EXISTS "timeline" TEXT,
            ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'MANUAL';

        ALTER TABLE "Lead"
            ADD COLUMN IF NOT EXISTS "estimatedValue" DOUBLE PRECISION NOT NULL DEFAULT 0;

        CREATE TABLE IF NOT EXISTS "LeadActivity" (
            "id" TEXT NOT NULL,
            "type" TEXT NOT NULL,
            "content" TEXT NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "leadId" TEXT NOT NULL,
            "userId" TEXT,
            CONSTRAINT "LeadActivity_pkey" PRIMARY KEY ("id")
        );

        CREATE INDEX IF NOT EXISTS "LeadActivity_leadId_createdAt_idx"
            ON "LeadActivity"("leadId", "createdAt");

        CREATE TABLE IF NOT EXISTS "TicketMessage" (
            "id" TEXT NOT NULL,
            "ticketId" TEXT NOT NULL,
            "senderId" TEXT NOT NULL,
            "type" TEXT NOT NULL DEFAULT 'PUBLIC',
            "content" TEXT NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "TicketMessage_pkey" PRIMARY KEY ("id")
        );

        CREATE INDEX IF NOT EXISTS "TicketMessage_ticketId_createdAt_idx"
            ON "TicketMessage"("ticketId", "createdAt");

        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LeadActivity_leadId_fkey') THEN
                ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_leadId_fkey"
                    FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LeadActivity_userId_fkey') THEN
                ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_userId_fkey"
                    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'TicketMessage_ticketId_fkey') THEN
                ALTER TABLE "TicketMessage" ADD CONSTRAINT "TicketMessage_ticketId_fkey"
                    FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'TicketMessage_senderId_fkey') THEN
                ALTER TABLE "TicketMessage" ADD CONSTRAINT "TicketMessage_senderId_fkey"
                    FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
        END $$;
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS "Meeting" (
            "id" TEXT NOT NULL,
            "projectId" TEXT NOT NULL,
            "requestedById" TEXT NOT NULL,
            "purpose" TEXT NOT NULL,
            "notes" TEXT,
            "scheduledFor" TIMESTAMP(3) NOT NULL,
            "status" TEXT NOT NULL DEFAULT 'REQUESTED',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL,
            CONSTRAINT "Meeting_pkey" PRIMARY KEY ("id")
        );

        CREATE INDEX IF NOT EXISTS "Meeting_projectId_scheduledFor_idx"
            ON "Meeting"("projectId", "scheduledFor");

        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_projectId_fkey') THEN
                ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_projectId_fkey"
                    FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Meeting_requestedById_fkey') THEN
                ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_requestedById_fkey"
                    FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
        END $$;
    `);

    // Team public profiles. The backfill runs only when "showOnSite" is first
    // added, so later admin visibility choices are kept on every restart.
    await pool.query(`
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'User' AND column_name = 'siteTitle') THEN
                ALTER TABLE "User" ADD COLUMN "siteTitle" TEXT;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'User' AND column_name = 'showOnSite') THEN
                ALTER TABLE "User" ADD COLUMN "showOnSite" BOOLEAN NOT NULL DEFAULT false;
                UPDATE "User" SET "showOnSite" = true WHERE "role" <> 'CLIENT';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'User' AND column_name = 'photoData') THEN
                ALTER TABLE "User" ADD COLUMN "photoData" TEXT;
            END IF;
        END $$;
    `);
};

// --- SYSTEM MIDDLEWARE ---
const allowedOrigins = new Set([
    'https://napstertecgroup.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    ...(process.env.FRONTEND_ORIGIN || '').split(',').map(origin => origin.trim()).filter(Boolean)
]);
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error('Origin not allowed by CORS'));
    }
}));
// Client document uploads carry a base64 data URL (up to 5 MB decoded).
app.use('/api/client/documents', express.json({ limit: '8mb' }));
// Team profile photos carry a base64 data URL (up to 2 MB decoded).
app.use('/api/team', express.json({ limit: '4mb' }));
app.use(express.json({ limit: '50kb' }));
app.set('trust proxy', 1);

// Verifies the token against the live user record
const requireRole = (allow) => async (req, res, next) => {
    let id;
    try { id = jwt.verify((req.headers.authorization || '').split(' ')[1], JWT_SECRET).userId; }
    catch { return res.status(401).json({ error: 'Unauthorized access' }); }
    try {
        const user = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, isActive: true } });
        if (!user || !user.isActive || !allow(user.role)) return res.status(403).json({ error: 'Insufficient clearance.' });
        req.user = user;
        next();
    } catch { res.status(500).json({ error: 'Internal server error' }); }
};
app.use(['/api/leads', '/api/projects', '/api/clients', '/clients'], requireRole(r => r !== 'CLIENT'));

// --- PUBLIC PORTFOLIO ---
const director = requireRole(r => r === 'EXECUTIVE_TECHNICAL_DIRECTOR');
const webUrl = v => (/^https?:\/\//i.test(v || '') ? String(v).trim() : null);
const toItem = b => ({
    title: String(b.title || '').trim(), summary: String(b.summary || '').trim(),
    metric: String(b.metric || '').trim() || null,
    techStack: Array.isArray(b.techStack) ? b.techStack.map(String).filter(Boolean) : [],
    imageUrl: webUrl(b.imageUrl), liveUrl: webUrl(b.liveUrl), published: Boolean(b.published)
});
const run = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (err) { console.error('[BACKEND]', err.message); res.status(500).json({ error: 'Request failed.' }); }
};
const notifyNewLead = async lead => {
    const webhookUrl = process.env.NEW_LEAD_WEBHOOK_URL;
    if (!webhookUrl) return;
    try {
        await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'NEW_LEAD', lead })
        });
    } catch (err) {
        console.error('[BACKEND] New lead notification failed:', err.message);
    }
};
const newest = { orderBy: { createdAt: 'desc' } };
app.get('/api/portfolio', run(async (req, res) => res.json(await prisma.portfolioItem.findMany({ where: { published: true }, ...newest }))));
app.get('/api/portfolio/all', director, run(async (req, res) => res.json(await prisma.portfolioItem.findMany(newest))));
const save = (action, write) => run(async (req, res) => {
    const data = toItem(req.body);
    if (!data.title || !data.summary) return res.status(400).json({ error: 'Title and summary are required.' });
    const item = await write(data, req.params.id);
    await writeAudit(prisma, {
        action,
        userId: req.user ? req.user.id : null,
        metadata: { portfolioId: item.id, title: item.title }
    });
    res.json(item);
});
app.post('/api/portfolio', director, save('PORTFOLIO_CREATED', data => prisma.portfolioItem.create({ data })));
app.patch('/api/portfolio/:id', director, save('PORTFOLIO_UPDATED', (data, id) => prisma.portfolioItem.update({ where: { id }, data })));
app.delete('/api/portfolio/:id', director, run(async (req, res) => {
    const item = await prisma.portfolioItem.delete({ where: { id: req.params.id } });
    await writeAudit(prisma, {
        action: 'PORTFOLIO_DELETED',
        userId: req.user ? req.user.id : null,
        metadata: { portfolioId: item.id, title: item.title }
    });
    res.json({ success: true });
}));

// --- PUBLIC ENQUIRIES (saved as CRM leads) ---
const hits = new Map();
app.post('/api/contact', run(async (req, res) => {
    const { name, company, email, phone, projectType, preferredContact, budgetRange, timeline, message } = normalizeContactPayload(req.body);
    const validationError = validateContactPayload({ name, email, projectType, message });
    if (validationError) return res.status(400).json({ error: validationError });
    // Keyed by email: behind the Vercel rewrite, visitor IPs are not reliable
    const recent = (hits.get(email) || []).filter(t => Date.now() - t < 3600000);
    if (recent.length >= 3) return res.status(429).json({ error: 'Too many messages. Try again later.' });
    hits.set(email, [...recent, Date.now()]);
    const lead = await prisma.lead.create({
        data: {
            companyName: company || name,
            contactPerson: name,
            email,
            phone: phone || null,
            projectType,
            inquiryMessage: message,
            preferredContact,
            budgetRange,
            timeline,
            source: 'WEBSITE_CONTACT_FORM',
            meetingNotes: `${projectType}\n\n${message}`,
            activities: { create: { type: 'INBOUND_INQUIRY', content: message } }
        }
    });
    await writeAudit(prisma, {
        action: 'LEAD_CREATED',
        userId: null,
        metadata: { leadId: lead.id, companyName: lead.companyName, source: 'WEBSITE_CONTACT_FORM' }
    });
    await notifyNewLead({ id: lead.id, name, company, email, phone, projectType, preferredContact, budgetRange, timeline, message, source: 'WEBSITE_CONTACT_FORM' });
    res.json({ success: true, leadId: lead.id });
}));

// ==========================================
// --- MODULE 1: AUTHENTICATION & SECURITY ---
// ==========================================

app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = await prisma.user.findUnique({ where: { email } });
        
        if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
            await writeAudit(prisma, {
                action: 'LOGIN_FAILED',
                userId: user ? user.id : null,
                metadata: { email }
            });
            return res.status(401).json({ error: "Invalid credentials" });
        }

        if (!user.isActive) {
            await writeAudit(prisma, {
                action: 'LOGIN_FAILED',
                userId: user.id,
                metadata: { email, reason: 'ACCOUNT_INACTIVE' }
            });
            return res.status(403).json({ error: "Account suspended. Contact system administrator." });
        }

        const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
        await writeAudit(prisma, {
            action: 'LOGIN_SUCCESS',
            userId: user.id,
            metadata: { role: user.role }
        });
        res.json({ success: true, token, role: user.role });
    } catch (err) {
        console.error("[BACKEND] ❌ Login Error:", err.message);
        res.status(500).json({ error: "Internal server error" });
    }
});

app.get('/api/auth/me', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        const user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: { id: true, fullName: true, email: true, role: true, permissions: true }
        });

        if (!user) return res.status(404).json({ error: "User not found" });
        res.json({ success: true, user });
    } catch (err) {
        res.status(401).json({ error: "Invalid or expired token" });
    }
});

// ==========================================
// --- MODULE 2: TEAM & PROVISIONING MATRIX ---
// ==========================================

// IDs of users that have an uploaded photo, without loading the photo bytes.
const userIdsWithPhoto = async (ids) => {
    if (!ids.length) return new Set();
    const rows = await prisma.user.findMany({
        where: { id: { in: ids }, photoData: { not: null } },
        select: { id: true }
    });
    return new Set(rows.map(row => row.id));
};

app.get('/api/public/team', async (req, res) => {
    try {
        const users = await prisma.user.findMany({
            where: PUBLIC_TEAM_WHERE,
            select: { id: true, fullName: true, role: true, siteTitle: true, bio: true, profileImage: true },
            orderBy: { createdAt: 'asc' }
        });
        const withPhoto = await userIdsWithPhoto(users.map(user => user.id));
        const team = users.map(user => toPublicTeamMember(user, withPhoto.has(user.id)));
        res.json({ success: true, team });
    } catch (err) {
        console.error("[BACKEND] ❌ Public Team Route Error:", err.message);
        res.status(500).json({ error: "Failed to load public team data." });
    }
});

app.get('/api/public/team/:id/photo', async (req, res) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.params.id },
            select: { photoData: true }
        });
        const photo = user ? decodePhotoDataUrl(user.photoData) : null;
        if (!photo) return res.status(404).json({ error: "Photo not found." });

        res.set('Content-Type', photo.mime);
        res.set('Cache-Control', 'public, max-age=86400');
        res.send(photo.buffer);
    } catch (err) {
        console.error("[BACKEND] ❌ Public Team Photo Error:", err.message);
        res.status(500).json({ error: "Failed to load team photo." });
    }
});

app.get('/api/team', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        if (decoded.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') {
            return res.status(403).json({ error: "Insufficient clearance level." });
        }

        const users = await prisma.user.findMany({
            select: {
                id: true, fullName: true, email: true, role: true, permissions: true, isActive: true, createdAt: true,
                bio: true, profileImage: true, siteTitle: true, showOnSite: true
            },
            orderBy: { createdAt: 'desc' }
        });
        const withPhoto = await userIdsWithPhoto(users.map(user => user.id));
        const team = users.map(user => toTeamMember(user, withPhoto.has(user.id)));
        res.json({ success: true, team });
    } catch (err) {
        console.error("[BACKEND] ❌ Team Matrix Error:", err.message);
        res.status(500).json({ error: "Failed to retrieve team data." });
    }
});

app.post('/api/team/provision', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        if (decoded.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') {
            return res.status(403).json({ error: "Insufficient clearance." });
        }

        const { fullName, email, password, role } = req.body;

        if (!fullName || !email || !password || !role) {
            return res.status(400).json({ error: "Missing required personnel data." });
        }

        const profile = buildTeamProfileData(req.body, { partial: false });
        if (profile.error) {
            return res.status(profile.status || 400).json({ error: profile.error });
        }

        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) return res.status(400).json({ error: "Email already registered in system." });

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(password, salt);

        const newUser = await prisma.user.create({
            data: {
                fullName, email, passwordHash, role,
                ...profile.data,
                permissions: role === 'BUSINESS_DEVELOPMENT' ? ['manage_leads'] : ['view_projects']
            },
            select: {
                id: true, fullName: true, email: true, role: true, isActive: true, createdAt: true,
                bio: true, profileImage: true, siteTitle: true, showOnSite: true, photoData: true
            }
        });

        await writeAudit(prisma, {
            action: 'TEAM_PROVISIONED',
            userId: decoded.userId,
            metadata: { targetUserId: newUser.id, role: newUser.role }
        });
        const { photoData, ...safeUser } = newUser;
        res.json({ success: true, user: toTeamMember(safeUser, Boolean(photoData)) });
    } catch (err) {
        console.error("[BACKEND] ❌ Provisioning Error:", err.message);
        res.status(500).json({ error: "Failed to provision personnel." });
    }
});

app.patch('/api/team/:id', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') return res.status(403).json({ error: "Insufficient clearance." });

        const { id } = req.params;
        const { fullName, role, isActive } = req.body;

        if (isActive === false) {
            const protection = selfRemovalError(decoded.userId, id);
            if (protection) return res.status(400).json({ error: protection });
        }

        const profile = buildTeamProfileData(req.body, { partial: true });
        if (profile.error) {
            return res.status(profile.status || 400).json({ error: profile.error });
        }

        const updatedUser = await prisma.user.update({
            where: { id },
            data: { 
                fullName, role, isActive,
                ...profile.data,
                permissions: role === 'BUSINESS_DEVELOPMENT' ? ['manage_leads'] : ['view_projects']
            },
            select: {
                id: true, fullName: true, email: true, role: true, permissions: true, isActive: true, createdAt: true,
                bio: true, profileImage: true, siteTitle: true, showOnSite: true, photoData: true
            }
        });

        await writeAudit(prisma, {
            action: isActive === false ? 'TEAM_DEACTIVATED' : 'TEAM_UPDATED',
            userId: decoded.userId,
            metadata: { targetUserId: updatedUser.id, role: updatedUser.role, isActive: updatedUser.isActive }
        });
        const { photoData, ...safeUser } = updatedUser;
        res.json({ success: true, user: toTeamMember(safeUser, Boolean(photoData)) });
    } catch (err) {
        console.error("[BACKEND] ❌ Update Error:", err.message);
        res.status(500).json({ error: "Failed to update personnel dossier." });
    }
});

app.delete('/api/team/:id', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') return res.status(403).json({ error: "Insufficient clearance." });

        const { id } = req.params;
        const protection = selfRemovalError(decoded.userId, id);
        if (protection) return res.status(400).json({ error: protection });

        await prisma.user.delete({ where: { id } });
        await writeAudit(prisma, {
            action: 'TEAM_DELETED',
            userId: decoded.userId,
            metadata: { targetUserId: id }
        });

        res.json({ success: true });
    } catch (err) {
        console.error("[BACKEND] ❌ Delete Error:", err.message);
        res.status(500).json({ error: "Failed to revoke keycard." });
    }
});

// ==========================================
// --- MODULE 3: CRM LEADS PIPELINE ---
// ==========================================

app.get('/api/leads', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const leads = await prisma.lead.findMany({
            orderBy: { updatedAt: 'desc' },
            include: {
                assignedTo: { select: { fullName: true } },
                activities: { orderBy: { createdAt: 'desc' }, take: 25, include: { user: { select: { fullName: true } } } }
            }
        });
        res.json({ success: true, leads });
    } catch (err) {
        console.error("[BACKEND] ❌ CRM Fetch Error:", err.message);
        res.status(500).json({ error: "Failed to load CRM data." });
    }
});

app.post('/api/leads', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const actor = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const parsed = buildLeadCreate(req.body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const newLead = await prisma.lead.create({ data: parsed.data });
        await writeAudit(prisma, {
            action: 'LEAD_CREATED',
            userId: actor.userId,
            metadata: { leadId: newLead.id, companyName: newLead.companyName, estimatedValue: newLead.estimatedValue }
        });
        res.json({ success: true, lead: newLead });
    } catch (err) {
        console.error("[BACKEND] ❌ CRM Create Error:", err.message);
        res.status(500).json({ error: "Failed to create new lead." });
    }
});

app.patch('/api/leads/:id', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const actor = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const { id } = req.params;
        const parsed = buildLeadUpdate(req.body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const existing = await prisma.lead.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ error: 'Lead not found.' });

        const updatedLead = await prisma.lead.update({
            where: { id },
            data: parsed.data
        });
        if (parsed.status) {
            await prisma.leadActivity.create({
                data: { leadId: id, userId: actor.userId, type: 'STAGE_CHANGED', content: `Lead moved to ${parsed.status}.` }
            });
            await writeAudit(prisma, {
                action: 'LEAD_STATUS_CHANGED',
                userId: actor.userId,
                metadata: { leadId: id, companyName: updatedLead.companyName, from: existing.status, to: parsed.status }
            });
        }
        const changedFields = Object.keys(parsed.data).filter(key => key !== 'status');
        if (changedFields.length > 0) {
            await writeAudit(prisma, {
                action: 'LEAD_UPDATED',
                userId: actor.userId,
                metadata: { leadId: id, companyName: updatedLead.companyName, fields: changedFields }
            });
        }
        res.json({ success: true, lead: updatedLead });
    } catch (err) {
        console.error("[BACKEND] ❌ CRM Update Error:", err.message);
        res.status(500).json({ error: "Failed to update lead status." });
    }
});

app.delete('/api/leads/:id', director, run(async (req, res) => {
    const { id } = req.params;
    const existing = await prisma.lead.findUnique({ where: { id }, select: { id: true, companyName: true } });
    if (!existing) return res.status(404).json({ error: 'Lead not found.' });

    await prisma.lead.delete({ where: { id } });
    await writeAudit(prisma, {
        action: 'LEAD_DELETED',
        userId: req.user ? req.user.id : null,
        metadata: { leadId: id, companyName: existing.companyName }
    });
    res.json({ success: true });
}));

app.post('/api/leads/:id/activities', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized access' });

    try {
        const actor = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const content = String(req.body.content || '').trim().slice(0, 4000);
        const type = String(req.body.type || 'NOTE').trim().slice(0, 50);
        if (!content) return res.status(400).json({ error: 'Activity content is required.' });

        const activity = await prisma.leadActivity.create({
            data: { leadId: req.params.id, userId: actor.userId, type, content },
            include: { user: { select: { fullName: true } } }
        });
        res.json({ success: true, activity });
    } catch (err) {
        console.error('[BACKEND] ❌ Lead Activity Error:', err.message);
        res.status(500).json({ error: 'Failed to add lead activity.' });
    }
});

// --- SECURITY AUDIT LEDGER ---
app.get('/api/audit', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized access' });

    try {
        const token = authHeader.split(' ')[1];
        const jwtToken = jwt.verify(token, JWT_SECRET);
        if (jwtToken.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') {
            return res.status(403).json({ error: 'Insufficient clearance.' });
        }

        const logs = await prisma.auditLog.findMany({
            orderBy: { timestamp: 'desc' },
            take: 100,
            include: { user: { select: { fullName: true, email: true, role: true } } }
        });
        res.json({ success: true, logs });
    } catch (err) {
        console.error('[BACKEND] ❌ Audit Ledger Error:', err.message);
        res.status(500).json({ error: 'Failed to retrieve audit logs.' });
    }
});

// ==========================================
// --- MODULE 4: PROJECT EXECUTION MATRIX ---
// ==========================================

app.get('/api/projects', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const projects = await prisma.project.findMany({
            orderBy: { updatedAt: 'desc' },
            include: { 
                lead: { select: { companyName: true, contactPerson: true } },
                team: { select: { id: true, fullName: true, role: true, profileImage: true } } 
            }
        });
        res.json({ success: true, projects });
    } catch (err) {
        console.error("[BACKEND] ❌ Project Fetch Error:", err.message);
        res.status(500).json({ error: "Failed to load project matrix." });
    }
});

app.post('/api/projects', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const { title, description, leadId, deadline, teamIds, progress } = req.body;
        if (!title || !description) return res.status(400).json({ error: "Project Title and Description are required." });

        const newProject = await prisma.project.create({
            data: { 
                title, description,
                progress: progress || 0,
                deadline: deadline ? new Date(deadline) : null,
                lead: leadId ? { connect: { id: leadId } } : undefined,
                team: teamIds && teamIds.length > 0 ? { connect: teamIds.map(id => ({ id })) } : undefined
            }
        });
        res.json({ success: true, project: newProject });
    } catch (err) {
        console.error("[BACKEND] ❌ Project Create Error:", err.message);
        res.status(500).json({ error: "Failed to initialize project." });
    }
});

app.patch('/api/projects/:id', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const { id } = req.params;
        const { status, repoUrl, deploymentUrl, progress } = req.body;

        const updatedProject = await prisma.project.update({
            where: { id },
            data: { status, repoUrl, deploymentUrl, progress }
        });
        res.json({ success: true, project: updatedProject });
    } catch (err) {
        console.error("[BACKEND] ❌ Project Update Error:", err.message);
        res.status(500).json({ error: "Failed to update project data." });
    }
});

// ==========================================
// --- MODULE 5: SECURE CLIENT PORTAL ---
// ==========================================

app.get('/api/client/project', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
        if (!user || user.role !== 'CLIENT') {
            return res.status(403).json({ error: "Restricted: Client clearance required." });
        }

        const project = await prisma.project.findFirst({
            where: { lead: { email: user.email } },
            include: { 
                lead: { select: { companyName: true, contactPerson: true } },
                team: { select: { fullName: true, role: true, profileImage: true } },
                activities: { orderBy: { timestamp: 'desc' } },
                documents: {
                    orderBy: { createdAt: 'desc' },
                    select: { id: true, fileName: true, fileType: true, createdAt: true, uploadedBy: { select: { fullName: true } } }
                },
                invoices: { orderBy: { issueDate: 'desc' } },
                milestones: { orderBy: { dueDate: 'asc' } },
                messages: { orderBy: { createdAt: 'asc' }, include: { sender: { select: { id: true, fullName: true, role: true } } } },
                meetings: {
                    orderBy: { scheduledFor: 'asc' },
                    include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
                }
            }
        });

        // Do not send the stored base64 fileUrl to the portal; expose a download link instead.
        const portalProject = project ? {
            ...project,
            documents: project.documents.map(doc => ({
                ...doc,
                downloadUrl: `/api/documents/${doc.id}/download`
            }))
        } : project;

        res.json({ success: true, project: portalProject });
    } catch (err) {
        console.error("[BACKEND] ❌ Client Portal Error:", err.message);
        res.status(500).json({ error: "Failed to load client telemetry." });
    }
});

// --- CLIENT PORTAL HELPERS ---
// Raw JWT + live-user check used by the /api/client/* routes.
const requireClient = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized access' });
    try {
        const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
        if (!user || !user.isActive || user.role !== 'CLIENT') {
            return res.status(403).json({ error: 'Restricted: Client clearance required.' });
        }
        req.user = user;
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
};
const findClientProject = user => prisma.project.findFirst({ where: { lead: { email: user.email } } });
const staffOnly = requireRole(r => r !== 'CLIENT');

// --- CLIENT MEETINGS ---
app.post('/api/client/meetings', requireClient, run(async (req, res) => {
    const parsed = buildMeetingRequest(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const project = await findClientProject(req.user);
    if (!project) return res.status(400).json({ error: 'No project is linked to this client account.' });

    const meeting = await prisma.meeting.create({
        data: { ...parsed.data, projectId: project.id, requestedById: req.user.id },
        include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
    });
    await writeAudit(prisma, {
        action: 'MEETING_REQUESTED',
        userId: req.user.id,
        metadata: { meetingId: meeting.id, projectId: project.id, scheduledFor: meeting.scheduledFor }
    });
    res.json({ success: true, meeting });
}));

app.get('/api/client/meetings', requireClient, run(async (req, res) => {
    const project = await findClientProject(req.user);
    if (!project) return res.json({ success: true, meetings: [] });

    const meetings = await prisma.meeting.findMany({
        where: { projectId: project.id },
        orderBy: { scheduledFor: 'asc' },
        include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
    });
    res.json({ success: true, meetings });
}));

app.get('/api/projects/:id/meetings', staffOnly, run(async (req, res) => {
    const project = await prisma.project.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const meetings = await prisma.meeting.findMany({
        where: { projectId: project.id },
        orderBy: { scheduledFor: 'asc' },
        include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
    });
    res.json({ success: true, meetings });
}));

app.patch('/api/meetings/:id', staffOnly, run(async (req, res) => {
    const parsed = meetingStatusFromBody(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const existing = await prisma.meeting.findUnique({
        where: { id: req.params.id },
        select: { id: true, status: true, projectId: true }
    });
    if (!existing) return res.status(404).json({ error: 'Meeting not found.' });

    const meeting = await prisma.meeting.update({
        where: { id: existing.id },
        data: { status: parsed.status },
        include: { requestedBy: { select: { id: true, fullName: true, role: true } } }
    });
    await writeAudit(prisma, {
        action: 'MEETING_UPDATED',
        userId: req.user.id,
        metadata: { meetingId: meeting.id, projectId: meeting.projectId, from: existing.status, to: parsed.status }
    });
    res.json({ success: true, meeting });
}));

// --- CLIENT DOCUMENT UPLOAD & DOWNLOAD ---
app.post('/api/client/documents', requireClient, run(async (req, res) => {
    const parsed = validateDocumentUpload(req.body);
    if (parsed.error) return res.status(parsed.status || 400).json({ error: parsed.error });

    const project = await findClientProject(req.user);
    if (!project) return res.status(400).json({ error: 'No project is linked to this client account.' });

    const document = await prisma.document.create({
        data: {
            fileName: parsed.fileName,
            fileUrl: parsed.dataUrl,
            fileType: parsed.fileType,
            projectId: project.id,
            uploadedById: req.user.id
        },
        include: { uploadedBy: { select: { fullName: true } } }
    });
    await writeAudit(prisma, {
        action: 'DOCUMENT_UPLOADED',
        userId: req.user.id,
        metadata: { documentId: document.id, projectId: project.id, fileName: document.fileName, fileType: document.fileType }
    });

    res.json({
        success: true,
        document: {
            id: document.id,
            fileName: document.fileName,
            fileType: document.fileType,
            projectId: document.projectId,
            uploadedById: document.uploadedById,
            createdAt: document.createdAt,
            uploadedBy: document.uploadedBy,
            downloadUrl: `/api/documents/${document.id}/download`
        }
    });
}));

app.get('/api/documents/:id/download', requireRole(() => true), run(async (req, res) => {
    const document = await prisma.document.findUnique({ where: { id: req.params.id } });
    if (!document) return res.status(404).json({ error: 'Document not found.' });

    if (isHttpUrl(document.fileUrl)) return res.redirect(document.fileUrl);

    const parsed = parseDataUrl(document.fileUrl);
    if (!parsed) return res.status(404).json({ error: 'Document file not available.' });

    const safeName = String(document.fileName || 'download').replace(/[\r\n"]/g, '').trim() || 'download';
    const asciiName = safeName.replace(/[^\x20-\x7E]/g, '_');
    res.setHeader('Content-Type', parsed.mime);
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    res.setHeader('Content-Length', parsed.buffer.length);
    res.send(parsed.buffer);
}));

// --- CLIENT MESSAGES (TEAM SIDE) ---
app.get('/api/projects/:id/messages', staffOnly, run(async (req, res) => {
    const project = await prisma.project.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const messages = await prisma.message.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'asc' },
        include: { sender: { select: { id: true, fullName: true, role: true } } }
    });
    res.json({ success: true, messages });
}));

app.post('/api/projects/:id/messages', staffOnly, run(async (req, res) => {
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    if (!content) return res.status(400).json({ error: 'Message content is required.' });

    const project = await prisma.project.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const message = await prisma.message.create({
        data: { content: content.slice(0, 4000), projectId: project.id, senderId: req.user.id },
        include: { sender: { select: { id: true, fullName: true, role: true } } }
    });
    await writeAudit(prisma, {
        action: 'MESSAGE_SENT',
        userId: req.user.id,
        metadata: { messageId: message.id, projectId: project.id }
    });
    res.json({ success: true, message });
}));

// ==========================================
// --- MODULE 6: SUPPORT MATRIX (TICKETING) ---
// ==========================================

app.post('/api/client/tickets', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        const user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: { id: true, email: true, role: true, isActive: true }
        });
        if (!user || !user.isActive) return res.status(403).json({ error: "Insufficient clearance." });

        const { subject, description, priority } = req.body;
        if (!subject || !description) return res.status(400).json({ error: "Missing required ticket data." });

        let projectId = typeof req.body.projectId === 'string' ? req.body.projectId.trim() : '';
        if (user.role === 'CLIENT') {
            const project = await findClientProject(user);
            if (!project) return res.status(400).json({ error: "No project is linked to this client account." });
            if (projectId && projectId !== project.id) return res.status(403).json({ error: "You can only create tickets on your own project." });
            projectId = project.id;
        } else if (!projectId) {
            return res.status(400).json({ error: "Missing required ticket data." });
        }

        const newTicket = await prisma.ticket.create({
            data: {
                subject, description, priority: priority || 'NORMAL',
                client: { connect: { id: user.id } },
                project: { connect: { id: projectId } }
            }
        });
        await writeAudit(prisma, {
            action: 'TICKET_CREATED',
            userId: user.id,
            metadata: { ticketId: newTicket.id, projectId, status: newTicket.status }
        });

        res.json({ success: true, ticket: newTicket });
    } catch (err) {
        console.error("[BACKEND] ❌ Ticket Creation Error:", err.message);
        res.status(500).json({ error: "Failed to submit support ticket." });
    }
});

const ticketInclude = {
    client: { select: { fullName: true, email: true } },
    project: { select: { title: true } },
    messages: {
        orderBy: { createdAt: 'asc' },
        include: { sender: { select: { fullName: true, role: true } } }
    }
};
const supportRole = requireRole(r => r !== 'CLIENT');

app.get('/api/client/tickets', requireClient, run(async (req, res) => {
    const tickets = await prisma.ticket.findMany({
        where: { clientId: req.user.id },
        orderBy: { createdAt: 'desc' },
        include: ticketInclude
    });
    res.json({ success: true, tickets });
}));

const ticketStatusFromBody = (body = {}) => {
    const status = typeof body.status === 'string' ? body.status.trim() : '';
    if (!TICKET_STATUSES.includes(status)) {
        return { error: `Status must be one of: ${TICKET_STATUSES.join(', ')}.` };
    }
    return { status };
};

const handleTicketStatusUpdate = async (req, res, actorId) => {
    try {
        const { id } = req.params;
        const parsed = ticketStatusFromBody(req.body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const existing = await prisma.ticket.findUnique({ where: { id }, select: { id: true, status: true } });
        if (!existing) return res.status(404).json({ error: 'Ticket not found.' });

        const updatedTicket = await prisma.ticket.update({
            where: { id },
            data: { status: parsed.status },
            include: ticketInclude
        });
        await writeAudit(prisma, {
            action: 'TICKET_STATUS_CHANGED',
            userId: actorId,
            metadata: { ticketId: id, from: existing.status, to: parsed.status }
        });
        res.json({ success: true, ticket: updatedTicket });
    } catch (err) {
        console.error("[BACKEND] ❌ Ticket Update Error:", err.message);
        res.status(500).json({ error: "Failed to update support ticket." });
    }
};

app.get('/api/tickets', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role === 'CLIENT') return res.status(403).json({ error: "Restricted clearance." });

        const tickets = await prisma.ticket.findMany({
            orderBy: { createdAt: 'desc' },
            include: ticketInclude
        });

        res.json({ success: true, tickets });
    } catch (err) {
        console.error("[BACKEND] ❌ Ticket Fetch Error:", err.message);
        res.status(500).json({ error: "Failed to load support matrix." });
    }
});

app.patch('/api/tickets/:id', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    let decoded;
    try {
        decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
    } catch {
        return res.status(401).json({ error: "Unauthorized access" });
    }
    if (decoded.role === 'CLIENT') return res.status(403).json({ error: "Restricted clearance." });

    return handleTicketStatusUpdate(req, res, decoded.userId);
});

// --- SUPPORT CENTER ROUTES (frontend contract) ---
app.get('/api/support/tickets', supportRole, run(async (req, res) => {
    const tickets = await prisma.ticket.findMany({
        orderBy: { createdAt: 'desc' },
        include: ticketInclude
    });
    res.json({ success: true, tickets });
}));

app.get('/api/support/tickets/:id', supportRole, run(async (req, res) => {
    const ticket = await prisma.ticket.findUnique({
        where: { id: req.params.id },
        include: ticketInclude
    });
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    res.json({ success: true, ticket });
}));

app.patch('/api/support/tickets/:id', supportRole, async (req, res) => {
    return handleTicketStatusUpdate(req, res, req.user.id);
});

app.get('/api/support/tickets/:id/messages', supportRole, run(async (req, res) => {
    const ticket = await prisma.ticket.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

    const messages = await prisma.ticketMessage.findMany({
        where: { ticketId: req.params.id },
        orderBy: { createdAt: 'asc' },
        include: { sender: { select: { fullName: true, role: true } } }
    });
    res.json({ success: true, messages });
}));

app.post('/api/support/tickets/:id/messages', supportRole, run(async (req, res) => {
    const ticket = await prisma.ticket.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

    const content = typeof req.body.content === 'string' ? req.body.content.trim().slice(0, 4000) : '';
    if (!content) return res.status(400).json({ error: 'Message content is required.' });

    const type = typeof req.body.type === 'string' && req.body.type.trim()
        ? req.body.type.trim().toUpperCase()
        : 'PUBLIC';
    if (type !== 'PUBLIC' && type !== 'INTERNAL') {
        return res.status(400).json({ error: 'Message type must be PUBLIC or INTERNAL.' });
    }

    const message = await prisma.ticketMessage.create({
        data: { ticketId: req.params.id, senderId: req.user.id, type, content },
        include: { sender: { select: { fullName: true, role: true } } }
    });
    await writeAudit(prisma, {
        action: 'TICKET_MESSAGE_ADDED',
        userId: req.user.id,
        metadata: { ticketId: req.params.id, messageId: message.id, type }
    });
    res.json({ success: true, message });
}));

// ==========================================
// --- MODULE 7: ENTERPRISE DATA (MESSAGES) ---
// ==========================================

app.post('/api/client/messages', requireClient, run(async (req, res) => {
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    const projectId = typeof req.body.projectId === 'string' ? req.body.projectId.trim() : '';
    if (!content || !projectId) return res.status(400).json({ error: "Missing message content." });

    // A client can only post on the project linked to their own account.
    const project = await findClientProject(req.user);
    if (!project || project.id !== projectId) {
        return res.status(403).json({ error: "You can only send messages on your own project." });
    }

    const newMessage = await prisma.message.create({
        data: {
            content: content.slice(0, 4000),
            project: { connect: { id: projectId } },
            sender: { connect: { id: req.user.id } }
        },
        include: { sender: { select: { fullName: true, role: true } } }
    });
    await writeAudit(prisma, {
        action: 'MESSAGE_SENT',
        userId: req.user.id,
        metadata: { messageId: newMessage.id, projectId }
    });

    res.json({ success: true, message: newMessage });
}));

// ==========================================
// --- MODULE 8: CLIENT MANAGEMENT ---
// ==========================================

// Standard authenticated API route
app.get('/api/clients', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        
        // FIX: Query the User model for the 'CLIENT' role
        const clients = await prisma.user.findMany({
            where: { role: 'CLIENT' },
            orderBy: { createdAt: 'desc' },
            select: { 
                id: true, 
                fullName: true, 
                email: true, 
                role: true, 
                isActive: true, 
                createdAt: true,
                profileImage: true
            }
        });
        
        res.json({ success: true, clients });
    } catch (err) {
        console.error("[BACKEND] ❌ API Client Fetch Error:", err.message);
        res.status(500).json({ error: "Internal Server Error while fetching clients via API route." });
    }
});

// Direct route fallback to catch the specific interceptor call
app.get('/clients', async (req, res) => {
    try {
        // FIX: Query the User model for the 'CLIENT' role
        const clients = await prisma.user.findMany({
            where: { role: 'CLIENT' },
            orderBy: { createdAt: 'desc' },
            select: { 
                id: true, 
                fullName: true, 
                email: true, 
                role: true, 
                isActive: true, 
                createdAt: true,
                profileImage: true
            }
        });
        
        res.json({ success: true, clients: clients || [] }); 
    } catch (err) {
        console.error("[BACKEND] ❌ Base Client Fetch Error:", err.message);
        res.status(500).json({ error: "Internal Server Error while fetching clients on base route." });
    }
});

// --- REQUEST ERROR HANDLING ---
// Return JSON (not HTML) when a body exceeds its parser limit.
app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
        const message = req.path.startsWith('/api/team')
            ? 'Photo is too large. Maximum size is 2 MB.'
            : 'File is too large. Maximum size is 5 MB.';
        return res.status(413).json({ error: message });
    }
    return next(err);
});

// --- SERVER INITIALIZATION ---
ensureLeadSchema()
    .then(() => app.listen(PORT, () => {
        console.log(`[SYSTEM] 🚀 NapsterTec OS Backend Online. Port: ${PORT}`);
    }))
    .catch(err => {
        console.error('[BACKEND] Schema bootstrap failed:', err.message);
        process.exit(1);
    });

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { normalizeContactPayload, validateContactPayload } = require('./lib/contactLead');
const { TICKET_STATUSES, buildLeadCreate, buildLeadUpdate } = require('./lib/leadUpdates');
const { writeAudit } = require('./lib/audit');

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

app.get('/api/public/team', async (req, res) => {
    try {
        const team = await prisma.user.findMany({
            where: { isActive: true, role: { not: 'CLIENT' } },
            select: { id: true, fullName: true, role: true, bio: true, profileImage: true },
            orderBy: { createdAt: 'asc' }
        });
        res.json({ success: true, team });
    } catch (err) {
        console.error("[BACKEND] ❌ Public Team Route Error:", err.message);
        res.status(500).json({ error: "Failed to load public team data." });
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

        const team = await prisma.user.findMany({
            select: { id: true, fullName: true, email: true, role: true, permissions: true, isActive: true, createdAt: true },
            orderBy: { createdAt: 'desc' }
        });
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

        const { fullName, email, password, role, bio, profileImage } = req.body;

        if (!fullName || !email || !password || !role) {
            return res.status(400).json({ error: "Missing required personnel data." });
        }

        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) return res.status(400).json({ error: "Email already registered in system." });

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(password, salt);

        const newUser = await prisma.user.create({
            data: {
                fullName, email, passwordHash, role,
                bio: bio || null,
                profileImage: profileImage || null,
                permissions: role === 'BUSINESS_DEVELOPMENT' ? ['manage_leads'] : ['view_projects']
            },
            select: { id: true, fullName: true, email: true, role: true, isActive: true, createdAt: true }
        });

        await writeAudit(prisma, {
            action: 'TEAM_PROVISIONED',
            userId: decoded.userId,
            metadata: { targetUserId: newUser.id, role: newUser.role }
        });
        res.json({ success: true, user: newUser });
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
        const { fullName, role, bio, profileImage, isActive } = req.body;

        const updatedUser = await prisma.user.update({
            where: { id },
            data: { 
                fullName, role, bio, profileImage, isActive,
                permissions: role === 'BUSINESS_DEVELOPMENT' ? ['manage_leads'] : ['view_projects']
            }
        });

        await writeAudit(prisma, {
            action: isActive === false ? 'TEAM_DEACTIVATED' : 'TEAM_UPDATED',
            userId: decoded.userId,
            metadata: { targetUserId: updatedUser.id, role: updatedUser.role, isActive: updatedUser.isActive }
        });
        res.json({ success: true, user: updatedUser });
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
        const token = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        if (token.role !== 'EXECUTIVE_TECHNICAL_DIRECTOR') {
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
                documents: { orderBy: { createdAt: 'desc' }, include: { uploadedBy: { select: { fullName: true } } } },
                invoices: { orderBy: { issueDate: 'desc' } },
                milestones: { orderBy: { dueDate: 'asc' } },
                messages: { orderBy: { createdAt: 'asc' }, include: { sender: { select: { fullName: true, role: true } } } }
            }
        });

        res.json({ success: true, project });
    } catch (err) {
        console.error("[BACKEND] ❌ Client Portal Error:", err.message);
        res.status(500).json({ error: "Failed to load client telemetry." });
    }
});

// ==========================================
// --- MODULE 6: SUPPORT MATRIX (TICKETING) ---
// ==========================================

app.post('/api/client/tickets', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        const { subject, description, priority, projectId } = req.body;
        if (!subject || !description || !projectId) return res.status(400).json({ error: "Missing required ticket data." });

        const newTicket = await prisma.ticket.create({
            data: {
                subject, description, priority: priority || 'NORMAL',
                client: { connect: { id: decoded.userId } },
                project: { connect: { id: projectId } }
            }
        });
        await writeAudit(prisma, {
            action: 'TICKET_CREATED',
            userId: decoded.userId,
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

app.post('/api/client/messages', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        
        const { content, projectId } = req.body;
        if (!content || !projectId) return res.status(400).json({ error: "Missing message content." });

        const newMessage = await prisma.message.create({
            data: {
                content,
                project: { connect: { id: projectId } },
                sender: { connect: { id: decoded.userId } }
            },
            include: { sender: { select: { fullName: true, role: true } } }
        });

        res.json({ success: true, message: newMessage });
    } catch (err) {
        console.error("[BACKEND] ❌ Message Creation Error:", err.message);
        res.status(500).json({ error: "Failed to send message." });
    }
});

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

// --- SERVER INITIALIZATION ---
ensureLeadSchema()
    .then(() => app.listen(PORT, () => {
        console.log(`[SYSTEM] 🚀 NapsterTec OS Backend Online. Port: ${PORT}`);
    }))
    .catch(err => {
        console.error('[BACKEND] Schema bootstrap failed:', err.message);
        process.exit(1);
    });

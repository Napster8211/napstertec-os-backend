require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { normalizeContactPayload, validateContactPayload } = require('./lib/contactLead');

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
    await pool.query(`
        ALTER TABLE "Lead"
            ADD COLUMN IF NOT EXISTS "projectType" TEXT,
            ADD COLUMN IF NOT EXISTS "inquiryMessage" TEXT,
            ADD COLUMN IF NOT EXISTS "preferredContact" TEXT,
            ADD COLUMN IF NOT EXISTS "budgetRange" TEXT,
            ADD COLUMN IF NOT EXISTS "timeline" TEXT,
            ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'MANUAL';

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

        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LeadActivity_leadId_fkey') THEN
                ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_leadId_fkey"
                    FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LeadActivity_userId_fkey') THEN
                ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_userId_fkey"
                    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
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
        const user = await prisma.user.findUnique({ where: { id }, select: { role: true, isActive: true } });
        if (!user || !user.isActive || !allow(user.role)) return res.status(403).json({ error: 'Insufficient clearance.' });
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
const save = write => run(async (req, res) => {
    const data = toItem(req.body);
    if (!data.title || !data.summary) return res.status(400).json({ error: 'Title and summary are required.' });
    res.json(await write(data, req.params.id));
});
app.post('/api/portfolio', director, save(data => prisma.portfolioItem.create({ data })));
app.patch('/api/portfolio/:id', director, save((data, id) => prisma.portfolioItem.update({ where: { id }, data })));
app.delete('/api/portfolio/:id', director, run(async (req, res) => { await prisma.portfolioItem.delete({ where: { id: req.params.id } }); res.json({ success: true }); }));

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
            return res.status(401).json({ error: "Invalid credentials" });
        }

        if (!user.isActive) {
            return res.status(403).json({ error: "Account suspended. Contact system administrator." });
        }

        const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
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
        jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
        const { companyName, contactPerson, email, phone } = req.body;
        if (!companyName || !email) return res.status(400).json({ error: "Company Name and Email are required." });

        const newLead = await prisma.lead.create({
            data: { companyName, contactPerson, email, phone, status: 'NEW_LEAD', source: 'MANUAL' }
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
        const { status, meetingNotes, projectType, inquiryMessage, preferredContact, budgetRange, timeline, nextFollowUp, assignedToId, proposalLink } = req.body;
        const data = {};

        if (status) data.status = status;
        if (typeof meetingNotes === 'string') data.meetingNotes = meetingNotes.slice(0, 4000);
        if (typeof projectType === 'string') data.projectType = projectType.slice(0, 200);
        if (typeof inquiryMessage === 'string') data.inquiryMessage = inquiryMessage.slice(0, 4000);
        if (typeof preferredContact === 'string') data.preferredContact = preferredContact.slice(0, 100);
        if (typeof budgetRange === 'string') data.budgetRange = budgetRange.slice(0, 100);
        if (typeof timeline === 'string') data.timeline = timeline.slice(0, 100);
        if (typeof nextFollowUp === 'string' && nextFollowUp) data.nextFollowUp = new Date(nextFollowUp);
        if (nextFollowUp === null) data.nextFollowUp = null;
        if (typeof assignedToId === 'string' && assignedToId) data.assignedToId = assignedToId;
        if (assignedToId === null) data.assignedToId = null;
        if (typeof proposalLink === 'string') data.proposalLink = proposalLink.slice(0, 1000) || null;

        if (Object.keys(data).length === 0) {
            return res.status(400).json({ error: "At least one lead field is required." });
        }

        const updatedLead = await prisma.lead.update({
            where: { id },
            data
        });
        if (status) {
            await prisma.leadActivity.create({
                data: { leadId: id, userId: actor.userId, type: 'STAGE_CHANGED', content: `Lead moved to ${status}.` }
            });
        }
        res.json({ success: true, lead: updatedLead });
    } catch (err) {
        console.error("[BACKEND] ❌ CRM Update Error:", err.message);
        res.status(500).json({ error: "Failed to update lead status." });
    }
});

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

        res.json({ success: true, ticket: newTicket });
    } catch (err) {
        console.error("[BACKEND] ❌ Ticket Creation Error:", err.message);
        res.status(500).json({ error: "Failed to submit support ticket." });
    }
});

app.get('/api/tickets', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: "Unauthorized access" });

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role === 'CLIENT') return res.status(403).json({ error: "Restricted clearance." });

        const tickets = await prisma.ticket.findMany({
            orderBy: { createdAt: 'desc' },
            include: {
                client: { select: { fullName: true, email: true } },
                project: { select: { title: true } }
            }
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

    try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role === 'CLIENT') return res.status(403).json({ error: "Restricted clearance." });

        const { id } = req.params;
        const { status } = req.body;

        const updatedTicket = await prisma.ticket.update({
            where: { id },
            data: { status }
        });
        res.json({ success: true, ticket: updatedTicket });
    } catch (err) {
        console.error("[BACKEND] ❌ Ticket Update Error:", err.message);
        res.status(500).json({ error: "Failed to update support ticket." });
    }
});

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

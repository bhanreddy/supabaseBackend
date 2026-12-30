import { enabledReleaseModules } from './config/compatibilityRelease.js';
import { assertIsolatedTestDatabase } from './utils/testDatabaseGuard.js';
import staffProfileCompletionRouter from './routes/staffProfileCompletionRoutes.js';
import { avatarProvider, avatarConfiguration } from './services/avatarObjectStore.js';
import { imageProvider, imageConfiguration } from './services/images/imagePolicy.js';
import { checkImageSchema } from './services/images/imageSchema.js';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import cors from 'cors';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { aiLimiter, authLimiter, notifyLimiter, transportLocationLimiter, apiLimiter } from './middleware/rateLimiter.js';
import config from './config/env.js';
import logger from './utils/logger.js';
// Accept self-signed certificates in local development
if (!config.isProduction) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}
import { identifyUser, requireAuth } from './middleware/auth.js';
import { curriculumTenantGuard } from './middleware/curriculumTenantGuard.js';
import { createTextbookClassroomRouter } from './routes/textbookClassroomRoutes.js';
import { resolveActiveContext } from './middleware/activeContext.js';
import { resolveStaffPortalAccess } from './middleware/staffPortalAccess.js';
import { requireSchoolId } from './middleware/schoolId.js';
import { auditLogger } from './middleware/audit.js';
import { redactAnalyticsUrl } from './utils/analyticsPrivacy.js';
import { errorHandler } from './utils/asyncHandler.js';
import { sendSuccess } from './utils/apiResponse.js';
import sql from './db.js';
import { startSupportNotificationOutboxWorker, stopSupportNotificationOutboxWorker } from './services/supportNotificationOutboxService.js';
import whatsappRouter, { whatsappWebhookRouter } from './routes/whatsappRoutes.js';
import nexCoinsRouter, { nexCoinsFinanceRouter, nexCoinsWebhookRouter, startNexCoinsWorker } from './routes/nexCoinsRoutes.js';
import { NEX_COINS_ADMIN_PATH, NEX_COINS_FINANCE_PATH, NEX_COINS_WEBHOOK_PATH, requireNexCoinsRollout } from './services/nexCoins/config.js';
import { startWhatsAppWorker, stopWhatsAppWorker } from './services/whatsappService.js';
import { startVisitorOverstayWorker, stopVisitorOverstayWorker } from './services/visitorOverstayService.js';
import { startCalendarReminderWorker, stopCalendarReminderWorker } from './services/calendarNotificationService.js';
import { startContentPublishWorker, stopContentPublishWorker } from './services/content/contentSchedulerService.js';
import {
    startTransportJobs,
    stopTransportJobs,
    getOptionalJobStatus,
    isTransportJobsReady,
    isDiaryDigestJobsReady,
} from './services/transportJobService.js';

const app = express();
const port = config.port;
const releaseModules = enabledReleaseModules();
const copilotEnabled = releaseModules.has('school_copilot');
const prototypeEnabled = !config.isProduction && releaseModules.has('curriculum_v2') && process.env.SCHOOLIMS_LEARNING_PROTOTYPE_ENABLED === 'true';
if (prototypeEnabled) assertIsolatedTestDatabase(config.databaseUrl, { NODE_TEST_CONTEXT: 'learning-prototype' });
if (copilotEnabled && process.env.SIC_ENABLED !== 'true') throw new Error('Set SIC_ENABLED=true before enabling school_copilot');

// Install CORS before health routes, rate limiters, and every other middleware
// that can finish a request. Otherwise early 429/5xx responses are unreadable
// to the web app even when normal API responses have the correct header.
if (config.cors.managedByCatalyst) {
    // Catalyst injects origin and credentials headers for Authorized Domains.
    // Preserve browser access to API metadata without duplicating those headers.
    app.use((_req, res, next) => {
        res.setHeader('Access-Control-Expose-Headers', 'Retry-After,X-Request-Id,Request-Id');
        next();
    });
} else {
    app.use(cors({
        origin: (origin, cb) => {
            const allow = config.cors.allowedOrigins;
            if (!allow || allow.length === 0) {
                // Default to permissive (echo the origin back) if not configured
                return cb(null, origin || true);
            }
            if (allow.includes('*')) return cb(null, true);
            if (!origin) return cb(null, true); // server-to-server / curl
            return cb(null, allow.includes(origin));
        },
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
        allowedHeaders: [
            'Content-Type',
            'Authorization',
            'authorization-refresh',
            'x-request-id',
            'Idempotency-Key',
            'Accept',
            'X-School-Id',
            'X-Device-Id',
            'X-Active-Context',
            'X-Staff-Portal-Id',
            'X-Device-Public-Key',
            'X-Device-Session-Key',
            'X-Device-Proof-Timestamp',
            'X-Device-Proof-Nonce',
            'X-Device-Proof',
        ],
        exposedHeaders: ['Retry-After', 'X-Request-Id', 'Request-Id'],
        credentials: true,
    }));
}

// Lightweight liveness probe — exempt from all rate limiting and auth middleware
app.get('/api/v1/ping', (req, res) => res.json({ ok: true }));
app.get('/api/v1/healthz', (_req, res) => res.json({ ok: true, uptime: process.uptime(), avatar_storage: avatarProvider(), image_storage: imageProvider(),
    ...(imageProvider() === 'r2' ? { image_delivery: imageConfiguration().publicBase } : {}),
    ...(avatarProvider() === 'r2' ? { avatar_delivery: avatarConfiguration().publicBase } : {}) }));
const backgroundWorkersEnabled = process.env.SCHOOLIMS_BACKGROUND_WORKERS_ENABLED !== 'false';
let draining = false;

app.get('/api/v1/readyz', async (_req, res) => {
    if (draining) return res.status(503).json({ ok: false });
    try {
        await sql`SELECT 1`;
        if (imageProvider() === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') await checkImageSchema(sql);
        const transport = !backgroundWorkersEnabled || isTransportJobsReady() ? 'ready' : 'starting';
        const diary = !backgroundWorkersEnabled || isDiaryDigestJobsReady() ? 'ready' : 'starting';
        const ok = transport === 'ready' && diary === 'ready';
        return res.status(ok ? 200 : 503).json({
            ok, database: 'connected', transport_jobs: transport, diary_digest_jobs: diary,
            ...getOptionalJobStatus(), avatar_storage: avatarProvider(), image_storage: imageProvider(),
            ...(imageProvider() === 'r2' ? { image_delivery: imageConfiguration().publicBase } : {}),
            ...(avatarProvider() === 'r2' ? { avatar_delivery: avatarConfiguration().publicBase } : {}),
        });
    } catch {
        return res.status(503).json({ ok: false, database: 'unavailable' });
    }
});

// Security Middleware
// Chain is: client → Cloudflare Worker (sets X-Forwarded-For = CF-Connecting-IP)
// → Cloud Run (appends its caller IP). `true` takes the leftmost XFF entry (the
// real client the Worker stamped) regardless of how many hops Cloud Run adds, so
// req.ip / rate-limit IP keying / logs reflect the actual client.
if (avatarProvider() === 'r2') avatarConfiguration();
if (imageProvider() === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') imageConfiguration();
if (imageProvider() === 'r2') {
    if (avatarProvider() !== 'r2') throw new Error('Enable AVATAR_STORAGE_PROVIDER=r2 with IMAGE_STORAGE_PROVIDER=r2');
}
app.set('trust proxy', true);
app.use(helmet({
    // Relax cross-origin policies so browser fetch (Expo Web) can reach the API
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginOpenerPolicy: config.isProduction ? undefined : false,
    crossOriginEmbedderPolicy: config.isProduction ? undefined : false,
}));
app.disable('x-powered-by');

// Stricter rate limits for high-cost paths (run before the global /api limiter)
// Limiters are defined in middleware/rateLimiter.js with JWT-aware key generation.
app.use('/api/v1/ai', aiLimiter);
app.use('/api/v1/auth', authLimiter);
app.use('/api/v1/admin/notifications', notifyLimiter);
app.use((req, res, next) => {
    if (req.method === 'POST' && (
        req.path === '/api/v1/fees/remind' ||
        req.path === '/api/v1/defaulters/remind'
    )) {
        return notifyLimiter(req, res, next);
    }
    next();
});
app.use((req, res, next) => {
    if (req.method === 'POST' && /^\/api\/v1\/transport\/buses\/[^/]+\/locations?(?:\/batch)?\/?$/i.test(req.path)) {
        return transportLocationLimiter(req, res, next);
    }
    next();
});

// Global rate limiter — per-user (JWT) keying, falls back to IP for unauthed routes
app.use('/api/', apiLimiter);

app.use('/api/v1/webhooks/whatsapp', whatsappWebhookRouter);
app.use(NEX_COINS_WEBHOOK_PATH, requireNexCoinsRollout, nexCoinsWebhookRouter);
app.use(NEX_COINS_FINANCE_PATH, requireNexCoinsRollout, nexCoinsFinanceRouter);
app.use(NEX_COINS_ADMIN_PATH, requireNexCoinsRollout, express.json({ limit: '8kb' }));

// Structured HTTP logging + request id
app.use(pinoHttp({
    logger,
    genReqId: (req, res) => {
        const headerId = req.headers['x-request-id'] || req.headers['request-id'];
        const id = (Array.isArray(headerId) ? headerId[0] : headerId) || `req_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        res.setHeader('x-request-id', id);
        return id;
    },
    // Only log essential request info (no giant header dumps)
    serializers: {
        req(req) {
            return {
                method: req.method,
                url: redactAnalyticsUrl(req.url),
            };
        },
        res(res) {
            return {
                statusCode: res.statusCode,
            };
        },
    },
    // Custom success / error messages
    customSuccessMessage(req, res) {
        const status = res.statusCode;
        const icon = status < 300 ? '✅' : status < 400 ? '↪️' : '⛔';
        const tag  = status < 400 ? 'OK' : 'FAIL';
        const ms   = res[Symbol.for('pino-http.startTime')]
            ? `${Date.now() - res[Symbol.for('pino-http.startTime')]}ms`
            : '';
        return `${icon} ${req.method.padEnd(7)} ${status} │ ${redactAnalyticsUrl(req.url)}${ms ? `  (${ms})` : ''}`;
    },
    customErrorMessage(req, res, err) {
        return `💥 ${req.method.padEnd(7)} ${res.statusCode} │ ${redactAnalyticsUrl(req.url)}  ▸ ${err.message}`;
    },
    // Custom log level based on status code
    customLogLevel(req, res, err) {
        if (res.statusCode >= 500 || err) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
    },
    // Skip logging noisy health-check polls
    autoLogging: {
        ignore: (req) => req.url === '/api/v1/healthz',
    },
}));

// Middleware
app.use(compression());
app.use(cookieParser());
app.use('/api/v1/curriculum/authoring', express.json({ limit: '4mb' }));
app.use('/api/v1/curriculum/authoring', (err, req, res, next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ success: false, code: 'CONTENT_TOO_LARGE', error: 'Chapter payload exceeds 4 MB. Store asset bytes in the asset library.' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ success: false, code: 'INVALID_REQUEST', error: 'Invalid JSON document' });
    next(err);
});
if (copilotEnabled) {
    const compilerBodyPaths = /^\/api\/v1\/intelligence\/(?:query|conversations|feedback)(?:\/|$)/i;
    app.use(compilerBodyPaths, express.json({ limit: '4kb' }));
    app.use(compilerBodyPaths, (err, _req, res, next) => {
        if (err?.type === 'entity.too.large') return res.status(413).json({ version: '1.0', code: 'INVALID_REQUEST', error: 'Request is too large' });
        if (err?.type === 'entity.parse.failed') return res.status(400).json({ version: '1.0', code: 'INVALID_REQUEST', error: 'Invalid JSON document' });
        return next(err);
    });
}
app.use('/api/v1/omr', express.json({ limit: '12mb' }));
app.use(express.json({ limit: config.bodyLimit }));

// Student Learning Journey Prototype Static Web App (Public Preview)
if (prototypeEnabled) {
    app.use('/prototype', express.static(path.join(__dirname, 'public/prototype')));
}

// Auth & Audit Middleware (Global)
app.get('/q/:code', smartLanding);
app.use(identifyUser);
app.use(resolveActiveContext);
app.use(resolveStaffPortalAccess);
app.use(requireSchoolId);
app.use(auditLogger);


// Import routes
import authRouter from './routes/authRoutes.js';
import studentsRouter from './routes/studentsRoutes.js';
import studentLoginQrRouter from './routes/studentLoginQrRoutes.js';
import roleLoginQrRouter from './routes/roleLoginQrRoutes.js';
import libraryRouter from './routes/libraryRoutes.js';
import studentDashboardRouter from './routes/studentDashboardRoutes.js';
import studentLearningRouter from './routes/studentLearningRoutes.js';
import teachersRouter from './routes/teachersRoutes.js';
import staffRouter from './routes/staffRoutes.js';
import staffRollNumberRouter from './routes/staffRollNumberRoutes.js';
import userRoutes from './routes/userRoutes.js';
import academicsRouter from './routes/academicsRoutes.js';
import attendanceRouter from './routes/attendanceRoutes.js';
import feesRouter from './routes/feesRoutes.js';
import resultsRouter from './routes/resultsRoutes.js';
import hallTicketRouter from './routes/hallTicketRoutes.js';
import complaintsRouter from './routes/complaintsRoutes.js';
import noticesRouter from './routes/noticesRoutes.js';
import leavesRouter from './routes/leavesRoutes.js';
import diaryRouter from './routes/diaryRoutes.js';
import smartDiaryRouter from './routes/smartDiaryRoutes.js';
import timetableRouter from './routes/timetableRoutes.js';
import substitutionRouter from './routes/substitutionRoutes.js';
import studentPortfolioRouter from './routes/studentPortfolioRoutes.js';
import adminStudentPortfolioRouter from './routes/adminStudentPortfolioRoutes.js';
import transportRouter from './routes/transportRoutes.js';
import transportFeeRouter from './routes/transportFeeRoutes.js';
import transportImportRouter from './routes/transportImportRoutes.js';
import hostelRouter from './routes/hostelRoutes.js';
import eventsRouter from './routes/eventsRoutes.js';
import calendarRouter from './routes/calendarRoutes.js';
import lmsRouter from './routes/lmsRoutes.js';
import { adminMediaRouter, mediaRouter, smartLanding } from './routes/mediaRoutes.js';
import adminRouter from './routes/adminRoutes.js';
import actionCenterRouter from './routes/actionCenterRoutes.js';
import auditExplorerRouter from './routes/auditExplorerRoutes.js';
import studentDocumentRouter from './routes/studentDocumentRoutes.js';
import syllabusRouter from './routes/syllabusRoutes.js';
import udiseRouter from './routes/udiseRoutes.js';
import supportTicketRouter from './routes/supportTicketRoutes.js';
import transportSafetyRouter from './routes/transportSafetyRoutes.js';
import staffAttendanceV2Router from './routes/staffAttendanceV2Routes.js';
import notificationRouter from './routes/notificationRoutes.js';
import privacyRouter from './routes/privacyRoutes.js';
import aiRouter from './routes/aiRoutes.js';
import analyticsRouter from './routes/analyticsRoutes.js';
import adminAnalyticsRouter from './routes/adminAnalyticsRoutes.js';
import adminNotificationRoutes from './routes/adminNotificationRoutes.js';
import invoicesRouter from './routes/invoicesRoutes.js';
import certificatesRouter from './routes/certificatesRoutes.js';
import expensesRouter from './routes/expensesRoutes.js';
import refundRouter from './routes/refundRoutes.js';
import approvalRouter from './routes/approvalRoutes.js';
import payrollRouter from './routes/payrollRoutes.js';
import logRouter from './routes/logRoutes.js';
import schoolSettingsRouter from './routes/schoolSettingsRoutes.js';
import schoolRouter from './routes/schoolRoutes.js';
import settingsUpiRouter from './routes/settingsUpiRoutes.js';
import referenceRouter from './routes/referenceRoutes.js';
import dcgdRouter from './routes/dcgdRoutes.js';
import contentRouter from './routes/contentRoutes.js';
import academicYearUpgradeRouter from './routes/academicYearUpgradeRoutes.js';
import defaulterRouter from './routes/defaulterRoutes.js';
import appRouter from './routes/appRoutes.js';
import paperforgeRouter from './routes/paperforge.routes.js';
import paymentRouter from './routes/paymentRoutes.js';
import subscriptionRouter from './routes/subscriptionRoutes.js';
import meRouter from './routes/meRoutes.js';
import omrRouter from './routes/omrRoutes.js';
import messagesRouter from './routes/messagesRoutes.js';
import parentVisitRouter from './routes/parentVisitRoutes.js';
import websiteGalleryRouter from './routes/websiteGalleryRoutes.js';
import schoolStoriesRouter from './routes/schoolStoriesRoutes.js';
import schoolHeroSlidesRouter from './routes/schoolHeroSlidesRoutes.js';
import popupRouter from './routes/popupRoutes.js';
import adminPopupRouter from './routes/adminPopupRoutes.js';
import finesRouter from './routes/finesRoutes.js';
import visitorManagementRouter from './routes/visitorManagementRoutes.js';
import academicPlannerRouter from './routes/academicPlannerRoutes.js';
import admissionRouter from './routes/admissionRoutes.js';
import anecdoteRouter from './routes/anecdoteRoutes.js';
import intelligenceRouter from './routes/intelligenceRoutes.js';
import feeDueSlipsRouter from './routes/feeDueSlipsRoutes.js';
import interventionRouter from './routes/interventionRoutes.js';
import featureAccessRouter from './routes/featureAccessRoutes.js';
import curriculumAuthoringRouter from './routes/curriculumAuthoringRoutes.js';
import curriculumPublishedReadRouter from './routes/curriculumPublishedReadRoutes.js';
import fluencyRouter from './routes/fluencyRoutes.js';
import curriculumDomainRouter from './routes/curriculumDomainRoutes.js';
import curriculumV1Router from './routes/curriculumV1Routes.js';
import curriculumImportRouter from './routes/curriculumImportRoutes.js';
import curriculumCommandCenterRouter from './routes/curriculumCommandCenterRoutes.js';
import questionBankRouter from './routes/questionBankRoutes.js';
import remediationRouter from './routes/remediationRoutes.js';
import contentAssetRouter from './routes/contentAssetRoutes.js';
import syncRouter from './routes/syncRoutes.js';
import curriculumAnalyticsRouter from './routes/curriculumAnalyticsRoutes.js';
import { enforceFeatureAccess } from './middleware/enforceFeatureAccess.js';
import { requireFeature } from './middleware/requireFeature.js';
import { schoolFeaturePolicy } from './middleware/schoolFeaturePolicy.js';

// Health check endpoint (requires school_id per multi-tenant contract)
app.get('/api/v1/health', async (req, res) => {
    try {
        // Check DB connectivity
        await sql`SELECT 1`;
        if (imageProvider() === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') await checkImageSchema(sql);
        sendSuccess(res, req.schoolId, {
            status: 'healthy',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            database: 'connected'
        });
    } catch (error) {
        res.status(503).json({
            status: 'unhealthy',
            timestamp: new Date().toISOString(),
            error: 'Database connection failed'
        });
    }
});

// Root route
app.get('/', (req, res) => {
    res.json({
        message: 'School Management System API',
        version: '2.0.0',
        endpoints: {
            auth: '/api/v1/auth',
            admin: '/api/v1/admin',
            students: '/api/v1/students',
            staff: '/api/v1/staff',
            users: '/api/v1/users',
            academics: '/api/v1/academics',
            attendance: '/api/v1/attendance',
            fees: '/api/v1/fees',
            results: '/api/v1/results',
            complaints: '/api/v1/complaints',
            notices: '/api/v1/notices',
            leaves: '/api/v1/leaves',
            diary: '/api/v1/diary',
            timetable: '/api/v1/timetable',
            substitutions: '/api/v1/substitutions',
            transport: '/api/v1/transport',
            hostel: '/api/v1/hostel',
            events: '/api/v1/events',
            lms: '/api/v1/lms',
            invoices: '/api/v1/invoices',
            certificates: '/api/v1/certificates',
            health: '/api/v1/health',
            messages: '/api/v1/messages',
            popups: '/api/v1/popups'
        }
    });
});

// API v1 Routes
app.use(schoolFeaturePolicy);
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/student-login-qr', studentLoginQrRouter);
app.use('/api/v1/role-login-qr', roleLoginQrRouter);
app.use('/api/v1/library', libraryRouter);
app.use('/api/v1/students/documents', studentDocumentRouter);
app.use('/api/v1/students', studentsRouter);
app.use('/api/v1/student', studentDashboardRouter);
// The demo uses fixture students and is excluded from the production app.
if (prototypeEnabled) {
    app.use('/api/v1/student', studentLearningRouter);
}
app.use('/api/v1/teachers', teachersRouter);
// Must precede /staff because staffRouter has a GET /:id catch-all.
app.use('/api/v1/staff/student-portfolio', studentPortfolioRouter);
app.use('/api/v1/staff/roll-numbers', staffRollNumberRouter);
app.use('/api/v1/staff/profile-completion', staffProfileCompletionRouter);
app.use('/api/v1/staff', staffRouter);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/academics', academicsRouter);
app.use('/api/v1/academics', academicPlannerRouter);
// Student feature flags. requireFeature() is role-scoped (gates the STUDENT role
// only) so it is safe at these shared router mounts — staff/admin/accounts pass
// through untouched. Data-bearing features whose endpoints live in a shared
// multi-purpose router (quick.science_projects on contentRouter, quick.profile,
// home.academic_advisor) are gated at the endpoint level inside those routers.
app.use('/api/v1/attendance/v2', staffAttendanceV2Router);
app.use('/api/v1/attendance', requireFeature('home.todays_snapshot'), attendanceRouter);
app.use('/api/v1/fees', requireFeature('nav.fees'), feesRouter);
app.use('/api/v1/fee-due-slips', feeDueSlipsRouter);
app.use('/api/v1/hall-tickets', requireFeature('nav.results'), hallTicketRouter);
app.use('/api/v1/fines', finesRouter);
app.use('/fines', finesRouter);
const resultsFeatureGuard = requireFeature('nav.results');
const examTimetableFeatureGuard = requireFeature('nav.time_table');
app.use(
    '/api/v1/results',
    (req, res, next) => (
        req.path.startsWith('/exam-timetable/')
            ? examTimetableFeatureGuard(req, res, next)
            : resultsFeatureGuard(req, res, next)
    ),
    resultsRouter
);
app.use('/api/v1/complaints', requireFeature('quick.complaints'), complaintsRouter);
app.use('/api/v1/notices', requireFeature('quick.announcements'), noticesRouter);
app.use('/api/v1/leaves', leavesRouter);
app.use('/api/v1/diary/smart', requireFeature('topbar.diary'), smartDiaryRouter);
app.use('/api/v1/diary', requireFeature('topbar.diary'), diaryRouter);
app.use('/api/v1/timetable', requireFeature('nav.time_table'), timetableRouter);
app.use('/api/v1/substitutions', substitutionRouter);
app.use('/api/v1/transport', transportSafetyRouter);
app.use('/api/v1/transport', requireFeature('quick.transport'), transportImportRouter);
app.use('/api/v1/transport', requireFeature('quick.transport'), transportFeeRouter);
app.use('/api/v1/transport', requireFeature('quick.transport'), transportRouter);
app.use('/api/v1/hostel', requireFeature('quick.hostel'), hostelRouter);
app.use('/api/v1/events', eventsRouter);
app.use('/api/v1/calendar', calendarRouter);
app.use('/api/v1', websiteGalleryRouter);
app.use('/api/v1', schoolStoriesRouter);
app.use('/api/v1', schoolHeroSlidesRouter);
app.use('/api/v1/popups', popupRouter);
app.use('/api/v1/admin/popups', adminPopupRouter);
app.use('/api/v1/admin/whatsapp', whatsappRouter);
app.use(NEX_COINS_ADMIN_PATH, nexCoinsRouter);
app.use('/api/v1/admin', adminRouter);
app.use('/api/v1/lms', requireFeature('topbar.lms'), lmsRouter);
app.use('/api/v1/notifications', notificationRouter);
app.use('/api/v1/privacy', privacyRouter);
app.use('/api/v1/ai', requireFeature('menu.ai_doubt_assist'), aiRouter);
app.use('/api/v1/analytics', analyticsRouter);
app.use('/api/v1/admin/action-center', actionCenterRouter);
app.use('/api/v1/admin/audit-explorer', auditExplorerRouter);
app.use('/api/v1/audit-explorer', auditExplorerRouter);
app.use('/api/v1/syllabus', syllabusRouter);
app.use('/api/v1/udise', udiseRouter);
app.use('/api/v1/support', supportTicketRouter);
app.use('/api/v1/admin/analytics', adminAnalyticsRouter);
app.use('/api/v1/admin/notifications', adminNotificationRoutes);
app.use('/api/v1/admin/parent-visits', parentVisitRouter);
app.use('/api/v1/admin/student-portfolio', adminStudentPortfolioRouter);
app.use('/api/v1/admin/academic-year', academicYearUpgradeRouter);
app.use('/api/v1/defaulters', defaulterRouter);
app.use('/api/v1/invoices', invoicesRouter);
app.use('/api/v1/certificates', certificatesRouter);
app.use('/api/v1/expenses', expensesRouter);
app.use('/api/v1/refunds', refundRouter);
app.use('/api/v1/approvals', approvalRouter);
app.use('/api/v1/payroll', payrollRouter);
app.use('/api/v1/log', logRouter);
app.use('/api/v1/school-settings', schoolSettingsRouter);
app.use('/api/v1/schools', schoolRouter);
app.use('/api/v1/dcgd', requireFeature('menu.dcgd'), dcgdRouter);
app.use('/api/v1/content', contentRouter);
app.use('/api/v1/settings', settingsUpiRouter);
app.use('/api/settings', settingsUpiRouter);
app.use('/api/v1/reference', referenceRouter);
app.use('/api/v1/app', appRouter);
app.use('/api/v1/admin/subscription', subscriptionRouter);
app.use('/api/v1/me', meRouter);
app.use('/api/v1/paperforge', paperforgeRouter);
app.use('/api/v1/messages', requireFeature('comm.messenger'), messagesRouter);
app.use('/api/v1/sync', syncRouter);
// Payment Gateway (Phase 2) — credential-save path. school_id is JWT-derived
// (paths are in middleware/schoolId.js -> JWT_SCHOOL_ID_PATHS).
app.use('/api/v1/admin/payments', paymentRouter);
app.use('/api/v1/visitor-management', visitorManagementRouter);
app.use('/api/v1/admissions', admissionRouter);
app.use('/api/v1/anecdotes', anecdoteRouter);
app.use('/api/anecdotes', anecdoteRouter);
if (copilotEnabled) {
    const { createCompilerRouter } = await import('./routes/intelligenceCompilerRoutes.js');
    const { statementTimeoutMs } = await import('./dist/intelligenceCompiler/planner.js');
    const { openAILanguageProvider } = await import('./dist/intelligenceCompiler/languageAssistance.js');
    const { sarvamTeluguProvider } = await import('./dist/intelligenceCompiler/teluguVoice.js');
    const sicLanguageKey = process.env.SIC_OPENAI_API_KEY?.trim();
    const sicSarvamKey = process.env.SIC_SARVAM_API_KEY?.trim() || process.env.SARVAM_API_KEY?.trim();
    app.use('/api/v1/intelligence', createCompilerRouter({
        transaction: (run) => sql.begin(async (tx) => {
            await tx`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`;
            await tx`SET LOCAL lock_timeout = '250ms'`;
            return run({ query: (text, parameters = []) => tx.unsafe(text, parameters) });
        }),
    }, {
        languageProvider: process.env.SIC_LANGUAGE_ASSISTANCE_ENABLED === 'true' && sicLanguageKey
            ? openAILanguageProvider(sicLanguageKey) : undefined,
        teluguVoiceProvider: process.env.SIC_TELUGU_VOICE_ENABLED === 'true' && sicSarvamKey
            ? sarvamTeluguProvider(sicSarvamKey) : undefined,
        androidWhisper: process.env.SIC_ANDROID_WHISPER_ENABLED === 'true',
    }));
}
app.use('/api/v1/intelligence', intelligenceRouter);
app.use('/api/intelligence', intelligenceRouter);
app.use('/api/v1/interventions', interventionRouter);
app.use('/api/interventions', interventionRouter);
app.use('/api/v1/omr', enforceFeatureAccess('omr_scanner'), omrRouter);
if (releaseModules.has('curriculum_v2')) {
    app.use('/api/v1/curriculum/authoring/media', adminMediaRouter);
    app.use('/api/v1/curriculum/authoring', curriculumAuthoringRouter);
}
app.use('/api/v1/media', mediaRouter);
app.use('/api/v1/curriculum', createTextbookClassroomRouter(sql,{guards:[requireAuth,curriculumTenantGuard]}));
app.use('/api/v1/curriculum/published', curriculumPublishedReadRouter);
app.use('/api/v1/fluency', fluencyRouter);
app.use('/api/v1/curriculum/analytics', curriculumAnalyticsRouter);
app.use('/api/v1/curriculum/import', curriculumImportRouter);
app.use('/api/v1', curriculumV1Router);
app.use('/api/v1/curriculum', enforceFeatureAccess('curriculum_v2'), curriculumDomainRouter);
app.use('/api/v1/management/curriculum', curriculumCommandCenterRouter);
app.use('/api/v1/question-bank', questionBankRouter);
app.use('/api/v1/remediation', remediationRouter);
app.use('/api/v1/content', contentAssetRouter);
app.use('/api/v1/feature-access', featureAccessRouter);

// Legacy routes (for backward compatibility)
app.use('/students/documents', studentDocumentRouter);
app.use('/students', studentsRouter);
app.use('/teachers', teachersRouter);
app.use('/staff', staffRouter);
app.use('/users', userRoutes);
app.use('/academics', academicsRouter);

// 404 Handler
app.use((req, res) => {
    res.status(404).json({ error: 'Not Found', path: req.path });
});

// Global Error Handler
app.use((err, req, res, next) => {
    const isSchedulingConflict =
        typeof err.message === 'string' && /^(Teacher|Room) Collision:/.test(err.message);

    if (isSchedulingConflict) {
        req.log?.warn({ err: err.message }, `⛔ ${req.method} ${redactAnalyticsUrl(req.url)} — scheduling conflict`);
    } else {
        req.log?.error({ err: err.message, stack: err.stack }, `❌ ${req.method} ${redactAnalyticsUrl(req.url)} — Unhandled error`);
    }

    // Call the original errorHandler utility
    errorHandler(err, req, res, next);
});

// Prevent silent failures; let process manager restart in production
process.on('unhandledRejection', (reason) => {
    logger.error({ reason: reason?.message || reason }, '⚠️  Unhandled Promise Rejection');
    if (config.isProduction) process.exit(1);
});
process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message }, '💥 Uncaught Exception — shutting down');
    process.exit(1);
});

// ── ANSI helpers ─────────────────────────────────────────────────────
const c = {
    reset:   '\x1b[0m',
    bold:    '\x1b[1m',
    dim:     '\x1b[2m',
    italic:  '\x1b[3m',
    underline:'\x1b[4m',
    // Foreground
    black:   '\x1b[30m',
    red:     '\x1b[31m',
    green:   '\x1b[32m',
    yellow:  '\x1b[33m',
    blue:    '\x1b[34m',
    magenta: '\x1b[35m',
    cyan:    '\x1b[36m',
    white:   '\x1b[37m',
    gray:    '\x1b[90m',
    // Background
    bgBlack: '\x1b[40m',
    bgRed:   '\x1b[41m',
    bgGreen: '\x1b[42m',
    bgYellow:'\x1b[43m',
    bgBlue:  '\x1b[44m',
    bgMagenta:'\x1b[45m',
    bgCyan:  '\x1b[46m',
    bgWhite: '\x1b[47m',
};

const server = app.listen(port);
const stopNexCoinsWorker = backgroundWorkersEnabled ? startNexCoinsWorker() : () => {};
if (backgroundWorkersEnabled) {
    startSupportNotificationOutboxWorker();
    startWhatsAppWorker();
    startVisitorOverstayWorker();
    startCalendarReminderWorker();
    startContentPublishWorker();
    setImmediate(() => {
        if (!draining) void startTransportJobs().catch((error) => {
            logger.error({ error }, 'Failed to start scheduled job workers');
        });
    });
}

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        logger.fatal(
            { port, err: err.message },
            `Port ${port} is already in use — another server instance may still be running. Stop it (e.g. lsof -i :${port}) and try again.`,
        );
    } else {
        logger.fatal({ port, err: err.message }, 'Failed to start HTTP server');
    }
    process.exit(1);
});

server.on('listening', async () => {
    // ── Perform DB health check FIRST (this may trigger noisy logs) ──
    let dbOk = false;
    try {
        await sql`SELECT 1`;
        if (imageProvider() === 'r2' || process.env.IMAGE_STORAGE_REGISTRY_ENABLED === 'true') await checkImageSchema(sql);
        dbOk = true;
    } catch (error) {
        logger.error({ error: error.message }, '❌ Database connection failed at startup');
    }

    // ── Build the entire banner in a buffer, then flush once ─────────
    const W = 60; // inner width (between the two border chars)
    const hr  = '─'.repeat(W);
    const dhr = '━'.repeat(W);

    const pad = (text, w = W) => {
        const visible = text.replace(/\x1b\[[0-9;]*m/g, ''); // strip ANSI for length
        const remaining = w - visible.length;
        const left = Math.floor(remaining / 2);
        const right = remaining - left;
        return ' '.repeat(Math.max(left, 0)) + text + ' '.repeat(Math.max(right, 0));
    };

    const row = (content) => `${c.cyan}│${c.reset}${content}${c.cyan}│${c.reset}`;

    const kvRow = (icon, label, value, valueColor = c.white) => {
        const strVal = String(value);
        const left = `  ${icon} ${c.white}${label}${c.reset}`;
        const right = `${valueColor}${c.bold}${strVal}${c.reset}`;
        // visible length of left = 2 + icon(1) + 1 + label.length = 4 + label.length
        // visible length of right = strVal.length
        const leftVisible = 4 + label.length;
        const rightVisible = strVal.length;
        const gap = W - leftVisible - rightVisible;
        return row(`${left}${' '.repeat(Math.max(gap, 1))}${right}`);
    };

    const now = new Date();
    const ts = now.toLocaleTimeString('en-GB', { hour12: false });
    const uptime = process.uptime();
    const uptimeStr = uptime < 60 ? `${uptime.toFixed(1)}s` : `${(uptime / 60).toFixed(1)}m`;

    const logo = [
        `${c.bold}${c.cyan} ███╗   ██╗███████╗██╗  ██╗${c.magenta}███████╗██╗   ██╗██████╗ ${c.yellow}██╗   ██╗███████╗${c.reset}`,
        `${c.bold}${c.cyan} ████╗  ██║██╔════╝╚██╗██╔╝${c.magenta}██╔════╝╚██╗ ██╔╝██╔══██╗${c.yellow}██║   ██║██╔════╝${c.reset}`,
        `${c.bold}${c.cyan} ██╔██╗ ██║█████╗   ╚███╔╝ ${c.magenta}███████╗ ╚████╔╝ ██████╔╝${c.yellow}██║   ██║███████╗${c.reset}`,
        `${c.bold}${c.cyan} ██║╚██╗██║██╔══╝   ██╔██╗ ${c.magenta}╚════██║  ╚██╔╝  ██╔══██╗${c.yellow}██║   ██║╚════██║${c.reset}`,
        `${c.bold}${c.cyan} ██║ ╚████║███████╗██╔╝ ██╗${c.magenta}███████║   ██║   ██║  ██║${c.yellow}╚██████╔╝███████║${c.reset}`,
        `${c.bold}${c.cyan} ╚═╝  ╚═══╝╚══════╝╚═╝  ╚═╝${c.magenta}╚══════╝   ╚═╝   ╚═╝  ╚═╝${c.yellow} ╚═════╝ ╚══════╝${c.reset}`,
    ];

    const dbIcon  = dbOk ? `${c.green}●${c.reset}` : `${c.red}●${c.reset}`;
    const dbLabel = dbOk ? 'ONLINE' : 'OFFLINE';
    const dbColor = dbOk ? c.green : c.red;
    const modeColor = config.isProduction ? c.red : c.green;

    const lines = [
        '',
        ...logo,
        `${c.dim}${'─'.repeat(76)}${c.reset}`,
        `${c.cyan}┌${hr}┐${c.reset}`,
        row(pad(`${c.bold}${c.white}v2.0.0${c.reset}  ${c.dim}·${c.reset}  ${c.gray}API Engine${c.reset}  ${c.dim}·${c.reset}  ${c.gray}${ts}${c.reset}`)),
        `${c.cyan}├${hr}┤${c.reset}`,
        row(`${' '.repeat(W)}`),
        kvRow(`${c.cyan}⬡${c.reset}`, 'PORT ·············', String(port), c.cyan),
        kvRow(`${modeColor}◆${c.reset}`, 'MODE ·············', config.nodeEnv.toUpperCase(), modeColor),
        kvRow(`${c.yellow}◈${c.reset}`, 'LOG LEVEL ········', config.logLevel.toUpperCase(), c.yellow),
        kvRow(dbIcon, 'DATABASE ·········', dbLabel, dbColor),
        kvRow(`${c.magenta}◉${c.reset}`, 'UPTIME ···········', uptimeStr, c.magenta),
        row(`${' '.repeat(W)}`),
        `${c.cyan}├${hr}┤${c.reset}`,
        row(pad(`${c.green}${c.bold}✦  SYSTEM READY  ✦${c.reset}`)),
        `${c.cyan}└${hr}┘${c.reset}`,
        '',
    ];

    // Flush the whole banner at once so nothing interrupts it
    process.stdout.write(lines.join('\n') + '\n');

    const host = '127.0.0.1';
    logger.info(
        { port, url: `http://${host}:${port}` },
        'HTTP server listening — keep this terminal open. Press Ctrl+C to stop (SIGINT).'
    );
});

server.on('close', () => {
    logger.warn('HTTP server closed (socket no longer listening)');
});

async function shutdown(signal) {
    if (draining) return;
    draining = true;
    logger.info({ signal }, 'Shutdown initiated');
    const deadline = setTimeout(() => {
        logger.warn({ signal }, 'Shutdown deadline elapsed');
        server.closeAllConnections();
        process.exit(1);
    }, 9000);
    deadline.unref();

    try {
        const httpClosed = new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
        stopSupportNotificationOutboxWorker();
        stopWhatsAppWorker();
        stopNexCoinsWorker();
        stopVisitorOverstayWorker();
        stopCalendarReminderWorker();
        stopContentPublishWorker();
        await Promise.all([httpClosed, stopTransportJobs()]);
        await sql.end({ timeout: 2 });
        clearTimeout(deadline);
        process.exit(0);
    } catch (err) {
        logger.error({ err }, 'Shutdown error');
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

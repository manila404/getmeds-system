require('dotenv').config();
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const errorHandler = require('./middleware/errorHandler');

const authRoutes = require('./routes/auth.routes');
const ordersRoutes = require('./routes/orders.routes');
const financeRoutes = require('./routes/finance.routes');
const dispatchRoutes = require('./routes/dispatch.routes');
const managementRoutes = require('./routes/management.routes');
const notificationsRoutes = require('./routes/notifications.routes');
const adminRoutes = require('./routes/admin.routes');
const inventoryRoutes = require('./routes/inventory.routes');
const testRoutes = require('./routes/test.routes');
const webhookRoutes = require('./routes/webhook.routes');
const customersRoutes = require('./routes/customers.routes');
const syncJobsRoutes = require('./routes/syncJobs.routes');
const cronRoutes = require('./routes/cron.routes');
// Sep 10, 2026: who owns the Sales Orders imported from Zoho — the review
// queue behind services/salespersonMappingService.js.
const salespersonMappingRoutes = require('./routes/salespersonMapping.routes');
// Sep 11, 2026: which divisions each manager covers — see
// services/orderScopeService.js for what the scope actually gates.
const managerScopeRoutes = require('./routes/managerScope.routes');
// Sep 19, 2026: the top-nav search bar (Topbar.jsx) — wired up for the
// first time, see routes/search.routes.js and controllers/search.controller.js.
const searchRoutes = require('./routes/search.routes');
// Sep 22, 2026: streams an attachment straight from Zoho — deliberately
// mounted below WITHOUT requireAuth, same reasoning as webhookRoutes: its
// own signed token is the credential. See attachmentView.routes.js.
const attachmentViewRoutes = require('./routes/attachmentView.routes');

const app = express();

// Sep 29, 2026: gzip all responses — reduces JSON sizes by 60-80%, which is
// the primary lever for staying within Supabase's 5 GB/month egress limit.
// Must sit before every other middleware so every response is compressed
// regardless of which route handles it.
app.use(compression());

// Sep 2, 2026: both branches of this used to `callback(null, true)` — the
// localhost check computed an answer and then allowed everything regardless,
// so any website a logged-in user visited could call this API with their
// cookies. Harmless while the only origin was a laptop; not harmless on a
// public URL.
//
// CORS_ALLOWED_ORIGINS is a comma-separated allowlist. Unset, it falls back to
// local dev origins only, so a deployment that forgets to set it fails closed
// (the frontend breaks loudly) rather than open (everything works, including
// for attackers).
const DEV_ORIGINS = [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

if (!configuredOrigins.length && process.env.NODE_ENV === 'production') {
  console.warn(
    '\n⚠️  CORS_ALLOWED_ORIGINS is not set and NODE_ENV=production.\n' +
      '   Only localhost origins are allowed, so the deployed frontend will be blocked.\n' +
      '   Set it to the frontend URL, e.g. CORS_ALLOWED_ORIGINS=https://orders.getmeds.ph\n'
  );
}

// Oct 2, 2026: kept as a named middleware and exposed (app.corsMiddleware) so
// api/index.js can also answer with CORS headers when the database is down.
const corsMiddleware = cors({
  origin: (origin, callback) => {
    // No Origin header at all: same-origin, curl, Postman, and server-to-server
    // callers such as Zoho's webhook. CORS is a browser mechanism and has
    // nothing to say about these — the webhook is authenticated by
    // ZOHO_WEBHOOK_SECRET, not by its origin.
    if (!origin) return callback(null, true);

    const normalized = origin.replace(/\/+$/, '');
    if (configuredOrigins.includes(normalized)) return callback(null, true);
    if (DEV_ORIGINS.some((re) => re.test(normalized))) return callback(null, true);

    // Refused as "not allowed", not as an error: throwing here surfaces to the
    // browser as an opaque network failure and to the log as a stack trace for
    // something that is a routine, expected rejection.
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
});
app.use(corsMiddleware);
app.corsMiddleware = corsMiddleware;
app.use(express.json());
// Zoho's older Workflow Rule webhook action posts x-www-form-urlencoded
// (key "payload", value a JSON string) instead of raw JSON — parse that too
// so the receiver at /api/webhooks/zoho gets a populated req.body either way.
app.use(express.urlencoded({ extended: true }));

// Health check
app.get('/api/health', async (req, res) => {
  const body = { success: true, message: 'Getmeds API is running', timestamp: new Date().toISOString() };
  // Oct 2, 2026: /api/health?deep=1 also asks the database a trivial question and
  // times it, so an uptime monitor can tell "the app is up" from "the app is up
  // but cannot reach Supabase" — the state that was logging people out. Plain
  // /api/health stays instant and database-free. No secrets are reported.
  if (req.query.deep) {
    const started = Date.now();
    try {
      await require('./db/database').prepare('SELECT 1 AS ok').get();
      body.database = { ok: true, latency_ms: Date.now() - started };
    } catch (err) {
      console.error('[health] database check failed:', err.code || '', err.message);
      return res.status(503).json({ ...body, success: false, database: { ok: false, latency_ms: Date.now() - started } });
    }
  }
  res.json(body);
});

const { requireAuth } = require('./middleware/auth');
const ordersController = require('./controllers/orders.controller');
app.get('/api/products', requireAuth, ordersController.getProducts);
// Full customers admin view (with Zoho-origin tagging + sync-from-zoho) now
// lives at /api/customers via customersRoutes below, replacing the old
// direct route here.

app.use('/api/auth', authRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/dispatch', dispatchRoutes);
// Oct 22, 2026: refund requests for orders already in Zoho (see services/refundRequestService.js).
app.use('/api/refund-requests', require('./routes/refundRequests.routes'));
// Oct 22, 2026: localhost only. Lets the refund walkthrough "do things in Zoho" against the MOCK adapter.
// Never mounted when ZOHO_MODE is live.
if (String(process.env.ZOHO_MODE || 'mock').toLowerCase() === 'mock') {
  app.use('/api/dev-zoho', require('./routes/devZoho.routes'));
}
// Sep 15, 2026: Dispatch's stock announcements (out of stock, back in stock…).
app.use('/api/stock-announcements', require('./routes/stockAnnouncements.routes'));
app.use('/api/management', managementRoutes);
app.use('/api/notifications', notificationsRoutes);
// Dec 4, 2026: the Error log (Admin) — the real problem behind each ERR-XXXXXX reference users are shown.
app.use('/api/admin/error-logs', require('./routes/errorLogs.routes'));
// Dec 6, 2026: org change requests from Heads, approved by Admin (services/orgChangeService.js).
app.use('/api/org-changes', require('./routes/orgChanges.routes'));
app.use('/api/admin', adminRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/attachment-view', attachmentViewRoutes);
// Dec 4, 2026: development only — the local file storage's signed upload/view links (services/localFileStorage.js).
// Mounted only when LOCAL_FILE_STORAGE=true and NODE_ENV is not production; the links' signature is the credential.
if (require('./services/localFileStorage').isEnabled()) app.use('/api/dev-storage', require('./services/localFileStorage').router());
app.use('/api/test', testRoutes);
app.use('/api/customers', customersRoutes);
// Aug 28, 2026: shared polling endpoint for the customers/inventory
// background Quick Sync / Full Resync jobs (see services/syncJobs.js).
app.use('/api/sync-jobs', syncJobsRoutes);
// Sep 3, 2026: the serverless replacement for the two setInterval loops in
// server.js. Vercel never calls app.listen(), so those timers do not exist
// there. Authenticated by CRON_SECRET inside the controller, not requireAuth.
app.use('/api/cron', cronRoutes);
app.use('/api/salesperson-mappings', salespersonMappingRoutes);
app.use('/api/manager-scopes', managerScopeRoutes);
app.use('/api/search', searchRoutes);
// Oct 5, 2026: the KPI page — off unless GETMEDS_KPI_PAGE=true (see routes/kpi.routes.js).
app.use('/api/kpi', require('./routes/kpi.routes'));
// ADMIN OVERVIEW (try-out, Oct 14, 2026): read-only, Admin only. Remove with routes/adminOverview.routes.js if not approved.
app.use('/api/admin-overview', require('./routes/adminOverview.routes'));
// KPI SCORECARD (try-out, Oct 21, 2026): NZSD and HRR from the Zoho invoice copy; off unless GETMEDS_KPI_SCORECARD=true.
app.use('/api/kpi-scorecard', require('./routes/kpiScorecard.routes'));
// Dec 3, 2026: Marketing Activities (MKTG form → email approvals → Zoho Books journals); off unless
// GETMEDS_MARKETING_ACTIVITIES=true. The approval link is mounted WITHOUT requireAuth: its one-time
// token is the credential (routes/maApprovals.routes.js).
app.use('/api/marketing', require('./routes/marketing.routes'));
// Dec 9, 2026: scan to fill (the shared Bishnoi OCR service).
app.use('/api/ocr', require('./routes/ocr.routes'));
app.use('/api/ma-approvals', require('./routes/maApprovals.routes'));

// 404 handler
app.use((req, res) => res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found` } }));

app.use(errorHandler);

module.exports = app;

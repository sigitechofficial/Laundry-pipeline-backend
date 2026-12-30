// The server's .env is the single source of configuration. PM2 keeps the environment a
// process was first started with (and `reload --update-env` only adds to it), so without
// override a stale value there (e.g. an old FIREBASE_DATABASE_URL) silently wins over the
// value the deploy just wrote to .env.
require('dotenv').config({ override: true });
require('./utils/ensureNodeCompat');
// pipeline-smoke-test: 2026-08-04 stage deploy verification
const express = require('express');
const db = require('./models/index');
const cors = require('cors');
const helmet = require('helmet');
const { isDevPrivateLanOrigin } = require('./utils/devCorsOrigin');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const app = express();
const http = require("http");
const redis = require('./redis/redis');
const cookieParser = require('cookie-parser');
const { intilizeSocketFunc } = require('./socket_io');
const {
  getDeployOrOpsToken,
  tokensMatch,
  tokenFromHeaderOrBody,
} = require('./utils/opsToken');
const sensitiveSurfaceGuard = require('./middlewares/sensitiveSurfaceGuard');
// Routers
const customerRouter = require('./routes/customer');
const adminRouter = require('./routes/admin');
const driverRouter = require('./routes/driver');
const agentRouter = require('./routes/agent');
const error = require('./middlewares/error');
const { universalErrorHandler, universalNotFoundHandler, universalAsyncHandler } = require('./middlewares/universalErrorHandler');
const server = http.createServer(app);

// ============================================
// CORS CONFIGURATION
// ============================================
const NGROK_REGEX = /^https:\/\/[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|dev)$/i;

const corsOptions = {
  origin: function (origin, callback) {
    // Allow no origin
    if (!origin) {
      return callback(null, true);
    }
    
    // Allow localhost / loopback on any port (Vite, CRA, etc.)
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }

    // Local Vite on a phone/LAN IP. Dev/test only — never in production.
    if (isDevPrivateLanOrigin(origin)) {
      return callback(null, true);
    }

    // Allowed origins
    const allowedOrigins = [
      'http://localhost:3000',
      'http://localhost:4000',
      'http://localhost:5174',
      'https://stagelaundry.sigisolutions.net',
      'https://prodlaundry.sigisolutions.net',
      'https://main.dwc10i0wbe49w.amplifyapp.com',
      'https://main.d1bc8mk6y6halh.amplifyapp.com',
      'https://laundry-website-itlwfo883-sigitechofficials-projects.vercel.app',
      'https://admin.justdrycleans.com',
      'https://main.d38eb8q6y4vvam.amplifyapp.com',
      'https://www.justdrycleans.com',
      'https://dev.dkuj4lgqcrq22.amplifyapp.com',
      'https://dev.d1l8r4pedzet1t.amplifyapp.com'
    ];
    
    if (allowedOrigins.includes(origin) || NGROK_REGEX.test(origin)) {
      return callback(null, true);
    }

    return callback(new Error('Not allowed by CORS'), false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Cookie',
    'accesstoken',
    'x-access-token',
    'Featureid',
    'featureid',
    'ngrok-skip-browser-warning',
    'Ngrok-Skip-Browser-Warning',
    'X-Ops-Token',
    'x-ops-token',
    'X-DB-Sync-Token',
    'x-db-sync-token',
    'Idempotency-Key',
    'X-FCM-Debug-Secret',
    'X-Health-Probe-Token',
    'X-Deploy-Token',
    'X-Stage-Trigger-Token'
  ],
  exposedHeaders: ['Set-Cookie'],
  optionsSuccessStatus: 200
};

// ============================================
// APPLY MIDDLEWARE IN CORRECT ORDER
// ============================================

// Reverse proxy (Apache/cPanel) — required so rate-limit + helmet see the client IP.
app.set('trust proxy', 1);

// Security headers. CSP off so Swagger UI and admin CORS keep working.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// CORS after helmet so Access-Control-* is not overridden. Dev LAN (192.168.1.16:5174) stays allowed.
app.use(cors(corsOptions));

// 2. Cookie parser
app.use(cookieParser());

// 3. Body parsers — JSON/urlencoded only. Multipart uploads stay on multer (not consumed here).
const JSON_BODY_LIMIT = String(process.env.JSON_BODY_LIMIT || '1mb').trim() || '1mb';
// Stripe webhooks need the raw body for the signature check, so before express.json.
app.post(
  '/webhooks/stripe',
  express.raw({ type: 'application/json', limit: '2mb' }),
  (req, res) => require('./services/stripe/stripeWebhookService').webhookHandler(req, res)
);
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT }));

// Gzip JSON responses (middlewares/compressJsonResponses.js): the apps reach this API
// through Apache at ~250 ms RTT and large board/catalog bodies otherwise cost seconds.
const { compressJsonResponses } = require('./middlewares/compressJsonResponses');
app.use(compressJsonResponses());

// AutoSSL / Let's Encrypt HTTP-01 + cPanel pki-validation (stage/prod safe)
const path = require('path');
const fs = require('fs');
app.get('/.well-known/pki-validation/:file', function (req, res) {
  const filePath = path.join(
    __dirname,
    '.well-known',
    'pki-validation',
    path.basename(req.params.file)
  );
  if (!fs.existsSync(filePath)) {
    return res.status(404).type('text').send('Not found');
  }
  return res.sendFile(filePath);
});
app.get('/.well-known/acme-challenge/:file', function (req, res) {
  const filePath = path.join(
    __dirname,
    '.well-known',
    'acme-challenge',
    path.basename(req.params.file)
  );
  if (!fs.existsSync(filePath)) {
    return res.status(404).type('text').send('Not found');
  }
  return res.sendFile(filePath);
});

// ============================================
// STAGE DEPLOY TRIGGER
// ============================================
// Hosting proxies all HTTP to PM2/Express, so stage-trigger.php never reaches
// PHP. Respond immediately (avoids Apache 502 on long npm), then run deploy
// work in a detached shell. Production keeps using trigger.php (NODE_ENV=production).
function requireStageTriggerToken(req, res) {
  const expected = getDeployOrOpsToken();
  if (!expected) {
    res
      .status(503)
      .type('text')
      .send('Stage trigger disabled. Set OPS_CONTROL_TOKEN (or STAGE_TRIGGER_TOKEN).');
    return false;
  }
  const provided = tokenFromHeaderOrBody(req, {
    headers: ['X-Ops-Token', 'X-Deploy-Token', 'X-Stage-Trigger-Token'],
    bodyKeys: ['opsToken', 'token'],
  });
  if (!tokensMatch(provided, expected)) {
    res.status(401).type('text').send('Unauthorized');
    return false;
  }
  return true;
}

function requireDbSyncToken(req, res) {
  const expected = String(process.env.DB_SYNC_TOKEN || '').trim();
  const provided = tokenFromHeaderOrBody(req, {
    headers: ['x-db-sync-token', 'X-DB-Sync-Token'],
    bodyKeys: ['token', 'dbSyncToken'],
  });
  if (!expected || !tokensMatch(provided, expected)) {
    res.status(401).send('Unauthorized');
    return false;
  }
  return true;
}

app.get('/stage-trigger.php', function (req, res) {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).send('Not found');
  }
  if (!requireStageTriggerToken(req, res)) {
    return;
  }

  const { spawn } = require('child_process');
  const fs = require('fs');
  const workingDir = '/home/sigisolutions/stagelaundry.sigisolutions.net';
  const lockPath = workingDir + '/.stage-trigger.lock';

  // CI greps these markers; work continues in the background after the response.
  res
    .status(200)
    .send('NPM install completed successfully.<br>PM2 command scheduled.<br>');

  try {
    // Clear stale locks (npm/pm2 can die mid-run and block every later deploy).
    if (fs.existsSync(lockPath)) {
      const ageMs = Date.now() - Number(fs.readFileSync(lockPath, 'utf8') || 0);
      if (!Number.isFinite(ageMs) || ageMs > 5 * 60 * 1000) {
        fs.unlinkSync(lockPath);
        console.warn('[stage-trigger] cleared stale lock (ageMs=%s)', ageMs);
      } else {
        console.warn('[stage-trigger] skip — deploy already in progress');
        return;
      }
    }
    fs.writeFileSync(lockPath, String(Date.now()));
  } catch (e) {
    // proceed even if lock file cannot be written
  }

  // Firebase Admin 14 requires Node 22; fail the deploy instead of silently
  // running an unsupported runtime.
  const script = [
    'source /home/sigisolutions/.nvm/nvm.sh',
    'export HOME=/home/sigisolutions',
    'cd /home/sigisolutions/stagelaundry.sigisolutions.net',
    'nvm use 22 >/dev/null 2>&1 || { echo "[stage-trigger] Node 22 is required"; exit 1; }',
    'echo "[stage-trigger] node=$(command -v node) version=$(node -v)"',
    'npm install',
    // Empty / healthy DBs: db:migrate alone is enough (see docs/LOCAL_DATABASE_SETUP.md).
    // repair --apply only marks safe missing create-* rows on drifted meta; it is a no-op when already clean.
    // If migrate still fails on a legacy DB, one-time baseline:
    //   node scripts/repair-sequelize-meta.js --apply --baseline --i-know-schema-matches-repo
    'node scripts/repair-sequelize-meta.js --apply || true',
    'npx sequelize-cli db:migrate || echo "[stage-trigger] db:migrate failed — drifted meta? see docs/SEQUELIZE_META_AND_MIGRATIONS.md (new servers: docs/LOCAL_DATABASE_SETUP.md)"',
    'pm2 restart laundary-stage --update-env || pm2 start laundary.js --name laundary-stage --interpreter "$(command -v node)" --update-env',
    'pm2 save',
    'rm -f /home/sigisolutions/stagelaundry.sigisolutions.net/.stage-trigger.lock'
  ].join(' && ');

  const child = spawn('/bin/bash', ['-lc', script], {
    cwd: workingDir,
    // Do not hardcode Node 16 in PATH — nvm use 20/18/16 runs inside the script.
    env: Object.assign({}, process.env, {
      HOME: '/home/sigisolutions'
    }),
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
});

// ============================================
// LIVE → STAGE DB SYNC (token-protected, stage only)
// ============================================
app.post('/internal/live-to-stage-db-sync', function (req, res) {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).send('Not found');
  }

  if (!requireDbSyncToken(req, res)) {
    return;
  }

  const { spawn } = require('child_process');
  const fs = require('fs');
  const path = require('path');
  const workingDir = '/home/sigisolutions/stagelaundry.sigisolutions.net';
  const statusPath = path.join(workingDir, 'backups', 'live-to-stage-sync-status.json');
  const lockPath = path.join(workingDir, 'backups', '.live-to-stage-sync.lock');

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    if (fs.existsSync(lockPath)) {
      return res.status(409).send('Sync already running');
    }
    fs.writeFileSync(lockPath, String(Date.now()));
    fs.writeFileSync(
      statusPath,
      JSON.stringify(
        {
          state: 'queued',
          startedAt: new Date().toISOString(),
          phase: 'queued'
        },
        null,
        2
      )
    );
  } catch (e) {
    return res.status(500).send('Failed to start sync: ' + e.message);
  }

  res.status(202).send('Live→Stage DB sync started');

  const child = spawn(
    '/bin/bash',
    [
      '-lc',
      [
        'source /home/sigisolutions/.nvm/nvm.sh',
        'export HOME=/home/sigisolutions',
        'cd "' + workingDir + '"',
        'node scripts/live-to-stage-db-sync.js',
        'rm -f "' + lockPath + '"'
      ].join(' && ')
    ],
    {
      cwd: workingDir,
      env: Object.assign({}, process.env, {
        HOME: '/home/sigisolutions',
        APP_ROOT: workingDir,
        PROD_CONFIG_PATH: path.join(workingDir, 'config', 'config.prod.sync.json'),
        STAGE_CONFIG_PATH: path.join(workingDir, 'config', 'config.json'),
        DB_BACKUP_DIR: path.join(workingDir, 'backups'),
        DB_SYNC_STATUS_PATH: statusPath,
        PATH:
          '/home/sigisolutions/.nvm/versions/node/v16.20.2/bin:' +
          (process.env.PATH || '')
      }),
      detached: true,
      stdio: 'ignore'
    }
  );
  child.unref();
});

app.get('/internal/live-to-stage-db-sync/status', function (req, res) {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).send('Not found');
  }

  if (!requireDbSyncToken(req, res)) {
    return;
  }

  const fs = require('fs');
  const statusPath =
    '/home/sigisolutions/stagelaundry.sigisolutions.net/backups/live-to-stage-sync-status.json';
  if (!fs.existsSync(statusPath)) {
    return res.status(404).json({ state: 'unknown', error: 'No status file yet' });
  }
  try {
    return res.status(200).json(JSON.parse(fs.readFileSync(statusPath, 'utf8')));
  } catch (e) {
    return res.status(500).json({ state: 'error', error: e.message });
  }
});

// ============================================
// SWAGGER DOCS
// ============================================
let swaggerUrl;
if (process.env.NODE_ENV === 'development') {
  swaggerUrl = `http://localhost:${process.env.PORT}`;
} else if (process.env.NODE_ENV === 'test') {
  swaggerUrl = "https://stagelaundry.sigisolutions.net";
} else if (process.env.NODE_ENV === 'production') {
  swaggerUrl = "https://prodlaundry.sigisolutions.net";
}

const swaggerDocument = YAML.load('./swagger.yaml');
swaggerDocument.servers = [{
  url: swaggerUrl,
  description: `${process.env.NODE_ENV} environment`
}];
app.use('/api-docs', sensitiveSurfaceGuard, swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// ============================================
// ROUTES
// ============================================
app.use('/health', require('./routes/health'));
// Convenience aliases for deploy fingerprint (same payload as /health/deploy)
const healthController = require('./controllers/healthController');
const asyncMiddleware = require('./middlewares/asyncHandler');
app.get('/version', asyncMiddleware(healthController.deployInfo));
app.get('/deploy/info', asyncMiddleware(healthController.deployInfo));
app.get('/release.json', asyncMiddleware(async (req, res) => {
  const { getDeploymentInfo } = require('./services/deploymentInfoService');
  return res.status(200).json(getDeploymentInfo());
}));
app.use('/ops', require('./routes/ops'));
app.use('/app', require('./routes/appVersion'));
// Calendar subscription feeds (private token links read by calendar apps)
app.get('/calendar/feed/:token', asyncMiddleware(require('./controllers/calendarController').publicFeed));
app.use('/customer', customerRouter);
app.use('/admin', adminRouter);
app.use('/driver', driverRouter);
app.use('/agent', agentRouter);
app.use('/support', require('./routes/support'));
app.use('/track', require('./routes/track'));
app.use('/debug', require('./routes/debug'));
app.use('/webhooks/twilio', require('./routes/twilioWebhooks'));
app.use('/Public', express.static('./Public'));

// ============================================
// ERROR HANDLERS (must be last)
// ============================================
app.use(universalNotFoundHandler);
app.use(universalErrorHandler);

// ============================================
// SOCKETS
// ============================================
intilizeSocketFunc(server);

// ============================================
// START SERVER
// ============================================
const server_port = process.env.PORT;

async function startServer() {
  try {
    const env = process.env.NODE_ENV || 'development';
    const dbConfig = require('./config/config.json')[env] || {};

    // Human-readable env label for ops (development | test | production)
    let envLabel = 'UNKNOWN';
    if (env === 'development') envLabel = 'DEVELOPMENT (local)';
    else if (env === 'test') envLabel = 'TEST / STAGE';
    else if (env === 'production') envLabel = 'PRODUCTION';
    else envLabel = `UNKNOWN (${env}) — expected: development | test | production`;

    const passwordLen = typeof dbConfig.password === 'string' ? dbConfig.password.length : 0;

    // Safe DB identity logs (never log password — only length)
    console.log('\x1b[36m%s\x1b[0m', `
**********************************************************
** ENVIRONMENT
** NODE_ENV:     ${env}
** ENV LABEL:    ${envLabel}
** config.json:  using "${env}" block
**********************************************************
** DB CONFIG
** host:           ${dbConfig.host || 'n/a'}
** port:           ${dbConfig.port || 3306}
** database:       ${dbConfig.database || 'n/a'}
** username:       ${dbConfig.username || 'n/a'}
** passwordLength: ${passwordLen} (value never logged)
**********************************************************`);

    try {
      await db.sequelize.authenticate();
      const [dbRows] = await db.sequelize.query('SELECT DATABASE() AS currentDb');
      const currentDb = dbRows?.[0]?.currentDb || 'n/a';
      console.log('\x1b[32m%s\x1b[0m', `** DB CONNECTED OK → SELECT DATABASE() = ${currentDb}`);
    } catch (dbErr) {
      console.error('\x1b[31m%s\x1b[0m', `** DB CONNECT FAILED: ${dbErr.message}`);
      console.error('\x1b[31m%s\x1b[0m', `
** DB ACCESS HINTS
** 1) On server, test same creds (interactive password prompt):
**    mysql -h 127.0.0.1 -P ${dbConfig.port || 3306} -u '${dbConfig.username || ''}' -p '${dbConfig.database || ''}'
** 2) If CLI fails → cPanel user/password/host is wrong (not Node).
** 3) If CLI works → config.json password/username mismatch or stale file.
** 4) MySQL user must exist for @localhost AND/OR @127.0.0.1 (cPanel often needs both).
** 5) After creating user: confirm Current Privileges shows the DB, then reset password once and paste into the matching config.json block password exactly.
** 6) Restart only the Node process you are currently using for this app (do not touch other PM2 apps).
`);
      throw dbErr;
    }

    const { startHeldBookingReleaseJob } = require('./services/bookingHeldReleaseService');
    startHeldBookingReleaseJob();
    const { startInvoiceAutoChargeJob } = require('./services/Agent/invoiceAutoChargeService');
    startInvoiceAutoChargeJob();
    const { startLiveTrackingCleanupJob } = require('./services/liveTrackingCleanupService');
    startLiveTrackingCleanupJob();
    const { startDriverRoundJob } = require('./services/shared/driverRoundService');
    startDriverRoundJob();
    const { startDriverHoursJob } = require('./services/shared/driverHoursService');
    startDriverHoursJob();
    const { startRecurringGenerationJob } = require('./services/Customer/recurringBookingService');
    startRecurringGenerationJob();
    const { startPromotionJobs } = require('./services/promotions/promotionJobs');
    startPromotionJobs();
    const { startEmailOutboxJob } = require('./services/email/emailOutbox');
    startEmailOutboxJob();
    const { startOnHoldReminderJob } = require('./services/onHoldReminderService');
    startOnHoldReminderJob();
    const { startStorageFeeJob } = require('./services/storageFeeService');
    startStorageFeeJob();
    const { startCalendarChangeJob } = require('./services/calendar/calendarChangeService');
    startCalendarChangeJob();
    const { startRefundRetryJob } = require('./services/payments/refundRetryService');
    startRefundRetryJob();
    const { startStripeFeeSyncJob } = require('./services/payments/stripeFeeService');
    startStripeFeeSyncJob();

    server.listen(server_port, function (err) {
      if (err) throw err;

      let baseUrl;

      switch(env) {
        case 'production':
          baseUrl = 'https://prodlaundry.sigisolutions.net';
          break;
        case 'test':
          baseUrl = 'https://stagelaundry.sigisolutions.net';
          break;
        default:
          baseUrl = `http://localhost:${server_port}`;
      }

      const startupMsg = `
**********************************************************
** Server running in ${envLabel}
** NODE_ENV=${env}  (development | test | production)
** Server URL: ${baseUrl}
** Swagger: ${baseUrl}/api-docs
** CORS: Enabled with credentials
** Active DB: ${dbConfig.database || 'n/a'} (user: ${dbConfig.username || 'n/a'})
**********************************************************`;
      
      console.log('\x1b[94m%s\x1b[0m', startupMsg);
    });
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', '================= Error during initialization ======================>', error);
  }
}

startServer();
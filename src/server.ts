import compression from 'compression';
import express, { type Request } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import path from 'node:path';
import {
  hasLiveWhatsAppChannel,
  seedDefaultChannelFromEnv,
} from './channels/whatsappChannels.js';
import { config, getProductionConfigErrors } from './config.js';
import { ensureDefaultSettings } from './config/settings.js';
import { getDb, getDbMode } from './db/index.js';
import { adminRouter } from './routes/admin.js';
import { publicRouter } from './routes/public.js';
import { simulatorRouter } from './routes/simulator.js';
import { webhooksRouter } from './routes/webhooks.js';
import { isPaystackConfigured } from './services/billing.js';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

// Last-resort guards so a stray rejected promise never silently kills a request
// or leaves the process in an unknown state.
process.on('unhandledRejection', (reason) => {
  console.error('[process] Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] Uncaught exception:', err);
  setTimeout(() => process.exit(1), 250).unref();
});

async function start(): Promise<void> {
  if (config.isProduction) {
    const configErrors = getProductionConfigErrors();
    if (configErrors.length > 0) {
      throw new Error(
        `Refusing to start — invalid production configuration:\n  - ${configErrors.join('\n  - ')}`
      );
    }
  }

  const db = await getDb();
  await ensureDefaultSettings(db);
  const seededChannel = await seedDefaultChannelFromEnv(db);
  if (seededChannel) {
    console.log(
      `Seeded default WhatsApp channel from .env: ${seededChannel.label} (${seededChannel.phoneNumberId})`
    );
  }
  const waLive = await hasLiveWhatsAppChannel(db);

  if (config.isProduction && config.whatsapp.verifyToken === 'slipbot-verify-token') {
    console.warn('⚠️  WHATSAPP_VERIFY_TOKEN is still the built-in default — set a unique token.');
  }

  const app = express();
  // Render/Proxies: trust the first hop so req.ip and rate limiting use the real client IP.
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(compression());

  // Meta webhook signature verification needs the pristine request bytes.
  // Parse ONLY POST /webhooks/whatsapp as raw first (before the global JSON
  // parser can normalize anything); the handler JSON-parses the verified bytes.
  app.use('/webhooks/whatsapp', (req, res, next) => {
    if (req.method !== 'POST') {
      next();
      return;
    }
    express.raw({
      type: 'application/json',
      limit: '8mb',
      verify: (rawReq: RawBodyRequest, _res, buf) => {
        rawReq.rawBody = Buffer.from(buf);
      },
    })(req, res, next);
  });

  app.use(
    express.json({
      limit: '8mb',
      verify: (req: RawBodyRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  // Lightweight access/audit log for local preview monitoring.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      const path = req.path || '';
      // Skip noisy static assets (but still log /api/receipts/*/image.png).
      if (/\.(?:js|css|woff2?|ttf|jpe?g|svg|ico|map)$/i.test(path) && !path.startsWith('/api/')) return;
      const ms = Date.now() - started;
      const line = `[http] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms}ms)`;
      if (res.statusCode >= 500) console.error(line);
      else if (res.statusCode >= 400) console.warn(line);
      else console.log(line);
    });
    next();
  });

  // Basic abuse protection (generous enough for normal merchant usage).
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 400,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please slow down.' },
  });
  const adminLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 200,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many admin requests.' },
  });
  const simLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 40,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Simulator rate limit reached — wait a moment.' },
  });
  const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 240,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });
  const publicVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 160,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });
  const checkoutLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 40,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many checkout attempts. Please wait and try again.' },
  });

  app.use('/api', apiLimiter);
  app.use('/webhooks', webhookLimiter);
  app.use(['/v', '/verify'], publicVerifyLimiter);
  app.use('/checkout', checkoutLimiter);

  app.use('/webhooks', webhooksRouter);
  app.use('/api/admin', adminLimiter, adminRouter);
  app.use('/api/sim', simLimiter, simulatorRouter);
  app.use('/', publicRouter);

  const publicDir = path.resolve(process.cwd(), 'public');

  // Self-hosted Inter (woff/woff2) served from the installed @fontsource package.
  const interFontsDir = path.resolve(process.cwd(), 'node_modules/@fontsource/inter/files');
  app.use(
    '/fonts/inter',
    express.static(interFontsDir, { maxAge: '30d', immutable: true })
  );

  // The full operator console (WhatsApp Simulator + Owner Admin SPA).
  app.get('/admin-console', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // Production root is a lightweight public landing + receipt-lookup page;
  // in development the root is the full Simulator/Admin SPA.
  app.get('/', (_req, res) => {
    res.sendFile(path.join(publicDir, config.isProduction ? 'landing.html' : 'index.html'));
  });

  // Keep the SPA off the predictable /index.html URL in production.
  app.get('/index.html', (_req, res) => {
    if (config.isProduction) {
      res.redirect('/admin-console');
      return;
    }
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use(express.static(publicDir, { maxAge: '1h', index: false }));

  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/webhooks/')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.sendFile(path.join(publicDir, config.isProduction ? 'landing.html' : 'index.html'));
  });

  app.use(
    (
      err: Error & { status?: number; type?: string },
      req: Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        res.status(400).json({ error: 'Invalid JSON request body' });
        return;
      }
      if (err.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request payload too large' });
        return;
      }
      console.error(`[server] Unhandled error on ${req.method} ${req.originalUrl}:`, err);
      res.status(500).json({ error: 'Internal server error' });
    }
  );

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log('');
    console.log(`  ╔══════════════════════════════════════════════════════╗`);
    console.log(`  ║  ${config.platformName.padEnd(10)} WhatsApp Receipt SaaS — READY          ║`);
    console.log(`  ╠══════════════════════════════════════════════════════╣`);
    console.log(`  ║  Simulator & Admin : http://localhost:${String(config.port).padEnd(14)} ║`);
    console.log(`  ║  Environment       : ${config.nodeEnv.padEnd(31)} ║`);
    console.log(`  ║  Database          : ${getDbMode().toUpperCase().padEnd(31)} ║`);
    console.log(`  ║  Default Currency  : ${`${config.defaultCurrencyCode} (${config.defaultCurrencySymbol})`.padEnd(31)} ║`);
    console.log(`  ║  WhatsApp API      : ${(waLive ? 'LIVE (MULTI-CHANNEL)' : 'SIMULATOR MODE').padEnd(31)} ║`);
    console.log(`  ║  Paystack Billing  : ${(isPaystackConfigured() ? 'LIVE' : 'SANDBOX CHECKOUT').padEnd(31)} ║`);
    console.log(`  ╚══════════════════════════════════════════════════════╝`);
    console.log('');
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] ${signal} received — closing HTTP server and database...`);
    server.close(() => {
      db.close()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
    // Force-exit if connections hang (e.g. long renders).
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

import compression from 'compression';
import express, { type Request } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import path from 'node:path';
import {
  hasLiveWhatsAppChannel,
  seedDefaultChannelFromEnv,
} from './channels/whatsappChannels.js';
import { config } from './config.js';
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

async function start(): Promise<void> {
  const db = await getDb();
  await ensureDefaultSettings(db);
  const seededChannel = await seedDefaultChannelFromEnv(db);
  if (seededChannel) {
    console.log(
      `Seeded default WhatsApp channel from .env: ${seededChannel.label} (${seededChannel.phoneNumberId})`
    );
  }
  const waLive = await hasLiveWhatsAppChannel(db);

  if (config.isProduction) {
    if (!config.adminApiKey) {
      console.warn('⚠️  ADMIN_API_KEY is not set — /api/admin/* will fail closed (503).');
    }
    if (!config.whatsapp.appSecret) {
      console.warn('⚠️  WHATSAPP_APP_SECRET is not set — WhatsApp webhook events will be rejected.');
    }
    if (config.whatsapp.verifyToken === 'slipbot-verify-token') {
      console.warn('⚠️  WHATSAPP_VERIFY_TOKEN is still the built-in default — set a unique token.');
    }
  }

  const app = express();
  // Render/Proxies: trust the first hop so req.ip and rate limiting use the real client IP.
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(compression());

  app.use(
    express.json({
      limit: '8mb',
      verify: (req: RawBodyRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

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

  app.use('/api', apiLimiter);
  app.use('/webhooks', webhookLimiter);
  app.use(['/v', '/verify', '/checkout'], publicVerifyLimiter);

  app.use('/webhooks', webhooksRouter);
  app.use('/api/admin', adminLimiter, adminRouter);
  app.use('/api/sim', simLimiter, simulatorRouter);
  app.use('/', publicRouter);

  const publicDir = path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir, { maxAge: '1h' }));

  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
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

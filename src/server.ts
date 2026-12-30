import express, { type Request } from 'express';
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

  const app = express();
  app.use(
    express.json({
      limit: '8mb',
      verify: (req: RawBodyRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  app.use('/webhooks', webhooksRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/sim', simulatorRouter);
  app.use('/', publicRouter);

  const publicDir = path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir));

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

  app.listen(config.port, '0.0.0.0', () => {
    console.log('');
    console.log(`  ╔══════════════════════════════════════════════════════╗`);
    console.log(`  ║  ${config.platformName.padEnd(10)} WhatsApp Receipt SaaS — READY          ║`);
    console.log(`  ╠══════════════════════════════════════════════════════╣`);
    console.log(`  ║  Simulator & Admin : http://localhost:${String(config.port).padEnd(14)} ║`);
    console.log(`  ║  Database          : ${getDbMode().toUpperCase().padEnd(31)} ║`);
    console.log(`  ║  Default Currency  : ${`${config.defaultCurrencyCode} (${config.defaultCurrencySymbol})`.padEnd(31)} ║`);
    console.log(`  ║  WhatsApp API      : ${(waLive ? 'LIVE (MULTI-CHANNEL)' : 'SIMULATOR MODE').padEnd(31)} ║`);
    console.log(`  ║  Paystack Billing  : ${(isPaystackConfigured() ? 'LIVE' : 'SANDBOX CHECKOUT').padEnd(31)} ║`);
    console.log(`  ╚══════════════════════════════════════════════════════╝`);
    console.log('');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

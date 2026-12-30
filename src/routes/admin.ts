import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  addWhatsAppChannel,
  ChannelError,
  listPublicChannels,
  switchDefaultWhatsAppChannel,
  toPublicChannel,
  updateWhatsAppChannelRecord,
} from '../channels/whatsappChannels.js';
import { config } from '../config.js';
import {
  getAllAppSettings,
  getPricingConfig,
  updateAppSettings,
} from '../config/settings.js';
import { getDb } from '../db/index.js';
import { getBusinessQuota } from '../services/botEngine.js';
import { CURRENCY_PRESETS } from '../utils/currency.js';
import { normalizePhone } from '../utils/phone.js';

export const adminRouter = Router();

function keysMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function asyncRoute(
  handler: (
    req: Request<Record<string, string>>,
    res: Response,
    next: NextFunction
  ) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req as Request<Record<string, string>>, res, next).catch((err) => {
      console.error(`[admin] ${req.method} ${req.originalUrl} failed:`, err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    });
  };
}

// Optional API key protection (set ADMIN_API_KEY in production .env!)
adminRouter.use((req, res, next) => {
  if (!config.adminApiKey) {
    next();
    return;
  }
  const headerKey =
    req.header('x-admin-key') ||
    req.header('authorization')?.replace(/^Bearer\s+/i, '') ||
    '';
  if (!keysMatch(headerKey, config.adminApiKey)) {
    res.status(401).json({ error: 'Unauthorized: invalid admin key' });
    return;
  }
  next();
});

adminRouter.get('/currencies', (_req, res) => {
  res.json({ presets: CURRENCY_PRESETS });
});

adminRouter.get(
  '/overview',
  asyncRoute(async (_req, res) => {
    const db = await getDb();
    const [stats, businesses, receipts, pricing, channels, settings] = await Promise.all([
      db.getPlatformStats(),
      db.listBusinesses(),
      db.listAllReceipts(40),
      getPricingConfig(db),
      listPublicChannels(db),
      getAllAppSettings(db),
    ]);

    const enrichedBusinesses = await Promise.all(
      businesses.map(async (biz) => {
        const [quota, staff, payments] = await Promise.all([
          getBusinessQuota(db, biz),
          db.listStaff(biz.id),
          db.listPaymentsByBusiness(biz.id),
        ]);
        return {
          ...biz,
          quota,
          staff,
          paymentsCount: payments.length,
          hasLogo: Boolean(biz.logoPath),
          hasCustomTemplate: Boolean(biz.customTemplateBg),
          hasSignature: Boolean(biz.signatureImage || biz.signatureText),
        };
      })
    );

    res.json({
      platform: {
        name: config.platformName,
        freeMonthlyLimit: config.freeMonthlyLimit,
        proMonthlyPriceNgn: pricing.proMonthlyPriceNgn,
        defaultCurrencyCode: config.defaultCurrencyCode,
        defaultCurrencySymbol: config.defaultCurrencySymbol,
      },
      pricing,
      settings,
      channels,
      stats,
      businesses: enrichedBusinesses,
      receipts: receipts.map((r) => ({
        ...r,
        imageUrl: `/api/receipts/${r.id}/image.png`,
        verifyUrl: `/verify/${r.verifyToken}`,
      })),
    });
  })
);

// --- Business customization & Owner Number Migration ---
const patchBusinessSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  displayPhone: z.string().trim().max(40).optional(),
  address: z.string().trim().max(240).optional(),
  currencyCode: z.string().trim().min(2).max(10).optional(),
  currencySymbol: z.string().trim().min(1).max(8).optional(),
  receiptPrefix: z
    .string()
    .trim()
    .min(2)
    .max(8)
    .regex(/^[A-Za-z0-9]+$/)
    .optional(),
  footerNote: z.string().trim().max(200).optional(),
  accentColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  templateKey: z.enum(['modern', 'banner', 'booklet', 'thermal', 'custom_bg']).optional(),
  customTemplateBg: z.string().nullable().optional(),
  signatureImage: z.string().nullable().optional(),
  signatureText: z.string().trim().max(32).nullable().optional(),
  bankName: z.string().trim().max(80).optional(),
  accountNumber: z.string().trim().max(30).optional(),
  accountName: z.string().trim().max(120).optional(),
  plan: z.enum(['free', 'pro', 'enterprise']).optional(),
  customMonthlyLimit: z.number().int().positive().max(100000).nullable().optional(),
  showWatermarkOverride: z.boolean().nullable().optional(),
  modeBEnabled: z.boolean().optional(),
  receiptCreditsBalance: z.number().int().min(0).max(1000000).optional(),
  modeBCreditsBalance: z.number().int().min(0).max(1000000).optional(),
  modeBUsedThisMonth: z.number().int().min(0).max(1000000).optional(),
});

adminRouter.patch(
  '/businesses/:id',
  asyncRoute(async (req, res) => {
    const parsed = patchBusinessSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update payload', details: parsed.error.flatten() });
      return;
    }

    const db = await getDb();
    const existing = await db.getBusinessById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Business not found' });
      return;
    }

    const updated = await db.updateBusiness(existing.id, parsed.data);
    const quota = await getBusinessQuota(db, updated);
    res.json({
      business: {
        ...updated,
        quota,
        hasCustomTemplate: Boolean(updated.customTemplateBg),
        hasSignature: Boolean(updated.signatureImage || updated.signatureText),
      },
    });
  })
);

const migrateOwnerSchema = z.object({
  newOwnerPhone: z.string().trim().min(7).max(25),
});

adminRouter.post(
  '/businesses/:id/migrate-owner',
  asyncRoute(async (req, res) => {
    const parsed = migrateOwnerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please provide a valid new WhatsApp phone number.' });
      return;
    }

    const newPhone = normalizePhone(parsed.data.newOwnerPhone);
    if (!newPhone || newPhone.length < 10) {
      res.status(400).json({ error: 'Invalid phone number format.' });
      return;
    }

    const db = await getDb();
    try {
      const updated = await db.migrateOwnerPhone(req.params.id, newPhone);
      const quota = await getBusinessQuota(db, updated);
      res.json({ business: { ...updated, quota } });
    } catch (err) {
      const message = (err as Error).message;
      if (message.startsWith('Business not found')) {
        res.status(404).json({ error: message });
        return;
      }
      if (message.includes('already owns') || message.includes('already an active staff member')) {
        res.status(409).json({ error: message });
        return;
      }
      throw err;
    }
  })
);

// --- WhatsApp Numbers Manager ---
adminRouter.get(
  '/channels',
  asyncRoute(async (_req, res) => {
    const db = await getDb();
    const channels = await listPublicChannels(db);
    res.json({ channels });
  })
);

const createChannelSchema = z.object({
  label: z.string().trim().min(1).max(80),
  phoneNumberId: z.string().trim().min(3).max(80),
  displayPhoneNumber: z.string().trim().max(40).optional(),
  accessToken: z.string().trim().min(5).max(1000),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

adminRouter.post(
  '/channels',
  asyncRoute(async (req, res) => {
    const parsed = createChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid channel payload', details: parsed.error.flatten() });
      return;
    }

    const db = await getDb();
    try {
      const created = await addWhatsAppChannel(db, parsed.data);
      res.status(201).json({ channel: toPublicChannel(created) });
    } catch (err) {
      if (err instanceof ChannelError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      const message = (err as Error).message;
      if (/unique|duplicate/i.test(message)) {
        res.status(409).json({ error: `Channel with phone_number_id "${parsed.data.phoneNumberId}" already exists.` });
        return;
      }
      throw err;
    }
  })
);

const patchChannelSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  displayPhoneNumber: z.string().trim().max(40).optional(),
  accessToken: z.string().trim().min(5).max(1000).optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

adminRouter.patch(
  '/channels/:id',
  asyncRoute(async (req, res) => {
    const parsed = patchChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid channel update', details: parsed.error.flatten() });
      return;
    }

    const db = await getDb();
    try {
      const updated = await updateWhatsAppChannelRecord(db, req.params.id, parsed.data);
      res.json({ channel: toPublicChannel(updated) });
    } catch (err) {
      if (err instanceof ChannelError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      const message = (err as Error).message;
      if (message.startsWith('WhatsApp channel not found')) {
        res.status(404).json({ error: message });
        return;
      }
      throw err;
    }
  })
);

adminRouter.post(
  '/channels/:id/default',
  asyncRoute(async (req, res) => {
    const db = await getDb();
    try {
      const updated = await switchDefaultWhatsAppChannel(db, req.params.id);
      res.json({ channel: toPublicChannel(updated) });
    } catch (err) {
      if (err instanceof ChannelError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      const message = (err as Error).message;
      if (message.startsWith('WhatsApp channel not found')) {
        res.status(404).json({ error: message });
        return;
      }
      throw err;
    }
  })
);

// --- Dynamic Pricing & Settings ---
adminRouter.get(
  '/settings',
  asyncRoute(async (_req, res) => {
    const db = await getDb();
    const [settings, pricing] = await Promise.all([
      getAllAppSettings(db),
      getPricingConfig(db),
    ]);
    res.json({ settings, pricing });
  })
);

const updateSettingsSchema = z.object({
  settings: z.record(z.string().trim().min(1).max(100), z.union([z.string(), z.number().finite()])),
});

adminRouter.put(
  '/settings',
  asyncRoute(async (req, res) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid settings payload', details: parsed.error.flatten() });
      return;
    }

    const db = await getDb();
    try {
      const pricing = await updateAppSettings(db, parsed.data.settings);
      const settings = await getAllAppSettings(db, true);
      res.json({ settings, pricing });
    } catch (err) {
      const message = (err as Error).message;
      if (
        message.includes('must be a') ||
        message.includes('Setting key')
      ) {
        res.status(400).json({ error: message });
        return;
      }
      throw err;
    }
  })
);

import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { getBusinessQuota } from '../services/botEngine.js';
import { CURRENCY_PRESETS } from '../utils/currency.js';

export const adminRouter = Router();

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
  if (headerKey !== config.adminApiKey) {
    res.status(401).json({ error: 'Unauthorized: invalid admin key' });
    return;
  }
  next();
});

adminRouter.get('/currencies', (_req, res) => {
  res.json({ presets: CURRENCY_PRESETS });
});

adminRouter.get('/overview', async (_req, res) => {
  const db = await getDb();
  const [stats, businesses, receipts] = await Promise.all([
    db.getPlatformStats(),
    db.listBusinesses(),
    db.listAllReceipts(40),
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
      };
    })
  );

  res.json({
    platform: {
      name: config.platformName,
      freeMonthlyLimit: config.freeMonthlyLimit,
      proMonthlyPriceNgn: config.proMonthlyPriceNgn,
      defaultCurrencyCode: config.defaultCurrencyCode,
      defaultCurrencySymbol: config.defaultCurrencySymbol,
    },
    stats,
    businesses: enrichedBusinesses,
    receipts: receipts.map((r) => ({
      ...r,
      imageUrl: `/api/receipts/${r.id}/image.png`,
      verifyUrl: `/verify/${r.verifyToken}`,
    })),
  });
});

const patchBusinessSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  displayPhone: z.string().max(40).optional(),
  address: z.string().max(240).optional(),
  currencyCode: z.string().min(2).max(10).optional(),
  currencySymbol: z.string().min(1).max(8).optional(),
  receiptPrefix: z
    .string()
    .min(2)
    .max(8)
    .regex(/^[A-Za-z0-9]+$/)
    .optional(),
  footerNote: z.string().max(200).optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  plan: z.enum(['free', 'pro', 'enterprise']).optional(),
  customMonthlyLimit: z.number().int().positive().max(100000).nullable().optional(),
  showWatermarkOverride: z.boolean().nullable().optional(),
  modeBEnabled: z.boolean().optional(),
});

adminRouter.patch('/businesses/:id', async (req, res) => {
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
  res.json({ business: { ...updated, quota } });
});

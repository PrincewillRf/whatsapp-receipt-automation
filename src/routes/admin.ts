import { Router } from 'express';
import { z } from 'zod';
import {
  addWhatsAppChannel,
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
});

// --- Business customization & Owner Number Migration ---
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
  templateKey: z.enum(['modern', 'banner', 'booklet', 'thermal', 'custom_bg']).optional(),
  customTemplateBg: z.string().nullable().optional(),
  signatureImage: z.string().nullable().optional(),
  signatureText: z.string().max(32).nullable().optional(),
  plan: z.enum(['free', 'pro', 'enterprise']).optional(),
  customMonthlyLimit: z.number().int().positive().max(100000).nullable().optional(),
  showWatermarkOverride: z.boolean().nullable().optional(),
  modeBEnabled: z.boolean().optional(),
  receiptCreditsBalance: z.number().int().min(0).max(1000000).optional(),
  modeBCreditsBalance: z.number().int().min(0).max(1000000).optional(),
  modeBUsedThisMonth: z.number().int().min(0).max(1000000).optional(),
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
  res.json({
    business: {
      ...updated,
      quota,
      hasCustomTemplate: Boolean(updated.customTemplateBg),
      hasSignature: Boolean(updated.signatureImage || updated.signatureText),
    },
  });
});

const migrateOwnerSchema = z.object({
  newOwnerPhone: z.string().min(7).max(25),
});

adminRouter.post('/businesses/:id/migrate-owner', async (req, res) => {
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
    res.status(409).json({ error: (err as Error).message });
  }
});

// --- WhatsApp Numbers Manager ---
adminRouter.get('/channels', async (_req, res) => {
  const db = await getDb();
  const channels = await listPublicChannels(db);
  res.json({ channels });
});

const createChannelSchema = z.object({
  label: z.string().min(1).max(80),
  phoneNumberId: z.string().min(3).max(80),
  displayPhoneNumber: z.string().max(40).optional(),
  accessToken: z.string().min(5).max(1000),
  isDefault: z.boolean().optional(),
});

adminRouter.post('/channels', async (req, res) => {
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
    res.status(409).json({ error: (err as Error).message });
  }
});

const patchChannelSchema = z.object({
  label: z.string().min(1).max(80).optional(),
  displayPhoneNumber: z.string().max(40).optional(),
  accessToken: z.string().min(5).max(1000).optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

adminRouter.patch('/channels/:id', async (req, res) => {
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
    res.status(404).json({ error: (err as Error).message });
  }
});

adminRouter.post('/channels/:id/default', async (req, res) => {
  const db = await getDb();
  try {
    const updated = await switchDefaultWhatsAppChannel(db, req.params.id);
    res.json({ channel: toPublicChannel(updated) });
  } catch (err) {
    res.status(404).json({ error: (err as Error).message });
  }
});

// --- Dynamic Pricing & Settings ---
adminRouter.get('/settings', async (_req, res) => {
  const db = await getDb();
  const [settings, pricing] = await Promise.all([
    getAllAppSettings(db),
    getPricingConfig(db),
  ]);
  res.json({ settings, pricing });
});

const updateSettingsSchema = z.object({
  settings: z.record(z.string(), z.union([z.string(), z.number()])),
});

adminRouter.put('/settings', async (req, res) => {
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
    res.status(400).json({ error: (err as Error).message });
  }
});

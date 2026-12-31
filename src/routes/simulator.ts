import { z } from 'zod';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { adminKeyAuth } from '../middleware/adminAuth.js';
import { getBusinessQuota, handleIncomingBotMessage } from '../services/botEngine.js';
import { createAsyncRouter } from '../utils/asyncRouter.js';
import { normalizePhone } from '../utils/phone.js';

export const simulatorRouter = createAsyncRouter();

// The simulator impersonates arbitrary WhatsApp numbers and shares the live DB,
// so it is disabled by default in production. If explicitly re-enabled, it
// requires the same admin key as the admin API.
simulatorRouter.use((req, res, next) => {
  if (!config.simulatorEnabled) {
    res.status(404).json({ error: 'Simulator API is disabled in this environment.' });
    return;
  }
  next();
});
if (config.isProduction) {
  simulatorRouter.use(adminKeyAuth);
}

simulatorRouter.get('/accounts', async (_req, res) => {
  const db = await getDb();
  const businesses = await db.listBusinesses();
  const accounts = await Promise.all(
    businesses.map(async (biz) => {
      const [quota, staff] = await Promise.all([
        getBusinessQuota(db, biz),
        db.listStaff(biz.id),
      ]);
      return {
        businessId: biz.id,
        name: biz.name || 'New Business (Onboarding)',
        ownerPhone: biz.ownerPhone,
        currencyCode: biz.currencyCode,
        currencySymbol: biz.currencySymbol,
        accentColor: biz.accentColor,
        onboardingStep: biz.onboardingStep,
        quota,
        staff,
      };
    })
  );
  res.json({ accounts });
});

simulatorRouter.get('/messages', async (req, res) => {
  const phone = normalizePhone(String(req.query.phone || ''));
  if (!phone) {
    res.status(400).json({ error: 'phone query parameter required' });
    return;
  }
  const db = await getDb();
  const [messages, member] = await Promise.all([
    db.listChatMessages(phone, 150),
    db.findBusinessByMemberPhone(phone),
  ]);
  const quota = member ? await getBusinessQuota(db, member.business) : null;
  res.json({
    phone,
    messages,
    business: member
      ? {
          id: member.business.id,
          name: member.business.name,
          role: member.role,
          currencyCode: member.business.currencyCode,
          currencySymbol: member.business.currencySymbol,
          onboardingStep: member.business.onboardingStep,
          templateKey: member.business.templateKey,
          hasCustomTemplate: Boolean(member.business.customTemplateBg),
          quota,
        }
      : null,
  });
});

const sendSchema = z.object({
  phone: z.string().min(5),
  text: z.string().optional(),
  imageBase64: z.string().optional(),
  imageMimeType: z.string().optional(),
});

simulatorRouter.post('/send', async (req, res) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid message payload' });
    return;
  }

  const db = await getDb();
  const phone = normalizePhone(parsed.data.phone);

  let imageBuffer: Buffer | undefined;
  if (parsed.data.imageBase64) {
    const base64Clean = parsed.data.imageBase64.replace(/^data:[^;]+;base64,/, '');
    imageBuffer = Buffer.from(base64Clean, 'base64');
  }

  const replies = await handleIncomingBotMessage(db, {
    senderPhone: phone,
    text: parsed.data.text,
    imageBuffer,
    imageMimeType: parsed.data.imageMimeType || 'image/png',
    channel: 'simulator',
  });

  const member = await db.findBusinessByMemberPhone(phone);
  const quota = member ? await getBusinessQuota(db, member.business) : null;

  res.json({
    replies: replies.map((r) => ({
      to: r.to,
      type: r.type,
      text: r.text,
      caption: r.caption,
      receipt: r.receipt,
      customerDelivery: r.customerDelivery,
    })),
    business: member
      ? {
          id: member.business.id,
          name: member.business.name,
          role: member.role,
          currencyCode: member.business.currencyCode,
          currencySymbol: member.business.currencySymbol,
          onboardingStep: member.business.onboardingStep,
          templateKey: member.business.templateKey,
          hasCustomTemplate: Boolean(member.business.customTemplateBg),
          quota,
        }
      : null,
  });
});

simulatorRouter.post('/clear', async (req, res) => {
  const phone = normalizePhone(String(req.body?.phone || ''));
  if (!phone) {
    res.status(400).json({ error: 'phone required' });
    return;
  }
  const db = await getDb();
  await db.clearChatMessages(phone);
  res.json({ ok: true });
});

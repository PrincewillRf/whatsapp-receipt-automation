import { Router, type Request } from 'express';
import { resolveWhatsAppChannel } from '../channels/whatsappChannels.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { formatPaymentSuccessMessage, verifyPaystackSignature } from '../services/billing.js';
import { handleIncomingBotMessage } from '../services/botEngine.js';
import {
  downloadWhatsAppMedia,
  sendWhatsAppImage,
  sendWhatsAppText,
  verifyWhatsAppSignature,
} from '../services/whatsapp.js';

export const webhooksRouter = Router();

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

// Meta WhatsApp Webhook verification challenge
webhooksRouter.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === config.whatsapp.verifyToken) {
    res.status(200).send(String(challenge ?? ''));
    return;
  }
  res.status(403).send('Forbidden');
});

// Meta WhatsApp incoming message handler (dynamic multi-number routing)
webhooksRouter.post('/whatsapp', async (req: RawBodyRequest, res) => {
  const signature = req.header('x-hub-signature-256');
  // In production an app secret is mandatory: never accept unsigned/forged
  // WhatsApp events (which can impersonate any owner phone).
  if (config.isProduction && !config.whatsapp.appSecret) {
    console.error('[webhooks] WHATSAPP_APP_SECRET is unset; rejecting event in production.');
    res.status(503).send('Webhook signature verification is not configured');
    return;
  }
  if (
    config.whatsapp.appSecret &&
    (!req.rawBody || !verifyWhatsAppSignature(req.rawBody, signature))
  ) {
    res.status(401).send('Invalid signature');
    return;
  }

  // Acknowledge fast so Meta doesn't retry while PNG renders
  res.sendStatus(200);

  try {
    const db = await getDb();
    const entries = (req.body?.entry ?? []) as Array<{
      changes?: Array<{
        value?: {
          metadata?: { phone_number_id?: string; display_phone_number?: string };
          contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
          messages?: Array<{
            id?: string;
            from: string;
            type: string;
            text?: { body?: string };
            image?: { id?: string; caption?: string; mime_type?: string };
          }>;
        };
      }>;
    }>;

    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const incomingPhoneNumberId = value?.metadata?.phone_number_id;
        const channelCreds = await resolveWhatsAppChannel(db, incomingPhoneNumberId);
        const contactName = value?.contacts?.[0]?.profile?.name;

        for (const message of value?.messages ?? []) {
          if (message.id) {
            const isNew = await db.claimWebhookEvent(message.id, 'whatsapp');
            if (!isNew) continue;
          }

          let imageBuffer: Buffer | undefined;
          let imageMimeType: string | undefined;
          let text = '';

          if (message.type === 'text') {
            text = message.text?.body ?? '';
          } else if (message.type === 'image' && message.image?.id) {
            text = message.image.caption ?? '';
            const media = await downloadWhatsAppMedia(message.image.id, channelCreds);
            if (media) {
              imageBuffer = media.buffer;
              imageMimeType = media.mimeType;
            }
          } else {
            continue;
          }

          const replies = await handleIncomingBotMessage(db, {
            senderPhone: message.from,
            text,
            imageBuffer,
            imageMimeType,
            profileName: contactName,
            channel: 'whatsapp',
            whatsappPhoneNumberId: incomingPhoneNumberId,
          });

          for (const reply of replies) {
            if (reply.type === 'image' && reply.imageBuffer) {
              await sendWhatsAppImage(
                reply.to,
                reply.imageBuffer,
                reply.caption ?? '',
                `${reply.receipt?.receiptNumber ?? 'receipt'}.png`,
                channelCreds
              );
            } else if (reply.text) {
              await sendWhatsAppText(reply.to, reply.text, channelCreds);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('Error processing WhatsApp webhook:', err);
  }
});

// Paystack charge.success webhook -> idempotently upgrade Pro OR credit PAYG wallet
webhooksRouter.post('/paystack', async (req: RawBodyRequest, res) => {
  const sig = req.header('x-paystack-signature');
  if (config.paystack.secretKey && (!req.rawBody || !verifyPaystackSignature(req.rawBody, sig))) {
    res.status(401).json({ error: 'Invalid Paystack signature' });
    return;
  }

  const event = req.body as {
    event?: string;
    data?: { reference?: string; status?: string };
  };

  if (event?.event === 'charge.success' && event.data?.reference) {
    const db = await getDb();
    const isNew = await db.claimWebhookEvent(event.data.reference, 'paystack');
    if (!isNew) {
      res.sendStatus(200);
      return;
    }
    const result = await db.markPaymentSuccess(event.data.reference);
    if (result && result.applied) {
      const channelCreds = await resolveWhatsAppChannel(db);
      const msg = formatPaymentSuccessMessage(result.payment, result.business);
      await db.logChatMessage({
        businessId: result.business.id,
        senderPhone: result.business.ownerPhone,
        direction: 'out',
        messageType: 'text',
        body: msg,
        mediaUrl: null,
        receiptNumber: null,
      });
      await sendWhatsAppText(result.business.ownerPhone, msg, channelCreds);
    }
  }

  res.sendStatus(200);
});

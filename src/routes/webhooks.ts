import { Router, type Request } from 'express';
import { resolveWhatsAppChannel, type WhatsAppChannelCredentials } from '../channels/whatsappChannels.js';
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

export interface ParsedWhatsAppMessage {
  messageId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  /** Sender phone (wa_id / messages.from) when Meta shares it. */
  waId?: string;
  /** Sender business-scoped user ID (BSUID) when present / phone unavailable. */
  userId?: string;
  profileName?: string;
  type: string;
  text?: string;
  imageId?: string;
  imageMimeType?: string;
}

function looksLikePhone(value: string): boolean {
  return /^\+?[\d\s()-]+$/.test(value) && value.replace(/\D+/g, '').length >= 10;
}

interface RawContact {
  wa_id?: string;
  user_id?: string;
  profile?: { name?: string; username?: string };
}

/**
 * Parses a Meta WhatsApp webhook payload into per-message intents.
 *
 * Handles the current (v27) identifier contract: `messages.from`/`contacts.wa_id`
 * are included only when the sender's phone number is available, while
 * `from_user_id`/`contacts.user_id` (BSUID) are always present for username
 * users. Contacts are matched per message by wa_id/user_id — never contacts[0].
 * Status-only payloads yield no messages.
 */
export function parseWhatsAppWebhookPayload(payload: unknown): ParsedWhatsAppMessage[] {
  const out: ParsedWhatsAppMessage[] = [];
  const root = (payload ?? {}) as { entry?: unknown };
  const entries = Array.isArray(root.entry) ? root.entry : [];

  for (const entry of entries) {
    const changes = Array.isArray((entry as { changes?: unknown })?.changes)
      ? ((entry as { changes: unknown[] }).changes)
      : [];
    for (const change of changes) {
      const value = (change as { value?: Record<string, unknown> })?.value ?? {};
      const metadata = (value.metadata ?? {}) as { phone_number_id?: string; display_phone_number?: string };
      const contacts = (
        Array.isArray(value.contacts) ? value.contacts : []
      ) as RawContact[];
      const byWaId = new Map(contacts.filter((c) => c.wa_id).map((c) => [c.wa_id as string, c]));
      const byUserId = new Map(contacts.filter((c) => c.user_id).map((c) => [c.user_id as string, c]));

      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const raw of messages) {
        const m = raw as {
          id?: string;
          from?: string;
          from_user_id?: string;
          user_id?: string;
          type?: string;
          text?: { body?: string };
          image?: { id?: string; caption?: string; mime_type?: string };
        };
        const rawFrom = typeof m.from === 'string' && m.from.trim() ? m.from.trim() : undefined;
        const fromUserId =
          (typeof m.from_user_id === 'string' && m.from_user_id) ||
          (typeof m.user_id === 'string' && m.user_id) ||
          undefined;
        const fromIsPhone = rawFrom ? looksLikePhone(rawFrom) : false;

        let waId = fromIsPhone && rawFrom ? rawFrom.replace(/\D+/g, '') : undefined;
        let userId = fromUserId ?? (!fromIsPhone && rawFrom ? rawFrom : undefined);

        const contact =
          (userId ? byUserId.get(userId) : undefined) ??
          (waId ? byWaId.get(waId) : undefined) ??
          contacts.find((c) => c.wa_id === rawFrom || c.user_id === userId);

        if (!waId && contact?.wa_id && looksLikePhone(contact.wa_id)) {
          waId = contact.wa_id.replace(/\D+/g, '');
        }
        if (!userId && contact?.user_id) userId = contact.user_id;

        out.push({
          messageId: typeof m.id === 'string' && m.id ? m.id : undefined,
          phoneNumberId: metadata.phone_number_id,
          displayPhoneNumber: metadata.display_phone_number,
          waId,
          userId,
          profileName: contact?.profile?.name,
          type: typeof m.type === 'string' ? m.type : 'unknown',
          text: m.text?.body ?? m.image?.caption,
          imageId: m.image?.id,
          imageMimeType: m.image?.mime_type,
        });
      }
    }
  }
  return out;
}

function summarizePayload(payload: unknown): { object: string; entryTail: string; fields: string; statuses: number } {
  const root = (payload ?? {}) as { object?: string; entry?: Array<{ id?: string; changes?: Array<{ field?: string; value?: { statuses?: unknown[] } }> }> };
  const entries = Array.isArray(root.entry) ? root.entry : [];
  const fields = new Set<string>();
  let statuses = 0;
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      if (change.field) fields.add(change.field);
      statuses += Array.isArray(change.value?.statuses) ? change.value.statuses.length : 0;
    }
  }
  const firstId = String(entries[0]?.id ?? '');
  return {
    object: String(root.object ?? ''),
    entryTail: firstId ? firstId.slice(-4) : '',
    fields: [...fields].join(','),
    statuses,
  };
}

// Meta WhatsApp incoming message handler (dynamic multi-number routing)
webhooksRouter.post('/whatsapp', async (req: RawBodyRequest, res) => {
  const rawBody =
    req.rawBody ?? (Buffer.isBuffer(req.body) ? (req.body as Buffer) : undefined);
  const signature = req.header('x-hub-signature-256');

  // In production an app secret is mandatory: never accept unsigned/forged
  // WhatsApp events (which can impersonate any owner phone).
  if (config.isProduction && !config.whatsapp.appSecret) {
    console.error('[webhooks] stage=signature_rejected reason=secret_unset');
    res.status(503).send('Webhook signature verification is not configured');
    return;
  }
  if (config.whatsapp.appSecret && (!rawBody || !verifyWhatsAppSignature(rawBody, signature))) {
    const reason = !rawBody ? 'missing_raw_body' : !signature ? 'missing_header' : 'mismatch';
    console.warn(`[webhooks] stage=signature_rejected reason=${reason}`);
    res.status(401).send('Invalid signature');
    return;
  }

  // Acknowledge fast so Meta doesn't retry while PNG renders. Processing
  // failures after this point are logged per-message below (never silent).
  res.sendStatus(200);

  try {
    const db = await getDb();

    let payload: unknown;
    if (rawBody) {
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch (err) {
        console.error('[webhooks] stage=parse_error', (err as Error).message);
        return;
      }
    } else {
      payload = req.body;
    }

    const messages = parseWhatsAppWebhookPayload(payload);
    const summary = summarizePayload(payload);
    console.log(
      `[webhooks] stage=ingress object=${summary.object || '?'} entry_tail=${summary.entryTail} ` +
        `fields=${summary.fields || '?'} messages=${messages.length} statuses=${summary.statuses}`
    );

    const channelCache = new Map<string, WhatsAppChannelCredentials | null>();
    const resolveCached = async (
      phoneNumberId?: string
    ): Promise<WhatsAppChannelCredentials | null> => {
      const key = phoneNumberId ?? '';
      if (!channelCache.has(key)) {
        channelCache.set(key, await resolveWhatsAppChannel(db, phoneNumberId ?? null));
      }
      return channelCache.get(key) ?? null;
    };

    for (const message of messages) {
      let claimed = false;
      const eventTail = message.messageId ? message.messageId.slice(-8) : '';
      try {
        if (message.messageId) {
          claimed = await db.claimWebhookEvent(message.messageId, 'whatsapp');
          if (!claimed) {
            console.log(`[webhooks] stage=duplicate event_tail=${eventTail}`);
            continue;
          }
        }

        const isText = message.type === 'text';
        const isImage = message.type === 'image' && message.imageId;
        if (!isText && !isImage) {
          console.log(
            `[webhooks] stage=skip_unsupported_type type=${message.type} event_tail=${eventTail}`
          );
          if (claimed && message.messageId) {
            await db.markWebhookEventOutcome(message.messageId, 'whatsapp', 'ignored', `unsupported_type:${message.type}`);
          }
          continue;
        }

        const channelCreds = await resolveCached(message.phoneNumberId);

        let imageBuffer: Buffer | undefined;
        let imageMimeType: string | undefined;
        let text = '';
        if (isText) {
          text = message.text ?? '';
        } else {
          text = '';
          // Caption is carried on the parsed text field for image messages below.
          const media = await downloadWhatsAppMedia(message.imageId as string, channelCreds);
          if (!media) {
            console.warn(
              `[webhooks] stage=media_download_failed event_tail=${eventTail} phone_tail=${(message.phoneNumberId ?? '').slice(-4)}`
            );
          } else {
            imageBuffer = media.buffer;
            imageMimeType = media.mimeType;
          }
        }

        const replies = await handleIncomingBotMessage(db, {
          senderPhone: message.waId ?? '',
          senderUserId: message.userId,
          text: message.text ?? text,
          imageBuffer,
          imageMimeType,
          profileName: message.profileName,
          channel: 'whatsapp',
          whatsappPhoneNumberId: message.phoneNumberId,
        });

        const senderKind = message.waId ? 'phone' : message.userId ? 'bsuid' : 'unknown';
        console.log(
          `[webhooks] stage=handled event_tail=${eventTail} kind=${senderKind} type=${message.type} ` +
            `replies=${replies.length} channel=${channelCreds?.label ?? 'none'} phone_tail=${(message.phoneNumberId ?? '').slice(-4)}`
        );

        for (const reply of replies) {
          let sent = false;
          if (reply.type === 'image' && reply.imageBuffer) {
            sent = await sendWhatsAppImage(
              reply.to,
              reply.imageBuffer,
              reply.caption ?? '',
              `${reply.receipt?.receiptNumber ?? 'receipt'}.png`,
              channelCreds,
              reply.recipientUserId
            );
          } else if (reply.text) {
            sent = await sendWhatsAppText(reply.to, reply.text, channelCreds, reply.recipientUserId);
          }
          if (!sent) {
            console.warn(
              `[webhooks] stage=send_failed event_tail=${eventTail} reply_type=${reply.type} ` +
                `channel=${channelCreds?.label ?? 'none'} recipient_kind=${reply.recipientUserId ? 'bsuid' : 'phone'}`
            );
          }
        }

        if (claimed && message.messageId) {
          await db.markWebhookEventOutcome(message.messageId, 'whatsapp', 'done');
        }
      } catch (err) {
        console.error(
          `[webhooks] stage=message_failed event_tail=${eventTail} type=${message.type}`,
          err
        );
        if (claimed && message.messageId) {
          await db
            .markWebhookEventOutcome(message.messageId, 'whatsapp', 'failed', (err as Error).message)
            .catch(() => undefined);
        }
      }
    }
  } catch (err) {
    console.error('[webhooks] stage=webhook_failed', err);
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
    await db
      .markWebhookEventOutcome(
        event.data.reference,
        'paystack',
        result ? 'done' : 'ignored',
        result ? undefined : 'payment_not_found'
      )
      .catch(() => undefined);
  }

  res.sendStatus(200);
});

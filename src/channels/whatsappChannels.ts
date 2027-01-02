/**
 * Multi-Number WhatsApp Channel Router (`src/channels/whatsappChannels.ts`)
 * ------------------------------------------------------------------------
 * Manages one or more Meta WhatsApp Business phone numbers stored in the
 * `whatsapp_channels` database table.
 *
 * Why this exists:
 * - Nigerian MSME bots occasionally have to rotate or add WhatsApp lines
 *   (e.g., carrier issues, Meta quality limit recovery, dedicated regional numbers).
 * - Request handlers MUST NOT hardcode a single `WHATSAPP_PHONE_NUMBER_ID`.
 * - Incoming Meta webhooks supply `entry[].changes[].value.metadata.phone_number_id`;
 *   this module resolves that exact channel's `access_token` so replies always go
 *   out from the same number the vendor texted.
 * - Outbound/simulator messages (like Paystack payment confirmations) fall back
 *   to the currently active default channel.
 */

import { config } from '../config.js';
import type {
  CreateWhatsAppChannelInput,
  DatabaseRepository,
  UpdateWhatsAppChannelInput,
} from '../db/repository.js';
import type { WhatsAppChannel } from '../types.js';

/** Minimal credentials required by Meta Graph API outbound calls. */
export interface WhatsAppChannelCredentials {
  phoneNumberId: string;
  accessToken: string;
  label?: string;
}

/** Public-safe view of a channel with its secret token masked for the Admin UI. */
export interface PublicWhatsAppChannel {
  id: string;
  label: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  tokenPreview: string;
  hasAccessToken: boolean;
  isActive: boolean;
  isDefault: boolean;
  createdAt: string;
}

/**
 * Masks a Meta Cloud API access token so it can be safely returned to the Admin UI.
 *
 * @param token - Full access token string.
 * @returns Masked token preview (e.g. `EAAG…x91F`).
 */
export function maskAccessToken(token: string): string {
  const clean = token.trim();
  if (!clean) return '';
  if (clean.length <= 10) return '••••••';
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

/**
 * Converts a full `WhatsAppChannel` DB record into a safe API response object
 * that omits the raw `accessToken`.
 *
 * @param channel - Database channel record.
 */
export function toPublicChannel(channel: WhatsAppChannel): PublicWhatsAppChannel {
  return {
    id: channel.id,
    label: channel.label,
    phoneNumberId: channel.phoneNumberId,
    displayPhoneNumber: channel.displayPhoneNumber,
    tokenPreview: maskAccessToken(channel.accessToken),
    hasAccessToken: Boolean(channel.accessToken.trim()),
    isActive: channel.isActive,
    isDefault: channel.isDefault,
    createdAt: channel.createdAt,
  };
}

/**
 * Seeds the `whatsapp_channels` table on startup if it is currently empty
 * and `WHATSAPP_PHONE_NUMBER_ID` is configured in `.env`.
 *
 * Business rule:
 * - Never overwrites or duplicates channels once at least one row exists.
 * - Seeds with `is_active = true` and `is_default = true`.
 *
 * @param db - Active database repository.
 * @returns The seeded channel, or `null` if no seeding was performed.
 */
export async function seedDefaultChannelFromEnv(
  db: DatabaseRepository
): Promise<WhatsAppChannel | null> {
  const existing = await db.listWhatsAppChannels();
  if (existing.length > 0) return null;

  const phoneNumberId = config.whatsapp.phoneNumberId.trim();
  if (!phoneNumberId) return null;

  const accessToken = config.whatsapp.accessToken.trim();
  return db.createWhatsAppChannel({
    label: 'Primary Line (Env Seed)',
    phoneNumberId,
    displayPhoneNumber: '',
    accessToken,
    isActive: true,
    isDefault: true,
  });
}

/**
 * Resolves the exact Meta WhatsApp credentials to use for a reply or media call.
 *
 * Resolution order:
 * 1. Exact active match for `phoneNumberId` (used for incoming Meta webhooks).
 * 2. Active default channel from `whatsapp_channels`.
 * 3. `.env` fallback ONLY if no channels are stored in DB at all (once rows
 *    exist, the DB is the source of truth — env changes never hijack replies).
 *
 * @param db - Active database repository.
 * @param phoneNumberId - Optional `metadata.phone_number_id` from Meta webhook payload.
 * @returns Resolved credentials, or `null` when running in simulator/unconfigured mode.
 */
export async function resolveWhatsAppChannel(
  db: DatabaseRepository,
  phoneNumberId?: string | null
): Promise<WhatsAppChannelCredentials | null> {
  const requestedId = phoneNumberId?.trim();
  if (requestedId) {
    const exact = await db.getWhatsAppChannelByPhoneNumberId(requestedId);
    if (exact && exact.isActive && exact.accessToken.trim()) {
      return {
        phoneNumberId: exact.phoneNumberId,
        accessToken: exact.accessToken,
        label: exact.label,
      };
    }
  }

  const defaultChannel = await db.getDefaultWhatsAppChannel();
  if (defaultChannel && defaultChannel.isActive && defaultChannel.accessToken.trim()) {
    return {
      phoneNumberId: defaultChannel.phoneNumberId,
      accessToken: defaultChannel.accessToken,
      label: defaultChannel.label,
    };
  }

  // Last-resort env fallback ONLY when the DB has no channels at all (pre-seed
  // first boot / stateless scripts). Once any row exists — even inactive —
  // env credentials must not silently override the DB-configured lines.
  const existing = await db.listWhatsAppChannels();
  if (existing.length === 0 && config.whatsapp.phoneNumberId && config.whatsapp.accessToken) {
    return {
      phoneNumberId: config.whatsapp.phoneNumberId,
      accessToken: config.whatsapp.accessToken,
      label: 'Env Fallback',
    };
  }

  return null;
}

/**
 * Returns true if at least one active WhatsApp channel (or env fallback) has
 * both a `phoneNumberId` and an `accessToken`.
 *
 * @param db - Active database repository.
 */
export async function hasLiveWhatsAppChannel(db: DatabaseRepository): Promise<boolean> {
  const resolved = await resolveWhatsAppChannel(db);
  return Boolean(resolved);
}

/**
 * Lists all WhatsApp channels (both active and inactive) formatted safely for Admin UI.
 *
 * @param db - Active database repository.
 */
export async function listPublicChannels(db: DatabaseRepository): Promise<PublicWhatsAppChannel[]> {
  const channels = await db.listWhatsAppChannels();
  return channels.map(toPublicChannel);
}

/**
 * Adds a new WhatsApp Business number to `whatsapp_channels`.
 * If this is the first channel in the table, it is automatically marked as default.
 *
 * @param db - Active database repository.
 * @param input - New channel fields (`label`, `phoneNumberId`, `displayPhoneNumber`, `accessToken`, `isDefault`).
 * @throws Error if `phoneNumberId` or `accessToken` is missing, or if `phoneNumberId` already exists.
 */
export class ChannelError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 409
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}

export async function addWhatsAppChannel(
  db: DatabaseRepository,
  input: CreateWhatsAppChannelInput
): Promise<WhatsAppChannel> {
  const label = input.label.trim();
  const phoneNumberId = input.phoneNumberId.trim();
  const accessToken = input.accessToken.trim();
  const isActive = input.isActive ?? true;
  if (!label) throw new ChannelError('Channel label is required.', 400);
  if (!phoneNumberId) throw new ChannelError('Meta phone_number_id is required.', 400);
  if (!accessToken) throw new ChannelError('Meta access_token is required.', 400);
  if (!isActive && input.isDefault) {
    throw new ChannelError('An inactive channel cannot be set as the default channel.', 400);
  }

  const duplicate = await db.getWhatsAppChannelByPhoneNumberId(phoneNumberId);
  if (duplicate) {
    throw new ChannelError(`Channel with phone_number_id "${phoneNumberId}" already exists.`, 409);
  }

  const existing = await db.listWhatsAppChannels();
  const shouldBeDefault = isActive && (Boolean(input.isDefault) || existing.length === 0);

  return db.createWhatsAppChannel({
    label,
    phoneNumberId,
    displayPhoneNumber: (input.displayPhoneNumber ?? '').trim(),
    accessToken,
    isActive,
    isDefault: shouldBeDefault,
  });
}

/**
 * Switches the active default WhatsApp channel in one operation.
 * The target channel is automatically activated if it was previously inactive.
 *
 * @param db - Active database repository.
 * @param channelId - Channel record ID to promote to default.
 */
export async function switchDefaultWhatsAppChannel(
  db: DatabaseRepository,
  channelId: string
): Promise<WhatsAppChannel> {
  const existing = await db.getWhatsAppChannelById(channelId);
  if (!existing) {
    throw new ChannelError(`WhatsApp channel not found: ${channelId}`, 404);
  }
  return db.setDefaultWhatsAppChannel(channelId);
}

/**
 * Updates a WhatsApp channel's label, display number, token, or active state.
 * Note: deactivating the current default channel clears its default flag so
 * outbound routing falls back cleanly to another active channel if available.
 *
 * @param db - Active database repository.
 * @param channelId - Channel ID to update.
 * @param patch - Partial fields to update.
 */
export async function updateWhatsAppChannelRecord(
  db: DatabaseRepository,
  channelId: string,
  patch: UpdateWhatsAppChannelInput
): Promise<WhatsAppChannel> {
  const existing = await db.getWhatsAppChannelById(channelId);
  if (!existing) throw new ChannelError(`WhatsApp channel not found: ${channelId}`, 404);

  if (patch.label !== undefined && !patch.label.trim()) {
    throw new ChannelError('Channel label cannot be empty.', 400);
  }
  if (patch.isActive === false && patch.isDefault === true) {
    throw new ChannelError('An inactive channel cannot be set as the default channel.', 400);
  }

  const cleanPatch: UpdateWhatsAppChannelInput = {
    label: patch.label !== undefined ? patch.label.trim() : undefined,
    displayPhoneNumber:
      patch.displayPhoneNumber !== undefined ? patch.displayPhoneNumber.trim() : undefined,
    accessToken:
      patch.accessToken !== undefined && patch.accessToken.trim()
        ? patch.accessToken.trim()
        : undefined,
    isActive: patch.isActive,
    isDefault: patch.isDefault,
  };

  if (cleanPatch.isActive === false && existing.isDefault) {
    cleanPatch.isDefault = false;
  } else if (cleanPatch.isDefault === true && cleanPatch.isActive === undefined && !existing.isActive) {
    cleanPatch.isActive = true;
  }

  return db.updateWhatsAppChannel(channelId, cleanPatch);
}

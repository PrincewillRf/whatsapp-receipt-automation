import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config();

const parseIntEnv = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
const isProduction = nodeEnv === 'production';

// Simulator is a local/testing tool. It defaults to ON outside production and
// OFF in production; SIMULATOR_ENABLED=true can explicitly re-enable it (and
// when re-enabled in production its routes require the admin key).
const simulatorEnabled =
  process.env.SIMULATOR_ENABLED === undefined
    ? !isProduction
    : process.env.SIMULATOR_ENABLED.trim().toLowerCase() === 'true';

export const config = {
  nodeEnv,
  isProduction,
  simulatorEnabled,
  port: parseIntEnv(process.env.PORT, 3000),
  publicBaseUrl: (
    process.env.APP_BASE_URL ||
    process.env.PUBLIC_BASE_URL ||
    // Render injects its public service URL; this prevents receipt QR links from
    // accidentally pointing at localhost when no custom domain is configured.
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RENDER_EXTERNAL_HOSTNAME
      ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
      : '') ||
    'http://localhost:3000'
  ).replace(/\/+$/, ''),
  platformName: process.env.PLATFORM_NAME || 'SlipBot',
  platformTagline: process.env.PLATFORM_TAGLINE || 'Instant WhatsApp Receipts',

  // Monetization defaults
  freeMonthlyLimit: parseIntEnv(process.env.FREE_MONTHLY_LIMIT, 15),
  proMonthlyPriceNgn: parseIntEnv(process.env.PRO_MONTHLY_PRICE_NGN, 3500),
  proPlanLabel: process.env.PRO_PLAN_LABEL || 'Pro Monthly',

  // Default currency (can be customized per business by vendor or admin)
  defaultCurrencyCode: (process.env.DEFAULT_CURRENCY_CODE || 'NGN').toUpperCase(),
  defaultCurrencySymbol: process.env.DEFAULT_CURRENCY_SYMBOL || '₦',

  // Admin auth (optional for local dev; always set in production)
  adminApiKey: process.env.ADMIN_API_KEY || '',

  // Database (PostgreSQL when DATABASE_URL is set; zero-config SQLite otherwise).
  // Production boot refuses the SQLite fallback (see src/db/index.ts).
  databaseUrl: process.env.DATABASE_URL || '',
  // Managed Postgres providers (Neon/Supabase) present publicly-trusted certs,
  // so TLS verification stays on. Set DATABASE_SSL_REJECT_UNAUTHORIZED=false
  // only for a self-signed/local proxy.
  dbSslRejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
  dataDir: path.resolve(process.cwd(), process.env.DATA_DIR || './data'),

  // Meta WhatsApp Cloud API
  whatsapp: {
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || 'slipbot-verify-token',
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    receiptTemplateName: process.env.WHATSAPP_RECEIPT_TEMPLATE_NAME || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v27.0',
  },

  // Optional AI parser fallback (disabled by default when OPENAI_API_KEY is blank/unset)
  openai: {
    apiKey: (process.env.OPENAI_API_KEY || '').trim(),
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  },

  // Optional multimodal provider used to auto-map arbitrary uploaded forms.
  // Gemini has a generous free tier (key from Google AI Studio); OpenAI vision
  // reuses OPENAI_API_KEY + OPENAI_MODEL (gpt-4o-mini supports images).
  vision: {
    geminiApiKey: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(),
    geminiModel: process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash-lite',
  },

  // Paystack billing
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
  },
} as const;

/**
 * Validates the secrets required for a safe production boot.
 * Returns a list of human-readable problems; the server treats any as fatal.
 */
export function getProductionConfigErrors(): string[] {
  const errors: string[] = [];

  if (!config.adminApiKey || config.adminApiKey.trim().length < 24) {
    errors.push(
      'ADMIN_API_KEY must be set to a random secret of at least 24 characters.'
    );
  }

  if (!config.whatsapp.appSecret || !config.whatsapp.appSecret.trim()) {
    errors.push(
      'WHATSAPP_APP_SECRET must be set to your Meta App Secret so incoming webhooks can be verified.'
    );
  }

  if (!/^postgres(?:ql)?:\/\//i.test(config.databaseUrl.trim())) {
    errors.push(
      'DATABASE_URL must be a valid postgres:// or postgresql:// connection string (SQLite fallback is disabled in production).'
    );
  }

  if (
    !config.whatsapp.verifyToken ||
    config.whatsapp.verifyToken === 'slipbot-verify-token' ||
    config.whatsapp.verifyToken.trim().length < 16
  ) {
    errors.push(
      'WHATSAPP_VERIFY_TOKEN must be a unique random secret of at least 16 characters, and Meta must use this exact value when subscribing the webhook.'
    );
  }

  let publicBaseUrlValid = false;
  try {
    const parsed = new URL(config.publicBaseUrl);
    publicBaseUrlValid =
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase());
  } catch {
    publicBaseUrlValid = false;
  }
  if (!publicBaseUrlValid) {
    errors.push(
      'APP_BASE_URL or PUBLIC_BASE_URL must be the public HTTPS service URL (or use Render, where RENDER_EXTERNAL_URL is detected automatically). Receipt QR links cannot point to localhost in production.'
    );
  }

  return errors;
}

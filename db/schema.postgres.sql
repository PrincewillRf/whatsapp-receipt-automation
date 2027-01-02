-- ============================================================================
-- ⚠️ Production Data Safety & Schema Migration Rules (Read Before Editing)
-- ============================================================================
-- 1. Never Drop, Truncate, or Reset Production Tables: Never use DROP TABLE,
--    TRUNCATE, or destructive column rewrites here or in startup migrations.
--    All changes must be additive and idempotent (ADD COLUMN IF NOT EXISTS
--    with safe defaults) so live vendor accounts, credit balances, logos,
--    signatures, and receipt history are never lost.
-- 2. Never Break Existing Receipt Verification URLs (/v/:receiptCode): Never
--    alter/remove GET /v/:receiptCode or invalidate legacy receipt codes.
-- 3. Always Require DATABASE_URL in Production: Never fall back to ephemeral
--    local SQLite when NODE_ENV=production; keep DATABASE_URL pointed to
--    persistent PostgreSQL (Supabase/Neon).
-- 4. Preserve Webhook Idempotency & Atomic Sequences: Never remove
--    processed_webhooks deduplication or atomic last_receipt_seq increments.
-- ============================================================================

-- SlipBot PostgreSQL Schema (Supabase / Neon / Railway Free Tier)
-- Auto-applied when DATABASE_URL is set, or run manually in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  owner_phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  display_phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  logo_path TEXT,
  logo_data TEXT,
  currency_code TEXT NOT NULL DEFAULT 'NGN',
  currency_symbol TEXT NOT NULL DEFAULT '₦',
  receipt_prefix TEXT NOT NULL DEFAULT 'RCP',
  next_receipt_seq INTEGER NOT NULL DEFAULT 1,
  last_receipt_seq INTEGER NOT NULL DEFAULT 0,
  invoice_prefix TEXT NOT NULL DEFAULT 'INV',
  last_invoice_seq INTEGER NOT NULL DEFAULT 0,
  footer_note TEXT NOT NULL DEFAULT '',
  accent_color TEXT NOT NULL DEFAULT '#0F766E',
  template_key TEXT NOT NULL DEFAULT 'modern',
  custom_template_bg TEXT,
  template_profile TEXT,
  template_field_map TEXT,
  signature_image TEXT,
  signature_text TEXT,
  bank_name TEXT NOT NULL DEFAULT '',
  account_number TEXT NOT NULL DEFAULT '',
  account_name TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT 'free',
  custom_monthly_limit INTEGER,
  show_watermark_override BOOLEAN,
  mode_b_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  receipt_credits_balance INTEGER NOT NULL DEFAULT 0,
  mode_b_credits_balance INTEGER NOT NULL DEFAULT 0,
  mode_b_used_this_month INTEGER NOT NULL DEFAULT 0,
  mode_b_period TEXT,
  pro_expires_at TIMESTAMPTZ NULL,
  onboarding_step TEXT NOT NULL DEFAULT 'name',
  pending_action_json JSONB NOT NULL DEFAULT '{"type":"none"}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe idempotent upgrades for existing deployments
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS last_receipt_seq INTEGER NOT NULL DEFAULT 0;
UPDATE businesses SET last_receipt_seq = GREATEST(0, next_receipt_seq - 1) WHERE last_receipt_seq = 0 AND next_receipt_seq > 1;
-- Separate invoice numbering (INV-####) from receipt numbering (RCP-####).
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS invoice_prefix TEXT NOT NULL DEFAULT 'INV';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS last_invoice_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS template_key TEXT NOT NULL DEFAULT 'modern';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS custom_template_bg TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS template_profile TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS template_field_map TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS signature_image TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS signature_text TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS bank_name TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS account_number TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS account_name TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS receipt_credits_balance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mode_b_credits_balance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mode_b_used_this_month INTEGER NOT NULL DEFAULT 0;
-- Persist compressed logos in the DB so ephemeral free-tier disks do not lose them.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS logo_data TEXT;
-- Lazy monthly reset marker (WAT YYYY-MM) and Pro subscription expiry.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mode_b_period TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS pro_expires_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS staff_members (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  phone TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT 'Staff',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  receipt_number TEXT NOT NULL,
  verify_token TEXT NOT NULL UNIQUE,
  created_by_phone TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  items_json JSONB NOT NULL,
  subtotal NUMERIC(14, 2) NOT NULL,
  discount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  delivery_fee NUMERIC(14, 2) NOT NULL DEFAULT 0,
  total NUMERIC(14, 2) NOT NULL,
  amount_paid NUMERIC(14, 2) NOT NULL DEFAULT 0,
  balance_due NUMERIC(14, 2) NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'PAID',
  payment_method TEXT NOT NULL DEFAULT 'Transfer',
  currency_code TEXT NOT NULL,
  currency_symbol TEXT NOT NULL,
  raw_message TEXT NOT NULL,
  delivery_mode TEXT NOT NULL DEFAULT 'mode_a',
  show_watermark BOOLEAN NOT NULL DEFAULT TRUE,
  image_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(business_id, receipt_number)
);

-- Safe idempotent upgrades for existing deployments
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS balance_due NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'PAID';

CREATE INDEX IF NOT EXISTS idx_receipts_business_created
  ON receipts(business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reference TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  amount_ngn NUMERIC(14, 2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  checkout_url TEXT NOT NULL,
  plan_target TEXT NOT NULL DEFAULT 'pro',
  purchase_type TEXT NOT NULL DEFAULT 'pro_subscription',
  receipt_credits INTEGER NOT NULL DEFAULT 0,
  mode_b_credits INTEGER NOT NULL DEFAULT 0,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

-- Safe idempotent upgrades for existing deployments
ALTER TABLE payments ADD COLUMN IF NOT EXISTS purchase_type TEXT NOT NULL DEFAULT 'pro_subscription';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS receipt_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS mode_b_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS chat_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT,
  sender_phone TEXT NOT NULL,
  direction TEXT NOT NULL,
  message_type TEXT NOT NULL,
  body TEXT NOT NULL,
  media_url TEXT,
  receipt_number TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_logs_sender_created
  ON chat_logs(sender_phone, created_at ASC);

CREATE TABLE IF NOT EXISTS whatsapp_channels (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  phone_number_id TEXT NOT NULL UNIQUE,
  display_phone_number TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS processed_webhooks (
  event_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  error TEXT
);

-- Safe idempotent upgrades for existing deployments (webhook outcome diagnostics)
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'processing';
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS error TEXT;

-- Seed default pricing & quota rules (never overwrite admin edits)
INSERT INTO app_settings (key, value, description) VALUES
  ('pro_monthly_price_ngn', '3500', 'Monthly price for Pro subscription in NGN'),
  ('pro_mode_b_monthly_cap', '50', 'Included monthly Mode B direct sends for Pro businesses'),
  ('payg_starter_price_ngn', '1000', 'Price in NGN for PAYG Starter credit pack'),
  ('payg_starter_credits', '50', 'Receipt credits included in PAYG Starter pack'),
  ('payg_starter_mode_b', '0', 'Mode B direct-send credits included in PAYG Starter pack'),
  ('payg_growth_price_ngn', '2000', 'Price in NGN for PAYG Growth credit pack'),
  ('payg_growth_credits', '120', 'Receipt credits included in PAYG Growth pack'),
  ('payg_growth_mode_b', '20', 'Mode B direct-send credits included in PAYG Growth pack'),
  ('payg_mode_b_addon_price_ngn', '1500', 'Price in NGN for Mode B add-on credit pack'),
  ('payg_mode_b_addon_credits', '100', 'Mode B direct-send credits included in Mode B add-on pack'),
  ('payg_custom_template_credit_cost', '10', 'Receipt credits required for non-Pro users to upload a custom receipt background')
ON CONFLICT (key) DO NOTHING;

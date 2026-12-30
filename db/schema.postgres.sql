-- SlipBot PostgreSQL Schema (Supabase / Neon / Railway Free Tier)
-- Auto-applied when DATABASE_URL is set, or run manually in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  owner_phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  display_phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  logo_path TEXT,
  currency_code TEXT NOT NULL DEFAULT 'NGN',
  currency_symbol TEXT NOT NULL DEFAULT '₦',
  receipt_prefix TEXT NOT NULL DEFAULT 'RCP',
  next_receipt_seq INTEGER NOT NULL DEFAULT 1,
  footer_note TEXT NOT NULL DEFAULT '',
  accent_color TEXT NOT NULL DEFAULT '#0F766E',
  plan TEXT NOT NULL DEFAULT 'free',
  custom_monthly_limit INTEGER,
  show_watermark_override BOOLEAN,
  mode_b_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  onboarding_step TEXT NOT NULL DEFAULT 'name',
  pending_action_json JSONB NOT NULL DEFAULT '{"type":"none"}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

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

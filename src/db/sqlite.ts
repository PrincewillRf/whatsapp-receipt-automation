/**
 * ⚠️ Production Data Safety & Schema Migration Rules (Read Before Editing)
 *
 * 1. Never Drop, Truncate, or Reset Production Tables: Never use DROP TABLE,
 *    TRUNCATE, or destructive column rewrites in db/schema.postgres.sql or
 *    startup migrations. All schema changes must be additive and idempotent
 *    (ADD COLUMN IF NOT EXISTS with safe defaults) so live vendor accounts,
 *    credit balances, logos, signatures, and receipt history are never lost.
 * 2. Never Break Existing Receipt Verification URLs (/v/:receiptCode): Never
 *    alter or remove GET /v/:receiptCode or invalidate legacy receipt code
 *    formats; existing vendor QR codes must remain verifiable indefinitely.
 * 3. Always Require DATABASE_URL in Production: Never fall back to ephemeral
 *    local SQLite storage when NODE_ENV=production; keep DATABASE_URL pointed
 *    to persistent PostgreSQL (Supabase/Neon).
 * 4. Preserve Webhook Idempotency & Atomic Sequences: Never remove
 *    processed_webhooks deduplication or atomic last_receipt_seq increments.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { DEFAULT_APP_SETTINGS } from '../config/settings.js';
import type {
  AppSetting,
  Business,
  ChatMessageLog,
  OnboardingStep,
  PaymentMetadata,
  PaymentRecord,
  PaymentStatus,
  PendingAction,
  PlanTier,
  PurchaseType,
  Receipt,
  ReceiptItem,
  StaffMember,
  TemplateKey,
  WhatsAppChannel,
} from '../types.js';
import type {
  CreateBusinessInput,
  CreateReceiptInput,
  CreateWhatsAppChannelInput,
  DatabaseRepository,
  SalesSummary,
  UpdateBusinessInput,
  UpdateReceiptPaymentInput,
  UpdateWhatsAppChannelInput,
} from './repository.js';

import { startOfMonthLagosIso } from '../utils/time.js';

const startOfCurrentMonthIso = startOfMonthLagosIso;

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function generateVerifyToken(): string {
  return crypto.randomBytes(12).toString('base64url');
}

export class SqliteRepository implements DatabaseRepository {
  private db: DatabaseSync;

  constructor(dbPath?: string) {
    const resolved = dbPath ?? path.join(config.dataDir, 'slipbot.db');
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  async init(): Promise<void> {
    this.db.exec(`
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
        show_watermark_override INTEGER,
        mode_b_enabled INTEGER NOT NULL DEFAULT 0,
        receipt_credits_balance INTEGER NOT NULL DEFAULT 0,
        mode_b_credits_balance INTEGER NOT NULL DEFAULT 0,
        mode_b_used_this_month INTEGER NOT NULL DEFAULT 0,
        mode_b_period TEXT,
        pro_expires_at TEXT,
        onboarding_step TEXT NOT NULL DEFAULT 'name',
        pending_action_json TEXT NOT NULL DEFAULT '{"type":"none"}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS staff_members (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        phone TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL DEFAULT 'Staff',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        receipt_number TEXT NOT NULL,
        verify_token TEXT NOT NULL UNIQUE,
        created_by_phone TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        items_json TEXT NOT NULL,
        subtotal REAL NOT NULL,
        discount REAL NOT NULL DEFAULT 0,
        delivery_fee REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL,
        amount_paid REAL NOT NULL DEFAULT 0,
        balance_due REAL NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'PAID',
        payment_method TEXT NOT NULL DEFAULT 'Transfer',
        currency_code TEXT NOT NULL,
        currency_symbol TEXT NOT NULL,
        raw_message TEXT NOT NULL,
        delivery_mode TEXT NOT NULL DEFAULT 'mode_a',
        show_watermark INTEGER NOT NULL DEFAULT 1,
        image_path TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(business_id, receipt_number)
      );

      CREATE INDEX IF NOT EXISTS idx_receipts_business_created
        ON receipts(business_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        reference TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        amount_ngn REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        checkout_url TEXT NOT NULL,
        plan_target TEXT NOT NULL DEFAULT 'pro',
        purchase_type TEXT NOT NULL DEFAULT 'pro_subscription',
        receipt_credits INTEGER NOT NULL DEFAULT 0,
        mode_b_credits INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        paid_at TEXT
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
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_logs_sender_created
        ON chat_logs(sender_phone, created_at ASC);

      CREATE TABLE IF NOT EXISTS whatsapp_channels (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        phone_number_id TEXT NOT NULL UNIQUE,
        display_phone_number TEXT NOT NULL DEFAULT '',
        access_token TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_webhooks (
        event_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'processing',
        error TEXT
      );
    `);

    // Safe column upgrades for pre-existing local SQLite databases
    this.ensureColumn('businesses', 'last_receipt_seq', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('businesses', 'invoice_prefix', "TEXT NOT NULL DEFAULT 'INV'");
    this.ensureColumn('businesses', 'last_invoice_seq', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec(
      'UPDATE businesses SET last_receipt_seq = MAX(0, next_receipt_seq - 1) WHERE last_receipt_seq = 0 AND next_receipt_seq > 1;'
    );
    this.ensureColumn('businesses', 'template_key', "TEXT NOT NULL DEFAULT 'modern'");
    this.ensureColumn('businesses', 'custom_template_bg', 'TEXT');
    this.ensureColumn('businesses', 'template_profile', 'TEXT');
    this.ensureColumn('businesses', 'template_field_map', 'TEXT');
    this.ensureColumn('businesses', 'signature_image', 'TEXT');
    this.ensureColumn('businesses', 'signature_text', 'TEXT');
    this.ensureColumn('businesses', 'receipt_credits_balance', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('businesses', 'mode_b_credits_balance', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('businesses', 'mode_b_used_this_month', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('businesses', 'logo_data', 'TEXT');
    this.ensureColumn('businesses', 'mode_b_period', 'TEXT');
    this.ensureColumn('businesses', 'pro_expires_at', 'TEXT');
    this.ensureColumn('payments', 'purchase_type', "TEXT NOT NULL DEFAULT 'pro_subscription'");
    this.ensureColumn('payments', 'receipt_credits', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('payments', 'mode_b_credits', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('payments', 'metadata_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('businesses', 'bank_name', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('businesses', 'account_number', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('businesses', 'account_name', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('receipts', 'amount_paid', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('receipts', 'balance_due', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('receipts', 'payment_status', "TEXT NOT NULL DEFAULT 'PAID'");
    this.ensureColumn('processed_webhooks', 'status', "TEXT NOT NULL DEFAULT 'processing'");
    this.ensureColumn('processed_webhooks', 'error', 'TEXT');

    // Seed default app_settings without overwriting admin edits
    const now = new Date().toISOString();
    const insertSetting = this.db.prepare(
      `INSERT OR IGNORE INTO app_settings (key, value, description, updated_at)
       VALUES (?, ?, ?, ?)`
    );
    for (const setting of DEFAULT_APP_SETTINGS) {
      insertSetting.run(setting.key, setting.value, setting.description, now);
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private mapBusiness(row: Record<string, unknown>): Business {
    let pendingAction: PendingAction = { type: 'none' };
    try {
      pendingAction = JSON.parse(String(row.pending_action_json || '{"type":"none"}'));
    } catch {
      pendingAction = { type: 'none' };
    }
    return {
      id: String(row.id),
      ownerPhone: String(row.owner_phone),
      name: String(row.name),
      displayPhone: String(row.display_phone),
      address: String(row.address),
      logoPath: row.logo_path ? String(row.logo_path) : null,
      logoData: row.logo_data ? String(row.logo_data) : null,
      currencyCode: String(row.currency_code),
      currencySymbol: String(row.currency_symbol),
      receiptPrefix: String(row.receipt_prefix),
      nextReceiptSeq: Number(row.next_receipt_seq),
      lastReceiptSeq: Number(row.last_receipt_seq ?? Math.max(0, Number(row.next_receipt_seq ?? 1) - 1)),
      footerNote: String(row.footer_note),
      accentColor: String(row.accent_color),
      templateKey: String(row.template_key || 'modern') as TemplateKey,
      customTemplateBg: row.custom_template_bg ? String(row.custom_template_bg) : null,
      templateProfile: row.template_profile ? String(row.template_profile) : null,
      templateFieldMap: (() => {
        if (!row.template_field_map) return null;
        try { return JSON.parse(String(row.template_field_map)) as Record<string, unknown>; }
        catch { return null; }
      })(),
      signatureImage: row.signature_image ? String(row.signature_image) : null,
      signatureText: row.signature_text ? String(row.signature_text) : null,
      bankName: String(row.bank_name ?? ''),
      accountNumber: String(row.account_number ?? ''),
      accountName: String(row.account_name ?? ''),
      plan: String(row.plan) as PlanTier,
      customMonthlyLimit: row.custom_monthly_limit == null ? null : Number(row.custom_monthly_limit),
      showWatermarkOverride:
        row.show_watermark_override == null ? null : Number(row.show_watermark_override) === 1,
      modeBEnabled: Number(row.mode_b_enabled) === 1,
      receiptCreditsBalance: Number(row.receipt_credits_balance ?? 0),
      modeBCreditsBalance: Number(row.mode_b_credits_balance ?? 0),
      modeBUsedThisMonth: Number(row.mode_b_used_this_month ?? 0),
      modeBPeriod: row.mode_b_period ? String(row.mode_b_period) : null,
      proExpiresAt: row.pro_expires_at ? String(row.pro_expires_at) : null,
      onboardingStep: String(row.onboarding_step) as OnboardingStep,
      pendingAction,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapStaff(row: Record<string, unknown>): StaffMember {
    return {
      id: String(row.id),
      businessId: String(row.business_id),
      phone: String(row.phone),
      label: String(row.label),
      active: Number(row.active) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapReceipt(row: Record<string, unknown>): Receipt {
    let items: ReceiptItem[] = [];
    try {
      items = JSON.parse(String(row.items_json || '[]'));
    } catch {
      items = [];
    }
    const total = Number(row.total);
    const rawStatus = String(row.payment_status || 'PAID') as PaymentStatus;
    const paymentStatus: PaymentStatus =
      rawStatus === 'PART_PAID' || rawStatus === 'UNPAID' || rawStatus === 'PAID'
        ? rawStatus
        : 'PAID';
    const rawPaid = row.amount_paid == null ? (paymentStatus === 'PAID' ? total : 0) : Number(row.amount_paid);
    const rawBalance =
      row.balance_due == null ? Math.max(0, total - rawPaid) : Number(row.balance_due);
    const amountPaid =
      paymentStatus === 'PAID' && rawPaid === 0 && rawBalance === 0 && total > 0 ? total : rawPaid;

    return {
      id: String(row.id),
      businessId: String(row.business_id),
      receiptNumber: String(row.receipt_number),
      verifyToken: String(row.verify_token),
      createdByPhone: String(row.created_by_phone),
      customerName: String(row.customer_name),
      customerPhone: row.customer_phone ? String(row.customer_phone) : null,
      items,
      subtotal: Number(row.subtotal),
      discount: Number(row.discount),
      deliveryFee: Number(row.delivery_fee),
      total,
      amountPaid,
      balanceDue: rawBalance,
      paymentStatus,
      paymentMethod: String(row.payment_method),
      currencyCode: String(row.currency_code),
      currencySymbol: String(row.currency_symbol),
      rawMessage: String(row.raw_message),
      deliveryMode: String(row.delivery_mode) as 'mode_a' | 'mode_b',
      showWatermark: Number(row.show_watermark) === 1,
      imagePath: row.image_path ? String(row.image_path) : null,
      createdAt: String(row.created_at),
    };
  }

  private mapPayment(row: Record<string, unknown>): PaymentRecord {
    const purchaseType = String(row.purchase_type || 'pro_subscription') as PurchaseType;
    const credits = Number(row.receipt_credits ?? 0);
    const modeBCredits = Number(row.mode_b_credits ?? 0);
    let metadata: PaymentMetadata = {
      businessId: String(row.business_id),
      purchaseType,
      credits,
      modeBCredits,
    };
    try {
      const parsed = JSON.parse(String(row.metadata_json || '{}')) as Partial<PaymentMetadata>;
      metadata = {
        ...metadata,
        ...parsed,
        businessId: parsed.businessId ?? String(row.business_id),
        purchaseType: (parsed.purchaseType as PurchaseType) ?? purchaseType,
        credits: parsed.credits ?? credits,
        modeBCredits: parsed.modeBCredits ?? modeBCredits,
      };
    } catch {
      // Keep default synthesized metadata
    }
    return {
      id: String(row.id),
      businessId: String(row.business_id),
      reference: String(row.reference),
      provider: String(row.provider) as 'paystack' | 'sandbox',
      amountNgn: Number(row.amount_ngn),
      status: String(row.status) as 'pending' | 'success' | 'failed',
      checkoutUrl: String(row.checkout_url),
      planTarget: String(row.plan_target) as PlanTier,
      purchaseType,
      credits,
      modeBCredits,
      metadata,
      createdAt: String(row.created_at),
      paidAt: row.paid_at ? String(row.paid_at) : null,
    };
  }

  private mapChannel(row: Record<string, unknown>): WhatsAppChannel {
    return {
      id: String(row.id),
      label: String(row.label),
      phoneNumberId: String(row.phone_number_id),
      displayPhoneNumber: String(row.display_phone_number ?? ''),
      accessToken: String(row.access_token ?? ''),
      isActive: Number(row.is_active) === 1,
      isDefault: Number(row.is_default) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapSetting(row: Record<string, unknown>): AppSetting {
    return {
      key: String(row.key),
      value: String(row.value),
      description: String(row.description ?? ''),
      updatedAt: String(row.updated_at),
    };
  }

  async getBusinessById(id: string): Promise<Business | null> {
    const row = this.db.prepare('SELECT * FROM businesses WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBusiness(row) : null;
  }

  async getBusinessByOwnerPhone(phone: string): Promise<Business | null> {
    const row = this.db.prepare('SELECT * FROM businesses WHERE owner_phone = ?').get(phone) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBusiness(row) : null;
  }

  async findBusinessByMemberPhone(
    phone: string
  ): Promise<{ business: Business; role: 'owner' | 'staff'; staff?: StaffMember } | null> {
    const ownerBusiness = await this.getBusinessByOwnerPhone(phone);
    if (ownerBusiness) {
      return { business: ownerBusiness, role: 'owner' };
    }

    const staffRow = this.db
      .prepare('SELECT * FROM staff_members WHERE phone = ? AND active = 1')
      .get(phone) as Record<string, unknown> | undefined;
    if (!staffRow) return null;

    const staff = this.mapStaff(staffRow);
    const business = await this.getBusinessById(staff.businessId);
    if (!business) return null;
    return { business, role: 'staff', staff };
  }

  async listBusinesses(): Promise<Business[]> {
    const rows = this.db.prepare('SELECT * FROM businesses ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapBusiness(r));
  }

  async createBusiness(input: CreateBusinessInput): Promise<Business> {
    const id = generateId('biz');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO businesses (
          id, owner_phone, name, display_phone, address, currency_code, currency_symbol,
          receipt_prefix, footer_note, accent_color, plan, onboarding_step, pending_action_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.ownerPhone,
        input.name ?? '',
        input.displayPhone ?? '',
        input.address ?? '',
        input.currencyCode.toUpperCase(),
        input.currencySymbol,
        (input.receiptPrefix ?? 'RCP').toUpperCase(),
        input.footerNote ?? '',
        input.accentColor ?? '#0F766E',
        input.plan ?? 'free',
        input.onboardingStep ?? 'name',
        '{"type":"none"}',
        now,
        now
      );
    const created = await this.getBusinessById(id);
    if (!created) throw new Error('Failed to read newly created business');
    return created;
  }

  async updateBusiness(id: string, patch: UpdateBusinessInput): Promise<Business> {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];

    if (patch.name !== undefined) {
      sets.push('name = ?');
      values.push(patch.name);
    }
    if (patch.displayPhone !== undefined) {
      sets.push('display_phone = ?');
      values.push(patch.displayPhone);
    }
    if (patch.address !== undefined) {
      sets.push('address = ?');
      values.push(patch.address);
    }
    if (patch.logoPath !== undefined) {
      sets.push('logo_path = ?');
      values.push(patch.logoPath);
    }
    if (patch.logoData !== undefined) {
      sets.push('logo_data = ?');
      values.push(patch.logoData);
    }
    if (patch.currencyCode !== undefined) {
      sets.push('currency_code = ?');
      values.push(patch.currencyCode.toUpperCase());
    }
    if (patch.currencySymbol !== undefined) {
      sets.push('currency_symbol = ?');
      values.push(patch.currencySymbol);
    }
    if (patch.receiptPrefix !== undefined) {
      sets.push('receipt_prefix = ?');
      values.push(patch.receiptPrefix.toUpperCase());
    }
    if (patch.footerNote !== undefined) {
      sets.push('footer_note = ?');
      values.push(patch.footerNote);
    }
    if (patch.accentColor !== undefined) {
      sets.push('accent_color = ?');
      values.push(patch.accentColor);
    }
    if (patch.templateKey !== undefined) {
      sets.push('template_key = ?');
      values.push(patch.templateKey);
    }
    if (patch.customTemplateBg !== undefined) {
      sets.push('custom_template_bg = ?');
      values.push(patch.customTemplateBg);
    }
    if (patch.templateProfile !== undefined) {
      sets.push('template_profile = ?');
      values.push(patch.templateProfile);
    }
    if (patch.templateFieldMap !== undefined) {
      sets.push('template_field_map = ?');
      values.push(patch.templateFieldMap === null ? null : JSON.stringify(patch.templateFieldMap));
    }
    if (patch.signatureImage !== undefined) {
      sets.push('signature_image = ?');
      values.push(patch.signatureImage);
    }
    if (patch.signatureText !== undefined) {
      sets.push('signature_text = ?');
      values.push(patch.signatureText);
    }
    if (patch.bankName !== undefined) {
      sets.push('bank_name = ?');
      values.push(patch.bankName);
    }
    if (patch.accountNumber !== undefined) {
      sets.push('account_number = ?');
      values.push(patch.accountNumber);
    }
    if (patch.accountName !== undefined) {
      sets.push('account_name = ?');
      values.push(patch.accountName);
    }
    if (patch.plan !== undefined) {
      sets.push('plan = ?');
      values.push(patch.plan);
    }
    if (patch.customMonthlyLimit !== undefined) {
      sets.push('custom_monthly_limit = ?');
      values.push(patch.customMonthlyLimit);
    }
    if (patch.showWatermarkOverride !== undefined) {
      sets.push('show_watermark_override = ?');
      values.push(patch.showWatermarkOverride === null ? null : patch.showWatermarkOverride ? 1 : 0);
    }
    if (patch.modeBEnabled !== undefined) {
      sets.push('mode_b_enabled = ?');
      values.push(patch.modeBEnabled ? 1 : 0);
    }
    if (patch.receiptCreditsBalance !== undefined) {
      sets.push('receipt_credits_balance = ?');
      values.push(Math.max(0, Math.floor(patch.receiptCreditsBalance)));
    }
    if (patch.modeBCreditsBalance !== undefined) {
      sets.push('mode_b_credits_balance = ?');
      values.push(Math.max(0, Math.floor(patch.modeBCreditsBalance)));
    }
    if (patch.modeBUsedThisMonth !== undefined) {
      sets.push('mode_b_used_this_month = ?');
      values.push(Math.max(0, Math.floor(patch.modeBUsedThisMonth)));
    }
    if (patch.modeBPeriod !== undefined) {
      sets.push('mode_b_period = ?');
      values.push(patch.modeBPeriod);
    }
    if (patch.proExpiresAt !== undefined) {
      sets.push('pro_expires_at = ?');
      values.push(patch.proExpiresAt);
    }
    if (patch.onboardingStep !== undefined) {
      sets.push('onboarding_step = ?');
      values.push(patch.onboardingStep);
    }
    if (patch.pendingAction !== undefined) {
      sets.push('pending_action_json = ?');
      values.push(JSON.stringify(patch.pendingAction));
    }

    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(id);

    this.db.prepare(`UPDATE businesses SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    const updated = await this.getBusinessById(id);
    if (!updated) throw new Error(`Business not found: ${id}`);
    return updated;
  }

  async migrateOwnerPhone(businessId: string, newOwnerPhone: string): Promise<Business> {
    const existing = await this.getBusinessById(businessId);
    if (!existing) throw new Error(`Business not found: ${businessId}`);
    if (existing.ownerPhone === newOwnerPhone) {
      return existing;
    }

    const ownerConflict = await this.getBusinessByOwnerPhone(newOwnerPhone);
    if (ownerConflict && ownerConflict.id !== businessId) {
      throw new Error(
        `Phone number ${newOwnerPhone} already owns another business (${ownerConflict.name || ownerConflict.id}).`
      );
    }

    const staffConflict = this.db
      .prepare('SELECT * FROM staff_members WHERE phone = ? AND active = 1')
      .get(newOwnerPhone) as Record<string, unknown> | undefined;
    if (staffConflict) {
      if (String(staffConflict.business_id) !== businessId) {
        throw new Error(`Phone number ${newOwnerPhone} is already an active staff member of another business.`);
      }
      // Deactivate old staff record on the same business since this number is now the owner
      this.db
        .prepare('UPDATE staff_members SET active = 0 WHERE id = ?')
        .run(String(staffConflict.id));
    }

    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE businesses SET owner_phone = ?, updated_at = ? WHERE id = ?')
      .run(newOwnerPhone, now, businessId);

    const updated = await this.getBusinessById(businessId);
    if (!updated) throw new Error(`Business not found after migration: ${businessId}`);
    return updated;
  }

  async listStaff(businessId: string): Promise<StaffMember[]> {
    const rows = this.db
      .prepare('SELECT * FROM staff_members WHERE business_id = ? AND active = 1 ORDER BY created_at ASC')
      .all(businessId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStaff(r));
  }

  async addStaff(businessId: string, phone: string, label = 'Staff'): Promise<StaffMember> {
    const existing = this.db.prepare('SELECT * FROM staff_members WHERE phone = ?').get(phone) as
      | Record<string, unknown>
      | undefined;
    if (existing) {
      if (String(existing.business_id) !== businessId && Number(existing.active) === 1) {
        throw new Error('This phone number is already linked to another business account.');
      }
      this.db
        .prepare('UPDATE staff_members SET business_id = ?, label = ?, active = 1 WHERE id = ?')
        .run(businessId, label, String(existing.id));
      const updated = this.db
        .prepare('SELECT * FROM staff_members WHERE id = ?')
        .get(String(existing.id)) as Record<string, unknown>;
      return this.mapStaff(updated);
    }

    const id = generateId('stf');
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO staff_members (id, business_id, phone, label, active, created_at) VALUES (?, ?, ?, ?, 1, ?)'
      )
      .run(id, businessId, phone, label, now);
    const created = this.db.prepare('SELECT * FROM staff_members WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapStaff(created);
  }

  async removeStaff(businessId: string, phone: string): Promise<boolean> {
    const result = this.db
      .prepare('UPDATE staff_members SET active = 0 WHERE business_id = ? AND phone = ? AND active = 1')
      .run(businessId, phone);
    return Number(result.changes) > 0;
  }

  async createReceipt(input: CreateReceiptInput): Promise<Receipt> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      const isInvoiceSeries = input.numberSeries === 'INV';
      const sequenceSql = isInvoiceSeries
        ? `UPDATE businesses
           SET last_invoice_seq = last_invoice_seq + 1,
               updated_at = ?
           WHERE id = ?
           RETURNING invoice_prefix AS prefix, last_invoice_seq AS seq`
        : `UPDATE businesses
           SET last_receipt_seq = last_receipt_seq + 1,
               next_receipt_seq = last_receipt_seq + 2,
               updated_at = ?
           WHERE id = ?
           RETURNING receipt_prefix AS prefix, last_receipt_seq AS seq`;
      const bizRow = this.db
        .prepare(sequenceSql)
        .get(now, input.businessId) as Record<string, unknown> | undefined;
      if (!bizRow) {
        throw new Error(`Business not found: ${input.businessId}`);
      }

      const fallbackPrefix = isInvoiceSeries ? 'INV' : 'RCP';
      const prefix = String(bizRow.prefix || fallbackPrefix).toUpperCase();
      const seq = Number(bizRow.seq || 1);
      const receiptNumber = `${prefix}-${String(seq).padStart(4, '0')}`;
      const id = generateId('rcp');
      const verifyToken = generateVerifyToken();

      this.db
        .prepare(
          `INSERT INTO receipts (
            id, business_id, receipt_number, verify_token, created_by_phone,
            customer_name, customer_phone, items_json, subtotal, discount, delivery_fee, total,
            amount_paid, balance_due, payment_status,
            payment_method, currency_code, currency_symbol, raw_message,
            delivery_mode, show_watermark, image_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.businessId,
          receiptNumber,
          verifyToken,
          input.createdByPhone,
          input.customerName,
          input.customerPhone,
          JSON.stringify(input.items),
          input.subtotal,
          input.discount,
          input.deliveryFee,
          input.total,
          input.amountPaid,
          input.balanceDue,
          input.paymentStatus,
          input.paymentMethod,
          input.currencyCode,
          input.currencySymbol,
          input.rawMessage,
          input.deliveryMode,
          input.showWatermark ? 1 : 0,
          input.imagePath ?? null,
          now
        );

      this.db.exec('COMMIT');

      const created = await this.getReceiptById(id);
      if (!created) throw new Error('Failed to load newly created receipt');
      return created;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async updateReceiptImagePath(receiptId: string, imagePath: string): Promise<void> {
    this.db.prepare('UPDATE receipts SET image_path = ? WHERE id = ?').run(imagePath, receiptId);
  }

  async updateReceiptPayment(
    receiptId: string,
    patch: UpdateReceiptPaymentInput,
    businessId?: string
  ): Promise<Receipt | null> {
    const sets = ['amount_paid = ?', 'balance_due = ?', 'payment_status = ?'];
    const params: Array<string | number> = [patch.amountPaid, patch.balanceDue, patch.paymentStatus];
    if (patch.paymentMethod !== undefined) {
      sets.push('payment_method = ?');
      params.push(patch.paymentMethod);
    }
    params.push(receiptId);
    const whereClause = businessId ? 'WHERE id = ? AND business_id = ?' : 'WHERE id = ?';
    if (businessId) params.push(businessId);
    const res = this.db
      .prepare(`UPDATE receipts SET ${sets.join(', ')} ${whereClause}`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getReceiptById(receiptId);
  }

  async getReceiptById(id: string): Promise<Receipt | null> {
    const row = this.db.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapReceipt(row) : null;
  }

  async getReceiptByVerifyToken(
    token: string
  ): Promise<{ receipt: Receipt; business: Business } | null> {
    const row = this.db.prepare('SELECT * FROM receipts WHERE verify_token = ?').get(token) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const receipt = this.mapReceipt(row);
    const business = await this.getBusinessById(receipt.businessId);
    if (!business) return null;
    return { receipt, business };
  }

  async findReceiptByCode(
    receiptCode: string
  ): Promise<{ receipt: Receipt; business: Business } | null> {
    const normalized = receiptCode.trim().toUpperCase();
    const row = this.db
      .prepare('SELECT * FROM receipts WHERE UPPER(receipt_number) = ? ORDER BY created_at DESC LIMIT 1')
      .get(normalized) as Record<string, unknown> | undefined;
    if (!row) return null;
    const receipt = this.mapReceipt(row);
    const business = await this.getBusinessById(receipt.businessId);
    if (!business) return null;
    return { receipt, business };
  }

  async findReceiptByNumber(businessId: string, receiptNumber: string): Promise<Receipt | null> {
    const normalized = receiptNumber.trim().toUpperCase();
    let row = this.db
      .prepare('SELECT * FROM receipts WHERE business_id = ? AND UPPER(receipt_number) = ?')
      .get(businessId, normalized) as Record<string, unknown> | undefined;

    if (!row && /^\d+$/.test(normalized)) {
      const biz = await this.getBusinessById(businessId);
      const prefix = biz?.receiptPrefix || 'RCP';
      const padded = `${prefix}-${normalized.padStart(4, '0')}`;
      row = this.db
        .prepare('SELECT * FROM receipts WHERE business_id = ? AND UPPER(receipt_number) = ?')
        .get(businessId, padded) as Record<string, unknown> | undefined;
    }

    return row ? this.mapReceipt(row) : null;
  }

  async listReceiptsByBusiness(businessId: string, limit = 50): Promise<Receipt[]> {
    const rows = this.db
      .prepare('SELECT * FROM receipts WHERE business_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(businessId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapReceipt(r));
  }

  async listAllReceipts(limit = 50): Promise<Array<Receipt & { businessName: string }>> {
    const rows = this.db
      .prepare(
        `SELECT r.*, b.name AS business_name
         FROM receipts r
         JOIN businesses b ON b.id = r.business_id
         ORDER BY r.created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapReceipt(r),
      businessName: String(r.business_name || 'Unnamed Business'),
    }));
  }

  async countReceiptsSince(businessId: string, isoSince: string): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM receipts WHERE business_id = ? AND created_at >= ?')
      .get(businessId, isoSince) as Record<string, unknown>;
    return Number(row?.cnt ?? 0);
  }

  async getSalesSummary(businessId: string, isoSince: string): Promise<SalesSummary> {
    const biz = await this.getBusinessById(businessId);
    const rows = this.db
      .prepare('SELECT * FROM receipts WHERE business_id = ? AND created_at >= ? ORDER BY created_at DESC')
      .all(businessId, isoSince) as Array<Record<string, unknown>>;
    const receipts = rows.map((r) => this.mapReceipt(r));

    const itemMap = new Map<string, { name: string; quantity: number; revenue: number }>();
    const methodMap = new Map<string, { method: string; count: number; total: number }>();
    let totalAmount = 0;

    for (const r of receipts) {
      totalAmount += r.total;
      const methodKey = r.paymentMethod || 'Transfer';
      const existingMethod = methodMap.get(methodKey) ?? { method: methodKey, count: 0, total: 0 };
      existingMethod.count += 1;
      existingMethod.total += r.total;
      methodMap.set(methodKey, existingMethod);

      for (const item of r.items) {
        const key = item.name.trim().toLowerCase();
        const existingItem = itemMap.get(key) ?? { name: item.name, quantity: 0, revenue: 0 };
        existingItem.quantity += item.quantity;
        existingItem.revenue += item.lineTotal;
        itemMap.set(key, existingItem);
      }
    }

    return {
      count: receipts.length,
      totalAmount,
      currencyCode: biz?.currencyCode ?? config.defaultCurrencyCode,
      currencySymbol: biz?.currencySymbol ?? config.defaultCurrencySymbol,
      topItems: [...itemMap.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 5),
      byPaymentMethod: [...methodMap.values()].sort((a, b) => b.total - a.total),
    };
  }

  async claimWebhookEvent(eventId: string, source: 'whatsapp' | 'paystack'): Promise<boolean> {
    const id = eventId.trim();
    if (!id) return true;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_webhooks (event_id, source, created_at, status)
         VALUES (?, ?, ?, 'processing')`
      )
      .run(id, source, new Date().toISOString());
    return Number(res.changes) > 0;
  }

  async markWebhookEventOutcome(
    eventId: string,
    source: 'whatsapp' | 'paystack',
    status: 'processing' | 'done' | 'failed' | 'ignored',
    error?: string
  ): Promise<void> {
    const id = eventId.trim();
    if (!id) return;
    this.db
      .prepare('UPDATE processed_webhooks SET status = ?, error = ? WHERE event_id = ? AND source = ?')
      .run(status, error ? error.slice(0, 500) : null, id, source);
  }

  async createPayment(
    input: Omit<PaymentRecord, 'id' | 'createdAt' | 'paidAt'>
  ): Promise<PaymentRecord> {
    const id = generateId('pay');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO payments (
          id, business_id, reference, provider, amount_ngn, status, checkout_url, plan_target,
          purchase_type, receipt_credits, mode_b_credits, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.businessId,
        input.reference,
        input.provider,
        input.amountNgn,
        input.status,
        input.checkoutUrl,
        input.planTarget,
        input.purchaseType,
        input.credits,
        input.modeBCredits,
        JSON.stringify(input.metadata ?? {}),
        now
      );
    const created = this.db.prepare('SELECT * FROM payments WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapPayment(created);
  }

  async getPaymentByReference(reference: string): Promise<PaymentRecord | null> {
    const row = this.db.prepare('SELECT * FROM payments WHERE reference = ?').get(reference) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapPayment(row) : null;
  }

  async markPaymentSuccess(
    reference: string
  ): Promise<{ payment: PaymentRecord; business: Business; applied: boolean } | null> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const payment = await this.getPaymentByReference(reference);
      if (!payment) {
        this.db.exec('ROLLBACK');
        return null;
      }

      if (payment.status === 'success') {
        const existingBiz = await this.getBusinessById(payment.businessId);
        this.db.exec('COMMIT');
        if (!existingBiz) return null;
        return { payment, business: existingBiz, applied: false };
      }

      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE payments SET status = 'success', paid_at = ? WHERE reference = ?")
        .run(now, reference);

      const biz = await this.getBusinessById(payment.businessId);
      if (!biz) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const patch: UpdateBusinessInput = {};
      if (payment.purchaseType === 'pro_subscription') {
        patch.plan = payment.planTarget || 'pro';
        const currentExpiryMs = biz.proExpiresAt ? Date.parse(biz.proExpiresAt) : NaN;
        const baseMs = Number.isFinite(currentExpiryMs) && currentExpiryMs > Date.now()
          ? currentExpiryMs
          : Date.now();
        patch.proExpiresAt = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();
      }
      if (payment.credits > 0) {
        patch.receiptCreditsBalance = biz.receiptCreditsBalance + payment.credits;
      }
      if (payment.modeBCredits > 0) {
        patch.modeBCreditsBalance = biz.modeBCreditsBalance + payment.modeBCredits;
      }

      const business = await this.updateBusiness(payment.businessId, patch);
      const updatedPayment = (await this.getPaymentByReference(reference))!;
      this.db.exec('COMMIT');
      return { payment: updatedPayment, business, applied: true };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async listPaymentsByBusiness(businessId: string): Promise<PaymentRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM payments WHERE business_id = ? ORDER BY created_at DESC')
      .all(businessId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPayment(r));
  }

  // Multi-number WhatsApp channels
  async listWhatsAppChannels(): Promise<WhatsAppChannel[]> {
    const rows = this.db
      .prepare('SELECT * FROM whatsapp_channels ORDER BY is_default DESC, is_active DESC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapChannel(r));
  }

  async getWhatsAppChannelById(id: string): Promise<WhatsAppChannel | null> {
    const row = this.db.prepare('SELECT * FROM whatsapp_channels WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapChannel(row) : null;
  }

  async getWhatsAppChannelByPhoneNumberId(phoneNumberId: string): Promise<WhatsAppChannel | null> {
    const row = this.db
      .prepare('SELECT * FROM whatsapp_channels WHERE phone_number_id = ?')
      .get(phoneNumberId) as Record<string, unknown> | undefined;
    return row ? this.mapChannel(row) : null;
  }

  async getDefaultWhatsAppChannel(): Promise<WhatsAppChannel | null> {
    const defaultRow = this.db
      .prepare(
        'SELECT * FROM whatsapp_channels WHERE is_default = 1 AND is_active = 1 ORDER BY created_at ASC LIMIT 1'
      )
      .get() as Record<string, unknown> | undefined;
    if (defaultRow) return this.mapChannel(defaultRow);

    const anyActive = this.db
      .prepare('SELECT * FROM whatsapp_channels WHERE is_active = 1 ORDER BY created_at ASC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    return anyActive ? this.mapChannel(anyActive) : null;
  }

  async createWhatsAppChannel(input: CreateWhatsAppChannelInput): Promise<WhatsAppChannel> {
    const id = generateId('wac');
    const now = new Date().toISOString();
    const isActive = input.isActive !== false ? 1 : 0;
    const isDefault = input.isDefault ? 1 : 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (isDefault === 1) {
        this.db.prepare('UPDATE whatsapp_channels SET is_default = 0').run();
      }
      this.db
        .prepare(
          `INSERT INTO whatsapp_channels (
            id, label, phone_number_id, display_phone_number, access_token, is_active, is_default, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.label,
          input.phoneNumberId,
          input.displayPhoneNumber ?? '',
          input.accessToken,
          isActive,
          isDefault,
          now
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const created = await this.getWhatsAppChannelById(id);
    if (!created) throw new Error('Failed to load newly created WhatsApp channel');
    return created;
  }

  async updateWhatsAppChannel(
    id: string,
    patch: UpdateWhatsAppChannelInput
  ): Promise<WhatsAppChannel> {
    const sets: string[] = [];
    const values: Array<string | number> = [];

    if (patch.label !== undefined) {
      sets.push('label = ?');
      values.push(patch.label);
    }
    if (patch.displayPhoneNumber !== undefined) {
      sets.push('display_phone_number = ?');
      values.push(patch.displayPhoneNumber);
    }
    if (patch.accessToken !== undefined) {
      sets.push('access_token = ?');
      values.push(patch.accessToken);
    }
    if (patch.isActive !== undefined) {
      sets.push('is_active = ?');
      values.push(patch.isActive ? 1 : 0);
    }
    if (patch.isDefault !== undefined) {
      sets.push('is_default = ?');
      values.push(patch.isDefault ? 1 : 0);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = await this.getWhatsAppChannelById(id);
      if (!target) {
        throw new Error(`WhatsApp channel not found: ${id}`);
      }
      if (patch.isDefault === true) {
        this.db.prepare('UPDATE whatsapp_channels SET is_default = 0').run();
      }
      if (sets.length > 0) {
        values.push(id);
        this.db.prepare(`UPDATE whatsapp_channels SET ${sets.join(', ')} WHERE id = ?`).run(...values);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const updated = await this.getWhatsAppChannelById(id);
    if (!updated) throw new Error(`WhatsApp channel not found: ${id}`);
    return updated;
  }

  async setDefaultWhatsAppChannel(id: string): Promise<WhatsAppChannel> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = await this.getWhatsAppChannelById(id);
      if (!target) {
        throw new Error(`WhatsApp channel not found: ${id}`);
      }
      this.db.prepare('UPDATE whatsapp_channels SET is_default = 0').run();
      this.db.prepare('UPDATE whatsapp_channels SET is_default = 1, is_active = 1 WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const updated = await this.getWhatsAppChannelById(id);
    if (!updated) throw new Error(`WhatsApp channel not found: ${id}`);
    return updated;
  }

  // Dynamic runtime app settings
  async listAppSettings(): Promise<AppSetting[]> {
    const rows = this.db.prepare('SELECT * FROM app_settings ORDER BY key ASC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSetting(r));
  }

  async getAppSetting(key: string): Promise<AppSetting | null> {
    const row = this.db.prepare('SELECT * FROM app_settings WHERE key = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSetting(row) : null;
  }

  async upsertAppSetting(key: string, value: string, description?: string): Promise<AppSetting> {
    const now = new Date().toISOString();
    const existing = await this.getAppSetting(key);
    if (existing) {
      const nextDescription =
        description !== undefined && description !== '' ? description : existing.description;
      this.db
        .prepare('UPDATE app_settings SET value = ?, description = ?, updated_at = ? WHERE key = ?')
        .run(value, nextDescription, now, key);
    } else {
      this.db
        .prepare('INSERT INTO app_settings (key, value, description, updated_at) VALUES (?, ?, ?, ?)')
        .run(key, value, description ?? '', now);
    }
    const updated = await this.getAppSetting(key);
    if (!updated) throw new Error(`Failed to upsert setting: ${key}`);
    return updated;
  }

  async logChatMessage(input: Omit<ChatMessageLog, 'id' | 'createdAt'>): Promise<ChatMessageLog> {
    const id = generateId('msg');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chat_logs (
          id, business_id, sender_phone, direction, message_type, body, media_url, receipt_number, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.businessId,
        input.senderPhone,
        input.direction,
        input.messageType,
        input.body,
        input.mediaUrl,
        input.receiptNumber,
        now
      );
    return { id, createdAt: now, ...input };
  }

  async listChatMessages(senderPhone: string, limit = 100): Promise<ChatMessageLog[]> {
    const rows = this.db
      .prepare('SELECT * FROM chat_logs WHERE sender_phone = ? ORDER BY created_at ASC LIMIT ?')
      .all(senderPhone, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      businessId: r.business_id ? String(r.business_id) : null,
      senderPhone: String(r.sender_phone),
      direction: String(r.direction) as 'in' | 'out',
      messageType: String(r.message_type) as 'text' | 'image',
      body: String(r.body),
      mediaUrl: r.media_url ? String(r.media_url) : null,
      receiptNumber: r.receipt_number ? String(r.receipt_number) : null,
      createdAt: String(r.created_at),
    }));
  }

  async clearChatMessages(senderPhone: string): Promise<void> {
    this.db.prepare('DELETE FROM chat_logs WHERE sender_phone = ?').run(senderPhone);
  }

  async getPlatformStats() {
    const bizTotal = Number(
      (this.db.prepare('SELECT COUNT(*) AS cnt FROM businesses').get() as Record<string, unknown>)?.cnt ?? 0
    );
    const proTotal = Number(
      (
        this.db
          .prepare("SELECT COUNT(*) AS cnt FROM businesses WHERE plan IN ('pro', 'enterprise')")
          .get() as Record<string, unknown>
      )?.cnt ?? 0
    );
    const receiptTotal = Number(
      (this.db.prepare('SELECT COUNT(*) AS cnt FROM receipts').get() as Record<string, unknown>)?.cnt ?? 0
    );
    const monthSince = startOfCurrentMonthIso();
    const monthReceipts = Number(
      (
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM receipts WHERE created_at >= ?')
          .get(monthSince) as Record<string, unknown>
      )?.cnt ?? 0
    );
    const payRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_ngn), 0) AS total FROM payments WHERE status = 'success'"
      )
      .get() as Record<string, unknown>;

    return {
      totalBusinesses: bizTotal,
      proBusinesses: proTotal,
      freeBusinesses: Math.max(0, bizTotal - proTotal),
      totalReceipts: receiptTotal,
      receiptsThisMonth: monthReceipts,
      paidPayments: Number(payRow?.cnt ?? 0),
      totalRevenueNgn: Number(payRow?.total ?? 0),
    };
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import type {
  Business,
  ChatMessageLog,
  OnboardingStep,
  PaymentRecord,
  PendingAction,
  PlanTier,
  Receipt,
  ReceiptItem,
  StaffMember,
} from '../types.js';
import type {
  CreateBusinessInput,
  CreateReceiptInput,
  DatabaseRepository,
  SalesSummary,
  UpdateBusinessInput,
} from './repository.js';

function startOfCurrentMonthIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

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

  async init(): Promise<void> {
    this.db.exec(`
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
        show_watermark_override INTEGER,
        mode_b_enabled INTEGER NOT NULL DEFAULT 0,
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
    `);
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
      currencyCode: String(row.currency_code),
      currencySymbol: String(row.currency_symbol),
      receiptPrefix: String(row.receipt_prefix),
      nextReceiptSeq: Number(row.next_receipt_seq),
      footerNote: String(row.footer_note),
      accentColor: String(row.accent_color),
      plan: String(row.plan) as PlanTier,
      customMonthlyLimit: row.custom_monthly_limit == null ? null : Number(row.custom_monthly_limit),
      showWatermarkOverride:
        row.show_watermark_override == null ? null : Number(row.show_watermark_override) === 1,
      modeBEnabled: Number(row.mode_b_enabled) === 1,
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
      total: Number(row.total),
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
    return {
      id: String(row.id),
      businessId: String(row.business_id),
      reference: String(row.reference),
      provider: String(row.provider) as 'paystack' | 'sandbox',
      amountNgn: Number(row.amount_ngn),
      status: String(row.status) as 'pending' | 'success' | 'failed',
      checkoutUrl: String(row.checkout_url),
      planTarget: String(row.plan_target) as PlanTier,
      createdAt: String(row.created_at),
      paidAt: row.paid_at ? String(row.paid_at) : null,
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
        input.currencyCode,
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
      const bizRow = this.db
        .prepare('SELECT receipt_prefix, next_receipt_seq FROM businesses WHERE id = ?')
        .get(input.businessId) as Record<string, unknown> | undefined;
      if (!bizRow) {
        throw new Error(`Business not found: ${input.businessId}`);
      }

      const prefix = String(bizRow.receipt_prefix || 'RCP').toUpperCase();
      const seq = Number(bizRow.next_receipt_seq || 1);
      const receiptNumber = `${prefix}-${String(seq).padStart(4, '0')}`;
      const id = generateId('rcp');
      const verifyToken = generateVerifyToken();
      const now = new Date().toISOString();

      this.db
        .prepare('UPDATE businesses SET next_receipt_seq = ?, updated_at = ? WHERE id = ?')
        .run(seq + 1, now, input.businessId);

      this.db
        .prepare(
          `INSERT INTO receipts (
            id, business_id, receipt_number, verify_token, created_by_phone,
            customer_name, customer_phone, items_json, subtotal, discount, delivery_fee, total,
            payment_method, currency_code, currency_symbol, raw_message,
            delivery_mode, show_watermark, image_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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

  async createPayment(
    input: Omit<PaymentRecord, 'id' | 'createdAt' | 'paidAt'>
  ): Promise<PaymentRecord> {
    const id = generateId('pay');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO payments (
          id, business_id, reference, provider, amount_ngn, status, checkout_url, plan_target, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
  ): Promise<{ payment: PaymentRecord; business: Business } | null> {
    const payment = await this.getPaymentByReference(reference);
    if (!payment) return null;
    if (payment.status !== 'success') {
      const now = new Date().toISOString();
      this.db
        .prepare("UPDATE payments SET status = 'success', paid_at = ? WHERE reference = ?")
        .run(now, reference);
    }
    const business = await this.updateBusiness(payment.businessId, {
      plan: payment.planTarget,
    });
    const updatedPayment = (await this.getPaymentByReference(reference))!;
    return { payment: updatedPayment, business };
  }

  async listPaymentsByBusiness(businessId: string): Promise<PaymentRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM payments WHERE business_id = ? ORDER BY created_at DESC')
      .all(businessId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPayment(r));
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

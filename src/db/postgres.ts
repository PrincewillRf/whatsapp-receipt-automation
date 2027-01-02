import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { config } from '../config.js';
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

const { Pool } = pg;

import { startOfMonthLagosIso } from '../utils/time.js';

const startOfCurrentMonthIso = startOfMonthLagosIso;

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function generateVerifyToken(): string {
  return crypto.randomBytes(12).toString('base64url');
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? new Date().toISOString());
}

export class PostgresRepository implements DatabaseRepository {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    const isLocal = connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
    this.pool = new Pool({
      connectionString,
      // Managed providers (Neon/Supabase) use public trusted CAs. TLS verification
      // is enforced unless explicitly disabled for a self-signed proxy.
      ssl: isLocal
        ? false
        : { rejectUnauthorized: config.dbSslRejectUnauthorized },
    });
  }

  async init(): Promise<void> {
    const schemaPath = path.resolve(process.cwd(), 'db/schema.postgres.sql');
    const sql = fs.readFileSync(schemaPath, 'utf8');
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private mapBusiness(row: Record<string, unknown>): Business {
    const rawPending = row.pending_action_json;
    let pendingAction: PendingAction = { type: 'none' };
    if (rawPending && typeof rawPending === 'object') {
      pendingAction = rawPending as PendingAction;
    } else {
      try {
        pendingAction = JSON.parse(String(rawPending || '{"type":"none"}')) as PendingAction;
      } catch {
        pendingAction = { type: 'none' };
      }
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
      templateKey: (String(row.template_key || 'modern') as TemplateKey),
      customTemplateBg: row.custom_template_bg ? String(row.custom_template_bg) : null,
      templateProfile: row.template_profile ? String(row.template_profile) : null,
      templateFieldMap: (() => {
        if (!row.template_field_map) return null;
        if (typeof row.template_field_map === 'object') return row.template_field_map as Record<string, unknown>;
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
        row.show_watermark_override == null ? null : Boolean(row.show_watermark_override),
      modeBEnabled: Boolean(row.mode_b_enabled),
      receiptCreditsBalance: Number(row.receipt_credits_balance ?? 0),
      modeBCreditsBalance: Number(row.mode_b_credits_balance ?? 0),
      modeBUsedThisMonth: Number(row.mode_b_used_this_month ?? 0),
      modeBPeriod: row.mode_b_period ? String(row.mode_b_period) : null,
      proExpiresAt: row.pro_expires_at ? asIso(row.pro_expires_at) : null,
      onboardingStep: String(row.onboarding_step) as OnboardingStep,
      pendingAction,
      createdAt: asIso(row.created_at),
      updatedAt: asIso(row.updated_at),
    };
  }

  private mapStaff(row: Record<string, unknown>): StaffMember {
    return {
      id: String(row.id),
      businessId: String(row.business_id),
      phone: String(row.phone),
      label: String(row.label),
      active: Boolean(row.active),
      createdAt: asIso(row.created_at),
    };
  }

  private mapReceipt(row: Record<string, unknown>): Receipt {
    const rawItems = row.items_json;
    let items: ReceiptItem[] = [];
    if (Array.isArray(rawItems)) {
      items = rawItems as ReceiptItem[];
    } else {
      try {
        items = JSON.parse(String(rawItems || '[]')) as ReceiptItem[];
      } catch {
        items = [];
      }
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
      showWatermark: Boolean(row.show_watermark),
      imagePath: row.image_path ? String(row.image_path) : null,
      createdAt: asIso(row.created_at),
    };
  }

  private mapPayment(row: Record<string, unknown>): PaymentRecord {
    const purchaseType = String(row.purchase_type || 'pro_subscription') as PurchaseType;
    const credits = Number(row.receipt_credits ?? 0);
    const modeBCredits = Number(row.mode_b_credits ?? 0);
    const rawMeta = row.metadata_json;
    const parsedMeta: Partial<PaymentMetadata> =
      rawMeta && typeof rawMeta === 'object'
        ? (rawMeta as Partial<PaymentMetadata>)
        : (() => {
            try {
              return JSON.parse(String(rawMeta || '{}')) as Partial<PaymentMetadata>;
            } catch {
              return {};
            }
          })();

    const metadata: PaymentMetadata = {
      businessId: parsedMeta.businessId ?? String(row.business_id),
      ownerPhone: parsedMeta.ownerPhone,
      purchaseType: (parsedMeta.purchaseType as PurchaseType) ?? purchaseType,
      credits: parsedMeta.credits ?? credits,
      modeBCredits: parsedMeta.modeBCredits ?? modeBCredits,
      planTarget: parsedMeta.planTarget,
    };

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
      createdAt: asIso(row.created_at),
      paidAt: row.paid_at ? asIso(row.paid_at) : null,
    };
  }

  private mapChannel(row: Record<string, unknown>): WhatsAppChannel {
    return {
      id: String(row.id),
      label: String(row.label),
      phoneNumberId: String(row.phone_number_id),
      displayPhoneNumber: String(row.display_phone_number ?? ''),
      accessToken: String(row.access_token ?? ''),
      isActive: Boolean(row.is_active),
      isDefault: Boolean(row.is_default),
      createdAt: asIso(row.created_at),
    };
  }

  private mapSetting(row: Record<string, unknown>): AppSetting {
    return {
      key: String(row.key),
      value: String(row.value),
      description: String(row.description ?? ''),
      updatedAt: asIso(row.updated_at),
    };
  }

  async getBusinessById(id: string): Promise<Business | null> {
    const res = await this.pool.query('SELECT * FROM businesses WHERE id = $1', [id]);
    return res.rows[0] ? this.mapBusiness(res.rows[0]) : null;
  }

  async getBusinessByOwnerPhone(phone: string): Promise<Business | null> {
    const res = await this.pool.query('SELECT * FROM businesses WHERE owner_phone = $1', [phone]);
    return res.rows[0] ? this.mapBusiness(res.rows[0]) : null;
  }

  async findBusinessByMemberPhone(
    phone: string
  ): Promise<{ business: Business; role: 'owner' | 'staff'; staff?: StaffMember } | null> {
    const owner = await this.getBusinessByOwnerPhone(phone);
    if (owner) return { business: owner, role: 'owner' };

    const res = await this.pool.query(
      'SELECT * FROM staff_members WHERE phone = $1 AND active = TRUE',
      [phone]
    );
    if (!res.rows[0]) return null;
    const staff = this.mapStaff(res.rows[0]);
    const business = await this.getBusinessById(staff.businessId);
    if (!business) return null;
    return { business, role: 'staff', staff };
  }

  async listBusinesses(): Promise<Business[]> {
    const res = await this.pool.query('SELECT * FROM businesses ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapBusiness(r));
  }

  async createBusiness(input: CreateBusinessInput): Promise<Business> {
    const id = generateId('biz');
    const res = await this.pool.query(
      `INSERT INTO businesses (
        id, owner_phone, name, display_phone, address, currency_code, currency_symbol,
        receipt_prefix, footer_note, accent_color, plan, onboarding_step
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING *`,
      [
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
      ]
    );
    return this.mapBusiness(res.rows[0]);
  }

  async updateBusiness(id: string, patch: UpdateBusinessInput): Promise<Business> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (col: string, val: unknown) => {
      values.push(val);
      sets.push(`${col} = $${values.length}`);
    };

    if (patch.name !== undefined) push('name', patch.name);
    if (patch.displayPhone !== undefined) push('display_phone', patch.displayPhone);
    if (patch.address !== undefined) push('address', patch.address);
    if (patch.logoPath !== undefined) push('logo_path', patch.logoPath);
    if (patch.logoData !== undefined) push('logo_data', patch.logoData);
    if (patch.currencyCode !== undefined) push('currency_code', patch.currencyCode.toUpperCase());
    if (patch.currencySymbol !== undefined) push('currency_symbol', patch.currencySymbol);
    if (patch.receiptPrefix !== undefined) push('receipt_prefix', patch.receiptPrefix.toUpperCase());
    if (patch.footerNote !== undefined) push('footer_note', patch.footerNote);
    if (patch.accentColor !== undefined) push('accent_color', patch.accentColor);
    if (patch.templateKey !== undefined) push('template_key', patch.templateKey);
    if (patch.customTemplateBg !== undefined) push('custom_template_bg', patch.customTemplateBg);
    if (patch.templateProfile !== undefined) push('template_profile', patch.templateProfile);
    if (patch.templateFieldMap !== undefined) {
      push('template_field_map', patch.templateFieldMap === null ? null : JSON.stringify(patch.templateFieldMap));
    }
    if (patch.signatureImage !== undefined) push('signature_image', patch.signatureImage);
    if (patch.signatureText !== undefined) push('signature_text', patch.signatureText);
    if (patch.bankName !== undefined) push('bank_name', patch.bankName);
    if (patch.accountNumber !== undefined) push('account_number', patch.accountNumber);
    if (patch.accountName !== undefined) push('account_name', patch.accountName);
    if (patch.plan !== undefined) push('plan', patch.plan);
    if (patch.customMonthlyLimit !== undefined) push('custom_monthly_limit', patch.customMonthlyLimit);
    if (patch.showWatermarkOverride !== undefined) push('show_watermark_override', patch.showWatermarkOverride);
    if (patch.modeBEnabled !== undefined) push('mode_b_enabled', patch.modeBEnabled);
    if (patch.receiptCreditsBalance !== undefined) {
      push('receipt_credits_balance', Math.max(0, Math.floor(patch.receiptCreditsBalance)));
    }
    if (patch.modeBCreditsBalance !== undefined) {
      push('mode_b_credits_balance', Math.max(0, Math.floor(patch.modeBCreditsBalance)));
    }
    if (patch.modeBUsedThisMonth !== undefined) {
      push('mode_b_used_this_month', Math.max(0, Math.floor(patch.modeBUsedThisMonth)));
    }
    if (patch.modeBPeriod !== undefined) push('mode_b_period', patch.modeBPeriod);
    if (patch.proExpiresAt !== undefined) push('pro_expires_at', patch.proExpiresAt);
    if (patch.onboardingStep !== undefined) push('onboarding_step', patch.onboardingStep);
    if (patch.pendingAction !== undefined) push('pending_action_json', JSON.stringify(patch.pendingAction));
    push('updated_at', new Date().toISOString());

    values.push(id);
    const res = await this.pool.query(
      `UPDATE businesses SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (!res.rows[0]) throw new Error(`Business not found: ${id}`);
    return this.mapBusiness(res.rows[0]);
  }

  async migrateOwnerPhone(businessId: string, newOwnerPhone: string): Promise<Business> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT * FROM businesses WHERE id = $1 FOR UPDATE', [
        businessId,
      ]);
      if (!existingRes.rows[0]) {
        throw new Error(`Business not found: ${businessId}`);
      }
      const existing = this.mapBusiness(existingRes.rows[0]);
      if (existing.ownerPhone === newOwnerPhone) {
        await client.query('COMMIT');
        return existing;
      }

      const ownerConflict = await client.query(
        'SELECT id, name FROM businesses WHERE owner_phone = $1 AND id <> $2',
        [newOwnerPhone, businessId]
      );
      if (ownerConflict.rows[0]) {
        throw new Error(
          `Phone number ${newOwnerPhone} already owns another business (${ownerConflict.rows[0].name || ownerConflict.rows[0].id}).`
        );
      }

      const staffConflict = await client.query(
        'SELECT id, business_id FROM staff_members WHERE phone = $1 AND active = TRUE',
        [newOwnerPhone]
      );
      if (staffConflict.rows[0]) {
        if (String(staffConflict.rows[0].business_id) !== businessId) {
          throw new Error(
            `Phone number ${newOwnerPhone} is already an active staff member of another business.`
          );
        }
        await client.query('UPDATE staff_members SET active = FALSE WHERE id = $1', [
          String(staffConflict.rows[0].id),
        ]);
      }

      const updated = await client.query(
        'UPDATE businesses SET owner_phone = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
        [newOwnerPhone, businessId]
      );
      await client.query('COMMIT');
      return this.mapBusiness(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listStaff(businessId: string): Promise<StaffMember[]> {
    const res = await this.pool.query(
      'SELECT * FROM staff_members WHERE business_id = $1 AND active = TRUE ORDER BY created_at ASC',
      [businessId]
    );
    return res.rows.map((r) => this.mapStaff(r));
  }

  async addStaff(businessId: string, phone: string, label = 'Staff'): Promise<StaffMember> {
    const existing = await this.pool.query('SELECT * FROM staff_members WHERE phone = $1', [phone]);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (String(row.business_id) !== businessId && Boolean(row.active)) {
        throw new Error('This phone number is already linked to another business account.');
      }
      const updated = await this.pool.query(
        'UPDATE staff_members SET business_id = $1, label = $2, active = TRUE WHERE id = $3 RETURNING *',
        [businessId, label, String(row.id)]
      );
      return this.mapStaff(updated.rows[0]);
    }

    const id = generateId('stf');
    const created = await this.pool.query(
      'INSERT INTO staff_members (id, business_id, phone, label, active) VALUES ($1,$2,$3,$4,TRUE) RETURNING *',
      [id, businessId, phone, label]
    );
    return this.mapStaff(created.rows[0]);
  }

  async removeStaff(businessId: string, phone: string): Promise<boolean> {
    const res = await this.pool.query(
      'UPDATE staff_members SET active = FALSE WHERE business_id = $1 AND phone = $2 AND active = TRUE',
      [businessId, phone]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async createReceipt(input: CreateReceiptInput): Promise<Receipt> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const isInvoiceSeries = input.numberSeries === 'INV';
      const sequenceQuery = isInvoiceSeries
        ? `UPDATE businesses
           SET last_invoice_seq = last_invoice_seq + 1,
               updated_at = NOW()
           WHERE id = $1
           RETURNING invoice_prefix AS prefix, last_invoice_seq AS seq`
        : `UPDATE businesses
           SET last_receipt_seq = last_receipt_seq + 1,
               next_receipt_seq = last_receipt_seq + 2,
               updated_at = NOW()
           WHERE id = $1
           RETURNING receipt_prefix AS prefix, last_receipt_seq AS seq`;
      const bizRes = await client.query(sequenceQuery, [input.businessId]);
      if (!bizRes.rows[0]) throw new Error(`Business not found: ${input.businessId}`);

      const fallbackPrefix = isInvoiceSeries ? 'INV' : 'RCP';
      const prefix = String(bizRes.rows[0].prefix || fallbackPrefix).toUpperCase();
      const seq = Number(bizRes.rows[0].seq || 1);
      const receiptNumber = `${prefix}-${String(seq).padStart(4, '0')}`;
      const id = generateId('rcp');
      const verifyToken = generateVerifyToken();

      const ins = await client.query(
        `INSERT INTO receipts (
          id, business_id, receipt_number, verify_token, created_by_phone,
          customer_name, customer_phone, items_json, subtotal, discount, delivery_fee, total,
          amount_paid, balance_due, payment_status,
          payment_method, currency_code, currency_symbol, raw_message,
          delivery_mode, show_watermark, image_path
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
        RETURNING *`,
        [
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
          input.showWatermark,
          input.imagePath ?? null,
        ]
      );
      await client.query('COMMIT');
      return this.mapReceipt(ins.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateReceiptImagePath(receiptId: string, imagePath: string): Promise<void> {
    await this.pool.query('UPDATE receipts SET image_path = $1 WHERE id = $2', [imagePath, receiptId]);
  }

  async updateReceiptPayment(
    receiptId: string,
    patch: UpdateReceiptPaymentInput,
    businessId?: string
  ): Promise<Receipt | null> {
    const sets = ['amount_paid = $1', 'balance_due = $2', 'payment_status = $3'];
    const params: unknown[] = [patch.amountPaid, patch.balanceDue, patch.paymentStatus];
    if (patch.paymentMethod !== undefined) {
      params.push(patch.paymentMethod);
      sets.push(`payment_method = $${params.length}`);
    }
    params.push(receiptId);
    let whereClause = `WHERE id = $${params.length}`;
    if (businessId) {
      params.push(businessId);
      whereClause += ` AND business_id = $${params.length}`;
    }
    const res = await this.pool.query(
      `UPDATE receipts SET ${sets.join(', ')} ${whereClause} RETURNING *`,
      params
    );
    return res.rows[0] ? this.mapReceipt(res.rows[0]) : null;
  }

  async getReceiptById(id: string): Promise<Receipt | null> {
    const res = await this.pool.query('SELECT * FROM receipts WHERE id = $1', [id]);
    return res.rows[0] ? this.mapReceipt(res.rows[0]) : null;
  }

  async getReceiptByVerifyToken(
    token: string
  ): Promise<{ receipt: Receipt; business: Business } | null> {
    const res = await this.pool.query('SELECT * FROM receipts WHERE verify_token = $1', [token]);
    if (!res.rows[0]) return null;
    const receipt = this.mapReceipt(res.rows[0]);
    const business = await this.getBusinessById(receipt.businessId);
    if (!business) return null;
    return { receipt, business };
  }

  async findReceiptByCode(
    receiptCode: string
  ): Promise<{ receipt: Receipt; business: Business } | null> {
    const normalized = receiptCode.trim().toUpperCase();
    const res = await this.pool.query(
      'SELECT * FROM receipts WHERE UPPER(receipt_number) = $1 ORDER BY created_at DESC LIMIT 1',
      [normalized]
    );
    if (!res.rows[0]) return null;
    const receipt = this.mapReceipt(res.rows[0]);
    const business = await this.getBusinessById(receipt.businessId);
    if (!business) return null;
    return { receipt, business };
  }

  async findReceiptByNumber(businessId: string, receiptNumber: string): Promise<Receipt | null> {
    const normalized = receiptNumber.trim().toUpperCase();
    let res = await this.pool.query(
      'SELECT * FROM receipts WHERE business_id = $1 AND UPPER(receipt_number) = $2',
      [businessId, normalized]
    );
    if (!res.rows[0] && /^\d+$/.test(normalized)) {
      const biz = await this.getBusinessById(businessId);
      const prefix = biz?.receiptPrefix || 'RCP';
      res = await this.pool.query(
        'SELECT * FROM receipts WHERE business_id = $1 AND UPPER(receipt_number) = $2',
        [businessId, `${prefix}-${normalized.padStart(4, '0')}`]
      );
    }
    return res.rows[0] ? this.mapReceipt(res.rows[0]) : null;
  }

  async listReceiptsByBusiness(businessId: string, limit = 50): Promise<Receipt[]> {
    const res = await this.pool.query(
      'SELECT * FROM receipts WHERE business_id = $1 ORDER BY created_at DESC LIMIT $2',
      [businessId, limit]
    );
    return res.rows.map((r) => this.mapReceipt(r));
  }

  async listAllReceipts(limit = 50): Promise<Array<Receipt & { businessName: string }>> {
    const res = await this.pool.query(
      `SELECT r.*, b.name AS business_name
       FROM receipts r
       JOIN businesses b ON b.id = r.business_id
       ORDER BY r.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return res.rows.map((r) => ({
      ...this.mapReceipt(r),
      businessName: String(r.business_name || 'Unnamed Business'),
    }));
  }

  async countReceiptsSince(businessId: string, isoSince: string): Promise<number> {
    const res = await this.pool.query(
      'SELECT COUNT(*)::int AS cnt FROM receipts WHERE business_id = $1 AND created_at >= $2',
      [businessId, isoSince]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async getSalesSummary(businessId: string, isoSince: string): Promise<SalesSummary> {
    const biz = await this.getBusinessById(businessId);
    const res = await this.pool.query(
      'SELECT * FROM receipts WHERE business_id = $1 AND created_at >= $2 ORDER BY created_at DESC',
      [businessId, isoSince]
    );
    const receipts = res.rows.map((r) => this.mapReceipt(r));
    const itemMap = new Map<string, { name: string; quantity: number; revenue: number }>();
    const methodMap = new Map<string, { method: string; count: number; total: number }>();
    let totalAmount = 0;

    for (const r of receipts) {
      totalAmount += r.total;
      const methodKey = r.paymentMethod || 'Transfer';
      const m = methodMap.get(methodKey) ?? { method: methodKey, count: 0, total: 0 };
      m.count += 1;
      m.total += r.total;
      methodMap.set(methodKey, m);

      for (const item of r.items) {
        const key = item.name.trim().toLowerCase();
        const existing = itemMap.get(key) ?? { name: item.name, quantity: 0, revenue: 0 };
        existing.quantity += item.quantity;
        existing.revenue += item.lineTotal;
        itemMap.set(key, existing);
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
    const res = await this.pool.query(
      `INSERT INTO processed_webhooks (event_id, source, created_at, status)
       VALUES ($1, $2, $3, 'processing')
       ON CONFLICT (event_id) DO NOTHING`,
      [id, source, new Date().toISOString()]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markWebhookEventOutcome(
    eventId: string,
    source: 'whatsapp' | 'paystack',
    status: 'processing' | 'done' | 'failed' | 'ignored',
    error?: string
  ): Promise<void> {
    const id = eventId.trim();
    if (!id) return;
    await this.pool.query(
      `UPDATE processed_webhooks SET status = $1, error = $2 WHERE event_id = $3 AND source = $4`,
      [status, error ? error.slice(0, 500) : null, id, source]
    );
  }

  async createPayment(
    input: Omit<PaymentRecord, 'id' | 'createdAt' | 'paidAt'>
  ): Promise<PaymentRecord> {
    const id = generateId('pay');
    const res = await this.pool.query(
      `INSERT INTO payments (
        id, business_id, reference, provider, amount_ngn, status, checkout_url, plan_target,
        purchase_type, receipt_credits, mode_b_credits, metadata_json
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) RETURNING *`,
      [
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
      ]
    );
    return this.mapPayment(res.rows[0]);
  }

  async getPaymentByReference(reference: string): Promise<PaymentRecord | null> {
    const res = await this.pool.query('SELECT * FROM payments WHERE reference = $1', [reference]);
    return res.rows[0] ? this.mapPayment(res.rows[0]) : null;
  }

  async markPaymentSuccess(
    reference: string
  ): Promise<{ payment: PaymentRecord; business: Business; applied: boolean } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const payRes = await client.query('SELECT * FROM payments WHERE reference = $1 FOR UPDATE', [
        reference,
      ]);
      if (!payRes.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }

      const payment = this.mapPayment(payRes.rows[0]);
      if (payment.status === 'success') {
        const bizRes = await client.query('SELECT * FROM businesses WHERE id = $1', [
          payment.businessId,
        ]);
        await client.query('COMMIT');
        if (!bizRes.rows[0]) return null;
        return { payment, business: this.mapBusiness(bizRes.rows[0]), applied: false };
      }

      const updatedPayRes = await client.query(
        "UPDATE payments SET status = 'success', paid_at = NOW() WHERE reference = $1 RETURNING *",
        [reference]
      );

      const bizRes = await client.query('SELECT * FROM businesses WHERE id = $1 FOR UPDATE', [
        payment.businessId,
      ]);
      if (!bizRes.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const biz = this.mapBusiness(bizRes.rows[0]);

      const isProPurchase = payment.purchaseType === 'pro_subscription';
      const nextPlan = isProPurchase ? payment.planTarget || 'pro' : biz.plan;
      const nextReceiptCredits = biz.receiptCreditsBalance + Math.max(0, payment.credits);
      const nextModeBCredits = biz.modeBCreditsBalance + Math.max(0, payment.modeBCredits);

      // Extend from the current expiry if still active, otherwise from now (30-day pass).
      let nextProExpiry: string | null = null;
      if (isProPurchase) {
        const currentExpiryMs = biz.proExpiresAt ? Date.parse(biz.proExpiresAt) : NaN;
        const baseMs = Number.isFinite(currentExpiryMs) && currentExpiryMs > Date.now()
          ? currentExpiryMs
          : Date.now();
        nextProExpiry = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();
      }

      const updatedBizRes = await client.query(
        `UPDATE businesses
         SET plan = $1,
             receipt_credits_balance = $2,
             mode_b_credits_balance = $3,
             pro_expires_at = COALESCE($4, pro_expires_at),
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [nextPlan, nextReceiptCredits, nextModeBCredits, nextProExpiry, biz.id]
      );

      await client.query('COMMIT');
      return {
        payment: this.mapPayment(updatedPayRes.rows[0]),
        business: this.mapBusiness(updatedBizRes.rows[0]),
        applied: true,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listPaymentsByBusiness(businessId: string): Promise<PaymentRecord[]> {
    const res = await this.pool.query(
      'SELECT * FROM payments WHERE business_id = $1 ORDER BY created_at DESC',
      [businessId]
    );
    return res.rows.map((r) => this.mapPayment(r));
  }

  // Multi-number WhatsApp channels
  async listWhatsAppChannels(): Promise<WhatsAppChannel[]> {
    const res = await this.pool.query(
      'SELECT * FROM whatsapp_channels ORDER BY is_default DESC, is_active DESC, created_at ASC'
    );
    return res.rows.map((r) => this.mapChannel(r));
  }

  async getWhatsAppChannelById(id: string): Promise<WhatsAppChannel | null> {
    const res = await this.pool.query('SELECT * FROM whatsapp_channels WHERE id = $1', [id]);
    return res.rows[0] ? this.mapChannel(res.rows[0]) : null;
  }

  async getWhatsAppChannelByPhoneNumberId(phoneNumberId: string): Promise<WhatsAppChannel | null> {
    const res = await this.pool.query(
      'SELECT * FROM whatsapp_channels WHERE phone_number_id = $1',
      [phoneNumberId]
    );
    return res.rows[0] ? this.mapChannel(res.rows[0]) : null;
  }

  async getDefaultWhatsAppChannel(): Promise<WhatsAppChannel | null> {
    const defaultRes = await this.pool.query(
      'SELECT * FROM whatsapp_channels WHERE is_default = TRUE AND is_active = TRUE ORDER BY created_at ASC LIMIT 1'
    );
    if (defaultRes.rows[0]) return this.mapChannel(defaultRes.rows[0]);

    const anyActive = await this.pool.query(
      'SELECT * FROM whatsapp_channels WHERE is_active = TRUE ORDER BY created_at ASC LIMIT 1'
    );
    return anyActive.rows[0] ? this.mapChannel(anyActive.rows[0]) : null;
  }

  async createWhatsAppChannel(input: CreateWhatsAppChannelInput): Promise<WhatsAppChannel> {
    const id = generateId('wac');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (input.isDefault) {
        await client.query('UPDATE whatsapp_channels SET is_default = FALSE');
      }
      const res = await client.query(
        `INSERT INTO whatsapp_channels (
          id, label, phone_number_id, display_phone_number, access_token, is_active, is_default
        ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          id,
          input.label,
          input.phoneNumberId,
          input.displayPhoneNumber ?? '',
          input.accessToken,
          input.isActive !== false,
          Boolean(input.isDefault),
        ]
      );
      await client.query('COMMIT');
      return this.mapChannel(res.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateWhatsAppChannel(
    id: string,
    patch: UpdateWhatsAppChannelInput
  ): Promise<WhatsAppChannel> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT * FROM whatsapp_channels WHERE id = $1 FOR UPDATE', [
        id,
      ]);
      if (!existing.rows[0]) {
        throw new Error(`WhatsApp channel not found: ${id}`);
      }
      if (patch.isDefault === true) {
        await client.query('UPDATE whatsapp_channels SET is_default = FALSE');
      }

      const sets: string[] = [];
      const values: unknown[] = [];
      const push = (col: string, val: unknown) => {
        values.push(val);
        sets.push(`${col} = $${values.length}`);
      };
      if (patch.label !== undefined) push('label', patch.label);
      if (patch.displayPhoneNumber !== undefined) push('display_phone_number', patch.displayPhoneNumber);
      if (patch.accessToken !== undefined) push('access_token', patch.accessToken);
      if (patch.isActive !== undefined) push('is_active', patch.isActive);
      if (patch.isDefault !== undefined) push('is_default', patch.isDefault);

      if (sets.length === 0) {
        await client.query('COMMIT');
        return this.mapChannel(existing.rows[0]);
      }

      values.push(id);
      const res = await client.query(
        `UPDATE whatsapp_channels SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values
      );
      if (!res.rows[0]) throw new Error(`WhatsApp channel not found: ${id}`);
      await client.query('COMMIT');
      return this.mapChannel(res.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async setDefaultWhatsAppChannel(id: string): Promise<WhatsAppChannel> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT id FROM whatsapp_channels WHERE id = $1', [id]);
      if (!existing.rows[0]) {
        throw new Error(`WhatsApp channel not found: ${id}`);
      }
      await client.query('UPDATE whatsapp_channels SET is_default = FALSE');
      const res = await client.query(
        'UPDATE whatsapp_channels SET is_default = TRUE, is_active = TRUE WHERE id = $1 RETURNING *',
        [id]
      );
      await client.query('COMMIT');
      return this.mapChannel(res.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // Dynamic runtime app settings
  async listAppSettings(): Promise<AppSetting[]> {
    const res = await this.pool.query('SELECT * FROM app_settings ORDER BY key ASC');
    return res.rows.map((r) => this.mapSetting(r));
  }

  async getAppSetting(key: string): Promise<AppSetting | null> {
    const res = await this.pool.query('SELECT * FROM app_settings WHERE key = $1', [key]);
    return res.rows[0] ? this.mapSetting(res.rows[0]) : null;
  }

  async upsertAppSetting(key: string, value: string, description = ''): Promise<AppSetting> {
    const res = await this.pool.query(
      `INSERT INTO app_settings (key, value, description, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         description = CASE WHEN EXCLUDED.description <> '' THEN EXCLUDED.description ELSE app_settings.description END,
         updated_at = NOW()
       RETURNING *`,
      [key, value, description]
    );
    return this.mapSetting(res.rows[0]);
  }

  async logChatMessage(input: Omit<ChatMessageLog, 'id' | 'createdAt'>): Promise<ChatMessageLog> {
    const id = generateId('msg');
    const res = await this.pool.query(
      `INSERT INTO chat_logs (
        id, business_id, sender_phone, direction, message_type, body, media_url, receipt_number
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        id,
        input.businessId,
        input.senderPhone,
        input.direction,
        input.messageType,
        input.body,
        input.mediaUrl,
        input.receiptNumber,
      ]
    );
    return { ...input, id, createdAt: asIso(res.rows[0].created_at) };
  }

  async listChatMessages(senderPhone: string, limit = 100): Promise<ChatMessageLog[]> {
    const res = await this.pool.query(
      'SELECT * FROM chat_logs WHERE sender_phone = $1 ORDER BY created_at ASC LIMIT $2',
      [senderPhone, limit]
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      businessId: r.business_id ? String(r.business_id) : null,
      senderPhone: String(r.sender_phone),
      direction: String(r.direction) as 'in' | 'out',
      messageType: String(r.message_type) as 'text' | 'image',
      body: String(r.body),
      mediaUrl: r.media_url ? String(r.media_url) : null,
      receiptNumber: r.receipt_number ? String(r.receipt_number) : null,
      createdAt: asIso(r.created_at),
    }));
  }

  async clearChatMessages(senderPhone: string): Promise<void> {
    await this.pool.query('DELETE FROM chat_logs WHERE sender_phone = $1', [senderPhone]);
  }

  async getPlatformStats() {
    const monthSince = startOfCurrentMonthIso();
    const [bizRes, rcpRes, monthRes, payRes] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE plan IN ('pro','enterprise'))::int AS pro
         FROM businesses`
      ),
      this.pool.query('SELECT COUNT(*)::int AS total FROM receipts'),
      this.pool.query('SELECT COUNT(*)::int AS total FROM receipts WHERE created_at >= $1', [monthSince]),
      this.pool.query(
        "SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount_ngn), 0)::float AS total FROM payments WHERE status = 'success'"
      ),
    ]);
    const totalBusinesses = Number(bizRes.rows[0]?.total ?? 0);
    const proBusinesses = Number(bizRes.rows[0]?.pro ?? 0);
    return {
      totalBusinesses,
      proBusinesses,
      freeBusinesses: Math.max(0, totalBusinesses - proBusinesses),
      totalReceipts: Number(rcpRes.rows[0]?.total ?? 0),
      receiptsThisMonth: Number(monthRes.rows[0]?.total ?? 0),
      paidPayments: Number(payRes.rows[0]?.cnt ?? 0),
      totalRevenueNgn: Number(payRes.rows[0]?.total ?? 0),
    };
  }
}

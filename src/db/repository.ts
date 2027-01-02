import type {
  AppSetting,
  Business,
  ChatMessageLog,
  OnboardingStep,
  PaymentRecord,
  PendingAction,
  PlanTier,
  Receipt,
  StaffMember,
  TemplateKey,
  WhatsAppChannel,
} from '../types.js';

export interface CreateBusinessInput {
  ownerPhone: string;
  name?: string;
  displayPhone?: string;
  address?: string;
  currencyCode: string;
  currencySymbol: string;
  receiptPrefix?: string;
  footerNote?: string;
  accentColor?: string;
  plan?: PlanTier;
  onboardingStep?: OnboardingStep;
}

export interface UpdateBusinessInput {
  name?: string;
  displayPhone?: string;
  address?: string;
  logoPath?: string | null;
  logoData?: string | null;
  currencyCode?: string;
  currencySymbol?: string;
  receiptPrefix?: string;
  footerNote?: string;
  accentColor?: string;
  templateKey?: TemplateKey;
  customTemplateBg?: string | null;
  templateProfile?: string | null;
  templateFieldMap?: Record<string, unknown> | null;
  signatureImage?: string | null;
  signatureText?: string | null;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
  plan?: PlanTier;
  customMonthlyLimit?: number | null;
  showWatermarkOverride?: boolean | null;
  modeBEnabled?: boolean;
  receiptCreditsBalance?: number;
  modeBCreditsBalance?: number;
  modeBUsedThisMonth?: number;
  modeBPeriod?: string | null;
  proExpiresAt?: string | null;
  onboardingStep?: OnboardingStep;
  pendingAction?: PendingAction;
}

export interface CreateWhatsAppChannelInput {
  label: string;
  phoneNumberId: string;
  displayPhoneNumber?: string;
  accessToken: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export interface UpdateWhatsAppChannelInput {
  label?: string;
  displayPhoneNumber?: string;
  accessToken?: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export interface CreateReceiptInput {
  businessId: string;
  createdByPhone: string;
  customerName: string;
  customerPhone: string | null;
  items: Receipt['items'];
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  amountPaid: number;
  balanceDue: number;
  paymentStatus: Receipt['paymentStatus'];
  paymentMethod: string;
  currencyCode: string;
  currencySymbol: string;
  rawMessage: string;
  deliveryMode: 'mode_a' | 'mode_b';
  showWatermark: boolean;
  imagePath?: string | null;
  /**
   * Numbering series: direct sales use the receipt sequence (`RCP-####`),
   * while INVOICE documents use the separate invoice sequence (`INV-####`).
   * Defaults to `RCP`.
   */
  numberSeries?: 'RCP' | 'INV';
}

export interface UpdateReceiptPaymentInput {
  amountPaid: number;
  balanceDue: number;
  paymentStatus: Receipt['paymentStatus'];
  paymentMethod?: string;
}

export interface SalesSummary {
  count: number;
  totalAmount: number;
  currencyCode: string;
  currencySymbol: string;
  topItems: Array<{ name: string; quantity: number; revenue: number }>;
  byPaymentMethod: Array<{ method: string; count: number; total: number }>;
}

export interface DatabaseRepository {
  init(): Promise<void>;
  close(): Promise<void>;

  // Businesses
  getBusinessById(id: string): Promise<Business | null>;
  getBusinessByOwnerPhone(phone: string): Promise<Business | null>;
  /** Resolves either business owner OR active staff member phone to the owning business. */
  findBusinessByMemberPhone(phone: string): Promise<{ business: Business; role: 'owner' | 'staff'; staff?: StaffMember } | null>;
  listBusinesses(): Promise<Business[]>;
  createBusiness(input: CreateBusinessInput): Promise<Business>;
  updateBusiness(id: string, patch: UpdateBusinessInput): Promise<Business>;
  /** Transfers a business profile, credits, staff, and receipt history to a new owner phone number. */
  migrateOwnerPhone(businessId: string, newOwnerPhone: string): Promise<Business>;

  // Staff
  listStaff(businessId: string): Promise<StaffMember[]>;
  addStaff(businessId: string, phone: string, label?: string): Promise<StaffMember>;
  removeStaff(businessId: string, phone: string): Promise<boolean>;

  // Receipts
  /** Atomically increments last_receipt_seq on the business and inserts the receipt. */
  createReceipt(input: CreateReceiptInput): Promise<Receipt>;
  updateReceiptImagePath(receiptId: string, imagePath: string): Promise<void>;
  updateReceiptPayment(
    receiptId: string,
    patch: UpdateReceiptPaymentInput,
    businessId?: string
  ): Promise<Receipt | null>;
  getReceiptById(id: string): Promise<Receipt | null>;
  getReceiptByVerifyToken(token: string): Promise<{ receipt: Receipt; business: Business } | null>;
  findReceiptByCode(receiptCode: string): Promise<{ receipt: Receipt; business: Business } | null>;
  findReceiptByNumber(businessId: string, receiptNumber: string): Promise<Receipt | null>;
  listReceiptsByBusiness(businessId: string, limit?: number): Promise<Receipt[]>;
  listAllReceipts(limit?: number): Promise<Array<Receipt & { businessName: string }>>;
  countReceiptsSince(businessId: string, isoSince: string): Promise<number>;
  getSalesSummary(businessId: string, isoSince: string): Promise<SalesSummary>;

  // Webhook idempotency
  /** Atomically records a webhook event ID. Returns true on first sight, false if duplicate. */
  claimWebhookEvent(eventId: string, source: 'whatsapp' | 'paystack'): Promise<boolean>;
  /** Records the processing outcome of a claimed webhook event (diagnostics; never throws to callers). */
  markWebhookEventOutcome(
    eventId: string,
    source: 'whatsapp' | 'paystack',
    status: 'processing' | 'done' | 'failed' | 'ignored',
    error?: string
  ): Promise<void>;

  // Billing / payments
  createPayment(input: Omit<PaymentRecord, 'id' | 'createdAt' | 'paidAt'>): Promise<PaymentRecord>;
  getPaymentByReference(reference: string): Promise<PaymentRecord | null>;
  /** Idempotently marks a payment successful and applies either Pro plan upgrade or PAYG credits. */
  markPaymentSuccess(reference: string): Promise<{ payment: PaymentRecord; business: Business; applied: boolean } | null>;
  listPaymentsByBusiness(businessId: string): Promise<PaymentRecord[]>;

  // Multi-number WhatsApp channels
  listWhatsAppChannels(): Promise<WhatsAppChannel[]>;
  getWhatsAppChannelById(id: string): Promise<WhatsAppChannel | null>;
  getWhatsAppChannelByPhoneNumberId(phoneNumberId: string): Promise<WhatsAppChannel | null>;
  getDefaultWhatsAppChannel(): Promise<WhatsAppChannel | null>;
  createWhatsAppChannel(input: CreateWhatsAppChannelInput): Promise<WhatsAppChannel>;
  updateWhatsAppChannel(id: string, patch: UpdateWhatsAppChannelInput): Promise<WhatsAppChannel>;
  setDefaultWhatsAppChannel(id: string): Promise<WhatsAppChannel>;

  // Dynamic runtime app settings
  listAppSettings(): Promise<AppSetting[]>;
  getAppSetting(key: string): Promise<AppSetting | null>;
  upsertAppSetting(key: string, value: string, description?: string): Promise<AppSetting>;

  // Chat logs (for simulator & audit trail)
  logChatMessage(input: Omit<ChatMessageLog, 'id' | 'createdAt'>): Promise<ChatMessageLog>;
  listChatMessages(senderPhone: string, limit?: number): Promise<ChatMessageLog[]>;
  clearChatMessages(senderPhone: string): Promise<void>;

  // Admin stats
  getPlatformStats(): Promise<{
    totalBusinesses: number;
    proBusinesses: number;
    freeBusinesses: number;
    totalReceipts: number;
    receiptsThisMonth: number;
    paidPayments: number;
    totalRevenueNgn: number;
  }>;
}

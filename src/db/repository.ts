import type {
  Business,
  ChatMessageLog,
  OnboardingStep,
  PaymentRecord,
  PendingAction,
  PlanTier,
  Receipt,
  StaffMember,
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
  currencyCode?: string;
  currencySymbol?: string;
  receiptPrefix?: string;
  footerNote?: string;
  accentColor?: string;
  plan?: PlanTier;
  customMonthlyLimit?: number | null;
  showWatermarkOverride?: boolean | null;
  modeBEnabled?: boolean;
  onboardingStep?: OnboardingStep;
  pendingAction?: PendingAction;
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
  paymentMethod: string;
  currencyCode: string;
  currencySymbol: string;
  rawMessage: string;
  deliveryMode: 'mode_a' | 'mode_b';
  showWatermark: boolean;
  imagePath?: string | null;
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

  // Staff
  listStaff(businessId: string): Promise<StaffMember[]>;
  addStaff(businessId: string, phone: string, label?: string): Promise<StaffMember>;
  removeStaff(businessId: string, phone: string): Promise<boolean>;

  // Receipts
  /** Atomically increments next_receipt_seq on the business and inserts the receipt. */
  createReceipt(input: CreateReceiptInput): Promise<Receipt>;
  updateReceiptImagePath(receiptId: string, imagePath: string): Promise<void>;
  getReceiptById(id: string): Promise<Receipt | null>;
  getReceiptByVerifyToken(token: string): Promise<{ receipt: Receipt; business: Business } | null>;
  findReceiptByNumber(businessId: string, receiptNumber: string): Promise<Receipt | null>;
  listReceiptsByBusiness(businessId: string, limit?: number): Promise<Receipt[]>;
  listAllReceipts(limit?: number): Promise<Array<Receipt & { businessName: string }>>;
  countReceiptsSince(businessId: string, isoSince: string): Promise<number>;
  getSalesSummary(businessId: string, isoSince: string): Promise<SalesSummary>;

  // Billing / payments
  createPayment(input: Omit<PaymentRecord, 'id' | 'createdAt' | 'paidAt'>): Promise<PaymentRecord>;
  getPaymentByReference(reference: string): Promise<PaymentRecord | null>;
  markPaymentSuccess(reference: string): Promise<{ payment: PaymentRecord; business: Business } | null>;
  listPaymentsByBusiness(businessId: string): Promise<PaymentRecord[]>;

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

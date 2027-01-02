export type PlanTier = 'free' | 'pro' | 'enterprise';

export type PurchaseType =
  | 'pro_subscription'
  | 'payg_starter'
  | 'payg_growth'
  | 'payg_mode_b_addon';

export type OnboardingStep =
  | 'name'
  | 'contact'
  | 'logo'
  | 'currency'
  | 'footer'
  | 'bank'
  | 'signature'
  | 'completed';

export type TemplateKey =
  | 'modern'
  | 'banner'
  | 'booklet'
  | 'thermal'
  | 'custom_bg'
  | 'mapped_form';

export type PendingAction =
  | { type: 'none' }
  | { type: 'update_logo' }
  | { type: 'update_name' }
  | { type: 'update_address' }
  | { type: 'update_currency' }
  | { type: 'update_footer' }
  | { type: 'update_color' }
  | { type: 'update_template' }
  | { type: 'upload_template' }
  | { type: 'update_signature' }
  | { type: 'confirm_sale'; draft: ParsedSale };

export interface Business {
  id: string;
  ownerPhone: string;
  name: string;
  displayPhone: string;
  address: string;
  logoPath: string | null;
  /** Compressed logo stored as a data URI in the DB (survives ephemeral disks). */
  logoData: string | null;
  currencyCode: string;
  currencySymbol: string;
  receiptPrefix: string;
  nextReceiptSeq: number;
  lastReceiptSeq?: number;
  footerNote: string;
  accentColor: string;
  templateKey: TemplateKey;
  customTemplateBg: string | null;
  /** Built-in coordinate-map profile id when templateKey === 'mapped_form'. */
  templateProfile: string | null;
  /** AI/generated normalized field map for a non-built-in form (JSON). */
  templateFieldMap: Record<string, unknown> | null;
  signatureImage: string | null;
  signatureText: string | null;
  bankName: string;
  accountNumber: string;
  accountName: string;
  plan: PlanTier;
  /** Null means use plan default (free -> config.freeMonthlyLimit, pro/enterprise -> unlimited). */
  customMonthlyLimit: number | null;
  /** Null means use plan default (free -> true, pro/enterprise -> false). */
  showWatermarkOverride: boolean | null;
  /** Pro Mode B: direct send to customer WhatsApp using Utility template. */
  modeBEnabled: boolean;
  /** PAYG receipt credits usable beyond the free monthly limit (watermark-free). */
  receiptCreditsBalance: number;
  /** PAYG Mode B direct-send credits usable after Pro monthly Mode B cap is exhausted. */
  modeBCreditsBalance: number;
  /** Number of Mode B direct sends consumed against the current month's Pro cap. */
  modeBUsedThisMonth: number;
  /** WAT month key (`YYYY-MM`) that `modeBUsedThisMonth` belongs to; drives lazy reset. */
  modeBPeriod: string | null;
  /** ISO timestamp when a Pro/Enterprise subscription expires; null = legacy/lifetime. */
  proExpiresAt: string | null;
  onboardingStep: OnboardingStep;
  pendingAction: PendingAction;
  createdAt: string;
  updatedAt: string;
}

export interface WhatsAppChannel {
  id: string;
  label: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  accessToken: string;
  isActive: boolean;
  isDefault: boolean;
  createdAt: string;
}

export interface AppSetting {
  key: string;
  value: string;
  description: string;
  updatedAt: string;
}

export interface PricingConfig {
  proMonthlyPriceNgn: number;
  proModeBMonthlyCap: number;
  paygStarterPriceNgn: number;
  paygStarterCredits: number;
  paygStarterModeB: number;
  paygGrowthPriceNgn: number;
  paygGrowthCredits: number;
  paygGrowthModeB: number;
  paygModeBAddonPriceNgn: number;
  paygModeBAddonCredits: number;
  paygCustomTemplateCreditCost: number;
}

export interface BillingCatalogItem {
  purchaseType: PurchaseType;
  command: string;
  label: string;
  amountNgn: number;
  credits: number;
  modeBCredits: number;
  planTarget: PlanTier | null;
}

export interface StaffMember {
  id: string;
  businessId: string;
  phone: string;
  label: string;
  active: boolean;
  createdAt: string;
}

export interface ReceiptItem {
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export type PaymentStatus = 'PAID' | 'PART_PAID' | 'UNPAID';

export interface Receipt {
  id: string;
  businessId: string;
  receiptNumber: string;
  verifyToken: string;
  createdByPhone: string;
  customerName: string;
  customerPhone: string | null;
  items: ReceiptItem[];
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  amountPaid: number;
  balanceDue: number;
  paymentStatus: PaymentStatus;
  paymentMethod: string;
  currencyCode: string;
  currencySymbol: string;
  rawMessage: string;
  deliveryMode: 'mode_a' | 'mode_b';
  showWatermark: boolean;
  imagePath: string | null;
  createdAt: string;
}

export interface PaymentMetadata {
  businessId: string;
  ownerPhone?: string;
  purchaseType: PurchaseType;
  credits: number;
  modeBCredits: number;
  planTarget?: PlanTier;
}

export interface PaymentRecord {
  id: string;
  businessId: string;
  reference: string;
  provider: 'paystack' | 'sandbox';
  amountNgn: number;
  status: 'pending' | 'success' | 'failed';
  checkoutUrl: string;
  planTarget: PlanTier;
  purchaseType: PurchaseType;
  credits: number;
  modeBCredits: number;
  metadata: PaymentMetadata;
  createdAt: string;
  paidAt: string | null;
}

export interface ParsedSale {
  customerName: string;
  customerPhone: string | null;
  items: ReceiptItem[];
  discount: number;
  deliveryFee: number;
  paymentMethod: string;
  /** Explicit deposit / part-payment / paid amount parsed from message, if any. */
  amountPaid: number | null;
  /** Explicit remaining balance parsed from message, if any. */
  balanceDue: number | null;
  /** True when message indicates unpaid/credit sale with no payment received yet. */
  isUnpaidHint?: boolean;
  confidence: 'high' | 'medium' | 'low';
  missingFields: string[];
  notes?: string;
}

export interface IncomingBotMessage {
  /** Sender phone in digits/international format when Meta shares it; '' when only a BSUID is available (username mode). */
  senderPhone: string;
  /** Meta business-scoped user ID (BSUID / user_id) when the sender's phone number is not shared. */
  senderUserId?: string;
  text?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  profileName?: string;
  channel: 'whatsapp' | 'simulator';
  /** Meta phone_number_id that received this message (used for multi-number reply routing). */
  whatsappPhoneNumberId?: string;
}

export interface OutgoingBotReply {
  to: string;
  /** BSUID addressing for users who only expose a user_id (no phone). When set, sends use `recipient` instead of `to`. */
  recipientUserId?: string;
  type: 'text' | 'image';
  text?: string;
  caption?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  receipt?: {
    id: string;
    receiptNumber: string;
    verifyToken: string;
    verifyUrl: string;
    imageUrl: string;
    total: number;
    amountPaid?: number;
    balanceDue?: number;
    paymentStatus?: PaymentStatus;
    currencySymbol: string;
    currencyCode: string;
    showWatermark: boolean;
    deliveryMode: 'mode_a' | 'mode_b';
  };
  /** When Mode B sends directly to customer, record the secondary message too. */
  customerDelivery?: {
    to: string;
    status: 'sent' | 'queued_no_meta_creds' | 'skipped' | 'fallback_mode_a';
    detail: string;
  };
}

export interface ChatMessageLog {
  id: string;
  businessId: string | null;
  senderPhone: string;
  direction: 'in' | 'out';
  messageType: 'text' | 'image';
  body: string;
  mediaUrl: string | null;
  receiptNumber: string | null;
  createdAt: string;
}

export interface BusinessQuota {
  plan: PlanTier;
  monthlyUsed: number;
  monthlyLimit: number | null; // null = unlimited
  remaining: number | null;
  showWatermark: boolean;
  canGenerate: boolean;
  receiptCreditsBalance: number;
  modeBCreditsBalance: number;
  modeBUsedThisMonth: number;
  modeBMonthlyCap: number;
  modeBMonthlyRemaining: number;
  nextReceiptUsesCredit: boolean;
}

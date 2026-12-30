import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import satori from 'satori';
import { getPublicVerifyUrl, hasBankAccount } from '../commerce/index.js';
import { config } from '../config.js';
import type { Business, Receipt } from '../types.js';
import { formatMoney } from '../utils/currency.js';
import { storage } from './storage.js';

interface FontConfig {
  name: string;
  data: Buffer;
  weight: 400 | 500 | 600 | 700;
  style: 'normal';
}

let cachedFonts: FontConfig[] | null = null;

function loadFonts(): FontConfig[] {
  if (cachedFonts) return cachedFonts;

  const fonts: FontConfig[] = [];
  const load = (relPath: string, name: string, weight: 400 | 500 | 600 | 700) => {
    const full = path.resolve(process.cwd(), relPath);
    if (fs.existsSync(full)) {
      fonts.push({ name, data: fs.readFileSync(full), weight, style: 'normal' });
    }
  };

  // Inter for ultra-clean UI typography
  load('node_modules/@fontsource/inter/files/inter-latin-400-normal.woff', 'Inter', 400);
  load('node_modules/@fontsource/inter/files/inter-latin-500-normal.woff', 'Inter', 500);
  load('node_modules/@fontsource/inter/files/inter-latin-600-normal.woff', 'Inter', 600);
  load('node_modules/@fontsource/inter/files/inter-latin-700-normal.woff', 'Inter', 700);
  load('node_modules/@fontsource/inter/files/inter-latin-ext-400-normal.woff', 'Inter', 400);
  load('node_modules/@fontsource/inter/files/inter-latin-ext-700-normal.woff', 'Inter', 700);

  // Bundled currency-complete sans fonts (contain native ₦ U+20A6, ₵ U+20B5, £, €, $)
  load('assets/fonts/LiberationSans-Regular.ttf', 'CurrencySans', 400);
  load('assets/fonts/LiberationSans-Bold.ttf', 'CurrencySans', 700);
  load('assets/fonts/DejaVuSans.ttf', 'CurrencyFallback', 400);
  load('assets/fonts/DejaVuSans-Bold.ttf', 'CurrencyFallback', 700);

  // System fallback just in case
  if (fonts.length === 0) {
    const sysRegular = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    const sysBold = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
    if (fs.existsSync(sysRegular)) {
      fonts.push({ name: 'Inter', data: fs.readFileSync(sysRegular), weight: 400, style: 'normal' });
    }
    if (fs.existsSync(sysBold)) {
      fonts.push({ name: 'Inter', data: fs.readFileSync(sysBold), weight: 700, style: 'normal' });
    }
  }

  cachedFonts = fonts;
  return fonts;
}

function getInitials(name: string): string {
  const parts = (name || 'SB').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function formatReceiptDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Africa/Lagos',
  });
}

function hexToTint(hex: string, alpha = 0.1): string {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(15, 118, 110, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Helper for concise Satori virtual-DOM nodes without JSX compilation overhead
type VNode = { type: string; props: Record<string, unknown> };
const el = (
  type: string,
  style: Record<string, unknown>,
  children?: unknown
): VNode => ({
  type,
  props: {
    style,
    ...(children !== undefined ? { children } : {}),
  },
});

const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
let peakConcurrentRenders = 0;
const renderQueue: Array<() => void> = [];

export function getRenderConcurrencyStats() {
  return { max: MAX_CONCURRENT_RENDERS, active: activeRenders, queued: renderQueue.length, peak: peakConcurrentRenders };
}

async function withRenderLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise<void>((resolve) => renderQueue.push(resolve));
  }
  activeRenders += 1;
  if (activeRenders > peakConcurrentRenders) peakConcurrentRenders = activeRenders;
  try {
    return await fn();
  } finally {
    activeRenders -= 1;
    const next = renderQueue.shift();
    if (next) next();
  }
}

export async function renderReceiptPng(
  receipt: Receipt,
  business: Business
): Promise<Buffer> {
  return withRenderLimit(async () => {
    const fonts = loadFonts();
    const accent = /^#[0-9a-fA-F]{6}$/.test(business.accentColor)
      ? business.accentColor
      : '#0F766E';
    const accentSoft = hexToTint(accent, 0.1);
    const verifyUrl = getPublicVerifyUrl(receipt.receiptNumber);

  // Generate crisp inline SVG QR code data URI
  const qrDataUri = await QRCode.toDataURL(verifyUrl, {
    width: 140,
    margin: 1,
    color: { dark: '#0F172A', light: '#FFFFFF' },
    errorCorrectionLevel: 'M',
  });

  const logoDataUri = storage.readLogoAsDataUri(business.logoPath);
  const money = (amount: number) =>
    formatMoney(amount, receipt.currencySymbol, receipt.currencyCode);

  const itemRows = receipt.items.map((item, idx) =>
    el(
      'div',
      {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        padding: '14px 0',
        borderBottom:
          idx === receipt.items.length - 1 ? 'none' : '1px dashed #E2E8F0',
      },
      [
        el(
          'div',
          {
            display: 'flex',
            flexDirection: 'column',
            flexGrow: 1,
            paddingRight: '12px',
          },
          [
            el(
              'span',
              {
                fontSize: '20px',
                fontWeight: 600,
                color: '#0F172A',
                lineHeight: 1.25,
              },
              item.name
            ),
            el(
              'span',
              {
                fontSize: '15px',
                color: '#64748B',
                marginTop: '3px',
              },
              `${item.quantity} × ${money(item.unitPrice)}`
            ),
          ]
        ),
        el(
          'div',
          {
            fontSize: '20px',
            fontWeight: 700,
            color: '#0F172A',
            textAlign: 'right',
            whiteSpace: 'nowrap',
          },
          money(item.lineTotal)
        ),
      ]
    )
  );

  // Build totals rows cleanly
  const summaryLines: VNode[] = [
    el(
      'div',
      {
        display: 'flex',
        flexDirection: 'row',
        justifyContent: 'space-between',
        marginBottom: '10px',
      },
      [
        el('span', { fontSize: '18px', color: '#475569' }, 'Subtotal'),
        el(
          'span',
          { fontSize: '18px', fontWeight: 600, color: '#0F172A' },
          money(receipt.subtotal)
        ),
      ]
    ),
  ];

  if (receipt.deliveryFee > 0) {
    summaryLines.push(
      el(
        'div',
        {
          display: 'flex',
          flexDirection: 'row',
          justifyContent: 'space-between',
          marginBottom: '10px',
        },
        [
          el('span', { fontSize: '18px', color: '#475569' }, 'Delivery / Shipping'),
          el(
            'span',
            { fontSize: '18px', fontWeight: 600, color: '#0F172A' },
            money(receipt.deliveryFee)
          ),
        ]
      )
    );
  }

  if (receipt.discount > 0) {
    summaryLines.push(
      el(
        'div',
        {
          display: 'flex',
          flexDirection: 'row',
          justifyContent: 'space-between',
          marginBottom: '10px',
        },
        [
          el('span', { fontSize: '18px', color: '#059669' }, 'Discount'),
          el(
            'span',
            { fontSize: '18px', fontWeight: 600, color: '#059669' },
            `-${money(receipt.discount)}`
          ),
        ]
      )
    );
  }

  const cardWidth = 760;
  const logoNode = logoDataUri
    ? {
        type: 'img',
        props: {
          src: logoDataUri,
          width: 78,
          height: 78,
          style: {
            borderRadius: '18px',
            objectFit: 'cover',
            border: '1px solid #E2E8F0',
            backgroundColor: '#FFFFFF',
          },
        },
      }
    : el(
        'div',
        {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '78px',
          height: '78px',
          borderRadius: '18px',
          backgroundColor: accent,
          color: '#FFFFFF',
          fontSize: '30px',
          fontWeight: 700,
          letterSpacing: '-0.02em',
        },
        getInitials(business.name || config.platformName)
      );

  const footerNoteText =
    business.footerNote?.trim() || 'Thank you for your patronage!';

  const watermarkNode = receipt.showWatermark
    ? el(
        'div',
        {
          display: 'flex',
          flexDirection: 'row',
          justifyContent: 'center',
          alignItems: 'center',
          marginTop: '18px',
          paddingTop: '14px',
          borderTop: '1px solid #E2E8F0',
        },
        [
          el(
            'span',
            {
              fontSize: '14px',
              color: '#64748B',
              letterSpacing: '0.02em',
            },
            `Powered by ${config.platformName}`
          ),
          el(
            'span',
            {
              fontSize: '14px',
              color: accent,
              fontWeight: 700,
              marginLeft: '6px',
            },
            `• ${config.platformTagline}`
          ),
        ]
      )
    : null;

  const vnode = el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: `${cardWidth}px`,
      padding: '32px',
      backgroundColor: '#EEF2F6',
      fontFamily: 'Inter, CurrencySans, CurrencyFallback',
    },
    [
      el(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: '#FFFFFF',
          borderRadius: '26px',
          border: '1px solid #DCE3EC',
          borderTop: `12px solid ${accent}`,
        },
        [
          // Content Area
          el(
            'div',
            {
              display: 'flex',
              flexDirection: 'column',
              padding: '34px 36px 32px 36px',
            },
            [
              // Header: Logo + Business Info + PAID Stamp
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                },
                [
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'row',
                      alignItems: 'center',
                      maxWidth: '470px',
                    },
                    [
                      logoNode,
                      el(
                        'div',
                        {
                          display: 'flex',
                          flexDirection: 'column',
                          marginLeft: '18px',
                        },
                        [
                          el(
                            'span',
                            {
                              fontSize: '28px',
                              fontWeight: 700,
                              color: '#0F172A',
                              letterSpacing: '-0.02em',
                              lineHeight: 1.15,
                            },
                            business.name || 'My Business'
                          ),
                          business.displayPhone
                            ? el(
                                'span',
                                {
                                  fontSize: '16px',
                                  color: '#475569',
                                  marginTop: '6px',
                                },
                                business.displayPhone
                              )
                            : null,
                          business.address
                            ? el(
                                'span',
                                {
                                  fontSize: '15px',
                                  color: '#64748B',
                                  marginTop: '3px',
                                  lineHeight: 1.3,
                                },
                                business.address
                              )
                            : null,
                        ].filter(Boolean)
                      ),
                    ]
                  ),

                  // Dynamic Payment Status Badge Stamp
                  (() => {
                    const status = receipt.paymentStatus || 'PAID';
                    const isPartPaid = status === 'PART_PAID';
                    const isUnpaid = status === 'UNPAID';
                    const label = isPartPaid ? 'PART PAYMENT' : isUnpaid ? 'UNPAID INVOICE' : 'PAID';
                    const color = isPartPaid ? '#B45309' : isUnpaid ? '#B91C1C' : '#059669';
                    const borderColor = isPartPaid ? '#D97706' : isUnpaid ? '#DC2626' : '#059669';
                    const bg = isPartPaid
                      ? 'rgba(217, 119, 6, 0.10)'
                      : isUnpaid
                      ? 'rgba(220, 38, 38, 0.08)'
                      : 'rgba(5, 150, 105, 0.08)';
                    return el(
                      'div',
                      {
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: isPartPaid || isUnpaid ? '8px 14px' : '8px 18px',
                        borderRadius: '10px',
                        border: `3px solid ${borderColor}`,
                        backgroundColor: bg,
                        transform: 'rotate(-5deg)',
                      },
                      [
                        el(
                          'span',
                          {
                            fontSize: isPartPaid || isUnpaid ? '17px' : '22px',
                            fontWeight: 700,
                            color,
                            letterSpacing: isPartPaid || isUnpaid ? '0.07em' : '0.12em',
                            whiteSpace: 'nowrap',
                          },
                          label
                        ),
                      ]
                    );
                  })(),
                ]
              ),

              // Divider
              el('div', {
                display: 'flex',
                height: '1px',
                backgroundColor: '#E2E8F0',
                marginTop: '26px',
                marginBottom: '22px',
              }),

              // Metadata Grid
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  backgroundColor: '#F8FAFC',
                  border: '1px solid #E2E8F0',
                  borderRadius: '16px',
                  padding: '18px 22px',
                },
                [
                  el('div', { display: 'flex', flexDirection: 'column' }, [
                    el(
                      'span',
                      {
                        fontSize: '13px',
                        fontWeight: 600,
                        color: '#64748B',
                        letterSpacing: '0.06em',
                      },
                      'RECEIPT NO.'
                    ),
                    el(
                      'span',
                      {
                        fontSize: '20px',
                        fontWeight: 700,
                        color: accent,
                        marginTop: '4px',
                      },
                      receipt.receiptNumber
                    ),
                  ]),
                  el('div', { display: 'flex', flexDirection: 'column' }, [
                    el(
                      'span',
                      {
                        fontSize: '13px',
                        fontWeight: 600,
                        color: '#64748B',
                        letterSpacing: '0.06em',
                      },
                      'CUSTOMER'
                    ),
                    el(
                      'span',
                      {
                        fontSize: '18px',
                        fontWeight: 600,
                        color: '#0F172A',
                        marginTop: '4px',
                      },
                      receipt.customerName
                    ),
                  ]),
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-end',
                    },
                    [
                      el(
                        'span',
                        {
                          fontSize: '13px',
                          fontWeight: 600,
                          color: '#64748B',
                          letterSpacing: '0.06em',
                        },
                        'DATE & TIME'
                      ),
                      el(
                        'span',
                        {
                          fontSize: '16px',
                          fontWeight: 500,
                          color: '#0F172A',
                          marginTop: '5px',
                        },
                        formatReceiptDate(receipt.createdAt)
                      ),
                    ]
                  ),
                ]
              ),

              // Table Header
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  marginTop: '28px',
                  paddingBottom: '10px',
                  borderBottom: '2px solid #0F172A',
                },
                [
                  el(
                    'span',
                    {
                      fontSize: '13px',
                      fontWeight: 700,
                      color: '#334155',
                      letterSpacing: '0.08em',
                    },
                    'ITEM DESCRIPTION'
                  ),
                  el(
                    'span',
                    {
                      fontSize: '13px',
                      fontWeight: 700,
                      color: '#334155',
                      letterSpacing: '0.08em',
                    },
                    'AMOUNT'
                  ),
                ]
              ),

              // Itemized Rows
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'column',
                },
                itemRows
              ),

              // Divider before totals
              el('div', {
                display: 'flex',
                height: '1px',
                backgroundColor: '#E2E8F0',
                marginTop: '14px',
                marginBottom: '18px',
              }),

              // Totals Breakdown
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'column',
                },
                [
                  ...summaryLines,
                  ...(() => {
                    const status = receipt.paymentStatus || 'PAID';
                    const isPartPaid = status === 'PART_PAID';
                    const isUnpaid = status === 'UNPAID';
                    const isPartialOrUnpaid = isPartPaid || isUnpaid;
                    const cardBg = isPartPaid
                      ? 'rgba(217, 119, 6, 0.08)'
                      : isUnpaid
                      ? 'rgba(220, 38, 38, 0.06)'
                      : accentSoft;
                    const cardBorder = isPartPaid
                      ? '1px solid rgba(217, 119, 6, 0.35)'
                      : isUnpaid
                      ? '1px solid rgba(220, 38, 38, 0.25)'
                      : `1px solid ${hexToTint(accent, 0.22)}`;
                    const headingColor = isPartPaid ? '#B45309' : isUnpaid ? '#B91C1C' : accent;
                    const headingLabel = isPartPaid
                      ? 'ORDER TOTAL'
                      : isUnpaid
                      ? 'TOTAL DUE'
                      : 'TOTAL PAID';

                    return [
                      el(
                        'div',
                        {
                          display: 'flex',
                          flexDirection: 'column',
                          marginTop: '8px',
                          padding: '18px 22px',
                          borderRadius: '14px',
                          backgroundColor: cardBg,
                          border: cardBorder,
                        },
                        [
                          el(
                            'div',
                            {
                              display: 'flex',
                              flexDirection: 'row',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                            },
                            [
                              el(
                                'div',
                                { display: 'flex', flexDirection: 'column' },
                                [
                                  el(
                                    'span',
                                    {
                                      fontSize: '14px',
                                      fontWeight: 700,
                                      color: headingColor,
                                      letterSpacing: '0.08em',
                                    },
                                    headingLabel
                                  ),
                                  el(
                                    'span',
                                    {
                                      fontSize: '15px',
                                      color: '#334155',
                                      marginTop: '2px',
                                    },
                                    `via ${receipt.paymentMethod}`
                                  ),
                                ]
                              ),
                              el(
                                'span',
                                {
                                  fontSize: '34px',
                                  fontWeight: 700,
                                  color: '#0F172A',
                                  letterSpacing: '-0.02em',
                                },
                                money(receipt.total)
                              ),
                            ]
                          ),
                          ...(isPartialOrUnpaid
                            ? [
                                el('div', {
                                  display: 'flex',
                                  height: '1px',
                                  backgroundColor: isPartPaid
                                    ? 'rgba(217, 119, 6, 0.25)'
                                    : 'rgba(220, 38, 38, 0.20)',
                                  marginTop: '14px',
                                  marginBottom: '12px',
                                }),
                                el(
                                  'div',
                                  {
                                    display: 'flex',
                                    flexDirection: 'row',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    marginBottom: '8px',
                                  },
                                  [
                                    el(
                                      'span',
                                      {
                                        fontSize: '17px',
                                        fontWeight: 600,
                                        color: '#065F46',
                                      },
                                      'Amount Paid'
                                    ),
                                    el(
                                      'span',
                                      {
                                        fontSize: '20px',
                                        fontWeight: 700,
                                        color: '#059669',
                                      },
                                      money(receipt.amountPaid)
                                    ),
                                  ]
                                ),
                                el(
                                  'div',
                                  {
                                    display: 'flex',
                                    flexDirection: 'row',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                  },
                                  [
                                    el(
                                      'span',
                                      {
                                        fontSize: '17px',
                                        fontWeight: 700,
                                        color: headingColor,
                                      },
                                      'Balance Due'
                                    ),
                                    el(
                                      'span',
                                      {
                                        fontSize: '22px',
                                        fontWeight: 700,
                                        color: headingColor,
                                      },
                                      money(receipt.balanceDue)
                                    ),
                                  ]
                                ),
                              ]
                            : []),
                        ]
                      ),
                    ];
                  })(),
                ]
              ),

              // Vendor Bank Transfer Details (shown on UNPAID invoices & PART_PAID balances)
              ...((receipt.paymentStatus === 'UNPAID' || receipt.paymentStatus === 'PART_PAID') &&
              hasBankAccount(business)
                ? [
                    el(
                      'div',
                      {
                        display: 'flex',
                        flexDirection: 'column',
                        marginTop: '20px',
                        padding: '16px 20px',
                        borderRadius: '14px',
                        backgroundColor: '#F8FAFC',
                        border: '1px solid #CBD5E1',
                      },
                      [
                        el(
                          'span',
                          {
                            fontSize: '12px',
                            fontWeight: 700,
                            color: '#334155',
                            letterSpacing: '0.08em',
                            marginBottom: '6px',
                          },
                          'BANK TRANSFER DETAILS'
                        ),
                        el(
                          'div',
                          {
                            display: 'flex',
                            flexDirection: 'row',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                          },
                          [
                            el(
                              'div',
                              { display: 'flex', flexDirection: 'column' },
                              [
                                el(
                                  'span',
                                  { fontSize: '16px', fontWeight: 700, color: '#0F172A' },
                                  business.bankName
                                ),
                                el(
                                  'span',
                                  { fontSize: '15px', color: '#475569', marginTop: '2px' },
                                  business.accountName
                                ),
                              ]
                            ),
                            el(
                              'span',
                              {
                                fontSize: '24px',
                                fontWeight: 700,
                                color: accent,
                                letterSpacing: '0.06em',
                              },
                              business.accountNumber
                            ),
                          ]
                        ),
                      ]
                    ),
                  ]
                : []),

              // Footer + QR Code Verification Block
              el(
                'div',
                {
                  display: 'flex',
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginTop: '28px',
                  paddingTop: '22px',
                  borderTop: '1px dashed #CBD5E1',
                },
                [
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'column',
                      maxWidth: '470px',
                      paddingRight: '18px',
                    },
                    [
                      el(
                        'span',
                        {
                          fontSize: '16px',
                          fontWeight: 600,
                          color: '#0F172A',
                          lineHeight: 1.4,
                        },
                        footerNoteText
                      ),
                      el(
                        'span',
                        {
                          fontSize: '14px',
                          color: '#64748B',
                          marginTop: '8px',
                        },
                        `Scan QR to verify authenticity • Ref ${receipt.receiptNumber}`
                      ),
                    ]
                  ),
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      padding: '6px',
                      borderRadius: '12px',
                      border: '1px solid #E2E8F0',
                      backgroundColor: '#FFFFFF',
                    },
                    [
                      {
                        type: 'img',
                        props: {
                          src: qrDataUri,
                          width: 96,
                          height: 96,
                          style: { display: 'flex' },
                        },
                      },
                    ]
                  ),
                ]
              ),

              // Free Tier Watermark (hidden automatically on Pro/Enterprise or custom override)
              ...(watermarkNode ? [watermarkNode] : []),
            ]
          ),
        ]
      ),
    ]
  );

  const svg = await satori(vnode as unknown as Parameters<typeof satori>[0], {
    width: cardWidth,
    fonts: fonts.map((f) => ({
      name: f.name,
      data: f.data,
      weight: f.weight,
      style: f.style,
    })),
  });

  // Render crisp high-DPI PNG (1080px wide, razor-sharp inside WhatsApp!)
  const resvg = new Resvg(svg, {
    fitTo: {
      mode: 'width',
      value: 1080,
    },
    background: '#EEF2F6',
  });

  const pngData = resvg.render();
  return Buffer.from(pngData.asPng());
  });
}

import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import satori from 'satori';
import { getPublicVerifyTokenUrl, hasBankAccount } from '../commerce/index.js';
import { config } from '../config.js';
import type { Business, Receipt, TemplateKey } from '../types.js';
import { formatMoney } from '../utils/currency.js';
import { renderMappedTemplatePng } from './mappedTemplateRenderer.js';
import { storage } from './storage.js';
import { dataUriDimensions } from './templateImage.js';

interface FontConfig {
  name: string;
  data: Buffer;
  weight: 400 | 500 | 600 | 700;
  style: 'normal' | 'italic';
}

type VNode = { type: string; props: Record<string, unknown> };

interface StatusPalette {
  label: string;
  shortLabel: string;
  color: string;
  borderColor: string;
  bg: string;
  cardBg: string;
  cardBorder: string;
  headingLabel: string;
}

interface RenderContext {
  receipt: Receipt;
  business: Business;
  accent: string;
  accentSoft: string;
  qrDataUri: string;
  logoDataUri: string | null;
  money: (amount: number) => string;
  dateLabel: string;
  footerNoteText: string;
  status: StatusPalette;
  isPartialOrUnpaid: boolean;
  showBank: boolean;
}

let cachedFonts: FontConfig[] | null = null;

function loadFonts(): FontConfig[] {
  if (cachedFonts) return cachedFonts;

  const fonts: FontConfig[] = [];
  const load = (
    relPath: string,
    name: string,
    weight: 400 | 500 | 600 | 700,
    style: 'normal' | 'italic' = 'normal'
  ) => {
    const full = path.resolve(process.cwd(), relPath);
    if (fs.existsSync(full)) {
      fonts.push({ name, data: fs.readFileSync(full), weight, style });
    }
  };

  // Inter for crisp UI typography
  load('node_modules/@fontsource/inter/files/inter-latin-400-normal.woff', 'Inter', 400);
  load('node_modules/@fontsource/inter/files/inter-latin-500-normal.woff', 'Inter', 500);
  load('node_modules/@fontsource/inter/files/inter-latin-600-normal.woff', 'Inter', 600);
  load('node_modules/@fontsource/inter/files/inter-latin-700-normal.woff', 'Inter', 700);
  load('node_modules/@fontsource/inter/files/inter-latin-ext-400-normal.woff', 'Inter', 400);
  load('node_modules/@fontsource/inter/files/inter-latin-ext-700-normal.woff', 'Inter', 700);

  // Bundled currency-complete sans fonts (native ₦ U+20A6, ₵ U+20B5, £, €, $)
  load('assets/fonts/LiberationSans-Regular.ttf', 'CurrencySans', 400);
  load('assets/fonts/LiberationSans-Bold.ttf', 'CurrencySans', 700);
  load('assets/fonts/DejaVuSans.ttf', 'CurrencyFallback', 400);
  load('assets/fonts/DejaVuSans-Bold.ttf', 'CurrencyFallback', 700);

  // Bundled italic/script font for typed vendor signatures (with clean fallback)
  load('assets/fonts/LiberationSerif-Italic.ttf', 'SignatureScript', 400, 'italic');
  if (!fonts.some((f) => f.name === 'SignatureScript')) {
    const sysItalic = [
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Italic.ttf',
      '/usr/share/fonts/truetype/freefont/FreeSerifItalic.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf',
    ].find((p) => fs.existsSync(p));
    if (sysItalic) {
      fonts.push({ name: 'SignatureScript', data: fs.readFileSync(sysItalic), weight: 400, style: 'italic' });
    }
  }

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

const el = (type: string, style: Record<string, unknown>, children?: unknown): VNode => ({
  type,
  props: {
    style,
    ...(children !== undefined ? { children } : {}),
  },
});

const img = (src: string, width: number, height: number, style: Record<string, unknown> = {}): VNode => ({
  type: 'img',
  props: { src, width, height, style },
});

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

function getStatusPalette(receipt: Receipt, accent: string, accentSoft: string): StatusPalette {
  const status = receipt.paymentStatus || 'PAID';
  if (status === 'PART_PAID') {
    return {
      label: 'PART PAYMENT',
      shortLabel: 'PART PAID',
      color: '#B45309',
      borderColor: '#D97706',
      bg: 'rgba(217, 119, 6, 0.10)',
      cardBg: 'rgba(217, 119, 6, 0.08)',
      cardBorder: '1px solid rgba(217, 119, 6, 0.35)',
      headingLabel: 'ORDER TOTAL',
    };
  }
  if (status === 'UNPAID') {
    return {
      label: 'UNPAID INVOICE',
      shortLabel: 'UNPAID',
      color: '#B91C1C',
      borderColor: '#DC2626',
      bg: 'rgba(220, 38, 38, 0.08)',
      cardBg: 'rgba(220, 38, 38, 0.06)',
      cardBorder: '1px solid rgba(220, 38, 38, 0.25)',
      headingLabel: 'TOTAL DUE',
    };
  }
  return {
    label: 'PAID',
    shortLabel: 'PAID',
    color: '#059669',
    borderColor: '#059669',
    bg: 'rgba(5, 150, 105, 0.08)',
    cardBg: accentSoft,
    cardBorder: `1px solid ${hexToTint(accent, 0.22)}`,
    headingLabel: 'TOTAL PAID',
  };
}

function buildStatusBadge(ctx: RenderContext, compact = false): VNode {
  const isPaid = ctx.receipt.paymentStatus === 'PAID';
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: compact ? '5px 10px' : isPaid ? '8px 18px' : '8px 14px',
      borderRadius: compact ? '6px' : '10px',
      border: `${compact ? 2 : 3}px solid ${ctx.status.borderColor}`,
      backgroundColor: ctx.status.bg,
      ...(compact ? {} : { transform: 'rotate(-5deg)' }),
    },
    el(
      'span',
      {
        fontSize: compact ? '14px' : isPaid ? '22px' : '17px',
        fontWeight: 700,
        color: ctx.status.color,
        letterSpacing: isPaid ? '0.12em' : '0.07em',
        whiteSpace: 'nowrap',
      },
      compact ? ctx.status.shortLabel : ctx.status.label
    )
  );
}

function buildLogoNode(ctx: RenderContext, size = 78): VNode {
  if (ctx.logoDataUri) {
    return img(ctx.logoDataUri, size, size, {
      borderRadius: '16px',
      objectFit: 'cover',
      border: '1px solid #E2E8F0',
      backgroundColor: '#FFFFFF',
    });
  }
  return el(
    'div',
    {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: `${size}px`,
      height: `${size}px`,
      borderRadius: '16px',
      backgroundColor: ctx.accent,
      color: '#FFFFFF',
      fontSize: `${Math.round(size * 0.38)}px`,
      fontWeight: 700,
    },
    getInitials(ctx.business.name || config.platformName)
  );
}

function buildSummaryLines(ctx: RenderContext): VNode[] {
  const lines: VNode[] = [
    el(
      'div',
      { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '8px' },
      [
        el('span', { fontSize: '17px', color: '#475569' }, 'Subtotal'),
        el('span', { fontSize: '17px', fontWeight: 600, color: '#0F172A' }, ctx.money(ctx.receipt.subtotal)),
      ]
    ),
  ];

  if (ctx.receipt.deliveryFee > 0) {
    lines.push(
      el(
        'div',
        { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '8px' },
        [
          el('span', { fontSize: '17px', color: '#475569' }, 'Delivery / Shipping'),
          el('span', { fontSize: '17px', fontWeight: 600, color: '#0F172A' }, ctx.money(ctx.receipt.deliveryFee)),
        ]
      )
    );
  }

  if (ctx.receipt.discount > 0) {
    lines.push(
      el(
        'div',
        { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '8px' },
        [
          el('span', { fontSize: '17px', color: '#059669' }, 'Discount'),
          el('span', { fontSize: '17px', fontWeight: 600, color: '#059669' }, `-${ctx.money(ctx.receipt.discount)}`),
        ]
      )
    );
  }

  return lines;
}

function buildTotalsBox(ctx: RenderContext): VNode {
  const { receipt, status, money, isPartialOrUnpaid } = ctx;
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      marginTop: '8px',
      padding: '16px 20px',
      borderRadius: '14px',
      backgroundColor: status.cardBg,
      border: status.cardBorder,
    },
    [
      el(
        'div',
        { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
        [
          el('div', { display: 'flex', flexDirection: 'column' }, [
            el(
              'span',
              { fontSize: '13px', fontWeight: 700, color: receipt.paymentStatus === 'PAID' ? ctx.accent : status.color, letterSpacing: '0.08em' },
              status.headingLabel
            ),
            el('span', { fontSize: '14px', color: '#334155', marginTop: '2px' }, `via ${receipt.paymentMethod}`),
          ]),
          el('span', { fontSize: '32px', fontWeight: 700, color: '#0F172A', letterSpacing: '-0.02em' }, money(receipt.total)),
        ]
      ),
      ...(isPartialOrUnpaid
        ? [
            el('div', {
              display: 'flex',
              height: '1px',
              backgroundColor: receipt.paymentStatus === 'PART_PAID' ? 'rgba(217, 119, 6, 0.25)' : 'rgba(220, 38, 38, 0.20)',
              marginTop: '12px',
              marginBottom: '10px',
            }),
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' },
              [
                el('span', { fontSize: '16px', fontWeight: 600, color: '#065F46' }, 'Amount Paid'),
                el('span', { fontSize: '19px', fontWeight: 700, color: '#059669' }, money(receipt.amountPaid)),
              ]
            ),
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
              [
                el('span', { fontSize: '16px', fontWeight: 700, color: status.color }, 'Balance Due'),
                el('span', { fontSize: '21px', fontWeight: 700, color: status.color }, money(receipt.balanceDue)),
              ]
            ),
          ]
        : []),
    ]
  );
}

function buildBankDetailsBlock(ctx: RenderContext, monochrome = false): VNode | null {
  if (!ctx.showBank) return null;
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      marginTop: '16px',
      padding: '14px 18px',
      borderRadius: monochrome ? '4px' : '12px',
      backgroundColor: monochrome ? '#FFFFFF' : '#F8FAFC',
      border: monochrome ? '1px dashed #0F172A' : '1px solid #CBD5E1',
    },
    [
      el(
        'span',
        { fontSize: '11px', fontWeight: 700, color: '#334155', letterSpacing: '0.08em', marginBottom: '5px' },
        'BANK TRANSFER DETAILS'
      ),
      el(
        'div',
        { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
        [
          el('div', { display: 'flex', flexDirection: 'column' }, [
            el('span', { fontSize: '15px', fontWeight: 700, color: '#0F172A' }, ctx.business.bankName),
            el('span', { fontSize: '14px', color: '#475569', marginTop: '2px' }, ctx.business.accountName),
          ]),
          el(
            'span',
            { fontSize: '22px', fontWeight: 700, color: monochrome ? '#0F172A' : ctx.accent, letterSpacing: '0.06em' },
            ctx.business.accountNumber
          ),
        ]
      ),
    ]
  );
}

function buildItemRows(ctx: RenderContext, borderStyle = '1px dashed #E2E8F0'): VNode[] {
  return ctx.receipt.items.map((item, idx) =>
    el(
      'div',
      {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        padding: '13px 0',
        borderBottom: idx === ctx.receipt.items.length - 1 ? 'none' : borderStyle,
      },
      [
        el('div', { display: 'flex', flexDirection: 'column', flexGrow: 1, paddingRight: '12px' }, [
          el('span', { fontSize: '19px', fontWeight: 600, color: '#0F172A', lineHeight: 1.25 }, item.name),
          el('span', { fontSize: '14px', color: '#64748B', marginTop: '3px' }, `${item.quantity} × ${ctx.money(item.unitPrice)}`),
        ]),
        el(
          'div',
          { fontSize: '19px', fontWeight: 700, color: '#0F172A', textAlign: 'right', whiteSpace: 'nowrap' },
          ctx.money(item.lineTotal)
        ),
      ]
    )
  );
}

function buildMetadataGrid(ctx: RenderContext): VNode {
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      justifyContent: 'space-between',
      backgroundColor: '#F8FAFC',
      border: '1px solid #E2E8F0',
      borderRadius: '14px',
      padding: '16px 20px',
    },
    [
      el('div', { display: 'flex', flexDirection: 'column' }, [
        el('span', { fontSize: '12px', fontWeight: 600, color: '#64748B', letterSpacing: '0.06em' }, 'RECEIPT NO.'),
        el('span', { fontSize: '19px', fontWeight: 700, color: ctx.accent, marginTop: '4px' }, ctx.receipt.receiptNumber),
      ]),
      el('div', { display: 'flex', flexDirection: 'column' }, [
        el('span', { fontSize: '12px', fontWeight: 600, color: '#64748B', letterSpacing: '0.06em' }, 'CUSTOMER'),
        el('span', { fontSize: '17px', fontWeight: 600, color: '#0F172A', marginTop: '4px' }, ctx.receipt.customerName),
      ]),
      el('div', { display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }, [
        el('span', { fontSize: '12px', fontWeight: 600, color: '#64748B', letterSpacing: '0.06em' }, 'DATE & TIME'),
        el('span', { fontSize: '15px', fontWeight: 500, color: '#0F172A', marginTop: '4px' }, ctx.dateLabel),
      ]),
    ]
  );
}

function buildQrBox(qrDataUri: string, size = 90): VNode {
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      padding: '6px',
      borderRadius: '10px',
      border: '1px solid #E2E8F0',
      backgroundColor: '#FFFFFF',
    },
    [img(qrDataUri, size, size, { display: 'flex' })]
  );
}

function buildWatermark(ctx: RenderContext, color?: string): VNode | null {
  if (!ctx.receipt.showWatermark) return null;
  const accentColor = color ?? ctx.accent;
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      marginTop: '16px',
      paddingTop: '12px',
      borderTop: '1px solid #E2E8F0',
    },
    [
      el('span', { fontSize: '13px', color: '#64748B', letterSpacing: '0.02em' }, `Powered by ${config.platformName}`),
      el('span', { fontSize: '13px', color: accentColor, fontWeight: 700, marginLeft: '6px' }, `• ${config.platformTagline}`),
    ]
  );
}

function buildItemTableHeader(borderBottom = '2px solid #0F172A'): VNode {
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      justifyContent: 'space-between',
      marginTop: '22px',
      paddingBottom: '8px',
      borderBottom,
    },
    [
      el('span', { fontSize: '12px', fontWeight: 700, color: '#334155', letterSpacing: '0.08em' }, 'ITEM DESCRIPTION'),
      el('span', { fontSize: '12px', fontWeight: 700, color: '#334155', letterSpacing: '0.08em' }, 'AMOUNT'),
    ]
  );
}

function buildSignatureBlock(
  ctx: RenderContext,
  opts?: {
    width?: number;
    maxImgHeight?: number;
    fontSize?: number;
    color?: string;
    labelColor?: string;
    lineColor?: string;
    label?: string;
    align?: 'flex-start' | 'center';
  }
): VNode | null {
  const sigImg = ctx.business.signatureImage;
  const sigText = (ctx.business.signatureText || '').trim();
  if (!sigImg && !sigText) return null;

  const width = opts?.width ?? 190;
  const maxImgHeight = opts?.maxImgHeight ?? 48;
  const fontSize = opts?.fontSize ?? 26;
  const color = opts?.color ?? '#0F172A';
  const labelColor = opts?.labelColor ?? '#64748B';
  const lineColor = opts?.lineColor ?? '#334155';
  const label = opts?.label ?? 'Authorized Signature';
  const align = opts?.align ?? 'flex-start';

  const content = sigImg
    ? img(sigImg, width, maxImgHeight, {
        width: `${width}px`,
        height: `${maxImgHeight}px`,
        objectFit: 'contain',
        objectPosition: align === 'center' ? 'center bottom' : 'left bottom',
      })
    : el(
        'span',
        {
          fontFamily: 'SignatureScript, CurrencySans, CurrencyFallback, Inter',
          fontStyle: 'italic',
          fontSize: `${fontSize}px`,
          fontWeight: 400,
          color,
          lineHeight: 1.05,
          paddingBottom: '2px',
          whiteSpace: 'nowrap',
        },
        sigText
      );

  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      alignItems: align,
      width: `${width}px`,
    },
    [
      el(
        'div',
        {
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: align,
          width: '100%',
          minHeight: `${Math.max(32, maxImgHeight)}px`,
          paddingBottom: '4px',
        },
        [content]
      ),
      el('div', { display: 'flex', width: '100%', height: '1px', backgroundColor: lineColor }),
      el(
        'span',
        {
          fontSize: '11px',
          fontWeight: 600,
          color: labelColor,
          letterSpacing: '0.04em',
          marginTop: '4px',
        },
        label
      ),
    ]
  );
}

function buildQrFooter(ctx: RenderContext): VNode {
  const sigNode = buildSignatureBlock(ctx, { width: 190, maxImgHeight: 46, fontSize: 26 });
  return el(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-end',
      marginTop: '24px',
      paddingTop: '18px',
      borderTop: '1px dashed #CBD5E1',
    },
    [
      el('div', { display: 'flex', flexDirection: 'column', maxWidth: sigNode ? '280px' : '470px', paddingRight: '14px' }, [
        el('span', { fontSize: '15px', fontWeight: 600, color: '#0F172A', lineHeight: 1.4 }, ctx.footerNoteText),
        el('span', { fontSize: '13px', color: '#64748B', marginTop: '6px' }, `Scan QR to verify authenticity • Ref ${ctx.receipt.receiptNumber}`),
      ]),
      el(
        'div',
        { display: 'flex', flexDirection: 'row', alignItems: 'flex-end', gap: '16px' },
        [
          ...(sigNode ? [sigNode] : []),
          buildQrBox(ctx.qrDataUri, 92),
        ]
      ),
    ]
  );
}

/**
 * 1. `modern` (Default Clean Card):
 * Accent top bar, compact square logo on top-left, business details on top-right,
 * crisp itemized table, status stamp, bank details, and QR footer.
 */
function buildModernLayout(ctx: RenderContext): { vnode: VNode; width: number; background: string } {
  const bankNode = buildBankDetailsBlock(ctx);
  const wmNode = buildWatermark(ctx);
  return {
    width: 760,
    background: '#EEF2F6',
    vnode: el(
      'div',
      {
        display: 'flex',
        flexDirection: 'column',
        width: '760px',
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
            borderTop: `12px solid ${ctx.accent}`,
            padding: '32px 34px 28px 34px',
          },
          [
            // Header: compact logo top-left, business details + status badge top-right
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
              [
                el('div', { display: 'flex', flexDirection: 'row', alignItems: 'center', maxWidth: '470px' }, [
                  buildLogoNode(ctx, 74),
                  el(
                    'div',
                    { display: 'flex', flexDirection: 'column', marginLeft: '16px' },
                    [
                      el(
                        'span',
                        { fontSize: '26px', fontWeight: 700, color: '#0F172A', lineHeight: 1.15 },
                        ctx.business.name || 'My Business'
                      ),
                      ctx.business.displayPhone
                        ? el('span', { fontSize: '15px', color: '#475569', marginTop: '5px' }, ctx.business.displayPhone)
                        : null,
                      ctx.business.address
                        ? el('span', { fontSize: '14px', color: '#64748B', marginTop: '2px', lineHeight: 1.3 }, ctx.business.address)
                        : null,
                    ].filter(Boolean)
                  ),
                ]),
                buildStatusBadge(ctx),
              ]
            ),
            el('div', { display: 'flex', height: '1px', backgroundColor: '#E2E8F0', marginTop: '22px', marginBottom: '18px' }),
            buildMetadataGrid(ctx),
            buildItemTableHeader(),
            el('div', { display: 'flex', flexDirection: 'column' }, buildItemRows(ctx)),
            el('div', { display: 'flex', height: '1px', backgroundColor: '#E2E8F0', marginTop: '12px', marginBottom: '14px' }),
            el('div', { display: 'flex', flexDirection: 'column' }, [...buildSummaryLines(ctx), buildTotalsBox(ctx)]),
            ...(bankNode ? [bankNode] : []),
            buildQrFooter(ctx),
            ...(wmNode ? [wmNode] : []),
          ]
        ),
      ]
    ),
  };
}

/**
 * 2. `banner` (Full-Header Brand Banner):
 * Edge-to-edge 100% width top header block showing uploaded logo/banner
 * (or bold brand-color fallback banner), with business contact strip right below.
 */
function buildBannerLayout(ctx: RenderContext): { vnode: VNode; width: number; background: string } {
  const bankNode = buildBankDetailsBlock(ctx);
  const wmNode = buildWatermark(ctx);
  const headerBanner = ctx.logoDataUri
    ? el(
        'div',
        {
          display: 'flex',
          width: '100%',
          height: '200px',
          backgroundColor: ctx.accent,
          position: 'relative',
          overflow: 'hidden',
        },
        [
          img(ctx.logoDataUri, 696, 200, {
            width: '100%',
            height: '200px',
            objectFit: 'cover',
          }),
        ]
      )
    : el(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          width: '100%',
          height: '175px',
          backgroundColor: ctx.accent,
          padding: '24px 32px',
        },
        [
          el(
            'span',
            { fontSize: '38px', fontWeight: 700, color: '#FFFFFF', letterSpacing: '-0.02em', textAlign: 'center' },
            ctx.business.name || 'My Business'
          ),
          el(
            'span',
            { fontSize: '15px', fontWeight: 500, color: 'rgba(255,255,255,0.88)', marginTop: '8px', letterSpacing: '0.1em' },
            'OFFICIAL SALES RECEIPT'
          ),
        ]
      );

  const subHeaderParts = [ctx.business.displayPhone, ctx.business.address].filter(Boolean);

  return {
    width: 760,
    background: '#EEF2F6',
    vnode: el(
      'div',
      {
        display: 'flex',
        flexDirection: 'column',
        width: '760px',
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
            borderRadius: '24px',
            border: '1px solid #DCE3EC',
            overflow: 'hidden',
          },
          [
            headerBanner,
            // Sub-header contact & status strip right below the banner
            el(
              'div',
              {
                display: 'flex',
                flexDirection: 'row',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '14px 30px',
                backgroundColor: '#F8FAFC',
                borderBottom: '1px solid #E2E8F0',
              },
              [
                el('div', { display: 'flex', flexDirection: 'column', maxWidth: '470px' }, [
                  el('span', { fontSize: '18px', fontWeight: 700, color: '#0F172A' }, ctx.business.name || 'My Business'),
                  el(
                    'span',
                    { fontSize: '13px', color: '#475569', marginTop: '2px' },
                    subHeaderParts.length > 0 ? subHeaderParts.join('  •  ') : 'Verified Merchant Receipt'
                  ),
                ]),
                buildStatusBadge(ctx, true),
              ]
            ),
            el(
              'div',
              { display: 'flex', flexDirection: 'column', padding: '22px 30px 26px 30px' },
              [
                buildMetadataGrid(ctx),
                buildItemTableHeader(),
                el('div', { display: 'flex', flexDirection: 'column' }, buildItemRows(ctx)),
                el('div', { display: 'flex', height: '1px', backgroundColor: '#E2E8F0', marginTop: '12px', marginBottom: '14px' }),
                el('div', { display: 'flex', flexDirection: 'column' }, [...buildSummaryLines(ctx), buildTotalsBox(ctx)]),
                ...(bankNode ? [bankNode] : []),
                buildQrFooter(ctx),
                ...(wmNode ? [wmNode] : []),
              ]
            ),
          ]
        ),
      ]
    ),
  };
}

/**
 * 3. `booklet` (Classic Nigerian Shop Booklet):
 * Carbon-copy physical receipt booklet aesthetic with bordered grid cells,
 * bold "CASH / SALES RECEIPT" header, "Received from:" line, ruled item rows,
 * and an "Authorized Signature / Stamp" box alongside the QR code.
 */
function buildBookletLayout(ctx: RenderContext): { vnode: VNode; width: number; background: string } {
  const wmNode = buildWatermark(ctx, '#1E293B');
  const bankNode = buildBankDetailsBlock(ctx, true);

  const gridRows = ctx.receipt.items.map((item) =>
    el(
      'div',
      {
        display: 'flex',
        flexDirection: 'row',
        borderBottom: '1px solid #334155',
        backgroundColor: '#FFFDF7',
      },
      [
        el(
          'div',
          {
            display: 'flex',
            width: '66px',
            justifyContent: 'center',
            alignItems: 'center',
            padding: '11px 6px',
            borderRight: '1px solid #334155',
            fontSize: '16px',
            fontWeight: 700,
            color: '#0F172A',
          },
          String(item.quantity)
        ),
        el(
          'div',
          {
            display: 'flex',
            flexGrow: 1,
            alignItems: 'center',
            padding: '11px 12px',
            borderRight: '1px solid #334155',
            fontSize: '16px',
            fontWeight: 600,
            color: '#0F172A',
          },
          item.name
        ),
        el(
          'div',
          {
            display: 'flex',
            width: '126px',
            justifyContent: 'flex-end',
            alignItems: 'center',
            padding: '11px 10px',
            borderRight: '1px solid #334155',
            fontSize: '15px',
            color: '#334155',
          },
          ctx.money(item.unitPrice)
        ),
        el(
          'div',
          {
            display: 'flex',
            width: '140px',
            justifyContent: 'flex-end',
            alignItems: 'center',
            padding: '11px 10px',
            fontSize: '16px',
            fontWeight: 700,
            color: '#0F172A',
          },
          ctx.money(item.lineTotal)
        ),
      ]
    )
  );

  // Add subtle ruled blank rows when order has few items to preserve booklet feel
  const fillerCount = Math.max(0, 3 - ctx.receipt.items.length);
  for (let i = 0; i < fillerCount; i += 1) {
    gridRows.push(
      el(
        'div',
        { display: 'flex', flexDirection: 'row', height: '36px', borderBottom: '1px solid #94A3B8', backgroundColor: '#FFFDF7' },
        [
          el('div', { display: 'flex', width: '66px', borderRight: '1px solid #334155' }),
          el('div', { display: 'flex', flexGrow: 1, borderRight: '1px solid #334155' }),
          el('div', { display: 'flex', width: '126px', borderRight: '1px solid #334155' }),
          el('div', { display: 'flex', width: '140px' }),
        ]
      )
    );
  }

  return {
    width: 760,
    background: '#EAE6D8',
    vnode: el(
      'div',
      {
        display: 'flex',
        flexDirection: 'column',
        width: '760px',
        padding: '28px',
        backgroundColor: '#EAE6D8',
        fontFamily: 'Inter, CurrencySans, CurrencyFallback',
      },
      [
        el(
          'div',
          {
            display: 'flex',
            flexDirection: 'column',
            backgroundColor: '#FFFDF7',
            border: '3px solid #0F172A',
            padding: '24px 26px',
          },
          [
            // Top Business Masthead
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' },
              [
                el('div', { display: 'flex', flexDirection: 'row', alignItems: 'center', maxWidth: '490px' }, [
                  buildLogoNode(ctx, 62),
                  el(
                    'div',
                    { display: 'flex', flexDirection: 'column', marginLeft: '14px' },
                    [
                      el('span', { fontSize: '25px', fontWeight: 700, color: '#0F172A', letterSpacing: '0.01em' }, ctx.business.name || 'My Business'),
                      ctx.business.address
                        ? el('span', { fontSize: '13px', color: '#334155', marginTop: '2px' }, ctx.business.address)
                        : null,
                      ctx.business.displayPhone
                        ? el('span', { fontSize: '13px', fontWeight: 600, color: '#0F172A', marginTop: '2px' }, `Tel: ${ctx.business.displayPhone}`)
                        : null,
                    ].filter(Boolean)
                  ),
                ]),
                buildStatusBadge(ctx, true),
              ]
            ),
            // Bold CASH / SALES RECEIPT Header Bar
            el(
              'div',
              {
                display: 'flex',
                flexDirection: 'row',
                justifyContent: 'space-between',
                alignItems: 'center',
                backgroundColor: '#0F172A',
                color: '#FFFFFF',
                padding: '10px 16px',
                marginBottom: '14px',
              },
              [
                el('span', { fontSize: '19px', fontWeight: 700, letterSpacing: '0.08em' }, 'CASH / SALES RECEIPT'),
                el('span', { fontSize: '15px', fontWeight: 700, letterSpacing: '0.06em' }, `No. ${ctx.receipt.receiptNumber}`),
              ]
            ),
            // Booklet Meta Grid (Received From + Date)
            el(
              'div',
              { display: 'flex', flexDirection: 'column', border: '1.5px solid #334155', marginBottom: '16px' },
              [
                el(
                  'div',
                  { display: 'flex', flexDirection: 'row', borderBottom: '1px solid #334155', padding: '10px 12px', alignItems: 'center' },
                  [
                    el('span', { fontSize: '14px', fontWeight: 700, color: '#334155', width: '138px' }, 'Received from:'),
                    el('span', { fontSize: '17px', fontWeight: 700, color: '#0F172A', flexGrow: 1 }, ctx.receipt.customerName),
                  ]
                ),
                el(
                  'div',
                  { display: 'flex', flexDirection: 'row', padding: '9px 12px', justifyContent: 'space-between' },
                  [
                    el('span', { fontSize: '14px', color: '#334155' }, `Date: ${ctx.dateLabel}`),
                    el('span', { fontSize: '14px', fontWeight: 600, color: '#0F172A' }, `Payment: ${ctx.receipt.paymentMethod}`),
                  ]
                ),
              ]
            ),
            // Ruled Table Grid
            el(
              'div',
              { display: 'flex', flexDirection: 'column', border: '2px solid #0F172A' },
              [
                el(
                  'div',
                  { display: 'flex', flexDirection: 'row', backgroundColor: '#F1ECE0', borderBottom: '2px solid #0F172A' },
                  [
                    el('div', { display: 'flex', width: '66px', justifyContent: 'center', padding: '8px 6px', borderRight: '1px solid #334155', fontSize: '12px', fontWeight: 700, color: '#0F172A' }, 'QTY'),
                    el('div', { display: 'flex', flexGrow: 1, padding: '8px 12px', borderRight: '1px solid #334155', fontSize: '12px', fontWeight: 700, color: '#0F172A' }, 'DESCRIPTION / PARTICULARS'),
                    el('div', { display: 'flex', width: '126px', justifyContent: 'flex-end', padding: '8px 10px', borderRight: '1px solid #334155', fontSize: '12px', fontWeight: 700, color: '#0F172A' }, 'RATE'),
                    el('div', { display: 'flex', width: '140px', justifyContent: 'flex-end', padding: '8px 10px', fontSize: '12px', fontWeight: 700, color: '#0F172A' }, 'AMOUNT'),
                  ]
                ),
                ...gridRows,
              ]
            ),
            // Booklet Totals Box
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'flex-end', marginTop: '14px' },
              [
                el(
                  'div',
                  { display: 'flex', flexDirection: 'column', width: '320px', border: '2px solid #0F172A', backgroundColor: '#F8F5EC', padding: '12px 14px' },
                  [
                    ...(ctx.receipt.deliveryFee > 0
                      ? [
                          el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '5px' }, [
                            el('span', { fontSize: '14px', color: '#334155' }, 'Delivery'),
                            el('span', { fontSize: '14px', fontWeight: 600, color: '#0F172A' }, ctx.money(ctx.receipt.deliveryFee)),
                          ]),
                        ]
                      : []),
                    ...(ctx.receipt.discount > 0
                      ? [
                          el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '5px' }, [
                            el('span', { fontSize: '14px', color: '#059669' }, 'Discount'),
                            el('span', { fontSize: '14px', fontWeight: 600, color: '#059669' }, `-${ctx.money(ctx.receipt.discount)}`),
                          ]),
                        ]
                      : []),
                    el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }, [
                      el('span', { fontSize: '15px', fontWeight: 700, color: '#0F172A' }, 'TOTAL'),
                      el('span', { fontSize: '23px', fontWeight: 700, color: '#0F172A' }, ctx.money(ctx.receipt.total)),
                    ]),
                    ...(ctx.isPartialOrUnpaid
                      ? [
                          el('div', { display: 'flex', height: '1px', backgroundColor: '#94A3B8', marginTop: '8px', marginBottom: '6px' }),
                          el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
                            el('span', { fontSize: '14px', fontWeight: 600, color: '#065F46' }, 'Paid'),
                            el('span', { fontSize: '15px', fontWeight: 700, color: '#059669' }, ctx.money(ctx.receipt.amountPaid)),
                          ]),
                          el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between' }, [
                            el('span', { fontSize: '14px', fontWeight: 700, color: ctx.status.color }, 'Balance'),
                            el('span', { fontSize: '16px', fontWeight: 700, color: ctx.status.color }, ctx.money(ctx.receipt.balanceDue)),
                          ]),
                        ]
                      : []),
                  ]
                ),
              ]
            ),
            ...(bankNode ? [bankNode] : []),
            // Authorized Signature / Stamp Box + QR Code
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: '22px' },
              [
                el('div', { display: 'flex', flexDirection: 'column', flexGrow: 1, paddingRight: '20px' }, [
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'flex-end',
                      height: '86px',
                      width: '320px',
                      border: '1.5px solid #334155',
                      padding: '8px 12px',
                      backgroundColor: '#FFFFFF',
                    },
                    [
                      ...(ctx.business.signatureImage
                        ? [
                            img(ctx.business.signatureImage, 220, 44, {
                              width: '220px',
                              height: '44px',
                              objectFit: 'contain',
                              objectPosition: 'left bottom',
                              marginBottom: '3px',
                            }),
                          ]
                        : ctx.business.signatureText?.trim()
                        ? [
                            el(
                              'span',
                              {
                                fontFamily: 'SignatureScript, CurrencySans, CurrencyFallback, Inter',
                                fontStyle: 'italic',
                                fontSize: '26px',
                                fontWeight: 400,
                                color: '#0F172A',
                                lineHeight: 1.05,
                                marginBottom: '3px',
                                whiteSpace: 'nowrap',
                              },
                              ctx.business.signatureText.trim()
                            ),
                          ]
                        : []),
                      el('div', { display: 'flex', height: '1px', backgroundColor: '#0F172A', marginBottom: '6px' }),
                      el(
                        'span',
                        { fontSize: '12px', fontWeight: 700, color: '#334155', letterSpacing: '0.04em' },
                        ctx.business.signatureImage || ctx.business.signatureText?.trim()
                          ? 'Authorized Signature'
                          : 'Authorized Signature / Stamp'
                      ),
                    ]
                  ),
                  el('span', { fontSize: '13px', color: '#475569', marginTop: '8px' }, ctx.footerNoteText),
                ]),
                buildQrBox(ctx.qrDataUri, 88),
              ]
            ),
            ...(wmNode ? [wmNode] : []),
          ]
        ),
      ]
    ),
  };
}

/**
 * 4. `thermal` (80mm POS / Thermal Slip):
 * High-contrast monochrome receipt-paper layout mimicking a Moniepoint / POS
 * thermal printout with dashed dividers, crisp aligned rows, bold totals, and bottom QR.
 */
function buildThermalLayout(ctx: RenderContext): { vnode: VNode; width: number; background: string } {
  const dashedLine = (mt = 10, mb = 10) =>
    el('div', {
      display: 'flex',
      justifyContent: 'center',
      overflow: 'hidden',
      color: '#0F172A',
      fontSize: '13px',
      letterSpacing: '0.08em',
      marginTop: `${mt}px`,
      marginBottom: `${mb}px`,
    }, '----------------------------------------------------');

  const bankNode = buildBankDetailsBlock(ctx, true);

  return {
    width: 600,
    background: '#E5E7EB',
    vnode: el(
      'div',
      {
        display: 'flex',
        flexDirection: 'column',
        width: '600px',
        padding: '28px',
        backgroundColor: '#E5E7EB',
        fontFamily: 'CurrencySans, CurrencyFallback, Inter',
      },
      [
        el(
          'div',
          {
            display: 'flex',
            flexDirection: 'column',
            backgroundColor: '#FFFFFF',
            border: '1px solid #CBD5E1',
            padding: '28px 26px',
            color: '#000000',
          },
          [
            el('div', { display: 'flex', flexDirection: 'column', alignItems: 'center' }, [
              el('span', { fontSize: '24px', fontWeight: 700, color: '#000000', textAlign: 'center' }, (ctx.business.name || 'MERCHANT').toUpperCase()),
              ctx.business.address
                ? el('span', { fontSize: '13px', color: '#111827', marginTop: '4px', textAlign: 'center' }, ctx.business.address)
                : null,
              ctx.business.displayPhone
                ? el('span', { fontSize: '13px', color: '#111827', marginTop: '2px' }, `TEL: ${ctx.business.displayPhone}`)
                : null,
              el(
                'div',
                { display: 'flex', marginTop: '10px', padding: '4px 12px', border: '2px solid #000000' },
                el('span', { fontSize: '14px', fontWeight: 700, color: '#000000', letterSpacing: '0.1em' }, ctx.status.label)
              ),
            ]),
            dashedLine(14, 10),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
              el('span', { fontSize: '13px', color: '#111827' }, 'RECEIPT NO:'),
              el('span', { fontSize: '13px', fontWeight: 700, color: '#000000' }, ctx.receipt.receiptNumber),
            ]),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
              el('span', { fontSize: '13px', color: '#111827' }, 'DATE:'),
              el('span', { fontSize: '13px', color: '#000000' }, ctx.dateLabel),
            ]),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
              el('span', { fontSize: '13px', color: '#111827' }, 'CUSTOMER:'),
              el('span', { fontSize: '13px', fontWeight: 700, color: '#000000' }, ctx.receipt.customerName),
            ]),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between' }, [
              el('span', { fontSize: '13px', color: '#111827' }, 'CHANNEL:'),
              el('span', { fontSize: '13px', fontWeight: 700, color: '#000000' }, ctx.receipt.paymentMethod.toUpperCase()),
            ]),
            dashedLine(12, 8),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '8px' }, [
              el('span', { fontSize: '12px', fontWeight: 700, color: '#000000' }, 'ITEM / QTY'),
              el('span', { fontSize: '12px', fontWeight: 700, color: '#000000' }, 'AMOUNT'),
            ]),
            ...ctx.receipt.items.map((item) =>
              el(
                'div',
                { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' },
                [
                  el('div', { display: 'flex', flexDirection: 'column', maxWidth: '340px' }, [
                    el('span', { fontSize: '14px', fontWeight: 700, color: '#000000' }, item.name),
                    el('span', { fontSize: '12px', color: '#374151', marginTop: '2px' }, `${item.quantity} x ${ctx.money(item.unitPrice)}`),
                  ]),
                  el('span', { fontSize: '14px', fontWeight: 700, color: '#000000', whiteSpace: 'nowrap' }, ctx.money(item.lineTotal)),
                ]
              )
            ),
            dashedLine(8, 8),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
              el('span', { fontSize: '13px', color: '#111827' }, 'SUBTOTAL'),
              el('span', { fontSize: '13px', color: '#000000' }, ctx.money(ctx.receipt.subtotal)),
            ]),
            ...(ctx.receipt.deliveryFee > 0
              ? [
                  el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
                    el('span', { fontSize: '13px', color: '#111827' }, 'DELIVERY'),
                    el('span', { fontSize: '13px', color: '#000000' }, ctx.money(ctx.receipt.deliveryFee)),
                  ]),
                ]
              : []),
            ...(ctx.receipt.discount > 0
              ? [
                  el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginBottom: '4px' }, [
                    el('span', { fontSize: '13px', color: '#111827' }, 'DISCOUNT'),
                    el('span', { fontSize: '13px', color: '#000000' }, `-${ctx.money(ctx.receipt.discount)}`),
                  ]),
                ]
              : []),
            el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: '8px' }, [
              el('span', { fontSize: '19px', fontWeight: 700, color: '#000000' }, 'TOTAL'),
              el('span', { fontSize: '23px', fontWeight: 700, color: '#000000' }, ctx.money(ctx.receipt.total)),
            ]),
            ...(ctx.isPartialOrUnpaid
              ? [
                  el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginTop: '6px' }, [
                    el('span', { fontSize: '14px', fontWeight: 700, color: '#111827' }, 'AMT PAID'),
                    el('span', { fontSize: '14px', fontWeight: 700, color: '#000000' }, ctx.money(ctx.receipt.amountPaid)),
                  ]),
                  el('div', { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', marginTop: '3px' }, [
                    el('span', { fontSize: '15px', fontWeight: 700, color: '#000000' }, 'BAL DUE'),
                    el('span', { fontSize: '15px', fontWeight: 700, color: '#000000' }, ctx.money(ctx.receipt.balanceDue)),
                  ]),
                ]
              : []),
            ...(bankNode ? [bankNode] : []),
            dashedLine(14, 12),
            (() => {
              const sigNode = buildSignatureBlock(ctx, {
                width: 190,
                maxImgHeight: 42,
                fontSize: 22,
                color: '#000000',
                labelColor: '#111827',
                lineColor: '#000000',
                align: 'center',
              });
              if (sigNode) {
                return el('div', { display: 'flex', flexDirection: 'column', alignItems: 'center' }, [
                  el(
                    'div',
                    {
                      display: 'flex',
                      flexDirection: 'row',
                      justifyContent: 'space-between',
                      alignItems: 'flex-end',
                      width: '100%',
                      gap: '16px',
                      marginBottom: '8px',
                    },
                    [sigNode, buildQrBox(ctx.qrDataUri, 92)]
                  ),
                  el('span', { fontSize: '12px', fontWeight: 700, color: '#000000', marginTop: '4px' }, `REF: ${ctx.receipt.receiptNumber}`),
                  el('span', { fontSize: '12px', color: '#374151', marginTop: '4px', textAlign: 'center' }, ctx.footerNoteText),
                  ctx.receipt.showWatermark
                    ? el('span', { fontSize: '11px', color: '#4B5563', marginTop: '10px', letterSpacing: '0.04em' }, `*** Powered by ${config.platformName} ***`)
                    : null,
                ].filter(Boolean));
              }
              return el('div', { display: 'flex', flexDirection: 'column', alignItems: 'center' }, [
                buildQrBox(ctx.qrDataUri, 96),
                el('span', { fontSize: '12px', fontWeight: 700, color: '#000000', marginTop: '8px' }, `REF: ${ctx.receipt.receiptNumber}`),
                el('span', { fontSize: '12px', color: '#374151', marginTop: '4px', textAlign: 'center' }, ctx.footerNoteText),
                ctx.receipt.showWatermark
                  ? el('span', { fontSize: '11px', color: '#4B5563', marginTop: '10px', letterSpacing: '0.04em' }, `*** Powered by ${config.platformName} ***`)
                  : null,
              ].filter(Boolean));
            })(),
          ]
        ),
      ]
    ),
  };
}

/**
 * 5. `custom_bg` (Custom Uploaded Letterhead Background):
 * Renders the vendor's compressed `customTemplateBg` image full-bleed behind
 * a clean frosted/semi-translucent content overlay. Falls back to `modern` if null.
 */
function buildCustomBgLayout(ctx: RenderContext): { vnode: VNode; width: number; background: string } {
  if (!ctx.business.customTemplateBg) {
    return buildModernLayout(ctx);
  }
  const bankNode = buildBankDetailsBlock(ctx);
  const wmNode = buildWatermark(ctx);

  // The uploaded artwork is treated as the client's branded template/header.
  // It is shown COMPLETE (contained, never cropped) in its own zone, and the
  // live receipt data renders on a plain white sheet below it — so a client
  // upload that already contains a formal receipt design can never overlap or
  // double-render against the dynamic content (the previous absolute
  // full-bleed + translucent overlay caused the "noisy receipt" complaint).
  const dims = dataUriDimensions(ctx.business.customTemplateBg);
  const headerHeight = dims
    ? Math.max(150, Math.min(430, Math.round((760 * dims.height) / dims.width)))
    : 300;

  return {
    width: 760,
    background: '#FFFFFF',
    vnode: el(
      'div',
      {
        display: 'flex',
        flexDirection: 'column',
        width: '760px',
        backgroundColor: '#FFFFFF',
        fontFamily: 'Inter, CurrencySans, CurrencyFallback',
        overflow: 'hidden',
      },
      [
        // Client template artwork — fully visible, contained, centered.
        el(
          'div',
          {
            width: '760px',
            height: `${headerHeight}px`,
            backgroundColor: '#F8FAFC',
            borderBottom: '1px solid #E2E8F0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          },
          [
            img(ctx.business.customTemplateBg, 760, headerHeight, {
              width: '760px',
              height: `${headerHeight}px`,
              objectFit: 'contain',
            }),
          ]
        ),
        // Live receipt content on a clean white sheet (no overlap with artwork).
        el(
          'div',
          {
            display: 'flex',
            flexDirection: 'column',
            position: 'relative',
            padding: '30px 36px 34px 36px',
            backgroundColor: '#FFFFFF',
          },
          [
            el(
              'div',
              { display: 'flex', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
              [
                el('div', { display: 'flex', flexDirection: 'column', maxWidth: '470px' }, [
                  el('span', { fontSize: '26px', fontWeight: 700, color: '#0F172A' }, ctx.business.name || 'My Business'),
                  ctx.business.displayPhone
                    ? el('span', { fontSize: '14px', color: '#334155', marginTop: '4px' }, ctx.business.displayPhone)
                    : null,
                  ctx.business.address
                    ? el('span', { fontSize: '13px', color: '#475569', marginTop: '2px' }, ctx.business.address)
                    : null,
                ].filter(Boolean)),
                buildStatusBadge(ctx),
              ]
            ),
            el('div', { display: 'flex', height: '1px', backgroundColor: 'rgba(15, 23, 42, 0.14)', marginTop: '18px', marginBottom: '16px' }),
            buildMetadataGrid(ctx),
            buildItemTableHeader(),
            el('div', { display: 'flex', flexDirection: 'column' }, buildItemRows(ctx, '1px dashed rgba(100,116,139,0.45)')),
            el('div', { display: 'flex', height: '1px', backgroundColor: 'rgba(15, 23, 42, 0.14)', marginTop: '12px', marginBottom: '14px' }),
            el('div', { display: 'flex', flexDirection: 'column' }, [...buildSummaryLines(ctx), buildTotalsBox(ctx)]),
            ...(bankNode ? [bankNode] : []),
            buildQrFooter(ctx),
            ...(wmNode ? [wmNode] : []),
          ]
        ),
      ]
    ),
  };
}

function selectTemplateLayout(
  templateKey: TemplateKey,
  ctx: RenderContext
): { vnode: VNode; width: number; background: string } {
  switch (templateKey) {
    case 'banner':
      return buildBannerLayout(ctx);
    case 'booklet':
      return buildBookletLayout(ctx);
    case 'thermal':
      return buildThermalLayout(ctx);
    case 'custom_bg':
      return ctx.business.customTemplateBg ? buildCustomBgLayout(ctx) : buildModernLayout(ctx);
    case 'modern':
    default:
      return buildModernLayout(ctx);
  }
}

// Phase 4 memory guardrail: cap concurrent Satori + Resvg renders to prevent OOM on 512MB RAM hosting
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
let peakConcurrentRenders = 0;
const renderQueue: Array<() => void> = [];

export function getRenderConcurrencyStats() {
  return {
    max: MAX_CONCURRENT_RENDERS,
    active: activeRenders,
    queued: renderQueue.length,
    peak: peakConcurrentRenders,
  };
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
  business: Business,
  templateOverride?: TemplateKey
): Promise<Buffer> {
  return withRenderLimit(async () => {
    const fonts = loadFonts();
    const accent = /^#[0-9a-fA-F]{6}$/.test(business.accentColor)
      ? business.accentColor
      : '#0F766E';
    const accentSoft = hexToTint(accent, 0.1);
    // Canonical globally-unique token URL — never the per-business receipt code,
    // which collides across tenants (every merchant can have RCP-0001).
    const verifyUrl = getPublicVerifyTokenUrl(receipt.verifyToken);

    const qrDataUri = await QRCode.toDataURL(verifyUrl, {
      width: 140,
      margin: 1,
      color: { dark: '#0F172A', light: '#FFFFFF' },
      errorCorrectionLevel: 'M',
    });

    const ctx: RenderContext = {
      receipt,
      business,
      accent,
      accentSoft,
      qrDataUri,
      // Prefer the DB-persisted compressed logo (survives ephemeral disks);
      // fall back to the local file for older rows.
      logoDataUri: business.logoData ?? storage.readLogoAsDataUri(business.logoPath),
      money: (amount: number) => formatMoney(amount, receipt.currencySymbol, receipt.currencyCode),
      dateLabel: formatReceiptDate(receipt.createdAt),
      footerNoteText: business.footerNote?.trim() || 'Thank you for your patronage!',
      status: getStatusPalette(receipt, accent, accentSoft),
      isPartialOrUnpaid: receipt.paymentStatus === 'PART_PAID' || receipt.paymentStatus === 'UNPAID',
      showBank:
        (receipt.paymentStatus === 'UNPAID' || receipt.paymentStatus === 'PART_PAID') &&
        hasBankAccount(business),
    };

    const chosenTemplate = templateOverride ?? business.templateKey ?? 'modern';

    // Coordinate-filled client form (cashier-style) uses its own SVG/resvg path.
    // The classic blank form has a fixed 7-row grid; larger orders fall through
    // to the flowing standard layouts so no line items are silently dropped.
    if (chosenTemplate === 'mapped_form' && receipt.items.length <= 7) {
      return renderMappedTemplatePng(receipt, business);
    }

    const { vnode, width, background } = selectTemplateLayout(chosenTemplate, ctx);

    const svg = await satori(vnode as unknown as Parameters<typeof satori>[0], {
      width,
      fonts: fonts.map((f) => ({
        name: f.name,
        data: f.data,
        weight: f.weight,
        style: f.style,
      })),
    });

    const resvg = new Resvg(svg, {
      fitTo: {
        mode: 'width',
        value: chosenTemplate === 'thermal' ? 840 : 1080,
      },
      background,
    });

    return Buffer.from(resvg.render().asPng());
  });
}

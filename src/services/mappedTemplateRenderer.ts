/**
 * Mapped-template ("cashier fill") renderer.
 * ---------------------------------------------------------------------------
 * For client-designed blank forms (e.g. the classic "Receipt" sheet with
 * labeled underlines and an item grid), a calibrated normalized field map
 * places live receipt values at fixed coordinates on top of the uploaded
 * artwork — exactly like a human cashier filling the blanks.
 *
 * Coordinates are normalized fractions of the reference form (489×693), so
 * the same map works at any output resolution. Text is emitted as SVG and
 * rasterized with the same resvg engine used elsewhere (no Chromium).
 */
import path from 'node:path';
import QRCode from 'qrcode';
import { Resvg } from '@resvg/resvg-js';
import { getPublicVerifyUrl } from '../commerce/index.js';
import type { Business, Receipt } from '../types.js';
import { formatMoney } from '../utils/currency.js';
import { hexHashDistance, imageDHash } from './templateImage.js';

interface Field {
  x: number;
  y: number;
  size: number; // font size in reference-form pixels (width = 489)
  weight?: 400 | 700;
  anchor?: 'start' | 'middle' | 'end';
}

export interface TemplateFieldMap {
  referenceWidth: number;
  referenceHeight: number;
  receiptNo: Field;
  receiptDate: Field;
  fromName: Field;
  fromAddr1: Field;
  fromAddr2: Field;
  customerName: Field;
  customerPhone: Field;
  table: {
    descX: number;
    qtyX: number;
    priceX: number;
    totalX: number;
    firstBaselineY: number;
    rowStepY: number;
    maxRows: number;
    descSize: number;
    numSize: number;
    descMaxChars: number;
  };
  subtotal: Field;
  discount: Field;
  total: Field;
  notesX: number;
  notesFirstY: number;
  notesStepY: number;
  notesSize: number;
  notesMaxLines: number;
}

export interface MappedTemplateProfile {
  id: string;
  label: string;
  referenceWidth: number;
  referenceHeight: number;
  /** dHash of the canonical blank form image. */
  dhash: string;
  /** Max 64-bit hamming distance accepted as "same form". */
  dhashThreshold: number;
  /** Allowed aspect-ratio deviation (fraction). */
  aspectTolerance: number;
  map: TemplateFieldMap;
}

// Coordinates measured from the form's actual rule lines (pixel scan of
// assets/templates/classic-receipt-form.jpg, 489×693). Baselines sit ~3-4px
// above each underline so typed values rest naturally on the line.
export const CLASSIC_FORM_MAP: TemplateFieldMap = {
  referenceWidth: 489,
  referenceHeight: 693,
  receiptNo: { x: 0.2, y: 0.145, size: 12.5, weight: 700 },
  receiptDate: { x: 0.2, y: 0.191, size: 12 },
  fromName: { x: 0.636, y: 0.125, size: 12.5, weight: 700 },
  fromAddr1: { x: 0.648, y: 0.162, size: 11.5 },
  fromAddr2: { x: 0.558, y: 0.198, size: 11.5 },
  customerName: { x: 0.119, y: 0.344, size: 12.5 },
  customerPhone: { x: 0.628, y: 0.462, size: 11.5 },
  table: {
    descX: 0.059,
    qtyX: 0.64,
    priceX: 0.8,
    totalX: 0.945,
    firstBaselineY: 0.557,
    rowStepY: 0.039,
    maxRows: 7,
    descSize: 11.5,
    numSize: 11,
    descMaxChars: 38,
  },
  subtotal: { x: 0.945, y: 0.855, size: 12, anchor: 'end' },
  discount: { x: 0.945, y: 0.929, size: 12, anchor: 'end' },
  total: { x: 0.945, y: 0.962, size: 13, weight: 700, anchor: 'end' },
  notesX: 0.055,
  notesFirstY: 0.884,
  notesStepY: 0.023,
  notesSize: 10.5,
  notesMaxLines: 4,
};

// Cashier-handwriting face for filled values; Liberation/DejaVu remain as
// fallbacks (DejaVu supplies the ₦ glyph if the hand face lacks it).
const FILL_FONT = "'Patrick Hand', 'Liberation Sans', 'DejaVu Sans', sans-serif";

export const CLASSIC_RECEIPT_FORM_PROFILE: MappedTemplateProfile = {
  id: 'classic-receipt-form-v1',
  label: 'Classic Receipt Form',
  referenceWidth: 489,
  referenceHeight: 693,
  dhash: '8080000000020004',
  dhashThreshold: 12,
  aspectTolerance: 0.08,
  map: CLASSIC_FORM_MAP,
};

const PROFILES: MappedTemplateProfile[] = [CLASSIC_RECEIPT_FORM_PROFILE];

export function getTemplateProfile(id: string | null | undefined): MappedTemplateProfile {
  return PROFILES.find((p) => p.id === id) ?? CLASSIC_RECEIPT_FORM_PROFILE;
}

/**
 * Recognizes a known blank form from its uploaded image fingerprint.
 * Returns the matching profile, or null when the artwork is an arbitrary
 * design (the caller then uses the safe letterhead layout).
 */
export function matchTemplateProfile(
  dataUri: string,
  dimensions: { width: number; height: number } | null
): MappedTemplateProfile | null {
  const hash = imageDHash(dataUri);
  for (const profile of PROFILES) {
    if (dimensions) {
      const aspect = dimensions.width / dimensions.height;
      const referenceAspect = profile.referenceWidth / profile.referenceHeight;
      if (Math.abs(aspect - referenceAspect) / referenceAspect > profile.aspectTolerance) continue;
    }
    if (!hash) continue;
    if (hexHashDistance(hash, profile.dhash) <= profile.dhashThreshold) return profile;
  }
  return null;
}

function escapeXml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapLines(text: string, maxChars: number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'Africa/Lagos',
    });
  } catch {
    return '';
  }
}

/**
 * Renders a receipt by filling the business's uploaded form image at the
 * profile's calibrated coordinates.
 */
export async function renderMappedTemplatePng(
  receipt: Receipt,
  business: Business,
  explicitMap?: TemplateFieldMap | null
): Promise<Buffer> {
  const background = business.customTemplateBg;
  if (!background) throw new Error('Mapped template requires a customTemplateBg image');

  // Resolution order: explicitly supplied map (AI-generated/preview) ->
  // map persisted on the business -> built-in classic form profile.
  const map: TemplateFieldMap =
    explicitMap ??
    (business.templateFieldMap as unknown as TemplateFieldMap | null | undefined) ??
    CLASSIC_RECEIPT_FORM_PROFILE.map;
  const RW = map.referenceWidth;
  const RH = map.referenceHeight;
  // Output at ~1080 px wide like the other receipt templates.
  const scale = 1080 / RW;
  const outW = Math.round(RW * scale);
  const outH = Math.round(RH * scale);

  const money = (n: number) => formatMoney(n, receipt.currencySymbol, receipt.currencyCode);
  const parts: string[] = [];

  const field = (f: Field, value: string) => {
    if (value === '' || value === null || value === undefined) return;
    parts.push(
      `<text x="${(f.x * RW).toFixed(1)}" y="${(f.y * RH).toFixed(1)}" ` +
        `font-family="${FILL_FONT}" font-size="${f.size}" ` +
        `font-weight="400" text-anchor="${f.anchor ?? 'start'}" fill="#111">${escapeXml(value)}</text>`
    );
  };

  // Header
  field(map.receiptNo, receipt.receiptNumber);
  field(map.receiptDate, formatDate(receipt.createdAt));
  field(map.fromName, business.name || '');
  const addressLines = wrapLines(business.address || '', 26).slice(0, 2);
  field(map.fromAddr1, addressLines[0] ?? '');
  field(map.fromAddr2, addressLines[1] ?? '');

  // Customer
  field(map.customerName, receipt.customerName || '');
  field(map.customerPhone, receipt.customerPhone || '');

  // Item rows (the classic form has a fixed 7-row grid).
  const rows = receipt.items.slice(0, map.table.maxRows);
  rows.forEach((item, i) => {
    const y = map.table.firstBaselineY + i * map.table.rowStepY;
    const desc =
      item.name.length > map.table.descMaxChars
        ? item.name.slice(0, map.table.descMaxChars - 1) + '…'
        : item.name;
    parts.push(
      `<text x="${(map.table.descX * RW).toFixed(1)}" y="${(y * RH).toFixed(1)}" font-family="${FILL_FONT}" font-size="${map.table.descSize}" fill="#111">${escapeXml(desc)}</text>`
    );
    parts.push(
      `<text x="${(map.table.qtyX * RW).toFixed(1)}" y="${(y * RH).toFixed(1)}" font-family="${FILL_FONT}" font-size="${map.table.numSize}" text-anchor="middle" fill="#111">${escapeXml(item.quantity)}</text>`
    );
    parts.push(
      `<text x="${(map.table.priceX * RW).toFixed(1)}" y="${(y * RH).toFixed(1)}" font-family="${FILL_FONT}" font-size="${map.table.numSize}" text-anchor="end" fill="#111">${escapeXml(money(item.unitPrice))}</text>`
    );
    parts.push(
      `<text x="${(map.table.totalX * RW).toFixed(1)}" y="${(y * RH).toFixed(1)}" font-family="${FILL_FONT}" font-size="${map.table.numSize}" text-anchor="end" fill="#111">${escapeXml(money(item.lineTotal))}</text>`
    );
  });

  // Totals
  field(map.subtotal, money(receipt.subtotal));
  if (receipt.discount > 0) field(map.discount, '-' + money(receipt.discount));
  field(map.total, money(receipt.total));

  // Notes box: footer + payment status + verification code.
  const notes: string[] = [];
  if (business.footerNote) notes.push(...wrapLines(business.footerNote, 28).slice(0, 2));
  if (receipt.paymentStatus === 'PART_PAID') {
    notes.push(`Part paid ${money(receipt.amountPaid)} · Bal ${money(receipt.balanceDue)}`);
  } else if (receipt.paymentStatus === 'UNPAID') {
    notes.push(`UNPAID · Balance ${money(receipt.balanceDue)}`);
  }
  notes.push(`Scan QR to verify: ${receipt.receiptNumber}`);
  notes
    .slice(0, map.notesMaxLines)
    .forEach((line, i) => {
      const y = map.notesFirstY + i * map.notesStepY;
      parts.push(
        `<text x="${(map.notesX * RW).toFixed(1)}" y="${(y * RH).toFixed(1)}" font-family="${FILL_FONT}" font-size="${map.notesSize}" fill="#111">${escapeXml(line)}</text>`
      );
    });

  // Verification QR occupies the empty center gap between the Notes box
  // (ends x≈198) and the totals labels (start x≈255), above the value box.
  const verifyUrl = getPublicVerifyUrl(receipt.receiptNumber);
  const qrDataUri = await QRCode.toDataURL(verifyUrl, {
    width: 320,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  parts.push(
    `<text x="${(227).toFixed(1)}" y="${(590).toFixed(1)}" font-family="Liberation Sans, sans-serif" font-size="7.5" font-weight="700" text-anchor="middle" fill="#334155">SCAN</text>`
  );
  parts.push(`<image href="${qrDataUri}" x="201" y="595" width="52" height="52"/>`);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${RW} ${RH}">` +
    `<image href="${background}" x="0" y="0" width="${RW}" height="${RH}"/>` +
    parts.join('') +
    `</svg>`;

  const fontsDir = path.resolve(process.cwd(), 'assets/fonts');
  const resvg = new Resvg(svg, {
    font: {
      fontFiles: [
        path.join(fontsDir, 'PatrickHand-Regular.ttf'),
        path.join(fontsDir, 'DejaVuSans.ttf'),
        path.join(fontsDir, 'DejaVuSans-Bold.ttf'),
        path.join(fontsDir, 'LiberationSans-Regular.ttf'),
        path.join(fontsDir, 'LiberationSans-Bold.ttf'),
      ],
      loadSystemFonts: false,
      defaultFontFamily: 'DejaVu Sans',
    },
  });
  return Buffer.from(resvg.render().asPng());
}

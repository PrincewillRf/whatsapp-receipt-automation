import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const logosDir = path.join(config.dataDir, 'logos');
const receiptsDir = path.join(config.dataDir, 'receipts');

function ensureDirs(): void {
  fs.mkdirSync(logosDir, { recursive: true });
  fs.mkdirSync(receiptsDir, { recursive: true });
}

function safeExtFromMime(mimeType = 'image/png'): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('svg')) return '.svg';
  return '.png';
}

function mimeFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml';
  return 'image/png';
}

export const storage = {
  saveLogo(businessId: string, buffer: Buffer, mimeType = 'image/png'): string {
    ensureDirs();
    const ext = safeExtFromMime(mimeType);
    const filename = `${businessId}-${Date.now()}${ext}`;
    const fullPath = path.join(logosDir, filename);
    fs.writeFileSync(fullPath, buffer);
    return fullPath;
  },

  readLogoAsDataUri(logoPath: string | null): string | null {
    if (!logoPath) return null;
    try {
      if (!fs.existsSync(logoPath)) return null;
      const buf = fs.readFileSync(logoPath);
      const mime = mimeFromExt(logoPath);
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  },

  saveReceiptPng(receiptId: string, buffer: Buffer): string {
    ensureDirs();
    const fullPath = path.join(receiptsDir, `${receiptId}.png`);
    fs.writeFileSync(fullPath, buffer);
    return fullPath;
  },

  readReceiptPng(imagePath: string | null): Buffer | null {
    if (!imagePath) return null;
    try {
      if (!fs.existsSync(imagePath)) return null;
      return fs.readFileSync(imagePath);
    } catch {
      return null;
    }
  },
};

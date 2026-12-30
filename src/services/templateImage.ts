import { Resvg } from '@resvg/resvg-js';

export const MAX_TEMPLATE_WIDTH = 1080;
export const MAX_TEMPLATE_BYTES = 150 * 1024; // ~150 KB target for 512MB RAM & DB efficiency

export interface CompressedTemplateResult {
  dataUri: string;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
}

function normalizeMime(mimeType?: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'image/jpeg';
  if (lower.includes('webp')) return 'image/webp';
  return 'image/png';
}

function readPngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function readJpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    offset += 2 + segLen;
  }
  return null;
}

function detectImageSize(buf: Buffer): { width: number; height: number } | null {
  return readPngSize(buf) ?? readJpegSize(buf);
}

function detectMimeFromBuffer(buf: Buffer, fallbackMime: string): string {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    return 'image/jpeg';
  }
  return normalizeMime(fallbackMime);
}

/**
 * Resizes/compresses an uploaded custom receipt background image to max 1080px width
 * and targets <= ~150 KB using @resvg/resvg-js (zero headless browser, 512MB RAM safe).
 */
export function compressTemplateBackground(
  rawBuffer: Buffer,
  mimeType = 'image/png'
): CompressedTemplateResult {
  if (!rawBuffer || rawBuffer.length === 0) {
    throw new Error('Uploaded image is empty.');
  }

  const detectedMime = detectMimeFromBuffer(rawBuffer, mimeType);
  const size = detectImageSize(rawBuffer) ?? { width: 760, height: 1080 };
  const safeWidth = Math.max(1, size.width);
  const safeHeight = Math.max(1, size.height);
  const aspectRatio = safeHeight / safeWidth;

  // Fast path: already PNG/JPEG, <= 1080px wide, and <= ~150 KB
  if (
    (detectedMime === 'image/png' || detectedMime === 'image/jpeg') &&
    safeWidth <= MAX_TEMPLATE_WIDTH &&
    rawBuffer.length <= MAX_TEMPLATE_BYTES
  ) {
    return {
      dataUri: `data:${detectedMime};base64,${rawBuffer.toString('base64')}`,
      mimeType: detectedMime,
      bytes: rawBuffer.length,
      width: safeWidth,
      height: safeHeight,
    };
  }

  const sourceDataUri = `data:${detectedMime};base64,${rawBuffer.toString('base64')}`;
  const candidateWidths = [1080, 900, 760, 640, 520, 420, 340].filter(
    (w) => w <= Math.max(340, Math.min(safeWidth, MAX_TEMPLATE_WIDTH))
  );
  const widths = candidateWidths.length > 0 ? candidateWidths : [Math.min(safeWidth, MAX_TEMPLATE_WIDTH)];

  let bestBuf: Buffer | null = null;
  let bestWidth = safeWidth;
  let bestHeight = safeHeight;

  for (const targetWidth of widths) {
    const targetHeight = Math.max(1, Math.round(targetWidth * aspectRatio));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${targetWidth}" height="${targetHeight}" viewBox="0 0 ${targetWidth} ${targetHeight}"><rect width="100%" height="100%" fill="#FFFFFF"/><image href="${sourceDataUri}" width="${targetWidth}" height="${targetHeight}" preserveAspectRatio="xMidYMid slice"/></svg>`;
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: targetWidth },
      background: '#FFFFFF',
    });
    const rendered = Buffer.from(resvg.render().asPng());

    if (!bestBuf || rendered.length < bestBuf.length) {
      bestBuf = rendered;
      bestWidth = targetWidth;
      bestHeight = targetHeight;
    }
    if (rendered.length <= MAX_TEMPLATE_BYTES) {
      break;
    }
  }

  if (!bestBuf) {
    throw new Error('Could not process the uploaded template image. Please send a PNG or JPG image.');
  }

  return {
    dataUri: `data:image/png;base64,${bestBuf.toString('base64')}`,
    mimeType: 'image/png',
    bytes: bestBuf.length,
    width: bestWidth,
    height: bestHeight,
  };
}

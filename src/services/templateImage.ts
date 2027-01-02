import zlib from 'node:zlib';
import { Resvg } from '@resvg/resvg-js';

export const MAX_TEMPLATE_WIDTH = 1080;
export const MAX_TEMPLATE_BYTES = 150 * 1024; // ~150 KB target for 512MB RAM & DB efficiency
export const MAX_SIGNATURE_WIDTH = 400;
export const MAX_SIGNATURE_BYTES = 30 * 1024; // ~30 KB target for crisp lightweight transparent PNG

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

/** Reads pixel dimensions from a `data:image/...;base64,` URI (PNG/JPEG). */
export function dataUriDimensions(dataUri: string): { width: number; height: number } | null {
  const match = /^data:[^;]+;base64,([\s\S]+)$/.exec(dataUri);
  if (!match) return null;
  try {
    return detectImageSize(Buffer.from(match[1].replace(/\s/g, ''), 'base64'));
  } catch {
    return null;
  }
}

/**
 * Computes a 64-bit difference hash (dHash) as 16 hex chars.
 * The image is rasterized to a (size+1)×size grayscale grid and adjacent
 * horizontal pixels are compared. Robust to resize/recompress/format changes,
 * which lets us recognize the same blank form template across uploads.
 */
export function imageDHash(dataUri: string, size = 8): string | null {
  try {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size + 1}" height="${size}" viewBox="0 0 ${size + 1} ${size}"><image href="${dataUri}" x="0" y="0" width="${size + 1}" height="${size}" preserveAspectRatio="none"/></svg>`;
    const rendered = new Resvg(svg).render();
    const px = rendered.pixels;
    const w = rendered.width;
    const gray = (x: number, y: number): number => {
      const i = (y * w + x) * 4;
      return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    };
    let bits = '';
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        bits += gray(x, y) > gray(x + 1, y) ? '1' : '0';
      }
    }
    let hex = '';
    for (let i = 0; i < 64; i += 4) {
      hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    }
    return hex.padStart(16, '0');
  } catch {
    return null;
  }
}

/** Hamming distance between two equal-length hex hashes (0 = identical). */
export function hexHashDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 64;
  let distance = 0;
  for (let i = 0; i < a.length; i += 1) {
    distance += (parseInt(a[i], 16) ^ parseInt(b[i], 16)).toString(2).replace(/0/g, '').length;
  }
  return distance;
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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOut + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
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

/**
 * Resizes an uploaded signature photo to max 400px wide, removes near-white / light paper
 * background pixels (alpha = 0), preserves dark ink strokes with clean anti-aliased edges,
 * crops excess blank margins, and outputs a crisp transparent PNG data URI (<= ~30 KB).
 */
export function processSignatureImage(
  rawBuffer: Buffer,
  mimeType = 'image/png'
): CompressedTemplateResult {
  if (!rawBuffer || rawBuffer.length === 0) {
    throw new Error('Uploaded signature image is empty.');
  }

  const detectedMime = detectMimeFromBuffer(rawBuffer, mimeType);
  const size = detectImageSize(rawBuffer) ?? { width: MAX_SIGNATURE_WIDTH, height: 160 };
  const safeWidth = Math.max(1, size.width);
  const safeHeight = Math.max(1, size.height);
  const aspectRatio = safeHeight / safeWidth;
  const sourceDataUri = `data:${detectedMime};base64,${rawBuffer.toString('base64')}`;

  const candidateWidths = [MAX_SIGNATURE_WIDTH, 320, 260, 200].filter(
    (w) => w <= Math.max(200, Math.min(safeWidth, MAX_SIGNATURE_WIDTH))
  );
  const widths = candidateWidths.length > 0 ? candidateWidths : [Math.min(safeWidth, MAX_SIGNATURE_WIDTH)];

  let bestBuf: Buffer | null = null;
  let bestWidth = 0;
  let bestHeight = 0;

  for (const targetWidth of widths) {
    const targetHeight = Math.max(1, Math.round(targetWidth * aspectRatio));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${targetWidth}" height="${targetHeight}" viewBox="0 0 ${targetWidth} ${targetHeight}"><image href="${sourceDataUri}" width="${targetWidth}" height="${targetHeight}" preserveAspectRatio="xMidYMid meet"/></svg>`;
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: targetWidth },
    });
    const rendered = resvg.render();
    const w = rendered.width;
    const h = rendered.height;
    const pixels = new Uint8Array(rendered.pixels);

    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;

    // --- Adaptive paper removal -------------------------------------------------
    // Fixed brightness thresholds fail on real photos: warm/dim paper sits at
    // luminance ~165-205 (below the old 210 cutoff), so the whole sheet stayed
    // as a beige rectangle. Instead estimate THIS photo's paper color from its
    // border pixels and separate ink from paper with an Otsu luminance split.
    const borderR: number[] = [];
    const borderG: number[] = [];
    const borderB: number[] = [];
    const borderLum: number[] = [];
    for (let x = 0; x < w; x += 1) {
      for (const y of [0, h - 1]) {
        const i = (y * w + x) * 4;
        if (pixels[i + 3] < 16) continue;
        borderR.push(pixels[i]);
        borderG.push(pixels[i + 1]);
        borderB.push(pixels[i + 2]);
        borderLum.push(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
      }
    }
    for (let y = 1; y < h - 1; y += 1) {
      for (const x of [0, w - 1]) {
        const i = (y * w + x) * 4;
        if (pixels[i + 3] < 16) continue;
        borderR.push(pixels[i]);
        borderG.push(pixels[i + 1]);
        borderB.push(pixels[i + 2]);
        borderLum.push(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
      }
    }
    const medianOf = (arr: number[], fallback: number): number => {
      if (!arr.length) return fallback;
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const paperR = medianOf(borderR, 250);
    const paperG = medianOf(borderG, 250);
    const paperB = medianOf(borderB, 250);
    const paperLum = medianOf(borderLum, 245);

    // Otsu threshold over luminance splits ink (dark) from paper (bright) for
    // this specific photo instead of assuming pure-white paper.
    const hist = new Uint32Array(256);
    let histTotal = 0;
    let histSum = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] < 16) continue;
      const lum = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
      hist[Math.max(0, Math.min(255, lum))] += 1;
      histTotal += 1;
      histSum += lum;
    }
    let otsuT = 180;
    let bestVar = -1;
    let w0 = 0;
    let sum0 = 0;
    for (let t = 0; t < 256; t += 1) {
      w0 += hist[t];
      if (w0 === 0) continue;
      const w1 = histTotal - w0;
      if (w1 === 0) break;
      sum0 += t * hist[t];
      const m0 = sum0 / w0;
      const m1 = (histSum - sum0) / w1;
      const between = w0 * w1 * (m0 - m1) * (m0 - m1);
      if (between > bestVar) {
        bestVar = between;
        otsuT = t;
      }
    }
    const inkMax = Math.max(90, Math.min(235, otsuT));
    // Pixels at/above this luminance are paper (fully transparent). Anchored to
    // the measured paper brightness so dim/warm sheets are removed too, while
    // never exceeding the old clean-scan cutoff by much.
    const paperFull = Math.max(inkMax + 18, Math.min(paperLum - 6, 215));
    const alphaRange = Math.max(12, paperFull - inkMax);

    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        const a = pixels[i + 3];

        if (a < 16) {
          pixels[i] = 0;
          pixels[i + 1] = 0;
          pixels[i + 2] = 0;
          pixels[i + 3] = 0;
          continue;
        }

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;

        let alpha01: number;
        if (lum >= paperFull) alpha01 = 0;
        else if (lum <= inkMax) alpha01 = 1;
        else {
          const t01 = (paperFull - lum) / alphaRange;
          alpha01 = t01 * t01 * (3 - 2 * t01); // smoothstep feather
        }

        const nextA = Math.round(a * alpha01);
        if (nextA < 28) {
          pixels[i] = 0;
          pixels[i + 1] = 0;
          pixels[i + 2] = 0;
          pixels[i + 3] = 0;
          continue;
        }

        if (alpha01 < 0.999) {
          // Unmix the paper tint from partial edge pixels:
          // observed = alpha*ink + (1-alpha)*paper  =>  ink = (observed-(1-alpha)*paper)/alpha
          const inv = 1 - alpha01;
          pixels[i] = Math.max(0, Math.min(255, Math.round((r - inv * paperR) / alpha01)));
          pixels[i + 1] = Math.max(0, Math.min(255, Math.round((g - inv * paperG) / alpha01)));
          pixels[i + 2] = Math.max(0, Math.min(255, Math.round((b - inv * paperB) / alpha01)));
        }
        pixels[i + 3] = nextA;

        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    let outRgba = pixels;
    let outW = w;
    let outH = h;

    // Trim excess blank margins with a tiny 4px pad when ink pixels are present
    if (maxX >= minX && maxY >= minY) {
      const pad = 4;
      const cx0 = Math.max(0, minX - pad);
      const cy0 = Math.max(0, minY - pad);
      const cx1 = Math.min(w - 1, maxX + pad);
      const cy1 = Math.min(h - 1, maxY + pad);
      outW = cx1 - cx0 + 1;
      outH = cy1 - cy0 + 1;
      outRgba = new Uint8Array(outW * outH * 4);
      for (let y = 0; y < outH; y += 1) {
        const srcStart = ((cy0 + y) * w + cx0) * 4;
        outRgba.set(pixels.subarray(srcStart, srcStart + outW * 4), y * outW * 4);
      }
    }

    const encoded = encodeRgbaToPng(outRgba, outW, outH);
    if (!bestBuf || encoded.length < bestBuf.length) {
      bestBuf = encoded;
      bestWidth = outW;
      bestHeight = outH;
    }
    if (encoded.length <= MAX_SIGNATURE_BYTES) {
      break;
    }
  }

  if (!bestBuf) {
    throw new Error('Could not process signature image. Please send a clear PNG or JPG photo.');
  }

  return {
    dataUri: `data:image/png;base64,${bestBuf.toString('base64')}`,
    mimeType: 'image/png',
    bytes: bestBuf.length,
    width: bestWidth,
    height: bestHeight,
  };
}

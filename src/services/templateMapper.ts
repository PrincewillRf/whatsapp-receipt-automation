/**
 * Automatic field-map generation for arbitrary client receipt forms.
 * ---------------------------------------------------------------------------
 * When an uploaded template is NOT a recognized built-in form, this asks a
 * multimodal model (Gemini free tier or OpenAI vision) to locate the blank
 * writing areas and table grid as normalized boxes. The result is normalized
 * into the same coordinate map shape `mappedTemplateRenderer` consumes, so
 * every later receipt renders deterministically without another AI call.
 *
 * The model is used once per unique template. Any failure / low confidence
 * returns null and the upload flow safely falls back to the clean letterhead
 * layout — a broken or overlapping receipt is never emitted automatically.
 */
import { config } from '../config.js';
import type { TemplateFieldMap } from './mappedTemplateRenderer.js';

interface RawBox {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

interface RawMapping {
  confidence?: number;
  fields?: Partial<Record<
    'receiptNo' | 'receiptDate' | 'fromName' | 'fromAddress' | 'customerName' | 'customerPhone',
    RawBox
  >>;
  table?: {
    descX?: number;
    qtyX?: number;
    priceX?: number;
    totalX?: number;
    firstRowY?: number;
    rowHeight?: number;
    rows?: number;
  };
  totals?: {
    subtotalY?: number;
    discountY?: number;
    totalY?: number;
    valueX?: number;
  };
  notes?: { x?: number; firstY?: number; stepY?: number };
}

export interface GeneratedFieldMap {
  map: TemplateFieldMap;
  confidence: number;
  provider: 'gemini' | 'openai';
}

const PROMPT = `You are mapping a blank printed receipt/invoice FORM image so software can fill its blank fields like a human cashier.
Coordinates MUST be normalized fractions of the image width/height, origin top-left, values between 0 and 1.
For each field give the blank writing AREA as a box {x,y,w,h}: x,y = top-left of the empty line/cell where a value is written (NOT the printed label), w/h approximate.
For the item table give column anchor x fractions (descX = left edge of description text; qtyX = center of QTY column; priceX = RIGHT edge where price numbers end; totalX = RIGHT edge where total numbers end), firstRowY = vertical center of the FIRST empty item row, rowHeight = fraction height of one row, rows = number of empty item rows.
For totals give the baseline-ish y of the Subtotal/Discount/Total value rows and valueX = right edge of the totals value column.
For notes give x and firstY of the first writing line inside the Notes box and stepY line spacing.
Only include fields you can locate confidently. Respond with ONE JSON object, no markdown, exactly this shape:
{"confidence":0.0,"fields":{"receiptNo":{"x":0,"y":0,"w":0.2,"h":0.02},"receiptDate":{},"fromName":{},"fromAddress":{},"customerName":{},"customerPhone":{}},"table":{"descX":0.06,"qtyX":0.64,"priceX":0.8,"totalX":0.94,"firstRowY":0.565,"rowHeight":0.038,"rows":7},"totals":{"subtotalY":0.85,"discountY":0.925,"totalY":0.963,"valueX":0.94},"notes":{"x":0.055,"firstY":0.872,"stepY":0.023}}`;

function clamp01(n: unknown, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.min(1, Math.max(0, v));
}

/** Baseline y for text inside a box (boxes describe the writing area). */
function boxBaseline(b: RawBox | undefined, fallbackY: number): { x: number; y: number } {
  if (!b) return { x: 0.06, y: fallbackY };
  const x = clamp01(b.x, 0.06) + 0.004;
  const y = clamp01(b.y, fallbackY) + clamp01(b.h, 0.02) * 0.72;
  return { x: Math.min(0.96, x), y: Math.min(0.985, y) };
}

function parseModelJson(text: string): RawMapping | null {
  if (!text) return null;
  let cleaned = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  cleaned = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(cleaned) as RawMapping;
  } catch {
    return null;
  }
}

/**
 * Converts the model's boxes into the renderer's field map. Returns null when
 * the mapping is missing the anchors required to render a sane receipt.
 */
export function normalizeVisionMapping(raw: RawMapping): TemplateFieldMap | null {
  const f = raw.fields ?? {};
  const t = raw.table ?? {};
  const totals = raw.totals ?? {};
  const notes = raw.notes ?? {};

  const name = boxBaseline(f.customerName, 0.35);
  const tableFirstY = clamp01(t.firstRowY, 0);
  const totalY = clamp01(totals.totalY, 0);

  // Require the three anchors that make the result recognizably a receipt.
  if (!f.customerName || tableFirstY <= 0 || totalY <= 0) return null;

  const receiptNo = boxBaseline(f.receiptNo, 0.145);
  const receiptDate = boxBaseline(f.receiptDate, 0.191);
  const fromName = boxBaseline(f.fromName, 0.125);
  const fromAddr1 = boxBaseline(f.fromAddress, 0.162);
  const fromAddr2 = { x: clamp01(f.fromAddress?.x, 0.56), y: Math.min(0.985, fromAddr1.y + 0.036) };
  const phone = boxBaseline(f.customerPhone, 0.462);

  const descX = clamp01(t.descX, 0.059);
  const qtyX = clamp01(t.qtyX, 0.64);
  const priceX = clamp01(t.priceX, 0.8);
  const totalX = clamp01(t.totalX, 0.945);
  // Guard against mis-ordered column anchors.
  const columnsSane = descX < qtyX && qtyX < priceX && priceX < totalX;

  return {
    referenceWidth: 489,
    referenceHeight: 693,
    receiptNo: { x: receiptNo.x, y: receiptNo.y, size: 12.5, weight: 700 },
    receiptDate: { x: receiptDate.x, y: receiptDate.y, size: 12 },
    fromName: { x: fromName.x, y: fromName.y, size: 12.5, weight: 700 },
    fromAddr1: { x: fromAddr1.x, y: fromAddr1.y, size: 11.5 },
    fromAddr2: { x: fromAddr2.x, y: fromAddr2.y, size: 11.5 },
    customerName: { x: name.x, y: name.y, size: 12.5 },
    customerPhone: { x: phone.x, y: phone.y, size: 11.5 },
    table: {
      descX: columnsSane ? descX : 0.059,
      qtyX: columnsSane ? qtyX : 0.64,
      priceX: columnsSane ? priceX : 0.8,
      totalX: columnsSane ? totalX : 0.945,
      firstBaselineY: tableFirstY,
      rowStepY: clamp01(t.rowHeight, 0.039) || 0.039,
      maxRows: Math.max(3, Math.min(12, Math.round(t.rows ?? 7))),
      descSize: 11.5,
      numSize: 11,
      descMaxChars: 38,
    },
    subtotal: { x: clamp01(totals.valueX, 0.945), y: clamp01(totals.subtotalY, totalY - 0.108), size: 12, anchor: 'end' },
    discount: { x: clamp01(totals.valueX, 0.945), y: clamp01(totals.discountY, totalY - 0.034), size: 12, anchor: 'end' },
    total: { x: clamp01(totals.valueX, 0.945), y: totalY, size: 13, weight: 700, anchor: 'end' },
    notesX: clamp01(notes.x, 0.055),
    notesFirstY: clamp01(notes.firstY, 0.884),
    notesStepY: clamp01(notes.stepY, 0.023) || 0.023,
    notesSize: 10.5,
    notesMaxLines: 4,
  };
}

async function callGemini(dataUri: string): Promise<string | null> {
  const key = config.vision.geminiApiKey;
  if (!key) return null;
  const match = /^data:image\/([a-zA-Z0-9+]+);base64,(.*)$/s.exec(dataUri);
  if (!match) return null;
  const mime = match[1] === 'jpeg' ? 'image/jpeg' : `image/${match[1]}`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.vision.geminiModel}:generateContent?key=${encodeURIComponent(key)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: mime, data: match[2] } }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
  });
  if (!resp.ok) {
    console.warn('[templateMapper] Gemini vision failed:', resp.status, await resp.text().catch(() => ''));
    return null;
  }
  const json = (await resp.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? null;
}

async function callOpenAiVision(dataUri: string): Promise<string | null> {
  const key = config.openai.apiKey;
  if (!key) return null;
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.openai.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You map receipt form images to strict normalized JSON coordinates.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: PROMPT },
            { type: 'image_url', image_url: { url: dataUri } },
          ],
        },
      ],
    }),
  });
  if (!resp.ok) {
    console.warn('[templateMapper] OpenAI vision failed:', resp.status, await resp.text().catch(() => ''));
    return null;
  }
  const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content ?? null;
}

/**
 * Generates a validated field map for an arbitrary uploaded form.
 * Returns null when no vision provider is configured, the call fails, or the
 * mapping is incomplete — callers then use the safe letterhead layout.
 */
export async function generateFieldMap(
  dataUri: string,
  _dimensions?: { width: number; height: number }
): Promise<GeneratedFieldMap | null> {
  try {
    const provider: 'gemini' | 'openai' = config.vision.geminiApiKey ? 'gemini' : 'openai';
    const rawText = provider === 'gemini' ? await callGemini(dataUri) : await callOpenAiVision(dataUri);
    if (!rawText) return null;
    const raw = parseModelJson(rawText);
    if (!raw) return null;
    const map = normalizeVisionMapping(raw);
    if (!map) {
      console.warn('[templateMapper] vision mapping missing required anchors; falling back to letterhead');
      return null;
    }
    const confidence =
      typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
        ? Math.min(1, Math.max(0, raw.confidence))
        : 0.7;
    if (confidence < 0.55) return null;
    return { map, confidence, provider };
  } catch (err) {
    console.warn('[templateMapper] automatic mapping error:', (err as Error).message);
    return null;
  }
}

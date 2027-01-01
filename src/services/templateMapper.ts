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
Use INTEGER coordinates normalized to a 0..1000 grid of the image: x and width are relative to image width, y and height relative to image height. Origin is top-left. (So a point halfway across and a quarter down is x=500, y=250.)
For each field give the blank writing AREA as a box {x,y,w,h}: x,y = top-left of the empty line/cell where a value is written (NOT the printed label), w/h approximate.
For the item table give column anchor x values (descX = left edge of description text; qtyX = CENTER of QTY column; priceX = RIGHT edge where price numbers end; totalX = RIGHT edge where total numbers end), firstRowY = vertical center of the FIRST empty item row, rowHeight = height of one row, rows = number of empty item rows.
For totals give the y of the Subtotal/Discount/Total value rows and valueX = right edge of the totals value column.
For notes give x and firstY of the first writing line inside the Notes box and stepY line spacing.
Only include fields you can locate confidently. Respond with ONE JSON object, no markdown, exactly this shape:
{"confidence":0.0,"fields":{"receiptNo":{"x":190,"y":133,"w":200,"h":20},"receiptDate":{},"fromName":{},"fromAddress":{},"customerName":{},"customerPhone":{}},"table":{"descX":58,"qtyX":640,"priceX":800,"totalX":942,"firstRowY":560,"rowHeight":38,"rows":7},"totals":{"subtotalY":850,"discountY":925,"totalY":962,"valueX":942},"notes":{"x":55,"firstY":880,"stepY":23}}`;

type Dims = { width?: number; height?: number };

/**
 * Converts one coordinate component to a 0..1 fraction. Vision models return
 * either 0..1 fractions, Gemini-style 0..1000 integers, or occasionally raw
 * pixel values — detect the scale from the value itself.
 */
function scaleX(v: unknown, fallback: number, dims?: Dims): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  let out: number;
  if (n <= 1.5) out = n;
  else if (n <= 1000) out = n / 1000;
  else out = n / (dims?.width ?? 1000);
  return Math.min(1, Math.max(0, out));
}

function scaleY(v: unknown, fallback: number, dims?: Dims): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  let out: number;
  if (n <= 1.5) out = n;
  else if (n <= 1000) out = n / 1000;
  else out = n / (dims?.height ?? 1000);
  return Math.min(1, Math.max(0, out));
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
export function normalizeVisionMapping(raw: RawMapping, dims?: Dims): TemplateFieldMap | null {
  const f = raw.fields ?? {};
  const t = raw.table ?? {};
  const totals = raw.totals ?? {};
  const notes = raw.notes ?? {};

  // Box top-left + ~0.72 of box height ≈ text baseline.
  const box = (b: RawBox | undefined, fbY: number): { x: number; y: number } => {
    if (!b) return { x: 0.06, y: fbY };
    return {
      x: Math.min(0.96, scaleX(b.x, 0.06, dims) + 0.004),
      y: Math.min(0.985, scaleY(b.y, fbY, dims) + scaleY(b.h, 0.02, dims) * 0.72),
    };
  };

  const name = box(f.customerName, 0.35);
  const tableFirstY = scaleY(t.firstRowY, 0, dims);
  const totalY = scaleY(totals.totalY, 0, dims);

  // Require the three anchors that make the result recognizably a receipt.
  if (!f.customerName || tableFirstY <= 0 || totalY <= 0) return null;

  const receiptNo = box(f.receiptNo, 0.145);
  const receiptDate = box(f.receiptDate, 0.191);
  const fromName = box(f.fromName, 0.125);
  const fromAddr1 = box(f.fromAddress, 0.162);
  const phone = box(f.customerPhone, 0.462);

  const descX = scaleX(t.descX, 0.059, dims);
  const qtyX = scaleX(t.qtyX, 0.64, dims);
  const priceX = scaleX(t.priceX, 0.8, dims);
  const totalX = scaleX(t.totalX, 0.945, dims);
  // Guard against mis-ordered column anchors.
  const columnsSane = descX < qtyX && qtyX < priceX && priceX < totalX;

  return {
    referenceWidth: 489,
    referenceHeight: 693,
    receiptNo: { x: receiptNo.x, y: receiptNo.y, size: 12.5, weight: 700 },
    receiptDate: { x: receiptDate.x, y: receiptDate.y, size: 12 },
    fromName: { x: fromName.x, y: fromName.y, size: 12.5, weight: 700 },
    fromAddr1: { x: fromAddr1.x, y: fromAddr1.y, size: 11.5 },
    fromAddr2: { x: Math.min(0.96, scaleX(f.fromAddress?.x, 0.56, dims)), y: Math.min(0.985, fromAddr1.y + 0.036), size: 11.5 },
    customerName: { x: name.x, y: name.y, size: 12.5 },
    customerPhone: { x: phone.x, y: phone.y, size: 11.5 },
    table: {
      descX: columnsSane ? descX : 0.059,
      qtyX: columnsSane ? qtyX : 0.64,
      priceX: columnsSane ? priceX : 0.8,
      totalX: columnsSane ? totalX : 0.945,
      firstBaselineY: tableFirstY,
      rowStepY: scaleY(t.rowHeight, 0.039, dims) || 0.039,
      maxRows: Math.max(3, Math.min(12, Math.round(t.rows ?? 7))),
      descSize: 11.5,
      numSize: 11,
      descMaxChars: 38,
    },
    subtotal: { x: scaleX(totals.valueX, 0.945, dims), y: scaleY(totals.subtotalY, totalY - 0.108, dims), size: 12, anchor: 'end' },
    discount: { x: scaleX(totals.valueX, 0.945, dims), y: scaleY(totals.discountY, totalY - 0.034, dims), size: 12, anchor: 'end' },
    total: { x: scaleX(totals.valueX, 0.945, dims), y: totalY, size: 13, weight: 700, anchor: 'end' },
    notesX: scaleX(notes.x, 0.055, dims),
    notesFirstY: scaleY(notes.firstY, 0.884, dims),
    notesStepY: scaleY(notes.stepY, 0.023, dims) || 0.023,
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
  dimensions?: { width: number; height: number }
): Promise<GeneratedFieldMap | null> {
  try {
    const provider: 'gemini' | 'openai' = config.vision.geminiApiKey ? 'gemini' : 'openai';
    const rawText = provider === 'gemini' ? await callGemini(dataUri) : await callOpenAiVision(dataUri);
    if (!rawText) return null;
    const raw = parseModelJson(rawText);
    if (!raw) return null;
    const map = normalizeVisionMapping(raw, dimensions);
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

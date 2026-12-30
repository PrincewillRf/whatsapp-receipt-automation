/**
 * Dynamic Runtime Settings Loader (`src/config/settings.ts`)
 * ----------------------------------------------------------
 * Loads pricing, plan caps, and PAYG credit pack definitions from the
 * `app_settings` database table with safe in-memory TTL caching.
 *
 * Business rules live here as a single source of truth so admins can adjust
 * prices or credit quantities from the Owner Admin UI without redeploying.
 *
 * Cache lifecycle:
 * - Reads are cached in memory for `DEFAULT_CACHE_TTL_MS` (30 seconds).
 * - Whenever settings are updated through `updateAppSettings()`, the cache
 *   is immediately invalidated so the very next checkout or bot reply uses
 *   the updated numbers.
 */

import type { DatabaseRepository } from '../db/repository.js';
import type { AppSetting, PricingConfig } from '../types.js';

/** Default TTL for in-memory settings cache (30 seconds). */
const DEFAULT_CACHE_TTL_MS = 30_000;

/**
 * Canonical default values seeded into `app_settings` on server startup.
 * Every numeric key is stored as a string in SQLite/PostgreSQL and parsed
 * safely with validation on read.
 */
export const DEFAULT_APP_SETTINGS: ReadonlyArray<{
  key: string;
  value: string;
  description: string;
}> = [
  {
    key: 'pro_monthly_price_ngn',
    value: '3500',
    description: 'Monthly price for Pro subscription in NGN',
  },
  {
    key: 'pro_mode_b_monthly_cap',
    value: '50',
    description: 'Included monthly Mode B direct sends for Pro businesses',
  },
  {
    key: 'payg_starter_price_ngn',
    value: '1000',
    description: 'Price in NGN for PAYG Starter credit pack',
  },
  {
    key: 'payg_starter_credits',
    value: '50',
    description: 'Receipt credits included in PAYG Starter pack',
  },
  {
    key: 'payg_starter_mode_b',
    value: '0',
    description: 'Mode B direct-send credits included in PAYG Starter pack',
  },
  {
    key: 'payg_growth_price_ngn',
    value: '2000',
    description: 'Price in NGN for PAYG Growth credit pack',
  },
  {
    key: 'payg_growth_credits',
    value: '120',
    description: 'Receipt credits included in PAYG Growth pack',
  },
  {
    key: 'payg_growth_mode_b',
    value: '20',
    description: 'Mode B direct-send credits included in PAYG Growth pack',
  },
  {
    key: 'payg_mode_b_addon_price_ngn',
    value: '1500',
    description: 'Price in NGN for Mode B add-on credit pack',
  },
  {
    key: 'payg_mode_b_addon_credits',
    value: '100',
    description: 'Mode B direct-send credits included in Mode B add-on pack',
  },
  {
    key: 'payg_custom_template_credit_cost',
    value: '10',
    description: 'Receipt credits required for non-Pro users to upload a custom receipt background',
  },
];

/** Subset of setting keys exposed as typed numeric pricing config. */
export type PricingSettingKey =
  | 'pro_monthly_price_ngn'
  | 'pro_mode_b_monthly_cap'
  | 'payg_starter_price_ngn'
  | 'payg_starter_credits'
  | 'payg_starter_mode_b'
  | 'payg_growth_price_ngn'
  | 'payg_growth_credits'
  | 'payg_growth_mode_b'
  | 'payg_mode_b_addon_price_ngn'
  | 'payg_mode_b_addon_credits'
  | 'payg_custom_template_credit_cost';

const DEFAULT_VALUE_MAP: Record<string, string> = Object.fromEntries(
  DEFAULT_APP_SETTINGS.map((s) => [s.key, s.value])
);

const DESCRIPTION_MAP: Record<string, string> = Object.fromEntries(
  DEFAULT_APP_SETTINGS.map((s) => [s.key, s.description])
);

interface SettingsCacheEntry {
  map: Map<string, string>;
  rows: AppSetting[];
  expiresAt: number;
}

/**
 * WeakMap keyed by repository instance so isolated test databases never leak
 * cached values into one another or into the production repository instance.
 */
const cacheByDb = new WeakMap<DatabaseRepository, SettingsCacheEntry>();

/**
 * Safely parses a non-negative integer string from `app_settings`.
 * Falls back to `fallback` if the stored value is empty, non-numeric, or negative.
 *
 * @param raw - Raw string value from database or defaults map.
 * @param fallback - Safe fallback integer if parsing fails.
 * @param allowZero - Whether `0` is allowed (e.g., `payg_starter_mode_b = 0`).
 */
function parseSafeInt(raw: string | undefined, fallback: number, allowZero = true): number {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero ? parsed < 0 : parsed <= 0) return fallback;
  return parsed;
}

/**
 * Immediately clears cached settings for a specific repository instance.
 * Call this after modifying `app_settings` directly in the database or tests.
 *
 * @param db - Repository instance whose settings cache should be invalidated.
 */
export function invalidateSettingsCache(db: DatabaseRepository): void {
  cacheByDb.delete(db);
}

/**
 * Ensures all default pricing & cap keys exist in `app_settings` without
 * overwriting any values already customized by the admin.
 *
 * @param db - Active database repository.
 */
export async function ensureDefaultSettings(db: DatabaseRepository): Promise<void> {
  const existing = await db.listAppSettings();
  const existingKeys = new Set(existing.map((row) => row.key));

  let inserted = false;
  for (const def of DEFAULT_APP_SETTINGS) {
    if (!existingKeys.has(def.key)) {
      await db.upsertAppSetting(def.key, def.value, def.description);
      inserted = true;
    }
  }

  if (inserted) {
    invalidateSettingsCache(db);
  }
}

/**
 * Loads all raw `app_settings` rows using the safe per-DB TTL cache.
 *
 * @param db - Active database repository.
 * @param options.forceRefresh - Bypass cache and read fresh rows from DB.
 * @param options.ttlMs - Override cache TTL in milliseconds (defaults to 30s).
 * @returns Cached or freshly fetched settings map and row list.
 */
async function loadSettingsCache(
  db: DatabaseRepository,
  options?: { forceRefresh?: boolean; ttlMs?: number }
): Promise<SettingsCacheEntry> {
  const now = Date.now();
  const existing = cacheByDb.get(db);
  if (!options?.forceRefresh && existing && existing.expiresAt > now) {
    return existing;
  }

  const rows = await db.listAppSettings();
  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.key, row.value);
  }

  const entry: SettingsCacheEntry = {
    map,
    rows,
    expiresAt: now + (options?.ttlMs ?? DEFAULT_CACHE_TTL_MS),
  };
  cacheByDb.set(db, entry);
  return entry;
}

/**
 * Returns all `app_settings` rows (including seeded defaults if missing).
 *
 * @param db - Active database repository.
 * @param forceRefresh - If true, bypasses the TTL cache.
 */
export async function getAllAppSettings(
  db: DatabaseRepository,
  forceRefresh = false
): Promise<AppSetting[]> {
  const entry = await loadSettingsCache(db, { forceRefresh });
  return entry.rows;
}

/**
 * Reads a single string setting with a safe fallback.
 *
 * @param db - Active database repository.
 * @param key - Setting key in `app_settings`.
 * @param fallback - Value returned if key is missing.
 */
export async function getSettingValue(
  db: DatabaseRepository,
  key: string,
  fallback = ''
): Promise<string> {
  const entry = await loadSettingsCache(db);
  return entry.map.get(key) ?? DEFAULT_VALUE_MAP[key] ?? fallback;
}

/**
 * Loads the strongly-typed pricing & credit pack configuration used across
 * billing, checkout generation, and WhatsApp bot replies.
 *
 * Inputs:
 * - `db`: Active database repository.
 * - `forceRefresh`: Set true to bypass cache immediately (default false).
 *
 * Output:
 * - `PricingConfig` with validated numeric prices (NGN) and credit allowances.
 *
 * @param db - Active database repository.
 * @param forceRefresh - Bypass TTL cache when true.
 */
export async function getPricingConfig(
  db: DatabaseRepository,
  forceRefresh = false
): Promise<PricingConfig> {
  const entry = await loadSettingsCache(db, { forceRefresh });
  const get = (key: PricingSettingKey, fallback: number, allowZero = true) =>
    parseSafeInt(entry.map.get(key) ?? DEFAULT_VALUE_MAP[key], fallback, allowZero);

  return {
    proMonthlyPriceNgn: get('pro_monthly_price_ngn', 3500, false),
    proModeBMonthlyCap: get('pro_mode_b_monthly_cap', 50, true),
    paygStarterPriceNgn: get('payg_starter_price_ngn', 1000, false),
    paygStarterCredits: get('payg_starter_credits', 50, true),
    paygStarterModeB: get('payg_starter_mode_b', 0, true),
    paygGrowthPriceNgn: get('payg_growth_price_ngn', 2000, false),
    paygGrowthCredits: get('payg_growth_credits', 120, true),
    paygGrowthModeB: get('payg_growth_mode_b', 20, true),
    paygModeBAddonPriceNgn: get('payg_mode_b_addon_price_ngn', 1500, false),
    paygModeBAddonCredits: get('payg_mode_b_addon_credits', 100, true),
    paygCustomTemplateCreditCost: get('payg_custom_template_credit_cost', 10, true),
  };
}

/**
 * Updates one or more keys in `app_settings`, persists them to the DB,
 * invalidates the in-memory cache, and returns the fresh `PricingConfig`.
 *
 * Business rule: All pricing/credit updates must be finite non-negative
 * integers (prices must be > 0). Validation throws a descriptive Error.
 *
 * @param db - Active database repository.
 * @param updates - Key/value record of settings to save.
 * @returns Freshly loaded `PricingConfig` after cache invalidation.
 */
export async function updateAppSettings(
  db: DatabaseRepository,
  updates: Record<string, string | number>
): Promise<PricingConfig> {
  const positivePriceKeys = new Set([
    'pro_monthly_price_ngn',
    'payg_starter_price_ngn',
    'payg_growth_price_ngn',
    'payg_mode_b_addon_price_ngn',
  ]);
  const nonNegativeIntKeys = new Set([
    'pro_mode_b_monthly_cap',
    'payg_starter_credits',
    'payg_starter_mode_b',
    'payg_growth_credits',
    'payg_growth_mode_b',
    'payg_mode_b_addon_credits',
    'payg_custom_template_credit_cost',
  ]);

  // Validate all entries before persisting so partial invalid payloads never mutate state
  const validated: Array<{ key: string; value: string; description: string }> = [];
  for (const [rawKey, rawValue] of Object.entries(updates)) {
    const key = rawKey.trim();
    if (!key) {
      throw new Error('Setting key cannot be empty.');
    }
    if (key.length > 100) {
      throw new Error(`Setting key "${key}" is too long (max 100 characters).`);
    }
    const strVal = String(rawValue ?? '').trim();
    if (positivePriceKeys.has(key)) {
      if (!/^\d+$/.test(strVal)) {
        throw new Error(`${key} must be a positive whole number.`);
      }
      const n = Number(strVal);
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${key} must be a positive whole number.`);
      }
      validated.push({ key, value: String(n), description: DESCRIPTION_MAP[key] ?? '' });
    } else if (nonNegativeIntKeys.has(key)) {
      if (!/^\d+$/.test(strVal)) {
        throw new Error(`${key} must be a non-negative whole number.`);
      }
      const n = Number(strVal);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error(`${key} must be a non-negative whole number.`);
      }
      validated.push({ key, value: String(n), description: DESCRIPTION_MAP[key] ?? '' });
    } else {
      validated.push({ key, value: strVal, description: DESCRIPTION_MAP[key] ?? '' });
    }
  }

  for (const entry of validated) {
    await db.upsertAppSetting(entry.key, entry.value, entry.description);
  }

  invalidateSettingsCache(db);
  return getPricingConfig(db, true);
}

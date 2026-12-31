const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos (WAT) is fixed UTC+1 (no DST)

function lagosWallClock(now: Date): Date {
  return new Date(now.getTime() + LAGOS_OFFSET_MS);
}

/** Returns the UTC ISO timestamp for 00:00:00 WAT (Africa/Lagos, UTC+1) of the current day. */
export function startOfTodayLagosIso(now: Date = new Date()): string {
  const lagos = lagosWallClock(now);
  return new Date(
    Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate()) - LAGOS_OFFSET_MS
  ).toISOString();
}

/** Returns the UTC ISO timestamp for Monday 00:00:00 WAT (Africa/Lagos, UTC+1) of the current week. */
export function startOfWeekLagosIso(now: Date = new Date()): string {
  const lagos = lagosWallClock(now);
  const day = lagos.getUTCDay();
  const diff = lagos.getUTCDate() - day + (day === 0 ? -6 : 1);
  return new Date(
    Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), diff) - LAGOS_OFFSET_MS
  ).toISOString();
}

/** Returns the UTC ISO timestamp for the 1st of the current month at 00:00:00 WAT (Africa/Lagos, UTC+1). */
export function startOfMonthLagosIso(now: Date = new Date()): string {
  const lagos = lagosWallClock(now);
  return new Date(
    Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), 1) - LAGOS_OFFSET_MS
  ).toISOString();
}

/** Returns the current WAT calendar month key (`YYYY-MM`), used to reset monthly counters. */
export function currentLagosMonthKey(now: Date = new Date()): string {
  const lagos = lagosWallClock(now);
  const month = String(lagos.getUTCMonth() + 1).padStart(2, '0');
  return `${lagos.getUTCFullYear()}-${month}`;
}

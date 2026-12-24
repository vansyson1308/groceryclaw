// Expected daily demand for one product, used by days of cover and reorder
// quantities. Pure functions of numbers (no I/O).
//
// Adapted from src/forecast.ts in github.com/vansyson1308/kiotviet-mcp (MIT,
// same author). scripts/v2/forecast_backtest.mjs measures it against the
// 14-day average it replaces; the changes from the original come from there:
//
//   1. Stock-out days. A run of zero-sales days that is very unlikely at the
//      item's own rate (< 1%) counts as "sold out" and is left out. Changed: a
//      run that lasts until yesterday is only a stock-out if the shelf is empty
//      today. With stock on the shelf it means people stopped buying, and the
//      original kept forecasting such items at full speed.
//   2. Weekday profile, shrunk toward flat when there is little data.
//   3. Recent days count more. Changed: half-life 6 days (was 10), because 10
//      followed a jump or drop in demand more slowly than the 14-day average.
//   4. Unknown days (null: shop closed, or before the item was first sold) are
//      skipped instead of read as zero demand. New.
//
// Where the model does not beat the 14-day average it returns null and callers
// keep that average: items that sell only now and then, and new items with
// fewer than 3 selling days.

/** Full days of sales history the forecast reads (ending yesterday). */
export const HISTORY_DAYS = 28;

const HALF_LIFE_DAYS = 6;
const STOCKOUT_PROBABILITY = 0.01;
const MAX_SALE_INTERVAL = 1.32; // Syntetos-Boylan cut-off between regular and intermittent demand
const MIN_SELLING_DAYS = 3;
const MIN_LEVEL_FOR_WEEKDAY_PROFILE = 2; // units per day
const MIN_DAYS_FOR_WEEKDAY_PROFILE = 14;
const WEEKDAY_PRIOR_DAYS = 2;
/** A day without any sale in the whole shop means "closed" only when the shop normally sells this many products. */
const MIN_PRODUCTS_TO_INFER_CLOSED = 10;

export interface DemandForecast {
  /** Expected units per day with the weekday effect removed. */
  readonly level: number;
  /** Seven multipliers with mean 1, Monday first. */
  readonly weekday: readonly number[];
  /** Weekday of "today", 0 = Monday. */
  readonly todayWeekday: number;
}

/** Chance of a day without sales under a negative binomial with this mean and variance/mean ratio (1 = Poisson). */
function zeroDayProbability(mean: number, dispersion: number): number {
  if (mean <= 0) return 1;
  if (dispersion <= 1.000001) return Math.exp(-mean);
  const r = mean / (dispersion - 1);
  return Math.pow(r / (r + mean), r);
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Which days carry information about demand: known, and not part of a stock-out. */
function usableDays(qty: readonly number[], known: readonly boolean[], onHand: number): boolean[] {
  const n = qty.length;
  let used = [...known];
  // The rate that decides what is unlikely is itself re-estimated without the stock-outs.
  for (let pass = 0; pass < 3; pass += 1) {
    const kept = qty.filter((_, i) => used[i]);
    const mean = sum(kept) / Math.max(1, kept.length);
    const variance = sum(kept.map((v) => (v - mean) ** 2)) / Math.max(1, kept.length - 1);
    const dispersion = Math.min(50, Math.max(1, mean > 0 ? variance / mean : 1));
    const zeroDay = zeroDayProbability(mean, dispersion);
    const next = [...known];
    let i = 0;
    while (i < n) {
      if (!known[i] || qty[i] !== 0) {
        i += 1;
        continue;
      }
      let end = i;
      while (end < n && known[end] && qty[end] === 0) end += 1;
      const stillOnShelf = end === n && onHand > 0;
      if (!stillOnShelf && Math.pow(zeroDay, end - i) < STOCKOUT_PROBABILITY) next.fill(false, i, end);
      i = end;
    }
    if (!next.some(Boolean)) break;
    used = next;
  }
  return used;
}

/**
 * Fits expected demand from daily sales, or returns null when the plain 14-day
 * average is the better guess.
 * @param history units sold per day, oldest first, ending yesterday; null = unknown (closed, not on sale yet)
 * @param todayWeekday 0 = Monday
 * @param onHand units on the shelf now
 */
export function forecastDemand(history: readonly (number | null)[], todayWeekday: number, onHand: number): DemandForecast | null {
  const n = history.length;
  const known = history.map((v) => v !== null && Number.isFinite(v));
  const qty = history.map((v, i) => (known[i] ? Math.max(0, v ?? 0) : 0));
  if (qty.filter((v) => v > 0).length < MIN_SELLING_DAYS) return null;

  const used = usableDays(qty, known, onHand);
  const days = qty.map((_, i) => i).filter((i) => used[i]);
  const obs = days.map((i) => qty[i] ?? 0);
  const sellingDays = obs.filter((v) => v > 0).length;
  if (sellingDays === 0) return null;
  if (obs.length / sellingDays > MAX_SALE_INTERVAL) return null;
  const mean = sum(obs) / obs.length;

  const weekdayOf = (i: number): number => (((todayWeekday - (n - i)) % 7) + 7) % 7;
  let weekday: number[] = [1, 1, 1, 1, 1, 1, 1];
  if (mean >= MIN_LEVEL_FOR_WEEKDAY_PROFILE && obs.length >= MIN_DAYS_FOR_WEEKDAY_PROFILE) {
    weekday = weekday.map((_, d) => {
      const sameDay = obs.filter((_v, k) => weekdayOf(days[k] ?? 0) === d);
      return (sum(sameDay) / mean + WEEKDAY_PRIOR_DAYS) / (sameDay.length + WEEKDAY_PRIOR_DAYS);
    });
    const average = sum(weekday) / 7;
    weekday = weekday.map((w) => w / average);
  }

  let weights = 0;
  let weighted = 0;
  days.forEach((i, k) => {
    const w = Math.pow(0.5, (n - 1 - i) / HALF_LIFE_DAYS);
    weights += w;
    weighted += w * ((obs[k] ?? 0) / (weekday[weekdayOf(i)] ?? 1));
  });
  return { level: weighted / weights, weekday, todayWeekday };
}

function demandOnDay(f: DemandForecast, daysAhead: number): number {
  return f.level * (f.weekday[(f.todayWeekday + daysAhead) % 7] ?? 1);
}

/** Expected units over the next `days` days, today included. */
export function forecastUnits(f: DemandForecast, days: number): number {
  let units = 0;
  for (let d = 0; d < days; d += 1) units += demandOnDay(f, d);
  return units;
}

/** Days until `onHand` runs out at the forecast rate (fractional), today included. */
export function forecastDaysOfCover(f: DemandForecast, onHand: number): number {
  const perWeek = f.level * 7;
  const weeks = Math.floor(Math.max(0, onHand) / perWeek);
  let left = Math.max(0, onHand) - weeks * perWeek;
  for (let d = 0; d < 7; d += 1) {
    const need = demandOnDay(f, d);
    if (need > left) return weeks * 7 + d + left / need;
    left -= need;
  }
  return (weeks + 1) * 7;
}

export interface ProductSales {
  /** Units sold by days before today (1 = yesterday ... HISTORY_DAYS). */
  readonly byDaysAgo: ReadonlyMap<number, number>;
  /** True when the item already sold before the history window. */
  readonly soldBefore: boolean;
}

/**
 * Turns one shop's recorded sales into daily histories, marking the days that
 * say nothing about demand: the whole shop sold nothing (closed for Tet, or no
 * data synced), and days before a new item's first sale.
 */
export function dailyHistories(sales: ReadonlyMap<string, ProductSales>): Map<string, (number | null)[]> {
  const products = [...sales.values()].filter((s) => [...s.byDaysAgo.values()].some((q) => q > 0));
  const openDays = new Set(products.flatMap((s) => [...s.byDaysAgo].filter(([, q]) => q > 0).map(([ago]) => ago)));
  const canInferClosed = products.length >= MIN_PRODUCTS_TO_INFER_CLOSED;
  const out = new Map<string, (number | null)[]>();
  for (const [sku, s] of sales) {
    const firstSale = Math.max(0, ...[...s.byDaysAgo].filter(([, q]) => q > 0).map(([ago]) => ago));
    out.set(sku, Array.from({ length: HISTORY_DAYS }, (_, i) => {
      const ago = HISTORY_DAYS - i;
      if (!s.soldBefore && ago > firstSale) return null;
      if (canInferClosed && !openDays.has(ago)) return null;
      return s.byDaysAgo.get(ago) ?? 0;
    }));
  }
  return out;
}

// Backtest of the restock forecast (apps/mcp-server/src/forecast.ts) against the
// plain 14-day average it replaces, on SIMULATED shops: seeded, deterministic,
// no real shop data. Both methods go through the real reorder rules in
// analytics.ts and see the same customers. As in a real shop, the history they
// read is what was sold (min(demand, stock)), not what customers wanted.
//
// Usage: npm run build && node scripts/v2/forecast_backtest.mjs [--seeds 5]
import { HISTORY_DAYS, dailyHistories, forecastDemand } from '../../apps/mcp-server/dist/forecast.js';
import { COVER_BUFFER_DAYS, expectedUnits, needsReorder, suggestedOrderQty } from '../../apps/mcp-server/dist/analytics.js';
import { WEEKDAY_MULTIPLIERS, prng } from './gen_demo_seed.mjs';

const WARMUP = 35;
const PRODUCTS_PER_SHOP = 60;
/** Ordinary items in the same shop, not measured: one item can die without the whole shop looking closed. */
const OTHER_PRODUCTS = 15;
const CLOSED = -1;

/** Demand factor by evaluation day; null = shop closed. */
export const SCENARIOS = {
  weekly: { label: 'Regular sellers, busy weekends', days: 90 },
  slow: { label: 'Sells now and then', days: 90, slow: true },
  new_item: { label: 'New item, first 3 weeks', days: 21, launch: true },
  new_slow_item: { label: 'New item that sells now and then', days: 21, launch: true, slow: true },
  stockouts: { label: 'Supplier fails, shelf empty for days', days: 90, outages: true },
  tet: {
    label: 'Tet: 3-week build-up to 2.5x, 4 days closed, quiet after',
    days: 50,
    factor: (d) => (d < 21 ? 1 + 1.5 * (d / 21) : d < 25 ? null : d < 35 ? 0.5 : 1)
  },
  promotion: { label: 'One-week promotion at 2.5x, dip after', days: 45, factor: (d) => (d < 10 || d >= 24 ? 1 : d < 17 ? 2.5 : 0.8) },
  jump: { label: 'Demand doubles for good', days: 45, factor: (d) => (d < 7 ? 1 : 2) },
  drop: { label: 'Demand falls to 40% for good', days: 45, factor: (d) => (d < 7 ? 1 : 0.4) },
  dead: { label: 'Customers stop buying it', days: 45, factor: (d) => (d < 7 ? 1 : 0) }
};

const gauss = (r) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

function poisson(r, mean) {
  if (mean > 50) return Math.max(0, Math.round(mean + Math.sqrt(mean) * gauss(r)));
  const limit = Math.exp(-mean);
  let k = 0;
  let p = r();
  while (p > limit) {
    k += 1;
    p *= r();
  }
  return k;
}

function gamma(r, shape) { // Marsaglia-Tsang
  if (shape < 1) return gamma(r, shape + 1) * r() ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = gauss(r);
    const v = (1 + c * x) ** 3;
    if (v <= 0) continue;
    if (Math.log(r()) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function makeProducts(scenario, seed, count, prefix) {
  const r = prng(seed * 77 + 5);
  return Array.from({ length: count }, (_, i) => {
    const leadTimeDays = 1 + Math.floor(r() * 3);
    const packSize = [1, 6, 12][Math.floor(r() * 3)];
    if (scenario.slow) {
      const chance = 0.05 + r() * 0.35;
      const size = 1 + Math.floor(r() * 4);
      return { sku: `${prefix}${i}`, leadTimeDays, packSize: Math.min(packSize, 6), chance, size, mean: chance * size };
    }
    return { sku: `${prefix}${i}`, leadTimeDays, packSize, mean: 2 + Math.floor(r() ** 2 * 45), dispersion: 1 + r() * 2.5 };
  });
}

/** What customers want each day (CLOSED = shop closed, null = not on sale yet). */
function customerDemand(scenario, product, seed, length) {
  const r = prng(seed);
  return Array.from({ length }, (_, t) => {
    const factor = scenario.factor && t >= WARMUP ? scenario.factor(t - WARMUP) : 1;
    if (scenario.launch && t < WARMUP) return null;
    if (factor === null) return CLOSED;
    if (scenario.slow) return r() < product.chance ? 1 + poisson(r, product.size - 1) : 0;
    const mean = product.mean * WEEKDAY_MULTIPLIERS[t % 7] * factor;
    if (mean <= 0) return 0;
    const shape = mean / (product.dispersion - 1 + 1e-9);
    return poisson(r, gamma(r, shape) * (mean / shape));
  });
}

/** Runs one shop day by day with one method; the owner accepts every suggestion, one open order per item. */
function runShop(scenario, seed, useForecast, totals) {
  const length = WARMUP + scenario.days + 14;
  const others = makeProducts({}, seed + 500, OTHER_PRODUCTS, 'OTHER').map((p, i) => ({
    ...p, sold: customerDemand({ factor: scenario.factor && ((d) => (scenario.factor(d) === null ? null : 1)) }, p, seed * 2000 + i, length).map((q) => Math.max(0, q))
  }));
  const items = makeProducts(scenario, seed, PRODUCTS_PER_SHOP, 'S').map((p, i) => ({
    ...p,
    demand: customerDemand(scenario, p, seed * 1000 + i, length),
    outage: prng(seed * 999 + i),
    outageLeft: 0,
    minQty: Math.ceil(p.mean * (p.leadTimeDays + 1)),
    reorderQty: Math.ceil((p.mean * 7) / p.packSize) * p.packSize,
    onHand: Math.ceil(p.mean * (scenario.launch ? 5 : 9)),
    arrival: null,
    sold: []
  }));
  for (let t = 0; t < WARMUP + scenario.days; t += 1) {
    const measured = t >= WARMUP;
    const histories = dailyHistories(new Map([...items, ...others].map((it) => {
      const byDaysAgo = new Map();
      for (let ago = 1; ago <= Math.min(HISTORY_DAYS, t); ago += 1) byDaysAgo.set(ago, it.sold[t - ago]);
      return [it.sku, { byDaysAgo, soldBefore: it.sold.slice(0, Math.max(0, t - HISTORY_DAYS)).some((q) => q > 0) }];
    })));
    for (const it of items) {
      if (it.arrival?.day === t) {
        it.onHand += it.arrival.qty;
        it.arrival = null;
      }
      if (scenario.outages && t >= 20 && it.outageLeft <= 0 && it.outage() < 0.02) it.outageLeft = 6 + Math.floor(it.outage() * 6);
      it.outageLeft -= 1;
      const wanted = it.demand[t];
      if (wanted === null) {
        it.sold.push(0);
        continue;
      }
      const row = {
        ...it,
        avgDaily14d: it.sold.slice(-14).reduce((a, b) => a + b, 0) / 14,
        forecast: useForecast ? forecastDemand(histories.get(it.sku), t % 7, it.onHand) : null
      };
      if (measured) {
        const horizon = it.leadTimeDays + COVER_BUFFER_DAYS;
        const actual = it.demand.slice(t, t + horizon).reduce((a, b) => a + Math.max(0, b), 0);
        totals.actual += actual;
        totals.missed += Math.abs(expectedUnits(row, horizon) - actual);
      }
      if (wanted !== CLOSED && t >= 14 && !it.arrival && it.outageLeft <= 0 && needsReorder(row)) {
        const qty = suggestedOrderQty(row);
        if (qty > 0) it.arrival = { day: t + it.leadTimeDays, qty };
      }
      const sold = Math.min(Math.max(0, wanted), it.onHand);
      it.onHand -= sold;
      it.sold.push(sold);
      if (measured && wanted !== CLOSED) {
        totals.wanted += wanted;
        totals.sold += sold;
        totals.itemDays += 1;
        if (wanted > sold) totals.soldOutDays += 1;
        totals.stockDays += it.onHand / it.mean;
      }
    }
  }
}

/** Forecast error (% of units actually wanted over lead time + 7 days), % of item-days sold out, average stock in days of sales, % of demand served. */
export function backtest(name, { seeds = 5 } = {}) {
  const scenario = SCENARIOS[name];
  const measure = (useForecast) => {
    const x = { actual: 0, missed: 0, wanted: 0, sold: 0, itemDays: 0, soldOutDays: 0, stockDays: 0 };
    for (let seed = 1; seed <= seeds; seed += 1) runShop(scenario, seed, useForecast, x);
    return {
      errorPct: (100 * x.missed) / Math.max(1, x.actual),
      soldOutPct: (100 * x.soldOutDays) / x.itemDays,
      stockDays: x.stockDays / x.itemDays,
      servedPct: (100 * x.sold) / x.wanted
    };
  };
  return { average: measure(false), forecast: measure(true) };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const at = process.argv.indexOf('--seeds');
  const seeds = at > 0 ? Number(process.argv[at + 1]) : 5;
  const pair = (r, key, digits = 1) => `${r.average[key].toFixed(digits)} -> ${r.forecast[key].toFixed(digits)}`;
  console.log(`Simulated shops, not real sales: ${seeds} shops of ${PRODUCTS_PER_SHOP} products per scenario. 14-day average -> forecast.\n`);
  console.log('| Scenario | Forecast error, % | Item-days sold out, % | Stock held, days | Demand served, % |');
  console.log('|---|---|---|---|---|');
  for (const name of Object.keys(SCENARIOS)) {
    const r = backtest(name, { seeds });
    console.log(`| ${SCENARIOS[name].label} | ${pair(r, 'errorPct')} | ${pair(r, 'soldOutPct')} | ${pair(r, 'stockDays')} | ${pair(r, 'servedPct')} |`);
  }
}

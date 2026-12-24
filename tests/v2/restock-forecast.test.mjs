// Restock forecast (apps/mcp-server/src/forecast.ts) against the 14-day average it replaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_DAYS, dailyHistories, forecastDaysOfCover, forecastDemand, forecastUnits } from '../../apps/mcp-server/dist/forecast.js';
import { daysOfCover, expectedUnits, needsReorder, suggestedOrderQty } from '../../apps/mcp-server/dist/analytics.js';
import { MemoryShopStore } from '../../apps/mcp-server/dist/memory-store.js';
import { SCENARIOS, backtest } from '../../scripts/v2/forecast_backtest.mjs';

const MONDAY = 0;
const FRIDAY = 4;
const FULL_SHELF = 500;
/** 28 days ending yesterday when today is a Monday, so index 0 is a Monday too. */
const month = (qtyOf) => Array.from({ length: HISTORY_DAYS }, (_, i) => qtyOf(i, i % 7));
const near = (actual, expected, tolerance, label) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual}, expected about ${expected}`);
const row = (over) => ({
  sku: 'X', name: 'X', unit: null, barcode: null, onHand: 0, minQty: 0, reorderQty: 0, packSize: 1, unitCostVnd: 1, supplierCode: 'S', leadTimeDays: 1, avgDaily14d: 0, ...over
});

test('steady sales: same answer as the 14-day average', () => {
  const f = forecastDemand(month(() => 12), MONDAY, FULL_SHELF);
  near(f.level, 12, 1e-6, 'level');
  near(forecastUnits(f, 9), 108, 1e-6, 'nine days');
  near(forecastDaysOfCover(f, 200), 200 / 12, 1e-6, 'cover');
});

test('weekend peak: stock runs out sooner before a weekend than after it', () => {
  const week = [10, 10, 10, 10, 12, 20, 18];
  const history = month((_i, d) => week[d]);
  const beforeWeekend = forecastDemand([...history.slice(4), ...week.slice(0, 4)], FRIDAY, FULL_SHELF);
  const afterWeekend = forecastDemand(history, MONDAY, FULL_SHELF);
  assert.ok(forecastUnits(beforeWeekend, 3) > 1.35 * forecastUnits(afterWeekend, 3));
  near(forecastUnits(afterWeekend, 7), 90, 3, 'whole week');
  const avgDaily14d = 90 / 7;
  assert.ok(daysOfCover(row({ onHand: 45, avgDaily14d, forecast: beforeWeekend })) < daysOfCover(row({ onHand: 45, avgDaily14d })));
});

test('sold-out days are not read as zero demand', () => {
  const soldOut = month((i) => (i >= 15 && i < 21 ? 0 : 20));
  near(forecastDemand(soldOut, MONDAY, FULL_SHELF).level, 20, 0.5, 'gap in the middle');
  const emptyNow = month((i) => (i >= 22 ? 0 : 20));
  near(forecastDemand(emptyNow, MONDAY, 0).level, 20, 0.5, 'still sold out today');
});

test('no sales while there is stock on the shelf means demand is gone, not a stock-out', () => {
  const stopped = month((i) => (i >= 18 ? 0 : 20));
  const f = forecastDemand(stopped, MONDAY, 40);
  assert.ok(f === null || f.level < 8, `level ${f?.level}`);
});

test('items that sell now and then keep the 14-day average', () => {
  const lumpy = month((i) => ([2, 9, 13, 20, 26].includes(i) ? 3 : 0));
  assert.equal(forecastDemand(lumpy, MONDAY, 5), null);
  const r = row({ onHand: 2, avgDaily14d: 6 / 14, leadTimeDays: 2, packSize: 6, forecast: null });
  assert.equal(expectedUnits(r, 7), 3);
  assert.equal(daysOfCover(r), 4.7);
  assert.equal(needsReorder(r), true);
  assert.equal(suggestedOrderQty(r), 6);
});

test('new item: days before its first sale do not count, and one or two sales are not a trend', () => {
  const sales = (byDaysAgo, soldBefore = false) => dailyHistories(new Map([['X', { byDaysAgo: new Map(byDaysAgo), soldBefore }]])).get('X');
  const fiveDays = [[5, 11], [4, 9], [3, 10], [2, 12], [1, 8]];
  assert.equal(sales(fiveDays).filter((v) => v === null).length, HISTORY_DAYS - 5);
  near(forecastDemand(sales(fiveDays), MONDAY, FULL_SHELF).level, 10, 0.5, 'five days on sale');
  assert.equal(forecastDemand(sales([[2, 4], [1, 5]]), MONDAY, FULL_SHELF), null);
  assert.equal(sales(fiveDays, true).filter((v) => v === null).length, 0, 'an old item had real zero days');
});

test('days the whole shop was closed are unknown, but only when the shop is big enough to tell', () => {
  const shop = (products) => new Map(Array.from({ length: products }, (_, p) => [`P${p}`, {
    soldBefore: true,
    byDaysAgo: new Map(Array.from({ length: HISTORY_DAYS }, (_unused, i) => [i + 1, i + 1 >= 3 && i + 1 <= 6 ? 0 : 5 + (p % 3)]))
  }]));
  const big = dailyHistories(shop(12)).get('P0');
  assert.deepEqual(big.slice(-7), [5, null, null, null, null, 5, 5]);
  const small = dailyHistories(shop(4)).get('P0');
  assert.deepEqual(small.slice(-7), [5, 0, 0, 0, 0, 5, 5]);
});

test('no history and broken values are safe', () => {
  assert.equal(forecastDemand([], MONDAY, 0), null);
  assert.equal(forecastDemand(month(() => 0), MONDAY, 0), null);
  assert.equal(forecastDemand(month(() => null), MONDAY, 0), null);
  const f = forecastDemand(month((i) => (i === 3 ? Number.NaN : i === 4 ? -5 : 10)), MONDAY, FULL_SHELF);
  assert.ok(Number.isFinite(f.level) && f.level > 8 && f.level <= 10.5, `level ${f.level}`);
  near(f.weekday.reduce((a, b) => a + b, 0), 7, 1e-9, 'weekday multipliers sum');
});

test('days of cover agrees with the units forecast', () => {
  const f = forecastDemand(month((_i, d) => [4, 5, 6, 5, 8, 14, 11][d]), FRIDAY, FULL_SHELF);
  for (const horizon of [1, 3, 7, 10, 25]) near(forecastDaysOfCover(f, forecastUnits(f, horizon)), horizon, 1e-6, `${horizon} days`);
  assert.equal(forecastDaysOfCover(f, 0), 0);
  assert.equal(forecastDaysOfCover(f, -3), 0);
});

test('one shop\'s sales never reach another shop\'s forecast, even for the same SKU', async () => {
  const tenant = (qty) => ({
    profile: { shopName: 'S', displayCurrency: 'VND', vndPerDisplayUnit: 1, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi-VN' },
    today: '2026-09-28',
    products: [{ sku: 'TEA', name: 'Tea', unit: 'box', barcode: null, onHand: 50, minQty: 5, reorderQty: 10, packSize: 1, unitCostVnd: 1, supplierCode: 'S', leadTimeDays: 1 }],
    sales: Array.from({ length: 27 }, (_, i) => ({ date: `2026-09-${String(i + 1).padStart(2, '0')}`, sku: 'TEA', qty, revenueVnd: 0 })),
    suppliers: [],
    invoices: []
  });
  const store = new MemoryShopStore({ tenants: { a: tenant(4), b: tenant(40) }, tokens: {} });
  const level = async (id) => (await store.withTenant(id, (repo) => repo.listStock()))[0].forecast.level;
  near(await level('a'), 4, 1e-6, 'shop a');
  near(await level('b'), 40, 1e-6, 'shop b');
});

// Simulated shops (see scripts/v2/forecast_backtest.mjs), not real sales.
test('backtest: better where the average is known to fail, never clearly worse elsewhere', () => {
  const results = Object.fromEntries(Object.keys(SCENARIOS).map((name) => [name, backtest(name, { seeds: 2 })]));
  for (const [name, { average, forecast }] of Object.entries(results)) {
    assert.ok(forecast.errorPct <= average.errorPct * 1.05, `${name}: error ${forecast.errorPct} vs ${average.errorPct}`);
    assert.ok(forecast.soldOutPct <= average.soldOutPct + 0.3, `${name}: sold out ${forecast.soldOutPct} vs ${average.soldOutPct}`);
  }
  const errorRatio = (name) => results[name].forecast.errorPct / results[name].average.errorPct;
  assert.ok(errorRatio('new_item') < 0.75, `new items ${errorRatio('new_item')}`);
  assert.ok(errorRatio('stockouts') < 0.85, `stock-outs ${errorRatio('stockouts')}`);
  assert.ok(errorRatio('weekly') < 1, `weekly ${errorRatio('weekly')}`);
  assert.ok(results.new_item.forecast.soldOutPct < results.new_item.average.soldOutPct / 1.5);
});

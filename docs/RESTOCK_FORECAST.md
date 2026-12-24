# Restock forecast

Days of cover and suggested order quantities in the ShopVoice MCP server use the forecast in `apps/mcp-server/src/forecast.ts`. It replaced a plain 14-day average, adapted from the model in https://github.com/vansyson1308/kiotviet-mcp.

- **Order quantity** = expected demand over (supplier lead time + 7 days) − stock on hand, rounded up to the pack size. The reorder rules themselves did not change.
- **It reads** the shop's own last 28 full days of `sales_daily`, inside the tenant transaction (RLS), plus today's stock on hand.
- **`avg_daily_sales`** in tool results is still the plain average sold per day over 14 days, so it can differ from the rate behind `days_of_cover`.

What it does differently from the average:

- Days the item was sold out are left out instead of read as "nobody wanted it". If there is stock on the shelf and still no sales, demand is taken as gone.
- Weekend-heavy items get their weekday pattern.
- A new item is judged on the days since its first sale.
- Days the whole shop sold nothing (closed for Tet, or no data synced) are skipped, in shops where at least 10 products sell.

It keeps the 14-day average for items that sell only now and then, and for new items with fewer than 3 selling days, because the backtest showed no gain there.

## Backtest (simulated shops)

`npm run build && node scripts/v2/forecast_backtest.mjs --seeds 12`

These are simulated shops with made-up demand, **not real sales**. 12 shops of 60 products per scenario; each cell is 14-day average -> forecast. Forecast error is over lead time + 7 days. "Stock held" is in days of normal sales.

| Scenario | Forecast error, % | Item-days sold out, % | Stock held, days | Demand served, % |
|---|---|---|---|---|
| Regular sellers, busy weekends | 11.4 -> 10.7 | 0.9 -> 0.9 | 5.0 -> 4.9 | 99.8 -> 99.8 |
| Sells now and then | 63.0 -> 63.6 | 2.1 -> 2.0 | 12.5 -> 12.8 | 92.0 -> 92.3 |
| New item, first 3 weeks | 42.1 -> 25.2 | 4.8 -> 1.9 | 3.4 -> 4.4 | 97.7 -> 99.5 |
| New item that sells now and then | 72.2 -> 73.2 | 3.5 -> 3.5 | 11.0 -> 11.2 | 86.5 -> 86.6 |
| Supplier fails, shelf empty for days | 15.8 -> 11.4 | 8.0 -> 7.0 | 4.2 -> 4.5 | 92.7 -> 93.6 |
| Tet: 3-week build-up to 2.5x, 4 days closed, quiet after | 50.9 -> 47.6 | 3.6 -> 2.5 | 5.6 -> 6.8 | 98.4 -> 99.0 |
| One-week promotion at 2.5x, dip after | 33.2 -> 30.7 | 4.3 -> 4.2 | 5.6 -> 5.7 | 94.5 -> 94.8 |
| Demand doubles for good | 19.4 -> 19.3 | 3.2 -> 3.0 | 6.9 -> 6.7 | 98.7 -> 98.9 |
| Demand falls to 40% for good | 40.8 -> 40.6 | 0.3 -> 0.3 | 4.2 -> 4.3 | 99.9 -> 99.9 |
| Customers stop buying it | 323.6 -> 312.7 | 0.2 -> 0.1 | 7.5 -> 7.5 | 99.7 -> 99.8 |

How to read it: the clear gains are new items, items whose supplier failed, and Tet. Part of the gain comes with more stock on the shelf (new items and Tet hold about one extra day). Regular sellers forecast slightly better but sell out as often as before. Items that sell now and then are a tie.

## Limits

- Not measured on real shop sales yet.
- No service in this repository writes `sales_daily`, `stock_levels` or `reorder_rules` for a real shop; only the demo and sandbox seeds do. Until a KiotViet sales sync fills them, the forecast has no real data to work on.
- It does not know the calendar: it follows the build-up before Tet as it shows up in sales, it does not anticipate it.

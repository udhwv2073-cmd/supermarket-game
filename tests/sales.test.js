import test from 'node:test';
import assert from 'node:assert/strict';

import { DAY_SECONDS } from '../src/data/products.js';
import { defaultState, migrate } from '../src/core/SaveSystem.js';
import {
  dayAlreadyClosed,
  missedTotal,
  safeTodayStats,
  snapshotTodayStats,
  topSellers
} from '../src/systems/Analytics.js';
import {
  DEMAND_DECAY,
  buildSalesReport,
  incomingBoxUnits,
  noteMissedDemand,
  orderSuggestion,
  recordBasketSale,
  restockPlan,
  sanitizeCoverDays,
  snapshotSales,
  stockCoverHours,
  stockoutProducts
} from '../src/systems/Sales.js';

test('a checkout records units and item revenue per product', () => {
  const game = {
    state: { sellPrices: { milk: 3, bread: 2 } },
    runtime: { stats: { sales: {} } }
  };

  recordBasketSale(game, ['milk', 'milk', 'bread', 'not-a-product']);
  recordBasketSale(game, ['milk']);

  assert.deepEqual(game.runtime.stats.sales, {
    milk: { units: 3, revenue: 9 },
    bread: { units: 1, revenue: 2 }
  });
});

test('the sales report sums the recent window plus today', () => {
  const state = defaultState();
  state.clock = DAY_SECONDS / 2;
  state.history = [
    { day: 1, sales: { milk: { units: 2, revenue: 5 } } },
    { day: 2, sales: { milk: { units: 4, revenue: 10 } } },
    { day: 3, sales: { bread: { units: 2, revenue: 4 } } }
  ];
  const stats = { sales: { milk: { units: 1, revenue: 2.5 } } };

  const report = buildSalesReport(state, stats, 3);

  assert.equal(report.days, 3);
  assert.equal(report.products.milk.units, 5); // day 2 + today; day 1 is outside the window
  assert.equal(report.products.milk.revenue, 12.5);
  assert.equal(report.products.milk.todayUnits, 1);
  assert.equal(report.products.milk.todayRevenue, 2.5);
  assert.ok(report.products.milk.avgUnits > 0);
  assert.equal(report.products.bread.units, 2);
  assert.equal(report.products.bread.todayUnits, 0);
  assert.ok(report.products.bread.avgUnits > 0);
  assert.equal(report.products.apple.units, 0);
});

test('a day in progress does not dilute the average or explode it', () => {
  const state = defaultState();
  state.history = Array.from({ length: 6 }, (_, i) => ({
    day: i + 1,
    revenue: 25,
    sales: { milk: { units: 10, revenue: 25 } }
  }));

  // A fresh save (clock 0) counts only the six closed days: 10, not 60 / 7.
  // The decayed weights are floating point, so compare with a tolerance.
  assert.ok(Math.abs(buildSalesReport(state, { sales: {} }).products.milk.avgUnits - 10) < 1e-9);

  // Half a day later, today joins at half weight and older days fade out.
  state.clock = DAY_SECONDS / 2;
  const half = buildSalesReport(state, {
    sales: { milk: { units: 20, revenue: 50 } }
  });
  const closedWeight = Array.from({ length: 6 }, (_, i) => DEMAND_DECAY ** (i + 1)).reduce(
    (sum, weight) => sum + weight,
    0
  );
  assert.ok(
    Math.abs(half.products.milk.avgUnits - (10 * closedWeight + 20 * 0.5) / (closedWeight + 0.5)) <
      1e-9
  );
});

test('recent days weigh more than older days', () => {
  const state = defaultState();
  state.history = [
    { day: 1, revenue: 0, sales: {} },
    { day: 2, revenue: 50, sales: { milk: { units: 20, revenue: 50 } } }
  ];

  const report = buildSalesReport(state, { sales: {} });
  // Newest closed day weighs 0.8, the older one 0.64: 16 / 1.44, not 10.
  assert.ok(Math.abs(report.products.milk.avgUnits - 16 / 1.44) < 1e-9);
});

test('online orders are recorded beside store sales', () => {
  const game = { state: { sellPrices: { milk: 3 } }, runtime: { stats: { sales: {} } } };

  recordBasketSale(game, ['milk']);
  recordBasketSale(game, ['milk', 'milk'], 'online');

  assert.deepEqual(game.runtime.stats.sales.milk, {
    units: 3,
    revenue: 9,
    onlineUnits: 2,
    onlineRevenue: 6
  });
  assert.deepEqual(snapshotSales(game.runtime.stats.sales), {
    milk: { units: 3, revenue: 9, onlineUnits: 2, onlineRevenue: 6 }
  });
});

test('the report keeps online units as a subset of the total', () => {
  const state = defaultState();
  state.clock = DAY_SECONDS;
  const report = buildSalesReport(state, {
    sales: { milk: { units: 3, revenue: 9, onlineUnits: 2, onlineRevenue: 6 } }
  });

  assert.equal(report.products.milk.units, 3);
  assert.equal(report.products.milk.revenue, 9);
  assert.equal(report.products.milk.onlineUnits, 2);
  assert.equal(report.products.milk.onlineRevenue, 6);
  assert.equal(report.products.milk.todayOnlineUnits, 2);
});

test('a sold-out shelf records one missed visit per product per customer', () => {
  const stats = {};
  const customer = {};
  const shelves = [
    { productId: 'milk', stock: 0 },
    { productId: 'bread', stock: 3 },
    { productId: 'apple', stock: 0 },
    { productId: 'apple', stock: 0 }
  ];

  assert.deepEqual(stockoutProducts(shelves), ['milk', 'apple']);
  noteMissedDemand(stats, stockoutProducts(shelves), customer);
  noteMissedDemand(stats, stockoutProducts(shelves), customer);
  assert.deepEqual(stats.missed, { milk: 1, apple: 1 });

  // A new visitor sees the same empty shelves again.
  noteMissedDemand(stats, stockoutProducts(shelves), {});
  assert.deepEqual(stats.missed, { milk: 2, apple: 2 });
});

test('missed shelf visits raise demand without inventing sales', () => {
  const state = defaultState();
  state.clock = DAY_SECONDS;
  const report = buildSalesReport(state, { sales: {}, missed: { milk: 4 } });

  assert.equal(report.products.milk.todayUnits, 0);
  assert.equal(report.products.milk.avgUnits, 0);
  assert.equal(report.products.milk.avgDemand, 2); // 4 visits × half a unit
});

test('order suggestions cover recent demand within the available shelf space', () => {
  const state = { shelves: [{ productId: 'milk', stock: 4, capacity: 24 }] };
  const report = { products: { milk: { avgDemand: 6 } } };

  // 1.5 days of demand is 9 units, so 5 are missing and one box covers it.
  assert.deepEqual(orderSuggestion(state, 'milk', report), { stock: 4, capacity: 24, boxes: 1 });

  state.shelves[0].stock = 0;
  state.shelves[0].capacity = 12;
  report.products.milk.avgDemand = 12;
  // 18 units of demand is capped at the 12 units of shelf space.
  assert.deepEqual(orderSuggestion(state, 'milk', report), { stock: 0, capacity: 12, boxes: 2 });

  state.shelves = [];
  assert.deepEqual(orderSuggestion(state, 'milk', report), { stock: 0, capacity: 0, boxes: 0 });
});

test('a day row already in history is not recorded twice after a reload', () => {
  const history = [{ day: 4, revenue: 10 }];
  assert.equal(dayAlreadyClosed(history, 4, DAY_SECONDS), true);
  assert.equal(dayAlreadyClosed(history, 4, 0), false);
  assert.equal(dayAlreadyClosed(history, 5, DAY_SECONDS), false);
  assert.equal(dayAlreadyClosed([], 4, DAY_SECONDS), false);
});

test('incoming boxes lower the suggestion and are never counted twice', () => {
  const box = { productId: 'milk', qty: 6, trash: false };
  const runtime = {
    boxes: [box, { productId: 'milk', qty: 2, trash: true }],
    carried: box
  };
  assert.deepEqual(incomingBoxUnits(runtime), { milk: 6 });

  const state = { shelves: [{ productId: 'milk', stock: 0, capacity: 12 }] };
  const report = { products: { milk: { avgDemand: 6 } } };
  assert.equal(orderSuggestion(state, 'milk', report).boxes, 2);
  assert.equal(orderSuggestion(state, 'milk', report, 6).boxes, 1);
});

test('a restock plan totals boxes and costs from the same suggestions', () => {
  const state = defaultState();
  state.clock = DAY_SECONDS;
  state.shelves = [
    { productId: 'milk', stock: 0, capacity: 12 },
    { productId: 'bread', stock: 0, capacity: 12 }
  ];
  state.prices.milk = 2;
  state.prices.bread = 1;
  const report = {
    products: { milk: { avgDemand: 4 }, bread: { avgDemand: 2 } }
  };

  const plan = restockPlan(state, report);
  assert.deepEqual(plan.items, [
    { pid: 'milk', boxes: 1, cost: 12 },
    { pid: 'bread', boxes: 1, cost: 6 }
  ]);
  assert.equal(plan.boxes, 2);
  assert.equal(plan.total, 18);
});

test('cover days move in half-day steps and change the order size', () => {
  const state = {
    coverDays: 1,
    shelves: [{ productId: 'milk', stock: 0, capacity: 24 }]
  };
  const report = { products: { milk: { avgDemand: 6 } } };

  assert.equal(orderSuggestion(state, 'milk', report).boxes, 1);
  state.coverDays = 3;
  assert.equal(orderSuggestion(state, 'milk', report).boxes, 3);
  assert.equal(orderSuggestion(state, 'milk', report, 12).boxes, 1);
  assert.equal(sanitizeCoverDays(2.3), 2.5);
  assert.equal(sanitizeCoverDays(9), 3);
  assert.equal(sanitizeCoverDays(0), 1);
  assert.equal(sanitizeCoverDays('x'), 1.5);
});

test('stock cover is reported in in-game hours', () => {
  assert.equal(stockCoverHours(6, 3), 26);
  assert.equal(stockCoverHours(0, 3), 0);
  assert.equal(stockCoverHours(5, 0), null);
});

test('the summary helpers pick best sellers and count missed visits', () => {
  assert.deepEqual(
    topSellers({
      milk: { units: 3, revenue: 9 },
      bread: { units: 5, revenue: 10 },
      apple: { units: 1, revenue: 2 }
    }),
    [
      { pid: 'bread', units: 5, revenue: 10 },
      { pid: 'milk', units: 3, revenue: 9 },
      { pid: 'apple', units: 1, revenue: 2 }
    ]
  );
  assert.equal(missedTotal({ milk: 2, bread: 1, bogus: 9 }), 3);
});

test('today counters restore only for the loaded day', () => {
  const saved = {
    day: 3,
    ...snapshotTodayStats({
      revenue: 12.5,
      happy: 4,
      sales: { milk: { units: 2, revenue: 6 } },
      missed: { milk: 1 },
      priceRejections: { bread: 2, bogus: 4 }
    })
  };

  const kept = safeTodayStats(saved, 3, 120);
  assert.equal(kept.day, 3);
  assert.equal(kept.revenue, 12.5);
  assert.equal(kept.happy, 4);
  assert.deepEqual(kept.sales, { milk: { units: 2, revenue: 6 } });
  assert.deepEqual(kept.missed, { milk: 1 });
  assert.deepEqual(kept.priceRejections, { bread: 2 });
  assert.deepEqual(safeTodayStats(saved, 4, 120), {});
  assert.deepEqual(safeTodayStats(saved, 3, 0), {});
});

test('migrate keeps valid product sales and defaults rows from older saves', () => {
  const state = defaultState();
  state.history = [
    {
      day: 1,
      revenue: 10,
      sales: {
        milk: { units: 2, revenue: 5 },
        bread: { units: -2, revenue: -3 },
        bogus: { units: 9, revenue: 9 }
      }
    },
    { day: 2, revenue: 12 }
  ];

  const migrated = migrate(state);

  assert.equal(migrated.version, 4);
  assert.deepEqual(migrated.history[0].sales, { milk: { units: 2, revenue: 5 } });
  assert.deepEqual(migrated.history[1].sales, {});
});

test('migrate keeps valid missed-demand counts', () => {
  const state = defaultState();
  state.history = [
    { day: 1, revenue: 10, missed: { milk: 3, bogus: 4, bread: -1 } },
    { day: 2, revenue: 12 }
  ];

  const migrated = migrate(state);

  assert.deepEqual(migrated.history[0].missed, { milk: 3 });
  assert.deepEqual(migrated.history[1].missed, {});
});

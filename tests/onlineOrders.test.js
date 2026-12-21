import test from 'node:test';
import assert from 'node:assert/strict';

import { DAY_SECONDS } from '../src/data/products.js';
import { defaultState, migrate } from '../src/core/SaveSystem.js';
import {
  acceptOrder,
  cancelActiveOrder,
  completeActiveOrder,
  ensureOnlineDay,
  packActiveOrder,
  updateOnlineOrders
} from '../src/systems/OnlineOrders.js';

function seeded(seed = 123456) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function makeGame() {
  const state = defaultState();
  state.cash = 100;
  const runtime = {
    shelves: state.shelves.map((shelf) => ({ ...shelf, group: null })),
    stats: { revenue: 0 }
  };
  const game = {
    state,
    runtime,
    scene: null,
    audio: { play() {} },
    ui: { toast() {}, updateHUD() {} },
    save() {},
    syncShelfData() {
      state.shelves = runtime.shelves.map(({ group: _group, ...shelf }) => ({ ...shelf }));
    },
    refreshShelf() {}
  };
  ensureOnlineDay(game, seeded());
  return game;
}

function stockOf(game, pid) {
  return game.runtime.shelves
    .filter((shelf) => shelf.productId === pid)
    .reduce((sum, shelf) => sum + shelf.stock, 0);
}

test('daily orders only ask for stocked, licensed products within the day deadline', () => {
  const game = makeGame();
  const orders = game.state.onlineOrders;
  assert.equal(orders.day, game.state.day);
  assert.equal(orders.generated, true);
  assert.equal(orders.available.length, 3);

  for (const order of orders.available) {
    assert.ok(order.customer.length > 1);
    assert.ok(order.reward > 0);
    assert.ok(order.bonus > 0);
    assert.ok(order.deadline > game.state.clock);
    assert.ok(order.deadline <= DAY_SECONDS);
    assert.ok(order.items.length >= 1 && order.items.length <= 2);
    for (const item of order.items) {
      assert.ok(stockOf(game, item.productId) >= item.qty);
      assert.ok(item.qty >= 1 && item.qty <= 3);
    }
  }
});

test('accepting reserves exactly the requested stock and blocks duplicate acceptance', () => {
  const game = makeGame();
  const order = game.state.onlineOrders.available[0];
  const before = Object.fromEntries(
    order.items.map((item) => [item.productId, stockOf(game, item.productId)])
  );
  const availableBefore = game.state.onlineOrders.available.length;

  assert.equal(acceptOrder(game, order.id), true);
  assert.equal(game.state.onlineOrders.active.id, order.id);
  assert.equal(game.state.onlineOrders.active.packed, false);
  assert.equal(game.state.onlineOrders.available.length, availableBefore - 1);

  for (const item of order.items) {
    assert.equal(stockOf(game, item.productId), before[item.productId] - item.qty);
  }
  assert.equal(acceptOrder(game, order.id), false);
  assert.equal(game.state.onlineOrders.active.id, order.id);
});

test('packing then completing pays once and leaves the sale in history', () => {
  const game = makeGame();
  const order = game.state.onlineOrders.available[0];
  assert.equal(acceptOrder(game, order.id), true);
  const cashBefore = game.state.cash;
  const stockAfterAccept = stockOf(game, order.items[0].productId);

  assert.equal(completeActiveOrder(game), false); // not packed yet
  assert.equal(packActiveOrder(game), true);
  assert.equal(game.state.onlineOrders.active.packed, true);
  assert.equal(completeActiveOrder(game), true);

  const bonus = game.state.clock <= order.deadline - 60 ? order.bonus : 0;
  assert.equal(game.state.onlineOrders.active, null);
  assert.equal(game.state.cash, Math.round((cashBefore + order.reward + bonus) * 100) / 100);
  assert.equal(game.state.onlineOrders.history[0].status, 'completed');
  assert.equal(game.state.onlineOrders.history[0].total, order.reward + bonus);
  assert.equal(stockOf(game, order.items[0].productId), stockAfterAccept);

  const cashAfter = game.state.cash;
  assert.equal(completeActiveOrder(game), false);
  assert.equal(game.state.cash, cashAfter);
});

test('completing an online order adds its units to the product ledger', () => {
  const game = makeGame();
  const order = game.state.onlineOrders.available[0];
  assert.equal(acceptOrder(game, order.id), true);
  assert.equal(packActiveOrder(game), true);
  assert.equal(completeActiveOrder(game), true);

  const sales = game.runtime.stats.sales;
  assert.equal(Object.keys(sales).length, order.items.length);
  for (const item of order.items) {
    assert.equal(sales[item.productId].units, item.qty);
    assert.equal(sales[item.productId].onlineUnits, item.qty);
    assert.ok(sales[item.productId].revenue > 0);
    assert.ok(sales[item.productId].onlineRevenue > 0);
  }
});

test('cancelling or expiring returns reserved stock without paying a reward', () => {
  const game = makeGame();
  const order = game.state.onlineOrders.available[0];
  const before = stockOf(game, order.items[0].productId);
  assert.equal(acceptOrder(game, order.id), true);
  const cash = game.state.cash;

  assert.equal(cancelActiveOrder(game), true);
  assert.equal(game.state.onlineOrders.active, null);
  assert.equal(game.state.cash, cash);
  assert.equal(stockOf(game, order.items[0].productId), before);
  assert.equal(game.state.onlineOrders.history[0].status, 'cancelled');

  const second = game.state.onlineOrders.available[0];
  const beforeExpiry = stockOf(game, second.items[0].productId);
  assert.equal(acceptOrder(game, second.id), true);
  game.state.clock = second.deadline + 1;
  updateOnlineOrders(game);
  assert.equal(game.state.onlineOrders.active, null);
  assert.equal(game.state.cash, cash);
  assert.equal(stockOf(game, second.items[0].productId), beforeExpiry);
  assert.equal(game.state.onlineOrders.history[0].status, 'failed');
});

test('migrate keeps an active order but defaults saves from before the feature', () => {
  const game = makeGame();
  const order = game.state.onlineOrders.available[0];
  assert.equal(acceptOrder(game, order.id), true);
  assert.equal(packActiveOrder(game), true);

  const loaded = migrate(JSON.parse(JSON.stringify(game.state)));
  assert.equal(loaded.version, 4);
  assert.equal(loaded.onlineOrders.active.id, order.id);
  assert.equal(loaded.onlineOrders.active.packed, true);
  assert.deepEqual(loaded.onlineOrders.active.items, order.items);
  assert.equal(loaded.onlineOrders.active.reward, order.reward);

  const old = defaultState();
  delete old.onlineOrders;
  const migratedOld = migrate(old);
  assert.equal(migratedOld.version, 4);
  assert.deepEqual(migratedOld.onlineOrders, {
    day: 0,
    nextId: 1,
    generated: false,
    available: [],
    active: null,
    history: []
  });
});

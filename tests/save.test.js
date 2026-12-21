import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultState, loadGame, migrate, saveGame } from '../src/core/SaveSystem.js';
import { createDebouncedSave } from '../src/core/saveScheduler.js';
import { customerReviews } from '../src/systems/Reviews.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('migrate keeps valid fields from a current save', () => {
  const s = defaultState();
  s.cash = 1234.56;
  s.day = 9;
  s.level = 2;
  s.storeName = 'TEST MART';
  const migrated = migrate(s);
  assert.equal(migrated.cash, 1234.56);
  assert.equal(migrated.day, 9);
  assert.equal(migrated.level, 2);
  assert.equal(migrated.storeName, 'TEST MART');
});

test('migrate replaces corrupt numeric fields with safe defaults', () => {
  const s = defaultState();
  s.cash = 'lots';
  s.day = -4;
  s.level = 0;
  s.clock = null;
  s.lifetimeRevenue = 'n/a';
  const migrated = migrate(s);
  assert.equal(migrated.cash, 500);
  assert.equal(migrated.day, 1);
  assert.equal(migrated.level, 1);
  assert.equal(migrated.clock, 0);
  assert.equal(migrated.lifetimeRevenue, 0);
});

test('migrate clamps settings and rejects unknown graphics modes', () => {
  const s = defaultState();
  s.sensitivity = -1;
  s.volume = 12;
  s.graphics = 'ultra';
  s.reputation = 99;
  const migrated = migrate(s);
  assert.equal(migrated.sensitivity, 0.0008);
  assert.equal(migrated.volume, 1);
  assert.equal(migrated.graphics, 'high');
  assert.equal(migrated.reputation, 5);
});

test('migrate keeps only the two player models and three camera views', () => {
  const s = defaultState();
  assert.equal(s.playerModel, 'male');
  assert.equal(s.viewMode, 'first');
  s.playerModel = 'female';
  s.viewMode = 'third';
  const kept = migrate(s);
  assert.equal(kept.playerModel, 'female');
  assert.equal(kept.viewMode, 'third');
  s.viewMode = 'second';
  assert.equal(migrate(s).viewMode, 'shoulder');
  s.playerModel = 'robot';
  s.viewMode = 'orbit';
  const fixed = migrate(s);
  assert.equal(fixed.playerModel, 'male');
  assert.equal(fixed.viewMode, 'first');
});

test('save and load keep tips, review counters and product sales', () => {
  const store = new Map();
  const original = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key)
  };

  try {
    const state = defaultState();
    state.day = 3;
    const row = {
      day: 2,
      revenue: 210.5,
      tips: 7.35,
      stockCost: 90,
      recycle: 1,
      happy: 9,
      angry: 1,
      walkouts: 2,
      queueWalkouts: 1,
      emptyShelf: 1,
      overpriced: 3,
      sales: { milk: { units: 2, revenue: 6, onlineUnits: 1, onlineRevenue: 3 } },
      missed: { milk: 2 },
      net: 120
    };
    state.history = [row];
    assert.equal(saveGame(state), true);

    const loaded = loadGame();
    assert.equal(loaded.version, 4);
    const saved = loaded.history[0];
    assert.equal(saved.tips, 7.35);
    assert.equal(saved.walkouts, 2);
    assert.equal(saved.queueWalkouts, 1);
    assert.equal(saved.emptyShelf, 1);
    assert.equal(saved.overpriced, 3);
    assert.deepEqual(saved.sales, {
      milk: { units: 2, revenue: 6, onlineUnits: 1, onlineRevenue: 3 }
    });
    assert.deepEqual(saved.missed, { milk: 2 });
    // Same counters, same stars and texts: the review history survives reload.
    assert.deepEqual(customerReviews(saved), customerReviews(row));
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});

test('migrate keeps a valid cover target and clamps the rest', () => {
  const s = defaultState();
  assert.equal(s.coverDays, 1.5);
  s.coverDays = 2.5;
  assert.equal(migrate(s).coverDays, 2.5);
  s.coverDays = 9;
  assert.equal(migrate(s).coverDays, 3);
  s.coverDays = 'x';
  assert.equal(migrate(s).coverDays, 1.5);
});

test('migrate keeps today counters only for the loaded day', () => {
  const state = defaultState();
  state.day = 3;
  state.clock = 210;
  state.todayStats = {
    day: 3,
    revenue: 42.5,
    happy: 4,
    sales: { milk: { units: 2, revenue: 6 } },
    missed: { milk: 3, bogus: 9 },
    priceRejections: { bread: 2, bogus: 4 }
  };

  const kept = migrate(state);
  assert.equal(kept.todayStats.day, 3);
  assert.equal(kept.todayStats.revenue, 42.5);
  assert.equal(kept.todayStats.happy, 4);
  assert.deepEqual(kept.todayStats.sales, { milk: { units: 2, revenue: 6 } });
  assert.deepEqual(kept.todayStats.missed, { milk: 3 });
  assert.deepEqual(kept.todayStats.priceRejections, { bread: 2 });

  state.todayStats.day = 2;
  assert.deepEqual(migrate(state).todayStats, {});
  state.todayStats.day = 3;
  state.clock = 0;
  assert.deepEqual(migrate(state).todayStats, {});
});

test('debounced save coalesces bursts into one write', async () => {
  let writes = 0;
  const debounced = createDebouncedSave(() => {
    writes++;
  }, 20);
  debounced.schedule();
  debounced.schedule();
  debounced.schedule();
  assert.equal(writes, 0);
  await sleep(60);
  assert.equal(writes, 1);
});

test('debounced flush writes immediately and cancels the pending timer', async () => {
  let writes = 0;
  const debounced = createDebouncedSave(() => {
    writes++;
  }, 20);
  debounced.schedule();
  assert.equal(debounced.flush(), true);
  assert.equal(writes, 1);
  await sleep(60);
  assert.equal(writes, 1);
  assert.equal(debounced.flush(), false);
});

test('debounced cancel discards a pending write', async () => {
  let writes = 0;
  const debounced = createDebouncedSave(() => {
    writes++;
  }, 20);
  debounced.schedule();
  debounced.cancel();
  await sleep(60);
  assert.equal(writes, 0);
});

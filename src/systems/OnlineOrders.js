import { DAY_SECONDS, PRODUCTS } from '../data/products.js';
import { money, rounded } from '../utils/math.js';
import { currentSellPrice } from './Pricing.js';
import { createBox } from './DeliverySystem.js';
import { recordBasketSale } from './Sales.js';

const MAX_AVAILABLE_ORDERS = 3;
const MAX_ORDER_HISTORY = 10;
const MIN_DEADLINE = 120;
const MAX_DEADLINE = 300;
const CUSTOMER_NAMES = [
  'Layla',
  'Omar',
  'Grace',
  'Ben',
  'Maya',
  'Jonah',
  'Priya',
  'Ethan',
  'Sofia',
  'Marcus'
];

const clockOf = (game) => Math.max(0, Number(game?.state?.clock) || 0);
function shelvesOf(game) {
  const runtime = game?.runtime?.shelves;
  if (Array.isArray(runtime) && runtime.length) return runtime;
  return Array.isArray(game?.state?.shelves) ? game.state.shelves : [];
}
const stockOf = (game, pid) =>
  shelvesOf(game)
    .filter((shelf) => shelf.productId === pid)
    .reduce((sum, shelf) => sum + Math.max(0, Math.floor(Number(shelf.stock) || 0)), 0);
const whole = (value) => Math.max(0, Math.floor(Number(value) || 0));

function emptyOnlineOrders(day = 0) {
  return { day, nextId: 1, generated: false, available: [], active: null, history: [] };
}

export function formatRemaining(seconds) {
  const left = Math.max(0, Math.ceil(Number(seconds) || 0));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

function orderItemCount(order) {
  return (order?.items || []).reduce((sum, item) => sum + whole(item.qty), 0);
}

function shuffle(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function createOrder(game, id, rng) {
  const state = game.state;
  const licensed = Object.keys(PRODUCTS).filter((pid) => {
    const product = PRODUCTS[pid];
    if (product.license && !state.licenses?.includes(product.license)) return false;
    return stockOf(game, pid) > 0;
  });
  if (!licensed.length) return null;

  const clock = clockOf(game);
  if (DAY_SECONDS - clock < 90) return null;

  const picked = shuffle(licensed, rng).slice(0, rng() < 0.55 ? 1 : 2);
  const items = [];
  for (const pid of picked) {
    const available = stockOf(game, pid);
    if (available <= 0) continue;
    const qty = 1 + Math.floor(rng() * Math.min(3, available));
    items.push({ productId: pid, qty });
  }
  if (!items.length) return null;

  const subtotal = items.reduce(
    (sum, item) => sum + currentSellPrice(game, item.productId) * item.qty,
    0
  );
  const reward = rounded(subtotal * 1.35 + 3 + rng() * 2);
  const deadline = Math.min(
    DAY_SECONDS,
    clock + MIN_DEADLINE + rng() * (MAX_DEADLINE - MIN_DEADLINE)
  );

  return {
    id,
    customer: CUSTOMER_NAMES[(state.day + id) % CUSTOMER_NAMES.length],
    items,
    reward,
    bonus: rounded(reward * 0.2),
    createdAt: clock,
    deadline,
    day: state.day
  };
}

// Called at boot and at the start of each day. A daily guard prevents an
// endless supply of fresh orders after the player accepts or cancels them.
export function ensureOnlineDay(game, rng = Math.random) {
  const state = game.state;
  let changed = false;
  if (!state.onlineOrders || typeof state.onlineOrders !== 'object') {
    state.onlineOrders = emptyOnlineOrders(0);
    changed = true;
  }
  const orders = state.onlineOrders;

  if (orders.day !== state.day) {
    if (orders.active) {
      returnOrderItems(game, orders.active.items);
      orders.active = null;
    }
    orders.day = state.day;
    orders.available = [];
    orders.generated = false;
    changed = true;
  }

  if (!orders.generated) {
    orders.generated = true;
    changed = true;
    for (let i = orders.available.length; i < MAX_AVAILABLE_ORDERS; i += 1) {
      const order = createOrder(game, orders.nextId, rng);
      if (!order) break;
      orders.nextId += 1;
      orders.available.push(order);
    }
  }

  refreshOrderVisuals(game);
  if (changed) game.save?.();
  return orders;
}

export function orderAvailability(game, order) {
  const expired = !order || clockOf(game) >= order.deadline;
  const missing = [];
  for (const item of order?.items || []) {
    const have = stockOf(game, item.productId);
    if (have < item.qty) missing.push({ ...item, have });
  }
  return { ok: !expired && missing.length === 0, expired, missing };
}

function commitShelfChanges(game, shelves) {
  game.syncShelfData?.();
  for (const shelf of shelves) game.refreshShelf?.(shelf);
}

function takeOrderStock(game, items) {
  const shelves = shelvesOf(game);
  const plan = new Map();
  for (const item of items) {
    let left = whole(item.qty);
    for (const shelf of shelves) {
      if (left <= 0) break;
      if (shelf.productId !== item.productId) continue;
      const take = Math.min(left, whole(shelf.stock));
      if (take <= 0) continue;
      plan.set(shelf, (plan.get(shelf) || 0) + take);
      left -= take;
    }
    // Do not apply a partial reservation when a later item is missing.
    if (left > 0) return false;
  }
  for (const [shelf, take] of plan) shelf.stock -= take;
  commitShelfChanges(game, plan.keys());
  return true;
}

function returnOrderItems(game, items) {
  const shelves = shelvesOf(game);
  const changed = new Set();
  for (const item of items || []) {
    let left = whole(item.qty);
    for (const shelf of shelves) {
      if (left <= 0) break;
      if (shelf.productId !== item.productId) continue;
      const add = Math.min(left, Math.max(0, whole(shelf.capacity) - whole(shelf.stock)));
      if (add <= 0) continue;
      shelf.stock += add;
      left -= add;
      changed.add(shelf);
    }
    // Never delete returned stock: overflow waits in a delivery box outside.
    if (left > 0 && game.scene) {
      createBox(game, item.productId, left, {
        x: -3 + Math.random() * 6,
        y: 0,
        z: 17
      });
    }
  }
  commitShelfChanges(game, changed);
}

function addHistory(game, order, status, total, reason) {
  const orders = game.state.onlineOrders;
  orders.history.unshift({
    ...order,
    status,
    total: rounded(total),
    reason: reason || null,
    completedAt: clockOf(game)
  });
  orders.history = orders.history.slice(0, MAX_ORDER_HISTORY);
}

export function acceptOrder(game, id) {
  const orders = game.state.onlineOrders;
  if (!orders) {
    game.ui?.toast?.('That online order is no longer available');
    return false;
  }
  const order = orders.available?.find((entry) => entry.id === Number(id));
  if (!order) {
    game.ui?.toast?.('That online order is no longer available');
    return false;
  }
  if (orders.active) {
    game.ui?.toast?.('Finish or cancel the active online order first');
    return false;
  }

  const check = orderAvailability(game, order);
  if (!check.ok) {
    if (check.expired) {
      orders.available = orders.available.filter((entry) => entry.id !== order.id);
      game.save?.();
      game.ui?.toast?.('That online order expired');
    } else {
      game.ui?.toast?.('Not enough stock for this order');
    }
    return false;
  }

  if (!takeOrderStock(game, order.items)) {
    game.ui?.toast?.('Not enough stock for this order');
    return false;
  }

  orders.available = orders.available.filter((entry) => entry.id !== order.id);
  orders.active = { ...order, packed: false, acceptedAt: clockOf(game) };
  refreshOrderVisuals(game);
  game.audio?.play?.('success');
  game.ui?.toast?.(`Online order accepted — stock reserved`);
  game.save?.();
  return true;
}

export function packActiveOrder(game) {
  const order = game.state.onlineOrders?.active;
  if (!order) {
    game.ui?.toast?.('No active online order');
    return false;
  }
  if (order.packed) {
    game.ui?.toast?.('Order already packed — take it to Online Pickup');
    return false;
  }
  order.packed = true;
  order.packedAt = clockOf(game);
  refreshOrderVisuals(game);
  game.audio?.play?.('place');
  game.ui?.toast?.('Order packed — hand it over at Online Pickup');
  game.save?.();
  return true;
}

export function completeActiveOrder(game) {
  const orders = game.state.onlineOrders;
  const order = orders?.active;
  if (!order) {
    game.ui?.toast?.('No active online order');
    return false;
  }
  if (clockOf(game) >= order.deadline) {
    failActiveOrder(game, 'expired');
    return false;
  }
  if (!order.packed) {
    game.ui?.toast?.('Pack the order at the packing table first');
    return false;
  }

  const bonus = orderBonus(order, clockOf(game));
  const total = rounded(order.reward + bonus);
  game.state.cash = rounded(game.state.cash + total);
  game.state.lifetimeRevenue = rounded(game.state.lifetimeRevenue + total);
  game.runtime.stats.revenue = rounded((game.runtime.stats.revenue || 0) + total);
  recordBasketSale(
    game,
    order.items.flatMap((item) => Array.from({ length: whole(item.qty) }, () => item.productId)),
    'online'
  );
  addHistory(game, order, 'completed', total);
  orders.active = null;
  refreshOrderVisuals(game);
  game.audio?.play?.('success');
  game.ui?.updateHUD?.();
  game.ui?.toast?.(
    `Online order complete: +${money(total)}${bonus ? ` (${money(bonus)} fast bonus)` : ''}`
  );
  game.save?.();
  return true;
}

export function failActiveOrder(game, reason = 'expired', quiet = false) {
  const orders = game.state.onlineOrders;
  const order = orders?.active;
  if (!order) return false;
  returnOrderItems(game, order.items);
  addHistory(game, order, reason === 'cancelled' ? 'cancelled' : 'failed', 0, reason);
  orders.active = null;
  refreshOrderVisuals(game);
  if (!quiet) {
    game.ui?.toast?.(
      reason === 'cancelled' ? 'Online order cancelled — stock returned' : 'Online order expired'
    );
  }
  game.save?.();
  return true;
}

export function cancelActiveOrder(game) {
  return failActiveOrder(game, 'cancelled');
}

export function updateOnlineOrders(game) {
  const orders = game.state.onlineOrders;
  if (!orders?.active) return;
  if (clockOf(game) >= orders.active.deadline) failActiveOrder(game, 'expired');
}

// Closing the store abandons an unfinished order. Its reserved units return to
// the shelves (or a delivery box if the shelf is full), so nothing is lost.
export function closeOnlineDay(game) {
  const orders = game.state.onlineOrders;
  if (!orders) return;
  if (orders.active) failActiveOrder(game, 'store_closed', true);
  orders.available = [];
  orders.generated = false;
  refreshOrderVisuals(game);
}

export function orderPackingPrompt(game) {
  const order = game.state.onlineOrders?.active;
  if (!order) return 'Online order packing table — no active order';
  if (order.packed) return 'Order packed — hand it over at Online Pickup';
  return `Pack online order for ${order.customer} (${orderItemCount(order)} items)`;
}

export function orderBonus(order, clock) {
  return order && Number(clock) <= order.deadline - 60 ? order.bonus : 0;
}

export function orderPickupPrompt(game) {
  const order = game.state.onlineOrders?.active;
  if (!order) return 'Online pickup point — no active order';
  if (!order.packed) return 'Online pickup — pack the order first';
  return `Hand over ${order.customer}'s order (+${money(order.reward + orderBonus(order, clockOf(game)))})`;
}

export function refreshOrderVisuals(game) {
  const packed = !!game.state.onlineOrders?.active?.packed;
  if (game.world?.orderPackage) game.world.orderPackage.visible = packed;
  if (game.world?.orderPickupRing) {
    game.world.orderPickupRing.material.opacity = packed ? 0.8 : 0.25;
  }
}

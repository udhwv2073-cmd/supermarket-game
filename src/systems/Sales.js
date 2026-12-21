import { BOX_COST_MULTIPLIER, DAY_SECONDS, PRODUCTS } from '../data/products.js';
import { rounded } from '../utils/math.js';
import { currentSellPrice } from './Pricing.js';

// Orders are priced as six units even though a delivered box holds 4–8, so the
// suggestion uses six as the planning unit.
export const BOX_UNITS = 6;
export const SALES_WINDOW = 7;
export const TARGET_COVER_DAYS = 1.5;
export const MIN_COVER_DAYS = 1;
export const MAX_COVER_DAYS = 3;
export const COVER_STEP = 0.5;

// The store is open for 13 in-game hours each day, which is the unit used by
// the "runs out in" hint rather than real-time seconds.
export const DAY_HOURS = 13;

// A visitor who finds an empty shelf did not buy, but the demand was there.
// Half a unit keeps that signal useful without inventing full baskets.
export const MISSED_UNIT_WEIGHT = 0.5;

// Yesterday's demand says more about tomorrow than a day last week. Each older
// closed day keeps 80% of the weight of the day after it.
export const DEMAND_DECAY = 0.8;

// Non-negative, finite and bounded: live sales and hand-edited saves go through
// the same sanitizer.
const units = (value) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(1e9, Math.max(0, n)) : 0;
};
const cash = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1e15, Math.max(0, n)) : 0;
};
const blank = () => ({
  units: 0,
  revenue: 0,
  onlineUnits: 0,
  onlineRevenue: 0,
  todayUnits: 0,
  todayRevenue: 0,
  todayOnlineUnits: 0,
  avgUnits: 0,
  avgDemand: 0
});

// A compact, validated copy safe to put in a day record or read from a save.
// Unknown products and empty rows are dropped.
export function snapshotSales(sales) {
  const out = {};
  if (!sales || typeof sales !== 'object') return out;
  for (const pid of Object.keys(PRODUCTS)) {
    const entry = sales[pid];
    if (!entry || typeof entry !== 'object') continue;
    const sold = units(entry.units);
    const earned = rounded(cash(entry.revenue));
    if (sold > 0 || earned > 0) {
      const row = { units: sold, revenue: earned };
      const onlineUnits = Math.min(sold, units(entry.onlineUnits));
      const onlineRevenue = Math.min(earned, rounded(cash(entry.onlineRevenue)));
      if (onlineUnits > 0) row.onlineUnits = onlineUnits;
      if (onlineRevenue > 0) row.onlineRevenue = onlineRevenue;
      out[pid] = row;
    }
  }
  return out;
}

// How much of the current day has been played, 0..1. An in-progress day is not
// a full day: counting it whole understates demand, and dividing by a tiny
// fraction in the first minutes would make the average explode.
export function dayFraction(state) {
  const clock = Number(state?.clock);
  if (!Number.isFinite(clock) || clock <= 0) return 0;
  return Math.min(1, clock / DAY_SECONDS);
}

// Missed-demand rows are counts of shoppers who found a product sold out.
export function snapshotMissed(missed) {
  const out = {};
  if (!missed || typeof missed !== 'object') return out;
  for (const pid of Object.keys(PRODUCTS)) {
    const n = units(missed[pid]);
    if (n > 0) out[pid] = n;
  }
  return out;
}

// Called only after a successful checkout or completed online order, so
// walkouts and cancelled payments never reach the ledger. Tips and order
// bonuses stay in stats, not in product revenue.
export function recordBasketSale(game, basket = [], channel = 'store') {
  const stats = game?.runtime?.stats;
  if (!stats) return {};
  if (!stats.sales || typeof stats.sales !== 'object') stats.sales = {};
  const online = channel === 'online';
  for (const pid of basket) {
    if (!PRODUCTS[pid]) continue;
    const row = stats.sales[pid] || (stats.sales[pid] = { units: 0, revenue: 0 });
    const price = currentSellPrice(game, pid);
    row.units = units(row.units) + 1;
    row.revenue = rounded(cash(row.revenue) + price);
    if (online) {
      row.onlineUnits = units(row.onlineUnits) + 1;
      row.onlineRevenue = rounded(cash(row.onlineRevenue) + price);
    }
  }
  return stats.sales;
}

// Products that are on the floor but have no stock left. The old day-wide
// `emptyShelf` counter cannot say which product was missing.
export function stockoutProducts(shelves) {
  const totals = new Map();
  for (const shelf of Array.isArray(shelves) ? shelves : []) {
    const pid = shelf?.productId;
    if (!PRODUCTS[pid]) continue;
    totals.set(pid, (totals.get(pid) || 0) + units(shelf.stock));
  }
  const out = [];
  for (const [pid, stock] of totals) if (stock === 0) out.push(pid);
  return out;
}

// One visitor notices each sold-out product once per visit, even while they
// keep browsing. The customer owns the Set, so a later visit counts again.
export function noteMissedDemand(stats, productIds, customer) {
  if (!stats) return {};
  if (!stats.missed || typeof stats.missed !== 'object') stats.missed = {};
  let seen = customer?.missedSeen;
  if (customer && !seen) seen = customer.missedSeen = new Set();
  for (const pid of productIds || []) {
    if (!PRODUCTS[pid]) continue;
    if (seen && seen.has(pid)) continue;
    if (seen) seen.add(pid);
    stats.missed[pid] = units(stats.missed[pid]) + 1;
  }
  return stats.missed;
}

// The last `window` calendar days, including today, summed per product. Older
// saves without a sales map contribute zeroes, not errors.
export function buildSalesReport(state, stats = {}, window = SALES_WINDOW) {
  const size = Math.max(1, Math.floor(Number(window) || SALES_WINDOW));
  const history = Array.isArray(state?.history) ? state.history : [];
  const closed = history.slice(-(size - 1));
  const today = snapshotSales(stats?.sales);
  const missedToday = snapshotMissed(stats?.missed);
  const fraction = dayFraction(state);
  // Older closed days fade out; today joins by the share already played. A
  // fresh morning cannot halve the signal, and a brand-new save is not divided
  // by a tiny fraction.
  const weights = closed.map((_, index) => Math.pow(DEMAND_DECAY, closed.length - index));
  const weightSum = weights.reduce((total, weight) => total + weight, fraction);
  const scale = weightSum > 0 ? 1 / weightSum : 0;

  const products = {};
  for (const pid of Object.keys(PRODUCTS)) products[pid] = blank();

  const merge = (sales, missed, weight, isToday) => {
    for (const pid of Object.keys(products)) {
      const row = products[pid];
      const sale = sales[pid];
      const sold = sale ? sale.units : 0;
      const lost = (missed[pid] || 0) * MISSED_UNIT_WEIGHT;
      if (sale) {
        row.units += sold;
        row.revenue = rounded(row.revenue + sale.revenue);
        row.onlineUnits += sale.onlineUnits || 0;
        row.onlineRevenue = rounded(row.onlineRevenue + (sale.onlineRevenue || 0));
        if (isToday) {
          row.todayUnits = sold;
          row.todayRevenue = sale.revenue;
          row.todayOnlineUnits = sale.onlineUnits || 0;
        }
      }
      row.avgUnits += sold * weight;
      row.avgDemand += (sold + lost) * weight;
    }
  };
  closed.forEach((row, index) => {
    merge(snapshotSales(row?.sales), snapshotMissed(row?.missed), weights[index], false);
  });
  merge(today, missedToday, fraction, true);

  for (const pid of Object.keys(products)) {
    products[pid].avgUnits *= scale;
    products[pid].avgDemand *= scale;
  }
  return { days: closed.length + 1, products };
}

export function coverDays(state) {
  return sanitizeCoverDays(state?.coverDays);
}

// Half-day steps between one and three days of cover. Hand-edited saves and
// older states without the field fall back to the default.
export function sanitizeCoverDays(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return TARGET_COVER_DAYS;
  const stepped = Math.round(n / COVER_STEP) * COVER_STEP;
  return Math.min(MAX_COVER_DAYS, Math.max(MIN_COVER_DAYS, stepped));
}

// Units already on the floor in delivery boxes (including the one in the
// player's hands) so the plan does not pay twice for the same stock.
export function incomingBoxUnits(runtime) {
  const boxes = Array.isArray(runtime?.boxes) ? runtime.boxes : [];
  const all = runtime?.carried ? [...boxes, runtime.carried] : boxes;
  const seen = new Set();
  const out = {};
  for (const box of all) {
    if (!box || box.trash || !PRODUCTS[box.productId] || seen.has(box)) continue;
    seen.add(box);
    out[box.productId] = (out[box.productId] || 0) + units(box.qty);
  }
  return out;
}

// Hours of play before a shelf runs dry at the recent demand rate.
export function stockCoverHours(stock, avgDemand) {
  const rate = Number(avgDemand);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return (units(stock) / rate) * DAY_HOURS;
}

// One click at the till for every shelf below its cover target.
export function restockPlan(state, report, { incoming = {} } = {}) {
  const items = [];
  let boxes = 0;
  let total = 0;
  for (const pid of Object.keys(PRODUCTS)) {
    const product = PRODUCTS[pid];
    if (product.license && !state?.licenses?.includes(product.license)) continue;
    const suggested = orderSuggestion(state, pid, report, incoming?.[pid] || 0);
    if (!suggested.boxes) continue;
    const price = Number(state?.prices?.[pid]);
    const unitCost = Number.isFinite(price) ? price : product.price;
    const cost = rounded(unitCost * BOX_COST_MULTIPLIER * suggested.boxes);
    items.push({ pid, boxes: suggested.boxes, cost });
    boxes += suggested.boxes;
    total = rounded(total + cost);
  }
  return { items, boxes, total };
}

// Cover the chosen number of days of demand, capped by the shelf space the
// player actually has. The result is a planning hint, not an automatic order.
export function orderSuggestion(state, pid, report, incoming = 0) {
  const average = cash(report?.products?.[pid]?.avgDemand);
  const shelves = Array.isArray(state?.shelves)
    ? state.shelves.filter((shelf) => shelf.productId === pid)
    : [];
  const stock = shelves.reduce((sum, shelf) => sum + units(shelf.stock), 0);
  const capacity = shelves.reduce((sum, shelf) => sum + units(shelf.capacity), 0);
  const target = Math.min(capacity, Math.ceil(average * coverDays(state)));
  const waiting = Math.min(target, units(incoming));
  const boxes = capacity ? Math.ceil(Math.max(0, target - stock - waiting) / BOX_UNITS) : 0;
  return { stock, capacity, boxes };
}

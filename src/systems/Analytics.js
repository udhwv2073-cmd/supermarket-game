import { DAY_SECONDS, PRODUCTS, RECYCLE_BONUS } from '../data/products.js';
import { rounded } from '../utils/math.js';
import { reviewAverage } from './Reviews.js';
import { snapshotMissed, snapshotSales } from './Sales.js';

const sum = (rows, key) => rows.reduce((n, r) => n + (Number(r?.[key]) || 0), 0);
const count = (value) => Math.min(1e9, Math.max(0, Math.floor(Number(value) || 0)));

// A completed day is persisted in state.history. During play we add a
// provisional row from runtime.stats so the dashboard reflects today so far.
export function dayRecord(state, stats, extra = {}) {
  return {
    day: state.day,
    revenue: rounded(stats.revenue || 0),
    tips: rounded(stats.tips || 0),
    stockCost: rounded(stats.stockCost || 0),
    recycle: rounded(stats.recycle || 0),
    happy: count(stats.happy),
    angry: count(stats.angry),
    walkouts: count(stats.walkouts),
    queueWalkouts: count(stats.queueWalkouts),
    emptyShelf: count(stats.emptyShelf),
    overpriced: count(stats.overpriced),
    sales: snapshotSales(stats.sales),
    missed: snapshotMissed(stats.missed),
    ...extra
  };
}

// A save written after closing holds the clock at the end of the day with its
// row already in history. Loading it must show that row, not append a copy.
export function dayAlreadyClosed(history, day, clock) {
  const last = Array.isArray(history) ? history[history.length - 1] : null;
  return !!(last && last.day === day && Number(clock) >= DAY_SECONDS);
}

function snapshotPriceRejections(rejections) {
  const out = {};
  if (!rejections || typeof rejections !== 'object') return out;
  for (const pid of Object.keys(PRODUCTS)) {
    const n = count(rejections[pid]);
    if (n > 0) out[pid] = n;
  }
  return out;
}

// A sanitized copy of the live day counters. Persisting them keeps the stock
// tab, analytics and the closing record consistent across a reload mid-day.
export function snapshotTodayStats(stats) {
  return {
    revenue: rounded(stats?.revenue || 0),
    tips: rounded(stats?.tips || 0),
    stockCost: rounded(stats?.stockCost || 0),
    happy: count(stats?.happy),
    angry: count(stats?.angry),
    recycle: rounded(stats?.recycle || 0),
    buildCost: rounded(stats?.buildCost || 0),
    overpriced: count(stats?.overpriced),
    walkouts: count(stats?.walkouts),
    queueWalkouts: count(stats?.queueWalkouts),
    emptyShelf: count(stats?.emptyShelf),
    priceRejections: snapshotPriceRejections(stats?.priceRejections),
    sales: snapshotSales(stats?.sales),
    missed: snapshotMissed(stats?.missed)
  };
}

// Only restore counters that belong to the loaded day and only once the day
// has started; a stale row from another day is dropped.
export function safeTodayStats(saved, day, clock) {
  if (!saved || typeof saved !== 'object') return {};
  if (Math.floor(Number(saved.day)) !== day) return {};
  if (!(Number(clock) > 0)) return {};
  return { day, ...snapshotTodayStats(saved) };
}

// The best-selling products of a day, for the closing summary.
export function topSellers(sales, limit = 3) {
  return Object.entries(snapshotSales(sales))
    .map(([pid, row]) => ({ pid, units: row.units, revenue: row.revenue }))
    .sort((a, b) => b.units - a.units || b.revenue - a.revenue)
    .slice(0, Math.max(0, Math.floor(Number(limit) || 0)));
}

// A rough count of unmet visits when shelves ran empty during the day.
export function missedTotal(missed) {
  return Object.values(snapshotMissed(missed)).reduce((sum, n) => sum + n, 0);
}

export function buildAnalytics(state, stats = null, extra = {}) {
  const history = Array.isArray(state.history) ? state.history : [];
  const rows = stats ? [...history, dayRecord(state, stats, extra)] : [...history];

  const completed = history.filter((r) => Number.isFinite(r?.net));
  const best = rows
    .filter((r) => Number.isFinite(r?.net))
    .reduce((top, r) => (!top || r.net > top.net ? r : top), null);
  const reviewAverages = history.map((r) => reviewAverage(r));
  const reviewDays = reviewAverages.length;
  const avgStars = reviewDays
    ? Math.round((reviewAverages.reduce((sum, stars) => sum + stars, 0) / reviewDays) * 10) / 10
    : 0;

  return {
    days: rows.length,
    revenue: rounded(sum(rows, 'revenue')),
    tips: rounded(sum(rows, 'tips')),
    avgStars,
    reviewDays,
    stockCost: rounded(sum(rows, 'stockCost')),
    recycle: rounded(sum(rows, 'recycle')),
    happy: sum(rows, 'happy'),
    angry: sum(rows, 'angry'),
    recycled: Math.round(sum(rows, 'recycle') / RECYCLE_BONUS),
    avgNet: completed.length ? rounded(sum(completed, 'net') / completed.length) : 0,
    bestDay: best ? { day: best.day, net: best.net } : null,
    last7: rows.slice(-7),
    buildCost: rounded(sum(rows, 'buildCost'))
  };
}

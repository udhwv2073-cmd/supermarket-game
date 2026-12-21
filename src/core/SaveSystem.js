import {
  PRODUCTS,
  LICENSES,
  SHELF_SPOTS,
  SHELF_ROTATIONS,
  STARTING_SHELVES,
  SAVE_KEY,
  SHELF_CAPACITY,
  DAY_SECONDS,
  sellPrice,
  REPUTATION_START,
  REPUTATION_MAX
} from '../data/products.js';
import {
  BUILD_CATALOG,
  FIXTURE_TYPES,
  MAX_STORE_LEVEL,
  insideStore,
  normalizeRotation,
  snap
} from '../data/build.js';
import { rounded } from '../utils/math.js';
import { ACHIEVEMENT_IDS } from '../systems/Achievements.js';
import { safeTodayStats } from '../systems/Analytics.js';
import {
  TARGET_COVER_DAYS,
  sanitizeCoverDays,
  snapshotMissed,
  snapshotSales
} from '../systems/Sales.js';

function emptyOnlineOrders() {
  return { day: 0, nextId: 1, generated: false, available: [], active: null, history: [] };
}

const GRAPHICS_MODES = new Set(['low', 'medium', 'high']);
const MAX_HISTORY = 60;
const MAX_FIXTURES = 80;
const BUSINESS_IDS = ['bakery', 'cafe', 'pharmacy', 'clothing', 'electronics'];

export function defaultState() {
  const prices = {};
  const trends = {};
  const sellPrices = {};
  for (const k in PRODUCTS) {
    prices[k] = PRODUCTS[k].price;
    trends[k] = 0;
    sellPrices[k] = sellPrice(k);
  }
  const shelves = STARTING_SHELVES.map((pid, i) => ({
    productId: pid,
    stock: 6,
    capacity: SHELF_CAPACITY,
    spot: i,
    x: SHELF_SPOTS[i][0],
    z: SHELF_SPOTS[i][1],
    rot: SHELF_ROTATIONS[i] || 0,
    fridge: PRODUCTS[pid].cold,
    freezer: false
  }));
  return {
    version: 4,
    cash: 500,
    day: 1,
    level: 1,
    storeName: 'FRESH MART',
    licenses: [],
    prices,
    trends,
    sellPrices,
    shelves,
    fixtures: [],
    businesses: {
      day: 1,
      offers: { bakery: {}, cafe: {}, pharmacy: {}, clothing: {}, electronics: {} },
      activities: { bakery: 0, cafe: 0, pharmacy: 0, clothing: 0, electronics: 0 }
    },
    onlineOrders: emptyOnlineOrders(),
    staff: { restocker: false, cashier: false },
    sensitivity: 0.0008,
    coverDays: TARGET_COVER_DAYS,
    volume: 0.8,
    graphics: 'high',
    playerModel: 'male',
    viewMode: 'first',
    reputation: REPUTATION_START,
    clock: 0,
    todayStats: {},
    lifetimeRevenue: 0,
    achievements: [],
    history: []
  };
}

// Finite numbers are clamped into a safe range; missing/corrupt values fall
// back to the default. This keeps a hand-edited or truncated save playable.
function safeNumber(value, fallback, min, max) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function safeMap(saved, base, min, max) {
  const result = { ...base };
  if (!saved || typeof saved !== 'object') return result;
  for (const key of Object.keys(base)) {
    result[key] = safeNumber(saved[key], base[key], min, max);
  }
  return result;
}

// Daily analytics rows: keep only structurally valid entries, newest last.
// Tips and the review counters must survive a reload, otherwise the analytics
// totals shrink and generated reviews change after the save is loaded.
function safeHistory(saved) {
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((r) => r && Number.isFinite(r.day) && Number.isFinite(r.revenue))
    .slice(-MAX_HISTORY)
    .map((r) => {
      const row = {
        day: Math.floor(r.day),
        revenue: safeNumber(r.revenue, 0, 0, 1e15),
        tips: rounded(safeNumber(r.tips, 0, 0, 1e15)),
        stockCost: safeNumber(r.stockCost, 0, 0, 1e15),
        recycle: safeNumber(r.recycle, 0, 0, 1e9),
        happy: Math.floor(safeNumber(r.happy, 0, 0, 1e9)),
        angry: Math.floor(safeNumber(r.angry, 0, 0, 1e9)),
        walkouts: Math.floor(safeNumber(r.walkouts, 0, 0, 1e9)),
        queueWalkouts: Math.floor(safeNumber(r.queueWalkouts, 0, 0, 1e9)),
        emptyShelf: Math.floor(safeNumber(r.emptyShelf, 0, 0, 1e9)),
        overpriced: Math.floor(safeNumber(r.overpriced, 0, 0, 1e9)),
        sales: snapshotSales(r.sales),
        missed: snapshotMissed(r.missed)
      };
      if (Number.isFinite(r.net)) row.net = rounded(safeNumber(r.net, 0, -1e15, 1e15));
      if (Number.isFinite(r.wages)) row.wages = safeNumber(r.wages, 0, 0, 1e12);
      if (Number.isFinite(r.upkeep)) row.upkeep = safeNumber(r.upkeep, 0, 0, 1e12);
      if (Number.isFinite(r.bonus)) row.bonus = safeNumber(r.bonus, 0, 0, 1e12);
      if (Number.isFinite(r.buildCost)) row.buildCost = safeNumber(r.buildCost, 0, 0, 1e12);
      return row;
    });
}

function safeFixtures(saved, level) {
  if (!Array.isArray(saved)) return [];
  const out = [];
  const ids = new Set();
  for (const f of saved) {
    if (out.length >= MAX_FIXTURES) break;
    if (!f || !FIXTURE_TYPES.has(f.type)) continue;
    const item = BUILD_CATALOG[f.type];
    if (!item) continue;
    if (item.minLevel && level < item.minLevel) continue;
    const x = snap(safeNumber(f.x, 0, -40, 40));
    const z = snap(safeNumber(f.z, 0, -40, 40));
    if (!insideStore(x, z, level, 0.2)) continue;
    const id =
      typeof f.id === 'string' && f.id.trim() && !ids.has(f.id)
        ? f.id.trim().slice(0, 40)
        : `${f.type}_${out.length}_${Math.floor(x * 10)}_${Math.floor(z * 10)}`;
    if (ids.has(id)) continue;
    ids.add(id);
    out.push({ id, type: f.type, x, z, rot: normalizeRotation(f.rot) });
  }
  return out;
}

const ORDER_STATUSES = new Set(['completed', 'cancelled', 'failed']);

// Online order items are deduped and bounded so a hand-edited save cannot
// create an oversized order.
function safeOrderItems(saved) {
  if (!Array.isArray(saved)) return [];
  const items = new Map();
  for (const item of saved.slice(0, 4)) {
    const pid = item?.productId;
    if (!PRODUCTS[pid]) continue;
    const qty = Math.floor(safeNumber(item.qty, 0, 1, 6));
    if (qty <= 0) continue;
    items.set(pid, Math.min(6, (items.get(pid) || 0) + qty));
  }
  return [...items].map(([productId, qty]) => ({ productId, qty }));
}

function safeOrder(saved, day) {
  if (!saved || typeof saved !== 'object') return null;
  const items = safeOrderItems(saved.items);
  const id = Math.floor(safeNumber(saved.id, 0, 1, 1e9));
  if (!items.length || !id) return null;
  return {
    id,
    customer:
      typeof saved.customer === 'string' && saved.customer.trim()
        ? saved.customer.trim().slice(0, 24)
        : 'Customer',
    items,
    reward: rounded(safeNumber(saved.reward, 0, 0, 1e9)),
    bonus: rounded(safeNumber(saved.bonus, 0, 0, 1e9)),
    createdAt: safeNumber(saved.createdAt, 0, 0, DAY_SECONDS),
    deadline: safeNumber(saved.deadline, DAY_SECONDS, 0, DAY_SECONDS),
    day: Math.floor(safeNumber(saved.day, day, 1, 100000))
  };
}

function safeOnlineOrders(saved) {
  if (!saved || typeof saved !== 'object') return emptyOnlineOrders();

  const day = Math.floor(safeNumber(saved.day, 0, 0, 100000));
  const available = [];
  const ids = new Set();
  if (Array.isArray(saved.available)) {
    for (const entry of saved.available.slice(0, 3)) {
      const order = safeOrder(entry, day);
      if (!order || ids.has(order.id)) continue;
      ids.add(order.id);
      available.push(order);
    }
  }

  const activeOrder = safeOrder(saved.active, day);
  let active = null;
  if (activeOrder) {
    active = {
      ...activeOrder,
      packed: !!saved.active.packed,
      acceptedAt: safeNumber(saved.active.acceptedAt, 0, 0, DAY_SECONDS),
      packedAt: safeNumber(saved.active.packedAt, 0, 0, DAY_SECONDS)
    };
  }

  const history = [];
  if (Array.isArray(saved.history)) {
    for (const entry of saved.history.slice(0, 12)) {
      const order = safeOrder(entry, day);
      if (!order || !ORDER_STATUSES.has(entry?.status)) continue;
      history.push({
        ...order,
        status: entry.status,
        total: rounded(safeNumber(entry.total, 0, 0, 1e9)),
        reason:
          typeof entry.reason === 'string' && entry.reason.trim()
            ? entry.reason.trim().slice(0, 24)
            : null,
        completedAt: safeNumber(entry.completedAt, 0, 0, DAY_SECONDS)
      });
    }
  }

  // Keep IDs unique even if a hand-edited save repeats one.
  const activeId = active?.id;
  const filtered = activeId ? available.filter((order) => order.id !== activeId) : available;
  let nextId = Math.floor(safeNumber(saved.nextId, 1, 1, 1e9));
  for (const id of [activeId, ...filtered.map((order) => order.id), ...history.map((h) => h.id)]) {
    if (Number.isFinite(id)) nextId = Math.max(nextId, id + 1);
  }

  return {
    day,
    nextId,
    generated: !!saved.generated || filtered.length > 0,
    available: filtered,
    active,
    history
  };
}

function safeBusinesses(saved, day) {
  const root = saved && typeof saved === 'object' ? saved : {};
  const savedOffers = root.offers && typeof root.offers === 'object' ? root.offers : {};
  const savedActivities =
    root.activities && typeof root.activities === 'object' ? root.activities : {};
  const offers = {};
  const activities = {};
  for (const id of BUSINESS_IDS) {
    const entry = savedOffers[id];
    const counts = {};
    if (entry && typeof entry === 'object') {
      for (const key of Object.keys(entry)) {
        if (Number.isFinite(entry[key])) {
          counts[key] = Math.floor(safeNumber(entry[key], 0, 0, 99));
        }
      }
    }
    offers[id] = counts;
    activities[id] = Math.floor(safeNumber(savedActivities[id], 0, 0, 99));
  }
  return {
    day: Math.floor(safeNumber(root.day, day, 1, 100000)),
    offers,
    activities
  };
}

// Accepts older saves (v1 had the same shape minus the version field, v3 had
// no fixtures/businesses). The shelf dedupe loop is deliberately bounded: a
// corrupt save with thousands of shelves must never lock the main thread.
export function migrate(data) {
  const base = defaultState();
  if (!data || !Array.isArray(data.shelves)) return null;
  const m = { ...base, ...data, version: 4 };

  m.cash = rounded(safeNumber(m.cash, base.cash, 0, 1e12));
  m.day = Math.floor(safeNumber(m.day, base.day, 1, 100000));
  m.level = Math.floor(safeNumber(m.level, base.level, 1, MAX_STORE_LEVEL));
  m.clock = safeNumber(m.clock, 0, 0, 86400);
  m.lifetimeRevenue = safeNumber(m.lifetimeRevenue, 0, 0, 1e15);
  m.reputation = safeNumber(m.reputation, REPUTATION_START, 0, REPUTATION_MAX);
  m.sensitivity =
    Number.isFinite(m.sensitivity) && m.sensitivity > 0 && m.sensitivity <= 0.01
      ? m.sensitivity
      : base.sensitivity;
  m.volume = safeNumber(m.volume, 0.8, 0, 1);
  m.coverDays = sanitizeCoverDays(data.coverDays ?? base.coverDays);
  m.todayStats = safeTodayStats(data.todayStats, m.day, m.clock);
  m.graphics = GRAPHICS_MODES.has(m.graphics) ? m.graphics : base.graphics;
  m.playerModel = m.playerModel === 'female' ? 'female' : 'male';
  m.viewMode = m.viewMode === 'second' ? 'shoulder' : m.viewMode;
  m.viewMode = ['first', 'shoulder', 'third'].includes(m.viewMode) ? m.viewMode : 'first';
  m.storeName =
    typeof m.storeName === 'string' && m.storeName.trim()
      ? m.storeName.trim().slice(0, 24)
      : base.storeName;

  m.prices = safeMap(data.prices, base.prices, 0.01, 1e6);
  m.trends = safeMap(data.trends, base.trends, -1, 1);
  m.sellPrices = safeMap(data.sellPrices, base.sellPrices, 0.01, 1e6);
  m.licenses = Array.isArray(data.licenses)
    ? [...new Set(data.licenses.filter((id) => LICENSES.some((l) => l.id === id)))]
    : [];
  m.achievements = Array.isArray(data.achievements)
    ? [...new Set(data.achievements.filter((id) => ACHIEVEMENT_IDS.has(id)))]
    : [];
  m.history = safeHistory(data.history);
  m.staff = {
    restocker: !!(data.staff && data.staff.restocker),
    cashier: !!(data.staff && data.staff.cashier)
  };
  m.fixtures = safeFixtures(data.fixtures, m.level);
  m.businesses = safeBusinesses(data.businesses, m.day);
  m.onlineOrders = safeOnlineOrders(data.onlineOrders);

  const usedSpots = new Set();
  m.shelves = [];
  const maxShelves = Math.min(data.shelves.length, SHELF_SPOTS.length);
  for (let i = 0; i < maxShelves; i++) {
    const s = data.shelves[i];
    const productId = PRODUCTS[s?.productId] ? s.productId : STARTING_SHELVES[0];
    const capacity = Math.floor(safeNumber(s?.capacity, SHELF_CAPACITY, 1, 1000));
    const requestedSpot = Math.floor(safeNumber(s?.spot, i, 0, SHELF_SPOTS.length - 1));
    let spot = requestedSpot;
    for (let tries = 0; tries < SHELF_SPOTS.length && usedSpots.has(spot); tries++) {
      spot = (spot + 1) % SHELF_SPOTS.length;
    }
    // Every physical spot is taken; drop the overflow instead of looping.
    if (usedSpots.has(spot)) continue;
    usedSpots.add(spot);

    const preset = SHELF_SPOTS[spot];
    const savedX = Number.isFinite(s?.x) ? snap(s.x) : null;
    const savedZ = Number.isFinite(s?.z) ? snap(s.z) : null;
    const savedRot = Number.isFinite(s?.rot) ? normalizeRotation(s.rot) : null;
    const usablePosition =
      savedX !== null && savedZ !== null && insideStore(savedX, savedZ, m.level, 0.2);

    m.shelves.push({
      productId,
      stock: Math.floor(safeNumber(s?.stock, 0, 0, capacity)),
      capacity,
      spot,
      x: usablePosition ? savedX : preset[0],
      z: usablePosition ? savedZ : preset[1],
      rot: savedRot !== null ? savedRot : SHELF_ROTATIONS[spot] || 0,
      fridge: !!s?.fridge,
      freezer: !!s?.freezer
    });
  }

  return m;
}

export function loadGame() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    return migrate(JSON.parse(raw));
  } catch (e) {
    console.warn('Save load failed, starting fresh:', e);
    return null;
  }
}

export function saveGame(state) {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
    return true;
  } catch (e) {
    console.warn('Save failed:', e);
    return false;
  }
}

export function deleteSave() {
  try {
    localStorage.removeItem(SAVE_KEY);
  } catch {
    /* ignore */
  }
}

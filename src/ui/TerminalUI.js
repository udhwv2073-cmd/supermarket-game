import {
  BOX_COST_MULTIPLIER,
  LICENSES,
  PRODUCTS,
  WAGE_CASHIER,
  WAGE_RESTOCKER,
  maxSpots
} from '../data/products.js';
import { MAX_STORE_LEVEL } from '../data/build.js';
import { money, rounded } from '../utils/math.js';
import {
  orderBox,
  buyLicense,
  buyFurniture,
  expandStore,
  hire,
  setStoreName,
  wages,
  operatingCost
} from '../systems/EconomySystem.js';
import {
  currentSellPrice,
  margin,
  marginPct,
  marketPrice,
  setSellPrice,
  resetSellPrice
} from '../systems/Pricing.js';
import { evaluateObjective } from '../systems/Objectives.js';
import { buildAnalytics } from '../systems/Analytics.js';
import {
  COVER_STEP,
  buildSalesReport,
  coverDays,
  incomingBoxUnits,
  orderSuggestion,
  restockPlan,
  sanitizeCoverDays,
  stockCoverHours
} from '../systems/Sales.js';
import { customerReviews, reviewAverage } from '../systems/Reviews.js';
import { acceptOrder, cancelActiveOrder } from '../systems/OnlineOrders.js';
import { renderOnlineTab } from './OnlineOrdersUI.js';
import { ACHIEVEMENTS } from '../systems/Achievements.js';

export default class TerminalUI {
  constructor(game, ui) {
    this.game = game;
    this.ui = ui;
    this.activeTab = 'stock';
  }

  render() {
    const g = this.game,
      el = this.ui.el;
    el.termCash.textContent = money(g.state.cash);
    document
      .querySelectorAll('.tab')
      .forEach((t) => t.classList.toggle('active', t.dataset.tab === this.activeTab));
    let h = '';
    const tab = this.activeTab;

    if (tab === 'stock') {
      const sales = buildSalesReport(g.state, g.runtime.stats);
      const incoming = incomingBoxUnits(g.runtime);
      const plan = restockPlan(g.state, sales, { incoming });
      const cover = coverDays(g.state);
      const canBuyPlan = plan.boxes > 0 && plan.total <= g.state.cash;
      h = `<h2>Wholesale boxes (delivered outside)</h2>
        <div class="stat"><span>🛒 Restock plan</span><b>${plan.boxes ? `${plan.boxes} box${plan.boxes === 1 ? '' : 'es'} · ${money(plan.total)}` : 'Nothing to order'}</b></div>
        <div class="row"><button class="btn" data-buy-plan ${canBuyPlan ? '' : 'disabled'}>Order whole plan (${money(plan.total)})</button>
          <span class="small">Cover</span>
          <button class="btn alt" data-cover="-1" ${cover <= 1 ? 'disabled' : ''}>−</button>
          <b>${cover}d</b>
          <button class="btn alt" data-cover="1" ${cover >= 3 ? 'disabled' : ''}>+</button></div>
        <p class="small">Prices change daily. ↓ green = cheap, ↑ red = expensive. One box = 4–8 items. Hints use recent demand and the cover target.</p><div class="grid">`;
      for (const pid in PRODUCTS) {
        const p = PRODUCTS[pid];
        if (p.license && !g.state.licenses.includes(p.license)) continue;
        const price = g.state.prices[pid],
          tr = g.state.trends[pid];
        const cls = tr > 0 ? 'up' : tr < 0 ? 'down' : '';
        const arrow = tr > 0 ? '▲' : tr < 0 ? '▼' : '—';
        const sold = sales.products[pid];
        const order = orderSuggestion(g.state, pid, sales, incoming[pid] || 0);
        const soldLine = sold.units
          ? `<div class="small">Sold today ${sold.todayUnits}${sold.todayOnlineUnits ? ` (${sold.todayOnlineUnits} online)` : ''} · last ${sales.days}d ${sold.units} units · ${money(sold.revenue)} (${sold.avgUnits.toFixed(1)}/day)</div>`
          : '<div class="small">No sales recorded yet</div>';
        const hours = stockCoverHours(order.stock, sold.avgDemand);
        const hoursLine =
          hours === null
            ? ''
            : `<div class="small">Runs out in ~${hours.toFixed(1)}h of play</div>`;
        const incomingLine = incoming[pid]
          ? `<div class="small">📦 ${incoming[pid]} units waiting in a box outside</div>`
          : '';
        let hint = `Stock ${order.stock}/${order.capacity} · no order needed`;
        if (!order.capacity) hint = 'No shelf — add one in Build';
        else if (order.boxes)
          hint = `<b class="down">Suggested ${order.boxes} box${order.boxes === 1 ? '' : 'es'}</b> · stock ${order.stock}/${order.capacity}`;
        h += `<div class="tile"><h3>${p.name}</h3><div>Wholesale: <span class="price">${money(price)}</span> <span class="${cls}">${arrow}</span></div>
          <div class="small">Sells for ${money(currentSellPrice(g, pid))} (margin ${money(margin(g, pid))})</div>
          ${soldLine}
          ${hoursLine}
          ${incomingLine}
          <div class="small">${hint}</div>
          <button class="btn" data-buy="${pid}" style="margin-top:8px">Order box (${money(rounded(price * BOX_COST_MULTIPLIER))})</button></div>`;
      }
      h += '</div>';
    } else if (tab === 'online') {
      h = renderOnlineTab(g);
    } else if (tab === 'licenses') {
      h = '<h2>Product Licenses</h2><div class="grid">';
      for (const l of LICENSES) {
        const owned = g.state.licenses.includes(l.id);
        h += `<div class="tile"><h3>📜 ${l.name}</h3><div class="small">Unlocks ${PRODUCTS[l.product].name}</div>
          ${owned ? '<div class="badge">Owned</div>' : `<button class="btn" data-lic="${l.id}" ${g.state.cash < l.cost ? 'disabled' : ''}>Buy ${money(l.cost)}</button>`}</div>`;
      }
      h += '</div>';
    } else if (tab === 'pricing') {
      h = `<h2>Pricing</h2><p class="small">Set the shelf price for each product. You cannot sell below the current wholesale cost.</p>
        <div class="stat"><span>🎯 Today's objective</span><b>${evaluateObjective(g).obj.text}</b></div>
        <div class="grid">`;
      for (const pid in PRODUCTS) {
        const p = PRODUCTS[pid];
        if (p.license && !g.state.licenses.includes(p.license)) continue;
        const sp = currentSellPrice(g, pid);
        const mg = margin(g, pid);
        const pct = marginPct(g, pid);
        const refused = g.runtime.stats.priceRejections?.[pid] || 0;
        h += `<div class="tile"><h3>${p.name}</h3>
          <div>Price: <span class="price">${money(sp)}</span></div>
          <div class="small">Cost ${money(g.state.prices[pid])} · margin <span class="${mg >= 0 ? 'down' : 'up'}">${money(mg)} (${pct}%)</span></div>
          <div class="small">Market ${money(marketPrice(g, pid))} · ${refused} refused today</div>
          <div class="row" style="margin-top:8px">
            <button class="btn alt" data-price-down="${pid}">−$0.10</button>
            <button class="btn alt" data-price-up="${pid}">+$0.10</button>
            <button class="btn gray" data-price-reset="${pid}">Reset</button>
          </div></div>`;
      }
      h += '</div>';
    } else if (tab === 'build') {
      const max = maxSpots(g.state.level),
        used = g.state.shelves.length;
      const atMax = g.state.level >= MAX_STORE_LEVEL;
      const expandCost = 400 * g.state.level;
      h = `<h2>Build & Expand</h2><p>Each shelf holds <b>12 items</b>. Store level <b>${g.state.level}</b> / ${MAX_STORE_LEVEL} — ${used}/${max} spots used.</p>
        <div class="row"><button class="btn" data-build="shelf" ${used >= max || g.state.cash < 150 ? 'disabled' : ''}>＋ Shelf ($150)</button>
        <button class="btn" data-build="fridge" ${used >= max || g.state.cash < 280 ? 'disabled' : ''}>＋ Refrigerator ($280)</button>
        <button class="btn alt" data-expand="1" ${atMax || g.state.cash < expandCost ? 'disabled' : ''}>${atMax ? '🏬 Fully expanded (level 7)' : `🏬 Expand Store (${money(expandCost)}) — +4 spots`}</button></div>
        <h2>Placed shelves</h2>`;
      g.state.shelves.forEach((sh) => {
        h += `<div class="stat"><span>${PRODUCTS[sh.productId].name} ${sh.fridge ? '(fridge)' : ''} — spot ${sh.spot + 1}</span><span>stock ${sh.stock}</span></div>`;
      });
      if (used < max) {
        const opts = Object.keys(PRODUCTS)
          .filter(
            (pid) => !PRODUCTS[pid].license || g.state.licenses.includes(PRODUCTS[pid].license)
          )
          .map((pid) => `<option value="${pid}">${PRODUCTS[pid].name}</option>`)
          .join('');
        h += `<label>Product for new shelf:</label><select id="newShelfProduct">${opts}</select><p class="small">Select a product, then click a buy button above.</p>`;
      }
    } else if (tab === 'staff') {
      h =
        '<h2>Hire Staff</h2><p class="small">Wages are deducted at the end of each day.</p><div class="grid">';
      h += `<div class="tile"><h3>📦 Restocker</h3><div class="small">Auto-moves delivery boxes to shelves.</div><div>Wage ${money(WAGE_RESTOCKER)}/day</div>
        ${g.state.staff.restocker ? '<div class="badge">Hired</div>' : `<button class="btn" data-hire="restocker" ${g.state.cash < WAGE_RESTOCKER ? 'disabled' : ''}>Hire</button>`}</div>`;
      h += `<div class="tile"><h3>💁 Cashier</h3><div class="small">Auto-scans & checks out customers.</div><div>Wage ${money(WAGE_CASHIER)}/day</div>
        ${g.state.staff.cashier ? '<div class="badge">Hired</div>' : `<button class="btn" data-hire="cashier" ${g.state.cash < WAGE_CASHIER ? 'disabled' : ''}>Hire</button>`}</div>`;
      h += '</div>';
    } else if (tab === 'custom') {
      h = `<h2>Store Customization</h2><label>Store sign name</label>
        <input type="text" id="nameInput" maxlength="14" value="${g.state.storeName.replace(/"/g, '&quot;')}">
        <button class="btn" id="renameBtn">Update Sign</button>
        <p class="small">The 3D sign above the entrance updates instantly.</p>`;
    } else if (tab === 'analytics') {
      // Include today's provisional net so the chart reflects the current day
      // instead of showing $0.00 until closing.
      const st = g.runtime.stats;
      const wage = wages(g);
      const upkeep = operatingCost(g);
      const bonus = evaluateObjective(g).bonus;
      const net = rounded(st.revenue + st.recycle + bonus - st.stockCost - wage - upkeep);
      const a = buildAnalytics(g.state, st, { net, wages: wage, upkeep, bonus });
      const maxNet = Math.max(1, ...a.last7.map((r) => Math.abs(r.net || 0)));
      const bars = a.last7
        .map((r) => {
          const net = Math.round(r.net || 0);
          const pct = Math.max(3, Math.round((Math.abs(net) / maxNet) * 100));
          return `<div class="barwrap" title="Day ${r.day}: ${money(net)}">
          <div class="barfill ${net < 0 ? 'neg' : ''}" style="width:${pct}%"></div>
          <span class="barlabel">D${r.day}</span>
          <span class="barvalue ${net < 0 ? 'up' : 'down'}">${money(net)}</span>
        </div>`;
        })
        .join('');
      const happyPct = a.happy + a.angry ? Math.round((a.happy / (a.happy + a.angry)) * 100) : 0;
      const starRow = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
      const recentReviews = (Array.isArray(g.state.history) ? g.state.history : [])
        .slice(-5)
        .reverse()
        .map((r) => {
          const stars = starRow(Math.round(reviewAverage(r)));
          const items = customerReviews(r)
            .map(
              (rev) =>
                `<div class="review"><div class="review-stars">${starRow(rev.stars)}</div><div class="review-text">“${rev.text}”<span class="review-author">— ${rev.author}</span></div></div>`
            )
            .join('');
          return `<div style="margin-top:10px"><div class="small">Day ${r.day} <span class="review-stars">${stars}</span></div>${items}</div>`;
        })
        .join('');
      h = `<h2>Store Analytics</h2><p class="small">Completed days plus today so far. Last 60 days are saved.</p>
        <div class="grid">
          <div class="tile"><h3>📅 Days played</h3><div class="price">${a.days}</div></div>
          <div class="tile"><h3>💰 Total revenue</h3><div class="price">${money(a.revenue)}</div></div>
          <div class="tile"><h3>💝 Customer tips</h3><div class="price">${money(a.tips)}</div></div>
          <div class="tile"><h3>⭐ Avg reviews</h3><div class="price">${a.reviewDays ? a.avgStars.toFixed(1) : '—'}</div><div class="small">${a.reviewDays} closed days</div></div>
          <div class="tile"><h3>📦 Stock costs</h3><div class="price">${money(a.stockCost)}</div></div>
          <div class="tile"><h3>📈 Avg net / day</h3><div class="price">${money(a.avgNet)}</div></div>
          <div class="tile"><h3>🏆 Best day</h3><div class="price">${a.bestDay ? `Day ${a.bestDay.day} · ${money(a.bestDay.net)}` : '—'}</div></div>
          <div class="tile"><h3>♻ Boxes recycled</h3><div class="price">${a.recycled}</div></div>
          <div class="tile"><h3>😊 Happy customers</h3><div class="price">${a.happy}</div></div>
          <div class="tile"><h3>👍 Satisfaction</h3><div class="price">${happyPct}%</div><div class="small">${a.angry} angry customers</div></div>
        </div>
        <h2>Net profit — last 7 days</h2>${bars || '<p class="small">Close your first day to see a chart.</p>'}
        <h2>Recent customer reviews</h2>${recentReviews || '<p class="small">Close a day to collect reviews.</p>'}`;
    } else if (tab === 'achievements') {
      const owned = Array.isArray(g.state.achievements) ? g.state.achievements : [];
      h = `<h2>Achievements <span class="small">${owned.length} / ${ACHIEVEMENTS.length} unlocked</span></h2><div class="grid">`;
      for (const a of ACHIEVEMENTS) {
        const unlocked = owned.includes(a.id);
        h += `<div class="tile ${unlocked ? 'achievement-done' : ''}">
          <h3>${unlocked ? a.icon : '🔒'} ${a.name}</h3>
          <div class="small">${a.desc}</div>
          <div class="badge" style="margin-top:8px">${unlocked ? 'Unlocked' : 'Locked'}</div>
        </div>`;
      }
      h += '</div>';
    }

    el.tabContent.innerHTML = h;
    el.tabContent.querySelectorAll('[data-buy]').forEach(
      (b) =>
        (b.onclick = () => {
          orderBox(g, b.dataset.buy);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-buy-plan]').forEach(
      (b) =>
        (b.onclick = () => {
          const report = buildSalesReport(g.state, g.runtime.stats);
          const plan = restockPlan(g.state, report, {
            incoming: incomingBoxUnits(g.runtime)
          });
          if (!plan.boxes || plan.total > g.state.cash) return;
          for (const item of plan.items) orderBox(g, item.pid, item.boxes);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-cover]').forEach(
      (b) =>
        (b.onclick = () => {
          g.state.coverDays = sanitizeCoverDays(
            coverDays(g.state) + Number(b.dataset.cover) * COVER_STEP
          );
          g.save();
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-lic]').forEach(
      (b) =>
        (b.onclick = () => {
          buyLicense(g, b.dataset.lic);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-build]').forEach(
      (b) =>
        (b.onclick = () => {
          buyFurniture(g, b.dataset.build);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-expand]').forEach(
      (b) =>
        (b.onclick = () => {
          expandStore(g);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-hire]').forEach(
      (b) =>
        (b.onclick = () => {
          hire(g, b.dataset.hire);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-price-up]').forEach(
      (b) =>
        (b.onclick = () => {
          const pid = b.dataset.priceUp;
          setSellPrice(g, pid, currentSellPrice(g, pid) + 0.1);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-price-down]').forEach(
      (b) =>
        (b.onclick = () => {
          const pid = b.dataset.priceDown;
          setSellPrice(g, pid, currentSellPrice(g, pid) - 0.1);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-order-accept]').forEach(
      (b) =>
        (b.onclick = () => {
          acceptOrder(g, b.dataset.orderAccept);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-order-cancel]').forEach(
      (b) =>
        (b.onclick = () => {
          if (!confirm('Cancel this online order and return its reserved stock?')) return;
          cancelActiveOrder(g);
          this.render();
        })
    );
    el.tabContent.querySelectorAll('[data-price-reset]').forEach(
      (b) =>
        (b.onclick = () => {
          resetSellPrice(g, b.dataset.priceReset);
          this.render();
        })
    );
    const rename = document.getElementById('renameBtn');
    if (rename)
      rename.onclick = () => {
        const v = document.getElementById('nameInput').value.trim().toUpperCase() || 'FRESH MART';
        setStoreName(g, v);
        this.render();
      };
  }
}

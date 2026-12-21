import * as THREE from 'three';
import { MAX_CUSTOMERS, CATEGORIES, PRODUCTS } from '../data/products.js';
import { pick, rand, rounded } from '../utils/math.js';
import { emojiTexture } from '../utils/textures.js';
import {
  currentSellPrice,
  priceAccepted,
  overpricedProducts,
  addPriceRejections
} from '../systems/Pricing.js';
import { onHappyCustomer, onAngryCustomer } from '../systems/Reputation.js';
import { noteMissedDemand, recordBasketSale, stockoutProducts } from '../systems/Sales.js';
import { cloneCharacter, loadModel } from '../utils/AssetLoader.js';
import { refreshShelfVisual } from '../world/ShelfFactory.js';
import {
  CITY_PEDESTRIAN_CHARACTERS,
  pickCustomerCharacter,
  pickCustomerType
} from '../data/customers.js';
import { makeCarryProp, releaseCarryProp } from './CustomerProps.js';

// Clips that play once and clamp; everything else loops.
const ONE_SHOT = new Set([
  'PickItem',
  'PlaceItem',
  'Checkout',
  'Greet',
  'Stop',
  'TurnLeft',
  'TurnRight',
  'ReachHigh'
]);

const WALK_SPEED = (character) =>
  character.speed * (character.carry === 'cart' ? 0.82 : character.carry === 'basket' ? 0.92 : 1);

const randInt = (min, max) => Math.floor(rand(min, max + 1));

function makeEmoji(height) {
  const s = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: emojiTexture('😊'),
      transparent: true,
      depthTest: false
    })
  );
  s.scale.set(0.7, 0.7, 1);
  s.position.y = height + 0.55;
  s.visible = false;
  return s;
}

export function showEmoji(c, emoji, sec = 2.2) {
  c.emoji.material.map.dispose();
  c.emoji.material.map = emojiTexture(emoji);
  c.emoji.material.needsUpdate = true;
  c.emoji.visible = true;
  c.emojiTimer = sec;
}

function setupAnimations(c, model, clips) {
  c.mixer = new THREE.AnimationMixer(model);
  c.actions = {};
  for (const clip of clips || []) {
    try {
      const action = c.mixer.clipAction(clip);
      if (ONE_SHOT.has(clip.name)) {
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      } else {
        action.setLoop(THREE.LoopRepeat, Infinity);
      }
      c.actions[clip.name] = action;
    } catch (err) {
      console.warn('[Customer] clipAction failed', clip.name, err);
    }
  }
  c.currentAnim = null;
  c.animLock = 0;
  c.lockedAnim = null;
  playAnim(c, 'Idle', 0);
}

export function playAnim(c, name, fade = 0.22, lock = 0) {
  if (!c.actions) return;
  if (c.animLock > 0 && name !== c.lockedAnim) return;
  const next = c.actions[name];
  if (!next) return;
  if (c.currentAnim === name && c.animLock <= 0) return;
  const prev = c.currentAnim ? c.actions[c.currentAnim] : null;
  next.reset();
  next.setEffectiveTimeScale(1);
  next.setEffectiveWeight(1);
  next.fadeIn(fade);
  next.play();
  if (prev && prev !== next) prev.fadeOut(fade);
  c.currentAnim = name;
  if (lock > 0) {
    c.animLock = lock;
    c.lockedAnim = name;
  }
}

function desiredAnim(c) {
  if (c.animLock > 0) return c.lockedAnim;
  if (c.moving) {
    if (c.character.carry === 'cart') return 'WalkCart';
    if (c.character.carry === 'basket') return 'WalkBasket';
    return 'Walk';
  }
  if (c.state === 'wait' || c.state === 'queue') return 'Wait';
  if (c.state === 'browse' && c.lookTimer > 0) return 'LookAround';
  if (c.character.carry === 'cart' && c.actions.IdleCart) return 'IdleCart';
  if (c.character.carry === 'basket' && c.actions.IdleBasket) return 'IdleBasket';
  return 'Idle';
}

function updateAnim(c, dt) {
  if (c.mixer) c.mixer.update(dt);
  if (c.animLock > 0) {
    c.animLock -= dt;
    if (c.animLock <= 0) c.lockedAnim = null;
    return;
  }
  playAnim(c, desiredAnim(c));
}

function spawnSpot(game, pending) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const x = rand(-3.4, 3.4);
    const z = 15.2 + rand(0, 1.8);
    const clear =
      game.runtime.customers.every(
        (c) => Math.hypot(c.group.position.x - x, c.group.position.z - z) > 1.05
      ) && pending.every((p) => Math.hypot(p[0] - x, p[1] - z) > 1.05);
    if (clear) return [x, z];
  }
  return null;
}

/** Prefer a character that is not already in the store or still loading. */
function pickFreshCharacter(game, pending) {
  const present = new Set([...game.runtime.customers.map((c) => c.character.id), ...pending]);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const character = pickCustomerCharacter();
    if (!present.has(character.id)) return character;
  }
  return pickCustomerCharacter();
}

export function spawnCustomer(game) {
  const pending = (game.runtime.pendingSpawns ||= []);
  const pendingChars = (game.runtime.pendingCharacters ||= []);
  if (game.runtime.customers.length + pending.length >= MAX_CUSTOMERS) return;
  const spot = spawnSpot(game, pending);
  if (!spot) return;
  pending.push(spot);

  const character = pickFreshCharacter(game, pendingChars);
  pendingChars.push(character.id);
  const type = pickCustomerType();
  const token = game.runtime.spawnToken || 0;
  const release = () => {
    const index = pending.indexOf(spot);
    if (index >= 0) pending.splice(index, 1);
    const charIndex = pendingChars.indexOf(character.id);
    if (charIndex >= 0) pendingChars.splice(charIndex, 1);
  };
  cloneCharacter(character.file)
    .then((model) => {
      release();
      // The store may have closed (or been reset) while the GLB was loading.
      if (!model || token !== (game.runtime.spawnToken || 0)) return;
      if (game.runtime.customers.length >= MAX_CUSTOMERS) return;

      const emoji = makeEmoji(character.height);
      model.add(emoji);
      model.position.set(spot[0], 0, spot[1]);
      model.scale.setScalar(1);
      model.rotation.y = Math.PI;
      game.scene.add(model);

      const prop = makeCarryProp(character.carry, character.height);
      if (prop) model.add(prop);

      const c = {
        group: model,
        character,
        type,
        height: character.height,
        carry: character.carry,
        prop,
        mixer: null,
        actions: null,
        currentAnim: null,
        animLock: 0,
        lockedAnim: null,
        lookTimer: 0,
        emoji,
        state: 'enter',
        timer: 0,
        basket: [],
        basketTarget: randInt(type.items[0], type.items[1]),
        attempts: 0,
        reportedOverpriced: false,
        queueIndex: -1,
        emojiTimer: 0,
        visits: 0,
        moving: false,
        walkPhase: rand(0, 6),
        pref: pick(CATEGORIES),
        patience: randInt(type.patience[0], type.patience[1]),
        prefFound: false,
        exitTarget: { x: rand(-1.6, 1.6), z: 16.5 }
      };
      const clips = model.userData?.animations || [];
      setupAnimations(c, model, clips);
      game.runtime.customers.push(c);
    })
    .catch((err) => {
      release();
      console.warn('[Customer] spawn failed', err);
    });
}

export const basketTotal = (game, c) =>
  rounded(c.basket.reduce((t, pid) => t + currentSellPrice(game, pid), 0));

// A shopper who finds their preferred category leaves a tip at the till. The
// basket and tip are calculated in one place so the checkout UI, cash payments
// and the cashier all charge the same amount.
export function saleBreakdown(game, c) {
  const subtotal = basketTotal(game, c);
  const tip = c.prefFound ? rounded(subtotal * (c.type?.tipRate || 0)) : 0;
  return { subtotal, tip, total: rounded(subtotal + tip) };
}

function removeCustomer(game, c, index) {
  game.scene.remove(c.group);
  if (c.mixer) c.mixer.stopAllAction();
  if (c.emoji?.material) {
    c.emoji.material.map?.dispose();
    c.emoji.material.dispose();
  }
  releaseCarryProp(c.prop);
  game.runtime.customers.splice(index, 1);
}

export function clearCustomers(game) {
  game.runtime.spawnToken = (game.runtime.spawnToken || 0) + 1;
  game.runtime.pendingSpawns = [];
  game.runtime.pendingCharacters = [];
  for (const c of game.runtime.customers) {
    game.scene.remove(c.group);
    if (c.mixer) c.mixer.stopAllAction();
    if (c.emoji?.material) {
      c.emoji.material.map?.dispose();
      c.emoji.material.dispose();
    }
    releaseCarryProp(c.prop);
  }
  game.runtime.customers = [];
}

export function reindexQueue(game) {
  let n = 0;
  for (const c of game.runtime.customers) {
    if (c.state === 'queue' || c.state === 'wait') c.queueIndex = n++;
  }
}

export function waitingCustomer(game) {
  const w = game.runtime.customers.filter((c) => c.state === 'wait' && c.queueIndex === 0);
  return w.length ? w[0] : null;
}

export function doAutoCheckout(game, c) {
  const { total, tip } = saleBreakdown(game, c);
  game.state.cash = rounded(game.state.cash + total);
  game.state.lifetimeRevenue = rounded(game.state.lifetimeRevenue + total);
  game.runtime.stats.revenue += total;
  game.runtime.stats.tips = rounded((game.runtime.stats.tips || 0) + tip);
  recordBasketSale(game, c.basket);
  game.runtime.stats.happy++;
  onHappyCustomer(game);
  showEmoji(c, '😊', 2);
  c.state = 'happy';
  game.audio.play('success');
  game.ui.updateHUD();
  game.save();
}

/** Begin loading the six models shared with the city pedestrians. */
export function warmCustomerModels() {
  return Promise.all(CITY_PEDESTRIAN_CHARACTERS.map((c) => loadModel(c.file))).catch((err) => {
    console.warn('[Customer] warm-up skipped', err);
  });
}

// Price sensitivity: a shopper only considers stocked shelves inside their
// type's tolerance, so an empty list means every price on the floor is too high
// for them.
export function affordableShelves(game, shelves, type) {
  const tolerance = type?.priceTolerance ?? 1.2;
  return shelves.filter((s) => s.stock > 0 && priceAccepted(game, s.productId, tolerance));
}

// One browse tick: head to the till with a full basket, walk to a shelf the
// shopper accepts, or give up when the store has nothing they will pay for.
function browseForItem(game, c) {
  const stats = game.runtime.stats;
  // A shopper who finds a sold-out shelf is unmet demand. Count it once per
  // product per visit; it feeds the order suggestion, not the pricing tab.
  noteMissedDemand(stats, stockoutProducts(game.runtime.shelves), c);
  const stocked = game.runtime.shelves.filter((s) => s.stock > 0);
  const affordable = affordableShelves(game, stocked, c.type);

  const goToQueue = () => {
    c.state = 'queue';
    c.timer = 0;
  };
  const leaveAngry = () => {
    stats.angry++;
    onAngryCustomer(game);
    showEmoji(c, '😠', 2.5);
    c.state = 'angry';
    game.audio.play('error');
  };

  if (c.basket.length >= c.basketTarget) return goToQueue();

  // Count what this shopper refuses once, so the pricing tab reports real
  // turn-aways per product instead of a single day-wide counter.
  if (!c.priceChecked) {
    c.priceChecked = true;
    addPriceRejections(stats, overpricedProducts(game, stocked, c.type));
  }

  if (stocked.length === 0) {
    stats.emptyShelf = (stats.emptyShelf || 0) + 1;
    return c.basket.length > 0 ? goToQueue() : leaveAngry();
  }

  if (affordable.length === 0) {
    c.attempts++;
    if (!c.reportedOverpriced) {
      c.reportedOverpriced = true;
      stats.overpriced = (stats.overpriced || 0) + 1;
      showEmoji(c, '💸', 1.8);
    }
    if (c.basket.length > 0) return goToQueue();
    if (c.attempts >= c.basketTarget + 2) {
      stats.walkouts = (stats.walkouts || 0) + 1;
      return leaveAngry();
    }
    c.timer = rand(0.8, 1.5);
    return;
  }

  // Shelves keep changing under the shopper; take what is in the basket rather
  // than looping forever.
  if (c.attempts >= c.basketTarget + 6) {
    return c.basket.length > 0 ? goToQueue() : leaveAngry();
  }

  c.attempts++;
  const preferred = affordable.filter((s) => PRODUCTS[s.productId].category === c.pref);
  const sh = pick(preferred.length ? preferred : affordable);
  const [sx, sz] = game.spot(sh.spot);
  c.browseTarget = [sx, sz + 1.3, sh];
  c.state = 'toShelf';
}

export function updateCustomers(game, dt) {
  const { runtime, state } = game;
  reindexQueue(game);
  for (let i = runtime.customers.length - 1; i >= 0; i--) {
    const c = runtime.customers[i];
    c.moving = false;
    if (c.emojiTimer > 0) {
      c.emojiTimer -= dt;
      if (c.emojiTimer <= 0) c.emoji.visible = false;
    }
    if (c.lookTimer > 0) c.lookTimer -= dt;

    if (c.state === 'enter') {
      if (moveToward(c, pick([-4, -2, 0, 2, 4]), 7, WALK_SPEED(c.character), dt)) {
        c.state = 'browse';
        c.timer = 0;
        c.lookTimer = rand(2.5, 5);
      }
    } else if (c.state === 'browse') {
      c.timer -= dt;
      if (c.timer <= 0) browseForItem(game, c);
    } else if (c.state === 'toShelf') {
      const t = c.browseTarget;
      if (moveToward(c, t[0], t[1], WALK_SPEED(c.character), dt)) {
        const sh = runtime.shelves.find((s) => s === t[2]);
        if (sh && sh.stock > 0) {
          sh.stock--;
          refreshShelfVisual(sh.spot, sh.group, sh, game);
          game.syncShelfData();
          c.basket.push(sh.productId);
          if (PRODUCTS[sh.productId].category === c.pref) c.prefFound = true;
          game.audio.play('scan');
          c.visits++;
          playAnim(c, 'PickItem', 0.12, 1.35);
        }
        c.state = 'browse';
        c.timer = rand(0.8, 1.6);
        c.lookTimer = rand(4, 9);
      }
    } else if (c.state === 'queue') {
      if (c.queueIndex < 0)
        c.queueIndex = runtime.customers.filter((x) => x.state === 'queue' && x !== c).length;
      if (moveToward(c, 7, 6.2 - c.queueIndex * 1.1, WALK_SPEED(c.character) * 0.95, dt)) {
        c.state = 'wait';
        c.timer = 0;
        if (c.queueIndex === 0) playAnim(c, 'Checkout', 0.2, 1.2);
      }
    } else if (c.state === 'wait') {
      c.patience -= dt;
      if (c.patience <= 0) {
        runtime.stats.queueWalkouts = (runtime.stats.queueWalkouts || 0) + 1;
        runtime.stats.angry++;
        onAngryCustomer(game);
        showEmoji(c, '😡', 2.5);
        game.audio.play('error');
        c.state = 'angry';
        reindexQueue(game);
        continue;
      }
      if (state.staff.cashier && !runtime.checkoutCustomer && c.queueIndex === 0) {
        c.timer += dt;
        if (c.timer > 1.4) doAutoCheckout(game, c);
      }
    } else if (c.state === 'happy' || c.state === 'angry') {
      const exit = c.exitTarget || { x: 0, z: 16.5 };
      if (moveToward(c, exit.x, exit.z, WALK_SPEED(c.character) * 1.35, dt)) {
        removeCustomer(game, c, i);
        reindexQueue(game);
        continue;
      }
    }
    updateAnim(c, dt);
  }
}

function moveToward(c, tx, tz, speed, dt) {
  const g = c.group;
  const dx = tx - g.position.x;
  const dz = tz - g.position.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.15) {
    c.moving = false;
    return true;
  }
  const step = Math.min(d, speed * dt);
  g.position.x += (dx / d) * step;
  g.position.z += (dz / d) * step;
  const targetYaw = Math.atan2(dx, dz);
  let delta = targetYaw - g.rotation.y;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  const turn = Math.min(1, dt * 9);
  g.rotation.y += delta * turn;
  c.moving = true;
  return false;
}

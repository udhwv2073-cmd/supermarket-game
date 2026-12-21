import * as THREE from 'three';
import {
  SHELF_SPOTS,
  DAY_SECONDS,
  PRODUCTS,
  WAGE_RESTOCKER,
  WAGE_CASHIER
} from '../data/products.js';
import { clamp, rounded } from '../utils/math.js';
import { loadGame, saveGame, defaultState, deleteSave } from './SaveSystem.js';
import { createDebouncedSave } from './saveScheduler.js';
import AudioManager from './Audio.js';
import Input from './Input.js';
import Lighting from '../world/Lighting.js';
import StoreWorld from '../world/StoreWorld.js';
import CityWorld from '../world/CityWorld.js';
import CityLife from '../world/CityLife.js';
import {
  createShelfMesh,
  refreshShelfVisual,
  preloadProductModels
} from '../world/ShelfFactory.js';
import Player from '../entities/Player.js';
import {
  spawnCustomer,
  updateCustomers,
  clearCustomers,
  warmCustomerModels
} from '../entities/Customer.js';
import { updateStaff, resetStaffTimers } from '../entities/Staff.js';
import UIManager from '../ui/UIManager.js';
import CheckoutSystem from '../systems/CheckoutSystem.js';
import { findInteract, interact, updatePrompt } from '../systems/Interaction.js';
import { spawnDelivery } from '../systems/DeliverySystem.js';
import { fluctuatePrices, wages, operatingCost } from '../systems/EconomySystem.js';
import { spawnRate } from '../systems/Reputation.js';
import { evaluateObjective } from '../systems/Objectives.js';
import {
  dayAlreadyClosed,
  dayRecord,
  missedTotal,
  safeTodayStats,
  snapshotTodayStats,
  topSellers
} from '../systems/Analytics.js';
import { checkAchievements } from '../systems/Achievements.js';
import { customerReviews } from '../systems/Reviews.js';
import { WebGLGuard, WEBGL_LOST } from './WebGLGuard.js';
import BuildSystem from '../systems/BuildSystem.js';
import BusinessSystem from '../systems/BusinessSystem.js';
import ShopActivities from '../systems/ShopActivities.js';
import { createFixtureMesh } from '../world/FixtureFactory.js';
import { closeOnlineDay, ensureOnlineDay, updateOnlineOrders } from '../systems/OnlineOrders.js';

// One fresh set of day counters. Live gameplay and a new day both start here.
function emptyStats() {
  return {
    revenue: 0,
    tips: 0,
    stockCost: 0,
    happy: 0,
    angry: 0,
    recycle: 0,
    buildCost: 0,
    overpriced: 0,
    walkouts: 0,
    queueWalkouts: 0,
    emptyShelf: 0,
    priceRejections: {},
    sales: {},
    missed: {}
  };
}

export default class Game {
  constructor(webglGuard = new WebGLGuard()) {
    this.mode = 'start';
    this.toastTimer = 0;
    this.lastTime = performance.now();
    this.lastAutosave = 0;
    this.needsRender = true;
    this.interactTimer = 0;
    // E2E uses this to exercise the simulation loop without paying for software
    // WebGL rendering. Normal gameplay never sets this query flag.
    this.renderEnabled = !location.search.includes('no_render=1');

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Moving characters and traffic still need shadows, but refreshing a full
    // city shadow pass every frame is wasteful. Refresh it every third frame;
    // the 50 ms lag is invisible at normal walking speed.
    this.renderer.shadowMap.autoUpdate = false;
    this.shadowTick = 0;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    document.getElementById('app').appendChild(this.renderer.domElement);

    this.webgl = webglGuard;
    this.renderer.domElement.addEventListener('webglcontextlost', (e) => this.webgl.lost(e));
    this.renderer.domElement.addEventListener('webglcontextrestored', () => this.webgl.restored());

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.1, 200);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    this.state = loadGame() || defaultState();
    const restored = safeTodayStats(this.state.todayStats, this.state.day, this.state.clock);
    this.runtime = {
      elapsed: this.state.clock || 0,
      stats: Object.keys(restored).length ? snapshotTodayStats(restored) : emptyStats(),
      shelves: [],
      fixtures: [],
      boxes: [],
      customers: [],
      carried: null,
      checkoutCustomer: null,
      boost: null
    };

    this.audio = new AudioManager();
    this.audio.setVolume(this.state.volume ?? 0.8);
    this.lighting = new Lighting(this.scene);
    this.world = new StoreWorld(this);
    this.city = new CityWorld(this);
    this.cityLife = new CityLife(this, this.city);
    this.player = new Player(this);
    this.ui = new UIManager(this);
    this.input = new Input(this);
    this.checkout = new CheckoutSystem(this);
    this.buildSystem = new BuildSystem(this);
    this.businessSystem = new BusinessSystem(this);
    this.shopActivities = new ShopActivities(this);
    this.applyGraphics();

    // Frequent gameplay saves are coalesced into one localStorage write.
    this.saveScheduler = createDebouncedSave(() => this.writeSave(), 400);

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
      this.needsRender = true;
    });

    // A hidden/closing page may not run pending timers, so persist now.
    addEventListener('pagehide', () => this.saveScheduler.flush());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.saveScheduler.flush();
    });
  }

  setMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    if (mode !== 'playing') this.input?.clearKeys();
    this.ui?.syncMode?.(mode);
  }

  startPlaying() {
    this.setMode('playing');
    this.ui.hideAll();
    this.input.clearKeys();
    this.interactTimer = 0;
    this.lastTime = performance.now();
    if (this.input.wantsPointerLock) this.input.requestLock();
    if (this.pendingAchievements?.length) {
      this.announceAchievements(this.pendingAchievements);
      this.pendingAchievements = [];
    }
  }

  announceAchievements(earned) {
    for (const a of earned) this.ui.toast(`${a.icon} Achievement unlocked: ${a.name}`);
  }

  pauseGame() {
    if (this.mode !== 'playing') return;
    this.setMode('paused');
    this.input.exitLock();
    this.ui.showPauseSettings();
  }

  resumeGame() {
    if (this.mode !== 'paused') return;
    this.startPlaying();
  }

  applyGraphics() {
    const g = this.state.graphics || 'high';
    const dpr = window.devicePixelRatio || 1;
    if (g === 'low') {
      this.renderer.shadowMap.enabled = false;
      this.renderer.setPixelRatio(1);
    } else if (g === 'medium') {
      this.renderer.shadowMap.enabled = true;
      this.renderer.setPixelRatio(Math.min(dpr, 1.5));
    } else {
      this.renderer.shadowMap.enabled = true;
      this.renderer.setPixelRatio(Math.min(dpr, 2));
    }
    this.renderer.shadowMap.needsUpdate = true;
    this.needsRender = true;
    this.shadowTick = 0;
    // Materials need a nudge to notice the shadow toggle.
    this.scene.traverse((o) => {
      if (o.isMesh && o.material) o.material.needsUpdate = true;
    });
  }

  spot(i) {
    return SHELF_SPOTS[i];
  }

  boot() {
    this.world.build();
    if (this.city) this.city.build();
    this.cityLife?.build?.();
    for (const shd of this.state.shelves) {
      const group = createShelfMesh(shd, this);
      this.runtime.shelves.push({ ...shd, group });
    }
    // load fixtures
    if (Array.isArray(this.state.fixtures)) {
      for (const fx of this.state.fixtures) {
        const mesh = createFixtureMesh(fx);
        this.scene.add(mesh);
        this.runtime.fixtures.push({ ...fx, group: mesh });
      }
    }
    preloadProductModels()
      .then(() =>
        this.runtime.shelves.forEach((sh) => refreshShelfVisual(sh.spot, sh.group, sh, this))
      )
      .catch((err) => console.warn('[Game] Product GLB refresh skipped.', err));
    // Warm the six most common shopper models after the first frames so the
    // first arrivals do not hitch on a cold GLB download.
    setTimeout(() => warmCustomerModels(), 1500);
    this.world.rebuildColliders();
    ensureOnlineDay(this);
    spawnDelivery(this);
    this.lastAutosave = performance.now();
    document.getElementById('loading').style.display = 'none';
    this.ui.updateHUD();
    this.ui.syncMode(this.mode);
    // Old saves may already satisfy milestones that had no system yet.
    this.pendingAchievements = checkAchievements(this.state);
    if (this.pendingAchievements.length) this.save(false, true);
    this.player.updateCamera(1.7);
    this.needsRender = true;
    requestAnimationFrame((t) => this.animate(t));
  }

  animate(now) {
    requestAnimationFrame((t) => this.animate(t));
    // Don't burn CPU/GPU on a tab the player can't see; also avoids a large
    // dt spike when the tab becomes visible again.
    if (document.hidden) {
      this.lastTime = now;
      return;
    }
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.ui.el.msg.style.opacity = 0;
    }

    // Menus, the start screen and the day summary freeze the simulation. Only
    // draw one extra frame when something outside the loop changed the scene
    // (resize, graphics setting, context restore) instead of rendering the
    // whole city at 60 fps behind an overlay.
    if (this.mode !== 'playing') {
      if (this.needsRender && this.webgl.status !== WEBGL_LOST) {
        if (this.renderEnabled) {
          this.renderer.shadowMap.needsUpdate = true;
          this.renderer.render(this.scene, this.camera);
        }
        this.needsRender = false;
      }
      return;
    }

    this.player.update(dt);
    this.updateClock(dt);
    updateOnlineOrders(this);
    updateCustomers(this, dt);
    updateStaff(this, dt);
    this.interactTimer -= dt;
    if (this.interactTimer <= 0) {
      this.interactTimer = 0.12;
      updatePrompt(this, findInteract(this));
    }
    this.buildSystem?.update?.(dt);

    this.world.updateBeacon(now / 1000);
    this.city?.update(dt, now / 1000);
    this.cityLife?.update(dt, now / 1000);
    this.ui.updateCarry(
      this.runtime.carried
        ? this.runtime.carried.trash
          ? '♻ Carrying empty box (take to dumpster)'
          : `📦 Carrying ${PRODUCTS[this.runtime.carried.productId].name} box (${this.runtime.carried.qty})`
        : ''
    );
    if (now - this.lastAutosave > 20000) {
      this.lastAutosave = now;
      this.announceAchievements(checkAchievements(this.state, this.runtime.stats));
      this.save(false);
    }
    // A lost context cannot render; Three.js rebuilds its resources on restore.
    if (this.renderEnabled && this.webgl.status !== WEBGL_LOST) {
      this.shadowTick = (this.shadowTick + 1) % 3;
      if (this.shadowTick === 0) this.renderer.shadowMap.needsUpdate = true;
      this.renderer.render(this.scene, this.camera);
    }
  }

  resumeAfterContextRestore() {
    this.lastTime = performance.now();
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.needsRender = true;
    this.renderer.shadowMap.needsUpdate = true;
  }

  updateClock(dt) {
    this.runtime.elapsed += dt;
    this.state.clock = this.runtime.elapsed;
    const t = clamp(this.runtime.elapsed / DAY_SECONDS, 0, 1);
    const minutes = 8 * 60 + t * 13 * 60;
    const h = Math.floor(minutes / 60),
      m = Math.floor(minutes % 60);
    const ap = h >= 12 ? 'PM' : 'AM';
    const hh = h % 12 || 12;
    this.ui.updateClock(`${hh}:${String(m).padStart(2, '0')} ${ap}`, this.state.day);
    this.lighting.update(t);
    if (t >= 1) this.closeStore();
    else if (Math.random() < dt * spawnRate(this)) spawnCustomer(this);
  }

  onInteract() {
    interact(this);
  }

  // The touch Use button and keyboard E mean the same thing: while building,
  // the primary action places the selected piece; otherwise it interacts.
  onPrimaryAction() {
    if (this.buildSystem?.enabled) this.buildSystem.confirmPlace();
    else this.onInteract();
  }

  collides(x, z) {
    const inStore = this.world?.collides?.(x, z) || false;
    if (inStore) return true;
    const inCity = this.city?.collides?.(x, z) || false;
    return inCity;
  }

  onDrop() {
    const box = this.runtime.carried;
    if (!box) return;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const x = this.player.pos.x + forward.x * 1.2;
    const z = this.player.pos.z + forward.z * 1.2;
    // A box dropped inside a wall would be unreachable, so refuse the drop.
    if (this.collides(x, z)) {
      this.ui.toast('No room to drop the box here');
      return;
    }
    box.group.position.set(x, 0, z);
    box.group.rotation.set(0, this.player.yaw, 0);
    this.world.interactables.push(box.group);
    this.runtime.carried = null;
    this.audio.play('place');
    this.ui.toast('Box dropped');
  }

  onEscape() {
    if (this.ui.shopUI?.isOpen?.()) {
      this.ui.shopUI.hide();
    } else if (this.ui.el.terminalOverlay.classList.contains('show')) {
      this.ui.closeTerminal();
    } else if (this.runtime.checkoutCustomer) {
      // Escape backs out of the till like the Cancel button does.
      this.checkout.cancel();
    } else if (this.mode === 'playing' && this.buildSystem?.enabled) {
      // Leave build mode in layers: a pending move first, then the mode.
      if (this.buildSystem.moveTarget) this.buildSystem.cancel();
      else this.buildSystem.stop();
      this.input?.restoreLock?.();
    } else if (this.mode === 'playing') {
      this.pauseGame();
    } else if (this.mode === 'paused' && !this.input.justUnlocked()) {
      // Escape can resume, but ignore the same keypress that the browser used
      // to release pointer lock (it arrives as an unlock first on some browsers).
      this.resumeGame();
    }
  }

  syncShelfData() {
    this.state.shelves = this.state.shelves.map((d) => ({ ...d }));
    this.runtime.shelves.forEach((sh) => {
      const d = this.state.shelves.find((x) => x.spot === sh.spot);
      if (d) d.stock = sh.stock;
    });
  }

  // Online orders reserve stock directly, so refresh only the affected shelf
  // meshes instead of rebuilding every display in the store.
  refreshShelf(sh) {
    refreshShelfVisual(sh.spot, sh.group, sh, this);
  }

  writeSave() {
    this.syncShelfData();
    this.state.todayStats =
      this.state.clock > 0
        ? { day: this.state.day, ...snapshotTodayStats(this.runtime.stats) }
        : {};
    return saveGame(this.state);
  }

  // Regular gameplay saves are debounced; manual saves and critical state
  // transitions (closing/day change) write immediately.
  save(showToast = false, critical = false) {
    if (critical || showToast) {
      this.saveScheduler.cancel();
      if (this.writeSave() && showToast) this.ui.toast('💾 Game saved');
      return true;
    }
    this.saveScheduler.schedule();
    return false;
  }

  newGame() {
    // Prevent the pagehide flush from re-creating the save we just deleted.
    this.saveScheduler?.cancel();
    deleteSave();
    location.reload();
  }

  closeStore() {
    if (this.mode === 'summary') return;
    this.setMode('summary');
    this.input.exitLock();
    // Loading a save written after closing resumes at the end of the same day.
    // Its row is already in history, so show that instead of recording it twice.
    if (dayAlreadyClosed(this.state.history, this.state.day, this.state.clock)) {
      const saved = this.state.history[this.state.history.length - 1];
      this.ui.summary.render({
        day: saved.day,
        revenue: saved.revenue,
        stockCost: saved.stockCost || 0,
        wages: saved.wages || 0,
        upkeep: saved.upkeep || 0,
        recycle: saved.recycle || 0,
        bonus: saved.bonus || 0,
        objective: null,
        net: saved.net || 0,
        happy: saved.happy || 0,
        angry: saved.angry || 0,
        cash: this.state.cash,
        tips: saved.tips || 0,
        reviews: customerReviews(saved),
        achievements: [],
        bestSellers: topSellers(saved.sales),
        missed: missedTotal(saved.missed)
      });
      return;
    }
    const wage = wages(this);
    const upkeep = operatingCost(this);
    const st = this.runtime.stats;
    closeOnlineDay(this);
    const { obj, progress, met, bonus } = evaluateObjective(this);
    this.state.cash = rounded(this.state.cash - wage - upkeep + bonus);
    const net = rounded(st.revenue + st.recycle + bonus - st.stockCost - wage - upkeep);
    const record = dayRecord(this.state, st, { net, wages: wage, upkeep, bonus });
    const reviews = customerReviews(record);
    if (!Array.isArray(this.state.history)) this.state.history = [];
    this.state.history.push(record);
    if (this.state.history.length > 60)
      this.state.history.splice(0, this.state.history.length - 60);
    const earned = checkAchievements(this.state, null, record);
    if (this.state.cash < WAGE_RESTOCKER) this.state.staff.restocker = false;
    if (this.state.cash < WAGE_CASHIER) this.state.staff.cashier = false;
    this.ui.summary.render({
      day: this.state.day,
      revenue: st.revenue,
      stockCost: st.stockCost,
      wages: wage,
      upkeep,
      recycle: st.recycle,
      bonus,
      objective: { text: obj.text, progress, target: obj.target, met },
      net,
      happy: st.happy,
      angry: st.angry,
      cash: this.state.cash,
      tips: st.tips || 0,
      reviews,
      achievements: earned,
      bestSellers: topSellers(record.sales),
      missed: missedTotal(record.missed)
    });
    this.save(false, true);
    this.announceAchievements(earned);
  }

  nextDay() {
    this.state.day++;
    this.runtime.elapsed = 0;
    this.state.clock = 0;
    this.state.todayStats = {};
    this.runtime.stats = emptyStats();
    clearCustomers(this);
    resetStaffTimers();
    fluctuatePrices(this);
    ensureOnlineDay(this);
    this.startPlaying();
    spawnDelivery(this);
    this.ui.updateHUD();
    this.save(false, true);
    this.ui.toast(`Day ${this.state.day} begins — new prices & delivery!`);
  }
}

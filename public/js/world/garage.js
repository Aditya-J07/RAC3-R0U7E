/**
 * Dedicated 3D Showroom Garage for RAC3 R0U7E.
 * Inspired by carvisualizer.plus360degrees.com/threejs/ (turntable showroom & orbit camera)
 * and threejs.org/examples/webgl_materials_car.html (RoomEnvironment IBL, clearcoat paint & glass).
 *
 * Strictly for browsing and selecting vehicles (no paint/wheel/bodykit/upgrade/tuning menus).
 */

import { THREE, createRenderer, buildVehicleMesh, applyShowroomMaterials, disposeClonedMaterials, createCarAudio, preloadCarModel, loadGlbModel } from './three-helpers.js';
import { VEHICLE_CONFIGS } from './vehicle-configs.js';
import { isCarUnlocked, getJeskoUnlockStatus } from './unlock-progress.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export const GARAGE_CAR_ORDER = [
  'jesko',
  'veyron',
  'aventador',
  'ferrari',
  'amg2020',
  'r8',
  'bmwm4',
  'bmw',
  'supra',
  'skyline',
  'challenger',
  'nano',
  'cybertruck'
];

function isMobileGarage() {
  return typeof window !== 'undefined' && ((window.matchMedia && window.matchMedia('(pointer: coarse) and (hover: none)').matches) || window.innerWidth <= 900);
}

// Preload low-poly garage GLB immediately on desktop so opening the Garage feels instant
let _garagePreloadProm = null;
function getGarageModelPromise() {
  if (!_garagePreloadProm) {
    _garagePreloadProm = loadGlbModel('/assets/racing/garage.glb', { groundY: false, castShadow: false, receiveShadow: true })
      .catch((err) => { _garagePreloadProm = null; throw err; });
  }
  return _garagePreloadProm;
}
if (typeof window !== 'undefined' && !isMobileGarage()) {
  setTimeout(() => { getGarageModelPromise().catch(() => {}); }, 250);
}

export function mountGarageShowroom(container, {
  quality = 'medium',
  initialCar = 'ferrari',
  savedCar = 'ferrari',
  inRaceMode = false,
  onSelectCar = () => {},
  onPlaySolo = () => {},
  onBack = () => {}
} = {}) {
  const mobileStatsOnly = isMobileGarage();
  const validCars = GARAGE_CAR_ORDER.filter((id) => Boolean(VEHICLE_CONFIGS[id]));
  let currentIdx = Math.max(0, validCars.indexOf(initialCar));
  let rememberedCar = VEHICLE_CONFIGS[savedCar] ? savedCar : validCars[0];

  container.innerHTML = `
    <div class="rac3-garage ${mobileStatsOnly ? 'rac3-garage-mobile' : ''}">
      <div id="rac3GarageCanvas" class="rac3-garage-canvas"></div>
      <div class="rac3-garage-top">
        <button type="button" class="rac3-btn" id="rac3GarBackTop">← BACK</button>
        <div class="rac3-garage-heading">
          <span class="rac3-eyebrow">SHOWROOM BROWSER</span>
          <h2>3D GARAGE</h2>
        </div>
        <div class="rac3-pill" id="rac3GarRemembered">Selected: ${(VEHICLE_CONFIGS[rememberedCar] || VEHICLE_CONFIGS.bmw).name}</div>
      </div>

      <aside class="rac3-garage-specs" id="rac3GarSpecs"></aside>

      <div class="rac3-garage-nav">
        <button type="button" class="rac3-arrow-btn" id="rac3GarPrev" aria-label="Previous car" style="display:inline-flex;align-items:center;gap:6px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>PREV</button>
        <div class="rac3-garage-counter">
          <strong id="rac3GarTitle">Car Name</strong>
          <span id="rac3GarIndex">1 / ${validCars.length}</span>
        </div>
        <button type="button" class="rac3-arrow-btn" id="rac3GarNext" aria-label="Next car" style="display:inline-flex;align-items:center;gap:6px;">NEXT<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></button>
      </div>

      <div class="rac3-garage-actions">
        <button type="button" class="rac3-btn gold" id="rac3GarSelect">${inRaceMode ? 'SELECT &amp; APPLY' : 'SELECT CAR'}</button>
        <button type="button" class="rac3-btn primary" id="rac3GarPlay">${inRaceMode ? 'RETURN TO RACE →' : 'PLAY SOLO →'}</button>
        <button type="button" class="rac3-btn" id="rac3GarBack">BACK</button>
      </div>
    </div>
  `;

  const canvasWrap = container.querySelector('#rac3GarageCanvas');
  const specsEl = container.querySelector('#rac3GarSpecs');
  const titleEl = container.querySelector('#rac3GarTitle');
  const indexEl = container.querySelector('#rac3GarIndex');
  const remEl = container.querySelector('#rac3GarRemembered');
  const selectBtn = container.querySelector('#rac3GarSelect');
  const playBtn = container.querySelector('#rac3GarPlay');

  const rendererObj = mobileStatsOnly ? null : createRenderer(canvasWrap, quality);
  const renderer = rendererObj ? rendererObj.renderer : null;
  let scene = null, pmrem = null, envTex = null, camera = null, controls = null;
  const carStage = new THREE.Group();
  const camBounds = { minX: -6.5, maxX: 6.5, minY: 0.45, maxY: 3.6, minZ: -5.5, maxZ: 6.5 };
  let garageModel = null;
  let disposed = false;

  if (!mobileStatsOnly && renderer) {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0c10);
    scene.fog = new THREE.FogExp2(0x0b0c10, 0.036);

    pmrem = new THREE.PMREMGenerator(renderer);
    envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;

    const w = canvasWrap.clientWidth || window.innerWidth || 1280;
    const h = canvasWrap.clientHeight || window.innerHeight || 720;
    camera = new THREE.PerspectiveCamera(40, w / h, 0.2, 80);
    camera.position.set(4.2, 1.55, 5.2);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = false;
    controls.minDistance = 3.2;
    controls.maxDistance = 6.2;
    controls.minPolarAngle = 0.30;
    controls.maxPolarAngle = Math.PI * 0.465;
    controls.target.set(0, 0.58, 0);
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.72;

    getGarageModelPromise()
      .then((model) => {
        if (disposed) return;
        const gClone = model.clone(true);
        gClone.position.set(0, 0, 0);
        gClone.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(gClone);
        const center = box.getCenter(new THREE.Vector3());
        gClone.position.x = -center.x;
        gClone.position.z = -center.z + 2.0;
        gClone.position.y = 0;
        gClone.updateMatrixWorld(true);
        const floorRc = new THREE.Raycaster(new THREE.Vector3(0, 1.5, 0), new THREE.Vector3(0, -1, 0));
        const floorHits = floorRc.intersectObject(gClone, true);
        if (floorHits.length > 0) {
          gClone.position.y -= floorHits[0].point.y;
          gClone.updateMatrixWorld(true);
        }
        gClone.traverse((o) => {
          if (o.isMesh) {
            o.receiveShadow = true;
            if (o.material) {
              const mats = Array.isArray(o.material) ? o.material : [o.material];
              mats.forEach((m) => { m.side = THREE.DoubleSide; });
            }
          }
        });
        garageModel = gClone;
        scene.add(gClone);

        const finalBox = new THREE.Box3().setFromObject(gClone);
        const wallPad = 1.6;
        camBounds.minX = finalBox.min.x + wallPad;
        camBounds.maxX = finalBox.max.x - wallPad;
        camBounds.minY = 0.5;
        camBounds.maxY = Math.min(3.8, Math.max(2.2, finalBox.max.y - 1.2));
        camBounds.minZ = finalBox.min.z + wallPad;
        camBounds.maxZ = finalBox.max.z - wallPad;
        const maxR = Math.max(3.6, Math.min(6.4, (finalBox.max.x - finalBox.min.x) * 0.36, (finalBox.max.z - finalBox.min.z) * 0.32));
        controls.maxDistance = maxR;
        renderer.shadowMap.needsUpdate = true;
      })
      .catch(() => {});

    const hemi = new THREE.HemisphereLight(0xe2e8f0, 0x0f172a, 0.7);
    scene.add(hemi);

    const keySpot = new THREE.SpotLight(0xfffbeb, 95, 30, Math.PI * 0.28, 0.55, 1.35);
    keySpot.position.set(4.6, 8.2, 5.2);
    keySpot.castShadow = true;
    keySpot.shadow.mapSize.set(1024, 1024);
    keySpot.shadow.bias = -0.0005;
    scene.add(keySpot);
    scene.add(keySpot.target);

    const rimCyan = new THREE.DirectionalLight(0x38bdf8, 1.35);
    rimCyan.position.set(-5.5, 3.8, -5.0);
    scene.add(rimCyan);

    const fillWarm = new THREE.DirectionalLight(0xfef3c7, 0.65);
    fillWarm.position.set(5.5, 2.5, -4.5);
    scene.add(fillWarm);

    scene.add(carStage);
  }

  const previewAudio = createCarAudio(validCars[currentIdx], { startIdle: false });

  let carMesh = null;
  let swapAnim = 0;
  let swapDebounce = null;

  function renderSpecs(carId, modelLoaded = false) {
    const sp = VEHICLE_CONFIGS[carId];
    if (!sp) return;
    titleEl.textContent = sp.name;
    indexEl.textContent = modelLoaded ? `${currentIdx + 1} / ${validCars.length}` : `${currentIdx + 1} / ${validCars.length} · Loading…`;

    const unlocked = isCarUnlocked(carId);
    const unlockInfo = carId === 'jesko' ? getJeskoUnlockStatus() : null;
    const isRemembered = unlocked && carId === rememberedCar;
    if (!unlocked) {
      selectBtn.textContent = `LOCKED (${unlockInfo.count}/${unlockInfo.total})`;
      selectBtn.disabled = true;
      selectBtn.classList.remove('is-selected');
      selectBtn.style.opacity = '0.55';
      selectBtn.style.cursor = 'not-allowed';
      playBtn.disabled = true;
      playBtn.style.opacity = '0.45';
      playBtn.style.cursor = 'not-allowed';
    } else {
      selectBtn.textContent = isRemembered ? '✓ CAR SELECTED' : (inRaceMode ? 'SELECT & APPLY' : 'SELECT CAR');
      selectBtn.disabled = false;
      selectBtn.classList.toggle('is-selected', isRemembered);
      selectBtn.style.opacity = '';
      selectBtn.style.cursor = '';
      playBtn.disabled = false;
      playBtn.style.opacity = '';
      playBtn.style.cursor = '';
    }

    const engineInfo = sp.tag.split('·')[0]?.trim() || sp.variantNote;
    const rows = [
      ['Top Speed', sp.ratings.speed, `${sp.topSpeedKmh} km/h`, '#facc15'],
      ['Acceleration', sp.ratings.accel, `${sp.ratings.accel}`, '#f8fafc'],
      ['Cornering', sp.ratings.cornering, `${sp.ratings.cornering}`, '#f8fafc'],
      ['Drift', sp.ratings.drift, `${sp.ratings.drift}`, '#f8fafc'],
      ['Launch', sp.ratings.launch, `${sp.ratings.launch}`, '#22d3ee'],
      ['Braking', sp.ratings.braking, `${sp.ratings.braking}`, '#ef4444']
    ];

    const lockBannerHtml = !unlocked && unlockInfo ? `
      <div style="margin:10px 0 12px;padding:10px 12px;border:1px solid rgba(250,204,21,0.45);background:rgba(24,24,27,0.88);border-radius:8px;">
        <div style="font-size:11px;font-weight:800;letter-spacing:0.08em;color:#facc15;margin-bottom:4px;">LOCKED · ${unlockInfo.count}/${unlockInfo.total} MAPS BEATEN</div>
        <div style="font-size:12px;color:#e4e4e7;line-height:1.35;margin-bottom:8px;">Beat the <strong>Try Hard</strong> bot on all 6 maps to unlock the Koenigsegg Jesko Carbon.</div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;">
          ${unlockInfo.allMaps.map((m) => `<span style="font-size:10px;padding:2px 7px;border-radius:999px;font-weight:700;background:${m.beaten ? 'rgba(34,197,94,0.2)' : 'rgba(255,255,255,0.08)'};color:${m.beaten ? '#4ade80' : '#a1a1aa'};border:1px solid ${m.beaten ? 'rgba(34,197,94,0.45)' : 'rgba(255,255,255,0.12)'};">${m.beaten ? '✓ ' : ''}${m.label}</span>`).join('')}
        </div>
      </div>
    ` : '';

    specsEl.innerHTML = `
      <div class="rac3-spec-head">
        <h3>${sp.name}</h3>
        <p>${sp.variantNote || sp.tag}</p>
      </div>
      ${lockBannerHtml}
      <div class="rac3-spec-meta">
        <div><span>ENGINE</span><strong>${engineInfo}</strong></div>
        <div><span>DRIVETRAIN</span><strong>${sp.drivetrain.layout}</strong></div>
        <div><span>GEARBOX</span><strong>${sp.drivetrain.gearboxType}</strong></div>
        <div><span>WEIGHT</span><strong>${sp.mass} kg</strong></div>
      </div>
      <div class="rac3-spec-bars">
        ${rows.map(([label, val, text, col]) => `
          <div class="rac3-stat-row">
            <div class="rac3-stat-lbl"><span>${label}</span><strong>${text}</strong></div>
            <div class="rac3-stat-track"><div class="rac3-stat-fill" style="width:${Math.max(4, Math.min(100, val))}%;background:${col}"></div></div>
          </div>
        `).join('')}
      </div>
    `;
  }

  let bgWarmStarted = false;
  function warmRemainingCars() {
    if (bgWarmStarted) return;
    bgWarmStarted = true;
    const queue = validCars.filter((cid) => cid !== validCars[currentIdx]);
    let qi = 0;
    const step = () => {
      if (disposed || qi >= queue.length) return;
      const cid = queue[qi++];
      Promise.resolve(preloadCarModel(cid)).finally(() => {
        if (!disposed) setTimeout(step, 120);
      });
    };
    setTimeout(step, 400);
  }

  function prefetchAdjacent() {
    if (mobileStatsOnly) return;
    const n = validCars.length;
    const offsets = [1, -1, 2, -2];
    const seen = new Set([validCars[currentIdx]]);
    offsets.forEach((off) => {
      const cid = validCars[(currentIdx + off + n) % n];
      if (cid && !seen.has(cid)) {
        seen.add(cid);
        preloadCarModel(cid);
      }
    });
    warmRemainingCars();
  }

  function mountCarModel(carId) {
    if (mobileStatsOnly || !renderer) return;
    if (carMesh) {
      carStage.remove(carMesh);
      disposeClonedMaterials(carMesh);
      carMesh = null;
    }
    const pendingMesh = buildVehicleMesh(carId, null, '');
    carMesh = pendingMesh;
    carMesh.position.set(0, 0, 0);
    carStage.add(carMesh);
    swapAnim = 1;
    carStage.scale.setScalar(0.94);

    const onReady = () => {
      if (carMesh !== pendingMesh || !carStage.children.includes(pendingMesh)) return;
      applyShowroomMaterials(pendingMesh);
      renderer.shadowMap.needsUpdate = true;
      renderSpecs(carId, true);
    };
    if (pendingMesh.userData.glbReady) {
      onReady();
    } else {
      pendingMesh.userData.onGlbLoaded = onReady;
    }
  }

  function showCar(idx, immediate = false) {
    currentIdx = (idx + validCars.length) % validCars.length;
    const carId = validCars[currentIdx];
    previewAudio.setCar(carId);
    renderSpecs(carId, mobileStatsOnly);
    if (mobileStatsOnly) return;
    prefetchAdjacent();
    if (swapDebounce) { clearTimeout(swapDebounce); swapDebounce = null; }
    if (immediate) {
      mountCarModel(carId);
    } else {
      swapDebounce = setTimeout(() => {
        swapDebounce = null;
        if (validCars[currentIdx] === carId) mountCarModel(carId);
      }, 45);
    }
  }

  function commitSelection() {
    const carId = validCars[currentIdx];
    if (!isCarUnlocked(carId)) return false;
    rememberedCar = carId;
    remEl.textContent = `Selected: ${(VEHICLE_CONFIGS[carId] || VEHICLE_CONFIGS.bmw).name}`;
    renderSpecs(carId, Boolean(carMesh && carMesh.userData.glbReady));
    onSelectCar(carId);
    return true;
  }

  container.querySelector('#rac3GarPrev').onclick = () => showCar(currentIdx - 1);
  container.querySelector('#rac3GarNext').onclick = () => showCar(currentIdx + 1);
  selectBtn.onclick = commitSelection;
  playBtn.onclick = () => {
    if (!commitSelection()) return;
    onPlaySolo(validCars[currentIdx]);
  };
  container.querySelector('#rac3GarBack').onclick = onBack;
  container.querySelector('#rac3GarBackTop').onclick = onBack;

  const onKey = (e) => {
    if (e.code === 'ArrowLeft' || e.code === 'KeyA') showCar(currentIdx - 1);
    else if (e.code === 'ArrowRight' || e.code === 'KeyD') showCar(currentIdx + 1);
    else if (e.code === 'Enter') commitSelection();
    else if (e.code === 'Escape') onBack();
  };
  window.addEventListener('keydown', onKey);

  showCar(currentIdx, true);

  let rafId = 0;
  let lastT = performance.now();
  const tick = (now) => {
    if (mobileStatsOnly || !renderer) return;
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;

    if (swapAnim > 0) {
      swapAnim = Math.max(0, swapAnim - dt * 5.2);
      const s = 1 - swapAnim * 0.06;
      carStage.scale.setScalar(s);
    }

    const cw = canvasWrap.clientWidth || window.innerWidth;
    const ch = canvasWrap.clientHeight || window.innerHeight;
    if (cw > 0 && ch > 0 && Math.abs(camera.aspect - cw / ch) > 0.01) {
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
      renderer.setSize(cw, ch);
    }
    controls.update();
    camera.position.x = Math.max(camBounds.minX, Math.min(camBounds.maxX, camera.position.x));
    camera.position.y = Math.max(camBounds.minY, Math.min(camBounds.maxY, camera.position.y));
    camera.position.z = Math.max(camBounds.minZ, Math.min(camBounds.maxZ, camera.position.z));
    renderer.render(scene, camera);
  };
  if (!mobileStatsOnly && renderer) rafId = requestAnimationFrame(tick);

  return function unmountGarage() {
    disposed = true;
    if (swapDebounce) { clearTimeout(swapDebounce); swapDebounce = null; }
    if (carMesh) { disposeClonedMaterials(carMesh); carMesh = null; }
    if (garageModel && scene) { scene.remove(garageModel); disposeClonedMaterials(garageModel); garageModel = null; }
    if (rafId) cancelAnimationFrame(rafId);
    window.removeEventListener('keydown', onKey);
    previewAudio.dispose();
    if (controls) controls.dispose();
    try { envTex?.dispose(); } catch {}
    try { pmrem?.dispose(); } catch {}
    if (rendererObj) rendererObj.dispose();
    container.innerHTML = '';
  };
}

/**
 * Shared 3D Loading Screen for RAC3 R0U7E.
 * Used identically for Initial Launch, Map Loading, and Transitions.
 * Features centered rotating Three.js Ferrari showroom preview + reflections
 * + bottom-right supplied speedometer + flat solid-colour loading bar.
 */

import { THREE, createRenderer, loadGlbModel, applyShowroomMaterials, disposeClonedMaterials, GLB_CARS } from './three-helpers.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

function getSavedCarId() {
  try {
    const id = localStorage.getItem('rac3.selectedCar');
    return (id && GLB_CARS[id]) ? id : 'ferrari';
  } catch {
    return 'ferrari';
  }
}

class SharedLoadingScreen {
  constructor() {
    this.el = null;
    this.canvasWrap = null;
    this.titleEl = null;
    this.subEl = null;
    this.stageEl = null;
    this.pctEl = null;
    this.barFillEl = null;
    this.needleEl = null;

    this.visible = false;
    this.progress = 0;
    this.rendererObj = null;
    this.scene = null;
    this.camera = null;
    this.pmrem = null;
    this.envTex = null;
    this.carGroup = null;
    this.rafId = 0;
    this.modelReady = false;
    this.modelLoading = false;
    this.currentCarId = null;
    this._modelPromise = null;
  }

  _ensureDom() {
    if (this.el) return;
    const div = document.createElement('div');
    div.id = 'rac3LoadScreen';
    div.className = 'rac3-load hidden';
    div.innerHTML = `
      <div id="rac3LoadCanvas" class="rac3-load-canvas"></div>
      <div class="rac3-load-vignette"></div>
      <div class="rac3-load-top">
        <div class="rac3-brand-word">RAC3 R0U7E</div>
        <div id="rac3LoadTitle" class="rac3-load-title">INITIALIZING SHOWROOM</div>
        <div id="rac3LoadSub" class="rac3-load-sub">Ferrari F8 Tributo</div>
      </div>
      <div class="rac3-load-bottom">
        <div class="rac3-load-bar-card">
          <div class="rac3-load-bar-meta">
            <span id="rac3LoadStage">Loading assets…</span>
          </div>
        </div>
        <div class="rac3-load-speedo">
          <div class="rac3-dial-wrap">
            <img src="/assets/hud/speedometer1.png" alt="Speedometer" class="rac3-dial-img">
            <img src="/assets/hud/needlelong1.png" alt="" class="rac3-dial-needle-img" id="rac3LoadNeedle">
            <img src="/assets/hud/pointershaft1.png" alt="" class="rac3-dial-cap-img">
          </div>
          <div class="rac3-load-speedo-foot">
            <span>SYSTEM LOAD</span>
            <strong id="rac3LoadPctDial">0%</strong>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(div);
    this.el = div;
    this.canvasWrap = div.querySelector('#rac3LoadCanvas');
    this.titleEl = div.querySelector('#rac3LoadTitle');
    this.subEl = div.querySelector('#rac3LoadSub');
    this.stageEl = div.querySelector('#rac3LoadStage');
    this.pctEl = div.querySelector('#rac3LoadPct');
    this.pctDialEl = div.querySelector('#rac3LoadPctDial');
    this.barFillEl = div.querySelector('#rac3LoadBarFill');
    this.needleEl = div.querySelector('#rac3LoadNeedle');
  }

  _initThree() {
    if (this.rendererObj) return;
    this._ensureDom();
    this.rendererObj = createRenderer(this.canvasWrap, 'medium');
    const { renderer } = this.rendererObj;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b0c10);
    this.scene.fog = new THREE.FogExp2(0x0b0c10, 0.032);

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envTex = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.envTex;

    const w = this.canvasWrap.clientWidth || window.innerWidth || 1280;
    const h = this.canvasWrap.clientHeight || window.innerHeight || 720;
    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.2, 80);
    this.camera.position.set(4.6, 1.85, 5.2);
    this.camera.lookAt(0, 0.58, 0);

    // Showroom studio floor + subtle shadow pad
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(22, 64),
      new THREE.MeshStandardMaterial({ color: 0x101218, roughness: 0.34, metalness: 0.45 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(2.65, 2.74, 64),
      new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;
    this.scene.add(ring);

    const plinth = new THREE.Mesh(
      new THREE.CylinderGeometry(2.65, 2.72, 0.06, 48),
      new THREE.MeshStandardMaterial({ color: 0x16181f, roughness: 0.4, metalness: 0.65 })
    );
    plinth.position.y = -0.025;
    plinth.receiveShadow = true;
    this.scene.add(plinth);

    const hemi = new THREE.HemisphereLight(0xe2e8f0, 0x0f172a, 0.65);
    this.scene.add(hemi);

    const keySpot = new THREE.SpotLight(0xfffbeb, 85, 28, Math.PI * 0.28, 0.55, 1.4);
    keySpot.position.set(4.5, 8.0, 5.0);
    keySpot.castShadow = true;
    keySpot.shadow.mapSize.set(1024, 1024);
    keySpot.shadow.bias = -0.0005;
    this.scene.add(keySpot);
    this.scene.add(keySpot.target);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 1.25);
    rimLight.position.set(-5, 3.5, -5);
    this.scene.add(rimLight);

    this.carGroup = new THREE.Group();
    this.scene.add(this.carGroup);
  }

  _loadCarPreview(carId = null) {
    const targetId = (carId && GLB_CARS[carId]) ? carId : getSavedCarId();
    if (this.currentCarId === targetId && this.modelReady) return Promise.resolve(true);
    if (this.currentCarId === targetId && this._modelPromise) return this._modelPromise;

    this.currentCarId = targetId;
    this.modelReady = false;
    this.modelLoading = true;
    const cfg = GLB_CARS[targetId] || GLB_CARS.ferrari;
    this._modelPromise = loadGlbModel(cfg.url, {
      targetLength: cfg.length,
      rotY: cfg.rotY || 0,
      groundY: true,
      castShadow: true,
      ignoreGlowBounds: true
    }).then((model) => {
      if (this.currentCarId !== targetId) return false;
      this.modelLoading = false;
      this.modelReady = true;
      if (!this.carGroup) return false;
      while (this.carGroup.children.length) {
        const old = this.carGroup.children[0];
        this.carGroup.remove(old);
        disposeClonedMaterials(old);
      }
      applyShowroomMaterials(model);
      this.carGroup.add(model);
      if (this.rendererObj?.renderer) this.rendererObj.renderer.shadowMap.needsUpdate = true;
      return true;
    }).catch(() => {
      if (this.currentCarId === targetId) this.modelLoading = false;
      return false;
    });
    return this._modelPromise;
  }

  waitModelReady(timeoutMs = 3500, carId = null) {
    const p = this._loadCarPreview(carId);
    return Promise.race([p, new Promise((res) => setTimeout(() => res(this.modelReady), timeoutMs))]);
  }

  _tick = () => {
    if (!this.visible || !this.rendererObj) {
      this.rafId = 0;
      return;
    }
    this.rafId = requestAnimationFrame(this._tick);
    const cw = this.canvasWrap.clientWidth || window.innerWidth;
    const ch = this.canvasWrap.clientHeight || window.innerHeight;
    if (cw > 0 && ch > 0 && this.camera && Math.abs(this.camera.aspect - cw / ch) > 0.01) {
      this.camera.aspect = cw / ch;
      this.camera.updateProjectionMatrix();
      this.rendererObj.renderer.setSize(cw, ch);
    }
    if (this.carGroup) {
      this.carGroup.rotation.y += 0.0055;
    }
    this.rendererObj.renderer.render(this.scene, this.camera);
  };

  show({ title = 'LOADING', subtitle = 'RAC3 R0U7E', stage = 'Preparing experience…', progress = 5, carId = null } = {}) {
    this._ensureDom();
    this._initThree();
    this._loadCarPreview(carId);

    if (this.titleEl) this.titleEl.textContent = title;
    if (this.subEl) this.subEl.textContent = subtitle;
    this.setProgress(progress, stage);
    this.visible = true;
    this.el.classList.remove('hidden');
    if (!this.rafId) this.rafId = requestAnimationFrame(this._tick);
  }

  setProgress(pct, stageText = null) {
    this.progress = Math.max(0, Math.min(100, Math.round(pct)));
    const pStr = `${this.progress}%`;
    if (this.pctEl) this.pctEl.textContent = pStr;
    if (this.pctDialEl) this.pctDialEl.textContent = pStr;
    if (this.barFillEl) this.barFillEl.style.width = pStr;
    if (this.needleEl) {
      const deg = -128 + (this.progress / 100) * 256;
      this.needleEl.style.transform = `translate(-50%,-100%) rotate(${deg.toFixed(1)}deg)`;
    }
    if (stageText && this.stageEl) this.stageEl.textContent = stageText;
  }

  hide() {
    this.visible = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.el) this.el.classList.add('hidden');
  }
}

export const loadingScreen = new SharedLoadingScreen();

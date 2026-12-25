import {
  THREE, createRenderer, createSkyAndLights, attachTouchControls, QUALITY_PRESETS,
  buildVehicleMesh, updateVehicleWheels, loadGlbModel, loadGlbWithAnimations,
  preloadCarModel, disposeClonedMaterials,
  sandTex, mvSfx, createCarAudio
} from './three-helpers.js';
import { mountGarageShowroom } from './garage.js';
import { musicManager, getAudioVolumes, setAudioVolumes } from './audio-manager.js';
import { GLB_TRACK_DEFS, buildGlbTrackWorld } from './glb-tracks.js';
import { VEHICLE_CONFIGS, DRIVING_MODES, SURFACE_DEFS } from './vehicle-configs.js';
import {
  FIXED_DT, initRapier, buildTrackPhysicsWorld, buildTestCourseScene,
  createRapierVehicle, probeSpawnSurfaceY, createPhysicsDebugOverlay
} from './physics-world.js';
import { createAiBotDriver } from './ai-bot.js';
import { getMapNavGraph } from './ai-nav-data.js';
import { createAiNavDebugOverlay } from './ai-nav-debug.js';
import { recordTryHardWin, isCarUnlocked } from './unlock-progress.js';
import { saveGhostRunIfBest, sampleGhostPose } from './ghost-recorder.js';

const CAR_SPECS = VEHICLE_CONFIGS;

/* ---------- ACTIVE TRACKS (ALPS, PARIS, BARCELONA, TOKYO, LA, TAHITI, TEST COURSE, GARAGE) ---------- */
const ALL_MAPS = {
  alps:       { label: GLB_TRACK_DEFS.alps.name,      isGlb: true },
  paris:      { label: GLB_TRACK_DEFS.paris.name,     isGlb: true },
  barcelona:  { label: GLB_TRACK_DEFS.barcelona.name, isGlb: true },
  tokyo:      { label: GLB_TRACK_DEFS.tokyo.name,     isGlb: true },
  la:         { label: GLB_TRACK_DEFS.la.name,        isGlb: true },
  tahiti:     { label: GLB_TRACK_DEFS.tahiti.name,    isGlb: true },
  testcourse: { label: 'Physics Test Course',      isGlb: false, isTestCourse: true },
  garage:     { label: '3D Desert Garage',         isGlb: false, isGarage: true }
};

export function mountCarRacing(container, hudEl, ctx) {
  const { renderer, dispose: disposeRenderer } = createRenderer(container, ctx.quality);
  let scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(68, (container.clientWidth || 800) / (container.clientHeight || 500), 0.55, 1600);

  let currentZone = ctx.zone || null;
  let isMulti = Boolean(currentZone && currentZone.players && currentZone.players.length >= 2);
  const isServerRoom = Boolean(isMulti || (currentZone && currentZone.code));
  const aiBotCfg = (!isMulti && currentZone && currentZone.meta && currentZone.meta.aiBot) ? currentZone.meta.aiBot : null;
  const ghostCfg = (!isMulti && currentZone && currentZone.meta && currentZone.meta.ghost) ? currentZone.meta.ghost : null;
  let mySlot = isServerRoom && currentZone && currentZone.players ? Math.max(0, currentZone.players.findIndex((p) => p.sid === ctx.socket.id)) : 0;
  const myZoneP = currentZone && currentZone.players && (currentZone.players.find((p) => p.sid === ctx.socket.id) || (!isMulti ? currentZone.players[0] : null));
  let zonePhase = (currentZone && currentZone.phase) || 'lobby_ready';
  let myReady = Boolean(myZoneP && myZoneP.ready);
  let mpCountdownActive = false;
  let mpCountdownTimers = [];
  let spectating = false;
  let spectateSid = null;
  const savedCarId = (() => { try { const v = localStorage.getItem('rac3.selectedCar'); return v && CAR_SPECS[v] && isCarUnlocked(v) ? v : null; } catch { return null; } })();
  let selectedCar = (myZoneP && myZoneP.car && CAR_SPECS[myZoneP.car] && isCarUnlocked(myZoneP.car)) ? myZoneP.car : (savedCarId || (mySlot % 2 === 1 ? 'amg2020' : 'bmw'));
  let activeMapId = (ctx.zone && ctx.zone.meta && ALL_MAPS[ctx.zone.meta.track]) ? ctx.zone.meta.track : 'alps';
  let totalLaps = Math.max(1, Math.min(10, Number((ctx.zone && ctx.zone.meta && ctx.zone.meta.laps) || 3)));
  const upg = Object.assign({ engine: 2, turbo: 2, tires: 2 }, (ctx.profile && ctx.profile.carUpgrades) || {});
  let tuneLevel = Math.max(1, Math.min(3, Math.round(upg.turbo || 2)));
  let drivingMode = 'normal'; // 'normal' | 'simulation'
  let awdDriftMode = false;

  const carAudio = createCarAudio(selectedCar);
  let muted = false;

  // Authoritative Rapier physics instances for current track/vehicle
  let physicsWorldObj = null;
  let rapierVeh = null;
  let debugOverlay = null;
  let navDebugOverlay = null;
  let navDebugEnabled = false;
  let navGraph = null;
  let debugEnabled = false;
  let physicsAccumulator = 0;

  const peers = new Map();
  let myCar = null, skyLights = null;
  let botCar = null, botVeh = null, aiBot = null, botSpawnPose = null, botProgressTxt = '';
  let ghostCar = null, ghostFrames = [], ghostSampleTimer = 0, ghostWheelSpin = 0;
  const _gPos = new THREE.Vector3(), _gQuat = new THREE.Quaternion(), _gQuatA = new THREE.Quaternion(), _gQuatB = new THREE.Quaternion();
  let yaw = 0, lap = 1, cpIndex = 0;
  let driftScore = 0, driftCombo = 1, raceTime = 0, finished = false, boostCd = 0;
  let nitro = 100, camYaw = 0, camY = 3.6, gridCountdown = 0, lastCountdownInt = 0;
  let rearViewCam = false;
  let loopVisited = new Set();
  let activeCheckpoints = [], guideDotsMesh = null, radarLarge = false;
  let soloBarcSeed = Math.floor(Math.random() * 2147483645) + 1;
  let activeBarcSeed = soloBarcSeed;
  let smokePool = [];
  let cpGroup = null, cpBeam = null, cpModelGate = null, finishModelGate = null, nextPreview = null, gpsArrow = null;
  let glbWorld = null, glbLoading = false, mapLoadToken = 0;
  let safeHistory = [], safeSampleTimer = 0, toastTimer = null;
  let driveClockMs = 0, isRewinding = false, rewindCursorMs = 0, rewindAnchorMs = 0, rewindBtnHeld = false;
  let rewindBlend = null;
  let rpmSmoothed = 0, garageOrbitYaw = 0.65, prevRaceMapId = 'alps';
  let garagePad = { x: 0, y: 0.14, z: 0 }, camLookY = 1.05, garageSteerSmoothed = 0;
  let wasNitroHeld = false, wasRevHeld = false, impactCd = 0, brakeSquealCd = 0, neutralHintCd = 0;
  let prevLinVel = new THREE.Vector3(), prevWheelRot = 0, wasGroundedPhys = true;
  let manualShiftQueue = 0;
  let paused = false, radioOn = false, nitroFxSmooth = 0, preMuteMaster = null;
  let inGaragePicker = false, garageUnmount = null;
  let currentQuality = QUALITY_PRESETS[ctx.quality] ? ctx.quality : 'medium';
  let motionBlurEnabled = (() => {
    try { return localStorage.getItem('rac3.motionBlur') !== '0'; } catch { return true; }
  })();

  // Lightweight speed-based radial motion blur pass (only allocated when enabled & at speed)
  let blurTarget = null;
  let blurW = 0, blurH = 0;
  let blurStrengthSmoothed = 0;
  const blurScene = new THREE.Scene();
  const blurCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const blurGeo = new THREE.PlaneGeometry(2, 2);
  const blurMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse: { value: null },
      uStrength: { value: 0 }
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tDiffuse;
      uniform float uStrength;
      varying vec2 vUv;
      void main() {
        vec2 dir = vUv - vec2(0.5);
        float dist = length(dir);
        float mask = smoothstep(0.16, 0.52, dist);
        float amt = uStrength * mask;
        if (amt <= 0.0001) {
          gl_FragColor = texture2D(tDiffuse, vUv);
        } else {
          vec4 sum = texture2D(tDiffuse, vUv);
          sum += texture2D(tDiffuse, vUv - dir * (amt * 0.25));
          sum += texture2D(tDiffuse, vUv - dir * (amt * 0.50));
          sum += texture2D(tDiffuse, vUv - dir * (amt * 0.75));
          sum += texture2D(tDiffuse, vUv - dir * (amt * 1.00));
          gl_FragColor = sum * 0.2;
        }
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
  blurScene.add(new THREE.Mesh(blurGeo, blurMat));

  function renderWithSpeedBlur(speedMs, dt, allowBlur) {
    if (!motionBlurEnabled || !allowBlur) {
      blurStrengthSmoothed = 0;
      renderer.render(scene, camera);
      return;
    }
    const kmh = Math.abs(speedMs || 0) * 3.6;
    const t = Math.max(0, Math.min(1, (kmh - 25) / 255));
    const targetStrength = Math.pow(t, 1.35) * 0.042;
    blurStrengthSmoothed += (targetStrength - blurStrengthSmoothed) * Math.min(1, (dt || 0.016) * 5.5);
    if (blurStrengthSmoothed <= 0.00015) {
      renderer.render(scene, camera);
      return;
    }
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.max(1, Math.floor(size.x));
    const h = Math.max(1, Math.floor(size.y));
    if (!blurTarget || blurW !== w || blurH !== h) {
      if (blurTarget) blurTarget.dispose();
      blurTarget = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        type: THREE.HalfFloatType
      });
      blurW = w;
      blurH = h;
    }
    renderer.setRenderTarget(blurTarget);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    blurMat.uniforms.tDiffuse.value = blurTarget.texture;
    blurMat.uniforms.uStrength.value = blurStrengthSmoothed;
    renderer.render(blurScene, blurCam);
  }
  let transmissionMode = (() => {
    try { return localStorage.getItem('rac3.transmission') === 'manual' ? 'manual' : 'auto'; } catch { return 'auto'; }
  })();
  let exhaustRig = null; // { holder, debugGroup, mixers, mats, valid, hasTips, outlets }
  let exhaustDebugOn = false;
  let prevRaceGear = 1, prevRaceRpm = 0, exhaustBurstTimer = 0;
  let ambientDust = null;
  const smokeFreePool = [];

  const stripEmoji = (s) => String(s || '').replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').replace(/\s+/g, ' ').trim();
  const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} KM` : `${Math.round(Math.max(0, m))} m`);

  // Verified vehicle-local 3D exhaust pipe mouths & outward directions (resolved from GLB geometry + annotated maps)
  const CAR_EXHAUST_OUTLETS = {
    r8: [
      { id: 'E1', pos: [0.635, 0.305, -1.978], dir: [0, 0, -1] },
      { id: 'E2', pos: [-0.635, 0.305, -1.978], dir: [0, 0, -1] }
    ],
    bmw: [
      { id: 'E1', pos: [0.600, 0.305, -2.233], dir: [0, 0, -1] },
      { id: 'E2', pos: [0.510, 0.305, -2.258], dir: [0, 0, -1] },
      { id: 'E3', pos: [-0.510, 0.305, -2.258], dir: [0, 0, -1] },
      { id: 'E4', pos: [-0.600, 0.305, -2.233], dir: [0, 0, -1] }
    ],
    bmwm4: [
      { id: 'E1', pos: [0.958, 0.145, -0.780], dir: [0.971, 0, -0.240] },
      { id: 'E2', pos: [-0.863, 0.150, 0.855], dir: [-0.971, 0, -0.240] }
    ],
    jesko: [
      { id: 'E1', pos: [0, 0.30, -2.31], dir: [0, 0, -1] } // jeskoLOD_A_EXHAUST_mm_misc center oval exhaust
    ],
    veyron: [
      { id: 'E1', pos: [0.249, 0.295, -2.092], dir: [0, 0, -1] }, // exhaustLa
      { id: 'E2', pos: [-0.249, 0.295, -2.092], dir: [0, 0, -1] } // exhaustRa
    ],
    challenger: [
      { id: 'E1', pos: [0.525, 0.295, -2.283], dir: [0, 0, -1] },
      { id: 'E2', pos: [-0.525, 0.295, -2.283], dir: [0, 0, -1] }
    ],
    ferrari: [
      { id: 'E1', pos: [0.345, 0.345, -2.124], dir: [0, 0, -1] },
      { id: 'E2', pos: [-0.345, 0.345, -2.124], dir: [0, 0, -1] }
    ],
    aventador: [
      { id: 'E1', pos: [0.140, 0.295, -2.136], dir: [0, 0, -1] },
      { id: 'E2', pos: [0.047, 0.295, -2.134], dir: [0, 0, -1] },
      { id: 'E3', pos: [-0.047, 0.295, -2.134], dir: [0, 0, -1] },
      { id: 'E4', pos: [-0.140, 0.295, -2.136], dir: [0, 0, -1] }
    ],
    amg2020: [
      { id: 'E1', pos: [0.932, 0.205, -0.130], dir: [0.971, 0, -0.240] },
      { id: 'E2', pos: [-0.932, 0.205, -0.130], dir: [-0.971, 0, -0.240] }
    ],
    skyline: [
      { id: 'E1', pos: [0.510, 0.195, -2.160], dir: [0, 0, -1] },
      { id: 'E2', pos: [0.390, 0.195, -2.253], dir: [0, 0, -1] },
      { id: 'E3', pos: [-0.390, 0.195, -2.253], dir: [0, 0, -1] },
      { id: 'E4', pos: [-0.510, 0.195, -2.160], dir: [0, 0, -1] }
    ],
    nano: [], // No confirmed visible tailpipe in rear or underbody GLB geometry
    supra: [
      { id: 'E1', pos: [0.515, 0.250, -2.090], dir: [0, 0, -1] }
    ],
    cybertruck: []
  };

  // Procedural soft billowing volumetric cloud texture for realistic smoke, dirt & snow (replaces spheres)
  function createSmokeTexture() {
    const cvs = document.createElement('canvas');
    cvs.width = 256; cvs.height = 256;
    const c = cvs.getContext('2d');
    c.clearRect(0, 0, 256, 256);
    const lobes = [
      [128, 128, 92, 0.34],
      [96, 118, 66, 0.30],
      [162, 120, 62, 0.28],
      [118, 92, 58, 0.26],
      [146, 152, 60, 0.24],
      [94, 156, 52, 0.22],
      [164, 158, 48, 0.20],
      [128, 134, 78, 0.28]
    ];
    for (const [cx, cy, r, a] of lobes) {
      const g = c.createRadialGradient(cx, cy, r * 0.08, cx, cy, r);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(0.45, `rgba(245,248,252,${(a * 0.58).toFixed(3)})`);
      g.addColorStop(0.78, `rgba(235,240,248,${(a * 0.16).toFixed(3)})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = g;
      c.beginPath();
      c.arc(cx, cy, r, 0, Math.PI * 2);
      c.fill();
    }
    const tex = new THREE.CanvasTexture(cvs);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }
  const smokeTex = createSmokeTexture();
  loadGlbWithAnimations('/assets/racing/vfx/fire_flame.glb').catch(() => {});

  function spawnSmoke(x, y, z, kind = 'smoke') {
    const maxPuffs = currentQuality === 'low' ? 14 : (currentQuality === 'medium' ? 36 : 56);
    if (smokePool.length >= maxPuffs) return;
    let s = smokeFreePool.pop();
    if (!s) {
      const mat = new THREE.SpriteMaterial({
        map: smokeTex,
        color: 0xf1f5f9,
        transparent: true,
        opacity: 0,
        depthWrite: false
      });
      s = new THREE.Sprite(mat);
    }
    const isDust = kind === 'dust';
    const isSnow = kind === 'snow';
    const baseOp = isDust ? 0.34 : (isSnow ? 0.32 : 0.48);
    const colHex = isDust ? 0xc8a97e : (isSnow ? 0xeef5fc : 0xeff3f8);
    s.material.color.setHex(colHex);
    s.material.opacity = 0.05;
    s.material.rotation = Math.random() * Math.PI * 2;
    s.position.set(x + (Math.random() - 0.5) * 0.34, y + 0.18, z + (Math.random() - 0.5) * 0.34);
    const initScale = (isDust || isSnow) ? 0.62 : 0.72;
    s.scale.set(initScale * ((isDust || isSnow) ? 1.75 : 1.15), initScale * ((isDust || isSnow) ? 0.62 : 0.82), 1);
    const maxLife = (isDust || isSnow) ? 0.46 : 0.76;
    s.userData = {
      life: maxLife,
      maxLife,
      baseOp,
      initScale,
      growRate: (isDust || isSnow) ? 1.65 : 2.35,
      vx: (Math.random() - 0.5) * 1.1,
      vy: (isDust || isSnow) ? (0.28 + Math.random() * 0.22) : (0.62 + Math.random() * 0.42),
      vz: (Math.random() - 0.5) * 1.1,
      rotSpeed: (Math.random() - 0.5) * 1.15
    };
    scene.add(s);
    smokePool.push(s);
  }

  function attachExhaustFlameRig(carGroup, spec) {
    if (!carGroup || !spec) return;
    const outlets = CAR_EXHAUST_OUTLETS[spec.id] || [];
    const rigHolder = new THREE.Group();
    rigHolder.visible = false;
    carGroup.add(rigHolder);

    // Optional debug marker rig (disabled by default in normal gameplay)
    const debugGroup = new THREE.Group();
    debugGroup.visible = Boolean(exhaustDebugOn);
    outlets.forEach((o) => {
      const sp = new THREE.Mesh(
        new THREE.SphereGeometry(0.028, 12, 12),
        new THREE.MeshBasicMaterial({ color: 0xff2222, depthTest: false })
      );
      sp.renderOrder = 99;
      sp.position.set(o.pos[0], o.pos[1], o.pos[2]);
      debugGroup.add(sp);
      const dv = new THREE.Vector3(o.dir[0], o.dir[1], o.dir[2]).normalize();
      const arrow = new THREE.ArrowHelper(dv, new THREE.Vector3(o.pos[0], o.pos[1], o.pos[2]), 0.24, 0x22d3ee, 0.06, 0.04);
      arrow.traverse((ch) => { if (ch.material) { ch.material.depthTest = false; ch.renderOrder = 98; } });
      debugGroup.add(arrow);
    });
    carGroup.add(debugGroup);

    const flameObj = { holder: rigHolder, debugGroup, mixers: [], mats: [], valid: true, hasTips: outlets.length > 0, outlets };
    exhaustRig = flameObj;
    if (!outlets.length) return;

    const baseAxis = new THREE.Vector3(0, 0, -1);
    loadGlbWithAnimations('/assets/racing/vfx/fire_flame.glb').then(({ scene: fSc, animations }) => {
      if (!flameObj.valid || !carGroup.parent || exhaustRig !== flameObj) return;
      outlets.forEach((outlet) => {
        const pipeAnchor = new THREE.Group();
        pipeAnchor.position.set(outlet.pos[0], outlet.pos[1], outlet.pos[2]);
        const dirVec = new THREE.Vector3(outlet.dir[0], outlet.dir[1], outlet.dir[2]).normalize();
        pipeAnchor.quaternion.setFromUnitVectors(baseAxis, dirVec);

        const clone = fSc.clone(true);
        clone.rotation.y = Math.PI / 2; // Align +X fire axis to local -Z (which pipeAnchor rotates to outlet.dir)
        clone.traverse((o) => {
          if (!o.isMesh) return;
          if (/Plane006/i.test(o.name || '')) {
            o.visible = false;
            return;
          }
          if (o.material) {
            o.material = o.material.clone();
            o.material.transparent = true;
            o.material.depthWrite = false;
            o.material.blending = THREE.AdditiveBlending;
            o.material.side = THREE.DoubleSide;
            if (o.material.map) o.material.emissiveMap = o.material.map;
            o.material.emissive = new THREE.Color(0xff9900);
            o.material.emissiveIntensity = 2.6;
            flameObj.mats.push({
              mat: o.material,
              origColor: o.material.color ? o.material.color.getHex() : 0xfbbf24
            });
          }
        });

        let mixer = null;
        if (animations && animations.length) {
          mixer = new THREE.AnimationMixer(clone);
          const act = mixer.clipAction(animations[0]);
          act.play();
          mixer.update(0.22);
          flameObj.mixers.push(mixer);
        }
        clone.updateMatrixWorld(true);
        const b = new THREE.Box3().setFromObject(clone);
        const sz = new THREE.Vector3(); b.getSize(sz);
        const c = new THREE.Vector3(); b.getCenter(c);
        const span = Math.max(0.0001, sz.x, sz.y, sz.z);
        const isSmallTip = spec.id === 'aventador' || spec.id === 'veyron' || Math.abs(dirVec.x) > 0.5;
        const normScale = span > 0.01 ? ((isSmallTip ? 1.20 : 1.65) / span) : 0.0035;
        clone.scale.setScalar(normScale);
        // Align flame core vertically with the pipe mouth center and shoot outward along outlet.dir
        clone.position.set(-c.x * normScale, -c.y * normScale - 0.09, -b.max.z * normScale);
        pipeAnchor.add(clone);
        rigHolder.add(pipeAnchor);
      });
    }).catch(() => {});
  }

  function freeCurrentPhysics() {
    if (exhaustRig) {
      exhaustRig.valid = false;
      exhaustRig.mats.forEach((m) => { try { m.mat.dispose(); } catch {} });
      exhaustRig = null;
    }
    while (smokePool.length) {
      const s = smokePool.pop();
      if (s.parent) scene.remove(s);
      smokeFreePool.push(s);
    }
    if (ambientDust) {
      if (ambientDust.pts.parent) scene.remove(ambientDust.pts);
      try { ambientDust.geo.dispose(); ambientDust.mat.dispose(); } catch {}
      ambientDust = null;
    }
    if (debugOverlay) { debugOverlay.dispose(); debugOverlay = null; }
    if (navDebugOverlay) { navDebugOverlay.dispose(); navDebugOverlay = null; }
    if (botVeh) { botVeh.destroy(); botVeh = null; }
    if (botCar && botCar.parent) {
      scene.remove(botCar);
      disposeClonedMaterials(botCar);
    }
    botCar = null; aiBot = null; botSpawnPose = null;
    if (rapierVeh) { rapierVeh.destroy(); rapierVeh = null; }
    peers.forEach((e) => { e.phys = null; });
    if (physicsWorldObj) { physicsWorldObj.free(); physicsWorldObj = null; }
    physicsAccumulator = 0;
  }

  function buildAmbientDustField(mapId) {
    if (ambientDust) {
      if (ambientDust.pts.parent) scene.remove(ambientDust.pts);
      try { ambientDust.geo.dispose(); ambientDust.mat.dispose(); } catch {}
      ambientDust = null;
    }
    const isRally = mapId === 'tahiti';
    const isAlps = mapId === 'alps';
    const isLa = mapId === 'la';
    const count = currentQuality === 'low' ? 45 : (isRally || isAlps ? 110 : 75);
    const halfSpan = 55;
    const heightSpan = 13.5;
    const arr = new Float32Array(count * 3);
    const vels = new Float32Array(count * 3);
    const origin = myCar ? myCar.position : new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      arr[i * 3] = origin.x + (Math.random() - 0.5) * halfSpan * 2;
      arr[i * 3 + 1] = origin.y + 0.4 + Math.random() * heightSpan;
      arr[i * 3 + 2] = origin.z + (Math.random() - 0.5) * halfSpan * 2;
      vels[i * 3] = (isRally ? 1.4 : 0.7) * (0.4 + Math.random() * 0.8) * (Math.random() < 0.5 ? -1 : 1);
      vels[i * 3 + 1] = isAlps ? -(0.65 + Math.random() * 0.75) : (0.12 + Math.random() * 0.28);
      vels[i * 3 + 2] = (isRally ? 1.4 : 0.7) * (0.4 + Math.random() * 0.8) * (Math.random() < 0.5 ? -1 : 1);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const mat = new THREE.PointsMaterial({
      size: isRally ? 2.8 : (isAlps ? 1.8 : (isLa ? 2.1 : 1.7)),
      map: smokeTex,
      color: isRally ? 0xd4b483 : (isAlps ? 0xeef6ff : (isLa ? 0xe8d5b7 : 0xcbd5e1)),
      transparent: true,
      opacity: isRally ? 0.25 : (isAlps ? 0.28 : (isLa ? 0.16 : 0.13)),
      depthWrite: false
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    scene.add(pts);
    ambientDust = { pts, geo, mat, arr, vels, count, halfSpan, heightSpan };
  }

  function makeCheckpointRig() {
    cpGroup = new THREE.Group(); scene.add(cpGroup);
    cpBeam = new THREE.Mesh(
      new THREE.CylinderGeometry(11.5, 11.5, 14, 24, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false })
    );
    cpBeam.position.y = 7; cpGroup.add(cpBeam);

    cpModelGate = new THREE.Group();
    cpGroup.add(cpModelGate);
    loadGlbModel('/assets/racing/props/checkpoint.glb', { targetWidth: 23, groundY: true, castShadow: false }).then((m) => {
      if (!cpModelGate.parent) return;
      m.traverse((o) => {
        if (o.isMesh && o.material) {
          o.material = o.material.clone();
          o.material.transparent = true;
          o.material.opacity = 0.62;
          o.material.depthWrite = false;
          o.material.color.setHex(0x22d3ee);
          if (o.material.emissive) { o.material.emissive.setHex(0x06b6d4); o.material.emissiveIntensity = 0.95; }
        }
      });
      cpModelGate.add(m);
    }).catch(() => {});

    finishModelGate = new THREE.Group();
    finishModelGate.rotation.y = Math.PI;
    finishModelGate.visible = false;
    cpGroup.add(finishModelGate);
    loadGlbModel('/assets/racing/props/finish_line.glb', { targetWidth: 24, groundY: true, castShadow: false }).then((m) => {
      if (finishModelGate.parent) finishModelGate.add(m);
    }).catch(() => {});

    nextPreview = new THREE.Mesh(
      new THREE.CylinderGeometry(7, 7, 14, 16, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false })
    );
    nextPreview.position.y = 7; nextPreview.visible = false; scene.add(nextPreview);

    gpsArrow = new THREE.Group();
    const arrowShape = new THREE.Shape();
    arrowShape.moveTo(0, 1.25);
    arrowShape.lineTo(0.85, 0.15);
    arrowShape.lineTo(0.32, 0.15);
    arrowShape.lineTo(0.32, -1.05);
    arrowShape.lineTo(-0.32, -1.05);
    arrowShape.lineTo(-0.32, 0.15);
    arrowShape.lineTo(-0.85, 0.15);
    arrowShape.closePath();

    const topGeo = new THREE.ExtrudeGeometry(arrowShape, {
      depth: 0.22, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.04, bevelSegments: 2
    });
    topGeo.center();
    const arrowMesh = new THREE.Mesh(topGeo, new THREE.MeshBasicMaterial({ color: 0x22c55e }));
    const rimMesh = new THREE.Mesh(topGeo, new THREE.MeshBasicMaterial({ color: 0x052e16 }));
    rimMesh.scale.set(1.12, 1.08, 0.72);
    rimMesh.position.z = 0.07;
    const tiltPivot = new THREE.Group();
    tiltPivot.add(rimMesh, arrowMesh);
    tiltPivot.rotation.x = Math.PI / 2 - 0.34;
    gpsArrow.add(tiltPivot);
    gpsArrow.scale.setScalar(0.52);
    gpsArrow.visible = false;
    scene.add(gpsArrow);
  }

  function mulberry32(seedVal) {
    let t = (Number(seedVal) || 1) >>> 0;
    return function () {
      t = (t + 0x6D2B79F5) >>> 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  }

  function buildBarcSubPath(barcData, fromPt, fromS, toCand) {
    const master = (barcData && barcData.master) || [];
    const sub = master.filter((w) => w.progressM > fromS && w.progressM < toCand.s);
    return [{ x: fromPt.x, y: fromPt.y, z: fromPt.z }, ...sub, { x: toCand.x, y: toCand.y, z: toCand.z }];
  }

  function buildSeededBarcCheckpoints(world, seedOverride = null) {
    const barc = world && world.barcelonaData;
    const zoneSeed = ctx.zone && ctx.zone.meta && (Number(ctx.zone.meta.barcSeed) || Number(ctx.zone.meta.seed));
    const seed = (seedOverride !== null && Number.isFinite(Number(seedOverride)))
      ? (Number(seedOverride) >>> 0 || 1)
      : (Number.isFinite(zoneSeed) && zoneSeed > 0 ? (zoneSeed >>> 0) : soloBarcSeed);
    activeBarcSeed = seed;

    if (barc && Array.isArray(barc.candidates) && barc.candidates.length >= 30) {
      const rng = mulberry32(seed);
      let sel = [];
      for (let k = 1; k <= 10; k++) {
        const secCands = barc.candidates.filter((c) => c.sec === k);
        if (secCands.length > 0) sel.push(secCands[Math.floor(rng() * secCands.length)]);
      }
      let valid = sel.length === 10;
      for (let i = 1; i < sel.length && valid; i++) {
        if (!(sel[i].s > sel[i - 1].s)) valid = false;
        if (Math.hypot(sel[i].x - sel[i - 1].x, sel[i].z - sel[i - 1].z) < 80) valid = false;
      }
      if (!valid) {
        console.error('[Barcelona random10] Invalid seeded selection, falling back to B alternatives:', sel.map((c) => c.id));
        sel = barc.candidates.filter((c) => c.id.endsWith('B')).sort((a, b) => a.sec - b.sec);
      }
      return sel.map((cand, idx) => {
        const prevPt = idx === 0 ? barc.start : sel[idx - 1];
        const prevS = idx === 0 ? 0 : prevPt.s;
        return {
          ...cand,
          gateH: 8,
          isFinish: idx === sel.length - 1,
          approachWp: buildBarcSubPath(barc, prevPt, prevS, cand)
        };
      });
    }

    // Legacy fallback if USE_LEGACY_ROUTES is enabled in glb-tracks.js
    const pool = (world.randomPool && world.randomPool.length >= 10) ? world.randomPool.slice() : (world.checkpoints || []).slice();
    const seedStr = (ctx.zone && ctx.zone.code) || 'barcelona-solo-' + String(seed);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seedStr.length; i++) { h ^= seedStr.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    for (let i = pool.length - 1; i > 0; i--) {
      h = (Math.imul(1664525, h) + 1013904223) >>> 0;
      const j = h % (i + 1);
      const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
    }
    const target = (world.def && world.def.randomTarget) || 10;
    return pool.slice(0, Math.min(target, pool.length)).map((p, idx, arr) => ({
      ...p,
      isFinish: idx === arr.length - 1
    }));
  }

  function getNearestWaypointIdx(pos, wpList) {
    if (!wpList || !wpList.length || !pos) return 0;
    let bestI = 0, bestScore = Infinity;
    for (let i = 0; i < wpList.length; i++) {
      const w = wpList[i];
      const dx = pos.x - w.x, dy = (pos.y - w.y) * 3.0, dz = pos.z - w.z;
      const score = dx * dx + dy * dy + dz * dz;
      if (score < bestScore) { bestScore = score; bestI = i; }
    }
    return bestI;
  }

  function getRouteGuidanceTarget(pos, cur) {
    if (!cur) return null;
    const wp = cur.approachWp;
    if (!wp || wp.length < 2 || !pos) return { x: cur.x, y: cur.y, z: cur.z, idx: 0 };
    const nearI = getNearestWaypointIdx(pos, wp);
    let acc = 0;
    let targetIdx = Math.min(wp.length - 1, nearI + 1);
    for (let i = nearI; i < wp.length - 1; i++) {
      const step = Math.hypot(wp[i + 1].x - wp[i].x, wp[i + 1].z - wp[i].z);
      acc += step;
      targetIdx = i + 1;
      if (acc >= 36) break;
    }
    const pt = wp[targetIdx] || cur;
    return { x: pt.x, y: pt.y, z: pt.z, idx: targetIdx };
  }

  function buildParisGuideDots(world) {
    if (guideDotsMesh && guideDotsMesh.parent) scene.remove(guideDotsMesh);
    guideDotsMesh = null;
    if (!world || !world.def || !world.def.guideDots) return;
    const cps = activeCheckpoints.length ? activeCheckpoints : (world.checkpoints || []);
    const segments = [];
    if (cps.length && cps.every((c) => Array.isArray(c.approachWp) && c.approachWp.length >= 2)) {
      for (let c = 0; c < cps.length; c++) {
        const wp = cps[c].approachWp;
        for (let i = 0; i < wp.length - 1; i++) segments.push([wp[i], wp[i + 1]]);
      }
    } else {
      const rPts = world.routePoints || [];
      for (let i = 0; i < rPts.length; i++) segments.push([rPts[i], rPts[(i + 1) % rPts.length]]);
    }
    if (!segments.length) return;
    const dots = [];
    for (let i = 0; i < segments.length; i++) {
      const [a, b] = segments[i];
      const dist = Math.hypot(b.x - a.x, b.z - a.z);
      const steps = Math.max(1, Math.floor(dist / 15));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const x = a.x + (b.x - a.x) * t;
        const z = a.z + (b.z - a.z) * t;
        const yGuess = a.y + (b.y - a.y) * t;
        let yRoad = world.sampleGround(x, yGuess, z, 2.5, true, false);
        if (yRoad === null) {
          const solidY = world.sampleGround(x, yGuess, z, 2.0, false, false);
          if (solidY !== null && Math.abs(solidY - yGuess) <= 1.2) yRoad = solidY;
        }
        if (yRoad !== null) dots.push({ x, y: yRoad + 0.24, z });
      }
    }
    if (!dots.length) return;
    const geo = new THREE.SphereGeometry(0.32, 8, 8);
    const mat = new THREE.MeshBasicMaterial({ color: 0xfacc15, transparent: true, opacity: 0.56 });
    const inst = new THREE.InstancedMesh(geo, mat, dots.length);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < dots.length; i++) {
      dummy.position.set(dots[i].x, dots[i].y, dots[i].z);
      dummy.scale.set(1, 0.38, 1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    scene.add(inst);
    guideDotsMesh = inst;
  }

  function updateGlbCheckpointVisuals() {
    if (!cpGroup || !glbWorld) return;
    const cps = activeCheckpoints.length ? activeCheckpoints : (glbWorld.checkpoints || []);
    if (glbWorld.def && glbWorld.def.hasCheckpoints && cps.length) {
      const cur = cps[cpIndex] || cps[0];
      const nxt = cps[(cpIndex + 1) % cps.length];
      const isFin = Boolean(cur.isFinish);
      const wRatio = typeof cur.gateW === 'number' ? Math.max(0.45, Math.min(1.35, cur.gateW / 23)) : 1;
      const hVal = cur.gateH || 14;
      cpGroup.visible = true;
      cpGroup.position.set(cur.x, cur.y - 0.15, cur.z);
      cpGroup.rotation.y = typeof cur.yaw === 'number' ? cur.yaw : Math.atan2(nxt.x - cur.x, nxt.z - cur.z);
      if (cpBeam) {
        cpBeam.scale.set(wRatio, hVal / 14, wRatio);
        cpBeam.position.y = hVal * 0.5;
        if (cpBeam.material) cpBeam.material.color.setHex(isFin ? 0x22c55e : 0x22d3ee);
      }
      if (finishModelGate) {
        finishModelGate.scale.set(wRatio, 1, 1);
        finishModelGate.visible = isFin;
      }
      if (cpModelGate) {
        cpModelGate.scale.set(wRatio, 1, 1);
        cpModelGate.visible = !isFin;
      }
      nextPreview.visible = !isFin && glbWorld.def.mode !== 'random10';
      nextPreview.position.set(nxt.x, nxt.y + 7, nxt.z);
      gpsArrow.visible = true;
      return;
    }
    const sp = glbWorld.spawn;
    cpGroup.visible = true;
    cpGroup.position.set(sp.x, sp.y - 0.2, sp.z);
    cpGroup.rotation.y = sp.yaw || 0;
    if (cpBeam) {
      cpBeam.scale.set(1, 1, 1);
      cpBeam.position.y = 7;
      if (cpBeam.material) cpBeam.material.color.setHex(0x22c55e);
    }
    if (finishModelGate) { finishModelGate.scale.set(1, 1, 1); finishModelGate.visible = true; }
    if (cpModelGate) { cpModelGate.scale.set(1, 1, 1); cpModelGate.visible = false; }
    nextPreview.visible = false;
    gpsArrow.visible = false;
  }

  function showRaceToast(msg, ms = 2200) {
    const el = hudEl.querySelector('#crToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.add('hidden'); }, ms);
  }

  function syncVisualToPhysics(alpha = 1) {
    if (!myCar || !rapierVeh) return;
    rapierVeh.getInterpolatedPose(alpha, myCar.position, myCar.quaternion);
    if (myCar.userData && myCar.userData.bodyWrap) {
      myCar.userData.bodyWrap.position.y = rapierVeh.state.visualOffsetY;
      myCar.userData.bodyWrap.rotation.set(0, 0, 0);
    }
    const eul = new THREE.Euler().setFromQuaternion(myCar.quaternion, 'YXZ');
    yaw = eul.y;
  }

  // 20-second rolling physics Hold-to-Rewind system (Forza Horizon style)
  function resetRewindBuffer() {
    safeHistory = [];
    safeSampleTimer = 0;
    driveClockMs = 0;
    isRewinding = false;
    rewindCursorMs = 0;
    rewindAnchorMs = 0;
    rewindBtnHeld = false;
    rewindBlend = null;
  }

  function captureHistorySnapshot(tNow = performance.now()) {
    if (!rapierVeh || !rapierVeh.state) return;
    const st = rapierVeh.state;
    const cp = st.chassis.translation();
    const cq = st.chassis.rotation();
    const clv = st.chassis.linvel();
    const cav = st.chassis.angvel();
    safeHistory.push({
      driveMs: driveClockMs,
      t: tNow,
      x: cp.x, y: cp.y, z: cp.z,
      qx: cq.x, qy: cq.y, qz: cq.z, qw: cq.w,
      vx: clv.x, vy: clv.y, vz: clv.z,
      avx: cav.x, avy: cav.y, avz: cav.z,
      steer: st.steerCurrent,
      throttle: st.throttleCurrent,
      hbGrace: st.handbrakeGrace,
      gear: st.gear,
      rpm: st.rpm,
      shiftTimer: st.shiftTimer,
      nitro,
      yaw,
      camYaw,
      camY,
      lap,
      cpIndex,
      loopVisited: [...loopVisited]
    });
    const keepHorizon = driveClockMs - 20500;
    while (safeHistory.length > 340 || (safeHistory.length > 1 && safeHistory[0].driveMs < keepHorizon)) {
      safeHistory.shift();
    }
  }

  function sampleHistoryAt(targetMs) {
    if (!safeHistory.length) return null;
    if (targetMs <= safeHistory[0].driveMs) return safeHistory[0];
    const last = safeHistory[safeHistory.length - 1];
    if (targetMs >= last.driveMs) return last;
    let lo = 0, hi = safeHistory.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (safeHistory[mid].driveMs <= targetMs) lo = mid;
      else hi = mid;
    }
    const a = safeHistory[lo], b = safeHistory[hi];
    const span = Math.max(1, b.driveMs - a.driveMs);
    const u = Math.max(0, Math.min(1, (targetMs - a.driveMs) / span));
    const qa = new THREE.Quaternion(a.qx, a.qy, a.qz, a.qw);
    const qb = new THREE.Quaternion(b.qx, b.qy, b.qz, b.qw);
    qa.slerp(qb, u);
    return {
      driveMs: targetMs,
      x: THREE.MathUtils.lerp(a.x, b.x, u),
      y: THREE.MathUtils.lerp(a.y, b.y, u),
      z: THREE.MathUtils.lerp(a.z, b.z, u),
      qx: qa.x, qy: qa.y, qz: qa.z, qw: qa.w,
      vx: THREE.MathUtils.lerp(a.vx, b.vx, u),
      vy: THREE.MathUtils.lerp(a.vy, b.vy, u),
      vz: THREE.MathUtils.lerp(a.vz, b.vz, u),
      avx: THREE.MathUtils.lerp(a.avx, b.avx, u),
      avy: THREE.MathUtils.lerp(a.avy, b.avy, u),
      avz: THREE.MathUtils.lerp(a.avz, b.avz, u),
      steer: THREE.MathUtils.lerp(a.steer, b.steer, u),
      throttle: THREE.MathUtils.lerp(a.throttle, b.throttle, u),
      hbGrace: u < 0.5 ? a.hbGrace : b.hbGrace,
      gear: u < 0.5 ? a.gear : b.gear,
      rpm: THREE.MathUtils.lerp(a.rpm, b.rpm, u),
      shiftTimer: u < 0.5 ? a.shiftTimer : b.shiftTimer,
      nitro: THREE.MathUtils.lerp(a.nitro ?? nitro, b.nitro ?? nitro, u),
      yaw: u < 0.5 ? a.yaw : b.yaw,
      camYaw: u < 0.5 ? a.camYaw : b.camYaw,
      camY: THREE.MathUtils.lerp(a.camY ?? camY, b.camY ?? camY, u),
      lap: u < 0.5 ? a.lap : b.lap,
      cpIndex: u < 0.5 ? a.cpIndex : b.cpIndex,
      loopVisited: u < 0.5 ? a.loopVisited : b.loopVisited
    };
  }

  function applyRewindSnapshot(snap) {
    if (!snap || !rapierVeh) return;
    const surfY = probeSpawnSurfaceY(physicsWorldObj, snap.x, snap.y - rapierVeh.state.restRideHeight, snap.z);
    const snapSafe = Object.assign({}, snap);
    if (Number.isFinite(surfY) && surfY + rapierVeh.state.restRideHeight > snapSafe.y) {
      snapSafe.y = surfY + rapierVeh.state.restRideHeight + 0.02;
    }
    rapierVeh.restoreSnapshot(snapSafe);
    const lv = rapierVeh.state.chassis.linvel();
    prevLinVel.set(lv.x, lv.y, lv.z);
    yaw = snapSafe.yaw ?? yaw;
    camYaw = snapSafe.camYaw ?? camYaw;
    camY = snapSafe.camY ?? camY;
    nitro = snapSafe.nitro ?? nitro;
    lap = snapSafe.lap ?? lap;
    cpIndex = snapSafe.cpIndex ?? cpIndex;
    if (Array.isArray(snapSafe.loopVisited)) loopVisited = new Set(snapSafe.loopVisited);
    physicsAccumulator = 0;
  }

  function finishHoldRewind() {
    if (!isRewinding) return;
    isRewinding = false;
    const finalSnap = sampleHistoryAt(rewindCursorMs);
    if (finalSnap) {
      applyRewindSnapshot(finalSnap);
      syncVisualToPhysics(1);
    }
    safeHistory = safeHistory.filter((s) => s.driveMs <= rewindCursorMs + 25);
    driveClockMs = safeHistory.length ? safeHistory[safeHistory.length - 1].driveMs : rewindCursorMs;
    showRaceToast('▶ Resumed!', 1100);
  }

  function rewindHistory(backSec = 5, reasonPrefix = null) {
    if (!myCar || !rapierVeh) return;
    if (!safeHistory.length) {
      resetToRoad();
      showRaceToast(reasonPrefix || 'Reset to Start Grid');
      return;
    }
    const latestMs = safeHistory[safeHistory.length - 1].driveMs;
    const targetMs = Math.max(safeHistory[0].driveMs, latestMs - backSec * 1000);
    const pt = sampleHistoryAt(targetMs);
    if (!pt) return;
    const fromPos = myCar.position.clone();
    const fromQuat = myCar.quaternion.clone();
    const fromCamYaw = camYaw;
    const fromCamY = camY;
    applyRewindSnapshot(pt);
    safeHistory = safeHistory.filter((s) => s.driveMs <= targetMs + 25);
    driveClockMs = safeHistory.length ? safeHistory[safeHistory.length - 1].driveMs : targetMs;
    rewindBlend = {
      fromPos, fromQuat, fromCamYaw, fromCamY,
      toCamYaw: pt.camYaw ?? pt.yaw,
      toCamY: pt.camY ?? (pt.y + 3.4),
      elapsed: 0, duration: 0.24
    };
    carAudio.playPositionLost();
    showRaceToast(reasonPrefix || `Rewound ${backSec}s`);
  }

  // Explicit starting-grid reset
  function resetToRoad() {
    if (!myCar || !rapierVeh || !glbWorld) return;
    resetRewindBuffer();
    const pose = getGridPoseForSlot(mySlot);
    const surfY = probeSpawnSurfaceY(physicsWorldObj, pose.x, pose.y, pose.z);
    rapierVeh.teleportPose(pose.x, surfY, pose.z, pose.yaw, { gear: transmissionMode === 'manual' ? 0 : 1 });
    prevLinVel.set(0, 0, 0);
    syncVisualToPhysics(1);
    camYaw = pose.yaw;
    camY = myCar.position.y + 3.5;
    camLookY = myCar.position.y + 1.05;
    mvSfx.pop();
  }

  function spawnDriverVehicle(spawnPose) {
    if (myCar && myCar.parent) {
      scene.remove(myCar);
      disposeClonedMaterials(myCar);
    }
    if (rapierVeh) { rapierVeh.destroy(); rapierVeh = null; }
    const surfY = probeSpawnSurfaceY(physicsWorldObj, spawnPose.x, spawnPose.y, spawnPose.z);
    // Pass empty name so the local player does NOT see their own name above their car
    myCar = buildVehicleMesh(selectedCar, null, '');
    rapierVeh = createRapierVehicle(physicsWorldObj, selectedCar, {
      x: spawnPose.x, y: surfY, z: spawnPose.z, yaw: spawnPose.yaw || 0
    }, { upgrades: upg, awdDriftMode, transmission: transmissionMode });
    attachExhaustFlameRig(myCar, rapierVeh.state.spec);
    scene.add(myCar);
    prevLinVel.set(0, 0, 0);
    prevWheelRot = 0;
    wasGroundedPhys = true;
    prevRaceGear = rapierVeh.state.gear;
    prevRaceRpm = rapierVeh.state.rpm;
    exhaustBurstTimer = 0;
    syncVisualToPhysics(1);
    if (debugOverlay) debugOverlay.setEnabled(debugEnabled, rapierVeh.state.spec);
  }

  async function buildTrackAndPhysicsScene(mapId) {
    const token = ++mapLoadToken;
    freeCurrentPhysics();
    const isTest = Boolean(ALL_MAPS[mapId] && ALL_MAPS[mapId].isTestCourse);
    const def = isTest ? null : GLB_TRACK_DEFS[mapId];

    scene = new THREE.Scene();
    skyLights = createSkyAndLights(scene, ctx.quality, isTest
      ? { skyColor: 0x7dd3fc, fogColor: 0xbae6fd, fogDensity: 0.0003, sunInt: 2.35 }
      : { skyColor: def.sky, fogColor: def.fog, fogDensity: def.fogD, sunInt: def.sunInt });
    if (skyLights && skyLights.sun && skyLights.sun.target) scene.add(skyLights.sun.target);

    smokePool = [];
    glbWorld = null; glbLoading = true;
    myCar = buildVehicleMesh(selectedCar, null, '');
    const fb = isTest ? { x: 0, y: 0.3, z: -12, yaw: 0 } : def.fallbackSpawn;
    myCar.position.set(fb.x, fb.y, fb.z);
    yaw = fb.yaw || 0;
    scene.add(myCar);

    const sharedLoad = ctx.loadingScreen;
    const loadOverlay = hudEl.querySelector('#crLoadOverlay');
    const loadTitle = hudEl.querySelector('#crLoadTitle');
    const loadCar = hudEl.querySelector('#crLoadCar');
    const loadStage = hudEl.querySelector('#crLoadStage');
    const loadBarFill = hudEl.querySelector('#crLoadBarFill');
    const loadPct = hudEl.querySelector('#crLoadPct');
    const setLoadUi = (pct, stage) => {
      if (sharedLoad) {
        sharedLoad.setProgress(pct, stage);
        return;
      }
      if (loadBarFill) loadBarFill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
      if (loadPct) loadPct.textContent = `${Math.round(pct)}%`;
      if (loadStage && stage) loadStage.textContent = stage;
    };
    if (sharedLoad) {
      if (loadOverlay) loadOverlay.classList.add('hidden');
      sharedLoad.show({
        title: isTest ? 'Physics Test Course' : def.name,
        subtitle: `${(CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name} · Starting Grid`,
        stage: 'Initializing Rapier 3D & streaming track…',
        progress: 10,
        carId: selectedCar
      });
    } else if (loadOverlay) {
      loadOverlay.classList.remove('hidden');
      if (loadTitle) loadTitle.textContent = isTest ? 'Physics Test Course' : def.name;
      if (loadCar) loadCar.textContent = `${(CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name} · Starting Grid`;
      setLoadUi(5, 'Initializing Rapier 3D & streaming track…');
    }

    try {
      const [RAPIER, loaded] = await Promise.all([
        initRapier(),
        isTest
          ? Promise.resolve(buildTestCourseScene(scene))
          : buildGlbTrackWorld(mapId, scene, (pct) => {
              if (token === mapLoadToken) {
                setLoadUi(pct * 0.85, pct < 92 ? 'Downloading & decoding 3D track geometry…' : 'Separating visual & physics meshes…');
              }
            })
      ]);
      if (token !== mapLoadToken) return;

      setLoadUi(90, 'Building Rapier static road & bridge colliders…');
      physicsWorldObj = buildTrackPhysicsWorld(RAPIER, loaded, mapId);
      debugOverlay = createPhysicsDebugOverlay(scene, physicsWorldObj);
      navGraph = getMapNavGraph(mapId);
      navDebugOverlay = createAiNavDebugOverlay(scene, navGraph, activeCheckpoints);
      glbWorld = loaded;
      glbLoading = false;

      activeCheckpoints = (loaded.def && loaded.def.mode === 'random10')
        ? buildSeededBarcCheckpoints(loaded)
        : (loaded.checkpoints || []);
      makeCheckpointRig();
      buildParisGuideDots(loaded);
      buildAmbientDustField(mapId);

      const gridYaw = loaded.spawn.yaw || 0;
      const gridSide = isServerRoom ? (mySlot % 2 === 0 ? -2.6 : 2.6) : (aiBotCfg ? -1.95 : 0);
      const gridBack = isServerRoom ? Math.floor(mySlot / 2) * 6.5 : 0;
      const rx = Math.cos(gridYaw) * gridSide - Math.sin(gridYaw) * gridBack;
      const rz = -Math.sin(gridYaw) * gridSide - Math.cos(gridYaw) * gridBack;
      spawnDriverVehicle({ x: loaded.spawn.x + rx, y: loaded.spawn.y, z: loaded.spawn.z + rz, yaw: gridYaw });
      if (isServerRoom && currentZone) {
        syncPeersFromZone(currentZone);
        if (myCar && rapierVeh) {
          ctx.socket.emit('mv:state', {
            x: myCar.position.x,
            y: myCar.position.y - rapierVeh.state.restRideHeight,
            z: myCar.position.z,
            qx: myCar.quaternion.x, qy: myCar.quaternion.y, qz: myCar.quaternion.z, qw: myCar.quaternion.w,
            yaw: gridYaw, steer: 0, speed: 0, lap: 1, driftScore: 0, finished: false
          });
        }
      }

      if (aiBotCfg && !ALL_MAPS[mapId]?.isGarage) {
        const botCarId = (aiBotCfg.car && CAR_SPECS[aiBotCfg.car]) ? aiBotCfg.car : 'skyline';
        const botName = aiBotCfg.name || 'Skyline R34 (AI)';
        const botSide = 1.95;
        const bx = loaded.spawn.x + Math.cos(gridYaw) * botSide;
        const bz = loaded.spawn.z - Math.sin(gridYaw) * botSide;
        const by = probeSpawnSurfaceY(physicsWorldObj, bx, loaded.spawn.y, bz);
        botSpawnPose = { x: bx, y: Number.isFinite(by) ? by : loaded.spawn.y, z: bz, yaw: gridYaw };
        botCar = buildVehicleMesh(botCarId, null, botName);
        const botDiffMode = aiBotCfg.difficulty === 'tryhard' ? 'tryhard' : 'normal';
        botVeh = createRapierVehicle(physicsWorldObj, botCarId, botSpawnPose, {
          upgrades: { engine: 3, turbo: 3, tires: 3 },
          aiBotTuning: botDiffMode
        });
        scene.add(botCar);
        aiBot = createAiBotDriver({
          physicsWorldObj,
          glbWorld: loaded,
          activeCheckpoints,
          mapId,
          totalLaps,
          difficulty: aiBotCfg.difficulty || 'normal',
          rapierVeh: botVeh,
          botMesh: botCar,
          navGraph
        });
        aiBot.syncVisual(1, 0.016);
      }

      ghostCar = null;
      ghostFrames = [];
      ghostSampleTimer = 0;
      ghostWheelSpin = 0;
      if (ghostCfg && Array.isArray(ghostCfg.frames) && ghostCfg.frames.length >= 2 && !ALL_MAPS[mapId]?.isGarage) {
        const gCarId = (ghostCfg.carId && CAR_SPECS[ghostCfg.carId]) ? ghostCfg.carId : selectedCar;
        ghostCar = buildVehicleMesh(gCarId, null, `GHOST (${ghostCfg.bestTimeS.toFixed(1)}s)`);
        const applyGhostStyle = (rootObj) => {
          rootObj.traverse((o) => {
            if (!o.isMesh || !o.material) return;
            o.castShadow = false;
            o.receiveShadow = false;
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            const cloned = mats.map((m) => {
              const cm = m.clone();
              cm.transparent = true;
              cm.opacity = 0.40;
              cm.depthWrite = false;
              if (cm.color) cm.color.lerp(new THREE.Color(0x7dd3fc), 0.25);
              if (cm.emissive) {
                cm.emissive.setHex(0x0284c7);
                cm.emissiveIntensity = 0.25;
              }
              return cm;
            });
            o.material = Array.isArray(o.material) ? cloned : cloned[0];
          });
        };
        applyGhostStyle(ghostCar);
        ghostCar.userData.onGlbLoaded = () => applyGhostStyle(ghostCar);
        sampleGhostPose(ghostCfg.frames, 0, _gPos, _gQuat, _gQuatA, _gQuatB);
        ghostCar.position.copy(_gPos);
        ghostCar.quaternion.copy(_gQuat);
        ghostCar.renderOrder = 2;
        scene.add(ghostCar);
      }

      const posWrapEl = hudEl.querySelector('#crPosWrap');
      if (posWrapEl) posWrapEl.classList.toggle('hidden', !(aiBot || ghostCar));
      const posSepEl = hudEl.querySelector('#crPosSep');
      if (posSepEl) posSepEl.classList.toggle('hidden', !(aiBot || ghostCar));

      peers.forEach((e) => scene.add(e.mesh));
      lap = 1; cpIndex = 0; driftScore = 0; driftCombo = 1; raceTime = 0; finished = false; boostCd = 0;
      nitro = 100; camYaw = gridYaw; camY = myCar.position.y + 3.5; camLookY = myCar.position.y + 1.05;
      resetRewindBuffer();
      captureHistorySnapshot();
      gridCountdown = isServerRoom ? 0 : (aiBot ? 2.0 : 0); lastCountdownInt = 4;
      loopVisited = new Set([0]);
      updateGlbCheckpointVisuals();

      const goalEl = hudEl.querySelector('#crGoalHint');
      const goalTxt = hudEl.querySelector('#crGoalText');
      if (goalEl && goalTxt) {
        goalEl.classList.remove('hidden');
        goalTxt.textContent = stripEmoji(loaded.def.mode === 'loop'
          ? `Finish ${totalLaps} Laps to Win!`
          : (loaded.def.goalText || 'Complete the race!'));
      }
      const cpWrap = hudEl.querySelector('#crCpWrap');
      if (cpWrap) cpWrap.classList.toggle('hidden', false);
      setLoadUi(100, 'Ready to race!');
      if (sharedLoad) sharedLoad.hide();
      if (loadOverlay) loadOverlay.classList.add('hidden');
      carAudio.playStart(selectedCar);
    } catch (err) {
      console.error('Track/physics init failed:', err);
      if (token !== mapLoadToken) return;
      glbLoading = false;
      setLoadUi(100, `Could not load ${isTest ? 'Test Course' : def.name}`);
      if (sharedLoad) sharedLoad.hide();
      if (loadOverlay) loadOverlay.classList.add('hidden');
    }
  }

  async function buildGarageScene() {
    const token = ++mapLoadToken;
    freeCurrentPhysics();
    scene = new THREE.Scene();
    skyLights = createSkyAndLights(scene, ctx.quality, {
      skyColor: 0xfdba74, fogColor: 0xfed7aa, fogDensity: 0.0022, sunInt: 2.35
    });
    if (skyLights && skyLights.sun && skyLights.sun.target) scene.add(skyLights.sun.target);
    const spot = new THREE.SpotLight(0xfffbeb, 65, 28, Math.PI * 0.34, 0.45, 1.2);
    spot.position.set(0, 7.5, 2.5);
    scene.add(spot); scene.add(spot.target);

    smokePool = []; glbWorld = null; glbLoading = true;
    garagePad = { x: 0, y: 0.14, z: 0 };
    const desertGround = new THREE.Mesh(
      new THREE.PlaneGeometry(500, 500),
      new THREE.MeshStandardMaterial({ map: sandTex(32, 32), roughness: 0.95 })
    );
    desertGround.rotation.x = -Math.PI / 2;
    desertGround.position.y = -0.02;
    desertGround.receiveShadow = true;
    scene.add(desertGround);

    const loadOverlay = hudEl.querySelector('#crLoadOverlay');
    const loadTitle = hudEl.querySelector('#crLoadTitle');
    const loadCar = hudEl.querySelector('#crLoadCar');
    const loadStage = hudEl.querySelector('#crLoadStage');
    const loadBarFill = hudEl.querySelector('#crLoadBarFill');
    const loadPct = hudEl.querySelector('#crLoadPct');
    if (loadOverlay) {
      loadOverlay.classList.remove('hidden');
      if (loadTitle) loadTitle.textContent = '3D Desert Garage Showroom';
      if (loadCar) loadCar.textContent = (CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name;
      if (loadBarFill) loadBarFill.style.width = '35%';
      if (loadPct) loadPct.textContent = '35%';
      if (loadStage) loadStage.textContent = 'Preparing showroom turntable…';
    }
    try {
      const garageModel = await loadGlbModel('/assets/racing/garage.glb', { groundY: true, castShadow: false });
      if (token !== mapLoadToken) return;
      scene.add(garageModel);
      garageModel.updateMatrixWorld(true);
      const padObj = garageModel.getObjectByName('Circle_ImageTexture_0') || garageModel.getObjectByName('Circle_YellowMetal_0');
      if (padObj) {
        const padBox = new THREE.Box3().setFromObject(padObj);
        const padC = new THREE.Vector3();
        padBox.getCenter(padC);
        garagePad = { x: padC.x, y: padBox.max.y + 0.02, z: padC.z };
      }
      spot.position.set(garagePad.x, 7.2, garagePad.z + 1.5);
      spot.target.position.set(garagePad.x, garagePad.y, garagePad.z);
    } catch {
      if (token !== mapLoadToken) return;
    }
    glbLoading = false;
    if (loadOverlay) loadOverlay.classList.add('hidden');

    myCar = buildVehicleMesh(selectedCar, null, '');
    myCar.position.set(garagePad.x, garagePad.y, garagePad.z);
    yaw = 0.28;
    myCar.rotation.y = yaw;
    scene.add(myCar);
    finished = false; nitro = 100; garageSteerSmoothed = 0; garageOrbitYaw = 0.55;
    carAudio.playGarageEnter();
    showRaceToast('3D Garage · W = Rev · H = Horn · A/D = Steer · Pick Car in Track/Car Menu!', 3800);
  }

  function loadMap(mapId) {
    mapLoadToken++;
    glbLoading = false; glbWorld = null;
    resetRewindBuffer();
    const loadOverlay = hudEl.querySelector('#crLoadOverlay');
    if (loadOverlay) loadOverlay.classList.add('hidden');
    const pitDrawer = hudEl.querySelector('#crPitDrawer');
    if (pitDrawer) pitDrawer.classList.add('hidden');

    const prevId = activeMapId;
    activeMapId = ALL_MAPS[mapId] ? mapId : 'alps';
    if (!ALL_MAPS[activeMapId].isGarage) prevRaceMapId = activeMapId;
    else if (prevId && !ALL_MAPS[prevId].isGarage) prevRaceMapId = prevId;

    const meta = ALL_MAPS[activeMapId];
    const blEl = hudEl.querySelector('#crBottomLeft');
    if (blEl) blEl.classList.toggle('hidden', !!meta.isGarage);
    const radarWrap = hudEl.querySelector('#crRadarWrap');
    if (meta.isGarage && radarWrap) { radarLarge = false; radarWrap.classList.remove('large'); }
    const goalEl = hudEl.querySelector('#crGoalHint');
    if (goalEl && meta.isGarage) goalEl.classList.add('hidden');

    if (meta.isGarage) buildGarageScene();
    else buildTrackAndPhysicsScene(activeMapId);

    const cpWrap = hudEl.querySelector('#crCpWrap');
    if (cpWrap) cpWrap.classList.toggle('hidden', false);
    const wBadge = hudEl.querySelector('#crWeatherLabel');
    if (wBadge) {
      wBadge.textContent = stripEmoji(meta.isGarage
        ? 'Garage Showroom'
        : meta.isTestCourse
          ? 'Stacked Bridge & Skid Test'
          : GLB_TRACK_DEFS[activeMapId].name);
    }
    refreshTachoScale();
  }

  /* ---------- Transparent Forza / Paburrito Open-Arc Telemetry Math ---------- */
  const TACHO_START = -96;
  const TACHO_SWEEP = 126;
  const ARC_CX = 182;
  const ARC_CY = 168;
  const ARC_R = 136;
  const polar = (cx, cy, r, deg) => {
    const rad = (deg * Math.PI) / 180;
    return [cx + r * Math.sin(rad), cy - r * Math.cos(rad)];
  };
  const arcD = (cx, cy, r, d0, d1) => {
    const span = d1 - d0;
    if (span <= 0.2) return '';
    const [x0, y0] = polar(cx, cy, r, d0);
    const [x1, y1] = polar(cx, cy, r, d1);
    const large = span > 180 ? 1 : 0;
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };

  function buildTachoMarks(redlineRpm = 8000) {
    const maxK = Math.max(6, Math.ceil((redlineRpm || 8000) / 1000));
    const redStartDeg = TACHO_START + TACHO_SWEEP * 0.80;
    const redEndDeg = TACHO_START + TACHO_SWEEP;
    let out = `<path d="${arcD(ARC_CX, ARC_CY, ARC_R, TACHO_START, redStartDeg)}" fill="none" stroke="rgba(255,255,255,0.34)" stroke-width="5"/>`;
    out += `<path d="${arcD(ARC_CX, ARC_CY, ARC_R, redStartDeg, redEndDeg)}" fill="none" stroke="#ec4899" stroke-width="7"/>`;
    // Subtle inner reference arc
    out += `<path d="${arcD(ARC_CX, ARC_CY, ARC_R - 14, TACHO_START + 2, redStartDeg)}" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="1.5"/>`;
    const totalMinor = maxK * 2;
    for (let i = 0; i <= totalMinor; i++) {
      const frac = i / totalMinor;
      const deg = TACHO_START + TACHO_SWEEP * frac;
      const isMajor = i % 2 === 0;
      const isRed = frac >= 0.80;
      const [x1, y1] = polar(ARC_CX, ARC_CY, isMajor ? ARC_R - 14 : ARC_R - 8, deg);
      const [x2, y2] = polar(ARC_CX, ARC_CY, ARC_R + 1, deg);
      out += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${isRed ? '#f43f5e' : '#f8fafc'}" stroke-width="${isMajor ? 2.2 : 1.1}" opacity="${isMajor ? '0.96' : '0.62'}"/>`;
      if (isMajor) {
        const val = i / 2;
        const [tx, ty] = polar(ARC_CX, ARC_CY, ARC_R + 13, deg);
        out += `<text x="${tx.toFixed(1)}" y="${(ty + 3.5).toFixed(1)}" text-anchor="middle" fill="${isRed ? '#f43f5e' : '#f8fafc'}" font-size="11.5" font-weight="800" font-style="italic" font-family="system-ui,sans-serif">${val}</text>`;
      }
    }
    return out;
  }

  function refreshTachoScale() {
    const grp = hudEl.querySelector('#crTachoMarks');
    if (!grp) return;
    const sp = CAR_SPECS[selectedCar] || CAR_SPECS.bmw;
    grp.innerHTML = buildTachoMarks((sp.drivetrain && sp.drivetrain.redlineRpm) || 8000);
  }

  hudEl.innerHTML = `
    <canvas id="crSpeedFx" class="cr-speed-fx"></canvas>

    <!-- TOP-LEFT: Minimal Transparent Telemetry Strip (Game logo removed) -->
    <div class="r3-topleft">
      <div class="r3-info-strip">
        <span class="r3-info-item ${aiBotCfg ? '' : 'hidden'}" id="crPosWrap" style="color:#facc15">
          <strong id="crPos">POS 1/2</strong>
          <span id="crBotProgress" style="font-size:.72rem;color:#38bdf8;margin-left:6px">AI: L1</span>
        </span>
        <span class="r3-sep ${aiBotCfg ? '' : 'hidden'}" id="crPosSep"></span>
        <span class="r3-info-item">
          <svg class="r3-ic" viewBox="0 0 24 24"><path d="M5 21V4h9l1 2h4v9h-6l-1-2H5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
          <span class="r3-lbl">LAP</span>
          <strong><span id="crLap">1</span>/<span id="crTotalLaps">${totalLaps}</span></strong>
        </span>
        <span class="r3-sep"></span>
        <span class="r3-info-item" id="crCpWrap">
          <svg class="r3-ic" viewBox="0 0 24 24"><path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="10" r="2.2" fill="currentColor"/></svg>
          <strong id="crCp">0/0</strong>
        </span>
        <span class="r3-sep"></span>
        <span class="r3-info-item"><strong id="crDist">0 m</strong></span>
        <span class="r3-sep"></span>
        <span class="r3-info-item">
          <svg class="r3-ic" viewBox="0 0 24 24"><circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 9v4l2.5 2M9 2h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          <strong><span id="crTime">0.0</span> s</strong>
        </span>
        <span class="r3-sep"></span>
        <span class="r3-info-item r3-track-name" id="crWeatherLabel">${stripEmoji(ALL_MAPS[activeMapId].label)}</span>
      </div>
      <div style="display:flex;align-items:flex-start;gap:8px;margin-top:6px;flex-wrap:wrap;">
        <button type="button" class="r3-icon-btn r3-mob-rev-btn" id="crMobReverseBtn" title="Hold to Rewind (up to 20s)" aria-label="Hold to Rewind">
          <svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="11 19 2 12 11 5 11 19" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><polygon points="22 19 13 12 22 5 22 19" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>
        </button>
        <div class="r3-mp-bar ${isServerRoom ? '' : 'hidden'}" id="crMultiLobbyBar" style="margin-top:0;">
          <span class="r3-mp-room" id="crMpRoomCopy" title="Click to copy invite link">ROOM: <strong id="crMpCode">${(currentZone && currentZone.code) || '—'}</strong></span>
          <span class="r3-sep"></span>
          <span>PLAYERS: <strong id="crMpCount">${(currentZone && currentZone.players ? currentZone.players.length : 1)}/4</strong></span>
          <span class="r3-sep"></span>
          <span id="crMpReadyList" style="display:inline-flex;gap:5px;flex-wrap:wrap;"></span>
        </div>
      </div>
    </div>

    <!-- TOP-RIGHT: Microphone, Ready (Multiplayer), Radio, Pause -->
    <div class="r3-topright">
      <button type="button" class="r3-icon-btn r3-mic-btn r3-mic-off ${isServerRoom ? '' : 'hidden'}" id="crMicBtn" title="Toggle Microphone (Voice Chat)" aria-label="Toggle Microphone" aria-pressed="false">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M19 10v2a7 7 0 0 1-14 0v-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="12" y1="19" x2="12" y2="23" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line id="crMicSlash" x1="4" y1="4" x2="20" y2="20" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
      </button>
      <button type="button" class="r3-ready-btn ${isServerRoom && (zonePhase === 'lobby_ready' || zonePhase === 'lobby') ? '' : 'hidden'}" id="crReadyBtn">${myReady ? 'READY ✓' : 'READY'}</button>
      <button type="button" class="r3-icon-btn r3-radio-off" id="crRadioBtn" title="Toggle Radio" aria-label="Toggle Radio" aria-pressed="false">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="8" width="18" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M7 8l9-5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="8.5" cy="14" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M14 12h4M14 16h4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      </button>
      <button type="button" class="r3-icon-btn" id="crPauseBtn" title="Pause (Esc)" aria-label="Pause">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1" fill="currentColor"/><rect x="13.8" y="5" width="4.2" height="14" rx="1" fill="currentColor"/></svg>
      </button>
    </div>

    <!-- IN-RACE SETTINGS MODAL (Audio + Transmission + Live Graphics + Car Selection) -->
    <div id="crSettingsModal" class="rac3-modal hidden" role="dialog" aria-modal="true" aria-labelledby="crSetTitle">
      <div class="rac3-modal-card r3-settings-card">
        <div class="rac3-modal-head">
          <div>
            <span class="rac3-eyebrow">IN-RACE</span>
            <h2 id="crSetTitle">SETTINGS</h2>
          </div>
          <button type="button" class="rac3-icon-close" id="crSetCloseBtn" aria-label="Close">X</button>
        </div>
        <div class="rac3-set-group">
          <h3>DRIVER PROFILE</h3>
          <div class="r3-seg-row">
            <span>Player Name</span>
            <input id="crPlayerName" type="text" maxlength="20" placeholder="Racer" class="rac3-select" style="width:100%;">
          </div>
          <h3>DRIVING &amp; GRAPHICS</h3>
          <div class="r3-seg-row">
            <span>Transmission</span>
            <div class="r3-seg-group">
              <button type="button" class="r3-seg-btn ${transmissionMode === 'auto' ? 'active' : ''}" data-trans="auto">Automatic</button>
              <button type="button" class="r3-seg-btn ${transmissionMode === 'manual' ? 'active' : ''}" data-trans="manual">Manual (E / Q)</button>
            </div>
          </div>
          <div class="r3-seg-row">
            <span>Graphics Quality</span>
            <div class="r3-seg-group">
              <button type="button" class="r3-seg-btn ${currentQuality === 'low' ? 'active' : ''}" data-qual="low">Low<small style="display:block;font-size:.52rem;opacity:.78;font-weight:600;line-height:1.1;margin-top:1px;">Mobile</small></button>
              <button type="button" class="r3-seg-btn ${currentQuality === 'medium' ? 'active' : ''}" data-qual="medium">Medium<small style="display:block;font-size:.52rem;opacity:.78;font-weight:600;line-height:1.1;margin-top:1px;">Recommended</small></button>
              <button type="button" class="r3-seg-btn ${currentQuality === 'high' ? 'active' : ''}" data-qual="high">High</button>
              <button type="button" class="r3-seg-btn ${currentQuality === 'ultra' ? 'active' : ''}" data-qual="ultra">Ultra</button>
            </div>
          </div>
          <div class="r3-seg-row">
            <span>Motion Blur</span>
            <div style="display:flex;justify-content:flex-end;">
              <button type="button" class="r3-set-chip ${motionBlurEnabled ? 'active' : ''}" id="crMotionBlurBtn">${motionBlurEnabled ? 'ON' : 'OFF'}</button>
            </div>
          </div>
        </div>
        <div class="rac3-set-group">
          <h3>SOUND CONTROLS</h3>
          <label class="rac3-slider-row">
            <span>Master Volume</span>
            <input id="crVolMaster" type="range" min="0" max="100" value="85">
            <strong id="crVolMasterVal">85%</strong>
          </label>
          <label class="rac3-slider-row">
            <span>Sound Effects</span>
            <input id="crVolSfx" type="range" min="0" max="100" value="85">
            <strong id="crVolSfxVal">85%</strong>
          </label>
          <label class="rac3-slider-row">
            <span>Music Volume</span>
            <input id="crVolMusic" type="range" min="0" max="100" value="55">
            <strong id="crVolMusicVal">55%</strong>
          </label>
          <label class="rac3-slider-row">
            <span>Voice Chat Volume</span>
            <input id="crVolVoice" type="range" min="0" max="100" value="85">
            <strong id="crVolVoiceVal">85%</strong>
          </label>
          <div class="r3-set-actions">
            <button type="button" class="r3-set-chip" id="crMuteToggleBtn">Mute All (M): OFF</button>
            <button type="button" class="r3-set-chip" id="crRewindBtn">Rewind 5s</button>
            <button type="button" class="r3-set-chip" id="crResetBtn">Reset to Grid</button>
          </div>
        </div>
        <div class="rac3-set-group">
          <h3>CHANGE CAR</h3>
          <div class="r3-set-actions" style="margin-top:0;margin-bottom:4px">
            <button type="button" class="rac3-btn gold" id="crOpenGarageBtn" style="width:100%">OPEN 3D GARAGE (CURRENT: ${(CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name})</button>
          </div>
        </div>
        <div class="rac3-modal-foot">
          <button type="button" class="rac3-btn gold" id="crSetDoneBtn">DONE</button>
        </div>
      </div>
    </div>

    <!-- EXISTING PAUSE MENU -->
    <div id="crPauseModal" class="rac3-modal hidden" role="dialog" aria-modal="true" aria-labelledby="crPauseTitle">
      <div class="rac3-modal-card cr-pause-card">
        <div class="rac3-modal-head" style="align-items:center;">
          <div style="display:flex;align-items:center;gap:12px;">
            <button type="button" class="rac3-btn hidden" id="crPauseControlsBack" style="padding:7px 12px;font-size:.78rem;">← BACK</button>
            <div>
              <span class="rac3-eyebrow" id="crPauseEyebrow">RACE PAUSED</span>
              <h2 id="crPauseTitle">PAUSED</h2>
            </div>
          </div>
        </div>
        <div class="cr-pause-menu" id="crPauseMenuList">
          <button type="button" class="rac3-btn gold" id="crPauseResume">RESUME</button>
          ${isServerRoom ? '' : '<button type="button" class="rac3-btn" id="crPauseRestart">RESTART RACE</button>'}
          <button type="button" class="rac3-btn" id="crPauseChangeCar">CHANGE CAR</button>
          <button type="button" class="rac3-btn" id="crPauseSettings">SETTINGS</button>
          <button type="button" class="rac3-btn" id="crPauseHelp">HELP / CONTROLS</button>
          <button type="button" class="rac3-btn" id="crPauseExit">EXIT TO MAIN MENU</button>
        </div>
        <div id="crPauseControlsBox" class="rac3-controls-grid hidden" style="margin-top:4px">
          <div><strong>W / Up</strong><span>Accelerate</span></div>
          <div><strong>S / Down</strong><span>Brake / Reverse</span></div>
          <div><strong>A / D or Left / Right</strong><span>Steer</span></div>
          <div><strong>Space</strong><span>Handbrake / Drift</span></div>
          <div><strong>Shift</strong><span>Nitro Boost</span></div>
          <div><strong>E / Q</strong><span>Shift Up / Down</span></div>
          <div><strong>C</strong><span>Change Camera Perspective (Front / Back)</span></div>
          <div><strong>B / Backspace</strong><span>Hold to Rewind</span></div>
          <div><strong>R / M / Esc</strong><span>Radio / Mute / Pause</span></div>
          <div><strong>H</strong><span>Horn</span></div>
        </div>
      </div>
    </div>

    <div id="crToast" class="cr-toast hidden"></div>
    <div id="crFadeOverlay" class="cr-fade-overlay"></div>
    <div id="crSpectatorBar" class="cr-spec-bar hidden">
      <button type="button" class="rac3-btn" id="crSpecPrev" style="padding:6px 12px;">PREV</button>
      <div class="cr-spec-info"><span>SPECTATING</span><strong id="crSpecName">Player</strong></div>
      <button type="button" class="rac3-btn" id="crSpecNext" style="padding:6px 12px;">NEXT</button>
      <button type="button" class="rac3-btn gold" id="crSpecExit" style="padding:6px 12px;">HOME</button>
    </div>
    <div id="crGarageOverlay" class="hidden" style="position:fixed;inset:0;z-index:45;background:#090a0d"></div>
    <pre id="crDebugPanel" class="hidden" style="position:fixed;top:62px;left:18px;z-index:11;padding:10px 12px;border-radius:8px;background:rgba(10,12,16,.88);border:1px solid #22d3ee;color:#cbd5e1;font-size:.70rem;line-height:1.42;max-width:min(400px,92vw);pointer-events:none;font-family:ui-monospace,monospace;white-space:pre-wrap"></pre>
    <div id="crLoadOverlay" class="hidden" style="position:absolute;inset:0;z-index:25;background:#090a0d;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;text-align:center;pointer-events:all"></div>
    <div class="r3-countdown hidden" id="crCountdown">3</div>

    <!-- BOTTOM-LEFT: Transparent Circular Minimap (Forza-style) -->
    <div class="r3-bottomleft" id="crBottomLeft">
      <div class="r3-dist-pill">
        <svg class="r3-ic" viewBox="0 0 24 24"><path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="10" r="2.2" fill="currentColor"/></svg>
        <strong id="crMiniDist">0 m</strong>
      </div>
      <div class="r3-radar-wrap" id="crRadarWrap" title="Click map to enlarge">
        <canvas id="crRadar" class="r3-radar-cvs" width="164" height="164"></canvas>
        <svg class="r3-radar-ring" viewBox="0 0 180 180" aria-hidden="true">
          <circle cx="90" cy="90" r="87" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="1.5"/>
          <path d="${arcD(90, 90, 87, 150, 290)}" fill="none" stroke="#22d3ee" stroke-width="2.6" stroke-linecap="round"/>
          <text x="148" y="88" fill="#f8fafc" font-size="13" font-weight="800" text-anchor="middle" font-family="system-ui,sans-serif">N</text>
        </svg>
      </div>
      <div id="crGoalHint" class="r3-guide-pill hidden">
        <span id="crGoalText">Complete the race!</span>
      </div>
    </div>

    <!-- BOTTOM-RIGHT: Transparent Forza / Paburrito Open RPM Arc + Gear + Speed + N2O -->
    <div class="r3-bottomright">
      <div class="r3-open-tacho" id="crTachoGauge">
        <svg viewBox="0 0 320 200" class="r3-open-svg" aria-hidden="true">
          <g id="crTachoMarks"></g>
          <path id="crRpmArc" d="" fill="none" stroke="#f8fafc" stroke-width="6.5"/>
          <line id="crRpmNeedle" x1="${ARC_CX}" y1="${ARC_CY}" x2="${ARC_CX}" y2="${ARC_CY}" stroke="#f8fafc" stroke-width="2.8" stroke-linecap="round"/>
        </svg>
        <div class="r3-open-data">
          <div class="r3-open-left">
            <div class="r3-rpm-line">
              <strong id="crRpmVal" class="r3-rpm-num">1000</strong>
              <span class="r3-rpm-unit">RPM</span>
              <span id="crShiftPill" class="r3-shift-tri" aria-hidden="true"></span>
            </div>
            <div class="r3-spd-line">
              <strong id="crSpeed" class="r3-speed-num">0</strong>
              <span class="r3-speed-unit">KM/H</span>
            </div>
          </div>
          <div class="r3-open-gear">
            <div class="r3-gear-top"><span>GEAR</span><span id="crTransBadge" class="r3-trans-tag">${transmissionMode === 'manual' ? 'MAN' : 'AUTO'}</span></div>
            <strong id="crGear" class="r3-gear-num">N</strong>
          </div>
        </div>
        <div class="r3-n2o-strip" id="crNitroGauge">
          <span class="r3-n2o-tag">N<sub>2</sub>O</span>
          <div class="r3-n2o-track"><div id="crNitroBar" class="r3-n2o-fill"></div></div>
          <span id="crNitro" class="r3-sr-only">100</span>
        </div>
        <span id="crDrift" class="r3-sr-only">0</span>
      </div>
    </div>`;

  refreshTachoScale();

  function drawRadar() {
    const cvs = hudEl.querySelector('#crRadar');
    if (!cvs || !myCar || ALL_MAPS[activeMapId].isGarage) return;
    const S = radarLarge ? 320 : 164;
    if (cvs.width !== S || cvs.height !== S) { cvs.width = S; cvs.height = S; }
    const c = cvs.getContext('2d');
    c.clearRect(0, 0, S, S);
    if (glbWorld && glbWorld.bounds) {
      const b = glbWorld.bounds;
      const rs = (S * 0.86) / b.span;
      const gx = (wx) => S * 0.5 + (wx - b.cx) * rs;
      const gz = (wz) => S * 0.5 + (wz - b.cz) * rs;
      const mk = S / 164;

      c.save();
      c.beginPath(); c.arc(S * 0.5, S * 0.5, S * 0.5, 0, Math.PI * 2); c.clip();
      if (glbWorld.minimapCanvas) c.drawImage(glbWorld.minimapCanvas, 0, 0, S, S);

      const cps = activeCheckpoints.length ? activeCheckpoints : (glbWorld.checkpoints || []);
      if (glbWorld.def && glbWorld.def.hasCheckpoints && cps.length) {
        const act = cps[cpIndex];
        if (act) {
          c.strokeStyle = '#22d3ee'; c.lineWidth = (glbWorld.def.mode === 'random10' ? 3 : 2.6) * mk;
          c.beginPath();
          c.moveTo(gx(myCar.position.x), gz(myCar.position.z));
          if (Array.isArray(act.approachWp) && act.approachWp.length >= 2) {
            const nearI = getNearestWaypointIdx(myCar.position, act.approachWp);
            for (let wi = Math.min(nearI + 1, act.approachWp.length - 1); wi < act.approachWp.length; wi++) {
              c.lineTo(gx(act.approachWp[wi].x), gz(act.approachWp[wi].z));
            }
          } else {
            c.lineTo(gx(act.x), gz(act.z));
          }
          c.stroke();
        }
        cps.forEach((cp, idx) => {
          if (glbWorld.def.mode === 'random10' && idx !== cpIndex && idx > cpIndex && !(glbWorld.barcelonaData)) return;
          c.fillStyle = idx === cpIndex ? '#facc15' : (idx < cpIndex ? '#22c55e' : 'rgba(255,255,255,0.55)');
          c.beginPath(); c.arc(gx(cp.x), gz(cp.z), (idx === cpIndex ? 4.8 : 2.6) * mk, 0, Math.PI * 2); c.fill();
        });
      } else if (loopVisited.size >= 3) {
        c.strokeStyle = '#22d3ee'; c.lineWidth = 2.4 * mk;
        c.beginPath(); c.moveTo(gx(myCar.position.x), gz(myCar.position.z)); c.lineTo(gx(glbWorld.spawn.x), gz(glbWorld.spawn.z)); c.stroke();
      }
      peers.forEach((e) => { c.fillStyle = '#22d3ee'; c.beginPath(); c.arc(gx(e.mesh.position.x), gz(e.mesh.position.z), 4.2 * mk, 0, Math.PI * 2); c.fill(); });
      if (botCar && aiBot) {
        c.fillStyle = '#f97316'; c.strokeStyle = '#090a0d'; c.lineWidth = 1.4;
        c.beginPath(); c.arc(gx(botCar.position.x), gz(botCar.position.z), 4.8 * mk, 0, Math.PI * 2); c.fill(); c.stroke();
      }
      c.save(); c.translate(gx(myCar.position.x), gz(myCar.position.z)); c.rotate(-yaw + Math.PI);
      c.fillStyle = '#f8fafc'; c.strokeStyle = '#090a0d'; c.lineWidth = 1.6;
      c.beginPath(); c.moveTo(0, -7 * mk); c.lineTo(5 * mk, 5 * mk); c.lineTo(0, 2.2 * mk); c.lineTo(-5 * mk, 5 * mk); c.closePath(); c.fill(); c.stroke();
      c.restore();
      c.restore();
    }
  }

  const blurHudFocus = (e) => {
    const tgt = e && e.target;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT')) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT') && setModalEl && !setModalEl.classList.contains('hidden')) return;
    if (ae && hudEl.contains(ae)) {
      ae.blur();
    }
  };
  hudEl.addEventListener('click', blurHudFocus);

  const radarWrap = hudEl.querySelector('#crRadarWrap');
  if (radarWrap) {
    radarWrap.onclick = (e) => {
      e.stopPropagation();
      radarLarge = !radarLarge;
      radarWrap.classList.toggle('large', radarLarge);
      drawRadar();
      blurHudFocus();
    };
  }

  loadMap(activeMapId);

  const toggleDebugMode = () => {
    debugEnabled = !debugEnabled;
    exhaustDebugOn = debugEnabled;
    hudEl.querySelector('#crDebugPanel')?.classList.toggle('hidden', !debugEnabled);
    if (exhaustRig && exhaustRig.debugGroup) {
      exhaustRig.debugGroup.visible = exhaustDebugOn;
    }
    if (debugOverlay) {
      debugOverlay.setEnabled(debugEnabled, rapierVeh ? rapierVeh.state.spec : CAR_SPECS[selectedCar]);
    }
    showRaceToast(debugEnabled ? 'Physics + Exhaust Debug ON (F8)' : 'Physics + Exhaust Debug OFF');
  };

  function setPaused(flag) {
    paused = Boolean(flag);
    const modal = hudEl.querySelector('#crPauseModal');
    if (modal) modal.classList.toggle('hidden', !paused);
    const ctrlBox = hudEl.querySelector('#crPauseControlsBox');
    if (!paused && ctrlBox) ctrlBox.classList.add('hidden');
    if (!paused && setModalEl) setModalEl.classList.add('hidden');
    if (paused) {
      Object.keys(keys).forEach((k) => { keys[k] = false; });
      if (!isServerRoom) carAudio.setMuted(true);
    } else {
      carAudio.setMuted(muted || inGaragePicker);
      blurHudFocus();
    }
  }

  function closeInRaceSettings() {
    if (setModalEl) setModalEl.classList.add('hidden');
    if (paused) {
      hudEl.querySelector('#crPauseModal')?.classList.remove('hidden');
    } else {
      blurHudFocus();
    }
  }

  function restartRace() {
    if (isServerRoom) return;
    setPaused(false);
    finished = false;
    lap = 1;
    cpIndex = 0;
    driftScore = 0;
    driftCombo = 1;
    raceTime = 0;
    nitro = 100;
    boostCd = 0;
    nitroFxSmooth = 0;
    exhaustBurstTimer = 0;
    prevRaceGear = 1;
    prevRaceRpm = 0;
    impactCd = 0;
    brakeSquealCd = 0;
    neutralHintCd = 0;
    wasNitroHeld = false;
    manualShiftQueue = 0;
    physicsAccumulator = 0;
    rearViewCam = false;
    loopVisited = new Set([0]);
    if (glbWorld && glbWorld.def && glbWorld.def.mode === 'random10' && !aiBot && !ghostCar) {
      soloBarcSeed = Math.floor(Math.random() * 2147483645) + 1;
      activeCheckpoints = buildSeededBarcCheckpoints(glbWorld);
    } else if (glbWorld && glbWorld.checkpoints && glbWorld.def?.mode !== 'random10') {
      activeCheckpoints = glbWorld.checkpoints.slice();
    }
    gridCountdown = aiBot ? 2.0 : 1.8;
    lastCountdownInt = 4;
    resetToRoad();
    captureHistorySnapshot();
    if (aiBot && botSpawnPose) {
      aiBot.reset(botSpawnPose);
      aiBot.syncVisual(1, 0.016);
    }
    ghostFrames = [];
    ghostSampleTimer = 0;
    ghostWheelSpin = 0;
    if (ghostCar && ghostCfg?.frames?.length) {
      sampleGhostPose(ghostCfg.frames, 0, _gPos, _gQuat, _gQuatA, _gQuatB);
      ghostCar.position.copy(_gPos);
      ghostCar.quaternion.copy(_gQuat);
      updateVehicleWheels(ghostCar.userData, 0, 0);
    }
    const timeEl = hudEl.querySelector('#crTime');
    if (timeEl) timeEl.textContent = '0.0';
    const driftEl = hudEl.querySelector('#crDrift');
    if (driftEl) driftEl.textContent = '0';
    const lapEl = hudEl.querySelector('#crLap');
    if (lapEl) lapEl.textContent = '1';
    const nitroEl = hudEl.querySelector('#crNitro');
    if (nitroEl) nitroEl.textContent = '100';
    updateGlbCheckpointVisuals();
    showRaceToast('Race Restarted!');
  }

  const exitRaceToMenu = () => {
    setPaused(false);
    radioOn = false;
    musicManager.setRadioEnabled(false);
    if (ctx.exitToMainMenu) ctx.exitToMainMenu();
    else ctx.exitToWorld();
  };

  const setModalEl = hudEl.querySelector('#crSettingsModal');
  const muteToggleBtn = hudEl.querySelector('#crMuteToggleBtn');
  const garageOverlayEl = hudEl.querySelector('#crGarageOverlay');

  async function swapVehiclePreservingRace(newCarId) {
    if (!newCarId || !CAR_SPECS[newCarId] || !isCarUnlocked(newCarId)) return;
    if (newCarId === selectedCar && myCar) return;
    showRaceToast(`Loading ${(CAR_SPECS[newCarId].shortName || CAR_SPECS[newCarId].name)}...`, 4000);
    await preloadCarModel(newCarId);
    selectedCar = newCarId;
    try { localStorage.setItem('rac3.selectedCar', selectedCar); } catch {}
    if (typeof ctx.onSelectCar === 'function') {
      try { ctx.onSelectCar(selectedCar); } catch {}
    }
    const gBtn = hudEl.querySelector('#crOpenGarageBtn');
    if (gBtn) gBtn.textContent = `OPEN 3D GARAGE (CURRENT: ${(CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name})`;
    refreshTachoScale();
    carAudio.playUnlock();
    carAudio.setCar(selectedCar);
    carAudio.playStart(selectedCar);
    if (isMulti || (ctx.socket && ctx.socket.connected)) {
      ctx.socket.emit('mv:zone-config', { car: selectedCar });
    }
    if (ALL_MAPS[activeMapId].isGarage) {
      const pos = myCar ? myCar.position.clone() : new THREE.Vector3(garagePad.x, garagePad.y, garagePad.z);
      const rotY = myCar ? myCar.rotation.y : 0.28;
      if (myCar) { scene.remove(myCar); disposeClonedMaterials(myCar); }
      myCar = buildVehicleMesh(selectedCar, null, '');
      myCar.position.copy(pos); myCar.rotation.y = rotY;
      scene.add(myCar);
    } else if (physicsWorldObj && myCar) {
      const pos = myCar.position.clone();
      const surfY = probeSpawnSurfaceY(physicsWorldObj, pos.x, pos.y, pos.z);
      spawnDriverVehicle({ x: pos.x, y: Number.isFinite(surfY) ? surfY : pos.y, z: pos.z, yaw });
    }
    showRaceToast(`Switched to ${(CAR_SPECS[selectedCar] || CAR_SPECS.bmw).name}`);
  }

  function closeInRaceGarage(applyCarId = null) {
    if (garageUnmount) { try { garageUnmount(); } catch {} garageUnmount = null; }
    if (garageOverlayEl) { garageOverlayEl.classList.add('hidden'); garageOverlayEl.innerHTML = ''; }
    inGaragePicker = false;
    lastT = performance.now();
    if (applyCarId && CAR_SPECS[applyCarId] && isCarUnlocked(applyCarId)) {
      setPaused(false);
      swapVehiclePreservingRace(applyCarId);
    } else {
      carAudio.setMuted(muted || (!isServerRoom && paused));
      if (paused) {
        hudEl.querySelector('#crPauseModal')?.classList.remove('hidden');
      }
    }
  }

  function openInRaceGarage() {
    if (inGaragePicker || !garageOverlayEl) return;
    if (setModalEl) setModalEl.classList.add('hidden');
    hudEl.querySelector('#crPauseModal')?.classList.add('hidden');
    Object.keys(keys).forEach((k) => { keys[k] = false; });
    inGaragePicker = true;
    carAudio.setMuted(true);
    garageOverlayEl.classList.remove('hidden');
    garageUnmount = mountGarageShowroom(garageOverlayEl, {
      quality: currentQuality,
      initialCar: selectedCar,
      savedCar: selectedCar,
      inRaceMode: true,
      onSelectCar: (cid) => closeInRaceGarage(cid),
      onPlaySolo: (cid) => closeInRaceGarage(cid),
      onBack: () => closeInRaceGarage(null)
    });
  }

  function applyGraphicsQuality(q) {
    if (!QUALITY_PRESETS[q]) return;
    currentQuality = q;
    ctx.quality = q;
    if (ctx.setQuality) ctx.setQuality(q);
    const cfg = QUALITY_PRESETS[q];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, cfg.dpr));
    const cw = container.clientWidth || window.innerWidth;
    const ch = container.clientHeight || window.innerHeight;
    if (cw > 0 && ch > 0) renderer.setSize(cw, ch);
    renderer.shadowMap.enabled = cfg.shadows;
    if (skyLights && skyLights.sun) {
      skyLights.sun.castShadow = cfg.shadows;
      if (cfg.shadows && skyLights.sun.shadow) {
        if (skyLights.sun.shadow.mapSize.x !== cfg.shadowSize) {
          skyLights.sun.shadow.map?.dispose();
          skyLights.sun.shadow.map = null;
          skyLights.sun.shadow.mapSize.set(cfg.shadowSize, cfg.shadowSize);
        }
      }
    }
    renderer.shadowMap.needsUpdate = true;
    hudEl.querySelectorAll('[data-qual]').forEach((b) => b.classList.toggle('active', b.dataset.qual === currentQuality));
    showRaceToast(`GRAPHICS: ${q.toUpperCase()}`);
  }

  function syncInRaceSettings() {
    const pnIn = hudEl.querySelector('#crPlayerName');
    if (pnIn) {
      let curName = ctx.profile?.name || 'Racer';
      try { curName = localStorage.getItem('oc.name') || curName; } catch {}
      pnIn.value = curName;
    }
    const v = getAudioVolumes();
    const mIn = hudEl.querySelector('#crVolMaster');
    const sIn = hudEl.querySelector('#crVolSfx');
    const muIn = hudEl.querySelector('#crVolMusic');
    if (mIn) { mIn.value = String(Math.round(v.master * 100)); hudEl.querySelector('#crVolMasterVal').textContent = `${mIn.value}%`; }
    if (sIn) { sIn.value = String(Math.round(v.sfx * 100)); hudEl.querySelector('#crVolSfxVal').textContent = `${sIn.value}%`; }
    if (muIn) { muIn.value = String(Math.round(v.music * 100)); hudEl.querySelector('#crVolMusicVal').textContent = `${muIn.value}%`; }
    const vvIn = hudEl.querySelector('#crVolVoice');
    if (vvIn) {
      vvIn.value = String(Math.round(voiceVol * 100));
      hudEl.querySelector('#crVolVoiceVal').textContent = `${vvIn.value}%`;
    }
    if (muteToggleBtn) muteToggleBtn.textContent = `Mute All (M): ${muted ? 'ON' : 'OFF'}`;
    hudEl.querySelectorAll('.r3-car-btn').forEach((b) => b.classList.toggle('active', b.dataset.car === selectedCar));
    hudEl.querySelectorAll('[data-trans]').forEach((b) => b.classList.toggle('active', b.dataset.trans === transmissionMode));
    hudEl.querySelectorAll('[data-qual]').forEach((b) => b.classList.toggle('active', b.dataset.qual === currentQuality));
    const mbBtn = hudEl.querySelector('#crMotionBlurBtn');
    if (mbBtn) {
      mbBtn.textContent = motionBlurEnabled ? 'ON' : 'OFF';
      mbBtn.classList.toggle('active', motionBlurEnabled);
    }
  }

  function toggleMasterMute() {
    muted = !muted;
    const v = getAudioVolumes();
    if (muted) {
      preMuteMaster = v.master > 0 ? v.master : 0.85;
      setAudioVolumes({ master: 0 });
      carAudio.setMuted(true);
      showRaceToast('AUDIO MUTED (M)');
    } else {
      const restore = preMuteMaster !== null ? preMuteMaster : 0.85;
      preMuteMaster = null;
      setAudioVolumes({ master: restore });
      if (isServerRoom || !paused) carAudio.setMuted(false);
      showRaceToast('AUDIO UNMUTED');
    }
    applyVoiceVolumeAll();
    syncInRaceSettings();
  }

  function setRadioState(on) {
    radioOn = Boolean(on);
    const active = musicManager.setRadioEnabled(radioOn);
    radioOn = active;
    if (radioBtnEl) {
      radioBtnEl.classList.toggle('r3-radio-on', radioOn);
      radioBtnEl.classList.toggle('r3-radio-off', !radioOn);
      radioBtnEl.setAttribute('aria-pressed', radioOn ? 'true' : 'false');
    }
    return radioOn;
  }

  function showPauseMain() {
    hudEl.querySelector('#crPauseMenuList')?.classList.remove('hidden');
    hudEl.querySelector('#crPauseControlsBox')?.classList.add('hidden');
    hudEl.querySelector('#crPauseControlsBack')?.classList.add('hidden');
    const eb = hudEl.querySelector('#crPauseEyebrow');
    const tt = hudEl.querySelector('#crPauseTitle');
    if (eb) eb.textContent = 'RACE PAUSED';
    if (tt) tt.textContent = 'PAUSED';
  }
  hudEl.querySelector('#crPauseBtn')?.addEventListener('click', () => { showPauseMain(); setPaused(!paused); });
  hudEl.querySelector('#crPauseResume')?.addEventListener('click', () => { showPauseMain(); setPaused(false); });
  if (!isServerRoom) {
    hudEl.querySelector('#crPauseRestart')?.addEventListener('click', () => restartRace());
  }
  hudEl.querySelector('#crPauseChangeCar')?.addEventListener('click', openInRaceGarage);
  hudEl.querySelector('#crPauseSettings')?.addEventListener('click', () => {
    hudEl.querySelector('#crPauseModal')?.classList.add('hidden');
    syncInRaceSettings();
    setModalEl?.classList.remove('hidden');
  });
  hudEl.querySelector('#crPauseHelp')?.addEventListener('click', () => {
    hudEl.querySelector('#crPauseMenuList')?.classList.add('hidden');
    hudEl.querySelector('#crPauseControlsBox')?.classList.remove('hidden');
    hudEl.querySelector('#crPauseControlsBack')?.classList.remove('hidden');
    const eb = hudEl.querySelector('#crPauseEyebrow');
    const tt = hudEl.querySelector('#crPauseTitle');
    if (eb) eb.textContent = 'DRIVING & CAMERA';
    if (tt) tt.textContent = 'CONTROLS';
  });
  hudEl.querySelector('#crPauseControlsBack')?.addEventListener('click', showPauseMain);
  hudEl.querySelector('#crPauseExit')?.addEventListener('click', exitRaceToMenu);

  const radioBtnEl = hudEl.querySelector('#crRadioBtn');
  if (radioBtnEl) {
    radioBtnEl.onclick = () => {
      setRadioState(!radioOn);
      mvSfx.pop();
    };
  }

  hudEl.querySelector('#crSettingsBtn')?.addEventListener('click', () => {
    if (!setModalEl) return;
    const opening = setModalEl.classList.contains('hidden');
    if (opening) {
      syncInRaceSettings();
      setModalEl.classList.remove('hidden');
    } else {
      closeInRaceSettings();
    }
  });
  hudEl.querySelector('#crSetCloseBtn')?.addEventListener('click', closeInRaceSettings);
  hudEl.querySelector('#crSetDoneBtn')?.addEventListener('click', closeInRaceSettings);
  if (setModalEl) setModalEl.onclick = (e) => { if (e.target === setModalEl) closeInRaceSettings(); };

  hudEl.querySelector('#crPlayerName')?.addEventListener('input', (e) => {
    const clean = String(e.target.value || '').replace(/[\u0000-\u001f\u007f<>]/g, '').slice(0, 20);
    const finalName = clean.trim() || 'Racer';
    try { localStorage.setItem('oc.name', finalName); } catch {}
    if (ctx.profile) ctx.profile.name = finalName;
    if (isServerRoom && ctx.socket && ctx.socket.connected) {
      ctx.socket.emit('mv:zone-config', { name: finalName });
    }
  });
  hudEl.querySelector('#crVolMaster')?.addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    hudEl.querySelector('#crVolMasterVal').textContent = `${e.target.value}%`;
    muted = val <= 0;
    setAudioVolumes({ master: val });
    if (!inGaragePicker && (isServerRoom || !paused)) carAudio.setMuted(muted);
    if (muteToggleBtn) muteToggleBtn.textContent = `Mute All (M): ${muted ? 'ON' : 'OFF'}`;
    applyVoiceVolumeAll();
  });
  hudEl.querySelector('#crVolSfx')?.addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    hudEl.querySelector('#crVolSfxVal').textContent = `${e.target.value}%`;
    setAudioVolumes({ sfx: val });
  });
  hudEl.querySelector('#crVolMusic')?.addEventListener('input', (e) => {
    const val = Number(e.target.value) / 100;
    hudEl.querySelector('#crVolMusicVal').textContent = `${e.target.value}%`;
    setAudioVolumes({ music: val });
  });
  hudEl.querySelector('#crVolVoice')?.addEventListener('input', (e) => {
    const val = Math.max(0, Math.min(1, Number(e.target.value) / 100));
    voiceVol = val;
    try { localStorage.setItem('rac3.voiceVol', String(val)); } catch {}
    hudEl.querySelector('#crVolVoiceVal').textContent = `${e.target.value}%`;
    applyVoiceVolumeAll();
  });
  const onVoiceVolEvent = (ev) => {
    const val = Number(ev?.detail?.vol);
    if (Number.isFinite(val)) {
      voiceVol = Math.max(0, Math.min(1, val));
      applyVoiceVolumeAll();
      syncInRaceSettings();
    }
  };
  window.addEventListener('rac3:voice-vol-change', onVoiceVolEvent);
  muteToggleBtn?.addEventListener('click', toggleMasterMute);
  const onMotionBlurEvent = (ev) => {
    motionBlurEnabled = Boolean(ev?.detail?.enabled);
    syncInRaceSettings();
  };
  window.addEventListener('rac3:motion-blur-change', onMotionBlurEvent);
  hudEl.querySelector('#crMotionBlurBtn')?.addEventListener('click', () => {
    motionBlurEnabled = !motionBlurEnabled;
    try { localStorage.setItem('rac3.motionBlur', motionBlurEnabled ? '1' : '0'); } catch {}
    syncInRaceSettings();
    showRaceToast(`MOTION BLUR: ${motionBlurEnabled ? 'ON' : 'OFF'}`);
  });
  hudEl.querySelector('#crRewindBtn')?.addEventListener('click', () => { setPaused(false); rewindHistory(5); });
  hudEl.querySelector('#crResetBtn')?.addEventListener('click', () => { setPaused(false); resetToRoad(); });

  function applyTransmissionSetting(mode) {
    transmissionMode = mode === 'manual' ? 'manual' : 'auto';
    try { localStorage.setItem('rac3.transmission', transmissionMode); } catch {}
    hudEl.querySelectorAll('[data-trans]').forEach((x) => x.classList.toggle('active', x.dataset.trans === transmissionMode));
    const tb = hudEl.querySelector('#crTransBadge');
    if (tb) tb.textContent = transmissionMode === 'manual' ? 'MAN' : 'AUTO';
    if (rapierVeh) {
      if (transmissionMode === 'manual' && Math.abs(rapierVeh.state.speedMs) < 1.5) {
        rapierVeh.state.gear = 0;
      } else if (transmissionMode === 'auto' && rapierVeh.state.gear === 0) {
        rapierVeh.state.gear = 1;
      }
    }
    return transmissionMode;
  }

  hudEl.querySelectorAll('[data-trans]').forEach((b) => {
    b.onclick = () => {
      applyTransmissionSetting(b.dataset.trans);
      showRaceToast(transmissionMode === 'manual' ? 'TRANSMISSION: MANUAL (E/Q, starts in N)' : 'TRANSMISSION: AUTOMATIC');
    };
  });
  hudEl.querySelectorAll('[data-qual]').forEach((b) => {
    b.onclick = () => applyGraphicsQuality(b.dataset.qual);
  });

  hudEl.querySelector('#crOpenGarageBtn')?.addEventListener('click', openInRaceGarage);

  const keys = {};
  let touchMove = { x: 0, y: 0 }, touchDrift = false, touchNitro = false;
  const onKeyDown = (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
      e.preventDefault();
      blurHudFocus();
    }
    if (e.code === 'F7') {
      e.preventDefault();
      navDebugEnabled = !navDebugEnabled;
      if (navDebugOverlay) navDebugOverlay.setEnabled(navDebugEnabled);
      showRaceToast(navDebugEnabled ? 'AI Navigation Debug ON (F7)' : 'AI Navigation Debug OFF');
    }
    if (e.code === 'F8') { e.preventDefault(); toggleDebugMode(); }
    const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (!inInput && !keys[e.code]) {
      if (spectating && (e.code === 'ArrowLeft' || e.code === 'KeyA')) cycleSpectator(-1);
      if (spectating && (e.code === 'ArrowRight' || e.code === 'KeyD')) cycleSpectator(1);
      if (e.code === 'KeyE') manualShiftQueue = 1;
      if (e.code === 'KeyQ') manualShiftQueue = -1;
    }
    keys[e.code] = true;
    if (!inInput && e.code === 'KeyR' && !e.repeat) {
      setRadioState(!radioOn);
      mvSfx.pop();
    }
    if (!inInput && e.code === 'KeyM' && !e.repeat) toggleMasterMute();
    if (!inInput && e.code === 'KeyC' && !e.repeat && !paused) {
      rearViewCam = !rearViewCam;
      showRaceToast(rearViewCam ? 'Rear View Camera (C)' : 'Chase Camera (C)');
    }
    if (!inInput && e.code === 'KeyH' && !paused) carAudio.playHorn();
    if (e.code === 'Escape') {
      if (inGaragePicker) {
        closeInRaceGarage(null);
        return;
      }
      if (setModalEl && !setModalEl.classList.contains('hidden')) {
        closeInRaceSettings();
        return;
      }
      const settingsOpen = !document.getElementById('rac3SettingsModal')?.classList.contains('hidden');
      if (settingsOpen) return;
      if (radarLarge) {
        radarLarge = false;
        hudEl.querySelector('#crRadarWrap')?.classList.remove('large');
        drawRadar();
      } else if (!glbLoading) {
        setPaused(!paused);
      }
    }
  };
  const onKeyUp = (e) => { keys[e.code] = false; };
  window.addEventListener('keydown', onKeyDown); window.addEventListener('keyup', onKeyUp);
  const removeTouch = attachTouchControls(hudEl, {
    onMove: (x, y) => { touchMove.x = x; touchMove.y = y; },
    onActionHold: (held) => { touchDrift = held; },
    actionLabel: 'DRIFT',
    onSprint: (held) => { touchNitro = held; },
    sprintLabel: 'NOS'
  });

  function readGamepad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of pads) {
      if (!gp || !gp.connected) continue;
      const sx = Math.abs(gp.axes[0] || 0) > 0.08 ? -gp.axes[0] : 0; // Left stick (-left = +steerLeft)
      const rt = gp.buttons[7] ? gp.buttons[7].value : 0;             // Right trigger throttle
      const lt = gp.buttons[6] ? gp.buttons[6].value : 0;             // Left trigger brake
      const hb = Boolean((gp.buttons[0] && gp.buttons[0].pressed) || (gp.buttons[1] && gp.buttons[1].pressed));
      const ni = Boolean(gp.buttons[2] && gp.buttons[2].pressed);
      return { sx, rt, lt, hb, ni };
    }
    return null;
  }

  function getGridPoseForSlot(slotIdx) {
    if (!glbWorld || !glbWorld.spawn) return { x: 0, y: 0.4, z: -12, yaw: 0 };
    const gridYaw = glbWorld.spawn.yaw || 0;
    const gridSide = isServerRoom ? (slotIdx % 2 === 0 ? -2.6 : 2.6) : (aiBotCfg ? -1.95 : 0);
    const gridBack = isServerRoom ? Math.floor(slotIdx / 2) * 6.5 : 0;
    const rx = Math.cos(gridYaw) * gridSide - Math.sin(gridYaw) * gridBack;
    const rz = -Math.sin(gridYaw) * gridSide - Math.cos(gridYaw) * gridBack;
    return { x: glbWorld.spawn.x + rx, y: glbWorld.spawn.y, z: glbWorld.spawn.z + rz, yaw: gridYaw };
  }

  function updateLobbyHud(z) {
    if (!isServerRoom || !z) return;
    const codeEl = hudEl.querySelector('#crMpCode');
    const countEl = hudEl.querySelector('#crMpCount');
    const readyListEl = hudEl.querySelector('#crMpReadyList');
    const readyBtnEl = hudEl.querySelector('#crReadyBtn');
    const pls = z.players || [];
    if (codeEl) codeEl.textContent = z.code || '—';
    if (countEl) countEl.textContent = `${pls.length}/4`;
    if (readyListEl) {
      const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      readyListEl.innerHTML = pls.map((pl) =>
        `<span class="r3-mp-ready-pill ${pl.ready ? 'is-ready' : ''}">${esc(pl.name)}${pl.ready ? ' ✓' : ''}</span>`
      ).join('');
    }
    const me = pls.find((pl) => pl.sid === ctx.socket.id);
    if (me) myReady = Boolean(me.ready);
    if (readyBtnEl) {
      const showReady = z.phase === 'lobby_ready' || z.phase === 'lobby';
      readyBtnEl.classList.toggle('hidden', !showReady);
      readyBtnEl.classList.toggle('is-ready', myReady);
      readyBtnEl.textContent = myReady ? 'READY ✓' : 'READY';
    }
    const cdEl = hudEl.querySelector('#crCountdown');
    if (cdEl && !mpCountdownActive && !glbLoading) {
      if (z.phase === 'lobby_ready') {
        const readyCnt = pls.filter((pl) => pl.ready).length;
        cdEl.classList.remove('hidden');
        cdEl.style.fontSize = '1.35rem';
        cdEl.style.top = '18%';
        cdEl.textContent = myReady
          ? `WAITING FOR PLAYERS READY (${readyCnt}/${pls.length})`
          : `CLICK READY TO START (${readyCnt}/${pls.length})`;
      } else if (z.phase === 'playing') {
        cdEl.style.fontSize = '';
        cdEl.style.top = '';
      }
    }
  }

  function getSpectatablePeers(onlyActive = false) {
    const arr = [];
    peers.forEach((e, sid) => { if (!e.finished) arr.push({ sid, entry: e }); });
    if (!onlyActive && arr.length === 0) peers.forEach((e, sid) => arr.push({ sid, entry: e }));
    return arr;
  }

  function updateSpectatorHud() {
    const bar = hudEl.querySelector('#crSpectatorBar');
    const nameEl = hudEl.querySelector('#crSpecName');
    if (!bar) return;
    bar.classList.toggle('hidden', !spectating);
    if (!spectating) return;
    const cur = peers.get(spectateSid);
    if (nameEl) {
      const cName = cur ? (CAR_SPECS[cur.carId]?.shortName || cur.carId) : '';
      nameEl.textContent = cur ? `${cur.name || 'Driver'} · ${cName}` : 'No Drivers';
    }
  }

  function cycleSpectator(dir = 1) {
    const list = getSpectatablePeers(false);
    if (!list.length) return;
    const idx = list.findIndex((x) => x.sid === spectateSid);
    const nextIdx = idx < 0 ? 0 : (idx + dir + list.length) % list.length;
    spectateSid = list[nextIdx].sid;
    updateSpectatorHud();
  }

  function enterSpectatorMode() {
    const list = getSpectatablePeers(true);
    if (!list.length) return false;
    spectating = true;
    spectateSid = list[0].sid;
    updateSpectatorHud();
    showRaceToast('Race Complete — Spectating Remaining Drivers');
    return true;
  }

  /* ---------- Room-Scoped WebRTC Mesh Voice Chat ---------- */
  let voiceVol = (() => {
    try {
      const raw = localStorage.getItem('rac3.voiceVol');
      if (raw === null) return 0.85;
      const v = Number(raw);
      return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.85;
    } catch { return 0.85; }
  })();
  let micStream = null;
  let micMuted = true;
  let micPending = false;
  const voicePeers = new Map(); // sid -> { pc, audio, sender, makingOffer, iceQueue, offerSentAt, sendOffer }
  const pendingPeerStates = new Map(); // sid -> last mv:peer-state received before glbWorld finished loading

  const isOffererFor = (sid) => Boolean(ctx.socket && ctx.socket.id && String(ctx.socket.id) < String(sid));
  const isPoliteFor = (sid) => Boolean(ctx.socket && ctx.socket.id && String(ctx.socket.id) > String(sid));

  function applyVoiceVolumeAll() {
    const master = getAudioVolumes().master ?? 1;
    const eff = muted ? 0 : Math.max(0, Math.min(1, voiceVol * master));
    voicePeers.forEach((vp) => {
      if (vp.audio) {
        vp.audio.muted = eff <= 0;
        vp.audio.volume = eff;
      }
    });
  }

  function unlockVoiceAudioAll() {
    voicePeers.forEach((vp) => {
      if (vp.audio && vp.audio.srcObject && vp.audio.paused) {
        vp.audio.play().catch(() => {});
      }
    });
  }

  function updateMicButtonUi() {
    const btn = hudEl.querySelector('#crMicBtn');
    const slash = hudEl.querySelector('#crMicSlash');
    if (!btn) return;
    btn.classList.toggle('hidden', !isServerRoom);
    const on = Boolean(micStream && !micMuted);
    btn.classList.toggle('r3-mic-on', on);
    btn.classList.toggle('r3-mic-off', !on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Microphone ON (Click to Mute)' : 'Microphone OFF (Click to Unmute)';
    if (slash) slash.style.display = on ? 'none' : '';
  }

  function closeVoicePeer(sid) {
    const vp = voicePeers.get(sid);
    if (!vp) return;
    if (vp._readyTimers) { vp._readyTimers.forEach(clearTimeout); vp._readyTimers = []; }
    voicePeers.delete(sid);
    try { vp.pc.close(); } catch {}
    if (vp.audio) {
      try { vp.audio.pause(); vp.audio.srcObject = null; vp.audio.remove(); } catch {}
    }
  }

  async function ensureAudioTransceiver(vp, allowCreate = true) {
    if (!vp || !vp.pc || vp.pc.signalingState === 'closed') return null;
    const transList = vp.pc.getTransceivers ? vp.pc.getTransceivers() : [];
    let trans = transList.find((t) => t.mid !== null)
      || transList.find((t) => (t.sender?.track?.kind === 'audio') || (t.receiver?.track?.kind === 'audio'))
      || transList[0]
      || null;
    if (!trans && allowCreate && typeof vp.pc.addTransceiver === 'function') {
      try {
        trans = vp.pc.addTransceiver('audio', { direction: 'sendrecv' });
      } catch {}
    }
    if (trans) {
      try { if (trans.direction !== 'sendrecv') trans.direction = 'sendrecv'; } catch {}
      vp.sender = trans.sender;
    }
    const track = micStream ? micStream.getAudioTracks()[0] : null;
    if (track) {
      if (vp.sender && typeof vp.sender.replaceTrack === 'function') {
        try { await vp.sender.replaceTrack(track); } catch {}
      } else if (!transList.length) {
        try { vp.sender = vp.pc.addTrack(track, micStream); } catch {}
      }
    }
    return trans;
  }

  function createVoicePeer(sid) {
    if (!isServerRoom || !sid || sid === ctx.socket.id) return null;
    if (voicePeers.has(sid)) return voicePeers.get(sid);
    if (typeof RTCPeerConnection !== 'function') return null;

    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
      ]
    });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.playsInline = true;
    audio.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none;';
    document.body.appendChild(audio);

    const vp = {
      pc,
      audio,
      sender: null,
      iceQueue: [],
      sigChain: Promise.resolve(),
      lastRemoteSdp: '',
      _readyTimers: [],
      _lastErr: ''
    };
    voicePeers.set(sid, vp);
    applyVoiceVolumeAll();

    function enqueueSig(fn) {
      vp.sigChain = vp.sigChain.then(fn).catch((err) => {
        vp._lastErr = err?.message || String(err);
      });
      return vp.sigChain;
    }

    async function sendOrResendOffer(iceRestart = false) {
      if (pc.signalingState === 'closed' || !isOffererFor(sid)) return;
      if (pc.signalingState === 'have-local-offer' && pc.localDescription && !iceRestart) {
        ctx.socket.emit('mv:rtc-offer', { to: sid, sdp: pc.localDescription });
        return;
      }
      if (pc.signalingState !== 'stable') return;
      await ensureAudioTransceiver(vp, true);
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      ctx.socket.emit('mv:rtc-offer', { to: sid, sdp: pc.localDescription });
    }
    vp.sendOrResendOffer = () => enqueueSig(() => sendOrResendOffer(false));

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        ctx.socket.emit('mv:rtc-ice', { to: sid, candidate: ev.candidate });
      }
    };
    pc.ontrack = (ev) => {
      const stream = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
      audio.srcObject = stream;
      applyVoiceVolumeAll();
      audio.play().catch(() => {
        const unlock = () => {
          audio.play().catch(() => {});
          window.removeEventListener('pointerdown', unlock);
          window.removeEventListener('keydown', unlock);
        };
        window.addEventListener('pointerdown', unlock, { once: true });
        window.addEventListener('keydown', unlock, { once: true });
      });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && isOffererFor(sid)) {
        enqueueSig(() => sendOrResendOffer(true));
      }
    };

    if (isOffererFor(sid)) {
      enqueueSig(() => sendOrResendOffer(false));
    } else {
      [300, 1400, 3200].forEach((delay) => {
        const tid = setTimeout(() => {
          if (voicePeers.get(sid) === vp && !vp.pc.remoteDescription && vp.pc.signalingState !== 'closed') {
            ctx.socket.emit('mv:rtc-ready', { to: sid });
          }
        }, delay);
        vp._readyTimers.push(tid);
      });
      ctx.socket.emit('mv:rtc-ready', { to: sid });
    }
    return vp;
  }

  function syncVoicePeers(pls) {
    if (!isServerRoom || !Array.isArray(pls)) return;
    const active = new Set(pls.map((x) => x.sid));
    for (const sid of [...voicePeers.keys()]) {
      if (!active.has(sid)) closeVoicePeer(sid);
    }
    pls.forEach((zp) => {
      if (zp && zp.sid && zp.sid !== ctx.socket.id) {
        createVoicePeer(zp.sid);
      }
    });
  }

  async function toggleMic() {
    if (!isServerRoom || micPending) return;
    unlockVoiceAudioAll();
    if (!micStream) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showRaceToast('Microphone not supported in this browser.');
        return;
      }
      micPending = true;
      const micBtn = hudEl.querySelector('#crMicBtn');
      if (micBtn) micBtn.style.opacity = '0.65';
      showRaceToast('Enabling microphone…', 1400);
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        const track = micStream.getAudioTracks()[0];
        if (!track) throw new Error('No audio track');
        track.enabled = true;
        micMuted = false;
        for (const [sid, vp] of voicePeers.entries()) {
          await vp.sigChain.catch(() => {});
          try {
            await ensureAudioTransceiver(vp, isOffererFor(sid) || Boolean(vp.pc.remoteDescription));
            if (!vp.pc.remoteDescription) {
              if (isOffererFor(sid)) await vp.sendOrResendOffer();
              else ctx.socket.emit('mv:rtc-ready', { to: sid });
            }
          } catch {}
        }
        ctx.socket.emit('mv:rtc-mic', { muted: false });
        updateMicButtonUi();
        showRaceToast('Microphone ON');
      } catch {
        micStream = null;
        micMuted = true;
        updateMicButtonUi();
        showRaceToast('Microphone permission denied or unavailable');
      } finally {
        micPending = false;
        if (micBtn) micBtn.style.opacity = '';
      }
      return;
    }

    micMuted = !micMuted;
    micStream.getAudioTracks().forEach((t) => { t.enabled = !micMuted; });
    ctx.socket.emit('mv:rtc-mic', { muted: micMuted });
    updateMicButtonUi();
    showRaceToast(micMuted ? 'Microphone MUTED' : 'Microphone ON');
  }

  async function flushIceQueue(vp) {
    if (!vp || !vp.iceQueue || !vp.iceQueue.length) return;
    const items = vp.iceQueue.splice(0, vp.iceQueue.length);
    for (const c of items) {
      try { await vp.pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
    }
  }

  const onRtcReady = (msg) => {
    if (!isServerRoom || !msg || !msg.from || msg.from === ctx.socket.id) return;
    const vp = createVoicePeer(msg.from);
    if (!vp) return;
    if (isOffererFor(msg.from) && !vp.pc.remoteDescription) {
      vp.sendOrResendOffer();
    }
  };

  const onRtcOffer = (msg) => {
    if (!isServerRoom || !msg || !msg.from || !msg.sdp || isOffererFor(msg.from)) return;
    const vp = createVoicePeer(msg.from);
    if (!vp) return;
    if (vp._readyTimers) { vp._readyTimers.forEach(clearTimeout); vp._readyTimers = []; }
    vp.sigChain = vp.sigChain.then(async () => {
      if (vp.pc.signalingState === 'closed') return;
      if (msg.sdp.sdp && msg.sdp.sdp === vp.lastRemoteSdp && vp.pc.localDescription) {
        ctx.socket.emit('mv:rtc-answer', { to: msg.from, sdp: vp.pc.localDescription });
        return;
      }
      vp.lastRemoteSdp = msg.sdp.sdp || '';
      await vp.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      await flushIceQueue(vp);
      await ensureAudioTransceiver(vp, false);
      const answer = await vp.pc.createAnswer();
      await vp.pc.setLocalDescription(answer);
      ctx.socket.emit('mv:rtc-answer', { to: msg.from, sdp: vp.pc.localDescription });
    }).catch((err) => {
      vp._lastErr = err?.message || String(err);
    });
  };

  const onRtcAnswer = (msg) => {
    if (!isServerRoom || !msg || !msg.from || !msg.sdp || !isOffererFor(msg.from)) return;
    const vp = voicePeers.get(msg.from);
    if (!vp) return;
    vp.sigChain = vp.sigChain.then(async () => {
      if (vp.pc.signalingState === 'have-local-offer') {
        await vp.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        await flushIceQueue(vp);
      }
    }).catch((err) => {
      vp._lastErr = err?.message || String(err);
    });
  };

  const onRtcIce = async (msg) => {
    if (!isServerRoom || !msg || !msg.from || !msg.candidate) return;
    const vp = voicePeers.get(msg.from);
    if (!vp) return;
    try {
      if (vp.pc.remoteDescription && vp.pc.remoteDescription.type) {
        await vp.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } else {
        vp.iceQueue.push(msg.candidate);
      }
    } catch {}
  };

  const onRtcMic = (msg) => {
    if (!msg || !msg.sid) return;
    const e = peers.get(msg.sid);
    if (e) e.micOn = !msg.muted;
  };
  ctx.socket.on('mv:rtc-offer', onRtcOffer);
  ctx.socket.on('mv:rtc-answer', onRtcAnswer);
  ctx.socket.on('mv:rtc-ice', onRtcIce);
  ctx.socket.on('mv:rtc-ready', onRtcReady);
  ctx.socket.on('mv:rtc-mic', onRtcMic);
  hudEl.querySelector('#crMicBtn')?.addEventListener('click', toggleMic);
  const mobRevBtn = hudEl.querySelector('#crMobReverseBtn');
  if (mobRevBtn) {
    const startRewind = (e) => {
      if (paused || finished) return;
      e.preventDefault();
      rewindBtnHeld = true;
      mobRevBtn.classList.add('is-active');
    };
    const stopRewind = () => {
      rewindBtnHeld = false;
      mobRevBtn.classList.remove('is-active');
    };
    mobRevBtn.addEventListener('pointerdown', startRewind);
    mobRevBtn.addEventListener('pointerup', stopRewind);
    mobRevBtn.addEventListener('pointercancel', stopRewind);
    mobRevBtn.addEventListener('pointerleave', stopRewind);
  }
  updateMicButtonUi();

  function syncPeersFromZone(z) {
    if (!z) return;
    currentZone = z;
    zonePhase = z.phase || zonePhase;
    const pls = z.players || [];
    isMulti = Boolean(isServerRoom && pls.length >= 2);
    const myIdx = pls.findIndex((x) => x.sid === ctx.socket.id);
    if (myIdx >= 0) mySlot = myIdx;
    updateLobbyHud(z);
    syncVoicePeers(pls);

    const myMe = pls.find((x) => x.sid === ctx.socket.id);
    if (myMe && myMe.name && ctx.profile) ctx.profile.name = myMe.name;

    if (!scene || glbLoading || !glbWorld || !physicsWorldObj) return;
    const activeSids = new Set(pls.map((x) => x.sid));
    for (const [sid, e] of peers.entries()) {
      if (!activeSids.has(sid)) {
        pendingPeerStates.delete(sid);
        if (e.phys && physicsWorldObj) physicsWorldObj.removePeerCollider(e.phys);
        scene.remove(e.mesh);
        peers.delete(sid);
        if (spectating && spectateSid === sid) {
          const rem = getSpectatablePeers();
          if (rem.length) { spectateSid = rem[0].sid; updateSpectatorHud(); }
          else { spectating = false; updateSpectatorHud(); }
        }
      }
    }

    pls.forEach((zp, idx) => {
      if (!zp || zp.sid === ctx.socket.id) return;
      const carId = (zp.car && CAR_SPECS[zp.car]) ? zp.car : (selectedCar === 'bmw' ? 'amg2020' : 'bmw');
      let entry = peers.get(zp.sid);
      if (!entry) {
        const queued = pendingPeerStates.get(zp.sid);
        if (queued) pendingPeerStates.delete(zp.sid);
        const pose = getGridPoseForSlot(idx);
        const surfY = physicsWorldObj ? probeSpawnSurfaceY(physicsWorldObj, pose.x, pose.y, pose.z) : pose.y;
        const initX = queued && Number.isFinite(queued.x) ? queued.x : pose.x;
        const initY = queued && Number.isFinite(queued.y) ? queued.y : (Number.isFinite(surfY) ? surfY : pose.y);
        const initZ = queued && Number.isFinite(queued.z) ? queued.z : pose.z;
        const initQuat = (queued && Number.isFinite(queued.qx) && Number.isFinite(queued.qw))
          ? new THREE.Quaternion(queued.qx, queued.qy, queued.qz, queued.qw)
          : new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pose.yaw);
        const mesh = buildVehicleMesh(carId, null, zp.name || 'Partner');
        mesh.position.set(initX, initY, initZ);
        mesh.quaternion.copy(initQuat);
        scene.add(mesh);
        const phys = physicsWorldObj ? physicsWorldObj.createPeerCollider(carId, initX, initY, initZ, initQuat) : null;
        entry = {
          carId,
          name: zp.name || 'Partner',
          mesh,
          phys,
          tx: initX,
          ty: initY,
          tz: initZ,
          tq: initQuat.clone(),
          yaw: queued && Number.isFinite(queued.yaw) ? queued.yaw : pose.yaw,
          steer: (queued && queued.steer) || 0,
          speed: (queued && queued.speed) || 0,
          lap: (queued && queued.lap) || zp.lap || 1,
          finished: Boolean((queued && queued.finished) || zp.finished)
        };
        peers.set(zp.sid, entry);
      } else {
        entry.name = zp.name || entry.name;
        entry.finished = Boolean(zp.finished);
        entry.lap = zp.lap || entry.lap;
        if (!entry.phys && physicsWorldObj) {
          entry.phys = physicsWorldObj.createPeerCollider(entry.carId, entry.mesh.position.x, entry.mesh.position.y, entry.mesh.position.z, entry.mesh.quaternion);
        }
        if (zp.car && CAR_SPECS[zp.car] && zp.car !== entry.carId) {
          if (entry.phys && physicsWorldObj) physicsWorldObj.removePeerCollider(entry.phys);
          const oldPos = entry.mesh.position.clone(), oldQuat = entry.mesh.quaternion.clone();
          scene.remove(entry.mesh);
          entry.mesh = buildVehicleMesh(zp.car, null, zp.name || 'Partner');
          entry.mesh.position.copy(oldPos);
          entry.mesh.quaternion.copy(oldQuat);
          entry.carId = zp.car;
          entry.phys = physicsWorldObj ? physicsWorldObj.createPeerCollider(zp.car, oldPos.x, oldPos.y, oldPos.z, oldQuat) : null;
          scene.add(entry.mesh);
        }
      }
    });
  }

  hudEl.querySelector('#crMpRoomCopy')?.addEventListener('click', () => {
    const code = (currentZone && currentZone.code) || '';
    if (!code) return;
    const url = `${location.origin}/?mode=3d&game=carracing&room=${encodeURIComponent(code)}`;
    if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
    showRaceToast(`Invite link copied! Room: ${code}`);
  });
  hudEl.querySelector('#crReadyBtn')?.addEventListener('click', () => {
    if (!isServerRoom) return;
    unlockVoiceAudioAll();
    myReady = !myReady;
    ctx.socket.emit('mv:zone-ready', { ready: myReady });
    updateLobbyHud(currentZone);
  });
  hudEl.querySelector('#crSpecPrev')?.addEventListener('click', () => cycleSpectator(-1));
  hudEl.querySelector('#crSpecNext')?.addEventListener('click', () => cycleSpectator(1));
  hudEl.querySelector('#crSpecExit')?.addEventListener('click', () => exitRaceToMenu());

  const onZonePeer = (p) => {
    if (!p || p.sid === ctx.socket.id) return;
    if (glbLoading || !glbWorld || !physicsWorldObj) {
      pendingPeerStates.set(p.sid, p);
      return;
    }
    let entry = peers.get(p.sid);
    if (!entry) {
      const zp = currentZone && currentZone.players ? currentZone.players.find((x) => x.sid === p.sid) : null;
      const carId = (zp && zp.car && CAR_SPECS[zp.car]) ? zp.car : (selectedCar === 'bmw' ? 'amg2020' : 'bmw');
      const mesh = buildVehicleMesh(carId, null, (zp && zp.name) || 'Partner');
      mesh.position.set(p.x || 0, p.y || 0.1, p.z || 0);
      scene.add(mesh);
      const tq = new THREE.Quaternion(p.qx || 0, p.qy || 0, p.qz || 0, Number.isFinite(p.qw) ? p.qw : 1);
      mesh.quaternion.copy(tq);
      const phys = physicsWorldObj ? physicsWorldObj.createPeerCollider(carId, p.x || 0, p.y || 0.1, p.z || 0, tq) : null;
      entry = {
        carId,
        name: (zp && zp.name) || 'Partner',
        mesh,
        phys,
        tx: p.x || 0,
        ty: p.y || 0.1,
        tz: p.z || 0,
        tq,
        yaw: p.yaw || 0,
        steer: p.steer || 0,
        speed: p.speed || 0,
        lap: p.lap || 1,
        finished: Boolean(p.finished)
      };
      peers.set(p.sid, entry);
    } else {
      entry.tx = p.x;
      entry.ty = p.y;
      entry.tz = p.z;
      if (Number.isFinite(p.qx) && Number.isFinite(p.qw)) {
        entry.tq.set(p.qx, p.qy, p.qz, p.qw);
      } else {
        entry.tq.setFromEuler(new THREE.Euler(0, p.yaw || 0, 0));
      }
      entry.yaw = p.yaw || 0;
      entry.steer = p.steer || 0;
      entry.speed = p.speed || 0;
      if (p.lap) entry.lap = p.lap;
      if (typeof p.finished === 'boolean') entry.finished = p.finished;
    }
  };

  const onZoneRaceStart = (z) => {
    if (!z || !isServerRoom) return;
    syncPeersFromZone(z);
    mpCountdownTimers.forEach((t) => clearTimeout(t));
    mpCountdownTimers = [];
    mpCountdownActive = true;
    spectating = false;
    updateSpectatorHud();
    const fadeEl = hudEl.querySelector('#crFadeOverlay');
    const cdEl = hudEl.querySelector('#crCountdown');
    if (cdEl) {
      cdEl.style.fontSize = '';
      cdEl.style.top = '';
      cdEl.classList.remove('hidden');
      cdEl.textContent = 'RACE STARTING!';
    }
    if (glbWorld && glbWorld.def && glbWorld.def.mode === 'random10' && z.meta && z.meta.barcSeed) {
      activeCheckpoints = buildSeededBarcCheckpoints(glbWorld, z.meta.barcSeed);
      cpIndex = 0;
      updateGlbCheckpointVisuals();
    }
    const startAt = (z.meta && z.meta.raceStartAt) ? z.meta.raceStartAt : (Date.now() + 3400);
    const totalMs = (z.meta && Number.isFinite(z.meta.countdownMs))
      ? Math.max(1500, Math.min(5000, Number(z.meta.countdownMs)))
      : Math.max(2200, Math.min(4500, startAt - Date.now()));
    mpCountdownTimers.push(setTimeout(() => { if (cdEl) { cdEl.textContent = '3'; carAudio.playCountdown(false); } }, Math.max(200, totalMs - 2600)));
    mpCountdownTimers.push(setTimeout(() => { if (cdEl) { cdEl.textContent = '2'; carAudio.playCountdown(false); } }, Math.max(400, totalMs - 1700)));
    mpCountdownTimers.push(setTimeout(() => { if (cdEl) { cdEl.textContent = '1'; carAudio.playCountdown(false); } }, Math.max(600, totalMs - 900)));
    mpCountdownTimers.push(setTimeout(() => { if (fadeEl) fadeEl.style.opacity = '1'; }, Math.max(700, totalMs - 550)));
    mpCountdownTimers.push(setTimeout(() => {
      const pose = getGridPoseForSlot(mySlot);
      if (glbWorld && rapierVeh) {
        const surfY = probeSpawnSurfaceY(physicsWorldObj, pose.x, pose.y, pose.z);
        const targetY = Number.isFinite(surfY) ? surfY : pose.y;
        rapierVeh.teleportPose(pose.x, targetY, pose.z, pose.yaw, { gear: transmissionMode === 'manual' ? 0 : 1 });
        prevLinVel.set(0, 0, 0);
        syncVisualToPhysics(1);
        yaw = pose.yaw;
        camYaw = pose.yaw;
        camY = myCar ? myCar.position.y + 3.5 : targetY + 3.5;
        camLookY = myCar ? myCar.position.y + 1.05 : targetY + 1.05;
        lap = 1; cpIndex = 0; driftScore = 0; driftCombo = 1; raceTime = 0; finished = false;
        nitro = 100; boostCd = 0; loopVisited = new Set([0]);
        resetRewindBuffer();
        captureHistorySnapshot();
        updateGlbCheckpointVisuals();
        if (myCar) {
          ctx.socket.emit('mv:state', {
            x: myCar.position.x,
            y: myCar.position.y - rapierVeh.state.restRideHeight,
            z: myCar.position.z,
            qx: myCar.quaternion.x, qy: myCar.quaternion.y, qz: myCar.quaternion.z, qw: myCar.quaternion.w,
            yaw, steer: 0, speed: 0, lap: 1, driftScore: 0, finished: false
          });
        }
      }
      // Also align all peer cars cleanly to their assigned grid slots at start
      if (z.players && glbWorld) {
        z.players.forEach((zp, idx) => {
          const e = peers.get(zp.sid);
          if (!e) return;
          const pPose = getGridPoseForSlot(idx);
          const pSurf = physicsWorldObj ? probeSpawnSurfaceY(physicsWorldObj, pPose.x, pPose.y, pPose.z) : pPose.y;
          const py = Number.isFinite(pSurf) ? pSurf : pPose.y;
          e.tx = pPose.x; e.ty = py; e.tz = pPose.z; e.yaw = pPose.yaw; e.speed = 0; e.steer = 0;
          e.tq = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pPose.yaw);
          e.mesh.position.set(pPose.x, py, pPose.z);
          e.mesh.quaternion.copy(e.tq);
          pendingPeerStates.delete(zp.sid);
          if (e.phys && e.phys.body) {
            try {
              e.phys.body.setTranslation({ x: pPose.x, y: py + e.phys.offsetY, z: pPose.z }, true);
              e.phys.body.setRotation({ x: e.tq.x, y: e.tq.y, z: e.tq.z, w: e.tq.w }, true);
            } catch {}
          }
        });
      }
    }, Math.max(800, totalMs - 120)));
    mpCountdownTimers.push(setTimeout(() => {
      if (fadeEl) fadeEl.style.opacity = '0';
      mpCountdownActive = false;
      gridCountdown = 0;
      zonePhase = 'playing';
      if (cdEl) {
        cdEl.textContent = 'GO!';
        carAudio.playCountdown(true);
        mpCountdownTimers.push(setTimeout(() => { if (cdEl) cdEl.classList.add('hidden'); }, 650));
      }
      carAudio.playStart(selectedCar);
    }, totalMs));
  };

  const onZoneUpdate = (z) => {
    syncPeersFromZone(z);
    if (z.meta && z.meta.laps && z.meta.laps !== totalLaps) {
      totalLaps = z.meta.laps; const el = hudEl.querySelector('#crTotalLaps'); if (el) el.textContent = String(totalLaps);
    }
    if ((z.phase === 'finished' || z.phase === 'over') && !spectating && !finished) {
      finished = true; carAudio.update(0, false); carAudio.playLap(true);
      ctx.onGameFinish({ gameId: 'carracing', won: z.meta.winner === ctx.profile.name, reason: `${z.meta.winner} won the race!` });
    } else if (z.phase === 'finished' && spectating) {
      spectating = false;
      updateSpectatorHud();
      ctx.onGameFinish({ gameId: 'carracing', won: z.meta.winner === ctx.profile.name, reason: `${z.meta.winner} won the race!` });
    }
  };
  ctx.socket.on('mv:peer-state', onZonePeer);
  ctx.socket.on('mv:zone-update', onZoneUpdate);
  ctx.socket.on('mv:zone-start', onZoneUpdate);
  ctx.socket.on('mv:zone-race-start', onZoneRaceStart);

  // Expose lightweight read-only test handle for automated physics acceptance suite
  hudEl.__crPhysicsApi = () => ({
    physicsWorldObj,
    rapierVeh,
    myCar,
    glbWorld,
    setMode: (m) => { drivingMode = m; },
    openInRaceGarage: () => openInRaceGarage(),
    closeInRaceGarage: (cid) => closeInRaceGarage(cid),
    swapCarInRace: (cid) => swapVehiclePreservingRace(cid),
    isInGaragePicker: () => inGaragePicker,
    loadMap: (id) => loadMap(id),
    setCar: (cid) => {
      if (!CAR_SPECS[cid] || !physicsWorldObj || !myCar) return;
      selectedCar = cid;
      const p = myCar.position;
      spawnDriverVehicle({ x: p.x, y: p.y, z: p.z, yaw });
    },
    teleport: (x, y, z, yw = 0, optsPose = {}) => {
      if (rapierVeh) { rapierVeh.teleportPose(x, y, z, yw, optsPose); syncVisualToPhysics(1); }
    },
    setCpIndex: (idx) => {
      if (!glbWorld) return 0;
      const cps = activeCheckpoints.length ? activeCheckpoints : (glbWorld.checkpoints || []);
      if (cps.length) cpIndex = Math.max(0, Math.min(cps.length - 1, idx | 0));
      updateGlbCheckpointVisuals();
      return cpIndex;
    },
    setBarcSeed: (seedVal) => {
      if (glbWorld && glbWorld.def && glbWorld.def.mode === 'random10') {
        activeCheckpoints = buildSeededBarcCheckpoints(glbWorld, seedVal);
        cpIndex = 0; lap = 1; finished = false;
        updateGlbCheckpointVisuals();
      }
      return activeCheckpoints;
    },
    getRaceState: () => ({
      activeMapId,
      lap,
      totalLaps,
      cpIndex,
      finished,
      barcSeed: activeBarcSeed,
      checkpointCount: activeCheckpoints.length,
      currentCp: activeCheckpoints[cpIndex] || null,
      activeCheckpoints: activeCheckpoints.map((c) => ({
        id: c.id, sec: c.sec, s: c.s, x: c.x, y: c.y, z: c.z, yaw: c.yaw, gateW: c.gateW, gateH: c.gateH, isFinish: Boolean(c.isFinish),
        wpCount: Array.isArray(c.approachWp) ? c.approachWp.length : 0
      })),
      gpsAimTarget: activeCheckpoints[cpIndex] && myCar ? getRouteGuidanceTarget(myCar.position, activeCheckpoints[cpIndex]) : null,
      gpsArrowYaw: gpsArrow ? gpsArrow.rotation.y : null
    }),
    rewind: () => rewindHistory(),
    getRewindInfo: () => ({
      count: safeHistory.length,
      spanSec: safeHistory.length >= 2 ? +((safeHistory[safeHistory.length - 1].driveMs - safeHistory[0].driveMs) / 1000).toFixed(2) : 0,
      rewinding: isRewinding,
      cursorMs: +rewindCursorMs.toFixed(0),
      blending: Boolean(rewindBlend),
      driveClockMs: +driveClockMs.toFixed(0)
    }),
    toggleDebug: (f) => { debugEnabled = Boolean(f); if (debugOverlay && rapierVeh) debugOverlay.setEnabled(debugEnabled, rapierVeh.state.spec); },
    toggleNavDebug: (f) => { navDebugEnabled = (f === undefined) ? !navDebugEnabled : Boolean(f); if (navDebugOverlay) navDebugOverlay.setEnabled(navDebugEnabled); return navDebugEnabled; },
    getBotNavState: () => aiBot ? aiBot.getNavDebugState() : null,
    toggleExhaustDebug: (f) => {
      exhaustDebugOn = f === undefined ? !exhaustDebugOn : Boolean(f);
      if (exhaustRig && exhaustRig.debugGroup) exhaustRig.debugGroup.visible = exhaustDebugOn;
      return exhaustDebugOn;
    },
    setPaused: (f) => setPaused(f),
    isPaused: () => paused,
    restartRace: () => restartRace(),
    setRadio: (on) => setRadioState(on),
    toggleMute: () => { toggleMasterMute(); return muted; },
    isMuted: () => muted,
    setTransmission: (m) => applyTransmissionSetting(m),
    setQuality: (q) => { applyGraphicsQuality(q); return currentQuality; },
    getHudState: () => ({
      paused,
      muted,
      radioOn,
      transmission: transmissionMode,
      quality: currentQuality,
      raceTime: +raceTime.toFixed(2),
      lap,
      totalLaps,
      cpIndex,
      nitro: Math.round(nitro),
      speedKmh: rapierVeh ? Math.round(rapierVeh.state.speedKmh) : 0,
      rpm: rapierVeh ? Math.round(rapierVeh.state.rpm) : 0,
      gear: rapierVeh ? rapierVeh.state.gear : 0,
      gearText: hudEl.querySelector('#crGear')?.textContent || '',
      revLimiterActive: Boolean(rapierVeh && rapierVeh.state.revLimiterActive),
      shiftHot: Boolean(hudEl.querySelector('#crShiftPill')?.classList.contains('hot')),
      activeMapId,
      selectedCar,
      myCarHasNameSprite: Boolean(myCar && myCar.children.some((ch) => ch.isSprite))
    }),
    getBotState: () => (!aiBot || !botVeh) ? null : ({
      difficulty: aiBot.race.difficulty,
      lap: aiBot.race.lap,
      cpIndex: aiBot.race.cpIndex,
      finished: aiBot.race.finished,
      loopVisitedSize: aiBot.race.loopVisited.size,
      speedKmh: Math.round(botVeh.state.speedKmh),
      grounded: botVeh.state.groundedCount,
      nitro: Math.round(aiBot.race.nitro),
      recoveries: aiBot.race.recoveries,
      bodyWrapY: botCar?.userData?.bodyWrap ? +botCar.userData.bodyWrap.position.y.toFixed(3) : null,
      pos: { x: +botVeh.state.currPos.x.toFixed(2), y: +botVeh.state.currPos.y.toFixed(2), z: +botVeh.state.currPos.z.toFixed(2) },
      reverseTimer: +aiBot.race.reverseTimer.toFixed(2),
      lastInput: aiBot.race.lastInput
    }),
    getVfxState: () => ({
      nitroFxSmooth: +nitroFxSmooth.toFixed(3),
      exhaustVisible: Boolean(exhaustRig && exhaustRig.holder && exhaustRig.holder.visible),
      exhaustDebugVisible: Boolean(exhaustRig && exhaustRig.debugGroup && exhaustRig.debugGroup.visible),
      exhaustCount: exhaustRig && exhaustRig.outlets ? exhaustRig.outlets.length : 0,
      exhaustBurstTimer: +exhaustBurstTimer.toFixed(3),
      exhaustColorHex: exhaustRig && exhaustRig.mats[0] ? ('#' + exhaustRig.mats[0].mat.color.getHexString()) : null,
      smokeCount: smokePool.length
    }),
    getMultiDebug: () => {
      const peerList = [];
      peers.forEach((e, sid) => {
        let boxMinY = null;
        let surfY = null;
        try {
          e.mesh.updateMatrixWorld(true);
          const b = new THREE.Box3().setFromObject(e.mesh);
          if (!b.isEmpty()) boxMinY = +b.min.y.toFixed(3);
          if (physicsWorldObj) surfY = +probeSpawnSurfaceY(physicsWorldObj, e.mesh.position.x, e.mesh.position.y, e.mesh.position.z).toFixed(3);
        } catch {}
        let physY = null;
        if (e.phys && e.phys.body) {
          try { physY = +e.phys.body.translation().y.toFixed(3); } catch {}
        }
        peerList.push({
          sid: sid.slice(0, 8),
          carId: e.carId,
          name: e.name,
          meshPos: [+e.mesh.position.x.toFixed(3), +e.mesh.position.y.toFixed(3), +e.mesh.position.z.toFixed(3)],
          tPos: [+e.tx.toFixed(3), +e.ty.toFixed(3), +e.tz.toFixed(3)],
          bodyWrapY: e.mesh.userData?.bodyWrap ? +e.mesh.userData.bodyWrap.position.y.toFixed(3) : null,
          boxMinY,
          surfY,
          physY,
          hasPhys: Boolean(e.phys && e.phys.body)
        });
      });
      const voiceList = [];
      voicePeers.forEach((vp, sid) => {
        const senders = vp.pc.getSenders ? vp.pc.getSenders() : [];
        const receivers = vp.pc.getReceivers ? vp.pc.getReceivers() : [];
        voiceList.push({
          sid: sid.slice(0, 8),
          signalingState: vp.pc.signalingState,
          connectionState: vp.pc.connectionState,
          iceConnectionState: vp.pc.iceConnectionState,
          hasLocalDesc: Boolean(vp.pc.localDescription),
          hasRemoteDesc: Boolean(vp.pc.remoteDescription),
          iceQueueLen: vp.iceQueue ? vp.iceQueue.length : 0,
          senderTrackReady: Boolean(vp.sender && vp.sender.track),
          senderCount: senders.length,
          receiverTracks: receivers.filter((r) => r.track).length,
          audioTracks: vp.audio && vp.audio.srcObject ? vp.audio.srcObject.getTracks().length : 0,
          audioPaused: vp.audio ? vp.audio.paused : null,
          audioVol: vp.audio ? +vp.audio.volume.toFixed(2) : null,
          lastErr: vp._lastErr
        });
      });
      return {
        sid: ctx.socket?.id ? ctx.socket.id.slice(0, 8) : null,
        isServerRoom,
        isMulti,
        mySlot,
        zonePhase,
        glbLoading,
        mpCountdownActive,
        paused,
        spectating,
        micOn: Boolean(micStream && !micMuted),
        peers: peerList,
        voice: voiceList
      };
    }
  });

  let rafId = 0, lastT = performance.now(), netTimer = 0, radarTimer = 0, debugTextTimer = 0;
  function tick(now) {
    rafId = requestAnimationFrame(tick);
    const frameTime = Math.max(0, Math.min(0.08, (now - lastT) / 1000));
    lastT = now;
    const meta = ALL_MAPS[activeMapId];
    const isGarage = Boolean(meta && meta.isGarage);

    if (paused && !isServerRoom) {
      renderer.render(scene, camera);
      return;
    }

    if (glbLoading) {
      camera.position.set(myCar ? myCar.position.x - Math.sin(yaw) * 11.4 : 0, myCar ? myCar.position.y + 4.9 : 5, myCar ? myCar.position.z - Math.cos(yaw) * 11.4 : -10);
      camera.lookAt(myCar ? myCar.position.x : 0, myCar ? myCar.position.y + 1.3 : 1, myCar ? myCar.position.z : 0);
      renderer.render(scene, camera);
      return;
    }

    if (isGarage && myCar) {
      const revHeld = keys['KeyW'] || keys['ArrowUp'] || keys['ShiftLeft'] || keys['ShiftRight'];
      if (revHeld && !wasRevHeld) carAudio.playRev();
      wasRevHeld = Boolean(revHeld);
      const stRaw = (keys['KeyA'] || keys['ArrowLeft'] ? 1 : 0) - (keys['KeyD'] || keys['ArrowRight'] ? 1 : 0);
      garageSteerSmoothed += (stRaw - garageSteerSmoothed) * Math.min(1, frameTime * 8);
      rpmSmoothed += ((revHeld ? 0.94 : 0) - rpmSmoothed) * Math.min(1, frameTime * (revHeld ? 5.5 : 3.5));
      carAudio.update(revHeld ? 0.85 : 0.04, false, { garage: true, throttle: revHeld ? 1 : 0, gear: 0, grounded: true });
      updateVehicleWheels(myCar.userData, revHeld ? 18 * frameTime : 0, garageSteerSmoothed);
      if (myCar.userData.tailMat) myCar.userData.tailMat.emissiveIntensity = revHeld ? 2.4 : 0.9;
      garageOrbitYaw += frameTime * 0.28;
      camera.position.set(garagePad.x + Math.sin(garageOrbitYaw) * 6.2, garagePad.y + 1.95, garagePad.z + Math.cos(garageOrbitYaw) * 6.2);
      camera.lookAt(garagePad.x, garagePad.y + 0.88, garagePad.z);
      const rpmArc = hudEl.querySelector('#crRpmArc');
      if (rpmArc) {
        rpmArc.setAttribute('d', arcD(ARC_CX, ARC_CY, ARC_R, TACHO_START, TACHO_START + Math.max(0.005, rpmSmoothed) * TACHO_SWEEP));
        rpmArc.setAttribute('stroke', rpmSmoothed >= 0.80 ? '#ec4899' : '#f8fafc');
      }
      const needleEl = hudEl.querySelector('#crRpmNeedle');
      if (needleEl) {
        const nDeg = TACHO_START + rpmSmoothed * TACHO_SWEEP;
        const [nx1, ny1] = polar(ARC_CX, ARC_CY, ARC_R - 18, nDeg);
        const [nx2, ny2] = polar(ARC_CX, ARC_CY, ARC_R + 4, nDeg);
        needleEl.setAttribute('x1', nx1.toFixed(1)); needleEl.setAttribute('y1', ny1.toFixed(1));
        needleEl.setAttribute('x2', nx2.toFixed(1)); needleEl.setAttribute('y2', ny2.toFixed(1));
      }
      const gearEl = hudEl.querySelector('#crGear');
      if (gearEl) { gearEl.textContent = 'N'; gearEl.classList.remove('rev'); }
      hudEl.querySelector('#crSpeed').textContent = '0';
      renderer.render(scene, camera);
      return;
    }

    const peerLerp = Math.min(1, frameTime * 14);
    peers.forEach((e) => {
      e.mesh.position.x += (e.tx - e.mesh.position.x) * peerLerp;
      e.mesh.position.y += (e.ty - e.mesh.position.y) * peerLerp;
      e.mesh.position.z += (e.tz - e.mesh.position.z) * peerLerp;
      if (e.tq) e.mesh.quaternion.slerp(e.tq, peerLerp);
      else e.mesh.rotation.y = e.yaw;
      updateVehicleWheels(e.mesh.userData, ((e.speed || 0) / 0.35) * frameTime, e.steer || 0);
      if (!e.phys && physicsWorldObj) {
        e.phys = physicsWorldObj.createPeerCollider(e.carId, e.mesh.position.x, e.mesh.position.y, e.mesh.position.z, e.mesh.quaternion);
      }
      if (e.phys && e.phys.body) {
        try {
          e.phys.body.setNextKinematicTranslation({ x: e.mesh.position.x, y: e.mesh.position.y + e.phys.offsetY, z: e.mesh.position.z });
          e.phys.body.setNextKinematicRotation({ x: e.mesh.quaternion.x, y: e.mesh.quaternion.y, z: e.mesh.quaternion.z, w: e.mesh.quaternion.w });
        } catch {}
      }
    });

    if (!finished && rapierVeh && physicsWorldObj && myCar) {
      if (gridCountdown > 0) {
        gridCountdown = Math.max(0, gridCountdown - frameTime);
        const cdEl = hudEl.querySelector('#crCountdown');
        const cInt = Math.ceil(gridCountdown);
        if (cdEl) {
          if (gridCountdown > 0.2) {
            cdEl.classList.remove('hidden');
            cdEl.textContent = cInt > 0 ? String(cInt) : 'GO!';
            if (cInt !== lastCountdownInt && cInt > 0) { lastCountdownInt = cInt; carAudio.playCountdown(false); }
          } else {
            cdEl.textContent = 'GO!';
            if (lastCountdownInt !== 0) { lastCountdownInt = 0; carAudio.playCountdown(true); }
            setTimeout(() => { if (cdEl) cdEl.classList.add('hidden'); }, 650);
          }
        }
      }

      const racingStarted = isServerRoom ? (!mpCountdownActive && zonePhase === 'playing') : (gridCountdown <= 0.2);
      if (racingStarted && !finished) raceTime += frameTime;
      boostCd = Math.max(0, boostCd - frameTime);
      impactCd = Math.max(0, impactCd - frameTime);
      brakeSquealCd = Math.max(0, brakeSquealCd - frameTime);
      neutralHintCd = Math.max(0, neutralHintCd - frameTime);

      const gp = readGamepad();
      const settingsOpenNow = Boolean(setModalEl && !setModalEl.classList.contains('hidden'));
      const localDriveAllowed = racingStarted && !spectating && !finished && !inGaragePicker && !paused && !settingsOpenNow;
      let throttle = localDriveAllowed ? Math.max(0, touchMove.y) : 0;
      let brakeIn = localDriveAllowed ? Math.max(0, -touchMove.y) : 0;
      let rawSteer = localDriveAllowed ? -touchMove.x : 0;
      if (localDriveAllowed) {
        if (keys['KeyW'] || keys['ArrowUp']) throttle = 1;
        if (keys['KeyS'] || keys['ArrowDown']) brakeIn = 1;
        if (keys['KeyA'] || keys['ArrowLeft']) rawSteer = 1;
        if (keys['KeyD'] || keys['ArrowRight']) rawSteer = -1;
        if (gp) {
          if (gp.rt > 0.05) throttle = Math.max(throttle, gp.rt);
          if (gp.lt > 0.05) brakeIn = Math.max(brakeIn, gp.lt);
          if (Math.abs(gp.sx) > 0.08) rawSteer = gp.sx;
        }
      }
      const handbrake = localDriveAllowed && Boolean(keys['Space'] || touchDrift || (gp && gp.hb));
      const nitroHeld = localDriveAllowed && Boolean((keys['ShiftLeft'] || keys['ShiftRight'] || touchNitro || (gp && gp.ni)) && throttle > 0.1 && nitro > 2);
      if (nitroHeld && !wasNitroHeld) carAudio.playBoost();
      else if (!nitroHeld && wasNitroHeld && rapierVeh.state.speedMs > 18) carAudio.playTurboFlutter();
      wasNitroHeld = nitroHeld;
      if (nitroHeld) {
        nitro = Math.max(0, nitro - 25 * frameTime);
        boostCd = Math.max(boostCd, 0.22);
      } else {
        nitro = Math.min(100, nitro + 4.2 * frameTime);
      }
      const nitroActive = Boolean(nitroHeld || boostCd > 0.05);
      nitroFxSmooth += ((nitroActive ? 1 : 0) - nitroFxSmooth) * Math.min(1, frameTime * 7.5);
      const nGaugeEl = hudEl.querySelector('#crNitroGauge');
      if (nGaugeEl) nGaugeEl.classList.toggle('is-firing', nitroActive);

      const rewindHeldNow = Boolean(localDriveAllowed && !finished && (keys['Backspace'] || keys['KeyB'] || rewindBtnHeld));
      if (rewindHeldNow && safeHistory.length > 0) {
        if (!isRewinding) {
          isRewinding = true;
          rewindAnchorMs = safeHistory[safeHistory.length - 1].driveMs;
          rewindCursorMs = rewindAnchorMs;
          carAudio.playPositionLost();
        }
        rewindCursorMs = Math.max(safeHistory[0].driveMs, rewindCursorMs - frameTime * 3000);
        const snap = sampleHistoryAt(rewindCursorMs);
        if (snap) {
          applyRewindSnapshot(snap);
          syncVisualToPhysics(1);
        }
        const backSec = Math.max(0, (rewindAnchorMs - rewindCursorMs) / 1000);
        showRaceToast(`REWINDING -${backSec.toFixed(1)}s`, 300);
      } else if (isRewinding) {
        finishHoldRewind();
      } else if (rewindBlend) {
        rewindBlend.elapsed += frameTime;
        const u = Math.min(1, rewindBlend.elapsed / rewindBlend.duration);
        const ease = u * u * (3 - 2 * u);
        myCar.position.lerpVectors(rewindBlend.fromPos, rapierVeh.state.currPos, ease);
        myCar.quaternion.slerpQuaternions(rewindBlend.fromQuat, rapierVeh.state.currQuat, ease);
        const eul = new THREE.Euler().setFromQuaternion(myCar.quaternion, 'YXZ');
        yaw = eul.y;
        let dcY = rewindBlend.toCamYaw - rewindBlend.fromCamYaw;
        while (dcY > Math.PI) dcY -= Math.PI * 2;
        while (dcY < -Math.PI) dcY += Math.PI * 2;
        camYaw = rewindBlend.fromCamYaw + dcY * ease;
        camY = rewindBlend.fromCamY + (rewindBlend.toCamY - rewindBlend.fromCamY) * ease;
        if (u >= 1) rewindBlend = null;
      } else {
        // Fixed-timestep Rapier physics loop independent of render FPS (max 4 substeps to avoid spiral)
        physicsAccumulator = Math.min(physicsAccumulator + frameTime, FIXED_DT * 4);
        let substeps = 0;
        const diagLogger = debugEnabled ? ((ev) => {
          if (Math.random() < 0.08) console.debug('[PHYS_WHEEL]', ev);
        }) : null;

        while (physicsAccumulator >= FIXED_DT && substeps < 4) {
          const shiftReq = manualShiftQueue;
          manualShiftQueue = 0;

          if (aiBot && botVeh) {
            aiBot.stepAiControl(FIXED_DT, myCar.position, {
              deferWorldStep: true,
              holdOnGrid: !racingStarted
            });
          }

          rapierVeh.step(FIXED_DT, {
            throttle,
            brake: brakeIn,
            steer: rawSteer,
            handbrake,
            nitro: nitroHeld,
            drivingMode,
            transmission: transmissionMode,
            manualShift: shiftReq
          }, diagLogger);

          if (aiBot && botVeh) {
            botVeh.syncPostStep();
            const botProg = aiBot.updateProgress();
            if (botProg.finishedNow && !finished) {
              finished = true;
              carAudio.update(0, false);
              carAudio.playLap(false);
              ctx.onGameFinish({
                gameId: 'carracing',
                won: false,
                reason: `${aiBotCfg?.name || 'Skyline R34 (AI)'} finished ${glbWorld?.def?.name || 'the race'} first (${raceTime.toFixed(1)}s)! You finished 2nd.`
              });
            }
          }

          // Collision & hard landing sound from physical delta velocity
          const lv = rapierVeh.state.chassis.linvel();
          const dvx = lv.x - prevLinVel.x, dvy = lv.y - prevLinVel.y, dvz = lv.z - prevLinVel.z;
          const dvH = Math.hypot(dvx, dvz);
          if (dvH > 4.2 && impactCd <= 0) {
            impactCd = 0.38;
            carAudio.playCollision(Math.min(1, dvH / 16), dvH > 9 ? 'heavy' : 'bumper');
            if (dvH > 6.5) showRaceToast('Track Barrier');
          }
          const groundedNow = rapierVeh.state.groundedCount > 0;
          if (groundedNow && !wasGroundedPhys && prevLinVel.y < -4.2 && impactCd <= 0) {
            impactCd = 0.30;
            carAudio.playCollision(Math.min(1, Math.abs(prevLinVel.y) / 14), 'landing');
          }
          wasGroundedPhys = groundedNow;
          prevLinVel.set(lv.x, lv.y, lv.z);
          physicsAccumulator -= FIXED_DT;
          substeps++;
        }

        // Render interpolated vehicle transform (no manual Y snapping!)
        const alpha = physicsAccumulator / FIXED_DT;
        syncVisualToPhysics(alpha);
        if (aiBot && botVeh && botCar) {
          const bst = botVeh.state;
          const bSurf = SURFACE_DEFS[bst.surfaceType] || SURFACE_DEFS.dry_asphalt;
          const wVis = aiBot.syncVisual(alpha, frameTime, spawnSmoke, bSurf);
          if (wVis) updateVehicleWheels(botCar.userData, wVis.wDelta, wVis.steerNorm);
        }
      }

      if (!isMulti && !isGarage && !inGaragePicker && racingStarted && !finished && !paused && !isRewinding && myCar && rapierVeh) {
        ghostSampleTimer += frameTime;
        if (ghostFrames.length === 0 || ghostSampleTimer >= 0.15) {
          ghostSampleTimer = 0;
          const p = rapierVeh.state.currPos;
          const q = rapierVeh.state.currQuat;
          ghostFrames.push([raceTime, p.x, p.y, p.z, q.x, q.y, q.z, q.w]);
        }
      }
      if (ghostCar && ghostCfg && ghostCfg.frames && ghostCfg.frames.length >= 2) {
        const gSample = sampleGhostPose(ghostCfg.frames, racingStarted ? raceTime : 0, _gPos, _gQuat, _gQuatA, _gQuatB);
        ghostCar.position.copy(_gPos);
        ghostCar.quaternion.copy(_gQuat);
        if (racingStarted && !paused && gSample.speedApprox > 0.2) {
          ghostWheelSpin = (gSample.speedApprox / 0.35) * frameTime;
          updateVehicleWheels(ghostCar.userData, ghostWheelSpin, 0);
        }
      }

      const st = rapierVeh.state;
      const surfDef = SURFACE_DEFS[st.surfaceType] || SURFACE_DEFS.dry_asphalt;
      const grounded = st.groundedCount > 0;

      // Qualifying exhaust flame burst: ONLY on a gear change when pre-shift RPM is inside the red zone
      const redlineRpmNow = (st.spec.drivetrain && st.spec.drivetrain.redlineRpm) || 8000;
      if (racingStarted && !isGarage && !inGaragePicker && !isRewinding) {
        if (st.gear !== prevRaceGear && prevRaceGear > 0 && st.gear > 0 && prevRaceRpm >= redlineRpmNow * 0.78) {
          exhaustBurstTimer = 0.45;
        }
        prevRaceGear = st.gear;
        prevRaceRpm = st.rpm;
      }
      if (exhaustBurstTimer > 0) {
        exhaustBurstTimer = Math.max(0, exhaustBurstTimer - frameTime);
      }
      if (exhaustRig && exhaustRig.holder) {
        const showFlame = Boolean(exhaustRig.hasTips && exhaustBurstTimer > 0 && !paused);
        exhaustRig.holder.visible = showFlame;
        if (showFlame) {
          if (exhaustRig.mixers.length) {
            exhaustRig.mixers.forEach((mx) => mx.update(frameTime));
          }
          exhaustRig.mats.forEach((m) => {
            m.mat.color.setHex(m.origColor || 0xfbbf24);
            if (m.mat.emissive) {
              m.mat.emissive.setHex(0xff9900);
              m.mat.emissiveIntensity = 2.6;
            }
          });
        }
      }

      // Update GLB wheels directly from Rapier suspension & steering
      const wRotNow = st.veh.wheelRotation(0) ?? 0;
      const wDelta = wRotNow - prevWheelRot;
      prevWheelRot = wRotNow;
      const wSteerNow = st.veh.wheelSteering(0) ?? 0;
      updateVehicleWheels(myCar.userData, Math.abs(wDelta) > 0.0001 ? wDelta : st.speedMs * frameTime / st.spec.glb.radiusF, wSteerNow / 0.34);
      if (myCar.userData.tailMat) {
        myCar.userData.tailMat.emissiveIntensity = (brakeIn > 0.1 || handbrake) ? 2.5 : 0.4;
      }

      // Drift scoring from real sideslip angle, speed, smoothness, and duration (penalizes spin > 62 deg)
      if (st.isDrifting && Math.abs(st.slipAngleDeg) <= 68) {
        const angleSweet = Math.sin(Math.min(1, Math.abs(st.slipAngleDeg) / 42) * Math.PI * 0.5);
        driftScore += Math.round(Math.abs(st.speedMs) * frameTime * 2.8 * (0.5 + angleSweet) * driftCombo);
        driftCombo = Math.min(5, driftCombo + frameTime * 0.5);
        const rearWheels = [st.wheelDebug[2], st.wheelDebug[3]].filter((w) => w && w.inContact);
        if (rearWheels.length) {
          rearWheels.forEach((w) => spawnSmoke(w.contactPoint.x, w.contactPoint.y, w.contactPoint.z, surfDef.particle || 'smoke'));
        } else {
          const cpR = st.wheelDebug[2]?.contactPoint || myCar.position;
          spawnSmoke(cpR.x, cpR.y, cpR.z, surfDef.particle || 'smoke');
        }
      } else {
        if (surfDef.particle && st.surfaceType !== 'cold_asphalt' && Math.abs(st.speedMs) > 10 && grounded && Math.random() < 0.65) {
          const rearWheels = [st.wheelDebug[2], st.wheelDebug[3]].filter((w) => w && w.inContact);
          if (rearWheels.length) {
            rearWheels.forEach((w) => spawnSmoke(w.contactPoint.x, w.contactPoint.y, w.contactPoint.z, surfDef.particle));
          } else {
            const cpR = st.wheelDebug[2]?.contactPoint || myCar.position;
            spawnSmoke(cpR.x, cpR.y, cpR.z, surfDef.particle);
          }
        }
        driftCombo = Math.max(1, driftCombo - frameTime * 0.8);
      }

      const spdRatio = Math.max(0, Math.min(1.35, Math.abs(st.speedMs) / (st.spec.topSpeedKmh / 3.6)));
      if (grounded && st.speedMs > 18 && brakeIn > 0.5 && brakeSquealCd <= 0) {
        brakeSquealCd = 0.95;
        carAudio.playBrakeSqueal();
      }
      if (transmissionMode === 'manual' && st.gear === 0 && throttle > 0.45 && st.speedKmh < 2 && neutralHintCd <= 0) {
        neutralHintCd = 5.5;
        showRaceToast('IN NEUTRAL (N) — Press E for 1st Gear!', 1800);
      }

      carAudio.update(spdRatio, st.isDrifting, {
        gear: st.gear,
        rpmRatio: st.rpm / Math.max(1000, st.spec.drivetrain.redlineRpm),
        throttle: (transmissionMode !== 'manual' && brakeIn > 0.1) ? -brakeIn : throttle,
        nitro: nitroHeld,
        grounded,
        surface: surfDef.soundSurface,
        revLimiter: Boolean(st.revLimiterActive),
        transmission: transmissionMode,
        garage: false
      });

      // Continuous 20-second rolling physics history buffer (~15 Hz) & out-of-bounds recovery
      if (racingStarted && !finished && glbWorld && !rewindBlend && !isRewinding) {
        driveClockMs += frameTime * 1000;
        safeSampleTimer += frameTime;
        const minSafe = glbWorld.minSafeY ?? (glbWorld.spawn.y - 45);
        if (safeSampleTimer >= 0.0667 && myCar.position.y > minSafe + 2) {
          safeSampleTimer = 0;
          captureHistorySnapshot(now);
        }
        if (myCar.position.y < minSafe) {
          rewindHistory(5, 'Out of Bounds — Rewound Back!');
        }
      }

      if (skyLights && skyLights.sun) {
        skyLights.sun.position.set(myCar.position.x + 55, myCar.position.y + 90, myCar.position.z + 45);
        if (skyLights.sun.target) { skyLights.sun.target.position.copy(myCar.position); skyLights.sun.target.updateMatrixWorld(); }
      }

      if (glbWorld) {
        const finishWithPlayerWin = (baseReason) => {
          let extra = '';
          if (!isMulti && !isGarage && ghostFrames.length >= 2) {
            // Append final exact finish pose
            const p = rapierVeh.state.currPos;
            const q = rapierVeh.state.currQuat;
            ghostFrames.push([raceTime, p.x, p.y, p.z, q.x, q.y, q.z, q.w]);
            const gRes = saveGhostRunIfBest(activeMapId, {
              timeS: raceTime,
              carId: selectedCar,
              laps: isRandom10 ? 1 : totalLaps,
              mode: aiBotCfg ? `bot_${aiBotCfg.difficulty || 'normal'}` : (ghostCfg ? 'ghost' : 'alone'),
              frames: ghostFrames
            });
            if (gRes.isNewBest) {
              extra += gRes.prevBestS ? ` New Best Time! (was ${gRes.prevBestS.toFixed(1)}s)` : ' Ghost Recorded!';
            }
          }
          if (aiBotCfg && aiBotCfg.difficulty === 'tryhard') {
            const prog = recordTryHardWin(activeMapId);
            extra += prog.unlockedNow
              ? ' Koenigsegg Jesko Carbon UNLOCKED in Garage!'
              : (!prog.allUnlocked ? ` (Try Hard wins: ${prog.count}/${prog.total} — beat all 6 maps to unlock Jesko!)` : '');
          }
          if (isServerRoom) {
            if (myCar && rapierVeh) {
              ctx.socket.emit('mv:state', {
                x: myCar.position.x,
                y: myCar.position.y - rapierVeh.state.restRideHeight,
                z: myCar.position.z,
                qx: myCar.quaternion.x, qy: myCar.quaternion.y, qz: myCar.quaternion.z, qw: myCar.quaternion.w,
                yaw, steer: 0, speed: rapierVeh.state.speedMs || 0, lap, driftScore, finished: true
              });
            }
            ctx.socket.emit('mv:zone-event', { type: 'finish', time: raceTime, driftScore });
            if (isMulti && peers.size > 0 && enterSpectatorMode()) return;
          }
          ctx.onGameFinish({ gameId: 'carracing', won: true, reason: baseReason + extra });
        };
        const cps = activeCheckpoints.length ? activeCheckpoints : (glbWorld.checkpoints || []);
        const isRandom10 = glbWorld.def && glbWorld.def.mode === 'random10';
        if (glbWorld.def && glbWorld.def.hasCheckpoints && cps.length) {
          const cur = cps[cpIndex] || cps[0];
          const cpDist = Math.hypot(cur.x - myCar.position.x, cur.z - myCar.position.z);
          const aim = getRouteGuidanceTarget(myCar.position, cur) || cur;
          gpsArrow.visible = true;
          gpsArrow.position.set(myCar.position.x, myCar.position.y + 2.05, myCar.position.z);
          gpsArrow.rotation.y = Math.atan2(aim.x - myCar.position.x, aim.z - myCar.position.z);
          let cpHit = cpDist < 24;
          if (typeof cur.yaw === 'number' && typeof cur.gateW === 'number') {
            const dx = myCar.position.x - cur.x;
            const dy = myCar.position.y - cur.y;
            const dz = myCar.position.z - cur.z;
            const gateH = cur.gateH || 8;
            const inHeight = dy >= -2.5 && dy <= gateH + 0.5;
            const sinY = Math.sin(cur.yaw), cosY = Math.cos(cur.yaw);
            const alongF = dx * sinY + dz * cosY;
            const alongU = dx * cosY - dz * sinY;
            const halfW = cur.gateW * 0.5;
            cpHit = inHeight && ((Math.abs(alongU) <= halfW + 1.5 && Math.abs(alongF) <= 10.5) || cpDist <= Math.max(11.5, halfW + 1.0));
          }
          if (cpHit) {
            carAudio.playCheckpoint();
            cpIndex++;
            if (isRandom10) {
              if (cpIndex >= cps.length) {
                finished = true; carAudio.update(0, false); carAudio.playLap(true);
                finishWithPlayerWin(`Collected all ${cps.length} checkpoints in ${glbWorld.def.name} (${raceTime.toFixed(1)}s)!`);
              } else {
                showRaceToast(`Checkpoint ${cpIndex}/${cps.length} Collected!`);
              }
            } else if (cpIndex >= cps.length) {
              cpIndex = 0;
              lap++;
              const isFinalLap = lap > totalLaps;
              carAudio.playLap(isFinalLap);
              if (isMulti) ctx.socket.emit('mv:zone-event', { type: 'lap', lap });
              if (isFinalLap) {
                finished = true; carAudio.update(0, false);
                finishWithPlayerWin(`Finished ${glbWorld.def.name} (${totalLaps} laps) in ${raceTime.toFixed(1)}s! Drift: ${driftScore}`);
              } else {
                showRaceToast(`Lap ${lap}/${totalLaps}!`);
              }
            } else {
              showRaceToast(`Checkpoint ${cpIndex}/${cps.length - 1}`);
            }
            updateGlbCheckpointVisuals();
          }
          hudEl.querySelector('#crLap').textContent = isRandom10 ? '1/1' : String(Math.min(lap, totalLaps));
          hudEl.querySelector('#crCp').textContent = `CP ${Math.min(cpIndex + 1, cps.length)}/${cps.length}`;
          const dStr = fmtDist(cpDist);
          hudEl.querySelector('#crDist').textContent = dStr;
          const md = hudEl.querySelector('#crMiniDist');
          if (md) md.textContent = dStr;
        } else {
          const rPts = glbWorld.routePoints || [];
          const sp = glbWorld.spawn;
          const finishDist = Math.hypot(sp.x - myCar.position.x, sp.z - myCar.position.z);
          if (rPts.length > 3) {
            let nearI = 0, bestD2 = Infinity;
            for (let i = 0; i < rPts.length; i++) {
              const dx = myCar.position.x - rPts[i].x, dz = myCar.position.z - rPts[i].z;
              const d2 = dx * dx + dz * dz;
              if (d2 < bestD2) { bestD2 = d2; nearI = i; }
            }
            const quarter = Math.min(3, Math.floor((nearI / rPts.length) * 4));
            loopVisited.add(quarter);
            gpsArrow.visible = false;
            if (loopVisited.size >= 3 && finishDist < 36) {
              loopVisited.clear(); loopVisited.add(0);
              lap++;
              const isFinalLap = lap > totalLaps;
              carAudio.playLap(isFinalLap);
              if (isMulti) ctx.socket.emit('mv:zone-event', { type: 'lap', lap });
              if (isFinalLap) {
                finished = true; carAudio.update(0, false);
                finishWithPlayerWin(`Finished ${glbWorld.def.name} (${totalLaps} laps) in ${raceTime.toFixed(1)}s! Drift: ${driftScore}`);
              }
              updateGlbCheckpointVisuals();
            }
          }
          const pct = Math.min(100, Math.round((loopVisited.size / 4) * 100));
          hudEl.querySelector('#crLap').textContent = String(Math.min(lap, totalLaps));
          hudEl.querySelector('#crCp').textContent = loopVisited.size >= 3 ? 'FINISH' : `LOOP ${pct}%`;
          const dStr = fmtDist(finishDist);
          hudEl.querySelector('#crDist').textContent = dStr;
          const md = hudEl.querySelector('#crMiniDist');
          if (md) md.textContent = dStr;
        }

        if (aiBot && botVeh) {
          let pScore = 0;
          if (glbWorld.def && glbWorld.def.hasCheckpoints && cps.length) {
            const cur = cps[cpIndex] || cps[0];
            const cpDistNow = cur ? Math.hypot(cur.x - myCar.position.x, cur.z - myCar.position.z) : 0;
            pScore = lap * 1000000 + cpIndex * 10000 - cpDistNow;
            botProgressTxt = isRandom10
              ? `AI: CP ${Math.min(aiBot.race.cpIndex + 1, cps.length)}/${cps.length}`
              : `AI: L${Math.min(aiBot.race.lap, totalLaps)} · CP ${Math.min(aiBot.race.cpIndex + 1, cps.length)}`;
          } else {
            const rPts = glbWorld.routePoints || [];
            let nearP = 0, bestD2 = Infinity;
            for (let i = 0; i < rPts.length; i++) {
              const dx = myCar.position.x - rPts[i].x, dz = myCar.position.z - rPts[i].z;
              const d2 = dx * dx + dz * dz;
              if (d2 < bestD2) { bestD2 = d2; nearP = i; }
            }
            pScore = lap * 1000000 + loopVisited.size * 10000 + (nearP / Math.max(1, rPts.length)) * 2500;
            const bPct = Math.min(100, Math.round((aiBot.race.loopVisited.size / 4) * 100));
            botProgressTxt = `AI: L${Math.min(aiBot.race.lap, totalLaps)} (${bPct}%)`;
          }
          const bScore = aiBot.getProgressScore();
          const pPos = (pScore >= bScore) ? 1 : 2;
          const posEl = hudEl.querySelector('#crPos');
          const bProgEl = hudEl.querySelector('#crBotProgress');
          if (posEl) {
            posEl.textContent = `POS ${pPos}/2`;
            posEl.style.color = pPos === 1 ? '#facc15' : '#f97316';
          }
          if (bProgEl) bProgEl.textContent = botProgressTxt;
        } else if (ghostCar && ghostCfg) {
          const posEl = hudEl.querySelector('#crPos');
          const bProgEl = hudEl.querySelector('#crBotProgress');
          const ahead = raceTime <= ghostCfg.bestTimeS;
          if (posEl) {
            posEl.textContent = 'VS GHOST';
            posEl.style.color = '#38bdf8';
          }
          if (bProgEl) {
            bProgEl.textContent = `Target: ${ghostCfg.bestTimeS.toFixed(1)}s (${ahead ? 'ON PACE' : 'BEHIND'})`;
          }
        }
      }

      // Unified Transparent Forza / Paburrito Telemetry HUD Update
      const kmh = Math.round(st.speedKmh);
      hudEl.querySelector('#crTime').textContent = raceTime.toFixed(1);
      hudEl.querySelector('#crSpeed').textContent = String(kmh);
      const rpmValEl = hudEl.querySelector('#crRpmVal');
      if (rpmValEl) {
        rpmValEl.textContent = String(Math.round(st.rpm));
        rpmValEl.classList.toggle('red', st.rpm >= st.spec.drivetrain.redlineRpm * 0.80);
      }
      const rpmFrac = Math.max(0, Math.min(1, st.rpm / st.spec.drivetrain.redlineRpm));
      rpmSmoothed += (rpmFrac - rpmSmoothed) * Math.min(1, frameTime * 14);
      const rpmArc = hudEl.querySelector('#crRpmArc');
      if (rpmArc) {
        const endDeg = TACHO_START + Math.max(0.005, rpmSmoothed) * TACHO_SWEEP;
        rpmArc.setAttribute('d', arcD(ARC_CX, ARC_CY, ARC_R, TACHO_START, endDeg));
        rpmArc.setAttribute('stroke', rpmSmoothed >= 0.80 ? '#ec4899' : '#f8fafc');
      }
      const rpmNeedle = hudEl.querySelector('#crRpmNeedle');
      if (rpmNeedle) {
        const nDeg = TACHO_START + rpmSmoothed * TACHO_SWEEP;
        const [nx1, ny1] = polar(ARC_CX, ARC_CY, ARC_R - 18, nDeg);
        const [nx2, ny2] = polar(ARC_CX, ARC_CY, ARC_R + 4, nDeg);
        rpmNeedle.setAttribute('x1', nx1.toFixed(1));
        rpmNeedle.setAttribute('y1', ny1.toFixed(1));
        rpmNeedle.setAttribute('x2', nx2.toFixed(1));
        rpmNeedle.setAttribute('y2', ny2.toFixed(1));
        rpmNeedle.setAttribute('stroke', rpmSmoothed >= 0.80 ? '#f43f5e' : '#f8fafc');
      }
      const gearEl = hudEl.querySelector('#crGear');
      const isManualMode = transmissionMode === 'manual';
      if (gearEl) {
        const gearLabel = st.gear === -1
          ? 'R'
          : st.gear === 0
            ? 'N'
            : (!isManualMode && kmh < 2 && throttle < 0.05 ? 'N' : String(st.gear));
        gearEl.textContent = gearLabel;
        gearEl.classList.toggle('rev', st.gear === -1);
      }
      const shiftHot = rpmFrac >= 0.88 && (st.gear === 0 || (st.gear > 0 && st.gear < st.spec.drivetrain.gearCount));
      hudEl.querySelector('#crShiftPill')?.classList.toggle('hot', shiftHot);
      const nitroBar = hudEl.querySelector('#crNitroBar');
      if (nitroBar) nitroBar.style.width = `${Math.max(0, Math.min(100, nitro))}%`;
      const nitroEl = hudEl.querySelector('#crNitro');
      if (nitroEl) nitroEl.textContent = String(Math.round(nitro));
      hudEl.querySelector('#crDrift').textContent = String(driftScore);

      // AI Navigation Debug Overlay
      if (navDebugEnabled && navDebugOverlay) {
        navDebugOverlay.update(aiBot ? aiBot.getNavDebugState() : null);
      }

      // Debug Overlay & HUD telemetry panel
      if (debugEnabled && debugOverlay) {
        debugOverlay.update(rapierVeh);
        debugTextTimer += frameTime;
        if (debugTextTimer > 0.08) {
          debugTextTimer = 0;
          const dp = hudEl.querySelector('#crDebugPanel');
          if (dp) {
            const p = myCar.position;
            const lv = st.chassis.linvel();
            const wTxt = st.wheelDebug.map((w) =>
              `W${w.index} ${w.inContact ? 'HIT' : 'AIR'} c#${w.colliderHandle ?? '-'} ${w.surfaceId.slice(0, 22)} len:${w.suspLength.toFixed(2)} fz:${Math.round(w.suspForce)}`
            ).join('\n');
            dp.textContent = `RAPIER 3D DEBUG (dt=${FIXED_DT.toFixed(4)}s) | Mode: ${drivingMode}\nCar: ${st.spec.shortName} | ${Math.round(st.rpm)} RPM G${st.gear} | Slip:${st.slipAngleDeg.toFixed(1)}°\nBodyPos: (${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) | Vel:(${lv.x.toFixed(1)},${lv.y.toFixed(1)},${lv.z.toFixed(1)})\nSurface: ${st.surfaceType} | Grounded: ${st.groundedCount}/4\n${wTxt}`;
          }
        }
      }

      netTimer += frameTime;
      const isIdle = Math.abs(st.speedMs) < 0.05 && Math.abs(st.steerCurrent) < 0.01 && !finished;
      const netInterval = isIdle ? 1.0 : 0.066;
      if (isServerRoom && netTimer >= netInterval) {
        netTimer = 0;
        ctx.socket.emit('mv:state', {
          x: myCar.position.x,
          y: myCar.position.y - st.restRideHeight,
          z: myCar.position.z,
          qx: myCar.quaternion.x,
          qy: myCar.quaternion.y,
          qz: myCar.quaternion.z,
          qw: myCar.quaternion.w,
          yaw,
          steer: st.steerCurrent,
          speed: st.speedMs,
          lap,
          driftScore,
          finished
        });
      }
    }

    if (ambientDust && myCar) {
      const { arr, vels, count, halfSpan, heightSpan, geo } = ambientDust;
      const cx = myCar.position.x, cy = myCar.position.y, cz = myCar.position.z;
      for (let i = 0; i < count; i++) {
        const ix = i * 3;
        arr[ix] += vels[ix] * frameTime;
        arr[ix + 1] += vels[ix + 1] * frameTime;
        arr[ix + 2] += vels[ix + 2] * frameTime;
        if (arr[ix] - cx > halfSpan) arr[ix] -= halfSpan * 2;
        else if (arr[ix] - cx < -halfSpan) arr[ix] += halfSpan * 2;
        if (arr[ix + 2] - cz > halfSpan) arr[ix + 2] -= halfSpan * 2;
        else if (arr[ix + 2] - cz < -halfSpan) arr[ix + 2] += halfSpan * 2;
        if (arr[ix + 1] < cy - 1.5) arr[ix + 1] += heightSpan;
        else if (arr[ix + 1] > cy + heightSpan) arr[ix + 1] -= heightSpan;
      }
      geo.attributes.position.needsUpdate = true;
    }

    for (let i = smokePool.length - 1; i >= 0; i--) {
      const s = smokePool[i];
      const ud = s.userData;
      ud.life -= frameTime;
      const age = 1 - Math.max(0, ud.life) / (ud.maxLife || 0.76);
      const sc = (ud.initScale || 0.75) + age * (ud.growRate || 2.3);
      s.scale.set(sc * 1.18, sc * 0.86, 1);
      s.position.x += (ud.vx || 0) * frameTime;
      s.position.y += (ud.vy || 0.55) * frameTime;
      s.position.z += (ud.vz || 0) * frameTime;
      s.material.rotation += (ud.rotSpeed || 0.5) * frameTime;
      // Smooth fade-in then slow volumetric fade-out
      const fadeIn = Math.min(1, age / 0.14);
      const fadeOut = Math.pow(Math.max(0, 1 - age), 1.45);
      s.material.opacity = (ud.baseOp || 0.48) * fadeIn * fadeOut;
      if (ud.life <= 0) {
        scene.remove(s);
        smokePool.splice(i, 1);
        smokeFreePool.push(s);
      }
    }
    radarTimer += frameTime; if (radarTimer > 0.07) { radarTimer = 0; drawRadar(); }

    // Chase Camera tracking chassis pose smoothly (or spectated peer when in Spectator Mode)
    const specEntry = spectating ? peers.get(spectateSid) : null;
    const camTargetObj = specEntry ? specEntry.mesh : myCar;
    const camTargetYaw = specEntry ? (specEntry.yaw || 0) : yaw;
    if (camTargetObj) {
      let dYaw = camTargetYaw - camYaw;
      while (dYaw > Math.PI) dYaw -= Math.PI * 2;
      while (dYaw < -Math.PI) dYaw += Math.PI * 2;
      camYaw += dYaw * Math.min(1, frameTime * 8.0);
      const speedNow = specEntry ? Math.abs(specEntry.speed || 0) : (rapierVeh ? Math.abs(rapierVeh.state.speedMs) : 0);
      const spdNormCam = Math.min(1, speedNow / 85);
      const camDist = 8.9 + spdNormCam * 1.4;
      const bodyCenterY = (!specEntry && rapierVeh) ? camTargetObj.position.y - rapierVeh.state.restRideHeight : camTargetObj.position.y;
      const targetCamY = bodyCenterY + 3.25 + spdNormCam * 0.45;
      camY += (targetCamY - camY) * Math.min(1, frameTime * 7.5);
      camLookY += ((bodyCenterY + 1.08) - camLookY) * Math.min(1, frameTime * 8.5);
      if (rearViewCam && !spectating) {
        // Front-of-car camera at the exact same distance & height as the rear chase cam, looking back
        camera.position.set(camTargetObj.position.x + Math.sin(camYaw) * camDist, camY, camTargetObj.position.z + Math.cos(camYaw) * camDist);
        camera.lookAt(camTargetObj.position.x - Math.sin(camTargetYaw) * 8.5, camLookY, camTargetObj.position.z - Math.cos(camTargetYaw) * 8.5);
      } else {
        camera.position.set(camTargetObj.position.x - Math.sin(camYaw) * camDist, camY, camTargetObj.position.z - Math.cos(camYaw) * camDist);
        camera.lookAt(camTargetObj.position.x + Math.sin(camTargetYaw) * 8.5, camLookY, camTargetObj.position.z + Math.cos(camTargetYaw) * 8.5);
      }

      const curSpec = CAR_SPECS[selectedCar] || CAR_SPECS.bmw;
      const spdRatio = Math.max(0, Math.min(1.35, speedNow / (curSpec.topSpeedKmh / 3.6)));
      const targetFov = 68 + Math.max(0, spdRatio - 0.35) * 14;
      if (Math.abs(camera.fov - targetFov) > 0.15) {
        camera.fov += (targetFov - camera.fov) * 0.15;
        camera.updateProjectionMatrix();
      }
      const fxCvs = hudEl.querySelector('#crSpeedFx');
      if (fxCvs) {
        if (fxCvs.width !== container.clientWidth || fxCvs.height !== container.clientHeight) {
          fxCvs.width = container.clientWidth || window.innerWidth;
          fxCvs.height = container.clientHeight || window.innerHeight;
        }
        const fc = fxCvs.getContext('2d');
        const W = fxCvs.width, H = fxCvs.height;
        fc.clearRect(0, 0, W, H);
        const intensity = Math.min(1.0, Math.max(0, (spdRatio - 0.56) / 0.72) + nitroFxSmooth * 0.42);
        if (intensity > 0.02 && !finished) {
          const cx = W * 0.5, cy = H * 0.5;
          const maxR = Math.hypot(cx, cy);
          const minR = maxR * (0.72 - Math.min(0.16, intensity * 0.14));
          const lines = Math.round(16 + intensity * 24);
          const isNitroFx = nitroFxSmooth > 0.15;
          fc.save();
          if (isNitroFx) {
            fc.lineCap = 'round';
            fc.shadowColor = `rgba(34, 211, 238, ${(0.75 * nitroFxSmooth).toFixed(2)})`;
            fc.shadowBlur = Math.round(10 + nitroFxSmooth * 10);
          }
          for (let i = 0; i < lines; i++) {
            const ang = ((i / lines) * Math.PI * 2) + Math.sin(now * 0.015 + i * 1.7) * 0.04;
            const jitter = ((now * 0.008 + i * 0.37) % 1);
            const r1 = minR + jitter * (maxR - minR) * 0.32;
            const x1 = cx + Math.cos(ang) * r1;
            const y1 = cy + Math.sin(ang) * r1;
            const x2 = cx + Math.cos(ang) * maxR;
            const y2 = cy + Math.sin(ang) * maxR;
            fc.strokeStyle = isNitroFx
              ? `rgba(34, 211, 238, ${((0.26 + intensity * 0.38) * Math.max(0.5, nitroFxSmooth)).toFixed(2)})`
              : `rgba(248, 250, 252, ${(0.12 + intensity * 0.24).toFixed(2)})`;
            fc.lineWidth = isNitroFx ? (2.0 + intensity * 2.0) : (1.4 + intensity * 1.8);
            fc.beginPath();
            fc.moveTo(x1, y1);
            fc.lineTo(x2, y2);
            fc.stroke();
            if (isNitroFx) {
              fc.strokeStyle = `rgba(224, 242, 254, ${((0.22 + intensity * 0.32) * nitroFxSmooth).toFixed(2)})`;
              fc.lineWidth = 0.9 + intensity * 0.6;
              fc.beginPath();
              fc.moveTo(x1, y1);
              fc.lineTo(x2, y2);
              fc.stroke();
            }
          }
          fc.shadowBlur = 0;
          const grd = fc.createRadialGradient(cx, cy, maxR * 0.62, cx, cy, maxR);
          grd.addColorStop(0, 'rgba(0,0,0,0)');
          grd.addColorStop(1, isNitroFx
            ? `rgba(34, 211, 238, ${(intensity * 0.24 * nitroFxSmooth).toFixed(2)})`
            : `rgba(255, 255, 255, ${(intensity * 0.11).toFixed(2)})`);
          fc.fillStyle = grd;
          fc.fillRect(0, 0, W, H);
          if (isNitroFx) {
            fc.shadowColor = `rgba(34, 211, 238, ${(0.65 * nitroFxSmooth).toFixed(2)})`;
            fc.shadowBlur = Math.round(18 + nitroFxSmooth * 18);
            fc.strokeStyle = `rgba(56, 189, 248, ${(0.28 * nitroFxSmooth).toFixed(2)})`;
            fc.lineWidth = 4;
            fc.strokeRect(1, 1, W - 2, H - 2);
            fc.strokeStyle = `rgba(186, 230, 253, ${(0.22 * nitroFxSmooth).toFixed(2)})`;
            fc.lineWidth = 1.5;
            fc.strokeRect(1, 1, W - 2, H - 2);
          }
          fc.restore();
        }
      }
    }

    const curSpeedMs = rapierVeh ? rapierVeh.state.speedMs : 0;
    renderWithSpeedBlur(curSpeedMs, frameTime, !paused && !isGarage && !inGaragePicker && !isRewinding);
  }
  rafId = requestAnimationFrame(tick);

  return function unmount() {
    cancelAnimationFrame(rafId);
    if (garageUnmount) { try { garageUnmount(); } catch {} garageUnmount = null; }
    if (toastTimer) clearTimeout(toastTimer);
    if (exhaustRig) { exhaustRig.valid = false; exhaustRig = null; }
    radioOn = false;
    musicManager.setRadioEnabled(false);
    hudEl.removeEventListener('click', blurHudFocus);
    window.removeEventListener('keydown', onKeyDown); window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('rac3:motion-blur-change', onMotionBlurEvent);
    window.removeEventListener('rac3:voice-vol-change', onVoiceVolEvent);
    for (const sid of [...voicePeers.keys()]) closeVoicePeer(sid);
    if (micStream) {
      try { micStream.getTracks().forEach((t) => t.stop()); } catch {}
      micStream = null;
    }
    ctx.socket.off('mv:rtc-offer', onRtcOffer);
    ctx.socket.off('mv:rtc-answer', onRtcAnswer);
    ctx.socket.off('mv:rtc-ice', onRtcIce);
    ctx.socket.off('mv:rtc-ready', onRtcReady);
    ctx.socket.off('mv:rtc-mic', onRtcMic);
    if (blurTarget) { try { blurTarget.dispose(); } catch {} blurTarget = null; }
    try { blurGeo.dispose(); blurMat.dispose(); } catch {}
    removeTouch(); carAudio.dispose();
    freeCurrentPhysics();
    while (smokeFreePool.length) {
      const s = smokeFreePool.pop();
      try { s.material.dispose(); } catch {}
    }
    try { smokeTex.dispose(); } catch {}
    mpCountdownTimers.forEach((t) => clearTimeout(t));
    mpCountdownTimers = [];
    ctx.socket.off('mv:peer-state', onZonePeer);
    ctx.socket.off('mv:zone-update', onZoneUpdate);
    ctx.socket.off('mv:zone-start', onZoneUpdate);
    ctx.socket.off('mv:zone-race-start', onZoneRaceStart);
    disposeRenderer();
  };
}

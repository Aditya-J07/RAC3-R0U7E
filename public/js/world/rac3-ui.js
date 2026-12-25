/**
 * RAC3 R0U7E Shell: Initial Loading -> Homepage -> Garage -> Map Selection ->
 * Settings & Controls -> Multiplayer Create/Join Server (Render Socket.IO).
 * Uses ONE shared musicManager & ONE shared loadingScreen across all screens.
 */

import { GLB_TRACK_DEFS } from './glb-tracks.js';
import { VEHICLE_CONFIGS } from './vehicle-configs.js';
import { GARAGE_CAR_ORDER, mountGarageShowroom } from './garage.js';
import { isCarUnlocked } from './unlock-progress.js';
import { getGhostRecord } from './ghost-recorder.js';
import { musicManager, getAudioVolumes, setAudioVolumes } from './audio-manager.js';
import { loadingScreen } from './loading-screen.js';
import { THREE, buildVehicleMesh, applyShowroomMaterials, disposeClonedMaterials } from './three-helpers.js';

const SVG_MUSIC_ON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
const SVG_MUSIC_OFF = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
const TAG_ICONS = {
  CITY: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V7l7-4v18"/><path d="M19 21V11l-7-4"/></svg>',
  COAST: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/></svg>',
  NIGHT: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  FREEWAY: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19L8 5m8 0l4 14M12 5v3m0 4v3m0 4v2"/></svg>',
  RALLY: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>',
  ALPINE: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3l4 8 5-5 5 15H2L8 3z"/></svg>'
};

const MAP_CARDS = [
  {
    id: 'paris',
    title: 'Paris',
    subtitle: 'Asphalt 7 Boulevards',
    badge: '13 Checkpoints · City Loop',
    desc: 'Wide cobblestone boulevards past Concorde, Rue Royale, Madeleine and Rivoli.',
    accent: '#facc15',
    tag: 'CITY'
  },
  {
    id: 'barcelona',
    title: 'Barcelona',
    subtitle: 'Sunny Coast Circuit',
    badge: '10 Random Checkpoints',
    desc: 'Coastal palm highways, port tunnels and open downtown junctions.',
    accent: '#38bdf8',
    tag: 'COAST'
  },
  {
    id: 'tokyo',
    title: 'Tokyo',
    subtitle: 'Neon Night Express',
    badge: '8 Checkpoints · Highway',
    desc: 'Illuminated Shinjuku expressways, undersea tunnels, Rainbow Bridge and harbor docks.',
    accent: '#22d3ee',
    tag: 'NIGHT'
  },
  {
    id: 'la',
    title: 'Los Angeles',
    subtitle: 'LA Freeway Circle',
    badge: '7 Checkpoints · Freeway',
    desc: 'Fast sunlit expressways, elevated interchanges and wide sweeping ramps.',
    accent: '#f97316',
    tag: 'FREEWAY'
  },
  {
    id: 'tahiti',
    title: 'Dirt / Tropical Rally',
    subtitle: 'Tahiti Dirt Circuit',
    badge: 'Rally Laps · Dirt & Gravel',
    desc: 'Coastal cliffs, switchback dirt roads, gravel corners and tropical foliage.',
    accent: '#22c55e',
    tag: 'RALLY'
  },
  {
    id: 'alps',
    title: 'Alpine Peaks',
    subtitle: 'Snow Mountain Highway',
    badge: 'Mountain Laps · Snow',
    desc: 'High-altitude alpine hairpins, bridges and winter tarmac.',
    accent: '#94a3b8',
    tag: 'ALPINE'
  }
];

const LS_CAR = 'rac3.selectedCar';
const LS_MAP = 'rac3.selectedMap';
const LS_LAPS = 'rac3.laps';
const LS_MOTION_BLUR = 'rac3.motionBlur';
const LS_VOICE_VOL = 'rac3.voiceVol';

function storeGet(k, d) {
  try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; }
}
function storeSet(k, v) {
  try { localStorage.setItem(k, String(v)); } catch {}
}
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function createRac3Shell({
  socket,
  getProfile,
  getQuality,
  setQuality,
  launchRace,
  toast,
  shareInvite
}) {
  const root = document.getElementById('rac3Shell');
  if (!root) return null;

  let selectedCar = (VEHICLE_CONFIGS[storeGet(LS_CAR, 'ferrari')] && isCarUnlocked(storeGet(LS_CAR, 'ferrari'))) ? storeGet(LS_CAR, 'ferrari') : 'ferrari';
  let selectedMap = GLB_TRACK_DEFS[storeGet(LS_MAP, 'paris')] ? storeGet(LS_MAP, 'paris') : 'paris';
  let selectedLaps = Math.max(1, Math.min(10, Number(storeGet(LS_LAPS, 3)) || 3));
  let modalMapId = selectedMap;
  let modalBotDifficulty = 'normal';
  let unmountGarage = null;
  let activeServer = null; // Real Socket.IO zone from worlds/manager.js
  let serverMode = 'create'; // 'create' | 'join'

  function syncCarFromStorage() {
    const stored = storeGet(LS_CAR, selectedCar);
    if (stored && VEHICLE_CONFIGS[stored] && isCarUnlocked(stored) && stored !== selectedCar) {
      selectedCar = stored;
      refreshHomeCarBadge();
    } else if (!isCarUnlocked(selectedCar)) {
      selectedCar = 'ferrari';
      storeSet(LS_CAR, selectedCar);
      refreshHomeCarBadge();
    }
  }
  function getSelectedCar() { return selectedCar; }
  function setSelectedCar(cid) {
    if (!VEHICLE_CONFIGS[cid] || !isCarUnlocked(cid)) return;
    selectedCar = cid;
    storeSet(LS_CAR, cid);
    refreshHomeCarBadge();
    const srvCarSel = root.querySelector('#rac3SrvCar');
    if (srvCarSel && srvCarSel.value !== cid) srvCarSel.value = cid;
    if (homeBg3d) homeBg3d.setCar(cid);
  }

  root.innerHTML = `
    <!-- HOMEPAGE -->
    <section id="rac3Home" class="rac3-screen rac3-home hidden">
      <div id="rac3HomeCarBg" class="rac3-home-bg"></div>
      <div class="rac3-home-shade"></div>
      <header class="rac3-topbar">
        <div class="rac3-top-left"></div>
        <div class="rac3-top-right">
          <button type="button" class="rac3-mini-link is-on" id="rac3MusicToggle" title="Toggle Menu Music">${SVG_MUSIC_ON}<span>Music On</span></button>
        </div>
      </header>

      <div class="rac3-home-center">
        <h1 class="rac3-logo">RAC3 R0U7E</h1>
        <p class="rac3-tagline">CHOOSE YOUR RIDE. OWN THE ROAD.</p>
        <nav class="rac3-menu-list" aria-label="Main Menu">
          <button type="button" class="rac3-menu-btn primary" id="rac3BtnPlaySolo">PLAY SOLO</button>
          <button type="button" class="rac3-menu-btn" id="rac3BtnCreateServer">CREATE SERVER</button>
          <button type="button" class="rac3-menu-btn" id="rac3BtnJoinServer">JOIN SERVER</button>
          <button type="button" class="rac3-menu-btn" id="rac3BtnGarage">GARAGE</button>
          <button type="button" class="rac3-menu-btn" id="rac3BtnSettings">SETTINGS</button>
        </nav>
      </div>
    </section>

    <!-- 3D GARAGE CONTAINER -->
    <section id="rac3GarageWrap" class="rac3-screen hidden"></section>

    <!-- MAP SELECTION -->
    <section id="rac3MapSelect" class="rac3-screen rac3-maps hidden">
      <div class="rac3-maps-header">
        <button type="button" class="rac3-btn" id="rac3MapsBack">← BACK</button>
        <div>
          <span class="rac3-eyebrow">SELECT CIRCUIT</span>
          <h2>MAP SELECTION</h2>
        </div>
        <div class="rac3-maps-right">
          <span class="rac3-selected-pill" id="rac3MapsCarPill">Ride: ${(VEHICLE_CONFIGS[selectedCar] || VEHICLE_CONFIGS.ferrari).name}</span>
          <label class="rac3-lap-box">LAPS <input id="rac3MapsLaps" type="number" min="1" max="10" value="${selectedLaps}"></label>
        </div>
      </div>
      <div class="rac3-maps-grid" id="rac3MapsGrid"></div>
    </section>

    <!-- MAP RACE MODE MODAL (Play Alone / Bot Normal & Try Hard / Your Ghost) -->
    <div id="rac3MapModeModal" class="rac3-modal hidden" role="dialog" aria-modal="true" aria-labelledby="rac3MapModeTitle">
      <div class="rac3-modal-card" style="max-width:460px;">
        <div class="rac3-modal-head">
          <div>
            <span class="rac3-eyebrow" id="rac3MapModeSub">SELECT RACE MODE</span>
            <h2 id="rac3MapModeTitle">CIRCUIT</h2>
          </div>
          <button type="button" class="rac3-icon-close" id="rac3MapModeClose" aria-label="Close">✕</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;padding:8px 0 4px;">
          <button type="button" class="rac3-btn rac3-mode-opt" id="rac3ModeAlone" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:12px 14px;">
            <span>PLAY ALONE</span>
            <small style="opacity:0.78;font-weight:600;">Solo Run</small>
          </button>

          <div style="display:flex;align-items:center;gap:8px;">
            <button type="button" class="rac3-btn rac3-mode-opt" id="rac3ModeBotGo" style="flex:1;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;text-align:left;">
              <span>PLAY AGAINST BOT</span>
              <small id="rac3ModeBotCarLbl" style="opacity:0.78;font-size:11px;white-space:nowrap;">Skyline R34</small>
            </button>
            <div class="r3-seg-group rac3-mode-toggle" id="rac3ModalBotDiff" role="group" aria-label="Bot Difficulty" style="flex:none;">
              <button type="button" class="r3-seg-btn active" data-modal-bot-diff="normal">Normal</button>
              <button type="button" class="r3-seg-btn" data-modal-bot-diff="tryhard">Try Hard</button>
            </div>
          </div>

          <button type="button" class="rac3-btn rac3-mode-opt" id="rac3ModeGhost" style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;text-align:left;">
            <span>PLAY AGAINST YOURSELF</span>
            <small id="rac3ModeGhostSub" style="font-size:11px;opacity:0.78;text-align:right;">Complete map to unlock</small>
          </button>
        </div>
      </div>
    </div>

    <!-- SETTINGS & CONTROLS MODAL -->
    <div id="rac3SettingsModal" class="rac3-modal hidden" role="dialog" aria-modal="true" aria-labelledby="rac3SetTitle">
      <div class="rac3-modal-card">
        <div class="rac3-modal-head">
          <div>
            <span class="rac3-eyebrow">AUDIO &amp; CONTROLS</span>
            <h2 id="rac3SetTitle">SETTINGS</h2>
          </div>
          <button type="button" class="rac3-icon-close" id="rac3SetClose" aria-label="Close">✕</button>
        </div>
        <div class="rac3-settings-body">
          <div class="rac3-set-group">
            <h3>DRIVER PROFILE</h3>
            <label class="rac3-select-row">
              <span>Player Name</span>
              <input id="rac3PlayerName" type="text" maxlength="20" placeholder="Racer" class="rac3-select" style="max-width:220px;">
            </label>
          </div>
          <div class="rac3-set-group">
            <h3>AUDIO MIXER</h3>
            <label class="rac3-slider-row">
              <span>Master Volume</span>
              <input id="rac3VolMaster" type="range" min="0" max="100" value="85">
              <strong id="rac3VolMasterVal">85%</strong>
            </label>
            <label class="rac3-slider-row">
              <span>Sound Effects Volume</span>
              <input id="rac3VolSfx" type="range" min="0" max="100" value="85">
              <strong id="rac3VolSfxVal">85%</strong>
            </label>
            <label class="rac3-slider-row">
              <span>Music Volume</span>
              <input id="rac3VolMusic" type="range" min="0" max="100" value="55">
              <strong id="rac3VolMusicVal">55%</strong>
            </label>
            <label class="rac3-slider-row">
              <span>Voice Chat Volume</span>
              <input id="rac3VolVoice" type="range" min="0" max="100" value="85">
              <strong id="rac3VolVoiceVal">85%</strong>
            </label>
          </div>
          <div class="rac3-set-group">
            <h3>GRAPHICS</h3>
            <div class="rac3-select-row" style="flex-direction:column;align-items:stretch;gap:8px;">
              <span>Render Quality</span>
              <div class="r3-seg-group" id="rac3QualityGroup" role="group" aria-label="Render Quality">
                <button type="button" class="r3-seg-btn" data-rac3-qual="low">Low<small style="display:block;font-size:.52rem;opacity:.78;font-weight:600;line-height:1.1;margin-top:1px;">Mobile</small></button>
                <button type="button" class="r3-seg-btn" data-rac3-qual="medium">Medium<small style="display:block;font-size:.52rem;opacity:.78;font-weight:600;line-height:1.1;margin-top:1px;">Recommended</small></button>
                <button type="button" class="r3-seg-btn" data-rac3-qual="high">High</button>
                <button type="button" class="r3-seg-btn" data-rac3-qual="ultra">Ultra</button>
              </div>
            </div>
            <div class="rac3-select-row" style="justify-content:space-between;align-items:center;margin-top:8px;">
              <span>Motion Blur</span>
              <button type="button" class="r3-set-chip active" id="rac3MotionBlurBtn">ON</button>
            </div>
          </div>
          <div class="rac3-set-group">
            <h3>CONTROLS &amp; HELP</h3>
            <div class="rac3-controls-grid">
              <div><strong>W / ↑</strong><span>Accelerate</span></div>
              <div><strong>S / ↓</strong><span>Brake / Reverse</span></div>
              <div><strong>A / D or ← / →</strong><span>Steer</span></div>
              <div><strong>Space</strong><span>Handbrake / Drift</span></div>
              <div><strong>Shift</strong><span>Nitro Boost</span></div>
              <div><strong>E / Q</strong><span>Shift Up / Down</span></div>
              <div><strong>R</strong><span>Rewind (5s / 10s / 15s)</span></div>
              <div><strong>C</strong><span>Change Camera Perspective (Front / Back)</span></div>
              <div><strong>H / Esc</strong><span>Horn / Pause Menu</span></div>
              <div><strong>Controller</strong><span>RT Accel · LT Brake · Stick Steer · A Drift · X Nitro</span></div>
            </div>
          </div>
        </div>
        <div class="rac3-modal-foot">
          <button type="button" class="rac3-btn gold" id="rac3SetDone">SAVE &amp; CLOSE</button>
        </div>
      </div>
    </div>

    <!-- MULTIPLAYER SERVER MODAL (RENDER SOCKET.IO) -->
    <div id="rac3MultiModal" class="rac3-modal hidden" role="dialog" aria-modal="true" aria-labelledby="rac3MultiTitle">
      <div class="rac3-modal-card">
        <div class="rac3-modal-head">
          <div>
            <span class="rac3-eyebrow" id="rac3MultiEyebrow">MULTIPLAYER SERVER</span>
            <h2 id="rac3MultiTitle">CREATE SERVER</h2>
          </div>
          <button type="button" class="rac3-icon-close" id="rac3MultiClose" aria-label="Close">✕</button>
        </div>

        <div id="rac3MultiBody" class="rac3-multi-body">
          <div class="rac3-row-inputs">
            <input id="rac3RoomInput" type="text" maxlength="32" placeholder="Enter room code (e.g. rac3-room)">
            <button type="button" class="rac3-btn" id="rac3JoinSubmit">CONNECT</button>
            <button type="button" class="rac3-btn" id="rac3ShareInvite">SHARE INVITE</button>
          </div>
          <div class="rac3-room-meta">
            <span>ROOM: <strong id="rac3RoomCodeTxt">—</strong></span>
            <span>STATUS: <strong id="rac3ConnState">Connecting…</strong></span>
          </div>

          <div class="rac3-multi-config">
            <label>
              <span>CIRCUIT</span>
              <select id="rac3SrvTrack" class="rac3-select">
                ${MAP_CARDS.map((m) => `<option value="${m.id}">${m.title} — ${m.subtitle}</option>`).join('')}
              </select>
            </label>
            <label>
              <span>YOUR CAR</span>
              <select id="rac3SrvCar" class="rac3-select">
                ${GARAGE_CAR_ORDER.filter((id) => VEHICLE_CONFIGS[id] && isCarUnlocked(id)).map((id) => `<option value="${id}">${VEHICLE_CONFIGS[id].name}</option>`).join('')}
              </select>
            </label>
            <label>
              <span>LAPS VOTE (AVG: <strong id="rac3SrvAvgLaps">3</strong>)</span>
              <input id="rac3SrvLaps" type="number" min="1" max="10" value="3" class="rac3-select">
            </label>
          </div>

          <div>
            <div class="rac3-subhead">CONNECTED DRIVERS</div>
            <div id="rac3SrvPlayers" class="rac3-players-list"></div>
          </div>

          <div id="rac3SrvWaitMsg" class="rac3-wait-note hidden">Waiting for room host to start the race…</div>
        </div>

        <div class="rac3-modal-foot">
          <button type="button" class="rac3-btn" id="rac3SrvCancel">BACK</button>
          <button type="button" class="rac3-btn primary" id="rac3SrvStart">START RACE →</button>
        </div>
      </div>
    </div>
  `;

  const homeEl = root.querySelector('#rac3Home');
  const homeCarBgEl = root.querySelector('#rac3HomeCarBg');
  const garageWrapEl = root.querySelector('#rac3GarageWrap');
  const mapsEl = root.querySelector('#rac3MapSelect');
  const setModal = root.querySelector('#rac3SettingsModal');
  const multiModal = root.querySelector('#rac3MultiModal');

  let homeBg3d = null;
  function ensureHomeBackdrop() {
    if (homeBg3d || !homeCarBgEl) return homeBg3d;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
    } catch {
      return null;
    }
    renderer.setPixelRatio(1);
    renderer.shadowMap.enabled = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    const w = homeCarBgEl.clientWidth || window.innerWidth || 1280;
    const h = homeCarBgEl.clientHeight || window.innerHeight || 720;
    renderer.setSize(w, h);
    renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    homeCarBgEl.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x090a0d);
    scene.fog = new THREE.FogExp2(0x090a0d, 0.065);
    const camera = new THREE.PerspectiveCamera(36, w / h, 0.2, 60);
    camera.position.set(3.4, 1.55, 5.1);
    camera.lookAt(0.5, 0.62, 0);

    scene.add(new THREE.AmbientLight(0xdbeafe, 0.72));
    const key = new THREE.DirectionalLight(0xfef3c7, 2.2);
    key.position.set(5, 7, 5);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0x38bdf8, 1.1);
    rim.position.set(-5, 3, -4);
    scene.add(rim);

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(9, 40),
      new THREE.MeshStandardMaterial({ color: 0x101319, roughness: 0.42, metalness: 0.55 })
    );
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);

    const stage = new THREE.Group();
    stage.position.set(1.05, 0.01, 0);
    scene.add(stage);

    let carMesh = null;
    let curCar = null;
    let active = false;
    let rafId = 0;

    function setCar(cid) {
      if (!cid || cid === curCar) return;
      curCar = cid;
      if (carMesh) {
        stage.remove(carMesh);
        disposeClonedMaterials(carMesh);
        carMesh = null;
      }
      const m = buildVehicleMesh(cid, null, '');
      m.visible = Boolean(m.userData.glbReady);
      carMesh = m;
      stage.add(m);
      const onReady = () => {
        if (carMesh === m) {
          applyShowroomMaterials(m);
          m.visible = true;
        }
      };
      if (m.userData.glbReady) onReady();
      else m.userData.onGlbLoaded = onReady;
    }

    function tick() {
      if (!active) { rafId = 0; return; }
      rafId = requestAnimationFrame(tick);
      stage.rotation.y += 0.0032;
      const cw = homeCarBgEl.clientWidth || window.innerWidth;
      const ch = homeCarBgEl.clientHeight || window.innerHeight;
      if (cw > 0 && ch > 0 && Math.abs(camera.aspect - cw / ch) > 0.02) {
        camera.aspect = cw / ch;
        camera.updateProjectionMatrix();
        renderer.setSize(cw, ch);
      }
      renderer.render(scene, camera);
    }

    setCar(selectedCar);
    homeBg3d = {
      setCar,
      setActive: (flag) => {
        active = Boolean(flag);
        if (active && !rafId) rafId = requestAnimationFrame(tick);
        else if (!active && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      },
      dispose: () => {
        active = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        if (carMesh) { stage.remove(carMesh); disposeClonedMaterials(carMesh); carMesh = null; }
        try { floor.geometry.dispose(); floor.material.dispose(); } catch {}
        try { renderer.dispose(); renderer.domElement.remove(); } catch {}
        homeBg3d = null;
      }
    };
    return homeBg3d;
  }

  function refreshHomeCarBadge() {
    const sp = VEHICLE_CONFIGS[selectedCar] || VEHICLE_CONFIGS.ferrari;
    const mPill = root.querySelector('#rac3MapsCarPill');
    if (mPill) mPill.textContent = `Ride: ${sp.name}`;
  }

  function syncMusicButtonLabel() {
    const btn = root.querySelector('#rac3MusicToggle');
    if (!btn) return;
    const st = musicManager.getState();
    const isOff = st.userPaused || !st.playing;
    btn.innerHTML = isOff ? `${SVG_MUSIC_OFF}<span>Music Off</span>` : `${SVG_MUSIC_ON}<span>Music On</span>`;
    btn.classList.toggle('is-on', !isOff);
    btn.classList.toggle('is-off', isOff);
  }

  function showScreen(which) {
    syncCarFromStorage();
    if (which !== 'garage' && unmountGarage) {
      unmountGarage();
      unmountGarage = null;
    }
    root.classList.remove('hidden');
    homeEl.classList.toggle('hidden', which !== 'home');
    garageWrapEl.classList.toggle('hidden', which !== 'garage');
    mapsEl.classList.toggle('hidden', which !== 'maps');
    if (which === 'home') {
      const bg = ensureHomeBackdrop();
      if (bg) { bg.setCar(selectedCar); bg.setActive(true); }
    } else if (homeBg3d) {
      homeBg3d.setActive(false);
    }
    if (which === 'home' || which === 'garage' || which === 'maps') {
      musicManager.startMenuMusic();
      syncMusicButtonLabel();
    }
  }

  function hideAll() {
    if (unmountGarage) {
      unmountGarage();
      unmountGarage = null;
    }
    if (homeBg3d) homeBg3d.dispose();
    setModal.classList.add('hidden');
    multiModal.classList.add('hidden');
    root.classList.add('hidden');
  }

  /* ---------- Settings Modal Logic ---------- */
  function syncSettingsInputs() {
    const pnIn = root.querySelector('#rac3PlayerName');
    if (pnIn) pnIn.value = storeGet('oc.name', 'Racer') || 'Racer';
    const v = getAudioVolumes();
    const mIn = root.querySelector('#rac3VolMaster');
    const sIn = root.querySelector('#rac3VolSfx');
    const muIn = root.querySelector('#rac3VolMusic');
    mIn.value = String(Math.round(v.master * 100));
    sIn.value = String(Math.round(v.sfx * 100));
    muIn.value = String(Math.round(v.music * 100));
    root.querySelector('#rac3VolMasterVal').textContent = `${mIn.value}%`;
    root.querySelector('#rac3VolSfxVal').textContent = `${sIn.value}%`;
    root.querySelector('#rac3VolMusicVal').textContent = `${muIn.value}%`;
    const vvIn = root.querySelector('#rac3VolVoice');
    if (vvIn) {
      const vv = Math.max(0, Math.min(1, Number(storeGet(LS_VOICE_VOL, '0.85')) || 0));
      vvIn.value = String(Math.round(vv * 100));
      root.querySelector('#rac3VolVoiceVal').textContent = `${vvIn.value}%`;
    }
    const curQ = getQuality();
    root.querySelectorAll('[data-rac3-qual]').forEach((b) => b.classList.toggle('active', b.dataset.rac3Qual === curQ));
    const mbBtn = root.querySelector('#rac3MotionBlurBtn');
    if (mbBtn) {
      const mbOn = storeGet(LS_MOTION_BLUR, '1') !== '0';
      mbBtn.textContent = mbOn ? 'ON' : 'OFF';
      mbBtn.classList.toggle('active', mbOn);
    }
  }

  function openSettings() {
    syncSettingsInputs();
    setModal.classList.remove('hidden');
  }

  root.querySelector('#rac3PlayerName')?.addEventListener('input', (e) => {
    const clean = String(e.target.value || '').replace(/[\u0000-\u001f\u007f<>]/g, '').slice(0, 20);
    storeSet('oc.name', clean.trim() || 'Racer');
    if (activeServer && socket.connected) {
      socket.emit('mv:zone-config', { name: clean.trim() || 'Racer' });
    }
  });
  root.querySelector('#rac3VolMaster').oninput = (e) => {
    const val = Number(e.target.value) / 100;
    root.querySelector('#rac3VolMasterVal').textContent = `${e.target.value}%`;
    setAudioVolumes({ master: val });
  };
  root.querySelector('#rac3VolSfx').oninput = (e) => {
    const val = Number(e.target.value) / 100;
    root.querySelector('#rac3VolSfxVal').textContent = `${e.target.value}%`;
    setAudioVolumes({ sfx: val });
  };
  root.querySelector('#rac3VolMusic').oninput = (e) => {
    const val = Number(e.target.value) / 100;
    root.querySelector('#rac3VolMusicVal').textContent = `${e.target.value}%`;
    setAudioVolumes({ music: val });
  };
  root.querySelector('#rac3VolVoice').oninput = (e) => {
    const val = Math.max(0, Math.min(1, Number(e.target.value) / 100));
    root.querySelector('#rac3VolVoiceVal').textContent = `${e.target.value}%`;
    storeSet(LS_VOICE_VOL, val);
    window.dispatchEvent(new CustomEvent('rac3:voice-vol-change', { detail: { vol: val } }));
  };
  root.querySelectorAll('[data-rac3-qual]').forEach((b) => {
    b.onclick = () => {
      setQuality(b.dataset.rac3Qual);
      syncSettingsInputs();
    };
  });
  root.querySelector('#rac3MotionBlurBtn').onclick = () => {
    const next = storeGet(LS_MOTION_BLUR, '1') === '0';
    storeSet(LS_MOTION_BLUR, next ? '1' : '0');
    syncSettingsInputs();
    window.dispatchEvent(new CustomEvent('rac3:motion-blur-change', { detail: { enabled: next } }));
  };
  root.querySelector('#rac3SetClose').onclick = () => setModal.classList.add('hidden');
  root.querySelector('#rac3SetDone').onclick = () => setModal.classList.add('hidden');
  setModal.onclick = (e) => { if (e.target === setModal) setModal.classList.add('hidden'); };

  /* ---------- Map Selection Logic ---------- */
  function renderMapGrid() {
    const grid = root.querySelector('#rac3MapsGrid');
    grid.innerHTML = MAP_CARDS.map((m) => {
      const ghost = getGhostRecord(m.id);
      const bestLabel = ghost ? `Best: ${ghost.bestTimeS.toFixed(1)}s` : 'No Best Time';
      return `
      <article class="rac3-map-card ${selectedMap === m.id ? 'is-active' : ''}" data-rac3-map="${m.id}">
        <div class="rac3-map-preview" style="border-bottom:3px solid ${m.accent}">
          <span class="rac3-map-badge" style="display:inline-flex;align-items:center;gap:5px;">${TAG_ICONS[m.tag] || ''}${m.tag}</span>
          <div class="rac3-map-name">${m.title}</div>
          <div class="rac3-map-sub">${m.subtitle}</div>
        </div>
        <div class="rac3-map-body">
          <div class="rac3-map-mode">${m.badge} · <span style="color:${ghost ? '#38bdf8' : '#71717a'}">${bestLabel}</span></div>
          <p>${m.desc}</p>
          <button type="button" class="rac3-btn gold rac3-map-go" data-launch-map="${m.id}">RACE CIRCUIT →</button>
        </div>
      </article>
    `;
    }).join('');

    grid.querySelectorAll('[data-rac3-map]').forEach((card) => {
      card.onclick = (e) => {
        const mapId = card.dataset.rac3Map;
        selectedMap = mapId;
        storeSet(LS_MAP, mapId);
        grid.querySelectorAll('.rac3-map-card').forEach((c) => c.classList.toggle('is-active', c.dataset.rac3Map === mapId));
        if (e.target.closest('[data-launch-map]')) {
          openMapModeModal(mapId);
        }
      };
    });
  }

  const mapModeModal = root.querySelector('#rac3MapModeModal');
  function openMapModeModal(mapId) {
    modalMapId = mapId;
    const card = MAP_CARDS.find((m) => m.id === mapId);
    const ghost = getGhostRecord(mapId);
    root.querySelector('#rac3MapModeTitle').textContent = card ? card.title.toUpperCase() : mapId.toUpperCase();
    root.querySelector('#rac3MapModeSub').textContent = ghost
      ? `BEST TIME: ${ghost.bestTimeS.toFixed(1)}s · ${(VEHICLE_CONFIGS[ghost.carId]?.shortName || ghost.carId)} (${ghost.laps} ${ghost.laps === 1 ? 'Lap' : 'Laps'})`
      : (card ? card.subtitle.toUpperCase() : 'SELECT RACE MODE');

    const ghostBtn = root.querySelector('#rac3ModeGhost');
    const ghostSub = root.querySelector('#rac3ModeGhostSub');
    if (ghost) {
      ghostBtn.disabled = false;
      ghostBtn.style.opacity = '';
      ghostBtn.style.cursor = '';
      ghostSub.textContent = `Beat your ${ghost.bestTimeS.toFixed(1)}s Ghost (${VEHICLE_CONFIGS[ghost.carId]?.shortName || ghost.carId} · ${ghost.laps} ${ghost.laps === 1 ? 'Lap' : 'Laps'})`;
    } else {
      ghostBtn.disabled = true;
      ghostBtn.style.opacity = '0.42';
      ghostBtn.style.cursor = 'not-allowed';
      ghostSub.textContent = 'Complete this map once to unlock Ghost';
    }
    mapModeModal?.classList.remove('hidden');
  }

  function startSoloRaceOn(mapId, mode = 'alone', botDifficulty = 'normal') {
    syncCarFromStorage();
    selectedMap = mapId;
    storeSet(LS_MAP, mapId);
    const ghost = mode === 'ghost' ? getGhostRecord(mapId) : null;
    selectedLaps = ghost
      ? Math.max(1, Math.min(10, Number(ghost.laps) || 3))
      : Math.max(1, Math.min(10, Number(root.querySelector('#rac3MapsLaps').value) || 3));
    storeSet(LS_LAPS, selectedLaps);
    mapModeModal?.classList.add('hidden');
    hideAll();
    musicManager.stopMenuMusic(550);
    const sp = VEHICLE_CONFIGS[selectedCar] || VEHICLE_CONFIGS.ferrari;
    const tr = GLB_TRACK_DEFS[mapId] || GLB_TRACK_DEFS.paris;
    loadingScreen.show({
      title: tr.name,
      subtitle: sp.name,
      stage: 'Loading 3D circuit & vehicle…',
      progress: 8,
      carId: selectedCar
    });
    launchRace({
      meta: {
        track: mapId,
        laps: selectedLaps,
        aiBot: mode === 'bot' ? {
          car: botDifficulty === 'tryhard' ? 'jesko' : 'skyline',
          name: botDifficulty === 'tryhard' ? 'Jesko Carbon (AI+)' : 'Skyline R34 (AI)',
          difficulty: botDifficulty
        } : null,
        ghost: ghost ? {
          carId: ghost.carId,
          bestTimeS: ghost.bestTimeS,
          laps: ghost.laps,
          frames: ghost.frames
        } : null
      },
      players: [{ sid: socket.id || 'solo', car: selectedCar, name: getProfile().name }]
    });
  }

  root.querySelector('#rac3MapModeClose').onclick = () => mapModeModal?.classList.add('hidden');
  if (mapModeModal) mapModeModal.onclick = (e) => { if (e.target === mapModeModal) mapModeModal.classList.add('hidden'); };
  root.querySelector('#rac3ModeAlone').onclick = () => startSoloRaceOn(modalMapId, 'alone');
  root.querySelectorAll('[data-modal-bot-diff]').forEach((b) => {
    b.onclick = () => {
      modalBotDifficulty = b.dataset.modalBotDiff === 'tryhard' ? 'tryhard' : 'normal';
      root.querySelectorAll('[data-modal-bot-diff]').forEach((x) => x.classList.toggle('active', x.dataset.modalBotDiff === modalBotDifficulty));
      const lbl = root.querySelector('#rac3ModeBotCarLbl');
      if (lbl) lbl.textContent = modalBotDifficulty === 'tryhard' ? 'Jesko Carbon' : 'Skyline R34';
    };
  });
  root.querySelector('#rac3ModeBotGo').onclick = () => startSoloRaceOn(modalMapId, 'bot', modalBotDifficulty);
  root.querySelector('#rac3ModeGhost').onclick = () => {
    if (!getGhostRecord(modalMapId)) return;
    startSoloRaceOn(modalMapId, 'ghost');
  };

  root.querySelector('#rac3MapsLaps').onchange = (e) => {
    selectedLaps = Math.max(1, Math.min(10, Number(e.target.value) || 3));
    e.target.value = String(selectedLaps);
    storeSet(LS_LAPS, selectedLaps);
  };
  root.querySelector('#rac3MapsBack').onclick = () => showScreen('home');

  /* ---------- Garage ---------- */
  function openGarage() {
    showScreen('garage');
    unmountGarage = mountGarageShowroom(garageWrapEl, {
      quality: getQuality(),
      initialCar: selectedCar,
      savedCar: selectedCar,
      onSelectCar: (cid) => {
        setSelectedCar(cid);
        toast(`Selected ${VEHICLE_CONFIGS[cid]?.name || cid}`);
      },
      onPlaySolo: (cid) => {
        setSelectedCar(cid);
        renderMapGrid();
        showScreen('maps');
      },
      onBack: () => showScreen('home')
    });
  }

  /* ---------- Homepage Buttons ---------- */
  root.querySelector('#rac3BtnPlaySolo').onclick = () => {
    renderMapGrid();
    showScreen('maps');
  };
  root.querySelector('#rac3BtnGarage').onclick = openGarage;
  root.querySelector('#rac3BtnSettings').onclick = openSettings;
  root.querySelector('#rac3BtnCreateServer').onclick = () => openServerModal('create');
  root.querySelector('#rac3BtnJoinServer').onclick = () => openServerModal('join');
  root.querySelector('#rac3MusicToggle').onclick = () => {
    const st = musicManager.getState();
    if (st.playing && !st.userPaused) {
      musicManager.pauseMenuMusic(300);
      const btn = root.querySelector('#rac3MusicToggle');
      btn.innerHTML = `${SVG_MUSIC_OFF}<span>Music Off</span>`;
      btn.classList.remove('is-on');
      btn.classList.add('is-off');
    } else {
      musicManager.startMenuMusic(true);
      const btn = root.querySelector('#rac3MusicToggle');
      btn.innerHTML = `${SVG_MUSIC_ON}<span>Music On</span>`;
      btn.classList.add('is-on');
      btn.classList.remove('is-off');
    }
  };

  /* ---------- Multiplayer Server Integration (Existing Render Socket.IO) ---------- */
  function renderServerRoom() {
    const z = activeServer;
    const isHost = !z || z.hostSid === socket.id;
    root.querySelector('#rac3RoomCodeTxt').textContent = (z && z.code) || '—';
    root.querySelector('#rac3ConnState').textContent = socket.connected ? 'Connected' : 'Waking up server…';

    if (z) {
      root.querySelector('#rac3RoomInput').value = z.code;
      if (z.meta) {
        root.querySelector('#rac3SrvTrack').value = z.meta.track || selectedMap;
        root.querySelector('#rac3SrvAvgLaps').textContent = String(z.meta.laps || 3);
      }
      const me = (z.players || []).find((p) => p.sid === socket.id);
      if (me && me.car && VEHICLE_CONFIGS[me.car]) {
        root.querySelector('#rac3SrvCar').value = me.car;
      }
      const listEl = root.querySelector('#rac3SrvPlayers');
      listEl.innerHTML = (z.players || []).map((p) => {
        const cName = VEHICLE_CONFIGS[p.car]?.name || p.car || 'Car';
        return `<div class="rac3-player-row">
          <div><strong>${escHtml(p.name)}</strong><span>${escHtml(cName)} · ${Number(p.lapsVote) || 3} laps</span></div>
          <span class="rac3-role-tag">${p.sid === z.hostSid ? 'HOST' : 'DRIVER'}</span>
        </div>`;
      }).join('') || '<div class="rac3-wait-note">No players connected yet.</div>';
    } else {
      root.querySelector('#rac3SrvPlayers').innerHTML = '<div class="rac3-wait-note">Enter a room code and click CONNECT.</div>';
    }

    root.querySelector('#rac3SrvStart').classList.toggle('hidden', !isHost || !z);
    root.querySelector('#rac3SrvWaitMsg').classList.toggle('hidden', isHost || !z);
  }

  let pendingCreateCode = '';
  let pendingJoinCode = '';

  function createServerCode(code) {
    const clean = String(code || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    if (!clean) return toast('Enter a valid room code.', true);
    if (!socket.connected) {
      pendingCreateCode = clean;
      pendingJoinCode = '';
      root.querySelector('#rac3ConnState').textContent = 'Waking up server (creating room soon)…';
      return;
    }
    pendingCreateCode = '';
    const prof = getProfile();
    root.querySelector('#rac3ConnState').textContent = 'Creating room…';
    socket.emit('mv:zone-create', {
      gameId: 'carracing',
      code: clean,
      name: prof.name,
      avatar: prof.avatar,
      skinColor: prof.skinColor,
      car: selectedCar,
      track: selectedMap,
      laps: selectedLaps
    }, (res) => {
      if (!res || !res.ok) {
        toast((res && res.error) || 'Could not create room.', true);
        renderServerRoom();
        return;
      }
      activeServer = res.zone;
      renderServerRoom();
    });
  }

  function joinServerCode(code) {
    const clean = String(code || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    if (!clean) return toast('Enter a valid room code.', true);
    if (!socket.connected) {
      pendingJoinCode = clean;
      pendingCreateCode = '';
      root.querySelector('#rac3ConnState').textContent = 'Waking up server (joining room soon)…';
      return;
    }
    pendingJoinCode = '';
    const prof = getProfile();
    root.querySelector('#rac3ConnState').textContent = 'Joining room…';
    socket.emit('mv:zone-join', {
      gameId: 'carracing',
      code: clean,
      name: prof.name,
      avatar: prof.avatar,
      skinColor: prof.skinColor,
      car: selectedCar
    }, (res) => {
      if (!res || !res.ok) {
        toast((res && res.error) || 'Could not join room.', true);
        renderServerRoom();
        return;
      }
      activeServer = res.zone;
      if (serverMode === 'create') {
        socket.emit('mv:zone-config', { track: selectedMap, car: selectedCar, laps: selectedLaps });
      }
      renderServerRoom();
    });
  }

  function openServerModal(mode = 'create', prefillCode = '') {
    serverMode = mode;
    root.querySelector('#rac3MultiEyebrow').textContent = mode === 'create' ? 'HOST PRIVATE SERVER' : 'JOIN EXISTING SERVER';
    root.querySelector('#rac3MultiTitle').textContent = mode === 'create' ? 'CREATE SERVER' : 'JOIN SERVER';
    root.querySelector('#rac3SrvCar').value = selectedCar;
    root.querySelector('#rac3SrvTrack').value = selectedMap;
    root.querySelector('#rac3SrvLaps').value = String(selectedLaps);
    multiModal.classList.remove('hidden');

    if (mode === 'create' && !prefillCode) {
      const rnd = 'rac3-' + Math.floor(1000 + Math.random() * 9000);
      root.querySelector('#rac3RoomInput').value = rnd;
      createServerCode(rnd);
    } else if (prefillCode) {
      root.querySelector('#rac3RoomInput').value = prefillCode;
      joinServerCode(prefillCode);
    } else {
      activeServer = null;
      root.querySelector('#rac3RoomInput').value = '';
      renderServerRoom();
    }
  }

  root.querySelector('#rac3JoinSubmit').onclick = () => joinServerCode(root.querySelector('#rac3RoomInput').value);
  root.querySelector('#rac3SrvTrack').onchange = (e) => {
    selectedMap = e.target.value;
    storeSet(LS_MAP, selectedMap);
    socket.emit('mv:zone-config', { track: e.target.value });
  };
  root.querySelector('#rac3SrvCar').onchange = (e) => {
    setSelectedCar(e.target.value);
    socket.emit('mv:zone-config', { car: e.target.value });
  };
  root.querySelector('#rac3SrvLaps').onchange = (e) => {
    const v = Math.max(1, Math.min(10, Number(e.target.value) || 3));
    e.target.value = String(v);
    selectedLaps = v;
    storeSet(LS_LAPS, v);
    socket.emit('mv:zone-config', { laps: v });
  };
  root.querySelector('#rac3ShareInvite').onclick = () => {
    const code = (activeServer && activeServer.code) || root.querySelector('#rac3RoomInput').value.trim();
    if (!code) return toast('Connect to a room first.', true);
    shareInvite(code);
  };
  root.querySelector('#rac3SrvStart').onclick = () => {
    if (!socket.connected) return toast('Not connected to server yet.', true);
    socket.emit('mv:zone-start');
  };
  const closeMulti = () => {
    pendingCreateCode = '';
    pendingJoinCode = '';
    socket.emit('mv:zone-leave');
    activeServer = null;
    multiModal.classList.add('hidden');
  };
  root.querySelector('#rac3MultiClose').onclick = closeMulti;
  root.querySelector('#rac3SrvCancel').onclick = closeMulti;

  function handleZoneState(z) {
    if (!z || z.gameId !== 'carracing') return;
    activeServer = z;
    if (!multiModal.classList.contains('hidden')) {
      renderServerRoom();
      if (z.phase === 'playing' || z.phase === 'lobby_ready' || z.phase === 'countdown') {
        multiModal.classList.add('hidden');
        hideAll();
        musicManager.stopMenuMusic(550);
        const me = (z.players || []).find((p) => p.sid === socket.id);
        const carId = (me && me.car) || selectedCar;
        const tr = GLB_TRACK_DEFS[z.meta?.track || selectedMap] || GLB_TRACK_DEFS.paris;
        loadingScreen.show({
          title: tr.name,
          subtitle: (VEHICLE_CONFIGS[carId] || VEHICLE_CONFIGS.ferrari).name,
          stage: 'Joining multiplayer grid…',
          progress: 12,
          carId
        });
        launchRace(z);
      }
    }
  }
  socket.on('connect', () => {
    if (!multiModal.classList.contains('hidden')) {
      if (pendingCreateCode) {
        createServerCode(pendingCreateCode);
      } else if (pendingJoinCode) {
        joinServerCode(pendingJoinCode);
      } else if (activeServer && activeServer.code && !activeServer.players?.some((p) => p.sid === socket.id)) {
        joinServerCode(activeServer.code);
      } else {
        renderServerRoom();
      }
    }
  });
  socket.on('connect_error', () => {
    const cs = root.querySelector('#rac3ConnState');
    if (cs) cs.textContent = 'Waking up server (cold start)…';
  });
  socket.on('disconnect', () => {
    const cs = root.querySelector('#rac3ConnState');
    if (cs) cs.textContent = 'Reconnecting…';
  });
  socket.on('mv:zone-update', handleZoneState);
  socket.on('mv:zone-start', handleZoneState);

  return {
    showHome: () => showScreen('home'),
    showMaps: () => { renderMapGrid(); showScreen('maps'); },
    showGarage: openGarage,
    openSettings,
    openServerModal,
    hideAll,
    getSelectedCar,
    setSelectedCar,
    syncSettingsInputs
  };
}

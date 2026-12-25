import { mountCarRacing } from './car-racing.js';
import { createRac3Shell } from './rac3-ui.js';
import { musicManager } from './audio-manager.js';
import { loadingScreen } from './loading-screen.js';

const $ = (id) => document.getElementById(id);
const socket = io({
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1500,
  reconnectionDelayMax: 8000,
  timeout: 20000
});
function lsGet(k, d) {
  try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; }
}
function lsSet(k, v) {
  try { localStorage.setItem(k, String(v)); } catch {}
}

let quality = lsGet('mv.quality', 'medium');
let activeUnmount = null;

function toast(msg, isErr = false) {
  const el = $('mvToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  el.style.borderColor = isErr ? '#ef4444' : 'rgba(250,204,21,0.5)';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

function unmountActive3D() {
  if (activeUnmount) {
    try { activeUnmount(); } catch {}
    activeUnmount = null;
  }
  const wrap = $('mvCanvasWrap');
  const hud = $('mvHud');
  if (wrap) wrap.innerHTML = '';
  if (hud) hud.innerHTML = '';
}

function getProfile() {
  return {
    name: lsGet('oc.name', 'Racer') || 'Racer',
    avatar: '◈',
    skinColor: '#facc15',
    carUpgrades: { engine: 2, turbo: 2, tires: 2 }
  };
}

let rac3Shell = null;

function launchRace(zoneData) {
  unmountActive3D();
  if (rac3Shell) rac3Shell.hideAll();
  musicManager.stopMenuMusic(450);
  $('mvApp').classList.remove('hidden');
  $('mvFinishModal').classList.add('hidden');

  const ctx = {
    socket,
    profile: getProfile(),
    quality,
    zone: zoneData,
    loadingScreen,
    setQuality: (q) => {
      quality = q;
      lsSet('mv.quality', q);
    },
    onSelectCar: (cid) => {
      if (rac3Shell) rac3Shell.setSelectedCar(cid);
    },
    exitToMainMenu: () => {
      socket.emit('mv:zone-leave');
      unmountActive3D();
      loadingScreen.hide();
      $('mvApp').classList.add('hidden');
      if (rac3Shell) rac3Shell.showHome();
      history.replaceState(null, '', '/');
    },
    exitToWorld: () => {
      socket.emit('mv:zone-leave');
      unmountActive3D();
      loadingScreen.hide();
      $('mvApp').classList.add('hidden');
      if (rac3Shell) rac3Shell.showHome();
      history.replaceState(null, '', '/');
    },
    onGameFinish: ({ won, reason }) => {
      const eyebrowEl = $('mvFinEyebrow');
      const titleEl = $('mvFinTitle');
      const descEl = $('mvFinDesc');
      const cleanReason = String(reason || '')
        .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (eyebrowEl) eyebrowEl.textContent = won ? 'RACE RESULTS · 1ST PLACE' : 'RACE RESULTS';
      titleEl.textContent = won ? 'VICTORY' : 'RACE COMPLETE';
      titleEl.style.color = won ? '#facc15' : '#f97316';
      descEl.textContent = cleanReason;
      $('mvFinishModal').classList.remove('hidden');
    }
  };

  try {
    activeUnmount = mountCarRacing($('mvCanvasWrap'), $('mvHud'), ctx);
  } catch (err) {
    loadingScreen.hide();
    toast('3D Error: ' + (err?.message || 'WebGL failed to start'), true);
    $('mvApp').classList.add('hidden');
    if (rac3Shell) rac3Shell.showHome();
  }
}

$('mvFinReturnBtn').onclick = () => {
  $('mvFinishModal').classList.add('hidden');
  socket.emit('mv:zone-leave');
  unmountActive3D();
  loadingScreen.hide();
  $('mvApp').classList.add('hidden');
  if (rac3Shell) rac3Shell.showHome();
  history.replaceState(null, '', '/');
};

rac3Shell = createRac3Shell({
  socket,
  getProfile,
  getQuality: () => quality,
  setQuality: (q) => {
    quality = q;
    lsSet('mv.quality', q);
  },
  launchRace,
  toast,
  shareInvite: (code) => {
    const url = String(code || '').startsWith('http')
      ? code
      : `${location.origin}/?mode=3d&game=carracing&room=${encodeURIComponent(code)}`;
    if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
    toast(`Invite link copied! Room: ${String(code || '').replace(/^.*room=/, '')}`);
  }
});

if (rac3Shell) {
  const params = new URLSearchParams(location.search);
  const roomParam = params.get('room');
  rac3Shell.showHome();
  if (roomParam) rac3Shell.openServerModal('join', roomParam);
}

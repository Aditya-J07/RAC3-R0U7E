/**
 * Shared Audio & Music Playlist Manager for RAC3 R0U7E.
 * Single audio instance shared across Initial Loading, Homepage, Garage,
 * Map Selection, Map Loading, and In-Game Radio ON/OFF.
 */

const LS_MASTER = 'rac3.vol.master';
const LS_SFX = 'rac3.vol.sfx';
const LS_MUSIC = 'rac3.vol.music';

function readVol(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
  } catch {
    return fallback;
  }
}

export const PLAYLIST = [
  { title: 'Tokyo Drift', url: '/assets/music/Tokyo%20Drift.mp3' },
  { title: 'Riders on the Storm', url: '/assets/music/Riders%20on%20the%20Storm.mp3' },
  { title: 'Lose My Mind', url: '/assets/music/Lose%20My%20Mind.mp3' },
  { title: 'Dreamcatcher', url: '/assets/music/Dreamcatcher.mp3' },
  { title: 'Darkside', url: '/assets/music/Darkside.mp3' },
  { title: 'Faded', url: '/assets/music/Faded.mp3' },
  { title: 'In The Summer', url: '/assets/music/In%20The%20Summer.mp3' },
  { title: 'Flower In A Hurricane', url: '/assets/music/Justice%20-%20Flower%20In%20A%20Hurricane%5D.mp3' },
  { title: 'The Night Begins to Shine', url: '/assets/music/The%20Night%20Begins%20to%20shine.mp3' }
];

const vols = {
  master: readVol(LS_MASTER, 0.85),
  sfx: readVol(LS_SFX, 0.85),
  music: readVol(LS_MUSIC, 0.55)
};

const listeners = new Set();

export function getAudioVolumes() {
  return { ...vols };
}

export function getEffectiveSfxGain() {
  return vols.master * vols.sfx;
}

export function getEffectiveMusicGain() {
  return vols.master * vols.music;
}

export function setAudioVolumes(partial = {}) {
  if (typeof partial.master === 'number' && Number.isFinite(partial.master)) {
    vols.master = Math.max(0, Math.min(1, partial.master));
    try { localStorage.setItem(LS_MASTER, String(vols.master)); } catch {}
  }
  if (typeof partial.sfx === 'number' && Number.isFinite(partial.sfx)) {
    vols.sfx = Math.max(0, Math.min(1, partial.sfx));
    try { localStorage.setItem(LS_SFX, String(vols.sfx)); } catch {}
  }
  if (typeof partial.music === 'number' && Number.isFinite(partial.music)) {
    vols.music = Math.max(0, Math.min(1, partial.music));
    try { localStorage.setItem(LS_MUSIC, String(vols.music)); } catch {}
  }
  musicManager.syncVolume();
  listeners.forEach((fn) => {
    try { fn(getAudioVolumes()); } catch {}
  });
}

export function onAudioVolumeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

class SharedMusicManager {
  constructor() {
    this.decks = [this._makeDeck(), this._makeDeck()];
    this.activeIdx = 0;
    this.bag = [];
    this.lastTrackIdx = -1;
    this.trackIdx = this._nextShuffleIndex();
    this.mode = 'stopped'; // 'stopped' | 'menu' | 'radio'
    this.wantPlaying = false;
    this.userPaused = false;
    this.crossfading = false;
    this.fadeMultiplier = 1;
    this.fadeAnim = null;
    this._unlocked = false;

    const unlock = () => {
      this._unlocked = true;
      if (this.wantPlaying && this.decks[this.activeIdx].paused) {
        this._resumeActive();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
    }
  }

  _makeDeck() {
    const a = new Audio();
    a.preload = 'auto';
    a.loop = false;
    a.volume = 0;
    a.addEventListener('timeupdate', () => {
      if (a !== this.decks[this.activeIdx] || !this.wantPlaying || this.crossfading) return;
      if (Number.isFinite(a.duration) && a.duration > 3 && (a.duration - a.currentTime) <= 1.6) {
        this._advanceTrack(true);
      }
    });
    a.addEventListener('ended', () => {
      if (a !== this.decks[this.activeIdx] || !this.wantPlaying || this.crossfading) return;
      this._advanceTrack(false);
    });
    return a;
  }

  _refillBag() {
    this.bag = PLAYLIST.map((_, i) => i);
    for (let i = this.bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = this.bag[i];
      this.bag[i] = this.bag[j];
      this.bag[j] = tmp;
    }
    // Avoid immediate repeat across shuffle-bag boundaries
    if (this.bag.length > 1 && this.bag[this.bag.length - 1] === this.lastTrackIdx) {
      const first = this.bag[0];
      this.bag[0] = this.bag[this.bag.length - 1];
      this.bag[this.bag.length - 1] = first;
    }
  }

  _nextShuffleIndex() {
    if (!PLAYLIST.length) return 0;
    if (!this.bag.length) this._refillBag();
    const next = this.bag.pop();
    this.lastTrackIdx = next;
    return next;
  }

  _targetVol() {
    return Math.max(0, Math.min(1, getEffectiveMusicGain() * this.fadeMultiplier));
  }

  syncVolume() {
    const active = this.decks[this.activeIdx];
    if (active && !this.crossfading) {
      active.volume = this._targetVol();
    }
  }

  _resumeActive() {
    const active = this.decks[this.activeIdx];
    if (!active.src) {
      active.src = PLAYLIST[this.trackIdx].url;
    }
    active.volume = this._targetVol();
    active.play().catch(() => {});
  }

  startMenuMusic(force = false) {
    if (force) this.userPaused = false;
    if (this.userPaused) return;
    if (this.mode === 'menu' && this.wantPlaying) {
      if (this.decks[this.activeIdx].paused) this._resumeActive();
      return;
    }
    this.mode = 'menu';
    this.wantPlaying = true;
    this._cancelFade();
    this.fadeMultiplier = 1;
    const active = this.decks[this.activeIdx];
    if (!active.src || active.paused) {
      this._resumeActive();
    } else {
      this.syncVolume();
    }
  }

  pauseMenuMusic(fadeMs = 300) {
    this.userPaused = true;
    this.mode = 'stopped';
    this.fadeOutAndStop(fadeMs);
  }

  stopMenuMusic(fadeMs = 550) {
    if (this.mode !== 'menu' && !this.wantPlaying) return;
    this.mode = 'stopped';
    this.fadeOutAndStop(fadeMs);
  }

  setRadioEnabled(on) {
    if (on) {
      this.mode = 'radio';
      this.wantPlaying = true;
      this._cancelFade();
      this.fadeMultiplier = 0;
      this._resumeActive();
      this._animateFade(0, 1, 500);
    } else {
      this.mode = 'stopped';
      this.fadeOutAndStop(450);
    }
    return Boolean(on);
  }

  fadeOutAndStop(fadeMs = 450) {
    this.wantPlaying = false;
    this.crossfading = false;
    const active = this.decks[this.activeIdx];
    const startMult = this.fadeMultiplier;
    if (!active || active.paused || fadeMs <= 0) {
      this.decks.forEach((d) => { try { d.pause(); } catch {} d.volume = 0; });
      this.fadeMultiplier = 1;
      return;
    }
    this._animateFade(startMult, 0, fadeMs, () => {
      if (!this.wantPlaying) {
        this.decks.forEach((d) => { try { d.pause(); } catch {} d.volume = 0; });
        this.fadeMultiplier = 1;
      }
    });
  }

  _cancelFade() {
    if (this.fadeAnim) {
      cancelAnimationFrame(this.fadeAnim);
      this.fadeAnim = null;
    }
  }

  _animateFade(from, to, durMs, onDone = null) {
    this._cancelFade();
    const t0 = performance.now();
    const step = (now) => {
      const u = Math.min(1, (now - t0) / Math.max(1, durMs));
      this.fadeMultiplier = from + (to - from) * u;
      if (!this.crossfading) {
        this.decks[this.activeIdx].volume = this._targetVol();
      }
      if (u < 1) {
        this.fadeAnim = requestAnimationFrame(step);
      } else {
        this.fadeAnim = null;
        if (onDone) onDone();
      }
    };
    this.fadeAnim = requestAnimationFrame(step);
  }

  _advanceTrack(crossfade = true) {
    if (!this.wantPlaying) return;
    const curDeck = this.decks[this.activeIdx];
    const nextIdx = 1 - this.activeIdx;
    const nextDeck = this.decks[nextIdx];
    this.trackIdx = this._nextShuffleIndex();
    nextDeck.src = PLAYLIST[this.trackIdx].url;
    nextDeck.currentTime = 0;
    nextDeck.volume = 0;
    this.activeIdx = nextIdx;

    const target = this._targetVol();
    if (!crossfade) {
      try { curDeck.pause(); } catch {}
      nextDeck.volume = target;
      nextDeck.play().catch(() => {});
      return;
    }

    this.crossfading = true;
    nextDeck.play().catch(() => {});
    const t0 = performance.now();
    const dur = 1400;
    const curStartVol = curDeck.volume;
    const step = (now) => {
      const u = Math.min(1, (now - t0) / dur);
      const tVol = this._targetVol();
      curDeck.volume = Math.max(0, curStartVol * (1 - u));
      nextDeck.volume = Math.max(0, tVol * u);
      if (u < 1 && this.crossfading) {
        requestAnimationFrame(step);
      } else {
        this.crossfading = false;
        try { curDeck.pause(); } catch {}
        curDeck.volume = 0;
        nextDeck.volume = this._targetVol();
      }
    };
    requestAnimationFrame(step);
  }

  getState() {
    return {
      mode: this.mode,
      playing: this.wantPlaying,
      userPaused: this.userPaused,
      trackIndex: this.trackIdx,
      trackTitle: PLAYLIST[this.trackIdx]?.title || '',
      playlistLength: PLAYLIST.length,
      bagRemaining: this.bag.length,
      activeDeckPaused: this.decks[this.activeIdx]?.paused ?? true
    };
  }
}

export const musicManager = new SharedMusicManager();

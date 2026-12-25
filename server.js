'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 32e3,
  pingInterval: 25000,
  pingTimeout: 60000,
  perMessageDeflate: false,
  transports: ['websocket', 'polling']
});

const HEAVY_ASSET_RE = /\.(glb|gltf|mp3|wav|ogg|png|jpe?g|webp|woff2?|ttf|wasm|svg)$/i;
function setStaticHeaders(res, filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.glb')) {
    res.setHeader('Content-Type', 'model/gltf-binary');
  } else if (lower.endsWith('.wasm')) {
    res.setHeader('Content-Type', 'application/wasm');
  }
  if (HEAVY_ASSET_RE.test(lower)) {
    res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  } else if (lower.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Lightweight zero-dependency anti-bot & flood protection
const MAX_ROOMS = 50;
const MAX_SOCKETS_PER_IP = 10;
const rateBuckets = new Map();
const ipSocketCounts = new Map();

function getReqIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}
function getSocketIp(socket) {
  const xff = socket.handshake?.headers?.['x-forwarded-for'];
  if (xff) {
    const parts = String(xff).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].slice(0, 64);
  }
  return String(socket.conn?.remoteAddress || socket.handshake?.address || 'unknown').slice(0, 64);
}
function hitLimit(key, maxHits, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start >= windowMs) {
    b = { count: 1, start: now };
    rateBuckets.set(key, b);
    return false;
  }
  b.count++;
  return b.count > maxHits;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets.entries()) {
    if (now - b.start > 120000) rateBuckets.delete(k);
  }
}, 60000).unref();

app.use((req, res, next) => {
  if (req.url.length > 512) return res.status(414).end();
  if (req.path === '/health') return next();
  const ip = getReqIp(req);
  const isStatic = req.path.startsWith('/assets/') || req.path.startsWith('/vendor/') || req.path.startsWith('/js/') || req.path.startsWith('/css/');
  const limit = isStatic ? 450 : 80;
  if (hitLimit(`http:${isStatic ? 's' : 'p'}:${ip}`, limit, 60000)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).send('Too many requests. Please try again shortly.');
  }
  next();
});

app.use(express.json({ limit: '16kb' }));
const staticOpts = { setHeaders: setStaticHeaders, etag: true, lastModified: true };
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three', 'build'), staticOpts));
app.use('/vendor/three-jsm', express.static(path.join(__dirname, 'node_modules', 'three', 'examples', 'jsm'), staticOpts));
app.use('/vendor/rapier', express.static(path.join(__dirname, 'node_modules', '@dimforge', 'rapier3d-compat', 'dist'), staticOpts));
app.use(express.static(path.join(__dirname, 'public'), staticOpts));

const zones = new Map();
let SERVER_COURSES = null;
const coursesReady = (async () => {
  try {
    const [{ RACE_ROUTES }, { BASIC_TRACK_ROUTES, selectSeededBarcelonaCandidates }] = await Promise.all([
      import('./public/js/world/race-routes.js'),
      import('./public/js/world/track-routes-basic.js')
    ]);
    const buildOrderedCheckpoints = (cps) => [...cps.slice(1), cps[0]].map((c) => ({
      x: c.x, z: c.z, radius: Math.max(24, ((c.gateW || 24) * 0.5) + 6)
    }));
    const la = BASIC_TRACK_ROUTES.la;
    const laCheckpoints = la.gateIndices
      .filter((i) => i < la.raw.length)
      .map((i) => ({ x: la.raw[i].x, z: la.raw[i].z, radius: 28 }))
      .concat([{ x: la.raw[0].x, z: la.raw[0].z, radius: 32 }]);
    SERVER_COURSES = {
      paris: { mode: 'route', checkpoints: buildOrderedCheckpoints(RACE_ROUTES.paris.checkpoints), spawn: RACE_ROUTES.paris.checkpoints[0] },
      tokyo: { mode: 'route', checkpoints: buildOrderedCheckpoints(RACE_ROUTES.tokyo.checkpoints), spawn: RACE_ROUTES.tokyo.checkpoints[0] },
      la: { mode: 'route', checkpoints: laCheckpoints, spawn: la.raw[0] },
      alps: { mode: 'loop', route: BASIC_TRACK_ROUTES.alps.raw, spawn: BASIC_TRACK_ROUTES.alps.raw[0] },
      tahiti: { mode: 'loop', route: BASIC_TRACK_ROUTES.tahiti.raw, spawn: BASIC_TRACK_ROUTES.tahiti.raw[0] },
      barcelona: {
        mode: 'random10',
        spawn: RACE_ROUTES.barcelona.start,
        buildForSeed: (seed) => selectSeededBarcelonaCandidates(RACE_ROUTES.barcelona.candidates, seed)
          .map((c) => ({ x: c.x, z: c.z, radius: Math.max(24, ((c.gateW || 24) * 0.5) + 6) }))
      }
    };
  } catch (err) {
    console.error('Failed to load server course verification data:', err);
  }
})();

function distPointToSeg2D(px, pz, ax, az, bx, bz) {
  const vx = bx - ax, vz = bz - az;
  const wx = px - ax, wz = pz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq <= 0.0001) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, (wx * vx + wz * vz) / lenSq));
  return Math.hypot(px - (ax + t * vx), pz - (az + t * vz));
}

function getZoneCourse(z) {
  if (!SERVER_COURSES || !z || !z.meta) return null;
  const tr = z.meta.track;
  const base = SERVER_COURSES[tr];
  if (!base) return null;
  if (tr === 'barcelona') {
    if (!z._barcCourse || z._barcCourseSeed !== z.meta.barcSeed) {
      z._barcCourseSeed = z.meta.barcSeed;
      z._barcCourse = {
        mode: 'random10',
        spawn: base.spawn,
        checkpoints: base.buildForSeed(z.meta.barcSeed)
      };
    }
    return z._barcCourse;
  }
  return base;
}

function resetPlayerCourseProgress(pl) {
  pl.ready = false;
  pl.finished = false;
  pl.finishTime = null;
  pl.lap = 1;
  pl.cpIndex = 0;
  pl.loopVisited = new Set([0]);
  pl._lastPos = null;
  pl._lastPosAt = 0;
  pl._courseDone = false;
}

function updatePlayerCourseProgress(z, pl, x, zPos, now) {
  if (!Number.isFinite(x) || !Number.isFinite(zPos)) return false;
  const course = getZoneCourse(z);
  if (!course) return false;

  const prev = pl._lastPos;
  const prevAt = pl._lastPosAt || z.meta.raceStartAt || now;
  const sp = course.spawn || { x, z: zPos };
  const distToSpawn = Math.hypot(x - sp.x, zPos - sp.z);
  if (!prev) {
    // Allow first position anchor near the starting grid without skipping forward across gates
    if (distToSpawn > 85) return false;
    pl._lastPos = { x, z: zPos };
    pl._lastPosAt = now;
    return false;
  }

  const dtSec = Math.max(0.04, (now - prevAt) / 1000);
  const stepDist = Math.hypot(x - prev.x, zPos - prev.z);
  const maxStep = Math.max(48, dtSec * 160);
  if (stepDist > maxStep) {
    // Only re-anchor without progress if player explicitly reset back to starting grid
    if (distToSpawn <= 28) {
      pl._lastPos = { x, z: zPos };
      pl._lastPosAt = now;
    }
    return false;
  }

  pl._lastPos = { x, z: zPos };
  pl._lastPosAt = now;
  const reqLaps = course.mode === 'random10' ? 1 : (z.meta.laps || 1);
  let lapChanged = false;

  if (course.mode === 'loop' && Array.isArray(course.route) && course.route.length > 3) {
    let nearI = 0, bestD2 = Infinity;
    for (let i = 0; i < course.route.length; i++) {
      const rp = course.route[i];
      const dx = x - rp.x, dz = zPos - rp.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; nearI = i; }
    }
    if (bestD2 <= 95 * 95) {
      const quarter = Math.min(3, Math.floor((nearI / course.route.length) * 4));
      if (!pl.loopVisited) pl.loopVisited = new Set([0]);
      pl.loopVisited.add(quarter);
    }
    if (pl.loopVisited && pl.loopVisited.size >= 3 && distPointToSeg2D(sp.x, sp.z, prev.x, prev.z, x, zPos) <= 44) {
      pl.loopVisited.clear();
      pl.loopVisited.add(0);
      pl.lap = Math.min(reqLaps + 1, (pl.lap || 1) + 1);
      lapChanged = true;
      if (pl.lap > reqLaps) pl._courseDone = true;
    }
  } else if (Array.isArray(course.checkpoints) && course.checkpoints.length) {
    // Advance sequentially; permit up to 2 closely spaced gates on one fast segment if needed
    for (let pass = 0; pass < 2; pass++) {
      const gate = course.checkpoints[pl.cpIndex || 0];
      if (!gate) break;
      const dGate = distPointToSeg2D(gate.x, gate.z, prev.x, prev.z, x, zPos);
      if (dGate > (gate.radius || 28)) break;
      pl.cpIndex = (pl.cpIndex || 0) + 1;
      if (course.mode === 'random10') {
        if (pl.cpIndex >= course.checkpoints.length) {
          pl._courseDone = true;
          break;
        }
      } else if (pl.cpIndex >= course.checkpoints.length) {
        pl.cpIndex = 0;
        pl.lap = Math.min(reqLaps + 1, (pl.lap || 1) + 1);
        lapChanged = true;
        if (pl.lap > reqLaps) {
          pl._courseDone = true;
          break;
        }
      }
    }
  }
  return lapChanged;
}
const VALID_CARS = new Set([
  'jesko', 'veyron', 'aventador', 'ferrari', 'amg2020', 'r8',
  'bmwm4', 'bmw', 'supra', 'skyline', 'challenger', 'nano', 'cybertruck'
]);
const VALID_TRACKS = new Set(['paris', 'barcelona', 'tokyo', 'la', 'tahiti', 'alps']);
function cleanCode(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32); }
function cleanName(v) { return String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) || 'Racer'; }
function uniquePlayerName(z, desired, excludeSid = null) {
  const base = cleanName(desired);
  const used = new Set((z && z.players ? z.players : []).filter((p) => p.sid !== excludeSid).map((p) => String(p.name || '').toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; n <= 99; n++) {
    const cand = `${base.slice(0, 16)} #${n}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${base.slice(0, 15)} #${Math.floor(100 + Math.random() * 900)}`;
}
function cleanCar(v, fallback = 'ferrari') { const s = String(v || '').trim(); return VALID_CARS.has(s) ? s : fallback; }
function cleanTrack(v, fallback = 'paris') { const s = String(v || '').trim(); return VALID_TRACKS.has(s) ? s : fallback; }

function zoneSummary(z) {
  return {
    code: z.code,
    gameId: 'carracing',
    hostSid: z.hostSid,
    phase: z.phase,
    players: z.players.map((p, idx) => ({
      sid: p.sid, name: p.name, avatar: p.avatar, skinColor: p.skinColor,
      ready: Boolean(p.ready), finished: Boolean(p.finished), finishTime: p.finishTime || null,
      gridSlot: idx, car: p.car, lap: p.lap, lapsVote: p.lapsVote, trackVote: p.trackVote, driftScore: p.driftScore
    })),
    meta: z.meta ? { ...z.meta } : {}
  };
}

function leaveZone(socket) {
  const code = socket.data.mvZone;
  if (!code) return;
  socket.data.mvZone = null;
  socket.leave('mvz:' + code);
  const z = zones.get(code);
  if (!z) return;
  z.players = z.players.filter((p) => p.sid !== socket.id);
  if (z.players.length === 0) {
    if (z._countdownTimer) { clearTimeout(z._countdownTimer); z._countdownTimer = null; }
    zones.delete(code);
    return;
  }
  z.lastActivity = Date.now();
  if (z.hostSid === socket.id) z.hostSid = z.players[0].sid;
  io.to('mvz:' + code).emit('mv:zone-update', zoneSummary(z));
}

function round3(n) { return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0; }

// Periodic sweep for stale/empty rooms to keep memory flat on free-tier 512 MB RAM
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [code, z] of zones.entries()) {
    if (!z.players.length || (z.lastActivity && z.lastActivity < cutoff)) {
      if (z._countdownTimer) clearTimeout(z._countdownTimer);
      zones.delete(code);
    }
  }
}, 120000).unref();

io.use((socket, next) => {
  const origin = socket.handshake?.headers?.origin;
  const host = socket.handshake?.headers?.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost && originHost !== host) {
        return next(new Error('Origin not allowed'));
      }
    } catch {
      return next(new Error('Invalid origin'));
    }
  }
  const ip = getSocketIp(socket);
  if (hitLimit(`sconn:${ip}`, 20, 60000)) {
    return next(new Error('Too many connection attempts'));
  }
  const active = ipSocketCounts.get(ip) || 0;
  if (active >= MAX_SOCKETS_PER_IP) {
    return next(new Error('Too many open connections'));
  }
  socket.data.clientIp = ip;
  next();
});

io.on('connection', (socket) => {
  const ip = socket.data.clientIp || getSocketIp(socket);
  ipSocketCounts.set(ip, (ipSocketCounts.get(ip) || 0) + 1);
  let lastStateAt = 0;

  socket.on('mv:zone-create', (p, ack) => {
    p = p || {};
    if (zones.size >= MAX_ROOMS) {
      return typeof ack === 'function' && ack({ error: 'Server is busy. Please try again shortly.' });
    }
    if (hitLimit(`create:${ip}`, 6, 60000)) {
      return typeof ack === 'function' && ack({ error: 'Creating rooms too fast. Wait a moment.' });
    }
    const requested = cleanCode(p.code);
    if (requested && zones.has(requested)) {
      return typeof ack === 'function' && ack({ error: 'Room code already in use. Choose another or join it.' });
    }
    let code = requested;
    if (!code) {
      do { code = crypto.randomBytes(3).toString('hex'); } while (zones.has(code));
    }
    leaveZone(socket);
    const track = cleanTrack(p.track, 'paris');
    const laps = Math.max(1, Math.min(10, Number(p.laps) || 3));
    const z = {
      code,
      gameId: 'carracing',
      hostSid: socket.id,
      phase: 'lobby',
      lastActivity: Date.now(),
      _countdownTimer: null,
      players: [{
        sid: socket.id,
        name: cleanName(p.name),
        avatar: '◈',
        skinColor: '#facc15',
        ready: false,
        finished: false,
        car: cleanCar(p.car, 'ferrari'),
        lap: 1,
        lapsVote: laps,
        trackVote: track,
        driftScore: 0
      }],
      meta: {
        track,
        laps,
        barcSeed: Math.floor(Math.random() * 2147483645) + 1
      }
    };
    zones.set(code, z);
    socket.data.mvZone = code;
    socket.join('mvz:' + code);
    if (typeof ack === 'function') ack({ ok: true, zone: zoneSummary(z) });
    io.to('mvz:' + code).emit('mv:zone-update', zoneSummary(z));
  });

  socket.on('mv:zone-join', (p, ack) => {
    p = p || {};
    if (hitLimit(`join:${ip}`, 20, 60000)) {
      return typeof ack === 'function' && ack({ error: 'Too many join attempts. Wait a moment.' });
    }
    const code = cleanCode(p.code);
    const z = zones.get(code);
    if (!z) return typeof ack === 'function' && ack({ error: 'Server code not found.' });
    if (z.phase !== 'lobby' && z.phase !== 'lobby_ready') {
      return typeof ack === 'function' && ack({ error: 'Race has already started.' });
    }
    if (z.players.length >= 4) return typeof ack === 'function' && ack({ error: 'Server is full.' });
    leaveZone(socket);
    z.players.push({
      sid: socket.id,
      name: uniquePlayerName(z, p.name, socket.id),
      avatar: '◈',
      skinColor: '#38bdf8',
      ready: false,
      finished: false,
      car: cleanCar(p.car, 'bmw'),
      lap: 1,
      lapsVote: z.meta.laps || 3,
      trackVote: z.meta.track || 'paris',
      driftScore: 0
    });
    socket.data.mvZone = code;
    socket.join('mvz:' + code);
    if (typeof ack === 'function') ack({ ok: true, zone: zoneSummary(z) });
    io.to('mvz:' + code).emit('mv:zone-update', zoneSummary(z));
  });

  socket.on('mv:zone-config', (p) => {
    p = p || {};
    if (hitLimit(`zcfg:${socket.id}`, 20, 5000)) return;
    const z = zones.get(socket.data.mvZone);
    if (!z || (z.phase !== 'lobby' && z.phase !== 'lobby_ready')) return;
    const pl = z.players.find((x) => x.sid === socket.id);
    if (!pl) return;
    if (p.name) pl.name = uniquePlayerName(z, p.name, socket.id);
    if (p.car) pl.car = cleanCar(p.car, pl.car);
    if (p.track) {
      const tr = cleanTrack(p.track, pl.trackVote);
      pl.trackVote = tr;
      if (socket.id === z.hostSid) z.meta.track = tr;
    }
    if (p.laps) {
      const l = Math.max(1, Math.min(10, Number(p.laps) || 3));
      pl.lapsVote = l;
      if (socket.id === z.hostSid) z.meta.laps = l;
    }
    z.lastActivity = Date.now();
    io.to('mvz:' + z.code).emit('mv:zone-update', zoneSummary(z));
  });

  socket.on('mv:zone-start', () => {
    const z = zones.get(socket.data.mvZone);
    if (!z || z.hostSid !== socket.id || z.phase !== 'lobby') return;
    z.phase = 'lobby_ready';
    z.players.forEach((pl) => resetPlayerCourseProgress(pl));
    z.meta.barcSeed = Math.floor(Math.random() * 2147483645) + 1;
    io.to('mvz:' + z.code).emit('mv:zone-start', zoneSummary(z));
  });

  socket.on('mv:zone-ready', (p) => {
    if (hitLimit(`zrdy:${socket.id}`, 12, 5000)) return;
    const z = zones.get(socket.data.mvZone);
    if (!z || z.phase !== 'lobby_ready') return;
    const pl = z.players.find((x) => x.sid === socket.id);
    if (!pl) return;
    pl.ready = p && typeof p.ready === 'boolean' ? p.ready : !pl.ready;
    io.to('mvz:' + z.code).emit('mv:zone-update', zoneSummary(z));
    if (z.phase === 'lobby_ready' && z.players.length >= 1 && z.players.every((x) => x.ready)) {
      z.phase = 'countdown';
      z.lastActivity = Date.now();
      z.meta.countdownMs = 3400;
      z.meta.raceStartAt = Date.now() + 3400;
      z.meta.barcSeed = Math.floor(Math.random() * 2147483645) + 1;
      z.players.forEach((x) => {
        x.finished = false;
        x.finishTime = null;
        x.lap = 1;
        x.cpIndex = 0;
        x.loopVisited = new Set([0]);
        x._lastPos = null;
        x._lastPosAt = z.meta.raceStartAt;
        x._courseDone = false;
      });
      io.to('mvz:' + z.code).emit('mv:zone-race-start', zoneSummary(z));
      if (z._countdownTimer) clearTimeout(z._countdownTimer);
      z._countdownTimer = setTimeout(() => {
        z._countdownTimer = null;
        if (zones.get(z.code) === z && z.phase === 'countdown') {
          z.phase = 'playing';
          io.to('mvz:' + z.code).emit('mv:zone-update', zoneSummary(z));
        }
      }, 3400);
    }
  });

  socket.on('mv:state', (st) => {
    const now = Date.now();
    const code = socket.data.mvZone;
    if (!code || !st || typeof st !== 'object') return;
    const z = zones.get(code);
    if (!z) return;
    z.lastActivity = now;

    if (z.phase === 'playing') {
      const pl = z.players.find((x) => x.sid === socket.id);
      if (pl && !pl.finished) {
        const lapChanged = updatePlayerCourseProgress(z, pl, Number(st.x), Number(st.z), now);
        if (lapChanged) io.to('mvz:' + z.code).emit('mv:zone-update', zoneSummary(z));
      }
    }

    if (now - lastStateAt < 35) return;
    lastStateAt = now;
    const plCur = z.players.find((x) => x.sid === socket.id);
    socket.to('mvz:' + code).emit('mv:peer-state', {
      sid: socket.id,
      x: round3(st.x),
      y: round3(st.y),
      z: round3(st.z),
      qx: round3(st.qx),
      qy: round3(st.qy),
      qz: round3(st.qz),
      qw: Number.isFinite(st.qw) ? round3(st.qw) : 1,
      yaw: round3(st.yaw),
      steer: round3(st.steer),
      speed: round3(st.speed),
      lap: (plCur && plCur.lap) || 1,
      driftScore: Math.round(Number(st.driftScore) || 0),
      finished: Boolean(plCur && plCur.finished)
    });
  });

  // Room-scoped WebRTC signaling for low-latency P2P voice chat (never mixed with mv:state)
  function relayRtc(eventName, payload) {
    if (hitLimit(`rtc:${socket.id}`, 60, 2000)) return;
    const code = socket.data.mvZone;
    if (!code || !payload || !payload.to) return;
    const target = io.sockets.sockets.get(String(payload.to));
    if (!target || target.data.mvZone !== code) return;
    target.emit(eventName, { ...payload, from: socket.id });
  }
  socket.on('mv:rtc-offer', (p) => relayRtc('mv:rtc-offer', p));
  socket.on('mv:rtc-answer', (p) => relayRtc('mv:rtc-answer', p));
  socket.on('mv:rtc-ice', (p) => relayRtc('mv:rtc-ice', p));
  socket.on('mv:rtc-ready', (p) => relayRtc('mv:rtc-ready', p));
  socket.on('mv:rtc-mic', (p) => {
    const code = socket.data.mvZone;
    if (!code) return;
    socket.to('mvz:' + code).emit('mv:rtc-mic', { sid: socket.id, muted: Boolean(p && p.muted) });
  });

  socket.on('mv:zone-event', (ev) => {
    const z = zones.get(socket.data.mvZone);
    if (!z || z.phase !== 'playing') return;
    const pl = z.players.find((x) => x.sid === socket.id);
    if (!pl) return;
    const now = Date.now();
    if (ev && (ev.type === 'win' || ev.type === 'finish')) {
      if (pl.finished) return;
      const elapsedMs = now - (z.meta.raceStartAt || 0);
      if (elapsedMs < 5000) return;
      if (!pl._courseDone) return;
      pl.finished = true;
      pl.finishTime = Math.round(((now - (z.meta.raceStartAt || now)) / 1000) * 100) / 100;
      if (Number.isFinite(Number(ev.driftScore))) pl.driftScore = Math.max(0, Math.round(Number(ev.driftScore)));
      if (!z.meta.winner) z.meta.winner = pl.name || 'Winner';
      if (z.players.every((x) => x.finished)) {
        z.phase = 'finished';
      }
      z.lastActivity = now;
      io.to('mvz:' + z.code).emit('mv:zone-update', zoneSummary(z));
    }
  });

  socket.on('mv:zone-leave', () => leaveZone(socket));
  socket.on('disconnect', () => {
    leaveZone(socket);
    const cur = ipSocketCounts.get(ip) || 1;
    if (cur <= 1) ipSocketCounts.delete(ip);
    else ipSocketCounts.set(ip, cur - 1);
  });
});

app.get('/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, rooms: zones.size });
});
app.use(['/assets', '/vendor', '/js', '/css'], (req, res) => res.status(404).end());
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

coursesReady.then(() => {
  server.listen(PORT, () => console.log(`RAC3 R0U7E standalone server running on port ${PORT}`));
});

function shutdown() {
  io.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

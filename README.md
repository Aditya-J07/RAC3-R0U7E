# RAC3 R0U7E

**RAC3 R0U7E** is a 3D WebGL & Rapier3D simcade racing game featuring solo time trials, AI opponents (Normal & Try Hard), ghost runs, a 3D interactive garage, and real-time online multiplayer with WebRTC voice chat.

---

## Architecture & How It Works

```
rac3-r0u7e/
├── server.js                    # Express static server, Socket.IO room manager & WebRTC signaling
├── package.json                 # Node.js >=18 dependencies (express, socket.io, three, rapier3d-compat)
└── public/
    ├── index.html               # Single-page shell & ES module import map (/vendor/three, /vendor/rapier)
    ├── favicon.svg              # SVG app icon
    ├── css/style.css            # Carbon/gold UI theme, HUD gauges, modals & responsive layout
    ├── assets/                  # Optimized GLB cars/tracks, textures, HUD dials, fonts, SFX & music
    └── js/world/
        ├── standalone-app.js    # Bootstraps Socket.IO client, shell UI & race mounting
        ├── rac3-ui.js           # Home 3D backdrop, Map Selection, Settings & Multiplayer room modals
        ├── garage.js            # 3D Garage showroom (orbit controls clamped inside bay, preloading)
        ├── loading-screen.js    # Shared 3D showroom loading screen with live speedometer dial
        ├── car-racing.js        # Main game loop, HUD, camera (chase/front/spectator), VFX, WebRTC voice
        ├── physics-world.js     # Rapier3D WASM vehicle physics, raycast suspension, terrain & barriers
        ├── vehicle-configs.js   # 13 vehicle specs, RPM torque curves, gearboxes, tires & surface grip
        ├── glb-tracks.js        # Track loader, spatial grids, minimap generator & surface tagging
        ├── race-routes.js       # Circuit routes, checkpoints & spawn definitions
        ├── ai-bot.js            # AI driver controller (Normal & Try Hard difficulties)
        ├── ai-nav-data.js       # Precomputed AI racing lines & braking zones
        ├── ai-nav-debug.js      # F7 AI navigation debug visualizer
        ├── ghost-recorder.js    # LocalStorage best-run ghost recorder & interpolation
        ├── unlock-progress.js   # Try Hard 6-map progression to unlock Koenigsegg Jesko Carbon
        ├── audio-manager.js     # Menu music & in-race radio playlist manager
        └── three-helpers.js     # Shared GLTF loader/cache, showroom materials, car audio synthesizer
```

### Core Systems
1. **3D Rendering (`Three.js`):**
   - Uses ES modules served directly from `/vendor/three` and `/vendor/three-jsm`.
   - Includes a custom speed-based radial motion blur post-processing shader (`renderWithSpeedBlur`) with ACES Filmic tone mapping and a center protection mask so the car and road stay sharp.
2. **Vehicle Physics (`@dimforge/rapier3d-compat`):**
   - Runs a fixed `60 Hz` Rapier3D simulation with per-wheel raycast suspension, 6-point RPM torque curves, longitudinal/lateral tire slip, weight transfer, and surface-specific grip (`dry_asphalt`, `cold_asphalt` on Alps, `snow`, `gravel`, `dirt` on Tahiti).
3. **Multiplayer & Voice Chat (`Socket.IO` + `WebRTC`):**
   - **Room Management (`server.js`):** In-memory room map (`zones`) supporting up to 4 players per room (`mv:zone-create`, `mv:zone-join`, `mv:zone-config`, `mv:zone-start`, `mv:zone-ready`, `mv:zone-event`).
   - **Synchronized Race Start:** When all connected players click **READY**, the server broadcasts `mv:zone-race-start` with a shared timestamp, triggering a synchronized `RACE STARTING! -> 3 -> 2 -> 1` countdown, screen fade, grid placement, and simultaneous launch.
   - **Vehicle Sync:** Clients emit compact, 3-decimal-rounded state packets (`mv:state`) at ~15 Hz while moving (throttled to 1 Hz when idle) with smooth position `lerp`, quaternion `slerp`, and wheel spin/steering animation.
   - **Spectator Mode:** Finishing all laps in a multiplayer race switches the player into Spectator Mode to watch remaining active drivers (`PREV` / `NEXT` or `A`/`D` / `←`/`→`).
   - **WebRTC Mesh Voice Chat:** Uses room-scoped Socket.IO signaling (`mv:rtc-offer`, `mv:rtc-answer`, `mv:rtc-ice`, `mv:rtc-mic`) to establish direct peer-to-peer audio streams without routing voice audio through game-state packets.

---

## Controls

| Key | Action |
| --- | --- |
| `W` / `↑` | Accelerate |
| `S` / `↓` | Brake / Reverse |
| `A` / `D` or `←` / `→` | Steer (or switch spectator target after finishing) |
| `Space` | Handbrake / Drift |
| `Shift` | Nitro Boost |
| `E` / `Q` | Manual Shift Up / Down |
| `C` | Change Camera Perspective (Rear Chase / Front View) |
| `B` / `Backspace` | Hold to Rewind |
| `R` / `M` / `H` | Radio / Mute All / Horn |
| `Esc` | Pause Menu |

---

## Local Setup

```bash
npm install
npm start
```

Open `http://localhost:3000`.

---

## Render Free-Tier Deployment

This repository is tuned for Render's Free Web Service tier (512 MB RAM, ~0.1 shared vCPU, 15-minute idle spin-down, 5 GB/month outbound bandwidth):

1. Push the repository to GitHub (all individual files are under GitHub's 100 MB limit).
2. Create a **New Web Service** on Render pointing to the repo:
   - **Environment:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
3. Render automatically injects `PORT` and enables WebSocket upgrades over HTTPS (`wss://`).

---

## Credits

### 3D Car Models (`public/assets/racing/cars/`)
- **Koenigsegg Jesko Carbon**, **Bugatti Veyron**, **Lamborghini Aventador LP700-4**, **Ferrari F8 Tributo**, **Mercedes-AMG GT3 '20**, **Audi R8 LB-Works**, **BMW M4 GT3**, **BMW M3 GT2**, **Toyota Supra Tamon**, **Nissan Skyline R34**, **Dodge Challenger**, **Tata Nano**, **Tesla Cybertruck** — Community 3D automotive models (optimized for WebGL/GLB).
- **Traffic / Utility Pack (`ambulance`, `firetruck`, `hatchback-sports`, `police`, `race`, `race-future`, `sedan`, `sedan-sports`, `suv`, `suv-luxury`, `taxi`, `truck`, `van`, `raceCar*`)** — [Kenney Car Kit](https://kenney.nl/assets/car-kit) (CC0).

### Tracks, Garage & Environment (`public/assets/`)
- **Circuits (`alps.glb`, `paris.glb`, `barcelona.glb`, `tokyo.glb`, `la.glb`, `tahiti.glb`)** — Asphalt-inspired racing circuit 3D conversions & custom route/physics setups.
- **3D Garage (`garage.glb`)** — NFS No Limits Garage 3D model (optimized to low-poly GLB).
- **Trees & Foliage (`tree_detailed`, `tree_oak`, `tree_palmDetailedTall`, `tree_pineTallA_detailed`)** — [Kenney Nature Kit](https://kenney.nl/assets/nature-kit) (CC0).
- **Track Props (`checkpoint.glb`, `finish_line.glb`, `cone*.glb`, `box.glb`)** — Racing props & Kenney assets.
- **Road & Surface Textures (`asphalt_track_diff`, `asphalt_rough`, `gravelly_sand_diff`, `marble_cliff_diff`, `rocky_terrain_diff`, `carbon-tile`, `dashboard-tile`)** — [Poly Haven](https://polyhaven.com/textures) (CC0) & UI material textures.

### VFX, HUD & Fonts
- **Exhaust Flame VFX (`fire_flame.glb`)** — Animated 3D flame GLB asset.
- **HUD Gauges (`speedometer1.png`, `needlelong1.png`, `pointershaft1.png`)** — Custom analog/digital speedometer graphics.
- **Fonts:** `Sakana` (`Sakana.ttf`) & `Bricolage Grotesque` (Google Fonts).

### Audio & Music (`public/assets/audio/` & `public/assets/music/`)
- **Engine, Turbo, Exhaust, Skid, Impact & Garage SFX** — Custom-mixed `.wav` / `.ogg` / `.mp3` automotive sound effects.
- **Soundtrack / In-Game Radio (`Tokyo Drift`, `Riders on the Storm`, `Lose My Mind`, `Dreamcatcher`, `Darkside`, `Faded`, `In The Summer`, `Flower In A Hurricane`, `The Night Begins to Shine`)** — Respective artists & copyright holders (used for personal/demo soundtrack playback).

### Libraries & Physics
- **[Three.js](https://threejs.org/)** (`three`) — MIT License
- **[Rapier3D](https://rapier.rs/)** (`@dimforge/rapier3d-compat`) — Apache-2.0 License
- **[Socket.IO](https://socket.io/)** (`socket.io`) — MIT License
- **[Express](https://expressjs.com/)** (`express`) — MIT License

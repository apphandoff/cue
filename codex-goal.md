# `CODEX_GOAL.md` — `cue` v2.0 Cinema Engine Pivot (Brutally Simple, Impossible to Fake)

**Repo:** `C:\Users\hp\Music\Cue` (Windows; always `source "$LOCALAPPDATA/cue-toolchain/env.sh"` before `cargo`). **Starting Commit:** `d0439b7` (contracts `1.9.0`, \~54k LOC Rust). **Test Footage (already in repo):** `ref/clip (1).mp4` (1080×1920 vertical talking head), `ref/clip (2).mp4` (1280×720 landscape talking head).

---

## 0. READ THIS FIRST — THE BRUTAL TRUTH

Right now, `cue` has 54,000 lines of zero-warning Rust that outputs **2014 Canva / PowerPoint slop**: yellow ovals over a guy's ear, floating boxy screenshots pasted on his chest, flat white text with an orange Photoshop stroke, and MS-Paint noise blobs.

**Zero `clippy` warnings, passing unit tests, and "it rendered non-black pixels" are worth NOTHING if the video looks cheap.**

### HARD FREEZE ON UI & FORMALITIES

* **DO NOT build the Tauri v2 frontend (`app/`).** Do not touch UI chrome until the engine itself produces jaw-dropping, cinema-grade edits effortlessly.
* **DO NOT waste hours on test marathons, soak suites, or bureaucratic status tables.**
* **ONLY ONE THING DECIDES PASS OR FAIL:** Real 1080p MP4s and keyframe PNGs rendered on `ref/clip (1).mp4` and `ref/clip (2).mp4` that look like a **\$5,000/month After Effects / motion-design studio** edited them — assembled through `cue`'s **dead-simple, lightweight 1-verb harness**.

---

## 1. THE ARCHITECTURAL INVERSION (WHY WE ARE PIVOTING)

We are **keeping** `cue`'s real moat — the native Rust CV & compositing spine:

* `cue-index`: temporal-stable person matte (RVM), depth maps, face/eye/mouth/hand tracking, beat/word alignment, audio transients, source-OCR exclusion.
* `cue-media` + `cue-core`: 5× realtime hardware decode/encode, GPU alpha compositing **behind and in front of the matted speaker**, 3D LUT + optical glue (`glue.wgsl`), audio mixing.
* `cue-harness` + `cue-critic` + `cue-reverse`: spaces, 1-verb semantic `place`/`tune`/`render`, Gate 1–3 critic, resumable `/reverse` journal.

We are **breaking out of the prison** that caused the slop:

* Stop forcing rich 3D motion graphics, editorial typography, physical objects (magazines, CRTs, glass cards), and complex VFX through a crippled 16-line KDL sprite blitter (`card.wgsl` + `vello_cpu`).
* Frontier models are already **99th-percentile experts** at HTML/CSS/SVG/Canvas/Three.js/WebGL/GLSL — and browsers already have world-class typography, variable fonts, `backdrop-filter`, SVG filter graphs, PBR 3D lighting, cast shadows, and physics.
* **The Hybrid Cinema Architecture:**
  * **Rust (`cue-core` + `cue-index`)** owns video I/O, tracking, matting, depth sandwiching, optical light-wrap, unified film grain/halation/LUT glue, and encoding.
  * **Frame-Locked Headless Web/Three.js Layer Engine (`cue-webrender`)** renders ultra-crafted transparent-alpha visual layers (HTML/CSS/SVG/Three.js/WebGL2) synchronized deterministically to `cue`'s exact frame clock, receiving live tracking JSON + live cropped video frames per frame.
  * **The Editor Agent STILL NEVER writes HTML/JS during normal editing.** Every web/3D effect is wrapped in a clean 4-control manifest (`manifest.kdl`: Quick Look, Speed, Slots, Style) so editing remains **1 lightweight semantic verb call** (`place`). Only **The Toolsmith (`/reverse`)** authors/forges new Web/Three.js components once, proves them in real pixels, and saves them as reusable Hands.

---

## 2. PILLAR 1 — HYBRID CINEMA LAYER ENGINE (`cue-webrender` + `cue-core`)

Build a fast, deterministic, frame-locked headless Chromium/Edge WebGL2 + HTML/CSS/SVG renderer integrated directly into `cue-core`'s compositor pipeline.

### 2.1 Zero-Bloat Browser Runtime (Windows-First)

* Auto-discover installed **Microsoft Edge** or **Google Chrome** on Windows (zero 300 MB browser download needed; allow override via `CUE_BROWSER`).
* Launch a **persistent single headless worker process** per render session over direct **Chrome DevTools Protocol (CDP)** (either a thin Rust CDP client or a tiny self-contained Node CDP bridge in `tools/cue-webrender/`). Never spawn a new browser per frame!
* Enable hardware-accelerated WebGL2 (`--use-gl=angle --use-angle=d3d11 --enable-webgl --ignore-gpu-blocklist`) with transparent background (`Emulation.setDefaultBackgroundColorOverride` RGBA `0,0,0,0`) and exact device-scale `1` at target resolution (`1080×1920`, `1280×720`, or preview scale).
* Bundle local vendored **`three.min.js`** (and optional lightweight spring/easing helper) in `library/vendor/` so every scene runs **100% offline and deterministically** (zero CDN calls, zero `requestAnimationFrame` drift, zero `Math.random()`).

### 2.2 Deterministic Frame-Lock Protocol (`window.__cueInit` / `window.__cueRender`)

Every Web/Three.js effect lives in `library/effects/<id>/` (or a template's `effects/<id>/`) containing:

1. `manifest.kdl` — standard 4-control semantic manifest (slots, dials, anchors, sides `behind` | `front` | `sandwich`, looks, speed) declaring `renderer="web"` and `entry="scene.html"`.
2. `scene.html` — self-contained HTML/CSS/SVG/Three.js/GLSL implementing:
   * `await window.__cueInit(config)` — called once per effect instance with `{ width, height, fps, slots, dials, tokens, materialsBaseUrl }`. Loads local fonts/textures/Three.js meshes and resolves when ready.
   * `await window.__cueRender(frame)` — called synchronously for each rendered frame with:

     ```json
     {
       "t": 1.233,
       "beat_progress": 0.42,
       "frame_index": 37,
       "fps": 30,
       "audio_energy": 0.65,
       "is_hit": false,
       "pass": "behind | front | full",
       "tracks": {
         "subject.head": { "x": 0.50, "y": 0.34, "w": 0.22, "h": 0.18 },
         "subject.face": { ... },
         "subject.eye.l": { ... },
         "subject.eye.r": { ... },
         "subject.mouth": { ... },
         "subject.body": { ... },
         "source.text": [ ... ],
         "free_zones": [ ... ]
       },
       "source_frame_url": "http://127.0.0.1:<port>/frame/<idx>.jpg",
       "crops": {
         "eye.l": "http://127.0.0.1:<port>/crop/eye.l/<idx>.jpg",
         "mouth": "http://127.0.0.1:<port>/crop/mouth/<idx>.jpg",
         "head": "http://127.0.0.1:<port>/crop/head/<idx>.jpg"
       }
     }
     ```
   * **Split-Depth (`sandwich`) Support:** A single 3D effect (like orbital text circling a speaker's head/torso!) can render **both** a `pass="behind"` RGBA buffer (z < 0, occluded by the speaker) AND a `pass="front"` RGBA buffer (z >= 0, passing in front of the speaker) — so 3D objects genuinely orbit *behind and in front of the matted human*!

* Serve live source frames, tracked crops, and `library/materials/` textures over an ultra-fast in-process `127.0.0.1` loopback HTTP server (zero disk thrashing).
* Capture each frame as **premultiplied RGBA8** (`Page.captureScreenshot` PNG or raw `HeadlessExperimental.beginFrame` / WebGL readback) and upload directly as a `wgpu::Texture` into `cue-core`'s compositor at the node's exact `side` and `z`.
* **Cache rendered RGBA frames** keyed by `(effect_hash, slots, dials, frame_index, pass, resolution)` so unchanged beats render at native GPU speed on re-export.

### 2.3 Contract & Harness Integration

* Extend `cue-contracts` (`1.10.0`, regenerate schemas & TS, keep `contracts --check` green) with `WebLayer` / `renderer="web"` support in `cue-doc` and `cue-core` — **without adding a 12th MCP verb**.
* The Editor Agent invokes Web/Three.js effects with the **exact same 1-line `place` / `tune` verbs** it already uses. Zero friction, zero boilerplate.

---

## 3. PILLAR 2 — OPTICAL INTEGRATION & PHYSICAL MATERIALITY (`cue-core` + `library/materials/`)

Even a great 3D render looks like a cheap sticker if it does not share the camera's light, shadow, and sensor noise.

### 3.1 Optical Light-Wrap & Depth Compositing (`crates/cue-core/src/compositor.rs` + `shaders/`)

* **Light-Wrap Pass:** Whenever a `side="behind"` layer (text, glow, 3D object, torn-paper reveal) sits behind the matted speaker:
  1. Compute a soft outer-edge band of the refined subject matte (`matte.rs` — blur matte by 6–14 px, multiply by `matte * (1.0 - erode(matte))`).
  2. Sample the blurred behind-layer luminance along that edge band and **screen/additively wrap** it softly onto the foreground subject's shoulders, hoodie, and hair (configurable intensity, default subtle and photorealistic `0.25–0.40`).
  3. Result: bright behind-subject typography or light actually *illuminates the speaker's silhouette edge* instead of looking like a hard green-screen cutout.
* **Unified Optical Glue Ordering (`shaders/glue.wgsl`):**
  * Verify and enforce that `glue.wgsl` (3D LUT grade, subtle optical halation, motion-modulated chromatic aberration, matched luminance-dependent film grain, subtle vignette) runs **AFTER** all `side="behind"`, matted subject, and `side="front"` (including Web/Three.js) layers have composited.
  * Footage and graphics MUST share the same optical grain and highlight halation so overlays feel shot through the same lens.

### 3.2 Fix Real-World Tracking & Placement Bugs (From Previous Pixel Audit)

1. **Fix `zone:best` on Vertical Video (`cue-index` stage 8 + `crates/cue-harness/src/smoke.rs`):**
   * On portrait `ref/clip (1).mp4`, `zone:best` currently resolves to frame center right over the speaker's microphone/chest.
   * Rank free zones strictly outside `subject.head`, `subject.face`, `subject.body` (upper torso), `mic` / lower-center foreground, `source.text.*`, and the reel's bottom/right UI safe rails — preferring clean negative space (upper-left/upper-right beside the head, or clean top/bottom safe bands).
2. **Smooth `subject.hand.*` Tracks (`cue-index`):**
   * Apply temporal confidence hysteresis + EMA/median smoothing so 2–3 frame hand-detector blips never trigger phantom collisions or jumpy anchors.

### 3.3 Physical Material & Asset Vault (`library/materials/`)

**Ban MS-Paint binary noise blobs forever.** Curate/synthesize genuine high-craft 2K physical textures in `library/materials/` (accessible to both `cue-core` and `cue-webrender` via `materialsBaseUrl`):

* `paper-kraft-grain.png` — realistic fine organic paper fiber texture (tileable, subtle contrast, zero woven-cloth grid artifacts).
* `torn-edge-horizontal.png` & `torn-edge-diagonal.png` — high-resolution organic deckled torn-paper alpha masks with authentic multi-scale fibrous paper fringe (NOT a uniform comb or sine wave).
* `film-burn-warm.png` & `light-leak-amber.png` — soft optical 35mm film-burn / anamorphic flare overlays.
* `halftone-screen.png` — crisp print-grade angled CMYK/monochrome halftone dot screen.
* `crt-glass-overlay.png` — realistic subtle curved glass specular reflection + fine phosphor aperture grille.

---

## 4. PILLAR 3 — TOOLSMITH `/reverse` UPGRADE (`cue-reverse` + `cue-agents`)

Make `/reverse` genuinely capable of cloning *any* editor's visual craft on *any* provider:

1. **`create_web_effect` Tool in `cue-reverse` (`crates/cue-reverse/src/forge.rs`):**
   * Toolsmith can forge a complete `manifest.kdl` + `scene.html` (HTML/CSS/SVG/Three.js/GLSL) effect, validate its manifest, render real frames on the reference clip through `cue-webrender` + `cue-core`, verify non-empty alpha, determinism, and Gate 1 critic cleanliness, and return the rendered proof PNGs to the model.
2. **ACP Bridge (`cue-toolsmith-mcp`):**
   * Add a separate stdio MCP server binary (`crates/cue-agents/src/bin/cue-toolsmith-mcp.rs`) exposing `cue_reverse::tool_defs()` so ACP providers (`codex-acp`, `claude-agent-acp`, `antigravity`) can drive `/reverse` natively — while keeping `cue-mcp` strictly at 11 verbs.
3. **Sliding-Window Context Compaction in `ModelBrain` (`crates/cue-agents/src/reverse.rs`):**
   * Never let `self.msgs` grow unboundedly over 100–400 tool calls. When message history exceeds a token/byte threshold, compact older turns into a concise structured ledger of forged artifacts, measured facts, and open gaps while keeping the system brief, measurements, and latest N turns verbatim.

---

## 5. PILLAR 4 — THE IMPOSSIBLE-TO-FAKE CINEMA GAUNTLET (MANDATORY PROOF)

You are **NOT DONE** until you build these **5 flagship cinema-grade effects**, render them as **animated MP4 clips + 1080p keyframe contact sheets** on `ref/clip (1).mp4` (and `ref/clip (2).mp4`), AND assemble **one cohesive 12-second edited reel** using **ONLY `cue`'s lightweight 1-verb semantic commands**.

Save all outputs in `target/cinema-proof/` and visually inspect EVERY SINGLE rendered 1080p PNG with your own eyes before finishing.

### Shot 1 — `editorial-split` (Split-Depth Poster Typography + Optical Light-Wrap)

* **Visual bar:** Giant, tightly-tracked bold editorial display word (with subtle paper/grain texture clipped inside the letterforms) locked **behind** the matted speaker's head and shoulders, with **real optical light-wrap** softly illuminating the speaker's hair/hoodie silhouette edges. Paired with a foreground mixed-typography editorial subtitle (e.g., refined italic serif + crisp small-caps tracked sans + subtle warm accent highlight) resting cleanly in safe negative space, bound together by unified film grain and subtle halation.
* **Automatic FAIL if:** Flat Arial text, hard cutout edges with zero light-wrap, text colliding with face/mic, or digital overlay with no grain match.

### Shot 2 — `magazine-flip` (3D Physical Open Magazine Turning a Page with LIVE Video)

* **Visual bar:** A real **Three.js 3D open editorial magazine** floating at a slight cinematic camera angle with a curved multi-segment page-turn mesh, realistic paper fiber texture, darkened central spine crease, subtle specular sheen across the bend, soft cast drop shadow, and **live moving video frames from `ref/clip (1).mp4`** playing smoothly on both pages as the page curls and settles.
* **Automatic FAIL if:** A flat bent 2D triangle, static frozen thumbnail instead of live moving video, missing spine shadow/lighting, or ugly black/solid-beige back face.

### Shot 3 — `pip-editorial` (Tracked Live Eye & Mouth PIP Callouts in Crafted Glass/Editorial Frames)

* **Visual bar:** Two **live moving zoomed crops** of the speaker's eye and mouth (driven by `cue-index` tracks), framed inside ultra-crafted dark frosted-glass / thin-hairline editorial cards with multi-layered soft depth shadows, tiny tasteful monospace metadata labels (`01 // EYE`, `02 // VOCAL`), and delicate animated leader lines — positioned cleanly in genuine negative space on `ref/clip (1).mp4`.
* **Automatic FAIL if:** Cards sit on top of the speaker's face, chest, or microphone; inverted/thick white borders; choppy untracked crops; or cheap boxy PowerPoint frames.

### Shot 4 — `torn-world-reveal` (Full-Frame Physical Torn-Paper Reveal)

* **Visual bar:** A **full-width** physical kraft-paper tear ripping smoothly across the **entire 1080×1920 frame** (edge-to-edge!) using a real multi-scale fibrous torn-edge alpha mask with a soft cast drop shadow along the ripped paper lip, peeling back to reveal a high-craft contrasting editorial typography/graphic world underneath.
* **Automatic FAIL if:** A tiny ragged rectangle floating on the speaker's chest, uniform sawtooth/comb edge, or zero shadow depth along the tear.

### Shot 5 — `orbit-kinetic` (True 3D Depth-Sandwiched Orbital Typography)

* **Visual bar:** Crisp 3D-projected words orbiting smoothly in a tilted 3D ring around the speaker's head/shoulders — using `pass="behind"` and `pass="front"` so words genuinely **pass BEHIND the speaker's head on the back arc** (with depth dimming/blur) and **swing IN FRONT on the front arc** (sharp, crisp, foreground lighting), with generous spacing and zero overlap.
* **Automatic FAIL if:** Flat 2D text pasted in front of the face, overlapping pill badges, or linear robotic spin.

### Shot 6 — `cinema-reel.mp4` (The Ultimate 12-Second End-to-End Proof)

* Assemble a **12-second cohesive edited reel** on `ref/clip (1).mp4` (at 1080×1920, 30 fps, H.264 MP4) using **ONLY `cue`'s lightweight 1-verb semantic editor commands** (`place` / `tune` / `render` — zero hand-hacked frame scripts!).
* Must demonstrate **editorial pacing and restraint**: alternating between raw breathing beats and the 5 cinema effects above, unified under one cohesive color grade (3D LUT), matched film grain, halation, and clean transitions.
* Measure and log: (1) total number of editor verb calls needed (target: **≤ 12 calls for the entire 12-second reel** — proving extreme lightweight simplicity!), and (2) total render time.

---

## 6. THE CANVA-SLOP KILL-LIST (AUTOMATIC REJECTION RULES)

Inspect every rendered PNG in `target/cinema-proof/` honestly. If ANY of these appear, **do NOT move on and do NOT write a victory summary — fix the root cause and re-render**:

1. Any text or card overlapping the speaker's face, eyes, mouth, or microphone.
2. Any flat, unstyled default sans-serif text slapped onto raw footage with no typographic hierarchy or texture.
3. Hard green-screen cutout edges with zero optical light-wrap on behind-subject shots.
4. Razor-sharp digital overlays sitting over noisy camera footage with mismatched grain.
5. Tiny floating torn-paper/card stickers instead of intentional full-frame or properly composed editorial layout.
6. Overlapping words/pills or text clipped against frame edges.
7. Crude procedural programmer art (yellow ovals, MS-Paint noise clouds, blocky charts).
8. Robotic linear easing on any visible motion.

---

## 7. FINAL DELIVERABLES (KEEP IT TIGHT)

When every shot passes your own ruthless visual inspection:

1. All 5 individual shot MP4s + 1080p keyframe PNGs + `cinema-reel.mp4` in `target/cinema-proof/`.
2. `CINEMA_PROOF.md` in repo root: for each of the 6 renders, state (a) exact 1-verb command(s) used, (b) what looked weak/cheap on Pass 1, (c) what you changed to make it look like cinema on Pass 2+, and (d) render speed.
3. Contracts frozen cleanly (`cargo xtask contracts --check` green), `cargo clippy --workspace -- -D warnings` clean, `STATE.md` updated cleanly (remove stale P6/1.3.0 table rows), committed and pushed to `origin main`.
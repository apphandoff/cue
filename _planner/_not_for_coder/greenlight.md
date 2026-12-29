# GreenLight Dash & Motion Engine — Technical Architecture

An unbiased technical dissection of the GreenLight codebase (`greenlight-motion-engine`, `greenlight-dash-web`, `greenlight-motion-js`) and the two recorded editor sessions (`ref-09-x-ref-1.mp4` and `ref-10-x-ref-2.mp4`).

---

## 1. Repository & Product Topology

GreenLight is split across three repositories:

1. **`greenlight-motion-engine` (core engine, frontend editor modules, CLI, and agent skill)**
   * `frontend/src/components/videoEditor/` — 455 JS/JSX files implementing the compositor, GPU render pipeline, effects, camera solver, AR capture pipeline, text/3D/particle/HTML layers, 47 built-in Essential Template scripts, and browser-native WebCodecs exporter.
   * `frontend/src/world3d/` — dedicated 3D Scene / path-tracing bridge (loaded via the optional `greenlight-motion-3d` plugin), character rigging/dual-quaternion skinning, Gaussian splat reader, and physical device-camera exposure/tone pipeline.
   * `frontend/src/sim/particles/` — deterministic particle solver with CPU bake worker (`bakeWorker.js`) and WebGPU compute/draw WGSL pipeline (`gpu/*.js`).
   * `motion-engine/` — npm package (`greenlight-motion@0.6.1`) exposing the CLI (`cli/index.mjs`, `cli/apply.mjs`, `cli/glvideo.mjs`, `cli/compare.mjs`, `cli/pick.mjs`, `cli/podServe.mjs`), machine-readable capability catalog (`schema/capabilities.json`), and agent documentation (`skill/SKILL.md` + 20 reference files).
2. **`greenlight-dash-web` (self-hosted deployment wrapper)**
   * No application source; ships Docker Compose, Fly/Railway/Render/Caddy configs for `ghcr.io/wpsoul/greenlight-dash` (\~4.3 GB Linux/amd64 image bundling Chromium, FFmpeg, boards, media storage, server-side rendering, and HTTP API/terminal access for external agents).
   * Uses a second hostname (`GL_PREVIEW_ORIGIN`) to isolate HTML cards on an opaque origin with no session cookies.
3. **`greenlight-motion-js` (`GLM`)**
   * Unrelated standalone DOM/CSS animation micro-library (`glm.js`, `glm-draggable.js`, `glm-magnetic.js`, `glm-mouse.js`, `glm-slider.js`) for web pages, not part of the video compositor.

---

## 2. Core Compositor & Runtime Architecture

### Data-Driven Project Model & React-Free Engine

* Every video is stored purely as data (`project.json` + files in `assets/`): top-level `channels` (stack order `0 = bottom`), `clips`, `videoWidth`/`videoHeight`, `background`, `markers`, `textVariables`, `projectFps`, plus nested `sequence` and `grid` container clips (recursive up to `SEQUENCE_MAX_DEPTH`).
* `engine/motionEngine.js` (`createMotionEngine`) runs the exact same compositor outside React. Environment bindings (`engine/driverWiring.js`) are code-generated from `Player.jsx` so the headless/standalone engine and the interactive editor cannot diverge in wiring or effect execution order.
* The compiled browser bundle (`dist/greenlight-motion.js`) is a single classic script (`GreenLightMotion.mountStudio`) that runs from a double-clicked `file://` HTML page, a CDN, or an artifact.

### Dual WebGL2 / WebGPU Rendering Seam

* `videoRenderer.js` encapsulates Three.js (`three@0.183.2`) behind a single renderer seam supporting both `WebGLRenderer` and `WebGPURenderer` (TSL node materials live in `*Nodes.js` alongside GLSL shaders).
* Two strict runtime invariants are enforced:
  1. WebGPU availability is tested via `await navigator.gpu.requestAdapter()`, never by checking `navigator.gpu` truthiness.
  2. Silent fallback is forbidden: Three.js's `WebGPURenderer` normally falls back to WebGL2 with only a console warning; `videoRenderer.js` asserts the actual initialized backend and throws if WebGPU was requested but not obtained.
* `engine/engineRenderer.js` stops Three.js WebGPURenderer's internal 60–120 Hz `requestAnimationFrame` loop and ticks `nodeFrame.frameId` on demand during `renderFrame`, and explicitly listens to both `webglcontextlost` and WebGPU's `device.lost` promise.
* `engine/compositePipeline.js` pre-allocates the shared fullscreen ortho quad, posed perspective camera (`CAMERA_FOV = 28°`, perspective distance `(H/2) / tan(14°)`), and all compositor pass materials (blit, picture copy, sequence-plate copy, depth stamp/composite, camera DOF, mix, clip mask, track matte, over-blit, adjustment quad, motion-blur mix, matte clip). On WebGPU, the adjustment quad explicitly flips V in geometry (not in the shared material) to compensate for WebGPU's inverted render-target Y axis.

### Frame Execution (`engine/frameRender.js` & `engine/sequenceComposite.js`)

For each frame at timeline time `t`:

1. Resolve active Camera clip on the single dedicated `camera` channel (`projectCamera.js`). Rather than moving the shared `PerspectiveCamera` (which would double-transform nested sequences), each top-level channel group receives an inverse "rig" group transform; `scene.background` stays stationary as the backdrop.
2. Evaluate layer transforms (`keyframeParenting.js`), keyframe curves + expressions (`gsapTransitions.js`, `keyframeFx.js`), motion paths (`objectMotionPath.js`), and motion-tracking deltas (`motionTracking.js`).
3. Render each channel (`engine/channelRender.js`), including nested sequences/grids (`engine/sequenceComposite.js`), 3D models/text (`model3dLayer.js`), 3D World scenes (`world3dLayer.js`), particle plates (`particleLayer.js`), live HTML canvases (`htmlLive.js`), and AR relight/blur pre-passes (`engine/relightPass.js`, `engine/depthBlurPass.js`).
4. Composite the stack with depth sorting (`compositeSortDepth.js`), Layer Masks, Track Mattes, per-pixel Behind-Depth gates, adjustment layers, blend modes, effect chains, and optional camera Depth of Field / shutter motion blur.

---

## 3. How `ref-10` Works (Tracking, Mattes, Follow/Behind Person & Orbiting 3D Cards)

In `ref-10-x-ref-2.mp4` (49.0 s, 1254×720, 60 fps), an iPhone AR take (`AR layer`, `LiDAR · 1 person`, `Camera Lock · Follow · Person`, `MATTE` badge) is edited by dragging three Essential Templates (`Gold Serif Behind`, `Step Sequence`, and `Media Orbit`) onto the walking woman, populating `Media Orbit` with 4 photos from Board Media, and toggling `Follow: Person` and `Behind: Person` in the VFX panel. Cards on the back of the 3D ring pass behind her body while cards on the front pass in front of her in the same frame.

This behavior is produced by five cooperating subsystems:

### A. 3D Camera Solve & AR Capture Import (`captureImport.js`, `vfxSfm.js`, `vfxCamera.js`)

* **For iPhone AR takes (`.glcap`):** ARKit supplies per-frame camera poses (`pose`, column-major, `+Y` up, looking down `-Z`) and intrinsics `K`, plus LiDAR depth and measured room planes (`scene.json`). `captureImport.js` refines those ARKit poses against the footage's own 2D feature tracks using `vfxSfm.js` and solves one radial lens distortion term `k1` (fixing \~30 px edge error from ARKit's pinhole approximation; focal length stays locked during refinement to prevent scale drift). The footage is undistorted once at import so all downstream layers use a pure pinhole camera. `worldSpec` establishes one shared gravity-level metric world (`WORLD_PX_PER_M = 1000`, so `1 comp px = 1 mm`).
* **For ordinary 2D footage (no ARKit/LiDAR):** `vfxSfm.js` runs a clean-room, pure-JS incremental Structure-from-Motion pipeline in a worker on 2D feature trajectories (`cameraTracker.js`):
  1. Keyframe selection and bootstrap via Nistér 5-point algorithm inside RANSAC, cheirality check, and DLT triangulation.
  2. Incremental growth via robust PnP (Huber Levenberg–Marquardt with DLT-RANSAC fallback).
  3. Global Levenberg–Marquardt bundle adjustment using sparse Schur complement elimination to solve cameras, 3D points, focal length, and optional `k1`.
  4. Sequential RANSAC ground-plane fit aligned to camera "up" to define floor origin and world scale.
  5. `vfxCamera.js` (`cameraLayerKeys`) writes the solved camera directly into standard keyframe tracks (`camX` … `camRoll`, `camZoom`) on the editor's Camera layer.

### B. Motion Tracking & `Follow Person` (`motionTracking.js`)

* Tracking runs once in a worker (`motionTracker.js`) and stores compact 6-tuples on the footage's timeline item: `[tSourceSec, cx, cy, scale, rotationDeg, confidence]`. No CV runs at render time.
* Two load-bearing design choices:
  1. **Source-time normalized coordinates:** Samples are keyed in the footage's source seconds and normalized frame coordinates (`0..1`), so trims, splits, speed ramps, and switching between a 1280 px proxy and full-res footage do not invalidate the track.
  2. **Identity at `refTime`:** Followers receive deltas relative to `refTime`. Wherever a layer is placed at `refTime` implicitly defines its offset; re-tracking never shifts already-placed layers.

### C. Mattes & `Behind Person` (`trackMatte.js`, `behindDepth.js`, `engine/behindDepthPass.js`)

* **Matte generation:** Backend segmentation (`api/client.js` `segmentCompose` — Roto / SAM 3, or iPhone AR capture person matte) produces a black/white alpha matte video aligned to the footage.
* **Standard 2D/single-depth occlusion (`trackMatte.js`):** An explicit ID-referenced Track Matte (`trackMatte: { sourceId, mode: 'alphaInverted' }`) points to a hidden "holder" copy of the footage carrying one matte mask per segmented object. Unlike After Effects, pairing is by explicit ID rather than positional layer-above because the compositor depth-sorts channels.
* **Per-pixel 3D occlusion for orbiting sequences (`behindDepth.js` + `engine/behindDepthPass.js`):** A normal flat sequence plate has only one depth value, which would put an entire 3D ring either wholly in front of or wholly behind the person. For an Unbound sequence whose matte holder carries per-frame object distances (`mask.matte.dist` in meters + `mask.matte.pxPerM`), `renderSequenceBehindDepth` performs a second depth-only render of the sequence's nested layers through the exact camera that filmed them (discarding fragments with `< 2%` coverage so transparent margins don't act as walls). The compositor's `applyBehindGate` pass then masks each pixel by the person's matte *only where that pixel's view depth is farther than `dist`* (with a 3 cm soft band, `BEHIND_BAND_M = 0.03`). Cards on the near side of the orbit stay over the person; cards on the far side pass behind them in the same frame.

### D. Unbound 3D Sequences (`sequenceUnbound.js`)

* Ordinarily, a nested sequence renders into a flat frame-sized plate that clips anything outside its bounds.
* Setting `item.unbound` (or `item.parentCamera`) lifts that clip: the nested layers are filmed by the **parent's** camera transformed into the sequence's local space via `G⁻¹ · C` (`unboundCameraMatrix`), where `G` is the sequence item's resolved 3D transform matrix and `C` is the parent camera's world matrix.
* Result: the nested 3D cards stay at full parent resolution, share the parent's perspective and solved camera motion, move in 3D when parented or Motion-Followed to the person, and output real view depth for the Behind-Depth gate.

### E. Built-in Script Templates (`essentialTemplates/builtin/scripts/media-orbit-burst.js`, `orbit.js`)

* `Media Orbit` is not a black-box compiled plugin; it is a zero-import JS module (`export default { id, name, category, fields, build }`) that generates ordinary editable sequence layers (one picture layer per card per phase: intro, orbit, converge, burst/cover) with real `translateZ` depth, keyframed single-driver tracks, and `fx` expressions computing each card's 3D position, scale, and blur.
* Dropping photos into `Select Media` populates its declared `media` slots (`max: 12`, `ifFewer: 'reuse'`) and rebuilds the sequence layers cleanly while preserving hand edits and VFX bindings (`Follow`, `Behind`).

---

## 4. How `ref-09` Works (Depth Relight & Depth Background Blur)

In `ref-09-x-ref-1.mp4` (23.7 s, 1254×720, 60 fps), an iPhone AR take (`Depth: LiDAR 256 × 192, every frame`, `Light: 5500 K, as filmed`) is relit in real time with the `Night · desk lamp` look. The user drags two world-space light handles (`Lamp · 50 cm over the wall 1` → table at `30 cm over the depth point`, and `Screen · 15 cm over the wall 2` → over the seated woman), casting dynamic warm/cool illumination and contact shadows across the room and person.

### A. Temporal Depth Stabilization (`relightSteady.js`)

* Raw iPhone LiDAR (`256 × 144` / `256 × 192`) has noisy edges that jitter frame to frame (especially thin edges like a desk lip).
* `createSteady` reprojects every LiDAR pixel from neighboring frames `k − 2 … k + 2` into frame `k`'s camera grid using the refined per-frame camera poses (`R, t`) and undistorted lens rays (6-iteration Newton radial undistortion).
* Each pixel takes the confidence-weighted median of landed samples: static room geometry agrees across frames and stabilizes, while a moving person differs across frames so the median preserves the current frame's reading (\~5 ms CPU per unseen frame, cached).

### B. 5-Pass WebGL2 Screen-Space Relighting (`relightGL.js`, `captureRelight.js`, `depthRelightLayer.js`)

* `engine/relightPass.js` gives each relit AR layer its own WebGL2 context (lazily loaded, freed 5 s after idle) and hands the resulting canvas texture back to Three.js (WebGL or WebGPU) as the layer's video picture, so all downstream masks, effects, and exports see a relit video (\~2–4 ms GPU/frame at 1080×1920).
* Passes 1–2c run at a fixed normalized working scale (`RELIGHT_PASS_LONG = 480` px) so kernel radii stay resolution-independent:
  1. **Pass 1 (`depth`):** Samples the LiDAR depth + confidence through the sensor lens and snaps soft LiDAR edges to the RGB footage via a `9 × 9` joint bilateral filter in inverse depth (using mip-matched RGB luminance/color as the edge guide).
  2. **Pass 2 (`surface`):** Computes per-pixel normals from minimum-jump depth slopes (preventing normal bending across depth discontinuities) averaged over two reaches. Where depth lies within `PLANE_TOL = 0.035 m` of one of up to 8 measured room planes (`scene.json`) and faces the plane's normal within its bounding box, the noisy slope normal is replaced by the exact flat plane normal. Also computes screen-space contact ambient occlusion (`rlAO`).
  3. **Pass 2b (`shadow`):** Screen-space ray-marches through the depth buffer toward up to 4 world-space lights simultaneously (packed into RGBA) with per-pixel jitter.
  4. **Pass 2c (`blur`):** Separable depth-aware bilateral blur on the shadow map (stops across depth steps) to produce soft, noise-free shadows.
  5. **Pass 3 (`light`):** Full-resolution composite: `footage × (dimmed/tinted room light × AO + Σ(wrapped Lambert × falloff × spotlight beam × shadow)) + soft gloss`, with highlight roll-off toward white so added light never hard-clips.
* Lights live in the AR layer's 3D metric world (not screen space), supporting `lamp` (hung `lift` meters above a picked surface normal or placed on a ray from camera to depth point) and directional `sun` (`az`, `el`), with Planckian Kelvin-to-RGB conversion (`captureRelight.js`).

### C. Depth Background Blur (`depthBlurLayer.js`, `captureBlurMaps.js`, `depthBlurGL.js`)

* Uses the same LiDAR/TrueDepth or Deep Analysis depth stream + person mask (`dbFocus`: `Person`, `Point`, or `Distance`; `dbFStop` `0..22`).
* When `dbTie = 1`, it synchronizes the AR footage's depth blur with the 3D Camera layer's Depth of Field fields (`camDofEnabled`, `camFStop`, `camAperture`, `camBlurLevel`, `camFocusDistance`, `camMaxCoc`) so 3D text, cards, and models placed in the room share the exact same focal plane and blur falloff as the filmed background.

---

## 5. Template, Script & Agent Authoring Stack

GreenLight exposes three progressive authoring tiers that all compile to the same `project.json`:

1. **Scene Script (`script.json` → `project.json`)**
   * High-level declarative JSON (`skill/references/scene-script.md`): `format`, `style`, `scenes[]` with `duration`, `transition`, `camera`, `background`, `world` (3D Scene), and elements (`text`, `rect`, `pill`, `circle`, `line`, `ring`, `image`/`svg`, `video`, `html`).
   * `npx greenlight-motion script <dir>` compiles `script.json` into a full `project.json` using the editor's built-in animation presets, camera moves, and timing grammar.
2. **Essential Template Scripts (`essentialTemplates/builtin/scripts/`)**
   * 47 built-in, zero-import JS template modules (`orbit`, `media-orbit-burst`, `card-fan-cycle`, `curved-wall`, `kinetic-typography`, `title-push-3d`, `code-window`, `ai-chat`, etc.) plus custom `kind: "script"` user/agent scripts.
   * Each exports `{ id, name, category, fields, build }`. Running `build(params)` outputs ordinary editable sequence layers, keyframes, and `fx` expressions—so templates expose a clean parameter panel (`fields`) while remaining fully convertible to raw layers.
3. **Atomic Project Patching (`cli/apply.mjs`) & Introspection (`cli/index.mjs`)**
   * `apply` executes validated all-or-nothing edit batches (`set`, `unset`, `keyframe`, `add`, `remove`, `move`) across top-level channels and nested sequences/grids, rejecting broken references or type mismatches with exact edit index and fix hints.
   * Verification and inspection CLI commands: `doctor`, `check` (missing files, template errors, blank frames), `stills` (labelled contact sheets), `trace` (frame-by-frame evaluated property values + key moments), `events` (motion/cut/typing timestamps for audio sync), `review` (interactive Edit/Notes/Highlight browser page writing `review/NOTES.md`), `pack` (single self-contained HTML or `.glvideo`), and `render` (headless Chrome/Edge WebGPU MP4 export).

---

## 6. Motion, Parenting, Expressions & Typography

### Parenting & Canonical 3D Space (`keyframeParenting.js`)

* Dependency-free module computing non-destructive parent-to-child PRS (Position, Rotation, Scale) in Three.js space (`+X` right, `+Y` up, `+Z` toward camera) at absolute timeline time so inspector gizmos, preview, sequences, and export always agree.
* Uniform `zoom` scales all three axes to preserve similarity transforms through 3D-rotated parents; optional `scaleX`/`scaleY` ride on X/Y only.

### Keyframe Expressions (`keyframeFx.js`, `keyframeExpr.js`)

* Every keyframe track can attach an `fx` modifier (`propertyKeyframeFx[trackKey]`):
  * **Reshapers:** `elastic`, `bounce`, `spring` (real-time seconds, presets `snappy` 1.6 Hz / `gentle` 1.0 Hz).
  * **Softener:** `glide` (all-positive filter with `fast`, `slow`, `weight`, `delay`; presets `soft`, `floaty`, `trailing`, `endless`).
  * **Additive:** `wiggle` (deterministic seeded noise).
  * **Custom language (`keyframeExpr.js`):** Hand-written tokenizer + Pratt parser + tree-walking evaluator (no `eval` or `new Function`) supporting math on `value`, `time`, `frame`, seeded `random()`/`wiggle()`, and cross-layer property reads. Strictly bounded (`MAX_NODES = 600`, `MAX_DEPTH = 40`, `MAX_STEPS = 20000`, `MAX_EXPR_LENGTH = 4000`, no loops or assignment) so expressions are safe, deterministic, and cannot hang a frame.

### Typography (`textAnimators.js`, `text3d.js`, `text3dGlyphs.js`)

* **Text Animators (`textAnimators.js`):** After Effects–style per-unit animation engine (pure, DOM-free). Each Animator holds a `selector` outputting per-unit weights in `-1..1` (`character`, `word`, `line`, `all`) and additive/multiplicative/paint/font effects (`position`, `positionZ`, `rotation`, `rotate3D`, `skew`, `tracking`, `blur`, `strokeWidth`, `scale`, `opacity`, `fontSize`, `fill`/`gradient`/`hue`, `weight`, `italic`). Units nest (`letter ⊂ word ⊂ line ⊂ all`) and compose finest-first; camera mode switches between per-unit perspective (`unit`) and shared vanishing-point perspective (`layer` / `project`).
* **3D Extruded Text (`text3d.js`):** Turns any ordinary text layer (preserving wrapping, Text Animators, Text on Path, and any Google/uploaded/system font via `text3dGlyphs.js`) into extruded, beveled 3D glyph meshes (`plastic`, `matte`, `metal`, `glass`) lit by the 3D Rig or World Scene and casting/receiving shadows.

---

## 7. 3D Worlds, Particle Simulation & Live HTML Layers

### 3D Scene / Path Tracer (`world3dLayer.js`, `world3dScene.js`, `frontend/src/world3d/`)

* Runs on its own isolated GPU device via the optional `greenlight-motion-3d` plugin (WebGPU-only).
* Converts editor coordinates (`1 px = 0.001 m`, `WORLD_UNITS = 0.001`) into metric 3D space with procedural geometry ops, PBR/glass/liquid materials, HDRI environments (10 bundled HDRs), 46 3D models + 8 bundled device presets (`iphone_pro_max`, `iphone_air`, `double_iphone`, `ipad`, `ipad_mini`, `macbook_pro`, `macbook_air`, `imac` with live screen textures), dual-quaternion character rigging (`world3d/rig/`), Gaussian splats (`world3d/splat/`), and physical camera auto-exposure/tone mapping (`world3d/render/`).
* Supports interactive **Draft** mode and path-traced **Final** mode; returns a color plate + real depth texture to the main compositor.

### Deterministic Particle System (`particleLayer.js`, `frontend/src/sim/particles/`)

* `particleLayer.js` never advances simulation state during rendering; positions are sampled at absolute clip-local time from a deterministic CPU bake (`bakeWorker.js`, `solver.js`, seeded `rng.js`) or WebGPU compute pipeline (`gpu/*.js`).
* Supports spawning from rasterized layer/video alpha masks (`particleObjectRaster.js`), SDF fluid/collider fields (`fluid.js`), path emitters, and proximity fields (`particleProxField.js`). Random per-particle look attributes are computed on CPU and uploaded as instance attributes to avoid GPU GLSL `sin()` hash divergence across machines.

### Live Clock-Stepped HTML Layers (`htmlLive.js`, `htmlClipProtocol.js`)

* Uses Chromium's experimental HTML-in-canvas (`drawElementImage`) to render live HTML/CSS/SVG/JS pages (`mediaType: "html"`, up to 512 KB inline or from `assets/`) directly into a canvas texture sampled by the compositor—no pre-recording required.
* Injects a virtual clock script before page execution so CSS animations, `requestAnimationFrame`, timers, `performance.now()`, and embedded videos step deterministically frame-by-frame (`0, 1/fps, 2/fps …`) in lockstep with the timeline. Seeking backward reloads and steps forward from frame 0; falls back to pre-baked video where `drawElementImage` is unavailable.

---

## 8. Tracking, Object Fields & On-Demand Depth

GreenLight separates computer vision into three distinct mechanisms by cost and storage trade-off:

1. **Item Motion Tracking (`motionTracking.js`):** 2D point/region track stored as `[tSourceSec, cx, cy, scale, rot, conf]` on the timeline item.
2. **Per-Effect Object Weight Fields (`objectTracking.js` + `objectStabilize.js`):**
   * Uses lightweight vendored models (\~249 KB + 230 KB, `@mediapipe/tasks-vision`, \~40 ms/frame) to produce a `64 × 64` density weight field (`0 = background`, `255 = subject`, feathered—not a hard cutout matte) stored directly on each effect entry (`eff.track`) at \~6 Hz in source time, RLE + base64 compressed (\~1 KB per sample).
   * Because each effect owns its own scan, two object effects on the same clip can track different subjects with different feathering.
   * `objectStabilize.js` eliminates temporal boiling on video via a single `Stabilise 0–100%` dial addressing four churn sources: gradient normalization EMA, cell centroiding (replacing argmax), rank-cut incumbency/hysteresis, and frame-to-frame point correspondence/easing.
3. **On-Demand Monocular Depth (`depthWorker.js`):**
   * Comlink Web Worker running `onnx-community/depth-anything-v2-small` via Transformers.js on ONNX Runtime Web (`webgpu` fp16 when available, `wasm` q8 fallback).
   * Model weights (\~60 MB) are lazy-fetched on first use through `/api/model-cache` and persisted locally; generated depth maps are saved inside the project so no network or inference runs at render time.

---

## 9. Effects Pipeline, Shaders & Browser-Native Export

### Effects & Custom Shaders (`capabilities.json`, `adjustmentEffects.js`, `tslUserShader.js`)

* **70 overlay effects** (up to 4 per item) and **25 layer effects** (including Deep Glow, Fast Blur, Radial Fast Blur, Film Stock, Glass, Gooey, Light Sweep, Running Glow, ASCII, Pixelate, Posterize, Echo, Timeshift, Motion Trail, Auto Fill, Chroma Key, Depth Key, Depth Scan, Depth Relight, Depth Blur, Backdrop Blur, Bezier/Mesh Warp, Bend, Corner Pin, Droste, Repetile, Fresnel Rim, Silhouette Framing, Double Exposure).
* Each effect declares `layerMatte: 'clip' | 'expand'` so the compositor knows whether to clip the effect back to the layer's pre-effect alpha silhouette (`createMatteClipMaterial`) or allow halos/glows/guides to expand beyond the matte.
* Supports Shadertoy-style custom GLSL shaders (`void mainImage(out vec4 o, in vec2 fc)`) on backgrounds (capped at 2048 px long edge) and shapes (capped at 1280 px long edge), driven by timeline `iTime`.

### Deterministic Browser Export (`engine/exporter.js`, `videoExporter.js`, `frameGuard.js`)

* **Zero FFmpeg in the CLI:** `npx greenlight-motion render` drives real Chrome/Edge in new headless mode (via `playwright-core`) so WebGPU and WebCodecs work identically to the desktop app.
* **Video encoding:** Steps the compositor deterministically frame-by-frame (`filmFrames`), optionally accumulating sub-frame shutter samples for motion blur (`motionBlurLevels.js`), and encodes directly via WebCodecs (`VideoEncoder`) into `mp4-muxer` (H.264/HEVC, including HDR paths in `hdrComposite.js`/`hdrEncode.js`) or `webm-muxer` (with alpha support).
* **Backpressure & memory control:** Enforces a `96 MB` queued-output cap (`DEFAULT_MAX_QUEUED_OUTPUT_BYTES`) over 16 MiB muxer chunks to prevent `ArrayBuffer` OOM crashes on long 4K renders.
* **Audio mixing:** Decodes audio clips (or `/media/...?audio=1` sidecars) via 48 kHz stereo `OfflineAudioContext`, applies fade curves (`audioFade.js`), encodes at 128 kbps, measures AAC encoder priming delay, and patches MP4 `elst` edit lists (`mp4AudioPriming.js`) so audio/video sync stays exact.
* **Frame verification (`frameGuard.js`):** Monitors GPU resets and corrupted/striped frames during export, retrying up to `FRAME_GUARD_RETRIES` times before failing explicitly rather than writing silent bad frames.
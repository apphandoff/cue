# `cue` v0.2 — Full-Capacity Architecture & Engine Specification

**Repository:** `github.com/apphandoff/cue` (commit directly to `main`, extending `7f45e50` v0.1).
**Mandate:** Zero compromises. Full 100% dial-level parity with every non-excluded Raylight capability (excluding only 3D models/lights/rooms, vector CAD booleans, AE/Figma import, and frontend editor UI) **plus** four compounding architectural multipliers that push `cue` past Raylight's ceiling.

---

# PART I — ZERO-DAY AUTOPSY GATE (DOMAIN PHYSICS BEFORE SURFACE)

### Phase 0: `[QUARANTINED - DEFAULT BASIN]`
1. "DOM CSS filter wrappers for glow/blur/color"
2. "10 hardcoded transition & text-animation presets"
3. "Single-threaded Playwright PNG screenshot export loop"
4. "Flat 8-bit sRGB canvas compositing"
5. "2D-only camera `{x, y, zoom, rotation}` on a single locked lane"
6. "Static keyframe-only animation with no signal/audio coupling"
7. "Uncoupled global audio array that desyncs on silence cuts"
8. "Hardcoded caption pill widget"

### Phase 1: Veteran's 60-Second Autopsy

| Observable Toy Giveaway | Violated Physical / Perceptual / Math Law | Hidden Mechanism Required to Eliminate It |
|---|---|---|
| Bloom looks like a muddy pastel fog over white boxes | HDR energy conservation (sRGB `[0..1]` clips highlights before convolution) | Float16 linear WebGL2 FBO + luminance threshold + filmic tone-map (`none\|soft\|filmic\|burn`) |
| Color grading bands/clips skin tones on ProRes/Log footage | Perceptual uniformity & camera log transfer curves | 19-space linear input CST + OkLCh qualifier + 9-curve/node pipeline + `.cube` 3D LUT |
| Text & cards feel stiff or "PowerPoint-y" | Newtonian inertia & overlapping follow-through | Analytical spring solver (physics + designer params) + multi-knot piecewise Béziers + per-channel camera timing |
| Camera moves feel robotic and floaty | Real optical/inertial camera physics | Independent per-channel camera curves (`x/y/zoom/dolly/roll/orbit/pan/tilt/shake`) + 11 procedural shake spectra + `dollyzoom` |
| Synthetic graphics look pasted onto live footage | Environment inheritance (A → B) | Shared film grain, halation, vignette, atmosphere, motion blur, and adjustment-layer color grade over composite |
| Music beats and visual cuts drift by 80–200ms | Audio-visual temporal locking | `audio_fft` / `beat_onsets` hidden channel bus + `bind_signal` + peak-aligned `add_sound` + shot-anchored audio ripple |
| Audio mix sounds thin or clips when SFX stack | Acoustic loudness & masking physics | Full FFmpeg DSP rack (5-band EQ, DJ filter, sidechain compressor, saturation, delay/reverb, voice mastering, `-14 LUFS`) |
| Repeating grids/particles require 200 manual layer ops | Procedural algebraic instantiation | `arrange_frame` (`grid\|circle\|sphere\|path`, up to 5000 instances) + 5 static fields + 7 animated effectors |
| Export crawls at 3.3 fps on 1080p | GPU/CPU pipeline serialization | Keyed persistent DOM + WebGL2 FBOs + multi-page Chromium worker pool + fast frame pipe (≥15 fps) |
| Moving an effect window over a moving subject drifts | Temporal correspondence | Planar/optical-flow `track_grade_window` + persistent node identity across frames |

### Phase 2–4: Hard Output Gate

#### 1. Kill Ledger
- `DOM CSS filter wrappers` → **KILLED (Surface Gimmick)** — replaced by Float16 WebGL2 FBO shader graph + 34 GPU effects + custom GLSL `cx_*`.
- `10 hardcoded transition/text presets` → **DECOMPOSED** — split into composable stagger/mask/spring/blur/slide generators + 19 easings + knotted Béziers.
- `Flat 8-bit sRGB compositing` → **KILLED (Lossy Ingest)** — replaced by Float16 linear working space + 19 camera CSTs + OkLCh qualifier.
- `Single-lane 2D camera` → **DECOMPOSED** — replaced by multi-channel 2.5D/3D perspective camera rig + 11 shake spectra + cuts + speed cuts.
- `Hardcoded caption pill widget` → **DEMOTED (Acceptance Benchmark)** — composed from rich text runs + box/paint/shadow/stagger + transcript timing.
- `Static-only keyframes` → **KILLED (Static Noun)** — replaced by `Behavior = Selector × Field/Falloff × Modulator(curve|spring|noise|signal) × Target Lane` + `bind_signal`.
- `Uncoupled global sounds[]` → **KILLED (Broken Temporal Invariant)** — replaced by `anchor_shot_id` + peak alignment + atomic ripple.
- `Serial PNG screenshot loop` → **KILLED (Bottleneck)** — replaced by parallel worker pool + fast capture pipe.

#### 2. Primitive Registry (16 Orthogonal Primitives)

| # | Primitive | Domain Law / Invariant Enforced | Control Surface | Failure Mode If Omitted |
|---|---|---|---|---|
| 1 | **Float16 Linear/OkLCh Render Graph** | Energy conservation & perceptual uniformity | 19 input CSTs, offscreen FBOs, 18 blend modes, DRT/film/LUT output | Muddy bloom, clipped log footage, banding |
| 2 | **Unified Temporal & Comp DAG** | Non-destructive multi-comp & ripple coherence | `comps[]`, `shots[]`, `insertAtMs`, `animate_on`, markers, `anchor_shot_id` | Desynced audio, copy-pasted sub-scenes |
| 3 | **Hidden-Channel Bus** | 3-tool leverage across vision/audio/layout | `alpha`, `luma`, `flow/track`, `audio_fft`, `rms`, `beat_onsets`, `speech`, `bounds` | Blind manual keyframing, static demos |
| 4 | **Universal Signal Router (`bind_signal`)** | Algebraic closure (any channel → any lane) | `source`, `band/prop`, `gain`, `offset`, `clamp`, `smooth_ms`, `attack/release` | Lifeless music/speech sync |
| 5 | **Continuous Motion & Curve Engine** | Newtonian inertia & $C^1/C^2$ continuity | 75+ lanes, 19 easings, knotted Béziers, dual springs, `set_keyframes`, spatial paths | Stiff linear motion, impossible overshoot |
| 6 | **Multi-Channel 2.5D/3D Camera Rig** | Optical & inertial camera separation | `dolly\|zoom\|dollyzoom`, `roll/orbit/pan/tilt`, 11 shakes, per-channel `channels`, cuts, `speed_cut` | Robotic camera, flat framing |
| 7 | **Procedural GPU Backdrop & Shader Core** | Real-time continuous synthesis | 6 modes, 1–16 node OkLab mesh, 16 GPU shaders, validated custom GLSL `cx_*` | Flat solid/CSS backdrops |
| 8 | **34-Effect Optical/Film/Color Stack** | Seam erasure (A → B inheritance) | Layer/adjustment/shot stacks, `maps`/`mask`/`wiggle` sockets, 24 looks, `track_grade_window` | Synthetic layers look pasted on |
| 9 | **Multi-Paint, Shadow, Mask & Matte Stack** | Non-destructive surface & boundary coupling | 8 paints (`solid\|gradient\|image` + 7 photo trims), 16 shadows, vector/shape masks, alpha/luma mattes | Crude single-fill rectangles |
| 10 | **Rich Typographic & Kinetic Engine** | Optical kerning, hierarchy & rhythmic pacing | Substring runs, OpenType/variable axes, strokes/gradients, line/word/char staggers, typewriter, mask-sweep | Generic unstyled subtitles |
| 11 | **Hierarchical Containers & Components** | Constraint-preserving layout & reuse | Groups + pivots, clipping/auto-layout frames, child sizing/constraints, typed components | Fragile absolute pixel placement |
| 12 | **MoGraph Instancer & Field Effectors** | 50-to-1 algebraic generator collapse | `arrange_frame` (`grid\|circle\|sphere\|path`, up to 5000), 5 static fields, 7 animated effectors | Bloated manual layer duplication |
| 13 | **NLE Piece & Audio DSP Engine** | Acoustic loudness, dynamics & phase integrity | Piece ops, silence ripple, 10-cat SFX, 5-band EQ, DJ filter, sidechain comp, dist/delay/reverb, voice mastering, 7 auto lanes | Harsh mixes, clipping, dead air |
| 14 | **Inverse Analysis & Blueprint Flywheel** | 4-quadrant symmetry (Extract + Compound) | `media_hear`, `media_scenes`, `reverse_motion`, `save/apply_blueprint`, `extract_brand` | Starting from zero on every video |
| 15 | **Programmatic Escape Hatches** | Zero-ceiling extensibility | `run_script`, `code_to_layers`, custom GLSL `cx_*` | Hitting fixed-op walls |
| 16 | **Parallel Worker & Verification Oracle** | Fast closed-loop ground truth | Multi-page Chromium export (≥15 fps, 7 pro codecs), `render_stills` (with `layers[].px`), `render_filmstrip`, `render_waveform`, `check_sync`, `measure_frame` | Slow 3 fps loops & unverified slop |

#### 3. Composition Proofs
- **Audio-reactive music-video title card** → `[Procedural GPU Shader Backdrop]` + `[Rich Typography + Masked Spring Stagger]` + `[Hidden-Channel Bus (audio_fft.bass)]` → `[bind_signal -> bloom.intensity + camera.shake]` + `[Film Grain Seam Pass]`.
- **Log talking-head reel with tracked subject pop** → `[media_hear + cut_silences (rippling anchored SFX)]` + `[colorGrade (S-Log3 -> Film Negative/Print + OkLCh skin qualifier + track_grade_window)]` + `[Rich Captions + Frosted Glass Frame (backdrop_blur + inner shadow + squircle)]` + `[Voice Mastering + Sidechain Ducking + -14 LUFS]`.
- **60-card kinetic product showcase** → `[create_component (typed card)]` + `[arrange_frame (sphere -> grid morph, repeat=60)]` + `[arrange_effect (wave + sweepIn)]` + `[Multi-Channel Camera (orbit + dolly + handheld shake + add_speed_cut)]` + `[depthOfField + motionBlur]`.

---

# PART II — LAYER 1: IRREDUCIBLE BASE & EXECUTION ENGINE

### 1.1 Hybrid DOM + SVG + WebGL2 Compositor (`src/renderer/stage.html`, `src/renderer/gl.ts`)
- **Persistent Keyed DOM Tree**: Maintain `Map<itemId, HTMLElement>` across frames; patch only mutated attributes/transforms/text. Never call `replaceChildren()` per frame.
- **WebGL2 Float16 Pipeline (`gl.ts`)**:
  - `EXT_color_buffer_float` / `RGBA16F` ping-pong FBOs for all GPU backdrops, layer FX (`liquidGlass`, `warp`, `fabric`, `screen`, `agentGlow`, `spectrum`, `trails`), adjustment layers, and shot post-processing (all 34 built-in effects + custom `cx_*` GLSL shaders).
  - DOM/SVG/Video layers composite cleanly into WebGL2 textures (via `texImage2D` / SVG foreignObject or hybrid layered canvas + CSS `mix-blend-mode` + FBO post-pass) so every effect (`bloom`, `depthOfField`, `colorGrade`, `filmGrain`, `motionBlur`, `chromaticAberration`, `vignette`, `atmosphere`, `displace`, `glass`, `cx_*`) operates on the **real rendered pixels** of video + text + shapes + frames.
- **True 2.5D/3D Perspective Camera Space**:
  - Unified camera matrix (`fov_deg`, `dolly`, `zoom`, `dollyzoom`, `rollDeg`, `orbitXDeg`, `orbitYDeg`, `panDeg`, `tiltDeg`, `shake`) applied simultaneously to the CSS `preserve-3d` scene root and passed as uniforms (`u_cameraMat`, `u_cameraPos`, `u_focalDist`) to WebGL2 shaders (`depthOfField`, `atmosphere`, `motionBlur`).

### 1.2 Fast Parallel Export & Smooth Preview (`src/media/export.ts`, `src/renderer/browser.ts`, `src/preview/server.ts`)
- **Export Speed Target: ≥15 fps** on 1080×1920 30fps:
  - **Worker Pool**: Spawn `W = clamp(floor(cpus / 2), 2, 6)` headless Chromium pages sharing one localhost token-gated `FileServer`. Partition frames `[0..N-1]` into `W` contiguous chunks, render in parallel, encode each chunk via FFmpeg, and concat losslessly (`-f concat -c copy`) before final audio mux.
  - **Fast Frame Capture**: Use CDP `Page.captureScreenshot({ format: "jpeg", quality: 96 })` (draft/standard) or raw framebuffer/WebGL readback (`rawvideo` RGBA pipe) for lossless/10-bit/alpha exports (`prores-4444`). Eliminate the 2× `rAF` stall (flush layout + single GPU sync).
  - **Pro Codec Matrix (`export_video`)**: `mp4` (H.264 High), `prores-422-hq`, `prores-4444` (with alpha), `dnxhr-hqx`, `hevc-10bit`, `h264-10bit`, `vp9-10bit`; resolutions `720p` | `1080p` | `4K` | custom `width×height`; `24` | `25` | `30` | `50` | `60` fps.
- **Smooth Preview**: Serve local video streams with HTTP `Range` support so preview uses real `<video>` seeking (falling back to `extractStill` only for unsupported codecs) + WebSocket hot reload on `project.json` changes.

### 1.3 Hidden-Channel Bus (`src/media/signals.ts`)
- Pre-computes and caches per-project signal tracks (10ms resolution) in `.cue/cache/signals/`:
  - `audio_fft`: 4-band energy (`sub: 20–60Hz`, `bass: 60–250Hz`, `mid: 250–4000Hz`, `high: 4000–16000Hz`) normalized `0..1`.
  - `rms`: instantaneous loudness envelope (`0..1`).
  - `beat_onsets`: exponential-decay impulse train triggered on detected beats.
  - `speech_envelope`: smooth `0..1` gate from ASR words / voiced spans.
  - `optical_flow` / `planar_track`: cached corner/region track for `track_grade_window`.

---

# PART III — LAYER 2: 100% PARITY-PLUS ATOMIC CAPABILITY SURFACE

Every single op below must be implemented end-to-end in `src/schema.ts`, `src/math.ts`, `src/ops.ts`, `src/renderer/*`, and `src/media/*` with **zero stubs and zero dropped dials**. Batch limit in `edit_apply`: **200 ops** with `ref` / `$ref`, atomic rollback, and optional `lint`.

### 3.1 Comps, Shots, Timeline & Markers (16 ops)
- `create_comp` — `width/height` (`16–8192`), 20 `preset`s (`16:9|4:3|3:2|21:9|1:1|9:16|3:4|2:3|4:5|hd|4k|social-card|instagram-post|instagram-portrait|story|x-post|x-header|youtube-thumbnail|product-hunt-gallery|app-store-screenshot`), `x/y`, `fps` (`24|25|30|50|60`), `backgroundColor`.
- `update_comp` — dims, fps, background, `exportSettings[{size, format: png|jpg|webp}]`, `layoutGuides`.
- `duplicate_comp`, `delete_comp`, `reorder_comps`, `move_layers_to_comp`, `move_layers_to_canvas`, `save_as_video`.
- `add_shot` — `name`, `durationMs`, `mediaSrc`, `insertAtMs` (absolute ripple insert cutting all lanes & rippling later shots, anchored sounds, and markers).
- `remove_shot`, `reorder_shot`, `split_shot`, `set_shot_duration`, `rename_shot`.
- `set_animate_on` — step-frame hold (`1–12` frames).
- `set_project_fps` (`24|25|30|50|60`), `set_safe_zone` (`tiktok|reels|shorts|off`), `add_marker` (`color: yellow|red|orange|green|blue|purple`, `durationMs`), `update_marker`, `remove_marker`, `set_transition` (all 14 transitions).

### 3.2 Backgrounds & All 16 Procedural GPU Shaders (1 op)
- `set_background` — `color` | `gradient` (`linear|radial|angular|diamond|mesh`, `angle`, `handles{start,end,width}`, `stops[{color,position,opacity}]`, `mesh{nodes[1–16: x,y,color,opacity,size,edge,shape:spot|line,stretch,angle,length], blend: oklab|normal|linear|screen|multiply|lighten|darken, grain, drift, speed, seed}`) | `noise{baseColor,intensity}` | `shader` (**all 16 GPU presets**: `silk`, `undertones`, `mosaic`, `meshGradient`, `warp`, `grainGradient`, `prism`, `halo`, `shift`, `lineScreen`, `dotMatrix`, `watercolor`, `voxels`, `acrylic` (`ember|coral|rust|opal|umber`), `geode`, `stipple` (`blush|moss|citrus`) + **all 6 knobs**: `speed 0–3`, `waves 0.25–2.5`, `focus 0.2–2`, `glow 0–2`, `shine 0–2`, `angle -90..90`) | `image{src,color,fit:cover|contain,dim,blur}` | `clear`.

### 3.3 Universal Layer Ops, Layout & Color Swap (14 ops)
- `update_asset` — `position{x,y,z}`, `rotationDeg{x,y,z}`, `scale`, `opacity`, `hidden`, `locked`, `pinned`, `name`, `flipX`, `flipY`, `pivot` (preset or `{x:-1..1,y:-1..1}`), `stacking: flat|3d`, `blendMode` (all 18 modes).
- `set_asset_timing` (`inMs`, `outMs`, `stretch` for groups), `restack_layer` (`forward|backward|front|back`, optional `atMs`), `set_layer_order`, `align_to_plane` (`anchorAssetId`, `assetIds`, `atMs`), `remove_asset`, `duplicate_asset`, `copy_asset_to_shot`, `copy_properties`, `arrange_layout` (`row|column`, `gap`, `anchor`), `distribute_layers` (`horizontal|vertical|tidy`), `scale_layers` (`0.01–100`, `anchor`), `resize_layers` (`widthFactor`, `heightFactor`, `anchor`), `replace_color` (`from`, `to`, `fromOpacity`, `toOpacity`).

### 3.4 Rich Typography & Kinetic Text (8 ops)
- `add_text`, `set_text_content`, `set_text_font` (`font`, `fillGradient` incl. `mesh`, `keepRunStyles`, `truncate`, `maxLines`), `set_text_box` (`sizing: auto|fixed-width|fixed`, `maxWidth`, `boxHeight`, `verticalAlign: top|middle|bottom`), `set_text_stroke` (`enabled`, `color`, `width`, `opacity`, `fillEnabled`), `set_text_style` (`match|start/end`, `occurrence`, `all`, `ignoreCase`, `style{family,weight,size,color,bg,letterSpacing,decoration:underline|strikethrough,openTypeFeatures,variationAxes,textCase,decorationStyle,decorationThickness,decorationOffset,decorationSkipInk,decorationColor}`, `clear`).
- `set_text_entrance` & `set_text_exit` — `durationMs`, `delayMs`/`leadMs`, `fade`, `blurFrom`/`blurTo`, `slideX`, `slideY`, `scaleFrom`/`scaleTo`, `staggerMode: none|line|word|character`, `staggerDelayMs`, `staggerOrder: forward|reverse|random`, `staggerSeed`, `staggerPacing: even|slow-down|speed-up|bezier`, `typewriter`, `typewriterGlow`, `typewriterCaret`, `maskSweep`, `maskDirection: left|right|up|down`, `easing`.

### 3.5 Shapes, Vector Paths & Icons (8 ops)
- `add_shape` (`rectangle|ellipse|polygon|line|arrow`, `cornerRadius`, `cornerRadii`, `cornerSmoothing 0–1`, `sides 3–60`), `set_shape_style` (all fill + stroke dials: `strokeAlign: inside|center|outside`, `strokeStyle: solid|dashed|custom`, `strokeDash`, `strokeGap`, `strokeDashes[]`, `strokeDashCap`, `strokeFlow`, `strokeSides`, `strokeJoin`, `strokeMiterAngle`, `strokeCap`, `cornerRadii`, `cornerSmoothing`, `sides`, `size`).
- `add_path` (multi-subpath SVG `d`, `pathReveal`), `get_path_data` (`mask`), `set_path_data` (`d`, `mask`), `set_path_fill_rule` (`nonzero|evenodd`).
- `search_icons` (Iconify sets: `lucide|tabler|hugeicons|mdi|ph|heroicons|bxs|bi|ri`), `add_icon`, `swap_icon`.

### 3.6 Images, Paint Stacks, Shadows, Layer FX, Crop, Masks & Mattes (10 ops)
- `add_image` (`src`, `inMs`, `durationMs`, `position`, `scale`).
- `set_layer_fills` (`fills|add|update|remove|move`; max 8 paints / 3 images; `solid`, `gradient{linear|radial|angular|diamond}`, `image{scaleMode: fill|fit|crop|tile, rotation: 0|90|180|270, adjustments{exposure,contrast,saturation,temperature,tint,highlights,shadows}}`; 18 blend modes; animatable `fillColor:<id>`, `fillOpacity:<id>`, `fillExposure:<id>`, `fillGradientAngle:<id>`, `fillStopColor:<id>.<stop>`, `fillStopPosition:<id>.<stop>`).
- `set_layer_effects` — `shadows[<=16]`, `glow`, `bloom`, `backdropBlur`, `layerBlur`, `liquidGlass`, `warp{mode: bulge|wave|bend|curl}`, `fabric{material: silk|cotton|canvas, pin: center|top|left}`, `screen{panel: lcd|oled|crt|led}`, `agentGlow`, `colorGrade`, `filters`, `backdropFilters`, `spectrum` (live audio FFT), `trails{mode: motion|exposure|streaks}`.
- `add_shadow`, `update_shadow`, `remove_shadow` (`drop|inner`, `x`, `y`, `blur`, `spread`, `color`, `opacity`, `blendMode`, `showBehind`, `offsetSpace: world|layer`).
- `set_crop`, `set_layer_mask` (`rectangle|ellipse` + `inset`/`cornerRadius` | `anchors` + `contours` | `fromAssetId`, `feather`, `inverted`, `opacity`, `expansion`), `set_layer_matte` (`sourceId`, `mode: alpha|alphaInverted|luma|lumaInverted`).

### 3.7 Groups, Frames, Auto-Layout, MoGraph Cloners & Components (20 ops)
- `group_assets`, `ungroup_assets`, `set_group_pivot`, `resize_group`, `add_group_animation`, `update_group_animation`, `remove_group_animation`, `set_group_effects`.
- `add_frame`, `frame_assets`, `set_frame_options` (`clipContent`, `membersFollow`, `layoutGuides`), `set_frame_membership`, `set_frame_layout` (`enabled`, `direction: row|column`, `wrap`, `gap`, `rowGap`, `padding`, `align`, `justify`, `widthSizing`, `heightSizing`), `set_layer_sizing` (`fixed|hug|fill|relative`, `min/max`, `constraints`, `layoutPositioning: auto|absolute`).
- `arrange_frame` (`grid|circle|sphere|path`, `repeat 1–1000` up to 5000 total/shot, `repeatOrder: alternate|random`, `repeatSeed`, `shuffle`, `faceCamera`, 5 static field effectors `twist|depth|scale|fade|scatter`, morph `atMs`/`durationMs`/`stagger 0–0.9`/`staggerOrder`/`easing`/`spin`).
- `arrange_effect` (all 7 animated effectors: `wave`, `depthWave`, `ripple`, `wander`, `sweepIn`, `push`, `follow` with full dials).
- `create_component`, `insert_component`, `set_component_props`, `detach_component` (typed props: `text|image|color|visible|number|font|choice`).

### 3.8 Animation, Curves, Springs & Presets (10 ops)
- `add_animation`, `update_animation`, `remove_animation`, `set_keyframes` (`2–2000` samples, `replace`, `bakeRest`, `tolerance`, returns `maxError`), `set_entrance`, `set_exit` (all 10 types incl. `mask-sweep`, `rack-focus`), `copy_motion_style`, `apply_template_motion`, `save_easing_preset`, `delete_easing_preset`.
- All **75+ animatable lanes**, all **19 easing presets**, multi-knot piecewise `customEasing` (with `jumpY`), BOTH designer-look `{bounce, bounces, travel, takeoff, side}` AND physics `{stiffness, damping, mass, velocity}` springs, `pin`, `direction: forward|reverse`, `path: {control}`.

### 3.9 Camera Rig & Speed Cuts (9 ops)
- `set_camera_rest`, `add_camera_move`, `update_camera_move`, `remove_camera_move` (`zoom`, `mode: dolly|zoom|dollyzoom`, `rollDeg`, `orbitXDeg`, `orbitYDeg -85..85`, `panDeg`, `tiltDeg -85..85`, `shake`/`shakeFrom 0..1`, all **11 shake variants** `handheld|handheldLoose|walk|run|investigate|carWindow|bike|spaceship|drift|rumble|jitter`, `shakeSpeed 0.25–3`, `align`/`alignFrom`, independent per-channel `channels`, `resetChannels`).
- `add_camera_cut`, `update_camera_cut`, `remove_camera_cut`, `set_auto_camera` (`calm|balanced|snappy`, `zoom 1.25–4`), `add_speed_cut` (`in|out`, `durationMs 200–2000`, `ratio 1.5–5`, `curve: expo|snap`, `mode`).

### 3.10 All 34 Built-In GPU Effects, Cinema Color Grade & Custom GLSL (12 ops)
- `set_effects`, `add_effects_layer`/`add_adjustment_layer`, `set_effects_layer`/`set_adjustment_effects`, `add_effect_animation`, `update_effect_animation`, `remove_effect_animation` (all 14 shot lanes), `apply_look` (**all 24 looks**), `track_grade_window` (planar/optical-flow power window tracker), `create_custom_effect`, `update_custom_effect` (validated GLSL ES 3.00 `vec4 effect(vec2 uv)`, up to 16 controls, 3 map sockets).
- **All 34 Built-In Effects (Zero Omissions):** `depthOfField` (`spherical|anamorphic|vintage|portrait`), `bloom` (`classic|deep`, 9 shapes incl. `star|streak|drip|dots|image`, `copies 1–12`, `toneMap`, `dispersion`), `atmosphere` (`fog|mist|haze|mistHeight`), `vignette`, `motionBlur` (`shutterAngle 0–360`, `samples 1–32`), `chromaticAberration`, `filmGrain` (all 7 stocks, tone zones, 4 blend modes, rate, per-channel), `ghost`, **full `colorGrade`** (all **19 camera/HDR input spaces**, `noiseReduction`, `output.transform: auto|drt|film|lut|none`, `film` 4 negatives × 4 prints + `printerLights{r,g,b,density}` + `bleach` + `halation`, `.cube` 3D `lookLut`, `nodes[]` with primaries + **all 9 curves** + **OkLCh `qualifier`** + **up to 8 tracked `windows`** + `cleanup`), `gradientMap` (5 presets), `edgeFade`, `glitch`, `fisheye`, `lensDistortion`, `displace`, `glass`, `transform`, `blur`, `directionalBlur`, `glow`, `levels`, `tint`, `fill`, `brightness`, `contrast`, `grayscale`, `hueRotate`, `invert`, `saturate`, `sepia`, `channels`, `rgbSplit`, `gradientWipe`, `stopMotion` (`hold 2–12`), plus universal `maps`, `mask`, `wiggle`, and `fx:<type>.<param>:<effectId>` lanes.

### 3.11 NLE Video, Full FFmpeg Audio DSP Rack & Captions (23 ops)
- `trim_video`, `split_layer`, `cut_layer_range`, `delete_layer_piece`, `slip_layer_piece`, `move_layer_piece`, `remove_silences` (`sensitivity`, `minPauseMs`, `paddingMs` + atomic ripple of shot-anchored sounds & captions), `freeze_frame`, `set_video_speed` (`0.1–16`, `pieceIndex`), `set_video_reversed`, `set_video_audio` (`volume 0–4`, `muted`, `pan -1..1`, `fadeInMs/OutMs`), `detach_video_audio`, `remove_video_audio`.
- `search_sounds` (10-category local/procedural SFX library), `add_sound` (`align: peak|start`, `anchor_shot_id?`), `move_sound`, `set_audio_mix`, `normalize_audio` (`-1 dBFS`), `set_audio_effects` (`eq` 5 band types, DJ `filter`, `compressor` + `sidechainAssetId`, `distortion: tape|tube|console|fuzz`, ms/BPM-sync `pingPong` `delay`, `reverb: room|hall|plate|cavern`, `voice: natural|podcast|broadcast|cinematic|intimate` + `amount` + `targetLufs -30..-8` + all 7 trims `clean|deEss|body|presence|air|leveling|density`), `automate_audio` (all 7 lanes: `volume|pan|filterHighpass|filterLowpass|reverbMix|delayMix|distortionMix`).
- `add_captions` (`bold-pop|karaoke|subtitle`), `set_captions` (`highlight: none|color|fill|pop`, `scale 1–1.6`, `maxWordsPerLine`, `maxCharsPerLine`, `lines 1|2`), `edit_transcript`.

---

# PART IV — LAYER 3: THE SUPERIORITY FLYWHEEL (BEYOND RAYLIGHT)

1. **`bind_signal` / `unbind_signal` (Universal Signal & Audio-Reactive Routing)**:
   - Bind `{ source: "audio_fft"|"rms"|"beat_onsets"|"speech_envelope"|"layer_prop", band?: "sub"|"bass"|"mid"|"high", sourceAssetId?, sourceProp?, gain, offset, clamp?: [min, max], smoothMs, attackMs, releaseMs }` directly onto **any** of the 75+ animation, camera, shader, or `fx:*` parameters.
2. **`save_blueprint`, `apply_blueprint`, `list_blueprints` (Compounding Personal Motion Library)**:
   - Extract any shot or multi-layer/camera/effect/audio rig into a parameterized local JSON blueprint (`blueprints/<slug>.json`) with typed slots (`footage`, `text`, `brand`, `durationMs`), then instantiate it on new content in 1 call.
3. **`reverse_motion` (Inverse Reference Analysis)**:
   - Given any reference MP4, run `media_scenes` + `media_hear` + frame color/luminance/motion-energy sampling to output a structured timing/cut/beat/pacing/palette skeleton ready to drive `apply_edits` or `apply_blueprint`.
4. **Full Local Power Tools (Zero Credits, Zero Sandboxes)**:
   - `run_script` — atomic JS execution `async (api) => ...` against the live project (read, measure, lay out, mutate in 1 undo step).
   - `code_to_layers` — convert React TSX/JSX + Tailwind into native `cue` frames/text/shapes/images/icons.
   - `get_brand`, `update_brand`, `extract_brand` (URL palette/font/mark scraper + motion rulebook).
   - Complete visual/audio oracle suite: `get_shot_details`, `explain_pose`, `get_op_reference`, `render_stills` (with `region` + `layers[].px` calibration), `render_filmstrip` (`4|6|9`), `render_waveform` (waveform + spectrogram + visual beat markers), `render_ab` (before/after comparison), `check_sync`, `measure_frame`.

---

# PART V — DEFINITION OF DONE (NAKED-PIXEL & BENCHMARK GATES)

v0.2 ships **only** when all 6 gates pass on `main`:
1. `npm run typecheck` = 0 errors; `npm test` passes across math/springs/knotted-beziers, all 136 ops + rollback, WebGL2 compilation of all 16 shader backdrops + all 34 effects + custom GLSL `cx_*`, `colorGrade` 19 CSTs/9 curves/OkLCh qualifier/tracked window, `bind_signal`, FFmpeg DSP rack, `run_script`, `code_to_layers`, blueprints, and CLI/MCP parity.
2. **Export Speed:** 1080×1920 30fps export runs at **≥15 fps** via parallel Chromium workers (print exact measured fps).
3. **Pro Codec Verification:** Verify `mp4` + at least one 10-bit/alpha pro codec (`prores-4444` or `hevc-10bit`) via `ffprobe`.
4. **Naked-Pixel Studio Showcase (`out/v0.2-proof.mp4` + `out/v0.2-proof-filmstrip.png`):**
   - 15-second 1080×1920 @ 30fps film that genuinely looks like a studio motion-design reel:
     - **Shot 1:** Animated GPU `silk`/`meshGradient` shader + `filmGrain` (`daylight`) + 2.5D camera `dolly` + `handheld` shake + kinetic variable-font typography with substring accent, masked spring word-stagger, and `bind_signal` beat-reactive `bloom`.
     - **Shot 2:** Full-bleed talking-head footage (zero gray borders) with `cut_silences` (rippling anchored SFX), `colorGrade` (`cinema` look + tracked power window), `vignette`, styled kinetic captions, and a frosted `liquidGlass` + squircle + inner-shadow callout card following a curved spatial path.
     - **Shot 3:** `create_component` card cloned via `arrange_frame` (`grid`, `repeat: 12`) animated with `arrange_effect` (`sweepIn` + `wave`) + live custom GLSL `cx_*` shader pass + `add_speed_cut`.
     - **Shot 4:** High-contrast editorial outro with `pathReveal` vector accent, `depthOfField` rack focus, `motionBlur`, and clean audio filter sweep fade-out.
     - **Audio:** Real mixed audio + EQ + sidechain compressor + reverb/delay + automated lowpass sweep + `-14 LUFS` `loudnorm` (zero harsh sine bleeps).
5. **Zero Visual Lint Errors:** `measure_frame` across every 300ms + final shot frames = 0 overlaps, 0 text overflows, 0 unintentional clips.
6. **Direct `main` Commits:** Clean milestone commits directly on `main`, `out/` gitignored, exact `ffprobe` + fps + filmstrip inspection reported.

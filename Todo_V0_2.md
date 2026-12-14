# `todo-v0.2.md` — `cue` v0.2 Master Goal Board

## [Locked Constraints]
- **Scope:** 100% full-capacity parity with every non-excluded Raylight capability (zero nerfed dials, zero missing effects, zero dropped params) **PLUS** 4 compounding architectural capabilities Raylight lacks.
- **Explicit Exclusions (Do NOT build in v0.2):**
  1. 3D engine (`.glb`/`.fbx`/`.usdz` models, skeletal clips, 3D PBR lights/rooms/materials/device desks).
  2. Vector CAD booleans (`combine_shapes`, `shape_build`, `paint_path_regions`, `outline_stroke`, `cut_path`, `erase_path_segment`).
  3. After Effects & Figma importers.
  4. Full frontend editor UI (interactive canvas/timeline/inspector app, HTML/CSS Screens prototyping, comments/takes/share pages).
- **Execution:** Local Claude Code commits directly on `main` (`apphandoff/cue`, extending `7f45e50`). Zero stubs, zero no-op schema fields, judged strictly by naked pixels of `out/v0.2-proof.mp4` + `out/v0.2-proof-filmstrip.png`.

---

## [P0] Irreducible Engine Base & Hidden-Channel Bus
- [ ] **Linear/HDR + OkLCh Color Pipeline:** Float16 WebGL2 FBO working space with 19 camera/HDR input transforms (S-Log3, LogC3/4, V-Log, C-Log2/3, RED, AppleLog, HLG, PQ, Rec.709, sRGB) and film/DRT/LUT output transforms.
- [ ] **Hybrid DOM + SVG + WebGL2 Compositor:** Persistent keyed DOM patching (zero `replaceChildren` teardown), offscreen FBO render targets per group/comp/adjustment layer, and full WebGL2 shader pipeline.
- [ ] **Hidden-Channel Bus:** Unified per-frame/per-clip auxiliary channels (`alpha`, `luma`, `optical_flow`/planar track, `audio_fft` sub/bass/mid/high, `rms`, `beat_onsets`, `speech_envelope`, `measured_bounds`) routable into any parameter via `bind_signal`.
- [ ] **Fast Parallel Export & Smooth Preview:** Multi-page Chromium worker pool + fast frame capture hitting **≥15 fps** on 1080×1920 30fps, supporting all 7 pro codecs (`mp4`, `prores-422-hq`, `prores-4444`, `dnxhr-hqx`, `hevc-10bit`, `h264-10bit`, `vp9-10bit`, `720p|1080p|4K`, `24–60fps`), plus smooth `<video>`-backed preview.

## [P0] 100% Parity-Plus Motion, Effects, Color, Typography & Audio Core
- [ ] **Comps, Shots & Timeline:** Multi-comp (`create/update/duplicate/delete/reorder_comp`, `move_layers_to_comp/canvas`, `save_as_video`), ripple `insertAtMs` shots, `split_shot`, `set_animate_on` (1–12 step-frame), `set_safe_zone`, colored span markers.
- [ ] **All 6 Background Modes + All 16 GPU Shaders:** Solid, 5 gradient types (incl. 1–16 node OkLab `mesh`), noise, image, and all 16 real-time shader presets (`silk`, `undertones`, `mosaic`, `meshGradient`, `warp`, `grainGradient`, `prism`, `halo`, `shift`, `lineScreen`, `dotMatrix`, `watercolor`, `voxels`, `acrylic[5]`, `geode`, `stipple[3]`) with all 6 knobs.
- [ ] **All 34 Built-In GPU Effects + Cinema `colorGrade` + Custom GLSL `cx_*`:** Every single one of the 34 effects at full dial depth (incl. 9-shape `bloom`, 7-stock `filmGrain`, 4-bokeh `depthOfField`, `motionBlur` up to 32 samples, `atmosphere`, full node-graph `colorGrade` with 9 curves + OkLCh qualifier + 8 planar-tracked power windows + 4×4 film negative/print/halation + `.cube` LUTs, all 24 `apply_look` presets, universal `maps`/`mask`/`wiggle` sockets, and live validated GLSL `create_custom_effect` / `update_custom_effect`).
- [ ] **Motion Physics (75+ Lanes):** All 19 easing presets, multi-knot piecewise Béziers with `jumpY`, dual spring solver (designer `{bounce,bounces,travel,takeoff,side}` + physics `{stiffness,damping,mass,velocity}`), `set_keyframes` auto-fitter (`2–2000` samples), 2D/3D spatial `path` + `followPath`, `copy_motion_style`, `apply_template_motion`, `save/delete_easing_preset`.
- [ ] **Full Camera Rig:** `dolly|zoom|dollyzoom`, `rollDeg`, `orbitXDeg`, `orbitYDeg`, `panDeg`, `tiltDeg`, all 11 shake variants, independent per-channel `channels` timing/curves, `add_camera_cut`, `set_auto_camera`, `add_speed_cut`.
- [ ] **Paint Stacks, Shadows, Layer FX, Masks & Mattes:** 8-paint stack (`solid|gradient|image` with 7 image adjustments + 18 blend modes + 6 animatable fill lanes), 16 `drop|inner` shadows, all 16 layer FX (`liquidGlass`, `warp`, `fabric`, `screen`, `agentGlow`, `spectrum`, `trails`, `backdropFilters`), vector/shape masks + alpha/luma track mattes.
- [ ] **Full Rich Typography:** Substring run styles, gradient/mesh fills, glyph strokes, OpenType + variable `fontAxis:*`, text box sizing/truncation, kinetic `set_text_entrance`/`exit` (line/word/char stagger, 3 orders, 4 pacings, typewriter+glow+caret, mask-sweep).
- [ ] **Groups, Frames, Auto-Layout, MoGraph & Components:** Pivots, group animations/effects, clipping/auto-layout frames, child sizing/constraints, `arrange_frame` (`grid|circle|sphere|path`, `repeat` up to 1000/5000, 5 static field effectors, morph transitions), all 7 `arrange_effect` animated effectors (`wave|depthWave|ripple|wander|sweepIn|push|follow`), typed reusable components (`create/insert/set/detach_component`).
- [ ] **Full NLE Video, Audio DSP Rack & Captions:** All piece ops (`split/cut/delete/slip/move/freeze/speed/reverse/detach/remove_audio`), shot-anchored `remove_silences` rippling, 10-category local/procedural SFX `search_sounds` + peak-aligned `add_sound`/`move_sound`, `normalize_audio`, full FFmpeg DSP (`eq` 5-band, DJ `filter`, `compressor` + `sidechainAssetId`, 4 `distortion` modes, ms/BPM-sync `pingPong` `delay`, 4 `reverb` spaces, 5 `voice` presets + `targetLufs` + 7 trims), all 7 `automate_audio` lanes, styled `add_captions`/`set_captions`/`edit_transcript`.

## [P1] Superiority Layer (What Beats Raylight Outright)
- [ ] **Universal Signal Routing (`bind_signal`):** Bind audio FFT bands, RMS, beat onsets, speech envelope, or any layer property to any of the 75+ animation/effect/camera/shader params.
- [ ] **Motion Blueprints & Inverse Extraction (`save_blueprint`, `apply_blueprint`, `reverse_motion`):** Parameterized reusable choreography blueprints + automatic cut/beat/pacing/color-palette extraction from any reference video.
- [ ] **Live Scripting, Code-to-Layers & Brand Extraction:** Atomic `run_script`, React/Tailwind `code_to_layers`, and `get_brand`/`update_brand`/`extract_brand`.

## [P2] Proof & Verification Gate
- [ ] **100% Op/Tool Parity Tests + CLI/MCP Parity + Export Speed ≥15 fps + Zero Lint Errors.**
- [ ] **Studio-Grade Naked-Pixel Showcase (`out/v0.2-proof.mp4` + `out/v0.2-proof-filmstrip.png`):** 15s 1080×1920 + 1920×1080 dual-format reel exercising shader backdrops, 2.5D camera + handheld shake + speed cuts, kinetic typography, full-bleed graded footage with tracked power window + audio-reactive `bind_signal` bloom/spectrum, MoGraph cloner + wave effector, custom GLSL `cx_*` shader, and mastered `-14 LUFS` sidechain-ducked audio.

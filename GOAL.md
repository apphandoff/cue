# Claude Code Monster-Mode Goal Directive — `cue` v0.2

Place `plan-v0.2.md` and `todo-v0.2.md` in the root of `apphandoff/cue`, then give Claude Code this exact goal directive:

---

You are building `cue` v0.2 directly on `main` in `apphandoff/cue`.

Read `todo-v0.2.md` and `plan-v0.2.md` in full before writing a single line of code, then inspect the existing v0.1 codebase (`src/`, `tests/`).

### The Goal
Make `cue` v0.2 **strictly equal to or more capable than Raylight on every single non-excluded domain**—zero missing features, zero nerfed dials, zero stubs—while adding 4 compounding superpowers Raylight doesn't have (`bind_signal` audio/property reactive routing, parameterized motion `blueprints`, `reverse_motion` reference extraction, and uncapped local `run_script` + live custom GLSL `cx_*` forging).

The ONLY 4 things excluded from v0.2 are:
1. 3D engine (`.glb`/`.fbx`/`.usdz` models, skeletal clips, 3D PBR lights/rooms/materials/device desks)
2. Vector CAD booleans (`combine_shapes`, `shape_build`, `paint_path_regions`, `outline_stroke`, `cut_path`, `erase_path_segment`)
3. After Effects & Figma importers
4. Full frontend editor UI / HTML Screens prototyping

Everything else in `plan-v0.2.md` ships at **100% full dial capacity**.

### Architectural Mandate
Keep v0.1's clean core (`store.ts`, `cli.ts`, `mcp.ts`, `ffprobe.ts`, `hear.ts`) and build the v0.2 engine cleanly in 5 verifiable milestones committed directly to `main` (no PRs, no side branches):

1. **Milestone 1 — Core Schema, Math, Signals & Full 136-Op Engine:**
   - Upgrade `schema.ts`, `math.ts`, `ops.ts` to full v0.2: multi-comp DAG, shot-anchored audio rippling, 75+ animatable lanes, 19 easings, multi-knot piecewise Béziers with `jumpY`, dual springs (designer + physics), `set_keyframes` fitter, spatial paths + `followPath`, full multi-channel 2.5D/3D camera + 11 shake variants + cuts + speed cuts, hidden-channel signal bus (`audio_fft`, `rms`, `beat_onsets`, `speech_envelope`) + `bind_signal`, and all 136 atomic ops with `$ref` and rollback.
2. **Milestone 2 — Float16 WebGL2 Compositor, 16 Shader Backdrops, 34 GPU Effects & Cinema Color Grade:**
   - Build `src/renderer/gl.ts` + upgrade `stage.html` to keyed persistent DOM + Float16 WebGL2 FBO compositing.
   - Implement all 6 background modes + all 16 GPU shader presets, all 8-paint stacks (18 blend modes) + 16 shadows + masks/mattes + all 16 layer FX (`liquidGlass`, `warp`, `fabric`, `screen`, `agentGlow`, `spectrum`, `trails`), all 34 built-in GPU effects at full dial depth (including 9-shape `bloom`, 7-stock `filmGrain`, 4-bokeh `depthOfField`, `motionBlur`, full node-graph `colorGrade` with 19 camera CSTs + 9 curves + OkLCh qualifier + 8 planar-tracked power windows + 4×4 film negative/print/halation + `.cube` LUTs + 24 looks), and live validated GLSL `create_custom_effect` / `update_custom_effect`.
3. **Milestone 3 — Rich Typography, MoGraph Cloner, Components & Local Power Tools:**
   - Full substring rich-text styling, OpenType/variable `fontAxis:*`, strokes/gradients, kinetic staggers/typewriter/mask-sweep, Iconify `search_icons`/`add_icon`/`swap_icon`, auto-layout frames + sizing/constraints, `arrange_frame` (`grid|circle|sphere|path`, up to 5000 instances, 5 static fields, morphs) + all 7 `arrange_effect` animated effectors, typed components, `run_script`, `code_to_layers`, `get/update/extract_brand`, `save/apply_blueprint`, `reverse_motion`.
4. **Milestone 4 — NLE Piece Ops, Full FFmpeg Audio DSP Rack, Parallel ≥15 fps Export & Smooth Preview:**
   - All NLE piece ops + shot-anchored `remove_silences`, 10-category SFX + peak-aligned `add_sound`/`move_sound`, full FFmpeg DSP (`eq`, DJ `filter`, `compressor` + sidechain, 4 distortions, ms/BPM-sync `pingPong` delay, 4 reverbs, 5 voice presets + 7 trims + `targetLufs`), all 7 `automate_audio` lanes, styled captions + `edit_transcript`.
   - Parallel multi-page Chromium worker pool export hitting **≥15 fps** on 1080×1920 30fps across all 7 pro codecs (`mp4`, `prores-422-hq`, `prores-4444`, `dnxhr-hqx`, `hevc-10bit`, `h264-10bit`, `vp9-10bit`), plus smooth `<video>`-backed preview.
5. **Milestone 5 — Studio-Grade Naked-Pixel Showcase & Hard Verification:**
   - Build and render `out/v0.2-proof.mp4` + `out/v0.2-proof-filmstrip.png` (15s 1080×1920 @ 30fps) matching every visual and audio bar in Part V of `plan-v0.2.md`.
   - **Visually inspect `out/v0.2-proof-filmstrip.png` yourself.** If a single frame looks muddy, cramped, bordered, collided, or amateur, fix the craft and re-render until it genuinely looks like a studio reel.

Report back only when `tsc --noEmit` is clean, all tests pass, export speed is ≥15 fps, `measure_frame` lint is 0, `ffprobe` verifies video/audio/loudness, and you have visually verified the rendered filmstrip.

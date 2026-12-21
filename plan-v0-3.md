# `plan-v0.3.md` — `cue` v0.3 Engineering Specification

Mapped 1-to-1 to `todo-v0.3.md`. Base commit: `4582d21` on `main` (`apphandoff/cue`). Every tool family in `tools.md` and every compounding capability in `features.md` ships at 100% dial fidelity with zero stubs.

---

## Part I — Compounding Engine Architecture (`[F1]`–`[F9]`)

### `[F1]` Live Project-Wide `style_tokens` (`src/schema.ts`, `src/tokens.ts`, `src/ops/power.ts`)

* Add `tokens: Record<string, string | number>` on `ProjectSchema` with standard defaults:
  * Colors: `$accent`, `$bg`, `$surface`, `$ink`, `$ink_muted`, `$glow`.
  * Typography: `$font_hero`, `$font_body`, `$font_accent`.
  * Surface: `$grain_intensity`, `$shadow_opacity`, `$corner_radius`, `$vignette`.
* Any color, font, or numeric surface dial in any op/item/effect accepts a `$token_name` reference.
* Resolve `$token` values dynamically at scene evaluation (`src/renderer/scene.ts`) — never bake into item fields — so updating a token updates the entire project instantaneously.
* Ops/tools: `set_token({ key, value })`, `swap_theme({ tokens })` (atomic multi-token swap).

### `[F2]` Declarative `space_templates` (`src/spaces.ts`, `src/tools.ts`)

* Pure declarative JSON Space Blueprint (`spaces/<name>.json`): canvas settings, `tokens`, tracks, semantic depth planes, look grades, animation defaults, `dial_defaults`, and `typed_slots` (`a_roll`, `b_roll[]`, `cutout_subject`, `accent_color`, `headline_texts[]`). Zero scripts or imperative code.
* Tools:
  * `save_space({ project, name, slots })`: strips raw local file paths, parameterizes slot references, writes clean JSON blueprint.
  * `clone_space({ space, path })`: instantiates a fresh project directory in `<10ms`.
  * `bind_slots({ project, bindings })`: maps raw video/image/audio paths and text values into all named slots in one atomic call.

### `[F3]` Composable `macros` (`src/macros.ts`, `src/ops/power.ts`)

* Pure data-driven macro registry (`define_macro`, `apply_macro`, `list_macros`).
* A macro spec defines `name`, `exposed_dials` (typed schema + defaults), and a deterministic expansion template compiling strictly into standard `apply_edits` ops (so all resulting layers, animations, and masks are 100% editable and inspectable afterward).
* Built-in starter macros shipped as declarative specs:
  * `flicker_stack({ clips, cadence_frames, plane, mask, ... })`
  * `stagger_cards({ items, layout: "line"|"grid"|"fan", stagger_ms, spread_angle, shadow, ... })`
  * `depth_headline({ subject_id, hero_text, accent_text, accent_color, ... })`

### `[F4]` Relative Timeline `anchors` (`src/anchors.ts`, `src/math.ts`, `src/ops/timeline.ts`)

* Add `markers: Array<{ id, name, time_ms }>` and optional `anchor` expressions on items, moves, transitions, and sounds.
* Expression grammar: `@marker_name`, `item_id.start`, `item_id.end`, `shot_id.start`, `shot_id.end`, plus frame (`±Nf`) or ms (`±Nms`) offsets (e.g., `clip_A.end - 3f`, `@drop - 150ms`).
* `anchor_lock: string` binds an item's start/end to a parent item/clip so trims, slips, or ripples update all attached captions, cutouts, transitions, and graphics automatically.
* `pin_to_range: string` stretches/trims a background, scrim, or effect layer to match the exact `[start, end]` span of a target clip or group.
* Evaluate anchors topologically (cycle detection throws clean `EditError`).

### `[F5]` Atomic `apply_edits` + Named `checkpoints` (`src/store.ts`, `src/tools.ts`)

* Extend `.cue/checkpoints/<name>.json` for `<1ms` named project state snapshots (zero media duplication):
  * `save_checkpoint({ project, name })`
  * `revert_checkpoint({ project, name })`
  * `diff_checkpoints({ project, from, to })` returning structured layer/dial/token delta.

### `[F6]` Fast Multi-Modal Visual Inspection (`src/power.ts`, `src/renderer/filmstrip.ts`, `src/tools.ts`)

* `render_still`: exact frame(s) -> PNG in ms.
* `render_filmstrip`: `N`-frame labeled contact sheet (`3×3`, `4×4`, etc.).
* `render_cut_joins`: automatically locates every shot/cut boundary and renders a single contact sheet with one row per cut showing `[-2f, -1f, cut, +1f, +2f]` labeled with frame numbers and cut index.
* `render_range({ project, start_ms, end_ms, output_path, quality: "draft" })`: fast 1–2s draft MP4 of any sub-window.
* `render_ab`: side-by-side comparison PNG of two checkpoints or dial variations.

### `[F7]` `50+ fps` Local GPU Engine & `chunk_render_cache` (`src/media/export.ts`, `src/media/matte.ts`, `src/renderer/browser.ts`)

* **Range-only matting + `matte_cache`:** `extract_matte` processes strictly `[in_point, out_point]` and caches by `sha1(source_hash, in_ms, out_ms, matte_dials)`.
* **2-second `chunk_render_cache`:** Partition timeline into 2.0s GOP-aligned segments. Compute SHA-256 over each segment's resolved `FrameScene` slice + media hashes + active `tokens` + codec/resolution. Cache encoded `.mp4` segments under `.cue/cache/chunks/<sha256>.mp4`. On re-export, render only modified segments and stream-copy concat (`-c copy`) with monotonic timestamp regeneration.
* **Zero PNG disk thrash:** Keep direct in-memory GPU frame streaming (`WebCodecs` hardware AVC / `h264_nvenc` fallback / direct FFmpeg stdin pipe) — never write per-frame PNGs to disk during export.
* **Warm `asset_and_font_cache`:** Persist decoded textures, procedural grounds, and loaded fonts across preview/export frames inside the persistent Chromium worker pool.
* Target: **`50+ fps`** on GTX 1050 Ti (minimum **`>= 30 fps`** floor on heavy multi-layer composites).

### `[F8]` `<50ms` Mechanical `preflight` + `color_tag_and_pts_check` (`src/preflight.ts`, `src/media/export.ts`)

* `preflight({ project })` executes in `<50ms` (pure mechanical integrity, zero creative taste heuristics):
  * `media_and_font_check`: all referenced media, LUTs, and fonts exist and probe cleanly.
  * `bounds_and_trim_check`: no negative durations, out-of-range source trims, or dangling layer/anchor/token refs.
  * `matte_coverage_check`: samples cached matte frames to flag `0%` empty or `100%` solid-white cutouts.
  * `canvas_clip_check`: flags visible layers positioned completely outside canvas bounds.
* `color_tag_and_pts_check` inside `verifyVideo`:
  * Probes container `color_primaries`/`color_transfer`/`color_space` (`bt709`) AND H.264 VUI bitstream tags (`colr`/`nclx` parity).
  * Scans `ffprobe -show_packets` across concatenated chunks to guarantee strictly monotonic PTS and DTS with zero negative deltas or duplicate timestamps.

### `[F9]` Token-Efficient Dual CLI + MCP Surface (`src/tools.ts`, `src/cli.ts`, `src/mcp.ts`)

* Expose compact tool declarations by default (short 1-line descriptions + core required keys) and add `get_tool_schema({ name })` returning the full JSON Schema for any tool or op on demand.
* Guarantee 100% identical JSON input/output parity across `cue` CLI and `cue-mcp`.

---

## Part II — All 13 Studio Tool Families (`[T1]`–`[T13]`)

Every dial from `tools.md` wired end-to-end into `schema.ts`, `ops/*.ts`, `renderer/{scene,gl,shaders,page}.ts`, and `media/audio.ts`:

### `[T1]` `cut_clips` & Timeline Layout

* Trim/split/slip/ripple (`in_point`, `out_point`, `split_at`, `slip_source`, `ripple_delete`).
* Semantic depth `plane` (`bg | behind_subject | subject | front | hud`) mapped to deterministic z-bands (`0`, `100`, `200`, `300`, `400`) with intra-plane `layer_order`.
* `concat_clips`, `insert_gap`, `auto_normalize` (resolution/fps/sample-rate matching), `speed_ramp` (keyframed speed curve), `loop_mode` (`none | repeat | ping_pong`), `time_offset`.
* `fit_mode`: `cover | contain | blurred_bg_fit` (with `blurred_bg_dials: { blur_radius, dim_brightness, desaturate }`), `reframe_crop` (`focus_x`, `focus_y`, `zoom`), `split_screen` (`top_bottom | left_right | grid_2x2 | three_panel` + `divider_width`, `divider_color`), `pip_window` (`x, y, w, h, corner_radius, border_width, border_color, shadow, inner_pan_x/y`), `group_layers`, `duplicate_layer`.

### `[T2]` `cut_out` (Zero-Halo Isolation, Styling, Clones & Pivot Rigging)

* Isolation `mode`: `person` (existing 4.38 MB SegFormer + geodesic refinement), `object` (lightweight salient object/box segmentation), `white_bg_key`, `black_bg_key`, `luma_key`, `chroma_key` (GPU GLSL keyers for instant zero-ML keying).
* Seam-erasure dials: `time_range`, `edge_feather`, `edge_choke`, `temporal_smooth`, `invert`, **`halo_clean`** (color decontamination pass replacing semi-transparent edge RGB with nearest interior opaque foreground color to eliminate background spill), and **`light_wrap`** (blurred background bleed composited onto cutout perimeter by `radius_px`, `intensity`).
* Cutout `style`: `natural`, `glowing_silhouette` (`fill_color`, `glow_color`, `glow_radius`, `glow_intensity`), `monochrome_print` (high-contrast B&W + grain), `painted_halo` (`halo_color`, `halo_width_px`, `brush_roughness` via noise-displaced alpha dilation shader), `translucent_glass` (luma-driven alpha + edge Fresnel boost), plus directional `drop_shadow`.
* Cloning & Echoes: `clone_count`, `clone_layout` (`offset_x`, `offset_y`, `scale_step`, `mirror_x`), `echo_delay_frames` (`opacity_falloff`, `tint_color`).
* Piece Splitting & Pivot Rigging: `split_mask` (`straight | curved | zigzag` line dividing cutout into two linked sub-plates), `hinge_pivot` `(x, y)`, keyframeable `open_angle`, `interior_fill` (color/gradient/texture), `edge_ao_shadow` (`width_px`, `opacity`), `clean_plate_fill`.

### `[T3]` `masks_and_reveals`

* Shapes: `rectangle`, `letterbox_bars`, `circle_ellipse`, `vertical_strips`, `horizontal_strips`, `diagonal_band`, `multi_panel_grid`, `custom_polygon`, `zigzag_tear` + `geometry_dials`, `feather_px`, `expand_px`, `invert`.
* 4-side independent `edge_fade` (`top, right, bottom, left` px).
* Animated `reveal_progress` (`0..1`), `travel_direction` (`left|right|up|down|center_out|custom_angle`), `strip_stagger_ms`, `speed_curve`, `lock_to_screen` (world-locked vs. layer-locked mask matrix).
* Track mattes (`matte_source`, `matte_mode: alpha|alpha_inverted|luma|luma_inverted`).

### `[T4]` Universal `in_out_animations` (`src/math.ts`, `src/renderer/scene.ts`)

* Apply uniformly to any video, image, cutout, card, shape, or text layer (`phase: in | out | hold_loop`).
* All 17 moves: `fade`, `blur`, `rack_focus`, `slide`, `scale_pop`, `slam` (oversized drop + optional micro-shake), `wipe`, `split_reveal`, `tile_flash`, `rotate_swing`, `flip_3d`, `typewriter`, `glitch_snap` (decays strictly to `0` on lock), `wave_float`, `blink_flicker`, `path_draw`, `arc_fan`.
* Physical curve math (`src/math.ts`):
  * `settle`: critically damped analytic response ($\zeta = 1.0$, zero overshoot, fast organic landing).
  * `monotone_spline`: Fritsch-Carlson monotone cubic Hermite interpolation across multi-keyframe paths (zero ringing/wobble).
  * `seamless_hold_handoff`: matches $C^1$ exit velocity of `in` directly into continuous `hold_loop` drift.
  * `spring_bounce`, `stagger_delay_ms`, `stagger_order` (`forward|reverse|center_out|random`), `motion_blur`, `stop_motion_boil` (`hold_fps`, `jitter_px`), `anchor_point`.

### `[T5]` Cut-Straddling `transitions` (`src/renderer/scene.ts`, `src/renderer/gl.ts`)

* All 10 types: `hard_cut`, `whip_throw` (`quint_in` out -> cut -> `expo_out` in + directional blur), `silhouette_flash` (flashes incoming cutout glowing silhouette over outgoing clip `2–7f` pre-cut), `rack_focus_cut`, `slide_push`, `window_reveal`, `tile_flash_cut`, `flash_frame`, `glitch_cut`, `dissolve`.
* Dials: `duration_ms`, `straddle_bias` (pre-cut vs. post-cut frame split, e.g., `-3f/+5f`), `direction_angle`, `blur_strength`, `speed_curve`, `flash_color`, `glow_radius`, `target_track` (`background | foreground | all`), and **`carry_velocity`** (extracts outgoing spatial/camera derivative at `cut - 1f` and injects it as initial velocity on incoming `cut + 0f` decay).

### `[T6]` `text_and_captions` (`src/renderer/scene.ts`, `src/renderer/measure.ts`)

* Full typography + `stretch_x`/`stretch_y`, `gradient_fill` (incl. metallic chrome), `outline`, `drop_shadow`, `outer_glow`, `background_box`, `texture_overlay` (clipped inside glyphs).
* `inline_spans`, `two_tier_lockup` (`overlap_px`, `offset_x/y`), `placement_plane` (`front|hud|behind_subject`).
* Precision layout invariants (`src/renderer/measure.ts`):
  * `fixed_slot_layout`: pre-computes final full-line word coordinates before word-by-word reveal so zero words shift horizontally.
  * `shared_word_lock`: matches identical tokens across consecutive text states and pins their exact screen coordinates while animating only changed words.
  * `ink_bounds_align`: measures actual glyph ink bounding boxes (`CanvasRenderingContext2D.measureText` `actualBoundingBoxAscent/Descent/Left/Right`) instead of loose font em-boxes.
  * `auto_clear_stack`: enforces minimum vertical clearance between stacked text/card layers using measured ink bounds so tight/italic/stretched lockups never collide.
* Captions: `word_timings`, `active_word_style` (color/scale/glow/sliding pill), `inactive_word_opacity`, `wipe_highlight`, `light_veil_reveal`, `number_counter`.

### `[T7]` `color_grade_and_looks` (`src/renderer/shaders.ts`, `src/renderer/gl.ts`)

* All 10 one-dial `look_preset` themes (`none`, `teal_warm_skin`, `split_tone_film`, `high_contrast_bw`, `silver_gelatin`, `warm_amber`, `deep_crushed`, `vintage_faded`, `cinema_kodak`, `custom_cube_lut`) + `look_strength`.
* Full primaries, `lift_gamma_gain`, `tone_curve`, `color_ramp_lut` (2–5 stop luminance mapping), **`oklab` `blend_space`** for gradients/ramps/cross-color blends, **`skin_protect`** (OkLCh skin-hue/chroma mask shielding faces `0..100%` from stylized background grades), `hsl_qualifier`, `hue_shift`, `power_window`, `vignette`, `halation`.

### `[T8]` `backgrounds_and_scrims` (`src/renderer/shaders.ts`, `src/renderer/scene.ts`)

* `solid`, `linear_gradient`, `studio_vignette`, procedural WebGL2 grounds: `paper_dot_grid`, `dark_ruled`, `textured_color`, `dark_mesh`, `starfield`, `cloud_stage`.
* Readability overlays: `gradient_scrim` (`bottom|top|left|right`, `height_pct`, `color`, `max_opacity`) and `rule_of_thirds_grid`.

### `[T9]` `effects_and_surfaces` (`src/renderer/shaders.ts`, `src/renderer/gl.ts`)

* Add/upgrade GPU shaders for: 45° `halftone` (dot/line pitch, angle, strength), `texture_overlay` (`cloth_weave | paper_fiber | film_dust` with `fps_cycle`), `stop_motion_boil`, **`anti_banding_dither`** (sub-LSB triangular blue-noise dither applied in the final display-output pass before 8-bit quantization), `radial_blur` (zoom/spin), `crt_screen` (barrel warp, scanlines, flicker, phosphor glow), `light_leak` (directional edge flare + pulse), alongside existing `film_grain`, `gaussian_blur`, `directional_blur`, `depth_of_field`, `bloom`, `chromatic_aberration`, `lens_distortion`/`fisheye`, `rgb_split`, `digital_glitch`, `displace`, `glass_refraction`.

### `[T10]` `cards_shapes_and_graphics` (`src/ops/graphics.ts`, `src/renderer/scene.ts`)

* Cards: `photo_card`, `polaroid_card`, `archival_document` (aged fiber + wear + elevation shadow), `screen_window`, `collage_stack` (curved fan/cluster).
* Badges & HUD: `hook_card`, `label_pill`, `verdict_stamp` (angled double-border distressed stamp), `ranking_list`, `viewfinder_hud` (`REC` blink + corner brackets + timecode).
* Vector callouts: `arrow_path`, `focus_box` (`solid|dashed|corner_brackets` + `flicker`), `highlighter_sweep` (`multiply|screen` rough-edge marker), `redaction_bar`, `hand_drawn_mark` (circle/underline/cross-out/check with roughness), `basic_shapes`.
* Data & explainers: `bar_chart`, `line_chart`, `icon_grid`, `checklist`, `versus_split` — all crisp vector/SVG primitives with animatable `draw_progress` and `stagger_ms`.

### `[T11]` `camera_and_motion` (`src/math.ts`, `src/renderer/scene.ts`, `src/renderer/gl.ts`)

* 2.5D virtual camera: `pan_x/y`, **logarithmic `zoom`** ($\exp(\text{lerp}(\ln z_0, \ln z_1, u))$), `rotation_deg`, `tilt_3d` (`tilt_x_deg`, `tilt_y_deg`, `fov_deg`), **`overscan_clamp`** (computes projected viewport corners and clamps pan/zoom/shake so black edges never appear).
* Behaviors: `punch_in`, `continuous_drift`, `spline_journey` (`monotone_spline`), `handheld_wiggle`, `impact_shake`, `layer_depth_z` parallax.
* Velocity-adaptive **`camera_motion_blur`**: computes instantaneous camera/layer velocity magnitude to adapt sample count (`1×` on static holds up to `10–12×` on fast whips/impacts) with **`cut_aware_shutter`** clamping the shutter window strictly inside `[shot.start, shot.end]` so blur never smears across hard cuts.

### `[T12]` `audio_and_sfx` (`src/media/audio.ts`, `src/media/sfx.ts`)

* `trim`, `volume_db` (`-70..+12 dB`), `fade_in_out` (`linear|log|exp`), `pan`, `pitch_shift` (semitones), `ducking`, **`hard_mute_drop`** (instant `-70 dB` drop over `15–30ms` + clean recovery), `loop_bed`.
* `sfx_place` with built-in procedural/foley bank (`camera_shutter`, `whoosh`, `pop`, `tick`, `crack`, `boom`, `glitch`, `riser`, `shimmer`), `peak_align_ms`, `variation_seed`.
* `audio_filter` (`low_pass`, `high_pass`, `telephone_bandpass`, `reverb_room`), `compressor`, `loudness_master` (`-14 LUFS`, `-1.0 dBTP`).

### `[T13]` `project_and_export` (`src/media/export.ts`, `src/tools.ts`)

* Canvas presets (`1080×1920`, `1920×1080`, `1080×1350`, `1080×1080`, custom panoramic), `fps` (`24|30|60`), `bt709`.
* `export_video` (`h264`, `h265`, `prores`, `alpha_webm`, `crf`, `hardware_accel`, `faststart`, `audio_bitrate`) + **`export_slices`** (slices panoramic canvas into seamless carousel PNG/MP4 panels) + `undo`/`redo`.

---

## Part III — 3 Distinct `30–45s` Showcase Films & Ship Gate (`[S1]`–`[S4]`)

Every showcase film must be built strictly through `cue` public tools/macros/tokens (using real repo media in `assets/test-onto/` and `assets/refs/` as source clips where appropriate, plus procedural grounds/graphics) and judged on naked pixels at an **`8+ / 10`** studio bar:

### `[S1]` Showcase 1 — High-Energy Visual Montage (`~30s`, `9:16`) -> `out/v0.3-showcase-1-montage.mp4`

* Cut-out subject (`cut_out` + `halo_clean` + `light_wrap`) in `teal_warm_skin` with `skin_protect`.
* `flicker_stack` macro cycling B&W clips behind the subject inside moving `letterbox_bars`, `diagonal_band`, and `vertical_strips` masks.
* Giant stretched hero typography (`stretch_y`, `behind_subject`), multi-clone frame (`clone_count` + `echo_delay_frames`), pre-cut `silhouette_flash`, velocity-carrying `whip_throw` (`carry_velocity`), borderless `pip_window`, `viewfinder_hud` (`REC`), and hard-cut `-70 dB` `hard_mute_drop` punch.

### `[S2]` Showcase 2 — Clean Editorial Talking-Head & Explainer (`~40–45s`, `9:16`) -> `out/v0.3-showcase-2-editorial.mp4`

* Untouched natural speaker with `gradient_scrim` readability fade & hard-cut `punch_in` jumps.
* Tactile `paper_dot_grid` and `dark_ruled` procedural grounds.
* Behind-head overlapping lowercase multi-voice typography using `shared_word_lock`, `ink_bounds_align`, and `auto_clear_stack`.
* `monochrome_print` grained cutouts with soft `drop_shadow`, drawn curved `arrow_path`, flickering `focus_box` (`corner_brackets`), `archival_document` cards with multiply `highlighter_sweep`, animated `bar_chart` + `checklist`, and `rack_focus_cut` / `whip_throw` transitions.

### `[S3]` Showcase 3 — Stylized Multi-Material Story + Live Token Proof (`~35–45s`, `16:9` or `9:16`) -> `out/v0.3-showcase-3-stylized.mp4`

* Smooth 2.5D `spline_journey` parallax camera glide (`layer_depth_z`, `overscan_clamp`, `monotone_spline`) across framed cards (`polaroid_card`, `photo_card`, `verdict_stamp`) and depth planes.
* Hinged `split_mask` cutout (`hinge_pivot` + `open_angle` + `interior_fill` + `edge_ao_shadow`) and `stagger_cards` fan-in.
* Unified tactile surface (`45° halftone`, `crt_screen`, `light_leak`, `stop_motion_boil`, `film_grain` + `anti_banding_dither`).
* Mandatory proof artifacts:
  * `out/v0.3-showcase-3-theme-ab.png` via `render_ab` proving a 1-call `swap_theme` re-skin on the exact same frame.
  * `out/v0.3-showcase-3-cut-joins.png` (plus cut-join strips for Showcases 1 & 2) via `render_cut_joins` verifying clean cut-boundary physics and `cut_aware_shutter`.

### `[S4]` Hard Technical & Naked-Eye Ship Gate

* `npx tsc --noEmit` clean + all unit/integration/e2e tests pass.
* `<50ms` `preflight` passes on all 3 showcase projects.
* `chunk_render_cache` verified: modifying 1 single 2s segment re-renders only that chunk and stream-copy concats the rest cleanly.
* Export speed verified on GTX 1050 Ti: target `50+ fps` (`>= 30 fps` floor on heavy multi-layer composites).
* `color_tag_and_pts_check` passes on all 3 master MP4s (`bt709` container + VUI parity, strictly monotonic PTS/DTS, `-14 ± 1 LUFS`, `<= -1.0 dBTP`).
* Mandatory naked-eye inspection of all 3 filmstrips, all 3 `render_cut_joins` strips, `render_ab` theme flip, and targeted mid-motion stills before committing and pushing directly on `main`.
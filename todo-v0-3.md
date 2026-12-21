# `todo-v0.3.md` — `cue` v0.3 Master Goal Board (From `4582d21`)

## \[Locked Constraints\]

* **Repo & Branch:** `apphandoff/cue`, commit directly on `main` from `4582d21` (no PRs, no side branches).
* **Target Bar:** Undeniable **`8+ / 10`** studio-grade video editor on naked pixels (up from `4.1 / 10` in v0.2), built for an AI operator that already watches video and hears audio.
* **Hardware & Speed Baseline:** Local Windows laptop (GTX 1050 Ti) hitting **`50+ fps`** GPU rendering (`>= 30 fps` floor on heavy multi-layer composites), range-only cached matting, 2-second content-addressed `chunk_render_cache`, and zero PNG disk thrash.
* **Architecture Law:** Universal Layer 1 studio tools + live `style_tokens` + declarative `space_templates` + data-driven `macros` compiling down to standard editable layers. Zero half-wired stubs.
* **Test Media Library:** Use the full 23-clip `assets/test-onto/` library (`practice-clip-01..19` `.mp4`/`.mov` + original 4 clips) covering aerial drones, white-studio subjects, side profiles, outdoor walks, and desk talking heads.
* **Scope Boundary:** 2D/2.5D studio editor, compositor, audio mastering, and CLI/MCP harness only (excluding 3D mesh/CAD, AE/Figma importers, GUI, and automated audio/beat/taste analyzers).
* **Ship Gate:** Multi-clip capability proof suite across `assets/test-onto/` + 3 full `30–45s` showcase master films rendered, verified mechanically (`preflight` + `color_tag_and_pts_check`), and visually audited via contact sheets, `render_cut_joins`, and `render_ab`.

---

## \[P0\] Compounding Engine Architecture (`features.md`)

* ⬜ `[F1]` **Live `style_tokens`:** Project-wide `$accent`, `$bg`, `$surface`, `$ink`, `$ink_muted`, `$glow`, `$font_hero`, `$font_body`, `$font_accent`, `$grain_intensity`, `$shadow_opacity`, `$corner_radius`, `$vignette` + `set_token` and 1-call `swap_theme`.
* ⬜ `[F2]` **Declarative `space_templates`:** Pure JSON Space Blueprints with `typed_slots` and `dial_defaults`, plus `save_space`, `clone_space`, and `bind_slots`.
* ⬜ `[F3]` **Composable `macros`:** Declarative macro definitions with `exposed_dials` expanding into standard editable layers, shipping starter macros (`flicker_stack`, `stagger_cards`, `depth_headline`).
* ⬜ `[F4]` **Relative `anchors`:** Named markers (`@hook`, `@drop`), frame-exact relative offsets (`clip_A.end - 3f`, `@drop - 150ms`), `anchor_lock`, and `pin_to_range` with automatic ripple.
* ⬜ `[F5]` **Atomic `apply_edits` + `checkpoints`:** Fast `<1ms` named snapshots (`save_checkpoint`, `revert_checkpoint`, `diff_checkpoints`) with zero media duplication.
* ⬜ `[F6]` **Rapid Visual Inspection:** `render_still`, `render_filmstrip`, `render_cut_joins` (`[-2f, -1f, cut, +1f, +2f]` across every cut), `render_range` fast draft MP4, and `render_ab` side-by-side comparison.
* ⬜ `[F7]` **`50+ fps` Local GPU Pipeline:** Range-only matting + `matte_cache`, SHA-256 2-second `chunk_render_cache` with FFmpeg stream-copy concat, warm `asset_and_font_cache`, direct memory-to-encoder streaming (zero PNG disk thrash).
* ⬜ `[F8]` **`<50ms` Mechanical `preflight` + Export Integrity:** Media/font/bounds/trim/matte-coverage/canvas-clip checks + `color_tag_and_pts_check` (BT.709 `colr`/`nclx` vs. H.264 VUI parity + strictly monotonic PTS/DTS).
* ⬜ `[F9]` **Token-Efficient CLI + MCP Parity:** Compact tool surface with on-demand `get_tool_schema(name)` and identical JSON payloads across CLI and MCP.

---

## \[P0\] All 13 Studio Tool Families (`tools.md`)

* ⬜ `[T1]` **`cut_clips` & Layout:** Trim/split/slip/ripple, semantic `plane` (`bg|behind_subject|subject|front|hud`), `concat_clips`, `insert_gap`, `auto_normalize`, `speed_ramp`, `loop_mode`, `blurred_bg_fit`, `reframe_crop`, `split_screen`, `pip_window`, grouping & duplication.
* ⬜ `[T2]` **`cut_out` (Zero-Halo Isolation & Rigging):** `person|object|white_bg_key|black_bg_key|luma_key|chroma_key`, `halo_clean`, `light_wrap`, styles (`natural|glowing_silhouette|monochrome_print|painted_halo|translucent_glass`), `drop_shadow`, clones/echo trails, `split_mask` (`straight|curved|zigzag`) + `hinge_pivot` + `open_angle` + `interior_fill` + `edge_ao_shadow` + `clean_plate_fill`.
* ⬜ `[T3]` **`masks_and_reveals`:** `rectangle`, `letterbox_bars`, `circle_ellipse`, `vertical_strips`, `horizontal_strips`, `diagonal_band`, `multi_panel_grid`, `custom_polygon`, `zigzag_tear`, 4-side `edge_fade`, animated `reveal_progress` + `strip_stagger_ms` + `lock_to_screen`, track mattes.
* ⬜ `[T4]` **Universal `in_out_animations`:** All 17 moves (`fade`, `blur`, `rack_focus`, `slide`, `scale_pop`, `slam`, `wipe`, `split_reveal`, `tile_flash`, `rotate_swing`, `flip_3d`, `typewriter`, `glitch_snap`, `wave_float`, `blink_flicker`, `path_draw`, `arc_fan`) + interior dials (`settle`, `monotone_spline`, `seamless_hold_handoff`, `spring_bounce`, `motion_blur`, `stop_motion_boil`).
* ⬜ `[T5]` **Cut-Straddling `transitions`:** All 10 types (`hard_cut`, `whip_throw`, `silhouette_flash`, `rack_focus_cut`, `slide_push`, `window_reveal`, `tile_flash_cut`, `flash_frame`, `glitch_cut`, `dissolve`) + `straddle_bias`, `target_track` (`background|foreground|all`), and `carry_velocity`.
* ⬜ `[T6]` **`text_and_captions`:** Multi-voice `inline_spans` & `two_tier_lockup`, `stretch_x/y`, metallic/gradient fills, `texture_overlay`, `fixed_slot_layout`, `shared_word_lock`, `ink_bounds_align`, `auto_clear_stack`, karaoke `active_word_style`, `wipe_highlight`, `light_veil_reveal`, `number_counter`.
* ⬜ `[T7]` **`color_grade_and_looks`:** All 10 `look_preset` themes, primaries, `lift_gamma_gain`, `tone_curve`, `color_ramp_lut`, `oklab` `blend_space`, `skin_protect`, `hsl_qualifier`, `power_window`, `vignette`, `halation`.
* ⬜ `[T8]` **`backgrounds_and_scrims`:** `solid`, `linear_gradient`, `studio_vignette`, procedural `paper_dot_grid`, `dark_ruled`, `textured_color`, `dark_mesh`, `starfield`, `cloud_stage`, `gradient_scrim`, `rule_of_thirds_grid`.
* ⬜ `[T9]` **`effects_and_surfaces`:** `film_grain`, 45° `halftone`, `texture_overlay` (`cloth_weave|paper_fiber|film_dust`), `stop_motion_boil`, `anti_banding_dither`, Gaussian/directional/radial blur, `depth_of_field`, `bloom`, `chromatic_aberration`, `lens_distortion`/`fisheye`, `crt_screen`, `rgb_split`, `digital_glitch`, `light_leak`, `displace`, `glass_refraction`.
* ⬜ `[T10]` **`cards_shapes_and_graphics`:** `photo_card`, `polaroid_card`, `archival_document`, `screen_window`, `collage_stack`, `hook_card`, `label_pill`, `verdict_stamp`, `ranking_list`, `viewfinder_hud`, `arrow_path`, `focus_box` (`flicker`), `highlighter_sweep`, `redaction_bar`, `hand_drawn_mark`, `basic_shapes`, `bar_chart`, `line_chart`, `icon_grid`, `checklist`, `versus_split`.
* ⬜ `[T11]` **`camera_and_motion`:** 2.5D `pan_x/y`, logarithmic `zoom`, `rotation_deg`, `tilt_3d`, `overscan_clamp`, `punch_in`, `continuous_drift`, `spline_journey`, `handheld_wiggle`, `impact_shake`, `layer_depth_z`, velocity-adaptive `camera_motion_blur` with `cut_aware_shutter`.
* ⬜ `[T12]` **`audio_and_sfx`:** `trim`, `volume_db` (`-70..+12`), `fade_in_out`, `pan`, `pitch_shift`, `ducking`, `hard_mute_drop` (`-70 dB` over `15–30ms`), `loop_bed`, `sfx_place` (`camera_shutter`, `whoosh`, `pop`, `tick`, `crack`, `boom`, `glitch`, `riser`, `shimmer`), `peak_align_ms`, `variation_seed`, `audio_filter`, `compressor`, `loudness_master` (`-14 LUFS` / `-1.0 dBTP`).
* ⬜ `[T13]` **`project_and_export`:** Canvas presets + panoramic width, `bt709`, fast previews, `export_video`, `export_slices`, `undo`/`redo`, `save_space`/`clone_space`.

---

## \[P1\] Proof Bar: Multi-Clip Capability Proofs + 3 Full Showcase Masters (`assets/test-onto/`)

* ⬜ `[S0]` **Fast Multi-Clip Capability Proofs (`out/v0.3-proofs/`):** Short targeted `5–10s` real-footage renders across the 19 new `practice-clip-01..19` (`.mp4`/`.mov`) clips proving every tool family on matching footage (aerial speed-ramps/`blurred_bg_fit`, white-studio `cut_out`/`split_mask` hinge/clones/echoes, side-profile `glowing_silhouette`/`painted_halo`, outdoor walk `flicker_stack`/masks, desk talking-head typography/graphics/charts, mixed `.mov`/`.mp4` `auto_normalize`, `export_slices`, and `clone_space` + `bind_slots` swap).
* ⬜ `[S1]` **Showcase 1 — High-Energy Visual Montage (`~30s`, `9:16`):** `out/v0.3-showcase-1-montage.mp4` + filmstrip + `render_cut_joins` (drawing across the full 23-clip library).
* ⬜ `[S2]` **Showcase 2 — Clean Editorial Talking-Head & Explainer (`~40–45s`, `9:16`):** `out/v0.3-showcase-2-editorial.mp4` + filmstrip + `render_cut_joins`.
* ⬜ `[S3]` **Showcase 3 — Stylized Multi-Material Story + Live Token Proof (`~35–45s`, `16:9` or `9:16`):** `out/v0.3-showcase-3-stylized.mp4` + filmstrip + `render_ab` (1-call `swap_theme` re-skin) + `render_cut_joins`.
* ⬜ `[S4]` **Hard Technical & Optical Gate:** Verify `tsc --noEmit`, all tests, `>= 30 fps` heavy floor (`50+ fps` target), `chunk_render_cache` incremental speedup, `<50ms` `preflight`, `color_tag_and_pts_check`, visually audit contact sheets/cut-joins/ABs within sampling budget, and commit directly on `main`.
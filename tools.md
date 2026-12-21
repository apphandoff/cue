# Cue v0.3 — Complete Editing Tools & Dials Specification

Every editing tool, feature, sub-feature, and dial required so an AI editor (or a lightweight pre-configured template) can produce any modern short-form, editorial, montage, documentary, or graphic video in under 2–3 minutes—without writing code or requesting missing tools later.

---

## 1. `cut_clips` & Timeline Layout

### 1.1 Clip Trimming & Splitting

* `in_point` — Exact start timestamp to begin using from the raw source clip.
* `out_point` — Exact end timestamp to stop using from the raw source clip.
* `split_at` — Cuts an existing timeline clip cleanly into two independent clips at a given frame or timestamp.
* `slip_source` — Shifts which portion of the raw video plays inside a clip without moving its position or length on the timeline.
* `ripple_delete` — Deletes a clip or gap and slides all following clips left to close the empty space.

### 1.2 Multi-Layer Track Stack

* `layer_order` — Exact vertical stacking order (z-index) controlling which layers appear on top of others.
* `plane` — Semantic depth slot (`bg`, `behind_subject`, `subject`, `front`, `hud`) that automatically places layers behind or in front of a cut-out subject.
* `opacity` — Overall transparency of the layer from `0%` (invisible) to `100%` (solid).
* `blend_mode` — How the layer's pixels mix with layers underneath (`normal`, `multiply`, `screen`, `overlay`, `add`, `soft_light`, `darken`, `lighten`, `difference`).
* `visible` — Toggles a layer on or off without deleting it or its settings.

### 1.3 Stitching & Gaps

* `concat_clips` — Joins multiple clips end-to-end in sequence on one track.
* `insert_gap` — Drops an exact-duration black, colored, or silent slug between clips (e.g., 1-second episode breaks).
* `auto_normalize` — Automatically matches mismatched clip resolutions, frame rates, aspect ratios, and audio sample rates on import.

### 1.4 Speed & Time

* `speed` — Constant playback speed multiplier (e.g., `0.5×` slow-mo, `1×` normal, `2×–8×` timelapse).
* `speed_ramp` — Smoothly ramps playback speed between keyframes inside one clip with a chosen easing curve.
* `reverse` — Plays the clip backwards from end to start.
* `freeze_frame` — Holds a single frame still for a specified duration.
* `loop_mode` — Repeats a clip seamlessly (`none`, `repeat`, `ping_pong`) for a given count or duration.
* `time_offset` — Delays or advances a clip's playback start relative to its placement on the timeline.

### 1.5 Framing, Reframe & Multi-Clip Layouts

* `fit_mode` — How a clip fills the canvas (`cover` fill-crop, `contain` letterbox, `blurred_bg_fit` landscape clip centered over a blurred copy of itself).
* `blurred_bg_dials` — Controls `blur_radius`, `dim_brightness`, and `desaturate` on the background copy in `blurred_bg_fit` mode.
* `reframe_crop` — Pans and zooms inside a clip (`focus_x`, `focus_y`, `zoom`) to reframe widescreen footage for vertical or punch in on a subject.
* `split_screen` — Splits the frame into multiple clip regions (`top_bottom`, `left_right`, `grid_2x2`, `three_panel`) with optional `divider_width` and `divider_color`.
* `pip_window` — Places a clip as a borderless or framed picture-in-picture window (`x`, `y`, `width`, `height`, `corner_radius`, `border_width`, `border_color`, `shadow`, `inner_pan_x/y`).

### 1.6 Grouping & Duplication

* `group_layers` — Bundles multiple layers into one nested container so masks, animations, camera moves, or effects apply to all of them together.
* `duplicate_layer` — Clones any layer with optional `time_offset`, `position_offset`, and `scale_offset`.

---

## 2. `cut_out` (Subject & Object Isolation)

### 2.1 Core Isolation

* `mode` — How the subject is separated (`person`, `object`, `white_bg_key`, `black_bg_key`, `luma_key`, `chroma_key`).
* `time_range` — Runs isolation only on the exact `[start, end]` seconds needed instead of the entire raw video.
* `edge_feather` — Softens the cutout boundary in pixels so edges blend naturally without harsh aliasing.
* `edge_choke` — Expands or shrinks the mask edge in pixels to trim stray background fringes.
* `halo_clean` — Removes background color bleed/fringing along hair and clothing edges.
* `temporal_smooth` — Smooths mask edges across consecutive frames to prevent flickering.
* `invert` — Keeps the background and removes the isolated subject instead.

### 2.2 Cutout Styling

* `style` — Visual treatment applied specifically to the isolated cutout:
  * `natural` — Keeps original real-world skin and clothing colors untouched.
  * `glowing_silhouette` — Turns the cutout into a solid white or colored silhouette with inner/outer bloom.
  * `monochrome_print` — Converts the cutout to high-contrast B&W with film grain.
  * `painted_halo` — Adds a rough, hand-painted single-color ink outline/halo around the cutout edge.
  * `translucent_glass` — Makes dark/neutral areas semi-transparent while keeping bright edges crisp like glass.
* `silhouette_dials` — Controls `fill_color`, `glow_color`, `glow_radius`, and `glow_intensity` for silhouette mode.
* `halo_dials` — Controls `halo_color`, `halo_width_px`, and `brush_roughness` for painted halo mode.
* `drop_shadow` — Grounded directional shadow behind the cutout (`angle`, `distance_px`, `blur_px`, `color`, `opacity`).
* `light_wrap` — Gently bleeds background colors onto the cutout's outer edges (`radius_px`, `intensity`) so it sits physically inside the new background.

### 2.3 Cloning & Echo Trails

* `clone_count` — Places `2–N` copies of the cut-out subject in the same frame.
* `clone_layout` — Controls `offset_x`, `offset_y`, `scale_step`, and `mirror_x` for each clone.
* `echo_delay_frames` — Delays each clone by `N` frames to create a motion-trail echo effect with `opacity_falloff` and optional `tint_color`.

### 2.4 Piece Splitting & Pivot Rigging

* `split_mask` — Slices a cutout into two separate pieces along a `straight`, `curved`, or `zigzag` line.
* `hinge_pivot` — Sets the `(x, y)` rotation anchor so one piece can hinge, tilt, or swing open cleanly.
* `open_angle` — Keyframeable rotation angle for the hinged piece.
* `interior_fill` — Color, gradient, or texture revealed inside the split cavity.
* `edge_ao_shadow` — Soft ambient-occlusion darkening along the torn/cut seam (`width_px`, `opacity`).
* `clean_plate_fill` — Fills the empty gap left behind a moved or sunk cutout using a static background plate.

---

## 3. `masks_and_reveals`

### 3.1 Geometric Mask Shapes

* `shape` — Mask geometry (`rectangle`, `letterbox_bars`, `circle_ellipse`, `vertical_strips`, `horizontal_strips`, `diagonal_band`, `multi_panel_grid`, `custom_polygon`, `zigzag_tear`).
* `geometry_dials` — Controls `x`, `y`, `width`, `height`, `angle_deg`, `corner_radius`, `strip_count`, and `strip_gap_px`.
* `feather_px` — Softness of the mask edge (`0` for razor-sharp graphic cuts, higher for soft blends).
* `expand_px` — Grows or shrinks the mask boundary uniformly.
* `invert` — Flips what is hidden vs. revealed.

### 3.2 Directional Edge Fade

* `edge_fade` — Independently feathers the `top`, `right`, `bottom`, and `left` borders of a layer to transparent (`amount_px` per side) for seamless image/painting blending.

### 3.3 Animated Mask Motion

* `reveal_progress` — Animates the mask opening or closing from `0.0` (hidden) to `1.0` (full).
* `travel_direction` — Direction the reveal sweeps (`left`, `right`, `up`, `down`, `center_out`, `custom_angle`).
* `strip_stagger_ms` — Delays each strip or panel in a multi-strip mask so they reveal in a cascading wave.
* `speed_curve` — Easing curve driving the mask animation.
* `lock_to_screen` — Keeps the mask fixed on screen while the footage moves inside it (or locks the mask to move with the layer).

### 3.4 Track Mattes (Layer-as-Mask)

* `matte_source` — Uses any other layer (text, shape, cutout, or video) to mask this layer.
* `matte_mode` — Masks using `alpha`, `alpha_inverted`, `luma` (brightness), or `luma_inverted`.

---

## 4. `in_out_animations` (Universal Motion System)

Applies identically to **any** video, image, cutout, card, shape, or text layer.

### 4.1 Animation Moves

* `fade` — Smooth opacity transition in or out.
* `blur` — Animates Gaussian blur from blurry to sharp (or sharp to blurry) paired with optional opacity.
* `rack_focus` — Fast optical focus snap (`16px -> 0px`) mimicking a real camera lens pulling focus.
* `slide` — Translates the layer in/out from a chosen direction with optional directional motion blur.
* `scale_pop` — Pops the layer in/out by scaling from a smaller or larger size.
* `slam` — High-impact drop from oversized scale (`1.6× -> 1.0×`) with hard stop and optional micro-shake.
* `wipe` — Clean linear or feathered edge sweep revealing or hiding the layer.
* `split_reveal` — Reveals the layer from a center slit, diagonal band, or staggered strips/panels.
* `tile_flash` — Pops elements in rapidly across a multi-tile grid.
* `rotate_swing` — Swings or tilts the layer in around its anchor point.
* `flip_3d` — Rotates the layer along the X or Y perspective axis (like flipping a card).
* `typewriter` — Reveals text character-by-character or word-by-word with optional blinking cursor.
* `glitch_snap` — Brief digital block tear + RGB split that snaps cleanly to `0` on lock.
* `wave_float` — Continuous gentle sinusoidal float or wave across letters/objects.
* `blink_flicker` — Rapid on/off rhythmic flash (e.g., blinking hero title on a music drop).
* `path_draw` — Draws a vector line, arrow, or outline smoothly from start to finish.
* `arc_fan` — Fans multiple cards or cutouts outward along a curved arc with Z-depth overlap before retracting.

### 4.2 Interior Dials (Available Inside Every Animation)

* `phase` — When it runs (`in`, `out`, `hold_loop`).
* `direction` — Movement vector (`left`, `right`, `up`, `down`, `center`, `custom_angle`).
* `distance` — Travel distance in pixels or % of frame for slides/pans/arcs.
* `from_to_values` — Explicit start and end overrides (`scale_from`, `blur_from`, `rotate_from`, `opacity_from`).
* `duration_ms` — Exact length of the animation in milliseconds or frames.
* `stagger_delay_ms` — One-by-one delay between individual letters, words, cards, strips, or clones.
* `stagger_order` — Sequence order (`forward`, `reverse`, `center_out`, `random`).
* `speed_curve` — Velocity profile (`linear`, `ease_out`, `ease_in`, `ease_in_out`, `expo_out`, `quint_in`, `settle` critically damped zero-overshoot landing, `monotone_spline` wobble-free multi-keyframe curve, `custom_bezier`).
* `seamless_hold_handoff` — Matches exit velocity of an `in` animation smoothly into a continuous `hold_loop` or drift with zero snap or dead stop.
* `spring_bounce` — Physical spring overshoot (`stiffness`, `damping`, `overshoot` amount).
* `motion_blur` — Automatic directional blur proportional to the layer's instant speed.
* `stop_motion_boil` — Quantizes motion to `hold_fps` (`6`, `8`, or `12` fps) with subtle `jitter_px` for a hand-animated feel.
* `anchor_point` — Pivot point `(0–1, 0–1)` around which scaling, tilting, and rotation happen.

---

## 5. `transitions` (Between Clips on Foreground or Background Layers)

### 5.1 Transition Types

* `hard_cut` — Instant frame-exact switch between two clips.
* `whip_throw` — Accelerates outgoing clip out (`quint_in`) -> hard cut -> decelerates incoming clip in (`expo_out`) in the exact same direction with directional motion blur.
* `silhouette_flash` — Flashes the incoming clip's glowing white/colored cut-out silhouette over the outgoing clip for `2–7` frames right before the cut.
* `rack_focus_cut` — Blurs the outgoing clip out and/or snaps the incoming clip from blurry to tack-sharp over `4–6` frames.
* `slide_push` — Incoming clip slides over or pushes the outgoing clip off-screen with velocity blur.
* `window_reveal` — Reveals the incoming clip through an expanding slit, diagonal band, iris, or sliding window.
* `tile_flash_cut` — Breaks the transition into rapid flashing tiles revealing the next shot.
* `flash_frame` — Inserts a 1–3 frame white, black, accent-color, or light-leak exposure flash across the cut.
* `glitch_cut` — Brief RGB split, scanline tear, and block displacement bridging the cut.
* `dissolve` — Classic opacity crossfade or dip-to-color (`black`, `white`, or custom hex).

### 5.2 Transition Dials

* `duration_ms` — Total span of the transition across the cut.
* `straddle_bias` — How many frames happen *before* the cut vs. *after* the cut (e.g., `-3f` pre / `+5f` post).
* `direction_angle` — Travel angle in degrees for whips, pushes, and wipes.
* `blur_strength` — Intensity of directional or optical blur during the transition.
* `speed_curve` — Acceleration/deceleration curve on both sides of the cut.
* `flash_color` — Color of silhouette flash, light-leak, or dip-to-color frame.
* `glow_radius` — Bloom radius on silhouette flash or exposure flash.
* `target_track` — Applies the transition strictly to the `background` layer, `foreground` layer, or `all` layers.
* `carry_velocity` — Preserves outgoing layer/camera velocity across the cut boundary into the incoming clip so motion feels physically continuous instead of stopping at the splice.

---

## 6. `text_and_captions`

### 6.1 Core Typography

* `content` — The text string (supports multi-line breaks).
* `font_family` — Any installed or bundled typeface (sans, condensed display, editorial serif, italic script, mono).
* `font_weight` — Numeric weight from `100` (Thin) to `900` (Black), supporting variable font axes.
* `italic` — True italic or oblique slant toggle.
* `text_case` — Casing transform (`as_is`, `lowercase`, `uppercase`, `title_case`).
* `font_size` — Size in pixels or % of frame height.
* `stretch_x` / `stretch_y` — Non-uniform horizontal or vertical stretch (e.g., ultra-tall condensed hero words).
* `letter_spacing` — Tracking in `em` or pixels (including tight negative tracking for editorial display type).
* `line_height` — Vertical spacing between lines (including tight `0.85–1.0` stacked lockups).
* `alignment` — Horizontal (`left`, `center`, `right`) and vertical anchor alignment.
* `max_width` — Wraps or auto-scales text cleanly to fit inside a defined box width.

### 6.2 Fill, Surface & Readability

* `color` — Solid hex text color.
* `gradient_fill` — Multi-stop linear or radial gradient clipped to the letters (including metallic chrome gradients).
* `outline` — Crisp stroke around letters (`width_px`, `color`).
* `drop_shadow` — Directional shadow (`offset_x`, `offset_y`, `blur_px`, `color`, `opacity`).
* `outer_glow` — Soft neon or halation glow behind letters (`color`, `radius_px`, `intensity`).
* `background_box` — Optional backing shape (`none`, `pill`, `rounded_card`, `full_bar`) with `padding_x/y`, `corner_radius`, `fill_color`, `opacity`, and `border`.
* `texture_overlay` — Applies subtle paper, grain, or halftone texture directly inside the letterforms.

### 6.3 Multi-Voice Lockups & Inline Overrides

* `inline_spans` — Overrides `font_family`, `weight`, `italic`, `size`, `stretch`, `color`, `gradient`, or `glow` on specific words inside a single phrase.
* `two_tier_lockup` — Pairs a small neutral setup line with an oversized display/italic hero word (with `overlap_px` and `offset_x/y` controls).
* `placement_plane` — Places text on `front`, `hud`, or `behind_subject` (automatically occluded by a cut-out person).
* `fixed_slot_layout` — Pre-allocates every word's final position before revealing them so words never jump horizontally as they appear.
* `shared_word_lock` — When transitioning between two text/caption states, keeps identical words pinned at their exact screen position while only changed words animate in or out.
* `ink_bounds_align` — Aligns and spaces text using measured glyph ink bounds (cap height, baseline, actual drawn pixels) rather than loose font em-boxes.
* `auto_clear_stack` — Automatically adjusts vertical spacing between stacked text lines or cards using real ink bounds so tight/italic/stretched lines never collide.

### 6.4 Captions & Word-Level Controls

* `word_timings` — Explicit `[start_ms, end_ms]` per word for exact speech sync.
* `active_word_style` — Highlights the currently spoken word (karaoke `color`, `scale_bump`, `glow`, or sliding `highlight_pill`).
* `inactive_word_opacity` — Dims unspoken or already-spoken words for hierarchy.
* `wipe_highlight` — Smoothly sweeps a highlight color across a word or line from left to right.
* `light_veil_reveal` — Reveals dark/colored text using a sweeping directional gradient light veil.
* `number_counter` — Animates a numeric value smoothly from `start_val` to `end_val` with `prefix`, `suffix`, `decimals`, and `comma_format`.

---

## 7. `color_grade_and_looks`

### 7.1 Look Themes (One-Dial Starting Points)

* `look_preset` — Instant cohesive visual theme (`none`, `teal_warm_skin`, `split_tone_film`, `high_contrast_bw`, `silver_gelatin`, `warm_amber`, `deep_crushed`, `vintage_faded`, `cinema_kodak`, `custom_cube_lut`).
* `look_strength` — Blends the chosen look from `0%` (raw) to `100%` (full).

### 7.2 Primary Tone & Color

* `exposure` — Overall brightness in stops (`-3.0` to `+3.0`).
* `contrast` — Tonal contrast with adjustable `contrast_pivot` (`0.0–1.0`).
* `highlights` / `shadows` / `whites` / `blacks` — Independent tonal zone sliders.
* `saturation` / `vibrance` — Global color intensity vs. smart muted-color boost.
* `temperature` / `tint` — Warm/cool (amber–blue) and green–magenta white balance.
* `gamma` — Midtone brightness roll-off.

### 7.3 Wheels, Curves & Color Ramps

* `lift_gamma_gain` — Independent RGB color wheels for shadows (`lift`), midtones (`gamma`), and highlights (`gain`).
* `tone_curve` — Custom multi-point S-curve on Master luma or individual R, G, B channels.
* `color_ramp_lut` — Maps image brightness (`0→1`) to a custom 2-to-5 color palette (for stylized duotone, green-mono, or warm print looks).
* `blend_space` — Perceptual `oklab` interpolation for gradients, color ramps, and cross-color transitions so midpoints stay rich instead of turning muddy grey.

### 7.4 Selective Color & Skin Protection

* `skin_protect` — Automatically shields human skin tones (`0%–100%`) so cool/teal or stylized grades affect the background without turning faces sickly.
* `hsl_qualifier` — Isolates a specific hue/saturation/luminance range (e.g., keep only reds saturated while desaturating everything else).
* `hue_shift` — Rotates all hues or a selected hue band by degrees.

### 7.5 Power Windows, Vignette & Film Stock

* `power_window` — Localizes a grade inside a feathered `ellipse`, `rectangle`, or `linear_gradient` shape (e.g., subtle spotlight on a speaker's face) with `invert` and `(x, y)` animation.
* `vignette` — Optical corner darkening (`intensity`, `size`, `softness`, `roundness`, `color`, `center_x/y`).
* `halation` — Warm red-orange glow bleeding around bright high-contrast edges (`amount`, `radius`, `threshold`).

---

## 8. `backgrounds_and_scrims`

### 8.1 Solid & Gradient Grounds

* `solid` — Flat hex color canvas.
* `linear_gradient` — Multi-stop directional gradient with `angle_deg`.
* `studio_vignette` — Soft radial studio backdrop (`center_color`, `edge_color`, `center_x/y`, `radius_x/y`).

### 8.2 Procedural Tactile Grounds

* `paper_dot_grid` — Off-white/warm paper grain with subtle mottle and configurable `dot_spacing_px`, `dot_size_px`, and `dot_opacity`.
* `dark_ruled` — Dark charcoal textured surface with faint horizontal ruled lines (`line_spacing_px`, `line_opacity`, `vignette_strength`).
* `textured_color` — Rich colored ground (e.g., cobalt blue, deep green) with fine noise, mottle, and optional speckle.
* `dark_mesh` — Subtle technical grid mesh with corner vignette.
* `starfield` — Dark sky gradient with slowly drifting, twinkling stars (`star_count`, `drift_speed`).
* `cloud_stage` — Soft layered drifting clouds for floating parallax scenes (`cloud_density`, `drift_speed`, `tint`).

### 8.3 Readability Scrims & Guides

* `gradient_scrim` — Soft transparent-to-dark fade anchored to `bottom`, `top`, `left`, or `right` (`height_pct`, `color`, `max_opacity`) so clean borderless captions stay readable over video.
* `rule_of_thirds_grid` — Subtle hairline photography grid overlay (`line_width_px`, `color`, `opacity`).

---

## 9. `effects_and_surfaces`

### 9.1 Analog & Print Textures

* `film_grain` — Authentic film grain (`stock`, `size`, `intensity`, `fps_rate` e.g. 12fps or 24fps, `monochrome` vs. chroma).
* `halftone` — Printed dot or line screen (`dot_pitch_px`, `angle_deg` default `45°`, `strength`, `shape` dot/line).
* `texture_overlay` — Multiplies or overlays `cloth_weave`, `paper_fiber`, `film_dust`, or custom texture image (`blend_mode`, `opacity`, `scale`, `fps_cycle`).
* `stop_motion_boil` — Holds frames every `N` frames (`hold_frames`) with subtle organic `jitter_px` for a hand-crafted tactile pulse.
* `anti_banding_dither` — Subtle sub-LSB blue-noise dither on smooth gradients, vignettes, and dark shadows to eliminate 8-bit H.264 color banding.

### 9.2 Optical & Lens Effects

* `gaussian_blur` — Smooth omnidirectional blur (`radius_px`).
* `directional_blur` — Linear motion-style blur (`radius_px`, `angle_deg`).
* `radial_blur` — Zoom or spin blur radiating from `(center_x, center_y)`.
* `depth_of_field` — Focuses on one depth plane while blurring foreground/background (`focus_plane`, `blur_amount`, `bokeh_shape`).
* `bloom` — Soft linear-light glow on bright highlights (`threshold`, `radius_px`, `intensity`, `tint`, `dispersion`).
* `chromatic_aberration` — Subtle lens color fringing (`amount_px`, `radial` vs. linear, `angle_deg`).
* `lens_distortion` — Barrel or pincushion optical curvature (`k1`, `k2`, `scale`) and `fisheye` (`amount`).

### 9.3 Retro, Glitch & Light

* `crt_screen` — Retro monitor look (`barrel_warp`, `scanline_opacity`, `scanline_pitch`, `flicker_hz`, `phosphor_glow`).
* `rgb_split` — Separates Red/Green/Blue channels along an angle (`amount_px`, `angle_deg`, `speed`).
* `digital_glitch` — Block displacement and tearing (`amount`, `block_size`, `rgb_shift`, `scanlines`, `speed`, `seed`).
* `light_leak` — Warm or accent-colored optical edge flare (`color`, `direction`, `intensity`, `pulse_speed`).
* `displace` — Warps pixels using procedural noise or a displacement map (`amount_px`, `scale`, `speed`, `angle_deg`).
* `glass_refraction` — Refractive glass pane (`pattern` ribbed/frosted/ripple/pebble, `refraction`, `blur`, `scale`, `highlight`).

---

## 10. `cards_shapes_and_graphics`

### 10.1 Media & Document Cards

* `photo_card` — Places an image or video inside a clean framed card (`border_width`, `border_color`, `corner_radius`, `shadow`, `tilt_deg`).
* `polaroid_card` — Classic thick-bottom polaroid frame with optional caption text underneath.
* `archival_document` — Aged paper document card with subtle fiber grain, inset edge wear, and height-coupled drop shadow.
* `screen_window` — Clean framed app/browser/screen-recording window with optional subtle glow ring or minimal top bar.
* `collage_stack` — Places 2–6 media cards in an overlapping cluster or curved fan (`spread_angle`, `overlap`, `shadow_depth`).

### 10.2 Badges, Pills, Stamps & Lists

* `hook_card` — Clean rounded title card (`fill_color`, `corner_radius`, `padding`, `shadow`, `text_style`).
* `label_pill` — Compact dark or light floating tag/pill (`fill_color`, `border_color`, `text`, `icon`, `opacity`).
* `verdict_stamp` — Angled double-bordered stamp (e.g., `CONFIRMED` / `BUSTED`) with `rotation_deg`, `color`, `border_style`, and optional distressed texture.
* `ranking_list` — Numbered vertical list (`items[]`, `active_index`, `highlight_color`, `progressive_reveal`) for top-5 / step-by-step beats.
* `viewfinder_hud` — Minimal camera overlay (`rec_dot_color`, `blink_rate`, `corner_brackets`, `label_text`, `timecode`).

### 10.3 Vector Callouts & Hand-Drawn Marks

* `arrow_path` — Straight or curved Bézier arrow (`points[]`, `stroke_width`, `color`, `head_style`, `draw_progress`, `dash_pattern`).
* `focus_box` — Highlight box around a region (`style` solid / dashed / corner_brackets, `color`, `stroke_width`, `flicker` toggle).
* `highlighter_sweep` — Translucent yellow/colored marker stripe (`multiply` or `screen` blend, `rough_edge`, `sweep_progress` 0→1).
* `redaction_bar` — Solid censor/redaction bar over text (`color`, `height_px`, `reveal_progress`).
* `hand_drawn_mark` — Organic ink circle, underline, cross-out, or checkmark (`color`, `stroke_width`, `roughness`, `draw_progress`).
* `basic_shapes` — Rectangle, circle, hollow ring, diamond, hairline divider (`fill`, `stroke`, `corner_radius`, `dash`).

### 10.4 Clean Data & Explainer Graphics

* `bar_chart` — Clean animated vertical/horizontal bars (`values[]`, `labels[]`, `accent_color`, `stagger_ms`).
* `line_chart` — Animated stroke line/step graph with optional highlight dot and threshold line (`points[]`, `stroke_width`, `glow`, `draw_progress`).
* `icon_grid` — Matrix of clean vector icons with count-up highlight (`total_count`, `active_count`, `icon_svg`, `accent_color`).
* `checklist` — Animated item list with checkmarks drawing in one by one (`items[]`, `checked_indices[]`, `accent_color`).
* `versus_split` — Two side-by-side or tilted comparison cards with divider and labels.

---

## 11. `camera_and_motion`

### 11.1 Virtual 2D / 2.5D Camera

* `pan_x` / `pan_y` — Horizontal and vertical camera position over the canvas.
* `zoom` — Camera zoom scale (logarithmic interpolation so deep zooms feel optically constant).
* `rotation_deg` — Subtle Dutch tilt or rotational whip.
* `tilt_3d` — Perspective X/Y pitch and yaw (`tilt_x_deg`, `tilt_y_deg`, `fov_deg`) for 2.5D cards and stages.
* `overscan_clamp` — Automatically prevents camera pans, drifts, or shakes from ever exposing black frame edges.

### 11.2 Camera Movement Behaviors

* `punch_in` — Instant hard-cut zoom jump on a beat (e.g., `1.0× -> 1.15×`) with zero awkward creep.
* `continuous_drift` — Subtle, constant organic camera glide (`speed`, `direction`) so static frames stay alive.
* `spline_journey` — Smooth multi-stop camera path across a large stage with continuous velocity (no robotic dead stops).
* `handheld_wiggle` — Organic micro-camera float (`amplitude_px`, `frequency_hz`, `seed`).
* `impact_shake` — Decaying directional shockwave shake on heavy hits (`intensity_px`, `decay_ms`, `direction`).

### 11.3 Parallax & Optical Camera Coupling

* `layer_depth_z` — Assigns depth to each layer (`0` = pinned to screen margins/HUD, `>0` = moves slower in background, `<0` = moves faster in foreground).
* `camera_motion_blur` — Velocity-adaptive shutter-angle motion blur (`shutter_angle` e.g. `180°`, `adaptive_samples` `1×` on holds up to `10–12×` on fast whips/impacts) with `cut_aware_shutter` so blur never smears across hard cut boundaries.

---

## 12. `audio_and_sfx`

### 12.1 Track & Volume Control

* `trim` — Exact `[in_point, out_point]` slice of any music, voice, or SFX file.
* `volume_db` — Gain level in decibels (`-70 dB` to `+12 dB`) with keyframeable automation.
* `fade_in_out` — Smooth fade duration and curve (`linear`, `log`, `exp`).
* `pan` — Stereo left/right placement (`-1.0` left to `+1.0` right), keyframeable for directional whooshes.
* `pitch_shift` — Shifts pitch in semitones (e.g., rising pitch steps across sequential pops).

### 12.2 Music Bed Dynamics

* `ducking` — Smoothly lowers music bed volume under dialogue (`duck_db`, `attack_ms`, `release_ms`).
* `hard_mute_drop` — Drops music instantly to `-70 dB` silence over `15–30ms` for punchlines, then brings it back cleanly on the next beat.
* `loop_bed` — Seamless looping of a music track to match video duration.

### 12.3 Built-In & Custom SFX

* `sfx_place` — Drops a custom audio file or built-in procedural/foley sound at an exact timestamp (`camera_shutter`, `whoosh`, `pop`, `tick`, `crack`, `boom`, `glitch`, `riser`, `shimmer`).
* `peak_align_ms` — Shifts the SFX start slightly earlier so its loudest transient peak hits the exact cut or impact frame.
* `variation_seed` — Rotates subtle tone/pitch variations so repeated shutters or pops never sound robotic.

### 12.4 Filters & Broadcast Mastering

* `audio_filter` — Creative tone shaping (`low_pass` muffled/underwater, `high_pass` thin/radio, `telephone_bandpass`, `reverb_room`).
* `compressor` — Tightens dialogue punch and consistency (`threshold_db`, `ratio`).
* `loudness_master` — Final loudness normalization (`target_lufs` e.g. `-14 LUFS`, `true_peak_dbtp` e.g. `-1.0 dBTP`).

---

## 13. `project_and_export`

### 13.1 Project Canvas

* `resolution` — Width × Height (`1080×1920`, `1920×1080`, `1080×1350`, `1080×1080`, or custom panoramic width).
* `fps` — Frame rate (`24`, `30`, `60`).
* `color_space` — Output color profile (`bt709`).

### 13.2 Fast Preview & Inspection

* `render_still` — Renders any exact frame(s) to PNG in milliseconds for visual verification.
* `render_filmstrip` — Renders an `N`-frame contact sheet across any time range to review pacing and look at a glance.
* `render_range` — Fast draft render of a specific `[start, end]` sub-clip (e.g., 3-second hook check).

### 13.3 Final Export

* `export_video` — Encodes master MP4/MOV/WebM (`codec` h264/h265/prores/alpha_webm, `crf`, `hardware_accel`, `faststart`, `audio_bitrate`).
* `export_slices` — Slices a wide panoramic canvas into individual seamless carousel panels (PNG/MP4).

### 13.4 History & Space Templates

* `undo` / `redo` — Non-destructive step-by-step edit history.
* `save_space` / `clone_space` — Saves or clones a lightweight declarative project space (all pre-wired tracks, looks, typography, and dial defaults) so an AI only drops in new media and tweaks key dials.
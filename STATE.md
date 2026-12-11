# STATE
updated: 2026-12-11 · by: Claude (branch main) · commit: see `git log -1`

## phase board
| phase | status | acceptance | last result |
|---|---|---|---|
| P1 contracts | **closed** | `cargo xtask accept p1` | PASS 5/5 (2026-12-09, re-run at 1.2.0) |
| P2 engine core | **closed** | `cargo xtask accept p2` | all gates green at `00489c5`: export 5.3× realtime (D3D11VA + pipelined NVENC), tile cache, 10-min VRAM soak; real-clip export gate now proven by P3 (below). Not re-run: soak conflicts with the fast-feedback law. |
| P3 index | **closed** | `cargo xtask accept p3` (per-test, see below) | clippy -D warnings clean · `cargo test -p cue-index --lib` 26/26 in 0.3 s · integration tests green individually (numbers below) |
| P4 craft kit | **closed** | `cargo xtask accept p4` | PASS 4/4 in 15.2 s (2026-12-09) |
| P5 agents + harness + res | **closed** | `cargo xtask accept p5` | PASS 8/8 in 373 s (2026-12-09) |
| P7–P8 | not started | — | — |

## Moving captions (branch `duet/moving-captions`, contracts 1.11.0, 2026-12-11)
- Full report and reproduce commands: `MOVING_CAPTIONS_HANDOFF.md`.
- Built: HDR bloom pyramid + blend modes + track mattes; mixed-run typography, tracking, soft shadows, blur-pop, expo curves; lockup solver (`cue-core/src/lockup.rs`); camera speed-ramps, zoom-blur / whip / bloom-flash, raw live crops; `@moving-captions` template; `cue-edit` harness (sheet → plan → compile → strip / sheet-motion / export).
- Proof on Linux Lavapipe (no GPU): `target/portfolio-proof/reel-1.mp4` (17.5 s) and `reel-2.mp4` (22.3 s), real speech, plans 33 / 41 lines (≈ 510 / 630 tokens); regression renders on `clip (1)` portrait and `clip (2)` landscape. Every beat compiled with 0 collisions, 0 face hits, 0 out of frame.
- Plans: `templates/moving-captions/proof/`.
- Open: ramp keeps the authored audio span; real-clip integration suites (arthur, canvas, verbs) still to run on the GPU machine.

## Moving captions proof v2 (on `main`, 2026-12-11)
- Squish fix: the earlier landscape renders (`regression-clip2-landscape.mp4`, reel-2 frames from 16:9 sources) were horizontally squished, because the engine mapped source uv with the frame's aspect. Fixed end to end: `Tracks::source_aspect`, `solver::source_aspect`, rest plate, footage card shader, plugin `footage_uv` (fx `on="subject|background"` splits), glyph and zone rects, critic. Measured on `proof-clip2.mp4` against a true cover crop: best match at x/y 1.00 ± 0.01.
- Landscape reframe: `Solver::beat_rest` slides the kept 9:16 window across a wider source to the speaker's mean head position over the beat, clamped inside the picture. No bars, no stretch. Test: `a_wide_source_keeps_the_subject_in_the_kept_window`.
- Glyph path (`per="word|glyph"`, arc/spine/plane paths) now gets tracking, soft contact+ambient shadows, blur-pop entrances (drop + scale + 1.4 px blur to sharp) and per-unit shutter motion blur. Cascade arrange is a curved flying run.
- Three recipes on both test clips, as plain KDL: `templates/moving-captions/proof/proof-clip1.kdl` (portrait) and `proof-clip2.kdl` (landscape). Kinetic stack + card cascade + hero behind head + script write-on + arrow draw-on; body-wrapped arc/spine type + selection + bursts; push/truck/tilt/rack/whip/zoom-blur, extruded plane type, mono cut with silhouette rim and redaction bars sliding off. Timing is beat/word timestamps from the index; no audio gating.
- Assets: `templates/moving-captions/proof/make-res.sh <out>` makes the photo cards and copies the doodle SVGs; set `CUE_RES=<out>`.
- New harness commands: `cue-edit export-kdl <clip> <scene.kdl> <out.mp4>`, `cue-edit sheet-kdl <clip> <scene.kdl> <out.jpg> [height] [step] [cols]`.
- Outputs (Lavapipe): `target/portfolio-proof/proof-clip1.mp4` (16.7 s, 147 s to export), `proof-clip2.mp4` (15.85 s, 153 s), `proof-clip{1,2}-frames.jpg` every 0.25 s. Copied to `/mnt/project-files/cue-proof/`.
- Checks: `cargo clippy --workspace -- -D warnings` clean; `cue-core` lib 35/35, `cue-critic` 0, `cue-doc` 7/7, `cue-contracts` 26/26, `cue-harness` 13/13 lib tests pass; `cargo xtask contracts --check` matches. Integration suites still need the GPU box.

## Moving captions proof v3 (on `main`, 2026-12-11)
- Proofs compile 100% from JSON plans through `cue-edit` (`templates/moving-captions/proof/proof-clip{1,2}.plan.json`); the hand-written v2 KDL scenes are removed. Details: `MOVING_CAPTIONS_HANDOFF.md` § Proof v3.
- Compiler: camera on every beat, head-track free side with lead-room fallback, kinetic per-word/glyph type, behind-head hero on the crown, head arcs, hairline marks, cascade decks with peel-out, mono rim look, per-line redact bars, raw crops refused.
- Engine: mirrored cascade, ink-hugging glyph selection, `rect` bars with `length`, despeckled silhouette rim.
- Outputs: `target/portfolio-proof/proof-clip1.mp4` (16.7 s, 279 s export on Lavapipe), `proof-clip2.mp4`, `proof-clip{1,2}-frames.jpg` every 0.25 s; copied to `/mnt/project-files/cue-proof/`.
- Checks: clippy `--all-targets -D warnings` clean; cue-core 35/35, cue-contracts 26/26, cue-doc 7/7, cue-harness lib pass; contracts --check 58 match. `tests/arthur.rs` needs P3 fixtures (GPU box).
- Next: a test shot with headroom for the behind-the-head hero; plans for `IBl0wFSfAHpIyb7P.mp4` and the coffee-shop clip.

## Moving captions proof v5 (on `main`, contracts 1.12.0, 2026-12-11)
- Audit fixes on v4: hero kept under the safe top, orbit ends fade as letters turn edge-on, card decks about 2× bigger (face-based column), graphic card hero fills the paper and the type rides the card's whip-off (no blank sheet, no white-out). Details: `MOVING_CAPTIONS_HANDOFF.md` § Proof v5.
- Outputs: `proof/v5/` (both reels, 0.25 s sheets, compiled kdl, plans), also in `/mnt/project-files/cue-proof/v5/`.
- Checks: clippy `--all-targets -D warnings` clean; cue-core 35/35, cue-harness lib 17/17; contracts --check 58 match.
- Next: plan → compile as an MCP verb; a clip 2 hero beat needs headroom the crop lacks.

## Moving captions proof v4 (on `main`, contracts 1.12.0, 2026-12-11)
- `cue-edit` is an 8-recipe compiler: hero-behind-bloom, card-cascade, body-wrap-arc, editorial-selection, depth-3d-extrude, silhouette-redact, kinetic-graphic-card, object-orbit. All eight are in the template's archetype list for agents. Details and kill-switch: `MOVING_CAPTIONS_HANDOFF.md` § Proof v4.
- Engine: rounded glass-rim photo cards with feathered shadows, curved 22° cascades sized to the free column, sheen + gradient on glowing type, depth-shaded extrude, hairline selection draw-on, exits blur-pop/scale-drop/peel/fade-blur, orbit far-side defocus, silhouette rim edge fades, League Gothic + Allura roles.
- Contract amendment 1.12.0: glyph `lean=` for orbit rings.
- Outputs: `target/portfolio-proof/proof-clip1.mp4` (16.7 s), `proof-clip2.mp4` (17.9 s), `proof-clip{1,2}-sheet.jpg`, `video1-compare.jpg`; copied to `/mnt/project-files/cue-proof/v4/` and committed in `proof/v4/`.
- Checks: clippy `--all-targets -D warnings` clean; cue-core 35/35, cue-contracts 26/26, cue-doc 7/7, cue-harness lib 17/17; contracts --check 58 match.
- Next: bigger cascades on wide shots, a test shot with headroom for clip 2's behind hero, plan → compile as an MCP verb.

## P3 results (GTX 1050 Ti, local fallback path because no Groq key on this machine)
- full 60 s index: 24 beats, 177 words, 19/19 subject+face, eyes on 24 beats — **95 s** (was 393 s before lazy mattes)
- lazy matte for hero beat: 2 chunks in 26.5 s, 2/30 chunks on disk, flicker mean 0.0289 (gate ≤ 0.04)
- real-clip export from real beats: 1643 frames 1080×1920 in 31.2 s (1.75× realtime incl. inline matting), 3/30 chunks after
- killed-worker resume 64.1 s · offline-first defer→complete 44.9 s · eyes (antigravity ACP) 17.4 s · Groq pool vs real API: bogus key → Auth in 0.2 s; real transcription **BLOCKED: no GROQ_API_KEYS here**

## P4 results
- 13 kit primitives (6 micro: tape-label, odometer, frame-wrap, particles-air, graph-line, type-cursor; 7 diagram: orbit-icons, shape-morph, matrix-grid, callout-measure, timeline-rail, path-draw, halo-dial) render their benchmark moment from hand-written KDL, zero warnings, deterministic mid-frame hash; Δ vs bare frame 0.31–24.
- Rig verbs from one line each: hinge Δ29.1, float 10.2, snap_to_socket 29.8, mask_fill 17.3, split_wipe 32.4. Materials: riso, halftone, stipple, chalk, flat → 5 distinct.
- Design: manifest `library/components/<id>.kdl` + pure layout `cue-doc/src/kit.rs` → child IrNodes (`<beat>.<role>-<piece>`); rasters in `cue-core/src/kit.rs` (vello_cpu). Contracts unchanged (1.1.0).
- Deviations: path-draw/graph-line "camera follows head" rides the content (scale+offset), not a Follow rig; callout-measure sizes from dials, not the target silhouette; `Rig::Pull` now starts pushed in and eases to rest (never shows the frame edge); enum-like choices are text slots (dials are numeric).
- Frames: `target/cue-frames/kit/`.

## P5 results (2026-12-09)
- **M3 proof:** Gemini via `agy acp` drove cue's MCP server through clone → look ×6 → storyboard ×2 → place → tune → render in one ACP turn (121 s). Run closed `exported` with 0 open findings. The agent read `place`'s safe-area collision from the check payload and fixed it with `tune`. Re-exporting the same document gives 1674/1674 identical decoded frames (container bytes differ; NVENC/mux).
- **Claude Code adapter** (`claude-agent-acp`): clone → look through the same MCP path in 34 s; it repaired two typed `E_ARGS` errors itself.
- **FSM:** restart parks interrupted runs as `failed(app_closed)`, answers dangling tool_use as aborted, closes half-streamed messages, and is idempotent. Abort settles to idle. The log hash chain verifies.
- **MCP:** stdio JSON-RPC exposing 11 tools, 4 resources and notifications (jobs, findings). Every call goes through the Executor: validated, budgeted, spilled, logged, idempotent per call id. No shell or fs.
- **canvas Half 1:** the spec benchmark (`meaning-triad` from `diagram-morph`) took 14 calls, with a GPU preview, save and place. Freehand (13 segments), linear curve, a light typo (did_you_mean) and `art` are all refused, and refused ops write nothing. Kit pieces render through the component's material.
- crates: `cue-agents` (exec, project, events, mcp, acp, native, providers, runs, paths; bins `cue-mcp`, `cue-run`), `cue-harness` (+canvas), `providers/*.toml` (antigravity, claude-code, codex, deepseek, groq).
- **Findings:**
  - agy never answers `session/new` when cwd holds a multi-GB `target/`, so sessions run in the space folder.
  - agy names MCP tools in `rawInput {ServerName, ToolName}`; only those structured fields are trusted for auto-approval.
  - `space.sqlite` now runs in WAL mode, because the driver and the agent's `cue-mcp` write to it concurrently.
- **Open:**
  - Native loop is verified by unit tests only: **BLOCKED, no GROQ/DEEPSEEK key**.
  - Native loop is non-streaming: one delta per completion.
  - Canvas `art`/`parts`/`trace` answer `E_NOT_ENABLED` until the v1.0 ImageGen adapter and segmenter exist.
  - Verb deadlines are measured, not enforced (long verbs are jobs).
  - The diagram-morph preview on b09 overflows the right frame edge: kit zone fitting.
  - The HTTP MCP transport (Developer Mode) is not built.
- Contracts amended to **1.2.0**: `ComponentDoc.material` (see `contracts/CHANGELOG.md`).
- Live run: `CUE_HOME=… CUE_INDEX_DIR=target/cue-index-fixtures/p3-index target/debug/cue-run --provider antigravity --approve-gates --media <clip> "<goal>"`. `CUE_ACP_TRACE=<file>` records the agent's wire.

## P6 results (2026-12-09)
- **M4 met:** Gemini via `agy acp` built a full `@template:arthur` reel on the real clip in one ACP turn with 45 successful verbs: clone, look/find, storyboard ×2, a `place` on all 24 beats, then render. It ran `exported` with 0 open findings. The reel used 6 arthur effects: line-caption ×17, keyword-caption ×4, and one each of behind-word, illustration-arthur (`@res:illustrations/staircase`), counter-geometry and step-sequence. It repaired both refusals itself: `subject.head` was not tracked on b02, and an unknown dial on illustration-arthur. Scene and draft are in `target/p6-m4/spaces/untitled/`.
- **P6 arthur test** (`cargo test -p cue-harness --test arthur`, 418 s): clone imports the curated kit and the grade resolves. 7 effects place and render on real beats; frames are in `target/p6-arthur/`. Most of the time goes to lazy matting the first behind-subject card per beat (35–190 s).
- **Template** `templates/arthur/`:
  - `style.cue` and a `resources/` kit with `resources.toml`.
  - Grade `luts/warm-gallery.cube` (33³), plus `textures/paper-cold` and `textures/gallery-wall`, all generated by `tools/arthur_resources.py`.
  - 7 hand-drawn single-line SVG illustrations.
  - `components/illustration-arthur` and `components/painting-cutaway` (from the `frame-wrap` kit).
- **Effects** in `library/effects/` (07 §1; the registry now loads it): keyword-caption, line-caption, behind-word, split-depth-title, counter-geometry (from odometer), step-sequence.
- **Engine:**
  - `cue-core/src/textblock.rs`: text wraps into balanced lines inside the 84 % title-safe width at the node's rest scale, shrinks only past 3 lines (2 behind), and is clamped into the safe width. The highlight is set in `[type].keyword` and drawn as an accent card in register; front text gets a soft shadow.
  - `shape import=` now renders: `kit::parse_svg` + `import_shape` (subpath-aware draw-on via `reveal`). Malformed, transformed or non-path SVGs fail at resource import (`cue-res` thumbnails them).
  - IR `Text.accent`.
- Contracts amended to **1.3.0**: component layers accept `anchor="primary"` and per-axis offset expressions (see `contracts/CHANGELOG.md`; schemas unchanged).
- **Open:**
  - **painting-cutaway has no paintings.** `resources/paintings/` is empty: real public-domain paintings must be downloaded, and that waits for the owner's OK. The component compiles but has not been placed.
  - behind-word's default `ink` tone is faint on bright walls (3.1:1 on b08); the model can tune `tone`.
  - The source clip's burned-in lower-thirds (b06/b07) collide with front titles. The collision check sees only tracked regions, not on-screen text.
  - M5 (critic gates 1–3) is not started.

## cue-index architecture decisions (2026-12-09)
- **ASR default = Groq** (`whisper-large-v3-turbo`, word+segment timestamps, multi-key pool: `GROQ_API_KEYS` / `GROQ_API_KEY` / `~/.cue/groq-keys`; round-robin, 429 cools a key from `retry-after`/`x-ratelimit-reset-*`, 401/403 retires it, bounded wait `CUE_GROQ_MAX_WAIT_S`=300). Groq word times pass through align (`align_source=groq`). No key/offline → stage Deferred.
- Local ONNX Whisper + wav2vec2 only with `CUE_ASR=local` (models `required=false` in models.lock.toml).
- Groq also backs eyes (`qwen/qwen3.8-27b`, ≤3 images → contact sheets); provider chain ACP → Gemini → Groq, `CUE_EYES=` picks one.
- **RVM matting is lazy**: fixed 48-frame chunks (+16 warm-up, never across a cut), one file per chunk `matte/v1-NNNNN.plane`, computed only when the compositor asks for a `side="behind"` subject or via `cue-indexd matte <media> <from> <to>`. Invalidated on proxy/shot reruns. Stage 6 keeps YuNet, pose, depth @2 Hz local.
- Hang root cause (4.5 h p3_killed): child stdout piped but never drained → Windows pipe full → worker blocked in `writeln!`. Fixed with `run_child` (drain thread + deadline). Integration tests use a cached 8 s clip.

## crates
| crate | state | fast check |
|---|---|---|
| cue-contracts | frozen 1.10.0 | `cargo xtask accept p1` |
| cue-doc | compiler front end, IR, printer, patches, kit layouts | `cargo test -p cue-doc` |
| cue-core | solver, fonts, wgpu lit compositor, vello_cpu shapes + kit rasters, rig verbs, VRAM ladder, tile cache | `cargo test -p cue-core` |
| cue-media | FFmpeg 8.1, HW enc/dec, mixer, export, preview stream | `cargo test -p cue-media` |
| cue-index | 8 stages, Groq pool, lazy matte, IndexLocator/Tracks, `cue-indexd` | `cargo test -p cue-index --lib` |
| cue-res | Resource DB (sqlite-vec + FTS5), embeddings, find, frame store | `cargo test -p cue-res --lib` |
| cue-harness | space verbs, taste layers, lineage, canvas, templates (+ `library/effects`) | `cargo test -p cue-harness --test canvas` (20 s), `--test verbs` (60 s), `--test arthur` (7 min) |
| cue-agents | Run FSM driver, MCP server, ACP host, native loop, events | `cargo test -p cue-agents --lib --test p5` (1 s) |

## environment
- `source "$LOCALAPPDATA/cue-toolchain/env.sh"` before cargo (MSVC link, Win SDK NuGet, FFmpeg 8.1 LGPL, libclang).
- GTX 1050 Ti 4 GB: perf gates at spec values belong to an RTX-3060-class runner (`CUE_PERF_GATE=1`).
- Deviation: FFmpeg 8.1 instead of spec's 7 (7.1 no longer published by BtbN).

## v1 base primitives (v1-goal.md §2, contracts 1.4.0)
- 2.1 glyph engine (`cue-core/glyphs.rs`: line/orbit/arc/spine/frame/silhouette/plane, word/glyph units, eased stagger; finishes neon/chrome/puffy/extrude/selection/pill) · 2.2 `view` sub-viewports + surface masks · 2.3 WGSL substrate (`cue-core/plugin.rs`: naga validate + line:col diags + 64×64 dry run, frame/layer stages, matte + depth + audio energy; 21 core shaders in `library/shaders/`) · 2.4 mesh deform bend/curl/wave/bulge · ink-bleed/smear transitions — all smoke-rendered on `ref/clip (1).mp4` (`target/release/cue-smoke`, sheets in `target/v1-smoke/out/`).
- Gates: `cargo check --workspace` + `cargo clippy --workspace -- -D warnings` clean · `contracts --check` 52 match · `cargo test -p cue-core --lib` 30/30. 2.5 below.

## v1 motion lock (§2.5, contracts 1.5.0)
- `Rig::Headlock` (plate pan + eye-line levelling, push owned by the plate, bounded by the picture) · source furniture in stage 6 v5 (`cue-index/furniture.rs`: PP-OCRv5 det → `source.text.<n>`, letterbox `content_box` the plate covers, depth `subject.body` + 6 bands) · stage 8 v2 free zones avoid body/text/bars, zone text wraps + fits · audio transients (`BeatRecord.hits`, `b07.hit|hit(n)|drop`, `BusKind::Transient` → `audio_energy()`); smoke-verified on both clips (`out/sheet-furniture.png`).
- Gates: workspace clippy `-D warnings` clean · `contracts --check` 52 match · lib tests cue-contracts 25, cue-core 31, cue-index 30, cue-doc 7 green. Next: 2.4 fan/cascade/parallax hands, 2.6 craft runner, critic, hands, /reverse, app.

## v1 craft runner (§2.6, contracts 1.6.0)
- `cue-harness/craft/`: geometry (hand-drawn strokes/arrows/brackets/diagrams, layered bar/stacked/line/area/radar charts → plain-path SVG), lab (staged-grade `.cube`, torn mask, gobos, tileable paper/grain/halftone/riso), `fit-curve` (library match or Nelder–Mead 1–2 cubic fit saved to `curves/`), sandboxed Python (`-I`, audit hooks: no net/subprocess/ctypes/writes outside `CUE_OUT`, timeout); `cue-craft <jobs.json>` bin · engine: `mask="@res:textures/x"` map mask, `shape size=` honoured + zone fit + title-safe; smoke `@res:` resolver + `CUE_LUT`; verified on both clips (`out/sheet-craft3.png`, `sheet-craft4.png`, `sheet-lab*.png`).
- Gates: clippy `-D warnings` clean · `contracts --check` 54 match · lib tests contracts 26, core 31, doc 7, harness 13 green. Not yet: ImageGen adapter + Asset Gate (canvas Half 2), §2.4 fan/cascade/parallax. Next: those, then critic, hands, /reverse, app.

## v1 dealt groups (§2.4 complete, contracts 1.7.0)
- `group arrange="fan|cascade|tumble|diorama" spread stagger over curve` → per-card `IrMotion::Deal` (solver: fan pivot round a grip, cascade staircase + yaw, tumble 3D throw settling askew, diorama depth parallax); smoke-verified with live view cards on clip 2 (`out/sheet-deal.png`).
- Gates: clippy `-D warnings` clean · `contracts --check` 54 match · lib tests contracts 26, doc 7, core solver 3 green. Next: ImageGen adapter + Asset Gate (canvas Half 2), then critic, hands, /reverse, app.

## v1 critic (09, contracts 1.8.0)
- `crates/cue-critic`: gate 1 frame-exact over the IR (same solver + `textblock::place` as the compositor; tracks through the plate): `F_COLLISION` face/hands/mic/`source.text.*`/`subject.body`, `F_PLACEMENT`, `F_SAFE`, `F_DEAD`, `F_OFFBEAT`, `F_CONTRAST` (render pixels), `F_SLOP` (new), `F_UNSEATED`, `F_TRANSITION_REPEAT` · gate 2 pairwise eyes (hook + touched + seeded 30 %, refs `templates/<id>/refs/<archetype>*.mp4`) · gate 3 taste patches vs IR · `cue-harness/critic.rs` `HarnessStage` + `gates_from_env` wired into `cue-mcp`/`cue-run`; real-track smoke via `CUE_CRITIC=1 cue-smoke` (logo/face/body collisions on clip 1).
- Gates: clippy `-D warnings` clean · `contracts --check` match · `cue-critic` gate tests 3/3 (seeded multi-defect doc), lib tests contracts 26, core 32.

## v1 hands (craft over MCP + 26 effects, contracts 1.8.0)
- `craft` reaches agents as a `canvas` op (`{craft: {tool, name, ...}}` → `CanvasResult.crafted`, `Harness::canvas_craft` writes the space's `resources/` + `curves/` and registers in ResDb), keeping invariant 7's 11 verbs · `library/effects/` holds 26 effects on the 6 base primitives, each a 4-control manifest (caption, keyword, line, behind-word, split-depth, steps, counter, headlock, body-wrap, orbit text/pills, word-cloud, gradient, editorial poster, brush-glow, puffy, behind-glow, pip, torn reveal, page-flip, halftone card, lcd zoom, gobo, cards-around, image-trail, carousel, parallax diorama) · reverse contracts (`reverse.rs`: request, Toolsmith calls/results, sequenced `ReverseEnvelope`, `EventBody::Reverse`) frozen with them.
- Gates: every effect pixel-checked on clips 1+2 via `CUE_CRITIC=1 target/release/cue-smoke` (contact sheets `target/v1-smoke/out/sheet-fx{1,2,3}.png`); fixed from pixels: per-word pill badges, rim glow fades at the desk, orbit radius, brush z, torn/page-flip zone · clippy `-D warnings` clean · `contracts --check` 58 files match.

## v1 Toolsmith /reverse (08, `crates/cue-reverse`)
- Harness-layer crate: `journal.rs` (append-only JSONL of `ReverseEnvelope`, torn-tail repair, resume by stage, replay `since(seq)`) · `measure.rs` (cuts from histogram jumps, OKLab k-means palette + accent, grade fitted vs a neutral prior → `LutSpec`, `source.text.*` type events with fitted entrance curves) · `forge.rs` (Toolsmith executor on the reference clip via `Smoke`: shader = naga + 64×64 dry run + render + changes-the-frame + deterministic; effect = registry + compile + render + critic gate 1; curve/craft via the craft runner; render_compare pairs rebuild/reference frames; write_style; file_gap) · `style.rs` (measured header from `raw.style.cue`, LUT baked, linted by `parse_style`) · `gaps.rs` (`missing-capabilities.md` upsert, dedupe by name) · `run.rs` (stage FSM over a `Brain`, budget, `tool_defs()` cut from the contract schema). Agents: `cue-agents/src/reverse.rs` `ModelBrain` (native loop; native provider now honours `SessionConfig.tools`) + `cue-reverse` bin (`~/.cue/reverse/<run>/`, events on stdout).
- Gates: clippy `-D warnings` clean (reverse, agents) · `cue-reverse` lib 9/9 · `tests/forge.rs` real-footage run on clip 1 passes (ripple shader proven, broken shader located at 2:x, face-stamped effect fails gate 1, head-riding effect passes, LUT + style written, resume refused after done) · agents lib 9/9. The historical v1 proof did not include a live model run.

## working law
Small targeted per-crate checks in the foreground (`cargo clippy -p <crate>`, `cargo test -p <crate> --lib`). Never chain slow multi-crate accept runs in one background call; never re-run closed phases.

## Cinema engine pivot

- Contracts 1.10.0 add the web component manifest, optical light-wrap intensity, and the Toolsmith web effect call. The editor still exposes 11 verbs.
- The renderer uses one CDP worker per engine. It serves vendored assets and current source/crops on loopback, supplies beat time and tracks, and uploads premultiplied RGBA passes through the existing compositor. Optics still run after all layers. The engine and the worker both cache frames.
- Five effects and seven 2K materials are in the library. The batch accepts typed editor calls, writes a regular scene document and uses the native export pipeline. See `CINEMA_PROOF.md` for shots, commands, timings and observed limitations.
- Toolsmith web authoring validates a manifest and real footage renders. ACP mounts a separate stdio server. Native ModelBrain retains the measurements and recent tool pairs when it compacts history.

## Cinema verification

- `cargo xtask accept p1` passed all five gates. The contract suite reported 34 passed and the generated TypeScript type-check reported zero errors.
- `cargo clippy --workspace -- -D warnings` passed. `cargo xtask contracts --check` matched all 58 output files.
- Chromium reported hardware ANGLE D3D11 on Intel UHD Graphics 630. Two different split-depth passes produced distinct alpha buffers, and a repeated pass returned identical PNG bytes.
- The source clips have no audio stream. The proof makes no claim about dialogue-driven pacing or transcription. Browser-heavy export is slower than real time on this machine.
- Local Toolsmith MCP proof passed Gate 1 and alpha detection. Two pairs of independently rendered frames matched byte for byte. A signed-in ACP run is still unverified.
- Regression renders covered 26 native effects and 21 shaders on both primary excerpts. All five cinema effects rendered one full-resolution frame each on both additional clips.

## Next entry point

Use `tools/cue-webrender/final.json` with `cue-cinema` on a locally indexed clip. The next performance work belongs at `tools/cue-webrender/worker.mjs` and `crates/cue-webrender/src/lib.rs`. Measure CDP capture and PNG transport separately and keep the alpha and frame repeatability checks when replacing that path. Expand the held-out style proof from the supplied reference edits. The interface remains frozen.

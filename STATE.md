# STATE
updated: 2026-12-09 · by: Claude (Opus 5.5) · commit: see `git log -1`

## phase board
| phase | status | acceptance | last result |
|---|---|---|---|
| P1 contracts | **closed** | `cargo xtask accept p1` | PASS 5/5 (2026-12-09) |
| P2 engine core | **closed** | `cargo xtask accept p2` | all gates green at `00489c5`: export 5.3× realtime (D3D11VA + pipelined NVENC), tile cache, 10-min VRAM soak; real-clip export gate now proven by P3 (below). Not re-run: soak conflicts with the fast-feedback law. |
| P3 index | **closed** | `cargo xtask accept p3` (per-test, see below) | clippy -D warnings clean · `cargo test -p cue-index --lib` 26/26 in 0.3 s · integration tests green individually (numbers below) |
| P4 craft kit | **closed** | `cargo xtask accept p4` | PASS 4/4 in 15.2 s (2026-12-09) |
| P5 agents + harness + res | not started | `cargo xtask accept p5` | — |
| P6–P8 | not started | — | — |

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

## cue-index architecture decisions (2026-12-09)
- **ASR default = Groq** (`whisper-large-v3-turbo`, word+segment timestamps, multi-key pool: `GROQ_API_KEYS` / `GROQ_API_KEY` / `~/.cue/groq-keys`; round-robin, 429 cools a key from `retry-after`/`x-ratelimit-reset-*`, 401/403 retires it, bounded wait `CUE_GROQ_MAX_WAIT_S`=300). Groq word times pass through align (`align_source=groq`). No key/offline → stage Deferred.
- Local ONNX Whisper + wav2vec2 only with `CUE_ASR=local` (models `required=false` in models.lock.toml).
- Groq also backs eyes (`qwen/qwen3.8-27b`, ≤3 images → contact sheets); provider chain ACP → Gemini → Groq, `CUE_EYES=` picks one.
- **RVM matting is lazy**: fixed 48-frame chunks (+16 warm-up, never across a cut), one file per chunk `matte/v1-NNNNN.plane`, computed only when the compositor asks for a `side="behind"` subject or via `cue-indexd matte <media> <from> <to>`. Invalidated on proxy/shot reruns. Stage 6 keeps YuNet, pose, depth @2 Hz local.
- Hang root cause (4.5 h p3_killed): child stdout piped but never drained → Windows pipe full → worker blocked in `writeln!`. Fixed with `run_child` (drain thread + deadline). Integration tests use a cached 8 s clip.

## crates
| crate | state | fast check |
|---|---|---|
| cue-contracts | frozen 1.1.0 | `cargo test -p cue-contracts` |
| cue-doc | compiler front end, IR, printer, patches, kit layouts | `cargo test -p cue-doc` |
| cue-core | solver, fonts, wgpu lit compositor, vello_cpu shapes + kit rasters, rig verbs, VRAM ladder, tile cache | `cargo test -p cue-core` |
| cue-media | FFmpeg 8.1, HW enc/dec, mixer, export, preview stream | `cargo test -p cue-media` |
| cue-index | 8 stages, Groq pool, lazy matte, IndexLocator/Tracks, `cue-indexd` | `cargo test -p cue-index --lib` |

## environment
- `source "$LOCALAPPDATA/cue-toolchain/env.sh"` before cargo (MSVC link, Win SDK NuGet, FFmpeg 8.1 LGPL, libclang).
- GTX 1050 Ti 4 GB: perf gates at spec values belong to an RTX-3060-class runner (`CUE_PERF_GATE=1`).
- Deviation: FFmpeg 8.1 instead of spec's 7 (7.1 no longer published by BtbN).

## working law
Small targeted per-crate checks in the foreground (`cargo clippy -p <crate>`, `cargo test -p <crate> --lib`). Never chain slow multi-crate accept runs in one background call; never re-run closed phases.

## next entry point
P5 agents + harness + res: read `mega-spec/03`, `04`, `05` in full, then `crates/cue-agents` (Run FSM driver, log vs wire, tool executor, compaction, MCP server with 11 verbs, ACP host, native HTTP loop), `crates/cue-res` (style.cue, resource DB), `crates/cue-harness` (clone, storyboard, place, tune, taste). Gate: clone → storyboard → place → render end-to-end through MCP with ACP.

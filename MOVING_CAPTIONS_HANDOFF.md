# Moving Captions — Handoff

Branch `duet/moving-captions` · contracts **1.11.0** · built and proven on a cloud Linux x86_64
box with **no GPU**: every render below ran on Mesa **Lavapipe** (Vulkan on the CPU) and the
software x264 encoder. A hardware GPU with NVENC is expected to be 10–30× faster.

## What was built

Only the missing pieces. Shutter motion blur, the 3D camera + DOF, springs, the RVM matte,
Whisper ASR and linear light-wrap already existed in `cue-core` / `cue-index` and were reused.

| Upgrade (02 spec) | Where |
|---|---|
| 1. Multi-pass HDR bloom (13-tap down/up pyramid, tinted), blend modes `add/screen/multiply/overlay`, layer track mattes (`matte-of= matte=alpha|luma|alpha-inv`) | `cue-core/src/compositor.rs`, `shaders/bloom.wgsl`, `shaders/glue.wgsl` |
| 2. Editorial mixed runs (2–3 roles/sizes/colours per lockup), negative tracking, tight leading, feathered soft shadows, animated per-node Gaussian `blur-pop` (blur → sharp), real Z-depth staging under the 35 mm DOF camera, expo speed curves (`expo-out`, `expo-in-out`) | `compositor.rs`, `shaders/card.wgsl`, `textblock.rs`, `library/curves/` |
| 3. Typography-aware, collision-free lockup solver around the features box (eyes→mouth), the detector head box and the silhouette; behind-the-head hero placement over the crown | `cue-core/src/lockup.rs` |
| 4. Source speed-ramps (`ramp=` / `ramp-len=` on the beat camera: expo ease-in to the peak into the cut, frame-blended smear), cross-cut `zoom-blur` / `whip` / `bloom-flash`, b/w grain impact snap, raw borderless live crops (`view` of `subject.eyes`/`mouth`/`eye.l`… with feathered shadow, drift, zero chrome), Z-plane cutouts | `compositor.rs` (`ramp_src`), `library/shaders/bloom-flash.wgsl`, `cue-harness/src/edit.rs` |
| 5. Native beat-strip renderer: one `Engine` + `TileCache`, labeled JPEG contact strips at any height | `cue-harness/src/smoke.rs`, `label.rs`, `cue-edit strip` |
| Fonts | `Noto Sans Condensed` (Noto Sans at wdth 62.5, black) for the condensed role; **Caveat** (OFL, added) for the script role; Instrument Serif Italic and Inter Display already bundled |
| `@moving-captions` template | `templates/moving-captions/style.cue` (roles, palette, pacing: breathing beats between hits) |
| Choreography harness | `cue-edit` (`crates/cue-harness/src/bin/cue-edit.rs`, `edit.rs`): Director Sheet JSON → compact plan JSON → `scene.kdl` → strips / motion sheets / MP4. Zero per-edit scripts |

Contract amendment 1.11.0 (once, regenerated, `cargo xtask contracts --check` = 58 files match):
blend, track mattes, bloom tint, tracking, soft shadow, zoom-blur and bloom-flash transitions,
bloom optics, expo curves, camera speed-ramp. See `contracts/CHANGELOG.md`.

## The agent loop (what a model actually sends)

1. `cue-edit sheet <clip> [from to]` → the Director Sheet: every beat's time span, words,
   stressed words, energy and face box, plus the archetypes / roles / colours / transitions
   the template offers.
2. The model writes one plan (`templates/moving-captions/proof/*.plan.json`): per beat an
   archetype (`hero-behind`, `mixed-stack`, `depth-3d`, `word-flash`, `detail-cutouts`,
   `impact-cut`, `breathe`), the runs (word, role, scale, colour, glow, the spoken word it
   lands on), an optional transition and an optional `ramp`.
3. `cue-edit compile` places every run with the lockup solver and reports collisions,
   face hits and out-of-frame runs per beat. `cue-edit strip` renders any frames to check.
4. `cue-edit export` writes the 1080×1920 30 fps H.264 + source audio.

## Cost of a plan (tokens ≈ bytes / 3.5)

| | plan | Director Sheet window |
|---|---|---|
| reel-1 (17.5 s, 9 beats) | 33 lines, 1 800 B ≈ **510 tokens** | 0–26 s: 2 181 B ≈ 620 tokens |
| reel-2 (22.3 s, 10 beats) | 41 lines, 2 209 B ≈ **630 tokens** | 61–89 s: 2 622 B ≈ 750 tokens |
| regression clip (1) (6 beats) | 7 lines, 976 B ≈ 280 tokens | — |
| regression clip (2) (5 beats) | 6 lines, 814 B ≈ 230 tokens | — |

The whole sheet for the 99.6 s speech clip is 7.1 KB (≈ 2 000 tokens).

## Timings (honest Lavapipe CPU numbers, this box)

| step | time |
|---|---|
| plan → scene compile (solver) | **0.02 s** for 9–10 beats (0.47 s process wall incl. loading the index) |
| 6-frame beat strip, 480 px | **2.9 s** (first strip of a process, incl. GPU init); later strips ≈ 0.3–0.5 s per frame at 540 px |
| motion sheet (every beat × 5 frames, 300–360 px) | 6–10 s for 45–50 frames |
| export reel-1, 17.5 s | **92.9 s** (218 s on an earlier run while other jobs shared the CPU) |
| export reel-2, 22.3 s | **205 s** |
| export regression clip (1), portrait | **316.5 s** |
| export regression clip (2), landscape | **65.3 s** |
| index the 99.6 s speech clip (local Whisper large-v3-turbo on CPU, align, prosody, person geometry, eyes) | ≈ 6.5 min |
| RVM subject matte, 92 s of 1080p footage | 400 s |

## Proof artifacts

`target/portfolio-proof/` (copied to `/mnt/project-files/cue-proof/`):

- `reel-1.mp4`, `reel-2.mp4` — 1080×1920 30 fps H.264 + AAC, real speech, one plan each.
- `reel-1-motion-sheet.jpg`, `reel-2-motion-sheet.jpg` — every beat, entrance → hold → exit.
- `physics-proof-sheet.jpg` — rows: HDR bloom (white behind-head hero, crimson word);
  blur-pop at t = 0.03 / 0.10 / 0.13 / 0.23 s; Z-depth + DOF, mixed-run lockup, raw cutouts,
  track-matte fill + screen blend; cross-cut zoom-blur / whip / bloom-flash / b&w snap;
  speed-ramp into the cut (frames at +1.10 / 1.40 / 1.52 / 1.60 / 1.65 s then the next beat).
- `regression-clip1-portrait.mp4` + motion sheet, `regression-clip2-landscape.mp4` + motion
  sheet — the founder's silent clips. **Correction:** the landscape one (and any frame from a 16:9
  source) was horizontally squished; it predates the cover-crop fix below. Use the v2 proofs.
- `proof-clip1.mp4`, `proof-clip2.mp4`, `proof-clip{1,2}-frames.jpg` (v2, see "Proof v2").
- `reel-*.kdl`, `regression-*.kdl` — the compiled scenes.

Every compiled beat reported 0 collisions, 0 face hits, 0 out of frame.

## Reproduce

Models: YuNet, Whisper and the RVM matte download into `~/.cue/models/<sha>/` on first use.
On this box the Rust downloader could not reach the release CDN for RVM, so it was fetched by
hand with `curl` into `~/.cue/models/88d45312…/rvm_mobilenetv3_fp32.onnx` (sha256 verified).

ASR: set `GROQ_API_KEYS` (or `GROQ_API_KEY`) to use the hosted Whisper; with no key,
`CUE_ASR=local` runs Whisper large-v3-turbo on the machine (the reels here were indexed that
way). Keep key files outside the repo; nothing in the repo reads or stores a key.

### Linux (Lavapipe or a real GPU)

```bash
sudo apt-get install -y mesa-vulkan-drivers ffmpeg libavformat-dev libavfilter-dev libavdevice-dev clang pkg-config
export ORT_DYLIB_PATH=/path/to/libonnxruntime.so      # onnxruntime 1.2x+ shared lib
export CUE_INDEX_DIR=$PWD/target/cue-index
export CUE_ASR=local                                   # or export GROQ_API_KEYS=...
cargo build --release -p cue-index --bin cue-indexd -p cue-harness --bin cue-edit

CLIP=ref/test-onto/IBl0wFSfAHpIyb7P.mp4
P=templates/moving-captions/proof
target/release/cue-indexd index "$CLIP"
target/release/cue-indexd matte "$CLIP" 0 92
target/release/cue-edit sheet "$CLIP" 0 26 > sheet.json
target/release/cue-edit compile "$CLIP" $P/reel-1.plan.json target/portfolio-proof/reel-1.kdl
target/release/cue-edit strip "$CLIP" $P/reel-1.plan.json strip.jpg 540 b01:0.6,b02:0.9,b04:1.2
target/release/cue-edit sheet-motion "$CLIP" $P/reel-1.plan.json target/portfolio-proof/reel-1-motion-sheet.jpg 360
target/release/cue-edit export "$CLIP" $P/reel-1.plan.json target/portfolio-proof/reel-1.mp4
# reel-2: same with reel-2.plan.json (sheet window 61 89)
# regression: "ref/test-onto/clip (1).mp4" + regression-clip1.plan.json, "clip (2).mp4" + regression-clip2.plan.json
# track-matte proof frame: cue-edit strip-kdl "$CLIP" $P/track-matte-proof.kdl out.jpg 540 b03:1.2
```

### Windows (PowerShell, NVENC/D3D11)

```powershell
$env:CUE_INDEX_DIR = "$PWD\target\cue-index"
$env:CUE_ASR = "local"            # or $env:GROQ_API_KEYS = "..."
cargo build --release -p cue-index --bin cue-indexd -p cue-harness --bin cue-edit
$clip = "ref\test-onto\IBl0wFSfAHpIyb7P.mp4"; $p = "templates\moving-captions\proof"
.\target\release\cue-indexd.exe index $clip
.\target\release\cue-indexd.exe matte $clip 0 92
.\target\release\cue-edit.exe compile $clip "$p\reel-1.plan.json" target\portfolio-proof\reel-1.kdl
.\target\release\cue-edit.exe export  $clip "$p\reel-1.plan.json" target\portfolio-proof\reel-1.mp4
```

Hygiene: `cargo clippy --workspace -- -D warnings` is clean; `#![deny(clippy::todo, clippy::unimplemented)]` untouched.
Tests on this box: `cue-contracts` (26 + 3 goldens + 5 FSM), `cue-doc` (7 + 10), `cue-harness` lib (13) and
`cue-core` lib (33) pass. The real-clip integration suites (`cue-harness/tests/{arthur,canvas,verbs}.rs`)
were not run here: they need the P3 fixture that `cargo xtask accept p3` cuts with `h264_nvenc`,
which this GPU-less box cannot do. Run them on the Windows GPU machine.

## Proof v2 (on `main`)

The earlier landscape renders were squished: source uv was mapped with the frame's aspect.
Fixed in the solver, the footage card shader, the effect prelude's `footage_uv` and the critic;
a wider source is now cover-cropped at 1:1 pixel aspect, and `Solver::beat_rest` slides the kept
window to the speaker for each beat. Measured x/y on `proof-clip2.mp4` vs a true crop: 1.00 ± 0.01.

```bash
source env.sh   # outside the repo: ORT_DYLIB_PATH, CUE_INDEX_DIR, optional GROQ_API_KEYS
templates/moving-captions/proof/make-res.sh /path/to/res && export CUE_RES=/path/to/res
P=templates/moving-captions/proof
target/release/cue-edit sheet-kdl  "ref/test-onto/clip (1).mp4" $P/proof-clip1.kdl target/portfolio-proof/proof-clip1-frames.jpg 320 0.25 12
target/release/cue-edit export-kdl "ref/test-onto/clip (1).mp4" $P/proof-clip1.kdl target/portfolio-proof/proof-clip1.mp4
target/release/cue-edit sheet-kdl  "ref/test-onto/clip (2).mp4" $P/proof-clip2.kdl target/portfolio-proof/proof-clip2-frames.jpg 320 0.25 12
target/release/cue-edit export-kdl "ref/test-onto/clip (2).mp4" $P/proof-clip2.kdl target/portfolio-proof/proof-clip2.mp4
```

Recipes, as written in those two scenes (copy a beat block to reuse one):
1. Kinetic stack + card cascade: `per="word"` line with stagger and blur-pop; `group arrange="cascade"`
   of `prop res="@res:cards/…"`; a big card flying in with a glow flash; a condensed hero
   `side="behind"` with a subject matte, glow 4→0.5 and blur 1.6→0; script with `animate prop="reveal"`;
   `shape import="@res:doodles/arrow-curve"` drawing on.
2. Body-wrapped type: `path="arc"` (around `subject.head`, or a free arc with `radius`/`sweep`),
   `path="spine"`; hero `per="glyph" finish="selection"` with burst doodles.
3. Camera + graphic cut: push / truck / tilt-settle / rack / whip / zoom-blur; `path="plane"
   finish="extrude"`; `fx bw-grain on="background"` + `fx silhouette-glow` under the text, and
   `redact-bar` shapes sliding off each word; `bloom-flash` cut (`motive="exposure"`).

Timing is the index's beat and word grid (`cut grid="words"`); nothing is gated on audio.

## Footage

`ref/test-onto/IBl0wFSfAHpIyb7P.mp4` (the speech clip, already in the repo) is third-party
interview footage. It is used here only as internal engineering proof; clear the rights
before showing these reels to a client or posting them. Beats with profanity (b05, b09, b10,
b19, b22, b31) and b38 were left out of the cuts.

## Known gaps

- The speed-ramp keeps the authored audio span, so the last 0.35 s of a ramped beat shows
  footage up to ≈ 0.26 s ahead of the sound (masked by the smear and the cut). An
  audio-following ramp (pitch-preserving stretch) is not built.
- `subject.head` from the index is an inflated box that reaches past the top of the frame;
  the solver uses the detector face box for behind placement and the eyes→mouth box as the
  no-go zone instead.
- Lavapipe export runs at ≈ 0.08× realtime; numbers on a real GPU were not measured here.
- Pushed to `origin/main` on 2026-12-11 (the branch was fast-forwarded into main).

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

_Superseded by Proof v3 below: the hand-written `proof-clip{1,2}.kdl` scenes these commands name were removed; use the JSON plans._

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

Recipes, as written in the v2 hand scenes (now superseded by the v3 plans below):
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

## Proof v3: compiled from JSON plans (on `main`)

The v2 scenes were hand-written KDL while `cue-edit compile` still produced a static
box-packer layout. v3 retires that: both proofs now compile 100% from a compact JSON plan
through `cue-edit` (no hand KDL, no coordinates in the plan), and the compiler drives the
real engine primitives.

```bash
. env.sh && export CUE_RES=/path/to/res     # env.sh lives outside the repo
P=templates/moving-captions/proof
target/release/cue-edit export "ref/test-onto/clip (1).mp4" $P/proof-clip1.plan.json target/portfolio-proof/proof-clip1.mp4
target/release/cue-edit export "ref/test-onto/clip (2).mp4" $P/proof-clip2.plan.json target/portfolio-proof/proof-clip2.mp4
# export also writes the compiled scene beside the mp4 (proof-clip1.kdl)
ffmpeg -i target/portfolio-proof/proof-clip1.mp4 -vf "fps=4,scale=180:-1,tile=12x6" -frames:v 1 proof-clip1-frames.jpg
```

What the compiler now does per beat (`crates/cue-harness/src/edit.rs`):
- **Camera on every beat**: the plan's `cam` (push, push-hard, slam, pull, truck, tilt, rack)
  or the archetype's default; truck heads toward the free side; rack runs between the
  nearest and farthest runs; breath drift always on; `ramp` speed-ramps into the cut.
- **Free side** from the whole head track, not the face box. When the head fills the width
  (tight profile), cards go into the face's lead room, never over the back of the head.
- **Kinetic type**: front runs set `path="line"` per word (stagger 0.07 s) or per glyph
  (0.035 s) with blur-pop; held type drifts and pushes to 1.035; everything exits (`float`,
  `rack-focus` behind) before the cut.
- **Behind-the-head hero**: only the biggest run goes behind, centred on the crown (face top
  plus a third of its height); the rest stack in front below it. If the head would hide more
  than half the hero (no headroom, as in both test clips' opening shots) it falls forward.
- **Run fields**: `p` = line | arc | arc-head | wrap | spine | plane; `x` = selection | extrude.
  `arc-head` / `wrap` bend the run around `subject.head` and fall back to a free arc when the
  crown would leave the frame. `selection` hugs the measured ink band (compositor) and the
  lockup keeps that run 0.04 off the frame edges so the handles show.
- **Beat fields**: `cards` (cascade deck of N, mirrored to the free side, staggered landing
  with an impact glow, micro-drift, staggered peel-out before the cut), `big` (a slammed big
  card), `marks` (underline, burst, arrow, brackets; hairline 1.5-2.5 px at any size),
  `look:"mono"` (bw grain on the background + a despeckled silhouette rim, text raised over
  it), `redact` (a bar per line sized to that line's ink, sliding off in turn; the word's
  glow is held dark until its bar has gone, so nothing bleeds out).
- **Refused**: raw rectangular eye/mouth crops (`cut` only takes eyes, eye.l, eye.r, mouth,
  face, hand.l, hand.r, shown as framed loupes), unknown words and unknown cameras.

Engine fixes that came with it: cascade decks mirror on the left (`solver.rs`); the glyph
selection frame measures the inked rows (`compositor.rs`); `rect` generator takes a `length`
dial for bars (`raster.rs`); `silhouette-glow` despeckles its edge with a ring average
(`silhouette-glow.wgsl`).

Checks: `cargo clippy --workspace --all-targets -- -D warnings` clean; `cue-core` lib 35/35,
`cue-harness` lib + unit tests pass, `cue-contracts` 26/26, `cue-doc` 7/7;
`cargo xtask contracts --check` 58 files match. `tests/arthur.rs` needs the P3 fixtures
(`cargo xtask accept p3` on the GPU box) and was not run here.

Open: both test clips have little headroom, so the behind-the-head hero falls forward on
their opening beats; it needs a shot with headroom (or a reframe that lowers the speaker) to
show. Clip 3 and 4 by those names are not in `ref/test-onto/` (only clip (1), clip (2),
`IBl0wFSfAHpIyb7P.mp4` and `Man_working_in_coffee_shop_c2b7a449.mp4`).

## Proof v4: the 8-recipe compiler (on `main`)

`cue-edit` now compiles eight named recipes. A plan names one per beat (`arch`) and the
compiler fills in the rest: the base staging, the camera, the exits, the marks, the cards.
The proofs use all eight across the two test clips and compile 100% from the JSON plans
(`proof-clip1.plan.json` 26 lines, `proof-clip2.plan.json` 26 lines, no coordinates).

The rendered reels, contact sheets, compiled `.kdl` and plans are committed in `proof/v4/`
(`proof-clip1.mp4`, `proof-clip2.mp4`, `proof-clip{1,2}-sheet.jpg`, `video1-compare.jpg`).

| recipe | what the compiler stages | clip |
|---|---|---|
| `hero-behind-bloom` | tall-display word scaled to the room above the crown, behind the head, white glow with gold bloom tint, light wrap 0.55 onto the hair | 1 (b01), 2 (b01 falls forward, see below) |
| `card-cascade` | 4 rounded glass-rim photo cards deal on a curved flight (bend + 22° tilt, motion blur, impact flash), drift, peel out in turn; then a big card | 1 (b02), 2 (b07) |
| `body-wrap-arc` | the smallest run bends round the head, a spark mark | 1 (b03) |
| `editorial-selection` | hairline selection frame (1.8 px, 7 px handles, draw-on with glow) on the biggest run, circle-wrap and spark doodles | 2 (b02) |
| `depth-3d-extrude` | the nearest run gets a depth-shaded extrude (lit face, ambient-occluded walls, bevel highlight) | 1 (b05), 2 (b03) |
| `silhouette-redact` | mono grain, glowing silhouette rim, ink-tight bars slide off line by line; each word shows only as its bar starts to move | 1 (b06), 2 (b05) |
| `kinetic-graphic-card` | a cream paper card whips in, dark type sets on it centred with an accent kicker bar, type leaves top line first, card punches out through a bloom flash | 1 (b04), 2 (b04) |
| `object-orbit` | a ring of type round the crown: near side sharp, far side dimmed and soft; the ring leans flatter when the head leaves little headroom | 1 (b07), 2 (b06) |

Engine work under it:
- Cards: photo cards (all four corners opaque) get rounded SDF corners (7% of the card
  height), a 1.8 px glass rim (key light from the top-left plus a top gloss) and a feathered
  drop shadow; cascades fly a curved path with 22° tilt. Decks are sized so the whole cascade
  stays inside the free column and above any type in it (a narrow column deals a tighter
  cascade before it deals smaller cards).
- Type: `tall-display` (League Gothic) and `luxury-script` (Allura) roles, OFL. Glowing
  type gets a diagonal HDR sheen sweep and a soft top-to-bottom gradient that feeds the bloom.
  A front line never stands taller than 0.15 frame heights over a speaker (no limit on a
  paper card).
- Extrude shader: 32 samples, ambient occlusion and falloff down the wall, top-lit face,
  bevel highlight.
- Exits `blur-pop`, `scale-drop`, `peel`, `fade-blur` and the `expo-in` curve; the hero
  blur-pops, others fade-blur, staggered top line first.
- Orbit: the far side defocuses; new `lean=` dial (contracts 1.12.0).
- Silhouette rim: despeckled as before, and it now fades out near the frame's left, right
  and top edges (a body leaving frame is a crop, not an outline) and over the lowest third.
- Doodles: `circle` (circle-wrap) and `spark` join underline, burst, arrow, brackets.

Agents: the template's archetype list now carries all eight recipes, so a storyboard written
over MCP can name them (test `the_template_lists_every_recipe`). The plan → `cue-edit
compile` step itself is still a harness command, not one of the 11 verbs.

```bash
. env.sh && export CUE_RES=/path/to/res     # env.sh lives outside the repo
P=templates/moving-captions/proof
target/release/cue-edit export "ref/test-onto/clip (1).mp4" $P/proof-clip1.plan.json target/portfolio-proof/proof-clip1.mp4
target/release/cue-edit export "ref/test-onto/clip (2).mp4" $P/proof-clip2.plan.json target/portfolio-proof/proof-clip2.mp4
ffmpeg -i target/portfolio-proof/proof-clip1.mp4 -vf "fps=4,scale=180:-1,tile=12x6" -frames:v 1 proof-clip1-sheet.jpg
```

Outputs: `proof-clip1.mp4` (16.7 s, about 165 s to export on Lavapipe), `proof-clip2.mp4`
(17.9 s, about 130 s), `proof-clip{1,2}-sheet.jpg` every 0.25 s, `video1-compare.jpg`
(0.20 s strips: `ref/easily-able-to-make/video1.mp4` over our b01 hero and b02 cards).

Kill-switch, checked on the rendered frames:
1. Squish: 1080×1920, square pixels, cover crop (fixed in v2, unchanged).
2. Cards rounded, rimmed, tilted, curved blurred flight, peel-out, beside the head: pass.
3. Tall-display behind the head with light wrap: pass on clip 1. Clip 2's opening shot has
   no headroom (crown at 0.40 of a 0.43 top), so the hero falls forward there.
4. Luxury script with sheen: pass.
5. Hairline doodles and selection frame: pass.
6. Redact bars cover the whole word until they move: pass (words are held invisible under
   the bar while their entrance runs).
7. Silhouette rim without blobs: pass after the edge and seat fades.
8. Depth-shaded extrude: pass.
9. Reading order top to bottom, nothing on the frame edge: pass; the orbit ring's far side
   runs close to the top margin on clip 1.
10. Everything compiled from JSON: pass.

Honest gaps against the reference (`video1-compare.jpg`): its cards are bigger and fill the
side of a wide shot; our talking-head crops leave a narrow column beside the head, so our
cascades are smaller. Clip 2's orbit is nearly flat (3° lean) because the head almost fills
the frame height. The graphic card's type is smaller than the card could hold.

Checks: `cargo clippy --workspace --all-targets -- -D warnings` clean; cue-core 35/35,
cue-contracts 26/26, cue-doc 7/7 (+ integration), cue-harness lib 17/17; `cargo xtask
contracts --check` 58 match after the 1.12.0 amendment.

## Proof v5: audit fixes (on `main`)

A second look at the v4 sheets against `video1.mp4` found four real failures; all four are
fixed in the compiler and engine, and both reels were re-exported from the same JSON plans
(committed in `proof/v5/`):

| check that failed in v4 | fix |
|---|---|
| clip 1 hero `BUILT` touched the frame top (ceiling 0.44 + camera push) | `behind_hero` ceiling is `frame.top − 0.02`, up to 45% may sink behind the crown; the hero now sits about 6% under the top edge, head over its foot like `GYMS` |
| orbit ends piled into a smudge of edge-on letters | `glyphs.rs` `rim()`: a unit fades by how squarely it faces the camera (full from \|cos\| 0.82, gone under 0.35), so the ring reads as a band that turns out of view |
| cards a quarter of the reference's size | `card_column`: the deck uses the column from just outside the face (not the hair box) to 0.012 from the frame edge, cap 0.24, tighter spreads first; cascade cards about 2× v4 (h ≈ 0.16), big card 0.16–0.30 |
| graphic card: small type, blank paper then a white-out at the cut | the hero line scales to 96% of the paper's width (others by √k, restacked in reading order, fitted to 82% of the height); the card whips off the far side with turn and motion blur, and the type and kicker bar ride it off, so no frame shows empty paper |

The v4 note about clip 2's redact bars was a misread: the bars cover each word fully and the
letters show only as each bar slides off, as designed.

Still open: clip 2's `hero-behind-bloom` falls forward because the head fills the frame top
(no headroom exists in that crop); `KEEP GOING` on clip 2's graphic card already spans the
paper, so it stays one line; plan → compile is not an MCP verb yet.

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

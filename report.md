# cue — progress report

**As of:** 2026-12-08 · **Contracts version:** 1.1.0 · **Phases:** P1 closed, P2 accepting (6 of 9 steps pass)

`cue` is a sovereign, AI-native video compiler. A video is a typed document (`scene.kdl`, KDL v2). A Rust + `wgpu` engine compiles that document deterministically into frames, and models edit intent through 11 MCP verbs, never through pixels or raw coordinates. Slop is a compile error, not a prose rule.

This report covers everything built so far: the frozen contracts (P1), the three engine crates (P2), the bugs found and fixed along the way, the environment, and what remains. `STATE.md` is the terse handoff file; this is the long-form version.

---

## 1. Phase board

| Phase | Status | Acceptance | Result |
|---|---|---|---|
| **P1** contracts | **closed** | `cargo xtask accept p1` | **PASS**, 5 of 5 steps |
| **P2** engine core | **accepting** | `cargo xtask accept p2` | **6 of 9 pass** (see §5) |
| P3 index | not started | `accept p3` | — |
| P4 craft kit | not started | `accept p4` | — |
| P5 agents + harness | not started | `accept p5` | — |
| P6 arthur + critic | not started | `accept p6` | — |
| P7 interface | not started | `accept p7` | — |
| P8 proof | not started | `accept p8` | — |

### Commit history

| Commit | What |
|---|---|
| `6bfcec0` | P1: freeze `cue-contracts` and the xtask acceptance harness |
| `bfc25c9` | P2: `cue-doc` compiler front end + contracts 1.1.0 (relative offset) |
| `8b88e6b` | P2: `cue-core` engine (solver, fonts, wgpu 2.5D lit compositor) |
| `d9fbb80` | P2: `cue-media` (FFmpeg 8.1, hardware encode, audio mixer, export) + `accept p2` |
| `cfc9bf2` | P2: export throughput 0.43× → 1.56× realtime; GPU NV12 output transform |

### Code size (Rust + WGSL)

| Crate | Lines | Layer |
|---|---|---|
| `cue-contracts` | 13,572 | shared contracts |
| `cue-doc` | 4,120 | engine |
| `cue-core` | 2,945 | engine |
| `cue-media` | 1,226 | engine |
| `xtask` | 393 | tooling |

The architecture's strict downward layering holds. `cue-core` knows nothing about models, templates or taste, and no placeholder crates exist: P3–P5 crates are created only when their phase builds them at full strength.

---

## 2. Engineering laws, and how they are enforced

- **No stubs.** The workspace denies `clippy::todo`, `unimplemented`, `dbg_macro`, `unwrap_used` and `panic`, plus `unsafe_code`. `cargo xtask lint` also scans for stub patterns, and `accept p1` runs that scan as its first step.
- **Real acceptance only.** There are no mock renderers and no fake provider responses. GPU tests run on the real GPU, and media tests decode and encode real files through FFmpeg.
- **Contract discipline.** Generated schemas and TS bindings live in `contracts/`, and `cargo xtask contracts --check` fails on any drift. There has been one amendment, 1.1.0, logged in `contracts/CHANGELOG.md`, and P1 was re-accepted after it.
- **Slop as types.** Linear easing on visible moves, unlit plates, unshadowed cutouts, frozen holds, raw coordinates, hex colours, free font names and missing depth are all schema errors with `E_SLOP_*` codes. Each one is tested by a golden fixture.

---

## 3. P1: `cue-contracts` (closed)

### What it contains
- **Document schemas.** These cover `scene.kdl` (a closed node-kind set with stable NodeIds `<beat>.<role>[.<n>]` and beat-relative `TimeRef`), `storyboard.kdl`, component and effect manifests, `parts.kdl`, taste patches, techniques, the `style.cue` header plus a body linter, provider manifests and `models.lock.toml`.
- **Time model.** 1/240000 s ticks, which divide every common frame rate and the 48 kHz audio rate exactly.
- **12 cross-crate traits.** These include Renderer, PreviewSink, MediaDecoder, MediaEncoder and the others named in the spec.
- **11 MCP verbs.** Each has typed args, a `VerbResult` (applied diff plus a cheap verification payload) and a `VerbError`.
- **Run FSM.** A pure transition table with gates, property-tested at 4096 cases × 5 properties.
- **Canonical log.** It is hash-chained and append-only, with idempotent orphan `tool_use` repair, a wire projection that preserves the KV cache, and the handoff summary for compaction.
- **IPC.** The `CueEvent` stream is seq-numbered and resumable, and there are 35 Tauri commands.
- **Code catalogs.** The `E_` / `W_` / `F_` / `R_` codes carry hints and are exported to `catalog/codes.json` and TS.
- **Remaining records.** These are beat and index records, critic findings and the gate-2 rubric, and the media boundary (frames, packets, encode settings, bus events).

### Generated outputs (`contracts/`, 52 files)
- `schema/*.json` (JSON Schema via schemars)
- `ts/cue-contracts.ts` (via specta), which `tsc --strict` checks with a conformance file
- `catalog/codes.json`, `catalog/tools.json`, `VERSION`, `CHANGELOG.md`

### Golden fixtures
There are 98 golden files: 21 valid and 77 invalid. An invalid fixture is named `CODE.name.ext` and must fail with **exactly** that code (set equality), so a parser cannot pass by over-reporting.

### Amendment 1.1.0
It adds `Placement.offset: Option<[f64; 2]>`, a signed relative offset where taste patches and edit-mode moves land. Unsigned or absolute values stay `E_SLOP_RAW_COORD`.

### `accept p1` result
| Step | Result |
|---|---|
| stub lint | PASS |
| clippy `-D warnings` | PASS |
| tests (25 unit, 3 golden suites, 5 FSM property tests) | PASS, 33 of 33 |
| `contracts --check` (52 files) | PASS |
| `tsc --strict` conformance | PASS, 0 errors |

---

## 4. P2: the engine crates

### 4.1 `cue-doc`: the compiler front end
- **Library loader.** It loads 10 named piecewise-cubic curves, validated as monotonic and non-linear and evaluated exactly with Newton plus bisection. Springs use a closed-form damped harmonic oscillator. The loader also reads presets (in/out), 9 looks × 5 roles, and 5 light presets.
- **Cut compiler.** A `CutPlan` maps the beat clock onto output time.
- **Resolution.** It turns a `scene.kdl` into a typed IR. Inputs are the template, the library, the index and resources. The IR carries roles, tokens, materials, curves, presets, looks, lights, anchors and zones, matte stability, part sets with pivots, and components with slots, dials, repeat and stagger. Staggers are compressed to fit the beat. An absent optional slot drops only that property, or the layer if the slot is primary content.
- **Analysis.** It detects dead holds and builds the engine event bus.
- **Incremental compile.** Results are memoised per node with frame invalidation. A one-node edit recompiles in **≈1.6–2.3 ms worst case against a 50 ms budget**.
- **Canonical printer.** It writes the document back to KDL, and every golden round-trips.
- **Edits.** Structural patches, taste-patch re-application and KDL diff.
- **Tests:** 12 pass.

### 4.2 `cue-core`: solver, fonts, compositor
- **Motion solver.** It handles curves, springs, seeded fBm wiggle and float, presets, tracks with lag, rig verbs, and camera rigs with mandatory breath drift. All randomness seeds from `hash(node_id, param)`.
- **2.5D parallax.** A depth warp `D·e^(−a·z)` with `a = 0.150498` gives exactly 0.3× parallax at z = −8.
- **Fonts.**
  - rustybuzz shaping with script itemisation and cmap fallback across scripts.
  - x-height matching when it falls back.
  - `E_GLYPH_MISSING` and `W_FONT_FALLBACK` diagnostics.
  - Bundled OFL fonts: Instrument Serif, Inter, JetBrains Mono and Noto Sans (Latin, Arabic, Devanagari).
- **GPU.** A wgpu 30 device on Vulkan, with a `GpuPool` of leased textures.
- **Card pass (WGSL).**
  - Perspective cards, lit in luminance using cone light presets.
  - An OKLab palette-remap material with posterize, stipple, halftone, chalk and riso modes.
  - Edge tooth and boil.
  - Contact shadows.
  - Footage and matted-subject screen cards, with the matte merged in the shader.
- **Glue pass.** Halation, motion-modulated chromatic aberration, vignette, seeded grain, gate weave and sRGB encode.
- **NV12 output transform.** A GPU compute pass gives exact BT.709 limited range.
- **Text and vectors.** These are rasterised on `vello_cpu`, which is deterministic, and memoised by content hash.
- **Determinism record.** Every frame gets a BLAKE3 `FrameHash`.
- **Tests:** 9 pass, including 4 on the real GTX 1050 Ti: bit-identical repeated renders, live motion, matte occlusion (text behind the speaker is correctly hidden), and inspection frames written to `target/cue-frames/`.

### 4.3 `cue-media`: decode, encode, audio, export
- **FFmpeg 8.1** via `ffmpeg-next` 8.1.
  - Probe.
  - Frame-accurate decode: seek plus a look-ahead, so random access matches sequential reads.
  - Audio decode to 48 kHz stereo.
- **MP4 writer.**
  - Hardware H.264, trying NVENC → QSV → AMF → MediaFoundation, plus AAC.
  - Closed GOPs, and the stream is tagged BT.709 / tv range.
- **Audio mixer.**
  - Integrated loudness per BS.1770 (K-weighting with absolute and relative gates).
  - Side-chain ducking: −9 dB, 120 ms attack, 400 ms release.
  - Normalisation to −14 LUFS, then a 4× oversampled true-peak limiter at −1 dBTP.
- **Export.**
  - The voice lane is cut-aware, with 3 ms fades at every cut.
  - Frames are rendered to NV12 on the GPU, then sent to the hardware encoder.
  - Each export records per-frame hashes, and two exports produce bit-identical frame hashes.
- **Tests:** 6 pass.
  - probe and decode.
  - export determinism.
  - GPU NV12 checked against the exact BT.709 formula.
  - audio: loudness, ducking, limiter.
  - plus ignored timing and profiling tests that `accept p2` runs.

---

## 5. `accept p2`: current result (6 of 9)

| Step | Result |
|---|---|
| P1 suite (33 tests) | PASS |
| cue-doc tests (12) | PASS |
| incremental compile budget (≤ 50 ms) | PASS, worst ≈ 2 ms |
| cue-core tests incl. GPU determinism (9) | PASS |
| cue-media tests (6) | PASS |
| clippy / lint | PASS |
| **export speed 1080×1920 (gate 3× realtime)** | **FAIL: 1.56×** on GTX 1050 Ti |
| **10-minute GPU budget soak** | **FAIL: not built** |
| **60 s export from a real clip with index records** | **FAIL: not built** (needs P3) |

### Export speed, measured
- The starting point was **0.43× realtime**.
- **SHA-256 frame hashing** cost 35–44 ms a frame. It is now BLAKE3, at about 2.5 ms.
- **CPU RGBA→NV12** conversion moved to a GPU compute pass.
- The matte merge moved into the card shader.
- Result: **1.56× realtime** (187 frames in 3.98 s, `h264_nvenc`).
- What remains per frame: about 5 ms to collect (decode and footage upload), about 4 ms of GPU work, then a synchronous map wait and NVENC.
- The next lever is double-buffered async readback, so frame N+1 renders while frame N maps and encodes.

The 3× gate is specified for RTX-3060-class hardware, and this machine has a GTX 1050 Ti. Run it on the right hardware with `CUE_PERF_GATE=1 cargo xtask accept p2`.

---

## 6. Bugs found by real tests and fixed

| Bug | Fix |
|---|---|
| GPU Vello changed 22–39 pixels between runs, which breaks the determinism invariant | Text and vectors moved to `vello_cpu`; renders are bit-identical |
| The decoder dropped the overshoot frame on sequential reads | Added a `pending` look-ahead frame |
| Every footage frame was cached forever (memory leak) | Footage and matte use per-frame temp leases |
| The swscale reference used BT.601, not BT.709 | Exact BT.709 formula, with outputs tagged |
| Stagger overflowed the beat | Staggers are compressed to fit |
| An absent optional slot dropped the whole layer | Only the property is dropped, unless it is primary content |
| The memo didn't actually skip resolution | The memo lookup moved inside `resolve` |
| `NodeBody` had a duplicate `kind` key in the schema | Retagged as `"node"` |
| Fixture blob hashes were 63 characters long | Corrected to 64 |

---

## 7. Environment and decisions

- **Toolchain.** Rust 1.99.1 (edition 2024), with MSVC 14.44 as the linker.
  - The winget Windows SDK install was cancelled at the UAC prompt. The **Windows SDK 10.0.26100** instead comes from Microsoft's official NuGet packages, unpacked into `%LOCALAPPDATA%\cue-toolchain`.
  - Before cargo, always run `source "$LOCALAPPDATA/cue-toolchain/env.sh"` in Git Bash.
- **FFmpeg 8.1 LGPL shared** (BtbN), because 7.1 builds are no longer published. This deviates from the spec's "FFmpeg 7" and is a decision for the owner.
  - There is no x264, so the software fallback encoder is MediaFoundation.
  - The binaries are not committed.
- **libclang** for bindgen comes from the pip wheel.
- **GPU.** This machine has a GTX 1050 Ti (4 GB), which is below the spec's RTX-3060-class runner. Correctness and determinism gates run here; performance gates need the target hardware.
- **No colour emoji font yet**, so emoji currently fail with `E_GLYPH_MISSING`.
- **Where validation lives.** Context-free validation (every slop type) is in `cue-contracts`. Resolution errors (`E_UNRESOLVED_ANCHOR`, `E_ROLE_MISSING`, `E_RES_MISSING`, …) belong to `cue-doc`, and those codes are already in the frozen catalog.

---

## 8. Known gaps (not yet built)

- Tile cache (01 §10).
- Depth of field and motion blur: these currently sample mip LODs, not a thin-lens circle-of-confusion gather.
- A 3D LUT is not wired into the glue pass.
- Guided-filter matte edge restoration and spill decontamination.
- DXGI `QueryVideoMemoryInfo` budget discovery and the full pressure ladder.
- The `Renderer`, `PreviewSink`, `MediaDecoder` and `MediaEncoder` traits are not wired as trait objects. Export calls the concrete types.
- The low-latency preview encoder.
- Hardware decode (D3D11VA/D3D12VA). Decode is threaded software decode for now; encode is hardware.
- Proxy generation.

---

## 9. Next steps

1. **Pipelined readback.**
   - Split `render_impl` in `crates/cue-core/src/compositor.rs` into `submit → Pending` and `collect(Pending) → Frame`.
   - Double-buffer the export loop in `crates/cue-media/src/export.rs`.
   - Measure with `CUE_PROFILE=1 cargo xtask accept p2`.
2. Build the tile cache.
3. Build the 10-minute soak: the pressure ladder plus the DXGI budget.
4. Wire the trait objects, then add D3D11VA decode, the preview encoder and proxies.
5. **P3, `cue-index`.** This unblocks the 60 s real-clip export gate.

## 10. How to verify

```bash
source "$LOCALAPPDATA/cue-toolchain/env.sh"
cargo xtask accept p1        # contracts: expect PASS
cargo xtask accept p2        # engine: expect 6/9 on GTX 1050 Ti
cargo xtask contracts --check
cargo test --workspace
cargo clippy --workspace --all-targets
```

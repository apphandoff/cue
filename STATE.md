# STATE
updated: 2026-12-08 · by: Claude (Opus 5.5) session "bootstrap + P1" · commit: see `git log -1` (P1 freeze)

## phase board
| phase | status | owner | acceptance | last result |
|---|---|---|---|---|
| P1 contracts | **closed** | this session | `cargo xtask accept p1` | **PASS**: 5/5 steps (stub lint · clippy -D warnings · 33 tests · contracts --check 52 files · tsc strict 0 errors) |
| P2 engine core | not started | next | `cargo xtask accept p2` | suite not built (reports FAIL "crates not built") |
| P3 index | not started | — | `cargo xtask accept p3` | — |
| P4 craft kit | not started | — | `cargo xtask accept p4` | — |
| P5 agents + harness | not started | — | `cargo xtask accept p5` | — |
| P6 arthur + critic | not started | — | `cargo xtask accept p6` | — |
| P7 interface | not started | — | `cargo xtask accept p7` | — |
| P8 proof | not started | — | `cargo xtask accept p8` | — |

## frozen contracts
All in `crates/cue-contracts`, generated outputs in `contracts/` (version file `contracts/VERSION`). Hashes: `sha256sum contracts/schema/*.json contracts/ts/cue-contracts.ts` (checked by `contracts --check`).

| contract | version | where | generated |
|---|---|---|---|
| cross-crate traits (12 + helpers) | 1.0.0 | `src/traits.rs` | TS for data types |
| scene.kdl (closed node set, slop types) | 1.0.0 | `src/doc/{scene,node,values,expr}.rs` | `schema/scene.schema.json` |
| storyboard.kdl | 1.0.0 | `src/doc/storyboard.rs` | `schema/storyboard.schema.json` |
| components / effect manifests | 1.0.0 | `src/doc/component.rs` | `schema/component.schema.json` |
| parts.kdl | 1.0.0 | `src/doc/parts.rs` | `schema/parts.schema.json` |
| taste patches | 1.0.0 | `src/doc/taste.rs` | `schema/taste.schema.json` |
| technique | 1.0.0 | `src/doc/technique.rs` | `schema/technique.schema.json` |
| style.cue header + body linter | 1.0.0 | `src/cfg/style.rs` | `schema/style-header.schema.json` |
| provider manifests | 1.0.0 | `src/cfg/provider.rs` | `schema/provider-manifest.schema.json` |
| models.lock.toml | 1.0.0 | `src/cfg/models_lock.rs` | `schema/models-lock.schema.json` |
| 11 verbs + VerbResult + VerbError | 1.0.0 | `src/verbs.rs` | `schema/*.args/result.schema.json`, `catalog/tools.json` |
| Run FSM + gates | 1.0.0 | `src/run.rs` | `schema/run-state|run-event|gate.schema.json` |
| canonical log, orphan repair, wire projection, compaction | 1.0.0 | `src/log.rs` | `schema/log-event|wire-message|handoff-summary.schema.json` |
| CueEvent stream + 35 Tauri commands | 1.0.0 | `src/ipc.rs` | `schema/cue-event.schema.json`, `ts/cue-contracts.ts` (`CueCommands`) |
| code catalogs (E_/W_/F_/R_) | 1.0.0 | `src/codes.rs` | `catalog/codes.json`, `CODE_HINTS` in TS |
| beat records / index progress | 1.0.0 | `src/index.rs` | `schema/beat-record.schema.json` |
| critic findings, gate-2 rubric, stage-7 eyes | 1.0.0 | `src/critic.rs` | `schema/finding|compare-answer|shots-answer.schema.json` |
| media boundary (frames, packets, encode settings, bus events) | 1.0.0 | `src/media.rs` | TS |

Amendment log: `contracts/CHANGELOG.md` (1.0.0 records the decisions made where the spec was silent).

## crates
| crate | state | test command → result |
|---|---|---|
| cue-contracts | complete to 11 §5 P1 | `cargo test -p cue-contracts` → 33 pass (25 unit, 3 golden: 21 valid + 77 invalid fixtures, 5 Run-FSM property tests @ 4096 cases) |
| xtask | `contracts [--check]`, `accept <phase>`, `lint` | `cargo xtask accept p1` → PASS |
| cue-doc, cue-core, cue-media | not created (P2) | — |
| cue-index, cue-harness, cue-res, cue-agents, cue-reverse | not created (P3–P5) | — |

Crates are added to the workspace when their phase builds them at full strength; no placeholder crates exist (Goal anti-goal: no skeletons).

## environment (this machine)
- **Always** `source "$LOCALAPPDATA/cue-toolchain/env.sh"` before cargo in Git Bash. It puts the Rust 1.99.1 toolchain and MSVC 14.44 `link.exe` ahead of Git's `/usr/bin/link`, and sets `LIB`/`INCLUDE` to the Windows SDK.
- Windows SDK 10.0.26100 comes from Microsoft's official NuGet packages (`Microsoft.Windows.SDK.CPP[.x64]` 10.0.26100.9457), unpacked into `%LOCALAPPDATA%\cue-toolchain\winsdk`. The winget SDK install was cancelled at UAC (0x80070642). A system SDK install (VS Installer → Windows 11 SDK) would make the env script optional.
- No rustup proxies in `~/.cargo/bin`; the toolchain lives at `~/.rustup/toolchains/stable-x86_64-pc-windows-msvc`.
- Node 26 + npm 11 (pnpm absent; `contracts/ts` uses npm). TypeScript 5.9.3, pinned in `contracts/ts/package.json`.
- GPU: NVIDIA GTX 1050 Ti (4 GB) + Intel UHD 630. **Below the spec's RTX-3060-class runner** (01 §13, 11 §5): P2's performance gates (60 s export ≤ 20 s, 10-minute 6 GB soak) cannot be measured here at spec values; correctness and determinism gates can.
- ffmpeg 9.0.1 "essentials" CLI only (winget Gyan.FFmpeg.Essentials). It has **no dev headers or shared libs**, so `ffmpeg-next` cannot link. P2 `cue-media` needs FFmpeg 7.x LGPL shared builds plus headers. The spec pins FFmpeg 7.

## failing right now
- none (`cargo xtask accept p1` → PASS)

## decisions this session
- Contract split: `cue-contracts` owns the **context-free** schema and every slop type (closed node set, required fields, linear ban, unlit/unshadowed/unmaterialed/frozen/no-role/hex/font/raw-coord/no-depth/unmotivated, freehand). `cue-doc` (P2) owns **resolution** against index + template + resources (`E_UNRESOLVED_ANCHOR`, `E_ROLE_MISSING`, `E_TOKEN_MISSING`, `E_MATERIAL_MISSING`, `E_CURVE_MISSING`, `E_RES_MISSING`, `E_MATTE_UNSTABLE`, `E_GLYPH_MISSING`, `E_PART_MISSING`, `E_PIVOT_MISSING`); those codes are already in the frozen catalog.
- Goldens must fail with **exactly** their declared code (set equality), so fixtures stay minimal and a parser can't pass by over-reporting.
- Further 1.0.0 decisions (node tag, streaming gates, split_wipe `at`, snake_case parts, curve-word lint, number-typed u64 in TS) are in `contracts/CHANGELOG.md`.

## open questions for the owner
- FFmpeg for P2: bundle FFmpeg **7.1 LGPL shared** (spec 00) from a vetted build (e.g. BtbN `ffmpeg-n7.1-latest-win64-lgpl-shared`) into `third_party/ffmpeg`, or have the owner install it? Planned default: download that build into `%LOCALAPPDATA%\cue-toolchain\ffmpeg-7.1` and point `FFMPEG_DIR` at it. The binaries are not committed.
- Performance acceptance on this GTX 1050 Ti: run P2's speed and soak gates on the owner's RTX-3060-class laptop. CI here gates correctness and determinism only.

## next entry point
`crates/cue-doc/src/lib.rs` (create the crate): typed IR built from `cue_contracts::doc::scene::SceneDoc`, the resolution pass against a `StyleCue` plus beat records (first test: `resolve::unknown_role` → `E_ROLE_MISSING`), then the salsa-style incremental query graph. Spec: 01 §2 (compile pipeline) and §16; acceptance target `cargo xtask accept p2` (11 §5 P2 row).

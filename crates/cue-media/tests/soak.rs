//! The GPU budget soak (01 §13, 11 §5 P2): the golden with twelve Vello layers over real
//! hardware-decoded H.264 footage, played at card resolution while the document is edited every
//! pass (so frames keep re-rendering instead of hitting the tile cache), with the ONNX share held
//! for indexing. The owner's GPU memory limit then squeezes it in two steps:
//! - **0–35 %** the OS budget as read (DXGI);
//! - **35–55 %** a ~300 MiB cap: the class caps alone must hold it (tiles and layer textures
//!   shrink), no ladder step needed;
//! - **55–75 %** the floor cap (4 MiB, less than one card-resolution rgba16f target), below a
//!   frame's working set (measured through the phase): the ladder must climb to its top, with
//!   idle pool memory and every GPU tile released;
//! - **75–100 %** lifted: the ladder steps back down.
//!
//! Gates: zero allocation failures; resident memory inside the cap whenever the cap is above the
//! working set; identical pixels under pressure (the ladder never changes a frame); the budget
//! re-read live; ≥ 30 fps at card resolution (strict with `CUE_PERF_GATE=1`, the RTX-3060-class
//! runner).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;
mod fixture;

use std::time::{Duration, Instant};

use common::*;
use cue_core::compositor::{Engine, Pending};
use cue_core::solver::NoTracks;
use cue_core::vram::Pressure;
use cue_doc::compile::DocCompiler;
use cue_doc::resolve::Ctx;
use cue_media::export::FileSource;
use fixture::*;

const MIB: u64 = 1 << 20;
const CARD: (u32, u32) = (540, 960);

/// The golden with eleven more text layers in b07: twelve Vello layers on screen.
fn twelve_layer_scene(size: f64) -> String {
    let src = fixture("scene/valid/arthur-b07.kdl");
    let mut extra = String::new();
    for i in 1..=11 {
        let x = -0.36 + 0.072 * f64::from(i);
        let y = if i % 2 == 0 { -0.30 } else { 0.32 };
        extra.push_str(&format!(
            "    text \"b07.keyword.{i}\" role=\"serif-accent\" slot=\"attention\" side=\"front\" size=0.05 offset=\"{x:+.2},{y:+.2}\"\n"
        ));
    }
    let src = src.replace("size=0.62", &format!("size={size:.4}"));
    let at = src.find("}\n\ntransition").expect("the b07 block closes before its transition");
    format!("{}{extra}{}", &src[..at], &src[at..])
}

fn soak(secs: u64) {
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let compile = |size: f64| {
        DocCompiler::new().compile_src(&twelve_layer_scene(size), &ctx, 0).unwrap_or_else(|d| panic!("{d:?}")).ir
    };
    let mut engine = Engine::new(&root().join("library")).unwrap();
    engine.index_active = true; // the ONNX class keeps its share, as while indexing
    engine.tiles.keep_ram = true; // preview: collected frames stay scrubbable from RAM
    let media = FileSource::new(&loc);
    let (w, h) = CARD;
    // references for the pressure invariance check: three frames of variant 0, rendered cold
    let ir0 = compile(0.62);
    let texts = ir0.walk().iter().filter(|n| matches!(n.kind, cue_doc::ir::IrKind::Text { .. })).count();
    assert!(texts >= 12, "twelve Vello layers ({texts})");
    let samples = [ir0.frames / 5, ir0.frames / 2, ir0.frames * 4 / 5];
    let reference: Vec<_> = samples
        .iter()
        .map(|&f| {
            engine.clear_tiles();
            engine.render_nv12(&ir0, f, w, h, &media, &NoTracks).unwrap().hash
        })
        .collect();
    let os_budget = engine.budget.os.budget;
    let full_cap = engine.budget.cap();
    eprintln!(
        "soak {secs}s: {:?} budget {} MiB, cap {} MiB, ir {} frames, {texts} text layers",
        engine.budget.source,
        os_budget / MIB,
        full_cap / MIB,
        ir0.frames
    );
    let t0 = Instant::now();
    let total = Duration::from_secs(secs);
    let (mut frames, mut pass) = (0u64, 0u32);
    let (mut peak, mut peak_limited, mut max_pressure) = (0u64, 0u64, Pressure::None);
    let mut invariance_checked = 0;
    let mut phase = 0; // 0 normal, 1 limited, 2 below the working set, 3 lifted
    let mut working_set = 0u64; // the most resident memory seen under the floor cap
    let mut last_sample = Instant::now();
    let reads0 = engine.budget.reads;
    'outer: loop {
        pass += 1;
        let ir = compile(0.62 - 0.0005 * f64::from(pass % 200));
        let mut inflight: Option<Pending> = None;
        for f in 0..ir.frames {
            let el = t0.elapsed();
            if el >= total {
                break 'outer;
            }
            let want = if el < total * 35 / 100 {
                0
            } else if el < total * 55 / 100 {
                1
            } else if el < total * 75 / 100 {
                2
            } else {
                3
            };
            if want != phase {
                phase = want;
                if let Some(p) = inflight.take() {
                    engine.collect(p).unwrap();
                    frames += 1;
                }
                // cap = 0.7 · budget − 512 MiB: 1160 MiB of budget → ~300 MiB, 512 MiB → the floor
                engine.budget.set_limit(match phase {
                    1 => Some(1160 * MIB),
                    2 => Some(512 * MIB),
                    _ => None,
                });
                if phase == 2 {
                    assert_eq!(engine.budget.cap(), cue_core::vram::FLOOR);
                }
                eprintln!("[{:>5.1}s] phase {phase}: cap {} MiB", el.as_secs_f64(), engine.budget.cap() / MIB);
                if phase == 2 {
                    assert_eq!(max_pressure, Pressure::None, "the class caps alone held ~300 MiB");
                }
                if phase == 3 {
                    assert!(
                        working_set > cue_core::vram::FLOOR,
                        "the floor cap was below a frame's working set ({} KiB)",
                        working_set >> 10
                    );
                    assert_eq!(max_pressure, Pressure::HalfPreview, "below the working set the ladder tops out");
                }
            }
            let p = engine.submit_nv12(&ir, f, w, h, &media, &NoTracks).unwrap();
            if let Some(prev) = inflight.replace(p) {
                engine.collect(prev).unwrap();
                frames += 1;
            }
            max_pressure = max_pressure.max(engine.pressure());
            if last_sample.elapsed() >= Duration::from_secs(1) {
                last_sample = Instant::now();
                engine.enforce_budget();
                let resident = engine.pool.resident_bytes();
                let cap = engine.budget.cap();
                if resident > cap {
                    // only below the working set, and then everything the engine can shed is shed
                    assert_eq!(phase, 2, "resident {} MiB over the cap {} MiB", resident / MIB, cap / MIB);
                    assert_eq!(engine.tiles.gpu_bytes(), 0, "no GPU tiles over the cap");
                    assert_eq!(engine.pool.pooled_bytes, 0, "no idle pool memory over the cap");
                }
                peak = peak.max(resident);
                if std::env::var_os("CUE_SOAK_TRACE").is_some() {
                    eprintln!(
                        "  resident {} MiB (leased {} pooled {}), tiles {} MiB, cap {} MiB, {:?}",
                        resident / MIB,
                        engine.pool.leased_bytes / MIB,
                        engine.pool.pooled_bytes / MIB,
                        engine.tiles.gpu_bytes() / MIB,
                        cap / MIB,
                        engine.pressure()
                    );
                }
                if phase == 1 {
                    peak_limited = peak_limited.max(resident);
                }
                if phase == 2 {
                    working_set = working_set.max(resident);
                }
                if phase == 1 || phase == 2 {
                    // the ladder never changes a pixel: a cold render under pressure matches
                    if let Some(p) = inflight.take() {
                        engine.collect(p).unwrap();
                        frames += 1;
                    }
                    let i = invariance_checked % samples.len();
                    engine.clear_tiles();
                    let fr = engine.render_nv12(&ir0, samples[i], w, h, &media, &NoTracks).unwrap();
                    assert_eq!(fr.hash, reference[i], "frame {} differs under pressure", samples[i]);
                    invariance_checked += 1;
                }
            }
        }
        if let Some(p) = inflight.take() {
            engine.collect(p).unwrap();
            frames += 1;
        }
    }
    let secs_run = t0.elapsed().as_secs_f64();
    let fps = frames as f64 / secs_run;
    let reads = engine.budget.reads - reads0;
    println!(
        "P2_SOAK secs={secs_run:.0} frames={frames} fps={fps:.1} passes={pass} failures={} peak_mib={} \
         peak_limited_mib={} cap_mib={} escalations={} max_pressure={max_pressure:?} reads={reads} \
         invariance_checks={invariance_checked} working_set_mib={} source={:?}",
        engine.alloc_failures,
        peak / MIB,
        peak_limited / MIB,
        full_cap / MIB,
        engine.budget.escalations,
        working_set / MIB,
        engine.budget.source,
    );
    assert_eq!(engine.alloc_failures, 0, "zero allocation failures");
    assert!(peak <= full_cap);
    assert!(peak_limited <= 300 * MIB, "the limited phase held ~300 MiB ({} MiB)", peak_limited / MIB);
    assert!(invariance_checked >= 2, "pixels checked under pressure");
    assert!(reads as f64 >= secs_run / 2.0 - 2.0, "the budget is re-read every 2 s ({reads} reads)");
    assert!(engine.pressure() < Pressure::HalfPreview, "pressure released after the limit lifted");
    if std::env::var("CUE_PERF_GATE").is_ok_and(|v| v == "1") {
        assert!(fps >= 30.0, "≥ 30 fps at card resolution ({fps:.1})");
    }
}

/// The mechanics in CI time: every gate of the soak over 20 s.
#[test]
fn gpu_budget_soak_short() {
    soak(20);
}

/// The P2 gate: ten minutes (`CUE_SOAK_SECS` overrides), run by `cargo xtask accept p2`.
#[test]
#[ignore = "10 minutes: run by `cargo xtask accept p2`"]
fn p2_gpu_budget_soak_10_minutes() {
    soak(std::env::var("CUE_SOAK_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(600));
}

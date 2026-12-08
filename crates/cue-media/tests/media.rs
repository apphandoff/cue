//! cue-media against real FFmpeg on a real clip: probe, frame-accurate decode, and the full
//! export path (render → hardware encode → mux) with determinism and loudness checks.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::*;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::{Engine, load_png};
use cue_core::solver::NoTracks;
use cue_doc::compile::DocCompiler;
use cue_doc::resolve::Ctx;
use cue_media::audio::MixSettings;
use cue_media::export::{Locator, export};
use cue_media::ff::{VideoReader, probe};

/// A 20 s 540×960 30 fps clip with a 220 Hz "voice", made once by the FFmpeg CLI.
fn clip() -> PathBuf {
    let dir = root().join("target/cue-media-fixtures");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join("clip_a.mp4");
    if !p.exists() {
        let ok = Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=540x960:rate=30:duration=20",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=220:sample_rate=48000:duration=20",
            ])
            .args(["-c:v", "mpeg4", "-q:v", "3", "-g", "30", "-c:a", "aac", "-shortest"])
            .arg(&p)
            .status()
            .expect("ffmpeg on PATH (source env.sh)")
            .success();
        assert!(ok, "fixture clip generation failed");
    }
    p
}

struct Loc {
    clip: PathBuf,
}

impl Locator for Loc {
    fn media(&self, _m: &MediaRef) -> Option<PathBuf> {
        Some(self.clip.clone())
    }
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf> {
        Some(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../cue-core/tests/assets")
                .join(set.as_str().strip_prefix("@res:")?),
        )
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        let f =
            load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../cue-core/tests/assets/footage/matte.png")).ok()?;
        let data: Vec<u8> = f.data.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
        Some(CpuFrame {
            desc: FrameDesc { w: f.desc.w, h: f.desc.h, format: PixelFormat::R8 },
            stride: f.desc.w,
            pts: Ticks::ZERO,
            data,
        })
    }
}

#[test]
fn probe_and_frame_accurate_decode() {
    let p = clip();
    let info = probe(&p).unwrap();
    assert_eq!((info.width, info.height), (540, 960));
    assert!((info.duration.as_secs_f64() - 20.0).abs() < 0.2, "{:?}", info.duration);
    assert_eq!(info.audio_rate, 48_000);
    let mut r = VideoReader::open(&p).unwrap();
    // sequential frames all differ (testsrc2 changes every frame)
    let seq: Vec<String> = (0..12)
        .map(|i| cue_contracts::ids::ContentHash::of(&r.frame_at(Ticks(i * 8000)).unwrap().data).to_string())
        .collect();
    assert!(seq.windows(2).all(|w| w[0] != w[1]));
    // random access lands on exactly the same frame as sequential decode
    let mut r2 = VideoReader::open(&p).unwrap();
    let jump = r2.frame_at(Ticks(5 * 8000)).unwrap();
    assert_eq!(cue_contracts::ids::ContentHash::of(&jump.data).to_string(), seq[5]);
    let back = r2.frame_at(Ticks(2 * 8000)).unwrap();
    assert_eq!(
        cue_contracts::ids::ContentHash::of(&back.data).to_string(),
        seq[2],
        "seeking backwards is frame-accurate"
    );
    let far = r.frame_at(Ticks::from_secs_f64(15.0)).unwrap();
    assert_eq!(far.desc.w, 540);
}

#[test]
fn export_renders_encodes_and_is_deterministic() {
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    // the golden, with its music lane pointed at the same clip's audio
    let ir = DocCompiler::new()
        .compile_src(&fixture("scene/valid/arthur-b07.kdl"), &ctx, 0)
        .unwrap_or_else(|d| panic!("{d:?}"))
        .ir;
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let out_dir = root().join("target/cue-media-fixtures");
    let a = out_dir.join("export-a.mp4");
    let (rep, hashes_a) =
        export(&ir, &mut engine, &loc, &NoTracks, &a, Some((270, 480)), &MixSettings::default()).unwrap();
    eprintln!(
        "export: {} frames via {} in {:.2}s ({} bytes, {:.1} LUFS, {:.2} dBTP)",
        rep.frames, rep.backend, rep.seconds, rep.bytes, rep.loudness_lufs, rep.true_peak_db
    );
    assert_eq!(i64::from(rep.frames), ir.frames);
    let info = probe(&a).unwrap();
    let expect = ir.frames as f64 / ir.fps.as_f64();
    assert!((info.duration.as_secs_f64() - expect).abs() < 0.1, "{:?} vs {expect}", info.duration);
    assert_eq!(info.audio_rate, 48_000, "AAC audio muxed");
    assert!((rep.loudness_lufs - (-14.0)).abs() < 1.0, "{}", rep.loudness_lufs);
    assert!(rep.true_peak_db <= -1.0 + 0.1, "{}", rep.true_peak_db);
    let b = out_dir.join("export-b.mp4");
    let (_, hashes_b) =
        export(&ir, &mut engine, &loc, &NoTracks, &b, Some((270, 480)), &MixSettings::default()).unwrap();
    assert_eq!(hashes_a, hashes_b, "two exports render bit-identical frames");
}

/// P2 measurement: full-resolution (1080×1920) export of the golden. Prints the realtime factor;
/// with `CUE_PERF_GATE=1` it enforces the spec gate (60 s in ≤ 20 s → ≥ 3× realtime, 11 §5 P2),
/// which is defined for an RTX-3060-class runner.
#[test]
#[ignore = "slow: run by `cargo xtask accept p2`"]
fn p2_full_resolution_export_speed() {
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let ir = DocCompiler::new().compile_src(&fixture("scene/valid/arthur-b07.kdl"), &ctx, 0).unwrap().ir;
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let out = root().join("target/cue-media-fixtures/export-full.mp4");
    let (rep, _) = export(&ir, &mut engine, &loc, &NoTracks, &out, None, &MixSettings::default()).unwrap();
    let media_secs = ir.frames as f64 / ir.fps.as_f64();
    let factor = media_secs / rep.seconds;
    println!(
        "P2_EXPORT_SPEED {:.2}x realtime ({} frames 1080x1920 in {:.2}s via {} on {})",
        factor, rep.frames, rep.seconds, rep.backend, engine.gpu.info.name
    );
    if std::env::var("CUE_PERF_GATE").as_deref() == Ok("1") {
        assert!(factor >= 3.0, "P2 gate: ≥ 3× realtime at 1080×1920, measured {factor:.2}×");
    }
}

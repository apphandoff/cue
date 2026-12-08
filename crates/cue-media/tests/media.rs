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
use cue_media::ff::{DecodePref, VideoReader, probe};

/// Make a 20 s 540×960 30 fps fixture with a 220 Hz "voice" once, with the first video encoder
/// in `encoders` that works.
fn make_clip(name: &str, encoders: &[&[&str]]) -> PathBuf {
    let dir = root().join("target/cue-media-fixtures");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    if p.exists() {
        return p;
    }
    for enc in encoders {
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
            .args(*enc)
            .args(["-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&p)
            .status()
            .expect("ffmpeg on PATH (source env.sh)")
            .success();
        if ok {
            return p;
        }
    }
    panic!("fixture clip {name}: no encoder in {encoders:?} worked");
}

/// The main fixture: H.264, like every phone and camera clip (hardware encoders first, then
/// MediaFoundation, which every Windows has).
fn clip() -> PathBuf {
    make_clip(
        "clip_h264.mp4",
        &[
            &["-c:v", "h264_nvenc", "-rc", "constqp", "-qp", "18"],
            &["-c:v", "h264_qsv", "-global_quality", "18"],
            &["-c:v", "h264_amf", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18"],
            &["-c:v", "h264_mf", "-b:v", "8M"],
        ],
    )
}

/// An MPEG-4 Part 2 clip: a codec no D3D11VA/D3D12VA profile decodes (the software fallback).
fn clip_mpeg4() -> PathBuf {
    make_clip("clip_mpeg4.mp4", &[&["-c:v", "mpeg4", "-q:v", "3"]])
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
    fn identity(&self, m: &MediaRef) -> Option<cue_contracts::ids::ContentHash> {
        cue_media::export::file_identity(m, &self.clip)
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // the fixture's matte is one still (the index's per-frame matte arrives with P3); decode
        // it once, as the index's matte cache would
        static MATTE: std::sync::OnceLock<Option<CpuFrame>> = std::sync::OnceLock::new();
        MATTE
            .get_or_init(|| {
                let f =
                    load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../cue-core/tests/assets/footage/matte.png"))
                        .ok()?;
                let data: Vec<u8> = f.data.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
                Some(CpuFrame {
                    desc: FrameDesc { w: f.desc.w, h: f.desc.h, format: PixelFormat::R8 },
                    stride: f.desc.w,
                    pts: Ticks::ZERO,
                    data,
                })
            })
            .clone()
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
    // the last frame is a real sample (not discarded by the edit list)
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v",
            "-count_frames",
            "-show_entries",
            "stream=nb_read_frames",
            "-of",
            "csv=p=0",
        ])
        .arg(&a)
        .output()
        .unwrap();
    let decoded: i64 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
    assert_eq!(decoded, ir.frames, "every exported frame decodes, the last one included");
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

#[test]
#[ignore = "profiling"]
fn profile_export_stages() {
    use std::time::Instant;
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let ir = DocCompiler::new().compile_src(&fixture("scene/valid/arthur-b07.kdl"), &ctx, 0).unwrap().ir;
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let mut r = VideoReader::open(&loc.clip).unwrap();
    let t = Instant::now();
    for f in 0..60 {
        let _ = r.frame_at(Ticks(f * 8000)).unwrap();
    }
    println!("decode 540x960: {:.2} ms/frame", t.elapsed().as_secs_f64() * 1000.0 / 60.0);
    let src = cue_media::export::FileSource::new(&loc);
    let t = Instant::now();
    let mut last = None;
    for f in 0..60 {
        last = Some(engine.render(&ir, f, 1080, 1920, &src, &NoTracks).unwrap());
    }
    println!("render+readback 1080x1920 (incl. decode): {:.2} ms/frame", t.elapsed().as_secs_f64() * 1000.0 / 60.0);
    let set = cue_media::export::export_settings(&ir);
    let mut w =
        cue_media::ff::Mp4Writer::create(&root().join("target/cue-media-fixtures/prof.mp4"), &set, false).unwrap();
    let fr = last.unwrap();
    let t = Instant::now();
    for i in 0..60 {
        w.push_frame(&fr.pixels, i % 60 == 0).unwrap();
    }
    println!("rgba->nv12 + nvenc 1080x1920: {:.2} ms/frame", t.elapsed().as_secs_f64() * 1000.0 / 60.0);
    let _ = w.finish();
}

#[test]
fn gpu_nv12_matches_ffmpeg_conversion() {
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let ir = DocCompiler::new().compile_src(&fixture("scene/valid/arthur-b07.kdl"), &ctx, 0).unwrap().ir;
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let src = cue_media::export::FileSource::new(&loc);
    let rgba = engine.render(&ir, 100, 540, 960, &src, &NoTracks).unwrap();
    let nv = engine.render_nv12(&ir, 100, 540, 960, &src, &NoTracks).unwrap();
    // the exact BT.709 limited-range transform of the same RGBA frame (R'G'B' as encoded)
    let (w, h) = (540usize, 960usize);
    let px = |x: usize, y: usize| {
        let i = (y * w + x) * 4;
        let c = |k: usize| f64::from(rgba.pixels.data[i + k]) / 255.0;
        let (r, g, b) = (c(0), c(1), c(2));
        let yy = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        [16.0 + 219.0 * yy, 128.0 + 224.0 * (b - yy) / 1.8556, 128.0 + 224.0 * (r - yy) / 1.5748]
    };
    let mut reference = Vec::with_capacity(w * h * 3 / 2);
    for y in 0..h {
        for x in 0..w {
            reference.push(px(x, y)[0].round().clamp(0.0, 255.0) as u8);
        }
    }
    for by in 0..h / 2 {
        for bx in 0..w / 2 {
            let mut acc = [0.0; 3];
            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let p = px(bx * 2 + dx, by * 2 + dy);
                for k in 0..3 {
                    acc[k] += p[k] / 4.0;
                }
            }
            reference.push(acc[1].round().clamp(0.0, 255.0) as u8);
            reference.push(acc[2].round().clamp(0.0, 255.0) as u8);
        }
    }
    assert_eq!(reference.len(), nv.pixels.data.len());
    let ny = 540 * 960;
    let maxd_y = (0..ny).map(|i| reference[i].abs_diff(nv.pixels.data[i])).max().unwrap();
    let mean_uv = (ny..reference.len()).map(|i| f64::from(reference[i].abs_diff(nv.pixels.data[i]))).sum::<f64>()
        / (reference.len() - ny) as f64;
    eprintln!("NV12 GPU vs exact BT.709: max |ΔY| {maxd_y}, mean |ΔUV| {mean_uv:.3}");
    assert!(maxd_y <= 1, "luma is the exact BT.709 transform (±1 rounding)");
    assert!(mean_uv < 0.6, "chroma is the exact 2×2-averaged transform");
}

#[test]
fn decoder_is_bt709_nv12_and_gpu_input_transform_is_exact() {
    // the decoders' native output for an HD-class 8-bit 4:2:0 source is BT.709 limited NV12
    let mut r = VideoReader::open(&clip()).unwrap();
    let f = r.frame_at(Ticks(30 * 8000)).unwrap();
    assert_eq!(f.desc.format, PixelFormat::Nv12, "540x960 portrait is HD-class: NV12 native");
    let (w, h) = (f.desc.w as usize, f.desc.h as usize);
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let still = engine.footage_still(&f).unwrap();
    // the exact inverse BT.709 limited-range transform, left-sited chroma, as the shader states
    let ld = |x: usize, y: usize| f64::from(f.data[y * w + x]);
    let mut maxd = 0u8;
    let mut sum = 0.0;
    for y in 0..h {
        for x in 0..w {
            let cy = h + y / 2;
            let cx = (x / 2) * 2;
            let (mut u, mut v) = (ld(cx, cy), ld(cx + 1, cy));
            if x % 2 == 1 && cx + 3 < w {
                u = 0.5 * (u + ld(cx + 2, cy));
                v = 0.5 * (v + ld(cx + 3, cy));
            }
            let yl = (ld(x, y) - 16.0) / 219.0;
            let (cb, cr) = ((u - 128.0) / 224.0, (v - 128.0) / 224.0);
            let rgb = [yl + 1.5748 * cr, yl - 0.187_324 * cb - 0.468_124 * cr, yl + 1.8556 * cb];
            for (k, c) in rgb.iter().enumerate() {
                let want = (c.clamp(0.0, 1.0) * 255.0).round() as u8;
                let got = still.data[(y * w + x) * 4 + k];
                let d = want.abs_diff(got);
                maxd = maxd.max(d);
                sum += f64::from(d);
            }
        }
    }
    let mean = sum / (w * h * 3) as f64;
    eprintln!("GPU input transform vs exact BT.709: max {maxd} LSB, mean {mean:.4}");
    // rgba16f carries ~11 bits of mantissa: the round trip through linear light stays within 1 LSB
    assert!(maxd <= 1, "max {maxd}");
    assert!(mean < 0.1, "mean {mean}");
}

#[test]
fn hardware_decode_is_bit_exact_with_software() {
    let p = clip();
    let mut hw = VideoReader::open_with(&p, DecodePref::Auto).unwrap();
    let mut sw = VideoReader::open_with(&p, DecodePref::Software).unwrap();
    assert_eq!(sw.backend(), "software");
    for i in [0i64, 1, 2, 3, 29, 30, 31, 90, 45, 3] {
        let a = hw.frame_at(Ticks(i * 8000)).unwrap();
        let b = sw.frame_at(Ticks(i * 8000)).unwrap();
        assert_eq!(a.desc, b.desc, "frame {i}");
        assert!(a.data == b.data, "frame {i}: {} decode differs from software", hw.backend());
    }
    eprintln!("decode backend {}: {} hardware frames, all bit-exact with software", hw.backend(), hw.hw_frames);
    if hw.backend() != "software" {
        assert!(hw.hw_frames > 0, "{} attached but produced no hardware frames", hw.backend());
    }
}

#[test]
fn codec_without_hardware_profile_falls_back_to_software() {
    let p = clip_mpeg4();
    let mut auto = VideoReader::open(&p).unwrap();
    let mut sw = VideoReader::open_with(&p, DecodePref::Software).unwrap();
    for i in [0i64, 5, 2, 40] {
        let a = auto.frame_at(Ticks(i * 8000)).unwrap();
        let b = sw.frame_at(Ticks(i * 8000)).unwrap();
        assert!(a.data == b.data, "frame {i}");
    }
    assert_eq!(auto.hw_frames, 0, "MPEG-4 Part 2 has no D3D11VA profile: decoded in software");
}

#[test]
fn re_export_after_one_beat_edit_splices_unchanged_gops() {
    use cue_media::export::{GopCache, export_with};
    let loc = Loc { clip: clip() };
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let src = fixture("scene/valid/arthur-b07.kdl");
    let ir = DocCompiler::new().compile_src(&src, &ctx, 0).unwrap().ir;
    let ir2 = DocCompiler::new().compile_src(&src.replace("size=0.62", "size=0.58"), &ctx, 0).unwrap().ir;
    let dir = root().join("target/cue-media-fixtures/gop-splice");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let cache = GopCache { dir: dir.join("gops") };
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let mix = MixSettings::default();
    let size = Some((270, 480));
    let first = export_with(&ir, &mut engine, &loc, &NoTracks, &dir.join("a.mp4"), size, &mix, Some(&cache)).unwrap();
    assert_eq!((first.rendered, first.spliced), (ir.frames as u32, 0));
    // the edited document: only the GOPs b07 touches render again
    engine.clear_tiles();
    let b = export_with(&ir2, &mut engine, &loc, &NoTracks, &dir.join("b.mp4"), size, &mix, Some(&cache)).unwrap();
    let gop = i64::from(cue_media::export::export_settings(&ir).gop);
    let tpf = ir.fps.ticks_per_frame();
    let b07 = ir2.beats.iter().find(|x| x.id.as_str() == "b07").unwrap().span;
    let touched: std::collections::BTreeSet<i64> =
        (0..ir2.frames).filter(|f| b07.contains(Ticks(f * tpf))).map(|f| f / gop).collect();
    let expect_rendered: i64 = touched.iter().map(|g| (gop).min(ir2.frames - g * gop)).sum();
    eprintln!("re-export: rendered {} · spliced {} (b07 touches GOPs {touched:?})", b.rendered, b.spliced);
    assert_eq!(i64::from(b.rendered), expect_rendered);
    assert_eq!(i64::from(b.rendered + b.spliced), ir2.frames);
    assert!(b.spliced > 0, "the GOPs before b07 are stream-copied");
    // the spliced export's determinism record equals a from-scratch export of the edited doc
    engine.clear_tiles();
    let fresh = export_with(&ir2, &mut engine, &loc, &NoTracks, &dir.join("c.mp4"), size, &mix, None).unwrap();
    assert_eq!(b.hashes, fresh.hashes);
    // the spliced file is a valid stream: it decodes in full with the right length and audio
    let info = probe(&dir.join("b.mp4")).unwrap();
    assert!((info.duration.as_secs_f64() - ir2.frames as f64 / ir2.fps.as_f64()).abs() < 0.1);
    assert_eq!(info.audio_rate, 48_000);
    let decode_all = |p: &Path| -> Vec<Vec<u8>> {
        let mut r = VideoReader::open_with(p, DecodePref::Software).unwrap();
        (0..ir2.frames).map(|f| r.frame_at(Ticks(f * tpf)).unwrap().data).collect()
    };
    let (db, dc) = (decode_all(&dir.join("b.mp4")), decode_all(&dir.join("c.mp4")));
    // the same document exported twice from scratch decodes bit-identically
    engine.clear_tiles();
    let again = export_with(&ir2, &mut engine, &loc, &NoTracks, &dir.join("d.mp4"), size, &mix, None).unwrap();
    assert_eq!(again.hashes, fresh.hashes);
    assert!(decode_all(&dir.join("d.mp4")) == dc, "a fresh export is deterministic down to the bitstream");
    // spliced GOPs decode exactly as before; re-encoded ones carry the encoder's own state, so
    // they match the fresh encode to within coding noise (Y PSNR)
    let da = decode_all(&dir.join("a.mp4"));
    let ny = 270 * 480;
    for (f, (x, y)) in db.iter().zip(&dc).enumerate() {
        let g = f as i64 / gop;
        if !touched.contains(&g) {
            assert!(*x == da[f], "frame {f}: a spliced GOP decodes exactly as in the export it came from");
        }
        let mse =
            x[..ny].iter().zip(&y[..ny]).map(|(a, b)| (f64::from(*a) - f64::from(*b)).powi(2)).sum::<f64>() / ny as f64;
        let psnr = if mse == 0.0 { f64::INFINITY } else { 10.0 * (255.0f64 * 255.0 / mse).log10() };
        assert!(psnr > 40.0, "frame {f}: within coding noise of a fresh encode, PSNR {psnr:.1} dB");
    }
}

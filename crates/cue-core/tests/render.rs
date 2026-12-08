//! GPU integration: the arthur golden rendered end to end on the real device: determinism
//! (two renders hash identical), live motion, behind-the-subject occlusion, cut boundaries.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use std::path::Path;
use std::time::Instant;

use common::*;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::{Engine, Media, load_png};
use cue_core::solver::NoTracks;
use cue_doc::compile::DocCompiler;
use cue_doc::resolve::Ctx;

struct FileMedia;

impl Media for FileMedia {
    fn footage(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets/footage/frame.png")).ok()
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        let f = load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets/footage/matte.png")).ok()?;
        let data: Vec<u8> = f.data.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
        Some(CpuFrame {
            desc: FrameDesc { w: f.desc.w, h: f.desc.h, format: PixelFormat::R8 },
            stride: f.desc.w,
            pts: Ticks::ZERO,
            data,
        })
    }
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame> {
        let rel = set.as_str().strip_prefix("@res:")?;
        load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets").join(rel).join(file)).ok()
    }
}

fn engine() -> Engine {
    Engine::new(&root().join("library")).expect("a GPU adapter and the library")
}

fn compile(src: &str) -> cue_doc::Ir {
    let (lib, style, records, res, reg) =
        (library(), style("arthur"), records(), FileRes::new(), registry(&["step-sequence"]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    DocCompiler::new().compile_src(src, &ctx, 0).unwrap_or_else(|d| panic!("{d:?}")).ir
}

fn b07_frame(ir: &cue_doc::Ir, into: f64) -> i64 {
    let b = ir.beats.iter().find(|b| b.id.as_str() == "b07").unwrap();
    let tpf = ir.fps.ticks_per_frame();
    (b.span.start.0 + ((b.span.end.0 - b.span.start.0) as f64 * into) as i64) / tpf
}

#[test]
fn two_renders_hash_identical_and_motion_is_alive() {
    let mut e = engine();
    eprintln!("adapter: {} ({:?})", e.gpu.info.name, e.gpu.info.backend);
    let ir = compile(&fixture("scene/valid/arthur-b07.kdl"));
    let f = b07_frame(&ir, 0.5);
    let t0 = Instant::now();
    let a = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let first = t0.elapsed();
    let t1 = Instant::now();
    let b = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    eprintln!("render 270x480: first {first:?}, warm {:?}", t1.elapsed());
    assert_eq!(a.hash, b.hash, "deterministic export: the same frame twice is bit-identical");
    let c = e.render(&ir, f + 3, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_ne!(a.hash, c.hash, "the camera breathes: no two frames are frozen");
    // the frame is not empty
    let lum: u64 =
        a.pixels.data.as_chunks::<4>().0.iter().map(|p| u64::from(p[0]) + u64::from(p[1]) + u64::from(p[2])).sum();
    assert!(lum > 0);
}

#[test]
fn text_behind_the_subject_is_occluded_by_the_matte() {
    let mut e = engine();
    let src = fixture("scene/valid/arthur-b07.kdl");
    let behind = compile(&src);
    let front = compile(&src.replace("side=\"behind\"", "side=\"front\""));
    let none = compile(&src.replace(
        "in=\"rack-focus\" out=\"float\" look=\"smart-overshoot\" size=0.62 offset=\"+0.00,+0.06\"",
        "size=0.0001",
    ));
    let f = b07_frame(&behind, 0.6);
    let pb = e.render(&behind, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let pf = e.render(&front, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let pn = e.render(&none, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_ne!(pb.hash, pf.hash, "behind and front composite differently");
    // inside the subject silhouette, behind-text must not change pixels; in front it does
    let m = FileMedia.matte(&MediaRef::parse("media:x").unwrap(), Ticks::ZERO).unwrap();
    let (mut diff_behind_in, mut diff_front_in, mut n_in) = (0u64, 0u64, 0u64);
    for y in 0..480u32 {
        for x in 0..270u32 {
            if m.data[((y / 2) * m.stride + x / 2) as usize] < 255 {
                continue;
            }
            n_in += 1;
            let i = ((y * 270 + x) * 4) as usize;
            let d = |a: &[u8], b: &[u8]| (0..3).map(|k| u64::from(a[i + k].abs_diff(b[i + k]))).sum::<u64>();
            diff_behind_in += d(&pb.pixels.data, &pn.pixels.data);
            diff_front_in += d(&pf.pixels.data, &pn.pixels.data);
        }
    }
    assert!(n_in > 1000);
    eprintln!("inside-matte diff: behind {diff_behind_in}, front {diff_front_in}");
    assert!(
        diff_front_in > diff_behind_in * 4 + 1000,
        "the subject hides behind-text (behind {diff_behind_in}, front {diff_front_in})"
    );
}

#[test]
fn repeated_renders_are_bit_identical() {
    let mut e = engine();
    let ir = compile(&fixture("scene/valid/arthur-b07.kdl"));
    let f = b07_frame(&ir, 0.5);
    let r: Vec<_> = (0..4).map(|_| e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap()).collect();
    for x in &r[1..] {
        let differ = r[0]
            .pixels
            .data
            .as_chunks::<4>()
            .0
            .iter()
            .zip(x.pixels.data.as_chunks::<4>().0.iter())
            .filter(|(a, b)| a != b)
            .count();
        assert_eq!(differ, 0, "pixels differ between identical renders");
    }
}

/// Writes frames of the arthur golden to `target/cue-frames/` for human inspection.
#[test]
fn write_inspection_frames() {
    let mut e = engine();
    let ir = compile(&fixture("scene/valid/arthur-b07.kdl"));
    let dir = root().join("target/cue-frames");
    std::fs::create_dir_all(&dir).unwrap();
    for (name, at) in [("b07-in", 0.08), ("b07-mid", 0.5)] {
        let fr = e.render(&ir, b07_frame(&ir, at), 540, 960, &FileMedia, &NoTracks).unwrap();
        let file = std::fs::File::create(dir.join(format!("{name}.png"))).unwrap();
        let mut enc = png::Encoder::new(std::io::BufWriter::new(file), 540, 960);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header().unwrap().write_image_data(&fr.pixels.data).unwrap();
    }
}

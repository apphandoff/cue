//! GPU integration: the arthur golden rendered end to end on the real device: determinism
//! (two renders hash identical), live motion, behind-the-subject occlusion, cut boundaries.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use std::path::Path;
use std::time::Instant;

use common::*;
use cue_contracts::ids::ContentHash;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::{Engine, Media, load_png};
use cue_core::solver::{NoTracks, Tracks};
use cue_core::tiles::InputIdentity;
use cue_doc::compile::DocCompiler;
use cue_doc::resolve::Ctx;

struct FileMedia;

impl InputIdentity for FileMedia {
    fn media_identity(&self, _m: &MediaRef) -> Option<ContentHash> {
        std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets/footage/frame.png"))
            .ok()
            .map(|b| ContentHash::of(&b))
    }
}

impl Media for FileMedia {
    fn footage(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets/footage/frame.png")).ok()
    }
    fn depth(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // the fixture frame has no depth plane
        None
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

/// Compile with the arthur style as pinned (its own `warm-gallery` LUT).
fn compile(src: &str) -> cue_doc::Ir {
    compile_graded(src, Some("resources/luts/warm-gallery.cube"))
}

/// Compile with the arthur style, its `[optics].lut` overridden (`None` = ungraded).
fn compile_graded(src: &str, lut: Option<&str>) -> cue_doc::Ir {
    let (lib, mut style, records, res, reg) =
        (library(), style("arthur"), records(), FileRes::new(), registry(&["step-sequence"]));
    style.header.optics.lut = lut.map(str::to_owned);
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
    e.clear_tiles(); // a real second render, not a tile hit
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
    let r: Vec<_> = (0..4)
        .map(|_| {
            e.clear_tiles();
            e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap()
        })
        .collect();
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

/// The tile cache (01 §10): a frame renders once; the same frame again is a GPU-tier hit with
/// identical pixels; a RAM tile survives the GPU tier being dropped; a disk tile survives the
/// RAM tier; and an edit to one beat's node changes only that beat's frame keys.
#[test]
fn tile_cache_hits_and_edits_invalidate_only_their_beat() {
    let mut e = engine();
    let ir = compile(&fixture("scene/valid/arthur-b07.kdl"));
    let f = b07_frame(&ir, 0.5);
    e.tiles.keep_ram = true;
    let dir = root().join("target/cue-tiles-test");
    let _ = std::fs::remove_dir_all(&dir);
    e.tiles.disk = Some(dir.clone());
    let a = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_eq!(e.tiles.stats.misses, 1);
    let b = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_eq!(e.tiles.stats.gpu_hits, 1, "second render of the same frame is a GPU tile");
    assert_eq!(a.hash, b.hash);
    e.tiles.clear_gpu(&mut e.pool);
    let c = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_eq!(e.tiles.stats.ram_hits, 1, "the RAM tier serves it once VRAM dropped it");
    assert_eq!(a.hash, c.hash);
    e.tiles.shrink_ram(0); // spill to disk
    e.tiles.clear_gpu(&mut e.pool);
    let d = e.render(&ir, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    assert_eq!(e.tiles.stats.disk_hits, 1, "the disk tier serves it once RAM spilled");
    assert_eq!(a.hash, d.hash);
    // an edit to one node of b07 (the keyword's size)
    let src = fixture("scene/valid/arthur-b07.kdl");
    assert!(src.contains("size=0.62"));
    let ir2 = compile(&src.replace("size=0.62", "size=0.58"));
    let fp = e.fingerprint.clone();
    let tf = NoTracks.fingerprint();
    let changed: Vec<i64> = (0..ir.frames)
        .filter(|&i| {
            cue_core::tiles::frame_key(&ir, i, 270, 480, &fp, &FileMedia, &tf)
                != cue_core::tiles::frame_key(&ir2, i, 270, 480, &fp, &FileMedia, &tf)
        })
        .collect();
    let tpf = ir.fps.ticks_per_frame();
    let b07 = ir.beats.iter().find(|b| b.id.as_str() == "b07").unwrap().span;
    let in_b07 = |i: i64| b07.contains(Ticks(i * tpf));
    assert!(!changed.is_empty(), "the edit changes some frame keys");
    assert!(changed.iter().all(|&i| in_b07(i)), "only b07's frames are invalidated");
    let b07_frames = (0..ir.frames).filter(|&i| in_b07(i)).count();
    assert_eq!(changed.len(), b07_frames, "every b07 frame is invalidated");
    eprintln!("edit invalidated {} of {} frames (b07 only)", changed.len(), ir.frames);
}

/// DoF on the real device (01 §4): while the keyword racks into focus its glyph edges are
/// soft; once settled they are sharp. Measured as gradient energy over the keyword's region.
#[test]
fn rack_focus_softens_then_resolves_the_keyword() {
    let mut e = engine();
    let ir = compile(&fixture("scene/valid/arthur-b07.kdl"));
    let energy = |e: &mut Engine, at: f64| -> f64 {
        let fr = e.render(&ir, b07_frame(&ir, at), 540, 960, &FileMedia, &NoTracks).unwrap();
        let px = &fr.pixels.data;
        let l = |x: u32, y: u32| {
            let i = ((y * 540 + x) * 4) as usize;
            f64::from(px[i]) + f64::from(px[i + 1]) + f64::from(px[i + 2])
        };
        let mut s = 0.0;
        for y in 220..640u32 {
            for x in 420..538u32 {
                s += (l(x + 1, y) - l(x, y)).powi(2) + (l(x, y + 1) - l(x, y)).powi(2);
            }
        }
        s
    };
    let racking = energy(&mut e, 0.08);
    let settled = energy(&mut e, 0.5);
    eprintln!("keyword gradient energy: racking {racking:.0}, settled {settled:.0}");
    assert!(racking < settled * 0.7, "the rack-focus frame is softer ({racking:.0} vs {settled:.0})");
    e.clear_tiles();
    assert!((energy(&mut e, 0.08) - racking).abs() < 1e-9, "and deterministic");
}

/// The template LUT in the glue pass (01 §8.2 stage 1): an identity `.cube` leaves the frame
/// within one code value (sRGB round trip in f32), a warm grade moves the whole frame warmer
/// (red up, blue down), and the CPU trilinear reference predicts the graded pixels.
#[test]
fn template_lut_grades_the_frame() {
    let mut e = engine();
    let src = fixture("scene/valid/arthur-b07.kdl");
    let plain = compile_graded(&src, None);
    let ident = compile_graded(&src, Some("resources/luts/identity.cube"));
    let warm = compile_graded(&src, Some("resources/luts/warm-gallery.cube"));
    let f = b07_frame(&plain, 0.5);
    let p = e.render(&plain, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let i = e.render(&ident, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let w = e.render(&warm, f, 270, 480, &FileMedia, &NoTracks).unwrap();
    let max_id = p.pixels.data.iter().zip(&i.pixels.data).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
    assert!(max_id <= 1, "identity LUT moves a pixel by {max_id}");
    let mean =
        |d: &[u8], c: usize| d.as_chunks::<4>().0.iter().map(|px| f64::from(px[c])).sum::<f64>() / (270.0 * 480.0);
    let (pr, pb) = (mean(&p.pixels.data, 0), mean(&p.pixels.data, 2));
    let (wr, wb) = (mean(&w.pixels.data, 0), mean(&w.pixels.data, 2));
    eprintln!("mean R {pr:.1} -> {wr:.1}, mean B {pb:.1} -> {wb:.1}");
    assert!(wr > pr + 2.0 && wb < pb - 5.0, "the warm grade warms the frame");
    // the CPU reference: grading the ungraded frame's display values predicts the GPU result
    // (grain is applied after the grade, so compare away from the 8-bit grain amplitude)
    let lut = cue_core::lut::parse_cube(
        &std::fs::read_to_string(root().join("crates/cue-doc/tests/assets/template/resources/luts/warm-gallery.cube"))
            .unwrap(),
    )
    .unwrap();
    let (mut err, mut n) = (0.0f64, 0.0f64);
    for (a, b) in p.pixels.data.as_chunks::<4>().0.iter().zip(w.pixels.data.as_chunks::<4>().0) {
        let o = lut.apply([f32::from(a[0]) / 255.0, f32::from(a[1]) / 255.0, f32::from(a[2]) / 255.0]);
        for k in 0..3 {
            err += (f64::from(o[k]) * 255.0 - f64::from(b[k])).abs();
            n += 1.0;
        }
    }
    eprintln!("mean |CPU reference - GPU| = {:.2} code values", err / n);
    assert!(err / n < 2.5, "GPU grade matches the CPU trilinear reference");
}
